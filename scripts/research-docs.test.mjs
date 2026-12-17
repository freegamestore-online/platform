import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// #543: the target audience analysis report lives in docs/research with a markdown companion.
const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'research');
const PDF = join(DIR, '02_target_audience_analysis.pdf');
const MD = join(DIR, '02_target_audience_analysis.md');

test('the PDF is committed and is a real PDF', () => {
  assert.ok(existsSync(PDF));
  assert.equal(readFileSync(PDF).subarray(0, 5).toString('latin1'), '%PDF-');
});

test('the markdown companion exists with its headings and links to the PDF', () => {
  const md = readFileSync(MD, 'utf8');
  for (const heading of ['# Target Audience Analysis', '## Overview', '## Key Audience Segments']) {
    assert.ok(md.includes(heading), heading);
  }
  assert.ok(md.includes('(./02_target_audience_analysis.pdf)'));
});

// #546: an external FreeAppStore proposal is archived by link, clearly not FGS guidance.
test('the issue 546 brand proposal is archived as an external FreeAppStore proposal', () => {
  const md = readFileSync(
    join(DIR, 'freegamestore-online-platform-issue-546-brand-guidelines.md'),
    'utf8',
  );
  assert.match(md, /NOT FreeGameStore brand guidance/);
  assert.ok(md.includes('adith-jude'));
  assert.ok(md.includes('2026-11-29'));
  assert.ok(md.includes('FreeAppStore Complete Brand Strategy and Visual Identity'));
  assert.ok(
    md.includes(
      'https://github.com/user-attachments/files/35562421/FreeAppStore_Complete_Brand_Strategy_and_Visual_Identity.pdf',
    ),
  );
});

// #349: the Triple Tile Match plan records that nothing is published and why there is no registry entry.
test('the Triple Tile Match plan says it is unpublished and has no hand-written registry entry', () => {
  const plan = readFileSync(join(DIR, '..', 'game-plans', 'triple-tile-match.md'), 'utf8');
  assert.match(plan, /not published/i);
  assert.match(plan, /fgs publish/);
  const registry = JSON.parse(
    readFileSync(join(DIR, '..', '..', 'sites', 'freegamestore', 'registry.json'), 'utf8'),
  );
  assert.equal(
    registry.games.some((g) => g.id === 'triple-tile-match'),
    false,
  );
});
