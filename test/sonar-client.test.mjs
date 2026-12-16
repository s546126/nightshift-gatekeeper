import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { SonarClient, localRuleScan, evaluateLocalGate, createSonarAdapter } from '../src/tools/sonar-client.mjs';
import { loadConfig, PROJECT_ROOT } from '../src/config.mjs';

const FIXTURE = path.join(PROJECT_ROOT, 'target-fixture');

test('local rule engine finds exactly the planted findings', () => {
  const rules = localRuleScan(FIXTURE).map((i) => `${i.rule}@${i.file}`).sort();
  assert.deepEqual(rules, [
    'javascript:S108@src/format.js',
    'javascript:S1440@src/format.js',
    'javascript:S1481@src/format.js',
    'javascript:S1523@src/checkout.js',
    'javascript:S2068@src/checkout.js',
    'javascript:S2245@src/checkout.js',
    'javascript:S3776@src/shipping.js',
    'javascript:S4721@src/checkout.js',
  ]);
});

test('offline gate: ERROR while a targeted issue is open or a new one appears, OK otherwise', () => {
  const base = [{ key: 'a', rule: 'r1' }, { key: 'b', rule: 'r2' }];
  assert.equal(evaluateLocalGate({ baseIssues: base, headIssues: [base[1]], targetIssueKeys: ['a'] }).status, 'OK');
  assert.equal(evaluateLocalGate({ baseIssues: base, headIssues: base, targetIssueKeys: ['a'] }).status, 'ERROR');
  const added = evaluateLocalGate({ baseIssues: base, headIssues: [base[1], { key: 'c', rule: 'r3' }], targetIssueKeys: ['a'] });
  assert.equal(added.status, 'ERROR');
  assert.deepEqual(added.newIssues.map((i) => i.key), ['c']);
});

function fakeFetch(routes, seen) {
  return async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.authorization });
    const u = new URL(url);
    const handler = routes[u.pathname];
    if (!handler) return new Response('nope', { status: 404 });
    return new Response(JSON.stringify(handler(u.searchParams)), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('live client pages through issues with a bearer token', async () => {
  const seen = [];
  const issues = Array.from({ length: 3 }, (_, i) => ({ key: `k${i}`, rule: 'javascript:S1523', type: 'VULNERABILITY', severity: 'CRITICAL', component: 'org_proj:src/a.js', line: i + 1, message: 'm' }));
  const client = new SonarClient({ token: 'test-token-value', organization: 'org', projectKey: 'org_proj', fetchImpl: fakeFetch({
    '/api/issues/search': (q) => ({ paging: { total: 3 }, issues: q.get('p') === '1' ? issues.slice(0, 2) : issues.slice(2) }),
  }, seen) });
  const out = await client.issues({ branch: 'nightshift/x' });
  assert.equal(out.length, 3);
  assert.equal(out[0].file, 'src/a.js');
  assert.ok(seen.every((s) => s.auth === 'Bearer test-token-value'));
  assert.ok(seen[0].url.includes('branch=nightshift%2Fx'));
});

test('pollQualityGate waits for the compute engine, then reads the gate of that analysis', async () => {
  const seen = [];
  let polls = 0;
  const client = new SonarClient({ token: 't', projectKey: 'p', fetchImpl: fakeFetch({
    '/api/ce/task': () => ({ task: { status: ++polls < 3 ? 'IN_PROGRESS' : 'SUCCESS', analysisId: 'AX1' } }),
    '/api/qualitygates/project_status': (q) => ({ projectStatus: { status: q.get('analysisId') === 'AX1' ? 'ERROR' : 'OK', conditions: [{ metricKey: 'new_vulnerabilities', status: 'ERROR', actualValue: '1', errorThreshold: '0' }] } }),
  }, seen) });
  const gate = await client.pollQualityGate({ ceTaskId: 'T1', intervalMs: 1 });
  assert.equal(polls, 3);
  assert.equal(gate.status, 'ERROR');
  assert.equal(gate.conditions[0].metric, 'new_vulnerabilities');
});

test('API errors never echo the token', async () => {
  const token = 'secret-value-should-not-leak';
  const client = new SonarClient({ token, projectKey: 'p', fetchImpl: async () => new Response(`bad token ${token}`, { status: 401 }) });
  await assert.rejects(client.qualityGate({}), (err) => !err.message.includes(token) && err.message.includes('***'));
});

test('adapter picks offline mode without SONAR_TOKEN and live with it', () => {
  assert.equal(createSonarAdapter(loadConfig({})).mode, 'offline');
  assert.equal(createSonarAdapter(loadConfig({ SONAR_TOKEN: 'x', SONAR_PROJECT_KEY: 'p' })).mode, 'live');
});
