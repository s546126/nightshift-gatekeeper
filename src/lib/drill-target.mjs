// Make a throwaway git repository holding a copy of target-fixture, for drills and tests,
// so a drill never creates branches or worktrees in this repository.
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../config.mjs';
import { BOT_IDENTITY, git } from '../tools/gatekeeper-git.mjs';
import { artifactPath } from './confined-path.mjs';

export function makeDrillTarget(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = artifactPath(fs.realpathSync(dir), 'target');
  fs.mkdirSync(target, { mode: 0o700 });
  fs.cpSync(path.join(PROJECT_ROOT, 'target-fixture'), target, { recursive: true });
  git(target, ['init', '-q', '-b', 'main']);
  git(target, ['add', '-A']);
  git(target, [...BOT_IDENTITY, 'commit', '-q', '-m', 'drill: target-fixture baseline']);
  return target;
}
