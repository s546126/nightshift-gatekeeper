import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as gk from '../src/tools/gatekeeper-git.mjs';
import { makeDrillTarget } from '../src/lib/drill-target.mjs';
import { tmpDir } from './_helpers.mjs';

test('hard gate: only QG OK + zero failing re-runs + green tests may ship', () => {
  assert.equal(gk.assertDeliverable({ qualityGate: 'OK', flakyFailures: 0, testsPass: true }), true);
  for (const bad of [
    { qualityGate: 'ERROR', flakyFailures: 0, testsPass: true },
    { qualityGate: 'OK', flakyFailures: 2, testsPass: true },
    { qualityGate: 'OK', flakyFailures: 0, testsPass: false },
    { qualityGate: 'TIMEOUT', flakyFailures: 0, testsPass: true },
    { qualityGate: 'OK', testsPass: true },
    {},
    undefined,
  ]) {
    assert.throws(() => gk.assertDeliverable(bad), gk.GateError);
    assert.equal(gk.isDeliverable(bad), false);
  }
});

test('openDraftPr refuses before any push when the gate is red', () => {
  assert.throws(() => gk.openDraftPr({ repoRoot: '/nonexistent', branch: 'b', title: 't', bodyFile: '/dev/null', verdict: { qualityGate: 'ERROR', flakyFailures: 0, testsPass: true } }), gk.GateError);
});

test('worktrees are idempotent, resettable and quarantinable', () => {
  const dir = tmpDir('git');
  const target = makeDrillTarget(dir);
  const base = gk.headSha(target);
  const wtDir = path.join(dir, 'wt', 'ticket');
  const branch = gk.branchFor('ep-test', 'ticket');
  assert.equal(gk.ensureWorktree({ repoRoot: target, wtDir, branch, startSha: base }).created, true);
  assert.equal(gk.ensureWorktree({ repoRoot: target, wtDir, branch, startSha: base }).created, false);
  assert.equal(gk.commitAll(wtDir, 'nothing'), null);
  fs.appendFileSync(path.join(wtDir, 'src', 'cache.js'), '\n// change\n');
  const sha = gk.commitAll(wtDir, 'repair');
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(gk.git(wtDir, ['log', '-1', '--format=%an <%ae>']), 'NightShift Builder <builder@users.noreply.github.com>');
  fs.writeFileSync(path.join(wtDir, 'src', 'cache.js'), 'garbage');
  fs.writeFileSync(path.join(wtDir, 'stray.txt'), 'x');
  gk.resetWorktree(wtDir, sha);
  assert.equal(gk.git(wtDir, ['status', '--porcelain']), '');
  // a killed run leaves the directory registered but deleted: ensureWorktree recovers it
  fs.rmSync(wtDir, { recursive: true, force: true });
  assert.equal(gk.ensureWorktree({ repoRoot: target, wtDir, branch, startSha: base }).created, true);
  assert.equal(gk.headSha(wtDir), sha);
  const q = gk.quarantineBranch(target, branch, gk.quarantineBranchFor('ep-test', 'ticket'));
  assert.equal(q, 'nightshift-quarantine/ep-test/ticket');
  assert.equal(gk.quarantineBranch(target, branch, q), q);
});
