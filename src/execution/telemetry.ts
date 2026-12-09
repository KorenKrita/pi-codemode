import { chmodSync, mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { redactLedgerDetail } from "./ledger.ts";

export interface TelemetryConfig {
  enabled: boolean;
  dir: string;
  maxPayloadChars: number;
}

export interface TelemetryContext {
  sessionId?: string;
  branchId?: string;
  toolCallId?: string;
}

export type ArgRepairTelemetryDecision =
  | "replay"
  | "suggest"
  | "rejected_by_model"
  | "rejected_by_conservation"
  | "rejected_by_validation"
  | "skipped"
  | "error";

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
      event: "schema_normalize";
      toolName: string;
      rawKind: "primitive" | "object";
      rawKeys?: string[];
      normalizedKeys?: string[];
    }
  | {
      event: "cell_summary";
      ok: boolean;
      skippedByLatch?: boolean;
      errorKind?: string;
      errorCode?: string;
      failedToolName?: string;
      errorHead?: string;
      elapsedMs: number;
      nestedCallCount: number;
      outputChars: number;
      truncated: boolean;
      lintWarningCount: number;
      lintWarnings?: string[];
      discardedBindingsCount: number;
      argRepairCount: number;
      jobPending: boolean;
      terminalControl?: string;
    }
  | {
      event: "tool_failure";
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
        | "vm_compact"
        | "vm_memory_bloat"
        | "vm_hard_cap"
        | "t3_keepalive_sent"
        | "job_wakeup_delivered";
      elapsedMs?: number;
      detail?: string;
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
    return redactLedgerDetail(JSON.stringify(value), maxChars);
  } catch {
    return redactLedgerDetail(String(value), maxChars);
  }
}

function sanitizeEvent(ev: TelemetryEvent, maxChars: number): TelemetryEvent {
  switch (ev.event) {
    case "arg_repair":
      return {
        ...ev,
        validationError: sanitizeString(ev.validationError, Math.min(400, maxChars)),
        rawArgs: sanitizeString(ev.rawArgs, maxChars),
        ...(ev.rejectReason !== undefined ? { rejectReason: sanitizeString(ev.rejectReason, 300) } : {}),
        ...(ev.repairedArgs !== undefined ? { repairedArgs: sanitizeString(ev.repairedArgs, maxChars) } : {}),
        ...(ev.changes !== undefined ? { changes: ev.changes.map((c) => sanitizeString(c, 200)) } : {}),
        ...(ev.replayErrorHead !== undefined ? { replayErrorHead: sanitizeString(ev.replayErrorHead, 300) } : {}),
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
        ...(ev.errorHead !== undefined ? { errorHead: sanitizeString(ev.errorHead, 240) } : {}),
        ...(ev.lintWarnings ? { lintWarnings: ev.lintWarnings.slice(0, 10).map((w) => sanitizeString(w, 160)) } : {}),
      };
    case "tool_failure":
      return {
        ...ev,
        errorHead: sanitizeString(ev.errorHead, 300),
      };
    case "discovery_lookup":
      return {
        ...ev,
        ...(ev.target !== undefined ? { target: sanitizeString(ev.target, 200) } : {}),
      };
    case "runtime_lifecycle":
      return {
        ...ev,
        ...(ev.detail !== undefined ? { detail: sanitizeString(ev.detail, 300) } : {}),
      };
  }
}

export class CodemodeTelemetry {
  readonly config: TelemetryConfig;
  private dirEnsured = false;
  private writeChain: Promise<void> = Promise.resolve();
  private pendingCount = 0;

  constructor(config: TelemetryConfig) {
    this.config = config;
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  record(ev: TelemetryEvent, ctx: TelemetryContext = {}): void {
    if (!this.config.enabled) return;
    if (this.pendingCount >= MAX_PENDING_WRITES) return;
    const now = new Date();
    const clean = sanitizeEvent(ev, this.config.maxPayloadChars);
    const line =
      JSON.stringify({
        ts: now.toISOString(),
        v: TELEMETRY_SCHEMA_VERSION,
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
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