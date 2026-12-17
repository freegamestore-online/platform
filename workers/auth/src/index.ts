import { handoffFormPage } from '../../../contracts/handoff-delivery/v1/contract';
import {
  CANARY_AUDIENCE,
  CANARY_CREATES_PER_DAY,
  canaryDay,
  canaryOidcRefusal,
  canarySessionClaims,
  canaryVerifyRefusal,
  isCanarySession,
  isCanarySessionClaims,
  isCanaryToken,
  presentedToken,
} from '../../../contracts/canary-session/v1/contract';
import { verifyGithubOidc } from '../../../contracts/github-oidc/v1/contract';
import { signHs256Jwt, verifyHs256Jwt } from '../../../contracts/session-jwt/v1/contract';
import {
  MAX_FAILURES,
  REVIEWER_NAME,
  REVIEWER_SESSION_SECONDS,
  REVIEWER_SUB,
  REVIEWER_USERNAME,
  type ReviewerEnv,
  recentFailures,
  recordAttempt,
  reviewerEnabled,
  reviewerFormPage,
  verifyReviewerPassword,
} from './reviewer';

interface Env extends ReviewerEnv {
  DB: D1Database;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  JWT_SECRET: string;
  /** HMAC key for the per-game pseudonymous ids `/me` returns to game origins
   *  (#441). Optional: falls back to a domain-separated use of JWT_SECRET.
   *  Changing it changes every game's player ids. */
  PAIRWISE_SECRET?: string;
  /** Transition switch (#441): set to `true` to also return the old shared
   *  `legacyId` to game origins so a game can migrate saved data. It restores the
   *  cross-game join key, so leave it unset except for a short migration window. */
  ME_LEGACY_ID?: string;
  /** Local development only (#486): one extra origin trusted with credentials,
   *  e.g. `http://localhost:5173` in `.dev.vars`. Unset in production. */
  DEV_ORIGIN?: string;
}

const ALLOWED_ORIGIN = /^https:\/\/[\w-]+\.freegamestore\.online$/;
const CONSOLE_ORIGIN = 'https://console.freegamestore.online';
/**
 * Pages that may sign the player out with a background request (#486). Games
 * are NOT here: a body-less POST is a CORS simple request, so any game could
 * otherwise end the player's session silently.
 */
const LOGOUT_ORIGINS = new Set([
  'https://freegamestore.online',
  CONSOLE_ORIGIN,
  'https://admin.freegamestore.online',
]);
/**
 * Browser sessions are deliberately host-only.  FGS publishes untrusted games
 * on sibling subdomains, so a Domain=.freegamestore.online cookie can be
 * tossed by a game and must never authenticate a privileged surface.
 */
export const COOKIE_NAME = '__Host-fgs_token';
const LEGACY_COOKIE_NAME = 'fgs_token';
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // 30 days
// A handoff is redeemed by the very next request after it is issued (the
// target's /auth/handoff, or the Studio's establishAgentSession), so a minute
// is plenty; it also bounds how long a leaked one (#450) is worth anything.
const HANDOFF_MAX_AGE = 60;
const HANDOFF_TARGETS = new Set([
  'https://console.freegamestore.online',
  'https://admin.freegamestore.online',
  'https://mcp.freegamestore.online',
  'https://agent.freegamestore.online',
]);
// Browser origins allowed to request a handoff for each target via
// /handoff/issue (#68). Server-to-server callers send no Origin. Games
// (*.freegamestore.online) are untrusted user content and get no handoff at
// all since the leaderboard was removed (#424, #491).
const HANDOFF_ISSUER_ORIGINS: Record<string, ReadonlySet<string>> = {
  'https://console.freegamestore.online': new Set(['https://console.freegamestore.online']),
  'https://admin.freegamestore.online': new Set(['https://admin.freegamestore.online']),
  'https://mcp.freegamestore.online': new Set(['https://mcp.freegamestore.online']),
  // The console establishes the Studio's agent session (/auth/agent-handoff).
  'https://agent.freegamestore.online': new Set([
    'https://agent.freegamestore.online',
    'https://console.freegamestore.online',
  ]),
};
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
const GITHUB_AUTH_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';
const CALLBACK_PATH = '/callback'; // Google OAuth callback route (see fetch router)

interface GitHubUser {
  id: number;
  login: string;
  avatar_url: string;
  name?: string | null;
}

// --- JWT utilities (HMAC-SHA256, no dependencies) ---

