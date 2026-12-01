import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArgRepairEngine,
  AssistantBatchLatch,
  CellRunner,
  CodemodeTelemetry,
  summarizeArgsRedacted,
  type NestedToolExecutor,
} from "../src/execution/index.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { resolveCodemodeConfig } from "../src/pi-adapters/config.ts";
import { VmClient } from "../src/runtime/index.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-codemode-telemetry-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CodemodeTelemetry + CellRunner unified friction logging", () => {
  test("records arg_repair (before/decision/after for replay, suggest, conservation reject, model reject), schema_normalize, tool_failure, discovery_lookup, cell_summary, and redacts secrets with 0600 file mode", async () => {
    const dir = makeTmpDir();
    const telDir = join(dir, "telemetry");
    const telemetry = new CodemodeTelemetry({ enabled: true, dir: telDir, maxPayloadChars: 1200 });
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
    const sendSchema = {
      type: "object",
      required: ["to", "message"],
      additionalProperties: false,
      properties: { to: { type: "string" }, message: { type: "string" } },
    };

    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => true,
      getToolSchema: (name) => {
        if (name === "search_docs") {
          return { description: "Search docs", parameters: searchSchema, annotations: { readOnlyHint: true } };
        }
        if (name === "send_msg") {
          return { description: "Send chat message", parameters: sendSchema, annotations: { readOnlyHint: false } };
        }
        return undefined;
      },
      getValidationHooks: (name) => ({
        exists: name === "search_docs" || name === "send_msg",
        validateArguments: (a) => {
          const rec = a as Record<string, unknown>;
          if (name === "search_docs") {
            return typeof rec?.query === "string" && Object.keys(rec).every((k) => k === "query" || k === "maxItems")
              ? { valid: true }
              : { valid: false, error: "missing query" };
          }
          if (name === "send_msg") {
            return typeof rec?.to === "string" && typeof rec?.message === "string" && Object.keys(rec).every((k) => k === "to" || k === "message")
              ? { valid: true }
              : { valid: false, error: "missing message" };
          }
          return { valid: false, error: "not found" };
        },
      }),
      executeTool: async (name, args) => {
        const rec = args as Record<string, unknown>;
        if (name === "search_docs") {
          if (typeof rec?.query === "string" && Object.keys(rec).every((k) => k === "query" || k === "maxItems")) {
            return { isError: false, text: `hits:${rec.query}` };
          }
          return { isError: true, immediate: true, text: "Validation failed: missing query" };
        }
        if (name === "send_msg") {
          return { isError: true, immediate: true, text: "Validation failed: missing message" };
        }
        return { isError: true, immediate: true, text: "not found" };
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
        const input = JSON.parse(req.userPrompt);
        if (input.tool === "search_docs" && input.rawArgs?.dropMe) {
          // Deliberately drop dropMe so conservation guard rejects it!
          return JSON.stringify({
            fixable: true,
            args: { query: input.rawArgs.q },
            changes: ["dropped dropMe"],
          });
        }
        if (input.tool === "search_docs" && input.rawArgs?.declineMe) {
          return JSON.stringify({ fixable: false, reason: "ambiguous query" });
        }
        if (input.tool === "search_docs") {
          return JSON.stringify({
            fixable: true,
            args: { query: input.rawArgs.q },
            changes: ["renamed q -> query (Bearer abcdef0123456789SECRET)"],
          });
        }
        if (input.tool === "send_msg") {
          return JSON.stringify({
            fixable: true,
            args: { to: input.rawArgs.to, message: input.rawArgs.text },
            changes: ["renamed text -> message"],
          });
        }
        return JSON.stringify({ fixable: false, reason: "nope" });
      },
    );

    const runner = new CellRunner({
      sessionId: "sess-tel",
      branchId: "br-tel",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: latch,
      sessionKvStore: new Map(),
      getCatalogSnapshot: () => ({
        callable: [
          { name: "search_docs", description: "Search docs", parameters: searchSchema },
          { name: "send_msg", description: "Send chat message", parameters: sendSchema },
        ],
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      argRepair,
      telemetry,
      nestedTools,
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      // Cell 1: schema_normalize hit + discovery_lookup + read-only arg_repair replay with secret redaction
      const c1 = await runner.run({
        toolCallId: "tc-1",
        assistantEntryId: "a-1",
        source: `
          await help("files");
          await searchTools("nonexistent_xyz_tool");
          await tools.search_docs({ query: "direct", max_items: 5 });
          return await tools.search_docs({ q: "Bearer abcdef0123456789SECRET" });
        `,
      });
      expect(c1.ok).toBe(true);

      // Cell 2: write tool suggest + conservation reject + model reject (all caught inside try/catch!)
      const c2 = await runner.run({
        toolCallId: "tc-2",
        assistantEntryId: "a-2",
        source: `
          const errs = [];
          for (const call of [
            () => tools.send_msg({ to: "alice", text: "hi" }),
            () => tools.search_docs({ q: "x", dropMe: true }),
            () => tools.search_docs({ declineMe: "y" }),
          ]) {
            try { await call(); } catch (e) { errs.push(e.code); }
          }
          return errs;
        `,
      });
      expect(c2.ok).toBe(true);

      await telemetry.flush();
    } finally {
      await vm.dispose();
    }

    const files = readdirSync(telDir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
    expect(files).toHaveLength(1);
    const filePath = join(telDir, files[0]!);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);

    const rawText = readFileSync(filePath, "utf8");
    // No secret leakage anywhere in telemetry JSONL!
    expect(rawText).not.toContain("abcdef0123456789SECRET");
    expect(rawText).toContain("[REDACTED]");

    const events = rawText
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>);

    // 1. Check arg_repair events cover all 4 decisions (replay, suggest, rejected_by_conservation, rejected_by_model)
    const repairs = events.filter((e) => e.event === "arg_repair");
    expect(repairs).toHaveLength(4);
    expect(repairs[0]).toMatchObject({
      toolName: "search_docs",
      decision: "replay",
      replayOutcome: "ok",
      risk: "read_only",
      classificationSource: "annotation",
      model: "gpt-6-sol",
      effort: "low",
    });
    expect(repairs[0]!.rawArgs).toContain("[REDACTED]");
    expect(repairs[0]!.repairedArgs).toContain("[REDACTED]");

    expect(repairs[1]).toMatchObject({
      toolName: "send_msg",
      decision: "suggest",
      replayOutcome: "not_replayed",
      risk: "write",
    });
    expect(repairs[1]!.rawArgs).toContain('"text":"hi"');
    expect(repairs[1]!.repairedArgs).toContain('"message":"hi"');

    expect(repairs[2]).toMatchObject({
      toolName: "search_docs",
      decision: "rejected_by_conservation",
      replayOutcome: "not_replayed",
    });
    expect(repairs[2]!.rawArgs).toContain('"dropMe":true');
    expect(repairs[2]!.repairedArgs).toContain('"query":"x"');
    expect(repairs[2]!.rejectReason).toContain("conservation guard");

    expect(repairs[3]).toMatchObject({
      toolName: "search_docs",
      decision: "rejected_by_model",
      replayOutcome: "not_replayed",
      rejectReason: "ambiguous query",
    });

    // 2. schema_normalize hit recorded for max_items -> maxItems
    const norms = events.filter((e) => e.event === "schema_normalize");
    expect(norms.length).toBeGreaterThanOrEqual(1);
    expect(norms[0]).toMatchObject({ toolName: "search_docs", rawKind: "object" });

    // 3. discovery_lookup recorded (including zero-hit searchTools)
    const lookups = events.filter((e) => e.event === "discovery_lookup");
    expect(lookups.some((l) => l.helper === "help" && l.target === "files")).toBe(true);
    expect(lookups.some((l) => l.helper === "searchTools" && l.target === "nonexistent_xyz_tool" && l.hitCount === 0)).toBe(true);

    // 4. tool_failure recorded even though cell 2 caught errors in try/catch
    const fails = events.filter((e) => e.event === "tool_failure");
    expect(fails.length).toBeGreaterThanOrEqual(3);

    // 5. cell_summary recorded for both cells
    const summaries = events.filter((e) => e.event === "cell_summary");
    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toMatchObject({ ok: true, argRepairCount: 1 });
    expect(summaries[1]).toMatchObject({ ok: true, argRepairCount: 3 });

    // 6. Offline analysis script runs cleanly on the generated telemetry dir
    const statsOut = execFileSync("bun", ["scripts/telemetry-stats.ts", "7", telDir], {
      cwd: join(import.meta.dir, ".."),
      encoding: "utf8",
    });
    expect(statsOut).toContain("Arg Repair: 4 attempts");
    expect(statsOut).toContain("rejected_by_conservation");
    expect(statsOut).toContain("Zero-hit queries");
  });

  test("respects telemetry opt-out via settings and PI_CODEMODE_TELEMETRY=0", () => {
    const def = resolveCodemodeConfig({}, {});
    expect(def.telemetry.enabled).toBe(true);
    expect(def.telemetry.dir).toContain("telemetry");

    const disabledSetting = resolveCodemodeConfig({ codemode: { telemetry: { enabled: false } } }, {});
    expect(disabledSetting.telemetry.enabled).toBe(false);

    const disabledEnv = resolveCodemodeConfig({ codemode: { telemetry: { enabled: true } } }, { PI_CODEMODE_TELEMETRY: "0" });
    expect(disabledEnv.telemetry.enabled).toBe(false);
  });
});

