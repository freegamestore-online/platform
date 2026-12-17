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
