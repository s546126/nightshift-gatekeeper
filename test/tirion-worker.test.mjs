import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { sandboxPolicy, runFixer, buildPrompt, tirionProfile, killOrphanFixers, fixMarker } from '../src/tools/tirion-worker.mjs';
import { loadConfig } from '../src/config.mjs';
import { tmpDir } from './_helpers.mjs';

const ticket = { key: 'sec-checkout', kind: 'security', title: 'Security findings', issues: [{ rule: 'javascript:S1523', severity: 'CRITICAL', file: 'src/checkout.js', line: 9, message: 'eval' }], tests: [] };

function stub(dir, body) {
  const file = path.join(dir, 'fake-tirion.sh');
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

test('the sandbox policy never inherits the host environment', () => {
  const p = sandboxPolicy({ root: '/tmp', envAllow: ['OPENROUTER_API_KEY'], timeoutMs: 1000 });
  assert.equal(p.inheritEnv, false);
  assert.equal(p.mode, 'local');
  assert.deepEqual(p.secretEnv, ['OPENROUTER_API_KEY']);
});

test('real profile runs tirion headless with the prompt on stdin', () => {
  const cfg = loadConfig({}, { epochId: 'ep-x' });
  const p = tirionProfile({ cfg, ticket, tryN: 2, workDir: '/w' });
  assert.equal(p.command, 'tirion');
  assert.deepEqual(p.args.slice(0, 2), ['--prompt', '-']);
  assert.ok(p.args.includes('--session-id') && p.args.includes('nightshift-ep-x-sec-checkout-try2'));
  assert.ok(p.args.includes('--prompt-permission-mode') && p.args.includes('auto-approve-ask'));
  assert.match(buildPrompt({ ticket, tryN: 2, feedback: 'still open: S2068' }), /try 2[\s\S]*still open: S2068/);
});

test('fixer child sees only PATH/HOME/temp + allow-listed names, never host secrets', async () => {
  const dir = tmpDir('worker');
  process.env.NS_TEST_HOST_SECRET = 'must-not-leak';
  process.env.NS_TEST_ALLOWED = 'ok';
  try {
    const bin = stub(dir, 'env | cut -d= -f1 | sort | tr "\\n" " "; echo; head -c 80');
    const cfg = { ...loadConfig({}, { epochId: 'ep-t' }), fixer: 'tirion', tirionBin: bin, tirionEnvAllow: ['NS_TEST_ALLOWED'], fixTimeoutMs: 10_000 };
    const out = await runFixer({ cfg, ticket, tryN: 1, workDir: dir, idempotencyKey: 'fix:ep-t:sec-checkout:try1' });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.sandbox.inheritEnv, false);
    assert.match(out.summary, /NS_TEST_ALLOWED/);
    assert.match(out.summary, /NS_FIX_MARKER/);
    assert.doesNotMatch(out.summary, /NS_TEST_HOST_SECRET|ANTHROPIC|SONAR_TOKEN|GITHUB_TOKEN/);
    assert.match(out.summary, /NightShift Gatekeeper night-shift/);
  } finally {
    delete process.env.NS_TEST_HOST_SECRET;
    delete process.env.NS_TEST_ALLOWED;
  }
});

test('a hung fixer is killed at the timeout and reported as timed out', async () => {
  const dir = tmpDir('worker');
  const bin = stub(dir, 'sleep 30');
  const cfg = { ...loadConfig({}, { epochId: 'ep-t' }), fixer: 'tirion', tirionBin: bin, fixTimeoutMs: 800 };
  const t0 = Date.now();
  const out = await runFixer({ cfg, ticket, tryN: 1, workDir: dir, idempotencyKey: 'k' });
  assert.equal(out.status, 'timed_out');
  assert.equal(out.timedOut, true);
  assert.ok(Date.now() - t0 < 10_000);
});

test('NEEDS_HUMAN replies are surfaced, not treated as fixes', async () => {
  const dir = tmpDir('worker');
  const bin = stub(dir, 'echo "NEEDS_HUMAN: pricing owner must decide"');
  const cfg = { ...loadConfig({}, { epochId: 'ep-t' }), fixer: 'tirion', tirionBin: bin, fixTimeoutMs: 10_000 };
  const out = await runFixer({ cfg, ticket, tryN: 1, workDir: dir, idempotencyKey: 'k' });
  assert.equal(out.needsHuman, 'pricing owner must decide');
});

test('an orphaned fixer is found by its marker and killed; other processes are left alone', async (t) => {
  const marker = fixMarker(`orphan-test:${process.pid}`);
  const idle = ['-e', "console.log('up'); setTimeout(() => {}, 30_000)"];
  const start = (args, env) => spawn(process.execPath, args, { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
  const orphan = start(idle, { NS_FIX_MARKER: marker });
  const other = start(idle, { NS_FIX_MARKER: fixMarker('someone else') });
  const mentions = start([...idle, `NS_FIX_MARKER=${marker}`], {});
  t.after(() => { for (const p of [orphan, other, mentions]) p.kill('SIGKILL'); });
  await Promise.all([orphan, other, mentions].map((p) => once(p.stdout, 'data')));
  const exited = once(orphan, 'exit');
  assert.deepEqual(killOrphanFixers(marker), [orphan.pid]);
  assert.equal((await exited)[1], 'SIGKILL');
  assert.equal(other.exitCode ?? other.signalCode, null);
  assert.equal(mentions.exitCode ?? mentions.signalCode, null);
});
