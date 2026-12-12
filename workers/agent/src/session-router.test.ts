import { describe, expect, it, vi } from "vitest";
import { INTERNAL_WIPE_PATH, routeSessionRequest, type SessionRouteHandlers } from "./session-router";

function setup() {
  const rows = new Map<string, unknown>();
  const handlers: SessionRouteHandlers = {
    chat: vi.fn(async () => new Response("chat")),
    status: vi.fn(async () => new Response("status")),
    files: vi.fn(async () => new Response("files")),
    workspace: vi.fn(async () => new Response("workspace")),
    history: vi.fn(async () => new Response("history")),
    errors: vi.fn(async () => new Response("errors")),
    import: vi.fn(async () => new Response("import")),
    reset: vi.fn(async () => new Response("reset")),
    pushSubscribe: vi.fn(async () => new Response("push")),
    wipe: vi.fn(async () => new Response("wiped")),
  };
  return {
    rows,
    handlers,
    deps: {
      storage: { get: async (key: string) => rows.get(key), put: async (key: string, value: unknown) => void rows.set(key, value) },
      config: { domain: "freegamestore.online" },
      handlers,
      internalToken: "internal-secret",
    },
  };
}

describe("routeSessionRequest — internal wipe (#459)", () => {
  const wipe = (headers: Record<string, string>, method = "POST") => new Request(`https://do${INTERNAL_WIPE_PATH}`, { method, headers });

  it("wipes with the shared secret and no session owner, without claiming the session", async () => {
    const { deps, handlers, rows } = setup();
    const res = await routeSessionRequest(wipe({ "X-Internal-Token": "internal-secret" }), deps);
    expect(res.status).toBe(200);
    expect(handlers.wipe).toHaveBeenCalledOnce();
    expect(rows.has("owner")).toBe(false);
  });

  it("refuses a missing, wrong, or non-POST token presentation", async () => {
    const { deps, handlers } = setup();
    for (const req of [
      wipe({}),
      wipe({ "X-Internal-Token": "wrong" }),
      wipe({ "X-Internal-Token": "internal-secret" }, "GET"),
      // The old account handler's request: no token, a made-up header.
      wipe({ "X-Internal-Call": "true" }),
      // A session owner is not enough: this is not a user route.
      wipe({ "X-Auth-User": "alice" }),
    ]) {
      expect((await routeSessionRequest(req, deps)).status, req.method).toBe(401);
    }
    expect(handlers.wipe).not.toHaveBeenCalled();
  });

  it("is closed when no INTERNAL_TOKEN is configured", async () => {
    const { deps, handlers } = setup();
    const res = await routeSessionRequest(wipe({ "X-Internal-Token": "" }), { ...deps, internalToken: undefined });
    expect(res.status).toBe(401);
    expect(handlers.wipe).not.toHaveBeenCalled();
  });
});

describe("routeSessionRequest", () => {
  it("preserves TOFU authorization before dispatching a route", async () => {
    const { deps, handlers } = setup();
    const request = (user: string) => new Request("https://do/status", { headers: { "X-Auth-User": user } });
    expect((await routeSessionRequest(request("alice"), deps)).status).toBe(200);
    expect(handlers.status).toHaveBeenCalledOnce();
    expect((await routeSessionRequest(request("bob"), deps)).status).toBe(403);
    expect(handlers.status).toHaveBeenCalledOnce();
  });

  it("allows read-only admins without claiming an unowned session", async () => {
    const { deps, rows, handlers } = setup();
    const res = await routeSessionRequest(
      new Request("https://do/history", { headers: { "X-Auth-User": "admin", "X-Auth-Admin": "1" } }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(rows.has("owner")).toBe(false);
    expect(handlers.history).toHaveBeenCalledOnce();
  });

  it("keeps the public method/path contract exact", async () => {
    const { deps, handlers } = setup();
    const res = await routeSessionRequest(new Request("https://do/status", { method: "POST", headers: { "X-Auth-User": "alice" } }), deps);
    expect(res.status).toBe(404);
    expect(handlers.status).not.toHaveBeenCalled();
  });

  it("turns a rejecting handler into a JSON 500 with CORS headers on every route (#85)", async () => {
    const routes: [string, string, keyof SessionRouteHandlers][] = [
      ["GET", "/workspace", "workspace"],
      ["POST", "/workspace", "workspace"],
      ["POST", "/chat", "chat"],
      ["GET", "/status", "status"],
      ["GET", "/files", "files"],
      ["GET", "/history", "history"],
      ["GET", "/errors", "errors"],
      ["POST", "/import", "import"],
      ["POST", "/reset", "reset"],
      ["POST", "/push-subscribe", "pushSubscribe"],
    ];
    for (const [method, path, name] of routes) {
      const { deps, handlers } = setup();
      vi.mocked(handlers[name]).mockRejectedValueOnce(new Error(`template fetch failed (${name})`));
      const res = await routeSessionRequest(
        new Request(`https://do${path}`, {
          method,
          headers: { "X-Auth-User": "alice", Origin: "https://console.freegamestore.online" },
        }),
        deps,
      );
      expect(res.status, `${method} ${path}`).toBe(500);
      expect(res.headers.get("Content-Type")).toBe("application/json");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://console.freegamestore.online");
      expect(((await res.json()) as { error: string }).error).toContain(`template fetch failed (${name})`);
    }
  });
});
