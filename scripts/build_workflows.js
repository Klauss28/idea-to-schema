#!/usr/bin/env node
/**
 * Generates workflows/idea_pipeline.json and workflows/error_handler.json.
 *
 * The system prompts are read from prompts/*.md (canonical copies) and embedded
 * into the workflow JSON. After editing a prompt, re-run this script and
 * re-import the workflow (see README "Editing the prompts").
 *
 * Run without a host Node.js install, from the project root:
 *   docker run --rm --entrypoint node -v "$PWD:/proj" -w /proj n8nio/n8n:2.28.7 scripts/build_workflows.js
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const readPrompt = (f) => fs.readFileSync(path.join(root, 'prompts', f), 'utf8').trim();

const PROMPT_REFINE = readPrompt('refine_system.md');
const PROMPT_EXPLORE = readPrompt('explore_system.md');
const PROMPT_MERMAID = readPrompt('mermaid_system.md');

let uuidCounter = 0;
const uid = () => {
  uuidCounter += 1;
  const n = String(uuidCounter).padStart(12, '0');
  return 'aaaaaaaa-bbbb-4ccc-8ddd-' + n;
};

// TELEGRAM_API_BASE is optional (unset = the real Telegram API). It exists so
// tests/e2e can point the shipped workflow at a mock Telegram server.
const TG_BASE = "{{ String($env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\\/+$/, '') }}/bot{{ $env.TELEGRAM_BOT_TOKEN }}";

// ---------------------------------------------------------------------------
// Code node sources.
// NOTE: written without template literals / ${} so they embed cleanly.
// The __X_START__/__X_END__ markers are parsed by tests/run_tests.js, which
// unit-tests these functions straight out of the generated JSON.
// ---------------------------------------------------------------------------

const CODE_GET_OFFSET = [
  "// Telegram getUpdates offset, persisted in workflow static data.",
  "// NOTE: static data is only persisted for ACTIVE (production) executions,",
  "// not for manual test runs from the editor.",
  "const sd = $getWorkflowStaticData('global');",
  "return [{ json: { offset: sd.tgOffset || 0 } }];",
].join('\n');

const CODE_PARSE = [
  "// __PARSE_START__",
  "function parseCommand(text) {",
  "  // REFINE:/EXPLORE: prefix - case-insensitive, tolerates missing or extra",
  "  // whitespace around the colon and multiline ideas.",
  "  const m = /^\\s*(refine|explore)\\s*:\\s*([\\s\\S]*)$/i.exec(text || '');",
  "  if (m && m[2].trim().length > 0) {",
  "    return { mode: m[1].toLowerCase(), idea: m[2].trim() };",
  "  }",
  "  return { mode: 'usage', idea: '' };",
  "}",
  "// __PARSE_END__",
  "",
  "const response = $input.first().json;",
  "const updates = Array.isArray(response.result) ? response.result : [];",
  "",
  "// advance the offset so the next poll does not refetch this batch",
  "let nextOffset = null;",
  "if (updates.length > 0) {",
  "  nextOffset = Math.max.apply(null, updates.map(function (u) { return u.update_id; })) + 1;",
  "  const sd = $getWorkflowStaticData('global');",
  "  sd.tgOffset = nextOffset;",
  "}",
  "",
  "const myChatId = $('Config').first().json.my_chat_id;",
  "const out = [];",
  "for (const u of updates) {",
  "  const msg = u.message;",
  "  if (!msg || typeof msg.text !== 'string') continue; // ignore edits, media, joins...",
  "  if (String(msg.chat.id) !== myChatId) continue;     // strangers get silence",
  "  const parsed = parseCommand(msg.text);",
  "  out.push({ json: {",
  "    mode: parsed.mode,",
  "    idea: parsed.idea,",
  "    chat_id: msg.chat.id,",
  "    message_id: msg.message_id,",
  "    original_text: msg.text,",
  "    next_offset: nextOffset,",
  "  } });",
  "}",
  "return out;",
].join('\n');

const CODE_EXTRACT_CONCEPT = [
  "const r = $input.item.json;",
  "const content = r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content;",
  "if (!content || !String(content).trim()) {",
  "  throw new Error('LLM returned no usable content. Raw response (truncated): ' + JSON.stringify(r).slice(0, 600));",
  "}",
  "const src = $('Parse Messages').item.json;",
  "return { json: {",
  "  chat_id: src.chat_id,",
  "  mode: src.mode,",
  "  idea: src.idea,",
  "  concept: String(content).trim(),",
  "  engine: 'llm',",
  "} };",
].join('\n');

// ---------------------------------------------------------------------------
// Template engine: builds the concept + Mermaid diagram from the idea text
// alone, with no AI call and no API key. Used when no LLM is configured.
// Written as a real function and embedded with toString(); tests extract it
// from the generated JSON between the __TEMPLATE_*__ markers.
// ---------------------------------------------------------------------------

/* eslint-disable no-var */
function templateConcept(mode, idea) {
  var text = String(idea || '').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
  var split = /^(.*?)\s+(?:with|using|via|including|plus|that has|which has)\s+(.*)$/i.exec(text);
  var core = (split ? split[1] : text).replace(/^(a|an|the|my)\s+/i, '');
  var rest = split ? split[2] : '';
  var seen = {};
  var parts = rest
    .split(/\s*(?:,|;|\+|\band\b|\bwith\b|\bplus\b|\bvia\b|\busing\b)\s*/i)
    .map(function (p) { return p.replace(/^(a|an|the|my|some)\s+/i, '').trim(); })
    .filter(function (p) {
      var k = p.toLowerCase();
      if (!p || seen[k]) return false;
      seen[k] = true;
      return true;
    })
    .slice(0, 8);
  var cap = function (s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; };
  var listText = function (xs) { return xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1]; };
  if (!core) core = 'idea';

  // Mermaid: user -> core -> each component; storage as a cylinder, UI parts
  // reached by the user, notifications pointing back to the user.
  var label = function (s) { return '"' + cap(s).replace(/"/g, "'").slice(0, 60) + '"'; };
  var lines = ['flowchart TD', '  user(("User"))', '  core[' + label(core) + ']', '  user --> core'];
  parts.forEach(function (p, i) {
    var id = 'p' + (i + 1);
    var k = p.toLowerCase();
    if (/\b(db|database|postgres\w*|mysql|sqlite|storage|store|archive|history|log|logs|backup)\b/.test(k)) {
      lines.push('  ' + id + '[(' + label(p) + ')]');
      lines.push('  core --> ' + id);
    } else if (/\b(page|dashboard|ui|web|website|site|app|portal|frontend)\b/.test(k)) {
      lines.push('  ' + id + '[/' + label(p) + '/]');
      lines.push('  user --> ' + id);
      lines.push('  ' + id + ' --> core');
    } else if (/\b(alert|alerts|notification|notifications|telegram|email|e-mail|sms|slack|discord|digest|report|reports)\b/.test(k)) {
      lines.push('  ' + id + '>' + label(p) + ']');
      lines.push('  core --> ' + id);
      lines.push('  ' + id + ' -.-> user');
    } else {
      lines.push('  ' + id + '[' + label(p) + ']');
      lines.push('  core --> ' + id);
    }
  });
  var mermaid = lines.join('\n');

  var bullets = ['- **Core:** ' + cap(core)].concat(parts.map(function (p) { return '- ' + cap(p); }));
  var questions = [
    '#### Decide before building',
    '',
    '- Who uses it, and how often?',
    '- What data does it keep, and where?',
    '- Where does it run: laptop, homelab (Docker/Proxmox) or cloud?',
    '- Does anyone need to sign in? If yes, how (SSO, password, none)?',
    '- What is the smallest version worth building (MVP)?',
  ];
  var footer = '_Template note (no AI). Answer the questions above in Obsidian._';
  var concept;
  if (mode === 'explore') {
    concept = [
      '#### Directions',
      '',
      '1. **Minimal:** only the core (' + core + '), run locally, no accounts.',
      '2. **Self-hosted:** the core' + (parts.length ? ' plus ' + listText(parts) : '') + ' in Docker on the homelab.',
      '3. **Shared / hosted:** a small web app other people can use; needs sign-in, hosting and backups.',
      '',
      '#### Trade-offs',
      '',
      '- Effort: direction 1 is a weekend, direction 3 is weeks.',
      '- Cost: 1 and 2 are free; 3 needs hosting.',
      '- Maintenance: every extra component is something to update and secure.',
      '',
      '#### Recommendation',
      '',
      'Start with direction 1, use it for a week, then add the parts you actually missed.',
      '',
    ].concat(questions, ['', footer]).join('\n');
  } else {
    concept = [
      '#### Summary',
      '',
      cap(core) + (parts.length ? ', with ' + listText(parts) : '') + '.',
      '',
      '#### Components',
      '',
    ].concat(bullets, [''], questions, [
      '',
      '#### Next steps',
      '',
      '1. Write the MVP scope in three bullets.',
      '2. Pick the stack and where it runs.',
      '3. Build the core first' + (parts.length ? ', then add: ' + parts.join(', ') : '') + '.',
      '',
      footer,
    ]).join('\n');
  }
  return { concept: concept, mermaid: mermaid };
}
/* eslint-enable no-var */

const CODE_TEMPLATE = [
  '// __TEMPLATE_START__',
  templateConcept.toString(),
  '// __TEMPLATE_END__',
  '',
  'const j = $input.item.json;',
  'const t = templateConcept(j.mode, j.idea);',
  'return { json: {',
  '  chat_id: j.chat_id,',
  '  mode: j.mode,',
  '  idea: j.idea,',
  '  concept: t.concept,',
  '  mermaid: t.mermaid,',
  '  mermaid_ok: true,',
  "  engine: 'template',",
  '} };',
].join('\n');

const CODE_VALIDATE_MERMAID = [
  "// __MERMAID_START__",
  "function extractMermaid(response) {",
  "  // accepts an OpenAI-compatible chat response (choices[0].message.content)",
  "  // or a Gemini generateContent response (candidates[0].content.parts)",
  "  let raw = '';",
  "  try {",
  "    const choice = response && response.choices && response.choices[0];",
  "    if (choice && choice.message && choice.message.content) raw = String(choice.message.content);",
  "    const cand = response && response.candidates && response.candidates[0];",
  "    const parts = cand && cand.content && cand.content.parts;",
  "    if (!raw && Array.isArray(parts)) raw = parts.map(function (p) { return p.text || ''; }).join('');",
  "  } catch (e) { raw = ''; }",
  "  let code = (raw || '').trim();",
  "  const fence = /```\\s*(?:mermaid)?\\s*\\r?\\n([\\s\\S]*?)```/i.exec(code);",
  "  if (fence) code = fence[1].trim();",
  "  code = code.replace(/^`+|`+$/g, '').trim();",
  "  const ok = /^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram-v2|stateDiagram|erDiagram|C4Context|C4Container|C4Component|journey|mindmap|timeline)\\b/.test(code);",
  "  return { code: ok ? code : '', ok: ok };",
  "}",
  "// __MERMAID_END__",
  "",
  "const result = extractMermaid($input.item.json);",
  "const src = $('Extract Concept').item.json;",
  "return { json: Object.assign({}, src, { mermaid: result.code, mermaid_ok: result.ok }) };",
].join('\n');

const CODE_COMPOSE = [
  "// __CHUNK_START__",
  "function chunkText(text, limit) {",
  "  // splits on line boundaries, hard-splits pathological single lines",
  "  const chunks = [];",
  "  let cur = '';",
  "  for (const rawLine of String(text).split('\\n')) {",
  "    let line = rawLine;",
  "    while (line.length > limit) {",
  "      if (cur) { chunks.push(cur); cur = ''; }",
  "      chunks.push(line.slice(0, limit));",
  "      line = line.slice(limit);",
  "    }",
  "    const sep = cur ? cur.length + 1 : 0;",
  "    if (sep + line.length > limit) { chunks.push(cur); cur = line; }",
  "    else { cur = cur ? cur + '\\n' + line : line; }",
  "  }",
  "  if (cur.trim().length > 0) chunks.push(cur);",
  "  return chunks.length > 0 ? chunks : ['(empty)'];",
  "}",
  "// __CHUNK_END__",
  "",
  "const j = $input.item.json;",
  "const now = DateTime.now().setZone('Europe/Tirane');",
  "const stamp = now.toFormat('yyyy-LL-dd_HH-mm-ss');",
  "let slug = (j.idea || 'idea').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);",
  "if (!slug) slug = 'idea';",
  "const fileName = stamp + '__' + j.mode + '__' + slug + '.md';",
  "",
  "const ideaOneLine = (j.idea || '').replace(/\\s+/g, ' ').trim().replace(/\"/g, '\\\\\"');",
  "const diagramSection = j.mermaid_ok",
  "  ? '```mermaid\\n' + j.mermaid + '\\n```'",
  "  : '_Diagram generation failed - the LLM did not return valid Mermaid (after one retry). The concept above is complete._';",
  "const engine = j.engine || 'llm';",
  "",
  "const md = [",
  "  '---',",
  "  'created: ' + now.toFormat(\"yyyy-LL-dd'T'HH:mm:ssZZ\"),",
  "  'mode: ' + j.mode,",
  "  'engine: ' + engine,",
  "  'idea: \"' + ideaOneLine + '\"',",
  "  'tags:',",
  "  '  - idea-pipeline',",
  "  '---',",
  "  '',",
  "  '#### Original idea',",
  "  '',",
  "  j.idea,",
  "  '',",
  "  j.concept,",
  "  '',",
  "  '#### Architecture diagram',",
  "  '',",
  "  diagramSection,",
  "  '',",
  "].join('\\n');",
  "",
  "const header = (j.mode === 'refine' ? 'REFINE result' : 'EXPLORE result')",
  "  + (engine === 'template' ? ' (template, no AI):' : ':') + '\\n\\n';",
  "const chunks = chunkText(header + j.concept, 3900);",
  "const diagram_message = j.mermaid_ok",
  "  ? '```mermaid\\n' + j.mermaid + '\\n```\\n\\nSaved as ' + fileName",
  "  : 'Diagram generation failed - concept delivered without diagram.\\n\\nSaved as ' + fileName;",
  "",
  "return { json: {",
  "  chat_id: j.chat_id,",
  "  fileName: fileName,",
  "  md_content: md,",
  "  chunks: chunks,",
  "  diagram_message: diagram_message,",
  "} };",
].join('\n');

const CODE_SPLIT_CHUNKS = [
  "const out = [];",
  "for (const item of $input.all()) {",
  "  const j = item.json;",
  "  for (const text of j.chunks) {",
  "    out.push({ json: { chat_id: j.chat_id, text: text } });",
  "  }",
  "}",
  "return out;",
].join('\n');

const CODE_PREP_DIAGRAM = [
  "const out = [];",
  "for (const item of $('Compose Output').all()) {",
  "  const j = item.json;",
  "  out.push({ json: { chat_id: j.chat_id, text: j.diagram_message } });",
  "}",
  "return out;",
].join('\n');

const CODE_FORMAT_ERROR = [
  "const d = $input.first().json;",
  "const wf = d.workflow || {};",
  "const ex = d.execution || {};",
  "const err = ex.error || {};",
  "const node = (err.node && err.node.name) || ex.lastNodeExecuted || 'unknown node';",
  "const lines = [",
  "  'n8n workflow FAILED',",
  "  'Workflow: ' + (wf.name || 'unknown'),",
  "  'Node: ' + node,",
  "  'Error: ' + (err.message || 'no error message'),",
  "  'Execution: ' + (ex.id || '?') + (ex.mode ? ' (' + ex.mode + ')' : ''),",
  "];",
  "if (ex.url) lines.push(ex.url);",
  "lines.push('Time: ' + DateTime.now().setZone('Europe/Tirane').toFormat('yyyy-LL-dd HH:mm:ss'));",
  "return [{ json: { text: lines.join('\\n').slice(0, 3900) } }];",
].join('\n');

// ---------------------------------------------------------------------------
// Node factories
// ---------------------------------------------------------------------------

function codeNode(name, position, jsCode, eachItem) {
  const params = { jsCode };
  if (eachItem) params.mode = 'runOnceForEachItem';
  return {
    id: uid(),
    name,
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position,
    parameters: params,
  };
}

function setNode(name, position, assignments, includeOtherFields) {
  return {
    id: uid(),
    name,
    type: 'n8n-nodes-base.set',
    typeVersion: 3.4,
    position,
    parameters: {
      assignments: {
        assignments: assignments.map((a) => ({
          id: uid(),
          name: a.name,
          value: a.value,
          type: a.type || 'string',
        })),
      },
      includeOtherFields: !!includeOtherFields,
      options: {},
    },
  };
}

function ifNode(name, position, leftValue, operator, rightValue) {
  const condition = { id: uid(), leftValue, operator };
  if (rightValue !== undefined) condition.rightValue = rightValue;
  return {
    id: uid(),
    name,
    type: 'n8n-nodes-base.if',
    typeVersion: 2.2,
    position,
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [condition],
        combinator: 'and',
      },
      options: {},
    },
  };
}

