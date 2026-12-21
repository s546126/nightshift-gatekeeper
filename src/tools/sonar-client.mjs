// SonarQube Cloud client plus an offline rule engine for drills and sandboxed tests.
//
// live    : Web API (issues, hotspots, compute-engine task, quality gate) with a bearer token
//           read from SONAR_TOKEN. The token never appears in logs, errors or artifacts.
// offline : a small local rule engine that emits Sonar-shaped issues for the planted
//           problems in target-fixture, and a "new code" gate that mirrors Sonar way.
//           Reports label offline verdicts as such; they are never presented as Sonar's.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export class SonarApiError extends Error {}

function redact(text, token) {
  if (!token) return text;
  return String(text).split(token).join('***');
}

function trimSlashes(value, { trimStart = true } = {}) {
  let start = 0;
  let end = value.length;
  if (trimStart) {
    while (start < end && value[start] === '/') start += 1;
  }
  while (end > start && value[end - 1] === '/') end -= 1;
  return value.slice(start, end);
}

export class SonarClient {
  constructor({ hostUrl = 'https://sonarcloud.io', token, organization, projectKey, fetchImpl = globalThis.fetch } = {}) {
    if (!projectKey) throw new SonarApiError('SONAR_PROJECT_KEY is required for the live client');
    this.hostUrl = trimSlashes(hostUrl, { trimStart: false });
    this.token = token;
    this.organization = organization;
    this.projectKey = projectKey;
    this.fetchImpl = fetchImpl;
  }

  async get(pathname, params = {}) {
    const url = new URL(this.hostUrl + pathname);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const headers = { accept: 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let res;
    try {
      res = await this.fetchImpl(url, { headers });
    } catch (err) {
      throw new SonarApiError(`GET ${pathname} failed: ${redact(err.message, this.token)}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new SonarApiError(`GET ${pathname} -> HTTP ${res.status} ${redact(body.slice(0, 200), this.token)}`);
    }
    return res.json();
  }

  async issues({ branch, pullRequest } = {}) {
    const all = [];
    for (let p = 1; p <= 20; p += 1) {
      const page = await this.get('/api/issues/search', {
        componentKeys: this.projectKey,
        organization: this.organization,
        branch,
        pullRequest,
        resolved: 'false',
        ps: 500,
        p,
      });
      all.push(...(page.issues ?? []));
      const total = page.paging?.total ?? page.total ?? all.length;
      if (all.length >= total || (page.issues ?? []).length === 0) break;
    }
    return all.map((i) => normalizeIssue({
      key: i.key,
      rule: i.rule,
      type: i.type,
      severity: i.severity,
      file: (i.component ?? '').split(':').slice(1).join(':'),
      line: i.line ?? 0,
      message: i.message,
      fingerprint: i.hash ?? i.key,
    }));
  }

  async hotspots({ branch, pullRequest } = {}) {
    const page = await this.get('/api/hotspots/search', {
      projectKey: this.projectKey,
      organization: this.organization,
      branch,
      pullRequest,
      status: 'TO_REVIEW',
      ps: 500,
    });
    return (page.hotspots ?? []).map((h) => normalizeIssue({
      key: h.key,
      rule: h.ruleKey,
      type: 'SECURITY_HOTSPOT',
      severity: h.vulnerabilityProbability ?? 'MEDIUM',
      file: (h.component ?? '').split(':').slice(1).join(':'),
      line: h.line ?? 0,
      message: h.message,
      fingerprint: h.key,
    }));
  }

  async qualityGate({ branch, pullRequest, analysisId } = {}) {
    const body = await this.get('/api/qualitygates/project_status', analysisId
      ? { analysisId }
      : { projectKey: this.projectKey, organization: this.organization, branch, pullRequest });
    const ps = body.projectStatus ?? {};
    return {
      status: ps.status ?? 'NONE',
      conditions: (ps.conditions ?? []).map((c) => ({
        metric: c.metricKey,
        status: c.status,
        actual: c.actualValue,
        threshold: c.errorThreshold,
      })),
      source: 'sonarqube-cloud',
    };
  }

  /** Wait for the compute engine to finish a scanner upload, then return the gate for that analysis. */
  async pollQualityGate({ ceTaskId, branch, pullRequest, intervalMs = 5_000, timeoutMs = 600_000, now = Date.now } = {}) {
    const deadline = now() + timeoutMs;
    let analysisId;
    if (ceTaskId) {
      for (;;) {
        const { task } = await this.get('/api/ce/task', { id: ceTaskId });
        if (task?.status === 'SUCCESS') {
          analysisId = task.analysisId;
          break;
        }
        if (task?.status === 'FAILED' || task?.status === 'CANCELED') {
          return { status: 'ERROR', conditions: [], source: 'sonarqube-cloud', error: `compute engine task ${task.status}` };
        }
        if (now() > deadline) return { status: 'TIMEOUT', conditions: [], source: 'sonarqube-cloud' };
        await sleep(intervalMs);
      }
    }
    return this.qualityGate({ branch, pullRequest, analysisId });
  }
}

export function normalizeIssue(i) {
  return {
    key: i.key ?? `${i.rule}:${i.file}:${i.fingerprint}`,
    rule: i.rule,
    type: i.type,
    severity: i.severity,
    file: i.file,
    line: i.line,
    message: i.message,
    fingerprint: i.fingerprint,
  };
}

/* ------------------------------------------------------------------ offline engine */

const SEVERITY_ORDER = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO', 'HIGH', 'MEDIUM', 'LOW'];

const LINE_RULES = [
  { rule: 'javascript:S1523', type: 'VULNERABILITY', severity: 'CRITICAL', re: /\beval\s*\(/, message: 'Make sure that this dynamic injection or execution of code is safe.' },
  { rule: 'javascript:S2068', type: 'SECURITY_HOTSPOT', severity: 'BLOCKER', re: /(password|passwd|pwd|_pass)\w*\s*=\s*['"][^'"]{3,}['"]/i, message: 'Review this potentially hard-coded password.' },
  { rule: 'javascript:S4721', type: 'SECURITY_HOTSPOT', severity: 'CRITICAL', re: /\bexec(Sync)?\s*\(\s*['"`][^)]*\+/, message: 'Make sure that executing this OS command built from a concatenated string is safe.' },
  { rule: 'javascript:S2245', type: 'SECURITY_HOTSPOT', severity: 'MAJOR', re: /Math\.random\s*\(\)/, message: 'Make sure that using this pseudorandom number generator is safe here.' },
  { rule: 'javascript:S1440', type: 'CODE_SMELL', severity: 'MAJOR', re: /[^=!<>]==[^=]|!=[^=]/, message: 'Replace "==" with "===".' },
  { rule: 'javascript:S108', type: 'CODE_SMELL', severity: 'MAJOR', re: /catch\s*\([^)]*\)\s*\{\s*\}/, message: 'Either remove or fill this block of code.' },
];