export function base64url(data: Uint8Array): string {
  let binary = '';
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlEncode(str: string): string {
  return base64url(new TextEncoder().encode(str));
}

export function base64urlDecode(str: string): string {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// Signing and verification live in the shared session-jwt contract (#490):
// alg, exp and iss are checked in one place. Tokens minted before the contract
// added `iss` have none, so a missing iss is still accepted here (a wrong one is
// not); drop allowMissingIss once the longest-lived of them has expired.
export function jwtSign(payload: Record<string, unknown>, secret: string): Promise<string> {
  return signHs256Jwt(payload, secret);
}

export function jwtVerify(token: string, secret: string): Promise<Record<string, unknown> | null> {
  return verifyHs256Jwt(token, secret, { allowMissingIss: true });
}

// --- CORS ---

// Broad CORS for identity endpoints (/me, OAuth) that games legitimately need
// for the GameAuth component. Reflects any *.freegamestore.online; safe because
// these endpoints expose only the player's own public identity, never secrets.
// A local dev origin is added per deployment by withDevOrigin (#486), never here.
function cors(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '';
  const allowed = ALLOWED_ORIGIN.test(origin) || origin === 'https://freegamestore.online';
  return {
    'Access-Control-Allow-Origin': allowed ? origin : '',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(data: unknown, status: number, request: Request): Response {
  return new Response(JSON.stringify(data), {
    status,
    // Identity and token-exchange responses must never be retained by a browser,
    // CDN, or shared intermediary. In particular, /v1/token/github returns a
    // bearer token in JSON and /me is authenticated user data.
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(request) },
  });
}

// --- Cookie helpers ---

function setTokenCookie(token: string): string {
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}`;
}

function clearTokenCookie(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** Retire the vulnerable cookie on successful sign-in/out without reading it. */
function clearLegacyTokenCookie(): string {
  return `${LEGACY_COOKIE_NAME}=; Domain=.freegamestore.online; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie') ?? '';
  const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return match ? match[1] : null;
}

// --- OAuth state / redirect safety ---

const OAUTH_STATE_COOKIE = '__Host-fgs_oauth_state';

/** SECURITY: allowlist the post-login redirect to our own origins. An
 *  attacker-controlled `redirect` param would otherwise be reflected into the
 *  Location header (open redirect / phishing). */
export function safeRedirect(raw: string | null | undefined): string {
  const fallback = 'https://freegamestore.online';
  if (!raw) return fallback;
  try {
    const u = new URL(raw);
    const h = u.hostname;
    if (
      u.protocol === 'https:' &&
      (h === 'freegamestore.online' || h.endsWith('.freegamestore.online'))
    ) {
      return u.toString();
    }
    if (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (h === 'localhost' || h === '127.0.0.1')
    ) {
      return u.toString();
    }
  } catch {
    /* not a valid absolute URL */
  }
  return fallback;
}

/** Short-lived, browser-bound nonce cookie for OAuth CSRF protection. */
function setStateCookie(nonce: string): string {
  return `${OAUTH_STATE_COOKIE}=${nonce}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`;
}

function clearStateCookie(): string {
  return `${OAUTH_STATE_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function handoffTarget(redirect: string): string | null {
  try {
    const origin = new URL(redirect).origin;
    return HANDOFF_TARGETS.has(origin) ? origin : null;
  } catch {
    return null;
  }
}

/**
 * Which tokens may be the SOURCE of a handoff for `target` (#463):
 *  - a plain sign-in token (no typ) — what the OAuth callbacks and
 *    /token/github mint; it is the user's root credential;
 *  - a per-site session whose aud is one of the origins trusted to issue
 *    handoffs for that target (the console's session for the Studio's agent
 *    handoff; each site's own session for itself).
 * Anything else — a session for some other site, or a handoff (#425) — is
 * refused: sessions are host-bound (#69), and this was the hop that
 * un-bound them. MCP and the agent never issue handoffs; they forward their
 * own session as X-FGS-Token and the receiver checks it via /me + audience.
 */
function canIssueHandoff(payload: Record<string, unknown>, target: string): boolean {
  if (payload.typ === undefined) return true;
  if (payload.typ !== 'fgs_session' || typeof payload.aud !== 'string') return false;
  return HANDOFF_ISSUER_ORIGINS[target]?.has(payload.aud) ?? false;
}

async function mintHandoff(token: string, target: string, secret: string): Promise<string> {
  const payload = await jwtVerify(token, secret).catch(() => null);
  if (!payload || !HANDOFF_TARGETS.has(target) || !canIssueHandoff(payload, target)) {
    throw new Error('invalid handoff');
  }
  const now = Math.floor(Date.now() / 1000);
  return jwtSign(
    {
      typ: 'fgs_handoff',
      // Single-use: /handoff/consume records the jti and refuses it again (#464).
      jti: crypto.randomUUID(),
      aud: target,
      sub: payload.sub,
      name: payload.name,
      avatar: payload.avatar,
      // Admin's allowlist reads the email from the per-site session minted at
      // consume time.
      email: payload.email,
      login: payload.login,
      iat: now,
      exp: now + HANDOFF_MAX_AGE,
    },
    secret,
  );
}

async function loginRedirect(redirect: string, token: string, secret: string): Promise<Response> {
  const target = handoffTarget(redirect);
  const headers = new Headers();
  headers.append('Set-Cookie', setTokenCookie(token));
  headers.append('Set-Cookie', clearLegacyTokenCookie());
  // The state cookie is single-use in practice because the provider code is
  // single-use, but clear it too so a completed login leaves no replay window.
  headers.append('Set-Cookie', clearStateCookie());
  if (!target) {
    headers.set('Location', redirect);
    headers.set('Cache-Control', 'no-store');
    headers.set('Referrer-Policy', 'no-referrer');
    return new Response(null, { status: 302, headers });
  }
  // A privileged site gets its handoff in a form POST, never in a URL (#450).
  return handoffFormPage(target, await mintHandoff(token, target, secret), redirect, headers);
}

// --- Route handlers ---

function getRedirectUri(request: Request): string {
  const url = new URL(request.url);
  return `${url.origin}${CALLBACK_PATH}`;
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const redirect = safeRedirect(url.searchParams.get('redirect'));
  const nonce = crypto.randomUUID();
  const state = base64urlEncode(JSON.stringify({ redirect, nonce }));

  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: getRedirectUri(request),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });

  return new Response(null, {
    status: 302,
    headers: { Location: `${GOOGLE_AUTH_URL}?${params}`, 'Set-Cookie': setStateCookie(nonce) },
  });
}

export async function handleCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const stateParam = url.searchParams.get('state');

  if (!code || !stateParam) {
    return new Response('Missing code or state', { status: 400 });
  }

  // SECURITY: validate the CSRF nonce (state must match the cookie set at /login)
  // and allowlist the redirect. Prevents login-CSRF / session fixation + open redirect.
  const cookieNonce = getCookie(request, OAUTH_STATE_COOKIE);
  let redirect = 'https://freegamestore.online';
  let stateNonce: string | undefined;
  try {
    const state = JSON.parse(base64urlDecode(stateParam)) as { redirect?: string; nonce?: string };
    redirect = safeRedirect(state.redirect);
    stateNonce = state.nonce;
  } catch {
    // fall through with default redirect
  }
  if (!cookieNonce || !stateNonce || cookieNonce !== stateNonce) {
    return new Response('Invalid OAuth state', { status: 403 });
  }

  // Exchange code for tokens
  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: getRedirectUri(request),
      grant_type: 'authorization_code',
    }),
  });

  if (!tokenRes.ok) {
    // Provider error bodies are outside our trust boundary and can contain
    // echoed request data. Log only the status, never a response body.
    console.error(`Google token exchange failed: HTTP ${tokenRes.status}`);
    return new Response('Token exchange failed', { status: 502 });
  }

  const tokens = (await tokenRes.json()) as { access_token: string };

  // Fetch user info
  const userRes = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });

  if (!userRes.ok) {
    console.error(`Google userinfo fetch failed: HTTP ${userRes.status}`);
    return new Response('Failed to fetch user info', { status: 502 });
  }

  const user = (await userRes.json()) as {
    sub: string;
    name: string;
    picture?: string;
    email?: string;
    email_verified?: boolean;
  };

  // Only trust a Google-verified email — it's what admin access is gated on, so
  // an unverified value must never make it into the token.
  const email = user.email_verified && user.email ? user.email.toLowerCase() : null;

  // Upsert user in D1
  await env.DB.prepare(
    `INSERT INTO users (id, name, avatar_url) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar_url = excluded.avatar_url, last_seen = datetime('now')`,
  )
    .bind(user.sub, user.name, user.picture ?? null)
    .run();

  // Create JWT. `email` is carried as a claim (verified only) so downstream
  // workers can gate on it — /me exposes it solely over the worker-to-worker
  // path, never to games (see handleMe).
  const now = Math.floor(Date.now() / 1000);
  const token = await jwtSign(
    {
      sub: user.sub,
      name: user.name,
      avatar: user.picture ?? null,
      email,
      iat: now,
      exp: now + COOKIE_MAX_AGE,
    },
    env.JWT_SECRET,
  );

  return loginRedirect(redirect, token, env.JWT_SECRET);
}

/** Pages that are part of the store itself and may see the real account id. */
const FIRST_PARTY_ORIGINS = new Set([
  'https://freegamestore.online',
  CONSOLE_ORIGIN,
  'https://admin.freegamestore.online',
  'https://agent.freegamestore.online',
  'https://mcp.freegamestore.online',
  'https://auth.freegamestore.online',
]);

/** True when a browser call to /me comes from a published game (#441). */
function isGameOrigin(origin: string, env: Env): boolean {
  if (!origin || !ALLOWED_ORIGIN.test(origin)) return false;
  if (FIRST_PARTY_ORIGINS.has(origin)) return false;
  return !(env.DEV_ORIGIN && origin === env.DEV_ORIGIN);
}

/**
 * Stable per-game player id: HMAC(key, sub + origin), truncated. The same
 * player gets a different id in every game, so two games cannot join their
 * records on it, and it cannot be mapped back to a GitHub id (#441).
 */
export async function pairwiseId(
  sub: unknown,
  origin: string,
  env: Pick<Env, 'JWT_SECRET' | 'PAIRWISE_SECRET'>,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(env.PAIRWISE_SECRET || env.JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, enc.encode(['fgs-pairwise-v1', String(sub), origin].join('\n'))),
  );
  let bin = '';
  for (const b of mac.slice(0, 16)) bin += String.fromCharCode(b);
  return `p_${btoa(bin).split('+').join('-').split('/').join('_').split('=').join('')}`;
}

export async function handleMe(request: Request, env: Env): Promise<Response> {
  // Accept the token from the cookie (browser) OR an Authorization Bearer
  // (worker-to-worker, e.g. agent/admin verifying an fgs_token — Workers can't
  // reliably set the Cookie header on a subrequest).
  // X-FGS-Token (worker-to-worker — Cloudflare strips Authorization/Cookie on
  // those hops), then Authorization Bearer, then the browser cookie.
  const authz = request.headers.get('Authorization') ?? '';
  const token =
    request.headers.get('X-FGS-Token') ||
    (authz.startsWith('Bearer ') ? authz.slice(7).trim() : '') ||
    getCookie(request, COOKIE_NAME);
  if (!token) {
    return json({ error: 'Not signed in' }, 401, request);
  }

  // A malformed token makes jwtVerify throw; that is a 401, not a 500.
  const payload = await jwtVerify(token, env.JWT_SECRET).catch(() => null);
  if (!payload) {
    return json({ error: 'Invalid or expired token' }, 401, request);
  }

  // /me must only accept SESSION credentials, and only for the service asking
  // (#69). A handoff is a short-lived exchange token — games used to hold a
  // leaderboard one — so presenting it here as X-FGS-Token used to return the
  // player's identity and email, and admin granted admin rights from that email.
  if (payload.typ === 'fgs_handoff') {
    return json({ error: 'Invalid or expired token' }, 401, request);
  }
  // Per-site sessions carry the site they were issued for. A caller lists the
  // audiences it accepts in X-FGS-Audience (comma-separated origins); a session
  // for any other site is rejected. Sign-in and CLI tokens carry no aud and are
  // unaffected. A caller that sends no header gets no audience check, so the
  // auth worker can deploy ahead of its callers without breaking them.
  const accepted = (request.headers.get('X-FGS-Audience') ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  if (
    payload.typ === 'fgs_session' &&
    accepted.length > 0 &&
    (typeof payload.aud !== 'string' || !accepted.includes(payload.aud))
  ) {
    return json({ error: 'Token not valid for this service' }, 401, request);
  }
  // The account was deleted after this token was issued, or is gone (#499).
  if (!(await accountLive(env.DB, payload))) {
    return json({ error: 'Invalid or expired token' }, 401, request);
  }

  // Email is PII, so expose it only on the worker-to-worker path (X-FGS-Token —
  // e.g. the admin worker resolving the signed-in user for its allowlist), never
  // to a game subdomain calling /me with the browser cookie over broad CORS.
  const includeEmail = !!request.headers.get('X-FGS-Token');

  // A published game gets a per-game pseudonym instead of the account id (#441):
  // `sub` is the same in every game and maps to a GitHub login, so it would let
  // games track a player across the store. No `login`, and no avatar URL that
  // embeds the GitHub id (avatars.githubusercontent.com/u/<id>).
  const origin = request.headers.get('Origin') ?? '';
  if (!includeEmail && isGameOrigin(origin, env)) {
    const avatar =
      typeof payload.avatar === 'string' && !/[/]u[/][0-9]+/.test(payload.avatar) ? payload.avatar : null;
    return json(
      {
        id: await pairwiseId(payload.sub, origin, env),
        name: payload.name,
        avatar,
        ...(env.ME_LEGACY_ID === 'true' ? { legacyId: payload.sub } : {}),
      },
      200,
      request,
    );
  }

  return json(
    // `login` is the GitHub username (distinct from `id`/`sub` = "github:<id>").
    // Consumers that provision GitHub resources for the signed-in creator (e.g.
    // the agent adding them as a repo collaborator) need the login, not the sub.
    {
      id: payload.sub,
      name: payload.name,
      avatar: payload.avatar,
      login: payload.login ?? null,
      ...(includeEmail ? { email: payload.email ?? null } : {}),
    },
    200,
    request,
  );
}

/**
 * Logout is a state change, so it must not be forgeable by a game (#486).
 * Allowed:
 *  - a background request from a first-party page (or the dev origin), or one
 *    the browser itself labels same-origin;
 *  - a top-level navigation (a form POST) the player started with a click:
 *    it takes them to this worker and back, and a game can't fire it on page
 *    load because the browser only marks user-activated navigations
 *    (Sec-Fetch-User). Older Safari sends no Sec-Fetch-*, so the games SDK's
 *    signOut uses the storefront's /signout page, a first-party Origin (#498).
 * Anything else — a game's fetch, a hidden iframe, a request with no browser
 * metadata — is refused.
 */
function logoutAllowed(request: Request, env: Env): boolean {
  const origin = request.headers.get('Origin');
  if (origin !== null && (LOGOUT_ORIGINS.has(origin) || (!!env.DEV_ORIGIN && origin === env.DEV_ORIGIN))) {
    return true;
  }
  if (origin === null && request.headers.get('Sec-Fetch-Site') === 'same-origin') return true;
  return (
    request.headers.get('Sec-Fetch-Mode') === 'navigate' &&
    request.headers.get('Sec-Fetch-Dest') === 'document' &&
    request.headers.get('Sec-Fetch-User') === '?1'
  );
}

function handleLogout(request: Request, env: Env): Response {
  if (!logoutAllowed(request, env)) return json({ error: 'forbidden origin' }, 403, request);
  const referrer = safeRedirect(request.headers.get('Referer'));
  // One Set-Cookie header per cookie. Comma-joining them into one header makes
  // browsers read a single cookie carrying the legacy cookie's Domain attribute,
  // and a __Host- cookie with a Domain is rejected — so it was never cleared.
  // CORS headers too: the storefront's /signout page (#498) calls this with
  // fetch, and browsers reject even a redirect: 'manual' answer without them.
  const headers = new Headers({ Location: referrer, 'Cache-Control': 'no-store', ...cors(request) });
  headers.append('Set-Cookie', clearTokenCookie());
  headers.append('Set-Cookie', clearLegacyTokenCookie());
  return new Response(null, { status: 302, headers });
}

/**
 * Which tokens may delete an account (#485): the user's sign-in token (no typ —
 * their root credential, which could mint a console session anyway) or a
 * console session, since the console's /auth/delete is the only caller. A
 * handoff (#425) or another site's session (agent, mcp, admin) may not.
 */
function canDeleteAccount(payload: Record<string, unknown>): boolean {
  if (payload.typ === undefined) return true;
  return payload.typ === 'fgs_session' && payload.aud === CONSOLE_ORIGIN;
}

async function handleDeleteAccount(request: Request, env: Env): Promise<Response> {
  // Header credentials only, never the cookie (#485): a same-site game page
  // gets the cookie sent automatically, so the cookie alone must not be enough
  // to delete the account. The console forwards its session as X-FGS-Token.
  const authz = request.headers.get('Authorization') ?? '';
  const token =
    request.headers.get('X-FGS-Token') ||
    (authz.startsWith('Bearer ') ? authz.slice('Bearer '.length).trim() : '');

  if (!token) {
    return json({ error: 'Not signed in' }, 401, request);
  }

  const payload = await jwtVerify(token, env.JWT_SECRET).catch(() => null);
  if (!payload || typeof payload.sub !== 'string' || !canDeleteAccount(payload)) {
    return json({ error: 'Invalid or expired token' }, 401, request);
  }
  // A token from before an earlier deletion must not delete the account the
  // user made when they signed in again (#499).
  if (!(await accountLive(env.DB, payload))) {
    return json({ error: 'Invalid or expired token' }, 401, request);
  }

  try {
    // Revoke every token issued so far, then delete the user, atomically
    // (#499). The watermark outlives the row, so it still holds if they sign in
    // again and get a new one.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO session_revocations (sub, revoked_at_ms) VALUES (?, ?)
         ON CONFLICT(sub) DO UPDATE SET revoked_at_ms = excluded.revoked_at_ms`,
      ).bind(payload.sub, Date.now()),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(payload.sub),
    ]);

    return json({ ok: true, message: 'Account deleted from auth' }, 200, request);
  } catch (error) {
    console.error('Account deletion failed:', error);
    return json(
      {
        ok: false,
        error: error instanceof Error ? error.message : 'Account deletion failed',
      },
      500,
      request,
    );
  }
}

