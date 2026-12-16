import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// #435: the design-system lint must scan inline styles in .tsx/.jsx, ban --error,
// and ignore build output.
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), 'check-design-system.sh');

function lint(files, { git = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dslint-'));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    if (git) {
      const g = (...a) =>
        execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir });
      g('init', '-q');
      g('add', '-f', '-A');
      g('commit', '-q', '-m', 'x');
    }
    const r = spawnSync('bash', [SCRIPT, dir], { encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a clean tree passes', () => {
  const r = lint({
    'a.css': ':root { --paper: #fff; --danger: red; }',
    'b.tsx': '<div style={{ color: "var(--ink)" }} />',
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /OK/);
});

test('banned aliases in a .css file fail', () => {
  const r = lint({ 'a.css': '.x { color: var(--surface); }' });
  assert.equal(r.status, 1);
  assert.match(r.out, /banned CSS variable/);
});

test('banned aliases in .tsx and .jsx inline styles fail (the gap in #435)', () => {
  for (const file of ['Card.tsx', 'Card.jsx']) {
    const r = lint({
      [file]: 'const s = { background: "var(--glass)", border: "1px solid var(--border)" };',
    });
    assert.equal(r.status, 1, file);
    assert.match(r.out, new RegExp(file));
  }
});

test('--error is banned in favour of --danger', () => {
  assert.equal(lint({ 'a.tsx': 'const c = "var(--error)";' }).status, 1);
  assert.equal(lint({ 'a.css': ':root { --error: #f00; }' }).status, 1);
  assert.equal(lint({ 'a.css': ':root { --danger: #f00; }' }).status, 0);
});

test('compound names like --icon-bg and --border-width are not matched', () => {
  const r = lint({ 'a.css': '.x { color: var(--icon-bg); width: var(--border-width); }' });
  assert.equal(r.status, 0, r.out);
});

test('build output and node_modules are never read, with or without git', () => {
  const dirty = {
    'ok.css': ':root { --paper: #fff; }',
    'web/dist/app.css': '.x { color: var(--surface); }',
    'node_modules/pkg/a.tsx': 'const c = "var(--glass)";',
  };
  assert.equal(lint(dirty).status, 0);
  assert.equal(lint(dirty, { git: true }).status, 0);
});

test('test files and the compliance package are not judged', () => {
  assert.equal(lint({ 'a.test.tsx': 'var(--surface)' }).status, 0);
  assert.equal(lint({ 'packages/compliance/x.ts': 'localStorage.getItem("theme")' }).status, 0);
});

test('dark-mode and theme-key rules still fail', () => {
  assert.equal(lint({ 'a.css': 'html.dark .x { color: red; }' }).status, 1);
  assert.equal(lint({ 'a.ts': 'localStorage.setItem("theme", "dark")' }).status, 1);
  assert.equal(lint({ 'a.ts': 'localStorage.setItem("stores-theme", "dark")' }).status, 0);
  assert.equal(lint({ 'a.ts': 'document.documentElement.classList.add("dark")' }).status, 1);
});

test('this repo passes its own lint', () => {
  const r = spawnSync('bash', [SCRIPT, resolve(dirname(SCRIPT), '..')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
