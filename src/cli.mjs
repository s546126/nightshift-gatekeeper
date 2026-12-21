#!/usr/bin/env node
// nightshift start | resume | report | drill-sigkill
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { loadConfig, PROJECT_ROOT } from './config.mjs';
import { NightShift, pidAlive } from './workflow.mjs';
import { buildMorningReport } from './report/build-morning-report.mjs';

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

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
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
  },
});

const command = positionals[0];
if (values.help || !command) {
  process.stdout.write(USAGE);
  process.exit(command ? 0 : 2);
}

function configFor(runDir, { fromSaved }) {
  const saved = fromSaved ? JSON.parse(fs.readFileSync(path.join(runDir, 'run-config.json'), 'utf8')) : {};
  return loadConfig(process.env, {
    runDir,
    target: values.target ?? saved.target,
    epochId: saved.epochId,
    fixer: values.fixer ?? saved.fixer,
    sonarMode: values.sonar ?? saved.sonarMode,
    flakyRuns: values['flaky-runs'] ?? saved.flakyRuns,
    maxTries: values['max-tries'] ?? saved.maxTries,
    stepDelayMs: values['step-delay-ms'] ?? saved.stepDelayMs,
    mockFixerDelayMs: values['mock-fixer-delay-ms'] ?? saved.mockFixerDelayMs,
  });
}

const runDir = path.resolve(values['run-dir'] ?? path.join(PROJECT_ROOT, 'runs', 'current'));

function prepareResume() {
  const missing = ['run-config.json', 'checkpoint.json'].filter((name) => !fs.existsSync(path.join(runDir, name)));
  const cfg = configFor(runDir, { fromSaved: !missing.includes('run-config.json') });
  if (missing.length === 0) return { cfg, action: 'resume' };

  if (fs.existsSync(runDir)) {
    const pidFile = path.join(runDir, 'run.pid');
    const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : 0;
    if (Number.isSafeInteger(pid) && pid > 0 && pidAlive(pid)) throw new Error(`run is still alive in pid ${pid}`);
    const archive = fs.mkdtempSync(`${runDir}.incomplete-`);
    fs.renameSync(runDir, path.join(archive, 'run'));
    console.log(`[nightshift] preserved incomplete run in ${archive}`);
  }
  console.log(`[nightshift] cannot resume: missing ${missing.join(', ')}; restarting with start`);
  return { cfg, action: 'start' };
}

async function main() {
  switch (command) {
    case 'start':
    case 'resume': {
      const { cfg, action } = command === 'resume'
        ? prepareResume()
        : { cfg: configFor(runDir, { fromSaved: false }), action: 'start' };
      const ns = new NightShift(cfg);
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(path.join(runDir, 'run.pid'), `${process.pid}\n`);
      console.log(`[nightshift] ${action} epoch=${cfg.epochId} pid=${process.pid} fixer=${cfg.fixer} sonar=${ns.sonar.mode}`);
      const out = action === 'start' ? await ns.start() : await ns.resume();
      console.log(`[nightshift] ${action} finished: ${out.status}${out.alreadyDone ? ' (already done)' : ''}`);
      return out.status === 'succeeded' ? 0 : 1;
    }
    case 'report': {
      const res = buildMorningReport({ runDir, outDir: values.out ? path.resolve(values.out) : undefined });
      console.log(`[nightshift] report: ${res.html}\n[nightshift] briefing: ${res.script}`);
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
  console.error(`[nightshift] error: ${err.message}`);
  process.exit(1);
});
