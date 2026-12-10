import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
  buildCodemodeLoadout,
  describeNamespace,
  describeTool,
  formatCompactToolSignature,
  mapAdapterArgs,
  normalizeArgsAgainstSchema,
  type CatalogSnapshot,
  type ToolAdapterSpec,
} from "../src/catalog/index.ts";
import { compactFirstSentence } from "../src/catalog/loadout.ts";
import type { KeyStore } from "../src/crypto/index.ts";
import { resolveCodemodeConfig } from "../src/pi-adapters/config.ts";
import { SessionController } from "../src/pi-adapters/session-controller.ts";

function makeKeyStore(): KeyStore {
  const key = randomBytes(32);
  return {
    backendName: "test",
    available: true,
    getOrCreateKey: async () => Buffer.from(key),
    deleteKey: async () => {},
    invalidateCache: () => {},
  };
}

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Batch CM-4 review regressions (catalog, loadout, schema, adapters, post-barrier KV)", () => {
  test("CM-015: MCP hints and describeNamespace use $call and exact tools[...] for reserved/hyphenated/colliding names", () => {
    const snapshot: CatalogSnapshot = {
      callable: [
        { name: "mcp__mixed__inspect", description: "Inspect state", parameters: { type: "object", properties: { id: { type: "string" } } } },
        { name: "mcp__mixed__read-file", description: "Read hyphenated file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
        { name: "mcp__mixed__read_file", description: "Read underscored file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      ],
      getNamespace: () => ({ name: "mcp__mixed" }),
    };

    const nsDoc = describeNamespace("mixed", snapshot);
    expect(nsDoc).toContain('$call("inspect"');
    expect(nsDoc).toContain('$call("read-file"');
    expect(nsDoc).toContain('$call("read_file"');
    expect(nsDoc).not.toContain("- inspect(");
    expect(nsDoc).not.toContain("- read-file(");

    const hyphenDoc = describeTool("mixed.read-file", snapshot);
    expect(hyphenDoc).toContain('$call("read-file", args)');
    expect(hyphenDoc).toContain('tools["mcp__mixed__read-file"](args)');
    expect(hyphenDoc).not.toContain("tools.mcp__mixed__read_file(args)");
  });

  test("CM-016: exact tools.* call is not hijacked by a sibling hyphen/underscore tool's terminal adapter", async () => {
    const dir = makeTmp("cm4-cm016-");
    const calls: Array<{ name: string; args: unknown }> = [];
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "foo-bar", kind: "terminal" },
        ],
      },
    });
    const pi = { appendEntry: () => {}, sendMessage: () => {}, getAllTools: () => [] } as unknown as ExtensionAPI;
    const controller = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const ctx: ExtensionToolContext = {
      cwd: dir,
      tools: [
        { name: "foo-bar", description: "Hyphen terminal tool" },
        { name: "foo_bar", description: "Underscore plain tool" },
      ],
      executeTool: async (name: string, args: unknown) => {
        calls.push({ name, args });
        return {
          isError: false,
          durationMs: 1,
          result: { content: [{ type: "text", text: JSON.stringify({ name, args }) }] },
        };
      },
      sessionManager: { getSessionId: () => "sess-cm016", getLeafId: () => null, getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionToolContext;

    try {
      const r = await controller.executeCodemodeCall(
        "t1",
        `const res = await tools.foo_bar({ id: "intended-underscore" }); return { res, continued: true };`,
        undefined,
        ctx,
      );
      expect(r.ok, r.text).toBe(true);
      expect(calls).toEqual([{ name: "foo_bar", args: { id: "intended-underscore" } }]);
      expect((r.cellExec?.value as { continued?: boolean })?.continued).toBe(true);
    } finally {
      await controller.shutdown();
    }
  });

  test("CM-017: post-barrier store() writes commit onto the new target branch and survive into the next cell", async () => {
    const dir = makeTmp("cm4-cm017-");
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier", positionalArgs: ["to", "headline", "payload"] },
        ],
      },
    });
    const allEntries: any[] = [];
    let activeBranch: any[] = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        const entry = { id: `e-${allEntries.length}`, parentId: activeBranch.at(-1)?.id ?? null, type: "custom", customType, data };
        activeBranch.push(entry);
        allEntries.push(entry);
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const controller = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      tools: [{ name: "acm_graft", description: "graft" }],
      executeTool: async (name: string) => {
        if (name === "acm_graft") {
          return {
            isError: false,
            durationMs: 1,
            result: {
              content: [{ type: "text", text: "staged" }],
              details: { status: "staged", preserveVm: false, targetId: null, handedOffPageIds: [] },
            },
          };
        }
        return { isError: true, result: { content: [{ type: "text", text: "unused" }] } };
      },
      sessionManager: {
        getSessionId: () => "sess-cm017",
        getLeafId: () => activeBranch.at(-1)?.id ?? null,
        getBranch: () => activeBranch,
        getEntries: () => allEntries,
      },
    } as unknown as ExtensionToolContext);

    try {
      const a1 = { id: "a1", parentId: null, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } };
      activeBranch = [a1];
      allEntries.push(a1);
      const r1 = await controller.executeCodemodeCall(
        "c1",
        `
          await store("preKey", "old");
          await acm.graft("root", "clean", "carry");
          await store("afterGraft", "set");
          return { readBack: await load("afterGraft"), preGone: await load("preKey") };
        `,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.cellExec?.value).toEqual({ readBack: "set", preGone: undefined });

      // Simulate turn_end: tr1 lands on old branch, then ACM commits branch_summary + acm:post_barrier onto root!
      const tr1 = {
        id: "tr1",
        parentId: activeBranch.at(-1)?.id ?? null,
        type: "message",
        message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", details: { ok: true, postBarrier: r1.postBarrier } },
      };
      activeBranch.push(tr1);
      allEntries.push(tr1);
      // Codemode handleTurnEnd runs BEFORE ACM branches, then ACM switches activeBranch to root + bs + post_barrier
      await controller.handleTurnEnd(["tr1"], makeCtx(), "a1");
      const bs1 = { id: "bs1", parentId: null, type: "branch_summary", fromId: "tr1", summary: "clean", details: { kind: "acm_graft", preserveVm: false } };
      const pb1 = { id: "pb1", parentId: "bs1", type: "custom_message", customType: "acm:post_barrier", content: "ok" };
      activeBranch = [bs1, pb1];
      allEntries.push(bs1, pb1);

      // Next cell on new branch MUST see afterGraft === "set" and NOT preKey!
      const a2 = { id: "a2", parentId: "pb1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } };
      activeBranch.push(a2);
      allEntries.push(a2);
      const r2 = await controller.executeCodemodeCall(
        "c2",
        `return { afterGraft: await load("afterGraft"), preKey: await load("preKey"), keys: await store.keys() };`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toEqual({ afterGraft: "set", preKey: undefined, keys: ["afterGraft"] });
    } finally {
      await controller.shutdown();
    }
  });

  test("CM-051: mapAdapterArgs passes named options and empty {} through for optional positionalArgKey and positionalArgs", () => {
    const schemaProps = new Set(["from", "limit", "view"]);
    const noRequired = new Set<string>();
    const reqFrom = new Set(["from"]);

    const legacyAdapter: ToolAdapterSpec = { tool: "acm_path", namespace: "acm", method: "path", kind: "direct", positionalArgKey: "from" };
    expect(mapAdapterArgs(legacyAdapter, [{ limit: 1 }], schemaProps, noRequired)).toEqual({ limit: 1 });
    expect(mapAdapterArgs(legacyAdapter, [{}], schemaProps, noRequired)).toEqual({});
    expect(mapAdapterArgs(legacyAdapter, ["L10"], schemaProps, noRequired)).toEqual({ from: "L10" });

    const arrayAdapter: ToolAdapterSpec = { tool: "acm_path", namespace: "acm", method: "path", kind: "direct", positionalArgs: ["from"] };
    expect(mapAdapterArgs(arrayAdapter, [{}], schemaProps, noRequired)).toEqual({});
    expect(mapAdapterArgs(arrayAdapter, [{ limit: 1 }], schemaProps, noRequired)).toEqual({ limit: 1 });

    // When leading positional key IS required and not present, {} is treated as positional value
    const reqAdapter: ToolAdapterSpec = { tool: "takes_obj", kind: "direct", positionalArgs: ["from"] };
    expect(mapAdapterArgs(reqAdapter, [{}], schemaProps, reqFrom)).toEqual({ from: {} });
  });

  test("CM-052: deferred tools selected into pinnedTools retain their promptGuidelines", () => {
    const loadout = buildCodemodeLoadout(
      {
        registered: [{ name: "mcp__kb__fetch_page" }, { name: "mcp__kb__other_deferred" }],
        declared: [],
        callable: [
          { name: "mcp__kb__fetch_page", description: "Fetch a KB page", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
          { name: "mcp__kb__other_deferred", description: "Unpinned deferred tool" },
        ],
        getExposure: () => "deferred",
        getNamespace: () => ({ name: "mcp__kb" }),
        getPromptGuidelines: (name) =>
          name === "mcp__kb__fetch_page"
            ? ["Rule 1", "Rule 2", "Rule 1", "Rule 3"]
            : ["Unpinned rule should not leak"],
      },
      { pinnedTools: ["kb.fetch_page"] },
    );

    expect(loadout.pinnedTools.map((p) => p.name)).toEqual(["mcp__kb__fetch_page"]);
    expect(loadout.preservedGuidelines).toEqual([
      { toolName: "mcp__kb__fetch_page", guidelines: ["Rule 1", "Rule 2", "Rule 3"] },
    ]);
    expect(loadout.description).toContain("mcp__kb__fetch_page:");
    expect(loadout.description).toContain("Rule 1");
    expect(loadout.description).not.toContain("Unpinned rule should not leak");
  });

  test("CM-053: multi-line kept helper signature is preserved and help(fnRef) resolves kept helper over same-named fixed topic", async () => {
    const dir = makeTmp("cm4-cm053-");
    const config = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const entries: any[] = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        entries.push({ id: `k-${entries.length}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    const controller = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: { getSessionId: () => "sess-cm053", getLeafId: () => entries.at(-1)?.id ?? null, getBranch: () => entries, getEntries: () => entries },
    } as unknown as ExtensionToolContext);

    try {
      const r1 = await controller.executeCodemodeCall(
        "k1",
        `
          await keep("listMatching", async ({
            directory = ".",
            pattern = "*.txt",
          } = {}) => {
            return directory + "/" + pattern;
          });
          await keep("files", (pat = "*") => "matched:" + pat);
          return {
            byName: await help("listMatching"),
            byRef: await help(listMatching),
            filesTopic: await help("files"),
            filesRef: await help(files),
          };
        `,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      const val = r1.cellExec?.value as { byName: string; byRef: string; filesTopic: string; filesRef: string };
      expect(val.byName).toContain("directory");
      expect(val.byName).toContain("pattern");
      expect(val.byRef).toContain("directory");
      expect(val.filesTopic).toContain("Read with read(path)");
      expect(val.filesRef).toContain("pat");
      expect(val.filesRef).not.toContain("Read with read(path)");
    } finally {
      await controller.shutdown();
    }
  });

  test("CM-054: positional primitive shorthand refuses to box when a competing field accepts the type via local $ref enum", () => {
    const ticketSchema = {
      type: "object",
      $defs: {
        TicketStatus: { type: "string", enum: ["open", "closed"] },
      },
      properties: {
        query: { type: "string" },
        status: { anyOf: [{ $ref: "#/$defs/TicketStatus" }, { type: "null" }] },
        limit: { type: "integer" },
      },
    };
    // Both query and status accept string -> must NOT box "open" into query!
    expect(normalizeArgsAgainstSchema("open", ticketSchema, { limit: 5 })).toBe("open");

    // When status only accepts integer via $ref, string unambiguously boxes into query
    const intRefSchema = {
      type: "object",
      $defs: { Priority: { type: "integer", enum: [1, 2, 3] } },
      properties: {
        query: { type: "string" },
        priority: { anyOf: [{ $ref: "#/$defs/Priority" }, { type: "null" }] },
      },
    };
    expect(normalizeArgsAgainstSchema("hello", intRefSchema, { priority: 1 })).toEqual({ query: "hello", priority: 1 });
  });

  test("CM-092: formatCompactToolSignature distinguishes open/unknown/empty schemas and includes branch-required keys", () => {
    const emptySig = formatCompactToolSignature({
      toolName: "ping_empty",
      callExpr: "tools.ping_empty",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    });
    expect(emptySig).toBe("tools.ping_empty()");

    const openSig = formatCompactToolSignature({
      toolName: "dispatch_fields",
      callExpr: "tools.dispatch_fields",
      parameters: { type: "object", additionalProperties: true, minProperties: 1 },
    });
    expect(openSig).not.toBe("tools.dispatch_fields()");
    expect(openSig).toContain("Record<string, unknown>");
    expect(openSig).not.toContain("Record<string, unknown>?");

    const unknownSig = formatCompactToolSignature({
      toolName: "unknown_fields",
      callExpr: "tools.unknown_fields",
      parameters: {},
    });
    expect(unknownSig).toBe("tools.unknown_fields(args?)");

    const branchSig = formatCompactToolSignature({
      toolName: "mixed_action",
      callExpr: "tools.mixed_action",
      parameters: {
        type: "object",
        properties: { id: { type: "string" }, mode: { type: "string" }, extra: { type: "string" } },
        required: ["id"],
        oneOf: [{ required: ["mode"] }, { required: ["mode", "extra"] }],
      },
    });
    expect(branchSig).toContain("id");
    expect(branchSig).toContain("mode");
    expect(branchSig).not.toContain("mode?");
  });

  test("CM-093: compactFirstSentence stops at sentence-final etc. while preserving mid-sentence etc.", () => {
    expect(compactFirstSentence("List saved notes, bookmarks, etc. Results are sorted by title.")).toBe(
      "List saved notes, bookmarks, etc.",
    );
    expect(compactFirstSentence("Handles files, directories, etc. in the workspace. Next sentence.")).toBe(
      "Handles files, directories, etc. in the workspace.",
    );
  });
});