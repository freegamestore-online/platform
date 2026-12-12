// Actions-only fixture. Exercises the production route, encrypted vault, CSRF and D1 watcher.
import { rejectCrossSite } from '../../src/csrf';
import type { Env } from '../../src/index';
import { grantComp } from '../../src/keygrants';
import { saveUserKey } from '../../src/keys';
import { handleVoiceApi } from '../../src/voice';
import { ensureVoiceSchema } from '../../src/voice-schema';

interface FixtureEnv {
  DB: D1Database;
  AUTH: Fetcher;
  VOICE_PROVIDER: Fetcher;
}
const owner = 'github:100000001';
const second = 'github:100000002';
const kek = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
let activeRequests = 0;
export default {
  async fetch(request: Request, bindings: FixtureEnv, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    const env = {
      ...bindings,
      AI_KEYS_KEK: kek,
      COMP_KEY_OPENAI: 'complimentary-key-must-never-be-used',
    } as unknown as Env;
    if (path === '/browser')
      return new Response('<!doctype html><title>FGS voice runtime fixture</title>', {
        headers: { 'Content-Type': 'text/html' },
      });
    if (path === '/seed') {
      await ensureVoiceSchema(bindings.DB);
      await saveUserKey(env, owner, 'openai', 'fixture-owner-openai-key');
      await saveUserKey(env, second, 'openai', 'fixture-second-openai-key');
      await grantComp(env, {
        userId: 'github:100000003',
        provider: 'openai',
        model: 'gpt-realtime-2.1-mini',
        grantedBy: 'fixture',
      });
      return Response.json({ ok: true });
    }
    if (path === '/stats') {
      const provider = await (await bindings.VOICE_PROVIDER.fetch('https://fixture/stats')).json<
        Record<string, number>
      >();
      const row = await bindings.DB.prepare(
        'SELECT active_id, calls FROM voice_usage WHERE user_id = ?',
      )
        .bind(owner)
        .first<{ active_id: string | null; calls: number }>();
      const markers = await bindings.DB.prepare(
        'SELECT user_id, request_id FROM voice_cancellations ORDER BY user_id, request_id',
      ).all();
      return Response.json({
        ...provider,
        activeRequests,
        active: row?.active_id ? 1 : 0,
        calls: row?.calls ?? 0,
        markers: markers.results,
      });
    }
    // Production creates a fresh fixed provider Request with the vault key. Only
    // that request is redirected to an independent local Worker, never the web.
    globalThis.fetch = async (input, init) => {
      const upstream = new Request(input, init);
      if (
        upstream.url !== 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini' ||
        upstream.redirect !== 'manual'
      )
        throw new Error('Unexpected fixture destination');
      return bindings.VOICE_PROVIDER.fetch(upstream);
    };
    const rejected = rejectCrossSite(
      request,
      'freegamestore.online',
      {},
      new URL(request.url).origin,
    );
    if (rejected) return rejected;
    activeRequests++;
    try {
      return (await handleVoiceApi(request, env, {}, ctx)) ?? new Response(null, { status: 404 });
    } finally {
      activeRequests--;
    }
  },
};
