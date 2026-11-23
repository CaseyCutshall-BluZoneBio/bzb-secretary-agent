'use strict';
// Assistant tasks in the Processor (src/assist.js): recognising a request,
// the brief, and the employee's replies (edit / send / cancel / …).
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../../src/decide');
const A = require('../../src/assist');
const { route } = require('../../src/route');
const { normalizeMessage, messageUrl, attachmentsUrl, parseAttachments } = require('../../src/poller');
const { ctx, message, llm, VIC, SETTINGS, NO_CONSTRAINTS } = require('./fixtures');

const TYPES = {
  document: { label: 'Word document', model: 'bzb-docs-and-decks', output: 'file' },
  deck: { label: 'PowerPoint deck', model: 'bzb-docs-and-decks', output: 'file' },
  find: { label: 'Find a document', model: 'general-assistant', output: 'text' },
  outlook_draft: { label: 'Outlook draft', model: 'general-assistant', output: 'action' },
};
const ON = { ...SETTINGS, assistant_enabled: true, assistant_task_types: TYPES };
const VIC_AI = { ...VIC, bzbai_ready: true };

function run(c, { classify, calendar = { value: [] }, draft } = {}) {
  let S = D.start(c);
  const classifyReq = S.llm;
  S = D.interpret(S, S.llm ? classify : null);
  S = D.act(S, S.calendar ? calendar : null);
  const secondReq = S.llm;
  S = D.finish(S, S.llm ? draft : null);
  return { S, plan: S.plan, classifyReq, secondReq };
}

const NOTES = message({
  to_addresses: ['sarah.johnson@bluzonebio.com'], cc_addresses: ['dana@acme-bio.com', 'raj.patel@bluzonebio.com'],
  recipient_names: { 'dana@acme-bio.com': 'Dana Whitfield', 'raj.patel@bluzonebio.com': 'Raj Patel', 'sarah.johnson@bluzonebio.com': 'Sarah Johnson' },
  subject: 'Meridian notes', body_text: 'Sarah, please turn the attached notes into a meeting report and send it to Dana and Raj once I approve.',
  attachments: [{ id: 'AT1', name: 'notes.docx', size: 2048, inline: false }, { id: 'AT2', name: 'image001.png', size: 900, inline: true }],
});
const ASSIST_CLS = { is_scheduling_request: false, request_kind: 'assistant', duration_min: null, location: null, location_detail: null, constraints: NO_CONSTRAINTS, topic: null };
const BRIEF = {
  type: 'document', title: 'Meridian sync – meeting report', request: 'Turn the attached meeting notes into a one-page meeting report.',
  use_attachments: ['notes.docx', 'made-up.pdf'], recipients: [{ name: 'Dana', address: null }, { name: 'Raj Patel', address: null }],
  send_after_approval: true, send_to_meeting_attendees: false, meeting_hint: 'Meridian sync', questions: [],
};

const assistCtx = (over = {}) => ctx({ settings: ON, employees: [VIC_AI], message: NOTES, reply_target: NOTES, ...over });

test('an assistant request becomes a task: brief from the model, recipients resolved from the email', () => {
  const { plan, classifyReq, secondReq } = run(assistCtx(), { classify: llm(ASSIST_CLS), draft: llm(BRIEF) });
  assert.match(classifyReq.body.messages[1].content, /Attachments: notes\.docx\n/, 'inline images left out');
  assert.equal(secondReq.schema, 'assistant_brief');
  assert.match(secondReq.body.messages[1].content, /Attachments: notes\.docx$/m, 'inline images are not offered');
  assert.equal(plan.thread.id, null);
  assert.equal(plan.thread.create, null);
  assert.equal(plan.message.disposition, 'assistant_request');
  const c = plan.task.create;
  assert.equal(c.type, 'document');
  assert.equal(c.state, 'NEW');
  assert.equal(c.employee_id, 1);
  assert.equal(c.source_message_id, 101);
  assert.deepEqual(c.brief.use_attachments, ['notes.docx'], 'only files that exist');
  assert.equal(c.brief.send_after_approval, true);
  assert.ok(!('recipients' in c.brief));
  assert.deepEqual(plan.task.set.recipients, [
    { address: 'dana@acme-bio.com', name: 'Dana Whitfield', external: true },
    { address: 'raj.patel@bluzonebio.com', name: 'Raj Patel', external: false },
  ]);
  assert.equal(plan.outbox.length, 0, 'no email yet: the Tasks workflow starts the work');
});

