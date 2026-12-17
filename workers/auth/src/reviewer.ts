// Reviewer sign-in (#515): one demo account for the people who review the MCP connector for the
// Claude and ChatGPT directories. GitHub's device verification and 2FA block them, so the auth
// worker also accepts one fixed username and password and mints an ordinary session for one
// fixed demo user. Everything is off unless REVIEWER_LOGIN_ENABLED is "true" AND
// REVIEWER_PASSWORD_HASH is set (see wrangler.toml), so it is safe to deploy before either exists.

export const REVIEWER_USERNAME = 'reviewer';
/** The demo user: a fixed sub, so the usual ownership checks confine it to its own games. */
export const REVIEWER_SUB = 'reviewer-demo';
export const REVIEWER_NAME = 'Reviewer demo';
/** WebCrypto in Workers allows at most 100,000 PBKDF2 iterations. */
export const PBKDF2_ITERATIONS = 100_000;
export const MAX_FAILURES = 5;
export const WINDOW_MS = 15 * 60 * 1000;
/** A reviewer session is short: a review is days, and the password is rotated after each. */
export const REVIEWER_SESSION_SECONDS = 7 * 24 * 60 * 60;

export interface ReviewerEnv {
  /** "true" turns the sign-in on. Anything else, or unset: every reviewer route answers 404. */
  REVIEWER_LOGIN_ENABLED?: string;
  /** `pbkdf2-sha256$<iterations>$<salt b64url>$<hash b64url>`, from hashReviewerPassword. */
  REVIEWER_PASSWORD_HASH?: string;
}

export function reviewerEnabled(env: ReviewerEnv): boolean {
  return env.REVIEWER_LOGIN_ENABLED === 'true' && !!env.REVIEWER_PASSWORD_HASH?.trim();
}

const b64 = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

/** Produce the value for REVIEWER_PASSWORD_HASH. Run it where the password is typed, never commit it. */
export async function hashReviewerPassword(
  password: string,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(16)),
  iterations = PBKDF2_ITERATIONS,
): Promise<string> {
  return `pbkdf2-sha256$${iterations}$${b64(salt)}$${b64(await pbkdf2(password, salt, iterations))}`;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Whether `password` matches a stored hash. A malformed hash is a mismatch, never an error. */
export async function verifyReviewerPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iterations, salt, hash] = stored.trim().split('$');
  const n = Number(iterations);
  if (scheme !== 'pbkdf2-sha256' || !salt || !hash || !Number.isInteger(n) || n < 1 || n > PBKDF2_ITERATIONS) {
    return false;
  }
  try {
    return timingSafeEqual(await pbkdf2(password, unb64(salt), n), unb64(hash));
  } catch {
    return false;
  }
}

// --- Rate limit and audit (D1, so they hold across isolates) ---

const ATTEMPTS_DDL =
  'CREATE TABLE IF NOT EXISTS reviewer_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER NOT NULL, ip TEXT NOT NULL, outcome TEXT NOT NULL)';
const ready = new WeakMap<object, Promise<unknown>>();

function ensureAudit(db: D1Database): Promise<unknown> {
  let p = ready.get(db);
  if (!p) {
    p = db
      .prepare(ATTEMPTS_DDL)
      .run()
      .catch((e: unknown) => {
        ready.delete(db);
        throw e;
      });
    ready.set(db, p);
  }
  return p;
}

export type ReviewerOutcome = 'success' | 'failure' | 'blocked';

/** Failed sign-ins from this IP in the last 15 minutes. */
export async function recentFailures(db: D1Database, ip: string, now: number): Promise<number> {
  await ensureAudit(db);
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM reviewer_audit WHERE ip = ?1 AND outcome = 'failure' AND at_ms > ?2")
    .bind(ip, now - WINDOW_MS)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** One audit row per attempt, success or failure. Never stores the username or password tried. */
export async function recordAttempt(
  db: D1Database,
  ip: string,
  outcome: ReviewerOutcome,
  now: number,
): Promise<void> {
  await ensureAudit(db);
  await db.prepare('INSERT INTO reviewer_audit (at_ms, ip, outcome) VALUES (?1, ?2, ?3)').bind(now, ip, outcome).run();
  console.log(JSON.stringify({ event: 'reviewer_signin', outcome, ip, at: new Date(now).toISOString() }));
}

const esc = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** The sign-in form. `redirect` has already been through safeRedirect. */
export function reviewerFormPage(redirect: string, error?: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Reviewer sign-in · FreeGameStore</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f19;color:#e5e7eb}
main{max-width:360px;width:100%;padding:28px;border:1px solid #1f2937;border-radius:12px;background:#111827}
h1{font-size:20px;margin:0 0 8px}p{color:#9ca3af;margin:0 0 16px;line-height:1.5}label{display:block;margin:12px 0 4px;font-size:14px}
input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #374151;background:#0b0f19;color:#e5e7eb;font-size:16px}
button{margin-top:18px;width:100%;padding:10px;border-radius:8px;border:0;background:#22c55e;color:#052e16;font-weight:700;font-size:15px;cursor:pointer}
.err{color:#f87171;margin:12px 0 0}</style></head>
<body><main><h1>Reviewer sign-in</h1>
<p>For directory reviewers using the credentials from the submission. Everyone else signs in with GitHub.</p>
<form method="POST" action="/reviewer/session">
<input type="hidden" name="redirect" value="${esc(redirect)}">
<label for="u">Username</label><input id="u" name="username" autocomplete="username" required>
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
<button type="submit">Sign in</button></form></main></body></html>`;
}
