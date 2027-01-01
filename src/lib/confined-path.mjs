import fs from 'node:fs';
import path from 'node:path';

export class PathPolicyError extends Error {}

/** Resolve within a trusted, existing directory; never follow links below it. */
export function confinedPath(root, input, { allowRoot = false } = {}) {
  if (typeof input !== 'string' || !input || /[\p{Cc}]/u.test(input)) {
    throw new PathPolicyError('Invalid workspace path');
  }
  const candidate = path.resolve(root, input);
  const relative = path.relative(root, candidate);
  if ((!allowRoot && !relative) || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new PathPolicyError('Path must stay inside the configured workspace');
  }
  let current = root;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) {
      throw new PathPolicyError('Linked workspace paths are not allowed');
    }
  }
  return candidate;
}

/** Internal artifact names are relative to their already selected run/output root. */
export function artifactPath(root, name) {
  if (path.isAbsolute(name)) throw new PathPolicyError('Expected a relative artifact name');
  return confinedPath(root, name);
}

/**
 * The operator may name the workspace through a link above it (macOS: /tmp and $TMPDIR are links
 * into /private). Rewrite paths spelled that way onto the real root; confinedPath still judges
 * everything below it.
 */
export function inWorkspace(root, projectRoot, input) {
  const absolute = path.resolve(input);
  const relative = path.relative(path.resolve(process.env.NS_WORKSPACE_ROOT ?? projectRoot), absolute);
  const inside = relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  return inside ? path.join(root, relative) : absolute;
}

export function workspaceRoot(projectRoot) {
  const root = fs.realpathSync(process.env.NS_WORKSPACE_ROOT ?? projectRoot);
  if (root === path.parse(root).root || !fs.statSync(root).isDirectory()) {
    throw new PathPolicyError('Expected a dedicated workspace directory');
  }
  return root;
}