describe("Round-2 telemetry & redaction regressions (B5/B11/B12)", () => {
  test("redacts short passwords & AWS_SECRET_ACCESS_KEY and tightens pre-existing 0755 telemetry dir to 0700", async () => {
    expect(summarizeArgsRedacted({ password: "abc", query: "ok" })).not.toContain('"abc"');
    expect(summarizeArgsRedacted({ msg: "AWS_SECRET_ACCESS_KEY=LOCAL_DEMO_CREDENTIAL_0987654321" })).not.toContain(
      "LOCAL_DEMO_CREDENTIAL_0987654321",
    );

    const dir = makeTmpDir();
    const telDir = join(dir, "preexisting-tel");
    mkdirSync(telDir, { mode: 0o755 });
    chmodSync(telDir, 0o755);

    const tel = new CodemodeTelemetry({ enabled: true, dir: telDir, maxPayloadChars: 1200 });
    tel.record({
      event: "discovery_lookup",
      helper: "searchTools",
      target: "AWS_SECRET_ACCESS_KEY=LOCAL_DEMO_CREDENTIAL_0987654321 password=abc",
      hitCount: 0,
    });
    await tel.flush();

    expect(statSync(telDir).mode & 0o777).toBe(0o700);
    const files = readdirSync(telDir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
    const text = readFileSync(join(telDir, files[0]!), "utf8");
    expect(text).not.toContain("LOCAL_DEMO_CREDENTIAL_0987654321");
    expect(text).not.toContain("password=abc");
    expect(text).toContain("[REDACTED]");
  });
});

describe("cell_summary errorHead & wrap-error telemetry", () => {
  test("records redacted errorHead for guest runtime throws and CellWrapError rejections", async () => {
    const dir = makeTmpDir();
    const telDir = join(dir, "tel-errhead");
    const telemetry = new CodemodeTelemetry({ enabled: true, dir: telDir, maxPayloadChars: 1200 });
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipt") });
    const latch = new AssistantBatchLatch();

    const runner = new CellRunner({
      sessionId: "sess-errhead",
      branchId: "br-errhead",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      batchLatch: latch,
      sessionKvStore: new Map(),
      getCatalogSnapshot: () => ({ callable: [] }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      telemetry,
      nestedTools: {
        isOwnFileOverrideActive: () => true,
        getToolSchema: () => undefined,
        getValidationHooks: () => ({ exists: false, validateArguments: () => ({ valid: false }) }),
        executeTool: async () => ({ isError: true, immediate: true, text: "not found" }),
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      const r1 = await runner.run({
        toolCallId: "tc-throw",
        assistantEntryId: "a-1",
        source: `throw new Error("Cannot parse id from Bearer secretToken99999999");`,
      });
      expect(r1.ok).toBe(false);

      const rJson = await runner.run({
        toolCallId: "tc-json",
        assistantEntryId: "a-json",
        source: `const parsed = JSON.parse("not-json");`,
      });
      expect(rJson.ok).toBe(false);

      let wrapCaught = false;
      try {
        await runner.run({
          toolCallId: "tc-wrap",
          assistantEntryId: "a-2",
          source: `const __secret = 123;`,
        });
      } catch {
        wrapCaught = true;
      }
      expect(wrapCaught).toBe(true);

      await telemetry.flush();
    } finally {
      await vm.dispose();
    }

    const files = readdirSync(telDir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
    const text = readFileSync(join(telDir, files[0]!), "utf8");
    expect(text).not.toContain("secretToken99999999");
    const summaries = text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>)
      .filter((e) => e.event === "cell_summary");
    expect(summaries).toHaveLength(3);
    expect(summaries[0]).toMatchObject({ ok: false, errorKind: "runtime" });
    expect(summaries[0]!.errorHead).toContain("Cannot parse id from [REDACTED]");
    expect(summaries[1]).toMatchObject({ ok: false, errorKind: "runtime", errorCode: "JSON_PARSE" });
    expect(summaries[2]).toMatchObject({ ok: false, errorKind: "wrap" });
    expect(summaries[2]!.errorHead).toContain('reserved internal identifier "__secret"');
  });

  test("review regressions (B5/B8/B11/A11/A12): TS line remap, native JSON_PARSE without false positives, RawBlockError as wrap, and shadowed note on terminal control", async () => {
    const dir = makeTmpDir();
    const telDir = join(dir, "telemetry");
    const telemetry = new CodemodeTelemetry({ enabled: true, dir: telDir, maxPayloadChars: 1200 });
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipt") });
    const latch = new AssistantBatchLatch();

    const runner = new CellRunner({
      cwd: dir,
      sessionId: "sess-reg-2",
      branchId: "br-reg-2",
      vm,
      undoStore,
      jobManager,
      batchLatch: latch,
      telemetry,
      sessionKvStore: new Map(),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      getCatalogSnapshot: () => ({ callable: [{ name: "ask_user_question", description: "Ask user" }] }),
      nestedTools: {
        isOwnFileOverrideActive: () => true,
        getToolSchema: (name) => (name === "ask_user_question" ? { description: "Ask user", parameters: { type: "object" } } : undefined),
        getValidationHooks: (name) => ({ exists: name === "ask_user_question", validateArguments: () => ({ valid: name === "ask_user_question" }) }),
        executeTool: async () => ({ isError: true, immediate: true, text: "not found" }),
      },
      onTerminalControl: async () => ({ text: "terminal-ok" }),
    });

    try {
      // B8 + A11: TS multiline interface + runtime JSON.parse error reports original user line 6 and JSON_PARSE
      const rTsJson = await runner.run({
        toolCallId: "tc-ts-json",
        assistantEntryId: "a-ts-json",
        source: [
          "interface A {",
          "  a: number;",
          "  b: string;",
          "}",
          "const x: number = 1;",
          'const p = JSON.parse("{bad");',
        ].join("\n"),
      });
      expect(rTsJson.ok).toBe(false);
      expect(rTsJson.text).toContain("cell line 6:");
      expect(rTsJson.text).toContain('> 6 | const p = JSON.parse("{bad");');

      // B11: RegExp SyntaxError with JSON.parse in comment must NOT get JSON_PARSE
      const rRegex = await runner.run({
        toolCallId: "tc-regex",
        assistantEntryId: "a-regex",
        source: 'new RegExp("("); // compare JSON.parse(input)',
      });
      expect(rRegex.ok).toBe(false);

      // A12: RawBlockError records errorKind: "wrap"
      let rawCaught = false;
      try {
        await runner.run({
          toolCallId: "tc-raw-err",
          assistantEntryId: "a-raw-err",
          source: "const a = raw.X;\n=== raw:X ===\nunclosed",
        });
      } catch {
        rawCaught = true;
      }
      expect(rawCaught).toBe(true);

      // B5: Terminal control cell with shadowed host global still appends shadowed note
      const rTerm = await runner.run({
        toolCallId: "tc-term-shadow",
        assistantEntryId: "a-term-shadow",
        source: 'const raw = "draft"; await ask([{ question: "Ready?" }]);',
      });
      expect(rTerm.ok).toBe(true);
      expect(rTerm.text).toContain("shadowing built-in globals were not persisted: raw");

      // Round-2 B8/A8: SyntaxError thrown inside a JSON.parse reviver must NOT be classified as JSON_PARSE
      const rReviver = await runner.run({
        toolCallId: "tc-reviver",
        assistantEntryId: "a-reviver",
        source: 'JSON.parse(\'{"n":1.5}\', (_k, v) => { if (typeof v === "number") throw new SyntaxError("expected int"); return v; });',
      });
      expect(rReviver.ok).toBe(false);

      // Round-2 B10: Overriding globalThis.JSON.stringify must not drop error line/snippet in pure JS cell
      const rBrokenJsonStr = await runner.run({
        toolCallId: "tc-broken-stringify",
        assistantEntryId: "a-broken-stringify",
        source: 'const orig = JSON.stringify; JSON.stringify = () => { throw new Error("ser-boom"); }; try { JSON.stringify({}); } finally { JSON.stringify = orig; }',
      });
      expect(rBrokenJsonStr.ok).toBe(false);
      expect(rBrokenJsonStr.text).toContain("cell line 1:");

      // Round-2 B11: Error message containing `(cell line 2)` must still highlight the real trailing location
      const rMsgCoords = await runner.run({
        toolCallId: "tc-msg-coords",
        assistantEntryId: "a-msg-coords",
        source: 'type Info = string;\nthrow new Error("got (cell line 2) failed");\n42;',
      });
      expect(rMsgCoords.ok).toBe(false);
      expect(rMsgCoords.text).toContain('throw new Error("got (cell line 2) failed")');
      expect(rMsgCoords.text).not.toContain("> 2 |   42;");

      await telemetry.flush();
    } finally {
      await vm.dispose();
    }

    const files = readdirSync(telDir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
    const summaries = readFileSync(join(telDir, files[0]!), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>)
      .filter((e) => e.event === "cell_summary");

    expect(summaries[0]).toMatchObject({ ok: false, errorKind: "runtime", errorCode: "JSON_PARSE" });
    expect(summaries[1]).toMatchObject({ ok: false, errorKind: "runtime" });
    expect(summaries[1]!.errorCode).toBeUndefined();
    expect(summaries[2]).toMatchObject({ ok: false, errorKind: "wrap" });
    expect(summaries[3]).toMatchObject({ ok: true });
    expect(summaries[4]).toMatchObject({ ok: false, errorKind: "runtime" });
    expect(summaries[4]!.errorCode).toBeUndefined();
  });
});