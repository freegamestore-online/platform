import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, type Page, type Route } from '@playwright/test';

export const origin = 'https://console.freegamestore.online';
export const agent = 'https://agent.freegamestore.online';
export const assets = resolve(process.env.PREVIEW_ASSETS || 'dist');
export const owner = 'github:100000001';
export const projectId = 'coder-fixture-session';
export const gameId = 'coder-fixture';
export const gameUrl = `https://${gameId}.freegamestore.online`;
export const project = {
  id: projectId,
  name: 'Coder fixture',
  gameId,
  gameUrl,
  deployed: true,
  createdAt: '2026-12-01T00:00:00Z',
};
export const cors = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Credentials': 'true',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
};
export const user = {
  github: 'coder-fixture',
  githubId: 100000001,
  sub: owner,
  avatarUrl: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
};

export async function staticHeaders() {
  const source = await readFile(resolve(assets, '_headers'), 'utf8');
  return Object.fromEntries(
    source.split('\n').flatMap((line) => {
      const match = line.match(/^\s+([\w-]+):\s*(.+)$/);
      return match ? [[match[1], match[2]]] : [];
    }),
  );
}
export function mime(path: string) {
  return path.endsWith('.wasm')
    ? 'application/wasm'
    : /\.m?js$/.test(path)
      ? 'text/javascript'
      : path.endsWith('.css')
        ? 'text/css'
        : path.endsWith('.svg')
          ? 'image/svg+xml'
          : path.endsWith('.json')
            ? 'application/json'
            : path.endsWith('.html')
              ? 'text/html'
              : 'application/octet-stream';
}
export function wave() {
  const bytes = Buffer.alloc(364);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(320, 40);
  return bytes;
}
export function sse(events: unknown[]) {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}
export type HarnessOptions = {
  history?: Record<string, unknown>;
  handler?: (route: Route, url: URL) => Promise<boolean>;
  browserSpeech?: boolean;
  fakeAudio?: boolean;
  fakeKokoro?: boolean;
  kidMode?: boolean;
};

