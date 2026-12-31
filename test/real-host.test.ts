import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { createPiCodemodeExtension } from "../src/index.ts";
import type { SessionController } from "../src/pi-adapters/session-controller.ts";

type ScriptedReply =
  | { text: string }
  | { tool: string; id?: string; args?: Record<string, unknown> };

async function startLoopbackLlm(queue: ScriptedReply[]): Promise<{
  endpoint: string;
  requests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const requests: Array<Record<string, unknown>> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push(body);
      const next = queue.shift();
      if (!next) {
        res.statusCode = 500;
        res.end("unexpected request");
        return;
      }
      const delta =
        "text" in next
          ? { role: "assistant", content: next.text }
          : {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: next.id ?? "call_1",
                  type: "function",
                  function: { name: next.tool, arguments: JSON.stringify(next.args ?? {}) },
                },
              ],
            };
      const finish = "text" in next ? "stop" : "tool_calls";
      const pkt = (d: Record<string, unknown>, fr: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-real-host",
          model: body.model,
          object: "chat.completion.chunk",
          created: 1,
          choices: [{ index: 0, delta: d, finish_reason: fr }],
        })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(pkt(delta, null));
      res.write(pkt({}, finish));
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind loopback server");
  return {
    endpoint: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface RealHostOptions {
  queue: ScriptedReply[];
  root?: string;
  sessionManager?: SessionManager;
  extraFactories?: ExtensionFactory[];
  toolAdapters?: Array<Record<string, unknown>>;
  snapshots?: "off";
  mistral?: boolean;
}

async function createRealCodemodeHost(opts: RealHostOptions) {
  const ownsRoot = !opts.root;
  const root = opts.root ?? mkdtempSync(join(tmpdir(), "pi-codemode-real-host-"));
  const cwd = join(root, "work");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  const codemodeBaseDir = join(agentDir, "codemode");
  const telemetryDir = join(codemodeBaseDir, "telemetry");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(codemodeBaseDir, { recursive: true });

  const llm = await startLoopbackLlm(opts.queue);
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        lab: {
          baseUrl: opts.mistral ? new URL(llm.endpoint).origin : llm.endpoint,
          api: opts.mistral ? "mistral-conversations" : "openai-completions",
          apiKey: "loopback",
          models: [{ id: "A", contextWindow: 100_000, maxTokens: 2048 }],
        },
      },
    }),
  );

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  modelRuntime.setRuntimeApiKey("lab", "loopback");

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 200 },
    retry: { enabled: false },
    cacheWarming: "off",
    enableAnalytics: false,
    enableInstallTelemetry: false,
  });
  const sm = opts.sessionManager ?? SessionManager.create(cwd, sessionsDir);
  const extensionErrors: Array<{ event: string; error: string }> = [];
  const uiAlerts: Array<{ message: string; level: string }> = [];
  let capturedController: SessionController | undefined;

  const baseFactory = createPiCodemodeExtension({
    env: {
      ...process.env, PI_CODING_AGENT_DIR: agentDir,
      ...(opts.snapshots === "off" ? { PI_CODEMODE_SNAPSHOTS: "off", PI_CODEMODE_UNDO_STORAGE: "memory" } : {}),
    },
    settings: {
      codemode: {
        snapshots: opts.snapshots ?? "on",
        baseDir: codemodeBaseDir,
        telemetry: { enabled: true, dir: telemetryDir },
        ...(opts.toolAdapters ? { toolAdapters: opts.toolAdapters } : {}),
      },
    },
  });
  const cmFactory: ExtensionFactory = (pi) => {
    const out = baseFactory(pi);
    capturedController = out.controller;
  };

  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [...(opts.extraFactories ?? []), cmFactory],
  });
  await loader.reload();

  const modelA = modelRuntime.getModel("lab", "A");
  if (!modelA) throw new Error(`missing lab/A: ${modelRuntime.getError() ?? "unknown"}`);

  const { session, extensionsResult } = await createAgentSession({
    modelRuntime,
    sessionManager: sm,
    settingsManager,
    resourceLoader: loader,
    cwd,
    agentDir,
    model: modelA,
    thinkingLevel: "off",
  });
  expect(extensionsResult.errors).toEqual([]);

  await session.bindExtensions({
    onError: (e) => extensionErrors.push({ event: e.event, error: e.error }),
    uiContext: {
      notify(message: string, type?: "info" | "warning" | "error") {
        if (type === "warning" || type === "error") {
          uiAlerts.push({ message, level: type });
        }
      },
    } as never,
  });

  const readTelemetry = async (): Promise<Array<Record<string, unknown>>> => {
    await capturedController?.telemetry.flush();
    try {
      const files = readdirSync(telemetryDir).filter((f) => f.endsWith(".jsonl")).sort();
      return files.flatMap((f) =>
        readFileSync(join(telemetryDir, f), "utf8")
          .split("\n")
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l) as Record<string, unknown>),
      );
    } catch {
      return [];
    }
  };

  const assertCleanHost = async () => {
    expect(extensionErrors).toEqual([]);
    expect(uiAlerts).toEqual([]);
    const gaps = (await readTelemetry()).filter(
      (r) => r.event === "runtime_lifecycle" && r.kind === "checkpoint_gap",
    );
    expect(gaps).toEqual([]);
  };

  return {
    root,
    cwd,
    telemetryDir,
    sm,
    session,
    llm,
    readTelemetry,
    assertCleanHost,
    async dispose() {
      try {
        await capturedController?.shutdown();
      } catch {}
      session.dispose();
      await llm.close();
      if (ownsRoot) {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

const barrierFactory: ExtensionFactory = (pi) => {
  let pendingGraft: { preserveVm: boolean } | null = null;
  pi.registerTool({
    name: "synthetic_graft",
    label: "Synthetic Graft",
    description: "Cross to root with summary.",
    parameters: Type.Object({ preserveVm: Type.Optional(Type.Boolean()) }),
    async execute(_id, params) {
      const preserveVm = params.preserveVm === true;
      pendingGraft = { preserveVm };
      return {
        content: [{ type: "text", text: JSON.stringify({ scheduled: true, preserveVm }) }],
        details: { preserveVm },
      };
    },
  });
  pi.on("turn_end", (_event, ctx) => {
    if (!pendingGraft) return;
    const { preserveVm } = pendingGraft;
    pendingGraft = null;
    const sm = ctx.sessionManager as unknown as {
      branchWithSummary: (targetId: string | null, summary: string, details?: unknown, fromHook?: boolean) => string;
    };
    sm.branchWithSummary(null, "crossed summary", { preserveVm }, true);
  });
};

describe("real Pi host integration (pi-codemode)", () => {
  test.each([false, true])("a reused call ID cannot consume sibling undo (shared assistant: %s)", async (shared) => {
    const queue: ScriptedReply[] = [];
    const host = await createRealCodemodeHost({ queue, snapshots: "off", mistral: true });
    const path = join(host.cwd, "note.txt");
    const list = 'return (await undo.list("note.txt")).length;';
    const cell = async (id: string, code: string) => {
      queue.push({ tool: "codemode", id, args: { code } }, { text: "done" });
      await host.session.prompt("Check branch history");
      const entry = [...host.sm.getBranch()].reverse().find(e => e.type === "message" && e.message.role === "toolResult");
      if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("No result");
      const result = entry.message;
      const part = result.content[0];
      if (result.isError || part?.type !== "text") throw new Error("Unexpected cell failure");
      return [result.toolCallId, JSON.parse(part.text)];
    };
    try {
      writeFileSync(path, "original");
      await cell("anchor001", list);
      const base = host.sm.getLeafId()!;
      // Mistral synthesizes toolcall0 for both missing IDs.
      expect(await cell("null", 'await write("note.txt", "edited"); ' + list)).toEqual(["toolcall0", 1]);
      const left = host.sm.getLeafId()!;
      const issuer = host.sm.getBranch().find(e => e.type === "message" && e.message.role === "assistant" &&
        e.message.content.some(p => p.type === "toolCall" && p.id === "toolcall0"));
      if (!issuer) throw new Error("Missing issuing assistant");
      await host.session.navigateTree(shared ? issuer.id : base, { summarize: false });
      expect(await cell("null", `const count = (await undo.list("note.txt")).length;
        try { await undo("note.txt"); return [count, true]; } catch { return [count, false]; }`))
        .toEqual(["toolcall0", [0, false]]);
      expect(await cell("control01", list)).toEqual(["control01", 0]);
      expect(readFileSync(path, "utf8")).toBe("edited");
      await host.session.navigateTree(left, { summarize: false });
      expect(await cell("rejoin001", 'await undo("note.txt"); ' + list)).toEqual(["rejoin001", 0]);
      expect(readFileSync(path, "utf8")).toBe("original");
      await host.assertCleanHost();
    } finally {
      await host.dispose();
    }
  });

  test.each([false, true])("a post-undo save is reported once on the next untouched cell (save: %s)", async (save) => {
    const queue: ScriptedReply[] = [];
    const host = await createRealCodemodeHost({
      queue, snapshots: "off",
      extraFactories: [(pi) => {
        pi.on("tool_result", (event, ctx) => {
          if (!save || event.toolName !== "write" || event.isError || !Object.hasOwn(event.input, "undoToken")) return;
          const path = join(ctx.cwd, "tracked.txt");
          writeFileSync(`${path}.tmp`, "editor save");
          renameSync(`${path}.tmp`, path);
        });
      }],
    });
    try {
      symlinkSync(host.cwd, join(host.cwd, "alias"), "dir");
      writeFileSync(join(host.cwd, "tracked.txt"), "before");
      for (const [id, code] of [
        ["track", 'await read("tracked.txt"); await write("alias/tracked.txt", "after");'],
        ["restore", 'await undo("alias/tracked.txt");'], ["next", "return 1"], ["last", "return 2"],
      ] as const) {
        queue.push({ tool: "codemode", id, args: { code } }, { text: "done" });
        await host.session.prompt("Check tracked file");
      }
      const notices: string[] = [];
      for (const entry of host.sm.getBranch()) {
        if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
        expect(entry.message.isError).toBe(false);
        if (entry.message.content.some(p => p.type === "text" && p.text.includes("tracked.txt (modified)"))) {
          notices.push(entry.message.toolCallId);
        }
      }
      expect(readFileSync(join(host.cwd, "tracked.txt"), "utf8")).toBe(save ? "editor save" : "before");
      expect(notices).toEqual(save ? ["next"] : []);
      await host.assertCleanHost();
    } finally {
      await host.dispose();
    }
  });

  test.each([false, true])("undo receipt describes the restored bytes after a tool_result save (replace hash: %s)", async (replaceHash) => {
    const restored = Buffer.from("\uFEFF甲\r\n乙\r\n");
    const newer = Buffer.from("x\ny\nz\n");
    let observed: Buffer | undefined;
    const host = await createRealCodemodeHost({
      snapshots: "off",
      extraFactories: [(pi) => {
        pi.on("tool_result", (event, ctx) => {
          if (event.toolName !== "write" || event.isError || !Object.hasOwn(event.input, "undoToken")) return;
          const path = join(ctx.cwd, "race.txt");
          observed = readFileSync(path);
          writeFileSync(`${path}.tmp`, newer);
          renameSync(`${path}.tmp`, path);
          if (replaceHash) return { structuredContent: { hash: createHash("sha256").update(newer).digest("hex") } };
        });
      }],
      queue: [
        { tool: "codemode", id: "undo-race", args: { code: `await write("race.txt", ${JSON.stringify(restored.toString())});
          await write("race.txt", "last save\\n"); return await undo("race.txt");` } },
        { text: "done" },
      ],
    });
    try {
      await host.session.prompt("Exercise an editor save immediately after undo");
      expect(observed).toEqual(restored);
      expect(readFileSync(join(host.cwd, "race.txt"))).toEqual(newer);
      const entry = host.sm.getBranch().find(e => e.type === "message" && e.message.role === "toolResult");
      if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("No undo result");
      const content = entry.message.content[0];
      if (content?.type !== "text") throw new Error("No undo receipt");
      const hash = createHash("sha256").update(restored).digest("hex");
      expect(JSON.parse(content.text)).toMatchObject({ hash, restoredHash: hash, bytes: restored.length, hasBom: true, lineEndings: "crlf" });
      await host.assertCleanHost();
    } finally {
      await host.dispose();
    }
  });

  test("real codemode execution, SQLite snapshot commit, cross-restart restore, and loadout masking run with zero warnings", async () => {
    const sharedRoot = mkdtempSync(join(tmpdir(), "pi-codemode-real-restart-"));

    const unionToolFactory: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "probe_locate",
        label: "Probe Locate",
        description: "Locate item by id or path.",
        parameters: Type.Union([
          Type.Object({
            mode: Type.Literal("byId"),
            target: Type.Object({ id: Type.String() }),
          }),
          Type.Object({
            mode: Type.Literal("byPath"),
            target: Type.Object({ path: Type.String() }),
          }),
        ]),
        async execute(_id, params) {
          return { content: [{ type: "text", text: JSON.stringify(params) }], details: {} };
        },
      });
    };

    const host1 = await createRealCodemodeHost({
      root: sharedRoot,
      extraFactories: [unionToolFactory],
      queue: [
        {
          tool: "codemode",
          id: "call_cm_1",
          args: {
            description: "persist binding and write file",
            code: `const persistedNum = 42;\nawait write("hello.txt", "from real host");\nreturn { persistedNum, text: await read("hello.txt") };`,
          },
        },
        { text: "turn1 done" },
        {
          tool: "codemode",
          id: "call_cm_2",
          args: {
            description: "check same-session persistence",
            code: `return { stillThere: persistedNum + 1 };`,
          },
        },
        { text: "turn2 done" },
      ],
    });

    let sessionFile = "";
    try {
      await host1.session.prompt("run cell 1");
      await host1.session.prompt("run cell 2");
      await host1.assertCleanHost();

      const firstReqTools = (host1.llm.requests[0]?.tools ?? []) as Array<{
        function?: { name?: string; description?: string };
      }>;
      const toolNames = firstReqTools.map((t) => t.function?.name);
      expect(toolNames).toEqual(["codemode"]);
      const cmDesc = firstReqTools[0]?.function?.description ?? "";
      expect(cmDesc).toContain('tools.probe_locate({ mode: "byId" | "byPath", target: { id } | { path } })');

      const toolResults = host1.sm
        .getBranch()
        .filter((e) => e.type === "message" && e.message.role === "toolResult");
      const texts = toolResults.map((e) =>
        e.type === "message" && e.message.role === "toolResult"
          ? e.message.content.map((c) => (c.type === "text" ? c.text : "")).join("")
          : "",
      );
      expect(texts[0]).toContain("from real host");
      expect(texts[1]).toContain("43");

      sessionFile = host1.sm.getSessionFile() ?? "";
      expect(sessionFile.length).toBeGreaterThan(0);
    } finally {
      await host1.dispose();
    }

    const reopenedSm = SessionManager.open(sessionFile, join(sharedRoot, "sessions"));
    const host2 = await createRealCodemodeHost({
      root: sharedRoot,
      sessionManager: reopenedSm,
      extraFactories: [unionToolFactory],
      queue: [
        {
          tool: "codemode",
          id: "call_cm_3",
          args: {
            description: "verify snapshot restore across restart",
            code: `return { restored: typeof persistedNum === "number" ? persistedNum : -1 };`,
          },
        },
        { text: "restored done" },
      ],
    });

    try {
      await host2.session.prompt("check restored state");
      await host2.assertCleanHost();

      const branch = host2.sm.getBranch();
      const lastToolResult = [...branch]
        .reverse()
        .find((e) => e.type === "message" && e.message.role === "toolResult");
      const text =
        lastToolResult && lastToolResult.type === "message" && lastToolResult.message.role === "toolResult"
          ? lastToolResult.message.content.map((c) => (c.type === "text" ? c.text : "")).join("")
          : "";
      expect(text).toContain("42");

      const coldStarts = (await host2.readTelemetry()).filter(
        (r) => r.event === "runtime_lifecycle" && r.kind === "vm_cold_start",
      );
      expect(coldStarts.some((r) => typeof r.detail === "string" && r.detail.includes("init=restored"))).toBe(true);
    } finally {
      await host2.dispose();
      rmSync(sharedRoot, { recursive: true, force: true });
    }
  });

  test("real host barrier crossing commits post-barrier checkpoint cleanly without warnings", async () => {
    const host = await createRealCodemodeHost({
      extraFactories: [barrierFactory],
      toolAdapters: [{ tool: "synthetic_graft", global: "cross", kind: "barrier" }],
      queue: [
        {
          tool: "codemode",
          id: "call_barrier_1",
          args: {
            description: "cross barrier and set post-barrier binding",
            code: `const pre = "before";\nawait cross({ preserveVm: false });\nconst post = "after";\nreturn { preType: typeof pre, post };`,
          },
        },
        { text: "crossed" },
        {
          tool: "codemode",
          id: "call_barrier_2",
          args: {
            description: "read post-barrier binding on new branch",
            code: `return { preType: typeof pre, post };`,
          },
        },
        { text: "done" },
      ],
    });

    try {
      await host.session.prompt("cross barrier");
      await host.session.prompt("read post");
      await host.assertCleanHost();

      const allToolResults = host.sm
        .getEntries()
        .filter((e) => e.type === "message" && e.message.role === "toolResult")
        .map((e) =>
          e.type === "message" && e.message.role === "toolResult"
            ? e.message.content.map((c) => (c.type === "text" ? c.text : "")).join("")
            : "",
        );
      expect(allToolResults.some((t) => t.includes('"preType": "undefined"') && t.includes('"post": "after"'))).toBe(true);

      const liveToolResults = host.sm
        .getBranch()
        .filter((e) => e.type === "message" && e.message.role === "toolResult")
        .map((e) =>
          e.type === "message" && e.message.role === "toolResult"
            ? e.message.content.map((c) => (c.type === "text" ? c.text : "")).join("")
            : "",
        );
      expect(liveToolResults.length).toBe(1);
      expect(liveToolResults[0]).toContain('"preType": "undefined"');
      expect(liveToolResults[0]).toContain('"post": "after"');
    } finally {
      await host.dispose();
    }
  });
});

