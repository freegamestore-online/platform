import { expect, type Page, test } from '@playwright/test';
import { agent, cors, openStudio, origin, owner, prepare, sse, user, wave } from './harness';

const oldText = 'The previous collision detector uses the game geometry.';
const newText = 'The updated collision detector now follows the new game geometry.';
const friendly = 'Your game can spot every friendly bump now!';
const firstId = '20000000-0000-4000-8000-000000000001';
const secondId = '20000000-0000-4000-8000-000000000002';
const history = (text = oldText) => ({
  messages: [{ role: 'assistant', content: text }],
  tasks: [],
  running: false,
});
const task = (id: string) => ({
  id,
  prompt: 'Fix the game',
  status: 'completed',
  startedAt: Date.now(),
  completedAt: Date.now(),
  activities: [],
  changedFiles: [],
});
async function voicePreference(page: Page, auto: boolean) {
  await page.addInitScript(
    ({ owner, auto }) => {
      if (location.origin !== 'https://console.freegamestore.online') return;
      localStorage.setItem('fgs_voice_enabled', '1');
      localStorage.setItem('fgs_voice_autospeak', auto ? '1' : '0');
      localStorage.setItem(`fgs_voice_mode:${owner}`, 'api');
    },
    { owner, auto },
  );
}
async function send(page: Page) {
  await page.getByRole('textbox', { name: 'Describe your game', exact: true }).fill('Fix the game');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

test('manual narration follows the visible kid/original projection and cancels a hidden version', async ({
  page,
}) => {
  const requests: Array<{ text: string; requestId: string }> = [];
  const cancels: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { errors, forbidden } = await prepare(page, {
    kidMode: true,
    history: history(),
    handler: async (route, url) => {
      if (url.origin !== agent) return false;
      if (url.pathname === '/kidify') {
        await route.fulfill({ headers: cors, json: { kid: friendly } });
        return true;
      }
      if (url.pathname === '/v1/voice/speech/cancel') {
        cancels.push(route.request().postDataJSON().requestId);
        release();
        await route.fulfill({ status: 204, headers: cors });
        return true;
      }
      if (url.pathname === '/v1/voice/speech') {
        const input = route.request().postDataJSON();
        expect(input.accountId).toBe(owner);
        requests.push(input);
        if (requests.length === 1) await pending;
        await route
          .fulfill({ headers: cors, contentType: 'audio/wav', body: wave() })
          .catch(() => {});
        return true;
      }
      return false;
    },
  });
  await voicePreference(page, false);
  try {
    await openStudio(page);
    await expect(page.getByText(friendly, { exact: true })).toBeVisible();
    expect(requests).toEqual([]);
    await page.getByRole('button', { name: 'Speak this message', exact: true }).click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0].text).toBe(friendly);
    await page.getByText(friendly, { exact: true }).click();
    await expect(page.getByText(oldText, { exact: true })).toBeVisible();
    await expect.poll(() => cancels).toEqual([requests[0].requestId]);
    await page.getByRole('button', { name: 'Speak this message', exact: true }).click();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1].text).toBe(oldText);
    await page.getByRole('button', { name: 'Stop speaking', exact: true }).click();
    expect(errors).toEqual([]);
    expect(forbidden).toEqual([]);
  } finally {
    release();
  }
});

