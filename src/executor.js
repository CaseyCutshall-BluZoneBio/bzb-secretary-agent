'use strict';
// Outbox item → Microsoft Graph request(s), and Graph response → outbox report.
// Sarah's mailbox is the only mailbox this module ever sends from. Mail always
// uses the app-only credential. Calendar calls for an employee on delegated
// calendars (item.calendar_auth, resolved at claim time) go to the portal's
// broker instead, which makes the same Graph call with that employee's token
// and passes Graph's status and body back unchanged.
const { DateTime } = require('./luxon');
const { HOLD_CATEGORY } = require('./slots');

const enc = encodeURIComponent;

// Attachments go inside the draft-creation request (one call: the draft and its
// files exist together, so a retry can't attach twice). Graph accepts up to
// 4 MB per request; base64 adds a third, so ~2.9 MB of files.
const MAX_INLINE_ATTACHMENT_BYTES = 2900 * 1024;

function attachmentBodies(item) {
  return (item.attachments || []).map((a) => ({
    '@odata.type': '#microsoft.graph.fileAttachment',
    name: a.name, contentType: a.content_type || 'application/octet-stream', contentBytes: a.content_base64,
  }));
}

function attachmentProblem(item) {
  const wanted = ((item.payload || {}).attachments || []).length;
  const got = (item.attachments || []).length;
  if (wanted && got < wanted) return `attachment missing: ${wanted - got} of ${wanted} file(s) not found`;
  const total = (item.attachments || []).reduce((n, a) => n + (a.size || 0), 0);
  if (total > MAX_INLINE_ATTACHMENT_BYTES) {
    return `attachments too large to email: ${(total / 1048576).toFixed(1)} MB (limit ${(MAX_INLINE_ATTACHMENT_BYTES / 1048576).toFixed(1)} MB)`;
  }
  if (got && item.kind === 'reply') return 'attachments are only supported on new emails';
  return null;
}

function recips(list) {
  return (list || []).map((p) => ({ emailAddress: { address: p.address, name: p.name || p.address } }));
}

function utcLocal(iso) {
  return DateTime.fromISO(iso, { setZone: true }).toUTC().toFormat("yyyy-MM-dd'T'HH:mm:ss");
}

function mailbox(item) {
  return `${item.config.graph_base_url}/users/${enc(item.config.sarah_upn)}`;
}

function calendarOwner(item) {
  return `${item.config.graph_base_url}/users/${enc(item.payload.employee_upn)}`;
}

const CALENDAR_KINDS = new Set(['create_hold', 'delete_hold', 'create_booking']);

function viaBroker(item, req) {
  if (!CALENDAR_KINDS.has(item.kind) || item.calendar_auth !== 'delegated') return req;
  const url = `${String(item.config.portal_internal_url || '').replace(/\/+$/, '')}/internal/v1/calendar`;
  const who = { employee_upn: item.payload.employee_upn };
  const body = req.method === 'DELETE' ? { ...who, op: 'delete_event', event_id: item.payload.event_id }
    : req.method === 'PATCH' ? { ...who, op: 'update_event', event_id: item.payload.move_event_id, event: req.body }
      : { ...who, op: 'create_event', event: req.body };
  return { method: 'POST', url, body, broker: true };
}

/**
 * First request for a claimed item, or null when no Graph call is needed
 * (booking waiting for approval in shadow mode).
 */
function firstRequest(item) {
  const req = graphRequest(item);
  return req && !req.invalid ? viaBroker(item, req) : req;
}

function graphRequest(item) {
  const p = item.payload || {};
  const step = item.step;
  if (step === 'await_approval') return null;
  // Fails the item (no retry) instead of sending without the promised file.
  if (step !== 'send_draft' && !item.draft_graph_id) {
    const bad = attachmentProblem(item);
    if (bad) return { invalid: bad };
  }

  // A draft already exists (earlier attempt created it, or it was approved): just send it.
  if (step === 'send_draft' || ((item.kind === 'reply' || item.kind === 'new_mail' || item.kind === 'notify_internal')
      && item.draft_graph_id && step === 'full')) {
    return { method: 'POST', url: `${mailbox(item)}/messages/${enc(item.draft_graph_id)}/send`, body: null, sends: true };
  }

  switch (item.kind) {
    case 'reply':
      return {
        method: 'POST',
        url: `${mailbox(item)}/messages/${enc(p.reply_to_graph_id)}/createReply`,
        body: { message: { toRecipients: recips(p.to), ccRecipients: recips(p.cc), bccRecipients: recips(p.bcc),
                           body: { contentType: 'HTML', content: p.body_html } } },
      };
    case 'new_mail':
    case 'notify_internal':
      return {
        method: 'POST',
        url: `${mailbox(item)}/messages`,
        body: { subject: p.subject, body: { contentType: 'HTML', content: p.body_html },
                toRecipients: recips(p.to), ccRecipients: recips(p.cc), bccRecipients: recips(p.bcc),
                ...((item.attachments || []).length ? { attachments: attachmentBodies(item) } : {}) },
      };
    case 'create_hold':
      return {
        method: 'POST',
        url: `${calendarOwner(item)}/events`,
        body: {
          subject: p.subject || 'Hold (Sarah)',
          start: { dateTime: utcLocal(p.start), timeZone: 'UTC' },
          end: { dateTime: utcLocal(p.end), timeZone: 'UTC' },
          showAs: 'tentative', sensitivity: 'private', isReminderOn: false,
          categories: [HOLD_CATEGORY],
          body: { contentType: 'text', content: 'Held by Sarah while a client picks a time. Released automatically.' },
          transactionId: `sarah-hold-${item.offer_id || item.id}`,
        },
      };
    case 'delete_hold':
      return { method: 'DELETE', url: `${calendarOwner(item)}/events/${enc(p.event_id)}`, body: null };
    case 'create_booking': {
      // Rescheduling: move the existing event; Exchange sends attendees an update.
      if (p.move_event_id) {
        return { method: 'PATCH', url: `${calendarOwner(item)}/events/${enc(p.move_event_id)}`, body: { start: p.start, end: p.end } };
      }
      const body = {
        subject: p.subject,
        body: { contentType: 'HTML', content: p.body_html || '' },
        start: p.start,
        end: p.end,
        attendees: (p.attendees || []).map((a) => ({ emailAddress: { address: a.address, name: a.name || a.address }, type: 'required' })),
        allowNewTimeProposals: true,
        responseRequested: true,
        transactionId: `sarah-booking-${item.offer_id || item.id}`,
      };
      if (p.location_type === 'teams') {
        body.isOnlineMeeting = true;
        body.onlineMeetingProvider = 'teamsForBusiness';
      } else if (p.location_type === 'in_person') {
        body.location = { displayName: p.location_text || 'In person' };
      } else if (p.location_type === 'phone') {
        body.location = { displayName: p.location_text ? `Phone: ${p.location_text}` : 'Phone call' };
      }
      return { method: 'POST', url: `${calendarOwner(item)}/events`, body };
    }
    default:
      throw new Error(`unknown outbox kind ${item.kind}`);
  }
}

