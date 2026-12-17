import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sqliteD1 } from '../test/sqlite-d1';
import worker, {
  COOKIE_NAME,
  handleReviewerEnabled,
  handleReviewerForm,
  handleReviewerSession,
  jwtVerify,
} from './index';
import {
  hashReviewerPassword,
  MAX_FAILURES,
  PBKDF2_ITERATIONS,
  REVIEWER_SUB,
  reviewerEnabled,
  verifyReviewerPassword,
  WINDOW_MS,
} from './reviewer';

// #515: the reviewer sign-in is off unless switched on, checks a PBKDF2 hash, is rate limited per IP,
// audits every attempt, and mints an ordinary session for one fixed demo user.

const SECRET = 'test-jwt-secret';
const PASSWORD = 'correct horse battery staple';
const HASH = await hashReviewerPassword(PASSWORD);
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);

type Env = Parameters<typeof handleReviewerSession>[1];
function makeEnv(extra: Record<string, unknown> = {}) {
  const d1 = sqliteD1();
  const env = {
    DB: d1,
    JWT_SECRET: SECRET,
    REVIEWER_LOGIN_ENABLED: 'true',
    REVIEWER_PASSWORD_HASH: HASH,
    ...extra,
  } as unknown as Env;
  return { env, d1 };
}

function post(fields: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request('https://auth.freegamestore.online/reviewer/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams({ redirect: 'https://freegamestore.online/', ...fields }).toString(),
  });
}
const good = { username: 'reviewer', password: PASSWORD };
const audit = (d1: ReturnType<typeof sqliteD1>) =>
  (d1.sqlite.prepare('SELECT ip, outcome FROM reviewer_audit ORDER BY id').all() as { ip: string; outcome: string }[]).map(
    (r) => ({ ip: r.ip, outcome: r.outcome }),
  );

test('off by default: no flag, no hash, or a flag other than "true" all answer 404 on every route', async () => {
  for (const extra of [
    { REVIEWER_LOGIN_ENABLED: undefined },
    { REVIEWER_PASSWORD_HASH: undefined },
    { REVIEWER_PASSWORD_HASH: '   ' },
    { REVIEWER_LOGIN_ENABLED: 'false' },
    { REVIEWER_LOGIN_ENABLED: '1' },
  ]) {
    const { env, d1 } = makeEnv(extra);
    assert.equal(reviewerEnabled(env), false);
    assert.equal(handleReviewerEnabled(new Request('https://auth.freegamestore.online/reviewer/enabled'), env).status, 404);
    assert.equal(handleReviewerForm(new Request('https://auth.freegamestore.online/reviewer'), env).status, 404);
    assert.equal((await handleReviewerSession(post(good), env, { now: NOW })).status, 404);
    // A disabled route records and creates nothing.
    assert.equal(d1.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'reviewer_audit'").all().length, 0);
    assert.equal(d1.sqlite.prepare('SELECT id FROM users').all().length, 0);
  }
});

test('the real worker routes /reviewer/*: 404 when off, form and enabled probe when on', async () => {
  const off = makeEnv({ REVIEWER_LOGIN_ENABLED: undefined }).env;
  const on = makeEnv().env;
  const get = (path: string, env: Env) =>
    worker.fetch(new Request(`https://auth.freegamestore.online${path}`), env as never);
  assert.equal((await get('/reviewer/enabled', off)).status, 404);
  assert.equal((await get('/reviewer', off)).status, 404);
  assert.equal((await get('/reviewer/enabled', on)).status, 200);
  const form = await get('/reviewer?redirect=https://mcp.freegamestore.online/callback%3FreqId%3Dx', on);
  assert.equal(form.status, 200);
  const html = await form.text();
  assert.match(html, /name="username"/);
  assert.match(html, /name="password" type="password"/);
  assert.match(html, /value="https:\/\/mcp\.freegamestore\.online\/callback\?reqId=x"/);
  assert.equal(form.headers.get('x-frame-options'), 'DENY');
  assert.equal((await get('/v1/reviewer/enabled', on)).status, 200, 'the /v1 alias too');
});

test('password hashes: PBKDF2-SHA-256 at 100,000 iterations, salted, and malformed ones never match', async () => {
  assert.match(HASH, new RegExp(`^pbkdf2-sha256\\$${PBKDF2_ITERATIONS}\\$[\\w-]+\\$[\\w-]+$`));
  assert.notEqual(await hashReviewerPassword(PASSWORD), HASH, 'a fresh salt each time');
  assert.equal(await verifyReviewerPassword(PASSWORD, HASH), true);
  assert.equal(await verifyReviewerPassword('wrong', HASH), false);
  assert.equal(await verifyReviewerPassword('', HASH), false);
  for (const bad of ['', 'garbage', 'bcrypt$10$a$b', `pbkdf2-sha256$${PBKDF2_ITERATIONS + 1}$aaaa$bbbb`, 'pbkdf2-sha256$x$a$b', 'pbkdf2-sha256$1000$$']) {
    assert.equal(await verifyReviewerPassword(PASSWORD, bad), false, bad);
  }
});

test('a wrong password is 401, sets no session, and is audited as a failure', async () => {
  const { env, d1 } = makeEnv();
  const res = await handleReviewerSession(post({ username: 'reviewer', password: 'nope' }, { 'CF-Connecting-IP': '203.0.113.5' }), env, { now: NOW });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.match(await res.text(), /Wrong username or password/);
  assert.deepEqual(audit(d1), [{ ip: '203.0.113.5', outcome: 'failure' }]);
  assert.equal(d1.sqlite.prepare('SELECT id FROM users').all().length, 0, 'no demo user row from a failed attempt');
});

test('the right password with the wrong username is refused the same way', async () => {
  const { env, d1 } = makeEnv();
  const res = await handleReviewerSession(post({ username: 'admin', password: PASSWORD }), env, { now: NOW });
  assert.equal(res.status, 401);
  assert.equal(audit(d1)[0]?.outcome, 'failure');
});

test('the right credentials mint an ordinary session for the fixed demo user and are audited', async () => {
  const { env, d1 } = makeEnv();
  const res = await handleReviewerSession(post(good, { 'CF-Connecting-IP': '198.51.100.7' }), env, { now: NOW });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'https://freegamestore.online/');
  const cookie = res.headers.get('set-cookie') ?? '';
  const token = new RegExp(`${COOKIE_NAME}=([^;]+)`).exec(cookie)?.[1];
  assert.ok(token, 'a session cookie is set');
  const claims = await jwtVerify(token, SECRET);
  assert.equal(claims?.sub, REVIEWER_SUB);
  assert.equal(claims?.typ, undefined, 'a plain sign-in token, the kind every service already accepts');
  const iat = Math.floor(NOW / 1000);
  assert.equal(claims?.iat, iat);
  assert.equal(claims?.exp, iat + 7 * 24 * 3600, 'short-lived');
  assert.deepEqual(audit(d1), [{ ip: '198.51.100.7', outcome: 'success' }]);
  const row = d1.sqlite.prepare('SELECT id, name FROM users WHERE id = ?').get(REVIEWER_SUB);
  assert.ok(row, 'the account row exists, so revocation checks see a live account');
});