function httpNode(name, position, opts) {
  const p = {
    method: opts.method || 'GET',
    url: opts.url,
    options: { timeout: opts.timeout },
  };
  if (opts.headers) {
    p.sendHeaders = true;
    p.headerParameters = { parameters: opts.headers };
  }
  if (opts.jsonBody) {
    p.sendBody = true;
    p.specifyBody = 'json';
    p.jsonBody = opts.jsonBody;
    p.contentType = 'json';
  }
  if (opts.batchInterval) {
    p.options.batching = { batch: { batchSize: 1, batchInterval: opts.batchInterval } };
  }
  const node = {
    id: uid(),
    name,
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.2,
    position,
    parameters: p,
  };
  if (opts.retries) {
    node.retryOnFail = true;
    node.maxTries = opts.retries;
    node.waitBetweenTries = opts.retryWait || 3000;
  }
  if (opts.continueOnError) node.onError = 'continueRegularOutput';
  if (opts.executeOnce) node.executeOnce = true;
  return node;
}

const sendMessageBody = (chatIdExpr, textExpr) =>
  '={{ JSON.stringify({ chat_id: ' + chatIdExpr + ', text: ' + textExpr + ', disable_web_page_preview: true } ) }}';

// OpenAI-compatible chat body (OpenRouter, Groq, local Ollama, ...).
const chatBody = (systemExpr, userTextExpr, temperature) =>
  '={{ JSON.stringify({ model: $env.LLM_MODEL, ' +
  'messages: [ { role: "system", content: ' + systemExpr + ' }, { role: "user", content: ' + userTextExpr + ' } ], ' +
  'temperature: ' + temperature + ', max_tokens: 4096 } ) }}';

