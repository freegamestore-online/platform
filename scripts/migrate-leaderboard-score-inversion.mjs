#!/usr/bin/env node
// One-off data migration for #418. DRY RUN by default; nothing changes without --run.
//
// Context: sudoku (a5b54bf) and minesweeper (06f02fc) switched time-based
// submissions from raw seconds to `100000 - seconds` on 2026-11-05 so faster
// wins rank higher. Rows submitted before that still hold raw seconds in the
// `scores` table of the `leaderboard` D1 database, so they sort below every
// new row. The leaderboard worker was deleted in 0015771 and nothing reads
// these rows today, so this only matters if a leaderboard comes back.
//
// Why `score < 100000` alone is NOT the rule: a new inverted row (100000-240 =
// 99760) is also below 100000, so that test would flip fresh rows back. A row
// is treated as raw seconds only when BOTH hold:
//   - created_at is before the game's cutoff (the day the game switched), and
//   - score < RAW_MAX (50000 s, ~13.9 h; no real puzzle takes longer).
// Inverting a raw row gives >= 50000, so a second run skips it: idempotent.
// Old rows with score >= RAW_MAX (already inverted, or implausibly large) are
// counted as skipped and never changed.
//
// Usage (Serge runs this against production; needs `wrangler` logged in):
//   node scripts/migrate-leaderboard-score-inversion.mjs            # dry run
//   node scripts/migrate-leaderboard-score-inversion.mjs --run      # apply
//   --before sudoku=2026-11-06T00:00:00Z   override a game's cutoff (repeatable)
//   --database leaderboard                  D1 database name (default)
// Cutoffs default to the commit time of each game's switch. If a game kept
// shipping the old build for a while after that, pass a later --before.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const INVERSION_BASE = 100000;
export const RAW_MAX = 50000;
export const DEFAULT_CUTOFFS = {
  sudoku: '2026-11-05T04:08:19Z',
  minesweeper: '2026-11-05T00:54:17Z',
};

// D1 stores created_at as 'YYYY-MM-DD HH:MM:SS' (UTC).
export function toD1Time(iso) {
  return new Date(iso).toISOString().slice(0, 19).replace('T', ' ');
}

/** True if this row still holds raw seconds and should be inverted. */
export function isRawSecondsRow(row, cutoffIso) {
  if (!Number.isInteger(row.score) || row.score < 0 || row.score >= RAW_MAX) return false;
  return row.created_at < toD1Time(cutoffIso);
}

/** The score a raw row becomes. */
export function invertScore(score) {
  return INVERSION_BASE - score;
}

/** Pure planner: which rows change and to what. Rows are { id, score, created_at }. */
export function planMigration(rows, cutoffIso) {
  const updates = [];
  const skipped = [];
  const cutoff = toD1Time(cutoffIso);
  for (const row of rows) {
    if (isRawSecondsRow(row, cutoffIso)) {
      updates.push({ id: row.id, before: row.score, after: invertScore(row.score) });
    } else if (row.created_at < cutoff && row.score >= RAW_MAX) {
      skipped.push(row); // already inverted, or too large to be seconds
    }
  }
  return { updates, skipped };
}

function d1(database, sql) {
  const out = execFileSync(
    'npx',
    ['wrangler', 'd1', 'execute', database, '--remote', '--json', '--command', sql],
    { encoding: 'utf8', shell: process.platform === 'win32' },
  );
  return JSON.parse(out)[0].results ?? [];
}

function parseArgs(argv) {
  const opts = { run: false, database: 'leaderboard', cutoffs: { ...DEFAULT_CUTOFFS } };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--run') opts.run = true;
    else if (a === '--database') opts.database = argv[++i];
    else if (a === '--before') {
      const [game, iso] = String(argv[++i]).split('=');
      if (!(game in opts.cutoffs) || Number.isNaN(Date.parse(iso)))
        throw new Error(`bad --before: ${game}=${iso}`);
      opts.cutoffs[game] = iso;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log(opts.run ? 'MODE: --run (will update rows)' : 'MODE: dry run (no changes)');
  for (const [game, cutoff] of Object.entries(opts.cutoffs)) {
    const rows = d1(
      opts.database,
      `SELECT id, score, created_at FROM scores WHERE game_id = '${game}'`,
    );
    const { updates, skipped } = planMigration(rows, cutoff);
    console.log(`\n${game}: ${rows.length} rows, cutoff ${cutoff}`);
    console.log(`  ${opts.run ? 'updating' : 'would update'} ${updates.length} raw-seconds rows`);
    for (const u of updates.slice(0, 5)) console.log(`    id ${u.id}: ${u.before} -> ${u.after}`);
    if (skipped.length)
      console.log(
        `  ${skipped.length} older rows with score >= ${RAW_MAX} left as they are (already inverted, or too large to be seconds)`,
      );
    if (opts.run && updates.length) {
      // Guard on the old value so a concurrent or repeated run cannot double-invert.
      const stmts = updates.map(
        (u) =>
          `UPDATE scores SET score = ${u.after} WHERE id = ${u.id} AND game_id = '${game}' AND score = ${u.before};`,
      );
      d1(opts.database, stmts.join(' '));
      console.log(`  done: ${updates.length} rows updated`);
    }
  }
  if (!opts.run) console.log('\nDry run only. Re-run with --run to apply.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
