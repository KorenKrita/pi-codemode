import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { resolveAgentDir } from "../agent-dir.ts";
import { parentPort, workerData } from "node:worker_threads";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Deferred, JSValueHandle, QuickJS as QuickJSType, QuickJSOptions } from "quickjs-wasi";
import type { BindingKind, CellSourceMap } from "../source/index.ts";
import { validatePureFunctionSource } from "../continuity/keep-ast.ts";
import { PRELUDE_HASH, PRELUDE_SOURCE } from "./bootstrap-code.ts";
import {
  CTRL_CANCEL_SEQ_SLOT,
  CTRL_CANCEL_SLOT,
  CTRL_INTERRUPT_REASON_SLOT,
  CTRL_SEAL_SLOT,
  INTERRUPT_CANCELLED,
  INTERRUPT_CPU_BUDGET,
  INTERRUPT_NONE,
  type CellOutputEvent,
  type HostBridgeCallLocation,
  type SnapshotExportTimings,
  type VarSummary,
  type VmArtifactFingerprints,
  type VmMemoryStats,
  type WorkerCommand,
  type WorkerEvent,
} from "./protocol.ts";

// Anchor quickjs-wasi resolution strictly to pi-codemode's own package tree (3.7.0).
const localRequire = createRequire(import.meta.url);
const qjsPkgJsonPath = localRequire.resolve("quickjs-wasi/package.json");
const qjsDir = dirname(qjsPkgJsonPath);
const qjsPkg = JSON.parse(readFileSync(qjsPkgJsonPath, "utf8")) as { version: string };
const qjsMod = (await import(join(qjsDir, "dist/index.js"))) as typeof import("quickjs-wasi");
const { QuickJS, EvalFlags } = qjsMod;

const WASM_BYTES = readFileSync(join(qjsDir, "quickjs.wasm"));
const EXTENSION_NAMES = ["url", "encoding", "structured-clone", "crypto"] as const;
const HARD_LINEAR_CAP_BYTES = 64 * 1024 * 1024;
const BLOAT_LINEAR_THRESHOLD_BYTES = 48 * 1024 * 1024;
const BLOAT_LIVE_THRESHOLD_BYTES = 2 * 1024 * 1024;
const BLOAT_MIN_DROP_BYTES = 32 * 1024 * 1024;
const COMPACT_MAX_LIVE_BYTES = 48 * 1024 * 1024;
const COMPACT_DEFAULT_EXPORT_MAX_BYTES = 48 * 1024 * 1024;
const DEFAULT_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const MICROTASK_BATCH_LIMIT = 256;

const sha256Hex = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

type LoadedExtension = NonNullable<QuickJSOptions["extensions"]>[number];

function loadExtensions(): { extensions: LoadedExtension[]; hashes: Record<string, string> } {
  const extensions: LoadedExtension[] = [];
  const hashes: Record<string, string> = {};
  for (const name of EXTENSION_NAMES) {
    const soBytes = readFileSync(join(qjsDir, "extensions", name, `${name}.so`));
    hashes[name] = sha256Hex(soBytes);
    if (name === "crypto") {
      extensions.push({
        name,
        wasm: soBytes,
        wasi: (memory: WebAssembly.Memory) => ({
          random_get(bufPtr: number, bufLen: number): number {
            crypto.getRandomValues(new Uint8Array(memory.buffer, bufPtr, bufLen));
            return 0;
          },
        }),
      });
    } else {
      extensions.push({ name, wasm: soBytes });
    }
  }
  return { extensions, hashes };
}

const { extensions: LOADED_EXTENSIONS, hashes: EXTENSION_HASHES } = loadExtensions();
const WASM_HASH = sha256Hex(WASM_BYTES);

const port = parentPort;
if (!port) {
  throw new Error("vm-worker.ts must run inside a Worker thread");
}

const ctrl = new Int32Array((workerData as { ctrlSab: SharedArrayBuffer }).ctrlSab);

let vm: QuickJSType | null = null;
let fingerprints: VmArtifactFingerprints | null = null;
let peakAllocatedBytes = 0;
let cachedAllToolsJson = "[]";
let currentMemoryLimitBytes = DEFAULT_MEMORY_LIMIT_BYTES;
let lastAdapterGlobalsSpecJson: string | null = null;
let lastSampledMemoryStats: VmMemoryStats | null = null;
let lastSampledVars: VarSummary[] | null = null;
let guestDirtySinceLastSample = true;
let prevCellHadRawBlocks = false;

function readMetaSafe(targetVm: QuickJSType): Record<string, BindingKind> | undefined {
  try {
    return JSON.parse(
      targetVm.evalCode("globalThis.__cm_meta_json()").consume((h) => h.toString()),
    ) as Record<string, BindingKind>;
  } catch {
    return undefined;
  }
}

function readVarsSafe(targetVm: QuickJSType): VarSummary[] | undefined {
  try {
    const v = readVars(targetVm);
    lastSampledVars = v;
    return v;
  } catch {
    return undefined;
  }
}

function readPortableDataSafe(targetVm: QuickJSType, maxBytes = 4 * 1024 * 1024): string | undefined {
  try {
    return targetVm
      .evalCode(`globalThis.__cm_export_portable_json(${Math.max(1024, Math.trunc(maxBytes))})`)
      .consume((h) => h.toString());
  } catch {
    return undefined;
  }
}

function sampleMemoryStatsTracked(targetVm: QuickJSType): VmMemoryStats {
  const stats = sampleMemoryStats(targetVm);
  lastSampledMemoryStats = stats;
  guestDirtySinceLastSample = false;
  return stats;
}

function compressGzipL1(buf: Uint8Array): Buffer {
  if (typeof Bun !== "undefined" && typeof Bun.gzipSync === "function") {
    const view: Uint8Array<ArrayBuffer> = buf.buffer instanceof ArrayBuffer
      ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      : new Uint8Array(buf);
    return Buffer.from(Bun.gzipSync(view, { level: 1 }));
  }
  return gzipSync(buf, { level: 1 });
}

function decompressGzip(buf: Uint8Array): Uint8Array {
  if (typeof Bun !== "undefined" && typeof Bun.gunzipSync === "function") {
    const view: Uint8Array<ArrayBuffer> = buf.buffer instanceof ArrayBuffer
      ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      : new Uint8Array(buf);
    return Bun.gunzipSync(view);
  }
  return gunzipSync(buf);
}

function getPreludeCachePath(): string | null {
  if (process.env.PI_CODEMODE_PRELUDE_CACHE === "0") return null;
  if (process.platform === "win32") return null;
  const agentDir = resolveAgentDir(process.env);
  const key = createHash("sha256")
    .update(JSON.stringify([qjsPkg.version, WASM_HASH, EXTENSION_HASHES, PRELUDE_HASH]))
    .digest("hex")
    .slice(0, 24);
  return join(agentDir, "codemode", "cache", `prelude-${key}.snap.gz`);
}

const PRELUDE_CACHE_FILE_RE = /^prelude-[a-f0-9]{24}\.snap\.gz$/;
let stalePreludeCachesPruned = false;

function pruneStalePreludeCaches(cachePath: string): void {
  const cacheDir = dirname(cachePath);
  const keepName = basename(cachePath);
  try {
    const dirSt = lstatSync(cacheDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return;
    for (const ent of readdirSync(cacheDir, { withFileTypes: true })) {
      if (ent.name === keepName) continue;
      if (!PRELUDE_CACHE_FILE_RE.test(ent.name)) continue;
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      try {
        unlinkSync(join(cacheDir, ent.name));
      } catch {
        // Best-effort cleanup: ignore concurrent removals.
      }
    }
    stalePreludeCachesPruned = true;
  } catch {
    // Non-fatal: cache cleanup must never block VM startup.
  }
}

function tryReadVerifiedPreludeCache(cachePath: string): Uint8Array | null {
  try {
    const raw = readFileSync(cachePath);
    if (raw.byteLength <= 32) return null;
    const storedHash = raw.subarray(0, 32);
    const payload = raw.subarray(32);
    const actualHash = createHash("sha256").update(payload).digest();
    if (!storedHash.equals(actualHash)) return null;
    const snap = decompressGzip(payload);
    if (!stalePreludeCachesPruned) {
      pruneStalePreludeCaches(cachePath);
    }
    return snap;
  } catch {
    return null;
  }
}

function tryWriteVerifiedPreludeCache(cachePath: string, snapBytes: Uint8Array): void {
  const cacheDir = dirname(cachePath);
  let tmpPath = "";
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const gz = compressGzipL1(snapBytes);
    const digest = createHash("sha256").update(gz).digest();
    const out = Buffer.concat([digest, gz]);
    tmpPath = join(cacheDir, `.tmp-prelude-${process.pid}-${randomBytes(6).toString("hex")}`);
    writeFileSync(tmpPath, out, { mode: 0o600 });
    renameSync(tmpPath, cachePath);
    pruneStalePreludeCaches(cachePath);
  } catch {
    if (tmpPath) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
}
// Active cell state
interface ActiveCell {
  reqId: string;
  cellFilename: string;
  cellSeq?: number;
  wrappedSource: string;
  sourceMap?: CellSourceMap;
  declaredNames: string[];
  promiseHandle: JSValueHandle;
  pendingCalls: Map<string, Deferred>;
  pendingCallStacks: Map<string, string>;
  awaitingTerminalSealCallId?: string;
  outputs: CellOutputEvent[];
  barrierOutputIndex?: number;
  barrierCleared?: boolean;
  cpuBudgetMs: number;
  cpuUsedMs: number;
  sliceStartMs: number;
  interruptTriggered: boolean;
  pumpFatalError: string | null;
  settled: boolean;
}

let activeCell: ActiveCell | null = null;
const workerInstanceId = randomBytes(4).toString("hex");
let nextCallSeq = 1;
let nextCellSeq = 1;
let lastCellHadUnsettledHostCalls = false;
let activeTerminalCallKeys = new Set<string>(["keep_save"]);
let activeTerminalToolNames = new Set<string>();
let activeAdapterGlobalNames = new Set<string>();

function post(event: WorkerEvent): void {
  port!.postMessage(event);
}

function respond(reqId: string, ok: boolean, payload?: unknown, error?: string): void {
  post({ type: "response", reqId, ok, payload, error });
}

function isCellCancelled(cell: ActiveCell | null): boolean {
  if (Atomics.load(ctrl, CTRL_CANCEL_SLOT) !== 0) return true;
  if (cell?.cellSeq !== undefined && Atomics.load(ctrl, CTRL_CANCEL_SEQ_SLOT) === cell.cellSeq) return true;
  return false;
}

function createInterruptHandler(): () => boolean {
  return () => {
    if (Atomics.load(ctrl, CTRL_SEAL_SLOT) !== 0) {
      return true;
    }
    if (isCellCancelled(activeCell)) {
      if (activeCell) activeCell.interruptTriggered = true;
      Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_CANCELLED);
      return true;
    }
    if (activeCell && activeCell.cpuBudgetMs > 0) {
      const elapsedSlice = performance.now() - activeCell.sliceStartMs;
      if (activeCell.cpuUsedMs + elapsedSlice >= activeCell.cpuBudgetMs) {
        activeCell.interruptTriggered = true;
        Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_CPU_BUDGET);
        return true;
      }
    }
    return false;
  };
}

