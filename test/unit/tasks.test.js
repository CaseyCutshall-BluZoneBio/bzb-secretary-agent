'use strict';
// The task engine (src/tasks.js), driven the way the "Sarah · Task step"
// workflow drives it: step → calls (one kind per round) → results → step …
const test = require('node:test');
const assert = require('node:assert/strict');
const TK = require('../../src/tasks');
const { VIC, SETTINGS, llm } = require('./fixtures');

const TYPES = {
  document: { label: 'Word document', model: 'bzb-docs-and-decks', tools: [], terminal: true, output: 'file', ext: ['docx'], source_ext: ['md'],
              instruction: 'Use the bzb-docx skill. Write the Markdown to {dir}/r{round}.md and build {dir}/r{round}.docx.' },
  deck: { label: 'PowerPoint deck', model: 'bzb-docs-and-decks', tools: [], terminal: true, output: 'file', ext: ['pptx'], source_ext: ['md'],
          instruction: 'Use the bzb-pptx skill. Write {dir}/r{round}.md and build {dir}/r{round}.pptx.' },
  spreadsheet: { label: 'Excel spreadsheet', model: 'general-assistant', tools: ['generate_xlsx_spreadsheets'], terminal: false, output: 'file', ext: ['xlsx'], source_ext: [],
                 instruction: 'Use the spreadsheet tool.' },
  find: { label: 'Find a document', model: 'general-assistant', tools: ['sharepoint_search'], terminal: false, output: 'text', instruction: 'Search.' },
  outlook_draft: { label: 'Outlook draft', model: 'general-assistant', tools: ['outlook_draft'], terminal: false, output: 'action', action_tool: 'create_outlook_draft', instruction: 'Draft it.' },
};
const SET = { ...SETTINGS, assistant_enabled: true, assistant_task_types: TYPES, bzbai_terminal_id: 'TERM',
              portal_internal_url: 'http://sarah-portal:3001', portal_base_url: 'https://portal.test', bzbai_deadline_min: 30, bzbai_ack_after_min: 5, bzbai_max_self_rounds: 1 };
const NOW = '2026-11-23T15:00:00.000Z';
const EMP = { ...VIC, upn: 'vic@bluzonebio.com', bzbai_ready: true, calendar_auth: 'delegated', calendar_connected_at: '2026-10-01T00:00:00Z', needs_reconnect: false };

function task(over = {}) {
  return { id: 42, employee_id: 1, type: 'document', state: 'NEW', title: 'Meridian sync – meeting report', round: 1, self_rounds: 0, plan_version: 2,
           brief: { request: 'Turn the attached notes into a one-page meeting report.', send_after_approval: true, send_to_meeting_attendees: true,
                    meeting_hint: 'Meridian sourcing sync', use_attachments: [] },
           bzbai: {}, recipients: [], files: [], pending_instruction: null, ...over };
}
function claim(over = {}, why = 'start', extra = {}) {
  return { why, now: NOW, task: task(over), employee: EMP, settings: SET, replies: [], parent: null,
           source: { id: 101, graph_message_id: 'G-101', subject: 'Meridian notes',
                     attachments: [{ id: 'AT1', name: 'notes.docx', size: 2048, inline: false, kind: 'file' },
                                   { id: 'AT2', name: 'image001.png', size: 10, inline: true, kind: 'file' },
                                   { id: 'AT3', name: 'FW: thread', size: 10, inline: false, kind: 'item' }] },
           ...extra };
}

// Drive one Task step run. `answer(call)` returns the result for each call.
function drive(c, answer) {
  let out = TK.step(TK.begin(c), null);
  const rounds = [];
  while (out.calls) {
    const kinds = new Set(out.calls.map((x) => x.kind));
    assert.equal(kinds.size, 1, 'one kind of call per round');
    rounds.push(out.calls);
    const results = out.calls.map((call, i) => ({ i, kind: call.kind, res: answer(call, rounds.length) }));
    out = TK.step(out.T, results);
  }
  return { final: out.final, rounds, T: out.T };
}
const op = (call) => (call.body && call.body.op) || (call.payload && call.payload.op) || call.kind;

