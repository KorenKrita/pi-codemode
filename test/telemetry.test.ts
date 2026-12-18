import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { PageStore } from "../src/continuity/index.ts";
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
import { SessionController } from "../src/pi-adapters/session-controller.ts";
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

      // Cell 2: write tool suggest + conservation reject (per-cell arg_repair breaker caps at 2 and deduplicates same tool+error)
      const c2 = await runner.run({
        toolCallId: "tc-2",
        assistantEntryId: "a-2",
        source: `
          const errs = [];
          for (const call of [
            () => tools.send_msg({ to: "alice", text: "hi" }),
            () => tools.search_docs({ q: "x", dropMe: true }),
          ]) {
            try { await call(); } catch (e) { errs.push(e.code); }
          }
          return errs;
        `,
      });
      expect(c2.ok).toBe(true);

      // Cell 3: model reject in a fresh cell
      const c3 = await runner.run({
        toolCallId: "tc-3",
        assistantEntryId: "a-3",
        source: `
          let code = "";
          try { await tools.search_docs({ declineMe: "y" }); } catch (e) { code = e.code; }
          return code;
        `,
      });
      expect(c3.ok).toBe(true);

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

    // 5. cell_summary recorded for all three cells
    const summaries = events.filter((e) => e.event === "cell_summary");
    expect(summaries).toHaveLength(3);
    expect(summaries[0]).toMatchObject({ ok: true, argRepairCount: 1 });
    expect(summaries[1]).toMatchObject({ ok: true, argRepairCount: 2 });
    expect(summaries[2]).toMatchObject({ ok: true, argRepairCount: 1 });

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
      expect(rTsJson.text).toContain('const p = JSON.parse("{bad");');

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

  test("emits deduplicated Lint hints only when a cell fails, not on successful cells", async () => {
    const dir = makeTmpDir();
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipt") });
    const latch = new AssistantBatchLatch();

    const runner = new CellRunner({
      cwd: dir,
      sessionId: "sess-lint",
      branchId: "br-lint",
      vm,
      undoStore,
      jobManager,
      batchLatch: latch,
      sessionKvStore: new Map(),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      getCatalogSnapshot: () => ({ callable: [] }),
      nestedTools: {
        isOwnFileOverrideActive: () => true,
        getToolSchema: () => undefined,
        getValidationHooks: () => ({ exists: false, validateArguments: () => ({ valid: true }) }),
        executeTool: async () => ({ isError: false, text: "ok" }),
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });

    try {
      const okRes = await runner.run({
        toolCallId: "tc-lint-ok",
        assistantEntryId: "a-lint-ok",
        source: 'await write("sample.txt", `line1\\nline2`);\nawait write("sample.txt", `line3\\nline4`);\nreturn "done";',
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.text).not.toContain("Lint hints:");

      const failRes = await runner.run({
        toolCallId: "tc-lint-fail",
        assistantEntryId: "a-lint-fail",
        source: 'await edit("sample.txt", [[`missing1\\nfoo`, `bar`], [`missing2\\nbaz`, `qux`]]);',
      });
      expect(failRes.ok).toBe(false);
      expect(failRes.text).toContain("Lint hints:");
      expect(failRes.text).toContain("2 occurrences in this cell");
      const hintLines = failRes.text.split("\n").filter((l) => l.startsWith("- Template literal passed to edit()"));
      expect(hintLines).toHaveLength(1);
    } finally {
      await vm.dispose();
    }
  });

  test("attaches structured errorCode and toolName for jobs/tail unknown options and cross-branch job errors", async () => {
    const dir = makeTmpDir();
    const telDir = join(dir, "telemetry");
    const telemetry = new CodemodeTelemetry({ enabled: true, dir: telDir, maxPayloadChars: 1200 });
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipt") });
    const latch = new AssistantBatchLatch();

    const makeRunner = (branchId: string) =>
      new CellRunner({
        cwd: dir,
        sessionId: "sess-errcode",
        branchId,
        vm,
        undoStore,
        jobManager,
        batchLatch: latch,
        telemetry,
        sessionKvStore: new Map(),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        getCatalogSnapshot: () => ({ callable: [] }),
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: false, validateArguments: () => ({ valid: true }) }),
          executeTool: async () => ({ isError: false, text: "ok" }),
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

    try {
      const rJobsOpt = await makeRunner("br-a").run({
        toolCallId: "tc-jobs-opt",
        assistantEntryId: "a-jobs-opt",
        source: 'await jobs({ state: "running" });',
      });
      expect(rJobsOpt.ok).toBe(false);

      const rTailOpt = await makeRunner("br-a").run({
        toolCallId: "tc-tail-opt",
        assistantEntryId: "a-tail-opt",
        source: 'const h = job("deadbeef"); await h.tail({ limit: 10 });',
      });
      expect(rTailOpt.ok).toBe(false);

      const launched = await jobManager.launch({
        command: "printf 'hi\\n'",
        cwd: dir,
        branchId: "br-a",
        waitForMs: 3000,
      });
      const rWrongBranch = await makeRunner("br-b").run({
        toolCallId: "tc-wrong-branch",
        assistantEntryId: "a-wrong-branch",
        source: `await job(${JSON.stringify(launched.jobId)}).tail();`,
      });
      expect(rWrongBranch.ok).toBe(false);

      await telemetry.flush();
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
    }

    const files = readdirSync(telDir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
    const summaries = readFileSync(join(telDir, files[0]!), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>)
      .filter((e) => e.event === "cell_summary");
    expect(summaries[0]).toMatchObject({ ok: false, errorCode: "INVALID_OPTION", failedToolName: "jobs" });
    expect(summaries[1]).toMatchObject({ ok: false, errorCode: "INVALID_OPTION", failedToolName: "bash" });
    expect(summaries[2]).toMatchObject({ ok: false, errorCode: "JOB_WRONG_BRANCH", failedToolName: "job" });
  });
});

describe("Unified session anchors, truncation telemetry, lifecycle gaps & ephemeral_vm_view", () => {
  test("autoGuard suppresses default telemetry in test runners and for non-persisted sessions, while explicit opt-in records", async () => {
    const dir = makeTmpDir();
    const defaultCfg = resolveCodemodeConfig({ codemode: { baseDir: dir } }, {});
    expect(defaultCfg.telemetry.enabled).toBe(true);
    expect(defaultCfg.telemetry.autoGuard).toBe(true);

    // Under bun test (NODE_ENV/BUN_ENV or autoGuard), default config must not write to disk.
    const guarded = new CodemodeTelemetry(defaultCfg.telemetry);
    expect(guarded.shouldRecord(true)).toBe(false);
    expect(guarded.shouldRecord(false)).toBe(false);
    guarded.record({ event: "runtime_lifecycle", kind: "vm_recycle" }, { sessionId: "s-guard", isPersisted: true });
    await guarded.flush();
    expect(readdirSync(dir)).not.toContain("telemetry");

    // Non-persisted session guard works even outside test env logic
    const prevBunEnv = process.env.BUN_ENV;
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      delete process.env.BUN_ENV;
      delete process.env.NODE_ENV;
      expect(guarded.shouldRecord(false)).toBe(false);
      expect(guarded.shouldRecord(true)).toBe(true);
    } finally {
      if (prevBunEnv !== undefined) process.env.BUN_ENV = prevBunEnv;
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
    }

    // Explicit opt-in via env or custom dir disables autoGuard
    const explicitEnv = resolveCodemodeConfig({ codemode: { baseDir: dir } }, { PI_CODEMODE_TELEMETRY: "1" });
    expect(explicitEnv.telemetry.autoGuard).toBeUndefined();
    const explicitDir = resolveCodemodeConfig({ codemode: { telemetry: { dir: join(dir, "explicit-tel") } } }, {});
    expect(explicitDir.telemetry.autoGuard).toBeUndefined();
    const explicitTel = new CodemodeTelemetry(explicitDir.telemetry);
    expect(explicitTel.shouldRecord(false)).toBe(true);
    explicitTel.record({ event: "runtime_lifecycle", kind: "vm_recycle" }, { sessionId: "s-exp", isPersisted: false });
    await explicitTel.flush();
    const files = readdirSync(join(dir, "explicit-tel")).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
    expect(files.length).toBe(1);
  });

  test("cell_summary records truncationMode (compacted, structured, fallback), truncationDetail, rawOutputChars, and autoPaged", async () => {
    const dir = makeTmpDir();
    const telDir = join(dir, "telemetry");
    const telemetry = new CodemodeTelemetry({ enabled: true, dir: telDir, maxPayloadChars: 1200 });
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipt") });
    const pageStore = new PageStore(join(dir, "pages"));
    const latch = new AssistantBatchLatch();

    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => true,
      getToolSchema: () => undefined,
      getValidationHooks: () => ({ exists: false, validateArguments: () => ({ valid: true }) }),
      async executeTool() {
        return { text: "ok", isError: false };
      },
    };

    const runner = new CellRunner({
      sessionId: "sess-trunc",
      branchId: "leaf-trunc",
      cwd: dir,
      vm,
      undoStore,
      jobManager,
      pageStore,
      batchLatch: latch,
      sessionKvStore: new Map() as any,
      getCatalogSnapshot: () => ({ callable: [], toolAdapters: [] }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      telemetry,
      getTelemetryContext: () => ({
        sessionId: "sess-trunc",
        sessionFile: "/tmp/sessions/sess-trunc.jsonl",
        entriesCount: 10,
        branchId: "leaf-trunc",
        leafId: "leaf-trunc",
        leafLine: 11,
        inT3: true,
        provider: "google",
        modelId: "gemini-4-neon",
      }),
      nestedTools,
      onTerminalControl: async () => ({ text: "ok", isError: false }),
    });

    try {
      // 1. Normal small output -> no truncationMode / rawOutputChars
      const rSmall = await runner.run({
        toolCallId: "tc-small",
        assistantEntryId: "a1",
        source: 'return { ok: true };',
      });
      expect(rSmall.ok).toBe(true);

      // 2. Phase 0 lossless compaction: pretty-printed JSON > 512 chars (max_output_tokens: 128), compacted <= 512 chars
      const rCompacted = await runner.run({
        toolCallId: "tc-compact",
        assistantEntryId: "a2",
        source:
          '// @options: {"max_output_tokens": 128}\n' +
          'const items = Array.from({ length: 18 }, (_, i) => ({ k: i, v: "x" }));\n' +
          'return items;',
      });
      expect(rCompacted.ok).toBe(true);

      // 3. Phase 1..4 structured JSON shortening + @pN auto-paging
      const rStructured = await runner.run({
        toolCallId: "tc-structured",
        assistantEntryId: "a3",
        source:
          '// @options: {"max_output_tokens": 200}\n' +
          'return { alpha: "A".repeat(2000), beta: "B".repeat(2000) };',
      });
      expect(rStructured.ok).toBe(true);
      expect(rStructured.pageId).toBeTruthy();

      // 4. Phase 5 plain-text fallback + @pN auto-paging
      const rFallback = await runner.run({
        toolCallId: "tc-fallback",
        assistantEntryId: "a4",
        source:
          '// @options: {"max_output_tokens": 128}\n' +
          'return "plain line\\n".repeat(200);',
      });
      expect(rFallback.ok).toBe(true);
      expect(rFallback.pageId).toBeTruthy();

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

    expect(summaries.length).toBe(4);
    for (const s of summaries) {
      expect(s.procId).toMatch(/^\d+-[0-9a-f]{8}$/);
      expect(s.sessionFile).toBe("/tmp/sessions/sess-trunc.jsonl");
      expect(s.entriesCount).toBe(10);
      expect(s.leafId).toBe("leaf-trunc");
      expect(s.leafLine).toBe(11);
      expect(s.inT3).toBe(true);
      expect(s.provider).toBe("google");
      expect(s.modelId).toBe("gemini-4-neon");
    }

    // Small: no optional truncation fields
    expect(summaries[0]!.truncated).toBe(false);
    expect(summaries[0]!.truncationMode).toBeUndefined();
    expect(summaries[0]!.rawOutputChars).toBeUndefined();
    expect(summaries[0]!.autoPaged).toBeUndefined();

    // Compacted: truncated=false, truncationMode="compacted", rawOutputChars > outputChars
    expect(summaries[1]!.truncated).toBe(false);
    expect(summaries[1]!.truncationMode).toBe("compacted");
    expect(summaries[1]!.rawOutputChars).toBeGreaterThan(summaries[1]!.outputChars);
    expect(summaries[1]!.autoPaged).toBeUndefined();

    // Structured: truncated=true, truncationMode="structured", phase recorded, autoPaged=true
    expect(summaries[2]!.truncated).toBe(true);
    expect(summaries[2]!.truncationMode).toBe("structured");
    expect(["strings", "array_items", "object_keys", "depth"]).toContain(summaries[2]!.truncationDetail);
    expect(summaries[2]!.rawOutputChars).toBeGreaterThan(summaries[2]!.outputChars);
    expect(summaries[2]!.autoPaged).toBe(true);

    // Fallback: truncated=true, truncationMode="fallback", detail="plain_text", autoPaged=true
    expect(summaries[3]!.truncated).toBe(true);
    expect(summaries[3]!.truncationMode).toBe("fallback");
    expect(summaries[3]!.truncationDetail).toBe("plain_text");
    expect(summaries[3]!.rawOutputChars).toBeGreaterThan(summaries[3]!.outputChars);
    expect(summaries[3]!.autoPaged).toBe(true);
  });

  test("SessionController records unified anchors, vm_branch_switch, checkpoint_gap, vm_compact_failed, and ephemeral_vm_view", async () => {
    const dir = makeTmpDir();
    const telDir = join(dir, "telemetry");
    const sessionFile = join(dir, "sess-ctrl.jsonl");

    const allEntries: any[] = [
      { id: "e1", parentId: null, type: "message", message: { role: "user", content: "hi" } },
      {
        id: "e2",
        parentId: "e1",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "codemode" }] },
      },
    ];
    let branch: any[] = [...allEntries];
    const pi = {
      registerTool() {},
      on() {},
      appendEntry(customType: string, data: unknown) {
        const entry = { id: `c${allEntries.length + 1}`, parentId: branch.at(-1)?.id ?? null, type: "custom", customType, data };
        allEntries.push(entry);
        branch.push(entry);
      },
      sendMessage() {},
      getAllTools: () => [],
      getActiveTools: () => ["codemode"],
    } as any;

    const sessionManager = {
      getSessionId: () => "sess-ctrl-anchor",
      getSessionFile: () => sessionFile,
      isPersisted: () => true,
      getLeafId: () => branch.at(-1)?.id ?? null,
      getBranch: (leafId?: string) => {
        if (!leafId) return branch;
        const idx = allEntries.findIndex((e) => e.id === leafId);
        return idx >= 0 ? allEntries.slice(0, idx + 1) : [];
      },
      getEntries: () => allEntries,
    };

    const makeCtx = () =>
      ({
        cwd: dir,
        sessionManager,
        model: { provider: "openai", id: "gpt-6" },
        tools: [],
        async executeTool() {
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "ok" }] } };
        },
        ui: { notify() {}, async confirm() { return true; } },
      }) as any;

    const unavailableKeyStore = {
      available: false,
      backendName: "unavailable-test",
      async getOrCreateKey(): Promise<Buffer> {
        const { KeyStoreUnavailableError } = await import("../src/crypto/index.ts");
        throw new KeyStoreUnavailableError("keychain locked", process.platform);
      },
      async readKey(): Promise<Buffer> {
        const { KeyStoreUnavailableError } = await import("../src/crypto/index.ts");
        throw new KeyStoreUnavailableError("keychain locked", process.platform);
      },
      async deleteKey() {},
    };

    const cfg = resolveCodemodeConfig(
      {
        codemode: {
          baseDir: join(dir, "cm"),
          snapshots: "on",
          telemetry: { enabled: true, dir: telDir },
        },
      },
      { T3_MCP_URL: "http://127.0.0.1:9999" },
    );

    const controller = new SessionController(pi, cfg, { keyStore: unavailableKeyStore });
    try {
      const ctx = makeCtx();
      // 1. Cold start + checkpoint_gap (unavailable keystore) + cell_summary
      const r1 = await controller.executeCodemodeCall("tc-1", "const x = 42; return x;", undefined, ctx, "init cell");
      expect(r1.ok).toBe(true);

      // 2. Ephemeral <codemode_vm> injection (persistent checkpoint degradation from unavailable keystore)
      const projected = controller.projectEphemeralContext([{ role: "user", content: "next turn" }], ctx);
      expect(projected).toBeDefined();
      expect((projected!.messages[0] as any).content).toContain("<codemode_vm>");

      // 3. Branch switch with preserveVm: true -> vm_branch_switch ("preserve")
      const bsPreserve = {
        id: "e3",
        parentId: "e1",
        type: "branch_summary",
        fromId: "e2",
        summary: "grafted",
        details: { preserveVm: true },
      };
      allEntries.push(bsPreserve);
      branch = [allEntries[0], bsPreserve];
      const r2 = await controller.executeCodemodeCall("tc-2", "return x;", undefined, ctx, "preserved branch");
      expect(r2.ok).toBe(true);
      expect(r2.text).toContain("42");

      // 4. Branch switch WITHOUT preserveVm -> vm_branch_switch ("disposed") + second vm_cold_start
      const bsDispose = {
        id: "e4",
        parentId: "e1",
        type: "branch_summary",
        fromId: "e3",
        summary: "fresh branch",
        details: { preserveVm: false },
      };
      allEntries.push(bsDispose);
      branch = [allEntries[0], bsDispose];
      const r3 = await controller.executeCodemodeCall("tc-3", "return 7;", undefined, ctx, "disposed branch");
      expect(r3.ok).toBe(true);

      await controller.shutdown();
    } finally {
      await controller.shutdown().catch(() => {});
    }

    const files = readdirSync(telDir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
    expect(files.length).toBe(1);
    const events = readFileSync(join(telDir, files[0]!), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>);

    const coldStarts = events.filter((e) => e.event === "runtime_lifecycle" && e.kind === "vm_cold_start");
    expect(coldStarts.length).toBeGreaterThanOrEqual(2);
    expect(coldStarts[0]).toMatchObject({
      sessionId: "sess-ctrl-anchor",
      sessionFile,
      entriesCount: 2,
      leafId: "e2",
      leafLine: 3,
      toolCallId: "tc-1",
      inT3: true,
      provider: "openai",
      modelId: "gpt-6",
    });
    expect(coldStarts[0]!.reason).toBeTruthy();

    const gaps = events.filter((e) => e.event === "runtime_lifecycle" && e.kind === "checkpoint_gap");
    expect(gaps.length).toBeGreaterThanOrEqual(1);
    expect(gaps[0]).toMatchObject({
      toolCallId: "tc-1",
      reason: "key_store_unavailable",
      detail: "stage=prepare fallback=none",
    });

    const switches = events.filter((e) => e.event === "runtime_lifecycle" && e.kind === "vm_branch_switch");
    expect(switches.map((s) => s.detail)).toEqual(["preserve", "disposed"]);
    expect(switches[0]).toMatchObject({ toolCallId: "tc-2", leafId: "e3", leafLine: 4 });
    expect(switches[1]).toMatchObject({ toolCallId: "tc-3", leafId: "e4", leafLine: 5 });

    const vmViews = events.filter((e) => e.event === "ephemeral_vm_view");
    expect(vmViews.length).toBe(1);
    expect(vmViews[0]).toMatchObject({
      hasOneShot: false,
      degradationKind: "checkpoint",
      sessionFile,
      leafId: "e2",
      leafLine: 3,
      modelId: "gpt-6",
    });
    expect(vmViews[0]!.viewText).toContain("<codemode_vm>");

    // Verify scripts/telemetry-stats.ts renders new sections cleanly
    const statsOut = execFileSync("bun", ["scripts/telemetry-stats.ts", "7", telDir], {
      cwd: join(import.meta.dir, ".."),
      encoding: "utf8",
    });
    expect(statsOut).toContain("Ephemeral <codemode_vm> injections: 1");
    expect(statsOut).toContain("vm_branch_switch");
    expect(statsOut).toContain("checkpoint_gap");
  });

  test("SessionController records vm_compact_failed when compaction rejects unserializable blocker", async () => {
    const dir = makeTmpDir();
    const telDir = join(dir, "telemetry");
    const memKey = randomBytes(32);
    const keyStore = {
      available: true,
      backendName: "memory-test",
      async getOrCreateKey() { return memKey; },
      async readKey() { return memKey; },
      async deleteKey() {},
    };
    const entries: any[] = [
      { id: "e1", parentId: null, type: "message", message: { role: "user", content: "hi" } },
    ];
    const pi = {
      registerTool() {},
      on() {},
      appendEntry() {},
      sendMessage() {},
      getAllTools: () => [],
      getActiveTools: () => ["codemode"],
    } as any;
    const sessionManager = {
      getSessionId: () => "sess-compact-fail",
      getSessionFile: () => join(dir, "sess-compact-fail.jsonl"),
      isPersisted: () => true,
      getLeafId: () => "e1",
      getBranch: () => entries,
      getEntries: () => entries,
    };
    const ctx = {
      cwd: dir,
      sessionManager,
      model: { provider: "google", id: "gemini-4-neon" },
      tools: [],
      async executeTool() {
        return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "ok" }] } };
      },
      ui: { notify() {}, async confirm() { return true; } },
    } as any;
    const cfg = resolveCodemodeConfig(
      { codemode: { baseDir: join(dir, "cm"), snapshots: "off", telemetry: { enabled: true, dir: telDir } } },
      {},
    );
    const controller = new SessionController(pi, cfg, { keyStore });
    try {
      // Allocate >16 MiB linear memory, keep a non-serializable closure blocker, then forget() the big buffer
      // so shouldCompact triggers and compactVm fails with blockers=["blockerFn"].
      const r1 = await controller.executeCodemodeCall(
        "tc-alloc",
        'let closureCounter = 0; const blockerFn = () => ++closureCounter; let big = "x".repeat(20 * 1024 * 1024); return big.length;',
        undefined,
        ctx,
      );
      expect(r1.ok).toBe(true);
      const r2 = await controller.executeCodemodeCall(
        "tc-forget",
        'forget("big"); return typeof blockerFn;',
        undefined,
        ctx,
      );
      expect(r2.ok).toBe(true);
      await controller.shutdown();
    } finally {
      await controller.shutdown().catch(() => {});
    }

    const files = readdirSync(telDir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
    const events = readFileSync(join(telDir, files[0]!), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>);
    const compactFail = events.find((e) => e.event === "runtime_lifecycle" && e.kind === "vm_compact_failed");
    expect(compactFail).toBeDefined();
    expect(compactFail!.toolCallId).toBe("tc-forget");
    expect(compactFail!.reason).toBeTruthy();
    expect(String(compactFail!.detail)).toContain("blockerFn");
    const compaction = events.find((e) => e.event === "tool_timing" && e.boundary === "controller" && e.toolCallId === "tc-forget");
    expect(compaction?.compactionMs).toBeGreaterThan(0);
    expect(compaction?.checkpointPrepareOutcome).toBe("off");
    expect(compaction).not.toHaveProperty("checkpointPrepareMs");
    expect(compaction).not.toHaveProperty("storePruneMs");
  });

  test("A7: telemetry-stats separates caught probing read:ENOENT from uncaught read:ENOENT in the same cell via failureCallId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-codemode-tel-a7-"));
    const telDir = join(dir, "telemetry");
    const pi = {
      on() {},
      registerTool() {},
      appendEntry() {},
      sendMessage() {},
      getAllTools: () => [],
      getActiveTools: () => ["codemode"],
    } as any;
    const entries = [{ id: "e1", parentId: null, type: "message", message: { role: "user", content: "hi" } }];
    const sessionManager = {
      getSessionId: () => "sess-a7",
      getSessionFile: () => join(dir, "sess-a7.jsonl"),
      isPersisted: () => true,
      getLeafId: () => "e1",
      getBranch: () => entries,
      getEntries: () => entries,
    };
    const ctx = {
      cwd: dir,
      sessionManager,
      model: { provider: "google", id: "gemini-4-neon" },
      tools: [],
      async executeTool(name: string, args: any) {
        if (name === "read") {
          const target = join(dir, String(args?.path ?? ""));
          try {
            const text = readFileSync(target, "utf8");
            return { isError: false, durationMs: 1, result: { content: [{ type: "text", text }], details: { structuredContent: { content: text } } } };
          } catch (err: any) {
            return { isError: true, durationMs: 1, result: { content: [{ type: "text", text: String(err?.message ?? err) }] } };
          }
        }
        return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "ok" }] } };
      },
      ui: { notify() {}, async confirm() { return true; } },
    } as any;
    const cfg = resolveCodemodeConfig(
      { codemode: { baseDir: join(dir, "cm"), snapshots: "off", telemetry: { enabled: true, dir: telDir } } },
      {},
    );
    const keyStore = {
      available: true,
      backendName: "memory",
      async getOrCreateKey() { return Buffer.alloc(32, 7); },
      async readKey() { return Buffer.alloc(32, 7); },
      async deleteKey() {},
    };
    const controller = new SessionController(pi, cfg, { keyStore });
    try {
      const res = await controller.executeCodemodeCall(
        "tc-a7-mixed",
        `try { await read("optional-missing.json"); } catch {}
         await read("required-missing.json");`,
        undefined,
        ctx,
      );
      expect(res.ok).toBe(false);
      await controller.shutdown();
    } finally {
      await controller.shutdown().catch(() => {});
    }

    const statsOut = execFileSync("bun", ["scripts/telemetry-stats.ts", "7", telDir], {
      cwd: join(import.meta.dir, ".."),
      encoding: "utf8",
    });
    expect(statsOut).toContain("Nested tool_failure events: 2 total | 1 uncaught | 1 caught (incl. 1 probing read:ENOENT)");
  });
});

