#!/usr/bin/env node
// nightshift start | resume | report | drill-sigkill
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { loadConfig, PROJECT_ROOT } from './config.mjs';
import { NightShift, pidAlive } from './workflow.mjs';
import { buildMorningReport } from './report/build-morning-report.mjs';
import { artifactPath, confinedPath, inWorkspace, PathPolicyError, workspaceRoot } from './lib/confined-path.mjs';

const USAGE = `usage: node src/cli.mjs <command> [options]

commands
  start          start a new night-shift epoch in --run-dir
  resume         continue the run in --run-dir from its last Omega checkpoint
  report         (re)build reports/morning-report.html + morning-briefing-script.md
  drill-sigkill  run scripts/verify-sigkill-resume.mjs (real kill -9, then resume)

options
  --run-dir DIR            run directory (default runs/current)
  --target DIR             repository (sub)directory to patrol (default target-fixture)
  --fixer tirion|mock      repair agent (default tirion; mock = offline drill only)
  --sonar live|offline     gate source (default: live when SONAR_TOKEN + SONAR_PROJECT_KEY are set)
  --flaky-runs N           re-runs per stability check (default 10)
  --max-tries N            repair tries per ticket before escalation (default 2)
  --out DIR                report output directory (report command)
`;

const options = {
  'run-dir': { type: 'string' },
  target: { type: 'string' },
  fixer: { type: 'string' },
  sonar: { type: 'string' },
  'flaky-runs': { type: 'string' },
  'max-tries': { type: 'string' },
  'step-delay-ms': { type: 'string' },
  'mock-fixer-delay-ms': { type: 'string' },
  out: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

function readArguments() {
  try {
    return parseArgs({ allowPositionals: true, options });
  } catch {
    process.stderr.write('Invalid nightshift arguments; see --help\n');
    process.exit(2);
  }
}

const { values, positionals } = readArguments();
const command = positionals[0];
if (values.help || !command) {
  process.stdout.write(USAGE);
  process.exit(command ? 0 : 2);
}

function workspacePath(root, input, options) {
  if (typeof input !== 'string' || !input) throw new PathPolicyError('Invalid workspace path');
  return confinedPath(root, inWorkspace(root, PROJECT_ROOT, input), options);
}

function configFor(root, runDir, { fromSaved }) {
  const saved = fromSaved ? JSON.parse(fs.readFileSync(artifactPath(runDir, 'run-config.json'), 'utf8')) : {};
  const target = workspacePath(root, values.target ?? saved.target ?? process.env.NS_TARGET ?? path.join(PROJECT_ROOT, 'target-fixture'), { allowRoot: true });
  const relative = path.relative(runDir, target);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
    throw new PathPolicyError('The target cannot be inside the run directory');
  }
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new PathPolicyError('Expected an existing target directory');
  const cfg = loadConfig(process.env, {
    runDir,
    target,
    epochId: saved.epochId,
    fixer: values.fixer ?? saved.fixer,
    sonarMode: values.sonar ?? saved.sonarMode,
    flakyRuns: values['flaky-runs'] ?? saved.flakyRuns,
    maxTries: values['max-tries'] ?? saved.maxTries,
    stepDelayMs: values['step-delay-ms'] ?? saved.stepDelayMs,
    mockFixerDelayMs: values['mock-fixer-delay-ms'] ?? saved.mockFixerDelayMs,
  });
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(cfg.epochId)) throw new PathPolicyError('Invalid epoch identifier');
  return { ...cfg, workspaceRoot: root };
}

function prepareResume(root, runDir) {
  const missing = ['run-config.json', 'checkpoint.json'].filter((name) => !fs.existsSync(artifactPath(runDir, name)));
  const cfg = configFor(root, runDir, { fromSaved: !missing.includes('run-config.json') });
  if (missing.length === 0) return { cfg, action: 'resume' };

  if (fs.existsSync(runDir)) {
    const pidFile = artifactPath(runDir, 'run.pid');
    const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : 0;
    if (Number.isSafeInteger(pid) && pid > 0 && pidAlive(pid)) throw new PathPolicyError('Run is still alive');
    if (missing.length === 2 && !fs.existsSync(pidFile)
        && fs.readdirSync(runDir).some((name) => name !== 'events.jsonl')) {
      throw new PathPolicyError('Refusing to archive a nonempty directory without run metadata');
    }
    const archive = fs.mkdtempSync(confinedPath(root, `${runDir}.incomplete-`));
    fs.renameSync(runDir, artifactPath(archive, 'run'));
    console.log('[nightshift] preserved incomplete run in a sibling archive');
  }
  console.log(`[nightshift] cannot resume: missing ${missing.join(', ')}; restarting with start`);
  return { cfg, action: 'start' };
}

async function main() {
  const root = workspaceRoot(PROJECT_ROOT);
  const runDir = workspacePath(root, values['run-dir'] ?? path.join(root, 'runs', 'current'));
  switch (command) {
    case 'start':
    case 'resume': {
      const { cfg, action } = command === 'resume'
        ? prepareResume(root, runDir)
        : { cfg: configFor(root, runDir, { fromSaved: false }), action: 'start' };
      const ns = new NightShift(cfg);
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(artifactPath(runDir, 'run.pid'), `${process.pid}\n`);
      console.log(action === 'start' ? '[nightshift] start' : '[nightshift] resume');
      const out = action === 'start' ? await ns.start() : await ns.resume();
      const succeeded = out.status === 'succeeded';
      console.log(`[nightshift] ${action} finished: ${succeeded ? 'succeeded' : 'failed'}${out.alreadyDone ? ' (already done)' : ''}`);
      return succeeded ? 0 : 1;
    }
    case 'report': {
      const outDir = values.out === undefined ? undefined : workspacePath(root, values.out);
      buildMorningReport({ runDir, outDir });
      console.log('[nightshift] morning report and briefing written');
      return 0;
    }
    case 'drill-sigkill': {
      const r = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'scripts', 'verify-sigkill-resume.mjs'), ...process.argv.slice(3)], { stdio: 'inherit' });
      return r.status ?? 1;
    }
    default:
      process.stderr.write(USAGE);
      return 2;
  }
}

main().then((code) => process.exit(code), (err) => {
  console.error(err instanceof PathPolicyError ? `[nightshift] ${err.message}` : '[nightshift] command failed');
  process.exit(1);
});
