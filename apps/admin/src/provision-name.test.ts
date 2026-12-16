import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  escapeJsString,
  escapeJsx,
  handlePublish,
  nameError,
  substituteTemplatePlaceholders,
} from './publish';

// #448: the provision name is written into App.tsx, Shell.tsx, vite.config.ts and
// CLAUDE.md. It is bounded like PATCH, and escaped for the context it lands in.

afterEach(() => vi.restoreAllMocks());

describe('nameError', () => {
  it('accepts an ordinary name, including unicode, quotes and punctuation', () => {
    for (const ok of ['Pong', 'Café Run', 'Bob\'s "Big" Game', 'a'.repeat(60), '  padded  ']) {
      expect(nameError(ok), ok).toBeNull();
    }
  });
  it('refuses a name over 60 characters (after trimming)', () => {
    expect(nameError('a'.repeat(61))).toMatch(/60 characters/);
    expect(nameError(` ${'a'.repeat(60)} `)).toBeNull();
  });
  it('refuses control characters and line separators', () => {
    for (const bad of ['a\nb', 'a\rb', 'a\u0000b', 'a\u001bb', 'a b', 'a\u007fb']) {
      expect(nameError(bad), JSON.stringify(bad)).toMatch(/control characters/);
    }
  });
});

describe('escaping', () => {
  it('escapeJsx makes text safe for JSX text and quoted attributes', () => {
    const out = escapeJsx("\"><script>{alert(1)}</script> & 'x'");
    expect(out).not.toMatch(/[<>"'{}]/);
    expect(out).toContain('&amp;');
  });
  it('escapeJsString makes text safe inside either kind of JS string literal', () => {
    const out = escapeJsString('a"b\'c\\d ');
    expect(() => new Function(`return "${out}"`)()).not.toThrow();
    expect(() => new Function(`return '${out}'`)()).not.toThrow();
    expect(new Function(`return "${out}"`)()).toBe('a"b\'c\\d ');
    expect(new Function(`return '${out}'`)()).toBe('a"b\'c\\d ');
  });
});

describe('provisioning', () => {
  it('rejects an over-long name before touching GitHub', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const res = await handlePublish(
      { name: 'x'.repeat(61) } as never,
      { GITHUB_TOKEN: 't' } as never,
    );
    expect(res.success).toBe(false);
    expect(res.steps[0]).toMatchObject({ name: 'Validation', status: 'fail' });
    expect(res.steps[0]!.detail).toMatch(/60 characters/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a name with a newline before touching GitHub', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const res = await handlePublish(
      { name: 'Game\n# injected' } as never,
      { GITHUB_TOKEN: 't' } as never,
    );
    expect(res.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('writes the name into each file escaped for that file', async () => {
    const hostile = `Evil" /> {process.exit()} <img onerror='x'> \\`;
    const templates: Record<string, string> = {
      'web/src/App.tsx': '<GameTopbar title="APPNAME" />',
      'web/src/components/Shell.tsx': '<h1>APPNAME</h1>',
      'web/vite.config.ts': 'name: "APPNAME", short_name: \'APPNAME\'',
      'CLAUDE.md': '# APPNAME',
    };
    const blobs: Record<string, string> = {};
    let blobIndex = 0;
    const blobPath: Record<string, string> = {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/git/ref/heads/main')) return Response.json({ object: { sha: 'head' } });
      if (url.includes('/git/commits/head')) return Response.json({ tree: { sha: 'base' } });
      const content = /\/contents\/(.+)$/.exec(url)?.[1];
      if (method === 'GET' && content) {
        return templates[content]
          ? Response.json({ content: btoa(templates[content]!) })
          : new Response('{}', { status: 404 });
      }
      if (method === 'POST' && url.endsWith('/git/blobs')) {
        const id = `blob${blobIndex++}`;
        blobs[id] = JSON.parse(String(init?.body)).content;
        return Response.json({ sha: id }, { status: 201 });
      }
      if (method === 'POST' && url.endsWith('/git/trees')) {
        for (const item of JSON.parse(String(init?.body)).tree) blobPath[item.path] = item.sha;
        return Response.json({ sha: 'tree' }, { status: 201 });
      }
      if (method === 'POST' && url.endsWith('/git/commits')) {
        return Response.json(
          { sha: 'commit', message: JSON.parse(String(init?.body)).message },
          { status: 201 },
        );
      }
      if (method === 'PATCH') return Response.json({ ref: 'refs/heads/main' });
      return Response.json({});
    });
    const step = await substituteTemplatePlaceholders(
      { GITHUB_TOKEN: 't' } as never,
      'org',
      'evil',
      hostile,
    );
    expect(step.status).toBe('ok');
    const written = (path: string) => blobs[blobPath[path]!]!;

    // JSX: no raw quote, brace or angle bracket survives from the name.
    const app = written('web/src/App.tsx');
    expect(app).toBe(`<GameTopbar title="${escapeJsx(hostile)}" />`);
    expect(app.slice('<GameTopbar title="'.length, -'" />'.length)).not.toMatch(/["{}<>]/);
    expect(written('web/src/components/Shell.tsx')).not.toContain('<img');
    // JS: both string literals still parse and hold the exact name.
    const vite = written('web/vite.config.ts');
    expect(() => new Function(`return ({${vite}})`)()).not.toThrow();
    expect(new Function(`return ({${vite}})`)()).toEqual({ name: hostile, short_name: hostile });
  });

  // #430: template-game-canvas's App.test.tsx reads localStorage "APPNAME-best", the same
  // key App.tsx writes. It was not in the rewrite list, so every new game's first deploy
  // failed "No template placeholders", and the two files must agree on the key.
  it('rewrites the template App.test.tsx with the same key as App.tsx', async () => {
    const files: Record<string, string> = {
      'web/src/App.tsx': 'useHighScore("APPNAME-best")',
      'web/src/App.test.tsx': 'localStorage.getItem("APPNAME-best")',
    };
    const blobs: string[] = [];
    const paths: Record<string, string> = {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/git/ref/heads/main')) return Response.json({ object: { sha: 'head' } });
      if (url.includes('/git/commits/head')) return Response.json({ tree: { sha: 'base' } });
      const content = /\/contents\/(.+)$/.exec(url)?.[1];
      if (method === 'GET' && content) {
        return files[content] !== undefined
          ? Response.json({ content: btoa(files[content]!) })
          : new Response('{}', { status: 404 });
      }
      if (method === 'POST' && url.endsWith('/git/blobs')) {
        blobs.push(JSON.parse(String(init?.body)).content);
        return Response.json({ sha: `b${blobs.length - 1}` }, { status: 201 });
      }
      if (method === 'POST' && url.endsWith('/git/trees')) {
        for (const t of JSON.parse(String(init?.body)).tree)
          paths[t.path] = blobs[Number(t.sha.slice(1))]!;
        return Response.json({ sha: 'tree' }, { status: 201 });
      }
      if (method === 'POST' && url.endsWith('/git/commits'))
        return Response.json({ sha: 'commit' }, { status: 201 });
      return Response.json({ ref: 'refs/heads/main' });
    });
    const step = await substituteTemplatePlaceholders(
      { GITHUB_TOKEN: 't' } as never,
      'org',
      'g',
      'E2E Create Canary',
    );
    expect(step.status).toBe('ok');
    expect(paths['web/src/App.tsx']).toBe('useHighScore("E2E Create Canary-best")');
    expect(paths['web/src/App.test.tsx']).toBe('localStorage.getItem("E2E Create Canary-best")');
    for (const text of Object.values(paths)) expect(text).not.toContain('APPNAME');
  });

  // #532: the templates' own self-check holds the literal APPNAME and fails a new
  // game's first `fgs check`, so the naming commit drops it.
  describe('the template-only compliance.yml (#532)', () => {
    const SELF_CHECK = '.github/workflows/compliance.yml';
    async function naming(files: Record<string, string>) {
      let tree: Array<{ path: string; sha: string | null }> | undefined;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/git/ref/heads/main')) return Response.json({ object: { sha: 'head' } });
        if (url.includes('/git/commits/head')) return Response.json({ tree: { sha: 'base' } });
        const content = /\/contents\/(.+)$/.exec(url)?.[1];
        if (method === 'GET' && content) {
          return files[content] !== undefined
            ? Response.json({ content: btoa(files[content]!) })
            : new Response('{}', { status: 404 });
        }
        if (method === 'POST' && url.endsWith('/git/blobs')) return Response.json({ sha: 'blob' });
        if (method === 'POST' && url.endsWith('/git/trees')) {
          tree = JSON.parse(String(init?.body)).tree;
          return Response.json({ sha: 'tree' }, { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/git/commits'))
          return Response.json({ sha: 'commit' }, { status: 201 });
        return Response.json({ ref: 'refs/heads/main' });
      });
      const step = await substituteTemplatePlaceholders(
        { GITHUB_TOKEN: 't' } as never,
        'org',
        'g',
        'G',
      );
      return { step, tree };
    }

    it('deletes it from the new game while it still carries APPNAME', async () => {
      const { step, tree } = await naming({
        'CLAUDE.md': '# APPNAME',
        [SELF_CHECK]: 'run: grep -rlI APPNAME . | xargs sed -i s/APPNAME/x/',
      });
      expect(step.status).toBe('ok');
      expect(tree).toContainEqual({ path: SELF_CHECK, mode: '100644', type: 'blob', sha: null });
    });

    it('does so even when nothing else needs naming', async () => {
      const { step, tree } = await naming({ [SELF_CHECK]: '# APPNAME' });
      expect(step.status).toBe('ok');
      expect(tree).toEqual([{ path: SELF_CHECK, mode: '100644', type: 'blob', sha: null }]);
    });

    it("leaves a compliance.yml that is the game's own (no APPNAME), or none, alone", async () => {
      expect((await naming({ 'CLAUDE.md': '# APPNAME', [SELF_CHECK]: 'name: mine' })).tree).toEqual(
        [expect.objectContaining({ path: 'CLAUDE.md' })],
      );
      expect((await naming({ 'CLAUDE.md': '# APPNAME' })).tree).toEqual([
        expect.objectContaining({ path: 'CLAUDE.md' }),
      ]);
    });
  });
});