/** Fail closed: every service request is fulfilled locally or aborted. */
export async function prepare(page: Page, options: HarnessOptions = {}) {
  await readFile(resolve(assets, 'index.html')); // A missing Actions artifact is a failure, never a skipped gate.
  const headers = await staticHeaders();
  await page.context().addCookies([
    {
      name: '__Host-fgs_token',
      value: 'fixture-console-cookie',
      url: origin,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
    {
      name: '__Host-fgs_token',
      value: 'fixture-agent-cookie',
      url: agent,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const errors: string[] = [];
  const forbidden: string[] = [];
  const history = options.history ?? {
    messages: [{ role: 'assistant', content: 'The voice smoke fixture is ready.' }],
    tasks: [],
    running: false,
    appId: gameId,
    appName: project.name,
    deployStatus: { phase: 'live', appUrl: gameUrl },
  };
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (options.handler && (await options.handler(route, url))) return;
    if (url.origin === origin) {
      const body =
        url.pathname === '/auth/me'
          ? { user }
          : url.pathname === '/auth/agent-handoff'
            ? { token: 'fixture-handoff' }
            : url.pathname === '/api/me'
              ? {
                  creator: {
                    github: user.github,
                    games: [],
                    banned: false,
                    maxGames: 10,
                    remaining: 10,
                  },
                }
              : null;
      if (body) return route.fulfill({ json: body });
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) {
        if (route.request().method() !== 'GET') forbidden.push(url.pathname);
        return route.fulfill({ json: { ok: true, games: [], totals: {}, statuses: {} } });
      }
      const file = /\.[a-z0-9]+$/i.test(url.pathname) ? url.pathname.slice(1) : 'index.html';
      try {
        return await route.fulfill({
          body: await readFile(resolve(assets, file)),
          headers,
          contentType: mime(file),
        });
      } catch {
        return route.fulfill({ status: 404, body: 'Missing fixture asset' });
      }
    }
    if (url.origin === agent) {
      if (route.request().method() === 'OPTIONS')
        return route.fulfill({ status: 204, headers: cors });
      const path = url.pathname;
      if (path === '/auth/handoff') return route.fulfill({ status: 204, headers: cors });
      if (path === '/v1/keys/status')
        return route.fulfill({
          json: { providers: [{ provider: 'anthropic' }, { provider: 'openai' }] },
          headers: cors,
        });
      if (path === '/sessions')
        return route.fulfill({
          json: { sessions: [project], totals: { input: 100, output: 50, games: 1 } },
          headers: cors,
        });
      if (path.startsWith('/sessions/') && route.request().method() === 'PUT')
        return route.fulfill({ json: { ok: true }, headers: cors });
      if (path.endsWith('/history')) return route.fulfill({ json: history, headers: cors });
      if (path.endsWith('/status'))
        return route.fulfill({
          json: { state: 'idle', deployStatus: history.deployStatus },
          headers: cors,
        });
      if (path.endsWith('/workspace'))
        return route.fulfill({ status: 404, json: { error: 'No preview fixture' }, headers: cors });
      if (path.endsWith('/import'))
        return route.fulfill({ json: { name: project.name, appUrl: gameUrl }, headers: cors });
      if (path === '/v1/comp/status')
        return route.fulfill({ json: { available: false }, headers: cors });
      if (path === '/v1/client-errors' || path === '/v1/errors')
        return route.fulfill({ status: 204, headers: cors });
      forbidden.push(`${route.request().method()} ${url.pathname}`);
      return route.abort();
    }
    if (url.origin === gameUrl)
      return route.fulfill({
        body: '<!doctype html><title>Published fixture</title>',
        contentType: 'text/html',
      });
    // The stylesheet/font fixture avoids an external fetch without adding source privileges.
    if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com')
      return route.fulfill({ body: '', contentType: 'text/css' });
    forbidden.push(url.origin + url.pathname);
    return route.abort();
  });
  await page.addInitScript(
    ({ owner, projectId, browserSpeech, fakeAudio, fakeKokoro, kidMode }) => {
      if (location.origin !== 'https://console.freegamestore.online') return;
      localStorage.setItem(`fgs_current_project:${owner}`, projectId);
      localStorage.setItem('fgs_provider', 'anthropic');
      // Kid-mode rewrites are a separate default-on AI view. These fixtures
      // exercise the original technical replies and must not request rewrites.
      localStorage.setItem(
        'stores-kid-mode',
        JSON.stringify({ enabled: kidMode, age: '8', vibe: 'funny' }),
      );
      const counters = {
        native: [] as string[],
        started: 0,
        stopped: 0,
        workerLoads: 0,
        workerSyntheses: 0,
        workerTerminated: 0,
      };
      Object.assign(window, { voiceSmoke: counters });
      class Utterance {
        text: string;
        volume = 1;
        lang = '';
        rate = 1;
        voice: unknown;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text: string) {
          this.text = text;
        }
      }
      Object.defineProperty(window, 'SpeechSynthesisUtterance', {
        configurable: true,
        value: Utterance,
      });
      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        value: browserSpeech
          ? {
              getVoices: () => [
                { voiceURI: 'fixture-system', name: 'Fixture voice', lang: 'en-US' },
              ],
              addEventListener() {},
              removeEventListener() {},
              cancel() {},
              speak(utterance: Utterance) {
                counters.native.push(utterance.text);
              },
            }
          : undefined,
      });
      if (fakeAudio) {
        class AudioOutput {
          state = 'suspended';
          destination = {};
          async resume() {
            this.state = 'running';
          }
          async suspend() {
            this.state = 'suspended';
          }
          async close() {
            this.state = 'closed';
          }
          async decodeAudioData(bytes: ArrayBuffer) {
            if (!bytes.byteLength) throw new Error('Empty audio');
            return { duration: 0.01 };
          }
          createBuffer() {
            return { copyToChannel() {} };
          }
          createBufferSource() {
            return {
              buffer: null,
              onended: null,
              connect() {},
              disconnect() {},
              start() {
                counters.started++;
              },
              stop() {
                counters.stopped++;
              },
            };
          }
        }
        Object.defineProperty(window, 'AudioContext', { configurable: true, value: AudioOutput });
      }
      if (fakeKokoro) {
        class LocalWorker {
          onmessage: ((event: { data: unknown }) => void) | null = null;
          onerror = null;
          onmessageerror = null;
          postMessage(message: { type: string; id: number; device?: string }) {
            if (message.type === 'load') {
              counters.workerLoads++;
              queueMicrotask(() =>
                this.onmessage?.({
                  data: {
                    type: 'ready',
                    id: message.id,
                    device: message.device,
                    voices: [{ id: 'af_heart', name: 'Heart', language: 'en-US' }],
                  },
                }),
              );
            } else {
              counters.workerSyntheses++;
              queueMicrotask(() =>
                this.onmessage?.({
                  data: {
                    type: 'audio',
                    id: message.id,
                    audio: new Float32Array(2400).fill(0.1),
                    sampleRate: 24000,
                  },
                }),
              );
            }
          }
          terminate() {
            counters.workerTerminated++;
          }
        }
        Object.defineProperty(window, 'Worker', { configurable: true, value: LocalWorker });
      }
    },
    {
      owner,
      projectId,
      browserSpeech: options.browserSpeech !== false,
      fakeAudio: options.fakeAudio !== false,
      fakeKokoro: options.fakeKokoro === true,
      kidMode: options.kidMode === true,
    },
  );
  return { errors, forbidden };
}
export async function openStudio(page: Page) {
  await page.goto(`${origin}/create/${gameId}`);
  await expect(page.getByRole('button', { name: 'AI settings', exact: true })).toBeVisible();
}
export async function noOverflow(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    ),
  ).toBe(true);
}
