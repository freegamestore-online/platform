// #493: the parity checklist in CONTRIBUTING.md must list every pair from the issue.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const doc = readFileSync(resolve(root, 'CONTRIBUTING.md'), 'utf8');
const rows = doc
  .slice(doc.indexOf('## Cross-store parity checklist'))
  .split(/\r?\n/)
  .filter((l) => l.startsWith('|'));

test('parity table lists the CLI session TTL constant row', () => {
  const row = rows.find((r) => r.startsWith('| CLI session TTL constant'));
  assert.ok(row, 'missing CLI session TTL constant row');
  assert.match(row, /freeappstore-online\/platform#531/);
});

test('parity table MCP rate-limit row cites guards.ts', () => {
  const row = rows.find((r) => r.startsWith('| MCP rate'));
  assert.ok(row, 'missing MCP rate limits row');
  assert.match(row, /workers\/mcp\/src\/guards\.ts/);
});
