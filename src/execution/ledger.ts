/**
 * 7-Status Effect Ledger (SPEC §6.5).
 *
 * Strictly separates effect status from retryAdvice (never auto-marking
 * `abandoned` as safely replayable based on unverified readOnlyHint).
 */
export type EffectStatus =
  | "ok"
  | "failed"
  | "blocked"
  | "not_started"
  | "detached"
  | "killed"
  | "abandoned";

export type RetryAdvice =
  | "none"
  | "safe_retry"
  | "verify_before_retry"
  | "do_not_retry";

export interface SourceLocation {
  filename: string;
  line: number;
  column: number;
}

export interface EffectTruncationInfo {
  reason?: string;
  cursor?: string;
  next?: string;
  outputBytes?: number;
  outputLogPath?: string;
  logWrapped?: boolean;
  /** True when a subsequent call in the same segment consumed this cursor or read the full log. */
  consumed?: boolean;
}

export interface EffectLedgerEntry {
  id: string;
  toolName: string;
  op: string;
  status: EffectStatus;
  retryAdvice: RetryAdvice;
  location?: SourceLocation;
  elapsedMs: number;
  detail: string;
  jobId?: string;
  truncation?: EffectTruncationInfo;
}

const MAX_DETAIL_CHARS = 300;
const SECRET_KEY_GROUP =
  "(?:\\b(?:[A-Za-z0-9_-]{0,32}(?:api[_-]?key|access[_-]?key|secret(?:[_-]?access)?[_-]?key|secret|password|passwd|passphrase|private[_-]?key|credential|authorization)|(?:auth[_-]?|access[_-]?|refresh[_-]?|id[_-]?)?token|pwd)\\b|(?<![A-Za-z0-9_-])aws_session_token(?![A-Za-z0-9_-]))";
