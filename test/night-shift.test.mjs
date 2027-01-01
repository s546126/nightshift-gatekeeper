import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeDrillTarget } from '../src/lib/drill-target.mjs';
import { tmpDir } from './_helpers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function sandbox(t, prefix) {
  const dir = tmpDir(prefix);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(bin, args, env) {
  const result = spawnSync(bin, args, { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 45_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test('watchdog carries an idle deadline into the next epoch and kills only an open repair', (t) => {
  const dir = sandbox(t, 'watchdog');
  const node = path.join(dir, 'node');
  const worker = path.join(dir, 'worker.mjs');
  const logDir = path.join(dir, 'runs');
  fs.writeFileSync(node, `#!/usr/bin/env bash
if [[ "$1" == */src/cli.mjs ]]; then
  shift
  exec "$TEST_NODE" "$TEST_WORKER" "$@"
fi
exec "$TEST_NODE" "$@"
`, { mode: 0o700 });
  fs.writeFileSync(worker, `
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
const [mode, , dir] = process.argv.slice(2);
fs.mkdirSync(dir, { recursive: true });
const marker = path.join(path.dirname(dir), 'first-patrol');
const put = (name, data) => fs.writeFileSync(path.join(dir, name), data);
const effect = (status) => fs.appendFileSync(path.join(dir, 'effects.jsonl'),
  JSON.stringify({ key: 'fix:test:ticket:try1', status, pid: process.pid }) + '\\n');
if (mode === 'resume') {
  put('resumed', 'yes');
} else if (!fs.existsSync(marker)) {
  put('../first-patrol', path.basename(dir));
} else if (!fs.existsSync(path.join(path.dirname(dir), 'second-patrol'))) {
  put('../second-patrol', path.basename(dir));
  await sleep(150);
  effect('started'); // journal alone isn't enough
  await sleep(150);
  put('run-config.json', '{}');
  await sleep(150);
  effect('done');
  put('checkpoint.json', '{}');
  await sleep(150);
  put('ready-to-kill', 'yes');
  effect('started');
  await sleep(1500);
}
`);
  run('bash', ['scripts/run-night-shift.sh'], {
    NODE: node, TEST_NODE: process.execPath, TEST_WORKER: worker, NS_LOG_DIR: logDir,
    NS_SHIFT_SECONDS: '5', NS_PATROL_INTERVAL: '2', NS_RESTART_DELAY: '0',
    NS_DRILL_KILL_AT_SEC: '1', NS_DRILL_POLL_MS: '20',
  });
  const events = fs.readFileSync(path.join(logDir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const kills = events.filter(({ kind }) => kind === 'process.killed');
  assert.equal(kills.length, 1);
  assert.equal(kills[0].planned, true);
  assert.equal(kills[0].exitCode, 137);
  assert.equal(events[0].exitCode, 0);
  const resumed = fs.readdirSync(logDir).filter((name) => fs.existsSync(path.join(logDir, name, 'resumed')));
  assert.equal(resumed.length, 1);
  assert.match(fs.readFileSync(path.join(logDir, 'night-shift.log'), 'utf8'), /shift started: 5s until \d{4}-\d\d-\d\dT[\d:]+Z,/);
  const killedDir = path.join(logDir, resumed[0]);
  for (const file of ['ready-to-kill', 'run-config.json', 'checkpoint.json']) assert.ok(fs.existsSync(path.join(killedDir, file)), file);
});

test('CLI rejects out-of-workspace paths and links without disclosing them', (t) => {
  const dir = sandbox(t, 'cli-boundary');
  const workspace = path.join(dir, 'workspace');
  const outside = path.join(dir, 'workspace-private');
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(workspace, 'linked-dir'));
  const runDir = path.join(workspace, 'run');
  fs.mkdirSync(runDir);
  const saved = path.join(runDir, 'run-config.json');
  fs.writeFileSync(saved, JSON.stringify({ target: outside }));
  for (const args of [
    ['resume', '--run-dir', outside],
    ['resume', '--run-dir', path.join(workspace, 'linked-dir', 'run')],
    ['resume', '--run-dir', runDir],
    ['start', '--run-dir', path.join(workspace, 'new'), '--target', outside],
    ['report', '--run-dir', runDir, '--out', outside],
    ['report', '--run-dir', ''],
  ]) {
    const result = spawnSync(process.execPath, ['src/cli.mjs', ...args], {
      cwd: root, env: { ...process.env, NS_WORKSPACE_ROOT: workspace }, encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /workspace|Invalid workspace path/);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(dir));
  }
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(fs.readdirSync(runDir), ['run-config.json']);
});

test('the standalone drill never replaces an existing destination', (t) => {
  const dir = sandbox(t, 'drill-existing');
  const existing = path.join(dir, "already ' here");
  fs.mkdirSync(existing);
  const sentinel = path.join(existing, 'keep');
  fs.writeFileSync(sentinel, 'unchanged');
  const result = spawnSync(process.execPath, ['scripts/verify-sigkill-resume.mjs', existing], {
    cwd: root, env: { ...process.env, NS_WORKSPACE_ROOT: dir }, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /select a new directory inside the workspace/);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unchanged');
});

test('CLI does not archive an incomplete run while its owner is still alive', (t) => {
  const dir = sandbox(t, 'active-run');
  const target = makeDrillTarget(dir);
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  const pidFile = path.join(runDir, 'run.pid');
  fs.writeFileSync(pidFile, `${process.pid}\n`);

  const result = spawnSync(process.execPath, ['src/cli.mjs', 'resume', '--run-dir', runDir], {
    cwd: root, env: { ...process.env, NS_WORKSPACE_ROOT: dir, NS_TARGET: target }, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Run is still alive/);
  assert.equal(fs.readFileSync(pidFile, 'utf8'), `${process.pid}\n`);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['run', 'target']);
});

for (const missing of ['run-config.json', 'checkpoint.json', 'run-config.json, checkpoint.json']) {
  test(`CLI resume starts cleanly with missing ${missing}`, (t) => {
    const dir = sandbox(t, 'restart');
    const target = makeDrillTarget(dir);
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir);
    if (missing === 'checkpoint.json') {
      fs.writeFileSync(path.join(runDir, 'run-config.json'), JSON.stringify({ target, epochId: 'ep-restart', fixer: 'mock', sonarMode: 'offline', flakyRuns: 5 }));
    } else if (missing === 'run-config.json') {
      fs.writeFileSync(path.join(runDir, 'checkpoint.json'), '{}');
    }
    const partial = missing.includes(',') ? 'events.jsonl' : 'effects.jsonl';
    fs.writeFileSync(path.join(runDir, partial), '{"kind":"watchdog.exit","key":"triage:ep-restart","status":"started"}\n');
    const output = run(process.execPath, ['src/cli.mjs', 'resume', '--run-dir', runDir], {
      NS_WORKSPACE_ROOT: dir, NS_TARGET: target, NS_EPOCH_ID: 'ep-restart', NS_FIXER: 'mock', NS_SONAR_MODE: 'offline', NS_FLAKY_RUNS: '5',
    });
    assert.ok(output.includes(`missing ${missing}; restarting with start`));
    assert.match(output, /start finished: succeeded/);
    const archive = fs.readdirSync(dir).find((name) => name.startsWith('run.incomplete-'));
    assert.ok(archive);
    assert.ok(fs.existsSync(path.join(dir, archive, 'run', partial)));
    assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'run-state.json'), 'utf8')).status, 'succeeded');
  });
}

test('the workspace may be named through a link, but links below it are still refused', (t) => {
  const dir = fs.realpathSync(sandbox(t, 'linked-root'));
  const real = path.join(dir, 'real');
  const link = path.join(dir, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  const target = makeDrillTarget(real);
  fs.symlinkSync(dir, path.join(real, 'escape'));
  const cli = (runDir) => spawnSync(process.execPath, ['src/cli.mjs', 'start', '--run-dir', runDir], {
    cwd: root, env: { ...process.env, NS_WORKSPACE_ROOT: link, NS_TARGET: target, NS_FIXER: 'mock', NS_SONAR_MODE: 'offline', NS_FLAKY_RUNS: '5' }, encoding: 'utf8', timeout: 45_000,
  });
  const ok = cli(path.join(link, 'run'));
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(fs.existsSync(path.join(real, 'run', 'reports', 'morning-report.html')));
  const refused = cli(path.join(link, 'escape', 'run'));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Linked workspace paths are not allowed/);
  assert.equal(cli(path.join(dir, 'outside')).status, 1);
});