// The key is optional: a local Ollama needs none.
const LLM_HEADERS = [{ name: 'Authorization', value: "=Bearer {{ $env.LLM_API_KEY || 'none' }}" }];
const LLM_URL = "={{ String($env.LLM_BASE_URL || '').replace(/\\/+$/, '') }}/chat/completions";

// true only when an LLM endpoint + model are set and IDEA_ENGINE is not 'template'
const USE_LLM_EXPR = "={{ !!($env.LLM_BASE_URL && $env.LLM_MODEL) && String($env.LLM_API_KEY || '').indexOf('placeholder') < 0 && String($env.IDEA_ENGINE || 'auto').toLowerCase() !== 'template' }}";

// ---------------------------------------------------------------------------
// Main workflow
// ---------------------------------------------------------------------------

const nodes = [];

nodes.push({
  id: uid(),
  name: 'Poll Telegram (30s)',
  type: 'n8n-nodes-base.scheduleTrigger',
  typeVersion: 1.2,
  position: [-1460, 40],
  parameters: { rule: { interval: [{ field: 'seconds', secondsInterval: 30 }] } },
});

nodes.push(codeNode('Get Offset', [-1240, 40], CODE_GET_OFFSET));

nodes.push(setNode('Config', [-1040, 40], [
  { name: 'my_chat_id', value: "={{ String($env.TELEGRAM_CHAT_ID || '') }}", type: 'string' },
], true));

