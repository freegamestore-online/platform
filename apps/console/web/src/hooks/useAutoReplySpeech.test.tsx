import { act, renderHook } from '@testing-library/react';
import { StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PromptTask } from '../../../../../contracts/coder/v1/prompt-tasks';
import { useAutoReplySpeech } from './useAutoReplySpeech';

const task = (id: string, status: PromptTask['status']): PromptTask => ({
  id,
  status,
  prompt: 'Build a level',
  startedAt: 1,
  activities: [],
  changedFiles: [],
});
const reply = (id: string, content = 'The level is ready.') => ({
  role: 'assistant' as const,
  content,
  turnId: id,
});
const base = () => ({
  scope: 'owner-a:game-a',
  acceptedTurnId: null as string | null,
  messages: [reply('old')],
  tasks: [task('old', 'completed')],
  streaming: false,
  recovering: false,
  blocked: false,
  enabled: true,
  autoSpeak: true,
  supported: true,
  preference: 'browser:kid',
  speak: vi.fn(),
  cancel: vi.fn(),
});

describe('accepted reply narration', () => {
  it('never auto-reads restored history or a rejected/busy send', () => {
    const options = base();
    const { result, rerender } = renderHook((input) => useAutoReplySpeech(input), {
      initialProps: options,
    });
    expect(result.current.target).toBeNull();
    rerender({ ...options, streaming: true });
    rerender({ ...options, recovering: true });
    rerender({
      ...options,
      tasks: [...options.tasks, task('other-client', 'completed')],
      messages: [...options.messages, reply('other-client')],
    });
    expect(result.current.target).toBeNull();
    expect(options.speak).not.toHaveBeenCalled();
  });
  it('targets only the exact accepted completed turn and claims it once under StrictMode', () => {
    const options = base();
    const { result, rerender } = renderHook((input) => useAutoReplySpeech(input), {
      initialProps: options,
      wrapper: StrictMode,
    });
    const accepted = {
      ...options,
      acceptedTurnId: 'new',
      streaming: true,
      tasks: [...options.tasks, task('new', 'running')],
    };
    rerender(accepted);
    expect(result.current.target).toBeNull();
    rerender({
      ...accepted,
      streaming: false,
      tasks: [...options.tasks, task('new', 'completed')],
      messages: [...options.messages, reply('new'), reply('unrelated')],
    });
    const key = 'owner-a:game-a:new:1';
    expect(result.current.target).toBe(key);
    act(() => {
      result.current.speak(key, 'Visible kid version.');
      result.current.speak(key, 'Duplicate.');
    });
    expect(options.speak).toHaveBeenCalledExactlyOnceWith(key, 'Visible kid version.');
    expect(result.current.target).toBeNull();
  });
  it('does not narrate failed/interrupted tasks or unresolved recovery', () => {
    const options = base();
    const { result, rerender } = renderHook((input) => useAutoReplySpeech(input), {
      initialProps: options,
    });
    const accepted = {
      ...options,
      acceptedTurnId: 'new',
      tasks: [task('new', 'running')],
      messages: [reply('new')],
    };
    rerender(accepted);
    for (const status of ['failed', 'interrupted'] as const) {
      rerender({ ...accepted, tasks: [task('new', status)] });
      expect(result.current.target).toBeNull();
    }
    rerender({ ...accepted, tasks: [task('new', 'completed')], blocked: true });
    expect(result.current.target).toBeNull();
    rerender({ ...accepted, tasks: [task('new', 'completed')], recovering: true });
    expect(result.current.target).toBeNull();
  });
  it('Stop invalidates a delayed callback before React commits the state update', () => {
    const options = base();
    const { result, rerender } = renderHook((input) => useAutoReplySpeech(input), {
      initialProps: options,
    });
    rerender({
      ...options,
      acceptedTurnId: 'new',
      tasks: [task('new', 'completed')],
      messages: [reply('new')],
    });
    const key = result.current.target!;
    expect(key).toBe('owner-a:game-a:new:0');
    act(() => {
      result.current.clear();
      result.current.speak(key, 'Late rewrite after Stop.');
    });
    expect(options.speak).not.toHaveBeenCalled();
  });
  it('preference changes cannot revive a completed or pending old reply', () => {
    const options = base();
    const { result, rerender } = renderHook((input) => useAutoReplySpeech(input), {
      initialProps: options,
    });
    const accepted = {
      ...options,
      acceptedTurnId: 'new',
      tasks: [task('new', 'running')],
      messages: [reply('new')],
    };
    rerender(accepted);
    rerender({ ...accepted, autoSpeak: false });
    rerender({ ...accepted, tasks: [task('new', 'completed')] });
    expect(result.current.target).toBeNull();
    rerender({ ...accepted, preference: 'api:kid', tasks: [task('new', 'completed')] });
    expect(result.current.target).toBeNull();
    expect(options.speak).not.toHaveBeenCalled();
  });
  it('account/project round trips invalidate old pending and late callbacks', () => {
    const options = base();
    const { result, rerender } = renderHook((input) => useAutoReplySpeech(input), {
      initialProps: options,
    });
    const accepted = {
      ...options,
      acceptedTurnId: 'new',
      tasks: [task('new', 'completed')],
      messages: [reply('new')],
    };
    rerender(accepted);
    const late = result.current.speak;
    expect(result.current.target).toBe('owner-a:game-a:new:0');
    rerender({ ...accepted, scope: 'owner-b:game-b' });
    expect(result.current.target).toBeNull();
    rerender(accepted);
    expect(result.current.target).toBeNull();
    act(() => late('owner-a:game-a:new:0', 'Obsolete private reply.'));
    expect(options.speak).not.toHaveBeenCalled();
  });
});