const SECRET_KEY_NAME_RE = new RegExp(`^${SECRET_KEY_GROUP}$`, "i");
const SECRET_PATTERNS = [
  /(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(basic\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
  /(sk-[A-Za-z0-9_-]{12,})/g,
  /(ghp_[A-Za-z0-9]{16,})/g,
  // JSON-escaped quoted values inside serialized diagnostic strings (e.g. \"password\": \"j7Q\").
  new RegExp(`((?:\\\\")?${SECRET_KEY_GROUP}(?:\\\\")?[ \\t]*[:=][ \\t]*\\\\")((?:(?!\\\\")[^\\r\\n]){1,})`, "gi"),
  // Quoted values (e.g. JSON "password": "abc" or "blue \"green\"") redact the entire quoted string including short passwords.
  new RegExp(`((?:["']?)${SECRET_KEY_GROUP}(?:["']?)[ \\t]*[:=][ \\t]*")((?:[^"\\\\\\r\\n]|\\\\.){1,})`, "gi"),
  new RegExp(`((?:["']?)${SECRET_KEY_GROUP}(?:["']?)[ \\t]*[:=][ \\t]*')((?:[^'\\\\\\r\\n]|\\\\.){1,})`, "gi"),
  // Unquoted values (including JSON numbers like "password": 583104) stop at whitespace or delimiters and never cross line boundaries.
  new RegExp(`((?:\\\\"|["'])?${SECRET_KEY_GROUP}(?:\\\\"|["'])?[ \\t]*[:=][ \\t]*)([^\\s"',}\\\\]{1,})`, "gi"),
];

export function isSensitiveKeyName(key: string): boolean {
  return SECRET_KEY_NAME_RE.test(key.trim());
}

/** Keep UTF-16 column offsets without returning half of a surrogate pair. */
export function sliceCodePointsAtOffsets(text: string, start: number, end: number): string {
  if (text.codePointAt(start - 1)! > 0xffff) start++;
  if (text.codePointAt(end - 1)! > 0xffff) end--;
  return text.slice(start, end);
}
export function redactLedgerDetail(raw: string, maxChars = MAX_DETAIL_CHARS): string {
  let out = raw;
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, (...args) => {
      if (args.length >= 4 && typeof args[1] === "string" && typeof args[2] === "string") {
        return `${args[1]}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  if (out.length > maxChars) {
    return `${sliceCodePointsAtOffsets(out, 0, Math.max(0, maxChars - 3))}...`;
  }
  return out;
}

export function redactTextWithSecrets(raw: string, secretValues: ReadonlySet<string>, maxChars = MAX_DETAIL_CHARS): string {
  let out = redactLedgerDetail(raw, Number.MAX_SAFE_INTEGER);
  if (secretValues.size > 0) {
    const sorted = Array.from(secretValues).filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (/^-?\d+(?:\.\d+)?$/.test(secret)) {
        const escaped = secret.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
        out = out.replace(new RegExp(`(?<![0-9.])${escaped}(?![0-9.])`, "g"), "[REDACTED]");
      } else {
        if (out.includes(secret)) out = out.replaceAll(secret, "[REDACTED]");
        const jsonEsc = JSON.stringify(secret).slice(1, -1);
        if (jsonEsc !== secret && out.includes(jsonEsc)) out = out.replaceAll(jsonEsc, "[REDACTED]");
      }
    }
  }
  if (out.length > maxChars) {
    return `${sliceCodePointsAtOffsets(out, 0, Math.max(0, maxChars - 3))}...`;
  }
  return out;
}

function collectNonSensitiveKeys(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 10 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectNonSensitiveKeys(item, out, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!isSensitiveKeyName(k)) out.add(k);
    collectNonSensitiveKeys(v, out, depth + 1);
  }
}

export function redactStructuredValue(
  value: unknown,
  opts?: {
    secretValuesOut?: Set<string>;
    extraSecretValues?: ReadonlySet<string>;
    nonSensitiveKeepKeys?: ReadonlySet<string>;
  },
  depth = 0,
): unknown {
  if (depth > 12 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactLedgerDetail(value, Number.MAX_SAFE_INTEGER);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactStructuredValue(item, opts, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const sensitiveByKey = isSensitiveKeyName(k);
      const scalarSecret =
        typeof v === "string" && v.length > 0
          ? v
          : typeof v === "number" && Number.isFinite(v)
            ? String(v)
            : null;
      const sensitiveByAlias =
        !sensitiveByKey &&
        scalarSecret !== null &&
        Boolean(opts?.extraSecretValues?.has(scalarSecret)) &&
        !opts?.nonSensitiveKeepKeys?.has(k);
      if (sensitiveByKey || sensitiveByAlias) {
        if (scalarSecret !== null) opts?.secretValuesOut?.add(scalarSecret);
        out[k] = typeof v === "object" && v !== null ? redactStructuredValue(v, opts, depth + 1) : "[REDACTED]";
      } else {
        out[k] = redactStructuredValue(v, opts, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function redactArgRepairPair(
  rawArgs: unknown,
  repairedArgs: unknown,
  maxChars = 400,
): { rawSummary: string; repairedSummary?: string; secretValues: Set<string> } {
  const secretValues = new Set<string>();
  const nonSensitiveRawKeys = new Set<string>();
  const nonSensitiveRepairedKeys = new Set<string>();
  collectNonSensitiveKeys(rawArgs, nonSensitiveRawKeys);
  if (repairedArgs !== undefined) {
    collectNonSensitiveKeys(repairedArgs, nonSensitiveRepairedKeys);
    // Pass 1: collect secrets from both sides before formatting either summary so
    // credential renames in either direction (e.g. password -> passcode) stay co-redacted.
    redactStructuredValue(repairedArgs, { secretValuesOut: secretValues });
  }
  redactStructuredValue(rawArgs, { secretValuesOut: secretValues });

  let repairedSummary: string | undefined;
  if (repairedArgs !== undefined) {
    const cleanRepaired = redactStructuredValue(repairedArgs, {
      secretValuesOut: secretValues,
      extraSecretValues: secretValues,
      nonSensitiveKeepKeys: nonSensitiveRawKeys,
    });
    try {
      repairedSummary = redactTextWithSecrets(JSON.stringify(cleanRepaired), secretValues, maxChars);
    } catch {
      repairedSummary = redactTextWithSecrets(String(repairedArgs), secretValues, maxChars);
    }
  }
  const cleanRaw = redactStructuredValue(rawArgs, {
    secretValuesOut: secretValues,
    extraSecretValues: secretValues,
    nonSensitiveKeepKeys: nonSensitiveRepairedKeys,
  });
  let rawSummary: string;
  try {
    rawSummary = redactTextWithSecrets(JSON.stringify(cleanRaw), secretValues, maxChars);
  } catch {
    rawSummary = redactTextWithSecrets(String(rawArgs), secretValues, maxChars);
  }
  return { rawSummary, ...(repairedSummary !== undefined ? { repairedSummary } : {}), secretValues };
}

export interface StartEffectInput {
  toolName: string;
  op: string;
  location?: SourceLocation;
  detail?: string;
  jobId?: string;
}

export interface FinishEffectInput {
  status: EffectStatus;
  retryAdvice?: RetryAdvice;
  detail?: string;
  jobId?: string;
  truncation?: EffectTruncationInfo;
}

function sanitizeTruncationInfo(info: EffectTruncationInfo): EffectTruncationInfo {
  return {
    ...(info.reason ? { reason: redactLedgerDetail(info.reason, 120) } : {}),
    ...(info.cursor ? { cursor: redactLedgerDetail(info.cursor, 120) } : {}),
    ...(info.next ? { next: redactLedgerDetail(info.next, 120) } : {}),
    ...(typeof info.outputBytes === "number" && Number.isFinite(info.outputBytes) ? { outputBytes: info.outputBytes } : {}),
    ...(info.outputLogPath ? { outputLogPath: redactLedgerDetail(info.outputLogPath, 240) } : {}),
    ...(info.logWrapped ? { logWrapped: true } : {}),
    ...(info.consumed ? { consumed: true } : {}),
  };
}

export class EffectLedger {
  private entries: EffectLedgerEntry[] = [];
  private inFlight = new Map<string, { entry: EffectLedgerEntry; startedAt: number }>();
  private seq = 1;

  recordNotStarted(input: StartEffectInput & { detail: string }): EffectLedgerEntry {
    const entry: EffectLedgerEntry = {
      id: `e${this.seq++}`,
      toolName: input.toolName,
      op: input.op,
      status: "not_started",
      retryAdvice: "safe_retry",
      location: input.location,
      elapsedMs: 0,
      detail: redactLedgerDetail(input.detail),
      jobId: input.jobId,
    };
    this.entries.push(entry);
    return entry;
  }

  start(input: StartEffectInput): string {
    const id = `e${this.seq++}`;
    const entry: EffectLedgerEntry = {
      id,
      toolName: input.toolName,
      op: input.op,
      status: "abandoned",
      retryAdvice: "verify_before_retry",
      location: input.location,
      elapsedMs: 0,
      detail: redactLedgerDetail(input.detail ?? ""),
      jobId: input.jobId,
    };
    this.entries.push(entry);
    this.inFlight.set(id, { entry, startedAt: performance.now() });
    return id;
  }

  finish(id: string, outcome: FinishEffectInput): EffectLedgerEntry | undefined {
    const tracked = this.inFlight.get(id);
    if (!tracked) return undefined;
    this.inFlight.delete(id);

    tracked.entry.status = outcome.status;
    tracked.entry.elapsedMs = Math.max(0, Math.round(performance.now() - tracked.startedAt));
    if (outcome.detail !== undefined) {
      tracked.entry.detail = redactLedgerDetail(outcome.detail);
    }
    if (outcome.jobId !== undefined) {
      tracked.entry.jobId = outcome.jobId;
    }
    if (outcome.truncation !== undefined) {
      tracked.entry.truncation = sanitizeTruncationInfo(outcome.truncation);
    }
    let advice = outcome.retryAdvice ?? defaultRetryAdvice(outcome.status);
    if (outcome.status === "abandoned" && advice === "safe_retry") {
      advice = "verify_before_retry";
    }
    tracked.entry.retryAdvice = advice;
    return tracked.entry;
  }

  /**
   * Marks every remaining in-flight effect as `abandoned` with `verify_before_retry`
   * (SPEC §6.5: never auto-marks abandoned calls as safe_retry even if readOnlyHint was set).
   */
  abandonAllInFlight(reason: string): EffectLedgerEntry[] {
    const abandoned: EffectLedgerEntry[] = [];
    const now = performance.now();
    for (const [id, tracked] of this.inFlight.entries()) {
      tracked.entry.status = "abandoned";
      tracked.entry.retryAdvice = "verify_before_retry";
      tracked.entry.elapsedMs = Math.max(0, Math.round(now - tracked.startedAt));
      tracked.entry.detail = redactLedgerDetail(
        tracked.entry.detail ? `${tracked.entry.detail} (${reason})` : reason,
      );
      abandoned.push(tracked.entry);
      this.inFlight.delete(id);
    }
    return abandoned;
  }

  attachJobIdToLatestBash(jobId: string): void {
    for (const tracked of this.inFlight.values()) {
      if (tracked.entry.toolName === "bash" && !tracked.entry.jobId) {
        tracked.entry.jobId = jobId;
        return;
      }
    }
  }

  setTruncation(id: string, info: EffectTruncationInfo | undefined): void {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return;
    if (info === undefined) {
      delete entry.truncation;
      return;
    }
    entry.truncation = sanitizeTruncationInfo(info);
  }

  markTruncationConsumed(predicate: (entry: EffectLedgerEntry) => boolean): void {
    for (const entry of this.entries) {
      if (entry.truncation && !entry.truncation.consumed && predicate(entry)) {
        entry.truncation.consumed = true;
      }
    }
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  snapshot(): EffectLedgerEntry[] {
    return this.entries.map((e) => ({
      ...e,
      ...(e.truncation ? { truncation: { ...e.truncation } } : {}),
    }));
  }

  formatSummary(): string {
    return formatLedgerEntries(this.entries);
  }
}

export function formatTruncationTag(t: EffectTruncationInfo): string {
  const parts: string[] = ["truncated"];
  if (t.reason && t.reason !== "output truncated") {
    parts.push(t.reason);
  }
  if (typeof t.outputBytes === "number") {
    parts.push(`${t.outputBytes} bytes`);
  }
  if (t.cursor) {
    parts.push(`cursor=${JSON.stringify(t.cursor)}`);
  }
  if (t.next) {
    parts.push(`next=${t.next}`);
  }
  if (t.outputLogPath) {
    parts.push(`${t.logWrapped ? "rolled tail log" : "full log"}: ${t.outputLogPath}`);
  }
  return parts.join("; ");
}

export function formatLedgerEntries(
  entries: readonly EffectLedgerEntry[],
  opts?: { singleLine?: boolean; compactRetained?: boolean },
): string {
  if (entries.length === 0) return "";
  return entries
    .map((e) => {
      const loc = e.location ? ` ${e.location.filename}:${e.location.line}:${e.location.column}` : "";
      const job = e.jobId ? ` job=${e.jobId}` : "";
      const advice = e.retryAdvice !== "none" ? ` retry=${e.retryAdvice}` : "";
      const trunc = e.truncation ? `; ${formatTruncationTag(e.truncation)}` : "";
      let cleanDetail = e.detail ? e.detail.replace(/(?:\r?\n)+$/, "") : "";
      if (opts?.compactRetained && (e.status === "ok" || e.status === "detached")) {
        cleanDetail = "";
      } else if (opts?.singleLine && cleanDetail) {
        cleanDetail = cleanDetail.replace(/\r?\n+/g, " | ");
        if (opts.compactRetained && cleanDetail.length > 80) {
          cleanDetail = `${sliceCodePointsAtOffsets(cleanDetail, 0, 77)}...`;
        }
      }
      const detail = cleanDetail ? ` — ${cleanDetail}` : "";
      const opTag = e.op && e.op !== e.toolName && e.op !== "mcp_call" && e.op !== "tool_call" ? `[${e.op}]` : "";
      return `[${e.status}] ${e.toolName}${opTag}${loc} (${e.elapsedMs}ms${job}${advice}${trunc})${detail}`;
    })
    .join("\n");
}

export function selectRetainedLedgerEntries(entries: readonly EffectLedgerEntry[]): EffectLedgerEntry[] {
  return entries.filter(
    (e) =>
      e.status === "abandoned" ||
      (e.status === "killed" && e.op !== "job_kill") ||
      e.status === "blocked" ||
      Boolean(e.truncation && !e.truncation.consumed),
  );
}

const DEFAULT_MAX_RETAINED_LEDGER_ENTRIES = 10;

export function formatRetainedLedgerEntries(
  entries: readonly EffectLedgerEntry[],
  maxEntries = DEFAULT_MAX_RETAINED_LEDGER_ENTRIES,
): string {
  const selected = selectRetainedLedgerEntries(entries);
  if (selected.length === 0) return "";
  const cap = Math.max(1, Math.trunc(maxEntries));
  const omitted = Math.max(0, selected.length - cap);
  const shown = omitted > 0 ? selected.slice(-cap) : selected;
  const formatted = formatLedgerEntries(shown, { singleLine: true, compactRetained: true });
  const prefix = omitted > 0 ? `... (+${omitted} earlier retained ${omitted === 1 ? "entry" : "entries"})\n` : "";
  return `Effect ledger (retained facts):\n${prefix}${formatted}`;
}

export const DEFAULT_SLOW_CALL_THRESHOLD_MS = 1_000;
const DEFAULT_MAX_SLOW_LEDGER_ENTRIES = 8;

export function formatSlowCallDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalTenths = Math.round(safeMs / 100);
  if (totalTenths < 600) {
    return `${(totalTenths / 10).toFixed(1)}s`;
  }
  const mins = Math.floor(totalTenths / 600);
  const remSec = ((totalTenths % 600) / 10).toFixed(1);
  return `${mins}m${remSec}s`;
}

export function selectSlowLedgerEntries(
  entries: readonly EffectLedgerEntry[],
  thresholdMs = DEFAULT_SLOW_CALL_THRESHOLD_MS,
): EffectLedgerEntry[] {
  const threshold = Number.isFinite(thresholdMs) && thresholdMs > 0 ? thresholdMs : DEFAULT_SLOW_CALL_THRESHOLD_MS;
  return entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => Number.isFinite(entry.elapsedMs) && entry.elapsedMs >= threshold)
    .sort((a, b) => b.entry.elapsedMs - a.entry.elapsedMs || a.index - b.index)
    .map(({ entry }) => entry);
}

export function formatSlowLedgerEntries(
  entries: readonly EffectLedgerEntry[],
  opts?: { thresholdMs?: number; maxEntries?: number },
): string {
  const thresholdMs =
    opts?.thresholdMs !== undefined && Number.isFinite(opts.thresholdMs) && opts.thresholdMs > 0
      ? opts.thresholdMs
      : DEFAULT_SLOW_CALL_THRESHOLD_MS;
  const selected = selectSlowLedgerEntries(entries, thresholdMs);
  if (selected.length === 0) return "";
  const cap = Math.max(1, Math.trunc(opts?.maxEntries ?? DEFAULT_MAX_SLOW_LEDGER_ENTRIES));
  const shown = selected.slice(0, cap);
  const omitted = Math.max(0, selected.length - cap);
  const parts = shown.map((e) => {
    const opTag =
      e.op && e.op !== e.toolName && e.op !== "mcp_call" && e.op !== "tool_call" && e.op !== "tool" && e.op !== "shell"
        ? `[${e.op}]`
        : "";
    const meta: string[] = [];
    if (e.location) meta.push(`${e.location.filename}:${e.location.line}`);
    if (e.status !== "ok") meta.push(e.status);
    const metaStr = meta.length > 0 ? ` (${meta.join("; ")})` : "";
    return `${e.toolName}${opTag} ${formatSlowCallDuration(e.elapsedMs)}${metaStr}`;
  });
  if (omitted > 0) {
    parts.push(`+${omitted} more >=${formatSlowCallDuration(thresholdMs)}`);
  }
  return `[slow calls: ${parts.join(", ")}]`;
}

function defaultRetryAdvice(status: EffectStatus): RetryAdvice {
  switch (status) {
    case "ok":
    case "detached":
      return "none";
    case "not_started":
      return "safe_retry";
    case "blocked":
      return "do_not_retry";
    case "abandoned":
    case "failed":
    case "killed":
      return "verify_before_retry";
  }
}

/**
 * Classifies an immediate Pi nested tool error (where tool body never ran and
 * signal was not aborted) using the target tool's real `prepareArguments` and
 * official `validateToolArguments` so `failed` and `blocked` never drift (SPEC §6.5).
 */
export interface ToolValidationHooks {
  exists: boolean;
  prepareArguments?: (args: unknown) => unknown;
  validateArguments: (preparedArgs: unknown) => { valid: boolean; error?: string };
}

export function classifyImmediateToolError(
  rawArgs: unknown,
  hooks: ToolValidationHooks,
  signalAborted: boolean,
): { status: "failed" | "blocked" | "killed"; reason?: string } {
  if (signalAborted) {
    return { status: "killed", reason: "Operation aborted" };
  }
  if (!hooks.exists) {
    return { status: "failed", reason: "Tool not found" };
  }
  let prepared = rawArgs;
  try {
    if (hooks.prepareArguments) {
      prepared = hooks.prepareArguments(rawArgs);
    }
  } catch (err) {
    return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
  const validation = hooks.validateArguments(prepared);
  if (!validation.valid) {
    return { status: "failed", reason: validation.error ?? "Invalid arguments" };
  }
  // Arguments were valid after Pi's own prepare + validate -> blocked by tool_call policy/permission hook.
  return { status: "blocked" };
}


export interface VerifiedWriteReceipt {
  op: "write" | "edit" | "modify" | "trash" | "undo";
  path: string;
  sha256?: string;
}

export interface VerifiedCommandReceipt {
  cmd: string;
  state: "exited" | "running" | "killed" | "unknown";
  exitCode: number | null;
  jobId?: string;
  quiet?: boolean;
  errTail?: string;
}

export interface VerifiedEffects {
  toolCallId: string;
  writes: VerifiedWriteReceipt[];
  commands: VerifiedCommandReceipt[];
}

export function formatVerifiedEffectsBlock(
  effectsList: readonly VerifiedEffects[],
  liveJobs: readonly { jobId: string; commandSummary?: string; quiet?: boolean }[] = [],
): string | null {
  const seenCalls = new Set<string>();
  const latestWrites = new Map<string, VerifiedWriteReceipt>();
  const commands: VerifiedCommandReceipt[] = [];

  for (const eff of effectsList) {
    if (!eff || !eff.toolCallId || seenCalls.has(eff.toolCallId)) continue;
    seenCalls.add(eff.toolCallId);
    for (const w of eff.writes ?? []) {
      if (w?.path) {
        latestWrites.delete(w.path);
        latestWrites.set(w.path, w);
      }
    }
    for (const c of eff.commands ?? []) {
      if (c?.cmd) commands.push(c);
    }
  }

  if (latestWrites.size === 0 && commands.length === 0 && liveJobs.length === 0) return null;

  const lines: string[] = ["<verified_effects>"];
  if (latestWrites.size > 0) {
    lines.push("Files mutated in codemode:");
    for (const w of [...latestWrites.values()].slice(-20)) {
      const hashNote = w.sha256 ? ` (sha256:${w.sha256.slice(0, 12)})` : "";
      lines.push(`- ${w.op}: ${w.path}${hashNote}`);
    }
  }
  if (commands.length > 0) {
    lines.push("Commands executed in codemode:");
    for (const c of commands.slice(-15)) {
      const statusStr =
        c.state === "exited" && c.exitCode !== null
          ? `exit=${c.exitCode}`
          : c.state === "running"
            ? `running${c.jobId ? ` job=${c.jobId}` : ""}`
            : c.state === "killed"
              ? "killed"
              : "outcome=unknown";
      const tail = !c.quiet && c.errTail ? ` → ${c.errTail}` : "";
      lines.push(`- [${statusStr}] ${c.quiet ? "[quiet command]" : c.cmd}${tail}`);
    }
  }
  if (liveJobs.length > 0) {
    lines.push("Background jobs still running:");
    for (const j of liveJobs.slice(0, 8)) {
      lines.push(`- job=${j.jobId}${j.quiet ? " [quiet]" : j.commandSummary ? `: ${redactLedgerDetail(j.commandSummary, 100)}` : ""}`);
    }
  }
  lines.push("</verified_effects>");
  return lines.join("\n");
}