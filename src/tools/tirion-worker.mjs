// Headless Tirion, supervised by Omega.
//
// Each repair try runs `tirion --prompt -` (prompt on stdin) as an Omega subagent:
// SubagentSupervisor + CommandSubagentRunner inside a LocalSandbox rooted at the ticket's
// worktree with inheritEnv:false. The child sees PATH, HOME, temp dirs and an explicit
// allow-list of variable names; nothing else from the host leaks in. A hard timeout kills it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { LocalSandbox, CommandSubagentRunner, SubagentSupervisor, createShellSubagentProfile } from '@future-agi/omega-core';
import { PROJECT_ROOT } from '../config.mjs';

export const MOCK_FIXER = path.join(PROJECT_ROOT, 'scripts', 'mock-tirion.mjs');

/** The only sandbox policy this project ever builds. inheritEnv is pinned to false. */
export function sandboxPolicy({ root, envAllow = [], timeoutMs }) {
  const policy = { mode: 'local', root, inheritEnv: false, secretEnv: [...envAllow], timeoutMs };
  if (policy.inheritEnv !== false) throw new Error('refusing a sandbox that inherits the host environment');
  return policy;
}

export function fixMarker(idempotencyKey) {
  return crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 16);
}

export function buildPrompt({ ticket, tryN, feedback }) {
  const lines = [
    `You are the NightShift Gatekeeper night-shift repair agent. Fix exactly one ticket in this repository working copy.`,
    `Ticket ${ticket.key} (${ticket.kind}): ${ticket.title}`,
    '',
    'Findings:',
    ...ticket.issues.map((i) => `- ${i.rule} ${i.severity} ${i.file}:${i.line} — ${i.message}`),
    ...ticket.tests.map((t) => `- flaky test "${t}" (fails on some re-runs; find the root cause, do not add retries or sleeps)`),
    '',
    'Rules: keep the public behaviour the existing tests describe; do not edit tests to hide a failure;',
    'do not touch files unrelated to this ticket; do not commit, the supervisor commits for you.',
    'If the fix needs a product or API decision, change nothing and reply with a line starting NEEDS_HUMAN: and the reason.',
  ];
  if (tryN > 1 && feedback) {
    lines.push('', `This is try ${tryN}. The previous try was sent back by the gate:`, feedback);
  }
  return lines.join('\n');
}

export function tirionProfile({ cfg, ticket, tryN, workDir }) {
  const sessionId = `nightshift-${cfg.epochId}-${ticket.key}-try${tryN}`;
  if (cfg.fixer === 'mock') {
    return createShellSubagentProfile({
      id: 'mock-tirion',
      name: 'mock-tirion (offline drill)',
      runtime: 'code-agent',
      command: process.execPath,
      args: [MOCK_FIXER, '--prompt', '-', '--session-id', sessionId],
      cwd: workDir,
      timeoutMs: cfg.fixTimeoutMs,
      env: { NS_TICKET: ticket.key, NS_TRY: String(tryN), NS_MOCK_FIXER_DELAY_MS: String(cfg.mockFixerDelayMs) },
    });
  }
  return createShellSubagentProfile({
    id: 'tirion',
    name: 'tirion --prompt',
    runtime: 'code-agent',
    command: cfg.tirionBin,
    args: ['--prompt', '-', '--mode', 'build', '--access', 'workspace', '--prompt-permission-mode', 'auto-approve-ask', '--no-subagents', '-C', workDir, '--session-id', sessionId],
    cwd: workDir,
    timeoutMs: cfg.fixTimeoutMs,
    env: { NO_COLOR: '1' },
  });
}

/**
 * Run one repair try. Never throws for a failed or timed-out fixer: the outcome is data the
 * gate and the morning report need.
 */
export async function runFixer({ cfg, ticket, tryN, workDir, feedback, idempotencyKey, log = () => {} }) {
  const policy = sandboxPolicy({ root: workDir, envAllow: cfg.fixer === 'mock' ? [] : cfg.tirionEnvAllow, timeoutMs: cfg.fixTimeoutMs });
  const sandbox = new LocalSandbox(policy);
  const runner = new CommandSubagentRunner({ defaultTimeoutMs: cfg.fixTimeoutMs, previewChars: 4_000 });
  const supervisor = new SubagentSupervisor({ runner, maxConcurrent: 1, maxDepth: 1 });
  const profile = tirionProfile({ cfg, ticket, tryN, workDir });
  const marker = fixMarker(idempotencyKey);
  const prompt = buildPrompt({ ticket, tryN, feedback });
  try {
    const started = await supervisor.start({
      task: `${ticket.key} try ${tryN}`,
      profile,
      sandbox,
      stdin: prompt,
      timeoutMs: cfg.fixTimeoutMs,
      env: { NS_FIX_MARKER: marker },
      metadata: { ticket: ticket.key, try: tryN },
      traceValueFree: true,
    });
    log('fixer.started', { ticket: ticket.key, try: tryN, profile: profile.id, session: started.id });
    const done = await supervisor.wait(started.id);
    const r = done.result ?? {};
    const stdout = String(r.stdout ?? '');
    const prefix = 'NEEDS_HUMAN:';
    const stdoutLines = stdout.split('\n');
    const needsHuman = stdoutLines.filter((line) => line.startsWith(prefix))
      .map((line) => line.slice(prefix.length).trim()).find(Boolean) ?? null;
    return {
      fixer: profile.id,
      status: done.status,
      exitCode: r.exitCode ?? null,
      timedOut: Boolean(r.timedOut),
      durationMs: r.durationMs ?? null,
      needsHuman,
      summary: stdoutLines.filter(Boolean).slice(-6).join('\n').slice(0, 1_200),
      stderrTail: String(r.stderr ?? '').split('\n').filter(Boolean).slice(-4).join('\n').slice(0, 600),
      sandbox: { mode: policy.mode, inheritEnv: policy.inheritEnv, envAllow: policy.secretEnv },
    };
  } finally {
    supervisor.dispose();
  }
}

/** Pids of processes whose environment holds `variable` (NAME=value). */
function pidsWithEnv(variable) {
  if (process.platform === 'darwin') {
    // No /proc. `ps -E` appends the environment to the command line of our own processes, so
    // leave out processes that only mention the variable in their arguments.
    const holders = (flags) => {
      const r = spawnSync('/bin/ps', [flags, '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (r.error || r.status !== 0) throw new Error('cannot list processes to look for an orphaned fixer');
      return r.stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter((words) => words.includes(variable)).map(([pid]) => Number(pid));
    };
    const inArguments = new Set(holders('-axww'));
    return holders('-axwwE').filter((pid) => !inArguments.has(pid));
  }
  return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number).filter((pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(variable);
    } catch {
      return false; // gone, or not ours
    }
  });
}

/** Kill fixer processes a SIGKILLed parent left running, found by their NS_FIX_MARKER. Linux and macOS. */
export function killOrphanFixers(marker) {
  const killed = [];
  for (const pid of pidsWithEnv(`NS_FIX_MARKER=${marker}`)) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // gone already
    }
  }
  return killed;
}