test("mutation diff: real Pi only sees what the cell emits", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off",
    queue: [
      { tool: "codemode", id: "change", args: { code: `
        const hidden = await write("private.txt", "replacement", { diff: true });
        if (!hidden.diff.includes("-" + "old")) throw new Error("no preview");
        return (await edit("public.txt", "blue", "green", { diff: true })).diff;` } },
      { text: "done" },
    ],
  });
  try {
    writeFileSync(join(host.cwd, "private.txt"), "old-private-canary");
    writeFileSync(join(host.cwd, "public.txt"), "blue\n");
    await host.session.prompt("check only the public change");
    await host.assertCleanHost();
    const entries = host.sm.getEntries();
    const results = entries.flatMap(e => e.type === "message" && e.message.role === "toolResult" ? e.message.content : []);
    expect(results.some(c => c.type === "text" && c.text.includes("-blue\n+green"))).toBe(true);
    expect(JSON.stringify([entries, host.llm.requests, await host.readTelemetry()])).not.toContain("old-private-canary");
  } finally {
    await host.dispose();
  }
});
test("diff review: short lines do not crowd out a distant edit within the character budget", async () => {
  const host = await createRealCodemodeHost({ snapshots: "off", queue: [
    { tool: "codemode", id: "short", args: { code: String.raw`
      const start = "head\n" + "m\n".repeat(900) + "oldEnd\n";
      const added = "x\n".repeat(410) + "head";
      await write("list", start);
      await write("copy", start);
      const desired = start.replace("head", added).replace("oldEnd", "newEnd");
      const batch = await edit("list", [["head", added], ["oldEnd", "newEnd"]], {diff:true});
      const whole = await write("copy", desired, {diff:true});
      return [batch.diff, whole.diff];` } }, { text: "done" },
  ] });
  try {
    await host.session.prompt("check list");
    const expected = "x\n".repeat(410) + "head\n" + "m\n".repeat(900) + "newEnd\n";
    for (const name of ["list", "copy"]) expect(readFileSync(join(host.cwd, name), "utf8")).toBe(expected);
    const result = host.sm.getEntries().flatMap(e => e.type === "message" && e.message.role === "toolResult" ? e.message.content : [])[0];
    if (result?.type !== "text") throw new Error("missing diff output");
    const [batch, whole] = JSON.parse(result.text);
    expect(batch).toBe(whole);
    expect(batch.length).toBeLessThanOrEqual(3000);
    expect(batch).toContain("@@ -900,3 +1310,3 @@");
    expect(batch).toContain("-oldEnd\n+newEnd");
    expect(batch).not.toContain("omitted");
  } finally { await host.dispose(); }
});