function fingerprint(rule, file, text) {
  return crypto.createHash('sha1').update(`${rule}\0${file}\0${text.trim()}`).digest('hex').slice(0, 12);
}

function listSources(root) {
  const srcDir = path.join(root, 'src');
  if (!fs.existsSync(srcDir)) return [];
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(m?js|ts)$/.test(entry.name)) out.push(p);
    }
  };
  walk(srcDir);
  return out.sort((a, b) => a.localeCompare(b, 'en'));
}

function stripComments(line) {
  const marker = line.indexOf('//');
  return marker === -1 ? line : line.slice(0, marker);
}

/** Cognitive-complexity approximation per top-level function (S3776, threshold 15). */
function complexityIssues(rel, lines) {
  const issues = [];
  const starts = [];
  lines.forEach((l, idx) => {
    const m = /^(export\s+)?(async\s+)?function\s+(\w+)/.exec(l);
    if (m) starts.push({ idx, name: m[3] });
  });
  starts.forEach((s, n) => {
    const end = n + 1 < starts.length ? starts[n + 1].idx : lines.length;
    let score = 0;
    for (let i = s.idx + 1; i < end; i += 1) {
      const code = stripComments(lines[i]);
      const depth = Math.max(0, Math.floor((code.match(/^\s*/)[0].length - 2) / 2));
      const branches = (code.match(/\b(if|for|while|case|catch)\b/g) ?? []).length + (code.match(/\?/g) ?? []).length;
      score += branches * (1 + Math.max(0, depth - 1));
      score += (code.match(/&&|\|\|/g) ?? []).length;
      if (/\belse\b/.test(code) && !/\belse\s+if\b/.test(code)) score += 1;
    }
    if (score > 15) {
      issues.push(normalizeIssue({
        rule: 'javascript:S3776',
        type: 'CODE_SMELL',
        severity: 'CRITICAL',
        file: rel,
        line: s.idx + 1,
        message: `Refactor this function to reduce its Cognitive Complexity from ${score} to the 15 allowed.`,
        fingerprint: fingerprint('javascript:S3776', rel, s.name),
      }));
    }
  });
  return issues;
}

