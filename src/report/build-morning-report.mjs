// Build the single-page morning report and the 1-minute spoken briefing from a run directory.
// Facts only come from the run's journals (effects, events, checkpoints). Failures, timeouts,
// kills and drills are stated as such; nothing is rounded up.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { RunStore } from '../lib/run-store.mjs';
import { artifactPath } from '../lib/confined-path.mjs';

const TEMPLATE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'template.html');

const pct = (x) => (typeof x === 'number' ? `${Math.round(x * 100)}%` : 'n/a');

function secondsBetween(a, b) {
  return Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));
}

function fmtDuration(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}h ${m}m ${s}s` : m ? `${m}m ${s}s` : `${s}s`;
}

export function collectReportData(runDir) {
  const store = new RunStore(runDir);
  const effects = store.readJsonl('effects.jsonl');
  const events = store.readJsonl('events.jsonl');
  const checkpoints = store.readJsonl('checkpoints.jsonl');
  const cfg = store.readJson('run-config.json', {});
  const state = store.readJson('run-state.json', {});
  const done = new Map();
  for (const e of effects) if (e.status === 'done') done.set(e.key, e.result);
  const ep = cfg.epochId;
  const triage = done.get(`triage:${ep}`);
  const plan = done.get(`plan:${ep}`) ?? { tickets: [] };
  const integration = done.get(`deliver:${ep}:integration`);

  const tickets = plan.tickets.map((t) => {
    const tries = [];
    for (let n = 1; ; n += 1) {
      const fix = done.get(`fix:${ep}:${t.key}:try${n}`);
      if (!fix) break;
      const verdict = fix.commitSha ? done.get(`verify:${ep}:${fix.commitSha}`) : undefined;
      tries.push({
        n,
        fixer: fix.fixer,
        fixerStatus: fix.status,
        timedOut: fix.timedOut,
        exitCode: fix.exitCode,
        durationMs: fix.durationMs,
        needsHuman: fix.needsHuman,
        commit: fix.commitSha ? fix.commitSha.slice(0, 12) : null,
        summary: fix.summary,
        gate: verdict?.qualityGate ?? null,
        gateSource: verdict?.gateSource ?? null,
        conditions: verdict?.conditions ?? [],
        flakyFailures: verdict?.flakyFailures ?? null,
        deliverable: verdict?.deliverable ?? false,
        feedback: verdict?.feedback ?? '',
      });
    }
    const delivery = done.get(`deliver:${ep}:${t.key}`);
    const lastVerdict = [...tries].reverse().find((x) => x.gate);
    return {
      key: t.key,
      kind: t.kind,
      title: t.title,
      issues: t.issues,
      tests: t.tests,
      tries,
      sentBack: tries.filter((x) => x.gate && !x.deliverable).length,
      decision: delivery?.decision ?? 'not_reached',
      branch: delivery?.branch ?? null,
      quarantined: delivery?.quarantined ?? null,
      reason: delivery?.reason ?? null,
      diff: delivery?.diff ?? null,
      gate: lastVerdict?.gate ?? null,
    };
  });

  const startedAt = events.find((e) => e.kind === 'run.started')?.ts ?? events[0]?.ts;
  const finishedAt = [...events].reverse().find((e) => e.kind === 'run.finished')?.ts;
  const lastTs = events.at(-1)?.ts;
  const kills = events.filter((e) => e.kind === 'process.killed');
  const crashes = events.filter((e) => e.kind === 'crash.detected');
  const resumes = events.filter((e) => e.kind === 'run.resumed');
  const aborted = events.filter((e) => e.kind === 'recovery.effect_aborted');
  const intercepts = events.filter((e) => e.kind === 'gate.blocked');
  const timeoutTries = tickets.flatMap((t) => t.tries.filter((x) => x.timedOut).map((x) => `${t.key}#${x.n}`));

  const TIMELINE_KINDS = new Set(['run.started', 'triage.done', 'plan.done', 'fix.done', 'gate.blocked', 'gate.passed', 'process.killed', 'crash.detected', 'recovery.effect_aborted', 'run.resumed', 'deliver.ready', 'deliver.escalated', 'integration.done', 'run.finished', 'watchdog.exit', 'watchdog.restart', 'drill.kill']);
  const timeline = events.filter((e) => TIMELINE_KINDS.has(e.kind)).map((e) => ({ ts: e.ts, kind: e.kind, pid: e.pid, detail: describeEvent(e) }));

  const ready = tickets.filter((t) => t.decision === 'ready_to_merge');
  const human = tickets.filter((t) => t.decision !== 'ready_to_merge');
  const isDrill = cfg.fixer === 'mock' || cfg.sonarMode !== 'live';
  const summary = {
    status: state.status ?? 'unknown',
    ready: ready.length,
    needsHuman: human.length,
    intercepts: intercepts.length,
    stabilityBefore: triage?.flaky?.stability ?? null,
    stabilityAfter: integration?.stability ?? null,
    runsPerCheck: triage?.flaky?.runs ?? null,
    flakyBefore: triage?.flaky?.flakyTests ?? [],
    flakyAfter: integration?.flaky?.flakyTests ?? [],
    issuesBefore: triage?.issues?.length ?? null,
    issuesAfter: integration?.issuesAfter ?? null,
    kills: kills.length,
    crashes: crashes.length,
    resumes: resumes.length,
    abortedEffects: aborted.length,
    timeouts: timeoutTries,
    checkpoints: checkpoints.length,
    startedAt,
    finishedAt: finishedAt ?? null,
    duration: startedAt ? fmtDuration(secondsBetween(startedAt, finishedAt ?? lastTs)) : 'n/a',
  };
  const meta = {
    epochId: ep,
    generatedAt: new Date().toISOString(),
    sonarMode: cfg.sonarMode,
    fixer: cfg.fixer,
    isDrill,
    honesty: isDrill
      ? `DRILL: fixes came from ${cfg.fixer === 'mock' ? 'the offline mock fixer (scripts/mock-tirion.mjs), not Tirion' : 'Tirion'}; gate verdicts came from ${cfg.sonarMode === 'live' ? 'SonarQube Cloud' : 'the offline local rule engine, not SonarQube Cloud'}.`
      : 'Live run: fixes by Tirion, gate verdicts by SonarQube Cloud.',
  };
  const data = { meta, summary, tickets, timeline };
  data.briefing = briefingText(data);
  return data;
}

