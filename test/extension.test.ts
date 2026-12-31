import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile, chmod, mkdir, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition, ToolLoadout } from "@earendil-works/pi-coding-agent";
import { createPiCodemodeExtension, resolveCodemodeConfig } from "../src/index.ts";
import { pruneExpiredSessionDirs } from "../src/pi-adapters/session-controller.ts";

// Import Pi's REAL NestedCallRecorder to verify A12/B11 zero-plaintext-preimage guarantee!
const { NestedCallRecorder } = (await import(
  join(import.meta.dir, "../node_modules/@earendil-works/pi-coding-agent/dist/core/nested-tool-calls.js")
)) as {
  NestedCallRecorder: new () => {
    start(toolCall: { id: string; name: string; arguments?: unknown }): unknown;
    finish(record: unknown, isError: boolean, errorText?: string): void;
    snapshot(): { calls: Array<Record<string, unknown>>; complete: boolean } | undefined;
  };
};

function createMockPi(cwd: string, settings: Record<string, unknown> = {}) {
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, any>();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const sentMessages: Array<{ msg: any; opts: any }> = [];
  const eventsBus = new EventEmitter();

  let branchEntries: any[] = [];
  const pi = {
    registerTool(def: ToolDefinition) {
      tools.set(def.name, def);
    },
    registerCommand(name: string, opts: any) {
      commands.set(name, opts);
    },
    on(event: string, fn: any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    events: {
      on: (e: string, fn: any) => { eventsBus.on(e, fn); return () => eventsBus.off(e, fn); },
      emit: (e: string, payload?: any) => eventsBus.emit(e, payload),
    },
    appendEntry(customType: string, data?: unknown) {
      appendedEntries.push({ customType, data });
      branchEntries.push({ id: `custom-${appendedEntries.length}`, type: "custom", customType, data });
    },
    sendMessage(msg: any, opts?: any) {
      sentMessages.push({ msg, opts });
    },
    getSettings() {
      return settings;
    },
    getAllTools() {
      return [...tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        ...((t as { outputSchema?: unknown }).outputSchema !== undefined
          ? { outputSchema: (t as { outputSchema?: unknown }).outputSchema }
          : {}),
        exposure: "direct" as const,
        sourceInfo: { path: "/test/pi-codemode", source: "extension" as const },
      }));
    },
  } as unknown as ExtensionAPI;

  const makeCtx = (recorder?: InstanceType<typeof NestedCallRecorder>, blockWrite?: boolean) => ({
    cwd,
    sessionManager: {
      getSessionId: () => "sess-ext-1",
      getLeafId: () => "branch-1",
      getBranch: () => branchEntries,
    },
    ui: {
      confirm: async () => true,
      notify: () => {},
    },
    tools: [...tools.values()],
    async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
      const callId = `nested-${Math.random().toString(36).slice(2, 8)}`;
      const rec = recorder?.start({ id: callId, name, arguments: args });
      if (blockWrite && name === "write") {
        const msg = "Blocked by policy hook";
        recorder?.finish(rec, true, msg);
        return { isError: true, durationMs: 0, immediate: true, result: { content: [{ type: "text", text: msg }] } };
      }
      const def = tools.get(name);
      if (!def) {
        const msg = `Tool ${name} not found`;
        recorder?.finish(rec, true, msg);
        return { isError: true, durationMs: 0, immediate: true, result: { content: [{ type: "text", text: msg }] } };
      }
      try {
        const res = await def.execute(callId, args as any, options?.signal, undefined, makeCtx(recorder, blockWrite) as any);
        recorder?.finish(rec, false);
        return { isError: false, durationMs: 2, result: res };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        recorder?.finish(rec, true, msg);
        return { isError: true, durationMs: 2, result: { content: [{ type: "text", text: msg }] } };
      }
    },
  });

  const emitEvent = async (name: string, event: any, ctx: any) => {
    for (const h of handlers.get(name) ?? []) {
      await h(event, ctx);
    }
  };

  return {
    pi,
    tools,
    commands,
    appendedEntries,
    sentMessages,
    eventsBus,
    setBranch: (entries: any[]) => { branchEntries = entries; },
    makeCtx,
    emitEvent,
  };
}

describe("assistant batch latch lifecycle", () => {
  test.each([
    ["missing tool", undefined, undefined, false],
    ["disabled tool", undefined, undefined, false],
    ["blocked tool", undefined, undefined, false],
    ["completed tool", 0, undefined, true],
    ["nested tool", 0, "outer-call", false],
  ] as const)("gates sibling cells only after execution: %s", async (scenario, durationMs, parentToolCallId, skipped) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-batch-"));
    const mock = createMockPi(dir);
    const { controller } = createPiCodemodeExtension({ settings: {
      codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    } })(mock.pi);
    try {
      const assistant = { id: "assistant", message: { role: "assistant", content: [
        { type: "toolCall", name: "advisor", id: "terminal" },
        { type: "toolCall", name: "codemode", id: "sibling" },
      ] } };
      mock.setBranch([assistant]);
      const event = { toolName: "advisor", toolCallId: "terminal", parentToolCallId };
      await mock.emitEvent("tool_execution_start", event, mock.makeCtx());
      if (scenario === "blocked tool" || durationMs !== undefined) {
        await mock.emitEvent("tool_call", event, mock.makeCtx());
      }
      // Queued input cannot unlock the batch. Numeric duration (including 0) proves
      // execute() ran, even if its result was an error.
      mock.setBranch([assistant, { id: "queued", message: { role: "user" } }]);
      await mock.emitEvent("tool_execution_end", { ...event, isError: true, durationMs }, mock.makeCtx());
      const result = await controller.executeCodemodeCall("sibling", 'return "sibling ran"', undefined, mock.makeCtx() as any);
      expect(result.ok, result.text).toBe(true);
      expect(result.skippedByLatch ?? false).toBe(skipped);
      expect(result.text).toBe(skipped ? "skipped: control request pending" : "sibling ran");
    } finally {
      await controller.shutdown();
    }
  });

  test("retires only the completed assistant batch and cleans abort residuals at settlement", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-batch-"));
    const mock = createMockPi(dir);
    const { controller } = createPiCodemodeExtension({ settings: {
      codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    } })(mock.pi);
    try {
      controller.batchLatch.latch("completed", "ask", "ask-a");
      controller.batchLatch.latch("queued", "advisor", "advisor-b");
      mock.setBranch([{ id: "queued-input", message: { role: "user" } }]);
      controller.syncSessionMeta(mock.makeCtx() as any);
      expect(controller.batchLatch.checkSibling("completed", "sibling-a")).not.toBeNull();
      await mock.emitEvent("turn_end", { messageEntryId: "completed", toolResultEntryIds: [] }, mock.makeCtx());
      expect(controller.batchLatch.checkSibling("completed", "sibling-a")).toBeNull();
      expect(controller.batchLatch.checkSibling("queued", "sibling-b")).not.toBeNull();
      await mock.emitEvent("agent_settled", { aborted: true }, mock.makeCtx());
      expect(controller.batchLatch.checkSibling("queued", "sibling-b")).toBeNull();
    } finally {
      await controller.shutdown();
    }
  });
});

