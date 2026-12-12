import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, type Route, test } from '@playwright/test';
import { serveBrowserPreview } from '../../../../workers/host/src/browser-preview';
import { agent, assets, cors, gameUrl, noOverflow, openStudio, origin, prepare } from './harness';

const preview = `https://preview-${'a'.repeat(32)}.freegamestore.online`;
type Starter = { repository: string; revision: string; files: Record<string, string> };
async function starter(engine: string, title: string) {
  const fixture = JSON.parse(
    await readFile(new URL(`./fixtures/${engine}.json`, import.meta.url), 'utf8'),
  ) as Starter;
  return {
    ...fixture,
    files: Object.fromEntries(
      Object.entries(fixture.files).map(([path, content]) => [
        path,
        content.replaceAll('APPNAME', title),
      ]),
    ),
  };
}
async function runtimeRoute(route: Route, url: URL) {
  if (/^preview-[a-f0-9]{32}\.freegamestore\.online$/.test(url.hostname)) {
    expect(route.request().headers().cookie).toBeUndefined();
    expect(route.request().headers().authorization).toBeUndefined();
    const response = await serveBrowserPreview(new Request(url), async (input, init) => {
      const upstream = new Request(input, init);
      expect(new URL(upstream.url).origin).toBe('https://freegamestore-publisher.pages.dev');
      expect(upstream.headers.get('Cookie')).toBeNull();
      expect(upstream.headers.get('Authorization')).toBeNull();
      const path = new URL(upstream.url).pathname;
      // Match Pages' canonical index behavior rather than allowing an unavailable
      // production URL to pass only because it exists in the local artifact.
      if (path === '/preview/index.html')
        return new Response(null, { status: 308, headers: { Location: '/preview/' } });
      const file = path === '/preview/' ? 'preview/index.html' : path.slice(1);
      return new Response(await readFile(resolve(assets, file)), {
        headers: { 'Content-Type': file.endsWith('.html') ? 'text/html' : 'text/javascript' },
      });
    });
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
    return true;
  }
  if (['esm.sh', 'cdn.jsdelivr.net'].includes(url.hostname)) {
    expect(route.request().headers().authorization).toBeUndefined();
    expect(route.request().headers().cookie).toBeUndefined();
    await route.continue();
    return true;
  }
  return false;
}
for (const engine of ['canvas', 'grid', 'phaser']) {
  test(`isolated preview compiles canonical ${engine} starter`, async ({ page }) => {
    const fixture = await starter(engine, `Fixture ${engine}`);
    const { forbidden } = await prepare(page, {
      handler: async (route, url) => {
        if (url.origin === origin && url.pathname === '/preview-harness') {
          await route.fulfill({
            body: '<!doctype html><title>Preview harness</title><main>Parent only</main>',
            contentType: 'text/html',
          });
          return true;
        }
        return runtimeRoute(route, url);
      },
    });
    await page.goto(`${origin}/preview-harness`);
    await page.evaluate(() =>
      localStorage.setItem('parent-only', 'credential-must-stay-in-parent'),
    );
    const outcome = await page.evaluate(
      async ({ preview, files }) => {
        const frame = document.createElement('iframe');
        frame.title = 'Canonical game';
        frame.width = '800';
        frame.height = '600';
        frame.sandbox.add('allow-scripts', 'allow-same-origin');
        frame.src = preview;
        const result = new Promise<{ type: string; error?: string }>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Canonical starter preview timed out.')),
            120000,
          );
          window.addEventListener('message', function ready(event) {
            if (
              event.source !== frame.contentWindow ||
              event.origin !== preview ||
              event.data?.type !== 'fgs-preview-ready'
            )
              return;
            window.removeEventListener('message', ready);
            const channel = new MessageChannel();
            channel.port1.onmessage = ({ data }) => {
              if (data.type === 'connected' && data.nonce === 'fixture-nonce')
                channel.port1.postMessage({ type: 'snapshot', revision: 'a'.repeat(64), files });
              if (data.type === 'running' || data.type === 'error') {
                clearTimeout(timer);
                resolve(data);
              }
            };
            channel.port1.start();
            frame.contentWindow!.postMessage(
              { type: 'fgs-preview-connect', nonce: 'fixture-nonce' },
              preview,
              [channel.port2],
            );
          });
        });
        document.body.append(frame);
        return result;
      },
      { preview, files: fixture.files },
    );
    expect(
      outcome,
      `${fixture.repository}@${fixture.revision}: ${JSON.stringify(outcome)}`,
    ).toMatchObject({ type: 'running' });
    const frame = page.frameLocator('iframe[title="Canonical game"]');
    if (engine === 'phaser') await expect(frame.locator('canvas')).toHaveCount(1);
    else
      await expect(
        frame.getByRole('heading', { name: new RegExp(`Fixture ${engine}`) }),
      ).toBeVisible();
    // `running` confirms module startup. Tailwind's browser compiler and React
    // can still be flushing styles, so assert the real starter/SDK presentation
    // before accepting the screenshot or interacting with the game shell.
    await expect(frame.locator('#preview-bootstrap-style')).toHaveCount(0);
    await expect(
      frame.locator('style#preview-tailwind-core[type="text/tailwindcss"]'),
    ).toHaveJSProperty('textContent', '@import "tailwindcss";');
    const body = frame.locator('body');
    const shell = frame.locator('#root > div').first();
    await expect(body).toHaveCSS('font-family', /Manrope/, { timeout: 30000 });
    await expect(body).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(body).toHaveCSS('margin-top', '0px');
    await expect(shell).toHaveCSS('position', 'fixed', { timeout: 30000 });
    await expect(shell).toHaveCSS('display', 'flex');
    await expect(shell).toHaveCSS('height', '600px');
    await expect(shell).toHaveCSS('width', '800px');
    if (engine === 'phaser') {
      // Phaser starts its local game loop automatically; there is no Start
      // button in the pinned canonical source. It must have a usable play area.
      await expect(frame.locator('canvas')).toBeVisible();
      const bounds = await frame.locator('canvas').boundingBox();
      expect(bounds?.width).toBeGreaterThan(200);
      expect(bounds?.height).toBeGreaterThan(300);
      await frame.locator('canvas').click();
    } else {
      await expect(frame.getByRole('heading', { name: new RegExp(`Fixture ${engine}`) })).toHaveCSS(
        'font-family',
        /Fraunces/,
        { timeout: 30000 },
      );
    }
    // These welcome starters have no game Start action. Exercise the canonical
    // SDK's actual local state control instead of adding a test-only game UI.
    const mute = frame.getByRole('button', { name: 'Mute', exact: true });
    await expect(mute).toBeVisible();
    await expect(mute).toHaveCSS('display', 'flex');
    await expect(mute).toHaveCSS('min-width', '44px');
    await expect(mute).toHaveCSS('min-height', '44px');
    const pressed = await mute.getAttribute('aria-pressed');
    expect(['true', 'false']).toContain(pressed);
    await mute.click();
    await expect(mute).toHaveAttribute('aria-pressed', pressed === 'true' ? 'false' : 'true');
    await mute.click();
    await expect(mute).toHaveAttribute('aria-pressed', pressed!);
    // SDK 0.19.1 rounds the keyboard focus ring, not the idle transparent button.
    await mute.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(mute).toBeFocused();
    await expect
      .poll(async () =>
        mute.evaluate((button) => parseFloat(getComputedStyle(button).borderRadius)),
      )
      .toBeGreaterThan(0);
    await test.info().attach('canonical-presentation', {
      body: JSON.stringify(
        await shell.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            width: style.width,
            height: style.height,
            position: style.position,
            display: style.display,
            font: getComputedStyle(document.body).fontFamily,
          };
        }),
      ),
      contentType: 'application/json',
    });
    const security = await page
      .frames()
      .find((item) => item.url() === `${preview}/`)!
      .evaluate(async () => {
        let parentBlocked = false;
        try {
          void parent.localStorage.getItem('parent-only');
        } catch {
          parentBlocked = true;
        }
        const blocked = await Promise.all(
          [
            'https://auth.freegamestore.online/me',
            'https://agent.freegamestore.online/v1/voice/speech',
            'https://api.freegamestore.online/v1/leaderboard/fixture',
          ].map(async (url) => {
            try {
              await fetch(url, { method: 'POST', credentials: 'include', body: '{}' });
              return false;
            } catch {
              return true;
            }
          }),
        );
        return { parentBlocked, cookies: document.cookie, blocked };
      });
    expect(security).toEqual({ parentBlocked: true, cookies: '', blocked: [true, true, true] });
    expect(forbidden).toEqual([]);
    await page.screenshot({
      path: test.info().outputPath(`preview-${engine}.png`),
      fullPage: true,
    });
    await test.info().attach('canonical-source', {
      body: JSON.stringify({ repository: fixture.repository, revision: fixture.revision }),
      contentType: 'application/json',
    });
  });
}

