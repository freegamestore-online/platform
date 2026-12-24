import { afterEach, describe, expect, it, vi } from "vitest";
import { pushCommit } from "./deploy";
import { getConfig } from "./config";

// GitHub answers 403 with a plain-text body when User-Agent is missing, which
// broke every push_update. The commit path must send one on every request.
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("pushCommit", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends a User-Agent on every GitHub request", async () => {
    const seen: Array<{ url: string; ua: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        seen.push({ url, ua: new Headers(init?.headers).get("user-agent") });
        if (url.includes("/git/ref/heads/main")) return json({ object: { sha: "p1" } });
        if (url.includes("/git/commits/p1")) return json({ tree: { sha: "t0" } });
        if (url.endsWith("/git/blobs")) return json({ sha: "b1" });
        if (url.endsWith("/git/trees")) return json({ sha: "t1" });
        if (url.endsWith("/git/commits")) return json({ sha: "c1" });
        if (url.includes("/git/refs/heads/main")) return json({ ref: "refs/heads/main" });
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const env = { GITHUB_TOKEN: "tok", CF_API_TOKEN: "x", CF_ACCOUNT_ID: "y" };
    const result = await pushCommit("snake", new Map([["a.txt", "hi"]]), "m", env, getConfig("games"));

    expect(result.sha).toBe("c1");
    expect(seen.length).toBeGreaterThanOrEqual(5);
    for (const r of seen) expect(r.ua, `no User-Agent on ${r.url}`).toBeTruthy();
  });
});
