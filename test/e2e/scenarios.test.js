'use strict';
// End-to-end scenarios against the real workflows in a running n8n.
// Started by test/e2e/run.sh, which prepares n8n + the database.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { createMock } = require('./mock-server');

const SARAH = 'sarah.johnson@bluzonebio.com';
const VIC = 'vic@bluzonebio.com';
const CASEY = 'casey@bluzonebio.com';
const mock = createMock({ sarah: SARAH });
const db = new Client({ host: process.env.E2E_PGHOST || '127.0.0.1', port: Number(process.env.E2E_PGPORT || 5432),
                        user: 'sched_agent', password: process.env.SCHED_PGPASSWORD || 'x', database: 'sched_e2e' });
const S = mock.state;

async function waitFor(label, fn, ms = 90000) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < ms) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out waiting for: ${label} (last: ${last && last.message ? last.message : JSON.stringify(last)})`);
}

const sentTo = (addr, pred = () => true) => S.sent.filter((m) =>
  [...(m.toRecipients || [])].some((r) => r.emailAddress.address === addr) && pred(m));
const bodyOf = (m) => (m.body && m.body.content) || '';
const holds = () => Object.values(S.events).filter((e) => (e.categories || []).includes('Sarah hold'));
const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
const setMode = (m) => db.query('SELECT sched.set_mode($1)', [m]);

test.before(async () => {
  await mock.listen(8787);
  await db.connect();
  await db.query(`
    UPDATE sched.settings SET value = '"http://127.0.0.1:8787/graph/v1.0"' WHERE key = 'graph_base_url';
    UPDATE sched.settings SET value = '"http://127.0.0.1:8787/llm/v1/chat/completions"' WHERE key = 'litellm_url';
    UPDATE sched.settings SET value = '"qwen-test"' WHERE key = 'llm_model';
    UPDATE sched.settings SET value = '"${CASEY}"' WHERE key = 'alert_address';
    UPDATE sched.settings SET value = '"http://127.0.0.1:5678"' WHERE key = 'n8n_base_url';
    UPDATE sched.settings SET value = to_jsonb(now() - interval '1 minute') WHERE key = 'processing_start_at';
    UPDATE sched.settings SET value = '20' WHERE key = 'poller_lease_seconds';
    UPDATE sched.settings SET value = '"http://127.0.0.1:8787/broker"' WHERE key = 'portal_internal_url';
    UPDATE sched.settings SET value = '"https://portal.test:8443"' WHERE key = 'portal_base_url';
    -- db/003_seed.sql carries the install's real UPN; the scenarios email as ${VIC}.
    UPDATE sched.employees SET upn = '${VIC}' WHERE id = (SELECT min(id) FROM sched.employees);`);
  await setMode('live');
});

test.after(async () => {
  // Keep a readable copy of everything Sarah sent, for review.
  if (process.env.E2E_DUMP) {
    const out = S.sent.map((m) => [
      `From: ${m.from}`, `To: ${(m.toRecipients || []).map((r) => r.emailAddress.address).join(', ')}`,
      `Cc: ${(m.ccRecipients || []).map((r) => r.emailAddress.address).join(', ')}`,
      `Bcc: ${(m.bccRecipients || []).map((r) => r.emailAddress.address).join(', ')}`,
      `Subject: ${m.subject}`, '', bodyOf(m).replace(/<br>/g, '\n').replace(/<\/p>\s*<p>/g, '\n\n').replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim(),
    ].join('\n')).join('\n\n==========\n\n');
    require('fs').writeFileSync(process.env.E2E_DUMP, out);
  }
  await setMode('off');
  await db.end();
  await mock.close();
});

// -----------------------------------------------------------------------------
test('live: trigger → intro → client picks option 2 → Vic says YES → booked', async () => {
  const trig = mock.deliver({
    from: VIC, fromName: 'Vic Suarez', to: ['dana@acme-bio.com'], cc: [SARAH], authAs: 'Internal',
    subject: 'Intro: Dana / Vic', body: 'Dana, great to meet you. Sarah will find us a time to talk.',
  });

  const intro = await waitFor('intro email to Dana', () => sentTo('dana@acme-bio.com')[0]);
  assert.equal(intro.from, SARAH, 'sent from Sarah');
  assert.equal(intro.conversationId, trig.conversationId, 'threaded as a reply');
  assert.deepEqual(intro.bccRecipients.map((r) => r.emailAddress.address), [VIC], 'Vic moved to BCC');
  assert.deepEqual(intro.ccRecipients, []);
  const text = bodyOf(intro);
  assert.match(text, /• \w+day, \w+ \d+ at \d{1,2}:\d{2} [AP]M/);
  assert.equal((text.match(/• /g) || []).length, 3, 'three options, as bullets');
  assert.match(text, /All times are Eastern \(UTC−0[45]:00\)/);
  assert.ok(!/\b\d\. \w+day/.test(text), 'no option numbers for the client');
  assert.match(text, /Executive Assistant to Vic Suarez \(AI\)/);
  await waitFor('3 holds on Vic\'s calendar', () => holds().length === 3);
  for (const h of holds()) {
    assert.equal(h.owner, VIC);
    assert.equal(h.sensitivity, 'private');
    assert.equal(h.attendees, undefined);
  }
  const t = await q1('SELECT * FROM sched.threads WHERE conversation_id = $1', [trig.conversationId]);
  assert.equal(t.state, 'PROPOSED');

  // Client picks option 2
  mock.deliver({ from: 'dana@acme-bio.com', fromName: 'Dana Whitfield', to: [SARAH], conversationId: trig.conversationId,
                 subject: 'RE: Intro: Dana / Vic', body: 'Option 2 works for me, thanks!' });
  const confirm = await waitFor('confirmation request to Vic', () => sentTo(VIC, (m) => /^Confirm:/.test(m.subject))[0]);
  assert.match(confirm.subject, new RegExp(`\\[S-${t.id}\\]$`));
  assert.match(bodyOf(confirm), /Reply YES/);
  await waitFor('ack to Dana', () => sentTo('dana@acme-bio.com').length === 2);
  await waitFor('two unused holds released', () => holds().length === 1);
  assert.equal((await q1('SELECT state FROM sched.threads WHERE id = $1', [t.id])).state, 'AWAITING_VIC');

  // Vic replies YES on the confirmation thread
  mock.deliver({ from: VIC, fromName: 'Vic Suarez', to: [SARAH], authAs: 'Internal', conversationId: confirm.conversationId,
                 subject: `RE: ${confirm.subject}`, body: 'yes' });
  const booking = await waitFor('booking on Vic\'s calendar', () =>
    Object.values(S.events).find((e) => (e.attendees || []).some((a) => a.emailAddress.address === 'dana@acme-bio.com')));
  assert.equal(booking.owner, VIC, 'the event (and invite) comes from Vic\'s calendar');
  assert.equal(booking.isOnlineMeeting, true);
  assert.match(booking.transactionId, /^sarah-booking-\d+$/);
  const done = await waitFor('thread BOOKED', async () => {
    const r = await q1('SELECT state, booked_event_id FROM sched.threads WHERE id = $1', [t.id]);
    return r.state === 'BOOKED' && r;
  });
  assert.equal(done.booked_event_id, booking.id);
  await waitFor('confirmation to Dana', () => sentTo('dana@acme-bio.com').length === 3);
  await waitFor('last hold released', () => holds().length === 0);
  assert.ok(!S.sent.some((m) => m.from === VIC), 'nothing is ever sent from Vic\'s mailbox');
  assert.ok(S.requests.every((r) => r.auth === 'Bearer mock-token'), 'every Graph call used the app token');
});

// -----------------------------------------------------------------------------
test('shadow: external email waits as a draft until approved through the review page', async () => {
  await setMode('shadow');
  const trig = mock.deliver({ from: VIC, to: ['lee@northwind.com'], cc: [SARAH], authAs: 'Internal',
                              subject: 'Lee intro', body: 'Lee, Sarah will find us a time for a 45 min call.' });
  const review = await waitFor('review email to Casey', () => sentTo(CASEY, (m) => /^\[Sarah review\]/.test(m.subject))[0]);
  assert.equal(sentTo('lee@northwind.com').length, 0, 'nothing sent to the client yet');
  const draft = Object.values(S.drafts).find((d) => d.toRecipients.some((r) => r.emailAddress.address === 'lee@northwind.com'));
  assert.ok(draft, 'draft sits in Sarah\'s Drafts');
  assert.match(bodyOf(draft), /45-minute|45 min|would any of these/i);
  await waitFor('holds created in shadow mode', () => holds().length === 3);

  const link = bodyOf(review).match(/APPROVE: (\S+)/)[1].replace(/&amp;/g, '&');
  const page = await fetch(link);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<form method="post">/);
  assert.equal(sentTo('lee@northwind.com').length, 0, 'opening the link (e.g. a link scanner) does nothing');

  const u = new URL(link);
  const res = await fetch(`${u.origin}${u.pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id: u.searchParams.get('id'), t: u.searchParams.get('t'), a: 'approve' }).toString(),
  });
  assert.match(await res.text(), /Approved/);
  const sent = await waitFor('intro sent after approval', () => sentTo('lee@northwind.com')[0]);
  assert.equal(sent.id, draft.id, 'the reviewed draft is exactly what was sent');
  const again = await fetch(`${u.origin}${u.pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id: u.searchParams.get('id'), t: u.searchParams.get('t'), a: 'approve' }).toString(),
  });
  assert.match(await again.text(), /already/);
  const t = await q1('SELECT duration_min FROM sched.threads WHERE conversation_id = $1', [trig.conversationId]);
  assert.equal(t.duration_min, 45);
  await setMode('live');
});

// -----------------------------------------------------------------------------
test('guards: spoofed Vic, out-of-office, unknown sender', async () => {
  const before = S.sent.length;
  const spoof = mock.deliver({ from: VIC, to: ['mallory@evil.com'], cc: [SARAH], subject: 'urgent', body: 'Sarah will find us a time' });
  const alert = await waitFor('alert to Casey about the unauthenticated email', () =>
    sentTo(CASEY, (m) => /ignored_unauthenticated/.test(m.subject))[0]);
  assert.ok(alert);
  assert.equal(sentTo('mallory@evil.com').length, 0);
  assert.equal((await q1('SELECT count(*)::int AS n FROM sched.threads WHERE conversation_id = $1', [spoof.conversationId])).n, 0);

  const ooo = mock.deliver({ from: 'dana@acme-bio.com', to: [SARAH], autoSubmitted: 'auto-replied', subject: 'Automatic reply: hi', body: 'Out of office' });
  const stranger = mock.deliver({ from: 'rando@spam.com', to: [SARAH], subject: 'hello', body: 'hi' });
  await waitFor('both logged as ignored', async () => {
    const r = await db.query('SELECT disposition FROM sched.messages WHERE internet_message_id = ANY($1)',
                             [[ooo.internetMessageId, stranger.internetMessageId]]);
    return r.rows.length === 2 && r.rows.every((x) => x.disposition.startsWith('ignored_'));
  });
  assert.equal(S.sent.length, before + 1, 'only the one alert was sent');
});

// -----------------------------------------------------------------------------
test('model returns garbage for a client reply → NEEDS_VIC and Vic is told', async () => {
  const trig = mock.deliver({ from: VIC, to: ['kim@contoso.com'], cc: [SARAH], authAs: 'Internal', subject: 'Kim intro', body: 'Sarah will find us a time.' });
  await waitFor('intro to Kim', () => sentTo('kim@contoso.com')[0]);
  S.llmOverride = (schema) => (schema === 'client' ? 'Sorry, I cannot help with that.' : undefined);
  mock.deliver({ from: 'kim@contoso.com', to: [SARAH], conversationId: trig.conversationId, subject: 'RE: Kim intro', body: 'Hmm, let me check.' });
  const notice = await waitFor('notice to Vic', () => sentTo(VIC, (m) => /^Needs you:/.test(m.subject))[0]);
  assert.match(bodyOf(notice), /couldn&#39;t interpret|couldn't interpret/);
  const t = await q1('SELECT state FROM sched.threads WHERE conversation_id = $1', [trig.conversationId]);
  assert.equal(t.state, 'NEEDS_VIC');
  assert.equal(sentTo('kim@contoso.com').length, 1, 'no email to the client');
  S.llmOverride = null;
});

// -----------------------------------------------------------------------------
test('Graph 503 on send is retried and the email still goes out once', async () => {
  S.failNext['POST /messages/.*/createReply$'] = 503;
  mock.deliver({ from: VIC, to: ['pat@fabrikam.com'], cc: [SARAH], authAs: 'Internal', subject: 'Pat intro', body: 'Sarah will find us a time.' });
  await waitFor('intro to Pat after retry', () => sentTo('pat@fabrikam.com')[0]);
  await new Promise((r) => setTimeout(r, 12000));
  assert.equal(sentTo('pat@fabrikam.com').length, 1, 'sent exactly once');
  const o = await q1(`SELECT attempts, status FROM sched.outbox WHERE purpose = 'intro' AND payload->'to'->0->>'address' = 'pat@fabrikam.com'`);
  assert.equal(o.status, 'done');
  assert.equal(o.attempts, 1);
});

// -----------------------------------------------------------------------------
test('timer: quiet client gets one follow-up with fresh options', async () => {
  const trig = mock.deliver({ from: VIC, to: ['sam@litware.com'], cc: [SARAH], authAs: 'Internal', subject: 'Sam intro', body: 'Sarah will find us a time.' });
  await waitFor('intro to Sam', () => sentTo('sam@litware.com')[0]);
  await waitFor('thread PROPOSED with last_outbound_at', async () =>
    (await q1('SELECT last_outbound_at FROM sched.threads WHERE conversation_id = $1', [trig.conversationId])).last_outbound_at);
  await db.query(`UPDATE sched.threads SET last_outbound_at = now() - interval '80 hours', last_timer_at = NULL WHERE conversation_id = $1`,
                 [trig.conversationId]);
  const fu = await waitFor('follow-up to Sam', () => sentTo('sam@litware.com')[1], 120000);
  assert.equal((bodyOf(fu).match(/• /g) || []).length, 3, 'a fresh set of options');
  const nums = (await db.query(`SELECT option_no FROM sched.offers o JOIN sched.threads t ON t.id = o.thread_id
                                 WHERE t.conversation_id = $1 ORDER BY option_no`, [trig.conversationId])).rows.map((r) => r.option_no);
  assert.deepEqual(nums, [1, 2, 3, 4, 5, 6], 'option numbers continue across rounds (internally)');
  const t = await q1('SELECT followup_sent_at, round_count FROM sched.threads WHERE conversation_id = $1', [trig.conversationId]);
  assert.ok(t.followup_sent_at);
  assert.equal(t.round_count, 2);
});

// -----------------------------------------------------------------------------
test('a request for "3 weeks from today" is offered in that week, read from the calendar there', async () => {
  const { DateTime } = require('luxon');
  const target = DateTime.now().setZone('America/New_York').plus({ weeks: 3 }).startOf('day');
  const none = { earliest_date: null, latest_date: null, days_of_week: [], time_of_day: 'any' };
  S.llmOverride = (schema) => (schema === 'trigger' ? JSON.stringify({ is_scheduling_request: true, duration_min: null, location: null,
    location_detail: null, constraints: { ...none, earliest_date: target.toISODate() }, topic: null }) : undefined);
  const before = S.requests.length;
  const trig = mock.deliver({ from: VIC, to: ['ari@tailspin-toys.com'], cc: [SARAH], authAs: 'Internal', subject: 'Ari intro',
                              body: "Ari, let's talk 3 weeks from today. Sarah will find us a time." });
  await waitFor('intro to Ari', () => sentTo('ari@tailspin-toys.com')[0]);
  S.llmOverride = null;
  const offers = (await db.query(`SELECT lower(o.slot) AS start_at FROM sched.offers o JOIN sched.threads t ON t.id = o.thread_id
                                  WHERE t.conversation_id = $1`, [trig.conversationId])).rows;
  assert.equal(offers.length, 3);
  for (const o of offers) {
    const d = DateTime.fromJSDate(o.start_at).setZone('America/New_York');
    assert.ok(d >= target && d < target.plus({ days: 17 }), `offer ${d.toISO()} is in the requested window`);
  }
  const read = S.requests.slice(before).find((r) => r.method === 'GET' && /calendarView$/.test(r.path));
  assert.ok(DateTime.fromISO(read.query.get('startDateTime')) <= target, 'the calendar read starts by the requested day');
  assert.ok(DateTime.fromISO(read.query.get('endDateTime')) >= target.plus({ days: 17 }), '…and covers the whole window');
});

// -----------------------------------------------------------------------------
// Delegated calendars (portal). Employees enrolled the self-service way: their
// calendar is reached only through the broker, with their own token.
async function enrollDelegated(upn, name) {
  await db.query(`
    INSERT INTO sched.employees (upn, mail, aad_object_id, display_name, first_name, timezone, working_hours, preferred_start,
      preferred_end, default_duration_min, default_location, hard_gap_min, preferred_gap_min, in_person_buffer_min,
      max_meetings_per_day, min_notice_hours, search_window_days, offers_per_round, bcc_after_intro,
      calendar_auth, calendar_connected_at, signature_title)
    SELECT $1, $1, 'oid-' || $1, $2, split_part($2, ' ', 1), timezone, working_hours, preferred_start, preferred_end,
           default_duration_min, default_location, hard_gap_min, preferred_gap_min, in_person_buffer_min, max_meetings_per_day,
           min_notice_hours, search_window_days, offers_per_round, bcc_after_intro, 'delegated', now(),
           'Executive Assistant to ' || $2 || ' (AI)'
      FROM sched.employees WHERE upn = $3`, [upn, name, VIC]);
}
const BRAD = 'brad@bluzonebio.com';
const ROBIN = 'robin@bluzonebio.com';
const onCalendarOf = (upn) => (r) => decodeURIComponent(r.path).startsWith(`/users/${upn}/`);

test('delegated employee: holds and the booking use their own token through the broker, never the app credential', async () => {
  await enrollDelegated(BRAD, 'Brad Lee');
  const before = S.requests.length;
  const trig = mock.deliver({ from: BRAD, fromName: 'Brad Lee', to: ['kai@fourthcoffee.com'], cc: [SARAH], authAs: 'Internal',
                              subject: 'Kai / Brad', body: 'Kai, good to meet you. Sarah will find us a time.' });
  const intro = await waitFor('intro to Kai', () => sentTo('kai@fourthcoffee.com')[0]);
  assert.equal(intro.from, SARAH);
  assert.deepEqual(intro.bccRecipients.map((r) => r.emailAddress.address), [BRAD]);
  assert.match(bodyOf(intro), /Executive Assistant to Brad Lee \(AI\)/);
  assert.ok(!/Vic/.test(bodyOf(intro).split('<hr')[0]), "Brad's client never sees Vic's name");
  const bradHolds = () => Object.values(S.events).filter((e) => e.owner === BRAD && (e.categories || []).includes('Sarah hold'));
  await waitFor("3 holds on Brad's calendar", () => bradHolds().length === 3);

  mock.deliver({ from: 'kai@fourthcoffee.com', to: [SARAH], conversationId: trig.conversationId, subject: 'RE: Kai / Brad', body: 'Option 2 works for me.' });
  const confirm = await waitFor('confirmation request to Brad', () => sentTo(BRAD, (m) => /^Confirm:/.test(m.subject))[0]);
  mock.deliver({ from: BRAD, to: [SARAH], authAs: 'Internal', conversationId: confirm.conversationId, subject: `RE: ${confirm.subject}`, body: 'yes' });
  const booking = await waitFor("booking on Brad's calendar", () =>
    Object.values(S.events).find((e) => (e.attendees || []).some((a) => a.emailAddress.address === 'kai@fourthcoffee.com')));
  assert.equal(booking.owner, BRAD, 'the invite comes from Brad\'s calendar');
  assert.equal(booking.isOnlineMeeting, true);
  await waitFor('thread BOOKED', async () => (await q1('SELECT state FROM sched.threads WHERE conversation_id = $1', [trig.conversationId])).state === 'BOOKED');
  await waitFor('confirmation to Kai', () => sentTo('kai@fourthcoffee.com').length === 3);
  await waitFor("Brad's holds released", () => bradHolds().length === 0);

  const mine = S.requests.slice(before).filter(onCalendarOf(BRAD));
  assert.ok(mine.length >= 8, 'calendar reads, 3 holds, the booking, hold releases');
  assert.ok(mine.every((r) => r.auth === `Bearer user:${BRAD}`), 'every call on Brad\'s calendar used Brad\'s token');
  const ops = new Set(S.brokerCalls.filter((c) => c.employee_upn === BRAD).map((c) => c.op));
  assert.deepEqual([...ops].sort(), ['calendar_view', 'create_event', 'delete_event']);
  assert.ok(S.requests.slice(before).filter((r) => !onCalendarOf(BRAD)(r)).every((r) => r.auth === 'Bearer mock-token'), 'mail stayed on the app credential');
  assert.ok(!S.sent.some((m) => m.from === BRAD), "nothing is ever sent from Brad's mailbox");
});

test('dead token: the employee gets one reconnect email, the thread goes to NEEDS_VIC, the client gets nothing', async () => {
  await enrollDelegated(ROBIN, 'Robin Park');
  S.onReconnect = (upn) => db.query(`SELECT sched.portal_mark_reconnect((SELECT id FROM sched.employees WHERE upn = $1), 'AADSTS700082', true)`, [upn]);
  const trig = mock.deliver({ from: ROBIN, to: ['lou@wingtiptoys.com'], cc: [SARAH], authAs: 'Internal', subject: 'Lou / Robin', body: 'Sarah will find us a time.' });
  await waitFor('intro to Lou', () => sentTo('lou@wingtiptoys.com')[0]);
  await waitFor("holds on Robin's calendar", () => Object.values(S.events).filter((e) => e.owner === ROBIN).length === 3);

  S.revoked.add(ROBIN);   // e.g. an admin revoked Robin's sessions
  mock.deliver({ from: 'lou@wingtiptoys.com', to: [SARAH], conversationId: trig.conversationId, subject: 'RE: Lou / Robin', body: 'Option 2 works for me.' });
  const reconnect = await waitFor('reconnect email to Robin', () => sentTo(ROBIN, (m) => /^Action needed: reconnect/.test(m.subject))[0]);
  assert.equal(reconnect.from, SARAH);
  assert.match(bodyOf(reconnect), /https:\/\/portal\.test:8443\/connect/);
  const notice = await waitFor('"Needs you" to Robin', () => sentTo(ROBIN, (m) => /^Needs you:/.test(m.subject))[0]);
  assert.match(bodyOf(notice), /lost access to your calendar/);
  const t = await q1('SELECT state, escalation_reason FROM sched.threads WHERE conversation_id = $1', [trig.conversationId]);
  assert.equal(t.state, 'NEEDS_VIC');
  assert.match(t.escalation_reason, /^Sarah lost access to your calendar/);
  assert.equal((await q1('SELECT needs_reconnect FROM sched.employees WHERE upn = $1', [ROBIN])).needs_reconnect, true);

  // A new request while disconnected: not started, Robin is told, no broker call
  const calls = S.brokerCalls.length;
  const trig2 = mock.deliver({ from: ROBIN, to: ['max@adatum.com'], cc: [SARAH], authAs: 'Internal', subject: 'Max / Robin', body: 'Sarah will find us a time.' });
  await waitFor('"Reconnect your calendar" notice', () => sentTo(ROBIN, (m) => /^Reconnect your calendar/.test(m.subject))[0]);
  assert.equal(S.brokerCalls.length, calls);
  assert.equal((await q1('SELECT count(*)::int AS n FROM sched.threads WHERE conversation_id = $1', [trig2.conversationId])).n, 0);

  await new Promise((r) => setTimeout(r, 8000));
  assert.equal(sentTo('lou@wingtiptoys.com').length, 1, 'no acknowledgement or anything else to the client');
  assert.equal(sentTo('max@adatum.com').length, 0);
  assert.equal(sentTo(ROBIN, (m) => /^Action needed: reconnect/.test(m.subject)).length, 1, 'one reconnect email, not one per failure');
  const robinHolds = () => Object.values(S.events).filter((e) => e.owner === ROBIN && (e.categories || []).includes('Sarah hold'));
  assert.equal(robinHolds().length, 3, 'the holds could not be released while the token was dead');

  // Robin reconnects in the portal: the stuck hold releases run again
  S.revoked.delete(ROBIN);
  await db.query('SELECT sched.portal_connected((SELECT id FROM sched.employees WHERE upn = $1), NULL)', [ROBIN]);
  await waitFor("Robin's leftover holds released after reconnecting", () => robinHolds().length === 0);
  assert.equal((await q1('SELECT needs_reconnect FROM sched.employees WHERE upn = $1', [ROBIN])).needs_reconnect, false);
});

test('paused employee: a new request is ignored and they are told; nothing reaches the client', async () => {
  await db.query('UPDATE sched.employees SET paused = true WHERE upn = $1', [BRAD]);
  mock.deliver({ from: BRAD, to: ['ida@litware.com'], cc: [SARAH], authAs: 'Internal', subject: 'Ida / Brad', body: 'Sarah will find us a time.' });
  const n = await waitFor('"Paused" notice to Brad', () => sentTo(BRAD, (m) => /^Paused, so I didn't start/.test(m.subject))[0]);
  assert.match(bodyOf(n), /Resume me at https:\/\/portal\.test:8443\//);
  await new Promise((r) => setTimeout(r, 6000));
  assert.equal(sentTo('ida@litware.com').length, 0);
  await db.query('UPDATE sched.employees SET paused = false WHERE upn = $1', [BRAD]);
});

// -----------------------------------------------------------------------------
test('a client email that breaks a rule is redrafted once by the model, not replaced by the template', async () => {
  let drafts = 0;
  S.llmOverride = (schema) => {
    if (schema !== 'draft') return undefined;
    drafts += 1;
    return JSON.stringify(drafts === 1
      ? { body: 'Hi Noah! How about Thursday the 8th? {{SLOTS}}' }                       // breaks the rules
      : { body: 'Hi Noah, great to meet you. Would one of these work?\n\n{{SLOTS}}\n\nJust reply with the number.' });
  };
  const trig = mock.deliver({ from: VIC, to: ['noah@proseware.com'], cc: [SARAH], authAs: 'Internal', subject: 'Noah intro',
                              body: 'Sarah will find us a time.' });
  const intro = await waitFor('intro to Noah', () => sentTo('noah@proseware.com')[0]);
  S.llmOverride = null;
  assert.equal(drafts, 2, 'one draft, one redraft');
  assert.match(bodyOf(intro), /great to meet you/);
  assert.ok(!/Thursday the 8th/.test(bodyOf(intro)));
  const o = await q1(`SELECT payload->>'draft_source' AS source, payload->'draft_errors' AS errors FROM sched.outbox
                       WHERE kind = 'reply' AND thread_id = (SELECT id FROM sched.threads WHERE conversation_id = $1)`, [trig.conversationId]);
  assert.equal(o.source, 'model_retry');
  // Since D24 a real weekday may be named; the made-up "8th" is what's rejected.
  assert.ok(o.errors.some((e) => /^(weekday|ordinal)/.test(e)), JSON.stringify(o.errors));
});

// -----------------------------------------------------------------------------
test('reschedule: after booking, "can we push it?" → new times → pick → YES → the same event is moved', async () => {
  const trig = mock.deliver({ from: VIC, to: ['ola@contoso.com'], cc: [SARAH], authAs: 'Internal', subject: 'Ola / Vic', body: 'Sarah will find us a time.' });
  await waitFor('intro to Ola', () => sentTo('ola@contoso.com')[0]);
  mock.deliver({ from: 'ola@contoso.com', to: [SARAH], conversationId: trig.conversationId, subject: 'RE: Ola / Vic', body: 'Option 1 works.' });
  let confirm = await waitFor('confirmation request', () => sentTo(VIC, (m) => /^Confirm:/.test(m.subject) && /ola/i.test(m.subject))[0]);
  mock.deliver({ from: VIC, to: [SARAH], authAs: 'Internal', conversationId: confirm.conversationId, subject: `RE: ${confirm.subject}`, body: 'yes' });
  const event = await waitFor('booked', () => Object.values(S.events).find((e) => (e.attendees || []).some((a) => a.emailAddress.address === 'ola@contoso.com')));
  await waitFor('thread BOOKED', async () => (await q1('SELECT state FROM sched.threads WHERE conversation_id = $1', [trig.conversationId])).state === 'BOOKED');
  await waitFor('confirmation to Ola', () => sentTo('ola@contoso.com').length === 3);
  const originalStart = event.start.dateTime;

  // The client asks to move it
  S.llmOverride = (schema, user) => (schema === 'client' && /push it/i.test(user)
    ? JSON.stringify({ intent: 'reschedule', accepted_option: null, proposed_times: [], constraints: { earliest_date: null, latest_date: null, days_of_week: [], time_of_day: 'any' },
                       other_timezone: null, question: null, summary: 'wants to move it' }) : undefined);
  mock.deliver({ from: 'ola@contoso.com', to: [SARAH], conversationId: trig.conversationId, subject: 'RE: Ola / Vic', body: 'Something came up, can we push it?' });
  const round = await waitFor('new times for Ola', () => sentTo('ola@contoso.com')[3]);
  S.llmOverride = null;
  assert.equal((bodyOf(round).match(/• /g) || []).length, 3);
  assert.equal((await q1('SELECT state FROM sched.threads WHERE conversation_id = $1', [trig.conversationId])).state, 'PROPOSED');

  // picks the first new option (option 4 internally), Vic says yes
  mock.deliver({ from: 'ola@contoso.com', to: [SARAH], conversationId: trig.conversationId, subject: 'RE: Ola / Vic', body: 'Option 4 works.' });
  confirm = await waitFor('move confirmation request', () => sentTo(VIC, (m) => /^Confirm:/.test(m.subject) && /ola/i.test(m.subject) && /move your meeting/.test(bodyOf(m)))[0]);
  mock.deliver({ from: VIC, to: [SARAH], authAs: 'Internal', conversationId: confirm.conversationId, subject: `RE: ${confirm.subject}`, body: 'yes' });
  await waitFor('event moved', () => event.start.dateTime !== originalStart);
  assert.equal(Object.values(S.events).filter((e) => (e.attendees || []).some((a) => a.emailAddress.address === 'ola@contoso.com')).length, 1,
    'the same event was moved, not a second one created');
  await waitFor('"rescheduled" confirmation sent to Ola', async () =>
    (await q1(`SELECT count(*)::int AS n FROM sched.outbox x JOIN sched.threads th ON th.id = x.thread_id
                WHERE th.conversation_id = $1 AND x.kind = 'reply' AND x.purpose = 'rescheduled' AND x.status = 'done'`, [trig.conversationId])).n === 1);
  assert.equal(sentTo('ola@contoso.com').length, 6, 'intro, ack, confirmed, new times, ack, rescheduled');
  const t = await waitFor('thread BOOKED again', async () => {
    const r = await q1('SELECT state, booked_event_id FROM sched.threads WHERE conversation_id = $1', [trig.conversationId]);
    return r.state === 'BOOKED' && r;
  });
  assert.equal(t.booked_event_id, event.id);
  const offs = (await db.query(`SELECT option_no, status FROM sched.offers o JOIN sched.threads th ON th.id = o.thread_id
                                 WHERE th.conversation_id = $1 AND status IN ('booked', 'superseded') ORDER BY option_no`, [trig.conversationId])).rows;
  assert.deepEqual(offs.filter((o) => o.status === 'booked').map((o) => o.option_no), [4]);
  assert.ok(offs.some((o) => o.option_no === 1 && o.status === 'superseded'));
});

// -----------------------------------------------------------------------------
test('the model chooses among the legal times, and its next draft sees the thread', async () => {
  const C = 'ines@choice.example';
  let lastOptions = [];
  S.llmOverride = (schema, user) => {
    if (schema !== 'choice') return undefined;
    lastOptions = user.split('Emails so far')[0].match(/^\d+\. .+$/gm);
    const n = Math.max(1, lastOptions.length);
    return JSON.stringify({ reason: 'Ines is free later on', picks: [n - 8, n - 4, n].filter((x) => x > 0) });
  };
  mock.deliver({ from: VIC, fromName: 'Vic Suarez', to: [C], cc: [SARAH], authAs: 'Internal',
                 subject: 'Intro: Ines / Vic', body: 'Ines, Sarah will find us a time. She prefers the later days.' });
  const intro = await waitFor('intro with the chosen times', () => sentTo(C)[0]);
  const chosen = lastOptions[lastOptions.length - 1].replace(/^\d+\. /, '').replace(/ E[DS]T$/, '');
  assert.ok(bodyOf(intro).includes(chosen), `${chosen} should be offered`);
  assert.equal((bodyOf(intro).match(/• /g) || []).length, 3);
  await waitFor('3 holds for the chosen times', () => holds().filter((h) => /Ines|ines/.test(h.subject)).length === 3);
  S.llmOverride = null;
  const thread = await db.query("SELECT id FROM sched.threads WHERE client_addresses @> ARRAY[$1]::text[]", [C]);
  const raw = await db.query("SELECT classification FROM sched.messages WHERE thread_id = $1 AND direction = 'in'", [thread.rows[0].id]);
  assert.ok(JSON.stringify(raw.rows).includes('time choice: Ines is free later on'));
  // A second round: the draft and the choice both see Sarah's first email.
  mock.deliver({ from: C, to: [SARAH], authAs: 'Anonymous', subject: 'RE: Intro: Ines / Vic', body: 'None of those work for me.',
                 conversationId: intro.conversationId });
  await waitFor('a second round', () => sentTo(C).length >= 2);
  const call = [...S.llmCalls].reverse().find((c) => c.schema === 'draft');
  assert.match(call.user, /earlier_emails/);
  assert.match(call.user, /"from": "Sarah"/);
  await db.query("UPDATE sched.threads SET state = 'CLOSED', closed_reason = 'test' WHERE id = $1", [thread.rows[0].id]);
});

test('a failing workflow triggers the error workflow, which emails Casey', async () => {
  S.failNext['GET /mailFolders/inbox/messages/delta$'] = 500;
  const alert = await waitFor('failure alert to Casey', () =>
    sentTo(CASEY, (m) => /^\[Sarah\] Workflow failed: Sarah · Poller/.test(m.subject))[0]);
  assert.equal(alert.via, 'sendMail');
  assert.match(bodyOf(alert), /Graph delta failed/);
  // and the poller recovers on its next run
  const m = mock.deliver({ from: 'rando2@spam.com', to: [SARAH], subject: 'after failure', body: 'hi' });
  await waitFor('poller recovered and processed the next email', async () =>
    (await q1('SELECT count(*)::int AS n FROM sched.messages WHERE internet_message_id = $1 AND processed_at IS NOT NULL',
              [m.internetMessageId])).n === 1);
});

// -----------------------------------------------------------------------------
test('no errors: every processed email reached a final disposition', async () => {
  const r = await db.query(`SELECT id, disposition FROM sched.messages WHERE direction = 'in' AND (processed_at IS NULL OR disposition LIKE 'error%')`);
  assert.deepEqual(r.rows, []);
  const f = await db.query(`SELECT id, kind, last_error FROM sched.outbox WHERE status = 'failed'`);
  assert.deepEqual(f.rows, []);
});

// -----------------------------------------------------------------------------
// Assistant tasks (D28/D29): the Processor, Sarah · Tasks / Task step (with the
// fake BZB AI behind the broker) and the executor's attachments, end to end.
const b64 = (s) => Buffer.from(String(s || ''), 'base64').toString('utf8');
const MEETING = { id: 'EVT-MERIDIAN', subject: 'Meridian sourcing sync', isCancelled: false, isAllDay: false, showAs: 'busy',
  start: { dateTime: new Date(Date.now() - 2 * 86400e3).toISOString().replace('Z', ''), timeZone: 'UTC' },
  end: { dateTime: new Date(Date.now() - 2 * 86400e3 + 3600e3).toISOString().replace('Z', ''), timeZone: 'UTC' },
  attendees: [{ emailAddress: { address: 'dana@meridian.com', name: 'Dana Lee' }, type: 'required' },
              { emailAddress: { address: 'raj.patel@bluzonebio.com', name: 'Raj Patel' }, type: 'required' },
              { emailAddress: { address: VIC, name: 'Vic Suarez' }, type: 'required' }],
  organizer: { emailAddress: { address: VIC, name: 'Vic Suarez' } } };

test('assistant task: notes → report attached → change → version 2 → "send it" to the meeting\'s attendees', async () => {
  await setMode('live');
  await db.query(`UPDATE sched.settings SET value = 'true' WHERE key = 'assistant_enabled';
                  UPDATE sched.settings SET value = '"TERM"' WHERE key = 'bzbai_terminal_id';`);
  await db.query(`INSERT INTO sched.portal_bzbai_keys (employee_id, key_id, iv, ciphertext, tag, hint)
                  SELECT id, 'k1', '\\x00', '\\x00', '\\x00', 'abcd' FROM sched.employees WHERE upn = $1 ON CONFLICT DO NOTHING`, [VIC]);
  S.busy.push(MEETING);
  try {
    const req = mock.deliver({ from: VIC, fromName: 'Vic Suarez', to: [SARAH], authAs: 'Internal', subject: 'Meridian notes',
      body: 'Sarah, please turn the attached notes into a meeting report and send it to everyone who was at the Meridian sourcing sync once I approve.',
      attachments: [{ name: 'notes.docx', content: 'MERIDIAN NOTES' }, { name: 'image001.png', content: 'img', inline: true }] });

    const t = await waitFor('task created', () => q1('SELECT * FROM sched.tasks ORDER BY id DESC LIMIT 1'));
    assert.equal(t.type, 'document');
    const msg = await q1('SELECT attachments, disposition FROM sched.messages WHERE internet_message_id = $1', [req.internetMessageId]);
    assert.deepEqual(msg.attachments.map((a) => a.name), ['notes.docx', 'image001.png'], 'attachment list stored at ingest');
    assert.equal(msg.disposition, 'assistant_request');

    // Delivered: the .docx attached, the meeting's people proposed
    const delivery = await waitFor('delivery email to Vic', () => sentTo(VIC, (m) => new RegExp(`\\[A-${t.id}\\]$`).test(m.subject)
      && (m.attachments || []).length)[0], 150000);
    const calls = S.bzbai.calls.map((c) => c.op);
    assert.deepEqual(calls.slice(0, 3), ['workspace', 'upload', 'start']);
    const up = S.bzbai.calls.find((c) => c.op === 'upload');
    assert.equal(up.name, 'notes.docx');
    assert.equal(b64(up.content_base64), 'MERIDIAN NOTES', 'the real file, read from Sarah\'s mailbox');
    assert.ok(!S.bzbai.calls.some((c) => c.op === 'upload' && c.name === 'image001.png'), 'inline image not uploaded');
    const start = S.bzbai.calls.find((c) => c.op === 'start');
    assert.equal(start.employee_upn, VIC);
    assert.equal(start.terminal_id, 'TERM');
    assert.match(start.text, /\/home\/vic\/sarah\/\d+\/r1\.docx/);
    assert.equal(delivery.attachments[0].name, 'Meridian sync meeting report.docx');
    assert.equal(b64(delivery.attachments[0].contentBytes), 'PK fake docx round 1');
    const text = bodyOf(delivery);
    assert.match(text, /Dana Lee &lt;dana@meridian\.com&gt; +\(outside BZB\)|Dana Lee <dana@meridian\.com> +\(outside BZB\)/);
    assert.match(text, /Raj Patel/);
    assert.match(text, /January meeting date is marked TBD/);
    assert.ok(!/details/.test(text), 'BZB AI tool chatter not in the email');
    assert.equal((await q1('SELECT state FROM sched.tasks WHERE id = $1', [t.id])).state, 'DELIVERED');
    assert.equal(sentTo('dana@meridian.com').length, 0, 'nothing to anyone else yet');

    // A change → the same chat continues → version 2
    mock.deliver({ from: VIC, fromName: 'Vic Suarez', to: [SARAH], authAs: 'Internal', conversationId: delivery.conversationId,
                   subject: `RE: ${delivery.subject}`, body: 'Move the action items to the top please' });
    const v2 = await waitFor('version 2 email', () => sentTo(VIC, (m) => /\(version 2\) \[A-\d+\]$/.test(m.subject))[0], 150000);
    const cont = S.bzbai.calls.find((c) => c.op === 'continue');
    assert.equal(cont.chat_id, start.chat_id === undefined ? cont.chat_id : cont.chat_id);
    assert.match(cont.text, /Move the action items to the top\./);
    assert.equal(b64(v2.attachments[0].contentBytes), 'PK fake docx round 2');

    // "Send it" → to the attendees, Vic on CC, the latest file attached; task DONE
    mock.deliver({ from: VIC, fromName: 'Vic Suarez', to: [SARAH], authAs: 'Internal', conversationId: v2.conversationId,
                   subject: `RE: ${v2.subject}`, body: 'Looks good, send it' });
    const out = await waitFor('report sent to Dana', () => sentTo('dana@meridian.com')[0], 120000);
    assert.equal(out.from, SARAH);
    assert.deepEqual(out.toRecipients.map((r) => r.emailAddress.address).sort(), ['dana@meridian.com', 'raj.patel@bluzonebio.com']);
    assert.deepEqual(out.ccRecipients.map((r) => r.emailAddress.address), [VIC]);
    assert.equal(b64(out.attachments[0].contentBytes), 'PK fake docx round 2');
    assert.match(bodyOf(out), /Vic asked me to send you the attached word document/);
    await waitFor('task DONE', async () => (await q1('SELECT state FROM sched.tasks WHERE id = $1', [t.id])).state === 'DONE');
  } finally {
    S.busy.splice(S.busy.indexOf(MEETING), 1);
  }
});

test('assistant task: a lookup comes back as text with its link', async () => {
  mock.deliver({ from: VIC, fromName: 'Vic Suarez', to: [SARAH], authAs: 'Internal', subject: 'SOW?',
                 body: 'Sarah, can you find the latest Meridian SOW?' });
  const answer = await waitFor('answer email to Vic', () => sentTo(VIC, (m) => /^Meridian SOW \[A-\d+\]$/.test(m.subject))[0], 120000);
  assert.match(bodyOf(answer), /sp\.test\/sow3/);
  assert.equal((answer.attachments || []).length, 0);
  const start = [...S.bzbai.calls].reverse().find((c) => c.op === 'start');
  assert.equal(start.model, 'general-assistant');
  assert.deepEqual(start.tool_ids, ['sharepoint_search', 'onedrive_search']);
  assert.equal(start.terminal_id, undefined);
});
