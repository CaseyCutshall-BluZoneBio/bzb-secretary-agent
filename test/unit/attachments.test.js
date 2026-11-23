'use strict';
// Files on outgoing email (assistant tasks): the executor puts them in the
// draft-creation request; oversized or missing files fail loudly, never send
// an email without the file it promises.
const test = require('node:test');
const assert = require('node:assert/strict');
const X = require('../../src/executor');
const TK = require('../../src/tasks');
const D = require('../../src/decide');
const { ctx, message, llm, VIC, SETTINGS } = require('./fixtures');

const cfg = { graph_base_url: 'https://graph.test/v1.0', sarah_upn: 'sarah.johnson@bluzonebio.com' };
const DOCX = { name: 'Report.docx', content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 130000, content_base64: 'UEsDBA==' };
const item = (over = {}) => ({
  id: 9, kind: 'new_mail', purpose: 'task_delivery', step: 'full', draft_graph_id: null, config: cfg,
  payload: { to: [{ address: 'vic@bluzonebio.com', name: 'Vic' }], cc: [], bcc: [], subject: 'Report [A-4]', body_html: '<p>hi</p>',
             attachments: [{ task_file_id: 1 }] },
  attachments: [DOCX], ...over,
});

test('new mail with a file: attached in the same request that creates the draft, then sent', () => {
  const r = X.firstRequest(item());
  assert.equal(r.url, 'https://graph.test/v1.0/users/sarah.johnson%40bluzonebio.com/messages');
  assert.deepEqual(r.body.attachments, [{ '@odata.type': '#microsoft.graph.fileAttachment', name: 'Report.docx',
    contentType: DOCX.content_type, contentBytes: 'UEsDBA==' }]);
  const a = X.afterFirst(item(), { statusCode: 201, body: { id: 'D1', conversationId: 'C1' } });
  assert.match(a.next.url, /messages\/D1\/send$/);
});

test('a retry or an approved shadow draft sends the existing draft: files are never attached twice', () => {
  const again = X.firstRequest(item({ draft_graph_id: 'D1' }));
  assert.match(again.url, /messages\/D1\/send$/);
  assert.equal(again.body, null);
  assert.match(X.firstRequest(item({ step: 'send_draft', draft_graph_id: 'D1' })).url, /D1\/send$/);
});

test('shadow mode: the draft (with its file) waits for review', () => {
  const it = item({ step: 'draft_only' });
  assert.ok(X.firstRequest(it).body.attachments);
  assert.equal(X.afterFirst(it, { statusCode: 201, body: { id: 'D2', conversationId: 'C2' } }).report.outcome, 'awaiting_approval');
});

test('too large, or a file gone missing: failed without calling Graph (no email without its file)', () => {
  const big = item({ attachments: [{ ...DOCX, size: 3 * 1024 * 1024 }] });
  assert.ok(X.firstRequest(big).invalid);
  const rep = X.afterFirst(big, null).report;
  assert.equal(rep.outcome, 'failed');
  assert.match(rep.error, /too large to email: 3\.0 MB/);
  const missing = item({ attachments: [] });
  assert.match(X.afterFirst(missing, null).report.error, /attachment missing/);
  // mail without attachments is unaffected
  assert.equal(X.firstRequest(item({ payload: { ...item().payload, attachments: undefined }, attachments: undefined })).body.attachments, undefined);
});

// --- the task side knows the limit too ------------------------------------------
const TYPES = { document: { label: 'Word document', model: 'm', tools: [], terminal: true, output: 'file', ext: ['docx'], source_ext: [], instruction: '{dir}/r{round}.docx' } };
const SET = { ...SETTINGS, assistant_enabled: true, assistant_task_types: TYPES, bzbai_terminal_id: 'T', portal_internal_url: 'http://p:3001', assistant_self_review: false };

test('delivery: a result too big to email is not attached; the email says where it is', () => {
  const bigB64 = 'A'.repeat(4 * 1024 * 1024);
  const claim = { why: 'poll', now: '2026-11-23T15:05:00Z', settings: SET, employee: { ...VIC, bzbai_ready: true },
    task: { id: 4, type: 'document', state: 'WORKING', title: 'Big deck', round: 1, plan_version: 1, brief: {}, recipients: [], files: [],
            bzbai: { chat_id: 'C', message_id: 'M', dir: '/home/a/sarah/4', started_at: '2026-11-23T15:00:00Z' } } };
  let o = TK.step(TK.begin(claim), null);
  while (o.calls) {
    o = TK.step(o.T, o.calls.map((c, i) => ({ i, kind: c.kind, res: c.kind === 'sql' ? { id: 77 }
      : ({ status: { done: true, content: 'Built.', steps: [] }, list: { entries: [{ name: 'r1.docx', type: 'file' }] }, file: { content_base64: bigB64, content_type: 'x' } })[c.body.op] })));
  }
  const mail = o.final.outbox[0];
  assert.equal(mail.payload.attachments, undefined);
  assert.match(mail.payload.body_text, /3\.0 MB, too big to email[\s\S]*"Sarah · Big deck"/);
});

test('"send it" with a result too big to email → handed back, nothing queued to the recipients', () => {
  const t = { id: 4, employee_id: 1, type: 'document', state: 'DELIVERED', title: 'Big deck', round: 1, plan_version: 1,
              brief: { send_after_approval: true }, recipients: [{ address: 'dana@acme-bio.com', name: 'Dana' }],
              files: [{ id: 77, round: 1, name: 'Big deck.docx', role: 'output', size: 5 * 1024 * 1024 }] };
  const msg = message({ to_addresses: ['sarah.johnson@bluzonebio.com'], cc_addresses: [], subject: 'RE: Big deck [A-4]', body_text: 'send it' });
  let S = D.start(ctx({ settings: SET, employees: [{ ...VIC, bzbai_ready: true }], message: msg, reply_target: msg, match_kind: 'task', task: t }));
  S = D.interpret(S, llm({ intent: 'send', instructions: null, add_recipients: [], remove_recipients: [], only_these_recipients: false, note: null }));
  S = D.act(S, null);
  S = D.finish(S, null);
  assert.ok(!S.plan.outbox.some((x) => x.purpose === 'task_send'));
  assert.match(S.plan.outbox[0].payload.body_text, /too big to email/);
});
