import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { marked } from "marked";
import { CellRunner } from "../src/execution/cell-runner.ts";
import { parseStructuredGrepOutput } from "../src/execution/fff-parser.ts";
import { formatTable, formatUnifiedDiff } from "../src/execution/formatters.ts";
import { fileMatchesSearchFilters } from "../src/execution/search-scope.ts";
import { validateImageStructure } from "../src/files/image-validate.ts";
import { VmClient } from "../src/runtime/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { UndoStore } from "../src/files/index.ts";
import { AssistantBatchLatch } from "../src/execution/index.ts";
import { PageStore } from "../src/continuity/page-store.ts";

// Minimal 1x1 transparent PNG (valid IHDR + IDAT + IEND)
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function makeRunner(opts: {
  cwd: string;
  backend: "fff" | "bare";
  executeTool: (name: string, args: unknown) => Promise<{ isError: boolean; text: string; details?: Record<string, unknown> }>;
}) {
  const vm = new VmClient();
  const jobManager = new JobManager({ runDir: join(opts.cwd, ".run"), receiptDir: join(opts.cwd, ".receipt") });
  const pageStore = new PageStore(join(opts.cwd, ".pages"));
  const undoStore = new UndoStore({ storageMode: "memory" });
  const batchLatch = new AssistantBatchLatch();
  const findSchema = opts.backend === "fff"
    ? {
        description: "FFF find",
        parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, exclude: { type: "string" }, cursor: { type: "string" }, limit: { type: "number" } } },
      }
    : {
        description: "Pi builtin find",
        isBuiltinFind: true,
        parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, limit: { type: "number" } } },
      };
  const grepSchema = opts.backend === "fff"
    ? {
        description: "FFF grep",
        parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, exclude: { type: "string" }, regex: { type: "boolean" }, caseSensitive: { type: "boolean" }, context: { type: "number" }, cursor: { type: "string" }, limit: { type: "number" } } },
      }
    : {
        description: "Pi builtin grep",
        parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, glob: { type: "string" }, literal: { type: "boolean" }, ignoreCase: { type: "boolean" }, context: { type: "number" }, limit: { type: "number" } } },
      };
  const runner = new CellRunner({
    sessionId: "cm5a-session",
    cwd: opts.cwd,
    sessionKvStore: new Map(),
    appendKeepEntry: () => {},
    branchId: "cm5a",
    vm,
    jobManager,
    pageStore,
    undoStore,
    batchLatch,
    getCatalogSnapshot: () => ({
      callable: [
        { name: "find", description: "find" },
        { name: "grep", description: "grep" },
        { name: "read", description: "read" },
      ],
      deferred: [],
      hidden: [],
    }),
    getActiveKeepHelpers: () => new Map(),
    nestedTools: {
      isOwnFileOverrideActive: () => false,
      getToolSchema: (name) => (name === "find" ? findSchema : name === "grep" ? grepSchema : undefined),
      getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
      executeTool: opts.executeTool,
    },
    onTerminalControl: async () => ({ text: "ok" }),
  });
  return { runner, cleanup: async () => { await vm.dispose(); } };
}

