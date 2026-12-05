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
import { PageStore, collectHandedOffPageIds } from "../src/continuity/page-store.ts";
import { collectHiddenEntryIds } from "../src/continuity/branch-helpers.ts";

const root = mkdtempSync(join(tmpdir(), "pi-cm-compat-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("L2 PageStore (@pN) & thin generic extension compatibility layer", () => {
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
});