nodes.push(httpNode('Fetch Telegram Updates', [-840, 40], {
  url: '=' + TG_BASE + '/getUpdates?offset={{ $json.offset }}&timeout=0',
  timeout: 15000,
  retries: 3,
  retryWait: 5000,
}));

nodes.push(codeNode('Parse Messages', [-640, 40], CODE_PARSE));

// Acks the fetched batch server-side immediately (getUpdates semantics:
// passing offset=N+1 makes Telegram forget everything <= N). This prevents a
// slow LLM run from causing the NEXT 30s poll to reprocess the same message,
// because static data is only written back when an execution finishes.
nodes.push(httpNode('Ack Updates', [-440, -160], {
  url: '=' + TG_BASE + '/getUpdates?offset={{ $json.next_offset }}&limit=1&timeout=0',
  timeout: 15000,
  continueOnError: true,
  executeOnce: true,
}));

nodes.push(ifNode('Is Usage?', [-440, 140],
  '={{ $json.mode }}', { type: 'string', operation: 'equals' }, 'usage'));

nodes.push(httpNode('Send Usage Hint', [-220, -20], {
  method: 'POST',
  url: '=' + TG_BASE + '/sendMessage',
  jsonBody: sendMessageBody('$json.chat_id',
    "'Usage:\\nREFINE: <clear idea> - sharpen it into a build-ready concept\\nEXPLORE: <vague idea> - expand into directions and trade-offs'"),
  timeout: 30000,
  retries: 2,
}));

