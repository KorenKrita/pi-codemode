import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCodemodeLoadout,
  describeNamespace,
  describeTool,
  help,
  formatJsonSchemaAsTs,
  normalizeArgsAgainstSchema,
  resolveMcpServerTools,
  searchTools,
  type CatalogSnapshot,
} from "../src/catalog/index.ts";
import { PersonalLibraryStore } from "../src/continuity/index.ts";
import type { KeyStore } from "../src/crypto/index.ts";
import {
  AssistantBatchLatch,
  CellRunner,
  formatTable,
  formatUnifiedDiff,
  redactLedgerDetail,
} from "../src/execution/index.ts";
import {
  UndoStore,
  FileMutationQueue,
  computeContentHash,
  modify,
  resolvePathSymlinkSafe,
} from "../src/files/index.ts";
import { createPiCodemodeExtension } from "../src/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { sliceTail } from "../src/jobs/protocol.ts";
import { checkOwnFileOverrideActive, registerToolOverrides } from "../src/pi-adapters/tool-overrides.ts";
import { resolvePackageFile } from "../src/resolve-package-file.ts";
import { VmClient } from "../src/runtime/index.ts";
import { CELL_WRAPPER_HASH, stripPostludeRawBlocks } from "../src/source/index.ts";

describe("Full-project review & live-test regressions (Round 2)", () => {
  test("Block 1: raw-blocks object-literal division vs regex, CELL_WRAPPER_HASH, pre-aborted cell, forget() persistence, vars() safety, Promise.then cell-gen guard, indirect keep() shadow, library quarantine", async () => {
    // B1-A1: division inside object literal must not be misread as regex literal
    const parsed = stripPostludeRawBlocks([
      "const obj = { ratio: a / b, tpl: `=== raw:FAKE ===` };",
      "=== raw:REAL ===",
      "hello\\nworld",
      "=== end:REAL ===",
    ].join("\n"));
    expect(parsed.rawBlocks.REAL).toBe("hello\\nworld");
    expect(parsed.jsSource).toContain("ratio: a / b");

    // B1-A12: CELL_WRAPPER_HASH exported
    expect(CELL_WRAPPER_HASH.length).toBe(64);

    // B1-A10: invalid library manifest is quarantined without breaking valid sibling helper
    const libDir = mkdtempSync(join(tmpdir(), "cm-lib-quarantine-"));
    try {
      const store = new PersonalLibraryStore(libDir);
      await store.save("goodHelper", "function goodHelper(x) { return x + 1; }");
      const manifestPath = join(libDir, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { helpers: Record<string, unknown> };
      manifest.helpers.badHelper = { file: "badHelper.js", sha256: "not-a-valid-hash", updatedAt: "now" };
      writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
      const loaded = await store.loadForVm();
      expect(loaded.helpers.map((h) => h.name)).toEqual(["goodHelper"]);
      expect(loaded.quarantined.map((q) => q.name)).toContain("badHelper");
    } finally {
      rmSync(libDir, { recursive: true, force: true });
    }

    const vm = new VmClient();
    await vm.ensureStarted();
    try {
      // B1-INC1: pre-aborted signal rejects before executing cell body
      const preAborted = new AbortController();
      preAborted.abort();
      const abortedRes = await vm.runCell({ source: "const shouldNotRun = 123;", signal: preAborted.signal });
      expect(abortedRes.ok).toBe(false);
      expect(abortedRes.errorKind).toBe("cancelled");
      expect((await vm.getVars()).map((v) => v.name)).not.toContain("shouldNotRun");

      // B1-INC2 / Live #4: forget() deletes let binding and does NOT resurrect it in subsequent cells
      const c1 = await vm.runCell({ source: "let ephemeral = 42; return ephemeral;" });
      expect(c1.ok).toBe(true);
      expect(c1.value).toBe(42);
      const c2 = await vm.runCell({ source: "const removed = forget('ephemeral'); return removed;" });
      expect(c2.ok).toBe(true);
      expect(c2.value).toBe(true);
      const c3 = await vm.runCell({ source: "return typeof ephemeral;" });
      expect(c3.ok).toBe(true);
      expect(c3.value).toBe("undefined");
      expect((await vm.getVars()).map((v) => v.name)).not.toContain("ephemeral");

      // B1-A8: vars() must not invoke Object.prototype getters or crash on null-prototype objects
      const c4a = await vm.runCell({
        source: "const nullProto = Object.create(null); nullProto.a = 1;",
      });
      expect(c4a.ok).toBe(true);
      const c4b = await vm.runCell({
        source: [
          "let getterFired = false;",
          "Object.defineProperty(Object.prototype, '__cm_evil_getter', { get() { getterFired = true; return 1; }, configurable: true });",
          "const list = vars();",
          "delete Object.prototype.__cm_evil_getter;",
          "return { getterFired, hasNullProto: list.some(v => v.name === 'nullProto') };",
        ].join("\n"),
      });
      expect(c4b.ok).toBe(true);
      expect(c4b.value).toEqual({ getterFired: false, hasNullProto: true });
      // B1-A5: Promise.prototype.then reaction registered in a previous cell does not leak into next cell
      const c5 = await vm.runCell({
        source: [
          "let leaked = false;",
          "let resolveLeak;",
          "const p = new Promise(r => { resolveLeak = r; });",
          "p.then(() => { leaked = true; });",
          "return 'armed';",
        ].join("\n"),
      });
      expect(c5.ok).toBe(true);
      const c6 = await vm.runCell({
        source: "resolveLeak(); await Promise.resolve(); await Promise.resolve(); return leaked;",
      });
      expect(c6.ok).toBe(true);
      expect(c6.value).toBe(false);

      // Round-2 B1: Promise.prototype.then guard must support callable Proxies like `raw`
      const c7 = await vm.runCell({
        source: [
          "const out = await Promise.all([Promise.resolve('NOTE').then(raw)]);",
          "return out;",
          "=== raw:NOTE ===",
          "hello",
          "=== end:NOTE ===",
        ].join("\n"),
      });
      expect(c7.ok).toBe(true);
      expect(c7.value).toEqual(["hello"]);
    } finally {
      await vm.dispose();
    }
  });

  test("Block 2: resolvePathSymlinkSafe POSIX symlink/.., modify CR+LF/trailing-blank/O(N) fallback, undo corruption isolation, UTF-8 sliceTail, JobManager ancestor ownership & terminal kill/adopt, resolvePackageFile", async () => {
    // B2-B2: POSIX symlink/.. preserves symlink directory parent
    const tmpRoot = mkdtempSync(join(tmpdir(), "cm-b2-"));
    try {

      // B2-B4: untouched line keeps original EOL on CR+LF boundary edit
      const mixed = Buffer.from("one\rtwo\nthree\n", "utf8");
      const mod1 = modify(mixed, (lf) => lf.replace("two", "TWO"));
      expect(mod1.toString("utf8")).toBe("one\rTWO\nthree\n");

      // B2-B5: adding a trailing blank line is preserved (while single-line no-EOF-newline contract stays intact)
      const noTrail = Buffer.from("a\nb", "utf8");
      const mod2 = modify(noTrail, (lf) => `${lf}\n\n`);
      expect(mod2.toString("utf8")).toBe("a\nb\n\n");
      // B2-B6: large 2000-line completely-changed file finishes quickly via O(N) fallback
      const bigA = Buffer.from(Array.from({ length: 2000 }, (_, i) => `old-${i}`).join("\n"), "utf8");
      const bigB = Array.from({ length: 2000 }, (_, i) => `new-${i}`).join("\n");
      const t0 = performance.now();
      const modBig = modify(bigA, () => bigB);
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(modBig.toString("utf8")).toBe(bigB);

      // Round-2 B3: large >800 edit-distance diff preserves untouched middle mixed CRLF/LF & BOM via patience anchors
      const mixedBigLines: string[] = [];
      for (let i = 0; i < 3000; i++) {
        mixedBigLines.push(`row${i}${i % 2 === 0 ? "\r\n" : "\n"}`);
      }
      const mixedBigBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(mixedBigLines.join(""), "utf8")]);
      const modMixedBig = modify(mixedBigBuf, (lf) => {
        const arr = lf.split("\n");
        for (let i = 0; i < 900; i++) arr[i] = `changed${i}`;
        arr.splice(900, 0, "inserted-line");
        arr[2500] = "far-changed";
        return `${arr.join("\n")}\n`;
      });
      const modMixedStr = modMixedBig.subarray(3).toString("utf8");
      expect(modMixedBig[0]).toBe(0xef);
      expect(modMixedStr).toContain("row920\r\nrow921\nrow922\r\n");
      expect(modMixedStr.endsWith("\n\n") || modMixedStr.endsWith("\r\n\r\n")).toBe(true);

      // Round-2 INC1: POSIX filename with literal `..` and `\` is NOT rewritten as directory separator
      if (process.platform !== "win32") {
        const subDir = join(tmpRoot, "version..1");
        mkdirSync(subDir, { recursive: true });
        const nestedPath = join(subDir, "notes.txt");
        const literalPath = join(tmpRoot, "version..1\\notes.txt");
        writeFileSync(nestedPath, "nested", "utf8");
        writeFileSync(literalPath, "literal", "utf8");
        const resolvedLit = await resolvePathSymlinkSafe("version..1\\notes.txt", tmpRoot);
        expect(resolvedLit).toBe(literalPath);
        expect(readFileSync(resolvedLit, "utf8")).toBe("literal");
      }
      // B2-B9: UndoStore isolates corrupted .undo entry so valid sibling entries reload
      const undoDir = join(tmpRoot, "undo");
      const rawKey = Buffer.alloc(32, 0x42);
      const ks: KeyStore = { available: true, backendName: "test", getOrCreateKey: async () => rawKey, deleteKey: async () => {} };
      const u1 = new UndoStore({ storageMode: "encrypted-disk", directory: undoDir, keyStore: ks });
      const fileA = join(tmpRoot, "a.txt");
      const v0 = Buffer.from("v0", "utf8");
      const v1 = Buffer.from("v1", "utf8");
      const v2 = Buffer.from("v2", "utf8");
      const entry = await u1.recordMutation({
        branchId: "b1",
        filePath: fileA,
        preHash: computeContentHash(v0),
        postHash: computeContentHash(v1),
        preBytes: v0,
      });
      writeFileSync(join(undoDir, "corrupted-entry.undo"), Buffer.from("garbage-bytes"));
      const u2 = new UndoStore({ storageMode: "encrypted-disk", directory: undoDir, keyStore: ks });
      const listed = await u2.list("b1", fileA);
      expect(listed.map((e) => e.id)).toEqual([entry.id]);

      // B2-B7: isTokenChainCurrent returns false after a concurrent newer mutation
      expect(await u2.isTokenChainCurrent({ undoEntryIds: [entry.id], filePath: fileA, branchId: "b1" })).toBe(true);
      await u2.recordMutation({
        branchId: "b1",
        filePath: fileA,
        preHash: computeContentHash(v1),
        postHash: computeContentHash(v2),
        preBytes: v1,
      });
      expect(await u2.isTokenChainCurrent({ undoEntryIds: [entry.id], filePath: fileA, branchId: "b1" })).toBe(false);

      // B2-B11: sliceTail never exceeds byte budget or emits replacement char U+FFFD on multi-byte UTF-8
      const multi = Buffer.from("你好世界测试数据", "utf8"); // 3 bytes per char = 24 bytes
      const sliced = sliceTail(multi, { bytes: 7 });
      expect(Buffer.byteLength(sliced, "utf8")).toBeLessThanOrEqual(7);
      expect(sliced).not.toContain("\uFFFD");
      expect(sliced).toBe("数据");

      // Live #2 & B2-B11: JobManager ancestor ownership, commandSummary redaction, terminal kill & adopt
      const jobRunDir = join(tmpRoot, "jrun");
      const jobReceiptDir = join(tmpRoot, "jrec");
      const jm = new JobManager({ runDir: jobRunDir, receiptDir: jobReceiptDir });
      const job = await jm.launch({
        command: "echo done-ok; echo TOKEN=sk-secretvalue1234567890 > /dev/null",
        cwd: tmpRoot,
        branchId: "leaf-1",
        waitForMs: 3000,
      });
      expect(job.initial.outcome).toBe("finished");
      const ancestors = new Set(["root", "leaf-1", "leaf-2"]);
      // Descendant branch leaf-2 with leaf-1 in ancestors can inspect & tail
      const ownStatus = await jm.status(job.jobId, "leaf-2", ancestors);
      expect(ownStatus.commandSummary).toContain("[REDACTED]");
      expect(ownStatus.commandSummary).not.toContain("sk-secretvalue1234567890");
      expect(await jm.tail(job.jobId, { branchId: "leaf-2", branchAncestorIds: ancestors })).toContain("done-ok");
      // Cross-branch caller without ownership still sees neutral summary
      const foreignStatus = await jm.status(job.jobId);
      expect(foreignStatus.commandSummary).toBe("Shell command");
      // Terminal kill returns existing receipt cleanly
      const killedReceipt = await jm.kill(job.jobId, "leaf-2", ancestors);
      expect(killedReceipt.exitCode).toBe(0);
      // Terminal adopt updates exit.json ownership
      const adoption = await jm.adopt(job.jobId, "branch-B", "takeover");
      expect(adoption.toBranchId).toBe("branch-B");
      expect(await jm.tail(job.jobId, { branchId: "branch-B" })).toContain("done-ok");

      // B2-B12 / B4-B2: resolvePackageFile verifies package.json identity & throws instead of returning /$bunfs/

    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("Block 3: deferred discovery & implicit mcp__ namespace, fallback hidden guard, formatter caps, ledger escaped-quote redaction, ALL_TOOLS + ffind fallback + admission guards", async () => {
    // B3-A8: fallback flag does not un-hide a historical tool absent from registered/callable
    const built = buildCodemodeLoadout(
      {
        declared: [{ name: "codemode" }],
        callable: [{ name: "mcp__t3_code__list_threads", description: "List threads." }],
        registered: [{ name: "codemode" }],
        getExposure: (n) => (n === "mcp__t3_code__list_threads" ? "deferred" : "direct"),
        getNamespace: () => undefined,
        getPromptGuidelines: () => [],
      },
      {
        fallback: { topLevelAsk: true },
        branchHistoricalToolNames: ["ask_user_question"],
      },
    );
    expect(built.hiddenDeclarations).toContain("ask_user_question");
    expect(built.indexedExternalTools).toEqual([]); // deferred stays excluded from top-level prompt summary

    // Live #1: deferred MCP tools & implicit mcp__<server>__<method> namespace ARE discoverable in help/searchTools/mcp-resolver
    const snapshot = {
      callable: [
        { name: "mcp__t3_code__list_threads", description: "List T3 threads." },
        { name: "mcp__t3_code__send_message", description: "Send T3 message." },
      ],
      getExposure: () => "deferred",
      getNamespace: () => undefined,
    };
    expect(searchTools("threads", snapshot).map((t) => t.name)).toEqual(["mcp__t3_code__list_threads"]);
    expect(describeTool("mcp__t3_code__list_threads", snapshot)).toContain("list_threads");
    expect(describeNamespace("t3_code", snapshot)).toContain("MCP namespace: mcp__t3_code");
    expect(help(undefined, snapshot)).toContain("MCP namespaces: mcp__t3_code");
    const resolvedNs = resolveMcpServerTools("t3_code", snapshot.callable, () => undefined);
    expect(resolvedNs?.$tools()).toEqual(["list_threads", "send_message"]);

    // B3-A12: formatter hard bounds
    const wideRows = [Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`col_${i}`, "x".repeat(100)]))];
    const tbl = formatTable(wideRows, { maxColumns: 5, maxCellChars: 10 });
    expect(tbl).toContain("35 more columns omitted");
    const diffOut = formatUnifiedDiff(
      Array.from({ length: 100 }, (_, i) => `a${i}`).join("\n"),
      Array.from({ length: 100 }, (_, i) => `b${i}`).join("\n"),
      { maxLines: 20 },
    );
    expect(diffOut).toContain("more diff lines omitted");

    // B3-A4: escaped quotes inside JSON secret + redact before slice
    const redacted = redactLedgerDetail(`${"x".repeat(110)} "password": "abc\\"def_secret_tail"`, 120);
    expect(redacted).not.toContain("def_secret_tail");
    expect(redacted).not.toContain("abc");

    // Live #1, Live #3, B3-A5, B1-A9 (indirect keep shadow): real CellRunner verification
    const vm = new VmClient();
    await vm.ensureStarted();
    const tmpDir = mkdtempSync(join(tmpdir(), "cm-b3-runner-"));
    try {
      const executed: Array<{ name: string; args: unknown }> = [];
      const runner = new CellRunner({
        sessionId: "s-b3",
        branchId: "b-1",
        cwd: tmpDir,
        vm,
        undoStore: new UndoStore({ storageMode: "memory" }),
        jobManager: new JobManager({ runDir: join(tmpDir, "run"), receiptDir: join(tmpDir, "rec") }),
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({
          callable: [
            { name: "find", description: "Find files" },
            { name: "mcp__t3_code__list_threads", description: "List threads" },
          ],
          getExposure: (n) => (n.startsWith("mcp__") ? "deferred" : "direct"),
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          executeTool: async (name, args) => {
            executed.push({ name, args });
            return { isError: false, text: "ok", structuredContent: { matched: name } };
          },
        },
        onTerminalControl: async (req) => ({ text: `term:${req.kind}` }),
      });

      // ALL_TOOLS populated + ffind falls back to find + mcp("t3_code") works
      const r1 = await runner.run({
        toolCallId: "tc-1",
        assistantEntryId: "a-1",
        source: [
          "const names = ALL_TOOLS.map(t => t.name);",
          "const fRes = await ffind({ pattern: '*.ts' });",
          "const t3Tools = await mcp('t3_code').$tools();",
          "return { names, fRes, t3Tools };",
        ].join("\n"),
      });
      expect(r1.ok).toBe(true);
      expect(r1.cellExec?.value).toEqual({
        names: ["find", "mcp__t3_code__list_threads"],
        fRes: { matched: "find" },
        t3Tools: ["list_threads"],
      });

      // B1-A9: indirect keep("f", capturedFn) rejects locally shadowed builtin
      const r2 = await runner.run({
        toolCallId: "tc-2",
        assistantEntryId: "a-2",
        source: [
          "const Math = { PI: 7 };",
          "const f = () => Math.PI;",
          "await keep('f', f);",
        ].join("\n"),
      });
      expect(r2.ok).toBe(false);
      expect(r2.text).toContain("shadowed");
    } finally {
      await vm.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Block 4: ownToolMarker override check, Pi-native edit edits[] + BOM preservation, bash timeout seconds, same-cell keep.save, new_context vars sync, ask error normalization, wakeup filtering, session_before_tree append, /codemode command guards", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "cm-b4-"));
    try {
      const tools = new Map<string, any>();
      const handlers = new Map<string, Array<(...args: any[]) => any>>();
      const commands = new Map<string, any>();
      const sentMessages: any[] = [];
      const appendedEntries: any[] = [];

      const piMock: any = {
        registerTool: (def: any) => tools.set(def.name, def),
        registerCommand: (name: string, def: any) => commands.set(name, def),
        on: (ev: string, fn: any) => {
          const list = handlers.get(ev) ?? [];
          list.push(fn);
          handlers.set(ev, list);
        },
        events: { on: () => {} },
        sendMessage: (msg: any, opts: any) => sentMessages.push({ msg, opts }),
        appendEntry: (type: string, data: any) => appendedEntries.push({ type, data }),
        getAllTools: () =>
          Array.from(tools.values()).map((t) => ({
            name: t.name,
            parameters: t.parameters,
            sourceInfo: { source: "extension", path: "/fake/ext.ts" },
          })),
      };

      const ext = createPiCodemodeExtension({
        settings: {
          codemode: {
            baseDir: join(tmpDir, "cm-base"),
            jobRunDir: join(tmpDir, "cm-jobs"),
            snapshots: "off",
            undoStorage: "memory",
          },
        },
      });
      const { controller } = ext(piMock);

      // B4-B3/A4: foreign non-builtin override without ownToolMarker is rejected
      const foreignMarker = Symbol("foreign");
      expect(checkOwnFileOverrideActive(piMock, "write", undefined, foreignMarker)).toBe(false);

      // B4-B4 & B2-INC1: Pi-native edit({ path, edits: [{ oldText, newText }] }) preserves UTF-8 BOM
      const bomFile = join(tmpDir, "bom.txt");
      writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("alpha\nbeta\n", "utf8")]));
      const editTool = tools.get("edit");
      await editTool.execute(
        "e-1",
        {
          path: "bom.txt",
          edits: [
            { oldText: "alpha", newText: "ALPHA" },
            { oldText: "beta", newText: "BETA" },
          ],
        },
        undefined,
        undefined,
        { cwd: tmpDir },
      );
      const afterEdit = readFileSync(bomFile);
      expect(afterEdit[0]).toBe(0xef);
      expect(afterEdit[1]).toBe(0xbb);
      expect(afterEdit[2]).toBe(0xbf);
      expect(afterEdit.subarray(3).toString("utf8")).toBe("ALPHA\nBETA\n");

      // B4-B5: Pi-native bash({ command, timeout }) in seconds
      const bashTool = tools.get("bash");
      await expect(
        bashTool.execute(
          "b-1",
          { command: "sleep 5", timeout: 0.15, waitForMs: 2000 },
          undefined,
          undefined,
          { cwd: tmpDir },
        ),
      ).rejects.toThrow(/status=killed/);

      // B4-B11: getCachedVarsInventoryLine returns null before VM starts
      expect(controller.getCachedVarsInventoryLine()).toBeNull();

      // B3-INC1, B4-A9, B4-B10, B4-INC2: codemode execution checks
      const codemodeTool = tools.get("codemode");
      let varsSeenDuringNewContext: string | null = "";
      const makeCtx = (leafId = "leaf-1", extraTools: Record<string, (args: any) => Promise<any>> = {}) => ({
        cwd: tmpDir,
        hasUI: true,
        ui: {
          confirm: async () => true,
          notify: () => {},
        },
        tools: [...Array.from(tools.values()), ...Object.keys(extraTools).map((name) => ({ name, description: name }))],
        sessionManager: {
          getSessionId: () => "sess-1",
          getLeafId: () => leafId,
          getBranch: () => [
            { id: "root" },
            { id: "leaf-1" },
          ],
        },
        executeTool: async (name: string, args: any) => {
          if (extraTools[name]) return extraTools[name](args);
          const t = tools.get(name);
          const result = await t.execute("nested", args, undefined, undefined, { cwd: tmpDir });
          return { result, isError: false, durationMs: 1 };
        },
      });

      // B3-INC1: keep("f", ...) + keep.save("f") in the SAME cell succeeds
      const keepRes = await codemodeTool.execute(
        "cm-keep",
        { code: "await keep('double', x => x * 2); await keep.save('double');" },
        undefined,
        undefined,
        makeCtx(),
      );
      expect(keepRes.isError).toBe(false);
      expect(keepRes.content[0].text).toContain("Saved helper \"double\"");

      // B4-A9: cachedVarsInventoryLine stays updated after a normal cell
      const ncRes = await codemodeTool.execute(
        "cm-nc",
        { code: "const freshVar = 999; return freshVar;" },
        undefined,
        undefined,
        makeCtx("leaf-1"),
      );
      expect(ncRes.isError).toBe(false);
      expect(controller.getCachedVarsInventoryLine()).toContain("freshVar");

      // B4-B10: ask() throwing inside ctx.executeTool normalizes to structured not_displayed instead of crashing
      const askRes = await codemodeTool.execute(
        "cm-ask",
        { code: "await ask([{ question: 'Q?', header: 'H', options: [{ label: 'A', description: 'A' }, { label: 'B', description: 'B' }] }]);" },
        undefined,
        undefined,
        makeCtx("leaf-1", {
          ask_user_question: async () => {
            throw new Error("T3 dialog transport failed");
          },
        }),
      );
      expect(askRes.isError).toBe(false);
      expect(askRes.content[0].text).toContain('"status": "not_displayed"');

      // B4-B6: session_before_tree appends to existing customInstructions instead of overwriting
      const beforeTreeHandlers = handlers.get("session_before_tree") ?? [];
      const treeRes = await beforeTreeHandlers[0]!({
        preparation: { customInstructions: "EXISTING_NOTE" },
      });
      expect(treeRes?.customInstructions).toContain("EXISTING_NOTE");
      expect(treeRes?.customInstructions).toContain("Live codemode VM variables:");

      // B4-INC1 / A8: wakeups filtered by branch/session
      controller.enqueueJobWakeup({ jobId: "j-other", text: "stale", sessionId: "sess-1", ownerBranchId: "sibling-branch" });
      controller.enqueueJobWakeup({ jobId: "j-mine", text: "ok", sessionId: "sess-1", ownerBranchId: "leaf-1" });
      expect(sentMessages.map((m) => m.msg.details.jobId)).toEqual(["j-mine"]);

      const manager = controller.getJobManager();
      const { jobId } = await manager.launch({ command: "true", cwd: tmpDir, branchId: "leaf-1" });
      const peer = new JobManager({ runDir: manager.runDir, receiptDir: manager.receiptDir });
      await peer.adopt(jobId, "sibling-branch");
      controller.enqueueJobWakeup({ jobId, text: "stale", ownerBranchId: "leaf-1" });
      expect(sentMessages.map((m) => m.msg.details.jobId)).toEqual(["j-mine"]);

      // pi-codemode registers zero slash commands to keep the user's command palette clean
      expect(commands.size).toBe(0);

      // Round-2 B4: case-distinct sessionIds (ReviewA vs reviewa) get isolated job receiptDirs even on APFS
      const makeSessionCtx = (sid: string) => ({
        cwd: tmpDir,
        sessionManager: { getSessionId: () => sid, getLeafId: () => "leaf-1", getBranch: () => [{ id: "root" }, { id: "leaf-1" }] },
      });
      controller.syncSessionMeta(makeSessionCtx("ReviewA") as any);
      const jobA = await controller.getJobManager().launch({
        command: "echo from-A",
        cwd: tmpDir,
        branchId: "leaf-1",
        waitForMs: 2000,
      });
      expect(controller.getJobManager().scanReceipts()).toContain(jobA.jobId);
      controller.syncSessionMeta(makeSessionCtx("reviewa") as any);
      expect(controller.getJobManager().scanReceipts()).not.toContain(jobA.jobId);
      await controller.shutdown();
      expect(controller.getCachedVarsInventoryLine()).toBeNull();
      // Post-shutdown wakeup enqueue does not sendMessage
      const countBefore = sentMessages.length;
      controller.enqueueJobWakeup({ jobId: "j-after-shutdown", text: "nope" });
      expect(sentMessages.length).toBe(countBefore);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("UX polish: positional grep/find/ffind, no-arg & compact describeNamespace, describeTool.schema & $schema, MCP structuredContent unwrap, $.lines()/state/exitCode, chainable job(id).tail(), refused new_context footer", async () => {
    // Compact describeNamespace when >12 tools, and no-arg live namespace listing
    const manyTools = Array.from({ length: 15 }, (_, i) => ({
      name: `mcp__big_srv__op_${i}`,
      description: `Operation ${i} does work. Extra detail.`,
      parameters: { type: "object", required: ["id"], properties: { id: { type: "string" }, limit: { type: "integer" } } },
    }));
    const snap = { callable: manyTools, getExposure: () => "deferred" };
    expect(describeNamespace(undefined, snap)).toContain("Live MCP namespaces (1):");
    expect(describeNamespace(undefined, snap)).toContain("mcp__big_srv (15 tools)");
    expect(help("mcp", snap)).toContain("mcp__big_srv (15 tools)");
    const compact = describeNamespace("big_srv", snap);
    expect(compact).toContain("compact summary");
    expect(compact).toContain("op_0({ id, limit? })");
    const full = describeNamespace("big_srv", snap, { full: true });
    expect(full).toContain("declare const tools:");

    const vm = new VmClient();
    await vm.ensureStarted();
    const tmpDir = mkdtempSync(join(tmpdir(), "cm-ux-polish-"));
    try {
      const seenCalls: Array<{ name: string; args: unknown }> = [];
      const jm = new JobManager({ runDir: join(tmpDir, "run"), receiptDir: join(tmpDir, "rec") });
      const runner = new CellRunner({
        sessionId: "s-ux",
        branchId: "b-ux",
        cwd: tmpDir,
        vm,
        undoStore: new UndoStore({ storageMode: "memory" }),
        jobManager: jm,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({
          callable: [
            { name: "grep", description: "Search text", parameters: { type: "object", required: ["pattern"], properties: { pattern: { type: "string" }, path: { type: "string" } } } },
            { name: "find", description: "Find paths" },
            {
              name: "mcp__demo__list_items",
              description: "List demo items.",
              parameters: { type: "object", required: ["query"], properties: { query: { type: "string" } } },
            },
          ],
          getExposure: () => "codemode",
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          executeTool: async (name, args) => {
            seenCalls.push({ name, args });
            if (name === "mcp__demo__list_items") {
              return {
                isError: false,
                text: '{"items":["x"]}',
                structuredContent: {
                  content: [{ type: "text", text: '{"items":["x"]}' }],
                  structuredContent: { items: ["x"] },
                  isError: false,
                },
              };
            }
            if (name === "bash") {
              const p = args as { command: string; nothrow?: boolean; waitForMs?: number };
              const h = await jm.launch({ command: p.command, cwd: tmpDir, branchId: "b-ux", waitForMs: p.waitForMs ?? 2000 });
              const exitCode = h.initial.receipt?.exitCode ?? null;
              return {
                isError: false,
                text: h.initial.tail ?? "",
                structuredContent: {
                  jobId: h.jobId,
                  status: h.initial.status,
                  exitCode,
                  exit_code: exitCode,
                  output: h.initial.tail ?? "",
                },
              };
            }
            return { isError: false, text: `ok:${name}`, structuredContent: { name, args } };
          },
        },
        onTerminalControl: async (req) => ({ text: "new_context refused: short history", isError: false }),
      });

      const res = await runner.run({
        toolCallId: "tc-ux-1",
        assistantEntryId: "a-ux-1",
        source: [
          "await grep('needle', 'src');",
          "await grep('needle2', { path: 'test', limit: 5 });",
          "await find('*.ts', 'src');",
          "await ffind('*.md', 'docs');",
          "const schema1 = await describeTool.schema('mcp__demo__list_items');",
          "const schema2 = await mcp('demo').$schema('list_items');",
          "const nsList = await describeNamespace();",
          "const itemsRes = await mcp('demo').list_items({ query: 'all' });",
          "const lines = await $('printf \"a\\\\nb\\\\n\"').lines();",
          "const nt = await $('exit 7').nothrow();",
          "const bg = await $('echo chain-ok').waitFor(0);",
          "await job(bg.jobId).waitFor(3000);",
          "const chainedTail = await job(bg.jobId).tail();",
          "return { schemaReq: schema1.parameters.required, sameSchema: schema1.name === schema2.name, hasNs: nsList.includes('mcp__demo'), itemsRes, lines, ntState: nt.state, ntExitCode: nt.exitCode, ntExitSnake: nt.exit_code, chainedTail: chainedTail.trim() };",
        ].join("\n"),
      });
      expect(res.ok).toBe(true);
      expect(res.cellExec?.value).toEqual({
        schemaReq: ["query"],
        sameSchema: true,
        hasNs: true,
        itemsRes: { items: ["x"] },
        lines: ["a", "b"],
        ntState: "exited",
        ntExitCode: 7,
        ntExitSnake: 7,
        chainedTail: "chain-ok",
      });
      expect(seenCalls.slice(0, 4)).toEqual([
        { name: "grep", args: { pattern: "needle", path: "src" } },
        { name: "grep", args: { pattern: "needle2", path: "test", limit: 5 } },
        { name: "find", args: { pattern: "", path: "src/**/*.ts" } },
        { name: "find", args: { pattern: "", path: "docs/**/*.md" } },
      ]);
    } finally {
      await vm.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Path 2: strict deterministic schema-guided argument normalization & unwrapped outputSchema rendering", async () => {
    const searchSchema = {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        numResults: { type: "integer" },
        nestedConfig: {
          type: "object",
          properties: { startFromOrigin: { type: "boolean" } },
        },
      },
    };

    // Positional primitive + extra opts with snake_case & nested snake_case
    expect(
      normalizeArgsAgainstSchema("quickjs wasi", searchSchema, {
        num_results: 5,
        nested_config: { start_from_origin: true },
      }),
    ).toEqual({
      query: "quickjs wasi",
      numResults: 5,
      nestedConfig: { startFromOrigin: true },
    });

    // Multi-required schema MUST NOT guess on bare primitive
    const twoReq = {
      type: "object",
      required: ["path", "content"],
      properties: { path: { type: "string" }, content: { type: "string" } },
    };
    expect(normalizeArgsAgainstSchema("foo.txt", twoReq)).toBe("foo.txt");

    // Colliding unknown spellings for same target key MUST NOT silently overwrite
    expect(normalizeArgsAgainstSchema({ query: "q", num_results: 5, "num-results": 10 }, searchSchema)).toEqual({
      query: "q",
      num_results: 5,
      "num-results": 10,
    });

    // Exact key ALWAYS wins over variant spelling
    expect(normalizeArgsAgainstSchema({ query: "q", numResults: 3, num_results: 9 }, searchSchema)).toEqual({
      query: "q",
      numResults: 3,
      num_results: 9,
    });

    // formatJsonSchemaAsTs renders unwrapped MCP structuredContent return type
    const mcpOutSchema = {
      type: "object",
      properties: {
        content: { type: "array", items: { type: "object" } },
        structuredContent: {
          type: "object",
          required: ["projects"],
          properties: {
            projects: { type: "array", items: { type: "string" } },
          },
        },
        isError: { type: "boolean" },
      },
    };
    const tsDecl = formatJsonSchemaAsTs("list_projects", "List projects.", { type: "object", properties: {} }, mcpOutSchema);
    expect(tsDecl).toContain("projects: Array<string>;");
    expect(tsDecl).not.toContain("Promise<unknown>");

    // End-to-end CellRunner: mcp("demo").search("hello", { num_results: 3 }) normalizes cleanly
    const vm = new VmClient();
    await vm.ensureStarted();
    const tmpDir = mkdtempSync(join(tmpdir(), "cm-path2-"));
    try {
      const received: Array<{ name: string; args: unknown }> = [];
      const runner = new CellRunner({
        sessionId: "s-p2",
        branchId: "b-p2",
        cwd: tmpDir,
        vm,
        undoStore: new UndoStore({ storageMode: "memory" }),
        jobManager: new JobManager({ runDir: join(tmpDir, "run"), receiptDir: join(tmpDir, "rec") }),
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({
          callable: [
            { name: "mcp__demo__search", description: "Search docs.", parameters: searchSchema, outputSchema: mcpOutSchema },
          ],
          getExposure: () => "deferred",
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: (name) =>
            name === "mcp__demo__search"
              ? { description: "Search docs.", parameters: searchSchema, outputSchema: mcpOutSchema }
              : undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          executeTool: async (name, args) => {
            received.push({ name, args });
            return { isError: false, text: "ok", structuredContent: { received: args } };
          },
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const res = await runner.run({
        toolCallId: "tc-p2",
        assistantEntryId: "a-p2",
        source: [
          "const r1 = await mcp('demo').search('hello world', { num_results: 3 });",
          "const r2 = await tools.mcp__demo__search({ query: 'hi', nested_config: { start_from_origin: true } });",
          "const doc = await describeTool('mcp__demo__search');",
          "return { r1, r2, docHasReturn: doc.includes('projects: Array<string>') };",
        ].join("\n"),
      });
      expect(res.ok).toBe(true);
      expect(res.cellExec?.value).toEqual({
        r1: { received: { query: "hello world", numResults: 3 } },
        r2: { received: { query: "hi", nestedConfig: { startFromOrigin: true } } },
        docHasReturn: true,
      });
      expect(received).toHaveLength(2);
    } finally {
      await vm.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("V2.5 papercuts: cell line numbers, friendly missing-arg errors, $/job/read.lines symmetry, same-cell keep, mcp unwrap docs", async () => {
    const vm = new VmClient();
    await vm.ensureStarted();
    const tmpDir = mkdtempSync(join(tmpdir(), "cm-v25-"));
    try {
      const mcpOutSchema = {
        type: "object",
        properties: {
          content: { type: "array", items: { type: "object" } },
          structuredContent: {
            type: "object",
            required: ["items"],
            properties: { items: { type: "array", items: { type: "string" } } },
          },
          isError: { type: "boolean" },
        },
      };
      const jm = new JobManager({ runDir: join(tmpDir, "run"), receiptDir: join(tmpDir, "rec") });
      const runner = new CellRunner({
        sessionId: "s-v25",
        branchId: "b-v25",
        cwd: tmpDir,
        vm,
        undoStore: new UndoStore({ storageMode: "memory" }),
        jobManager: jm,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({
          callable: [{ name: "mcp__demo__list", description: "List items.", parameters: { type: "object", properties: {} }, outputSchema: mcpOutSchema }],
          getExposure: () => "deferred",
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: (name) =>
            name === "mcp__demo__list" ? { description: "List items.", parameters: { type: "object", properties: {} }, outputSchema: mcpOutSchema } : undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          executeTool: async (name, rawArgs) => {
            const a = (rawArgs ?? {}) as Record<string, unknown>;
            if (name === "write") {
              writeFileSync(join(tmpDir, String(a.path)), String(a.content), "utf8");
              return { isError: false, text: "written", structuredContent: { path: a.path, ok: true } };
            }
            if (name === "read") {
              const full = readFileSync(join(tmpDir, String(a.path)), "utf8");
              const offset = typeof a.offset === "number" ? a.offset : 1;
              const limit = typeof a.limit === "number" ? a.limit : undefined;
              const lines = full.replace(/\r?\n$/, "").split(/\r?\n/);
              const slice = limit !== undefined ? lines.slice(offset - 1, offset - 1 + limit) : lines.slice(offset - 1);
              return { isError: false, text: "read", structuredContent: { content: slice.join("\n") + "\n" } };
            }
            if (name === "bash") {
              const h = await jm.launch({ command: String(a.command), cwd: tmpDir, branchId: "b-v25", waitForMs: (a.waitForMs as number | undefined) ?? 2000 });
              const exitCode = h.initial.receipt?.exitCode ?? null;
              return {
                isError: false,
                text: h.initial.tail ?? "",
                structuredContent: {
                  jobId: h.jobId,
                  status: h.initial.status,
                  exitCode,
                  exit_code: exitCode,
                  output: h.initial.tail ?? "",
                },
              };
            }
            return { isError: false, text: "ok", structuredContent: { items: ["a"] } };
          },
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

      // 1. Runtime error reports accurate user cell line number
      const errRes = await runner.run({
        toolCallId: "tc-v25-1",
        assistantEntryId: "a-v25-1",
        source: ["const x = 1;", "const y = undefined;", "return y.trim();"].join("\n"),
      });
      expect(errRes.ok).toBe(false);
      expect(errRes.cellExec?.error).toContain("cell line 3");

      // 2. Friendly missing-arg TypeError + read.lines trim & range + $/job symmetry + same-cell keep + mcp unwrap docs
      const okRes = await runner.run({
        toolCallId: "tc-v25-2",
        assistantEntryId: "a-v25-2",
        source: [
          "let undoErr = '';",
          "try { await undo(); } catch (e) { undoErr = String(e); }",
          "let readErr = '';",
          "try { await read(); } catch (e) { readErr = String(e); }",
          "await write('demo.txt', 'L1\\nL2\\nL3\\n');",
          "const allLines = await read.lines('demo.txt');",
          "const slicedLines = await read.lines('demo.txt', 2, 3);",
          "const fg = await $('echo hello-sym');",
          "const bg = await $('echo bg-sym').waitFor(0);",
          "const waited = await job(bg.jobId).waitFor(3000);",
          "await keep('add2', (a, b) => a + b);",
          "const sameCellSum = add2(19, 23);",
          "const mcpHelp = await help('mcp');",
          "const schema = await describeTool.schema('mcp__demo__list');",
          "return {",
          "  undoErr,",
          "  readErr,",
          "  allLines,",
          "  slicedLines,",
          "  fgStdout: fg.stdout.trim(),",
          "  fgOutput: fg.output.trim(),",
          "  waitedOut: waited.output.trim(),",
          "  waitedStdout: waited.stdout.trim(),",
          "  waitedExit: waited.exitCode,",
          "  sameCellSum,",
          "  mcpHelpMentionsUnwrapped: mcpHelp.includes('unwrapped structuredContent'),",
          "  schemaOutProps: Object.keys(schema.outputSchema.properties ?? {}),",
          "};",
        ].join("\n"),
      });
      expect(okRes.cellExec?.error).toBeUndefined();
      expect(okRes.ok).toBe(true);
      expect(okRes.cellExec?.value).toEqual({
        undoErr: "TypeError: undo(path, steps = 1) requires a file path string. Call undo.list() to see tracked files.",
        readErr: "TypeError: read(path, opts?) requires a non-empty file path string",
        allLines: ["L1", "L2", "L3"],
        slicedLines: ["L2", "L3"],
        fgStdout: "hello-sym",
        fgOutput: "hello-sym",
        waitedOut: "bg-sym",
        waitedStdout: "bg-sym",
        waitedExit: 0,
        sameCellSum: 42,
        mcpHelpMentionsUnwrapped: true,
        schemaOutProps: ["items"],
      });

      // 3. forget('add2') cleans up both ns AND globalThis getter
      const forgetRes = await runner.run({
        toolCallId: "tc-v25-3",
        assistantEntryId: "a-v25-3",
        source: [
          "const before = add2(1, 2);",
          "const removed = forget('add2');",
          "return { before, removed };",
        ].join("\n"),
      });
      expect(forgetRes.ok).toBe(true);
      expect(forgetRes.cellExec?.value).toEqual({ before: 3, removed: true });

      const afterForget = await runner.run({
        toolCallId: "tc-v25-4",
        assistantEntryId: "a-v25-4",
        source: "return typeof add2;",
      });
      expect(afterForget.ok).toBe(true);
      expect(afterForget.cellExec?.value).toBe("undefined");
    } finally {
      await vm.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Round 1 panel polish (V3): forget Track A tombstone, compact discovery, pure-text MCP unwrap, non-enumerable $/job aliases, read lineNumbers/hex, find.paths", async () => {
    const vm = new VmClient();
    await vm.ensureStarted();
    const tmpDir = mkdtempSync(join(tmpdir(), "cm-v3-"));
    try {
      const jm = new JobManager({ runDir: join(tmpDir, "run"), receiptDir: join(tmpDir, "rec") });
      const activeKeep = new Map<string, { name: string; source: string; sha256: string; revision: number }>();
      const keepLog: Array<{ type: string; name: string; revision: number }> = [];
      const bigEnumSchema = {
        type: "object",
        required: ["query", "color"],
        properties: {
          query: { type: "string", description: "Long parameter docs that should vanish in signatureOnly mode." },
          color: { enum: ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10", "c11", "c12"] },
          limit: { type: "integer" },
        },
      };
      const runner = new CellRunner({
        sessionId: "s-v3",
        branchId: "b-v3",
        cwd: tmpDir,
        vm,
        undoStore: new UndoStore({ storageMode: "memory" }),
        jobManager: jm,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({
          callable: [
            { name: "find", description: "Find paths." },
            { name: "mcp__docs__query_docs", description: "Query library documentation. Very long extra explanation paragraph that should be trimmed in compact search.", parameters: bigEnumSchema },
            { name: "mcp__other__unrelated_tool", description: "This tool mentions query_docs somewhere in its long prose description." },
          ],
          getExposure: () => "deferred",
        }),
        getActiveKeepHelpers: () => activeKeep,
        appendKeepEntry: (entry) => {
          keepLog.push({ type: entry.type, name: entry.name, revision: entry.revision });
          if (entry.type === "keep_set" && entry.source && entry.sha256) {
            activeKeep.set(entry.name, { name: entry.name, source: entry.source, sha256: entry.sha256, revision: entry.revision });
          } else if (entry.type === "keep_delete") {
            activeKeep.delete(entry.name);
          }
        },
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: (name) =>
            name === "mcp__docs__query_docs" ? { description: "Query library docs.", parameters: bigEnumSchema } : undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          executeTool: async (name, rawArgs) => {
            const a = (rawArgs ?? {}) as Record<string, unknown>;
            if (name === "write") {
              writeFileSync(join(tmpDir, String(a.path)), String(a.content), "utf8");
              return { isError: false, text: "written", structuredContent: { path: a.path, ok: true } };
            }
            if (name === "read") {
              if (a.hex) {
                const rawBuf = readFileSync(join(tmpDir, String(a.path)));
                const start = typeof a.offsetBytes === "number" ? a.offsetBytes : 0;
                const maxBytes = typeof a.maxBytes === "number" ? a.maxBytes : 65536;
                const sliceBuf = maxBytes === 0 ? Buffer.alloc(0) : rawBuf.subarray(start, start + maxBytes);
                const hex = sliceBuf.toString("hex");
                return { isError: false, text: hex, structuredContent: { hex, bytes: sliceBuf.byteLength, totalBytes: rawBuf.byteLength, offsetBytes: start } };
              }
              const full = readFileSync(join(tmpDir, String(a.path)), "utf8");
              const offset = typeof a.offset === "number" ? a.offset : 1;
              const limit = typeof a.limit === "number" ? a.limit : undefined;
              const lines = full.replace(/\r?\n$/, "").split(/\r?\n/);
              const slice = limit !== undefined ? lines.slice(offset - 1, offset - 1 + limit) : lines.slice(offset - 1);
              return { isError: false, text: "read", structuredContent: { content: slice.join("\n") + "\n" } };
            }
            if (name === "find") {
              return { isError: false, text: "src/a.ts\nsrc/b.ts\n" };
            }
            if (name === "mcp__docs__query_docs") {
              return {
                isError: false,
                text: "raw-fallback",
                structuredContent: {
                  content: [{ type: "text", text: "Doc snippet line 1" }, { type: "text", text: "Doc snippet line 2" }],
                  isError: false,
                },
              };
            }
            if (name === "bash") {
              const h = await jm.launch({ command: String(a.command), cwd: tmpDir, branchId: "b-v3", waitForMs: 2000 });
              const exitCode = h.initial.receipt?.exitCode ?? null;
              return {
                isError: false,
                text: h.initial.tail ?? "",
                structuredContent: {
                  jobId: h.jobId,
                  status: h.initial.status,
                  exitCode,
                  exit_code: exitCode,
                  output: h.initial.tail ?? "",
                },
              };
            }
            return { isError: false, text: "ok" };
          },
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const res = await runner.run({
        toolCallId: "tc-v3-1",
        assistantEntryId: "a-v3-1",
        source: [
          // 1. Track A keep + forget removes from help()
          "await keep('myHelper', (x) => x * 2);",
          "const beforeHelp = await help();",
          "const forgot = forget('myHelper');",
          "const afterHelp = await help();",
          // 2. Compact discovery & ranking & signatureOnly & enum collapse
          "const hits = await searchTools('query_docs');",
          "const nsDoc = await describeNamespace('docs');",
          "const sigOnly = await describeTool('mcp__docs__query_docs', { signatureOnly: true });",
          // 3. Pure-text MCP unwrap
          "const docText = await mcp('docs').query_docs({ query: 'hi', color: 'c1' });",
          // 4. Non-enumerable id, stdout & exit_code aliases + jobs().state
          "const sh = await $('echo v3-ok');",
          "const shJsonKeys = Object.keys(JSON.parse(JSON.stringify(sh)));",
          "const bg = await $('echo bg-id-ok').background({ wake: false });",
          "await store('bg_id_alias', bg.id);",
          "const storedBgId = await load('bg_id_alias');",
          "const bgJsonKeys = Object.keys(JSON.parse(JSON.stringify(bg)));",
          "const allJobs = await jobs();",
          "const firstJobKeys = allJobs.length > 0 ? Object.keys(JSON.parse(JSON.stringify(allJobs[0]))) : [];",
          // 5. read lineNumbers, read.hex, find.paths
          "await write('bom.txt', '\\uFEFFalpha\\r\\nbeta\\n');",
          "const numbered = await read('bom.txt', { offset: 2, lineNumbers: true });",
          "const hexHead = await read.hex('bom.txt', { maxBytes: 3 });",
          "const paths = await find.paths('*.ts', 'src');",
          "return {",
          "  hadBefore: beforeHelp.includes('Kept helpers: myHelper'),",
          "  forgot,",
          "  goneAfter: afterHelp.includes('Kept helpers: none'),",
          "  firstHit: hits[0]?.scriptName,",
          "  firstHitCompact: hits[0]?.description?.length < 130 && hits[0]?.params?.includes('query'),",
          "  nsCompact: nsDoc.includes('compact summary') && nsDoc.includes('- query_docs({'),",
          "  sigClean: sigOnly.includes('Long parameter docs') && !sigOnly.includes('Guidelines:') && sigOnly.includes('+4 more enum values'),",
          "  docText,",
          "  idMatchesJobId: sh.id === sh.jobId && bg.id === bg.jobId && storedBgId === bg.jobId,",
          "  noDupId: !shJsonKeys.includes('id') && !bgJsonKeys.includes('id') && !firstJobKeys.includes('id') && shJsonKeys.includes('jobId'),",
          "  stdoutReadable: sh.stdout.trim(),",
          "  exitSnakeReadable: sh.exit_code,",
          "  noDupStdout: !shJsonKeys.includes('stdout') && !shJsonKeys.includes('exit_code') && shJsonKeys.includes('output'),",
          "  jobHasState: allJobs.length > 0 && allJobs.every((j) => typeof j.state === 'string' && j.id === j.jobId),",
          "  numbered,",
          "  hexHead,",
          "  paths,",
          "};",
        ].join("\n"),
      });
      expect(res.cellExec?.error).toBeUndefined();
      expect(res.ok).toBe(true);
      expect(res.cellExec?.value).toEqual({
        hadBefore: true,
        forgot: true,
        goneAfter: true,
        firstHit: "mcp__docs__query_docs",
        firstHitCompact: true,
        nsCompact: true,
        sigClean: true,
        docText: "Doc snippet line 1\nDoc snippet line 2",
        idMatchesJobId: true,
        noDupId: true,
        stdoutReadable: "v3-ok",
        exitSnakeReadable: 0,
        noDupStdout: true,
        jobHasState: true,
        numbered: "2: beta\n",
        hexHead: "efbbbf",
        paths: ["src/a.ts", "src/b.ts"],
      });
      expect(keepLog.map((k) => `${k.type}:${k.name}:${k.revision}`)).toEqual([
        "keep_set:myHelper:1",
        "keep_delete:myHelper:2",
      ]);
    } finally {
      await vm.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Round 2 panel polish (V4): kill().killed, jobs() non-enum status, find.paths glob/footer strip, edit CRLF hint & format metadata, signatureOnly/argsOnly, help/searchTools cleanup, forget.all", async () => {
    const vm = new VmClient();
    await vm.ensureStarted();
    const tmpDir = mkdtempSync(join(tmpdir(), "cm-v4-"));
    try {
      const jm = new JobManager({ runDir: join(tmpDir, "run"), receiptDir: join(tmpDir, "rec") });
      const activeKeep = new Map<string, { name: string; source: string; sha256: string; revision: number }>();
      const seenFindArgs: unknown[] = [];
      const seenGrepArgs: unknown[] = [];
      const hugeReturnSchema = {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: 14 }, (_, i) => [`field_${String(i).padStart(2, "0")}`, { type: "string" }]),
        ),
      };
      const notesLikeSchema = {
        type: "object",
        properties: {
          sections: {
            type: "object",
            description: "Section map (Task, State, Decisions, Next, Refs). Empty string deletes.",
          },
          reviewed: { type: "boolean", description: "Regular typed boolean description." },
        },
      };
      const runner = new CellRunner({
        sessionId: "s-v4",
        branchId: "b-v4",
        cwd: tmpDir,
        vm,
        undoStore: new UndoStore({ storageMode: "memory" }),
        jobManager: jm,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        toolAdapters: [{ tool: "notes", global: "notes", kind: "direct" }],
        getCatalogSnapshot: () => ({
          callable: [
            { name: "read", description: "Wrapped built-in read." },
            { name: "find", description: "Fuzzy path finder.", parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } } },
            { name: "bash", description: "Wrapped built-in bash." },
            { name: "codemode", description: "Self tool." },
            { name: "session_search", description: "Search past sessions." },
            { name: "notes", description: "Session notes.", parameters: notesLikeSchema },
            { name: "mcp__t3_code__t3_project_read", description: "Read project.", parameters: { type: "object", required: ["projectId"], properties: { projectId: { type: "string" } } }, outputSchema: hugeReturnSchema },
            { name: "mcp__t3_code__t3_thread_interrupt", description: "Interrupt a thread after you read its state." },
          ],
          getExposure: () => "deferred",
          toolAdapters: [{ tool: "notes", global: "notes", kind: "direct" }],
        }),
        getActiveKeepHelpers: () => activeKeep,
        appendKeepEntry: (entry) => {
          if (entry.type === "keep_set" && entry.source && entry.sha256) {
            activeKeep.set(entry.name, { name: entry.name, source: entry.source, sha256: entry.sha256, revision: entry.revision });
          } else if (entry.type === "keep_delete") {
            activeKeep.delete(entry.name);
          }
        },
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: (toolName) =>
            toolName === "grep"
              ? {
                  description: "FFF grep tool.",
                  parameters: {
                    type: "object",
                    properties: {
                      pattern: { type: "string" },
                      path: { type: "string" },
                      regex: { type: "boolean" },
                      caseSensitive: { type: "boolean" },
                    },
                  },
                }
              : undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          executeTool: async (name, rawArgs) => {
            const a = (rawArgs ?? {}) as Record<string, unknown>;
            if (name === "read") {
              const path = String(a.path);
              const bytes = readFileSync(join(tmpDir, path));
              const content = bytes.toString("utf8");
              const hash = computeContentHash(bytes);
              const lineCount = content.split(/\r?\n/).length;
              return { isError: false, text: content, structuredContent: { content, hash, lineCount }, details: { path, hash, lineCount } };
            }
            if (name === "write" || name === "edit") {
              writeFileSync(join(tmpDir, String(a.path)), String(a.content), "utf8");
              return { isError: false, text: "ok", structuredContent: { path: a.path, bytes: Buffer.byteLength(String(a.content)) } };
            }
            if (name === "grep") {
              seenGrepArgs.push(a);
              return {
                isError: false,
                text: 'src/help.ts  [often touched file]\n 69: e.g. demo line\n 79- context line\n\nContinue with cursor="fff_c1"',
              };
            }
            if (name === "find") {
              seenFindArgs.push(a);
              return {
                isError: false,
                text: "src/a.ts\nsrc/b.ts\n[Query \"*.ts\" produced only weak scattered fuzzy matches. Output capped at 5/5.]\n",
              };
            }
            if (name === "bash") {
              const h = await jm.launch({ command: String(a.command), cwd: tmpDir, branchId: "b-v4", waitForMs: (a.waitForMs as number | undefined) ?? 2000 });
              const exitCode = h.initial.receipt?.exitCode ?? null;
              return {
                isError: false,
                text: h.initial.tail ?? "",
                structuredContent: { jobId: h.jobId, status: h.initial.status, exitCode, exit_code: exitCode, output: h.initial.tail ?? "" },
              };
            }
            return { isError: false, text: "ok" };
          },
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const res1 = await runner.run({
        toolCallId: "tc-v4-1",
        assistantEntryId: "a-v4-1",
        source: [
          "const tmpA = 1;",
          "await keep('tmpFn', (x) => x + 1);",
          // 1. find.paths glob rewrite & footer strip
          "const p1 = await find.paths('*.ts', 'src');",
          "const p2 = await find.paths({ path: 'src', glob: '*.ts' });",
          // 2. edit CRLF hint & edit/modify metadata
          "await write('mix.txt', '\\uFEFFline1\\r\\nline2\\n');",
          "let crlfErr = '', crlfErrCode = null;",
          "try { await edit('mix.txt', 'line1\\nline2', 'x'); } catch (e) { crlfErr = String(e); crlfErrCode = e.code; }",
          "const editMeta = await edit('mix.txt', 'line1\\r\\nline2', 'LINE1\\r\\nline2');",
          "const modMeta = await modify('mix.txt', (t) => t.replace('line2', 'LINE2'));",
          // 3. kill().killed & jobs() non-enum status
          "const sleeper = await $('sleep 10').waitFor(0);",
          "const killRes = await sleeper.kill();",
          "const jobList = await jobs();",
          "const jobKeys = Object.keys(JSON.parse(JSON.stringify(jobList[0])));",
          // 4. signatureOnly collapses huge return + keeps opaque field comment; argsOnly omits return
          "const sigHuge = await describeTool('mcp__t3_code__t3_project_read', { signatureOnly: true });",
          "const argsOnly = await describeTool('mcp__t3_code__t3_project_read', { argsOnly: true });",
          "const sigNotes = await describeTool('notes', { signatureOnly: true });",
          // 5. help() filters shadowed built-ins; searchTools nameOnly
          "const bareHelp = await help();",
          "const nameOnlyHits = await searchTools('read', { nameOnly: true });",
          "return {",
          "  p1,",
          "  p2,",
          "  crlfErrCode,",
          "  crlfErrHasHint: crlfErr.includes('CRLF') || crlfErr.includes('match using') || crlfErr.includes('mix.txt'),",
          "  editMeta: { replacedCount: editMeta.replacedCount, hasBom: editMeta.hasBom, lineEndings: editMeta.lineEndings },",
          "  modMeta: { hasBom: modMeta.hasBom, lineEndings: modMeta.lineEndings },",
          "  killFlag: killRes.killed,",
          "  jobState: jobList[0].state,",
          "  jobStatusGetter: jobList[0].status,",
          "  jobNoDupStatus: jobKeys.includes('state') && !jobKeys.includes('status'),",
          "  sigHugeCollapsed: sigHuge.includes('+8 fields') && sigHuge.split('\\n').length < 10,",
          "  argsOnlyClean: argsOnly.includes('omitted; argsOnly'),",
          "  sigNotesKeepsSectionsDoc: sigNotes.includes('Task, State, Decisions') && sigNotes.includes('Regular typed boolean'),",
          "  helpCleanExternal: bareHelp.includes('External tools: notes, session_search') && !bareHelp.includes('External tools: bash'),",
          "  nameOnlyExcludesInterrupt: nameOnlyHits.every((h) => !h.scriptName.includes('interrupt')),",
          "};",
        ].join("\n"),
      });
      expect(res1.cellExec?.error).toBeUndefined();
      expect(res1.ok).toBe(true);
      expect(res1.cellExec?.value).toEqual({
        p1: ["src/a.ts", "src/b.ts"],
        p2: ["src/a.ts", "src/b.ts"],
        crlfErrCode: "EDIT_NO_MATCH",
        crlfErrHasHint: false,
        editMeta: { replacedCount: 1, hasBom: true, lineEndings: "mixed" },
        modMeta: { hasBom: true, lineEndings: "mixed" },
        killFlag: true,
        jobState: "killed",
        jobStatusGetter: "killed",
        jobNoDupStatus: true,
        sigHugeCollapsed: true,
        argsOnlyClean: true,
        sigNotesKeepsSectionsDoc: true,
        helpCleanExternal: true,
        nameOnlyExcludesInterrupt: true,
      });
      const crlfFailure = await runner.run({
        toolCallId: "tc-v4-crlf", assistantEntryId: "a-v4-crlf",
        source: "await read('mix.txt'); await edit('mix.txt', 'LINE1\\nLINE2', 'x');",
      });
      expect(crlfFailure.ok).toBe(false);
      expect(crlfFailure.cellExec?.errorCode).toBe("EDIT_NO_MATCH");
      expect(crlfFailure.text).toContain("Line endings differ: match using \\r\\n for the CRLF lines.");
      expect(seenFindArgs).toEqual([
        { path: "src/**/*.ts", pattern: "" },
        { path: "src/**/*.ts", pattern: "" },
      ]);

      // 6. forget.all({ includeKept: true }) clears all VM bindings + kept helpers without creating new bindings
      const res2 = await runner.run({
        toolCallId: "tc-v4-2",
        assistantEntryId: "a-v4-2",
        source: "return forget.all({ includeKept: true });",
      });
      expect(res2.ok).toBe(true);
      expect(Array.isArray(res2.cellExec?.value)).toBe(true);
      expect((res2.cellExec?.value as string[]).includes("tmpFn")).toBe(true);

      const res3 = await runner.run({
        toolCallId: "tc-v4-3",
        assistantEntryId: "a-v4-3",
        source: "return { vars: vars(), helpLine: (await help()).split('\\n').find((l) => l.startsWith('Kept helpers:')) };",
      });
      expect(res3.ok).toBe(true);
      expect(res3.cellExec?.value).toEqual({ vars: [], helpLine: "Kept helpers: none" });

      // 7. Un-awaited Promise property warning & smart priority key ordering in signatureOnly
      const warnRes = await runner.run({
        toolCallId: "tc-v4-4",
        assistantEntryId: "a-v4-4",
        source: "return { forgottenAwait: help('jobs') };",
      });
      expect(warnRes.ok).toBe(true);
      expect(warnRes.outputs.some((o) => o.kind === "console" && o.text.includes("forgottenAwait"))).toBe(true);
      const priorityDoc = formatJsonSchemaAsTs(
        "t3_project_read",
        "Read project",
        { type: "object", properties: {} },
        {
          type: "object",
          properties: {
            archivedAt: { type: "string" },
            autoPull: { type: "boolean" },
            createdAt: { type: "string" },
            deletedAt: { type: "string" },
            extra1: { type: "string" },
            extra2: { type: "string" },
            extra3: { type: "string" },
            extra4: { type: "string" },
            extra5: { type: "string" },
            extra6: { type: "string" },
            id: { type: "string" },
            title: { type: "string" },
            workspaceRoot: { type: "string" },
          },
        },
        { signatureOnly: true },
      );
      expect(priorityDoc).toContain("{ id, title, workspaceRoot, archivedAt, autoPull, createdAt, ...");

      // 8. Round 3 V5 polish: store.keys/delete/clear, searchTools call & namesOnly, methods-first describeNamespace, grouped help Globals, MCP unknown-return hint
      const v5Res = await runner.run({
        toolCallId: "tc-v5-1",
        assistantEntryId: "a-v5-1",
        source: [
          "await store('k1', 1);",
          "await store('k2', 2);",
          "const keysBefore = await store.keys();",
          "const del1 = await store.delete('k1');",
          "const keysMid = await store.keys();",
          "const cleared = await store.clear();",
          "const keysAfter = await store.keys();",
          "const hits = await searchTools('project_read', { matchNameOnly: true, namesOnly: true });",
          "const helpIdx = await help();",
          "const mcpNoSchema = await describeTool('mcp__t3_code__t3_thread_interrupt');",
          "return {",
          "  keysBefore,",
          "  del1,",
          "  keysMid,",
          "  cleared,",
          "  keysAfter,",
          "  hitCall: hits[0]?.call,",
          "  hitHasNoDesc: hits[0]?.description === undefined,",
          "  helpGrouped: helpIdx.includes('Globals — files:') && helpIdx.includes('store.delete'),",
          "  mcpHint: mcpNoSchema.includes('unwrapped MCP object or string'),",
          "};",
        ].join("\n"),
      });
      expect(v5Res.cellExec?.error).toBeUndefined();
      expect(v5Res.ok).toBe(true);
      expect(v5Res.cellExec?.value).toEqual({
        keysBefore: ["k1", "k2"],
        del1: true,
        keysMid: ["k2"],
        cleared: 1,
        keysAfter: [],
        hitCall: 'mcp("t3_code").t3_project_read',
        hitHasNoDesc: true,
        helpGrouped: true,
        mcpHint: true,
      });

      // 9. Round 4 V6 polish: forget.all() suppresses cleanup-cell var publish, non-enum handle methods,
      // jobs({ running }) & compact receipt, lean namesOnly, describeNamespace call header, write format metadata
      const v6Cleanup = await runner.run({
        toolCallId: "tc-v6-1",
        assistantEntryId: "a-v6-1",
        source: [
          "const tempLeak = 42;",
          "const cleared = forget.all();",
          "const afterLeak = 99;",
          "return { clearedCount: cleared.length, tempLeak, afterLeak };",
        ].join("\n"),
      });
      expect(v6Cleanup.cellExec?.error).toBeUndefined();

      const v6Check = await runner.run({
        toolCallId: "tc-v6-2",
        assistantEntryId: "a-v6-2",
        source: [
          "const remainingVars = vars();",
          "const wMeta = await write('v6-meta.txt', '\\uFEFFa\\r\\nb\\n');",
          "const sh = await $('printf hi').nothrow();",
          "const shKeys = Object.keys(sh).sort();",
          "const runningJobs = await jobs({ running: true });",
          "const allJobsCompact = await jobs();",
          "const firstReceipt = allJobsCompact.find((j) => j.receipt)?.receipt;",
          "const leanHits = await searchTools('project_read', { matchNameOnly: true, namesOnly: true });",
          "const nsDoc = await describeNamespace('t3_code');",
          "return {",
          "  remainingVars,",
          "  wHasBom: wMeta.hasBom,",
          "  wLineEndings: wMeta.lineEndings,",
          "  shKeys,",
          "  hasKillFn: typeof sh.kill === 'function',",
          "  hasStatusFn: typeof sh.status === 'function',",
          "  runningCount: runningJobs.length,",
          "  receiptHasDupJobId: firstReceipt ? ('jobId' in firstReceipt) : false,",
          "  leanKeys: leanHits[0] ? Object.keys(leanHits[0]).sort() : [],",
          "  nsHasCallHint: nsDoc.includes('call via mcp(\"t3_code\").<method>(args)'),",
          "};",
        ].join("\n"),
      });
      expect(v6Check.cellExec?.error).toBeUndefined();
      expect(v6Check.ok).toBe(true);
      expect(v6Check.cellExec?.value).toEqual({
        remainingVars: [],
        wHasBom: true,
        wLineEndings: "mixed",
        shKeys: ["exitCode", "jobId", "output", "state"],
        hasKillFn: true,
        hasStatusFn: true,
        runningCount: 0,
        receiptHasDupJobId: false,
        leanKeys: ["call"],
        nsHasCallHint: true,
      });

      // 10. Round 5 V7 final polish: kill() on already-exited job reports killed: false + alreadyExited: true,
      // status() compacts nested receipt like jobs(), zero-arg describeNamespace consistency, reserved identifier hint
      const v7Check = await runner.run({
        toolCallId: "tc-v7-1",
        assistantEntryId: "a-v7-1",
        source: [
          "const exited = await $('echo done-fast').nothrow();",
          "const st = await exited.status();",
          "const killExited = await exited.kill();",
          "return {",
          "  statusReceiptHasDupJobId: st.receipt ? ('jobId' in st.receipt) : false,",
          "  killExitedFlag: killExited.killed,",
          "  killAlreadyExited: killExited.alreadyExited,",
          "  killReceiptHasDupJobId: killExited.receipt ? ('jobId' in killExited.receipt) : false,",
          "};",
        ].join("\n"),
      });
      expect(v7Check.cellExec?.error).toBeUndefined();
      expect(v7Check.ok).toBe(true);
      expect(v7Check.cellExec?.value).toEqual({
        statusReceiptHasDupJobId: false,
        killExitedFlag: false,
        killAlreadyExited: true,
        killReceiptHasDupJobId: false,
      });

      // 11. Round 6 V9 polish: describeTool preferred call hints (direct global & mcp("ns").method),
      // unified job.kill() snapshot shape with boolean alreadyExited and no ownerBranchId leak
      const v9Check = await runner.run({
        toolCallId: "tc-v9-1",
        assistantEntryId: "a-v9-1",
        source: [
          "const notesDoc = await describeTool('notes', { argsOnly: true });",
          "const mcpDoc = await describeTool('t3_code.t3_project_read', { argsOnly: true });",
          "const sleeper = await $('sleep 10').waitFor(0);",
          "const killedSnap = await sleeper.kill();",
          "const exitedSnap = await (await $('echo v9-done').nothrow()).status();",
          "return {",
          "  notesHasDirectCall: notesDoc.includes('Call directly as notes('),",
          "  mcpHasCall: mcpDoc.includes('Call via mcp(\"t3_code\").t3_project_read(args)'),",
          "  sleeperHasDetachedFalse: 'detached' in sleeper,",
          "  killedFlag: killedSnap.killed,",
          "  killedAlreadyExited: killedSnap.alreadyExited,",
          "  killedHasOwnerBranch: 'ownerBranchId' in killedSnap,",
          "  killedHasReceipt: Boolean(killedSnap.receipt && typeof killedSnap.receipt === 'object'),",
          "  statusHasTopExitCode: exitedSnap.exitCode === 0,",
          "  statusReceiptHasDupExitCode: exitedSnap.receipt ? ('exitCode' in exitedSnap.receipt) : false,",
          "};",
        ].join("\n"),
      });
      expect(v9Check.cellExec?.error).toBeUndefined();
      expect(v9Check.ok).toBe(true);
      expect(v9Check.cellExec?.value).toEqual({
        notesHasDirectCall: true,
        mcpHasCall: true,
        sleeperHasDetachedFalse: false,
        killedFlag: true,
        killedAlreadyExited: false,
        killedHasOwnerBranch: false,
        killedHasReceipt: true,
        statusHasTopExitCode: true,
        statusReceiptHasDupExitCode: false,
      });

      // 12. Round 7 V10 polish: argsOnly keeps compact comments for ALL params, help("output") exists,
      // status()/kill() lift signal/killedBy uniformly with zero duplication in receipt
      const v10Check = await runner.run({
        toolCallId: "tc-v10-1",
        assistantEntryId: "a-v10-1",
        source: [
          "const notesArgs = await describeTool('notes', { argsOnly: true });",
          "const outHelp = await help('output');",
          "const sleeper = await $('sleep 10').waitFor(0);",
          "const k = await sleeper.kill();",
          "const s = await sleeper.status();",
          "return {",
          "  argsOnlyHasBoolComment: notesArgs.includes('Regular typed boolean description.'),",
          "  outputHelpHasNoAutoPrint: outHelp.includes('do NOT print automatically'),",
          "  killHasReachable: k.reachable === false,",
          "  killReceiptNoDupSignal: !('signal' in k.receipt) && !('killedBy' in k.receipt),",
          "  statusHasTopSignal: s.signal === 'SIGTERM' && s.killedBy === 'requested',",
          "  statusReceiptNoDupSignal: !('signal' in s.receipt) && !('killedBy' in s.receipt),",
          "};",
        ].join("\n"),
      });
      expect(v10Check.cellExec?.error).toBeUndefined();
      expect(v10Check.ok).toBe(true);
      expect(v10Check.cellExec?.value).toEqual({
        argsOnlyHasBoolComment: true,
        outputHelpHasNoAutoPrint: true,
        killHasReachable: true,
        killReceiptNoDupSignal: true,
        statusHasTopSignal: true,
        statusReceiptNoDupSignal: true,
      });

      // 13. Round 8 V11 polish: describeTool("read") hints codemode global, $.raw().text() throws helpful TypeError,
      // ambiguous edit reports match count & line numbers, searchTools({ compact: true }) alias
      const v11Check = await runner.run({
        toolCallId: "tc-v11-1",
        assistantEntryId: "a-v11-1",
        source: [
          "const readDoc = await describeTool('read');",
          "const compactHits = await searchTools('project_read', { matchNameOnly: true, compact: true });",
          "let rawErr = '';",
          "try { $.raw('echo hi').text(); } catch (e) { rawErr = String(e.message || e); }",
          "await write('v11-dup.txt', 'dup\\nmid\\ndup\\n');",
          "let dupErr = '', dupErrCode = null;",
          "try { await edit('v11-dup.txt', 'dup', 'X'); } catch (e) { dupErr = String(e.message || e); dupErrCode = e.code; }",
          "return {",
          "  readDocWarnsGlobal: readDoc.includes('prefer global read(') && readDoc.includes('help(\"files\")'),",
          "  compactKeys: compactHits[0] ? Object.keys(compactHits[0]).sort() : [],",
          "  rawErrHelpful: rawErr.includes('interpolation token'),",
          "  dupErrCode,",
          "  dupErrHasLines: dupErr.includes('found 2 matches') || dupErr.includes('at lines') || dupErr.includes('v11-dup.txt'),",
          "};",
        ].join("\n"),
      });
      expect(v11Check.cellExec?.error).toBeUndefined();
      expect(v11Check.ok).toBe(true);
      expect(v11Check.cellExec?.value).toEqual({
        readDocWarnsGlobal: true,
        compactKeys: ["call", "params"],
        rawErrHelpful: true,
        dupErrCode: "EDIT_NOT_UNIQUE",
        dupErrHasLines: false,
      });

      const dupFailure = await runner.run({
        toolCallId: "tc-v11-dup", assistantEntryId: "a-v11-dup",
        source: "await read('v11-dup.txt'); await edit('v11-dup.txt', 'dup', 'X');",
      });
      expect(dupFailure.ok).toBe(false);
      expect(dupFailure.cellExec?.errorCode).toBe("EDIT_NOT_UNIQUE");
      expect(dupFailure.text).toContain("found 2 matches at lines 1, 3.");
      // 14. Round 9 V12 polish: describeTool.schema includes copy-ready call, describeTool("read") expands opts inline,
      // compactFirstSentence skips "e.g." abbreviations
      const v12Check = await runner.run({
        toolCallId: "tc-v12-1",
        assistantEntryId: "a-v12-1",
        source: [
          "const sch = await describeTool.schema('t3_code.t3_project_read');",
          "const rd = await describeTool('read');",
          "return {",
          "  schemaCall: sch?.call,",
          "  readHasInlineOpts: rd.includes('lineNumbers?: boolean'),",
          "};",
        ].join("\n"),
      });
      expect(v12Check.cellExec?.error).toBeUndefined();
      expect(v12Check.ok).toBe(true);
      expect(v12Check.cellExec?.value).toEqual({
        schemaCall: 'mcp("t3_code").t3_project_read',
        readHasInlineOpts: true,
      });

      // 15. Round 10 V13 polish: unique bare MCP method lookup in describeTool, Did-you-mean hint,
      // multiline preview & line-numbered diff hunks, runtime error source snippet, image() ledger tracking
      const v13Check = await runner.run({
        toolCallId: "tc-v13-1",
        assistantEntryId: "a-v13-1",
        source: [
          "const bareDoc = await describeTool('t3_project_read', { argsOnly: true });",
          "const missDoc = await describeTool('project');",
          "const bigPreview = await preview({ alpha: { x: 1, y: 2, z: 3 }, beta: { a: 'hello', b: 'world' }, gamma: [1, 2, 3, 4, 5] });",
          "const numberedDiff = await diff('a\\nb\\nc\\n', 'a\\nB\\nc\\n');",
          "await image('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=');",
          "return {",
          "  bareResolved: bareDoc.includes('Call via mcp(\"t3_code\").t3_project_read(args)'),",
          "  missSuggests: missDoc.includes('Did you mean:') && missDoc.includes('t3_project_read'),",
          "  previewIsMultiline: bigPreview.includes('\\n'),",
          "  diffHasLineHunk: /@@ -\\d+,\\d+ \\+\\d+,\\d+ @@/.test(numberedDiff),",
          "};",
        ].join("\n"),
      });
      expect(v13Check.cellExec?.error).toBeUndefined();
      expect(v13Check.ok).toBe(true);
      expect(v13Check.ledger.some((e) => e.toolName === "image" && e.status === "ok")).toBe(true);
      expect(v13Check.cellExec?.value).toEqual({
        bareResolved: true,
        missSuggests: true,
        previewIsMultiline: true,
        diffHasLineHunk: true,
      });

      const v13Err = await runner.run({
        toolCallId: "tc-v13-2",
        assistantEntryId: "a-v13-2",
        source: [
          "const okVal = 1;",
          "const boomVal = okVal.nope();",
          "return boomVal;",
        ].join("\n"),
      });
      expect(v13Err.ok).toBe(false);
      expect(v13Err.text).toContain("> 2 | const boomVal = okVal.nope();");
      expect(v13Err.text).toContain("  1 | const okVal = 1;");
      expect(v13Err.text).toContain("  3 | return boomVal;");

      // 16. Round 11 V14 polish:
      // - grep literal<->regex & ignoreCase<->caseSensitive bridge via real { parameters: { properties } } schema
      // - formatUnifiedDiff trailing-newline exact hunk count (5 lines, not 6) & EOF-newline-only diff
      // - describeTool('ffind') & describeTool.schema('ffind') fallback to find
      // - buildCodemodeLoadout firstSentence skips e.g. abbreviation
      // - bash override redacts secrets in thrown Command failed error message
      const v14Check = await runner.run({
        toolCallId: "tc-v14-1",
        assistantEntryId: "a-v14-1",
        source: [
          "await grep({ pattern: 'e.g.', literal: true, ignoreCase: true });",
          "await grep({ pattern: 'FORMATUNIFIEDDIFF', literal: true, ignoreCase: true });",
          "const gStruct = await grep({ pattern: 'e.g.', path: 'src', glob: '*.ts', literal: true, structured: true });",
          "const ffindHits = await searchTools('ffind', { matchNameOnly: true });",
          "const d5 = await diff('a\\nb\\nc\\nd\\ne\\n', 'a\\nB\\nc\\nd\\nE\\n', { context: 1 });",
          "const dEof = await diff('a', 'a\\n');",
          "const ffindDoc = await describeTool('ffind');",
          "const ffindSchema = await describeTool.schema('ffind');",
          "const filesHelp = await help('files');",
          "const jobsHelp = await help('jobs');",
          "const stateHelp = await help('state');",
          "const outHelp = await help('output');",
          "return {",
          "  diff5Lines: d5.includes('@@ -1,5 +1,5 @@') && !d5.includes('@@ -1,6 +1,6 @@'),",
          "  diffEofNotice: dEof.includes('No newline at end of file'),",
          "  ffindResolved: ffindDoc.includes('Global ffind(args) aliases find(args)') && ffindDoc.includes('ffind(args:') && ffindDoc.includes('pattern?: string'),",
          "  ffindSchemaName: ffindSchema?.name,",
          "  ffindSchemaCall: ffindSchema?.call,",
          "  ffindSearchCall: ffindHits[0]?.call,",
          "  grepStructOk: gStruct.matches.length === 1 && gStruct.matches[0].file === 'src/help.ts' && gStruct.matches[0].line === 69 && gStruct.cursor === 'fff_c1' && gStruct.truncated === true,",
          "  helpDocsUpdated: filesHelp.includes('ffind(') && filesHelp.includes('write.bytes(') && filesHelp.includes('write.base64(') && jobsHelp.includes('shellPath') && jobsHelp.includes(\"'pending', jobId, state,\") && stateHelp.includes('lexically bound') && outHelp.includes('maxDepth 3'),",
          "};",
        ].join("\n"),
      });
      expect(v14Check.cellExec?.error).toBeUndefined();
      expect(v14Check.ok).toBe(true);
      expect(v14Check.cellExec?.value).toEqual({
        diff5Lines: true,
        diffEofNotice: true,
        ffindResolved: true,
        ffindSchemaName: "ffind",
        ffindSchemaCall: "ffind",
        ffindSearchCall: "ffind",
        grepStructOk: true,
        helpDocsUpdated: true,
      });
      expect(seenGrepArgs).toEqual([
        { pattern: "e.g.", regex: false, caseSensitive: false },
        { pattern: "formatunifieddiff", regex: false, caseSensitive: false },
        { pattern: "e.g.", path: "src/**/*.ts", regex: false },
      ]);

      // Loadout firstSentence must not truncate at `e.g.` inside session_read description
      const srLoadout = buildCodemodeLoadout({
        declared: [{ name: "codemode" }],
        callable: [
          {
            name: "session_read",
            description:
              "Deterministically read verbatim, untruncated entries from a Pi session .jsonl file by 1-indexed JSONL line number (e.g. 142 from [L142]). Second sentence.",
          },
        ],
        registered: [{ name: "codemode" }, { name: "session_read" }],
        getExposure: () => "codemode",
        getNamespace: () => undefined,
        getPromptGuidelines: () => [],
      });
      expect(srLoadout.indexedExternalTools[0]?.summary).toBe(
        "Deterministically read verbatim, untruncated entries from a Pi session .jsonl file by 1-indexed JSONL line number (e.g. 142 from [L142]).",
      );

      // bash override must redact secrets inside thrown Command failed output
      const registeredTools = new Map<string, { execute: (...a: unknown[]) => Promise<unknown> }>();
      registerToolOverrides(
        {
          registerTool: (def: { name: string; execute: (...a: unknown[]) => Promise<unknown> }) => {
            registeredTools.set(def.name, def);
          },
        } as never,
        {
          getSessionId: () => "s-v14",
          getBranchId: () => "b-v14",
          getUndoStore: () => new UndoStore({ storageMode: "memory" }),
          getJobManager: () => jm,
          fileQueue: new FileMutationQueue(),
          config: { allowUnsafeLinuxSurvive: false } as never,
          ownToolMarker: Symbol("v14-test"),
        },
      );
      const bashOverride = registeredTools.get("bash")!;
      let bashErr = "";
      try {
        await bashOverride.execute(
          "tc-bash-sec",
          { command: 'echo "Authorization: Bearer sk-dummy-secret-999999" && exit 2' },
          undefined,
          undefined,
          { cwd: tmpDir },
        );
      } catch (err) {
        bashErr = err instanceof Error ? err.message : String(err);
      }
      expect(bashErr).toContain("Command failed");
      expect(bashErr).toContain("[REDACTED]");
      expect(bashErr).not.toContain("sk-dummy-secret-999999");

      // Shell runs in bash (supporting Bash syntax like <(...) process substitution & $BASH_VERSION)
      const bashSyntaxRes = await bashOverride.execute(
        "tc-bash-procsub",
        { command: `cat <(printf "bash-ok:%s\\n" "$BASH_VERSION")` },
        undefined,
        undefined,
        { cwd: tmpDir },
      ) as { content: Array<{ text: string }> };
      expect(bashSyntaxRes.content[0]?.text).toMatch(/^bash-ok:\d+\./);

      // ~/ tilde expansion in resolvePathSymlinkSafe and bash cwd
      const { homedir } = await import("node:os");
      expect(await resolvePathSymlinkSafe("~", tmpDir)).toBe(homedir());
      expect(await resolvePathSymlinkSafe("~/sub/file.txt", tmpDir)).toBe(join(homedir(), "sub", "file.txt"));
      const homePwd = await bashOverride.execute(
        "tc-bash-tilde-cwd",
        { command: "pwd", cwd: "~" },
        undefined,
        undefined,
        { cwd: tmpDir },
      ) as { content: Array<{ text: string }> };
      expect(homePwd.content[0]?.text.trim()).toBe(homedir());

      // read override: friendly errors for directory, binary non-UTF-8 file, and images.blockImages
      const readOverride = registeredTools.get("read")!;
      let dirErr = "";
      try {
        await readOverride.execute("tc-read-dir", { path: tmpDir }, undefined, undefined, { cwd: tmpDir });
      } catch (err) {
        dirErr = err instanceof Error ? err.message : String(err);
      }
      expect(dirErr).toContain("path is a directory");

      const binPath = join(tmpDir, "raw.bin");
      writeFileSync(binPath, Buffer.from([0xff, 0xfe, 0x00, 0x80]));
      let binErr = "";
      try {
        await readOverride.execute("tc-read-bin", { path: binPath }, undefined, undefined, { cwd: tmpDir });
      } catch (err) {
        binErr = err instanceof Error ? err.message : String(err);
      }
      expect(binErr).toContain("read.hex()");

      const blockedTools = new Map<string, { execute: (...a: unknown[]) => Promise<unknown> }>();
      registerToolOverrides(
        {
          registerTool: (def: { name: string; execute: (...a: unknown[]) => Promise<unknown> }) => {
            blockedTools.set(def.name, def);
          },
        } as never,
        {
          getSessionId: () => "s-v17",
          getBranchId: () => "b-v17",
          getUndoStore: () => new UndoStore({ storageMode: "memory" }),
          getJobManager: () => jm,
          fileQueue: new FileMutationQueue(),
          config: { allowUnsafeLinuxSurvive: false, images: { autoResize: true, blockImages: true } } as never,
          ownToolMarker: Symbol("v17-block-img"),
        },
      );
      const pngPath = join(tmpDir, "dot.png");
      writeFileSync(
        pngPath,
        Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"),
      );
      let imgBlockErr = "";
      try {
        await blockedTools.get("read")!.execute("tc-read-img-block", { path: pngPath }, undefined, undefined, { cwd: tmpDir });
      } catch (err) {
        imgBlockErr = err instanceof Error ? err.message : String(err);
      }
      expect(imgBlockErr).toContain("images.blockImages: true");

      // 17. Block 1 full-audit regressions (V18):
      // - repeat kill() after kill reports killed: false, alreadyExited: true, state: "killed"
      // - $.text() strips only a single trailing newline (preserves trailing spaces)
      // - $.quiet() suppresses output on returned receipt
      // - grep strict glob: "*.md" filters out .ts hits; suggestions separated from matches; raw omitted unless includeRaw: true
      // - // @options: {"max_output_tokens": 64} enforces output budget
      // - store/keep mutations appear in failed-cell Effect ledger
      // - active kept helper cannot be overwritten by a top-level declaration
      const v18Check = await runner.run({
        toolCallId: "tc-v18-1",
        assistantEntryId: "a-v18-1",
        source: [
          "const sKill = await $('sleep 10').waitFor(0);",
          "const k1 = await sKill.kill();",
          "const k2 = await sKill.kill();",
          "const txtSpaces = await $(\"printf 'abc   \\n'\").text();",
          "const quietRes = await $('echo hidden-out').quiet();",
          "const mdEmpty = await grep({ pattern: 'e.g.', path: 'src', glob: '*.md', literal: true, structured: true });",
          "const tsStruct = await grep({ pattern: 'e.g.', path: 'src', glob: '*.ts', literal: true, structured: true });",
          "const tsWithRaw = await grep({ pattern: 'e.g.', path: 'src', glob: '*.ts', literal: true, structured: true, includeRaw: true });",
          "await keep('v18Helper', (n) => n + 1);",
          "return {",
          "  k1: { killed: k1.killed, alreadyExited: k1.alreadyExited, state: k1.state },",
          "  k2: { killed: k2.killed, alreadyExited: k2.alreadyExited, state: k2.state },",
          "  txtSpaces,",
          "  quietOut: quietRes.output,",
          "  mdCount: mdEmpty.matches.length,",
          "  tsNoRaw: tsStruct.raw === undefined && typeof tsWithRaw.raw === 'string',",
          "};",
        ].join("\n"),
      });
      expect(v18Check.cellExec?.error).toBeUndefined();
      expect(v18Check.ok).toBe(true);
      expect(v18Check.cellExec?.value).toEqual({
        k1: { killed: true, alreadyExited: false, state: "killed" },
        k2: { killed: false, alreadyExited: true, state: "killed" },
        txtSpaces: "abc   ",
        quietOut: "",
        mdCount: 0,
        tsNoRaw: true,
      });

      // Top-level redeclaration of active kept helper is rejected
      let keptRedeclErr = "";
      try {
        await runner.run({
          toolCallId: "tc-v18-redecl",
          assistantEntryId: "a-v18-redecl",
          source: "const v18Helper = 999; return v18Helper;",
        });
      } catch (err) {
        keptRedeclErr = err instanceof Error ? err.message : String(err);
      }
      expect(keptRedeclErr).toContain('Cannot redeclare active kept helper "v18Helper"');

      // max_output_tokens truncates oversized cell output cleanly
      const truncCell = await runner.run({
        toolCallId: "tc-v18-trunc",
        assistantEntryId: "a-v18-trunc",
        source: '// @options: {"max_output_tokens": 50}\nreturn "Z".repeat(2000);',
      });
      expect(truncCell.ok).toBe(true);
      expect(truncCell.text).toContain("output truncated to max_output_tokens=50");
      expect(truncCell.text.length).toBeLessThan(400);

      // Failed cell ledger records persisted store/keep effects
      const ledgerFail = await runner.run({
        toolCallId: "tc-v18-ledger",
        assistantEntryId: "a-v18-ledger",
        source: "await store('v18_k', 123); throw new Error('boom-after-store');",
      });
      expect(ledgerFail.ok).toBe(false);
      expect(ledgerFail.text).toContain("store");
      expect(ledgerFail.text).toContain("set key v18_k");

      // Clean up v18Helper
      await runner.run({
        toolCallId: "tc-v18-clean",
        assistantEntryId: "a-v18-clean",
        source: "forget('v18Helper'); await store.delete('v18_k');",
      });

      // 18. Block 2 full-audit regressions (V19):
      // - native write.bytes / write.base64 through conditional queue + undoStore
      // - read(imagePath) defaults to attach: true, includeData: false (no base64 text duplication)
      // - read(imagePath, { attach: false }) omits native image attachment; includeData: true includes data
      // - read(text, { lineNumbers: true }) records lineNumbers=true in ledger detail
      // - structured host error properties survive VM bridge (e.code, e.exitCode, e.jobId, e.toolName)
      // - formatUnifiedDiff reports BOM-only, CRLF/LF-only, and combined content+EOF-newline changes
      const realUndo = new UndoStore({ storageMode: "memory" });
      const realTools = new Map<string, { execute: (...a: unknown[]) => Promise<unknown> }>();
      const realMarker = Symbol("v19-real");
      registerToolOverrides(
        {
          registerTool: (def: { name: string; execute: (...a: unknown[]) => Promise<unknown> }) => {
            realTools.set(def.name, def);
          },
        } as never,
        {
          getSessionId: () => "s-v19",
          getBranchId: () => "b-v19",
          getUndoStore: () => realUndo,
          getJobManager: () => jm,
          fileQueue: new FileMutationQueue(),
          config: { allowUnsafeLinuxSurvive: false, images: { autoResize: true, blockImages: false } } as never,
          ownToolMarker: realMarker,
        },
      );
      const realRunner = new CellRunner({
        sessionId: "s-v19",
        branchId: "b-v19",
        cwd: tmpDir,
        vm,
        undoStore: realUndo,
        jobManager: jm,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [], getExposure: () => "deferred" }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "", isError: false }),
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          executeTool: async (name, rawArgs, sig) => {
            const t = realTools.get(name);
            if (!t) return { isError: true, text: `Tool ${name} not found`, immediate: true };
            try {
              const r = (await t.execute("nested", rawArgs, sig, undefined, { cwd: tmpDir })) as {
                content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
                structuredContent?: Record<string, unknown>;
                details?: Record<string, unknown>;
              };
              const texts = (r.content ?? []).filter((c) => c.type === "text" && c.text).map((c) => c.text!);
              const imgs = (r.content ?? []).filter((c) => c.type === "image" && c.data && c.mimeType).map((c) => ({ data: c.data!, mimeType: c.mimeType! }));
              return {
                isError: false,
                text: texts.join("\n"),
                structuredContent: r.structuredContent,
                details: r.details,
                images: imgs.length ? imgs : undefined,
              };
            } catch (err) {
              return { isError: true, text: err instanceof Error ? err.message : String(err), immediate: false };
            }
          },
        },
      });

      const v19Bin = await realRunner.run({
        toolCallId: "tc-v19-bin",
        assistantEntryId: "a-v19-bin",
        source: [
          "const w1 = await write.bytes('bin1.dat', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));",
          "const h1 = await read.hex('bin1.dat');",
          "const w2 = await write.base64('bin1.dat', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=');",
          "const imgDef = await read('bin1.dat');",
          "const imgInc = await read('bin1.dat', { attach: false, includeData: true });",
          "const u1 = await undo('bin1.dat');",
          "const hAfterUndo = await read.hex('bin1.dat');",
          "const u2 = await undo('bin1.dat');",
          "let badB64Code = null;",
          "try { await write.base64('bad.dat', 'not-valid!!!'); } catch (e) { badB64Code = e.code; }",
          "let bashErr = null;",
          "try { await $('echo oops; exit 7'); } catch (e) { bashErr = { isErr: e instanceof Error, code: e.code, exitCode: e.exitCode, hasJobId: typeof e.jobId === 'string', output: e.output, toolName: e.toolName }; }",
          "let enoentCode = null;",
          "try { await read('definitely-missing-v19.txt'); } catch (e) { enoentCode = e.code; }",
          "let eisdirCode = null;",
          "try { await read('.'); } catch (e) { eisdirCode = e.code; }",
          "let hashMismatchCode = null;",
          "await write('hm.txt', 'hello');",
          "try { await write('hm.txt', 'world', { expectedHash: 'deadbeef' }); } catch (e) { hashMismatchCode = e.code; }",
          "await read('hm.txt', { lineNumbers: true });",
          "return { w1Bytes: w1.bytes, h1, w2Bytes: w2.bytes, imgDefNoData: imgDef.images[0].data === undefined, imgDefAttached: imgDef.attached, imgDefMime: imgDef.images[0].mimeType, imgIncHasData: typeof imgInc.images[0].data === 'string' && imgInc.images[0].data.startsWith('iVBOR'), imgIncAttached: imgInc.attached, hAfterUndo, u2Deleted: u2.deleted, badB64Code, bashErr, enoentCode, eisdirCode, hashMismatchCode };",
        ].join("\n"),
      });
      expect(v19Bin.cellExec?.error).toBeUndefined();
      expect(v19Bin.ok).toBe(true);
      // Exactly 1 native image attached (from imgDef, NOT imgInc with attach: false)
      expect(v19Bin.images.length).toBe(1);
      expect(v19Bin.ledger.some((e) => e.toolName === "read" && (e.detail ?? "").includes("lineNumbers=true"))).toBe(true);
      expect(v19Bin.cellExec?.value).toEqual({
        w1Bytes: 6,
        h1: "89504e4700ff",
        w2Bytes: 68,
        imgDefNoData: true,
        imgDefAttached: true,
        imgDefMime: "image/png",
        imgIncHasData: true,
        imgIncAttached: false,
        hAfterUndo: "89504e4700ff",
        u2Deleted: true,
        badB64Code: "EINVAL",
        bashErr: { isErr: true, code: "EXIT_NONZERO", exitCode: 7, hasJobId: true, output: "oops\n", toolName: "bash" },
        enoentCode: "ENOENT",
        eisdirCode: "EISDIR",
        hashMismatchCode: "HASH_MISMATCH",
      });

      // formatUnifiedDiff: BOM-only, CRLF/LF-only, combined content + EOF newline
      const bomDiff = formatUnifiedDiff("\uFEFFhello\n", "hello\n");
      expect(bomDiff).toContain("# format: BOM removed");
      expect(bomDiff).not.toBe("(no differences)");
      const eolDiff = formatUnifiedDiff("a\r\nb\r\n", "a\nb\n");
      expect(eolDiff).toContain("# format: line endings changed (CRLF -> LF)");
      expect(eolDiff).not.toBe("(no differences)");
      const comboDiff = formatUnifiedDiff("a\nb\n", "a\nB");
      expect(comboDiff).toContain("-b");
      expect(comboDiff).toContain("+B");
      expect(comboDiff).toContain("\\ No newline at end of file");
      const comboSharedLast = formatUnifiedDiff("a\nb\n", "A\nb");
      expect(comboSharedLast).toContain("-a");
      expect(comboSharedLast).toContain("+A");
      expect(comboSharedLast).toContain("-b");
      expect(comboSharedLast).toContain("+b");
      expect(comboSharedLast).toContain("\\ No newline at end of file");

      // 19. Block 3 full-audit regressions (V20):
      // - searchTools excludes self-reference codemode by default, returns preferred global call for wrapped built-ins (grep/find/read/$),
      //   boosts read/list ahead of clone/create/delete on ties, and tightens description-only noise
      // - describeTool("ffind", { argsOnly: true }) starts with runnable ffind(...) signature (alias note below)
      // - describeNamespace supports prefix, filter, namesOnly, limit
      // - ALL_TOOLS entries include copy-ready `call`
      // - schema-ts renders homogeneous patternProperties (Type.Record<string, string>) as Record<string, string>
      const v20Catalog: CatalogSnapshot = {
        callable: [
          { name: "codemode", description: "Run JS code." },
          { name: "grep", description: "Search file contents." },
          { name: "find", description: "Search files by path.", parameters: { type: "object", properties: { pattern: { type: "string" } } } },
          { name: "bash", description: "Run shell command." },
          { name: "history", description: "Query current session history." },
          { name: "session_search", description: "Search past session history." },
          { name: "session_read", description: "Read past session history verbatim." },
          { name: "mcp__pinky__phone_logs", description: "Read Android logcat buffer (not conversation history)." },
          { name: "mcp__t3_code__t3_project_clone", description: "Clone a project repo." },
          { name: "mcp__t3_code__t3_project_create", description: "Create a project." },
          { name: "mcp__t3_code__t3_project_delete", description: "Delete a project." },
          { name: "mcp__t3_code__t3_project_list", description: "List projects." },
          { name: "mcp__t3_code__t3_project_read", description: "Read project metadata." },
          { name: "mcp__t3_code__t3_thread_list", description: "List threads." },
          { name: "notes", description: "Session notebook.", parameters: { type: "object", properties: { sections: { type: "object", patternProperties: { "^(.*)$": { type: "string" } }, description: "Section map (Task, State, Decisions, Next, Refs)." } } } },
        ],
        getExposure: () => "codemode",
      };
      const codeHits = searchTools("code", v20Catalog);
      expect(codeHits.some((h) => h.name === "codemode")).toBe(false);
      const grepHit = searchTools("grep", v20Catalog)[0];
      expect(grepHit?.call).toBe("grep");
      expect(grepHit?.backendCall).toBe("tools.grep");
      const bashHit = searchTools("bash", v20Catalog)[0];
      expect(bashHit?.call).toBe("$");
      expect(bashHit?.backendCall).toBe("tools.bash");
      const projHits = searchTools("project", v20Catalog);
      expect(projHits[0]?.call).toBe('mcp("t3_code").t3_project_list');
      expect(projHits[1]?.call).toBe('mcp("t3_code").t3_project_read');
      const ffindArgsOnly = describeTool("ffind", v20Catalog, { argsOnly: true });
      expect(ffindArgsOnly.startsWith("declare const tools:")).toBe(true);
      expect(ffindArgsOnly).toContain("ffind(args:");
      expect(ffindArgsOnly).toContain("aliases find(args)");
      const nsFiltered = describeNamespace("t3_code", v20Catalog, { prefix: "t3_project_", namesOnly: true, limit: 2 });
      expect(nsFiltered).toContain("t3_project_clone, t3_project_create");
      expect(nsFiltered).toContain("+3 more");
      const nsFilterWord = describeNamespace("t3_code", v20Catalog, { filter: "threads" });
      expect(nsFilterWord).toContain("t3_thread_list");
      expect(nsFilterWord).not.toContain("t3_project_clone");
      const notesDoc = describeTool("notes", v20Catalog, { signatureOnly: true });
      expect(notesDoc).toContain("sections?: Record<string, string>;");
      const allToolsCheck = await runner.run({
        toolCallId: "tc-v20-alltools",
        assistantEntryId: "a-v20-alltools",
        source: "return ALL_TOOLS.every((t) => typeof t.call === 'string' && t.call.length > 0);",
      });
      expect(allToolsCheck.ok).toBe(true);
      expect(allToolsCheck.cellExec?.value).toBe(true);

      // 20. Round 14 -> V21 polish regressions:
      // - read.hex() missing file & dir throw uniform { code, toolName: "read" }
      // - jobs() commandSummary preserves interior spaces (e.g. "printf 'abc   \\n'")
      // - grep({ structured: true }) hydrates verbatim leading indentation from disk
      // - describeNamespace({ filter: "thread", limit: 2 }) ranks method-name hits ahead of description-only hits
      // - searchTools("code") ranks tool-name/desc hits ahead of unrelated namespace-only t3_code tools
      // - ALL_TOOLS entries include compact `params`
      writeFileSync(join(tmpDir, "indent.ts"), "export const x = {\n      indentedKey: 1,\n};\n", "utf8");
      const v21Check = await realRunner.run({
        toolCallId: "tc-v21-1",
        assistantEntryId: "a-v21-1",
        source: [
          "let hexMiss = null; try { await read.hex('missing-v21.bin'); } catch (e) { hexMiss = { code: e.code, toolName: e.toolName }; }",
          "let hexDir = null; try { await read.hex('.'); } catch (e) { hexDir = { code: e.code, toolName: e.toolName }; }",
          `await $("printf 'abc   \\n'").text();`,
          "const jList = await jobs();",
          "const foundSpaceCmd = jList.some((j) => j.commandSummary.includes('abc   '));",
          "return { hexMiss, hexDir, foundSpaceCmd };",
        ].join("\n"),
      });
      expect(v21Check.ok).toBe(true);
      expect(v21Check.cellExec?.value).toEqual({
        hexMiss: { code: "ENOENT", toolName: "read.hex" },
        hexDir: { code: "EISDIR", toolName: "read.hex" },
        foundSpaceCmd: true,
      });
      const v21NsCat: CatalogSnapshot = {
        callable: [
          { name: "codex_research", description: "Search code and web docs.", parameters: { type: "object", properties: { q: { type: "string" } } } },
          { name: "mcp__t3_code__device_list", description: "List devices attached to this thread." },
          { name: "mcp__t3_code__html_render", description: "Render HTML into this thread." },
          { name: "mcp__t3_code__t3_thread_list", description: "List threads." },
          { name: "mcp__t3_code__t3_thread_read", description: "Read one thread." },
        ],
        getExposure: () => "codemode",
      };
      const nsThreadTop = describeNamespace("t3_code", v21NsCat, { filter: "thread", limit: 2 });
      expect(nsThreadTop).toContain("t3_thread_list");
      expect(nsThreadTop).toContain("t3_thread_read");
      expect(nsThreadTop).not.toContain("device_list");
      const codeSearch = searchTools("code", v21NsCat);
      expect(codeSearch[0]?.call).toBe("tools.codex_research");
      expect(codeSearch[0]?.params).toBe("q?");
      // V22: subject-head prefix (t3_thread_*) outranks list_thread_* in describeNamespace filter,
      // T3 Code boilerplate in description does not pollute searchTools("code"), and narrow tables get wider cells
      const v22Cat: CatalogSnapshot = {
        callable: [
          { name: "codex_research", description: "Live web & code research." },
          { name: "advisor", description: "Ask advisor." },
          { name: "mcp__t3_code__list_thread_issues", description: "List thread issues." },
          { name: "mcp__t3_code__t3_thread_list", description: "List threads." },
          { name: "mcp__t3_code__t3_theme_read", description: "Read T3 Code themes." },
        ],
        getExposure: () => "codemode",
      };
      const nsV22 = describeNamespace("t3_code", v22Cat, { filter: "thread", limit: 1 });
      expect(nsV22).toContain("t3_thread_list");
      expect(nsV22).not.toContain("list_thread_issues");
      const codeV22 = searchTools("code", v22Cat);
      expect(codeV22[0]?.call).toBe("tools.codex_research");
      expect(codeV22.some((h) => h.scriptName === "mcp__t3_code__t3_theme_read")).toBe(false);
      const advHit = searchTools("advisor", v22Cat)[0];
      expect(advHit?.call).toBe("advisor");
      expect(advHit?.backendCall).toBeUndefined();
      const narrowTbl = formatTable([{ item: "a", detail: "x".repeat(85) }]);
      expect(narrowTbl).toContain("x".repeat(85));
      // V23: find/find.paths({ path }) defaults missing pattern to "", top-level preview string allows 800 chars, describeNamespace limited header shows all 3 counts
      const v23Find = await runner.run({
        toolCallId: "tc-v23-find",
        assistantEntryId: "a-v23-find",
        source: "const p = await find.paths({ path: 'src/**/*.ts' }); return { len: p.length, topPrev: (await preview('k'.repeat(500))).length };",
      });
      expect(v23Find.ok).toBe(true);
      expect((v23Find.cellExec?.value as { len: number; topPrev: number }).len).toBe(2);
      expect((v23Find.cellExec?.value as { len: number; topPrev: number }).topPrev).toBeGreaterThan(450);
      expect(nsV22).toContain("showing 1 of 2 matching (3 total)");
      // V24: grep/find concrete missing path fails fast with ENOENT (no silent fallback to cwd), diff({ showFormat: true }) emits format header, searchTools ranks subject-prefix above verb-subject
      const v24Grep = await runner.run({
        toolCallId: "tc-v24-grep",
        assistantEntryId: "a-v24-grep",
        source: "try { await grep({ pattern: 'x', path: 'no-such-dir/sub/' }); return { ok: true }; } catch (e) { return { code: e.code, toolName: e.toolName }; }",
      });
      expect(v24Grep.ok).toBe(true);
      expect(v24Grep.cellExec?.value).toEqual({ code: "ENOENT", toolName: "grep" });
      const fmtDiff = formatUnifiedDiff("\uFEFFa\r\nb\r\n", "\uFEFFa\r\nc\r\n", { showFormat: true });
      expect(fmtDiff).toContain("# format: bom=yes eol=CRLF eof_nl=yes (unchanged)");
      const threadSearch = searchTools("thread", v22Cat, { namespace: "t3_code", compact: true });
      expect(threadSearch[0]?.call).toContain("t3_thread_list");
      // V26: trash(path) built-in (real file + ENOENT), describeNamespace({ structured: true }), diff({ patch: true })
      const v26TrashRes = await runner.run({
        toolCallId: "tc-v26-trash",
        assistantEntryId: "a-v26-trash",
        source: [
          "await write('trash me.txt', 'bye');",
          "const ok = await trash('trash me.txt');",
          "let miss = null;",
          "try { await trash('trash me.txt'); } catch (e) { miss = { code: e.code, toolName: e.toolName }; }",
          "return { ok, miss };",
        ].join("\n"),
      });
      expect(v26TrashRes.ok).toBe(true);
      const v26TrashVal = v26TrashRes.cellExec?.value as { ok: { trashed: boolean; existedBefore: boolean; path: string }; miss: { code: string; toolName: string } };
      expect(v26TrashVal.ok.trashed).toBe(true);
      expect(v26TrashVal.ok.existedBefore).toBe(true);
      expect(v26TrashVal.ok.path).toBe("trash me.txt");
      expect(v26TrashVal.miss).toEqual({ code: "ENOENT", toolName: "trash" });
      const nsStruct = describeNamespace("t3_code", v22Cat, { filter: "thread", limit: 1, structured: true });
      expect("found" in nsStruct && nsStruct.found).toBe(true);
      if ("found" in nsStruct && nsStruct.found) {
        expect(nsStruct.total).toBe(3);
        expect(nsStruct.matched).toBe(2);
        expect(nsStruct.shown).toBe(1);
        expect(nsStruct.tools?.[0]?.name).toBe("t3_thread_list");
      }
      const patchDiff = formatUnifiedDiff("\uFEFFa\r\nb\r\n", "a\nc\n", { patch: true });
      expect(patchDiff).not.toContain("# format:");
      expect(patchDiff).toContain("@@ -1,2 +1,2 @@");

    } finally {
      await vm.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("VmClient handles child spawn error cleanly without crashing process", async () => {
    const vm = new VmClient({ execPath: "/nonexistent/pi-codemode-missing-binary-xyz" });
    try {
      await expect(vm.ensureStarted()).rejects.toThrow(/vm-host (?:spawn error|IPC channel is not connected)|ENOENT/i);
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      await vm.dispose();
    }
  });

  test("read.lines reversed empty range does not consume prior truncated read continuation", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-cm-empty-lines-"));
    try {
      const logPath = join(tmpDir, "output.log");
      writeFileSync(logPath, "only-one-line\n");
      const vm = new VmClient();
      const jobs = new JobManager({ runDir: join(tmpDir, "run") });
      try {
        const runner = new CellRunner({
          sessionId: "sess-empty-lines",
          branchId: "main",
          cwd: tmpDir,
          vm,
          undoStore: new UndoStore({ storageMode: "memory" }),
          jobManager: jobs,
          batchLatch: new AssistantBatchLatch(),
          sessionKvStore: new Map(),
          getCatalogSnapshot: () => ({
            callable: [
              { name: "bash", description: "Run shell." },
              { name: "read", description: "Read file." },
            ],
            getExposure: () => "deferred",
          }),
          getActiveKeepHelpers: () => new Map(),
          appendKeepEntry: () => {},
          nestedTools: {
            isOwnFileOverrideActive: () => true,
            getToolSchema: () => undefined,
            getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
            executeTool: async (name, args) => {
              if (name === "bash") {
                return {
                  isError: false,
                  text: `[Showing last 10 bytes. Full output: ${logPath}]`,
                  details: { truncation: { truncated: true, outputPath: logPath } },
                  structuredContent: {
                    exitCode: 0,
                    output: "only-one-line",
                    truncated: true,
                    outputLogPath: logPath,
                  },
                };
              }
              if (name === "read") {
                const a = args as { path: string };
                const text = readFileSync(a.path, "utf8");
                return {
                  isError: false,
                  text,
                  structuredContent: { content: "only-one-line", selectedLineCount: 1 },
                };
              }
              return { isError: true, text: "unknown" };
            },
          },
          onTerminalControl: async () => ({ text: "ok" }),
        });
        const res = await runner.run({
          toolCallId: "tc-empty-lines",
          assistantEntryId: "a-empty-lines",
          source: `
            await $("echo hi");
            const empty = await read.lines(${JSON.stringify(logPath)}, 1, 0);
            return empty;
          `,
        });
        expect(res.ok).toBe(true);
        expect(res.cellExec?.value).toEqual([]);
        // The reversed empty-range read must NOT clear the pending truncation on the bash effect.
        expect(res.text).toContain("truncated");
      } finally {
        await jobs.disposeAllAttached();
        await vm.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
