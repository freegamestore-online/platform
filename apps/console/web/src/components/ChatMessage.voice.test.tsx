import { act, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rewrite: vi.fn() }));
vi.mock('../lib/kidMode', () => ({ fetchKidVersion: h.rewrite }));

import { KID_REPLY_TIMEOUT_MS } from '../hooks/useReplyProjection';
import { ChatMessage } from './ChatMessage';

const kid = { enabled: true, age: '8' as const, vibe: 'funny' as const };
const original = 'The collision detector now uses the updated game geometry.';
function deferred() {
  let resolve!: (text: string) => void;
  const promise = new Promise<string>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  h.rewrite.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('displayed reply narration', () => {
  it('speaks the displayed kid rewrite and then the selected original', async () => {
    h.rewrite.mockResolvedValue('Your game can spot a bump now!');
    const speak = vi.fn();
    render(
      <ChatMessage
        {...{ role: 'assistant' }}
        content={original}
        kid={kid}
        canSpeak
        onSpeak={speak}
      />,
    );
    const text = await screen.findByText('Your game can spot a bump now!');
    fireEvent.click(screen.getByLabelText('Speak this message'));
    expect(speak).toHaveBeenLastCalledWith('Your game can spot a bump now!');
    fireEvent.click(text);
    fireEvent.click(screen.getByLabelText('Speak this message'));
    expect(speak).toHaveBeenLastCalledWith(original);
  });
  it('does not display or narrate old rewrite data after content/mode changes', async () => {
    const first = deferred();
    const second = deferred();
    h.rewrite.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const speak = vi.fn();
    const { rerender } = render(
      <ChatMessage
        {...{ role: 'assistant' }}
        content={original}
        kid={kid}
        canSpeak
        onSpeak={speak}
      />,
    );
    const firstSignal = h.rewrite.mock.calls[0]?.[2] as AbortSignal;
    const next = 'A new level is ready for the player to explore.';
    rerender(
      <ChatMessage {...{ role: 'assistant' }} content={next} kid={kid} canSpeak onSpeak={speak} />,
    );
    expect(firstSignal.aborted).toBe(true);
    await act(async () => first.resolve('Obsolete kid version.'));
    expect(screen.queryByText('Obsolete kid version.')).toBeNull();
    expect(screen.getByText(next)).toBeTruthy();
    rerender(
      <ChatMessage
        {...{ role: 'assistant' }}
        content={next}
        kid={{ ...kid, enabled: false }}
        canSpeak
        onSpeak={speak}
      />,
    );
    await act(async () => second.resolve('Late disabled version.'));
    expect(screen.queryByText('Late disabled version.')).toBeNull();
    fireEvent.click(screen.getByLabelText('Speak this message'));
    expect(speak).toHaveBeenLastCalledWith(next);
  });
  it('stops narration when the visible projection changes or unmounts', async () => {
    h.rewrite.mockResolvedValue('A friendly kid reply is ready.');
    const stop = vi.fn();
    const { rerender, unmount } = render(
      <ChatMessage
        {...{ role: 'assistant' }}
        content={original}
        kid={kid}
        canSpeak
        onStopSpeaking={stop}
      />,
    );
    const text = await screen.findByText('A friendly kid reply is ready.');
    rerender(
      <ChatMessage
        {...{ role: 'assistant' }}
        content={original}
        kid={kid}
        canSpeak
        speaking
        onStopSpeaking={stop}
      />,
    );
    fireEvent.click(text);
    expect(stop).toHaveBeenCalled();
    stop.mockClear();
    unmount();
    expect(stop).toHaveBeenCalledOnce();
  });
  it('waits for the visible rewrite before auto-reading exactly once', async () => {
    const pending = deferred();
    h.rewrite.mockReturnValue(pending.promise);
    const auto = vi.fn();
    render(
      <StrictMode>
        <ChatMessage
          {...{ role: 'assistant' }}
          content={original}
          kid={kid}
          autoReadToken="accepted-run"
          onAutoSpeak={auto}
        />
      </StrictMode>,
    );
    expect(auto).not.toHaveBeenCalled();
    await act(async () => pending.resolve('The game can tell when things bump!'));
    expect(auto).toHaveBeenCalledExactlyOnceWith('The game can tell when things bump!');
    fireEvent.click(screen.getByText('The game can tell when things bump!'));
    expect(auto).toHaveBeenCalledTimes(1);
  });
  it('bounds an unavailable rewrite and auto-reads the visible original fallback', async () => {
    vi.useFakeTimers();
    h.rewrite.mockReturnValue(new Promise(() => {}));
    const auto = vi.fn();
    render(
      <ChatMessage
        {...{ role: 'assistant' }}
        content={original}
        kid={kid}
        autoReadToken="accepted-run"
        onAutoSpeak={auto}
      />,
    );
    await act(async () => vi.advanceTimersByTimeAsync(KID_REPLY_TIMEOUT_MS));
    expect(screen.getByText('Kid version unavailable — showing the original.')).toBeTruthy();
    expect(auto).toHaveBeenCalledExactlyOnceWith(original);
    expect((h.rewrite.mock.calls[0]?.[2] as AbortSignal | undefined)?.aborted).toBe(true);
  });
  it('aborts a scoped rewrite on unmount without triggering narration', async () => {
    const pending = deferred();
    h.rewrite.mockReturnValue(pending.promise);
    const auto = vi.fn();
    const { unmount } = render(
      <ChatMessage
        {...{ role: 'assistant' }}
        content={original}
        kid={kid}
        scope="account-a:game"
        autoReadToken="accepted"
        onAutoSpeak={auto}
      />,
    );
    const signal = h.rewrite.mock.calls[0]?.[2] as AbortSignal;
    unmount();
    await act(async () => pending.resolve('Late private reply.'));
    expect(signal.aborted).toBe(true);
    expect(auto).not.toHaveBeenCalled();
  });
});