// --- GitHub OAuth handlers ---

async function handleGitHubLogin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const redirect = safeRedirect(url.searchParams.get('redirect'));
  const nonce = crypto.randomUUID();
  const state = base64urlEncode(JSON.stringify({ redirect, nonce }));

  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: `${url.origin}/callback/github`,
    scope: 'read:user',
    state,
  });

  return new Response(null, {
    status: 302,
    headers: { Location: `${GITHUB_AUTH_URL}?${params}`, 'Set-Cookie': setStateCookie(nonce) },
  });
}

export async function handleGitHubCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const stateParam = url.searchParams.get('state');

  if (!code || !stateParam) {
    return new Response('Missing code or state', { status: 400 });
  }

  // SECURITY: validate the CSRF nonce + allowlist the redirect (see Google callback).
  const cookieNonce = getCookie(request, OAUTH_STATE_COOKIE);
  let redirect = 'https://freegamestore.online';
  let stateNonce: string | undefined;
  try {
    const state = JSON.parse(base64urlDecode(stateParam)) as { redirect?: string; nonce?: string };
    redirect = safeRedirect(state.redirect);
    stateNonce = state.nonce;
  } catch {
    /* fall through */
  }
  if (!cookieNonce || !stateNonce || cookieNonce !== stateNonce) {
    return new Response('Invalid OAuth state', { status: 403 });
  }

  // Exchange code for access token
  const tokenRes = await fetch(GITHUB_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  });

  if (!tokenRes.ok) {
    // See the Google path above: do not put provider-controlled bodies in logs.
    console.error(`GitHub token exchange failed: HTTP ${tokenRes.status}`);
    return new Response('Token exchange failed', { status: 502 });
  }

  const tokens = (await tokenRes.json()) as { access_token: string };

  // Fetch GitHub user
  const userRes = await fetch(GITHUB_USER_URL, {
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      'User-Agent': 'freegamestore-auth',
    },
  });

  if (!userRes.ok) {
    console.error(`GitHub userinfo fetch failed: HTTP ${userRes.status}`);
    return new Response('Failed to fetch user info', { status: 502 });
  }

  const ghUser = (await userRes.json()) as GitHubUser;

  const { token } = await mintGitHubUserToken(ghUser, env);

  return loginRedirect(redirect, token, env.JWT_SECRET);
}

