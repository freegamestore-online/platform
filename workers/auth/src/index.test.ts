/**
 * Unit tests for auth worker utilities.
 * Uses Node's built-in test runner — no extra dependencies needed.
 *
 * Run: pnpm test
 *
 * These tests import the REAL helpers from src/index.ts (rather than
 * re-implementing them) so any drift in the production code is caught here.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import worker, {
  base64urlDecode,
  base64urlEncode,
  COOKIE_NAME,
  handleCallback,
  handleGitHubCallback,
  handleGitHubTokenExchange,
  handleHandoffConsume,
  handleHandoffIssue,
  handleMe,
  jwtSign,
  jwtVerify,
  safeRedirect,
} from './index';
import { sqliteD1 } from '../test/sqlite-d1';

// --- base64url (real helpers, imported) ---

test('base64urlEncode round-trips through base64urlDecode', () => {
  const original = JSON.stringify({ redirect: 'https://freegamestore.online' });
  const encoded = base64urlEncode(original);
  assert.equal(base64urlDecode(encoded), original);
});

test('base64urlEncode produces URL-safe output (no +, /, or =)', () => {
  // Use a string long enough that standard base64 would include padding/special chars
  const encoded = base64urlEncode('hello world from freegamestore auth');
  assert.doesNotMatch(encoded, /[+/=]/);
});

test('base64urlDecode handles URL-safe input correctly', () => {
  const input = 'aGVsbG8gd29ybGQ'; // "hello world" in base64url
  assert.equal(base64urlDecode(input), 'hello world');
});

test('CORS allowed origin regex accepts *.freegamestore.online', () => {
  const ALLOWED_ORIGIN = /^https:\/\/[\w-]+\.freegamestore\.online$/;
  assert.ok(ALLOWED_ORIGIN.test('https://chess.freegamestore.online'));
  assert.ok(ALLOWED_ORIGIN.test('https://tetris.freegamestore.online'));
  assert.equal(ALLOWED_ORIGIN.test('https://evil.com'), false);
  assert.equal(ALLOWED_ORIGIN.test('https://freegamestore.online'), false); // apex handled separately
});

// --- safeRedirect: open-redirect / phishing guard ---
// An attacker-controlled `redirect` param is reflected into the Location header
// after login, so anything not on our own origins must fall back.

const FALLBACK = 'https://freegamestore.online';

test('safeRedirect allows apex + subdomains of freegamestore.online (https only)', () => {
  assert.equal(safeRedirect('https://freegamestore.online'), 'https://freegamestore.online/');
  assert.equal(
    safeRedirect('https://console.freegamestore.online/settings'),
    'https://console.freegamestore.online/settings',
  );
  assert.equal(
    safeRedirect('https://chess.freegamestore.online/play'),
    'https://chess.freegamestore.online/play',
  );
});

test('safeRedirect allows localhost / 127.0.0.1 on any port and http', () => {
  assert.equal(safeRedirect('http://localhost:5173/'), 'http://localhost:5173/');
  assert.equal(safeRedirect('http://localhost:3000/callback'), 'http://localhost:3000/callback');
  assert.equal(safeRedirect('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787/');
});

test('safeRedirect rejects foreign, suffix-spoof, protocol-relative, and scheme attacks', () => {
  // Wholly foreign host.
  assert.equal(safeRedirect('http://evil.com'), FALLBACK);
  assert.equal(safeRedirect('https://evil.com/phish'), FALLBACK);
  // Suffix spoof — host ENDS with the brand but on an attacker domain.
  assert.equal(safeRedirect('https://freegamestore.online.evil.com'), FALLBACK);
  // A subdomain label that merely contains the brand string is not a real subdomain.
  assert.equal(safeRedirect('https://notfreegamestore.online'), FALLBACK);
  // Protocol-relative — no scheme, parses relative → not an absolute URL we trust.
  assert.equal(safeRedirect('//evil.com'), FALLBACK);
  // Dangerous schemes.
  assert.equal(safeRedirect('javascript:alert(1)'), FALLBACK);
  assert.equal(safeRedirect('data:text/html,<script>alert(1)</script>'), FALLBACK);
  // http (non-loopback) is not allowed even for our own host — cookies are Secure.
  assert.equal(safeRedirect('http://freegamestore.online'), FALLBACK);
});

test('safeRedirect rejects empty / null / garbage input', () => {
  assert.equal(safeRedirect(null), FALLBACK);
  assert.equal(safeRedirect(undefined), FALLBACK);
  assert.equal(safeRedirect(''), FALLBACK);
  assert.equal(safeRedirect('not a url'), FALLBACK);
});

// --- jwtSign / jwtVerify round-trip + tamper + expiry ---

const SECRET = 'test-jwt-secret-do-not-use-in-prod';

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

test('jwtVerify accepts a token minted by jwtSign and returns its claims', async () => {
  const token = await jwtSign({ sub: 'github:42', name: 'Ada', exp: nowSec() + 3600 }, SECRET);
  const payload = await jwtVerify(token, SECRET);
  assert.ok(payload);
  assert.equal(payload.sub, 'github:42');
  assert.equal(payload.name, 'Ada');
});

test('jwtVerify rejects a token whose signature byte was flipped', async () => {
  const token = await jwtSign({ sub: 'github:42', exp: nowSec() + 3600 }, SECRET);
  const [h, b, sig] = token.split('.');
  // Flip the first character of the signature to a different base64url char.
  const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
  assert.equal(await jwtVerify(`${h}.${b}.${flipped}`, SECRET), null);
});

test('jwtVerify rejects a token signed with a different secret', async () => {
  const token = await jwtSign({ sub: 'github:42', exp: nowSec() + 3600 }, SECRET);
  assert.equal(await jwtVerify(token, 'some-other-secret'), null);
});

test('jwtVerify rejects an expired token (exp in the past)', async () => {
  const token = await jwtSign({ sub: 'github:42', exp: nowSec() - 10 }, SECRET);
  assert.equal(await jwtVerify(token, SECRET), null);
});

test('jwtVerify rejects a token missing a numeric exp (never non-expiring)', async () => {
  const token = await jwtSign({ sub: 'github:42' }, SECRET);
  assert.equal(await jwtVerify(token, SECRET), null);
});

// #490: jwtSign stamps the FGS issuer; a token minted for another store is refused,
// while a pre-#490 token with no iss at all is still accepted until it expires.
test('jwtSign stamps iss=freegamestore and jwtVerify refuses another issuer', async () => {
  const mine = await jwtSign({ sub: 'github:42', exp: nowSec() + 3600 }, SECRET);
  assert.equal((await jwtVerify(mine, SECRET))?.iss, 'freegamestore');
  const foreign = await jwtSign({ sub: 'github:42', iss: 'freeappstore', exp: nowSec() + 3600 }, SECRET);
  assert.equal(await jwtVerify(foreign, SECRET), null);
});

// --- handleMe: email PII boundary ---
// Email is exposed ONLY over the worker-to-worker path (X-FGS-Token), never to a
// game subdomain calling /me with the browser cookie.

/** Subjects the tests sign tokens for; each has a users row (#499). */
const TEST_USERS = ['github:7', 'github:42', 'github:1', '9'];

