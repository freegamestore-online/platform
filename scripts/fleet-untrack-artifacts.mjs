#!/usr/bin/env node
// Untrack committed build artifacts in game repos (#558, follow-up to #434).
//
// For each repo: shallow clone WITHOUT a checkout (node_modules can be ~10k files),
// fill the index from HEAD, remove node_modules/ and dist/ at any depth and .DS_Store
// from the index only (`git rm --cached` semantics, nothing is deleted from history),
// make sure .gitignore lists them, commit, push to main. The commit carries [skip ci]
// so a cleanup does not trigger a production deploy of an unchanged game.
//
//   node scripts/fleet-untrack-artifacts.mjs <repo>...            # dry run
//   node scripts/fleet-untrack-artifacts.mjs --apply <repo>...    # commit and push
//
// A repo with nothing tracked is skipped. Needs packages/compliance built and gh/git
// authenticated.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ORG = 'freegamestore-online';
export const MESSAGE =
  'chore: untrack committed build artifacts (platform#434, #558) [skip ci]\n\n' +
  'Removes node_modules/, dist/ and .DS_Store from the index and lists them in .gitignore.\n' +
  'Files stay on disk for anyone who has them; history is untouched.';
const WANTED = ['node_modules', 'dist', '.DS_Store'];

/** Lines to append to a .gitignore so node_modules, dist and .DS_Store stay out. */
export function ignoreAdditions(existing) {
  const have = new Set(
    String(existing ?? '')
      .split(/\r?\n/)
      .map((l) =>
        l
          .trim()
          .replace(/^\*\*\//, '')
          .replace(/^\//, '')
          .replace(/\/$/, ''),
      ),
  );
  return WANTED.filter((w) => !have.has(w)).map((w) => (w === '.DS_Store' ? w : `${w}/`));
}

/** The new .gitignore text, or null when nothing needs adding. */
export function updatedGitignore(existing) {
  const add = ignoreAdditions(existing);
  if (add.length === 0) return null;
  const base = existing ? (existing.endsWith('\n') ? existing : `${existing}\n`) : '';
  return `${base}${add.join('\n')}\n`;
}

const git = (cwd, args, input) =>
  execFileSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const repos = args.filter((a) => !a.startsWith('--'));
  if (!repos.length) {
    console.error('usage: node scripts/fleet-untrack-artifacts.mjs [--apply] <repo>...');
    process.exit(2);
  }
  return import('../packages/compliance/dist/index.js').then(({ findCommittedArtifacts }) => {
    let failed = 0;
    for (const repo of repos) {
      const dir = mkdtempSync(join(tmpdir(), `untrack-${repo}-`));
      try {
        execFileSync(
          'git',
          [
            'clone',
            '--quiet',
            '--no-checkout',
            '--depth',
            '1',
            `https://github.com/${ORG}/${repo}.git`,
            dir,
          ],
          { stdio: 'pipe' },
        );
        git(dir, ['read-tree', 'HEAD']);
        const tracked = git(dir, ['ls-files', '-z']).split('\0').filter(Boolean);
        const offenders = findCommittedArtifacts(tracked);
        if (!offenders.length) {
          console.log(`SKIP ${repo}: nothing tracked`);
          continue;
        }
        const existing = (() => {
          try {
            return git(dir, ['show', 'HEAD:.gitignore']);
          } catch {
            return null;
          }
        })();
        const ignore = updatedGitignore(existing);
        console.log(
          `${apply ? 'FIX' : 'WOULD FIX'} ${repo}: untrack ${offenders.length} files` +
            (ignore ? `, add ${ignoreAdditions(existing).join(' ')} to .gitignore` : ''),
        );
        if (!apply) continue;
        git(dir, ['update-index', '--force-remove', '-z', '--stdin'], `${offenders.join('\0')}\0`);
        if (ignore) {
          const sha = git(dir, ['hash-object', '-w', '--stdin'], ignore).trim();
          git(dir, ['update-index', '--add', '--cacheinfo', `100644,${sha},.gitignore`]);
        }
        git(dir, ['commit', '--quiet', '-m', MESSAGE]);
        git(dir, ['push', '--quiet', 'origin', 'HEAD:main']);
        console.log(`  pushed ${git(dir, ['rev-parse', '--short', 'HEAD']).trim()}`);
      } catch (e) {
        failed++;
        console.log(`FAILED ${repo}: ${String(e.stderr ?? e.message).split('\n')[0]}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    process.exit(failed ? 1 : 0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