test("diff review: internal reads never quote file text in a failed cell ledger", async () => {
  const host = await createRealCodemodeHost({ snapshots: "off", extraFactories: [pi => {
    pi.on("tool_result", e => {
      if (e.toolName === "read" && e.input.path === "partial") {
        return { content: [{ type: "text", text: "first\nPRIVATE_PART" }] };
      }
    });
  }], queue: [
    { tool: "codemode", id: "partial", args: { code: 'await write("partial", "x", {diff:true});' } }, { text: "done" },
    { tool: "codemode", id: "later", args: { code: 'await write("full", "x", {diff:true}); await read("missing");' } }, { text: "done" },
  ] });
  try {
    writeFileSync(join(host.cwd, "partial"), "first\nPRIVATE_PART\nlast");
    writeFileSync(join(host.cwd, "full"), "PRIVATE_FULL");
    await host.session.prompt("partial");
    await host.session.prompt("later error");
    expect(readFileSync(join(host.cwd, "partial"), "utf8")).toBe("first\nPRIVATE_PART\nlast");
    expect(readFileSync(join(host.cwd, "full"), "utf8")).toBe("x");
    const entries = host.sm.getEntries();
    const failed = entries.flatMap(e => e.type === "message" && e.message.role === "toolResult" ? [e.message.isError] : []);
    expect(failed).toEqual([true, true]);
    expect(JSON.stringify([entries, host.llm.requests]).match(/PRIVATE_(?:PART|FULL)/g) ?? []).toEqual([]);
  } finally { await host.dispose(); }
});

