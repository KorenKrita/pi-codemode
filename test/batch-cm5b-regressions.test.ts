import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArgRepairEngine,
  AssistantBatchLatch,
  CellRunner,
  CodemodeTelemetry,
  checkBidirectionalValueConservation,
  redactArgRepairPair,
  sanitizeTelemetryJson,
} from "../src/execution/index.ts";
import { PageStore } from "../src/continuity/page-store.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

function readTelEvents(dir: string): Array<Record<string, unknown>> {
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  const out: Array<Record<string, unknown>> = [];
  for (const f of files) {
    const raw = readFileSync(join(dir, f), "utf8").trim();
    if (!raw) continue;
    for (const line of raw.split("\n")) out.push(JSON.parse(line));
  }
  return out;
}

describe("Batch CM-5B regressions", () => {

  test("CM-048: nested 2D arrays and object arrays reject cross-row regrouping", () => {
    const schema2d = { type: "object", properties: { query: { type: "string" }, filters: { type: "array", items: { type: "array", items: { type: "string" } } } } };
    expect(
      checkBidirectionalValueConservation(
        { q: "hi", filters: [["acme", "red"], ["brio", "blue"]] },
        { query: "hi", filters: [["brio", "blue"], ["acme", "red"]] },
        schema2d,
      ).ok,
    ).toBe(true);
    expect(
      checkBidirectionalValueConservation(
        { q: "hi", filters: [["acme", "red"], ["brio", "blue"]] },
        { query: "hi", filters: [["acme", "blue"], ["brio", "red"]] },
        schema2d,
      ).ok,
    ).toBe(false);

    const schemaObjArr = {
      type: "object",
      properties: {
        query: { type: "string" },
        filters: { type: "array", items: { type: "object", properties: { brand: { type: "string" }, color: { type: "string" } } } },
      },
    };
    expect(
      checkBidirectionalValueConservation(
        { q: "hi", filters: [{ brand: "acme", color: "red" }, { brand: "brio", color: "blue" }] },
        { query: "hi", filters: [{ brand: "acme", color: "blue" }, { brand: "brio", color: "red" }] },
        schemaObjArr,
      ).ok,
    ).toBe(false);
  });


  test("CM-011 & CM-013: co-redacts password aliases and JSON-escaped credentials, preserves Arg repair notices under tight budget, enforces maxPayloadChars", async () => {
    // Co-redaction of pwd -> password and arbitrary alias -> password (both directions, incl. R2-A29 password -> passcode)
    const pair = redactArgRepairPair({ query: "alpha", secretAlias: "z9!" }, { query: "alpha", password: "z9!" }, 400);
    expect(pair.rawSummary).not.toContain("z9!");
    expect(pair.repairedSummary).not.toContain("z9!");
    const revPair = redactArgRepairPair({ query: "alpha", password: "Demo-Code-77" }, { query: "alpha", passcode: "Demo-Code-77" }, 400);
    expect(revPair.rawSummary).not.toContain("Demo-Code-77");
    expect(revPair.repairedSummary).not.toContain("Demo-Code-77");
    expect(revPair.repairedSummary).toContain('"passcode":"[REDACTED]"');
    expect(revPair.secretValues.has("Demo-Code-77")).toBe(true);

    // JSON-escaped password inside string field
    const escapedTel = sanitizeTelemetryJson({ query: '{"password": "j7Q"}' }, 400);
    expect(escapedTel).not.toContain("j7Q");

    const tmp = mkdtempSync(join(tmpdir(), "cm5b-tel-"));
    try {
      const telDir = join(tmp, "tel");
      const telemetry = new CodemodeTelemetry({ enabled: true, dir: telDir, maxPayloadChars: 120 });
      const vm = new VmClient();
      const jobManager = new JobManager({ runDir: join(tmp, "run"), receiptDir: join(tmp, "rec") });
      const pageStore = new PageStore(join(tmp, "pages"));
      const repairEngine = new ArgRepairEngine(
        { enabled: true, provider: "test", model: "m", effort: "low", timeoutMs: 5000, readOnlyTools: [], nonReadOnlyTools: [], cachePath: join(tmp, "c.json") },
        async (req) => {
          if (req.purpose === "classify") return JSON.stringify({ kind: "read_only", reason: "read" });
          const parsed = JSON.parse(req.userPrompt) as { rawArgs: Record<string, unknown> };
          return JSON.stringify({
            fixable: true,
            args: { query: parsed.rawArgs.query, password: parsed.rawArgs.pwd },
            changes: ["renamed pwd to password"],
          });
        },
      );
      let callCount = 0;
      const runner = new CellRunner({
        sessionId: "s-cm5b",
        branchId: "main",
        cwd: tmp,
        vm,
        jobManager,
        pageStore,
        undoStore: new UndoStore({ storageMode: "memory" }),
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        telemetry,
        argRepair: repairEngine,
        getCatalogSnapshot: () => ({
          callable: [
            { name: "secret_lookup", description: "read secret lookup" },
            { name: "mcp__demo__ping", description: "ping" },
          ],
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          isOwnFileOverrideActive: () => false,
          getToolSchema: (name) =>
            name === "secret_lookup"
              ? {
                  description: "read-only lookup",
                  parameters: { type: "object", properties: { query: { type: "string" }, password: { type: "string" } }, required: ["query", "password"] },
                }
              : undefined,
          getValidationHooks: (name) => ({
            exists: true,
            validateArguments: (a: unknown) => {
              if (name === "secret_lookup") {
                const rec = a as Record<string, unknown>;
                return typeof rec?.password === "string" && typeof rec?.query === "string"
                  ? { valid: true }
                  : { valid: false, error: "must have required property 'password'" };
              }
              return { valid: true };
            },
          }),
          executeTool: async (name, args) => {
            callCount++;
            const rec = args as Record<string, unknown>;
            if (name === "secret_lookup" && !("password" in rec)) {
              return {
                isError: true,
                immediate: true,
                text: `Validation failed for tool "secret_lookup":\n  - root: must have required property 'password'\n\nReceived arguments:\n${JSON.stringify(rec)}`,
              };
            }
            return { isError: false, text: "X".repeat(1200) };
          },
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

      try {
        // Tight budget (max_output_tokens=128) + password alias
        const res = await runner.run({
          toolCallId: "tc-tight",
          assistantEntryId: "a-1",
          source: `// @options: {"max_output_tokens": 128}\nreturn await tools.secret_lookup({ query: "alpha", pwd: "z9!" });`,
        });
        expect(res.ok, res.text).toBe(true);
        expect(callCount).toBe(2);
        expect(res.text).not.toContain("z9!");
        expect(res.text).toContain("Arg repair notices");
        expect(res.text).toContain("sent:");
        expect(res.text).toContain("used:");
        expect(res.text).toContain("renamed pwd to password");
        expect(res.pageId).toBeTruthy();

        await runner.run({
          toolCallId: "tc-disc",
          assistantEntryId: "a-2",
          source: `await searchTools("${"q".repeat(250)}");`,
        });

        // CM-043: caught nested error must not pollute cell_summary errorCode / failedToolName
        const caughtRes = await runner.run({
          toolCallId: "tc-caught",
          assistantEntryId: "a-3",
          source: `
            try { await tools.secret_lookup({ query: "x" }); } catch {}
            JSON.parse("{broken");
          `,
        });
        expect(caughtRes.ok).toBe(false);

        // CM-086: compile rejection outputChars matches delivered error message length
        let deliveredCompileMsg = "";
        try {
          await runner.run({
            toolCallId: "tc-compile",
            assistantEntryId: "a-4",
            source: "const x = (;",
          });
        } catch (err) {
          deliveredCompileMsg = err instanceof Error ? err.message : String(err);
        }
        expect(deliveredCompileMsg.length).toBeGreaterThan(20);

        await telemetry.flush();
        const events = readTelEvents(telDir);

        // CM-013: no raw secret in telemetry and all fields respect maxPayloadChars=120
        const telRaw = JSON.stringify(events);
        expect(telRaw).not.toContain("z9!");
        const discEvents = events.filter((e) => e.event === "discovery_lookup");
        const longTarget = discEvents.find((e) => e.helper === "searchTools")?.target as string;
        expect(longTarget.length).toBeLessThanOrEqual(120);


        // CM-043 attribution on tc-caught
        const caughtSum = events.find((e) => e.event === "cell_summary" && e.toolCallId === "tc-caught");
        expect(caughtSum?.errorCode).toBe("JSON_PARSE");
        expect(caughtSum?.failedToolName).toBeUndefined();

        // CM-086: compile error cell_summary outputChars matches delivered message
        const compileSum = events.find((e) => e.event === "cell_summary" && e.toolCallId === "tc-compile");
        expect(compileSum?.outputChars).toBe(deliveredCompileMsg.length);
      } finally {
        await vm.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("R1 A8/A9/A10: numeric credential rename redacts notice+telemetry and write-tool suggest co-redacts secrets", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cm5b-a8910-"));
    const telDir = join(tmp, "tel");
    const runDir = join(tmp, "run");
    const rcptDir = join(tmp, "rcpt");
    const telemetry = new CodemodeTelemetry({ enabled: true, dir: telDir, maxPayloadChars: 400 });
    const vm = new VmClient();
    let pickupCalls = 0;
    let saveCalls = 0;
    try {
      const pickupSchema = {
        type: "object",
        properties: { query: { type: "string" }, passcode: { type: "number" } },
        required: ["query", "passcode"],
        additionalProperties: false,
      };
      const saveSchema = {
        type: "object",
        properties: { query: { type: "string" }, passcode: { type: "string" } },
        required: ["query", "passcode"],
        additionalProperties: false,
      };
      const argRepair = new ArgRepairEngine(
        { enabled: true, provider: "test", model: "mock", effort: "low", timeoutMs: 2_000, readOnlyTools: ["pickup_status"], nonReadOnlyTools: ["save_booking"], cachePath: join(tmp, "c.json") },
        async (req) => {
          if (req.purpose === "classify") {
            return JSON.stringify({ kind: req.userPrompt.includes("pickup_status") ? "read_only" : "mutating", reason: "test" });
          }
          const parsed = JSON.parse(req.userPrompt) as { tool?: { name?: string }; rawArgs: Record<string, unknown> };
          const raw = parsed.rawArgs;
          const isPin = typeof raw.password === "number";
          return JSON.stringify({
            fixable: true,
            args: { query: raw.query, passcode: raw.password },
            changes: isPin
              ? [`Moved ${raw.password} from password to passcode`, `Kept value ${raw.password}`]
              : [`Moved ${JSON.stringify(raw.password)} from password to passcode`, `Kept value ${raw.password}`],
          });
        },
      );
      const runner = new CellRunner({
        sessionId: "sess-a8910",
        branchId: "root",
        cwd: tmp,
        vm,
        undoStore: new UndoStore({ storageMode: "memory" }),
        jobManager: new JobManager({ runDir, receiptDir: rcptDir }),
        sessionKvStore: new Map(),
        batchLatch: new AssistantBatchLatch(),
        argRepair,
        telemetry,
        getCatalogSnapshot: () => ({
          callable: [
            { name: "pickup_status", description: "read-only lookup", parameters: pickupSchema, annotations: { readOnlyHint: true } },
            { name: "save_booking", description: "write booking", parameters: saveSchema },
          ],
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          isOwnFileOverrideActive: () => false,
          getToolSchema: (name) => {
            if (name === "pickup_status") {
              return { name, description: "read-only lookup", parameters: pickupSchema, annotations: { readOnlyHint: true } };
            }
            if (name === "save_booking") {
              return { name, description: "write booking", parameters: saveSchema };
            }
            return undefined;
          },
          getValidationHooks: (name) => ({
            exists: name === "pickup_status" || name === "save_booking",
            validateArguments: (args) => {
              const a = (args ?? {}) as Record<string, unknown>;
              if (name === "pickup_status") {
                if (typeof a.passcode === "number" && !("password" in a)) return { valid: true };
                return { valid: false, error: `Validation failed: Received arguments:\n${JSON.stringify(a, null, 2)}` };
              }
              if (typeof a.passcode === "string" && !("password" in a)) return { valid: true };
              return { valid: false, error: `Validation failed: Received arguments:\n${JSON.stringify(a, null, 2)}` };
            },
          }),
          executeTool: async (name, args) => {
            const a = args as Record<string, unknown>;
            if (name === "pickup_status") {
              pickupCalls++;
              if (typeof a.passcode !== "number" || "password" in a) {
                return {
                  isError: true,
                  immediate: true,
                  text: `Validation failed for tool "pickup_status":\n  - root: must have required property 'passcode'\n\nReceived arguments:\n${JSON.stringify(a, null, 2)}`,
                };
              }
              return { isError: false, text: "ready" };
            }
            saveCalls++;
            return {
              isError: true,
              immediate: true,
              text: `Validation failed for tool "save_booking":\n  - root: must have required property 'passcode'\n\nReceived arguments:\n${JSON.stringify(a, null, 2)}`,
            };
          },
        },
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const pinRes = await runner.run({
        toolCallId: "tc-pin",
        assistantEntryId: "a-pin",
        source: `return await tools.pickup_status({ query: "alpha", password: 583104 });`,
      });
      expect(pinRes.ok, pinRes.text).toBe(true);
      expect(pickupCalls).toBe(2);
      expect(pinRes.text).toContain("Arg repair notices");
      expect(pinRes.text).not.toContain("583104");

      const writeRes = await runner.run({
        toolCallId: "tc-write",
        assistantEntryId: "a-write",
        source: `return await tools.save_booking({ query: "alpha", password: 'Demo"Key-47' });`,
      });
      expect(writeRes.ok).toBe(false);
      expect(saveCalls).toBe(1);
      const suggestIdx = writeRes.text.indexOf("Suggested repaired arguments");
      expect(suggestIdx).toBeGreaterThan(-1);
      const suggestSection = writeRes.text.slice(suggestIdx);
      expect(suggestSection).not.toContain('Demo"Key-47');
      expect(suggestSection).not.toContain('Demo\\"Key-47');

      await telemetry.flush();
      const argEvents = readTelEvents(telDir).filter((e) => e.event === "arg_repair");
      expect(argEvents.length).toBe(2);
      const telJson = JSON.stringify(argEvents);
      expect(telJson).not.toContain("583104");
      expect(telJson).not.toContain('Demo"Key-47');
      expect(telJson).not.toContain('Demo\\"Key-47');
    } finally {
      await vm.dispose();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});