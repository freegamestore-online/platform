import type { Env } from './tools/registration.js';

/**
 * OpenAI apps domain verification (#516): `/.well-known/openai-apps-challenge` answers
 * with the token as plain text. The token is a Worker var, so it is never in the repo;
 * with none set the route does not exist (404), so nothing is served by accident.
 * Returns null for any other path so the caller carries on to the OAuth provider.
 */
export function openaiAppsChallenge(request: Request, env: Pick<Env, 'OPENAI_APPS_CHALLENGE'>): Response | null {
  if (new URL(request.url).pathname !== '/.well-known/openai-apps-challenge') return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const token = env.OPENAI_APPS_CHALLENGE?.trim();
  if (!token) return new Response('Not found', { status: 404 });
  return new Response(request.method === 'HEAD' ? null : token, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