const MEETING = { value: [
  { subject: 'Meridian sourcing sync', start: { dateTime: '2026-11-20T15:00:00.0000000' }, isCancelled: false,
    attendees: [{ emailAddress: { address: 'dana@meridian.com', name: 'Dana Lee' }, type: 'required' },
                { emailAddress: { address: 'vic@bluzonebio.com', name: 'Vic Suarez' }, type: 'required' },
                { emailAddress: { address: 'room1@bluzonebio.com', name: 'Room 1' }, type: 'resource' },
                { emailAddress: { address: 'raj.patel@bluzonebio.com', name: 'Raj Patel' }, type: 'optional' }],
    organizer: { emailAddress: { address: 'vic@bluzonebio.com', name: 'Vic Suarez' } } },
  { subject: 'Unrelated standup', start: { dateTime: '2026-11-21T15:00:00.0000000' }, attendees: [] },
] };

test('start: workspace → meeting attendees → attachments copied in → BZB AI started → WORKING', () => {
  const { final, rounds } = drive(claim(), (call) => {
    switch (op(call)) {
      case 'workspace': return { home: '/home/b1', dir: '/home/b1/sarah/42' };
      case 'calendar_view': return MEETING;
      case 'graph': return { name: 'notes.docx', contentType: 'application/msword', contentBytes: 'Tk9URVM=' };
      case 'upload': return { path: '/home/b1/sarah/42/notes.docx', size: 5 };
      case 'start': return { chat_id: 'CH1', message_id: 'M1', task_id: 'TK1' };
      default: throw new Error(`unexpected ${op(call)}`);
    }
  });
  assert.deepEqual(rounds.map((r) => op(r[0])), ['workspace', 'calendar_view', 'graph', 'upload', 'start']);
  assert.equal(rounds[0][0].url, 'http://sarah-portal:3001/internal/v1/bzbai');
  assert.equal(rounds[1][0].url, 'http://sarah-portal:3001/internal/v1/calendar');
  assert.equal(rounds[2].length, 1, 'only the real file: not the inline image or the attached email');
  assert.match(rounds[2][0].url, /\/users\/sarah\.johnson%40bluzonebio\.com\/messages\/G-101\/attachments\/AT1$/);
  const up = rounds[3][0].body;
  assert.deepEqual([up.dir, up.name, up.content_base64, up.employee_upn], ['/home/b1/sarah/42', 'notes.docx', 'Tk9URVM=', 'vic@bluzonebio.com']);
  const start = rounds[4][0].body;
  assert.equal(start.model, 'bzb-docs-and-decks');
  assert.equal(start.terminal_id, 'TERM');
  assert.match(start.text, /Turn the attached notes into a one-page meeting report\./);
  assert.match(start.text, /- \/home\/b1\/sarah\/42\/notes\.docx/);
  assert.match(start.text, /\/home\/b1\/sarah\/42\/r1\.docx/);
  assert.match(start.text, /write TBD/);

  assert.deepEqual(final.task.transitions, ['WORKING']);
  const s = final.task.set;
  assert.equal(final.task.expected_plan_version, 2);
  assert.equal(s.unlock, true);
  assert.equal(s.bzbai.chat_id, 'CH1');
  assert.equal(s.bzbai.dir, '/home/b1/sarah/42');
  assert.deepEqual(s.bzbai.inputs, ['notes.docx'], 'the employee\'s files are remembered, so they are never taken for results');
  assert.equal(s.deadline_at, '2026-11-23T15:30:00.000Z');
  assert.deepEqual(s.recipients, [
    { address: 'dana@meridian.com', name: 'Dana Lee', external: true },
    { address: 'raj.patel@bluzonebio.com', name: 'Raj Patel', external: false },
  ], 'attendees, minus Vic, Sarah and the room');
  assert.equal(s.brief.meeting, 'Meridian sourcing sync');
  assert.deepEqual(s.brief.skipped_files, ['FW: thread']);
  assert.equal(final.outbox.length, 0);
});

test('start: people the employee named stay the proposal; the meeting doesn\'t override them', () => {
  const named = [{ address: 'tom@acme.com', name: 'Tom', external: true }];
  const { final } = drive(claim({ recipients: named }), (call) => ({
    workspace: { dir: '/home/b1/sarah/42' }, calendar_view: MEETING, graph: { name: 'n.docx', contentBytes: 'QQ==' },
    upload: { path: '/home/b1/sarah/42/n.docx' }, start: { chat_id: 'CH1', message_id: 'M1', task_id: 'T1' } }[op(call)]));
  assert.equal(final.task.set.recipients, undefined);
  assert.equal(final.task.set.brief.attendees.length, 2);
});

