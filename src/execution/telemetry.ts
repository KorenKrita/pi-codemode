import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { CheckpointPrepareTimings } from "../continuity/coordinator.ts";
import type { SnapshotStoreTimings } from "../continuity/snapshot-store.ts";
import { redactLedgerDetail, redactStructuredValue } from "./ledger.ts";

export interface TelemetryConfig {
  enabled: boolean;
  dir: string;
  maxPayloadChars: number;
  /**
   * When true (default config without explicit enabled/dir override), skip writing
   * inside test runners or for non-persisted sessions (aligned with pi-context).
   */
  autoGuard?: boolean;
}

export interface TelemetryContext {
  sessionId?: string;
  sessionFile?: string | null;
  isPersisted?: boolean;
  entriesCount?: number;
  branchId?: string;
  leafId?: string | null;
  leafLine?: number | null;
  toolCallId?: string;
  inT3?: boolean;
  provider?: string;
  modelId?: string;
}

export type ArgRepairTelemetryDecision =
  | "replay"
  | "suggest"
  | "rejected_by_model"
  | "rejected_by_conservation"
  | "rejected_by_validation"
  | "skipped"
  | "error";

export type SyntaxRepairTelemetryDecision =
  | "repaired"
  | "rejected_by_model"
  | "rejected_by_guard"
  | "rejected_by_validation"
  | "skipped"
  | "error";

/** Nested wall measurements for the path through SessionController, not additive totals. */
export interface ControllerTimings extends CheckpointPrepareTimings {
  runnerWallMs?: number;
  vmRunMs?: number;
  afterRunnerMs?: number;
  checkpointPrepareOutcome?: "staged" | "reuse" | "data_only" | "gap" | "off";
  checkpointPrepareMs?: number;
  compactionMs?: number;
  staleCheckMs?: number;
}

export type TelemetryEvent =
  | {
      event: "arg_repair";
      toolName: string;
      validationError: string;
      rawArgs: string;
      decision: ArgRepairTelemetryDecision;
      rejectReason?: string;
      repairedArgs?: string;
      changes?: string[];
      risk?: "read_only" | "write";
      classificationSource?: "static" | "annotation" | "cache" | "llm";
      model: string;
      effort: string;
      elapsedMs: number;
      replayOutcome: "ok" | "error" | "aborted" | "not_replayed";
      replayErrorHead?: string;
    }
  | {
      event: "syntax_repair";
      syntaxError: string;
      decision: SyntaxRepairTelemetryDecision;
      rejectReason?: string;
      changes?: string[];
      editCount?: number;
      charDelta?: number;
      model: string;
      effort: string;
      elapsedMs: number;
    }
  | {
      event: "schema_normalize";
      toolName: string;
      rawKind: "primitive" | "object";
      rawKeys?: string[];
      normalizedKeys?: string[];
    }
  | {
      event: "cell_summary";
      executionId?: string;
      ok: boolean;
      skippedByLatch?: boolean;
      errorKind?: string;
      errorCode?: string;
      failedToolName?: string;
      failedCallId?: string;
      errorHead?: string;
      elapsedMs: number;
      nestedCallCount: number;
      outputChars: number;
      rawOutputChars?: number;
      postBarrierOk?: boolean;
      postBarrierErrorKind?: string;
      postBarrierErrorCode?: string;
      postBarrierFailedToolName?: string;
      postBarrierFailedCallId?: string;
      postBarrierOutputChars?: number;
      truncated: boolean;
      truncationMode?: "compacted" | "structured" | "fallback";
      truncationDetail?: string;
      autoPaged?: boolean;
      lintWarningCount: number;
      lintWarnings?: string[];
      discardedBindingsCount: number;
      argRepairCount: number;
      jobPending: boolean;
      terminalControl?: string;
    }
  | ({
      event: "tool_timing";
      boundary: "controller";
      outcome: "ok" | "error" | "threw" | "skipped";
      controllerWallMs: number;
    } & ControllerTimings)
  | {
      event: "tool_timing";
      boundary: "pi_receipt";
      piExecuteMs: number;
    }
  | ({
      event: "tool_timing";
      boundary: "turn_end" | "barrier_flush";
      outcome: "committed" | "gap";
      checkpointCommitMs: number;
    } & SnapshotStoreTimings)
  | {
      event: "tool_failure";
      executionId?: string;
      failureCallId?: string;
      phase?: "preflight";
      toolName: string;
      op: string;
      immediate: boolean;
      status: string;
      errorCode?: string;
      errorHead: string;
      elapsedMs: number;
    }
  | {
      event: "discovery_lookup";
      helper: "help" | "searchTools" | "describeTool" | "describeToolSchema" | "describeNamespace";
      target?: string;
      hitCount?: number;
    }
  | {
      event: "runtime_lifecycle";
      kind:
        | "vm_cold_start"
        | "vm_recycle"
        | "vm_hibernated"
        | "vm_compact"
        | "vm_compact_failed"
        | "vm_branch_switch"
        | "checkpoint_gap"
        | "vm_memory_bloat"
        | "vm_hard_cap"
        | "t3_keepalive_sent"
        | "job_wakeup_delivered";
      elapsedMs?: number;
      detail?: string;
      reason?: string;
      errorHead?: string;
      lostVarsCount?: number;
      quarantinedCount?: number;
    }
  | {
      event: "ephemeral_vm_view";
      hasOneShot: boolean;
      degradationKind?: "memory" | "checkpoint";
      viewChars: number;
      viewText: string;
    }
  | {
      event: "model_helper";
      helper: "classify" | "llm";
      provider: string;
      model: string;
      ok: boolean;
      errorCode?: string;
      retried?: boolean;
      elapsedMs: number;
      questionCount?: number;
      imageCount?: number;
      wantJson?: boolean;
      hasSchema?: boolean;
      inputChars?: number;
      usage?: { input: number; output: number; totalTokens: number };
    };