test('a brief with a question → ASKING, and the question is emailed with the [A-…] token', () => {
  const { plan } = run(assistCtx(), { classify: llm(ASSIST_CLS), draft: llm({ ...BRIEF, questions: ['Which meeting was this?'] }) });
  assert.equal(plan.task.create.state, 'ASKING');
  const q = plan.outbox[0];
  assert.equal(q.purpose, 'task_question');
  assert.equal(q.task, true);
  assert.match(q.payload.subject, /\[A-\{\{TASK_ID\}\}\]$/);
  assert.match(q.payload.body_text, /Which meeting was this\?/);
  assert.equal(q.payload.to[0].address, 'vic@bluzonebio.com');
});

test('an Outlook draft to someone Sarah has no address for: she asks before starting', () => {
  const brief = { ...BRIEF, type: 'outlook_draft', recipients: [{ name: 'Tom Baker', address: null }] };
  const { plan } = run(assistCtx(), { classify: llm(ASSIST_CLS), draft: llm(brief) });
  assert.equal(plan.task.create.state, 'ASKING');
  assert.match(plan.outbox[0].payload.body_text, /email address for Tom Baker/);
});

test('an unclear brief, or the model down: no task, the employee is asked to rephrase', () => {
  for (const draft of [llm({ ...BRIEF, type: 'unclear' }), llm({ ...BRIEF, type: 'tarot reading' }), null]) {
    const { plan } = run(assistCtx(), { classify: llm(ASSIST_CLS), draft });
    assert.equal(plan.task, undefined);
    assert.equal(plan.message.disposition, 'assistant_unclear');
    assert.match(plan.outbox[0].payload.subject, /Not sure what you need/);
  }
});

test('no BZB AI key → a pointer to the portal; feature off → the old "not scheduling" behaviour', () => {
  const noKey = run(assistCtx({ employees: [{ ...VIC, bzbai_ready: false }] }), { classify: llm(ASSIST_CLS) });
  assert.equal(noKey.plan.message.disposition, 'assistant_no_key');
  assert.match(noKey.plan.outbox[0].payload.body_text, /BZB AI key/);
  const off = run(assistCtx({ settings: { ...ON, assistant_enabled: false } }), { classify: llm(ASSIST_CLS) });
  assert.equal(off.plan.message.disposition, 'ignored_not_scheduling');
  assert.equal(off.plan.outbox.length, 0);
});

test('a scheduling request still schedules (request_kind doesn\'t change that path)', () => {
  const cls = { ...ASSIST_CLS, is_scheduling_request: true, request_kind: 'scheduling', topic: 'Intro' };
  const { plan } = run(assistCtx({ message: message(), reply_target: message() }), { classify: llm(cls), draft: llm({ body: 'Hi Dana,\n\n{{SLOTS}}' }) });
  assert.ok(plan.thread.create);
  assert.equal(plan.task, undefined);
});

test('calendar not connected: assistant jobs still run, scheduling gets the connect notice', () => {
  const emp = { ...VIC_AI, calendar_auth: 'delegated', calendar_connected_at: null };
  const c = assistCtx({ employees: [emp] });
  assert.equal(route(c).kind, 'new_trigger');
  assert.equal(route(c).calendarBlocked, true);
  assert.ok(run(c, { classify: llm(ASSIST_CLS), draft: llm(BRIEF) }).plan.task.create);
  const sched = run(c, { classify: llm({ ...ASSIST_CLS, is_scheduling_request: true, request_kind: 'scheduling' }) });
  assert.equal(sched.plan.message.disposition, 'ignored_needs_reconnect');
  // without a key (or the feature off) nothing changes: ignored before any model call
  assert.equal(route(assistCtx({ employees: [{ ...emp, bzbai_ready: false }] })).disposition, 'ignored_needs_reconnect');
});

