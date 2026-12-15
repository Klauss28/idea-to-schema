#!/usr/bin/env node
/**
 * Unit tests for the pure functions embedded in the workflow's Code nodes.
 * The functions are extracted from workflows/idea_pipeline.json between
 * __X_START__/__X_END__ markers, so the tests exercise the exact code that
 * runs inside n8n — not a copy that can drift.
 *
 * Run (no host Node.js needed), from the project root:
 *   docker compose exec n8n node /data/tests/run_tests.js
 * or without the stack running:
 *   docker run --rm --entrypoint node -v "$PWD:/proj" -w /proj n8nio/n8n:2.28.7 tests/run_tests.js
 */
const fs = require('fs');
const path = require('path');

const candidates = [
  path.join(__dirname, '..', 'workflows', 'idea_pipeline.json'),
  '/data/workflows/idea_pipeline.json',
];
const wfPath = candidates.find((p) => fs.existsSync(p));
if (!wfPath) {
  console.error('cannot find workflows/idea_pipeline.json');
  process.exit(1);
}
const wf = JSON.parse(fs.readFileSync(wfPath, 'utf8'));

function extractFn(marker, fnName) {
  for (const node of wf.nodes) {
    const code = node.parameters && node.parameters.jsCode;
    if (!code) continue;
    const start = code.indexOf('// __' + marker + '_START__');
    const end = code.indexOf('// __' + marker + '_END__');
    if (start < 0 || end < 0) continue;
    const src = code.slice(start, end);
    // eslint-disable-next-line no-new-func
    return new Function(src + '\nreturn ' + fnName + ';')();
  }
  throw new Error('marker ' + marker + ' not found in any Code node');
}

const parseCommand = extractFn('PARSE', 'parseCommand');
const extractMermaid = extractFn('MERMAID', 'extractMermaid');
const chunkText = extractFn('CHUNK', 'chunkText');
const templateConcept = extractFn('TEMPLATE', 'templateConcept');

let failures = 0;
let count = 0;
function check(desc, actual, expected) {
  count += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log('  ok    ' + desc);
  } else {
    failures += 1;
    console.log('  FAIL  ' + desc + '\n        expected ' + e + '\n        got      ' + a);
  }
}

console.log('parseCommand:');
check('basic REFINE', parseCommand('REFINE: build a wiki'), { mode: 'refine', idea: 'build a wiki' });
check('basic EXPLORE', parseCommand('EXPLORE: home dashboard'), { mode: 'explore', idea: 'home dashboard' });
check('lowercase', parseCommand('refine: x'), { mode: 'refine', idea: 'x' });
check('mixed case', parseCommand('ReFiNe: x'), { mode: 'refine', idea: 'x' });
check('missing space after colon', parseCommand('REFINE:no space'), { mode: 'refine', idea: 'no space' });
check('space before colon', parseCommand('REFINE : padded'), { mode: 'refine', idea: 'padded' });
check('leading whitespace', parseCommand('   explore:  y  '), { mode: 'explore', idea: 'y' });
check('multiline idea kept whole', parseCommand('EXPLORE: line one\nline two'), { mode: 'explore', idea: 'line one\nline two' });
check('keyword without colon -> usage', parseCommand('REFINE build a wiki'), { mode: 'usage', idea: '' });
check('empty idea -> usage', parseCommand('REFINE:'), { mode: 'usage', idea: '' });
check('whitespace idea -> usage', parseCommand('REFINE:    '), { mode: 'usage', idea: '' });
check('random text -> usage', parseCommand('hello bot'), { mode: 'usage', idea: '' });
check('keyword not at start -> usage', parseCommand('please REFINE: x'), { mode: 'usage', idea: '' });
check('empty string -> usage', parseCommand(''), { mode: 'usage', idea: '' });
check('null -> usage', parseCommand(null), { mode: 'usage', idea: '' });

console.log('extractMermaid:');
const gem = (text) => ({ candidates: [{ content: { parts: [{ text }] } }] });
check('plain fenced block',
  extractMermaid(gem('```mermaid\nflowchart TD\n  a["A"] --> b["B"]\n```')),
  { code: 'flowchart TD\n  a["A"] --> b["B"]', ok: true });
