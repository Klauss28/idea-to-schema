#!/usr/bin/env node
/**
 * One phase of the end-to-end test: queue Telegram messages in the mock, wait
 * for the ACTIVE pipeline (30 s schedule) to process them, then assert on what
 * it sent to "Telegram", what it asked the "LLM" and which notes it wrote.
 * Runs inside the mock container:  node /e2e/check_e2e.js <phase>
 */
const fs = require('fs');
const path = require('path');

const MOCK = 'http://127.0.0.1:8081';
const OUT = path.join(__dirname, 'out');
const ME = 4242;
const STRANGER = 999;

const phase = process.argv[2];
let failures = 0;

function check(desc, ok, detail) {
  if (ok) console.log('  ok    ' + desc);
  else { failures += 1; console.log('  FAIL  ' + desc + (detail ? '\n        ' + detail : '')); }
}

async function call(p, body) {
  const r = await fetch(MOCK + p, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json();
}
const enqueue = (chat_id, text) => call('/_enqueue', { chat_id, text });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// wait until `cond(log)` holds, then a further quiet period so late extra
// sends (duplicates) would still be caught
async function waitFor(desc, cond, timeoutMs, quietMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const log = await call('/_log');
    if (cond(log)) {
      await sleep(quietMs);
      return call('/_log');
    }
    await sleep(3000);
  }
  const log = await call('/_log');
  check(desc + ' (timed out after ' + timeoutMs / 1000 + 's)', false,
    'sent=' + log.sent.length + ' llm=' + log.llm.length + ' polls=' + log.getUpdates.length);
  return log;
}

const notes = () => fs.readdirSync(OUT).filter((f) => f.endsWith('.md') && !f.startsWith('.'));
const read = (f) => fs.readFileSync(path.join(OUT, f), 'utf8');
const textsTo = (log, chat) => log.sent.filter((m) => String(m.chat_id) === String(chat)).map((m) => m.text);
const isDiagramMsg = (t) => t.startsWith('```mermaid') || /diagram generation failed/i.test(t);

