import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ run: vi.fn(), key: vi.fn() }));
vi.mock("./agent", () => ({ runAgentTurn: mocks.run }));
vi.mock("./keys", () => ({ resolveUserKey: mocks.key, keyStatus: vi.fn(async () => []) }));

import type { PromptTask } from "../../../contracts/coder/v1/prompt-tasks";
import type { Message } from "./providers/types";
import { AgentSession } from "./session";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const makeTask = (): PromptTask => ({
  id: crypto.randomUUID(),
  prompt: "Update game",
  status: "running",
  startedAt: Date.now(),
  activities: [],
  changedFiles: [],
});
const result = (text: string) => ({
  newMessages: [{ role: "assistant", content: text }] as Message[],
  infraRequests: [],
  tokenUsage: { input: 0, output: 0 },
  outcome: "completed",
});
function setup() {
  const session = {
    messages: [],
    files: { "web/game.ts": "original" },
    tokenUsage: { input: 0, output: 0 },
    deployStatus: null,
    deployLog: [],
    appId: null,
    appName: null,
    errors: [],
  };
  const rows = new Map<string, unknown>([
    ["session", structuredClone(session)],
    ["owner", "creator"],
  ]);
  const storage = {
    get: async (key: string) => structuredClone(rows.get(key)),
    put: async (key: string, value: unknown) => {
      rows.set(key, structuredClone(value));
    },
    delete: async (key: string) => rows.delete(key),
    setAlarm: vi.fn(async () => {}),
    deleteAlarm: vi.fn(async () => {}),
    deleteAll: async () => rows.clear(),
  };
  const waits: Promise<unknown>[] = [];
  const state = { storage, waitUntil: (promise: Promise<unknown>) => waits.push(promise) };
  const agent = new AgentSession(state as never, { STORE: "games" } as never) as any;
  agent.session = session;
  const writer = () => new WritableStream<Uint8Array>({ write() {} }).getWriter();
  const start = (task: PromptTask, files = new Map(Object.entries(session.files))) =>
    agent.executeTurn({
      turnId: task.id,
      aiConfig: { provider: "anthropic", model: "test", apiKey: "in-memory-test" },
      initialMessage: null,
      history: [],
      session,
      files,
      userId: "",
      sessionId: "",
      writer: writer(),
    });
  const history = async () => (await agent.fetch(new Request("https://session/history", { headers: { "X-Auth-User": "creator" } }))).json();
  return { rows, storage, agent, session, start, history, waits };
}
afterEach(() => {
  vi.clearAllMocks();
});

