'use strict';
// Dates to avoid ("Let's try to avoid 11 Nov"): a thread-long rule, applied as
// busy days on every path that picks or checks a time.
const test = require('node:test');
const assert = require('node:assert/strict');
const { DateTime } = require('luxon');
const D = require('../../src/decide');
const SL = require('../../src/slots');
const { VIC, NOW, ctx, clientCtx, llm, graphEvent, NO_CONSTRAINTS } = require('./fixtures');

// NOW is Mon 2026-10-05 10:00 EDT; the thread's offers are Tue 6, Wed 7, Thu 8 at 10:00.
function run(c, { classify, calendar = { value: [] } } = {}) {
  let S = D.start(c);
  S = D.interpret(S, S.llm ? classify : null);
  S = D.act(S, S.calendar ? calendar : null);
  if (S.llm) S = D.finish(S, null);   // no model draft: the template is used
  return S.plan;
}
const day = (iso) => DateTime.fromISO(iso, { setZone: true }).setZone('America/New_York').toISODate();
const days = (plan) => plan.offers.insert.map((o) => day(o.start));
const TRIGGER = (constraints) => ({ is_scheduling_request: true, duration_min: null, location: null, location_detail: null,
                                    constraints: { ...NO_CONSTRAINTS, avoid_dates: [], ...constraints }, topic: null });
const CLIENT = (over) => ({ intent: 'other', accepted_option: null, proposed_times: [], other_timezone: null, question: null, summary: 'x',
                            ...over, constraints: { ...NO_CONSTRAINTS, avoid_dates: [], ...(over.constraints || {}) } });

test('slots: an avoided date is skipped, and checkSlot treats it as taken except at booking', () => {
  const p = { employee: VIC, now: NOW, busy: [], otherOffers: [], durationMin: 30, locationType: 'teams',
              stepMin: 30, windowDays: 10, widenDays: 7, count: 3, avoidDates: ['2026-10-06', '2026-10-07'] };
  const r = SL.pickSlots(p);
  assert.equal(r.slots.length, 3);
  assert.ok(r.slots.every((s) => !['2026-10-06', '2026-10-07'].includes(day(s.start))));
  const s = '2026-10-07T14:00:00Z';
  const e = '2026-10-07T14:30:00Z';
  assert.deepEqual(SL.checkSlot(p, s, e, 'propose'), { ok: false, reason: 'avoided_date' });
  assert.equal(SL.checkSlot(p, s, e, 'recheck').reason, 'avoided_date');
  assert.equal(SL.checkSlot(p, s, e, 'booking').ok, true);
});

test('sanitize: avoid_dates kept clean; the avoided day read as a window is dropped', () => {
  const today = '2026-10-05';
  const c = D.sanitizeConstraints({ ...NO_CONSTRAINTS, avoid_dates: ['2026-10-07', '2026-10-07', '2026-10-01', 'Nov 11', '2026-02-30', 5] }, today);
  assert.deepEqual(c.avoid_dates, ['2026-10-07']);
  // Field-name variants, a single string, and the list-of-windows shape.
  assert.deepEqual(D.sanitizeConstraints({ exclude_dates: '2026-10-08' }, today).avoid_dates, ['2026-10-08']);
  assert.deepEqual(D.sanitizeConstraints([{ earliest_date: '2026-10-06' }, { avoid: ['2026-10-09'] }], today).avoid_dates, ['2026-10-09']);
  // Model put "avoid the 7th" in as a window ON the 7th: the window goes, the avoid stays.
  const m = D.sanitizeConstraints({ earliest_date: '2026-10-07', latest_date: '2026-10-07', avoid_dates: ['2026-10-07'] }, today);
  assert.equal(m.earliest_date, null);
  assert.equal(m.latest_date, null);
  assert.deepEqual(m.avoid_dates, ['2026-10-07']);
  assert.equal(D.hasConstraints(m), false);
  assert.deepEqual(D.sanitizeConstraints(null, today).avoid_dates, []);
});

test("Vic's request: this week, avoid Wednesday → no option that day, and the thread remembers it", () => {
  const plan = run(ctx(), { classify: llm(TRIGGER({ earliest_date: '2026-10-05', latest_date: '2026-10-09', avoid_dates: ['2026-10-07'] })) });
  assert.equal(plan.offers.insert.length, 3);
  assert.ok(!days(plan).includes('2026-10-07'), days(plan).join());
  assert.deepEqual(plan.thread.create.constraints.avoid_dates, ['2026-10-07']);
});

test('the model writing the avoided day as the window still never offers that day', () => {
  const plan = run(ctx(), { classify: llm(TRIGGER({ earliest_date: '2026-10-07', latest_date: '2026-10-07', avoid_dates: ['2026-10-07'] })) });
  assert.ok(plan.offers.insert.length > 0);
  assert.ok(!days(plan).includes('2026-10-07'), days(plan).join());
});

