import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import type { KeyStore } from "../src/crypto/index.ts";
import type { SessionController } from "../src/pi-adapters/session-controller.ts";

type ScriptedReply =
  | { text: string }
  | { tool: string; id?: string; args?: Record<string, unknown> };

function makeMemoryKeyStore(key = randomBytes(32)): KeyStore {
  return {
    backendName: "test-memory",
    available: true,
    async getOrCreateKey() {
      return Buffer.from(key);
    },
    async deleteKey() {},
  };
}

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
  keyStore?: KeyStore;
  sessionManager?: SessionManager;
  extraFactories?: ExtensionFactory[];
  toolAdapters?: Array<Record<string, unknown>>;
  allowWarnings?: boolean;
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
          baseUrl: llm.endpoint,
          api: "openai-completions",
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
  const keyStore = opts.keyStore ?? makeMemoryKeyStore();
  const extensionErrors: Array<{ event: string; error: string }> = [];
  const uiAlerts: Array<{ message: string; level: string }> = [];
  let capturedController: SessionController | undefined;

  const baseFactory = createPiCodemodeExtension({
    keyStore,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    settings: {
      codemode: {
        snapshots: "on",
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
    if (!opts.allowWarnings) {
      expect(uiAlerts).toEqual([]);
      const gaps = (await readTelemetry()).filter(
        (r) => r.event === "runtime_lifecycle" && r.kind === "checkpoint_gap",
      );
      expect(gaps).toEqual([]);
    }
  };

  return {
    root,
    cwd,
    agentDir,
    sessionsDir,
    sm,
    session,
    keyStore,
    llm,
    extensionErrors,
    uiAlerts,
    get controller() {
      if (!capturedController) throw new Error("controller not initialized");
      return capturedController;
    },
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

describe("real Pi host integration (pi-codemode)", () => {
  test("real codemode execution, SQLite snapshot commit, cross-restart restore, and loadout masking run with zero warnings", async () => {
    const sharedRoot = mkdtempSync(join(tmpdir(), "pi-codemode-real-restart-"));
    const sharedKeyStore = makeMemoryKeyStore();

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
      keyStore: sharedKeyStore,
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
      keyStore: sharedKeyStore,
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

  test("degradation telemetry and ui.notify preserve underlying error head on snapshot_commit_failed", async () => {
    const host = await createRealCodemodeHost({
      allowWarnings: true,
      queue: [
        {
          tool: "codemode",
          id: "call_fail_commit",
          args: {
            description: "trigger commit failure",
            code: `const x = 99; return x;`,
          },
        },
        { text: "handled" },
      ],
    });

    try {
      host.controller.snapshotStore.commitSnapshotMapping = async () => {
        throw new Error("simulated sqlite bind failure on extra param");
      };

      await host.session.prompt("run cell with broken commit");
      expect(host.extensionErrors).toEqual([]);

      const gaps = (await host.readTelemetry()).filter(
        (r) => r.event === "runtime_lifecycle" && r.kind === "checkpoint_gap",
      );
      expect(gaps.length).toBe(1);
      expect(gaps[0]?.reason).toBe("snapshot_commit_failed");
      expect(String(gaps[0]?.errorHead ?? "")).toContain("simulated sqlite bind failure on extra param");

      expect(host.uiAlerts.length).toBe(1);
      expect(host.uiAlerts[0]?.level).toBe("warning");
      expect(host.uiAlerts[0]?.message).toContain("snapshot_commit_failed");
      expect(host.uiAlerts[0]?.message).toContain("simulated sqlite bind failure on extra param");
    } finally {
      await host.dispose();
    }
  });
});