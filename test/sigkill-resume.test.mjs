import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { RunStore } from '../src/lib/run-store.mjs';
import { tmpDir } from './_helpers.mjs';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/verify-sigkill-resume.mjs', import.meta.url));

test('standalone SIGKILL drill resumes the saved checkpoint and retries only the interrupted repair', async (t) => {
  const workspace = tmpDir('real-drill');
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const { stdout } = await exec(process.execPath, [script], {
    env: { ...process.env, NS_WORKSPACE_ROOT: workspace }, timeout: 180_000,
  });
  const parent = path.join(workspace, '.drill-tmp');
  const entries = fs.readdirSync(parent);
  assert.equal(entries.length, 1);
  const drillDir = path.join(parent, entries[0]);
  const store = new RunStore(path.join(drillDir, 'run'));
  const result = JSON.parse(fs.readFileSync(path.join(drillDir, 'verify-result.json'), 'utf8'));
  assert.equal(result.passed, true);
  assert.equal(result.killedExitCode, 137);
  assert.deepEqual(result.failures, []);
  assert.ok(result.checkpoints > 1);
  assert.equal(store.readJson('run-state.json').status, 'succeeded');

  const events = store.readJsonl('events.jsonl');
  const killed = events.filter((event) => event.kind === 'process.killed');
  assert.equal(killed.length, 1);
  assert.equal(killed[0].signal, 'SIGKILL');
  assert.equal(killed[0].planned, true);
  const recovered = events.find((event) => event.kind === 'recovery.effect_aborted' && event.key === result.inFlightKey);
  assert.ok(recovered?.reset?.dirtyFiles > 0);
  const resumed = events.filter((event) => event.kind === 'run.resumed');
  assert.equal(resumed.length, 1);
  assert.notEqual(resumed[0].pid, killed[0].childPid);
  assert.ok(store.readJsonl('checkpoints.jsonl').some((entry) => entry.id === resumed[0].fromCheckpoint && entry.pid === killed[0].childPid));

  const effects = store.readJsonl('effects.jsonl');
  assert.deepEqual(effects.filter((entry) => entry.key === result.inFlightKey).map((entry) => entry.status), ['started', 'aborted', 'started', 'done']);
  const completed = effects.filter((entry) => entry.status === 'done');
  assert.equal(new Set(completed.map((entry) => entry.key)).size, completed.length);
  assert.match(stdout, /DRILL PASSED/);
  assert.ok(!stdout.includes(workspace));
  assert.ok(!stdout.includes(result.inFlightKey));
});
