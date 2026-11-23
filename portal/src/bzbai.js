'use strict';
// BZB AI (Open WebUI) client, used by the broker with ONE employee's API key.
//
// Sarah drives BZB AI the way its own chat window does (verified on Open
// WebUI 0.13.3; docs/08-decisions.md D28): a plain /api/chat/completions call
// does not run tools, but a chat + background task does, on the server, with
// that employee's tools and Microsoft sign-in:
//   1. POST /api/v1/chats/new           history = the user message + an empty assistant message
//   2. POST /api/chat/completions       chat_id, id (assistant message), session_id, tool_ids,
//                                       terminal_id → {task_ids}
//   3. GET  /api/v1/chats/{id}          history.messages[id]: done, content, output[]
//   4. GET  /api/v1/terminals/{t}/files/view?path=…   the files it wrote
//   5. POST /api/tasks/stop/{task}
// A second turn ("continue") appends to the same chat, so the model keeps the
// context of the first.
//
// Every method returns { ok: true, … } or { ok: false, status, code, message }
// and never throws. The key never appears in a result or a log line.
const crypto = require('crypto');

const BACKGROUND = { title_generation: false, tags_generation: false, follow_up_generation: false };
const MAX_STEP_OUTPUT = 4000;        // per tool result, in status answers

function createBzbai({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 45000, uuid = () => crypto.randomUUID(), now = () => Date.now() }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');

  async function req(key, method, path, { json, body, headers = {}, raw = false } = {}) {
    if (!base) return { ok: false, status: 503, code: 'NotConfigured', message: 'BZBAI_BASE_URL is not set' };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, Accept: raw ? '*/*' : 'application/json',
                   ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: json !== undefined ? JSON.stringify(json) : body,
        signal: ctrl.signal,
        redirect: 'error',
      });
      if (raw && res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        return { ok: true, status: res.status, bytes: buf, contentType: (res.headers.get('content-type') || '').split(';')[0] };
      }
      const text = await res.text();
      let parsed = null;
      if (text) { try { parsed = JSON.parse(text); } catch (_) { parsed = null; } }
      if (!res.ok) {
        const code = res.status === 401 || res.status === 403 ? 'KeyRejected' : 'BzbaiError';
        const detail = parsed && (parsed.detail || (parsed.error && parsed.error.message));
        return { ok: false, status: res.status, code, message: String(detail || `HTTP ${res.status}`).slice(0, 300) };
      }
      if (text && parsed === null) return { ok: false, status: 502, code: 'BzbaiError', message: 'BZB AI returned a non-JSON body' };
      return { ok: true, status: res.status, body: parsed };
    } catch (e) {
      return { ok: false, status: 0, code: 'Unreachable', message: e && e.name === 'AbortError' ? 'timeout' : 'network error' };
    } finally {
      clearTimeout(timer);
    }
  }

  const completion = (key, { model, chatId, messageId, messages, toolIds, terminalId }) => req(key, 'POST', '/api/chat/completions', {
    json: {
      model, stream: true, chat_id: chatId, id: messageId, session_id: `sarah-${messageId.slice(0, 8)}`,
      messages, background_tasks: BACKGROUND,
      ...(toolIds && toolIds.length ? { tool_ids: toolIds } : {}),
      ...(terminalId ? { terminal_id: terminalId } : {}),
    },
  });

  function taskIdOf(r) {
    return r.body && Array.isArray(r.body.task_ids) ? r.body.task_ids[0] || null : null;
  }

  // The active branch of a chat, oldest first.
  function chain(history) {
    const out = [];
    let cur = history && history.currentId;
    const seen = new Set();
    while (cur && history.messages[cur] && !seen.has(cur)) {
      seen.add(cur);
      out.unshift(history.messages[cur]);
      cur = history.messages[cur].parentId;
    }
    return out;
  }

  return {
    // Does the key work? (the portal's "Test" button and the save check)
    async check(key) {
      const r = await req(key, 'GET', '/api/models');
      return r.ok ? { ok: true } : r;
    },

    async start(key, { model, text, title = 'Sarah', toolIds = [], terminalId = null }) {
      const uid = uuid();
      const aid = uuid();
      const ts = Math.floor(now() / 1000);
      const um = { id: uid, parentId: null, childrenIds: [aid], role: 'user', content: text, timestamp: ts, models: [model] };
      const am = { id: aid, parentId: uid, childrenIds: [], role: 'assistant', content: '', model, modelName: model, timestamp: ts, done: false };
      const c = await req(key, 'POST', '/api/v1/chats/new', {
        json: { chat: { title, models: [model], messages: [um, am], history: { currentId: aid, messages: { [uid]: um, [aid]: am } } } },
      });
      if (!c.ok) return c;
      const chatId = c.body && c.body.id;
      if (!chatId) return { ok: false, status: 502, code: 'BzbaiError', message: 'no chat id returned' };
      const r = await completion(key, { model, chatId, messageId: aid, messages: [{ role: 'user', content: text }], toolIds, terminalId });
      if (!r.ok) return r;
      return { ok: true, chat_id: chatId, message_id: aid, task_id: taskIdOf(r) };
    },

    async continue(key, { chatId, model, text, toolIds = [], terminalId = null }) {
      const g = await req(key, 'GET', `/api/v1/chats/${encodeURIComponent(chatId)}`);
      if (!g.ok) return g;
      const chat = g.body && g.body.chat;
      if (!chat || !chat.history || !chat.history.messages) return { ok: false, status: 502, code: 'BzbaiError', message: 'chat has no history' };
      const h = chat.history;
      const before = chain(h);
      const last = h.currentId;
      const uid = uuid();
      const aid = uuid();
      const ts = Math.floor(now() / 1000);
      if (last && h.messages[last]) h.messages[last].childrenIds = [...(h.messages[last].childrenIds || []), uid];
      h.messages[uid] = { id: uid, parentId: last || null, childrenIds: [aid], role: 'user', content: text, timestamp: ts, models: [model] };
      h.messages[aid] = { id: aid, parentId: uid, childrenIds: [], role: 'assistant', content: '', model, modelName: model, timestamp: ts, done: false };
      h.currentId = aid;
      chat.messages = [...before, h.messages[uid], h.messages[aid]];
      const u = await req(key, 'POST', `/api/v1/chats/${encodeURIComponent(chatId)}`, { json: { chat } });
      if (!u.ok) return u;
      const messages = [...before.map((m) => ({ role: m.role, content: m.content || '' })), { role: 'user', content: text }];
      const r = await completion(key, { model, chatId, messageId: aid, messages, toolIds, terminalId });
      if (!r.ok) return r;
      return { ok: true, chat_id: chatId, message_id: aid, task_id: taskIdOf(r) };
    },

    // Where a run is: done?, the answer so far, and each tool call with its (trimmed) result.
    async status(key, { chatId, messageId }) {
      const g = await req(key, 'GET', `/api/v1/chats/${encodeURIComponent(chatId)}`);
      if (!g.ok) return g;
      const m = g.body && g.body.chat && g.body.chat.history && g.body.chat.history.messages
        ? g.body.chat.history.messages[messageId] : null;
      if (!m) return { ok: false, status: 404, code: 'NotFound', message: 'message not in chat' };
      const output = Array.isArray(m.output) ? m.output : [];
      const results = new Map();
      for (const o of output) {
        if (o && o.type === 'function_call_output') results.set(o.call_id, outputText(o.output));
      }
      const steps = output.filter((o) => o && o.type === 'function_call').map((o) => ({
        name: o.name, arguments: String(o.arguments || '').slice(0, 2000), status: o.status || null,
        result: results.has(o.call_id) ? results.get(o.call_id).slice(0, MAX_STEP_OUTPUT) : null,
      }));
      return { ok: true, done: !!m.done, content: m.content || '', error: m.error ? String(m.error.content || m.error).slice(0, 500) : null, steps };
    },

    async stop(key, { taskId }) {
      const r = await req(key, 'POST', `/api/tasks/stop/${encodeURIComponent(taskId)}`);
      return r.ok || r.status === 404 ? { ok: true } : r;
    },

    async home(key, { terminalId }) {
      const r = await req(key, 'GET', `/api/v1/terminals/${encodeURIComponent(terminalId)}/files/cwd`);
      if (!r.ok) return r;
      const home = r.body && (r.body.home || r.body.cwd);
      return home ? { ok: true, home } : { ok: false, status: 502, code: 'BzbaiError', message: 'terminal has no home directory' };
    },

    async mkdir(key, { terminalId, path }) {
      const r = await req(key, 'POST', `/api/v1/terminals/${encodeURIComponent(terminalId)}/files/mkdir`, { json: { path } });
      return r.ok ? { ok: true } : r;
    },

    async upload(key, { terminalId, dir, name, bytes, contentType = 'application/octet-stream' }) {
      const fd = new FormData();
      fd.append('file', new Blob([bytes], { type: contentType }), name);
      const r = await req(key, 'POST', `/api/v1/terminals/${encodeURIComponent(terminalId)}/files/upload?directory=${encodeURIComponent(dir)}`, { body: fd });
      return r.ok ? { ok: true, path: r.body && r.body.path, size: r.body && r.body.size } : r;
    },

    async list(key, { terminalId, dir }) {
      const r = await req(key, 'GET', `/api/v1/terminals/${encodeURIComponent(terminalId)}/files/list?directory=${encodeURIComponent(dir)}`);
      if (!r.ok) return r;
      const entries = (r.body && Array.isArray(r.body.entries) ? r.body.entries : [])
        .map((e) => ({ name: e.name, type: e.type, size: e.size, modified: e.modified }));
      return { ok: true, entries };
    },

    // A file from the terminal workspace, or from Open WebUI's /cache/files (the spreadsheet tool).
    async file(key, { terminalId, path, cachePath }) {
      const p = cachePath ? cachePath
        : `/api/v1/terminals/${encodeURIComponent(terminalId)}/files/view?path=${encodeURIComponent(path)}`;
      const r = await req(key, 'GET', p, { raw: true });
      if (!r.ok) return r;
      if (/text\/html/.test(r.contentType)) return { ok: false, status: 404, code: 'NotFound', message: 'no such file' };
      return { ok: true, bytes: r.bytes, content_type: r.contentType || 'application/octet-stream' };
    },
  };
}

function outputText(out) {
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) return out.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n');
  return out == null ? '' : JSON.stringify(out);
}

module.exports = { createBzbai };
