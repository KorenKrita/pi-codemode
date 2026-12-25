import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";

export type JobStatus = "starting" | "running" | "exited" | "killed" | "unknown";
export type Policy = "attached" | "survive";
export type KillReason = "host_exit" | "timeout" | "requested" | "abort" | "supervisor_error";

export const DEFAULT_KILL_AFTER_MS = 3600_000;
export const MAX_KILL_AFTER_MS = 14_400_000;
export const DEFAULT_WAIT_FOR_MS = 45_000;
export const TIMEOUT_WAIT_GRACE_MS = 5_000;
export const MAX_TIMEOUT_LINKED_WAIT_MS = 30 * 60 * 1000;
export const MAX_TAIL_BYTES = 256 * 1024;
export const HEAD_CAPTURE_BYTES = 64 * 1024;
/** Physical ceiling for transferring captured shell output into QuickJS memory (aligned with read()'s 16 MiB cap). */
export const MAX_JS_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Physical disk spool ceiling per job output.log to guard against infinite stdout (e.g. yes). */
export const MAX_OUTPUT_LOG_BYTES = 64 * 1024 * 1024;
/** Short tail preview budget for Error.message summaries (err.output itself receives up to MAX_JS_OUTPUT_BYTES). */
export const MAX_ERROR_MESSAGE_OUTPUT_BYTES = 8 * 1024;
/** Physical ceiling for UTF-8 stdin payloads passed to shell/argv jobs via .stdin(text). */
export const MAX_STDIN_BYTES = 16 * 1024 * 1024;

