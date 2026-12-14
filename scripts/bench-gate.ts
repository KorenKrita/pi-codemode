#!/usr/bin/env bun
/**
 * Apples-to-apples end-to-end performance & code-size gate for pi-codemode.
 * Measures:
 *   1. Cold start (VmClient.ensureStarted)
 *   2. Warm cell (VmClient.runCell) & 100 host-bridge calls
 *   3. End-to-end extension execute() with snapshots="off"
 *   4. End-to-end extension execute() AND execute()+turn_end total with snapshots="on"
 *   5. Closure + alias identity recovery after abrupt teardown (SIGKILL-equivalent)
 *   6. Tracked `src/` non-empty line count and total line count
 * Standalone portable snapshot workload (JSON): bun scripts/bench-gate.ts --portable
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { gunzipSync } from "node:zlib";
import { ContinuityCoordinator } from "../src/continuity/coordinator.ts";
import type { SnapshotStore, StageSnapshotOptions } from "../src/continuity/snapshot-store.ts";
import { VmClient } from "../src/runtime/vm-client.ts";
import { createPiCodemodeExtension } from "../src/index.ts";

const root = join(import.meta.dir, "..");
const jsonMode = process.argv.includes("--json");

function pct(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!.toFixed(3));
}

function countSrcLines(): { files: number; totalLines: number; nonEmptyLines: number } {
  const proc = Bun.spawnSync(["git", "ls-files", "src/"], { cwd: root, stdout: "pipe" });
  const files = proc.stdout
    .toString("utf8")
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.endsWith(".ts"));
  let totalLines = 0;
  let nonEmptyLines = 0;
  for (const rel of files) {
    const content = readFileSync(join(root, rel), "utf8");
    if (content.length > 0) {
      const lines = content.split("\n");
      totalLines += content.endsWith("\n") ? lines.length - 1 : lines.length;
      for (const l of lines) {
        if (l.trim().length > 0) nonEmptyLines++;
      }
    }
  }
  return { files: files.length, totalLines, nonEmptyLines };
}

async function benchVmClient() {
  let calls = 0;
  const client = new VmClient({
    bridge: async (op) => {
      calls++;
      if (op === "sleep") return undefined;
      return { ok: true, calls };
    },
  });

  const tCold0 = performance.now();
  const initInfo = await client.ensureStarted();
  const coldStartMs = Number((performance.now() - tCold0).toFixed(2));

  const warmTimes: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const r = await client.runCell({ source: `const v_${i} = ${i}; return v_${i} + 1;` });
    if (!r.ok) throw new Error(`warm cell failed: ${r.error}`);
    warmTimes.push(performance.now() - t0);
  }

  const tBridge0 = performance.now();
  const rBridge = await client.runCell({
    source: `let s = 0; for (let i = 0; i < 100; i++) { await sleep(0); s++; } return s;`,
  });
  const bridge100Ms = Number((performance.now() - tBridge0).toFixed(2));
  if (!rBridge.ok) throw new Error(`bridge100 failed: ${rBridge.error}`);

  // Closure + alias identity check
  const rDef = await client.runCell({
    source: `
      const makeCounter = () => { let n = 0; return () => ++n; };
      const c1 = makeCounter();
      const c2 = c1;
      return c1();
    `,
  });
  if (!rDef.ok) throw new Error(`closure def failed: ${rDef.error}`);

  const tExp0 = performance.now();
  const snap = await client.exportSnapshot();
  const exportSnapMs = Number((performance.now() - tExp0).toFixed(2));
  const snapBytes = Buffer.from(snap.snapshotBase64, "base64");

  await client.dispose();

  // Fresh client restores after teardown
  const client2 = new VmClient({ bridge: async () => ({ ok: true }) });
  const tRest0 = performance.now();
  await client2.restoreSnapshot(snapBytes);
  const restoreColdPlusSnapMs = Number((performance.now() - tRest0).toFixed(2));
  const rCheck = await client2.runCell({ source: `return JSON.stringify({ same: c1 === c2, next: c2() });` });
  await client2.dispose();
  if (!rCheck.ok) throw new Error(`closure restore check failed: ${rCheck.error}`);
  const parsed = JSON.parse(String(rCheck.value ?? "{}"));
  const closureRestoredOk = parsed.same === true && parsed.next === 2;
  if (!closureRestoredOk) throw new Error(`closure restore invariant failed: ${JSON.stringify(parsed)}`);

  return {
    coldStartMs,
    jitWarmupMs: Number(initInfo.jitWarmupMs.toFixed(2)),
    jitHealthy: initInfo.jitHealthy,
    warmCellP50Ms: pct(warmTimes, 0.5),
    warmCellP95Ms: pct(warmTimes, 0.95),
    bridge100Ms,
    exportSnapMs,
    snapBytesLen: snapBytes.length,
    restoreColdPlusSnapMs,
    closureRestoredOk,
  };
}

async function benchExtension(snapshots: "off" | "on") {
  const tmp = mkdtempSync(join(tmpdir(), `cm-gate-${snapshots}-`));
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const entries: any[] = [];
  let entrySeq = 0;

  const pi: any = {
    registerTool(t: any) {
      tools.set(t.name, t);
    },
    on(ev: string, fn: (...args: any[]) => any) {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
    },
    events: { on() {}, emit() {} },
    getAllTools: () => [...tools.values()],
    getActiveTools: () => [...tools.keys()],
    setActiveTools() {},
    appendEntry(type: string, data: unknown) {
      const id = `e-${++entrySeq}`;
      entries.push({ id, type, data });
      return id;
    },
  };

  const ext = createPiCodemodeExtension({
    settings: { codemode: { snapshots, baseDir: tmp, telemetry: { enabled: false } } },
    env: {},
  });
  const { controller } = ext(pi);

  const sessionId = `bench-${snapshots}`;
  const ctx: any = {
    cwd: root,
    tools: [],
    sessionManager: {
      getSessionId: () => sessionId,
      getLeafId: () => entries[entries.length - 1]?.id ?? null,
      getBranch: () => [...entries],
      getEntry: (id: string) => entries.find((e) => e.id === id),
    },
    ui: { notify() {} },
    modelRegistry: { getAvailable: () => [], getAll: () => [] },
    executeTool: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
  };

  await controller.resetForBranchOrSession(ctx);
  const cmTool = tools.get("codemode");
  const infos = [...tools.values()].map((t) => ({
    name: t.name,
    description: t.description ?? "",
    parameters: t.parameters,
  }));
  cmTool.prepareLoadout({
    registered: infos,
    declared: infos,
    callable: infos,
    namespaces: [],
    getExposure: () => "direct",
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  });

  const emitTurnEnd = async (toolCallId: string, resultText: string) => {
    const assistId = `asst-${++entrySeq}`;
    entries.push({
      id: assistId,
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: "codemode", arguments: { code: "" } }] },
    });
    const resId = `res-${++entrySeq}`;
    entries.push({
      id: resId,
      type: "message",
      message: { role: "toolResult", toolCallId, toolName: "codemode", content: [{ type: "text", text: resultText }] },
    });
    for (const fn of handlers.get("turn_end") ?? []) {
      await fn({ toolResultEntryIds: [resId], messageEntryId: assistId }, ctx);
    }
  };

  const tFirst0 = performance.now();
  const rFirst = await cmTool.execute("tc-first", { code: "const a = 40; return a + 2;" }, undefined, undefined, ctx);
  const firstExecuteMs = Number((performance.now() - tFirst0).toFixed(2));
  const tFirstTe0 = performance.now();
  await emitTurnEnd("tc-first", rFirst.content[0]?.text ?? "");
  const firstTurnEndMs = Number((performance.now() - tFirstTe0).toFixed(2));

  const warmExecMs: number[] = [];
  const warmTurnEndMs: number[] = [];
  const warmTotalMs: number[] = [];
  for (let i = 0; i < 12; i++) {
    const callId = `tc-w-${i}`;
    const t0 = performance.now();
    const r = await cmTool.execute(callId, { code: `const w_${i} = a + ${i}; return w_${i};` }, undefined, undefined, ctx);
    const execElapsed = performance.now() - t0;
    const tTe0 = performance.now();
    await emitTurnEnd(callId, r.content[0]?.text ?? "");
    const teElapsed = performance.now() - tTe0;
    warmExecMs.push(execElapsed);
    warmTurnEndMs.push(teElapsed);
    warmTotalMs.push(execElapsed + teElapsed);
  }

  // Verify abrupt teardown recovery on snapshots="on"
  let abruptRestoreOk: boolean | null = null;
  if (snapshots === "on") {
    const cId = "tc-closure";
    const rC = await cmTool.execute(
      cId,
      {
        code: `
          const mk = () => { let n = 10; return () => ++n; };
          const fnA = mk();
          const fnB = fnA;
          return fnA();
        `,
      },
      undefined,
      undefined,
      ctx,
    );
    await emitTurnEnd(cId, rC.content[0]?.text ?? "");

    // Simulate process restart with a brand new extension instance reading same storageDir + branch entries
    await controller.shutdown();
    const tools2 = new Map<string, any>();
    const pi2: any = { ...pi, registerTool(t: any) { tools2.set(t.name, t); }, on() {} };
    const { controller: controller2 } = createPiCodemodeExtension({
      settings: { codemode: { snapshots: "on", baseDir: tmp, telemetry: { enabled: false } } },
      env: {},
    })(pi2);
    await controller2.resetForBranchOrSession(ctx);
    const cm2 = tools2.get("codemode");
    cm2.prepareLoadout({
      registered: infos,
      declared: infos,
      callable: infos,
      namespaces: [],
      getExposure: () => "direct",
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    });
    const rAfter = await cm2.execute(
      "tc-after-restart",
      { code: `return JSON.stringify({ same: fnA === fnB, next: fnB(), aVal: a });` },
      undefined,
      undefined,
      ctx,
    );
    await controller2.shutdown();
    const txt = rAfter.content[0]?.text ?? "";
    abruptRestoreOk = txt.includes('"same":true') && txt.includes('"next":12') && txt.includes('"aVal":40');
    if (!abruptRestoreOk) {
      throw new Error(`Abrupt teardown closure restore failed! Got: ${txt}`);
    }
  } else {
    await controller.shutdown();
  }

  rmSync(tmp, { recursive: true, force: true });

  return {
    snapshots,
    firstExecuteMs,
    firstTurnEndMs,
    warmExecuteP50Ms: pct(warmExecMs, 0.5),
    warmExecuteP95Ms: pct(warmExecMs, 0.95),
    warmTurnEndP50Ms: pct(warmTurnEndMs, 0.5),
    warmTurnEndP95Ms: pct(warmTurnEndMs, 0.95),
    warmTotalP50Ms: pct(warmTotalMs, 0.5),
    warmTotalP95Ms: pct(warmTotalMs, 0.95),
    abruptRestoreOk,
  };
}

async function benchPortable() {
  process.env.PI_CODEMODE_PRELUDE_CACHE = "0";
  const samples = 12;
  const body = new VmClient();
  const coldSnapshot = new VmClient();
  const coldPortable = new VmClient();
  const stress = new VmClient();
  const coldStress = new VmClient();
  try {
    let staged: StageSnapshotOptions | undefined;
    const store = {
      async stageSnapshot(options: StageSnapshotOptions) { staged = options; },
    } satisfies Pick<SnapshotStore, "stageSnapshot">;
    const coordinator = new ContinuityCoordinator({
      snapshots: "on", snapshotStore: store as SnapshotStore, env: {},
    });
    const { fingerprints } = await body.ensureStarted();
    const context = { fingerprints, rewriterHash: "bench", branchHelpersHash: "", personalLibHash: "", trustContext: {} };
    const init = await body.runCell({ source: `
      const body=Array.from({length:3000},(_,i)=>({line:i,group:i%70,file:"example/"+i+".txt",ok:i%12===0,info:"abcdefghi".repeat(30)+i}));
      const alias = body[2999];
      return body.length;
    ` });
    if (!init.ok || init.value !== 3000) throw new Error("body setup failed");
    const warmMs: number[] = [];
    for (let i = 0; i <= samples; i++) {
      const r = await body.runCell({ source: `return body[${i}].line;` });
      if (!r.ok || r.value !== i || r.hasUnsettledHostCalls) throw new Error("body sample failed");
      const t = performance.now();
      const checkpoint = await coordinator.prepareCheckpoint({
        vm: body, context, sessionId: "bench", cellCallId: `cell-${i}`, invocationNonce: `sample-${i}`,
        bridgeSealed: true, guestQuiescent: true, memoryStats: r.memoryStats, vars: r.vars ?? [],
      });
      if (checkpoint.kind !== "staged" || checkpoint.dataOnly || staged?.invocationNonce !== `sample-${i}` || !staged.portableDataJson) {
        throw new Error(`Expected heap + portable checkpoint, got ${checkpoint.kind}`);
      }
      if (i > 0) warmMs.push(performance.now() - t);
    }
    await body.dispose();
    const payload = staged!.portableDataJson!;
    const exact = staged!.snapshotBytes ?? gunzipSync(staged!.precompressedBoundGzip!).subarray(32);
    await coldSnapshot.restoreSnapshot(exact);
    await coldPortable.importPortableData(payload);
    for (const vm of [coldSnapshot, coldPortable]) {
      const check = await vm.runCell({ source: `return alias === body[2999] && body.length === 3000 &&
        body.reduce((sum, row, i) => sum + (row.line === i && row.group === i%70 && row.file === "example/"+i+".txt" &&
          row.ok === (i%12===0) && row.info === "abcdefghi".repeat(30)+i ? 1 : 0), 0) === 3000;` });
      if (!check.ok || check.value !== true) throw new Error("cold body graph restore failed");
    }

    const setup = await stress.runCell({ source: `const records=Array.from({length:23000},(_,i)=>({line:i,group:i%40,file:"a/"+i+".txt",ok:i%7!==0,info:"data"+i}));return records.length;` });
    if (!setup.ok || setup.value !== 23000) throw new Error("stress setup failed");
    const t = performance.now();
    const { payloadJson } = await stress.exportPortableData();
    const stressExportMs = performance.now() - t;
    const next = await stress.runCell({ source: "return records.length;" });
    if (!next.ok || next.value !== 23000) throw new Error("stress follow-up failed");
    const { linearMemoryBytes, postGcAllocatedBytes } = next.memoryStats;
    const compact = linearMemoryBytes > 32 * 1024 * 1024 ? await stress.compactVm() : null;
    await stress.dispose();
    await coldStress.importPortableData(payloadJson);
    const recovered = await coldStress.runCell({ source: `return records.length === 23000 &&
      records.every((row, i) => row.line === i && row.group === i%40 && row.file === "a/"+i+".txt" &&
        row.ok === (i%7!==0) && row.info === "data"+i);` });
    if (!recovered.ok || recovered.value !== true) throw new Error("cold stress restore failed");

    return {
      bunVersion: Bun.version, samples, preludeCache: false,
      checkpoint: {
        warmP50Ms: pct(warmMs, 0.5), warmP95Ms: pct(warmMs, 0.95),
        portableBytes: Buffer.byteLength(payload), portableSha256: createHash("sha256").update(payload).digest("hex"), coldIdentityOk: true,
      },
      stress: {
        exportMs: Number(stressExportMs.toFixed(3)), portableBytes: Buffer.byteLength(payloadJson),
        portableSha256: createHash("sha256").update(payloadJson).digest("hex"), coldRestoreOk: true,
        beforeLinearBytes: setup.memoryStats.linearMemoryBytes, linearMemoryBytes, postGcAllocatedBytes,
        compactOutcome: compact ? compact.reason ?? "compacted" : "below_threshold",
      },
    };
  } finally {
    await Promise.all([body, coldSnapshot, coldPortable, stress, coldStress].map((vm) => vm.dispose()));
  }
}

if (process.argv.includes("--portable")) {
  console.log(JSON.stringify(await benchPortable(), null, 2));
  process.exit(0);
}
const checkMode = process.argv.includes("--check");
const srcLines = countSrcLines();
// Measure both uncached (no prelude cache) and cached cold start explicitly
const prevCacheEnv = process.env.PI_CODEMODE_PRELUDE_CACHE;
const cacheDisabledByCaller = prevCacheEnv === "0";
process.env.PI_CODEMODE_PRELUDE_CACHE = "0";
const vmUncached = await benchVmClient();
if (prevCacheEnv === undefined) delete process.env.PI_CODEMODE_PRELUDE_CACHE;
else process.env.PI_CODEMODE_PRELUDE_CACHE = prevCacheEnv;

// Ensure the prelude cache file is populated before measuring the cached cold-start sample.
if (!cacheDisabledByCaller) {
  const primer = new VmClient();
  await primer.ensureStarted();
  await primer.dispose();
}
const vm = await benchVmClient();
const extOff = await benchExtension("off");
const extOn = await benchExtension("on");

const gateFailures: string[] = [];
if (checkMode) {
  if (extOn.warmTotalP50Ms > 30) gateFailures.push(`extOn.warmTotalP50Ms=${extOn.warmTotalP50Ms} > 30ms`);
  if (extOn.warmExecuteP50Ms > 25) gateFailures.push(`extOn.warmExecuteP50Ms=${extOn.warmExecuteP50Ms} > 25ms`);
  if (extOn.warmTurnEndP50Ms > 10) gateFailures.push(`extOn.warmTurnEndP50Ms=${extOn.warmTurnEndP50Ms} > 10ms`);
  if (extOff.warmExecuteP50Ms > 5) gateFailures.push(`extOff.warmExecuteP50Ms=${extOff.warmExecuteP50Ms} > 5ms`);
  if (vm.coldStartMs > 70) gateFailures.push(`vm.coldStartMs=${vm.coldStartMs} > 70ms`);
  if (!vm.closureRestoredOk || !extOn.abruptRestoreOk) gateFailures.push("closure restore invariant failed");
}

const result = {
  bunVersion: Bun.version,
  srcLines,
  vmUncachedColdMs: vmUncached.coldStartMs,
  vm,
  extOff,
  extOn,
  ...(checkMode ? { gatePassed: gateFailures.length === 0, gateFailures } : {}),
};

if (jsonMode) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log("=== pi-codemode bench-gate ===");
  console.log(`src/: ${srcLines.files} files, ${srcLines.totalLines} total lines (${srcLines.nonEmptyLines} non-empty)`);
  console.log(`VmClient: cold(cached)=${vm.coldStartMs}ms, cold(uncached)=${vmUncached.coldStartMs}ms (jitWarmup=${vm.jitWarmupMs}ms), warmP50=${vm.warmCellP50Ms}ms, bridge100=${vm.bridge100Ms}ms, exportSnap=${vm.exportSnapMs}ms, restore=${vm.restoreColdPlusSnapMs}ms`);
  console.log(`Extension (snapshots=off): first=${extOff.firstExecuteMs}ms, warmExecP50=${extOff.warmExecuteP50Ms}ms, warmTotalP50=${extOff.warmTotalP50Ms}ms`);
  console.log(`Extension (snapshots=on):  first=${extOn.firstExecuteMs}ms (+turnEnd ${extOn.firstTurnEndMs}ms), warmExecP50=${extOn.warmExecuteP50Ms}ms, warmTurnEndP50=${extOn.warmTurnEndP50Ms}ms, warmTotalP50=${extOn.warmTotalP50Ms}ms, abruptRestoreOk=${extOn.abruptRestoreOk}`);
}
if (checkMode && gateFailures.length > 0) {
  console.error("BENCH GATE FAILED:", gateFailures.join("; "));
  process.exit(1);
}