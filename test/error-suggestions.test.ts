import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AssistantBatchLatch,
  CellRunner,
  rankSuggestions,
  suggestSiblingPaths,
  suggestUnknownArgKeys,
  type NestedToolExecutor,
} from "../src/execution/index.ts";
import { UndoStore, editNotFoundError, readLocalFileWithHash, resolvePathSymlinkSafe } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

describe("structured error suggestions", () => {
  test("rankSuggestions ranks close typos/transpositions/prefixes and filters distant noise", () => {
    const tools = ["read", "write", "edit", "grep", "find", "session_search", "session_read", "completely_unrelated_xyz"];
    expect(rankSuggestions("rdae", tools)).toContain("read");
    expect(rankSuggestions("rdae", tools)[0]).toBe("read");
    expect(rankSuggestions("session_serch", tools)[0]).toBe("session_search");
    expect(rankSuggestions("sess", tools)).toEqual(["session_read", "session_search"]);
    expect(rankSuggestions("zzzzzzzz", tools)).toEqual([]);
  });

  test("suggestUnknownArgKeys detects misspelled keys against JSON schema", () => {
    const schema = {
      type: "object",
      properties: {
        pattern: { type: "string" },
        ignoreCase: { type: "boolean" },
        limit: { type: "integer" },
      },
      required: ["pattern"],
    };
    const res = suggestUnknownArgKeys({ patern: "foo", ignoreCae: true }, schema);
    expect(res.suggestions).toEqual(["pattern", "ignoreCase"]);
    expect(res.detail).toContain('"patern" -> pattern');
    expect(res.detail).toContain('"ignoreCae" -> ignoreCase');

    expect(suggestUnknownArgKeys({ pattern: "ok" }, schema).suggestions).toEqual([]);
  });

  test("suggestSiblingPaths suggests nearby filenames in the parent directory while preserving prefix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sug-paths-"));
    try {
      writeFileSync(join(dir, "README.md"), "hi");
      writeFileSync(join(dir, "package.json"), "{}");
      writeFileSync(join(dir, "tsconfig.json"), "{}");
      writeFileSync(join(dir, "unrelated.bin"), "x");

      expect(await suggestSiblingPaths("pacakge.json", dir)).toEqual(["package.json"]);
      expect(await suggestSiblingPaths("./READEM.md", dir)).toEqual(["README.md"]);
      expect(await suggestSiblingPaths(join(dir, "tsconfg.json"), dir)).toEqual([join(dir, "tsconfig.json")]);
      expect(await suggestSiblingPaths("completely-missing-99999.xyz", dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("QuickJS guest receives err.suggestions and message hints for MCP namespace/tool, tools.*, arg typos, and read/edit ENOENT", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-sug-e2e-"));
    writeFileSync(join(dir, "config.json"), '{"ok":true}');
    writeFileSync(join(dir, "package.json"), '{"name":"demo"}');

    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
    const searchSchema = {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["query"],
      additionalProperties: false,
    };
    const callable = [
      { name: "mcp__t3_code__t3_thread_read", description: "Read thread", parameters: searchSchema },
      { name: "mcp__t3_code__t3_thread_list", description: "List threads", parameters: searchSchema },
      { name: "mcp__context7__query_docs", description: "Query docs", parameters: searchSchema },
      { name: "session_search", description: "Search sessions", parameters: searchSchema },
      { name: "session_read", description: "Read session", parameters: searchSchema },
    ];
    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: (name) => name === "read" || name === "edit",
      getValidationHooks: (name) => {
        if (name === "session_search" || name === "mcp__t3_code__t3_thread_read") {
          return {
            exists: true,
            validateArguments: (args) => {
              const rec = args as Record<string, unknown>;
              if (!rec || typeof rec.query !== "string") {
                return { valid: false, error: "Validation failed: missing required field 'query'" };
              }
              return { valid: true };
            },
          };
        }
        return { exists: false, validateArguments: () => ({ valid: false, error: `Tool "${name}" not found` }) };
      },
      getToolSchema: (name) => {
        const hit = callable.find((c) => c.name === name);
        return hit ? { description: hit.description, parameters: hit.parameters } : undefined;
      },
      executeTool: async (name, args) => {
        if (name === "read") {
          const p = (args as { path: string }).path;
          return { isError: true, text: `File not found: ${p}`, details: { code: "ENOENT" } };
        }
        if (name === "session_search") {
          return { isError: true, immediate: true, text: "Validation failed: missing required field 'query'" };
        }
        return { isError: true, immediate: true, text: `Tool "${name}" not found` };
      },
    };

    try {
      const runner = new CellRunner({
        sessionId: "sess-sug",
        branchId: "br-sug",
        cwd: dir,
        vm,
        jobManager,
        undoStore: new UndoStore({ storageMode: "memory" }),
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        nestedTools,
        getCatalogSnapshot: () => ({ callable }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const res = await runner.run({
        toolCallId: "tc-sug-1",
        assistantEntryId: "asst-sug-1",
        source: `
          const results = {};
          try { await mcp("t3_cod").$tools(); } catch (e) { results.mcpNs = { code: e.code, suggestions: e.suggestions, msg: e.message }; }
          try { await mcp("t3_code").t3_thred_read({}); } catch (e) { results.mcpTool = { code: e.code, suggestions: e.suggestions, msg: e.message }; }
          try { await tools.session_serch({}); } catch (e) { results.directTool = { code: e.code, suggestions: e.suggestions, msg: e.message }; }
          try { await tools.session_search({ qury: "hi" }); } catch (e) { results.badArg = { code: e.code, suggestions: e.suggestions, msg: e.message }; }
          try { await read("confg.json"); } catch (e) { results.readEnoent = { code: e.code, suggestions: e.suggestions, msg: e.message }; }
          try { await edit("pacakge.json", "a", "b"); } catch (e) { results.editEnoent = { code: e.code, suggestions: e.suggestions, msg: e.message }; }
          return results;
        `,
      });

      expect(res.ok, res.text).toBe(true);
      const parsed = JSON.parse(res.text);

      expect(parsed.mcpNs.code).toBe("MCP_NOT_FOUND");
      expect(parsed.mcpNs.suggestions).toContain("t3_code");
      expect(parsed.mcpNs.msg).toContain("Did you mean: t3_code");

      expect(parsed.mcpTool.code).toBe("MCP_TOOL_NOT_FOUND");
      expect(parsed.mcpTool.suggestions[0]).toBe("t3_thread_read");
      expect(parsed.mcpTool.msg).toContain("Did you mean: t3_thread_read");

      expect(parsed.directTool.code).toBe("TOOL_NOT_FOUND");
      expect(parsed.directTool.suggestions[0]).toBe("session_search");
      expect(parsed.directTool.msg).toContain("Did you mean: session_search");

      expect(parsed.badArg.code).toBe("INVALID_ARGUMENTS");
      expect(parsed.badArg.suggestions).toEqual(["query"]);
      expect(parsed.badArg.msg).toContain('"qury" -> query');

      expect(parsed.readEnoent.code).toBe("ENOENT");
      expect(parsed.readEnoent.suggestions).toContain("config.json");
      expect(parsed.readEnoent.msg).toContain("did you mean: config.json");

      expect(parsed.editEnoent.code).toBe("ENOENT");
      expect(parsed.editEnoent.suggestions).toContain("package.json");
      expect(parsed.editEnoent.msg).toContain("did you mean: package.json");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("round-1 review E2E regressions (A18 union schema & 5-cap, A19 symlink+.. retry, A20 tools.read/edit ENOENT, A23 control tools extraOpts)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-r1-e2e-"));
    mkdirSync(join(dir, "docs", "assets"), { recursive: true });
    writeFileSync(join(dir, "config.json"), '{"origin":"ROOT"}');
    writeFileSync(join(dir, "docs", "config.json"), '{"origin":"DOCS"}');
    symlinkSync("docs/assets", join(dir, "current"));

    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
    const unionSchema = {
      anyOf: [
        { type: "object", properties: { mode: { const: "byId" }, target: { type: "object" } }, required: ["mode", "target"] },
        { type: "object", properties: { mode: { const: "byPath" }, target: { type: "string" } }, required: ["mode", "target"] },
      ],
    };
    const multiKeySchema = {
      type: "object",
      properties: {
        sourceRef: { type: "string" },
        sourcePath: { type: "string" },
        sourceRepo: { type: "string" },
        targetRef: { type: "string" },
        targetPath: { type: "string" },
        targetRepo: { type: "string" },
      },
      required: ["sourceRef", "targetRef"],
    };
    const controlSchema = {
      type: "object",
      properties: {
        body: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["body"],
    };
    const callable = [
      { name: "locate_strict", description: "Locate", parameters: unionSchema },
      { name: "compare_refs", description: "Compare", parameters: multiKeySchema },
      { name: "probe_barrier", description: "Barrier", parameters: controlSchema },
      { name: "probe_terminal", description: "Terminal", parameters: controlSchema },
      { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "edit", description: "Edit", parameters: { type: "object", properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" } }, required: ["path", "oldText", "newText"] } },
    ];
    const adapters = [
      { tool: "probe_barrier", global: "pBarrier", kind: "barrier" as const },
      { tool: "probe_terminal", global: "pTerminal", kind: "terminal" as const },
    ];
    const recordedBarrierArgs: unknown[] = [];
    const recordedTerminalArgs: unknown[] = [];
    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: (name) => name === "read" || name === "edit",
      getValidationHooks: (name) => ({
        exists: callable.some((c) => c.name === name),
        validateArguments: () => ({ valid: false, error: "Validation failed" }),
      }),
      getToolSchema: (name) => {
        const hit = callable.find((c) => c.name === name);
        return hit ? { description: hit.description, parameters: hit.parameters } : undefined;
      },
      executeTool: async (name, args) => {
        if (name === "read") {
          const p = (args as { path: string }).path;
          const file = await readLocalFileWithHash(await resolvePathSymlinkSafe(p, dir));
          if (!file.exists || file.bytes === null) {
            return { isError: true, text: `File not found: ${p}` };
          }
          const content = file.bytes.toString("utf8");
          return { isError: false, text: content, structuredContent: { content, hash: file.hash, lineCount: content.split("\n").length } };
        }
        if (name === "edit") {
          const p = (args as { path: string }).path;
          const file = await readLocalFileWithHash(await resolvePathSymlinkSafe(p, dir));
          if (!file.exists || file.bytes === null) {
            return { isError: true, text: editNotFoundError(p).message };
          }
          return { isError: false, text: "edited", structuredContent: { path: p, hash: file.hash } };
        }
        if (name === "probe_barrier") {
          recordedBarrierArgs.push(args);
          return { isError: false, text: "crossed", structuredContent: { received: args }, details: { preserveVm: true } };
        }
        return { isError: true, immediate: true, text: "Validation failed" };
      },
    };

    try {
      const runner = new CellRunner({
        sessionId: "sess-r1",
        branchId: "br-r1",
        cwd: dir,
        vm,
        jobManager,
        undoStore: new UndoStore({ storageMode: "memory" }),
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        nestedTools,
        toolAdapters: adapters,
        getCatalogSnapshot: () => ({ callable, toolAdapters: adapters }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async (req) => {
          recordedTerminalArgs.push(req.args);
          return { text: "term-ok" };
        },
      });

      const res = await runner.run({
        toolCallId: "tc-r1-1",
        assistantEntryId: "asst-r1-1",
        source: `
          const out = {};
          try { await tools.locate_strict({ mode: "byId", targt: {} }); } catch (e) { out.union = { sug: e.suggestions, msg: e.message }; }
          try { await tools.compare_refs({ source: "a", target: "b" }); } catch (e) { out.cap5 = { sug: e.suggestions, msg: e.message }; }
          try { await read("current/../confg.json"); } catch (e) {
            out.symlinkErr = { code: e.code, sug: e.suggestions };
            out.symlinkRetry = JSON.parse(await read(e.suggestions[0]));
          }
          try { await read("current/../confg.json/"); } catch (e) {
            out.trailingSlashErr = { code: e.code, sug: e.suggestions };
            out.trailingSlashRetry = JSON.parse(await read(e.suggestions[0]));
          }
          try { await tools.read({ path: "docs/confg.json" }); } catch (e) { out.toolsRead = { code: e.code, sug: e.suggestions, msg: e.message }; }
          try { await tools.edit({ path: "docs/confg.json", oldText: "1", newText: "2" }); } catch (e) { out.toolsEdit = { code: e.code, sug: e.suggestions, msg: e.message }; }
          return out;
        `,
      });
      expect(res.ok, res.text).toBe(true);
      const parsed = JSON.parse(res.text);
      expect(parsed.union.sug).toEqual(["target"]);
      expect(parsed.cap5.sug.length).toBeLessThanOrEqual(5);
      const dymLine = (parsed.cap5.msg as string).split("\n").find((l) => l.startsWith("Did you mean argument(s):")) ?? "";
      const msgMatches = dymLine.match(/\b(?:source|target)(?:Ref|Path|Repo)\b/g) ?? [];
      expect(msgMatches).toEqual(parsed.cap5.sug);
      expect(parsed.symlinkErr.sug).toEqual(["current/../config.json"]);
      expect(parsed.symlinkRetry).toEqual({ origin: "DOCS" });
      expect(parsed.trailingSlashErr.sug).toEqual(["current/../config.json"]);
      expect(parsed.trailingSlashRetry).toEqual({ origin: "DOCS" });
      expect(parsed.toolsRead.code).toBe("ENOENT");
      expect(parsed.toolsRead.sug).toEqual(["docs/config.json"]);
      expect(parsed.toolsEdit.code).toBe("ENOENT");
      expect(parsed.toolsEdit.sug).toEqual(["docs/config.json"]);

      // A23: tools.<barrier> and tools.<terminal> preserve second options object with positional string winning
      const barRes = await runner.run({
        toolCallId: "tc-r1-bar",
        assistantEntryId: "asst-r1-bar",
        source: `return await tools.probe_barrier("hello", { body: "other", tags: ["a"] });`,
      });
      expect(barRes.ok, barRes.text).toBe(true);
      expect(recordedBarrierArgs[0]).toEqual({ body: "hello", tags: ["a"] });

      const termRes = await runner.run({
        toolCallId: "tc-r1-term",
        assistantEntryId: "asst-r1-term",
        source: `await tools.probe_terminal("hello", { body: "other", tags: ["a"] });`,
      });
      expect(termRes.ok, termRes.text).toBe(true);
      expect(recordedTerminalArgs[0]).toEqual(["hello", { body: "other", tags: ["a"] }]);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});