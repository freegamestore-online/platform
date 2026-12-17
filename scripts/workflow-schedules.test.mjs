import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// #547: builds, tests and deploys run on merge to main + manual only. Platform jobs
// that stay on a schedule run rarely: at most daily, weekly where that is enough.
const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');

/** workflow file -> its cron expressions (each as written). */
function schedules() {
  const out = {};
  for (const file of readdirSync(DIR).filter((f) => f.endsWith('.yml'))) {
    const text = readFileSync(join(DIR, file), 'utf8');
    const crons = [...text.matchAll(/^\s*-\s*cron:\s*["']([^"']+)["']/gm)].map((m) => m[1]);
    if (crons.length) out[file] = crons;
  }
  return out;
}

const read = (file) => readFileSync(join(DIR, file), 'utf8');

test('the scheduled builds are gone and keep a manual trigger', () => {
  const s = schedules();
  for (const file of ['create-canary.yml', 'template-drift.yml', 'weekly-audit.yml']) {
    assert.equal(s[file], undefined, `${file} still has a schedule`);
    assert.match(read(file), /^\s*workflow_dispatch:/m, `${file} lost workflow_dispatch`);
  }
});

test('the remaining platform crons run at the agreed rare times', () => {
  const s = schedules();
  assert.deepEqual(s['prod-smoke.yml'], ['23 4 * * *']);
  assert.deepEqual(s['fleet-health.yml'], ['0 13 * * 1']);
  assert.deepEqual(s['scan-game-permissions.yml'], ['0 2 * * 1']);
});

test('no cron fires more than once a day', () => {
  for (const [file, crons] of Object.entries(schedules())) {
    for (const cron of crons) {
      const [minute, hour] = cron.split(/\s+/);
      assert.match(minute, /^\d+$/, `${file}: "${cron}" fires more than hourly`);
      assert.match(hour, /^\d+$/, `${file}: "${cron}" fires more than once a day`);
    }
  }
});

test('every scheduled workflow can still be run by hand', () => {
  for (const file of Object.keys(schedules())) {
    assert.match(read(file), /^\s*workflow_dispatch:/m, `${file} has no workflow_dispatch`);
  }
});
