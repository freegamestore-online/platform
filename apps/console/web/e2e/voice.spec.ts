import { expect, test } from '@playwright/test';
import { agent, cors, noOverflow, openStudio, origin, owner, prepare, wave } from './harness';

type VoiceRequest = { accountId: string; requestId: string; text: string; voice: string };
for (const width of [1280, 390]) {
  for (const browserSpeech of [true, false]) {
    test(`voice settings and explicit API Stop at ${width}px, native ${browserSpeech}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const requests: VoiceRequest[] = [];
      const cancellations: string[] = [];
      let holdNext = false;
      let release: (() => void) | undefined;
      const { errors, forbidden } = await prepare(page, {
        browserSpeech,
        fakeKokoro: true,
        handler: async (route, url) => {
          if (url.origin !== agent || route.request().method() !== 'POST') return false;
          if (!url.pathname.startsWith('/v1/voice/')) return false;
          expect(route.request().headers().authorization).toBeUndefined();
          expect(route.request().headers().cookie).toContain(
            '__Host-fgs_token=fixture-agent-cookie',
          );
          const body = route.request().postDataJSON() as VoiceRequest;
          expect(body.accountId).toBe(owner);
          expect(body.requestId).toMatch(
            /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/,
          );
          if (url.pathname.endsWith('/cancel')) {
            expect(Object.keys(body).sort()).toEqual(['accountId', 'requestId']);
            cancellations.push(body.requestId);
            release?.();
            release = undefined;
            await route.fulfill({ status: 204, headers: cors });
            return true;
          }
          expect(body.text.length).toBeLessThanOrEqual(1000);
          requests.push(body);
          if (holdNext) {
            holdNext = false;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          await route
            .fulfill({ body: wave(), contentType: 'audio/wav', headers: cors })
            .catch(() => {});
          return true;
        },
      });
      try {
        await openStudio(page);
        await expect(
          page.getByText('The voice smoke fixture is ready.', { exact: true }),
        ).toBeVisible();
        await page.getByRole('button', { name: 'AI settings', exact: true }).click();
        const settings = page.getByRole('group', { name: 'Voice settings', exact: true });
        const mode = settings.getByRole('combobox', { name: 'Voice mode', exact: true });
        await expect(mode).toHaveValue('browser');
        if (browserSpeech) {
          await settings.getByRole('button', { name: 'Preview voice', exact: true }).click();
          await expect
            .poll(() =>
              page.evaluate(
                () =>
                  (window as unknown as { voiceSmoke: { native: string[] } }).voiceSmoke.native
                    .length,
              ),
            )
            .toBe(1);
          await settings.getByRole('button', { name: 'Stop voice', exact: true }).click();
        } else {
          await expect(
            settings.getByText('Browser speech is unavailable here.', { exact: false }),
          ).toBeVisible();
          await expect(
            settings.getByRole('button', { name: 'Preview voice', exact: true }),
          ).toBeDisabled();
        }
        await mode.selectOption('api');
        await expect(
          settings.getByRole('combobox', { name: 'API voice', exact: true }),
        ).toHaveValue('marin');
        await settings
          .getByRole('checkbox', { name: 'Auto-read assistant replies', exact: true })
          .check();
        expect(requests).toHaveLength(0);
        await settings.getByRole('button', { name: 'Preview voice', exact: true }).click();
        await expect.poll(() => requests.length).toBe(1);
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as { voiceSmoke: { started: number } }).voiceSmoke.started,
            ),
          )
          .toBe(1);
        await settings.getByRole('button', { name: 'Stop voice', exact: true }).click();
        expect(cancellations).toEqual([]); // Provider generation already completed.
        holdNext = true;
        await settings.getByRole('button', { name: 'Preview voice', exact: true }).click();
        await expect.poll(() => requests.length).toBe(2);
        await settings.getByRole('button', { name: 'Stop voice', exact: true }).click();
        await expect.poll(() => cancellations).toEqual([requests[1].requestId]);
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as { voiceSmoke: { started: number } }).voiceSmoke.started,
            ),
          )
          .toBe(1);
        await page.getByRole('button', { name: 'Close', exact: true }).click();
        await page.getByRole('button', { name: 'Speak this message', exact: true }).last().click();
        await expect.poll(() => requests.length).toBe(3);
        await page.getByRole('button', { name: 'Stop speaking', exact: true }).click();
        expect(requests[2].text).toBe('The voice smoke fixture is ready.');
        await page.goto(`${origin}/profile`);
        await expect(page.getByRole('combobox', { name: 'Voice mode', exact: true })).toHaveValue(
          'api',
        );
        await expect(
          page.getByRole('checkbox', { name: 'Auto-read assistant replies', exact: true }),
        ).toBeChecked();
        await page
          .getByRole('combobox', { name: 'Voice mode', exact: true })
          .selectOption('kokoro');
        await expect(
          page.getByRole('button', { name: 'Load local voice', exact: true }),
        ).toBeEnabled();
        expect(
          await page.evaluate(
            () =>
              (window as unknown as { voiceSmoke: { workerLoads: number } }).voiceSmoke.workerLoads,
          ),
        ).toBe(0);
        // A clipped control can hide beyond a card without changing document.scrollWidth.
        // Check every vault action's actual rectangle, including the connected-provider editor.
        const providerCards = page.getByRole('group', { name: / provider$/ });
        await expect(providerCards).toHaveCount(5);
        for (const card of await providerCards.all()) {
          await card.scrollIntoViewIfNeeded();
          for (const button of await card.getByRole('button').all()) {
            await expect(button).toBeVisible();
            const box = await button.boundingBox();
            expect(box, `${await button.innerText()} has a layout box`).not.toBeNull();
            expect(box!.x).toBeGreaterThanOrEqual(0);
            expect(box!.x + box!.width).toBeLessThanOrEqual(width);
            expect(box!.y).toBeGreaterThanOrEqual(0);
            expect(box!.y + box!.height).toBeLessThanOrEqual(900);
          }
        }
        const connectedProvider = page.getByRole('group', {
          name: 'Anthropic provider',
          exact: true,
        });
        await connectedProvider.scrollIntoViewIfNeeded();
        await connectedProvider.getByRole('button', { name: 'Replace', exact: true }).click();
        for (const control of [
          connectedProvider.getByLabel('API key for Anthropic', { exact: true }),
          connectedProvider.getByRole('button', { name: 'Save', exact: true }),
          connectedProvider.getByRole('button', { name: 'Cancel', exact: true }),
        ]) {
          const box = await control.boundingBox();
          expect(box).not.toBeNull();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        }
        await connectedProvider.getByRole('button', { name: 'Cancel', exact: true }).click();
        await noOverflow(page);
        await page.screenshot({
          path: test.info().outputPath('voice-settings.png'),
          fullPage: true,
        });
        expect(errors).toEqual([]);
        expect(forbidden).toEqual([]);
      } finally {
        release?.();
      }
    });
  }
}

test('Kokoro loads only explicitly, keeps a warm worker and stops stale playback', async ({
  page,
}) => {
  const { errors, forbidden } = await prepare(page, { fakeKokoro: true });
  await page.goto(`${origin}/profile`);
  const settings = page.getByRole('group', { name: 'Voice settings', exact: true });
  const mode = settings.getByRole('combobox', { name: 'Voice mode', exact: true });
  await mode.selectOption('kokoro');
  await settings
    .getByRole('combobox', { name: 'Local voice device', exact: true })
    .selectOption('wasm');
  const count = (name: string) =>
    page.evaluate(
      (key) => (window as unknown as { voiceSmoke: Record<string, number> }).voiceSmoke[key],
      name,
    );
  expect(await count('workerLoads')).toBe(0);
  await settings.getByRole('button', { name: 'Load local voice', exact: true }).click();
  await expect(settings.getByText('Local voice ready · CPU', { exact: true })).toBeVisible();
  await settings.getByRole('button', { name: 'Preview voice', exact: true }).click();
  await expect.poll(() => count('started')).toBe(1);
  await settings.getByRole('button', { name: 'Stop voice', exact: true }).click();
  await settings.getByRole('button', { name: 'Preview voice', exact: true }).click();
  await expect.poll(() => count('started')).toBe(2);
  expect(await count('workerLoads')).toBe(1);
  await mode.selectOption('browser');
  await expect.poll(() => count('workerTerminated')).toBe(1);
  expect(await count('stopped')).toBe(2);
  await page.screenshot({ path: test.info().outputPath('kokoro-settings.png'), fullPage: true });
  expect(errors).toEqual([]);
  expect(forbidden).toEqual([]);
});