async function mintGitHubUserToken(
  ghUser: GitHubUser,
  env: Env,
): Promise<{ token: string; expiresAt: number }> {
  // Upsert user — use github:<id> as the user ID to avoid collisions with Google users.
  const userId = `github:${ghUser.id}`;
  const displayName = ghUser.name ?? ghUser.login;
  await env.DB.prepare(
    `INSERT INTO users (id, name, avatar_url) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar_url = excluded.avatar_url, last_seen = datetime('now')`,
  )
    .bind(userId, displayName, ghUser.avatar_url)
    .run();

  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + COOKIE_MAX_AGE;
  const token = await jwtSign(
    {
      sub: userId,
      name: displayName,
      login: ghUser.login,
      avatar: ghUser.avatar_url,
      iat: now,
      exp: expiresAt,
    },
    env.JWT_SECRET,
  );
  return { token, expiresAt };
}

// Per-IP, in-memory (per isolate) limit on token exchanges. Each attempt costs
// an app-authenticated GitHub call, and the endpoint is the one place a stolen
// GitHub token can be tried against us.
const EXCHANGE_RATE_LIMIT = 10;
const EXCHANGE_RATE_WINDOW_MS = 60_000;
const exchangeBuckets = new Map<string, { count: number; resetAt: number }>();

