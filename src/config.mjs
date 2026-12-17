// Runtime configuration. Only names and non-secret values are ever logged.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

export function epochId(date = new Date()) {
  return `ep-${date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
}

/**
 * @param {Record<string,string|undefined>} env
 * @param {Partial<object>} overrides
 */
export function loadConfig(env = process.env, overrides = {}) {
  const sonarLive = Boolean(env.SONAR_TOKEN && env.SONAR_PROJECT_KEY);
  const cfg = {
    target: path.resolve(overrides.target ?? env.NS_TARGET ?? path.join(PROJECT_ROOT, 'target-fixture')),
    runDir: path.resolve(overrides.runDir ?? env.NS_RUN_DIR ?? path.join(PROJECT_ROOT, 'runs', 'current')),
    epochId: overrides.epochId ?? env.NS_EPOCH_ID ?? epochId(),
    fixer: overrides.fixer ?? env.NS_FIXER ?? 'tirion', // tirion | mock
    tirionBin: env.NS_TIRION_BIN ?? 'tirion',
    tirionEnvAllow: (env.NS_TIRION_ENV_ALLOW ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    fixTimeoutMs: int(env.NS_FIX_TIMEOUT_MS, 20 * 60_000),
    maxTries: int(overrides.maxTries ?? env.NS_FIX_MAX_TRIES, 2),
    flakyRuns: int(overrides.flakyRuns ?? env.NS_FLAKY_RUNS, 10),
    stepDelayMs: int(overrides.stepDelayMs ?? env.NS_STEP_DELAY_MS, 0),
    mockFixerDelayMs: int(overrides.mockFixerDelayMs ?? env.NS_MOCK_FIXER_DELAY_MS, 0),
    fixtureEnv: { FIXTURE_FLAKY_CLOCK: env.FIXTURE_FLAKY_CLOCK ?? '1', FIXTURE_FLAKY_RACE: env.FIXTURE_FLAKY_RACE ?? '1' },
    testCommand: (env.NS_TEST_COMMAND ?? 'node --test test/*.test.js').split(' '),
    openPr: env.NS_OPEN_PR === '1',
    sonar: {
      mode: overrides.sonarMode ?? (env.NS_SONAR_MODE || (sonarLive ? 'live' : 'offline')),
      hostUrl: env.SONAR_HOST_URL ?? 'https://sonarcloud.io',
      organization: env.SONAR_ORGANIZATION ?? '',
      projectKey: env.SONAR_PROJECT_KEY ?? '',
      tokenPresent: Boolean(env.SONAR_TOKEN),
      pollIntervalMs: int(env.NS_SONAR_POLL_MS, 5_000),
      branchAnalysis: overrides.sonarBranchAnalysis ?? (env.NS_SONAR_BRANCH_ANALYSIS === '1'),
      pollTimeoutMs: int(env.NS_SONAR_POLL_TIMEOUT_MS, 10 * 60_000),
    },
  };
  return cfg;
}

/** A redacted copy safe to write into run artifacts and reports. */
export function publicConfig(cfg) {
  return {
    epochId: cfg.epochId,
    fixer: cfg.fixer,
    maxTries: cfg.maxTries,
    flakyRuns: cfg.flakyRuns,
    sonarMode: cfg.sonar.mode,
    sonarProject: cfg.sonar.projectKey || null,
    target: path.basename(cfg.target),
  };
}
