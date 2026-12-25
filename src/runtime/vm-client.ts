import { spawn, type ChildProcess } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { dirname } from "node:path";
import { resolvePackageFile } from "../resolve-package-file.ts";
import { recordObservedRuntimeExecPath, resolveChildRuntime } from "../resolve-runtime.ts";
import { MAX_JS_OUTPUT_BYTES } from "../jobs/protocol.ts";

function sliceUtf8Tail(buffer: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let start = Math.max(0, buffer.length - maxBytes);
  if (start > 0) {
    while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  }
  let sliced = buffer.subarray(start);
  let text = sliced.toString("utf8");
  while (Buffer.byteLength(text, "utf8") > maxBytes && sliced.length > 0) {
    sliced = sliced.subarray(1);
    while (sliced.length > 0 && (sliced[0]! & 0xc0) === 0x80) sliced = sliced.subarray(1);
    text = sliced.toString("utf8");
  }
  return text;
}
import {
  CellWrapError,
  parseCellOptions,
  stripPostludeRawBlocks,
  wrapCellSource,
  type BindingKind,
} from "../source/index.ts";
import type {
  CellExecResult,
  CellOutputEvent,
  CompactVmResult,
  HostBridgeHandler,
  HostToParentMessage,
  ParentToHostMessage,
  PortableExportResult,
  RunCellOptions,
  SnapshotExportResult,
  VarSummary,
  VmArtifactFingerprints,
  VmInitInfo,
  VmMemoryStats,
} from "./protocol.ts";

const SCRUBBED_ENV_EXACT = new Set([
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
]);

const SCRUBBED_ENV_PREFIXES = ["DYLD_", "AWS_", "PI_SECRET_", "T3_SECRET_"];

export function scrubVmChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SCRUBBED_ENV_EXACT.has(key)) continue;
    if (SCRUBBED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    clean[key] = value;
  }
  clean.BUN_BE_BUN = "1";
  // Keep lightweight VMs on BBQ unless the caller opts into faster Wasm tiering.
  if (clean.BUN_JSC_useOMGJIT === undefined) {
    clean.BUN_JSC_useOMGJIT = baseEnv.PI_CODEMODE_WASM_OMG === "1" ? "1" : "0";
  }
  return clean;
}

export interface VmClientOptions {
  execPath?: string;
  memoryLimitBytes?: number;
  defaultCpuBudgetMs?: number;
  defaultWallTimeoutMs?: number;
  stderrLogPath?: string;
  bridge?: HostBridgeHandler;
  onOutput?: (event: CellOutputEvent) => void;
}