nodes.push(httpNode('Send Ack', [-220, 260], {
  method: 'POST',
  url: '=' + TG_BASE + '/sendMessage',
  jsonBody: sendMessageBody("$('Parse Messages').item.json.chat_id",
    "$('Parse Messages').item.json.mode.toUpperCase() + ' accepted - concept + diagram usually take 1-3 minutes.'"),
  timeout: 30000,
  continueOnError: true,
}));

nodes.push(ifNode('Is REFINE?', [0, 260],
  "={{ $('Parse Messages').item.json.mode }}", { type: 'string', operation: 'equals' }, 'refine'));

nodes.push(setNode('Set REFINE Prompt', [220, 140], [
  { name: 'mode', value: 'refine' },
  { name: 'chat_id', value: "={{ $('Parse Messages').item.json.chat_id }}", type: 'number' },
  { name: 'idea', value: "={{ $('Parse Messages').item.json.idea }}" },
  { name: 'system_prompt', value: PROMPT_REFINE },
], false));

nodes.push(setNode('Set EXPLORE Prompt', [220, 380], [
  { name: 'mode', value: 'explore' },
  { name: 'chat_id', value: "={{ $('Parse Messages').item.json.chat_id }}", type: 'number' },
  { name: 'idea', value: "={{ $('Parse Messages').item.json.idea }}" },
  { name: 'system_prompt', value: PROMPT_EXPLORE },
], false));