test("diff review: rejected preview writes preserve external change notices", async () => {
  const queue: ScriptedReply[] = [];
  const host = await createRealCodemodeHost({ queue, snapshots: "off", extraFactories: [pi => {
    pi.on("tool_call", e => {
      if (e.toolName === "write" && e.input.path === "stale.txt") return { block: true, reason: "blocked" };
    });
  }] });
  try {
    const step = async (id: string, code: string) => {
      queue.push({ tool: "codemode", id, args: { code } }, { text: "done" });
      await host.session.prompt(id);
    };
    for (const name of ["stale.txt", "allowed.txt"]) writeFileSync(join(host.cwd, name), "A");
    await step("track", 'await read("stale.txt"); await read("allowed.txt");');
    for (const name of ["stale.txt", "allowed.txt"]) writeFileSync(join(host.cwd, name), "external B");
    await step("attempt", `try { await write("stale.txt", "C", {diff:true}); } catch { text("write failed"); }
      await write("allowed.txt", "C", {diff:true});`);
    await step("next", "return 1");
    const results = host.sm.getEntries().flatMap(e => e.type === "message" && e.message.role === "toolResult" ? e.message.content : []);
    expect(readFileSync(join(host.cwd, "stale.txt"), "utf8")).toBe("external B");
    expect(readFileSync(join(host.cwd, "allowed.txt"), "utf8")).toBe("C");
    expect(JSON.stringify(results)).not.toContain("allowed.txt (modified)");
    expect(JSON.stringify(results)).toContain("stale.txt (modified)");
  } finally { await host.dispose(); }
});
test("real Pi telemetry correlates escaped and caught preflight failures across adapter ID reuse", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off", mistral: true,
    queue: [
      { tool: "codemode", id: "null", args: { code: 'await edit("fixture.txt", "missing", "new");' } },
      { text: "first done" },
      { tool: "codemode", id: "null", args: { code: 'try { await edit("fixture.txt", "missing", "new"); } catch {} return "caught";' } },
      { text: "second done" },
    ],
  });
  try {
    writeFileSync(join(host.cwd, "fixture.txt"), "synthetic fixture");
    await host.session.prompt("run escaping edit");
    await host.session.prompt("run caught edit");
    await host.assertCleanHost();
    const toolResults = host.sm.getEntries().flatMap((e) =>
      e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "codemode" ? [e.message] : []);
    expect(toolResults.map((r) => [r.toolCallId, r.isError])).toEqual([["toolcall0", true], ["toolcall0", false]]);
    const report = (dir: string) => execFileSync("bun", ["scripts/telemetry-stats.ts", "7", dir], {
      cwd: join(import.meta.dir, ".."), encoding: "utf8",
    });
    const stats = report(host.telemetryDir);
    expect(stats).toContain("Preflight tool_failure events: 2 total | 1 escaped | 1 caught | 0 unlinked");
    const rows = (await host.readTelemetry()).filter((r) => r.event === "cell_summary" || r.event === "tool_failure");
    const summaries = rows.filter((r) => r.event === "cell_summary");
    const failures = rows.filter((r) => r.event === "tool_failure");
    expect(summaries.map((r) => r.ok)).toEqual([false, true]);
    expect(failures.map((r) => r.failureCallId)).toEqual([summaries[0]!.failedCallId, summaries[0]!.failedCallId]);
    expect(failures.map((r) => r.executionId)).toEqual(summaries.map((r) => r.executionId));
    expect(new Set(failures.map((r) => r.executionId)).size).toBe(2);
    const legacyDir = join(host.root, "legacy-telemetry");
    mkdirSync(legacyDir);
    const legacyRows = rows.map(({ executionId: _id, ...r }) => r);
    writeFileSync(join(legacyDir, `events-${new Date().toISOString().slice(0, 7)}.jsonl`),
      legacyRows.map((r) => JSON.stringify(r)).join("\n"));
    expect(report(legacyDir)).toContain("Preflight tool_failure events: 2 total | 0 escaped | 0 caught | 2 unlinked");
  } finally {
    await host.dispose();
  }
});

test("real Pi post-barrier summary counts final stale notices once without moving runner timing", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off", extraFactories: [barrierFactory],
    toolAdapters: [{ tool: "synthetic_graft", global: "cross", kind: "barrier" }],
    queue: [
      { tool: "codemode", id: "read_baseline", args: { code: 'await read("stale.txt");' } }, { text: "read" },
      { tool: "codemode", id: "cross_stale", args: { code: 'await cross({ preserveVm: true }); return "after-cross";' } }, { text: "crossed" },
      { tool: "codemode", id: "cross_error", args: { code: 'await cross({ preserveVm: true }); throw new Error("synthetic continuation failure");' } }, { text: "crossed" },
    ],
  });
  try {
    const file = join(host.cwd, "stale.txt");
    writeFileSync(file, "original fixture");
    await host.session.prompt("remember fixture");
    writeFileSync(file, "changed fixture with a different length");
    await host.session.prompt("cross with stale fixture");
    writeFileSync(file, "changed again before the failed continuation");
    await host.session.prompt("cross and fail continuation");
    await host.assertCleanHost();
    const events = await host.readTelemetry();
    for (const [id, ok] of [["cross_stale", true], ["cross_error", false]] as const) {
      const results = host.sm.getEntries().flatMap((e) =>
        e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === id ? [e.message] : []);
      expect(results).toHaveLength(1);
      expect(results[0]!.isError).toBe(false);
      const post = (results[0]!.details as { postBarrier: { ok: boolean; text: string } }).postBarrier;
      expect(post.ok).toBe(ok);
      expect(post.text).toContain("stale.txt (modified)");
      expect(post.text).toContain(ok ? "after-cross" : "synthetic continuation failure");
      const summaries = events.filter((e) => e.event === "cell_summary" && e.toolCallId === id);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({ ok: true, postBarrierOk: ok, postBarrierOutputChars: post.text.length });
      const timing = events.find((e) => e.event === "tool_timing" && e.boundary === "controller" && e.toolCallId === id);
      expect(Number(summaries[0]!.elapsedMs)).toBeLessThanOrEqual(Number(timing?.runnerWallMs) + 1);
      expect(timing?.staleCheckMs).toBeGreaterThan(0);
      if (!ok) expect(summaries[0]!.postBarrierErrorKind).toBe("runtime");
    }
  } finally {
    await host.dispose();
  }
});

