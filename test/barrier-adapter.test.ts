import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { CodemodeTelemetry } from "../src/execution/telemetry.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI, type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  AssistantBatchLatch,
  CellRunner,
  JobManager,
  SessionController,
  UndoStore,
  VmClient,
  buildCodemodeLoadout,
  createPiCodemodeExtension,
  collectHandedOffPageIds,
  help,
  parseToolAdapters,
  resolveCodemodeConfig,
  type CatalogSnapshot,
  type ToolAdapterSpec,
} from "../src/index.ts";
function makeMemoryKeyStore() {
  const memKey = randomBytes(32);
  return {
    available: true,
    backendName: "memory-test",
    async getOrCreateKey() { return memKey; },
    async readKey() { return memKey; },
    async deleteKey() {},
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const ACM_BARRIER_ADAPTER: ToolAdapterSpec = {
  tool: "acm_graft",
  namespace: "acm",
  method: "graft",
  kind: "barrier",
  positionalArgs: ["to", "payload"],
  stateDoc: "- await acm.graft(to, payload, { preserveVm? }): mid-cell timeline crossing",
};

describe("generic kind: barrier tool adapter", () => {
  test("A9: real Pi preflights direct terminal call arguments on a simple graft assignment", async () => {
    const submit = async (id: string, label: string) => {
      const dir = makeTempDir("pi-cm-graft-terminal-assignment-");
      const marker = join(dir, "marker.txt");
      const seen: unknown[] = [];
      const model = fauxProvider();
      const modelRuntime = await ModelRuntime.create({
        authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models-store"),
        allowModelNetwork: false, refreshOnCreate: false,
      });
      modelRuntime.registerNativeProvider(model.provider);
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
        enableAnalytics: false, enableInstallTelemetry: false,
      });
      const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
      const codemode = createPiCodemodeExtension({
        env: { PI_CODING_AGENT_DIR: dir, PI_CODEMODE_SNAPSHOTS: "off", PI_CODEMODE_UNDO_STORAGE: "memory" },
        settings: { codemode: { baseDir: dir, snapshots: "off", telemetry: { enabled: false }, toolAdapters: [
          ACM_BARRIER_ADAPTER, { tool: "review_gate", kind: "terminal", responseFormat: "raw" },
        ] } },
      });
      let controller: SessionController | undefined;
      const resourceLoader = new DefaultResourceLoader({
        cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
        noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [(pi) => {
          pi.registerTool({
            name: "acm_graft", label: "Graft", description: "Synthetic barrier fixture",
            parameters: Type.Object({ to: Type.String(), payload: Type.String() }),
            async execute(_id, input) {
              seen.push(["graft", input]);
              return { content: [{ type: "text", text: "graft receipt" }], details: { targetId: null } };
            },
          });
          pi.registerTool({
            name: "review_gate", label: "Gate", description: "Synthetic terminal fixture",
            parameters: Type.Object({ label: Type.String() }),
            async execute(_id, input) {
              seen.push(["gate", input]);
              return { content: [{ type: "text", text: "gate receipt" }], details: {} };
            },
          });
          controller = codemode(pi).controller;
        }],
      });
      await resourceLoader.reload();
      const { session, extensionsResult } = await createAgentSession({
        modelRuntime, model: model.getModel(), thinkingLevel: "off", sessionManager,
        settingsManager, resourceLoader, cwd: dir, agentDir: dir,
      });
      try {
        expect(extensionsResult.errors).toEqual([]);
        await session.bindExtensions({});
        const code = [
          'await write("marker.txt","before cut");', 'const datum = {name:"data"};', 'const literal = "proof";',
          'await acm.graft("root", "payload");', 'let approval;',
          `approval = await tools.review_gate({label: ${label}});`, 'return {approval, original: datum.name};',
        ].join("\n");
        model.setResponses([fauxAssistantMessage(fauxToolCall("codemode", { code }, { id })), fauxAssistantMessage("done")]);
        await session.prompt("Run synthetic graft test " + id);
        for (const entry of sessionManager.getEntries()) {
          if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id) {
            return { result: entry.message, seen, marker };
          }
        }
        throw new Error("Missing persisted codemode result for " + id);
      } finally {
        await controller?.shutdown();
        session.dispose();
      }
    };

    const refused = await submit("nonliteral", "datum.name");
    expect(refused.result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("datum (declared at 2:7, read at 6:44)") }] });
    const refusedDetails = refused.result.details;
    expect(refusedDetails && typeof refusedDetails === "object" ? Reflect.has(refusedDetails, "postBarrier") : false).toBe(false);
    expect(existsSync(refused.marker)).toBe(false);
    expect(refused.seen).toEqual([]);

    const delivered = await submit("literal", "literal");
    expect(delivered.result).toMatchObject({ isError: false, content: [{ type: "text", text: "graft receipt" }], details: { postBarrier: { ok: true, text: "gate receipt" } } });
    expect(readFileSync(delivered.marker, "utf8")).toBe("before cut");
    expect(delivered.seen).toEqual([["graft", { to: "root", payload: "payload" }], ["gate", { label: "proof" }]]);
  });

  test("rebuilds only same-cell literal reads across a live clearing ACM graft", async () => {
    const dir = makeTempDir("pi-cm-graft-compile-");
    const tlDir = join(dir, "telemetry");
    const telemetry = new CodemodeTelemetry({ enabled: true, dir: tlDir, maxPayloadChars: 1200 });
    const vm = new VmClient();
    const effects: Array<[string, unknown]> = [];
    let available = true;
    let failGraft = false;
    let adapters: readonly ToolAdapterSpec[] = [{ ...ACM_BARRIER_ADAPTER, positionalArgs: ["to", "headline", "payload"] }];
    const run = (toolCallId: string, source: string) => new CellRunner({
      sessionId: "graft-compile", branchId: "main", cwd: dir, vm, telemetry,
      undoStore: new UndoStore({ storageMode: "memory" }),
      jobManager: new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") }),
      batchLatch: new AssistantBatchLatch(), sessionKvStore: new Map(),
      toolAdapters: adapters,
      getCatalogSnapshot: () => ({ callable: [{ name: "write" }, { name: "acm_graft" }] }),
      getActiveKeepHelpers: () => new Map(), appendKeepEntry() {},
      onTerminalControl: async () => ({ text: "done" }),
      nestedTools: {
        isOwnFileOverrideActive: () => false,
        getToolSchema: () => undefined,
        getValidationHooks: (name) => ({ exists: name !== "acm_graft" || available, validateArguments: () => ({ valid: true }) }),
        executeTool: async (name, args) => {
          effects.push([name, args]);
          return name === "acm_graft" && failGraft
            ? { isError: true, text: "synthetic graft rejected" }
            : { isError: false, text: "graft receipt", details: { preserveVm: (args as { preserveVm?: boolean }).preserveVm } };
        },
      },
    }).run({ toolCallId, assistantEntryId: null, source });
    try {
      await run("seed", 'const fromEarlier = "prior cell";');
      const rejected = run("reject", [
        'await tools.write({path:"not-written", content:"WRITE_SECRET"});',
        'const fixed = "LITERAL_SECRET", dyn = {value:"INIT_SECRET"};',
        'await acm.graft("root", "TITLE_SECRET", "PAYLOAD_SECRET", {preserveVm: false});',
        'text(fixed); return dyn.value + "READ_SECRET";',
      ].join("\n")).catch((e: Error) => e);
      const err = await rejected;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("Cell was not executed");
      expect((err as Error).message).toContain("dyn (declared at 2:33, read at 4:21)");
      expect((err as Error).message).not.toContain("_SECRET");
      expect(effects).toEqual([]);
      await telemetry.flush();
      const summary = readdirSync(tlDir).flatMap((file) => readFileSync(join(tlDir, file), "utf8").trim().split("\n"))
        .map((line) => JSON.parse(line)).find((e) => e.event === "cell_summary" && e.toolCallId === "reject");
      expect(summary).toMatchObject({ ok: false, errorKind: "wrap", nestedCallCount: 0, errorHead: "Cell was not executed: acm.graft would clear nonliteral const bindings" });
      expect(summary.postBarrierOk).toBeUndefined();
      expect((await run("still-alive", "return fromEarlier;")).cellExec?.value).toBe("prior cell");

      const literal = await run("clear", String.raw`const s = "\u2028\nquoted \"\ud800", n = -0, big = 0xffff_ffff_ffff_ffffn, nil = null, yes = true, inf = 1e999;
text("pre");
await acm.graft("root", "title", "payload", { preserveVm: false });
text("post");
{ const s = "shadow"; text(s); }
return { s, negZero: Object.is(n, -0), big: String(big), nil, yes, infinity: inf === 1e999, absent: typeof s, vars: vars() };`);
      expect(effects).toEqual([["acm_graft", { to: "root", headline: "title", payload: "payload", preserveVm: false }]]);
      expect(literal.text).toContain("pre");
      expect(literal.text).toContain("graft receipt");
      expect(literal.text).not.toContain('"shadow"');
      expect(literal.postBarrier?.ok, literal.postBarrier?.text).toBe(true);
      expect(literal.postBarrier?.text).toContain("shadow");
      expect(literal.cellExec?.value).toEqual({ s: "\u2028\nquoted \"\ud800", negZero: true, big: "18446744073709551615", nil: null, yes: true, infinity: true, absent: "undefined", vars: [] });
      expect((await run("later", 'return [typeof s, typeof n, typeof fromEarlier, vars()];')).cellExec?.value).toEqual(["undefined", "undefined", "undefined", []]);

      const ts = await run("ts-raw", [
        '// @options: {"max_output_tokens": 1000}',
        'const needle: string = "needle";',
        'const receipt = await acm.graft("root", "title", raw.PAYLOAD);',
        'return [needle, receipt];',
        '=== raw:PAYLOAD ===', 'synthetic payload', '=== end:PAYLOAD ===',
      ].join("\n"));
      expect(ts.postBarrier?.ok, ts.postBarrier?.text).toBe(true);
      expect(ts.cellExec?.value).toEqual(["needle", "graft receipt"]);
      expect(effects.at(-1)).toEqual(["acm_graft", { to: "root", headline: "title", payload: "synthetic payload" }]);

      adapters = [ACM_BARRIER_ADAPTER];
      const beforeError = 'const x = "longer than identifier"; await acm.graft({to:"root",payload:"p"}); text(x); throw Error("post-error");';
      const mapped = await run("mapped", beforeError);
      expect(mapped.postBarrier?.text).toContain(`(cell line 1:${beforeError.indexOf("Error") + 1})`);
      expect(mapped.postBarrier?.text).toContain("longer than identifier");
      expect((await run("preserved", 'const x = {ok:true}; await acm.graft("root", "p", {preserveVm:true}); return x;')).cellExec?.value).toEqual({ok:true});

      available = false;
      const unavailable = await run("unavailable", 'const dyn = {}; await acm.graft("root", "p"); return dyn;');
      expect(unavailable.barrierCrossed).toBeUndefined();
      expect(unavailable.text).toContain("not available");
      available = true;
      adapters = [{ ...ACM_BARRIER_ADAPTER, kind: "direct" }];
      const notBarrier = await run("direct-only", 'const dyn = {a:7}; await acm.graft("root", "p"); return dyn.a;');
      expect(notBarrier.barrierCrossed).toBeUndefined();
      expect(notBarrier.cellExec?.value).toBe(7);
      adapters = [ACM_BARRIER_ADAPTER];
      failGraft = true;
      const failed = await run("failed-graft", 'const literal = 7; await acm.graft("root", "p"); text(literal);');
      expect(failed.barrierCrossed).toBeUndefined();
      expect(failed.postBarrier).toBeUndefined();
      expect(failed.outputs).toEqual([]);
    } finally {
      await vm.dispose();
    }
  });
  test("keeps same-name target helper rebinds from off-path keep history", async () => {
    const dir = makeTempDir("pi-cm-graft-kept-");
    const config = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: dir, toolAdapters: [ACM_BARRIER_ADAPTER] } });
    const keptSource = '() => "target helper"';
    const target = [
      { id: "k", type: "custom", customType: "pi-codemode:keep", data: {
        type: "keep_set", name: "reply", source: keptSource, sha256: createHash("sha256").update(keptSource).digest("hex"), revision: 1,
      } },
      { id: "target", type: "message", message: { role: "user", content: [] } },
    ];
    const live = [{ id: "current", type: "message", message: { role: "user", content: [] } }];
    const ctrl = new SessionController({ getAllTools: () => [] } as unknown as ExtensionAPI, config, { keyStore: makeMemoryKeyStore() });
    const ctx = {
      cwd: dir,
      sessionManager: {
        getSessionId: () => "graft-keep-history", getLeafId: () => "current",
        getBranch: (id?: string) => id === "target" ? target : live, getEntries: () => [...target, ...live],
      },
      tools: [{ name: "acm_graft", description: "graft" }],
      executeTool: async () => ({ isError: false, result: { content: [], details: { targetId: "target" } }, durationMs: 1 }),
    } as unknown as ExtensionToolContext;
    try {
      const src = 'const reply = "not retained", sameCell = "literal"; await acm.graft("L1", "p"); return [reply(), sameCell];';
      const crossed = await ctrl.executeCodemodeCall("graft-kept", src, undefined, ctx);
      expect(crossed.barrierCrossed?.targetId).toBe("target");
      expect(crossed.postBarrier?.ok, crossed.postBarrier?.text).toBe(true);
      expect(crossed.cellExec?.value).toEqual(["target helper", "literal"]);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("parseToolAdapters, help(), and loadout support kind: barrier cleanly", () => {
    const parsed = parseToolAdapters([ACM_BARRIER_ADAPTER]);
    const graft = parsed.find((a) => a.tool === "acm_graft");
    expect(graft?.kind).toBe("barrier");
    expect(graft?.stateDoc).toContain("mid-cell timeline crossing");

    const snap: CatalogSnapshot = {
      callable: [
        {
          name: "acm_graft",
          description: "Cross timeline to ancestor node.",
          parameters: {
            type: "object",
            properties: {
              to: { type: "string" },
              payload: { type: "string" },
              preserveVm: { type: "boolean" },
            },
          },
        },
        { name: "ask_user_question", description: "Ask user." },
      ],
      toolAdapters: parsed,
    };

    const stateHelp = help("state", snap);
    expect(stateHelp).toContain("Barrier controls");
    expect(stateHelp).toContain("await acm.graft(to, payload, { preserveVm? })");
    // Must not appear under terminal controls
    const termIdx = stateHelp.indexOf("Terminal controls");
    expect(stateHelp.indexOf("await acm.graft")).toBeLessThan(termIdx);

    const graftHelp = help("acm.graft", snap);
    expect(graftHelp).toContain("Barrier control");
    expect(graftHelp).toContain("acm.graft");

    const nsHelp = help("acm", snap);
    expect(nsHelp).toContain("[barrier]");

    const loadout = buildCodemodeLoadout(
      {
        callable: snap.callable,
        declared: [{ name: "codemode" }, { name: "acm_graft" }],
        registered: snap.callable,
        getExposure: () => "direct",
        getNamespace: () => undefined,
        getPromptGuidelines: () => [],
      },
      { toolAdapters: parsed },
    );
    expect(loadout.description).toContain("acm.graft");
    expect(loadout.description).not.toContain("Terminal controls (ask / acm.graft");
  });

  test("reports continuation outcomes and only correlates a nested failure that escapes", async () => {
    const dir = makeTempDir("pi-cm-barrier-telemetry-");
    const telDir = join(dir, "telemetry");
    const telemetry = new CodemodeTelemetry({ enabled: true, dir: telDir, maxPayloadChars: 250 });
    writeFileSync(join(dir, "note.txt"), "file text");
    const vm = new VmClient();
    const runner = new CellRunner({
      sessionId: "barrier-telemetry", branchId: "main", cwd: dir, vm,
      undoStore: new UndoStore({ storageMode: "memory" }),
      jobManager: new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") }),
      batchLatch: new AssistantBatchLatch(), sessionKvStore: new Map(), telemetry,
      toolAdapters: [ACM_BARRIER_ADAPTER],
      getCatalogSnapshot: () => ({ callable: [{ name: "acm_graft" }, { name: "probe" }] }),
      getActiveKeepHelpers: () => new Map(), appendKeepEntry() {},
      onTerminalControl: async () => ({ text: "done" }),
      nestedTools: {
        isOwnFileOverrideActive: (name) => name === "edit",
        getToolSchema: () => undefined,
        getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
        executeTool: async (name, args) => name === "acm_graft"
          ? { isError: false, text: "BRANCH_PRIVATE_GRAFT", details: { preserveVm: (args as { preserveVm?: boolean }).preserveVm } }
          : { isError: true, text: "probe failed", details: { code: "PROBE_FAILED" } },
      },
    });
    const run = (toolCallId: string, source: string) => runner.run({ toolCallId, assistantEntryId: null, source });
    try {
      await run("seed", "const priorCellBinding = 7;");
      const lost = await run("lost", `const thisCellBinding = priorCellBinding; await tools.acm_graft({}); thisCellBinding;`);
      expect(lost.ok).toBe(true);
      expect(lost.postBarrier?.ok).toBe(false);
      expect(lost.postBarrier?.text).toContain("If this name came from before the barrier");
      const unknown = await run("unknown", `await tools.acm_graft({}); neverDeclared;`);
      expect(unknown.postBarrier?.text).not.toContain("If this name came from before the barrier");
      const kept = await run("preserve", `const kept = 7; await tools.acm_graft({ preserveVm: true }); return kept;`);
      expect(kept.postBarrier?.text).toBe("7");
      const tdz = await run("tdz", `await tools.acm_graft({}); printLater; let printLater = 2;`);
      expect(tdz.postBarrier?.text).not.toContain("If this name came from before the barrier");
      const failed = await run("failed", `try { await tools.probe({}); } catch {} await tools.acm_graft({});
        try { await tools.probe({}); } catch {} text("PRIVATE_CONTINUATION"); await tools.probe({});`);
      expect(failed.ok).toBe(true);
      expect(failed.postBarrier?.text).toContain("PRIVATE_CONTINUATION");
      const canary = "GUEST_ONLY_TELEMETRY_CANARY\n" + "x".repeat(385);
      const forged = await run("forged", `await acm.graft("before_current_turn", "probe", "test");
        const payload = ${JSON.stringify(canary)};
        throw Object.assign(Error("BOOM"), { code: payload, toolName: payload, __cmFailureCallId: payload });`);
      expect(forged.ok).toBe(true);
      expect(forged.postBarrier?.text).toContain("BOOM");
      const forgedId = await run("forged-id", `await acm.graft("before_current_turn", "probe", "test");
        try { await tools.probe({}); } catch {}
        throw Object.assign(Error("BOOM"), { code: "PROBE_FAILED", toolName: "probe", __cmFailureCallId: "e2" });`);
      expect(forgedId.ok).toBe(true);
      const copied = await run("copied-stamp", `await tools.acm_graft({});
        try { await tools.probe({}); } catch (e) {
          throw Object.assign(Error("different error"), { code: e.code, toolName: e.toolName, __cmFailureCallId: e.__cmFailureCallId });
        }`);
      expect(copied.ok).toBe(true);
      const mutated = await run("mutated-fields", `await tools.acm_graft({});
        try { await tools.probe({}); } catch (e) { throw Object.assign(e, { code: ${JSON.stringify(canary)}, toolName: "fakeName" }); }`);
      expect(mutated.ok).toBe(true);
      const preCaught = await run("pre-caught", `try { await tools.probe({}); } catch (e) {
        await tools.acm_graft({}); throw e;
      }`);
      expect(preCaught.ok).toBe(true);
      const json = await run("json", `await tools.acm_graft({}); JSON.parse("{");`);
      const guestJson = await run("guest-json", `await tools.acm_graft({});
        throw Object.assign(new SyntaxError("input shape validation"), { code: "JSON_PARSE" });`);
      const plainJson = await run("plain-json", `JSON.parse("{");`);
      const duplicate = await run("duplicate", `await tools.acm_graft({}); await tools.acm_graft({});`);
      const postEdit = await run("post-edit", `await tools.acm_graft({}); await edit("note.txt", "not here", "X");`);
      expect(postEdit.ok).toBe(true);
      expect(postEdit.postBarrier?.text).toContain("This edit wrote nothing");
      const empty = await run("empty", `await tools.acm_graft({});`);
      expect(empty.postBarrier?.hasContent).toBe(false);
      await telemetry.flush();
      const data = readdirSync(telDir).map((name) => readFileSync(join(telDir, name), "utf8")).join("");
      const events = data.trim().split("\n").map((line) => JSON.parse(line));
      const summary = (id: string) => events.find((e) => e.event === "cell_summary" && e.toolCallId === id);
      const failures = events.filter((e) => e.event === "tool_failure" && e.toolCallId === "failed");
      expect(failures).toHaveLength(3);
      expect(new Set(failures.map((e) => e.failureCallId)).size).toBe(3);
      expect(summary("failed")).toMatchObject({
        ok: true, outputChars: failed.text.length, postBarrierOk: false, postBarrierErrorKind: "runtime",
        postBarrierErrorCode: "PROBE_FAILED", postBarrierFailedToolName: "probe",
        postBarrierFailedCallId: failures[2].failureCallId, postBarrierOutputChars: failed.postBarrier!.text.length,
      });
      expect(summary("failed").errorHead).toBeUndefined();
      expect(data).not.toContain("GUEST_ONLY_TELEMETRY_CANARY");
      for (const id of ["forged", "forged-id", "copied-stamp", "pre-caught"]) {
        expect(summary(id)).toMatchObject({ ok: true, postBarrierOk: false, postBarrierErrorKind: "runtime" });
        expect(summary(id).postBarrierErrorCode).toBeUndefined();
        expect(summary(id).postBarrierFailedToolName).toBeUndefined();
        expect(summary(id).postBarrierFailedCallId).toBeUndefined();
      }
      const mutatedFailure = events.find((e) => e.event === "tool_failure" && e.toolCallId === "mutated-fields");
      expect(summary("mutated-fields")).toMatchObject({
        ok: true, postBarrierErrorCode: "PROBE_FAILED", postBarrierFailedToolName: "probe", postBarrierFailedCallId: mutatedFailure.failureCallId,
      });
      for (const [id, result] of [["json", json], ["guest-json", guestJson]] as const) {
        expect(result.postBarrier).toMatchObject({ ok: false, errorKind: "runtime", errorCode: "JSON_PARSE" });
        expect(result.postBarrier?.text).toContain("SyntaxError:");
        expect(summary(id)).toMatchObject({
          ok: true, postBarrierOk: false, postBarrierErrorKind: "runtime", postBarrierOutputChars: result.postBarrier!.text.length,
        });
        expect(summary(id).postBarrierErrorCode).toBeUndefined();
      }
      expect(guestJson.postBarrier?.text).toContain("input shape validation");
      expect(plainJson.cellExec?.errorCode).toBe("JSON_PARSE");
      expect(summary("plain-json")).toMatchObject({ ok: false, errorCode: "JSON_PARSE" });
      expect(summary("duplicate")).toMatchObject({ postBarrierErrorCode: "BARRIER_ALREADY_CROSSED", postBarrierOutputChars: duplicate.postBarrier!.text.length });
      const editFailure = events.filter((e) => e.event === "tool_failure" && e.toolCallId === "post-edit");
      expect(editFailure).toHaveLength(1);
      expect(editFailure[0]).toMatchObject({ phase: "preflight", errorCode: "EDIT_NO_MATCH" });
      expect(summary("post-edit")).toMatchObject({
        ok: true, postBarrierOk: false, postBarrierErrorCode: "EDIT_NO_MATCH", postBarrierFailedToolName: "edit",
        postBarrierFailedCallId: editFailure[0].failureCallId, postBarrierOutputChars: postEdit.postBarrier!.text.length,
      });
      expect(summary("preserve")).toMatchObject({ postBarrierOk: true, postBarrierOutputChars: 1 });
      expect(summary("empty").postBarrierOk).toBeUndefined();
      expect(summary("seed").postBarrierOk).toBeUndefined();
      expect(data).not.toContain("BRANCH_PRIVATE_GRAFT");
      expect(data).not.toContain("PRIVATE_CONTINUATION");
    } finally {
      await vm.dispose();
    }
  });
  test("barrier failure aborts cell without clearing VM, running post-barrier code, or latching siblings", async () => {
    const dir = makeTempDir("pi-cm-barrier-fail-");
    const keyStore = makeMemoryKeyStore();
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [ACM_BARRIER_ADAPTER],
      },
    });

    const activeBranch: Array<Record<string, unknown>> = [
      { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } },
    ];
    const makePi = (): ExtensionAPI =>
      ({
        appendEntry: () => {},
        getAllTools: () => [],
        getActiveTools: () => ["codemode"],
        setActiveTools: () => {},
        on: () => {},
        registerTool: () => {},
        sendMessage: () => {},
      }) as unknown as ExtensionAPI;

    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        sessionManager: {
          getSessionId: () => "sess-barrier-fail",
          getLeafId: () => (activeBranch.at(-1)?.id as string) ?? null,
          getBranch: () => activeBranch,
          getEntries: () => activeBranch,
        },
        tools: [{ name: "acm_graft", description: "graft" }],
        executeTool: async (name: string) => {
          if (name === "acm_graft") {
            return { isError: true, result: { content: [{ type: "text", text: "invalid target L999" }] }, durationMs: 1 };
          }
          return { isError: true, result: { content: [{ type: "text", text: "unknown" }] }, durationMs: 1 };
        },
      }) as unknown as ExtensionToolContext;

    const ctrl = new SessionController(makePi(), config, { keyStore });
    try {
      const r1 = await ctrl.executeCodemodeCall("c1", `const alive = "before"; return alive;`, undefined, makeCtx());
      expect(r1.ok, r1.text).toBe(true);

      activeBranch.push({
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c2", name: "codemode" },
            { type: "toolCall", id: "c3", name: "codemode" },
          ],
        },
      });
      const r2 = await ctrl.executeCodemodeCall(
        "c2",
        `await acm.graft("L999", "bad");\n\n\ntext("SHOULD_NOT_RUN");\nreturn "after";`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok).toBe(false);
      expect(r2.barrierCrossed).toBeUndefined();
      expect(r2.postBarrier).toBeUndefined();
      expect(r2.outputs.length).toBe(0);
      expect(r2.text).toContain("invalid target L999");
      expect(r2.text).not.toContain("SHOULD_NOT_RUN");

      // Sibling c3 is NOT latched and `alive` is still intact in VM!
      const r3 = await ctrl.executeCodemodeCall("c3", `return alive;`, undefined, makeCtx());
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.skippedByLatch).toBeUndefined();
      expect(r3.cellExec?.value).toBe("before");
    } finally {
      await ctrl.shutdown();
    }
  });

  test("barrier success clears VM by default, runs post-barrier in clean scope, preserves post-barrier vars across branch_summary, and isolates output/pages/errors", async () => {
    const dir = makeTempDir("pi-cm-barrier-ok-");
    const keyStore = makeMemoryKeyStore();
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [ACM_BARRIER_ADAPTER],
      },
    });

    let activeBranch: Array<Record<string, unknown>> = [];
    const branches = new Map<string, Array<Record<string, unknown>>>();

    const makePi = (): ExtensionAPI =>
      ({
        appendEntry: () => {},
        getAllTools: () => [],
        getActiveTools: () => ["codemode"],
        setActiveTools: () => {},
        on: () => {},
        registerTool: () => {},
        sendMessage: () => {},
      }) as unknown as ExtensionAPI;

    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        sessionManager: {
          getSessionId: () => "sess-barrier-ok",
          getLeafId: () => (activeBranch.at(-1)?.id as string) ?? null,
          getBranch: (id?: string) => (id ? branches.get(id) ?? [] : activeBranch),
          getEntries: () => activeBranch,
        },
        tools: [{ name: "acm_graft", description: "graft" }],
        executeTool: async (name: string, args: Record<string, unknown>) => {
          if (name === "acm_graft") {
            const preserveVm = args?.preserveVm === true;
            return {
              isError: false,
              result: {
                content: [{ type: "text", text: `Graft queued -> ${String(args.to)} (preserveVm=${preserveVm})` }],
                details: { to: args.to, preserveVm },
              },
              durationMs: 2,
            };
          }
          return { isError: true, result: { content: [{ type: "text", text: "unknown" }] }, durationMs: 1 };
        },
      }) as unknown as ExtensionToolContext;

    const ctrl = new SessionController(makePi(), config, { keyStore });
    try {
      // Turn 1: seed prior-branch VM state
      activeBranch = [
        { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } },
      ];
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `const oldVar = 123; let oldLet = 456; globalThis.oldAdhoc = "leak"; return "seed";`,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      activeBranch.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } });

      // Turn 2: cross barrier mid-cell, clear VM, run post-barrier code, create post-barrier page & var, sibling c2b should latch
      activeBranch.push({
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c2", name: "codemode" },
            { type: "toolCall", id: "c2b", name: "codemode" },
          ],
        },
      });
      const r2 = await ctrl.executeCodemodeCall(
        "c2",
        `
          const preDeclared = "stale";
          const preClosure = () => preDeclared;
          text("PRE_OUT");
          await page.put("pre-content", "pre");
          await acm.graft("root", "clean handoff");
          const postVar = "fresh";
          function postTimes(n) { return n * 3; }
          const postPage = await page.put("post-content", "post");
          text("POST_OUT");
          return {
            varsNow: vars().map((v) => v.name),
            oldVarType: typeof oldVar,
            oldLetType: typeof oldLet,
            preDeclaredType: typeof preDeclared,
            preClosureType: typeof preClosure,
            adhoc: typeof globalThis.oldAdhoc,
            prevReturn: typeof _,
            postPage: postPage.id,
          };
        `,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.barrierCrossed).toEqual({ tool: "acm_graft", callKey: "acm.graft", preserveVm: false });
      expect(r2.text).toContain("PRE_OUT");
      expect(r2.text).toContain("Graft queued -> root");
      expect(r2.text).not.toContain("POST_OUT");
      expect(r2.postBarrier?.ok).toBe(true);
      expect(r2.postBarrier?.hasContent).toBe(true);
      expect(r2.postBarrier?.text).toContain("POST_OUT");
      expect(r2.postBarrier?.text).not.toContain("PRE_OUT");
      const val = r2.cellExec?.value as Record<string, unknown>;
      expect(val.varsNow).toEqual([]);
      expect(val.oldVarType).toBe("undefined");
      expect(val.oldLetType).toBe("undefined");
      expect(val.preDeclaredType).toBe("undefined");
      expect(val.preClosureType).toBe("undefined");
      expect(val.adhoc).toBe("undefined");
      expect(val.prevReturn).toBe("undefined");
      expect(r2.pageIds?.length).toBe(1);
      expect(r2.postBarrier?.pageIds).toEqual([val.postPage as string]);

      // Sibling c2b in same assistant turn must be latched
      const r2b = await ctrl.executeCodemodeCall("c2b", `return "sibling";`, undefined, makeCtx());
      expect(r2b.skippedByLatch).toBe(true);

      // Simulate turn_end: toolResult on old branch, then branch_summary (preserveVm: false) + custom_message on new branch
      activeBranch.push({ id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "codemode" } });
      branches.set("tr2", [...activeBranch]);
      await ctrl.handleTurnEnd(["tr2"], makeCtx(), "a2");

      activeBranch = [
        { id: "bs1", type: "branch_summary", parentId: null, fromId: "tr2", summary: "clean handoff", details: { kind: "acm_graft", preserveVm: false } },
        { id: "cm1", type: "custom_message", parentId: "bs1", customType: "acm:post_barrier", content: r2.postBarrier!.text, details: { pageIds: r2.postBarrier!.pageIds } },
        { id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } },
      ];
      expect(collectHandedOffPageIds(activeBranch).has(val.postPage as string)).toBe(true);

      // Turn 3 on new branch: postVar & postTimes MUST survive, oldVar/oldLet/preDeclared MUST be gone, postPage MUST be readable!
      const r3 = await ctrl.executeCodemodeCall(
        "c3",
        `
          const readPost = await page(${JSON.stringify(val.postPage)});
          return {
            postVar,
            postTimesVal: postTimes(4),
            oldVar: typeof oldVar,
            oldLet: typeof oldLet,
            preDeclared: typeof preDeclared,
            postPageText: readPost.text,
          };
        `,
        undefined,
        makeCtx(),
      );
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.cellExec?.value).toEqual({
        postVar: "fresh",
        postTimesVal: 12,
        oldVar: "undefined",
        oldLet: "undefined",
        preDeclared: "undefined",
        postPageText: "post-content",
      });

      // Turn 4: implicit tail-return barrier call -> postBarrier.hasContent === false
      activeBranch.push({ id: "tr3", type: "message", message: { role: "toolResult", toolCallId: "c3", toolName: "codemode" } });
      activeBranch.push({ id: "a4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c4", name: "codemode" }] } });
      const r4 = await ctrl.executeCodemodeCall("c4", `await acm.graft("root", "tail only");`, undefined, makeCtx());
      expect(r4.ok, r4.text).toBe(true);
      expect(r4.postBarrier?.ok).toBe(true);
      expect(r4.postBarrier?.hasContent).toBe(false);
      expect(r4.text).toContain("Graft queued -> root");

      // Turn 5: post-barrier throw -> outer ok: true so graft commits, postBarrier.ok: false with error text
      activeBranch.push({ id: "tr4", type: "message", message: { role: "toolResult", toolCallId: "c4", toolName: "codemode" } });
      activeBranch.push({ id: "a5", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c5", name: "codemode" }] } });
      const r5 = await ctrl.executeCodemodeCall(
        "c5",
        `
          await acm.graft("root", "commit before boom");
          text("BEFORE_BOOM");
          throw new Error("post-barrier kaboom");
        `,
        undefined,
        makeCtx(),
      );
      expect(r5.ok).toBe(true);
      expect(r5.postBarrier?.ok).toBe(false);
      expect(r5.postBarrier?.hasContent).toBe(true);
      expect(r5.postBarrier?.text).toContain("BEFORE_BOOM");
      expect(r5.postBarrier?.text).toContain("post-barrier kaboom");

      // Turn 5b: post-barrier failure with template-literal escape warnings includes Lint hints in postBarrier.text
      const r5Lint = await ctrl.executeCodemodeCall(
        "c5b",
        'await acm.graft("root", "h5b", "p5b");\nawait write("lint-post.txt", `a\\nb`);\nawait edit("lint-post.txt", `missing\\nline`, `x`);',
        undefined,
        makeCtx(),
      );
      expect(r5Lint.ok).toBe(true);
      expect(r5Lint.postBarrier?.ok).toBe(false);
      expect(r5Lint.postBarrier?.text).toContain("Lint hints:");
      expect(r5Lint.postBarrier?.text).toContain("Template literal passed to edit()");

      // Turn 6: double barrier call -> first commits, second throws BARRIER_ALREADY_CROSSED in postBarrier
      activeBranch.push({ id: "tr5", type: "message", message: { role: "toolResult", toolCallId: "c5", toolName: "codemode" } });
      activeBranch.push({ id: "a6", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c6", name: "codemode" }] } });
      const r6 = await ctrl.executeCodemodeCall(
        "c6",
        `
          await acm.graft("root", "first");
          await tools.acm_graft({ to: "root", payload: "second" });
        `,
        undefined,
        makeCtx(),
      );
      expect(r6.ok).toBe(true);
      expect(r6.postBarrier?.ok).toBe(false);
      expect(r6.postBarrier?.errorCode).toBe("BARRIER_ALREADY_CROSSED");

      // Turn 7: preserveVm: true via tools.acm_graft keeps prior VM vars across barrier & branch_summary
      activeBranch.push({ id: "tr6", type: "message", message: { role: "toolResult", toolCallId: "c6", toolName: "codemode" } });
      activeBranch.push({ id: "a7", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c7", name: "codemode" }] } });
      const r7a = await ctrl.executeCodemodeCall("c7", `const keptAcross = 999; return keptAcross;`, undefined, makeCtx());
      expect(r7a.ok, r7a.text).toBe(true);
      activeBranch.push({ id: "tr7", type: "message", message: { role: "toolResult", toolCallId: "c7", toolName: "codemode" } });
      activeBranch.push({ id: "a8", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c8", name: "codemode" }] } });
      const r8 = await ctrl.executeCodemodeCall(
        "c8",
        `
          await tools.acm_graft({ to: "root", payload: "keep vm", preserveVm: true });
          return { keptAcross, vars: vars().map((v) => v.name) };
        `,
        undefined,
        makeCtx(),
      );
      expect(r8.ok, r8.text).toBe(true);
      expect(r8.barrierCrossed?.preserveVm).toBe(true);
      expect((r8.cellExec?.value as { keptAcross: number }).keptAcross).toBe(999);
      activeBranch.push({ id: "tr8", type: "message", message: { role: "toolResult", toolCallId: "c8", toolName: "codemode" } });
      branches.set("tr8", [...activeBranch]);
      activeBranch = [
        { id: "bs2", type: "branch_summary", parentId: null, fromId: "tr8", summary: "keep vm", details: { kind: "acm_graft", preserveVm: true } },
        { id: "a9", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c9", name: "codemode" }] } },
      ];
      const r9 = await ctrl.executeCodemodeCall("c9", `return keptAcross;`, undefined, makeCtx());
      expect(r9.ok, r9.text).toBe(true);
      expect(r9.cellExec?.value).toBe(999);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("review regressions A3/A6/A9/A13/A16/A17/A18: uncatchable failure, concurrent barrier dedup, post state continuity, explicit receipt return, pre auto-page, post page scoping, and initiation-segment effects", async () => {
    const baseDir = makeTempDir("pi-cm-barrier-reg-");
    const cwd = makeTempDir("pi-cm-barrier-reg-cwd-");
    const pi = { appendEntry() {}, sendMessage() {} } as unknown as ExtensionAPI;
    const adapters = parseToolAdapters([
      { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier", positionalArgs: ["to", "payload"] },
    ]);
    const config = resolveCodemodeConfig(
      { codemode: { baseDir, snapshots: "off", toolAdapters: adapters } },
      { PI_CODEMODE_BASE_DIR: baseDir },
    );
    const ctrl = new SessionController(pi, config);
    const allEntries: Array<Record<string, unknown>> = [];
    let activeBranch: Array<Record<string, unknown>> = [];
    let graftCalls = 0;
    let shouldFailGraft = false;

    const makeCtx = () =>
      ({
        cwd,
        sessionManager: {
          getSessionId: () => "sess-barrier-reg",
          getLeafId: () => (activeBranch.at(-1)?.id as string | undefined) ?? "root",
          getBranch: (leafId?: string) => (leafId ? allEntries.filter((e) => e.id === leafId) : activeBranch),
          getEntries: () => allEntries,
        },
        tools: [
          { name: "acm_graft", description: "Graft", parameters: { type: "object", properties: { to: { type: "string" }, payload: { type: "string" }, preserveVm: { type: "boolean" } } } },
          { name: "write", description: "Write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } },
          { name: "bash", description: "Bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
        ],
        async executeTool(name: string, args: unknown) {
          if (name === "acm_graft") {
            graftCalls++;
            await new Promise((r) => setTimeout(r, 15));
            const rec = (args ?? {}) as Record<string, unknown>;
            if (shouldFailGraft) {
              return {
                isError: true,
                durationMs: 1,
                result: { content: [{ type: "text", text: "TARGET_NOT_FOUND" }], details: { code: "TARGET_NOT_FOUND" } },
              };
            }
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: `Graft staged -> ${String(rec.to ?? "root")}` }],
                details: { preserveVm: rec.preserveVm === true },
              },
            };
          }
          if (name === "write") {
            const rec = (args ?? {}) as { path?: string; content?: string };
            return {
              isError: false,
              durationMs: 1,
              result: { content: [{ type: "text", text: `wrote ${rec.path}` }], details: { path: join(cwd, String(rec.path ?? "f")) } },
            };
          }
          if (name === "bash") {
            await new Promise((r) => setTimeout(r, 40));
            return {
              isError: false,
              durationMs: 40,
              result: { content: [{ type: "text", text: "bash-done" }], details: { exitCode: 0 } },
            };
          }
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "ok" }] } };
        },
      }) as unknown as ExtensionToolContext;

    const pushEntry = (e: Record<string, unknown>) => {
      allEntries.push(e);
      activeBranch.push(e);
    };

    try {
      // A3: first barrier failure inside try/catch MUST abort cell host-side (catch & post-catch write never run)
      pushEntry({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      shouldFailGraft = true;
      const rA3 = await ctrl.executeCodemodeCall(
        "c1",
        `
          try { await acm.graft("L999", "bad"); } catch (e) { await write("must-not-run.txt", "nope"); return "swallowed"; }
          return "unreachable";
        `,
        undefined,
        makeCtx(),
      );
      expect(rA3.ok).toBe(false);
      expect(rA3.text).toContain("TARGET_NOT_FOUND");
      expect(rA3.verifiedEffects?.writes ?? []).toEqual([]);
      shouldFailGraft = false;

      // A6: concurrent Promise.all([acm.graft, tools.acm_graft]) calls backing tool ONCE and rejects second with BARRIER_ALREADY_CROSSED
      graftCalls = 0;
      pushEntry({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      const rA6 = await ctrl.executeCodemodeCall(
        "c2",
        `
          const res = await Promise.allSettled([
            acm.graft("root", "first"),
            tools.acm_graft({ to: "root", payload: "second" }),
          ]);
          return res.map((r) => r.status === "fulfilled" ? r.value : r.reason?.code);
        `,
        undefined,
        makeCtx(),
      );
      expect(rA6.ok, rA6.text).toBe(true);
      expect(graftCalls).toBe(1);
      expect(rA6.cellExec?.value).toEqual(["Graft staged -> root", "BARRIER_ALREADY_CROSSED"]);

      // A9 (return scalar _ & globalThis property survive without new const/let) + A13 (explicit `return receipt;` delivered!)
      pushEntry({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } });
      const rA13 = await ctrl.executeCodemodeCall(
        "c3",
        `
          const receipt = await acm.graft("root", "explicit-return");
          globalThis.myPostGlobal = 91;
          return receipt;
        `,
        undefined,
        makeCtx(),
      );
      expect(rA13.ok, rA13.text).toBe(true);
      expect(rA13.postBarrier?.hasContent).toBe(true);
      expect(rA13.postBarrier?.text).toContain("Graft staged -> root");
      pushEntry({ id: "tr3", type: "message", message: { role: "toolResult", toolCallId: "c3", toolName: "codemode", details: { postBarrier: rA13.postBarrier } } });
      await ctrl.handleTurnEnd(["tr3"], makeCtx(), "a3");
      const bs3 = { id: "bs3", type: "branch_summary", parentId: null, fromId: "tr3", summary: "explicit-return", details: { kind: "acm_graft", preserveVm: false } };
      allEntries.push(bs3);
      activeBranch = [bs3];
      pushEntry({ id: "a4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c4", name: "codemode" }] } });
      const rA9Check = await ctrl.executeCodemodeCall("c4", `return [_, globalThis.myPostGlobal];`, undefined, makeCtx());
      expect(rA9Check.ok, rA9Check.text).toBe(true);
      expect(rA9Check.cellExec?.value).toEqual(["Graft staged -> root", 91]);

      // A16 (large pre-barrier output auto-pages into prePageIds) + A17 (post page hidden on old branch & after context_edit(null)) + A18 (pre-started bash finishing post stays in pre; facts.files has only pre.txt)
      pushEntry({ id: "a5", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c5", name: "codemode" }] } });
      const rA1618 = await ctrl.executeCodemodeCall(
        "c5",
        `// @options: {"max_output_tokens": 64}
          await tools.write({ path: "pre.txt", content: "old" });
          text("PRE_LINE ".repeat(120));
          const [, postPageIdOut] = await Promise.all([
            tools.bash({ command: "echo pre-late" }),
            (async () => {
              await acm.graft("root", "seg-check");
              await tools.write({ path: "post.txt", content: "new" });
              const pPost = await page.put({ side: "post" }, "post-only");
              return pPost.id;
            })(),
          ]);
          return postPageIdOut;
        `,
        undefined,
        makeCtx(),
      );
      expect(rA1618.ok, rA1618.text).toBe(true);
      expect(rA1618.pageIds?.length).toBe(1);
      expect(rA1618.text).toContain("paged as @p");
      expect(rA1618.facts?.files).toEqual([join(cwd, "pre.txt")]);
      expect(rA1618.verifiedEffects?.writes.map((w) => w.path)).toEqual([join(cwd, "pre.txt")]);
      expect(rA1618.verifiedEffects?.commands.length).toBe(1);
      expect(rA1618.postBarrier?.verifiedEffects?.writes.map((w) => w.path)).toEqual([join(cwd, "post.txt")]);
      expect(rA1618.postBarrier?.verifiedEffects?.commands ?? []).toEqual([]);

      const postPageId = rA1618.cellExec?.value as string;
      const tr5 = { id: "tr5", type: "message", message: { role: "toolResult", toolCallId: "c5", toolName: "codemode", details: { pageIds: rA1618.pageIds, postBarrier: rA1618.postBarrier } } };
      pushEntry(tr5);
      await ctrl.handleTurnEnd(["tr5"], makeCtx(), "a5");
      const bs5 = { id: "bs5", type: "branch_summary", parentId: null, fromId: "tr5", summary: "seg-check", details: { kind: "acm_graft", preserveVm: false } };
      const cm5 = { id: "cm5", type: "custom_message", parentId: "bs5", customType: "acm:post_barrier", content: rA1618.postBarrier!.text, details: { pageIds: rA1618.postBarrier!.pageIds } };
      allEntries.push(bs5, cm5);

      // A17: On OLD branch (without cm5), postPageId must NOT be visible!
      pushEntry({ id: "a6", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c6", name: "codemode" }] } });
      const rOldBranchPage = await ctrl.executeCodemodeCall(
        "c6",
        `
          const listed = (await page.list()).map((p) => p.id);
          let errCode = null;
          try { await page(${JSON.stringify(postPageId)}); } catch (e) { errCode = e.code; }
          return { listed, errCode };
        `,
        undefined,
        makeCtx(),
      );
      expect(rOldBranchPage.ok, rOldBranchPage.text).toBe(true);
      expect((rOldBranchPage.cellExec?.value as { listed: string[] }).listed).not.toContain(postPageId);
      expect((rOldBranchPage.cellExec?.value as { errCode: string }).errCode).toBe("ENOENT");

      // A17: On NEW branch AFTER context_edit(null) hides cm5, postPageId must also NOT be visible!
      activeBranch = [
        bs5,
        cm5,
        { id: "ce5", type: "context_edit", parentId: "cm5", targetId: "cm5", replacement: null },
        { id: "a7", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c7", name: "codemode" }] } },
      ];
      const rRedactedPost = await ctrl.executeCodemodeCall(
        "c7",
        `
          const listed = (await page.list()).map((p) => p.id);
          let errCode = null;
          try { await page(${JSON.stringify(postPageId)}); } catch (e) { errCode = e.code; }
          return { listed, errCode };
        `,
        undefined,
        makeCtx(),
      );
      expect(rRedactedPost.ok, rRedactedPost.text).toBe(true);
      expect((rRedactedPost.cellExec?.value as { listed: string[] }).listed).not.toContain(postPageId);
      expect((rRedactedPost.cellExec?.value as { errCode: string }).errCode).toBe("ENOENT");
    } finally {
      await ctrl.shutdown();
    }
  });

  test("review regression A25: barrier checkpoint anchors on new branch (post_barrier/summary), never old toolResult, so cold restart on old branch does not resurrect post-barrier heap", async () => {
    const baseDir = makeTempDir("pi-cm-barrier-a25-");
    const cwd = makeTempDir("pi-cm-barrier-a25-cwd-");
    const keyStore = makeMemoryKeyStore();
    const pi = { appendEntry() {}, sendMessage() {} } as unknown as ExtensionAPI;
    const adapters = parseToolAdapters([
      { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier", positionalArgs: ["to", "payload"] },
    ]);
    const config = resolveCodemodeConfig(
      { codemode: { baseDir, snapshots: "on", toolAdapters: adapters } },
      { PI_CODEMODE_BASE_DIR: baseDir },
    );

    const allEntries: Array<Record<string, unknown>> = [];
    let activeBranch: Array<Record<string, unknown>> = [];
    const makeCtx = () =>
      ({
        cwd,
        sessionManager: {
          getSessionId: () => "sess-barrier-a25",
          getLeafId: () => (activeBranch.at(-1)?.id as string | undefined) ?? "root",
          getBranch: () => activeBranch,
          getEntries: () => allEntries,
        },
        tools: [
          { name: "acm_graft", description: "Graft", parameters: { type: "object", properties: { to: { type: "string" }, payload: { type: "string" }, preserveVm: { type: "boolean" } } } },
        ],
        async executeTool(name: string, args: unknown) {
          if (name === "acm_graft") {
            const rec = (args ?? {}) as Record<string, unknown>;
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: `Graft staged -> ${String(rec.to ?? "root")}` }],
                details: { preserveVm: rec.preserveVm === true },
              },
            };
          }
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "ok" }] } };
        },
      }) as unknown as ExtensionToolContext;

    const ctrl1 = new SessionController(pi, config, { keyStore });
    let oldBranch: Array<Record<string, unknown>> = [];
    let newBranch: Array<Record<string, unknown>> = [];
    try {
      const a1 = { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } };
      allEntries.push(a1);
      activeBranch = [a1];
      const r1 = await ctrl1.executeCodemodeCall(
        "c1",
        `
          const preOnly = "old-branch-val";
          await acm.graft("root", "a25 handoff");
          const newBranchOnly = "fresh-on-new";
          return "NEW_POST_OUT";
        `,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      const tr1 = {
        id: "tr1",
        type: "message",
        message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", details: { postBarrier: r1.postBarrier } },
      };
      allEntries.push(tr1);
      oldBranch = [a1, tr1];
      activeBranch = [...oldBranch];

      // Simulate pi-codemode turn_end running BEFORE pi-context appends branch_summary + acm:post_barrier!
      await ctrl1.handleTurnEnd(["tr1"], makeCtx(), "a1");
      const bs1 = { id: "bs1", type: "branch_summary", parentId: null, fromId: "tr1", summary: "a25 handoff", details: { kind: "acm_graft", preserveVm: false } };
      const cm1 = { id: "cm1", type: "custom_message", parentId: "bs1", customType: "acm:post_barrier", content: r1.postBarrier!.text, details: {} };
      allEntries.push(bs1, cm1);
      newBranch = [bs1, cm1];
      activeBranch = [...newBranch];
      await ctrl1.handleAgentSettled();
    } finally {
      await ctrl1.shutdown();
    }

    // Cold restart 1: on NEW branch -> MUST restore newBranchOnly from cm1 anchor!
    const ctrlNew = new SessionController(pi, config, { keyStore });
    try {
      const a2 = { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } };
      activeBranch = [...newBranch, a2];
      const rNew = await ctrlNew.executeCodemodeCall("c2", `return typeof newBranchOnly === "string" ? newBranchOnly : null;`, undefined, makeCtx());
      expect(rNew.ok, rNew.text).toBe(true);
      expect(rNew.cellExec?.value).toBe("fresh-on-new");
    } finally {
      await ctrlNew.shutdown();
    }

    // Cold restart 2: returning to OLD branch (tr1) -> MUST NOT restore newBranchOnly!
    const ctrlOld = new SessionController(pi, config, { keyStore });
    try {
      const a3 = { id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } };
      activeBranch = [...oldBranch, a3];
      const rOld = await ctrlOld.executeCodemodeCall("c3", `return typeof newBranchOnly === "string" ? newBranchOnly : null;`, undefined, makeCtx());
      expect(rOld.ok, rOld.text).toBe(true);
      expect(rOld.cellExec?.value).toBe(null);
    } finally {
      await ctrlOld.shutdown();
    }
  });

  test("round-2 regressions: strict JS hoisting/TDZ/globalThis/closures (A11-A13), exact source locs (A14/INC1), tail dedup (A18), modify seg (A22), sibling batch cold restore (A24)", async () => {
    const baseDir = makeTempDir("pi-cm-barrier-r2-");
    const cwd = makeTempDir("pi-cm-barrier-r2-cwd-");
    const keyStore = makeMemoryKeyStore();
    const pi = {
      appendEntry() {},
      sendMessage() {},
      getAllTools: () => [],
      getActiveTools: () => ["codemode"],
      setActiveTools: () => {},
      on: () => {},
      registerTool: () => {},
    } as unknown as ExtensionAPI;
    const adapters = parseToolAdapters([ACM_BARRIER_ADAPTER]);
    const config = resolveCodemodeConfig(
      { codemode: { baseDir, snapshots: "on", toolAdapters: adapters } },
      { PI_CODEMODE_BASE_DIR: baseDir },
    );

    const allEntries: Array<Record<string, unknown>> = [];
    let activeBranch: Array<Record<string, unknown>> = [];
    let failNextGraft = false;
    const makeCtx = () =>
      ({
        cwd,
        sessionManager: {
          getSessionId: () => "sess-barrier-r2",
          getLeafId: () => (activeBranch.at(-1)?.id as string | undefined) ?? "root",
          getBranch: () => activeBranch,
          getEntries: () => allEntries,
        },
        tools: [
          {
            name: "acm_graft",
            description: "Graft",
            parameters: {
              type: "object",
              properties: { to: { type: "string" }, payload: { type: "string" }, preserveVm: { type: "boolean" } },
            },
          },
          { name: "bash", description: "Bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
          { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } },
          {
            name: "write",
            description: "Write",
            parameters: {
              type: "object",
              properties: { path: { type: "string" }, content: { type: "string" }, expectedHash: { type: "string" } },
            },
          },
        ],
        async executeTool(name: string, args: unknown) {
          const rec = (args ?? {}) as Record<string, unknown>;
          if (name === "acm_graft") {
            if (failNextGraft) {
              return { isError: true, durationMs: 1, result: { content: [{ type: "text", text: "TARGET_NOT_FOUND: L9999" }] } };
            }
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: `Graft staged -> ${String(rec.to ?? "root")}` }],
                details: { preserveVm: rec.preserveVm === true },
              },
            };
          }
          if (name === "bash") {
            await new Promise((r) => setTimeout(r, 40));
            return {
              isError: false,
              durationMs: 40,
              result: { content: [{ type: "text", text: "ONLY_BASH_TAIL" }], details: { exitCode: 0 } },
            };
          }
          if (name === "read") {
            const full = join(cwd, String(rec.path ?? ""));
            await new Promise((r) => setTimeout(r, 25));
            const content = readFileSync(full, "utf8");
            return {
              isError: false,
              durationMs: 25,
              result: { content: [{ type: "text", text: content }], details: { content } },
            };
          }
          if (name === "write") {
            const full = join(cwd, String(rec.path ?? ""));
            writeFileSync(full, String(rec.content ?? ""), "utf8");
            return {
              isError: false,
              durationMs: 1,
              result: { content: [{ type: "text", text: `wrote ${String(rec.path)}` }], details: { path: full } },
            };
          }
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "ok" }] } };
        },
      }) as unknown as ExtensionToolContext;

    const push = (e: Record<string, unknown>) => {
      allEntries.push(e);
      activeBranch.push(e);
    };

    const ctrl = new SessionController(pi, config, { keyStore });

    let siblingNewBranch: Array<Record<string, unknown>> = [];
    try {
      // A11: function hoisting, var hoisting, duplicate var, let/const TDZ, and post-barrier function hoisting (INC2)
      push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      expect((await ctrl.executeCodemodeCall("c1", "return f(); function f(){ return 4; }", undefined, makeCtx())).cellExec?.value).toBe(4);
      push({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      expect((await ctrl.executeCodemodeCall("c2", "return v === undefined; var v = 10;", undefined, makeCtx())).cellExec?.value).toBe(true);
      push({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } });
      expect((await ctrl.executeCodemodeCall("c3", "var n = 3; var n; return n;", undefined, makeCtx())).cellExec?.value).toBe(3);
      push({ id: "a4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c4", name: "codemode" }] } });
      const rLetTdz = await ctrl.executeCodemodeCall("c4", "typeof lx; let lx = 1; return 'no TDZ';", undefined, makeCtx());
      expect(rLetTdz.ok).toBe(false);
      expect(rLetTdz.text).toContain("ReferenceError");
      push({ id: "a5", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c5", name: "codemode" }] } });
      const rConstTdz = await ctrl.executeCodemodeCall("c5", "typeof cx; const cx = 2; return 'no TDZ';", undefined, makeCtx());
      expect(rConstTdz.ok).toBe(false);
      expect(rConstTdz.text).toContain("ReferenceError");

      // A12: top-level lexical binding separate from user globalThis property
      push({ id: "a6", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c6", name: "codemode" }] } });
      const rA12a = await ctrl.executeCodemodeCall("c6", `globalThis.label = "global"; const label = "local"; return [label, globalThis.label];`, undefined, makeCtx());
      expect(rA12a.cellExec?.value).toEqual(["local", "global"]);
      push({ id: "a7", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c7", name: "codemode" }] } });
      const rA12b = await ctrl.executeCodemodeCall("c7", `return [label, globalThis.label];`, undefined, makeCtx());
      expect(rA12b.cellExec?.value).toEqual(["local", "global"]);

      // A13: copy-in/copy-out closure capture isolates scalar reassignment while preserving shared object refs
      push({ id: "a8", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c8", name: "codemode" }] } });
      await ctrl.executeCodemodeCall("c8", `let cnt = 1; const oldFn = () => cnt; const box = { x: 1 }; const fromBox = () => box.x; return [oldFn(), fromBox()];`, undefined, makeCtx());
      push({ id: "a9", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c9", name: "codemode" }] } });
      const rA13 = await ctrl.executeCodemodeCall("c9", `cnt = 7; box.x = 8; return [cnt, oldFn(), box.x, fromBox()];`, undefined, makeCtx());
      expect(rA13.cellExec?.value).toEqual([7, 1, 8, 8]);

      // A14 (+INC1): multiline declaration keeps exact line/col; single-line post-barrier error keeps exact col; failed barrier preserves call site
      push({ id: "a10", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c10", name: "codemode" }] } });
      const rMulti = await ctrl.executeCodemodeCall("c10", `const\n  ml = 1;\ntext(ml);\nthrow Error("BAD_LINE");`, undefined, makeCtx());
      expect(rMulti.ok).toBe(false);
      expect(rMulti.text).toContain("(cell line 4:7)");

      push({ id: "a11", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c11", name: "codemode" }] } });
      const inc1Code = `const before=31; await acm.graft("root","first"); const after=55; throw Error("after-crossing");`;
      const rInc1 = await ctrl.executeCodemodeCall("c11", inc1Code, undefined, makeCtx());
      expect(rInc1.ok).toBe(true);
      expect(rInc1.postBarrier?.ok).toBe(false);
      expect(rInc1.postBarrier?.text).toContain(`(cell line 1:${inc1Code.indexOf("Error") + 1})`);

      push({ id: "a12", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c12", name: "codemode" }] } });
      failNextGraft = true;
      const rFailBar = await ctrl.executeCodemodeCall("c12", `const x = 1;\ntext(x);\ntext("pre");\nawait acm.graft("L9999","bad");`, undefined, makeCtx());
      failNextGraft = false;
      expect(rFailBar.ok).toBe(false);
      expect(rFailBar.text).toContain("TARGET_NOT_FOUND");
      expect(rFailBar.text).toMatch(/\(cell line 4:\d+\)/);

      // A11 (INC2): post-barrier hoisted function declaration executes and publishes cleanly
      push({ id: "a13", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c13", name: "codemode" }] } });
      const rInc2 = await ctrl.executeCodemodeCall("c13", `await acm.graft("root","inc2");\nconst scaled = scaleReading(7);\nfunction scaleReading(x){ return x * 6; }\nreturn scaled;`, undefined, makeCtx());
      expect(rInc2.ok, rInc2.text).toBe(true);
      expect(rInc2.postBarrier?.ok).toBe(true);
      expect(rInc2.cellExec?.value).toBe(42);

      // A18: bare trailing tools.acm_graft deduplicated; tail-awaited slower bash after concurrent graft is NOT suppressed
      push({ id: "a14", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c14", name: "codemode" }] } });
      const rBare = await ctrl.executeCodemodeCall("c14", `tools.acm_graft({ to: "root", payload: "bare" });`, undefined, makeCtx());
      expect(rBare.ok, rBare.text).toBe(true);
      expect(rBare.postBarrier?.hasContent).toBe(false);

      push({ id: "a15", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c15", name: "codemode" }] } });
      const rOther = await ctrl.executeCodemodeCall("c15", `const p = acm.graft("root","other");\nawait tools.bash({ command: "echo hi" });`, undefined, makeCtx());
      expect(rOther.ok, rOther.text).toBe(true);
      expect(rOther.postBarrier?.hasContent).toBe(true);
      expect(rOther.postBarrier?.text).toContain("ONLY_BASH_TAIL");

      // A24: sibling toolResult as departed leaf (branch_summary.fromId === sibling) anchors & cold-restores barrier checkpoint
      const a16 = {
        id: "a16",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c16", name: "codemode" },
            { type: "toolCall", id: "c16_sib", name: "codemode" },
          ],
        },
      };
      push(a16);
      const rSibCross = await ctrl.executeCodemodeCall(
        "c16",
        `await acm.graft("root", "sib-handoff");\nconst postOnly = { answer: 73 };\ntext("MARK73");`,
        undefined,
        makeCtx(),
      );
      expect(rSibCross.ok, rSibCross.text).toBe(true);
      const rSibLatched = await ctrl.executeCodemodeCall("c16_sib", `return "SKIP";`, undefined, makeCtx());
      expect(rSibLatched.skippedByLatch).toBe(true);
      const tr16 = {
        id: "tr16",
        type: "message",
        parentId: "a16",
        message: { role: "toolResult", toolCallId: "c16", toolName: "codemode", details: { postBarrier: rSibCross.postBarrier } },
      };
      const tr16Sib = {
        id: "tr16_sib",
        type: "message",
        parentId: "tr16",
        message: { role: "toolResult", toolCallId: "c16_sib", toolName: "codemode", details: { skippedByLatch: true } },
      };
      push(tr16);
      push(tr16Sib);
      await ctrl.handleTurnEnd(["tr16", "tr16_sib"], makeCtx(), "a16");
      const bs16 = {
        id: "bs16",
        type: "branch_summary",
        parentId: null,
        fromId: "tr16_sib",
        summary: "sib-handoff",
        details: { kind: "acm_graft", preserveVm: false },
      };
      const cm16 = {
        id: "cm16",
        type: "custom_message",
        parentId: "bs16",
        customType: "acm:post_barrier",
        content: rSibCross.postBarrier!.text,
        details: {},
      };
      allEntries.push(bs16, cm16);
      siblingNewBranch = [bs16, cm16];
      activeBranch = [...siblingNewBranch];
      await ctrl.handleAgentSettled();
    } finally {
      await ctrl.shutdown();
    }

    // Cold restart on siblingNewBranch MUST restore postOnly.answer === 73 even though bs16.fromId === tr16_sib!
    const ctrlReopen = new SessionController(pi, config, { keyStore });
    try {
      const a17 = { id: "a17", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c17", name: "codemode" }] } };
      activeBranch = [...siblingNewBranch, a17];
      const rReopen = await ctrlReopen.executeCodemodeCall("c17", `return typeof postOnly === "object" ? postOnly.answer : null;`, undefined, makeCtx());
      expect(rReopen.ok, rReopen.text).toBe(true);
      expect(rReopen.cellExec?.value).toBe(73);
    } finally {
      await ctrlReopen.shutdown();
    }
  });

  test("round-2 regression A22: concurrent modify() + acm.graft() attributes manifest write/fact/ledger to pre-barrier", async () => {
    const cwd = makeTempDir("pi-cm-barrier-a22-");
    writeFileSync(join(cwd, "manifest.txt"), "release=old\n", "utf8");
    const vm = new VmClient();
    const jobDir = makeTempDir("pi-cm-barrier-a22-jobs-");
    const runner = new CellRunner({
      sessionId: "sess-barrier-a22",
      branchId: "root",
      cwd,
      vm,
      undoStore: new UndoStore({ storageMode: "memory" }),
      jobManager: new JobManager({ runDir: join(jobDir, "run"), receiptDir: join(jobDir, "rcpt") }),
      sessionKvStore: new Map<string, unknown>(),
      batchLatch: new AssistantBatchLatch(),
      toolAdapters: [ACM_BARRIER_ADAPTER],
      getCatalogSnapshot: () => ({
        callable: [
          { name: "acm_graft", description: "Graft", parameters: { type: "object", properties: { to: { type: "string" }, payload: { type: "string" } } } },
          { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } },
          { name: "write", description: "Write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } },
        ],
        toolAdapters: [ACM_BARRIER_ADAPTER],
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      onTerminalControl: async () => ({ text: "", isError: false }),
      nestedTools: {
        isOwnFileOverrideActive: () => true,
        getToolSchema: () => undefined,
        getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
        async executeTool(name, args) {
          const rec = (args ?? {}) as Record<string, unknown>;
          if (name === "acm_graft") {
            return { text: "Graft staged -> root", isError: false, details: { preserveVm: false } };
          }
          if (name === "read") {
            // Delay pre-read slightly so acm_graft crosses before modify_commit writes.
            await new Promise((r) => setTimeout(r, 30));
            const content = readFileSync(join(cwd, String(rec.path ?? "")), "utf8");
            return { text: content, isError: false, structuredContent: { content } };
          }
          if (name === "write") {
            const full = join(cwd, String(rec.path ?? ""));
            writeFileSync(full, String(rec.content ?? ""), "utf8");
            return { text: `wrote ${String(rec.path)}`, isError: false, structuredContent: { path: full } };
          }
          return { text: "ok", isError: false };
        },
      },
    });
    try {
      const res = await runner.run({
        toolCallId: "tc-a22",
        assistantEntryId: "a-a22",
        source: `
          await Promise.all([
            modify("manifest.txt", (s) => s.replace("old", "ready")),
            acm.graft("root", "rotate"),
          ]);
          await write("target-note.txt", "published");
        `,
      });
      expect(res.ok, res.text).toBe(true);
      expect(readFileSync(join(cwd, "manifest.txt"), "utf8")).toBe("release=ready\n");
      expect(readFileSync(join(cwd, "target-note.txt"), "utf8")).toBe("published");
      expect(res.facts?.files).toEqual([join(cwd, "manifest.txt")]);
      expect(res.verifiedEffects?.writes.map((w) => w.path)).toEqual([join(cwd, "manifest.txt")]);
      expect(res.postBarrier?.verifiedEffects?.writes.map((w) => w.path)).toEqual([join(cwd, "target-note.txt")]);
    } finally {
      await vm.dispose();
    }
  });

  test("CM-044: Promise.all([write/edit, acm.graft]) attributes pre-barrier file calls to initiating segment even when preimage read spans barrier", async () => {
    const cwd = makeTempDir("pi-cm-barrier-cm044-");
    const jobDir = makeTempDir("pi-cm-barrier-cm044-jobs-");
    writeFileSync(join(cwd, "generated-report.txt"), "old-report\n", "utf8");
    writeFileSync(join(cwd, "edited-report.txt"), "status=draft\n", "utf8");
    const vm = new VmClient();
    const runner = new CellRunner({
      sessionId: "sess-barrier-cm044",
      branchId: "root",
      cwd,
      vm,
      undoStore: new UndoStore({ storageMode: "memory" }),
      jobManager: new JobManager({ runDir: join(jobDir, "run"), receiptDir: join(jobDir, "rcpt") }),
      sessionKvStore: new Map<string, unknown>(),
      batchLatch: new AssistantBatchLatch(),
      toolAdapters: [ACM_BARRIER_ADAPTER],
      getCatalogSnapshot: () => ({
        callable: [
          { name: "acm_graft", description: "Graft", parameters: { type: "object", properties: { to: { type: "string" }, payload: { type: "string" } } } },
          { name: "write", description: "Write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, expectedHash: { type: "string" } } } },
          { name: "edit", description: "Edit", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, expectedHash: { type: "string" } } } },
        ],
        toolAdapters: [ACM_BARRIER_ADAPTER],
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      onTerminalControl: async () => ({ text: "", isError: false }),
      nestedTools: {
        isOwnFileOverrideActive: (name) => name === "write" || name === "edit",
        getToolSchema: () => undefined,
        getValidationHooks: (name) => ({ exists: name === "acm_graft" || name === "write" || name === "edit", validateArguments: () => ({ valid: true }) }),
        executeTool: async (name, args) => {
          const rec = (args ?? {}) as Record<string, unknown>;
          if (name === "acm_graft") {
            return { text: "Graft staged -> root", isError: false, details: { preserveVm: false, targetId: null } };
          }
          if (name === "write" || name === "edit") {
            const full = join(cwd, String(rec.path ?? ""));
            writeFileSync(full, String(rec.content ?? ""), "utf8");
            return { text: `${name} ${String(rec.path)}`, isError: false, structuredContent: { path: full } };
          }
          return { text: "ok", isError: false };
        },
      },
    });
    try {
      const res = await runner.run({
        toolCallId: "tc-cm044",
        assistantEntryId: "a-cm044",
        source: `
          await Promise.all([
            write("generated-report.txt", "new-report\\n"),
            edit("edited-report.txt", "draft", "final"),
            acm.graft("root", "rotate"),
          ]);
          await write("target-note.txt", "post-only\\n");
        `,
      });
      expect(res.ok, res.text).toBe(true);
      expect(readFileSync(join(cwd, "generated-report.txt"), "utf8")).toBe("new-report\n");
      expect(readFileSync(join(cwd, "edited-report.txt"), "utf8")).toBe("status=final\n");
      expect(readFileSync(join(cwd, "target-note.txt"), "utf8")).toBe("post-only\n");
      expect(res.verifiedEffects?.writes.map((w) => w.path).sort()).toEqual([
        join(cwd, "edited-report.txt"),
        join(cwd, "generated-report.txt"),
      ]);
      expect(res.postBarrier?.verifiedEffects?.writes.map((w) => w.path)).toEqual([join(cwd, "target-note.txt")]);
      expect(res.ledger.map((e) => e.toolName).sort()).toEqual(["acm_graft", "edit", "write"]);
      expect(res.postBarrier?.text).toContain("target-note.txt");
      expect(res.postBarrier?.text).not.toContain("generated-report.txt");
      expect(res.postBarrier?.text).not.toContain("edited-report.txt");
    } finally {
      await vm.dispose();
    }
  });

  test("round-3 regression A6: parameter defaults resolve against full parameter scope", async () => {
    const cwd = makeTempDir("pi-cm-barrier-param-");
    const jobDir = makeTempDir("pi-cm-barrier-param-jobs-");
    const vm = new VmClient();
    const runner = new CellRunner({
      sessionId: "sess-barrier-param",
      branchId: "root",
      cwd,
      vm,
      undoStore: new UndoStore({ storageMode: "memory" }),
      jobManager: new JobManager({ runDir: join(jobDir, "run"), receiptDir: join(jobDir, "rcpt") }),
      sessionKvStore: new Map<string, unknown>(),
      batchLatch: new AssistantBatchLatch(),
      toolAdapters: [ACM_BARRIER_ADAPTER],
      getCatalogSnapshot: () => ({
        callable: [
          { name: "acm_graft", description: "Graft", parameters: { type: "object", properties: { to: { type: "string" }, payload: { type: "string" } } } },
        ],
        toolAdapters: [ACM_BARRIER_ADAPTER],
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      onTerminalControl: async () => ({ text: "", isError: false }),
      nestedTools: {
        isOwnFileOverrideActive: () => false,
        getToolSchema: () => undefined,
        getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
        async executeTool() {
          return { text: "Graft staged -> root", isError: false, details: { preserveVm: false } };
        },
      },
    });
    try {
      const res = await runner.run({
        toolCallId: "tc-param",
        assistantEntryId: "a-param",
        source: `
          let x = 9;
          const currency = "USD";
          const limit = 50;

          function pickTdz(v = x, x = 2) { return v; }
          function pickDeferred(readX = () => x, x = 2) { return readX(); }
          function quote({ currency = "EUR", fmt = (n) => n + " " + currency } = {}) { return fmt(10); }
          function selfDefault(limit = limit) { return limit; }

          let tdzErr = "";
          try { pickTdz(); } catch (e) { tdzErr = e.name; }
          let selfErr = "";
          try { selfDefault(); } catch (e) { selfErr = e.name; }

          return {
            tdzErr,
            deferred: pickDeferred(),
            quoted: quote({ currency: "JPY" }),
            selfErr,
          };
        `,
      });
      expect(res.ok, res.text).toBe(true);
      expect(res.cellExec?.value).toEqual({
        tdzErr: "ReferenceError",
        deferred: 2,
        quoted: "10 JPY",
        selfErr: "ReferenceError",
      });
    } finally {
      await vm.dispose();
    }
  });

  test("round-3 regression A18: parenthesized tail await on barrier graft executes and deduplicates receipt", async () => {
    const cwd = makeTempDir("pi-cm-barrier-a18-");
    const jobDir = makeTempDir("pi-cm-barrier-a18-jobs-");
    const vm = new VmClient();
    const runner = new CellRunner({
      sessionId: "sess-barrier-a18",
      branchId: "root",
      cwd,
      vm,
      undoStore: new UndoStore({ storageMode: "memory" }),
      jobManager: new JobManager({ runDir: join(jobDir, "run"), receiptDir: join(jobDir, "rcpt") }),
      sessionKvStore: new Map<string, unknown>(),
      batchLatch: new AssistantBatchLatch(),
      toolAdapters: [ACM_BARRIER_ADAPTER],
      getCatalogSnapshot: () => ({
        callable: [
          { name: "acm_graft", description: "Graft", parameters: { type: "object", properties: { to: { type: "string" }, payload: { type: "string" } } } },
        ],
        toolAdapters: [ACM_BARRIER_ADAPTER],
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      onTerminalControl: async () => ({ text: "", isError: false }),
      nestedTools: {
        isOwnFileOverrideActive: () => false,
        getToolSchema: () => undefined,
        getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
        async executeTool() {
          return { text: "Graft staged -> root", isError: false, details: { preserveVm: false } };
        },
      },
    });
    try {
      for (const [idx, src] of [
        'await (acm.graft("root", "quiet"));',
        '(await acm.graft("root", "quiet"));',
        '(await (acm.graft("root", "quiet")));',
      ].entries()) {
        const res = await runner.run({
          toolCallId: `tc-a18-${idx}`,
          assistantEntryId: `a-a18-${idx}`,
          source: src,
        });
        expect(res.ok, `${src}: ${res.text}`).toBe(true);
        expect(res.postBarrier?.ok, src).toBe(true);
        expect(res.postBarrier?.hasContent, src).toBe(false);
      }
    } finally {
      await vm.dispose();
    }
  });

  test("barrier graft hands off active pre-barrier and post-barrier jobs while keeping finished history and /tree branches isolated", async () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir("pi-cm-barrier-jobs-");
    const mockT3Bin = join(dir, "mock-t3.sh");
    writeFileSync(mockT3Bin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(mockT3Bin, 0o755);

    const makeExtHarness = (opts: { t3ColdWake: boolean }) => {
      const tools = new Map<string, any>();
      const handlers = new Map<string, Array<(...a: any[]) => any>>();
      const sentMessages: Array<{ msg: any; opts: any }> = [];
      let allEntries: Array<Record<string, unknown>> = [];
      let activeBranch: Array<Record<string, unknown>> = [];
      const branchesById = new Map<string, Array<Record<string, unknown>>>();

      const recordBranch = (leafId: string, branch: Array<Record<string, unknown>>) => {
        branchesById.set(leafId, [...branch]);
      };

      const pi = {
        registerTool(def: any) {
          tools.set(def.name, def);
        },
        on(event: string, fn: (...a: any[]) => any) {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        appendEntry() {},
        getAllTools() {
          return [...tools.values(), { name: "acm_graft", description: "Graft" }];
        },
        getActiveTools() {
          return [...tools.keys(), "acm_graft"];
        },
        setActiveTools() {},
        sendMessage(msg: any, sendOpts: any) {
          sentMessages.push({ msg, opts: sendOpts });
        },
      } as unknown as ExtensionAPI;

      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: dir,
        ...(opts.t3ColdWake
          ? {
              T3_MCP_URL: "http://127.0.0.1:9999/mcp",
              T3CODE_THREAD_ID: "mcp:barrier-thread",
              PI_CODEMODE_T3_COLD_WAKE: "true",
              PI_CODEMODE_T3_BIN: mockT3Bin,
            }
          : {}),
      };
      const ext = createPiCodemodeExtension({
        settings: {
          codemode: {
            snapshots: "off",
            baseDir: join(dir, opts.t3ColdWake ? "cm-cold" : "cm-hot"),
            jobRunDir: join(dir, opts.t3ColdWake ? "run-cold" : "run-hot"),
            toolAdapters: [ACM_BARRIER_ADAPTER],
            t3ColdWake: opts.t3ColdWake,
            ...(opts.t3ColdWake ? { t3BinPath: mockT3Bin } : {}),
          },
        },
        env,
      });
      const { controller } = ext(pi);

      const makeCtx = (): ExtensionToolContext =>
        ({
          cwd: dir,
          sessionManager: {
            getSessionId: () => (opts.t3ColdWake ? "sess-barrier-cold" : "sess-barrier-hot"),
            getLeafId: () => (activeBranch.at(-1)?.id as string | undefined) ?? null,
            getBranch: (id?: string) => (id ? (branchesById.get(id) ?? []) : [...activeBranch]),
            getEntries: () => [...allEntries],
          },
          tools: [...tools.values(), { name: "acm_graft", description: "Graft" }],
          async executeTool(name: string, args: unknown) {
            if (name === "acm_graft") {
              return {
                result: {
                  content: [{ type: "text", text: "Graft staged -> root" }],
                  details: { preserveVm: false, targetId: null },
                },
                isError: false,
              };
            }
            const t = tools.get(name);
            if (!t) throw new Error(`unknown tool ${name}`);
            try {
              const out = await t.execute(`nested-${name}-${Date.now()}`, args, undefined, undefined, makeCtx());
              return { result: out, isError: Boolean(out?.isError) };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              const details = err && typeof err === "object" ? { ...(err as Record<string, unknown>) } : undefined;
              return { result: { content: [{ type: "text", text: msg }], ...(details ? { details } : {}) }, isError: true, durationMs: 1 };
            }
          },
        }) as unknown as ExtensionToolContext;

      const emit = async (eventName: string, payload: unknown) => {
        const results: unknown[] = [];
        for (const fn of handlers.get(eventName) ?? []) {
          results.push(await fn(payload, makeCtx()));
        }
        return results;
      };

      const pushEntry = (entry: Record<string, unknown>) => {
        allEntries.push(entry);
        activeBranch.push(entry);
        recordBranch(String(entry.id), activeBranch);
      };

      const commitGraftToRoot = (fromId: string, bsId: string, pbId: string) => {
        const bs = { id: bsId, type: "branch_summary", parentId: null, fromId, summary: "grafted", details: { kind: "acm_graft", preserveVm: false } };
        const pb = { id: pbId, type: "custom_message", customType: "acm:post_barrier", parentId: bsId, content: "post" };
        allEntries.push(bs, pb);
        activeBranch = [bs, pb];
        recordBranch(bsId, [bs]);
        recordBranch(pbId, activeBranch);
      };

      const commitGraftToTarget = (targetId: string, fromId: string, bsId: string, pbId: string) => {
        const targetPrefix = [...(branchesById.get(targetId) ?? [])];
        const bs = { id: bsId, type: "branch_summary", parentId: targetId, fromId, summary: "grafted", details: { kind: "acm_graft", preserveVm: false } };
        const pb = { id: pbId, type: "custom_message", customType: "acm:post_barrier", parentId: bsId, content: "post" };
        allEntries.push(bs, pb);
        recordBranch(bsId, [...targetPrefix, bs]);
        activeBranch = [...targetPrefix, bs, pb];
        recordBranch(pbId, activeBranch);
      };

      const switchTreeBranch = (leafId: string) => {
        const target = branchesById.get(leafId);
        if (!target) throw new Error(`unknown branch leaf ${leafId}`);
        activeBranch = [...target];
      };

      return {
        controller,
        codemode: tools.get("codemode")!,
        sentMessages,
        makeCtx,
        emit,
        pushEntry,
        commitGraftToRoot,
        commitGraftToTarget,
        switchTreeBranch,
        getBranchId: () => (activeBranch.at(-1)?.id as string | undefined) ?? "root",
      };
    };

    const waitUntil = async (pred: () => boolean, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(pred()).toBe(true);
    };

    // --- Part 1: Hot wakeups + running pre/post job handoff + finished pre-job isolation (Order A: pi-codemode turn_end before pi-context commit) ---
    const hot = makeExtHarness({ t3ColdWake: false });
    try {
      await hot.emit("session_start", { reason: "new" });
      hot.pushEntry({ id: "u1", type: "message", message: { role: "user", content: [] } });
      hot.pushEntry({ id: "a0", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c0", name: "codemode" }] } });
      const r0 = await hot.codemode.execute(
        "c0",
        {
          code: `
            const prevWake = await $("sleep 0.5 && echo PREV_TURN_PRE_WAKE").background({ wake: true });
            const prevDone = await $("echo PREV_DONE");
            return { prevWakeId: prevWake.jobId, prevDoneId: prevDone.jobId };
          `,
        },
        undefined,
        undefined,
        hot.makeCtx(),
      );
      expect(r0.isError, r0.content[0].text).toBe(false);
      const prevIds = JSON.parse(r0.content[0].text.split("\n\nEffect ledger:")[0]) as { prevWakeId: string; prevDoneId: string };
      hot.pushEntry({ id: "tr0", type: "message", message: { role: "toolResult", toolCallId: "c0", toolName: "codemode", details: r0.details } });
      await hot.emit("turn_end", { toolResultEntryIds: ["tr0"], messageEntryId: "a0", outcome: "completed", toolResults: [{ isError: false }] });

      hot.pushEntry({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });

      const r1 = await hot.codemode.execute(
        "c1",
        {
          code: `
            return await (async () => {
              const pre = await $("echo PRE_LIVE && sleep 5").background({ wake: false });
              const preInCellWake = await $("sleep 0.08 && echo PRE_IN_CELL_WAKE").background({ wake: true });
              text("PRE_JOB=" + pre.jobId + " PRE_IN_CELL=" + preInCellWake.jobId);
              const preSpanP = $("echo PRE_SPAN && sleep 5").waitFor(300).then((r) => r);
              await sleep(40);
              await acm.graft("root", "switch branch");
              const postRaw = await tools.bash({ command: "echo POST_RAW && sleep 5", mode: "job", waitForMs: 50 });
              let postFailId = "";
              try {
                await $("echo POST_FAIL && exit 7");
              } catch (e) {
                postFailId = e.jobId ?? "";
              }
              const preSpan = await preSpanP;
              const postCtrl = await $("echo POST_LIVE && sleep 5").background({ wake: false });
              const postWake = await $("sleep 0.35 && echo POST_HOT_WAKE").background({ wake: true });
              const postFastWake = await $("echo POST_FAST_WAKE").background({ wake: true });
              await sleep(160);
              return { preSpanId: preSpan.jobId, postRawId: postRaw.jobId, postFailId, postCtrlId: postCtrl.jobId, postWakeId: postWake.jobId, postFastWakeId: postFastWake.jobId };
            })();
          `,
        },
        undefined,
        undefined,
        hot.makeCtx(),
      );
      expect(r1.isError).toBe(false);
      expect(r1.details.postBarrier.ok, r1.details.postBarrier.text).toBe(true);
      const preMatch = /PRE_JOB=([a-f0-9]+)\s+PRE_IN_CELL=([a-f0-9]+)/.exec(r1.content[0].text as string);
      expect(preMatch).not.toBeNull();
      const postText = r1.details.postBarrier.text as string;
      const postIds = JSON.parse(postText.split("\n\n")[0]!) as {
        preSpanId: string;
        postRawId: string;
        postFailId: string;
        postCtrlId: string;
        postWakeId: string;
        postFastWakeId: string;
      };
      const ids = {
        prevWakeId: prevIds.prevWakeId,
        prevDoneId: prevIds.prevDoneId,
        preId: preMatch![1]!,
        preInCellWakeId: preMatch![2]!,
        ...postIds,
      };

      // Regression check: barrier cell must NOT flush wakeups before the graft commits
      expect(hot.sentMessages.some((m) => m.msg.details?.jobId === ids.preInCellWakeId)).toBe(false);
      expect(hot.sentMessages.some((m) => m.msg.details?.jobId === ids.postFastWakeId)).toBe(false);

      // Append toolResult on departed branch, run pi-codemode turn_end BEFORE pi-context commits branch_summary (Order A)
      hot.pushEntry({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", details: r1.details } });
      await hot.emit("turn_end", { toolResultEntryIds: ["tr1"], messageEntryId: "a1", outcome: "completed", toolResults: [{ isError: false }] });
      expect(hot.sentMessages.some((m) => m.msg.details?.jobId === ids.preInCellWakeId)).toBe(false);

      // Now pi-context commits branch_summary + acm:post_barrier onto root, then agent settles
      hot.commitGraftToRoot("tr1", "bs1", "pb1");
      await hot.emit("agent_settled", {});

      // Wait for pre-barrier (earlier turn + in-cell) and post-barrier wakeups to all deliver on the new branch
      await waitUntil(() => hot.sentMessages.some((m) => m.msg.details?.jobId === ids.preInCellWakeId));
      await waitUntil(() => hot.sentMessages.some((m) => m.msg.details?.jobId === ids.prevWakeId));
      await waitUntil(() => hot.sentMessages.some((m) => m.msg.details?.jobId === ids.postWakeId));
      await waitUntil(() => hot.sentMessages.some((m) => m.msg.details?.jobId === ids.postFastWakeId));
      expect(hot.sentMessages.filter((m) => m.msg.details?.jobId === ids.preInCellWakeId).length).toBe(1);
      expect(hot.sentMessages.find((m) => m.msg.details?.jobId === ids.preInCellWakeId)?.msg.content).toContain("PRE_IN_CELL_WAKE");
      expect(hot.sentMessages.find((m) => m.msg.details?.jobId === ids.prevWakeId)?.msg.content).toContain("PREV_TURN_PRE_WAKE");
      expect(hot.sentMessages.find((m) => m.msg.details?.jobId === ids.postWakeId)?.msg.content).toContain("POST_HOT_WAKE");
      expect(hot.sentMessages.find((m) => m.msg.details?.jobId === ids.postFastWakeId)?.msg.content).toContain("POST_FAST_WAKE");

      // Next cell on new branch: running pre/post jobs are handed off & controllable; already-finished historical job stays on departed branch
      hot.pushEntry({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      const r2 = await hot.codemode.execute(
        "c2",
        {
          code: `
            const prevDoneSnap = await job(${JSON.stringify(ids.prevDoneId)}).status();
            let prevDoneTailErr = "";
            try { await job(${JSON.stringify(ids.prevDoneId)}).tail(); } catch (e) { prevDoneTailErr = e.message; }
            const preSnap = await job(${JSON.stringify(ids.preId)}).status();
            const preTail = await job(${JSON.stringify(ids.preId)}).tail();
            const preKill = await job(${JSON.stringify(ids.preId)}).kill();
            const preSpanTail = await job(${JSON.stringify(ids.preSpanId)}).tail();
            const preSpanKill = await job(${JSON.stringify(ids.preSpanId)}).kill();
            const postRawTail = await job(${JSON.stringify(ids.postRawId)}).tail();
            const postRawKill = await job(${JSON.stringify(ids.postRawId)}).kill();
            const postFailTail = await job(${JSON.stringify(ids.postFailId)}).tail();
            const postSnap = await job(${JSON.stringify(ids.postCtrlId)}).status();
            const postTail = await job(${JSON.stringify(ids.postCtrlId)}).tail();
            const postKill = await job(${JSON.stringify(ids.postCtrlId)}).kill();
            return {
              prevDoneSummary: prevDoneSnap.commandSummary,
              prevDoneTailErr,
              preSummary: preSnap.commandSummary,
              preReachable: preSnap.reachable,
              preTail,
              preKilled: preKill.killed,
              preSpanTail,
              preSpanKilled: preSpanKill.killed,
              postRawTail,
              postRawKilled: postRawKill.killed,
              postFailTail,
              postSummary: postSnap.commandSummary,
              postReachable: postSnap.reachable,
              postTail,
              postKilled: postKill.killed,
            };
          `,
        },
        undefined,
        undefined,
        hot.makeCtx(),
      );
      expect(r2.isError, r2.content[0].text).toBe(false);
      const parsed2 = JSON.parse(r2.content[0].text.split("\n\nEffect ledger:")[0]);
      expect(parsed2.prevDoneSummary).toBe("Shell command");
      expect(parsed2.prevDoneTailErr).toContain("another branch");
      expect(parsed2.preSummary).toContain("PRE_LIVE");
      expect(parsed2.preReachable).toBe(true);
      expect(parsed2.preTail).toContain("PRE_LIVE");
      expect(parsed2.preKilled).toBe(true);
      expect(parsed2.preSpanTail).toContain("PRE_SPAN");
      expect(parsed2.preSpanKilled).toBe(true);
      expect(parsed2.postRawTail).toContain("POST_RAW");
      expect(parsed2.postRawKilled).toBe(true);
      expect(parsed2.postFailTail).toContain("POST_FAIL");
      expect(parsed2.postSummary).toContain("POST_LIVE");
      expect(parsed2.postReachable).toBe(true);
      expect(parsed2.postTail).toContain("POST_LIVE");
      expect(parsed2.postKilled).toBe(true);

      const findExitPath = (cmDir: string, jobId: string): string | null => {
        const jobsRoot = join(cmDir, "jobs");
        if (!existsSync(jobsRoot)) return null;
        for (const seg of readdirSync(jobsRoot)) {
          const candidate = join(jobsRoot, seg, jobId, "exit.json");
          if (existsSync(candidate)) return candidate;
        }
        return null;
      };

      // Verify exit.json for handed-off pre-barrier and post-barrier jobs have ownerBranchId === "pb1"
      for (const migratedId of [ids.preId, ids.preInCellWakeId, ids.prevWakeId, ids.postCtrlId]) {
        const p = findExitPath(join(dir, "cm-hot"), migratedId);
        expect(p).not.toBeNull();
        expect(JSON.parse(readFileSync(p!, "utf8")).ownerBranchId).toBe("pb1");
      }
      const preExit = JSON.parse(readFileSync(findExitPath(join(dir, "cm-hot"), ids.preId)!, "utf8"));
      expect(preExit.adoptions.some((a: { note?: string; toBranchId: string }) => a.toBranchId === "pb1" && a.note === "barrier handoff")).toBe(true);
    } finally {
      await hot.controller.shutdown();
    }

    // --- Part 2: Deferred hot wakeup (exits after commitGraftToRoot, before agent_settled) + uncommitted barrier rollback ---
    const deferred = makeExtHarness({ t3ColdWake: false });
    try {
      await deferred.emit("session_start", { reason: "new" });
      deferred.pushEntry({ id: "du1", type: "message", message: { role: "user", content: [] } });
      deferred.pushEntry({ id: "da1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "dc1", name: "codemode" }] } });

      const rd1 = await deferred.codemode.execute(
        "dc1",
        {
          code: `
            await acm.graft("root", "deferred hot wake");
            const j = await $("sleep 0.15 && echo DEFERRED_HOT_WAKE").background({ wake: true });
            return { jobId: j.jobId };
          `,
        },
        undefined,
        undefined,
        deferred.makeCtx(),
      );
      expect(rd1.isError).toBe(false);
      const { jobId: defJobId } = JSON.parse((rd1.details.postBarrier.text as string).split("\n\nEffect ledger:")[0]!) as { jobId: string };
      deferred.pushEntry({ id: "dtr1", type: "message", message: { role: "toolResult", toolCallId: "dc1", toolName: "codemode", details: rd1.details } });
      await deferred.emit("turn_end", { toolResultEntryIds: ["dtr1"], messageEntryId: "da1", outcome: "completed", toolResults: [{ isError: false }] });
      deferred.commitGraftToRoot("dtr1", "dbs1", "dpb1");
      // Sync branch meta before job exits so flushJobWakeups sees the new branch and defers the old-branch wakeup
      deferred.controller.syncSessionMeta(deferred.makeCtx());
      await new Promise((r) => setTimeout(r, 300));
      expect(deferred.sentMessages.some((m) => m.msg.details?.jobId === defJobId)).toBe(false);
      await deferred.emit("agent_settled", {});
      await waitUntil(() => deferred.sentMessages.some((m) => m.msg.details?.jobId === defJobId));
      expect(deferred.sentMessages.find((m) => m.msg.details?.jobId === defJobId)?.msg.content).toContain("DEFERRED_HOT_WAKE");

      // Rollback case: sibling tool error prevents barrier commit -> jobs stay owned by current branch ("da2") and deferred wakeups flush on old branch
      deferred.pushEntry({ id: "da2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "dc2", name: "codemode" }] } });
      const rd2 = await deferred.codemode.execute(
        "dc2",
        {
          code: `
            const preRbWake = await $("sleep 0.05 && echo ROLLBACK_PRE_WAKE").background({ wake: true });
            text("RB_PRE=" + preRbWake.jobId);
            await acm.graft("root", "will not commit");
            const j = await $("echo STAY_ON_OLD").background({ wake: false });
            await sleep(140);
            return { jobId: j.jobId };
          `,
        },
        undefined,
        undefined,
        deferred.makeCtx(),
      );
      const rbPreId = /RB_PRE=([a-f0-9]+)/.exec(rd2.content[0].text as string)![1]!;
      const { jobId: stayedId } = JSON.parse((rd2.details.postBarrier.text as string).split("\n\nEffect ledger:")[0]!) as { jobId: string };
      expect(deferred.sentMessages.some((m) => m.msg.details?.jobId === rbPreId)).toBe(false);
      deferred.pushEntry({ id: "dtr2", type: "message", message: { role: "toolResult", toolCallId: "dc2", toolName: "codemode", details: rd2.details } });
      await deferred.emit("turn_end", { toolResultEntryIds: ["dtr2"], messageEntryId: "da2", outcome: "completed", toolResults: [{ isError: true }] });
      await waitUntil(() => deferred.sentMessages.some((m) => m.msg.details?.jobId === rbPreId));
      expect(deferred.sentMessages.find((m) => m.msg.details?.jobId === rbPreId)?.msg.content).toContain("ROLLBACK_PRE_WAKE");
      const stayedSnap = await deferred.controller.getJobManager().status(stayedId, "da2", new Set(["root", "dbs1", "dpb1", "da2"]));
      expect(stayedSnap.commandSummary).toContain("STAY_ON_OLD");
    } finally {
      await deferred.controller.shutdown();
    }

    // --- Part 3: T3 cold-wake fast-exit race (Order A: [pi-codemode:job-done] arrives BEFORE agent_settled) AND post-commit exit ---
    const cold = makeExtHarness({ t3ColdWake: true });
    try {
      const findColdExitPath = (jobId: string): string | null => {
        const jobsRoot = join(dir, "cm-cold", "jobs");
        if (!existsSync(jobsRoot)) return null;
        for (const seg of readdirSync(jobsRoot)) {
          const candidate = join(jobsRoot, seg, jobId, "exit.json");
          if (existsSync(candidate)) return candidate;
        }
        return null;
      };

      await cold.emit("session_start", { reason: "new" });
      cold.pushEntry({ id: "cu1", type: "message", message: { role: "user", content: [] } });
      cold.pushEntry({ id: "ca1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "cc1", name: "codemode" }] } });

      const rc1 = await cold.codemode.execute(
        "cc1",
        {
          code: `
            const preFast = await $("sleep 0.1 && echo PRE_COLD_FAST_RACE").background({ wake: true });
            const preSlow = await $("sleep 0.45 && echo PRE_COLD_AFTER_SETTLE").background({ wake: true });
            text("PRE_FAST=" + preFast.jobId + " PRE_SLOW=" + preSlow.jobId);
            await acm.graft("root", "cold wake graft");
            const fast = await $("sleep 0.08 && echo COLD_FAST_RACE").background({ wake: true });
            const slow = await $("sleep 0.4 && echo COLD_AFTER_SETTLE").background({ wake: true });
            return { fastId: fast.jobId, slowId: slow.jobId };
          `,
        },
        undefined,
        undefined,
        cold.makeCtx(),
      );
      expect(rc1.isError).toBe(false);
      const preColdMatch = /PRE_FAST=([a-f0-9]+)\s+PRE_SLOW=([a-f0-9]+)/.exec(rc1.content[0].text as string)!;
      const coldIds = {
        preFastId: preColdMatch[1]!,
        preSlowId: preColdMatch[2]!,
        ...(JSON.parse((rc1.details.postBarrier.text as string).split("\n\nEffect ledger:")[0]!) as {
          fastId: string;
          slowId: string;
        }),
      };

      // Order A: pi-codemode turn_end first, then pi-context commits graft
      cold.pushEntry({ id: "ctr1", type: "message", message: { role: "toolResult", toolCallId: "cc1", toolName: "codemode", details: rc1.details } });
      await cold.emit("turn_end", { toolResultEntryIds: ["ctr1"], messageEntryId: "ca1", outcome: "completed", toolResults: [{ isError: false }] });
      cold.commitGraftToRoot("ctr1", "cbs1", "cpb1");

      // Wait for fast pre/post jobs' exit.json BEFORE agent_settled runs, then simulate T3 delivering cold-wake RPC input immediately
      await waitUntil(() => findColdExitPath(coldIds.fastId) !== null);
      await waitUntil(() => findColdExitPath(coldIds.preFastId) !== null);
      const [fastInputRes] = await cold.emit("input", {
        text: `[pi-codemode:job-done] job=${coldIds.fastId} status=exited exit_code=0 elapsed=0s`,
        source: "rpc",
      });
      expect(fastInputRes).toEqual({ action: "handled" });
      expect(cold.sentMessages.some((m) => m.msg.details?.jobId === coldIds.fastId && m.msg.content.includes("COLD_FAST_RACE"))).toBe(true);

      const [preFastInputRes] = await cold.emit("input", {
        text: `[pi-codemode:job-done] job=${coldIds.preFastId} status=exited exit_code=0 elapsed=0s`,
        source: "rpc",
      });
      expect(preFastInputRes).toEqual({ action: "handled" });
      expect(cold.sentMessages.some((m) => m.msg.details?.jobId === coldIds.preFastId && m.msg.content.includes("PRE_COLD_FAST_RACE"))).toBe(true);

      // Now agent settles (migrating slow running pre & post jobs' supervisor + handoff.json to cpb1)
      await cold.emit("agent_settled", {});
      await waitUntil(() => findColdExitPath(coldIds.slowId) !== null);
      await waitUntil(() => findColdExitPath(coldIds.preSlowId) !== null);
      expect(JSON.parse(readFileSync(findColdExitPath(coldIds.slowId)!, "utf8")).ownerBranchId).toBe("cpb1");
      expect(JSON.parse(readFileSync(findColdExitPath(coldIds.preSlowId)!, "utf8")).ownerBranchId).toBe("cpb1");

      const [slowInputRes] = await cold.emit("input", {
        text: `[pi-codemode:job-done] job=${coldIds.slowId} status=exited exit_code=0 elapsed=0s`,
        source: "rpc",
      });
      expect(slowInputRes).toEqual({ action: "handled" });
      expect(cold.sentMessages.some((m) => m.msg.details?.jobId === coldIds.slowId && m.msg.content.includes("COLD_AFTER_SETTLE"))).toBe(true);

      const [preSlowInputRes] = await cold.emit("input", {
        text: `[pi-codemode:job-done] job=${coldIds.preSlowId} status=exited exit_code=0 elapsed=0s`,
        source: "rpc",
      });
      expect(preSlowInputRes).toEqual({ action: "handled" });
      expect(cold.sentMessages.some((m) => m.msg.details?.jobId === coldIds.preSlowId && m.msg.content.includes("PRE_COLD_AFTER_SETTLE"))).toBe(true);
    } finally {
      await cold.controller.shutdown();
    }

    // --- Part 4: Shared-ancestor graft avoids redundant adoption; manual /tree stays isolated until explicit job.adopt() ---
    const treeH = makeExtHarness({ t3ColdWake: false });
    try {
      await treeH.emit("session_start", { reason: "new" });
      treeH.pushEntry({ id: "tu0", type: "message", message: { role: "user", content: [] } });
      treeH.pushEntry({ id: "ta0", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc0", name: "codemode" }] } });
      const rt0 = await treeH.codemode.execute(
        "tc0",
        {
          code: `
            const ancJob = await $("sleep 0.35 && echo ANCESTOR_WAKE").background({ wake: true });
            return { ancId: ancJob.jobId };
          `,
        },
        undefined,
        undefined,
        treeH.makeCtx(),
      );
      const { ancId } = JSON.parse(rt0.content[0].text.split("\n\nEffect ledger:")[0]) as { ancId: string };
      treeH.pushEntry({ id: "ttr0", type: "message", message: { role: "toolResult", toolCallId: "tc0", toolName: "codemode", details: rt0.details } });
      await treeH.emit("turn_end", { toolResultEntryIds: ["ttr0"], messageEntryId: "ta0", outcome: "completed", toolResults: [{ isError: false }] });

      // Graft back to ttr0 (descendant of ta0, which already owns ancJob) -> no redundant adoption
      treeH.pushEntry({ id: "ta1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "codemode" }] } });
      const rt1 = await treeH.codemode.execute(
        "tc1",
        { code: `await acm.graft("ttr0", "keep ancestor"); return "ok";` },
        undefined,
        undefined,
        treeH.makeCtx(),
      );
      treeH.pushEntry({ id: "ttr1", type: "message", message: { role: "toolResult", toolCallId: "tc1", toolName: "codemode", details: rt1.details } });
      treeH.commitGraftToTarget("ttr0", "ttr1", "tbs1", "tpb1");
      await treeH.emit("turn_end", { toolResultEntryIds: ["ttr1"], messageEntryId: "ta1", outcome: "completed", toolResults: [{ isError: false }] });
      await waitUntil(() => treeH.sentMessages.some((m) => m.msg.details?.jobId === ancId));
      const ancSnap = await treeH.controller.getJobManager().status(ancId, "tpb1", new Set(["root", "tu0", "ta0", "ttr0", "tbs1", "tpb1"]));
      expect(ancSnap.receipt?.ownerBranchId).toBe("ta0");
      expect(ancSnap.receipt?.adoptions.length).toBe(0);

      // Manual /tree switch to unrelated sibling branch: running jobs stay isolated until explicit job.adopt()
      treeH.pushEntry({ id: "ta2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "codemode" }] } });
      const rt2 = await treeH.codemode.execute(
        "tc2",
        {
          code: `
            const isolated = await $("sleep 0.2 && echo TREE_ISOLATED").background({ wake: true });
            const toAdopt = await $("sleep 0.45 && echo TREE_ADOPTED_WAKE").background({ wake: true });
            return { isolatedId: isolated.jobId, toAdoptId: toAdopt.jobId };
          `,
        },
        undefined,
        undefined,
        treeH.makeCtx(),
      );
      const { isolatedId, toAdoptId } = JSON.parse(rt2.content[0].text.split("\n\nEffect ledger:")[0]) as { isolatedId: string; toAdoptId: string };
      treeH.pushEntry({ id: "ttr2", type: "message", message: { role: "toolResult", toolCallId: "tc2", toolName: "codemode", details: rt2.details } });
      await treeH.emit("turn_end", { toolResultEntryIds: ["ttr2"], messageEntryId: "ta2", outcome: "completed", toolResults: [{ isError: false }] });

      // Switch /tree back to tu0 (sibling of ta2) and start a sibling branch tb1
      treeH.switchTreeBranch("tu0");
      treeH.pushEntry({ id: "tb1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tcb1", name: "codemode" }] } });
      await treeH.emit("session_tree", {});

      // Verify isolated job is redacted & rejected, then explicitly adopt toAdopt
      const rtb1 = await treeH.codemode.execute(
        "tcb1",
        {
          code: `
            const isoSnap = await job(${JSON.stringify(isolatedId)}).status();
            let isoTailErr = "";
            try { await job(${JSON.stringify(isolatedId)}).tail(); } catch (e) { isoTailErr = e.message; }
            await job(${JSON.stringify(toAdoptId)}).adopt("manual takeover");
            return { isoSummary: isoSnap.commandSummary, isoTailErr };
          `,
        },
        undefined,
        undefined,
        treeH.makeCtx(),
      );
      expect(rtb1.isError, rtb1.content[0].text).toBe(false);
      const parsedTb = JSON.parse(rtb1.content[0].text.split("\n\nEffect ledger:")[0]);
      expect(parsedTb.isoSummary).toBe("Shell command");
      expect(parsedTb.isoTailErr).toContain("another branch");

      // Wait for adopted job wakeup on tb1; isolated job must NEVER wake tb1
      await waitUntil(() => treeH.sentMessages.some((m) => m.msg.details?.jobId === toAdoptId));
      expect(treeH.sentMessages.find((m) => m.msg.details?.jobId === toAdoptId)?.msg.content).toContain("TREE_ADOPTED_WAKE");
      expect(treeH.sentMessages.some((m) => m.msg.details?.jobId === isolatedId)).toBe(false);

      // A11 regression: sibling branch calling redacted job(id).waitFor(ms) without adopt() must NOT register a watcher or hijack the job on a subsequent graft
      treeH.switchTreeBranch("ta2");
      await treeH.emit("session_tree", {});
      treeH.pushEntry({ id: "ta3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc3", name: "codemode" }] } });
      const rt3 = await treeH.codemode.execute(
        "tc3",
        { code: `const h = await $("echo A11_SECRET && sleep 5").background({ wake: true }); return { id: h.jobId };` },
        undefined,
        undefined,
        treeH.makeCtx(),
      );
      const { id: a11Id } = JSON.parse(rt3.content[0].text.split("\n\nEffect ledger:")[0]) as { id: string };
      treeH.pushEntry({ id: "ttr3", type: "message", message: { role: "toolResult", toolCallId: "tc3", toolName: "codemode", details: rt3.details } });
      await treeH.emit("turn_end", { toolResultEntryIds: ["ttr3"], messageEntryId: "ta3", outcome: "completed", toolResults: [{ isError: false }] });

      treeH.switchTreeBranch("tb1");
      await treeH.emit("session_tree", {});
      treeH.pushEntry({ id: "tb2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tcb2", name: "codemode" }] } });
      const rtb2 = await treeH.codemode.execute(
        "tcb2",
        {
          code: `
            const w = await job(${JSON.stringify(a11Id)}).waitFor(50);
            // Inspect the redacted result before clearing its binding; this test is about job ownership.
            text({ wOutcome: w.outcome, wSummary: w.commandSummary });
            await acm.graft("root", "sibling graft after waitFor");
          `,
        },
        undefined,
        undefined,
        treeH.makeCtx(),
      );
      expect(rtb2.isError, rtb2.content[0].text).toBe(false);
      treeH.pushEntry({ id: "ttrb2", type: "message", message: { role: "toolResult", toolCallId: "tcb2", toolName: "codemode", details: rtb2.details } });
      treeH.commitGraftToRoot("ttrb2", "tbs2", "tpb2");
      await treeH.emit("turn_end", { toolResultEntryIds: ["ttrb2"], messageEntryId: "tb2", outcome: "completed", toolResults: [{ isError: false }] });

      treeH.pushEntry({ id: "tb3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tcb3", name: "codemode" }] } });
      const rtb3 = await treeH.codemode.execute(
        "tcb3",
        {
          code: `
            const st = await job(${JSON.stringify(a11Id)}).status();
            let tailErr = "";
            try { await job(${JSON.stringify(a11Id)}).tail(); } catch (e) { tailErr = e.message; }
            return { summary: st.commandSummary, tailErr };
          `,
        },
        undefined,
        undefined,
        treeH.makeCtx(),
      );
      const parsedA11 = JSON.parse(rtb3.content[0].text.split("\n\nEffect ledger:")[0]) as { summary: string; tailErr: string };
      expect(parsedA11.summary).toBe("Shell command");
      expect(parsedA11.tailErr).toContain("another branch");
      await treeH.controller.getJobManager().kill(a11Id, "ta3").catch(() => {});

      // A14 regression: top-level acm_graft followed by a sibling toolResult in the same batch still hands off active jobs
      treeH.pushEntry({ id: "ta4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc4", name: "codemode" }] } });
      const rt4 = await treeH.codemode.execute(
        "tc4",
        { code: `const h = await $("echo A14_TOP_SIBLING && sleep 5").background({ wake: false }); return { id: h.jobId };` },
        undefined,
        undefined,
        treeH.makeCtx(),
      );
      const { id: a14Id } = JSON.parse(rt4.content[0].text.split("\n\nEffect ledger:")[0]) as { id: string };
      treeH.pushEntry({ id: "ttr4", type: "message", message: { role: "toolResult", toolCallId: "tc4", toolName: "codemode", details: rt4.details } });
      await treeH.emit("turn_end", { toolResultEntryIds: ["ttr4"], messageEntryId: "ta4", outcome: "completed", toolResults: [{ isError: false }] });

      treeH.pushEntry({
        id: "ta5",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "top_graft_1", name: "acm_graft" },
            { type: "toolCall", id: "sib_bash_1", name: "bash" },
          ],
        },
      });
      await treeH.emit("tool_execution_end", { toolName: "acm_graft", toolCallId: "top_graft_1", durationMs: 2 });
      treeH.pushEntry({ id: "ttr5_graft", parentId: "ta5", type: "message", message: { role: "toolResult", toolCallId: "top_graft_1", toolName: "acm_graft", details: { targetId: null } } });
      treeH.pushEntry({ id: "ttr5_sib", parentId: "ttr5_graft", type: "message", message: { role: "toolResult", toolCallId: "sib_bash_1", toolName: "bash", details: {} } });
      // branch_summary.fromId points to the trailing sibling toolResult (ttr5_sib), not ttr5_graft
      treeH.commitGraftToRoot("ttr5_sib", "tbs3", "tpb3");
      await treeH.emit("turn_end", { toolResultEntryIds: ["ttr5_graft", "ttr5_sib"], messageEntryId: "ta5", outcome: "completed", toolResults: [{ isError: false }, { isError: false }] });

      treeH.pushEntry({ id: "ta6", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc6", name: "codemode" }] } });
      const rt6 = await treeH.codemode.execute(
        "tc6",
        {
          code: `
            const tail = await job(${JSON.stringify(a14Id)}).tail();
            const killed = await job(${JSON.stringify(a14Id)}).kill();
            return { tail, killed: killed.killed };
          `,
        },
        undefined,
        undefined,
        treeH.makeCtx(),
      );
      expect(rt6.isError, rt6.content[0].text).toBe(false);
      const parsedA14 = JSON.parse(rt6.content[0].text.split("\n\nEffect ledger:")[0]) as { tail: string; killed: boolean };
      expect(parsedA14.tail).toContain("A14_TOP_SIBLING");
      expect(parsedA14.killed).toBe(true);
    } finally {
      await treeH.controller.shutdown();
    }

    // --- Part 5 (A1 regression): terminal T3 cold-wake job whose cold RPC has not been consumed yet still hands off across acm.graft ---
    const coldPending = makeExtHarness({ t3ColdWake: true });
    try {
      const findPendingExitPath = (jobId: string): string | null => {
        const jobsRoot = join(dir, "cm-cold", "jobs");
        if (!existsSync(jobsRoot)) return null;
        for (const seg of readdirSync(jobsRoot)) {
          const candidate = join(jobsRoot, seg, jobId, "exit.json");
          if (existsSync(candidate)) return candidate;
        }
        return null;
      };
      await coldPending.emit("session_start", { reason: "new" });
      coldPending.pushEntry({ id: "pu1", type: "message", message: { role: "user", content: [] } });
      coldPending.pushEntry({ id: "pa1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "pc1", name: "codemode" }] } });
      const rp1 = await coldPending.codemode.execute(
        "pc1",
        { code: `const h = await $("sleep 0.08 && echo A1_PENDING_COLD").background({ wake: true }); return { id: h.jobId };` },
        undefined,
        undefined,
        coldPending.makeCtx(),
      );
      const { id: pendingColdId } = JSON.parse(rp1.content[0].text.split("\n\nEffect ledger:")[0]) as { id: string };
      coldPending.pushEntry({ id: "ptr1", type: "message", message: { role: "toolResult", toolCallId: "pc1", toolName: "codemode", details: rp1.details } });
      await coldPending.emit("turn_end", { toolResultEntryIds: ["ptr1"], messageEntryId: "pa1", outcome: "completed", toolResults: [{ isError: false }] });
      // Thread goes idle; job exits while idle so hot watcher yields and drops registeredWakeupJobs entry
      await coldPending.emit("agent_settled", {});
      await waitUntil(() => findPendingExitPath(pendingColdId) !== null);
      await new Promise((r) => setTimeout(r, 80));

      // Before cold-wake RPC arrives, next turn runs acm.graft("root", ...)
      coldPending.pushEntry({ id: "pa2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "pc2", name: "codemode" }] } });
      const rp2 = await coldPending.codemode.execute(
        "pc2",
        { code: `await acm.graft("root", "graft with pending cold wake"); return "ok";` },
        undefined,
        undefined,
        coldPending.makeCtx(),
      );
      coldPending.pushEntry({ id: "ptr2", type: "message", message: { role: "toolResult", toolCallId: "pc2", toolName: "codemode", details: rp2.details } });
      coldPending.commitGraftToRoot("ptr2", "pbs1", "ppb1");
      await coldPending.emit("turn_end", { toolResultEntryIds: ["ptr2"], messageEntryId: "pa2", outcome: "completed", toolResults: [{ isError: false }] });

      // Cold-wake RPC now lands on new branch ppb1
      const [rpcRes] = await coldPending.emit("input", {
        text: `[pi-codemode:job-done] job=${pendingColdId} status=exited exit_code=0 elapsed=0s`,
        source: "rpc",
      });
      expect(rpcRes).toEqual({ action: "handled" });
      expect(coldPending.sentMessages.some((m) => m.msg.details?.jobId === pendingColdId && m.msg.content.includes("A1_PENDING_COLD"))).toBe(true);
      expect(JSON.parse(readFileSync(findPendingExitPath(pendingColdId)!, "utf8")).ownerBranchId).toBe("ppb1");
    } finally {
      await coldPending.controller.shutdown();
    }
  });
});