function exchangeRateLimited(request: Request): boolean {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const now = Date.now();
  let bucket = exchangeBuckets.get(ip);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + EXCHANGE_RATE_WINDOW_MS };
    exchangeBuckets.set(ip, bucket);
  }
  bucket.count++;
  return bucket.count > EXCHANGE_RATE_LIMIT;
}

/**
 * SECURITY (#458): verify a GitHub token with GitHub's app-authenticated
 * check-token endpoint, NOT with `GET /user`. `/user` answers 200 for *any*
 * valid GitHub credential — a token minted for someone else's OAuth app, or a
 * leaked PAT — so authenticating that way let any such token be swapped for a
 * full FGS session belonging to its owner, who may never have authorized FGS at
 * all (confused deputy). `POST /applications/{client_id}/token` is 200 only for
 * tokens issued to *this* client_id, and 404 otherwise. The identity comes out
 * of the introspection response, so the user we mint for is by construction
 * the owner of the token we checked. Same fix as FAS (#47) and PAS (#84).
 */
async function introspectGitHubToken(
  githubToken: string,
  env: Env,
): Promise<
  | { kind: 'ok'; user: GitHubUser }
  | { kind: 'rejected' }
  | { kind: 'unconfigured' }
  | { kind: 'upstream'; status: number }
> {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return { kind: 'unconfigured' };
  const res = await fetch(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'freegamestore-auth',
    },
    body: JSON.stringify({ access_token: githubToken }),
  });
  // A 5xx is GitHub being unwell, not a verdict on the token.
  if (res.status >= 500) return { kind: 'upstream', status: res.status };
  // 404 = not issued to this app; 422 = malformed; 401 = our own app
  // credentials are wrong. All of them mean "don't mint a session".
  if (res.status !== 200) return { kind: 'rejected' };
  const intro = (await res.json().catch(() => null)) as { user?: GitHubUser } | null;
  if (!intro?.user || typeof intro.user.id !== 'number' || typeof intro.user.login !== 'string') {
    return { kind: 'rejected' };
  }
  return { kind: 'ok', user: intro.user };
}

/** CI/programmatic exchange: turn a GitHub token issued to FGS's OAuth app into
 * the same FGS JWT GitHub OAuth would mint. Also what the admin Worker proxies
 * `fgs login`'s exchange to (it holds no OAuth app secret of its own). Returns
 * JSON only and does not set a browser cookie. */
export async function handleGitHubTokenExchange(request: Request, env: Env): Promise<Response> {
  if (exchangeRateLimited(request)) {
    return json({ error: 'too many token exchanges, retry later' }, 429, request);
  }
  const authz = request.headers.get('Authorization') ?? '';
  let githubToken = authz.startsWith('Bearer ') ? authz.slice('Bearer '.length).trim() : '';
  if (!githubToken) {
    try {
      const body = (await request.json()) as { githubToken?: string };
      githubToken = body.githubToken?.trim() ?? '';
    } catch {
      return json({ error: 'missing GitHub token' }, 400, request);
    }
  }
  if (!githubToken) return json({ error: 'missing GitHub token' }, 400, request);

  const intro = await introspectGitHubToken(githubToken, env);
  if (intro.kind === 'unconfigured') {
    return json({ error: 'token exchange is not configured' }, 503, request);
  }
  if (intro.kind === 'upstream') {
    console.error(`GitHub check-token failed: HTTP ${intro.status}`);
    return json({ error: `github error: ${intro.status}` }, 502, request);
  }
  if (intro.kind === 'rejected') {
    return json({ error: 'github token was not issued to this application' }, 401, request);
  }

  const { token, expiresAt } = await mintGitHubUserToken(intro.user, env);
  return json({ token, login: intro.user.login, expiresAt }, 200, request);
}

