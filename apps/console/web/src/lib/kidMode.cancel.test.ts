import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mode = { enabled: true, age: '8' as const, vibe: 'funny' as const };
beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());
describe('kid rewrite request ownership', () => {
  it('removes cancelled waiters rather than sending them after a slot becomes free', async () => {
    const pending: Array<(response: Response) => void> = [];
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve)));
    vi.stubGlobal('fetch', fetcher);
    const { fetchKidVersion } = await import('./kidMode');
    const active = [1, 2, 3].map((n) => fetchKidVersion(`Active private reply ${n}`, mode));
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledTimes(3);
    const controller = new AbortController();
    const queued = fetchKidVersion('Old account queued text', mode, controller.signal).catch(
      (error: Error) => error.name,
    );
    controller.abort();
    expect(await queued).toBe('AbortError');
    pending.forEach((resolve) => {
      resolve(Response.json({ kid: 'A cached friendly reply' }));
    });
    await Promise.all(active);
    expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher.mockImplementation(async () => Response.json({ kid: 'A new account reply' }));
    expect(await fetchKidVersion('A fresh reply after the queue clears', mode)).toBe(
      'A new account reply',
    );
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
  it('does not cache an aborted late network response', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetcher);
    const { fetchKidVersion } = await import('./kidMode');
    const controller = new AbortController();
    const cancelled = fetchKidVersion(
      'This reply belongs to the former scope',
      mode,
      controller.signal,
    ).catch((error: Error) => error.name);
    await Promise.resolve();
    controller.abort();
    finish(Response.json({ kid: 'Obsolete private rewrite' }));
    expect(await cancelled).toBe('AbortError');
    fetcher.mockImplementation(async () => Response.json({ kid: 'Fresh rewrite' }));
    expect(await fetchKidVersion('This reply belongs to the former scope', mode)).toBe(
      'Fresh rewrite',
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('does not initiate a request for an already aborted owner', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const { fetchKidVersion } = await import('./kidMode');
    const controller = new AbortController();
    controller.abort();
    await expect(
      fetchKidVersion('A cancelled request', mode, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
