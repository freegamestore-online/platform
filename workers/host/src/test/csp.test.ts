import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyStrictCsp,
  cspReportResponse,
  EVAL_GAMES,
  INLINE_GAMES,
  parseReports,
  REPORT_ONLY_CSP,
  STRICT_CSP,
} from '../csp';
import { __clearRouteCache, securityHeaders } from '../host';
import worker from '../index';
import { publicGame } from '../seo';

vi.mock('../seo', async (original) => ({
  ...(await original<typeof import('../seo')>()),
  publicGame: vi.fn(),
  isNoindexResponse: vi.fn().mockResolvedValue(false),
}));

afterEach(() => {
  vi.resetAllMocks();
  __clearRouteCache();
});

const directives = (csp: string) => new Map(csp.split(';').map((d) => d.trim()).map((d) => [d.split(' ')[0]!, d]));

const tokens = (d: string | undefined) => (d ?? '').split(' ').slice(1);

describe('report-only candidate (#454)', () => {
  const rep = directives(REPORT_ONLY_CSP);

  it('is on every response, with the report endpoint', () => {
    const h = securityHeaders({ revalidate: false });
    expect(h.get('content-security-policy-report-only')).toBe(REPORT_ONLY_CSP);
    expect(h.get('reporting-endpoints')).toBe('csp="https://api.freegamestore.online/v1/csp-report"');
    expect(rep.get('report-uri')).toBe('report-uri https://api.freegamestore.online/v1/csp-report');
    expect(rep.get('report-to')).toBe('report-to csp');
  });

  it('drops unsafe-eval and the https: wildcards, which the enforced policy keeps', () => {
    expect(tokens(rep.get('script-src'))).not.toContain("'unsafe-eval'");
    expect(tokens(rep.get('script-src'))).not.toContain('https:');
    expect(tokens(rep.get('connect-src'))).not.toContain('https:');
    expect(tokens(rep.get('connect-src'))).not.toContain('wss:');
    expect(rep.get('form-action')).toBe("form-action 'self'");
  });

  it('still lets the analytics loader and ingest through', () => {
    expect(rep.get('script-src')).toContain('https://api.freegamestore.online');
    expect(rep.get('connect-src')).toContain('https://api.freegamestore.online');
  });
});

describe('strict policy (opt-in)', () => {
  const strict = directives(STRICT_CSP);

  it('is same-origin plus the platform API and analytics vendors', () => {
    expect(strict.get('default-src')).toBe("default-src 'self'");
    for (const bad of ["'unsafe-eval'", "'unsafe-inline'", 'https:', 'blob:'])
      expect(tokens(strict.get('script-src'))).not.toContain(bad);
    expect(strict.get('script-src')).toContain("'wasm-unsafe-eval'");
    expect(strict.get('script-src')).toContain('https://api.freegamestore.online');
    expect(tokens(strict.get('connect-src'))).not.toContain('https:');
    expect(tokens(strict.get('connect-src'))).not.toContain('wss:');
    expect(strict.get('frame-src')).toBe("frame-src 'none'");
    expect(strict.get('form-action')).toBe("form-action 'self'");
    expect(strict.get('object-src')).toBe("object-src 'none'");
  });

  it('keeps the same frame-ancestors as the open policy', () => {
    const open = directives(securityHeaders({ revalidate: true }).get('content-security-policy')!);
    expect(strict.get('frame-ancestors')).toBe(open.get('frame-ancestors'));
  });

  it('applyStrictCsp replaces the policy and drops the report-only candidate', () => {
    const h = securityHeaders({ revalidate: true });
    applyStrictCsp(h);
    expect(h.get('content-security-policy')).toBe(STRICT_CSP);
    expect(h.has('content-security-policy-report-only')).toBe(false);
  });
});

