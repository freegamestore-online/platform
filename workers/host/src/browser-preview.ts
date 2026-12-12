/** FGS-owned public preview runtime. Project source arrives only over a parent MessagePort. */
export function isBrowserPreviewHost(host: string): boolean {
  // Longer than the maximum 31-character game ID, so a game cannot reserve it.
  return /^preview-[a-f0-9]{32}\.freegamestore\.online$/.test(host.toLowerCase());
}

export const PREVIEW_CSP = [
  "default-src 'self'",
  "script-src 'self' blob: 'wasm-unsafe-eval' https://esm.sh https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https:",
  "font-src 'self' data: https:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  "connect-src 'self' blob: https://esm.sh https://cdn.jsdelivr.net",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "frame-ancestors https://console.freegamestore.online https://publish.freegamestore.online",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");

const ASSETS = new Map([
  ["/preview/index.html", "text/html"],
  ["/preview/runtime.js", "text/javascript"],
  ["/preview/files.js", "text/javascript"],
]);

/** Fixed Pages assets only. Never forward cookies, auth, query strings or a client-selected URL. */
export async function serveBrowserPreview(request: Request, fetchAsset: typeof fetch = fetch): Promise<Response> {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Security-Policy": PREVIEW_CSP,
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=()",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  });
  if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("Allow", "GET, HEAD");
    return new Response("Method not allowed", { status: 405, headers });
  }
  const path = new URL(request.url).pathname;
  const asset = path === "/" ? "/preview/index.html" : path;
  const expected = ASSETS.get(asset);
  if (!expected) return new Response("Preview asset not found", { status: 404, headers });
  try {
    // Pages canonicalizes index.html to its directory URL. Request that fixed
    // public HTML URL directly while continuing to reject every redirect.
    const upstreamAsset = asset === "/preview/index.html" ? "/preview/" : asset;
    const upstream = await fetchAsset(`https://freegamestore-publisher.pages.dev${upstreamAsset}`, {
      method: request.method,
      redirect: "manual",
      headers: { Accept: expected },
    });
    const type = (upstream.headers.get("content-type") ?? "").split(";")[0].trim();
    // Pages' SPA fallback must never turn a missing runtime script into Console HTML.
    const validType = expected === "text/html" ? type === expected : /^(?:text|application)\/javascript$/.test(type);
    if (upstream.status !== 200 || !validType) {
      await upstream.body?.cancel();
      return new Response("Preview is not available yet", { status: 503, headers });
    }
    headers.set("Content-Type", `${expected}; charset=utf-8`);
    return new Response(request.method === "HEAD" ? null : upstream.body, { headers });
  } catch {
    return new Response("Preview is not available yet", { status: 503, headers });
  }
}
