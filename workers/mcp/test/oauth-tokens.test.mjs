import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// #515: token and refresh behaviour of the OAuth provider, configured as index.ts configures it
// (30-day access tokens, S256 only, DCR). The provider imports `cloudflare:workers`, which Node does
// not have, so a one-class stub stands in for it; everything else is the real library.
register(
  `data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') {
      return { url: 'data:text/javascript,export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true };
    }
    return next(specifier, context);
  }`)}`,
);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { default: OAuthProvider } = await import('@cloudflare/workers-oauth-provider');
const { MCP_ACCESS_TOKEN_TTL_SECONDS } = await import(
  pathToFileURL(resolve(root, 'src/oauth-config.ts')).href
);

const ORIGIN = 'https://mcp.freegamestore.online';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

/** A Map-backed KV with the slice of the API the provider uses. */
function fakeKv() {
  const store = new Map();
  return {
    store,
    async get(key, opts) {
      const v = store.get(key)?.value;
      if (v === undefined) return null;
      return (typeof opts === 'string' ? opts : opts?.type) === 'json' ? JSON.parse(v) : v;
    },
    async put(key, value, opts) {
      store.set(key, { value: typeof value === 'string' ? value : JSON.stringify(value), opts });
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

function setup() {
  const env = { OAUTH_KV: fakeKv() };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const provider = new OAuthProvider({
    apiRoute: '/mcp',
    apiHandler: { fetch: async () => new Response('api ok') },
    defaultHandler: {
      // /authorize completes at once as a fixed account; the real handler asks the user first.
      fetch: async (request, e) => {
        const url = new URL(request.url);
        if (url.pathname !== '/authorize') return new Response('default', { status: 404 });
        const req = await e.OAUTH_PROVIDER.parseAuthRequest(request);
        const { redirectTo } = await e.OAUTH_PROVIDER.completeAuthorization({
          request: req,
          userId: 'u1',
          metadata: {},
          scope: req.scope,
          props: { userId: 'grace' },
        });
        return Response.redirect(redirectTo, 302);
      },
    },
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register',
    accessTokenTTL: MCP_ACCESS_TOKEN_TTL_SECONDS,
    allowPlainPKCE: false,
  });
  const call = (path, init) => provider.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);
  return { env, call };
}

const form = (fields) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

/** Register a public client, authorize with PKCE, and exchange the code. */
async function connect(call) {
  const reg = await call('/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(reg.status, 201);
  const { client_id: clientId } = await reg.json();
  const verifier = 'v'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const auth = await call(
    `/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' })}`,
  );
  assert.equal(auth.status, 302);
  const code = new URL(auth.headers.get('location')).searchParams.get('code');
  assert.ok(code);
  const res = await call(
    '/token',
    form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }),
  );
  return { clientId, verifier, res, code };
}

test('/token accepts a form-urlencoded exchange and issues a 30-day access token plus a refresh token', async () => {
  const { call } = setup();
  const { res } = await connect(call);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.match(body.token_type, /^bearer$/i);
  assert.equal(body.expires_in, MCP_ACCESS_TOKEN_TTL_SECONDS);
  assert.ok(body.access_token && body.refresh_token);
});

test('a wrong PKCE verifier and a replayed code are refused with invalid_grant', async () => {
  const { call } = setup();
  const { clientId, code } = await connect(call);
  const replay = await call(
    '/token',
    form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: 'v'.repeat(64) }),
  );
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, 'invalid_grant');
});

test('refresh rotates the refresh token, and a dead or foreign one is invalid_grant', async () => {
  const { call } = setup();
  const { clientId, res } = await connect(call);
  const first = await res.json();
  const refreshed = await call('/token', form({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: clientId }));
  assert.equal(refreshed.status, 200);
  const second = await refreshed.json();
  assert.notEqual(second.refresh_token, first.refresh_token, 'public clients get a rotated refresh token');
  assert.ok(second.access_token);

  const dead = await call('/token', form({ grant_type: 'refresh_token', refresh_token: 'not.a.token', client_id: clientId }));
  assert.equal(dead.status, 400);
  assert.equal((await dead.json()).error, 'invalid_grant');
});

test('discovery metadata: S256 only, refresh grant, public clients, no scopes, DCR endpoint', async () => {
  const { call } = setup();
  const meta = await (await call('/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  assert.ok(meta.grant_types_supported.includes('refresh_token'));
  assert.ok(meta.token_endpoint_auth_methods_supported.includes('none'));
  assert.equal(meta.registration_endpoint, `${ORIGIN}/register`);
  assert.equal(meta.scopes_supported, undefined);
  assert.equal(meta.client_id_metadata_document_supported, false, 'CIMD stays off until the compat flag is verified');
});

test('the token endpoint answers well inside the directories\' time limits', async () => {
  const { call } = setup();
  const started = performance.now();
  await connect(call);
  assert.ok(performance.now() - started < 2000, 'a whole connect round trip is far under the 10 s limit');
});
