// Separate isolate: provider close evidence survives cancellation of the client Worker request.
let closes = 0;
let cancels = 0;
let providerStarts = 0;
let wrongKeys = 0;
export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/stats') return Response.json({ closes, cancels, providerStarts, wrongKeys });
    if (path === '/me') {
      const token = request.headers.get('X-FGS-Token');
      if (!['github:100000001', 'github:100000002', 'github:100000003'].includes(token ?? ''))
        return new Response(null, { status: 401 });
      if (
        request.headers.get('X-FGS-Audience') !==
        'https://agent.freegamestore.online,https://mcp.freegamestore.online'
      )
        throw new Error('Wrong authentication audience');
      return Response.json({ id: token, login: 'fixture' });
    }
    if (
      request.url !== 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini' ||
      request.redirect !== 'manual'
    )
      throw new Error('Unexpected provider request');
    if (
      !['Bearer fixture-owner-openai-key', 'Bearer fixture-second-openai-key'].includes(
        request.headers.get('Authorization') ?? '',
      )
    ) {
      wrongKeys++;
      throw new Error('Voice used a key outside the owner vault');
    }
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    ctx.waitUntil(
      new Promise<void>((resolve) => {
        server.addEventListener(
          'close',
          () => {
            closes++;
            try {
              server.close();
            } catch {
              /* Peer closed. */
            }
            resolve();
          },
          { once: true },
        );
        server.addEventListener('error', () => resolve(), { once: true });
      }),
    );
    server.addEventListener('message', (event) => {
      const data = JSON.parse(String(event.data));
      if (data.type === 'session.update') {
        if (data.session.model !== undefined || data.session.tool_choice !== 'none')
          throw new Error('Invalid narration policy');
        server.send(JSON.stringify({ type: 'session.updated' }));
      } else if (data.type === 'response.cancel') cancels++;
      else if (data.type === 'response.create') {
        providerStarts++;
        const text = JSON.parse(data.response.input[0].content[0].text).text_to_read;
        server.send(
          JSON.stringify({ type: 'response.created', response: { id: 'fixture-response' } }),
        );
        if (text === 'pending') return;
        server.send(
          JSON.stringify({
            type: 'response.output_audio.delta',
            response_id: 'fixture-response',
            delta: 'AQIDBA==',
          }),
        );
        server.send(
          JSON.stringify({
            type: 'response.done',
            response: { id: 'fixture-response', status: 'completed' },
          }),
        );
      }
    });
    server.send(JSON.stringify({ type: 'session.created' }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  },
};
