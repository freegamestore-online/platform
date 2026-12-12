// Actions only: this bundles isolated fixtures, never deploys or calls a real provider.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const consoleRequire = createRequire(
  new URL('../../../apps/console/package.json', import.meta.url),
);
const wranglerRequire = createRequire(consoleRequire.resolve('wrangler'));
const { Miniflare, convertV4MiniflareOptions } = await import(
  pathToFileURL(wranglerRequire.resolve('miniflare')).href
);
const { build } = await import(pathToFileURL(wranglerRequire.resolve('esbuild')).href);
const bundled = await build({
  entryPoints: {
    voice: fileURLToPath(new URL('../test/voice-runtime/entry.ts', import.meta.url)),
    provider: fileURLToPath(new URL('../test/voice-runtime/provider.ts', import.meta.url)),
  },
  outdir: '/fgs-voice-runtime',
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
});
const moduleFor = (name) => [
  {
    type: 'ESModule',
    path: `${name}.js`,
    contents: bundled.outputFiles.find((file) => file.path.endsWith(`/${name}.js`)).text,
  },
];
const flags = { compatibilityDate: '2025-05-01', compatibilityFlags: ['enable_request_signal'] };
const runtime = new Miniflare(
  convertV4MiniflareOptions({
    // The browser needs a real HTTPS origin for production __Host cookies.
    // Miniflare supplies a local-only development certificate; Node reset
    // controls retain their direct HTTP socket below. No production TLS is used.
    https: true,
    host: '127.0.0.1',
    port: 0,
    workers: [
      {
        name: 'fgs-voice-runtime',
        modules: moduleFor('voice'),
        ...flags,
        serviceBindings: { VOICE_PROVIDER: 'fgs-provider-fixture', AUTH: 'fgs-provider-fixture' },
        d1Databases: { DB: 'fgs-voice-cancellation-fixture' },
        unsafeDirectSockets: [{ host: '127.0.0.1', port: 0 }],
      },
      { name: 'fgs-provider-fixture', modules: moduleFor('provider'), ...flags },
    ],
  }),
);
const owner = 'github:100000001';
let stats;
async function waitFor(label, check, timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`FGS voice runtime timed out at ${label}: ${JSON.stringify(stats)}`);
}
try {
  const origin = await runtime.unsafeGetDirectURL('fgs-voice-runtime');
  const browserOrigin = await runtime.ready;
  assert.equal(browserOrigin.protocol, 'https:', 'Browser cookie fixture must use HTTPS.');
  const url = (path) => new URL(path, origin);
  assert.equal((await fetch(url('/seed'))).status, 200);
  const readStats = async () => {
    stats = await (await fetch(url('/stats'))).json();
    return stats;
  };
  const post = (path, body, identity = owner, headers = {}) =>
    fetch(url(path), {
      method: 'POST',
      headers: {
        Cookie: `__Host-fgs_token=${identity}`,
        Origin: origin.origin,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const speech = '/v1/voice/speech';
  const cancel = `${speech}/cancel`;
  const response = await post(speech, {
    accountId: owner,
    text: 'Hello.',
    voice: 'marin',
    requestId: crypto.randomUUID(),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), 'RIFF');
  assert.deepEqual([...bytes.subarray(44)], [1, 2, 3, 4]);
  const beforeDenied = await readStats();
  assert.equal(
    (await post(speech, { accountId: 'github:100000003', text: 'No key.' }, 'github:100000003'))
      .status,
    409,
  );
  assert.equal(
    (await post(speech, { accountId: owner, text: 'Wrong account.' }, 'github:100000002')).status,
    409,
  );
  assert.equal(
    (
      await post(speech, { accountId: owner, text: 'Cross-site.' }, owner, {
        Origin: 'https://hostile-game.freegamestore.online',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await post(speech, { accountId: owner, text: 'Wrong content.' }, owner, {
        'Content-Type': 'text/plain',
      })
    ).status,
    415,
  );
  assert.equal(
    (await post(speech, { accountId: owner, text: 'Canary.' }, 'create-canary')).status,
    401,
  );
  const precancel = crypto.randomUUID();
  assert.equal((await post(cancel, { accountId: owner, requestId: precancel })).status, 204);
  assert.equal(
    (await post(speech, { accountId: owner, text: 'pending', requestId: precancel })).status,
    499,
  );
  const afterDenied = await readStats();
  assert.equal(afterDenied.providerStarts, beforeDenied.providerStarts);
  assert.equal(afterDenied.calls, beforeDenied.calls);
  assert.equal(afterDenied.wrongKeys, 0);
  // A real TCP reset is a positive control for Request.signal. FIN/Chrome abort
  // may half-close HTTP/1, hence the separately exercised cancellation endpoint.
  const beforeReset = await readStats();
  const resetBody = JSON.stringify({
    accountId: owner,
    text: 'pending',
    requestId: crypto.randomUUID(),
  });
  const pending = request(url(speech), {
    agent: false,
    method: 'POST',
    headers: {
      Cookie: `__Host-fgs_token=${owner}`,
      Origin: origin.origin,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(resetBody),
    },
  });
  pending.on('error', () => {});
  pending.on('response', (r) => {
    r.on('error', () => {});
    r.resume();
  });
  pending.end(resetBody);
  await waitFor(
    'reset provider start',
    async () => (await readStats()).providerStarts > beforeReset.providerStarts,
  );
  pending.socket.resetAndDestroy();
  await waitFor('reset provider stop and lease release', async () => {
    const next = await readStats();
    return next.activeRequests === 0 && next.active === 0 && next.closes > beforeReset.closes;
  });
  if (process.env.VOICE_BROWSER_CHECK !== 'true')
    throw new Error('The release gate requires VOICE_BROWSER_CHECK=true.');
  const browserRequire = createRequire(
    new URL('../../../apps/console/web/package.json', import.meta.url),
  );
  const { chromium } = browserRequire('@playwright/test');
  const browser = await chromium.launch({ headless: true });
  try {
    // Certificate bypass applies only to this isolated Miniflare context.
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    await page.context().addCookies([
      {
        name: '__Host-fgs_token',
        value: owner,
        url: browserOrigin.href,
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    const cookies = await page.context().cookies(browserOrigin.href);
    assert.ok(
      cookies.some(
        (cookie) =>
          cookie.name === '__Host-fgs_token' &&
          cookie.secure &&
          cookie.httpOnly &&
          cookie.path === '/' &&
          cookie.value === owner,
      ),
      'Chromium must retain a valid host-only Secure session cookie on the local HTTPS origin.',
    );
    await page.goto(new URL('/browser', browserOrigin).href);
    const before = await readStats();
    await page.evaluate(
      ({ owner, speech }) => {
        Object.assign(globalThis, {
          voiceAbort: new AbortController(),
          voiceRequestId: crypto.randomUUID(),
        });
        const state = globalThis;
        state.voicePending = fetch(speech, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            accountId: owner,
            text: 'pending',
            voice: 'marin',
            requestId: state.voiceRequestId,
          }),
          signal: state.voiceAbort.signal,
        }).catch((error) => error.name);
      },
      { owner, speech },
    );
    await waitFor(
      'Chrome provider start',
      async () => (await readStats()).providerStarts > before.providerStarts,
    );
    const requestId = await page.evaluate(() => globalThis.voiceRequestId);
    // A newly installed account cookie cannot cancel the original owner's lease.
    assert.equal(
      (await post(cancel, { accountId: owner, requestId }, 'github:100000002')).status,
      409,
    );
    assert.equal((await readStats()).active, 1);
    await page.evaluate(() => globalThis.voiceAbort.abort());
    assert.equal(
      await page.evaluate(
        async ({ owner, cancel }) =>
          (
            await fetch(cancel, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'include',
              keepalive: true,
              body: JSON.stringify({ accountId: owner, requestId: globalThis.voiceRequestId }),
            })
          ).status,
        { owner, cancel },
      ),
      204,
    );
    assert.equal(await page.evaluate(() => globalThis.voicePending), 'AbortError');
    await waitFor('Chrome explicit cancellation cleanup', async () => {
      const next = await readStats();
      return next.activeRequests === 0 && next.active === 0 && next.closes > before.closes;
    });
    const after = await readStats();
    assert.ok(after.markers.some((row) => row.user_id === owner && row.request_id === requestId));
    assert.ok(
      !after.markers.some(
        (row) => row.user_id === 'github:100000002' && row.request_id === requestId,
      ),
    );
    assert.equal(after.wrongKeys, 0);
    console.log(
      'FGS production route / encrypted-vault / D1 / Chromium HTTP1 cancellation verified:',
      JSON.stringify({
        providerStarts: after.providerStarts - before.providerStarts,
        providerCloses: after.closes - before.closes,
        leaseReleased: after.active === 0,
      }),
    );
  } finally {
    await browser.close();
  }
} finally {
  await runtime.dispose();
}
