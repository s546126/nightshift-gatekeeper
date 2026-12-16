#!/usr/bin/env node
// Real power-cut drill.
//  1. start a night shift in a child process (bash -> node, so the shell sees a real exit code)
//  2. wait until it is inside tirion_fix with one repair finished and the next one half-written
//  3. kill -9 the node process: SIGKILL, shell exit status 137
//  4. run `resume` from the last Omega checkpoint
//  5. assert: every superstep that finished before the kill ran exactly once, every
//     idempotency key completed exactly once, the half-done effect was cleaned and redone,
//     no orphan fixer survived, and the run ends with the same result as an uninterrupted one.
// All files go to .drill-tmp/ (git-ignored). This never writes runs/night-shift.log.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RunStore, isoNow } from '../src/lib/run-store.mjs';
import { makeDrillTarget } from '../src/lib/drill-target.mjs';
import { SUPERSTEPS } from '../src/workflow.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.mjs');
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const drillDir = path.resolve(process.argv[2] ?? path.join(ROOT, '.drill-tmp', `sigkill-${stamp}`));
const runDir = path.join(drillDir, 'run');
const say = (msg) => console.log(`[drill ${new Date().toISOString()}] ${msg}`);
const failures = [];
const check = (ok, label) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures.push(label);
};

fs.rmSync(drillDir, { recursive: true, force: true });
const target = makeDrillTarget(drillDir);
const store = new RunStore(runDir);
const common = ['--run-dir', runDir, '--target', target, '--fixer', 'mock', '--sonar', 'offline', '--flaky-runs', '5'];

say(`drill dir ${path.relative(ROOT, drillDir)}`);
const startCmd = [process.execPath, CLI, 'start', ...common, '--step-delay-ms', '250', '--mock-fixer-delay-ms', '1500'].map((a) => `'${a}'`).join(' ');
const shell = spawn('/bin/bash', ['-c', `${startCmd}; exit $?`], { stdio: ['ignore', 'pipe', 'pipe'] });
shell.stdout.on('data', (d) => process.stdout.write(`  [start] ${d}`));
shell.stderr.on('data', (d) => process.stdout.write(`  [start:err] ${d}`));
const shellExit = new Promise((resolve) => shell.on('exit', (code, signal) => resolve({ code, signal })));

// --- wait for the kill point: >=1 fix done, another fix started but not done
let inFlightKey;
const deadline = Date.now() + 120_000;
while (Date.now() < deadline) {
  const eff = store.readJsonl('effects.jsonl');
  const done = new Set(eff.filter((e) => e.status === 'done').map((e) => e.key));
  const fixDone = [...done].filter((k) => k.startsWith('fix:'));
  const open = eff.filter((e) => e.status === 'started' && !done.has(e.key) && e.key.startsWith('fix:'));
  if (fixDone.length >= 1 && open.length === 1) {
    inFlightKey = open[0].key;
    break;
  }
  await sleep(40);
}
if (!inFlightKey) {
  shell.kill('SIGKILL');
  console.error('drill could not reach the kill point');
  process.exit(1);
}
await sleep(400); // let the fixer leave its half-written file behind
const nodePid = Number(fs.readFileSync(path.join(runDir, 'run.pid'), 'utf8'));
const before = {
  calls: store.readJsonl('calls.jsonl'),
  doneKeys: store.readJsonl('effects.jsonl').filter((e) => e.status === 'done').map((e) => e.key),
  checkpoints: store.readJsonl('checkpoints.jsonl').length,
};
const finishedBefore = before.calls.filter((c) => c.event === 'finished').map((c) => `${c.nodeId}@${c.superstep}`);
say(`kill -9 ${nodePid} while ${inFlightKey} is in flight; finished so far: ${finishedBefore.join(', ')}`);
store.event('drill.kill', { targetPid: nodePid, inFlightKey });
process.kill(nodePid, 'SIGKILL');
const killed = await shellExit;
store.event('process.killed', { childPid: nodePid, signal: 'SIGKILL', exitCode: killed.code, planned: true });
say(`shell reported exit status ${killed.code}`);

const ticket = inFlightKey.split(':')[2];
const wt = path.join(runDir, 'worktrees', ticket);
const dirtyAfterKill = fs.existsSync(wt) ? execFileSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' }).trim() : '';
say(`worktree of ${ticket} after the kill: ${dirtyAfterKill ? dirtyAfterKill.split('\n').length + ' dirty file(s)' : 'clean'}`);
await sleep(300);

// --- resume
say('resume');
const resume = spawnSync(process.execPath, [CLI, 'resume', '--run-dir', runDir], { encoding: 'utf8' });
process.stdout.write(resume.stdout.split('\n').filter(Boolean).map((l) => `  [resume] ${l}\n`).join(''));
if (resume.stderr.trim()) process.stdout.write(resume.stderr.split('\n').filter(Boolean).map((l) => `  [resume:err] ${l}\n`).join(''));

// --- assertions
const calls = store.readJsonl('calls.jsonl');
const effects = store.readJsonl('effects.jsonl');
const events = store.readJsonl('events.jsonl');
const state = store.readJson('run-state.json');
const count = (arr, pred) => arr.filter(pred).length;

console.log('\nassertions');
check(killed.code === 137, `killed run exited with 137 (SIGKILL), got ${killed.code}`);
check(Boolean(dirtyAfterKill), 'the kill left a dirty worktree behind (recovery has something real to clean)');
check(resume.status === 0 && state?.status === 'succeeded', `resume exited 0 and the run succeeded (exit ${resume.status}, status ${state?.status})`);