const TELEMETRY_SCHEMA_VERSION = 1;
const MAX_PENDING_WRITES = 500;

function monthFileName(now: Date): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `events-${yyyy}-${mm}.jsonl`;
}

function sanitizeString(value: string, maxChars: number): string {
  return redactLedgerDetail(value, maxChars);
}

export function sanitizeTelemetryJson(value: unknown, maxChars: number): string {
  try {
    const clean = redactStructuredValue(value);
    return redactLedgerDetail(JSON.stringify(clean), maxChars);
  } catch {
    return redactLedgerDetail(String(value), maxChars);
  }
}

function sanitizeEvent(ev: TelemetryEvent, maxChars: number): TelemetryEvent {
  const cap = (limit: number) => Math.min(limit, maxChars);
  switch (ev.event) {
    case "arg_repair":
      return {
        ...ev,
        validationError: sanitizeString(ev.validationError, cap(400)),
        rawArgs: sanitizeString(ev.rawArgs, maxChars),
        ...(ev.rejectReason !== undefined ? { rejectReason: sanitizeString(ev.rejectReason, cap(300)) } : {}),
        ...(ev.repairedArgs !== undefined ? { repairedArgs: sanitizeString(ev.repairedArgs, maxChars) } : {}),
        ...(ev.changes !== undefined ? { changes: ev.changes.map((c) => sanitizeString(c, cap(200))) } : {}),
        ...(ev.replayErrorHead !== undefined ? { replayErrorHead: sanitizeString(ev.replayErrorHead, cap(300)) } : {}),
      };
    case "syntax_repair":
      return {
        ...ev,
        syntaxError: sanitizeString(ev.syntaxError, cap(300)),
        ...(ev.rejectReason !== undefined ? { rejectReason: sanitizeString(ev.rejectReason, cap(300)) } : {}),
        ...(ev.changes !== undefined ? { changes: ev.changes.map((c) => sanitizeString(c, cap(200))) } : {}),
      };
    case "schema_normalize":
      return {
        ...ev,
        ...(ev.rawKeys ? { rawKeys: ev.rawKeys.slice(0, 20) } : {}),
        ...(ev.normalizedKeys ? { normalizedKeys: ev.normalizedKeys.slice(0, 20) } : {}),
      };
    case "cell_summary":
      return {
        ...ev,
        ...(ev.errorHead !== undefined ? { errorHead: sanitizeString(ev.errorHead, cap(240)) } : {}),
        ...(ev.lintWarnings ? { lintWarnings: ev.lintWarnings.slice(0, 10).map((w) => sanitizeString(w, cap(160))) } : {}),
      };
    case "tool_timing":
      return ev;
    case "tool_failure":
      return {
        ...ev,
        errorHead: sanitizeString(ev.errorHead, cap(300)),
      };
    case "discovery_lookup":
      return {
        ...ev,
        ...(ev.target !== undefined ? { target: sanitizeString(ev.target, cap(200)) } : {}),
      };
    case "runtime_lifecycle":
      return {
        ...ev,
        ...(ev.detail !== undefined ? { detail: sanitizeString(ev.detail, cap(300)) } : {}),
        ...(ev.reason !== undefined ? { reason: sanitizeString(ev.reason, cap(200)) } : {}),
        ...(ev.errorHead !== undefined ? { errorHead: sanitizeString(ev.errorHead, cap(240)) } : {}),
      };
    case "ephemeral_vm_view":
      return {
        ...ev,
        viewText: sanitizeString(ev.viewText, cap(2_000)),
      };
    case "model_helper":
      return {
        ...ev,
        provider: sanitizeString(ev.provider, cap(80)),
        model: sanitizeString(ev.model, cap(120)),
        ...(ev.errorCode !== undefined ? { errorCode: sanitizeString(ev.errorCode, cap(64)) } : {}),
      };
  }
}

