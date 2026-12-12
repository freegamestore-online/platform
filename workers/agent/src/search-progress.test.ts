import { describe, expect, it } from "vitest";
import type { Message } from "./providers/types";
import { SEARCH_PROGRESS_ERROR, type SearchProgress, searchProgress, searchProgressPrompt } from "./search-progress";

function result(id: string, name: string, content: string, path = "web/src/App.tsx"): Message[] {
  return [
    { role: "assistant", content: "", toolCalls: [{ id, name, input: name === "search_files" ? { pattern: id } : { path } }] },
    { role: "tool_result", content: "", toolResults: [{ id, content }] },
  ];
}

describe("search/read evidence progress (#550)", () => {
  it("nudges after four empty searches even when query wording changes, then stops after four more", async () => {
    let progress: SearchProgress | undefined;
    for (let i = 0; i < 8; i++) {
      const step = await searchProgress(progress, result(String(i), "search_files", `No matches for "query ${i}"`), false);
      progress = structuredClone(step.progress);
      expect(step.action).toBe(i === 3 ? "nudge" : i === 7 ? "stop" : undefined);
    }
    expect(progress?.evidence).toEqual([]);
  });

  it("recognizes repeated result sets despite changing order, and repeated reads do not hide them", async () => {
    let progress: SearchProgress | undefined;
    const read = result("read", "read_file", "same file contents");
    progress = (await searchProgress(progress, read, false)).progress;
    const lines = ["web/src/App.tsx:1: title", "web/src/main.tsx:2: title"];
    progress = (await searchProgress(progress, result("first", "search_files", lines.join("\n")), false)).progress;
    for (let i = 0; i < 4; i++) {
      const step = await searchProgress(progress, result(String(i), "search_files", [...lines].reverse().join("\n")), false);
      progress = step.progress;
      expect(step.action).toBe(i === 3 ? "nudge" : undefined);
    }
    expect(JSON.stringify(progress)).not.toContain("same file contents");
    expect(JSON.stringify(progress)).not.toContain("web/src/App.tsx");
  });

  it("allows genuinely novel matches and file reads instead of imposing a search-count limit", async () => {
    let progress: SearchProgress | undefined;
    for (let i = 0; i < 20; i++) {
      const step = await searchProgress(progress, result(String(i), "search_files", `web/src/App.tsx:${i}: match ${i}`), false);
      progress = step.progress;
      expect(step.action).toBeUndefined();
    }
    expect(progress?.evidence.length).toBeLessThanOrEqual(16);
    for (let i = 0; i < 3; i++)
      progress = (await searchProgress(progress, result(String(i), "search_files", "No matches for empty"), false)).progress;
    progress = (await searchProgress(progress, result("new-read", "read_file", "new evidence"), false)).progress;
    expect(progress.unchanged).toBe(0);
  });

  it("resets after actual source changes, including a write and empty searches in one batch", async () => {
    const progress: SearchProgress = { unchanged: 3, nudged: true, evidence: [] };
    const step = await searchProgress(progress, result("s", "search_files", "No matches for empty"), true);
    expect(step.action).toBeUndefined();
    expect(step.progress).toMatchObject({ unchanged: 0, nudged: true });
    expect(progress.unchanged).toBe(3);
  });

  it("does not create progress from failed searches or failed reads", async () => {
    let progress: SearchProgress | undefined;
    for (let i = 0; i < 4; i++) {
      const search = result(`s${i}`, "search_files", "Error: pattern is required");
      search[1].toolResults![0].isError = true;
      const read = result(`r${i}`, "read_file", `Error: not found ${i}`);
      const step = await searchProgress(progress, search, false);
      expect((await searchProgress(undefined, read, false)).progress.evidence).toEqual([]);
      progress = step.progress;
      expect(step.action).toBe(i === 3 ? "nudge" : undefined);
    }
  });

  it("counts repeated reads without persisting their source and preserves the guard through JSON restart", async () => {
    let progress: SearchProgress | undefined;
    for (let i = 0; i < 9; i++) {
      const step = await searchProgress(progress, result(String(i), "read_file", "private source"), false);
      progress = JSON.parse(JSON.stringify(step.progress));
      expect(step.action).toBe(i === 4 ? "nudge" : i === 8 ? "stop" : undefined);
    }
    expect(JSON.stringify(progress)).not.toContain("private source");
  });

  it("shares the existing recovery budget and classifies the specific unfinished cause", async () => {
    const step = await searchProgress(
      { unchanged: 3, nudged: false, evidence: [] },
      result("s", "search_files", "No matches for empty"),
      false,
      true,
    );
    expect(step.action).toBe("stop");
    expect(searchProgressPrompt("wrap install text")).toContain('Original user request: "wrap install text"');
    expect(searchProgressPrompt("wrap install text")).toContain("not installed packages or SDK source");
    expect(SEARCH_PROGRESS_ERROR).toContain("unfinished");
  });
});