function readMutatedImportsSafe(targetVm: QuickJSType): string[] {
  try {
    const parsed = targetVm
      .evalCode(
        '(() => { const fn = globalThis.__cellMutatedImports; return typeof fn === "function" ? fn() : []; })()',
      )
      .consume((h) => targetVm.dump(h));
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function collectDiscardedBindings(targetVm: QuickJSType, declaredNames: readonly string[]): string[] {
  const mutated = readMutatedImportsSafe(targetVm);
  if (mutated.length === 0) return [...declaredNames];
  const out = [...declaredNames];
  const seen = new Set(out);
  for (const name of mutated) {
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function invokeCellPublish(
  targetVm: QuickJSType,
  declaredNames: readonly string[],
  checkPreserved = false,
): { publishedBindings: string[]; discardedBindings: string[]; hasPreservedPostBindings?: boolean } {
  try {
    // Dump directly from QuickJS host API (bypasses guest JSON.stringify / Array.prototype.toJSON tampering).
    const parsed = targetVm
      .evalCode(
        `(() => { const fn = globalThis.__cellPublish; delete globalThis.__cellPublish; delete globalThis.__cellMutatedImports; delete globalThis.__cellSnapshotPreBarrier; const out = typeof fn === "function" ? fn() : []; ${checkPreserved ? "const hasPost = globalThis.__cm_has_preserved_post_bindings?.() === true;" : ""} globalThis.__cm_end_cell(); return ${checkPreserved ? "[out, hasPost]" : "out"}; })()`,
      )
      .consume((h) => targetVm.dump(h));
    const [names, hasPreservedPostBindings] = checkPreserved && Array.isArray(parsed) ? parsed : [parsed, false];
    const published = Array.isArray(names)
      ? names.filter((x: unknown): x is string => typeof x === "string")
      : [];
    const pubSet = new Set(published);
    const discarded = declaredNames.filter((n) => !pubSet.has(n));
    return { publishedBindings: published, discardedBindings: discarded, hasPreservedPostBindings: hasPreservedPostBindings === true };
  } catch {
    safeDeletePublish(targetVm);
    return { publishedBindings: [], discardedBindings: [...declaredNames] };
  }
}

function measureMemoryStatsRaw(
  targetVm: QuickJSType,
  currentPeak: number,
): { stats: VmMemoryStats; nextPeak: number } {
  const preGc = targetVm.getAllocatedSize();
  const nextPeak = preGc > currentPeak ? preGc : currentPeak;
  targetVm.runGC();
  const postGc = targetVm.getAllocatedSize();
  const linearMemoryBytes = targetVm._getMemory().buffer.byteLength;
  const exceedsHardCap = linearMemoryBytes > HARD_LINEAR_CAP_BYTES;
  const bloatDetected =
    linearMemoryBytes > BLOAT_LINEAR_THRESHOLD_BYTES &&
    nextPeak - postGc >= BLOAT_MIN_DROP_BYTES &&
    postGc < BLOAT_LIVE_THRESHOLD_BYTES;
  return {
    nextPeak,
    stats: {
      allocatedBytes: preGc,
      linearMemoryBytes,
      peakAllocatedBytes: nextPeak,
      postGcAllocatedBytes: postGc,
      bloatDetected,
      exceedsHardCap,
    },
  };
}

function sampleMemoryStats(targetVm: QuickJSType): VmMemoryStats {
  const { stats, nextPeak } = measureMemoryStatsRaw(targetVm, peakAllocatedBytes);
  peakAllocatedBytes = nextPeak;
  return stats;
}

async function ensureBasePreludeSnapshot(memoryLimitBytes: number): Promise<Uint8Array> {
  const cachePath = getPreludeCachePath();
  const fromDisk = cachePath ? tryReadVerifiedPreludeCache(cachePath) : null;
  if (fromDisk) {
    return fromDisk;
  }
  const tmpVm = await QuickJS.create({
    wasm: WASM_BYTES,
    extensions: LOADED_EXTENSIONS,
    memoryLimit: memoryLimitBytes,
    interruptHandler: createInterruptHandler(),
  });
  try {
    registerHostCallbacks(tmpVm, false);
    tmpVm.evalCode(PRELUDE_SOURCE, "bootstrap.js", EvalFlags.TYPE_GLOBAL).dispose();
    const snapBytes = QuickJS.serializeSnapshot(tmpVm.snapshot());
    if (cachePath) {
      try {
        tryWriteVerifiedPreludeCache(cachePath, snapBytes);
      } catch {
        // Non-fatal cache write failure.
      }
    }
    return snapBytes;
  } finally {
    tmpVm.dispose();
  }
}

function readVars(targetVm: QuickJSType): VarSummary[] {
  return JSON.parse(
    targetVm.evalCode("globalThis.__cm_vars_json()").consume((h) => h.toString()),
  ) as VarSummary[];
}

function registerHostCallbacks(targetVm: QuickJSType, isRestore: boolean): void {
  const hostCallHandler = (
    opHandle?: JSValueHandle,
    argsJsonHandle?: JSValueHandle,
    callStackHandle?: JSValueHandle,
    hostReqIdHandle?: JSValueHandle,
  ) => {
    // Strictly extract all handles synchronously before returning.
    const op = opHandle ? opHandle.toString() : "";
    const argsJson = argsJsonHandle ? argsJsonHandle.toString() : "[]";
    const callStack = callStackHandle ? callStackHandle.toString() : "";
    const rawHostReqId = hostReqIdHandle ? targetVm.dump(hostReqIdHandle) : undefined;
    const hostReqId = typeof rawHostReqId === "number" && Number.isFinite(rawHostReqId) ? rawHostReqId : undefined;

    if (!activeCell || activeCell.settled || Atomics.load(ctrl, CTRL_CANCEL_SLOT) !== 0 || Atomics.load(ctrl, CTRL_SEAL_SLOT) !== 0) {
      throw new Error("Cell admission closed: cannot start new host call");
    }

    const location = extractCellLocationParts(
      callStack,
      activeCell.wrappedSource,
      activeCell.sourceMap,
      activeCell.cellFilename,
    );

    let isConfirmedTerminal = op === "keep_save";
    if (!isConfirmedTerminal && (op === "ask" || op === "advisor")) {
      isConfirmedTerminal = activeTerminalCallKeys.has(op);
    } else if (!isConfirmedTerminal && (op === "adapter_call" || op === "tool")) {
      try {
        const parsedArgs = JSON.parse(argsJson) as unknown[];
        const target = typeof parsedArgs[0] === "string" ? parsedArgs[0] : "";
        if (op === "adapter_call") {
          isConfirmedTerminal = activeTerminalCallKeys.has(target);
        } else {
          isConfirmedTerminal = activeTerminalToolNames.has(target);
        }
      } catch {
        // Ignore malformed argsJson; host handles validation.
      }
    }

    // NEVER pass a native Promise to hostToHandle(): create an explicit Deferred so
    // resolution NEVER auto-drains executePendingJobs() (SPEC §2.3).
    const deferred = targetVm.newPromise();
    const callId = `c${nextCallSeq++}`;
    activeCell.pendingCalls.set(callId, deferred);
    if (callStack) activeCell.pendingCallStacks.set(callId, callStack);
    let sealedNow = false;
    if (isConfirmedTerminal && !activeCell.awaitingTerminalSealCallId) {
      activeCell.awaitingTerminalSealCallId = callId;
      Atomics.store(ctrl, CTRL_SEAL_SLOT, 1);
      sealedNow = true;
    }
    post({
      type: "host_call",
      callId,
      op,
      argsJson,
      ...(hostReqId !== undefined ? { hostReqId } : {}),
      ...(location ? { location } : {}),
    });
    return sealedNow ? targetVm.null : deferred.handle;
  };

  const hostSyncHandler = (kindHandle?: JSValueHandle, payloadJsonHandle?: JSValueHandle) => {
    const kind = kindHandle ? kindHandle.toString() : "";
    const payloadJson = payloadJsonHandle ? payloadJsonHandle.toString() : "{}";
    if (kind === "all_tools") {
      return targetVm.newString(cachedAllToolsJson);
    }
    if (activeCell && (kind === "text" || kind === "console")) {
      const parsed = JSON.parse(payloadJson) as { text?: string; level?: "log" | "warn" | "error" | "info"; upstreamTruncated?: boolean };
      const evt: CellOutputEvent =
        kind === "text"
          ? { kind: "text", text: String(parsed.text ?? ""), ...(typeof parsed.upstreamTruncated === "boolean" ? { upstreamTruncated: parsed.upstreamTruncated } : {}) }
          : { kind: "console", level: parsed.level ?? "log", text: String(parsed.text ?? "") };
      activeCell.outputs.push(evt);
      post({ type: "output", event: evt });
    }
    if (kind === "forget") {
      try {
        const parsed = JSON.parse(payloadJson) as { name?: string; all?: boolean; includeKept?: boolean };
        if (parsed.all === true) {
          post({
            type: "forget_notice",
            name: "*",
            all: true,
            ...(typeof parsed.includeKept === "boolean" ? { includeKept: parsed.includeKept } : {}),
          });
        } else if (typeof parsed.name === "string" && parsed.name) {
          post({
            type: "forget_notice",
            name: parsed.name,
            all: false,
          });
        }
      } catch {
        // Ignore malformed forget payload.
      }
      return targetVm.undefined;
    }
    return targetVm.undefined;
  };

  const compileKeptHandler = (nameHandle: JSValueHandle, srcHandle: JSValueHandle) => {
    const helperName = targetVm.dump(nameHandle);
    const src = targetVm.dump(srcHandle);
    const safeName = typeof helperName === "string" && helperName ? helperName : "helper";
    const fnSource = typeof src === "string" ? src : "";
    return targetVm.evalCode(`(${fnSource})`, `kept:${safeName}.js`, EvalFlags.TYPE_GLOBAL);
  };

  const compilePureHandler = (
    srcHandle?: JSValueHandle,
    nameHandle?: JSValueHandle,
    selfNameHandle?: JSValueHandle,
    depNamesHandle?: JSValueHandle,
  ) => {
    const rawSrc = srcHandle ? targetVm.dump(srcHandle) : "";
    const rawName = nameHandle ? targetVm.dump(nameHandle) : "";
    const rawSelf = selfNameHandle ? targetVm.dump(selfNameHandle) : "";
    const rawDeps = depNamesHandle ? targetVm.dump(depNamesHandle) : undefined;
    const fnSource = typeof rawSrc === "string" ? rawSrc : "";
    const safeName = typeof rawName === "string" && rawName ? rawName : "pure";
    const selfName = typeof rawSelf === "string" ? rawSelf : "";
    const depNames = rawDeps === undefined ? undefined : Array.isArray(rawDeps) ? rawDeps : [null];
    const validated = validatePureFunctionSource(
      fnSource,
      selfName,
      activeAdapterGlobalNames,
      depNames as readonly string[] | undefined,
    );
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    if (validated.depNames.length > 0) {
      const decls = validated.depNames.join(", ");
      const assigns = validated.depNames.map((n, idx) => `${n} = __cm_v[${idx}];`).join(" ");
      const fnExpr = validated.selfName
        ? `const ${validated.selfName} = (\n${validated.canonicalSource}\n); return [${validated.selfName}, (__cm_v) => { if (__cm_b) return; __cm_b = true; ${assigns} }];`
        : `return [(\n${validated.canonicalSource}\n), (__cm_v) => { if (__cm_b) return; __cm_b = true; ${assigns} }];`;
      const compiledCode = `"use strict"; (() => { let ${decls}; let __cm_b = false; ${fnExpr} })()`;
      return targetVm.evalCode(compiledCode, `pure:${safeName}.js`, EvalFlags.TYPE_GLOBAL);
    }
    const compiledCode = validated.selfName
      ? `"use strict"; (() => { const ${validated.selfName} = (\n${validated.canonicalSource}\n); return ${validated.selfName}; })()`
      : `"use strict"; (\n${validated.canonicalSource}\n)`;
    return targetVm.evalCode(compiledCode, `pure:${safeName}.js`, EvalFlags.TYPE_GLOBAL);
  };

  const taHasExtraKeysHandler = (valHandle?: JSValueHandle, lenHandle?: JSValueHandle) => {
    if (!valHandle || !lenHandle) return targetVm.true;
    const expectedLen = targetVm.dump(lenHandle);
    if (typeof expectedLen !== "number" || !Number.isInteger(expectedLen) || expectedLen < 0) {
      return targetVm.true;
    }
    const exp = targetVm._getExports() as unknown as Record<string, unknown>;
    const getOwnPropNames = exp.JS_GetOwnPropertyNames as
      | ((ctx: number, ptabPtr: number, plenPtr: number, val: bigint, flags: number) => number)
      | undefined;
    const freePropEnum = exp.JS_FreePropertyEnum as
      | ((ctx: number, ptab: number, plen: number) => void)
      | undefined;
    const getCtxPtr = exp.qjs_get_context_ptr as (() => number) | undefined;
    const wasmMalloc = exp.wasm_malloc as ((bytes: number) => number) | undefined;
    const wasmFree = exp.wasm_free as ((ptr: number) => void) | undefined;
    if (!getOwnPropNames || !freePropEnum || !getCtxPtr || !wasmMalloc || !wasmFree) {
      return targetVm.true;
    }
    const valPtr = (valHandle as unknown as { ptr?: number }).ptr;
    if (typeof valPtr !== "number") return targetVm.true;
    const outBuf = wasmMalloc(8);
    if (!outBuf) return targetVm.true;
    try {
      const dv = new DataView(targetVm._getMemory().buffer);
      const val64 = dv.getBigUint64(valPtr, true);
      const cPtr = getCtxPtr();
      // JS_GPN_STRING_MASK (1) | JS_GPN_SYMBOL_MASK (2) — counts own keys in C without materializing JS strings.
      const rc = getOwnPropNames(cPtr, outBuf, outBuf + 4, val64, 3);
      if (rc !== 0) return targetVm.true;
      const dvAfter = new DataView(targetVm._getMemory().buffer);
      const ptab = dvAfter.getUint32(outBuf, true);
      const plen = dvAfter.getUint32(outBuf + 4, true);
      if (ptab !== 0) freePropEnum(cPtr, ptab, plen);
      return plen !== expectedLen ? targetVm.true : targetVm.false;
    } catch {
      return targetVm.true;
    } finally {
      wasmFree(outBuf);
    }
  };

  if (isRestore) {
    targetVm.registerHostCallback("__cm_host_call", hostCallHandler);
    targetVm.registerHostCallback("__cm_host_sync", hostSyncHandler);
    targetVm.registerHostCallback("__cm_compile_kept", compileKeptHandler);
    targetVm.registerHostCallback("__cm_compile_pure", compilePureHandler);
    targetVm.registerHostCallback("__cm_ta_has_extra_keys", taHasExtraKeysHandler);
  } else {
    const hAsync = targetVm.newFunction("__cm_host_call", hostCallHandler);
    const hSync = targetVm.newFunction("__cm_host_sync", hostSyncHandler);
    const hKeep = targetVm.newFunction("__cm_compile_kept", compileKeptHandler);
    const hPure = targetVm.newFunction("__cm_compile_pure", compilePureHandler);
    const hTaKeys = targetVm.newFunction("__cm_ta_has_extra_keys", taHasExtraKeysHandler);
    try {
      targetVm.setProp(targetVm.global, "__cm_host_call", hAsync);
      targetVm.setProp(targetVm.global, "__cm_host_sync", hSync);
      targetVm.setProp(targetVm.global, "__cm_compile_kept", hKeep);
      targetVm.setProp(targetVm.global, "__cm_compile_pure", hPure);
      targetVm.setProp(targetVm.global, "__cm_ta_has_extra_keys", hTaKeys);
      targetVm
        .evalCode(`
          Object.defineProperty(globalThis, "__cm_host_call", { writable: false, configurable: false, enumerable: false });
          Object.defineProperty(globalThis, "__cm_host_sync", { writable: false, configurable: false, enumerable: false });
          Object.defineProperty(globalThis, "__cm_compile_kept", { writable: false, configurable: false, enumerable: false });
          Object.defineProperty(globalThis, "__cm_compile_pure", { writable: false, configurable: false, enumerable: false });
          Object.defineProperty(globalThis, "__cm_ta_has_extra_keys", { writable: false, configurable: false, enumerable: false });
        `)
        .dispose();
    } finally {
      hAsync.dispose();
      hSync.dispose();
      hKeep.dispose();
      hPure.dispose();
      hTaKeys.dispose();
    }
  }
}

function readPendingExceptionMessage(targetVm: QuickJSType, excPtr: number): { message: string; uncatchable: boolean } {
  const exp = targetVm._getExports();
  const uncatchable = exp.qjs_is_uncatchable_error(excPtr) !== 0;
  let message = uncatchable ? "out of memory" : "Unknown guest exception";
  const strPtr = exp.qjs_get_string(excPtr);
  if (strPtr !== 0) {
    try {
      const text = targetVm._readCString(strPtr);
      if (text) message = text;
    } finally {
      exp.qjs_free_cstring(strPtr);
    }
  }
  return { message, uncatchable };
}

/**
 * Bounded single-step microtask pump using `vm._getExports()` (SPEC §2.3).
 * Catches both direct-await OOM and tail-reaction OOM cleanly without letting
 * quickjs-wasi misclassify uncatchable OOM as an interrupt.
 */
function pumpMicrotasks(targetVm: QuickJSType, cell: ActiveCell): void {
  const exp = targetVm._getExports();
  cell.sliceStartMs = performance.now();
  let steps = 0;

  try {
    while (exp.qjs_is_job_pending()) {
      if (Atomics.load(ctrl, CTRL_SEAL_SLOT) !== 0) {
        return;
      }
      if (isCellCancelled(cell)) {
        cell.interruptTriggered = true;
        Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_CANCELLED);
        return;
      }
      if (cell.cpuBudgetMs > 0) {
        const used = cell.cpuUsedMs + (performance.now() - cell.sliceStartMs);
        if (used >= cell.cpuBudgetMs) {
          cell.interruptTriggered = true;
          Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_CPU_BUDGET);
          return;
        }
      }

      const rc = exp.qjs_execute_pending_job();
      steps++;
      if (rc < 0) {
        const excPtr = exp.qjs_get_exception();
        try {
          const { message, uncatchable } = readPendingExceptionMessage(targetVm, excPtr);
          if (uncatchable && Atomics.load(ctrl, CTRL_SEAL_SLOT) !== 0) {
            return;
          }
          if (uncatchable && !cell.interruptTriggered) {
            // Uncatchable error NOT requested by our interruptHandler -> fatal OOM.
            cell.pumpFatalError = message || "out of memory";
            return;
          }
          if (uncatchable && cell.interruptTriggered) {
            return;
          }
          cell.pumpFatalError = message;
          return;
        } finally {
          exp.qjs_free_value(excPtr);
        }
      }

      if (steps >= MICROTASK_BATCH_LIMIT) {
        // Yield checkpoint: check budget and keep looping synchronously if still within budget.
        steps = 0;
        const now = performance.now();
        cell.cpuUsedMs += now - cell.sliceStartMs;
        cell.sliceStartMs = now;
      }
    }
  } finally {
    cell.cpuUsedMs += performance.now() - cell.sliceStartMs;
  }
}

function clearPendingCellHandles(cell: ActiveCell): void {
  for (const def of cell.pendingCalls.values()) {
    try {
      def.handle.dispose();
    } catch {
      // Ignore already-disposed handles on fatal teardown.
    }
  }
  cell.pendingCalls.clear();
  cell.pendingCallStacks.clear();
  try {
    cell.promiseHandle.dispose();
  } catch {
    // Ignore already-disposed handle.
  }
}

function mapGeneratedOffsetToUserLoc(
  genOffset: number,
  sourceMap: CellSourceMap,
): { line: number; column: number } | null {
  const { segments, userLineStarts } = sourceMap;
  if (segments.length === 0 || userLineStarts.length === 0) return null;
  let lo = 0;
  let hi = segments.length - 1;
  let matched = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid]!;
    if (genOffset < seg.genStart) {
      hi = mid - 1;
    } else if (genOffset >= seg.genEnd) {
      lo = mid + 1;
    } else {
      matched = mid;
      break;
    }
  }
  let origOffset: number;
  if (matched >= 0) {
    const seg = segments[matched]!;
    origOffset = seg.origEnd > seg.origStart
      ? seg.origStart + Math.min(genOffset - seg.genStart, seg.origEnd - seg.origStart - 1)
      : seg.origStart;
  } else if (hi >= 0) {
    origOffset = segments[hi]!.origEnd;
  } else {
    origOffset = segments[0]!.origStart;
  }
  let lineIdx = 0;
  let lLo = 0;
  let lHi = userLineStarts.length - 1;
  while (lLo <= lHi) {
    const mid = (lLo + lHi) >> 1;
    if (userLineStarts[mid]! <= origOffset) {
      lineIdx = mid;
      lLo = mid + 1;
    } else {
      lHi = mid - 1;
    }
  }
  return { line: lineIdx + 1, column: origOffset - userLineStarts[lineIdx]! + 1 };
}