const SAFE_SHELL_ARG_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;
/** Render a direct-exec argv array into its canonical POSIX single-quoted display command. */
export function formatArgvCommand(argv: readonly string[]): string {
  return argv.map((arg) => (SAFE_SHELL_ARG_RE.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`)).join(" ");
}

export interface JobMetadata {
  jobId: string;
  commandSummary: string;
  ownerBranchId: string;
  startedAt: number;
  quiet?: boolean;
}

export interface Adoption {
  fromBranchId: string;
  toBranchId: string;
  at: number;
  note?: string;
}

export interface ColdWakeConfig {
  threadId: string;
  t3BinPath: string;
  homeDir: string;
  t3HomeDir?: string;
  /** Maximum ms supervisor waits for an active Pi session to atomically claim wakeup.done (default 200ms). */
  hotWakeGraceMs?: number;
}

export const DEFAULT_HOT_WAKE_GRACE_MS = 200;

export type WakeupMarkerReason = "delivered" | "suppressed" | "cold_dispatched" | "hot_pending";

const WAKEUP_MARKER_REASONS = new Set<WakeupMarkerReason>([
  "delivered",
  "suppressed",
  "cold_dispatched",
  "hot_pending",
]);

export function readWakeupMarkerReason(markerPath: string): WakeupMarkerReason | "absent" | "unknown" {
  let raw: string;
  try {
    raw = readFileSync(markerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    return "unknown";
  }
  try {
    const parsed = JSON.parse(raw) as { reason?: unknown };
    if (typeof parsed?.reason === "string" && WAKEUP_MARKER_REASONS.has(parsed.reason as WakeupMarkerReason)) {
      return parsed.reason as WakeupMarkerReason;
    }
  } catch {
    // Unparseable marker fails closed as unknown/consumed.
  }
  return "unknown";
}

export function tryClaimWakeupMarker(markerPath: string, reason: WakeupMarkerReason): boolean {
  try {
    writeFileSync(markerPath, JSON.stringify({ reason, at: Date.now() }) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    return true;
  } catch {
    return false;
  }
}

export function writeWakeupMarkerAtomic(markerPath: string, reason: WakeupMarkerReason): void {
  const temp = `${markerPath}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ reason, at: Date.now() }) + "\n", { mode: 0o600, flag: "wx" });
  try {
    renameSync(temp, markerPath);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

export interface SupervisorInit extends Partial<Omit<JobMetadata, "jobId">> {
  jobId: string;
  command: string;
  argv?: string[];
  stdinPath?: string;
  shell?: string;
  shellArgs?: string[];
  cwd: string;
  env?: Record<string, string>;
  token: string;
  killAfterMs?: number;
  runDir: string;
  receiptDir: string;
  outputLogPath: string;
  requestSurvive: boolean;
  /** Internal test overrides for physical ceilings (defaults: MAX_JS_OUTPUT_BYTES / MAX_OUTPUT_LOG_BYTES). */
  maxJsOutputBytes?: number;
  maxOutputLogBytes?: number;
  allowUnsafeLinuxSurvive?: boolean;
  coldWake?: ColdWakeConfig;
}

export interface ReadyMessage {
  type: "ready";
  jobId: string;
  pid: number;
  pgid: number | null;
  socketPath: string;
}
export type ParentMessage = { type: "commit_survive" };
export type SupervisorMessage = ReadyMessage | { type: "committed"; handoffPath: string };

export interface TailOptions {
  lines?: number;
  bytes?: number;
}

export type ControlRequest = { token: string } & (
  | { type: "status" }
  | ({ type: "tail"; branchId: string } & TailOptions)
  | { type: "kill"; branchId: string; reason?: "abort" }
  | { type: "adopt"; newBranchId: string; auditNote?: string }
  | { type: "suppress_wakeup"; branchId: string }
);

export type ControlResponse = { ok: false; error: string } | { ok: true } & (
  | { type: "status"; status: "running"; elapsedMs: number; ownerBranchId: string; policy: Policy; outputRevision?: number }
  | { type: "tail"; tail: string; outputRevision?: number }
  | { type: "kill"; receipt: ExitReceipt }
  | { type: "adopt"; adoption: Adoption }
  | { type: "suppress_wakeup" }
);

export interface HandoffReceipt extends JobMetadata {
  policy: "survive";
  token: string;
  socketPath: string;
  pid: number;
  pgid: number | null;
  committedAt: number;
  adoptions: Adoption[];
  coldWake?: boolean;
}

export const COLD_WAKE_PREFIX = "[pi-codemode:job-done]";
export const T3_MCP_TOOL_WRAPPER_PREFIX =
  "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n";

export interface ColdWakeEnvelope {
  jobId: string;
  status: "exited" | "killed";
  exitCode: number | null;
  elapsedText: string;
}

const COLD_WAKE_ENVELOPE_RE =
  /^\[pi-codemode:job-done\] job=([a-f0-9-]+) status=(exited|killed) exit_code=(-?\d+|null) elapsed=(\d+s|\d+m\d+s)$/;

export function formatColdWakeElapsed(ms: number): string {
  const sec = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

export function formatColdWakeEnvelope(receipt: Pick<ExitReceipt, "jobId" | "exitCode" | "signal" | "killedBy" | "elapsedMs">): string {
  const status = receipt.killedBy || receipt.signal ? "killed" : "exited";
  const exitCode = receipt.exitCode === null || receipt.exitCode === undefined ? "null" : String(receipt.exitCode);
  return `${COLD_WAKE_PREFIX} job=${receipt.jobId} status=${status} exit_code=${exitCode} elapsed=${formatColdWakeElapsed(receipt.elapsedMs)}`;
}

export function parseColdWakeEnvelope(text: string): ColdWakeEnvelope | null {
  const body = text.startsWith(T3_MCP_TOOL_WRAPPER_PREFIX)
    ? text.slice(T3_MCP_TOOL_WRAPPER_PREFIX.length)
    : text;
  if (!body.startsWith(COLD_WAKE_PREFIX)) return null;
  const match = COLD_WAKE_ENVELOPE_RE.exec(body);
  if (!match) return null;
  const [, jobId, status, rawCode, elapsedText] = match;
  if (!jobId || (status !== "exited" && status !== "killed") || !rawCode || !elapsedText) return null;
  const exitCode = rawCode === "null" ? null : Number.parseInt(rawCode, 10);
  if (exitCode !== null && !Number.isInteger(exitCode)) return null;
  return { jobId, status, exitCode, elapsedText };
}

export interface ExitReceipt extends JobMetadata {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  killedBy: KillReason | null;
  elapsedMs: number;
  finishedAt: number;
  adoptions: Adoption[];
  outputBytes?: number;
  truncated?: boolean;
  logWrapped?: boolean;
}

export function resolveControlEndpoint(runDir: string, jobId: string): string {
  if (process.platform === "win32") return `\\\\.\\pipe\\pi-cm-${jobId}`;
  const socketPath = join(runDir, `${jobId.slice(0, 8)}.sock`);
  if (Buffer.byteLength(socketPath) < 100) return socketPath;
  const hash = createHash("sha256").update(resolve(runDir)).digest("hex").slice(0, 12);
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
  const fallback = join("/tmp", `pi-cm-${uid}-${hash}`, `${jobId.slice(0, 8)}.sock`);
  if (Buffer.byteLength(fallback) >= 100) throw new Error("Job socket path must be shorter than 100 bytes");
  return fallback;
}

export function checkSurviveSupport({ platform, cgroupContent, allowUnsafeLinuxSurvive }: {
  platform: NodeJS.Platform;
  cgroupContent?: string | null;
  allowUnsafeLinuxSurvive?: boolean;
}): { supported: true } | { supported: false; reason: string } {
  if (platform === "darwin") return { supported: true };
  if (platform === "win32") return { supported: false, reason: "Windows does not support survive: true; use attached mode" };
  if (platform === "linux") {
    if (allowUnsafeLinuxSurvive === true) return { supported: true };
    try {
      const lines = (cgroupContent === undefined ? readFileSync("/proc/self/cgroup", "utf8") : cgroupContent ?? "")
        .trim().split("\n");
      const hasVisibleHierarchy = lines.some((line) => {
        const idx = line.indexOf(":/");
        return idx !== -1 && line.slice(idx + 2).length > 0;
      });
      if (
        lines.length > 0 &&
        lines.every((line) => /^\d+:[\w,=-]*:\/[^\r\n]*$/.test(line)) &&
        hasVisibleHierarchy &&
        !lines.some((line) => /(?:\.scope|\.service|\.slice)(?:\/|$)/.test(line) || /^\d+:name=systemd:/.test(line))
      ) {
        return { supported: true };
      }
    } catch {
      // An unreadable hierarchy is not evidence of a safe host.
    }
    return { supported: false, reason: "Linux survive: true refused: systemd-managed or unrecognized cgroup; use attached mode or explicitly opt in with allowUnsafeLinuxSurvive" };
  }
  return { supported: false, reason: `${platform} does not support survive: true; use attached mode` };
}

export function validateKillAfterMs(ms = DEFAULT_KILL_AFTER_MS): number {
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_KILL_AFTER_MS) {
    throw new RangeError(`killAfterMs must be an integer from 1 to ${MAX_KILL_AFTER_MS}`);
  }
  return ms;
}

export function encodeJsonLine(value: unknown): string {
  return JSON.stringify(value) + "\n";
}

export function readJsonLines(stream: Readable, onMessage: (value: unknown) => void, onError: (error: Error) => void): void {
  const maxBytes = 2 * 1024 * 1024;
  let parts: Buffer[] = [];
  let length = 0;
  let failed = false;
  stream.on("data", (chunk: Buffer) => {
    if (failed) return;
    try {
      for (let offset = 0; offset < chunk.length;) {
        const end = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, end === -1 ? undefined : end);
        length += part.length;
        if (length > maxBytes) throw new Error("JSONL frame exceeds 2 MiB");
        parts.push(part);
        if (end === -1) break;
        const line = Buffer.concat(parts, length).toString("utf8");
        parts = [];
        length = 0;
        offset = end + 1;
        onMessage(JSON.parse(line));
      }
    } catch (error) {
      failed = true;
      parts = [];
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function writeReceipt(path: string, receipt: HandoffReceipt | ExitReceipt): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, encodeJsonLine(receipt), { mode: 0o600, flag: "wx" });
  try {
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

export function sliceTail(buffer: Buffer, { lines, bytes = MAX_TAIL_BYTES }: TailOptions = {}): string {
  const limit = Number.isFinite(bytes) ? Math.max(0, Math.min(MAX_TAIL_BYTES, Math.trunc(bytes))) : MAX_TAIL_BYTES;
  if (limit === 0) return "";
  let start = Math.max(0, buffer.length - limit);
  if (lines !== undefined && Number.isFinite(lines)) {
    let remaining = Math.trunc(lines);
    if (remaining <= 0) return "";
    for (let i = buffer.length - (buffer.at(-1) === 10 ? 2 : 1); i >= start; i--) {
      if (buffer[i] === 10 && --remaining === 0) {
        start = i + 1;
        break;
      }
    }
  }
  // Never start mid-UTF-8 codepoint: skipping leading continuation bytes avoids expanding to 3-byte U+FFFD past `limit`.
  if (start > 0) {
    while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) {
      start++;
    }
    // Also skip a truncated leading multi-byte starter if its full sequence extends past buffer.length (unlikely at tail, safe check).
  }
  let sliced = buffer.subarray(start);
  let text = sliced.toString("utf8");
  let byteLen = Buffer.byteLength(text, "utf8");
  while (byteLen > limit && sliced.length > 0) {
    // Invalid bytes expand to 3-byte U+FFFD each; advance proportionally to avoid O(N^2) re-decoding.
    const step = Math.max(1, Math.ceil((byteLen - limit) / 3));
    let drop = Math.min(sliced.length, step);
    while (drop < sliced.length && (sliced[drop]! & 0xc0) === 0x80) {
      drop++;
    }
    sliced = sliced.subarray(drop);
    text = sliced.toString("utf8");
    byteLen = Buffer.byteLength(text, "utf8");
  }
  return text;
}

export function sliceHead(buffer: Buffer, maxBytes: number): string {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.trunc(maxBytes)) : MAX_TAIL_BYTES;
  if (limit === 0 || buffer.length === 0) return "";
  let end = Math.min(buffer.length, limit);
  if (end < buffer.length) {
    // Walk back to the start of the last UTF-8 sequence touching `end` so we never split a multi-byte char.
    let i = end - 1;
    let steps = 0;
    while (i > 0 && steps < 3 && (buffer[i]! & 0xc0) === 0x80) {
      i--;
      steps++;
    }
    const lead = buffer[i]!;
    const seqLen =
      lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (i + seqLen > end) {
      end = i;
    }
  }
  let sliced = buffer.subarray(0, end);
  let text = sliced.toString("utf8");
  let byteLen = Buffer.byteLength(text, "utf8");
  while (byteLen > limit && sliced.length > 0) {
    // Invalid bytes expand to 3-byte U+FFFD each; shrink proportionally so pathological buffers stay fast.
    const step = Math.max(1, Math.ceil((byteLen - limit) / 3));
    sliced = sliced.subarray(0, Math.max(0, sliced.length - step));
    text = sliced.toString("utf8");
    byteLen = Buffer.byteLength(text, "utf8");
  }
  return text;
}

/**
 * Collapse terminal carriage-return overwrite frames (e.g. curl/pip/docker progress bars)
 * while preserving normal CRLF (`\r\n`), standalone CR-only lines, and binary (`\0`) output.
 */
export function collapseCarriageReturns(text: string): string {
  const firstCr = text.indexOf("\r");
  if (firstCr === -1 || text.includes("\0")) return text;
  let bareCr = firstCr;
  while (bareCr !== -1 && text.charCodeAt(bareCr + 1) === 10) {
    bareCr = text.indexOf("\r", bareCr + 2);
  }
  if (bareCr === -1) return text;

  const out: string[] = [];
  let pos = text.lastIndexOf("\n", bareCr - 1) + 1;
  if (pos > 0) out.push(text.slice(0, pos));
  const len = text.length;
  let nextCr = bareCr;
  while (pos < len) {
    if (nextCr < pos) nextCr = text.indexOf("\r", pos);
    if (nextCr === -1) {
      out.push(text.slice(pos));
      break;
    }
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const hasCrlf = nl !== -1 && lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13;
    const bodyEnd = hasCrlf ? lineEnd - 1 : lineEnd;
    const eolEnd = nl === -1 ? len : nl + 1;

    if (nextCr >= bodyEnd) {
      out.push(text.slice(pos, eolEnd));
    } else {
      let segEnd = bodyEnd;
      let chosenStart = -1;
      let chosenEnd = -1;
      while (segEnd > pos) {
        const prevCr = text.lastIndexOf("\r", segEnd - 1);
        const segStart = prevCr < pos ? pos : prevCr + 1;
        if (segEnd > segStart) {
          chosenStart = segStart;
          chosenEnd = segEnd;
          break;
        }
        if (prevCr < pos) break;
        segEnd = prevCr;
      }
      if (chosenStart === -1) {
        out.push(text.slice(pos, eolEnd));
      } else {
        out.push(text.slice(chosenStart, chosenEnd));
        if (eolEnd > bodyEnd) out.push(text.slice(bodyEnd, eolEnd));
      }
    }
    pos = eolEnd;
  }
  return out.join("");
}

export interface MiddleTruncateOptions {
  totalBytes: number;
  maxBytes?: number;
  outputLogPath?: string;
  logWrapped?: boolean;
  logCapBytes?: number;
}

export function formatMiddleTruncatedOutput(
  headBuf: Buffer,
  tailBuf: Buffer,
  opts: MiddleTruncateOptions,
): string {
  const maxBytes = opts.maxBytes ?? MAX_TAIL_BYTES;
  const totalBytes = Math.max(opts.totalBytes, headBuf.length, tailBuf.length);
  if (totalBytes <= maxBytes && tailBuf.length === totalBytes) {
    return collapseCarriageReturns(sliceTail(tailBuf, { bytes: maxBytes }));
  }
  const logCapMb = Math.max(1, Math.round((opts.logCapBytes ?? MAX_OUTPUT_LOG_BYTES) / (1024 * 1024)));
  const buildMarker = (omittedBytes: number): string => {
    if (opts.outputLogPath) {
      return opts.logWrapped
        ? `… [${omittedBytes} bytes omitted; output exceeded ${logCapMb} MiB log cap, rolled tail log: ${opts.outputLogPath}] …`
        : `… [${omittedBytes} bytes omitted; full log (${totalBytes} bytes): ${opts.outputLogPath}] …`;
    }
    return `… [${omittedBytes} bytes omitted of ${totalBytes} bytes] …`;
  };

  // Reserve worst-case marker bytes (including surrounding newlines) so the final string stays <= maxBytes.
  const maxMarkerBytes = Buffer.byteLength(`\n${buildMarker(totalBytes)}\n`, "utf8");
  const availBytes = Math.max(0, maxBytes - maxMarkerBytes);
  if (availBytes === 0) {
    return collapseCarriageReturns(sliceTail(tailBuf, { bytes: maxBytes }));
  }

  const headBudget = headBuf.length > 0 ? Math.min(HEAD_CAPTURE_BYTES, Math.floor(availBytes / 4)) : 0;
  let headText = headBudget > 0 ? sliceHead(headBuf, headBudget) : "";
  if (headText && headBuf.length > Buffer.byteLength(headText, "utf8")) {
    const lastNl = headText.lastIndexOf("\n");
    if (lastNl >= 0 && lastNl >= Math.floor(headText.length / 2)) {
      headText = headText.slice(0, lastNl + 1);
    }
  }
  const headUsedBytes = Buffer.byteLength(headText, "utf8");

  const tailBudget = Math.max(0, availBytes - headUsedBytes);
  let tailText = tailBudget > 0 ? sliceTail(tailBuf, { bytes: tailBudget }) : "";
  if (tailText && tailBuf.length > Buffer.byteLength(tailText, "utf8")) {
    const firstNl = tailText.indexOf("\n");
    if (firstNl >= 0 && firstNl < 256 && firstNl < tailText.length - 1) {
      tailText = tailText.slice(firstNl + 1);
    }
  }
  const tailUsedBytes = Buffer.byteLength(tailText, "utf8");

  const omittedBytes = Math.max(0, totalBytes - headUsedBytes - tailUsedBytes);
  headText = collapseCarriageReturns(headText);
  tailText = collapseCarriageReturns(tailText);
  const marker = buildMarker(omittedBytes);
  const leadSep = headText && !headText.endsWith("\n") ? "\n" : "";
  const trailSep = tailText && !tailText.startsWith("\n") ? "\n" : "";
  return `${headText}${leadSep}${marker}${trailSep}${tailText}`;
}
