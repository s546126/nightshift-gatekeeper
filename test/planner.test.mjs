import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { planRemediation } from '../src/planner.mjs';
import { localRuleScan } from '../src/tools/sonar-client.mjs';
import { PROJECT_ROOT } from '../src/config.mjs';

test('tickets are grouped and ordered security > flaky > smells > complexity', () => {
  const issues = localRuleScan(path.join(PROJECT_ROOT, 'target-fixture'));
  const tickets = planRemediation({ issues, flaky: { flakyTests: ['session: lifetime is exactly the ttl', 'cache: concurrent callers share one load'] } });
  assert.deepEqual(tickets.map((t) => t.key), ['sec-checkout', 'flaky-cache-race', 'flaky-session-clock', 'smell-format', 'complexity-shipping']);
  assert.equal(tickets[0].issues.length, 4);
  assert.deepEqual(tickets[2].files, ['src/session.js']);
});
