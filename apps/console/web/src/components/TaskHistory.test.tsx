import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { TaskHistory } from './TaskHistory';

it('shows independent run outcomes and separates publishing from run completion', () => {
  render(
    <TaskHistory
      tasks={[
        {
          id: 'a',
          prompt: 'Add controls',
          status: 'completed',
          startedAt: 10,
          completedAt: 1010,
          activities: [],
          changedFiles: ['src/game.ts'],
          deployment: 'error',
        },
        {
          id: 'b',
          prompt: 'Add scores',
          status: 'failed',
          startedAt: 2000,
          reason: 'Provider stopped',
          activities: [],
          changedFiles: [],
        },
        {
          id: 'c',
          prompt: 'Add sounds',
          status: 'running',
          startedAt: 3000,
          activities: [],
          changedFiles: [],
        },
      ]}
      messages={[{ role: 'user', content: 'Old prompt with unknown result' }]}
      queuedCount={2}
    />,
  );
  expect(screen.getByText('Run finished')).toBeTruthy();
  expect(screen.getByText('Unfinished')).toBeTruthy();
  expect(screen.getByText('Running')).toBeTruthy();
  expect(screen.getByText('Publishing: error')).toBeTruthy();
  expect(screen.getByText(/historical prompts · outcomes not recorded/)).toBeTruthy();
  expect(screen.getByText(/Queued prompts have not been sent/)).toBeTruthy();
});