describe('registry opt-in', () => {
  const route = { slug: 'tidy', zone: 'freegamestore.online', r2_prefix: 'games/tidy', store: 'games' };
  async function hit(path = '/game.js') {
    const obj = { body: 'game', httpEtag: '"v1"', size: 4, range: { offset: 0, length: 2 } };
    const env = {
      DB: { prepare: () => ({ bind: () => ({ first: async () => route }) }) },
      APPS: { get: async () => obj, head: async () => obj },
    };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    return worker.fetch(new Request(`https://tidy.freegamestore.online${path}`), env as never, ctx);
  }

  it('serves the strict policy only for a literal strictCsp: true', async () => {
    vi.mocked(publicGame).mockResolvedValue({ strictCsp: true } as never);
    expect((await hit()).headers.get('content-security-policy')).toBe(STRICT_CSP);
    for (const value of [undefined, false, 'true', 1]) {
      vi.mocked(publicGame).mockResolvedValue({ strictCsp: value } as never);
      const csp = (await hit()).headers.get('content-security-policy')!;
      const script = directives(csp).get('script-src');
      expect(script, String(value)).not.toContain("'unsafe-eval'");
      expect(script, String(value)).not.toContain("'unsafe-inline'");
    }
  });

  it('does not turn on cross-origin isolation by itself', async () => {
    vi.mocked(publicGame).mockResolvedValue({ strictCsp: true } as never);
    expect((await hit()).headers.has('cross-origin-opener-policy')).toBe(false);
  });
});

describe('violation reports', () => {
  const legacy = {
    'csp-report': {
      'document-uri': 'https://2048.freegamestore.online/?x=secret',
      'effective-directive': 'script-src',
      'blocked-uri': 'https://cdn.example.com/lib.js?token=abc',
      disposition: 'report',
    },
  };

  it('parses the legacy format and keeps only the blocked host', () => {
    expect(parseReports(legacy)).toEqual([
      { game: '2048', directive: 'script-src', blocked: 'https://cdn.example.com', disposition: 'report' },
    ]);
  });

  it('parses the Reporting API format and keyword sources', () => {
    expect(
      parseReports([
        {
          type: 'csp-violation',
          body: { documentURL: 'https://pong.freegamestore.online/', effectiveDirective: 'script-src', blockedURL: 'eval' },
        },
        { type: 'deprecation', body: {} },
      ]),
    ).toEqual([{ game: 'pong', directive: 'script-src', blocked: 'eval', disposition: '' }]);
  });

  it('ignores reports for documents outside the game zone', () => {
    expect(
      parseReports({ 'csp-report': { 'document-uri': 'https://evil.test/', 'effective-directive': 'script-src' } }),
    ).toEqual([]);
  });

  const post = (body: string, origin?: string) =>
    new Request('https://api.freegamestore.online/v1/csp-report', {
      method: 'POST',
      headers: { 'content-type': 'application/csp-report', ...(origin ? { origin } : {}) },
      body,
    });

  it('answers 204, logs one deduplicated line per source, and never throws on junk', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const t = 1_000_000_000;
    expect((await cspReportResponse(post(JSON.stringify(legacy)), t)).status).toBe(204);
    await cspReportResponse(post(JSON.stringify(legacy)), t + 1000);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).not.toContain('secret');
    await cspReportResponse(post(JSON.stringify(legacy)), t + 61_000);
    expect(log).toHaveBeenCalledTimes(2);
    for (const junk of ['', 'not json', '[1,2', JSON.stringify({ a: 1 }), 'x'.repeat(20_000)]) {
      expect((await cspReportResponse(post(junk), t)).status).toBe(204);
    }
    log.mockRestore();
  });

  it('answers the preflight for a game origin only, and refuses other methods', async () => {
    const ok = await cspReportResponse(
      new Request('https://api.freegamestore.online/v1/csp-report', { method: 'OPTIONS', headers: { origin: 'https://pong.freegamestore.online' } }),
    );
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://pong.freegamestore.online');
    const evil = await cspReportResponse(
      new Request('https://api.freegamestore.online/v1/csp-report', { method: 'OPTIONS', headers: { origin: 'https://evil.test' } }),
    );
    expect(evil.headers.has('access-control-allow-origin')).toBe(false);
    expect((await cspReportResponse(new Request('https://api.freegamestore.online/v1/csp-report'))).status).toBe(405);
  });

  it('is routed from the api host', async () => {
    const res = await worker.fetch(post(JSON.stringify(legacy)), {} as never, {} as ExecutionContext);
    expect(res.status).toBe(204);
  });
});