test('a later client window does not bring an avoided date back, and it stays saved', () => {
  const c = clientCtx('Anything Tuesday to Friday works', { thread: { constraints: { avoid_dates: ['2026-10-08'] } } });
  const plan = run(c, { classify: llm(CLIENT({ intent: 'counter', constraints: { earliest_date: '2026-10-06', latest_date: '2026-10-09' } })) });
  assert.ok(plan.offers.insert.length > 0);
  assert.ok(!days(plan).includes('2026-10-08'), days(plan).join());
  assert.deepEqual(plan.thread.set.constraints.avoid_dates, ['2026-10-08']);
  assert.equal(plan.thread.set.constraints.earliest_date, '2026-10-06');
});

test('the closest-times fallback (asked window full) also skips the avoided date', () => {
  // The client asks for Thursday only; Thursday is avoided, so the window is empty.
  const c = clientCtx('Thursday?', { thread: { constraints: { avoid_dates: ['2026-10-08'] } } });
  const plan = run(c, { classify: llm(CLIENT({ intent: 'counter', constraints: { earliest_date: '2026-10-08', latest_date: '2026-10-08' } })) });
  assert.ok(plan.offers.insert.length > 0);
  assert.ok(!days(plan).includes('2026-10-08'), days(plan).join());
});

test('a client proposing a time on an avoided date is told it is not available', () => {
  const c = clientCtx('How about Thursday at 2pm?', { thread: { constraints: { avoid_dates: ['2026-10-08'] } } });
  const plan = run(c, { classify: llm(CLIENT({ intent: 'counter', proposed_times: [{ date: '2026-10-08', time: '14:00' }] })) });
  assert.equal(plan.outbox.find((o) => o.kind === 'reply').purpose, 'counter_unavailable');
  assert.ok(!plan.thread.transitions.includes('CLIENT_ACCEPTED'));
  assert.ok(!days(plan).includes('2026-10-08'), days(plan).join());
});

test('"I can\'t do Wednesday" → new times in the same week, none that day, not shifted past it', () => {
  const plan = run(clientCtx("I can't do Wednesday the 7th"), { classify: llm(CLIENT({ intent: 'counter', constraints: { avoid_dates: ['2026-10-07'] } })) });
  assert.equal(plan.outbox.find((o) => o.kind === 'reply').purpose, 'new_round');
  assert.ok(!days(plan).includes('2026-10-07'), days(plan).join());
  // Shifted would start after the last offered day (Thu 8th).
  assert.ok(days(plan).some((d) => d < '2026-10-09'), days(plan).join());
  assert.deepEqual(plan.thread.set.constraints.avoid_dates, ['2026-10-07']);
});

test('an accept that also names a date to avoid still saves it on the thread', () => {
  const plan = run(clientCtx("Option 1 works; I'm out Thursday"), { classify: llm(CLIENT({ intent: 'accept', accepted_option: 1, constraints: { avoid_dates: ['2026-10-08'] } })) });
  assert.deepEqual(plan.thread.transitions, ['CLIENT_ACCEPTED', 'AWAITING_VIC']);
  assert.deepEqual(plan.thread.set.constraints.avoid_dates, ['2026-10-08']);
});

test('a busy calendar plus avoided dates still finds times further out', () => {
  const cal = { value: [graphEvent('2026-10-06T09:00:00-04:00', '2026-10-06T17:00:00-04:00')] };
  const plan = run(ctx(), { classify: llm(TRIGGER({ avoid_dates: ['2026-10-07', '2026-10-08', '2026-10-09'] })), calendar: cal });
  assert.equal(plan.offers.insert.length, 3);
  assert.ok(days(plan).every((d) => d >= '2026-10-12'), days(plan).join());
});

test('Vic answering a confirmation with "No, and not Thursday" → new times, none Thursday, saved', () => {
  const { offers, message, thread } = require('./fixtures');
  const offs = offers().map((o) => (o.id === 12 ? { ...o, status: 'accepted' } : { ...o, status: 'superseded', hold_event_id: null }));
  const msg = message({ id: 103, internet_message_id: '<no@bzb>', graph_message_id: 'G-103', conversation_id: 'CONV-VIC',
    to_addresses: ['sarah.johnson@bluzonebio.com'], cc_addresses: [], subject: 'RE: Confirm [S-7]', body_text: 'No, and not Thursday' });
  const c = ctx({ message: msg, match_kind: 'confirmation', thread: thread({ state: 'AWAITING_VIC', accepted_offer_id: 12 }),
                  thread_offers: offs, live_offers: offs.filter((o) => o.status === 'accepted'), reply_target: clientCtx('2').message });
  const plan = run(c, { classify: llm({ decision: 'no', proposed_times: [], constraints: { ...NO_CONSTRAINTS, avoid_dates: ['2026-10-08'] } }) });
  assert.equal(plan.outbox.find((o) => o.kind === 'reply').purpose, 'employee_declined');
  assert.ok(plan.offers.insert.length > 0);
  assert.ok(!days(plan).includes('2026-10-08'), days(plan).join());
  assert.deepEqual(plan.thread.set.constraints.avoid_dates, ['2026-10-08']);
});