test("real Pi silent and empty barrier continuations are distinct telemetry samples", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off", extraFactories: [barrierFactory],
    toolAdapters: [{ tool: "synthetic_graft", global: "cross", kind: "barrier" }],
    queue: [
      { tool: "codemode", id: "silent", args: { code: 'await cross({ preserveVm: false }); const silentValue = 73;' } }, { text: "crossed" },
      { tool: "codemode", id: "read_silent", args: { code: 'return `state=${silentValue}`;' } }, { text: "read" },
      { tool: "codemode", id: "empty", args: { code: 'await cross({ preserveVm: false });' } }, { text: "crossed" },
      { tool: "codemode", id: "preserve_silent", args: { code: 'await cross({ preserveVm: true }); const preservedValue = 73;' } }, { text: "crossed" },
      { tool: "codemode", id: "preserve_empty", args: { code: 'const beforeCross = 7; await cross({ preserveVm: true });' } }, { text: "crossed" },
      { tool: "codemode", id: "read_preserve", args: { code: 'return `state=${preservedValue}`;' } }, { text: "read" },
    ],
  });
  try {
    await host.session.prompt("cross and silently save a binding");
    await host.session.prompt("read the silent binding");
    await host.session.prompt("cross without a continuation");
    await host.session.prompt("preserve the VM and silently save a binding");
    await host.session.prompt("preserve the VM with a binding only before the crossing");
    await host.session.prompt("read the preserved binding");
    await host.assertCleanHost();
    const results = host.sm.getEntries().flatMap((e) =>
      e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "codemode" ? [e.message] : []);
    expect(results.find((r) => r.toolCallId === "read_silent")?.content).toEqual([{ type: "text", text: "state=73" }]);
    expect(results.find((r) => r.toolCallId === "read_preserve")?.content).toEqual([{ type: "text", text: "state=73" }]);
    for (const id of ["silent", "empty", "preserve_silent", "preserve_empty"]) {
      const result = results.find((r) => r.toolCallId === id);
      expect(result?.isError).toBe(false);
      const details = result?.details as { postBarrier?: unknown } | undefined;
      expect(details?.postBarrier).toMatchObject({ ok: true, hasContent: false, text: "" });
    }
    const summaries = (await host.readTelemetry()).filter((e) => e.event === "cell_summary");
    expect(summaries.find((e) => e.toolCallId === "silent")).toMatchObject({ postBarrierOk: true, postBarrierOutputChars: 0 });
    const empty = summaries.find((e) => e.toolCallId === "empty");
    expect(empty).toBeDefined();
    expect(empty).not.toHaveProperty("postBarrierOk");
    expect(empty).not.toHaveProperty("postBarrierOutputChars");
    const preserved = summaries.filter((e) => e.toolCallId === "preserve_silent");
    expect(preserved).toHaveLength(1);
    expect(preserved[0]).toMatchObject({ ok: true, postBarrierOk: true, postBarrierOutputChars: 0 });
    const preservedEmpty = summaries.filter((e) => e.toolCallId === "preserve_empty");
    expect(preservedEmpty).toHaveLength(1);
    expect(preservedEmpty[0]).not.toHaveProperty("postBarrierOk");
    expect(preservedEmpty[0]).not.toHaveProperty("postBarrierOutputChars");
  } finally {
    await host.dispose();
  }
});

test("R1 A1/A2/A5/SC1/SC2 (real host): shell .json() 16 MiB value wall, bare-Pi 48K text cap, EXIT_NONZERO full redacted tail & AWS_SESSION_TOKEN, and 7.86M .lines()", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off",
    queue: [
      // A1: .json() rejects >16 MiB parsed string value even when full disk log <=64 MiB
      {
        tool: "codemode",
        id: "r1_a1",
        args: {
          code: `
            const over = await $("bun -e 'process.stdout.write(JSON.stringify(\\"x\\".repeat(16 * 1024 * 1024 + 1)))'").json().then(
              () => ({ ok: true }),
              (e) => ({ ok: false, code: e.code, truncated: e.truncated }),
            );
            const at = await $("bun -e 'process.stdout.write(JSON.stringify(\\"x\\".repeat(16 * 1024 * 1024)))'").json();
            return { over, atLen: at.length };
          `,
        },
      },
      { text: "a1 done" },
      // A5: tools.bash bare-Pi fallback stays <=48,000 chars while structuredContent stays full
      {
        tool: "codemode",
        id: "r1_a5",
        args: {
          code: `
            const r = await tools.bash({ command: "bun -e 'process.stdout.write(\\"Z\\".repeat(48001))'", nothrow: true });
            return { len: r.output.length, truncated: r.truncated, exitCode: r.exitCode };
          `,
        },
      },
      { text: "a5 done" },
      // SC1 + A2: EXIT_NONZERO redacts AWS_SESSION_TOKEN and preserves near-16 MiB tail when redaction crosses wall
      {
        tool: "codemode",
        id: "r1_sc1_a2",
        args: {
          code: `
            const r1 = await $("bun -e 'process.stdout.write(\\"AWS_SESSION_TOKEN=SYNTH_AWS_SESS_9999\\\\n\\" + \\"m\\".repeat(12000)); process.exit(7);'").then(
              () => null,
              (e) => ({ code: e.code, hasRaw: e.output.includes("SYNTH_AWS_SESS_9999"), redacted: e.output.includes("[REDACTED]"), len: e.output.length }),
            );
            const r2 = await $("python3 -c 'import sys; sys.stdout.buffer.write(bytes([112,97,115,115,119,111,114,100,61,97,10,112,97,115,115,119,111,114,100,61,98,10]) + bytes([113])*(16*1024*1024-22)); sys.stdout.buffer.flush(); sys.exit(7)'").then(
              () => null,
              (e) => ({ code: e.code, truncated: e.truncated, bytes: e.output.length }),
            );
            return { r1, r2 };
          `,
        },
      },
      { text: "sc1 a2 done" },
      // SC2: 15 MiB / 7,864,320 short lines via .lines() succeeds inside default QuickJS VM heap
      {
        tool: "codemode",
        id: "r1_sc2",
        args: {
          code: `
            const lines = await $("bun -e 'const c = Buffer.from(\\"A\\\\n\\".repeat(65536)); for (let i = 0; i < 120; i++) process.stdout.write(c);'").lines();
            return lines.length;
          `,
        },
      },
      { text: "sc2 done" },
    ],
  });
  try {
    await host.session.prompt("Run A1");
    await host.session.prompt("Run A5");
    await host.session.prompt("Run SC1 and A2");
    await host.session.prompt("Run SC2");
    await host.assertCleanHost();

    const getRes = (id: string) =>
      host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === id,
      ) as any;

    const a1 = JSON.parse(getRes("r1_a1").message.content[0].text);
    expect(a1.over).toEqual({ ok: false, code: "TRUNCATED_OUTPUT", truncated: true });
    expect(a1.atLen).toBe(16 * 1024 * 1024);

    const a5 = JSON.parse(getRes("r1_a5").message.content[0].text);
    expect(a5).toEqual({ len: 48001, truncated: false, exitCode: 0 });

    const sc1a2 = JSON.parse(getRes("r1_sc1_a2").message.content[0].text.split("\n\nEffect ledger")[0]);
    expect(sc1a2.r1).toMatchObject({ code: "EXIT_NONZERO", hasRaw: false, redacted: true });
    expect(sc1a2.r1.len).toBeGreaterThan(12000);
    expect(sc1a2.r2.code).toBe("EXIT_NONZERO");
    expect(sc1a2.r2.truncated).toBe(true);
    expect(sc1a2.r2.bytes).toBeGreaterThan(16 * 1024 * 1024 - 1024);
    expect(sc1a2.r2.bytes).toBeLessThanOrEqual(16 * 1024 * 1024);

    const sc2Text = getRes("r1_sc2").message.content[0].text;
    expect(sc2Text.split("\n")[0]).toBe("7864320");
    expect(sc2Text).toContain("<codemode_vm>");
  } finally {
    await host.dispose();
  }
}, 30_000);