describe("durable prompt lifecycle and fences (#550)", () => {
  it("stalled A cannot change B's messages, files, pending key, activity, task or lock when it completes late", async () => {
    const { agent, session, rows, start, history } = setup();
    const taskA = makeTask();
    const taskB = makeTask();
    const blockedA = deferred<ReturnType<typeof result>>();
    const blockedB = deferred<ReturnType<typeof result>>();
    let checkpointA!: (messages: Message[]) => void;
    let eventA!: (event: { type: string; data: string }) => void;
    let oldFiles!: Map<string, string>;
    mocks.run
      .mockImplementationOnce((_config, _history, _message, files, _writer, _store, _ctx, checkpoint, _activity, onEvent) => {
        checkpointA = checkpoint;
        eventA = onEvent;
        oldFiles = files;
        return blockedA.promise;
      })
      .mockImplementationOnce(() => blockedB.promise);
    await agent.tasks.put(taskA);
    agent.chatInProgress = true;
    const turnA = start(taskA);
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(1));
    agent.lastTurnEventAt = Date.now() - 300_001;
    expect(await agent.breakStaleLock()).toBe(true);
    await agent.tasks.put(taskB);
    agent.chatInProgress = true;
    rows.set("pendingTurn", { turnId: taskB.id });
    const turnB = start(taskB);
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
    oldFiles.set("web/game.ts", "obsolete A source");
    checkpointA([{ role: "assistant", content: "obsolete A reply" }]);
    eventA({
      type: "tool_result",
      data: JSON.stringify({ id: "late", name: "write_file", phase: "completed", input: { path: "old.ts" } }),
    });
    blockedA.resolve(result("obsolete A reply"));
    await turnA;
    expect(agent.chatInProgress).toBe(true);
    expect(rows.get("pendingTurn")).toEqual({ turnId: taskB.id });
    expect(session.files["web/game.ts"]).toBe("original");
    expect(JSON.stringify(session.messages)).not.toContain("obsolete");
    blockedB.resolve(result("B finished"));
    await turnB;
    const restored = await history();
    expect(restored.tasks).toEqual([
      expect.objectContaining({ id: taskA.id, status: "interrupted" }),
      expect.objectContaining({ id: taskB.id, status: "completed", result: "B finished" }),
    ]);
    expect(JSON.stringify(restored)).not.toContain("obsolete");
    expect(restored.running).toBe(false);
  });

  it("resumes the same server task ID on restart and never persists the re-resolved key", async () => {
    const { agent, rows, history } = setup();
    const task = makeTask();
    await agent.tasks.put(task);
    rows.set("pendingTurn", {
      turnId: task.id,
      aiConfig: { provider: "anthropic", model: "test" },
      userId: "creator",
      login: null,
      sessionId: "",
      startedAt: Date.now(),
      attempts: 0,
    });
    mocks.key.mockResolvedValue("vault-test-value");
    mocks.run.mockResolvedValue(result("Recovered result"));
    await agent.alarm();
    expect(mocks.run.mock.calls[0][0].apiKey).toBe("vault-test-value");
    expect(mocks.run.mock.calls[0][6].turnId).toBe(task.id);
    const restored = await history();
    expect(restored.tasks).toHaveLength(1);
    expect(restored.tasks[0]).toMatchObject({ id: task.id, status: "completed", result: "Recovered result" });
    expect(JSON.stringify([...rows])).not.toContain("vault-test-value");
    expect(rows.has("pendingTurn")).toBe(false);
  });

  it("exhausted resumes and missing keys finish honestly, while legacy pending work remains unknown", async () => {
    for (const attempts of [4, 0]) {
      const { agent, rows, history } = setup();
      const task = makeTask();
      await agent.tasks.put(task);
      rows.set("pendingTurn", {
        turnId: task.id,
        aiConfig: { provider: "anthropic", model: "test" },
        userId: "creator",
        sessionId: "",
        startedAt: Date.now(),
        attempts,
      });
      mocks.key.mockResolvedValue(null);
      agent.resolveTurnConfig = vi.fn(async () => null);
      await agent.alarm();
      expect((await history()).tasks[0].status).toBe("interrupted");
      expect(rows.has("pendingTurn")).toBe(false);
    }
    const { rows, history } = setup();
    rows.set("pendingTurn", { aiConfig: { provider: "github", model: "legacy" }, startedAt: Date.now(), attempts: 0 });
    expect(await history()).toMatchObject({ tasks: [], running: true });
  });

  it("repairs orphan running outcomes without claiming legacy prompts completed", async () => {
    const { agent, history } = setup();
    const task = makeTask();
    await agent.tasks.put(task);
    const restored = await history();
    expect(restored.tasks[0]).toMatchObject({ status: "interrupted" });
    expect(restored.tasks[0].reason).toContain("unknown");
    expect(restored.running).toBe(false);
  });

  it("accepts a fresh server ID and ignores client-forged completion records", async () => {
    const { agent, rows, waits, history } = setup();
    mocks.key.mockResolvedValue("vault-test-value");
    mocks.run.mockResolvedValue(result("Done"));
    const forged = makeTask();
    const response = await agent.fetch(
      new Request("https://session/chat", {
        method: "POST",
        headers: { "X-Auth-User": "creator", "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Change level",
          aiConfig: { provider: "anthropic", model: "test" },
          turnId: forged.id,
          tasks: [{ ...forged, status: "completed" }],
        }),
      }),
    );
    expect(response.status).toBe(200);
    const stream = response.text();
    await Promise.all(waits);
    await stream;
    const restored = await history();
    expect(restored.tasks).toHaveLength(1);
    expect(restored.tasks[0].id).not.toBe(forged.id);
    expect(restored.tasks[0].status).toBe("completed");
    expect(JSON.stringify([...rows])).not.toContain("vault-test-value");
  });
});