const RUNNING = { state: 'WORKING', bzbai: { chat_id: 'CH1', message_id: 'M1', task_id: 'TK1', dir: '/home/b1/sarah/42', started_at: '2026-11-23T14:58:00.000Z' },
                  deadline_at: '2026-11-23T15:28:00.000Z' };

test('poll: still running → just released; after 5 minutes one "working on it" email; past the deadline → stopped, write-up next', () => {
  const early = drive(claim(RUNNING, 'poll'), () => ({ done: false, content: '', steps: [] }));
  assert.equal(early.final.outbox.length, 0);
  assert.deepEqual(early.final.task.transitions, []);
  assert.equal(early.final.task.set.bzbai.polls, 1);

  const later = drive({ ...claim(RUNNING, 'poll'), now: '2026-11-23T15:05:00.000Z' }, () => ({ done: false, content: '', steps: [] }));
  assert.equal(later.final.task.set.ack_sent, true);
  assert.equal(later.final.outbox[0].purpose, 'task_ack');
  assert.match(later.final.outbox[0].payload.subject, /\[A-42\]$/);

  const acked = drive({ ...claim({ ...RUNNING, ack_sent_at: 'x' }, 'poll'), now: '2026-11-23T15:10:00.000Z' }, () => ({ done: false, steps: [] }));
  assert.equal(acked.final.outbox.length, 0, 'only once');

  const late = drive({ ...claim(RUNNING, 'poll'), now: '2026-11-23T15:31:00.000Z' }, (call) => (op(call) === 'status' ? { done: false, steps: [] } : {}));
  // Stopped; no file yet → no hand-back: the write-up turn goes next pass.
  assert.deepEqual(late.rounds.map((r) => op(r[0])), ['status', 'stop', 'list']);
  assert.deepEqual(late.final.task.transitions, []);
  assert.equal(late.final.outbox.length, 0);
  assert.equal(late.final.task.set.bzbai.wrapup_pending, true);
  assert.equal(late.final.task.set.bzbai.message_id, null);
});

test('out of time: a file it finished before the stop is delivered, saying the search was cut short', () => {
  const late = drive({ ...claim(RUNNING, 'poll'), now: '2026-11-23T15:31:00.000Z' }, (call) => {
    switch (op(call)) {
      case 'status': return { done: false, steps: [] };
      case 'stop': return {};
      case 'list': return { entries: [{ name: 'r1.docx', type: 'file', modified: Date.parse('2026-11-23T15:29:00Z') / 1000 }] };
      case 'file': return { content_base64: 'UEs=', content_type: 'x' };
      case 'store_file': return { id: 77 };
      default: throw new Error(op(call));
    }
  });
  assert.deepEqual(late.final.task.transitions, ['DELIVERED']);
  assert.deepEqual(late.final.outbox[0].payload.attachments, [{ task_file_id: 77 }]);
  assert.match(late.final.outbox[0].payload.body_text, /ran out of search time, so this is built from what it had found/);
});