// --- Tables the worker creates itself ---
// The auth worker binds only D1 (no KV) and has no migration step: each table
// it owns beyond `users` is created on first use, once per isolate (schema.sql
// lists them all).

const tableReady = new Map<string, Promise<unknown>>();

function ensureTable(db: D1Database, ddl: string): Promise<unknown> {
  let ready = tableReady.get(ddl);
  if (!ready) {
    ready = db
      .prepare(ddl)
      .run()
      .catch((e: unknown) => {
        tableReady.delete(ddl);
        throw e;
      });
    tableReady.set(ddl, ready);
  }
  return ready;
}

// --- Account revocation (#499) ---
// Tokens are stateless HS256, so deleting an account used to leave every token
// minted before it valid until `exp` (up to 30 days). Deletion now records a
// watermark for the subject, and every place auth accepts a token refuses one
// issued at or before it, or one whose account row is gone.
//
// The watermark lives in its own table, not on the users row: the row is what
// deletion removes, and a deleted user who signs in again gets a new row, so a
// column there would forget the deletion and bring the old tokens back.

const REVOCATIONS_DDL =
  'CREATE TABLE IF NOT EXISTS session_revocations (sub TEXT PRIMARY KEY, revoked_at_ms INTEGER NOT NULL)';

/**
 * Whether the account a verified token names still stands behind it: its users
 * row exists, and the token was issued after the account's last deletion.
 */
async function accountLive(db: D1Database, payload: Record<string, unknown>): Promise<boolean> {
  if (typeof payload.sub !== 'string') return false;
  // The create canary is not an account (#531); it has no row to be live.
  if (isCanarySession(payload)) return false;
  await ensureTable(db, REVOCATIONS_DDL);
  const row = await db
    .prepare(
      `SELECT EXISTS(SELECT 1 FROM users WHERE id = ?1) AS present,
              (SELECT revoked_at_ms FROM session_revocations WHERE sub = ?1) AS revoked_at_ms`,
    )
    .bind(payload.sub)
    .first<{ present: number; revoked_at_ms: number | null }>();
  if (!row?.present) return false;
  if (row.revoked_at_ms === null) return true;
  // `iat` is whole seconds, rounded down, and the watermark is milliseconds,
  // so a token minted in the same second as the deletion compares as at-or-
  // before it and is refused (the FAS per-second comparison let it through,
  // FAS #518). A token with no iat can't be placed after the deletion either.
  return typeof payload.iat === 'number' && payload.iat * 1000 > row.revoked_at_ms;
}

// --- Consumed-handoff set (#464) ---
// A handoff travels in a URL query string (#450), so anyone who sees one could
// redeem it again for a fresh 30-day session until it expired. Every handoff
// now carries a jti, and consuming records it here so a second redeem fails.
// The set is pruned of expired rows as it goes.

const CONSUMED_DDL =
  'CREATE TABLE IF NOT EXISTS handoff_consumed (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL)';

/** Record `jti` as consumed. False when it already was — a replay. */
async function consumeOnce(db: D1Database, jti: string, exp: number): Promise<boolean> {
  await ensureTable(db, CONSUMED_DDL);
  const inserted = await db
    .prepare('INSERT OR IGNORE INTO handoff_consumed (jti, exp) VALUES (?, ?)')
    .bind(jti, exp)
    .run();
  // Rows past their exp can never verify again, so they can go. Best-effort.
  await db
    .prepare('DELETE FROM handoff_consumed WHERE exp < ?')
    .bind(Math.floor(Date.now() / 1000))
    .run()
    .catch(() => {});
  return inserted.meta.changes === 1;
}

/** Exchange a short-lived, single-use, audience-bound handoff for a host-only target session. */
export async function handleHandoffConsume(request: Request, env: Env): Promise<Response> {
  const handoff = request.headers.get('X-FGS-Handoff') ?? '';
  const target = request.headers.get('X-FGS-Handoff-Target') ?? '';
  const payload = await jwtVerify(handoff, env.JWT_SECRET).catch(() => null);
  if (
    !payload ||
    payload.typ !== 'fgs_handoff' ||
    payload.aud !== target ||
    !HANDOFF_TARGETS.has(target) ||
    typeof payload.sub !== 'string' ||
    typeof payload.jti !== 'string' ||
    typeof payload.exp !== 'number'
  ) {
    return json({ error: 'invalid or expired handoff' }, 401, request);
  }
  // Issued before the account was deleted (#499).
  if (!(await accountLive(env.DB, payload))) {
    return json({ error: 'invalid or expired handoff' }, 401, request);
  }
  // Single-use (#464). Fail closed if the set can't be written: an un-recorded
  // consume would be a replayable one.
  let fresh: boolean;
  try {
    fresh = await consumeOnce(env.DB, payload.jti, payload.exp);
  } catch (e) {
    console.error('handoff consumed-set unavailable:', e instanceof Error ? e.message : e);
    return json({ error: 'handoff store unavailable' }, 503, request);
  }
  if (!fresh) return json({ error: 'invalid or expired handoff' }, 401, request);
  const now = Math.floor(Date.now() / 1000);
  const token = await jwtSign(
    {
      typ: 'fgs_session',
      aud: target,
      sub: payload.sub,
      name: payload.name,
      avatar: payload.avatar,
      email: payload.email,
      login: payload.login,
      iat: now,
      exp: now + COOKIE_MAX_AGE,
    },
    env.JWT_SECRET,
  );
  return json({ token }, 200, request);
}

/**
 * Issue a short-lived, single-use handoff. Privileged surfaces invoke this from
 * their server-side origin after reading their own HttpOnly cookie. Games get
 * none: the leaderboard, the only handoff they used, was removed (#424, #491).
 */