function lineStartOffsetInSource(source: string, oneBasedLine: number): { start: number; lineText: string } | null {
  let line = 1;
  let i = 0;
  while (line < oneBasedLine && i < source.length) {
    const ch = source.charCodeAt(i);
    if (ch === 13) {
      i += source.charCodeAt(i + 1) === 10 ? 2 : 1;
      line++;
    } else if (ch === 10 || ch === 0x2028 || ch === 0x2029) {
      i++;
      line++;
    } else {
      i++;
    }
  }
  if (line !== oneBasedLine) return null;
  let end = i;
  while (end < source.length) {
    const ch = source.charCodeAt(end);
    if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) break;
    end++;
  }
  return { start: i, lineText: source.slice(i, end) };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractCellLocationParts(
  stackText: string | undefined,
  wrappedSource: string,
  sourceMap?: CellSourceMap,
  cellFilename = "cell.js",
): HostBridgeCallLocation | null {
  if (!stackText) return null;
  const cellRe = new RegExp(`\\b${escapeRegExp(cellFilename)}:(\\d+)(?::(\\d+))?`);
  const m = cellRe.exec(stackText);
  if (m) {
    const stackLine = Number(m[1]);
    const lineInfo = lineStartOffsetInSource(wrappedSource, stackLine);
    let column = 1;
    if (m[2] && lineInfo) {
      const byteColumn = Number(m[2]);
      let bytes = 1;
      let col = 1;
      for (const ch of lineInfo.lineText) {
        if (bytes >= byteColumn) break;
        bytes += Buffer.byteLength(ch);
        col += ch.length;
      }
      column = col;
    }
    if (sourceMap && lineInfo) {
      const genOffset = lineInfo.start + (column - 1);
      const mapped = mapGeneratedOffsetToUserLoc(genOffset, sourceMap);
      if (mapped) {
        return { filename: "cell.js", line: mapped.line, column: mapped.column };
      }
    }
    return { filename: "cell.js", line: Math.max(1, stackLine - 1), column };
  }
  const kept = /\bkept:([^:\n)]+)\.js:(\d+)(?::(\d+))?/.exec(stackText);
  if (kept) {
    return {
      filename: `kept:${kept[1]}.js`,
      line: Number(kept[2]),
      column: kept[3] ? Number(kept[3]) : 1,
    };
  }
  return null;
}

