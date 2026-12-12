import { describe, expect, it } from "vitest";
import { readActivity } from "../../../contracts/coder/v1/activity";
import { boundPromptTask, MAX_TASK_BYTES, type PromptTask } from "../../../contracts/coder/v1/prompt-tasks";
import { publicEvent, publicHistory } from "./activity";
import { getConfig } from "./config";
import { taskEvents, taskText } from "./prompt-tasks";
import { PromptTaskStore } from "./task-store";
import { executeTool } from "./tools";

const makeTask = (): PromptTask => ({
  id: crypto.randomUUID(),
  prompt: "Add a level",
  status: "running",
  startedAt: Date.now(),
  activities: [],
  changedFiles: [],
});
function memory() {
  const rows = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => structuredClone(rows.get(key)),
    put: async (key: string, value: unknown) => {
      rows.set(key, structuredClone(value));
    },
    delete: async (key: string) => rows.delete(key),
  };
  return { rows, store: new PromptTaskStore(storage as never), storage };
}

describe("Coder public activity", () => {
  it("never serializes source, tool output, provider config, URLs or private filenames", () => {
    const source = "PRIVATE_SOURCE function game() {} sk-thisisaprivateprovidercredential";
    const call = { id: "call-1", name: "write_file", input: { path: "web/src/game.ts", content: source, apiKey: "another-secret" } };
    const history = publicHistory([
      { role: "assistant", content: "Updated", toolCalls: [call] },
      { role: "tool_result", content: "", toolResults: [{ id: call.id, content: source }] },
    ]);
    const serialized = JSON.stringify(history);
    expect(serialized).toContain("web/src/game.ts");
    expect(serialized).not.toContain("PRIVATE_SOURCE");
    expect(serialized).not.toContain("another-secret");
    for (const path of [".env", "web/.env.local", "credentials.json", "web/secrets.ts", "id_rsa", "private.key", "../bad", "/etc/passwd"]) {
      expect(readActivity({ id: "call", name: "read_file", input: { path } })?.path).toBeUndefined();
    }
    const url = publicEvent({
      type: "tool_call",
      data: JSON.stringify({ id: "fetch", name: "fetch_url", input: { url: "https://example.com?token=private" } }),
    });
    expect(JSON.stringify(url)).not.toContain("example.com");
    expect(taskText("apiKey=1234 sk-longcredentialexample Bearer abcdefghijklmn")).not.toContain("1234");
    expect(taskText("Provider echoed unusual-provider-value", 4000, "unusual-provider-value")).toBe("Provider echoed [redacted]");
  });

  it("keeps legacy missing verdicts unconfirmed and restores only explicit new outcomes", async () => {
    const calls = ["old", "failed", "new", "interrupted"].map((id) => ({ id, name: "read_file", input: { path: "web/game.ts" } }));
    const messages = publicHistory([
      { role: "assistant", content: "", toolCalls: calls },
      {
        role: "tool_result",
        content: "",
        toolResults: [
          { id: "old", content: "Error: file was missing but its flags were not retained" },
          { id: "failed", content: "Error: not found", isError: true },
          { id: "new", content: "source includes Deploy FAILED: as a literal", isError: false },
          { id: "interrupted", content: "Interrupted: outcome unknown", isError: true },
        ],
      },
    ]);
    expect(messages[1].toolResults?.map((row) => row.phase)).toEqual(["unconfirmed", "failed", "completed", "interrupted"]);
    const result = await executeTool(
      { id: "new", name: "read_file", input: { path: "web/game.ts" } },
      new Map([["web/game.ts", "real source"]]),
      getConfig("games"),
    );
    expect(result.isError).toBe(false);
    expect(JSON.stringify(messages)).not.toContain("source includes");
  });

  it("counts all search matches beyond model output cap and filters private references", async () => {
    const result = await executeTool(
      { id: "search", name: "search_files", input: { pattern: "score" } },
      new Map([
        ["web/game.ts", Array(70).fill("score += 1").join("\n")],
        [".env", "score=private"],
      ]),
      getConfig("games"),
    );
    expect(result.content.split("\n")).toHaveLength(50);
    expect(result.searchResult).toMatchObject({ matchCount: 71, fileCount: 2, referencesLimited: true });
    expect(result.searchResult?.references).toHaveLength(10);
    expect(JSON.stringify(result.searchResult)).not.toContain("private");
    const event = publicEvent({
      type: "tool_result",
      data: JSON.stringify({
        id: "search",
        name: "search_files",
        input: { pattern: "score" },
        searchResult: result.searchResult,
        result: result.content,
      }),
    });
    expect(JSON.stringify(event)).not.toContain("score += 1");
    expect(readActivity(JSON.parse(event!.data))?.searchResult?.matchCount).toBe(71);
  });

  it("replaces stale search labels, references and counts with the latest safe result", () => {
    let task = taskEvents(makeTask(), [
      {
        type: "tool_result",
        data: JSON.stringify({
          id: "search",
          name: "search_files",
          phase: "completed",
          query: "score",
          searchResult: { matchCount: 1, fileCount: 1, references: [{ path: "game.ts", line: 1 }], referencesLimited: false },
        }),
      },
    ]);
    task = taskEvents(task, [
      {
        type: "tool_result",
        data: JSON.stringify({
          id: "search",
          name: "search_files",
          phase: "completed",
          query: "token=secret",
          searchResult: { matchCount: 0, fileCount: 0, references: [], referencesLimited: false },
        }),
      },
    ]);
    expect(task.activities[0]).toMatchObject({ queryRedacted: true, searchResult: { matchCount: 0, references: [] } });
    expect(task.activities[0].query).toBeUndefined();
  });
});