nodes.push(ifNode('Use LLM?', [440, 260],
  USE_LLM_EXPR, { type: 'boolean', operation: 'true', singleValue: true }));

nodes.push(codeNode('Template Concept (no AI)', [660, 560], CODE_TEMPLATE, true));

nodes.push(httpNode('LLM: Generate Concept', [660, 260], {
  method: 'POST',
  url: LLM_URL,
  headers: LLM_HEADERS,
  jsonBody: chatBody('$json.system_prompt', '$json.idea', 0.7),
  timeout: 180000,
  retries: 2,
  retryWait: 5000, // n8n caps waitBetweenTries at 5000 ms
}));

nodes.push(codeNode('Extract Concept', [880, 260], CODE_EXTRACT_CONCEPT, true));

nodes.push(setNode('Set Mermaid Prompt', [1000, 260], [
  { name: 'mermaid_system', value: PROMPT_MERMAID },
], true));

nodes.push(httpNode('LLM: Generate Diagram', [1100, 260], {
  method: 'POST',
  url: LLM_URL,
  headers: LLM_HEADERS,
  jsonBody: chatBody('$json.mermaid_system', "'Architecture concept:\\n\\n' + $json.concept", 0.2),
  timeout: 90000,
  continueOnError: true,
}));

nodes.push(codeNode('Validate Mermaid', [1320, 260], CODE_VALIDATE_MERMAID, true));

nodes.push(ifNode('Mermaid OK?', [1540, 260],
  '={{ $json.mermaid_ok }}', { type: 'boolean', operation: 'true', singleValue: true }));

