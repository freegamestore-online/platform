import assert from 'node:assert/strict';
import test from 'node:test';
import { fixDeployYml, hasNoFrozen, parseArgs, planRepo } from './fleet-lockfile-fix.mjs';

const LEGACY = `jobs:
  build:
    steps:
      - run: pnpm install --no-frozen-lockfile
      - run: pnpm build
`;

test('hasNoFrozen detects the flag and nothing else', () => {
  assert.equal(hasNoFrozen(LEGACY), true);
  assert.equal(hasNoFrozen('run: pnpm install --frozen-lockfile'), false);
  assert.equal(hasNoFrozen('run: pnpm install'), false);
  assert.equal(hasNoFrozen(null), false);
  assert.equal(hasNoFrozen(undefined), false);
});

test('fixDeployYml rewrites every occurrence and leaves the rest alone', () => {
  const two = `${LEGACY}      - run: pnpm install --no-frozen-lockfile --ignore-scripts\n`;
  const fixed = fixDeployYml(two);
  assert.equal(hasNoFrozen(fixed), false);
  assert.equal(fixed.split('--frozen-lockfile').length - 1, 2);
  assert.ok(fixed.includes('pnpm install --frozen-lockfile --ignore-scripts'));
  assert.ok(fixed.includes('- run: pnpm build'));
  assert.equal(fixDeployYml(fixed), fixed, 'idempotent');
});

test('planRepo: a clean repo needs nothing', () => {
  const p = planRepo({
    deploy: 'run: pnpm install --frozen-lockfile',
    updateDeps: null,
    hasLockfile: true,
  });
  assert.deepEqual(p, { patchDeploy: false, deleteUpdateDeps: false, review: [], clean: true });
});

test('planRepo: legacy repo gets both fixes', () => {
  const p = planRepo({ deploy: LEGACY, updateDeps: 'name: update-deps', hasLockfile: true });
  assert.equal(p.patchDeploy, true);
  assert.equal(p.deleteUpdateDeps, true);
  assert.equal(p.clean, false);
  assert.deepEqual(p.review, []);
});

test('planRepo: update-deps alone is enough to need a fix', () => {
  const p = planRepo({ deploy: null, updateDeps: 'x', hasLockfile: false });
  assert.equal(p.deleteUpdateDeps, true);
  assert.equal(p.patchDeploy, false);
  assert.equal(p.clean, false);
});

test('planRepo: no lockfile means hand review, never an automatic patch', () => {
  const p = planRepo({ deploy: LEGACY, updateDeps: null, hasLockfile: false });
  assert.equal(p.patchDeploy, false);
  assert.equal(p.review.length, 1);
  assert.equal(p.clean, false);
});

test('planRepo: an empty update-deps file still counts as present', () => {
  assert.equal(
    planRepo({ deploy: null, updateDeps: '', hasLockfile: true }).deleteUpdateDeps,
    true,
  );
});

test('parseArgs: dry run by default, --apply and --check opt in, repos pass through', () => {
  assert.deepEqual(parseArgs([]), { apply: false, check: false, repos: [] });
  assert.deepEqual(parseArgs(['--apply', 'chess']), {
    apply: true,
    check: false,
    repos: ['chess'],
  });
  assert.deepEqual(parseArgs(['--check']), { apply: false, check: true, repos: [] });
});
