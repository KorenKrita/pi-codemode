import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActiveKeepHelper, KeepBranchEntry } from "../src/continuity/index.ts";
import {
  AssistantBatchLatch,
  BATCH_LATCH_SKIPPED_TEXT,
  CellRunner,
  type NestedToolExecutor,
} from "../src/execution/index.ts";
import {
  FileMutationQueue,
  UndoStore,
  readLocalFileWithHash,
  writeIfLocal,
} from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

describe("DP8 src/execution: CellRunner end-to-end orchestration", () => {
  test("wires read/edit/modify/undoToken zero-leak, terminal ask latch, and keep() on real VmClient", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-exec-"));
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const queue = new FileMutationQueue();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
    const batchLatch = new AssistantBatchLatch();
    const sessionKv = new Map<string, unknown>();
    const keepMap = new Map<string, ActiveKeepHelper>();
    const recordedNestedCalls: Array<{ name: string; args: unknown }> = [];

    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => true,
      getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
      getToolSchema: () => undefined,
      async executeTool(name, args) {
        recordedNestedCalls.push({ name, args });
        const rec = (args ?? {}) as Record<string, unknown>;
        if (name === "read") {
          const abs = join(dir, String(rec.path));
          const info = await readLocalFileWithHash(abs);
          if (!info.exists || !info.bytes) return { isError: true, text: "ENOENT" };
          const text = info.bytes.toString("utf8");
          return { isError: false, text, structuredContent: { content: text, hash: info.hash } };
        }
        if (name === "write" || name === "edit") {
          const abs = join(dir, String(rec.path));
          const expectedHash = String(rec.expectedHash ?? "");
          if (typeof rec.undoToken === "string") {
            const target = undoStore.consumeUndoToken({
              token: rec.undoToken,
              sessionId: "sess-1",
              filePath: abs,
            });
            await writeIfLocal({
              filePath: abs,
              bytes: target.targetBytes,
              expectedHash: target.expectedHash,
              queue,
            });
            await undoStore.commitUndo(target.undoEntryIds);
            return { isError: false, text: "undone", structuredContent: { hash: target.targetHash } };
          }
          const bytes = Buffer.from(String(rec.content ?? ""), "utf8");
          const res = await writeIfLocal({ filePath: abs, bytes, expectedHash, queue });
          await undoStore.recordMutation({
            branchId: "br-1",
            filePath: abs,
            preHash: res.preHash,
            postHash: res.postHash,
            preBytes: res.preBytes,
          });
          return { isError: false, text: "wrote", structuredContent: { hash: res.postHash } };
        }
        return { isError: true, text: `unknown tool ${name}`, immediate: true };
      },
    };

    try {
      const sampleFile = join(dir, "sample.txt");
      await writeFile(sampleFile, "SECRET_PREIMAGE_ALPHA\r\nline2\n");

      const runner = new CellRunner({
        sessionId: "sess-1",
        branchId: "br-1",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch,
        sessionKvStore: sessionKv,
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => keepMap,
        appendKeepEntry: (entry: KeepBranchEntry) => {
          if (entry.type === "keep_set" && entry.source && entry.sha256) {
            keepMap.set(entry.name, {
              name: entry.name,
              source: entry.source,
              sha256: entry.sha256,
              revision: entry.revision,
            });
          }
        },
        nestedTools,
        onTerminalControl: async (req) => ({
          text: `TERMINAL:${req.kind}:vars=${req.vars.map((v) => v.name).join(",")}`,
        }),
      });

      // 1. modify preserving CRLF + LF, then undo via undoToken with ZERO plaintext in nestedCalls
      const r1 = await runner.run({
        toolCallId: "tc-1",
        assistantEntryId: "asst-1",
        source: `
          await modify("sample.txt", (s) => s.replace("SECRET_PREIMAGE_ALPHA", "UPDATED"));
          const afterMod = await read("sample.txt");
          const u = await undo("sample.txt", 1);
          const afterUndo = await read("sample.txt");
          ({ afterMod, afterUndo, undone: u.undone, hashMatch: u.hash === u.restoredHash, hasPreHash: typeof u.preHash === "string" && u.preHash !== u.hash, bytes: u.bytes, hasBom: u.hasBom, lineEndings: u.lineEndings })
        `,
      });
      expect(r1.ok).toBe(true);
      expect(r1.cellExec?.value).toMatchObject({
        undone: 1,
        hashMatch: true,
        hasPreHash: true,
        bytes: Buffer.byteLength("SECRET_PREIMAGE_ALPHA\r\nline2\n"),
        hasBom: false,
        lineEndings: "mixed",
      });
      const diskAfterUndo = await readFile(sampleFile, "utf8");
      expect(diskAfterUndo).toBe("SECRET_PREIMAGE_ALPHA\r\nline2\n");

      // CRITICAL PRIVACY ASSERTION: undo call to nested `write` MUST NOT contain plaintext preimage!
      const undoWriteCall = recordedNestedCalls.find(
        (c) => c.name === "write" && typeof (c.args as Record<string, unknown>).undoToken === "string",
      );
      expect(undoWriteCall).toBeDefined();
      expect(JSON.stringify(undoWriteCall)).not.toContain("SECRET_PREIMAGE_ALPHA");

      // 2. keep() pure helper registration
      // 2. keep() pure helper registration & cross-cell invocation
      const rKeep = await runner.run({
        toolCallId: "tc-keep",
        assistantEntryId: "asst-keep",
        source: `await keep("double", (n) => n * 2);`,
      });
      expect(rKeep.ok).toBe(true);
      expect(keepMap.has("double")).toBe(true);

      const rKeepUse = await runner.run({
        toolCallId: "tc-keep-use",
        assistantEntryId: "asst-keep-use",
        source: `double(21)`,
      });
      expect(rKeepUse.ok).toBe(true);
      expect(rKeepUse.text).toBe("42");
      // 3. Terminal ask() publishes prior binding, seals cell, latches assistant batch
      const rAsk = await runner.run({
        toolCallId: "tc-ask-1",
        assistantEntryId: "asst-batch",
        source: `
          const computedBeforeAsk = 777;
          await ask([{ question: "Ship?" }]);
          const neverReached = 888;
        `,
      });
      expect(rAsk.ok).toBe(true);
      expect(rAsk.text).toContain("TERMINAL:ask:");
      expect(rAsk.text).toContain("computedBeforeAsk");

      // Pre-queued sibling in same assistant batch is skipped by Batch Latch
      const rSibling = await runner.run({
        toolCallId: "tc-ask-2",
        assistantEntryId: "asst-batch",
        source: `1 + 1`,
      });
      expect(rSibling.skippedByLatch).toBe(true);
      expect(rSibling.text).toBe(BATCH_LATCH_SKIPPED_TEXT);

      // Next assistant turn works and retains computedBeforeAsk (published on seal!)
      const rNext = await runner.run({
        toolCallId: "tc-next",
        assistantEntryId: "asst-next",
        source: `[computedBeforeAsk, typeof globalThis.__cm_get("neverReached")]`,
      });
      expect(rNext.ok).toBe(true);
      expect(JSON.parse(rNext.text)).toEqual([777, "undefined"]);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preserves omitted optional arguments across JSON bridge (help(), searchTools(), preview/table/diff)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-optargs-"));
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
    const batchLatch = new AssistantBatchLatch();

    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => true,
      getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
      getToolSchema: () => undefined,
      async executeTool(name) {
        return { isError: true, text: `unexpected tool ${name}`, immediate: true };
      },
    };

    try {
      const runner = new CellRunner({
        sessionId: "sess-opt",
        branchId: "br-opt",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch,
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({
          callable: [{ name: "advisor", description: "Ask advisor for a second opinion." }],
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools,
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const res = await runner.run({
        toolCallId: "tc-opt-1",
        assistantEntryId: "asst-opt-1",
        source: `
          const h = await help();
          const s = await searchTools("advisor");
          const p = await preview({ hello: "world" });
          const t = await table([{ a: 1, b: 2 }]);
          const d = await diff("line1\\n", "line2\\n");
          return { h, s, p, t, d };
        `,
      });
      expect(res.ok).toBe(true);
      const parsed = JSON.parse(res.text) as {
        h: string;
        s: Array<{ name: string }>;
        p: string;
        t: string;
        d: string;
      };
      expect(parsed.h).not.toContain('No help for "null"');
      expect(parsed.h).toContain("files");
      expect(parsed.s.some((item) => item.name === "advisor")).toBe(true);
      expect(typeof parsed.p).toBe("string");
      expect(typeof parsed.t).toBe("string");
      expect(typeof parsed.d).toBe("string");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preserves structured error fields for bash timeout/signal and edit/modify/undo failures", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-exec-errs-"));
    const vm = new VmClient();
    const undoStore = new UndoStore();
    const jobManager = new JobManager();
    const batchLatch = new AssistantBatchLatch();
    try {
      const target = join(dir, "sample.txt");
      await writeFile(target, "dup\ndup\n");
      const queue = new FileMutationQueue();
      const nestedTools: NestedToolExecutor = {
        executeTool: async (name, args) => {
          if (name === "bash") {
            return {
              isError: true,
              text: "Command failed (job=abc12345, exit_code=unknown, status=killed, killedBy=timeout, signal=SIGTERM):\npartial out",
            };
          }
          if (name === "write") {
            const p = args as { path: string; content?: string; contentBase64?: string; expectedHash?: string; undoToken?: string };
            if (p.undoToken) {
              const undoTarget = undoStore.consumeUndoToken({ token: p.undoToken, sessionId: "sess-errs", filePath: p.path });
              const res = await writeIfLocal({ filePath: p.path, bytes: undoTarget.targetBytes, expectedHash: undoTarget.expectedHash, queue });
              return { isError: false, text: "undone", structuredContent: { hash: res.postHash } };
            }
            const bytes = p.contentBase64 !== undefined ? Buffer.from(p.contentBase64, "base64") : Buffer.from(p.content ?? "", "utf8");
            const cur = await readLocalFileWithHash(p.path);
            const res = await writeIfLocal({ filePath: p.path, bytes, expectedHash: p.expectedHash ?? cur.hash, queue });
            await undoStore.recordMutation({
              branchId: "br-errs",
              filePath: p.path,
              preHash: res.preHash,
              postHash: res.postHash,
              preBytes: res.preBytes,
            });
            return { isError: false, text: "wrote", structuredContent: { hash: res.postHash } };
          }
          return { isError: false, text: "ok" };
        },
        getToolSchema: () => undefined,
      getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
        isOwnFileOverrideActive: () => true,
      };
      const runner = new CellRunner({
        sessionId: "sess-errs",
        branchId: "br-errs",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch,
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools,
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const res = await runner.run({
        toolCallId: "tc-errs-1",
        assistantEntryId: "asst-errs-1",
        source: `
          const catchErr = async (fn) => {
            try { await fn(); return null; }
            catch (e) {
              return {
                code: e.code,
                toolName: e.toolName,
                jobId: e.jobId,
                exitCode: e.exitCode,
                status: e.status,
                killedBy: e.killedBy,
                signal: e.signal,
                output: e.output,
              };
            }
          };
          return {
            timeout: await catchErr(() => $("sleep 5").timeout(100)),
            editNoMatch: await catchErr(() => edit(${JSON.stringify(target)}, "nope", "x")),
            editNotUnique: await catchErr(() => edit(${JSON.stringify(target)}, "dup", "x")),
            modifyBadRet: await catchErr(() => modify(${JSON.stringify(target)}, () => 123)),
            undoNoHistory: await catchErr(() => undo(${JSON.stringify(target)})),
          };
        `,
      });
      expect(res.ok).toBe(true);
      const parsed = JSON.parse(res.text) as Record<string, Record<string, unknown>>;
      expect(parsed.timeout).toEqual({
        code: "ETIMEDOUT",
        toolName: "bash",
        jobId: "abc12345",
        exitCode: null,
        status: "killed",
        killedBy: "timeout",
        signal: "SIGTERM",
        output: "partial out",
      });
      expect(parsed.editNoMatch).toMatchObject({ code: "EDIT_NO_MATCH", toolName: "edit" });
      expect(parsed.editNotUnique).toMatchObject({ code: "EDIT_NOT_UNIQUE", toolName: "edit" });
      expect(parsed.modifyBadRet).toMatchObject({ code: "INVALID_RETURN", toolName: "modify" });
      expect(parsed.undoNoHistory).toMatchObject({ code: "UNDO_NO_HISTORY", toolName: "undo" });

      // Binary undo omits hasBom/lineEndings while text undo keeps them
      const binFile = join(dir, "raw.bin");
      const txtFile = join(dir, "note.txt");
      const undoFmtRes = await runner.run({
        toolCallId: "tc-bin-1",
        assistantEntryId: "asst-bin-1",
        source: `
          await write.bytes(${JSON.stringify(binFile)}, [0x00, 0x01, 0xde, 0xad, 0xbe, 0xef]);
          await write.bytes(${JSON.stringify(binFile)}, [0x11, 0x22]);
          const binUndo = await undo(${JSON.stringify(binFile)});
          await write(${JSON.stringify(txtFile)}, "hello\\r\\n");
          await write(${JSON.stringify(txtFile)}, "changed\\r\\n");
          const txtUndo = await undo(${JSON.stringify(txtFile)});
          return { binUndo, txtUndo };
        `,
      });
      expect(undoFmtRes.ok).toBe(true);
      const undoFmt = JSON.parse(undoFmtRes.text) as { binUndo: Record<string, unknown>; txtUndo: Record<string, unknown> };
      expect("hasBom" in undoFmt.binUndo).toBe(false);
      expect("lineEndings" in undoFmt.binUndo).toBe(false);
      expect(undoFmt.txtUndo.hasBom).toBe(false);
      expect(undoFmt.txtUndo.lineEndings).toBe("crlf");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ledger fidelity, structured error codes, lineNumbers BOM stripping, and default output guardrail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-exec-g3-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    try {
      const bomFile = join(dir, "bom.txt");
      const jsonFile = join(dir, "bad.json");
      const binFile = join(dir, "bytes.bin");
      await writeFile(bomFile, "\uFEFFalpha\r\nbeta\r\n");
      await writeFile(jsonFile, "{broken");
      await writeFile(binFile, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

      const runner = new CellRunner({
        sessionId: "sess-g3",
        branchId: "branch-g3",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: (name) => name === "write",
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          async executeTool(name, args) {
            const rec = (args ?? {}) as Record<string, unknown>;
            if (name === "read") {
              const p = String(rec.path ?? "");
              try {
                const content = await readFile(p, "utf8");
                return { text: content, structuredContent: { content }, isError: false };
              } catch {
                return { text: `File not found: ${p}`, details: { code: "ENOENT" }, isError: true };
              }
            }
            if (name === "write") {
              const p = String(rec.path ?? "");
              const content = String(rec.content ?? "");
              await writeFile(p, content, "utf8");
              return { text: `Wrote ${p}`, structuredContent: { path: p, hash: "h", preHash: "p", bytes: Buffer.byteLength(content) }, isError: false };
            }
            return { text: "ok", isError: false };
          },
        },
      });

      // 1. Ledger fidelity: read records path (not body), read.hex tracked, modify shows write[modify], failed read is safe_retry
      const ledgerRes = await runner.run({
        toolCallId: "tc-g3-1",
        assistantEntryId: "asst-g3-1",
        source: `
          await read(${JSON.stringify(bomFile)});
          await read.hex(${JSON.stringify(binFile)});
          await modify(${JSON.stringify(bomFile)}, (s) => s.replace("beta", "BETA"));
          try { await read(${JSON.stringify(join(dir, "missing.txt"))}); } catch {}
          throw new Error("trigger-ledger");
        `,
      });
      expect(ledgerRes.ok).toBe(false);
      expect(ledgerRes.text).toContain(`read ${bomFile}`);
      expect(ledgerRes.text).not.toContain("— \uFEFFalpha");
      expect(ledgerRes.text).toContain("[ok] read.hex");
      expect(ledgerRes.text).toContain("[ok] write[modify]");
      expect(ledgerRes.text).toMatch(/\[failed\] read \([^)]*retry=safe_retry\)/);

      // 2. Structured error codes + lineNumbers BOM stripping
      const errAndBomRes = await runner.run({
        toolCallId: "tc-g3-2",
        assistantEntryId: "asst-g3-2",
        source: `
          const cap = async (fn) => {
            try { await fn(); return { ok: true }; }
            catch (e) { return { ok: false, code: e.code, toolName: e.toolName, message: e.message }; }
          };
          const localVal = 1;
          return {
            numbered: await read(${JSON.stringify(bomFile)}, { lineNumbers: true }),
            badJson: await cap(() => read.json(${JSON.stringify(jsonFile)})),
            quietText: await cap(() => $("echo hi").quiet().text()),
            impureKeep: await cap(() => keep("badHelper", () => localVal + 1)),
            badImage: await cap(() => image("not-a-data-url")),
            emptyTrash: await cap(() => trash("")),
          };
        `,
      });
      expect(errAndBomRes.ok, errAndBomRes.text).toBe(true);
      const parsed = JSON.parse(errAndBomRes.text) as Record<string, unknown>;
      expect(parsed.numbered).toBe("1: alpha\n2: BETA\n");
      expect(parsed.badJson).toMatchObject({ ok: false, code: "INVALID_JSON", toolName: "read.json" });
      expect(parsed.quietText).toMatchObject({ ok: false, code: "INVALID_OPTION", toolName: "bash" });
      expect(parsed.impureKeep).toMatchObject({ ok: false, code: "KEEP_INVALID", toolName: "keep" });
      expect(parsed.badImage).toMatchObject({ ok: false, code: "INVALID_IMAGE", toolName: "image" });
      expect(parsed.emptyTrash).toMatchObject({ ok: false, code: "INVALID_OPTION", toolName: "trash" });

      // 3. Default output guardrail truncates huge returns unless max_output_tokens opts in
      const bigRes = await runner.run({
        toolCallId: "tc-g3-3",
        assistantEntryId: "asst-g3-3",
        source: `return "Z".repeat(60000);`,
      });
      expect(bigRes.ok).toBe(true);
      expect(bigRes.text.length).toBeLessThanOrEqual(48000);
      expect(bigRes.text).toContain("output truncated at default 48000 chars");

      const optInBig = await runner.run({
        toolCallId: "tc-g3-4",
        assistantEntryId: "asst-g3-4",
        source: `// @options: {"max_output_tokens": 20000}\nreturn "Z".repeat(60000);`,
      });
      expect(optInBig.ok).toBe(true);
      expect(optInBig.text.length).toBe(60000);

      // 4. trash(missing, { ignoreMissing: true }) returns { trashed: false, existedBefore: false }
      const trashIgnoreRes = await runner.run({
        toolCallId: "tc-g3-5",
        assistantEntryId: "asst-g3-5",
        source: `return await trash(${JSON.stringify(join(dir, "never-existed.txt"))}, { ignoreMissing: true });`,
      });
      expect(trashIgnoreRes.ok, trashIgnoreRes.text).toBe(true);
      expect(JSON.parse(trashIgnoreRes.text)).toMatchObject({
        trashed: false,
        existedBefore: false,
      });
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("review round-1: read lineNumbers preserves BOM-only empty line and trash moves dangling symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-exec-r1-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    try {
      const bomEmptyLine = join(dir, "bom-empty.txt");
      const bomOnly = join(dir, "bom-only.txt");
      await writeFile(bomEmptyLine, "\uFEFF\n");
      await writeFile(bomOnly, "\uFEFF");

      // Create a dangling symlink inside dir
      const { symlink } = await import("node:fs/promises");
      const dangling = join(dir, "dangling-link");
      await symlink(join(dir, "nonexistent-target"), dangling);

      const runner = new CellRunner({
        sessionId: "sess-r1",
        branchId: "branch-r1",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: (name) => name === "write",
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          async executeTool(name, args) {
            const rec = (args ?? {}) as Record<string, unknown>;
            if (name === "read") {
              const content = await readFile(String(rec.path ?? ""), "utf8");
              return { text: content, structuredContent: { content }, isError: false };
            }
            return { text: "ok", isError: false };
          },
        },
      });

      const res = await runner.run({
        toolCallId: "tc-r1-1",
        assistantEntryId: "asst-r1-1",
        source: `
          return {
            bomEmptyLine: await read(${JSON.stringify(bomEmptyLine)}, { lineNumbers: true }),
            bomOnly: await read(${JSON.stringify(bomOnly)}, { lineNumbers: true }),
            trashDangling: await trash(${JSON.stringify(dangling)}, { ignoreMissing: true }),
          };
        `,
      });
      expect(res.ok, res.text).toBe(true);
      const parsed = JSON.parse(res.text) as {
        bomEmptyLine: string;
        bomOnly: string;
        trashDangling: { trashed: boolean; existedBefore: boolean };
      };
      expect(parsed.bomEmptyLine).toBe("1: \n");
      expect(parsed.bomOnly).toBe("");
      expect(parsed.trashDangling.trashed).toBe(true);
      expect(parsed.trashDangling.existedBefore).toBe(true);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("review round-2: trash preserves trailing whitespace in paths instead of trimming to a sibling entry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-exec-r2-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    try {
      const { symlink, lstat } = await import("node:fs/promises");
      const pair = join(dir, "pair");
      const pairSpace = join(dir, "pair ");
      await symlink(join(dir, "missing-a"), pair);
      await symlink(join(dir, "missing-b"), pairSpace);

      const runner = new CellRunner({
        sessionId: "sess-r2",
        branchId: "branch-r2",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          async executeTool() { return { text: "ok", isError: false }; },
        },
      });

      const res = await runner.run({
        toolCallId: "tc-r2-1",
        assistantEntryId: "asst-r2-1",
        source: `return await trash(${JSON.stringify(pairSpace)}, { ignoreMissing: true });`,
      });
      expect(res.ok, res.text).toBe(true);
      const val = JSON.parse(res.text) as { trashed: boolean; path: string; existedBefore: boolean };
      expect(val.trashed).toBe(true);
      expect(val.existedBefore).toBe(true);
      expect(val.path).toBe(pairSpace);
      // Sibling "pair" must still exist; "pair " must be gone
      expect(await lstat(pair).then(() => true, () => false)).toBe(true);
      expect(await lstat(pairSpace).then(() => true, () => false)).toBe(false);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
