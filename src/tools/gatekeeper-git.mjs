// Branch isolation and the delivery hard gate.
//
// Every repair lives in its own git worktree on `nightshift/<epoch>/<ticket>`. Nothing is
// delivered unless the Quality Gate is OK *and* the re-run suite is 100 % stable. A ticket
// that is still red when its retry budget is spent is moved to a quarantine branch with a
// postmortem, never quietly dropped and never merged.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const GIT = '/usr/bin/git';
const GH = '/usr/bin/gh';
const systemEnv = () => ({ ...process.env, PATH: '/usr/bin:/bin' });

export const BOT_IDENTITY = ['-c', 'user.name=NightShift Builder', '-c', 'user.email=builder@users.noreply.github.com'];

export class GateError extends Error {
  constructor(message, verdict) {
    super(message);
    this.name = 'GateError';
    this.verdict = verdict;
  }
}

export function git(cwd, args) {
  return execFileSync(GIT, args, { cwd, env: systemEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function tryGit(cwd, args) {
  const r = spawnSync(GIT, args, { cwd, env: systemEnv(), encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** Where the target lives inside its repository. */
export function locateTarget(target) {
  const repoRoot = git(target, ['rev-parse', '--show-toplevel']);
  const subdir = path.relative(repoRoot, path.resolve(target)).split(path.sep).join('/');
  return { repoRoot, subdir };
}

export function headSha(cwd) {
  return git(cwd, ['rev-parse', 'HEAD']);
}

export function branchFor(epochId, ticketKey) {
  return `nightshift/${epochId}/${ticketKey}`;
}

export function quarantineBranchFor(epochId, ticketKey) {
  return `nightshift-quarantine/${epochId}/${ticketKey}`;
}

export function isRegisteredWorktree(repoRoot, wtDir) {
  const list = git(repoRoot, ['worktree', 'list', '--porcelain']);
  const want = fs.existsSync(wtDir) ? fs.realpathSync(wtDir) : path.resolve(wtDir);
  return list.split('\n').some((l) => l.startsWith('worktree ') && l.slice(9) === want);
}

/**
 * Idempotently provide a worktree for `branch`. An existing healthy worktree is reused as-is;
 * a stale directory or registration left by a killed run is pruned and recreated.
 */
export function ensureWorktree({ repoRoot, wtDir, branch, startSha }) {
  if (isRegisteredWorktree(repoRoot, wtDir) && fs.existsSync(path.join(wtDir, '.git'))) {
    return { wtDir, created: false };
  }
  if (fs.existsSync(wtDir)) fs.rmSync(wtDir, { recursive: true, force: true });
  git(repoRoot, ['worktree', 'prune']);
  const branchExists = tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });
  if (branchExists) git(repoRoot, ['worktree', 'add', wtDir, branch]);
  else git(repoRoot, ['worktree', 'add', '-b', branch, wtDir, startSha]);
  return { wtDir, created: true };
}

/** Throw away anything a killed fixer left behind: back to `sha`, untracked files removed. */
export function resetWorktree(wtDir, sha) {
  git(wtDir, ['reset', '--hard', sha]);
  git(wtDir, ['clean', '-fd']);
}

/** Commit everything in the worktree; returns the new sha, or null when nothing changed. */
export function commitAll(wtDir, message) {
  git(wtDir, ['add', '-A']);
  const staged = tryGit(wtDir, ['diff', '--cached', '--quiet']);
  if (staged.ok) return null;
  git(wtDir, [...BOT_IDENTITY, 'commit', '--no-verify', '-q', '-m', message]);
  return headSha(wtDir);
}

export function diffBetween(cwd, from, to, { maxBytes = 12_000, subdir } = {}) {
  const args = ['diff', '--no-color', '--stat', '-p', `${from}..${to}`];
  if (subdir) args.push('--', subdir);
  const text = git(cwd, args);
  return text.length > maxBytes ? `${text.slice(0, maxBytes)}\n… (diff truncated)` : text;
}

/**
 * The hard gate. Delivery (branch handoff or PR) is refused unless every condition holds.
 * @param {{qualityGate?:string, flakyFailures?:number, testsPass?:boolean}} verdict
 */
export function assertDeliverable(verdict) {
  const reasons = [];
  if (verdict?.qualityGate !== 'OK') reasons.push(`Quality Gate is ${verdict?.qualityGate ?? 'unknown'}, not OK`);
  if (!(Number.isInteger(verdict?.flakyFailures) && verdict.flakyFailures === 0)) reasons.push(`${verdict?.flakyFailures ?? 'unknown'} failing re-runs (flaky > 0)`);
  if (verdict?.testsPass !== true) reasons.push('test suite is not green');
  if (reasons.length) throw new GateError(`delivery refused: ${reasons.join('; ')}`, verdict);
  return true;
}

export function isDeliverable(verdict) {
  try {
    return assertDeliverable(verdict);
  } catch (err) {
    if (err instanceof GateError) return false;
    throw err;
  }
}

/** Move a red ticket's branch out of the delivery namespace. Idempotent. */
export function quarantineBranch(repoRoot, branch, quarantined) {
  const hasQ = tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${quarantined}`]).ok;
  if (hasQ) return quarantined;
  const hasB = tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
  if (!hasB) return null;
  git(repoRoot, ['branch', '-c', branch, quarantined]);
  return quarantined;
}

export function removeWorktree(repoRoot, wtDir) {
  if (fs.existsSync(wtDir)) tryGit(repoRoot, ['worktree', 'remove', '--force', wtDir]);
  tryGit(repoRoot, ['worktree', 'prune']);
}

/** Optional real PR, only ever called after assertDeliverable. Needs `gh` and NS_OPEN_PR=1. */
export function openDraftPr({ repoRoot, branch, title, bodyFile, verdict }) {
  assertDeliverable(verdict);
  if (!fs.existsSync(GH)) return { opened: false, reason: 'system gh unavailable' };
  const push = tryGit(repoRoot, ['push', '-u', 'origin', branch]);
  if (!push.ok) return { opened: false, reason: 'git push failed' };
  const r = spawnSync(GH, ['pr', 'create', '--draft', '--head', branch, '--title', title, '--body-file', bodyFile], { cwd: repoRoot, env: systemEnv(), encoding: 'utf8' });
  return r.status === 0 ? { opened: true, url: r.stdout.trim() } : { opened: false, reason: 'gh pr create failed' };
}
