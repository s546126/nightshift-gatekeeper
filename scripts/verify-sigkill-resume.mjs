#!/usr/bin/env node
// Real power-cut drill.
//  1. start a night shift in a directly managed Node child, without a shell
//  2. wait until it is inside tirion_fix with one repair finished and the next one half-written
//  3. kill -9 the node process: SIGKILL, shell exit status 137
//  4. run `resume` from the last Omega checkpoint
//  5. assert: every superstep that finished before the kill ran exactly once, every
//     idempotency key completed exactly once, the half-done effect was cleaned and redone,
//     no orphan fixer survived, and the run ends with the same result as an uninterrupted one.
// All files go to .drill-tmp/ (git-ignored). This never writes runs/night-shift.log.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RunStore, isoNow } from '../src/lib/run-store.mjs';
import { makeDrillTarget } from '../src/lib/drill-target.mjs';
import { SUPERSTEPS } from '../src/workflow.mjs';
import { artifactPath, confinedPath, inWorkspace, workspaceRoot } from '../src/lib/confined-path.mjs';
import { git, tryGit } from '../src/tools/gatekeeper-git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.mjs');
function createDrillDirectory() {
  const root = workspaceRoot(ROOT);
  if (process.argv.length > 3) throw new Error('Expected at most one drill directory');
  if (process.argv[2] !== undefined) {
    const dir = confinedPath(root, inWorkspace(root, ROOT, process.argv[2]));
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 }); // Never reuse or remove a caller-selected directory.
    return dir;
  }
  const parent = artifactPath(root, '.drill-tmp');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  return fs.mkdtempSync(artifactPath(parent, 'sigkill-'));
}

let drillDir;
try {
  drillDir = createDrillDirectory();
} catch {
  console.error('Cannot create the drill directory: select a new directory inside the workspace');
  process.exit(1);
}
const runDir = artifactPath(drillDir, 'run');
// The validated directory is the working directory, never an argument to Node
// or the CLI. Both launches use fixed arguments and an offline environment.
const childOptions = {
  cwd: drillDir,
  env: {
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: drillDir,
    NS_WORKSPACE_ROOT: drillDir,
    NS_OPEN_PR: '0',
    // Node's test runner collects the resumed child's hits in the same directory.
    NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
  },
  stdio: 'ignore',
};
const failures = [];
const check = (ok, label) => {
  console.log(ok ? '  PASS' : '  FAIL', label);
  if (!ok) failures.push(label);
};

const target = makeDrillTarget(drillDir);
const store = new RunStore(runDir);
console.log('Starting isolated offline drill');
const child = spawn(process.execPath, [CLI, 'start', '--run-dir', 'run', '--target', 'target',
  '--fixer', 'mock', '--sonar', 'offline', '--flaky-runs', '5', '--step-delay-ms', '250', '--mock-fixer-delay-ms', '1500'], childOptions);
let childExited = false;
const childExit = new Promise((resolve) => {
  child.once('error', () => { childExited = true; resolve({ code: null, signal: null }); });
  child.once('exit', (code, signal) => { childExited = true; resolve({ code, signal }); });
});

// --- wait for the kill point: >=1 fix done, another fix started but not done
let inFlightKey;
const deadline = Date.now() + 120_000;
while (!childExited && Date.now() < deadline) {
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
  child.kill('SIGKILL');
  await childExit;
  console.error('drill could not reach the kill point');
  process.exit(1);
}
await sleep(400); // let the fixer leave its half-written file behind
const nodePid = child.pid;
const before = {
  calls: store.readJsonl('calls.jsonl'),
  doneKeys: store.readJsonl('effects.jsonl').filter((e) => e.status === 'done').map((e) => e.key),
  checkpoints: store.readJsonl('checkpoints.jsonl').length,
};
const finishedBefore = before.calls.filter((c) => c.event === 'finished').map((c) => `${c.nodeId}@${c.superstep}`);
console.log('Sending SIGKILL during an in-flight repair');
store.event('drill.kill', { targetPid: nodePid, inFlightKey });
child.kill('SIGKILL');
const killed = await childExit;
const exitCode = killed.signal === 'SIGKILL' ? 137 : killed.code;
store.event('process.killed', { childPid: nodePid, signal: killed.signal, exitCode, planned: true });

const ticket = inFlightKey.split(':')[2];
if (!/^[a-z][a-z0-9-]{0,79}$/.test(ticket)) throw new Error('Invalid drill ticket');
const wt = artifactPath(runDir, `worktrees/${ticket}`);
const dirtyAfterKill = fs.existsSync(wt) ? git(wt, ['status', '--porcelain']) : '';
await sleep(300);

// --- resume
console.log('Resuming from checkpoint');
const resume = spawnSync(process.execPath, [CLI, 'resume', '--run-dir', 'run'], childOptions);

// --- assertions
const calls = store.readJsonl('calls.jsonl');
const effects = store.readJsonl('effects.jsonl');
const events = store.readJsonl('events.jsonl');
const state = store.readJson('run-state.json');
const count = (arr, pred) => arr.filter(pred).length;

console.log('\nassertions');
check(killed.signal === 'SIGKILL', 'the child was terminated by SIGKILL (shell status 137)');
check(Boolean(dirtyAfterKill), 'the kill left a dirty worktree behind (recovery has something real to clean)');
check(resume.status === 0 && state?.status === 'succeeded', 'resume exited 0 and the run succeeded');

