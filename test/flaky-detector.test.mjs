import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseTap, detectFlaky, percent } from '../src/tools/flaky-detector.mjs';
import { PROJECT_ROOT } from '../src/config.mjs';

test('parseTap reads node:test TAP results', () => {
  const tap = ['TAP version 13', '# Subtest: a', 'ok 1 - a', '# Subtest: b', 'not ok 2 - b', 'ok 3 - c # SKIP'].join('\n');
  assert.deepEqual(parseTap(tap), { a: true, b: false });
});

test('parseTap handles directives, hash characters and long whitespace without conflating names', () => {
  const pad = ' '.repeat(50_000);
  const tap = `  ok 1 - foo#SKIP\nnot ok 2 - skipped ${pad}# ${pad}SKIP reason\nok 3 - #TODO reason\nnot ok 4 - constructor\nok 5 - file\nok 6 - actual # tag\n`;
  assert.deepEqual(parseTap(tap), { 'foo#SKIP': true, '#TODO reason': true, constructor: false, 'actual # tag': true });
});

test('10 re-runs of the fixture: 60% stable, exactly the two planted flaky tests', async () => {
  const r = await detectFlaky({ cwd: path.join(PROJECT_ROOT, 'target-fixture'), runs: 10, env: { FIXTURE_FLAKY_CLOCK: '1', FIXTURE_FLAKY_RACE: '1' } });
  assert.equal(percent(r.stability), '60%');
  assert.deepEqual(r.failingRunIndexes, [0, 3, 5, 6]);
  assert.deepEqual(r.flakyTests, ['cache: concurrent callers share one load', 'session: lifetime is exactly the ttl']);
  assert.deepEqual(r.brokenTests, []);
});

test('with the flake switches off the fixture is 100% stable', async () => {
  const r = await detectFlaky({ cwd: path.join(PROJECT_ROOT, 'target-fixture'), runs: 3, env: { FIXTURE_FLAKY_CLOCK: '0', FIXTURE_FLAKY_RACE: '0' } });
  assert.equal(r.stability, 1);
  assert.deepEqual(r.flakyTests, []);
});
