import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../src/config.mjs';
import { NightShift, SUPERSTEPS } from '../src/workflow.mjs';
import { makeDrillTarget } from '../src/lib/drill-target.mjs';
import { RunStore } from '../src/lib/run-store.mjs';
import { renderHtml, collectReportData } from '../src/report/build-morning-report.mjs';
import { tmpDir } from './_helpers.mjs';
import { headSha } from '../src/tools/gatekeeper-git.mjs';

const dir = tmpDir('e2e');
const target = makeDrillTarget(dir);
const runDir = path.join(dir, 'run');
const cfg = loadConfig({}, { runDir, target, fixer: 'mock', sonarMode: 'offline', flakyRuns: 5, epochId: 'ep-test' });
let result;

test('offline night shift runs all six supersteps on Omega and succeeds', async () => {
  result = await new NightShift(cfg).start();
  assert.equal(result.status, 'succeeded');
  const store = new RunStore(runDir);
  const finished = store.readJsonl('calls.jsonl').filter((c) => c.event === 'finished').map((c) => c.nodeId);
  for (const s of SUPERSTEPS) assert.ok(finished.includes(s), `${s} finished`);
  assert.ok(finished.filter((n) => n === 'tirion_fix').length === 2, 'the gate sent work back through the Omega loop edge once');
});

test('checkpoints are atomic and journaled; idempotency keys follow the blueprint', () => {
  const store = new RunStore(runDir);
  const saved = store.readJson('checkpoint.json');
  assert.equal(saved.workflowId, 'nightshift-gatekeeper');
  assert.ok(saved.checkpoint.completedNodeIds.includes('morning_report'));
  assert.equal(fs.existsSync(path.join(runDir, 'checkpoint.json.tmp')), false);
  assert.ok(store.readJsonl('checkpoints.jsonl').length >= 9);
  const keys = [...new Set(store.readJsonl('effects.jsonl').map((e) => e.key))];
  for (const k of keys) assert.match(k, /^(triage|plan|report):ep-test$|^fix:ep-test:[a-z-]+:try\d$|^verify:ep-test:[0-9a-f]{40}$|^deliver:ep-test:[a-z-]+$/);
});

test('hard gate outcome: 4 ready, 1 escalated; nothing red was delivered', () => {
  const data = collectReportData(runDir);
  const ready = data.tickets.filter((t) => t.decision === 'ready_to_merge').map((t) => t.key).sort();
  assert.deepEqual(ready, ['flaky-cache-race', 'flaky-session-clock', 'sec-checkout', 'smell-format']);
  for (const t of data.tickets.filter((x) => x.decision === 'ready_to_merge')) assert.equal(t.tries.at(-1).gate, 'OK');
  assert.equal(data.tickets.find((t) => t.key === 'complexity-shipping').decision, 'needs_human');
  assert.equal(data.summary.intercepts, 2);
  assert.equal(data.summary.stabilityBefore, 0.6);
  assert.equal(data.summary.stabilityAfter, 1);
});

test('resume of a finished run is a no-op', async () => {
  const again = await new NightShift(cfg).resume();
  assert.equal(again.status, 'succeeded');
  assert.equal(again.alreadyDone, true);
});

test('recovery refuses to reset a directory that is not a registered target worktree', (t) => {
  const recoveryDir = tmpDir('foreign-worktree');
  t.after(() => fs.rmSync(recoveryDir, { recursive: true, force: true }));
  const ns = new NightShift({ ...cfg, runDir: recoveryDir });
  const wtDir = ns.wtDirOf('cache');
  fs.mkdirSync(wtDir, { recursive: true });
  const sentinel = path.join(wtDir, 'keep');
  fs.writeFileSync(sentinel, 'untouched');
  const key = 'fix:ep-test:cache:try1';
  ns.store.append('effects.jsonl', { key, status: 'started', meta: { wtDir, startSha: headSha(target) } });

  assert.throws(() => ns.recover(), /does not belong to the target repository/);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched');
  assert.equal(ns.ledger.status(key).status, 'started', 'an unsafe reset must not mark the effect recovered');
});

test('workflow recovery aborts an unfinished effect that has no worktree', (t) => {
  const recoveryDir = tmpDir('recover-triage');
  t.after(() => fs.rmSync(recoveryDir, { recursive: true, force: true }));
  const ns = new NightShift({ ...cfg, runDir: recoveryDir });
  const key = 'triage:ep-test';
  ns.store.append('effects.jsonl', { key, status: 'started' });

  assert.deepEqual(ns.recover(), [{ key, killedOrphans: [], reset: null }]);
  assert.equal(ns.ledger.status(key).status, 'aborted');
  assert.deepEqual(ns.recover(), [], 'a second recovery must leave the aborted effect alone');
});

test('morning report: five modules, zero external resources, honest drill banner', () => {
  const html = fs.readFileSync(path.join(runDir, 'reports', 'morning-report.html'), 'utf8');
  for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes('speechSynthesis') && html.includes('SpeechSynthesisUtterance'));
  assert.doesNotMatch(html, /unsafe-inline/);
  for (const tag of ['script', 'style']) {
    const content = html.split(`<${tag}>`)[1].split(`</${tag}>`)[0];
    const hash = createHash('sha256').update(content).digest('base64');
    assert.ok(html.includes(`${tag}-src 'sha256-${hash}'`));
  }
  assert.doesNotMatch(html, /\b(src|href)\s*=\s*["']?(https?:)?\/\//i);
  assert.doesNotMatch(html, /url\(\s*["']?(https?:)?\/\//i);
  assert.doesNotMatch(html, /@import/i);
  assert.match(html, /DRILL: fixes came from the offline mock fixer/);
  const md = fs.readFileSync(path.join(runDir, 'reports', 'morning-briefing-script.md'), 'utf8');
  assert.match(md, /This was a drill/);
  assert.match(md, /60% to 100% stable/);
});

test('report data cannot break out of its script tag', () => {
  const data = collectReportData(runDir);
  data.tickets[0].title = '</script><script>alert(1)</script>';
  const html = renderHtml(data);
  assert.equal(html.split('</script>').length, 3, 'only the two real closing tags remain');
});

test('timeline reports kills and resumes when they happen, and says none otherwise', () => {
  const data = collectReportData(runDir);
  assert.equal(data.summary.kills, 0);
  assert.equal(data.summary.resumes, 0);
  assert.doesNotMatch(data.briefing, /killed/);
});