const noReplayedSteps = finishedBefore.every((id) => {
  const [nodeId, superstep] = id.split('@');
  const starts = count(calls, (c) => c.event === 'started' && c.nodeId === nodeId && String(c.superstep) === superstep);
  const ends = count(calls, (c) => c.event === 'finished' && c.nodeId === nodeId && String(c.superstep) === superstep);
  return starts === 1 && ends === 1;
});
check(noReplayedSteps, 'every superstep finished before the kill ran exactly once');
const finishedAll = new Map();
for (const c of calls.filter((x) => x.event === 'finished')) finishedAll.set(`${c.nodeId}@${c.superstep}`, (finishedAll.get(`${c.nodeId}@${c.superstep}`) ?? 0) + 1);
check([...finishedAll.values()].every((n) => n === 1), 'no (superstep, node) finished twice across both processes');
check(SUPERSTEPS.every((s) => [...finishedAll.keys()].some((k) => k.startsWith(`${s}@`))), 'all 6 supersteps finished');

const doneCounts = new Map();
for (const e of effects.filter((x) => x.status === 'done')) doneCounts.set(e.key, (doneCounts.get(e.key) ?? 0) + 1);
check([...doneCounts.values()].every((n) => n === 1), 'every completed idempotency key completed exactly once');
check(before.doneKeys.every((k) => doneCounts.get(k) === 1), 'effects finished before the kill were replayed, not redone');
check(count(effects, (e) => e.key === inFlightKey && e.status === 'started') === 2 && count(effects, (e) => e.key === inFlightKey && e.status === 'aborted') === 1 && doneCounts.get(inFlightKey) === 1,
  'the in-flight effect was aborted once and completed once after recovery');
const recovery = events.find((e) => e.kind === 'recovery.effect_aborted' && e.key === inFlightKey);
check(Boolean(recovery?.reset) && recovery.reset.dirtyFiles > 0, 'recovery reset the dirty worktree to the starting commit');
check(events.some((e) => e.kind === 'crash.detected') && events.some((e) => e.kind === 'run.resumed'), 'crash.detected and run.resumed are on the record');

const leftover = tryGit(wt, ['grep', '-l', 'mock-tirion: work in progress', '--', '.']);
check(!leftover.ok && !leftover.err, 'no half-written line survived in the repaired branch');
// Found by command line and working directory, not by the marker recovery itself relies on.
const cwdOf = (pid) => (process.platform === 'darwin'
  ? spawnSync('/usr/sbin/lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).stdout.split('\n').find((line) => line.startsWith('n'))?.slice(1) ?? ''
  : fs.readlinkSync(`/proc/${pid}/cwd`));
const processes = spawnSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
check(processes.status === 0, 'the process list is readable');
const orphanPids = processes.stdout.split('\n').filter((line) => line.includes('mock-tirion.mjs')).map((line) => line.trim().split(/\s+/)[0]).filter((pid) => {
  try {
    const cwd = cwdOf(pid);
    return cwd === wt || cwd.startsWith(`${wt}/`);
  } catch { return false; }
});
check(orphanPids.length === 0, 'no orphaned fixer process is still running');

const branch = `nightshift/${state.config.epochId}/${ticket}`;
const fixDoneForTicket = effects.filter((e) => e.status === 'done' && e.key.startsWith(`fix:${state.config.epochId}:${ticket}:`) && e.result?.commitSha).length;
const commits = Number(git(target, ['rev-list', '--count', `main..${branch}`, '--']));
check(commits === fixDoneForTicket, 'the interrupted repair branch has one commit per completed try');

const report = artifactPath(runDir, 'reports/morning-report.html');
const html = fs.existsSync(report) ? fs.readFileSync(report, 'utf8') : '';
check(html.includes('process.killed') && html.includes('run.resumed'), 'morning report timeline shows the SIGKILL and the resume');

const dels = effects.filter((e) => e.status === 'done' && e.key.startsWith('deliver:') && e.result?.decision);
const integ = effects.find((e) => e.status === 'done' && e.key.endsWith(':integration'))?.result;
check(dels.filter((d) => d.result.decision === 'ready_to_merge').length === 4 && dels.filter((d) => d.result.decision === 'needs_human').length === 1,
  'same outcome as an uninterrupted run: 4 ready to merge, 1 needs a human');
check(integ?.stability === 1, 'integration branch re-runs are 100% stable');

const table = SUPERSTEPS.map((s) => ({ superstep: s, started: count(calls, (c) => c.nodeId === s && c.event === 'started'), finished: count(calls, (c) => c.nodeId === s && c.event === 'finished') }));
console.log('\nper-superstep invocations (loop passes counted separately in calls.jsonl):');
console.table(table);
const result = { at: isoNow(), drillDir: path.relative(ROOT, drillDir), killedExitCode: exitCode, inFlightKey, finishedBeforeKill: finishedBefore, checkpoints: store.readJsonl('checkpoints.jsonl').length, failures, passed: failures.length === 0 };
fs.writeFileSync(artifactPath(drillDir, 'verify-result.json'), `${JSON.stringify(result, null, 2)}\n`);
console.log(failures.length ? `\nDRILL FAILED: ${failures.length} assertion(s)` : '\nDRILL PASSED: SIGKILL (137) -> resume from Omega checkpoint, zero duplicate side effects');
process.exit(failures.length ? 1 : 0);