// --- replies ---------------------------------------------------------------------
function task(over = {}) {
  return {
    id: 42, employee_id: 1, type: 'document', state: 'DELIVERED', title: 'Meridian sync – meeting report', round: 1, plan_version: 3,
    brief: { send_after_approval: true, people: [{ address: 'dana@acme-bio.com', name: 'Dana Whitfield' }, { address: 'raj.patel@bluzonebio.com', name: 'Raj Patel' }],
             attendees: [{ address: 'mei.chen@meridian.com', name: 'Mei Chen' }] },
    recipients: [{ address: 'dana@acme-bio.com', name: 'Dana Whitfield', external: true }],
    files: [{ id: 5, round: 1, name: 'Meridian report.docx', role: 'output' }, { id: 6, round: 1, name: 'r1.md', role: 'source' }],
    bzbai: { chat_id: 'CH1' }, ...over,
  };
}
function replyCtx(body, t = task(), over = {}) {
  const msg = message({ id: 150, internet_message_id: '<r150@bzb>', graph_message_id: 'G-150', conversation_id: 'CONV-TASK',
    to_addresses: ['sarah.johnson@bluzonebio.com'], cc_addresses: [], subject: `RE: Meridian sync – meeting report [A-${t.id}]`, body_text: body });
  return ctx({ settings: ON, employees: [VIC_AI], message: msg, reply_target: msg, match_kind: 'task', task: t, ...over });
}
const REPLY = (o) => ({ intent: 'unclear', instructions: null, add_recipients: [], remove_recipients: [], only_these_recipients: false, note: null, ...o });

test('routing: only the task\'s own employee drives it; a spoofed or other sender does nothing', () => {
  assert.equal(route(replyCtx('send it')).kind, 'task_reply');
  const other = replyCtx('send it', task({ employee_id: 9 }));
  assert.equal(route(other).disposition, 'ignored_task_other');
  const spoof = replyCtx('send it');
  spoof.message.headers = { auth_as: 'Anonymous' };
  assert.equal(route(spoof).disposition, 'ignored_unauthenticated');
});

test('reply "looks good, send it" → the proposed list is sent: employee CC\'d, latest file attached, needs review if external', () => {
  const { plan, classifyReq } = run(replyCtx('Looks good, send it'), { classify: llm(REPLY({ intent: 'send' })) });
  assert.equal(classifyReq.schema, 'task_reply');
  assert.deepEqual(plan.task.transitions, ['SENDING']);
  assert.equal(plan.task.expected_plan_version, 3);
  const send = plan.outbox.find((o) => o.purpose === 'task_send');
  assert.deepEqual(send.payload.to.map((p) => p.address), ['dana@acme-bio.com']);
  assert.deepEqual(send.payload.cc.map((p) => p.address), ['vic@bluzonebio.com']);
  assert.deepEqual(send.payload.attachments, [{ task_file_id: 5 }], 'output only, not the .md');
  assert.equal(send.needs_approval, true);
  assert.equal(send.task, true);
  assert.match(send.payload.body_text, /Hi Dana,[\s\S]*Vic asked me to send you the attached word document[\s\S]*Sarah Johnson/);
});

test('reply adding people → confirm first (external flagged); then YES sends', () => {
  const add = REPLY({ intent: 'send', add_recipients: [{ name: 'Raj', address: null }, { name: 'Mei', address: null }, { name: 'Tom', address: 'tom@acme-bio.com' }] });
  const { plan } = run(replyCtx('Send it to Dana, Raj, Mei and tom@acme-bio.com'), { classify: llm(add) });
  assert.deepEqual(plan.task.transitions, ['CONFIRM_SEND']);
  assert.deepEqual(plan.task.set.recipients.map((r) => r.address),
    ['dana@acme-bio.com', 'raj.patel@bluzonebio.com', 'mei.chen@meridian.com', 'tom@acme-bio.com']);
  const conf = plan.outbox[0];
  assert.equal(conf.purpose, 'task_confirm_send');
  assert.match(conf.payload.body_text, /Mei Chen <mei\.chen@meridian\.com>\s+\(outside BZB\)/);
  assert.match(conf.payload.body_text, /3 of them are outside BZB/);
  assert.ok(!plan.outbox.some((o) => o.purpose === 'task_send'));

  const t2 = task({ state: 'CONFIRM_SEND', recipients: plan.task.set.recipients, plan_version: 4 });
  const yes = run(replyCtx('yes', t2), { classify: llm(REPLY({ intent: 'send' })) });
  assert.deepEqual(yes.plan.task.transitions, ['SENDING']);
  assert.equal(yes.plan.outbox.find((o) => o.purpose === 'task_send').payload.to.length, 4);
});

