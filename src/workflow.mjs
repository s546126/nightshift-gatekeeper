// NightShift Gatekeeper on Future AGI Omega.
//
// Six supersteps run as Omega tool nodes in an AgentWorkflowRunner:
//   patrol_triage -> plan_remediation -> tirion_fix <-> sonar_qg_verify -> deliver_or_escalate -> morning_report
// with a native Omega loop edge sending red tickets from sonar_qg_verify back to tirion_fix.
//
// Crash safety, two layers:
//  1. Omega checkpoints. Every `workflow.checkpointed` event is written atomically
//     (checkpoint.json.tmp -> fsync -> renameSync checkpoint.json) and appended to
//     checkpoints.jsonl. `resume` hands the last one to runner.resume(), so finished
//     supersteps are never scheduled again.
//  2. Idempotency keys. Each side effect inside a node goes through EffectLedger.once() with a
//     key (triage:<epoch>, plan:<epoch>, fix:<epoch>:<ticket>:try<n>, verify:<epoch>:<sha>,
//     deliver:<epoch>:<ticket>, report:<epoch>). If the process dies inside a node, the
//     re-run node replays finished effects from effects.jsonl and redoes only the one that
//     was in flight, after recovery has reset its worktree to the sha it started from.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineTool, defineWorkflow, inputStep, outputStep, toolStep, workflowEdge, workflowLoopEdge } from '@future-agi/omega-core';
import { RunStore, EffectLedger, isoNow } from './lib/run-store.mjs';
import { publicConfig } from './config.mjs';
import { createSonarAdapter } from './tools/sonar-client.mjs';
import { detectFlaky, percent } from './tools/flaky-detector.mjs';
import { runFixer, killOrphanFixers, fixMarker } from './tools/tirion-worker.mjs';
import * as gk from './tools/gatekeeper-git.mjs';
import { planRemediation } from './planner.mjs';
import { buildMorningReport } from './report/build-morning-report.mjs';
import { artifactPath, confinedPath } from './lib/confined-path.mjs';

export const SUPERSTEPS = ['patrol_triage', 'plan_remediation', 'tirion_fix', 'sonar_qg_verify', 'deliver_or_escalate', 'morning_report'];
export const WORKFLOW_ID = 'nightshift-gatekeeper';