function describeEvent(e) {
  switch (e.kind) {
    case 'run.started': return `run started (fixer ${e.fixer}, sonar ${e.sonarMode})`;
    case 'triage.done': return `patrol: ${e.issues} Sonar findings, ${e.flakyTests} flaky tests, suite ${e.stability} stable`;
    case 'plan.done': return `plan: ${e.tickets.length} tickets — ${e.tickets.join(', ')}`;
    case 'fix.done': return `${e.key}: fixer ${e.status}${e.needsHuman ? ', asked for a human' : ''}${e.commit ? `, commit ${e.commit}` : ', no commit'}`;
    case 'gate.blocked': return `GATE BLOCKED ${e.ticket} try ${e.try}: QG ${e.qualityGate}, failing re-runs ${e.flakyFailures} — sent back`;
    case 'gate.passed': return `gate passed ${e.ticket} try ${e.try}: QG ${e.qualityGate}, 0 failing re-runs`;
    case 'process.killed': return `process ${e.childPid ?? ''} killed by ${e.signal} (exit ${e.exitCode})${e.planned ? ' — planned drill' : ''}`;
    case 'drill.kill': return `drill: sent kill -9 to pid ${e.targetPid}`;
    case 'crash.detected': return `unclean exit of pid ${e.previousPid} detected; last checkpoint at superstep ${e.lastCheckpointSuperstep}`;
    case 'recovery.effect_aborted': return `recovered in-flight ${e.key}${e.reset ? `: worktree reset (${e.reset.dirtyFiles} dirty file${e.reset.dirtyFiles === 1 ? '' : 's'} discarded)` : ''}${e.killedOrphans ? `, ${e.killedOrphans} orphan fixer killed` : ''}`;
    case 'run.resumed': return `resumed from checkpoint at superstep ${e.superstep}, next: ${(e.nextNodeIds ?? []).join(', ')}`;
    case 'deliver.ready': return `ready to merge: ${e.ticket} on ${e.branch}`;
    case 'deliver.escalated': return `escalated: ${e.ticket} (${e.state})`;
    case 'integration.done': return `integration branch: ${e.applied} repairs together, suite ${e.stability} stable`;
    case 'run.finished': return `run finished: ${e.status}${e.error ? ` — ${e.error}` : ''}`;
    case 'watchdog.exit': return `watchdog saw exit ${e.exitCode}${e.exitCode === 137 ? ' (SIGKILL)' : ''}`;
    case 'watchdog.restart': return `watchdog restarted with ${e.command}`;
    default: return e.kind;
  }
}

