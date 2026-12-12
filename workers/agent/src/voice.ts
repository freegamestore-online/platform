/** First-party narration. Only the authenticated account's own OpenAI vault key is used. */
import type { Env } from './index';
import { resolveUserKey } from './keys';
import { resolveUser } from './sessions';
import { ensureVoiceSchema } from './voice-schema';
import {
  generateVoice, readVoiceInput, recordVoiceCancellation, releaseVoice, reserveVoice,
  VOICE_LIMITS, VoiceError, voiceCancelInput, voiceInput, watchVoiceCancellation,
} from './voice-speech';

/** The account ID is an owner assertion, never an authentication credential.
 * Cookie rotation can race Stop: reject a cancellation from another account
 * rather than writing its marker under the newly installed cookie's owner.
 */
function ownedInput(value: unknown, owner: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new VoiceError('invalid_request', 400, 'Provide a voice request.');
  const input = value as Record<string, unknown>;
  if (input.accountId !== owner)
    throw new VoiceError('account_changed', 409, 'Your account changed. Start voice playback again.');
  const { accountId: _, ...body } = input;
  return body;
}

export async function handleVoiceApi(
  request: Request, env: Env, cors: Record<string, string>, ctx: ExecutionContext,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== '/v1/voice/speech' && path !== '/v1/voice/speech/cancel') return null;
  const headers = { ...cors, 'Cache-Control': 'no-store' };
  const json = (body: unknown, status: number, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json', ...extra } });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  // Defense in depth: the router's global CSRF guard runs first. All voice
  // bodies require JSON even for header-authenticated clients.
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? ''))
    return json({ error: 'invalid_request', message: 'Use a JSON voice request.' }, 415);
  const user = await resolveUser(request, env.AUTH);
  // /me refuses canary sessions and verifies the agent/MCP audience.
  if (!user) return json({ error: 'unauthorized', message: 'Sign in to use API voice.' }, 401);
  if (!env.DB) return json({ error: 'speech_unavailable', message: 'Voice API access is not configured.' }, 503);

  const cancelling = path.endsWith('/cancel');
  const controller = new AbortController();
  const incoming = request.signal;
  const abort = () => controller.abort(new VoiceError('aborted', 499, 'Voice playback was cancelled.'));
  incoming.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new VoiceError(
    cancelling ? 'invalid_request' : 'speech_timeout', cancelling ? 408 : 504,
    cancelling ? 'Voice cancellation timed out.' : 'Voice generation timed out. Try a shorter reply.',
  )), cancelling ? 5000 : VOICE_LIMITS.timeoutMs);
  let completeCleanup!: () => void;
  ctx.waitUntil(new Promise<void>((resolve) => { completeCleanup = resolve; }));
  let id = crypto.randomUUID() as string;
  let reserved = false;
  let cancellation: ReturnType<typeof watchVoiceCancellation> | undefined;
  try {
    if (incoming.aborted) abort();
    const body = ownedInput(await readVoiceInput(request, controller.signal), user.id);
    if (controller.signal.aborted) throw controller.signal.reason;
    await ensureVoiceSchema(env.DB);
    if (cancelling) {
      id = voiceCancelInput(body);
      await recordVoiceCancellation(env.DB, user.id, id);
      return new Response(null, { status: 204, headers });
    }
    const input = voiceInput(body);
    id = input.requestId ?? id;
    if (!env.AI_KEYS_KEK) throw new VoiceError('speech_unavailable', 503, 'Voice API access is not configured.');
    const key = await resolveUserKey(env, user.id, 'openai');
    if (!key) throw new VoiceError('no_key', 409, 'Add an OpenAI API key in your Profile vault to use API voice.');
    if (controller.signal.aborted) throw controller.signal.reason;
    await reserveVoice(env.DB, user.id, id, input.text.length);
    reserved = true;
    if (controller.signal.aborted) throw controller.signal.reason;
    cancellation = watchVoiceCancellation(env.DB, user.id, id, controller.signal, (error) => controller.abort(error));
    await cancellation.ready;
    if (controller.signal.aborted) throw controller.signal.reason;
    const audio = await generateVoice(key, input, controller.signal);
    return new Response(audio, { headers: { ...headers, 'Content-Type': 'audio/wav' } });
  } catch (error) {
    const failure = error instanceof VoiceError ? error : new VoiceError('speech_unavailable', 503, 'Voice generation is unavailable. Try again later.');
    return json({ error: failure.code, message: failure.message }, failure.status,
      failure.retryAfter ? { 'Retry-After': String(failure.retryAfter) } : {});
  } finally {
    clearTimeout(timer);
    incoming.removeEventListener('abort', abort);
    cancellation?.stop();
    await cancellation?.done;
    if (reserved) await releaseVoice(env.DB, user.id, id).catch(() => {});
    completeCleanup();
  }
}
