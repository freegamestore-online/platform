import assert from 'node:assert/strict';
import test from 'node:test';
import { ignoreAdditions, MESSAGE, updatedGitignore } from './fleet-untrack-artifacts.mjs';

test('a missing .gitignore gets all three entries', () => {
  assert.deepEqual(ignoreAdditions(null), ['node_modules/', 'dist/', '.DS_Store']);
  assert.equal(updatedGitignore(null), 'node_modules/\ndist/\n.DS_Store\n');
});

test('entries already present in any common spelling are not repeated', () => {
  const text = 'node_modules\n/dist/\n**/.DS_Store\n';
  assert.deepEqual(ignoreAdditions(text), []);
  assert.equal(updatedGitignore(text), null);
});

test('only the missing entries are appended, after a newline when the file lacks one', () => {
  assert.equal(updatedGitignore('node_modules/\n.env'), 'node_modules/\n.env\ndist/\n.DS_Store\n');
  assert.deepEqual(ignoreAdditions('dist\r\n'), ['node_modules/', '.DS_Store']);
});

test('the commit does not trigger a deploy and names the issues', () => {
  assert.match(MESSAGE, /\[skip ci\]/);
  assert.match(MESSAGE, /#558/);
});
