import { describe, expect, it, vi } from "vitest";
import { AgentSession } from "./session";
import { workspaceRevision } from "./workspace";

function setup(started = true) {
  const session = {
    files: { "web/src/App.tsx": "export default function App() {}", ".env": "hidden", "web/key.pem": "private" },
    messages: [],
    tokenUsage: { input: 0, output: 0 },
    deployStatus: null,
    deployLog: [],
    appId: "test-game",
    appName: "Test game",
    errors: [],
  };
  const rows = new Map<string, unknown>([["owner", "creator"], ...(started ? [["session", session] as [string, unknown]] : [])]);
  const storage = {
    get: vi.fn(async (key: string) => rows.get(key)),
    put: vi.fn(async (key: string, value: unknown) => {
      rows.set(key, value);
    }),
    delete: vi.fn(async (key: string) => rows.delete(key)),
    deleteAlarm: vi.fn(async () => {}),
  };
  const agent = new AgentSession({ storage } as never, { STORE: "games" } as never);
  const request = (method = "GET", body?: unknown, owner = "creator") =>
    agent.fetch(
      new Request("https://do/workspace", {
        method,
        headers: { "X-Auth-User": owner, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { agent, rows, session, storage, request };
}

describe("owned browser workspace (#553)", () => {
  it("returns a bounded private source snapshot and no-store revision without deploying", async () => {
    const { request, rows } = setup();
    const response = await request();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      files: { "web/src/App.tsx": "export default function App() {}" },
      revision: await workspaceRevision({ "web/src/App.tsx": "export default function App() {}" }),
      active: false,
      appId: "test-game",
      appName: "Test game",
    });
    rows.set("pendingTurn", { startedAt: Date.now() });
    expect((await (await request()).json()).active).toBe(true);
  });
  it("keeps source and diagnostic writes owner-only, including forged admin read-through", async () => {
    const { request, agent } = setup();
    expect((await request("GET", undefined, "other")).status).toBe(403);
    expect((await request("POST", { revision: "a".repeat(64), errors: [] }, "other")).status).toBe(403);
    expect(
      (await agent.fetch(new Request("https://do/workspace", { headers: { "X-Auth-User": "other", "X-Auth-Admin": "1" } }))).status,
    ).toBe(403);
  });
  it("does not seed or persist an unused session on read or diagnostic POST", async () => {
    const { request, rows, storage } = setup(false);
    const snapshot = await (await request()).json();
    expect(snapshot.files).toEqual({});
    expect(rows.has("session")).toBe(false);
    expect((await request("POST", { revision: snapshot.revision, errors: [] })).status).toBe(409);
    expect(storage.put).not.toHaveBeenCalled();
  });
  it("accepts only current bounded untrusted errors; old revisions and source patches cannot mutate files", async () => {
    const { request, session } = setup();
    const snapshot = await (await request()).json();
    expect((await request("POST", { revision: snapshot.revision, errors: ["Bearer private-key", "Missing export"] })).status).toBe(200);
    expect((session as any).previewDiagnostics).toEqual({ revision: snapshot.revision, errors: ["Bearer [redacted]", "Missing export"] });
    expect((await request("POST", { revision: "a".repeat(64), errors: [] })).status).toBe(409);
    expect((await request("POST", { revision: snapshot.revision, files: { "web/src/App.tsx": "malicious patch" } })).status).toBe(400);
    expect((await request("POST", { revision: snapshot.revision, errors: ["x".repeat(50_000)] })).status).toBe(400);
    expect(session.files["web/src/App.tsx"]).toBe("export default function App() {}");
  });
  it("claims stale recovery synchronously and holds it throughout durable cleanup", async () => {
    const { agent, storage } = setup();
    const privateAgent = agent as any;
    privateAgent.chatInProgress = true;
    privateAgent.lastTurnEventAt = Date.now() - 300_001;
    let release!: () => void;
    storage.delete.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = () => resolve(true);
        }),
    );
    const first = privateAgent.breakStaleLock();
    expect(privateAgent.chatInProgress).toBe(true);
    expect(await privateAgent.breakStaleLock()).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(privateAgent.chatInProgress).toBe(false);
  });
});