export async function handleHandoffIssue(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const target =
    request.headers.get('X-FGS-Handoff-Target') || url.searchParams.get('target') || '';
  const origin = request.headers.get('Origin');

  // Privileged targets (console, admin, mcp, agent) — #68. These used to accept
  // the session COOKIE from ANY *.freegamestore.online origin, and cors()
  // reflects those origins with credentials, so a game could mint e.g. a
  // console handoff for the player and redeem it as their session. Now:
  //  - a browser Origin must be one of that target's own trusted origins
  //    (server-to-server callers send none), and
  //  - the session must come from an explicit X-FGS-Token header, never the
  //    cookie a same-site game page gets sent automatically.
  const trusted = HANDOFF_ISSUER_ORIGINS[target];
  if (!trusted) return json({ error: 'not signed in' }, 401, request);
  if (origin !== null && !trusted.has(origin)) {
    return json({ error: 'handoff not allowed from this origin' }, 403, request);
  }
  const token = request.headers.get('X-FGS-Token') || '';
  const payload = await jwtVerify(token, env.JWT_SECRET).catch(() => null);
  if (!payload || typeof payload.sub !== 'string') {
    return json({ error: 'not signed in' }, 401, request);
  }
  // A handoff, or a session for some other site, is not a source (#425, #463).
  if (!canIssueHandoff(payload, target)) {
    return json({ error: 'token cannot issue a handoff for this target' }, 401, request);
  }
  // A token from before the account's deletion mints nothing (#499).
  if (!(await accountLive(env.DB, payload))) {
    return json({ error: 'not signed in' }, 401, request);
  }
  return json({ token: await mintHandoff(token, target, env.JWT_SECRET) }, 200, request);
}

// --- Reviewer sign-in (#515) ---
// A fixed username and password for directory reviewers, minting an ordinary session for one
// fixed demo user. Off (404 on every route) unless REVIEWER_LOGIN_ENABLED is "true" and
// REVIEWER_PASSWORD_HASH is set. See reviewer.ts.

const REVIEWER_ORIGIN = 'https://auth.freegamestore.online';

function reviewerHtml(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
      ...extra,
    },
  });
}

/** GET /reviewer/enabled — lets the MCP worker know whether to offer the link. 404 when off. */
export function handleReviewerEnabled(request: Request, env: Env): Response {
  return reviewerEnabled(env) ? json({ enabled: true }, 200, request) : json({ error: 'Not found' }, 404, request);
}

/** GET /reviewer?redirect=… — the sign-in form. */
export function handleReviewerForm(request: Request, env: Env): Response {
  if (!reviewerEnabled(env)) return json({ error: 'Not found' }, 404, request);
  const redirect = safeRedirect(new URL(request.url).searchParams.get('redirect'));
  return reviewerHtml(reviewerFormPage(redirect));
}

/** POST /reviewer/session — form fields username, password, redirect. */
export async function handleReviewerSession(
  request: Request,
  env: Env,
  test: { now?: number } = {},
): Promise<Response> {
  if (!reviewerEnabled(env)) return json({ error: 'Not found' }, 404, request);
  // The form is on this origin; a cross-site post must not sign anyone in.
  const origin = request.headers.get('Origin');
  if (origin && origin !== REVIEWER_ORIGIN) return json({ error: 'forbidden' }, 403, request);

  const now = test.now ?? Date.now();
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const raw = await request.text().catch(() => '');
  if (raw.length > 4096) return json({ error: 'too large' }, 413, request);
  const form = new URLSearchParams(raw);
  const redirect = safeRedirect(form.get('redirect'));

  if ((await recentFailures(env.DB, ip, now)) >= MAX_FAILURES) {
    await recordAttempt(env.DB, ip, 'blocked', now);
    return reviewerHtml(
      reviewerFormPage(redirect, 'Too many attempts. Try again in 15 minutes.'),
      429,
      { 'Retry-After': '900' },
    );
  }

  // Always check the password, so a wrong username costs the same time as a wrong password.
  const passwordOk = await verifyReviewerPassword(form.get('password') ?? '', env.REVIEWER_PASSWORD_HASH ?? '');
  if (!(passwordOk && form.get('username') === REVIEWER_USERNAME)) {
    await recordAttempt(env.DB, ip, 'failure', now);
    return reviewerHtml(reviewerFormPage(redirect, 'Wrong username or password.'), 401);
  }

  await recordAttempt(env.DB, ip, 'success', now);
  await env.DB.prepare(
    `INSERT INTO users (id, name, avatar_url) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_seen = datetime('now')`,
  )
    .bind(REVIEWER_SUB, REVIEWER_NAME, '')
    .run();
  const iat = Math.floor(now / 1000);
  const token = await jwtSign(
    { sub: REVIEWER_SUB, name: REVIEWER_NAME, login: REVIEWER_SUB, avatar: '', iat, exp: iat + REVIEWER_SESSION_SECONDS },
    env.JWT_SECRET,
  );
  return loginRedirect(redirect, token, env.JWT_SECRET);
}

// --- Create canary session (#531) ---
// The create canary (.github/workflows/create-canary.yml) trades its GitHub
// Actions OIDC token for a 15-minute `fgs_token` that names no person. This is
// the only place that mints one, and what it may then do is fixed in the
// canary-session contract: create and delete `e2e-create-*-test` games.

const CANARY_CREATES_DDL =
  'CREATE TABLE IF NOT EXISTS canary_creates (day TEXT PRIMARY KEY, n INTEGER NOT NULL)';

function canaryRefusal(request: Request, reason: string, status = 403): Response {
  return json({ error: 'forbidden', reason }, status, request);
}