function unusedVariableIssues(rel, lines, source) {
  const issues = [];
  lines.forEach((l, idx) => {
    const m = /^\s*(let|const|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(stripComments(l));
    if (!m) return;
    const uses = source.match(new RegExp(`\\b${m[2]}\\b`, 'g')) ?? [];
    if (uses.length === 1) {
      issues.push(normalizeIssue({
        rule: 'javascript:S1481',
        type: 'CODE_SMELL',
        severity: 'MINOR',
        file: rel,
        line: idx + 1,
        message: `Remove the declaration of the unused '${m[2]}' variable.`,
        fingerprint: fingerprint('javascript:S1481', rel, l),
      }));
    }
  });
  return issues;
}

/** Scan `root/src` and return Sonar-shaped issues (paths relative to root). */
export function localRuleScan(root) {
  const issues = [];
  for (const file of listSources(root)) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const source = fs.readFileSync(file, 'utf8');
    const lines = source.split('\n');
    lines.forEach((line, idx) => {
      const code = stripComments(line);
      for (const r of LINE_RULES) {
        if (r.re.test(code)) {
          issues.push(normalizeIssue({ rule: r.rule, type: r.type, severity: r.severity, file: rel, line: idx + 1, message: r.message, fingerprint: fingerprint(r.rule, rel, line) }));
        }
      }
    });
    issues.push(...unusedVariableIssues(rel, lines, source));
    issues.push(...complexityIssues(rel, lines));
  }
  return issues.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.file.localeCompare(b.file) || a.line - b.line);
}

/**
 * Offline stand-in for Sonar way on new code: the gate fails when the branch adds any issue
 * the base did not have, or when an issue the ticket was meant to fix is still open.
 */
export function evaluateLocalGate({ baseIssues, headIssues, targetIssueKeys = [] }) {
  const baseKeys = new Set(baseIssues.map((i) => i.key));
  const headKeys = new Set(headIssues.map((i) => i.key));
  const newIssues = headIssues.filter((i) => !baseKeys.has(i.key));
  const stillOpen = targetIssueKeys.filter((k) => headKeys.has(k));
  const conditions = [
    { metric: 'new_issues', status: newIssues.length === 0 ? 'OK' : 'ERROR', actual: String(newIssues.length), threshold: '0' },
    { metric: 'targeted_issues_open', status: stillOpen.length === 0 ? 'OK' : 'ERROR', actual: String(stillOpen.length), threshold: '0' },
  ];
  return {
    status: conditions.every((c) => c.status === 'OK') ? 'OK' : 'ERROR',
    conditions,
    newIssues,
    stillOpen: headIssues.filter((i) => stillOpen.includes(i.key)),
    resolved: baseIssues.filter((i) => !headKeys.has(i.key)),
    source: 'offline-local-rules',
  };
}

/* ------------------------------------------------------------------ adapter */

export function scopeIssuesToSubdir(issues, subdir) {
  if (!subdir) return issues;
  const prefix = `${trimSlashes(subdir)}/`;
  return issues
    .filter((i) => i.file && i.file.startsWith(prefix))
    .map((i) => ({ ...i, file: i.file.slice(prefix.length) }));
}

/** Extract meaningful ERROR / Caused by lines from sonar-scanner output, always redacting token. */
export function extractScannerError(stderr, stdout, token) {
  const combined = `${stderr ?? ''}\n${stdout ?? ''}`;
  const errorLines = combined
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /(?:\bERROR\b|Caused by:|Exception)/i.test(l));
  const detail = errorLines.length
    ? errorLines.slice(-6).join(' | ').slice(0, 800)
    : combined.trim().slice(-600);
  return redact(detail, token);
}

/** Resolve the host absolute git common dir so Docker JGit can open linked git worktrees read-only. */
export function resolveGitCommonDir(dir, { spawnImpl = spawnSync } = {}) {
  const res = spawnImpl('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  const out = String(res.stdout ?? '').trim();
  return out || null;
}

/** Filter LCOV text to keep records whose SF path matches `predicate`. */
export function filterLcov(lcovText, predicate) {
  const kept = [];
  for (const block of String(lcovText ?? '').split('end_of_record')) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const sf = /^SF:(.+)$/m.exec(trimmed)?.[1]?.trim() ?? '';
    if (predicate(sf)) kept.push(`${trimmed}\nend_of_record\n`);
  }
  return kept.join('');
}