describe('framing (#454, #466)', () => {
  const allowed = (csp: string) => tokens(directives(csp).get('frame-ancestors'));

  it('lets only the store pages and the game itself embed a game, in both policies', () => {
    for (const csp of [securityHeaders({ revalidate: true }).get('content-security-policy')!, STRICT_CSP]) {
      const ancestors = allowed(csp);
      expect(ancestors).toEqual([
        "'self'",
        'https://freegamestore.online',
        'https://console.freegamestore.online',
        'https://freegamestore.pages.dev',
      ]);
      // No wildcard, so a sibling game (https://chess.freegamestore.online) cannot frame another.
      expect(ancestors.some((a) => a.includes('*'))).toBe(false);
      expect(ancestors).not.toContain('https://chess.freegamestore.online');
    }
  });
});

describe('per-game script allowances (#454)', () => {
  const EVAL = ['breakout', 'orb-cascade', 'spaceshooter', 'fireboyandwatergirl', 'lavaman-and-icegirl'];
  async function cspFor(slug: string, game: object = {}) {
    const route = { slug, zone: 'freegamestore.online', r2_prefix: `games/${slug}`, store: 'games' };
    const obj = { body: 'x', httpEtag: '"v1"', size: 1, range: { offset: 0, length: 1 } };
    const env = {
      DB: { prepare: () => ({ bind: () => ({ first: async () => route }) }) },
      APPS: { get: async () => obj, head: async () => obj },
    };
    vi.mocked(publicGame).mockResolvedValue(game as never);
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const res = await worker.fetch(new Request(`https://${slug}.freegamestore.online/game.js`), env as never, ctx);
    return directives(res.headers.get('content-security-policy')!);
  }

  it('a regular game gets no https: wildcard, no unsafe-inline, no unsafe-eval', async () => {
    const csp = await cspFor('tidy');
    for (const name of ['script-src', 'connect-src']) expect(tokens(csp.get(name))).not.toContain('https:');
    expect(tokens(csp.get('script-src'))).not.toContain("'unsafe-inline'");
    expect(tokens(csp.get('script-src'))).not.toContain("'unsafe-eval'");
  });

  it('the five engine games keep unsafe-eval and nothing else extra', async () => {
    expect([...EVAL_GAMES].sort()).toEqual([...EVAL].sort());
    for (const slug of EVAL) {
      const script = tokens((await cspFor(slug)).get('script-src'));
      expect(script, slug).toContain("'unsafe-eval'");
      expect(script, slug).not.toContain("'unsafe-inline'");
      expect(script, slug).not.toContain('https:');
    }
  });

  it('chess and puzzle get unsafe-inline only', async () => {
    expect([...INLINE_GAMES].sort()).toEqual(['chess', 'puzzle']);
    for (const slug of ['chess', 'puzzle']) {
      const script = tokens((await cspFor(slug)).get('script-src'));
      expect(script, slug).toContain("'unsafe-inline'");
      expect(script, slug).not.toContain("'unsafe-eval'");
    }
  });

  it('strictCsp still wins over an allowance and is unchanged', async () => {
    const csp = await cspFor('breakout', { strictCsp: true });
    expect(csp.get('script-src')).toBe(directives(STRICT_CSP).get('script-src'));
  });

  it('frame-ancestors, form-action reporting and object-src are untouched for allowance games', async () => {
    const csp = await cspFor('breakout');
    expect(csp.get('frame-ancestors')).toBe(directives(STRICT_CSP).get('frame-ancestors'));
    expect(csp.get('object-src')).toBe("object-src 'none'");
    expect(csp.get('base-uri')).toBe("base-uri 'self'");
  });
});