test('a name Sarah has never seen an address for is asked about, never guessed', () => {
  const { plan } = run(replyCtx('send it to Bob'), { classify: llm(REPLY({ intent: 'send', add_recipients: [{ name: 'Bob', address: null }] })) });
  assert.match(plan.outbox[0].payload.body_text, /don't have an email address for Bob/);
  assert.ok(!plan.outbox.some((o) => o.purpose === 'task_send'));
});

test('"just Raj" replaces the list; removing someone drops them', () => {
  const only = run(replyCtx('just send it to Raj'), { classify: llm(REPLY({ intent: 'send', only_these_recipients: true, add_recipients: [{ name: 'Raj', address: null }] })) });
  assert.deepEqual(only.plan.task.set.recipients.map((r) => r.address), ['raj.patel@bluzonebio.com']);
  const t = task({ recipients: [{ address: 'dana@acme-bio.com', name: 'Dana Whitfield' }, { address: 'raj.patel@bluzonebio.com', name: 'Raj Patel' }] });
  const drop = run(replyCtx('send it, but not to Dana', t), { classify: llm(REPLY({ intent: 'send', remove_recipients: ['Dana'] })) });
  assert.deepEqual(drop.plan.task.set.recipients.map((r) => r.address), ['raj.patel@bluzonebio.com']);
});

test('reply with changes → another round in the same BZB AI chat', () => {
  const { plan } = run(replyCtx('Move the action items to the top'), { classify: llm(REPLY({ intent: 'edit', instructions: 'Move the action items to the top.' })) });
  assert.deepEqual(plan.task.transitions, ['WORKING']);
  assert.equal(plan.task.set.round, 2);
  assert.equal(plan.task.set.pending_instruction, 'Move the action items to the top.');
  assert.equal(plan.task.set.bzbai.task_id, null);
  assert.equal(plan.outbox.length, 0);
});

test('changes while it\'s still being worked on are queued, with a short note', () => {
  const t = task({ state: 'WORKING', pending_instruction: 'Add a date.' });
  const { plan } = run(replyCtx('and make it shorter', t), { classify: llm(REPLY({ intent: 'edit', instructions: 'Make it shorter.' })) });
  assert.deepEqual(plan.task.transitions, []);
  assert.equal(plan.task.set.pending_instruction, 'Add a date.\n\nMake it shorter.');
  assert.equal(plan.outbox[0].purpose, 'task_notice');
});

test('cancel, thanks, an answer to Sarah\'s question, and a new job in the same thread', () => {
  const c = run(replyCtx('never mind'), { classify: llm(REPLY({ intent: 'cancel' })) });
  assert.deepEqual(c.plan.task.transitions, ['CANCELLED']);
  assert.match(c.plan.outbox[0].payload.body_text, /Nothing was sent/);

  const th = run(replyCtx('thanks!', task({ brief: {} })), { classify: llm(REPLY({ intent: 'thanks' })) });
  assert.deepEqual(th.plan.task.transitions, ['DONE']);

  const ans = run(replyCtx('It was the Nov 20 sync', task({ state: 'ASKING', brief: { questions: ['Which meeting?'] } })), { classify: llm(REPLY({ intent: 'unclear' })) });
  assert.deepEqual(ans.plan.task.transitions, ['NEW']);
  assert.deepEqual(ans.plan.task.set.brief.answers, ['It was the Nov 20 sync']);

  const nr = run(replyCtx('Now make it a deck too'), { classify: llm(REPLY({ intent: 'new_request', instructions: 'Make a 5-slide deck from the report.' })),
                                                       draft: llm({ ...BRIEF, type: 'deck', title: 'Meridian deck', recipients: [] }) });
  assert.equal(nr.plan.task.create.type, 'deck');
  assert.equal(nr.plan.task.create.parent_task_id, 42);
});

test('unclear twice → handed back', () => {
  const first = run(replyCtx('hmm'), { classify: llm(REPLY()) });
  assert.equal(first.plan.task.set.brief.clarify_asked, true);
  assert.equal(first.plan.outbox[0].purpose, 'task_question');
  const second = run(replyCtx('hmm', task({ brief: { clarify_asked: true } })), { classify: llm(REPLY()) });
  assert.deepEqual(second.plan.task.transitions, ['NEEDS_HUMAN']);
  assert.ok(second.plan.task.set.needs_human_reason);
});

// --- poller ----------------------------------------------------------------------
test('poller: attachment names and sizes are listed separately, only when there are some, never their content', () => {
  const settings = { graph_base_url: 'https://g/v1.0', sarah_upn: 's@b.com' };
  assert.match(decodeURIComponent(messageUrl(settings, 'M1')), /hasAttachments/);
  assert.ok(!messageUrl(settings, 'M1').includes('expand'), 'the message fetch never pulls attachment content');
  assert.equal(decodeURIComponent(attachmentsUrl(settings, 'M1')),
    'https://g/v1.0/users/s@b.com/messages/M1/attachments?$select=id,name,contentType,size,isInline&$top=50');
  const list = [{ '@odata.type': '#microsoft.graph.fileAttachment', id: 'A1', name: 'notes.docx', contentType: 'application/msword', size: 2048, isInline: false },
                { '@odata.type': '#microsoft.graph.itemAttachment', id: 'A2', name: 'FW: thread', size: 10, isInline: false }];
  assert.deepEqual(parseAttachments(list), [
    { id: 'A1', name: 'notes.docx', content_type: 'application/msword', size: 2048, inline: false, kind: 'file' },
    { id: 'A2', name: 'FW: thread', content_type: null, size: 10, inline: false, kind: 'item' },
  ]);
  const m = normalizeMessage({ id: 'M1', internetMessageId: '<x>', hasAttachments: true, from: { emailAddress: { address: 'Vic@BluZoneBio.com' } } });
  assert.equal(m.has_attachments, true);
  assert.deepEqual(m.attachments, []);
  assert.equal(normalizeMessage({ id: 'M2' }).has_attachments, false);
});

test('resolvePerson: unique match by name words; ambiguous or unknown is unresolved', () => {
  const known = [{ address: 'dan.lee@x.com', name: 'Dan Lee' }, { address: 'dan.ortiz@x.com', name: 'Dan Ortiz' }, { address: 'mei@y.com', name: '' }];
  assert.equal(A.resolvePerson({ name: 'Dan Lee' }, known).person.address, 'dan.lee@x.com');
  assert.equal(A.resolvePerson({ name: 'Dan' }, known).ambiguous, true);
  assert.equal(A.resolvePerson({ name: 'Mei' }, known).person.address, 'mei@y.com', 'from the address when there is no name');
  assert.equal(A.resolvePerson({ name: 'Zed', address: 'zed@z.com' }, known).person.address, 'zed@z.com');
  assert.equal(A.resolvePerson({ name: 'Zed', address: 'not an address' }, known).ok, false);
});

test('"send it to me": the requesting employee is never a proposed recipient (they\'re always on CC)', () => {
  const brief = { ...BRIEF, recipients: [{ name: 'Casey', address: 'vic@bluzonebio.com' }, { name: 'Dana', address: null }] };
  const { plan } = run(assistCtx(), { classify: llm(ASSIST_CLS), draft: llm(brief) });
  assert.deepEqual(plan.task.set.recipients.map((r) => r.address), ['dana@acme-bio.com']);
});
