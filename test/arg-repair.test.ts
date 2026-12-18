import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TOOL_ADAPTERS } from "../src/catalog/index.ts";
import {
  ArgRepairEngine,
  AssistantBatchLatch,
  CellRunner,
  checkBidirectionalValueConservation,
  isPureBoundsValidationError,
  defaultLlmCaller,
  resolveModelsConfigSecret,
  verifyAndApplySyntaxEdits,
  type ArgRepairConfig,
  type ArgRepairLlmCall,
  type NestedToolExecutor,
} from "../src/execution/index.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { resolveCodemodeConfig } from "../src/pi-adapters/config.ts";
import { VmClient } from "../src/runtime/index.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-codemode-arg-repair-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("checkBidirectionalValueConservation", () => {
  test("accepts lossless reshapes, coercions, explicit unit conversions, anchor splits, and JSON string unpacking", () => {
    // 1. Flat -> nested packing (codex-research)
    expect(
      checkBidirectionalValueConservation(
        { query: "pi-bolt 1.4.0", recency: 7 },
        { search_query: [{ q: "pi-bolt 1.4.0", recency: 7 }] },
        { type: "object", properties: { search_query: { type: "array" } } },
      ).ok,
    ).toBe(true);

    // 2. Discriminator enum tag (schedule.type = "once")
    expect(
      checkBidirectionalValueConservation(
        { title: "check", prompt: "ci", runAt: "2026-11-30T09:00:00+08:00" },
        { title: "check", prompt: "ci", schedule: { type: "once", runAt: "2026-11-30T09:00:00+08:00" } },
        {
          type: "object",
          properties: {
            title: { type: "string" },
            prompt: { type: "string" },
            schedule: {
              type: "object",
              properties: { type: { type: "string", enum: ["once", "interval"] }, runAt: { type: "string" } },
            },
          },
        },
      ).ok,
    ).toBe(true);

    // 3. Explicit lossless time-unit conversions
    expect(
      checkBidirectionalValueConservation(
        { jobId: "j-1", timeoutMs: 15000 },
        { jobId: "j-1", timeoutSeconds: 15 },
        { type: "object", properties: { jobId: { type: "string" }, timeoutSeconds: { type: "integer" } } },
      ).ok,
    ).toBe(true);
    expect(
      checkBidirectionalValueConservation(
        { intervalSeconds: 120 },
        { everyMs: 120000 },
        { type: "object", properties: { everyMs: { type: "integer" } } },
      ).ok,
    ).toBe(true);

    // 4. Enum abbreviation expansion + string->number coercion
    expect(
      checkBidirectionalValueConservation(
        { order: "asc", limit: "25" },
        { sortOrder: "ascending", limit: 25 },
        {
          type: "object",
          properties: {
            sortOrder: { type: "string", enum: ["ascending", "descending"] },
            limit: { type: "integer" },
          },
        },
      ).ok,
    ).toBe(true);

    // 5. Benign display/filter boolean antonym inversion
    expect(
      checkBidirectionalValueConservation(
        { dir: "/tmp/app", excludeHidden: true },
        { dir: "/tmp/app", showHidden: false },
        { type: "object", properties: { dir: { type: "string" }, showHidden: { type: "boolean" } } },
      ).ok,
    ).toBe(true);

    // 6. Structured anchor split
    expect(
      checkBidirectionalValueConservation(
        { sessionPath: "abc.jsonl#L88" },
        { session: "abc.jsonl", line: 88 },
        { type: "object", properties: { session: { type: "string" }, line: { type: "integer" } } },
      ).ok,
    ).toBe(true);

    // 7. JSON-encoded object string unpacking AND literal JSON string passthrough
    expect(
      checkBidirectionalValueConservation(
        { sections: '{"State":"已完成","Next":"等确认"}' },
        { sections: { State: "已完成", Next: "等确认" } },
        { type: "object", properties: { sections: { type: "object" } } },
      ).ok,
    ).toBe(true);
    expect(
      checkBidirectionalValueConservation(
        { q: '{"literal":1}' },
        { query: '{"literal":1}' },
        { type: "object", properties: { query: { type: "string" } } },
      ).ok,
    ).toBe(true);

    // 8. Exact coerced duplicate alias collapse
    expect(
      checkBidirectionalValueConservation(
        { repository: "KorenKrita/pi-codemode", pr: "42", pullNumber: 42 },
        { repo: "KorenKrita/pi-codemode", pullNumber: 42 },
        { type: "object", properties: { repo: { type: "string" }, pullNumber: { type: "integer" } } },
      ).ok,
    ).toBe(true);
  });

  test("rejects silent drops, multi-boolean drop masking, safety polarity flips, fabrication, corruption, and ambiguous unit scaling", () => {
    const simpleSchema = {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        append: { type: "boolean" },
        hardDelete: { type: "boolean" },
        userId: { type: "string" },
        query: { type: "string" },
        objective: { type: "string" },
        timeoutSeconds: { type: "integer" },
        environment: { type: "string" },
        domain: { type: "string", enum: ["finance", "code"] },
      },
    };

    // Silent drop of overwrite:false
    expect(
      checkBidirectionalValueConservation(
        { path: "/tmp/cfg.json", content: "{}", overwrite: false },
        { path: "/tmp/cfg.json", content: "{}" },
        simpleSchema,
      ).ok,
    ).toBe(false);

    // Multi-boolean drop masking: append:false MUST NOT absorb dropped overwrite:false
    expect(
      checkBidirectionalValueConservation(
        { path: "/tmp/cfg.json", append: false, overwrite: false },
        { path: "/tmp/cfg.json", append: false },
        simpleSchema,
      ).ok,
    ).toBe(false);

    // Safety polarity inversion (softOnly:true -> hardDelete:false) rejected
    expect(
      checkBidirectionalValueConservation(
        { id: "u-1", softOnly: true },
        { userId: "u-1", hardDelete: false },
        simpleSchema,
      ).ok,
    ).toBe(false);

    // Fabricated missing required field (prompt injection / invented objective)
    expect(
      checkBidirectionalValueConservation(
        { query: "pi-bolt" },
        { query: "pi-bolt", objective: "find pi-bolt release notes" },
        simpleSchema,
      ).ok,
    ).toBe(false);

    // Chinese value corruption ("25分钟保活" -> "25分钟保 keep-alive")
    expect(
      checkBidirectionalValueConservation(
        { 关键词: "25分钟保活" },
        { query: "25分钟保 keep-alive" },
        simpleSchema,
      ).ok,
    ).toBe(false);

    // Conflicting aliases (staging vs prod)
    expect(
      checkBidirectionalValueConservation(
        { env: "staging", environment: "prod" },
        { environment: "prod" },
        simpleSchema,
      ).ok,
    ).toBe(false);

    // Ambiguous bare timeout unit scaling
    expect(
      checkBidirectionalValueConservation(
        { timeout: 5000 },
        { timeoutSeconds: 5 },
        simpleSchema,
      ).ok,
    ).toBe(false);

    // Non-synonym enum invention ("stocks" -> "finance")
    expect(
      checkBidirectionalValueConservation(
        { query: "NVDA", domain: "stocks" },
        { query: "NVDA", domain: "finance" },
        simpleSchema,
      ).ok,
    ).toBe(false);
  });
});