function extractCellLocation(
  stackText: string | undefined,
  wrappedSource: string,
  sourceMap?: CellSourceMap,
  cellFilename = "cell.js",
): string | null {
  if (!stackText) return null;
  const kept = /\bkept:([^:\n)]+)\.js:(\d+)(?::(\d+))?/.exec(stackText);
  const keptLoc = kept ? `kept helper ${kept[1]} line ${kept[2]}${kept[3] ? `:${kept[3]}` : ""}` : null;
  const cellRe = new RegExp(`\\b${escapeRegExp(cellFilename)}:(\\d+)(?::(\\d+))?`);
  const m = cellRe.exec(stackText);
  if (!m) return keptLoc;
  const stackLine = Number(m[1]);
  const lineInfo = lineStartOffsetInSource(wrappedSource, stackLine);
  let column: number | undefined;
  if (m[2] && lineInfo) {
    // QuickJS reports a one-based UTF-8 byte column; JS source excerpts use UTF-16 offsets.
    const byteColumn = Number(m[2]);
    let bytes = 1, col = 1;
    for (const ch of lineInfo.lineText) {
      if (bytes >= byteColumn) break;
      bytes += Buffer.byteLength(ch);
      col += ch.length;
    }
    column = col;
  }
  if (sourceMap && lineInfo) {
    const genOffset = lineInfo.start + ((column ?? 1) - 1);
    const mapped = mapGeneratedOffsetToUserLoc(genOffset, sourceMap);
    if (mapped) {
      const cellLoc = column !== undefined
        ? `cell line ${mapped.line}:${mapped.column}`
        : `cell line ${mapped.line}`;
      return keptLoc ? `${cellLoc}; in ${keptLoc}` : cellLoc;
    }
  }
  // Fallback: cell-wrapper prepends a 1-line async IIFE header before user line 1.
  let cellLoc = `cell line ${Math.max(1, stackLine - 1)}`;
  if (column !== undefined) cellLoc = `${cellLoc}:${column}`;
  return keptLoc ? `${cellLoc}; in ${keptLoc}` : cellLoc;
}

function isNativeJsonParseStack(stack: string): boolean {
  for (const rawLine of stack.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // QuickJS JSON.parse errors have an optional leading `at <input>:line:col` frame immediately followed by `at parse (native)`.
    if (/^at <input>:\d+:\d+$/.test(line)) continue;
    return line === "at parse (native)";
  }
  return false;
}

function formatGuestErrorHandle(
  targetVm: QuickJSType,
  errHandle: JSValueHandle,
  wrappedSource: string,
  sourceMap?: CellSourceMap,
  cellFilename = "cell.js",
): { message: string; errorCode?: string; errorToolName?: string; errorFailureCallId?: string } {
  const base = errHandle.toString() || "Unknown guest error";
  let errorCode: string | undefined;
  let errorToolName: string | undefined;
  let errorFailureCallId: string | undefined;
  try {
    targetVm.setProp(targetVm.global, "__cm_tmp_err", errHandle);
    const raw = targetVm
      .evalCode(
        "(() => { const e = globalThis.__cm_tmp_err; delete globalThis.__cm_tmp_err; return JSON.stringify([e && typeof e.name === 'string' ? e.name : '', e && typeof e.stack === 'string' ? e.stack : '', e && typeof e.code === 'string' ? e.code : '', e && typeof e.toolName === 'string' ? e.toolName : '', e && typeof e.__cmFailureCallId === 'string' ? e.__cmFailureCallId : '']); })()",
      )
      .consume((h) => h.toString());
    const [errName = "", stack = "", errCodeProp = "", errToolProp = "", errFailCallIdProp = ""] = JSON.parse(raw) as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (errCodeProp) {
      errorCode = errCodeProp;
    } else if (errName === "SyntaxError" && isNativeJsonParseStack(stack)) {
      errorCode = "JSON_PARSE";
    }
    if (errToolProp) {
      errorToolName = errToolProp;
    }
    if (errFailCallIdProp) {
      errorFailureCallId = errFailCallIdProp;
    }
    const loc = extractCellLocation(stack, wrappedSource, sourceMap, cellFilename);
    if (loc && !/ \((?:cell line \d+(?::\d+)?(?:; in kept helper [^\s)]+ line \d+(?::\d+)?)?|kept helper [^\s)]+ line \d+(?::\d+)?)\)$/.test(base)) {
      return {
        message: `${base} (${loc})`,
        ...(errorCode ? { errorCode } : {}),
        ...(errorToolName ? { errorToolName } : {}),
        ...(errorFailureCallId ? { errorFailureCallId } : {}),
      };
    }
  } catch {
    try {
      targetVm.evalCode("delete globalThis.__cm_tmp_err;").dispose();
    } catch {
      // Ignore cleanup failure on OOM/disposed VM.
    }
  }
  return {
    message: base,
    ...(errorCode ? { errorCode } : {}),
    ...(errorToolName ? { errorToolName } : {}),
    ...(errorFailureCallId ? { errorFailureCallId } : {}),
  };
}

function safeDeletePublish(targetVm: QuickJSType): void {
  try {
    targetVm.evalCode("globalThis.__cm_end_cell(); delete globalThis.__cellPublish; delete globalThis.__cellMutatedImports; delete globalThis.__cellSnapshotPreBarrier;").dispose();
  } catch {
    // Best effort if VM is OOM/disposed.
  }
}

function captureReturnHandle(
  targetVm: QuickJSType,
  handle: JSValueHandle,
  cell: ActiveCell,
  skipLastResult = false,
): { value: unknown; returnUpstreamTruncated?: boolean } {
  targetVm.setProp(targetVm.global, "__cm_tmp_res", handle);
  const metaStr = targetVm
    .evalCode(
      `(() => {
        const v = globalThis.__cm_tmp_res;
        ${skipLastResult ? "" : "globalThis.__cm_set_last_result(v);"}
        delete globalThis.__cm_tmp_res;
        const t = !${skipLastResult} && typeof globalThis.__cm_search_truncated === "function"
          ? globalThis.__cm_search_truncated(v)
          : undefined;
        const tag = t === true ? "1:" : t === false ? "0:" : ":";
        if (!v || typeof v !== "object" || Array.isArray(v)) return tag;
        const keys = Object.keys(v).filter((k) => {
          try {
            const p = v[k];
            return p && (p instanceof Promise || typeof p.then === "function");
          } catch { return false; }
        });
        return keys.length ? tag + keys.join(", ") : tag;
      })()`,
    )
    .consume((h) => h.toString());
  const colonIdx = metaStr.indexOf(":");
  const tag = colonIdx >= 0 ? metaStr.slice(0, colonIdx) : "";
  const unawaitedKeys = colonIdx >= 0 ? metaStr.slice(colonIdx + 1) : "";
  const returnUpstreamTruncated = tag === "1" ? true : tag === "0" ? false : undefined;
  if (unawaitedKeys) {
    cell.outputs.push({
      kind: "console",
      level: "warn",
      text: `Returned object contains un-awaited Promise/thenable field(s): ${unawaitedKeys} (serialized as {}). Did you forget await?`,
    });
  }
  // Serialize inside the guest using tamper-resistant native helpers so arbitrary-precision
  // BigInts (which QuickJS-WASI dump() truncates to signed int64) and cyclic graphs never
  // corrupt values or crash the vm-host JSON IPC channel.
  targetVm.setProp(targetVm.global, "__cm_tmp_res", handle);
  try {
    const jsonText = targetVm
      .evalCode(
        `(() => {
          const v = globalThis.__cm_tmp_res;
          delete globalThis.__cm_tmp_res;
          return typeof globalThis.__cm_serialize_return === "function"
            ? globalThis.__cm_serialize_return(v)
            : "";
        })()`,
      )
      .consume((h) => h.toString());
    return {
      value: jsonText === "" ? undefined : JSON.parse(jsonText),
      ...(returnUpstreamTruncated !== undefined ? { returnUpstreamTruncated } : {}),
    };
  } catch {
    try {
      targetVm.evalCode("delete globalThis.__cm_tmp_res;").dispose();
    } catch {
      // ignore cleanup failure
    }
    try {
      return { value: targetVm.dump(handle), ...(returnUpstreamTruncated !== undefined ? { returnUpstreamTruncated } : {}) };
    } catch {
      return { value: "[Unserializable return value]", ...(returnUpstreamTruncated !== undefined ? { returnUpstreamTruncated } : {}) };
    }
  }
}