test("R2 A3/A4 (real host): exact AWS_SESSION_TOKEN boundary and .lines() standalone CR across 1 MiB threshold", async () => {
  const { redactLedgerDetail } = await import("../src/execution/ledger.ts");
  const kvSample = "CI-AWS_SESSION_TOKEN=CI_LABEL_z9\nAWS_SESSION_TOKEN=SYNTH_REAL_123\nAWS_SESSION_TOKEN_BACKUP=BK_LABEL_k2";
  const kvOut = redactLedgerDetail(kvSample, Number.MAX_SAFE_INTEGER);
  expect(kvOut).toContain("CI-AWS_SESSION_TOKEN=CI_LABEL_z9");
  expect(kvOut).toContain("AWS_SESSION_TOKEN=[REDACTED]");
  expect(kvOut).not.toContain("SYNTH_REAL_123");
  expect(kvOut).toContain("AWS_SESSION_TOKEN_BACKUP=BK_LABEL_k2");
  const jsonSample = JSON.stringify({ "CI-AWS_SESSION_TOKEN": "CI_LABEL_z9", AWS_SESSION_TOKEN: "SYNTH_REAL_123", AWS_SESSION_TOKEN_BACKUP: "BK_LABEL_k2" });
  const jsonOut = redactLedgerDetail(jsonSample, Number.MAX_SAFE_INTEGER);
  expect(jsonOut).toContain("CI_LABEL_z9");
  expect(jsonOut).not.toContain("SYNTH_REAL_123");
  expect(jsonOut).toContain("BK_LABEL_k2");

  const host = await createRealCodemodeHost({
    snapshots: "off",
    queue: [
      {
        tool: "codemode",
        id: "r2_a4",
        args: {
          code: `
            const run = async (len, suffix) => {
              const pad = len - 1 - suffix.length;
              const arr = await $("python3 -c 'import sys; sys.stdout.buffer.write(bytes([120])*" + pad + " + bytes([10]) + bytes([" + suffix.join(",") + "]))'").lines();
              return { len: arr.length, last: arr[arr.length - 1] };
            };
            const crLow = await run(1048575, [13]);
            const crHigh = await run(1048576, [13]);
            const crlfLow = await run(1048575, [13, 13, 10]);
            const crlfHigh = await run(1048576, [13, 13, 10]);
            return { crLow, crHigh, crlfLow, crlfHigh };
          `,
        },
      },
      { text: "a4 done" },
    ],
  });
  try {
    await host.session.prompt("Run R2 A4");
    await host.assertCleanHost();
    const resEntry = host.sm.getEntries().find(
      (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "r2_a4",
    ) as any;
    const out = JSON.parse(resEntry.message.content[0].text);
    expect(out.crLow.last).toBe("\r");
    expect(out.crHigh.last).toBe("\r");
    expect(out.crlfLow.last).toBe("\r");
    expect(out.crlfHigh.last).toBe("\r");
  } finally {
    await host.dispose();
  }
}, 30_000);

test("R1 A7: cell_summary.outputChars counts appended <codemode_vm> footer on plain results and stays aligned with postBarrierOutputChars", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off",
    queue: [
      {
        tool: "codemode",
        id: "r1_a7_warn",
        args: {
          code: `let tmp = new Uint8Array(68 * 1024 * 1024); tmp[0] = 1; tmp = null; let hidden = 1; const block = () => ++hidden; return 1;`,
        },
      },
      { text: "warned" },
      {
        tool: "codemode",
        id: "r1_a7_clear",
        args: { code: `forget.all(); return 2;` },
      },
      { text: "cleared" },
    ],
  });
  try {
    await host.session.prompt("Trigger VM memory warning");
    await host.session.prompt("Clear VM");
    await host.assertCleanHost();

    const events = await host.readTelemetry();
    const warnEntry = host.sm.getEntries().find(
      (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "r1_a7_warn",
    ) as any;
    const warnText = warnEntry.message.content[0].text as string;
    expect(warnText).toContain("<codemode_vm>");
    const warnSummary = events.find((e) => e.event === "cell_summary" && e.toolCallId === "r1_a7_warn");
    expect(warnSummary?.outputChars).toBe(warnText.length);

    const clearEntry = host.sm.getEntries().find(
      (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "r1_a7_clear",
    ) as any;
    const clearText = clearEntry.message.content[0].text as string;
    expect(clearText).not.toContain("<codemode_vm>");
    const clearSummary = events.find((e) => e.event === "cell_summary" && e.toolCallId === "r1_a7_clear");
    expect(clearSummary?.outputChars).toBe(clearText.length);
  } finally {
    await host.dispose();
  }
}, 30_000);