/**
 * Ensure `dir/coverage/lcov.info` exists with real Node test coverage before sonar-scanner runs.
 * For linked worktrees (where only `subdir` changes), runs fresh fixture coverage in `dir` and
 * merges unchanged host `src/`/`scripts/` LCOV records from `mainRepoRoot`.
 */
export function ensureCoverageReport({ dir, mainRepoRoot, subdir = 'target-fixture', env = process.env, spawnImpl = spawnSync }) {
  const covDir = path.join(dir, 'coverage');
  const covFile = path.join(covDir, 'lcov.info');
  if (fs.existsSync(covFile)) return { created: false, file: covFile };
  const isWorktree = Boolean(mainRepoRoot && path.resolve(dir) !== path.resolve(mainRepoRoot));
  const runEnv = { PATH: env.PATH, HOME: env.HOME, NO_COLOR: '1', FIXTURE_FLAKY_CLOCK: '0', FIXTURE_FLAKY_RACE: '0' };
  fs.mkdirSync(covDir, { recursive: true });
  if (!isWorktree) {
    spawnImpl(process.execPath, [
      '--test', '--experimental-test-coverage',
      '--test-reporter=lcov', `--test-reporter-destination=${covFile}`,
      'test/*.test.mjs',
    ], { cwd: dir, env: runEnv, encoding: 'utf8', timeout: 120_000 });
    return { created: true, file: covFile };
  }
  const mainCovFile = path.join(mainRepoRoot, 'coverage', 'lcov.info');
  if (!fs.existsSync(mainCovFile)) {
    fs.mkdirSync(path.dirname(mainCovFile), { recursive: true });
    spawnImpl(process.execPath, [
      '--test', '--experimental-test-coverage',
      '--test-reporter=lcov', `--test-reporter-destination=${mainCovFile}`,
      'test/*.test.mjs',
    ], { cwd: mainRepoRoot, env: runEnv, encoding: 'utf8', timeout: 120_000 });
  }
  const fixtureCov = path.join(covDir, 'fixture.lcov.info');
  const fixtureGlob = subdir ? `${subdir}/test/*.test.js` : 'test/*.test.js';
  spawnImpl(process.execPath, [
    '--test', '--experimental-test-coverage',
    '--test-reporter=lcov', `--test-reporter-destination=${fixtureCov}`,
    fixtureGlob,
  ], { cwd: dir, env: runEnv, encoding: 'utf8', timeout: 120_000 });
  const prefix = subdir ? `${trimSlashes(subdir)}/` : '';
  const mainLcov = fs.existsSync(mainCovFile) ? fs.readFileSync(mainCovFile, 'utf8') : '';
  const fixLcov = fs.existsSync(fixtureCov) ? fs.readFileSync(fixtureCov, 'utf8') : '';
  const merged = (prefix ? filterLcov(mainLcov, (sf) => !sf.startsWith(prefix)) : '') + fixLcov;
  fs.writeFileSync(covFile, merged);
  try { fs.rmSync(fixtureCov, { force: true }); } catch { /* best-effort cleanup */ }
  return { created: true, file: covFile };
}

