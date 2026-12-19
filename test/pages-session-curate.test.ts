import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiCodemodeExtension } from "../src/index.ts";
import {
  buildAdapterBindingsPayload,
  buildCodemodeLoadout,
  describeTool,
  help,
  mapAdapterArgs,
  parseToolAdapters,
} from "../src/catalog/index.ts";
import { PageStore,
  type PageReadOpts, collectHandedOffPageIds } from "../src/continuity/page-store.ts";
import { collectHiddenEntryIds } from "../src/continuity/branch-helpers.ts";
import { AssistantBatchLatch, CellRunner, type NestedToolExecutor } from "../src/execution/index.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

const root = mkdtempSync(join(tmpdir(), "pi-cm-compat-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("L2 PageStore (@pN) & thin generic extension compatibility layer", () => {
  test("default reads preserve every separator, UTF-16 length and visibility check", () => {
    const store = new PageStore(join(root, "default-read"));
    for (const text of ["", "\r", "a\r\nb\nc\r\n", "😀\r中\n", "a".repeat(1_048_577)]) {
      const page = store.put(text, { sourceEntryId: "src", truncatedUpstream: true });
      expect(store.read(page.id)).toEqual(store.read(page.id, {}));
      expect(() => store.read(page.id, undefined, null, new Set(["src"]))).toThrow(/not visible/);
    }
  });

  test("PageStore persists text/json pages, slices/greps losslessly, pins, and honors generic handedOffPageIds + context_edit(null)", () => {
    const store = new PageStore(join(root, "pages-1"));
    const m1 = store.put({ items: [1, 2, 3], tag: "P2_JSON_OK" }, { label: "payload", sourceCallId: "tc-1" });
    expect(m1.id).toBe("p1");
    expect(m1.ref).toBe("@p1");
    store.bindSourceEntry("tc-1", "e-1");

    const bigText = Array.from({ length: 300 }, (_, i) => `line-${i + 1}: ${i === 250 ? "NEEDLE_251" : "filler"}`).join("\n");
    const m2 = store.put(bigText, { label: "logs", sourceEntryId: "e-2", truncatedUpstream: true });
    expect(m2.id).toBe("p2");

    // R5 #2 regression: backfillSourceEntriesFromEntries binds unbound pages via details.pageId/pageIds
    const mUnbound = store.put("BACKFILL_OK", { label: "unbound" });
    store.backfillSourceEntriesFromEntries([
      { id: "e-backfill", type: "message", message: { role: "toolResult", details: { pageIds: [mUnbound.id] } } },
    ]);
    expect(store.read(mUnbound.id, {}, new Set(["e-backfill"]), new Set()).text).toBe("BACKFILL_OK");
    expect(() => store.read(mUnbound.id, {}, new Set(["e-other"]), new Set())).toThrow(/not found or not visible/i);

    const rJson = store.read("@p1", { json: true }, new Set(["e-1", "e-2"]));
    expect((rJson.json as { tag: string }).tag).toBe("P2_JSON_OK");
    const rGrep = store.read("p2", { grep: "NEEDLE_251" }, new Set(["e-1", "e-2"]));
    expect(rGrep.matches).toEqual([{ line: 251, text: "line-251: NEEDLE_251" }]);
    expect(rGrep.truncatedUpstream).toBe(true);
    expect(rGrep.truncated).toBe(false);
    expect(rGrep.offset).toBeUndefined();

    // 1-based line paging aligned with read() & acm.read(), plus lineNumbers
    const rLine = store.read("p2", { offset: 250, limit: 3, lineNumbers: true }, new Set(["e-1", "e-2"]));
    expect(rLine.offset).toBe(250);
    expect(rLine.returnedLines).toBe(3);
    expect(rLine.totalLines).toBe(300);
    expect(rLine.truncated).toBe(true);
    expect(rLine.next).toEqual({ offset: 253, limit: 3, lineNumbers: true });
    expect(rLine.text).toBe("250: line-250: filler\n251: line-251: NEEDLE_251\n252: line-252: filler");

    // Reject 0 / negative / non-integer offset and incompatible mode options
    expect(() => store.read("p2", { offset: 0 }, new Set(["e-1", "e-2"]))).toThrow(/1-based line/i);
    expect(() => store.read("p2", { offset: -1 }, new Set(["e-1", "e-2"]))).toThrow(/integer >= 1/i);
    expect(() => store.read("p2", { offset: 1.5 }, new Set(["e-1", "e-2"]))).toThrow(/integer >= 1/i);
    expect(() => store.read("@p1", { json: true, offset: 1 }, new Set(["e-1", "e-2"]))).toThrow(/cannot be combined/i);
    expect(() => store.read("p2", { grep: "line", offset: 1 }, new Set(["e-1", "e-2"]))).toThrow(/cannot be combined/i);
    expect(() => store.read("p2", { grep: "line", literal: true, regex: true }, new Set(["e-1", "e-2"]))).toThrow(/conflicting/i);
    expect(() => store.read("p2", { grep: "line", ignoreCase: true, caseSensitive: true }, new Set(["e-1", "e-2"]))).toThrow(/conflicting/i);

    // Grep caseSensitive / literal / full matches with no artificial limit or 400-char line clip
    const rCaseHit = store.read("p2", { grep: "needle_251", caseSensitive: true }, new Set(["e-1", "e-2"]));
    expect(rCaseHit.matches).toEqual([]);
    expect(() => store.read("p2", { grep: "filler", limit: 2 }, new Set(["e-1", "e-2"]))).toThrow(/cannot be combined.*limit/i);
    expect(() => store.read("p2", { grep: "(a+)+$", regex: true }, new Set(["e-1", "e-2"]))).toThrow(/unsafe nested quantifier/i);
    const rAllFiller = store.read("p2", { grep: "filler" }, new Set(["e-1", "e-2"]));
    expect(rAllFiller.matches!.length).toBeGreaterThan(200);
    expect(rAllFiller.truncated).toBe(false);
    const longLineText = `LONG_NEEDLE_${"z".repeat(600)}_END`;
    const mLong = store.put(longLineText, { label: "long-line", sourceEntryId: "e-1" });
    const rLongGrep = store.read(mLong.id, { grep: "LONG_NEEDLE_" }, new Set(["e-1"]));
    expect(rLongGrep.matches).toEqual([{ line: 1, text: longLineText }]);

    // Default page() returns full page (>2000 lines and >100k chars) untruncated up to 1 MiB,
    // while explicit maxChars still reassembles losslessly by following res.next
    const manyLines = Array.from({ length: 2_500 }, (_, i) => `row-${i + 1}`).join("\n");
    const mMany = store.put(manyLines, { label: "many-lines", sourceEntryId: "e-1" });
    const rManyFull = store.read(mMany.id, {}, new Set(["e-1"]));
    expect(rManyFull.truncated).toBe(false);
    expect(rManyFull.returnedLines).toBe(2_500);
    expect(rManyFull.text).toBe(manyLines);

    const bigOneLineJson = JSON.stringify({ rows: Array.from({ length: 1200 }, (_, i) => ({ id: i, val: "payload_" + i })) });
    expect(bigOneLineJson.includes("\n")).toBe(false);
    expect(bigOneLineJson.length).toBeGreaterThan(25_000);
    const mBig = store.put(bigOneLineJson, { label: "minified", sourceEntryId: "e-1" });
    const rBigFull = store.read(mBig.id, {}, new Set(["e-1"]));
    expect(rBigFull.truncated).toBe(false);
    expect(rBigFull.text).toBe(bigOneLineJson);

    let assembled = "";
    let cursor: { offset: number; limit?: number; charOffset?: number } | undefined = undefined;
    let chunks = 0;
    while (true) {
      const res = store.read(mBig.id, { ...(cursor ?? {}), maxChars: 10_000 }, new Set(["e-1"]));
      assembled += res.text ?? "";
      chunks++;
      if (!res.truncated) {
        expect(res.next).toBeUndefined();
        break;
      }
      expect(res.next).toBeDefined();
      cursor = res.next;
      expect(chunks).toBeLessThan(10);
    }
    expect(chunks).toBeGreaterThanOrEqual(3);
    expect(assembled).toBe(bigOneLineJson);

    // >1 MiB page hits default 1 MiB guardrail; maxChars: 0 returns unlimited
    const over1MiB = "Q".repeat(1_050_000);
    const mHuge = store.put(over1MiB, { label: "huge", sourceEntryId: "e-1" });
    const rHugeDefault = store.read(mHuge.id, {}, new Set(["e-1"]));
    expect(rHugeDefault.truncated).toBe(true);
    expect(rHugeDefault.returnedChars).toBeLessThanOrEqual(1_048_576);
    expect(rHugeDefault.next?.charOffset).toBe(rHugeDefault.returnedChars);
    const rHugeUnlim = store.read(mHuge.id, { maxChars: 0 }, new Set(["e-1"]));
    expect(rHugeUnlim.truncated).toBe(false);
    expect(rHugeUnlim.returnedChars).toBe(1_050_000);

    // CRLF and trailing empty line preserved across line boundaries
    const mCrlf = store.put("alpha\r\nbeta\r\n", { label: "crlf", sourceEntryId: "e-1" });
    const rCrlf1 = store.read(mCrlf.id, { offset: 1, limit: 2 }, new Set(["e-1"]));
    expect(rCrlf1.totalLines).toBe(3);
    expect(rCrlf1.text).toBe("alpha\r\nbeta");
    expect(rCrlf1.next).toEqual({ offset: 3, limit: 2 });
    const rCrlf2 = store.read(mCrlf.id, rCrlf1.next!, new Set(["e-1"]));
    expect(rCrlf2.text).toBe("");
    expect(rCrlf2.returnedLines).toBe(1);
    expect(rCrlf2.truncated).toBe(false);

    store.pin("p1", true);
    const blk = store.formatActivePagesBlock(new Set(["e-1", "e-2"]), new Set(), 10)!;
    expect(blk).toContain("<active_pages>");
    expect(blk).toContain("@p1");
    expect(blk).toContain("pinned");
    expect(blk).toContain("partial-upstream");

    const hidden = collectHiddenEntryIds([
      { id: "e-1", type: "message" },
      { id: "ce-1", type: "context_edit", targetId: "e-1", replacement: null },
    ]);
    expect(hidden.has("e-1")).toBe(true);
    expect(() => store.read("p1", {}, new Set(["e-1", "e-2"]), hidden)).toThrow(/not found|not visible/i);

    // Sibling branch without e-2 cannot read unpinned e-2 unless explicitly handed off via generic details.handedOffPageIds
    expect(() => store.read("p2", {}, new Set(["e-other"]), new Set())).toThrow(/not found|not visible/i);
    const handedOff = collectHandedOffPageIds([
      { type: "branch_summary", summary: "grafted", details: { preserveVm: true, handedOffPageIds: ["p2", "@p9"] } },
    ]);
    expect(handedOff.has("p2")).toBe(true);
    expect(handedOff.has("p9")).toBe(true);
    expect(store.read("p2", { grep: "NEEDLE_251" }, new Set(["e-other"]), new Set(), handedOff).matches).toHaveLength(1);
    expect(() => store.read("p2", {}, new Set(["e-other"]), new Set(["e-2"]), handedOff)).toThrow(/not found|not visible/i);

    // Structured summaries (details.structuredPageHandoff: true or explicit details.handedOffPageIds array)
    // authorize page handoff exclusively via details.handedOffPageIds and never scrape prose <active_pages>.
    const structuredFlagOnly = collectHandedOffPageIds([
      {
        type: "branch_summary",
        summary: "quoted legacy inventory: <active_pages>@p2</active_pages>",
        details: { structuredPageHandoff: true, preserveVm: true },
      },
    ]);
    expect(structuredFlagOnly.size).toBe(0);
    const explicitEmptyList = collectHandedOffPageIds([
      {
        type: "branch_summary",
        summary: "quoted legacy inventory: <active_pages>@p2</active_pages>",
        details: { handedOffPageIds: [] },
      },
    ]);
    expect(explicitEmptyList.size).toBe(0);
    const explicitListSkipsProse = collectHandedOffPageIds([
      {
        type: "branch_summary",
        summary: "quoted legacy inventory: <active_pages>@p2</active_pages>",
        details: { handedOffPageIds: ["p5"] },
      },
    ]);
    expect([...explicitListSkipsProse]).toEqual(["p5"]);
    const legacyProse = collectHandedOffPageIds([
      { type: "branch_summary", summary: "legacy <active_pages>@p2</active_pages>" },
    ]);
    expect(legacyProse.has("p2")).toBe(true);
  });

  test("parseToolAdapters supports declarative namespace grouping, positionalArgs mapping, help(), and loadout indexing", () => {
    const adapters = parseToolAdapters([
      { tool: "ext_tree", namespace: "ext", method: "tree", kind: "direct", readOnly: true },
      { tool: "ext_read", namespace: "ext", method: "read", kind: "direct", positionalArgs: ["ref"], readOnly: true },
      { tool: "ext_graft", namespace: "ext", method: "graft", kind: "terminal", positionalArgs: ["to", "payload"] },
      // Invalid collisions are ignored cleanly
      { tool: "bad_ns", namespace: "read", method: "foo", kind: "direct" },
    ]);

    const bindings = buildAdapterBindingsPayload(adapters);
    expect(bindings.namespaces.ext).toEqual(["tree", "read", "graft"]);
    expect(bindings.namespaces.read).toBeUndefined();

    const readSpec = adapters.find((a) => a.tool === "ext_read")!;
    expect(mapAdapterArgs(readSpec, ["L42"])).toEqual({ ref: "L42" });
    expect(mapAdapterArgs(readSpec, ["L42", { offset: 10, limit: 20 }])).toEqual({ ref: "L42", offset: 10, limit: 20 });
    expect(mapAdapterArgs(readSpec, [{ ref: "L42", offset: 5 }])).toEqual({ ref: "L42", offset: 5 });

    const graftSpec = adapters.find((a) => a.tool === "ext_graft")!;
    expect(mapAdapterArgs(graftSpec, ["root", "summary"])).toEqual({ to: "root", payload: "summary" });
    expect(mapAdapterArgs(graftSpec, ["L10", [{ ref: "L4" }, { text: "done" }]])).toEqual({
      to: "L10",
      payload: [{ ref: "L4" }, { text: "done" }],
    });
    expect(mapAdapterArgs(graftSpec, [{ to: "root", payload: "named" }])).toEqual({ to: "root", payload: "named" });

    const tools = [
      { name: "ext_tree", description: "Inspect the time tree.", parameters: { type: "object", properties: {} } },
      { name: "ext_read", description: "Read a node.", parameters: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] } },
      { name: "ext_graft", description: "Graft onto a target node.", parameters: { type: "object", properties: { to: { type: "string" }, payload: {} }, required: ["to", "payload"] } },
    ];
    const snap = { callable: tools, toolAdapters: adapters };
    expect(help("ext", snap)).toContain("ext.graft(to, payload) [terminal]");
    expect(describeTool("ext.graft", snap)).toContain("ext.graft(to, payload)");

    const loadout = buildCodemodeLoadout(
      {
        declared: tools,
        callable: tools,
        registered: tools,
        getExposure: () => "direct",
        getNamespace: () => undefined,
        getPromptGuidelines: () => [],
      },
      { toolAdapters: adapters },
    );
    expect(loadout.description).toContain("ext.graft");
    expect(loadout.description).toContain("ext.tree / ext.read)");
    expect(loadout.indexedExternalTools.map((t) => t.scriptName)).toEqual(["ext.read", "ext.tree"]);
  });

  test("generic namespace adapters execute direct & terminal tools in QuickJS and details.preserveVm preserves live VM heap across branch switches", async () => {
    const dir = mkdtempSync(join(root, "vm-ext-"));
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const registeredTools = new Map<string, any>();
    const calls: Array<{ name: string; args: unknown }> = [];

    const branchA: any[] = [
      { id: "e1", type: "message", message: { role: "user", content: "start" } },
      { id: "e2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode", arguments: {} }] } },
      { id: "e3", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", content: [{ type: "text", text: "ok" }] } },
    ];
    let currentBranch: any[] = branchA;

    const pi: any = {
      registerTool: (def: any) => registeredTools.set(def.name, def),
      on: (ev: string, fn: any) => {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      appendEntry: () => {},
      sendMessage: () => {},
      getActiveTools: () => [...registeredTools.keys()],
      setActiveTools: () => {},
    };

    const settings = {
      codemode: {
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "ext_read", namespace: "ext", method: "read", kind: "direct", positionalArgs: ["ref"], readOnly: true },
          { tool: "ext_graft", namespace: "ext", method: "graft", kind: "terminal", positionalArgs: ["to", "payload"] },
        ],
      },
    };
    const { controller } = createPiCodemodeExtension({ settings })(pi);

    const makeCtx = (): any => ({
      cwd: dir,
      tools: [
        { name: "ext_read", description: "Read ref", parameters: { type: "object", properties: { ref: { type: "string" } } } },
        { name: "ext_graft", description: "Graft", parameters: { type: "object", properties: { to: { type: "string" }, payload: {} } } },
      ],
      sessionManager: {
        getSessionId: () => "sess-compat",
        getLeafId: () => currentBranch.at(-1)?.id ?? "root",
        getBranch: (leafId?: string) => (leafId === "e3" ? branchA : currentBranch),
      },
      executeTool: async (name: string, args: unknown) => {
        calls.push({ name, args });
        if (name === "ext_read") {
          return { result: { content: [{ type: "text", text: `READ:${JSON.stringify(args)}` }] }, isError: false };
        }
        if (name === "ext_graft") {
          return { result: { content: [{ type: "text", text: `GRAFTED:${JSON.stringify(args)}` }] }, isError: false };
        }
        throw new Error(`Unknown tool ${name}`);
      },
    });

    try {
      // Cell 1: set a VM variable, call direct namespace method, then call terminal namespace method
      const r1 = await controller.executeCodemodeCall(
        "c1",
        `const keptVal = 42;
         const got = await ext.read("L12", { limit: 5 });
         text(got);
         await ext.graft("root", [{ ref: "L1" }, { text: "carried" }]);`,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(calls).toEqual([
        { name: "ext_read", args: { ref: "L12", limit: 5 } },
        { name: "ext_graft", args: { to: "root", payload: [{ ref: "L1" }, { text: "carried" }] } },
      ]);
      await controller.handleTurnEnd(["e3"], makeCtx(), "e2");

      // Simulate branchWithSummary with generic preserveVm: true departing from e3
      currentBranch = [
        { id: "bs1", type: "branch_summary", parentId: null, fromId: "e3", summary: "grafted", details: { preserveVm: true, handedOffPageIds: ["p1"] } },
      ];

      // Cell 2: VM heap MUST remain alive (keptVal === 42)
      const r2 = await controller.executeCodemodeCall("c2", "return keptVal;", undefined, makeCtx());
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toBe(42);

      // Now simulate branch switch WITHOUT preserveVm: true -> VM MUST be disposed & isolated
      currentBranch = [
        { id: "bs2", type: "branch_summary", parentId: null, fromId: "bs1", summary: "isolated", details: {} },
      ];
      const r3 = await controller.executeCodemodeCall("c3", "return typeof keptVal;", undefined, makeCtx());
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.cellExec?.value).toBe("undefined");
    } finally {
      await controller.shutdown();
    }
  });

  test("review regressions: invalid Object.prototype namespace ignored, optional positional named-object passthrough, help() keeps fixed topic + namespace, non-preserveVm hop breaks chain", async () => {
    const parsed = parseToolAdapters([
      { tool: "bad_ctor", namespace: "constructor", method: "run", kind: "direct" },
      { tool: "bad_ts", namespace: "toString", method: "run", kind: "direct" },
      { tool: "list_files", namespace: "files", method: "list", kind: "direct" },
      { tool: "ext_read", namespace: "ext", method: "read", kind: "direct", positionalArgs: ["ref"] },
    ]);
    expect(parsed.some((a) => a.namespace === "constructor" || a.namespace === "toString")).toBe(false);
    const bindings = buildAdapterBindingsPayload(parsed);
    expect(bindings.namespaces.files).toEqual(["list"]);
    expect(bindings.namespaces.ext).toEqual(["read"]);

    // Optional first positional key: named object with valid schema props passes through intact
    const readSpec = parsed.find((a) => a.tool === "ext_read")!;
    expect(mapAdapterArgs(readSpec, [{ limit: 5 }], new Set(["ref", "limit"]))).toEqual({ limit: 5 });
    expect(mapAdapterArgs(readSpec, [{ unknownKey: 1 }], new Set(["ref", "limit"]))).toEqual({ ref: { unknownKey: 1 } });

    // help("files") shows both built-in files docs and files.list namespace adapter
    const filesHelp = help("files", {
      callable: [{ name: "list_files", description: "List external files." }],
      toolAdapters: parsed,
    });
    expect(filesHelp).toContain("read(");
    expect(filesHelp).toContain("files.list");
  });

  test("cold-start snapshot restoration follows preserveVm: true branch_summary.fromId across chained hops and respects clearVm/non-preserveVm", async () => {
    const { SessionController } = await import("../src/pi-adapters/session-controller.ts");
    const { resolveCodemodeConfig } = await import("../src/pi-adapters/config.ts");
    const { randomBytes } = await import("node:crypto");
    const dir = mkdtempSync(join(root, "cold-preserve-"));
    const memKey = randomBytes(32);
    const keyStore = {
      available: true,
      backendName: "memory-test",
      async getOrCreateKey() { return memKey; },
      async readKey() { return memKey; },
      async deleteKey() {},
    };
    const settings = { codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const config = resolveCodemodeConfig(settings);

    const branches = new Map<string, any[]>();
    let activeBranch: any[] = [];
    const makePi = (): any => ({
      registerTool: () => {},
      on: () => {},
      appendEntry: (customType: string, data: unknown) => {
        activeBranch.push({ id: `k_${activeBranch.length}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
    });
    const makeCtx = (): any => ({
      cwd: dir,
      tools: [],
      sessionManager: {
        getSessionId: () => "sess-cold-preserve",
        getLeafId: () => activeBranch.at(-1)?.id ?? "root",
        getEntries: () => activeBranch,
        getBranch: (leafId?: string) => (leafId && branches.has(leafId) ? branches.get(leafId)! : activeBranch),
      },
    });

    // Controller 1: create live var + keep helper on Branch A, commit Track B snapshot at turn_end
    const c1 = new SessionController(makePi(), config, { keyStore });
    try {
      activeBranch = [
        { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call1", name: "codemode" }] } },
      ];
      const r1 = await c1.executeCodemodeCall(
        "call1",
        `const carried = { val: 42 }; await keep("dbl", (n) => n * 2); return dbl(carried.val);`,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.text).toContain("84");
      activeBranch.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "call1", toolName: "codemode" } });
      branches.set("tr1", [...activeBranch]);
      await c1.handleTurnEnd(["tr1"], makeCtx(), "a1");
    } finally {
      await c1.shutdown();
    }

    // Simulate 2-hop chained graft (bs1 -> tr1, bs2 -> bs1, both preserveVm: true) followed by T3 idle process recycle!
    const branchB: any[] = [
      { id: "bs1", type: "branch_summary", parentId: null, fromId: "tr1", summary: "hop1", details: { preserveVm: true } },
    ];
    branches.set("bs1", branchB);
    activeBranch = [
      { id: "bs2", type: "branch_summary", parentId: null, fromId: "bs1", summary: "hop2", details: { preserveVm: true } },
      { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call2", name: "codemode" }] } },
    ];

    // Controller 2 (fresh cold start): MUST restore carried + dbl from Branch A's encrypted snapshot and commit new checkpoint on Branch C
    const c2 = new SessionController(makePi(), config, { keyStore });
    try {
      const r2 = await c2.executeCodemodeCall(
        "call2",
        `return { val: carried.val, d: dbl(carried.val), keepType: typeof dbl };`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).not.toContain("checkpoint restored");
      expect(r2.cellExec?.value).toEqual({ val: 42, d: 84, keepType: "function" });
      expect(c2.projectEphemeralContext([{ role: "toolResult", content: r2.text }])).toBeUndefined();
      activeBranch.push({ id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "call2", toolName: "codemode" } });
      branches.set("tr2", [...activeBranch]);
      await c2.handleTurnEnd(["tr2"], makeCtx(), "a2");
    } finally {
      await c2.shutdown();
    }

    // Controller 3 (second cold start on Branch C after call2): restores directly from tr2 on Branch C
    activeBranch.push({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call3", name: "codemode" }] } });
    const c3 = new SessionController(makePi(), config, { keyStore });
    try {
      const r3 = await c3.executeCodemodeCall("call3", `return carried.val + 1;`, undefined, makeCtx());
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.cellExec?.value).toBe(43);
    } finally {
      await c3.shutdown();
    }

    // Controller 4: branch_summary with preserveVm: false (clearVm: true) must NOT restore departed snapshot
    activeBranch = [
      { id: "bsClear", type: "branch_summary", parentId: null, fromId: "tr2", summary: "cleared", details: { preserveVm: false } },
      { id: "a4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call4", name: "codemode" }] } },
    ];
    const c4 = new SessionController(makePi(), config, { keyStore });
    try {
      const r4 = await c4.executeCodemodeCall("call4", `return { c: typeof carried, d: typeof dbl };`, undefined, makeCtx());
      expect(r4.ok, r4.text).toBe(true);
      expect(r4.cellExec?.value).toEqual({ c: "undefined", d: "undefined" });
    } finally {
      await c4.shutdown();
    }

    // A11 regression: when cold-start cannot restore a binary snapshot (e.g. snapshots: off),
    // fresh Track A must install active branch keep entries, not the departed branch's newer revision.
    const offConfig = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: join(dir, "cm-off"), jobRunDir: join(dir, "run-off") } });
    const c5a = new SessionController(makePi(), offConfig, { keyStore });
    try {
      activeBranch = [
        { id: "k_a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "kc1", name: "codemode" }] } },
      ];
      const rk1 = await c5a.executeCodemodeCall("kc1", `await keep("ver", () => 1); return ver();`, undefined, makeCtx());
      expect(rk1.ok, rk1.text).toBe(true);
      const anchorEntries = [...activeBranch];
      activeBranch.push({ id: "k_a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "kc2", name: "codemode" }] } });
      const rk2 = await c5a.executeCodemodeCall("kc2", `await keep("ver", () => 2); return ver();`, undefined, makeCtx());
      expect(rk2.ok, rk2.text).toBe(true);
      activeBranch.push({ id: "k_tr2", type: "message", message: { role: "toolResult", toolCallId: "kc2", toolName: "codemode" } });
      branches.set("k_tr2", [...activeBranch]);

      // Graft back to anchorEntries (where ver() === 1) with preserveVm: true, then cold-start with snapshots: off
      activeBranch = [
        ...anchorEntries,
        { id: "bsOff", type: "branch_summary", parentId: anchorEntries.at(-1)?.id ?? null, fromId: "k_tr2", summary: "back", details: { preserveVm: true } },
        { id: "k_a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "kc3", name: "codemode" }] } },
      ];
    } finally {
      await c5a.shutdown();
    }
    const c5b = new SessionController(makePi(), offConfig, { keyStore });
    try {
      const rk3 = await c5b.executeCodemodeCall("kc3", `return ver();`, undefined, makeCtx());
      expect(rk3.ok, rk3.text).toBe(true);
      expect(rk3.cellExec?.value).toBe(1);
    } finally {
      await c5b.shutdown();
    }
  });

  test("A10: page() rejects non-object opts (including explicit null) and non-boolean flag values with INVALID_OPTION", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-a10-"));
    try {
    const store = new PageStore(join(dir, "pages"));
    const meta = store.put('{"ok":true}\nsecond line\nthird line', { label: "sample" });

    for (const badOpts of [null, 2, "offset", [], true, new Date()]) {
      let caught: { code?: string; toolName?: string } | null = null;
      try {
        store.read(meta.id, badOpts as unknown as PageReadOpts);
      } catch (err) {
        caught = err as { code?: string; toolName?: string };
      }
      expect(caught?.code).toBe("INVALID_OPTION");
      expect(caught?.toolName).toBe("page");
    }

    const badBooleanCases: Array<Record<string, unknown>> = [
      { json: "true" },
      { lineNumbers: 1 },
      { grep: "second", regex: "yes" },
      { grep: "second", literal: 0 },
      { grep: "second", ignoreCase: "false" },
      { grep: "second", caseSensitive: 1 },
    ];
    for (const badFlags of badBooleanCases) {
      let caught: { code?: string; toolName?: string } | null = null;
      try {
        store.read(meta.id, badFlags as unknown as PageReadOpts);
      } catch (err) {
        caught = err as { code?: string; toolName?: string };
      }
      expect(caught?.code).toBe("INVALID_OPTION");
      expect(caught?.toolName).toBe("page");
    }

    // Unknown extra keys remain compatible
    const okExtra = store.read(meta.id, { offset: 1, limit: 2, customExtra: "ignored" } as unknown as PageReadOpts);
    expect(okExtra.returnedLines).toBe(2);

    // End-to-end QuickJS cell check ensuring cell-runner does not swallow explicit null via ?? {}
    const { SessionController } = await import("../src/pi-adapters/session-controller.ts");
    const { resolveCodemodeConfig } = await import("../src/pi-adapters/config.ts");
    const config = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const ctrl = new SessionController(
      {
        registerTool: () => {},
        on: () => {},
        appendEntry: () => {},
        sendMessage: () => {},
        getActiveTools: () => [],
        setActiveTools: () => {},
      } as any,
      config,
    );
    const ctx: any = {
      cwd: dir,
      tools: [],
      sessionManager: {
        getSessionId: () => "sess-a10",
        getLeafId: () => "root",
        getEntries: () => [],
        getBranch: () => [],
      },
    };
    try {
      const res = await ctrl.executeCodemodeCall(
        "call-a10",
        `
        const p = await page.put("alpha\\nbeta", "doc");
        const checkErr = async (fn) => {
          try { await fn(); return "NO_ERROR"; } catch (e) { return e.code; }
        };
        return {
          nullErr: await checkErr(() => page(p.id, null)),
          numErr: await checkErr(() => page(p.id, 2)),
          arrErr: await checkErr(() => page(p.id, [])),
          boolErr: await checkErr(() => page(p.id, { lineNumbers: "yes" })),
          undefOk: (await page(p.id)).returnedLines,
          undefExplicitOk: (await page(p.id, undefined)).returnedLines,
        };
        `,
        undefined,
        ctx,
      );
      expect(res.ok, res.text).toBe(true);
      expect(res.cellExec?.value).toEqual({
        nullErr: "INVALID_OPTION",
        numErr: "INVALID_OPTION",
        arrErr: "INVALID_OPTION",
        boolErr: "INVALID_OPTION",
        undefOk: 2,
        undefExplicitOk: 2,
      });
    } finally {
      await ctrl.shutdown();
    }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("page() and autoPage hints show result fields and stay within the page and cell budgets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-page-hint-"));
    try {
      const store = new PageStore(dir);
      // Multi-line continuation reports remaining lines/chars/pages; untruncated reads omit the hint.
      const linesText = Array.from({ length: 12 }, (_, i) => `line-${i + 1}-${"a".repeat(30)}`).join("\n");
      const mLines = store.put(linesText, { label: "lines", sourceEntryId: "e-1" });
      const r1 = store.read(mLines.id, { offset: 1, limit: 4 }, new Set(["e-1"]));
      expect(r1.truncated).toBe(true);
      expect(typeof r1.hint).toBe("string");
      expect(r1.hint).not.toContain("Search first:");
      expect(r1.hint).toContain("Next: await page(");
      expect(r1.hint).toContain("8 lines");
      expect(r1.hint).toContain("~2 pages left");

      const rFull = store.read(mLines.id, { offset: 1, limit: 20 }, new Set(["e-1"]));
      expect(rFull.truncated).toBe(false);
      expect(rFull.hint).toBeUndefined();

      // A3: when char cap hits mid-window, remaining line count includes unfinished lines inside the window
      const crlfLog = Array.from({ length: 12 }, (_, i) => `entry-${String(i + 1).padStart(2, "0")}-${"L".repeat(140)}`).join("\r\n");
      const mLog = store.put(crlfLog, { label: "crlf-log", sourceEntryId: "e-1" });
      const rMid = store.read(mLog.id, { limit: 10, maxChars: 700 }, new Set(["e-1"]));
      expect(rMid.truncated).toBe(true);
      expect(rMid.hint).toContain("9 lines");

      // A4 (round-2): tight 256-char budget that still fits full hint + body keeps text.length + hint.length <= 256
      const rTight256 = store.read(mLog.id, { limit: 12, maxChars: 256 }, new Set(["e-1"]));
      expect(rTight256.truncated).toBe(true);
      expect(rTight256.text?.length ?? 0).toBeGreaterThan(0);
      expect((rTight256.text?.length ?? 0) + (rTight256.hint?.length ?? 0)).toBeLessThanOrEqual(256);

      // 2. Char-truncated single-line page: text.length + hint.length <= maxChars while reassembling losslessly
      const bigLine = Array.from({ length: 400 }, (_, i) => `seg${String(i).padStart(4, "0")}_${"X".repeat(40)}`).join("|");
      const mBig = store.put(bigLine, { label: "big", sourceEntryId: "e-1" });
      const pageCap = 4_000;
      let reassembled = "";
      let cursor: PageReadOpts = { maxChars: pageCap };
      let pages = 0;
      while (true) {
        const res = store.read(mBig.id, cursor, new Set(["e-1"]));
        pages++;
        reassembled += res.text ?? "";
        if (!res.truncated) {
          expect(res.hint).toBeUndefined();
          break;
        }
        expect(typeof res.hint).toBe("string");
        expect((res.text?.length ?? 0) + res.hint!.length).toBeLessThanOrEqual(pageCap);
        expect(res.hint).toContain("Next: await page(");
        expect(res.next).toBeDefined();
        cursor = { ...res.next!, maxChars: pageCap };
        expect(pages).toBeLessThan(20);
      }
      expect(reassembled).toBe(bigLine);
      expect(pages).toBeGreaterThanOrEqual(5);

      // 3. grep mode physical byte ceiling hint (no limit param)
      const walledStore = new PageStore(join(dir, "pages-walled"), 420);
      const manyHits = Array.from({ length: 10 }, (_, i) => `match-row-${i}-${"x".repeat(30)}`).join("\n");
      const mHits = walledStore.put(manyHits, { label: "hits", sourceEntryId: "e-1" });
      const rGrep = walledStore.read(mHits.id, { grep: "match-row" }, new Set(["e-1"]));
      expect(rGrep.truncated).toBe(true);
      expect(rGrep.matches!.length).toBeGreaterThan(0);
      expect(rGrep.matches!.length).toBeLessThan(10);
      expect(rGrep.hint).toContain("physical JS payload ceiling");
      expect(rGrep.hint).toContain(`(await page("${mHits.id}", { grep: "..." })).matches`);
      expect(store.formatActivePagesBlock(new Set(["e-1"]), new Set())).toContain('(await page("p1")).text');

      // Roomy autoPage notices show all modes and counts without exceeding the cell budget.
      const vm = new VmClient();
      const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
      const nestedTools: NestedToolExecutor = {
        getToolSchema: () => undefined,
        getValidationHooks: () => ({ exists: false, validateArguments: () => ({ valid: true }) }),
        isOwnFileOverrideActive: () => false,
        executeTool: async () => ({ isError: true, text: "unused", immediate: true }),
      };
      try {
        const runner = new CellRunner({
          sessionId: "sess-hint",
          branchId: "br-hint",
          cwd: dir,
          vm,
          jobManager,
          undoStore: new UndoStore({ storageMode: "memory" }),
          batchLatch: new AssistantBatchLatch(),
          sessionKvStore: new Map(),
          nestedTools,
          pageStore: store,
          getVisiblePageContext: () => ({ visibleEntryIds: null, hiddenIds: new Set() }),
          getCatalogSnapshot: () => ({ callable: [] }),
          getActiveKeepHelpers: () => new Map(),
          appendKeepEntry: () => {},
          onTerminalControl: async () => ({ text: "ok" }),
        });
        const out = await runner.run({
          source: `// @options: {"max_output_tokens": 250}\nreturn "[" + Array.from({ length: 600 }, (_, i) => JSON.stringify("row-" + i + "-" + "z".repeat(40))).join(",\\n") + "]";`,
          toolCallId: "tc-hint-1",
          assistantEntryId: "a-hint-1",
        });
        expect(out.ok).toBe(true);
        expect(out.text.length).toBeLessThanOrEqual(250 * 4);
        expect(out.text).toContain("full output paged as @p");
        expect(out.text).toContain("600 lines");
        expect(out.text).toContain(`(await page("${out.pageId}")).text`);
        expect(out.text).toContain(`(await page("${out.pageId}", {json:true})).json`);
        expect(out.text).toContain(`(await page("${out.pageId}", {grep:"..."})).matches`);

        // Tight 40-token budget (160 chars) still shows a usable text read instead of just the page ID.
        const tightOut = await runner.run({
          source: `// @options: {"max_output_tokens": 40}\nreturn Array.from({ length: 600 }, (_, i) => "record-" + i).join("\\n");`,
          toolCallId: "tc-hint-tight",
          assistantEntryId: "a-hint-tight",
        });
        expect(tightOut.ok).toBe(true);
        expect(tightOut.text.length).toBeLessThanOrEqual(40 * 4);
        expect(tightOut.text).toContain(`(await page("${tightOut.pageId}")).text`);
      } finally {
        await jobManager.disposeAllAttached();
        await vm.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R1 INC3: page grep regex guard allows character-class quantifiers and rejects grouped nested quantifiers", () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-r1-inc3-"));
    try {
      const store = new PageStore(join(dir, "pages"));
      const p = store.put("ok\n+++ WARN\nother\naaaa", { label: "ops", sourceEntryId: "e-1" });
      const safe = store.read(p.id, { grep: "^([+*])+ WARN$", regex: true }, new Set(["e-1"]));
      expect(safe.matches).toEqual([{ line: 2, text: "+++ WARN" }]);
      expect(() => store.read(p.id, { grep: "^((?:a)+)+$", regex: true }, new Set(["e-1"]))).toThrow(/unsafe nested quantifier/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R1 A6: page grep excludes oversize first hit and counts full JSON envelope + hint within physical ceiling", () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-r1-a6-"));
    try {
      const cap = 600;
      const store = new PageStore(join(dir, "pages"), cap);
      const p1 = store.put(`hit ${"q".repeat(700)}`, { label: "big", sourceEntryId: "e-1" });
      const res1 = store.read(p1.id, { grep: "hit" }, new Set(["e-1"]));
      expect(res1.truncated).toBe(true);
      expect(res1.matches).toEqual([]);
      expect(res1.hint).toContain("physical JS payload ceiling");
      expect(Buffer.byteLength(JSON.stringify(res1), "utf8")).toBeLessThanOrEqual(cap);

      const p2 = store.put(`hit ${"a".repeat(180)}\nhit ${"b".repeat(180)}\nhit ${"c".repeat(180)}`, { label: "multi", sourceEntryId: "e-1" });
      const res2 = store.read(p2.id, { grep: "hit" }, new Set(["e-1"]));
      expect(res2.truncated).toBe(true);
      expect(res2.matches!.length).toBeGreaterThan(0);
      expect(res2.matches!.length).toBeLessThan(3);
      expect(Buffer.byteLength(JSON.stringify(res2), "utf8")).toBeLessThanOrEqual(cap);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});