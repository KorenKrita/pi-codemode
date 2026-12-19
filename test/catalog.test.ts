import { describe, expect, test } from "bun:test";
import { compactFirstSentence } from "../src/catalog/loadout.ts";
import type { ToolLoadout } from "@earendil-works/pi-coding-agent";
import {
  CORE_CODEMODE_DESCRIPTION,
  buildCoreCodemodeDescription,
  parseToolAdapters,
  McpAmbiguousMethodError,
  McpAmbiguousServerError,
  buildCodemodeLoadout,
  describeNamespace,
  describeTool,
  describeToolSchema,
  formatCompactToolSignature,
  formatJsonSchemaAsTs,
  help,
  resolveMcpServerTools,
  searchTools,
  type CatalogSnapshot,
  type CodemodeLoadout,
  type LoadoutInput,
} from "../src/catalog/index.ts";
import { HOST_GLOBAL_NAMES } from "../src/source/index.ts";

const piBuild = buildCodemodeLoadout satisfies (loadout: ToolLoadout) => CodemodeLoadout;
const builtIns = ["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"];
const controls = ["ask_user_question", "advisor"];
const continuedGuideline = `  Keep whitespace.\n${"Untruncated ".repeat(35)}  `;

function fixture(): LoadoutInput {
  const extensions = [
    { name: "read_audio", description: "Transcribe audio. Extra details after the first sentence." },
    { name: "session_search", description: "Search past sessions.\nMore information." },
    { name: "late-plugin", description: "x".repeat(350) },
    { name: "mcp__t3-code__foo", description: "T3 tool with index coverage." },
    { name: "mcp__t3_code__foo", description: "T3 tool with alternate spelling." },
    { name: "mcp__docs__fetch", description: "Read reference docs." },
    { name: "grouped-plugin", description: "An ordinary tool in a non-MCP group." },
  ];
  const normal = [...builtIns, ...controls, "codemode", "ask"].map((name) => ({ name }));
  const filtered = ["tool_search", "mcp__docs__withdrawn", "inactive_direct"].map((name) => ({ name }));
  const exposure: Record<string, string> = {
    tool_search: "model-only",
    mcp__docs__withdrawn: "hidden",
    inactive_direct: "direct",
  };
  const namespaces: Record<string, string> = {
    "mcp__t3-code__foo": "mcp__t3-code",
    mcp__t3_code__foo: "mcp__t3_code",
    mcp__docs__fetch: "docs",
    mcp__docs__withdrawn: "docs",
    "grouped-plugin": "extensions",
  };
  const guidelines: Record<string, string[]> = {
    read: ["Use the original text only."],
    "mcp__t3-code__foo": [continuedGuideline, "Second rule", continuedGuideline],
    mcp__docs__fetch: ["Cite all consulted docs."],
    mcp__docs__withdrawn: ["Do not expose this rule."],
    inactive_direct: ["Not active."],
  };
  return {
    declared: [...normal, { name: "tool_search" }, extensions[2]!],
    registered: [...normal, ...extensions, ...filtered, { name: "registered_only" }],
    // Stale metadata must not make excluded entries discoverable.
    callable: [...normal, ...extensions, ...filtered],
    getExposure: (name) => exposure[name],
    getNamespace: (name) => namespaces[name],
    getPromptGuidelines: (name) => guidelines[name] ?? [],
  };
}

describe("buildCodemodeLoadout", () => {
  test("documents the three page modes with copyable field access", () => {
    const docs = [CORE_CODEMODE_DESCRIPTION, help("page", { callable: [] })];
    for (const doc of docs) {
      expect(doc).toContain('(await page("p1")).text');
      expect(doc).toContain('(await page("p1", {json:true})).json');
      expect(doc).toContain('(await page("p1", {grep:"..."})).matches');
    }
  });

  test("masks both registered and historical tools and restores independent controls", () => {
    const loadout = fixture();
    const historical = new Set(["uninstalled", "codemode", "tool_search", "advisor"]);
    const hidden = [...new Set([...loadout.registered.map(({ name }) => name), ...historical])]
      .filter((name) => name !== "codemode").sort();
    expect(buildCodemodeLoadout(loadout, { branchHistoricalToolNames: historical }).hiddenDeclarations).toEqual(hidden);
    for (const [flag, name] of [
      ["topLevelAsk", "ask_user_question"], ["topLevelAdvisor", "advisor"],
    ] as const) {
      expect(buildCodemodeLoadout(loadout, {
        branchHistoricalToolNames: historical, fallback: { [flag]: true },
      }).hiddenDeclarations).toEqual(hidden.filter((key) => key !== name));
    }
    expect(buildCodemodeLoadout(loadout, {
      fallback: { topLevelAsk: true, topLevelAdvisor: true },
    }).hiddenDeclarations.filter((name) => controls.includes(name))).toEqual([]);
  });

  test("indexes only callable external tools and respects actual MCP/T3 coverage", () => {
    const loadout = fixture();
    const covered = buildCodemodeLoadout(loadout);
    expect(covered.indexedExternalTools.map(({ name }) => name)).toEqual([
      "grouped-plugin", "late-plugin", "read_audio", "session_search",
    ]);
    expect(covered.indexedExternalTools.find(({ name }) => name === "late-plugin")).toEqual({
      name: "late-plugin", scriptName: "late_plugin", summary: `${"x".repeat(249)}…`,
    });
    expect(covered.indexedExternalTools.find(({ name }) => name === "read_audio")?.summary).toBe("Transcribe audio.");
    expect(covered.indexedExternalTools.find(({ name }) => name === "session_search")?.summary).toBe("Search past sessions.");
    expect(covered.description).toStartWith(buildCoreCodemodeDescription(new Set(loadout.callable.map((t) => t.name))));
    expect(covered.description).not.toContain("notes(...)");
    expect(CORE_CODEMODE_DESCRIPTION).toEndWith('help() lists all helpers; use help("files" | "jobs" | "state" | "mcp" | "output" | "options") for details.');
    expect(CORE_CODEMODE_DESCRIPTION).toContain("not a third editor");
    expect(CORE_CODEMODE_DESCRIPTION).toContain("write.bytes");
    expect(CORE_CODEMODE_DESCRIPTION).toContain("top-level variables matching host globals (e.g. text, raw");
    expect(CORE_CODEMODE_DESCRIPTION).not.toMatch(/\bmodels\b/);
    expect(buildCoreCodemodeDescription(new Set(["read", "bash", "grep", "find"]))).toContain("Prefer built-in grep()/find() over $ rg/grep/find/fd");
    expect(buildCoreCodemodeDescription(new Set(["read", "bash", "grep", "ffind"]))).toContain("Prefer built-in grep()/ffind() over $ rg/grep/find/fd");
    expect(buildCoreCodemodeDescription(new Set(["read", "bash", "grep"]))).toContain("Prefer built-in grep() over $ rg/grep");
    expect(buildCoreCodemodeDescription(new Set(["read", "bash", "grep"]))).toContain("e.g. text, raw, read, write, edit, grep, trash");
    expect(buildCoreCodemodeDescription(new Set(["read", "bash", "find"]))).toContain("Prefer built-in find() over $ find/fd");
    expect(buildCoreCodemodeDescription(new Set(["read", "bash", "ffind"]))).toContain("Prefer built-in ffind() over $ find/fd");
    expect(buildCoreCodemodeDescription(new Set(["read", "bash", "ffind"]))).toContain("e.g. text, raw, read, write, edit, ffind, trash");
    expect(buildCoreCodemodeDescription(new Set(["read", "bash"]))).toContain("Use $ for shell content/file search.");
    expect(buildCoreCodemodeDescription(new Set(["read", "bash"]))).not.toContain("Prefer built-in grep");
    expect(compactFirstSentence("Graft with { text, refs? } blocks. Second sentence.")).toBe("Graft with { text, refs? } blocks.");

    const names = (t3IndexPrefixes?: string[]) => buildCodemodeLoadout(loadout, {
      hasMcpServersSection: false, t3IndexPrefixes,
    }).indexedExternalTools.map(({ name }) => name);
    expect(names()).toEqual([
      "grouped-plugin", "late-plugin", "mcp__docs__fetch", "mcp__t3_code__foo", "read_audio", "session_search",
    ]);
    expect(names([])).toContain("mcp__t3-code__foo");
    expect(names(["mcp__t3_code__"])).not.toContain("mcp__t3_code__foo");
  });

  test("preserves verbatim ordered guidelines even for skipped summary lines", () => {
    const result = buildCodemodeLoadout(fixture());
    expect(result.preservedGuidelines).toEqual([
      { toolName: "mcp__docs__fetch", guidelines: ["Cite all consulted docs."] },
      { toolName: "mcp__t3-code__foo", guidelines: [continuedGuideline, "Second rule"] },
      { toolName: "read", guidelines: ["Use the original text only."] },
    ]);
    expect(result.description).toContain(`mcp__t3-code__foo:\n${continuedGuideline}\nSecond rule`);
    expect(result.description).not.toContain("Do not expose this rule.");
    expect(result.description).not.toContain("inactive_direct");
  });

  test("is byte-stable on reordering and MCP reconnects with unchanged effective metadata", () => {
    const loadout = fixture();
    const mcpName = "mcp__docs__fetch";
    const reconnect = (readiness: string, timestamp: number) => (tool: { name: string }) => ({
      ...tool, readiness, timestamp, connectionCount: timestamp, path: "/tmp/mcp",
    });
    const disconnected = {
      ...loadout,
      callable: loadout.callable.map(reconnect("disconnected", 111)),
    };
    const reconnected = {
      ...loadout,
      callable: [...loadout.callable].reverse().map(reconnect("ready", 222)),
      declared: [...loadout.declared].reverse(),
      registered: [...loadout.registered].reverse(),
      getNamespace: (name: string) => name === mcpName ? "docs" : loadout.getNamespace(name),
    };
    const before = buildCodemodeLoadout(disconnected, { branchHistoricalToolNames: ["z", "a"] });
    const after = buildCodemodeLoadout(reconnected, { branchHistoricalToolNames: ["a", "z"] });
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(after.description).not.toMatch(/disconnected|ready|\/tmp\/mcp|111|222/);
  });

  test("accepts Pi's readonly loadout and namespace metadata without adaptation", () => {
    const tool = { name: "mcp__docs__get" };
    const loadout = {
      declared: [] as const,
      callable: [tool] as const,
      registered: [tool] as const,
      getNamespace: () => ({ name: "mcp__docs", aliases: ["docs"] as const }),
      getExposure: () => "codemode" as const,
      getPromptGuidelines: () => ["Use primary sources."] as const,
    };
    expect(piBuild(loadout).indexedExternalTools).toEqual([]);
    expect(piBuild(loadout).preservedGuidelines).toEqual([{ toolName: tool.name, guidelines: ["Use primary sources."] }]);
    expect(resolveMcpServerTools("docs", loadout.callable, loadout.getNamespace)?.$call("get")).toBe(tool);
  });
});