test("telemetry-stats separates post-barrier and preflight failures from legacy dispatches", async () => {
  const dir = makeTmpDir();
  const telemetry = new CodemodeTelemetry({ enabled: true, dir, maxPayloadChars: 1_200 });
  const cell = {
    event: "cell_summary", ok: true, elapsedMs: 20, nestedCallCount: 0, outputChars: 40,
    truncated: false, lintWarningCount: 0, discardedBindingsCount: 0, argRepairCount: 0, jobPending: false,
  } as const;
  const editFailure = {
    event: "tool_failure", phase: "preflight", toolName: "edit", op: "edit", immediate: false,
    status: "error", errorCode: "EDIT_NO_MATCH", errorHead: "Edit preflight failed", elapsedMs: 1,
  } as const;
  const a = { sessionId: "session-a", toolCallId: "reused-call" };
  const b = { sessionId: "session-b", toolCallId: "reused-call" };
  telemetry.record({ ...editFailure, failureCallId: "reused-failure" }, a);
  telemetry.record({ ...editFailure, failureCallId: "caught-before-crossing" }, a);
  telemetry.record({
    ...cell, postBarrierOk: false, postBarrierErrorKind: "runtime", postBarrierErrorCode: "EDIT_NO_MATCH",
    postBarrierFailedToolName: "edit", postBarrierFailedCallId: "reused-failure", postBarrierOutputChars: 80,
  }, a);
  telemetry.record({ ...editFailure, failureCallId: "reused-failure" }, b);
  telemetry.record({ ...cell, postBarrierOk: true, postBarrierOutputChars: 20 }, b);
  telemetry.record({ ...editFailure, failureCallId: "no-summary" }, { ...b, toolCallId: "orphan" });

  // The original logs lacked failure IDs, and some lacked session IDs.
  telemetry.record({ ...editFailure, phase: undefined }, { toolCallId: "legacy" });
  telemetry.record({ ...cell, ok: false, errorCode: "EDIT_NO_MATCH", failedToolName: "edit" }, {
    sessionId: "session-b", toolCallId: "legacy",
  });
  // A known session must never match evidence from a different known session.
  telemetry.record({ ...editFailure, failureCallId: "other-session" }, { ...a, toolCallId: "same" });
  telemetry.record({ ...cell, ok: false, failedCallId: "other-session" }, { ...b, toolCallId: "same" });
  await telemetry.flush();

  const stats = execFileSync("bun", ["scripts/telemetry-stats.ts", "7", dir], {
    cwd: join(import.meta.dir, ".."), encoding: "utf8",
  });
  expect(stats).toContain("Cells: 4 total | 2 ok");
  expect(stats).toContain("Post-barrier: 2 measured | 1 ok | 1 failed");
  expect(stats).toContain("Post-barrier output (n=2): p50=80 chars | p95=80 chars");
  expect(stats).toContain("runtime:EDIT_NO_MATCH@edit");
  expect(stats).toContain("Nested tool_failure events: 1 total | 1 uncaught | 0 caught");
  expect(stats).toContain("Preflight tool_failure events: 5 total | 1 escaped | 2 caught | 2 unlinked");
  expect(stats).not.toContain("Tool and checkpoint timing");
});
test("controller and Pi receipt timings keep checkpoint commit off the tool path", async () => {
  const dir = makeTmpDir();
  const telDir = join(dir, "telemetry");
  const pi = { on() {}, registerTool() {}, appendEntry() {}, sendMessage() {}, getAllTools: () => [] } as any;
  const entries: any[] = [{ id: "user", parentId: null, type: "message", message: { role: "user", content: "hi" } }];
  const sessionManager = {
    getSessionId: () => "timing-session", getSessionFile: () => join(dir, "session.jsonl"), isPersisted: () => true,
    getLeafId: () => entries.at(-1)?.id ?? null, getBranch: () => entries, getEntries: () => entries,
  };
  const ctx = { cwd: dir, sessionManager, tools: [], ui: { notify() {} } } as any;
  const key = Buffer.alloc(32, 7);
  const keyStore = {
    available: true, backendName: "memory-test",
    async getOrCreateKey() { return key; }, async readKey() { return key; }, async deleteKey() {},
  };
  const controller = new SessionController(pi, resolveCodemodeConfig({
    codemode: { snapshots: "on", baseDir: join(dir, "cm"), telemetry: { enabled: true, dir: telDir } },
  }, {}), { keyStore });
  const readEvents = async () => {
    await controller.telemetry.flush();
    return readdirSync(telDir).flatMap((f) => readFileSync(join(telDir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
  };
  try {
    expect((await controller.executeCodemodeCall("timed", "const answer = 42; return answer;", undefined, ctx)).ok).toBe(true);
    controller.handleTopLevelTerminalEnd("codemode", "timed", 250, ctx);
    controller.handleTopLevelTerminalEnd("codemode", "blocked", undefined, ctx);
    const before = (await readEvents()).filter((e) => e.event === "tool_timing");
    expect(before.map((e) => e.boundary)).toEqual(["controller", "pi_receipt"]);
    expect(before[0].vmRunMs).toBeLessThanOrEqual(before[0].runnerWallMs);
    expect(before[0].runnerWallMs + before[0].afterRunnerMs).toBeLessThanOrEqual(before[0].controllerWallMs);
    expect(before[0].snapshotSerializeMs).toBeLessThanOrEqual(before[0].snapshotRpcMs);
    expect(before[0].checkpointPrepareMs).toBeLessThanOrEqual(before[0].afterRunnerMs);
    expect({ ...before[0] }).toMatchObject({
      toolCallId: "timed", outcome: "ok", checkpointPrepareOutcome: "staged",
      controllerWallMs: expect.any(Number), runnerWallMs: expect.any(Number), vmRunMs: expect.any(Number),
      afterRunnerMs: expect.any(Number), checkpointPrepareMs: expect.any(Number), snapshotRpcMs: expect.any(Number),
      snapshotSerializeMs: expect.any(Number), portableExportMs: expect.any(Number), snapshotGzipMs: expect.any(Number),
      storeLockWaitMs: expect.any(Number), storeGzipMs: expect.any(Number), storeEncryptWriteMs: expect.any(Number), storePruneMs: expect.any(Number),
    });
    expect(before[0]).not.toHaveProperty("staleCheckMs");
    expect(before[0]).not.toHaveProperty("compactionMs");
    expect(before[1]).toMatchObject({ toolCallId: "timed", piExecuteMs: 250 });

    entries.push({ id: "result", parentId: "user", type: "message", message: { role: "toolResult", toolCallId: "timed", toolName: "codemode" } });
    await controller.handleTurnEnd(["result"], ctx);
    await controller.handleTurnEnd(["result"], ctx); // a no-op is not another measurement
    expect((await controller.executeCodemodeCall("gap", 'throw new Error("synthetic failure");', undefined, ctx)).ok).toBe(false);
    await expect(controller.executeCodemodeCall("wrap", "const bad = ;", undefined, ctx)).rejects.toThrow();

    const events = (await readEvents()).filter((e) => e.event === "tool_timing");
    expect(events.filter((e) => e.boundary === "turn_end")).toEqual([expect.objectContaining({
      toolCallId: "timed", outcome: "committed", checkpointCommitMs: expect.any(Number),
      storeLockWaitMs: expect.any(Number), storeGzipMs: expect.any(Number), storeEncryptWriteMs: expect.any(Number), storePruneMs: expect.any(Number),
    })]);
    const gap = events.find((e) => e.toolCallId === "gap");
    expect(gap).toMatchObject({ outcome: "error", checkpointPrepareOutcome: "gap", vmRunMs: expect.any(Number) });
    expect(gap).not.toHaveProperty("checkpointPrepareMs");
    expect(gap).not.toHaveProperty("snapshotSerializeMs");
    const wrap = events.find((e) => e.toolCallId === "wrap");
    expect(wrap).toMatchObject({ outcome: "threw", runnerWallMs: expect.any(Number) });
    expect(wrap).not.toHaveProperty("vmRunMs");
    const stats = execFileSync("bun", ["scripts/telemetry-stats.ts", "7", telDir], {
      cwd: join(import.meta.dir, ".."), encoding: "utf8",
    });
    expect(stats).toContain("Controller wall (n=3): p50=");
    expect(stats).toContain("VM run IPC (n=2): p50=");
    expect(stats).toContain("Checkpoint prepare (n=1): p50=");
    expect(stats).toContain("Pi execute (n=1): p50=250ms | p95=250ms");
    expect(stats).toContain("Pi execute minus cell_summary.elapsedMs (n=1): p50=");
    expect(stats).toContain("turn_end commits: 1 attempted");
  } finally {
    await controller.shutdown();
  }
});

test("VM run timing is opt-in for dispatched cells", async () => {
  const vm = new VmClient();
  try {
    const unmeasured = await vm.runCell({ source: "return 3;", measureVmRun: false });
    expect(unmeasured.value).toBe(3);
    expect(unmeasured).not.toHaveProperty("vmRunMs");
    const measured = await vm.runCell({ source: "return 4;", measureVmRun: true });
    expect(measured.value).toBe(4);
    expect(measured.vmRunMs).toBeGreaterThan(0);
  } finally {
    await vm.dispose();
  }
});

test("telemetry-stats receipt differences require a unique pair with complete IDs", () => {
  const dir = makeTmpDir();
  const ts = new Date().toISOString();
  const beforeWindow = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const summary = { ts, event: "cell_summary", ok: true, elapsedMs: 10, sessionId: "s", procId: "p" };
  const receipt = { ts, event: "tool_timing", boundary: "pi_receipt", piExecuteMs: 35, sessionId: "s", procId: "p" };
  const windowSummary = { ...summary, toolCallId: "window" };
  const events = [
    windowSummary, { ...windowSummary, ts: beforeWindow },
    { ...receipt, toolCallId: "window", piExecuteMs: 500 }, { ...receipt, toolCallId: "window" },
    { ...summary, toolCallId: "duplicate" }, { ...summary, toolCallId: "duplicate" }, { ...receipt, toolCallId: "duplicate" },
    { ...summary, toolCallId: "missing", procId: undefined }, { ...receipt, toolCallId: "missing", procId: undefined },
    { ...summary, toolCallId: "unique" }, { ...receipt, toolCallId: "unique" },
    { ...summary, toolCallId: "unique", sessionId: "other-session" },
    { ...receipt, toolCallId: "unique", procId: "other-process" },
  ];
  writeFileSync(join(dir, `events-${ts.slice(0, 7)}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n"));
  const stats = execFileSync("bun", ["scripts/telemetry-stats.ts", "7", dir], {
    cwd: join(import.meta.dir, ".."), encoding: "utf8",
  });
  expect(stats).toContain("Pi execute (n=6): p50=35ms | p95=500ms");
  expect(stats).toContain("Pi execute minus cell_summary.elapsedMs (n=1): p50=25ms | p95=25ms");
});