async function finishActiveCellIfReady(targetVm: QuickJSType): Promise<void> {
  const cell = activeCell;
  if (!cell || cell.settled) return;

  // 1. Check fatal pump OOM / uncaught error FIRST (even if outer promise fulfilled earlier in the same drain!).
  if (cell.pumpFatalError !== null) {
    cell.settled = true;
    activeCell = null;
    lastCellHadUnsettledHostCalls = cell.pendingCalls.size > 0;
    clearPendingCellHandles(cell);
    Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
    Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
    const discardedBindings = collectDiscardedBindings(targetVm, cell.declaredNames);
    safeDeletePublish(targetVm);
    const isOom = /out of memory/i.test(cell.pumpFatalError);
    respond(cell.reqId, true, {
      ok: false,
      error: cell.pumpFatalError,
      errorKind: isOom ? "oom" : "runtime",
      publishedBindings: [],
      discardedBindings,
      outputs: cell.outputs,
      lintWarnings: [],
      memoryStats: sampleMemoryStatsTracked(targetVm),
      vars: readVarsSafe(targetVm),
      meta: readMetaSafe(targetVm),
      vmDisposed: false,
      exitedEarly: false,
      sealed: false,
      ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
      ...(cell.barrierOutputIndex !== undefined ? { barrierOutputIndex: cell.barrierOutputIndex } : {}),
    });
    return;
  }

  // 2. Check cancellation or CPU budget interrupt
  const reason = Atomics.load(ctrl, CTRL_INTERRUPT_REASON_SLOT);
  if (cell.interruptTriggered || isCellCancelled(cell) || reason !== INTERRUPT_NONE) {
    cell.settled = true;
    activeCell = null;
    lastCellHadUnsettledHostCalls = cell.pendingCalls.size > 0;
    clearPendingCellHandles(cell);
    Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
    Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
    const discardedBindings = collectDiscardedBindings(targetVm, cell.declaredNames);
    safeDeletePublish(targetVm);
    const isCpu = reason === INTERRUPT_CPU_BUDGET;
    respond(cell.reqId, true, {
      ok: false,
      error: isCpu ? `Guest CPU budget exceeded (${cell.cpuBudgetMs} ms)` : "Cell execution cancelled",
      errorKind: isCpu ? "cpu_budget" : "cancelled",
      publishedBindings: [],
      discardedBindings,
      outputs: cell.outputs,
      lintWarnings: [],
      memoryStats: sampleMemoryStatsTracked(targetVm),
      vars: readVarsSafe(targetVm),
      meta: readMetaSafe(targetVm),
      vmDisposed: false,
      exitedEarly: false,
      sealed: false,
      ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
      ...(cell.barrierOutputIndex !== undefined ? { barrierOutputIndex: cell.barrierOutputIndex } : {}),
    });
    return;
  }

  // 2.5. Confirmed terminal control invoked (even without await): pause and wait for host seal_cell.
  if (cell.awaitingTerminalSealCallId) {
    return;
  }

  // 3. Check outer async IIFE promise state directly (0 = pending, 1 = fulfilled, 2 = rejected)
  const state = cell.promiseHandle.promiseState;
  if (state === 0) {
    // Still awaiting host callbacks.
    return;
  }

  cell.settled = true;
  activeCell = null;
  lastCellHadUnsettledHostCalls = cell.pendingCalls.size > 0;

  // Safe to resolve synchronously because state !== 0 (does not enter promiseWaiters).
  const settled = await targetVm.resolvePromise(cell.promiseHandle);
  clearPendingCellHandles(cell);

  const checkPreserved = cell.barrierOutputIndex !== undefined && !cell.barrierCleared;
  if ("value" in settled) {
    let val: unknown;
    let pubResult: ReturnType<typeof invokeCellPublish> = {
      publishedBindings: [],
      discardedBindings: [...cell.declaredNames],
    };
    let implicitTail = false;
    let hasPostGlobals = false;
    let returnUpstreamTruncated: boolean | undefined;
    try {
      implicitTail = targetVm
        .evalCode("Boolean(globalThis.__cm_was_implicit_barrier_tail && globalThis.__cm_was_implicit_barrier_tail())")
        .consume((h) => h.toBoolean());
      if (cell.barrierCleared) {
        hasPostGlobals = targetVm
          .evalCode("Boolean(globalThis.__cm_has_post_globals && globalThis.__cm_has_post_globals())")
          .consume((h) => h.toBoolean());
      }
      // Commit __cellPublish ONLY on fulfillment with zero pump errors (SPEC §2.4).
      pubResult = invokeCellPublish(targetVm, cell.declaredNames, checkPreserved);
      const captured = captureReturnHandle(targetVm, settled.value, cell, Boolean(cell.barrierCleared && implicitTail));
      val = captured.value;
      returnUpstreamTruncated = captured.returnUpstreamTruncated;
    } finally {
      settled.value.dispose();
    }
    const hasPostBarrierState = Boolean(
      pubResult.hasPreservedPostBindings ||
      (cell.barrierCleared &&
        (pubResult.publishedBindings.length > 0 || hasPostGlobals || (!implicitTail && val !== undefined))),
    );
    respond(cell.reqId, true, {
      ok: true,
      value: val,
      publishedBindings: pubResult.publishedBindings,
      discardedBindings: pubResult.discardedBindings,
      outputs: cell.outputs,
      lintWarnings: [],
      memoryStats: sampleMemoryStatsTracked(targetVm),
      vars: readVarsSafe(targetVm),
      meta: readMetaSafe(targetVm),
      vmDisposed: false,
      exitedEarly: false,
      sealed: false,
      ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
      ...(cell.barrierOutputIndex !== undefined ? { barrierOutputIndex: cell.barrierOutputIndex } : {}),
      ...(implicitTail ? { implicitBarrierTailReturn: true } : {}),
      ...(hasPostBarrierState ? { hasPostBarrierState: true } : {}),
      ...(returnUpstreamTruncated !== undefined ? { returnUpstreamTruncated } : {}),
    });
    return;
  }

  // Rejected: check exit() sentinel
  let isExit = false;
  let errText = "Cell rejected";
  let errCode: string | undefined;
  let errToolName: string | undefined;
  let errFailureCallId: string | undefined;
  try {
    targetVm.setProp(targetVm.global, "__cm_tmp_err", settled.error);
    isExit = targetVm.evalCode("Boolean(globalThis.__cm_is_exit_sentinel(globalThis.__cm_tmp_err))").consume((h) => h.toBoolean());
    targetVm.evalCode("delete globalThis.__cm_tmp_err;").dispose();
    if (!isExit) {
      const formatted = formatGuestErrorHandle(targetVm, settled.error, cell.wrappedSource, cell.sourceMap, cell.cellFilename);
      errText = formatted.message;
      errCode = formatted.errorCode;
      errToolName = formatted.errorToolName;
      errFailureCallId = formatted.errorFailureCallId;
    }
  } finally {
    settled.error.dispose();
  }

  if (isExit) {
    const hasPostGlobals = cell.barrierCleared
      ? targetVm
          .evalCode("Boolean(globalThis.__cm_has_post_globals && globalThis.__cm_has_post_globals())")
          .consume((h) => h.toBoolean())
      : false;
    const pubResult = invokeCellPublish(targetVm, cell.declaredNames, checkPreserved);
    let val: unknown = undefined;
    const hasExitVal = targetVm.evalCode("Boolean(globalThis.__cm_exit_has_value())").consume((h) => h.toBoolean());
    let returnUpstreamTruncated: boolean | undefined;
    if (hasExitVal) {
      const exitHandle = targetVm.evalCode("globalThis.__cm_take_exit_value()");
      try {
        const captured = captureReturnHandle(targetVm, exitHandle, cell);
        val = captured.value;
        returnUpstreamTruncated = captured.returnUpstreamTruncated;
      } finally {
        exitHandle.dispose();
      }
    } else {
      targetVm.evalCode("globalThis.__cm_set_last_result(undefined)").dispose();
    }
    const hasPostBarrierState = Boolean(
      pubResult.hasPreservedPostBindings ||
      (cell.barrierCleared && (pubResult.publishedBindings.length > 0 || hasPostGlobals || (hasExitVal && val !== undefined))),
    );
    respond(cell.reqId, true, {
      ok: true,
      value: val,
      publishedBindings: pubResult.publishedBindings,
      discardedBindings: pubResult.discardedBindings,
      outputs: cell.outputs,
      lintWarnings: [],
      memoryStats: sampleMemoryStatsTracked(targetVm),
      vars: readVarsSafe(targetVm),
      meta: readMetaSafe(targetVm),
      vmDisposed: false,
      exitedEarly: true,
      sealed: false,
      ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
      ...(cell.barrierOutputIndex !== undefined ? { barrierOutputIndex: cell.barrierOutputIndex } : {}),
      ...(hasPostBarrierState ? { hasPostBarrierState: true } : {}),
      ...(returnUpstreamTruncated !== undefined ? { returnUpstreamTruncated } : {}),
    });
    return;
  }

  const discardedBindings = collectDiscardedBindings(targetVm, cell.declaredNames);
  safeDeletePublish(targetVm);
  const isOom = /out of memory/i.test(errText);
  respond(cell.reqId, true, {
    ok: false,
    error: errText,
    errorKind: isOom ? "oom" : "runtime",
    ...(errCode ? { errorCode: errCode } : {}),
    ...(errToolName ? { errorToolName: errToolName } : {}),
    ...(errFailureCallId ? { errorFailureCallId: errFailureCallId } : {}),
    publishedBindings: [],
    discardedBindings,
    outputs: cell.outputs,
    lintWarnings: [],
    memoryStats: sampleMemoryStatsTracked(targetVm),
    vars: readVarsSafe(targetVm),
    meta: readMetaSafe(targetVm),
    vmDisposed: false,
    exitedEarly: false,
    sealed: false,
    ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
    ...(cell.barrierOutputIndex !== undefined ? { barrierOutputIndex: cell.barrierOutputIndex } : {}),
  });
}