function commonNoteChecks(f, mode, engine, expectDiagram) {
  const md = read(f);
  check(f + ': frontmatter has mode: ' + mode, new RegExp('^---[\\s\\S]*\\nmode: ' + mode + '\\n[\\s\\S]*?---').test(md));
  check(f + ': frontmatter has engine: ' + engine, md.includes('\nengine: ' + engine + '\n'), md.slice(0, 300));
  check(f + ': frontmatter has created + idea', /\ncreated: \d{4}-\d\d-\d\dT/.test(md) && /\nidea: "/.test(md));
  check(f + ': uses only #### headers', !/^#{1,3} /m.test(md));
  if (expectDiagram) check(f + ': has a ```mermaid block', /```mermaid\n(flowchart|graph) /.test(md));
  else check(f + ': notes diagram failure', /diagram generation failed/i.test(md));
}

async function main() {
  await call('/_reset', {});
  const before = new Set(notes());

  if (phase === 'template') {
    console.log('phase template: no LLM configured, 4 incoming messages');
    await enqueue(STRANGER, 'REFINE: stranger trying to use the bot');
    await enqueue(ME, 'hello bot');
    await enqueue(ME, 'refine:homelab uptime monitor with telegram alerts and a status page');
    await enqueue(ME, 'EXPLORE: something to keep my backups honest');
    const log = await waitFor('2 ideas answered',
      (l) => textsTo(l, ME).filter(isDiagramMsg).length >= 2, 150000, 40000);
    const mine = textsTo(log, ME);
    check('nothing sent to the stranger', textsTo(log, STRANGER).length === 0);
    check('usage hint sent exactly once', mine.filter((t) => t.startsWith('Usage:')).length === 1, JSON.stringify(mine.map((t) => t.slice(0, 40))));
    check('2 "accepted" acks', mine.filter((t) => /accepted/.test(t)).length === 2);
    check('exactly 2 diagram messages (no duplicates)', mine.filter(isDiagramMsg).length === 2);
    check('diagram messages are mermaid blocks', mine.filter((t) => t.startsWith('```mermaid\nflowchart')).length === 2);
    check('no message rejected by Telegram', log.rejected.length === 0, JSON.stringify(log.rejected));
    check('Telegram queue fully acknowledged', log.queued === 0, 'still queued: ' + log.queued);
    check('LLM never called', log.llm.length === 0);
    const created = notes().filter((f) => !before.has(f));
    check('2 notes written', created.length === 2, JSON.stringify(created));
    const r = created.find((f) => f.includes('__refine__'));
    const e = created.find((f) => f.includes('__explore__'));
    if (r) commonNoteChecks(r, 'refine', 'template', true);
    if (e) commonNoteChecks(e, 'explore', 'template', true);
  } else if (phase === 'llm') {
    console.log('phase llm: LLM configured, diagram garbage on first try -> retry');
    await call('/_llm_mode', { mode: 'garbage-once' });
    await enqueue(ME, 'REFINE: homelab uptime monitor with telegram alerts and a status page');
    const log = await waitFor('idea answered', (l) => textsTo(l, ME).some(isDiagramMsg), 150000, 35000);
    const mine = textsTo(log, ME);
    const kinds = log.llm.map((c) => c.kind);
    check('1 concept call + 2 diagram calls (retry once)',
      kinds.filter((k) => k === 'concept').length === 1 && kinds.filter((k) => k === 'diagram').length === 2, JSON.stringify(kinds));
    check('model + bearer key passed to LLM', log.llm.every((c) => c.model === 'mock-model' && c.auth === 'Bearer e2e-llm-key'), JSON.stringify(log.llm[0]));
    const conceptMsgs = mine.filter((t) => !/accepted/.test(t) && !isDiagramMsg(t));
    check('long concept split into several messages', conceptMsgs.length >= 2, 'got ' + conceptMsgs.length);
    check('every message within 4096 chars', mine.every((t) => t.length <= 4096));
    check('no message rejected by Telegram', log.rejected.length === 0, JSON.stringify(log.rejected));
    check('concept arrives intact (last step present)', conceptMsgs.join('\n').includes('Step 120:'));
    check('diagram message is the retried mermaid', mine.filter((t) => t.startsWith('```mermaid\nflowchart')).length === 1);
    const created = notes().filter((f) => !before.has(f));
    check('1 note written', created.length === 1, JSON.stringify(created));
    if (created[0]) {
      commonNoteChecks(created[0], 'refine', 'llm', true);
      check('note contains the LLM concept', read(created[0]).includes('Step 120:'));
    }
  } else if (phase === 'degrade') {
    console.log('phase degrade: diagram always garbage -> concept still delivered');
    await call('/_llm_mode', { mode: 'garbage' });
    await enqueue(ME, 'EXPLORE: a self-hosted password vault for the family');
    const log = await waitFor('idea answered', (l) => textsTo(l, ME).some(isDiagramMsg), 150000, 35000);
    const mine = textsTo(log, ME);
    check('2 diagram attempts, then gave up', log.llm.filter((c) => c.kind === 'diagram').length === 2);
    check('user told "diagram generation failed"', mine.some((t) => /diagram generation failed/i.test(t)));
    check('concept still delivered', mine.join('\n').includes('Step 120:'));
    const created = notes().filter((f) => !before.has(f));
    check('1 note written', created.length === 1, JSON.stringify(created));
    if (created[0]) commonNoteChecks(created[0], 'explore', 'llm', false);
  } else if (phase === 'error') {
    console.log('phase error: LLM down -> error workflow notifies on Telegram');
    await call('/_llm_mode', { mode: 'fail' });
    await enqueue(ME, 'REFINE: this one will fail');
    const log = await waitFor('error notification', (l) => textsTo(l, ME).some((t) => /FAILED/.test(t)), 150000, 35000);
    const mine = textsTo(log, ME);
    const err = mine.find((t) => /FAILED/.test(t)) || '';
    check('error message names the failing node', /LLM: Generate Concept/.test(err), err);
    check('exactly one error message (no retry loop)', mine.filter((t) => /FAILED/.test(t)).length === 1);
    check('no note written for the failed idea', notes().filter((f) => !before.has(f)).length === 0);
    check('failed message not re-polled', log.queued === 0);
  } else {
    console.error('unknown phase ' + phase);
    process.exit(2);
  }

  console.log(failures ? '  -> ' + failures + ' FAILED' : '  -> phase passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
