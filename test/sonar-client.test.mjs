import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { tmpDir } from './_helpers.mjs';
import { SonarClient, localRuleScan, evaluateLocalGate, createSonarAdapter, scopeIssuesToSubdir, extractScannerError, resolveGitCommonDir, filterLcov, ensureCoverageReport, runScannerInDocker } from '../src/tools/sonar-client.mjs';
import { loadConfig, PROJECT_ROOT } from '../src/config.mjs';

const FIXTURE = path.join(PROJECT_ROOT, 'target-fixture');

test('local rule engine finds exactly the planted findings', () => {
  const rules = localRuleScan(FIXTURE).map((i) => `${i.rule}@${i.file}`).sort();
  assert.deepEqual(rules, [
    'javascript:S108@src/format.js',
    'javascript:S1440@src/format.js',
    'javascript:S1481@src/format.js',
    'javascript:S2068@src/checkout.js',
    'javascript:S3776@src/shipping.js',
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
  const client = new SonarClient({ hostUrl: 'https://sonarcloud.io///', token: 'test-token-value', organization: 'org', projectKey: 'org_proj', fetchImpl: fakeFetch({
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

test('scopeIssuesToSubdir filters to target subdir and strips prefix', () => {
  const list = [
    { key: '1', file: 'src/cli.mjs' },
    { key: '2', file: 'target-fixture/src/checkout.js' },
    { key: '3', file: 'target-fixture/src/cache.js' },
  ];
  assert.deepEqual(scopeIssuesToSubdir(list, ''), list);
  assert.deepEqual(scopeIssuesToSubdir(list, 'target-fixture'), [
    { key: '2', file: 'src/checkout.js' },
    { key: '3', file: 'src/cache.js' },
  ]);
  assert.deepEqual(scopeIssuesToSubdir(list, '///target-fixture///'), scopeIssuesToSubdir(list, 'target-fixture'));
  assert.deepEqual(scopeIssuesToSubdir(list, '////'), []);
});

test('extractScannerError preserves ERROR and Caused by lines and redacts token', () => {
  const token = 'tok-secret-123';
  const out = extractScannerError(
    `INFO start\nERROR failure with ${token}\nCaused by: repo missing\nINFO Organization key: s`,
    'INFO footer',
    token,
  );
  assert.match(out, /ERROR failure with \*\*\*/);
  assert.match(out, /Caused by: repo missing/);
  assert.doesNotMatch(out, /tok-secret-123/);
  const fallback = extractScannerError('', `plain failure ${token}`, token);
  assert.equal(fallback, 'plain failure ***');
});

test('filterLcov keeps only matching SF records', () => {
  const sample = 'TN:\nSF:src/a.mjs\nDA:1,1\nend_of_record\nTN:\nSF:target-fixture/src/b.js\nDA:1,1\nend_of_record\n';
  const onlySrc = filterLcov(sample, (sf) => !sf.startsWith('target-fixture/'));
  assert.match(onlySrc, /SF:src\/a\.mjs/);
  assert.doesNotMatch(onlySrc, /target-fixture/);
});

test('resolveGitCommonDir returns absolute path or null on git error', () => {
  assert.equal(resolveGitCommonDir('/repo', { spawnImpl: () => ({ status: 0, stdout: '/repo/.git\n' }) }), '/repo/.git');
  assert.equal(resolveGitCommonDir('/no-git', { spawnImpl: () => ({ status: 128, stdout: '' }) }), null);
});

test('ensureCoverageReport handles main repo and linked worktree merging', () => {
  const dir = tmpDir('cov-main');
  const wt = tmpDir('cov-wt');
  const calls = [];
  const fakeSpawn = (_cmd, args, opts) => {
    calls.push({ cwd: opts.cwd, args });
    const dest = args.find((a) => a.startsWith('--test-reporter-destination=')).split('=')[1];
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (dest.includes('fixture.lcov.info')) {
      fs.writeFileSync(dest, 'TN:\nSF:target-fixture/src/checkout.js\nDA:1,1\nend_of_record\n');
    } else {
      fs.writeFileSync(dest, 'TN:\nSF:src/cli.mjs\nDA:1,1\nend_of_record\nTN:\nSF:target-fixture/src/old.js\nDA:1,0\nend_of_record\n');
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const rMain = ensureCoverageReport({ dir, spawnImpl: fakeSpawn });
  assert.equal(rMain.created, true);
  assert.equal(ensureCoverageReport({ dir, spawnImpl: fakeSpawn }).created, false);
  const rWt = ensureCoverageReport({ dir: wt, mainRepoRoot: dir, subdir: 'target-fixture', spawnImpl: fakeSpawn });
  assert.equal(rWt.created, true);
  const merged = fs.readFileSync(rWt.file, 'utf8');
  assert.match(merged, /SF:src\/cli\.mjs/);
  assert.match(merged, /SF:target-fixture\/src\/checkout\.js/);
  assert.doesNotMatch(merged, /target-fixture\/src\/old\.js/);
});

test('runScannerInDocker mounts linked worktree git common dir, omits branch on free plan, and surfaces errors', () => {
  const dir = tmpDir('scan-wt');
  const seen = [];
  const okSpawn = (cmd, args) => {
    seen.push({ cmd, args });
    if (cmd === 'git') return { status: 0, stdout: '/host/repo/.git\n' };
    if (cmd === 'docker') {
      const work = path.join(dir, '.scannerwork');
      fs.mkdirSync(work, { recursive: true });
      fs.writeFileSync(path.join(work, 'report-task.txt'), 'ceTaskId=CE_999\n');
      return { status: 0, stdout: 'EXECUTION SUCCESS', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const ce = runScannerInDocker({
    dir, branch: 'nightshift/x', hostUrl: 'https://sonarcloud.io', organization: 'org', projectKey: 'org_proj',
    branchAnalysis: false, env: { PATH: process.env.PATH, HOME: process.env.HOME, SONAR_TOKEN: 'tok' },
    spawnImpl: okSpawn, skipCoverage: true,
  });
  assert.equal(ce, 'CE_999');
  const dockerCall = seen.find((x) => x.cmd === 'docker');
  assert.ok(dockerCall.args.includes('/host/repo/.git:/host/repo/.git:ro'));
  assert.ok(!dockerCall.args.some((a) => a.startsWith('-Dsonar.branch.name=')));
  assert.equal(fs.existsSync(path.join(dir, '.scannerwork')), false);

  const nonGitFail = (cmd) => {
    if (cmd === 'git') return { status: 128, stdout: '' };
    return { status: 3, stdout: '', stderr: 'ERROR bad scanner secret-tok' };
  };
  assert.throws(
    () => runScannerInDocker({
      dir, branch: 'b1', hostUrl: 'https://sonarcloud.io', organization: 'org', projectKey: 'p',
      branchAnalysis: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, SONAR_TOKEN: 'secret-tok' },
      spawnImpl: nonGitFail, skipCoverage: true,
    }),
    (err) => err.message.includes('sonar-scanner exited 3') && err.message.includes('ERROR bad scanner ***') && !err.message.includes('secret-tok'),
  );
});

test('live adapter syncs baseline, scopes subdir issues, and evaluates NONE/OK/ERROR gates', async () => {
  const dir = tmpDir('live-adapter');
  fs.mkdirSync(path.join(dir, 'coverage'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), 'TN:\n');
  let qgStatus = 'OK';
  let openIssues = [
    { key: 'k1', rule: 'javascript:S1523', type: 'VULNERABILITY', severity: 'CRITICAL', component: 'p:target-fixture/src/checkout.js', line: 11, message: 'eval' },
    { key: 'k2', rule: 'javascript:S4036', type: 'VULNERABILITY', severity: 'MINOR', component: 'p:src/cli.mjs', line: 10, message: 'path' },
  ];
  const seen = [];
  const fetchImpl = fakeFetch({
    '/api/ce/task': () => ({ task: { status: 'SUCCESS', analysisId: 'A1' } }),
    '/api/qualitygates/project_status': () => ({ projectStatus: { status: qgStatus, conditions: [] } }),
    '/api/issues/search': () => ({ paging: { total: openIssues.length }, issues: openIssues }),
    '/api/hotspots/search': () => ({ hotspots: [] }),
  }, seen);
  const spawnImpl = (cmd) => {
    if (cmd === 'git') return { status: 128, stdout: '' };
    const work = path.join(dir, '.scannerwork');
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'report-task.txt'), 'ceTaskId=CE_1\n');
    return { status: 0, stdout: '', stderr: '' };
  };
  const cfg = loadConfig({ SONAR_TOKEN: 't', SONAR_ORGANIZATION: 'org', SONAR_PROJECT_KEY: 'p', NS_SONAR_POLL_MS: '1' });
  const adapter = createSonarAdapter(cfg, { env: { SONAR_TOKEN: 't', PATH: process.env.PATH, HOME: process.env.HOME }, fetchImpl, spawnImpl });

  const base = await adapter.baseline({ dir, repoRoot: dir, subdir: 'target-fixture', sync: true });
  assert.equal(base.length, 1);
  assert.equal(base[0].file, 'src/checkout.js');

  openIssues = [openIssues[1]];
  const passVerdict = await adapter.analyze({ dir, repoRoot: dir, subdir: 'target-fixture', branch: 'nightshift/ep/sec', baseIssues: base, targetIssueKeys: ['k1'] });
  assert.equal(passVerdict.status, 'OK');
  assert.equal(passVerdict.resolved.length, 1);
  assert.equal(passVerdict.stillOpen.length, 0);

  qgStatus = 'NONE';
  const noneVerdict = await adapter.analyze({ dir, repoRoot: dir, subdir: 'target-fixture', branch: 'nightshift/ep/sec', baseIssues: base, targetIssueKeys: ['k1'] });
  assert.equal(noneVerdict.status, 'OK');
  assert.equal(noneVerdict.rawStatus, 'NONE');
});
