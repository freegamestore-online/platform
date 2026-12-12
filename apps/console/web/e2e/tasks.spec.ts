import { expect, test } from '@playwright/test';
import { agent, cors, gameUrl, noOverflow, openStudio, prepare, project, sse } from './harness';

const finishedId = '10000000-0000-4000-8000-000000000001';
const unfinishedId = '10000000-0000-4000-8000-000000000002';
const nextId = '10000000-0000-4000-8000-000000000003';
const search = {
  id: 'search-header',
  name: 'search_files',
  phase: 'completed',
  turnId: unfinishedId,
  query: 'PageHeader',
  searchResult: {
    matchCount: 71,
    fileCount: 2,
    references: [{ path: 'web/src/App.tsx', line: 8 }],
    referencesLimited: true,
  },
};
const tasks = [
  {
    id: finishedId,
    prompt: 'Make the game responsive',
    status: 'completed',
    startedAt: 1800000000000,
    completedAt: 1800000012000,
    activities: [],
    changedFiles: ['web/src/App.tsx'],
    deployment: 'live',
  },
  {
    id: unfinishedId,
    prompt: 'Remove the duplicate title',
    status: 'failed',
    startedAt: 1800000020000,
    completedAt: 1800000027000,
    reason: 'Repeated searches made no progress.',
    activities: [search],
    changedFiles: [],
  },
];
const messages = [
  { role: 'user', content: 'An older request' },
  { role: 'assistant', content: 'Older response.' },
  { role: 'user', content: tasks[0].prompt, turnId: finishedId },
  { role: 'assistant', content: 'Responsive changes finished.', turnId: finishedId },
  { role: 'user', content: tasks[1].prompt, turnId: unfinishedId },
  {
    role: 'assistant',
    content: '',
    turnId: unfinishedId,
    toolCalls: [{ id: search.id, name: search.name, input: { pattern: 'PageHeader' } }],
  },
  {
    role: 'tool_result',
    content: '',
    turnId: unfinishedId,
    toolResults: [
      { id: search.id, phase: 'completed', isError: false, searchResult: search.searchResult },
    ],
  },
  { role: 'assistant', content: 'The title request remains unfinished.', turnId: unfinishedId },
];
for (const width of [1280, 390]) {
  test(`per-prompt outcomes and unsent queue at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const chats: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { errors, forbidden } = await prepare(page, {
      history: {
        messages,
        tasks,
        running: false,
        deployStatus: { phase: 'live', appUrl: gameUrl },
      },
      handler: async (route, url) => {
        if (url.origin !== agent || !url.pathname.endsWith('/chat')) return false;
        const input = route.request().postDataJSON() as {
          message: string;
          aiConfig: Record<string, unknown>;
        };
        expect(input.aiConfig).not.toHaveProperty('apiKey');
        chats.push(input.message);
        await held;
        await route
          .fulfill({
            headers: cors,
            contentType: 'text/event-stream',
            body: sse([
              {
                type: 'task',
                data: JSON.stringify({
                  id: nextId,
                  prompt: input.message,
                  status: 'completed',
                  startedAt: Date.now(),
                  completedAt: Date.now(),
                  activities: [],
                  changedFiles: [],
                }),
              },
              { type: 'text', data: 'Fixture response done.' },
            ]),
          })
          .catch(() => {});
        return true;
      },
    });
    try {
      await openStudio(page);
      const history = page.locator('details[aria-label="Prompt task history"]');
      await expect(history.locator(':scope > summary')).toHaveText('Task history · 2 recorded');
      await history.locator(':scope > summary').click();
      const unfinished = history.locator('details').filter({
        has: page.locator('summary', { hasText: 'Unfinished · Remove the duplicate title' }),
      });
      await unfinished.locator(':scope > summary').click();
      await expect(unfinished).toContainText(
        'Publishing: no publishing result recorded for this prompt',
      );
      await expect(unfinished).not.toContainText('Publishing: live');
      await expect(
        page.getByRole('link', { name: 'Play the live game', exact: true }),
      ).toBeVisible();
      const legacy = history.locator('details').filter({
        has: page.locator('summary', { hasText: '1 historical prompts · outcomes not recorded' }),
      });
      await legacy.locator(':scope > summary').click();
      await expect(legacy).toContainText('completion and timing are unknown');
      const searchDetails = page
        .locator('details')
        .filter({ has: page.locator(':scope > summary', { hasText: /^Search details$/ }) });
      await searchDetails.locator(':scope > summary').click();
      await expect(searchDetails).toContainText('Query: PageHeader');
      await expect(searchDetails).toContainText('web/src/App.tsx:8');
      await expect(searchDetails.locator('..')).toContainText('71 matches in 2 files');
      await page.screenshot({
        path: test.info().outputPath('prompt-search-history.png'),
        fullPage: true,
      });
      await page
        .getByRole('textbox', { name: 'Describe your game', exact: true })
        .fill('Start a fixture run');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect.poll(() => chats).toEqual(['Start a fixture run']);
      await page
        .getByRole('textbox', { name: 'Describe your game', exact: true })
        .fill('Keep unsent');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(page.getByText('Unsent prompts (1) · this game', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Edit queued message', exact: true }).click();
      await page
        .getByRole('textbox', { name: 'Edit queued message', exact: true })
        .fill('Edited unsent prompt');
      await page.getByRole('button', { name: 'Save edit', exact: true }).click();
      await expect(page.getByText('Edited unsent prompt', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Remove from queue', exact: true }).click();
      await expect(page.getByText('Unsent prompts (1) · this game', { exact: true })).toHaveCount(
        0,
      );
      release();
      await expect(history.locator(':scope > summary')).toHaveText('Task history · 3 recorded');
      expect(chats).toEqual(['Start a fixture run']);
      await noOverflow(page);
      expect(errors).toEqual([]);
      expect(forbidden).toEqual([]);
    } finally {
      release();
    }
  });
}

test('a busy server run recovers without replaying the rejected prompt', async ({ page }) => {
  const chats: string[] = [];
  let busy = false;
  const base = {
    messages,
    tasks,
    running: false,
    deployStatus: { phase: 'live', appUrl: gameUrl },
  };
  const { errors, forbidden } = await prepare(page, {
    history: base,
    handler: async (route, url) => {
      if (url.origin !== agent) return false;
      if (url.pathname.endsWith('/chat')) {
        chats.push(route.request().postDataJSON().message);
        busy = true;
        await route.fulfill({ status: 409, headers: cors, json: { code: 'turn_in_progress' } });
        return true;
      }
      if (busy && url.pathname.endsWith('/history')) {
        await route.fulfill({
          headers: cors,
          json: {
            ...base,
            tasks: [
              ...tasks,
              {
                id: nextId,
                prompt: 'Already accepted elsewhere',
                status: 'completed',
                startedAt: Date.now(),
                completedAt: Date.now(),
                activities: [],
                changedFiles: [],
              },
            ],
          },
        });
        return true;
      }
      return false;
    },
  });
  await openStudio(page);
  await expect(
    page.getByText('The title request remains unfinished.', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('textbox', { name: 'Describe your game', exact: true })
    .fill('Do not replay me');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => chats.length).toBe(1);
  await expect(page.getByText('Unsent prompts (1) · this game', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume queue', exact: true })).toBeVisible();
  await page.waitForTimeout(3200); // One full recovery/queue interval: no second POST may appear.
  expect(chats).toEqual(['Do not replay me']);
  expect(errors).toEqual([]);
  expect(forbidden).toEqual([]);
});

test('a paused queue stays scoped to its game and disappears after account reload', async ({
  page,
}) => {
  const other = {
    id: 'second-fixture-session',
    name: 'Second fixture',
    gameId: 'second-fixture',
    gameUrl: 'https://second-fixture.freegamestore.online',
    deployed: true,
    createdAt: '2026-12-01T00:00:00Z',
  };
  const chats: string[] = [];
  let release!: () => void;
  let otherAccount = false;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { errors, forbidden } = await prepare(page, {
    handler: async (route, url) => {
      if (
        otherAccount &&
        url.origin === 'https://console.freegamestore.online' &&
        url.pathname === '/auth/me'
      ) {
        await route.fulfill({
          json: {
            user: {
              github: 'second-owner',
              githubId: 100000002,
              sub: 'github:100000002',
              avatarUrl: '',
            },
          },
        });
        return true;
      }
      if (url.origin === other.gameUrl) {
        await route.fulfill({ json: { version: 'fixture' } });
        return true;
      }
      if (url.origin !== agent) return false;
      if (url.pathname === `/session/${other.id}/import`) {
        expect(route.request().postDataJSON()).toEqual({ id: other.gameId });
        await route.fulfill({ headers: cors, json: { name: other.name, appUrl: other.gameUrl } });
        return true;
      }
      if (url.pathname === `/session/${other.id}/history`) {
        await route.fulfill({
          headers: cors,
          json: {
            messages: [{ role: 'assistant', content: 'Second fixture ready.' }],
            tasks: [],
            running: false,
            appId: other.gameId,
            appName: other.name,
            deployStatus: { phase: 'live', appUrl: other.gameUrl },
          },
        });
        return true;
      }
      if (url.pathname === '/sessions') {
        await route.fulfill({ headers: cors, json: { sessions: [project, other] } });
        return true;
      }
      if (url.pathname.endsWith('/chat')) {
        const input = route.request().postDataJSON();
        chats.push(input.message);
        await held;
        await route
          .fulfill({
            headers: cors,
            contentType: 'text/event-stream',
            body: sse([
              {
                type: 'task',
                data: JSON.stringify({
                  id: nextId,
                  prompt: input.message,
                  status: 'completed',
                  startedAt: Date.now(),
                  completedAt: Date.now(),
                  activities: [],
                  changedFiles: [],
                }),
              },
            ]),
          })
          .catch(() => {});
        return true;
      }
      return false;
    },
  });
  try {
    await openStudio(page);
    const composer = page.getByRole('textbox', { name: 'Describe your game', exact: true });
    await composer.fill('First fixture run');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => chats.length).toBe(1);
    await composer.fill('Queued only for the first game');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByRole('button', { name: 'Pause queue', exact: true }).click();
    release();
    await expect(page.getByRole('button', { name: 'Coder fixture', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Coder fixture', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Project picker', exact: true })
      .getByRole('button', { name: /Second fixture.*second-fixture/ })
      .click();
    await expect(page.getByRole('button', { name: 'Second fixture', exact: true })).toBeVisible();
    await expect(page.getByText('Queued only for the first game', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Second fixture', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Project picker', exact: true })
      .getByRole('button', { name: /Coder fixture.*coder-fixture/ })
      .click();
    await expect(page.getByText('Queued only for the first game', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Resume queue', exact: true })).toBeVisible();
    otherAccount = true;
    await page.reload();
    await expect(page.getByRole('button', { name: 'AI settings', exact: true })).toBeVisible();
    await expect(page.getByText('Queued only for the first game', { exact: true })).toHaveCount(0);
    expect(chats).toEqual(['First fixture run']);
    expect(errors).toEqual([]);
    expect(forbidden).toEqual([]);
  } finally {
    release();
  }
});