interface PendingReq {
  child: ChildProcess;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export class VmClient {
  private readonly explicitExecPath?: string;
  private activeExecPath: string | null = null;
  private readonly memoryLimitBytes?: number;
  private readonly defaultCpuBudgetMs: number;
  private readonly defaultWallTimeoutMs: number;
  private readonly stderrLogPath?: string;
  private bridge: HostBridgeHandler;
  private onOutput?: (event: CellOutputEvent) => void;
  private onForget?: (name: string, includeKept?: boolean, all?: boolean) => void;

  private child: ChildProcess | null = null;
  private initInfo: VmInitInfo | null = null;
  private cachedMeta: Record<string, BindingKind> | null = null;
  private lastAllToolsJson: string | null = null;
  private lastAdapterGlobalsJson: string | null = null;
  private adapterProtectedGlobals = new Set<string>();
  private currentKeepCallShadows: {
    byName: Record<string, { any: string[]; nested: string[] }>;
    fallback: { any: string[]; nested: string[] };
  } = { byName: {}, fallback: { any: [], nested: [] } };

  getCurrentKeepCallShadows(): {
    byName: Record<string, { any: string[]; nested: string[] }>;
    fallback: { any: string[]; nested: string[] };
  } {
    return this.currentKeepCallShadows;
  }
  private pendingReqs = new Map<string, PendingReq>();
  private startingPromise: Promise<VmInitInfo> | null = null;
  private reqSeq = 1;
  private disposed = false;
  private activeWallExtender: ((minRemainingMs: number) => boolean) | null = null;

  constructor(options: VmClientOptions = {}) {
    this.explicitExecPath = options.execPath;
    this.memoryLimitBytes = options.memoryLimitBytes;
    this.defaultCpuBudgetMs = options.defaultCpuBudgetMs ?? 30_000;
    this.defaultWallTimeoutMs = options.defaultWallTimeoutMs ?? 120_000;
    this.stderrLogPath = options.stderrLogPath;
    this.bridge =
      options.bridge ??
      (async (op: string) => {
        throw new Error(`No host bridge configured for operation "${op}"`);
      });
    this.onOutput = options.onOutput;
  }

  setBridge(bridge: HostBridgeHandler): void {
    this.bridge = bridge;
  }

  setOutputListener(listener: ((event: CellOutputEvent) => void) | undefined): void {
    this.onOutput = listener;
  }

  setForgetListener(listener: ((name: string, includeKept?: boolean, all?: boolean) => void) | undefined): void {
    this.onForget = listener;
  }

  get isRunning(): boolean {
    return this.child !== null && !this.disposed;
  }

  /**
   * Extends the default wall-clock timeout for the currently running cell when an explicit
   * shell `.timeout(ms)` or `.waitFor(ms)` legitimately needs longer than the default 120s.
   * Never overrides an explicit `// @options: {"timeout_ms": ...}` or `options.wallTimeoutMs`.
   */
  extendDefaultWallTimeout(minRemainingMs: number): boolean {
    if (!this.activeWallExtender || !Number.isFinite(minRemainingMs) || minRemainingMs <= 0) {
      return false;
    }
    return this.activeWallExtender(minRemainingMs);
  }

  get info(): VmInitInfo | null {
    return this.initInfo;
  }

  get runtimeExecPath(): string | null {
    return this.initInfo?.runtimeExecPath ?? this.activeExecPath;
  }

  private rejectPendingForChild(target: ChildProcess, reason: string): void {
    for (const [reqId, req] of this.pendingReqs) {
      if (req.child === target) {
        this.pendingReqs.delete(reqId);
        req.reject(new Error(reason));
      }
    }
  }

  private spawnHostChild(): { child: ChildProcess; logFd: number | null; launchedExecPath: string; isFallbackSelf: boolean } {
    let logFd: number | null = null;
    const hostPath = resolvePackageFile("./vm-host.ts", import.meta.url, "src/runtime/vm-host.ts");
    const stderrTarget: "ignore" | number = this.stderrLogPath
      ? (logFd = openSync(this.stderrLogPath, "a", 0o600))
      : "ignore";
    let runtime: { execPath: string; isFallbackSelf: boolean };
    if (this.explicitExecPath !== undefined) {
      if (!this.explicitExecPath.trim()) {
        throw new Error(`VmClient execPath cannot be empty (runtime=${this.explicitExecPath})`);
      }
      runtime = { execPath: this.explicitExecPath, isFallbackSelf: false };
    } else {
      runtime = resolveChildRuntime();
    }
    const launchedExecPath = runtime.execPath;
    this.activeExecPath = launchedExecPath;

    const child = spawn(launchedExecPath, [hostPath], {
      cwd: dirname(hostPath),
      env: scrubVmChildEnv(process.env),
      stdio: ["ignore", "ignore", stderrTarget, "ipc"],
      windowsHide: true,
    });
    this.child = child;

    child.on("message", (msg: HostToParentMessage) => {
      if (this.child !== child) return;
      this.handleChildMessage(child, msg);
    });

    child.on("error", (err: Error) => {
      const reason = `vm-host spawn error (runtime=${launchedExecPath}): ${err?.message ?? String(err)}`;
      if (this.child === child) {
        this.child = null;
        this.initInfo = null;
        this.cachedMeta = null;
        this.lastAllToolsJson = null;
        this.lastAdapterGlobalsJson = null;
      }
      this.rejectPendingForChild(child, reason);
    });

    child.on("exit", (code, signal) => {
      const reason = `vm-host exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"}, runtime=${launchedExecPath})`;
      if (this.child === child) {
        this.child = null;
        this.initInfo = null;
        this.cachedMeta = null;
        this.lastAllToolsJson = null;
        this.lastAdapterGlobalsJson = null;
      }
      this.rejectPendingForChild(child, reason);
    });

    return { child, logFd, launchedExecPath, isFallbackSelf: runtime.isFallbackSelf };
  }

  async ensureStarted(): Promise<VmInitInfo> {
    if (this.disposed) {
      throw new Error("VmClient has been disposed");
    }
    if (this.child && this.initInfo) {
      return this.initInfo;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }

    let settled = false;
    let startPromise!: Promise<VmInitInfo>;
    startPromise = (async (): Promise<VmInitInfo> => {
      let logFd: number | null = null;
      let spawned: ChildProcess | null = null;
      try {
        const res = this.spawnHostChild();
        spawned = res.child;
        logFd = res.logFd;

        const info = (await this.sendRequestForChild(spawned, {
          type: "init",
          memoryLimitBytes: this.memoryLimitBytes,
        })) as VmInitInfo;
        if (this.disposed || this.child !== spawned) {
          try {
            spawned.kill("SIGKILL");
          } catch {
            // ignore
          }
          throw new Error(this.disposed ? "VmClient has been disposed" : "vm-host was replaced during startup");
        }
        if (this.explicitExecPath === undefined && !res.isFallbackSelf && info.runtimeExecPath) {
          recordObservedRuntimeExecPath(res.launchedExecPath, info.runtimeExecPath);
        }
        this.initInfo = info;
        this.cachedMeta = {};
        this.lastAllToolsJson = null;
        this.lastAdapterGlobalsJson = null;
        return info;
      } catch (err) {
        if (spawned && this.child === spawned) {
          this.child = null;
          this.initInfo = null;
          try {
            spawned.kill("SIGKILL");
          } catch {
            // ignore
          }
          this.rejectPendingForChild(spawned, err instanceof Error ? err.message : String(err));
        }
        throw err;
      } finally {
        settled = true;
        if (logFd !== null) {
          closeSync(logFd);
        }
        if (this.startingPromise === startPromise) {
          this.startingPromise = null;
        }
      }
    })();

    if (!settled) {
      this.startingPromise = startPromise;
    }
    return startPromise;
  }

  validateCellSyntax(
    jsSource: string,
    opts?: {
      acmGraft?: RunCellOptions["acmGraft"];
      protectedKeptNames?: Iterable<string>;
    },
  ): { ok: true } | { ok: false; error: string } {
    try {
      const stripped = stripPostludeRawBlocks(jsSource);
      if (Object.keys(stripped.rawBlocks).length > 0) {
        return { ok: false, error: "Repaired JS source must not introduce postlude raw blocks" };
      }
      parseCellOptions(stripped.jsSource);
      const wrapped = wrapCellSource(stripped.jsSource, this.cachedMeta ?? {}, {
        barrierAware: true,
        protectedGlobalNames: this.adapterProtectedGlobals,
        acmGraft: opts?.acmGraft,
      });
      if (opts?.protectedKeptNames) {
        const protectedSet = new Set(opts.protectedKeptNames);
        for (const decl of wrapped.declaredBindings) {
          if (protectedSet.has(decl.name)) {
            return {
              ok: false,
              error: `Cannot redeclare active kept helper "${decl.name}" at line ${decl.line}:${decl.column}`,
            };
          }
        }
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async runCell(options: RunCellOptions): Promise<CellExecResult> {
    await this.ensureStarted();

    // 1. Strip postlude raw blocks FIRST (SPEC §5.3)
    const stripped = stripPostludeRawBlocks(options.source);
    const parsedOpts = parseCellOptions(stripped.jsSource);
    const rawBlocks: Record<string, string> = {
      ...stripped.rawBlocks,
      ...(options.rawBlocks ?? {}),
    };

    if (options.signal?.aborted) {
      return {
        ok: false,
        error: "Cell execution cancelled",
        errorKind: "cancelled",
        publishedBindings: [],
        discardedBindings: [],
        outputs: [],
        lintWarnings: [],
        memoryStats: {
          allocatedBytes: 0,
          linearMemoryBytes: 0,
          peakAllocatedBytes: 0,
          postGcAllocatedBytes: 0,
          bloatDetected: false,
          exceedsHardCap: false,
        },
        vmDisposed: false,
        exitedEarly: false,
        sealed: false,
      };
    }

    // 2. Fetch existing bindings meta (cached locally after init/cell/restore) & wrap cell
    const meta = this.cachedMeta ?? ((await this.sendRequest({ type: "get_meta" })) as Record<string, BindingKind>);
    const wrapped = wrapCellSource(stripped.jsSource, meta, {
      barrierAware: true,
      protectedGlobalNames: this.adapterProtectedGlobals,
      acmGraft: options.acmGraft,
    });
    if (options.protectedKeptNames) {
      const protectedSet = new Set(options.protectedKeptNames);
      for (const decl of wrapped.declaredBindings) {
        if (protectedSet.has(decl.name)) {
          throw new CellWrapError(
            `Cannot redeclare active kept helper "${decl.name}" at line ${decl.line}:${decl.column} (call forget("${decl.name}") first or keep("${decl.name}", fn) to update it)`,
            decl.line,
            decl.column,
          );
        }
      }
    }
    if (options.signal?.aborted) {
      return {
        ok: false,
        error: "Cell execution cancelled",
        errorKind: "cancelled",
        publishedBindings: [],
        discardedBindings: wrapped.declaredBindings.map((b) => b.name),
        outputs: [],
        lintWarnings: wrapped.lintWarnings,
        memoryStats: {
          allocatedBytes: 0,
          linearMemoryBytes: 0,
          peakAllocatedBytes: 0,
          postGcAllocatedBytes: 0,
          bloatDetected: false,
          exceedsHardCap: false,
        },
        vmDisposed: false,
        exitedEarly: false,
        sealed: false,
      };
    }
    this.currentKeepCallShadows = wrapped.keepCallShadows;
    const cpuBudgetMs = options.cpuBudgetMs ?? this.defaultCpuBudgetMs;
    const explicitWallTimeout = options.wallTimeoutMs !== undefined || parsedOpts.options.timeout_ms !== undefined;
    const wallTimeoutMs = options.wallTimeoutMs ?? parsedOpts.options.timeout_ms ?? this.defaultWallTimeoutMs;
    const MAX_WALL_EXTENSION_MS = 30 * 60 * 1000 + 30_000;

    const onAbort = (): void => {
      this.cancelCurrentCell();
    };
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let wallTimedOut = false;
    const cellStartedAt = performance.now();
    let effectiveWallTimeoutMs = wallTimeoutMs;
    let wallDeadline = wallTimeoutMs > 0 ? cellStartedAt + wallTimeoutMs : 0;

    const armWallTimer = (delayMs: number): void => {
      if (wallTimer) clearTimeout(wallTimer);
      wallTimer = setTimeout(() => {
        wallTimedOut = true;
        this.cancelCurrentCell();
        // Hard SIGKILL fallback if worker refuses to exit within 2s after cancel.
        killTimer = setTimeout(() => {
          this.killChildNow();
        }, 2_000);
      }, delayMs);
    };

    if (!explicitWallTimeout && wallTimeoutMs > 0) {
      this.activeWallExtender = (minRemainingMs: number): boolean => {
        if (wallTimedOut) return false;
        const now = performance.now();
        const clampedRemaining = Math.min(Math.trunc(minRemainingMs), MAX_WALL_EXTENSION_MS);
        const maxAbsoluteDeadline = cellStartedAt + MAX_WALL_EXTENSION_MS;
        const targetDeadline = Math.min(now + clampedRemaining, maxAbsoluteDeadline);
        if (targetDeadline <= wallDeadline) return false;
        wallDeadline = targetDeadline;
        effectiveWallTimeoutMs = Math.max(effectiveWallTimeoutMs, Math.round(wallDeadline - cellStartedAt));
        armWallTimer(Math.max(1, Math.ceil(wallDeadline - now)));
        return true;
      };
    }

    try {
      const execPromise = this.sendRequest({
        type: "run_cell",
        wrappedSource: wrapped.wrappedSource,
        declaredNames: wrapped.declaredBindings.map((b) => b.name),
        rawBlocks,
        cpuBudgetMs,
        ...(wrapped.sourceMap ? { sourceMap: wrapped.sourceMap } : {}),
      }) as Promise<CellExecResult>;

      if (wallTimeoutMs > 0) {
        armWallTimer(wallTimeoutMs);
      }

      const result = await execPromise;
      const vmRunMs = options.measureVmRun === true ? performance.now() - cellStartedAt : undefined;
      this.cachedMeta = result.meta ? { ...result.meta } : null;
      const adjusted =
        wallTimedOut && !result.ok && result.errorKind === "cancelled"
          ? {
              ...result,
              errorKind: "timeout" as const,
              error: `Cell wall timeout exceeded (${effectiveWallTimeoutMs} ms); use $(cmd).background({ wake: true }) for long-running work or raise // @options: {"timeout_ms": ...}`,
            }
          : result;
      const errorSnippetSource = !adjusted.ok && wrapped.tsTranspiledBody !== undefined ? wrapped.tsTranspiledBody : undefined;
      return {
        ...adjusted,
        ...(vmRunMs !== undefined ? { vmRunMs } : {}),
        ...(parsedOpts.options.max_output_tokens !== undefined ? { maxOutputTokens: parsedOpts.options.max_output_tokens } : {}),
        lintWarnings: wrapped.lintWarnings,
        ...(wrapped.shadowedHostGlobals.length > 0
          ? { shadowedHostGlobals: wrapped.shadowedHostGlobals.map((b) => b.name) }
          : {}),
        ...(errorSnippetSource !== undefined ? { errorSnippetSource } : {}),
      };
    } finally {
      this.activeWallExtender = null;
      if (wallTimer) clearTimeout(wallTimer);
      if (killTimer) clearTimeout(killTimer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      this.currentKeepCallShadows = { byName: {}, fallback: { any: [], nested: [] } };
    }
  }

  async setAllTools(tools: unknown[]): Promise<void> {
    if (!this.child || !this.initInfo) return;
    const toolsJson = JSON.stringify(tools);
    if (toolsJson === this.lastAllToolsJson) return;
    await this.sendRequest({ type: "set_all_tools", toolsJson });
    this.lastAllToolsJson = toolsJson;
  }

  async setAdapterGlobals(
    spec:
      | string[]
      | {
          readonly globals: readonly string[];
          readonly namespaces: Readonly<Record<string, readonly string[]>>;
          readonly terminalCallKeys?: readonly string[];
          readonly terminalToolNames?: readonly string[];
        },
  ): Promise<void> {
    await this.ensureStarted();
    const namesJson = JSON.stringify(spec);
    const topNames = Array.isArray(spec)
      ? spec
      : [...spec.globals, ...Object.keys(spec.namespaces)];
    this.adapterProtectedGlobals = new Set(topNames);
    const hasConflict = this.cachedMeta === null || topNames.some((n) => n in this.cachedMeta!);
    if (namesJson === this.lastAdapterGlobalsJson && !hasConflict) return;
    this.cachedMeta = null;
    await this.sendRequest({ type: "set_adapter_globals", namesJson });
    this.lastAdapterGlobalsJson = namesJson;
  }

  cancelCurrentCell(): void {
    if (this.child && this.child.connected) {
      this.child.send({ type: "cancel_cell" } satisfies ParentToHostMessage);
    }
  }

  async sealCurrentCell(reason: string): Promise<{ sealed: boolean }> {
    if (!this.child) return { sealed: false };
    this.cachedMeta = null;
    return (await this.sendRequest({ type: "seal_cell", reason })) as { sealed: boolean };
  }

  async abortCurrentCell(
    error: string,
    opts?: { errorCode?: string; errorToolName?: string; errorKind?: CellExecResult["errorKind"]; callId?: string },
  ): Promise<{ aborted: boolean }> {
    if (!this.child) return { aborted: false };
    this.cachedMeta = null;
    return (await this.sendRequest({
      type: "abort_cell",
      error,
      ...(opts?.errorCode ? { errorCode: opts.errorCode } : {}),
      ...(opts?.errorToolName ? { errorToolName: opts.errorToolName } : {}),
      ...(opts?.errorKind ? { errorKind: opts.errorKind } : {}),
      ...(opts?.callId ? { callId: opts.callId } : {}),
    })) as { aborted: boolean };
  }

  async markBarrierCross(opts: { clearVm: boolean; barrierHostReqId?: number; trackAScripts?: string[] }): Promise<{ marked: boolean; outputIndex: number }> {
    if (!this.child) return { marked: false, outputIndex: 0 };
    if (opts.clearVm) this.cachedMeta = null;
    return (await this.sendRequest({
      type: "barrier_cross",
      clearVm: opts.clearVm,
      ...(opts.barrierHostReqId !== undefined ? { barrierHostReqId: opts.barrierHostReqId } : {}),
      ...(opts.trackAScripts && opts.trackAScripts.length > 0 ? { trackAScripts: opts.trackAScripts } : {}),
    })) as {
      marked: boolean;
      outputIndex: number;
    };
  }

  async commitBarrierBackup(): Promise<void> {
    if (this.disposed || !this.child || !this.initInfo) return;
    await this.sendRequest({ type: "barrier_commit_backup" });
  }

  async rollbackBarrierBackup(): Promise<{ restored: boolean; vars: VarSummary[] }> {
    if (this.disposed || !this.child || !this.initInfo) {
      return { restored: false, vars: [] };
    }
    this.cachedMeta = null;
    const res = (await this.sendRequest({ type: "barrier_rollback_backup" })) as {
      restored: boolean;
      meta?: Record<string, BindingKind>;
      vars?: VarSummary[];
    };
    if (res.restored && res.meta) {
      this.cachedMeta = { ...res.meta };
    }
    return { restored: Boolean(res.restored), vars: res.vars ?? [] };
  }

  async evalInternal<T = unknown>(code: string): Promise<T> {
    await this.ensureStarted();
    this.cachedMeta = null;
    return (await this.sendRequest({ type: "eval_internal", code })) as T;
  }

  async getVars(): Promise<VarSummary[]> {
    if (this.disposed || !this.child || !this.initInfo) {
      throw new Error("Cannot read VM variables: VM is not running");
    }
    return (await this.sendRequest({ type: "get_vars" })) as VarSummary[];
  }

  async forgetVar(name: string): Promise<boolean> {
    await this.ensureStarted();
    this.cachedMeta = null;
    const res = (await this.sendRequest({ type: "forget_var", name })) as { deleted: boolean };
    return res.deleted;
  }

  async exportSnapshot(options?: { metadataHashHex?: string; reuseLastStats?: boolean; measure?: boolean }): Promise<SnapshotExportResult> {
    if (this.disposed || !this.child || !this.initInfo) {
      throw new Error("Cannot export snapshot: VM is not running");
    }
    const res = (await this.sendRequest({
      type: "export_snapshot",
      ...(options?.metadataHashHex ? { metadataHashHex: options.metadataHashHex } : {}),
      ...(options?.reuseLastStats ? { reuseLastStats: true } : {}),
      ...(options?.measure ? { measure: true } : {}),
    })) as SnapshotExportResult;
    return res;
  }

  async exportPortableData(maxBytes?: number, measure?: boolean): Promise<PortableExportResult> {
    if (this.disposed || !this.child || !this.initInfo) {
      throw new Error("Cannot export portable data: VM is not running");
    }
    return (await this.sendRequest({
      type: "export_portable_data",
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      ...(measure ? { measure: true } : {}),
    })) as PortableExportResult;
  }

  async importPortableData(
    payloadJson: string,
  ): Promise<{ imported: string[]; vars: VarSummary[] }> {
    await this.ensureStarted();
    this.cachedMeta = null;
    const res = (await this.sendRequest({
      type: "import_portable_data",
      payloadJson,
    })) as { imported: string[]; vars: VarSummary[]; meta?: Record<string, BindingKind> };
    this.cachedMeta = res.meta ? { ...res.meta } : null;
    return { imported: res.imported, vars: res.vars };
  }

  async compactVm(options?: {
    maxBytes?: number;
    trackAScripts?: string[];
  }): Promise<CompactVmResult> {
    if (this.disposed || !this.child || !this.initInfo) {
      throw new Error("Cannot compact VM: VM is not running");
    }
    const res = (await this.sendRequest({
      type: "compact_vm",
      ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      ...(options?.trackAScripts !== undefined ? { trackAScripts: options.trackAScripts } : {}),
      ...(this.memoryLimitBytes !== undefined ? { memoryLimitBytes: this.memoryLimitBytes } : {}),
    })) as CompactVmResult;
    if (res.compacted) {
      this.cachedMeta = res.meta ? { ...res.meta } : null;
    }
    return res;
  }

  async restoreSnapshot(
    snapshotBytes: Uint8Array,
    memoryLimitBytes?: number,
  ): Promise<{ fingerprints: VmArtifactFingerprints; memoryStats: VmMemoryStats; vars: VarSummary[] }> {
    if (this.disposed) {
      throw new Error("VmClient has been disposed");
    }
    let logFd: number | null = null;
    let spawnedDirectly: { child: ChildProcess; launchedExecPath: string; isFallbackSelf: boolean } | null = null;
    if (!this.child) {
      const s = this.spawnHostChild();
      spawnedDirectly = { child: s.child, launchedExecPath: s.launchedExecPath, isFallbackSelf: s.isFallbackSelf };
      logFd = s.logFd;
    } else if (this.startingPromise) {
      await this.startingPromise;
    }
    this.cachedMeta = null;
    this.lastAllToolsJson = null;
    this.lastAdapterGlobalsJson = null;
    try {
      const targetChild = spawnedDirectly?.child ?? this.child!;
      const res = (await this.sendRequestForChild(targetChild, {
        type: "restore_snapshot",
        snapshotBase64: Buffer.from(snapshotBytes).toString("base64"),
        memoryLimitBytes: memoryLimitBytes ?? this.memoryLimitBytes,
      })) as {
        fingerprints: VmArtifactFingerprints;
        memoryStats: VmMemoryStats;
        vars: VarSummary[];
        meta?: Record<string, BindingKind>;
        runtimeExecPath?: string;
      };
      if (this.disposed || this.child !== targetChild) {
        throw new Error(this.disposed ? "VmClient has been disposed" : "vm-host was replaced during restore");
      }
      if (spawnedDirectly && this.explicitExecPath === undefined && !spawnedDirectly.isFallbackSelf && res.runtimeExecPath) {
        recordObservedRuntimeExecPath(spawnedDirectly.launchedExecPath, res.runtimeExecPath);
      }
      if (!this.initInfo) {
        this.initInfo = {
          jitWarmupMs: 0,
          jitHealthy: true,
          ...(res.runtimeExecPath ? { runtimeExecPath: res.runtimeExecPath } : {}),
          fingerprints: res.fingerprints,
          memoryStats: res.memoryStats,
        };
      }
      this.cachedMeta = res.meta ? { ...res.meta } : null;
      return { fingerprints: res.fingerprints, memoryStats: res.memoryStats, vars: res.vars };
    } catch (err) {
      if (spawnedDirectly && this.child === spawnedDirectly.child) {
        this.child = null;
        this.initInfo = null;
        try {
          spawnedDirectly.child.kill("SIGKILL");
        } catch {
          // ignore
        }
        this.rejectPendingForChild(spawnedDirectly.child, err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      if (logFd !== null) closeSync(logFd);
    }
  }

  killChildNow(): void {
    const killed = this.child;
    this.startingPromise = null;
    if (killed) {
      this.child = null;
      this.initInfo = null;
      this.cachedMeta = null;
      this.lastAllToolsJson = null;
      this.lastAdapterGlobalsJson = null;
      try {
        killed.kill("SIGKILL");
      } catch {
        // ignore
      }
      this.rejectPendingForChild(killed, "vm-host killed (SIGKILL)");
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.startingPromise = null;
    if (this.child) {
      const child = this.child;
      try {
        if (child.connected) {
          await Promise.race([
            this.sendRequestForChild(child, { type: "dispose" }).catch(() => {}),
            new Promise((r) => setTimeout(r, 300)),
          ]);
        }
      } finally {
        if (this.child === child) {
          this.child = null;
          this.initInfo = null;
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        this.rejectPendingForChild(child, "VmClient has been disposed");
      }
    }
  }

  private sendRequest(msgWithoutReqId: Record<string, unknown>): Promise<unknown> {
    if (!this.child || !this.child.connected) {
      const suffix = this.activeExecPath ? ` (runtime=${this.activeExecPath})` : "";
      return Promise.reject(new Error(`vm-host IPC channel is not connected${suffix}`));
    }
    return this.sendRequestForChild(this.child, msgWithoutReqId);
  }

  private sendRequestForChild(child: ChildProcess, msgWithoutReqId: Record<string, unknown>): Promise<unknown> {
    if (!child.connected) {
      const suffix = this.activeExecPath ? ` (runtime=${this.activeExecPath})` : "";
      return Promise.reject(new Error(`vm-host IPC channel is not connected${suffix}`));
    }
    const reqId = `r${this.reqSeq++}`;
    return new Promise((resolve, reject) => {
      this.pendingReqs.set(reqId, { child, resolve, reject });
      child.send({ ...msgWithoutReqId, reqId });
    });
  }

  private handleChildMessage(sourceChild: ChildProcess, msg: HostToParentMessage): void {
    if (msg.type === "response") {
      const pending = this.pendingReqs.get(msg.reqId);
      if (!pending || pending.child !== sourceChild) return;
      this.pendingReqs.delete(msg.reqId);
      if (msg.ok) {
        pending.resolve(msg.payload);
      } else {
        pending.reject(new Error(msg.error ?? "vm-host request failed"));
      }
      return;
    }

    if (msg.type === "output") {
      this.onOutput?.(msg.event);
      return;
    }

    if (msg.type === "forget_notice") {
      this.onForget?.(msg.name, msg.includeKept, msg.all === true);
      return;
    }

    if (msg.type === "host_call") {
      const { callId, op, argsJson, hostReqId, location } = msg;
      void (async () => {
        try {
          const args = JSON.parse(argsJson) as unknown[];
          const result = await this.bridge(op, args, {
            callId,
            ...(hostReqId !== undefined ? { hostReqId } : {}),
            ...(location ? { location } : {}),
          });
          if (this.child === sourceChild && sourceChild.connected) {
            sourceChild.send({
              type: "host_result",
              callId,
              ok: true,
              valueJson: result === undefined ? undefined : JSON.stringify(result),
            } satisfies ParentToHostMessage);
          }
        } catch (err) {
          if (this.child === sourceChild && sourceChild.connected) {
            const errorProps: Record<string, unknown> = {};
            if (err && typeof err === "object") {
              const rec = err as Record<string, unknown>;
              for (const key of ["code", "exitCode", "jobId", "status", "state", "killedBy", "signal", "toolName", "expectedHash", "actualHash", "truncated", "logWrapped", "outputBytes", "outputLogPath", "suggestions"] as const) {
                if (rec[key] !== undefined) errorProps[key] = rec[key];
              }
              if (typeof rec.output === "string") {
                const outBuf = Buffer.from(rec.output, "utf8");
                if (outBuf.byteLength > MAX_JS_OUTPUT_BYTES && !(outBuf.byteLength <= MAX_JS_OUTPUT_BYTES + 16 && rec.output.startsWith("… (truncated)\n"))) {
                  let tail = sliceUtf8Tail(outBuf, MAX_JS_OUTPUT_BYTES);
                  const nl = tail.indexOf("\n");
                  if (nl >= 0 && nl < 256 && nl < tail.length - 1) tail = tail.slice(nl + 1);
                  errorProps.output = `… (truncated)\n${tail}`;
                  errorProps.truncated = true;
                } else {
                  errorProps.output = rec.output;
                }
              }
            }
            const failureCallId =
              err && typeof err === "object" && typeof (err as Record<string, unknown>).__cmFailureCallId === "string"
                ? ((err as Record<string, unknown>).__cmFailureCallId as string)
                : undefined;
            const hasProps = Object.keys(errorProps).length > 0;
            sourceChild.send({
              type: "host_result",
              callId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              ...(hasProps ? { errorPropsJson: JSON.stringify(errorProps) } : {}),
              ...(failureCallId ? { failureCallId } : {}),
            } satisfies ParentToHostMessage);
          }
        }
      })();
    }
  }
}
