'use strict';
// Mock Microsoft Graph + OAuth token endpoint + LiteLLM + the portal's token
// broker, for end-to-end tests of the real n8n workflows. Holds a tiny
// in-memory Exchange: Sarah's inbox, drafts and sent items, and calendars.
//
//   /token                               client-credentials token (app-only)
//   /graph/v1.0/...                      the Graph calls the workflows make
//   /broker/internal/v1/calendar         mock token broker (docs/09-portal.md):
//                                        calls Graph with the employee's own
//                                        token, or 409 NeedsReconnect if revoked
//   /broker/internal/v1/bzbai            mock BZB AI behind the broker (portal/src/bzbai.js
//                                        contract): chats, background runs that "build"
//                                        r<round>.docx/.md after two status checks, files
//   /llm/v1/chat/completions             rule-based fake model
//
// Tokens, like the real tenant: the app token ("mock-token") reaches mail on
// Sarah and calendars in the app's RBAC scope only (appCalendars, i.e. Vic). A
// delegated token ("user:<upn>") reaches that user's own calendar and nothing else.
const http = require('http');
const { URL } = require('url');

const BROKER_KEY = 'mock-broker-key';

function createMock({ sarah = 'sarah.johnson@bluzonebio.com', appCalendars = ['vic@bluzonebio.com'] } = {}) {
  const S = {
    inbox: [],          // Graph message objects delivered to Sarah
    deltaIndex: 0,      // how many inbox items the poller has seen via delta
    drafts: {},         // id → message
    sent: [],           // messages actually sent (from Sarah)
    events: {},         // Vic's calendar: id → event
    busy: [],           // extra busy events
    requests: [],       // log of every Graph call
    llmCalls: [],
    llmOverride: null,  // (schemaName, userText) → content string | undefined
    failNext: {},       // 'METHOD path-regex' → status code (one-shot)
    appCalendars: new Set(appCalendars),
    brokerCalls: [],    // every request n8n made to the broker
    revoked: new Set(), // employees whose refresh token is dead
    onReconnect: null,  // async (upn) → called like the real broker's portal_mark_reconnect
    seq: 1,
    bzbai: { chats: {}, files: {}, calls: [] },   // the fake BZB AI: chat id → { turns }, path → base64
  };
  const newId = (p) => `${p}-${S.seq++}`;

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let d = '';
      req.on('data', (c) => { d += c; });
      req.on('end', () => {
        if (!d) return resolve(null);
        try { resolve(JSON.parse(d)); } catch (_) { resolve(d); }
      });
    });
  }

  function recip(list) {
    return (list || []).map((r) => ({ emailAddress: { address: r.emailAddress.address, name: r.emailAddress.name } }));
  }

  // ---------------------------------------------------------------- LLM ----
  function fakeModel(body) {
    const schema = body.response_format && body.response_format.json_schema && body.response_format.json_schema.name;
    const user = (body.messages.find((m) => m.role === 'user') || {}).content || '';
    const sys = (body.messages.find((m) => m.role === 'system') || {}).content || '';
    S.llmCalls.push({ schema, user, sys });
    if (S.llmOverride) {
      const o = S.llmOverride(schema, user, sys);
      if (o !== undefined) return o;
    }
    const email = (user.split('-----')[1] || '').toLowerCase();
    const none = { earliest_date: null, latest_date: null, days_of_week: [], time_of_day: 'any' };
    let out;
    if (schema === 'trigger') {
      const job = /meeting report|deck|find the latest|summari[sz]e/.test(email);
      out = { is_scheduling_request: /sarah/.test(email) && !job, request_kind: job ? 'assistant' : /sarah/.test(email) ? 'scheduling' : 'none',
              duration_min: /45 ?min/.test(email) ? 45 : null,
              location: /in person/.test(email) ? 'in_person' : null, location_detail: null, constraints: none, topic: null };
    } else if (schema === 'assistant_brief') {
      const find = /find the latest/.test(email);
      out = { type: find ? 'find' : 'document', title: find ? 'Meridian SOW' : 'Meridian sync – meeting report',
              request: find ? 'Find the latest Meridian SOW.' : 'Turn the attached notes into a one-page meeting report.',
              use_attachments: find ? [] : ['notes.docx'], recipients: [], send_after_approval: /send it/.test(email),
              send_to_meeting_attendees: /everyone who was/.test(email), meeting_hint: /meridian/.test(email) ? 'Meridian sourcing sync' : null, questions: [] };
    } else if (schema === 'task_reply') {
      const send = /send it/.test(user.toLowerCase());
      out = { intent: send ? 'send' : 'edit', instructions: send ? null : 'Move the action items to the top.',
              add_recipients: [], remove_recipients: [], only_these_recipients: false, note: null };
    } else if (schema === 'task_review') {
      out = { ok: true, problems: [], fix: null, notes: ['The January meeting date is marked TBD.'] };
    } else if (schema === 'client') {
      const m = email.match(/option (\d)/);
      if (m) out = { intent: 'accept', accepted_option: Number(m[1]), proposed_times: [], constraints: none, other_timezone: null, question: null, summary: 'accepts' };
      else if (/none of/.test(email)) out = { intent: 'reject_all', accepted_option: null, proposed_times: [], constraints: none, other_timezone: null, question: null, summary: 'none work' };
      else if (/\?/.test(email)) out = { intent: 'question', accepted_option: null, proposed_times: [], constraints: none, other_timezone: null, question: 'a question', summary: 'asks a question' };
      else out = { intent: 'thanks', accepted_option: null, proposed_times: [], constraints: none, other_timezone: null, question: null, summary: 'thanks' };
    } else if (schema === 'confirmation') {
      out = { decision: /\byes\b/.test(email) ? 'yes' : /\bno\b/.test(email) ? 'no' : 'unclear', proposed_times: [], constraints: none };
    } else if (schema === 'employee_in_thread') {
      out = { intent: /take it from here|i've got it/.test(email) ? 'take_over' : 'other' };
    } else if (schema === 'choice') {
      out = { reason: 'nothing stated', picks: [] };
    } else if (schema === 'draft') {
      const task = user.split('\n')[0];
      const names = (user.match(/"recipients_first_names": \[\s*"([^"]+)"/) || [])[1] || 'there';
      if (/\{\{SLOTS\}\}/.test(task)) out = { body: `Hi ${names}, would any of these work?\n\n{{SLOTS}}\n\nThanks!` };
      else if (/\{\{TIME\}\}/.test(task)) out = { body: `Thanks ${names}, {{TIME}} is confirmed on our side.` };
      else out = { body: `Thanks ${names}, I'll pass this to Vic, who will follow up.` };
    }
    // Emulate a reasoning model: think first, then the JSON.
    return `<think>working it out</think>${JSON.stringify(out)}`;
  }

  // -------------------------------------------------------------- Graph ----
  async function graph(req, res, path, url) {
    const body = await readBody(req);
    S.requests.push({ method: req.method, path, query: url.searchParams, auth: req.headers.authorization, prefer: req.headers.prefer, body });
    const auth = req.headers.authorization || '';
    const segs = path.split('/').filter(Boolean).map(decodeURIComponent);
    const target = (segs[1] || '').toLowerCase();
    const calendarCall = segs[2] === 'calendarView' || segs[2] === 'events';
    if (auth === 'Bearer mock-token') {
      if (calendarCall && !S.appCalendars.has(target)) {
        return json(res, 403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied (outside the app\'s RBAC scope)' } });
      }
    } else if (auth.startsWith('Bearer user:')) {
      if (!calendarCall || auth.slice('Bearer user:'.length) !== target) {
        return json(res, 403, { error: { code: 'ErrorAccessDenied', message: 'a delegated token reaches only its own calendar' } });
      }
    } else {
      return json(res, 401, { error: { code: 'InvalidAuthenticationToken', message: 'bad token' } });
    }
    for (const [k, code] of Object.entries(S.failNext)) {
      const [m, re] = k.split(' ');
      if (m === req.method && new RegExp(re).test(path)) { delete S.failNext[k]; return json(res, code, { error: { code: 'Mock', message: 'injected failure' } }); }
    }
    const seg = path.split('/').filter(Boolean).map(decodeURIComponent); // users, upn, ...
    const needsBody = req.method === 'POST' && !/\/send$/.test(path);
    if (needsBody && (!body || typeof body !== 'object')) {
      return json(res, 400, { error: { code: 'BadRequest', message: 'Empty Payload. JSON content expected.' } });
    }
    const upn = (seg[1] || '').toLowerCase();

    // delta
    if (req.method === 'GET' && /\/mailFolders\/inbox\/messages\/delta$/.test(path)) {
      const page = S.inbox.slice(S.deltaIndex);
      S.deltaIndex = S.inbox.length;
      return json(res, 200, { value: page.map((m) => ({ id: m.id, receivedDateTime: m.receivedDateTime })),
                              '@odata.deltaLink': `http://127.0.0.1:${S.port}/graph/v1.0/users/${encodeURIComponent(sarah)}/mailFolders/inbox/messages/delta?$deltatoken=${S.seq++}` });
    }
    // attachments: list (names only) and one (with content)
    if (req.method === 'GET' && seg[2] === 'messages' && seg[4] === 'attachments') {
      const m = S.inbox.find((x) => x.id === seg[3]);
      if (!m) return json(res, 404, { error: { code: 'ErrorItemNotFound', message: 'nope' } });
      const list = m._attachments || [];
      if (seg.length === 5) return json(res, 200, { value: list.map(({ contentBytes, ...meta }) => meta) });
      const a = list.find((x) => x.id === seg[5]);
      return a ? json(res, 200, a) : json(res, 404, { error: { code: 'ErrorItemNotFound', message: 'no attachment' } });
    }
    // get message
    if (req.method === 'GET' && seg[2] === 'messages' && seg.length === 4) {
      const m = S.inbox.find((x) => x.id === seg[3]);
      return m ? json(res, 200, m) : json(res, 404, { error: { code: 'ErrorItemNotFound', message: 'nope' } });
    }
    // createReply
    if (req.method === 'POST' && seg[2] === 'messages' && seg[4] === 'createReply') {
      const orig = S.inbox.find((x) => x.id === seg[3]);
      if (!orig) return json(res, 404, { error: { code: 'ErrorItemNotFound', message: 'no original' } });
      const id = newId('DRAFT');
      const d = { id, conversationId: orig.conversationId, subject: `RE: ${orig.subject}`, isDraft: true,
                  toRecipients: recip(body.message.toRecipients), ccRecipients: recip(body.message.ccRecipients),
                  bccRecipients: recip(body.message.bccRecipients), body: body.message.body, inReplyTo: orig.internetMessageId };
      S.drafts[id] = d;
      return json(res, 201, d);
    }
    // new draft
    if (req.method === 'POST' && seg[2] === 'messages' && seg.length === 3) {
      const id = newId('DRAFT');
      const d = { id, conversationId: newId('CONV'), subject: body.subject, isDraft: true, toRecipients: recip(body.toRecipients),
                  ccRecipients: recip(body.ccRecipients), bccRecipients: recip(body.bccRecipients), body: body.body,
                  attachments: body.attachments || [] };
      S.drafts[id] = d;
      return json(res, 201, d);
    }
    // send draft
    if (req.method === 'POST' && seg[2] === 'messages' && seg[4] === 'send') {
      const d = S.drafts[seg[3]];
      if (!d) return json(res, 404, { error: { code: 'ErrorItemNotFound', message: 'no draft' } });
      delete S.drafts[seg[3]];
      S.sent.push({ ...d, from: upn, isDraft: false, internetMessageId: `<sent-${d.id}@bluzonebio.com>` });
      return json(res, 202);
    }
    // sendMail (error workflow)
    if (req.method === 'POST' && seg[2] === 'sendMail') {
      S.sent.push({ ...body.message, from: upn, via: 'sendMail' });
      return json(res, 202);
    }
    // calendarView
    if (req.method === 'GET' && seg[2] === 'calendarView') {
      return json(res, 200, { value: [...Object.values(S.events), ...S.busy] });
    }
    // create event
    if (req.method === 'POST' && seg[2] === 'events' && seg.length === 3) {
      const dup = Object.values(S.events).find((e) => e.transactionId && e.transactionId === body.transactionId);
      if (dup) return json(res, 201, dup);
      const id = newId('EVT');
      const ev = { id, owner: upn, ...body, isCancelled: false, isAllDay: false, showAs: body.showAs || 'busy',
                   onlineMeeting: body.isOnlineMeeting ? { joinUrl: `https://teams.test/${id}` } : null };
      S.events[id] = ev;
      return json(res, 201, ev);
    }
    // move event (reschedule)
    if (req.method === 'PATCH' && seg[2] === 'events' && seg.length === 4) {
      const ev = S.events[seg[3]];
      if (!ev) return json(res, 404, { error: { code: 'ErrorItemNotFound', message: 'gone' } });
      Object.assign(ev, body);
      S.patches = (S.patches || 0) + 1;
      return json(res, 200, ev);
    }
    // delete event
    if (req.method === 'DELETE' && seg[2] === 'events') {
      if (!S.events[seg[3]]) return json(res, 404, { error: { code: 'ErrorItemNotFound', message: 'gone' } });
      delete S.events[seg[3]];
      res.writeHead(204); return res.end();
    }
    return json(res, 400, { error: { code: 'MockUnknown', message: `${req.method} ${path}` } });
  }

  // ------------------------------------------------------------- broker ----
  // Same contract as portal/src/broker.js: the employee's own token, Graph's
  // answer passed back unchanged.
  async function broker(req, res) {
    const body = await readBody(req);
    if (req.headers['x-sarah-broker-key'] !== BROKER_KEY) return json(res, 401, { error: { code: 'BrokerAuth', message: 'bad key' } });
    S.brokerCalls.push(body);
    const upn = String((body && body.employee_upn) || '').toLowerCase();
    if (S.revoked.has(upn)) {
      if (S.onReconnect) await S.onReconnect(upn);
      return json(res, 409, { error: { code: 'NeedsReconnect', message: 'the employee must reconnect their calendar' } });
    }
    const base = `/users/${encodeURIComponent(upn)}`;
    let method = 'GET';
    let path;
    let payload;
    if (body.op === 'calendar_view') path = `${base}/calendarView?startDateTime=${encodeURIComponent(body.start)}&endDateTime=${encodeURIComponent(body.end)}`;
    else if (body.op === 'create_event') { method = 'POST'; path = `${base}/events`; payload = body.event; }
    else if (body.op === 'delete_event') { method = 'DELETE'; path = `${base}/events/${encodeURIComponent(body.event_id)}`; }
    else if (body.op === 'update_event') { method = 'PATCH'; path = `${base}/events/${encodeURIComponent(body.event_id)}`; payload = body.event; }
    else return json(res, 400, { error: { code: 'BadRequest', message: 'op' } });
    const r = await fetch(`http://127.0.0.1:${S.port}/graph/v1.0${path}`, {
      method, headers: { Authorization: `Bearer user:${upn}`, 'Content-Type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const text = await r.text();
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    return res.end(text);
  }

  // -------------------------------------------------------- fake BZB AI ----
  // A run "finishes" on its second status check. A document run writes the
  // r<round>.docx / .md files its instruction names into the task folder.
  async function bzbai(req, res) {
    const body = await readBody(req);
    if (req.headers['x-sarah-broker-key'] !== BROKER_KEY) return json(res, 401, { error: { code: 'BrokerAuth', message: 'bad key' } });
    const B = S.bzbai;
    B.calls.push(body);
    const dirOf = (p) => p.slice(0, p.lastIndexOf('/'));
    switch (body.op) {
      case 'check': return json(res, 200, {});
      case 'workspace': return json(res, 200, { home: '/home/vic', dir: `/home/vic/sarah/${body.task_id}` });
      case 'upload': {
        const path = `${body.dir}/${body.name}`;
        B.files[path] = body.content_base64;
        return json(res, 200, { path, size: Buffer.from(body.content_base64, 'base64').length });
      }
      case 'start':
      case 'continue': {
        const chatId = body.op === 'start' ? newId('CHAT') : body.chat_id;
        const chat = B.chats[chatId] || (B.chats[chatId] = { turns: [], model: body.model });
        const messageId = newId('AMSG');
        const docx = (body.text.match(/(\/home\/\S+\/r\d+)\.docx/) || [])[1];
        chat.turns.push({ messageId, text: body.text, polls: 0, docx, tools: body.tool_ids || [], terminal: body.terminal_id || null });
        return json(res, 200, { chat_id: chatId, message_id: messageId, task_id: newId('TASK') });
      }
      case 'status': {
        const chat = B.chats[body.chat_id];
        const turn = chat && chat.turns.find((t) => t.messageId === body.message_id);
        if (!turn) return json(res, 404, { error: { code: 'NotFound', message: 'no such message' } });
        turn.polls += 1;
        if (turn.polls < 2) return json(res, 200, { done: false, content: '', error: null, steps: [] });
        if (turn.docx && !B.files[`${turn.docx}.docx`]) {
          const n = (turn.docx.match(/r(\d+)$/) || [])[1];
          const first = /move the action items/i.test(turn.text);
          B.files[`${turn.docx}.docx`] = Buffer.from(`PK fake docx round ${n}`).toString('base64');
          B.files[`${turn.docx}.md`] = Buffer.from(first ? '## Action Items\n| a | b |\n## Summary\nx' : '## Summary\nx\n## Action Items\n| a | b |').toString('base64');
        }
        const content = turn.docx ? `<details type="tool_calls">run_command</details>\nBuilt ${turn.docx.split('/').pop()}.docx. The January date is marked TBD.`
          : '1. [Meridian SOW v3.docx](https://sp.test/sow3) — modified Nov 2';
        return json(res, 200, { done: true, content, error: null,
                                steps: [{ name: turn.docx ? 'run_command' : 'search_sharepoint', arguments: '{}', status: 'completed', result: 'ok' }] });
      }
      case 'stop': return json(res, 200, {});
      case 'list': {
        const entries = Object.keys(B.files).filter((p) => dirOf(p) === body.dir)
          .map((p) => ({ name: p.split('/').pop(), type: 'file', size: 10, modified: Date.now() / 1000 }));
        return json(res, 200, { entries });
      }
      case 'file': {
        const b64 = B.files[body.path];
        if (!b64) return json(res, 404, { error: { code: 'NotFound', message: 'no such file' } });
        return json(res, 200, { content_base64: b64, content_type: 'application/octet-stream', size: Buffer.from(b64, 'base64').length });
      }
      default: return json(res, 400, { error: { code: 'BadRequest', message: `op ${body.op}` } });
    }
  }

  // --------------------------------------------------------- test control ----
  function deliver(msg) {
    const id = newId('MSG');
    const m = {
      id,
      internetMessageId: msg.internetMessageId || `<${id}@test>`,
      conversationId: msg.conversationId || newId('CONV'),
      subject: msg.subject || '(no subject)',
      from: { emailAddress: { address: msg.from, name: msg.fromName || '' } },
      sender: { emailAddress: { address: msg.from, name: msg.fromName || '' } },
      toRecipients: (msg.to || []).map((a) => ({ emailAddress: { address: a, name: '' } })),
      ccRecipients: (msg.cc || []).map((a) => ({ emailAddress: { address: a, name: '' } })),
      receivedDateTime: new Date().toISOString(),
      isDraft: false,
      uniqueBody: { contentType: 'text', content: msg.body || '' },
      body: { contentType: 'text', content: msg.body || '' },
      hasAttachments: !!(msg.attachments && msg.attachments.length),
      _attachments: (msg.attachments || []).map((a, i) => ({ '@odata.type': '#microsoft.graph.fileAttachment', id: `ATT-${id}-${i}`,
        name: a.name, contentType: a.contentType || 'application/octet-stream', size: Buffer.from(a.content).length, isInline: !!a.inline,
        contentBytes: Buffer.from(a.content).toString('base64') })),
      internetMessageHeaders: [
        ...(msg.authAs ? [{ name: 'X-MS-Exchange-Organization-AuthAs', value: msg.authAs }] : []),
        ...(msg.autoSubmitted ? [{ name: 'Auto-Submitted', value: msg.autoSubmitted }] : []),
      ],
    };
    S.inbox.push(m);
    return m;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (p === '/token' && req.method === 'POST') {
        await readBody(req);
        return json(res, 200, { access_token: 'mock-token', token_type: 'Bearer', expires_in: 3600 });
      }
      if (p.startsWith('/graph/v1.0/')) return await graph(req, res, p.slice('/graph/v1.0'.length), url);
      if (p === '/broker/internal/v1/calendar' && req.method === 'POST') return await broker(req, res);
      if (p === '/broker/internal/v1/bzbai' && req.method === 'POST') return await bzbai(req, res);
      if (p === '/llm/v1/chat/completions') {
        const body = await readBody(req);
        if (req.headers.authorization !== 'Bearer sk-mock') return json(res, 401, { error: { message: 'bad key' } });
        return json(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: fakeModel(body) }, finish_reason: 'stop' }] });
      }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      return json(res, 500, { error: { code: 'MockCrash', message: e.message } });
    }
  });

  return {
    state: S,
    deliver,
    listen: (port) => new Promise((r) => server.listen(port, '127.0.0.1', () => { S.port = server.address().port; r(S.port); })),
    close: () => new Promise((r) => server.close(r)),
  };
}

module.exports = { createMock, BROKER_KEY };