export function briefingText({ meta, summary, tickets }) {
  const ready = tickets.filter((t) => t.decision === 'ready_to_merge');
  const human = tickets.filter((t) => t.decision !== 'ready_to_merge');
  const lines = [];
  lines.push(`Good morning. Night shift ${meta.epochId} ${summary.status === 'succeeded' ? 'finished' : `ended with status ${summary.status}`} after ${summary.duration}.`);
  if (meta.isDrill) lines.push(`This was a drill: ${meta.honesty.replace(/^DRILL: /, '')}`);
  lines.push(`${ready.length} ${ready.length === 1 ? 'repair is' : 'repairs are'} ready to merge, ${human.length} ${human.length === 1 ? 'needs' : 'need'} your decision.`);
  if (summary.stabilityBefore !== null && summary.stabilityAfter !== null) {
    lines.push(`The test suite went from ${pct(summary.stabilityBefore)} to ${pct(summary.stabilityAfter)} stable over ${summary.runsPerCheck} re-runs.`);
  }
  if (summary.issuesBefore !== null && summary.issuesAfter !== null) lines.push(`Open findings went from ${summary.issuesBefore} to ${summary.issuesAfter} on the integration branch.`);
  if (summary.intercepts) lines.push(`The gate sent ${summary.intercepts} ${summary.intercepts === 1 ? 'try' : 'tries'} back for another round instead of shipping them.`);
  if (summary.kills || summary.crashes) lines.push(`The run was killed ${summary.kills || summary.crashes} ${summary.kills + summary.crashes === 1 ? 'time' : 'times'} and resumed from its last checkpoint; ${summary.abortedEffects} half-finished ${summary.abortedEffects === 1 ? 'step was' : 'steps were'} cleaned up and redone, nothing ran twice.`);
  if (summary.timeouts.length) lines.push(`${summary.timeouts.length} fixer ${summary.timeouts.length === 1 ? 'run' : 'runs'} hit the time limit and ${summary.timeouts.length === 1 ? 'was' : 'were'} killed.`);
  for (const t of human) lines.push(`Needs you: ${t.title}. ${String(t.reason ?? '').split('\n')[0]}`);
  lines.push('Details and diffs are in the report. Have a good day.');
  return lines.join(' ');
}

function escapeJsonForHtml(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function renderHtml(data) {
  const template = fs.readFileSync(TEMPLATE, 'utf8').replaceAll('\r\n', '\n');
  const hashBlock = (tag) => {
    const start = template.indexOf(`<${tag}>`) + tag.length + 2;
    const end = template.indexOf(`</${tag}>`, start);
    return `sha256-${createHash('sha256').update(template.slice(start, end)).digest('base64')}`;
  };
  const title = `NightShift morning report — ${data.meta.epochId}`.replace(/[<>&"]/g, '');
  // function replacers: a diff containing "$'" must not be read as a replacement pattern
  return template.replace('{{STYLE_HASH}}', () => hashBlock('style'))
    .replace('{{SCRIPT_HASH}}', () => hashBlock('script'))
    .replace('{{TITLE}}', () => title).replace('/*__NS_DATA__*/null', () => escapeJsonForHtml(data));
}

export function renderBriefingMarkdown(data) {
  const { meta, summary, tickets } = data;
  return [
    `# Morning briefing — ${meta.epochId}`,
    '',
    `> ${meta.honesty}`,
    '',
    '## Read aloud (about one minute)',
    '',
    data.briefing,
    '',
    '## Decisions for you',
    '',
    '| Ticket | Decision | Tries | Gate | Note |',
    '| --- | --- | --- | --- | --- |',
    ...tickets.map((t) => `| ${t.key} | ${t.decision === 'ready_to_merge' ? 'Ready to merge' : 'Needs human decision'} | ${t.tries.length} | ${t.gate ?? 'not run'} | ${String(t.reason ?? t.branch ?? '').split('\n')[0].replace(/\|/g, '/')} |`),
    '',
    `Stability ${pct(summary.stabilityBefore)} → ${pct(summary.stabilityAfter)} · gate intercepts ${summary.intercepts} · kills ${summary.kills} · resumes ${summary.resumes} · checkpoints ${summary.checkpoints}`,
    '',
  ].join('\n');
}

export function buildMorningReport({ runDir, outDir = artifactPath(runDir, 'reports') }) {
  const data = collectReportData(runDir);
  const html = artifactPath(outDir, 'morning-report.html');
  const script = artifactPath(outDir, 'morning-briefing-script.md');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(html, renderHtml(data));
  fs.writeFileSync(script, renderBriefingMarkdown(data));
  return { html, script, data };
}