for (const id of finishedBefore) {
  const [nodeId, superstep] = id.split('@');
  const starts = count(calls, (c) => c.event === 'started' && c.nodeId === nodeId && String(c.superstep) === superstep);
  const ends = count(calls, (c) => c.event === 'finished' && c.nodeId === nodeId && String(c.superstep) === superstep);
  check(starts === 1 && ends === 1, `superstep finished before the kill ran exactly once: ${nodeId} (superstep ${superstep}) started ${starts}, finished ${ends}`);
}
const finishedAll = new Map();
for (const c of calls.filter((x) => x.event === 'finished')) finishedAll.set(`${c.nodeId}@${c.superstep}`, (finishedAll.get(`${c.nodeId}@${c.superstep}`) ?? 0) + 1);
check([...finishedAll.values()].every((n) => n === 1), `no (superstep, node) finished twice across both processes (${finishedAll.size} finished)`);
check(SUPERSTEPS.every((s) => [...finishedAll.keys()].some((k) => k.startsWith(`${s}@`))), 'all 6 supersteps finished');

const doneCounts = new Map();
for (const e of effects.filter((x) => x.status === 'done')) doneCounts.set(e.key, (doneCounts.get(e.key) ?? 0) + 1);
const dupes = [...doneCounts].filter(([, n]) => n > 1);
check(dupes.length === 0, `every idempotency key completed exactly once (${doneCounts.size} keys${dupes.length ? `; duplicates: ${dupes.map(([k]) => k).join(', ')}` : ''})`);
check(before.doneKeys.every((k) => doneCounts.get(k) === 1), `effects finished before the kill were replayed, not redone (${before.doneKeys.length} keys)`);
check(count(effects, (e) => e.key === inFlightKey && e.status === 'started') === 2 && count(effects, (e) => e.key === inFlightKey && e.status === 'aborted') === 1 && doneCounts.get(inFlightKey) === 1,
  `the in-flight effect ${inFlightKey} was aborted once and completed once after recovery`);
const recovery = events.find((e) => e.kind === 'recovery.effect_aborted' && e.key === inFlightKey);
check(Boolean(recovery?.reset) && recovery.reset.dirtyFiles > 0, `recovery reset the dirty worktree to the try's start sha (${recovery?.reset?.dirtyFiles ?? 0} file(s) discarded)`);
check(events.some((e) => e.kind === 'crash.detected') && events.some((e) => e.kind === 'run.resumed'), 'crash.detected and run.resumed are on the record');

const leftover = spawnSync('git', ['grep', '-l', 'mock-tirion: work in progress', '--', '.'], { cwd: wt, encoding: 'utf8' });
check(leftover.status !== 0, 'no half-written line survived in the repaired branch');
const orphan = spawnSync('pgrep', ['-f', 'mock-tirion.mjs'], { encoding: 'utf8' });
const orphanPids = orphan.stdout.trim().split('\n').filter(Boolean).filter((pid) => {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(drillDir); } catch { return false; }
});
check(orphanPids.length === 0, 'no orphaned fixer process is still running');

const branch = `nightshift/${state.config.epochId}/${ticket}`;
const fixDoneForTicket = effects.filter((e) => e.status === 'done' && e.key.startsWith(`fix:${state.config.epochId}:${ticket}:`) && e.result?.commitSha).length;
const commits = Number(execFileSync('git', ['rev-list', '--count', `main..${branch}`], { cwd: target, encoding: 'utf8' }).trim());
check(commits === fixDoneForTicket, `branch ${ticket} has one commit per completed try (${commits} commits, ${fixDoneForTicket} tries)`);

const report = path.join(runDir, 'reports', 'morning-report.html');
const html = fs.existsSync(report) ? fs.readFileSync(report, 'utf8') : '';
check(html.includes('process.killed') && html.includes('run.resumed'), 'morning report timeline shows the SIGKILL and the resume');

const dels = effects.filter((e) => e.status === 'done' && e.key.startsWith('deliver:') && e.result?.decision);
const integ = effects.find((e) => e.status === 'done' && e.key.endsWith(':integration'))?.result;
check(dels.filter((d) => d.result.decision === 'ready_to_merge').length === 4 && dels.filter((d) => d.result.decision === 'needs_human').length === 1,
  'same outcome as an uninterrupted run: 4 ready to merge, 1 needs a human');
check(integ?.stability === 1, `integration branch re-runs 100% stable (${integ ? Math.round(integ.stability * 100) : '?'}%)`);

const table = SUPERSTEPS.map((s) => ({ superstep: s, started: count(calls, (c) => c.nodeId === s && c.event === 'started'), finished: count(calls, (c) => c.nodeId === s && c.event === 'finished') }));
console.log('\nper-superstep invocations (loop passes counted separately in calls.jsonl):');
console.table(table);
const result = { at: isoNow(), drillDir: path.relative(ROOT, drillDir), killedExitCode: killed.code, inFlightKey, finishedBeforeKill: finishedBefore, checkpoints: store.readJsonl('checkpoints.jsonl').length, failures, passed: failures.length === 0 };
fs.writeFileSync(path.join(drillDir, 'verify-result.json'), `${JSON.stringify(result, null, 2)}\n`);
console.log(failures.length ? `\nDRILL FAILED: ${failures.length} assertion(s)` : '\nDRILL PASSED: SIGKILL (137) -> resume from Omega checkpoint, zero duplicate side effects');
process.exit(failures.length ? 1 : 0);
