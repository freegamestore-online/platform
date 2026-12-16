import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INVERSION_BASE,
  invertScore,
  isRawSecondsRow,
  planMigration,
  RAW_MAX,
  toD1Time,
} from './migrate-leaderboard-score-inversion.mjs';

const CUTOFF = '2026-11-05T04:08:19Z';
const OLD = '2026-10-20 12:00:00';
const NEW = '2026-11-10 12:00:00';

test('toD1Time formats like SQLite datetime()', () => {
  assert.equal(toD1Time(CUTOFF), '2026-11-05 04:08:19');
});

test('old raw rows are inverted, including score 0 and the top of the raw range', () => {
  for (const score of [0, 1, 240, RAW_MAX - 1]) {
    assert.equal(isRawSecondsRow({ score, created_at: OLD }, CUTOFF), true, String(score));
    assert.equal(invertScore(score), INVERSION_BASE - score);
  }
});

test('score 99999 and 100000 and 100001 are never touched', () => {
  for (const score of [99999, 100000, 100001]) {
    assert.equal(isRawSecondsRow({ score, created_at: OLD }, CUTOFF), false, String(score));
  }
});

test('fresh inverted rows (score < 100000) are NOT flipped back', () => {
  assert.equal(isRawSecondsRow({ score: 99760, created_at: NEW }, CUTOFF), false);
  assert.equal(isRawSecondsRow({ score: 240, created_at: NEW }, CUTOFF), false);
});

test('idempotent: applying the plan and planning again changes nothing', () => {
  const rows = [
    { id: 1, score: 240, created_at: OLD },
    { id: 2, score: 0, created_at: OLD },
    { id: 3, score: 99760, created_at: NEW },
  ];
  const first = planMigration(rows, CUTOFF);
  assert.deepEqual(
    first.updates.map((u) => [u.id, u.after]),
    [
      [1, 99760],
      [2, 100000],
    ],
  );
  const applied = rows.map((r) => {
    const u = first.updates.find((x) => x.id === r.id);
    return u ? { ...r, score: u.after } : r;
  });
  assert.equal(planMigration(applied, CUTOFF).updates.length, 0);
});

test('old rows at or above RAW_MAX are skipped, not changed', () => {
  const plan = planMigration([{ id: 9, score: 60000, created_at: OLD }], CUTOFF);
  assert.equal(plan.updates.length, 0);
  assert.equal(plan.skipped.length, 1);
});

test('non-integer or negative scores are skipped', () => {
  assert.equal(isRawSecondsRow({ score: -5, created_at: OLD }, CUTOFF), false);
  assert.equal(isRawSecondsRow({ score: 12.5, created_at: OLD }, CUTOFF), false);
});