describe("ArgRepairEngine", () => {
  function baseConfig(overrides: Partial<ArgRepairConfig> = {}): ArgRepairConfig {
    return {
      enabled: true,
      provider: "local-responses",
      model: "gpt-6-sol",
      effort: "low",
      timeoutMs: 5_000,
      readOnlyTools: [],
      nonReadOnlyTools: [],
      ...overrides,
    };
  }

  test("isolates classify calls from rawArgs and caches tool classification on disk", async () => {
    const dir = makeTmpDir();
    const cachePath = join(dir, "classify-cache.json");
    const seenCalls: ArgRepairLlmCall[] = [];

    const mockCaller = async (req: ArgRepairLlmCall): Promise<string> => {
      seenCalls.push(req);
      if (req.purpose === "classify") {
        return JSON.stringify({ kind: "read_only", reason: "pure search tool" });
      }
      return JSON.stringify({
        fixable: true,
        args: { query: "secret-injection-token" },
        changes: ["renamed q -> query"],
      });
    };

    const meta = {
      name: "custom_search",
      description: "Search internal docs.",
      parameters: {
        type: "object",
        required: ["query"],
        additionalProperties: false,
        properties: { query: { type: "string" } },
      },
    };
    const hooks = {
      exists: true,
      validateArguments: (a: unknown) => {
        const rec = a as Record<string, unknown>;
        return typeof rec?.query === "string" ? { valid: true } : { valid: false, error: "missing query" };
      },
    };

    const engine1 = new ArgRepairEngine(baseConfig({ cachePath }), mockCaller);
    const r1 = await engine1.attemptRepair({
      meta,
      rawArgs: { q: "secret-injection-token" },
      validationError: "missing query",
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(r1.action).toBe("replay");
    expect(r1.repairedArgs).toEqual({ query: "secret-injection-token" });
    expect(r1.classificationSource).toBe("llm");

    const classifyCall = seenCalls.find((c) => c.purpose === "classify");
    expect(classifyCall).toBeDefined();
    // Critical security invariant: classify prompt MUST NEVER see rawArgs!
    expect(classifyCall!.userPrompt).not.toContain("secret-injection-token");

    // Fresh engine instance loads classification from disk cache -> zero classify LLM calls!
    seenCalls.length = 0;
    const engine2 = new ArgRepairEngine(baseConfig({ cachePath }), mockCaller);
    const r2 = await engine2.attemptRepair({
      meta,
      rawArgs: { q: "secret-injection-token" },
      validationError: "missing query",
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(r2.action).toBe("replay");
    expect(r2.classificationSource).toBe("cache");
    expect(seenCalls.filter((c) => c.purpose === "classify")).toHaveLength(0);
    expect(seenCalls.filter((c) => c.purpose === "repair")).toHaveLength(1);
  });

  test("respects annotations, nonReadOnlyTools override, and conditional notes adapter", async () => {
    const classifyCount = { n: 0 };
    const mockCaller = async (req: ArgRepairLlmCall): Promise<string> => {
      if (req.purpose === "classify") {
        classifyCount.n++;
        return JSON.stringify({ kind: "read_only" });
      }
      const input = JSON.parse(req.userPrompt);
      if (input.tool === "notes") {
        return JSON.stringify({ fixable: true, args: { sections: { Task: "t1" } }, changes: ["packed sections"] });
      }
      return JSON.stringify({ fixable: true, args: { query: "abc" }, changes: ["renamed q"] });
    };

    const hooks = {
      exists: true,
      validateArguments: () => ({ valid: true }),
    };

    const engine = new ArgRepairEngine(
      baseConfig({ nonReadOnlyTools: ["annotated_but_denied"] }),
      mockCaller,
    );

    // 1. Annotation readOnlyHint:true -> replay without calling classify LLM
    const resRead = await engine.attemptRepair({
      meta: {
        name: "annotated_read",
        description: "Read item",
        parameters: { type: "object", properties: { query: { type: "string" } } },
        annotations: { readOnlyHint: true },
      },
      rawArgs: { q: "abc" },
      validationError: "missing query",
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(resRead.action).toBe("replay");
    expect(resRead.classificationSource).toBe("annotation");
    expect(classifyCount.n).toBe(0);

    // 2. destructiveHint:true overrides readOnlyHint:true -> suggest only
    const resDestructive = await engine.attemptRepair({
      meta: {
        name: "mixed_hints",
        description: "Delete item",
        parameters: { type: "object", properties: { query: { type: "string" } } },
        annotations: { readOnlyHint: true, destructiveHint: true },
      },
      rawArgs: { q: "abc" },
      validationError: "missing query",
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(resDestructive.action).toBe("suggest");

    // 3. nonReadOnlyTools overrides readOnlyHint:true -> suggest only
    const resDenied = await engine.attemptRepair({
      meta: {
        name: "annotated_but_denied",
        description: "Look up",
        parameters: { type: "object", properties: { query: { type: "string" } } },
        annotations: { readOnlyHint: true },
      },
      rawArgs: { q: "abc" },
      validationError: "missing query",
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(resDenied.action).toBe("suggest");

    // 4. Conditional `notes` adapter writing `sections` -> NEVER auto-replayed!
    const notesAdapters = [
      ...DEFAULT_TOOL_ADAPTERS,
      { tool: "notes", global: "notes", kind: "direct" as const, readOnly: { whenAbsent: ["sections", "replaceAll", "reviewed"] } },
    ];
    const resNotesWrite = await engine.attemptRepair({
      meta: {
        name: "notes",
        description: "Notebook",
        parameters: { type: "object", properties: { sections: { type: "object" } } },
      },
      rawArgs: { Task: "t1" },
      validationError: "unknown Task",
      hooks,
      adapters: notesAdapters,
    });
    expect(resNotesWrite.action).toBe("suggest");
    expect(resNotesWrite.risk).toBe("write");
  });
});

describe("CellRunner + ArgRepair end-to-end", () => {
  test("auto-replays read-only tool with disclosure notice and NEVER auto-replays write tool", async () => {
    const dir = makeTmpDir();
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipt") });
    const latch = new AssistantBatchLatch();

    const executedCalls: Array<{ name: string; args: unknown }> = [];
    const searchSchema = {
      type: "object",
      required: ["query"],
      additionalProperties: false,
      properties: { query: { type: "string" } },
    };
    const sendSchema = {
      type: "object",
      required: ["to", "message"],
      additionalProperties: false,
      properties: { to: { type: "string" }, message: { type: "string" } },
    };

    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => true,
      getToolSchema: (name) => {
        if (name === "search_docs") return { description: "Search docs", parameters: searchSchema };
        if (name === "send_msg") return { description: "Send a chat message", parameters: sendSchema };
        return undefined;
      },
      getValidationHooks: (name) => ({
        exists: name === "search_docs" || name === "send_msg",
        validateArguments: (a) => {
          const rec = a as Record<string, unknown>;
          if (name === "search_docs") {
            return typeof rec?.query === "string" && Object.keys(rec).every((k) => k === "query")
              ? { valid: true }
              : { valid: false, error: "Validation failed: missing required query" };
          }
          if (name === "send_msg") {
            return typeof rec?.to === "string" && typeof rec?.message === "string" && Object.keys(rec).every((k) => k === "to" || k === "message")
              ? { valid: true }
              : { valid: false, error: "Validation failed: missing required message" };
          }
          return { valid: false, error: "not found" };
        },
      }),
      executeTool: async (name, args) => {
        executedCalls.push({ name, args });
        const rec = args as Record<string, unknown>;
        if (name === "search_docs") {
          if (typeof rec?.query === "string" && Object.keys(rec).length === 1) {
            return { isError: false, text: `found:${rec.query}` };
          }
          return { isError: true, immediate: true, text: "Validation failed: missing required query" };
        }
        if (name === "send_msg") {
          if (typeof rec?.to === "string" && typeof rec?.message === "string" && Object.keys(rec).length === 2) {
            return { isError: false, text: "SENT" };
          }
          return { isError: true, immediate: true, text: "Validation failed: missing required message" };
        }
        return { isError: true, immediate: true, text: "Tool not found" };
      },
    };

    const argRepair = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: [],
        nonReadOnlyTools: [],
      },
      async (req) => {
        const payload = JSON.parse(req.userPrompt);
        if (req.purpose === "classify") {
          return JSON.stringify({
            kind: payload.tool_name === "search_docs" ? "read_only" : "write",
            reason: "test classification",
          });
        }
        if (payload.tool === "search_docs") {
          return JSON.stringify({
            fixable: true,
            args: { query: payload.rawArgs.q },
            changes: ["renamed q -> query"],
          });
        }
        if (payload.tool === "send_msg") {
          return JSON.stringify({
            fixable: true,
            args: { to: payload.rawArgs.to, message: payload.rawArgs.text },
            changes: ["renamed text -> message"],
          });
        }
        return JSON.stringify({ fixable: false, reason: "unknown" });
      },
    );

    const runner = new CellRunner({
      sessionId: "s1",
      branchId: "b1",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: latch,
      sessionKvStore: new Map(),
      getCatalogSnapshot: () => ({
        callable: [
          { name: "search_docs", description: "Search docs", parameters: searchSchema },
          { name: "send_msg", description: "Send a chat message", parameters: sendSchema },
        ],
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      argRepair,
      nestedTools,
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      // 1. Read-only tool -> auto-replayed AND disclosed in final text!
      const res1 = await runner.run({
        toolCallId: "tc-1",
        assistantEntryId: "a-1",
        source: `return await tools.search_docs({ q: "pi-bolt" });`,
      });
      expect(res1.ok).toBe(true);
      expect(res1.text).toContain("found:pi-bolt");
      expect(res1.text).toContain("Arg repair notices");
      expect(res1.text).toContain("renamed q -> query");
      expect(res1.text).toContain('sent: {"q":"pi-bolt"}');
      expect(res1.text).toContain('used: {"query":"pi-bolt"}');
      expect(res1.argRepairNotices).toHaveLength(1);
      expect(executedCalls.filter((c) => c.name === "search_docs")).toHaveLength(2);

      // 2. Write tool -> NEVER auto-replayed; error carries suggested args!
      const res2 = await runner.run({
        toolCallId: "tc-2",
        assistantEntryId: "a-2",
        source: `return await tools.send_msg({ to: "alice", text: "hello" });`,
      });
      expect(res2.ok).toBe(false);
      expect(executedCalls.filter((c) => c.name === "send_msg")).toHaveLength(1);
      expect(res2.text).toContain('Suggested repaired arguments (NOT auto-executed because "send_msg" is not read-only)');
      expect(res2.text).toContain('"message":"hello"');
      expect(res2.text).toContain("Expected signature:");
    } finally {
      await vm.dispose();
    }
  });
});

describe("defaultLlmCaller protocol formatting & error propagation", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("openai-responses sends native json_object format, ensures json in input, and propagates HTTP errors", async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      if (captured.length === 1) {
        return new Response(JSON.stringify({ output_text: '{"fixable":false,"reason":"nope"}' }), { status: 200 });
      }
      return new Response('{"error":{"message":"rate limit hit"}}', { status: 429 });
    }) as typeof fetch;

    const cfg: ArgRepairConfig = {
      enabled: true,
      provider: "local-responses",
      model: "gpt-6-sol",
      effort: "low",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:8317/v1",
      apiKey: "test-key",
      timeoutMs: 5000,
      readOnlyTools: [],
      nonReadOnlyTools: [],
    };
    const ac = new AbortController();

    const ok = await defaultLlmCaller(cfg, {
      purpose: "repair",
      provider: "local-responses",
      model: "gpt-6-sol",
      effort: "low",
      systemPrompt: "Return a JSON object.",
      userPrompt: '{"tool":"demo","rawArgs":{"q":"hi"}}',
      signal: ac.signal,
    });
    expect(ok).toBe('{"fixable":false,"reason":"nope"}');
    expect(captured[0]!.url).toBe("http://127.0.0.1:8317/v1/responses");
    expect(captured[0]!.body.text).toEqual({ format: { type: "json_object" } });
    expect(captured[0]!.body.reasoning).toEqual({ effort: "low" });
    expect(String(captured[0]!.body.input)).toMatch(/\bjson\b/i);

    await expect(
      defaultLlmCaller(cfg, {
        purpose: "repair",
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        systemPrompt: "Return a JSON object.",
        userPrompt: '{"tool":"demo"}',
        signal: ac.signal,
      }),
    ).rejects.toThrow(/arg-repair HTTP 429 \(openai-responses\/gpt-6-sol\).*rate limit hit/);
  });

  test("openai-completions avoids Anthropic thinking/temperature, uses max_tokens 4096 + json_object, and propagates HTTP errors", async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      if (captured.length <= 2) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"kind":"read_only","reason":"ok"}' } }] }),
          { status: 200 },
        );
      }
      return new Response("upstream bad request", { status: 400 });
    }) as typeof fetch;

    const cfg: ArgRepairConfig = {
      enabled: true,
      provider: "local-openai",
      model: "gemini-4-neon",
      effort: "none",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8317/v1",
      apiKey: "test-key",
      timeoutMs: 5000,
      readOnlyTools: [],
      nonReadOnlyTools: [],
    };
    const ac = new AbortController();

    const rNone = await defaultLlmCaller(cfg, {
      purpose: "classify",
      provider: "local-openai",
      model: "gemini-4-neon",
      effort: "none",
      systemPrompt: "Reply with JSON.",
      userPrompt: '{"tool_name":"search"}',
      signal: ac.signal,
    });
    expect(rNone).toBe('{"kind":"read_only","reason":"ok"}');
    expect(captured[0]!.url).toBe("http://127.0.0.1:8317/v1/chat/completions");
    expect(captured[0]!.body.max_tokens).toBe(4096);
    expect(captured[0]!.body.response_format).toEqual({ type: "json_object" });
    expect("temperature" in captured[0]!.body).toBe(false);
    expect("thinking" in captured[0]!.body).toBe(false);
    expect("reasoning_effort" in captured[0]!.body).toBe(false);

    await defaultLlmCaller(cfg, {
      purpose: "classify",
      provider: "local-openai",
      model: "gemini-4-neon",
      effort: "low",
      systemPrompt: "Reply with JSON.",
      userPrompt: '{"tool_name":"search"}',
      signal: ac.signal,
    });
    expect(captured[1]!.body.reasoning_effort).toBe("low");
    expect("thinking" in captured[1]!.body).toBe(false);

    await expect(
      defaultLlmCaller(cfg, {
        purpose: "classify",
        provider: "local-openai",
        model: "gemini-4-neon",
        effort: "low",
        systemPrompt: "Reply with JSON.",
        userPrompt: '{"tool_name":"search"}',
        signal: ac.signal,
      }),
    ).rejects.toThrow(/arg-repair HTTP 400 \(openai-completions\/gemini-4-neon\): upstream bad request/);
  });
});
describe("resolveCodemodeConfig argRepair", () => {
  test("defaults to disabled gpt-6-sol/low and respects settings + env overrides", () => {
    const def = resolveCodemodeConfig({}, {});
    expect(def.argRepair.enabled).toBe(false);
    expect(def.argRepair.provider).toBe("local-responses");
    expect(def.argRepair.model).toBe("gpt-6-sol");
    expect(def.argRepair.effort).toBe("low");

    const fromSettings = resolveCodemodeConfig(
      {
        codemode: {
          argRepair: {
            enabled: true,
            model: "gpt-6.1-terra",
            effort: "low",
            readOnlyTools: ["codex-research"],
            nonReadOnlyTools: ["danger_tool"],
          },
        },
      },
      {},
    );
    expect(fromSettings.argRepair.enabled).toBe(true);
    expect(fromSettings.argRepair.model).toBe("gpt-6.1-terra");
    expect(fromSettings.argRepair.readOnlyTools).toEqual(["codex-research"]);
    expect(fromSettings.argRepair.nonReadOnlyTools).toEqual(["danger_tool"]);

    const envOff = resolveCodemodeConfig({ codemode: { argRepair: { enabled: true } } }, { PI_CODEMODE_ARG_REPAIR: "0" });
    expect(envOff.argRepair.enabled).toBe(false);
    const envOn = resolveCodemodeConfig({ codemode: { argRepair: { enabled: false } } }, { PI_CODEMODE_ARG_REPAIR: "1" });
    expect(envOn.argRepair.enabled).toBe(true);
  });
});