check('fence without language tag',
  extractMermaid(gem('```\nflowchart TD\n  a --> b\n```')),
  { code: 'flowchart TD\n  a --> b', ok: true });
check('no fence at all',
  extractMermaid(gem('flowchart TD\n  a --> b')),
  { code: 'flowchart TD\n  a --> b', ok: true });
check('prose around the fence',
  extractMermaid(gem('Here is your diagram:\n```mermaid\nflowchart TD\n  a --> b\n```\nHope that helps!')).ok,
  true);
check('graph type accepted', extractMermaid(gem('graph LR\n  a-->b')).ok, true);
check('prose only -> not ok', extractMermaid(gem('Sorry, I cannot do that.')), { code: '', ok: false });
check('empty response -> not ok', extractMermaid({}), { code: '', ok: false });
check('gemini error payload -> not ok', extractMermaid({ error: { code: 429, message: 'quota' } }), { code: '', ok: false });
check('empty parts -> not ok', extractMermaid({ candidates: [{ content: { parts: [] } }] }), { code: '', ok: false });

const oai = (content) => ({ choices: [{ message: { role: 'assistant', content } }] });
check('openai-compatible response accepted',
  extractMermaid(oai('```mermaid\nflowchart TD\n  a --> b\n```')),
  { code: 'flowchart TD\n  a --> b', ok: true });
check('openai-compatible prose -> not ok', extractMermaid(oai('no diagram, sorry')).ok, false);
check('openai error payload -> not ok', extractMermaid({ error: { message: 'bad key' } }).ok, false);

console.log('templateConcept (no AI):');
const t1 = templateConcept('refine', 'self-hosted uptime monitor for my homelab with Telegram alerts and a status page');
check('template diagram is valid mermaid', extractMermaid(oai(t1.mermaid)).ok, true);
check('core becomes the central node', t1.mermaid.indexOf('core["Self-hosted uptime monitor for my homelab"]') >= 0, true);
check('alerts drawn as notification back to user', /p1>"Telegram alerts"\]/.test(t1.mermaid) && t1.mermaid.indexOf('p1 -.-> user') >= 0, true);
check('status page reached by the user', t1.mermaid.indexOf('user --> p2') >= 0, true);
check('refine has summary, components, questions, next steps',
  ['#### Summary', '#### Components', '#### Decide before building', '#### Next steps'].every((h) => t1.concept.indexOf(h) >= 0), true);
check('refine lists the parts', t1.concept.indexOf('- Telegram alerts') >= 0 && t1.concept.indexOf('- Status page') >= 0, true);
const t2 = templateConcept('explore', 'a recipe app');
check('explore has directions + recommendation',
  ['#### Directions', '#### Trade-offs', '#### Recommendation'].every((h) => t2.concept.indexOf(h) >= 0), true);
check('idea without parts -> user + core only', t2.mermaid, 'flowchart TD\n  user(("User"))\n  core["Recipe app"]\n  user --> core');
const t3 = templateConcept('refine', 'expense tracker with a postgres database, "quoted" names, and a dashboard');
check('storage drawn as cylinder', /p1\[\("Postgres database"\)\]/.test(t3.mermaid), true);
check('double quotes escaped in labels', t3.mermaid.indexOf('"\'quoted\' names"') >= 0, true);
check('empty idea does not crash', extractMermaid(oai(templateConcept('refine', '').mermaid)).ok, true);

console.log('chunkText:');
const long = Array.from({ length: 300 }, (_, i) => 'line number ' + i + ' with some padding text').join('\n');
const chunks = chunkText(long, 3900);
check('all chunks within limit', chunks.every((c) => c.length <= 3900), true);
check('no content lost when rejoined', chunks.join('\n') === long, true);
check('short text -> single chunk', chunkText('hello', 3900), ['hello']);
const oneLongLine = 'x'.repeat(9000);
const hard = chunkText(oneLongLine, 3900);
check('pathological single line hard-split', hard.every((c) => c.length <= 3900) && hard.join('') === oneLongLine, true);
check('empty text -> placeholder', chunkText('', 3900), ['(empty)']);

console.log('');
if (failures > 0) {
  console.log(count - failures + '/' + count + ' passed, ' + failures + ' FAILED');
  process.exit(1);
}
console.log('all ' + count + ' tests passed');
