'use strict';
// The token broker: the INTERNAL listener (compose network only, never
// published, never routed by the public server). n8n names an employee and one
// of three calendar operations; the broker calls Graph on /me with that
// employee's token and returns Graph's status and body unchanged. Tokens never
// leave this process.
//
//   POST /internal/v1/calendar   (header X-Sarah-Broker-Key)
//     {"employee_upn","op":"calendar_view","start","end"}
//     {"employee_upn","op":"create_event","event":{…}}
//     {"employee_upn","op":"delete_event","event_id"}
//     {"employee_upn","op":"update_event","event_id","event":{start,end}}  (reschedule)
//   POST /internal/v1/bzbai      (same header) BZB AI with the employee's own
//     API key (portal_bzbai_keys; src/bzbai.js). Ops: check, start, continue,
//     status, stop, workspace, upload, list, file. File paths must stay in the
//     employee's ~/sarah/ folder; the key never leaves this process.
//   GET  /internal/v1/health
//
//   Graph's status + body       the call went through (on a Graph 401 the
//                               broker refreshes once and retries first)
//   401 BrokerAuth              missing or wrong key
//   400 BadRequest              malformed request
//   422 EmployeeNotDelegated    unknown employee, or not on delegated calendars
//   409 NeedsReconnect          refresh failed for good (flagged, one email queued)
//   503 TokenServiceUnavailable Entra/network/app problem; retry later
const { safeEqual, bzbaiAad } = require('./crypto');

// attendees: assistant tasks match "everyone who was at the meeting" (src/tasks.js).
const SELECT = 'subject,start,end,showAs,isAllDay,isCancelled,categories,responseStatus,attendees,organizer';
const MAX_BODY = 256 * 1024;
const MAX_BZBAI_BODY = 40 * 1024 * 1024;   // uploads carry base64 attachments
const MAX_RANGE_MS = 400 * 86400e3;

function sendJson(res, status, body) {
  const text = body === undefined || body === null ? '' : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
                          'X-Content-Type-Options': 'nosniff', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}
const err = (res, status, code, message) => sendJson(res, status, { error: { code, message } });

function readJson(req, max = MAX_BODY) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { resolve({ tooLarge: true }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve({ value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (_) { resolve({ bad: true }); }
    });
    req.on('error', () => resolve({ bad: true }));
  });
}

// Request body → Graph call on /me. Returns { method, path, body, headers } or { error }.
function graphCallFor(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'body must be a JSON object' };
  if (typeof b.employee_upn !== 'string' || !b.employee_upn.includes('@')) return { error: 'employee_upn is required' };
  switch (b.op) {
    case 'calendar_view': {
      const s = Date.parse(b.start);
      const e = Date.parse(b.end);
      if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s || e - s > MAX_RANGE_MS) return { error: 'start/end must be ISO times, end after start, at most 400 days apart' };
      const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const qs = [`startDateTime=${encodeURIComponent(iso(s))}`, `endDateTime=${encodeURIComponent(iso(e))}`,
                  `$select=${encodeURIComponent(SELECT)}`, '$top=500'].join('&');
      return { method: 'GET', path: `/me/calendarView?${qs}`, headers: { Prefer: 'outlook.timezone="UTC"' } };
    }
    case 'create_event':
      if (!b.event || typeof b.event !== 'object' || Array.isArray(b.event)) return { error: 'event must be an object' };
      return { method: 'POST', path: '/me/events', body: b.event };
    case 'delete_event':
      if (typeof b.event_id !== 'string' || !b.event_id || b.event_id.length > 512) return { error: 'event_id is required' };
      return { method: 'DELETE', path: `/me/events/${encodeURIComponent(b.event_id)}` };
    case 'update_event': {
      // Rescheduling only: move an existing event. Nothing but start/end may change.
      if (typeof b.event_id !== 'string' || !b.event_id || b.event_id.length > 512) return { error: 'event_id is required' };
      const ev = b.event;
      if (!ev || typeof ev !== 'object' || !ev.start || !ev.end || Object.keys(ev).some((k) => !['start', 'end'].includes(k))) {
        return { error: 'update_event may only change start and end' };
      }
      return { method: 'PATCH', path: `/me/events/${encodeURIComponent(b.event_id)}`, body: { start: ev.start, end: ev.end } };
    }
    default:
      return { error: 'op must be calendar_view, create_event, delete_event or update_event' };
  }
}

// --- BZB AI ------------------------------------------------------------------
const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,128}$/;
const TOOL = /^[A-Za-z0-9_-]{1,64}$/;
const FILE_NAME = /^[^/\\\0]{1,200}$/;
const CACHE_PATH = /^\/cache\/files\/[A-Za-z0-9._-]{1,200}$/;

// Terminal paths: absolute, no "..", inside a "sarah" folder under /home.
function sarahPath(p) {
  return typeof p === 'string' && p.length <= 400 && /^\/home\/[^/]+\/sarah(\/|$)/.test(p)
    && !p.split('/').includes('..') && !p.includes('\0');
}

