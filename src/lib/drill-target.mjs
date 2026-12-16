// Make a throwaway git repository holding a copy of target-fixture, for drills and tests,
// so a drill never creates branches or worktrees in this repository.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PROJECT_ROOT } from '../config.mjs';
import { BOT_IDENTITY } from '../tools/gatekeeper-git.mjs';

export function makeDrillTarget(dir) {
  const target = path.join(dir, 'target');
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(PROJECT_ROOT, 'target-fixture'), target, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: target, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git(...BOT_IDENTITY, 'commit', '-q', '-m', 'drill: target-fixture baseline');
  return target;
}
