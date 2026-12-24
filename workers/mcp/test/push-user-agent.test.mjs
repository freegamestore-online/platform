// GitHub answers 403 with a plain-text body when User-Agent is missing, which
// broke every update_files push. pushFiles must send one on every request.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (/^\.\.?\//.test(specifier) && specifier.endsWith('.js')) {
        return nextResolve(specifier.replace(/\.js$/, '.ts'), context);
      }
      throw err;
    }
  },
});

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { pushFiles } = await import(pathToFileURL(resolve(root, 'src/github.ts')).href);

const json = (body) => new Response(JSON.stringify(body), { status: 200 });

test('pushFiles sends a User-Agent on every GitHub request', async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), ua: new Headers(init?.headers).get('user-agent') });
    const u = String(url);
    if (u.includes('/git/ref/heads/main')) return json({ object: { sha: 'p1' } });
    if (u.includes('/git/commits/p1')) return json({ tree: { sha: 't0' } });
    if (u.endsWith('/git/blobs')) return json({ sha: 'b1' });
    if (u.endsWith('/git/trees')) return json({ sha: 't1' });
    if (u.endsWith('/git/commits')) return json({ sha: 'c1' });
    if (u.includes('/git/refs/heads/main')) return json({ ref: 'refs/heads/main' });
    throw new Error(`unexpected fetch: ${u}`);
  };
  try {
    const sha = await pushFiles('o', 'r', 'tok', new Map([['a.txt', { content: 'aGk=' }]]), 'm');
    assert.equal(sha, 'c1');
    assert.ok(seen.length >= 5);
    for (const r of seen) assert.ok(r.ua, `no User-Agent on ${r.url}`);
  } finally {
    globalThis.fetch = real;
  }
});