test("R1 A3: appended <codemode_vm> and stale notices stay within max_output_tokens cap with intact tags and body->stale->vm->slow ordering", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off",
    extraFactories: [barrierFactory],
    toolAdapters: [{ tool: "synthetic_graft", global: "cross", kind: "barrier" }],
    queue: [
      {
        tool: "codemode",
        id: "r1_a3_setup",
        args: {
          code: `await read("stale.txt"); let tmp = new Uint8Array(68 * 1024 * 1024); tmp[0] = 1; tmp = null; let hidden = 1; const block = () => ++hidden; return "ready";`,
        },
      },
      { text: "setup" },
      {
        tool: "codemode",
        id: "r1_a3_cap",
        args: { code: `// @options: {"max_output_tokens": 100}\nreturn "X".repeat(400);` },
      },
      { text: "capped" },
      {
        tool: "codemode",
        id: "r1_a3_order",
        args: { code: `// @options: {"max_output_tokens": 100}\nawait $("sleep 1.1"); return "body";` },
      },
      { text: "ordered" },
      {
        tool: "codemode",
        id: "r1_a3_post",
        args: { code: `// @options: {"max_output_tokens": 100}\nawait cross({ preserveVm: true }); return "Y".repeat(400);` },
      },
      { text: "post-capped" },
    ],
  });
  try {
    const file = join(host.cwd, "stale.txt");
    writeFileSync(file, "v1");
    await host.session.prompt("Setup memory warning");
    await host.session.prompt("Return 400 chars under 400-char cap");
    writeFileSync(file, "v2-modified");
    await host.session.prompt("Return short body with stale + vm + slow calls");
    await host.session.prompt("Return 400 chars post-barrier under 400-char cap");
    await host.assertCleanHost();

    const getRes = (id: string) =>
      host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === id,
      ) as any;

    const capText = getRes("r1_a3_cap").message.content[0].text as string;
    expect(capText.length).toBeLessThanOrEqual(400);
    expect(capText).toContain("<codemode_vm>");
    expect(capText).toContain("</codemode_vm>");
    expect(getRes("r1_a3_cap").message.details?.pageIds?.length).toBe(1);

    const ordText = getRes("r1_a3_order").message.content[0].text as string;
    expect(ordText.length).toBeLessThanOrEqual(400);
    const iBody = ordText.indexOf("body");
    const iStale = ordText.indexOf("[Stale files changed");
    const iVm = ordText.indexOf("<codemode_vm>");
    const iVmEnd = ordText.indexOf("</codemode_vm>");
    const iSlow = ordText.indexOf("[slow calls:");
    expect(iBody).toBeGreaterThanOrEqual(0);
    expect(iStale).toBeGreaterThan(iBody);
    expect(iVm).toBeGreaterThan(iStale);
    expect(iVmEnd).toBeGreaterThan(iVm);
    expect(iSlow).toBeGreaterThan(iVmEnd);

    const postText = getRes("r1_a3_post").message.details.postBarrier.text as string;
    expect(postText.length).toBeLessThanOrEqual(400);
    expect(postText).toContain("<codemode_vm>");
    expect(postText).toContain("</codemode_vm>");
  } finally {
    await host.dispose();
  }
}, 45_000);

test("R1 A4: preserveVm=false barrier omits stale old-VM memory warning when post-barrier does not adopt old VM state", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off",
    extraFactories: [barrierFactory],
    toolAdapters: [{ tool: "synthetic_graft", global: "cross", kind: "barrier" }],
    queue: [
      {
        tool: "codemode",
        id: "r1_a4_warn",
        args: {
          code: `let tmp = new Uint8Array(68 * 1024 * 1024); tmp[0] = 1; tmp = null; let hidden = 1; const block = () => ++hidden; return 1;`,
        },
      },
      { text: "warned" },
      {
        tool: "codemode",
        id: "r1_a4_print",
        args: { code: `await cross({ preserveVm: false }); console.log("abc");` },
      },
      { text: "crossed-print" },
      {
        tool: "codemode",
        id: "r1_a4_rearm",
        args: {
          code: `let tmp = new Uint8Array(68 * 1024 * 1024); tmp[0] = 1; tmp = null; let hidden = 1; const block = () => ++hidden; return 2;`,
        },
      },
      { text: "rearmed" },
      {
        tool: "codemode",
        id: "r1_a4_preserve",
        args: { code: `await cross({ preserveVm: true }); console.log("kept");` },
      },
      { text: "crossed-preserve" },
    ],
  });
  try {
    await host.session.prompt("Arm memory degradation");
    await host.session.prompt("Cross without preserving VM and print");
    await host.session.prompt("Re-arm memory degradation");
    await host.session.prompt("Cross preserving VM and print");
    await host.assertCleanHost();

    const getPost = (id: string) => {
      const e = host.sm.getEntries().find(
        (x: any) => x.type === "message" && x.message.role === "toolResult" && x.message.toolCallId === id,
      ) as any;
      return e.message.details.postBarrier as { ok: boolean; text: string };
    };

    const printPost = getPost("r1_a4_print");
    expect(printPost.ok).toBe(true);
    expect(printPost.text).toContain("abc");
    expect(printPost.text).not.toContain("<codemode_vm>");
    expect(printPost.text).not.toContain("VM memory:");

    const preservePost = getPost("r1_a4_preserve");
    expect(preservePost.ok).toBe(true);
    expect(preservePost.text).toContain("kept");
    expect(preservePost.text).toContain("<codemode_vm>");
    expect(preservePost.text).toContain("VM memory:");
  } finally {
    await host.dispose();
  }
}, 45_000);

test("R2 A1 & INC1: tight max_output_tokens keeps notice blocks intact without forcing oversize page refs or empty-body overflow", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off",
    extraFactories: [barrierFactory],
    toolAdapters: [{ tool: "synthetic_graft", global: "cross", kind: "barrier" }],
    queue: [
      {
        tool: "codemode",
        id: "r2_a1_setup",
        args: {
          code: `let tmp = new Uint8Array(68 * 1024 * 1024); tmp[0] = 1; tmp = null; let hidden = 1; const block = () => ++hidden; return 1;`,
        },
      },
      { text: "setup" },
      {
        tool: "codemode",
        id: "r2_a1_plain47",
        args: { code: `// @options: {"max_output_tokens": 47}\nreturn "body";` },
      },
      { text: "plain47" },
      {
        tool: "codemode",
        id: "r2_a1_post47",
        args: { code: `// @options: {"max_output_tokens": 47}\nawait cross({ preserveVm: true }); return "body";` },
      },
      { text: "post47" },
      {
        tool: "codemode",
        id: "r2_a1_plain32",
        args: { code: `// @options: {"max_output_tokens": 32}\nreturn "body";` },
      },
      { text: "plain32" },
      {
        tool: "codemode",
        id: "r2_a1_plain10",
        args: { code: `// @options: {"max_output_tokens": 10}\nreturn 1;` },
      },
      { text: "plain10" },
      {
        tool: "codemode",
        id: "r2_inc1_empty32",
        args: { code: `// @options: {"max_output_tokens": 32}\n;` },
      },
      { text: "empty32" },
      {
        tool: "codemode",
        id: "r2_inc1_void32",
        args: { code: `// @options: {"max_output_tokens": 32}\nvoid 0;` },
      },
      { text: "void32" },
    ],
  });
  try {
    await host.session.prompt("Arm VM warning");
    await host.session.prompt("Plain tight 47 tokens");
    await host.session.prompt("Post tight 47 tokens");
    await host.session.prompt("Plain 32 tokens smaller than VM footer");
    await host.session.prompt("Plain 10 tokens returning 1");
    await host.session.prompt("Empty body 32 tokens");
    await host.session.prompt("Void 0 body 32 tokens");
    await host.assertCleanHost();

    const getRes = (id: string) =>
      host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === id,
      ) as any;

    const plain47 = getRes("r2_a1_plain47").message.content[0].text as string;
    expect(plain47.length).toBeLessThanOrEqual(188);
    expect(plain47).toContain("<codemode_vm>");
    expect(plain47).toContain("</codemode_vm>");

    const post47 = getRes("r2_a1_post47").message.details.postBarrier.text as string;
    expect(post47.length).toBeLessThanOrEqual(188);
    expect(post47).toContain("<codemode_vm>");
    expect(post47).toContain("</codemode_vm>");

    const plain32 = getRes("r2_a1_plain32").message.content[0].text as string;
    expect(plain32).toBe("body");
    expect(plain32.length).toBeLessThanOrEqual(128);

    const plain10 = getRes("r2_a1_plain10").message.content[0].text as string;
    expect(plain10).toBe("1");
    expect(plain10.length).toBeLessThanOrEqual(40);

    const empty32 = getRes("r2_inc1_empty32").message.content[0].text as string;
    expect(empty32).toBe("(no output)");
    expect(empty32.length).toBeLessThanOrEqual(128);

    const void32 = getRes("r2_inc1_void32").message.content[0].text as string;
    expect(void32).toBe("(no output)");
    expect(void32.length).toBeLessThanOrEqual(128);

    const events = await host.readTelemetry();
    expect(events.filter((e) => e.event === "ephemeral_vm_view" && e.toolCallId === "r2_a1_plain32").length).toBe(0);
    expect(events.filter((e) => e.event === "ephemeral_vm_view" && e.toolCallId === "r2_inc1_empty32").length).toBe(0);
  } finally {
    await host.dispose();
  }
}, 45_000);