// Request body → { op, args } or { error }.
function bzbaiCallFor(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'body must be a JSON object' };
  if (typeof b.employee_upn !== 'string' || !b.employee_upn.includes('@')) return { error: 'employee_upn is required' };
  const tools = b.tool_ids === undefined ? [] : b.tool_ids;
  if (!Array.isArray(tools) || tools.length > 20 || !tools.every((t) => typeof t === 'string' && TOOL.test(t))) return { error: 'tool_ids must be a list of tool ids' };
  if (b.terminal_id != null && !(typeof b.terminal_id === 'string' && ID.test(b.terminal_id))) return { error: 'terminal_id is invalid' };
  const terminalId = b.terminal_id || null;
  const needTerminal = () => (terminalId ? null : { error: 'terminal_id is required' });
  switch (b.op) {
    case 'check':
      return { op: 'check', args: {} };
    case 'start':
      if (!(typeof b.model === 'string' && MODEL.test(b.model))) return { error: 'model is required' };
      if (!str(b.text, 100000)) return { error: 'text is required (at most 100k characters)' };
      return { op: 'start', args: { model: b.model, text: b.text, title: str(b.title, 200) ? b.title : 'Sarah', toolIds: tools, terminalId } };
    case 'continue':
      if (!(typeof b.chat_id === 'string' && ID.test(b.chat_id))) return { error: 'chat_id is required' };
      if (!(typeof b.model === 'string' && MODEL.test(b.model))) return { error: 'model is required' };
      if (!str(b.text, 100000)) return { error: 'text is required (at most 100k characters)' };
      return { op: 'continue', args: { chatId: b.chat_id, model: b.model, text: b.text, toolIds: tools, terminalId } };
    case 'status':
      if (!(typeof b.chat_id === 'string' && ID.test(b.chat_id)) || !(typeof b.message_id === 'string' && ID.test(b.message_id))) {
        return { error: 'chat_id and message_id are required' };
      }
      return { op: 'status', args: { chatId: b.chat_id, messageId: b.message_id } };
    case 'stop':
      if (!(typeof b.task_id === 'string' && ID.test(b.task_id))) return { error: 'task_id is required' };
      return { op: 'stop', args: { taskId: b.task_id } };
    case 'workspace':
      if (needTerminal()) return needTerminal();
      if (!Number.isInteger(b.task_id) || b.task_id < 1) return { error: 'task_id must be a positive integer' };
      return { op: 'workspace', args: { terminalId, task: b.task_id } };
    case 'upload':
      if (needTerminal()) return needTerminal();
      if (!sarahPath(b.dir)) return { error: 'dir must be inside ~/sarah' };
      if (!(typeof b.name === 'string' && FILE_NAME.test(b.name)) || b.name === '.' || b.name === '..') return { error: 'name is invalid' };
      if (!str(b.content_base64, MAX_BZBAI_BODY)) return { error: 'content_base64 is required' };
      return { op: 'upload', args: { terminalId, dir: b.dir, name: b.name, bytes: Buffer.from(b.content_base64, 'base64'),
                                     contentType: str(b.content_type, 200) ? b.content_type : 'application/octet-stream' } };
    case 'list':
      if (needTerminal()) return needTerminal();
      if (!sarahPath(b.dir)) return { error: 'dir must be inside ~/sarah' };
      return { op: 'list', args: { terminalId, dir: b.dir } };
    case 'file':
      if (b.cache_path !== undefined) {
        if (!(typeof b.cache_path === 'string' && CACHE_PATH.test(b.cache_path))) return { error: 'cache_path must be /cache/files/<name>' };
        return { op: 'file', args: { cachePath: b.cache_path } };
      }
      if (needTerminal()) return needTerminal();
      if (!sarahPath(b.path)) return { error: 'path must be inside ~/sarah' };
      return { op: 'file', args: { terminalId, path: b.path } };
    default:
      return { error: 'op must be check, start, continue, status, stop, workspace, upload, list or file' };
  }
}

const BZBAI_STATUS = { NotConfigured: 503, Unreachable: 503, NotFound: 404, BzbaiError: 502 };

