import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createGrepToolDefinition } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AssistantBatchLatch,
  CellRunner,
  EffectLedger,
  formatRetainedLedgerEntries,
  formatSlowCallDuration,
  formatSlowLedgerEntries,
  selectRetainedLedgerEntries,
  selectSlowLedgerEntries,
  type CellRunnerDeps,
  type NestedToolExecutor,
  type NestedToolOutcome,
} from "../src/execution/index.ts";
import { PageStore } from "../src/continuity/index.ts";
import type { CatalogSnapshot } from "../src/catalog/index.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

function makeInMemoryKv() {
  const m = new Map<string, unknown>();
  return {
    get: (k: string) => m.get(k),
    set: (k: string, v: unknown) => {
      m.set(k, v);
      return v;
    },
    delete: (k: string) => m.delete(k),
    keys: () => m.keys(),
    clear: () => m.clear(),
    get size() {
      return m.size;
    },
  };
}

describe("Effect ledger retained facts on normal return", () => {
  test("unit: selects abandoned, killed (excluding job_kill), blocked, and unconsumed truncations; redacts secrets; caps overflow", () => {
    const ledger = new EffectLedger();

    const okId = ledger.start({ toolName: "read", op: "read" });
    ledger.finish(okId, { status: "ok", detail: "read a.ts" });

    const jobKillId = ledger.start({ toolName: "bash", op: "job_kill", jobId: "j1" });
    ledger.finish(jobKillId, { status: "killed", jobId: "j1", detail: "killed job j1" });

    const consumedId = ledger.start({ toolName: "grep", op: "grep" });
    ledger.finish(consumedId, {
      status: "ok",
      detail: "page 1",
      truncation: { cursor: "c1", consumed: true },
    });

    const truncId = ledger.start({ toolName: "grep", op: "grep" });
    ledger.finish(truncId, {
      status: "ok",
      detail: "raw match line should be omitted in compact retained format",
      truncation: { cursor: "token=supersecret123", reason: "match limit (20) reached" },
    });

    const blockedId = ledger.start({ toolName: "write", op: "write" });
    ledger.finish(blockedId, { status: "blocked", detail: "Denied by policy hook" });

    const inFlightId = ledger.start({ toolName: "deploy", op: "tool_call" });
    expect(inFlightId).toBeTruthy();
    ledger.abandonAllInFlight("cell returned while call still in flight");

    const entries = ledger.snapshot();
    const selected = selectRetainedLedgerEntries(entries);
    expect(selected.map((e) => e.id)).toEqual([truncId, blockedId, inFlightId]);

    const formatted = formatRetainedLedgerEntries(entries);
    expect(formatted).toStartWith("Effect ledger (retained facts):\n");
    expect(formatted).toContain("[ok] grep");
    expect(formatted).toContain("match limit (20) reached");
    expect(formatted).toContain("[REDACTED]");
    expect(formatted).not.toContain("supersecret123");
    expect(formatted).not.toContain("raw match line should be omitted");
    expect(formatted).toContain("[blocked] write");
    expect(formatted).toContain("retry=do_not_retry");
    expect(formatted).toContain("[abandoned] deploy");
    expect(formatted).toContain("retry=verify_before_retry");

    // Overflow cap test
    const manyLedger = new EffectLedger();
    for (let i = 1; i <= 14; i++) {
      const id = manyLedger.start({ toolName: "grep", op: "grep" });
      manyLedger.finish(id, { status: "ok", truncation: { cursor: `c${i}` } });
    }
    const capped = formatRetainedLedgerEntries(manyLedger.snapshot(), 10);
    expect(capped).toContain("... (+4 earlier retained entries)");
    expect(capped).not.toContain('cursor="c4"');
    expect(capped).toContain('cursor="c5"');
    expect(capped).toContain('cursor="c14"');
  });

  test("CellRunner: penetrates abandoned in-flight calls, grep/find/MCP truncation + cursor consumption, blocked calls, bash log consumption, and barrier segments", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-retained-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "jobs") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const pageStore = new PageStore(join(dir, "pages-rf"));
    const bashLogPath = join(dir, "bash-full.log");
    await writeFile(bashLogPath, "FULL_BASH_LOG_CONTENT\n", "utf8");
    const bigBinPath = join(dir, "big.bin");
    await writeFile(bigBinPath, Buffer.alloc(70_000, 0xab));

    const pendingResolvers: Array<() => void> = [];
    const grepSchema = {
      description: "Search files",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          cursor: { type: "string" },
          regex: { type: "boolean" },
          caseSensitive: { type: "boolean" },
        },
        required: ["pattern"],
      },
    };
    const findSchema = {
      description: "Find files",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          cursor: { type: "string" },
        },
      },
    };
    const mcpListSchema = {
      description: "List remote items",
      parameters: {
        type: "object",
        properties: {
          cursor: { type: "string" },
        },
      },
    };
    const slowToolSchema = {
      description: "Slow external mutation",
      parameters: { type: "object", properties: {} },
    };
    const blockedToolSchema = {
      description: "Protected write",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    };
    const barrierSchema = {
      description: "Cross branch barrier",
      parameters: { type: "object", properties: {} },
    };

    const schemas: Record<string, any> = {
      grep: grepSchema,
      find: findSchema,
      read: { description: "Read file", parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" }, hex: { type: "boolean" }, offsetBytes: { type: "number" }, maxBytes: { type: "number" } }, required: ["path"] } },
      bash: { description: "Run shell", parameters: { type: "object", properties: { command: { type: "string" }, quiet: { type: "boolean" } }, required: ["command"] } },
      mcp__demo__list_items: mcpListSchema,
      slow_mutate: slowToolSchema,
      protected_write: blockedToolSchema,
      branch_jump: barrierSchema,
    };

    const nestedTools: NestedToolExecutor = {
      async executeTool(name, args): Promise<NestedToolOutcome> {
        const a = (args ?? {}) as Record<string, unknown>;
        if (name === "grep") {
          if (a.cursor === "fff_c2") {
            return { isError: false, text: "src/b.ts\n 2: needle" };
          }
          return {
            isError: false,
            text: 'src/a.ts\n 1: needle\n\n[Continue with cursor="fff_c2"]',
            details: { matchLimitReached: 1 },
          };
        }
        if (name === "find") {
          if (a.cursor === "find_c2") {
            return { isError: false, text: "src/b.ts", details: {} };
          }
          return {
            isError: false,
            text: 'src/a.ts\n\n[Continue with cursor="find_c2"]',
            details: { hasMore: true },
          };
        }
        if (name === "mcp__demo__list_items") {
          if (a.cursor === "m2") {
            return {
              isError: false,
              text: JSON.stringify({ items: ["b"], truncated: false }),
              structuredContent: { items: ["b"], truncated: false },
            };
          }
          return {
            isError: false,
            text: JSON.stringify({ items: ["a"], hasMore: true, nextCursor: "m2" }),
            structuredContent: { items: ["a"], hasMore: true, nextCursor: "m2" },
          };
        }
        if (name === "slow_mutate") {
          await new Promise<void>((resolve) => {
            pendingResolvers.push(resolve);
          });
          return { isError: false, text: "done" };
        }
        if (name === "protected_write") {
          return { isError: true, immediate: true, text: "Blocked by policy hook" };
        }
        if (name === "read") {
          if (a.hex) {
            const maxB = typeof a.maxBytes === "number" ? a.maxBytes : 65536;
            const start = typeof a.offsetBytes === "number" ? a.offsetBytes : 0;
            const bytes = Math.min(maxB, Math.max(0, 70_000 - start));
            return {
              isError: false,
              text: "ab".repeat(Math.min(bytes, 8)),
              structuredContent: { hex: "ab".repeat(bytes), bytes, totalBytes: 70_000, offsetBytes: start },
            };
          }
          const content = a.path === bashLogPath ? "FULL_BASH_LOG_CONTENT\n" : "line1\nline2\nline3\n";
          return {
            isError: false,
            text: content,
            structuredContent: { content, hash: "h1", lineCount: 3, ...(a.limit ? { selectedLineCount: Number(a.limit) } : {}) },
          };
        }
        if (name === "bash") {
          const isQuiet = a.quiet === true;
          return {
            isError: false,
            text: isQuiet ? "(exited 0) (quiet)" : "head...tail",
            structuredContent: {
              jobId: "jb1",
              status: "exited",
              exitCode: 0,
              output: isQuiet ? "" : "head...tail",
              truncated: true,
              outputBytes: 90_000,
              ...(isQuiet ? {} : { outputLogPath: bashLogPath }),
            },
          };
        }
        if (name === "branch_jump") {
          return { isError: false, text: "jumped", details: { preserveVm: true } };
        }
        return { isError: false, text: "ok" };
      },
      getValidationHooks(name) {
        return {
          exists: name in schemas,
          validateArguments: () => ({ valid: true }),
        };
      },
      getToolSchema(name) {
        return schemas[name];
      },
      isOwnFileOverrideActive: () => true,
    };

    const catalogSnap: CatalogSnapshot = {
      callable: Object.entries(schemas).map(([name, s]) => ({
        name,
        description: s.description,
        parameters: s.parameters,
      })),
    };

    const deps: CellRunnerDeps = {
      sessionId: "sess-rf",
      branchId: "main",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: makeInMemoryKv(),
      pageStore,
      getCatalogSnapshot: () => catalogSnap,
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      toolAdapters: [{ tool: "branch_jump", namespace: "branch", method: "jump", kind: "barrier" }],
      nestedTools,
      onTerminalControl: async () => ({ text: "ok" }),
    };

    const runner = new CellRunner(deps);
    try {
      // 1. Script hides grep truncation by returning only match count -> retained fact exposes cursor
      const rGrepHidden = await runner.run({
        toolCallId: "rf-grep-hidden",
        assistantEntryId: "a1",
        source: `const hits = await grep("needle", { structured: true }); return hits.matches.length;`,
      });
      expect(rGrepHidden.ok, rGrepHidden.text).toBe(true);
      expect(rGrepHidden.text).toStartWith("1\n\nEffect ledger (retained facts):");
      expect(rGrepHidden.text).toContain("[ok] grep");
      expect(rGrepHidden.text).toContain('cursor="fff_c2"');
      expect(rGrepHidden.text).toContain("match limit (1) reached");

      // 2. Script paginates grep to completion -> cursor consumed -> ZERO retained-facts suffix
      const rGrepComplete = await runner.run({
        toolCallId: "rf-grep-complete",
        assistantEntryId: "a2",
        source: `
          const p1 = await grep("needle", { structured: true });
          const p2 = await grep("needle", { structured: true, cursor: p1.cursor });
          return p1.matches.length + p2.matches.length;
        `,
      });
      expect(rGrepComplete.ok, rGrepComplete.text).toBe(true);
      expect(rGrepComplete.text).toBe("2");

      // 3. MCP tool hasMore + nextCursor hidden vs consumed
      const rMcpHidden = await runner.run({
        toolCallId: "rf-mcp-hidden",
        assistantEntryId: "a3",
        source: `const r = await mcp("demo").list_items({}); return r.items.length;`,
      });
      expect(rMcpHidden.ok, rMcpHidden.text).toBe(true);
      expect(rMcpHidden.text).toContain("Effect ledger (retained facts):");
      expect(rMcpHidden.text).toContain('cursor="m2"');

      const rMcpComplete = await runner.run({
        toolCallId: "rf-mcp-complete",
        assistantEntryId: "a4",
        source: `
          const r1 = await mcp("demo").list_items({});
          const r2 = await mcp("demo").list_items({ cursor: r1.nextCursor });
          return r1.items.length + r2.items.length;
        `,
      });
      expect(rMcpComplete.ok, rMcpComplete.text).toBe(true);
      expect(rMcpComplete.text).toBe("2");

      // 4. Unawaited in-flight tool call when cell returns ok -> abandonAllInFlight runs and penetrates!
      const rAbandoned = await runner.run({
        toolCallId: "rf-abandoned",
        assistantEntryId: "a5",
        source: `tools.slow_mutate({}); return "returned-early";`,
      });
      while (pendingResolvers.length > 0) pendingResolvers.pop()!();
      expect(rAbandoned.ok, rAbandoned.text).toBe(true);
      expect(rAbandoned.text).toContain("returned-early");
      expect(rAbandoned.text).toContain("Effect ledger (retained facts):");
      expect(rAbandoned.text).toContain("[abandoned] slow_mutate");
      expect(rAbandoned.text).toContain("retry=verify_before_retry");
      expect(rAbandoned.text).toContain("cell returned while call still in flight");

      // 5. Blocked policy error caught by try/catch -> penetrates with retry=do_not_retry
      const rBlocked = await runner.run({
        toolCallId: "rf-blocked",
        assistantEntryId: "a6",
        source: `try { await tools.protected_write({ name: "x" }); } catch {} return "swallowed";`,
      });
      expect(rBlocked.ok, rBlocked.text).toBe(true);
      expect(rBlocked.text).toContain("swallowed");
      expect(rBlocked.text).toContain("Effect ledger (retained facts):");
      expect(rBlocked.text).toContain("[blocked] protected_write");
      expect(rBlocked.text).toContain("retry=do_not_retry");

      // 6. Bash truncated output: surfaced when unread, consumed when full outputLogPath is read in same cell
      const rBashUnread = await runner.run({
        toolCallId: "rf-bash-unread",
        assistantEntryId: "a7",
        source: `const out = await $("echo huge"); return out.output.length;`,
      });
      expect(rBashUnread.ok, rBashUnread.text).toBe(true);
      expect(rBashUnread.text).toContain("Effect ledger (retained facts):");
      expect(rBashUnread.text).toContain("90000 bytes");
      expect(rBashUnread.text).toContain(`full log: ${bashLogPath}`);

      const rBashRead = await runner.run({
        toolCallId: "rf-bash-read",
        assistantEntryId: "a8",
        source: `const out = await $("echo huge"); const full = await read(out.outputLogPath); return full.trim();`,
      });
      expect(rBashRead.ok, rBashRead.text).toBe(true);
      expect(rBashRead.text).toBe("FULL_BASH_LOG_CONTENT");

      // 7. Explicit read(path, { offset, limit }) produces ZERO false-positive retained facts;
      //    read.hex default 64KiB cap surfaces next=offsetBytes=65536, explicit maxBytes does not.
      const rReadClean = await runner.run({
        toolCallId: "rf-read-clean",
        assistantEntryId: "a9",
        source: `await read("a.txt", { offset: 1, limit: 1 }); await read.hex(${JSON.stringify(bigBinPath)}, { maxBytes: 16 }); return "clean";`,
      });
      expect(rReadClean.ok, rReadClean.text).toBe(true);
      expect(rReadClean.text).toBe("clean");

      const rHexCapped = await runner.run({
        toolCallId: "rf-hex-capped",
        assistantEntryId: "a10",
        source: `const h = await read.hex(${JSON.stringify(bigBinPath)}); return h.length;`,
      });
      expect(rHexCapped.ok, rHexCapped.text).toBe(true);
      expect(rHexCapped.text).toContain("Effect ledger (retained facts):");
      expect(rHexCapped.text).toContain("read 65536/70000 bytes");
      expect(rHexCapped.text).toContain("next=offsetBytes=65536");

      // 8. Barrier-crossed cell isolates pre-segment vs post-segment retained facts
      const rBarrier = await runner.run({
        toolCallId: "rf-barrier",
        assistantEntryId: "a11",
        source: `
          await grep("needle");
          await branch.jump();
          await find({ pattern: "a" });
          return "post-done";
        `,
      });
      expect(rBarrier.ok, rBarrier.text).toBe(true);
      expect(rBarrier.text).toContain("Effect ledger (retained facts):");
      expect(rBarrier.text).toContain('cursor="fff_c2"');
      expect(rBarrier.text).not.toContain('cursor="find_c2"');
      expect(rBarrier.postBarrier?.text).toContain("Effect ledger (retained facts):");
      expect(rBarrier.postBarrier?.text).toContain('cursor="find_c2"');
      expect(rBarrier.postBarrier?.text).not.toContain('cursor="fff_c2"');
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("review regressions (A4/A6/A11/A15/A16/A22): direct grep/find/ffind, delayed handle.waitFor, raw/composite cursor consumption, and barrier pre budget", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-retained-reg-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "jobs") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const pageStore = new PageStore(join(dir, "pages-rf-reg"));

    const longCursor = `eyJhZnRlciI6InJlcG9ydC0xLnR4dCIsInZlcnNpb24iOiI${"a".repeat(130)}"}`;
    const secretCursor = "http://127.0.0.1/items?after=p1&token=supersecret999";
    const barrierReceipt =
      "Graft staged -> root (1 block(s), ~119 tokens, clearing VM). Will commit atomically at turn_end if all tool calls in this batch succeed.";

    const schemas: Record<string, any> = {
      grep: {
        description: "Search files",
        parameters: { type: "object", properties: { pattern: { type: "string" }, limit: { type: "number" }, cursor: { type: "string" } }, required: ["pattern"] },
      },
      find: {
        description: "Find files",
        parameters: { type: "object", properties: { pattern: { type: "string" }, limit: { type: "number" }, cursor: { type: "string" } } },
      },
      ffind: {
        description: "Fuzzy find files",
        parameters: { type: "object", properties: { pattern: { type: "string" }, limit: { type: "number" }, cursor: { type: "string" } } },
      },
      read: {
        description: "Read file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      bash: {
        description: "Run shell",
        parameters: { type: "object", properties: { command: { type: "string" }, waitForMs: { type: "number" } }, required: ["command"] },
      },
      mcp__reports__list_items: {
        description: "List paged reports",
        parameters: { type: "object", properties: { mode: { type: "string" }, cursor: { type: "string" } } },
      },
      acm_read: {
        description: "Read node",
        parameters: { type: "object", properties: { ref: { type: "string" }, offset: { type: "number" }, limit: { type: "number" }, charOffset: { type: "number" } }, required: ["ref"] },
      },
      branch_jump: {
        description: "Cross branch barrier",
        parameters: { type: "object", properties: {} },
      },
    };

    const nestedTools: NestedToolExecutor = {
      async executeTool(name, args): Promise<NestedToolOutcome> {
        const a = (args ?? {}) as Record<string, unknown>;
        if (name === "grep") {
          if (a.pattern === "DENSECAP") {
            return {
              isError: false,
              text: "dense/only.dat\n 1: DENSECAP\n\n[dense/only.dat reached the 200-matches-per-file cap; grep with path set to that file (or use rg) for the rest]",
            };
          }

          return {
            isError: false,
            text: 'src/a.ts\n 1: hit\n\n[Continue with cursor="fff_c9"]',
            details: { matchLimitReached: 2 },
          };
        }
        if (name === "find") {
          return {
            isError: false,
            text: 'a.ts\nb.ts\n\n[43 more matches available. cursor="4" to continue]',
            details: { hasMore: true },
          };
        }
        if (name === "ffind") {
          return {
            isError: false,
            text: "a.ts\nb.ts\n\n[2 results limit reached]",
            details: { resultLimitReached: 2 },
          };
        }
        if (name === "read") {
          const content = await Bun.file(String(a.path)).text();
          return { isError: false, text: content, structuredContent: { content, path: String(a.path), hash: "h-log" } };
        }
        if (name === "bash") {
          const launched = await jobManager.launch({
            command: String(a.command),
            cwd: dir,
            branchId: "main",
          });
          const waited = await jobManager.waitFor(launched.jobId, Number(a.waitForMs ?? 0), undefined, "main");
          if (waited.outcome === "finished") {
            return {
              isError: false,
              text: waited.output ?? "",
              structuredContent: {
                jobId: launched.jobId,
                status: waited.status,
                exitCode: waited.receipt?.exitCode ?? null,
                output: waited.output ?? "",
                truncated: Boolean(waited.receipt?.truncated),
                outputBytes: waited.receipt?.outputBytes,
                outputLogPath: waited.outputLogPath,
              },
            };
          }
          return {
            isError: false,
            text: `running ${launched.jobId}`,
            structuredContent: { jobId: launched.jobId, status: "running", detached: true },
          };
        }
        if (name === "mcp__reports__list_items") {
          const expected = a.mode === "secret" ? secretCursor : longCursor;
          if (a.cursor === expected) {
            const payload = { items: ["p2"], hasMore: false };
            return { isError: false, text: JSON.stringify(payload), structuredContent: payload };
          }
          const payload = {
            items: ["p1"],
            hasMore: true,
            nextCursor: expected,
            ...(a.mode === "secret" ? { next: { mode: "secret", offset: 1 } } : {}),
          };
          return { isError: false, text: JSON.stringify(payload), structuredContent: payload };
        }
        if (name === "acm_read") {
          const normRef = typeof a.ref === "string" ? a.ref.trim().toUpperCase() : "";
          if (normRef === "L2" && a.offset === 1 && a.limit === 200 && a.charOffset === 16000) {
            const payload = { ref: "L2", text: "tail-part", truncated: false };
            return { isError: false, text: JSON.stringify(payload), structuredContent: payload };
          }
          if (normRef === "L2") {
            const payload = { ref: "L2", text: "head-part", truncated: true, next: { offset: 1, limit: 200, charOffset: 16000 } };
            return { isError: false, text: JSON.stringify(payload), structuredContent: payload };
          }
          const payload = { ref: String(a.ref), text: "Recorded.", truncated: false };
          return { isError: false, text: JSON.stringify(payload), structuredContent: payload };
        }
        if (name === "branch_jump") {
          return { isError: false, text: barrierReceipt, details: { preserveVm: true } };
        }
        return { isError: false, text: "ok" };
      },
      getValidationHooks(name) {
        return { exists: name in schemas, validateArguments: () => ({ valid: true }) };
      },
      getToolSchema(name) {
        return schemas[name];
      },
      isOwnFileOverrideActive: () => true,
    };

    const runner = new CellRunner({
      sessionId: "sess-rf-reg",
      branchId: "main",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: makeInMemoryKv(),
      pageStore,
      getCatalogSnapshot: () => ({
        callable: Object.entries(schemas).map(([name, s]) => ({
          name,
          description: s.description,
          parameters: s.parameters,
        })),
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      toolAdapters: [
        { tool: "acm_read", namespace: "acm", method: "read", kind: "direct", positionalArgs: ["ref"], readOnly: true },
        { tool: "branch_jump", namespace: "branch", method: "jump", kind: "barrier" },
      ],
      nestedTools,
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      // A4: direct tools.grep limit/cursor + text grep() no-cursor FFF per-file cap
      const rA4Direct = await runner.run({
        toolCallId: "reg-a4-direct",
        assistantEntryId: "reg-1",
        source: `await tools.grep({ pattern: "hit", limit: 2 }); return 2;`,
      });
      expect(rA4Direct.ok).toBe(true);
      expect(rA4Direct.text).toContain("[ok] grep[tool]");
      expect(rA4Direct.text).toContain('cursor="fff_c9"');

      const rA4Dense = await runner.run({
        toolCallId: "reg-a4-dense",
        assistantEntryId: "reg-2",
        source: `await grep("DENSECAP"); return 200;`,
      });
      expect(rA4Dense.ok).toBe(true);
      expect(rA4Dense.text).toContain("Effect ledger (retained facts):");
      expect(rA4Dense.text).toContain("[ok] grep");
      expect(rA4Dense.text).toContain("truncated");

      // A6: direct tools.find & tools.ffind
      const rA6Find = await runner.run({
        toolCallId: "reg-a6-find",
        assistantEntryId: "reg-3",
        source: `await tools.find({ pattern: "a", limit: 2 }); return 2;`,
      });
      expect(rA6Find.ok).toBe(true);
      expect(rA6Find.text).toContain("[ok] find[tool]");
      expect(rA6Find.text).toContain('cursor="4"');

      const rA6Ffind = await runner.run({
        toolCallId: "reg-a6-ffind",
        assistantEntryId: "reg-4",
        source: `await tools.ffind({ pattern: "a", limit: 2 }); return 2;`,
      });
      expect(rA6Ffind.ok).toBe(true);
      expect(rA6Ffind.text).toContain("[ok] ffind[tool]");
      expect(rA6Ffind.text).toContain("result limit (2) reached");

      // A11: delayed handle.waitFor() returns full 270KB output directly in JS without artificial 256KiB truncation
      const delayedCmd = `python3 -c 'import sys,time; time.sleep(0.2); sys.stdout.write("Z"*270000)'`;
      const rA11Full = await runner.run({
        toolCallId: "reg-a11-unread",
        assistantEntryId: "reg-5",
        source: `const h = await $(${JSON.stringify(delayedCmd)}).waitFor(0); const fin = await h.waitFor(5000); return { state: fin.state, len: fin.output.length };`,
      });
      expect(rA11Full.ok, rA11Full.text).toBe(true);
      expect(JSON.parse(rA11Full.text)).toEqual({ state: "exited", len: 270000 });

      // A15: long (>120 chars) and redacted-secret raw cursors consume via private identity without exposing secrets
      const rA15Long = await runner.run({
        toolCallId: "reg-a15-long",
        assistantEntryId: "reg-7",
        source: `
          const p1 = await mcp("reports").list_items({ mode: "long" });
          const p2 = await mcp("reports").list_items({ mode: "long", cursor: p1.nextCursor });
          return p1.items.length + p2.items.length;
        `,
      });
      expect(rA15Long.ok, rA15Long.text).toBe(true);
      expect(rA15Long.text).toBe("2");

      const rA15Secret = await runner.run({
        toolCallId: "reg-a15-secret",
        assistantEntryId: "reg-8",
        source: `
          const p1 = await mcp("reports").list_items({ mode: "secret" });
          const p2 = await mcp("reports").list_items({ mode: "secret", cursor: p1.nextCursor });
          return p1.items.length + p2.items.length;
        `,
      });
      expect(rA15Secret.ok, rA15Secret.text).toBe(true);
      expect(rA15Secret.text).toBe("2");

      // A16: composite next requires same target and all continuation fields; reread & other-ref preserve truncation
      const rA16Reread = await runner.run({
        toolCallId: "reg-a16-reread",
        assistantEntryId: "reg-9",
        source: `await acm.read("L2"); await acm.read("L2", { offset: 1 }); return "reread";`,
      });
      expect(rA16Reread.ok).toBe(true);
      expect(rA16Reread.text).toContain("Effect ledger (retained facts):");
      expect(rA16Reread.text).toContain("charOffset");

      const rA16OtherRef = await runner.run({
        toolCallId: "reg-a16-other",
        assistantEntryId: "reg-10",
        source: `await acm.read("L2"); await acm.read("L3", { offset: 1 }); return "other";`,
      });
      expect(rA16OtherRef.ok).toBe(true);
      expect(rA16OtherRef.text).toContain("Effect ledger (retained facts):");

      const rA16Follow = await runner.run({
        toolCallId: "reg-a16-follow",
        assistantEntryId: "reg-11",
        source: `const a = await acm.read("L2"); const b = await acm.read("L2", a.next); return b.text;`,
      });
      expect(rA16Follow.ok).toBe(true);
      expect(rA16Follow.text).toBe("tail-part");

      // Round-2 A16: lowercase acm.read("l2") followed by canonical acm.read(a.ref, a.next) consumes original truncation
      const rA16Canonical = await runner.run({
        toolCallId: "reg-a16-canonical",
        assistantEntryId: "reg-11b",
        source: `const a = await acm.read("l2"); const b = await acm.read(a.ref, a.next); return b.text;`,
      });
      expect(rA16Canonical.ok).toBe(true);
      expect(rA16Canonical.text).toBe("tail-part");



      // A22: barrier pre success keeps pre output + barrier receipt + retained suffix within max_output_tokens budget
      const rA22 = await runner.run({
        toolCallId: "reg-a22-pre-budget",
        assistantEntryId: "reg-12",
        source: `// @options: {"max_output_tokens": 160}
text("PRE:" + "x".repeat(474));
await grep("hit", { limit: 2 });
await branch.jump();
return "post-ok";`,
      });
      expect(rA22.ok, rA22.text).toBe(true);
      expect(rA22.text.length).toBeLessThanOrEqual(640);
      expect(rA22.text).toMatch(/@p\d+/);
      expect(rA22.text).toContain("Effect ledger (retained facts):");
      expect(rA22.text).toContain('cursor="fff_c9"');
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("round-2 A6 e2e: real Pi builtin grep on pages/[slug].mdx treats cursor examples in hits and context as file content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-retained-a6-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "jobs") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const pageStore = new PageStore(join(dir, "pages"));
    try {
      await mkdir(join(dir, "pages"), { recursive: true });
      await writeFile(
        join(dir, "pages", "[slug].mdx"),
        [
          "# Dynamic Route Doc",
          `export const examples = ['Continue with cursor="docs-page-2"']`,
          "This token CURRENT_QUERY_TOKEN belongs to the current query.",
        ].join("\n") + "\n",
        "utf8",
      );
      const realGrep = createGrepToolDefinition(dir);
      const runner = new CellRunner({
        sessionId: "sess-rf-a6",
        branchId: "main",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: makeInMemoryKv(),
        pageStore,
        getCatalogSnapshot: () => ({
          callable: [{ name: "grep", description: realGrep.description, parameters: realGrep.parameters as unknown as Record<string, unknown> }],
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          async executeTool(name, args, signal): Promise<NestedToolOutcome> {
            if (name !== "grep") return { isError: true, text: `unknown tool ${name}` };
            const res = await realGrep.execute("grep-call", args as any, signal, undefined, {} as any);
            const text = res.content
              .filter((c): c is { type: "text"; text: string } => c.type === "text")
              .map((c) => c.text)
              .join("\n");
            return { isError: false, text, details: (res.details ?? undefined) as Record<string, unknown> | undefined };
          },
          getValidationHooks: (name) => ({ exists: name === "grep", validateArguments: () => ({ valid: true }) }),
          getToolSchema: (name) =>
            name === "grep"
              ? { description: realGrep.description, parameters: realGrep.parameters as unknown as Record<string, unknown> }
              : undefined,
          isOwnFileOverrideActive: () => false,
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const rHit = await runner.run({
        toolCallId: "a6-real-hit",
        assistantEntryId: "a6-1",
        source: `await tools.grep({ pattern: "Continue with", path: "pages" }); return 1;`,
      });
      expect(rHit.ok, rHit.text).toBe(true);
      expect(rHit.text).toBe("1");

      const rCtx = await runner.run({
        toolCallId: "a6-real-ctx",
        assistantEntryId: "a6-2",
        source: `await tools.grep({ pattern: "CURRENT_QUERY_TOKEN", path: "pages", context: 1 }); return 1;`,
      });
      expect(rCtx.ok, rCtx.text).toBe(true);
      expect(rCtx.text).toBe("1");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("A15 e2e: acm.read omitted-limit char continuation is not consumed by narrower positive limit, but is consumed by omitted or 0 limit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-retained-a15-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "jobs") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const pageStore = new PageStore(join(dir, "pages"));
    try {
      const acmSchema = {
        description: "Read node",
        parameters: {
          type: "object",
          properties: {
            ref: { type: "string" },
            offset: { type: "number" },
            limit: { type: "number" },
            charOffset: { type: "number" },
            maxChars: { type: "number" },
          },
          required: ["ref"],
        },
      };
      const runner = new CellRunner({
        sessionId: "sess-rf-a15",
        branchId: "main",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: makeInMemoryKv(),
        pageStore,
        toolAdapters: [
          { tool: "acm_read", namespace: "acm", method: "read", kind: "direct", positionalArgs: ["ref"], readOnly: true },
        ],
        getCatalogSnapshot: () => ({
          callable: [{ name: "acm_read", description: acmSchema.description, parameters: acmSchema.parameters }],
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          async executeTool(name, args): Promise<NestedToolOutcome> {
            const a = args as Record<string, unknown>;
            if (name !== "acm_read") return { isError: true, text: `unknown tool ${name}` };
            const normRef = typeof a.ref === "string" ? a.ref.trim().toUpperCase() : "";
            if (normRef === "L6" && a.offset === 1 && a.charOffset === 6 && a.limit === 1) {
              const payload = { ref: "L6", text: "", truncated: true, next: { offset: 2, limit: 1 } };
              return { isError: false, text: JSON.stringify(payload), structuredContent: payload };
            }
            if (normRef === "L6" && a.offset === 1 && a.charOffset === 6 && (a.limit === undefined || a.limit === 0)) {
              const payload = { ref: "L6", text: "rest-of-node", truncated: false };
              return { isError: false, text: JSON.stringify(payload), structuredContent: payload };
            }
            if (normRef === "L6") {
              const payload = { ref: "L6", text: "head-6", truncated: true, next: { offset: 1, charOffset: 6 } };
              return { isError: false, text: JSON.stringify(payload), structuredContent: payload };
            }
            const payload = { ref: normRef, text: "other-node", truncated: false };
            return { isError: false, text: JSON.stringify(payload), structuredContent: payload };
          },
          getValidationHooks: (name) => ({ exists: name === "acm_read", validateArguments: () => ({ valid: true }) }),
          getToolSchema: (name) => (name === "acm_read" ? acmSchema : undefined),
          isOwnFileOverrideActive: () => false,
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const rNarrow = await runner.run({
        toolCallId: "a15-narrow",
        assistantEntryId: "a15-1",
        source: `const a = await acm.read("L6", { maxChars: 6 }); await acm.read(a.ref, { ...a.next, limit: 1 }); return "narrow";`,
      });
      expect(rNarrow.ok, rNarrow.text).toBe(true);
      expect(rNarrow.text).toContain("Effect ledger (retained facts):");
      expect(rNarrow.text).toContain('"charOffset":6');

      const rZero = await runner.run({
        toolCallId: "a15-zero",
        assistantEntryId: "a15-2",
        source: `const a = await acm.read("L6", { maxChars: 6 }); await acm.read(a.ref, { ...a.next, limit: 0 }); return "zero";`,
      });
      expect(rZero.ok, rZero.text).toBe(true);
      expect(rZero.text).toBe("zero");

      const rOmitted = await runner.run({
        toolCallId: "a15-omitted",
        assistantEntryId: "a15-3",
        source: `const a = await acm.read("L6", { maxChars: 6 }); await acm.read(a.ref, a.next); return "omitted";`,
      });
      expect(rOmitted.ok, rOmitted.text).toBe(true);
      expect(rOmitted.text).toBe("omitted");

      // R2 A6 / A16: mismatched lineNumbers must NOT consume acm_read compositeNext continuation
      const rLineNumMismatch = await runner.run({
        toolCallId: "a16-ln-mismatch",
        assistantEntryId: "a15-4",
        source: `const a = await acm.read("L6", { maxChars: 6 }); await acm.read(a.ref, { ...a.next, lineNumbers: true }); return "ln-mismatch";`,
      });
      expect(rLineNumMismatch.ok, rLineNumMismatch.text).toBe(true);
      expect(rLineNumMismatch.text).toContain("Effect ledger (retained facts):");
      expect(rLineNumMismatch.text).toContain('"charOffset":6');

      const rLineNumFalse = await runner.run({
        toolCallId: "a16-ln-false",
        assistantEntryId: "a15-5",
        source: `const a = await acm.read("L6", { maxChars: 6 }); await acm.read(a.ref, { ...a.next, lineNumbers: false }); return "ln-false";`,
      });
      expect(rLineNumFalse.ok, rLineNumFalse.text).toBe(true);
      expect(rLineNumFalse.text).toBe("ln-false");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("A25 / A7 / A16 regressions: partial bash log read, FFF per-file cap + cursor, and page() truncation ledger tracking", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-debt-fixes-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
    const pageStore = new PageStore(join(dir, "pages"));
    const bashLogPath = join(dir, "huge.output.log");
    await writeFile(bashLogPath, Array.from({ length: 20 }, (_, i) => `log-line-${i + 1}`).join("\n") + "\n");

    try {
      const fffGrepSchema = {
        description: "fff grep",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string" },
            path: { type: "string" },
            cursor: { type: "string" },
            regex: { type: "boolean" },
            caseSensitive: { type: "boolean" },
          },
        },
      };
      const runner = new CellRunner({
        sessionId: "sess-debt-fixes",
        branchId: "br-debt-fixes",
        cwd: dir,
        vm,
        jobManager,
        undoStore: new UndoStore({ storageMode: "memory" }),
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        pageStore,
        getVisiblePageContext: () => ({ visibleEntryIds: null, hiddenIds: new Set() }),
        getCatalogSnapshot: () => ({
          callable: [
            { name: "bash", description: "bash", source: "builtin" },
            { name: "read", description: "read", source: "builtin" },
            { name: "grep", description: "grep", source: "builtin" },
          ],
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          async executeTool(name, args): Promise<NestedToolOutcome> {
            const a = (args ?? {}) as Record<string, unknown>;
            if (name === "bash") {
              return {
                isError: false,
                text: "head...tail",
                structuredContent: {
                  exitCode: 0,
                  output: "head...tail",
                  truncated: true,
                  outputBytes: 90000,
                  outputLogPath: bashLogPath,
                  logWrapped: false,
                },
              };
            }
            if (name === "read") {
              const all = (await readFile(bashLogPath, "utf8")).split(/\r?\n/);
              const off = typeof a.offset === "number" ? a.offset : undefined;
              const lim = typeof a.limit === "number" ? a.limit : undefined;
              if (off !== undefined || lim !== undefined) {
                const start = Math.max(0, (off ?? 1) - 1);
                const end = lim !== undefined ? start + lim : all.length;
                const sliced = all.slice(start, end);
                const text = sliced.join("\n");
                return {
                  isError: false,
                  text,
                  structuredContent: {
                    content: text,
                    path: bashLogPath,
                    hash: "h1",
                    lineCount: all.length,
                    selectedLineCount: sliced.length,
                  },
                };
              }
              const full = await readFile(bashLogPath, "utf8");
              return {
                isError: false,
                text: full,
                structuredContent: { content: full, path: bashLogPath, hash: "h1", lineCount: all.length },
              };
            }
            if (name === "grep") {
              if (a.cursor === "dir-c1") {
                return { isError: false, text: "dir/second.ts\n 1: DENSE_BOTH" };
              }
              return {
                isError: false,
                text: [
                  "dir/first.ts",
                  " 1: DENSE_BOTH",
                  "",
                  "[dir/first.ts reached the 200-matches-per-file cap; grep with path set to that file (or use rg) for the rest]",
                  'Continue with cursor="dir-c1"',
                ].join("\n"),
              };
            }
            return { isError: true, text: `unknown tool ${name}` };
          },
          getValidationHooks: (name) => ({ exists: ["bash", "read", "grep"].includes(name), validateArguments: () => ({ valid: true }) }),
          getToolSchema: (name) => (name === "grep" ? fffGrepSchema : undefined),
          isOwnFileOverrideActive: () => true,
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

      // A25: partial read(outputLogPath, { offset, limit }) must NOT consume bash truncation
      const rPartialLimit = await runner.run({
        toolCallId: "a25-limit",
        assistantEntryId: "d1",
        source: `const out = await $("echo huge"); await read(out.outputLogPath, { offset: 1, limit: 3 }); return "partial-limit";`,
      });
      expect(rPartialLimit.ok, rPartialLimit.text).toBe(true);
      expect(rPartialLimit.text).toContain("Effect ledger (retained facts):");
      expect(rPartialLimit.text).toContain("full log:");

      const rPartialOffset = await runner.run({
        toolCallId: "a25-offset",
        assistantEntryId: "d2",
        source: `const out = await $("echo huge"); await read(out.outputLogPath, { offset: 5 }); return "partial-offset";`,
      });
      expect(rPartialOffset.ok, rPartialOffset.text).toBe(true);
      expect(rPartialOffset.text).toContain("Effect ledger (retained facts):");
      expect(rPartialOffset.text).toContain("full log:");

      const rFullRead = await runner.run({
        toolCallId: "a25-full",
        assistantEntryId: "d3",
        source: `const out = await $("echo huge"); await read(out.outputLogPath); return "full-read";`,
      });
      expect(rFullRead.ok, rFullRead.text).toBe(true);
      expect(rFullRead.text).toBe("full-read");

      // A7: FFF directory grep with BOTH 200-matches-per-file cap AND directory cursor retains per-file cap after cursor follow
      const rDualCap = await runner.run({
        toolCallId: "a7-dual",
        assistantEntryId: "d4",
        source: `const p1 = await grep("DENSE_BOTH", { path: "dir" }); const p2 = await grep("DENSE_BOTH", { path: "dir", cursor: p1.cursor }); return p2.matches.length;`,
      });
      expect(rDualCap.ok, rDualCap.text).toBe(true);
      expect(rDualCap.text).toContain("Effect ledger (retained facts):");
      expect(rDualCap.text).toContain("200-matches-per-file cap reached");
      expect(rDualCap.text).not.toContain('cursor="dir-c1"');

      // A16: page() truncation registers on ledger and consumes on matching continuation or full/json read
      const pText = pageStore.put("line1\nline2\nline3\nline4", { label: "lines", sourceCallId: "seed-1" });
      const pJson = pageStore.put(JSON.stringify({ a: 1, b: "x".repeat(200) }), { label: "json", sourceCallId: "seed-2" });

      const rPageUnconsumed = await runner.run({
        toolCallId: "a16-unconsumed",
        assistantEntryId: "d5",
        source: `const r = await page(${JSON.stringify(pText.id)}, { limit: 2 }); return r.returnedLines;`,
      });
      expect(rPageUnconsumed.ok, rPageUnconsumed.text).toBe(true);
      expect(rPageUnconsumed.text).toContain("Effect ledger (retained facts):");
      expect(rPageUnconsumed.text).toContain("page[page_read]");
      expect(rPageUnconsumed.text).toContain('"offset":3');

      const rPageFollowed = await runner.run({
        toolCallId: "a16-followed",
        assistantEntryId: "d6",
        source: `const a = await page(${JSON.stringify(pText.id)}, { limit: 2 }); const b = await page(${JSON.stringify(pText.id)}, a.next); return b.returnedLines;`,
      });
      expect(rPageFollowed.ok, rPageFollowed.text).toBe(true);
      expect(rPageFollowed.text).toBe("2");

      const rPageMismatchLn = await runner.run({
        toolCallId: "a16-ln",
        assistantEntryId: "d7",
        source: `const a = await page(${JSON.stringify(pText.id)}, { maxChars: 8 }); await page(${JSON.stringify(pText.id)}, { ...a.next, lineNumbers: true }); return "ln";`,
      });
      expect(rPageMismatchLn.ok, rPageMismatchLn.text).toBe(true);
      expect(rPageMismatchLn.text).toContain("Effect ledger (retained facts):");

      const rPageFullConsumes = await runner.run({
        toolCallId: "a16-full",
        assistantEntryId: "d8",
        source: `await page(${JSON.stringify(pText.id)}, { limit: 1 }); await page(${JSON.stringify(pText.id)}); return "full";`,
      });
      expect(rPageFullConsumes.ok, rPageFullConsumes.text).toBe(true);
      expect(rPageFullConsumes.text).toBe("full");

      const rPageJsonConsumes = await runner.run({
        toolCallId: "a16-json",
        assistantEntryId: "d9",
        source: `await page(${JSON.stringify(pJson.id)}, { maxChars: 20 }); const j = await page(${JSON.stringify(pJson.id)}, { json: true }); return j.json.a;`,
      });
      expect(rPageJsonConsumes.ok, rPageJsonConsumes.text).toBe(true);
      expect(rPageJsonConsumes.text).toBe("1");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("slow calls: selects >=1s entries slowest-first, formats duration/status/cap, omits fast cells", () => {
    expect(formatSlowCallDuration(999)).toBe("1.0s");
    expect(formatSlowCallDuration(1_000)).toBe("1.0s");
    expect(formatSlowCallDuration(3_420)).toBe("3.4s");
    expect(formatSlowCallDuration(59_950)).toBe("1m0.0s");
    expect(formatSlowCallDuration(103_900)).toBe("1m43.9s");

    const fastOnly = [
      { id: "e1", toolName: "read", op: "read", status: "ok" as const, retryAdvice: "none" as const, elapsedMs: 12, detail: "" },
      { id: "e2", toolName: "grep", op: "grep", status: "ok" as const, retryAdvice: "none" as const, elapsedMs: 999, detail: "" },
    ];
    expect(selectSlowLedgerEntries(fastOnly)).toEqual([]);
    expect(formatSlowLedgerEntries(fastOnly)).toBe("");

    const mixed = [
      { id: "e1", toolName: "read", op: "read", status: "ok" as const, retryAdvice: "none" as const, elapsedMs: 5, detail: "" },
      {
        id: "e2",
        toolName: "mcp__t3-code__t3_thread_read",
        op: "mcp_call",
        status: "ok" as const,
        retryAdvice: "none" as const,
        location: { filename: "cell.js", line: 12, column: 7 },
        elapsedMs: 3_420,
        detail: "",
      },
      {
        id: "e3",
        toolName: "bash",
        op: "bash",
        status: "ok" as const,
        retryAdvice: "none" as const,
        location: { filename: "cell.js", line: 54, column: 3 },
        elapsedMs: 103_900,
        detail: "",
      },
      {
        id: "e4",
        toolName: "bash",
        op: "job_wait_for",
        status: "failed" as const,
        retryAdvice: "verify_before_retry" as const,
        location: { filename: "cell.js", line: 60, column: 5 },
        elapsedMs: 4_200,
        detail: "exit 1",
      },
    ];
    expect(selectSlowLedgerEntries(mixed).map((e) => e.id)).toEqual(["e3", "e4", "e2"]);
    expect(formatSlowLedgerEntries(mixed)).toBe(
      "[slow calls: bash 1m43.9s (cell.js:54), bash[job_wait_for] 4.2s (cell.js:60; failed), mcp__t3-code__t3_thread_read 3.4s (cell.js:12)]",
    );

    const many = Array.from({ length: 10 }, (_, idx) => ({
      id: `s${idx}`,
      toolName: "llm",
      op: "llm",
      status: "ok" as const,
      retryAdvice: "none" as const,
      elapsedMs: 1_000 + idx * 500,
      detail: "",
    }));
    const capped = formatSlowLedgerEntries(many, { maxEntries: 3 });
    expect(capped).toBe("[slow calls: llm 5.5s, llm 5.0s, llm 4.5s, +7 more >=1.0s]");
  });

  test("CellRunner: appends [slow calls: ...] on normal return when an internal call takes >=1s", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-slow-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "jobs") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const pageStore = new PageStore(join(dir, "pages-slow"));
    const slowSchema = { description: "Delayed read tool", parameters: { type: "object", properties: { ms: { type: "number" } } } };
    const catalogSnap: CatalogSnapshot = {
      callable: [
        { name: "slow_probe", description: "Delayed read tool", parameters: slowSchema.parameters },
      ],
    };
    const runner = new CellRunner({
      sessionId: "sess-slow",
      branchId: "main",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: makeInMemoryKv(),
      pageStore,
      getCatalogSnapshot: () => catalogSnap,
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      nestedTools: {
        executeTool: async (name, args) => {
          if (name === "slow_probe") {
            const ms = Number((args as Record<string, unknown>).ms ?? 0);
            if (ms > 0) await new Promise((r) => setTimeout(r, ms));
            return { isError: false, text: `slept ${ms}` };
          }
          return { isError: true, text: `unknown tool ${name}` };
        },
        getValidationHooks: (name) => ({ exists: name === "slow_probe", validateArguments: () => ({ valid: true }) }),
        getToolSchema: (name) => (name === "slow_probe" ? slowSchema : undefined),
        isOwnFileOverrideActive: () => false,
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });
    try {
      const fast = await runner.run({
        toolCallId: "slow-1",
        assistantEntryId: "m1",
        source: `const r = await tools.slow_probe({ ms: 10 }); return r;`,
      });
      expect(fast.ok, fast.text).toBe(true);
      expect(fast.text).toBe("slept 10");

      const slow = await runner.run({
        toolCallId: "slow-2",
        assistantEntryId: "m2",
        source: `const r = await tools.slow_probe({ ms: 1050 }); return r;`,
      });
      expect(slow.ok, slow.text).toBe(true);
      expect(slow.text).toContain("slept 1050");
      expect(slow.text).toMatch(/\[slow calls: slow_probe 1\.\ds \(cell\.js:1\)\]/);

      // SC3: small max_output_tokens must keep short body directly and never exceed total char budget
      const tinyBudget = await runner.run({
        toolCallId: "slow-sc3",
        assistantEntryId: "m3",
        source: [
          '// @options: {"max_output_tokens": 32}',
          "await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(() => tools.slow_probe({ ms: 1020 })));",
          'return "payload";',
        ].join("\n"),
      });
      expect(tinyBudget.ok, tinyBudget.text).toBe(true);
      expect(tinyBudget.text).toStartWith("payload");
      expect(tinyBudget.text).not.toContain("@p");
      expect(tinyBudget.text.length).toBeLessThanOrEqual(128);
      expect(tinyBudget.text).toContain("[slow calls:");

      // R2 A2: explicit small max_output_tokens=8 (32 chars) must not enforce 128-char floor
      const lowBudgetWithBody = await runner.run({
        toolCallId: "slow-a2-body",
        assistantEntryId: "m4",
        source: [
          '// @options: {"max_output_tokens": 8}',
          "await tools.slow_probe({ ms: 1050 });",
          'return "payload";',
        ].join("\n"),
      });
      expect(lowBudgetWithBody.ok, lowBudgetWithBody.text).toBe(true);
      expect(lowBudgetWithBody.text).toStartWith("payload");
      expect(lowBudgetWithBody.text).not.toContain("@p");
      expect(lowBudgetWithBody.text.length).toBeLessThanOrEqual(32);

      // R2 A2 sibling: same explicit budget with no explicit body keeps diagnostic <= 32 chars
      const lowBudgetDiagOnly = await runner.run({
        toolCallId: "slow-a2-diag",
        assistantEntryId: "m5",
        source: [
          '// @options: {"max_output_tokens": 8}',
          "await tools.slow_probe({ ms: 1050 });",
        ].join("\n"),
      });
      expect(lowBudgetDiagOnly.ok, lowBudgetDiagOnly.text).toBe(true);
      expect(lowBudgetDiagOnly.text.length).toBeLessThanOrEqual(32);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("A1: SessionController places stale-file notice before trailing [slow calls: ...] suffix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-a1-stale-"));
    const trackedPath = join(dir, "tracked.txt");
    const logPath = join(dir, "historical.log");
    await writeFile(trackedPath, "v1\n", "utf8");
    const historicalTranscript = "check\n\n[slow calls: bash 1.5s (cell.js:1)]";
    await writeFile(logPath, historicalTranscript, "utf8");
    const { SessionController } = await import("../src/pi-adapters/session-controller.ts");
    const { resolveCodemodeConfig } = await import("../src/pi-adapters/config.ts");
    const slowSchema = {
      description: "Delayed read tool",
      parameters: { type: "object", properties: { ms: { type: "number" } } },
    };
    const fakePi = {
      on: () => {},
      registerTool: () => {},
      getAllTools: () => [],
      getActiveTools: () => [],
      setActiveTools: () => {},
      appendEntry: () => {},
      sendMessage: () => {},
      events: { on: () => {}, emit: () => {} },
    };
    const cfg = resolveCodemodeConfig(
      { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "jobs"), snapshots: "off", undoStorage: "memory" } },
      {},
    );
    const controller = new SessionController(fakePi as never, cfg, { ownToolMarker: Symbol("test") });
    const ctx = {
      cwd: dir,
      hasUI: false,
      model: undefined,
      sessionManager: {
        getSessionId: () => "sess-a1",
        getSessionFile: () => undefined,
        getBranch: () => [],
        getEntries: () => [],
      },
      tools: [
        { name: "read", description: "read file", parameters: { type: "object", properties: { path: { type: "string" } } } },
        { name: "slow_probe", description: slowSchema.description, parameters: slowSchema.parameters },
      ],
      executeTool: async (name: string, args: unknown) => {
        if (name === "read") {
          const targetPath = String((args as Record<string, unknown>).path ?? trackedPath);
          const text = await readFile(targetPath, "utf8");
          return {
            isError: false,
            durationMs: 1,
            result: { content: [{ type: "text", text }], structuredContent: { content: text, truncated: false }, details: {} },
          };
        }
        if (name === "slow_probe") {
          const ms = Number((args as Record<string, unknown>).ms ?? 0);
          await new Promise((r) => setTimeout(r, ms));
          return { isError: false, durationMs: ms, result: { content: [{ type: "text", text: "done" }], details: {} } };
        }
        return { isError: true, result: { content: [{ type: "text", text: `unknown ${name}` }], details: {} } };
      },
    };
    try {
      const r1 = await controller.executeCodemodeCall("a1-1", `await read(${JSON.stringify(trackedPath)}); return "r1";`, undefined, ctx as never);
      expect(r1.ok, r1.text).toBe(true);
      await writeFile(trackedPath, "v2-external-edit\n", "utf8");
      const r2 = await controller.executeCodemodeCall(
        "a1-2",
        `await tools.slow_probe({ ms: 1050 }); return "ok";`,
        undefined,
        ctx as never,
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("[Stale files changed on disk since last read:");
      expect(r2.text).toMatch(/\[Stale files changed on disk since last read:[\s\S]+\n\n\[slow calls: slow_probe 1\.\ds \(cell\.js:1\)\]$/);

      // R2 A1: fast read echoing historical [slow calls: ...] must NOT be split by stale notice
      await writeFile(trackedPath, "v3-external-edit\n", "utf8");
      const r3 = await controller.executeCodemodeCall(
        "a1-3",
        `return await read(${JSON.stringify(logPath)});`,
        undefined,
        ctx as never,
      );
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.text).toStartWith(`${historicalTranscript}\n\n[Stale files changed on disk since last read:`);

      // R2 A1 sibling: echoing historical [slow calls: ...] + real slow call keeps historical intact,
      // places stale notice before THIS turn's slow summary, and emits this turn's summary once
      await writeFile(trackedPath, "v4-external-edit\n", "utf8");
      const r4 = await controller.executeCodemodeCall(
        "a1-4",
        `const hist = await read(${JSON.stringify(logPath)}); await tools.slow_probe({ ms: 1050 }); return hist;`,
        undefined,
        ctx as never,
      );
      expect(r4.ok, r4.text).toBe(true);
      expect(r4.text).toStartWith(`${historicalTranscript}\n\n[Stale files changed on disk since last read:`);
      expect(r4.text).toMatch(/\[Stale files changed on disk since last read:[\s\S]+\n\n\[slow calls: slow_probe 1\.\ds \(cell\.js:1\)\]$/);
      expect(r4.text.match(/\[slow calls: slow_probe/g)?.length).toBe(1);
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