/** Run sonar-scanner in Docker; handles linked git worktrees and omits branch arg on Free SonarQube Cloud. */
export function runScannerInDocker({
  dir,
  branch,
  hostUrl,
  organization,
  projectKey,
  branchAnalysis = false,
  mainRepoRoot,
  subdir,
  env = process.env,
  spawnImpl = spawnSync,
  skipCoverage = false,
}) {
  const absDir = path.resolve(dir);
  const cov = skipCoverage ? { created: false } : ensureCoverageReport({ dir: absDir, mainRepoRoot, subdir, env, spawnImpl });
  const uidArgs = typeof process.getuid === 'function' && typeof process.getgid === 'function'
    ? ['-u', `${process.getuid()}:${process.getgid()}`]
    : [];
  const gitCommonDir = resolveGitCommonDir(absDir, { spawnImpl });
  const mountArgs = ['-v', `${absDir}:${absDir}`, '-w', absDir];
  if (gitCommonDir && path.resolve(gitCommonDir) !== path.join(absDir, '.git')) {
    mountArgs.push('-v', `${gitCommonDir}:${gitCommonDir}:ro`);
  }
  const args = [
    'run', '--rm', ...uidArgs,
    '-e', 'SONAR_TOKEN',
    '-e', `SONAR_HOST_URL=${hostUrl}`,
    '-e', 'SONAR_USER_HOME=/tmp/.sonar',
    ...mountArgs,
    'sonarsource/sonar-scanner-cli',
    `-Dsonar.projectBaseDir=${absDir}`,
    `-Dsonar.organization=${organization}`,
    `-Dsonar.projectKey=${projectKey}`,
    `-Dsonar.working.directory=${absDir}/.scannerwork`,
  ];
  if (!gitCommonDir) args.push('-Dsonar.scm.disabled=true');
  if (branchAnalysis && branch) args.push(`-Dsonar.branch.name=${branch}`);
  const scannerWork = path.join(absDir, '.scannerwork');
  try {
    const res = spawnImpl('docker', args, { env: { PATH: env.PATH, HOME: env.HOME, SONAR_TOKEN: env.SONAR_TOKEN }, encoding: 'utf8', timeout: 15 * 60_000 });
    const reportTask = path.join(scannerWork, 'report-task.txt');
    const text = fs.existsSync(reportTask) ? fs.readFileSync(reportTask, 'utf8') : '';
    if (res.status !== 0) {
      const detail = extractScannerError(res.stderr, res.stdout, env.SONAR_TOKEN);
      throw new SonarApiError(`sonar-scanner exited ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    return /ceTaskId=(\S+)/.exec(text)?.[1];
  } finally {
    try { fs.rmSync(scannerWork, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    if (cov.created) {
      try { fs.rmSync(path.join(absDir, 'coverage'), { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    }
  }
}

export function createSonarAdapter(cfg, { env = process.env, fetchImpl, spawnImpl } = {}) {
  if (cfg.sonar.mode === 'live') {
    const client = new SonarClient({ hostUrl: cfg.sonar.hostUrl, token: env.SONAR_TOKEN, organization: cfg.sonar.organization, projectKey: cfg.sonar.projectKey, fetchImpl });
    const branchAnalysis = Boolean(cfg.sonar.branchAnalysis);
    return {
      mode: 'live',
      async baseline({ dir, repoRoot, mainRepoRoot, subdir, branch, sync = false } = {}) {
        const qBranch = branchAnalysis ? branch : undefined;
        if (sync && !branchAnalysis && (repoRoot || dir)) {
          const ceTaskId = runScannerInDocker({
            dir: repoRoot || dir,
            branch: qBranch,
            hostUrl: cfg.sonar.hostUrl,
            organization: cfg.sonar.organization,
            projectKey: cfg.sonar.projectKey,
            branchAnalysis,
            mainRepoRoot: mainRepoRoot || repoRoot,
            subdir,
            env,
            spawnImpl,
          });
          await client.pollQualityGate({ ceTaskId, branch: qBranch, intervalMs: cfg.sonar.pollIntervalMs, timeoutMs: cfg.sonar.pollTimeoutMs });
        }
        const [issues, hotspots] = await Promise.all([client.issues({ branch: qBranch }), client.hotspots({ branch: qBranch })]);
        return scopeIssuesToSubdir([...issues, ...hotspots], subdir);
      },
      async analyze({ dir, repoRoot, mainRepoRoot, subdir, branch, baseIssues, targetIssueKeys }) {
        const scanDir = repoRoot || dir;
        const qBranch = branchAnalysis ? branch : undefined;
        const ceTaskId = runScannerInDocker({
          dir: scanDir,
          branch: qBranch,
          hostUrl: cfg.sonar.hostUrl,
          organization: cfg.sonar.organization,
          projectKey: cfg.sonar.projectKey,
          branchAnalysis,
          mainRepoRoot,
          subdir,
          env,
          spawnImpl,
        });
        const gate = await client.pollQualityGate({ ceTaskId, branch: qBranch, intervalMs: cfg.sonar.pollIntervalMs, timeoutMs: cfg.sonar.pollTimeoutMs });
        const head = scopeIssuesToSubdir([...await client.issues({ branch: qBranch }), ...await client.hotspots({ branch: qBranch })], subdir);
        const local = evaluateLocalGate({ baseIssues, headIssues: head, targetIssueKeys });
        const effectiveStatus = gate.status === 'NONE'
          ? local.status
          : (gate.status === 'OK' && local.status === 'ERROR' ? 'ERROR' : gate.status);
        return { ...gate, status: effectiveStatus, rawStatus: gate.status, stillOpen: local.stillOpen, resolved: local.resolved, newIssues: local.newIssues };
      },
    };
  }
  return {
    mode: 'offline',
    async baseline({ dir }) {
      return localRuleScan(dir);
    },
    async analyze({ dir, baseIssues, targetIssueKeys }) {
      return evaluateLocalGate({ baseIssues, headIssues: localRuleScan(dir), targetIssueKeys });
    },
  };
}
