// #211: the SDK showcase covers Mosaic Rush, Sort Puzzle and Snake, and is honest
// about which panels are live captures and which are mockups.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(resolve(root, 'showcase/index.html'), 'utf8');
const md = readFileSync(resolve(root, 'showcase/before-after.md'), 'utf8');
const LABEL =
  'Representative mockup – SDK visual refresh, to be replaced with live captures once game adopts new SDK chrome';
const figures = [
  ...html.matchAll(/<figure data-game="([a-z-]+)" data-panel="(before|after)">(.*?)<\/figure>/gs),
];

test('every game has a before and an after panel', () => {
  for (const game of ['mosaic-rush', 'sort-puzzle', 'snake']) {
    for (const side of ['before', 'after']) {
      assert.ok(
        figures.some((f) => f[1] === game && f[2] === side),
        `${game} ${side} panel missing`,
      );
    }
  }
  assert.equal(figures.length, 6);
});

test('Sort Puzzle and Snake panels carry the mockup label, Mosaic Rush does not', () => {
  for (const [, game, , body] of figures) {
    if (game === 'mosaic-rush') assert.ok(!body.includes(LABEL), `${game} is not a mockup`);
    else assert.ok(body.includes(LABEL), `${game} panel needs the mockup label`);
  }
});

test('the page links the live Mosaic Rush captures', () => {
  assert.match(html, /mosaic-rush\/tree\/main\/docs\/showcase\/mosaic-rush/);
  assert.match(md, /mosaic-rush\/tree\/main\/docs\/showcase\/mosaic-rush/);
});

test('the write-up states which panels are mockups and covers all three games', () => {
  assert.ok(md.includes(LABEL));
  for (const h of ['## Mosaic Rush', '## Sort Puzzle', '## Snake']) assert.ok(md.includes(h), h);
  assert.doesNotMatch(md, /not live screenshots\.\*\*/);
});