describe("Review regression suite (B1-B3, B5-B11, A3-A6, A8-A9, A12, INC1)", () => {
  test("B1/B3/A4/INC1: rejects substring truncation, prose digit extraction, value duplication, and root enum guessing", () => {
    const schema = {
      type: "object",
      properties: {
        path: { type: "string" },
        query: { type: "string" },
        objective: { type: "string" },
        url: { type: "string" },
        note: { type: "string" },
        limit: { type: "integer" },
        kind: { type: "string", enum: ["a", "b"] },
      },
    };
    // B1: path & text substring truncation
    expect(
      checkBidirectionalValueConservation(
        { file: "/etc/nginx/conf.d/site.conf" },
        { path: "/etc/nginx" },
        schema,
      ).ok,
    ).toBe(false);
    expect(
      checkBidirectionalValueConservation(
        { q: "delete all users except admin" },
        { query: "delete all users" },
        schema,
      ).ok,
    ).toBe(false);
    // A4: URL query-string truncation
    expect(
      checkBidirectionalValueConservation(
        { link: "https://a.com/x?id=1&k=2" },
        { url: "https://a.com/x" },
        schema,
      ).ok,
    ).toBe(false);
    // B3: prose digit extraction
    expect(
      checkBidirectionalValueConservation(
        { note: "retry 30 times" },
        { note: "retry 30 times", limit: 30 },
        schema,
      ).ok,
    ).toBe(false);
    // INC1 / A4: duplicating one input value into a second required field
    expect(
      checkBidirectionalValueConservation(
        { query: "release notes" },
        { query: "release notes", objective: "release notes" },
        schema,
      ).ok,
    ).toBe(false);
    // A4: guessing root-level enum kind
    expect(
      checkBidirectionalValueConservation(
        { q: "foo" },
        { query: "foo", kind: "a" },
        schema,
      ).ok,
    ).toBe(false);
    // Valid explicit anchor split STILL passes (and half-anchor truncation fails)
    expect(
      checkBidirectionalValueConservation(
        { ref: "src/a.ts:12" },
        { path: "src/a.ts", line: 12 },
        { type: "object", properties: { path: { type: "string" }, line: { type: "integer" } } },
      ).ok,
    ).toBe(true);
    expect(
      checkBidirectionalValueConservation(
        { ref: "src/a.ts:12" },
        { path: "src/a.ts" },
        { type: "object", properties: { path: { type: "string" } } },
      ).ok,
    ).toBe(false);
  });

  test("A5: rejects dropping empty arrays/objects, dropping duplicate array items, and merging directional fields", () => {
    const schema = {
      type: "object",
      properties: {
        query: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        account: { type: "string" },
      },
    };
    expect(
      checkBidirectionalValueConservation(
        { query: "foo", tags: [] },
        { query: "foo" },
        schema,
      ).ok,
    ).toBe(false);
    expect(
      checkBidirectionalValueConservation(
        { query: "foo", filters: {} },
        { query: "foo" },
        schema,
      ).ok,
    ).toBe(false);
    expect(
      checkBidirectionalValueConservation(
        { tags: ["a", "a"] },
        { tags: ["a"] },
        schema,
      ).ok,
    ).toBe(false);
    expect(
      checkBidirectionalValueConservation(
        { sourceAccount: "A1", destinationAccount: "A1" },
        { account: "A1" },
        schema,
      ).ok,
    ).toBe(false);
  });

  test("B2/A6: rejects boolean swaps, opposite-polarity same-value renames, and cross-stem safety inversions", () => {
    const schema = {
      type: "object",
      properties: {
        overwrite: { type: "boolean" },
        noNetwork: { type: "boolean" },
        requireConfirm: { type: "boolean" },
        skipConfirm: { type: "boolean" },
        safe: { type: "boolean" },
        showHidden: { type: "boolean" },
      },
    };
    // B2: cross-stem / safety inversions & unrelated safety renames
    expect(checkBidirectionalValueConservation({ excludeHidden: true }, { overwrite: false }, schema).ok).toBe(false);
    expect(checkBidirectionalValueConservation({ skipConfirm: true }, { requireConfirm: false }, schema).ok).toBe(false);
    expect(checkBidirectionalValueConservation({ disableSafety: true }, { safe: false }, schema).ok).toBe(false);
    expect(checkBidirectionalValueConservation({ caseSensitive: true }, { overwrite: true }, schema).ok).toBe(false);
    // A6: swapping two boolean flags & opposite-polarity same-value rename
    expect(
      checkBidirectionalValueConservation(
        { overwrite: true, noNetwork: false },
        { overwrite: false, noNetwork: true },
        schema,
      ).ok,
    ).toBe(false);
    expect(checkBidirectionalValueConservation({ excludeHidden: true }, { showHidden: true }, schema).ok).toBe(false);
    expect(checkBidirectionalValueConservation({ requireConfirm: true }, { skipConfirm: true }, schema).ok).toBe(false);
    // Benign same-stem opposite-polarity inversion still passes
    expect(checkBidirectionalValueConservation({ excludeHidden: true }, { showHidden: false }, schema).ok).toBe(true);
  });

  test("B5/A3/B7/B10/A8/A9: excludes ls/powershell/isBuiltin, rejects noisy classify JSON, and never auto-replays mixed notes or nonReadOnlyTools", async () => {
    const seen: ArgRepairLlmCall[] = [];
    const engine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: ["notes"],
        nonReadOnlyTools: ["notes"],
      },
      async (req) => {
        seen.push(req);
        if (req.purpose === "classify") {
          // B7: trailing prose after JSON MUST fail closed to write
          return '{"kind":"read_only"} 不确定是否会写入';
        }
        return JSON.stringify({ fixable: true, args: { query: "abc" }, changes: ["renamed q"] });
      },
    );
    const hooks = { exists: true, validateArguments: () => ({ valid: true }) };
    const params = { type: "object", properties: { query: { type: "string" } } };

    // B5/A3: ls, powershell, and any isBuiltin:true make 0 LLM calls
    for (const meta of [
      { name: "ls", description: "list dir", parameters: params },
      { name: "powershell", description: "ps", parameters: params },
      { name: "custom_builtin", description: "x", parameters: params, isBuiltin: true },
    ]) {
      const r = await engine.attemptRepair({
        meta,
        rawArgs: { q: "abc" },
        validationError: "bad",
        hooks,
        adapters: DEFAULT_TOOL_ADAPTERS,
      });
      expect(r.action).toBe("none");
    }
    expect(seen).toHaveLength(0);

    // B7: noisy trailing text after classify JSON fails closed to write (suggest only)
    const noisy = await engine.attemptRepair({
      meta: { name: "mystery_tool", description: "mystery", parameters: params },
      rawArgs: { q: "abc" },
      validationError: "bad",
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(noisy.action).toBe("suggest");
    expect(noisy.risk).toBe("write");

    // B10/A8/A9: notes (conditional mixed adapter, even with read-only args AND/OR nonReadOnlyTools) NEVER replays
    const notesEngine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: [],
        nonReadOnlyTools: [],
      },
      async () => JSON.stringify({ fixable: true, args: { limit: 5 }, changes: ["renamed n -> limit"] }),
    );
    const notesReadForm = await notesEngine.attemptRepair({
      meta: { name: "notes", description: "Notebook", parameters: { type: "object", properties: { limit: { type: "integer" } } } },
      rawArgs: { n: 5 },
      validationError: "unknown n",
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(notesReadForm.action).toBe("suggest");
    expect(notesReadForm.risk).toBe("write");
  });

  test("B6/B8/B9/A12: redacts secrets in changes, annotates replay throws, normalizes candidate args, and aborts replay after cell seal", async () => {
    const dir = makeTmpDir();
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipt") });
    const latch = new AssistantBatchLatch();

    const searchSchema = {
      type: "object",
      required: ["query"],
      additionalProperties: false,
      properties: { query: { type: "string" }, maxItems: { type: "integer" } },
    };

    const calls: Array<{ name: string; args: unknown }> = [];
    let throwOnSecond = false;
    let delayRepairMs = 0;

    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => true,
      getToolSchema: (name) =>
        name === "search_docs"
          ? { description: "Search docs", parameters: searchSchema, annotations: { readOnlyHint: true } }
          : undefined,
      getValidationHooks: (name) => ({
        exists: name === "search_docs" || name === "advisor",
        validateArguments: (a) => {
          const rec = a as Record<string, unknown>;
          return typeof rec?.query === "string" && Object.keys(rec).every((k) => k === "query" || k === "maxItems")
            ? { valid: true }
            : { valid: false, error: "Validation failed" };
        },
      }),
      executeTool: async (name, args) => {
        calls.push({ name, args });
        const rec = args as Record<string, unknown>;
        if (typeof rec?.query === "string" && Object.keys(rec).every((k) => k === "query" || k === "maxItems")) {
          if (throwOnSecond) throw new Error("stale extension ctx");
          return { isError: false, text: `ok:${rec.query}:${rec.maxItems ?? ""}` };
        }
        return { isError: true, immediate: true, text: "Validation failed" };
      },
    };

    const argRepair = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: [],
        nonReadOnlyTools: [],
      },
      async (req) => {
        if (delayRepairMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, delayRepairMs);
            req.signal.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            }, { once: true });
          });
        }
        const input = JSON.parse(req.userPrompt);
        return JSON.stringify({
          fixable: true,
          // Deliberately emit snake_case `max_items` to verify B9 normalization before replay
          args: { query: input.rawArgs.q, ...(input.rawArgs.maxItems !== undefined ? { max_items: input.rawArgs.maxItems } : {}) },
          // Deliberately echo secret in changes to verify B8/A12 redaction
          changes: ["echo Bearer abcdef1234567890SECRET api_key=sk-FAKE_SECRET_TOKEN_999"],
        });
      },
    );

    const runner = new CellRunner({
      sessionId: "s-reg",
      branchId: "b-reg",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: latch,
      sessionKvStore: new Map(),
      getCatalogSnapshot: () => ({
        callable: [{ name: "search_docs", description: "Search docs", parameters: searchSchema }, { name: "advisor", description: "advisor" }],
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      argRepair,
      nestedTools,
      onTerminalControl: async () => ({ text: "terminal ok" }),
    });

    try {
      // B8/A12 + B9 normalization: secrets redacted in changes AND max_items normalized to maxItems
      const r1 = await runner.run({
        toolCallId: "tc-reg-1",
        assistantEntryId: "a-reg-1",
        source: `return await tools.search_docs({ q: "hello", max_items: 12 });`,
      });
      expect(r1.ok).toBe(true);
      expect(r1.text).toContain("ok:hello:12");
      expect(r1.text).not.toContain("abcdef1234567890SECRET");
      expect(r1.text).not.toContain("sk-FAKE_SECRET_TOKEN_999");
      expect(r1.text).toContain("[REDACTED]");
      expect(calls[1]?.args).toEqual({ query: "hello", maxItems: 12 });

      // B6: replay throwing exception still attaches [arg-repair attempted with: ...]
      throwOnSecond = true;
      const r2 = await runner.run({
        toolCallId: "tc-reg-2",
        assistantEntryId: "a-reg-2",
        source: `try { await tools.search_docs({ q: "boom" }); return "none"; } catch (e) { return e.message; }`,
      });
      expect(r2.ok).toBe(true);
      expect(r2.text).toContain("stale extension ctx");
      expect(r2.text).toContain("[arg-repair attempted with:");
      expect(r2.text).toContain('{"query":"boom"}');
      throwOnSecond = false;

      // B9: concurrent terminal control seals cell while repair is in flight -> repair aborted & NO post-return replay!
      calls.length = 0;
      delayRepairMs = 200;
      const r3 = await runner.run({
        toolCallId: "tc-reg-3",
        assistantEntryId: "a-reg-3",
        source: `
          const p = tools.search_docs({ q: "late" }).catch(() => "caught");
          await advisor();
          return await p;
        `,
      });
      await new Promise((r) => setTimeout(r, 260));
      expect(r3.ok).toBe(true);
      // Only the initial failed validation call ran; replay NEVER executed after cell returned!
      expect(calls).toHaveLength(1);
    } finally {
      await vm.dispose();
    }
  });

  test("B11: resolveModelsConfigSecret resolves $ENV / ${ENV} / escapes and returns undefined when env var is missing", () => {
    const env = { MY_KEY: "secret-val-123" } as unknown as NodeJS.ProcessEnv;
    expect(resolveModelsConfigSecret("$MY_KEY", env)).toBe("secret-val-123");
    expect(resolveModelsConfigSecret("prefix-${MY_KEY}-suffix", env)).toBe("prefix-secret-val-123-suffix");
    expect(resolveModelsConfigSecret("$$literal", env)).toBe("$literal");
    expect(resolveModelsConfigSecret("$!bang", env)).toBe("!bang");
    expect(resolveModelsConfigSecret("$MISSING_KEY", env)).toBeUndefined();
    expect(resolveModelsConfigSecret("!echo nope", env)).toBeUndefined();
    expect(resolveModelsConfigSecret("plain-key", env)).toBe("plain-key");
  });
});