/** A real SQLite D1 (consumed-handoff set #464, revocations #499) that also
 *  records each statement's SQL, and can be told to fail handoff inserts. */
function consumedDb(opts: { failInsert?: boolean } = {}) {
  const d1 = sqliteD1(TEST_USERS);
  const sql: string[] = [];
  return {
    ...d1,
    sql,
    jti: (jti: string) => !!d1.sqlite.prepare('SELECT 1 FROM handoff_consumed WHERE jti = ?').get(jti),
    prepare(query: string) {
      sql.push(query);
      if (opts.failInsert && query.startsWith('INSERT OR IGNORE INTO handoff_consumed')) {
        return { bind: () => ({ run: async () => { throw new Error('D1 down'); } }) };
      }
      return d1.prepare(query);
    },
  };
}

const ME_ENV = { JWT_SECRET: SECRET, DB: consumedDb() } as unknown as Parameters<
  typeof handleMe
>[1];

async function mintToken(): Promise<string> {
  return jwtSign(
    {
      sub: 'github:7',
      name: 'Grace',
      login: 'grace',
      avatar: 'https://x/a.png',
      email: 'grace@example.com',
      exp: nowSec() + 3600,
    },
    SECRET,
  );
}

test('handleMe includes email when authenticated via X-FGS-Token (worker-to-worker)', async () => {
  const token = await mintToken();
  const res = await handleMe(
    new Request('https://auth.freegamestore.online/me', { headers: { 'X-FGS-Token': token } }),
    ME_ENV,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.email, 'grace@example.com');
  assert.equal(body.id, 'github:7');
  assert.equal(body.login, 'grace');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

test('handleMe OMITS email when authenticated via the browser cookie only', async () => {
  const token = await mintToken();
  const res = await handleMe(
    new Request('https://auth.freegamestore.online/me', {
      headers: { Cookie: `__Host-fgs_token=${token}` },
    }),
    ME_ENV,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal('email' in body, false);
  assert.equal(body.id, 'github:7');
});

test('handleMe returns 401 with no token', async () => {
  const res = await handleMe(new Request('https://auth.freegamestore.online/me'), ME_ENV);
  assert.equal(res.status, 401);
});

test('worker routes GET /me and enforces the same PII boundary via the cookie', async () => {
  const token = await mintToken();
  const res = await worker.fetch(
    new Request('https://auth.freegamestore.online/me', {
      headers: { Cookie: `__Host-fgs_token=${token}` },
    }),
    ME_ENV as never,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal('email' in body, false);
});

test('auth ignores the legacy domain cookie even when it contains a valid session', async () => {
  const token = await mintToken();
  const res = await handleMe(
    new Request('https://auth.freegamestore.online/me', {
      headers: { Cookie: `fgs_token=${token}` },
    }),
    ME_ENV,
  );
  assert.equal(res.status, 401);
  assert.equal(COOKIE_NAME, '__Host-fgs_token');
});

test('a signed handoff can mint only its intended target-origin session', async () => {
  const source = await mintToken();
  const issue = await handleHandoffIssue(
    new Request(
      'https://auth.freegamestore.online/handoff/issue?target=https%3A%2F%2Fconsole.freegamestore.online',
      {
        method: 'POST',
        headers: { 'X-FGS-Token': source },
      },
    ),
    ME_ENV,
  );
  assert.equal(issue.status, 200);
  const { token: handoff } = (await issue.json()) as { token: string };
  const consumed = await handleHandoffConsume(
    new Request('https://auth.freegamestore.online/handoff/consume', {
      method: 'POST',
      headers: {
        'X-FGS-Handoff': handoff,
        'X-FGS-Handoff-Target': 'https://console.freegamestore.online',
      },
    }),
    ME_ENV,
  );
  assert.equal(consumed.status, 200);
  const { token } = (await consumed.json()) as { token: string };
  const payload = await jwtVerify(token, SECRET);
  assert.equal(payload?.typ, 'fgs_session');
  assert.equal(payload?.aud, 'https://console.freegamestore.online');

  const wrongTarget = await handleHandoffConsume(
    new Request('https://auth.freegamestore.online/handoff/consume', {
      method: 'POST',
      headers: {
        'X-FGS-Handoff': handoff,
        'X-FGS-Handoff-Target': 'https://admin.freegamestore.online',
      },
    }),
    ME_ENV,
  );
  assert.equal(wrongTarget.status, 401);
});

// --- handleCallback: verified-email + CSRF-nonce enforcement ---

/** A minimal D1 stub — the callback only issues a single upsert. */
function fakeDb() {
  return {
    prepare() {
      return {
        bind() {
          return { async run() {} };
        },
      };
    },
  };
}

/** Build a valid state param + matching nonce cookie for the CSRF check. */
function oauthState(redirect: string): { state: string; nonce: string } {
  const nonce = 'test-nonce-123';
  const state = base64urlEncode(JSON.stringify({ redirect, nonce }));
  return { state, nonce };
}

test('handleCallback 403s on OAuth nonce mismatch (login-CSRF guard)', async () => {
  const { state } = oauthState('https://freegamestore.online');
  const req = new Request(
    'https://auth.freegamestore.online/callback?code=abc&state=' + encodeURIComponent(state),
    {
      // Cookie nonce deliberately does NOT match the nonce embedded in `state`.
      headers: { Cookie: '__Host-fgs_oauth_state=WRONG-nonce' },
    },
  );
  const env = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<
    typeof handleCallback
  >[1];
  const res = await handleCallback(req, env);
  assert.equal(res.status, 403);
});

// --- handleGitHubCallback: CSRF-nonce enforcement ---
//
// GitHub is the login path the MCP's OAuth flow actually traverses (the Google
// callback above is the legacy player-auth path), so its nonce check is the one
// standing between a signed-in user and an attacker-driven sign-in. It was
// enforced but untested — these cover it directly.

test('handleGitHubCallback 403s when the cookie nonce does not match state', async () => {
  const { state } = oauthState('https://freegamestore.online');
  const req = new Request(
    'https://auth.freegamestore.online/callback/github?code=abc&state=' + encodeURIComponent(state),
    { headers: { Cookie: '__Host-fgs_oauth_state=WRONG-nonce' } },
  );
  const env = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<
    typeof handleGitHubCallback
  >[1];
  const res = await handleGitHubCallback(req, env);
  assert.equal(res.status, 403);
});

test('handleGitHubCallback 403s when the nonce cookie is absent entirely', async () => {
  // Fails CLOSED: no cookie must never be read as "nothing to compare, proceed".
  const { state } = oauthState('https://freegamestore.online');
  const req = new Request(
    'https://auth.freegamestore.online/callback/github?code=abc&state=' + encodeURIComponent(state),
  );
  const env = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<
    typeof handleGitHubCallback
  >[1];
  const res = await handleGitHubCallback(req, env);
  assert.equal(res.status, 403);
});

test('handleGitHubCallback 403s when state carries no nonce at all', async () => {
  // A state blob without a nonce must not satisfy the check by being "equal" to
  // an absent cookie value.
  const state = base64urlEncode(JSON.stringify({ redirect: 'https://freegamestore.online' }));
  const req = new Request(
    'https://auth.freegamestore.online/callback/github?code=abc&state=' + encodeURIComponent(state),
    { headers: { Cookie: '__Host-fgs_oauth_state=some-nonce' } },
  );
  const env = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<
    typeof handleGitHubCallback
  >[1];
  const res = await handleGitHubCallback(req, env);
  assert.equal(res.status, 403);
});

test('handleGitHubCallback 400s before any nonce work when code or state is missing', async () => {
  const env = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<
    typeof handleGitHubCallback
  >[1];
  const noState = await handleGitHubCallback(
    new Request('https://auth.freegamestore.online/callback/github?code=abc'),
    env,
  );
  assert.equal(noState.status, 400);
  const noCode = await handleGitHubCallback(
    new Request('https://auth.freegamestore.online/callback/github?state=abc'),
    env,
  );
  assert.equal(noCode.status, 400);
});

// #450: a sign-in for a privileged site hands over in a form POST, not in a URL.
test('handleCallback for the console answers a form page, with no token in any URL', async () => {
  const { state, nonce } = oauthState('https://console.freegamestore.online/profile');
  const req = new Request(
    'https://auth.freegamestore.online/callback?code=abc&state=' + encodeURIComponent(state),
    { headers: { Cookie: `__Host-fgs_oauth_state=${nonce}` } },
  );
  const env = {
    JWT_SECRET: SECRET,
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csecret',
    DB: fakeDb(),
  } as unknown as Parameters<typeof handleCallback>[1];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (u.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'at' }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ sub: '9', name: 'Eve', email: 'eve@example.com', email_verified: true }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    const res = await handleCallback(req, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Location'), null);
    assert.match(res.headers.get('Set-Cookie') ?? '', /__Host-fgs_token=/);
    assert.equal(res.headers.get('Referrer-Policy'), 'origin');
    const html = await res.text();
    assert.match(html, /method="post" action="https:\/\/console\.freegamestore\.online\/auth\/handoff"/);
    assert.doesNotMatch(html, /\?token=/);
    const handoff = /name="token" value="([^"]+)"/.exec(html)?.[1];
    assert.equal((await jwtVerify(handoff ?? '', SECRET))?.typ, 'fgs_handoff');
    assert.match(html, /name="return_to" value="https:\/\/console\.freegamestore\.online\/profile"/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('handleCallback carries a null email claim when Google reports email_verified:false', async () => {
  const { state, nonce } = oauthState('https://freegamestore.online');
  const req = new Request(
    'https://auth.freegamestore.online/callback?code=abc&state=' + encodeURIComponent(state),
    {
      headers: { Cookie: `__Host-fgs_oauth_state=${nonce}` },
    },
  );
  const env = {
    JWT_SECRET: SECRET,
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csecret',
    DB: fakeDb(),
  } as unknown as Parameters<typeof handleCallback>[1];

  // Stub the two outbound fetches: token exchange, then userinfo (unverified email).
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (u.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'at' }), { status: 200 });
    }
    if (u.includes('googleapis.com/oauth2/v3/userinfo')) {
      return new Response(
        JSON.stringify({ sub: '9', name: 'Eve', email: 'eve@example.com', email_verified: false }),
        {
          status: 200,
        },
      );
    }
    throw new Error('unexpected fetch: ' + u);
  }) as typeof fetch;

  try {
    const res = await handleCallback(req, env);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    const cookie = res.headers.get('Set-Cookie') ?? '';
    const m = cookie.match(/__Host-fgs_token=([^;]+)/);
    assert.ok(m, 'expected a session cookie to be set');
    const payload = await jwtVerify(m![1], SECRET);
    assert.ok(payload);
    assert.equal(payload.email, null); // unverified email must NOT be trusted
    assert.equal(payload.sub, '9');
    assert.match(cookie, /__Host-fgs_oauth_state=;.*Max-Age=0/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('handleCallback never logs a provider-controlled token-exchange error body', async () => {
  const { state, nonce } = oauthState('https://freegamestore.online');
  const req = new Request(
    'https://auth.freegamestore.online/callback?code=abc&state=' + encodeURIComponent(state),
    { headers: { Cookie: `__Host-fgs_oauth_state=${nonce}` } },
  );
  const env = {
    JWT_SECRET: SECRET,
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csecret',
    DB: fakeDb(),
  } as unknown as Parameters<typeof handleCallback>[1];
  const realFetch = globalThis.fetch;
  const realConsoleError = console.error;
  const logs: string[] = [];
  globalThis.fetch = (async () =>
    new Response('access_token=secret-token', { status: 400 })) as typeof fetch;
  console.error = ((message: string) => logs.push(message)) as typeof console.error;
  try {
    const res = await handleCallback(req, env);
    assert.equal(res.status, 502);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /HTTP 400/);
    assert.doesNotMatch(logs[0]!, /secret-token|access_token/);
  } finally {
    globalThis.fetch = realFetch;
    console.error = realConsoleError;
  }
});

// --- handleGitHubTokenExchange: a GitHub token mints an fgs_token ONLY if it was
// issued to FGS's own OAuth app (#458) ---
//
// It used to authenticate with GET /user, which is 200 for ANY valid GitHub
// credential (another app's token, a leaked PAT), so any of them became a full
// FGS session for its owner. Now it introspects with GitHub's app-authenticated
// check-token endpoint, which is 200 only for tokens issued to our client_id.

const CHECK_TOKEN_URL = 'https://api.github.com/applications/cid/token';

function exchangeEnv(overrides: Record<string, unknown> = {}) {
  let writes = 0;
  const env = {
    JWT_SECRET: SECRET,
    GITHUB_CLIENT_ID: 'cid',
    GITHUB_CLIENT_SECRET: 'csecret',
    DB: {
      prepare: () => ({
        bind: () => ({
          run: async () => {
            writes++;
            return {};
          },
        }),
      }),
    },
    ...overrides,
  } as unknown as Parameters<typeof handleGitHubTokenExchange>[1];
  return { env, writes: () => writes };
}

function exchangeReq(ip = `203.0.113.${Math.floor(Math.random() * 250)}`): Request {
  return new Request('https://auth.freegamestore.online/v1/token/github', {
    method: 'POST',
    headers: { Authorization: 'Bearer gh-test', 'CF-Connecting-IP': ip },
  });
}

/** Stub fetch with a check-token verdict; records the request it received. */
function stubCheckToken(status: number, body: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return calls;
}

test('exchange verifies with the app-authenticated check-token endpoint, never GET /user (#458)', async () => {
  const { env } = exchangeEnv();
  const realFetch = globalThis.fetch;
  const calls = stubCheckToken(200, {
    user: { id: 42, login: 'canary', avatar_url: 'https://x/avatar.png', name: 'Canary' },
  });
  try {
    const res = await handleGitHubTokenExchange(exchangeReq(), env);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, CHECK_TOKEN_URL);
    assert.equal(calls[0]!.init?.method, 'POST');
    const headers = calls[0]!.init?.headers as Record<string, string>;
    // Our app credentials authenticate the call; the user's token is the subject.
    assert.equal(headers.Authorization, `Basic ${btoa('cid:csecret')}`);
    assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), { access_token: 'gh-test' });
    const body = (await res.json()) as { token: string; login: string; expiresAt: number };
    assert.equal(body.login, 'canary');
    assert.equal(typeof body.expiresAt, 'number');
    const payload = await jwtVerify(body.token, SECRET);
    assert.ok(payload);
    assert.equal(payload.sub, 'github:42');
    assert.equal(payload.login, 'canary');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('exchange rejects a valid GitHub token issued to another app, writing no user (#458)', async () => {
  const { env, writes } = exchangeEnv();
  const realFetch = globalThis.fetch;
  // The token is perfectly valid — GET /user is 200 for it (that is what the old
  // code trusted) — but check-token is 404 because it belongs to a different
  // OAuth app (or is a PAT).
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://api.github.com/user') {
      return new Response(JSON.stringify({ id: 42, login: 'victim', avatar_url: 'https://x/a' }), {
        status: 200,
      });
    }
    assert.equal(url, CHECK_TOKEN_URL);
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  }) as typeof fetch;
  try {
    const res = await handleGitHubTokenExchange(exchangeReq(), env);
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { token?: string }).token, undefined);
    assert.equal(writes(), 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('exchange rejects a 200 introspection that carries no user (#458)', async () => {
  const { env, writes } = exchangeEnv();
  const realFetch = globalThis.fetch;
  stubCheckToken(200, { scopes: ['read:user'] });
  try {
    assert.equal((await handleGitHubTokenExchange(exchangeReq(), env)).status, 401);
    assert.equal(writes(), 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('exchange answers 503 without calling GitHub when the app credentials are unset (#458)', async () => {
  const { env } = exchangeEnv({ GITHUB_CLIENT_SECRET: '' });
  const realFetch = globalThis.fetch;
  const calls = stubCheckToken(200, {});
  try {
    assert.equal((await handleGitHubTokenExchange(exchangeReq(), env)).status, 503);
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('exchange reports a GitHub outage as 502, not as a bad token (#458)', async () => {
  const { env } = exchangeEnv();
  const realFetch = globalThis.fetch;
  const realConsoleError = console.error;
  console.error = (() => {}) as typeof console.error;
  stubCheckToken(503, 'upstream down');
  try {
    assert.equal((await handleGitHubTokenExchange(exchangeReq(), env)).status, 502);
  } finally {
    globalThis.fetch = realFetch;
    console.error = realConsoleError;
  }
});

test('exchange is rate-limited per client IP (#458)', async () => {
  const { env } = exchangeEnv();
  const realFetch = globalThis.fetch;
  stubCheckToken(404, {});
  try {
    const ip = '198.51.100.7';
    for (let i = 0; i < 10; i++) {
      assert.equal((await handleGitHubTokenExchange(exchangeReq(ip), env)).status, 401);
    }
    assert.equal((await handleGitHubTokenExchange(exchangeReq(ip), env)).status, 429);
    // Another client is unaffected.
    assert.equal((await handleGitHubTokenExchange(exchangeReq('198.51.100.8'), env)).status, 401);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('worker routes POST /v1/token/github', async () => {
  const { env } = exchangeEnv();
  const realFetch = globalThis.fetch;
  stubCheckToken(200, { user: { id: 43, login: 'route-canary', avatar_url: 'https://x/a.png' } });
  try {
    const res = await worker.fetch(exchangeReq(), env as never);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { token: string; login: string };
    assert.equal(body.login, 'route-canary');
    assert.ok(await jwtVerify(body.token, SECRET));
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- logout (#71) ---

test('POST /logout clears the __Host- session and the legacy cookie as separate Set-Cookie headers', async () => {
  const env = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<typeof worker.fetch>[1];
  const res = await worker.fetch(
    new Request('https://auth.freegamestore.online/logout', {
      method: 'POST',
      headers: {
        Origin: 'https://console.freegamestore.online',
        Referer: 'https://console.freegamestore.online/profile',
      },
    }),
    env,
  );
  assert.equal(res.status, 302);
  const cookies = res.headers.getSetCookie();
  // Comma-joining both into one header made browsers reject the __Host- clear
  // (it inherited the legacy cookie's Domain attribute).
  assert.equal(cookies.length, 2);
  const host = cookies.find((c) => c.startsWith(`${COOKIE_NAME}=;`));
  assert.ok(host, 'clears the __Host- session cookie');
  assert.match(host, /Max-Age=0/);
  assert.match(host, /Path=\//);
  assert.match(host, /Secure/);
  assert.doesNotMatch(host, /Domain=/i, '__Host- cookies must not carry a Domain');
  const legacy = cookies.find((c) => c.startsWith('fgs_token=;'));
  assert.ok(legacy, 'clears the legacy shared-domain cookie');
  assert.match(legacy, /Domain=\.freegamestore\.online/);
  assert.match(legacy, /Max-Age=0/);
});

// --- /handoff/issue origin binding (#68) ---
// A game at <x>.freegamestore.online could POST /handoff/issue with the
// player's session cookie (same-site, so it is sent) and read a console /
// admin / mcp / agent handoff from the CORS-enabled response, then redeem it
// for a session as that player. Privileged handoffs must only be mintable by
// their own trusted origin(s), from an explicit token, never the cookie.

function issueReq(
  target: string,
  opts: { origin?: string; cookie?: string; token?: string; game?: string } = {},
): Request {
  const headers: Record<string, string> = {};
  if (opts.origin) headers.Origin = opts.origin;
  if (opts.cookie) headers.Cookie = `${COOKIE_NAME}=${opts.cookie}`;
  if (opts.token) headers['X-FGS-Token'] = opts.token;
  const game = opts.game ? `&game=${encodeURIComponent(opts.game)}` : '';
  return new Request(
    `https://auth.freegamestore.online/handoff/issue?target=${encodeURIComponent(target)}${game}`,
    { method: 'POST', headers },
  );
}

const PRIVILEGED = [
  'https://console.freegamestore.online',
  'https://admin.freegamestore.online',
  'https://mcp.freegamestore.online',
  'https://agent.freegamestore.online',
];
const EVIL = 'https://evil-game.freegamestore.online';

test('a game origin cannot mint a privileged handoff with the player cookie (#68)', async () => {
  const session = await mintToken();
  for (const target of PRIVILEGED) {
    const res = await handleHandoffIssue(
      issueReq(target, { origin: EVIL, cookie: session }),
      ME_ENV,
    );
    assert.equal(res.status, 403, target);
    assert.equal(((await res.json()) as { token?: string }).token, undefined, target);
  }
});

test('a game origin cannot mint a privileged handoff even with an explicit token (#68)', async () => {
  const session = await mintToken();
  for (const target of PRIVILEGED) {
    const res = await handleHandoffIssue(
      issueReq(target, { origin: EVIL, token: session }),
      ME_ENV,
    );
    assert.equal(res.status, 403, target);
  }
});

test('the session cookie alone never authorizes a privileged handoff (#68)', async () => {
  const session = await mintToken();
  for (const target of PRIVILEGED) {
    const res = await handleHandoffIssue(issueReq(target, { cookie: session }), ME_ENV);
    assert.equal(res.status, 401, target);
  }
});

test('server-to-server issuance (explicit token, no Origin) still works (#68)', async () => {
  const session = await mintToken();
  // The console's /auth/agent-handoff function calls exactly like this.
  const res = await handleHandoffIssue(
    issueReq('https://agent.freegamestore.online', { token: session }),
    ME_ENV,
  );
  assert.equal(res.status, 200);
  assert.ok(((await res.json()) as { token?: string }).token);
});

test('a privileged target accepts its own trusted origin (#68)', async () => {
  const session = await mintToken();
  const res = await handleHandoffIssue(
    issueReq('https://agent.freegamestore.online', {
      origin: 'https://console.freegamestore.online',
      token: session,
    }),
    ME_ENV,
  );
  assert.equal(res.status, 200);
});

test('games can no longer mint a leaderboard handoff (#424)', async () => {
  const res = await handleHandoffIssue(
    issueReq('https://leaderboard.freegamestore.online', {
      origin: 'https://chess.freegamestore.online',
      cookie: await mintToken(),
      game: 'chess',
    }),
    ME_ENV,
  );
  assert.equal(res.status, 401);
  assert.equal(((await res.json()) as { token?: string }).token, undefined);
});

// --- /me token kind + audience (#69) ---
// /me checked only signature and expiry. A game legitimately holds a
// leaderboard handoff; sent to admin as X-FGS-Token it returned the player's
// email, and admin granted admin rights from that email (likewise agent/MCP).

const LB = 'https://leaderboard.freegamestore.online';
const ADMIN_ORIGIN = 'https://admin.freegamestore.online';

function meReq(token: string, audience?: string): Request {
  const headers: Record<string, string> = { 'X-FGS-Token': token };
  if (audience) headers['X-FGS-Audience'] = audience;
  return new Request('https://auth.freegamestore.online/me', { headers });
}

async function agentHandoff(): Promise<string> {
  const res = await handleHandoffIssue(
    issueReq('https://agent.freegamestore.online', { token: await mintToken() }),
    ME_ENV,
  );
  return ((await res.json()) as { token: string }).token;
}

async function sessionFor(aud: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return jwtSign(
    {
      typ: 'fgs_session',
      aud,
      sub: 'github:1',
      login: 'octo',
      email: 'octo@example.com',
      iat: now,
      exp: now + 3600,
    },
    SECRET,
  );
}

test('/me rejects a handoff presented as a credential (#69)', async () => {
  const handoff = await agentHandoff();
  assert.equal((await handleMe(meReq(handoff), ME_ENV)).status, 401);
  assert.equal((await handleMe(meReq(handoff, ADMIN_ORIGIN), ME_ENV)).status, 401);
});

test('/me rejects a session issued for another service (#69)', async () => {
  const res = await handleMe(meReq(await sessionFor(LB), ADMIN_ORIGIN), ME_ENV);
  assert.equal(res.status, 401);
});

test('/me accepts a session for a listed audience and returns its email (#69)', async () => {
  const res = await handleMe(
    meReq(await sessionFor(ADMIN_ORIGIN), `${ADMIN_ORIGIN},https://mcp.freegamestore.online`),
    ME_ENV,
  );
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { email?: string }).email, 'octo@example.com');
});

test('/me still accepts sign-in/CLI tokens (no aud) whatever the audience header (#69)', async () => {
  const signIn = await mintToken();
  assert.equal((await handleMe(meReq(signIn, ADMIN_ORIGIN), ME_ENV)).status, 200);
  assert.equal((await handleMe(meReq(signIn), ME_ENV)).status, 200);
});

test('/me answers a malformed token with 401, not a crash (#69)', async () => {
  assert.equal((await handleMe(meReq('not.a.jwt!!'), ME_ENV)).status, 401);
});

test('session handoffs carry the email admin needs (#69)', async () => {
  const agent = await jwtVerify(await agentHandoff(), SECRET);
  assert.equal(agent?.typ, 'fgs_handoff');
  assert.ok(agent && 'email' in agent);
});

// --- handoffs are exchange tokens, never credentials (#425) ---

test('a handoff cannot be exchanged for another handoff (#425)', async () => {
  const handoff = await agentHandoff();
  for (const target of PRIVILEGED) {
    const res = await handleHandoffIssue(issueReq(target, { token: handoff }), ME_ENV);
    assert.equal(res.status, 401, target);
  }
});

test('a session can still mint a handoff for another privileged target (#425)', async () => {
  // The console's /auth/agent-handoff presents its own console session.
  const res = await handleHandoffIssue(
    issueReq('https://agent.freegamestore.online', {
      token: await sessionFor('https://console.freegamestore.online'),
    }),
    ME_ENV,
  );
  assert.equal(res.status, 200);
});

// --- /handoff/issue: which tokens may be a handoff's SOURCE (#463) ---
// #68 bound the browser path and #425 stopped handoff-for-handoff, but any
// other non-handoff token still minted a handoff for ANY target: a session
// for one site (say mcp) presented server-to-server became a console / admin
// / agent session. Sessions are host-bound (#69); this was the hop that
// un-bound them.

const CONSOLE_ORIGIN = 'https://console.freegamestore.online';
const MCP_ORIGIN = 'https://mcp.freegamestore.online';
const AGENT_ORIGIN = 'https://agent.freegamestore.online';

test('a session for one site cannot mint a handoff for another site (#463)', async () => {
  const cases: [string, string][] = [
    [MCP_ORIGIN, CONSOLE_ORIGIN],
    [MCP_ORIGIN, ADMIN_ORIGIN],
    [MCP_ORIGIN, AGENT_ORIGIN],
    [ADMIN_ORIGIN, CONSOLE_ORIGIN],
    [ADMIN_ORIGIN, MCP_ORIGIN],
    [ADMIN_ORIGIN, AGENT_ORIGIN],
    [AGENT_ORIGIN, CONSOLE_ORIGIN],
    [AGENT_ORIGIN, ADMIN_ORIGIN],
    [CONSOLE_ORIGIN, ADMIN_ORIGIN],
    [CONSOLE_ORIGIN, MCP_ORIGIN],
  ];
  for (const [aud, target] of cases) {
    const res = await handleHandoffIssue(issueReq(target, { token: await sessionFor(aud) }), ME_ENV);
    assert.equal(res.status, 401, `${aud} -> ${target}`);
    assert.equal(((await res.json()) as { token?: string }).token, undefined, `${aud} -> ${target}`);
  }
});

test("a site's own session can mint a handoff for itself (#463)", async () => {
  for (const origin of PRIVILEGED) {
    const res = await handleHandoffIssue(issueReq(origin, { token: await sessionFor(origin) }), ME_ENV);
    assert.equal(res.status, 200, origin);
    const handoff = await jwtVerify(((await res.json()) as { token: string }).token, SECRET);
    assert.equal(handoff?.aud, origin);
  }
});

test('a session with a non-string or missing aud cannot mint any handoff (#463)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const noAud = await jwtSign(
    { typ: 'fgs_session', sub: 'github:1', login: 'octo', iat: now, exp: now + 3600 },
    SECRET,
  );
  for (const target of PRIVILEGED) {
    assert.equal((await handleHandoffIssue(issueReq(target, { token: noAud }), ME_ENV)).status, 401);
  }
});

// --- handoffs are single-use and short-lived (#464) ---
// A handoff travels in ?token= (#450). Without a jti and a consumed set, anyone
// who saw one could redeem it again for a fresh 30-day session for five minutes.

function consumeReq(handoff: string, target = CONSOLE_ORIGIN): Request {
  return new Request('https://auth.freegamestore.online/handoff/consume', {
    method: 'POST',
    headers: { 'X-FGS-Handoff': handoff, 'X-FGS-Handoff-Target': target },
  });
}

async function consoleHandoff(env = ME_ENV): Promise<string> {
  const res = await handleHandoffIssue(issueReq(CONSOLE_ORIGIN, { token: await mintToken() }), env);
  assert.equal(res.status, 200);
  return ((await res.json()) as { token: string }).token;
}

test('every handoff carries a unique jti and lives 60 seconds (#464)', async () => {
  const a = await jwtVerify(await consoleHandoff(), SECRET);
  const b = await jwtVerify(await consoleHandoff(), SECRET);
  assert.equal(typeof a?.jti, 'string');
  assert.equal(typeof b?.jti, 'string');
  assert.notEqual(a?.jti, b?.jti);
  assert.equal((a?.exp as number) - (a?.iat as number), 60);
});

test('a handoff can be consumed exactly once (#464)', async () => {
  const db = consumedDb();
  const env = { JWT_SECRET: SECRET, DB: db } as unknown as Parameters<typeof handleMe>[1];
  const handoff = await consoleHandoff(env);
  const first = await handleHandoffConsume(consumeReq(handoff), env);
  assert.equal(first.status, 200);
  assert.ok(((await first.json()) as { token?: string }).token);
  const { jti } = (await jwtVerify(handoff, SECRET)) as { jti: string };
  assert.ok(db.jti(jti), 'the jti was recorded as consumed');

  const replay = await handleHandoffConsume(consumeReq(handoff), env);
  assert.equal(replay.status, 401);
  assert.equal(((await replay.json()) as { token?: string }).token, undefined);
});

test('a handoff without a jti is refused (#464)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const legacy = await jwtSign(
    { typ: 'fgs_handoff', aud: CONSOLE_ORIGIN, sub: 'github:7', login: 'grace', iat: now, exp: now + 60 },
    SECRET,
  );
  assert.equal((await handleHandoffConsume(consumeReq(legacy), ME_ENV)).status, 401);
});

test('consume fails closed (503, no session) when the consumed set cannot be written (#464)', async () => {
  const env = {
    JWT_SECRET: SECRET,
    DB: consumedDb({ failInsert: true }),
  } as unknown as Parameters<typeof handleMe>[1];
  const realConsoleError = console.error;
  console.error = (() => {}) as typeof console.error;
  try {
    const res = await handleHandoffConsume(consumeReq(await consoleHandoff(env)), env);
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { token?: string }).token, undefined);
  } finally {
    console.error = realConsoleError;
  }
});

test('the consumed set is created once per isolate and pruned of expired rows on consume (#464)', async () => {
  const db = consumedDb();
  const env = { JWT_SECRET: SECRET, DB: db } as unknown as Parameters<typeof handleMe>[1];
  await handleHandoffConsume(consumeReq(await consoleHandoff(env)), env);
  assert.ok(db.sql.some((q) => /DELETE FROM handoff_consumed WHERE exp </.test(q)));
  // CREATE TABLE IF NOT EXISTS ran against the first DB this process consumed
  // through (ME_ENV's) and is cached after that — no provisioning step needed.
  const first = (ME_ENV as unknown as { DB: ReturnType<typeof consumedDb> }).DB;
  assert.ok(first.sql.some((q) => /CREATE TABLE IF NOT EXISTS handoff_consumed/.test(q)));
});

function deleteReq(headers: Record<string, string>): Request {
  return new Request('https://auth.freegamestore.online/account', { method: 'DELETE', headers });
}

test('DELETE /account rejects a handoff, and an Authorization header without Bearer (#425)', async () => {
  const db = consumedDb();
  const env = { JWT_SECRET: SECRET, DB: db } as unknown as Parameters<typeof handleMe>[1];
  const deleted = () => !db.sqlite.prepare("SELECT 1 FROM users WHERE id = 'github:7'").get();
  const handoff = await agentHandoff();
  assert.equal((await worker.fetch(deleteReq({ 'X-FGS-Token': handoff }), env)).status, 401);
  assert.equal(
    (await worker.fetch(deleteReq({ Authorization: `Bearer ${handoff}` }), env)).status,
    401,
  );
  const signIn = await mintToken();
  assert.equal((await worker.fetch(deleteReq({ Authorization: `Xearer ${signIn}` }), env)).status, 401);
  assert.equal(deleted(), false);
  assert.equal((await worker.fetch(deleteReq({ Authorization: `Bearer ${signIn}` }), env)).status, 200);
  assert.equal(deleted(), true);
});

// --- logout CSRF + dev origin (#486) ---

function logoutReq(headers: Record<string, string>): Request {
  return new Request('https://auth.freegamestore.online/v1/logout', { method: 'POST', headers });
}

test('POST /logout refuses a background request from a game, or one with no browser metadata (#486)', async () => {
  const env = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<typeof worker.fetch>[1];
  for (const headers of [
    { Origin: 'https://chess.freegamestore.online', 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'cors' },
    // A hidden iframe form post is a navigation, but not a top-level one.
    {
      Origin: 'https://chess.freegamestore.online',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'iframe',
      'Sec-Fetch-User': '?1',
    },
    // A form a game auto-submits on load: top-level, but no user activation.
    { Origin: 'https://chess.freegamestore.online', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' },
    { Origin: 'http://localhost:5173' },
    {},
  ]) {
    const res = await worker.fetch(logoutReq(headers), env);
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.equal(res.headers.getSetCookie().length, 0);
  }
});

test('POST /logout allows first-party pages, same-origin, and a visible top-level navigation (#486)', async () => {
  const env = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<typeof worker.fetch>[1];
  for (const headers of [
    { Origin: 'https://freegamestore.online' },
    { Origin: 'https://admin.freegamestore.online' },
    { 'Sec-Fetch-Site': 'same-origin' },
    // The games SDK's signOut: a clicked form POST that goes to auth and back.
    {
      Origin: 'https://chess.freegamestore.online',
      Referer: 'https://chess.freegamestore.online/',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-User': '?1',
    },
  ]) {
    const res = await worker.fetch(logoutReq(headers), env);
    assert.equal(res.status, 302, JSON.stringify(headers));
    assert.equal(res.headers.getSetCookie().length, 2);
  }
});

test('localhost:5173 is trusted only when DEV_ORIGIN names it (#486)', async () => {
  const prod = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<typeof worker.fetch>[1];
  const dev = { ...prod, DEV_ORIGIN: 'http://localhost:5173' } as typeof prod;
  const preflight = () =>
    new Request('https://auth.freegamestore.online/me', {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
  assert.equal((await worker.fetch(preflight(), prod)).headers.get('Access-Control-Allow-Origin'), '');
  assert.equal(
    (await worker.fetch(preflight(), dev)).headers.get('Access-Control-Allow-Origin'),
    'http://localhost:5173',
  );
  assert.equal((await worker.fetch(logoutReq({ Origin: 'http://localhost:5173' }), dev)).status, 302);
});

// --- DELETE /account: header credential + console audience only (#485) ---

test('DELETE /account ignores the cookie and refuses sessions for any site but the console (#485)', async () => {
  const db = consumedDb();
  const env = { JWT_SECRET: SECRET, DB: db } as unknown as Parameters<typeof handleMe>[1];
  const deleted = () => !db.sqlite.prepare("SELECT 1 FROM users WHERE id = 'github:1'").get();
  const consoleSession = await sessionFor('https://console.freegamestore.online');
  // A same-site game's fetch carries only the cookie.
  const cookieOnly = await worker.fetch(
    deleteReq({ Cookie: `${COOKIE_NAME}=${consoleSession}`, Origin: 'https://chess.freegamestore.online' }),
    env,
  );
  assert.equal(cookieOnly.status, 401);
  for (const aud of [
    'https://mcp.freegamestore.online',
    'https://agent.freegamestore.online',
    'https://admin.freegamestore.online',
  ]) {
    const res = await worker.fetch(deleteReq({ 'X-FGS-Token': await sessionFor(aud) }), env);
    assert.equal(res.status, 401, aud);
  }
  assert.equal(deleted(), false);
  assert.equal((await worker.fetch(deleteReq({ 'X-FGS-Token': consoleSession }), env)).status, 200);
  assert.equal(deleted(), true);
});

// --- account revocation on deletion (#499) ---

/** A sign-in token for github:7 issued `ago` seconds before now. */
async function signInIssued(ago: number): Promise<string> {
  const iat = nowSec() - ago;
  return jwtSign({ sub: 'github:7', login: 'grace', name: 'Grace', iat, exp: iat + 3600 }, SECRET);
}

test('after deletion, every earlier token is refused everywhere auth accepts one (#499)', async () => {
  const env = { JWT_SECRET: SECRET, DB: consumedDb() } as unknown as Parameters<typeof handleMe>[1];
  const signIn = await signInIssued(60);
  // Issued in the same second as the deletion: still before it (FAS #518).
  const sameSecond = await signInIssued(0);
  const handoff = await consoleHandoff(env);
  const consoleSession = ((await (await handleHandoffConsume(consumeReq(await consoleHandoff(env)), env)).json()) as {
    token: string;
  }).token;

  assert.equal((await worker.fetch(deleteReq({ 'X-FGS-Token': consoleSession }), env)).status, 200);

  for (const token of [signIn, sameSecond, consoleSession]) {
    assert.equal((await handleMe(meReq(token), env)).status, 401, '/me');
    assert.equal((await handleHandoffIssue(issueReq(CONSOLE_ORIGIN, { token }), env)).status, 401, 'issue');
  }
  assert.equal((await handleHandoffConsume(consumeReq(handoff), env)).status, 401, 'consume');
});

test('a fresh sign-in after deletion works, and the old tokens stay dead (#499)', async () => {
  const db = consumedDb();
  const env = { JWT_SECRET: SECRET, DB: db } as unknown as Parameters<typeof handleMe>[1];
  const old = await signInIssued(0);
  assert.equal((await worker.fetch(deleteReq({ 'X-FGS-Token': old }), env)).status, 200);
  // Deletion was recorded, then the user signs in again a little later: the
  // callback upserts a new users row and mints a token.
  db.sqlite.prepare('UPDATE session_revocations SET revoked_at_ms = revoked_at_ms - 5000').run();
  db.sqlite.prepare("INSERT INTO users (id, name) VALUES ('github:7', 'Grace')").run();
  const fresh = await signInIssued(0);

  assert.equal((await handleMe(meReq(fresh), env)).status, 200);
  assert.equal((await handleHandoffIssue(issueReq(CONSOLE_ORIGIN, { token: fresh }), env)).status, 200);
  const old2 = await signInIssued(10);
  assert.equal((await handleMe(meReq(old2), env)).status, 401);
  // A pre-deletion token can't delete the new account either.
  assert.equal((await worker.fetch(deleteReq({ 'X-FGS-Token': old2 }), env)).status, 401);
  assert.ok(db.sqlite.prepare("SELECT 1 FROM users WHERE id = 'github:7'").get());
});

test('a valid token whose account row is gone is refused (#499)', async () => {
  const env = { JWT_SECRET: SECRET, DB: consumedDb() } as unknown as Parameters<typeof handleMe>[1];
  const iat = nowSec();
  const orphan = await jwtSign({ sub: 'github:999', login: 'ghost', iat, exp: iat + 3600 }, SECRET);
  assert.equal((await handleMe(meReq(orphan), env)).status, 401);
  assert.equal((await handleHandoffIssue(issueReq(CONSOLE_ORIGIN, { token: orphan }), env)).status, 401);
});

test('POST /logout from the storefront answers with CORS headers, for its /signout fetch (#498)', async () => {
  const env = { JWT_SECRET: SECRET, DB: fakeDb() } as unknown as Parameters<typeof worker.fetch>[1];
  const res = await worker.fetch(logoutReq({ Origin: 'https://freegamestore.online' }), env);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://freegamestore.online');
  assert.equal(res.headers.get('Access-Control-Allow-Credentials'), 'true');
  assert.equal(res.headers.getSetCookie().length, 2);
});

// --- /me gives a game a per-game pseudonym, not the account id (#441) ---

async function gameMe(origin: string | null, extra: Record<string, unknown> = {}, env: object = {}) {
  const token = await jwtSign(
    {
      sub: 'github:7',
      name: 'Grace',
      login: 'grace',
      avatar: 'https://avatars.githubusercontent.com/u/7?v=4',
      exp: nowSec() + 3600,
      ...extra,
    },
    SECRET,
  );
  const headers: Record<string, string> = { Cookie: `__Host-fgs_token=${token}` };
  if (origin) headers.Origin = origin;
  const res = await handleMe(
    new Request('https://auth.freegamestore.online/me', { headers }),
    { ...ME_ENV, ...env } as unknown as Parameters<typeof handleMe>[1],
  );
  assert.equal(res.status, 200);
  return (await res.json()) as Record<string, unknown>;
}

test('/me from a game origin: pseudonymous id, no login, no legacyId, no id-bearing avatar (#441)', async () => {
  const body = await gameMe('https://chess.freegamestore.online');
  assert.match(String(body.id), /^p_[A-Za-z0-9_-]{22}$/);
  assert.notEqual(body.id, 'github:7');
  assert.equal('login' in body, false);
  assert.equal('legacyId' in body, false);
  assert.equal(body.avatar, null);
  assert.equal(body.name, 'Grace');
  assert.equal(JSON.stringify(body).includes('github:7'), false);
});

test('/me: the same player gets different ids in different games, a stable id in one (#441)', async () => {
  const chess = await gameMe('https://chess.freegamestore.online');
  const chessAgain = await gameMe('https://chess.freegamestore.online');
  const snake = await gameMe('https://snake.freegamestore.online');
  assert.equal(chess.id, chessAgain.id);
  assert.notEqual(chess.id, snake.id);
});

test('/me: another player gets another id in the same game (#441)', async () => {
  const a = await gameMe('https://chess.freegamestore.online');
  const b = await gameMe('https://chess.freegamestore.online', { sub: 'github:42' });
  assert.notEqual(a.id, b.id);
});

test('/me: PAIRWISE_SECRET changes the ids (#441)', async () => {
  const a = await gameMe('https://chess.freegamestore.online');
  const b = await gameMe('https://chess.freegamestore.online', {}, { PAIRWISE_SECRET: 'other-key' });
  assert.notEqual(a.id, b.id);
});

test('/me: legacyId only when ME_LEGACY_ID=true (#441)', async () => {
  const body = await gameMe('https://chess.freegamestore.online', {}, { ME_LEGACY_ID: 'true' });
  assert.equal(body.legacyId, 'github:7');
  assert.match(String(body.id), /^p_/);
  assert.equal('login' in body, false);
});

test('/me: a non-GitHub avatar is kept for games (#441)', async () => {
  const body = await gameMe('https://chess.freegamestore.online', { avatar: 'https://lh3.example/pic.png' });
  assert.equal(body.avatar, 'https://lh3.example/pic.png');
});

test('/me: first-party origins and no-Origin calls still get the full response (#441)', async () => {
  for (const origin of [
    'https://freegamestore.online',
    'https://console.freegamestore.online',
    'https://admin.freegamestore.online',
    null,
  ]) {
    const body = await gameMe(origin);
    assert.equal(body.id, 'github:7', String(origin));
    assert.equal(body.login, 'grace');
  }
});
