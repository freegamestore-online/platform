import { act, renderHook } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ currentId: 'session-a' }));
vi.mock('../lib/errorReporter', () => ({ reportError: vi.fn() }));
vi.mock('./useProjects', async (original) => ({
  ...(await original<typeof import('./useProjects')>()),
  useProjects: () => ({
    currentId: h.currentId,
    projects: [],
    loading: false,
    loadError: false,
    reload: vi.fn(),
    create: vi.fn(),
    switchTo: vi.fn(),
    openGame: vi.fn(),
    startFreshChat: vi.fn(),
    rename: vi.fn(),
    markDeployed: vi.fn(),
    deleteProject: vi.fn(),
  }),
}));

import { useAgent } from './useAgent';

const ID = '12345678-1234-1234-1234-123456789abc';
const AI = { provider: 'github', model: 'test', temperature: 0.7, maxTokens: 100 };
const task = (status: 'running' | 'completed' = 'running') => ({
  id: ID,
  prompt: 'fix controls',
  status,
  startedAt: 10,
  activities: [],
  changedFiles: [],
});
const history = (status: 'running' | 'completed' = 'running') =>
  new Response(
    JSON.stringify({
      tasks: [task(status)],
      messages: [
        { role: 'user', content: 'fix controls', turnId: ID },
        { role: 'assistant', content: 'Existing run', turnId: ID },
      ],
    }),
  );
const stream = (events: unknown[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
beforeEach(() => {
  h.currentId = 'session-a';
});

describe('prompt task and reconnect safety', () => {
  it('accepts a same-render send once under StrictMode and records the server turn', async () => {
    const fetcher = vi.fn().mockResolvedValue(
      stream([
        { type: 'task', data: JSON.stringify(task('completed')) },
        { type: 'text', data: 'Done.' },
      ]),
    );
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => useAgent('account-a'), { wrapper: StrictMode });
    await act(async () => {
      await Promise.all([
        result.current.sendMessage('fix controls', AI),
        result.current.sendMessage('duplicate', AI),
      ]);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.current.tasks[0]?.id).toBe(ID);
    expect(result.current.acceptedTurnId).toBe(ID);
    expect(result.current.messages.filter((message) => message.role === 'user')).toEqual([
      { role: 'user', content: 'fix controls', turnId: ID },
    ]);
  });

  it('keeps a rejected busy prompt unaccepted and reads the existing run without posting it again', async () => {
    vi.useFakeTimers();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'turn_in_progress' }), { status: 429 }),
      )
      .mockResolvedValueOnce(history())
      .mockResolvedValueOnce(history('completed'));
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => useAgent('account-a'));
    let sent: Promise<boolean>;
    await act(async () => {
      sent = result.current.sendMessage('unsent prompt', AI);
      await Promise.resolve();
    });
    expect(result.current.isStreaming).toBe(true);
    expect(result.current.recovering).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      expect(await sent).toBe(false);
    });
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/chat'))).toHaveLength(1);
    expect(result.current.messages.some((message) => message.content === 'unsent prompt')).toBe(
      false,
    );
    expect(result.current.tasks[0]?.status).toBe('completed');
    expect(result.current.acceptedTurnId).toBeNull();
  });

  it('restores and follows an active run on reload without a chat request', async () => {
    vi.useFakeTimers();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(history())
      .mockResolvedValueOnce(history())
      .mockResolvedValueOnce(history('completed'));
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => useAgent('account-a'));
    let restoring: Promise<void>;
    await act(async () => {
      restoring = result.current.loadHistory();
      await Promise.resolve();
    });
    expect(result.current.isStreaming).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await restoring;
    });
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.tasks[0]?.status).toBe('completed');
    expect(result.current.acceptedTurnId).toBeNull();
    expect(fetcher.mock.calls.every(([url]) => String(url).endsWith('/history'))).toBe(true);
  });

  it('discards an old account history response, including an account round trip', async () => {
    let release!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      ),
    );
    const { result, rerender } = renderHook(({ owner }) => useAgent(owner), {
      initialProps: { owner: 'account-a' },
    });
    let pending: Promise<void>;
    act(() => {
      pending = result.current.loadHistory();
    });
    rerender({ owner: 'account-b' });
    rerender({ owner: 'account-a' });
    await act(async () => {
      release(history('completed'));
      await pending;
    });
    expect(result.current.tasks).toEqual([]);
    expect(result.current.messages.some((message) => message.content === 'Existing run')).toBe(
      false,
    );
  });

  it('never includes raw tool output in the rendered transcript', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        stream([
          { type: 'task', data: JSON.stringify(task('completed')) },
          {
            type: 'tool_call',
            data: JSON.stringify({
              id: 'search1',
              name: 'search_files',
              turnId: ID,
              query: 'controls',
              phase: 'running',
            }),
          },
          {
            type: 'tool_result',
            data: JSON.stringify({
              id: 'search1',
              name: 'search_files',
              turnId: ID,
              phase: 'completed',
              result: 'PRIVATE_SOURCE',
              searchResult: {
                matchCount: 2,
                fileCount: 1,
                references: [{ path: 'src/game.ts', line: 12 }],
                referencesLimited: false,
              },
            }),
          },
        ]),
      ),
    );
    const { result } = renderHook(() => useAgent('account-a'));
    await act(async () => {
      await result.current.sendMessage('search', AI);
    });
    expect(JSON.stringify(result.current.messages)).not.toContain('PRIVATE_SOURCE');
    expect(
      result.current.messages.find((message) => message.activity)?.activity?.searchResult
        ?.matchCount,
    ).toBe(2);
  });
});