function isTestRunnerEnv(): boolean {
  return Boolean(
    process.env.BUN_ENV === "test" ||
      process.env.NODE_ENV === "test" ||
      process.env.VITEST ||
      process.env.JEST_WORKER_ID,
  );
}

export class CodemodeTelemetry {
  readonly config: TelemetryConfig;
  readonly procId: string;
  private dirEnsured = false;
  private writeChain: Promise<void> = Promise.resolve();
  private pendingCount = 0;

  constructor(config: TelemetryConfig) {
    this.config = config;
    this.procId = `${process.pid}-${randomBytes(4).toString("hex")}`;
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  shouldRecord(isPersisted?: boolean): boolean {
    if (!this.config.enabled) return false;
    if (this.config.autoGuard) {
      if (isTestRunnerEnv()) return false;
      if (isPersisted === false) return false;
    }
    return true;
  }

  record(ev: TelemetryEvent, ctx: TelemetryContext = {}): void {
    if (!this.shouldRecord(ctx.isPersisted)) return;
    if (this.pendingCount >= MAX_PENDING_WRITES) return;
    const now = new Date();
    const clean = sanitizeEvent(ev, this.config.maxPayloadChars);
    const line =
      JSON.stringify({
        ts: now.toISOString(),
        v: TELEMETRY_SCHEMA_VERSION,
        procId: this.procId,
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx.sessionFile !== undefined ? { sessionFile: ctx.sessionFile } : {}),
        ...(ctx.entriesCount !== undefined ? { entriesCount: ctx.entriesCount } : {}),
        ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
        ...(ctx.leafId !== undefined ? { leafId: ctx.leafId } : {}),
        ...(ctx.leafLine !== undefined ? { leafLine: ctx.leafLine } : {}),
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        ...(ctx.inT3 !== undefined ? { inT3: ctx.inT3 } : {}),
        ...(ctx.provider ? { provider: ctx.provider } : {}),
        ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
        ...clean,
      }) + "\n";
    const filePath = join(this.config.dir, monthFileName(now));

    this.pendingCount++;
    this.writeChain = this.writeChain
      .then(async () => {
        try {
          if (!this.dirEnsured) {
            mkdirSync(this.config.dir, { recursive: true, mode: 0o700 });
            try {
              chmodSync(this.config.dir, 0o700);
            } catch {}
            this.dirEnsured = true;
          }
          await appendFile(filePath, line, { encoding: "utf8", mode: 0o600 });
          try {
            chmodSync(filePath, 0o600);
          } catch {}
        } catch {
          // Telemetry is strictly best-effort and must never interfere with cell execution.
        } finally {
          this.pendingCount = Math.max(0, this.pendingCount - 1);
        }
      })
      .catch(() => {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      });
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }
}