describe("resolveMcpServerTools", () => {
  test("supports server aliases, exact lookup, special methods, and related-server isolation", () => {
    const tools = ["mcp__a_b__run_job", "mcp__a_b__then", "mcp__a_b__a.b", "mcp__other__run_job", "run_job"]
      .map((name) => ({ name }));
    const getNamespace = (name: string) => name.startsWith("mcp__a_b__") ? "mcp__a_b"
      : name.startsWith("mcp__other__") ? "mcp__other" : undefined;
    const server = resolveMcpServerTools("a-b", tools, getNamespace)!;
    expect(server.namespace).toBe("mcp__a_b");
    expect(server.$tools()).toEqual(["a.b", "run_job", "then"]);
    expect(server.resolveMethod("run-job")).toBe(tools[0]);
    expect(server.$call("run-job")).toBeUndefined();
    expect(server.$call("then")).toBe(tools[1]);
    expect(server.$call("a.b")).toBe(tools[2]);
    expect(resolveMcpServerTools("missing", tools, getNamespace)).toBeUndefined();
  });

  test("rejects server collisions even for an exact spelling", () => {
    const tools = [{ name: "mcp__a_b__x" }, { name: "mcp__a-b__y" }];
    const getNamespace = (name: string) => name === tools[0]?.name ? "mcp__a_b" : "mcp__a-b";
    for (const name of ["a-b", "a_b", "mcp__a_b"]) {
      expect(() => resolveMcpServerTools(name, tools, getNamespace)).toThrow(McpAmbiguousServerError);
    }
  });

  test("rejects ambiguous method aliases while allowing exact $call", () => {
    const tools = [{ name: "mcp__docs__a-b" }, { name: "mcp__docs__a_b" }];
    const server = resolveMcpServerTools("docs", tools, () => "docs")!;
    expect(server.$tools()).toEqual(["a-b", "a_b"]);
    expect(() => server.resolveMethod("a-b")).toThrow(McpAmbiguousMethodError);
    expect(() => server.resolveMethod("a_b")).toThrow(McpAmbiguousMethodError);
    expect(server.$call("a-b")).toBe(tools[0]);
    expect(server.$call("a_b")).toBe(tools[1]);
  });
});

