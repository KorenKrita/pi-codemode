import type { BindingKind, CellSourceMap, EscapeLintWarning } from "../source/index.ts";
import type { WrapCellOptions } from "../source/cell-wrapper.ts";

/**
 * SharedArrayBuffer Int32 slot indices shared between `vm-host.ts` (IPC receiver)
 * and `vm-worker.ts` (QuickJS-WASI execution thread).
 */
export const CTRL_CANCEL_SLOT = 0;
export const CTRL_SEAL_SLOT = 1;
export const CTRL_INTERRUPT_REASON_SLOT = 2;
export const CTRL_CANCEL_SEQ_SLOT = 3;
export const CTRL_BUFFER_INTS = 4;

export const INTERRUPT_NONE = 0;
export const INTERRUPT_CANCELLED = 1;
export const INTERRUPT_CPU_BUDGET = 2;

export interface VmArtifactFingerprints {
  qjsWrapperVersion: string;
  quickjsVersion: string;
  wasmHash: string;
  extensionHashes: Record<string, string>;
  preludeHash: string;
}

export interface VmMemoryStats {
  allocatedBytes: number;
  linearMemoryBytes: number;
  peakAllocatedBytes: number;
  postGcAllocatedBytes: number;
  bloatDetected: boolean;
  exceedsHardCap: boolean;
}

export interface VarSummary {
  name: string;
  kind: BindingKind;
  typeSummary: string;
  sizeSummary: string;
  kept?: boolean;
}

export interface CellOutputEvent {
  kind: "text" | "console";
  level?: "log" | "warn" | "error" | "info";
  text: string;
  upstreamTruncated?: boolean;
}

export interface HostBridgeCall {
  callId: string;
  op: string;
  args: unknown[];
}

export interface HostBridgeCallLocation {
  filename: string;
  line: number;
  column: number;
}

export interface HostBridgeCallMeta {
  callId: string;
  hostReqId?: number;
  location?: HostBridgeCallLocation;
}

export type HostBridgeHandler = (
  op: string,
  args: unknown[],
  meta?: HostBridgeCallMeta,
) => Promise<unknown> | unknown;

export interface RunCellOptions {
  source: string;
  rawBlocks?: Record<string, string>;
  cpuBudgetMs?: number;
  wallTimeoutMs?: number;
  signal?: AbortSignal;
  protectedKeptNames?: Iterable<string>;
  measureVmRun?: boolean;
  acmGraft?: WrapCellOptions["acmGraft"];
}

export interface CellExecResult {
  ok: boolean;
  /** Host send-to-response wall time, including any nested host calls. */
  vmRunMs?: number;
  value?: unknown;
  error?: string;
  errorKind?: "syntax" | "runtime" | "oom" | "cancelled" | "timeout" | "cpu_budget" | "sealed" | "host_error";
  errorCode?: string;
  errorToolName?: string;
  errorFailureCallId?: string;
  publishedBindings: string[];
  discardedBindings: string[];
  outputs: CellOutputEvent[];
  lintWarnings: EscapeLintWarning[];
  shadowedHostGlobals?: string[];
  /** Non-null only when TS fallback error could not be remapped to original user lines. */
  errorSnippetSource?: string;
  memoryStats: VmMemoryStats;
  vmDisposed: boolean;
  exitedEarly: boolean;
  sealed: boolean;
  hasUnsettledHostCalls?: boolean;
  barrierOutputIndex?: number;
  returnUpstreamTruncated?: boolean;
  implicitBarrierTailReturn?: boolean;
  hasPostBarrierState?: boolean;
  maxOutputTokens?: number;
  vars?: VarSummary[];
  meta?: Record<string, BindingKind>;
}

export interface SnapshotExportTimings {
  snapshotSerializeMs?: number;
  portableExportMs?: number;
  snapshotGzipMs?: number;
}

export interface PortableExportResult {
  payloadJson: string;
  vars: VarSummary[];
  portableExportMs?: number;
}

export interface SnapshotExportResult {
  /** Live VM growth during export, excluded from the saved heap metadata. */
  exportLinearGrowthBytes?: number;
  timings?: SnapshotExportTimings;
  snapshotBase64: string;
  snapshotGzipBase64?: string;
  portableDataJson?: string;
  memoryStats: VmMemoryStats;
  fingerprints: VmArtifactFingerprints;
  vars: VarSummary[];
}

export interface VmInitInfo {
  jitWarmupMs: number;
  jitHealthy: boolean;
  runtimeExecPath?: string;
  fingerprints: VmArtifactFingerprints;
  memoryStats: VmMemoryStats;
}

export interface CompactVmResult {
  compacted: boolean;
  reason?: string;
  blockers?: string[];
  beforeLinearBytes: number;
  afterLinearBytes: number;
  memoryStats: VmMemoryStats;
  vars: VarSummary[];
  meta?: Record<string, BindingKind>;
}

// ---- Messages: Host -> Worker ----
export type WorkerCommand =
  | { type: "init"; reqId: string; memoryLimitBytes?: number }
  | {
      type: "run_cell";
      reqId: string;
      wrappedSource: string;
      declaredNames: string[];
      rawBlocks: Record<string, string>;
      cpuBudgetMs: number;
      sourceMap?: CellSourceMap;
      cellSeq?: number;
    }
  | { type: "host_result"; callId: string; ok: boolean; valueJson?: string; error?: string; errorPropsJson?: string; failureCallId?: string }
  | { type: "seal_cell"; reqId: string; reason: string }
  | { type: "abort_cell"; reqId: string; error: string; errorCode?: string; errorToolName?: string; errorKind?: CellExecResult["errorKind"]; callId?: string }
  | { type: "barrier_cross"; reqId: string; clearVm: boolean; barrierHostReqId?: number; trackAScripts?: string[] }
  | { type: "barrier_commit_backup"; reqId: string }
  | { type: "barrier_rollback_backup"; reqId: string }
  | { type: "eval_internal"; reqId: string; code: string }
  | { type: "get_meta"; reqId: string }
  | { type: "get_vars"; reqId: string }
  | { type: "forget_var"; reqId: string; name: string }
  | { type: "set_all_tools"; reqId: string; toolsJson: string }
  | { type: "set_adapter_globals"; reqId: string; namesJson: string }
  | { type: "export_snapshot"; reqId: string; metadataHashHex?: string; reuseLastStats?: boolean; measure?: boolean }
  | { type: "export_portable_data"; reqId: string; maxBytes?: number; measure?: boolean }
  | { type: "import_portable_data"; reqId: string; payloadJson: string }
  | { type: "compact_vm"; reqId: string; maxBytes?: number; trackAScripts?: string[]; memoryLimitBytes?: number }
  | { type: "restore_snapshot"; reqId: string; snapshotBase64: string; memoryLimitBytes?: number }
  | { type: "cancel_wakeup" }
  | { type: "dispose"; reqId: string };

// ---- Messages: Worker -> Host ----
export type WorkerEvent =
  | { type: "response"; reqId: string; ok: boolean; payload?: unknown; error?: string }
  | { type: "host_call"; callId: string; op: string; argsJson: string; hostReqId?: number; location?: HostBridgeCallLocation }
  | { type: "output"; event: CellOutputEvent }
  | { type: "forget_notice"; name: string; all?: boolean; includeKept?: boolean };

// ---- Messages: Parent (VmClient) <-> Child (vm-host.ts) ----
export type ParentToHostMessage =
  | WorkerCommand
  | { type: "cancel_cell" };

export type HostToParentMessage = WorkerEvent;
