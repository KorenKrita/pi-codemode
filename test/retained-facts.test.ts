import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AssistantBatchLatch,
  CellRunner,
  EffectLedger,
  formatRetainedLedgerEntries,
  selectRetainedLedgerEntries,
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
    const pageStore = new PageStore("sess-rf");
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
});