#!/usr/bin/env node
// Builds the storefront's per-game permissions data (#370):
// sites/freegamestore/game-permissions.json, which build.js renders on each
// listing and game card.
//
// For every game in the registry it reads the game's own repo (a shallow
// clone) and records:
//   - declared: what package.json declares under freegamestore.permissions,
//     id → one-line reason;
//   - detected: what the game's source uses (web/src, web/index.html).
// Detection and parsing come from @freegamestore/compliance, the same code
// `fgs check` runs, so the listing and the check never disagree.
//
//   pnpm --filter @freegamestore/compliance build
//   node scripts/scan-game-permissions.mjs [--clones <dir>] [--only id,id]
//
// --clones reuses existing clones (<dir>/<id>); missing ones are cloned there.
// The repos are only read: nothing in them is installed or run.

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = join(ROOT, 'sites/freegamestore/registry.json');
const OUT = join(ROOT, 'sites/freegamestore/game-permissions.json');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** The scan result for one cloned repo. */
export async function scanRepo(dir, compliance) {
  const source = compliance.fsFileSource(dir);
  const detected = await compliance.detectPermissions(source);
  const pkgPath = join(dir, 'package.json');
  const { declared } = compliance.parseDeclaredPermissions(
    existsSync(pkgPath) ? readFileSync(pkgPath, 'utf8') : null,
  );
  return { declared, detected };
}

/**
 * Make `dir` a current shallow clone of `repo`. A cached directory that cannot be
 * refreshed (an interrupted clone without .git, a fetch that no longer applies) is
 * thrown away and cloned again once: the workflow restores .game-clones from cache
 * and saves it back, so a broken entry otherwise fails every night for ever (#560).
 */
function syncClone(dir, repo, runGit) {
  const clone = () => {
    rmSync(dir, { recursive: true, force: true });
    runGit('git', ['clone', '-q', '--depth', '1', `https://github.com/${repo}.git`, dir], {
      stdio: 'ignore',
    });
  };
  if (!existsSync(join(dir, '.git'))) return clone();
  try {
    runGit('git', ['-C', dir, 'fetch', '--depth=1', 'origin', 'HEAD'], { stdio: 'ignore' });
    runGit('git', ['-C', dir, 'reset', '--hard', 'FETCH_HEAD'], { stdio: 'ignore' });
  } catch {
    clone();
  }
}

export async function scanGames({
  compliance,
  registryPath = REGISTRY,
  outputPath = OUT,
  clones = mkdtempSync(join(tmpdir(), 'fgs-perm-scan-')),
  only,
  runGit = execFileSync,
} = {}) {
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  mkdirSync(clones, { recursive: true });

  const previous = existsSync(outputPath)
    ? (JSON.parse(readFileSync(outputPath, 'utf8')).games ?? {})
    : {};
  const games = { ...previous };
  const failed = []; // read but could not be analysed: a real error
  const skipped = []; // repo could not be cloned (private, missing, offline): a warning
  const reasons = {};
  let attempted = 0;
  for (const g of registry.games) {
    if (!g?.id || (only && !only.includes(g.id))) continue;
    const repo = typeof g.repo === 'string' ? g.repo : `freegamestore-online/${g.id}`;
    const dir = join(clones, g.id);
    attempted++;
    try {
      // Registry ids must stay inside the dedicated clone directory, including
      // before refreshing an existing worktree with reset --hard.
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(g.id)) throw new Error('Invalid game id');
      try {
        syncClone(dir, repo, runGit);
      } catch (e) {
        // Not a defect in the game: a private repo answers 401 to the anonymous clone
        // (mcp-hybrid-test, #560). Keep its previous entry and carry on.
        skipped.push(g.id);
        reasons[g.id] = String(e?.message ?? e).split('\n')[0];
        continue;
      }
      games[g.id] = await scanRepo(dir, compliance);
    } catch (e) {
      failed.push(g.id);
      reasons[g.id] = String(e?.message ?? e).split('\n')[0];
    }
  }
  const sorted = Object.fromEntries(
    Object.keys(games)
      .sort()
      .map((id) => [id, games[id]]),
  );
  const changed = !existsSync(outputPath) || !isDeepStrictEqual(previous, sorted);
  if (changed) {
    writeFileSync(
      outputPath,
      `${JSON.stringify({ generatedAt: new Date().toISOString(), games: sorted }, null, 2)}\n`,
    );
  }
  const withAny = Object.values(sorted).filter(
    (r) => r.detected.length || Object.keys(r.declared).length,
  ).length;
  console.log(
    `scanned ${Object.keys(sorted).length} games, ${withAny} with permissions → ${outputPath}`,
  );
  for (const id of skipped) {
    const line = `WARNING: could not scan ${id} (${reasons[id]}), skipping`;
    console.warn(line);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Scan game permissions::${line}`);
  }
  if (failed.length)
    console.error(
      `could not scan: ${failed.map((id) => (reasons[id] ? `${id} (${reasons[id]})` : id)).join(', ')}`,
    );
  return { changed, failed, skipped, attempted };
}

/**
 * True when this file is the script node was asked to run. Both sides are
 * canonicalised: ESM reports import.meta.url with symlinks resolved (macOS
 * /var -> /private/var), while argv[1] keeps the path as typed, so a plain
 * comparison silently skips the CLI under any symlinked parent directory.
 * A missing argv[1] (REPL, -e) or a path that does not exist is "not main";
 * any other realpath failure is reported rather than treated as "not main".
 */
function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  let entryReal;
  try {
    entryReal = realpathSync(entry);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    console.error(`[scan-game-permissions] isMainModule error: ${err?.message ?? err}`);
    process.exit(1);
  }
  return entryReal === realpathSync(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const compliance = await import(
    pathToFileURL(join(ROOT, 'packages/compliance/dist/index.js')).href
  );
  const { failed, skipped, attempted } = await scanGames({
    compliance,
    clones: arg('--clones'),
    only: arg('--only')?.split(','),
  });
  // A skipped game is a warning. Failing is for real errors, or for every clone failing
  // at once (an outage, a revoked token), which would otherwise look like a quiet success.
  if (failed.length || (attempted > 0 && skipped.length === attempted)) process.exitCode = 1;
}
