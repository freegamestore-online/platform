#!/usr/bin/env node
// Fleet scan for committed build artifacts (#434). Read-only.
//
// For every game in the registry, lists the files git tracks on the default
// branch (GitHub's recursive tree API) and applies the same rule as the
// `No committed build artifacts` compliance check: node_modules/ or dist/ at any
// depth, and .DS_Store. Exits 1 when any game tracks one, so a scheduled
// workflow can fail on it.
//
//   node scripts/fleet-committed-artifacts.mjs [<repo>...]
//
// Needs packages/compliance built (pnpm --filter @freegamestore/compliance build)
// and an authenticated `gh`.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCommittedArtifacts } from '../packages/compliance/dist/index.js';

const ORG = 'freegamestore-online';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const registry = JSON.parse(readFileSync(join(ROOT, 'sites/freegamestore/registry.json'), 'utf8'));
const args = process.argv.slice(2);
const ids = (args.length ? args : registry.games.map((g) => g.id)).filter(Boolean);

let bad = 0;
let unreadable = 0;
for (const id of ids) {
  let tree;
  try {
    tree = JSON.parse(
      execFileSync('gh', ['api', `repos/${ORG}/${id}/git/trees/HEAD?recursive=1`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 256 * 1024 * 1024,
      }),
    );
  } catch (e) {
    unreadable++;
    console.log(`UNREADABLE ${id}: ${String(e.stderr ?? e.message).split('\n')[0]}`);
    continue;
  }
  const offenders = findCommittedArtifacts(
    (tree.tree ?? []).filter((n) => n.type === 'blob').map((n) => n.path),
  );
  if (offenders.length) {
    bad++;
    console.log(`TRACKED ${id}: ${offenders.length} e.g. ${offenders.slice(0, 3).join(', ')}`);
  }
}
console.log(
  `\n${ids.length} repos scanned, ${bad} track build artifacts, ${unreadable} unreadable`,
);
process.exit(bad > 0 ? 1 : 0);