describe("schema and help", () => {
  const schema = {
    type: "object",
    required: ["query", "filters"],
    properties: {
      query: { type: "string", description: "Search terms.\nDo not include */ in the comment." },
      "search-mode": { enum: ["fuzzy", "exact", null] },
      filters: { type: "array", items: { type: "object", required: ["label"], properties: {
        label: { const: "docs" },
        weight: { anyOf: [{ type: "integer" }, { type: "null" }] },
        enabled: { oneOf: [{ type: "boolean" }, { const: "default" }] },
      } } },
      nested: { type: ["number", "string"] },
    },
  };
  const snapshot: CatalogSnapshot = {
    callable: [
      { name: "session-search", parameters: schema, description: "Search the transcript." },
      { name: "mcp__reference_docs__get_document", parameters: { type: "object", additionalProperties: false } },
      { name: "mcp__reference_docs__delete_secret", description: "Hidden tool." },
      { name: "tool_search", description: "Model only." },
    ],
    getNamespace: (name) => name.startsWith("mcp__") ? "mcp__reference_docs" : undefined,
    getExposure: (name) => name.endsWith("_secret") ? "hidden" : name === "tool_search" ? "model-only" : "codemode",
    getPromptGuidelines: (name) => name === "session-search" ? ["  Report provenance.\nAlways.", "  Report provenance.\nAlways."] : [],
    keptHelpers: [{ name: "groupDocs", signature: "groupDocs(ids: string[]): Map<string, string[]>", description: "Group documents.", promptGuidelines: ["Deduplicate IDs."] }],
  };

  test("renders a deterministic declaration with nested types and safe comments", () => {
    expect(formatJsonSchemaAsTs("example-tool", "Search the transcript.", schema)).toBe(`/** Search the transcript. */
declare const tools: {
  "example-tool"(args: {
    filters: Array<{
      enabled?: boolean | "default";
      label: "docs";
      weight?: number | null;
    }>;
    nested?: number | string;
    /** Search terms. Do not include * / in the comment. */
    query: string;
    "search-mode"?: "fuzzy" | "exact" | null;
  }): Promise<unknown>;
};`);
    expect(formatJsonSchemaAsTs("map", "", { type: "object", additionalProperties: { type: "boolean" } })).toContain("Record<string, boolean>");
    expect(formatJsonSchemaAsTs("arr", "", { type: "array", items: { anyOf: [{ type: "string" }, { type: "null" }] } })).toContain("Array<string | null>");
    expect(formatJsonSchemaAsTs("empty", "", false)).toContain("args: never");
    expect(formatJsonSchemaAsTs("unknownTool", "", undefined)).toContain("args: unknown");

    // Object schema with constraint-only anyOf (e.g. codex_research) must render properties instead of collapsing to unknown
    const anyOfReqTs = formatJsonSchemaAsTs("codex_research", "Live web research", {
      type: "object",
      additionalProperties: false,
      properties: {
        search_query: {
          type: "array",
          description: "Search queries to execute",
          items: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        },
        open: {
          type: "array",
          items: { type: "object", properties: { ref_id: { type: "string" } }, required: ["ref_id"] },
        },
        structured: { type: "boolean" },
      },
      anyOf: [{ required: ["search_query"] }, { required: ["open"] }],
    });
    expect(anyOfReqTs).not.toContain("args: unknown");
    expect(anyOfReqTs).toContain("search_query?: Array<{");
    expect(anyOfReqTs).toContain("open?: Array<{");
    expect(anyOfReqTs).toContain("structured?: boolean;");
    expect(anyOfReqTs).toContain("search_query");

    // Object schema with shared parent properties + branch-specific properties merges parent properties into each branch
    const mixedAnyOfTs = formatJsonSchemaAsTs("mixed_action", "", {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      anyOf: [
        { properties: { mode: { const: "a" }, count: { type: "number" } }, required: ["mode", "count"] },
        { properties: { mode: { const: "b" } }, required: ["mode"] },
      ],
    });
    expect(mixedAnyOfTs).toContain("id: string;");
    expect(mixedAnyOfTs).toContain('mode: "a";');
    expect(mixedAnyOfTs).toContain("count: number;");
    expect(mixedAnyOfTs).toContain('mode: "b";');
  });

  test("lists and documents topics, globals, tools, namespaces, and kept helpers", () => {
    const index = help(undefined, snapshot);
    expect(index).toContain("Topics: files, jobs, state, mcp");
    expect(index).toContain("External tools: session_search");
    expect(index).toContain("MCP namespaces: mcp__reference_docs");
    expect(index).toContain("MCP tools: mcp__reference_docs__get_document");
    expect(index).toContain("Kept helpers: groupDocs");
    expect(index).not.toMatch(/delete_secret|tool_search/);
    for (const [topic, text] of [["files", "postlude raw block"], ["jobs", "kill deadline"], ["state", "keep.save(name)"], ["mcp", "ns.$call"]] as const) {
      expect(help(topic, snapshot)).toContain(text);
    }
    for (const name of HOST_GLOBAL_NAMES) expect(help(name, snapshot)).not.toStartWith("No help");
    expect(help("read.json", snapshot)).toContain("read.json(path: string)");
    expect(help("groupDocs", snapshot)).toContain("groupDocs(ids: string[]): Map<string, string[]>\nGroup documents.\n\nGuidelines:\nDeduplicate IDs.");
    const tool = help("session_search", snapshot);
    expect(tool).toBe(`${formatJsonSchemaAsTs("session_search", "Search the transcript.", schema)}\n\nGuidelines:\n  Report provenance.\nAlways.`);
    expect(tool).toBe(describeTool("session-search", snapshot));
    expect(help("reference-docs", snapshot)).toBe(describeNamespace("mcp__reference_docs", snapshot));
    expect(help("reference-docs", snapshot)).toContain("get_document({})");
    expect(help("reference-docs.get-document", snapshot)).toContain("mcp__reference_docs__get_document(args: Record<string, never>)");
    expect(help("tool_search", snapshot)).toStartWith("No help");
    expect(describeTool("mcp__reference_docs__delete_secret", snapshot)).toStartWith("No callable tool");
  });

  test("search uses live callable tools, namespace aliases, normalized names and limits", () => {
    expect(searchTools("search transcript", snapshot).map(({ name }) => name)).toEqual(["session-search"]);
    expect(searchTools("get-document", snapshot, { namespace: "reference-docs" }).map(({ name }) => name))
      .toEqual(["mcp__reference_docs__get_document"]);
    expect(searchTools("", snapshot, { limit: 1 })).toHaveLength(1);
    expect(searchTools("", snapshot, { namespace: "missing" })).toEqual([]);
    expect(searchTools("", snapshot, { limit: 0 })).toEqual([]);
    // Round-7 P0 regression: default limit 15 on searchTools("") must NOT truncate describeNamespace() or help()
    const bigTools = [
      ...Array.from({ length: 12 }, (_, i) => ({ name: `mcp__alpha__t${i}`, description: "Alpha tool" })),
      ...Array.from({ length: 12 }, (_, i) => ({ name: `mcp__zeta__t${i}`, description: "Zeta tool" })),
      { name: "codemode", description: "Self" },
    ];
    const bigSnap = { callable: bigTools };
    expect(searchTools("", bigSnap)).toHaveLength(15);
    expect(searchTools("", bigSnap, { full: true })).toHaveLength(24);
    const nsList = describeNamespace(undefined, bigSnap);
    expect(nsList).toContain("mcp__alpha (12 tools)");
    expect(nsList).toContain("mcp__zeta (12 tools)");
    expect(help(undefined, bigSnap)).toContain("24 across 2 namespaces");
    expect(help(undefined, bigSnap)).toContain("mcp__alpha (12)");
    expect(help(undefined, bigSnap)).toContain("mcp__zeta (12)");
    // Round-8 P2 regression: exact canonical calls round-trip through searchTools even with matchNameOnly
    expect(searchTools('mcp("alpha").t0', bigSnap, { matchNameOnly: true, namesOnly: true })[0]).toEqual({
      call: 'mcp("alpha").t0',
    });
    const bashSnap = { callable: [{ name: "bash", description: "Shell" }, { name: "mcp__t3_code__request_secret", description: "Ask $ secret" }] };
    expect(searchTools("$", bashSnap, { namesOnly: true })[0]).toEqual({ call: "$" });
    // Round-9 P2 regressions: partial mcp("ns") queries + omit description in structured namesOnly
    expect(searchTools('mcp("alpha")', bigSnap, { namesOnly: true })).toHaveLength(12);
    expect(searchTools('mcp("alpha").t1', bigSnap, { namesOnly: true }).some((r) => r.call === 'mcp("alpha").t1')).toBe(true);
    const structNames = describeNamespace("alpha", bigSnap, { structured: true, namesOnly: true });
    expect("tools" in structNames && structNames.tools?.[0]).toEqual({ name: "t0", call: 'mcp("alpha").t0' });
    expect(searchTools("secret", snapshot)).toEqual([]);
    const next = { ...snapshot, callable: [{ name: "late-registration" }] };
    expect(searchTools("late_registration", next)).toHaveLength(1);
    expect(help(undefined, next)).toContain("External tools: late_registration");
  });

  test("help topics stay aligned with grep exclude, diff showFormat/patch, async mcp helpers, $.raw, quiet, and exit/state docs", () => {
    expect(help(undefined, snapshot)).toContain('help("<global>")');
    expect(help("files", { ...snapshot, callable: [...snapshot.callable, { name: "grep" }, { name: "find" }] })).toContain("exclude?");
    expect(help("files", snapshot)).toContain("offset/limit slices");
    expect(help("jobs", snapshot)).toContain("$.raw(val)");
    expect(help("shell", snapshot)).toBe(help("jobs", snapshot));
    expect(describeTool("classify", snapshot)).toContain('help("classify")');
    expect(describeTool("llm", snapshot)).toContain('help("llm")');
    expect(describeTool("read.hex", snapshot)).toContain('help("read.hex")');
    const writeSnap = {
      callable: [{
        name: "write",
        description: "Write UTF-8 file",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
            expectedHash: { type: "string" },
            undoToken: { type: "string" },
            mutationOp: { type: "string" },
          },
          required: ["path"],
        },
      }],
    };
    expect(describeTool("write", writeSnap)).not.toContain("undoToken");
    expect(describeTool("write", writeSnap)).not.toContain("mutationOp");
    const writeSchema = describeToolSchema("write", writeSnap);
    expect(Object.keys((writeSchema?.parameters as { properties: Record<string, unknown> }).properties)).toEqual([
      "path",
      "content",
      "expectedHash",
    ]);
    expect(help("jobs", snapshot)).toContain(".quiet()");
    expect(help("state", snapshot)).toContain("exit(value?)");
    expect(help("state", snapshot)).toContain("sleep(ms)");
    expect(help("mcp", snapshot)).toContain("await ns.$tools()");
    expect(help("output", snapshot)).toContain("showFormat?: boolean; patch?: boolean");
    expect(help("describeTool", snapshot)).toContain("signatureOnly");
    expect(help("describeTool", snapshot)).toContain("argsOnly");
  });

  test("searchTools namesOnly omits params while compact keeps { call, params }", () => {
    const localSnap: CatalogSnapshot = {
      callable: [
        {
          name: "mcp__docs__query_docs",
          description: "Query documentation pages.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" }, limit: { type: "number" } },
            required: ["query"],
          },
        },
      ],
      getNamespace: (n) => (n.startsWith("mcp__docs__") ? "mcp__docs" : undefined),
    };
    const names = searchTools("query_docs", localSnap, { namesOnly: true });
    const compact = searchTools("query_docs", localSnap, { compact: true });
    expect(names).toEqual([{ call: 'mcp("docs").query_docs' }]);
    expect(compact).toEqual([{ call: 'mcp("docs").query_docs', params: "query, limit?" }]);
  });

  test("describeTool unwraps pure MCP envelope outputSchema and makes signatureOnly param comments tighter than argsOnly", () => {
    const snap = {
      callable: [
        {
          name: "mcp__t3_code__html_preview",
          description: "Preview HTML page.",
          parameters: {
            type: "object",
            properties: {
              html: {
                type: "string",
                description:
                  "Inline HTML document to render in headless preview. Supports full CSS, inline scripts, and theme variables from the host.",
              },
            },
          },
          outputSchema: {
            type: "object",
            properties: {
              _meta: { type: "object" },
              content: { type: "array", items: { type: "object" } },
              isError: { type: "boolean" },
            },
            required: ["content"],
          },
        },
      ],
      getNamespace: (n: string) => (n.startsWith("mcp__t3_code__") ? "mcp__t3_code" : undefined),
    };
    const sig = describeTool("t3_code.html_preview", snap, { signatureOnly: true });
    const args = describeTool("t3_code.html_preview", snap, { argsOnly: true });
    expect(sig).toContain("unwrapped MCP object or string");
    expect(sig).not.toContain("content: Array");
    expect(sig.length).toBeLessThan(args.length);
    expect(args).toContain("Supports full CSS, inline scripts");
    expect(sig).not.toContain("Supports full CSS, inline scripts");
  });

  test("docs align trash ENOENT/ignoreMissing, output channel order, and fuzzy find hints", () => {
    expect(CORE_CODEMODE_DESCRIPTION).toContain("ignoreMissing");
    expect(CORE_CODEMODE_DESCRIPTION).toContain("ENOENT");
    const filesWithSearch = help("files", { ...snapshot, callable: [...snapshot.callable, { name: "grep" }, { name: "find" }] });
    expect(filesWithSearch).toContain("ignoreMissing");
    expect(filesWithSearch).toContain("fuzzy");
    expect(help("output", snapshot)).toContain("text() blocks");
    expect(help("output", snapshot)).toContain("<console_output>");
  });

  test("review round-1: non-MCP { content: string } schema is preserved and signatureOnly splits Chinese sentences", () => {
    const snap: CatalogSnapshot = {
      callable: [
        {
          name: "local_document",
          description: "Read local document.",
          parameters: {
            type: "object",
            properties: {
              lang: { type: "string", description: "指定搜索语言。省略时使用默认语言。" },
            },
          },
          outputSchema: {
            type: "object",
            properties: {
              content: { type: "string" },
            },
            required: ["content"],
          },
        },
      ],
    };
    const full = describeTool("local_document", snap);
    const sig = describeTool("local_document", snap, { signatureOnly: true });
    expect(full).toContain("content: string;");
    expect(full).not.toContain("unwrapped MCP object or string");
    expect(sig).toContain("content: string;");
    expect(sig).toContain("指定搜索语言。");
    expect(sig).not.toContain("省略时使用默认语言。");
  });

  test("review round-2: tuple/block content envelopes unwrap consistently and em-dash e.g. does not truncate prematurely", () => {
    const snap: CatalogSnapshot = {
      callable: [
        {
          name: "mcp__review__tuple",
          description: "Tuple content envelope.",
          parameters: {
            type: "object",
            properties: {
              fmt: { type: "string", description: "Two formats—e.g. JSON or YAML. More details." },
            },
          },
          outputSchema: {
            type: "object",
            properties: {
              content: {
                type: ["array"],
                prefixItems: [{ type: "object", properties: { type: { const: "text" }, text: { type: "string" } } }],
                minItems: 1,
                items: false,
              },
            },
            required: ["content"],
          },
        },
        {
          name: "doc_blocks",
          description: "Local tool returning content blocks.",
          parameters: { type: "object", properties: {} },
          outputSchema: {
            type: "object",
            properties: {
              content: {
                type: "array",
                items: { type: "object", properties: { type: { type: "string" }, text: { type: "string" } } },
              },
            },
            required: ["content"],
          },
        },
      ],
      getNamespace: (n) => (n.startsWith("mcp__review__") ? "mcp__review" : undefined),
    };
    const tupleDoc = describeTool("review.tuple", snap, { signatureOnly: true });
    expect(tupleDoc).toContain("unwrapped MCP object or string");
    expect(tupleDoc).toContain("Two formats—e.g. JSON or YAML.");
    expect(tupleDoc).not.toContain("More details.");

    const localBlocksDoc = describeTool("doc_blocks", snap);
    expect(localBlocksDoc).toContain("unwrapped MCP object or string");
  });

  test("maps ask_user_question to global ask, keeps argsOnly concise without outputSchema, and clarifies read BOM & grep context docs", () => {
    const snap: CatalogSnapshot = {
      callable: [
        {
          name: "ask_user_question",
          description: "Ask the user clarifying questions.",
          parameters: { type: "object", properties: { questions: { type: "array" } }, required: ["questions"] },
        },
        {
          name: "notes",
          description: "Read or update notes.",
          parameters: { type: "object", properties: { reviewed: { type: "boolean", description: "Attest current revision." } } },
        },
        { name: "grep", description: "Search contents." },
      ],
    };
    const found = searchTools("ask_user_question", snap);
    expect(found[0]).toMatchObject({ call: "ask", backendCall: "tools.ask_user_question" });
    expect(describeTool("ask_user_question", snap)).toContain("Call directly as ask(questions)");

    const notesArgsOnly = describeTool("notes", snap, { argsOnly: true });
    expect(notesArgsOnly).toContain("): Promise<unknown>;");
    expect(notesArgsOnly).not.toContain("omitted; argsOnly");

    expect(help("files", snap)).toContain("strips leading UTF-8 BOM on line 1");
    expect(help("files", snap)).toContain("context lines appear in plain output");
    expect(help("files", snap)).toContain("context >= 1");
  });

  test("describeToolSchema normalizes hyphenated MCP namespace and help('state') documents sandbox runtime bounds", () => {
    const hyphenSnap: CatalogSnapshot = {
      callable: [
        {
          name: "mcp__t3-code__t3_theme_read",
          description: "Read themes.",
          parameters: { type: "object", properties: {} },
        },
      ],
      getNamespace: (n: string) => (n.startsWith("mcp__t3-code__") ? "mcp__t3-code" : undefined),
    };
    const schema = describeToolSchema("t3_code.t3_theme_read", hyphenSnap);
    const searchHit = searchTools("t3_theme_read", hyphenSnap)[0];
    expect(schema?.namespace).toBe("mcp__t3_code");
    expect(schema?.namespace).toBe(searchHit?.namespace);

    const fullNs = describeNamespace("t3_code", hyphenSnap, { full: true });
    expect(fullNs).toContain("MCP namespace: mcp__t3_code");
    expect(fullNs).not.toContain("MCP namespace: mcp__t3-code");

    const stateHelp = help("state", hyphenSnap);
    expect(stateHelp).toContain("Sandbox runtime:");
    expect(stateHelp).toContain("await sleep(ms)");
    expect(stateHelp).toContain("Uint8Array/TextEncoder");
  });

  test("dynamically trims absent adapter tools in loadout/help and merges custom toolAdapters config", () => {
    const bareLoadout = buildCodemodeLoadout({
      declared: [{ name: "read" }, { name: "bash" }, { name: "codemode" }],
      callable: [{ name: "read" }, { name: "bash" }, { name: "codex_research", description: "Web research." }],
      registered: [{ name: "read" }, { name: "bash" }, { name: "codex_research" }, { name: "codemode" }],
      getExposure: () => "direct",
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],

    });
    expect(bareLoadout.description).toContain("Terminal controls (keep.save)");
    expect(bareLoadout.description).not.toContain("ask_user_question");
    expect(bareLoadout.description).not.toContain("advisor");
    expect(bareLoadout.description).not.toContain("new_context");
    expect(bareLoadout.description).not.toContain("notes(...)");
    expect(bareLoadout.description).not.toContain("history(...)");
    expect(bareLoadout.description).not.toContain("- Search:");
    expect(bareLoadout.description).toContain("read, edit, write, modify, trash; preview");

    const bareSnap: CatalogSnapshot = {
      callable: [{ name: "read" }, { name: "codex_research", description: "Web research." }],
    };
    const bareDir = help(undefined, bareSnap);
    expect(bareDir).toContain("ai: classify, llm");
    expect(bareDir).toContain("control: sleep, exit, _");
    expect(bareDir).not.toContain("are also globals");
    expect(bareDir).not.toContain("search: ");
    expect(help("files", bareSnap)).not.toContain("- grep(");
    expect(help("files", bareSnap)).not.toContain("- find(");
    expect(help("files", bareSnap)).toContain("use $ for shell content/file search");
    expect(help("grep", bareSnap)).toContain("not available in this environment");
    expect(help("find", bareSnap)).toContain("not available in this environment");
    expect(help("find.paths", bareSnap)).toContain("not available in this environment");
    expect(help("ffind", bareSnap)).toContain("not available in this environment");
    expect(help("state", bareSnap)).not.toContain("await ask(");
    expect(help("state", bareSnap)).not.toContain("await advisor(");
    expect(help("state", bareSnap)).toContain("await keep.save(");
    expect(help("ask", bareSnap)).toContain("not available in this environment");
    expect(help("advisor", bareSnap)).toContain("not available in this environment");

    const merged = parseToolAdapters([
      { tool: "advisor", disabled: true },
      { tool: "custom_gate", kind: "terminal", inject: "cellEvidence", responseFormat: "raw", stateDoc: "- await tools.custom_gate(): custom gate" },
    ]);
    expect(merged.some((a) => a.tool === "advisor")).toBe(false);
    expect(merged.find((a) => a.tool === "custom_gate")).toMatchObject({
      tool: "custom_gate",
      kind: "terminal",
      inject: "cellEvidence",
      responseFormat: "raw",
    });

    // Invalid global names & collisions are ignored while preserving defaults;
    // renaming a default adapter clears stale stateDoc and updates help("<newGlobal>") + help("<oldGlobal>").
    const invalidGlobal = parseToolAdapters([
      { tool: "ask_user_question", global: "not a function" },
      { tool: "advisor", global: "read" },
      { tool: "custom_tool", kind: "direct", global: "ask" },
    ]);
    expect(invalidGlobal.find((a) => a.tool === "ask_user_question")?.global).toBe("ask");
    expect(invalidGlobal.find((a) => a.tool === "advisor")?.global).toBe("advisor");
    expect(invalidGlobal.find((a) => a.tool === "custom_tool")?.global).toBeUndefined();

    const renamed = parseToolAdapters([
      { tool: "ask_user_question", global: "prompt" },
      { tool: "advisor", disabled: true },
    ]);
    expect(renamed.find((a) => a.tool === "ask_user_question")?.stateDoc).toBeUndefined();
    const renamedSnap: CatalogSnapshot = {
      callable: [
        { name: "ask_user_question", description: "Ask user." },
        { name: "advisor", description: "Advisor stub." },
      ],
      getPromptGuidelines: (n) => (n === "ask_user_question" ? ["G1-ask_user_question"] : []),
      toolAdapters: renamed,
    };
    expect(help("state", renamedSnap)).toContain("- await prompt(questions):");
    expect(help("state", renamedSnap)).not.toContain("- await ask(");
    const promptDoc = help("prompt", renamedSnap);
    expect(promptDoc).toContain("// Call directly as prompt(questions)");
    expect(promptDoc).toContain("G1-ask_user_question");
    expect(help("ask", renamedSnap)).toContain('No help for "ask"');
    const disabledAdvDoc = help("advisor", renamedSnap);
    expect(disabledAdvDoc).not.toContain("end this cell");
    expect(disabledAdvDoc).toContain("advisor(");
  });

  test("formats reserved MCP method names with $call and narrows help(files) lead for grep-only hosts", () => {
    const snap: CatalogSnapshot = {
      callable: [
        { name: "grep", description: "Search content", parameters: { type: "object", properties: {} } },
        { name: "mcp__demo__then", description: "Reserved JS method", parameters: { type: "object", properties: {} } },
        { name: "mcp__demo__ping", description: "Normal method", parameters: { type: "object", properties: {} } },
      ],
    };
    const filesHelp = help("files", snap);
    expect(filesHelp).toContain("Use grep to locate content");
    expect(filesHelp).not.toContain("Use grep, find, or find.paths");
    const searchHits = searchTools("then", snap, { compact: true }) as Array<{ call: string }>;
    expect(searchHits[0]?.call).toBe('mcp("demo").$call("then")');
    const nsStruct = describeNamespace("demo", snap, { structured: true }) as { tools: Array<{ name: string; call: string }> };
    expect(nsStruct.tools.find((t) => t.name === "then")?.call).toBe('mcp("demo").$call("then")');
    expect(nsStruct.tools.find((t) => t.name === "ping")?.call).toBe('mcp("demo").ping');
    const doc = describeTool("demo.then", snap);
    expect(doc).toContain('mcp("demo").$call("then", args)');
  });

  test("help(custom direct adapter/grep/find/ffind) surfaces concrete parameter schemas instead of undefined type stubs", () => {
    const adapters = parseToolAdapters([
      { tool: "notes", global: "notes", kind: "direct" },
      { tool: "history", global: "history", kind: "direct", readOnly: true },
    ]);
    const snap: CatalogSnapshot = {
      callable: [
        { name: "grep", description: "Search content", parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
        { name: "find", description: "Find paths", parameters: { type: "object", properties: { pattern: { type: "string" } } } },
        { name: "notes", description: "Read or update notebook.", parameters: { type: "object", properties: { sections: { type: "object" }, reviewed: { type: "boolean" } } } },
        { name: "history", description: "Search earlier conversation.", parameters: { type: "object", properties: { query: { type: "string" }, list: { type: "boolean" } } } },
      ],
      toolAdapters: adapters,
    };
    const notesHelp = help("notes", snap);
    expect(notesHelp).toContain("sections?:");
    expect(notesHelp).toContain("reviewed?:");
    expect(notesHelp).not.toContain("NotesArgs");
    const histHelp = help("history", snap);
    expect(histHelp).toContain("query?:");
    expect(histHelp).toContain("list?:");
    expect(histHelp).not.toContain("HistoryArgs");
    const jobsHelp = help("jobs", snap);
    expect(jobsHelp).toContain("T3 keep-alive");
    expect(jobsHelp).toContain("PI_CODEMODE_KEEPALIVE_MS");
    const grepHelp = help("grep", snap);
    expect(grepHelp).not.toContain("GrepArgs");
    expect(grepHelp).toContain("structured?");
    const findHelp = help("find", snap);
    expect(findHelp).not.toContain("FindArgs");
    expect(findHelp).toContain("glob?");
    expect(help("ffind", snap)).not.toContain("FfindArgs");
  });

  test("search resolves MCP conflicts from all visible methods per request", () => {
    let hide = false;
    const snapshot: CatalogSnapshot = {
      callable: [
        { name: "mcp__one__get-a", description: "Primary" },
        { name: "mcp__one__get_a", description: "Secondary" },
        { name: "mcp__two__get_a", description: "Other" },
      ],
      getExposure: (name) => hide && name.endsWith("get-a") ? "hidden" : "deferred",
    };
    expect(searchTools("secondary", snapshot)[0]?.call).toBe('mcp("one").$call("get_a")');
    expect(searchTools("", snapshot, { namespace: "two" })[0]?.call).toBe('mcp("two").get_a');
    hide = true;
    expect(searchTools("", snapshot, { full: true }).map(t => t.call)).toEqual(['mcp("one").get_a', 'mcp("two").get_a']);
  });

  test("B8/A8: hyphenated and alias-colliding MCP methods preserve exact names and use $call across discovery APIs", () => {
    const snap = {
      callable: [
        { name: "mcp__demo__read-file", description: "Read hyphenated file.", parameters: { type: "object", properties: { x: { type: "string" } } } },
        { name: "mcp__demo__read_file", description: "Read underscored file.", parameters: { type: "object", properties: { x: { type: "string" } } } },
        { name: "mcp__lab__9-lives", description: "Digit-leading hyphenated tool." },
        { name: "mcp__lab__9_lives", description: "Digit-leading underscored tool." },
        { name: "mcp__lab__normal", description: "Plain tool." },
      ],
      getExposure: () => "deferred",
    };
    const dtHyphen = describeTool("mcp__demo__read-file", snap);
    expect(dtHyphen).toContain('mcp("demo").$call("read-file", args)');
    const dtUnder = describeTool("mcp__demo__read_file", snap);
    expect(dtUnder).toContain('mcp("demo").$call("read_file", args)');
    const dt9 = describeTool("mcp__lab__9-lives", snap);
    expect(dt9).toContain('mcp("lab").$call("9-lives", args)');
    // Reverse lookup using exact $call expression works even under alias collision
    expect(describeTool('mcp("lab").$call("9-lives")', snap)).toContain("Digit-leading hyphenated tool.");
    expect(describeTool('mcp("lab").$call("9_lives")', snap)).toContain("Digit-leading underscored tool.");
    const hits = searchTools("read", snap, { compact: true });
    const calls = hits.map((h) => h.call);
    expect(calls).toContain('mcp("demo").$call("read-file")');
    expect(calls).toContain('mcp("demo").$call("read_file")');
    const nsInfo = describeNamespace("demo", snap, { structured: true });
    expect("tools" in nsInfo).toBe(true);
    if ("tools" in nsInfo) {
      const nsCalls = (nsInfo.tools ?? []).map((t) => t.call);
      expect(nsCalls).toContain('mcp("demo").$call("read-file")');
      expect(nsCalls).toContain('mcp("demo").$call("read_file")');
    }
    expect(describeTool("mcp__lab__normal", snap)).toContain('mcp("lab").normal(args)');
  });

  test("B9/A9: help('files') recommends ffind (not find) on ffind-only hosts", () => {
    const ffindOnly = {
      callable: [{ name: "ffind", description: "Fuzzy find" }],
      getExposure: () => "codemode",
    };
    const filesHelp = help("files", ffindOnly);
    expect(filesHelp).toContain("Use ffind to locate files");
    expect(filesHelp).not.toContain("Use find or find.paths");
    const grepFfind = {
      callable: [
        { name: "grep", description: "Search content" },
        { name: "ffind", description: "Fuzzy find" },
      ],
      getExposure: () => "codemode",
    };
    expect(help("files", grepFfind)).toContain("Use grep, or ffind to locate content/files");
  });

  test("B12/A12: help('preview') and help('table') list exact runtime option keys", () => {
    const snap = { callable: [], getExposure: () => "codemode" };
    const prevHelp = help("preview", snap);
    expect(prevHelp).toContain("maxDepth?");
    expect(prevHelp).toContain("maxItems?");
    expect(prevHelp).toContain("maxStringChars?");
    expect(prevHelp).toContain("maxTotalChars?");
    expect(prevHelp).not.toContain("maxChars?");
    expect(prevHelp).not.toContain("maxArrayItems?");
    expect(prevHelp).not.toContain("maxObjectKeys?");
    const tableHelp = help("table", snap);
    expect(tableHelp).toContain("maxColumns?");
    expect(tableHelp).toContain("maxTotalChars?");
  });

  test("help() index lists extension namespaces in control, uses ns.method for grouped adapters, and excludes terminal controls from External tools", () => {
    const adapters = parseToolAdapters([
      { tool: "notes", global: "notes", kind: "direct" },
      { tool: "acm_tree", namespace: "acm", method: "tree", kind: "direct", readOnly: true },
      { tool: "acm_path", namespace: "acm", method: "path", kind: "direct", readOnly: true },
      { tool: "acm_read", namespace: "acm", method: "read", kind: "direct", positionalArgs: ["ref"], readOnly: true },
      { tool: "acm_search", namespace: "acm", method: "search", kind: "direct", positionalArgs: ["query"], readOnly: true },
      { tool: "acm_graft", namespace: "acm", method: "graft", kind: "terminal", positionalArgs: ["to", "payload"] },
      { tool: "custom_gate", kind: "terminal", inject: "cellEvidence", responseFormat: "raw" },
    ]);
    const snap: CatalogSnapshot = {
      callable: [
        { name: "ask_user_question", description: "Ask user." },
        { name: "notes", description: "Read or update notebook." },
        { name: "session_search", description: "Search past sessions." },
        { name: "acm_tree", description: "Map branches.", parameters: { type: "object", properties: {} } },
        { name: "acm_path", description: "Walk causal ancestry. Pass { view: 'turns' } for compact view.", parameters: { type: "object", properties: { view: { type: "string" } } } },
        { name: "acm_read", description: "Read verbatim node.", parameters: { type: "object", properties: { ref: { type: "string" }, limit: { type: "integer" } }, required: ["ref"] } },
        { name: "acm_search", description: "Search branches.", parameters: { type: "object", properties: { query: { type: "string" }, scope: { type: "string" } }, required: ["query"] } },
        { name: "acm_graft", description: "Graft onto node. Commits atomically; keeps codemode VM alive unless clearVm: true.", parameters: { type: "object", properties: { to: { type: "string" }, payload: { type: "string" }, clearVm: { type: "boolean" } }, required: ["to", "payload"] } },
        { name: "custom_gate", description: "Terminal gate." },
      ],
      toolAdapters: adapters,
    };

    const index = help(undefined, snap);
    expect(index).toContain("control: ask, notes, acm, tools.custom_gate, sleep, exit, _");
    const externalLine = index.split("\n").find((line) => line.startsWith("External tools:"))!;
    expect(externalLine).toBe(
      "External tools: acm.path, acm.read, acm.search, acm.tree, notes, session_search (call via tools.<name>(...); notes/acm are also globals)",
    );
    expect(externalLine).not.toContain("acm_read");
    expect(externalLine).not.toContain("acm_graft");
    expect(externalLine).not.toContain("acm.graft");
    expect(externalLine).not.toContain("ask_user_question");
    expect(externalLine).not.toContain("custom_gate");

    // Namespace detail exposes schema-aware signatures & full untruncated descriptions
    const acmHelp = help("acm", snap);
    expect(acmHelp).toContain("- acm.tree(): Map branches.");
    expect(acmHelp).toContain("- acm.path(opts?): Walk causal ancestry. Pass { view: 'turns' } for compact view.");
    expect(acmHelp).toContain("- acm.read(ref, opts?): Read verbatim node.");
    expect(acmHelp).toContain("- acm.search(query, opts?): Search branches.");
    expect(acmHelp).toContain("- acm.graft(to, payload, opts?) [terminal]: Graft onto node. Commits atomically; keeps codemode VM alive unless clearVm: true.");
    expect(describeTool("acm.read", snap)).toContain("Call directly as acm.read(ref, opts?)");
    expect(help("state", snap)).toContain("- await acm.graft(to, payload, opts?)");
  });

  test("R1 regressions: describeTool resolves global aliases, loadout excludes terminal from direct values, help/describeTool show terminal marker and clean 0-arg hints", () => {
    const adapters = parseToolAdapters([
      { tool: "ping_backend", global: "ping", kind: "direct" },
      { tool: "req_extra", namespace: "ext", method: "run", kind: "direct", positionalArgs: ["id"] },
      { tool: "acm_tree", namespace: "acm", method: "tree", kind: "direct", readOnly: true },
      { tool: "acm_graft", namespace: "acm", method: "graft", kind: "terminal", positionalArgs: ["to", "payload"] },
      { tool: "term_bare", kind: "terminal", inject: "none", responseFormat: "raw" },
    ]);
    const snap: CatalogSnapshot = {
      callable: [
        { name: "ask_user_question", description: "Ask user.", parameters: { type: "object", properties: { questions: { type: "array" } }, required: ["questions"] } },
        { name: "ping_backend", description: "Ping server.", parameters: { type: "object", properties: {} } },
        { name: "req_extra", description: "Run op.", parameters: { type: "object", properties: { id: { type: "string" }, mode: { type: "string" } }, required: ["id", "mode"] } },
        { name: "acm_tree", description: "Map tree.", parameters: { type: "object", properties: {} } },
        { name: "acm_graft", description: "Graft branch.", parameters: { type: "object", properties: { to: { type: "string" }, payload: { type: "string" }, clearVm: { type: "boolean" } }, required: ["to", "payload"] } },
        { name: "term_bare", description: "Bare terminal.", parameters: { type: "object", properties: { dryRun: { type: "boolean" } } } },
      ],
      toolAdapters: adapters,
    };

    expect(describeTool("ping", snap)).toContain("Call directly as ping() (or tools.ping_backend())");
    expect(describeTool("ask", snap)).toContain("Call directly as ask(questions)");
    expect(describeTool("acm.graft", snap)).toContain("[terminal: seals cell]");
    expect(help("acm_graft", snap)).toContain("Terminal control (seals this cell).");
    expect(help("state", snap)).toContain("- await tools.term_bare(opts?)");
    expect(describeTool("term_bare", snap)).toContain("Call via tools.term_bare(opts?) [terminal: seals cell]");
    expect(help("ext", snap)).toContain("- ext.run(id, opts): Run op.");
    expect(searchTools("ext", snap, { matchNameOnly: true }).map((h) => h.call)).toEqual(["ext.run"]);
    expect(searchTools("", snap, { namespace: "acm" }).map((h) => h.call)).toEqual(["acm.graft", "acm.tree"]);
    expect(searchTools("pin", snap, { matchNameOnly: true }).map((h) => h.call)).toEqual(["ping"]);

    // Non-overlapping backing names still match & rank cleanly via adapter namespace/global aliases
    const aliasAdapters = parseToolAdapters([
      { tool: "ask_user_question", disabled: true },
      { tool: "health_check", global: "zenith", kind: "direct" },
      { tool: "backend_op", namespace: "ctx", method: "inspect", kind: "direct" },
    ]);
    const aliasSnap: CatalogSnapshot = {
      callable: [
        { name: "health_check", description: "Check service status." },
        { name: "backend_op", description: "Inspect node." },
        { name: "unrelated_doc", description: "Mentions zenith in prose." },
      ],
      toolAdapters: aliasAdapters,
    };
    expect(searchTools("zen", aliasSnap, { matchNameOnly: true }).map((h) => h.call)).toEqual(["zenith"]);
    expect(searchTools("zen", aliasSnap).map((h) => h.call)).toContain("zenith");
    expect(searchTools("ctx", aliasSnap, { matchNameOnly: true }).map((h) => h.call)).toEqual(["ctx.inspect"]);
    expect(searchTools("ctx.in", aliasSnap, { matchNameOnly: true }).map((h) => h.call)).toEqual(["ctx.inspect"]);
    expect(
      searchTools("inspect", {
        callable: [...aliasSnap.callable, { name: "other_inspect_v2", description: "Other tool." }],
        toolAdapters: aliasAdapters,
      }).map((h) => h.call)[0],
    ).toBe("ctx.inspect");
    expect(describeTool("ask", aliasSnap)).toContain('No callable tool named "ask"');
    // R6 disclosure checks: help("page.*"), help() lists page, describeNamespace("acm") works
    expect(help(undefined, snap)).toContain("page/page.put/page.list/page.pin");
    expect(help("page.put", snap)).toContain("PageMeta");
    expect(help("page.list", snap)).toContain("List visible session L2 pages");
    expect(help("page.pin", snap)).toContain("Pin (default true)");
    expect(describeNamespace("acm", snap)).toContain("Extension namespace: acm");

    const desc = buildCoreCodemodeDescription(new Set(snap.callable.map((t) => t.name)), adapters);
    expect(desc).toContain("Terminal controls (ask / acm.graft / tools.term_bare / keep.save) seal immediately.");
    expect(desc).toContain("both return unwrapped values; ping(...) is also a direct global; ext.run; acm.tree)");
    expect(desc).not.toContain("acm.tree / acm.graft)");
  });

  test("adapter helpDescription overrides backing tool description in help(<ns>) and help(<adapter>) without regex stripping", () => {
    const adapters = parseToolAdapters([
      {
        tool: "acm_graft",
        namespace: "acm",
        method: "graft",
        kind: "barrier",
        positionalArgs: ["to", "payload"],
        helpDescription: "Cross timeline mid-cell and continue post-barrier code on the new branch.",
      },
      {
        tool: "custom_barrier",
        namespace: "acm",
        method: "fallback",
        kind: "barrier",
      },
    ]);
    const snap: CatalogSnapshot = {
      callable: [
        {
          name: "acm_graft",
          description: "Raw tool description with prose that should be replaced by helpDescription.",
          parameters: { type: "object", properties: { to: { type: "string" }, payload: { type: "string" } } },
        },
        {
          name: "custom_barrier",
          description: "Preserves exact wording including Terminal control mentions.",
          parameters: { type: "object", properties: {} },
        },
      ],
      toolAdapters: adapters,
    };

    const nsHelp = help("acm", snap);
    expect(nsHelp).toContain("- acm.graft(to, payload) [barrier]: Cross timeline mid-cell and continue post-barrier code on the new branch.");
    expect(nsHelp).not.toContain("Raw tool description");
    expect(nsHelp).toContain("- acm.fallback() [barrier]: Preserves exact wording including Terminal control mentions.");

    const graftHelp = help("acm.graft", snap);
    expect(graftHelp).toContain("Barrier control");
    expect(graftHelp).toContain("Cross timeline mid-cell and continue post-barrier code on the new branch.");
    expect(graftHelp).not.toContain("Raw tool description");

    const fallbackHelp = help("acm.fallback", snap);
    expect(fallbackHelp).toContain("Preserves exact wording including Terminal control mentions.");
  });

  test("default global adapters (ask / advisor) apply configured helpDescription in single-topic help()", () => {
    const adapters = parseToolAdapters([
      { tool: "ask_user_question", helpDescription: "Ask for one decision, then stop." },
      { tool: "advisor", helpDescription: "Request a second opinion on the current work." },
    ]);
    const snap: CatalogSnapshot = {
      callable: [
        {
          name: "ask_user_question",
          description: "Backing ask prompt description.",
          parameters: { type: "object", properties: { questions: { type: "array" } }, required: ["questions"] },
        },
        {
          name: "advisor",
          description: "Backing advisor tool description.",
          parameters: { type: "object", properties: { focus: { type: "string" } } },
        },
      ],
      toolAdapters: adapters,
    };

    const askHelp = help("ask", snap);
    expect(askHelp).toContain("Ask for one decision, then stop.");
    expect(askHelp).not.toContain("Backing ask prompt description.");

    const advisorHelp = help("advisor", snap);
    expect(advisorHelp).toContain("Request a second opinion on the current work.");
    expect(advisorHelp).not.toContain("Backing advisor tool description.");
  });
});

