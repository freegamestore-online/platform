import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mapFileSource } from '../lib/file-source.js';
import { fsFileSource } from '../lib/fs-file-source.js';
import { checkNoCommittedArtifacts, findCommittedArtifacts } from './no-committed-artifacts.js';

describe('findCommittedArtifacts', () => {
  it('flags node_modules and dist at any depth, and .DS_Store anywhere', () => {
    expect(
      findCommittedArtifacts([
        'node_modules/a/index.js',
        'web/dist/index.html',
        'dist/app.js',
        '.DS_Store',
        'web/src/.DS_Store',
        'a/node_modules/b/c.js',
      ]),
    ).toHaveLength(6);
  });

  it('leaves look-alikes and normal files alone', () => {
    expect(
      findCommittedArtifacts([
        'web/src/App.tsx',
        'distance.ts', // starts with dist, is not the directory
        'web/src/dist.ts', // a file called dist.ts
        'src/node_modules_notes.md',
        'docs/DS_Store.md',
        'web/public/dist-icon.png',
      ]),
    ).toEqual([]);
  });
});

describe('checkNoCommittedArtifacts', () => {
  it('passes when nothing is tracked that should not be', async () => {
    const r = await checkNoCommittedArtifacts(mapFileSource(new Map([['web/src/App.tsx', '']])));
    expect(r.status).toBe('pass');
  });

  it('fails on a tracked dist, with the paths and a fix', async () => {
    const r = await checkNoCommittedArtifacts(
      mapFileSource(
        new Map([
          ['web/dist/index.html', ''],
          ['.DS_Store', ''],
        ]),
      ),
    );
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('web/dist/index.html');
    expect(r.detail).toContain('2 tracked');
    expect(r.suggestions?.join(' ')).toMatch(/git rm/);
  });

  it('sees tracked artifacts that list() hides', async () => {
    const source = mapFileSource(new Map([['node_modules/x/y.js', '']]));
    const listed: string[] = [];
    for await (const p of source.list()) listed.push(p);
    expect(listed).toEqual([]); // the noise-dir filter hides it
    expect((await checkNoCommittedArtifacts(source)).status).toBe('fail');
  });

  it('truncates a long offender list', async () => {
    const files = new Map<string, string>();
    for (let i = 0; i < 9; i++) files.set(`dist/f${i}.js`, '');
    const r = await checkNoCommittedArtifacts(mapFileSource(files));
    expect(r.detail).toContain('and 4 more');
  });

  it('skips when the source cannot say what is tracked', async () => {
    const source = { ...mapFileSource(new Map()), listTracked: undefined };
    expect((await checkNoCommittedArtifacts(source)).status).toBe('pass');
    expect(
      (await checkNoCommittedArtifacts({ ...source, listTracked: async () => null })).detail,
    ).toMatch(/skipped/);
  });
});

describe('fsFileSource.listTracked on a real git repo', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });

  it('fails only for what is committed, not for a gitignored build output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'artifacts-'));
    try {
      git(dir, 'init', '-q');
      writeFileSync(join(dir, '.gitignore'), 'dist\nnode_modules\n');
      mkdirSync(join(dir, 'web/dist'), { recursive: true });
      writeFileSync(join(dir, 'web/dist/built.js'), 'x');
      writeFileSync(join(dir, 'app.ts'), 'x');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'init');
      // dist exists on disk but is ignored: not tracked, so it passes.
      expect((await checkNoCommittedArtifacts(fsFileSource(dir))).status).toBe('pass');

      git(dir, 'add', '-f', 'web/dist/built.js');
      git(dir, 'commit', '-q', '-m', 'oops');
      const r = await checkNoCommittedArtifacts(fsFileSource(dir));
      expect(r.status).toBe('fail');
      expect(r.detail).toContain('web/dist/built.js');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is unknown outside a git checkout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'artifacts-nogit-'));
    try {
      expect(await fsFileSource(dir).listTracked?.()).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