describe("Batch CM-5A regressions", () => {
  test("CM-010: bare builtin find keeps separate pattern and path", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cm5a-bare-"));
    try {
      mkdirSync(join(tmp, "src"), { recursive: true });
      writeFileSync(join(tmp, "src", "app.tsx"), "export {};\n");
      const seen: Array<{ name: string; args: unknown }> = [];
      const { runner, cleanup } = makeRunner({
        cwd: tmp,
        backend: "bare",
        executeTool: async (name, args) => {
          seen.push({ name, args });
          return { isError: false, text: "app.tsx" };
        },
      });
      try {
        const res = await runner.run({
          toolCallId: "tc-1",
          assistantEntryId: "a-1",
          source: `
            const a = await find.paths("*.tsx", "src");
            const b = await ffind.paths("*.tsx", "src");
            const c = await find({ glob: "*.tsx", path: "src", structured: true });
            return { a, b, c };
          `,
        });
        expect(res.ok).toBe(true);
        expect(res.cellExec?.value).toEqual({
          a: ["app.tsx"],
          b: ["app.tsx"],
          c: { paths: ["app.tsx"], truncated: false },
        });
        expect(seen).toEqual([
          { name: "find", args: { pattern: "*.tsx", path: "src" } },
          { name: "find", args: { pattern: "*.tsx", path: "src" } },
          { name: "find", args: { pattern: "*.tsx", path: "src" } },
        ]);
      } finally {
        await cleanup();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("CM-041: FFF find.paths matches structured.paths, keeps literal annotated names, and rejects collisions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cm5a-fff-"));
    try {
      writeFileSync(join(tmp, "changes-only.ts"), "export const x = 1;\n");
      const literalAnnotated = "draft-report  [modified in git]";
      writeFileSync(join(tmp, literalAnnotated), "literal\n");

      let replyText = "";
      const { runner, cleanup } = makeRunner({
        cwd: tmp,
        backend: "fff",
        executeTool: async () => ({ isError: false, text: replyText }),
      });
      try {
        replyText = "changes-only.ts  [untracked in git]\ndraft-report  [modified in git]";
        const res = await runner.run({
          toolCallId: "tc-2",
          assistantEntryId: "a-2",
          source: `
            const p = await find.paths("x");
            const s = await find({ pattern: "x", structured: true });
            return { p, sPaths: s.paths };
          `,
        });
        expect(res.ok).toBe(true);
        expect(res.cellExec?.value).toEqual({
          p: ["changes-only.ts", literalAnnotated],
          sPaths: ["changes-only.ts", literalAnnotated],
        });

        // Create colliding unannotated file -> must refuse to guess
        writeFileSync(join(tmp, "draft-report"), "short\n");
        replyText = literalAnnotated;
        const coll = await runner.run({
          toolCallId: "tc-3",
          assistantEntryId: "a-3",
          source: `await find.paths("draft");`,
        });
        expect(coll.ok).toBe(false);
        expect(coll.text).toContain("Cannot unambiguously resolve FFF");
      } finally {
        await cleanup();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("CM-040 & CM-045: FFF sub-glob relative to path retains hits; bare directory excludes work; ignoreCase keeps backend mode", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cm5a-grep-"));
    try {
      mkdirSync(join(tmp, "src", "components"), { recursive: true });
      mkdirSync(join(tmp, "src", "deep", "test"), { recursive: true });
      const btn = join(tmp, "src", "components", "button.ts");
      const testBtn = join(tmp, "src", "deep", "test", "button.ts");
      writeFileSync(btn, "export const btn = 1;\n");
      writeFileSync(testBtn, "export const testBtn = 1;\n");

      // Exact-file bare directory exclusion matches nested dir
      expect(fileMatchesSearchFilters(testBtn, tmp, "*.ts", "test")).toBe(false);
      expect(fileMatchesSearchFilters(testBtn, tmp, "*.ts", "test/")).toBe(false);
      expect(fileMatchesSearchFilters(testBtn, tmp, "*.ts", "deep/test")).toBe(false);
      expect(fileMatchesSearchFilters(btn, tmp, "*.ts", "test")).toBe(true);

      const seenGrep: Array<Record<string, unknown>> = [];
      const { runner, cleanup } = makeRunner({
        cwd: tmp,
        backend: "fff",
        executeTool: async (name, args) => {
          if (name === "grep") {
            seenGrep.push(args as Record<string, unknown>);
            return { isError: false, text: "src/components/button.ts\n 1: export const btn = 1;" };
          }
          return { isError: false, text: "" };
        },
      });
      try {
        const res = await runner.run({
          toolCallId: "tc-4",
          assistantEntryId: "a-4",
          source: `
            const sub = await grep("btn", { path: "src", glob: "components/*.ts", structured: true });
            await grep("call.name", { path: "src", ignoreCase: true });
            return { sub };
          `,
        });
        expect(res.ok).toBe(true);
        const val = res.cellExec?.value as { sub: { matches: Array<{ file: string; line: number }> } };
        expect(val.sub.matches).toHaveLength(1);
        expect(val.sub.matches[0]?.file).toBe("src/components/button.ts");
        // CM-045: ignoreCase alone must NOT set regex: true or prepend (?i)
        expect(seenGrep[1]).toEqual({ pattern: "call.name", path: "src", caseSensitive: false });
      } finally {
        await cleanup();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

});