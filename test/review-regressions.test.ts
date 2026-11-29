import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition, ToolLoadout } from "@earendil-works/pi-coding-agent";
import {
  EffectLedger,
  FileMutationQueue,
  JobManager,
  VmClient,
  applyEdits,
  buildCodemodeLoadout,
  checkSurviveSupport,
  computeContentHash,
  createPiCodemodeExtension,
  modify,
  redactLedgerDetail,
  resolveMcpServerTools,
  stripPostludeRawBlocks,
  validateKeepHelper,
  writeIfLocal,
} from "../src/index.ts";

describe("Independent review regressions — Block A (source, runtime, continuity)", () => {
  test("A1: raw-blocks handles Unicode identifiers before division+template and regex after control-flow )", async () => {
    const cjkSource = [
      'const 总数 = 10, 成功 = 5; const 比例 = 成功 / 总数; const p = `${成功}/${总数}`;',
      "[比例, p, raw.BODY]",
      "=== raw:BODY ===",
      "hello",
      "=== end:BODY ===",
    ].join("\n");
    const cjkStripped = stripPostludeRawBlocks(cjkSource);
    expect(cjkStripped.hasRawBlocks).toBe(true);
    expect(cjkStripped.rawBlocks.BODY).toBe("hello");

    const ctrlRegexSource = [
      'if (true) /[`]/.test("x");',
      '[raw.BODY, raw("BODY")]',
      "=== raw:BODY ===",
      "DATA",
      "=== end:BODY ===",
    ].join("\n");
    const ctrlStripped = stripPostludeRawBlocks(ctrlRegexSource);
    expect(ctrlStripped.hasRawBlocks).toBe(true);
    expect(ctrlStripped.rawBlocks.BODY).toBe("DATA");

    const vm = new VmClient();
    try {
      const r1 = await vm.runCell({ source: cjkSource });
      expect(r1.ok).toBe(true);
      expect(r1.value).toEqual([0.5, "5/10", "hello"]);

      const r2 = await vm.runCell({ source: ctrlRegexSource });
      expect(r2.ok).toBe(true);
      expect(r2.value).toEqual(["DATA", "DATA"]);
    } finally {
      await vm.dispose();
    }
  });

  test("A2 & INC2: shadowing globalThis does not lose bindings; early return reports only initialized publishedBindings", async () => {
    const vm = new VmClient();
    try {
      const r1 = await vm.runCell({
        source: "function globalThis(){ return 9; }\nconst remembered = globalThis();\nremembered",
      });
      expect(r1.ok).toBe(true);
      expect(r1.value).toBe(9);
      expect(r1.publishedBindings).toContain("remembered");

      const r2 = await vm.runCell({ source: "remembered" });
      expect(r2.ok).toBe(true);
      expect(r2.value).toBe(9);

      // Early return before `const row` initializes: `publishedBindings` must include `hit` and NOT `row`.
      vm.setBridge(async () => null);
      const r3 = await vm.runCell({
        source: 'const hit = await tools.lookup({});\nif (!hit) return "no row";\nconst row = hit;\nrow',
      });
      expect(r3.ok).toBe(true);
      expect(r3.value).toBe("no row");
      expect(r3.publishedBindings).toContain("hit");
      expect(r3.publishedBindings).not.toContain("row");
      expect(r3.discardedBindings).toContain("row");
    } finally {
      await vm.dispose();
    }
  });

  test("A8: keep() rejects helper referencing a locally shadowed builtin (e.g. const Math = { PI: 7 })", () => {
    const res = validateKeepHelper("localPi", "() => Math.PI", new Set(), new Set(["Math"]));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("Math");
  });
});