test('a sign-in headed for the MCP worker gets the handoff form, not a URL', async () => {
  const { env } = makeEnv();
  const res = await handleReviewerSession(
    post({ ...good, redirect: 'https://mcp.freegamestore.online/callback?reqId=abc' }),
    env,
    { now: NOW },
  );
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /\/auth\/handoff/);
  assert.doesNotMatch(res.headers.get('location') ?? '', /handoff/);
});

test(`${MAX_FAILURES} failures lock the IP out, even for the right password, until the window passes`, async () => {
  const { env, d1 } = makeEnv();
  const ip = { 'CF-Connecting-IP': '192.0.2.10' };
  for (let i = 0; i < MAX_FAILURES; i++) {
    assert.equal((await handleReviewerSession(post({ username: 'reviewer', password: `bad${i}` }, ip), env, { now: NOW + i })).status, 401);
  }
  const blocked = await handleReviewerSession(post(good, ip), env, { now: NOW + 10 });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '900');
  assert.equal(blocked.headers.get('set-cookie'), null, 'the right password gets nothing while locked out');
  assert.deepEqual(audit(d1).map((a) => a.outcome), [...Array(MAX_FAILURES).fill('failure'), 'blocked']);

  // Another address is unaffected.
  assert.equal((await handleReviewerSession(post(good, { 'CF-Connecting-IP': '192.0.2.11' }), env, { now: NOW + 10 })).status, 302);
  // After the window the first IP may try again; blocked attempts did not extend the lock.
  assert.equal((await handleReviewerSession(post(good, ip), env, { now: NOW + MAX_FAILURES + WINDOW_MS + 1 })).status, 302);
});

test('four failures are still allowed, and success does not need a prior failure count of zero', async () => {
  const { env } = makeEnv();
  const ip = { 'CF-Connecting-IP': '192.0.2.20' };
  for (let i = 0; i < MAX_FAILURES - 1; i++) {
    await handleReviewerSession(post({ username: 'reviewer', password: 'x' }, ip), env, { now: NOW });
  }
  assert.equal((await handleReviewerSession(post(good, ip), env, { now: NOW })).status, 302);
});

test('a cross-site form post is refused', async () => {
  const { env, d1 } = makeEnv();
  const res = await handleReviewerSession(post(good, { Origin: 'https://evil.example' }), env, { now: NOW });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('set-cookie'), null);
  // Refused before touching the database: nothing audited, nothing created.
  assert.equal(d1.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'reviewer_audit'").all().length, 0);
  assert.equal(d1.sqlite.prepare('SELECT id FROM users').all().length, 0);
});

test('an unsafe redirect falls back to the store, and an oversized body is refused', async () => {
  const { env } = makeEnv();
  const res = await handleReviewerSession(post({ ...good, redirect: 'https://evil.example/steal' }), env, { now: NOW });
  assert.equal(res.status, 302);
  assert.doesNotMatch(res.headers.get('location') ?? '', /evil/);
  const big = new Request('https://auth.freegamestore.online/reviewer/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `password=${'a'.repeat(5000)}`,
  });
  assert.equal((await handleReviewerSession(big, env, { now: NOW })).status, 413);
});