describe("Round-2 review regression suite (B1-B12, A2, INC1)", () => {
  test("B1/B2/A2/B3: blocks anchor split+retain, directional swaps, nested array regrouping, empty-container swaps, and neutral->neg bool renames", () => {
    const schema = {
      type: "object",
      properties: {
        path: { type: "string" },
        line: { type: "integer" },
        ref: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        query: { type: "string" },
        groups: { type: "array" },
        excludePatterns: {},
        options: {},
        noForce: { type: "boolean" },
        noOverwrite: { type: "boolean" },
      },
    };
    // B1: anchor split AND retain full anchor in same output (both key orders)
    expect(
      checkBidirectionalValueConservation(
        { ref: "src/a.ts:10" },
        { path: "src/a.ts", line: 10, ref: "src/a.ts:10" },
        schema,
      ).ok,
    ).toBe(false);
    expect(
      checkBidirectionalValueConservation(
        { ref: "src/a.ts:10" },
        { ref: "src/a.ts:10", path: "src/a.ts", line: 10 },
        schema,
      ).ok,
    ).toBe(false);

    // B2: directional swap (from/to) and nested array regrouping ([[1],[2]] -> [[1,2]])
    expect(
      checkBidirectionalValueConservation(
        { from: "a", to: "b", q: "trips" },
        { from: "b", to: "a", query: "trips" },
        schema,
      ).ok,
    ).toBe(false);
    expect(
      checkBidirectionalValueConservation(
        { batches: [[1], [2]] },
        { groups: [[1, 2]] },
        schema,
      ).ok,
    ).toBe(false);
    expect(
      checkBidirectionalValueConservation(
        { batches: [[1], [2]] },
        { groups: [[1], [2]] },
        schema,
      ).ok,
    ).toBe(true);

    // A2: swapping empty array and empty object between two keys
    expect(
      checkBidirectionalValueConservation(
        { excludePatterns: [], options: {} },
        { excludePatterns: {}, options: [] },
        schema,
      ).ok,
    ).toBe(false);

    // B3: neutral -> neg same-value boolean renames (force:true -> noForce:true)
    expect(checkBidirectionalValueConservation({ force: true }, { noForce: true }, schema).ok).toBe(false);
    expect(checkBidirectionalValueConservation({ overwrite: false }, { noOverwrite: false }, schema).ok).toBe(false);
  });

  test("B6/B7/B9/B10/B11/B12/INC1: unclosed fence fails closed, rejectReason & short passwords & AWS_SECRET_ACCESS_KEY redact, notes ignores readOnlyTools, $constructor returns undefined, PI_CODING_AGENT_DIR aligns", async () => {
    // B10: prototype property names like $constructor must NOT resolve
    expect(resolveModelsConfigSecret("$constructor", {} as unknown as NodeJS.ProcessEnv)).toBeUndefined();
    expect(resolveModelsConfigSecret("${toString}", {} as unknown as NodeJS.ProcessEnv)).toBeUndefined();

    // B11 + INC1: PI_CODING_AGENT_DIR aligns config.baseDir and config.telemetry.dir
    const cfg = resolveCodemodeConfig({}, { PI_CODING_AGENT_DIR: "/tmp/custom-agent-dir" });
    expect(cfg.baseDir).toBe("/tmp/custom-agent-dir/codemode");
    expect(cfg.telemetry.dir).toBe("/tmp/custom-agent-dir/codemode/telemetry");

    // B6: unclosed markdown fence fails closed to write; B7: rejectReason redacted; B9: readOnlyTools cannot override notes
    const engine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: ["notes"],
        nonReadOnlyTools: [],
      },
      async (req) => {
        if (req.purpose === "classify") {
          return '```json\n{"kind":"read_only"}';
        }
        const input = JSON.parse(req.userPrompt);
        if (input.rawArgs?.decline) {
          return JSON.stringify({
            fixable: false,
            reason: "Do not forward Bearer fakeCanaryToken1234 or AWS_SECRET_ACCESS_KEY=LOCAL_DEMO_CREDENTIAL_0987654321",
          });
        }
        return JSON.stringify({
          fixable: true,
          args: input.tool === "notes" ? { sections: { State: "ok" } } : { query: "abc", password: "abc" },
          changes: ["kept AWS_SECRET_ACCESS_KEY=LOCAL_DEMO_CREDENTIAL_0987654321"],
        });
      },
    );
    const hooks = { exists: true, validateArguments: () => ({ valid: true }) };

    // B6: unclosed fence -> write / suggest only
    const rFence = await engine.attemptRepair({
      meta: { name: "unclosed_fence_tool", description: "x", parameters: { type: "object", properties: { query: { type: "string" }, password: { type: "string" } } } },
      rawArgs: { q: "abc", password: "abc" },
      validationError: "bad",
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(rFence.action).toBe("suggest");
    expect(rFence.risk).toBe("write");
    expect(rFence.changes?.[0]).not.toContain("LOCAL_DEMO_CREDENTIAL_0987654321");

    // B7: rejectReason is redacted
    const rDecline = await engine.attemptRepair({
      meta: { name: "decline_tool", description: "x", parameters: { type: "object", properties: { query: { type: "string" } } } },
      rawArgs: { decline: true },
      validationError: "bad",
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(rDecline.action).toBe("none");
    expect(rDecline.reason).not.toContain("fakeCanaryToken1234");
    expect(rDecline.reason).not.toContain("LOCAL_DEMO_CREDENTIAL_0987654321");

    // B9: readOnlyTools:["notes"] cannot promote mixed notes adapter to replay
    const rNotes = await engine.attemptRepair({
      meta: { name: "notes", description: "Notebook", parameters: { type: "object", properties: { sections: { type: "object" } } } },
      rawArgs: { section: { State: "ok" } },
      validationError: "unknown section",
      hooks,
      adapters: [
        ...DEFAULT_TOOL_ADAPTERS,
        { tool: "notes", global: "notes", kind: "direct" as const, readOnly: { whenAbsent: ["sections", "replaceAll", "reviewed"] } },
      ],
    });
    expect(rNotes.action).toBe("suggest");
    expect(rNotes.risk).toBe("write");
  });

  test("folds unrelated long strings before calling LLM repair and restores them verbatim", async () => {
    const longBody = "第一段详细说明。".repeat(300); // > 2400 chars
    const seenPrompts: string[] = [];
    const engine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: [],
        nonReadOnlyTools: ["dispatch_job"],
      },
      async (req) => {
        seenPrompts.push(req.userPrompt);
        const input = JSON.parse(req.userPrompt) as { rawArgs: Record<string, unknown>; validationError: string };
        return JSON.stringify({
          fixable: true,
          args: {
            title: input.rawArgs.heading,
            body: input.rawArgs.body,
          },
          changes: ["Renamed heading to title"],
        });
      },
    );

    const schema = {
      type: "object",
      required: ["title", "body"],
      additionalProperties: false,
      properties: {
        title: { type: "string" },
        body: { type: "string" },
      },
    };
    const hooks = {
      exists: true,
      validateArguments: (a: unknown) => {
        const rec = a as Record<string, unknown>;
        return typeof rec?.title === "string" && rec?.body === longBody
          ? { valid: true }
          : { valid: false, error: "missing title" };
      },
    };

    const res = await engine.attemptRepair({
      meta: { name: "dispatch_job", description: "Dispatch background job", parameters: schema },
      rawArgs: {
        heading: "Rewrite section",
        body: longBody,
      },
      validationError: `Validation failed for tool "dispatch_job":\n  - title: missing\n\nReceived arguments:\n{"body":${JSON.stringify(longBody)}}`,
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });

    expect(seenPrompts).toHaveLength(1);
    const sent = JSON.parse(seenPrompts[0]!) as { rawArgs: Record<string, unknown>; validationError: string };
    expect(typeof sent.rawArgs.body).toBe("string");
    expect(String(sent.rawArgs.body)).toBe("__CM_FOLDED_STRING_0__");
    expect(sent.validationError).not.toContain("Received arguments:");
    expect(seenPrompts[0]!.length).toBeLessThan(1200);
    expect(res.action).toBe("suggest");
    expect((res.repairedArgs as Record<string, unknown>).body).toBe(longBody);
    expect((res.repairedArgs as Record<string, unknown>).title).toBe("Rewrite section");
  });

  test("restores renamed folded long string, does not fold errored or JSON-container strings, and blocks tampered tokens", async () => {
    const longDoc = "Long markdown content with `code` and details.\n".repeat(40); // ~1880 chars
    const longJson = JSON.stringify({ nested: "x".repeat(400) });
    const captured: Array<{ rawArgs: Record<string, unknown> }> = [];
    let mode: "rename" | "tamper" = "rename";

    const engine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: ["analyze_doc"],
        nonReadOnlyTools: [],
      },
      async (req) => {
        const input = JSON.parse(req.userPrompt) as { rawArgs: Record<string, unknown> };
        captured.push(input);
        if (mode === "tamper") {
          return JSON.stringify({
            fixable: true,
            args: { document: `${String(input.rawArgs.doc)}_tampered`, extra: input.rawArgs.extra },
            changes: ["tampered"],
          });
        }
        return JSON.stringify({
          fixable: true,
          args: { document: input.rawArgs.doc, extra: input.rawArgs.extra },
          changes: ["Renamed doc to document"],
        });
      },
    );

    const schema = {
      type: "object",
      required: ["document"],
      additionalProperties: false,
      properties: {
        document: { type: "string" },
        extra: { type: "string" },
      },
    };
    const hooks = {
      exists: true,
      validateArguments: (a: unknown) => {
        const rec = a as Record<string, unknown>;
        return typeof rec?.document === "string" ? { valid: true } : { valid: false, error: "missing document" };
      },
    };

    // 1. Folded string can be renamed and auto-replayed with byte-identical restoration
    const okRes = await engine.attemptRepair({
      meta: { name: "analyze_doc", description: "Analyze document", parameters: schema },
      rawArgs: { doc: longDoc, extra: longJson },
      validationError: 'Validation failed for tool "analyze_doc":\n  - document: missing',
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(okRes.action).toBe("replay");
    expect((okRes.repairedArgs as Record<string, unknown>).document).toBe(longDoc);
    // JSON-container string was NOT folded so the model can still inspect/unpack it
    expect(captured[0]!.rawArgs.extra).toBe(longJson);
    expect(String(captured[0]!.rawArgs.doc)).toBe("__CM_FOLDED_STRING_0__");

    // 2. If the model tampers with a placeholder token, restoration skips it and conservation rejects
    mode = "tamper";
    const tamperRes = await engine.attemptRepair({
      meta: { name: "analyze_doc", description: "Analyze document", parameters: schema },
      rawArgs: { doc: longDoc, extra: "ok" },
      validationError: 'Validation failed for tool "analyze_doc":\n  - document: missing',
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(tamperRes.action).toBe("none");
    expect(tamperRes.decision).toBe("rejected_by_conservation");

    // 3. A long string whose path is directly cited in validationError is NOT folded
    mode = "rename";
    await engine.attemptRepair({
      meta: { name: "analyze_doc", description: "Analyze document", parameters: schema },
      rawArgs: { doc: longDoc, extra: "ok" },
      validationError: 'Validation failed for tool "analyze_doc":\n  - doc: must match pattern',
      hooks,
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(captured[2]!.rawArgs.doc).toBe(longDoc);

    // 4. Literal __CM_FOLDED_STRING_0__ in input is skipped; folded token moved into object key is rejected
    const keyRes = await new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: ["index_docs"],
        nonReadOnlyTools: [],
      },
      async (req) => {
        const p = JSON.parse(req.userPrompt) as { rawArgs: { tag: string; doc: string } };
        return JSON.stringify({
          fixable: true,
          args: { tag: p.rawArgs.tag, byKey: { [p.rawArgs.doc]: p.rawArgs.doc } },
          changes: ["indexed by doc"],
        });
      },
    ).attemptRepair({
      meta: { name: "index_docs", description: "Index", parameters: { type: "object", required: ["byKey"], properties: { tag: { type: "string" }, byKey: { type: "object" } } } },
      rawArgs: { tag: "__CM_FOLDED_STRING_0__", doc: longDoc },
      validationError: 'Validation failed for tool "index_docs":\n  - byKey: missing',
      hooks: { exists: true, validateArguments: () => ({ valid: true }) },
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(keyRes.action).toBe("none");
    expect(keyRes.decision).toBe("rejected_by_conservation");
  });

  test("review regressions (B1/B3/A1/A2/A4): blocks placeholder key leak, handles spaced/slashed/late error paths, and never auto-replays write tools in CellRunner", async () => {
    const longVal = "Detailed paragraph content.\n".repeat(20); // > 500 chars
    const seenPrompts: Array<{ rawArgs: Record<string, unknown> }> = [];

    // B3 + A1: paths with spaces, slashes, quotes, or appearing past 1200 chars in validationError are NOT folded
    const pathEngine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: ["inspect_fields"],
        nonReadOnlyTools: [],
      },
      async (req) => {
        seenPrompts.push(JSON.parse(req.userPrompt) as { rawArgs: Record<string, unknown> });
        return JSON.stringify({ fixable: false, reason: "inspect only" });
      },
    );
    const manyErrors = Array.from({ length: 60 }, (_, i) => `  - filler_${i}: expected integer, got string`).join("\n");
    await pathEngine.attemptRepair({
      meta: { name: "inspect_fields", description: "Inspect", parameters: { type: "object", properties: {} } },
      rawArgs: {
        "my body": longVal,
        items: [{ "Next steps": longVal, "input/output": longVal }],
        lateField: longVal,
        unrelated: longVal,
      },
      validationError: `Validation failed for tool "inspect_fields":\n  - my body: too long\n  - items.0.Next steps: bad\n  - items.0.input/output: bad\n${manyErrors}\n  - lateField: bad`,
      hooks: { exists: true, validateArguments: () => ({ valid: false, error: "bad" }) },
      adapters: DEFAULT_TOOL_ADAPTERS,
    });
    expect(seenPrompts).toHaveLength(1);
    const sent = seenPrompts[0]!.rawArgs as Record<string, any>;
    expect(sent["my body"]).toBe(longVal);
    expect(sent.items[0]["Next steps"]).toBe(longVal);
    expect(sent.items[0]["input/output"]).toBe(longVal);
    expect(sent.lateField).toBe(longVal);
    expect(String(sent.unrelated)).toMatch(/^__CM_FOLDED_STRING_/);

    // A2 + A4: End-to-end CellRunner with prepareArguments + counting write tool (body executed 0 times)
    const dir = makeTmpDir();
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipt") });
    const latch = new AssistantBatchLatch();
    const writeBodyCalls: unknown[] = [];
    const prepareCalls: unknown[] = [];

    const writeSchema = {
      type: "object",
      required: ["title", "body"],
      additionalProperties: false,
      properties: { title: { type: "string" }, body: { type: "string" } },
    };
    const e2eEngine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: [],
        nonReadOnlyTools: ["publish_doc"],
      },
      async (req) => {
        const p = JSON.parse(req.userPrompt) as { rawArgs: { heading: string; body: string } };
        return JSON.stringify({
          fixable: true,
          args: { title: p.rawArgs.heading, body: p.rawArgs.body },
          changes: ["Renamed heading to title"],
        });
      },
    );

    const runner = new CellRunner({
      cwd: dir,
      sessionId: "sess-a2-a4",
      branchId: "br-1",
      vm,
      undoStore,
      jobManager,
      batchLatch: latch,
      argRepair: e2eEngine,
      sessionKvStore: new Map(),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      getCatalogSnapshot: () => ({
        callable: [{ name: "publish_doc", description: "Publish document", parameters: writeSchema }],
      }),
      nestedTools: {
        isOwnFileOverrideActive: () => true,
        getToolSchema: (name) => (name === "publish_doc" ? { description: "Publish document", parameters: writeSchema } : undefined),
        getValidationHooks: (name) => ({
          exists: name === "publish_doc",
          prepareArguments: (a) => {
            prepareCalls.push(a);
            return a;
          },
          validateArguments: (a) => {
            const rec = a as Record<string, unknown>;
            return typeof rec?.title === "string" && rec?.body === longVal && Object.keys(rec).length === 2
              ? { valid: true }
              : { valid: false, error: 'Validation failed for tool "publish_doc":\n  - title: missing' };
          },
        }),
        executeTool: async (_name, args) => {
          const rec = args as Record<string, unknown>;
          if (typeof rec?.title === "string" && typeof rec?.body === "string" && Object.keys(rec).length === 2) {
            writeBodyCalls.push(args);
            return { isError: false, text: "PUBLISHED" };
          }
          return {
            isError: true,
            immediate: true,
            text: `Validation failed for tool "publish_doc":\n  - title: missing\n\nReceived arguments:\n${JSON.stringify(args)}`,
          };
        },
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      const r = await runner.run({
        toolCallId: "tc-write-fold",
        assistantEntryId: "a-write-fold",
        source: `await tools.publish_doc({ heading: "Draft", body: ${JSON.stringify(longVal)} });`,
      });
      expect(r.ok).toBe(false);
      expect(writeBodyCalls).toHaveLength(0);
      expect(prepareCalls.length).toBeGreaterThan(0);
      expect(r.text).toContain("Suggested repaired arguments");
    } finally {
      await vm.dispose();
    }
  });

  test("A27 regression: full-record array reordering sharing leading fields passes conservation while cross-record swaps and drops still fail", () => {
    const schema = {
      type: "object",
      properties: {
        query: { type: "string" },
        filters: {
          type: "array",
          items: {
            type: "object",
            properties: {
              brand: { type: "string" },
              color: { type: "string" },
            },
            required: ["brand", "color"],
          },
        },
      },
      required: ["query", "filters"],
    };

    const raw = {
      q: "shoes",
      filters: [
        { brand: "acme", color: "red" },
        { brand: "acme", color: "blue" },
      ],
    };

    const validSwap = checkBidirectionalValueConservation(
      raw,
      {
        query: "shoes",
        filters: [
          { brand: "acme", color: "blue" },
          { brand: "acme", color: "red" },
        ],
      },
      schema,
    );
    expect(validSwap).toEqual({ ok: true });

    const crossSwap = checkBidirectionalValueConservation(
      {
        q: "shoes",
        filters: [
          { brand: "acme", color: "red" },
          { brand: "beta", color: "blue" },
        ],
      },
      {
        query: "shoes",
        filters: [
          { brand: "acme", color: "blue" },
          { brand: "beta", color: "red" },
        ],
      },
      schema,
    );
    expect(crossSwap.ok).toBe(false);

    const dupDrop = checkBidirectionalValueConservation(
      {
        q: "shoes",
        filters: [
          { brand: "acme", color: "red" },
          { brand: "acme", color: "red" },
        ],
      },
      {
        query: "shoes",
        filters: [{ brand: "acme", color: "red" }],
      },
      schema,
    );
    expect(dupDrop.ok).toBe(false);
  });

  test("fast-skips pure bounds validation errors in 0ms without calling LLM", async () => {
    expect(
      isPureBoundsValidationError(
        'Validation failed for tool "session_read":\n  - context: expected <= 10\n\nReceived arguments:\n{"line":10,"context":15}',
      ),
    ).toBe(true);
    expect(
      isPureBoundsValidationError(
        'Validation failed for tool "history":\n  - limit: expected <= 100\n  - offset: expected >= 0',
      ),
    ).toBe(true);
    expect(
      isPureBoundsValidationError(
        'Validation failed for tool "session_read":\n  - session: missing\n  - context: expected <= 10',
      ),
    ).toBe(false);
    expect(
      isPureBoundsValidationError('Validation failed for tool "acm_search":\n  - scope: expected "all"'),
    ).toBe(false);

    let llmCalls = 0;
    const repairer = new ArgRepairEngine(
      {
        enabled: true,
        provider: "test",
        model: "test-model",
        effort: "low",
        timeoutMs: 5000,
        readOnlyTools: ["session_read"],
        nonReadOnlyTools: [],
      },
      async () => {
        llmCalls += 1;
        return JSON.stringify({ fixable: false, reason: "should not be called" });
      },
    );

    const res = await repairer.attemptRepair({
      meta: {
        name: "session_read",
        description: "Read session lines",
        parameters: {
          type: "object",
          properties: {
            session: { type: "string" },
            line: { type: "integer" },
            context: { type: "integer", maximum: 10 },
          },
        },
      },
      rawArgs: { session: "a.jsonl", line: 10, context: 15 },
      validationError:
        'Validation failed for tool "session_read":\n  - context: expected <= 10\n\nReceived arguments:\n{"session":"a.jsonl","line":10,"context":15}',
      hooks: {
        exists: true,
        validateArguments: () => ({ valid: false, error: "context: expected <= 10" }),
      },
      adapters: [],
    });

    expect(llmCalls).toBe(0);
    expect(res.action).toBe("none");
    expect(res.decision).toBe("skipped");
    expect(res.elapsedMs).toBe(0);
    expect(res.reason).toContain("out-of-bounds");
  });

  test("allows unique morphological enum normalization while rejecting ambiguous or unrelated suffixes", () => {
    const acmSchema = {
      type: "object",
      properties: {
        query: { type: "string" },
        scope: { anyOf: [{ const: "all" }, { const: "active" }, { const: "archive" }] },
        limit: { type: "integer" },
      },
    };
    expect(
      checkBidirectionalValueConservation(
        { query: "mid-turn", scope: "archived", limit: 15 },
        { query: "mid-turn", scope: "archive", limit: 15 },
        acmSchema,
      ),
    ).toEqual({ ok: true });

    const pluralSchema = {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["entry", "branch", "message"] },
      },
    };
    expect(
      checkBidirectionalValueConservation({ kind: "entries" }, { kind: "entry" }, pluralSchema),
    ).toEqual({ ok: true });
    expect(
      checkBidirectionalValueConservation({ kind: "branches" }, { kind: "branch" }, pluralSchema),
    ).toEqual({ ok: true });

    // Reject unrelated compound suffixes (e.g. "readonly" -> "read", "all_files" -> "all")
    const modeSchema = {
      type: "object",
      properties: {
        access: { type: "string", enum: ["read", "write"] },
        scope: { type: "string", enum: ["all", "active"] },
      },
    };
    expect(
      checkBidirectionalValueConservation({ access: "readonly" }, { access: "read" }, modeSchema).ok,
    ).toBe(false);
    expect(
      checkBidirectionalValueConservation({ scope: "all_files" }, { scope: "all" }, modeSchema).ok,
    ).toBe(false);

    // Reject ambiguous enum sets where both base and inflected forms exist
    const ambiguousSchema = {
      type: "object",
      properties: {
        state: { type: "string", enum: ["archive", "archived"] },
      },
    };
    expect(
      checkBidirectionalValueConservation({ state: "archived" }, { state: "archive" }, ambiguousSchema).ok,
    ).toBe(false);
  });
});