describe("Independent review regressions — Block B (files, jobs)", () => {
  test("B1: queued symlink retargeted to another file with identical content is rejected", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-b1-"));
    try {
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      const leaf = join(dir, "leaf.txt");
      const next = join(dir, "next.txt");
      await writeFile(a, "old", "utf8");
      await writeFile(b, "old", "utf8");
      await symlink(a, leaf);

      const q = new FileMutationQueue();
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const first = q.run(a, async () => {
        entered.resolve();
        await gate.promise;
      });
      await entered.promise;

      const oldHash = computeContentHash(Buffer.from("old"));
      const second = writeIfLocal({
        filePath: leaf,
        bytes: Buffer.from("new"),
        expectedHash: oldHash,
        queue: q,
      });
      // Give second enough time to compute submittedRealPath and enqueue behind first
      await Bun.sleep(15);
      await symlink(b, next);
      await rename(next, leaf);
      gate.resolve();

      await first;
      await expect(second).rejects.toThrow(/different target/);
      expect(await readFile(a, "utf8")).toBe("old");
      expect(await readFile(b, "utf8")).toBe("old");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("B3: applyEdits rejects non-string tuple elements instead of corrupting output", () => {
    expect(() => applyEdits("a23b", [[23 as unknown as string, "X"]])).toThrow(TypeError);
  });

  test("B4: modify preserves line count when emptying an LF line immediately following a CR line", () => {
    const out = modify(Buffer.from("a\rb\nc", "utf8"), (s) => s.replace("b", ""));
    const normalized = out.toString("utf8").replace(/\r\n|\r/g, "\n");
    expect(normalized).toBe("a\n\nc");
  });

  test("B9 & B12: JobHandle.detached strictly reflects committed survive handoff, and Linux 0::/ fails closed", async () => {
    expect(checkSurviveSupport({ platform: "linux", cgroupContent: "0::/" }).supported).toBe(false);
    expect(checkSurviveSupport({ platform: "linux", cgroupContent: "0::/docker/abc" }).supported).toBe(true);
    expect(
      checkSurviveSupport({ platform: "linux", cgroupContent: "0::/", allowUnsafeLinuxSurvive: true }).supported,
    ).toBe(true);

    const dir = await mkdtemp(join(tmpdir(), "pi-cm-b9-"));
    const jm = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rc") });
    try {
      const attached = await jm.launch({
        branchId: "A",
        command: "sleep 1",
        cwd: dir,
        survive: false,
        waitForMs: 40,
        killAfterMs: 2000,
      });
      expect(attached.detached).toBe(false);
      await attached.kill();

      const survived = await jm.launch({
        branchId: "A",
        command: "sleep 1",
        cwd: dir,
        survive: true,
        waitForMs: 0,
        killAfterMs: 2000,
      });
      expect(survived.detached).toBe(true);
      const handoffExists = await stat(join(dir, "rc", survived.jobId, "handoff.json")).then(
        () => true,
        () => false,
      );
      expect(handoffExists).toBe(true);
      await survived.kill();
    } finally {
      await jm.disposeAllAttached();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Independent review regressions — Block C (catalog, execution, pi-adapters)", () => {
  test("C2 & C4: loadout excludes deferred, includes direct MCP tools, and mcp-resolver checks full namespace collisions", () => {
    const loadout = {
      declared: [
        { name: "codemode" },
        { name: "mcp__docs__get_page", description: "Direct MCP page fetch." },
      ],
      registered: [
        { name: "codemode" },
        { name: "deferred_tool", description: "Deferred." },
        { name: "mcp__docs__get_page", description: "Direct MCP page fetch." },
        { name: "mcp__guide__search", description: "Codemode MCP guide." },
      ],
      callable: [
        { name: "deferred_tool", description: "Deferred." },
        { name: "mcp__docs__get_page", description: "Direct MCP page fetch." },
        { name: "mcp__guide__search", description: "Codemode MCP guide." },
      ],
      getExposure: (n: string) =>
        n === "deferred_tool" ? "deferred" : n === "mcp__guide__search" ? "codemode" : "direct",
      getNamespace: (n: string) =>
        n.startsWith("mcp__docs__") ? "mcp__docs" : n.startsWith("mcp__guide__") ? "mcp__guide" : undefined,
      getPromptGuidelines: () => [],
    };
    const built = buildCodemodeLoadout(loadout, { hasMcpServersSection: true, t3IndexPrefixes: [] });
    const indexedNames = built.indexedExternalTools.map((t) => t.name);
    expect(indexedNames).not.toContain("deferred_tool");
    expect(indexedNames).toContain("mcp__docs__get_page");
    expect(indexedNames).not.toContain("mcp__guide__search");

    // Namespace alias on one member must still see method collisions across ALL members of the namespace.
    const resolved = resolveMcpServerTools(
      "manual",
      [{ name: "mcp__docs__get_page" }, { name: "mcp__docs__get-page" }],
      (n) =>
        n === "mcp__docs__get-page"
          ? { name: "mcp__docs", aliases: ["manual"] }
          : { name: "mcp__docs" },
    )!;
    expect(() => resolved.resolveMethod("get-page")).toThrow(/Ambiguous MCP method/);
    expect(resolved.$call("get-page")?.name).toBe("mcp__docs__get-page");
  });

  test("C6 & C7: EffectLedger never emits safe_retry for abandoned and redacts quoted JSON + Basic credentials", () => {
    const ledger = new EffectLedger();
    const id = ledger.start({ toolName: "ro", op: "tool" });
    const finished = ledger.finish(id, { status: "abandoned", retryAdvice: "safe_retry" });
    expect(finished?.retryAdvice).toBe("verify_before_retry");

    const redacted = redactLedgerDetail(
      'resp {"api_key": "SENT_JSON_KEY_111", "password":"SENT_JSON_PW_222"} Authorization: Basic SENT_BASIC_333',
    );
    expect(redacted).not.toContain("SENT_JSON_KEY_111");
    expect(redacted).not.toContain("SENT_JSON_PW_222");
    expect(redacted).not.toContain("SENT_BASIC_333");
  });

  test("C1, C5, C8, C12, B5, B-INC1, A7, A-INC1, C-INC1: full extension lifecycle regressions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-ext-reg-"));
    const tools = new Map<string, ToolDefinition>();
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const sentMessages: Array<{ msg: any; opts: any }> = [];
    const notices: string[] = [];
    const eventsBus = new EventEmitter();
    let leafId = "leaf-1";
    let branchEntries: any[] = [
      { id: "leaf-1", message: { role: "system", toolsAdded: [{ name: "gone_left" }] } },
    ];

    const pi = {
      registerTool(def: ToolDefinition) { tools.set(def.name, def); },
      registerCommand() {},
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
        const id = `entry-${branchEntries.length + 1}`;
        branchEntries.push({ id, type: "custom", customType, data });
        leafId = id;
      },
      sendMessage(msg: any, opts?: any) { sentMessages.push({ msg, opts }); },
      getSettings: () => ({ codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } }),
      getAllTools: () =>
        [...tools.values()].map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          exposure: "direct" as const,
          sourceInfo: { path: "/test/pi-codemode", source: "extension" as const },
        })),
    } as unknown as ExtensionAPI;

    const emit = async (name: string, event: any, ctx: any) => {
      for (const h of handlers.get(name) ?? []) await h(event, ctx);
    };

    const { controller } = createPiCodemodeExtension({ settings: { codemode: { baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } }, extensionPathHint: "/test/pi-codemode" })(pi);

    // Register extra test tools: fast-throwing tool, hyphenated tool, advisor tool
    let advisorCalls = 0;
    tools.set("fast_boom", {
      name: "fast_boom",
      label: "FastBoom",
      description: "Throws immediately after body entry",
      parameters: {} as any,
      async execute() { throw new Error("body exploded"); },
    });
    tools.set("late-probe", {
      name: "late-probe",
      label: "LateProbe",
      description: "Hyphenated plugin tool",
      parameters: {} as any,
      async execute() { return { content: [{ type: "text", text: "late-ok" }], details: {} }; },
    });
    tools.set("advisor", {
      name: "advisor",
      label: "Advisor",
      description: "Advisor",
      parameters: {} as any,
      async execute() {
        advisorCalls++;
        return { content: [{ type: "text", text: "advisor-reply" }], details: {} };
      },
    });

    const makeCtx = (parentToolCallId?: string, policyDenyTools = new Set<string>()) => ({
      cwd: dir,
      sessionManager: {
        getSessionId: () => "sess-reg",
        getLeafId: () => leafId,
        getBranch: () => branchEntries,
      },
      ui: {
        confirm: async () => true,
        notify: (msg: string) => notices.push(msg),
      },
      tools: [...tools.values()],
      async executeTool(name: string, args: unknown, opts?: { signal?: AbortSignal }) {
        const callId = `sub-${Math.random().toString(36).slice(2, 8)}`;
        if (policyDenyTools.has(name)) {
          return { isError: true, result: { content: [{ type: "text", text: "policy denied" }] } };
        }
        const def = tools.get(name);
        if (!def) {
          return { isError: true, result: { content: [{ type: "text", text: `Tool ${name} not found` }] } };
        }
        await emit("tool_execution_start", { toolName: name, toolCallId: callId, parentToolCallId }, makeCtx(callId));
        try {
          const res = await def.execute(callId, args as any, opts?.signal, undefined, makeCtx(callId) as any);
          return { isError: false, durationMs: 0, result: res };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { isError: true, durationMs: 0, result: { content: [{ type: "text", text: msg }] } };
        }
      },
    });

    try {
      const codemodeTool = tools.get("codemode")!;
      const writeTool = tools.get("write")!;

      // C1: prepareLoadout reads live sessionManager.getBranch() without waiting for session_tree
      controller.syncSessionMeta(makeCtx() as any);
      branchEntries = [{ id: "leaf-right", message: { role: "system", toolsAdded: [{ name: "gone_right" }] } }];
      leafId = "leaf-right";
      const loadoutOut = codemodeTool.prepareLoadout!({
        declared: [{ name: "codemode" } as any],
        callable: [...tools.values()] as any,
        registered: [...tools.values()] as any,
        getExposure: () => "direct",
        getNamespace: () => undefined,
        getPromptGuidelines: () => [],
      } as ToolLoadout)!;
      expect(loadoutOut.hiddenDeclarations).toContain("gone_right");
      expect(loadoutOut.hiddenDeclarations).not.toContain("gone_left");

      // B-INC1: writing over a >50 MiB file fails BEFORE mutating disk
      const bigFile = join(dir, "big.bin");
      await writeFile(bigFile, "");
      await truncate(bigFile, 50 * 1024 * 1024 + 1);
      await expect(
        writeTool.execute("tc-big", { path: "big.bin", content: "small" } as any, undefined, undefined, makeCtx() as any),
      ).rejects.toThrow(/50 MiB quota/);
      expect((await stat(bigFile)).size).toBe(50 * 1024 * 1024 + 1);

      // B5: undoToken CANNOT be bypassed by caller-supplied expectedHash
      const f = join(dir, "chain.txt");
      await writeFile(f, "v1", "utf8");
      await writeTool.execute("tc-w1", { path: "chain.txt", content: "v2" } as any, undefined, undefined, makeCtx() as any);
      const token = await controller.getUndoStore().prepareUndo({
        sessionId: "sess-reg",
        branchId: leafId,
        filePath: f,
        steps: 1,
        currentHash: computeContentHash(Buffer.from("v2")),
      });
      await writeFile(f, "EXTERNAL", "utf8");
      await expect(
        writeTool.execute(
          "tc-bypass",
          { path: "chain.txt", undoToken: token, expectedHash: computeContentHash(Buffer.from("EXTERNAL")) } as any,
          undefined,
          undefined,
          makeCtx() as any,
        ),
      ).rejects.toThrow(/HASH_MISMATCH/);
      expect(await readFile(f, "utf8")).toBe("EXTERNAL");

      // C-INC1: cross-turn undo on same branch (leafId advances between write turn and undo turn)
      const uFile = join(dir, "cross-turn.txt");
      await writeFile(uFile, "orig", "utf8");
      branchEntries.push({ id: "turn-1", message: { role: "assistant", content: [] } });
      leafId = "turn-1";
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-w" }, makeCtx());
      await codemodeTool.execute("cm-w", { code: `await write("cross-turn.txt", "changed");` }, undefined, undefined, makeCtx("cm-w") as any);
      expect(await readFile(uFile, "utf8")).toBe("changed");
      branchEntries.push({ id: "turn-2", message: { role: "assistant", content: [] } });
      leafId = "turn-2";
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-u" }, makeCtx());
      const undoRes = await codemodeTool.execute("cm-u", { code: `await undo("cross-turn.txt", 1);` }, undefined, undefined, makeCtx("cm-u") as any);
      expect((undoRes.details as any).ok).toBe(true);
      expect(await readFile(uFile, "utf8")).toBe("orig");

      // C5: durationMs=0 body throw is classified as `failed`, while policy deny (no tool_execution_start) is `blocked`
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-c5" }, makeCtx());
      const c5Body = await controller.executeCodemodeCall(
        "cm-c5",
        `try { await tools.fast_boom({}); } catch {} await tools.late_probe({});`,
        undefined,
        makeCtx("cm-c5") as any,
      );
      expect(c5Body.ok).toBe(true);
      expect(c5Body.ledger.find((e) => e.toolName === "fast_boom")?.status).toBe("failed");
      expect(c5Body.ledger.find((e) => e.toolName === "late-probe")?.status).toBe("ok");

      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-c5b" }, makeCtx());
      const c5Denied = await controller.executeCodemodeCall(
        "cm-c5b",
        `try { await tools.fast_boom({}); } catch {}`,
        undefined,
        makeCtx("cm-c5b", new Set(["fast_boom"])) as any,
      );
      expect(c5Denied.ledger.find((e) => e.toolName === "fast_boom")?.status).toBe("blocked");

      // C8: generic tools.advisor({}) latches sibling codemode in the same assistant entry
      branchEntries.push({
        id: "asst-batch-1",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "cm-adv-1", name: "codemode" },
            { type: "toolCall", id: "cm-adv-2", name: "codemode" },
          ],
        },
      });
      leafId = "asst-batch-1";
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-adv-1" }, makeCtx());
      await codemodeTool.execute("cm-adv-1", { code: `await tools.advisor({});` }, undefined, undefined, makeCtx("cm-adv-1") as any);
      expect(advisorCalls).toBe(1);
      const sibRes = await codemodeTool.execute(
        "cm-adv-2",
        { code: `await write("should-not-exist.txt", "bad");` },
        undefined,
        undefined,
        makeCtx("cm-adv-2") as any,
      );
      expect((sibRes.details as any).skippedByLatch).toBe(true);
      expect(await stat(join(dir, "should-not-exist.txt")).then(() => true, () => false)).toBe(false);

      // C12: background job wakeup automatically queues on completion and delivers once after pi-note-context:idle
      eventsBus.emit("pi-note-context:busy");
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-job" }, makeCtx());
      const jobCell = await controller.executeCodemodeCall(
        "cm-job",
        `const j = await $\`sleep 0.15; echo done-wake\`.waitFor(30); j`,
        undefined,
        makeCtx("cm-job") as any,
      );
      expect(jobCell.ok).toBe(true);
      // Wait briefly for background watcher to observe exit.json and enqueue wakeup while busy
      await Bun.sleep(350);
      expect(sentMessages.length).toBe(0);
      eventsBus.emit("pi-note-context:idle");
      expect(sentMessages.length).toBe(1);
      expect(sentMessages[0]!.msg.content).toContain("finished");
      // Duplicate idle/settled must NOT re-deliver
      eventsBus.emit("pi-note-context:idle");
      expect(sentMessages.length).toBe(1);

      // Observed completion via handle.waitFor() suppresses duplicate background wakeup
      eventsBus.emit("pi-note-context:busy");
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-job-obs" }, makeCtx());
      const obsCell = await controller.executeCodemodeCall(
        "cm-job-obs",
        `const j2 = await $\`sleep 0.12; echo done-obs\`.waitFor(30); const waited = await j2.waitFor(800); waited`,
        undefined,
        makeCtx("cm-job-obs") as any,
      );
      expect(obsCell.ok).toBe(true);
      await Bun.sleep(250);
      eventsBus.emit("pi-note-context:idle");
      expect(sentMessages.length).toBe(1);

      // Idle-mode race (S#84 repro): pi-note-context is IDLE (NOT busy); job finishes while
      // waitFor(800) is observing inside the cell -> must still emit ZERO duplicate wakeups!
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-job-idle-obs" }, makeCtx());
      const idleObsCell = await controller.executeCodemodeCall(
        "cm-job-idle-obs",
        `const j3 = await $\`sleep 0.15; echo done-idle-obs\`.waitFor(0); const p = await j3.waitFor(40); const done = await j3.waitFor(1000); ({ p: p.outcome, d: done.outcome })`,
        undefined,
        makeCtx("cm-job-idle-obs") as any,
      );
      expect(idleObsCell.ok).toBe(true);
      await Bun.sleep(250);
      expect(sentMessages.length).toBe(1);

      // A-INC1: keep() updates activeContextHash.context.branchHelpersHash
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-keep" }, makeCtx());
      const beforeCtx = (controller as any).activeContextHash.context?.branchHelpersHash;
      await controller.executeCodemodeCall(
        "cm-keep",
        `await keep("plusOne", n => n + 1);`,
        undefined,
        makeCtx("cm-keep") as any,
      );
      const afterCtx = (controller as any).activeContextHash.context?.branchHelpersHash;
      expect(afterCtx).toBeDefined();
      expect(afterCtx).not.toBe(beforeCtx);

      // A7: handleTurnEnd notifies user when Track B commit returns a gap (e.g. key_store_unavailable)
      const origCommit = controller.coordinator.commitCheckpoint.bind(controller.coordinator);
      controller.coordinator.commitCheckpoint = async () => ({
        kind: "gap",
        reason: "key_store_unavailable",
        banner: "Keychain locked during commit",
        cellCallId: "cm-gap",
        vars: [],
      });
      (controller as any).pendingStagedByCallId.set("cm-gap", { kind: "staged" });
      branchEntries.push({
        id: "tr-gap-1",
        message: { role: "toolResult", toolCallId: "cm-gap" },
      });
      const noticesBefore = notices.length;
      await controller.handleTurnEnd(["tr-gap-1"], makeCtx() as any);
      controller.coordinator.commitCheckpoint = origCommit;
      expect(notices.length).toBeGreaterThan(noticesBefore);
      expect(notices.at(-1)).toContain("key_store_unavailable");

      // C5 (bash detached + killed): detached job records `detached`, timed-out job records `killed`
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-bash-st" }, makeCtx());
      const bashStatusCell = await controller.executeCodemodeCall(
        "cm-bash-st",
        `const h = await $\`sleep 0.5\`.waitFor(0);
         let timedOut = false;
         try { await $\`sleep 2\`.timeout(80); } catch { timedOut = true; }
         await h.kill();
         ({ jobId: h.jobId, timedOut })`,
        undefined,
        makeCtx("cm-bash-st") as any,
      );
      expect(bashStatusCell.ok).toBe(true);
      expect(bashStatusCell.ledger.some((e) => e.toolName === "bash" && e.status === "detached")).toBe(true);
      expect(bashStatusCell.ledger.some((e) => e.toolName === "bash" && e.status === "killed")).toBe(true);

      // A8 end-to-end through CellRunner: local const Math shadows builtin Math -> keep() rejects!
      await emit("tool_execution_start", { toolName: "codemode", toolCallId: "cm-shadow" }, makeCtx());
      const shadowRes = await controller.executeCodemodeCall(
        "cm-shadow",
        `{ const Math = { PI: 7 }; await keep("localPi", () => Math.PI); }`,
        undefined,
        makeCtx("cm-shadow") as any,
      );
      expect(shadowRes.ok).toBe(false);
      expect(shadowRes.text).toContain("shadowed identifier Math");

      // R2-1 (B1/A1): member calls .for/.if/.with(1) / template must treat / as division, NOT regex!
      const memberDivCell = await controller.executeCodemodeCall(
        "cm-r2-b1",
        [
          'const obj = { for: () => 6, if: () => 4 };',
          'const v1 = obj.for(1) / `2/3`.length;',
          'const v2 = obj.if(1) / 2 + `/` ;',
          '[v1, v2, raw.A]',
          "=== raw:A ===",
          "hello",
          "=== end:A ===",
        ].join("\n"),
        undefined,
        makeCtx("cm-r2-b1") as any,
      );
      expect(memberDivCell.ok).toBe(true);
      expect(memberDivCell.text).toContain("hello");

      // R2-2 (B3): tampering Array.prototype.toJSON must NOT break publishedBindings reporting
      const toJsonCell = await controller.executeCodemodeCall(
        "cm-r2-b3",
        `Array.prototype.toJSON = function() { return this.join(";"); }; const keptVal = 7; keptVal`,
        undefined,
        makeCtx("cm-r2-b3") as any,
      );
      expect(toJsonCell.ok).toBe(true);
      expect(toJsonCell.cellExec?.publishedBindings).toContain("keptVal");
      expect(toJsonCell.cellExec?.discardedBindings).not.toContain("keptVal");

      // R2-3 (A3/B4): sibling function declaring Array does NOT reject top-level keep("isArr", ...),
      // while nested block shadowing existing helper plusOne IS rejected!
      const siblingKeepRes = await controller.executeCodemodeCall(
        "cm-r2-a3",
        `function unrelated() { const Array = 1; return Array; } await keep("isArr", () => Array.isArray([]));`,
        undefined,
        makeCtx("cm-r2-a3") as any,
      );
      expect(siblingKeepRes.ok).toBe(true);

      const nestedHelperShadowRes = await controller.executeCodemodeCall(
        "cm-r2-b4",
        `{ const plusOne = () => 99; await keep("usesPlusOne", () => plusOne(1)); }`,
        undefined,
        makeCtx("cm-r2-b4") as any,
      );
      expect(nestedHelperShadowRes.ok).toBe(false);
      expect(nestedHelperShadowRes.text).toContain("shadowed identifier plusOne");

      // R2-4 (B9): navigating back to shared assistant node (without old toolResult) isolates sibling branch undo
      const b9File = join(dir, "branch-iso.txt");
      await writeFile(b9File, "before", "utf8");
      const sharedAsstId = "asst-shared-b9";
      branchEntries.push({
        id: sharedAsstId,
        message: { role: "assistant", content: [{ type: "toolCall", id: "cm-b9-left", name: "codemode" }] },
      });
      leafId = sharedAsstId;
      await controller.executeCodemodeCall(
        "cm-b9-left",
        `await write("branch-iso.txt", "left");`,
        undefined,
        makeCtx("cm-b9-left") as any,
      );
      expect(await readFile(b9File, "utf8")).toBe("left");
      // Fork right off sharedAsstId WITHOUT cm-b9-left's toolResult: undo.list & undo MUST exclude it!
      branchEntries.push({ id: "user-right-fork", message: { role: "user", content: "new branch" } });
      leafId = "user-right-fork";
      const rightUndoRes = await controller.executeCodemodeCall(
        "cm-b9-right",
        `const lst = await undo.list("branch-iso.txt"); lst.length`,
        undefined,
        makeCtx("cm-b9-right") as any,
      );
      expect(rightUndoRes.ok).toBe(true);
      expect(rightUndoRes.cellExec?.value).toBe(0);

      // R2-6 (INC2): ordinary non-zero bash printing "status=killed" must stay `failed`, NOT `killed`
      const exit7Cell = await controller.executeCodemodeCall(
        "cm-r2-exit7",
        `try { await tools.bash({ command: "echo status=killed; exit 7", mode: "job" }); } catch {}`,
        undefined,
        makeCtx("cm-r2-exit7") as any,
      );
      expect(exit7Cell.ledger.find((e) => e.toolName === "bash")?.status).toBe("failed");

      // R2-7 (B12): multi-word quoted password is fully redacted without leaking trailing words
      const multiWord = redactLedgerDetail('{"token":"TOK_12345","password":"blue green"}');
      expect(multiWord).not.toContain("blue");
      expect(multiWord).not.toContain("green");
      expect(multiWord).not.toContain("TOK_12345");
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
