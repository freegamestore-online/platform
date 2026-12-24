import { afterEach, describe, expect, it, vi } from 'vitest';
import { commitFiles } from './github-commit.js';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe('commitFiles', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends a User-Agent on every GitHub request', async () => {
    const seen: Array<Headers> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        seen.push(new Headers(init.headers));
        if (url.includes('/git/ref/heads/main')) return json({ object: { sha: 'p1' } });
        if (url.includes('/git/commits/p1')) return json({ tree: { sha: 't0' } });
        if (url.endsWith('/git/blobs')) return json({ sha: 'b1' });
        if (url.endsWith('/git/trees')) return json({ sha: 't1' });
        if (url.endsWith('/git/commits')) return json({ sha: 'c1' });
        if (url.includes('/git/refs/heads/main')) return json({ ref: 'refs/heads/main' });
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const result = await commitFiles({
      org: 'o',
      repo: 'r',
      token: 't',
      files: { 'a.txt': 'hi' },
      message: 'm',
    });

    expect(result.sha).toBe('c1');
    expect(seen.length).toBeGreaterThanOrEqual(5);
    for (const h of seen) expect(h.get('user-agent')).toBeTruthy();
  });
});
