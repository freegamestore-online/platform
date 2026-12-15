import assert from 'node:assert/strict';
import test from 'node:test';
import { atLeast, chromeGaps, rangeFloor } from './check-template-sdk.mjs';
import { TEMPLATES } from './sync-game-templates.mjs';

const pkg = (range) => JSON.stringify({ dependencies: { '@freegamestore/games': range } });
const good = { 'web/src/App.tsx': 'import { StartScreen, GameResultScreen } from "x";' };

test('rangeFloor reads the lowest version of a range', () => {
  assert.deepEqual(rangeFloor('^0.20.3'), [0, 20, 3]);
  assert.deepEqual(rangeFloor('~1.2.0'), [1, 2, 0]);
  assert.equal(rangeFloor('latest'), null);
  assert.equal(rangeFloor(undefined), null);
});

test('atLeast compares against 0.20.0', () => {
  assert.equal(atLeast([0, 20, 0]), true);
  assert.equal(atLeast([0, 21, 0]), true);
  assert.equal(atLeast([1, 0, 0]), true);
  assert.equal(atLeast([0, 19, 9]), false);
  assert.equal(atLeast(null), false);
});

test('a current template has no gaps', () => {
  assert.deepEqual(chromeGaps(pkg('^0.20.3'), good), []);
});

test('an old SDK and missing screens are each reported', () => {
  const gaps = chromeGaps(pkg('^0.19.1'), { 'web/src/App.tsx': 'GameShell only' });
  assert.equal(gaps.length, 3);
  assert.match(gaps[0], /0\.19\.1/);
  assert.match(gaps.join(), /StartScreen/);
  assert.match(gaps.join(), /GameResultScreen/);
});

test('a missing dependency or bad package.json is reported', () => {
  assert.match(chromeGaps('{}', good)[0], /missing/);
  assert.match(chromeGaps('not json', good)[0], /not valid JSON/);
});

test('the check covers all ten templates', () => {
  assert.equal(TEMPLATES.length, 10);
});