async function handleCommand(cmd: WorkerCommand): Promise<void> {
  try {
    switch (cmd.type) {
      case "init": {
        if (vm) {
          vm.dispose();
          vm = null;
        }
        peakAllocatedBytes = 0;
        currentMemoryLimitBytes = cmd.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES;
        lastAdapterGlobalsSpecJson = null;
        activeTerminalCallKeys = new Set(["keep_save"]);
        activeTerminalToolNames = new Set();
        activeAdapterGlobalNames = new Set();
        Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
        Atomics.store(ctrl, CTRL_SEAL_SLOT, 0);
        Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);

        const cachePath = getPreludeCachePath();
        const cachedSnapBytes = cachePath ? tryReadVerifiedPreludeCache(cachePath) : null;
        let restoredFromCache = false;
        if (cachedSnapBytes) {
          try {
            vm = await QuickJS.restore(QuickJS.deserializeSnapshot(cachedSnapBytes), {
              wasm: WASM_BYTES,
              extensions: LOADED_EXTENSIONS,
              memoryLimit: currentMemoryLimitBytes,
              interruptHandler: createInterruptHandler(),
            });
            registerHostCallbacks(vm, true);
            restoredFromCache = true;
          } catch {
            vm = null;
          }
        }
        if (!restoredFromCache || !vm) {
          vm = await QuickJS.create({
            wasm: WASM_BYTES,
            extensions: LOADED_EXTENSIONS,
            memoryLimit: currentMemoryLimitBytes,
            interruptHandler: createInterruptHandler(),
          });
          registerHostCallbacks(vm, false);
          vm.evalCode(PRELUDE_SOURCE, "bootstrap.js", EvalFlags.TYPE_GLOBAL).dispose();
          try {
            if (cachePath) {
              const baseSnap = QuickJS.serializeSnapshot(vm.snapshot());
              tryWriteVerifiedPreludeCache(cachePath, baseSnap);
            }
          } catch {
            // Non-fatal: cache is purely an optimization.
          }
        }

        // Warmed JIT self-check (SPEC §2.1 / §7.1: 700k loop, <150ms unrounded threshold)
        const t0 = performance.now();
        vm.evalCode("let __s = 0; for (let __i = 0; __i < 700000; __i++) __s += __i; __s;").dispose();
        const rawJitWarmupMs = performance.now() - t0;
        const jitWarmupMs = +rawJitWarmupMs.toFixed(2);
        const jitHealthy = rawJitWarmupMs < 150;

        const versions = vm.versions;
        fingerprints = {
          qjsWrapperVersion: qjsPkg.version,
          quickjsVersion: versions.quickjs ?? "unknown",
          wasmHash: WASM_HASH,
          extensionHashes: EXTENSION_HASHES,
          preludeHash: PRELUDE_HASH,
        };

        lastCellHadUnsettledHostCalls = false;
        prevCellHadRawBlocks = false;
        const memoryStats = sampleMemoryStatsTracked(vm);
        respond(cmd.reqId, true, {
          jitWarmupMs,
          jitHealthy,
          runtimeExecPath: process.execPath,
          fingerprints,
          memoryStats,
        });
        if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
          Bun.gc(false);
        }
        return;
      }

      case "run_cell": {
        if (!vm) throw new Error("VM not initialized");
        if (activeCell) throw new Error("Another cell is already executing in this VM");

        if (cmd.cellSeq !== undefined && Atomics.load(ctrl, CTRL_CANCEL_SEQ_SLOT) === cmd.cellSeq) {
          Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
          Atomics.store(ctrl, CTRL_SEAL_SLOT, 0);
          Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
          respond(cmd.reqId, true, {
            ok: false,
            error: "Cell execution cancelled",
            errorKind: "cancelled",
            publishedBindings: [],
            discardedBindings: cmd.declaredNames,
            outputs: [],
            lintWarnings: [],
            memoryStats: sampleMemoryStatsTracked(vm),
            vars: readVarsSafe(vm),
            meta: readMetaSafe(vm),
            vmDisposed: false,
            exitedEarly: false,
            sealed: false,
            ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
          });
          return;
        }

        lastCellHadUnsettledHostCalls = false;
        Atomics.store(ctrl, CTRL_SEAL_SLOT, 0);
        if (cmd.cellSeq === undefined || Atomics.load(ctrl, CTRL_CANCEL_SEQ_SLOT) !== cmd.cellSeq) {
          Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
          Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
        }
        guestDirtySinceLastSample = true;

        // Inject raw blocks (when present or clearing prior cell) + begin cell in one eval.
        const hasRaw = Object.keys(cmd.rawBlocks).length > 0;
        if (hasRaw || prevCellHadRawBlocks) {
          vm.evalCode(`globalThis.__cm_set_raw(${JSON.stringify(JSON.stringify(cmd.rawBlocks))});globalThis.__cm_begin_cell();`).dispose();
          prevCellHadRawBlocks = hasRaw;
        } else {
          vm.evalCode("globalThis.__cm_begin_cell();").dispose();
        }

        const cellFilename = `cell#${workerInstanceId}-${nextCellSeq++}/cell.js`;
        const cell: ActiveCell = {
          reqId: cmd.reqId,
          cellFilename,
          ...(cmd.cellSeq !== undefined ? { cellSeq: cmd.cellSeq } : {}),
          wrappedSource: cmd.wrappedSource,
          ...(cmd.sourceMap ? { sourceMap: cmd.sourceMap } : {}),
          declaredNames: cmd.declaredNames,
          promiseHandle: vm.undefined, // replaced immediately below
          pendingCalls: new Map(),
          pendingCallStacks: new Map(),
          outputs: [],
          cpuBudgetMs: cmd.cpuBudgetMs,
          cpuUsedMs: 0,
          sliceStartMs: performance.now(),
          interruptTriggered: false,
          pumpFatalError: null,
          settled: false,
        };
        activeCell = cell;

        try {
          cell.promiseHandle = vm.evalCode(cmd.wrappedSource, cellFilename, EvalFlags.TYPE_GLOBAL);
          cell.cpuUsedMs += performance.now() - cell.sliceStartMs;
        } catch (err) {
          if (cell.awaitingTerminalSealCallId) {
            // Interrupted immediately at confirmed terminal control boundary; wait for host seal_cell.
            return;
          }
          cell.settled = true;
          activeCell = null;
          lastCellHadUnsettledHostCalls = cell.pendingCalls.size > 0;
          clearPendingCellHandles(cell);
          const discardedBindings = collectDiscardedBindings(vm, cell.declaredNames);
          safeDeletePublish(vm);
          const rawMsg = err instanceof Error ? err.message : String(err);
          const syncLoc = err instanceof Error ? extractCellLocation(err.stack, cmd.wrappedSource, cmd.sourceMap, cellFilename) : null;
          const msg = syncLoc && !/ \((?:cell line \d+(?::\d+)?(?:; in kept helper [^\s)]+ line \d+(?::\d+)?)?|kept helper [^\s)]+ line \d+(?::\d+)?)\)$/.test(rawMsg) ? `${rawMsg} (${syncLoc})` : rawMsg;
          const reason = Atomics.load(ctrl, CTRL_INTERRUPT_REASON_SLOT);
          let errorKind: "oom" | "cancelled" | "cpu_budget" | "runtime" = "runtime";
          if (reason === INTERRUPT_CANCELLED || isCellCancelled(cell)) {
            errorKind = "cancelled";
          } else if (reason === INTERRUPT_CPU_BUDGET) {
            errorKind = "cpu_budget";
          } else if (/out of memory/i.test(msg)) {
            errorKind = "oom";
          }
          Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
          Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
          respond(cmd.reqId, true, {
            ok: false,
            error: msg,
            errorKind,
            publishedBindings: [],
            discardedBindings,
            outputs: cell.outputs,
            lintWarnings: [],
            memoryStats: sampleMemoryStatsTracked(vm),
            vars: readVarsSafe(vm),
            meta: readMetaSafe(vm),
            vmDisposed: false,
            exitedEarly: false,
            sealed: false,
            ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
          });
          return;
        }

        pumpMicrotasks(vm, cell);
        await finishActiveCellIfReady(vm);
        return;
      }

      case "host_result": {
        if (!vm || !activeCell || activeCell.settled) return;
        const cell = activeCell;
        const deferred = cell.pendingCalls.get(cmd.callId);
        if (!deferred) return;
        cell.pendingCalls.delete(cmd.callId);
        cell.pendingCallStacks.delete(cmd.callId);

        // If a confirmed terminal control call unexpectedly rejected before seal_cell, fail cleanly instead of hanging.
        if (cell.awaitingTerminalSealCallId === cmd.callId && !cmd.ok) {
          try {
            deferred.handle.dispose();
          } catch {
            // ignore
          }
          Atomics.store(ctrl, CTRL_SEAL_SLOT, 0);
          cell.settled = true;
          activeCell = null;
          lastCellHadUnsettledHostCalls = cell.pendingCalls.size > 0;
          clearPendingCellHandles(cell);
          const discardedBindings = collectDiscardedBindings(vm, cell.declaredNames);
          safeDeletePublish(vm);
          respond(cell.reqId, true, {
            ok: false,
            error: cmd.error ?? "Terminal control failed",
            errorKind: "host_error",
            publishedBindings: [],
            discardedBindings,
            outputs: cell.outputs,
            lintWarnings: [],
            memoryStats: sampleMemoryStatsTracked(vm),
            vars: readVarsSafe(vm),
            meta: readMetaSafe(vm),
            vmDisposed: false,
            exitedEarly: false,
            sealed: false,
            ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
            ...(cell.barrierOutputIndex !== undefined ? { barrierOutputIndex: cell.barrierOutputIndex } : {}),
          });
          return;
        }

        // Critical R3 invariant: if cancelled or sealed, NEVER settle deferred or pump microtasks!
        if (isCellCancelled(cell) || Atomics.load(ctrl, CTRL_SEAL_SLOT) !== 0) {
          try {
            deferred.handle.dispose();
          } catch {
            // ignore
          }
          await finishActiveCellIfReady(vm);
          return;
        }

        try {
          if (cmd.ok) {
            const parsed = cmd.valueJson === undefined ? undefined : JSON.parse(cmd.valueJson);
            const h = vm.hostToHandle(parsed);
            try {
              deferred.resolve(h);
            } finally {
              h.dispose();
            }
          } else {
            const errHandle = vm.newError(cmd.error ?? "Host call failed");
            try {
              if (cmd.errorPropsJson) {
                try {
                  const props = JSON.parse(cmd.errorPropsJson) as Record<string, unknown>;
                  if (props && typeof props === "object") {
                    for (const [k, v] of Object.entries(props)) {
                      const vh = vm.hostToHandle(v);
                      try {
                        vm.setProp(errHandle, k, vh);
                      } finally {
                        vh.dispose();
                      }
                    }
                  }
                } catch {
                  // Ignore malformed structured error properties.
                }
              }
              if (cmd.failureCallId) {
                try {
                  vm.setProp(vm.global, "__cm_tmp_err", errHandle);
                  vm.evalCode(
                    `Object.defineProperty(globalThis.__cm_tmp_err, "__cmFailureCallId", { value: ${JSON.stringify(cmd.failureCallId)}, enumerable: false, configurable: true, writable: false }); delete globalThis.__cm_tmp_err;`,
                  ).dispose();
                } catch {
                  try {
                    vm.evalCode("delete globalThis.__cm_tmp_err;").dispose();
                  } catch {}
                }
              }
              deferred.reject(errHandle);
            } finally {
              errHandle.dispose();
            }
          }
        } catch (err) {
          // Conversion OOM
          cell.pumpFatalError = err instanceof Error ? err.message : String(err);
        } finally {
          try {
            deferred.handle.dispose();
          } catch {
            // ignore
          }
        }

        if (cell.pumpFatalError === null) {
          pumpMicrotasks(vm, cell);
        }
        await finishActiveCellIfReady(vm);
        return;
      }

      case "seal_cell": {
        if (!vm || !activeCell || activeCell.settled) {
          respond(cmd.reqId, true, { sealed: false });
          return;
        }
        const cell = activeCell;
        Atomics.store(ctrl, CTRL_SEAL_SLOT, 1);
        Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
        Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
        cell.settled = true;
        activeCell = null;
        let hasOtherPendingCalls = false;
        if (cmd.reason === "wait_for_seal") {
          hasOtherPendingCalls = cell.pendingCalls.size > 1;
        } else {
          for (const callId of cell.pendingCalls.keys()) {
            if (callId !== cell.awaitingTerminalSealCallId) {
              hasOtherPendingCalls = true;
              break;
            }
          }
        }
        if (hasOtherPendingCalls) {
          lastCellHadUnsettledHostCalls = true;
        }
        clearPendingCellHandles(cell);

        // Terminal control & waitFor seal: explicitly publish initialized bindings (SPEC §1.2.3 & §6.2.2)
        const pubResult = invokeCellPublish(vm, cell.declaredNames);

        const stats = sampleMemoryStatsTracked(vm);
        respond(cell.reqId, true, {
          ok: true,
          value: undefined,
          publishedBindings: pubResult.publishedBindings,
          discardedBindings: pubResult.discardedBindings,
          outputs: cell.outputs,
          lintWarnings: [],
          memoryStats: stats,
          vars: readVarsSafe(vm),
          meta: readMetaSafe(vm),
          vmDisposed: false,
          exitedEarly: false,
          sealed: true,
          ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
          ...(cell.barrierOutputIndex !== undefined ? { barrierOutputIndex: cell.barrierOutputIndex } : {}),
        });
        respond(cmd.reqId, true, { sealed: true, reason: cmd.reason });
        return;
      }

      case "abort_cell": {
        if (!vm || !activeCell || activeCell.settled) {
          respond(cmd.reqId, true, { aborted: false });
          return;
        }
        const cell = activeCell;
        const callStack = cmd.callId ? cell.pendingCallStacks.get(cmd.callId) : undefined;
        const abortLoc = callStack ? extractCellLocation(callStack, cell.wrappedSource, cell.sourceMap, cell.cellFilename) : null;
        const abortErrMsg =
          abortLoc && !/ \((?:cell line \d+(?::\d+)?(?:; in kept helper [^\s)]+ line \d+(?::\d+)?)?|kept helper [^\s)]+ line \d+(?::\d+)?)\)$/.test(cmd.error)
            ? `${cmd.error} (${abortLoc})`
            : cmd.error;
        Atomics.store(ctrl, CTRL_SEAL_SLOT, 1);
        Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
        Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
        cell.settled = true;
        activeCell = null;
        for (const callId of cell.pendingCalls.keys()) {
          if (callId !== cmd.callId) {
            lastCellHadUnsettledHostCalls = true;
            break;
          }
        }
        clearPendingCellHandles(cell);
        const abortDiscarded = collectDiscardedBindings(vm, cell.declaredNames);
        safeDeletePublish(vm);
        const stats = sampleMemoryStatsTracked(vm);
        respond(cell.reqId, true, {
          ok: false,
          error: abortErrMsg,
          errorKind: cmd.errorKind ?? "host_error",
          ...(cmd.errorCode ? { errorCode: cmd.errorCode } : {}),
          ...(cmd.errorToolName ? { errorToolName: cmd.errorToolName } : {}),
          publishedBindings: [],
          discardedBindings: abortDiscarded,
          outputs: cell.outputs,
          lintWarnings: [],
          memoryStats: stats,
          vars: readVarsSafe(vm),
          meta: readMetaSafe(vm),
          vmDisposed: false,
          exitedEarly: false,
          sealed: true,
          ...(lastCellHadUnsettledHostCalls ? { hasUnsettledHostCalls: true } : {}),
          ...(cell.barrierOutputIndex !== undefined ? { barrierOutputIndex: cell.barrierOutputIndex } : {}),
        });
        respond(cmd.reqId, true, { aborted: true });
        return;
      }

      case "barrier_cross": {
        if (!vm || !activeCell || activeCell.settled) {
          respond(cmd.reqId, true, { marked: false, outputIndex: 0 });
          return;
        }
        const outputIndex = activeCell.outputs.length;
        activeCell.barrierOutputIndex = outputIndex;
        vm.evalCode("globalThis.__cm_barrier_save_backup();").dispose();
        vm.evalCode(`globalThis.__cm_mark_barrier_crossed(${typeof cmd.barrierHostReqId === "number" ? cmd.barrierHostReqId : 0}, ${!cmd.clearVm});`).dispose();
        if (cmd.clearVm) {
          activeCell.barrierCleared = true;
          guestDirtySinceLastSample = true;
          vm.evalCode("globalThis.__cm_barrier_clear();").dispose();
          if (Array.isArray(cmd.trackAScripts)) {
            for (const script of cmd.trackAScripts) {
              try {
                vm.evalCode(script, "internal.js", EvalFlags.TYPE_GLOBAL).dispose();
              } catch {
                // Skip quarantined target helper so barrier crossing still completes.
              }
            }
            vm.evalCode("globalThis.__cm_barrier_rebind_kept();").dispose();
          }
        }
        respond(cmd.reqId, true, { marked: true, outputIndex });
        return;
      }

      case "barrier_commit_backup": {
        if (!vm || activeCell) {
          respond(cmd.reqId, true, { ok: false });
          return;
        }
        vm.evalCode("globalThis.__cm_barrier_commit_backup();").dispose();
        respond(cmd.reqId, true, { ok: true });
        return;
      }

      case "barrier_rollback_backup": {
        if (!vm || activeCell) {
          respond(cmd.reqId, true, { restored: false, vars: [] });
          return;
        }
        const restored = vm.evalCode("globalThis.__cm_barrier_rollback();").consume((h) => h.toBoolean());
        if (restored) {
          guestDirtySinceLastSample = true;
          lastSampledVars = null;
          lastSampledMemoryStats = null;
        }
        respond(cmd.reqId, true, {
          restored,
          meta: readMetaSafe(vm),
          vars: readVarsSafe(vm) ?? [],
        });
        return;
      }

      case "eval_internal": {
        if (!vm) throw new Error("VM not initialized");
        if (activeCell) throw new Error("Cannot run eval_internal while cell is active");
        guestDirtySinceLastSample = true;
        const val = vm.evalCode(cmd.code, "internal.js", EvalFlags.TYPE_GLOBAL).consume((h) => vm!.dump(h));
        respond(cmd.reqId, true, val);
        return;
      }

      case "get_meta": {
        if (!vm) throw new Error("VM not initialized");
        const meta = JSON.parse(
          vm.evalCode("globalThis.__cm_meta_json()").consume((h) => h.toString()),
        ) as Record<string, BindingKind>;
        respond(cmd.reqId, true, meta);
        return;
      }

      case "get_vars": {
        if (!vm) throw new Error("VM not initialized");
        respond(cmd.reqId, true, readVars(vm));
        return;
      }

      case "forget_var": {
        if (!vm) throw new Error("VM not initialized");
        guestDirtySinceLastSample = true;
        const deleted = vm
          .evalCode(`globalThis.__cm_delete(${JSON.stringify(cmd.name)})`)
          .consume((h) => h.toBoolean());
        respond(cmd.reqId, true, { deleted });
        return;
      }
      case "set_all_tools": {
        cachedAllToolsJson = cmd.toolsJson || "[]";
        respond(cmd.reqId, true, { ok: true });
        return;
      }
      case "set_adapter_globals": {
        if (!vm) throw new Error("VM not initialized");
        lastAdapterGlobalsSpecJson = cmd.namesJson || "[]";
        try {
          const parsedSpec = JSON.parse(lastAdapterGlobalsSpecJson) as
            | string[]
            | {
                globals?: unknown;
                namespaces?: Record<string, unknown>;
                terminalCallKeys?: unknown;
                terminalToolNames?: unknown;
              };
          const nextKeys = new Set<string>(["keep_save"]);
          const nextTools = new Set<string>();
          const nextGlobals = new Set<string>();
          if (Array.isArray(parsedSpec)) {
            for (const g of parsedSpec) {
              if (typeof g === "string" && g) nextGlobals.add(g);
            }
          } else if (parsedSpec && typeof parsedSpec === "object") {
            if (Array.isArray(parsedSpec.globals)) {
              for (const g of parsedSpec.globals) {
                if (typeof g === "string" && g) nextGlobals.add(g);
              }
            }
            if (parsedSpec.namespaces && typeof parsedSpec.namespaces === "object") {
              for (const [nsName, methods] of Object.entries(parsedSpec.namespaces)) {
                if (nsName && Array.isArray(methods) && methods.length > 0) nextGlobals.add(nsName);
              }
            }
            if (Array.isArray(parsedSpec.terminalCallKeys)) {
              for (const k of parsedSpec.terminalCallKeys) {
                if (typeof k === "string" && k) nextKeys.add(k);
              }
            }
            if (Array.isArray(parsedSpec.terminalToolNames)) {
              for (const t of parsedSpec.terminalToolNames) {
                if (typeof t === "string" && t) nextTools.add(t);
              }
            }
          }
          activeTerminalCallKeys = nextKeys;
          activeTerminalToolNames = nextTools;
          activeAdapterGlobalNames = nextGlobals;
        } catch {
          activeTerminalCallKeys = new Set(["keep_save"]);
          activeTerminalToolNames = new Set();
          activeAdapterGlobalNames = new Set();
        }
        vm.evalCode(`globalThis.__cm_sync_adapter_globals(${JSON.stringify(lastAdapterGlobalsSpecJson)})`).dispose();
        respond(cmd.reqId, true, { ok: true });
        return;
      }

      case "export_snapshot": {
        if (!vm) throw new Error("VM not initialized");
        if (activeCell) throw new Error("Refusing snapshot: VM is not quiescent (cell active)");
        if (lastCellHadUnsettledHostCalls) {
          throw new Error("Refusing snapshot: VM is not quiescent (unsettled host calls)");
        }
        if (vm._getExports().qjs_is_job_pending()) {
          throw new Error("Refusing snapshot: VM is not quiescent (pending microtasks)");
        }
        const canReuse = Boolean(cmd.reuseLastStats && !guestDirtySinceLastSample && lastSampledMemoryStats && lastSampledVars);
        const memoryStats = canReuse ? lastSampledMemoryStats! : sampleMemoryStatsTracked(vm);
        const vars = canReuse ? lastSampledVars! : readVars(vm);
        lastSampledVars = vars;
        const timings: SnapshotExportTimings | undefined = cmd.measure ? {} : undefined;
        const serializeStart = timings && performance.now();
        const linearBefore = vm._getMemory().buffer.byteLength;
        const snapBytes = QuickJS.serializeSnapshot(vm.snapshot());
        if (timings) timings.snapshotSerializeMs = performance.now() - serializeStart!;
        const portableStart = timings && performance.now();
        const portableDataJson = readPortableDataSafe(vm);
        const exportLinearGrowthBytes = vm._getMemory().buffer.byteLength - linearBefore;
        if (timings && portableDataJson) timings.portableExportMs = performance.now() - portableStart!;
        if (canReuse && cmd.metadataHashHex && /^[a-f0-9]{64}$/.test(cmd.metadataHashHex)) {
          const prefix = Buffer.from(cmd.metadataHashHex, "hex");
          const bound = new Uint8Array(prefix.byteLength + snapBytes.byteLength);
          bound.set(prefix, 0);
          bound.set(snapBytes, prefix.byteLength);
          const gzipStart = timings && performance.now();
          const gz = compressGzipL1(bound);
          if (timings) timings.snapshotGzipMs = performance.now() - gzipStart!;
          respond(cmd.reqId, true, {
            ...(timings ? { timings } : {}),
            snapshotBase64: "",
            snapshotGzipBase64: gz.toString("base64"),
            exportLinearGrowthBytes,
            ...(portableDataJson !== undefined ? { portableDataJson } : {}),
            memoryStats,
            fingerprints: fingerprints!,
            vars,
          });
          // Wait until the snapshot and its prefixed copy leave the stack.
          if (bound.byteLength >= 16 * 1024 * 1024 && typeof Bun !== "undefined") {
            queueMicrotask(() => Bun.gc(true));
          }
          return;
        }
        respond(cmd.reqId, true, {
          ...(timings ? { timings } : {}),
          snapshotBase64: Buffer.from(snapBytes).toString("base64"),
          exportLinearGrowthBytes,
          ...(portableDataJson !== undefined ? { portableDataJson } : {}),
          memoryStats,
          fingerprints: fingerprints!,
          vars,
        });
        return;
      }

      case "export_portable_data": {
        if (!vm) throw new Error("VM not initialized");
        if (activeCell) throw new Error("Refusing portable export: VM is not quiescent (cell active)");
        if (vm._getExports().qjs_is_job_pending()) {
          throw new Error("Refusing portable export: VM is not quiescent (pending microtasks)");
        }
        const portableStart = cmd.measure ? performance.now() : undefined;
        const payloadJson = readPortableDataSafe(vm, cmd.maxBytes ?? 4 * 1024 * 1024);
        if (!payloadJson) throw new Error("Failed to export portable VM data");
        const portableExportMs = portableStart === undefined ? undefined : performance.now() - portableStart;
        respond(cmd.reqId, true, {
          payloadJson, vars: readVarsSafe(vm) ?? [],
          ...(portableExportMs === undefined ? {} : { portableExportMs }),
        });
        return;
      }

      case "import_portable_data": {
        if (!vm) throw new Error("VM not initialized");
        if (activeCell) throw new Error("Cannot import portable data while cell is active");
        guestDirtySinceLastSample = true;
        const rawRes = vm
          .evalCode(`globalThis.__cm_import_portable_json(${JSON.stringify(cmd.payloadJson)}, false)`)
          .consume((h) => h.toString());
        const parsed = JSON.parse(rawRes) as { imported: string[] };
        respond(cmd.reqId, true, {
          imported: parsed.imported ?? [],
          vars: readVarsSafe(vm) ?? [],
          meta: readMetaSafe(vm),
        });
        return;
      }

      case "compact_vm": {
        if (!vm) throw new Error("VM not initialized");
        if (activeCell) throw new Error("Refusing compaction: VM is not quiescent (cell active)");
        if (vm._getExports().qjs_is_job_pending()) {
          throw new Error("Refusing compaction: VM is not quiescent (pending microtasks)");
        }
        const beforeStats = sampleMemoryStatsTracked(vm);
        const beforeVars = readVarsSafe(vm) ?? [];
        const beforeLinearBytes = beforeStats.linearMemoryBytes;
        const rejectCompact = (reason: string, blockers?: string[]) => {
          respond(cmd.reqId, true, {
            compacted: false,
            reason,
            ...(blockers && blockers.length > 0 ? { blockers } : {}),
            beforeLinearBytes,
            afterLinearBytes: beforeLinearBytes,
            memoryStats: beforeStats,
            vars: beforeVars,
          });
        };

        if (beforeStats.postGcAllocatedBytes > COMPACT_MAX_LIVE_BYTES) {
          rejectCompact("live_heap_too_large");
          return;
        }

        const maxBytes = Math.max(1024, Math.trunc(cmd.maxBytes ?? COMPACT_DEFAULT_EXPORT_MAX_BYTES));
        let exportJson: string;
        try {
          exportJson = vm
            .evalCode(`globalThis.__cm_export_compact_json(${maxBytes})`)
            .consume((h) => h.toString());
        } catch {
          rejectCompact("export_failed");
          return;
        }

        let exportHeader: { ok?: boolean; reason?: string; blockers?: string[] };
        try {
          exportHeader = JSON.parse(exportJson) as { ok?: boolean; reason?: string; blockers?: string[] };
        } catch {
          rejectCompact("export_invalid");
          return;
        }
        if (!exportHeader || exportHeader.ok !== true) {
          rejectCompact(
            typeof exportHeader?.reason === "string" ? exportHeader.reason : "unportable",
            Array.isArray(exportHeader?.blockers) ? exportHeader.blockers : undefined,
          );
          return;
        }

        const readTrackAInventory = (targetVm: QuickJSType): { kept: string[]; personal: string[] } => {
          const raw = targetVm
            .evalCode("globalThis.__cm_track_a_inventory_json()")
            .consume((h) => h.toString());
          const parsed = JSON.parse(raw) as { kept?: unknown; personal?: unknown };
          return {
            kept: Array.isArray(parsed.kept) ? parsed.kept.filter((x): x is string => typeof x === "string") : [],
            personal: Array.isArray(parsed.personal)
              ? parsed.personal.filter((x): x is string => typeof x === "string")
              : [],
          };
        };
        let oldTrackA: { kept: string[]; personal: string[] };
        try {
          oldTrackA = readTrackAInventory(vm);
        } catch {
          rejectCompact("export_failed");
          return;
        }
        const hasActiveTrackA = oldTrackA.kept.length > 0 || oldTrackA.personal.length > 0;
        if (hasActiveTrackA && (!Array.isArray(cmd.trackAScripts) || cmd.trackAScripts.length === 0)) {
          rejectCompact("missing_track_a");
          return;
        }

        const memLimit = cmd.memoryLimitBytes ?? currentMemoryLimitBytes;
        let nextVm: QuickJSType | null = null;
        try {
          const baseSnap = await ensureBasePreludeSnapshot(memLimit);
          nextVm = await QuickJS.restore(QuickJS.deserializeSnapshot(baseSnap), {
            wasm: WASM_BYTES,
            extensions: LOADED_EXTENSIONS,
            memoryLimit: memLimit,
            interruptHandler: createInterruptHandler(),
          });
          registerHostCallbacks(nextVm, true);
          if (lastAdapterGlobalsSpecJson) {
            nextVm
              .evalCode(`globalThis.__cm_sync_adapter_globals(${JSON.stringify(lastAdapterGlobalsSpecJson)})`)
              .dispose();
          }
          if (Array.isArray(cmd.trackAScripts)) {
            for (const script of cmd.trackAScripts) {
              nextVm.evalCode(script, "internal.js", EvalFlags.TYPE_GLOBAL).dispose();
            }
          }
          if (hasActiveTrackA) {
            const nextTrackA = readTrackAInventory(nextVm);
            const nextKept = new Set(nextTrackA.kept);
            const nextPersonal = new Set(nextTrackA.personal);
            const allReinstalled =
              oldTrackA.kept.every((k) => nextKept.has(k)) &&
              oldTrackA.personal.every((p) => nextPersonal.has(p));
            if (!allReinstalled) {
              nextVm.dispose();
              nextVm = null;
              rejectCompact("missing_track_a");
              return;
            }
          }
          const payloadHandle = nextVm.newString(exportJson);
          try {
            nextVm.setProp(nextVm.global, "__cm_tmp_compact", payloadHandle);
          } finally {
            payloadHandle.dispose();
          }
          try {
            nextVm
              .evalCode("(() => { const s = globalThis.__cm_tmp_compact; delete globalThis.__cm_tmp_compact; return globalThis.__cm_import_portable_json(s, true); })()")
              .dispose();
          } finally {
            try {
              nextVm.evalCode("delete globalThis.__cm_tmp_compact;").dispose();
            } catch {
              // ignore cleanup failure
            }
          }

          const { stats: measured } = measureMemoryStatsRaw(nextVm, 0);
          if (measured.linearMemoryBytes >= beforeLinearBytes) {
            nextVm.dispose();
            nextVm = null;
            rejectCompact("no_reduction");
            return;
          }
          const nextVars = readVars(nextVm);
          const nextMeta = readMetaSafe(nextVm);

          // Atomic swap: only dispose old VM after new VM is fully built and verified.
          const oldVm = vm;
          vm = nextVm;
          nextVm = null;
          peakAllocatedBytes = measured.postGcAllocatedBytes;
          const finalStats: VmMemoryStats = {
            ...measured,
            peakAllocatedBytes,
            bloatDetected: false,
          };
          lastSampledMemoryStats = finalStats;
          lastSampledVars = nextVars;
          guestDirtySinceLastSample = false;
          lastCellHadUnsettledHostCalls = false;
          prevCellHadRawBlocks = false;
          oldVm.dispose();
          if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
            Bun.gc(false);
          }

          respond(cmd.reqId, true, {
            compacted: true,
            beforeLinearBytes,
            afterLinearBytes: finalStats.linearMemoryBytes,
            memoryStats: finalStats,
            vars: nextVars,
            meta: nextMeta,
          });
          return;
        } catch {
          if (nextVm) {
            try {
              nextVm.dispose();
            } catch {
              // ignore
            }
            nextVm = null;
          }
          rejectCompact("compact_failed");
          return;
        }
      }

      case "restore_snapshot": {
        if (activeCell) throw new Error("Cannot restore snapshot while cell is active");
        if (vm) {
          vm.dispose();
          vm = null;
        }
        peakAllocatedBytes = 0;
        currentMemoryLimitBytes = cmd.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES;
        lastAdapterGlobalsSpecJson = null;
        activeTerminalCallKeys = new Set(["keep_save"]);
        activeTerminalToolNames = new Set();
        activeAdapterGlobalNames = new Set();
        Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
        Atomics.store(ctrl, CTRL_SEAL_SLOT, 0);
        Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);

        const rawBytes = new Uint8Array(Buffer.from(cmd.snapshotBase64, "base64"));
        const snap = QuickJS.deserializeSnapshot(rawBytes);
        vm = await QuickJS.restore(snap, {
          wasm: WASM_BYTES,
          extensions: LOADED_EXTENSIONS,
          memoryLimit: cmd.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES,
          interruptHandler: createInterruptHandler(),
        });
        // Single init path: rebind host callbacks ONLY; never recompile prelude/keep helpers (SPEC §3.1).
        registerHostCallbacks(vm, true);
        const versions = vm.versions;
        fingerprints = {
          qjsWrapperVersion: qjsPkg.version,
          quickjsVersion: versions.quickjs ?? "unknown",
          wasmHash: WASM_HASH,
          extensionHashes: EXTENSION_HASHES,
          preludeHash: PRELUDE_HASH,
        };
        // Restored snapshot may still hold currentRaw from the last committed cell; force clearing on the next cell.
        lastCellHadUnsettledHostCalls = false;
        prevCellHadRawBlocks = true;
        const memoryStats = sampleMemoryStatsTracked(vm);
        respond(cmd.reqId, true, { fingerprints, memoryStats, vars: readVarsSafe(vm) ?? [], meta: readMetaSafe(vm), runtimeExecPath: process.execPath });
        if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
          Bun.gc(false);
        }
        return;
      }

      case "cancel_wakeup": {
        if (vm && activeCell && !activeCell.settled) {
          await finishActiveCellIfReady(vm);
        } else {
          // Clear stale cancel bits when cancel_cell arrived after the cell already settled.
          Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
          Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
        }
        return;
      }

      case "dispose": {
        if (activeCell) {
          clearPendingCellHandles(activeCell);
          activeCell = null;
        }
        if (vm) {
          vm.dispose();
          vm = null;
        }
        respond(cmd.reqId, true, { disposed: true });
        return;
      }
    }
  } catch (err) {
    const reqId = "reqId" in cmd ? cmd.reqId : "";
    if (reqId) {
      respond(reqId, false, undefined, err instanceof Error ? err.message : String(err));
    }
  }
}

port.on("message", (msg: WorkerCommand) => {
  void handleCommand(msg);
});