describe("formatCompactToolSignature & tiered pinnedTools", () => {
  test("formats positional, nested array-of-objects, anyOf non-optional, control badges, and unwrapped returns cleanly", () => {
    // 1. Nested array-of-objects with positionalArgKey (ask) + terminal badge
    const askSig = formatCompactToolSignature({
      toolName: "ask_user_question",
      callExpr: "ask",
      adapter: { kind: "terminal", positionalArgKey: "questions" },
      parameters: {
        type: "object",
        required: ["questions"],
        properties: {
          questions: {
            type: "array",
            items: {
              type: "object",
              required: ["question", "header", "options"],
              properties: {
                question: { type: "string" },
                header: { type: "string" },
                options: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["label", "description"],
                    properties: {
                      label: { type: "string" },
                      description: { type: "string" },
                      preview: { type: "string" },
                    },
                  },
                },
                multiSelect: { type: "boolean" },
              },
            },
          },
        },
      },
    });
    expect(askSig).toBe(
      "ask(questions: Array<{ question, header, options: Array<{ label, description, preview? }>, multiSelect? }>) [terminal — seals cell]",
    );

    // 2. Optional-only object gets trailing ? (advisor)
    const advisorSig = formatCompactToolSignature({
      toolName: "advisor",
      callExpr: "advisor",
      adapter: { kind: "terminal" },
      parameters: { type: "object", properties: { focus: { type: "string" } } },
    });
    expect(advisorSig).toBe("advisor({ focus? }?) [terminal — seals cell]");

    // 3. anyOf required-alternative constraint omits trailing ? (codex-research / session_read)
    const codexSig = formatCompactToolSignature({
      toolName: "codex-research",
      callExpr: "tools.codex_research",
      parameters: {
        type: "object",
        properties: {
          search_query: {
            type: "array",
            items: { type: "object", required: ["q"], properties: { q: { type: "string" }, recency: { type: "number" } } },
          },
          open: {
            type: "array",
            items: { type: "object", required: ["ref_id"], properties: { ref_id: { type: "string" } } },
          },
        },
        anyOf: [{ required: ["search_query"] }, { required: ["open"] }],
      },
    });
    expect(codexSig).toBe(
      "tools.codex_research({ search_query?: Array<{ q, recency? }>, open?: Array<{ ref_id }> })",
    );

    // 4. Barrier adapter with positionalArgs + trailing optional opts
    const graftSig = formatCompactToolSignature({
      toolName: "acm_graft",
      callExpr: "acm.graft",
      adapter: { kind: "barrier", positionalArgs: ["to", "headline", "payload"] },
      parameters: {
        type: "object",
        required: ["to", "headline", "payload"],
        properties: {
          to: { type: "string" },
          headline: { type: "string" },
          payload: { type: "string" },
          preserveVm: { type: "boolean" },
        },
      },
    });
    expect(graftSig).toBe(
      "acm.graft(to, headline, payload, { preserveVm? }?) [barrier — crosses mid-cell, continues]",
    );

    // 5. Return unwrapping: pure MCP envelope omitted; structuredContent unwrapped; no duplicate -> when summary has ->
    const envOnly = formatCompactToolSignature({
      toolName: "mcp__t3-code__html_preview",
      callExpr: "html_preview",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      outputSchema: {
        type: "object",
        properties: { content: { type: "array", items: { type: "object" } }, isError: { type: "boolean" }, _meta: { type: "object" } },
      },
    });
    expect(envOnly).toBe("html_preview({ path? }?)");

    const withReturn = formatCompactToolSignature({
      toolName: "day_note",
      callExpr: "tools.day_note",
      parameters: { type: "object", required: ["text"], properties: { text: { type: "string" }, action: { type: "string", enum: ["add", "remove"] } } },
      outputSchema: {
        type: "object",
        required: ["ok"],
        properties: { ok: { type: "boolean" }, seq: { type: "integer" }, count: { type: "integer" }, error: { type: "string" } },
      },
    });
    expect(withReturn).toBe('tools.day_note({ text, action?: "add" | "remove" }) -> { ok, seq, count, error }');

    const dedupReturn = formatCompactToolSignature({
      toolName: "acm_tree",
      callExpr: "acm.tree",
      parameters: { type: "object", properties: {} },
      outputSchema: { type: "object", properties: { activeLeaf: { type: "string" }, branches: { type: "array" } } },
      summary: "Map branches -> { activeLeaf, branches }.",
    });
    expect(dedupReturn).toBe("acm.tree()");

    // 6. Undefined parameters does not fabricate ()
    const unknownParams = formatCompactToolSignature({
      toolName: "bare_tool",
      callExpr: "tools.bare_tool",
    });
    expect(unknownParams).toBe("tools.bare_tool");

    // 7. A83: anyOf/oneOf branches sharing a nested object property must not claim branch-1 required keys as common required;
    //    allOf branches sharing a nested object property must preserve all required keys.
    const unionLocateSig = formatCompactToolSignature({
      toolName: "probe_locate",
      callExpr: "tools.probe_locate",
      parameters: {
        anyOf: [
          {
            type: "object",
            properties: {
              mode: { const: "byId" },
              target: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
            },
            required: ["mode", "target"],
          },
          {
            type: "object",
            properties: {
              mode: { const: "byPath" },
              target: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            },
            required: ["mode", "target"],
          },
        ],
      },
    });
    expect(unionLocateSig).toBe('tools.probe_locate({ mode: "byId" | "byPath", target: { id } | { path } })');

    const allOfNestedSig = formatCompactToolSignature({
      toolName: "probe_allof",
      callExpr: "tools.probe_allof",
      parameters: {
        allOf: [
          {
            type: "object",
            properties: {
              target: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
            },
            required: ["target"],
          },
          {
            type: "object",
            properties: {
              target: { type: "object", properties: { project: { type: "string" } }, required: ["project"] },
            },
            required: ["target"],
          },
        ],
      },
    });
    expect(allOfNestedSig).toBe("tools.probe_allof({ target: { id, project } })");

    const basePlusAltSig = formatCompactToolSignature({
      toolName: "probe_mixed",
      callExpr: "tools.probe_mixed",
      parameters: {
        type: "object",
        properties: {
          target: {
            type: "object",
            properties: { shared: { type: "string" }, id: { type: "string" }, path: { type: "string" } },
            required: ["shared"],
          },
        },
        required: ["target"],
        oneOf: [
          { properties: { target: { required: ["id"] } } },
          { properties: { target: { required: ["path"] } } },
        ],
      },
    });
    expect(basePlusAltSig).toBe("tools.probe_mixed({ target: { shared, id?, path? } })");
  });

  test("buildCodemodeLoadout pins deferred/codemode MCP tools by exact, ns.method, and ns.* without changing hiddenDeclarations", async () => {
    const { resolveCodemodeConfig } = await import("../src/pi-adapters/config.ts");
    const cfg = resolveCodemodeConfig({
      codemode: {
        pinnedTools: [" context7.* ", "t3_code.t3_thread_read", "context7.*", "", 123 as unknown as string],
      },
    });
    expect(cfg.pinnedTools).toEqual(["context7.*", "t3_code.t3_thread_read"]);
    expect(resolveCodemodeConfig({}).pinnedTools).toEqual([]);

    const tools = [
      { name: "codemode" },
      { name: "ask_user_question", description: "Ask user.", parameters: { type: "object", required: ["questions"], properties: { questions: { type: "array", items: { type: "string" } } } } },
      { name: "advisor", description: "Second opinion.", parameters: { type: "object", properties: { focus: { type: "string" } } } },
      { name: "mcp__context7__resolve_library_id", description: "Resolve library ID.", parameters: { type: "object", required: ["query", "libraryName"], properties: { query: { type: "string" }, libraryName: { type: "string" } } } },
      { name: "mcp__context7__query_docs", description: "Query docs.", parameters: { type: "object", required: ["libraryId", "query"], properties: { libraryId: { type: "string" }, query: { type: "string" } } } },
      { name: "mcp__t3-code__t3_thread_read", description: "Read any thread by id.", parameters: { type: "object", required: ["threadId"], properties: { threadId: { type: "string" }, limit: { type: "integer" } } }, outputSchema: { type: "object", properties: { thread: { type: "object" }, items: { type: "array" } } } },
      { name: "mcp__t3-code__t3_project_delete", description: "Delete project.", parameters: { type: "object", required: ["projectId"], properties: { projectId: { type: "string" } } } },
      { name: "mcp__cua__screenshot", description: "Take screenshot.", parameters: { type: "object", properties: {} } },
      { name: "mcp__secret__hidden_op", description: "Hidden op.", parameters: { type: "object", properties: {} } },
      { name: "mcp__secret__model_only_op", description: "Model only.", parameters: { type: "object", properties: {} } },
      { name: "mcp__collide__foo-bar", description: "Dash op.", parameters: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
      { name: "mcp__collide__foo_bar", description: "Underscore op.", parameters: { type: "object", properties: {} } },
    ];
    const exposureMap: Record<string, string> = {
      codemode: "direct",
      ask_user_question: "codemode",
      advisor: "codemode",
      mcp__context7__resolve_library_id: "codemode",
      mcp__context7__query_docs: "codemode",
      "mcp__t3-code__t3_thread_read": "deferred",
      "mcp__t3-code__t3_project_delete": "deferred",
      mcp__cua__screenshot: "codemode",
      mcp__secret__hidden_op: "hidden",
      mcp__secret__model_only_op: "model-only",
      "mcp__collide__foo-bar": "codemode",
      mcp__collide__foo_bar: "codemode",
    };
    const nsMap: Record<string, string> = {
      mcp__context7__resolve_library_id: "mcp__context7",
      mcp__context7__query_docs: "mcp__context7",
      "mcp__t3-code__t3_thread_read": "mcp__t3-code",
      "mcp__t3-code__t3_project_delete": "mcp__t3-code",
      mcp__cua__screenshot: "mcp__cua",
      mcp__secret__hidden_op: "mcp__secret",
      mcp__secret__model_only_op: "mcp__secret",
      "mcp__collide__foo-bar": "mcp__collide",
      mcp__collide__foo_bar: "mcp__collide",
    };

    const pinnedPatterns = ["context7.*", "t3_code.t3_thread_read", "secret.*", "collide.*"];
    const baseInput = {
      declared: [{ name: "codemode" }],
      callable: tools,
      registered: tools,
      getExposure: (name: string) => exposureMap[name],
      getNamespace: (name: string) => nsMap[name],
      getPromptGuidelines: () => [],
    };
    const unpinned = buildCodemodeLoadout(baseInput, { pinnedTools: [] });
    const pinned = buildCodemodeLoadout(baseInput, { pinnedTools: pinnedPatterns });
    const reversed = buildCodemodeLoadout(
      { ...baseInput, callable: [...tools].reverse(), registered: [...tools].reverse() },
      { pinnedTools: pinnedPatterns },
    );

    // hiddenDeclarations MUST NOT change when pinning deferred tools
    expect(pinned.hiddenDeclarations).toEqual(unpinned.hiddenDeclarations);
    // Byte-stable under reordering
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(pinned));

    // Matched pinned tools: context7 (2), t3_thread_read (1), collide (2); NOT cua, NOT t3_project_delete, NOT hidden/model-only
    expect(pinned.pinnedTools.map((p) => p.name)).toEqual([
      "mcp__context7__query_docs",
      "mcp__context7__resolve_library_id",
      "mcp__t3-code__t3_thread_read",
      "mcp__collide__foo-bar",
      "mcp__collide__foo_bar",
    ]);
    expect(pinned.description).toContain("Controls:");
    expect(pinned.description).toContain("advisor({ focus? }?) [terminal — seals cell]");
    expect(pinned.description).toContain('mcp("context7"):');
    expect(pinned.description).toContain('mcp("t3_code"):');
    expect(pinned.description).toContain("t3_thread_read({ threadId, limit? }) -> { thread, items }");
    expect(pinned.description).toContain('$call("foo-bar", { id })');
    expect(pinned.description).toContain('$call("foo_bar")');
    expect(pinned.description).not.toContain("t3_project_delete");
    expect(pinned.description).not.toContain("screenshot");
    expect(pinned.description).not.toContain("hidden_op");
    expect(pinned.description).not.toContain("model_only_op");
  });

  test("review regressions A20/A26/A30: terminal Controls isolation, exact full-name pin priority, and full-namespace/reserved $call rendering", () => {
    const tools = [
      {
        name: "ask_user_question",
        description: "Ask the user.",
        parameters: { type: "object", properties: { questions: { type: "array", items: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } } }, required: ["questions"] },
      },
      {
        name: "question",
        description: "Third-party question helper.",
        parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
      },
      {
        name: "mcp__files__read-file",
        description: "Dash implementation.",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      {
        name: "mcp__files__read_file",
        description: "Underscore implementation.",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      {
        name: "mcp__lab__inspect",
        description: "Inspect state.",
        parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      {
        name: "mcp__lab__toJSON",
        description: "Serialize state.",
        parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      {
        name: "mcp__mixed__read-file",
        description: "Direct mixed dash.",
        parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      {
        name: "mcp__mixed__read_file",
        description: "Deferred mixed underscore.",
        parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      {
        name: "mcp__secret__op-a",
        description: "Hidden exact tool.",
        parameters: { type: "object", properties: {} },
      },
      {
        name: "mcp__secret__op_a",
        description: "Deferred sibling tool.",
        parameters: { type: "object", properties: {} },
      },
    ];
    const exposures: Record<string, string> = {
      ask_user_question: "direct",
      question: "direct",
      "mcp__files__read-file": "deferred",
      mcp__files__read_file: "deferred",
      mcp__lab__inspect: "deferred",
      mcp__lab__toJSON: "deferred",
      "mcp__mixed__read-file": "direct",
      mcp__mixed__read_file: "deferred",
      "mcp__secret__op-a": "hidden",
      mcp__secret__op_a: "deferred",
    };
    const namespaces: Record<string, { name: string; aliases: string[] }> = {
      "mcp__files__read-file": { name: "mcp__files", aliases: ["files"] },
      mcp__files__read_file: { name: "mcp__files", aliases: ["files"] },
      mcp__lab__inspect: { name: "mcp__lab", aliases: ["lab"] },
      mcp__lab__toJSON: { name: "mcp__lab", aliases: ["lab"] },
      "mcp__mixed__read-file": { name: "mcp__mixed", aliases: ["mixed"] },
      mcp__mixed__read_file: { name: "mcp__mixed", aliases: ["mixed"] },
      "mcp__secret__op-a": { name: "mcp__secret", aliases: ["secret"] },
      mcp__secret__op_a: { name: "mcp__secret", aliases: ["secret"] },
    };

    const res = buildCodemodeLoadout(
      {
        declared: tools.filter((t) => exposures[t.name] === "direct"),
        callable: tools.filter((t) => exposures[t.name] !== "hidden"),
        registered: tools,
        getExposure: (name) => exposures[name],
        getNamespace: (name) => namespaces[name],
        getPromptGuidelines: () => [],
      },
      {
        toolAdapters: [
          {
            tool: "ask_user_question",
            kind: "terminal",
            global: "question",
            positionalArgKey: "questions",
          },
        ],
        pinnedTools: [
          "mcp__files__read-file",
          "mcp__secret__op-a",
          "lab.*",
          "mcp__mixed__read_file",
        ],
      },
    );

    // A20: renamed global "question" for ask_user_question MUST NOT misclassify unrelated tools.question into Controls
    const controlsSection = res.description.split("Pinned MCP tools:")[0] ?? "";
    expect(controlsSection).toContain("question(questions:");
    expect(controlsSection).not.toContain("tools.question(");

    // A26 & A29: exact full-name pin selects ONLY the exact tool, and hidden exact name does NOT pull in normalized sibling
    expect(res.pinnedTools.map((p) => p.name)).toEqual([
      "mcp__files__read-file",
      "mcp__lab__inspect",
      "mcp__lab__toJSON",
      "mcp__mixed__read_file",
    ]);

    // A30: reserved proxy props (inspect, toJSON) and cross-section runtime collision (mixed.read_file vs direct mixed.read-file) must use $call
    expect(res.description).toContain('$call("inspect", { id })');
    expect(res.description).toContain('$call("toJSON", { id })');
    expect(res.description).toContain('$call("read_file", { id })');
  });

  test("direct-exposure MCP tools matching pinnedTools group under Pinned MCP tools instead of flat External tools", () => {
    const tools = [
      { name: "codemode", description: "Run JS." },
      {
        name: "mcp__context7__resolve_library_id",
        description: "Resolve library ID.",
        parameters: { type: "object", properties: { query: { type: "string" }, libraryName: { type: "string" } }, required: ["query", "libraryName"] },
      },
      {
        name: "mcp__context7__query_docs",
        description: "Query docs.",
        parameters: { type: "object", properties: { libraryId: { type: "string" }, query: { type: "string" } }, required: ["libraryId", "query"] },
      },
      {
        name: "mcp__other__direct_op",
        description: "Unpinned direct MCP op.",
        parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      {
        name: "mcp__cua__click",
        description: "Click screen.",
        parameters: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
      },
    ];
    const exposures: Record<string, string> = {
      codemode: "direct",
      mcp__context7__resolve_library_id: "direct",
      mcp__context7__query_docs: "direct",
      mcp__other__direct_op: "direct",
      mcp__cua__click: "codemode",
    };
    const namespaces: Record<string, { name: string; aliases: string[] }> = {
      mcp__context7__resolve_library_id: { name: "mcp__context7", aliases: ["context7"] },
      mcp__context7__query_docs: { name: "mcp__context7", aliases: ["context7"] },
      mcp__other__direct_op: { name: "mcp__other", aliases: ["other"] },
      mcp__cua__click: { name: "mcp__cua", aliases: ["cua"] },
    };

    const res = buildCodemodeLoadout(
      {
        declared: tools.filter((t) => exposures[t.name] === "direct"),
        callable: tools,
        registered: tools,
        getExposure: (name) => exposures[name],
        getNamespace: (name) => namespaces[name],
        getPromptGuidelines: () => [],
      },
      { pinnedTools: ["context7.*"] },
    );

    // Top-level declarations still hide every MCP tool including direct ones
    expect(res.hiddenDeclarations).toContain("mcp__context7__resolve_library_id");
    expect(res.hiddenDeclarations).toContain("mcp__context7__query_docs");
    // Pinned direct MCP tools go under Pinned MCP tools (grouped as mcp("context7")), NOT flat External tools
    expect(res.indexedExternalTools.map((t) => t.name)).toEqual(["mcp__other__direct_op"]);
    expect(res.pinnedTools.map((t) => t.name)).toEqual([
      "mcp__context7__query_docs",
      "mcp__context7__resolve_library_id",
    ]);
    expect(res.description).toContain('mcp("context7"):');
    expect(res.description).not.toContain("tools.mcp__context7__query_docs");
    expect(res.description).toContain("tools.mcp__other__direct_op({ id })");
    expect(res.description).not.toContain("cua");
  });
});