/** POST /canary/session — `Authorization: Bearer <GitHub OIDC JWT>`, audience `freegamestore-canary`. */
export async function handleCanarySession(
  request: Request,
  env: Env,
  test: { now?: number; fetchImpl?: typeof fetch } = {},
): Promise<Response> {
  const authz = request.headers.get('Authorization') ?? '';
  const token = authz.startsWith('Bearer ') ? authz.slice(7).trim() : '';
  if (!token) return canaryRefusal(request, 'missing_token');
  const now = test.now ?? Date.now();

  let claims: Awaited<ReturnType<typeof verifyGithubOidc>>;
  try {
    claims = await verifyGithubOidc(token, {
      audience: CANARY_AUDIENCE,
      now,
      ...(test.fetchImpl ? { fetchImpl: test.fetchImpl } : {}),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // GitHub's key set being unreachable says nothing about the token.
    if (/JWKS/.test(message)) return canaryRefusal(request, 'jwks_unavailable', 503);
    return canaryRefusal(request, canaryVerifyRefusal(message));
  }
  const refusal = canaryOidcRefusal(claims);
  if (refusal) return canaryRefusal(request, refusal);

  // Single-use. Fail closed: an un-recorded jti would be a replayable one.
  let fresh: boolean;
  try {
    fresh = await consumeOnce(env.DB, `canary-oidc:${claims.jti}`, claims.exp);
  } catch (e) {
    console.error('canary jti set unavailable:', e instanceof Error ? e.message : e);
    return canaryRefusal(request, 'store_unavailable', 503);
  }
  if (!fresh) return canaryRefusal(request, 'replay');

  const nowS = Math.floor(now / 1000);
  const sessionClaims = canarySessionClaims(nowS);
  const session = await jwtSign(sessionClaims, env.JWT_SECRET);
  return json({ token: session, expires_at: sessionClaims.exp }, 200, request);
}

/**
 * POST /canary/authorize `{ action: "verify" | "create" }` — the other services
 * (admin, MCP) cannot verify the HS256 session themselves, and /me refuses it.
 * "create" additionally takes one of the day's CANARY_CREATES_PER_DAY slots, so a
 * leaked or looping session cannot fill the store with games: admin asks once per
 * provision, the one place both creation paths meet.
 */
export async function handleCanaryAuthorize(
  request: Request,
  env: Env,
  test: { now?: number } = {},
): Promise<Response> {
  const token = presentedToken(request);
  const claims = token ? await verifyHs256Jwt(token, env.JWT_SECRET).catch(() => null) : null;
  if (!claims || !isCanarySessionClaims(claims)) {
    return json({ error: 'invalid or expired canary session' }, 401, request);
  }
  const body = (await request.json().catch(() => null)) as { action?: unknown } | null;
  const action = body?.action;
  if (action === 'create') {
    const day = canaryDay(test.now ?? Date.now());
    let allowed: boolean;
    try {
      await ensureTable(env.DB, CANARY_CREATES_DDL);
      // The WHERE makes the increment itself the cap: no row changes once n is at
      // the cap, so concurrent creates cannot overshoot it.
      const taken = await env.DB.prepare(
        'INSERT INTO canary_creates (day, n) VALUES (?1, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1 WHERE n < ?2',
      )
        .bind(day, CANARY_CREATES_PER_DAY)
        .run();
      allowed = taken.meta.changes === 1;
    } catch (e) {
      console.error('canary create cap unavailable:', e instanceof Error ? e.message : e);
      return json({ error: 'canary store unavailable' }, 503, request);
    }
    if (!allowed) {
      return json({ error: `canary create cap reached (${CANARY_CREATES_PER_DAY} a day)` }, 429, request);
    }
  } else if (action !== 'verify') {
    return json({ error: 'action must be "verify" or "create"' }, 400, request);
  }
  return json({ sub: claims.sub, exp: claims.exp }, 200, request);
}

// --- Main ---

/** Trust the configured local dev origin with credentials (#486). Every
 *  response here is built by this worker, so its headers are mutable. */
function withDevOrigin(request: Request, env: Env, response: Response): Response {
  const origin = request.headers.get('Origin');
  if (env.DEV_ORIGIN && origin === env.DEV_ORIGIN) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Access-Control-Allow-Credentials', 'true');
  }
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withDevOrigin(request, env, await route(request, env));
  },
};

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  // Versioned alias: /v1/me, /v1/logout, etc. resolve to the same handlers
  // as their unversioned paths so older game bundles keep working while new
  // ones can adopt /v1. OAuth redirect URIs are always unversioned. See
  // platform/docs/API-CONTRACT.md (additive-only contract).
  const path = url.pathname.startsWith('/v1/') ? url.pathname.slice(3) : url.pathname;

  // CORS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors(request) });
  }

  // The create canary's own routes (#531) come before the gate below.
  if (request.method === 'POST' && path === '/canary/session') {
    return handleCanarySession(request, env);
  }
  if (request.method === 'POST' && path === '/canary/authorize') {
    return handleCanaryAuthorize(request, env);
  }

  // Deny by default (#531): a canary session is good for the two routes above
  // and nothing else, so every other route refuses it before looking at it.
  if (isCanaryToken(presentedToken(request))) {
    return canaryRefusal(request, 'canary_session');
  }

  // Reviewer sign-in (#515): 404 unless switched on.
  if (request.method === 'GET' && path === '/reviewer/enabled') return handleReviewerEnabled(request, env);
  if (request.method === 'GET' && path === '/reviewer') return handleReviewerForm(request, env);
  if (request.method === 'POST' && path === '/reviewer/session') return handleReviewerSession(request, env);

  // GitHub OAuth (primary — used by console + CLI)
  if (request.method === 'GET' && path === '/login') {
    return handleGitHubLogin(request, env);
  }
  if (request.method === 'GET' && path === '/callback/github') {
    return handleGitHubCallback(request, env);
  }
  if (request.method === 'POST' && path === '/token/github') {
    return handleGitHubTokenExchange(request, env);
  }
  if (request.method === 'POST' && path === '/handoff/consume') {
    return handleHandoffConsume(request, env);
  }
  if (request.method === 'POST' && path === '/handoff/issue') {
    return handleHandoffIssue(request, env);
  }

  // Google OAuth (legacy — used by games for player auth)
  if (request.method === 'GET' && path === '/login/google') {
    return handleLogin(request, env);
  }
  if (request.method === 'GET' && path === '/callback') {
    return handleCallback(request, env);
  }

  // GET /me
  if (request.method === 'GET' && path === '/me') {
    return handleMe(request, env);
  }

  // POST /logout
  if (request.method === 'POST' && path === '/logout') {
    return handleLogout(request, env);
  }

  // DELETE /account (self-service account deletion)
  if (request.method === 'DELETE' && path === '/account') {
    return handleDeleteAccount(request, env);
  }

  return json({ error: 'Not found' }, 404, request);
}