test('out of time: the write-up turn continues the chat; if that runs out too, handed back with a useful email', () => {
  const pending = { ...RUNNING, bzbai: { ...RUNNING.bzbai, message_id: null, task_id: null, wrapup_pending: true } };
  const w = drive(claim(pending, 'poll'), () => ({ chat_id: 'CH1', message_id: 'M9', task_id: 'TK9' }));
  assert.equal(op(w.rounds[0][0]), 'continue');
  assert.match(w.rounds[0][0].body.text, /^Time is up\. Stop searching now/);
  assert.match(w.rounds[0][0].body.text, /r1\.docx/);
  assert.equal(w.final.task.set.bzbai.wrapup, true);
  assert.equal(w.final.task.set.bzbai.wrapup_pending, false);
  assert.equal(w.final.task.set.bzbai.started_at, RUNNING.bzbai.started_at, 'files from before the stop still count');
  assert.equal(w.final.task.set.deadline_at, '2026-11-23T15:15:00.000Z', 'bzbai_wrapup_min (15)');

  const wrapping = { ...RUNNING, bzbai: { ...RUNNING.bzbai, wrapup: true } };
  const gone = drive({ ...claim(wrapping, 'poll'), now: '2026-11-23T15:45:00.000Z' }, (call) => (op(call) === 'list' ? { entries: [] } : { done: false, steps: [] }));
  assert.deepEqual(gone.final.task.transitions, ['NEEDS_HUMAN']);
  assert.match(gone.final.task.set.needs_human_reason, /worked on it for 47 minutes/);
  const body = gone.final.outbox[0].payload.body_text;
  assert.match(body, /I couldn't finish "Meridian sync – meeting report"\. BZB AI ran out of time/);
  assert.match(body, /Nothing has been sent to anyone\. Reply TRY AGAIN/);
  assert.match(body, /name the documents or publications to use, or attach them/);
});

test('queued behind another run: one "next in line" email, nothing started', () => {
  const q = drive(claim({}, 'queued'), () => { throw new Error('no calls'); });
  assert.equal(q.rounds.length, 0);
  assert.equal(q.final.task.set.ack_sent, true);
  assert.match(q.final.outbox[0].payload.body_text, /one request at a time[\s\S]*next in line/);
  const again = drive(claim({ ack_sent_at: 'x' }, 'queued'), () => ({}));
  assert.equal(again.final.outbox.length, 0);
});

test('two deliverables asked for (a deck and a one-page summary): both collected, checked and attached; inputs never are', () => {
  const t = { ...RUNNING, type: 'deck', title: 'ATI briefing', round: 2,
              bzbai: { ...RUNNING.bzbai, inputs: ['ati-report.pdf'] } };
  const at = (m) => Date.parse(`2026-11-23T15:${m}:00Z`) / 1000;
  const seen = {};
  const { final, rounds } = drive(claim(t, 'poll'), (call) => {
    switch (op(call)) {
      case 'status': return { done: true, content: 'Rebuilt both with Vic\'s figure: `r2.pptx` (5 slides) and the 1-page `ati-exec-summary.docx` ("the', steps: [] };
      case 'list': return { entries: [
        { name: 'ati-report.pdf', type: 'file', modified: at(10) }, { name: 'r1.pptx', type: 'file', modified: at(13) },
        { name: 'r1.md', type: 'file', modified: 100 }, { name: 'r2.md', type: 'file', modified: at(10) }, { name: 'r2.pptx', type: 'file', modified: at(11) },
        { name: 'ati-exec-summary.md', type: 'file', modified: at(10) }, { name: 'ati-exec-summary.docx', type: 'file', modified: at(12) }] };
      case 'file': return { content_base64: call.body.path.endsWith('.md') ? Buffer.from(`# ${call.body.path}`).toString('base64') : 'UEs=', content_type: 'x' };
      case 'store_file': return { id: { 'ATI briefing.pptx': 1, 'ati-exec-summary.docx': 2 }[call.payload.name] || 9 };
      case 'llm': seen.review = call.body.messages[1].content; return llm({ ok: true, problems: [], fix: null, notes: [] });
      default: throw new Error(op(call));
    }
  });
  assert.deepEqual(rounds[2].map((c) => c.body.path.split('/').pop()), ['r2.pptx', 'ati-exec-summary.docx', 'r2.md', 'ati-exec-summary.md']);
  assert.match(seen.review, /Files made: ATI briefing\.pptx, ati-exec-summary\.docx/);
  assert.match(seen.review, /### ATI briefing\.pptx[\s\S]*### ati-exec-summary\.docx/);
  const mail = final.outbox[0].payload;
  assert.deepEqual(mail.attachments, [{ task_file_id: 1 }, { task_file_id: 2 }]);
  assert.match(mail.body_text, /^Hi Vic,\n\nHere's version 2 of ATI briefing \(attached\)\.\n\nAttached:/);
  assert.match(mail.body_text, /Attached:\n {2}- ATI briefing\.pptx\n {2}- ati-exec-summary\.docx/);
  assert.ok(!/BZB AI's note|r2\.pptx|"the/.test(mail.body_text), 'no raw BZB AI chatter');
});

const DONE_STATUS = { done: true, content: '<details type="tool_calls">…</details>\nBuilt the one-page report. The January date is marked TBD.', steps: [] };
const MD = Buffer.from('---\ntitle: Report\n---\n## Action Items\n| a | b |').toString('base64');

function finished(over = {}, review = { ok: true, problems: [], fix: null, notes: ['The January meeting date is marked TBD.'] }) {
  return drive(claim({ ...RUNNING, ...over }, 'poll'), (call) => {
    switch (op(call)) {
      case 'status': return DONE_STATUS;
      case 'list': return { entries: [{ name: 'notes.docx', type: 'file', modified: 1 }, { name: 'r1.docx', type: 'file', modified: 2 }, { name: 'r1.md', type: 'file', modified: 2 }] };
      case 'file': return call.body.path.endsWith('.md') ? { content_base64: MD, content_type: 'text/markdown' }
        : { content_base64: 'UEs=', content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
      case 'store_file': return { id: call.payload.role === 'output' ? 501 : 502 };
      case 'llm': return llm(review);
      case 'continue': return { chat_id: 'CH1', message_id: 'M2', task_id: 'TK2' };
      default: throw new Error(`unexpected ${op(call)}`);
    }
  });
}

test('done: the round\'s files are collected, stored, checked by Sarah, and delivered with the .docx attached', () => {
  const recips = [{ address: 'dana@meridian.com', name: 'Dana Lee', external: true }];
  const { final, rounds } = finished({ recipients: recips });
  assert.deepEqual(rounds.map((r) => op(r[0])), ['status', 'list', 'file', 'store_file', 'llm']);
  assert.deepEqual(rounds[2].map((c) => c.body.path), ['/home/b1/sarah/42/r1.docx', '/home/b1/sarah/42/r1.md']);
  const stored = rounds[3].map((c) => c.payload);
  assert.deepEqual(stored.map((p) => [p.name, p.role, p.round, p.task_id]),
    [['Meridian sync meeting report.docx', 'output', 1, 42], ['Meridian sync meeting report.md', 'source', 1, 42]]);
  assert.match(rounds[4][0].body.messages[1].content, /## Action Items/, 'Sarah reads the Markdown source');
  assert.equal(rounds[4][0].url, SET.litellm_url);

  assert.deepEqual(final.task.transitions, ['DELIVERED']);
  assert.equal(final.task.set.delivered, true);
  assert.equal(final.task.set.bzbai.done, true);
  const mail = final.outbox[0];
  assert.equal(mail.purpose, 'task_delivery');
  assert.deepEqual(mail.payload.attachments, [{ task_file_id: 501 }], 'the .docx, not the .md');
  assert.equal(mail.payload.subject, 'Meridian sync – meeting report [A-42]');
  const body = mail.payload.body_text;
  assert.match(body, /Here's the word document you asked for \(attached\)/);
  assert.ok(!/BZB AI's note|<details/.test(body), 'no raw BZB AI chatter');
  assert.match(body, /Worth checking:\n {2}- The January meeting date is marked TBD\./);
  assert.match(body, /reply SEND IT and I'll send it to:\n {4}Dana Lee <dana@meridian\.com> {3}\(outside BZB\)/);
});

test('Sarah\'s check finds a problem BZB AI can fix → one fix-up turn in the same chat, still WORKING', () => {
  const { final, rounds } = finished({}, { ok: false, problems: ['No decisions section'], fix: 'Add a Decisions section.', notes: [] });
  assert.equal(op(rounds[5][0]), 'continue');
  assert.equal(rounds[5][0].body.chat_id, 'CH1');
  assert.match(rounds[5][0].body.text, /\(Sarah's own check\) Add a Decisions section\./);
  assert.deepEqual(final.task.transitions, []);
  assert.equal(final.task.set.self_rounds, 1);
  assert.equal(final.task.set.bzbai.message_id, 'M2');
  assert.equal(final.outbox.length, 0);
  // already used the fix-up: delivered, saying plainly what isn't right yet
  const again = finished({ self_rounds: 1 }, { ok: false, problems: ['No decisions section'], fix: 'Add a Decisions section.', notes: [] });
  assert.deepEqual(again.final.task.transitions, ['DELIVERED']);
  assert.match(again.final.outbox[0].payload.body_text, /Not right yet:\n {2}- No decisions section\nReply FIX IT/);
});

test('an edit round: continue the chat with the change, round 2 file names; then delivered as version 2', () => {
  const edit = { ...RUNNING, round: 2, pending_instruction: 'Move the action items to the top.',
                 bzbai: { chat_id: 'CH1', message_id: null, task_id: null, dir: '/home/b1/sarah/42', done: false } };
  const { final, rounds } = drive(claim(edit, 'poll'), () => ({ chat_id: 'CH1', message_id: 'M3', task_id: 'TK3' }));
  assert.equal(op(rounds[0][0]), 'continue');
  assert.match(rounds[0][0].body.text, /Changes from Vic:\nMove the action items to the top\./);
  assert.match(rounds[0][0].body.text, /r2\.docx/);
  assert.equal(final.task.set.pending_instruction, null);
  assert.deepEqual(final.task.transitions, [], 'WORKING already');

  const v2 = drive(claim({ ...RUNNING, round: 2 }, 'poll'), (call) => {
    switch (op(call)) {
      case 'status': return DONE_STATUS;
      case 'list': return { entries: ['r1.docx', 'r1.md', 'r2.docx', 'r2.md'].map((name) => ({ name, type: 'file', modified: 1 })) };
      case 'file': return { content_base64: call.body.path.endsWith('.md') ? MD : 'UEs=', content_type: 'x' };
      case 'store_file': return { id: call.payload.role === 'output' ? 601 : 602 };
      default: return llm({ ok: true, problems: [], fix: null, notes: [] });
    }
  });
  assert.deepEqual(v2.rounds[2].map((c) => c.body.path.split('/').pop()), ['r2.docx', 'r2.md']);
  assert.ok(v2.rounds[3].every((c) => c.payload.round === 2));
  assert.equal(v2.final.outbox[0].payload.subject, 'Meridian sync – meeting report (version 2) [A-42]');
  assert.match(v2.final.outbox[0].payload.body_text, /updated word document, version 2/);
});

test('BZB AI used a different file name: the newest file of the right type from this run', () => {
  const { rounds } = drive(claim(RUNNING, 'poll'), (call) => {
    switch (op(call)) {
      case 'status': return DONE_STATUS;
      case 'list': return { entries: [{ name: 'old.docx', type: 'file', modified: 100 }, { name: 'meridian-report.docx', type: 'file', modified: Date.parse('2026-11-23T14:59:00Z') / 1000 }] };
      case 'file': return { content_base64: 'UEs=', content_type: 'x' };
      case 'store_file': return { id: 7 };
      default: return llm({ ok: true, problems: [], fix: null, notes: [] });
    }
  });
  assert.deepEqual(rounds[2].map((c) => c.body.path), ['/home/b1/sarah/42/meridian-report.docx']);
});

test('no file produced → handed back with why', () => {
  const { final } = drive(claim(RUNNING, 'poll'), (call) => (op(call) === 'status' ? DONE_STATUS : { entries: [] }));
  assert.deepEqual(final.task.transitions, ['NEEDS_HUMAN']);
  assert.match(final.task.set.needs_human_reason, /didn't produce the docx file/);
});

test('a lookup (text): the answer goes in the email, links kept, tool chatter gone; no attachment', () => {
  const t = { ...RUNNING, type: 'find', title: 'Meridian SOW', bzbai: { chat_id: 'CH1', message_id: 'M1' }, brief: { request: 'Find the Meridian SOW' } };
  const { final, rounds } = drive(claim(t, 'poll'), () => ({ done: true, steps: [{ name: 'search_sharepoint', result: '...' }],
    content: '<details type="tool_calls" done="true">search</details>\n1. [Meridian SOW v3.docx](https://x.sharepoint.com/a) — modified Nov 2' }));
  assert.equal(rounds.length, 1);
  assert.deepEqual(final.task.transitions, ['DELIVERED']);
  assert.equal(final.task.set.result_text, '1. [Meridian SOW v3.docx](https://x.sharepoint.com/a) — modified Nov 2');
  const body = final.outbox[0].payload.body_text;
  assert.match(body, /Meridian SOW:\n\n1\. \[Meridian SOW v3\.docx\]\(https:\/\/x\.sharepoint\.com\/a\)/);
  assert.equal(final.outbox[0].payload.attachments, undefined);
});

test('an Outlook draft: done only if the draft tool succeeded; nothing is sent', () => {
  const t = { ...RUNNING, type: 'outlook_draft', title: 'Reply to Dana', bzbai: { chat_id: 'CH1', message_id: 'M1' }, brief: { request: 'Draft a reply' } };
  const ok = drive(claim(t, 'poll'), () => ({ done: true, content: 'Draft saved.', steps: [{ name: 'create_outlook_draft', result: 'Draft saved in the user\'s Outlook Drafts folder. It has NOT been sent.' }] }));
  assert.deepEqual(ok.final.task.transitions, ['DELIVERED']);
  assert.match(ok.final.outbox[0].payload.body_text, /Done: Reply to Dana\.[\s\S]*Nothing has been sent\./);
  const bad = drive(claim(t, 'poll'), () => ({ done: true, content: 'Sorry', steps: [{ name: 'create_outlook_draft', result: 'Microsoft denied the write (403).' }] }));
  assert.deepEqual(bad.final.task.transitions, ['NEEDS_HUMAN']);
  const none = drive(claim(t, 'poll'), () => ({ done: true, content: 'I drafted it!', steps: [] }));
  assert.deepEqual(none.final.task.transitions, ['NEEDS_HUMAN'], 'a claim without the tool call is not trusted');
});

test('an Outlook draft is addressed exactly as resolved: the addresses go into the request', () => {
  const t = task({ type: 'outlook_draft', brief: { request: 'Draft a reply to Dana' }, recipients: [{ address: 'dana@meridian.com', name: 'Dana Lee' }] });
  const { rounds } = drive({ ...claim(), task: t }, () => ({ chat_id: 'C', message_id: 'M', task_id: 'T' }));
  assert.equal(rounds.length, 1, 'no terminal, no uploads');
  assert.match(rounds[0][0].body.text, /Address the draft to exactly: Dana Lee <dana@meridian\.com>/);
  assert.deepEqual(rounds[0][0].body.tool_ids, ['outlook_draft']);
  assert.equal(rounds[0][0].body.terminal_id, undefined);
});

test('a spreadsheet: the file comes from the /cache/files link the tool wrote', () => {
  const t = { ...RUNNING, type: 'spreadsheet', title: 'Action items', bzbai: { chat_id: 'CH1', message_id: 'M1' }, brief: { request: 'x' } };
  const { final, rounds } = drive(claim(t, 'poll'), (call) => {
    switch (op(call)) {
      case 'status': return { done: true, content: 'Here is the Excel workbook:\n\n[Action items.xlsx](/cache/files/action-items_cf87ee.xlsx)', steps: [] };
      case 'file': return { content_base64: 'UEs=', content_type: 'application/octet-stream' };
      case 'store_file': return { id: 9 };
      default: throw new Error(op(call));
    }
  });
  assert.deepEqual(rounds[1][0].body, { employee_upn: 'vic@bluzonebio.com', op: 'file', cache_path: '/cache/files/action-items_cf87ee.xlsx' });
  assert.equal(rounds[2][0].payload.name, 'Action items.xlsx');
  assert.deepEqual(final.outbox[0].payload.attachments, [{ task_file_id: 9 }]);
});

test('failures: a refused key is handed back with the portal link; BZB AI down is retried, the third time handed back', () => {
  const refused = drive(claim(), () => ({ error: { status: 409, body: { error: { code: 'BzbaiKeyRejected' } } } }));
  assert.deepEqual(refused.final.task.transitions, ['NEEDS_HUMAN']);
  assert.match(refused.final.outbox[0].payload.body_text, /https:\/\/portal\.test\/bzb-ai/);
  const down = drive(claim(RUNNING, 'poll'), () => ({ error: { status: 503, body: { error: { code: 'Unreachable' } } } }));
  assert.deepEqual(down.final.task.transitions, []);
  assert.equal(down.final.task.set.bzbai.errors, 1);
  const third = drive(claim({ ...RUNNING, bzbai: { ...RUNNING.bzbai, errors: 2 } }, 'poll'), () => ({ error: { status: 0 } }));
  assert.deepEqual(third.final.task.transitions, ['NEEDS_HUMAN']);
  const noTerminal = drive({ ...claim(), settings: { ...SET, bzbai_terminal_id: '' } }, () => ({}));
  assert.match(noTerminal.final.task.set.needs_human_reason, /bzbai_terminal_id/);
});

test('a follow-on job gets the parent\'s latest result as an input file', () => {
  const parent = { id: 41, files: [{ id: 300, round: 1, name: 'Report.docx', role: 'output' }, { id: 301, round: 2, name: 'Report.docx', role: 'output' },
                                  { id: 302, round: 2, name: 'Report.md', role: 'source' }] };
  const c = claim({ brief: { request: 'Make a deck' } }, 'start', { parent });
  c.source.attachments = [];
  const { rounds } = drive(c, (call) => ({
    workspace: { dir: '/home/b1/sarah/42' }, file_b64: { name: 'Report.docx', content_type: 'x', content_base64: 'UEs=' },
    upload: { path: '/home/b1/sarah/42/Report.docx' }, start: { chat_id: 'C', message_id: 'M', task_id: 'T' } }[op(call)]));
  assert.deepEqual(rounds.map((r) => op(r[0])), ['workspace', 'file_b64', 'upload', 'start']);
  assert.deepEqual(rounds[1].map((x) => x.payload.file_id), [301]);
});

test('remind: one reminder email', () => {
  const { final } = drive(claim({ state: 'DELIVERED' }, 'remind'), () => ({}));
  assert.equal(final.task.set.reminded, true);
  assert.equal(final.outbox[0].purpose, 'task_reminder');
  assert.match(final.outbox[0].payload.body_text, /Reply SEND IT/);
});

test('pickMeeting: needs a hint; best word overlap, then the most recent; never a future or cancelled one', () => {
  const ev = (subject, dt, o = {}) => ({ subject, start: { dateTime: dt }, ...o });
  const events = [ev('Meridian kickoff', '2026-11-10T15:00:00'), ev('Meridian sourcing sync', '2026-11-20T15:00:00'),
                  ev('Meridian sourcing sync', '2026-11-30T15:00:00'), ev('Meridian sourcing sync', '2026-11-21T15:00:00', { isCancelled: true })];
  assert.equal(TK.pickMeeting(events, 'the Meridian sourcing meeting', NOW).start.dateTime, '2026-11-20T15:00:00');
  assert.equal(TK.pickMeeting(events, null, NOW), null);
  assert.equal(TK.pickMeeting(events, 'board meeting', NOW), null);
});

test('unwrap: HTTP fullResponse, errors, and pg rows', () => {
  assert.deepEqual(TK.unwrap('broker', { statusCode: 200, body: { a: 1 } }), { a: 1 });
  assert.deepEqual(TK.unwrap('broker', { statusCode: 409, body: { error: { code: 'X' } } }), { error: { status: 409, body: { error: { code: 'X' } } } });
  assert.deepEqual(TK.unwrap('graph', { error: { message: 'ECONNREFUSED' } }), { error: { status: 0, body: null } });
  assert.deepEqual(TK.unwrap('sql', { r: { id: 5 } }), { id: 5 });
});

test('a runaway run stops after a bounded number of steps', () => {
  let out = TK.step(TK.begin(claim(RUNNING, 'poll')), null);
  out.T.n = 100;
  out = TK.step(out.T, [{ i: 0, kind: 'broker', res: { done: false, steps: [] } }]);
  assert.ok(out.final);
});

test('fixes from the first live tests: no workspace paths in the note, focused research rules, review on content only', () => {
  assert.equal(TK.withoutPaths('Built the one-page Word memo "Sarah Test" at `/home/b1c04131/sarah/1/r1.docx` with exactly the two requested bullets.'),
    'Built the one-page Word memo "Sarah Test" with exactly the two requested bullets.');
  assert.equal(TK.withoutPaths('Saved to /home/a/sarah/2/r2.pptx, no warnings.'), 'Saved, no warnings.');
  const T = TK.begin(claim());
  const text = TK.startText({ ...T, data: { inputs: [] } });
  assert.match(text, /at most a few focused searches/);
  assert.match(text, /Do not look through my other chats, notes, channels or knowledge bases/);
  assert.match(TK.reviewPrompt(T, '# x').system, /Judge the content only[\s\S]*never mention them/);
});