nodes.push(httpNode('LLM: Retry Diagram', [1760, 420], {
  method: 'POST',
  url: LLM_URL,
  headers: LLM_HEADERS,
  jsonBody: chatBody("$('Set Mermaid Prompt').item.json.mermaid_system",
    "'Your previous output was NOT a valid mermaid code block. Follow the output contract exactly. Architecture concept:\\n\\n' + $('Extract Concept').item.json.concept", 0.2),
  timeout: 90000,
  continueOnError: true,
}));

nodes.push(codeNode('Validate Mermaid (Retry)', [1980, 420], CODE_VALIDATE_MERMAID, true));

nodes.push(codeNode('Compose Output', [2200, 260], CODE_COMPOSE, true));

nodes.push({
  id: uid(),
  name: 'Convert To File',
  type: 'n8n-nodes-base.convertToFile',
  typeVersion: 1.1,
  position: [2420, 140],
  parameters: {
    operation: 'toText',
    sourceProperty: 'md_content',
    binaryPropertyName: 'data',
    options: {
      fileName: '={{ $json.fileName }}',
      encoding: 'utf8',
    },
  },
});

nodes.push({
  id: uid(),
  name: 'Write Markdown File',
  type: 'n8n-nodes-base.readWriteFile',
  typeVersion: 1,
  position: [2640, 140],
  parameters: {
    operation: 'write',
    fileName: "=/data/ideas/{{ $('Compose Output').item.json.fileName }}",
    dataPropertyName: 'data',
    options: {},
  },
});

nodes.push(codeNode('Split Into Chunks', [2420, 380], CODE_SPLIT_CHUNKS));

nodes.push(httpNode('Send Concept', [2640, 380], {
  method: 'POST',
  url: '=' + TG_BASE + '/sendMessage',
  jsonBody: sendMessageBody('$json.chat_id', '$json.text'),
  timeout: 30000,
  retries: 2,
  batchInterval: 600,
}));

nodes.push(codeNode('Prep Diagram Message', [2860, 380], CODE_PREP_DIAGRAM));

nodes.push(httpNode('Send Diagram', [3080, 380], {
  method: 'POST',
  url: '=' + TG_BASE + '/sendMessage',
  jsonBody: sendMessageBody('$json.chat_id', '$json.text'),
  timeout: 30000,
  retries: 2,
  batchInterval: 600,
}));

const main = (name) => [[{ node: name, type: 'main', index: 0 }]];

const connections = {
  'Poll Telegram (30s)': { main: main('Get Offset') },
  'Get Offset': { main: main('Config') },
  Config: { main: main('Fetch Telegram Updates') },
  'Fetch Telegram Updates': { main: main('Parse Messages') },
  'Parse Messages': {
    main: [[
      { node: 'Ack Updates', type: 'main', index: 0 },
      { node: 'Is Usage?', type: 'main', index: 0 },
    ]],
  },
  'Is Usage?': {
    main: [
      [{ node: 'Send Usage Hint', type: 'main', index: 0 }],
      [{ node: 'Send Ack', type: 'main', index: 0 }],
    ],
  },
  'Send Ack': { main: main('Is REFINE?') },
  'Is REFINE?': {
    main: [
      [{ node: 'Set REFINE Prompt', type: 'main', index: 0 }],
      [{ node: 'Set EXPLORE Prompt', type: 'main', index: 0 }],
    ],
  },
  'Set REFINE Prompt': { main: main('Use LLM?') },
  'Set EXPLORE Prompt': { main: main('Use LLM?') },
  'Use LLM?': {
    main: [
      [{ node: 'LLM: Generate Concept', type: 'main', index: 0 }],
      [{ node: 'Template Concept (no AI)', type: 'main', index: 0 }],
    ],
  },
  'Template Concept (no AI)': { main: main('Compose Output') },
  'LLM: Generate Concept': { main: main('Extract Concept') },
  'Extract Concept': { main: main('Set Mermaid Prompt') },
  'Set Mermaid Prompt': { main: main('LLM: Generate Diagram') },
  'LLM: Generate Diagram': { main: main('Validate Mermaid') },
  'Validate Mermaid': { main: main('Mermaid OK?') },
  'Mermaid OK?': {
    main: [
      [{ node: 'Compose Output', type: 'main', index: 0 }],
      [{ node: 'LLM: Retry Diagram', type: 'main', index: 0 }],
    ],
  },
  'LLM: Retry Diagram': { main: main('Validate Mermaid (Retry)') },
  'Validate Mermaid (Retry)': { main: main('Compose Output') },
  'Compose Output': {
    main: [[
      { node: 'Convert To File', type: 'main', index: 0 },
      { node: 'Split Into Chunks', type: 'main', index: 0 },
    ]],
  },
  'Convert To File': { main: main('Write Markdown File') },
  'Split Into Chunks': { main: main('Send Concept') },
  'Send Concept': { main: main('Prep Diagram Message') },
  'Prep Diagram Message': { main: main('Send Diagram') },
};