export const keys = {
  triage: (e) => `triage:${e}`,
  plan: (e) => `plan:${e}`,
  fix: (e, t, n) => `fix:${e}:${t}:try${n}`,
  verify: (e, sha) => `verify:${e}:${sha}`,
  deliver: (e, t) => `deliver:${e}:${t}`,
  report: (e) => `report:${e}`,
};

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export class NightShift {
  constructor(cfg, { env = process.env, fetchImpl } = {}) {
    this.cfg = cfg;
    this.store = new RunStore(cfg.runDir);
    this.ledger = new EffectLedger(this.store);
    this.sonar = createSonarAdapter(cfg, { env, fetchImpl });
    this.wtRoot = this.store.file('worktrees');
  }

  log(kind, fields = {}) {
    this.store.event(kind, fields);
  }

  /* -------------------------------------------------------------- helpers */

  target() {
    if (!this._target) {
      const target = gk.locateTarget(this.cfg.target);
      if (this.cfg.workspaceRoot) confinedPath(this.cfg.workspaceRoot, target.repoRoot, { allowRoot: true });
      this._target = target;
    }
    return this._target;
  }

  workDirOf(wtDir) {
    const { subdir } = this.target();
    return subdir ? artifactPath(wtDir, subdir) : wtDir;
  }

  wtDirOf(ticketKey) {
    return this.store.file(path.join('worktrees', ticketKey));
  }

  async flaky(cwd) {
    return detectFlaky({ cwd, runs: this.cfg.flakyRuns, command: this.cfg.testCommand, env: this.cfg.fixtureEnv });
  }

  triage() {
    return this.ledger.result(keys.triage(this.cfg.epochId));
  }

  plan() {
    return this.ledger.result(keys.plan(this.cfg.epochId)) ?? { tickets: [] };
  }

  /** Every try of a ticket recorded so far: [{ n, fix, verdict }]. */
  triesOf(ticketKey) {
    const e = this.cfg.epochId;
    const out = [];
    for (let n = 1; n <= this.cfg.maxTries; n += 1) {
      const fix = this.ledger.result(keys.fix(e, ticketKey, n));
      if (!fix) break;
      const verdict = fix.commitSha ? this.ledger.result(keys.verify(e, fix.commitSha)) : undefined;
      out.push({ n, fix, verdict });
    }
    return out;
  }

  /** settled = green, declined by the fixer, or out of tries. */
  ticketState(ticketKey) {
    const tries = this.triesOf(ticketKey);
    const last = tries.at(-1);
    if (!last) return { state: 'pending', tries };
    if (last.fix.needsHuman || (!last.fix.commitSha && last.fix.status === 'succeeded')) return { state: 'needs_human', tries };
    if (last.verdict?.deliverable) return { state: 'green', tries };
    if (last.fix.commitSha && !last.verdict) return { state: 'awaiting_verify', tries };
    if (tries.length >= this.cfg.maxTries) return { state: 'exhausted', tries };
    return { state: 'red', tries };
  }

  async pace() {
    if (this.cfg.stepDelayMs > 0) await sleep(this.cfg.stepDelayMs);
  }

  /* -------------------------------------------------------------- supersteps */

  async patrolTriage() {
    const { cfg } = this;
    return this.ledger.once(keys.triage(cfg.epochId), async () => {
      const { repoRoot, subdir } = this.target();
      const baseSha = gk.headSha(repoRoot);
      const issues = await this.sonar.baseline({ dir: cfg.target, repoRoot, mainRepoRoot: repoRoot, subdir, branch: undefined, sync: true });
      const flaky = await this.flaky(cfg.target);
      this.log('triage.done', { issues: issues.length, flakyTests: flaky.flakyTests.length, stability: percent(flaky.stability) });
      return { baseSha, subdir, sonarMode: this.sonar.mode, issues, flaky, at: isoNow() };
    });
  }

  async planRemediation() {
    const { cfg } = this;
    return this.ledger.once(keys.plan(cfg.epochId), async () => {
      const t = this.triage();
      const tickets = planRemediation({ issues: t.issues, flaky: t.flaky });
      this.log('plan.done', { tickets: tickets.map((x) => x.key) });
      return { tickets, at: isoNow() };
    });
  }

  async tirionFix() {
    const { cfg } = this;
    const { baseSha } = this.triage();
    const { repoRoot } = this.target();
    const worked = [];
    for (const ticket of this.plan().tickets) {
      const st = this.ticketState(ticket.key);
      if (!['pending', 'red'].includes(st.state)) continue;
      const n = st.tries.length + 1;
      const last = st.tries.at(-1);
      const wtDir = this.wtDirOf(ticket.key);
      const branch = gk.branchFor(cfg.epochId, ticket.key);
      const key = keys.fix(cfg.epochId, ticket.key, n);
      const startSha = last?.fix.commitSha ?? baseSha;
      const feedback = last?.verdict ? last.verdict.feedback : undefined;
      await this.ledger.once(key, async () => {
        gk.ensureWorktree({ repoRoot, wtDir, branch, startSha: baseSha });
        gk.resetWorktree(wtDir, startSha);
        const outcome = await runFixer({ cfg, ticket, tryN: n, workDir: this.workDirOf(wtDir), feedback, idempotencyKey: key, log: (k, f) => this.log(k, f) });
        const commitSha = outcome.needsHuman ? null : gk.commitAll(wtDir, `nightshift(${ticket.key}): repair try ${n}\n\n${ticket.title}\nFixer: ${outcome.fixer}`);
        if (outcome.needsHuman || !commitSha) gk.resetWorktree(wtDir, startSha);
        this.log('fix.done', { key, status: outcome.status, commit: commitSha?.slice(0, 12) ?? null, needsHuman: Boolean(outcome.needsHuman) });
        return { ...outcome, ticket: ticket.key, try: n, branch, startSha, commitSha, at: isoNow() };
      }, { ticket: ticket.key, try: n, wtDir, startSha, marker: fixMarker(key) });
      worked.push(`${ticket.key}#${n}`);
      await this.pace();
    }
    return { worked };
  }

  async sonarQgVerify() {
    const { cfg } = this;
    const t = this.triage();
    for (const ticket of this.plan().tickets) {
      const st = this.ticketState(ticket.key);
      if (st.state !== 'awaiting_verify') continue;
      const last = st.tries.at(-1);
      const wtDir = this.wtDirOf(ticket.key);
      await this.ledger.once(keys.verify(cfg.epochId, last.fix.commitSha), async () => {
        gk.ensureWorktree({ repoRoot: this.target().repoRoot, wtDir, branch: last.fix.branch, startSha: t.baseSha });
        gk.resetWorktree(wtDir, last.fix.commitSha);
        const workDir = this.workDirOf(wtDir);
        const flaky = await this.flaky(workDir);
        const targetIssueKeys = ticket.issues.map((i) => i.key);
        const gate = await this.sonar.analyze({ dir: workDir, repoRoot: wtDir, mainRepoRoot: this.target().repoRoot, subdir: t.subdir, branch: last.fix.branch, baseIssues: t.issues, targetIssueKeys });
        // Flakes that pre-date this ticket and belong to other tickets are tracked, not blamed here.
        const foreign = new Set(t.flaky.flakyTests.filter((name) => !ticket.tests.includes(name)));
        const ownFailures = Object.entries(flaky.perTest).filter(([name, s]) => s.fail > 0 && !foreign.has(name));
        const ownFailingRuns = ownFailures.length ? Math.max(...ownFailures.map(([, s]) => s.fail)) : 0;
        const verdict = {
          qualityGate: gate.status,
          gateSource: gate.source,
          conditions: gate.conditions,
          flakyFailures: ownFailingRuns,
          testsPass: ownFailures.length === 0,
          stability: flaky.stability,
          flakyTests: flaky.flakyTests,
          foreignFlaky: [...foreign],
          resolved: gate.resolved ?? [],
          stillOpen: gate.stillOpen ?? [],
          newIssues: gate.newIssues ?? [],
        };
        verdict.deliverable = gk.isDeliverable(verdict);
        const reasons = [];
        if (verdict.qualityGate !== 'OK') reasons.push(`Quality Gate ${verdict.qualityGate}: ${gate.conditions.filter((c) => c.status !== 'OK').map((c) => `${c.metric}=${c.actual}`).join(', ')}`);
        for (const i of verdict.stillOpen) reasons.push(`still open: ${i.rule} ${i.file}:${i.line} ${i.message}`);
        for (const i of verdict.newIssues) reasons.push(`new issue: ${i.rule} ${i.file}:${i.line} ${i.message}`);
        for (const [name, s] of ownFailures) reasons.push(`test "${name}" failed ${s.fail}/${flaky.runs} re-runs`);
        verdict.feedback = reasons.join('\n');
        this.log(verdict.deliverable ? 'gate.passed' : 'gate.blocked', { ticket: ticket.key, try: last.n, qualityGate: verdict.qualityGate, flakyFailures: verdict.flakyFailures, reasons: reasons.slice(0, 5) });
        return { ...verdict, ticket: ticket.key, try: last.n, commitSha: last.fix.commitSha, at: isoNow() };
      }, { ticket: ticket.key, try: last.n });
      await this.pace();
    }
    const states = this.plan().tickets.map((tk) => ({ key: tk.key, state: this.ticketState(tk.key).state }));
    const allSettled = states.every((s) => ['green', 'needs_human', 'exhausted'].includes(s.state));
    return { allSettled, states };
  }

  async deliverOrEscalate() {
    const { cfg } = this;
    const t = this.triage();
    const { repoRoot, subdir } = this.target();
    const outDir = this.store.file('deliveries');
    fs.mkdirSync(outDir, { recursive: true });
    const results = [];
    for (const ticket of this.plan().tickets) {
      const st = this.ticketState(ticket.key);
      const r = await this.ledger.once(keys.deliver(cfg.epochId, ticket.key), async () => {
        const branch = gk.branchFor(cfg.epochId, ticket.key);
        const last = st.tries.at(-1);
        if (st.state === 'green') {
          gk.assertDeliverable(last.verdict);
          const diff = gk.diffBetween(repoRoot, t.baseSha, last.fix.commitSha, { subdir });
          const body = [`# ${ticket.title}`, '', `Ticket \`${ticket.key}\`, ${st.tries.length} tr${st.tries.length === 1 ? 'y' : 'ies'}, Quality Gate **${last.verdict.qualityGate}** (${last.verdict.gateSource}), re-runs ${percent(last.verdict.stability)} stable on this branch.`, '', '## Resolved', ...last.verdict.resolved.map((i) => `- ${i.rule} ${i.file}:${i.line} — ${i.message}`), ...ticket.tests.map((x) => `- flaky test: ${x}`), '', '## Diff', '```diff', diff, '```'].join('\n');
          const bodyFile = artifactPath(outDir, `${ticket.key}.pr.md`);
          fs.writeFileSync(bodyFile, `${body}\n`);
          let pr = { opened: false, reason: 'NS_OPEN_PR not set: branch kept for review' };
          if (cfg.openPr) pr = gk.openDraftPr({ repoRoot, branch, title: `nightshift: ${ticket.title}`, bodyFile, verdict: last.verdict });
          this.log('deliver.ready', { ticket: ticket.key, branch });
          return { ticket: ticket.key, decision: 'ready_to_merge', branch, commitSha: last.fix.commitSha, prDraft: path.relative(cfg.runDir, bodyFile), pr, diff };
        }
        // Red, exhausted or declined: never delivered.
        const lastCommit = [...st.tries].reverse().find((x) => x.fix.commitSha)?.fix.commitSha;
        const quarantined = lastCommit ? gk.quarantineBranch(repoRoot, branch, gk.quarantineBranchFor(cfg.epochId, ticket.key)) : null;
        const lastVerdict = [...st.tries].reverse().find((x) => x.verdict)?.verdict;
        const lastTry = last ? `try ${last.n}: fixer ${last.fix.status}${last.fix.timedOut ? ' (timed out, killed)' : ''}${last.verdict ? `, Quality Gate ${last.verdict.qualityGate}, ${last.verdict.flakyFailures} failing re-runs` : ', not verified'}` : '';
        const reason = st.state === 'needs_human'
          ? `Fixer asked for a human: ${last?.fix.needsHuman ?? 'it made no change'}`
          : st.state === 'pending' ? 'No repair was attempted before the run ended.'
            : `Still red after ${st.tries.length} tr${st.tries.length === 1 ? 'y' : 'ies'} (last ${lastTry}).${lastVerdict?.feedback ? `\nLast gate verdict:\n${lastVerdict.feedback}` : ''}${last?.fix.stderrTail ? `\nFixer stderr:\n${last.fix.stderrTail}` : ''}`;
        const postmortem = [`# Escalation: ${ticket.title}`, '', `State: **${st.state}**`, '', '## Why it was not delivered', reason, '', '## Tries', ...st.tries.map((x) => `- try ${x.n}: fixer ${x.fix.status}${x.fix.timedOut ? ' (timed out, killed)' : ''}, commit ${x.fix.commitSha?.slice(0, 12) ?? 'none'}, gate ${x.verdict?.qualityGate ?? 'not run'}, failing re-runs ${x.verdict?.flakyFailures ?? 'n/a'}`), '', '## Findings', ...ticket.issues.map((i) => `- ${i.rule} ${i.severity} ${i.file}:${i.line} — ${i.message}`), ...ticket.tests.map((x) => `- flaky test: ${x}`)].join('\n');
        const file = artifactPath(outDir, `${ticket.key}.postmortem.md`);
        fs.writeFileSync(file, `${postmortem}\n`);
        this.log('deliver.escalated', { ticket: ticket.key, state: st.state });
        return { ticket: ticket.key, decision: 'needs_human', state: st.state, reason, quarantined, postmortem: path.relative(cfg.runDir, file) };
      });
      results.push(r);
    }
    // Integration check: all green repairs together, re-run N times. This is the headline number.
    const integration = await this.ledger.once(keys.deliver(cfg.epochId, 'integration'), async () => {
      const green = results.filter((r) => r.decision === 'ready_to_merge');
      const wtDir = this.wtDirOf('_integration');
      gk.ensureWorktree({ repoRoot, wtDir, branch: gk.branchFor(cfg.epochId, 'integration'), startSha: t.baseSha });
      gk.resetWorktree(wtDir, t.baseSha);
      const applied = [];
      for (const r of green) {
        const pick = gk.tryGit(wtDir, [...gk.BOT_IDENTITY, 'cherry-pick', `${t.baseSha}..${r.commitSha}`]);
        if (!pick.ok) {
          gk.tryGit(wtDir, ['cherry-pick', '--abort']);
          applied.push({ ticket: r.ticket, ok: false });
        } else applied.push({ ticket: r.ticket, ok: true });
      }
      const flaky = await this.flaky(this.workDirOf(wtDir));
      const issuesAfter = await this.sonar.baseline({ dir: this.workDirOf(wtDir), repoRoot: wtDir, mainRepoRoot: repoRoot, subdir: t.subdir, sync: true });
      this.log('integration.done', { stability: percent(flaky.stability), applied: applied.length });
      return { applied, headSha: gk.headSha(wtDir), stability: flaky.stability, flaky, issuesAfter: issuesAfter.length, issuesAfterList: issuesAfter };
    });
    return { delivered: results.filter((r) => r.decision === 'ready_to_merge').length, escalated: results.filter((r) => r.decision !== 'ready_to_merge').length, integrationStability: integration.stability };
  }

  async morningReport() {
    return this.ledger.once(keys.report(this.cfg.epochId), async () => this.writeReport());
  }

  writeReport(outDir = this.store.file('reports')) {
    const res = buildMorningReport({ runDir: this.cfg.runDir, outDir });
    this.log('report.written', { files: [path.relative(this.cfg.runDir, res.html), path.relative(this.cfg.runDir, res.script)] });
    return { html: path.relative(this.cfg.runDir, res.html), script: path.relative(this.cfg.runDir, res.script) };
  }

  /* -------------------------------------------------------------- Omega graph */

  buildWorkflow() {
    const body = {
      patrol_triage: () => this.patrolTriage().then((r) => ({ issues: r.issues.length, flakyTests: r.flaky.flakyTests, stability: r.flaky.stability })),
      plan_remediation: () => this.planRemediation().then((r) => ({ tickets: r.tickets.map((x) => x.key) })),
      tirion_fix: () => this.tirionFix(),
      sonar_qg_verify: () => this.sonarQgVerify(),
      deliver_or_escalate: () => this.deliverOrEscalate(),
      morning_report: () => this.morningReport(),
    };
    const tools = SUPERSTEPS.map((name) => defineTool({
      name,
      description: `NightShift superstep ${name}`,
      inputSchema: { type: 'object' },
      mutating: true,
      annotations: { idempotent: true },
      execute: async () => {
        await this.pace();
        const out = await body[name]();
        await this.pace();
        return out;
      },
    }));
    const registry = new ToolRegistry();
    for (const tool of tools) registry.register(tool);
    const runtime = new OmegaRuntime({ tools: registry });
    const steps = [inputStep('input'), ...tools.map((tool) => toolStep(tool.name, tool)), outputStep('final')];
    const edges = [
      workflowEdge('input', 'patrol_triage'),
      workflowEdge('patrol_triage', 'plan_remediation'),
      workflowEdge('plan_remediation', 'tirion_fix'),
      workflowEdge('tirion_fix', 'sonar_qg_verify'),
      workflowLoopEdge('sonar_qg_verify', 'tirion_fix', { until: { path: 'output.content.allSettled', equals: true }, maxPasses: this.cfg.maxTries + 1 }),
      workflowEdge('sonar_qg_verify', 'deliver_or_escalate'),
      workflowEdge('deliver_or_escalate', 'morning_report'),
      workflowEdge('morning_report', 'final'),
    ];
    const wf = defineWorkflow({ id: WORKFLOW_ID, name: 'NightShift Gatekeeper', version: '0.1.0', steps, edges, metadata: { superstepCount: SUPERSTEPS.length } });
    return { workflow: wf.workflow, runtime };
  }

  makeRunner(runtime) {
    return new AgentWorkflowRunner({
      runtime,
      journal: false, // side effects are journaled by EffectLedger with explicit idempotency keys
      maxSupersteps: 64,
      onEvent: (e) => {
        if (e.kind === 'workflow.checkpointed' && e.checkpoint) {
          const cp = e.checkpoint;
          this.store.writeAtomic('checkpoint.json', { workflowId: e.workflowId, workflowRunId: e.workflowRunId, savedAt: isoNow(), pid: process.pid, checkpoint: cp });
          this.store.append('checkpoints.jsonl', { ts: isoNow(), pid: process.pid, id: cp.id, phase: cp.phase, superstep: cp.superstep, completedNodeIds: cp.completedNodeIds, nextNodeIds: cp.nextNodeIds });
        } else if (e.kind === 'workflow.step.started' || e.kind === 'workflow.step.finished' || e.kind === 'workflow.step.failed') {
          if (!SUPERSTEPS.includes(e.nodeId)) return;
          const rec = { ts: isoNow(), pid: process.pid, event: e.kind.split('.').pop(), nodeId: e.nodeId, superstep: e.superstep, loopPass: e.loopPasses?.[0]?.pass ?? null };
          if (e.kind === 'workflow.step.failed') rec.error = String(e.error ?? '').slice(0, 300);
          this.store.append('calls.jsonl', rec);
          this.log(`step.${rec.event}`, { node: e.nodeId, superstep: e.superstep, loopPass: rec.loopPass });
        }
      },
    });
  }

  /* -------------------------------------------------------------- lifecycle */

  /**
   * Undo what a killed process left half-done: kill orphaned fixers, reset their worktrees
   * to the sha the try started from, prune stale worktree registrations, mark the effect aborted.
   */
  recover() {
    const recovered = [];
    for (const open of this.ledger.inFlight()) {
      const meta = open.meta ?? {};
      const wtDir = meta.wtDir ? confinedPath(this.wtRoot, meta.wtDir) : null;
      const killed = meta.marker === fixMarker(open.key) ? killOrphanFixers(meta.marker) : [];
      let reset = null;
      if (wtDir && /^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(meta.startSha ?? '') && fs.existsSync(wtDir)) {
        const { repoRoot } = this.target();
        if (!gk.isRegisteredWorktree(repoRoot, wtDir)) throw new Error('Recovery worktree does not belong to the target repository');
        const dirty = gk.tryGit(wtDir, ['status', '--porcelain']).out;
        gk.resetWorktree(wtDir, meta.startSha);
        reset = { wtDir: path.relative(this.cfg.runDir, wtDir), to: meta.startSha, dirtyFiles: dirty ? dirty.split('\n').length : 0 };
      }
      this.ledger.abort(open.key, 'process died while this effect was running');
      this.log('recovery.effect_aborted', { key: open.key, killedOrphans: killed.length, reset });
      recovered.push({ key: open.key, killedOrphans: killed, reset });
    }
    try {
      gk.tryGit(this.target().repoRoot, ['worktree', 'prune']);
    } catch {
      // target not a repo yet: nothing to prune
    }
    return recovered;
  }

  markRunning(phase) {
    this.store.writeAtomic('run-state.json', { status: 'running', phase, pid: process.pid, startedAt: isoNow(), config: publicConfig(this.cfg) });
  }

  markEnded(status, extra = {}) {
    this.store.writeAtomic('run-state.json', { status, pid: process.pid, endedAt: isoNow(), config: publicConfig(this.cfg), ...extra });
  }

  async start() {
    if (fs.existsSync(this.store.file('checkpoint.json'))) throw new Error(`run dir already has a checkpoint; use resume (${this.cfg.runDir})`);
    const input = { epochId: this.cfg.epochId, config: publicConfig(this.cfg) };
    this.store.writeAtomic('run-input.json', input);
    this.store.writeAtomic('run-config.json', { ...publicConfig(this.cfg), runDir: this.cfg.runDir, target: this.cfg.target, fixtureEnv: this.cfg.fixtureEnv, mockFixerDelayMs: this.cfg.mockFixerDelayMs, stepDelayMs: this.cfg.stepDelayMs, testCommand: this.cfg.testCommand });
    this.markRunning('start');
    this.log('run.started', { epochId: this.cfg.epochId, sonarMode: this.sonar.mode, fixer: this.cfg.fixer });
    const { workflow, runtime } = this.buildWorkflow();
    const out = await this.makeRunner(runtime).run(workflow, { input, sessionId: `nightshift-${this.cfg.epochId}` });
    return this.finish(out);
  }

  async resume() {
    const saved = this.store.readJson('checkpoint.json');
    if (!saved) throw new Error(`no checkpoint.json in ${this.cfg.runDir}; nothing to resume`);
    const prior = this.store.readJson('run-state.json');
    if (prior?.status === 'succeeded') return { status: 'succeeded', alreadyDone: true };
    if (prior?.status === 'running' && prior.pid !== process.pid && pidAlive(prior.pid)) throw new Error(`run is still alive in pid ${prior.pid}`);
    if (prior?.status === 'running') this.log('crash.detected', { previousPid: prior.pid, lastCheckpointSuperstep: saved.checkpoint.superstep, lastCompleted: saved.checkpoint.completedNodeIds });
    const recovered = this.recover();
    this.markRunning('resume');
    this.log('run.resumed', { fromCheckpoint: saved.checkpoint.id, superstep: saved.checkpoint.superstep, nextNodeIds: saved.checkpoint.nextNodeIds, recoveredEffects: recovered.length });
    const input = this.store.readJson('run-input.json');
    const { workflow, runtime } = this.buildWorkflow();
    const out = await this.makeRunner(runtime).resume(workflow, { input, sessionId: `nightshift-${this.cfg.epochId}` }, { checkpoint: saved.checkpoint, runId: saved.workflowRunId });
    return this.finish(out);
  }

  finish(out) {
    const status = out.status;
    this.log('run.finished', { status, error: out.error ? String(out.error).slice(0, 300) : undefined });
    this.markEnded(status, { error: out.error ? String(out.error).slice(0, 300) : undefined });
    if (status === 'succeeded') {
      // refresh the report so the run.finished line is on the timeline
      try { this.writeReport(); } catch (err) { this.log('report.failed', { error: String(err.message).slice(0, 200) }); }
    }
    return { status, error: out.error };
  }
}
