// Fleet lockfile integrity (#452).
//
// Legacy game repos still carry two things the new pipeline removed:
//   1. `.github/workflows/update-deps.yml`, a cron that runs `pnpm up -r --latest`
//      and pushes the result straight to main;
//   2. `--no-frozen-lockfile` in `.github/workflows/deploy.yml`, so a deploy
//      installs whatever resolves today instead of the committed lockfile.
//
// This script finds them across the registry (read-only) and, with --apply,
// fixes them through the GitHub contents API: it deletes update-deps.yml and
// rewrites `--no-frozen-lockfile` to `--frozen-lockfile`.
//
//   node scripts/fleet-lockfile-fix.mjs [--apply | --check] [<repo>...]
//
// Default is a dry run that prints the plan. --check is the drift guard: same
// scan, exits 1 if any game repo still needs a fix. --apply writes straight to
// main, one commit per file. It never touches a repo with no root
// pnpm-lock.yaml (a frozen install would fail there): those are listed for hand
// review. It does NOT prove the lockfile is in sync with package.json; for that
// use scripts/fleet-deploy-workflow.mjs, which regenerates the workflow and runs
// the frozen install first.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ORG = 'freegamestore-online';
const DEPLOY = '.github/workflows/deploy.yml';
const UPDATE_DEPS = '.github/workflows/update-deps.yml';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const DEPLOY_MESSAGE = 'ci: install with --frozen-lockfile (#452)';
export const DELETE_MESSAGE = 'ci: remove update-deps cron that pushes --latest to main (#452)';

const NO_FROZEN = /--no-frozen-lockfile\b/g;

/** True when a workflow installs without honouring the committed lockfile. */
export function hasNoFrozen(text) {
  return typeof text === 'string' && /--no-frozen-lockfile\b/.test(text);
}

/** The deploy workflow with every `--no-frozen-lockfile` made `--frozen-lockfile`. */
export function fixDeployYml(text) {
  return text.replace(NO_FROZEN, '--frozen-lockfile');
}

/**
 * What a repo needs, from what it holds.
 * `deploy` and `updateDeps` are the file bodies (or null when absent);
 * `hasLockfile` is whether a root pnpm-lock.yaml exists.
 */
export function planRepo({ deploy, updateDeps, hasLockfile }) {
  const patchDeploy = hasNoFrozen(deploy);
  const deleteUpdateDeps = updateDeps !== null && updateDeps !== undefined;
  const review = [];
  if (patchDeploy && !hasLockfile) {
    review.push('deploy.yml uses --no-frozen-lockfile but the repo has no root pnpm-lock.yaml');
  }
  return {
    patchDeploy: patchDeploy && hasLockfile,
    deleteUpdateDeps,
    review,
    clean: !patchDeploy && !deleteUpdateDeps,
  };
}

function gh(args, input) {
  return execFileSync('gh', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** A repo file via the contents API, or null when it does not exist. */
function getFile(repo, path) {
  try {
    const f = JSON.parse(gh(['api', `repos/${ORG}/${repo}/contents/${path}`]));
    if (Array.isArray(f) || typeof f.content !== 'string') return null;
    return { sha: f.sha, text: Buffer.from(f.content, 'base64').toString('utf8') };
  } catch (e) {
    if (/404|Not Found/.test(String(e.stderr ?? e.message))) return null;
    throw e;
  }
}

function putFile(repo, path, text, sha, message) {
  gh([
    'api',
    '-X',
    'PUT',
    `repos/${ORG}/${repo}/contents/${path}`,
    '-f',
    `message=${message}`,
    '-f',
    `content=${Buffer.from(text, 'utf8').toString('base64')}`,
    '-f',
    `sha=${sha}`,
    '-f',
    'branch=main',
  ]);
}

function deleteFile(repo, path, sha, message) {
  gh([
    'api',
    '-X',
    'DELETE',
    `repos/${ORG}/${repo}/contents/${path}`,
    '-f',
    `message=${message}`,
    '-f',
    `sha=${sha}`,
    '-f',
    'branch=main',
  ]);
}

export function parseArgs(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  return {
    apply: flags.has('--apply'),
    check: flags.has('--check'),
    repos: argv.filter((a) => !a.startsWith('--')),
  };
}

function main() {
  const { apply, check, repos } = parseArgs(process.argv.slice(2));
  if (apply && check) {
    console.error('--apply and --check are mutually exclusive');
    process.exit(2);
  }
  const registry = JSON.parse(
    readFileSync(join(ROOT, 'sites/freegamestore/registry.json'), 'utf8'),
  );
  const ids = (repos.length ? repos : registry.games.map((g) => g.id)).filter(Boolean);

  let needFix = 0;
  let review = 0;
  for (const id of ids) {
    const deploy = getFile(id, DEPLOY);
    const updateDeps = getFile(id, UPDATE_DEPS);
    const hasLockfile = getFile(id, 'pnpm-lock.yaml') !== null;
    const plan = planRepo({
      deploy: deploy?.text ?? null,
      updateDeps: updateDeps?.text ?? null,
      hasLockfile,
    });
    for (const r of plan.review) {
      review++;
      console.log(`REVIEW ${id}: ${r}`);
    }
    if (plan.clean) continue;
    if (plan.patchDeploy || plan.deleteUpdateDeps) needFix++;
    const what = [
      plan.patchDeploy && 'deploy.yml --no-frozen-lockfile',
      plan.deleteUpdateDeps && 'update-deps.yml',
    ].filter(Boolean);
    console.log(`${apply ? 'FIX' : 'NEEDS'} ${id}: ${what.join(', ')}`);
    if (!apply) continue;
    // The deploy workflow first, so the repo never has a frozen-less deploy
    // and no cron half-way.
    if (plan.patchDeploy)
      putFile(id, DEPLOY, fixDeployYml(deploy.text), deploy.sha, DEPLOY_MESSAGE);
    if (plan.deleteUpdateDeps) deleteFile(id, UPDATE_DEPS, updateDeps.sha, DELETE_MESSAGE);
  }

  console.log(
    `\n${ids.length} repos scanned, ${needFix} ${apply ? 'fixed' : 'need a fix'}, ${review} for hand review`,
  );
  if (check && (needFix > 0 || review > 0)) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