describe("durable task values", () => {
  it("bounds multibyte UTF8 rather than character count", () => {
    const task = makeTask();
    task.prompt = "😀漢".repeat(50_000);
    task.result = "😀漢".repeat(50_000);
    task.activities = Array.from({ length: 100 }, (_, i) => ({
      id: `call-${i}`,
      name: "read_file",
      phase: "completed",
      path: `${"漢".repeat(250)}${i}.ts`,
    }));
    const bounded = boundPromptTask(task);
    expect(new TextEncoder().encode(JSON.stringify(bounded)).byteLength).toBeLessThanOrEqual(MAX_TASK_BYTES);
    expect(bounded.truncated).toBe(true);
  });
  it("retains outcomes across store recreation and ignores fenced late work", async () => {
    const { store, storage } = memory();
    const task = makeTask();
    let current = true;
    await store.put(task);
    const late = store.put({ ...task, result: "obsolete", status: "completed" }, () => current);
    current = false;
    await late;
    await store.put({ ...task, status: "interrupted", reason: "Stalled" });
    const replacement = makeTask();
    await store.put({ ...replacement, status: "completed", result: "New request done" });
    const restarted = new PromptTaskStore(storage as never);
    expect(await restarted.list()).toEqual([
      expect.objectContaining({ id: task.id, status: "interrupted", reason: "Stalled" }),
      expect.objectContaining({ id: replacement.id, status: "completed", result: "New request done" }),
    ]);
    expect(JSON.stringify(await restarted.list())).not.toContain("obsolete");
  });
  it("caps retained task IDs and removes old task/progress values", async () => {
    const { store, rows } = memory();
    for (let i = 0; i < 55; i++) {
      const task = makeTask();
      await store.put(task);
      rows.set(`promptProgress:${task.id}`, { evidence: [] });
    }
    expect(await store.list()).toHaveLength(50);
    expect([...rows.keys()].filter((key) => key.startsWith("promptTask:"))).toHaveLength(50);
    expect([...rows.keys()].filter((key) => key.startsWith("promptProgress:"))).toHaveLength(50);
  });
});
