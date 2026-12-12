import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ChatMessage } from './ChatMessage';

it('shows safe search query, counts and routing references', () => {
  render(
    <ChatMessage
      {...{ role: 'tool' }}
      content="Searched project files"
      activity={{
        id: 'search',
        name: 'search_files',
        phase: 'completed',
        query: 'controls',
        searchResult: {
          matchCount: 3,
          fileCount: 2,
          references: [{ path: 'src/game.ts', line: 12 }],
          referencesLimited: true,
        },
      }}
    />,
  );
  fireEvent.click(screen.getByText('Search details'));
  expect(screen.getByText('Query: controls')).toBeTruthy();
  expect(screen.getByText('3 matches in 2 files.')).toBeTruthy();
  expect(screen.getByText('src/game.ts:12')).toBeTruthy();
});
it('shows honest unknown search metadata instead of a fabricated zero count', () => {
  render(
    <ChatMessage
      {...{ role: 'tool' }}
      content="Searched"
      activity={{ id: 'search', name: 'search_files', phase: 'unconfirmed', queryRedacted: true }}
    />,
  );
  expect(screen.getByText(/Hidden because it may contain sensitive text/)).toBeTruthy();
  expect(screen.getByText('No result was confirmed.')).toBeTruthy();
});
it('lets a completed assistant message speak and stop', () => {
  const speak = vi.fn();
  const { rerender } = render(
    <ChatMessage {...{ role: 'assistant' }} content="Controls fixed" canSpeak onSpeak={speak} />,
  );
  fireEvent.click(screen.getByLabelText('Speak this message'));
  expect(speak).toHaveBeenCalledOnce();
  rerender(
    <ChatMessage
      {...{ role: 'assistant' }}
      content="Controls fixed"
      canSpeak
      speaking
      onSpeak={speak}
    />,
  );
  expect(screen.getByLabelText('Stop speaking')).toBeTruthy();
});
