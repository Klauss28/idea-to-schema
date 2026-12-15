#!/usr/bin/env node
/**
 * Mock Telegram Bot API + mock OpenAI-compatible LLM, for the end-to-end test.
 * No dependencies. Listens on :8081.
 *
 * Telegram (any token):
 *   GET  /bot<token>/getUpdates?offset=N   returns queued updates with update_id >= N
 *                                         and forgets those < N (real Telegram semantics)
 *   POST /bot<token>/sendMessage          records the message; rejects > 4096 chars like Telegram
 * LLM:
 *   POST /v1/chat/completions             behaviour set by /_llm_mode
 * Control (used by run_e2e.sh):
 *   POST /_enqueue   {"chat_id":1,"text":"REFINE: x"}   queue an incoming message
 *   POST /_llm_mode  {"mode":"good|garbage-once|garbage|fail"}
 *   GET  /_log       everything recorded so far
 *   POST /_reset     clear log (queue and update ids are kept)
 */
const http = require('http');

let nextUpdateId = 1000;
let queue = [];
let log = { sent: [], rejected: [], getUpdates: [], llm: [] };
let llmMode = 'good';
let garbageServed = 0;

const CONCEPT = [
  '#### Problem statement',
  'Homelab services fail silently; you notice only when something you need is down.',
  '',
  '#### Components',
  '- Prober - checks HTTP/TCP/ICMP targets - single container',
  '- SQLite - stores check results - one file',
  '- Notifier - sends Telegram alerts - part of the prober',
  '- Status page - static HTML - served by Caddy',
  '',
  '#### Data flow',
].concat(
  // long enough to force the reply to be split across several Telegram messages
  Array.from({ length: 120 }, (_, i) => (i + 1) + '. Step ' + (i + 1) + ': the prober checks a target, stores the result and decides whether to alert.')
).concat([
  '',
  '#### Three hard questions',
  '- Who monitors the monitor?',
]).join('\n');

const MERMAID = '```mermaid\nflowchart TD\n  user(("You")) --> prober["Prober"]\n  prober --> db[("SQLite")]\n  prober -->|"alert"| tg["Telegram"]\n  page["Status page"] --> db\n```';
const PROSE = 'Sure! Here is a description of the architecture: the prober talks to the database.';

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({ _raw: data }); }
    });
  });
}

function chatCompletion(content) {
  return {
    id: 'mock-' + Date.now(),
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://mock');
  const p = url.pathname;

  // ---- control -----------------------------------------------------------
  if (p === '/_enqueue' && req.method === 'POST') {
    const b = await readBody(req);
    const id = nextUpdateId++;
    queue.push({
      update_id: id,
      message: {
        message_id: id,
        from: { id: b.chat_id, is_bot: false, first_name: 'Test' },
        chat: { id: b.chat_id, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: b.text,
      },
    });
    return send(res, 200, { ok: true, update_id: id });
  }
  if (p === '/_llm_mode' && req.method === 'POST') {
    const b = await readBody(req);
    llmMode = b.mode;
    garbageServed = 0;
    return send(res, 200, { ok: true, mode: llmMode });
  }
  if (p === '/_log') return send(res, 200, Object.assign({ queued: queue.length }, log));
  if (p === '/_reset' && req.method === 'POST') {
    log = { sent: [], rejected: [], getUpdates: [], llm: [] };
    return send(res, 200, { ok: true });
  }

  // ---- Telegram ----------------------------------------------------------
  const tg = /^\/bot([^/]+)\/(\w+)$/.exec(p);
  if (tg) {
    const method = tg[2];
    if (method === 'getUpdates') {
      const offset = parseInt(url.searchParams.get('offset') || '0', 10);
      const limit = parseInt(url.searchParams.get('limit') || '100', 10);
      if (offset > 0) queue = queue.filter((u) => u.update_id >= offset); // confirm older ones
      const result = queue.slice(0, limit);
      log.getUpdates.push({ at: new Date().toISOString(), offset, limit, returned: result.map((u) => u.update_id) });
      return send(res, 200, { ok: true, result });
    }
    if (method === 'sendMessage') {
      const b = await readBody(req);
      if (!b.chat_id || typeof b.text !== 'string' || b.text.length === 0) {
        log.rejected.push({ reason: 'missing chat_id/text', body: b });
        return send(res, 400, { ok: false, error_code: 400, description: 'Bad Request: message text is empty' });
      }
      if (b.text.length > 4096) {
        log.rejected.push({ reason: 'too long', length: b.text.length });
        return send(res, 400, { ok: false, error_code: 400, description: 'Bad Request: message is too long' });
      }
      log.sent.push({ at: new Date().toISOString(), chat_id: b.chat_id, text: b.text });
      return send(res, 200, { ok: true, result: { message_id: log.sent.length, chat: { id: b.chat_id }, text: b.text } });
    }
    return send(res, 404, { ok: false, description: 'Not Found: method ' + method });
  }

  // ---- OpenAI-compatible LLM ----------------------------------------------
  if (p === '/v1/chat/completions' && req.method === 'POST') {
    const b = await readBody(req);
    const system = (b.messages && b.messages[0] && b.messages[0].content) || '';
    const isDiagram = /diagram compiler|mermaid/i.test(system.slice(0, 400));
    log.llm.push({
      at: new Date().toISOString(),
      kind: isDiagram ? 'diagram' : 'concept',
      model: b.model,
      auth: req.headers.authorization || null,
      mode: llmMode,
    });
    if (llmMode === 'fail') return send(res, 500, { error: { message: 'mock LLM is down' } });
    if (!isDiagram) return send(res, 200, chatCompletion(CONCEPT));
    if (llmMode === 'garbage') return send(res, 200, chatCompletion(PROSE));
    if (llmMode === 'garbage-once' && garbageServed === 0) {
      garbageServed += 1;
      return send(res, 200, chatCompletion(PROSE));
    }
    return send(res, 200, chatCompletion(MERMAID));
  }

  send(res, 404, { error: 'not found: ' + p });
});

server.listen(8081, () => console.log('mock telegram + llm listening on :8081'));