test('Stop while a visible rewrite is pending prevents later automatic API spend', async ({
  page,
}) => {
  const requests: string[] = [];
  let waiting = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { errors, forbidden } = await prepare(page, {
    kidMode: true,
    history: history(),
    handler: async (route, url) => {
      if (url.origin !== agent) return false;
      if (url.pathname.endsWith('/chat')) {
        await route.fulfill({
          headers: cors,
          contentType: 'text/event-stream',
          body: sse([
            { type: 'task', data: JSON.stringify(task(firstId)) },
            { type: 'text', data: newText },
          ]),
        });
        return true;
      }
      if (url.pathname === '/kidify') {
        if (route.request().postDataJSON().text === newText) {
          waiting = true;
          await held;
        }
        await route.fulfill({ headers: cors, json: { kid: friendly } }).catch(() => {});
        return true;
      }
      if (url.pathname === '/v1/voice/speech') {
        requests.push(route.request().postDataJSON().text);
        await route.fulfill({ headers: cors, contentType: 'audio/wav', body: wave() });
        return true;
      }
      return false;
    },
  });
  await voicePreference(page, true);
  try {
    await openStudio(page);
    await expect(page.getByText(friendly, { exact: true })).toBeVisible();
    expect(requests).toEqual([]);
    await send(page);
    await expect.poll(() => waiting).toBe(true);
    await page.getByRole('button', { name: 'AI settings', exact: true }).click();
    await expect(page.getByText('Waiting for the displayed reply…', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Stop voice', exact: true }).click();
    release();
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page.getByText(friendly, { exact: true })).toHaveCount(2);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
    expect(forbidden).toEqual([]);
  } finally {
    release();
  }
});

test('auto-read waits for the accepted visible reply, falls back on rewrite failure and ignores rejection/history', async ({
  page,
}) => {
  const requests: string[] = [];
  let chats = 0;
  let waiting = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fallback = 'The next level is built, with an updated player controller.';
  const { errors, forbidden } = await prepare(page, {
    kidMode: true,
    history: history(),
    handler: async (route, url) => {
      if (url.origin !== agent) return false;
      if (url.pathname.endsWith('/chat')) {
        chats++;
        if (chats > 2) {
          await route.fulfill({ status: 409, headers: cors, json: { code: 'turn_in_progress' } });
          return true;
        }
        await route.fulfill({
          headers: cors,
          contentType: 'text/event-stream',
          body: sse([
            { type: 'task', data: JSON.stringify(task(chats === 1 ? firstId : secondId)) },
            { type: 'text', data: chats === 1 ? newText : fallback },
          ]),
        });
        return true;
      }
      if (url.pathname === '/kidify') {
        const text = route.request().postDataJSON().text;
        if (text === newText) {
          waiting = true;
          await held;
        }
        await route.fulfill({
          status: text === fallback ? 503 : 200,
          headers: cors,
          json: text === fallback ? { error: 'fixture_unavailable' } : { kid: friendly },
        });
        return true;
      }
      if (url.pathname === '/v1/voice/speech') {
        requests.push(route.request().postDataJSON().text);
        await route.fulfill({ headers: cors, contentType: 'audio/wav', body: wave() });
        return true;
      }
      return false;
    },
  });
  await voicePreference(page, true);
  try {
    await openStudio(page);
    await expect(page.getByText(friendly, { exact: true })).toBeVisible();
    expect(requests).toEqual([]);
    await send(page);
    await expect.poll(() => waiting).toBe(true);
    expect(requests).toEqual([]);
    release();
    await expect.poll(() => requests).toEqual([friendly]);
    await page.getByRole('button', { name: 'Stop speaking', exact: true }).click();
    await send(page);
    await expect.poll(() => requests).toEqual([friendly, fallback]);
    await page.getByRole('button', { name: 'Stop speaking', exact: true }).click();
    await send(page);
    await expect(page.getByRole('button', { name: 'Resume queue', exact: true })).toBeVisible();
    expect(requests).toEqual([friendly, fallback]);
    await page.reload();
    await expect(page.getByText(friendly, { exact: true })).toBeVisible();
    expect(requests).toEqual([friendly, fallback]);
    expect(errors).toEqual([]);
    expect(forbidden).toEqual([]);
  } finally {
    release();
  }
});

test('a pending rewrite cannot narrate after an account and route change', async ({ page }) => {
  let otherAccount = false;
  let waiting = false;
  const requests: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const otherText = 'The second account has its own independent game reply.';
  const otherFriendly = 'This friendly reply belongs to the second creator.';
  const { errors, forbidden } = await prepare(page, {
    kidMode: true,
    history: history(),
    handler: async (route, url) => {
      if (otherAccount && url.origin === origin && url.pathname === '/auth/me') {
        await route.fulfill({
          json: {
            user: {
              ...user,
              github: 'other-creator',
              githubId: 100000002,
              sub: 'github:100000002',
            },
          },
        });
        return true;
      }
      if (url.origin !== agent) return false;
      if (otherAccount && url.pathname.endsWith('/history')) {
        await route.fulfill({ headers: cors, json: history(otherText) });
        return true;
      }
      if (url.pathname.endsWith('/chat')) {
        await route.fulfill({
          headers: cors,
          contentType: 'text/event-stream',
          body: sse([
            { type: 'task', data: JSON.stringify(task(firstId)) },
            { type: 'text', data: newText },
          ]),
        });
        return true;
      }
      if (url.pathname === '/kidify') {
        const text = route.request().postDataJSON().text;
        if (text === newText) {
          waiting = true;
          await held;
        }
        await route
          .fulfill({ headers: cors, json: { kid: text === otherText ? otherFriendly : friendly } })
          .catch(() => {});
        return true;
      }
      if (url.pathname === '/v1/voice/speech') {
        requests.push(route.request().postDataJSON().text);
        await route.fulfill({ headers: cors, contentType: 'audio/wav', body: wave() });
        return true;
      }
      return false;
    },
  });
  await voicePreference(page, true);
  try {
    await openStudio(page);
    await expect(page.getByText(friendly, { exact: true })).toBeVisible();
    await send(page);
    await expect.poll(() => waiting).toBe(true);
    otherAccount = true;
    await page.goto(`${origin}/profile`);
    await expect(page.getByRole('heading', { name: '@other-creator', exact: true })).toBeVisible();
    release();
    await openStudio(page);
    await expect(page.getByText(otherFriendly, { exact: true })).toBeVisible();
    await expect(page.getByText(friendly, { exact: true })).toHaveCount(0);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
    expect(forbidden).toEqual([]);
  } finally {
    release();
  }
});
