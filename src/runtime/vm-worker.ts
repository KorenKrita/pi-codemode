import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Deferred, JSValueHandle, QuickJS as QuickJSType, QuickJSOptions } from "quickjs-wasi";
import type { BindingKind } from "../source/index.ts";
import { PRELUDE_HASH, PRELUDE_SOURCE } from "./bootstrap-code.ts";
import {
  CTRL_CANCEL_SLOT,
  CTRL_INTERRUPT_REASON_SLOT,
  CTRL_SEAL_SLOT,
  INTERRUPT_CANCELLED,
  INTERRUPT_CPU_BUDGET,
  INTERRUPT_NONE,
  type CellOutputEvent,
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
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const key = createHash("sha256")
    .update(JSON.stringify([qjsPkg.version, WASM_HASH, EXTENSION_HASHES, PRELUDE_HASH]))
    .digest("hex")
    .slice(0, 24);
  return join(agentDir, "codemode", "cache", `prelude-${key}.snap.gz`);
}

function isSafeOwnedPrivateDir(dirPath: string, requirePrivateMode: boolean): boolean {
  try {
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if (requirePrivateMode && (st.mode & 0o077) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

function isDirSafeToCreateOrUse(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

function tryReadVerifiedPreludeCache(cachePath: string): Uint8Array | null {
  try {
    const cacheDir = dirname(cachePath);
    const codemodeDir = dirname(cacheDir);
    const agentDir = dirname(codemodeDir);
    if (
      !isSafeOwnedPrivateDir(agentDir, false) ||
      !isSafeOwnedPrivateDir(codemodeDir, false) ||
      !isSafeOwnedPrivateDir(cacheDir, true)
    ) {
      return null;
    }
    const st = lstatSync(cachePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
    if ((st.mode & 0o077) !== 0) return null;
    const raw = readFileSync(cachePath);
    if (raw.byteLength <= 32) return null;
    const storedHash = raw.subarray(0, 32);
    const payload = raw.subarray(32);
    const actualHash = createHash("sha256").update(payload).digest();
    if (!storedHash.equals(actualHash)) return null;
    return decompressGzip(payload);
  } catch {
    return null;
  }
}

function tryWriteVerifiedPreludeCache(cachePath: string, snapBytes: Uint8Array): void {
  const cacheDir = dirname(cachePath);
  const codemodeDir = dirname(cacheDir);
  const agentDir = dirname(codemodeDir);
  let tmpPath = "";
  try {
    // Refuse to follow symlinks or chmod/write through untrusted directories.
    if (!isDirSafeToCreateOrUse(agentDir) || !isDirSafeToCreateOrUse(codemodeDir) || !isDirSafeToCreateOrUse(cacheDir)) {
      return;
    }
    try {
      const existingTarget = lstatSync(cachePath);
      if (existingTarget.isSymbolicLink() || !existingTarget.isFile()) return;
      if (typeof process.getuid === "function" && existingTarget.uid !== process.getuid()) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return;
    }
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (!isSafeOwnedPrivateDir(codemodeDir, false) || !isSafeOwnedPrivateDir(cacheDir, false)) return;
    chmodSync(cacheDir, 0o700);
    const gz = compressGzipL1(snapBytes);
    const digest = createHash("sha256").update(gz).digest();
    const out = Buffer.concat([digest, gz]);
    tmpPath = join(cacheDir, `.tmp-prelude-${process.pid}-${randomBytes(6).toString("hex")}`);
    const fd = openSync(tmpPath, "wx", 0o600);
    try {
      writeFileSync(fd, out);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, cachePath);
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
  wrappedSource: string;
  declaredNames: string[];
  promiseHandle: JSValueHandle;
  pendingCalls: Map<string, Deferred>;
  outputs: CellOutputEvent[];
  cpuBudgetMs: number;
  cpuUsedMs: number;
  sliceStartMs: number;
  interruptTriggered: boolean;
  pumpFatalError: string | null;
  settled: boolean;
}

let activeCell: ActiveCell | null = null;
let nextCallSeq = 1;

function post(event: WorkerEvent): void {
  port!.postMessage(event);
}

function respond(reqId: string, ok: boolean, payload?: unknown, error?: string): void {
  post({ type: "response", reqId, ok, payload, error });
}

function createInterruptHandler(): () => boolean {
  return () => {
    if (Atomics.load(ctrl, CTRL_CANCEL_SLOT) !== 0) {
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

function invokeCellPublish(
  targetVm: QuickJSType,
  declaredNames: readonly string[],
): { publishedBindings: string[]; discardedBindings: string[] } {
  try {
    // Dump directly from QuickJS host API (bypasses guest JSON.stringify / Array.prototype.toJSON tampering).
    const parsed = targetVm
      .evalCode(
        '(() => { const fn = globalThis.__cellPublish; delete globalThis.__cellPublish; return typeof fn === "function" ? fn() : []; })()',
      )
      .consume((h) => targetVm.dump(h));
    const published = Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
    const pubSet = new Set(published);
    const discarded = declaredNames.filter((n) => !pubSet.has(n));
    return { publishedBindings: published, discardedBindings: discarded };
  } catch {
    safeDeletePublish(targetVm);
    return { publishedBindings: [], discardedBindings: [...declaredNames] };
  }
}

function sampleMemoryStats(targetVm: QuickJSType): VmMemoryStats {
  const preGc = targetVm.getAllocatedSize();
  if (preGc > peakAllocatedBytes) peakAllocatedBytes = preGc;
  targetVm.runGC();
  const postGc = targetVm.getAllocatedSize();
  const linearMemoryBytes = targetVm._getMemory().buffer.byteLength;
  const exceedsHardCap = linearMemoryBytes > HARD_LINEAR_CAP_BYTES;
  const bloatDetected =
    linearMemoryBytes > BLOAT_LINEAR_THRESHOLD_BYTES &&
    peakAllocatedBytes - postGc >= BLOAT_MIN_DROP_BYTES &&
    postGc < BLOAT_LIVE_THRESHOLD_BYTES;
  return {
    allocatedBytes: preGc,
    linearMemoryBytes,
    peakAllocatedBytes,
    postGcAllocatedBytes: postGc,
    bloatDetected,
    exceedsHardCap,
  };
}

function readVars(targetVm: QuickJSType): VarSummary[] {
  return JSON.parse(
    targetVm.evalCode("globalThis.__cm_vars_json()").consume((h) => h.toString()),
  ) as VarSummary[];
}

function registerHostCallbacks(targetVm: QuickJSType, isRestore: boolean): void {
  const hostCallHandler = (opHandle?: JSValueHandle, argsJsonHandle?: JSValueHandle) => {
    // Strictly extract all handles synchronously before returning.
    const op = opHandle ? opHandle.toString() : "";
    const argsJson = argsJsonHandle ? argsJsonHandle.toString() : "[]";

    if (!activeCell || activeCell.settled || Atomics.load(ctrl, CTRL_CANCEL_SLOT) !== 0 || Atomics.load(ctrl, CTRL_SEAL_SLOT) !== 0) {
      throw new Error("Cell admission closed: cannot start new host call");
    }

    // NEVER pass a native Promise to hostToHandle(): create an explicit Deferred so
    // resolution NEVER auto-drains executePendingJobs() (SPEC §2.3).
    const deferred = targetVm.newPromise();
    const callId = `c${nextCallSeq++}`;
    activeCell.pendingCalls.set(callId, deferred);
    post({ type: "host_call", callId, op, argsJson });
    return deferred.handle;
  };

  const hostSyncHandler = (kindHandle?: JSValueHandle, payloadJsonHandle?: JSValueHandle) => {
    const kind = kindHandle ? kindHandle.toString() : "";
    const payloadJson = payloadJsonHandle ? payloadJsonHandle.toString() : "{}";
    if (kind === "all_tools") {
      return targetVm.newString(cachedAllToolsJson);
    }
    if (activeCell && (kind === "text" || kind === "console")) {
      const parsed = JSON.parse(payloadJson) as { text?: string; level?: "log" | "warn" | "error" | "info" };
      const evt: CellOutputEvent =
        kind === "text"
          ? { kind: "text", text: String(parsed.text ?? "") }
          : { kind: "console", level: parsed.level ?? "log", text: String(parsed.text ?? "") };
      activeCell.outputs.push(evt);
      post({ type: "output", event: evt });
    }
    if (kind === "forget") {
      try {
        const parsed = JSON.parse(payloadJson) as { name?: string };
        if (typeof parsed.name === "string" && parsed.name) {
          post({ type: "forget_notice", name: parsed.name });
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

  if (isRestore) {
    targetVm.registerHostCallback("__cm_host_call", hostCallHandler);
    targetVm.registerHostCallback("__cm_host_sync", hostSyncHandler);
    targetVm.registerHostCallback("__cm_compile_kept", compileKeptHandler);
  } else {
    const hAsync = targetVm.newFunction("__cm_host_call", hostCallHandler);
    const hSync = targetVm.newFunction("__cm_host_sync", hostSyncHandler);
    const hKeep = targetVm.newFunction("__cm_compile_kept", compileKeptHandler);
    try {
      targetVm.setProp(targetVm.global, "__cm_host_call", hAsync);
      targetVm.setProp(targetVm.global, "__cm_host_sync", hSync);
      targetVm.setProp(targetVm.global, "__cm_compile_kept", hKeep);
      targetVm
        .evalCode(`
          Object.defineProperty(globalThis, "__cm_host_call", { writable: false, configurable: false, enumerable: false });
          Object.defineProperty(globalThis, "__cm_host_sync", { writable: false, configurable: false, enumerable: false });
          Object.defineProperty(globalThis, "__cm_compile_kept", { writable: false, configurable: false, enumerable: false });
        `)
        .dispose();
    } finally {
      hAsync.dispose();
      hSync.dispose();
      hKeep.dispose();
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
      if (Atomics.load(ctrl, CTRL_CANCEL_SLOT) !== 0) {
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
  try {
    cell.promiseHandle.dispose();
  } catch {
    // Ignore already-disposed handle.
  }
}

function extractCellLocation(stackText: string | undefined, wrappedSource: string): string | null {
  if (!stackText) return null;
  const kept = /\bkept:([^:\n)]+)\.js:(\d+)(?::(\d+))?/.exec(stackText);
  const keptLoc = kept ? `kept helper ${kept[1]} line ${kept[2]}${kept[3] ? `:${kept[3]}` : ""}` : null;
  const m = /\bcell\.js:(\d+)(?::(\d+))?/.exec(stackText);
  if (!m) return keptLoc;
  // cell-wrapper prepends a 1-line async IIFE header before user line 1.
  const stackLine = Number(m[1]);
  let cellLoc = `cell line ${Math.max(1, stackLine - 1)}`;
  if (m[2]) {
    const line = wrappedSource.split(/\r\n|[\r\n\u2028\u2029]/, stackLine)[stackLine - 1];
    if (line !== undefined) {
      // QuickJS reports a one-based UTF-8 byte column; JS source excerpts use UTF-16 offsets.
      const byteColumn = Number(m[2]);
      let bytes = 1, column = 1;
      for (const ch of line) {
        if (bytes >= byteColumn) break;
        bytes += Buffer.byteLength(ch);
        column += ch.length;
      }
      cellLoc = `${cellLoc}:${column}`;
    }
  }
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
): { message: string; errorCode?: string } {
  const base = errHandle.toString() || "Unknown guest error";
  let errorCode: string | undefined;
  try {
    targetVm.setProp(targetVm.global, "__cm_tmp_err", errHandle);
    // Avoid calling guest globalThis.JSON.stringify, which user code may override or break.
    const packed = targetVm
      .evalCode(
        "(() => { const e = globalThis.__cm_tmp_err; delete globalThis.__cm_tmp_err; const n = e && typeof e.name === 'string' ? e.name : ''; const s = e && typeof e.stack === 'string' ? e.stack : ''; return n + '\\0' + s; })()",
      )
      .consume((h) => h.toString());
    const sepIdx = packed.indexOf("\0");
    const errName = sepIdx >= 0 ? packed.slice(0, sepIdx) : "";
    const stack = sepIdx >= 0 ? packed.slice(sepIdx + 1) : "";
    if (errName === "SyntaxError" && isNativeJsonParseStack(stack)) {
      errorCode = "JSON_PARSE";
    }
    const loc = extractCellLocation(stack, wrappedSource);
    if (loc && !/ \((?:cell line \d+(?::\d+)?(?:; in kept helper [^\s)]+ line \d+(?::\d+)?)?|kept helper [^\s)]+ line \d+(?::\d+)?)\)$/.test(base)) {
      return { message: `${base} (${loc})`, ...(errorCode ? { errorCode } : {}) };
    }
  } catch {
    try {
      targetVm.evalCode("delete globalThis.__cm_tmp_err;").dispose();
    } catch {
      // Ignore cleanup failure on OOM/disposed VM.
    }
  }
  return { message: base, ...(errorCode ? { errorCode } : {}) };
}

function safeDeletePublish(targetVm: QuickJSType): void {
  try {
    targetVm.evalCode("globalThis.__cm_end_cell(); delete globalThis.__cellPublish;").dispose();
  } catch {
    // Best effort if VM is OOM/disposed.
  }
}

const MAX_RETURN_DEPTH = 64;

function sanitizeReturnValue(val: unknown, ancestors = new Set<object>(), depth = 0): unknown {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === "string" || t === "number" || t === "boolean") return val;
  if (t === "bigint") return `${val}n`;
  if (t === "symbol") return String(val);
  if (t === "function") {
    const name = (val as { name?: string }).name;
    return name ? `[Function: ${name}]` : "[Function]";
  }
  if (t !== "object") return String(val);
  const obj = val as object;
  if (ancestors.has(obj)) return "[Circular]";
  if (depth >= MAX_RETURN_DEPTH) return "[MaxDepth]";
  if (obj instanceof Date) {
    return Number.isNaN(obj.getTime()) ? "Invalid Date" : obj.toISOString();
  }
  if (obj instanceof RegExp) return obj.toString();
  if (obj instanceof Error) {
    const out: Record<string, unknown> = { name: obj.name, message: obj.message };
    ancestors.add(obj);
    try {
      for (const [k, v] of Object.entries(obj)) {
        out[k] = sanitizeReturnValue(v, ancestors, depth + 1);
      }
    } finally {
      ancestors.delete(obj);
    }
    return out;
  }
  if (ArrayBuffer.isView(obj)) {
    if (obj instanceof DataView) return Array.from(new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength));
    return Array.from(obj as unknown as ArrayLike<number | bigint>, (item) =>
      typeof item === "bigint" ? `${item}n` : item,
    );
  }
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => sanitizeReturnValue(item, ancestors, depth + 1));
    }
    if (obj instanceof Set) {
      return Array.from(obj, (item) => sanitizeReturnValue(item, ancestors, depth + 1));
    }
    if (obj instanceof Map) {
      return Array.from(obj.entries(), ([k, v]) => [
        sanitizeReturnValue(k, ancestors, depth + 1),
        sanitizeReturnValue(v, ancestors, depth + 1),
      ]);
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      try {
        out[key] = sanitizeReturnValue((obj as Record<string, unknown>)[key], ancestors, depth + 1);
      } catch (err) {
        out[key] = `[Thrown: ${err instanceof Error ? err.message : String(err)}]`;
      }
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

function captureReturnHandle(
  targetVm: QuickJSType,
  handle: JSValueHandle,
  cell: ActiveCell,
): unknown {
  targetVm.setProp(targetVm.global, "__cm_tmp_res", handle);
  const unawaitedKeys = targetVm
    .evalCode(
      `(() => {
        const v = globalThis.__cm_tmp_res;
        globalThis.__cm_set_last_result(v);
        delete globalThis.__cm_tmp_res;
        if (!v || typeof v !== "object" || Array.isArray(v)) return "";
        const keys = Object.keys(v).filter((k) => {
          try {
            const p = v[k];
            return p && (p instanceof Promise || typeof p.then === "function");
          } catch { return false; }
        });
        return keys.length ? keys.join(", ") : "";
      })()`,
    )
    .consume((h) => h.toString());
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
    return jsonText === "" ? undefined : JSON.parse(jsonText);
  } catch {
    try {
      targetVm.evalCode("delete globalThis.__cm_tmp_res;").dispose();
    } catch {
      // ignore cleanup failure
    }
    try {
      return sanitizeReturnValue(targetVm.dump(handle));
    } catch {
      return "[Unserializable return value]";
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
    clearPendingCellHandles(cell);
    Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
    Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
    safeDeletePublish(targetVm);
    const isOom = /out of memory/i.test(cell.pumpFatalError);
    respond(cell.reqId, true, {
      ok: false,
      error: cell.pumpFatalError,
      errorKind: isOom ? "oom" : "runtime",
      publishedBindings: [],
      discardedBindings: cell.declaredNames,
      outputs: cell.outputs,
      lintWarnings: [],
      memoryStats: sampleMemoryStatsTracked(targetVm),
      vars: readVarsSafe(targetVm),
      meta: readMetaSafe(targetVm),
      vmDisposed: false,
      exitedEarly: false,
      sealed: false,
    });
    return;
  }

  // 2. Check cancellation or CPU budget interrupt
  const reason = Atomics.load(ctrl, CTRL_INTERRUPT_REASON_SLOT);
  if (cell.interruptTriggered || Atomics.load(ctrl, CTRL_CANCEL_SLOT) !== 0 || reason !== INTERRUPT_NONE) {
    cell.settled = true;
    activeCell = null;
    clearPendingCellHandles(cell);
    Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
    Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
    safeDeletePublish(targetVm);
    const isCpu = reason === INTERRUPT_CPU_BUDGET;
    respond(cell.reqId, true, {
      ok: false,
      error: isCpu ? `Guest CPU budget exceeded (${cell.cpuBudgetMs} ms)` : "Cell execution cancelled",
      errorKind: isCpu ? "cpu_budget" : "cancelled",
      publishedBindings: [],
      discardedBindings: cell.declaredNames,
      outputs: cell.outputs,
      lintWarnings: [],
      memoryStats: sampleMemoryStatsTracked(targetVm),
      vars: readVarsSafe(targetVm),
      meta: readMetaSafe(targetVm),
      vmDisposed: false,
      exitedEarly: false,
      sealed: false,
    });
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

  // Safe to resolve synchronously because state !== 0 (does not enter promiseWaiters).
  const settled = await targetVm.resolvePromise(cell.promiseHandle);
  clearPendingCellHandles(cell);

  if ("value" in settled) {
    let val: unknown;
    let pubResult: { publishedBindings: string[]; discardedBindings: string[] } = {
      publishedBindings: [],
      discardedBindings: [...cell.declaredNames],
    };
    try {
      // Commit __cellPublish ONLY on fulfillment with zero pump errors (SPEC §2.4).
      pubResult = invokeCellPublish(targetVm, cell.declaredNames);
      val = captureReturnHandle(targetVm, settled.value, cell);
    } finally {
      settled.value.dispose();
    }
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
    });
    return;
  }

  // Rejected: check exit() sentinel
  let isExit = false;
  let errText = "Cell rejected";
  let errCode: string | undefined;
  try {
    targetVm.setProp(targetVm.global, "__cm_tmp_err", settled.error);
    isExit = targetVm.evalCode("Boolean(globalThis.__cm_is_exit_sentinel(globalThis.__cm_tmp_err))").consume((h) => h.toBoolean());
    targetVm.evalCode("delete globalThis.__cm_tmp_err;").dispose();
    if (!isExit) {
      const formatted = formatGuestErrorHandle(targetVm, settled.error, cell.wrappedSource);
      errText = formatted.message;
      errCode = formatted.errorCode;
    }
  } finally {
    settled.error.dispose();
  }

  if (isExit) {
    const pubResult = invokeCellPublish(targetVm, cell.declaredNames);
    let val: unknown = undefined;
    const hasExitVal = targetVm.evalCode("Boolean(globalThis.__cm_exit_has_value())").consume((h) => h.toBoolean());
    if (hasExitVal) {
      const exitHandle = targetVm.evalCode("globalThis.__cm_take_exit_value()");
      try {
        val = captureReturnHandle(targetVm, exitHandle, cell);
      } finally {
        exitHandle.dispose();
      }
    } else {
      targetVm.evalCode("globalThis.__cm_set_last_result(undefined)").dispose();
    }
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
    });
    return;
  }

  safeDeletePublish(targetVm);
  const isOom = /out of memory/i.test(errText);
  respond(cell.reqId, true, {
    ok: false,
    error: errText,
    errorKind: isOom ? "oom" : "runtime",
    ...(errCode ? { errorCode: errCode } : {}),
    publishedBindings: [],
    discardedBindings: cell.declaredNames,
    outputs: cell.outputs,
    lintWarnings: [],
    memoryStats: sampleMemoryStatsTracked(targetVm),
    vars: readVarsSafe(targetVm),
    meta: readMetaSafe(targetVm),
    vmDisposed: false,
    exitedEarly: false,
    sealed: false,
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
              memoryLimit: cmd.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES,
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
            memoryLimit: cmd.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES,
            interruptHandler: createInterruptHandler(),
          });
          registerHostCallbacks(vm, false);
          vm.evalCode(PRELUDE_SOURCE, "bootstrap.js", EvalFlags.TYPE_GLOBAL).dispose();
          if (cachePath) {
            try {
              tryWriteVerifiedPreludeCache(cachePath, QuickJS.serializeSnapshot(vm.snapshot()));
            } catch {
              // Non-fatal: cache is purely an optimization.
            }
          }
        }

        // Warmed JIT self-check (120k loop: ~6ms under JIT vs >60ms interpreted)
        const t0 = performance.now();
        vm.evalCode("let __s = 0; for (let __i = 0; __i < 120000; __i++) __s += __i; __s;").dispose();
        const jitWarmupMs = +(performance.now() - t0).toFixed(2);

        const versions = vm.versions;
        fingerprints = {
          qjsWrapperVersion: qjsPkg.version,
          quickjsVersion: versions.quickjs ?? "unknown",
          wasmHash: WASM_HASH,
          extensionHashes: EXTENSION_HASHES,
          preludeHash: PRELUDE_HASH,
        };

        prevCellHadRawBlocks = false;
        const memoryStats = sampleMemoryStatsTracked(vm);
        respond(cmd.reqId, true, {
          jitWarmupMs,
          jitHealthy: jitWarmupMs < 35,
          fingerprints,
          memoryStats,
        });
        return;
      }

      case "run_cell": {
        if (!vm) throw new Error("VM not initialized");
        if (activeCell) throw new Error("Another cell is already executing in this VM");

        Atomics.store(ctrl, CTRL_CANCEL_SLOT, 0);
        Atomics.store(ctrl, CTRL_SEAL_SLOT, 0);
        Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_NONE);
        guestDirtySinceLastSample = true;

        // Inject raw blocks (when present or clearing prior cell) + begin cell in one eval.
        const hasRaw = Object.keys(cmd.rawBlocks).length > 0;
        if (hasRaw || prevCellHadRawBlocks) {
          vm.evalCode(`globalThis.__cm_set_raw(${JSON.stringify(JSON.stringify(cmd.rawBlocks))});globalThis.__cm_begin_cell();`).dispose();
          prevCellHadRawBlocks = hasRaw;
        } else {
          vm.evalCode("globalThis.__cm_begin_cell();").dispose();
        }

        const cell: ActiveCell = {
          reqId: cmd.reqId,
          wrappedSource: cmd.wrappedSource,
          declaredNames: cmd.declaredNames,
          promiseHandle: vm.undefined, // replaced immediately below
          pendingCalls: new Map(),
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
          cell.promiseHandle = vm.evalCode(cmd.wrappedSource, "cell.js", EvalFlags.TYPE_GLOBAL);
          cell.cpuUsedMs += performance.now() - cell.sliceStartMs;
        } catch (err) {
          cell.settled = true;
          activeCell = null;
          safeDeletePublish(vm);
          const rawMsg = err instanceof Error ? err.message : String(err);
          const syncLoc = err instanceof Error ? extractCellLocation(err.stack, cmd.wrappedSource) : null;
          const msg = syncLoc && !/ \((?:cell line \d+(?::\d+)?(?:; in kept helper [^\s)]+ line \d+(?::\d+)?)?|kept helper [^\s)]+ line \d+(?::\d+)?)\)$/.test(rawMsg) ? `${rawMsg} (${syncLoc})` : rawMsg;
          const reason = Atomics.load(ctrl, CTRL_INTERRUPT_REASON_SLOT);
          let errorKind: "oom" | "cancelled" | "cpu_budget" | "runtime" = "runtime";
          if (reason === INTERRUPT_CANCELLED || Atomics.load(ctrl, CTRL_CANCEL_SLOT) !== 0) {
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
            discardedBindings: cell.declaredNames,
            outputs: cell.outputs,
            lintWarnings: [],
            memoryStats: sampleMemoryStatsTracked(vm),
            vars: readVarsSafe(vm),
            meta: readMetaSafe(vm),
            vmDisposed: false,
            exitedEarly: false,
            sealed: false,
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

        // Critical R3 invariant: if cancelled or sealed, NEVER settle deferred or pump microtasks!
        if (Atomics.load(ctrl, CTRL_CANCEL_SLOT) !== 0 || Atomics.load(ctrl, CTRL_SEAL_SLOT) !== 0) {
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
        });
        respond(cmd.reqId, true, { sealed: true, reason: cmd.reason });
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
        vm.evalCode(`globalThis.__cm_sync_adapter_globals(${JSON.stringify(cmd.namesJson || "[]")})`).dispose();
        respond(cmd.reqId, true, { ok: true });
        return;
      }

      case "export_snapshot": {
        if (!vm) throw new Error("VM not initialized");
        if (activeCell) throw new Error("Refusing snapshot: VM is not quiescent (cell active)");
        if (vm._getExports().qjs_is_job_pending()) {
          throw new Error("Refusing snapshot: VM is not quiescent (pending microtasks)");
        }
        const canReuse = Boolean(cmd.reuseLastStats && !guestDirtySinceLastSample && lastSampledMemoryStats && lastSampledVars);
        const memoryStats = canReuse ? lastSampledMemoryStats! : sampleMemoryStatsTracked(vm);
        const vars = canReuse ? lastSampledVars! : readVars(vm);
        lastSampledVars = vars;
        const snapBytes = QuickJS.serializeSnapshot(vm.snapshot());
        const portableDataJson = readPortableDataSafe(vm);
        if (canReuse && cmd.metadataHashHex && /^[a-f0-9]{64}$/.test(cmd.metadataHashHex)) {
          const prefix = Buffer.from(cmd.metadataHashHex, "hex");
          const bound = new Uint8Array(prefix.byteLength + snapBytes.byteLength);
          bound.set(prefix, 0);
          bound.set(snapBytes, prefix.byteLength);
          const gz = compressGzipL1(bound);
          respond(cmd.reqId, true, {
            snapshotBase64: "",
            snapshotGzipBase64: gz.toString("base64"),
            ...(portableDataJson !== undefined ? { portableDataJson } : {}),
            memoryStats,
            fingerprints: fingerprints!,
            vars,
          });
          return;
        }
        respond(cmd.reqId, true, {
          snapshotBase64: Buffer.from(snapBytes).toString("base64"),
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
        const payloadJson = readPortableDataSafe(vm, cmd.maxBytes ?? 4 * 1024 * 1024);
        if (!payloadJson) throw new Error("Failed to export portable VM data");
        respond(cmd.reqId, true, { payloadJson, vars: readVarsSafe(vm) ?? [] });
        return;
      }

      case "import_portable_data": {
        if (!vm) throw new Error("VM not initialized");
        if (activeCell) throw new Error("Cannot import portable data while cell is active");
        guestDirtySinceLastSample = true;
        const rawRes = vm
          .evalCode(`globalThis.__cm_import_portable_json(${JSON.stringify(cmd.payloadJson)})`)
          .consume((h) => h.toString());
        const parsed = JSON.parse(rawRes) as { imported: string[] };
        respond(cmd.reqId, true, {
          imported: parsed.imported ?? [],
          vars: readVarsSafe(vm) ?? [],
          meta: readMetaSafe(vm),
        });
        return;
      }

      case "restore_snapshot": {
        if (activeCell) throw new Error("Cannot restore snapshot while cell is active");
        if (vm) {
          vm.dispose();
          vm = null;
        }
        peakAllocatedBytes = 0;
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
        prevCellHadRawBlocks = true;
        const memoryStats = sampleMemoryStatsTracked(vm);
        respond(cmd.reqId, true, { fingerprints, memoryStats, vars: readVarsSafe(vm) ?? [], meta: readMetaSafe(vm) });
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
