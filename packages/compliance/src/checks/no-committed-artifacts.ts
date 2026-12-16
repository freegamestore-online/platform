import type { FileSource } from '../lib/file-source.js';
import type { CheckResult } from '../types.js';

/**
 * Build output and OS litter that must never be tracked by git (#434): a
 * `node_modules/` or `dist/` directory at any depth, and `.DS_Store`.
 *
 * `gitignore-complete` only reads the ignore file; it cannot see what is
 * actually committed, and a game whose `.gitignore` is right can still carry
 * `web/dist` from an earlier `git add -f` (musicbot did). This check reads what
 * git tracks, through `FileSource.listTracked()`.
 */
export function findCommittedArtifacts(paths: readonly string[]): string[] {
  const offenders: string[] = [];
  for (const path of paths) {
    const segments = path.split('/');
    const base = segments[segments.length - 1];
    const dirs = segments.slice(0, -1);
    if (base === '.DS_Store' || dirs.includes('node_modules') || dirs.includes('dist')) {
      offenders.push(path);
    }
  }
  return offenders;
}

const NAME = 'No committed build artifacts';

export async function checkNoCommittedArtifacts(source: FileSource): Promise<CheckResult> {
  const tracked = (await source.listTracked?.()) ?? null;
  if (tracked === null) {
    // Not a git checkout (or an agent source with no listing): nothing to judge.
    return { name: NAME, status: 'pass', detail: 'not a git checkout, skipped' };
  }
  const offenders = findCommittedArtifacts(tracked);
  if (offenders.length === 0) {
    return { name: NAME, status: 'pass', detail: 'no node_modules/, dist/ or .DS_Store tracked' };
  }
  const shown = offenders.slice(0, 5).join(', ');
  const more = offenders.length > 5 ? ` and ${offenders.length - 5} more` : '';
  return {
    name: NAME,
    status: 'fail',
    detail: `${offenders.length} tracked build artifact(s): ${shown}${more}`,
    suggestions: [
      'Untrack them: `git rm -r --cached <path>` (a directory) or `git rm --cached <file>`, then commit.',
      'Make sure .gitignore lists node_modules, dist and .DS_Store so they stay out.',
    ],
  };
}