function createBrokerApp({ config, db, tokens, graph, keyRing, bzbai, logger }) {
  async function bzbaiRoute(req, res) {
    const parsed = await readJson(req, MAX_BZBAI_BODY);
    if (parsed.tooLarge) return err(res, 413, 'BadRequest', 'body too large');
    if (parsed.bad) return err(res, 400, 'BadRequest', 'body must be JSON');
    const call = bzbaiCallFor(parsed.value);
    if (call.error) return err(res, 400, 'BadRequest', call.error);
    if (!bzbai) return err(res, 503, 'NotConfigured', 'BZB AI is not configured');
    const upn = parsed.value.employee_upn.trim().toLowerCase();
    const emp = await db.employeeByUpn(upn);
    if (!emp || !emp.enrolled) return err(res, 422, 'EmployeeUnknown', 'not an enrolled employee');
    const rec = await db.bzbaiKeyGet(emp.id);
    if (!rec) return err(res, 422, 'NoBzbaiKey', 'this employee has not saved a BZB AI key in the portal');
    let key;
    try { key = keyRing.decrypt(rec, bzbaiAad(emp.id)); } catch (_) {
      logger.error('bzbai_key_undecryptable', { employee_id: emp.id });
      return err(res, 409, 'BzbaiKeyRejected', 'the stored BZB AI key could not be read; the employee must save it again');
    }

    let r;
    if (call.op === 'workspace') {
      const hm = await bzbai.home(key, { terminalId: call.args.terminalId });
      if (hm.ok) {
        const dir = `${hm.home.replace(/\/+$/, '')}/sarah/${call.args.task}`;
        const a = await bzbai.mkdir(key, { terminalId: call.args.terminalId, path: `${hm.home.replace(/\/+$/, '')}/sarah` });
        const b = a.ok ? await bzbai.mkdir(key, { terminalId: call.args.terminalId, path: dir }) : a;
        r = b.ok ? { ok: true, home: hm.home, dir } : b;
      } else {
        r = hm;
      }
    } else {
      r = await bzbai[call.op](key, call.args);
    }

    logger.info('broker_bzbai', { employee_id: emp.id, op: call.op, ok: !!r.ok, status: r.ok ? 200 : r.status });
    if (!r.ok) {
      if (r.code === 'KeyRejected') {
        await db.bzbaiKeyStatus(emp.id, `BZB AI refused the key (HTTP ${r.status})`);
        return err(res, 409, 'BzbaiKeyRejected', 'BZB AI refused this employee\'s key; they must save a new one in the portal');
      }
      return sendJson(res, BZBAI_STATUS[r.code] || 502, { error: { code: r.code, message: r.message, upstream_status: r.status } });
    }
    if (call.op === 'start' || call.op === 'check') await db.bzbaiKeyStatus(emp.id, null);
    const { ok, bytes, ...rest } = r;
    if (call.op === 'file') {
      return sendJson(res, 200, { content_base64: bytes.toString('base64'), content_type: r.content_type, size: bytes.length });
    }
    return sendJson(res, 200, rest);
  }

  async function calendar(req, res) {
    const parsed = await readJson(req);
    if (parsed.tooLarge) return err(res, 413, 'BadRequest', 'body too large');
    if (parsed.bad) return err(res, 400, 'BadRequest', 'body must be JSON');
    const call = graphCallFor(parsed.value);
    if (call.error) return err(res, 400, 'BadRequest', call.error);
    const upn = parsed.value.employee_upn.trim().toLowerCase();

    const emp = await db.employeeByUpn(upn);
    if (!emp || !emp.enrolled || emp.calendar_auth !== 'delegated') {
      return err(res, 422, 'EmployeeNotDelegated', 'this employee is not on delegated calendar access');
    }
    if (!emp.connected) return err(res, 409, 'NeedsReconnect', 'the employee has not connected their calendar yet');

    let t = await tokens.getAccessToken(emp.id);
    if (!t.ok) return tokenError(res, t);
    let r = await graph.call(call.method, call.path, t.token, { body: call.body, headers: call.headers });
    if (r.status === 401) {
      // Revoked mid-life (or consent withdrawn): refresh once, then decide.
      t = await tokens.getAccessToken(emp.id, { forceRefresh: true });
      if (!t.ok) return tokenError(res, t);
      r = await graph.call(call.method, call.path, t.token, { body: call.body, headers: call.headers });
    }
    if (r.status === 0) return err(res, 503, 'GraphUnreachable', 'could not reach Microsoft Graph');
    logger.info('broker_call', { employee_id: emp.id, op: parsed.value.op, status: r.status });
    if (r.status === 204 || r.body === null) { res.writeHead(r.status, { 'Cache-Control': 'no-store' }); return res.end(); }
    return sendJson(res, r.status, r.body);
  }

  function tokenError(res, t) {
    if (t.kind === 'reconnect') return err(res, 409, 'NeedsReconnect', 'the employee must reconnect their calendar');
    return err(res, 503, 'TokenServiceUnavailable', 'could not get a token right now; retry later');
  }

  return async function brokerHandler(req, res) {
    try {
      const path = (req.url || '').split('?')[0];
      if (req.method === 'GET' && path === '/internal/v1/health') return sendJson(res, 200, { ok: true });
      if (path !== '/internal/v1/calendar' && path !== '/internal/v1/bzbai') return err(res, 404, 'NotFound', 'not found');
      if (!safeEqual(String(req.headers['x-sarah-broker-key'] || ''), config.brokerKey)) {
        return err(res, 401, 'BrokerAuth', 'missing or wrong broker key');
      }
      if (req.method !== 'POST') return err(res, 405, 'BadRequest', 'POST only');
      if (path === '/internal/v1/bzbai') return await bzbaiRoute(req, res);
      return await calendar(req, res);
    } catch (e) {
      logger.error('broker_error', { message: e && e.message });
      if (!res.headersSent) return err(res, 500, 'BrokerError', 'internal error');
      return res.end();
    }
  };
}

module.exports = { createBrokerApp, graphCallFor, bzbaiCallFor, sarahPath };