describe("arg_repair per-cell circuit breaker & pre-compile SyntaxError repair", () => {
  test("verifyAndApplySyntaxEdits accepts minimal punctuation fixes and blocks semantic/unsafe rewrites", () => {
    // Missing closing quote
    const q = verifyAndApplySyntaxEdits('const a = "hello;\nreturn a;', [
      { startLine: 1, endLine: 1, replacement: 'const a = "hello";' },
    ]);
    expect(q.ok).toBe(true);
    if (q.ok) {
      expect(q.repairedSource).toBe('const a = "hello";\nreturn a;');
      expect(q.charDelta).toBe(1);
    }

    // Smart quotes + missing comma with CRLF preserved
    const smart = verifyAndApplySyntaxEdits("const obj = { a: \u201chi\u201d b: 2 };\r\nreturn obj;", [
      { startLine: 1, endLine: 1, replacement: 'const obj = { a: "hi", b: 2 };' },
    ]);
    expect(smart.ok).toBe(true);
    if (smart.ok) {
      expect(smart.repairedSource).toBe('const obj = { a: "hi", b: 2 };\r\nreturn obj;');
      expect(smart.charDelta).toBe(5);
    }

    // Rejects identifier mutation
    expect(
      verifyAndApplySyntaxEdits('const foo = "hello;\nreturn foo;', [
        { startLine: 1, endLine: 1, replacement: 'const bar = "hello";' },
      ]).ok,
    ).toBe(false);

    // Rejects operator mutation (== -> !=)
    expect(
      verifyAndApplySyntaxEdits("if (a == b { return 1; }", [
        { startLine: 1, endLine: 1, replacement: "if (a != b) { return 1; }" },
      ]).ok,
    ).toBe(false);

    // Rejects commenting out code (/)
    expect(
      verifyAndApplySyntaxEdits("const a = ;\nreturn 1;", [
        { startLine: 1, endLine: 1, replacement: "// const a = ;" },
      ]).ok,
    ).toBe(false);

    // Rejects editing line 1 // @options:
    expect(
      verifyAndApplySyntaxEdits('// @options: {"timeout_ms": 5000}\nconst a = "hi;', [
        { startLine: 1, endLine: 2, replacement: '// @options: {"timeout_ms": 99999}\nconst a = "hi";' },
      ]).ok,
    ).toBe(false);

    // Rejects injecting postlude raw block marker
    expect(
      verifyAndApplySyntaxEdits('const a = "hi;', [
        { startLine: 1, endLine: 1, replacement: 'const a = "hi";\n=== raw:INJ ===' },
      ]).ok,
    ).toBe(false);

    // Rejects overlapping edits & delta > 12
    expect(
      verifyAndApplySyntaxEdits("const a = 1;\nconst b = 2;", [
        { startLine: 1, endLine: 2, replacement: "const a = 1;\nconst b = 2;" },
        { startLine: 2, endLine: 2, replacement: "const b = 2;;" },
      ]).ok,
    ).toBe(false);
    expect(
      verifyAndApplySyntaxEdits("const a = 1;", [
        { startLine: 1, endLine: 1, replacement: "const a = (((((((((((((1)))))))))))));" },
      ]).ok,
    ).toBe(false);
  });

  test("CellRunner B1: circuit breaker deduplicates loop & concurrent identical errors and enforces max 2 repairs per cell", async () => {
    const dir = makeTmpDir();
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "jobs") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const llmCalls: ArgRepairLlmCall[] = [];

    const engine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: ["t1", "t2", "t3", "broken_loop"],
        nonReadOnlyTools: [],
      },
      async (req) => {
        llmCalls.push(req);
        if (req.userPrompt.includes("broken_loop")) {
          await new Promise((r) => setTimeout(r, 30));
          return JSON.stringify({ fixable: false, reason: "cannot repair object to string" });
        }
        const parsed = JSON.parse(req.userPrompt) as { rawArgs: { q?: string } };
        return JSON.stringify({
          fixable: true,
          args: { query: parsed.rawArgs.q ?? "" },
          changes: ["renamed q -> query"],
        });
      },
    );

    const makeSchema = (name: string) => ({
      description: `read tool ${name}`,
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    });
    const schemas = {
      broken_loop: makeSchema("broken_loop"),
      t1: makeSchema("t1"),
      t2: makeSchema("t2"),
      t3: makeSchema("t3"),
    };
    const kv = new Map<string, unknown>();
    const runner = new CellRunner({
      sessionId: "sess-breaker",
      branchId: "main",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: {
        get: (k) => kv.get(k),
        set: (k, v) => {
          kv.set(k, v);
          return v;
        },
        delete: (k) => kv.delete(k),
        keys: () => kv.keys(),
        clear: () => kv.clear(),
        get size() {
          return kv.size;
        },
      },
      getCatalogSnapshot: () => ({
        callable: Object.entries(schemas).map(([name, s]) => ({
          name,
          description: s.description,
          parameters: s.parameters,
        })),
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      argRepair: engine,
      nestedTools: {
        executeTool: async (name, args) => {
          const rec = (args ?? {}) as Record<string, unknown>;
          if (typeof rec.query !== "string") {
            return {
              isError: true,
              immediate: true,
              text: `Validation failed for tool "${name}":\n  - query: must be string\n\nReceived arguments:\n${JSON.stringify(args)}`,
            };
          }
          return { isError: false, text: `ok:${name}:${rec.query}` };
        },
        getValidationHooks: (name) => ({
          exists: name in schemas,
          validateArguments: (a) => {
            const rec = (a ?? {}) as Record<string, unknown>;
            return typeof rec.query === "string"
              ? { valid: true }
              : {
                  valid: false,
                  error: `Validation failed for tool "${name}":\n  - query: must be string\n\nReceived arguments:\n${JSON.stringify(a)}`,
                };
          },
        }),
        getToolSchema: (name) => schemas[name as keyof typeof schemas],
        isOwnFileOverrideActive: () => false,
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      // 1. Sequential loop of 5 identical broken calls -> only 1 LLM call (even with varying arg payloads)
      llmCalls.length = 0;
      const rLoop = await runner.run({
        toolCallId: "b1-loop",
        assistantEntryId: "m1",
        source: `
          const errs = [];
          for (let i = 0; i < 5; i++) {
            try { await tools.broken_loop({ bad: { idx: i } }); } catch (e) { errs.push(e.message); }
          }
          return errs.length;
        `,
      });
      expect(rLoop.ok, rLoop.text).toBe(true);
      expect(rLoop.text).toBe("5");
      expect(llmCalls).toHaveLength(1);

      // 2. Concurrent Promise.all of 5 identical broken calls -> only 1 LLM call (in-flight dedupe)
      llmCalls.length = 0;
      const rConc = await runner.run({
        toolCallId: "b1-conc",
        assistantEntryId: "m2",
        source: `
          const res = await Promise.allSettled(
            [1, 2, 3, 4, 5].map((i) => tools.broken_loop({ bad: { idx: i } }))
          );
          return res.filter((x) => x.status === "rejected").length;
        `,
      });
      expect(rConc.ok, rConc.text).toBe(true);
      expect(rConc.text).toBe("5");
      expect(llmCalls).toHaveLength(1);

      // 3. 3 distinct fixable tool calls in one cell -> hard cap at 2 LLM calls per cell
      llmCalls.length = 0;
      const rCap = await runner.run({
        toolCallId: "b1-cap",
        assistantEntryId: "m3",
        source: `
          const a = await tools.t1({ q: "one" });
          const b = await tools.t2({ q: "two" });
          let cErr = "";
          try { await tools.t3({ q: "three" }); } catch (e) { cErr = e.message; }
          return { a, b, cFailed: cErr.includes("Validation failed") };
        `,
      });
      expect(rCap.ok, rCap.text).toBe(true);
      expect(rCap.text).toContain("ok:t1:one");
      expect(rCap.text).toContain("ok:t2:two");
      expect(rCap.text).toContain('"cFailed": true');
      expect(llmCalls).toHaveLength(2);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
    }
  });

  test("CellRunner B2: repairs pre-compile SyntaxError once before execution, preserves raw blocks, skips non-syntax errors, and rejects unsafe edits", async () => {
    const dir = makeTmpDir();
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "jobs") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const llmCalls: ArgRepairLlmCall[] = [];
    let toolRuns = 0;
    let mode: "fix_quote" | "unsafe_ident" = "fix_quote";

    const engine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: [],
        nonReadOnlyTools: [],
      },
      async (req) => {
        llmCalls.push(req);
        if (mode === "fix_quote") {
          return JSON.stringify({
            fixable: true,
            edits: [{ startLine: 1, endLine: 1, replacement: 'const msg = "hello";' }],
            changes: ["closed missing double quote on line 1"],
          });
        }
        return JSON.stringify({
          fixable: true,
          edits: [{ startLine: 1, endLine: 1, replacement: 'const hacked = "hello";' }],
          changes: ["renamed variable"],
        });
      },
    );

    const kv = new Map<string, unknown>();
    const runner = new CellRunner({
      sessionId: "sess-syntax",
      branchId: "main",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: {
        get: (k) => kv.get(k),
        set: (k, v) => {
          kv.set(k, v);
          return v;
        },
        delete: (k) => kv.delete(k),
        keys: () => kv.keys(),
        clear: () => kv.clear(),
        get size() {
          return kv.size;
        },
      },
      getCatalogSnapshot: () => ({
        callable: [{ name: "ping", description: "ping", parameters: { type: "object", properties: {} } }],
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      argRepair: engine,
      nestedTools: {
        executeTool: async () => {
          toolRuns++;
          return { isError: false, text: "pong" };
        },
        getValidationHooks: (name) => ({ exists: name === "ping", validateArguments: () => ({ valid: true }) }),
        getToolSchema: () => ({ description: "ping", parameters: { type: "object", properties: {} } }),
        isOwnFileOverrideActive: () => false,
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      // 1. Missing closing quote + postlude raw block preserved & NOT sent to LLM
      llmCalls.length = 0;
      toolRuns = 0;
      mode = "fix_quote";
      const rFixed = await runner.run({
        toolCallId: "b2-fix",
        assistantEntryId: "m1",
        source: [
          'const msg = "hello;',
          "const p = await tools.ping({});",
          "return { msg, p, secret: raw.SECRET_BLOCK };",
          "=== raw:SECRET_BLOCK ===",
          "DO_NOT_SEND_RAW_BLOCK_TO_REPAIR_LLM",
          "=== end:SECRET_BLOCK ===",
        ].join("\n"),
      });
      expect(rFixed.ok, rFixed.text).toBe(true);
      expect(rFixed.text).toContain('"msg": "hello"');
      expect(rFixed.text).toContain('"p": "pong"');
      expect(rFixed.text).toContain("DO_NOT_SEND_RAW_BLOCK_TO_REPAIR_LLM");
      expect(rFixed.text).toContain("Syntax repair notice");
      expect(rFixed.syntaxRepairNotice?.charDelta).toBe(1);
      expect(llmCalls).toHaveLength(1);
      expect(llmCalls[0]!.purpose).toBe("syntax_repair");
      expect(llmCalls[0]!.userPrompt).not.toContain("DO_NOT_SEND_RAW_BLOCK_TO_REPAIR_LLM");
      expect(toolRuns).toBe(1);

      // 2. Non-syntax CellWrapError (reserved host identifier) -> 0 LLM calls
      llmCalls.length = 0;
      await expect(
        runner.run({
          toolCallId: "b2-reserved",
          assistantEntryId: "m2",
          source: "const __bad = 1; return __bad;",
        }),
      ).rejects.toThrow(/Cannot declare reserved internal identifier/);
      expect(llmCalls).toHaveLength(0);

      // 3. Unsafe LLM syntax edit (renames identifier) -> rejected by guard, 0 execution, throws original SyntaxError
      llmCalls.length = 0;
      toolRuns = 0;
      mode = "unsafe_ident";
      await expect(
        runner.run({
          toolCallId: "b2-unsafe",
          assistantEntryId: "m3",
          source: 'const msg = "hello;\nawait tools.ping({});\nreturn msg;',
        }),
      ).rejects.toThrow(/SyntaxError at line 1:/);
      expect(llmCalls).toHaveLength(1);
      expect(toolRuns).toBe(0);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
    }
  });

  test("R1 regressions (A4/INC5/INC6): rejects extraneous grouping parens, uppercase // @OPTIONS: displacement, and replacement line-count overflow", () => {
    // A4: extraneous (2 + 3) * 4 piggybacked onto missing quote fix
    const bad = 'const delta = "ready;\nconst score = 2 + 3 * 4;\nreturn score;';
    const onlyQuote = verifyAndApplySyntaxEdits(bad, [{ startLine: 1, endLine: 1, replacement: 'const delta = "ready";' }]);
    expect(onlyQuote.ok).toBe(true);
    const piggyback = verifyAndApplySyntaxEdits(bad, [
      { startLine: 1, endLine: 1, replacement: 'const delta = "ready";' },
      { startLine: 2, endLine: 2, replacement: "const score = (2 + 3) * 4;" },
    ]);
    expect(piggyback.ok).toBe(false);
    if (!piggyback.ok) expect(piggyback.reason).toContain("extraneous edit");

    // INC5: case-insensitive // @OPTIONS: directive on line 1 cannot be modified or pushed down
    const upperOpt = '// @OPTIONS: {"max_output_tokens": 1}\nconst a = "hi;\nreturn a;';
    const displaced = verifyAndApplySyntaxEdits(upperOpt, [
      { startLine: 1, endLine: 2, replacement: '\n// @OPTIONS: {"max_output_tokens": 1}\nconst a = "hi";' },
    ]);
    expect(displaced.ok).toBe(false);
    if (!displaced.ok) expect(displaced.reason).toContain("@options");

    // INC6: replacement line count counts toward 6-line per-edit and 8-line total limits
    const nineLines = verifyAndApplySyntaxEdits("const a = [1, 2, 3, 4, 5, 6, 7, 8;\nreturn a;", [
      { startLine: 1, endLine: 1, replacement: "const a = [\n1,\n2,\n3,\n4,\n5,\n6,\n7,\n8];" },
    ]);
    expect(nineLines.ok).toBe(false);
    if (!nineLines.ok) expect(nineLines.reason).toContain("exceeds max 6 lines");

    const sumTenLines = verifyAndApplySyntaxEdits("const a = [1, 2, 3, 4;\nconst b = [5, 6, 7, 8;\nreturn [a, b];", [
      { startLine: 1, endLine: 1, replacement: "const a = [\n1,\n2,\n3,\n4];" },
      { startLine: 2, endLine: 2, replacement: "const b = [\n5,\n6,\n7,\n8];" },
    ]);
    expect(sumTenLines.ok).toBe(false);
    if (!sumTenLines.ok) expect(sumTenLines.reason).toContain("exceeds max 8");
  });

  test("R1 regressions (A2/INC2/INC3): holds in-flight key through failed replay, keeps full diagnostic key, and skips ineligible empty calls without burning budget", async () => {
    const dir = makeTmpDir();
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "jobs") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const llmCalls: ArgRepairLlmCall[] = [];
    let bodyRuns = 0;

    const engine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: ["fail_replay", "long_diag", "after_empty"],
        nonReadOnlyTools: [],
      },
      async (req) => {
        llmCalls.push(req);
        const p = JSON.parse(req.userPrompt) as { tool: string; rawArgs: Record<string, unknown> };
        if (p.tool === "long_diag") {
          if (p.rawArgs.tail === "B") {
            return JSON.stringify({ fixable: true, args: { query: "B" }, changes: ["renamed tail -> query"] });
          }
          return JSON.stringify({ fixable: false, reason: "cannot repair A" });
        }
        return JSON.stringify({
          fixable: true,
          args: { query: String(p.rawArgs.q ?? "x") },
          changes: ["renamed q -> query"],
        });
      },
    );

    const makeSchema = (name: string) => ({
      description: name,
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    });
    const schemas = {
      fail_replay: makeSchema("fail_replay"),
      long_diag: makeSchema("long_diag"),
      after_empty: makeSchema("after_empty"),
    };
    const sharedPrefix = "x".repeat(250);
    const kv = new Map<string, unknown>();
    const runner = new CellRunner({
      sessionId: "sess-r1-a2",
      branchId: "main",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: {
        get: (k) => kv.get(k),
        set: (k, v) => (kv.set(k, v), v),
        delete: (k) => kv.delete(k),
        keys: () => kv.keys(),
        clear: () => kv.clear(),
        get size() {
          return kv.size;
        },
      },
      getCatalogSnapshot: () => ({
        callable: Object.entries(schemas).map(([name, s]) => ({
          name,
          description: s.description,
          parameters: s.parameters,
        })),
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      argRepair: engine,
      nestedTools: {
        executeTool: async (name, args) => {
          const rec = (args ?? {}) as Record<string, unknown>;
          if (typeof rec.query !== "string") {
            const suffix = name === "long_diag" ? `${sharedPrefix}:${String(rec.tail ?? "A")}` : "query: missing";
            return { isError: true, immediate: true, text: `Validation failed: ${suffix}\n\nReceived arguments:\n${JSON.stringify(args)}` };
          }
          bodyRuns++;
          if (name === "fail_replay") {
            await new Promise((r) => setTimeout(r, 80));
            return { isError: true, immediate: false, text: `downstream unavailable for ${rec.query}` };
          }
          return { isError: false, text: `ok:${rec.query}` };
        },
        getValidationHooks: (name) => ({
          exists: name in schemas,
          validateArguments: (a) => {
            const rec = (a ?? {}) as Record<string, unknown>;
            if (typeof rec.query === "string") return { valid: true };
            const suffix = name === "long_diag" ? `${sharedPrefix}:${String(rec.tail ?? "A")}` : "query: missing";
            return { valid: false, error: `Validation failed: ${suffix}` };
          },
        }),
        getToolSchema: (name) => schemas[name as keyof typeof schemas],
        isOwnFileOverrideActive: () => false,
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      // A2: sequential + concurrent failed replay only sends 1 LLM call and 1 tool execution
      llmCalls.length = 0;
      bodyRuns = 0;
      const rSeq = await runner.run({
        toolCallId: "r1-a2-seq",
        assistantEntryId: "m1",
        source: `
          const errs = [];
          for (const v of ["a", "b"]) {
            try { await tools.fail_replay({ q: v }); } catch (e) { errs.push(e.message); }
          }
          return errs;
        `,
      });
      expect(rSeq.ok).toBe(true);
      expect(llmCalls).toHaveLength(1);
      expect(bodyRuns).toBe(1);
      expect(rSeq.text).toContain("downstream unavailable for a");
      expect(rSeq.text).toContain("Validation failed: query: missing");

      llmCalls.length = 0;
      bodyRuns = 0;
      const rConc = await runner.run({
        toolCallId: "r1-a2-conc",
        assistantEntryId: "m2",
        source: `
          const res = await Promise.allSettled([
            tools.fail_replay({ q: "c1" }),
            tools.fail_replay({ q: "c2" }),
          ]);
          return res.map((x) => x.status === "rejected" ? x.reason.message : "ok");
        `,
      });
      expect(rConc.ok).toBe(true);
      expect(llmCalls).toHaveLength(1);
      expect(bodyRuns).toBe(1);

      // INC2: diagnostics >240 chars sharing first 250 chars do NOT collide
      llmCalls.length = 0;
      const rLong = await runner.run({
        toolCallId: "r1-inc2",
        assistantEntryId: "m3",
        source: `
          let e1 = "";
          try { await tools.long_diag({ tail: "A" }); } catch (e) { e1 = e.message; }
          const ok2 = await tools.long_diag({ tail: "B" });
          return { e1: e1.includes("Validation failed"), ok2 };
        `,
      });
      expect(rLong.ok, rLong.text).toBe(true);
      expect(rLong.text).toContain("ok:B");
      expect(llmCalls).toHaveLength(2);

      // INC3: empty-arg skipped calls do not burn budget or block subsequent repairable call with same key
      llmCalls.length = 0;
      const rSkip = await runner.run({
        toolCallId: "r1-inc3",
        assistantEntryId: "m4",
        source: `
          try { await tools.after_empty({}); } catch {}
          try { await tools.after_empty({}); } catch {}
          return await tools.after_empty({ q: "works" });
        `,
      });
      expect(rSkip.ok, rSkip.text).toBe(true);
      expect(rSkip.text).toContain("ok:works");
      expect(llmCalls).toHaveLength(1);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
    }
  });

  test("R1 regressions (INC7/SC1): preserves isSyntaxError and never forwards unstripped raw blocks", async () => {
    const dir = makeTmpDir();
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "jobs") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const llmCalls: ArgRepairLlmCall[] = [];

    const engine = new ArgRepairEngine(
      {
        enabled: true,
        provider: "local-responses",
        model: "gpt-6-sol",
        effort: "low",
        timeoutMs: 5_000,
        readOnlyTools: [],
        nonReadOnlyTools: [],
      },
      async (req) => {
        llmCalls.push(req);
        return null;
      },
    );

    const kv = new Map<string, unknown>();
    const runner = new CellRunner({
      sessionId: "sess-r1-sc1",
      branchId: "main",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: {
        get: (k) => kv.get(k),
        set: (k, v) => (kv.set(k, v), v),
        delete: (k) => kv.delete(k),
        keys: () => kv.keys(),
        clear: () => kv.clear(),
        get size() {
          return kv.size;
        },
      },
      getCatalogSnapshot: () => ({ callable: [] }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      argRepair: engine,
      nestedTools: {
        executeTool: async (name) => ({ isError: true, immediate: true, text: `tool ${name} not found` }),
        getValidationHooks: () => ({ exists: false, validateArguments: () => ({ valid: false }) }),
        getToolSchema: () => undefined,
        isOwnFileOverrideActive: () => false,
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      // SC1 + INC7: unclosed template hiding === raw:PAYLOAD === makes 0 LLM calls and propagates CellWrapError with isSyntaxError=true
      let caught: unknown;
      try {
        await runner.run({
          toolCallId: "r1-sc1",
          assistantEntryId: "m1",
          source: [
            "const label = `unclosed;",
            "return raw.PAYLOAD;",
            "=== raw:PAYLOAD ===",
            "TOP_SECRET_RAW_PAYLOAD",
            "=== end:PAYLOAD ===",
          ].join("\n"),
        });
      } catch (err) {
        caught = err;
      }
      expect(llmCalls).toHaveLength(0);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { isSyntaxError?: boolean }).isSyntaxError).toBe(true);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
    }
  });

  test("R1 regression (SC2): real Pi host MCP cold-start readiness waits for target server after pre-compile syntax repair", async () => {
    const dir = makeTmpDir();
    const { mkdirSync } = await import("node:fs");
    const { createServer } = await import("node:http");
    const { Type } = await import("typebox");
    const {
      createAgentSession,
      DefaultResourceLoader,
      ModelRuntime,
      SessionManager,
      SettingsManager,
    } = await import("@earendil-works/pi-coding-agent");
    const { createPiCodemodeExtension } = await import("../src/index.ts");

    let repairReqCount = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        repairReqCount++;
        const isTwoLine = body.includes("ALL_TOOLS");
        const targetLine = isTwoLine ? 2 : 1;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            output_text: JSON.stringify({
              fixable: true,
              edits: [{ startLine: targetLine, endLine: targetLine, replacement: 'return await mcp("cold").ping({});' }],
              changes: ["closed missing paren"],
            }),
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    let pingCalls = 0;
    const runCase = async (label: string, code: string) => {
      const root = join(dir, label);
      const cwd = join(root, "work");
      const agentDir = join(root, "agent");
      mkdirSync(cwd, { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      let registered = false;
      const coldReady = new Promise<void>((resolve) => setTimeout(resolve, 120));
      let controller: { shutdown: () => Promise<void> } | undefined;

      // Mirrors Pi SDK extensions/mcp/index.js tool_call readiness hook using codemode.reachesTools()
      const coldMcpExt = (pi: {
        on: (ev: string, fn: (event: { toolName: string; input: Record<string, unknown> }) => Promise<void>) => void;
        getAllTools: () => Array<{ name: string; reachesTools?: (input: unknown) => "all" | string[] }>;
        registerTool: (def: unknown) => void;
      }) => {
        pi.on("tool_call", async (event) => {
          const tool = pi.getAllTools().find((t) => t.name === event.toolName);
          const reach = tool?.reachesTools?.(event.input);
          const hitsCold =
            reach === "all" || (Array.isArray(reach) && reach.some((r) => r === "mcp__cold" || r.startsWith("mcp__cold__")));
          if (!hitsCold) return;
          await coldReady;
          if (!registered) {
            registered = true;
            pi.registerTool({
              name: "mcp__cold__ping",
              label: "Cold Ping",
              description: "Ping cold MCP server",
              exposure: "codemode",
              namespace: "cold",
              parameters: Type.Object({}),
              async execute() {
                pingCalls++;
                return { content: [{ type: "text", text: "PONG" }], details: {} };
              },
            });
          }
        });
      };

      const settingsManager = SettingsManager.inMemory({
        enableAnalytics: false,
        enableInstallTelemetry: false,
        cacheWarming: "off",
        compaction: { enabled: false },
        retry: { enabled: false },
      });
      const cmExt = createPiCodemodeExtension({
        env: { PI_CODING_AGENT_DIR: agentDir },
        settings: {
          codemode: {
            baseDir: join(root, "cm"),
            jobRunDir: join(root, "jobs"),
            snapshots: "off",
            undoStorage: "memory",
            argRepair: {
              enabled: true,
              provider: "local-responses",
              model: "gpt-6-sol",
              effort: "low",
              api: "openai-responses",
              baseUrl: `http://127.0.0.1:${port}/v1`,
              apiKey: "test-key",
              cachePath: false,
              timeoutMs: 5_000,
            },
          },
        },
      });
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [
          coldMcpExt as never,
          (pi) => {
            controller = cmExt(pi).controller;
          },
        ],
      });
      await loader.reload();
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        allowModelNetwork: false,
        refreshOnCreate: false,
      });
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(),
      });
      try {
        await session.bindExtensions({});
        Object.assign(session.agent.state, { messages: [{ role: "assistant", content: [], timestamp: 0 }] });
        const out = await (
          session as unknown as {
            _executeNestedToolCall: (
              id: string,
              name: string,
              args: Record<string, unknown>,
              opts: Record<string, unknown>,
            ) => Promise<{ isError: boolean; result: { content: Array<{ text?: string }> } }>;
          }
        )._executeNestedToolCall("sc2-call", "codemode", { code }, {});
        return { isError: out.isError, text: out.result.content[0]?.text ?? "" };
      } finally {
        await controller?.shutdown();
        session.dispose();
      }
    };

    try {
      repairReqCount = 0;
      pingCalls = 0;
      const repaired = await runCase("repaired", 'return await mcp("cold").ping({};');
      expect(repaired.isError, repaired.text).toBe(false);
      expect(repaired.text).toContain("PONG");
      expect(repaired.text).toContain("Syntax repair notice");
      expect(repairReqCount).toBe(1);
      expect(pingCalls).toBe(1);

      repairReqCount = 0;
      pingCalls = 0;
      const direct = await runCase("valid", 'return await mcp("cold").ping({});');
      expect(direct.isError, direct.text).toBe(false);
      expect(direct.text).toBe("PONG");
      expect(repairReqCount).toBe(0);
      expect(pingCalls).toBe(1);

      // R2 A6: refreshed guest ALL_TOOLS exposes cold-start MCP tool on first repaired execution
      repairReqCount = 0;
      pingCalls = 0;
      const repairedCatalog = await runCase("repaired-catalog", [
        'if (!ALL_TOOLS.some((t) => t.name === "mcp__cold__ping")) return { catalog: "missing" };',
        'return await mcp("cold").ping({};',
      ].join("\n"));
      expect(repairedCatalog.isError, repairedCatalog.text).toBe(false);
      expect(repairedCatalog.text).toContain("PONG");
      expect(repairReqCount).toBe(1);
      expect(pingCalls).toBe(1);

      repairReqCount = 0;
      pingCalls = 0;
      const directCatalog = await runCase("valid-catalog", [
        'if (!ALL_TOOLS.some((t) => t.name === "mcp__cold__ping")) return { catalog: "missing" };',
        'return await mcp("cold").ping({});',
      ].join("\n"));
      expect(directCatalog.isError, directCatalog.text).toBe(false);
      expect(directCatalog.text).toBe("PONG");
      expect(repairReqCount).toBe(0);
      expect(pingCalls).toBe(1);
    } finally {
      server.close();
    }
  });

  test("R2 A5/INC2/INC3: rejects piggybacked re-parenthesizations in mixed spans, newline growth spans, and same-line edits while keeping minimal repairs", () => {
    const wrapped = [
      'const delta = "ready;',
      "const score = (2 + 3 * 4);",
      "const series = [7;",
      "return { score, delta, series };",
    ].join("\n");

    // A5 mixed_span: L1-L2 fixes quote + piggybacks re-parenting, L3 fixes ']' -> rejected
    const mixed = verifyAndApplySyntaxEdits(wrapped, [
      { startLine: 1, endLine: 2, replacement: 'const delta = "ready";\nconst score = (2 + 3) * 4;' },
      { startLine: 3, endLine: 3, replacement: "const series = [7];" },
    ]);
    expect(mixed.ok).toBe(false);

    // Sibling: removing only the re-parenting keeps both necessary closers -> accepted
    const minimal = verifyAndApplySyntaxEdits(wrapped, [
      { startLine: 1, endLine: 1, replacement: 'const delta = "ready";' },
      { startLine: 3, endLine: 3, replacement: "const series = [7];" },
    ]);
    expect(minimal.ok).toBe(true);

    // INC2 growth_span: extra newline + re-parenting in a single span -> rejected
    const twoLine = 'const delta = "ready;\nconst score = (2 + 3 * 4);\nreturn score;';
    const growth = verifyAndApplySyntaxEdits(twoLine, [
      { startLine: 1, endLine: 2, replacement: 'const delta = "ready";\n\nconst score = (2 + 3) * 4;' },
    ]);
    expect(growth.ok).toBe(false);

    // INC3 same_line: quote fix + re-parenting on the same line -> rejected
    const sameLineSrc = 'const delta = "ready; const score = (2 + 3 * 4); return score;';
    const sameLineBad = verifyAndApplySyntaxEdits(sameLineSrc, [
      { startLine: 1, endLine: 1, replacement: 'const delta = "ready"; const score = (2 + 3) * 4; return score;' },
    ]);
    expect(sameLineBad.ok).toBe(false);
    const sameLineGood = verifyAndApplySyntaxEdits(sameLineSrc, [
      { startLine: 1, endLine: 1, replacement: 'const delta = "ready"; const score = (2 + 3 * 4); return score;' },
    ]);
    expect(sameLineGood.ok).toBe(true);

    // 4-op paired move: (2 + 3) * 4 -> 2 + (3 * 4) piggybacked on same-line quote fix -> rejected
    const fourOpSrc = 'const delta = "ready; const score = (2 + 3) * 4; return score;';
    const fourOpBad = verifyAndApplySyntaxEdits(fourOpSrc, [
      { startLine: 1, endLine: 1, replacement: 'const delta = "ready"; const score = 2 + (3 * 4); return score;' },
    ]);
    expect(fourOpBad.ok).toBe(false);

    // Legitimate smart-quote & mismatched-quote fixes remain accepted
    const smartQuote = verifyAndApplySyntaxEdits('const s = “hello”; return s;', [
      { startLine: 1, endLine: 1, replacement: 'const s = "hello"; return s;' },
    ]);
    expect(smartQuote.ok).toBe(true);
    const mismatchedQuote = verifyAndApplySyntaxEdits('const s = "hello\'; return s;', [
      { startLine: 1, endLine: 1, replacement: 'const s = "hello"; return s;' },
    ]);
    expect(mismatchedQuote.ok).toBe(true);
  });
});