test('built Studio updates the draft without publishing and keeps published preview separate', async ({
  page,
}) => {
  const initial = await starter('canvas', 'First draft');
  let files = initial.files;
  let revision = 'a'.repeat(64);
  let active = true;
  const reports: Array<{ revision: string; errors: string[] }> = [];
  const { errors, forbidden } = await prepare(page, {
    handler: async (route, url) => {
      if (await runtimeRoute(route, url)) return true;
      if (url.origin === agent && url.pathname.endsWith('/workspace')) {
        if (route.request().method() === 'POST') {
          reports.push(route.request().postDataJSON());
          await route.fulfill({ json: { ok: true }, headers: cors });
        } else await route.fulfill({ json: { files, revision, active }, headers: cors });
        return true;
      }
      return false;
    },
  });
  await openStudio(page);
  const draft = page.frameLocator('iframe[title="Draft preview"]');
  await expect(draft.getByRole('heading', { name: 'First draft', exact: true })).toBeVisible({
    timeout: 120000,
  });
  files = Object.fromEntries(
    Object.entries(files).map(([path, content]) => [
      path,
      content.replaceAll('First draft', 'Updated draft'),
    ]),
  );
  revision = 'b'.repeat(64);
  active = false;
  await expect(draft.getByRole('heading', { name: 'Updated draft', exact: true })).toBeVisible({
    timeout: 120000,
  });
  await expect
    .poll(() =>
      reports.some((report) => report.revision === revision && report.errors.length === 0),
    )
    .toBe(true);
  await page.getByRole('button', { name: 'Published', exact: true }).click();
  await expect(page.locator(`iframe[src="${gameUrl}"]`)).toBeVisible();
  await page.getByRole('button', { name: 'Draft', exact: true }).click();
  await expect(draft.getByRole('heading', { name: 'Updated draft', exact: true })).toBeVisible({
    timeout: 120000,
  });
  await noOverflow(page);
  expect(errors).toEqual([]);
  expect(forbidden).toEqual([]);
});
