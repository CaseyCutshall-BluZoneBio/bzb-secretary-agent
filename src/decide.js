'use strict';
// The processor's brain, split into the steps the n8n workflow runs:
//
//   start(ctx)            route the event; build the classification request
//   interpret(S, llmResp) turn the classification into an action
//   act(S, calendarResp)  compute slots / checks; build the plan (+ email to draft)
//   choose(S, llmResp)    when act() asked: use the model's pick of times, if legal
//   finish(S, llmResp)    validate the drafted email (or use the template); final plan
//
// S is plain JSON so it can pass between n8n Code nodes. Recipients, actions and
// every legal time are decided here in code; the model classifies, chooses among
// times code has already checked, and writes words that code then verifies.
const { DateTime } = require('./luxon');
const U = require('./util');
const F = require('./format');
const SL = require('./slots');
const P = require('./prompts');
const L = require('./llm');
const D = require('./draft');
const G = require('./group');
const A = require('./assist');
const { route } = require('./route');

const CALENDAR_ACTIONS = new Set(['start', 'propose', 'accept_offer', 'counter_times', 'book', 'group_answer']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
const ZONE_ALIASES = {
  'america/new_york': ['et', 'est', 'edt', 'eastern', 'eastern time', 'new york'],
  'america/chicago': ['ct', 'cst', 'cdt', 'central', 'central time'],
  'america/denver': ['mt', 'mst', 'mdt', 'mountain', 'mountain time'],
  'america/los_angeles': ['pt', 'pst', 'pdt', 'pacific', 'pacific time'],
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const employeeById = (ctx, id) => (ctx.employees || []).find((e) => e.id === id);

function employeeOf(S) {
  if (S.ctx.thread) return employeeById(S.ctx, S.ctx.thread.employee_id);
  return S.route.employee;
}

function liveOffers(ctx, employeeId, excludeThreadId) {
  return (ctx.live_offers || []).filter((o) => o.employee_id === employeeId && o.thread_id !== excludeThreadId);
}

const threadOffers = (ctx) => ctx.thread_offers || [];
const liveThreadOffers = (ctx) => threadOffers(ctx).filter((o) => o.status === 'offered' || o.status === 'accepted');

function sanitizeConstraints(c, todayIso) {
  // Without json_schema, models sometimes return a list of windows instead of
  // one object ([{"earliest_date": …}]): merge them into one.
  // Common field-name variants are accepted too ("date", "start_date"/"end_date", "from"/"to").
  const norm = (x) => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return x;
    const pick = (...ks) => ks.map((k) => x[k]).find((v) => typeof v === 'string' && DATE_RE.test(v)) || null;
    return { ...x, earliest_date: pick('earliest_date', 'start_date', 'from', 'date'),
             latest_date: pick('latest_date', 'end_date', 'to', 'date') };
  };
  if (Array.isArray(c)) {
    const parts = c.filter((x) => x && typeof x === 'object').map(norm);
    const dates = (k) => parts.map((x) => x[k]).filter((d) => typeof d === 'string' && DATE_RE.test(d)).sort();
    const e = dates('earliest_date');
    const l = dates('latest_date');
    c = {
      earliest_date: e[0] || null,
      latest_date: l.length ? l[l.length - 1] : null,
      days_of_week: parts.flatMap((x) => (Array.isArray(x.days_of_week) ? x.days_of_week : [])),
      time_of_day: (parts.find((x) => ['morning', 'afternoon'].includes(x.time_of_day)) || {}).time_of_day,
      avoid_dates: parts.flatMap(avoidList),
    };
  }
  c = c && typeof c === 'object' ? norm(c) : {};
  const date = (d) => (typeof d === 'string' && DATE_RE.test(d) ? d : null);
  let earliest = date(c.earliest_date);
  let latest = date(c.latest_date);
  if (latest && todayIso && latest < todayIso) latest = null;
  if (earliest && latest && earliest > latest) [earliest, latest] = [latest, earliest];
  const avoid = cleanAvoidDates(avoidList(c), todayIso);
  // "Avoid the 11th" read as a window ON the 11th: that window is the mistake.
  if (earliest && earliest === latest && avoid.includes(earliest)) earliest = latest = null;
  return {
    earliest_date: earliest,
    latest_date: latest,
    days_of_week: U.unique((c.days_of_week || []).map(U.lower).filter((d) => SL.DAY_KEYS.includes(d))),
    time_of_day: ['morning', 'afternoon'].includes(c.time_of_day) ? c.time_of_day : 'any',
    avoid_dates: avoid,
  };
}

// Dates the employee or client said not to use. Field-name variants the model
// sometimes writes are accepted; a single string counts as a list of one.
function avoidList(x) {
  if (!x || typeof x !== 'object') return [];
  const v = ['avoid_dates', 'exclude_dates', 'excluded_dates', 'avoid', 'blackout_dates'].map((k) => x[k]).find((y) => y != null);
  return Array.isArray(v) ? v : (typeof v === 'string' ? [v] : []);
}

const MAX_AVOID_DATES = 31;
function cleanAvoidDates(list, todayIso) {
  return U.unique((list || [])
    .filter((d) => typeof d === 'string' && DATE_RE.test(d) && DateTime.fromISO(d).isValid)
    .filter((d) => !todayIso || d >= todayIso))
    .sort().slice(0, MAX_AVOID_DATES);
}

// The window part (dates, days, time of day). Avoided dates aren't a window:
// they're a thread-long rule, applied as busy days (avoidDates).
const hasConstraints = (c) => !!(c && (c.earliest_date || c.latest_date || (c.days_of_week || []).length || (c.time_of_day && c.time_of_day !== 'any')));
const hasAvoid = (c) => !!(c && (c.avoid_dates || []).length);

// Every date this thread must not use: saved on the thread plus anything new in
// the action being decided. The list only grows over a thread's life.
function avoidDates(S, ...more) {
  const t = S.ctx.thread;
  const of = (a) => (a ? [...((a.constraints || {}).avoid_dates || []), ...(((a.create || {}).constraints || {}).avoid_dates || [])] : []);
  return cleanAvoidDates([...(((t && t.constraints) || {}).avoid_dates || []), ...(S.avoidNamed || []),
                          ...[S.action, ...more].flatMap(of)]);
}

function sanitizeTimes(times) {
  return (Array.isArray(times) ? times : [])
    .filter((t) => t && DATE_RE.test(t.date) && TIME_RE.test(String(t.time).trim()))
    .map((t) => ({ date: t.date, time: String(t.time).trim().padStart(5, '0') }))
    .slice(0, 3);
}

function constraintsFromTimes(times) {
  const dates = times.map((t) => t.date).sort();
  return dates.length ? { earliest_date: dates[0], latest_date: dates[dates.length - 1], days_of_week: [], time_of_day: 'any' } : null;
}

function sameZone(text, zone) {
  const t = U.lower(text).replace(/[()]/g, '').trim();
  if (!t) return true;
  if (t === U.lower(zone)) return true;
  return (ZONE_ALIASES[U.lower(zone)] || []).includes(t);
}

// A model-supplied first name, only if it looks like one ("Dana", "Mary-Jo").
function singleFirstName(n) {
  const s = U.sanitizeName(n);
  if (!/^[\p{L}][\p{L}'-]{1,29}$/u.test(s)) return null;
  if (s === s.toUpperCase() || ['slots', 'time', 'asked', 'there', 'sarah', 'null', 'none'].includes(s.toLowerCase())) return null;
  return s;
}

// The recipients the employee named as the people the meeting is with. A
// name matches a display name word ("Dana" ~ "Dana Whitfield") or a part of
// the address ("dana" ~ dana.whitfield@acme-bio.com). Names that match nobody
// are dropped; none matching means nobody was singled out.
function namedRecipients(recips, displayNames, meetingWith, emp) {
  if (!Array.isArray(meetingWith)) return [];
  const skip = new Set(['sarah', 'me', 'us', 'i', U.lower(emp.first_name), U.lower(emp.display_name)]);
  const words = (s) => U.lower(s).split(/[^\p{L}'-]+/u).filter(Boolean);
  const out = [];
  for (const raw of meetingWith) {
    const name = words(U.sanitizeName(raw));
    if (!name.length || skip.has(name.join(' ')) || skip.has(name[0])) continue;
    const hits = recips.filter((a) => {
      const display = words(displayNames[a]);
      const local = words(a.split('@')[0].replace(/[._]/g, ' '));
      const pool = display.length ? display : local;
      return name.every((w) => pool.includes(w));
    });
    // "Dan" when both Dan Lee and Dan Ortiz are on it: ambiguous, take both.
    for (const a of hits) if (!out.includes(a)) out.push(a);
  }
  return out;
}

function cleanTopic(t) {
  if (typeof t !== 'string') return null;
  const s = t.replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  return s || null;
}

function basePlan(ctx) {
  return {
    message_id: ctx.message ? ctx.message.id : null,
    message: { disposition: 'processed' },
    thread: { id: ctx.thread ? ctx.thread.id : null, create: null, set: {}, transitions: [] },
    offers: { update: [], insert: [] },
    outbox: [],
  };
}

function holdsEnabled(ctx) {
  return U.setting(ctx, 'holds_enabled', true) !== false;
}

// The thread as it will look after this plan (for composing emails).
function threadView(S) {
  const ctx = S.ctx;
  if (ctx.thread) {
    const t = { ...ctx.thread };
    const set = S.plan ? S.plan.thread.set : {};
    if (set.client_addresses) t.client_addresses = set.client_addresses;
    if (set.client_names) t.client_names = set.client_names;
    return t;
  }
  const c = S.plan && S.plan.thread.create;
  return c ? { id: null, ...c } : null;
}

function tidToken(S) {
  return S.ctx.thread ? String(S.ctx.thread.id) : '{{THREAD_ID}}';
}

function outboxInternal(S, purpose, mail, extra = {}) {
  S.plan.outbox.push({ kind: 'new_mail', purpose, needs_approval: false, payload: mail, ...extra });
}

function releaseOffers(S, offers, status) {
  for (const o of offers) {
    S.plan.offers.update.push({ id: o.id, status });
    if (holdsEnabled(S.ctx) || o.hold_event_id) {
      S.plan.outbox.push({
        kind: 'delete_hold', purpose: 'hold', offer_id: o.id,
        payload: { employee_upn: U.lower(employeeOf(S).upn) },
      });
    }
  }
}

// The constraints and start a new round of offers uses (doPropose).
function proposeConstraints(S, a) {
  return hasConstraints(a.constraints) ? a.constraints : ((S.ctx.thread && S.ctx.thread.constraints) || {});
}

// "None of those work": the next round starts the day after the last offered day.
function proposeWindowStart(S, a) {
  if (!a.shiftAfterLast) return null;
  const starts = threadOffers(S.ctx).map((o) => o.start).sort();
  if (!starts.length) return null;
  return DateTime.fromISO(starts[starts.length - 1], { setZone: true }).setZone(employeeOf(S).timezone)
    .plus({ days: 1 }).startOf('day').toISO();
}

// A counter-proposal that doesn't fit falls back to a round around its dates.
function counterFallbackConstraints(a) {
  return hasConstraints(a.constraints) ? a.constraints : constraintsFromTimes(a.times);
}

function windowParams(S, extra = {}) {
  const ctx = S.ctx;
  const emp = employeeOf(S);
  return {
    employee: emp,
    now: ctx.now,
    windowDays: emp.search_window_days,
    widenDays: U.setting(ctx, 'widen_window_days', 7),
    maxHorizonDays: U.setting(ctx, 'max_horizon_days', 90),
    ...extra,
  };
}

// Every span of days this action may offer or check a slot in. The calendar
// read must cover all of them, or a slot could be judged free on a partial
// calendar. A window past the horizon is left out: act() escalates it.
function calendarSpans(S) {
  const ctx = S.ctx;
  const a = S.action || {};
  const zone = employeeOf(S).timezone;
  const spans = [];
  const addWindow = (constraints, windowStart) => {
    const w = SL.searchWindow(windowParams(S, { constraints, windowStart }));
    if (!w.beyondHorizon) spans.push([w.first, w.end]);
  };
  const addOffer = (o) => spans.push([DateTime.fromISO(o.start, { setZone: true }), DateTime.fromISO(o.end, { setZone: true })]);

  if (a.type === 'start') addWindow(a.create.constraints);
  if (a.type === 'propose') addWindow(proposeConstraints(S, a), proposeWindowStart(S, a));
  if (a.type === 'accept_offer' || a.type === 'group_answer') addWindow(proposeConstraints(S, {})); // if taken → new round
  if (a.type === 'counter_times') {
    for (const t of a.times) {
      const day = DateTime.fromISO(t.date, { zone });
      if (day.isValid) spans.push([day, day.plus({ days: 1 })]);
    }
    addWindow(proposeConstraints(S, { constraints: counterFallbackConstraints(a) }));
  }
  for (const o of liveThreadOffers(ctx)) addOffer(o);
  return spans;
}

function calendarRequest(S) {
  const ctx = S.ctx;
  const emp = employeeOf(S);
  const now = DateTime.fromISO(ctx.now, { setZone: true });
  const spans = calendarSpans(S);
  let from = spans.length ? DateTime.min(...spans.map((s) => s[0])) : now;
  let to = spans.length ? DateTime.max(...spans.map((s) => s[1])) : now;
  from = from.minus({ hours: 12 });
  to = to.plus({ days: 1 });
  const iso = (d) => d.toUTC().toISO({ suppressMilliseconds: true });
  if (U.delegated(emp)) {
    // The portal's broker reads the calendar with the employee's own token. n8n
    // never sees that token; it names the employee and the window, nothing else.
    const broker = String(U.setting(ctx, 'portal_internal_url', '')).replace(/\/+$/, '');
    return { via: 'broker', url: `${broker}/internal/v1/calendar`,
             body: { employee_upn: U.lower(emp.upn), op: 'calendar_view', start: iso(from), end: iso(to) } };
  }
  const base = U.setting(ctx, 'graph_base_url', 'https://graph.microsoft.com/v1.0');
  const qs = [
    `startDateTime=${encodeURIComponent(iso(from))}`,
    `endDateTime=${encodeURIComponent(iso(to))}`,
    `$select=${encodeURIComponent('subject,start,end,showAs,isAllDay,isCancelled,categories,responseStatus')}`,
    '$top=500',
  ].join('&');
  return {
    via: 'app',
    url: `${base}/users/${encodeURIComponent(U.lower(emp.upn))}/calendarView?${qs}`,
    prefer: 'outlook.timezone="UTC"',
  };
}

function slotParams(S, busy, extra = {}) {
  const ctx = S.ctx;
  const emp = employeeOf(S);
  const t = threadView(S);
  return windowParams(S, {
    busy,
    otherOffers: liveOffers(ctx, emp.id, ctx.thread ? ctx.thread.id : null),
    durationMin: t.duration_min,
    locationType: t.location_type,
    stepMin: U.setting(ctx, 'slot_step_min', 30),
    count: emp.offers_per_round,
    avoidDates: avoidDates(S),
    ...extra,
  });
}

const shortDate = (d) => d.toFormat('ccc LLL d');

// Why no slots were found, for Vic. r is pickSlots' result.
function noSlotsReason(S, r, fallback) {
  const h = U.setting(S.ctx, 'max_horizon_days', 90);
  if (r.note === 'beyond_horizon') {
    return `The requested dates start ${shortDate(r.window.first)}, more than ${h} days out. I only schedule up to ${h} days ahead`;
  }
  return fallback(r.window);
}

// ---------------------------------------------------------------------------
// step 1: start
// ---------------------------------------------------------------------------
function start(ctx) {
  const S = { v: 1, ctx, route: route(ctx), llm: null, calendar: null, action: null, plan: null,
              email: null, classification: null, model_raw: null, done: false, log: [] };
  const r = S.route;
  if (r.kind === 'new_trigger' && r.reuseConversation) {
    // New request in an email thread whose earlier negotiation is finished:
    // decide it as a fresh trigger. The old thread stays as it is.
    S.ctx = { ...ctx, thread: null, thread_offers: [], match_kind: null, reply_target: ctx.message, open_outbox: [] };
    S.log.push(`new request in the conversation of finished thread #${ctx.thread.id}`);
    ctx = S.ctx;
  }
  if (r.kind === 'skip') { S.done = true; S.log.push(`skip: ${r.reason || ''}`); return S; }
  if (r.kind === 'ignore') {
    S.action = { type: 'ignore', disposition: r.disposition, attach: r.attach, alert: r.alert, notice: r.notice };
    return S;
  }
  if (r.kind === 'timer') { S.action = timerAction(r.action); return prepareCalendar(S); }

  const emp = employeeOf(S);
  const zone = emp.timezone;
  const table = F.calendarTable(ctx.now, zone, U.setting(ctx, 'max_horizon_days', 90));
  const msg = ctx.message;
  const t = ctx.thread;
  let prompt;
  if (r.kind === 'new_trigger') {
    prompt = P.classifyTriggerPrompt({ employeeFirst: emp.first_name, zone, table, from: msg.from_address, subject: msg.subject, body: msg.body_text,
                                       attachments: A.attachmentNames(msg) });
  } else if (r.kind === 'client_reply') {
    const opts = threadOffers(ctx).filter((o) => o.status === 'offered');
    prompt = P.classifyClientPrompt({ employeeFirst: emp.first_name, zone, table, optionsText: F.formatSlotList(opts, zone),
                                      from: msg.from_address, subject: msg.subject, body: msg.body_text, state: t.state });
  } else if (r.kind === 'employee_confirmation') {
    const offer = threadOffers(ctx).find((o) => o.id === t.accepted_offer_id);
    prompt = P.classifyConfirmationPrompt({ employeeFirst: emp.first_name, zone, table,
      whenText: offer ? F.formatSlot(offer.start, offer.end, zone) : 'the proposed time', body: msg.body_text,
      someoneSilent: G.isGroup(t) && G.pending(t, t.responses).length > 0 });
  } else if (r.kind === 'employee_in_thread') {
    prompt = P.classifyEmployeeInThreadPrompt({ employeeFirst: emp.first_name, body: msg.body_text });
  } else if (r.kind === 'task_reply') {
    S.llm = A.replyPrompt(S);
    return S;
  }
  S.llm = L.buildRequest(ctx, prompt, { temperature: 0, maxTokens: 4096 });
  return S;
}

function timerAction(action) {
  if (action === 'client_followup') return { type: 'propose', reason: 'followup' };
  if (action === 'mark_stalled') return { type: 'stall' };
  if (action === 'remind_vic') return { type: 'remind' };
  return { type: 'ignore', disposition: 'timer_unknown' };
}

function prepareCalendar(S) {
  if (!S.done && S.action && CALENDAR_ACTIONS.has(S.action.type)) S.calendar = calendarRequest(S);
  return S;
}

// ---------------------------------------------------------------------------
// step 2: interpret the classification
// ---------------------------------------------------------------------------
function interpret(S, resp) {
  if (S.done || S.action) return S;
  const parsed = L.parseModelJson(resp, S.llm.schema);
  S.model_raw = (parsed.raw || '').slice(0, 4000);
  S.classification = parsed.ok ? parsed.value : null;
  if (!parsed.ok) S.log.push(`classification failed: ${parsed.error}`);
  S.llm = null;
  const k = S.route.kind;
  if (k === 'new_trigger') S.action = decideTrigger(S, parsed);
  else if (k === 'client_reply') S.action = decideClient(S, parsed);
  else if (k === 'employee_confirmation') S.action = decideConfirmation(S, parsed);
  else if (k === 'employee_in_thread') S.action = decideEmployeeInThread(S, parsed);
  else if (k === 'task_reply') S.action = A.decideReply(S, parsed);
  return prepareCalendar(S);
}

function decideTrigger(S, parsed) {
  const ctx = S.ctx;
  const msg = ctx.message;
  const emp = S.route.employee;
  const cls = parsed.ok ? parsed.value : null;
  // Model unavailable: don't guess whether Vic asked for scheduling ("Sarah,
  // don't book anything yet" contains the same keywords). Alert Casey instead.
  if (!cls) return { type: 'ignore', disposition: 'ignored_model_unavailable', alert: true };
  // Not scheduling but another job for Sarah (a report, a lookup…): an assistant task.
  if (cls.request_kind === 'assistant' && !cls.is_scheduling_request) {
    const a = A.decideRequest(S, emp);
    if (a) return a;
  }
  if (!cls.is_scheduling_request) return { type: 'ignore', disposition: 'ignored_not_scheduling' };
  // Assistant jobs work without a calendar; scheduling doesn't.
  if (S.route.calendarBlocked) return { type: 'ignore', disposition: 'ignored_needs_reconnect', notice: 'not_connected' };

  const sarah = U.lower(U.setting(ctx, 'sarah_upn', ''));
  const recips = U.unique([...(msg.to_addresses || []), ...(msg.cc_addresses || [])].map(U.lower))
    .filter((a) => a && a !== sarah && a !== U.lower(emp.upn) && a !== U.employeeAddress(emp));
  if (!recips.length) return { type: 'notify_no_clients' };
  // Everyone on To/CC is in the meeting, at BZB or not, unless the employee
  // names who it's with ("find a time for me and Dana"). Then only the named
  // people are; the rest stay cc'd on the emails but aren't invited.
  const named = namedRecipients(recips, msg.recipient_names || {}, cls.meeting_with, emp);
  const clients = named.length ? named : recips;
  const internal = recips.filter((a) => !clients.includes(a));

  const names = {};
  for (const a of clients) names[a] = U.sanitizeName((msg.recipient_names || {})[a]);
  // "Dana, great to meet you": the name the employee uses, for a single unnamed client.
  const addressed = singleFirstName(cls.client_first_name);
  if (addressed && clients.length === 1 && !names[clients[0]]) names[clients[0]] = addressed;
  const duration = Number.isInteger(cls.duration_min) && cls.duration_min >= 10 && cls.duration_min <= 240
    ? cls.duration_min : emp.default_duration_min;
  const location = ['teams', 'in_person', 'phone'].includes(cls.location) ? cls.location : emp.default_location;
  const today = DateTime.fromISO(ctx.now, { setZone: true }).setZone(emp.timezone).toISODate();
  return {
    type: 'start',
    create: {
      conversation_id: msg.conversation_id,
      employee_id: emp.id,
      subject: msg.subject,
      topic: cleanTopic(cls.topic),
      client_addresses: clients,
      client_names: names,
      other_internal: internal,
      // Each of them must agree to a time (group meetings: src/group.js).
      responders: clients,
      duration_min: duration,
      location_type: location,
      location_text: cls.location_detail || (location === 'in_person' ? emp.office_address : null),
      constraints: sanitizeConstraints(cls.constraints, today),
      trigger_message_id: msg.internet_message_id,
    },
  };
}

function newPeople(S) {
  const ctx = S.ctx;
  const msg = ctx.message;
  const t = ctx.thread;
  const sarah = U.lower(U.setting(ctx, 'sarah_upn', ''));
  // People already on the thread, including those the employee left out of the meeting.
  const known = new Set([...(t.client_addresses || []), ...(t.other_internal || [])].map(U.lower));
  const emp = employeeOf(S);
  const self = emp ? [U.lower(emp.upn), U.lower(U.employeeAddress(emp))] : [];
  const add = U.unique([msg.from_address, ...(msg.to_addresses || []), ...(msg.cc_addresses || [])].map(U.lower))
    .filter((a) => a && a !== sarah && !self.includes(a) && !known.has(a));
  return add;
}

function decideClient(S, parsed) {
  const ctx = S.ctx;
  const t = ctx.thread;
  const emp = employeeOf(S);
  const cls = parsed.ok ? parsed.value : null;

  // Anyone the client adds to the thread (their EA, a colleague) becomes a
  // client, and a client's display name is learned from their own reply.
  const add = newPeople(S);
  const names = { ...(t.client_names || {}) };
  const from = U.lower(ctx.message.from_address);
  let learned = false;
  // Display name first; else the first name they sign with ("Thanks, Dana").
  const fromName = U.sanitizeName(ctx.message.from_name) || singleFirstName(cls && cls.sender_first_name);
  const fromClient = (t.client_addresses || []).map(U.lower).includes(from) || add.includes(from);
  if (fromName && !names[from] && fromClient) {
    names[from] = fromName;
    learned = true;
  }
  for (const a of add) {
    if (!names[a]) names[a] = U.sanitizeName((ctx.message.recipient_names || {})[a]);
  }
  if (add.length || learned) {
    S.addClients = { client_addresses: U.unique([...(t.client_addresses || []), ...add]), client_names: names };
  }

  if (!cls) return { type: 'escalate', reason: "I couldn't interpret the client's reply", handoff: false };
  const intent = cls.intent;
  const why = (base) => `${base}${cls.summary ? `: ${cls.summary}` : ''}`;
  const ack = { type: 'ignore', disposition: 'client_ack', attach: true, touch: true };

  // "Are you a bot?": answer honestly in any open state, then carry on.
  if (intent === 'ask_if_ai') return { type: 'ai_reply' };
  // Length / format / location / bringing someone: answered from the thread's
  // own facts, in any open state. Anything else stays a hand-off.
  if (intent === 'logistics' && ['duration', 'format', 'location', 'add_attendee'].includes(cls.logistics_topic)) {
    return { type: 'logistics_reply', topic: cls.logistics_topic };
  }

  if (t.state === 'BOOKED') {
    if (intent === 'thanks' || intent === 'accept') return ack;
    // "Can we move it?": a reschedule round. The existing event is moved (not
    // re-created) once the employee confirms the new time. Cancelling still
    // goes to the employee.
    if (['reschedule', 'counter', 'reject_all'].includes(intent)) {
      if (cls.other_timezone && !sameZone(cls.other_timezone, emp.timezone)) {
        return { type: 'escalate', reason: `The client wants to move the meeting to a time in ${cls.other_timezone}; I only schedule in ${emp.timezone}`, handoff: true };
      }
      const today0 = DateTime.fromISO(ctx.now, { setZone: true }).setZone(emp.timezone).toISODate();
      const rtimes = sanitizeTimes(cls.proposed_times);
      const rcons = sanitizeConstraints(cls.constraints, today0);
      if (rtimes.length) return { type: 'counter_times', times: rtimes, constraints: rcons };
      return { type: 'propose', reason: 'reschedule', constraints: rcons };
    }
    return { type: 'escalate', reason: why('Client wrote after the meeting was booked'), handoff: true, question: cls.question };
  }
  if (t.state === 'AWAITING_VIC' || t.state === 'CLIENT_ACCEPTED') {
    // A group member who hadn't answered says the time works: note it for Vic's YES.
    if (intent === 'accept' && G.isGroup(t)) {
      const offer = acceptedOfferOf(ctx);
      const who = G.voters(t, from, cls.answering_for, names);
      if (offer && who.length && acceptedOptions(cls).includes(offer.option_no)) {
        S.setResponses = G.record(t.responses, who, [offer.start], ctx.now);
      }
    }
    if (intent === 'thanks' || intent === 'accept' || intent === 'delegate') return ack;
    return { type: 'escalate', reason: why('Client wrote again while I was waiting on your confirmation'),
             handoff: intent === 'question', question: cls.question };
  }

  // PROPOSED or STALLED
  const today = DateTime.fromISO(ctx.now, { setZone: true }).setZone(emp.timezone).toISODate();
  const times = sanitizeTimes(cls.proposed_times);
  const constraints = sanitizeConstraints(cls.constraints, today);
  S.avoidNamed = constraints.avoid_dates;   // kept even when the action carries no constraints (an accept)
  if (G.isGroup(t) && (intent === 'accept' || (intent === 'counter' && times.length))) {
    const g = decideGroupAnswer(S, cls, times, constraints, from, names);
    if (g) return g;
  }
  switch (intent) {
    case 'accept': {
      const offer = threadOffers(ctx).find((o) => o.status === 'offered' && o.option_no === cls.accepted_option);
      if (offer) return { type: 'accept_offer', offer_id: offer.id };
      // An option from an earlier email (numbers are unique per thread): take
      // that exact time again if it's still free.
      const old = threadOffers(ctx).find((o) => o.option_no === cls.accepted_option);
      if (old) {
        const st = DateTime.fromISO(old.start, { setZone: true }).setZone(emp.timezone);
        return { type: 'counter_times', times: [{ date: st.toISODate(), time: st.toFormat('HH:mm') }], constraints };
      }
      if (times.length) {
        if (cls.other_timezone && !sameZone(cls.other_timezone, emp.timezone)) {
          return { type: 'escalate', reason: `The client proposed a time in ${cls.other_timezone}; I only schedule in ${emp.timezone}`, handoff: true };
        }
        return { type: 'counter_times', times, constraints };
      }
      return { type: 'escalate', reason: why("The client accepted, but I couldn't tell which option"), handoff: false };
    }
    case 'counter':
      if (cls.other_timezone && !sameZone(cls.other_timezone, emp.timezone)) {
        return { type: 'escalate', reason: `The client proposed times in ${cls.other_timezone}; I only schedule in ${emp.timezone}`, handoff: true };
      }
      if (times.length) return { type: 'counter_times', times, constraints };
      if (hasConstraints(constraints)) return { type: 'propose', reason: 'new_round', constraints };
      // "None of those, anything later?": no usable dates, so offer a fresh
      // round after the last offered day (max_rounds still caps this).
      // "I can't do the 11th" is no reason to skip ahead: same window, minus that day.
      return { type: 'propose', reason: 'new_round', constraints, shiftAfterLast: !hasAvoid(constraints) };
    case 'reject_all':
      return { type: 'propose', reason: 'new_round', constraints, shiftAfterLast: !hasConstraints(constraints) && !hasAvoid(constraints) };
    case 'thanks':
      return ack;
    case 'delegate':
      return { type: 'ignore', disposition: 'client_delegated', attach: true, touch: true };
    case 'own_link':
      return { type: 'escalate', reason: 'The client sent their own booking link', handoff: true };
    case 'question':
      return { type: 'escalate', reason: why('The client asked a question'), handoff: true, question: cls.question };
    default:
      return { type: 'escalate', reason: why(`The client's reply needs a person (${intent})`), handoff: true, question: cls.question };
  }
}

// The option numbers a reply accepts ("1 or 3 works" → [1, 3]).
function acceptedOptions(cls) {
  const list = Array.isArray(cls.accepted_options) ? cls.accepted_options : [];
  return U.unique([...list, cls.accepted_option].filter((n) => Number.isInteger(n)));
}

const acceptedOfferOf = (ctx) => threadOffers(ctx).find((o) => o.id === (ctx.thread || {}).accepted_offer_id) || null;

// A group member picks options or suggests a time. null → handle it as in a
// one-person thread (e.g. an option from an earlier email).
function decideGroupAnswer(S, cls, times, constraints, from, names) {
  const t = S.ctx.thread;
  const who = G.voters(t, from, cls.answering_for, names);
  if (!who.length) {
    return { type: 'escalate', reason: `${from} replied to the group, but I couldn't tell whose answer it was`, handoff: false };
  }
  if (cls.intent === 'counter' || !acceptedOptions(cls).length) {
    if (cls.other_timezone && !sameZone(cls.other_timezone, employeeOf(S).timezone)) return null;
    return times.length ? { type: 'counter_times', times, constraints, voters: who } : null;
  }
  const open = threadOffers(S.ctx).filter((o) => o.status === 'offered' && acceptedOptions(cls).includes(o.option_no));
  if (!open.length) return null;
  return { type: 'group_answer', voters: who, starts: open.map((o) => o.start) };
}

function decideConfirmation(S, parsed) {
  const ctx = S.ctx;
  const t = ctx.thread;
  const emp = employeeOf(S);
  const cls = parsed.ok ? parsed.value : { decision: 'unclear', proposed_times: [], constraints: {} };
  const today = DateTime.fromISO(ctx.now, { setZone: true }).setZone(emp.timezone).toISODate();
  S.avoidNamed = sanitizeConstraints(cls.constraints, today).avoid_dates;   // "No, and not the 11th"
  // A booking is already queued (e.g. waiting for shadow approval): a second
  // YES (or anything else) must not queue another one.
  if ((ctx.open_outbox || []).some((o) => o.kind === 'create_booking')) {
    return { type: 'ignore', disposition: 'ignored_booking_in_progress', attach: true };
  }
  switch (cls.decision) {
    case 'yes':
      return { type: 'book' };
    case 'nudge':
      // "Chase Priya": only when someone in the group hasn't answered.
      if (G.isGroup(t) && G.pending(t, t.responses).length) return { type: 'nudge' };
      if (!t.vic_clarify_asked) return { type: 'clarify' };
      return { type: 'escalate', reason: "I couldn't understand your reply to the confirmation request", handoff: false };
    case 'no':
      return { type: 'propose', reason: 'employee_declined', decline_offer: t.accepted_offer_id };
    case 'alternative': {
      const times = sanitizeTimes(cls.proposed_times);
      const c = hasConstraints(sanitizeConstraints(cls.constraints, today))
        ? sanitizeConstraints(cls.constraints, today) : constraintsFromTimes(times);
      return { type: 'propose', reason: 'employee_declined', decline_offer: t.accepted_offer_id, constraints: c || undefined };
    }
    default:
      if (!t.vic_clarify_asked) return { type: 'clarify' };
      return { type: 'escalate', reason: "I couldn't understand your reply to the confirmation request", handoff: false };
  }
}

function decideEmployeeInThread(S, parsed) {
  if (parsed.ok && parsed.value.intent === 'take_over') return { type: 'close', reason: `${employeeOf(S).first_name} took over the thread` };
  return { type: 'ignore', disposition: 'employee_note', attach: true };
}

// ---------------------------------------------------------------------------
// step 3: act
// ---------------------------------------------------------------------------
function act(S, calResp) {
  if (S.done) return S;
  S.plan = basePlan(S.ctx);
  let busy = null;
  if (S.calendar) {
    S.calendar = null;
    if (needsReconnect(calResp)) {
      S.log.push('calendar read: the employee\'s token is dead (needs reconnect)');
      S.action = { type: 'escalate', reason: reconnectReason(S.ctx), handoff: false, origin: S.action, needs_reconnect: true };
    } else if (!calResp || calResp.error || !Array.isArray(calResp.value)) {
      S.log.push(`calendar read failed: ${JSON.stringify((calResp && calResp.error) || calResp).slice(0, 300)}`);
      S.action = { type: 'escalate', reason: "I couldn't read your calendar (Microsoft Graph error)", handoff: false, origin: S.action };
    } else {
      // While rescheduling, the meeting being moved doesn't block anything.
      const moving = S.ctx.thread && S.ctx.thread.booked_event_id;
      busy = SL.busyFromEvents(calResp.value).filter((b) => !moving || b.id !== moving);
      if (calResp['@odata.nextLink']) {
        // More events than one page: deciding on a partial calendar could double-book.
        S.action = { type: 'escalate', reason: 'Your calendar had more events than I can read in one request', handoff: false, origin: S.action };
      }
    }
  }
  if (S.addClients) Object.assign(S.plan.thread.set, S.addClients);
  if (S.setResponses) S.plan.thread.set.responses = S.setResponses;

  const a = S.action;
  const handlers = { ignore: doIgnore, start: doStart, propose: doPropose, accept_offer: doAcceptOffer,
                     counter_times: doCounterTimes, book: doBook, escalate: doEscalate, close: doClose,
                     stall: doStall, remind: doRemind, clarify: doClarify, notify_no_clients: doNoClients, ai_reply: doAiReply, logistics_reply: doLogisticsReply,
                     group_answer: doGroupAnswer, nudge: doNudge, ...A.HANDLERS };
  const h = handlers[a.type];
  if (!h) throw new Error(`unknown action ${a.type}`);
  h(S, a, busy);
  rememberAvoidDates(S);

  requestDraft(S);
  return S;
}

// Dates to avoid named in a reply that didn't start a new round ("Thursday
// works; I can't do the 11th") still belong on the thread, for any later round.
function rememberAvoidDates(S) {
  const t = S.ctx.thread;
  const set = S.plan.thread.set;
  if (!t || !S.plan.thread.id || set.constraints) return;
  const saved = (t.constraints || {}).avoid_dates || [];
  const all = avoidDates(S);
  if (all.length > saved.length) set.constraints = { ...(t.constraints || {}), avoid_dates: all };
}

function requestDraft(S) {
  if (S.email && U.setting(S.ctx, 'llm_drafting', true) !== false) {
    S.llm = L.buildRequest(S.ctx, P.draftPrompt(S.email.facts), { temperature: 0.4, maxTokens: 4096 });
  }
}

// The broker's answer when the employee's Microsoft sign-in is expired or revoked.
function needsReconnect(resp) {
  const e = resp && resp.error;
  return !!(e && e.status === 409 && e.body && e.body.error && e.body.error.code === 'NeedsReconnect');
}

function reconnectReason(ctx) {
  const link = D.portalLink(ctx, '/connect');
  return 'Sarah lost access to your calendar (your Microsoft sign-in for Sarah expired or was revoked). '
    + `Reconnect at ${link || 'the Sarah portal'} and then handle this thread yourself`;
}

function touchIfClient(S) {
  if (S.route.kind === 'client_reply') S.plan.thread.set.touch_inbound = true;
}

function doIgnore(S, a) {
  const ctx = S.ctx;
  S.plan.message.disposition = a.disposition;
  if (!(a.attach && ctx.thread)) S.plan.thread.id = null;
  if (a.touch) touchIfClient(S);
  if (a.notice) {
    // Paused, or calendar not connected: tell the employee why nothing happened.
    const emp = employeeOf(S);
    const mail = a.notice === 'paused' ? D.vicPausedMail(ctx, emp, (ctx.message || {}).subject)
                                       : D.vicNotConnectedMail(ctx, emp, (ctx.message || {}).subject);
    outboxInternal(S, 'vic_notice', mail, { no_thread: !S.plan.thread.id });
  }
  if (a.alert) {
    const m = ctx.message || {};
    S.plan.outbox.push({
      kind: 'notify_internal', purpose: 'alert', no_thread: !ctx.thread, needs_approval: false,
      payload: alertMail(ctx, `Ignored an email (${a.disposition})`,
        `Disposition: ${a.disposition}\nFrom: ${m.from_address}\nSubject: ${m.subject}\nAuth header: ${JSON.stringify((m.headers || {}).auth_as || null)}\n\n${String(m.body_text || '').slice(0, 1000)}`),
    });
  }
}

function alertMail(ctx, subject, body) {
  return {
    to: [{ address: U.lower(U.setting(ctx, 'alert_address', '')), name: '' }], cc: [], bcc: [],
    subject: `[Sarah] ${subject}`, body_text: body,
    body_html: `<pre style="font-family:Consolas,monospace;white-space:pre-wrap">${U.htmlEscape(body)}</pre>`,
  };
}

// The emails the client has already seen (load_context filters them), as
// { from, text }. First names only: display names come from the client.
function conversation(S) {
  const ctx = S.ctx;
  const t = threadView(S);
  const emp = employeeOf(S);
  const sarah = U.lower(U.setting(ctx, 'sarah_upn', ''));
  const who = (a) => {
    const addr = U.lower(a);
    if (addr === sarah) return 'Sarah';
    if (addr === U.lower(emp.upn) || addr === U.employeeAddress(emp)) return emp.first_name;
    const n = U.firstName((t.client_names || {})[addr], addr);
    return n === 'there' ? 'Client' : n;
  };
  return (ctx.history || []).filter((h) => h.body).map((h) => ({ from: who(h.from_address), text: String(h.body).slice(0, 800) }));
}

function facts(S, purpose, extra = {}) {
  const t = threadView(S);
  const emp = employeeOf(S);
  const names = t.client_names || {};
  // Unknown names are left out ("Dana" rather than "Dana and there"); with no
  // known name at all the greeting is "Hi there".
  const known = (t.client_addresses || []).map((a) => U.firstName(names[a], a)).filter((n) => n !== 'there');
  const firsts = known.length ? known : ['there'];
  return {
    purpose,
    employee_first: emp.first_name,
    employee_full: emp.display_name,
    company: U.setting(S.ctx, 'company_name', ''),
    recipient_first_names: firsts,
    names: U.joinNames(firsts),
    duration_min: t.duration_min,
    location: F.locationPhrase(t.location_type, t.location_text),
    location_type: t.location_type,
    bcc: !!emp.bcc_after_intro,
    client_last_message: S.route.kind === 'client_reply' ? S.ctx.message.body_text : null,
    intro_email: S.route.kind === 'new_trigger' ? S.ctx.message.body_text : null,
    conversation: conversation(S),
    ...groupFollowup(t, purpose),
    ...extra,
  };
}

// A follow-up in a group with some answers in: aimed at whoever is silent.
function groupFollowup(t, purpose) {
  if (purpose !== 'followup' || !G.isGroup(t)) return {};
  const answered = Object.keys(t.responses || {});
  const waiting = G.pending(t, t.responses);
  if (!answered.length || !waiting.length) return {};
  const first = (a) => U.firstName((t.client_names || {})[a], a);
  return { answered: U.joinNames(answered.map(first)), waiting_on: U.joinNames(waiting.map(first)) };
}

// Queue a client email. Its words are drafted in finish().
function queueClientEmail(S, purpose, fill, extra = {}) {
  const t = threadView(S);
  const emp = employeeOf(S);
  const target = S.ctx.reply_target;
  if (!target || !target.graph_message_id) throw new Error('no message to reply to for a client email');
  S.email = {
    purpose,
    fill,
    recipients: D.clientRecipients(t, emp, purpose),
    allowed: [...(t.client_addresses || []), ...(t.other_internal || []), U.employeeAddress(emp)],
    reply_target: {
      graph_message_id: target.graph_message_id, from_address: target.from_address, from_name: target.from_name,
      subject: target.subject, event_at: target.event_at, body_text: target.body_text,
    },
    facts: facts(S, purpose, { ...extra.facts,
      ...(extra.mentions ? { open_times: extra.mentions.open_text, asked_about: extra.mentions.asked_text } : {}) }),
    mentions: extra.mentions || null,
    depends_on_ref: extra.depends_on_ref || null,
  };
}

// The days and times this email may name, or null to forbid them all.
function mentionsFor(S, open, asked = {}) {
  if (U.setting(S.ctx, 'llm_free_dates', true) === false) return null;
  const said = S.route.kind === 'client_reply' ? S.ctx.message.body_text : '';
  return F.mentionable({ open, ...asked }, employeeOf(S).timezone, said);
}

// What the client asked about, for mentionFor: the times they named, or the
// days of their window (capped: a month of names is enough).
function askedMentions(a) {
  const c = a.constraints || {};
  const dates = [];
  if (c.earliest_date) {
    const end = c.latest_date || c.earliest_date;
    for (let d = DateTime.fromISO(c.earliest_date), i = 0; d.toISODate() <= end && i < 31; d = d.plus({ days: 1 }), i++) dates.push(d.toISODate());
  } else if (c.latest_date) dates.push(c.latest_date);
  return { asked: a.askedStarts || [], askedDates: dates, askedDays: c.days_of_week || [] };
}

// Offer a set of slots. If there are more legal times than the default picks,
// the model chooses among them first (choose() then calls placeOffer).
function offerSlots(S, picked, round, purpose, asked = null, askedInfo = {}) {
  const offer = { slots: picked.slots, round, purpose, asked, askedInfo, why: null };
  const choices = U.setting(S.ctx, 'llm_choose_times', true) === false ? [] : SL.shortlist(picked.pool || [], picked.slots);
  if (choices.length <= picked.slots.length) return placeOffer(S, offer);
  const t = threadView(S);
  const zone = employeeOf(S).timezone;
  S.pendingOffer = { ...offer, choices };
  S.choice = L.buildRequest(S.ctx, P.choosePrompt({
    count: picked.slots.length,
    employeeFirst: employeeOf(S).first_name,
    meeting: `${t.duration_min}-minute ${F.locationPhrase(t.location_type, t.location_text)}`,
    optionsText: choices.map((c, i) => `${i + 1}. ${F.formatSpoken(c.start, zone)}`).join('\n'),
    conversation: conversation(S),
    latest: S.route.kind === 'client_reply' ? S.ctx.message.body_text : null,
    intro: S.route.kind === 'new_trigger' ? S.ctx.message.body_text : null,
  }), { temperature: 0, maxTokens: 4096, extraSetting: 'llm_choice_extra_body' });
}

// The model's picks, if they are legal: exactly the right number of different
// options from the list, not overlapping, and over two days when the list
// allows it. Anything else means the default slots stand.
function legalPicks(picks, { slots, choices }) {
  if (!Array.isArray(picks) || picks.length !== slots.length) return null;
  if (new Set(picks).size !== picks.length) return null;
  if (!picks.every((n) => Number.isInteger(n) && n >= 1 && n <= choices.length)) return null;
  const chosen = picks.map((n) => choices[n - 1]).sort((a, b) => a.start.localeCompare(b.start));
  if (chosen.some((c, i) => i > 0 && Date.parse(chosen[i - 1].end) > Date.parse(c.start))) return null;
  const days = (list) => new Set(list.map((c) => c.start.slice(0, 10))).size;
  if (slots.length > 1 && days(choices) > 1 && days(chosen) < 2) return null;
  return chosen.map((c, i) => ({ ...c, option_no: i + 1 }));
}

function choose(S, resp) {
  const p = S.pendingOffer;
  S.choice = null;
  S.pendingOffer = null;
  if (!p) return S;
  const parsed = L.parseModelJson(resp, 'choice');
  const reason = parsed.ok ? String(parsed.value.reason || '').slice(0, 300) : '';
  const picks = parsed.ok ? legalPicks(parsed.value.picks, p) : null;
  if (!parsed.ok) S.log.push(`time choice failed, using the default times: ${parsed.error}`);
  else if (!(parsed.value.picks || []).length) S.log.push(`time choice: no stated preference (${reason})`);
  else if (!picks) S.log.push(`time choice not legal, using the default times: ${JSON.stringify(parsed.value.picks).slice(0, 100)}`);
  else S.log.push(`time choice: ${reason}`);
  placeOffer(S, { ...p, slots: picks || p.slots, why: picks ? reason : null });
  requestDraft(S);
  return S;
}

// Offers, holds, and the email.
function placeOffer(S, { slots, round, purpose, asked, askedInfo, why }) {
  const emp = employeeOf(S);
  const t = threadView(S);
  // Option numbers are unique per thread (round 2 is 4–6, …), so "option 2"
  // from an older email can never be mistaken for a newer option 2.
  const offset = Math.max(0, ...threadOffers(S.ctx).map((o) => o.option_no));
  const offers = slots.map((s, i) => ({ ref: `o${i + 1}`, round, option_no: offset + s.option_no, start: s.start, end: s.end,
                                        score: s.score, flags: s.flags }));
  S.plan.offers.insert.push(...offers);
  if (holdsEnabled(S.ctx)) {
    for (const o of offers) {
      S.plan.outbox.push({
        kind: 'create_hold', purpose: 'hold', offer_ref: o.ref, needs_approval: false,
        payload: { employee_upn: U.lower(emp.upn), start: o.start, end: o.end, subject: `Hold: ${D.clientLabel(t)} (pending)` },
      });
    }
  }
  // What the client sees: bullets without option numbers (slot_style
  // 'bullets', the default), or the numbered list ('numbered'). The option
  // numbers still exist internally; the classifier maps "Tuesday works" to one.
  const slotsText = U.setting(S.ctx, 'slot_style', 'bullets') === 'numbered'
    ? F.formatSlotList(offers, emp.timezone) : F.formatSlotOptions(offers, emp.timezone);
  const was = movingFrom(S);
  queueClientEmail(S, purpose, { slotsText, askedText: asked || undefined },
                   { facts: { asked: !!asked, why_these_times: why || null },
                     mentions: mentionsFor(S, offers.map((o) => o.start), { ...askedInfo, asked: [...(askedInfo.asked || []), ...(was ? [was.start] : [])] }) });
  S.email.optional = asked ? (D.OPTIONAL_PLACEHOLDERS[purpose] || []) : [];
}

function doStart(S, a, busy) {
  S.plan.thread.create = a.create;
  S.plan.thread.id = null;
  const emp = employeeOf(S);
  const r = SL.pickSlots(slotParams(S, busy, { constraints: a.create.constraints }));
  S.log.push(`slots: ${r.note} (${r.considered} candidates)`);
  if (!r.slots.length) {
    return doEscalate(S, { reason: noSlotsReason(S, r, (w) =>
      `No open times between ${shortDate(w.first)} and ${shortDate(w.end.minus({ days: 1 }))} fit your calendar rules`), handoff: true });
  }
  S.plan.thread.transitions.push('PROPOSED');
  Object.assign(S.plan.thread.set, { round_count: 1, employee_moved_to_bcc: !!emp.bcc_after_intro });
  offerSlots(S, r, 1, 'intro');
}

function doPropose(S, a, busy) {
  const ctx = S.ctx;
  const t = ctx.thread;
  const maxRounds = U.setting(ctx, 'max_rounds', 4);
  // A reschedule (from BOOKED) starts a fresh count of rounds.
  const rounds = t.state === 'BOOKED' ? 0 : t.round_count;
  if (rounds >= maxRounds && a.reason !== 'followup') {
    return doEscalate(S, { reason: `No agreement after ${rounds} rounds of times`, handoff: true });
  }

  const constraints = proposeConstraints(S, a);
  const windowStart = proposeWindowStart(S, a);
  // Retiring this thread's live offers frees their slots for the new round.
  const live = liveThreadOffers(ctx);
  const excludeStarts = threadOffers(ctx).map((o) => o.start);
  let r = SL.pickSlots(slotParams(S, busy, { constraints, windowStart, excludeStarts }));
  S.log.push(`slots: ${r.note} (${r.considered} candidates)`);
  let windowFull = false;
  if (!r.slots.length && hasConstraints(a.constraints) && r.note !== 'beyond_horizon') {
    // Nothing open in the window the client asked for: offer the closest open
    // times from its start, and say that window is booked.
    const from = a.constraints.earliest_date;
    r = SL.pickSlots(slotParams(S, busy, {
      constraints: {}, excludeStarts,
      windowStart: from ? DateTime.fromISO(from, { zone: employeeOf(S).timezone }).toISO() : null,
    }));
    S.log.push(`asked window full; closest after it: ${r.note} (${r.considered} candidates)`);
    windowFull = r.slots.length > 0;
  }
  if (!r.slots.length) {
    return doEscalate(S, { reason: noSlotsReason(S, r, () => 'I ran out of open times that fit'), handoff: true });
  }

  const extra = a.extraUpdates || [];
  const declined = live.filter((o) => o.id === a.decline_offer);
  const retiring = live.filter((o) => o.id !== a.decline_offer && !extra.some((x) => x.id === o.id));
  releaseOffers(S, declined, 'declined');
  releaseOffers(S, retiring, 'superseded');
  for (const x of extra) {
    const o = live.find((y) => y.id === x.id);
    if (o) releaseOffers(S, [o], x.status);
  }

  if (t.state !== 'PROPOSED') S.plan.thread.transitions.push('PROPOSED');
  Object.assign(S.plan.thread.set, { round_count: rounds + 1, constraints: { ...constraints, avoid_dates: avoidDates(S, a) } });
  // New times: the group answers afresh (a follow-up re-shares the same round's times).
  if (G.isGroup(t) && a.reason !== 'followup') S.plan.thread.set.responses = {};
  if (a.reason === 'followup') S.plan.thread.set.followup_sent = true;
  touchIfClient(S);

  let purpose = { new_round: 'new_round', followup: 'followup', taken: 'taken', reschedule: 'reschedule_round',
                  employee_declined: 'employee_declined', counter_unavailable: 'counter_unavailable',
                  group_no_overlap: 'group_no_overlap' }[a.reason] || 'new_round';
  if (windowFull && purpose === 'new_round') purpose = 'window_unavailable';
  // What the client asked for, in code-written words, for {{ASKED}}.
  const asked = ['new_round', 'counter_unavailable', 'window_unavailable'].includes(purpose)
    ? (a.askedText || (hasConstraints(a.constraints) ? F.askedWindowText(a.constraints) : null)) : null;
  offerSlots(S, r, rounds + 1, purpose, asked, askedMentions(a));
}

// Client (or counter-proposal) picked a slot that passed its re-check.
function acceptFlow(S, slot, flags) {
  const ctx = S.ctx;
  const t = ctx.thread;
  const emp = employeeOf(S);
  const live = liveThreadOffers(ctx);

  if (slot.id) {
    S.plan.offers.update.push({ id: slot.id, status: 'accepted' });
    S.plan.thread.set.accepted_offer_id = slot.id;
  } else {
    const optionNo = Math.max(0, ...threadOffers(ctx).map((o) => o.option_no)) + 1;
    S.plan.offers.insert.push({ ref: 'acc', round: Math.max(1, t.round_count), option_no: optionNo,
                                start: slot.start, end: slot.end, score: slot.score || 0, flags: flags || [], status: 'accepted' });
    S.plan.thread.set.accepted_offer_ref = 'acc';
    if (holdsEnabled(ctx)) {
      S.plan.outbox.push({ kind: 'create_hold', purpose: 'hold', offer_ref: 'acc', needs_approval: false,
        payload: { employee_upn: U.lower(emp.upn), start: slot.start, end: slot.end, subject: `Hold: ${D.clientLabel(t)} (pending)` } });
    }
  }
  releaseOffers(S, live.filter((o) => o.id !== slot.id), 'superseded');

  S.plan.thread.transitions.push('CLIENT_ACCEPTED', 'AWAITING_VIC');
  S.plan.thread.set.vic_clarify_asked = false;
  touchIfClient(S);

  const when = F.formatSlot(slot.start, slot.end, emp.timezone);
  const was = movingFrom(S);
  outboxInternal(S, 'vic_confirmation', D.vicConfirmationMail(ctx, emp, threadView(S), slot, when, flags, tidToken(S),
    was ? F.formatSlot(was.start, was.end, emp.timezone) : null));
  queueClientEmail(S, 'ack', { timeText: F.formatSpoken(slot.start, emp.timezone) }, { mentions: mentionsFor(S, [slot.start]) });
}

function doAcceptOffer(S, a, busy) {
  const ctx = S.ctx;
  const offer = threadOffers(ctx).find((o) => o.id === a.offer_id);
  if (!offer || offer.status !== 'offered') {
    return doEscalate(S, { reason: 'The client accepted an option that is no longer open', handoff: false });
  }
  const check = SL.checkSlot(slotParams(S, busy), offer.start, offer.end, 'recheck');
  if (!check.ok) {
    S.log.push(`accepted slot failed re-check: ${check.reason}`);
    return doPropose(S, { reason: 'taken', extraUpdates: [{ id: offer.id, status: 'expired' }] }, busy);
  }
  acceptFlow(S, offer, check.flags);
}

function doCounterTimes(S, a, busy) {
  const ctx = S.ctx;
  const t = ctx.thread;
  const emp = employeeOf(S);
  for (const time of a.times) {
    const start = DateTime.fromISO(`${time.date}T${time.time}`, { zone: emp.timezone });
    if (!start.isValid) continue;
    const end = start.plus({ minutes: t.duration_min });
    const s = start.toUTC().toISO({ suppressMilliseconds: true });
    const e = end.toUTC().toISO({ suppressMilliseconds: true });
    const check = SL.checkSlot(slotParams(S, busy), s, e, 'propose');
    S.log.push(`counter ${time.date} ${time.time}: ${check.ok ? 'ok' : check.reason}`);
    if (check.ok && a.voters) return groupCounter(S, { start: s, end: e, score: check.score, flags: check.flags }, a.voters, busy);
    if (check.ok) return acceptFlow(S, { start: s, end: e, score: check.score }, check.flags);
  }
  const c = counterFallbackConstraints(a);
  const first = a.times.map((x) => DateTime.fromISO(`${x.date}T${x.time}`, { zone: emp.timezone })).find((d) => d.isValid);
  const askedText = first ? F.askedTimeText(first.toISO(), emp.timezone) : null;
  const askedStarts = a.times.map((x) => DateTime.fromISO(`${x.date}T${x.time}`, { zone: emp.timezone })).filter((d) => d.isValid).map((d) => d.toISO());
  return doPropose(S, { reason: 'counter_unavailable', constraints: c || undefined, askedText, askedStarts }, busy);
}

// ---------------------------------------------------------------------------
// group meetings
// ---------------------------------------------------------------------------
const firstNames = (t, addrs) => addrs.map((a) => U.firstName((t.client_names || {})[a], a));

// A group member said which of the open times work for them.
function doGroupAnswer(S, a, busy) {
  const ctx = S.ctx;
  const t = threadView(S);
  const responses = G.record(t.responses, a.voters, a.starts, ctx.now);
  const live = liveThreadOffers(ctx).filter((o) => o.status === 'offered');
  const common = G.viable(live, responses);
  if (!common.length) {
    S.log.push(`group: no open time works for everyone who answered (${Object.keys(responses).join(', ')})`);
    return doPropose(S, { reason: 'group_no_overlap' }, busy);
  }
  const waiting = G.pending(t, responses);
  if (!waiting.length) {
    // Everyone agreed: the earliest common time that's still free goes to Vic.
    for (const o of [...common].sort((x, y) => x.start.localeCompare(y.start))) {
      const check = SL.checkSlot(slotParams(S, busy), o.start, o.end, 'recheck');
      S.log.push(`group: everyone can do ${o.start}: ${check.ok ? 'ok' : check.reason}`);
      if (check.ok) {
        S.plan.thread.set.responses = responses;
        return acceptFlow(S, o, check.flags);
      }
    }
    return doPropose(S, { reason: 'taken', extraUpdates: common.map((o) => ({ id: o.id, status: 'expired' })) }, busy);
  }
  // Still waiting on someone. Times anyone ruled out are dropped; no
  // last_inbound touch, so the follow-up and stall timers keep running for
  // whoever hasn't answered.
  S.plan.thread.set.responses = responses;
  releaseOffers(S, live.filter((o) => !common.includes(o)), 'declined');
  const view = threadView(S);
  queueClientEmail(S, 'group_partial', { slotsText: slotsTextFor(S, common) }, {
    facts: { answered: U.joinNames(firstNames(view, a.voters)), waiting_on: U.joinNames(firstNames(view, waiting)),
             open_count: common.length },
    mentions: mentionsFor(S, common.map((o) => o.start)),
  });
  S.log.push(`group: waiting on ${waiting.join(', ')}; ${common.length} time(s) still work`);
}

function slotsTextFor(S, offers) {
  const zone = employeeOf(S).timezone;
  return U.setting(S.ctx, 'slot_style', 'bullets') === 'numbered' ? F.formatSlotList(offers, zone) : F.formatSlotOptions(offers, zone);
}

// A group member suggested a time that's free for the employee: ask the
// others about it (a round of one), counting the suggester as a yes.
function groupCounter(S, slot, voters, busy) {
  const ctx = S.ctx;
  const t = ctx.thread;
  const responses = G.record({}, voters, [slot.start], ctx.now);
  if (!G.pending(t, responses).length) return acceptFlow(S, slot, slot.flags);
  const maxRounds = U.setting(ctx, 'max_rounds', 4);
  if (t.round_count >= maxRounds) return doEscalate(S, { reason: `No agreement after ${t.round_count} rounds of times`, handoff: true });
  releaseOffers(S, liveThreadOffers(ctx), 'superseded');
  Object.assign(S.plan.thread.set, { round_count: t.round_count + 1, responses });
  if (t.state !== 'PROPOSED') S.plan.thread.transitions.push('PROPOSED');
  touchIfClient(S);
  const view = threadView(S);
  placeOffer(S, { slots: [{ ...slot, option_no: 1 }], round: t.round_count + 1, purpose: 'group_counter', asked: null, askedInfo: { asked: [slot.start] }, why: null });
  S.email.facts = { ...S.email.facts, answered: U.joinNames(firstNames(view, voters)),
                    waiting_on: U.joinNames(firstNames(view, G.pending(t, responses))) };
}

// Follow-up went unanswered by part of the group. If the people who did
// answer share a time, Vic decides: book it, or have Sarah chase the rest.
function doGroupStall(S) {
  const ctx = S.ctx;
  const t = ctx.thread;
  const emp = employeeOf(S);
  const responses = t.responses || {};
  const live = liveThreadOffers(ctx).filter((o) => o.status === 'offered');
  const common = G.viable(live, responses).sort((x, y) => x.start.localeCompare(y.start));
  const silent = G.pending(t, responses);
  const agreed = Object.keys(responses);
  if (!common.length) {
    return doEscalate(S, { reason: `${U.joinNames(firstNames(t, silent))} never replied, and the others didn't agree on a time`, handoff: false });
  }
  const offer = common[0];
  S.plan.offers.update.push({ id: offer.id, status: 'accepted' });
  S.plan.thread.set.accepted_offer_id = offer.id;
  releaseOffers(S, live.filter((o) => o.id !== offer.id), 'superseded');
  S.plan.thread.transitions.push('CLIENT_ACCEPTED', 'AWAITING_VIC');
  S.plan.thread.set.vic_clarify_asked = false;
  outboxInternal(S, 'vic_confirmation', D.vicGroupConfirmationMail(ctx, emp, t, offer,
    F.formatSlot(offer.start, offer.end, emp.timezone), offer.flags, tidToken(S),
    { agreed: firstNames(t, agreed), silent: firstNames(t, silent) }));
}

// Vic: "chase Priya". Back to waiting on the group, with the agreed time on
// the table; the follow-up flag is set so the stall timer comes round again.
function doNudge(S) {
  const ctx = S.ctx;
  const t = ctx.thread;
  const offer = acceptedOfferOf(ctx);
  if (!offer) return doEscalate(S, { reason: 'You asked me to follow up, but I lost track of the agreed time', handoff: false });
  S.plan.offers.update.push({ id: offer.id, status: 'offered' });
  Object.assign(S.plan.thread.set, { accepted_offer_id: null, followup_sent: true });
  S.plan.thread.transitions.push('PROPOSED');
  const silent = G.pending(t, t.responses);
  queueClientEmail(S, 'group_nudge', { slotsText: slotsTextFor(S, [offer]) }, {
    facts: { answered: U.joinNames(firstNames(t, Object.keys(t.responses || {}))), waiting_on: U.joinNames(firstNames(t, silent)) },
    mentions: mentionsFor(S, [offer.start]),
  });
}

function doBook(S, a, busy) {
  const ctx = S.ctx;
  const t = ctx.thread;
  const emp = employeeOf(S);
  const offer = threadOffers(ctx).find((o) => o.id === t.accepted_offer_id);
  if (!offer || offer.status !== 'accepted') {
    return doEscalate(S, { reason: 'You said yes, but the accepted time is no longer open', handoff: false });
  }
  const when = F.formatSlot(offer.start, offer.end, emp.timezone);
  const check = SL.checkSlot(slotParams(S, busy), offer.start, offer.end, 'booking');
  if (!check.ok) {
    return doEscalate(S, { reason: `You said yes, but ${when} now ${check.reason === 'in_the_past' ? 'has passed' : 'conflicts with something on your calendar'}`, handoff: false });
  }
  const view = threadView(S);
  const names = view.client_names || {};
  // other_internal: on the emails but left out of the meeting by the employee, so not invited.
  const attendees = (view.client_addresses || []).map((x) => ({ address: x, name: names[x] || '' }));
  const local = (iso) => DateTime.fromISO(iso, { setZone: true }).setZone(emp.timezone).toFormat("yyyy-MM-dd'T'HH:mm:ss");
  const title = `${D.clientLabel(view)} / ${emp.display_name}${view.topic ? `: ${view.topic}` : ''}`;
  // Rescheduling: move the existing event (Exchange sends the attendees an
  // updated invite) rather than creating a second one.
  const was = movingFrom(S);
  S.plan.outbox.push({
    ref: 'booking', kind: 'create_booking', purpose: t.booked_event_id ? 'reschedule' : 'booking', offer_id: offer.id, needs_approval: true,
    payload: {
      employee_upn: U.lower(emp.upn),
      ...(t.booked_event_id ? { move_event_id: t.booked_event_id } : {}),
      subject: title,
      start: { dateTime: local(offer.start), timeZone: emp.timezone },
      end: { dateTime: local(offer.end), timeZone: emp.timezone },
      when_text: was ? `${when} (moved from ${F.formatSlot(was.start, was.end, emp.timezone)})` : when,
      attendees,
      location_type: view.location_type,
      location_text: view.location_text,
      body_html: `<p>Scheduled by ${U.htmlEscape(U.setting(ctx, 'sarah_name', 'Sarah'))}, ${U.htmlEscape(emp.first_name)}'s AI scheduling assistant.</p>`,
    },
  });
  if (holdsEnabled(ctx) || offer.hold_event_id) {
    S.plan.outbox.push({ kind: 'delete_hold', purpose: 'hold', offer_id: offer.id, depends_on_ref: 'booking',
                         payload: { employee_upn: U.lower(emp.upn) } });
  }
  queueClientEmail(S, t.booked_event_id ? 'rescheduled' : 'confirmed', { timeText: when },
                   { depends_on_ref: 'booking', mentions: mentionsFor(S, [offer.start], { asked: was ? [was.start] : [] }) });
}

// The offer the meeting is booked at now, while it's being moved.
function movingFrom(S) {
  const t = S.ctx.thread;
  if (!t || !t.booked_event_id) return null;
  return threadOffers(S.ctx).find((o) => o.status === 'booked') || null;
}

function doEscalate(S, a) {
  const ctx = S.ctx;
  const emp = employeeOf(S);
  if (!ctx.thread && !S.plan.thread.create) {
    const origin = a.origin || S.action;
    if (origin && origin.type === 'start') S.plan.thread.create = origin.create;
  }
  // Discard anything a failed handler may have queued before escalating.
  S.plan.offers.insert = [];
  S.plan.outbox = S.plan.outbox.filter((o) => o.kind === 'delete_hold');
  S.email = null;
  const t = threadView(S);
  if (!t) throw new Error(`escalation with no thread: ${a.reason}`);

  S.plan.thread.set.escalation_reason = a.reason;
  S.plan.thread.transitions = ctx.thread && ctx.thread.state === 'NEEDS_VIC' ? [] : ['NEEDS_VIC'];
  S.plan.cancel_open_client_outbox = true;
  touchIfClient(S);

  const excerpt = S.route.kind === 'client_reply' ? ctx.message.body_text : null;
  const canTell = a.handoff && ctx.reply_target && ctx.reply_target.graph_message_id;
  outboxInternal(S, 'vic_notice', D.vicNoticeMail(ctx, emp, t, a.reason, excerpt, !!canTell, tidToken(S)));
  if (canTell) queueClientEmail(S, 'handoff', {}, { facts: { question: a.question || null } });
  S.action = { ...a, type: 'escalate' };
}

function doClose(S, a) {
  S.plan.cancel_open_client_outbox = true;
  S.plan.thread.set.closed_reason = a.reason;
  S.plan.thread.transitions.push('CLOSED');
  releaseOffers(S, liveThreadOffers(S.ctx), 'expired');
}

function doLogisticsReply(S, a) {
  touchIfClient(S);
  const open = threadOffers(S.ctx).some((o) => o.status === 'offered');
  queueClientEmail(S, 'logistics', {}, { facts: { topic: a.topic, has_open_options: open } });
}

// An honest one-line answer to "are you a bot?"; the thread carries on as it was.
function doAiReply(S) {
  touchIfClient(S);
  queueClientEmail(S, 'ai_disclosure', {});
}

function doStall(S) {
  const t = S.ctx.thread;
  if (G.isGroup(t) && Object.keys(t.responses || {}).length) return doGroupStall(S);
  const emp = employeeOf(S);
  S.plan.thread.transitions.push('STALLED');
  releaseOffers(S, liveThreadOffers(S.ctx), 'expired');
  outboxInternal(S, 'vic_notice', D.vicStalledMail(S.ctx, emp, S.ctx.thread, tidToken(S), !!S.ctx.thread.booked_event_id));
}

function acceptedOffer(S) {
  return threadOffers(S.ctx).find((o) => o.id === S.ctx.thread.accepted_offer_id);
}

function doRemind(S) {
  const emp = employeeOf(S);
  const offer = acceptedOffer(S);
  if (!offer) return doEscalate(S, { reason: 'Waiting on you, but I lost track of the accepted time', handoff: false });
  S.plan.thread.set.vic_reminded = true;
  outboxInternal(S, 'vic_reminder',
    D.vicReminderMail(S.ctx, emp, S.ctx.thread, offer, F.formatSlot(offer.start, offer.end, emp.timezone), tidToken(S)));
}

function doClarify(S) {
  const emp = employeeOf(S);
  const offer = acceptedOffer(S);
  if (!offer) return doEscalate(S, { reason: 'I lost track of the accepted time', handoff: false });
  S.plan.thread.set.vic_clarify_asked = true;
  outboxInternal(S, 'vic_clarify',
    D.vicClarifyMail(S.ctx, emp, S.ctx.thread, offer, F.formatSlot(offer.start, offer.end, emp.timezone), tidToken(S)));
}

function doNoClients(S) {
  const emp = employeeOf(S);
  S.plan.thread.id = null;
  S.plan.message.disposition = 'ignored_no_clients';
  outboxInternal(S, 'vic_notice', D.vicNoClientsMail(S.ctx, emp, S.ctx.message.subject), { no_thread: true });
}

// ---------------------------------------------------------------------------
// step 4: finish
// ---------------------------------------------------------------------------
// Called once after the draft, and once more after a redraft. A draft that
// breaks a rule (e.g. it repeats the client's "Thursday the 8th") gets ONE
// retry with the problem spelled out, before the fixed template is used.
function finish(S, resp) {
  if (S.done) return S;
  // An assistant request: the model's answer in this slot is the brief.
  if (S.assist && S.assist.stage === 'brief') A.finishBrief(S, resp);
  if (S.email) {
    const e = S.email;
    let body = null;
    let source = 'template';
    let errors = [];
    if (S.llm) {
      const parsed = L.parseModelJson(resp, 'draft');
      if (parsed.ok) {
        const v = D.validateDraft(parsed.value.body, e.purpose, { optional: e.optional || [], mentions: e.mentions });
        if (v.ok) { body = v.body; source = S.redrafted ? 'model_retry' : 'model'; } else errors = v.errors;
        if (!v.ok && !S.redrafted) {
          S.redrafted = true;
          S.firstDraftErrors = errors;
          S.log.push(`draft rejected (${e.purpose}), asking for a redraft: ${errors.join('; ')}`);
          S.llm = L.buildRequest(S.ctx, P.draftPrompt(e.facts, { feedback: errors.join('; '), previous: parsed.value.body }),
                                 { temperature: 0.4, maxTokens: 4096 });
          return S;
        }
      } else errors = [parsed.error];
    }
    if (S.firstDraftErrors) errors = [...S.firstDraftErrors, ...errors.map((x) => `retry: ${x}`)];
    if (!body) body = D.TEMPLATES[e.purpose](e.facts);
    if (errors.length && source === 'template') S.log.push(`draft rejected (${e.purpose}): ${errors.join('; ')}`);

    const recErrors = D.checkRecipients(S.ctx, e.recipients, e.allowed);
    if (recErrors.length) throw new Error(`recipient check failed: ${recErrors.join('; ')}`);

    const rendered = D.renderClientEmail(S.ctx, body, e.fill, e.reply_target, employeeOf(S).timezone, employeeOf(S), e.purpose);
    S.plan.outbox.push({
      kind: 'reply', purpose: e.purpose, depends_on_ref: e.depends_on_ref || undefined,
      needs_approval: D.hasExternal(S.ctx, e.recipients) || D.hasClient(threadView(S), e.recipients),
      payload: { reply_to_graph_id: e.reply_target.graph_message_id, ...e.recipients, ...rendered,
                 draft_source: source, draft_errors: errors },
    });
  }
  S.llm = null;
  // Decided on this version of the thread; apply_plan refuses it if the thread changed meanwhile.
  const t = S.ctx.thread;
  if (t && S.plan.thread.id === t.id && !S.plan.thread.create && t.plan_version !== undefined) {
    S.plan.thread.expected_plan_version = t.plan_version;
  }
  if (S.classification) S.plan.message.classification = S.classification;
  if (S.model_raw) S.plan.message.model_raw = S.model_raw;
  if (S.log.length) S.plan.message.classification = { ...(S.plan.message.classification || {}), _log: S.log };
  return S;
}

module.exports = {
  start, interpret, act, choose, finish,
  // exported for tests
  sanitizeConstraints, sanitizeTimes, hasConstraints, sameZone, calendarRequest,
};
