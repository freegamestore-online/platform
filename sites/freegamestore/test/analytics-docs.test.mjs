import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// #419: the privacy rules must not say "ZERO analytics" without naming the platform
// analytics exception, because the host injects api.freegamestore.online/v1/analytics.js.
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const docs = {
  'SKILLS.md': read('../SKILLS.md'),
  'contribute.html': read('../contribute.html'),
  'agent template': read('../../../workers/agent/src/template.ts'),
};

test('every privacy statement acknowledges the platform analytics exception', () => {
  for (const [name, text] of Object.entries(docs)) {
    assert.match(text, /platform (usage )?analytics/i, name);
  }
});

test('SKILLS.md and the agent template tell games not to add their own analytics', () => {
  assert.match(docs['SKILLS.md'], /Do not add your own analytics/);
  assert.match(docs['agent template'], /do not add your own/);
});

test('the loader the docs describe is the one the host serves', () => {
  assert.match(docs['SKILLS.md'], /api\.freegamestore\.online\/v1\/analytics\.js/);
  assert.match(read('../../../workers/host/src/analytics.ts'), /api\.freegamestore\.online\/v1\/analytics\.js/);
});