test("R2 A3: plain and post-barrier runtime errors keep notices within max_output_tokens budget while preserving error status and location", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off",
    extraFactories: [barrierFactory],
    toolAdapters: [{ tool: "synthetic_graft", global: "cross", kind: "barrier" }],
    queue: [
      {
        tool: "codemode",
        id: "r2_a3_setup",
        args: {
          code: `let tmp = new Uint8Array(68 * 1024 * 1024); tmp[0] = 1; tmp = null; let hidden = 1; const block = () => ++hidden; return 1;`,
        },
      },
      { text: "setup" },
      {
        tool: "codemode",
        id: "r2_a3_plain_out",
        args: {
          code: `// @options: {"max_output_tokens": 100}\nconsole.log("x".repeat(150)); throw new Error("oops" + "y".repeat(4));`,
        },
      },
      { text: "plain-out" },
      {
        tool: "codemode",
        id: "r2_a3_plain_err",
        args: {
          code: `// @options: {"max_output_tokens": 100}\nconsole.log("x".repeat(4)); throw new Error("oops" + "y".repeat(150));`,
        },
      },
      { text: "plain-err" },
      {
        tool: "codemode",
        id: "r2_a3_post_out",
        args: {
          code: `// @options: {"max_output_tokens": 100}\nawait cross({ preserveVm: true }); console.log("x".repeat(150)); throw new Error("oops" + "y".repeat(4));`,
        },
      },
      { text: "post-out" },
      {
        tool: "codemode",
        id: "r2_a3_post_err",
        args: {
          code: `// @options: {"max_output_tokens": 100}\nawait cross({ preserveVm: true }); console.log("x".repeat(4)); throw new Error("oops" + "y".repeat(150));`,
        },
      },
      { text: "post-err" },
    ],
  });
  try {
    await host.session.prompt("Setup VM warning");
    await host.session.prompt("Plain runtime error with long output");
    await host.session.prompt("Plain runtime error with long error");
    await host.session.prompt("Post runtime error with long output");
    await host.session.prompt("Post runtime error with long error");
    await host.assertCleanHost();

    const getRes = (id: string) =>
      host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === id,
      ) as any;

    for (const id of ["r2_a3_plain_out", "r2_a3_plain_err"]) {
      const entry = getRes(id);
      const text = entry.message.content[0].text as string;
      expect(entry.message.isError).toBe(true);
      expect(text.length).toBeLessThanOrEqual(400);
      expect(text).toContain("Error (runtime):");
      expect(text).toContain("(cell line 2:");
      expect(text).toContain("<codemode_vm>");
      expect(text).toContain("</codemode_vm>");
    }

    for (const id of ["r2_a3_post_out", "r2_a3_post_err"]) {
      const entry = getRes(id);
      const post = entry.message.details.postBarrier;
      expect(entry.message.isError).toBe(false);
      expect(post.ok).toBe(false);
      expect(post.errorKind).toBe("runtime");
      expect(post.text.length).toBeLessThanOrEqual(400);
      expect(post.text).toContain("Error (runtime):");
      expect(post.text).toContain("(cell line 2:");
      expect(post.text).toContain("<codemode_vm>");
      expect(post.text).toContain("</codemode_vm>");
    }
  } finally {
    await host.dispose();
  }
}, 45_000);

test("R2 A5: cross-barrier cell_summary preserves dominant pre-barrier truncation metadata when post-barrier rebounds", async () => {
  const host = await createRealCodemodeHost({
    snapshots: "off",
    extraFactories: [barrierFactory],
    toolAdapters: [{ tool: "synthetic_graft", global: "cross", kind: "barrier" }],
    queue: [
      {
        tool: "codemode",
        id: "r2_a5_setup",
        args: {
          code: `let tmp = new Uint8Array(68 * 1024 * 1024); tmp[0] = 1; tmp = null; let hidden = 1; const block = () => ++hidden; return 1;`,
        },
      },
      { text: "setup" },
      {
        tool: "codemode",
        id: "r2_a5_mixed",
        args: {
          code: `// @options: {"max_output_tokens": 100}\ntext("A".repeat(5000)); await cross({ preserveVm: true }); return Array(55).fill(1);`,
        },
      },
      { text: "mixed" },
      {
        tool: "codemode",
        id: "r2_a5_both",
        args: {
          code: `// @options: {"max_output_tokens": 100}\ntext("A".repeat(5000)); await cross({ preserveVm: true }); return "B".repeat(800);`,
        },
      },
      { text: "both" },
    ],
  });
  try {
    await host.session.prompt("Setup VM warning");
    await host.session.prompt("Pre-truncated post-compacted barrier");
    await host.session.prompt("Both-truncated barrier with larger pre");
    await host.assertCleanHost();

    const events = await host.readTelemetry();
    const mixed = events.find((e) => e.event === "cell_summary" && e.toolCallId === "r2_a5_mixed");
    expect(mixed?.truncated).toBe(true);
    expect(mixed?.truncationMode).toBe("fallback");
    expect(mixed?.truncationDetail).toBe("plain_text");
    expect(mixed?.autoPaged).toBe(true);
    expect(mixed?.rawOutputChars).toBeGreaterThanOrEqual(5000);

    const both = events.find((e) => e.event === "cell_summary" && e.toolCallId === "r2_a5_both");
    expect(both?.truncated).toBe(true);
    expect(both?.truncationMode).toBe("fallback");
    expect(both?.autoPaged).toBe(true);
    expect(both?.rawOutputChars).toBeGreaterThanOrEqual(5000);
  } finally {
    await host.dispose();
  }
}, 45_000);