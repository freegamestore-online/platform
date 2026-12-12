import { afterEach, expect, it, vi } from "vitest";

const observed = vi.hoisted(() => ({ rounds: 0, nudges: 0 }));
vi.mock("./providers/anthropic", () => ({
  AnthropicAdapter: class {
    async *run(_system: string, messages: Array<{ content: string }>) {
      observed.rounds++;
      if (messages.some((message) => message.content.includes("Original user request:"))) observed.nudges++;
      yield {
        type: "tool_call",
        data: JSON.stringify({
          id: `search-${observed.rounds}`,
          name: "search_files",
          input: { pattern: `missing-${observed.rounds}`, source: "private-source" },
        }),
      };
    }
  },
}));

import { runAgentTurn } from "./agent";
import { getConfig } from "./config";
import { SEARCH_PROGRESS_ERROR } from "./search-progress";

afterEach(() => {
  vi.useRealTimers();
  observed.rounds = 0;
  observed.nudges = 0;
});
it("uses one targeted recovery then stops eight changing empty searches as unfinished, without raising the work budget", async () => {
  vi.useFakeTimers();
  const output: string[] = [];
  const writer = new WritableStream<Uint8Array>({
    write(chunk) {
      output.push(new TextDecoder().decode(chunk));
    },
  }).getWriter();
  const turnId = crypto.randomUUID();
  const ctx = { appId: null, appName: null, fileCount: 1, fileList: "game.ts", turnId, originalPrompt: "Add a boss level" };
  const pending = runAgentTurn(
    { provider: "anthropic", model: "mock", apiKey: "unused-test-key" },
    [],
    "Add a boss level",
    new Map([["game.ts", "const score = 0"]]),
    writer,
    getConfig("games"),
    ctx,
  );
  await vi.advanceTimersByTimeAsync(10_000);
  const result = await pending;
  expect(observed.rounds).toBe(8);
  expect(observed.nudges).toBeGreaterThan(0);
  expect(result).toMatchObject({ outcome: "interrupted", reason: SEARCH_PROGRESS_ERROR });
  expect(result.newMessages.at(-1)).toMatchObject({ turnId, content: SEARCH_PROGRESS_ERROR });
  expect(result.newMessages.every((message) => message.turnId === turnId)).toBe(true);
  expect(output.join("")).not.toContain("private-source");
  expect(result.newMessages.filter((message) => message.role === "user")).toHaveLength(1);
});