const ideaPipeline = {
  id: 'IdeaPipelineMain',
  name: 'Idea Pipeline (Telegram -> concept + Mermaid -> Obsidian)',
  active: false,
  nodes,
  connections,
  settings: {
    executionOrder: 'v1',
    timezone: 'Europe/Tirane',
    errorWorkflow: 'ErrNotifyTelegrm',
    saveDataErrorExecution: 'all',
    saveDataSuccessExecution: 'all',
  },
  pinData: {},
  meta: { instanceId: 'local' },
  tags: [],
};

// ---------------------------------------------------------------------------
// Error handler workflow
// ---------------------------------------------------------------------------

const errNodes = [];

errNodes.push({
  id: uid(),
  name: 'On Workflow Error',
  type: 'n8n-nodes-base.errorTrigger',
  typeVersion: 1,
  position: [0, 0],
  parameters: {},
});

errNodes.push(codeNode('Format Error', [220, 0], CODE_FORMAT_ERROR));

errNodes.push(httpNode('Notify via Telegram', [440, 0], {
  method: 'POST',
  url: '=' + TG_BASE + '/sendMessage',
  jsonBody: '={{ JSON.stringify({ chat_id: $env.TELEGRAM_CHAT_ID, text: $json.text } ) }}',
  timeout: 30000,
  retries: 3,
  retryWait: 5000,
}));

const errorHandler = {
  id: 'ErrNotifyTelegrm',
  name: 'Error Handler (Telegram notify)',
  active: false,
  nodes: errNodes,
  connections: {
    'On Workflow Error': { main: main('Format Error') },
    'Format Error': { main: main('Notify via Telegram') },
  },
  settings: { executionOrder: 'v1', timezone: 'Europe/Tirane' },
  pinData: {},
  meta: { instanceId: 'local' },
  tags: [],
};

// ---------------------------------------------------------------------------

const outDir = path.join(root, 'workflows');
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir);

// n8n terminates an expression at the FIRST `}}`. If a stray `}}` sits inside
// the JS (e.g. two unspaced closing braces in a JSON.stringify call), the
// expression gets truncated and breaks at runtime. Detect that by extracting
// each {{ ... }} segment exactly like n8n would and syntax-checking it as JS.
const guard = (wf) => {
  const walk = (v, where) => {
    if (typeof v === 'string' && v.startsWith('=')) {
      let s = v;
      let idx = s.indexOf('{{');
      while (idx >= 0) {
        const end = s.indexOf('}}', idx + 2);
        if (end < 0) throw new Error('unclosed {{ in ' + where + ': ' + v.slice(0, 120));
        const segment = s.slice(idx + 2, end);
        try {
          new Function('$json', '$env', 'DateTime', '$', 'String', 'JSON', 'return (' + segment + ');');
        } catch (e) {
          throw new Error('expression segment does not compile (stray }} inside?) in ' + where + ': ' + segment.slice(0, 160) + ' -> ' + e.message);
        }
        s = s.slice(end + 2);
        idx = s.indexOf('{{');
      }
    } else if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) walk(v[k], where + '.' + k);
    }
  };
  wf.nodes.forEach((n) => walk(n.parameters, n.name));
};
guard(ideaPipeline);
guard(errorHandler);

fs.writeFileSync(path.join(outDir, 'idea_pipeline.json'), JSON.stringify(ideaPipeline, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'error_handler.json'), JSON.stringify(errorHandler, null, 2) + '\n');
console.log('wrote workflows/idea_pipeline.json (' + nodes.length + ' nodes)');
console.log('wrote workflows/error_handler.json (' + errNodes.length + ' nodes)');
