import { execFileSync } from 'node:child_process';

/**
 * Returns the generated files in `paths` that are not in the git index (untracked,
 * even if ignored, or missing) or differ from it. Staged and committed output passes.
 */
export function driftedFiles(paths, cwd = process.cwd()) {
  if (!paths.length) throw new Error('No generated files listed to check');
  const git = (...args) => execFileSync('git', [...args, '--', ...paths], { cwd, encoding: 'utf8' }).split('\n');
  const tracked = new Set(git('ls-files'));
  const modified = new Set(git('diff', '--name-only', '--relative'));
  return paths.filter((path) => !tracked.has(path) || modified.has(path));
}