// n8n HTTP Request with fullResponse + neverError gives {statusCode, body};
// a network failure (with "continue on error") gives {error}.
function classify(resp) {
  if (!resp || resp.error || resp.statusCode === undefined) {
    return { ok: false, retry: true, error: `network: ${JSON.stringify((resp && resp.error) || resp).slice(0, 400)}` };
  }
  const s = Number(resp.statusCode);
  if (s >= 200 && s < 300) return { ok: true, status: s, body: resp.body || {} };
  const msg = resp.body && resp.body.error ? `${resp.body.error.code}: ${resp.body.error.message}` : JSON.stringify(resp.body || '').slice(0, 400);
  return { ok: false, status: s, retry: s === 429 || s >= 500, error: `HTTP ${s} ${msg}` };
}

/**
 * Interpret the first response. Returns either a final report
 * ({ report: {...} }) or a second request to make ({ next: {...}, draft_graph_id, conversation_id }).
 */
function afterFirst(item, resp) {
  const base = { id: item.id };
  if (item.step === 'await_approval') return { report: { ...base, outcome: 'awaiting_approval' } };

  const req = firstRequest(item);
  if (req && req.invalid) return { report: { ...base, outcome: 'failed', error: req.invalid } };
  const c = classify(resp);
  if (!c.ok && req.broker && c.status === 409 && resp.body && resp.body.error && resp.body.error.code === 'NeedsReconnect') {
    // The employee's token is dead. Retrying won't help; the thread goes back to them.
    return { report: { ...base, outcome: 'failed', error_code: 'needs_reconnect', error: 'NeedsReconnect: the employee must reconnect their calendar' } };
  }
  if (!c.ok) {
    if (item.kind === 'delete_hold' && c.status === 404) return { report: { ...base, outcome: 'done', result: { already_gone: true } } };
    if (req.sends && c.status === 404) return { report: { ...base, outcome: 'failed', error: 'draft no longer exists (deleted from Drafts?)' } };
    return { report: { ...base, outcome: c.retry ? 'retry' : 'failed', error: c.error } };
  }

  if (req.sends) {
    return { report: { ...base, outcome: 'done', draft_graph_id: item.draft_graph_id,
                       result: { conversation_id: (item.result && item.result.conversation_id) || null } } };
  }

  const b = c.body || {};
  switch (item.kind) {
    case 'reply':
    case 'new_mail':
    case 'notify_internal': {
      if (!b.id) return { report: { ...base, outcome: 'retry', error: 'draft created without id' } };
      if (item.step === 'draft_only') {
        return { report: { ...base, outcome: 'awaiting_approval', draft_graph_id: b.id, result: { conversation_id: b.conversationId } } };
      }
      return {
        next: { method: 'POST', url: `${mailbox(item)}/messages/${enc(b.id)}/send`, body: null },
        draft_graph_id: b.id,
        conversation_id: b.conversationId,
      };
    }
    case 'create_hold':
    case 'create_booking':
      if (!b.id) return { report: { ...base, outcome: 'retry', error: 'event created without id' } };
      return { report: { ...base, outcome: 'done', result: { event_id: b.id, web_link: b.webLink || null,
                                                             join_url: (b.onlineMeeting && b.onlineMeeting.joinUrl) || null } } };
    case 'delete_hold':
      return { report: { ...base, outcome: 'done' } };
    default:
      return { report: { ...base, outcome: 'failed', error: `unknown kind ${item.kind}` } };
  }
}

/** Interpret the send call that follows a draft. */
function afterSecond(item, first, resp) {
  const c = classify(resp);
  const base = { id: item.id, draft_graph_id: first.draft_graph_id };
  if (c.ok) return { ...base, outcome: 'done', result: { conversation_id: first.conversation_id } };
  return { ...base, outcome: c.retry ? 'retry' : 'failed', error: c.error, result: { conversation_id: first.conversation_id } };
}

module.exports = { firstRequest, afterFirst, afterSecond, classify, recips, MAX_INLINE_ATTACHMENT_BYTES };