describe('recovery boundaries', () => {
  it.each([401, 403])(
    'stops recovery on HTTP %i and keeps unknown acceptance false',
    async (status) => {
      const fetcher = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValue(new Response('{}', { status }));
      vi.stubGlobal('fetch', fetcher);
      const { result } = renderHook(() => useAgent('account-a'));
      await act(async () => {
        expect(await result.current.sendMessage('possibly sent', AI)).toBe(false);
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(result.current.error).toMatch(/Sign in again/);
      expect(result.current.needsRecovery).toBe(true);
      act(() => result.current.dismissError());
      await act(async () => {
        expect(await result.current.sendMessage('unsafe retry', AI)).toBe(false);
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(result.current.isStreaming).toBe(false);
    },
  );

  it('does not report success from an empty legacy task ledger', async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(new Response(JSON.stringify({ tasks: [], messages: [], running: false })));
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => useAgent('account-a'));
    await act(async () => {
      expect(await result.current.sendMessage('possibly sent', AI)).toBe(false);
    });
    expect(result.current.error).toMatch(/no confirmed outcome/);
  });

  it('follows a legacy active run even when it has no task record', async () => {
    vi.useFakeTimers();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ tasks: [], running: true })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ tasks: [], running: true })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ tasks: [], running: false })));
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => useAgent('account-a'));
    let restoring: Promise<void>;
    await act(async () => {
      restoring = result.current.loadHistory();
      await Promise.resolve();
    });
    expect(result.current.isStreaming).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await restoring;
    });
    expect(result.current.error).toMatch(/no confirmed outcome/);
    expect(result.current.tasks).toEqual([]);
  });

  it('keeps a running task busy when a global deployment badge says live', async () => {
    vi.useFakeTimers();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ type: 'task', data: JSON.stringify(task()) })}\n\n`,
          ),
        );
      },
    });
    const fetcher = vi.fn((url: string) =>
      Promise.resolve(url.endsWith('/chat') ? new Response(body) : history()),
    );
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => useAgent('account-a'));
    let sending: Promise<boolean>;
    await act(async () => {
      sending = result.current.sendMessage('fix controls', AI);
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(result.current.isStreaming).toBe(true);
    expect(fetcher.mock.calls.some(([url]) => url.endsWith('/sessions'))).toBe(false);
    await act(async () => {
      streamController.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ type: 'task', data: JSON.stringify(task('completed')) })}\n\n`,
        ),
      );
      streamController.close();
      await sending;
    });
  });
});
