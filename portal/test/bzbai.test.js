'use strict';
// BZB AI: the client (src/bzbai.js) against a fake Open WebUI, the broker route
// that uses an employee's stored key, and the portal page where they save it.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { createBzbai } = require('../src/bzbai');
const { bzbaiCallFor, sarahPath } = require('../src/broker');
const { bzbaiAad } = require('../src/crypto');
const { parseBzbaiUrl } = require('../src/config');

const KEY = 'broker-key-0123456789-0123456789-abcdef';

// --- the client ---------------------------------------------------------------
function fakeOwui(routes) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    calls.push({ method: opts.method, path, auth: opts.headers.Authorization, body: opts.body });
    for (const [pattern, fn] of Object.entries(routes)) {
      const [m, re] = pattern.split(' ');
      if (m === opts.method && new RegExp(re).test(path)) {
        const r = typeof fn === 'function' ? fn({ path, body: opts.body }) : fn;
        const buf = Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body === undefined ? '' : JSON.stringify(r.body));
        return {
          ok: r.status >= 200 && r.status < 300, status: r.status,
          headers: { get: (h) => (h.toLowerCase() === 'content-type' ? r.type || 'application/json' : null) },
          text: async () => buf.toString('utf8'),
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length),
        };
      }
    }
    return { ok: false, status: 404, headers: { get: () => 'application/json' }, text: async () => '{"detail":"Not Found"}' };
  };
  return { calls, fetchImpl };
}
let n = 0;
const client = (routes) => {
  const F = fakeOwui(routes);
  n = 0;
  return { F, c: createBzbai({ baseUrl: 'http://open-webui:8080/', fetchImpl: F.fetchImpl, uuid: () => `id-${++n}`, now: () => 1795459828000 }) };
};

test('client start: creates a chat with a user + empty assistant message, then runs it as a background task', async () => {
  const { F, c } = client({
    'POST ^/api/v1/chats/new$': { status: 200, body: { id: 'CHAT1' } },
    'POST ^/api/chat/completions$': { status: 200, body: { status: true, task_ids: ['TASK1'], chat_id: 'CHAT1' } },
  });
  const r = await c.start('sk-k', { model: 'bzb-docs-and-decks', text: 'Make a memo', toolIds: ['sharepoint_search'], terminalId: 'TERM' });
  assert.deepEqual(r, { ok: true, chat_id: 'CHAT1', message_id: 'id-2', task_id: 'TASK1' });
  assert.equal(F.calls[0].auth, 'Bearer sk-k');
  const chat = JSON.parse(F.calls[0].body).chat;
  assert.equal(chat.history.currentId, 'id-2');
  assert.equal(chat.history.messages['id-1'].content, 'Make a memo');
  assert.equal(chat.history.messages['id-2'].role, 'assistant');
  const comp = JSON.parse(F.calls[1].body);
  assert.equal(comp.chat_id, 'CHAT1');
  assert.equal(comp.id, 'id-2');
  assert.equal(comp.stream, true);
  assert.deepEqual(comp.tool_ids, ['sharepoint_search']);
  assert.equal(comp.terminal_id, 'TERM');
  assert.equal(comp.background_tasks.title_generation, false);
  assert.deepEqual(comp.messages, [{ role: 'user', content: 'Make a memo' }]);
});

test('client continue: appends to the same chat and sends the whole conversation', async () => {
  const chat = { history: { currentId: 'a1', messages: {
    u1: { id: 'u1', parentId: null, childrenIds: ['a1'], role: 'user', content: 'Make a memo' },
    a1: { id: 'a1', parentId: 'u1', childrenIds: [], role: 'assistant', content: 'Built memo.docx' } } } };
  let saved = null;
  const { F, c } = client({
    'GET ^/api/v1/chats/CHAT1$': { status: 200, body: { id: 'CHAT1', chat } },
    'POST ^/api/v1/chats/CHAT1$': ({ body }) => { saved = JSON.parse(body).chat; return { status: 200, body: { id: 'CHAT1' } }; },
    'POST ^/api/chat/completions$': { status: 200, body: { task_ids: ['TASK2'] } },
  });
  const r = await c.continue('sk-k', { chatId: 'CHAT1', model: 'm', text: 'Move action items up', terminalId: 'TERM' });
  assert.equal(r.message_id, 'id-2');
  assert.equal(r.task_id, 'TASK2');
  assert.equal(saved.history.currentId, 'id-2');
  assert.deepEqual(saved.history.messages.a1.childrenIds, ['id-1']);
  assert.deepEqual(JSON.parse(F.calls[2].body).messages.map((m) => m.content), ['Make a memo', 'Built memo.docx', 'Move action items up']);
});

