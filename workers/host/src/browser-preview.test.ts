import { describe, expect, it, vi } from "vitest";
import { isBrowserPreviewHost, serveBrowserPreview } from "./browser-preview";

const origin = `https://preview-${"a".repeat(32)}.freegamestore.online`;

describe("isolated browser preview", () => {
  it("cannot overlap a valid game ID or another store/domain", () => {
    expect(isBrowserPreviewHost(new URL(origin).hostname)).toBe(true);
    for (const host of [
      "preview-short.freegamestore.online",
      `preview-${"a".repeat(32)}.freeappstore.online`,
      `${new URL(origin).hostname}.evil.test`,
      "console.freegamestore.online",
    ])
      expect(isBrowserPreviewHost(host)).toBe(false);
  });
  it("fetches only a fixed public Pages asset without incoming credentials or query", async () => {
    const fetchAsset = vi.fn(
      async () => new Response("runtime", { headers: { "Content-Type": "application/javascript", "Set-Cookie": "bad=1" } }),
    );
    const response = await serveBrowserPreview(
      new Request(`${origin}/preview/runtime.js?token=private`, { headers: { Cookie: "secret=1", Authorization: "Bearer private" } }),
      fetchAsset as typeof fetch,
    );
    expect(fetchAsset).toHaveBeenCalledWith("https://freegamestore-publisher.pages.dev/preview/runtime.js", {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "text/javascript" },
    });
    expect(await response.text()).toBe("runtime");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("content-security-policy")).toContain("frame-src 'none'");
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://console.freegamestore.online https://publish.freegamestore.online",
    );
    const connect = response.headers
      .get("content-security-policy")!
      .split(";")
      .find((part) => part.trim().startsWith("connect-src"))!;
    expect(connect).toBe(" connect-src 'self' blob: https://esm.sh https://cdn.jsdelivr.net");
    expect(connect).not.toMatch(/https:\s|wss:/);
    expect(response.headers.get("permissions-policy")).toContain("microphone=()");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("requests canonical Pages HTML directly for root and explicit HTML paths", async () => {
    const fetchAsset = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const path = new URL(typeof input === "string" || input instanceof URL ? input : input.url).pathname;
      if (path === "/preview/index.html") return new Response(null, { status: 308, headers: { Location: "/preview/" } });
      return new Response("<!doctype html><title>Preview</title>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
    });
    for (const method of ["GET", "HEAD"]) {
      for (const path of ["/", "/preview/index.html"]) {
        const response = await serveBrowserPreview(
          new Request(`${origin}${path}?ignored=secret`, { method, headers: { Cookie: "private=1" } }),
          fetchAsset as typeof fetch,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(fetchAsset).toHaveBeenLastCalledWith("https://freegamestore-publisher.pages.dev/preview/", {
          method,
          redirect: "manual",
          headers: { Accept: "text/html" },
        });
        expect(await response.text()).toBe(method === "HEAD" ? "" : "<!doctype html><title>Preview</title>");
      }
    }
    expect(fetchAsset).toHaveBeenCalledTimes(4);
  });
  it("does not follow unexpected redirects even from the fixed canonical HTML URL", async () => {
    const fetchAsset = vi.fn(async () => new Response(null, { status: 308, headers: { Location: "/auth/handoff" } }));
    expect((await serveBrowserPreview(new Request(origin), fetchAsset as typeof fetch)).status).toBe(503);
    expect(fetchAsset).toHaveBeenCalledExactlyOnceWith("https://freegamestore-publisher.pages.dev/preview/", {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "text/html" },
    });
  });
  it("refuses arbitrary paths and writes without contacting Pages", async () => {
    const fetchAsset = vi.fn();
    for (const path of ["/auth/handoff", "/assets/secret.js", "/service-worker.js", "/preview/missing.js"])
      expect((await serveBrowserPreview(new Request(origin + path), fetchAsset)).status).toBe(404);
    expect((await serveBrowserPreview(new Request(origin, { method: "POST" }), fetchAsset)).status).toBe(405);
    expect(fetchAsset).not.toHaveBeenCalled();
  });
  it("rejects redirects, missing assets and SPA HTML masquerading as JavaScript", async () => {
    for (const result of [
      new Response(null, { status: 302, headers: { location: "https://evil.test/" } }),
      new Response("missing", { status: 404 }),
      new Response("<html/>", { headers: { "content-type": "text/html" } }),
    ]) {
      expect(
        (await serveBrowserPreview(new Request(`${origin}/preview/runtime.js`), vi.fn(async () => result) as typeof fetch)).status,
      ).toBe(503);
    }
  });
});
