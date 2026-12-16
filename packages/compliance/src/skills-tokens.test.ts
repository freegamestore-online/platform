import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GAME_REQUIRED_TOKENS } from './checks/brand-tokens.js';
import { BANNED_ALIASES } from './checks/css-discipline.js';

// #423: SKILLS.md and the compliance checks must agree on the token list, so an
// agent following SKILLS.md never deletes a token the "Brand tokens defined"
// check requires.
const skills = readFileSync(
  resolve(import.meta.dirname, '../../../sites/freegamestore/SKILLS.md'),
  'utf8',
);
const line = skills.split(/\r?\n/).find((l) => l.startsWith('- **CSS Variables**'));

describe('SKILLS.md CSS Variables line agrees with compliance (#423)', () => {
  it('exists', () => {
    expect(line).toBeDefined();
  });

  it('names every token a game must declare', () => {
    for (const token of GAME_REQUIRED_TOKENS) expect(line).toContain(`\`${token}\``);
  });

  it('names every banned alias as retired, and no required token is banned', () => {
    for (const token of BANNED_ALIASES) expect(line).toContain(`\`${token}\``);
    for (const token of GAME_REQUIRED_TOKENS) expect(BANNED_ALIASES).not.toContain(token);
  });

  it('tells agents to use --danger, which the banned-alias suggestion also recommends', () => {
    expect(line).toContain('`--danger`');
    expect(line).toMatch(/not `--error`/);
  });
});