test('client status: done, answer, and each tool call with its result', async () => {
  const { c } = client({
    'GET ^/api/v1/chats/CHAT1$': { status: 200, body: { chat: { history: { messages: { M1: {
      done: true, content: 'Here it is',
      output: [
        { type: 'function_call', call_id: 'c1', name: 'run_command', arguments: '{"cmd":"bzbdoc"}', status: 'completed' },
        { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'WROTE r1.docx (1 page)' }] },
        { type: 'reasoning', content: [] },
      ] } } } } } },
  });
  const r = await c.status('k', { chatId: 'CHAT1', messageId: 'M1' });
  assert.equal(r.done, true);
  assert.equal(r.content, 'Here it is');
  assert.deepEqual(r.steps, [{ name: 'run_command', arguments: '{"cmd":"bzbdoc"}', status: 'completed', result: 'WROTE r1.docx (1 page)' }]);
  assert.equal((await c.status('k', { chatId: 'CHAT1', messageId: 'nope' })).code, 'NotFound');
});

test('client: a refused key, an unreachable server, an HTML fallback page, and no base URL', async () => {
  const { c } = client({
    'GET ^/api/models$': { status: 401, body: { detail: 'Invalid token' } },
    'GET ^/api/v1/terminals/T/files/view': { status: 200, body: Buffer.from('<!doctype html>'), type: 'text/html; charset=utf-8' },
  });
  const refused = await c.check('bad');
  assert.equal(refused.code, 'KeyRejected');
  assert.equal(refused.status, 401);
  assert.equal((await c.file('k', { terminalId: 'T', path: '/home/x/sarah/1/r1.docx' })).code, 'NotFound');
  const down = createBzbai({ baseUrl: 'http://x', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal((await down.check('k')).code, 'Unreachable');
  assert.equal((await createBzbai({ baseUrl: '' }).check('k')).code, 'NotConfigured');
});

test('client file: terminal path or /cache/files, bytes back', async () => {
  const { F, c } = client({
    'GET ^/api/v1/terminals/T/files/view\\?path=%2Fhome%2Fx%2Fsarah%2F1%2Fr1.docx$': { status: 200, body: Buffer.from('PKdocx'), type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    'GET ^/cache/files/items_ab12cd.xlsx$': { status: 200, body: Buffer.from('PKxlsx'), type: 'application/octet-stream' },
  });
  const d = await c.file('k', { terminalId: 'T', path: '/home/x/sarah/1/r1.docx' });
  assert.equal(d.bytes.toString(), 'PKdocx');
  assert.match(d.content_type, /wordprocessingml/);
  assert.equal((await c.file('k', { cachePath: '/cache/files/items_ab12cd.xlsx' })).bytes.toString(), 'PKxlsx');
  assert.ok(F.calls.every((x) => x.auth === 'Bearer k'));
});

// --- request validation --------------------------------------------------------
test('broker validation: ops, ids, and file paths confined to ~/sarah', () => {
  const base = { employee_upn: 'brad@bluzonebio.com' };
  assert.equal(bzbaiCallFor({ ...base, op: 'start', model: 'bzb-docs-and-decks', text: 'x' }).op, 'start');
  assert.match(bzbaiCallFor({ ...base, op: 'start', model: 'm' }).error, /text/);
  assert.match(bzbaiCallFor({ ...base, op: 'start', model: 'm; rm -rf', text: 'x' }).error, /model/);
  assert.match(bzbaiCallFor({ ...base, op: 'start', model: 'm', text: 'x', tool_ids: ['ok', 'bad tool'] }).error, /tool_ids/);
  assert.match(bzbaiCallFor({ ...base, op: 'nope' }).error, /op must be/);
  assert.match(bzbaiCallFor({ op: 'check' }).error, /employee_upn/);
  assert.match(bzbaiCallFor({ ...base, op: 'workspace', task_id: 3 }).error, /terminal_id/);
  assert.match(bzbaiCallFor({ ...base, op: 'workspace', terminal_id: 'T', task_id: '3' }).error, /positive integer/);
  assert.ok(sarahPath('/home/b1c04131/sarah/7/r1.docx'));
  for (const bad of ['/home/b1c04131/.ssh/id_rsa', '/home/b1c04131/sarah/../.bashrc', '/etc/passwd', 'sarah/7/x', '/home/a/sarahx/1']) {
    assert.ok(!sarahPath(bad), bad);
    assert.match(bzbaiCallFor({ ...base, op: 'file', terminal_id: 'T', path: bad }).error, /~\/sarah/);
  }
  assert.match(bzbaiCallFor({ ...base, op: 'upload', terminal_id: 'T', dir: '/home/a/sarah/1', name: '../x', content_base64: 'QQ==' }).error, /name/);
  assert.equal(bzbaiCallFor({ ...base, op: 'file', cache_path: '/cache/files/a_b1.xlsx' }).op, 'file');
  assert.match(bzbaiCallFor({ ...base, op: 'file', cache_path: '/cache/files/../../etc/passwd' }).error, /cache_path/);
});

test('BZBAI_BASE_URL: optional http(s) origin', () => {
  assert.equal(parseBzbaiUrl(undefined), null);
  assert.equal(parseBzbaiUrl('http://open-webui:8080/'), 'http://open-webui:8080');
  assert.throws(() => parseBzbaiUrl('ftp://x'), /http/);
  assert.throws(() => parseBzbaiUrl('http://u:p@x'), /http/);
});

// --- the broker route ------------------------------------------------------------
let P;
test.afterEach(async () => { if (P) { await P.app.close(); P = null; } });

async function startWithKey(bzbai = H.fakeBzbai(), { key = 'sk-good-key-1234' } = {}) {
  P = await H.startPortal({ bzbai, db: H.fakeDb({ employees: [H.employeeRow(), H.employeeRow({ id: 3, upn: 'gone@bluzonebio.com', enrolled: false, aad_object_id: 'z' })] }) });
  if (key) await P.db.bzbaiKeyPut(2, { ...P.keyRing.encrypt(key, bzbaiAad(2)), hint: key.slice(-4) });
  P.db._s.calls.length = 0;
  return P;
}
const ai = (body, headers = { 'X-Sarah-Broker-Key': KEY }) =>
  H.request(P.brokerPort, { method: 'POST', path: '/internal/v1/bzbai', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    .then((r) => ({ ...r, json: r.body ? JSON.parse(r.body) : null }));
const BRAD = 'brad@bluzonebio.com';

test('bzbai route: broker key required; the employee\'s own key is decrypted and used; it never comes back', async () => {
  await startWithKey();
  assert.equal((await ai({ employee_upn: BRAD, op: 'check' }, {})).status, 401);
  assert.equal(P.bzbai.calls.length, 0);
  const r = await ai({ employee_upn: BRAD, op: 'start', model: 'bzb-docs-and-decks', text: 'Make a memo', terminal_id: 'TERM' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { chat_id: 'CH1', message_id: 'M1', task_id: 'T1' });
  assert.equal(P.bzbai.calls[0].key, 'sk-good-key-1234');
  assert.equal(P.bzbai.calls[0].args.terminalId, 'TERM');
  assert.ok(!r.body.includes('sk-good'));
  assert.ok(!JSON.stringify(P.logger.lines).includes('sk-good'), 'the key is never logged');
  assert.deepEqual(P.db._s.calls.find((c) => c[0] === 'bzbaiKeyStatus'), ['bzbaiKeyStatus', 2, null]);
});

test('bzbai route: no key saved → 422; unknown or offboarded employee → 422; bad request → 400', async () => {
  await startWithKey(H.fakeBzbai(), { key: null });
  assert.equal((await ai({ employee_upn: BRAD, op: 'check' })).json.error.code, 'NoBzbaiKey');
  assert.equal((await ai({ employee_upn: 'gone@bluzonebio.com', op: 'check' })).json.error.code, 'EmployeeUnknown');
  assert.equal((await ai({ employee_upn: 'who@else.com', op: 'check' })).status, 422);
  assert.equal((await ai({ employee_upn: BRAD, op: 'file', terminal_id: 'T', path: '/etc/passwd' })).status, 400);
  assert.equal(P.bzbai.calls.length, 0);
});

test('bzbai route: BZB AI refusing the key → 409, and the portal shows it needs a new one', async () => {
  await startWithKey(H.fakeBzbai({ status: { ok: false, status: 401, code: 'KeyRejected', message: 'invalid' } }));
  const r = await ai({ employee_upn: BRAD, op: 'status', chat_id: 'CH1', message_id: 'M1' });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'BzbaiKeyRejected');
  assert.match((await P.db.bzbaiKeyInfo(2)).last_error, /401/);
});

test('bzbai route: BZB AI down → 503 (retry later); other upstream errors → 502 with its status', async () => {
  await startWithKey(H.fakeBzbai({ check: { ok: false, status: 0, code: 'Unreachable', message: 'timeout' },
                                   stop: { ok: false, status: 500, code: 'BzbaiError', message: 'boom' } }));
  assert.equal((await ai({ employee_upn: BRAD, op: 'check' })).status, 503);
  const s = await ai({ employee_upn: BRAD, op: 'stop', task_id: 'T1' });
  assert.equal(s.status, 502);
  assert.equal(s.json.error.upstream_status, 500);
});

test('bzbai route: workspace makes ~/sarah/<task>; file comes back as base64; upload passes bytes through', async () => {
  await startWithKey();
  const w = await ai({ employee_upn: BRAD, op: 'workspace', terminal_id: 'T', task_id: 7 });
  assert.deepEqual(w.json, { home: '/home/b1c04131', dir: '/home/b1c04131/sarah/7' });
  assert.deepEqual(P.bzbai.calls.filter((c) => c.op === 'mkdir').map((c) => c.args.path), ['/home/b1c04131/sarah', '/home/b1c04131/sarah/7']);
  const f = await ai({ employee_upn: BRAD, op: 'file', terminal_id: 'T', path: '/home/b1c04131/sarah/7/r1.docx' });
  assert.equal(Buffer.from(f.json.content_base64, 'base64').toString(), 'PK\u0003\u0004');
  assert.equal(f.json.size, 4);
  const u = await ai({ employee_upn: BRAD, op: 'upload', terminal_id: 'T', dir: '/home/b1c04131/sarah/7', name: 'notes.docx',
                       content_base64: Buffer.from('DATA').toString('base64'), content_type: 'application/msword' });
  assert.equal(u.status, 200);
  const up = P.bzbai.calls.find((c) => c.op === 'upload');
  assert.equal(up.args.bytes.toString(), 'DATA');
  assert.equal(up.args.name, 'notes.docx');
});

test('bzbai route: large uploads are accepted (attachments), but not unlimited', async () => {
  await startWithKey();
  const big = Buffer.alloc(5 * 1024 * 1024, 1).toString('base64');
  const ok = await ai({ employee_upn: BRAD, op: 'upload', terminal_id: 'T', dir: '/home/b1c04131/sarah/7', name: 'big.pdf', content_base64: big });
  assert.equal(ok.status, 200);
  // the calendar route keeps its small limit (the broker answers 413 and drops the connection)
  const cal = await H.request(P.brokerPort, { method: 'POST', path: '/internal/v1/calendar',
    headers: { 'Content-Type': 'application/json', 'X-Sarah-Broker-Key': KEY }, body: JSON.stringify({ x: big.slice(0, 400000) }) })
    .catch((e) => ({ status: e.code }));
  assert.ok([413, 'ECONNRESET', 'EPIPE'].includes(cal.status), String(cal.status));
});

test('bzbai route: not configured → 503', async () => {
  P = await H.startPortal({ bzbai: null });
  assert.equal((await ai({ employee_upn: BRAD, op: 'check' })).json.error.code, 'NotConfigured');
});

// --- the portal page ---------------------------------------------------------------
async function signedIn(bzbai = H.fakeBzbai()) {
  P = await H.startPortal({ bzbai });
  const { cookie } = await H.signIn(P);
  const csrf = await H.csrfFor(P, cookie);
  return { cookie, csrf };
}
const loc = (r) => { const u = new URL(r.headers.location, 'https://x'); return u.pathname + u.search; };
const post = (cookie, fields) => H.request(P.publicPort, { method: 'POST', path: '/bzb-ai', ...H.form(fields, { Cookie: cookie }) });

test('BZB AI page: save checks the key with BZB AI, stores it encrypted, shows only the last 4', async () => {
  const { cookie, csrf } = await signedIn();
  const home = await H.request(P.publicPort, { path: '/', headers: { Cookie: cookie } });
  assert.match(home.body, /Add your BZB AI key/);
  const r = await post(cookie, { csrf, action: 'save', api_key: '  sk-good-key-1234 ' });
  assert.equal(r.status, 302);
  assert.equal(loc(r), '/bzb-ai?m=bzbai_saved');
  const stored = P.db._s.bzbaiKeys.get(2);
  assert.ok(!JSON.stringify(stored).includes('sk-good-key'), 'never stored in clear');
  assert.equal(P.keyRing.decrypt(stored, bzbaiAad(2)), 'sk-good-key-1234');
  assert.equal(stored.hint, '1234');
  const page = await H.request(P.publicPort, { path: '/bzb-ai?m=bzbai_saved', headers: { Cookie: cookie } });
  assert.match(page.body, /ends …1234/);
  assert.ok(!page.body.includes('sk-good-key'));
  assert.ok(!JSON.stringify(P.logger.lines).includes('sk-good-key'));
  assert.match((await H.request(P.publicPort, { path: '/', headers: { Cookie: cookie } })).body, /Connected\. Email Sarah requests/);
});

test('BZB AI page: a key BZB AI refuses is not saved, and is not echoed back', async () => {
  const { cookie, csrf } = await signedIn();
  const r = await post(cookie, { csrf, action: 'save', api_key: 'sk-wrong-key-5678' });
  assert.equal(r.status, 400);
  assert.match(r.body, /didn&#39;t accept that key/);
  assert.ok(!r.body.includes('sk-wrong-key'));
  assert.equal(P.db._s.bzbaiKeys.size, 0);
  assert.equal((await post(cookie, { csrf, action: 'save', api_key: 'has space' })).status, 400);
});

test('BZB AI page: CSRF required; unreachable BZB AI → nothing saved', async () => {
  const { cookie, csrf } = await signedIn(H.fakeBzbai({ check: { ok: false, status: 0, code: 'Unreachable' } }));
  assert.equal((await post(cookie, { csrf: 'nope', action: 'save', api_key: 'sk-good-key-1234' })).status, 403);
  const r = await post(cookie, { csrf, action: 'save', api_key: 'sk-good-key-1234' });
  assert.equal(r.status, 503);
  assert.match(r.body, /Couldn&#39;t reach BZB AI/);
  assert.equal(P.db._s.bzbaiKeys.size, 0);
});

test('BZB AI page: test and remove', async () => {
  const { cookie, csrf } = await signedIn();
  await post(cookie, { csrf, action: 'save', api_key: 'sk-good-key-1234' });
  assert.equal(loc(await post(cookie, { csrf, action: 'test' })), '/bzb-ai?m=bzbai_ok');
  // the stored key stops working
  P.bzbai.check = async () => ({ ok: false, status: 401, code: 'KeyRejected' });
  assert.equal(loc(await post(cookie, { csrf, action: 'test' })), '/bzb-ai?m=bzbai_bad');
  assert.match((await H.request(P.publicPort, { path: '/', headers: { Cookie: cookie } })).body, /stopped accepting your key/);
  assert.equal(loc(await post(cookie, { csrf, action: 'remove' })), '/bzb-ai?m=bzbai_removed');
  assert.equal(P.db._s.bzbaiKeys.size, 0);
});

test('BZB AI page: not configured → says so, save refused', async () => {
  const { cookie, csrf } = await signedIn(null);
  const page = await H.request(P.publicPort, { path: '/bzb-ai', headers: { Cookie: cookie } });
  assert.match(page.body, /isn't connected to Sarah yet/);
  assert.equal((await post(cookie, { csrf, action: 'save', api_key: 'sk-good-key-1234' })).status, 503);
});