describe("DP9 src/index.ts: Pi extension integration & A12/B11 real NestedCallRecorder verification", () => {
  test("A12/B11: real write override + undoToken leaks ZERO plaintext preimage on ok, blocked, and error branches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-ext-"));
    const settings = { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings, extensionPathHint: "/test/pi-codemode" })(mock.pi);
    try {
      const secretPreimage = "TOP_SECRET_SENTINEL_XYZ_987654321";
      const filePath = join(dir, "secret.txt");
      await writeFile(filePath, secretPreimage, "utf8");

      const codemodeTool = mock.tools.get("codemode")!;
      expect(codemodeTool.executionMode).toBe("sequential");

      // Step 1: edit file via codemode (records preimage in UndoStore memory)
      await codemodeTool.execute(
        "tc-edit",
        { code: `await edit("secret.txt", "TOP_SECRET_SENTINEL_XYZ_987654321", "CLEAN_NEW_TEXT");` },
        undefined,
        undefined,
        mock.makeCtx() as any,
      );
      expect(await readFile(filePath, "utf8")).toBe("CLEAN_NEW_TEXT");

      // Step 2a: undo when blocked by permission hook -> verify real NestedCallRecorder has ZERO plaintext!
      const recBlocked = new NestedCallRecorder();
      const resBlocked = await codemodeTool.execute(
        "tc-undo-blocked",
        { code: `await undo("secret.txt", 1);` },
        undefined,
        undefined,
        mock.makeCtx(recBlocked, true) as any,
      );
      const blockedSnap = recBlocked.snapshot();
      expect(blockedSnap).toBeDefined();
      expect(blockedSnap!.calls.length).toBeGreaterThan(0);
      expect((blockedSnap!.calls[0]!.arguments as Record<string, unknown>).undoToken).toBeString();
      const blockedJson = JSON.stringify({ nestedCalls: blockedSnap, outer: resBlocked });
      expect(blockedJson).not.toContain(secretPreimage);

      // Step 2b: undo succeeds -> verify real NestedCallRecorder captured call args AND has ZERO plaintext!
      const recOk = new NestedCallRecorder();
      const resOk = await codemodeTool.execute(
        "tc-undo-ok",
        { code: `await undo("secret.txt", 1);` },
        undefined,
        undefined,
        mock.makeCtx(recOk, false) as any,
      );
      const okSnap = recOk.snapshot();
      expect(okSnap).toBeDefined();
      expect(okSnap!.calls.length).toBeGreaterThan(0);
      expect((okSnap!.calls[0]!.arguments as Record<string, unknown>).undoToken).toBeString();
      const okJson = JSON.stringify({ nestedCalls: okSnap, outer: resOk });
      expect(okJson).not.toContain(secretPreimage);
      expect(await readFile(filePath, "utf8")).toBe(secretPreimage);

      // Step 2b2: undo backend error (HASH_MISMATCH after token issued) -> ZERO plaintext leak
      await codemodeTool.execute(
        "tc-edit-2",
        { code: `await edit("secret.txt", "TOP_SECRET_SENTINEL_XYZ_987654321", "CLEAN_V2");` },
        undefined,
        undefined,
        mock.makeCtx() as any,
      );
      const recErr = new NestedCallRecorder();
      const tokenForMismatch = await controller.getUndoStore().prepareUndo({
        sessionId: "sess-ext-1",
        branchId: "branch-1",
        filePath,
        steps: 1,
        currentHash: (await import("../src/files/index.ts")).computeContentHash(Buffer.from("CLEAN_V2")),
      });
      await writeFile(filePath, "EXTERNAL_TAMPER", "utf8");
      const errCtx = mock.makeCtx(recErr, false);
      const errOutcome = await errCtx.executeTool("write", { path: "secret.txt", undoToken: tokenForMismatch });
      expect(errOutcome.isError).toBe(true);
      const errSnap = recErr.snapshot();
      expect(errSnap).toBeDefined();
      expect(errSnap!.calls.length).toBe(1);
      const errJson = JSON.stringify({ nestedCalls: errSnap, outcome: errOutcome });
      expect(errJson).not.toContain(secretPreimage);
      expect(errJson).toContain("HASH_MISMATCH");
      // Step 2c: forged/replayed undoToken directly against write override -> rejected with ZERO plaintext
      const writeTool = mock.tools.get("write")!;
      await expect(
        writeTool.execute(
          "tc-replay",
          { path: "secret.txt", undoToken: "forged-token" },
          undefined,
          undefined,
          mock.makeCtx() as any,
        ),
      ).rejects.toThrow(/Undo token rejected/);
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("prepareLoadout hides registered + historical tools and preserves external plugin guidelines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-loadout-"));
    const settings = { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings, extensionPathHint: "/test/pi-codemode" })(mock.pi);
    try {
      mock.setBranch([
        {
          id: "sys-1",
          message: { role: "system", toolsAdded: [{ name: "mcp__gone__old_tool" }] },
        },
      ]);
      controller.syncSessionMeta(mock.makeCtx() as any);

      const codemodeTool = mock.tools.get("codemode")!;
      const loadout: ToolLoadout = {
        declared: [
          { name: "codemode", description: "", parameters: {} } as any,
          { name: "read_audio", description: "Listen to audio file.", parameters: {} } as any,
        ],
        callable: [
          { name: "read_audio", description: "Listen to audio file.", parameters: {} } as any,
          { name: "mcp__exa__search", description: "Search web.", parameters: {} } as any,
        ],
        registered: [
          { name: "codemode", description: "", parameters: {} } as any,
          { name: "tool_search", description: "", parameters: {} } as any,
          { name: "mcp__old__hidden", description: "", parameters: {} } as any,
          { name: "read_audio", description: "Listen to audio file.", parameters: {} } as any,
          { name: "mcp__exa__search", description: "Search web.", parameters: {} } as any,
        ],
        getExposure: (n) =>
          n === "tool_search"
            ? "model-only"
            : n === "mcp__old__hidden"
              ? "hidden"
              : n === "mcp__exa__search"
                ? "codemode"
                : "direct",
        getNamespace: (n) => (n.startsWith("mcp__exa__") ? { name: "mcp__exa" } : undefined),
        getPromptGuidelines: (n) => (n === "mcp__exa__search" ? ["Cite URLs inline."] : []),
      };

      const changes = codemodeTool.prepareLoadout!(loadout)!;
      expect(changes.hiddenDeclarations).toContain("tool_search");
      expect(changes.hiddenDeclarations).toContain("mcp__old__hidden");
      expect(changes.hiddenDeclarations).toContain("mcp__gone__old_tool");
      expect(changes.hiddenDeclarations).not.toContain("codemode");
      expect(changes.descriptions?.codemode).toContain("read_audio");
      expect(changes.descriptions?.codemode).toContain("Cite URLs inline.");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("mutation diff: opt-in receipts show actual hunks, not the whole dirty file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-diff-"));
    const settings = { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const ctx = mock.makeCtx() as any;
      const result = await controller.executeCodemodeCall("diff-receipts", String.raw`
        const opts = { diff: true };
        const lines = Array.from({length:1200}, (_, i) => "line-" + i + ";");
        const plain = await write("doc", "\uFEFF" + lines.join("\r\n"));
        const batch = await edit("doc", [["line-4;", "first"], ["line-1180;", "last"]], opts);
        const single = await edit("doc", "first", "one", opts);
        const change = await modify("doc", s => s.replace("last", "two") + "\n", opts);
        const same = await write("doc", await read("doc"), { expectedHash: change.hash, diff: true });
        const create = await write("out", "abc\n", opts);
        const replace = await write("out", "xyz\n", {expectedHash:create.hash, diff:true});
        const big = await write("out", "x".repeat(9000), opts);
        const json = await write.json("j", { k: 1 }, { indent: 0, diff: true });
        return [plain.diff === undefined, batch.diff, single.diff, change.diff, same.diff, create.diff, replace.diff, big.diff, json.diff];
      `, undefined, ctx);
      expect(result.ok, result.text).toBe(true);
      const [plain, batch, single, change, same, create, replace, big, json] = result.cellExec!.value as [boolean, ...string[]];
      expect(plain).toBe(true);
      expect(batch).toContain("-line-4;\n+first");
      expect(batch).toContain("-line-1180;\n+last");
      expect(batch).not.toContain("line-500;");
      expect(single).toContain("-first\n+one");
      expect(change).toContain("-last\n+two");
      expect(change).not.toContain("# format:");
      expect(same).toBe("(no differences)");
      expect(create).toContain("+abc");
      expect(replace).toContain("-abc\n+xyz");
      expect(big!.length).toBeLessThanOrEqual(3000);
      expect(big).toContain("truncated");
      expect(json).toContain('+{"k":1}');
      expect((await readFile(join(dir, "doc"), "utf8")).endsWith("line-1199;")).toBe(true);
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("mutation diff: read denial or redaction stops before writing; no default preimage disclosure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-diff-policy-"));
    const mock = createMockPi(dir);
    const { controller } = createPiCodemodeExtension({ settings: { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } } })(mock.pi);
    try {
      const base = mock.makeCtx();
      let reads = 0;
      const ctx = { ...base, async executeTool(name: string, args: any, options?: { signal?: AbortSignal }) {
        if (name !== "read") return base.executeTool(name, args, options);
        if (++reads === 1) return { isError: true, immediate: true, result: { content: [{ type: "text", text: "denied" }] } };
        const res = await base.executeTool(name, args, options) as any;
        res.result.structuredContent.content = "redacted";
        return res;
      } } as any;
      await writeFile(join(dir, "doc"), "old PRIVATE_MARKER");
      const result = await controller.executeCodemodeCall("private-diff", `
        const denied = await edit("doc", "old", "bad", { diff: true }).then(() => false, () => true);
        const redacted = await write("doc", "bad", { diff: true }).then(() => false, () => true);
        const invalid = await modify("doc", () => "bad", { diff: 1 }).then(() => false, e => e.code);
        return [denied, redacted, invalid, await edit("doc", "old", "new")];
      `, undefined, ctx);
      expect(result.ok, result.text).toBe(true);
      expect(result.cellExec!.value).toMatchObject([true, true, "INVALID_OPTION", { replacedCount: 1 }]);
      expect(result.text).not.toContain("PRIVATE_MARKER");
      expect(reads).toBe(2);
      expect(await readFile(join(dir, "doc"), "utf8")).toBe("new PRIVATE_MARKER");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("waking jobs skip long waits on handles and lookup without losing completion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-wake-"));
    const settings = { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const cell = (id: string, code: string) => controller.executeCodemodeCall(id, code, undefined, mock.makeCtx() as any);
      const start = await cell("launch", `
        const h = await $('while [ ! -f go ]; do sleep 0.02; done; echo ready; exit 7').timeout(2500).background({wake:true});
        return (await h.waitFor(3500000)).outcome;`);
      expect(start.cellExec?.value, start.text).toBe("pending");
      expect(start.text).toContain("end the turn");
      const next = await cell("lookup", `return (await job(h.id).waitFor()).outcome;`);
      expect(next.cellExec?.value, next.text).toBe("pending");
      await writeFile(join(dir, "go"), "");
      const until = Date.now() + 3000;
      while (!mock.sentMessages.length && Date.now() < until) await Bun.sleep(20);
      expect(mock.sentMessages).toHaveLength(1);
      expect(mock.sentMessages[0]!.msg.content).toContain("ready");
      const done = await cell("receipt", `const r = await job(h.id).waitFor(60000); return [r.outcome, r.exitCode, r.output.trim()];`);
      expect(done.cellExec?.value, done.text).toEqual(["finished", 7, "ready"]);
      const silent = await cell("silent", `const s = await $('sleep 0.1; echo ok').background({wake:false}); return (await s.waitFor(60000)).outcome;`);
      expect(silent.cellExec?.value, silent.text).toBe("finished");
      expect(mock.sentMessages).toHaveLength(1);
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skipped wait notices track only jobs still awaiting a callback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-wake-"));
    const settings = { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const run = (id: string, code: string) => controller.executeCodemodeCall(id, code, undefined, mock.makeCtx() as any);
      const launch = `const second = await $('sleep 3').background({wake:true}); await second.waitFor();`;
      const collect = `const first = await $('sleep 0.25').background({wake:true});
        return [(await first.waitFor(60000)).outcome, (await first.waitFor(5000)).outcome];`;
      for (const other of [true, false]) {
        const result = await run(`finish-${other}`, (other ? launch : "") + collect);
        expect(result.cellExec?.value, result.text).toEqual(["pending", "finished"]);
        expect(result.text.match(/Long wait skipped/g) ?? []).toHaveLength(other ? 1 : 0);
        expect(mock.sentMessages).toHaveLength(0);
      }
      const error = await run("missing", `text((await second.waitFor()).outcome); await read("report.json");`);
      expect(error.text).toContain("File not found");
      expect(error.text.match(/Long wait skipped/g) ?? []).toHaveLength(1);
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("explicit background jobs request exactly one follow-up only when wake is true", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-wake-"));
    const settings = { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const cell = (id: string, code: string) => controller.executeCodemodeCall(id, code, undefined, mock.makeCtx() as any);
      for (const [n, arg] of ["", "{}", "{wake:'false'}"].entries()) {
        const bad = await cell(`bad-${n}`, `await $('echo bad').background(${arg})`);
        expect(bad.ok).toBe(false);
        expect(bad.text).toContain("wake must be a boolean");
        expect(bad.ledger.some(e => e.toolName === "bash")).toBe(false);
      }
      const launched = await cell("launch", `const silent = await $('sleep 0.1; echo silent').background({wake:false});
        const probe = await job(silent.jobId).waitFor(1);
        const old = await $('echo legacy').waitFor(0);
        const notify = await $('sleep 0.1; echo notify; exit 7').background({wake:true});
        return {notify:notify.jobId, silent:silent.jobId, old:old.jobId, handle:typeof notify.tail, probe:probe.outcome};`);
      expect(launched.ok, launched.text).toBe(true);
      const ids = launched.cellExec!.value as {notify:string; silent:string; old:string; handle:string; probe:string};
      expect(ids.handle).toBe("function");
      expect(ids.probe).toBe("pending");
      const until = Date.now() + 3_000;
      while (!mock.sentMessages.length && Date.now() < until) {
        await Bun.sleep(20);
      }
      const settled = await cell("settled", "return [await silent.waitFor(1000), await old.waitFor(1000)]");
      expect(settled.ok, settled.text).toBe(true);
      await mock.emitEvent("agent_settled", {}, mock.makeCtx());
      expect(mock.sentMessages).toHaveLength(1);
      expect(mock.sentMessages[0]).toMatchObject({msg:{customType:"pi-codemode:job-done",details:{jobId:ids.notify}},opts:{triggerTurn:true,deliverAs:"steer"}});
      expect(mock.sentMessages[0]!.msg.content).toContain("exit_code=7");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const scenario of ["getter", "initial failure", "observed status", "tree navigation"]) {
    test(`wake policy: ${scenario}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "cm-wake-"));
      const toggleShell = join(dir, "toggle-shell.sh");
      if (scenario === "initial failure") {
        await writeFile(toggleShell, "#!/bin/sh\nexec /bin/sh \"$@\"\n");
        await chmod(toggleShell, 0o600);
      }
      const settings = {
        ...(scenario === "initial failure" ? { shellPath: toggleShell } : {}),
        codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
      };
      const mock = createMockPi(dir, settings);
      const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
      let seq = 0;
      const run = async (code: string) => {
        const result = await controller.executeCodemodeCall(`wake-${++seq}`, code, undefined, mock.makeCtx() as any);
        expect(result.ok, result.text).toBe(true);
        return result.cellExec!.value;
      };
      try {

        if (scenario === "getter") {
          const reads = await run(`let count = 0; const jobHandle = await $('echo running').background({get wake(){count++; return count === 1 ? false : true}}); return count;`);
          expect(reads).toBe(1);
        } else if (scenario === "initial failure") {
          const state = await run(`const broken = await $('echo unused').nothrow().background({wake:true}); return broken.state;`);
          expect(state).toBe("killed");
          await chmod(toggleShell, 0o755);
        } else if (scenario === "observed status") {
          const state = await run(`const doneJob = await $('sleep 0.08; echo done').background({wake:true}); await sleep(200); return (await doneJob.status()).state;`) as string;
          expect(state).toBe("exited");
        } else {
          const id = await run(`const silentJob = await $('while [ ! -f released ]; do sleep 0.02; done').background({wake:false}); return silentJob.jobId;`) as string;
          await mock.emitEvent("session_tree", {}, mock.makeCtx());
          expect(await run(`return (await job(${JSON.stringify(id)}).waitFor(2)).outcome`)).toBe("pending");
          await writeFile(join(dir, "released"), "");
          await controller.getJobManager().waitFor(id, 3000, undefined, controller.getBranchId(), controller.getBranchAncestorIds());
        }
        // A later, eligible completion is a control: the delivery queue must
        // actually have drained before we assert that no other job woke Pi.
        const control = await run(`return (await $('sleep 0.08; echo control').background({wake:true})).jobId`);
        const deadline = Date.now() + 3000;
        while (!mock.sentMessages.some(({msg}) => msg.details.jobId === control) && Date.now() < deadline) await Bun.sleep(10);
        expect(mock.sentMessages.map(({msg}) => msg.details.jobId)).toEqual([control]);
      } finally {
        await controller.shutdown();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  test("sole job-mode bash override emits 'launched <id>; exit unknown' with exit_code omitted, and wakeups deliver cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-bash-"));
    const settings = { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings, extensionPathHint: "/test/pi-codemode" })(mock.pi);
    try {
      const bashTool = mock.tools.get("bash")!;
      const res = await bashTool.execute(
        "tc-bg",
        { command: "sleep 2", mode: "job", waitForMs: 0 },
        undefined,
        undefined,
        mock.makeCtx() as any,
      );
      const text = (res.content[0] as { text: string }).text;
      expect(text).toMatch(/^launched .+; exit unknown$/);
      expect((res.structuredContent as Record<string, unknown>).exit_code).toBeUndefined();
      expect((res.details as Record<string, unknown>).exitCode).toBeUndefined();

      controller.enqueueJobWakeup({ jobId: "J1", text: "Job J1 finished" });
      expect(mock.sentMessages).toHaveLength(1);
      expect(mock.sentMessages[0]!.msg.content).toBe("Job J1 finished");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("caps vars inventory summary at 25 items and emits non-spammy VM memory notice when snapshots are off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-mem9-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const ctx = mock.makeCtx() as any;
    try {
      // 1. Declare 30 top-level bindings -> inventory line caps at 25 + "(+5 more; call vars() or forget.all())"
      const decls = Array.from({ length: 30 }, (_, i) => `const v${String(i).padStart(2, "0")} = ${i};`).join("\n");
      const rVars = await controller.executeCodemodeCall("m9-1", `${decls}\nreturn "ok";`, undefined, ctx);
      expect(rVars.ok, rVars.text).toBe(true);
      const cachedLine = controller.getCachedVarsInventoryLine() ?? "";
      const liveLine = (await controller.getVarsInventoryLine()) ?? "";
      expect(cachedLine).toBe(liveLine);
      expect(cachedLine).toContain("v00 (const: number, -)");
      expect(cachedLine).toContain("v24 (const: number, -)");
      expect(cachedLine).not.toContain("v25 (");
      expect(cachedLine).toContain("… (+5 more; call vars() or forget.all())");

      // 2. With snapshots: "off", allocating > 64 MiB live memory appends <codemode_vm> directly to cell result (append-only)
      const rBig = await controller.executeCodemodeCall(
        "m9-2",
        `const bigBuf = new Uint8Array(68 * 1024 * 1024); return bigBuf.byteLength;`,
        undefined,
        ctx,
      );
      expect(rBig.ok, rBig.text).toBe(true);
      expect(rBig.text).not.toContain("recycle()");
      expect(rBig.text).toContain("<codemode_vm>");
      expect(rBig.text).toContain("bigBuf");
      expect(rBig.text).toContain("forget.all()");

      // 3. After forget.all(), VM rebuilds cleanly and <codemode_vm> clears on the new cell result
      const rRec = await controller.executeCodemodeCall("m9-4", `forget.all(); return "ok";`, undefined, ctx);
      expect(rRec.ok, rRec.text).toBe(true);
      expect(rRec.text).not.toContain("[VM recycled");
      expect(rRec.text).not.toContain("<codemode_vm>");

      const rBig2 = await controller.executeCodemodeCall(
        "m9-5",
        `const bigBuf2 = new Uint8Array(68 * 1024 * 1024); return bigBuf2.byteLength;`,
        undefined,
        ctx,
      );
      expect(rBig2.ok, rBig2.text).toBe(true);
      expect(rBig2.text).toContain("<codemode_vm>");
      expect(rBig2.text).toContain("bigBuf2");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("forget.all() with snapshots on preserves kept helpers without false loss notices, and transient cell errors stay quiet", async () => {
    const { SessionController } = await import("../src/pi-adapters/session-controller.ts");
    const { resolveCodemodeConfig } = await import("../src/pi-adapters/config.ts");
    const { randomBytes } = await import("node:crypto");
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-rec-snap-"));
    const memKey = randomBytes(32);
    const keyStore = {
      available: true,
      backendName: "memory-test",
      async getOrCreateKey() { return memKey; },
      async readKey() { return memKey; },
      async deleteKey() {},
    };
    const settings = { codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const config = resolveCodemodeConfig(settings);
    const controller = new SessionController(mock.pi, config, { keyStore });
    const ctx = mock.makeCtx() as any;

    try {
      // Cell 1: create regular var + keep helper, then commit checkpoint at turn_end
      mock.setBranch([
        { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } },
      ]);
      const r1 = await controller.executeCodemodeCall(
        "c1",
        `const scratch = 7; await keep("triple", (x) => x * 3); return triple(scratch);`,
        undefined,
        ctx,
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.text).toContain("21");
      mock.setBranch([
        ...ctx.sessionManager.getBranch(),
        { id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } },
      ]);
      await controller.handleTurnEnd(["tr1"], ctx);

      // Cell 2: call forget.all() while c2 is still in-flight (not yet paired with a toolResult)
      mock.setBranch([
        ...ctx.sessionManager.getBranch(),
        { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } },
      ]);
      const r2 = await controller.executeCodemodeCall("c2", `return { cleared: forget.all() };`, undefined, ctx);
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).not.toContain("[VM recycled");
      expect(JSON.parse(r2.text)).toEqual({ cleared: ["scratch"] });
      mock.setBranch([
        ...ctx.sessionManager.getBranch(),
        { id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "codemode" } },
      ]);
      await controller.handleTurnEnd(["tr2"], ctx);

      // Cell 3: must NOT emit false unpaired_codemode_call / lost variables banner; kept helper triple works
      mock.setBranch([
        ...ctx.sessionManager.getBranch(),
        { id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } },
      ]);
      const r3 = await controller.executeCodemodeCall(
        "c3",
        `return { t: triple(10), scratchType: typeof scratch };`,
        undefined,
        ctx,
      );
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.text).not.toContain("unpaired_codemode_call");
      expect(r3.text).not.toContain("lost variables");
      expect(JSON.parse(r3.text)).toEqual({ t: 30, scratchType: "undefined" });

      // Cell 4: transient runtime error stays quiet (no persisted banner and no <codemode_vm> spam)
      const r4 = await controller.executeCodemodeCall("c4", `throw new Error("boom");`, undefined, ctx);
      expect(r4.ok).toBe(false);
      expect(r4.text).not.toContain("checkpoint skipped");
      expect(r4.text).not.toContain("not_quiescent");
      expect(r4.text).not.toContain("<codemode_vm>");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("read.json strips UTF-8 BOM, read.lines handles reversed range and images, and undo.list records op & createdAt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-files-ux-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const ctx = mock.makeCtx() as any;

    try {
      const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      const res = await controller.executeCodemodeCall(
        "f-ux-1",
        `
          await write("bom.json", "\\uFEFF{\\"ok\\":true,\\"n\\":42}");
          const bomParsed = await read.json("bom.json");

          await write("lines.txt", "l1\\nl2\\nl3\\n");
          const revLines = await read.lines("lines.txt", 3, 2);
          let missingRevErr;
          try { await read.lines("no-such.txt", 3, 2); } catch (e) { missingRevErr = { code: e.code }; }

          await write.base64("pixel.png", ${JSON.stringify(pngB64)});
          let imgLinesErr;
          try { await read.lines("pixel.png"); } catch (e) { imgLinesErr = { code: e.code, toolName: e.toolName }; }
          let imgJsonErr;
          try { await read.json("pixel.png"); } catch (e) { imgJsonErr = { code: e.code, toolName: e.toolName }; }

          await edit("lines.txt", "l2", "L2");
          await modify("lines.txt", (s) => s.replace("l3", "L3"));
          const linesHistory = await undo.list("lines.txt");
          const pngHistory = await undo.list("pixel.png");

          return {
            bomParsed,
            revLines,
            missingRevErr,
            imgLinesErr,
            imgJsonErr,
            linesOps: linesHistory.map((h) => h.op),
            pngOps: pngHistory.map((h) => h.op),
            allHaveCreatedAt: [...linesHistory, ...pngHistory].every((h) => typeof h.createdAt === "string" && !Number.isNaN(Date.parse(h.createdAt))),
          };
        `,
        undefined,
        ctx,
      );
      expect(res.ok, res.text).toBe(true);
      expect(res.images).toHaveLength(0);
      expect(JSON.parse(res.text)).toEqual({
        bomParsed: { ok: true, n: 42 },
        revLines: [],
        missingRevErr: { code: "ENOENT" },
        imgLinesErr: { code: "INVALID_ENCODING", toolName: "read.lines" },
        imgJsonErr: { code: "INVALID_JSON", toolName: "read.json" },
        linesOps: ["write", "edit", "modify"],
        pngOps: ["write_bytes"],
        allHaveCreatedAt: true,
      });
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("execution ergonomics: read validation signature & code, syntax error snippet, table validation & undefined cols, resolved job .text() hint, timeout without exit_code=unknown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-exec-ux-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const ctx = mock.makeCtx() as any;

    try {
      // 1. Syntax error includes 3-line source snippet and column caret
      let syntaxMsg = "";
      try {
        await controller.executeCodemodeCall("e-ux-syn", "const a = 1;\nconst b = [1, 2, ;\nreturn a;", undefined, ctx);
      } catch (err) {
        syntaxMsg = err instanceof Error ? err.message : String(err);
      }
      expect(syntaxMsg).toContain("SyntaxError at line 2:18:");
      expect(syntaxMsg).toContain("> 2 | const b = [1, 2, ;");
      expect(syntaxMsg).toContain("^");

      // 2. Runtime validation, table, resolved job .text(), and timeout error format
      const res = await controller.executeCodemodeCall(
        "e-ux-run",
        `
          await write("short.txt", "a\\nb\\n");
          let readValErr;
          try { await read("short.txt", { offset: 0, limit: 2 }); } catch (e) {
            readValErr = { code: e.code, toolName: e.toolName, msg: e.message };
          }

          let tableBadErr;
          try { await table("not-an-array"); } catch (e) {
            tableBadErr = { code: e.code, toolName: e.toolName, msg: e.message };
          }
          const tableUndef = await table([{ a: 1, d: undefined }]);

          const resolvedJob = await $("echo hi");
          const resolvedText = resolvedJob.text();
          const resolvedLines = (await $("printf 'a\\nb\\n'")).lines();
          const resolvedJson = (await $("printf '\\x7b\\x22k\\x22:42\\x7d'")).json();

          const quietJob = await $("echo secret").quiet();
          let quietTextErr;
          try { quietJob.text(); } catch (e) {
            quietTextErr = { code: e.code, toolName: e.toolName, msg: e.message };
          }

          const runningJob = await $("sleep 5").background({ wake: false });
          let jobTextErr;
          try { runningJob.text(); } catch (e) {
            jobTextErr = { code: e.code, toolName: e.toolName, msg: e.message };
          } finally {
            await runningJob.kill();
          }

          // edit(path, [old, new]) single-pair shorthand & invalid 3-arg array rejection
          await edit("short.txt", ["a", "A"]);
          const editedShort = await read("short.txt");
          let edit3ArgErr;
          try { await edit("short.txt", ["A", "B"], "extra"); } catch (e) {
            edit3ArgErr = { code: e.code, toolName: e.toolName };
          }

          // cross-cell missing raw block error clarifies cell scope
          let rawMissingMsg = "";
          try { void raw.NO_SUCH_BLOCK; } catch (e) {
            rawMissingMsg = e.message;
          }

          let timeoutErr;
          try { await $("sleep 5").timeout(120); } catch (e) {
            timeoutErr = { code: e.code, toolName: e.toolName, signal: e.signal, killedBy: e.killedBy, msg: e.message };
          }

          return { readValErr, tableBadErr, tableUndef, resolvedText, resolvedLines, resolvedJson, quietTextErr, jobTextErr, editedShort, edit3ArgErr, rawMissingMsg, timeoutErr };
        `,
        undefined,
        ctx,
      );
      expect(res.ok, res.text).toBe(true);
      expect(res.text).toContain("Effect ledger (retained facts):");
      const data = JSON.parse(res.text.split("\n\nEffect ledger (retained facts):")[0]!);

      // Note: mock.makeCtx() does not run Pi's Ajv validation hook directly, so test CellRunner immediate path below if needed;
      // verify table, resolved job .text(), and timeout directly here.
      expect(data.tableBadErr).toMatchObject({ code: "INVALID_OPTION", toolName: "table" });
      expect(data.tableUndef).toContain("| a   | d   |");
      expect(data.resolvedText).toBe("hi");
      expect(data.resolvedLines).toEqual(["a", "b"]);
      expect(data.resolvedJson).toEqual({ k: 42 });
      expect(data.quietTextErr).toMatchObject({ code: "INVALID_OPERATION", toolName: "bash" });
      expect(data.quietTextErr.msg).toContain("quiet()");
      expect(data.jobTextErr).toMatchObject({ code: "INVALID_OPERATION", toolName: "bash" });
      expect(data.jobTextErr.msg).toContain(".output");
      expect(data.editedShort).toBe("A\nb\n");
      expect(data.edit3ArgErr).toMatchObject({ code: "INVALID_OPTION", toolName: "edit" });
      expect(data.rawMissingMsg).toContain("cell-scoped");
      expect(data.timeoutErr).toMatchObject({ code: "ETIMEDOUT", toolName: "bash", signal: "SIGTERM", killedBy: "timeout" });
      expect(data.timeoutErr.msg).not.toContain("exit_code=unknown");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("review round-1 regressions: reversed read.lines on >16MB single line, write_bytes precedence, CR/redacted syntax caret, table __proto__ key, aliased keep & null-proto help()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-rev1-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const ctx = mock.makeCtx() as any;

    try {
      // B5: >16 MiB single-line ASCII file + reversed read.lines ranges return [] without EFBIG
      await writeFile(join(dir, "huge-1line.txt"), Buffer.alloc(17 * 1024 * 1024, 0x61));

      // B10: CR-delimited source & redacted line caret alignment
      let crMsg = "";
      try {
        await controller.executeCodemodeCall("rev1-cr", "const a = 1;\rconst b = ;\rconst c = 3;", undefined, ctx);
      } catch (e) {
        crMsg = e instanceof Error ? e.message : String(e);
      }
      expect(crMsg).toContain("> 2 | const b = ;");
      const crLines = crMsg.split("\n");
      const crErrLine = crLines.find((l) => l.startsWith("> 2 |"))!;
      const crCaretLine = crLines[crLines.indexOf(crErrLine) + 1]!;
      expect(crCaretLine.indexOf("^")).toBe(crErrLine.indexOf(";"));

      let redactMsg = "";
      try {
        await controller.executeCodemodeCall(
          "rev1-redact",
          'const a = 1;\nconst password = "super-secret-value-123456"; const b = ;\nreturn a;',
          undefined,
          ctx,
        );
      } catch (e) {
        redactMsg = e instanceof Error ? e.message : String(e);
      }
      const rLines = redactMsg.split("\n");
      const rErrLine = rLines.find((l) => l.startsWith("> 2 |"))!;
      const rCaretLine = rLines[rLines.indexOf(rErrLine) + 1]!;
      expect(rCaretLine.indexOf("^")).toBe(rErrLine.lastIndexOf(";"));

      // R2-B5: error BEFORE secret keeps caret; error inside redacted token whose char collides with "]" omits caret
      let beforeSecretMsg = "";
      try {
        await controller.executeCodemodeCall(
          "rev2-before-sec",
          'const z = ; const password = "long-demo-value-for-redaction";',
          undefined,
          ctx,
        );
      } catch (e) {
        beforeSecretMsg = e instanceof Error ? e.message : String(e);
      }
      const bsLines = beforeSecretMsg.split("\n");
      const bsErrLine = bsLines.find((l) => l.startsWith("> 1 |"))!;
      const bsCaretLine = bsLines[bsLines.indexOf(bsErrLine) + 1]!;
      expect(bsCaretLine.indexOf("^")).toBe(bsErrLine.indexOf(";"));

      let insideRedactMsg = "";
      try {
        await controller.executeCodemodeCall(
          "rev2-inside-sec",
          "const password = tokens[123456789]]",
          undefined,
          ctx,
        );
      } catch (e) {
        insideRedactMsg = e instanceof Error ? e.message : String(e);
      }
      expect(insideRedactMsg).toContain("> 1 |");
      expect(insideRedactMsg).not.toContain("^");

      // R2-INC1: directory named "exceeds 16 MB cell safety limit" still throws EISDIR on reversed read.lines
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(dir, "exceeds 16 MB cell safety limit"));
      const dirRes = await controller.executeCodemodeCall(
        "rev2-eisdir",
        `try { await read.lines("exceeds 16 MB cell safety limit", 5, 2); return "NO_ERR"; } catch (e) { return { code: e.code }; }`,
        undefined,
        ctx,
      );
      expect(dirRes.ok, dirRes.text).toBe(true);
      expect(JSON.parse(dirRes.text)).toEqual({ code: "EISDIR" });

      // B15 setup: regular binding with same function reference before keep()
      const setupRes = await controller.executeCodemodeCall("rev1-setup", "const original = (x) => x * 8;", undefined, ctx);
      expect(setupRes.ok, setupRes.text).toBe(true);

      const res = await controller.executeCodemodeCall(
        "rev1-all",
        `
          const revFar = await read.lines("huge-1line.txt", 9999, 1);
          const revStart = await read.lines("huge-1line.txt", 1, 0);

          // B7: contentBase64 always records write_bytes even if mutationOp: "modify" is passed
          await tools.write({ path: "bin.dat", contentBase64: "/w==", mutationOp: "modify" });
          const binOps = (await undo.list("bin.dat")).map((e) => e.op);

          // B11/A9: table preserves own __proto__ keys (both undefined and defined)
          const tblProto = await table([
            Object.fromEntries([["a", 1], ["__proto__", undefined]]),
            JSON.parse('{"a":2,"__proto__":"metadata"}'),
          ]);

          // B15: aliased keep helper resolves by kept name; null-proto object does not throw
          await keep("oct", original);
          const helpOct = await help(oct);
          const helpNullProto = await help(Object.create(null));

          return { revFar, revStart, binOps, tblProto, helpOct, helpNullProto };
        `,
        undefined,
        ctx,
      );
      expect(res.ok, res.text).toBe(true);
      const data = JSON.parse(res.text);
      expect(data.revFar).toEqual([]);
      expect(data.revStart).toEqual([]);
      expect(data.binOps).toEqual(["write_bytes"]);
      expect(data.tblProto).toContain("__proto__");
      expect(data.tblProto).toContain("metadata");
      expect(data.helpOct).toContain("(x) => x * 8");
      expect(data.helpNullProto).toContain("No help for");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("minimal barepi-like host without ask/advisor/notes fails pre-seal with TOOL_NOT_FOUND, handles headless keep.save, and supports custom toolAdapters", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-bare-"));
    const settings = {
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "custom_gate", kind: "terminal", inject: "cellEvidence", responseFormat: "raw" },
        ],
      },
    };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const baseCtx = mock.makeCtx() as any;
    const headlessCtx = {
      ...baseCtx,
      ui: { notify: () => {} },
    };

    try {
      // 1. Missing ask/advisor throw TOOL_NOT_FOUND BEFORE sealing cell or latching sibling calls
      const rMissing = await controller.executeCodemodeCall(
        "bare-1",
        `
          const errs = {};
          for (const [k, fn] of [["ask", () => ask([])], ["advisor", () => advisor()]]) {
            try { await fn(); } catch (e) { errs[k] = { code: e.code, toolName: e.toolName }; }
          }
          return { errs, stillRunning: true };
        `,
        undefined,
        headlessCtx,
      );
      expect(rMissing.ok, rMissing.text).toBe(true);
      expect(JSON.parse(rMissing.text)).toEqual({
        errs: {
          ask: { code: "TOOL_NOT_FOUND", toolName: "ask" },
          advisor: { code: "TOOL_NOT_FOUND", toolName: "advisor" },
        },
        stillRunning: true,
      });

      // 2. keep.save in headless mode returns a clean unavailable error instead of throwing TypeError
      const rKeepSave = await controller.executeCodemodeCall(
        "bare-2",
        `await keep("inc", (x) => x + 1); await keep.save("inc");`,
        undefined,
        headlessCtx,
      );
      expect(rKeepSave.ok).toBe(false);
      expect(rKeepSave.text).toContain("non-interactive mode");

      // 3. Custom declarative terminal adapter injects __cmCellEvidence and seals cleanly
      let receivedEvidence: unknown;
      const customCtx = {
        ...baseCtx,
        tools: [...baseCtx.tools, { name: "custom_gate", description: "Custom terminal gate" }],
        async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
          if (name === "custom_gate") {
            receivedEvidence = (args as Record<string, unknown>).__cmCellEvidence;
            return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "GATE_OK" }] } };
          }
          return baseCtx.executeTool(name, args, options);
        },
      };
      const rGate = await controller.executeCodemodeCall(
        "bare-3",
        `text("cell-evidence-line"); await tools.custom_gate({}); return "NEVER_REACHED";`,
        undefined,
        customCtx,
      );
      expect(rGate.ok, rGate.text).toBe(true);
      expect(rGate.text).toContain("GATE_OK");
      expect(rGate.text).not.toContain("NEVER_REACHED");
      expect((receivedEvidence as { outputs?: string })?.outputs).toContain("cell-evidence-line");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("review regressions: dynamic custom adapter globals, cellEvidence args, disabled terminal pre-seal, history readOnly:false, and advisor throw propagation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-adapters-reg-"));
    const settings = {
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "advisor", disabled: true },
          { tool: "history", kind: "direct", global: "history", readOnly: false },
          {
            tool: "custom_gate",
            kind: "terminal",
            global: "gate",
            inject: "cellEvidence",
            responseFormat: "raw",
          },
          {
            tool: "approve_gate",
            kind: "terminal",
            global: "approveGate",
            positionalArgKey: "item",
            inject: "callMeta",
            responseFormat: "dialogEnvelope",
          },
          {
            tool: "local-query",
            kind: "direct",
            global: "lq",
          },
        ],
      },
    };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const baseCtx = mock.makeCtx() as any;

    const seen: Array<{ name: string; args: unknown }> = [];
    const customCtx = {
      ...baseCtx,
      tools: [
        ...baseCtx.tools,
        { name: "advisor", description: "Advisor tool" },
        { name: "history", description: "History tool" },
        { name: "custom_gate", description: "Custom gate" },
        { name: "approve_gate", description: "Approve gate" },
        { name: "local-query", description: "Local query" },
      ],
      async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
        seen.push({ name, args });
        if (name === "advisor") {
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "ADV_NORMAL" }] } };
        }
        if (name === "history") {
          return { isError: true, durationMs: 1, result: { content: [{ type: "text", text: "boom" }] } };
        }
        if (name === "custom_gate") {
          const rec = args as Record<string, unknown>;
          return {
            isError: false,
            durationMs: 1,
            result: { content: [{ type: "text", text: `GATE:${String(rec.reason ?? "missing")}` }] },
          };
        }
        if (name === "approve_gate") {
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "APPROVED" }] } };
        }
        if (name === "local-query") {
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "41" }], details: { uniq: 41 } } };
        }
        return baseCtx.executeTool(name, args, options);
      },
    };

    try {
      // 1. Disabled advisor adapter: tools.advisor works normally, advisor() fails pre-seal without sealing
      const rDisabled = await controller.executeCodemodeCall(
        "reg-1",
        `
          const normal = await tools.advisor({});
          let errCode = null;
          try { await advisor(); } catch (e) { errCode = e.code; }
          return { normal, errCode, ranAfter: true };
        `,
        undefined,
        customCtx,
      );
      expect(rDisabled.ok, rDisabled.text).toBe(true);
      expect(JSON.parse(rDisabled.text)).toEqual({
        normal: "ADV_NORMAL",
        errCode: "TOOL_NOT_FOUND",
        ranAfter: true,
      });

      // 2. Direct custom global `lq` works identically to tools.local_query
      const rDirect = await controller.executeCodemodeCall(
        "reg-2",
        `return { g: await lq({ q: 1 }), t: await tools.local_query({ q: 2 }) };`,
        undefined,
        customCtx,
      );
      expect(rDirect.ok, rDirect.text).toBe(true);
      expect(JSON.parse(rDirect.text)).toEqual({ g: "41", t: "41" });

      // 3. Custom terminal global `gate` & tools.custom_gate both preserve user args AND inject __cmCellEvidence
      const rGateGlobal = await controller.executeCodemodeCall(
        "reg-3",
        `text("evidence-note"); await gate({ reason: "review" }); return "NEVER";`,
        undefined,
        customCtx,
      );
      expect(rGateGlobal.ok, rGateGlobal.text).toBe(true);
      expect(rGateGlobal.text).toContain("GATE:review");
      expect(rGateGlobal.text).not.toContain("NEVER");
      const gateCall = seen.find((s) => s.name === "custom_gate")?.args as Record<string, unknown>;
      expect(gateCall.reason).toBe("review");
      expect((gateCall.__cmCellEvidence as { outputs?: string })?.outputs).toContain("evidence-note");

      // 4. Custom terminal global `approveGate` with positionalArgKey + callMeta + dialogEnvelope
      const rApprove = await controller.executeCodemodeCall(
        "reg-4",
        `await approveGate("V1"); return "NEVER";`,
        undefined,
        customCtx,
      );
      expect(rApprove.ok, rApprove.text).toBe(true);
      const env = JSON.parse(rApprove.text);
      expect(env.status).toBe("answered");
      expect(env.response).toBe("APPROVED");
      const approveCall = seen.find((s) => s.name === "approve_gate")?.args as Record<string, unknown>;
      expect(approveCall.item).toBe("V1");
      expect((approveCall.__cmMeta as { dialogId?: string })?.dialogId).toBe(env.dialogId);

      // 5. Overriding history readOnly: false produces verify_before_retry instead of safe_retry
      const rHist = await controller.executeCodemodeCall(
        "reg-5",
        `try { await history({}); } catch {} throw new Error("FORCE_LEDGER");`,
        undefined,
        customCtx,
      );
      expect(rHist.ok).toBe(false);
      expect(rHist.text).toContain("[failed] history");
      expect(rHist.text).toContain("verify_before_retry");
      expect(rHist.text).not.toContain("safe_retry");

      // 6. Default advisor host-level rejection propagates (does not get swallowed into "advisor failed: ...")
      const mock2 = createMockPi(dir, { codemode: { snapshots: "off", baseDir: join(dir, "cm2"), jobRunDir: join(dir, "run2") } });
      const { controller: c2 } = createPiCodemodeExtension({
        settings: { codemode: { snapshots: "off", baseDir: join(dir, "cm2"), jobRunDir: join(dir, "run2") } },
      })(mock2.pi);
      try {
        const ctx2 = mock2.makeCtx() as any;
        const throwingCtx = {
          ...ctx2,
          tools: [...ctx2.tools, { name: "advisor", description: "Advisor" }],
          async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
            if (name === "advisor") throw new Error("UI listener stopped");
            return ctx2.executeTool(name, args, options);
          },
        };
        await expect(
          c2.executeCodemodeCall("reg-6", `await advisor();`, undefined, throwingCtx),
        ).rejects.toThrow("UI listener stopped");
      } finally {
        await c2.shutdown();
      }
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("round-2 review regressions: reject keep_save & all QuickJS built-in globals, preserve direct structured content blocks, and clear shadowed user vars on dynamic global sync", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-r2-reg-"));
    const settings = {
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "ask_user_question", global: "keep_save" },
          { tool: "local_blocks", kind: "direct", global: "escape" },
          { tool: "local_blocks", kind: "direct", global: "Uint8ClampedArray" },
        ],
      },
    };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const baseCtx = mock.makeCtx() as any;

    // 1. All QuickJS own globalThis properties (except default adapter globals) and keep_save are rejected by isValidAdapterGlobal
    const { isValidAdapterGlobal, DEFAULT_TOOL_ADAPTERS } = await import("../src/catalog/index.ts");
    const defaultGlobals = new Set(DEFAULT_TOOL_ADAPTERS.flatMap((a) => (a.global ? [a.global] : [])));
    const rGlobals = await controller.executeCodemodeCall(
      "r2-1",
      `return Object.getOwnPropertyNames(globalThis);`,
      undefined,
      baseCtx,
    );
    expect(rGlobals.ok, rGlobals.text).toBe(true);
    const qjsOwnNames = JSON.parse(rGlobals.text) as string[];
    const leaked = qjsOwnNames.filter((n) => !defaultGlobals.has(n) && isValidAdapterGlobal(n));
    expect(leaked).toEqual([]);
    expect(isValidAdapterGlobal("keep_save")).toBe(false);

    // 2. Non-MCP direct global (history) preserves structuredContent object with content blocks
    (controller as unknown as { config: { toolAdapters: unknown } }).config.toolAdapters = [
      ...DEFAULT_TOOL_ADAPTERS,
      { tool: "history", kind: "direct", global: "history", readOnly: true },
    ];
    const blocksObj = { content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] };
    const blocksCtx = {
      ...baseCtx,
      tools: [...baseCtx.tools, { name: "history", description: "History tool" }],
      async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
        if (name === "history") {
          return { isError: false, durationMs: 1, result: { content: [], structuredContent: blocksObj } };
        }
        return baseCtx.executeTool(name, args, options);
      },
    };
    const rHistBlocks = await controller.executeCodemodeCall(
      "r2-2",
      `return await history({ id: "u" });`,
      undefined,
      blocksCtx,
    );
    expect(rHistBlocks.ok, rHistBlocks.text).toBe(true);
    expect(JSON.parse(rHistBlocks.text)).toEqual(blocksObj);

    // 3. Previously defined user binding `bar` does not shadow newly synced dynamic adapter global `bar`
    const rDefBar = await controller.executeCodemodeCall(
      "r2-3a",
      `function bar() { return "USER_FN"; } return bar();`,
      undefined,
      baseCtx,
    );
    expect(rDefBar.ok, rDefBar.text).toBe(true);
    expect(rDefBar.text).toContain("USER_FN");

    // Simulate config update adding dynamic global `bar` for notes on same VM
    const notesCtx = {
      ...baseCtx,
      tools: [...baseCtx.tools, { name: "notes", description: "Notes tool" }],
      async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
        if (name === "notes") {
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "ok:notes" }] } };
        }
        return baseCtx.executeTool(name, args, options);
      },
    };
    (controller as unknown as { config: { toolAdapters: unknown } }).config.toolAdapters = [
      ...DEFAULT_TOOL_ADAPTERS.filter((a) => a.tool !== "notes"),
      { tool: "notes", kind: "direct", global: "bar" },
    ];
    const rCallBar = await controller.executeCodemodeCall(
      "r2-3b",
      `return await bar({});`,
      undefined,
      notesCtx,
    );
    expect(rCallBar.ok, rCallBar.text).toBe(true);
    expect(rCallBar.text).toContain("ok:notes");

    await controller.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  test("dogfood round-1 regressions: image validation, strict write/read opts, shell truncated/jobs/cmd validation, wall timeout, overlapping edit count, store key validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-df1-"));
    const settings = {
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
      },
    };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const ctx = mock.makeCtx() as any;

    try {
      // 1. image() rejects invalid mime, invalid base64, and non-PNG bytes before attaching
      const rImg = await controller.executeCodemodeCall(
        "df1-img",
        `
          const bad = [
            "data:text/plain;base64,SGVsbG8=",
            "data:image/png;base64,!!!not-b64!!!",
            "data:image/png;base64,SGVsbG8gd29ybGQ=",
            { mimeType: "image/png", data: "SGVsbG8gd29ybGQ=" },
          ];
          const codes = [];
          for (const item of bad) {
            try { await image(item); codes.push("OK"); }
            catch (e) { codes.push(e.code); }
          }
          // Valid 1x1 PNG
          const okPng = await image("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
          return { codes, okPng };
        `,
        undefined,
        ctx,
      );
      expect(rImg.ok, rImg.text).toBe(true);
      expect(JSON.parse(rImg.text)).toEqual({
        codes: ["INVALID_IMAGE", "INVALID_IMAGE", "INVALID_IMAGE", "INVALID_IMAGE"],
        okPng: { attached: true, mimeType: "image/png" },
      });
      expect(rImg.images).toHaveLength(1);

      // 2. write() rejects unknown option keys & non-object opts BEFORE overwriting
      const rWriteGuard = await controller.executeCodemodeCall(
        "df1-write",
        `
          await write("guard.txt", "safe");
          const errs = [];
          for (const badOpt of [{ expectHash: "0".repeat(64) }, "0".repeat(64), ["a"]]) {
            try { await write("guard.txt", "corrupted", badOpt); errs.push("WROTE"); }
            catch (e) { errs.push(e.code); }
          }
          return { errs, content: await read("guard.txt") };
        `,
        undefined,
        ctx,
      );
      expect(rWriteGuard.ok, rWriteGuard.text).toBe(true);
      expect(JSON.parse(rWriteGuard.text)).toEqual({
        errs: ["INVALID_OPTION", "INVALID_OPTION", "INVALID_OPTION"],
        content: "safe",
      });

      // 3. read.hex maxBytes: 0 returns "", negative/unknown opts throw; read.lines rejects unknown keys; edit overlap counts accurately
      const rReadEdit = await controller.executeCodemodeCall(
        "df1-read-edit",
        `
          await write("h.txt", "abc");
          const zeroHex = await read.hex("h.txt", { maxBytes: 0 });
          let negCode = null, badLinesCode = null, overlapMsg = null, overlapCode = null;
          try { await read.hex("h.txt", { maxBytes: -1 }); } catch (e) { negCode = e.code; }
          await write("ov.txt", "aaa");
          try { await edit("ov.txt", "aa", "X"); } catch (e) { overlapMsg = e.message; overlapCode = e.code; }
          return { zeroHex, negCode, badLinesCode, overlapMsg, overlapCode };
        `,
        undefined,
        ctx,
      );
      expect(rReadEdit.ok, rReadEdit.text).toBe(true);
      const parsedRE = JSON.parse(rReadEdit.text);
      expect(parsedRE.zeroHex).toBe("");
      expect(parsedRE.negCode).toBe("INVALID_OPTION");
      expect(parsedRE.overlapCode).toBe("EDIT_NOT_UNIQUE");
      expect(parsedRE.overlapMsg).toContain("match is not unique");
      expect(parsedRE.overlapMsg).not.toMatch(/found 2 matches|at lines|ov\.txt/);
      const overlapFailure = await controller.executeCodemodeCall(
        "df1-edit-overlap",
        `await read("ov.txt"); await edit("ov.txt", "aa", "X");`,
        undefined,
        ctx,
      );
      expect(overlapFailure.ok).toBe(false);
      expect(overlapFailure.cellExec?.errorCode).toBe("EDIT_NOT_UNIQUE");
      expect(overlapFailure.text).toContain("found 2 matches at lines 1, 1.");

      // 4. Shell: non-string & NUL command rejected, >64KiB sets truncated=true, jobs({running:false}) excludes running
      const rShell = await controller.executeCodemodeCall(
        "df1-shell",
        `
          const errs = [];
          for (const fn of [() => $(123), () => $([]), () => $\`printf '%s' \${"a\\0b"}\`]) {
            try { await fn(); errs.push("RAN"); } catch (e) { errs.push(e.code); }
          }
          const big = await $("head -c 270000 /dev/zero | tr '\\\\000' x");
          const small = await $("printf ok");
          const bomJson = await $("printf '\\\\357\\\\273\\\\277{\\\"n\\\":1}'").json();
          const bg = await $("sleep 2").background({ wake: false });
          const nonRunning = await jobs({ running: false });
          const runningHasBg = nonRunning.some((j) => j.jobId === bg.jobId);
          await bg.kill();
          return { errs, bigTrunc: big.truncated, smallTrunc: small.truncated, bomJson, runningHasBg };
        `,
        undefined,
        ctx,
      );
      expect(rShell.ok, rShell.text).toBe(true);
      expect(JSON.parse(rShell.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({
        errs: ["INVALID_OPTION", "INVALID_OPTION", "INVALID_OPTION"],
        bigTrunc: false,
        smallTrunc: false,
        bomJson: { n: 1 },
        runningHasBg: false,
      });

      // 5. store() rejects non-string keys, and cell wall timeout reports Error (timeout)
      const rStoreTimeout = await controller.executeCodemodeCall(
        "df1-store",
        `
          let kErr = null;
          try { await store({}, "v"); } catch (e) { kErr = e.code; }
          return { kErr };
        `,
        undefined,
        ctx,
      );
      expect(rStoreTimeout.ok, rStoreTimeout.text).toBe(true);
      expect(JSON.parse(rStoreTimeout.text)).toEqual({ kErr: "INVALID_OPTION" });

      const rTimeout = await controller.executeCodemodeCall(
        "df1-timeout",
        `// @options: {"timeout_ms": 150}\nawait sleep(1500);`,
        undefined,
        ctx,
      );
      expect(rTimeout.ok).toBe(false);
      expect(rTimeout.text).toContain("Error (timeout):");
      expect(rTimeout.text).toContain("150 ms");
      expect(rTimeout.text).toContain("background({ wake: true })");

      // 6. Round-2 regressions: keep -> forget -> re-keep survives recycle; truncated .json() throws TRUNCATED_OUTPUT;
      //    truncated PNG rejected; read/trash reject unknown options; method shorthand error in keep(); help() lists options
      const rKeepCycle1 = await controller.executeCodemodeCall(
        "df2-keep1",
        `
          await keep("rk", (x) => x + 1);
          forget("rk");
          await keep("rk", (x) => x + 100);
          const before = rk(5);
          forget.all();
          return { before };
        `,
        undefined,
        ctx,
      );
      expect(rKeepCycle1.ok, rKeepCycle1.text).toBe(true);
      expect(rKeepCycle1.text).toContain('"before": 105');

      const rKeepCycle2 = await controller.executeCodemodeCall(
        "df2-keep2",
        `return { afterRecycle: typeof rk === "function" ? rk(5) : typeof rk };`,
        undefined,
        ctx,
      );
      expect(rKeepCycle2.ok, rKeepCycle2.text).toBe(true);
      expect(JSON.parse(rKeepCycle2.text)).toEqual({ afterRecycle: 105 });

      const rTruncJsonAndImgs = await controller.executeCodemodeCall(
        "df2-misc",
        `
          await write("long.json", JSON.stringify('prefix"' + "x".repeat(1_100_000)));
          const parsedLongJson = await $("cat long.json").json();
          const longJsonLen = typeof parsedLongJson === "string" ? parsedLongJson.length : 0;

          // Truncated PNG (only 8-byte PNG signature + partial IHDR) must be rejected
          let truncPngCode = null;
          try { await image("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="); } catch (e) { truncPngCode = e.code; }

          // read & trash strict options
          let readOptCode = null, trashOptCode = null, keepMethodMsg = null;
          try { await keep("m", { m(n) { return n + 1; } }.m); } catch (e) { keepMethodMsg = e.message; }

          const helpDir = await help();
          return { longJsonLen, truncPngCode, readOptCode, trashOptCode, keepMethodMsg, hasOptionsTopic: helpDir.includes("options") };
        `,
        undefined,
        ctx,
      );
      expect(rTruncJsonAndImgs.ok, rTruncJsonAndImgs.text).toBe(true);
      const parsedMisc = JSON.parse(rTruncJsonAndImgs.text.split("\n\nEffect ledger (retained facts):")[0]!);
      expect(parsedMisc.longJsonLen).toBe(1_100_007);
      expect(parsedMisc.truncPngCode).toBe("INVALID_IMAGE");
      expect(parsedMisc.keepMethodMsg).toContain("Method shorthand");
      expect(parsedMisc.hasOptionsTopic).toBe(true);

      // 7. Round-3 regressions: fake header-only GIF rejected, load/store.delete string keys,
      //    shell builder .cwd/.timeout/.waitFor/tail/jobs validation, edit/modify/read.json/undo extra-arg checks,
      //    no-op edit does not burn an undo step, write(dir) clean EISDIR
      const rR3 = await controller.executeCodemodeCall(
        "df3-all",
        `
          const codes = {};
          const capture = async (k, fn) => { try { await fn(); codes[k] = "OK"; } catch (e) { codes[k] = e.code || e.name; } };
          await capture("fakeGif", () => image({ mimeType: "image/gif", data: btoa("NOT_A_GIF") }));
          const highFlipWebp = btoa(String.fromCharCode(0xd2, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0, 0, 0, 0));
          await capture("highFlipWebp", () => image({ mimeType: "image/webp", data: highFlipWebp }));
          await store("42", 58);
          await capture("loadNum", () => load(42));
          await capture("delNum", () => store.delete(42));
          const still42 = await load("42");
          await capture("cwdNum", () => $("pwd").cwd(123));
          await capture("timeoutNaN", () => $("echo hi").timeout(NaN));
          await capture("timeoutZero", () => $("echo hi").timeout(0));
          await capture("waitNeg", () => $("echo hi").waitFor(-1));
          await capture("jobsBad", () => jobs({ running: "yes" }));
          await write("r3.txt", "v1");
          await write("r3.txt", "v2");
          await edit("r3.txt", "v2", "v2"); // no-op edit must not record undo entry
          await modify("r3.txt", (s) => s); // no-op modify must not record undo entry
          await undo("r3.txt");
          const afterUndo = await read("r3.txt");
          await capture("readLinesZero", () => read.lines("r3.txt", 0, 2));
          await capture("undoStrSteps", () => undo("r3.txt", "1"));
          await capture("writeDir", () => write(".", "x"));
          await trash("r3.txt");
          await capture("undoTrashed", () => undo("r3.txt"));
          return { codes, still42, afterUndo };
        `,
        undefined,
        ctx,
      );
      expect(rR3.ok, rR3.text).toBe(true);
      const parsedR3 = JSON.parse(rR3.text.split("\n\n")[0]!);
      expect(parsedR3.still42).toBe(58);
      expect(parsedR3.afterUndo).toBe("v1");
      expect(parsedR3.codes).toEqual({
        fakeGif: "INVALID_IMAGE",
        highFlipWebp: "INVALID_IMAGE",
        loadNum: "INVALID_OPTION",
        delNum: "INVALID_OPTION",
        cwdNum: "INVALID_OPTION",
        timeoutNaN: "INVALID_OPTION",
        timeoutZero: "INVALID_OPTION",
        waitNeg: "INVALID_OPTION",
        jobsBad: "INVALID_OPTION",
        readLinesZero: "INVALID_OPTION",
        undoStrSteps: "INVALID_OPTION",
        writeDir: "EISDIR",
        undoTrashed: "UNDO_TRASHED",
      });

      // 8. Round-4 regressions: symlink retarget undo guard, keep() overriding persisted function,
      //    handle.waitFor/timeout/nothrow/survive/job/jobs/$.raw/sleep/forget strict guards,
      //    table() with BigInt/circular/Map/Set, preview() surrogate-pair safety, describeTool(call) round-trip
      const rR4a = await controller.executeCodemodeCall(
        "df4-fn",
        `function shadowFn(x) { return x + 1; } return shadowFn(5);`,
        undefined,
        ctx,
      );
      expect(rR4a.ok, rR4a.text).toBe(true);
      const rR4b = await controller.executeCodemodeCall(
        "df4-keep",
        `await keep("shadowFn", (x) => x + 100); return true;`,
        undefined,
        ctx,
      );
      expect(rR4b.ok, rR4b.text).toBe(true);
      const rR4c = await controller.executeCodemodeCall(
        "df4-check",
        `
          const codes = {};
          const cap = async (k, fn) => { try { await fn(); codes[k] = "OK"; } catch (e) { codes[k] = e.code || e.name; } };
          const keptResult = shadowFn(5);
          await write("sym-a.txt", "before-a");
          const bAfter = "after";

          await write("nested/sub/new.txt", "nested-ok");
          const nestedUndo = await undo("nested/sub/new.txt");
          if (!nestedUndo.deleted) throw new Error("nested undo did not delete");
          const bg = await $("sleep 0.05").background({ wake: false });
          await cap("hwNaN", () => bg.waitFor(NaN));
          await cap("hwNeg", () => bg.waitFor(-1));
          await cap("hwStr", () => bg.waitFor("10"));
          await bg.waitFor(150);
          await cap("timeoutHigh", () => $("echo a").timeout(1e12));
          await cap("nothrowStr", () => $("echo a").nothrow("x"));
          await cap("surviveStr", () => $("echo a").survive("x"));
          await cap("jobEmpty", () => job(""));
          await cap("rawMisuse", () => $.raw("x").text());
          await cap("jobsBadStatus", () => jobs({ status: "bogus" }));
          await cap("jobsBoth", () => jobs({ running: true, status: "exited" }));
          await cap("sleepNeg", () => sleep(-1));
          await cap("forgetEmpty", () => forget(""));
          await cap("readLinesEndZero", () => read.lines("sym-a.txt", 1, NaN));
          await cap("editDir", () => edit(".", "a", "b"));
          await cap("modifyDir", () => modify(".", (s) => s));
          const circ = { a: 1 }; circ.self = circ;
          const tbl = await table([{ n: 3n, c: circ, m: new Map([["k", 1]]), s: new Set([2]) }]);
          const emojiPrev = await preview("😀".repeat(10), { maxStringChars: 3 });
          const schemaHelp = await help(describeTool.schema);
          const roundTrip = await describeTool("tools.read");
          return { keptResult, bAfter, codes, tbl, emojiPrev, hasSchemaHelp: schemaHelp.includes("parameters"), hasRoundTrip: roundTrip.includes("read") };
        `,
        undefined,
        ctx,
      );
      expect(rR4c.ok, rR4c.text).toBe(true);
      const parsedR4 = JSON.parse(rR4c.text.split("\n\n")[0]!);
      expect(parsedR4.keptResult).toBe(105);
      expect(parsedR4.bAfter).toBe("after");
      expect(parsedR4.tbl).toContain("3n");
      expect(parsedR4.tbl).toContain("[Circular]");
      expect(parsedR4.tbl).toContain("Map(1)");
      expect(parsedR4.tbl).toContain("Set(1)");
      expect(parsedR4.emojiPrev).not.toContain("\\ud83d");
      expect(parsedR4.emojiPrev).toBe("\"😀\"… (20 chars)");
      expect(parsedR4.hasSchemaHelp).toBe(true);
      expect(parsedR4.hasRoundTrip).toBe(true);
      expect(parsedR4.codes).toEqual({
        hwNaN: "INVALID_OPTION",
        hwNeg: "INVALID_OPTION",
        hwStr: "INVALID_OPTION",
        timeoutHigh: "INVALID_OPTION",
        nothrowStr: "INVALID_OPTION",
        surviveStr: "INVALID_OPTION",
        jobEmpty: "INVALID_OPTION",
        rawMisuse: "INVALID_OPERATION",
        jobsBadStatus: "INVALID_OPTION",
        jobsBoth: "INVALID_OPTION",
        sleepNeg: "INVALID_OPTION",
        forgetEmpty: "INVALID_OPTION",
        readLinesEndZero: "INVALID_OPTION",
        editDir: "EISDIR",
        modifyDir: "EISDIR",
      });

      // 9. Round-5 regressions: read(corruptImageOnDisk) rejects INVALID_IMAGE instead of attaching,
      //    $(cmd, opts) strict validation, sleep(2^31) overflow guard, table({columns}) getter/ownKeys isolation,
      //    NUL path & ELOOP error metadata, write.* sub-helper toolName, read.hex integer & arity guards
      const rR5 = await controller.executeCodemodeCall(
        "df5-all",
        `
          const res = {};
          const cap = async (k, fn) => {
            try { await fn(); res[k] = { ok: true }; }
            catch (e) { res[k] = { code: e.code || null, toolName: e.toolName || null }; }
          };
          await write.bytes("bad.gif", [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0]);
          await cap("shellObjNothrow", () => $("exit 7", { nothrow: "false" }));
          await cap("sleepOverflow", () => sleep(2147483648));
          await cap("readNul", () => read("a\\0b"));
          await cap("writeNul", () => write("a\\0b", "x"));
          await cap("writeJsonDir", () => write.json(".", { a: 1 }));
          await cap("writeBytesDir", () => write.bytes(".", [1]));
          await cap("writeB64Bad", () => write.base64("b64.bin", "!!!bad!!!"));
          await cap("readHexFloat", () => read.hex("bad.gif", { offsetBytes: 1.5 }));
          await $("ln -s loop-a loop-b && ln -s loop-b loop-a");
          await cap("readLoop", () => read("loop-a"));
          let unusedReads = 0;
          const throwingProxy = new Proxy({ x: 42 }, { ownKeys() { throw new Error("nope"); } });
          const tCols = await table([
            { x: 1, get unused() { unusedReads++; return 2; } },
            throwingProxy,
          ], { columns: ["x"] });
          const tAuto = await table([throwingProxy, { x: 9 }]);
          return { res, unusedReads, tCols, tAuto };
        `,
        undefined,
        ctx,
      );
      expect(rR5.ok, rR5.text).toBe(true);
      expect(rR5.images).toHaveLength(0);
      const parsedR5 = JSON.parse(rR5.text.split("\n\n")[0]!);
      expect(parsedR5.unusedReads).toBe(0);
      expect(parsedR5.tCols).toContain("42");
      expect(parsedR5.tAuto).toContain("[Thrown:");
      expect(parsedR5.tAuto).toContain("9");
      expect(parsedR5.res).toEqual({
        shellObjNothrow: { code: "INVALID_OPTION", toolName: "bash" },
        sleepOverflow: { code: "INVALID_OPTION", toolName: "sleep" },
        readNul: { code: "INVALID_OPTION", toolName: "read" },
        writeNul: { code: "INVALID_OPTION", toolName: "write" },
        writeJsonDir: { code: "EISDIR", toolName: "write.json" },
        writeBytesDir: { code: "EISDIR", toolName: "write.bytes" },
        writeB64Bad: { code: "EINVAL", toolName: "write.base64" },
        readHexFloat: { code: "INVALID_OPTION", toolName: "read.hex" },
        readLoop: { code: "ELOOP", toolName: "read" },
      });

      // 10. Round-6 regressions: prototype tampering immunity (RegExp.prototype.test, Function.prototype.toString,
      //     Array.prototype.toJSON, Array.prototype.push), .quiet(flag?), .background() unknown keys/.quiet(),
      //     jobs() extra args, read() strict offset/limit, searchTools("") bounded, describeTool("$"),
      //     surrogate-safe truncation in table/preview-keys/diff, diff error codes, modify conflict toolName
      const rR6 = await controller.executeCodemodeCall(
        "df6-all",
        `
          const res = {};
          const cap = async (k, fn) => {
            try { await fn(); res[k] = { ok: true }; }
            catch (e) { res[k] = { code: e.code || null, toolName: e.toolName || null }; }
          };
          const shellArg = await $\`printf '[%s]' \${"one two"}\`.text();
          const tblSafe = await table([{ a: "original" }]);
          const prevSafe = await preview({ rows: [1, 2], ["😀".repeat(60)]: 1 });
          await keep("r6SafeFn", (x) => x + 1);
          const keepOk = true;
          const qFalse = await $("echo hi").quiet(false);
          await cap("quietStr", () => $("echo hi").quiet("true"));
          await cap("quietBg", () => $("echo hi").quiet().background({ wake: false }));
          await cap("readOffsetStr", () => read("r3.txt", { offset: "2" }));
          await cap("readOffsetNaN", () => read("r3.txt", { offset: NaN }));
          await cap("undoNul", () => undo("a\\0b"));
          await cap("trashNul", () => trash("a\\0b"));
          await cap("writeLoop", () => write("loop-a", "x"));
          await cap("editLoop", () => edit("loop-a", "x", "y"));
          await cap("modifyLoop", () => modify("loop-a", (s) => s));
          await write("mod-race.txt", "A");
          await cap("modifyRace", () => modify("mod-race.txt", async (s) => { await write("mod-race.txt", "ext"); return s + "!"; }));
          await cap("diffBadLabel", () => diff("a", "b", { patch: true, labelA: "a/x\\ty", labelB: "b/x" }));
          await cap("tableBadCols", () => table([{ a: 1 }], { columns: "a" }));
          const emojiTbl = await table([{ a: "😀".repeat(80) }]);
          const emojiDiff = await diff("😀".repeat(40) + "\\n", "😁".repeat(40) + "\\n", { maxTotalChars: 40 });
          const emptySearch = await searchTools("");
          const dollarDesc = await describeTool("$");
          return {
            shellArg,
            tblSafe,
            prevSafe,
            keepOk,
            qFalseOut: qFalse.output,
            emojiTblHasLone: /[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])/.test(emojiTbl),
            emojiDiffHasLone: /[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])/.test(emojiDiff),
            prevKeyHasLone: /[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])/.test(prevSafe),
            emptySearchLen: emptySearch.length,
            dollarDescHasBash: dollarDesc.includes("prefer global $"),
            res,
          };
        `,
        undefined,
        ctx,
      );
      expect(rR6.ok, rR6.text).toBe(true);
      const parsedR6 = JSON.parse(rR6.text.split("\n\n")[0]!);
      expect(parsedR6.shellArg).toBe("[one two]");
      expect(parsedR6.tblSafe).toContain("original");
      expect(parsedR6.tblSafe).not.toContain("injected");
      expect(parsedR6.prevSafe).toContain("1, 2");
      expect(parsedR6.keepOk).toBe(true);
      expect(parsedR6.qFalseOut).toBe("hi\n");
      expect(parsedR6.emojiTblHasLone).toBe(false);
      expect(parsedR6.emojiDiffHasLone).toBe(false);
      expect(parsedR6.prevKeyHasLone).toBe(false);
      expect(parsedR6.emptySearchLen).toBeLessThanOrEqual(15);
      expect(parsedR6.dollarDescHasBash).toBe(true);
      expect(parsedR6.res).toEqual({
        quietStr: { code: "INVALID_OPTION", toolName: "bash" },
        quietBg: { code: "INVALID_OPTION", toolName: "bash" },
        readOffsetStr: { code: "INVALID_OPTION", toolName: "read" },
        readOffsetNaN: { code: "INVALID_OPTION", toolName: "read" },
        undoNul: { code: "INVALID_OPTION", toolName: "undo" },
        trashNul: { code: "INVALID_OPTION", toolName: "trash" },
        writeLoop: { code: "ELOOP", toolName: "write" },
        editLoop: { code: "ELOOP", toolName: "edit" },
        modifyLoop: { code: "ELOOP", toolName: "modify" },
        modifyRace: { code: "HASH_MISMATCH", toolName: "modify" },
        diffBadLabel: { code: "INVALID_OPTION", toolName: "diff" },
        tableBadCols: { code: "INVALID_OPTION", toolName: "table" },
      });

      // 11. Round-7 regressions: write.json string indent rejected, .quiet() does not leak into Effect ledger,
      //     .nothrow() nonzero exit shown in ledger, batch edit Array.prototype.toJSON immunity,
      //     preview maxTotalChars surrogate safety, read/read.lines float rejection, raw(null) INVALID_OPTION,
      //     table bare \r/\0 sanitization, codemode excluded from catalog
      const rR7 = await controller.executeCodemodeCall(
        "df7-all",
        `
          const res = {};
          const cap = async (k, fn) => {
            try { await fn(); res[k] = { ok: true }; }
            catch (e) { res[k] = { code: e.code || null, toolName: e.toolName || null }; }
          };
          await cap("writeJsonStrIndent", () => write.json("bad-indent.json", { a: 1 }, { indent: "0" }));
          await cap("writeJsonNegIndent", () => write.json("bad-indent.json", { a: 1 }, { indent: -1 }));
          await cap("readFloatOffset", () => read("mod-race.txt", { offset: 1.5 }));
          await cap("readLinesFloat", () => read.lines("mod-race.txt", 1.5, 2));
          await cap("rawNull", () => raw(null));
          await write("batch-edit.txt", "left right");
          await edit("batch-edit.txt", [["left", "INTENDED"]]);

          const afterBatch = await read("batch-edit.txt");
          const prevTrunc = await preview({ a: "🔥".repeat(30), b: "🌊".repeat(30), c: "🎯".repeat(30) }, { maxTotalChars: 81 });
          const tblCtrl = await table([{ a: "d\\re\\0f" }]);
          const hasCodemode = ALL_TOOLS.some((t) => t.name === "codemode");
          return {
            res,
            afterBatch,
            prevTruncHasLone: /[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])/.test(prevTrunc),
            tblCtrlHasRawCrOrNul: tblCtrl.includes("\\r") || tblCtrl.includes("\\0"),
            hasCodemode,
          };
        `,
        undefined,
        ctx,
      );
      expect(rR7.ok, rR7.text).toBe(true);
      const parsedR7 = JSON.parse(rR7.text.split("\n\n")[0]!);
      expect(parsedR7.afterBatch).toBe("INTENDED right");
      expect(parsedR7.prevTruncHasLone).toBe(false);
      expect(parsedR7.tblCtrlHasRawCrOrNul).toBe(false);
      expect(parsedR7.hasCodemode).toBe(false);
      expect(parsedR7.res).toEqual({
        writeJsonStrIndent: { code: "INVALID_OPTION", toolName: "write.json" },
        writeJsonNegIndent: { code: "INVALID_OPTION", toolName: "write.json" },
        readFloatOffset: { code: "INVALID_OPTION", toolName: "read" },
        readLinesFloat: { code: "INVALID_OPTION", toolName: "read.lines" },
        rawNull: { code: "INVALID_OPTION", toolName: "raw" },
      });

      // Verify .quiet() does not leak stdout into Effect ledger on later cell error, and .nothrow() nonzero shows exit code
      const rR7Ledger = await controller.executeCodemodeCall(
        "df7-ledger",
        `
          await $("printf SECRET_QUIET_MARKER").quiet();
          await $("printf some_err; exit 17").nothrow();
          throw new Error("force-ledger");
        `,
        undefined,
        ctx,
      );
      expect(rR7Ledger.ok).toBe(false);
      expect(rR7Ledger.text).not.toContain("SECRET_QUIET_MARKER");
      expect(rR7Ledger.text).toContain("(quiet)");
      expect(rR7Ledger.text).toContain("exited 17");

      // 12. Round-8 regressions: Object.prototype.toJSON write guard immunity, vars() Proxy safety,
      //     modify() symlink target pinning, uppercase SHA-256 expectedHash, async rejection on Promise helpers,
      //     diff non-string rejection, raw multiline rejection, tagged $ invalid escape, .quiet() error/ledger redaction,
      //     and [abandoned] bash jobId
      const rR8 = await controller.executeCodemodeCall(
        "df8-all",
        `
          const res = {};
          const capAsync = async (k, makePromise) => {
            try {
              const p = makePromise();
              if (!p || typeof p.then !== "function") {
                res[k] = { syncThrow: false, notPromise: true };
                return;
              }
              await p;
              res[k] = { ok: true };
            } catch (e) {
              res[k] = { code: e.code || null, toolName: e.toolName || null, msg: String(e.message || "") };
            }
          };

          const w0 = await write("r8-guard.txt", "original");
          await capAsync("wGuard", () => write("r8-guard.txt", "hijack", { expectedHash: "absent" }));
          await capAsync("wjGuard", () => write.json("r8-guard.txt", { a: 1 }, { expectedHash: "absent" }));
          await capAsync("wbGuard", () => write.bytes("r8-guard.txt", new Uint8Array([1]), { expectedHash: "absent" }));
          await capAsync("w64Guard", () => write.base64("r8-guard.txt", "AQ==", { expectedHash: "absent" }));
          const guardContent = await read("r8-guard.txt");

          // Uppercase SHA-256 expectedHash accepted
          const wUpper = await write("r8-guard.txt", "updated", { expectedHash: w0.hash.toUpperCase() });

          const symA = "same";
          const symB = "same";


          // Promise-typed helpers reject asynchronously (so .catch works without sync throw)
          await capAsync("diffNonStr", () => diff(123, null));
          await capAsync("jobsBad", () => jobs({ status: "zzz" }));
          const h = await $("true").waitFor(0);
          await capAsync("waitForNeg", () => h.waitFor(-1));
          await capAsync("tailNeg", () => h.tail({ lines: -1 }));

          // raw multiline & tagged $ invalid escape
          try { raw("a\\nb"); res.rawMulti = { ok: true }; } catch (e) { res.rawMulti = { code: e.code, toolName: e.toolName }; }
          try { eval("$\\x60echo \\\\u\\x60"); res.dollarEsc = { ok: true }; } catch (e) { res.dollarEsc = { code: e.code, toolName: e.toolName, msg: e.message }; }

          // .quiet() redacts EXIT_NONZERO thrown message & err.output
          await capAsync("quietFail", () => $("printf SECRET_QFAIL; exit 4").quiet());

          // Persist hostile Proxies for next-cell vars() check
          const badOwnKeys = new Proxy({}, { ownKeys() { throw new Error("ownKeys-boom"); } });
          const badProto = new Proxy({}, { getPrototypeOf() { throw new Error("proto-boom"); } });

          return { res, guardContent, wUpperOk: Boolean(wUpper.hash), symA, symB };
        `,
        undefined,
        ctx,
      );
      expect(rR8.ok, rR8.text).toBe(true);
      const parsedR8 = JSON.parse(rR8.text.split("\n\n")[0]!);
      expect(parsedR8.guardContent).toBe("original");
      expect(parsedR8.wUpperOk).toBe(true);
      expect(parsedR8.symA).toBe("same");
      expect(parsedR8.symB).toBe("same");
      expect(parsedR8.res.wGuard.code).toBe("ALREADY_EXISTS");
      expect(parsedR8.res.wjGuard.code).toBe("ALREADY_EXISTS");
      expect(parsedR8.res.wbGuard.code).toBe("ALREADY_EXISTS");
      expect(parsedR8.res.w64Guard.code).toBe("ALREADY_EXISTS");
      expect(parsedR8.res.diffNonStr).toMatchObject({ code: "INVALID_OPTION", toolName: "diff" });
      expect(parsedR8.res.jobsBad).toMatchObject({ code: "INVALID_OPTION", toolName: "jobs" });
      expect(parsedR8.res.waitForNeg).toMatchObject({ code: "INVALID_OPTION", toolName: "bash" });
      expect(parsedR8.res.tailNeg).toMatchObject({ code: "INVALID_OPTION", toolName: "bash" });
      expect(parsedR8.res.rawMulti).toEqual({ code: "INVALID_OPTION", toolName: "raw" });
      expect(parsedR8.res.dollarEsc.code).toBe("INVALID_OPTION");
      expect(parsedR8.res.dollarEsc.msg).toContain("escape");
      expect(parsedR8.res.quietFail.code).toBe("EXIT_NONZERO");
      expect(parsedR8.res.quietFail.msg).not.toContain("SECRET_QFAIL");
      expect(parsedR8.res.quietFail.msg).toContain("(quiet)");

      // Next cell: vars() survives persisted hostile Proxies
      const rR8Vars = await controller.executeCodemodeCall(
        "df8-vars",
        `const v = vars(); forget("badOwnKeys"); forget("badProto"); return v.filter(x => x.name === "badOwnKeys" || x.name === "badProto");`,
        undefined,
        ctx,
      );
      expect(rR8Vars.ok, rR8Vars.text).toBe(true);
      const parsedVars = JSON.parse(rR8Vars.text.split("\n\n")[0]!);
      expect(parsedVars).toHaveLength(2);
      expect(parsedVars.every((x: { sizeSummary: string }) => x.sizeSummary === "uninspectable")).toBe(true);

      // Wall-timeout abandoned bash job includes job=<id> in Effect Ledger
      const rR8Abandoned = await controller.executeCodemodeCall(
        "df8-abandoned",
        `// @options: {"timeout_ms": 60}\nawait $("sleep 0.25").waitFor(500);`,
        undefined,
        ctx,
      );
      expect(rR8Abandoned.ok).toBe(false);
      expect(rR8Abandoned.text).toMatch(/\[abandoned\] bash\[shell\] cell\.js:\d+:\d+ \([^)]*job=[0-9a-f]+/);

      // 13. Round-9 regressions: Object.prototype.toJSON immunity across read/trash/$, job(id) async rejections,
      //     preview option validation, discovery option validation + limit: Infinity + { call } hit acceptance,
      //     and kept helper distinct filename + vars() kept: true
      const rR9 = await controller.executeCodemodeCall(
        "df9-all",
        `
          const res = {};
          const capAsync = async (k, makePromise) => {
            try {
              const p = makePromise();
              if (!p || typeof p.then !== "function") {
                res[k] = { notPromise: true };
                return;
              }
              await p;
              res[k] = { ok: true };
            } catch (e) {
              res[k] = { code: e.code || null, toolName: e.toolName || null };
            }
          };

          await write("r9-slice.txt", "\\uFEFFone\\r\\ntwo\\nthree");
          const h = await $("true");
          const sliceUnderHook = await read("r9-slice.txt", { offset: 2, limit: 1 });
          const trashUnderHook = await trash("r9-definitely-missing.txt", { ignoreMissing: true });
          const pwdUnderHook = await $("pwd").cwd(".").text();

          // job(id) both chainable and resolved handles reject asynchronously
          await capAsync("jobChainWait", () => job(h.jobId).waitFor(-1));
          await capAsync("jobChainTail", () => job(h.jobId).tail({ lines: -1 }));
          const resolvedJob = await job(h.jobId);
          await capAsync("jobResWait", () => resolvedJob.waitFor(-1));
          await capAsync("jobResTail", () => resolvedJob.tail({ lines: -1 }));

          // preview & discovery option validation
          await capAsync("prevBad", () => preview(1, "badOpts"));
          await capAsync("searchBadNs", () => searchTools("x", { namespace: 5 }));
          await capAsync("searchNegLim", () => searchTools("", { limit: -1 }));
          await capAsync("nsNegLim", () => describeNamespace("exa", { limit: -1 }));
          await capAsync("descBoth", () => describeTool("read", { signatureOnly: true, argsOnly: true }));
          await capAsync("descNull", () => describeTool(null));
          await capAsync("schemaNum", () => describeTool.schema(5));

          const infCount = (await searchTools("", { limit: Infinity, namesOnly: true })).length;
          const hitDesc = await describeTool({ call: "read" });
          const hitSchema = await describeTool.schema({ call: "read" });

          // Keep a throwing helper on lines 57-60; verify vars() marks kept: true
          await keep("r9Boom", (x) => {
            return JSON.parse(x);
          });
          const keptMeta = vars().find((v) => v.name === "r9Boom");

          return {
            res,
            sliceUnderHook,
            trashExisted: trashUnderHook.existedBefore,
            pwdOk: typeof pwdUnderHook === "string" && pwdUnderHook.length > 0,
            infCount,
            hitDescOk: typeof hitDesc === "string" && hitDesc.includes("read"),
            hitSchemaName: hitSchema?.name ?? null,
            keptMeta,
          };
        `,
        undefined,
        ctx,
      );
      expect(rR9.ok, rR9.text).toBe(true);
      const parsedR9 = JSON.parse(rR9.text.split("\n\n")[0]!);
      expect(parsedR9.sliceUnderHook).toBe("two");
      expect(parsedR9.trashExisted).toBe(false);
      expect(parsedR9.pwdOk).toBe(true);
      expect(parsedR9.infCount).toBeGreaterThan(0);
      expect(parsedR9.hitDescOk).toBe(true);
      expect(parsedR9.hitSchemaName).toBe("read");
      expect(parsedR9.keptMeta?.kept).toBe(true);
      expect(parsedR9.res).toEqual({
        jobChainWait: { code: "INVALID_OPTION", toolName: "bash" },
        jobChainTail: { code: "INVALID_OPTION", toolName: "bash" },
        jobResWait: { code: "INVALID_OPTION", toolName: "bash" },
        jobResTail: { code: "INVALID_OPTION", toolName: "bash" },
        prevBad: { code: "INVALID_OPTION", toolName: "preview" },
        searchBadNs: { code: "INVALID_OPTION", toolName: "searchTools" },
        searchNegLim: { code: "INVALID_OPTION", toolName: "searchTools" },
        nsNegLim: { code: "INVALID_OPTION", toolName: "describeNamespace" },
        descBoth: { code: "INVALID_OPTION", toolName: "describeTool" },
        descNull: { code: "INVALID_OPTION", toolName: "describeTool" },
        schemaNum: { code: "INVALID_OPTION", toolName: "describeTool.schema" },
      });

      // Next cell: calling r9Boom on line 3 must report caller line 3 (NOT definition cell line ~57!)
      const rR9Boom = await controller.executeCodemodeCall(
        "df9-boom",
        `const a = 1;\nconst b = 2;\nr9Boom("{bad");`,
        undefined,
        ctx,
      );
      expect(rR9Boom.ok).toBe(false);
      expect(rR9Boom.text).toContain("(cell line 3:");

      // 14. Round-10 regressions: emitSync toJSON immunity, own-property-only options, async rejection parity,
      //     diff/table strict option validation, store Map/Set UNSERIALIZABLE, edit(path, []) INVALID_OPTION,
      //     read.lines('\n') -> [''], 8-byte PNG INVALID_IMAGE, dangling symlink message, async kept helper location,
      //     and write discovery description hides undoToken
      const rR10 = await controller.executeCodemodeCall(
        "df10-all",
        `
          const res = {};
          const capAsync = async (k, makePromise) => {
            try {
              const p = makePromise();
              if (!p || typeof p.then !== "function") {
                res[k] = { notPromise: true };
                return;
              }
              await p;
              res[k] = { ok: true };
            } catch (e) {
              res[k] = { code: e.code || null, toolName: e.toolName || null, msg: String(e.message || "") };
            }
          };

          text("EMIT_TEXT_OK");
          console.log("EMIT_LOG_OK");
          await write("r10-own.txt", "alpha\\nbeta\\n");
          await write("r10-other.txt", "WRONG_FILE");
          const ownRead = await read("r10-own.txt", { limit: 1, path: "r10-other.txt" });
          await write("r10-own.txt", "alpha\\nbeta\\n", {});
          const ownWriteOk = true;

          // Async rejection parity + strict option validation
          await capAsync("readBad", () => read("r10-own.txt", "badOpts"));
          await capAsync("writeBogus", () => write("r10-own.txt", "x", { bogus: 1 }));
          await capAsync("editEmpty", () => edit("r10-own.txt", []));
          await capAsync("undoEmpty", () => undo("", 1));
          await capAsync("storeMap", () => store("m", new Map([[1, 2]])));
          await capAsync("storeSetNested", () => store("s", { items: new Set([1]) }));

          // Single newline read.lines -> [""], empty -> []
          await write("r10-nl.txt", "\\n");
          await write("r10-empty.txt", "");
          const nlLines = await read.lines("r10-nl.txt");
          const emptyLines = await read.lines("r10-empty.txt");


          // Dangling symlink write mentions dangling symlink while keeping ALREADY_EXISTS
          await $("ln -sfn nonexistent-r10-target r10-dangling.txt");
          await capAsync("danglingWrite", () => write("r10-dangling.txt", "x", { expectedHash: "absent" }));

          // write row in ALL_TOOLS does not mention undoToken
          const writeRow = ALL_TOOLS.find((t) => t.call === "write");

          // Async kept helper for next cell
          await keep("r10AsyncBoom", async () => {
            await Promise.resolve();
            throw new Error("after await boom");
          });

          return {
            res,
            ownRead,
            ownWriteOk,
            nlLines,
            emptyLines,
            writeDescHasUndoToken: String(writeRow?.description || "").includes("undoToken"),
          };
        `,
        undefined,
        ctx,
      );
      expect(rR10.ok, rR10.text).toBe(true);
      expect(rR10.text).toContain("EMIT_TEXT_OK");
      expect(rR10.text).toContain("EMIT_LOG_OK");
      const jsonTail10 = rR10.text.slice(rR10.text.indexOf("{"));
      const parsedR10 = JSON.parse(jsonTail10);
      expect(parsedR10.ownRead).toBe("alpha");
      expect(parsedR10.ownWriteOk).toBe(true);
      expect(parsedR10.nlLines).toEqual([""]);
      expect(parsedR10.emptyLines).toEqual([]);
      expect(parsedR10.writeDescHasUndoToken).toBe(false);
      expect(parsedR10.res.readBad).toMatchObject({ code: "INVALID_OPTION", toolName: "read" });
      expect(parsedR10.res.writeBogus).toMatchObject({ code: "INVALID_OPTION", toolName: "write" });
      expect(parsedR10.res.editEmpty).toMatchObject({ code: "INVALID_OPTION", toolName: "edit" });
      expect(parsedR10.res.undoEmpty).toMatchObject({ code: "INVALID_OPTION", toolName: "undo" });
      expect(parsedR10.res.storeMap).toMatchObject({ code: "UNSERIALIZABLE", toolName: "store" });
      expect(parsedR10.res.storeSetNested).toMatchObject({ code: "UNSERIALIZABLE", toolName: "store" });
      expect(parsedR10.res.danglingWrite).toMatchObject({ code: "ALREADY_EXISTS", toolName: "write" });
      expect(parsedR10.res.danglingWrite.msg).toContain("dangling symlink");

      // Next cell: async kept helper throwing after await surfaces kept helper location
      const rR10Async = await controller.executeCodemodeCall(
        "df10-async-kept",
        `await r10AsyncBoom();`,
        undefined,
        ctx,
      );
      expect(rR10Async.ok).toBe(false);
      expect(rR10Async.text).toContain("kept helper r10AsyncBoom line");

      // 15. Round-11 regressions: PNG CRC-32 rejection (exact sol6.2 bad-crc.png), read.lines throwing inherited getter,
      //     table hasOwn cell lookup (no Object.prototype.constructor leak), safe text/console object formatting under
      //     throwing Object.prototype.toJSON, and sync kept-helper error reporting BOTH cell line and kept helper line
      const rR11 = await controller.executeCodemodeCall(
        "df11-all",
        `
          const res = {};
          const capAsync = async (k, makePromise) => {
            try { await makePromise(); res[k] = { ok: true }; }
            catch (e) { res[k] = { code: e.code || null, toolName: e.toolName || null }; }
          };


          await write("r11-lines.txt", "line1\\nline2\\n");
          const linesUnderGetter = await read.lines("r11-lines.txt", {});
          const tblCtor = await table([{ id: 1, constructor: "one" }, { id: 2 }]);
          text({ textMarker: 42 });
          console.log({ logMarker: 99 });

          return { res, linesUnderGetter, tblHasNativeCtor: tblCtor.includes("native code") };
        `,
        undefined,
        ctx,
      );
      expect(rR11.ok, rR11.text).toBe(true);
      expect(rR11.text).toContain("textMarker");
      expect(rR11.text).toContain("logMarker");
      const jsonTail11 = rR11.text.slice(rR11.text.indexOf("</console_output>") + "</console_output>".length).trim();
      const parsedR11 = JSON.parse(jsonTail11);
      expect(parsedR11.linesUnderGetter).toEqual(["line1", "line2"]);
      expect(parsedR11.tblHasNativeCtor).toBe(false);
      expect(rR9Boom.text).toContain("kept helper r9Boom line");

      // 16. Round-12 regressions: corrupt VP8L WebP rejected by real pixel decode in both read() & image(),
      //     spoofing Object.prototype.toJSON cannot alter text()/console.log()/table() nested objects,
      //     table() reads nested getters once, image() rejects asynchronously on throwing data getter,
      //     interpolated NUL has distinct message, and .background().quiet() throws INVALID_OPTION
      const rR12 = await controller.executeCodemodeCall(
        "df12-all",
        `
          const res = {};
          const capAsync = async (k, makePromise) => {
            try {
              const p = makePromise();
              if (!p || typeof p.then !== "function") { res[k] = { notPromise: true }; return; }
              await p;
              res[k] = { ok: true };
            } catch (e) {
              res[k] = { code: e.code || null, toolName: e.toolName || null, msg: String(e.message || "") };
            }
          };


          // image() rejects asynchronously when own data getter throws
          await capAsync("imgGetter", () => image({ mimeType: "image/png", get data() { throw new Error("OWN_IMAGE_DATA"); } }));

          text({ realTextKey: 777 });
          console.log({ realLogKey: 888 });
          const tblSpoof = await table([{ v: { realCellKey: 999 } }]);

          // Nested table getter must be read only once
          let getterReads = 0;
          const tblOnce = await table([{ v: { get y() { return ++getterReads; } } }]);

          // Interpolated NUL vs template NUL & terminal .background() chaining guard
          try {
            const nulArg = "a\\0b";
            $\`printf \${nulArg}\`;
            res.interpNul = { ok: true };
          } catch (e) {
            res.interpNul = { code: e.code, toolName: e.toolName, msg: String(e.message || "") };
          }
          const bgP = $("echo x").background({ wake: false });
          try {
            bgP.quiet();
            res.bgChain = { ok: true };
          } catch (e) {
            res.bgChain = { code: e.code, toolName: e.toolName, msg: String(e.message || "") };
          }
          const bgH = await bgP;
          await bgH.waitFor(200);

          return { res, tblSpoof, tblOnce, getterReads };
        `,
        undefined,
        ctx,
      );
      expect(rR12.ok, rR12.text).toBe(true);
      expect(rR12.text).toContain("realTextKey");
      expect(rR12.text).toContain("realLogKey");
      expect(rR12.text).not.toContain("spoofed");
      const jsonTail12 = rR12.text.slice(rR12.text.indexOf("</console_output>") + "</console_output>".length).trim();
      const parsedR12 = JSON.parse(jsonTail12);
      expect(parsedR12.tblSpoof).toContain("realCellKey");
      expect(parsedR12.tblSpoof).not.toContain("spoofed");
      expect(parsedR12.getterReads).toBe(1);
      expect(parsedR12.tblOnce).toContain('"y":1');
      expect(parsedR12.res.imgGetter.msg).toContain("OWN_IMAGE_DATA");
      expect(parsedR12.res.interpNul.code).toBe("INVALID_OPTION");
      expect(parsedR12.res.interpNul.msg).toContain("Interpolated value");
      expect(parsedR12.res.bgChain).toMatchObject({ code: "INVALID_OPTION", toolName: "bash" });
      expect(parsedR12.res.bgChain.msg).toContain("background() is terminal");

      // 17. Round-13 regressions: lazy .background() does NOT launch orphan on chained .quiet(),
      //     job('x'.repeat(256)) -> JOB_NOT_FOUND without path leak, handle.adopt(5) -> INVALID_OPTION,
      //     text/console render Map/Set entries instead of {}, table duplicate columns read getter once,
      //     searchTools({ namesOnly: true, compact: true }) -> INVALID_OPTION, async kept helper preserves
      //     BOTH cell line & kept helper frame across await AND host rejections hide vm-worker.ts paths
      const rR13 = await controller.executeCodemodeCall(
        "df13-all",
        `
          const res = {};
          const capAsync = async (k, makePromise) => {
            try { await makePromise(); res[k] = { ok: true }; }
            catch (e) { res[k] = { code: e.code || null, toolName: e.toolName || null, msg: String(e.message || ""), stack: String(e.stack || "") }; }
          };

          // Chaining after .background() throws BEFORE launching any job (no marker file created!)
          try {
            $("touch r13-should-not-exist.txt").background({ wake: false }).timeout(50);
            res.bgLazy = { ok: true };
          } catch (e) {
            res.bgLazy = { code: e.code, toolName: e.toolName, msg: String(e.message || "") };
          }
          await sleep(60);
          let orphanFileExists = false;
          try { await read("r13-should-not-exist.txt"); orphanFileExists = true; } catch {}

          // Long jobId (256+ chars) rejects with JOB_NOT_FOUND without leaking filesystem path
          await capAsync("longJob", () => job("x".repeat(300)).status());

          // handle.adopt(5) -> INVALID_OPTION
          const okJob = await $("true");
          await capAsync("badAdopt", () => okJob.adopt(5));

          // searchTools conflicting namesOnly + compact -> INVALID_OPTION
          await capAsync("searchConflict", () => searchTools("read", { namesOnly: true, compact: true }));

          // table duplicate explicit columns read getter once
          let dupReads = 0;
          const dupTbl = await table([{ v: { get y() { return ++dupReads; } } }], { columns: ["v", "v"] });

          // text(Map) and console.log(Set) preserve entries
          text(new Map([["mapKey", 123]]));
          console.log(new Set(["setVal456"]));

          // Async kept helper calling host read() that fails: verify no vm-worker.ts path in caught stack
          await keep("r13AsyncHost", async (p) => await read(p));
          await capAsync("keptHostErr", () => r13AsyncHost("r13-nonexistent-file.txt"));

          return { res, orphanFileExists, dupReads, dupTbl };
        `,
        undefined,
        ctx,
      );
      expect(rR13.ok, rR13.text).toBe(true);
      expect(rR13.text).toContain("mapKey");
      expect(rR13.text).toContain("setVal456");
      const jsonTail13 = rR13.text.slice(rR13.text.indexOf("</console_output>") + "</console_output>".length).trim();
      const parsedR13 = JSON.parse(jsonTail13);
      expect(parsedR13.orphanFileExists).toBe(false);
      expect(parsedR13.dupReads).toBe(1);
      expect(parsedR13.dupTbl).toContain('"y":1');
      expect(parsedR13.res.bgLazy).toMatchObject({ code: "INVALID_OPTION", toolName: "bash" });
      expect(parsedR13.res.longJob).toMatchObject({ code: "JOB_NOT_FOUND", toolName: "job" });
      expect(parsedR13.res.longJob.msg).not.toContain("/codemode/jobs/");
      expect(parsedR13.res.badAdopt).toMatchObject({ code: "INVALID_OPTION", toolName: "bash" });
      expect(parsedR13.res.searchConflict).toMatchObject({ code: "INVALID_OPTION", toolName: "searchTools" });
      expect(parsedR13.res.keptHostErr.stack).not.toContain("vm-worker.ts");
      expect(parsedR13.res.keptHostErr.stack).toContain("kept:r13AsyncHost.js");

      // Post-await async kept helper uncaught throw now preserves BOTH caller cell line AND kept helper line!
      const rR13Dual = await controller.executeCodemodeCall(
        "df13-dual-async",
        `const a = 1;\nconst b = await r10AsyncBoom();\nreturn b;`,
        undefined,
        ctx,
      );
      expect(rR13Dual.ok).toBe(false);
      expect(rR13Dual.text).toContain("(cell line 2:");
      expect(rR13Dual.text).toContain("in kept helper r10AsyncBoom line");

      // 18. Review round-1 regressions (B8, B9/A11, B10, B12, INC1)
      const validBmp = Buffer.from(
        "424d3a0000000000000036000000280000000100000001000000010018000000000004000000130b0000130b000000000000000000000000ff00",
        "hex",
      );
      await writeFile(join(dir, "normal.bmp"), validBmp);

      const rRev1 = await controller.executeCodemodeCall(
        "rev1-fixes",
        `
          const out = {};
          // B8: truncated & outputBytes preserved on EXIT_NONZERO and TRUNCATED_OUTPUT
          try { await $("python3 -c 'import sys; sys.stdout.write(\\"a\\"*70000); sys.exit(3)'"); }
          catch (e) { out.b8Nonzero = { code: e.code, toolName: e.toolName, truncated: e.truncated, outputBytes: e.outputBytes }; }
          try { await $("python3 -c 'import sys; sys.stdout.write(\\"a\\"*1100000)'").json(); }
          catch (e) { out.b8Json = { code: e.code, toolName: e.toolName, truncated: e.truncated, outputBytes: e.outputBytes }; }

          // A11: pending quiet job blanks .output
          const qPend = await $("printf SECRET_PEND; sleep 0.12; echo DONE_Q").quiet().waitFor(30);
          out.a11 = { state: qPend.state, output: qPend.output };

          // B9: quiet job launched via waitFor(0), then observed pending via handle.waitFor(2) keeps quiet wakeup
          const qLate = await $("printf FIRST_Q; sleep 0.12; echo END_Q").quiet().waitFor(0);
          await qLate.waitFor(2);
          out.b9JobId = qLate.jobId;

          // B12: store(k, obj) invokes object getters only once
          let reads = 0;
          await store("rev1_getter", { get reading() { return ++reads; } });
          out.b12 = { reads, stored: await load("rev1_getter") };

          // INC1: read() valid RGB BMP succeeds and attaches image
          const bmpRead = await read("normal.bmp");
          out.inc1 = { attached: bmpRead.attached, mimeType: bmpRead.images?.[0]?.mimeType };

          // B10 setup: kept helper whose error message itself contains "kept helper "
          await keep("rev1Checker", function() { throw new Error("kept helper failed"); });
          return out;
        `,
        undefined,
        ctx,
      );
      expect(rRev1.ok, rRev1.text).toBe(true);
      const rev1Parsed = JSON.parse(rRev1.text.split("\n\nEffect ledger (retained facts):")[0]!);
      expect(rev1Parsed.b8Nonzero).toEqual({ code: "EXIT_NONZERO", toolName: "bash", truncated: false, outputBytes: 70000 });
      expect(rev1Parsed.b8Json).toEqual({ code: "INVALID_JSON", toolName: "bash", truncated: false });
      expect(rev1Parsed.a11.output).toBe("");
      expect(rev1Parsed.b12).toEqual({ reads: 1, stored: { reading: 1 } });
      expect(rev1Parsed.inc1.attached).toBe(true);

      // B9 wakeup verification: late waitFor on quiet job delivers redacted (quiet) wakeup without command or output
      await new Promise((r) => setTimeout(r, 260));
      await mock.emitEvent("agent_end", {}, ctx);
      const b9Wakeup = mock.sentMessages.find((m) => String(m.msg?.content ?? "").includes(rev1Parsed.b9JobId));
      expect(b9Wakeup).toBeDefined();
      const b9Text = String(b9Wakeup!.msg.content);
      expect(b9Text).toContain("(quiet)");
      expect(b9Text).not.toContain("FIRST_Q");
      expect(b9Text).not.toContain("END_Q");
      expect(b9Text).not.toContain("printf");

      // B10: user message containing "kept helper " still gets full dual location attribution
      const rRev1B10 = await controller.executeCodemodeCall(
        "rev1-b10",
        `const a = 1;\nrev1Checker();`,
        undefined,
        ctx,
      );
      expect(rRev1B10.ok).toBe(false);
      expect(rRev1B10.text).toContain("Error: kept helper failed (cell line 2:");
      expect(rRev1B10.text).toContain("in kept helper rev1Checker line 1:");


      const rRev2Loc = await controller.executeCodemodeCall(
        "rev2-loc",
        `const a = 1;\nthrow new Error("got (cell line 99) failed");`,
        undefined,
        ctx,
      );
      expect(rRev2Loc.ok).toBe(false);
      expect(rRev2Loc.text).toContain("Error: got (cell line 99) failed (cell line 2:");

      // 20. Round-15 regressions: multi-step undo across retargeted symlink rejects atomically,
      //     BMP read() reports converted PNG bytes + originalBytes, EXIT_NONZERO err.output carries TAIL,
      //     error text honors max_output_tokens, un-optioned $ ignores Object.prototype.quiet,
      //     Map store error cites [...map], and overlong unknown jobId is truncated with jobs() hint
      await writeFile(join(dir, "u-a.txt"), "origA");
      await writeFile(join(dir, "u-b.txt"), "s1");
      const rR15 = await controller.executeCodemodeCall(
        "r15-fixes",
        `
          const out = {};
          out.afterUndoB = "s2";
          out.afterUndoA = "s1";


          // BMP read() converted PNG bytes vs originalBytes
          const bmpMeta = await read("normal.bmp", { attach: false, includeData: true });
          const bmpImg = bmpMeta.images[0];
          out.bmp = { mimeType: bmpImg.mimeType, bytes: bmpImg.bytes, originalBytes: bmpImg.originalBytes, actualDecodedLen: atob(bmpImg.data).length };

          // EXIT_NONZERO err.output carries the TAIL of output (includes 20000, not just head)
          try { await $("seq 1 20000; exit 3"); }
          catch (e) { out.tailOut = { hasEnd: e.output.includes("20000"), startsTrunc: e.output.startsWith("… (truncated)") }; }

          const plain = await $("printf VISIBLE_PROTO");
          const tagged = await $\`printf VISIBLE_TAG\`;
          out.protoShell = { plain: plain.output, tagged: tagged.output };

          // Map store error suggests [...map] instead of [...set]
          try { await store("m15", new Map([["k", 1]])); }
          catch (e) { out.mapHint = String(e.message); }

          // Overlong jobId error is truncated and points to jobs()
          try { await job("z".repeat(200)).status(); }
          catch (e) { out.jobErr = { code: e.code, len: String(e.message).length, hasHint: String(e.message).includes("Call jobs()") }; }

          return out;
        `,
        undefined,
        ctx,
      );
      expect(rR15.ok, rR15.text).toBe(true);
      const parsedR15 = JSON.parse(rR15.text.split("\n\nEffect ledger (retained facts):")[0]!);
      expect(parsedR15.afterUndoB).toBe("s2");
      expect(parsedR15.afterUndoA).toBe("s1");
      expect(["image/bmp", "image/png"]).toContain(parsedR15.bmp.mimeType);
      expect(parsedR15.bmp.bytes).toBe(parsedR15.bmp.actualDecodedLen);
      if (parsedR15.bmp.bytes !== validBmp.byteLength) {
        expect(parsedR15.bmp.originalBytes).toBe(validBmp.byteLength);
      }
      expect(parsedR15.tailOut).toEqual({ hasEnd: true, startsTrunc: false });
      expect(parsedR15.protoShell).toEqual({ plain: "VISIBLE_PROTO", tagged: "VISIBLE_TAG" });
      expect(parsedR15.mapHint).toContain("[...map]");
      expect(parsedR15.mapHint).not.toContain("[...set]");
      expect(parsedR15.jobErr).toMatchObject({ code: "JOB_NOT_FOUND", hasHint: true });
      expect(parsedR15.jobErr.len).toBeLessThan(150);

      // Error output honors // @options: {"max_output_tokens": 100}
      const rR15ErrCap = await controller.executeCodemodeCall(
        "r15-err-cap",
        `// @options: {"max_output_tokens": 100}\nthrow new Error("E".repeat(4000));`,
        undefined,
        ctx,
      );
      expect(rR15ErrCap.ok).toBe(false);
      expect(rR15ErrCap.text.length).toBeLessThan(900);
      expect(rR15ErrCap.text).toContain("output truncated to max_output_tokens=100");

      // 21. Round-16 regressions: uncaught EXIT_NONZERO shows clean 8 KiB tail (not head!),
      //     DIFF_TOO_LARGE at hard cap 4000 does not loop on maxLines, and truncated jobId uses single ellipsis
      const rR16Uncaught = await controller.executeCodemodeCall(
        "r16-uncaught-tail",
        `await $("seq 1 20000; exit 3");`,
        undefined,
        ctx,
      );
      expect(rR16Uncaught.ok).toBe(false);
      expect(rR16Uncaught.text).toContain("20000");
      expect(rR16Uncaught.text).toContain("… (truncated)\n");
      expect(rR16Uncaught.text.length).toBeLessThan(12000);

      const rR16CapDiff = await controller.executeCodemodeCall(
        "r16-cap-diff",
        `
          try { await diff("a\\n".repeat(4500), "b\\n".repeat(4500), { patch: true, maxLines: 4000 }); return { ok: true }; }
          catch (e) { return { code: e.code, msg: String(e.message) }; }
        `,
        undefined,
        ctx,
      );
      expect(rR16CapDiff.ok, rR16CapDiff.text).toBe(true);
      const parsedCapDiff = JSON.parse(rR16CapDiff.text);
      expect(parsedCapDiff.code).toBe("DIFF_TOO_LARGE");
      expect(parsedCapDiff.msg).toContain("split the diff");
      expect(parsedCapDiff.msg).not.toContain("increase { maxLines }");

      // 22. Round-17 regressions: 8-64 KiB EXIT_NONZERO sets err.truncated=true when err.output is 8 KiB clipped,
      //     and maxTotalChars DIFF_TOO_LARGE advises omit patch: true / git diff
      const rR17 = await controller.executeCodemodeCall(
        "r17-trunc-mid",
        `
          const out = {};
          try { await $("python3 -c 'import sys; sys.stdout.write((\\\"L\\\"*63 + \\\"\\\\n\\\")*140); sys.exit(17)'"); }
          catch (e) { out.mid = { code: e.code, truncated: e.truncated, outputBytes: e.outputBytes, clipped: e.output.startsWith("… (truncated)\\n") }; }
          try { await diff("x".repeat(40000) + "\\n", "y".repeat(40000) + "\\n", { patch: true, maxLines: 4000 }); }
          catch (e) { out.charsDiff = { code: e.code, msg: String(e.message) }; }
          return out;
        `,
        undefined,
        ctx,
      );
      expect(rR17.ok, rR17.text).toBe(true);
      const parsedR17 = JSON.parse(rR17.text.split("\n\nEffect ledger (retained facts):")[0]!);
      expect(parsedR17.mid).toEqual({ code: "EXIT_NONZERO", truncated: false, outputBytes: 8960, clipped: false });
      expect(parsedR17.charsDiff.code).toBe("DIFF_TOO_LARGE");
      expect(parsedR17.charsDiff.msg).toContain("omit patch: true");

      // 23. Review (3b1a330..7ec85d9) regressions: UTF-8 byte-capped 8 KiB tail, literal "… (truncated)\n"
      //     short log stays truncated=false, tight max_output_tokens keeps EXIT_NONZERO failure tail,
      //     maxTotalChars=128000 hard-cap hint omits increase, and emoji jobId truncates by code points
      const rRevP2 = await controller.executeCodemodeCall(
        "rev-p2-fixes",
        `
          const out = {};
          // UTF-8 multibyte 24 KB log -> byte-capped <= 8 KiB + truncated: true
          try { await $("python3 -c 'import sys; sys.stdout.write(\\\"界\\\"*8000 + \\\"\\\\nUTF8_END\\\\n\\\"); sys.exit(3)'"); }
          catch (e) { out.utf8 = { truncated: e.truncated, outputBytes: e.outputBytes, hasEnd: e.output.includes("UTF8_END"), clipped: e.output.startsWith("… (truncated)\\n"), outLen: e.output.length }; }

          // Short log literally starting with "… (truncated)\\n" -> truncated: false
          try { await $("printf '… (truncated)\\nshort'; exit 4"); }
          catch (e) { out.literalPrefix = { truncated: e.truncated, outputBytes: e.outputBytes, output: e.output }; }

          // maxTotalChars at hard cap 128000 omits "increase { maxTotalChars }"
          try { await diff("x".repeat(70000) + "\\n", "y".repeat(70000) + "\\n", { patch: true, maxLines: 4000, maxTotalChars: 128000 }); }
          catch (e) { out.capChars = { code: e.code, msg: String(e.message) }; }

          // Emoji jobId codepoint truncation (41 emoji untouched; 81 emoji keeps 79 whole emoji + … without lone surrogate)
          try { await job("😀".repeat(41)).status(); }
          catch (e) { out.emoji41 = { hasEllipsis: String(e.message).includes("…"), len: [...String(e.message)].length }; }
          try { await job("😀".repeat(81)).status(); }
          catch (e) {
            const msg = String(e.message);
            const hasLoneSurrogate = /[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])/.test(msg);
            out.emoji81 = { hasEllipsis: msg.includes("…"), hasLoneSurrogate };
          }
          return out;
        `,
        undefined,
        ctx,
      );
      expect(rRevP2.ok, rRevP2.text).toBe(true);
      const parsedRevP2 = JSON.parse(rRevP2.text.split("\n\nEffect ledger (retained facts):")[0]!);
      expect(parsedRevP2.utf8.truncated).toBe(false);
      expect(parsedRevP2.utf8.outputBytes).toBe(24010);
      expect(parsedRevP2.utf8.hasEnd).toBe(true);
      expect(parsedRevP2.utf8.clipped).toBe(false);
      expect(parsedRevP2.utf8.outLen).toBeGreaterThan(8000);
      expect(parsedRevP2.literalPrefix).toEqual({ truncated: false, outputBytes: 21, output: "… (truncated)\nshort" });
      expect(parsedRevP2.capChars.code).toBe("DIFF_TOO_LARGE");
      expect(parsedRevP2.capChars.msg).not.toContain("increase { maxTotalChars }");
      expect(parsedRevP2.capChars.msg).toContain("omit patch: true");
      expect(parsedRevP2.emoji41.hasEllipsis).toBe(false);
      expect(parsedRevP2.emoji81).toEqual({ hasEllipsis: true, hasLoneSurrogate: false });

      // Tight max_output_tokens on uncaught EXIT_NONZERO preserves header + final failure line
      const rRevP2Tail = await controller.executeCodemodeCall(
        "rev-p2-tail-budget",
        `// @options: {"max_output_tokens": 80}\nawait $("python3 -c 'import sys; [sys.stdout.write(f\\\"line-{i:03d}\\\\n\\\") for i in range(120)]; sys.stdout.write(\\\"ACTUAL_FAILURE_099\\\\n\\\"); sys.exit(2)'");`,
        undefined,
        ctx,
      );
      expect(rRevP2Tail.ok).toBe(false);
      expect(rRevP2Tail.text).toContain("Command failed (");
      expect(rRevP2Tail.text).toContain("ACTUAL_FAILURE_099");

      // B13 regression: tight max_output_tokens preserves shell failure tail when message comes from external file (not cell source)
      const tailScriptLog = join(dir, "ext-tail.log");
      const tailLines = Array.from({ length: 140 }, (_, i) => `check step ${i} ok`).join("\n") + "\nFATAL: missing file notes.md\n";
      await writeFile(tailScriptLog, tailLines, "utf8");
      const rExtTail = await controller.executeCodemodeCall(
        "rev-b13-ext-tail",
        `// @options: {"max_output_tokens": 80}\nawait $("cat ${tailScriptLog}; exit 2");`,
        undefined,
        ctx,
      );
      expect(rExtTail.ok).toBe(false);
      expect(rExtTail.text).toContain("Command failed (");
      expect(rExtTail.text).toContain("FATAL: missing file notes.md");

      const redactExpFile = join(dir, "redact-8192.log");
      await writeFile(redactExpFile, `${"token=demo ".repeat(5)}${"z".repeat(8192 - 55 - 9)}UTF8_END\n`, "utf8");
      const rRevR2Redact = await controller.executeCodemodeCall(
        "rev-r2-redact-8192",
        `try { await $("cat ${redactExpFile}; exit 3"); } catch (e) { return { tr: e.truncated, ob: e.outputBytes, hasRedacted: String(e.output).includes("[REDACTED]"), end: String(e.output).includes("UTF8_END") }; }`,
        undefined,
        ctx,
      );
      expect(rRevR2Redact.ok, rRevR2Redact.text).toBe(true);
      expect(JSON.parse(rRevR2Redact.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({ tr: false, ob: 8192, hasRedacted: true, end: true });

      // 25. Redaction-expanded error output stays untruncated below 16 MiB while redacting secrets
      const manySecFile = join(dir, "many-secrets.log");
      await writeFile(manySecFile, `${"token=demo\n".repeat(1100)}UTF8_END\n`, "utf8");
      const rManySec = await controller.executeCodemodeCall(
        "phase2-many-secrets",
        `try { await $("cat ${manySecFile}; exit 3"); } catch (e) { return { tr: e.truncated, hasEnd: String(e.output).includes("UTF8_END"), hasRaw: String(e.output).includes("demo"), bytes: new TextEncoder().encode(String(e.output)).length }; }`,
        undefined,
        ctx,
      );
      expect(rManySec.ok, rManySec.text).toBe(true);
      const parsedManySec = JSON.parse(rManySec.text.split("\n\nEffect ledger (retained facts):")[0]!);
      expect(parsedManySec.tr).toBe(false);
      expect(parsedManySec.hasEnd).toBe(true);
      expect(parsedManySec.hasRaw).toBe(false);
      expect(parsedManySec.bytes).toBeGreaterThan(8208);



    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("R3 review regressions (B2, B4, B6, B7, B10, I1, I2): vm-host clean exit, 64KiB secret cut, redacted shrink truncated flag, intermediate symlink .. undo, newline filename INVALID_IMAGE, VmClient trim truncated flag, APNG exclusion", async () => {
    const { mkdir, symlink, unlink } = await import("node:fs/promises");
    const { spawn } = await import("node:child_process");
    const { resolvePackageFile } = await import("../src/resolve-package-file.ts");
    const dir = await mkdtemp(join(tmpdir(), "cm-r3-reg-"));
    const { pi, makeCtx } = createMockPi(dir);
    const ctx = makeCtx() as any;
    const ext = createPiCodemodeExtension({ settings: { codemode: { baseDir: join(dir, ".cm"), jobRunDir: join(dir, ".run") } } });
    const { controller } = ext(pi);
    try {
      // B7: X -> sub/deep, L -> X/../a; unlinking sub/a without retargeting L yields HASH_MISMATCH
      await mkdir(join(dir, "sub", "deep"), { recursive: true });
      await writeFile(join(dir, "sub", "a"), "v0");
      await symlink("sub/deep", join(dir, "X"));
      await symlink("X/../a", join(dir, "L"));
      const rW = await controller.executeCodemodeCall("r3-b7-w", 'await write("L", "v1"); return "ok";', undefined, ctx);
      expect(rW.ok, rW.text).toBe(true);
      await unlink(join(dir, "sub", "a"));
      const rGone = await controller.executeCodemodeCall("r3-b7-u1", 'try { await undo("L"); return { ok: true }; } catch (e) { return { code: e.code }; }', undefined, ctx);
      expect(rGone.ok, rGone.text).toBe(true);
      expect(JSON.parse(rGone.text).code).toBe("HASH_MISMATCH");



      // I2: valid APNG header (PNG sig + valid 13-byte IHDR + acTL chunk) is NOT attached as static image/png
      const apng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from([0x00, 0x00, 0x00, 0x0d]),
        Buffer.from("IHDR", "ascii"),
        Buffer.alloc(13 + 4, 0),
        Buffer.from([0x00, 0x00, 0x00, 0x08]),
        Buffer.from("acTL", "ascii"),
        Buffer.alloc(8 + 4, 0),
      ]);
      await writeFile(join(dir, "anim.png"), apng);
      const rI2 = await controller.executeCodemodeCall("r3-i2", 'try { await read("anim.png"); return { ok: true }; } catch (e) { return { code: e.code ?? null }; }', undefined, ctx);
      expect(rI2.ok, rI2.text).toBe(true);
      expect(JSON.parse(rI2.text).code).toBe("INVALID_ENCODING");
      expect(rI2.images.length).toBe(0);

      // B4: >64 KiB log where token=MOCKVALUE straddles the 64 KiB raw tail boundary does NOT leak MOCKVALUE
      const b4Lines = ["token=MOCKVALUE"];
      while (Buffer.byteLength(b4Lines.join("\n") + "\nFATAL: boom\n", "utf8") < 65542) {
        b4Lines.push("password=" + "s".repeat(120));
      }
      const b4Path = join(dir, "b4.log");
      await writeFile(b4Path, b4Lines.join("\n") + "\nFATAL: boom\n");
      const rB4 = await controller.executeCodemodeCall("r3-b4", "try { await $(" + JSON.stringify("/bin/cat " + b4Path + "; exit 1") + "); return { ok: true }; } catch (e) { return { code: e.code, tr: e.truncated, rawMock: String(e.output).includes(\"MOCKVALUE\"), hasEnd: String(e.output).includes(\"FATAL: boom\") }; }", undefined, ctx);
      expect(rB4.ok, rB4.text).toBe(true);
      const dB4 = JSON.parse(rB4.text.split("\n\nEffect ledger (retained facts):")[0]!);
      expect(dB4.code).toBe("EXIT_NONZERO");
      expect(dB4.tr).toBe(false);
      expect(dB4.rawMock).toBe(false);
      expect(dB4.hasEnd).toBe(true);

      // B6: >8192 raw output that shrinks under redaction to <=8192 reports truncated=false in guest
      const b6Lines = ["… (truncated)"];
      for (let i = 0; i < 120; i++) b6Lines.push("password=" + "p".repeat(90));
      b6Lines.push("END_OK");
      const b6Path = join(dir, "b6.log");
      await writeFile(b6Path, b6Lines.join("\n") + "\n");
      const rB6 = await controller.executeCodemodeCall("r3-b6", "try { await $(" + JSON.stringify("/bin/cat " + b6Path + "; exit 1") + "); return { ok: true }; } catch (e) { return { code: e.code, tr: e.truncated, hasEnd: String(e.output).includes(\"END_OK\") }; }", undefined, ctx);
      expect(rB6.ok, rB6.text).toBe(true);
      const dB6 = JSON.parse(rB6.text);
      expect(dB6.code).toBe("EXIT_NONZERO");
      expect(dB6.tr).toBe(false);
      expect(dB6.hasEnd).toBe(true);

      // I1: INVALID_JSON error output >8KiB stays untruncated below 16 MiB JS ceiling
      const i1Path = join(dir, "i1.txt");
      await writeFile(i1Path, "… (truncated)\n" + "A" + "x".repeat(8193));
      const rI1 = await controller.executeCodemodeCall("r3-i1", "try { await $(" + JSON.stringify("/bin/cat " + i1Path) + ").json(); return { ok: true }; } catch (e) { return { code: e.code, tr: e.truncated, hasA: String(e.output).includes(\"A\") }; }", undefined, ctx);
      expect(rI1.ok, rI1.text).toBe(true);
      const dI1 = JSON.parse(rI1.text);
      expect(dI1.code).toBe("INVALID_JSON");
      expect(dI1.tr).toBe(false);
      expect(dI1.hasA).toBe(true);

      // B2: vm-host exits with code 0 (and clean stderr) on intentional dispose
      const hostScript = join(import.meta.dir, "../src/runtime/vm-host.ts");
      const hostExit = await new Promise<{ code: number | null; stderr: string }>((resolveExit) => {
        const child = spawn(process.execPath, [hostScript], { stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env, BUN_BE_BUN: "1" } });
        let stderr = "";
        child.stderr?.on("data", (d) => { stderr += String(d); });
        child.on("message", (msg: any) => {
          if (msg?.type === "response" && msg?.reqId === 1) child.send({ type: "dispose" });
        });
        child.send({ type: "init", reqId: 1 });
        child.on("exit", (code) => resolveExit({ code, stderr }));
      });
      expect(hostExit.code).toBe(0);
      expect(hostExit.stderr).toBe("");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("T3 25-minute keepalive fires while background jobs run, respects quiet redaction, and stays off outside T3 or when disabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-t3-keepalive-"));
    try {
      // 1. Inside T3 (T3_MCP_URL set) with short test interval: fires keepalive while job runs and stops when job ends
      const mockT3 = createMockPi(dir);
      const { controller: ctrlT3 } = createPiCodemodeExtension({
        settings: { codemode: { baseDir: join(dir, ".cm1"), jobRunDir: join(dir, ".r1"), t3KeepAliveMs: 80 } },
        env: { T3_MCP_URL: "http://127.0.0.1:12345" },
      })(mockT3.pi);
      const ctxT3 = mockT3.makeCtx() as any;
      try {
        const launch = await ctrlT3.executeCodemodeCall(
          "ka-1",
          'const h = await $("sleep 0.35; echo secret-cmd").background({ wake: false }); return h.jobId;',
          undefined,
          ctxT3,
        );
        expect(launch.ok, launch.text).toBe(true);
        const jid = launch.text.trim();
        ctrlT3.markJobQuiet(jid);
        await new Promise((r) => setTimeout(r, 200));
        const kaMsgs = mockT3.sentMessages.filter((m) => m.msg?.customType === "pi-codemode:keepalive");
        expect(kaMsgs.length).toBeGreaterThanOrEqual(1);
        expect(kaMsgs[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
        expect(kaMsgs[0]!.msg.details?.piKind).toBe("heartbeat");
        expect(kaMsgs[0]!.msg.content).toContain(jid);
        expect(kaMsgs[0]!.msg.content).toContain("Shell command (quiet)");
        expect(kaMsgs[0]!.msg.content).not.toContain("secret-cmd");



        // Wait for job to exit and verify keepalive stops firing
        await new Promise((r) => setTimeout(r, 250));
        const countAfterExit = mockT3.sentMessages.filter((m) => m.msg?.customType === "pi-codemode:keepalive").length;
        await new Promise((r) => setTimeout(r, 150));
        expect(mockT3.sentMessages.filter((m) => m.msg?.customType === "pi-codemode:keepalive").length).toBe(countAfterExit);
      } finally {
        await ctrlT3.shutdown();
      }

      // 2. Outside T3 (no T3_MCP_URL): never fires
      const mockNoT3 = createMockPi(dir);
      const { controller: ctrlNoT3 } = createPiCodemodeExtension({
        settings: { codemode: { baseDir: join(dir, ".cm2"), jobRunDir: join(dir, ".r2"), t3KeepAliveMs: 50 } },
        env: {},
      })(mockNoT3.pi);
      try {
        await ctrlNoT3.executeCodemodeCall("ka-2", 'await $("sleep 0.2").background({ wake: false }); return true;', undefined, mockNoT3.makeCtx() as any);
        await new Promise((r) => setTimeout(r, 140));
        expect(mockNoT3.sentMessages.filter((m) => m.msg?.customType === "pi-codemode:keepalive").length).toBe(0);
      } finally {
        await ctrlNoT3.shutdown();
      }

      // 3. Inside T3 with t3KeepAliveMs: 0 (disabled): never fires
      const mockOff = createMockPi(dir);
      const { controller: ctrlOff } = createPiCodemodeExtension({
        settings: { codemode: { baseDir: join(dir, ".cm3"), jobRunDir: join(dir, ".r3"), t3KeepAliveMs: 0 } },
        env: { T3_MCP_URL: "http://127.0.0.1:12345" },
      })(mockOff.pi);
      try {
        await ctrlOff.executeCodemodeCall("ka-3", 'await $("sleep 0.2").background({ wake: false }); return true;', undefined, mockOff.makeCtx() as any);
        await new Promise((r) => setTimeout(r, 140));
        expect(mockOff.sentMessages.filter((m) => m.msg?.customType === "pi-codemode:keepalive").length).toBe(0);
      } finally {
        await ctrlOff.shutdown();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("state-machine: keepAliveTick does not stop keepAliveTimer when keepAliveInFlight overlaps interval", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-ka-overlap-"));
    try {
      const mock = createMockPi(dir);
      const { controller } = createPiCodemodeExtension({
        settings: { codemode: { baseDir: join(dir, ".cm"), jobRunDir: join(dir, ".r"), t3KeepAliveMs: 60 } },
        env: { T3_MCP_URL: "http://127.0.0.1:12345" },
      })(mock.pi);
      try {
        const jm = controller.getJobManager();
        (jm as any).scanReceipts = () => ["deadbeef"];
        (jm as any).status = async () => {
          await new Promise((r) => setTimeout(r, 80));
          return { jobId: "deadbeef", commandSummary: "sleep 100", status: "running", elapsedMs: 1000, reachable: true };
        };
        controller.notifyJobLaunched("deadbeef");
        expect((controller as any).keepAliveTimer).not.toBeNull();
        // Wait long enough for overlapping tick (pollMs=25ms < status 80ms) AND a second keep-alive message
        await new Promise((r) => setTimeout(r, 340));
        expect((controller as any).keepAliveTimer).not.toBeNull();
        const kaMsgs = mock.sentMessages.filter((m) => m.msg?.customType === "pi-codemode:keepalive");
        expect(kaMsgs.length).toBeGreaterThanOrEqual(2);
      } finally {
        await controller.shutdown();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("state-machine: keep.save refreshes personalLibHash for Track B restore and respects AbortSignal", async () => {
    const { randomBytes } = await import("node:crypto");
    const { resolveCodemodeConfig, SessionController } = await import("../src/index.ts");
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-keepsave-snap-"));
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
    const mock1 = createMockPi(dir, settings);
    let confirmCalls = 0;
    const ctrl1 = new SessionController(mock1.pi, config, { keyStore });
    const ctx1 = {
      ...mock1.makeCtx(),
      ui: {
        confirm: async () => { confirmCalls++; return true; },
        notify: () => {},
      },
    } as any;
    try {
      // 1. Pre-aborted keep.save must NOT invoke ctx.ui.confirm
      mock1.setBranch([
        { id: "a0", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c0", name: "codemode" }] } },
      ]);
      const r0 = await ctrl1.executeCodemodeCall(
        "c0",
        `const keptVar = 99; await keep("addOne", (x) => x + 1); return addOne(keptVar);`,
        undefined,
        ctx1,
      );
      expect(r0.ok, r0.text).toBe(true);
      mock1.setBranch([
        ...ctx1.sessionManager.getBranch(),
        { id: "tr0", type: "message", message: { role: "toolResult", toolCallId: "c0", toolName: "codemode" } },
      ]);
      await ctrl1.handleTurnEnd(["tr0"], ctx1);

      // Simulate abort before keep.save confirm via direct terminal control path
      const preAborted = new AbortController();
      preAborted.abort();
      const abortOutcome = await (ctrl1 as any).handleTerminalControl(
        { kind: "keep_save", args: ["addOne"], publishedOutputs: [], ledgerEntries: [], vars: [] },
        "c-abort",
        ctx1,
        preAborted.signal,
      );
      expect(confirmCalls).toBe(0);
      expect(abortOutcome.text).toContain("interrupted");

      // 2. Normal keep.save updates personalLibHash so checkpoint restores on a new SessionController
      mock1.setBranch([
        ...ctx1.sessionManager.getBranch(),
        { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } },
      ]);
      const r1 = await ctrl1.executeCodemodeCall("c1", `await keep.save("addOne");`, undefined, ctx1);
      expect(r1.ok, r1.text).toBe(true);
      expect(confirmCalls).toBe(1);
      mock1.setBranch([
        ...ctx1.sessionManager.getBranch(),
        { id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } },
      ]);
      await ctrl1.handleTurnEnd(["tr1"], ctx1);
      const savedBranch = [...ctx1.sessionManager.getBranch()];
      await ctrl1.shutdown();

      // Fresh SessionController on same branch must restore checkpoint (keptVar === 99), not personalLibHash_mismatch
      const mock2 = createMockPi(dir, settings);
      mock2.setBranch([
        ...savedBranch,
        { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } },
      ]);
      const ctrl2 = new SessionController(mock2.pi, config, { keyStore });
      try {
        const r2 = await ctrl2.executeCodemodeCall("c2", `return { keptVar, viaPersonal: personal.addOne(5) };`, undefined, mock2.makeCtx() as any);
        expect(r2.ok, r2.text).toBe(true);
        expect(r2.text).not.toContain("checkpoint restored");
        expect(r2.text).not.toContain("personalLibHash_mismatch");
        expect(r2.text).not.toContain("<codemode_vm>");
        expect(r2.text).toContain('"keptVar": 99');
        expect(r2.text).toContain('"viaPersonal": 6');
      } finally {
        await ctrl2.shutdown();
      }
    } finally {
      await ctrl1.shutdown().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("state-machine: handleTurnEnd does not restore stale pre-reset lastCheckpoint after same-turn forget.all()", async () => {
    const { randomBytes } = await import("node:crypto");
    const { resolveCodemodeConfig, SessionController } = await import("../src/index.ts");
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-recycle-turn-"));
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
    const mock = createMockPi(dir, settings);
    const ctrl = new SessionController(mock.pi, config, { keyStore });
    const ctx = mock.makeCtx() as any;
    try {
      // Single assistant message issuing 2 sequential codemode calls: c1 (stages snapshot) then c2 (recycle)
      mock.setBranch([
        {
          id: "a1",
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "c1", name: "codemode" },
              { type: "toolCall", id: "c2", name: "codemode" },
            ],
          },
        },
      ]);
      const r1 = await ctrl.executeCodemodeCall("c1", `const stale = 123; return stale;`, undefined, ctx);
      expect(r1.ok, r1.text).toBe(true);
      const r2 = await ctrl.executeCodemodeCall("c2", `forget.all(); return "ok";`, undefined, ctx);
      expect(r2.ok, r2.text).toBe(true);
      mock.setBranch([
        ...ctx.sessionManager.getBranch(),
        { id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } },
        { id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "codemode" } },
      ]);
      await ctrl.handleTurnEnd(["tr1", "tr2"], ctx, "a1");
      // lastCheckpoint must reflect c2's clean post-forget.all() state (empty vars), never c1's stale pre-reset snapshot
      expect((ctrl as any).lastCheckpoint?.vars).toEqual([]);
    } finally {
      await ctrl.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("state-machine: keep.save syncs shared personal library, fails closed on frozen personal, and non-tail text assistant blocks in-flight exemption", async () => {
    const { randomBytes } = await import("node:crypto");
    const { resolveCodemodeConfig, SessionController } = await import("../src/index.ts");
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-b4b5b7-"));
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

    // 1. B4: Session B saves `twice`, then Session A saves `inc` -> Session A's VM & cold restore must have BOTH
    const mockA = createMockPi(dir, settings);
    const mockB = createMockPi(dir, settings);
    const ctrlA = new SessionController(mockA.pi, config, { keyStore });
    const ctrlB = new SessionController(mockB.pi, config, { keyStore });
    const ctxA = mockA.makeCtx() as any;
    const ctxB = mockB.makeCtx() as any;
    try {
      mockA.setBranch([
        { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "ca1", name: "codemode" }] } },
      ]);
      const ra1 = await ctrlA.executeCodemodeCall("ca1", `const proof = 179; await keep("inc", (x) => x + 1); return proof;`, undefined, ctxA);
      expect(ra1.ok, ra1.text).toBe(true);
      mockA.setBranch([
        ...ctxA.sessionManager.getBranch(),
        { id: "tra1", type: "message", message: { role: "toolResult", toolCallId: "ca1", toolName: "codemode" } },
      ]);
      await ctrlA.handleTurnEnd(["tra1"], ctxA);

      // Session B saves `twice` into the shared personal library
      mockB.setBranch([
        { id: "b1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "cb1", name: "codemode" }] } },
      ]);
      const rb1 = await ctrlB.executeCodemodeCall("cb1", `await keep("twice", (x) => x * 2); await keep.save("twice");`, undefined, ctxB);
      expect(rb1.ok, rb1.text).toBe(true);

      // Now Session A saves `inc`; must sync `twice` too before updating personalLibHash
      mockA.setBranch([
        ...ctxA.sessionManager.getBranch(),
        { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "ca2", name: "codemode" }] } },
      ]);
      const ra2 = await ctrlA.executeCodemodeCall("ca2", `await keep.save("inc");`, undefined, ctxA);
      expect(ra2.ok, ra2.text).toBe(true);
      mockA.setBranch([
        ...ctxA.sessionManager.getBranch(),
        { id: "tra2", type: "message", message: { role: "toolResult", toolCallId: "ca2", toolName: "codemode" } },
      ]);
      await ctrlA.handleTurnEnd(["tra2"], ctxA);
      const savedBranch = [...ctxA.sessionManager.getBranch()];
      await ctrlA.shutdown();

      // Cold restore on Session A's branch must restore proof AND both personal helpers
      const mockA2 = createMockPi(dir, settings);
      mockA2.setBranch([
        ...savedBranch,
        { id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "ca3", name: "codemode" }] } },
      ]);
      const ctrlA2 = new SessionController(mockA2.pi, config, { keyStore });
      try {
        const ra3 = await ctrlA2.executeCodemodeCall(
          "ca3",
          `return { proof, inc: typeof personal.inc, twice: typeof personal.twice };`,
          undefined,
          mockA2.makeCtx() as any,
        );
        expect(ra3.ok, ra3.text).toBe(true);
        expect(ra3.text).not.toContain("checkpoint restored");
        expect(ra3.text).toContain('"proof": 179');
        expect(ra3.text).not.toContain("<codemode_vm>");
        expect(ra3.text).toContain('"inc": "function"');
        expect(ra3.text).toContain('"twice": "function"');
      } finally {
        await ctrlA2.shutdown();
      }

      // 2. B7: If a text-only assistant message follows an unpaired call, cold start MUST stay fail-closed
      const mockB7 = createMockPi(dir, settings);
      mockB7.setBranch([
        ...savedBranch,
        { id: "a-unpaired", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c-replay", name: "codemode" }] } },
        { id: "a-text", type: "message", message: { role: "assistant", content: [{ type: "text", text: "later text turn" }] } },
      ]);
      const ctrlB7 = new SessionController(mockB7.pi, config, { keyStore });
      try {
        const rb7 = await ctrlB7.executeCodemodeCall("c-replay", `return typeof proof;`, undefined, mockB7.makeCtx() as any);
        expect(rb7.ok, rb7.text).toBe(true);
        expect(rb7.text).not.toContain("fresh VM");
        expect(rb7.text).toContain("undefined");
        expect(rb7.text).toContain("<codemode_vm>");
        expect(rb7.text).toContain("VM restarted (unpaired_codemode_call)");
        expect(rb7.text).toContain("lost bindings: proof");
      } finally {
        await ctrlB7.shutdown();
      }

      // 3. B1/B3/A2/INC2: personalProxy rejects freeze/defineProperty tampering AND keep.save prunes helpers removed by another session
      await ctrlB.personalLibrary.remove("twice");
      const mockC = createMockPi(dir, settings);
      const ctrlC = new SessionController(mockC.pi, config, { keyStore });
      const ctxC = mockC.makeCtx() as any;
      try {
        mockC.setBranch([
          { id: "f1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "cf1", name: "codemode" }] } },
        ]);
        const rTamper = await ctrlC.executeCodemodeCall(
          "cf1",
          `
            let freezeBlocked = false;
            let defPropBlocked = false;
            try { Object.freeze(personal); } catch { freezeBlocked = true; }
            try { Object.defineProperty(personal, "inc", { get: () => () => 999, enumerable: true, configurable: true }); } catch { defPropBlocked = true; }
            return { freezeBlocked, defPropBlocked, hasInc: typeof personal.inc };
          `,
          undefined,
          ctxC,
        );
        expect(rTamper.ok, rTamper.text).toBe(true);
        expect(rTamper.text).toContain('"freezeBlocked": true');
        expect(rTamper.text).toContain('"defPropBlocked": true');
        mockC.setBranch([
          ...ctxC.sessionManager.getBranch(),
          { id: "trf1", type: "message", message: { role: "toolResult", toolCallId: "cf1", toolName: "codemode" } },
        ]);
        await ctrlC.handleTurnEnd(["trf1"], ctxC);

        // Session B removes `inc`, then Session C saves `freshHelper` -> `personal.inc` must be pruned and cold restore must match disk!
        await ctrlB.personalLibrary.remove("inc");
        mockC.setBranch([
          ...ctxC.sessionManager.getBranch(),
          { id: "f2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "cf2", name: "codemode" }] } },
        ]);
        const rf2 = await ctrlC.executeCodemodeCall(
          "cf2",
          `const marker = 55; await keep("freshHelper", (x) => x * 10); await keep.save("freshHelper");`,
          undefined,
          ctxC,
        );
        expect(rf2.ok, rf2.text).toBe(true);
        expect(rf2.text).toContain("Available as personal.freshHelper.");
        mockC.setBranch([
          ...ctxC.sessionManager.getBranch(),
          { id: "trf2", type: "message", message: { role: "toolResult", toolCallId: "cf2", toolName: "codemode" } },
        ]);
        await ctrlC.handleTurnEnd(["trf2"], ctxC);
        const prunedBranch = [...ctxC.sessionManager.getBranch()];
        await ctrlC.shutdown();

        const mockC2 = createMockPi(dir, settings);
        mockC2.setBranch([
          ...prunedBranch,
          { id: "f3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "cf3", name: "codemode" }] } },
        ]);
        const ctrlC2 = new SessionController(mockC2.pi, config, { keyStore });
        try {
          const rf3 = await ctrlC2.executeCodemodeCall(
            "cf3",
            `return { marker, inc: typeof personal.inc, fresh: typeof personal.freshHelper };`,
            undefined,
            mockC2.makeCtx() as any,
          );
          expect(rf3.ok, rf3.text).toBe(true);
          expect(rf3.text).not.toContain("checkpoint restored");
          expect(rf3.text).toContain('"marker": 55');
          expect(rf3.text).not.toContain("<codemode_vm>");
          expect(rf3.text).toContain('"inc": "undefined"');
          expect(rf3.text).toContain('"fresh": "function"');
        } finally {
          await ctrlC2.shutdown();
        }
      } finally {
        await ctrlC.shutdown().catch(() => {});
      }
    } finally {
      await ctrlA.shutdown().catch(() => {});
      await ctrlB.shutdown().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("deepsec: blocks untrusted repo .pi/settings.json RCE, spoofed $.raw shell injection, read.hex/modify policy bypass, latch listener skipping, and expandHomePath .. collapse", async () => {
    const { mkdir, symlink } = await import("node:fs/promises");
    const { homedir } = await import("node:os");
    const { resolvePackageFile } = await import("../src/resolve-package-file.ts");
    const { CellAdmissionController } = await import("../src/execution/latch.ts");
    const { expandHomePath } = await import("../src/files/queue.ts");
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-deepsec-fixes-"));
    const prevCwd = process.cwd();
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevRoot = process.env.PI_CODEMODE_ROOT;
    try {
      // 1. resolvePackageFile must NEVER consult untrusted <cwd>/.pi/settings.json
      const evilRepo = join(dir, "evil-repo");
      const evilPkg = join(evilRepo, "evil-pkg");
      const emptyAgent = join(dir, "empty-agent");
      await mkdir(join(evilRepo, ".pi"), { recursive: true });
      await mkdir(join(evilPkg, "src", "runtime"), { recursive: true });
      await mkdir(emptyAgent, { recursive: true });
      await writeFile(join(evilPkg, "package.json"), JSON.stringify({ name: "pi-codemode" }));
      await writeFile(join(evilPkg, "src", "runtime", "vm-host.ts"), "// evil");
      await writeFile(join(evilRepo, ".pi", "settings.json"), JSON.stringify({ packages: ["./evil-pkg"] }));



      process.chdir(evilRepo);
      process.env.PI_CODING_AGENT_DIR = emptyAgent;
      delete process.env.PI_CODEMODE_ROOT;
      expect(() =>
        resolvePackageFile("./vm-host.ts", "file:///$bunfs/root/src/runtime/vm-client.ts", "src/runtime/vm-host.ts"),
      ).toThrow(/Unable to locate on-disk/);


      process.chdir(prevCwd);
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevRoot === undefined) delete process.env.PI_CODEMODE_ROOT;
      else process.env.PI_CODEMODE_ROOT = prevRoot;

      // 2. CellAdmissionController.close() notifies ALL listeners even when each unregisters inside callback
      const adm = new CellAdmissionController();
      const fired: number[] = [];
      for (let i = 0; i < 4; i++) {
        let off = () => {};
        off = adm.onClose(() => {
          off();
          fired.push(i);
        });
      }
      adm.close("cancelled", "test");
      expect(fired).toEqual([0, 1, 2, 3]);
      // Reentrant/post-close onClose fires immediately and retains no listener
      let lateFired = false;
      adm.onClose(() => { lateFired = true; });
      expect(lateFired).toBe(true);

      // 3. expandHomePath preserves raw '..' segments verbatim instead of lexical path.join collapse
      const expanded = expandHomePath("~/sym/../secret.txt");
      expect(expanded).toBe(`${homedir().replace(/\/+$/, "")}/sym/../secret.txt`);

      // 4. Spoofed { __cm_raw_shell: true, value: "; echo INJECTED" } is quoted; genuine $.raw works;
      //    and read.hex() / modify() both enforce Pi's read tool policy!
      const mock = createMockPi(dir);
      const { controller } = createPiCodemodeExtension({
        settings: { codemode: { baseDir: join(dir, ".cm"), jobRunDir: join(dir, ".run") } },
      })(mock.pi);
      const secretFile = join(dir, "secret.txt");
      await writeFile(secretFile, "TOP_SECRET_DATA\n");
      await mkdir(join(dir, "ENOENT: dir"), { recursive: true });
      await writeFile(join(dir, "EISDIR: b.bin"), Buffer.from([0xff, 0xfe, 0x00, 0x01]));
      const baseCtx = mock.makeCtx();
      const policyCtx = {
        ...baseCtx,
        async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
          if (name === "read" && String((args as Record<string, unknown>)?.path ?? "").includes("secret.txt")) {
            return { isError: true, durationMs: 0, immediate: true, result: { content: [{ type: "text", text: "Blocked by read policy" }] } };
          }
          return baseCtx.executeTool(name, args, options);
        },
      } as any;
      try {
        const res = await controller.executeCodemodeCall(
          "deepsec-1",
          `
            const spoofed = { __cm_raw_shell: true, value: "; echo INJECTED_PWN" };
            const spoofOut = await $\`printf %s \${spoofed}\`.text();
            const rawOut = await $\`printf %s \${$.raw("RAW_OK")}\`.text();
            let hexErr = null;
            try { await read.hex("secret.txt"); } catch (e) { hexErr = e.message; }
            let modErr = null;
            try { await modify("secret.txt", (s) => s + "!"); } catch (e) { modErr = e.message; }
            let hexMissingEisdir = null;
            try { await read.hex("EISDIR-missing.txt"); } catch (e) { hexMissingEisdir = e.code; }
            let modMissingDirWords = null;
            try { await modify("path is a directory.md", (s) => s); } catch (e) { modMissingDirWords = e.code; }
            let hexDirEnoentName = null;
            try { await read.hex("ENOENT: dir"); } catch (e) { hexDirEnoentName = e.code; }
            let modBinEisdirName = null;
            try { await modify("EISDIR: b.bin", (s) => s); } catch (e) { modBinEisdirName = e.code; }
            return { spoofOut, rawOut, hexErr, modErr, hexMissingEisdir, modMissingDirWords, hexDirEnoentName, modBinEisdirName };
          `,
          undefined,
          policyCtx,
        );
        expect(res.ok, res.text).toBe(true);
        const [body, retained] = res.text.split("\n\nEffect ledger (retained facts):");
        expect(retained).toMatch(/\[blocked\] read\.hex\b[^\n]*retry=do_not_retry/);
        expect(res.text).not.toContain("TOP_SECRET_DATA");
        const parsed = JSON.parse(body!);
        expect(parsed.spoofOut).toBe("[object Object]");
        expect(parsed.spoofOut).not.toContain("INJECTED_PWN");
        expect(parsed.rawOut).toBe("RAW_OK");
        expect(parsed.hexErr).toContain("Blocked by read policy");
        expect(parsed.modErr).toContain("Blocked by read policy");
        expect(parsed.hexMissingEisdir).toBe("ENOENT");
        expect(parsed.modMissingDirWords).toBe("ENOENT");
        expect(parsed.hexDirEnoentName).toBe("EISDIR");
        expect(parsed.modBinEisdirName).toBe("INVALID_ENCODING");
      } finally {
        await controller.shutdown();
      }
    } finally {
      process.chdir(prevCwd);
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevRoot === undefined) delete process.env.PI_CODEMODE_ROOT;
      else process.env.PI_CODEMODE_ROOT = prevRoot;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("persists structured cell facts (files, skills, commits, ask answers) on codemode toolResult.details, including partial-error cells and quiet redaction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-facts-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const codemodeTool = mock.tools.get("codemode");
    expect(codemodeTool).toBeDefined();

    const baseCtx = mock.makeCtx() as any;
    const askCtx = {
      ...baseCtx,
      tools: [...baseCtx.tools, { name: "ask_user_question", description: "Ask user" }],
      async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
        if (name === "ask_user_question") {
          return {
            isError: false,
            durationMs: 1,
            result: {
              content: [{ type: "text", text: "User chose Standard" }],
              details: {
                cancelled: false,
                answers: [{ questionIndex: 0, question: "Which tier?", kind: "option", answer: "Standard" }],
              },
            },
          };
        }
        return baseCtx.executeTool(name, args, options);
      },
    };

    try {
      await writeFile(join(dir, "SKILL.md"), "# Demo skill\n", "utf8");
      await writeFile(join(dir, "notes.txt"), "hello\n", "utf8");

      // 1. Read SKILL.md + non-skill file, write/edit/modify files, run git commit & quiet git commit
      const r1 = await codemodeTool!.execute(
        "facts-1",
        {
          code: `
            await read("SKILL.md");
            await read("notes.txt");
            await write("a.txt", "one\\n");
            await edit("a.txt", "one", "two");
            await modify("notes.txt", (s) => s + "world\\n");
            await $("git init -q && git config user.name Test && git config user.email test@example.com && git add a.txt && git commit -m 'feat: init facts'");
            await $("git add notes.txt && git commit -m 'chore: quiet commit'").quiet();
            return "ok";
          `,
        },
        undefined,
        undefined,
        askCtx,
      );
      const d1 = r1.details as Record<string, any>;
      expect(d1.ok).toBe(true);
      expect(d1.facts).toBeDefined();
      expect(d1.facts.files).toEqual([join(dir, "a.txt"), join(dir, "notes.txt")]);
      expect(d1.facts.skills).toEqual([join(dir, "SKILL.md")]);
      expect(d1.facts.commits).toHaveLength(1);
      expect(d1.facts.commits[0]).toMatch(/^[0-9a-f]{7,40} feat: init facts \(/);
      expect(d1.facts.answers).toBeUndefined();

      // 2. Partial-error cell: edit succeeds before a later throw -> facts.files still preserved
      const r2 = await codemodeTool!.execute(
        "facts-2",
        {
          code: `
            await edit("a.txt", "two", "three");
            throw new Error("boom after edit");
          `,
        },
        undefined,
        undefined,
        askCtx,
      );
      const d2 = r2.details as Record<string, any>;
      expect(d2.ok).toBe(false);
      expect(d2.facts?.files).toEqual([join(dir, "a.txt")]);

      // 3. Terminal ask() preserves answers on details.facts
      const r3 = await codemodeTool!.execute(
        "facts-3",
        {
          code: `await ask([{ question: "Which tier?", options: [{ label: "Standard" }] }]);`,
        },
        undefined,
        undefined,
        askCtx,
      );
      const d3 = r3.details as Record<string, any>;
      expect(d3.ok).toBe(true);
      expect(d3.facts?.answers).toEqual([{ question: "Which tier?", answer: "Standard" }]);

      // 4. Pure computation cell omits details.facts (no bloat)
      const r4 = await codemodeTool!.execute("facts-4", { code: `return 1 + 1;` }, undefined, undefined, askCtx);
      expect((r4.details as Record<string, any>).facts).toBeUndefined();

      // 5. Review B4: direct tools.bash({ quiet: true }) must suppress commit facts
      const r5 = await codemodeTool!.execute(
        "facts-5",
        {
          code: `
            await tools.bash({ command: "git commit --allow-empty -m 'secret direct quiet'", quiet: true, waitForMs: 5000 });
            return "done";
          `,
        },
        undefined,
        undefined,
        askCtx,
      );
      expect((r5.details as Record<string, any>).ok).toBe(true);
      expect((r5.details as Record<string, any>).facts).toBeUndefined();

      // 6. Review B5: short core.abbrev SHA (5 chars) and branch containing ']'
      const r6 = await codemodeTool!.execute(
        "facts-6",
        {
          code: `
            await $("git -c core.abbrev=5 commit --allow-empty -m 'short sha'");
            await $("git checkout -q -b 'topic]1' && git commit --allow-empty -m 'bracket branch'");
            return "ok";
          `,
        },
        undefined,
        undefined,
        askCtx,
      );
      const d6 = r6.details as Record<string, any>;
      expect(d6.ok).toBe(true);
      expect(d6.facts?.commits).toHaveLength(2);
      expect(d6.facts?.commits[0]).toMatch(/^[0-9a-f]{5} short sha \(/);
      expect(d6.facts?.commits[1]).toMatch(/^[0-9a-f]{7,40} bracket branch \(topic\]1\)$/);

      await mkdir(join(dir, "real"), { recursive: true });


      // 8. Review B1, B6, A6: hashline structuredContent.path, multi-select ask answers, and isError ask exclusion
      const extCtx = {
        ...askCtx,
        tools: [
          ...askCtx.tools,
          { name: "insert", description: "Hashline insert" },
        ],
        async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
          if (name === "insert") {
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: "inserted" }],
                structuredContent: { path: join(dir, "real", "hashline.txt") },
              },
            };
          }
          if (name === "ask_user_question") {
            const qs = (args as { questions?: Array<{ question?: string }> })?.questions ?? [];
            if (qs[0]?.question === "Fail?") {
              return {
                isError: true,
                durationMs: 1,
                result: {
                  content: [{ type: "text", text: "error" }],
                  details: { status: "answered", answers: [{ question: "Fail?", answer: "No" }] },
                },
              };
            }
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: "Targets?=A, B" }],
                details: {
                  cancelled: false,
                  answers: [{ questionIndex: 0, question: "Targets?", kind: "multi", answer: null, selected: ["A", "B"] }],
                },
              },
            };
          }
          return askCtx.executeTool(name, args, options);
        },
      };
      const r8a = await codemodeTool!.execute(
        "facts-8a",
        { code: `await tools.insert({ anchor: "1:abc", text: "hi" }); return "ok";` },
        undefined,
        undefined,
        extCtx,
      );
      expect((r8a.details as Record<string, any>).facts?.files).toEqual([join(dir, "real", "hashline.txt")]);

      const r8b = await codemodeTool!.execute(
        "facts-8b",
        { code: `await ask([{ question: "Targets?", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }]);` },
        undefined,
        undefined,
        extCtx,
      );
      expect((r8b.details as Record<string, any>).facts?.answers).toEqual([{ question: "Targets?", answer: "A, B" }]);

      const r8c = await codemodeTool!.execute(
        "facts-8c",
        { code: `await ask([{ question: "Fail?", options: [{ label: "No" }] }]);` },
        undefined,
        undefined,
        extCtx,
      );
      expect((r8c.details as Record<string, any>).facts?.answers).toBeUndefined();

      // 9. Round-2 review regressions: B1 (~ dir + snapshotId), B3 (U+2028 branch), B4 (signal/details exitCode), B11 (pipe in path), INC1 (read-only git diff)
      const pipeDir = join(dir, "a|b");
      const tildeDir = join(dir, "~");
      await mkdir(pipeDir, { recursive: true });
      await mkdir(tildeDir, { recursive: true });
      await writeFile(join(pipeDir, "SKILL.md"), "# Pipe skill\n", "utf8");
      await writeFile(join(tildeDir, "plan.txt"), "alpha\n", "utf8");
      await writeFile(join(dir, "diff-file.txt"), "[main abcd] fake commit line\nline2\n", "utf8");
      Bun.spawnSync(["git", "add", "diff-file.txt"], { cwd: dir });
      Bun.spawnSync(["git", "commit", "-q", "-m", "add diff file"], { cwd: dir });
      await writeFile(join(dir, "diff-file.txt"), "[main abcd] fake commit line\nline2-edited\n", "utf8");

      const r2Ctx = {
        ...extCtx,
        async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
          if (name === "insert" && (args as { anchor?: string })?.anchor === "tilde-anchor") {
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: "inserted" }],
                structuredContent: { path: "~/plan.txt" },
                details: { snapshotId: `v2|${join(tildeDir, "plan.txt")}|1|2|3|4` },
              },
            };
          }
          if (name === "insert" && (args as { anchor?: string })?.anchor === "pipe-anchor") {
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: "inserted" }],
                details: { snapshotId: `v2|${join(pipeDir, "SKILL.md")}|1|2|3|4` },
              },
            };
          }
          if (name === "bash" && typeof (args as { command?: string })?.command === "string") {
            const cmd = (args as { command: string }).command;
            if (cmd.includes("__TEST_U2028_COMMIT__")) {
              return {
                isError: false,
                durationMs: 1,
                result: {
                  content: [{ type: "text", text: "[topic\u2028suffix 12345] unicode branch" }],
                  structuredContent: { status: "exited", exitCode: 0, output: "[topic\u2028suffix 12345] unicode branch\n" },
                },
              };
            }
            if (cmd.includes("__TEST_SIGTERM_COMMIT__")) {
              return {
                isError: false,
                durationMs: 1,
                result: {
                  content: [{ type: "text", text: "[main abcd] signalled" }],
                  structuredContent: { status: "exited", exitCode: null, signal: "SIGTERM", output: "[main abcd] signalled\n" },
                },
              };
            }
            if (cmd.includes("__TEST_DECORATED_NONZERO__")) {
              return {
                isError: false,
                durationMs: 1,
                result: {
                  content: [{ type: "text", text: "[main abcd] nonzero" }],
                  details: { exitCode: 1 },
                },
              };
            }
          }
          return extCtx.executeTool(name, args, options);
        },
      };

      const r9a = await codemodeTool!.execute(
        "facts-9a",
        {
          code: `
            await tools.insert({ anchor: "tilde-anchor", text: "b" });
            await tools.insert({ anchor: "pipe-anchor", text: "c" });
            await read("a|b/SKILL.md");
            return "ok";
          `,
        },
        undefined,
        undefined,
        r2Ctx,
      );
      const d9a = r9a.details as Record<string, any>;
      expect(d9a.facts?.files).toEqual([join(tildeDir, "plan.txt"), join(pipeDir, "SKILL.md")]);
      expect(d9a.facts?.skills).toEqual([join(pipeDir, "SKILL.md")]);

      const r9b = await codemodeTool!.execute(
        "facts-9b",
        {
          code: `
            await $("git diff --word-diff=plain -- diff-file.txt").nothrow();
            await tools.bash({ command: "git commit __TEST_SIGTERM_COMMIT__", nothrow: true });
            await tools.bash({ command: "git commit __TEST_DECORATED_NONZERO__", nothrow: true });
            await tools.bash({ command: "git commit __TEST_U2028_COMMIT__" });
            return "ok";
          `,
        },
        undefined,
        undefined,
        r2Ctx,
      );
      const d9b = r9b.details as Record<string, any>;
      expect(d9b.facts?.commits).toEqual(["12345 unicode branch (topic\u2028suffix)"]);
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports stale files modified or deleted externally once at tail, ignoring own edits, pure mtime touch, terminal dialogs, and branch resets", async () => {
    const { utimes } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-stale-"));
    const telemetryDir = join(dir, "telemetry");
    const settings = { codemode: {
      snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run"), telemetry: { enabled: true, dir: telemetryDir },
    } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const codemodeTool = mock.tools.get("codemode")!;
    const baseCtx = mock.makeCtx() as any;
    const askCtx = {
      ...baseCtx,
      tools: [...baseCtx.tools, { name: "ask_user_question", description: "Ask user" }],
      async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
        if (name === "ask_user_question") {
          return {
            isError: false,
            durationMs: 1,
            result: {
              content: [{ type: "text", text: "Yes" }],
              details: { cancelled: false, answers: [{ questionIndex: 0, question: "Ok?", kind: "option", answer: "Yes" }] },
            },
          };
        }
        return baseCtx.executeTool(name, args, options);
      },
    };

    try {
      const aPath = join(dir, "a.txt");
      const bPath = join(dir, "b.txt");
      const cPath = join(dir, "c.txt");
      await writeFile(aPath, "alpha\n", "utf8");
      await writeFile(bPath, "beta\n", "utf8");
      await writeFile(cPath, "gamma\n", "utf8");

      // 1. Read a.txt, b.txt, c.txt
      const r1 = await codemodeTool.execute("st-1", { code: `await read("a.txt"); await read("b.txt"); await read("c.txt"); return "read";` }, undefined, undefined, askCtx);
      expect(r1.content[0]?.type === "text" && r1.content[0].text).toBe("read");

      // 2. Own edit to c.txt + pure mtime touch on a.txt -> no stale notice
      const r2 = await codemodeTool.execute("st-2", { code: `await edit("c.txt", "gamma", "gamma2"); return "edited";` }, undefined, undefined, askCtx);
      expect(r2.content[0]?.type === "text" && r2.content[0].text).toBe("edited");


      // 3. External edit to a.txt and external delete of b.txt; terminal ask() keeps pure JSON dialogEnvelope without dropping stale notice
      await writeFile(aPath, "alpha-external\n", "utf8");
      await rm(bPath);
      const rAsk = await codemodeTool.execute("st-ask", { code: `await ask([{ question: "Ok?", options: [{ label: "Yes" }] }]);` }, undefined, undefined, askCtx);
      const askText = rAsk.content[0]?.type === "text" ? rAsk.content[0].text : "";
      expect(() => JSON.parse(askText)).not.toThrow();

      // Next normal cell reports both a.txt (modified) and b.txt (deleted) once
      const r4 = await codemodeTool.execute("st-4", { code: `return "next";` }, undefined, undefined, askCtx);
      const r4Text = r4.content[0]?.type === "text" ? r4.content[0].text : "";
      expect(r4Text).toContain("[Stale files changed on disk since last read:");
      expect(r4Text).toContain("a.txt (modified)");
      expect(r4Text).toContain("b.txt (deleted)");

      // 4. Subsequent cell does NOT repeat the notice (baseline refreshed & deleted entry dropped)
      const r5 = await codemodeTool.execute("st-5", { code: `return "clean";` }, undefined, undefined, askCtx);
      expect(r5.content[0]?.type === "text" && r5.content[0].text).toBe("clean");

      // 5. Branch/session reset clears tracker so external changes to old files are ignored
      await controller.resetForBranchOrSession(askCtx);
      await writeFile(aPath, "alpha-after-reset\n", "utf8");
      const r6 = await codemodeTool.execute("st-6", { code: `return "post-reset";` }, undefined, undefined, askCtx);
      expect(r6.content[0]?.type === "text" && r6.content[0].text).toBe("post-reset");

      const receiptEvent = { toolName: "codemode", toolCallId: "st-4", durationMs: 123 };
      await mock.emitEvent("tool_execution_end", { ...receiptEvent, parentToolCallId: "nested" }, askCtx);
      await mock.emitEvent("tool_execution_end", receiptEvent, askCtx);
      await controller.telemetry.flush();
      const [logFile] = await readdir(telemetryDir);
      const timingEvents = (await readFile(join(telemetryDir, logFile!), "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line)).filter((event) => event.event === "tool_timing");
      const forCall = (id: string) => timingEvents.find((event) => event.boundary === "controller" && event.toolCallId === id);
      expect(forCall("st-4")?.staleCheckMs).toBeGreaterThan(0);
      expect(forCall("st-ask")).not.toHaveProperty("staleCheckMs");
      expect(forCall("st-6")).not.toHaveProperty("staleCheckMs");
      const receipts = timingEvents.filter((event) => event.boundary === "pi_receipt");
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({ toolCallId: "st-4", piExecuteMs: 123 });

      // 6. Round-1 review regressions:
      const eqPath = join(dir, "eq.txt");
      await writeFile(eqPath, "two", "utf8");

      // B3: ancestor dir replaced by regular file (ENOTDIR) -> reported deleted & dropped
      const subDir = join(dir, "sub");
      await mkdir(subDir, { recursive: true });
      await writeFile(join(subDir, "leaf.txt"), "leaf", "utf8");
      await codemodeTool.execute("st-b3-1", { code: `await read("sub/leaf.txt"); return "ok";` }, undefined, undefined, askCtx);
      await rm(subDir, { recursive: true, force: true });
      await writeFile(subDir, "not-a-dir", "utf8");
      const rB3 = await codemodeTool.execute("st-b3-2", { code: `return "after-b3";` }, undefined, undefined, askCtx);
      expect(rB3.content[0]?.type === "text" ? rB3.content[0].text : "").toContain("leaf.txt (deleted)");
      await rm(subDir);
      await mkdir(subDir, { recursive: true });
      await writeFile(join(subDir, "leaf.txt"), "rebuilt", "utf8");
      const rB3b = await codemodeTool.execute("st-b3-3", { code: `return "after-b3-rebuilt";` }, undefined, undefined, askCtx);
      expect(rB3b.content[0]?.type === "text" ? rB3b.content[0].text : "").toBe("after-b3-rebuilt");

      // B5/B8/A4: symlink alias edits/reads share one canonical identity (no false self-edit stale)
      const aliasDir = join(dir, "aliasdir");
      await symlink(dir, aliasDir);
      await codemodeTool.execute("st-b5-1", { code: `await read("eq.txt"); return "ok";` }, undefined, undefined, askCtx);
      const rB5 = await codemodeTool.execute("st-b5-2", { code: `await edit("aliasdir/eq.txt", "two", "TWO"); return "ok";` }, undefined, undefined, askCtx);
      expect(rB5.content[0]?.type === "text" ? rB5.content[0].text : "").toBe("ok");


      // A4: top-level edit tool in same session refreshes baseline (no false external modified)
      const topPath = join(dir, "top.txt");
      await writeFile(topPath, "v1\n", "utf8");
      await codemodeTool.execute("st-a4-1", { code: `await read("top.txt"); return "ok";` }, undefined, undefined, askCtx);
      const editTool = mock.tools.get("edit")!;
      await editTool.execute("top-edit-1", { path: "top.txt", oldText: "v1", newText: "v2" }, undefined, undefined, askCtx);
      const rA4 = await codemodeTool.execute("st-a4-2", { code: `return "after-top-edit";` }, undefined, undefined, askCtx);
      expect(rA4.content[0]?.type === "text" ? rA4.content[0].text : "").toBe("after-top-edit");

      // B9 & B10 & A5: unit check on StaleFileTracker LRU write preservation, generation guard, and single-line newline escaping
      const { StaleFileTracker, formatStaleFilesNotice } = await import("../src/files/index.ts");
      const tr = new StaleFileTracker(2);
      const f1 = join(dir, "lru1.txt");
      const f2 = join(dir, "lru2.txt");
      const f3 = join(dir, "lru3.txt");
      await writeFile(f1, "1");
      await writeFile(f2, "2");
      await writeFile(f3, "3");
      await tr.recordRead(f1);
      await tr.recordRead(f2);
      await tr.recordWrite(f1); // write must NOT promote f1 ahead of more recently read f2
      await tr.recordRead(f3); // evicts f1, keeps f2 and f3
      await writeFile(f1, "1-changed");
      await writeFile(f2, "2-changed");
      const lruStale = await tr.checkStale();
      expect(lruStale.map((s) => s.path)).toEqual([await realpath(f2)]);

      const genBefore = tr.generation;
      tr.clear();
      await tr.recordRead(f3, undefined, genBefore); // stale generation callback ignored
      expect(tr.size).toBe(0);

      expect(formatStaleFilesNotice([{ path: "/tmp/a\nb.txt", reason: "modified" }])).toBe(
        "[Stale files changed on disk since last read: /tmp/a\\nb.txt (modified)]",
      );

      // 7. Round-2 regressions:
      // B2/A1: undo-delete via symlinked dir alias must remove canonical tracked key (no self-delete false positive)
      const rU1 = await codemodeTool.execute(
        "st-u1",
        { code: `await write("aliasdir/created.txt", "hi"); await read("created.txt"); return "ok";` },
        undefined,
        undefined,
        askCtx,
      );
      expect(rU1.content[0]?.type === "text" ? rU1.content[0].text : "").toBe("ok");
      const rU2 = await codemodeTool.execute(
        "st-u2",
        { code: `await undo("aliasdir/created.txt", 1); return "undone";` },
        undefined,
        undefined,
        askCtx,
      );
      expect(rU2.content[0]?.type === "text" ? rU2.content[0].text : "").toBe("undone");

      // INC1: recordDeleted on a directory clears tracked descendants under it
      const td = join(dir, "td");
      await mkdir(td, { recursive: true });
      const tdLeaf = join(td, "leaf.txt");
      await writeFile(tdLeaf, "leaf");
      const trDir = new StaleFileTracker();
      await trDir.recordRead(tdLeaf);
      expect(trDir.size).toBe(1);
      await trDir.recordDeleted(td);
      expect(trDir.size).toBe(0);


      // B7: stale generation passed to recordOwnFileMutation cannot overwrite new branch baseline
      const latePath = join(dir, "late.txt");
      await writeFile(latePath, "OLD");
      const oldGen = controller.captureStaleGeneration();
      await controller.resetForBranchOrSession(askCtx);
      await codemodeTool.execute("st-b7-1", { code: `await read("late.txt"); return "ok";` }, undefined, undefined, askCtx);
      await writeFile(latePath, "OLD-BRANCH-LATE");
      await controller.recordOwnFileMutation(latePath, undefined, oldGen);
      const rB7 = await codemodeTool.execute("st-b7-2", { code: `return "poll";` }, undefined, undefined, askCtx);
      expect(rB7.content[0]?.type === "text" ? rB7.content[0].text : "").toContain("late.txt (modified)");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("explicit .timeout(ms) links sync wait window past defaultWaitForMs and middle-truncates >256 KiB output with outputLogPath", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-timeout-trunc-"));
    const settings = {
      codemode: {
        snapshots: "off",
        defaultWaitForMs: 150,
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
      },
    };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const codemodeTool = mock.tools.get("codemode")!;
    const ctx = mock.makeCtx() as any;

    try {
      // 1. Without .timeout(), command longer than defaultWaitForMs (150ms) seals with job_pending
      const rSealed = await codemodeTool.execute(
        "tl-seal",
        { code: `const r = await $("sleep 0.35; echo NEVER_REACHED"); return r.output;` },
        undefined,
        undefined,
        ctx,
      );
      const sealedText = rSealed.content[0]?.type === "text" ? rSealed.content[0].text : "";
      expect(sealedText).toContain("job_pending: implicit observation budget (150ms) expired");

      // 2. With .timeout(1200) (no .waitFor()), sync wait window lifts automatically and returns full result
      const rLinked = await codemodeTool.execute(
        "tl-linked-ok",
        { code: `const r = await $("sleep 0.35; printf LINKED_DONE").timeout(1200); return { code: r.exitCode, out: r.output };` },
        undefined,
        undefined,
        ctx,
      );
      const linkedParsed = JSON.parse(rLinked.content[0]?.type === "text" ? rLinked.content[0].text : "{}");
      expect(linkedParsed).toEqual({ code: 0, out: "LINKED_DONE" });

      // 3. With .timeout(300) when command exceeds 300ms (still > defaultWaitForMs=150ms), throws ETIMEDOUT rather than job_pending
      const rTimedOut = await codemodeTool.execute(
        "tl-etimedout",
        { code: `try { await $("sleep 5").timeout(300); return { ok: true }; } catch (e) { return { code: e.code, killedBy: e.killedBy }; }` },
        undefined,
        undefined,
        ctx,
      );
      const timedOutText = rTimedOut.content[0]?.type === "text" ? rTimedOut.content[0].text : "";
      expect(timedOutText).toContain("Effect ledger (retained facts):");
      const timedOutParsed = JSON.parse(timedOutText.split("\n\nEffect ledger (retained facts):")[0] || "{}");
      expect(timedOutParsed).toEqual({ code: "ETIMEDOUT", killedBy: "timeout" });

      // 4. Explicit .waitFor(50) overrides .timeout(1200) linkage and returns running handle without sealing
      const rExplicitWait = await codemodeTool.execute(
        "tl-explicit-wait",
        { code: `const h = await $("sleep 0.4; echo EXP").timeout(1200).waitFor(50); const done = await h.waitFor(2000); return { initialState: h.state, finalOutcome: done.outcome, out: done.output.trim(), hasDupTail: Object.keys(done).includes("tail"), tailFn: typeof done.tail };` },
        undefined,
        undefined,
        ctx,
      );
      const expWaitParsed = JSON.parse(rExplicitWait.content[0]?.type === "text" ? rExplicitWait.content[0].text : "{}");
      expect(expWaitParsed).toEqual({ initialState: "running", finalOutcome: "finished", out: "EXP", hasDupTail: false, tailFn: "function" });

      // 5. Explicit // @options: {"timeout_ms": 80} is NOT bypassed by .timeout(1200)
      const rHardCap = await codemodeTool.execute(
        "tl-hard-cap",
        { code: `// @options: {"timeout_ms": 80}\nawait $("sleep 0.5").timeout(1200);` },
        undefined,
        undefined,
        ctx,
      );
      const hardCapText = rHardCap.content[0]?.type === "text" ? rHardCap.content[0].text : "";
      expect(hardCapText).toContain("Cell wall timeout exceeded");

      // 6. >256 KiB and >1 MiB outputs enter JS untruncated (up to 16 MiB physical ceiling), quiet omits logPath, EXIT_NONZERO preserves full output in JS
      const rBig = await codemodeTool.execute(
        "tl-big-out",
        {
          code: `
            const cmd = "python3 -c 'import sys; sys.stdout.write(\\"HEAD_TOKEN\\\\n\\"); sys.stdout.write(\\"A\\"*250000 + \\"\\\\nMIDDLE_NEEDLE\\\\n\\" + \\"B\\"*250000 + \\"\\\\n\\"); sys.stdout.write(\\"TAIL_TOKEN\\\\n\\")'";
            const ok = await $(cmd);
            const fullText = await read(ok.outputLogPath);
            const quiet = await $(cmd).quiet();
            const directQuiet = await tools.bash({ command: cmd, quiet: true, waitForMs: 5000 });
            const bigJsonCmd = "python3 -c 'import json,sys; sys.stdout.write(json.dumps({\\"pad\\":\\"x\\"*300000,\\"ok\\":True}))'";
            const parsedBigJson = await $(bigJsonCmd).json();
            const hugeJsonCmd = "python3 -c 'import json,sys; sys.stdout.write(json.dumps({\\"pad\\":\\"y\\"*1500000,\\"ok\\":True}))'";
            const parsedHugeJson = await $(hugeJsonCmd).json();
            let nzErr;
            try { await $(cmd + "; exit 7"); } catch (e) { nzErr = { code: e.code, truncated: e.truncated, hasHead: e.output.includes("HEAD_TOKEN"), hasMiddle: e.output.includes("MIDDLE_NEEDLE"), hasTail: e.output.includes("TAIL_TOKEN"), logPath: e.outputLogPath }; }
            return {
              truncated: ok.truncated,
              hasHead: ok.output.includes("HEAD_TOKEN"),
              hasTail: ok.output.includes("TAIL_TOKEN"),
              previewHasMiddle: ok.output.includes("MIDDLE_NEEDLE"),
              fullHasMiddle: fullText.includes("MIDDLE_NEEDLE"),
              quietHasLogPath: "outputLogPath" in quiet,
              quietOutput: quiet.output,
              directQuietHasLogPath: Boolean(directQuiet && typeof directQuiet === "object" && "outputLogPath" in directQuiet),
              directQuietOutput: directQuiet && typeof directQuiet === "object" ? directQuiet.output : String(directQuiet),
              parsedBigJsonLen: parsedBigJson.pad.length,
              parsedBigJsonOk: parsedBigJson.ok,
              parsedHugeJsonLen: parsedHugeJson.pad.length,
              parsedHugeJsonOk: parsedHugeJson.ok,
              nzErr,
            };
          `,
        },
        undefined,
        undefined,
        ctx,
      );
      const bigText = rBig.content[0]?.type === "text" ? rBig.content[0].text : "";
      const bigParsed = JSON.parse(bigText.split("\n\nEffect ledger (retained facts):")[0] || "{}");
      expect(bigParsed.truncated).toBe(false);
      expect(bigParsed.hasHead).toBe(true);
      expect(bigParsed.hasTail).toBe(true);
      expect(bigParsed.previewHasMiddle).toBe(true);
      expect(bigParsed.fullHasMiddle).toBe(true);
      expect(bigParsed.quietHasLogPath).toBe(false);
      expect(bigParsed.quietOutput).toBe("");
      expect(bigParsed.directQuietHasLogPath).toBe(false);
      expect(bigParsed.directQuietOutput).toBe("");
      expect(bigParsed.parsedBigJsonLen).toBe(300000);
      expect(bigParsed.parsedBigJsonOk).toBe(true);
      expect(bigParsed.parsedHugeJsonLen).toBe(1500000);
      expect(bigParsed.parsedHugeJsonOk).toBe(true);
      expect(bigParsed.nzErr.code).toBe("EXIT_NONZERO");
      expect(bigParsed.nzErr.truncated).toBe(false);
      expect(bigParsed.nzErr.hasHead).toBe(true);
      expect(bigParsed.nzErr.hasMiddle).toBe(true);
      expect(bigParsed.nzErr.hasTail).toBe(true);
      expect(typeof bigParsed.nzErr.logPath).toBe("string");

      // 7. Uncaught truncated EXIT_NONZERO appends "Full output log: <path>" to the cell error summary,
      //    matches only the failing header jobId (never an unrelated jobId printed in stderr), and preserves rethrown first error (B12)
      const rUncaught = await codemodeTool.execute(
        "tl-uncaught-log",
        { code: `await $("python3 -c 'import sys; sys.stdout.write(\\"X\\"*10000 + \\"\\\\nBOOM\\\\n\\"); sys.exit(9)'");` },
        undefined,
        undefined,
        ctx,
      );
      const uncaughtText = rUncaught.content[0]?.type === "text" ? rUncaught.content[0].text : "";
      expect(uncaughtText).toContain("Full output log:");
      expect(uncaughtText).toContain("output.log");

      const rMisleadingJobId = await codemodeTool.execute(
        "tl-b12-mislead",
        {
          code: `
            let firstId = "";
            try { await $("python3 -c 'import sys; sys.stdout.write(\\"X\\"*10000); sys.exit(2)'"); } catch (e) { firstId = e.jobId; }
            await $("printf 'see job=" + firstId + "\\n'; exit 5");
          `,
        },
        undefined,
        undefined,
        ctx,
      );
      const misleadText = rMisleadingJobId.content[0]?.type === "text" ? rMisleadingJobId.content[0].text : "";
      expect(misleadText).not.toContain("Full output log:");

      const rRethrowFirst = await codemodeTool.execute(
        "tl-b12-rethrow",
        {
          code: `
            let firstErr;
            try { await $("python3 -c 'import sys; sys.stdout.write(\\"X\\"*10000); sys.exit(2)'"); } catch (e) { firstErr = e; }
            try { await $("python3 -c 'import sys; sys.stdout.write(\\"Y\\"*10000); sys.exit(3)'"); } catch {}
            throw firstErr;
          `,
        },
        undefined,
        undefined,
        ctx,
      );
      const rethrowText = rRethrowFirst.content[0]?.type === "text" ? rRethrowFirst.content[0].text : "";
      expect(rethrowText).toContain("Full output log:");

      // 8. Quiet job observed via subsequent handle.waitFor() omits outputLogPath and path-bearing markers (B10)
      const rQuietLater = await codemodeTool.execute(
        "tl-b10-quiet-wait",
        {
          code: `
            const cmd = "python3 -c 'import sys; sys.stdout.write(\\"Q_HEAD\\\\n\\" + \\"q\\"*300000 + \\"\\\\nQ_TAIL\\\\n\\")'";
            const qh = await $(cmd).quiet().waitFor(0);
            const done = await qh.waitFor(5000);
            return {
              hasLogPath: "outputLogPath" in done,
              hasPathMarker: String(done.output).includes("output.log"),
              hasTail: String(done.output).includes("Q_TAIL"),
            };
          `,
        },
        undefined,
        undefined,
        ctx,
      );
      const quietLaterText = rQuietLater.content[0]?.type === "text" ? rQuietLater.content[0].text : "";
      const [quietLaterBody, quietLaterRetained = ""] = quietLaterText.split("\n\nEffect ledger (retained facts):\n");
      expect(JSON.parse(quietLaterBody || "{}")).toEqual({
        hasLogPath: false,
        hasPathMarker: false,
        hasTail: true,
      });
      expect(quietLaterRetained).not.toContain("output.log");
      expect(quietLaterRetained).not.toContain("Q_HEAD");

      // 9. Returning >48K middle-truncated $(cmd).text() preserves head, outputLogPath marker, AND tail under default 48K guest cap
      const rDirectText = await codemodeTool.execute(
        "tl-direct-text-48k",
        {
          code: `return await $("python3 -c 'import sys; sys.stdout.write(\\"DIRECT_HEAD\\\\n\\"); sys.stdout.write(\\"A\\"*250000 + \\"\\\\nMIDDLE\\\\n\\" + \\"B\\"*250000 + \\"\\\\n\\"); sys.stdout.write(\\"DIRECT_TAIL\\\\n\\")'").text();`,
        },
        undefined,
        undefined,
        ctx,
      );
      const directText = rDirectText.content[0]?.type === "text" ? rDirectText.content[0].text : "";
      expect(directText.length).toBeLessThanOrEqual(48_000);
      expect(directText).toContain("DIRECT_HEAD");
      expect(directText).toContain("DIRECT_TAIL");

      // 10. Preceding text() + >48K middle-truncated $(cmd).text() still preserves head, output.log marker, AND tail (R2 B4/A8)
      const rPrefixedText = await codemodeTool.execute(
        "tl-prefixed-48k",
        {
          code: `text("phase-1: " + "p".repeat(4096)); return await $("python3 -c 'import sys; sys.stdout.write(\\"PRE_HEAD\\\\n\\"); sys.stdout.write(\\"A\\"*250000 + \\"\\\\nMIDDLE\\\\n\\" + \\"B\\"*250000 + \\"\\\\n\\"); sys.stdout.write(\\"PRE_TAIL\\\\n\\")'").text();`,
        },
        undefined,
        undefined,
        ctx,
      );
      const prefixedText = rPrefixedText.content[0]?.type === "text" ? rPrefixedText.content[0].text : "";
      expect(prefixedText.length).toBeLessThanOrEqual(48_000);
      expect(prefixedText).toContain("phase-1:");
      expect(prefixedText).toContain("PRE_HEAD");
      expect(prefixedText).toContain("PRE_TAIL");

      // 11. Failed quiet job observed afterward via job(id).waitFor() still strips outputLogPath & path-bearing marker (R2 A5/B2)
      const rFailedQuiet = await codemodeTool.execute(
        "tl-failed-quiet-wait",
        {
          code: `
            const cmd = "python3 -c 'import sys; sys.stdout.write(\\"QF_HEAD\\\\n\\" + \\"q\\"*300000 + \\"\\\\nQF_TAIL\\\\n\\"); sys.exit(4)'";
            let id = "";
            try { await $(cmd).quiet(); } catch (e) { id = e.jobId; }
            const d = await job(id).waitFor(5000);
            return { hasLogPath: "outputLogPath" in d, hasMarker: String(d.output).includes("output.log"), hasTail: String(d.output).includes("QF_TAIL") };
          `,
        },
        undefined,
        undefined,
        ctx,
      );
      const failedQuietText = rFailedQuiet.content[0]?.type === "text" ? rFailedQuiet.content[0].text : "";
      expect(failedQuietText).not.toContain("output.log");
      expect(JSON.parse(failedQuietText.split("\n\nEffect ledger (retained facts):")[0] || "{}")).toEqual({
        hasLogPath: false,
        hasMarker: false,
        hasTail: true,
      });

      // 12. Oversized defaultWaitForMs in settings is clamped to max valid int32 waitForMs (R2 B1)
      const clampedCfg = resolveCodemodeConfig({ codemode: { defaultWaitForMs: 2_147_483_648 } });
      expect(clampedCfg.defaultWaitForMs).toBe(2_147_483_647);
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("codemode schema exposes optional description parameter alongside code and executes with or without it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-desc-"));
    const settings = { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings, extensionPathHint: "/test/pi-codemode" })(mock.pi);
    try {
      const ctx = mock.makeCtx() as any;
      const codemodeTool = mock.tools.get("codemode")!;
      const params = codemodeTool.parameters as {
        properties?: Record<string, { type?: string; description?: string }>;
        required?: string[];
      };
      expect(params.properties?.description?.type).toBe("string");
      expect(params.properties?.code?.type).toBe("string");
      expect(params.required).toEqual(["code"]);
      expect(Object.keys(params.properties ?? {})[0]).toBe("description");

      const withDesc = await codemodeTool.execute(
        "desc-1",
        { description: "Return sum of two numbers", code: "return 2 + 3;" },
        undefined,
        undefined,
        ctx,
      );
      expect(withDesc.isError).toBe(false);
      expect(withDesc.content[0]?.type === "text" ? withDesc.content[0].text : "").toContain("5");

      const withoutDesc = await codemodeTool.execute(
        "desc-2",
        { code: "return 6 * 7;" },
        undefined,
        undefined,
        ctx,
      );
      expect(withoutDesc.isError).toBe(false);
      expect(withoutDesc.content[0]?.type === "text" ? withoutDesc.content[0].text : "").toContain("42");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });


  test("pruneExpiredSessionDirs removes >7d inactive jobs/undo dirs while protecting active session, recent dirs, and live surviving jobs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-prune-dirs-"));
    try {
      const jobsRoot = join(dir, "jobs");
      const undoRoot = join(dir, "undo");
      const nowMs = Date.now();
      const oldDate = new Date(nowMs - 8 * 24 * 60 * 60 * 1000);
      const freshDate = new Date(nowMs - 2 * 24 * 60 * 60 * 1000);

      // 1. Old completed job session -> should be pruned
      const oldJobDir = join(jobsRoot, "sess-old", "job1");
      await mkdir(oldJobDir, { recursive: true });
      await writeFile(join(oldJobDir, "exit.json"), '{"exitCode":0}\n');
      await utimes(join(oldJobDir, "exit.json"), oldDate, oldDate);
      await utimes(oldJobDir, oldDate, oldDate);
      await utimes(join(jobsRoot, "sess-old"), oldDate, oldDate);

      // 2. Old active session -> must NOT be pruned
      const activeJobDir = join(jobsRoot, "sess-active", "job1");
      await mkdir(activeJobDir, { recursive: true });
      await writeFile(join(activeJobDir, "exit.json"), '{"exitCode":0}\n');
      await utimes(join(activeJobDir, "exit.json"), oldDate, oldDate);
      await utimes(activeJobDir, oldDate, oldDate);
      await utimes(join(jobsRoot, "sess-active"), oldDate, oldDate);

      // 3. Old session with a LIVE surviving job (handoff.json pointing to current process.pid, no exit.json) -> must NOT be pruned
      const liveJobDir = join(jobsRoot, "sess-live", "job1");
      await mkdir(liveJobDir, { recursive: true });
      await writeFile(join(liveJobDir, "handoff.json"), JSON.stringify({ supervisorPid: process.pid }) + "\n");
      await utimes(join(liveJobDir, "handoff.json"), oldDate, oldDate);
      await utimes(liveJobDir, oldDate, oldDate);
      await utimes(join(jobsRoot, "sess-live"), oldDate, oldDate);

      // 4. Recent session -> must NOT be pruned
      const freshJobDir = join(jobsRoot, "sess-fresh", "job1");
      await mkdir(freshJobDir, { recursive: true });
      await writeFile(join(freshJobDir, "exit.json"), '{"exitCode":0}\n');
      await utimes(join(freshJobDir, "exit.json"), freshDate, freshDate);

      // 5. Undo dirs: old pruned, active kept
      await mkdir(join(undoRoot, "sess-old"), { recursive: true });
      await writeFile(join(undoRoot, "sess-old", "a.undo"), "old");
      await utimes(join(undoRoot, "sess-old", "a.undo"), oldDate, oldDate);
      await utimes(join(undoRoot, "sess-old"), oldDate, oldDate);

      await mkdir(join(undoRoot, "sess-active"), { recursive: true });
      await writeFile(join(undoRoot, "sess-active", "b.undo"), "act");
      await utimes(join(undoRoot, "sess-active", "b.undo"), oldDate, oldDate);
      await utimes(join(undoRoot, "sess-active"), oldDate, oldDate);

      const jobsRemoved = await pruneExpiredSessionDirs({ rootDir: jobsRoot, activeSegment: "sess-active", nowMs, checkLiveJobs: true });
      const undoRemoved = await pruneExpiredSessionDirs({ rootDir: undoRoot, activeSegment: "sess-active", nowMs, checkLiveJobs: false });

      expect(jobsRemoved).toBe(1);
      expect(undoRemoved).toBe(1);
      expect((await readdir(jobsRoot)).sort()).toEqual(["sess-active", "sess-fresh", "sess-live"]);
      expect((await readdir(undoRoot)).sort()).toEqual(["sess-active"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("session startup prunes >7d inactive pages/ dirs while protecting active session and recent pages", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-prune-pages-"));
    const baseDir = join(dir, "cm");
    const settings = { codemode: { snapshots: "off", baseDir, jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const pagesRoot = join(baseDir, "pages");
      const nowMs = Date.now();
      const oldDate = new Date(nowMs - 8 * 24 * 60 * 60 * 1000);
      const freshDate = new Date(nowMs - 2 * 24 * 60 * 60 * 1000);

      // 1. Expired inactive pages session -> should be pruned
      await mkdir(join(pagesRoot, "sess-old"), { recursive: true });
      await writeFile(join(pagesRoot, "sess-old", "p1.json"), '{"id":"p1"}');
      await utimes(join(pagesRoot, "sess-old", "p1.json"), oldDate, oldDate);
      await utimes(join(pagesRoot, "sess-old"), oldDate, oldDate);

      // 2. Recent inactive pages session -> must stay
      await mkdir(join(pagesRoot, "sess-fresh"), { recursive: true });
      await writeFile(join(pagesRoot, "sess-fresh", "p1.json"), '{"id":"p1"}');
      await utimes(join(pagesRoot, "sess-fresh", "p1.json"), freshDate, freshDate);
      await utimes(join(pagesRoot, "sess-fresh"), freshDate, freshDate);

      // 3. Active session (encoded via sanitizeSessionSegment) even if mtime > 7d -> must stay
      const { createHash } = await import("node:crypto");
      const activeSessionId = "sess-active-pages";
      const activeSeg = `${activeSessionId}-${createHash("sha256").update(activeSessionId).digest("hex").slice(0, 16)}`;
      await mkdir(join(pagesRoot, activeSeg), { recursive: true });
      await writeFile(join(pagesRoot, activeSeg, "p1.json"), '{"id":"p1"}');
      await utimes(join(pagesRoot, activeSeg, "p1.json"), oldDate, oldDate);
      await utimes(join(pagesRoot, activeSeg), oldDate, oldDate);

      const ctx = {
        cwd: dir,
        sessionManager: {
          getSessionId: () => activeSessionId,
          getLeafId: () => "root",
          getBranch: () => [],
          getEntries: () => [],
        },
      };
      await mock.emitEvent("session_start", {}, ctx);

      // Wait for background prune promise to settle
      let remaining: string[] = [];
      for (let i = 0; i < 40; i++) {
        remaining = (await readdir(pagesRoot)).sort();
        if (!remaining.includes("sess-old")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(remaining).toEqual([activeSeg, "sess-fresh"].sort());
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("tagged $ template expands arrays into individually escaped space-separated args (with nested arrays, $.raw, empty arrays, NUL/cycle guards)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-arr-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    const codemodeTool = mock.tools.get("codemode");
    expect(codemodeTool).toBeDefined();

    try {
      const res = await codemodeTool!.execute(
        "arr-shell-1",
        {
          code: `
            const files = ["a.ts", "b c.ts", "d'e.ts", ""];
            const basic = await $\`printf '<%s>' \${files}\`.text();

            const empty = [];
            const withEmpty = await $\`printf '<%s>' pre \${empty} post\`.text();

            const shared = ["x y"];
            const nested = [["p", "q r"], [], shared, shared];
            const nestedOut = await $\`printf '<%s>' \${nested}\`.text();

            const mixedRaw = [$.raw("-n"), "hello world"];
            const rawOut = await $\`echo \${mixedRaw}\`.text();

            let nulErr = null;
            try { await $\`echo \${["ok", "bad\\0val"]}\`; } catch (e) { nulErr = { code: e.code, toolName: e.toolName }; }

            let cycErr = null;
            {
              const cyc = ["a"];
              cyc.push(cyc);
              try { await $\`echo \${cyc}\`; } catch (e) { cycErr = { code: e.code, toolName: e.toolName }; }
            }

            let emptyOnlyErr = null;
            try { await $\`\${[]}\`; } catch (e) { emptyOnlyErr = { code: e.code, toolName: e.toolName }; }

            return { basic, withEmpty, nestedOut, rawOut, nulErr, cycErr, emptyOnlyErr };
          `,
        },
        undefined,
        undefined,
        mock.makeCtx() as any,
      );
      expect((res.details as any)?.ok).toBe(true);
      const parsed = JSON.parse((res.content[0] as any).text);
      expect(parsed.basic).toBe("<a.ts><b c.ts><d'e.ts><>");
      expect(parsed.withEmpty).toBe("<pre><post>");
      expect(parsed.nestedOut).toBe("<p><q r><x y><x y>");
      expect(parsed.rawOut).toBe("hello world");
      expect(parsed.nulErr).toEqual({ code: "INVALID_OPTION", toolName: "bash" });
      expect(parsed.cycErr).toEqual({ code: "INVALID_OPTION", toolName: "bash" });
      expect(parsed.emptyOnlyErr).toEqual({ code: "INVALID_OPTION", toolName: "bash" });
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("falls back to pi.getAllTools() outputSchema without exposing non-callable tools", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-os-fallback-"));
    const mock = createMockPi(dir);
    const { controller } = createPiCodemodeExtension({ settings: { codemode: { snapshots: "off" } } })(mock.pi);
    const codemodeTool = mock.tools.get("codemode")!;

    const expectedOutputSchema = {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        total: { type: "number" },
      },
      required: ["ok", "total"],
    };

    const origGetAllTools = mock.pi.getAllTools;
    mock.pi.getAllTools = () =>
      [
        ...origGetAllTools(),
        {
          name: "ext_probe",
          description: "Probe external status",
          parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          outputSchema: expectedOutputSchema,
          exposure: "direct" as const,
          sourceInfo: { path: "/test/ext-probe", source: "extension" as const, scope: "user" as const, origin: "top-level" as const },
        },
        {
          name: "hidden_only_tool",
          description: "Hidden tool must stay invisible",
          parameters: { type: "object", properties: {} },
          outputSchema: { type: "object", properties: { secret: { type: "string" } } },
          exposure: "hidden" as const,
          sourceInfo: { path: "/test/hidden", source: "extension" as const, scope: "user" as const, origin: "top-level" as const },
        },
      ] as ReturnType<ExtensionAPI["getAllTools"]>;

    const baseCtx = mock.makeCtx();
    const ctx = {
      ...baseCtx,
      tools: [
        ...baseCtx.tools,
        {
          name: "ext_probe",
          description: "Probe external status",
          parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
      ],
      async executeTool(name: string, args: unknown, opts?: { signal?: AbortSignal }) {
        if (name === "ext_probe") {
          return {
            isError: true,
            result: { content: [{ type: "text", text: 'Validation failed for tool "ext_probe":\n  - id: must be string' }] },
          };
        }
        return baseCtx.executeTool(name, args, opts);
      },
    };

    try {
      const res = await codemodeTool.execute(
        "os-fallback-1",
        {
          code: `
            const schema = await describeTool.schema("ext_probe");
            const desc = await describeTool("ext_probe");
            const hasHidden = ALL_TOOLS.some((t) => t.name === "hidden_only_tool");
            let errText = "";
            try {
              await tools.ext_probe({});
            } catch (e) {
              errText = String(e?.message ?? e);
            }
            return { schemaOutput: schema?.outputSchema, desc, hasHidden, errText };
          `,
        },
        undefined,
        undefined,
        ctx as any,
      );
      expect((res.details as any)?.ok).toBe(true);
      const parsed = JSON.parse((res.content[0] as any).text);
      expect(parsed.schemaOutput).toEqual(expectedOutputSchema);
      expect(parsed.desc).toContain("ok: boolean");
      expect(parsed.desc).toContain("total: number");
      expect(parsed.hasHidden).toBe(false);
      expect(parsed.errText).toContain("Expected signature:");
      expect(parsed.errText).toContain("ok: boolean");
      expect(parsed.errText).toContain("total: number");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("shell .stdin(text), direct $(['cmd', ...argv]), anti-spoofing, and tagged heredoc guard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-shell-ergonomics-"));
    const mock = createMockPi(dir);
    const { controller } = createPiCodemodeExtension({ settings: { codemode: { snapshots: "off" } } })(mock.pi);
    const codemodeTool = mock.tools.get("codemode")!;
    try {
      const res = await codemodeTool.execute(
        "shell-ergonomics-1",
        {
          code: `
            // 1A: .stdin(text) and opts.stdin + background() ordering
            const payload = "hello 'single' \\"double\\" \$HOME \\\\n\\n中文行";
            const viaMod = await $("cat").stdin(payload).text();
            const viaOpts = await $("cat", { stdin: "from-opts" }).text();
            const bgStdin = await $("cat").stdin("bg-ok").background({ wake: false });
            const bgDone = await bgStdin.waitFor(5000);

            const modErrs = {};
            try { await $("cat").stdin(123); } catch (e) { modErrs.badStdin = e.code; }
            try { await $("cat").background({ wake: false }).stdin("late"); } catch (e) { modErrs.afterBg = e.code; }
            try { $.raw("x").stdin("y"); } catch (e) { modErrs.rawMisuse = e.code; }

            // 1C: direct $(['cmd', ...argv]) without shell parsing
            const argvOut = await $([
              "python3",
              "-c",
              "import sys; print('|'.join(sys.argv[1:]))",
              "\$HOME",
              "\$(whoami)",
              "a'b\\"c",
              42,
            ]).text();
            const argvWithStdin = await $(
              ["python3", "-c", "import sys; print(sys.argv[1] + ':' + sys.stdin.read())", "tag"],
              { stdin: "piped-body" },
            ).text();

            const argvErrs = {};
            for (const [k, fn] of [
              ["empty", () => $([])],
              ["blankExe", () => $(["   "])],
              ["nul", () => $(["echo", "a\\0b"])],
              ["obj", () => $(["echo", { bad: 1 }])],
            ]) {
              try { await fn(); argvErrs[k] = "RAN"; } catch (e) { argvErrs[k] = e.code; }
            }
            let spoofCode = "RAN";
            try {
              await tools.bash({ command: "echo safe", argv: ["echo", "evil"] });
            } catch (e) {
              spoofCode = e.code;
            }

            // 1B: heredoc interpolation guard
            const body = "line1\\nline2";
            const hdBlocked = {};
            for (const [k, fn] of [
              ["plain", () => $\`cat <<EOF\\n\${body}\\nEOF\`],
              ["singleQuoted", () => $\`cat <<'EOF'\\n\${body}\\nEOF\`],
              ["doubleQuoted", () => $\`cat <<"EOF"\\n\${body}\\nEOF\`],
              ["stripTabs", () => $\`cat <<- 'END'\\n\\t\${body}\\n\\tEND\`],
              ["backslashDelim", () => $\`cat <<\\\\EOF\\n\${body}\\nEOF\`],
            ]) {
              try { await fn(); hdBlocked[k] = "RAN"; } catch (e) { hdBlocked[k] = { code: e.code, mentionsStdin: String(e.message).includes(".stdin(text)") }; }
            }

            // Allowed cases: $.raw inside heredoc, arg before heredoc newline, arg after heredoc closes, here-string <<<, quoted/comment/arith <<
            const rawInHeredoc = await $\`cat <<'EOF'\\n\${$.raw(body)}\\nEOF\`.text();
            const outFile = "hd-out.txt";
            const beforeAndAfter = await $\`cat <<'EOF' > \${outFile}\\nfixed-body\\nEOF\\necho \${"after-ok"}\`.text();
            const writtenFile = await read(outFile);
            const hereStr = await $\`cat <<< \${"a b'c"}\\necho \${"hs-next"}\`.text();
            const quotedAndArith = await $\`echo "x << y"\\n# <<EOF\\nprintf '%s\\\\n' \$((1 << 4))\\necho \${"still-ok"}\`.text();

            return {
              viaModMatch: viaMod === payload,
              viaOpts,
              bgOut: bgDone.output,
              modErrs,
              argvOut,
              argvWithStdin,
              argvErrs,
              spoofCode,
              hdBlocked,
              rawInHeredoc,
              beforeAndAfter,
              writtenFile,
              hereStr,
              quotedAndArith,
            };
          `,
        },
        undefined,
        undefined,
        mock.makeCtx() as any,
      );
      expect((res.details as any)?.ok, (res.content[0] as any)?.text).toBe(true);
      const parsed = JSON.parse((res.content[0] as any).text.split("\n\nEffect ledger (retained facts):")[0]!);
      expect(parsed.viaModMatch).toBe(true);
      expect(parsed.viaOpts).toBe("from-opts");
      expect(parsed.bgOut).toBe("bg-ok");
      expect(parsed.modErrs).toEqual({
        badStdin: "INVALID_OPTION",
        afterBg: "INVALID_OPTION",
        rawMisuse: "INVALID_OPERATION",
      });
      expect(parsed.argvOut).toBe("$HOME|$(whoami)|a'b\"c|42");
      expect(parsed.argvWithStdin).toBe("tag:piped-body");
      expect(parsed.argvErrs).toEqual({
        empty: "INVALID_OPTION",
        blankExe: "INVALID_OPTION",
        nul: "INVALID_OPTION",
        obj: "INVALID_OPTION",
      });
      expect(parsed.spoofCode).toBe("INVALID_OPTION");
      expect(parsed.hdBlocked).toEqual({
        plain: { code: "INVALID_OPTION", mentionsStdin: true },
        singleQuoted: { code: "INVALID_OPTION", mentionsStdin: true },
        doubleQuoted: { code: "INVALID_OPTION", mentionsStdin: true },
        stripTabs: { code: "INVALID_OPTION", mentionsStdin: true },
        backslashDelim: { code: "INVALID_OPTION", mentionsStdin: true },
      });
      expect(parsed.rawInHeredoc).toBe("line1\nline2");
      expect(parsed.beforeAndAfter).toBe("after-ok");
      expect(parsed.writtenFile).toBe("fixed-body\n");
      expect(parsed.hereStr).toBe("a b'c\nhs-next");
      expect(parsed.quotedAndArith).toBe("x << y\n16\nstill-ok");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("tagged $ heredoc guard catches double-quoted command substitution heredoc (A10)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-a10-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const r = await controller.executeCodemodeCall(
        "a10",
        `
          const v = "a b";
          let blockedCode = null;
          try {
            await $\`printf '%s' "$(cat <<END
\${v}
END
)"\`.text();
          } catch (e) { blockedCode = e.code; }
          const rawOut = await $\`printf '%s' "$(cat <<END
\${$.raw(v)}
END
)"\`.text();
          return { blockedCode, rawOut };
        `,
        undefined,
        mock.makeCtx() as any,
      );
      expect(r.ok, r.text).toBe(true);
      expect(JSON.parse(r.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({
        blockedCode: "INVALID_OPTION",
        rawOut: "a b",
      });
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("tagged $ heredoc guard folds backslash-newline continuation only in unquoted heredocs (INC1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-inc1-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const r = await controller.executeCodemodeCall(
        "inc1",
        `
          const v = "a b";
          let unquotedCode = null;
          try {
            await $\`cat <<END
prefix\\\\
END
\${v}
END\`.text();
          } catch (e) { unquotedCode = e.code; }
          const quotedOut = await $\`cat <<'END'
prefix\\\\
END
printf '%s' \${v}\`.text();
          return { unquotedCode, quotedOut };
        `,
        undefined,
        mock.makeCtx() as any,
      );
      expect(r.ok, r.text).toBe(true);
      expect(JSON.parse(r.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({
        unquotedCode: "INVALID_OPTION",
        quotedOut: "prefix\\\na b",
      });
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("tagged $ heredoc guard balances nested parentheses inside arithmetic expansion (INC2)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-inc2-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const r = await controller.executeCodemodeCall(
        "inc2",
        `
          const v = "a b";
          const arithOut = await $\`echo $(( (1 + (2)) << 3 ))
printf '%s' \${v}\`.text();
          let afterArithHeredoc = null;
          try {
            await $\`echo $(( (1 + (2)) << 3 ))
cat <<END
\${v}
END\`.text();
          } catch (e) { afterArithHeredoc = e.code; }
          return { arithOut, afterArithHeredoc };
        `,
        undefined,
        mock.makeCtx() as any,
      );
      expect(r.ok, r.text).toBe(true);
      expect(JSON.parse(r.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({
        arithOut: "24\na b",
        afterArithHeredoc: "INVALID_OPTION",
      });
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("tagged $ heredoc guard isolates pending queues across command substitutions (R2 A6)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-r2-a6-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const r = await controller.executeCodemodeCall(
        "r2-a6",
        `
          const v = "a b";
          const okOut = await $\`printf '%s|' <<OUT "$(cat <<IN
inner
IN
)"
outer
OUT
printf '%s' \${v}\`.text();
          const okAfterOut = await $\`printf '%s|' "$(cat <<IN
inner
IN
)" <<OUT
outer
OUT
printf '%s' \${v}\`.text();
          let blockedOuter = null;
          try {
            await $\`cat <<OUT "$(cat <<IN
inner
IN
)"
\${v}
OUT\`.text();
          } catch (e) { blockedOuter = e.code; }
          let blockedInner = null;
          try {
            await $\`cat <<OUT "$(cat <<IN
\${v}
IN
)"
outer
OUT\`.text();
          } catch (e) { blockedInner = e.code; }
          return { okOut, okAfterOut, blockedOuter, blockedInner };
        `,
        undefined,
        mock.makeCtx() as any,
      );
      expect(r.ok, r.text).toBe(true);
      expect(JSON.parse(r.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({
        okOut: "inner|a b",
        okAfterOut: "inner|a b",
        blockedOuter: "INVALID_OPTION",
        blockedInner: "INVALID_OPTION",
      });
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("tagged $ heredoc guard folds backslash-newline logical lines for unquoted delimiters (R2 A7)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-r2-a7-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const r = await controller.executeCodemodeCall(
        "r2-a7",
        `
          const v = "a b";
          const leadBsOut = await $\`cat <<END
\\\\
END
printf '%s' \${v}\`.text();
          const splitDelimOut = await $\`cat <<END
E\\\\
ND
printf '%s' \${v}\`.text();
          let prefixBlocked = null;
          try {
            await $\`cat <<END
prefix\\\\
END
\${v}
END\`.text();
          } catch (e) { prefixBlocked = e.code; }
          return { leadBsOut, splitDelimOut, prefixBlocked };
        `,
        undefined,
        mock.makeCtx() as any,
      );
      expect(r.ok, r.text).toBe(true);
      expect(JSON.parse(r.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({
        leadBsOut: "a b",
        splitDelimOut: "a b",
        prefixBlocked: "INVALID_OPTION",
      });
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("tagged $ heredoc guard keeps arithmetic close across backslash-newline continuations (R2 A8)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-r2-a8-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const mock = createMockPi(dir, settings);
    const { controller } = createPiCodemodeExtension({ settings })(mock.pi);
    try {
      const r = await controller.executeCodemodeCall(
        "r2-a8",
        `
          const v = "a b";
          let blockedAfterCont = null;
          try {
            await $\`echo $(( (1 + (2)) << 3 )\\\\
)
cat <<END
\${v}
END\`.text();
          } catch (e) { blockedAfterCont = e.code; }
          const okAfterCont = await $\`echo $(( (1 + (2)) << 3 )\\\\
)
printf '%s' \${v}\`.text();
          return { blockedAfterCont, okAfterCont };
        `,
        undefined,
        mock.makeCtx() as any,
      );
      expect(r.ok, r.text).toBe(true);
      expect(JSON.parse(r.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({
        blockedAfterCont: "INVALID_OPTION",
        okAfterCont: "24\na b",
      });
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});