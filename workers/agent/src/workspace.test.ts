import { describe, expect, it } from "vitest";
import { boundedWorkspace, parsePreviewDiagnostics, previewFiles, workspaceRevision } from "./workspace";

describe("browser workspace source and diagnostics", () => {
  it("preserves real application source without sending credentials or build configuration", () => {
    const files = previewFiles({
      "web/src/App.tsx": "import { Shell } from '@freegamestore/games';",
      "web/package.json": "{}",
      "web/public/icon.svg": "<svg/>",
      "fgs.json": "{}",
      ".env": "SECRET=hidden",
      "web/.env.local": "SECRET=hidden",
      ".npmrc": "token=hidden",
      ".github/workflows/deploy.yml": "deploy",
      "web/key.pem": "private",
      "web/node_modules/package/index.js": "installed",
      "../outside": "bad",
      "web\\.env": "bad",
    });
    expect(Object.keys(files)).toEqual(["fgs.json", "web/package.json", "web/public/icon.svg", "web/src/App.tsx"]);
  });

  it("rejects too many files, large files and real UTF-8 byte overflow", () => {
    expect(boundedWorkspace({ a: "small" })).toBe(true);
    expect(boundedWorkspace(Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`${i}.ts`, ""])))).toBe(false);
    expect(boundedWorkspace({ a: "😀".repeat(140000) })).toBe(false);
    expect(boundedWorkspace({ a: "x".repeat(500000), b: "x".repeat(500000), c: "x".repeat(500000), d: "x".repeat(100000) })).toBe(false);
  });

  it("gives identical snapshots the same revision and detects edits and deletions", async () => {
    const revision = await workspaceRevision({ b: "two", a: "one" });
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    expect(await workspaceRevision({ a: "one", b: "two" })).toBe(revision);
    expect(await workspaceRevision({ a: "one", b: "changed" })).not.toBe(revision);
    expect(await workspaceRevision({ a: "one" })).not.toBe(revision);
  });

  it("bounds client output, deduplicates and redacts common credential strings", () => {
    const revision = "a".repeat(64);
    expect(
      parsePreviewDiagnostics({ revision, errors: ["  Missing export  ", "Missing export", "Bearer private-token sk-abcdefghijklmn"] }),
    ).toEqual({
      revision,
      errors: ["Missing export", "Bearer [redacted] [redacted]"],
    });
    expect(parsePreviewDiagnostics({ revision, errors: [] })).toEqual({ revision, errors: [] });
    for (const value of [
      null,
      {},
      { revision, errors: [3] },
      { revision, errors: ["x".repeat(2001)] },
      { revision, errors: Array(6).fill("x") },
      { revision: "old", errors: [] },
    ]) {
      expect(parsePreviewDiagnostics(value)).toBeNull();
    }
  });
});
