import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  DEFAULT_TOOL_ADAPTERS,
  adapterCallKey,
  buildAdapterBindingsPayload,
  describeNamespace,
  describeTool,
  describeToolSchema,
  findAdapterByCallKey,
  findAdapterByGlobal,
  findExactAdapterByTool,
  isAdapterReadOnly,
  mapAdapterArgs,
  normalizeArgsAgainstSchema,
  formatJsonSchemaAsTs,
  help,
  inferMcpNamespace,
  scriptToolName,
  resolveMcpServerTools,
  searchTools,
  type CatalogSnapshot,
  type KeptHelperInfo,
  type ToolAdapterSpec,
} from "../catalog/index.ts";
import {
  formatKeepHelperSignature,
  buildTrackAInstallScripts,
  projectActiveKeepHelpers,
  validateKeepHelper,
  type KvBranchEntry,
  type ActiveKeepHelper,
  type KeepBranchEntry,
} from "../continuity/index.ts";
import {
  ABSENT_PREIMAGE,
  FileMutationQueue,
  UndoStore,
  applyEdits,
  classifyFileToolErrorCode,
  computeContentHash,
  inspectTextFormat,
  modify,
  readLocalFileWithHash,
  expandHomePath,
  resolvePathSymlinkSafe,
  type StaleFileTracker,
  validateImageStructure,
} from "../files/index.ts";
import { resolveCanonicalFileKey } from "../files/stale-tracker.ts";
import {
  DEFAULT_WAIT_FOR_MS,
  formatArgvCommand,
  MAX_ERROR_MESSAGE_OUTPUT_BYTES,
  MAX_JS_OUTPUT_BYTES,
  MAX_OUTPUT_LOG_BYTES,
  MAX_TAIL_BYTES,
  sliceTail,
  MAX_TIMEOUT_LINKED_WAIT_MS,
  TIMEOUT_WAIT_GRACE_MS,
  type JobManager,
} from "../jobs/index.ts";
import type { CellExecResult, CellOutputEvent, VarSummary, VmClient } from "../runtime/index.ts";
import { describeEditMatches } from "../files/write-if.ts";
import { CellOptionsError, CellWrapError, RawBlockError, stripPostludeRawBlocks, wrapCellSource } from "../source/index.ts";
import { GraftPreflightError } from "../source/cell-wrapper.ts";
import { rankSuggestions, suggestSiblingPaths, suggestUnknownArgKeys } from "./suggestions.ts";
import { confirmBuiltinFindSentinel, FIND_NO_MATCH } from "./builtin-find.ts";
import {
  detectFffGrepPerFileCapNotice,
  filterPlainTextGrepOutput,
  formatFilteredGrepText,
  matchesFffGrepPreview,
  parseStructuredGrepOutput,
  rebaseExternalFffGrepText,
} from "./fff-parser.ts";
import { formatTable, formatUnifiedDiff } from "./formatters.ts";
import { concreteSearchFile, exactGrepCursorError, externalFffScope, fileMatchesSearchFilters, grepAuthorizedFile, searchResultPath, stripFffAnnotation, validateRustRegex } from "./search-scope.ts";
import {
  AssistantBatchLatch,
  BATCH_LATCH_SKIPPED_TEXT,
  CellAdmissionController,
  type TerminalControlKind,
} from "./latch.ts";
import {
  type CodemodeTelemetry,
  type TelemetryContext,
  type TelemetryEvent,
  sanitizeTelemetryJson,
} from "./telemetry.ts";
import {
  type ArgRepairEngine,
  type ArgRepairNotice,
  type SyntaxRepairNotice,
  formatArgRepairNotice,
  formatSyntaxRepairNotice,
  stripValidationErrorEcho,
  summarizeArgsRedacted,
} from "./arg-repair.ts";
import {
  EffectLedger,
  classifyImmediateToolError,
  formatLedgerEntries,
  formatRetainedLedgerEntries,
  formatSlowLedgerEntries,
  redactArgRepairPair,
  redactLedgerDetail,
  redactTextWithSecrets,
  sliceCodePointsAtOffsets,
  type EffectLedgerEntry,
  type EffectTruncationInfo,
  type ToolValidationHooks,
  type VerifiedCommandReceipt,
  type VerifiedEffects,
  type VerifiedWriteReceipt,
} from "./ledger.ts";
import type { PageMeta, PageReadOpts, PageReadResult, PageStore } from "../continuity/index.ts";
import {
  fitStructuredNotice,
  looksLikeJsonContainer,
  shortenStructuredJson,
  tryCompactJsonContainerLosslessly,
} from "./structured-return.ts";
import {
  DEFAULT_CLASSIFY_CONFIG,
  DEFAULT_LLM_CONFIG,
  ModelHelperCellTracker,
  executeClassify,
  executeLlm,
  type ClassifyHelperConfig,
  type HelperErrorTelemetry,
  type LlmHelperConfig,
  type ModelHelperRegistry,
  type ResolveHelperImageFile,
} from "./model-helpers.ts";

export interface NestedToolOutcome {
  isError: boolean;
  text: string;
  structuredContent?: Record<string, unknown>;
  details?: Record<string, unknown>;
  /** True when the tool body itself never executed (immediate validation/policy/abort error). */
  immediate?: boolean;
  images?: Array<{ data: string; mimeType: string }>;
}

export interface NestedToolExecutor {
  executeTool(name: string, args: unknown, signal?: AbortSignal): Promise<NestedToolOutcome>;
  getValidationHooks(name: string): ToolValidationHooks;
  getToolSchema(name: string): {
    description: string;
    parameters?: unknown;
    outputSchema?: unknown;
    isBuiltinFind?: boolean;
    isBuiltin?: boolean;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  } | undefined;
  isOwnFileOverrideActive(toolName: "read" | "write" | "edit"): boolean;
}

export interface TerminalControlRequest {
  kind: TerminalControlKind;
  adapter?: ToolAdapterSpec;
  args: unknown[];
  publishedOutputs: CellOutputEvent[];
  ledgerEntries: EffectLedgerEntry[];
  vars: VarSummary[];
}

export interface TerminalControlOutcome {
  text: string;
  details?: Record<string, unknown>;
  isError?: boolean;
}

export type TerminalControlHandler = (
  req: TerminalControlRequest,
  signal?: AbortSignal,
) => Promise<TerminalControlOutcome>;

/**
 * Extract an explicit positive `timeoutMs` from a non-bash nested tool call so the cell's
 * default wall-clock deadline can accommodate it (without overriding explicit `// @options`).
 */
function extractNestedToolTimeoutMs(args: unknown, schemaParams?: unknown): number | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const raw = (args as Record<string, unknown>).timeoutMs;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  let cap = MAX_TIMEOUT_LINKED_WAIT_MS;
  if (schemaParams && typeof schemaParams === "object") {
    const props = (schemaParams as { properties?: unknown }).properties;
    if (props && typeof props === "object") {
      const timeoutSchema = (props as Record<string, unknown>).timeoutMs;
      if (timeoutSchema && typeof timeoutSchema === "object") {
        const schemaMax = (timeoutSchema as { maximum?: unknown }).maximum;
        if (typeof schemaMax === "number" && Number.isFinite(schemaMax) && schemaMax > 0) {
          cap = Math.min(cap, schemaMax);
        }
      }
    }
  }
  const clamped = Math.min(Math.trunc(raw), cap);
  return clamped > 0 ? clamped : undefined;
}

export interface CellRunnerDeps {
  sessionId: string;
  branchId: string;
  branchAncestorIds?: ReadonlySet<string>;
  undoBranchFilter?: (meta: { branchId: string; toolCallId?: string }) => boolean;
  onJobWatchForWakeup?: (jobId: string, opts?: { quiet?: boolean }) => void;
  isJobWakeupRegistered?: (jobId: string) => boolean;
  onJobRegisteredColdWake?: (jobId: string) => void;
  isT3ColdWakeEligible?: () => boolean;
  onJobMarkQuiet?: (jobId: string) => void;
  isJobQuiet?: (jobId: string) => boolean;
  onJobCancelWakeup?: (jobId: string) => void;
  onJobAdopted?: (jobId: string) => void;
  snapshotBarrierHandoffJobs?: () => string[];
  registerActiveJobLaunchListener?: (cb: ((jobId: string) => void) | null) => void;
  cwd: string;
  vm: VmClient;
  undoStore: UndoStore;
  jobManager: JobManager;
  batchLatch: AssistantBatchLatch;
  sessionKvStore: { get(k: string): unknown; set(k: string, v: unknown): unknown; delete(k: string): boolean; keys(): IterableIterator<string>; clear(): void; readonly size: number; drainPostBarrierEntries?: () => KvBranchEntry[] };
  onBarrierCrossKv?: (targetId: string | null | undefined) => void;
  pageStore?: PageStore;
  getVisiblePageContext?: (barrierOverride?: {
    targetId?: string | null;
    handedOffPageIds?: readonly string[];
    prePageIds?: ReadonlySet<string>;
  }) => { visibleEntryIds: ReadonlySet<string> | null; hiddenIds: ReadonlySet<string>; handedOffPageIds?: ReadonlySet<string> };
  getCatalogSnapshot: () => CatalogSnapshot;
  getActiveKeepHelpers: () => ReadonlyMap<string, ActiveKeepHelper>;
  getTargetKeepEntries?: (targetId: string | null | undefined) => readonly KeepBranchEntry[];
  acmGraftCallable?: boolean;
  getPossibleAcmTargetKeptNames?: () => ReadonlySet<string> | undefined;
  getNextKeepRevision?: (name: string) => number;
  appendKeepEntry: (entry: KeepBranchEntry) => void;
  toolAdapters?: readonly ToolAdapterSpec[];
  argRepair?: ArgRepairEngine;
  onSyntaxRepaired?: (repairedJs: string, signal?: AbortSignal) => Promise<void>;
  telemetry?: CodemodeTelemetry;
  measureVmRun?: boolean;
  deferCellSummary?: (finish: (update?: DeferredCellSummaryUpdate) => void) => void;
  getTelemetryContext?: () => TelemetryContext;
  nestedTools: NestedToolExecutor;
  onTerminalControl: TerminalControlHandler;
  onOutput?: (event: CellOutputEvent) => void;
  staleTracker?: StaleFileTracker;
  fileQueue?: FileMutationQueue;
  trashedPaths?: Set<string>;
  modelRegistry?: ModelHelperRegistry;
  classifyConfig?: ClassifyHelperConfig;
  llmConfig?: LlmHelperConfig;
}

export interface DeferredCellSummaryUpdate {
  outputChars?: number;
  postBarrierOutputChars?: number;
  rebound?: {
    readonly segment: "plain" | "post";
    readonly truncated: boolean;
    readonly boundMeta?: {
      readonly truncated: boolean;
      readonly rawOutputChars: number;
      readonly truncationMode?: "compacted" | "structured" | "fallback";
      readonly truncationDetail?: string;
      readonly autoPaged?: boolean;
    };
  };
}

export interface ReboundBoundedDelivery {
  readonly text: string;
  readonly slowCallsOffset?: number;
  readonly pageId?: string;
  readonly truncated: boolean;
  readonly boundMeta?: {
    readonly truncated: boolean;
    readonly rawOutputChars: number;
    readonly truncationMode?: "compacted" | "structured" | "fallback";
    readonly truncationDetail?: string;
    readonly autoPaged?: boolean;
  };
}

export interface RunCodemodeCellInput {
  toolCallId: string;
  assistantEntryId: string | null;
  source: string;
  description?: string;
  signal?: AbortSignal;
  defaultWaitForMs?: number;
}

export interface CodemodeCellFacts {
  files?: string[];
  skills?: string[];
  commits?: string[];
  answers?: Array<{ question: string; answer: string }>;
}

export interface BarrierPostResult {
  tool: string;
  callKey: string;
  ok: boolean;
  hasContent: boolean;
  text: string;
  slowCallsOffset?: number;
  images?: Array<{ data: string; mimeType: string }>;
  pageIds?: string[];
  verifiedEffects?: VerifiedEffects;
  errorKind?: CellExecResult["errorKind"];
  errorCode?: string;
  reboundWithNotice?: (extraNotices: readonly string[]) => ReboundBoundedDelivery;
}

export interface RunCodemodeCellResult {
  ok: boolean;
  skippedByLatch?: boolean;
  text: string;
  slowCallsOffset?: number;
  images: Array<{ data: string; mimeType: string }>;
  ledger: EffectLedgerEntry[];
  outputs: CellOutputEvent[];
  terminalControl?: { kind: TerminalControlKind; outcome: TerminalControlOutcome };
  barrierCrossed?: { tool: string; callKey: string; preserveVm: boolean; targetId?: string | null };
  barrierBackupPending?: boolean;
  postBarrier?: BarrierPostResult;
  postBarrierKeepEntries?: KeepBranchEntry[];
  postBarrierKvEntries?: KvBranchEntry[];
  postBarrierJobIds?: string[];
  handoffJobIds?: string[];
  jobPending?: { jobIds: string[] };
  forgetUsed: boolean;
  forgetAllRequested: boolean;
  forgetAllIncludeKept: boolean;
  argRepairNotices?: ArgRepairNotice[];
  syntaxRepairNotice?: SyntaxRepairNotice;
  facts?: CodemodeCellFacts;
  touchedPaths?: ReadonlySet<string>;
  verifiedEffects?: VerifiedEffects;
  pageId?: string;
  pageIds?: string[];
  cellExec?: CellExecResult;
  reboundWithNotice?: (extraNotices: readonly string[]) => ReboundBoundedDelivery;
}

const FACT_EDIT_TOOLS = new Set(["replace", "replace_match", "insert", "edit", "write"]);
const FACT_GIT_COMMIT_LINE = /^\[([^\r\n]+?)(?: \(root-commit\))? ([0-9a-f]{4,40})\] ([^\r\n]+)$/gm;
const FACT_GIT_COMMIT_CMD = /\bgit\b[\s\S]*?\b(?:commit|cherry-pick|revert|am)\b/;

function extractSnapshotPath(snapshotId: unknown): string | undefined {
  if (typeof snapshotId !== "string" || !snapshotId.includes("|")) return undefined;
  const parts = snapshotId.split("|");
  // v2|<canonicalPath>|<mtime>|<size>|<hash>|<lines> — preserve any '|' inside path.
  if (parts[0] === "v2" && parts.length >= 6) {
    const p = parts.slice(1, -4).join("|");
    return p.trim() ? p : undefined;
  }
  const p = parts.slice(1).join("|");
  return p.trim() ? p : undefined;
}
const FACT_MAX_FILES = 30;
const FACT_MAX_COMMITS = 20;
const FACT_MAX_ANSWERS = 10;

function pushRecentBounded(list: string[], item: string, max: number): void {
  const idx = list.indexOf(item);
  if (idx >= 0) list.splice(idx, 1);
  list.push(item);
  if (list.length > max) list.splice(0, list.length - max);
}

type BarrierSegment = "pre" | "post";

const EDIT_PREFLIGHT_ERROR_HEAD = "Edit preflight failed";
const MAX_EDIT_DIAGNOSTIC_BYTES = 512 * 1024;

// Only use the preimage after its hash matches a same-segment authorized full-read proof.
function describeEditNearMatch(content: string, oldText: string): string | undefined {
  const substantive = oldText.search(/\S/);
  if (substantive === -1) return undefined;
  const anchor = oldText.slice(0, Math.max(8, substantive + 4));
  if (anchor.trim().length < 4) return undefined;
  let best = -1, bestPrefix = 0, tied = false;
  let start = content.indexOf(anchor);
  for (let candidates = 0; start !== -1; candidates++) {
    if (candidates === 64) return undefined;
    let prefix = anchor.length;
    while (prefix < oldText.length && content[start + prefix] === oldText[prefix]) prefix++;
    if (prefix > bestPrefix) {
      bestPrefix = prefix;
      best = start;
      tied = false;
    } else if (prefix === bestPrefix) {
      tied = true;
    }
    start = content.indexOf(anchor, start + 1);
  }
  if (best < 0 || tied || bestPrefix === oldText.length) return undefined;
  const mismatch = best + bestPrefix;
  // Use the same LF-based counting as read(); don't print more than a small fragment on one line.
  let line = 1, lineStart = 0;
  for (let i = 0; i < mismatch; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  const column = mismatch - lineStart + 1;
  const newline = content.indexOf("\n", mismatch);
  const lineEnd = newline === -1 ? content.length : newline;
  let hint = `Closest exact prefix: first difference at line ${line}, column ${column}. Inspect that location before correcting this edit.`;
  if (lineEnd - lineStart <= 160) {
    const rawLine = content.slice(lineStart, lineEnd).replace(/\r$/, "");
    if (/^[\x20-\x7e]+$/.test(rawLine) && !/[<>`]/.test(rawLine) && redactLedgerDetail(rawLine) === rawLine) {
      const pos = Math.max(0, column - 5);
      const excerpt = rawLine.slice(pos, pos + 28);
      if (excerpt.trim()) hint += ` File excerpt: ${JSON.stringify(excerpt)}.`;
    }
  }
  return hint;
}

interface PreparedModify {
  showDiff: boolean;
  filePath: string;
  preBytes: Buffer;
  preHash: string;
  seg: BarrierSegment;
}

// A write grant alone must not expose deleted lines or surrounding text.
function verifyDiffRead(read: NestedToolOutcome, path: string, before: Buffer): void {
  const raw = read.structuredContent;
  if (read.isError || read.immediate || read.images?.length || typeof raw?.content !== "string" ||
      raw.content !== read.text || read.details?.path !== path || raw.hash !== read.details.hash ||
      raw.hash !== computeContentHash(before) || !before.equals(Buffer.from(raw.content, "utf8"))) {
    throw Object.assign(new Error("Diff requires an authorized, unmodified whole-file text read; nothing written."), { code: "EACCES", toolName: "read" });
  }
}

function textReceipt(outcome: NestedToolOutcome, before: Buffer | null, after: Buffer, showDiff: boolean) {
  const sc = outcome.structuredContent;
  if (!sc || typeof sc !== "object") return outcome.text;
  const receipt = { ...sc, ...inspectTextFormat(after) };
  if (!showDiff) return receipt;
  // A result hook may change the receipt. Never present an unverified delta or
  // turn an already completed mutation into a retryable formatting failure.
  if (sc.preHash !== (before ? computeContentHash(before) : ABSENT_PREIMAGE) || sc.hash !== computeContentHash(after)) {
    return { ...receipt, diff: "(diff unavailable: write hashes do not match)" };
  }
  return { ...receipt, diff: formatUnifiedDiff(before?.toString("utf8") ?? "", after.toString("utf8"), {
    labelA: before ? "before" : "/dev/null", labelB: "after", context: 2, maxLines: 3000, maxTotalChars: 3000,
  }) };
}

interface ShellBuilderConfig {
  command: string;
  argv?: string[];
  stdin?: string;
  cwd?: string;
  timeoutMs?: number;
  waitForMs?: number;
  backgroundWake?: boolean;
  nothrow?: boolean;
  quiet?: boolean;
  survive?: boolean;
  mode?: "full" | "text" | "json" | "lines";
  envelope?: boolean;
}

export class CellRunner {
  private readonly deps: CellRunnerDeps;
  private readonly trashedPaths: Set<string>;
  private readonly fileQueue: FileMutationQueue;

  constructor(deps: CellRunnerDeps) {
    this.deps = deps;
    this.trashedPaths = deps.trashedPaths ?? new Set<string>();
    this.fileQueue = deps.fileQueue ?? new FileMutationQueue();
  }

  async run(input: RunCodemodeCellInput): Promise<RunCodemodeCellResult> {
    const { toolCallId, assistantEntryId, source, signal } = input;
    const defaultWaitForMs = input.defaultWaitForMs ?? DEFAULT_WAIT_FOR_MS;

    // 1. Check sibling Batch Latch BEFORE touching VM or emitting any effect (SPEC §1.2.2)
    const cellStartedAt = performance.now();
    const resolveTelCtx = (): TelemetryContext => {
      const base = this.deps.getTelemetryContext?.();
      return base
        ? { ...base, toolCallId }
        : { sessionId: this.deps.sessionId, branchId: this.deps.branchId, toolCallId };
    };
    const telemetry = this.deps.telemetry;
    const telemetryEnabled = telemetry?.isEnabled() === true;
    const executionId = telemetryEnabled ? randomUUID() : undefined;
    const emitTel = (ev: TelemetryEvent, ctx?: TelemetryContext): void => {
      if (!telemetryEnabled) return;
      const event = ev.event === "cell_summary" || ev.event === "tool_failure" ? { ...ev, executionId } : ev;
      telemetry?.record(event, ctx ?? resolveTelCtx());
    };

    if (assistantEntryId) {
      const latched = this.deps.batchLatch.checkSibling(assistantEntryId, toolCallId);
      if (latched) {
        emitTel({
          event: "cell_summary",
          ok: true,
          skippedByLatch: true,
          elapsedMs: 0,
          nestedCallCount: 0,
          outputChars: BATCH_LATCH_SKIPPED_TEXT.length,
          truncated: false,
          lintWarningCount: 0,
          discardedBindingsCount: 0,
          argRepairCount: 0,
          jobPending: false,
        });
        return {
          ok: true,
          skippedByLatch: true,
          text: BATCH_LATCH_SKIPPED_TEXT,
          images: [],
          ledger: [],
          outputs: [],
          forgetUsed: false,
          forgetAllRequested: false,
          forgetAllIncludeKept: false,
        };
      }
    }

    const admission = new CellAdmissionController();
    const cellAbort = new AbortController();
    // BarrierSegment declared at module scope
    const ledger = new EffectLedger();
    const ledgerSegmentById = new Map<string, BarrierSegment>();
    const editPreflightFailures = new Map<string, { seg: BarrierSegment; pathLabel: string; hint?: string }>();
    // Proofs are per invocation and per segment. Store only digests, never extra copies of file text.
    const editReadHashes = { pre: new Map<string, string>(), post: new Map<string, string>() };

    const failureReceipts = new Map<string, { effectId?: string; code?: string; message: string; seg: BarrierSegment }>();
    const stampFailure = (err: Error, effectId?: string, seg = effectId ? ledgerSegmentById.get(effectId) : undefined): Error => {
      // Ledger IDs are predictable. Use a per-error token in the guest, and resolve against host receipts only.
      let stamp = effectId;
      if (seg && (seg === "post" || (effectId && editPreflightFailures.has(effectId)))) {
        const code = (err as Error & { code?: unknown }).code;
        stamp = randomUUID();
        failureReceipts.set(stamp, {
          effectId,
          seg,
          code: typeof code === "string" && /^[A-Z][A-Z0-9_.:-]{0,63}$/.test(code) ? code : undefined,
          message: err.message ? `Error: ${err.message}` : "Error",
        });
      }
      if (stamp) Object.defineProperty(err, "__cmFailureCallId", { value: stamp, enumerable: false, configurable: true });
      return err;
    };
    const reportStampedFailure = (
      err: Error,
      event: Omit<Extract<TelemetryEvent, { event: "tool_failure" }>, "event" | "failureCallId"> & { failureCallId: string },
    ): Error => {
      emitTel({ event: "tool_failure", ...event });
      return stampFailure(err, event.failureCallId);
    };
    const truncationContinuations = new Map<string, TruncationContinuationIdentity>();
    const recordTruncationContinuation = (
      id: string,
      toolName: string,
      seg: BarrierSegment,
      args: unknown,
      detected?: {
        rawCursor?: string;
        compositeNext?: Record<string, string | number | boolean>;
        unconsumableReason?: string;
      },
    ): void => {
      if (!detected?.rawCursor && !detected?.compositeNext) {
        truncationContinuations.delete(id);
        return;
      }
      const targetKey = detected.compositeNext
        ? extractContinuationTargetKey(toolName, args, detected.compositeNext)
        : undefined;
      truncationContinuations.set(id, {
        toolName,
        seg,
        ...(detected.rawCursor ? { rawCursor: detected.rawCursor } : {}),
        ...(detected.compositeNext ? { compositeNext: detected.compositeNext } : {}),
        ...(targetKey !== undefined ? { targetKey } : {}),
        ...(detected.unconsumableReason ? { unconsumableReason: detected.unconsumableReason } : {}),
      });
    };
    const consumeMatchingContinuations = (
      currentId: string,
      toolName: string,
      seg: BarrierSegment,
      args: unknown,
      explicitRawCursor?: string,
    ): void => {
      const consumedTokens = extractConsumedCursorTokens(args);
      if (explicitRawCursor && !consumedTokens.includes(explicitRawCursor)) {
        consumedTokens.push(explicitRawCursor);
      }
      const argRec =
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : undefined;
      const fullyConsumedIds = new Set<string>();
      const partiallyConsumed = new Map<string, string>();
      for (const [prevId, ident] of truncationContinuations.entries()) {
        if (prevId === currentId || ident.seg !== seg || ident.toolName !== toolName) continue;
        let matched = false;
        if (ident.rawCursor && consumedTokens.includes(ident.rawCursor)) {
          matched = true;
        } else if (ident.compositeNext && argRec) {
          if (
            ident.targetKey === extractContinuationTargetKey(toolName, argRec, ident.compositeNext) &&
            matchesCompositeNextArgs(toolName, argRec, ident.compositeNext)
          ) {
            matched = true;
          }
        }
        if (!matched) continue;
        if (ident.unconsumableReason) {
          partiallyConsumed.set(prevId, ident.unconsumableReason);
        } else {
          fullyConsumedIds.add(prevId);
        }
      }
      if (fullyConsumedIds.size > 0) {
        ledger.markTruncationConsumed((e) => fullyConsumedIds.has(e.id));
        for (const id of fullyConsumedIds) truncationContinuations.delete(id);
      }
      for (const [id, reason] of partiallyConsumed.entries()) {
        ledger.setTruncation(id, { reason });
        truncationContinuations.delete(id);
      }
    };
    const images: Array<{ data: string; mimeType: string; seg: BarrierSegment }> = [];
    const MAX_ARG_REPAIR_ATTEMPTS_PER_CELL = 2;
    const argRepairNotices: Array<{ notice: ArgRepairNotice; seg: BarrierSegment }> = [];
    const argRepairBlockedKeys = new Set<string>();
    const argRepairInFlightKeys = new Set<string>();
    let argRepairAttempts = 0;
    let syntaxRepairNotice: SyntaxRepairNotice | undefined;
    let effectiveSource = source;
    let lastFailedToolName: string | undefined;
    let lastFailedErrorCode: string | undefined;
    const failedBashLogs = new Map<string, { path: string; wrapped: boolean; seg: BarrierSegment }>();
    const localQuietJobIds = new Set<string>();
    const markQuietJob = (jobId: string): void => {
      localQuietJobIds.add(jobId);
      this.deps.onJobMarkQuiet?.(jobId);
    };
    const isQuietJob = (jobId: string): boolean =>
      localQuietJobIds.has(jobId) || Boolean(this.deps.isJobQuiet?.(jobId));
    const preparedModifies = new Map<string, PreparedModify>();
    const launchedJobIds: string[] = [];
    const postBarrierJobIds: string[] = [];
    const recordPostBarrierJob = (jobId: string): void => {
      if (jobId && !postBarrierJobIds.includes(jobId)) postBarrierJobIds.push(jobId);
    };
    let activePreShellCalls = 0;
    const createdPageIds = new Set<string>();
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();

    const adapters = this.deps.toolAdapters ?? DEFAULT_TOOL_ADAPTERS;
    const classifyCfg = this.deps.classifyConfig ?? DEFAULT_CLASSIFY_CONFIG;
    const llmCfg = this.deps.llmConfig ?? DEFAULT_LLM_CONFIG;
    const modelHelperTracker = new ModelHelperCellTracker(classifyCfg, llmCfg);
    let pendingTerminal: { kind: TerminalControlKind; adapter?: ToolAdapterSpec; args: unknown[] } | null = null;
    interface ActiveBarrierState {
      tool: string;
      callKey: string;
      preserveVm: boolean;
      outputIndex: number;
      prePageIds: Set<string>;
      resultValue: unknown;
      targetId?: string | null;
      handedOffPageIds?: readonly string[];
    }
    const searchOutputsBySeg = new Map<BarrierSegment, Array<{ text: string; truncated: boolean }>>();
    const recordSearchOutput = (seg: BarrierSegment, text: string, truncated: boolean): void => {
      if (!text.trim()) return;
      const list = searchOutputsBySeg.get(seg);
      if (list) list.push({ text, truncated });
      else searchOutputsBySeg.set(seg, [{ text, truncated }]);
    };
    let barrierState: ActiveBarrierState | null = null;
    let barrierBackupArmed = false;
    let barrierSlot: { settled: Promise<"crossed" | "failed"> } | null = null;
    let barrierHandoffJobIds: string[] = [];
    const currentSegment = (): BarrierSegment => (barrierState !== null ? "post" : "pre");
    const origLedgerStart = ledger.start.bind(ledger);
    const startLedgerInSeg = (inp: Parameters<EffectLedger["start"]>[0], seg: BarrierSegment): string => {
      const id = origLedgerStart(inp);
      ledgerSegmentById.set(id, seg);
      return id;
    };
    ledger.start = (inp) => startLedgerInSeg(inp, currentSegment());
    const origLedgerNotStarted = ledger.recordNotStarted.bind(ledger);
    const recordNotStartedInSeg = (
      inp: Parameters<EffectLedger["recordNotStarted"]>[0],
      seg: BarrierSegment,
    ): EffectLedgerEntry => {
      const entry = origLedgerNotStarted(inp);
      ledgerSegmentById.set(entry.id, seg);
      return entry;
    };
    ledger.recordNotStarted = (inp) => recordNotStartedInSeg(inp, currentSegment());
    const skippedWaits = { pre: new Set<string>(), post: new Set<string>() };
    // A later status, short wait or kill can cancel the wakeup before delivery.
    const waitNotice = (seg: BarrierSegment) => [...skippedWaits[seg]].some(id => this.deps.isJobWakeupRegistered?.(id))
      ? "[waitFor] Long wait skipped: completion wakeup registered. Finish independent work, then end the turn. Do not poll or sleep."
      : undefined;
    let jobPendingSeal = false;
    let sealedWaitForMs = defaultWaitForMs;
    let forgetUsed = false;
    let forgetAllRequested = false;
    let forgetAllIncludeKept = false;
    const postBarrierKeepEntries: KeepBranchEntry[] = [];
    const getEffectivePostBarrierKeepEntries = (): KeepBranchEntry[] => {
      const baseEntries: readonly KeepBranchEntry[] = this.deps.getTargetKeepEntries
        ? this.deps.getTargetKeepEntries(barrierState?.targetId)
        : [...this.deps.getActiveKeepHelpers().values()].map((h) => ({
            type: "keep_set" as const,
            name: h.name,
            source: h.source,
            sha256: h.sha256,
            revision: h.revision,
            createdAt: "",
          }));
      return [...baseEntries, ...postBarrierKeepEntries];
    };
    const getCurrentActiveKeepHelpers = (): ReadonlyMap<string, ActiveKeepHelper> =>
      currentSegment() === "post"
        ? projectActiveKeepHelpers(getEffectivePostBarrierKeepEntries())
        : this.deps.getActiveKeepHelpers();
    const getNextKeepRev = (name: string, prevRev = 0): number => {
      if (currentSegment() === "post") {
        let maxRev = prevRev;
        for (const e of getEffectivePostBarrierKeepEntries()) {
          if (e.name === name && e.revision > maxRev) maxRev = e.revision;
        }
        if (barrierState?.targetId === undefined && this.deps.getNextKeepRevision) {
          maxRev = Math.max(maxRev, this.deps.getNextKeepRevision(name) - 1);
        }
        return maxRev + 1;
      }
      return this.deps.getNextKeepRevision
        ? Math.max(this.deps.getNextKeepRevision(name), prevRev + 1)
        : prevRev + 1;
    };

    const resolvePath = (p: string): string => resolve(this.deps.cwd, expandHomePath(p));
    const factFiles: Array<{ value: string; seg: BarrierSegment }> = [];
    const factSkills: Array<{ value: string; seg: BarrierSegment }> = [];
    const factCommits: Array<{ value: string; seg: BarrierSegment }> = [];
    const factAnswers: Array<{ question: string; answer: string; seg: BarrierSegment }> = [];
    const pushSegmentedFact = (
      list: Array<{ value: string; seg: BarrierSegment }>,
      value: string,
      seg: BarrierSegment,
      max: number,
    ): void => {
      const idx = list.findIndex((item) => item.value === value && item.seg === seg);
      if (idx >= 0) list.splice(idx, 1);
      list.push({ value, seg });
      let countForSeg = 0;
      for (const item of list) if (item.seg === seg) countForSeg++;
      while (countForSeg > max) {
        const dropIdx = list.findIndex((item) => item.seg === seg);
        if (dropIdx < 0) break;
        list.splice(dropIdx, 1);
        countForSeg--;
      }
    };
    const touchedPaths = new Set<string>();
    const verifiedWrites: Array<{ receipt: VerifiedWriteReceipt; seg: BarrierSegment; undoMutation?: symbol }> = [];
    const verifiedCommands: Array<{ receipt: VerifiedCommandReceipt; seg: BarrierSegment }> = [];
    const emitVerifiedEffects = () => {};
    const buildVerifiedEffects = (seg?: BarrierSegment): VerifiedEffects | undefined => {
      const writes = (seg ? verifiedWrites.filter((w) => w.seg === seg) : verifiedWrites).map((w) => w.receipt);
      const commands = (seg ? verifiedCommands.filter((c) => c.seg === seg) : verifiedCommands).map((c) => c.receipt);
      return writes.length > 0 || commands.length > 0 ? { toolCallId, writes, commands } : undefined;
    };
    const staleGen = this.deps.staleTracker?.generation;

    const recordSucceededFact = async (
      toolName: string,
      toolArgs: unknown,
      outcome: NestedToolOutcome,
      okStatus: "ok" | "detached" | "killed",
      exitCode: number | null | undefined,
      runOpts: { quiet?: boolean; skipContinuationConsume?: boolean; diffPreflight?: boolean; undoMutation?: symbol } | undefined,
      seg: BarrierSegment,
    ): Promise<void> => {
      const argRec =
        toolArgs && typeof toolArgs === "object" && !Array.isArray(toolArgs)
          ? (toolArgs as Record<string, unknown>)
          : undefined;
      const scPath = typeof outcome.structuredContent?.path === "string" ? outcome.structuredContent.path : undefined;
      const detailsPath = typeof outcome.details?.path === "string" ? outcome.details.path : undefined;
      const snapPath = extractSnapshotPath(outcome.details?.snapshotId);
      const argPath = typeof argRec?.path === "string" ? argRec.path : undefined;
      const isAbs = (p: string | undefined): p is string =>
        typeof p === "string" && (p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p));
      // Prefer canonical absolute tool-reported paths over display paths (e.g. a literal `~` dir) and args.path.
      const rawPath = isAbs(scPath)
        ? scPath
        : isAbs(snapPath)
          ? snapPath
          : isAbs(detailsPath)
            ? detailsPath
            : argPath ?? snapPath ?? detailsPath ?? scPath;
      if (FACT_EDIT_TOOLS.has(toolName) && rawPath && rawPath.trim()) {
        const safePath = await resolvePathSymlinkSafe(rawPath, this.deps.cwd).catch(() => resolvePath(rawPath));
        pushSegmentedFact(factFiles, safePath, seg, FACT_MAX_FILES);
        touchedPaths.add(safePath);
        const writeHash =
          typeof outcome.structuredContent?.hash === "string"
            ? outcome.structuredContent.hash
            : typeof outcome.details?.hash === "string"
              ? outcome.details.hash
              : undefined;
        // Our overrides already recorded the commit before tool_result hooks ran.
        // Re-statting here would treat an intervening editor save as our own.
        if ((toolName === "write" || toolName === "edit") && this.deps.nestedTools.isOwnFileOverrideActive(toolName)) {
          if (this.deps.staleTracker) touchedPaths.add(await resolveCanonicalFileKey(safePath));
        } else if (writeHash === ABSENT_PREIMAGE) {
          const removed = await this.deps.staleTracker?.recordDeleted(safePath, staleGen);
          if (removed) for (const k of removed) touchedPaths.add(k);
        } else {
          const canonicalKey = await this.deps.staleTracker?.recordWrite(safePath, writeHash, staleGen);
          if (canonicalKey) touchedPaths.add(canonicalKey);
        }
        const wOp: VerifiedWriteReceipt["op"] = toolName === "edit" ? "edit" : "write";
        verifiedWrites.push({
          seg,
          undoMutation: runOpts?.undoMutation,
          receipt: { op: wOp, path: safePath, ...(writeHash && writeHash !== ABSENT_PREIMAGE ? { sha256: writeHash } : {}) },
        });
        emitVerifiedEffects();
      } else if (toolName === "read" && rawPath && rawPath.trim() && !runOpts?.diffPreflight) {
        const safePath = await resolvePathSymlinkSafe(rawPath, this.deps.cwd).catch(() => resolvePath(rawPath));
        if (/(^|\/)SKILL\.md$/.test(rawPath)) {
          pushSegmentedFact(factSkills, safePath, seg, FACT_MAX_FILES);
        }
        touchedPaths.add(safePath);
        const readHash =
          typeof outcome.structuredContent?.hash === "string"
            ? outcome.structuredContent.hash
            : typeof outcome.details?.hash === "string"
              ? outcome.details.hash
              : undefined;
        const canonicalKey = await this.deps.staleTracker?.recordRead(safePath, readHash, staleGen);
        if (canonicalKey) touchedPaths.add(canonicalKey);
        const readOutcomeTruncated = Boolean(detectRunOutcomeTruncation("read", outcome, false, argRec));
        const readOffsetNum = typeof argRec?.offset === "number" ? argRec.offset : undefined;
        const readHasLimit = argRec?.limit !== undefined;
        const readLineCount = typeof outcome.structuredContent?.lineCount === "number" ? outcome.structuredContent.lineCount : undefined;
        const readSelectedLines =
          typeof outcome.structuredContent?.selectedLineCount === "number" ? outcome.structuredContent.selectedLineCount : undefined;
        const readCoversFullFile =
          !runOpts?.skipContinuationConsume &&
          argRec?.hex !== true &&
          !readOutcomeTruncated &&
          (readOffsetNum === undefined || readOffsetNum <= 1) &&
          (!readHasLimit || (readLineCount !== undefined && readSelectedLines !== undefined && readSelectedLines >= readLineCount));
        if (readCoversFullFile) {
          const unconsumedBashLogs = ledger
            .snapshot()
            .filter(
              (e) =>
                ledgerSegmentById.get(e.id) === seg &&
                e.toolName === "bash" &&
                Boolean(e.truncation && !e.truncation.consumed && !e.truncation.logWrapped && e.truncation.outputLogPath),
            );
          if (unconsumedBashLogs.length > 0) {
            const matchedIds = new Set<string>();
            for (const entry of unconsumedBashLogs) {
              const logPath = entry.truncation!.outputLogPath!;
              const resolvedLog = await resolvePathSymlinkSafe(logPath, this.deps.cwd).catch(() => resolvePath(logPath));
              if (resolvedLog === safePath) matchedIds.add(entry.id);
            }
            if (matchedIds.size > 0) {
              ledger.markTruncationConsumed((e) => matchedIds.has(e.id));
            }
          }
        }
      } else if (toolName === "bash") {
        const isQuiet = Boolean(runOpts?.quiet || argRec?.quiet === true);
        const sc = outcome.structuredContent;
        const det = outcome.details;
        const rawCmd = typeof argRec?.command === "string" ? argRec.command : "";
        const jobId = typeof sc?.jobId === "string" ? sc.jobId : typeof det?.jobId === "string" ? det.jobId : undefined;
        const effectiveExit =
          exitCode !== undefined
            ? exitCode
            : typeof det?.exitCode === "number" || det?.exitCode === null
              ? (det.exitCode as number | null)
              : undefined;
        const cmdState: VerifiedCommandReceipt["state"] =
          okStatus === "killed" ? "killed" : okStatus === "detached" ? "running" : effectiveExit !== undefined ? "exited" : "unknown";
        const okOutRaw = !isQuiet && cmdState === "exited" && typeof effectiveExit === "number" && effectiveExit !== 0
          ? String(typeof sc?.output === "string" ? sc.output : outcome.text).trim().split(/\r?\n/).filter((l) => l.trim()).slice(-2).join(" | ")
          : "";
        verifiedCommands.push({
          seg,
          receipt: {
            cmd: isQuiet ? "[quiet command]" : redactLedgerDetail(rawCmd, 140),
            state: cmdState,
            exitCode: cmdState === "exited" && typeof effectiveExit === "number" ? effectiveExit : null,
            ...(jobId ? { jobId } : {}),
            ...(isQuiet ? { quiet: true } : {}),
            ...(okOutRaw ? { errTail: redactLedgerDetail(okOutRaw, 180) } : {}),
          },
        });
        emitVerifiedEffects();
        if (isQuiet || okStatus !== "ok") return;
        const sigName =
          typeof sc?.signal === "string" && sc.signal
            ? sc.signal
            : typeof det?.signal === "string" && det.signal
              ? det.signal
              : undefined;
        if (sigName || effectiveExit === null || (effectiveExit !== undefined && effectiveExit !== 0)) {
          return;
        }
        const cmd = typeof argRec?.command === "string" ? argRec.command : "";
        if (FACT_GIT_COMMIT_CMD.test(cmd)) {
          const rawOut =
            typeof sc?.output === "string"
              ? sc.output
              : outcome.text;
          for (const m of rawOut.matchAll(FACT_GIT_COMMIT_LINE)) {
            const line = redactLedgerDetail(`${m[2]} ${m[3]} (${m[1]})`, 200);
            pushSegmentedFact(factCommits, line, seg, FACT_MAX_COMMITS);
          }
        }
      }
    };

    const buildFacts = (seg?: BarrierSegment): CodemodeCellFacts | undefined => {
      const files: string[] = [];
      for (const item of factFiles) {
        if (!seg || item.seg === seg) pushRecentBounded(files, item.value, FACT_MAX_FILES);
      }
      const skills: string[] = [];
      for (const item of factSkills) {
        if (!seg || item.seg === seg) pushRecentBounded(skills, item.value, FACT_MAX_FILES);
      }
      const commits: string[] = [];
      for (const item of factCommits) {
        if (!seg || item.seg === seg) pushRecentBounded(commits, item.value, FACT_MAX_COMMITS);
      }
      const answers = (seg ? factAnswers.filter((a) => a.seg === seg) : factAnswers)
        .slice(-FACT_MAX_ANSWERS)
        .map(({ question, answer }) => ({ question, answer }));
      if (
        files.length === 0 &&
        skills.length === 0 &&
        commits.length === 0 &&
        answers.length === 0
      ) {
        return undefined;
      }
      return {
        ...(files.length > 0 ? { files } : {}),
        ...(skills.length > 0 ? { skills } : {}),
        ...(commits.length > 0 ? { commits } : {}),
        ...(answers.length > 0 ? { answers } : {}),
      };
    };

    const taggedError = (
      msg: string,
      code: string | undefined,
      toolName: string,
      typeErr = false,
      extra?: Record<string, unknown>,
    ): Error =>
      Object.assign(typeErr ? new TypeError(msg) : new Error(msg), {
        ...(code ? { code } : {}),
        toolName,
        ...(extra ?? {}),
      });

    const failLedger = (
      toolName: string,
      op: string,
      msg: string,
      code?: string,
      extra?: Record<string, unknown>,
      seg?: BarrierSegment,
    ): Error => {
      const eff = seg ? startLedgerInSeg({ toolName, op }, seg) : ledger.start({ toolName, op });
      ledger.finish(eff, { status: "failed", detail: msg });
      return taggedError(msg, code, toolName, false, extra);
    };

    const parseExpectedHashOpt = (rawOpts: unknown, objMsg: string, unknownPrefix: string): string | undefined => {
      if (rawOpts !== undefined && (!rawOpts || typeof rawOpts !== "object" || Array.isArray(rawOpts))) {
        throw taggedError(objMsg, "INVALID_OPTION", "write", true);
      }
      const opts = (rawOpts as { expectedHash?: string } | undefined) ?? {};
      for (const k of Object.keys(opts)) {
        if (k !== "expectedHash") {
          throw taggedError(`${unknownPrefix}: unknown option "${k}" (allowed: expectedHash)`, "INVALID_OPTION", "write", true);
        }
      }
      return opts.expectedHash;
    };

    const readPreimageOrFail = async (
      filePath: string,
      toolName: "write" | "edit",
      opName: string,
      seg?: BarrierSegment,
    ): Promise<{ abs: string; pre: Awaited<ReturnType<typeof readLocalFileWithHash>> }> => {
      const abs = await resolvePathSymlinkSafe(filePath, this.deps.cwd);
      try {
        return { abs, pre: await readLocalFileWithHash(abs) };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EISDIR") {
          throw failLedger(toolName, opName, `Cannot ${toolName} "${filePath}": path is a directory`, "EISDIR", undefined, seg);
        }
        const eff = seg ? startLedgerInSeg({ toolName, op: opName }, seg) : ledger.start({ toolName, op: opName });
        ledger.finish(eff, { status: "failed", detail: err instanceof Error ? err.message : String(err) });
        if (err && typeof err === "object" && !("toolName" in err)) Object.assign(err, { toolName });
        throw err;
      }
    };

    const checkAdmission = (toolName: string, op: string): void => {
      if (!admission.isOpen) {
        const reason = `skipped: cell admission closed (${admission.closeDetail ?? admission.closeReason})`;
        ledger.recordNotStarted({ toolName, op, detail: reason });
        throw new Error(reason);
      }
    };

    const cloneArgsForValidation = (value: unknown): unknown => {
      try {
        return structuredClone(value);
      } catch {
        return value;
      }
    };

    const classifyNestedImmediate = (toolName: string, args: unknown, effectiveSignal?: AbortSignal) => {
      const hooks = this.deps.nestedTools.getValidationHooks(toolName);
      const cls = classifyImmediateToolError(args, hooks, Boolean(effectiveSignal?.aborted));
      const immediateCode = cls.status === "blocked" ? "EACCES"
        : cls.status === "killed" ? "ABORTED" : !hooks.exists ? "TOOL_NOT_FOUND" : "INVALID_ARGUMENTS";
      return { hooks, cls, immediateCode };
    };
    const WRAPPED_BUILTIN_HELP_NAMES = new Set(["read", "write", "edit", "grep", "find", "ffind"]);
    const makeStructuredOutcomeError = (
      toolName: string,
      outcome: NestedToolOutcome,
      message: string,
      fallbackCode?: string,
      preferFallbackCode = false,
    ): Error => {
      const err = new Error(message);
      const props: Record<string, unknown> = { toolName };
      const sc = outcome.structuredContent;
      const det = outcome.details;
      const jobId = typeof sc?.jobId === "string" ? sc.jobId : typeof det?.jobId === "string" ? det.jobId : undefined;
      if (jobId) props.jobId = jobId;
      if (typeof sc?.exitCode === "number" || sc?.exitCode === null) props.exitCode = sc.exitCode;
      else if (typeof det?.exitCode === "number" || det?.exitCode === null) props.exitCode = det.exitCode;
      if (typeof sc?.status === "string") props.status = sc.status;
      else if (typeof det?.status === "string") props.status = det.status;
      if (typeof props.status === "string") props.state = props.status;
      if (typeof sc?.killedBy === "string") props.killedBy = sc.killedBy;
      else if (typeof det?.killedBy === "string") props.killedBy = det.killedBy;
      if (typeof sc?.signal === "string") props.signal = sc.signal;
      else if (typeof det?.signal === "string") props.signal = det.signal;
      if (typeof sc?.truncated === "boolean") props.truncated = sc.truncated;
      else if (typeof det?.truncated === "boolean") props.truncated = det.truncated;
      if (typeof sc?.outputBytes === "number") props.outputBytes = sc.outputBytes;
      else if (typeof det?.outputBytes === "number") props.outputBytes = det.outputBytes;
      if (typeof sc?.outputLogPath === "string") props.outputLogPath = sc.outputLogPath;
      else if (typeof det?.outputLogPath === "string") props.outputLogPath = det.outputLogPath;
      if (typeof sc?.logWrapped === "boolean") props.logWrapped = sc.logWrapped;
      else if (typeof det?.logWrapped === "boolean") props.logWrapped = det.logWrapped;
      if (typeof det?.code === "string") props.code = det.code;
      if (typeof sc?.code === "string") props.code = sc.code;
      const txt = outcome.text;
      const cmdMatch = /^Command failed \(job=([^,\n)]+)(?:, exit_code=([^,\n)]+))?(?:, status=([^,\n)]+))?(?:, killedBy=([^,\n)]+))?(?:, signal=([^,\n)]+))?\)(?: \(quiet\))?(?::\n([\s\S]*))?$/.exec(txt);
      if (cmdMatch) {
        props.jobId = cmdMatch[1];
        props.exitCode = cmdMatch[2] && /^-?\d+$/.test(cmdMatch[2]) ? Number(cmdMatch[2]) : null;
        if (cmdMatch[3]) {
          props.status = cmdMatch[3];
          props.state = cmdMatch[3];
        } else if (props.exitCode !== null) {
          props.status = "exited";
          props.state = "exited";
        }
        if (cmdMatch[4]) props.killedBy = cmdMatch[4];
        if (cmdMatch[5]) props.signal = cmdMatch[5];
        props.output = typeof sc?.output === "string" ? sc.output : typeof det?.output === "string" ? det.output : (cmdMatch[6] ?? "");
        props.code = props.killedBy === "timeout" ? "ETIMEDOUT" : (props.status === "killed" || props.signal ? "EKILLED" : "EXIT_NONZERO");
      } else if (!props.code && preferFallbackCode && fallbackCode) {
        props.code = fallbackCode;
      } else if (!props.code) {
        const classified = classifyFileToolErrorCode(txt);
        if (classified) props.code = classified;
        else if (fallbackCode) props.code = fallbackCode;
      }
      Object.assign(err, props);
      return err;
    };

    const runNestedTool = async (
      toolName: string,
      op: string,
      args: unknown,
      overrideSignal?: AbortSignal,
      extraOpts?: unknown,
      runOpts?: {
        suppressImageAttach?: boolean;
        ledgerDetailOverride?: string;
        quiet?: boolean;
        segmentOverride?: BarrierSegment;
        location?: { filename: string; line: number; column: number };
        onEffectId?: (id: string) => void;
        skipContinuationConsume?: boolean;
        diffPreflight?: boolean;
        undoMutation?: symbol;
      },
    ): Promise<NestedToolOutcome> => {
      checkAdmission(toolName, op);
      const initiatedSeg = runOpts?.segmentOverride ?? currentSegment();
      const effectId = startLedgerInSeg(
        { toolName, op, ...(runOpts?.location ? { location: runOpts.location } : {}) },
        initiatedSeg,
      );
      runOpts?.onEffectId?.(effectId);
      const effectiveSignal = overrideSignal ?? signal;
      const toolSchema = this.deps.nestedTools.getToolSchema(toolName);
      const normalizedArgs = toolSchema?.parameters
        ? normalizeArgsAgainstSchema(args, toolSchema.parameters, extraOpts)
        : args;
      if (normalizedArgs !== args) {
        const rawObj = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
        const normObj =
          normalizedArgs && typeof normalizedArgs === "object" && !Array.isArray(normalizedArgs)
            ? (normalizedArgs as Record<string, unknown>)
            : null;
        emitTel({
          event: "schema_normalize",
          toolName,
          rawKind: rawObj ? "object" : "primitive",
          ...(rawObj ? { rawKeys: Object.keys(rawObj) } : {}),
          ...(normObj ? { normalizedKeys: Object.keys(normObj) } : {}),
        });
      }
      const validationArgsSnapshot = cloneArgsForValidation(normalizedArgs);
      if (toolName !== "bash") {
        const nestedTimeoutMs = extractNestedToolTimeoutMs(normalizedArgs, toolSchema?.parameters);
        if (nestedTimeoutMs !== undefined) {
          this.deps.vm.extendDefaultWallTimeout?.(nestedTimeoutMs + 15_000);
        }
      }
      let outcome: NestedToolOutcome;
      const readOnlyFailAdvice = isReadOnlyLedgerToolCall(toolName, normalizedArgs, adapters) ? "safe_retry" : undefined;
      try {
        outcome = await this.deps.nestedTools.executeTool(toolName, normalizedArgs, effectiveSignal);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ledger.finish(effectId, {
          status: effectiveSignal?.aborted ? "killed" : "failed",
          retryAdvice: effectiveSignal?.aborted ? undefined : readOnlyFailAdvice,
          detail: msg,
        });
        throw err;
      }

      if (outcome.images?.length && !runOpts?.suppressImageAttach) {
        for (const img of outcome.images) images.push({ ...img, seg: initiatedSeg });
      }

      if (!outcome.isError) {
        const sc = outcome.structuredContent;
        const jobId = typeof sc?.jobId === "string" ? sc.jobId : undefined;
        let okStatus: "ok" | "detached" | "killed" = "ok";
        if (toolName === "bash" && sc) {
          if (sc.status === "killed" || sc.status === "timed_out") {
            okStatus = "killed";
          } else if (sc.detached === true || sc.status === "detached" || sc.status === "running") {
            okStatus = "detached";
          }
        }
        const exitCode = typeof sc?.exitCode === "number" ? sc.exitCode : undefined;
        let detail: string;
        if (runOpts?.quiet) {
          if (okStatus === "killed") {
            const reason = [sc?.killedBy, sc?.signal].filter((v) => typeof v === "string" && v).join(": ");
            detail = reason ? `(quiet, terminated: ${reason})` : "(quiet, killed)";
          } else if (okStatus === "detached") {
            detail = jobId ? `(quiet, launched ${jobId}; exit unknown)` : "(quiet, detached)";
          } else {
            detail = exitCode !== undefined && exitCode !== 0 ? `(quiet, exited ${exitCode})` : "(quiet)";
          }
        } else {
          const baseDetail = runOpts?.ledgerDetailOverride ?? redactLedgerDetail(outcome.text, 120);
          if (toolName === "bash" && exitCode !== undefined && exitCode !== 0 && !baseDetail.includes(`exited ${exitCode}`)) {
            detail = baseDetail.trim() ? `(exited ${exitCode}) ${baseDetail}` : `(exited ${exitCode})`;
          } else if (toolName === "bash" && okStatus === "ok" && exitCode === 0 && !baseDetail.trim()) {
            detail = "(exited 0)";
          } else {
            detail = baseDetail;
          }
        }
        const isQuietCall = Boolean(
          runOpts?.quiet ||
            (normalizedArgs && typeof normalizedArgs === "object" && !Array.isArray(normalizedArgs) && (normalizedArgs as Record<string, unknown>).quiet === true),
        );
        const detectedTrunc = detectRunOutcomeTruncation(toolName, outcome, isQuietCall, normalizedArgs);
        ledger.finish(effectId, {
          status: okStatus,
          detail,
          jobId,
          ...(detectedTrunc ? { truncation: detectedTrunc.info } : {}),
        });
        if (!runOpts?.skipContinuationConsume) {
          recordTruncationContinuation(effectId, toolName, initiatedSeg, normalizedArgs, detectedTrunc);
          consumeMatchingContinuations(effectId, toolName, initiatedSeg, normalizedArgs);
        }
        const rawExitCode =
          exitCode !== undefined ? exitCode : sc?.exitCode === null ? null : undefined;
        await recordSucceededFact(toolName, normalizedArgs, outcome, okStatus, rawExitCode, runOpts, initiatedSeg);
        return outcome;
      }

      // Classify error precisely (SPEC §6.5): use Pi's real prepareArguments + validateArguments
      // whenever the tool body never executed (immediate error).
      if (outcome.immediate) {
        const { hooks, cls, immediateCode } = classifyNestedImmediate(toolName, validationArgsSnapshot, effectiveSignal);
        const preferImmediateCode = cls.status === "failed";

        // Optional Path 3 LLM-backed argument repair (opt-in via config.argRepair.enabled).
        // Only runs on guaranteed-no-side-effect immediate validation errors for non-builtin tools.
        let suggestBlock = "";
        if (
          cls.status === "failed" &&
          hooks.exists &&
          !WRAPPED_BUILTIN_HELP_NAMES.has(toolName) &&
          toolName !== "bash" &&
          this.deps.argRepair?.isEnabled() &&
          argRepairAttempts < MAX_ARG_REPAIR_ATTEMPTS_PER_CELL
        ) {
          const schemaForRepair = this.deps.nestedTools.getToolSchema(toolName);
          const rawValidationErr = cls.reason ?? outcome.text;
          const repairErrKey = `${toolName}\0${stripValidationErrorEcho(rawValidationErr)}`;
          const repairMeta = schemaForRepair?.parameters
            ? {
                name: toolName,
                description: schemaForRepair.description,
                parameters: schemaForRepair.parameters,
                isBuiltin: schemaForRepair.isBuiltin,
                annotations: schemaForRepair.annotations,
              }
            : undefined;
          if (
            repairMeta &&
            !schemaForRepair?.isBuiltin &&
            !argRepairBlockedKeys.has(repairErrKey) &&
            !argRepairInFlightKeys.has(repairErrKey) &&
            this.deps.argRepair.canAttemptRepair(repairMeta, validationArgsSnapshot, rawValidationErr)
          ) {
            argRepairAttempts++;
            argRepairInFlightKeys.add(repairErrKey);
            try {
              const repair = await this.deps.argRepair.attemptRepair({
                meta: repairMeta,
                rawArgs: validationArgsSnapshot,
                validationError: rawValidationErr,
                hooks,
                adapters,
                signal: effectiveSignal ? AbortSignal.any([effectiveSignal, cellAbort.signal]) : cellAbort.signal,
              });
              if (repair.action === "none" && repair.decision !== "skipped") {
                argRepairBlockedKeys.add(repairErrKey);
              }
            const telMax = this.deps.telemetry?.config.maxPayloadChars ?? 1_200;
            const afterArgs = repair.repairedArgs !== undefined ? repair.repairedArgs : repair.candidateArgs;
            const telPair = redactArgRepairPair(validationArgsSnapshot, afterArgs, telMax);
            const telRawArgs = telPair.rawSummary;
            const telAfterArgs = telPair.repairedSummary;
            const safeValidationErr = redactTextWithSecrets(cls.reason ?? outcome.text, telPair.secretValues, telMax);
            const safeTelChanges =
              repair.changes && repair.changes.length > 0
                ? repair.changes.map((c) => redactTextWithSecrets(c, telPair.secretValues, Math.min(200, telMax)))
                : undefined;
            const recordRepairTel = (
              replayOutcome: "ok" | "error" | "aborted" | "not_replayed",
              replayErrorHead?: string,
            ) => {
              emitTel({
                event: "arg_repair",
                toolName,
                validationError: safeValidationErr,
                rawArgs: telRawArgs,
                decision: repair.decision,
                ...(repair.reason ? { rejectReason: redactTextWithSecrets(repair.reason, telPair.secretValues, Math.min(300, telMax)) } : {}),
                ...(telAfterArgs !== undefined ? { repairedArgs: telAfterArgs } : {}),
                ...(safeTelChanges ? { changes: safeTelChanges } : {}),
                ...(repair.risk ? { risk: repair.risk } : {}),
                ...(repair.classificationSource ? { classificationSource: repair.classificationSource } : {}),
                model: repair.model,
                effort: repair.effort,
                elapsedMs: repair.elapsedMs,
                replayOutcome,
                ...(replayErrorHead ? { replayErrorHead: redactTextWithSecrets(replayErrorHead, telPair.secretValues, Math.min(300, telMax)) } : {}),
              });
            };
            if (repair.action === "replay" && repair.repairedArgs !== undefined) {
              // Re-check admission & abort AFTER awaiting the repair LLM so we never launch a tool
              // after the cell has been sealed (e.g. concurrent terminal control, timeout, or abort).
              if (!admission.isOpen || effectiveSignal?.aborted || cellAbort.signal.aborted) {
                argRepairBlockedKeys.add(repairErrKey);
                ledger.finish(effectId, {
                  status: cls.status,
                  retryAdvice: readOnlyFailAdvice,
                  detail: cls.reason ?? outcome.text,
                });
                const reason = effectiveSignal?.aborted
                  ? "Operation aborted during arg-repair"
                  : `skipped: cell admission closed during arg-repair (${admission.closeDetail ?? admission.closeReason})`;
                recordNotStartedInSeg({ toolName, op: `${op}:repaired`, detail: reason }, initiatedSeg);
                recordRepairTel("aborted", reason);
                throw new Error(reason);
              }
              const noticePair = redactArgRepairPair(validationArgsSnapshot, repair.repairedArgs, 400);
              const sentSummary = noticePair.rawSummary;
              const usedSummary = noticePair.repairedSummary ?? summarizeArgsRedacted(repair.repairedArgs);
              const safeChanges = (repair.changes ?? []).map((c) => redactTextWithSecrets(c, noticePair.secretValues, 200));
              ledger.finish(effectId, {
                status: "failed",
                retryAdvice: "safe_retry",
                detail: `arg-repair (${repair.elapsedMs}ms) -> auto-replaying read-only tool`,
              });
              const replayEffectId = startLedgerInSeg({ toolName, op: `${op}:repaired` }, initiatedSeg);
              argRepairNotices.push({
                seg: initiatedSeg,
                notice: {
                  toolName,
                  changes: safeChanges,
                  sentSummary,
                  usedSummary,
                  elapsedMs: repair.elapsedMs,
                  classificationSource: repair.classificationSource ?? "llm",
                },
              });
              if (toolName !== "bash") {
                const repairedTimeoutMs = extractNestedToolTimeoutMs(repair.repairedArgs, schemaForRepair?.parameters);
                if (repairedTimeoutMs !== undefined) {
                  this.deps.vm.extendDefaultWallTimeout?.(repairedTimeoutMs + 15_000);
                }
              }
              let replayOutcome: NestedToolOutcome;
              try {
                replayOutcome = await this.deps.nestedTools.executeTool(toolName, repair.repairedArgs, effectiveSignal);
              } catch (replayErr) {
                argRepairBlockedKeys.add(repairErrKey);
                const msg = replayErr instanceof Error ? replayErr.message : String(replayErr);
                const replayStatus = effectiveSignal?.aborted ? "killed" : "failed";
                const replayEntry = ledger.finish(replayEffectId, {
                  status: replayStatus,
                  retryAdvice: replayStatus === "failed" ? "safe_retry" : undefined,
                  detail: msg,
                });
                const replayErrCode =
                  replayErr && typeof replayErr === "object" && typeof (replayErr as { code?: unknown }).code === "string"
                    ? (replayErr as { code: string }).code
                    : classifyFileToolErrorCode(msg);
                const replayErrHead = msg.split(/\r?\n/, 1)[0] ?? "";
                recordRepairTel(effectiveSignal?.aborted ? "aborted" : "error", replayErrHead);
                const replayFailCallId = String(replayEffectId);
                emitTel({
                  event: "tool_failure",
                  failureCallId: replayFailCallId,
                  toolName,
                  op: `${op}:repaired`,
                  immediate: false,
                  status: replayStatus,
                  ...(replayErrCode ? { errorCode: replayErrCode } : {}),
                  errorHead: replayErrHead,
                  elapsedMs: replayEntry?.elapsedMs ?? 0,
                });
                const annotatedMsg = `${msg}\n\n[arg-repair attempted with: ${usedSummary}]`;
                const outErr =
                  replayErr instanceof Error
                    ? Object.assign(new Error(annotatedMsg), replayErr, { toolName: (replayErr as { toolName?: string }).toolName ?? toolName })
                    : Object.assign(new Error(annotatedMsg), { toolName });
                throw stampFailure(outErr, replayFailCallId);
              }
              if (replayOutcome.images?.length && !runOpts?.suppressImageAttach) {
                for (const img of replayOutcome.images) images.push({ ...img, seg: initiatedSeg });
              }
              if (!replayOutcome.isError) {
                runOpts?.onEffectId?.(replayEffectId);
                const baseDetail = runOpts?.ledgerDetailOverride ?? redactLedgerDetail(replayOutcome.text, 120);
                const isQuietReplay = Boolean(
                  runOpts?.quiet ||
                    (repair.repairedArgs &&
                      typeof repair.repairedArgs === "object" &&
                      !Array.isArray(repair.repairedArgs) &&
                      (repair.repairedArgs as Record<string, unknown>).quiet === true),
                );
                const replayDetectedTrunc = detectRunOutcomeTruncation(
                  toolName,
                  replayOutcome,
                  isQuietReplay,
                  repair.repairedArgs,
                );
                ledger.finish(replayEffectId, {
                  status: "ok",
                  detail: redactLedgerDetail(`repaired(${safeChanges.join("; ") || "schema"}): ${baseDetail}`),
                  ...(replayDetectedTrunc ? { truncation: replayDetectedTrunc.info } : {}),
                });
                recordTruncationContinuation(
                  replayEffectId,
                  toolName,
                  initiatedSeg,
                  repair.repairedArgs,
                  replayDetectedTrunc,
                );
                consumeMatchingContinuations(replayEffectId, toolName, initiatedSeg, repair.repairedArgs);
                recordRepairTel("ok");
                const replayExit =
                  typeof replayOutcome.structuredContent?.exitCode === "number" ||
                  replayOutcome.structuredContent?.exitCode === null
                    ? (replayOutcome.structuredContent.exitCode as number | null)
                    : undefined;
                await recordSucceededFact(toolName, repair.repairedArgs, replayOutcome, "ok", replayExit, runOpts, initiatedSeg);
                return replayOutcome;
              }
              argRepairBlockedKeys.add(repairErrKey);
              const replayStatus = effectiveSignal?.aborted ? "killed" : "failed";
              const replayFailEntry = ledger.finish(replayEffectId, {
                status: replayStatus,
                retryAdvice: replayStatus === "failed" ? "safe_retry" : undefined,
                detail: replayOutcome.text,
              });
              const replayErrObj = makeStructuredOutcomeError(
                toolName,
                replayOutcome,
                `${replayOutcome.text}\n\n[arg-repair attempted with: ${usedSummary}]`,
              );
              const replayErrCode =
                typeof (replayErrObj as unknown as { code?: unknown }).code === "string"
                  ? (replayErrObj as unknown as { code: string }).code
                  : undefined;
              const replayErrHead = replayOutcome.text.split(/\r?\n/, 1)[0] ?? "";
              recordRepairTel(replayStatus === "killed" ? "aborted" : "error", replayErrHead);
              const replayFailCallId = String(replayEffectId);
              emitTel({
                event: "tool_failure",
                failureCallId: replayFailCallId,
                toolName,
                op: `${op}:repaired`,
                immediate: false,
                status: replayStatus,
                ...(replayErrCode ? { errorCode: replayErrCode } : {}),
                errorHead: replayErrHead,
                elapsedMs: replayFailEntry?.elapsedMs ?? 0,
              });
              throw stampFailure(replayErrObj, replayFailCallId);
            }
            recordRepairTel("not_replayed");
            if (repair.action === "suggest" && repair.repairedArgs !== undefined) {
              const suggestPair = redactArgRepairPair(validationArgsSnapshot, repair.repairedArgs, 1200);
              const suggestedJson = suggestPair.repairedSummary ?? summarizeArgsRedacted(repair.repairedArgs, 1200);
              const safeChanges = (repair.changes ?? []).map((c) => redactTextWithSecrets(c, suggestPair.secretValues, 200));
              const changesLine = safeChanges.length > 0 ? `\nChanges: ${safeChanges.join("; ")}` : "";
              suggestBlock = `\n\nSuggested repaired arguments (NOT auto-executed because "${toolName}" is not read-only):\n${suggestedJson}${changesLine}`;
            }
            } finally {
              argRepairInFlightKeys.delete(repairErrKey);
            }
          }
        }

        const immEntry = ledger.finish(effectId, {
          status: cls.status,
          retryAdvice: cls.status === "failed" ? readOnlyFailAdvice : undefined,
          detail: cls.reason ?? outcome.text,
        });
        lastFailedToolName = toolName;
        lastFailedErrorCode = immediateCode;
        const immFailCallId = String(effectId);
        const stampImmFail = (err: Error): Error => stampFailure(err, immFailCallId);
        emitTel({
          event: "tool_failure",
          failureCallId: immFailCallId,
          toolName,
          op,
          immediate: true,
          status: cls.status,
          errorCode: immediateCode,
          errorHead: (cls.reason ?? outcome.text).split(/\r?\n/, 1)[0] ?? "",
          elapsedMs: immEntry?.elapsedMs ?? 0,
        });
        if (cls.status === "failed") {
          if (!hooks.exists) {
            const snap = liveCatalog();
            const candidates: string[] = [];
            for (const t of snap.callable) {
              candidates.push(t.name);
              const sn = scriptToolName(t.name);
              if (sn !== t.name) candidates.push(sn);
            }
            const suggestions = rankSuggestions(toolName, candidates, { limit: 5 });
            const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
            const err = makeStructuredOutcomeError(
              toolName,
              outcome,
              `${outcome.text}${didYouMean}`,
              immediateCode,
              preferImmediateCode,
            );
            if (suggestions.length > 0) Object.assign(err, { suggestions });
            throw stampImmFail(err);
          }
          if (WRAPPED_BUILTIN_HELP_NAMES.has(toolName)) {
            const wrappedSig = help(toolName, liveCatalog());
            const schema = this.deps.nestedTools.getToolSchema(toolName);
            const argSug = schema?.parameters ? suggestUnknownArgKeys(validationArgsSnapshot, schema.parameters) : { suggestions: [] };
            const argLine = argSug.detail ? `\n${argSug.detail}` : "";
            const err = makeStructuredOutcomeError(
              toolName,
              outcome,
              `${outcome.text}${argLine}\n\nExpected signature:\n${wrappedSig}`,
              immediateCode,
              preferImmediateCode,
            );
            if (argSug.suggestions.length > 0) Object.assign(err, { suggestions: argSug.suggestions });
            throw stampImmFail(err);
          }
          const schema = this.deps.nestedTools.getToolSchema(toolName);
          if (schema) {
            const argSug = suggestUnknownArgKeys(validationArgsSnapshot, schema.parameters);
            const argLine = argSug.detail ? `\n${argSug.detail}` : "";
            const decl = formatJsonSchemaAsTs(toolName, schema.description, schema.parameters, schema.outputSchema);
            const err = makeStructuredOutcomeError(
              toolName,
              outcome,
              `${outcome.text}${argLine}${suggestBlock}\n\nExpected signature:\n${decl}`,
              immediateCode,
              preferImmediateCode,
            );
            if (argSug.suggestions.length > 0) Object.assign(err, { suggestions: argSug.suggestions });
            throw stampImmFail(err);
          }
        }
        throw stampImmFail(makeStructuredOutcomeError(toolName, outcome, `${outcome.text}${suggestBlock}`, immediateCode, preferImmediateCode));
      }

      const errSc = outcome.structuredContent;
      const errDetails = outcome.details;
      const errJobId = typeof errSc?.jobId === "string" ? errSc.jobId : typeof errDetails?.jobId === "string" ? errDetails.jobId : undefined;
      const wasKilled =
        errSc?.status === "killed" ||
        errSc?.status === "timed_out" ||
        Boolean(errDetails?.killedBy) ||
        Boolean(errSc?.signal) ||
        Boolean(errDetails?.signal) ||
        /^Command failed \(job=[^,\n)]+(?:, exit_code=[^,\n)]+)?(?:, status=(?:killed|timed_out)\b|(?:, status=[^,\n)]+)?(?:, killedBy=[^,\n)]+)?, signal=)/.test(outcome.text) ||
        (Boolean(effectiveSignal?.aborted) && /\b(?:abort(?:ed)?|cancel(?:led)?|killed|timed?\s*out)\b/i.test(outcome.text));
      let errText = outcome.text;
      if (runOpts?.quiet) {
        const firstLine = outcome.text.split(/\r?\n/, 1)[0] ?? "Command failed";
        errText = firstLine.includes("(quiet)") ? firstLine : `${firstLine.replace(/:$/, "")} (quiet)`;
      }
      const bodyFailEntry = ledger.finish(effectId, {
        status: wasKilled ? "killed" : "failed",
        retryAdvice: wasKilled ? undefined : readOnlyFailAdvice,
        detail: errText,
        jobId: errJobId,
      });
      const structuredErr = makeStructuredOutcomeError(toolName, outcome, errText);
      const errCode = typeof (structuredErr as unknown as { code?: unknown }).code === "string"
        ? (structuredErr as unknown as { code: string }).code
        : undefined;
      if (
        errCode === "ENOENT" &&
        (toolName === "read" || toolName === "edit") &&
        this.deps.nestedTools.isOwnFileOverrideActive(toolName) &&
        !(structuredErr as { suggestions?: unknown }).suggestions
      ) {
        const argPath =
          normalizedArgs && typeof normalizedArgs === "object" && !Array.isArray(normalizedArgs)
            ? (normalizedArgs as Record<string, unknown>).path
            : undefined;
        if (typeof argPath === "string" && argPath.trim()) {
          const suggestions = await suggestSiblingPaths(argPath, this.deps.cwd, 5);
          if (suggestions.length > 0) {
            structuredErr.message = `${structuredErr.message} (did you mean: ${suggestions.join(", ")}?)`;
            Object.assign(structuredErr, { suggestions });
          }
        }
      }
      lastFailedToolName = toolName;
      lastFailedErrorCode = errCode;
      const bodyFailCallId = String(effectId);
      reportStampedFailure(structuredErr, {
        failureCallId: bodyFailCallId,
        toolName,
        op,
        immediate: false,
        status: wasKilled ? "killed" : "failed",
        ...(errCode ? { errorCode: errCode } : {}),
        errorHead: errText.split(/\r?\n/, 1)[0] ?? "",
        elapsedMs: bodyFailEntry?.elapsedMs ?? 0,
      });
      if (toolName === "bash") {
        const rec = structuredErr as unknown as Record<string, unknown>;
        const argRecErr = normalizedArgs && typeof normalizedArgs === "object" && !Array.isArray(normalizedArgs) ? (normalizedArgs as Record<string, unknown>) : undefined;
        const isQuietErr = Boolean(runOpts?.quiet || argRecErr?.quiet === true);
        const errExit =
          typeof errSc?.exitCode === "number" ? errSc.exitCode
            : typeof errDetails?.exitCode === "number" ? errDetails.exitCode
              : typeof rec.exitCode === "number" ? rec.exitCode
                : null;
        const rawCmdErr = typeof argRecErr?.command === "string" ? argRecErr.command : "";
        const errOutRaw = !isQuietErr
          ? String(errText).trim().split(/\r?\n/).filter((l) => l.trim()).slice(0, 3).join(" | ")
          : "";
        verifiedCommands.push({
          seg: initiatedSeg,
          receipt: {
            cmd: isQuietErr ? "[quiet command]" : redactLedgerDetail(rawCmdErr, 140),
            state: wasKilled ? "killed" : errExit !== null ? "exited" : "unknown",
            exitCode: wasKilled ? null : errExit,
            ...(errJobId ? { jobId: errJobId } : {}),
            ...(isQuietErr ? { quiet: true } : {}),
            ...(errOutRaw ? { errTail: redactLedgerDetail(errOutRaw, 180) } : {}),
          },
        });
        emitVerifiedEffects();
        const isQuietBash = Boolean(runOpts?.quiet || (normalizedArgs && typeof normalizedArgs === "object" && (normalizedArgs as Record<string, unknown>).quiet === true));
        if (isQuietBash) {
          delete rec.outputLogPath;
        }
        const failedJobId = typeof rec.jobId === "string" ? rec.jobId : errJobId;
        if (failedJobId) {
          if (!launchedJobIds.includes(failedJobId)) launchedJobIds.push(failedJobId);
          if (initiatedSeg === "post") recordPostBarrierJob(failedJobId);
        }
        if (isQuietBash && failedJobId) {
          markQuietJob(failedJobId);
        }
        if (
          failedJobId &&
          (rec.truncated === undefined || rec.outputBytes === undefined || (!isQuietBash && rec.outputLogPath === undefined))
        ) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const snap = await Promise.race([
            this.deps.jobManager
              .status(failedJobId, this.deps.branchId, this.deps.branchAncestorIds)
              .catch(() => null),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), 50);
            }),
          ]).finally(() => {
            if (timer !== undefined) clearTimeout(timer);
          });
          if (snap?.receipt) {
            const receiptBytes = typeof snap.receipt.outputBytes === "number" ? snap.receipt.outputBytes : undefined;
            if (rec.outputBytes === undefined && receiptBytes !== undefined) {
              rec.outputBytes = receiptBytes;
            }
            if (rec.logWrapped === undefined && snap.receipt.logWrapped) {
              rec.logWrapped = true;
            }
            if (!isQuietBash && rec.outputLogPath === undefined) {
              const logPath = await this.deps.jobManager.getOutputLogPath?.(
                failedJobId,
                this.deps.branchId,
                this.deps.branchAncestorIds,
              );
              if (logPath) rec.outputLogPath = logPath;
            }
            // When Pi host converts thrown EXIT_NONZERO into error.message (8 KiB summary), restore full redacted output (<= 16 MiB) for JS catch (e) { e.output }.
            if (
              !isQuietBash &&
              !snap.receipt.truncated &&
              !snap.receipt.logWrapped &&
              typeof rec.outputLogPath === "string" &&
              typeof rec.output === "string" &&
              rec.output.startsWith("… (truncated)\n")
            ) {
              try {
                const st = await stat(rec.outputLogPath);
                if (st.isFile() && st.size <= MAX_JS_OUTPUT_BYTES) {
                  const fullRaw = await readFile(rec.outputLogPath, "utf8");
                  const fullRedacted = redactLedgerDetail(fullRaw, Number.MAX_SAFE_INTEGER);
                  const fullBuf = Buffer.from(fullRedacted, "utf8");
                  if (fullBuf.byteLength <= MAX_JS_OUTPUT_BYTES) {
                    rec.output = fullRedacted;
                    rec.truncated = false;
                  } else {
                    const truncPrefix = "… (truncated)\n";
                    const tailBudget = Math.max(0, MAX_JS_OUTPUT_BYTES - Buffer.byteLength(truncPrefix, "utf8"));
                    let start = Math.max(0, fullBuf.byteLength - tailBudget);
                    while (start < fullBuf.byteLength && (fullBuf[start]! & 0xc0) === 0x80) start++;
                    let tail = fullBuf.subarray(start).toString("utf8");
                    const nl = tail.indexOf("\n");
                    if (nl >= 0 && nl < 256 && nl < tail.length - 1) tail = tail.slice(nl + 1);
                    rec.output = `${truncPrefix}${tail}`;
                    rec.truncated = true;
                  }
                }
              } catch {
                // Fall through to receipt-based truncation flag.
              }
            }
            if (rec.truncated === undefined) {
              rec.truncated =
                Boolean(snap.receipt.truncated) ||
                (typeof rec.output === "string" && rec.output.startsWith("… (truncated)\n"));
            }
          } else if (rec.truncated === undefined && typeof rec.output === "string" && rec.output.startsWith("… (truncated)\n")) {
            rec.truncated = true;
          }
        }
        const messageTruncated = typeof rec.outputBytes === "number" && rec.outputBytes > MAX_ERROR_MESSAGE_OUTPUT_BYTES;
        if (!isQuietBash && failedJobId && typeof rec.outputLogPath === "string" && (rec.truncated === true || messageTruncated)) {
          failedBashLogs.set(failedJobId, { path: rec.outputLogPath, wrapped: Boolean(rec.logWrapped), seg: initiatedSeg });
        }
        if (rec.truncated === true) {
          ledger.setTruncation(
            effectId,
            buildBashTruncationInfo(
              isQuietBash,
              typeof rec.outputBytes === "number" ? rec.outputBytes : undefined,
              typeof rec.outputLogPath === "string" ? rec.outputLogPath : undefined,
              Boolean(rec.logWrapped),
            ),
          );
        }
      }
      throw structuredErr;
    };

    const readSearchText = async (path: string): Promise<string> => {
      const outcome = await runNestedTool("read", "grep_read", { path }, undefined, undefined, {
        suppressImageAttach: true,
        ledgerDetailOverride: `read ${path} for grep`,
      });
      const content = outcome.structuredContent?.content;
      if (typeof content !== "string" || outcome.structuredContent?.truncated || outcome.details?.truncated || outcome.details?.truncation) {
        throw new Error(`Grep needs the complete structured text from read(${JSON.stringify(path)})`);
      }
      return content;
    };



    const resolveCwdFffFindLine = (line: string): string => {
      const unannotated = stripFffAnnotation(line);
      if (unannotated === line) return line;
      const hasRaw = Boolean(concreteSearchFile(line, this.deps.cwd));
      const hasStripped = Boolean(concreteSearchFile(unannotated, this.deps.cwd));
      if (hasRaw && hasStripped) {
        throw new Error(
          `Cannot unambiguously resolve FFF find result ${JSON.stringify(line)}; both annotated and unannotated files exist`,
        );
      }
      if (hasRaw) return line;
      return unannotated;
    };

    const finalizeFind = async (
      toolName: string,
      raw: Record<string, unknown>,
      outcome: NestedToolOutcome,
      opts: { wantPaths?: boolean; wantStructured?: boolean; includeRaw?: boolean; explicitPlainText?: boolean } = {},
    ): Promise<unknown> => {
      const wantPaths = Boolean(opts.wantPaths);
      const wantStructured = Boolean(opts.wantStructured);
      const includeRaw = Boolean(opts.includeRaw);
      if (!opts.explicitPlainText && outcome.structuredContent !== undefined) {
        if (wantPaths) {
          const sc = outcome.structuredContent as unknown;
          if (Array.isArray(sc)) return sc.map(String);
          if (sc && typeof sc === "object") {
            const rec = sc as Record<string, unknown>;
            if (Array.isArray(rec.paths)) return rec.paths.map(String);
            if (Array.isArray(rec.files)) return rec.files.map(String);
          }
        } else {
          return outcome.structuredContent;
        }
      }
      const schema = this.deps.nestedTools.getToolSchema(toolName);
      if ((wantPaths || wantStructured) && outcome.text === FIND_NO_MATCH && outcome.details === undefined && schema?.isBuiltinFind) {
        const normalized = normalizeArgsAgainstSchema(raw, schema.parameters) as Record<string, unknown>;
        const matched = await confirmBuiltinFindSentinel(normalized, this.deps.cwd, signal);
        const resolved = matched ? [FIND_NO_MATCH] : [];
        return wantStructured ? parseStructuredFindOutput(outcome.text, includeRaw, outcome.details, resolved) : resolved;
      }
      // Only a recognized backend can confirm an ambiguous text-only result.
      const props = (schema?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
      const isFffFind = Boolean(props && "cursor" in props && "exclude" in props);
      if (!isFffFind) {
        // Non-FFF backends (e.g. builtin find) never append FFF annotations; keep real file identities verbatim.
        if (wantStructured) return parseStructuredFindOutput(outcome.text, includeRaw, outcome.details);
        if (wantPaths) return parseStructuredFindOutput(outcome.text, false, outcome.details).paths;
        return outcome.text;
      }
      // Keep backend cursors opaque. External continuations must repeat path:
      // FFF resumes the index internally but does not return its auxiliary root.
      const scoped = externalFffScope(raw.path, this.deps.cwd);
      if (outcome.text === FIND_NO_MATCH) {
        const count = outcome.details?.totalMatched;
        if (typeof count === "number" && count > 0) {
          const file = scoped ? scoped(FIND_NO_MATCH) : FIND_NO_MATCH;
          if (file === null) {
            if (wantStructured) return parseStructuredFindOutput(outcome.text, includeRaw, outcome.details, []);
            return wantPaths ? [] : FIND_NO_MATCH;
          }
          if (wantStructured) return parseStructuredFindOutput(file, includeRaw, outcome.details, [file]);
          return wantPaths ? [file] : file;
        }
        if (wantStructured) return parseStructuredFindOutput(outcome.text, includeRaw, outcome.details, []);
        return wantPaths ? [] : outcome.text;
      }
      let rebased: string;
      if (!scoped) {
        rebased = outcome.text;
      } else {
        const outLines: string[] = [];
        let keptPath = false;
        let hasNotice = false;
        for (const line of outcome.text.split(/\r?\n/)) {
          if (!line) {
            if (outLines.length > 0 && outLines[outLines.length - 1] !== "") outLines.push(line);
            continue;
          }
          if (/^\[(?:\d+ more match|Query ")/.test(line)) {
            hasNotice = true;
            outLines.push(line);
            continue;
          }
          const resolved = scoped(line);
          if (resolved !== null) {
            keptPath = true;
            outLines.push(resolved);
          }
        }
        while (outLines.length > 0 && outLines[outLines.length - 1] === "") outLines.pop();
        rebased = !keptPath && !hasNotice ? FIND_NO_MATCH : outLines.join("\n");
      }
      // External paths are already uniquely resolved by externalFffScope; cwd paths check disk before stripping annotations.
      const lineResolver = scoped ? undefined : resolveCwdFffFindLine;
      if (wantStructured) return parseStructuredFindOutput(rebased, includeRaw, outcome.details, undefined, lineResolver);
      if (wantPaths) return parseStructuredFindOutput(rebased, false, outcome.details, undefined, lineResolver).paths;
      return rebased;
    };

    const buildKeptHelperInfos = (): KeptHelperInfo[] => {
      const out: KeptHelperInfo[] = [];
      for (const h of getCurrentActiveKeepHelpers().values()) {
        out.push({ name: h.name, signature: formatKeepHelperSignature(h.name, h.source) });
      }
      return out;
    };

    const liveCatalog = (): CatalogSnapshot => ({
      ...this.deps.getCatalogSnapshot(),
      keptHelpers: buildKeptHelperInfos(),
      toolAdapters: adapters,
    });

    const triggerTerminalControl = async (
      kind: TerminalControlKind,
      args: unknown[],
      explicitAdapter?: ToolAdapterSpec,
    ): Promise<never> => {
      checkAdmission(kind, kind);
      const adapter = explicitAdapter ?? (kind === "keep_save" ? undefined : findAdapterByCallKey(kind, adapters));
      // Verify an active terminal adapter AND its backing Pi tool exist BEFORE closing admission,
      // latching siblings, or sealing the cell (so minimal hosts and disabled adapters fail cleanly).
      if (kind !== "keep_save") {
        if (!adapter || adapter.kind !== "terminal") {
          throw Object.assign(
            new Error(`Terminal control "${kind}" is not configured or has been disabled`),
            { code: "TOOL_NOT_FOUND", toolName: kind },
          );
        }
        const hooks = this.deps.nestedTools.getValidationHooks(adapter.tool);
        if (!hooks.exists) {
          const snap = liveCatalog();
          const cands: string[] = [];
          for (const t of snap.callable) {
            cands.push(t.name);
            const sn = scriptToolName(t.name);
            if (sn !== t.name) cands.push(sn);
          }
          const suggestions = rankSuggestions(adapter.tool, cands, { limit: 5 });
          const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
          throw Object.assign(
            new Error(`Tool "${adapter.tool}" is not available in this environment.${didYouMean}`),
            { code: "TOOL_NOT_FOUND", toolName: kind, ...(suggestions.length > 0 ? { suggestions } : {}) },
          );
        }
      }
      // 1. Close admission BEFORE awaiting UI/external call (SPEC §1.2.1)
      admission.close("terminal_control", kind);
      // 2. Latch issuing assistant message (SPEC §1.2.2)
      if (assistantEntryId) {
        this.deps.batchLatch.latch(assistantEntryId, kind, toolCallId);
      }
      // 3. Mark any in-flight sibling calls as abandoned
      ledger.abandonAllInFlight(`terminal control ${kind}()`);
      pendingTerminal = { kind, adapter, args };
      // 4. Seal guest cell so initialized bindings are published via __cellPublish()
      await this.deps.vm.sealCurrentCell(`terminal:${kind}`);
      // Promise never resumes inside guest because cell is sealed.
      return new Promise<never>(() => {});
    };

    const runBarrierControl = async (
      callKey: string,
      callArgs: unknown[],
      adapter: ToolAdapterSpec,
      rawToolArgs?: unknown,
      callMeta?: { callId: string; hostReqId?: number },
    ): Promise<unknown> => {
      checkAdmission(adapter.tool, callKey);
      const rejectDuplicate = (): never => {
        throw stampFailure(taggedError(`Barrier control "${callKey}" cannot be called more than once in the same cell`,
          "BARRIER_ALREADY_CROSSED", callKey), undefined, "post");
      };
      if (barrierState !== null) rejectDuplicate();
      if (barrierSlot !== null) {
        const firstOutcome = await barrierSlot.settled;
        if (firstOutcome === "crossed") rejectDuplicate();
        throw Object.assign(
          new Error(`Barrier control "${callKey}" aborted because an earlier barrier call failed`),
          { code: "BARRIER_ABORTED", toolName: callKey },
        );
      }
      let resolveSlot!: (status: "crossed" | "failed") => void;
      const settled = new Promise<"crossed" | "failed">((r) => {
        resolveSlot = r;
      });
      barrierSlot = { settled };
      try {
        if (adapter.kind !== "barrier") {
          throw Object.assign(
            new Error(`Barrier control "${callKey}" is not configured or has been disabled`),
            { code: "TOOL_NOT_FOUND", toolName: callKey },
          );
        }
        const hooks = this.deps.nestedTools.getValidationHooks(adapter.tool);
        if (!hooks.exists) {
          const snap = liveCatalog();
          const cands: string[] = [];
          for (const t of snap.callable) {
            cands.push(t.name);
            const sn = scriptToolName(t.name);
            if (sn !== t.name) cands.push(sn);
          }
          const suggestions = rankSuggestions(adapter.tool, cands, { limit: 5 });
          const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
          throw Object.assign(
            new Error(`Tool "${adapter.tool}" is not available in this environment.${didYouMean}`),
            { code: "TOOL_NOT_FOUND", toolName: callKey, ...(suggestions.length > 0 ? { suggestions } : {}) },
          );
        }
        let toolArgs: unknown;
        if (rawToolArgs !== undefined) {
          toolArgs = rawToolArgs;
        } else {
          const schemaObj = this.deps.nestedTools.getToolSchema(adapter.tool)?.parameters as
            | { properties?: Record<string, unknown>; required?: unknown }
            | undefined;
          const schemaProps =
            schemaObj?.properties && typeof schemaObj.properties === "object"
              ? new Set(Object.keys(schemaObj.properties))
              : undefined;
          const requiredKeys = Array.isArray(schemaObj?.required)
            ? new Set(schemaObj.required.filter((k): k is string => typeof k === "string"))
            : undefined;
          toolArgs = mapAdapterArgs(adapter, callArgs, schemaProps, requiredKeys, schemaObj);
        }
        // Run barrier tool mid-cell; on failure, abort the cell host-side before resuming guest so catch cannot swallow it.
        const outcome = await runNestedTool(adapter.tool, callKey, toolArgs);
        const preserveVm = outcome.details?.preserveVm === true;
        // Latch sibling tool calls in the same assistant turn without sealing this cell.
        if (assistantEntryId) {
          this.deps.batchLatch.latch(assistantEntryId, callKey, toolCallId);
        }
        const rawTargetId = outcome.details?.targetId;
        const targetId: string | null | undefined =
          typeof rawTargetId === "string" || rawTargetId === null ? rawTargetId : undefined;
        let trackAScripts: string[] | undefined;
        if (!preserveVm && this.deps.getTargetKeepEntries) {
          const targetKeepMap = projectActiveKeepHelpers(this.deps.getTargetKeepEntries(targetId));
          if (targetKeepMap.size > 0) {
            trackAScripts = buildTrackAInstallScripts(targetKeepMap, []).scripts.map((s) => s.script);
          }
        }
        const mark = await this.deps.vm.markBarrierCross({
          clearVm: !preserveVm,
          barrierHostReqId: callMeta?.hostReqId,
          ...(trackAScripts && trackAScripts.length > 0 ? { trackAScripts } : {}),
        });
        if (mark.marked) {
          barrierBackupArmed = true;
        }
        // Barrier governs the new branch: clear any pre-barrier forget.all() rebuild request
        // (keep forgetUsed intact so post-cell auto-compaction can still shrink linear memory).
        forgetAllRequested = false;
        forgetAllIncludeKept = false;
        const resultValue = unwrapToolOutcome(outcome);
        const rawHandedOff = outcome.details?.handedOffPageIds;
        const handedOffPageIds = Array.isArray(rawHandedOff)
          ? rawHandedOff.filter((x): x is string => typeof x === "string")
          : undefined;
        barrierState = {
          tool: adapter.tool,
          callKey,
          preserveVm,
          outputIndex: mark.marked ? mark.outputIndex : 0,
          prePageIds: new Set(createdPageIds),
          resultValue,
          ...(targetId !== undefined ? { targetId } : {}),
          ...(handedOffPageIds !== undefined ? { handedOffPageIds } : {}),
        };
        barrierHandoffJobIds = this.deps.snapshotBarrierHandoffJobs?.() ?? [];
        if (mark.marked) {
          this.deps.onBarrierCrossKv?.(targetId);
        }
        resolveSlot("crossed");
        return resultValue;
      } catch (err) {
        resolveSlot("failed");
        const errMsg = err instanceof Error ? err.message : String(err);
        const errCode =
          err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : undefined;
        admission.close("terminal_control", `barrier failed: ${callKey}`);
        cancelAllTimers();
        await this.deps.vm.abortCurrentCell(errMsg, { errorCode: errCode, errorKind: "host_error", callId: callMeta?.callId }).catch(() => {});
        throw err;
      }
    };

    const cancelAllTimers = (): void => {
      for (const t of activeTimers) clearTimeout(t);
      activeTimers.clear();
    };

    const onAbort = (): void => {
      admission.close("cancelled", "abort");
      cancelAllTimers();
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    this.deps.vm.setOutputListener(this.deps.onOutput);
    this.deps.vm.setBridge(async (op: string, args: unknown[], callMeta) => {
      const callLoc = callMeta?.location;
      const runNestedToolAtCall = (
        toolName: string,
        toolOp: string,
        toolArgs: unknown,
        overrideSignal?: AbortSignal,
        extraOpts?: unknown,
        runOpts?: Parameters<typeof runNestedTool>[5],
      ) =>
        runNestedTool(
          toolName,
          toolOp,
          toolArgs,
          overrideSignal,
          extraOpts,
          callLoc && !runOpts?.location ? { ...runOpts, location: callLoc } : runOpts,
        );
      const authorizeDiff = async (path: string, before: Buffer, seg: BarrierSegment) => {
        if (!this.deps.nestedTools.isOwnFileOverrideActive("read")) {
          throw taggedError("Diff requires pi-codemode's read tool.", "BACKEND_UNSUPPORTED", "read");
        }
        const read = await runNestedToolAtCall("read", "read", { path }, undefined, undefined, {
          segmentOverride: seg, suppressImageAttach: true, skipContinuationConsume: true,
          diffPreflight: true, ledgerDetailOverride: "read for diff authorization",
        });
        verifyDiffRead(read, path, before);
      };
      const dispatchAdapterGlobal = async (callKey: string, callArgs: unknown[]): Promise<unknown> => {
        const adapter = findAdapterByCallKey(callKey, adapters);
        if (!adapter) {
          throw Object.assign(
            new Error(`Global "${callKey}" is not configured or has been disabled`),
            { code: "TOOL_NOT_FOUND", toolName: callKey },
          );
        }
        if (adapter.kind === "terminal") {
          return triggerTerminalControl(callKey, callArgs, adapter);
        }
        if (adapter.kind === "barrier") {
          return runBarrierControl(callKey, callArgs, adapter, undefined, callMeta);
        }
        const schemaObj = this.deps.nestedTools.getToolSchema(adapter.tool)?.parameters as
          | { properties?: Record<string, unknown>; required?: unknown }
          | undefined;
        const schemaProps =
          schemaObj?.properties && typeof schemaObj.properties === "object"
            ? new Set(Object.keys(schemaObj.properties))
            : undefined;
        const requiredKeys = Array.isArray(schemaObj?.required)
          ? new Set(schemaObj.required.filter((k): k is string => typeof k === "string"))
          : undefined;
        const toolArgs = mapAdapterArgs(adapter, callArgs, schemaProps, requiredKeys, schemaObj);
        const outcome = await runNestedToolAtCall(adapter.tool, callKey, toolArgs);
        return outcome.structuredContent ?? outcome.text;
      };

      switch (op) {
        // ---- Declarative Adapter Globals & Terminal Controls ----
        case "adapter_call":
          return dispatchAdapterGlobal(String(args[0] ?? ""), Array.isArray(args[1]) ? args[1] : []);
        case "ask":
        case "advisor":
          return dispatchAdapterGlobal(op, args);
        case "keep_save":
          return triggerTerminalControl("keep_save", args);

        // ---- Cancellable Timer ----
        case "sleep": {
          checkAdmission("sleep", "sleep");
          const rawMs = args[0];
          if (typeof rawMs !== "number" || !Number.isFinite(rawMs) || rawMs < 0 || rawMs > 2_147_483_647) {
            throw Object.assign(
              new TypeError("sleep(ms) requires a finite number from 0 to 2147483647"),
              { code: "INVALID_OPTION", toolName: "sleep" },
            );
          }
          const ms = rawMs;
          return new Promise<void>((resolveSleep, rejectSleep) => {
            if (!admission.isOpen || signal?.aborted) {
              rejectSleep(new Error("sleep cancelled"));
              return;
            }
            let off: () => void = () => {};
            const timer = setTimeout(() => {
              activeTimers.delete(timer);
              off();
              resolveSleep();
            }, ms);
            activeTimers.add(timer);
            off = admission.onClose(() => {
              clearTimeout(timer);
              activeTimers.delete(timer);
              off();
              rejectSleep(new Error("sleep cancelled"));
            });
          });
        }

        // ---- Direct & MCP Tools ----
        case "tool": {
          const requestedName = String(args[0] ?? "");
          const toolArgs = args[1] ?? {};
          const extraOpts = args[2];
          const snap = liveCatalog();
          let toolName = requestedName;
          if (!snap.callable.some((t) => t.name === requestedName)) {
            const norm = scriptToolName(requestedName);
            const aliasMatches = snap.callable.filter((t) => scriptToolName(t.name) === norm);
            if (aliasMatches.length === 1) {
              toolName = aliasMatches[0]!.name;
            } else if (aliasMatches.length > 1) {
              throw new Error(
                `Ambiguous tool name "${requestedName}": matches ${aliasMatches.map((t) => t.name).sort().join(", ")}`,
              );
            }
          }
          // Generic tools.<terminal> calls MUST route through the full terminal-control lifecycle
          // (admission close + batch latch + abandon in-flight + cell seal + post-seal execution).
          const boundAdapter = findExactAdapterByTool(toolName, adapters);
          if (boundAdapter?.kind === "terminal") {
            const termKind: TerminalControlKind = adapterCallKey(boundAdapter);
            const termCallArgs = extraOpts === undefined ? [toolArgs] : [toolArgs, extraOpts];
            return triggerTerminalControl(termKind, termCallArgs, boundAdapter);
          }
          if (boundAdapter?.kind === "barrier") {
            const barrierKey = adapterCallKey(boundAdapter);
            const barrierCallArgs = extraOpts === undefined ? [toolArgs] : [toolArgs, extraOpts];
            const useMap = typeof toolArgs === "string" || extraOpts !== undefined;
            return runBarrierControl(barrierKey, barrierCallArgs, boundAdapter, useMap ? undefined : toolArgs, callMeta);
          }
          const toolSeg = currentSegment();
          const isPreBashTool = toolName === "bash" && toolSeg === "pre";
          if (isPreBashTool) activePreShellCalls++;
          let outcome: NestedToolOutcome;
          try {
            outcome = await runNestedToolAtCall(toolName, "tool", toolArgs, undefined, extraOpts);
          } finally {
            if (isPreBashTool) activePreShellCalls--;
          }
          if (toolName === "bash") {
            const sc = outcome.structuredContent;
            const det = outcome.details;
            const jid =
              typeof sc?.jobId === "string" ? sc.jobId : typeof det?.jobId === "string" ? det.jobId : undefined;
            if (jid && !launchedJobIds.includes(jid)) launchedJobIds.push(jid);
            if (jid && toolSeg === "post") recordPostBarrierJob(jid);
            if (
              jid &&
              toolArgs &&
              typeof toolArgs === "object" &&
              (toolArgs as Record<string, unknown>).quiet === true
            ) {
              markQuietJob(jid);
            }
          }
          return unwrapToolOutcome(outcome);
        }

        case "mcp_tools": {
          const serverName = String(args[0] ?? "");
          const snap = liveCatalog();
          const resolved = resolveMcpServerTools(
            serverName,
            snap.callable,
            (n) => snap.getNamespace?.(n),
          );
          if (!resolved) {
            const liveNamespaces = new Set<string>();
            for (const t of snap.callable) {
              const info = inferMcpNamespace(t.name, snap.getNamespace?.(t.name));
              if (!info) continue;
              const rawName = typeof info === "string" ? info : info.name;
              const short = rawName.replace(/^mcp__/, "");
              if (short) liveNamespaces.add(short);
              if (typeof info !== "string" && info.aliases) {
                for (const a of info.aliases) {
                  const shortAlias = a.replace(/^mcp__/, "");
                  if (shortAlias) liveNamespaces.add(shortAlias);
                }
              }
            }
            const normalizedServer = serverName.replace(/^mcp__/, "");
            const suggestions = rankSuggestions(normalizedServer, liveNamespaces, { limit: 5 });
            const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
            throw Object.assign(
              new Error(`MCP server "${serverName}" not found in live callable catalog.${didYouMean} (call describeNamespace() to list live namespaces)`),
              { code: "MCP_NOT_FOUND", toolName: "mcp", ...(suggestions.length > 0 ? { suggestions } : {}) },
            );
          }
          return resolved.$tools();
        }

        case "mcp_call": {
          const serverName = String(args[0] ?? "");
          const methodName = String(args[1] ?? "");
          const toolArgs = args[2] ?? {};
          const exactOnly = Boolean(args[3]);
          const extraOpts = args[4];
          const snap = liveCatalog();
          const resolved = resolveMcpServerTools(
            serverName,
            snap.callable,
            (n) => snap.getNamespace?.(n),
          );
          if (!resolved) {
            const liveNamespaces = new Set<string>();
            for (const t of snap.callable) {
              const info = inferMcpNamespace(t.name, snap.getNamespace?.(t.name));
              if (!info) continue;
              const rawName = typeof info === "string" ? info : info.name;
              const short = rawName.replace(/^mcp__/, "");
              if (short) liveNamespaces.add(short);
              if (typeof info !== "string" && info.aliases) {
                for (const a of info.aliases) {
                  const shortAlias = a.replace(/^mcp__/, "");
                  if (shortAlias) liveNamespaces.add(shortAlias);
                }
              }
            }
            const normalizedServer = serverName.replace(/^mcp__/, "");
            const suggestions = rankSuggestions(normalizedServer, liveNamespaces, { limit: 5 });
            const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
            throw Object.assign(
              new Error(`MCP server "${serverName}" not found in live callable catalog.${didYouMean} (call describeNamespace() to list live namespaces)`),
              { code: "MCP_NOT_FOUND", toolName: "mcp", ...(suggestions.length > 0 ? { suggestions } : {}) },
            );
          }
          const tool = exactOnly ? resolved.$call(methodName) : resolved.resolveMethod(methodName);
          // resolved above with exactOnly handling
          if (!tool) {
            const available = resolved.$tools();
            const suggestions = rankSuggestions(methodName, available, { limit: 5 });
            const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
            const hint =
              available.length > 0
                ? ` Available methods: ${available.slice(0, 30).join(", ")}${available.length > 30 ? ` (+${available.length - 30} more)` : ""}`
                : "";
            throw Object.assign(
              new Error(`Tool "${methodName}" not found on MCP server "${serverName}".${didYouMean}${hint}`),
              { code: "MCP_TOOL_NOT_FOUND", toolName: "mcp", ...(suggestions.length > 0 ? { suggestions } : {}) },
            );
          }
          const outcome = await runNestedToolAtCall(tool.name, "mcp_call", toolArgs, undefined, extraOpts);
          return unwrapToolOutcome(outcome);
        }

        // ---- File Primitives ----
        case "read": {
          const readSeg = currentSegment();
          const filePath = String(args[0] ?? "");
          const rawOpts = (args[1] as Record<string, unknown> | undefined) ?? {};
          const { lineNumbers, attach, includeData, offset, limit, asLines, emptyRange } = rawOpts;
          const isEmptyRange = emptyRange === true;
          const nestedOpts: Record<string, unknown> = {
            ...(offset !== undefined ? { offset } : {}),
            ...(limit !== undefined ? { limit } : {}),
          };
          const shouldAttach = attach !== false;
          const shouldIncludeData = includeData === true;
          const rangeBits: string[] = [];
          if (nestedOpts.offset !== undefined) rangeBits.push(`offset=${nestedOpts.offset}`);
          if (nestedOpts.limit !== undefined) rangeBits.push(`limit=${nestedOpts.limit}`);
          if (lineNumbers) rangeBits.push("lineNumbers=true");
          if (attach === false) rangeBits.push("attach=false");
          if (shouldIncludeData) rangeBits.push("includeData=true");
          const ledgerDetailOverride = rangeBits.length > 0
            ? `read ${filePath} (${rangeBits.join(", ")})`
            : `read ${filePath}`;
          let outcome: NestedToolOutcome;
          try {
            outcome = await runNestedToolAtCall(
              "read",
              "read",
              { path: filePath, ...nestedOpts },
              undefined,
              undefined,
              { suppressImageAttach: !shouldAttach, ledgerDetailOverride, ...(isEmptyRange ? { skipContinuationConsume: true } : {}) },
            );
          } catch (err) {
            if (err instanceof Error) {
              const code = (err as { code?: string }).code;
              if (
                code === "EISDIR" &&
                !liveCatalog().callable.some((t) => t.name === "find") &&
                err.message.includes("use find() or find.paths()")
              ) {
                err.message = err.message.replace(
                  "use find() or find.paths() to list files",
                  "use $ to list files",
                );
              } else if (code === "ENOENT" && !(err as { suggestions?: unknown }).suggestions) {
                const suggestions = await suggestSiblingPaths(filePath, this.deps.cwd, 5);
                if (suggestions.length > 0) {
                  err.message = `${err.message} (did you mean: ${suggestions.join(", ")}?)`;
                  Object.assign(err, { suggestions });
                }
              }
            }
            throw err;
          }
          if (outcome.images?.length) {
            const meta = (outcome.details?.imageMeta ?? outcome.structuredContent?.imageMeta) as Record<string, unknown> | undefined;
            const mappedImages = outcome.images.map((img, i) => {
              const m = i === 0 ? meta : undefined;
              const actualBytes = Buffer.from(img.data, "base64").byteLength;
              const rawOrigBytes = typeof m?.originalBytes === "number" ? m.originalBytes : (typeof m?.bytes === "number" ? m.bytes : undefined);
              const originalBytes = rawOrigBytes !== undefined && rawOrigBytes !== actualBytes ? rawOrigBytes : undefined;
              return {
                mimeType: img.mimeType,
                bytes: actualBytes,
                ...(originalBytes !== undefined ? { originalBytes } : {}),
                ...(typeof m?.width === "number" ? { width: m.width } : {}),
                ...(typeof m?.height === "number" ? { height: m.height } : {}),
                ...(typeof m?.originalWidth === "number" ? { originalWidth: m.originalWidth } : {}),
                ...(typeof m?.originalHeight === "number" ? { originalHeight: m.originalHeight } : {}),
                ...(typeof m?.scale === "number" ? { scale: m.scale } : {}),
                ...(typeof m?.wasResized === "boolean" ? { wasResized: m.wasResized } : {}),
                ...(shouldIncludeData ? { data: img.data } : {}),
              };
            });
            return { text: outcome.text, attached: shouldAttach, images: mappedImages };
          }
          // Fail-closed: raw-read MUST return structuredContent.content (SPEC §5.2).
          if (!outcome.structuredContent || typeof outcome.structuredContent.content !== "string") {
            throw new Error(
              `Fail-closed read("${filePath}"): structuredContent.content was stripped or missing; refusing to parse decorated text.`,
            );
          }
          const rawText = outcome.structuredContent.content;
          const selectedLineCount =
            typeof outcome.structuredContent.selectedLineCount === "number"
              ? outcome.structuredContent.selectedLineCount
              : undefined;
          const startLine = typeof nestedOpts.offset === "number" && nestedOpts.offset >= 1 ? Math.trunc(nestedOpts.offset) : 1;
          if (asLines === true) {
            if (selectedLineCount !== undefined) {
              if (selectedLineCount <= 0) return [];
              const normalized = startLine === 1 && rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
              const pageLines = normalized.split(/\r?\n/);
              return lineNumbers ? pageLines.map((line, i) => `${startLine + i}: ${line}`) : pageLines;
            }
            if (rawText === "") return [];
            const normalized = lineNumbers && rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
            const body = normalized.replace(/\r?\n$/, "");
            const allLines = body.split(/\r?\n/);
            return lineNumbers ? allLines.map((line, i) => `${startLine + i}: ${line}`) : allLines;
          }
          if (!lineNumbers) {
            const raw = outcome.structuredContent;
            const meta = outcome.details;
            if (!isEmptyRange && offset === undefined && limit === undefined && readSeg === currentSegment() &&
                admission.isOpen && !signal?.aborted && !cellAbort.signal.aborted &&
                this.deps.nestedTools.isOwnFileOverrideActive("read") &&
                !outcome.immediate && Object.keys(raw).length === 3 && outcome.text === rawText &&
                typeof raw.hash === "string" && typeof raw.lineCount === "number" &&
                meta && Object.keys(meta).length === 3 && meta.path === filePath && meta.hash === raw.hash && meta.lineCount === raw.lineCount &&
                rawText.length <= MAX_EDIT_DIAGNOSTIC_BYTES && Buffer.byteLength(rawText, "utf8") <= MAX_EDIT_DIAGNOSTIC_BYTES) {
              const hash = computeContentHash(Buffer.from(rawText, "utf8"));
              if (hash === raw.hash) {
                const key = await resolvePathSymlinkSafe(filePath, this.deps.cwd).catch(() => undefined);
                if (key !== undefined && readSeg === currentSegment() && admission.isOpen && !signal?.aborted && !cellAbort.signal.aborted) {
                  editReadHashes[readSeg].set(key, hash);
                }
              }
            }
            return rawText;
          }
          const normalized = startLine === 1 && rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
          if (selectedLineCount !== undefined) {
            if (selectedLineCount <= 0) return "";
            return normalized
              .split(/\r?\n/)
              .map((line, i) => `${startLine + i}: ${line}`)
              .join("\n");
          }
          if (normalized === "") return "";
          const hasTrailingNl = /\r?\n$/.test(normalized);
          const body = normalized.replace(/\r?\n$/, "");
          const numbered = body
            .split(/\r?\n/)
            .map((line, i) => `${startLine + i}: ${line}`)
            .join("\n");
          return hasTrailingNl ? `${numbered}\n` : numbered;
        }

        case "read_hex": {
          checkAdmission("read.hex", "read.hex");
          const filePath = String(args[0] ?? "");
          const rawOpts = args[1];
          if (rawOpts !== undefined && (!rawOpts || typeof rawOpts !== "object" || Array.isArray(rawOpts))) {
            throw Object.assign(new TypeError("read.hex(path, opts?) options must be an object ({ offsetBytes?, maxBytes? })"), {
              code: "INVALID_OPTION",
              toolName: "read.hex",
            });
          }
          const opts = (rawOpts as { offsetBytes?: unknown; maxBytes?: unknown } | undefined) ?? {};
          for (const k of Object.keys(opts)) {
            if (k !== "offsetBytes" && k !== "maxBytes") {
              throw Object.assign(new TypeError(`read.hex(): unknown option "${k}" (allowed: offsetBytes, maxBytes)`), {
                code: "INVALID_OPTION",
                toolName: "read.hex",
              });
            }
          }
          let start = 0;
          if (opts.offsetBytes !== undefined) {
            if (typeof opts.offsetBytes !== "number" || !Number.isInteger(opts.offsetBytes) || opts.offsetBytes < 0) {
              throw Object.assign(new TypeError("read.hex(): offsetBytes must be a non-negative integer"), {
                code: "INVALID_OPTION",
                toolName: "read.hex",
              });
            }
            start = opts.offsetBytes;
          }
          let maxBytes = 65536;
          if (opts.maxBytes !== undefined) {
            if (typeof opts.maxBytes !== "number" || !Number.isInteger(opts.maxBytes) || opts.maxBytes < 0) {
              throw Object.assign(new TypeError("read.hex(): maxBytes must be a non-negative integer"), {
                code: "INVALID_OPTION",
                toolName: "read.hex",
              });
            }
            maxBytes = Math.min(opts.maxBytes, 1024 * 1024);
          }
          if (!this.deps.nestedTools.isOwnFileOverrideActive("read")) {
            throw Object.assign(
              new Error(`Refusing read.hex("${filePath}"): active read tool is not pi-codemode's override.`),
              { code: "BACKEND_UNSUPPORTED", toolName: "read.hex" },
            );
          }
          const eff = ledger.start({ toolName: "read.hex", op: "read.hex", ...(callLoc ? { location: callLoc } : {}) });
          const hexSignal = signal ? AbortSignal.any([signal, cellAbort.signal]) : cellAbort.signal;
          const hexArgs = { path: filePath, hex: true, offsetBytes: start, maxBytes };
          const validationArgsSnapshot = cloneArgsForValidation(hexArgs);
          let outcome: NestedToolOutcome;
          try {
            outcome = await this.deps.nestedTools.executeTool(
              "read",
              hexArgs,
              hexSignal,
            );
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            const entry = ledger.finish(eff, { status: "failed", retryAdvice: "safe_retry", detail });
            const code = (err as NodeJS.ErrnoException | null)?.code;
            const failure = err instanceof Error ? err : new Error(detail);
            if (!("toolName" in failure)) Object.assign(failure, { toolName: "read.hex" });
            throw reportStampedFailure(failure, {
              failureCallId: eff, toolName: "read.hex", op: "read.hex", immediate: false, status: "failed",
              errorCode: typeof code === "string" ? code : undefined, errorHead: "read.hex dispatch failed",
              elapsedMs: entry?.elapsedMs ?? 0,
            });
          }
          if (outcome.isError) {
            let detail = outcome.text || `read.hex("${filePath}") failed`;
            if (outcome.immediate) {
              const { cls, immediateCode } = classifyNestedImmediate("read", validationArgsSnapshot, hexSignal);
              const entry = ledger.finish(eff, {
                status: cls.status, retryAdvice: cls.status === "failed" ? "safe_retry" : undefined, detail: cls.reason ?? detail,
              });
              throw reportStampedFailure(taggedError(detail, immediateCode, "read.hex"), {
                failureCallId: eff, toolName: "read.hex", op: "read.hex", immediate: true, status: cls.status,
                errorCode: immediateCode, errorHead: "read.hex dispatch failed", elapsedMs: entry?.elapsedMs ?? 0,
              });
            }
            const entry = ledger.finish(eff, { status: "failed", retryAdvice: "safe_retry", detail });
            const errProps: Record<string, unknown> = { toolName: "read.hex" };
            const dCode = outcome.details?.code ?? outcome.structuredContent?.code;
            const inferredCode = typeof dCode === "string"
              ? dCode
              : classifyFileToolErrorCode(detail, { strict: true });
            if (inferredCode) errProps.code = inferredCode;
            if (inferredCode === "ENOENT") {
              const suggestions = await suggestSiblingPaths(filePath, this.deps.cwd, 5);
              if (suggestions.length > 0) {
                detail = `${detail} (did you mean: ${suggestions.join(", ")}?)`;
                errProps.suggestions = suggestions;
              }
            }
            throw reportStampedFailure(Object.assign(new Error(detail), errProps), {
              failureCallId: eff, toolName: "read.hex", op: "read.hex", immediate: false,
              status: "failed", errorCode: inferredCode, errorHead: "read.hex dispatch failed", elapsedMs: entry?.elapsedMs ?? 0,
            });
          }
          if (!outcome.structuredContent || typeof outcome.structuredContent.hex !== "string") {
            const msg = `Fail-closed read.hex("${filePath}"): structuredContent.hex was missing.`;
            const entry = ledger.finish(eff, { status: "failed", detail: msg });
            throw reportStampedFailure(taggedError(msg, "BACKEND_UNSUPPORTED", "read.hex"), {
              failureCallId: eff, toolName: "read.hex", op: "read.hex", immediate: false, status: "failed",
              errorCode: "BACKEND_UNSUPPORTED", errorHead: "read.hex dispatch failed", elapsedMs: entry?.elapsedMs ?? 0,
            });
          }
          const hex = outcome.structuredContent.hex;
          const byteCount = typeof outcome.structuredContent.bytes === "number" ? outcome.structuredContent.bytes : hex.length / 2;
          const hexTruncation = detectReadHexDefaultWindowTruncation(
            { hex: true, offsetBytes: start, ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}) },
            outcome.structuredContent,
          );
          ledger.finish(eff, {
            status: "ok",
            detail: `read.hex ${filePath} (${byteCount} bytes)`,
            ...(hexTruncation ? { truncation: hexTruncation } : {}),
          });
          const safeHexPath = await resolvePathSymlinkSafe(filePath, this.deps.cwd).catch(() => resolvePath(filePath));
          touchedPaths.add(safeHexPath);
          const canonicalHex = await this.deps.staleTracker?.recordRead(safeHexPath, undefined, staleGen);
          if (canonicalHex) touchedPaths.add(canonicalHex);
          return hex;
        }

        case "write":
        case "write_bytes": {
          checkAdmission("write", op);
          const initiatedSeg = currentSegment();
          const isBytes = op === "write_bytes";
          const filePath = String(args[0] ?? "");
          const payload = String(args[1] ?? "");
          const explicitHash = parseExpectedHashOpt(
            args[2],
            isBytes
              ? "write.bytes/base64 options must be an object ({ expectedHash? })"
              : "write(path, content, opts?) options must be an object ({ expectedHash? })",
            isBytes ? "write.bytes/base64" : "write()",
          );
          if (!this.deps.nestedTools.isOwnFileOverrideActive("write")) {
            throw taggedError(
              `Refusing conditional write("${filePath}"): active write tool is not pi-codemode's override (remote/container backend lacks required readFile/unlink primitives).`,
              "BACKEND_UNSUPPORTED",
              "write",
            );
          }
          const { abs, pre } = await readPreimageOrFail(filePath, "write", op, initiatedSeg);
          const showDiff = !isBytes && args[3] === true;
          if (showDiff && pre.bytes) await authorizeDiff(filePath, pre.bytes, initiatedSeg);
          const expectedHash = explicitHash ?? pre.hash;
          const outcome = await runNestedToolAtCall(
            "write",
            op,
            isBytes ? { path: filePath, contentBase64: payload, expectedHash } : { path: filePath, content: payload, expectedHash },
            undefined,
            undefined,
            { segmentOverride: initiatedSeg },
          );
          this.trashedPaths.delete(abs);
          if (!outcome.structuredContent || typeof outcome.structuredContent !== "object") return outcome.text;
          if (isBytes) return { ...outcome.structuredContent };
          const bytes = Buffer.from(payload, "utf8");
          return textReceipt(outcome, pre.bytes, bytes, showDiff);
        }

        case "edit":
        case "edit_batch": {
          checkAdmission("edit", op);
          const initiatedSeg = currentSegment();
          const filePath = String(args[0] ?? "");
          if (!this.deps.nestedTools.isOwnFileOverrideActive("edit")) {
            throw taggedError(`Refusing conditional edit("${filePath}"): active edit tool is not pi-codemode's override.`, "BACKEND_UNSUPPORTED", "edit");
          }
          const edits: Array<[string, string]> =
            op === "edit_batch"
              ? (args[1] as Array<[string, string]>)
              : [[String(args[1] ?? ""), String(args[2] ?? "")]];
          const { abs, pre } = await readPreimageOrFail(filePath, "edit", op, initiatedSeg);
          if (!pre.exists || pre.bytes === null) {
            const suggestions = await suggestSiblingPaths(filePath, this.deps.cwd, 5);
            const suffix = suggestions.length > 0 ? ` (did you mean: ${suggestions.join(", ")}?)` : "";
            throw failLedger(
              "edit",
              op,
              `Cannot edit "${filePath}": file does not exist${suffix}`,
              "ENOENT",
              suggestions.length > 0 ? { suggestions } : undefined,
              initiatedSeg,
            );
          }
          let original: string;
          try {
            original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(pre.bytes!);
          } catch (err) {
            throw failLedger("edit", op, `Cannot edit "${filePath}": file is not valid UTF-8`, "INVALID_ENCODING", { cause: err }, initiatedSeg);
          }
          let nextContent: string;
          try {
            nextContent = applyEdits(original, edits, { includeMatchDetails: false });
          } catch (err) {
            const { code, editIndex } = err as Error & { code?: string; editIndex?: number };
            const pathLabel = filePath.length > 512 ? "[long path omitted]" :
              JSON.stringify(redactLedgerDetail(filePath.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?"), 100));
            const noWrite = op === "edit_batch" ? "No replacements in this batch were applied." : "This edit wrote nothing.";
            const matchError = (err as Error).message;
            const detail = `${matchError}. ${noWrite}`;
            const id = startLedgerInSeg({ toolName: "edit", op, ...(callLoc ? { location: callLoc } : {}) }, initiatedSeg);
            const entry = ledger.finish(id, { status: "failed", detail });
            const failure: { seg: BarrierSegment; pathLabel: string; hint?: string } = { seg: initiatedSeg, pathLabel };
            editPreflightFailures.set(id, failure);
            emitTel({
              event: "tool_failure", phase: "preflight", failureCallId: id, toolName: "edit", op,
              immediate: false, status: "failed", errorCode: code, errorHead: EDIT_PREFLIGHT_ERROR_HEAD,
              elapsedMs: entry?.elapsedMs ?? 0,
            });
            const previousWrites = new Set(verifiedWrites.filter((w) => w.seg === initiatedSeg).map((w) => w.undoMutation ?? w)).size;
            const previous = previousWrites > 0
              ? ` ${previousWrites} confirmed file mutation ${previousWrites === 1 ? "receipt" : "receipts"} from earlier calls; inspect those effects instead of replaying the cell.`
              : "";
            const oldText = editIndex !== undefined ? edits[editIndex - 1]?.[0] : undefined;
            if (editReadHashes[initiatedSeg].get(abs) === pre.hash && oldText && oldText.length <= 4096 &&
                pre.bytes.byteLength <= MAX_EDIT_DIAGNOSTIC_BYTES && currentSegment() === initiatedSeg &&
                admission.isOpen && !signal?.aborted && !cellAbort.signal.aborted) {
              if (code === "EDIT_NOT_UNIQUE") {
                failure.hint = `${describeEditMatches(original, oldText)}.`;
              } else if (code === "EDIT_NO_MATCH") {
                const crlfMatch = original.includes("\r\n") && !oldText.includes("\r\n") &&
                  original.replaceAll("\r\n", "\n").includes(oldText);
                failure.hint = crlfMatch
                  ? "Line endings differ: match using \\r\\n for the CRLF lines."
                  : describeEditNearMatch(original, oldText);
              }
            }
            const guidance = code === "EDIT_NO_MATCH"
              ? " Copy the exact old text from an authorized read before correcting this edit."
              : code === "EDIT_NOT_UNIQUE" ? " Use a larger exact old-text block to identify one replacement." : "";
            const failureErr = taggedError(`${detail}${previous}${guidance}`, code, "edit", err instanceof TypeError);
            throw stampFailure(failureErr, id);
          }
          const showDiff = args[op === "edit_batch" ? 2 : 3] === true;
          if (showDiff) await authorizeDiff(filePath, pre.bytes, initiatedSeg);
          const outcome = await runNestedToolAtCall(
            "edit",
            "edit",
            {
              path: filePath,
              content: nextContent,
              expectedHash: pre.hash,
            },
            undefined,
            undefined,
            { segmentOverride: initiatedSeg },
          );
          const receipt = textReceipt(outcome, pre.bytes, Buffer.from(nextContent, "utf8"), showDiff);
          return typeof receipt === "string" ? receipt : { ...receipt, replacedCount: edits.length };
        }

        case "modify_prepare": {
          checkAdmission("modify", "modify_prepare");
          const initiatedSeg = currentSegment();
          const filePath = String(args[0] ?? "");
          if (
            !this.deps.nestedTools.isOwnFileOverrideActive("write") ||
            !this.deps.nestedTools.isOwnFileOverrideActive("read")
          ) {
            throw Object.assign(
              new Error(`Refusing modify("${filePath}"): active read/write tools are not pi-codemode's overrides.`),
              { code: "BACKEND_UNSUPPORTED", toolName: "modify" },
            );
          }
          // Enforce Pi's read tool policy hooks BEFORE exposing any file contents to guest code.
          let readOutcome: NestedToolOutcome;
          try {
            const readSig = signal ? AbortSignal.any([signal, cellAbort.signal]) : cellAbort.signal;
            readOutcome = await this.deps.nestedTools.executeTool("read", { path: filePath }, readSig);
          } catch (err) {
            const eff = startLedgerInSeg({ toolName: "modify", op: "modify", ...(callLoc ? { location: callLoc } : {}) }, initiatedSeg);
            const msg = err instanceof Error ? err.message : String(err);
            ledger.finish(eff, { status: "failed", detail: msg });
            if (err && typeof err === "object" && !("toolName" in err)) Object.assign(err, { toolName: "modify" });
            throw err;
          }
          if (readOutcome.isError) {
            const eff = startLedgerInSeg({ toolName: "modify", op: "modify", ...(callLoc ? { location: callLoc } : {}) }, initiatedSeg);
            const detail = readOutcome.text || `Cannot modify "${filePath}": read denied or failed`;
            const dCode = readOutcome.details?.code ?? readOutcome.structuredContent?.code;
            const code = typeof dCode === "string"
              ? dCode
              : classifyFileToolErrorCode(detail, { strict: true, mapCorruptImageToInvalidEncoding: true });
            const msg = code === "EISDIR"
              ? `Cannot modify "${filePath}": path is a directory`
              : code === "ENOENT"
                ? `Cannot modify "${filePath}": file does not exist`
                : detail;
            ledger.finish(eff, { status: "failed", detail: msg });
            throw Object.assign(new Error(msg), { ...(code ? { code } : {}), toolName: "modify" });
          }
          if (readOutcome.images?.length) {
            throw failLedger("modify", "modify", `Cannot modify "${filePath}": file is a binary image, not UTF-8 text`, "INVALID_ENCODING", undefined, initiatedSeg);
          }
          if (!readOutcome.structuredContent || typeof readOutcome.structuredContent.content !== "string") {
            throw failLedger("modify", "modify", `Fail-closed modify("${filePath}"): read tool did not return structuredContent.content.`, "BACKEND_UNSUPPORTED", undefined, initiatedSeg);
          }
          const abs = await resolvePathSymlinkSafe(filePath, this.deps.cwd);
          const preBytes = Buffer.from(readOutcome.structuredContent.content, "utf8");
          const preHash =
            typeof readOutcome.structuredContent.hash === "string"
              ? readOutcome.structuredContent.hash
              : computeContentHash(preBytes);
          const showDiff = args[1] === true;
          if (showDiff) verifyDiffRead(readOutcome, filePath, preBytes);
          const pre = { exists: true, bytes: preBytes, hash: preHash };
          // Extract strict UTF-8 LF view without altering original bytes.
          let lfView = "";
          try {
            modify(pre.bytes, (lf) => {
              lfView = lf;
              return lf;
            });
          } catch (err) {
            if (err && typeof err === "object" && !("toolName" in err)) {
              Object.assign(err, { toolName: "modify" });
            }
            throw err;
          }
          const prepareId = randomUUID();
          preparedModifies.set(prepareId, { showDiff, filePath: abs, preBytes: pre.bytes, preHash: pre.hash, seg: initiatedSeg });
          return { prepareId, lfText: lfView };
        }

        case "modify_commit": {
          const filePath = String(args[0] ?? "");
          const prepareId = String(args[1] ?? "");
          const nextLf = String(args[2] ?? "");
          const prep = preparedModifies.get(prepareId);
          preparedModifies.delete(prepareId);
          if (!prep) {
            throw Object.assign(new Error(`Invalid or expired modify prepareId for "${filePath}"`), { code: "ESTALE", toolName: "modify" });
          }
          let nextBytes: Buffer;
          try {
            nextBytes = modify(prep.preBytes, () => nextLf);
          } catch (err) {
            if (err && typeof err === "object" && !("toolName" in err)) {
              Object.assign(err, { toolName: "modify" });
            }
            throw err;
          }
          const nextText = nextBytes.toString("utf8");
          let outcome: NestedToolOutcome;
          try {
            outcome = await runNestedToolAtCall(
              "write",
              "modify",
              {
                path: filePath,
                content: nextText,
                expectedHash: prep.preHash,
                ...(this.deps.nestedTools.isOwnFileOverrideActive("write") ? { mutationOp: "modify" } : {}),
              },
              undefined,
              undefined,
              { segmentOverride: prep.seg },
            );
          } catch (err) {
            if (err && typeof err === "object" && (err as { toolName?: unknown }).toolName === "write") {
              (err as { toolName: string }).toolName = "modify";
            }
            throw err;
          }
          return textReceipt(outcome, prep.preBytes, nextBytes, prep.showDiff);
        }

        case "trash": {
          checkAdmission("trash", "trash");
          const filePath = String(args[0] ?? "");
          const rawOpts = args[1];
          if (rawOpts !== undefined && (!rawOpts || typeof rawOpts !== "object" || Array.isArray(rawOpts))) {
            throw Object.assign(new TypeError("trash(path, opts?) options must be an object ({ ignoreMissing? })"), {
              code: "INVALID_OPTION",
              toolName: "trash",
            });
          }
          const opts = rawOpts as { ignoreMissing?: unknown } | undefined;
          if (opts) {
            for (const k of Object.keys(opts)) {
              if (k !== "ignoreMissing") {
                throw Object.assign(new TypeError(`trash(path, opts): unknown option "${k}" (allowed: ignoreMissing)`), {
                  code: "INVALID_OPTION",
                  toolName: "trash",
                });
              }
            }
            if (opts.ignoreMissing !== undefined && typeof opts.ignoreMissing !== "boolean") {
              throw Object.assign(new TypeError("trash(path, opts): ignoreMissing must be a boolean"), {
                code: "INVALID_OPTION",
                toolName: "trash",
              });
            }
          }
          if (!filePath.trim()) {
            throw Object.assign(new TypeError("trash(path) requires a non-empty path string"), {
              code: "INVALID_OPTION",
              toolName: "trash",
            });
          }
          const trashSeg = currentSegment();
          const abs = await resolvePathSymlinkSafe(filePath, this.deps.cwd);
          const eff = startLedgerInSeg({ toolName: "trash", op: "trash", ...(callLoc ? { location: callLoc } : {}) }, trashSeg);
          return await this.fileQueue.run(abs, async () => {
            const entryExists = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false }) !== undefined;
            if (!entryExists(abs)) {
              if (opts?.ignoreMissing === true) {
                ledger.finish(eff, { status: "ok", detail: `absent (ignored): ${filePath}` });
                return { trashed: false, path: filePath, resolvedPath: abs, existedBefore: false };
              }
              ledger.finish(eff, { status: "failed", detail: `Path not found: ${filePath}` });
              throw Object.assign(new Error(`Path not found: ${filePath} (pass { ignoreMissing: true } to ignore missing paths)`), { code: "ENOENT", toolName: "trash" });
            }
            try {
              const execFileAsync = promisify(execFile);
              await execFileAsync("trash", [abs]);
              if (entryExists(abs)) {
                throw Object.assign(new Error(`trash exited 0 but path still exists: ${filePath}`), { code: "ETRASH", toolName: "trash" });
              }
              this.trashedPaths.add(abs);
              touchedPaths.add(abs);
              const removed = await this.deps.staleTracker?.recordDeleted(abs, staleGen);
              if (removed) for (const k of removed) touchedPaths.add(k);
              verifiedWrites.push({ seg: trashSeg, receipt: { op: "trash", path: abs } });
              emitVerifiedEffects();
              ledger.finish(eff, { status: "ok", detail: `trashed ${filePath}` });
              return { trashed: true, path: filePath, resolvedPath: abs, existedBefore: true };
            } catch (err) {
              const errObj = err as NodeJS.ErrnoException & { stderr?: string; toolName?: string };
              const detail = errObj?.stderr?.trim() || errObj?.message || String(err);
              ledger.finish(eff, { status: "failed", detail });
              if (errObj?.toolName === "trash") throw err;
              throw Object.assign(new Error(`trash("${filePath}") failed: ${detail}`), {
                code: errObj?.code ?? "ETRASH",
                toolName: "trash",
              });
            }
          });
        }

        // ---- Privacy-Aligned Multi-Step Undo (undoToken zero-leak) ----
        case "undo": {
          checkAdmission("undo", "undo");
          const undoSeg = currentSegment();
          const filePath = String(args[0] ?? "");
          const steps = Number(args[1] ?? 1);
          if (!this.deps.nestedTools.isOwnFileOverrideActive("write")) {
            throw Object.assign(
              new Error(`Refusing undo("${filePath}"): active write tool is not pi-codemode's override.`),
              { code: "BACKEND_UNSUPPORTED", toolName: "undo" },
            );
          }
          const abs = await resolvePathSymlinkSafe(filePath, this.deps.cwd);
          let cur: Awaited<ReturnType<typeof readLocalFileWithHash>>;
          try {
            cur = await readLocalFileWithHash(abs);
          } catch (err) {
            if (err && typeof err === "object" && !("toolName" in err)) {
              Object.assign(err, { toolName: "undo" });
            }
            throw err;
          }
          let prepared;
          try {
            prepared = await this.deps.undoStore.prepareUndoWithMetadata({
              sessionId: this.deps.sessionId,
              branchId: this.deps.branchId,
              branchAncestorIds: this.deps.branchAncestorIds,
              branchFilter: this.deps.undoBranchFilter,
              filePath: abs,
              steps,
              currentHash: cur.hash,
            });
          } catch (err) {
            if (cur.hash === ABSENT_PREIMAGE && this.trashedPaths.has(abs)) {
              throw Object.assign(
                new Error(
                  `Cannot undo "${filePath}": file was moved to Trash via trash() (trash is not tracked in undo history; restore from Trash first)`,
                ),
                { code: "UNDO_TRASHED", toolName: "undo" },
              );
            }
            throw err;
          }
          // Pass ONLY the one-time host-resident undoToken — NEVER plaintext preimage content (SPEC §5.4)!
          const { token: undoToken, targetHash: restoredHash, bytes, format } = prepared;
          const undoMutation = Symbol();
          let outcome: NestedToolOutcome;
          try {
            outcome = await runNestedToolAtCall(
              "write",
              "undo",
              {
                path: filePath,
                undoToken,
                expectedHash: cur.hash,
              },
              undefined,
              undefined,
              { segmentOverride: undoSeg, undoMutation },
            );
          } finally {
            this.deps.undoStore.releaseUndoToken(undoToken);
          }
          const deleted = restoredHash === ABSENT_PREIMAGE;
          verifiedWrites.push({
            seg: undoSeg,
            undoMutation,
            receipt: { op: "undo", path: abs, ...(!deleted ? { sha256: restoredHash } : {}) },
          });
          emitVerifiedEffects();
          return {
            undone: steps,
            path: filePath,
            restoredHash,
            hash: restoredHash,
            preHash: cur.hash,
            deleted,
            bytes,
            ...format,
            detail: outcome.text,
          };
        }

        case "undo_list": {
          const filePath = args[0] ? await resolvePathSymlinkSafe(String(args[0]), this.deps.cwd) : undefined;
          return this.deps.undoStore.list(
            this.deps.branchId,
            filePath,
            this.deps.branchAncestorIds,
            this.deps.undoBranchFilter,
          );
        }

        // ---- Shell & Unified Jobs ----
        case "shell": {
          const shellSeg = currentSegment();
          const cfg = (args[0] ?? {}) as ShellBuilderConfig;
          const explicitWaitFor = cfg.waitForMs !== undefined;
          const timeoutLinkedWait =
            cfg.timeoutMs !== undefined && !explicitWaitFor && cfg.backgroundWake === undefined
              ? Math.max(defaultWaitForMs, Math.min(cfg.timeoutMs + TIMEOUT_WAIT_GRACE_MS, MAX_TIMEOUT_LINKED_WAIT_MS))
              : undefined;
          const waitForMs = cfg.waitForMs ?? timeoutLinkedWait ?? defaultWaitForMs;
          if ((timeoutLinkedWait !== undefined || (explicitWaitFor && waitForMs > 0)) && waitForMs > 0) {
            this.deps.vm.extendDefaultWallTimeout?.(waitForMs + 15_000);
          }
          const wantColdWake =
            cfg.backgroundWake === true &&
            cfg.survive !== false &&
            this.deps.isT3ColdWakeEligible?.() === true;
          let bashEffectId: string | undefined;
          if (shellSeg === "pre") activePreShellCalls++;
          let outcome: NestedToolOutcome;
          const argv = Array.isArray(cfg.argv) && cfg.argv.length > 0 ? cfg.argv : undefined;
          const command = argv ? formatArgvCommand(argv) : cfg.command;
          try {
            outcome = await runNestedToolAtCall(
              "bash",
              "shell",
              {
                command,
                ...(argv ? { argv } : {}),
                ...(cfg.stdin !== undefined ? { stdin: cfg.stdin } : {}),
                cwd: cfg.cwd ? resolvePath(cfg.cwd) : this.deps.cwd,
                mode: "job",
                timeoutMs: cfg.timeoutMs,
                waitForMs,
                survive: cfg.survive === true,
                ...(wantColdWake ? { coldWake: true } : {}),
                nothrow: Boolean(cfg.nothrow),
                ...(cfg.quiet ? { quiet: true } : {}),
              },
              undefined,
              undefined,
              {
                ...(cfg.quiet ? { quiet: true } : {}),
                onEffectId: (id) => {
                  bashEffectId = id;
                },
              },
            );
          } finally {
            if (shellSeg === "pre") activePreShellCalls--;
          }
          const sc = outcome.structuredContent ?? {};
          const jobId = typeof sc.jobId === "string" ? sc.jobId : undefined;
          if (jobId && !launchedJobIds.includes(jobId)) launchedJobIds.push(jobId);
          if (jobId && shellSeg === "post") recordPostBarrierJob(jobId);
          if (cfg.quiet && jobId) {
            markQuietJob(jobId);
          }
          const safeSc = (() => {
            if (!cfg.quiet || !sc || typeof sc !== "object") return sc;
            const { outputLogPath: _dropLogPath, ...rest } = sc as Record<string, unknown>;
            return { ...rest, output: "" };
          })();

          const status = sc.status as string | undefined;
          const pending = status === "running" || status === "detached";
          if (cfg.backgroundWake !== undefined) {
            if (!jobId) throw new Error("background() requires a job handle from the active bash tool");
            const coldWakeActive = sc.coldWake === true;
            if (cfg.backgroundWake && pending) {
              if (coldWakeActive) this.deps.onJobRegisteredColdWake?.(jobId);
              this.deps.onJobWatchForWakeup?.(jobId, cfg.quiet ? { quiet: true } : undefined);
            } else {
              this.deps.onJobCancelWakeup?.(jobId);
            }
            return safeSc;
          }
          const wrapShell = (kind: "job" | "value" | "lines", value: unknown) => (cfg.envelope ? { kind, value } : value);
          if (pending) {
            if (explicitWaitFor && waitForMs === 0) {
              // Explicit .waitFor(0) returns job handle WITHOUT sealing the cell (SPEC §6.2.2)
              return wrapShell("job", safeSc);
            }
            if (jobId) {
              this.deps.onJobWatchForWakeup?.(jobId, cfg.quiet ? { quiet: true } : undefined);
            }
            if (!explicitWaitFor) {
              // Implicit default observation budget expired -> fail-closed seal + job_pending
              admission.close("wait_for_seal", `job_pending:${jobId ?? "unknown"}`);
              ledger.abandonAllInFlight("implicit waitFor budget expired");
              jobPendingSeal = true;
              sealedWaitForMs = waitForMs;
              await this.deps.vm.sealCurrentCell("wait_for_seal");
              return new Promise<never>(() => {});
            }
            return wrapShell("job", safeSc);
          }

          const stdout = typeof sc.output === "string" ? sc.output : outcome.text;
          if (cfg.mode === "text") return wrapShell("value", stdout.replace(/\r?\n$/, ""));
          if (cfg.mode === "json") {
            let jsonSource = stdout;
            if (sc.truncated) {
              const logPath = typeof sc.outputLogPath === "string" ? sc.outputLogPath : undefined;
              const overLogCap = Boolean(
                sc.logWrapped ||
                  (typeof sc.outputBytes === "number" && sc.outputBytes > MAX_OUTPUT_LOG_BYTES),
              );
              let loadedFullLog = false;
              if (logPath && !overLogCap) {
                try {
                  const st = await stat(logPath);
                  if (st.isFile() && st.size <= MAX_OUTPUT_LOG_BYTES) {
                    jsonSource = await readFile(logPath, "utf8");
                    loadedFullLog = true;
                    if (bashEffectId) {
                      ledger.markTruncationConsumed((e) => e.id === bashEffectId);
                    }
                  }
                } catch {
                  // Fall through to TRUNCATED_OUTPUT if the disk log is missing or unreadable.
                }
              }
              if (!loadedFullLog) {
                const bytesInfo = typeof sc.outputBytes === "number" ? ` (${sc.outputBytes} bytes)` : "";
                const capLabel = overLogCap
                  ? `${Math.round(MAX_OUTPUT_LOG_BYTES / (1024 * 1024))} MiB log cap`
                  : `${Math.round(MAX_JS_OUTPUT_BYTES / (1024 * 1024))} MiB JS cap`;
                const logHint =
                  logPath && !overLogCap
                    ? `full log: ${logPath} (use read.json(${JSON.stringify(logPath)}))`
                    : "redirect to a file and use read.json()";
                throw Object.assign(
                  new Error(
                    `bash .json(): output exceeded the ${capLabel}${bytesInfo} and was truncated; ${logHint}`,
                  ),
                  {
                    code: "TRUNCATED_OUTPUT",
                    toolName: "bash",
                    truncated: true,
                    outputBytes: sc.outputBytes,
                    ...(logPath ? { outputLogPath: logPath } : {}),
                  },
                );
              }
            }
            let parsed: unknown;
            try {
              const cleanJson = jsonSource.startsWith("\uFEFF") ? jsonSource.slice(1) : jsonSource;
              parsed = JSON.parse(cleanJson);
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              throw Object.assign(
                new Error(`bash .json(): invalid JSON output: ${detail}`),
                { code: "INVALID_JSON", toolName: "bash", output: jsonSource, truncated: false },
              );
            }
            const parsedBytes =
              typeof parsed === "string"
                ? Buffer.byteLength(parsed, "utf8")
                : Buffer.byteLength(JSON.stringify(parsed) ?? "", "utf8");
            if (parsedBytes > MAX_JS_OUTPUT_BYTES) {
              const logPath = typeof sc.outputLogPath === "string" ? sc.outputLogPath : undefined;
              const logHint = logPath
                ? `full log: ${logPath} (use read.json(${JSON.stringify(logPath)}))`
                : "redirect to a file and use read.json()";
              throw Object.assign(
                new Error(
                  `bash .json(): parsed value exceeded the ${Math.round(MAX_JS_OUTPUT_BYTES / (1024 * 1024))} MiB JS cap (${parsedBytes} bytes); ${logHint}`,
                ),
                {
                  code: "TRUNCATED_OUTPUT",
                  toolName: "bash",
                  truncated: true,
                  outputBytes: sc.outputBytes,
                  ...(logPath ? { outputLogPath: logPath } : {}),
                },
              );
            }
            return wrapShell("value", parsed);
          }
          if (cfg.mode === "lines") {
            if (cfg.envelope) return wrapShell("lines", stdout);
            if (stdout === "") return [];
            return stdout.replace(/\r?\n$/, "").split(/\r?\n/);
          }
          if (cfg.quiet && sc && typeof sc === "object") {
            return safeSc;
          }
          return sc;
        }

        case "jobs": {
          const opts = (args[0] && typeof args[0] === "object" ? args[0] : undefined) as
            | { running?: boolean; status?: string }
            | undefined;
          const ids = this.deps.jobManager.scanReceipts();
          const snaps = await Promise.all(
            ids.map((id) => this.deps.jobManager.status(id, this.deps.branchId, this.deps.branchAncestorIds)),
          );
          const filtered = snaps.filter((s) => {
            if (opts?.running === true) return s.status === "running" || s.status === "starting";
            if (opts?.running === false) return s.status !== "running" && s.status !== "starting";
            if (typeof opts?.status === "string" && opts.status) return s.status === opts.status;
            return true;
          });
          return filtered.map((s) => compactJobSnapshot(s));
        }

        case "job_status":
        case "job": {
          const jobId = String(args[0] ?? "");
          const snap = await this.deps.jobManager.status(jobId, this.deps.branchId, this.deps.branchAncestorIds);
          if (snap.status === "exited" || snap.status === "killed") {
            this.deps.onJobCancelWakeup?.(jobId);
          }
          return compactJobSnapshot(snap);
        }

        case "job_wait_for": {
          checkAdmission("job_wait_for", "job_wait_for");
          const jobId = String(args[0] ?? "");
          let ms: number;
          if (args[1] === undefined) {
            ms = defaultWaitForMs;
          } else if (typeof args[1] !== "number" || !Number.isFinite(args[1]) || args[1] < 0 || args[1] > 2_147_483_647) {
            throw Object.assign(
              new TypeError("handle.waitFor(ms?) requires a finite number from 0 to 2147483647"),
              { code: "INVALID_OPTION", toolName: "bash" },
            );
          } else {
            ms = Math.trunc(args[1]);
          }
          // Only shorten guest observations. The background watcher must still wait for the real exit.
          const skipWait = ms > 5_000 && this.deps.isJobWakeupRegistered?.(jobId);
          if (skipWait) ms = 0;
          if (args[1] !== undefined && ms > 0) {
            this.deps.vm.extendDefaultWallTimeout?.(ms + 15_000);
          }
          const waitSeg = currentSegment();
          const waitRes = await this.deps.jobManager.waitFor(
            jobId,
            ms,
            signal,
            this.deps.branchId,
            this.deps.branchAncestorIds,
          );
          const quietJob = isQuietJob(jobId);
          const ownedByBranch = this.deps.jobManager.isJobOwnedByBranch(
            jobId,
            this.deps.branchId,
            this.deps.branchAncestorIds,
          );
          if (waitRes.outcome !== "finished") {
            if (skipWait && waitRes.outcome === "pending" && ownedByBranch) {
              skippedWaits[waitSeg].add(jobId);
            } else if (ownedByBranch) {
              this.deps.onJobWatchForWakeup?.(jobId, quietJob ? { quiet: true } : undefined);
            }
          } else {
            if (ownedByBranch) {
              this.deps.onJobCancelWakeup?.(jobId);
            }
            const receipt = waitRes.receipt;
            const effectiveLogWrapped = Boolean(
              receipt?.logWrapped ||
                (typeof receipt?.outputBytes === "number" && receipt.outputBytes > MAX_OUTPUT_LOG_BYTES),
            );
            const waitTruncation: EffectTruncationInfo | undefined =
              receipt?.truncated === true
                ? buildBashTruncationInfo(
                    quietJob,
                    typeof receipt.outputBytes === "number" ? receipt.outputBytes : undefined,
                    typeof waitRes.outputLogPath === "string" ? waitRes.outputLogPath : undefined,
                    effectiveLogWrapped,
                  )
                : undefined;
            if (waitRes.status === "killed" || waitTruncation) {
              const eff = startLedgerInSeg(
                { toolName: "bash", op: "job_wait_for", jobId, ...(callLoc ? { location: callLoc } : {}) },
                waitSeg,
              );
              ledger.finish(eff, {
                status: waitRes.status === "killed" ? "killed" : "ok",
                jobId,
                detail: quietJob
                  ? waitRes.status === "killed"
                    ? "(quiet, killed)"
                    : "(quiet)"
                  : `job ${jobId} ${waitRes.status}`,
                ...(waitTruncation ? { truncation: waitTruncation } : {}),
              });
            }
          }
          if (quietJob) {
            // Preserve handle.waitFor() readability of captured tail without leaking outputLogPath or path-bearing markers.
            const { outputLogPath: _dropLogPath, tail: rawTail, output: _dropMiddle, ...rest } = waitRes;
            return compactJobSnapshot({
              ...rest,
              ...(rawTail !== undefined ? { output: rawTail } : {}),
            });
          }
          if (waitRes.output !== undefined) {
            const { tail: _dupTail, ...rest } = waitRes;
            return compactJobSnapshot(rest);
          }
          return compactJobSnapshot(waitRes);
        }

        case "job_tail": {
          checkAdmission("job_tail", "job_tail");
          const jobId = String(args[0] ?? "");
          const opts = (args[1] as { bytes?: number; lines?: number } | undefined) ?? {};
          return this.deps.jobManager.tail(jobId, {
            ...opts,
            branchId: this.deps.branchId,
            branchAncestorIds: this.deps.branchAncestorIds,
          });
        }

        case "job_kill": {
          checkAdmission("job_kill", "job_kill");
          const jobId = String(args[0] ?? "");
          const eff = ledger.start({ toolName: "bash", op: "job_kill", jobId, ...(callLoc ? { location: callLoc } : {}) });
          try {
            const { receipt: res, disposition } = await this.deps.jobManager.killWithDisposition(
              jobId,
              this.deps.branchId,
              this.deps.branchAncestorIds,
            );
            this.deps.onJobCancelWakeup?.(jobId);
            const actuallyKilled = disposition === "killed";
            const alreadyExited = disposition === "already_terminal";
            const terminalState = res.killedBy || res.signal ? "killed" : "exited";
            ledger.finish(eff, {
              status: actuallyKilled ? "killed" : "ok",
              jobId,
              detail: actuallyKilled
                ? `killed job ${jobId}`
                : `job ${jobId} already ${terminalState} (code ${res.exitCode ?? "signal"})`,
            });
            return {
              jobId: res.jobId,
              commandSummary: res.commandSummary,
              state: terminalState,
              exitCode: res.exitCode,
              signal: res.signal ?? null,
              killedBy: res.killedBy ?? null,
              elapsedMs: res.elapsedMs,
              reachable: false,
              killed: actuallyKilled,
              alreadyExited,
              receipt: {
                startedAt: res.startedAt,
                finishedAt: res.finishedAt,
                adoptions: res.adoptions,
              },
            };
          } catch (err) {
            ledger.finish(eff, {
              status: "failed",
              jobId,
              detail: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        }

        case "job_adopt": {
          checkAdmission("job_adopt", "job_adopt");
          const adoptSeg = currentSegment();
          const jobId = String(args[0] ?? "");
          const reason = typeof args[1] === "string" && args[1].trim() ? args[1] : "explicit adopt";
          const adoptRes = await this.deps.jobManager.adopt(jobId, this.deps.branchId, reason);
          this.deps.onJobAdopted?.(jobId);
          if (adoptSeg === "post") recordPostBarrierJob(jobId);
          return adoptRes;
        }

        // ---- Search & Data Plane Helpers ----
        case "grep": {
          const raw = args[0] && typeof args[0] === "object" ? { ...(args[0] as Record<string, unknown>) } : {};
          const explicitPlainText = raw.structured === false;
          const wantStructured = !explicitPlainText;
          const ctxRaw = typeof raw.context === "number" ? raw.context : (typeof raw.context === "string" && raw.context.trim() !== "" ? Number(raw.context) : 0);
          const hasContext = Number.isFinite(ctxRaw) && Math.floor(ctxRaw) >= 1;
          const includeRaw = raw.includeRaw !== undefined ? Boolean(raw.includeRaw) : (wantStructured && hasContext);
          if ("structured" in raw) delete raw.structured;
          if ("includeRaw" in raw) delete raw.includeRaw;
          if ("literal" in raw && "regex" in raw && Boolean(raw.literal) === Boolean(raw.regex)) {
            throw Object.assign(
              new Error(`grep(): conflicting options literal=${Boolean(raw.literal)} and regex=${Boolean(raw.regex)}`),
              { code: "INVALID_OPTION", toolName: "grep" },
            );
          }
          if ("ignoreCase" in raw && "caseSensitive" in raw && Boolean(raw.ignoreCase) === Boolean(raw.caseSensitive)) {
            throw Object.assign(
              new Error(`grep(): conflicting options ignoreCase=${Boolean(raw.ignoreCase)} and caseSensitive=${Boolean(raw.caseSensitive)}`),
              { code: "INVALID_OPTION", toolName: "grep" },
            );
          }
          const requestedGlob = typeof raw.glob === "string" && raw.glob.trim() ? raw.glob.trim() : undefined;
          const schema = this.deps.nestedTools.getToolSchema("grep");
          const paramsSchema =
            schema && typeof schema === "object"
              ? "parameters" in schema && schema.parameters && typeof schema.parameters === "object"
                ? (schema.parameters as Record<string, unknown>)
                : (schema as Record<string, unknown>)
              : undefined;
          const props =
            paramsSchema &&
            "properties" in paramsSchema &&
            paramsSchema.properties &&
            typeof paramsSchema.properties === "object"
              ? (paramsSchema.properties as Record<string, unknown>)
              : undefined;
          const isFff = props && "regex" in props && "caseSensitive" in props && !("literal" in props);
          const exactFile = isFff ? concreteSearchFile(raw.path, this.deps.cwd) : undefined;
          const localCursor = isFff && typeof raw.cursor === "string" && raw.cursor.startsWith("codemode-file:");
          if (localCursor && (!exactFile || typeof raw.pattern !== "string")) throw new Error(exactGrepCursorError);
          if (typeof raw.path === "string") {
            const p = raw.path.trim();
            const checkPath = !isFff && p.startsWith("@") ? p.slice(1) : p;
            const isConcretePath = checkPath.length > 0 && !checkPath.startsWith("!") && !/[*?[{,\s]/.test(checkPath) && (checkPath.includes("/") || checkPath.startsWith(".") || checkPath.startsWith("~"));
            if (isConcretePath && !existsSync(resolvePath(checkPath))) {
              throw Object.assign(new Error(`Path not found: ${p}`), { code: "ENOENT", toolName: "grep" });
            }
          }
          const exactArgs = exactFile ? { ...raw } : undefined;
          let bridgedGlob = false;
          let bridgedEffectiveGlob: string | undefined;
          if (props) {
            // Bridge literal <-> regex, ignoreCase <-> caseSensitive, and glob -> path transparently
            // so both Pi built-in grep and opensec-pi-fff grep honor the caller's intent.
            if ("literal" in raw && !("literal" in props) && "regex" in props && !("regex" in raw)) {
              raw.regex = !Boolean(raw.literal);
              delete raw.literal;
            } else if ("regex" in raw && !("regex" in props) && "literal" in props && !("literal" in raw)) {
              raw.literal = !Boolean(raw.regex);
              delete raw.regex;
            }
            if ("ignoreCase" in raw && !("ignoreCase" in props) && "caseSensitive" in props && !("caseSensitive" in raw)) {
              raw.caseSensitive = !Boolean(raw.ignoreCase);
              delete raw.ignoreCase;
            } else if ("caseSensitive" in raw && !("caseSensitive" in props) && "ignoreCase" in props && !("ignoreCase" in raw)) {
              raw.ignoreCase = !Boolean(raw.caseSensitive);
              delete raw.caseSensitive;
            }
            if (isFff && typeof raw.pattern === "string") {
              if (raw.regex === true && !exactFile) {
                const syntaxErr = await validateRustRegex(raw.pattern, signal);
                if (syntaxErr) {
                  throw Object.assign(
                    new Error(`grep(): invalid regex ${JSON.stringify(raw.pattern)}: ${syntaxErr}`),
                    { code: "INVALID_REGEX", toolName: "grep" },
                  );
                }
              }
              // opensec-pi-fff treats caseSensitive: false as smart-case (uppercase letters force
              // case-sensitive matching). Honor explicit case-insensitivity without overriding the
              // backend's auto/audit mode when neither literal nor regex was explicitly requested.
              const explicitIgnoreCase = raw.caseSensitive === false;
              if (explicitIgnoreCase) {
                const prependCaseInsensitive = (pat: string): string =>
                  pat.startsWith("(?i)") ? pat : `(?i)${pat}`;
                if (raw.regex === false) {
                  raw.pattern = raw.pattern.toLowerCase();
                } else if (raw.regex === true) {
                  raw.pattern = prependCaseInsensitive(raw.pattern);
                } else if (raw.pattern !== raw.pattern.toLowerCase()) {
                  // Lowercase unescaped uppercase ASCII so FFF smart-case stays case-insensitive
                  // while preserving backend auto/audit literal-vs-regex detection.
                  raw.pattern = raw.pattern.replace(/\\.|([A-Z])/g, (m, upper) =>
                    upper ? upper.toLowerCase() : m,
                  );
                }
              }
            }
            if ("glob" in raw && !("glob" in props) && "path" in props) {
              bridgedGlob = true;
              const globStr = requestedGlob ?? "";
              if (globStr && !exactFile) {
                const cleanGlob = globStr.replace(/^\.?\//, "");
                const existingPath = typeof raw.path === "string" ? raw.path.trim() : "";
                if (!existingPath) {
                  raw.path = globStr;
                  bridgedEffectiveGlob = cleanGlob;
                } else {
                  const base = existingPath.replace(/\/+$/, "");
                  // Unify search root relative to cwd when existingPath resolves inside cwd
                  // (including equivalent absolute or symlinked paths), so FFF bridging and
                  // post-filtering evaluate glob against the exact same path base (A87).
                  let relBase: string | null = null;
                  if (isAbsolute(base) || base.startsWith("~") || base.startsWith("..")) {
                    const resolvedBase = resolvePath(base);
                    let rel = relative(this.deps.cwd, resolvedBase);
                    if (rel.startsWith("..") || isAbsolute(rel)) {
                      try {
                        rel = relative(realpathSync(this.deps.cwd), realpathSync(resolvedBase));
                      } catch {
                        // keep lexical relative check
                      }
                    }
                    if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
                      relBase = rel.split(sep).join("/").replace(/^\.\/?/, "").replace(/\/+$/, "");
                    }
                  } else {
                    relBase = base.replace(/^\.\/?/, "").replace(/\/+$/, "");
                  }
                  raw.path = cleanGlob.includes("/") ? `${base}/${cleanGlob}` : `${base}/**/${cleanGlob}`;
                  if (relBase !== null) {
                    bridgedEffectiveGlob = relBase
                      ? (cleanGlob.includes("/") ? `${relBase}/${cleanGlob}` : `${relBase}/**/${cleanGlob}`)
                      : cleanGlob;
                  } else {
                    bridgedEffectiveGlob = undefined;
                  }
                }
              }
              delete raw.glob;
            }
          }
          const requestedGrepCursor = typeof raw.cursor === "string" && raw.cursor.trim() ? raw.cursor.trim() : undefined;
          // Local paging tokens are not meaningful to FFF's index cursor cache.
          if (localCursor) delete raw.cursor;
          const grepSeg = currentSegment();
          let grepEffectId: string | undefined;
          const outcome = await runNestedToolAtCall("grep", "grep", raw, undefined, undefined, {
            segmentOverride: grepSeg,
            onEffectId: (id) => {
              grepEffectId = id;
            },
          });
          const grepDetected = detectGrepOutcomeTruncation(outcome);
          const grepUpstreamTruncated = grepDetected.isTruncated;
          const grepReason = grepDetected.reason;
          const trackGrepReturn = <T>(
            val: T,
            truncatedOverride?: boolean,
            cursorOverride?: string,
            isExactLocal = false,
          ): unknown => {
            const effectiveCursor = isExactLocal ? cursorOverride : (cursorOverride ?? grepDetected.rawCursor);
            const isTrunc = truncatedOverride ?? (grepUpstreamTruncated || Boolean(effectiveCursor));
            if (requestedGrepCursor && grepEffectId) {
              consumeMatchingContinuations(grepEffectId, "grep", grepSeg, raw, requestedGrepCursor);
            }
            if (grepEffectId) {
              if (isTrunc || Boolean(effectiveCursor)) {
                const effectiveReason = isExactLocal ? undefined : grepReason;
                const effectiveUnconsumableReason = isExactLocal ? undefined : grepDetected.unconsumableReason;
                ledger.setTruncation(grepEffectId, {
                  ...(effectiveCursor ? { cursor: effectiveCursor } : {}),
                  ...(effectiveReason ? { reason: effectiveReason } : {}),
                });
                recordTruncationContinuation(grepEffectId, "grep", grepSeg, raw, {
                  rawCursor: effectiveCursor,
                  ...(effectiveUnconsumableReason ? { unconsumableReason: effectiveUnconsumableReason } : {}),
                });
              } else {
                ledger.setTruncation(grepEffectId, undefined);
                truncationContinuations.delete(grepEffectId);
              }
            }
            if (typeof val === "string") {
              recordSearchOutput(grepSeg, val, isTrunc);
              return val;
            }
            if (val && typeof val === "object") {
              return { __cm_search_meta__: true, value: val, truncated: isTrunc };
            }
            return val;
          };
          if (exactFile && exactArgs && typeof exactArgs.pattern === "string") {
            if (!fileMatchesSearchFilters(exactFile, this.deps.cwd, requestedGlob, exactArgs.exclude)) {
              if (localCursor) throw new Error(exactGrepCursorError);
              return trackGrepReturn(
                wantStructured ? { matches: [], truncated: false, ...(includeRaw ? { raw: "No matches found" } : {}) } : "No matches found",
                false,
                undefined,
                true,
              );
            }
            const pattern = exactArgs.pattern;
            const literal = typeof exactArgs.literal === "boolean" ? exactArgs.literal
              : typeof exactArgs.regex === "boolean" ? !exactArgs.regex
              : outcome.details?.mode === "plain" || (outcome.details?.mode !== "regex" && !/[.*+?^${}()|[\]\\]/.test(pattern));
            const ignoreCase = typeof exactArgs.ignoreCase === "boolean" ? exactArgs.ignoreCase
              : typeof exactArgs.caseSensitive === "boolean" ? !exactArgs.caseSensitive
              : outcome.details?.caseSensitive !== true && pattern === pattern.toLowerCase();
            const content = await readSearchText(exactFile);
            checkAdmission("grep", "grep");
            const { raw: exactText, ...exact } = await grepAuthorizedFile(searchResultPath(exactFile, this.deps.cwd), content, {
              pattern, literal, ignoreCase, cursor: exactArgs.cursor,
              limit: Math.max(1, Math.min(50, Math.floor(Number(exactArgs.limit ?? 20)))),
              context: Math.max(0, Math.min(20, Math.floor(Number(exactArgs.context ?? 0)))),
            }, signal);
            return trackGrepReturn(
              wantStructured ? { ...exact, ...(includeRaw ? { raw: exactText } : {}) } : exactText,
              exact.truncated,
              exact.cursor,
              true,
            );
          }
          if (wantStructured && outcome.structuredContent !== undefined && !(bridgedGlob && requestedGlob)) {
            return trackGrepReturn(outcome.structuredContent);
          }
          const external = isFff ? externalFffScope(raw.path, this.deps.cwd) : undefined;
          const collisions = new Map<string, string>();
          const parsed = wantStructured || (bridgedGlob && requestedGlob)
            ? parseStructuredGrepOutput(outcome.text, {
              includeRaw,
              preserveFffHeader: Boolean(external),
              fffCwd: isFff && !external ? this.deps.cwd : undefined,
              collisions,
            }) : null;
          const lineCache = new Map<string, string[] | null>();
          if (parsed && collisions.size) {
            // FFF can merge adjacent hits with identical display headers. Resolve
            // each hit, not the whole group, before applying a filename filter.
            for (const m of [...parsed.matches, ...(parsed.suggestions ?? [])]) {
              const other = collisions.get(m.file);
              if (!other) continue;
              const candidates = [m.file, other];
              for (const path of candidates) {
                if (!lineCache.has(path)) lineCache.set(path, (await readSearchText(resolvePath(path))).split(/\r?\n/));
              }
              const verified = candidates.filter(path => {
                const source = lineCache.get(path)?.[m.line - 1];
                return source !== undefined && matchesFffGrepPreview(source, m.text);
              });
              if (verified.length !== 1) {
                throw new Error(`Cannot unambiguously resolve FFF hit ${JSON.stringify(m.file)} at line ${m.line}; search the files individually`);
              }
              m.file = verified[0]!;
            }
          }
          if (parsed && external) {
            const rebaseList = <T extends { file: string }>(items: T[]): T[] => {
              const kept: T[] = [];
              for (const item of items) {
                const resolved = external(item.file);
                if (resolved !== null) {
                  item.file = resolved;
                  kept.push(item);
                }
              }
              return kept;
            };
            parsed.matches = rebaseList(parsed.matches);
            if (parsed.suggestions) {
              parsed.suggestions = rebaseList(parsed.suggestions);
              if (parsed.suggestions.length === 0) delete parsed.suggestions;
            }
            if (parsed.raw !== undefined) {
              parsed.raw = rebaseExternalFffGrepText(parsed.raw, external, { keepOriginalHeader: true });
            }
          }
          if (parsed && bridgedGlob && requestedGlob && !external) {
            const globRe = compileGlobPattern(bridgedEffectiveGlob ?? requestedGlob);
            parsed.matches = parsed.matches.filter((m) => globRe.test(m.file));
            if (parsed.suggestions) {
              parsed.suggestions = parsed.suggestions.filter((m) => globRe.test(m.file));
              if (parsed.suggestions.length === 0) delete parsed.suggestions;
            }
            if (!wantStructured) {
              const bridgedTrunc = parsed.truncated || grepUpstreamTruncated;
              if (parsed.matches.length === 0) return trackGrepReturn("No matches found", bridgedTrunc, parsed.cursor);
              const hasSplitCollision = [...collisions.entries()].some(
                ([rawName, strippedName]) => globRe.test(rawName) !== globRe.test(strippedName),
              );
              const requestedContext = Math.max(0, Math.min(20, Math.floor(Number(raw.context ?? 0))));
              if (hasSplitCollision && requestedContext > 0) {
                for (const m of parsed.matches) {
                  if (!lineCache.has(m.file)) {
                    try {
                      lineCache.set(m.file, (await readSearchText(resolvePath(m.file))).split(/\r?\n/));
                    } catch {
                      lineCache.set(m.file, null);
                    }
                  }
                }
              }
              const filteredPlainText = hasSplitCollision
                ? formatFilteredGrepText(parsed.matches, parsed.cursor, {
                    context: requestedContext,
                    getFileLines: (f) => lineCache.get(f) ?? null,
                  })
                : filterPlainTextGrepOutput(outcome.text, globRe, {
                    fffCwd: isFff ? this.deps.cwd : undefined,
                    cursor: parsed.cursor,
                  });
              return trackGrepReturn(filteredPlainText, bridgedTrunc, parsed.cursor);
            }
          }
          if (wantStructured && parsed) {
            // Hydrate exact verbatim source lines from disk so leading indentation trimmed by FFF is restored
            // and structured matches can be passed directly into edit().
            if (parsed.matches.length > 0) {
              let builtinSearchBase: string | undefined;
              let builtinExactFile: string | undefined;
              if (!isFff && !external) {
                const normalizedTarget = typeof raw.path === "string"
                  ? raw.path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "")
                  : "";
                const searchTarget = normalizedTarget.trim() ? resolvePath(normalizedTarget) : this.deps.cwd;
                try {
                  if ((await stat(searchTarget)).isDirectory()) {
                    builtinSearchBase = searchTarget;
                  } else {
                    builtinExactFile = searchTarget;
                  }
                } catch {
                  builtinSearchBase = this.deps.cwd;
                }
              }
              for (const m of parsed.matches) {
                if (!lineCache.has(m.file)) {
                  if (external) {
                    lineCache.set(m.file, (await readSearchText(m.file)).split(/\r?\n/));
                  } else try {
                    const absFile = builtinExactFile
                      ? await resolvePathSymlinkSafe(builtinExactFile, this.deps.cwd)
                      : await resolvePathSymlinkSafe(m.file, builtinSearchBase ?? this.deps.cwd);
                    const textBytes = await readFile(absFile);
                    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(textBytes);
                    lineCache.set(m.file, decoded.split(/\r?\n/));
                  } catch {
                    lineCache.set(m.file, null);
                  }
                }
                const fileLines = lineCache.get(m.file);
                if (fileLines && m.line >= 1 && m.line <= fileLines.length) {
                  const exactLine = fileLines[m.line - 1]!;
                  if (exactLine.trim() === m.text.trim() || (isFff && matchesFffGrepPreview(exactLine, m.text))) {
                    m.text = exactLine;
                  }
                }
              }
            }
            return trackGrepReturn(parsed, parsed.truncated || grepUpstreamTruncated, parsed.cursor);
          }
          if (!explicitPlainText && outcome.structuredContent !== undefined) return trackGrepReturn(outcome.structuredContent);
          return trackGrepReturn(external ? rebaseExternalFffGrepText(outcome.text, external) : outcome.text);
        }

        case "find":
        case "ffind": {
          const isFfindCall = op === "ffind";
          const raw = args[0] && typeof args[0] === "object" ? { ...(args[0] as Record<string, unknown>) } : {};
          const wantPaths = args[1] === true;
          const explicitPlainText = !wantPaths && raw.structured === false;
          const wantStructured = !wantPaths && !explicitPlainText;
          const includeRaw = Boolean(raw.includeRaw);
          if ("structured" in raw) delete raw.structured;
          if ("includeRaw" in raw) delete raw.includeRaw;
          const snap = liveCatalog();
          const target = isFfindCall
            ? (snap.callable.some((t) => t.name === "ffind")
                ? "ffind"
                : snap.callable.some((t) => t.name === "find")
                  ? "find"
                  : "ffind")
            : "find";
          const findSchema = this.deps.nestedTools.getToolSchema(target);
          const findProps = (findSchema?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
          const isBuiltinFindBackend = Boolean(
            findSchema?.isBuiltinFind || (findProps && !("cursor" in findProps) && !("exclude" in findProps)),
          );
          if (isBuiltinFindBackend) {
            if (typeof raw.glob === "string" && raw.glob.trim()) {
              if (!findProps || !("glob" in findProps)) {
                if (typeof raw.pattern !== "string" || !raw.pattern.trim()) {
                  raw.pattern = raw.glob.trim();
                }
                delete raw.glob;
              }
            }
          } else {
            // FFF accepts glob path constraints in `path`; keep the path-glob rewrite scoped to FFF backends.
            if (typeof raw.glob === "string" && raw.glob.trim()) {
              const g = raw.glob.trim();
              const base =
                typeof raw.path === "string" && raw.path.trim()
                  ? raw.path.trim().replace(/\/+$/, "").replace(/\/\*\*$/, "")
                  : "";
              raw.path = base ? `${base}/**/${g}` : `**/${g}`;
              delete raw.glob;
            }
            const pat = typeof raw.pattern === "string" ? raw.pattern.trim() : "";
            if ((pat === "*" || /^\*\.[A-Za-z0-9._-]+$/.test(pat)) && typeof raw.path === "string" && raw.path.trim()) {
              const p = raw.path.trim().replace(/\/+$/, "");
              const base = p.endsWith("/**") ? p.slice(0, -3) : p;
              if (!base.includes("*")) {
                raw.path = pat === "*" ? `${base}/**` : `${base}/**/${pat}`;
                raw.pattern = "";
              }
            }
          }
          if (typeof raw.path === "string") {
            const p = raw.path.trim();
            const isConcretePath = p.length > 0 && !p.startsWith("!") && !/[*?[{,\s]/.test(p) && (p.includes("/") || p.startsWith(".") || p.startsWith("~"));
            if (isConcretePath && !existsSync(resolvePath(p))) {
              throw Object.assign(new Error(`Path not found: ${p}`), { code: "ENOENT", toolName: op });
            }
          }
          const requestedFindCursor = typeof raw.cursor === "string" && raw.cursor.trim() ? raw.cursor.trim() : undefined;
          const findSeg = currentSegment();
          let findEffectId: string | undefined;
          const outcome = await runNestedToolAtCall(target, op, raw, undefined, undefined, {
            segmentOverride: findSeg,
            onEffectId: (id) => {
              findEffectId = id;
            },
          });
          const finalized = await finalizeFind(target, raw, outcome, { wantPaths, wantStructured, includeRaw, explicitPlainText });
          const findDetected = detectFindOutcomeTruncation(outcome);
          const structuredFindMeta =
            wantStructured && finalized && typeof finalized === "object"
              ? (finalized as { truncated?: unknown; cursor?: unknown })
              : undefined;
          const findUpstreamTruncated = Boolean(findDetected.isTruncated || structuredFindMeta?.truncated === true);
          if (requestedFindCursor && findEffectId) {
            consumeMatchingContinuations(findEffectId, target, findSeg, raw, requestedFindCursor);
          }
          if (findEffectId) {
            if (findUpstreamTruncated) {
              const findCursor =
                (typeof structuredFindMeta?.cursor === "string" && structuredFindMeta.cursor.trim()
                  ? structuredFindMeta.cursor.trim()
                  : undefined) ?? findDetected.rawCursor;
              const findReason = findDetected.info?.reason;
              ledger.setTruncation(findEffectId, {
                ...(findCursor ? { cursor: findCursor } : {}),
                ...(findReason ? { reason: findReason } : {}),
              });
              recordTruncationContinuation(findEffectId, target, findSeg, raw, { rawCursor: findCursor });
            } else {
              ledger.setTruncation(findEffectId, undefined);
              truncationContinuations.delete(findEffectId);
            }
          }
          if (typeof finalized === "string") {
            recordSearchOutput(findSeg, finalized, findUpstreamTruncated);
            return finalized;
          }
          if (finalized && typeof finalized === "object") {
            return { __cm_search_meta__: true, value: finalized, truncated: findUpstreamTruncated };
          }
          return finalized;
        }

        case "image": {
          checkAdmission("image", "image");
          const item = args[0];
          const eff = ledger.start({ toolName: "image", op: "image", ...(callLoc ? { location: callLoc } : {}) });
          const failImage = (detail: string, msg: string): never => {
            ledger.finish(eff, { status: "failed", detail });
            throw Object.assign(new Error(msg), { code: "INVALID_IMAGE", toolName: "image" });
          };
          let rawMime = "";
          let rawData = "";
          if (typeof item === "string" && item.startsWith("data:")) {
            const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(item);
            if (!m) {
              failImage("invalid data URL", "image() data URL must be base64-encoded (data:image/<type>;base64,<data>)");
            }
            rawMime = m![1]!.trim().toLowerCase();
            rawData = m![2]!;
          } else if (item && typeof item === "object" && "data" in item && "mimeType" in item) {
            const rec = item as { data: unknown; mimeType: unknown };
            if (typeof rec.mimeType !== "string" || typeof rec.data !== "string") {
              failImage("invalid image block", "image() block requires string mimeType and base64 data");
            }
            rawMime = (rec.mimeType as string).trim().toLowerCase();
            rawData = rec.data as string;
          } else {
            failImage("invalid image argument", "image() expects a base64 data URL or { data, mimeType } block (use await read(path) for local image files)");
          }
          const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
          if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType)) {
            failImage(
              `unsupported mimeType ${mimeType}`,
              `image() unsupported MIME type "${rawMime}" (supported: image/png, image/jpeg, image/gif, image/webp)`,
            );
          }
          const cleanB64 = rawData.replace(/\s+/g, "");
          if (!cleanB64 || cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
            failImage("invalid base64", "image() data is not valid base64");
          }
          const buf = Buffer.from(cleanB64, "base64");
          if (!validateImageStructure(mimeType, buf)) {
            failImage(
              `invalid or truncated ${mimeType} payload`,
              `image() decoded bytes are not a valid complete ${mimeType} image (refusing to attach corrupt or truncated image data)`,
            );
          }
          images.push({ mimeType, data: cleanB64, seg: currentSegment() });
          ledger.finish(eff, { status: "ok", detail: `attached ${mimeType}` });
          return { attached: true, mimeType };
        }

        case "table":
          return formatTable(args[0], args[1] != null && typeof args[1] === "object" ? (args[1] as Record<string, unknown>) : undefined);
        case "diff":
          return formatUnifiedDiff(
            String(args[0] ?? ""),
            String(args[1] ?? ""),
            args[2] != null && typeof args[2] === "object" ? (args[2] as Record<string, unknown>) : undefined,
          );

        case "store": {
          checkAdmission("store", "store");
          const key = String(args[0] ?? "");
          const eff = ledger.start({ toolName: "store", op: "store", ...(callLoc ? { location: callLoc } : {}) });
          this.deps.sessionKvStore.set(key, args[1]);
          ledger.finish(eff, { status: "ok", detail: `set key ${key}` });
          return { stored: key };
        }
        case "store_json": {
          checkAdmission("store", "store");
          const key = String(args[0] ?? "");
          const rawJson = String(args[1] ?? "");
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawJson);
          } catch (err) {
            throw Object.assign(
              new Error(`store(${JSON.stringify(key)}): value must be JSON-serializable (${err instanceof Error ? err.message : String(err)})`),
              { code: "UNSERIALIZABLE", toolName: "store" },
            );
          }
          const eff = ledger.start({ toolName: "store", op: "store", ...(callLoc ? { location: callLoc } : {}) });
          this.deps.sessionKvStore.set(key, parsed);
          ledger.finish(eff, { status: "ok", detail: `set key ${key}` });
          return { stored: key };
        }
        case "page_read": {
          if (!this.deps.pageStore) throw Object.assign(new Error("Page store unavailable"), { code: "UNAVAILABLE", toolName: "page" });
          const vis =
            this.deps.getVisiblePageContext?.(
              barrierState
                ? {
                    targetId: barrierState.targetId,
                    handedOffPageIds: barrierState.handedOffPageIds,
                    prePageIds: barrierState.prePageIds,
                  }
                : undefined,
            ) ?? { visibleEntryIds: null, hiddenIds: new Set<string>() };
          const pageSeg = currentSegment();
          const pageIdArg = String(args[0] ?? "");
          const pageOpts = args[1] as PageReadOpts | undefined;
          const eff = startLedgerInSeg(
            { toolName: "page", op: "page_read", ...(callLoc ? { location: callLoc } : {}) },
            pageSeg,
          );
          let res: PageReadResult;
          try {
            res = this.deps.pageStore.read(
              pageIdArg,
              pageOpts,
              vis.visibleEntryIds,
              vis.hiddenIds,
              vis.handedOffPageIds,
              toolCallId,
            );
          } catch (err) {
            ledger.finish(eff, { status: "failed", detail: err instanceof Error ? err.message : String(err) });
            throw err;
          }
          const rawDetectedPageTrunc = detectTruncationFromRecord(res as unknown as Record<string, unknown>);
          const grepLimitReason =
            res.truncated && pageOpts?.grep !== undefined
              ? "grep 16 MiB physical ceiling reached"
              : undefined;
          const detectedPageTrunc = rawDetectedPageTrunc
            ? {
                ...rawDetectedPageTrunc,
                info: {
                  ...rawDetectedPageTrunc.info,
                  ...(grepLimitReason && !rawDetectedPageTrunc.info.reason ? { reason: grepLimitReason } : {}),
                },
              }
            : undefined;
          const pageArgsForCont: Record<string, unknown> = {
            id: res.id,
            ...(pageOpts ?? {}),
          };
          ledger.finish(eff, {
            status: "ok",
            detail: `page ${res.ref}`,
            ...(detectedPageTrunc ? { truncation: detectedPageTrunc.info } : {}),
          });
          recordTruncationContinuation(eff, "page", pageSeg, pageArgsForCont, detectedPageTrunc);
          const isFullPageRead =
            !res.truncated &&
            (pageOpts?.json === true ||
              (pageOpts?.grep === undefined &&
                (pageOpts?.offset === undefined || pageOpts.offset === 1) &&
                (pageOpts?.charOffset === undefined || pageOpts.charOffset === 0)));
          if (isFullPageRead) {
            const targetKey = `id=${res.id}`;
            const fullMatchedIds = new Set<string>();
            for (const [prevId, ident] of truncationContinuations.entries()) {
              if (prevId !== eff && ident.seg === pageSeg && ident.toolName === "page" && ident.targetKey === targetKey) {
                fullMatchedIds.add(prevId);
              }
            }
            for (const entry of ledger.snapshot()) {
              if (
                entry.id !== eff &&
                ledgerSegmentById.get(entry.id) === pageSeg &&
                entry.toolName === "page" &&
                entry.detail === `page ${res.ref}` &&
                entry.truncation &&
                !entry.truncation.consumed
              ) {
                fullMatchedIds.add(entry.id);
              }
            }
            if (fullMatchedIds.size > 0) {
              ledger.markTruncationConsumed((e) => fullMatchedIds.has(e.id));
              for (const id of fullMatchedIds) truncationContinuations.delete(id);
            }
          } else {
            consumeMatchingContinuations(eff, "page", pageSeg, pageArgsForCont);
          }
          return res;
        }
        case "page_put": {
          checkAdmission("page", "page.put");
          if (!this.deps.pageStore) throw Object.assign(new Error("Page store unavailable"), { code: "UNAVAILABLE", toolName: "page" });
          const pageSeg = currentSegment();
          const meta: PageMeta = this.deps.pageStore.put(args[0], {
            label: typeof args[1] === "string" ? args[1] : undefined,
            sourceCallId: pageSeg === "post" ? `${toolCallId}:post` : toolCallId,
          });
          createdPageIds.add(meta.id);
          return meta;
        }
        case "page_list": {
          if (!this.deps.pageStore) return [];
          const vis =
            this.deps.getVisiblePageContext?.(
              barrierState
                ? {
                    targetId: barrierState.targetId,
                    handedOffPageIds: barrierState.handedOffPageIds,
                    prePageIds: barrierState.prePageIds,
                  }
                : undefined,
            ) ?? { visibleEntryIds: null, hiddenIds: new Set<string>() };
          return this.deps.pageStore.list(vis.visibleEntryIds, vis.hiddenIds, vis.handedOffPageIds, toolCallId);
        }
        case "page_pin": {
          checkAdmission("page", "page.pin");
          if (!this.deps.pageStore) throw Object.assign(new Error("Page store unavailable"), { code: "UNAVAILABLE", toolName: "page" });
          const vis =
            this.deps.getVisiblePageContext?.(
              barrierState
                ? {
                    targetId: barrierState.targetId,
                    handedOffPageIds: barrierState.handedOffPageIds,
                    prePageIds: barrierState.prePageIds,
                  }
                : undefined,
            ) ?? { visibleEntryIds: null, hiddenIds: new Set<string>() };
          return this.deps.pageStore.pin(
            String(args[0] ?? ""),
            args[1] !== false,
            vis.visibleEntryIds,
            vis.hiddenIds,
            vis.handedOffPageIds,
            toolCallId,
          );
        }
        case "load": {
          const key = String(args[0] ?? "");
          return this.deps.sessionKvStore.get(key);
        }
        case "store_delete": {
          checkAdmission("store", "store_delete");
          const key = String(args[0] ?? "");
          const eff = ledger.start({ toolName: "store", op: "store_delete", ...(callLoc ? { location: callLoc } : {}) });
          const removed = this.deps.sessionKvStore.delete(key);
          ledger.finish(eff, { status: "ok", detail: removed ? `deleted key ${key}` : `key ${key} absent` });
          return removed;
        }
        case "store_keys": {
          return [...this.deps.sessionKvStore.keys()].sort();
        }
        case "store_clear": {
          checkAdmission("store", "store_clear");
          const eff = ledger.start({ toolName: "store", op: "store_clear", ...(callLoc ? { location: callLoc } : {}) });
          const count = this.deps.sessionKvStore.size;
          this.deps.sessionKvStore.clear();
          ledger.finish(eff, { status: "ok", detail: `cleared ${count} key(s)` });
          return count;
        }

        // ---- Track A Branch Keep ----
        case "keep": {
          checkAdmission("keep", "keep");
          const name = String(args[0] ?? "");
          const fnSource = String(args[1] ?? "");
          const activeKeep = getCurrentActiveKeepHelpers();
          const existingNames = new Set(activeKeep.keys());
          const shadows = this.deps.vm.getCurrentKeepCallShadows();
          const bucket = shadows.byName[name] ?? shadows.fallback;
          // Any local or top-level declaration in this cell (other than the helper's own name)
          // shadows builtins or previously kept helpers of the same name!
          const shadowedNames = new Set<string>();
          for (const n of bucket.any) {
            if (n !== name) shadowedNames.add(n);
          }
          for (const n of bucket.nested) {
            if (n !== name) shadowedNames.add(n);
          }
          const validation = validateKeepHelper(name, fnSource, existingNames, shadowedNames);
          if (!validation.ok) {
            throw Object.assign(new Error(validation.error), { code: "KEEP_INVALID", toolName: "keep" });
          }
          const prev = activeKeep.get(name);
          const nextRev = getNextKeepRev(name, prev?.revision ?? 0);
          const eff = ledger.start({ toolName: "keep", op: "keep", ...(callLoc ? { location: callLoc } : {}) });
          const keepEntry: KeepBranchEntry = {
            type: "keep_set",
            name,
            source: validation.canonicalSource,
            sha256: validation.sha256,
            revision: nextRev,
            createdAt: new Date().toISOString(),
          };
          if (currentSegment() === "post") {
            postBarrierKeepEntries.push(keepEntry);
          } else {
            this.deps.appendKeepEntry(keepEntry);
          }
          ledger.finish(eff, { status: "ok", detail: `kept ${name} (rev ${nextRev})` });
          return { kept: name, revision: nextRev, sha256: validation.sha256 };
        }

        // ---- Unified Discovery & Help ----
        case "help": {
          const topic = args[0] == null ? undefined : String(args[0]);
          const helpOpts =
            args[1] != null && typeof args[1] === "object" && (args[1] as { preferKept?: unknown }).preferKept === true
              ? { preferKept: true }
              : undefined;
          const res = help(topic, liveCatalog(), helpOpts);
          emitTel({ event: "discovery_lookup", helper: "help", target: topic ?? "(index)" });
          return res;
        }
        case "searchTools": {
          const q = String(args[0] ?? "");
          const res = searchTools(
            q,
            liveCatalog(),
            args[1] != null && typeof args[1] === "object"
              ? (args[1] as { namespace?: string; limit?: number; full?: boolean; nameOnly?: boolean; matchNameOnly?: boolean; namesOnly?: boolean; compact?: boolean })
              : undefined,
          );
          const hitCount = Array.isArray(res) ? res.length : typeof res === "string" && /^No tools matching/i.test(res) ? 0 : undefined;
          emitTel({ event: "discovery_lookup", helper: "searchTools", target: q, ...(hitCount !== undefined ? { hitCount } : {}) });
          return res;
        }
        case "describeTool": {
          const name = String(args[0] ?? "");
          const catalog = liveCatalog();
          const res = describeTool(
            name,
            catalog,
            args[1] != null && typeof args[1] === "object" ? (args[1] as { signatureOnly?: boolean; argsOnly?: boolean }) : undefined,
          );
          const hitCount = describeToolSchema(name, catalog) !== null ? 1 : 0;
          emitTel({ event: "discovery_lookup", helper: "describeTool", target: name, hitCount });
          return res;
        }
        case "describeToolSchema": {
          const name = String(args[0] ?? "");
          const res = describeToolSchema(name, liveCatalog());
          emitTel({ event: "discovery_lookup", helper: "describeToolSchema", target: name, hitCount: res ? 1 : 0 });
          return res;
        }
        case "describeNamespace": {
          const ns = args[0] == null ? undefined : String(args[0]);
          const catalog = liveCatalog();
          const nsOpts =
            args[1] != null && typeof args[1] === "object"
              ? (args[1] as { full?: boolean; filter?: string; prefix?: string; namesOnly?: boolean; limit?: number; structured?: boolean })
              : undefined;
          const res = describeNamespace(ns, catalog, nsOpts);
          const structuredRes =
            nsOpts?.structured && res && typeof res === "object"
              ? res
              : describeNamespace(ns, catalog, { ...(nsOpts ?? {}), structured: true });
          let hitCount: number | undefined;
          if (structuredRes && typeof structuredRes === "object") {
            const rec = structuredRes as { found?: unknown; matched?: unknown; tools?: unknown; namespaces?: unknown };
            if (typeof rec.found === "boolean") {
              hitCount = rec.found
                ? typeof rec.matched === "number"
                  ? rec.matched
                  : Array.isArray(rec.tools)
                    ? rec.tools.length
                    : 1
                : 0;
            } else if (Array.isArray(rec.namespaces)) {
              hitCount = rec.namespaces.length;
            }
          }
          emitTel({ event: "discovery_lookup", helper: "describeNamespace", target: ns ?? "(all)", ...(hitCount !== undefined ? { hitCount } : {}) });
          return res;
        }

        case "classify":
        case "llm": {
          const helperName = op;
          const helperTimeoutMs = extractNestedToolTimeoutMs(args[1]);
          if (helperTimeoutMs !== undefined) {
            this.deps.vm.extendDefaultWallTimeout?.(Math.min(helperTimeoutMs, 300_000) + 15_000);
          }
          const initiatedSeg = currentSegment();
          const eff = startLedgerInSeg({ toolName: helperName, op: helperName, ...(callLoc ? { location: callLoc } : {}) }, initiatedSeg);
          const helperSignal = signal ? AbortSignal.any([signal, cellAbort.signal]) : cellAbort.signal;
          const startedAt = Date.now();
          const resolveImageFile: ResolveHelperImageFile = async (filePath, index, toolName, resolveSignal) => {
            const readSignal = resolveSignal ?? helperSignal;
            const readArgs = { path: filePath, limit: 1 };
            let outcome: NestedToolOutcome;
            try {
              outcome = await this.deps.nestedTools.executeTool("read", readArgs, readSignal);
            } catch (err) {
              const rawCode = err instanceof Error ? (err as { code?: unknown }).code : undefined;
              const rawMsg = err instanceof Error ? err.message : String(err);
              const code =
                typeof rawCode === "string" && rawCode
                  ? rawCode
                  : classifyFileToolErrorCode(rawMsg) ?? "INVALID_OPTION";
              throw Object.assign(new Error(`${toolName}(): images[${index}] failed to read "${filePath}": ${rawMsg}`), {
                code,
                toolName,
              });
            }
            if (outcome.isError) {
              let immediateCode: string | undefined;
              if (outcome.immediate) {
                const hooks = this.deps.nestedTools.getValidationHooks("read");
                const cls = classifyImmediateToolError(readArgs, hooks, Boolean(readSignal?.aborted));
                if (cls.status === "blocked") {
                  immediateCode = "EACCES";
                }
              }
              const scCode =
                typeof outcome.structuredContent?.code === "string" ? outcome.structuredContent.code : undefined;
              const code = immediateCode ?? scCode ?? classifyFileToolErrorCode(outcome.text) ?? "INVALID_OPTION";
              throw Object.assign(new Error(`${toolName}(): images[${index}] failed to read "${filePath}": ${outcome.text}`), {
                code,
                toolName,
              });
            }
            const firstImg = outcome.images?.[0];
            if (!firstImg || !firstImg.data || !firstImg.mimeType) {
              throw Object.assign(new Error(`${toolName}(): images[${index}] "${filePath}" is not a supported image file`), {
                code: "INVALID_OPTION",
                toolName,
              });
            }
            const safePath = await resolvePathSymlinkSafe(filePath, this.deps.cwd).catch(() => resolvePath(filePath));
            touchedPaths.add(safePath);
            const readHash =
              typeof outcome.structuredContent?.hash === "string"
                ? outcome.structuredContent.hash
                : typeof outcome.details?.hash === "string"
                  ? outcome.details.hash
                  : undefined;
            const canonicalKey = await this.deps.staleTracker?.recordRead(safePath, readHash, staleGen);
            if (canonicalKey) touchedPaths.add(canonicalKey);
            return { type: "image", data: firstImg.data, mimeType: firstImg.mimeType };
          };
          if (helperName === "classify") {
            try {
              const { answers, meta } = await executeClassify(args, {
                config: classifyCfg,
                registry: this.deps.modelRegistry,
                tracker: modelHelperTracker,
                signal: helperSignal,
                resolveImageFile,
              });
              ledger.finish(eff, {
                status: "ok",
                detail: redactLedgerDetail(
                  `classify(${meta.provider}/${meta.model}, questions=${meta.questionCount}, images=${meta.imageCount})`,
                ),
              });
              emitTel({
                event: "model_helper",
                helper: "classify",
                provider: meta.provider,
                model: meta.model,
                ok: true,
                elapsedMs: meta.elapsedMs,
                questionCount: meta.questionCount,
                imageCount: meta.imageCount,
                ...(meta.usage ? { usage: meta.usage } : {}),
              });
              return answers;
            } catch (err) {
              const errCode = err instanceof Error ? (err as unknown as { code?: unknown }).code : undefined;
              const code = typeof errCode === "string" ? errCode : "CLASSIFY_ERROR";
              const msg = err instanceof Error ? err.message : String(err);
              const status = code === "ECANCELLED" ? "killed" : "failed";
              ledger.finish(eff, {
                status,
                retryAdvice: code === "INVALID_OPTION" || code === "UNAVAILABLE" ? "do_not_retry" : "safe_retry",
                detail: redactLedgerDetail(`[${code}] ${msg}`),
              });
              emitTel({
                event: "model_helper",
                helper: "classify",
                provider: classifyCfg.provider,
                model: classifyCfg.model,
                ok: false,
                errorCode: code,
                elapsedMs: Date.now() - startedAt,
              });
              throw err;
            }
          }
          try {
            const { value, meta } = await executeLlm(args, {
              config: llmCfg,
              registry: this.deps.modelRegistry,
              tracker: modelHelperTracker,
              signal: helperSignal,
              resolveImageFile,
            });
            ledger.finish(eff, {
              status: "ok",
              detail: redactLedgerDetail(
                `llm(${meta.provider}/${meta.model}, json=${meta.wantJson}, schema=${meta.hasSchema}, images=${meta.imageCount}${meta.retried ? ", retried=1" : ""})`,
              ),
            });
            emitTel({
              event: "model_helper",
              helper: "llm",
              provider: meta.provider,
              model: meta.model,
              ok: true,
              retried: meta.retried,
              elapsedMs: meta.elapsedMs,
              imageCount: meta.imageCount,
              wantJson: meta.wantJson,
              hasSchema: meta.hasSchema,
              ...(meta.inputChars !== undefined ? { inputChars: meta.inputChars } : {}),
              ...(meta.usage ? { usage: meta.usage } : {}),
            });
            return value;
          } catch (err) {
            const errCode = err instanceof Error ? (err as unknown as { code?: unknown }).code : undefined;
            const code = typeof errCode === "string" ? errCode : "LLM_ERROR";
            const msg = err instanceof Error ? err.message : String(err);
            const status = code === "ECANCELLED" ? "killed" : "failed";
            const failTel =
              err instanceof Error
                ? (err as Error & { helperTelemetry?: HelperErrorTelemetry }).helperTelemetry
                : undefined;
            ledger.finish(eff, {
              status,
              retryAdvice:
                code === "INVALID_OPTION" || code === "UNAVAILABLE" || code === "UNSERIALIZABLE"
                  ? "do_not_retry"
                  : "safe_retry",
              detail: redactLedgerDetail(`[${code}] ${msg}`),
            });
            emitTel({
              event: "model_helper",
              helper: "llm",
              provider: llmCfg.provider,
              model: llmCfg.model,
              ok: false,
              errorCode: code,
              ...(failTel?.retried !== undefined ? { retried: failTel.retried } : {}),
              ...(failTel?.usage ? { usage: failTel.usage } : {}),
              elapsedMs: Date.now() - startedAt,
            });
            throw err;
          }
        }

        default:
          throw new Error(`Unknown codemode host operation "${op}"`);
      }
    });

    this.deps.registerActiveJobLaunchListener?.((jobId) => {
      if (!launchedJobIds.includes(jobId)) launchedJobIds.push(jobId);
      if (currentSegment() === "post" && activePreShellCalls === 0) {
        recordPostBarrierJob(jobId);
      }
      ledger.attachJobIdToLatestBash(jobId);
    });

    const buildAllToolsSnapshot = () =>
      searchTools("", liveCatalog(), { limit: Number.MAX_SAFE_INTEGER }).map((t) => ({
        call: t.call,
        ...(t.backendCall ? { backendCall: t.backendCall } : {}),
        name: t.name ?? t.call,
        scriptName: t.scriptName ?? t.call,
        ...(t.params ? { params: t.params } : {}),
        description: t.description ?? "",
        ...(t.namespace ? { namespace: t.namespace } : {}),
      }));

    this.deps.vm.setForgetListener((name, includeKept, all) => {
      forgetUsed = true;
      const inPost = currentSegment() === "post";
      const recordKeepDelete = (targetName: string, prevRev: number): void => {
        const eff = ledger.start({ toolName: "forget", op: "forget" });
        const nextRev = getNextKeepRev(targetName, prevRev);
        const delEntry: KeepBranchEntry = {
          type: "keep_delete",
          name: targetName,
          revision: nextRev,
          createdAt: new Date().toISOString(),
        };
        if (inPost) {
          postBarrierKeepEntries.push(delEntry);
        } else {
          this.deps.appendKeepEntry(delEntry);
        }
        ledger.finish(eff, { status: "ok", detail: `forgot kept helper ${targetName}` });
      };
      if (all === true) {
        forgetAllRequested = true;
        forgetAllIncludeKept = Boolean(includeKept);
        if (includeKept) {
          for (const existing of getCurrentActiveKeepHelpers().values()) {
            recordKeepDelete(existing.name, existing.revision);
          }
        }
        return;
      }
      const existing = getCurrentActiveKeepHelpers().get(name);
      if (existing) {
        recordKeepDelete(name, existing.revision);
      }
    });

    const formatSourceSnippet = (lineNum: number, colNum?: number, showCaret = false, snippetSrc = effectiveSource): string => {
      const srcLines = snippetSrc.split(/\r\n|\r|\n|\u2028|\u2029/);
      if (lineNum < 1 || lineNum > srcLines.length) return "";
      const startIdx = Math.max(0, lineNum - 2);
      const endIdx = Math.min(srcLines.length - 1, lineNum);
      const width = String(endIdx + 1).length;
      const snippetLines: string[] = [];
      for (let idx = startIdx; idx <= endIdx; idx++) {
        const num = idx + 1;
        const origLine = srcLines[idx] ?? "";
        const rawLineText = redactLedgerDetail(origLine, 4096);
        let effectiveCol = colNum;
        if (num === lineNum && colNum && colNum >= 1 && rawLineText !== origLine) {
          const origPrefix = origLine.slice(0, Math.min(origLine.length, colNum - 1));
          const suffix = origLine.slice(Math.min(origLine.length, colNum - 1));
          if (rawLineText.startsWith(origPrefix) && redactLedgerDetail(origPrefix, 4096) === origPrefix) {
            effectiveCol = colNum;
          } else if (
            suffix.length > 0 &&
            rawLineText.endsWith(suffix) &&
            redactLedgerDetail(origPrefix, 4096) === rawLineText.slice(0, rawLineText.length - suffix.length)
          ) {
            effectiveCol = rawLineText.length - suffix.length + 1;
          } else {
            effectiveCol = undefined;
          }
        }
        let clipped = rawLineText;
        let clipStart = 0;
        let hasLeadingEllipsis = false;
        if (rawLineText.length > 200) {
          if (num === lineNum && effectiveCol && effectiveCol > 100) {
            clipStart = Math.max(0, effectiveCol - 100);
            const end = Math.min(rawLineText.length, clipStart + 196);
            hasLeadingEllipsis = clipStart > 0;
            clipped = `${hasLeadingEllipsis ? "…" : ""}${sliceCodePointsAtOffsets(rawLineText, clipStart, end)}${end < rawLineText.length ? "…" : ""}`;
          } else {
            clipped = `${sliceCodePointsAtOffsets(rawLineText, 0, 199)}…`;
          }
        }
        const prefix = `${num === lineNum ? ">" : " "} ${String(num).padStart(width)} | `;
        snippetLines.push(`${prefix}${clipped}`);
        if (showCaret && num === lineNum && effectiveCol && effectiveCol >= 1) {
          const offsetInLine = Math.max(0, effectiveCol - 1 - clipStart) + (hasLeadingEllipsis ? 1 : 0);
          const caretOffset = Math.min(clipped.length, offsetInLine);
          snippetLines.push(`${" ".repeat(prefix.length + caretOffset)}^`);
        }
      }
      return `\n${snippetLines.join("\n")}`;
    };

    let cellExec: CellExecResult;
    try {
      await this.deps.vm.setAllTools(buildAllToolsSnapshot());
      const adapterBindings = buildAdapterBindingsPayload(adapters);
      const terminalCallKeys: string[] = [];
      const terminalToolNames: string[] = [];
      for (const adapter of adapters) {
        if (adapter.kind !== "terminal") continue;
        const hooks = this.deps.nestedTools.getValidationHooks(adapter.tool);
        if (hooks.exists) {
          terminalCallKeys.push(adapterCallKey(adapter));
          terminalToolNames.push(adapter.tool);
        }
      }
      await this.deps.vm.setAdapterGlobals({
        ...adapterBindings,
        terminalCallKeys,
        terminalToolNames,
      });
      const graft = findAdapterByCallKey("acm.graft", adapters);
      const graftKeys = graft?.positionalArgs;
      const graftMapping = graftKeys?.join(",");
      const acmGraft = graft?.kind === "barrier" && graft.tool === "acm_graft" &&
        adapterBindings.namespaces.acm?.includes("graft") &&
        graftKeys && (graftMapping === "to,headline,payload" || graftMapping === "to,payload") &&
        !adapters.some((adapter) => adapter.kind === "barrier" && adapter !== graft) &&
        this.deps.acmGraftCallable !== false && this.deps.nestedTools.getValidationHooks(graft.tool).exists
        ? {
            positionalArgs: graftKeys,
            terminalToolNames,
            getPossibleKeptNames: this.deps.getPossibleAcmTargetKeptNames ??
              (() => this.deps.getTargetKeepEntries ? undefined : new Set<string>()),
          }
        : undefined;
      try {
        cellExec = await this.deps.vm.runCell({
          source: effectiveSource,
          signal,
          protectedKeptNames: this.deps.getActiveKeepHelpers().keys(),
          measureVmRun: this.deps.measureVmRun,
          acmGraft,
        });
      } catch (runErr) {
        if (
          runErr instanceof CellWrapError &&
          runErr.isSyntaxError &&
          !(runErr instanceof GraftPreflightError) &&
          this.deps.argRepair?.isEnabled() &&
          !signal?.aborted &&
          !cellAbort.signal.aborted
        ) {
          const stripped = stripPostludeRawBlocks(effectiveSource);
          const syntaxRepair = await this.deps.argRepair.attemptSyntaxRepair({
            jsSource: stripped.jsSource,
            syntaxError: runErr.message,
            errorLine: runErr.line,
            errorColumn: runErr.column,
            validateSyntax: (candidateJs) => {
              if (typeof this.deps.vm.validateCellSyntax === "function") {
                return this.deps.vm.validateCellSyntax(candidateJs, {
                  acmGraft,
                  protectedKeptNames: this.deps.getActiveKeepHelpers().keys(),
                });
              }
              try {
                wrapCellSource(candidateJs, {}, { barrierAware: true, acmGraft });
                return { ok: true };
              } catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
              }
            },
            signal: signal ? AbortSignal.any([signal, cellAbort.signal]) : cellAbort.signal,
          });
          emitTel({
            event: "syntax_repair",
            syntaxError: redactLedgerDetail(runErr.message, 300),
            decision: syntaxRepair.decision,
            ...(syntaxRepair.reason ? { rejectReason: redactLedgerDetail(syntaxRepair.reason, 300) } : {}),
            ...(syntaxRepair.changes && syntaxRepair.changes.length > 0
              ? { changes: syntaxRepair.changes.map((c) => redactLedgerDetail(c, 200)) }
              : {}),
            ...(syntaxRepair.editCount !== undefined ? { editCount: syntaxRepair.editCount } : {}),
            ...(syntaxRepair.charDelta !== undefined ? { charDelta: syntaxRepair.charDelta } : {}),
            model: syntaxRepair.model,
            effort: syntaxRepair.effort,
            elapsedMs: syntaxRepair.elapsedMs,
          });
          if (
            syntaxRepair.action === "repaired" &&
            syntaxRepair.repairedSource !== undefined &&
            !signal?.aborted &&
            !cellAbort.signal.aborted
          ) {
            effectiveSource = syntaxRepair.repairedSource;
            syntaxRepairNotice = {
              changes: syntaxRepair.changes ?? [],
              diffSummary: syntaxRepair.diffSummary ?? "",
              elapsedMs: syntaxRepair.elapsedMs,
              editCount: syntaxRepair.editCount ?? 1,
              charDelta: syntaxRepair.charDelta ?? 0,
            };
            if (this.deps.onSyntaxRepaired) {
              await this.deps.onSyntaxRepaired(
                effectiveSource,
                signal ? AbortSignal.any([signal, cellAbort.signal]) : cellAbort.signal,
              );
              if (signal?.aborted || cellAbort.signal.aborted) {
                throw runErr;
              }
              await this.deps.vm.setAllTools(buildAllToolsSnapshot());
            }
            if (signal?.aborted || cellAbort.signal.aborted) {
              throw runErr;
            }
            cellExec = await this.deps.vm.runCell({
              source: effectiveSource,
              rawBlocks: stripped.rawBlocks,
              signal,
              protectedKeptNames: this.deps.getActiveKeepHelpers().keys(),
              measureVmRun: this.deps.measureVmRun,
              acmGraft,
            });
          } else {
            throw runErr;
          }
        } else {
          throw runErr;
        }
      }
    } catch (err) {
      let finalErr: unknown = err;
      if (err instanceof CellWrapError && !(err instanceof GraftPreflightError)) {
        const snippet = formatSourceSnippet(err.line, err.column, true);
        const hintSuffix = err.hint ? `\n${err.hint}` : "";
        if ((snippet || hintSuffix) && !err.message.includes("\n")) {
          finalErr = new CellWrapError(`${err.message}${snippet}${hintSuffix}`, err.line, err.column, err.hint, err.isSyntaxError);
        }
      }
      const deliveredMsg = finalErr instanceof Error ? finalErr.message : String(finalErr);
      const isWrapPhaseErr =
        finalErr instanceof CellWrapError || finalErr instanceof RawBlockError || finalErr instanceof CellOptionsError;
      emitTel({
        event: "cell_summary",
        ok: false,
        errorKind: isWrapPhaseErr ? "wrap" : "runtime",
        errorHead: err instanceof GraftPreflightError
          ? "Cell was not executed: acm.graft would clear nonliteral const bindings"
          : deliveredMsg.split(/\r?\n/, 1)[0] ?? "",
        elapsedMs: Math.max(0, Math.round(performance.now() - cellStartedAt)),
        nestedCallCount: ledger.snapshot().length,
        outputChars: deliveredMsg.length,
        truncated: false,
        lintWarningCount: 0,
        discardedBindingsCount: 0,
        argRepairCount: argRepairAttempts,
        jobPending: false,
      });
      throw finalErr;
    } finally {
      this.deps.vm.setForgetListener(undefined);
      cellAbort.abort(new Error("cell ended"));
      this.deps.registerActiveJobLaunchListener?.(null);
      cancelAllTimers();
      if (signal) signal.removeEventListener("abort", onAbort);
    }

    const guestFailureStamp = cellExec.errorFailureCallId;
    const receipt = guestFailureStamp ? failureReceipts.get(guestFailureStamp) : undefined;
    // Reject a receipt copied onto a different error; the worker may append a mapped source location.
    const escapedReceipt = receipt && cellExec.error?.startsWith(receipt.message) &&
      /^(?: \((?:cell line \d+(?::\d+)?(?:; in kept helper [^\s)]+ line \d+(?::\d+)?)?|kept helper [^\s)]+ line \d+(?::\d+)?)\))?$/.test(cellExec.error.slice(receipt.message.length))
      ? receipt : undefined;
    const escapedPostReceipt = escapedReceipt?.seg === "post" ? escapedReceipt : undefined;
    const escapedEditPreflight = escapedReceipt?.effectId ? editPreflightFailures.get(escapedReceipt.effectId) : undefined;
    if (ledger.inFlightCount > 0) {
      ledger.abandonAllInFlight(
        cellExec.ok ? "cell returned while call still in flight" :
          (escapedEditPreflight ? EDIT_PREFLIGHT_ERROR_HEAD : cellExec.error ?? cellExec.errorKind ?? "cell failed"),
      );
    }

    const ledgerEntries = ledger.snapshot();
    const outText = formatCellOutputs(cellExec.outputs);

    const formatShadowedGlobalsNote = (): string | null =>
      cellExec.shadowedHostGlobals && cellExec.shadowedHostGlobals.length > 0
        ? `Note: cell-local variables shadowing built-in globals were not persisted: ${cellExec.shadowedHostGlobals.join(", ")}`
        : null;

    // Keep authorized file excerpts out of the guest error/ledger/telemetry and off the departed branch.
    const editPreflightHint = (seg: BarrierSegment): string =>
      escapedEditPreflight?.seg === seg
        ? `\n\nEdit path: ${escapedEditPreflight.pathLabel}.${escapedEditPreflight.hint ? ` ${escapedEditPreflight.hint}` : ""}`
        : "";

    const recordCellSummary = (opts: {
      ok: boolean;
      text: string;
      truncated: boolean;
      boundMeta?: BoundedDeliveryMeta;
      preTruncated?: boolean;
      preBoundMeta?: BoundedDeliveryMeta;
      jobPending: boolean;
      terminalControl?: string;
      errorHead?: string;
      postBarrier?: BarrierPostResult;
    }) => {
      const head = !opts.ok
        ? (escapedEditPreflight ? EDIT_PREFLIGHT_ERROR_HEAD : opts.errorHead ?? (cellExec.error ?? "").split(/\r?\n/, 1)[0] ?? "").trim()
        : "";
      const effectiveErrorCode = !opts.ok ? cellExec.errorCode : undefined;
      const effectiveFailedToolName = !opts.ok ? cellExec.errorToolName : undefined;
      const effectiveFailedCallId = !opts.ok ? (receipt ? escapedReceipt?.effectId : guestFailureStamp) : undefined;
      const post = opts.postBarrier;
      const postRuntimeFailed = post?.ok === false && post.errorKind === "runtime";
      const postEffect = postRuntimeFailed && escapedPostReceipt?.effectId
        ? ledgerEntries.find((e) => e.id === escapedPostReceipt.effectId && ledgerSegmentById.get(e.id) === "post" &&
            (e.status === "failed" || e.status === "blocked" || e.status === "killed"))
        : undefined;
      const postFailedTool = postEffect && /^[A-Za-z0-9_.:-]{1,120}$/.test(postEffect.toolName) &&
          (postEffect.toolName === "read.hex" || editPreflightFailures.has(postEffect.id) ||
            liveCatalog().callable.some((t) => t.name === postEffect.toolName))
        ? postEffect.toolName : undefined;
      // Guest error attributes and stack traces do not prove the source of a continuation failure.
      const postCode = postRuntimeFailed && escapedPostReceipt && (postEffect || !escapedPostReceipt.effectId)
        ? escapedPostReceipt.code : undefined;
      const resolveTruncationFields = (truncated: boolean, bm?: BoundedDeliveryMeta) => {
        const truncationMode = bm?.truncationMode ?? (truncated ? "fallback" : undefined);
        const truncationDetail =
          bm?.truncationDetail ?? (truncated && !bm?.truncationMode ? "bound_guest_text" : undefined);
        const rawOutputChars = bm && (bm.truncationMode !== undefined || bm.truncated) ? bm.rawOutputChars : undefined;
        const autoPaged = bm?.autoPaged ? true : undefined;
        return {
          truncated,
          ...(rawOutputChars !== undefined ? { rawOutputChars } : {}),
          ...(truncationMode ? { truncationMode } : {}),
          ...(truncationDetail ? { truncationDetail } : {}),
          ...(autoPaged ? { autoPaged } : {}),
        };
      };
      const initTruncFields = resolveTruncationFields(opts.truncated, opts.boundMeta);
      const summary: Extract<TelemetryEvent, { event: "cell_summary" }> = {
        event: "cell_summary",
        ok: opts.ok,
        ...(!opts.ok && cellExec.errorKind ? { errorKind: cellExec.errorKind } : {}),
        ...(!opts.ok && effectiveErrorCode ? { errorCode: effectiveErrorCode } : {}),
        ...(!opts.ok && effectiveFailedToolName ? { failedToolName: effectiveFailedToolName } : {}),
        ...(!opts.ok && effectiveFailedCallId ? { failedCallId: effectiveFailedCallId } : {}),
        ...(head ? { errorHead: head } : {}),
        elapsedMs: Math.max(0, Math.round(performance.now() - cellStartedAt)),
        nestedCallCount: ledgerEntries.length,
        outputChars: opts.text.length,
        ...(post && (post.hasContent || (post.ok && cellExec.hasPostBarrierState)) ? {
          postBarrierOk: post.ok,
          postBarrierOutputChars: post.text.length,
          ...(post.errorKind ? { postBarrierErrorKind: post.errorKind } : {}),
          ...(postCode ? { postBarrierErrorCode: postCode } : {}),
          ...(postFailedTool ? { postBarrierFailedToolName: postFailedTool } : {}),
          ...(postEffect ? { postBarrierFailedCallId: postEffect.id } : {}),
        } : {}),
        ...initTruncFields,
        lintWarningCount: cellExec.lintWarnings.length,
        ...(cellExec.lintWarnings.length > 0
          ? { lintWarnings: cellExec.lintWarnings.map((w) => w.message) }
          : {}),
        discardedBindingsCount: cellExec.discardedBindings.length,
        argRepairCount: argRepairAttempts,
        jobPending: opts.jobPending,
        ...(opts.terminalControl ? { terminalControl: opts.terminalControl } : {}),
      };
      if (telemetryEnabled && this.deps.deferCellSummary) {
        const ctx = resolveTelCtx();
        let recorded = false;
        this.deps.deferCellSummary((update) => {
          if (recorded) return;
          recorded = true;
          const baseSummary: Extract<TelemetryEvent, { event: "cell_summary" }> = { ...summary };
          if (update?.rebound) {
            delete baseSummary.rawOutputChars;
            delete baseSummary.truncationMode;
            delete baseSummary.truncationDetail;
            delete baseSummary.autoPaged;
            const nextTruncated =
              update.rebound.segment === "post"
                ? Boolean(opts.preTruncated) || update.rebound.truncated || Boolean(update.rebound.boundMeta?.truncated)
                : update.rebound.truncated || Boolean(update.rebound.boundMeta?.truncated);
            const nextBm =
              update.rebound.segment === "post"
                ? pickDominantBoundMeta(opts.preBoundMeta, update.rebound.boundMeta)
                : update.rebound.boundMeta;
            Object.assign(baseSummary, resolveTruncationFields(nextTruncated, nextBm));
          }
          const nextSummary: Extract<TelemetryEvent, { event: "cell_summary" }> = {
            ...baseSummary,
            outputChars: update?.outputChars ?? baseSummary.outputChars,
            ...(baseSummary.postBarrierOutputChars !== undefined
              ? { postBarrierOutputChars: update?.postBarrierOutputChars ?? baseSummary.postBarrierOutputChars }
              : {}),
          };
          emitTel(nextSummary, ctx);
        });
      } else {
        emitTel(summary);
      }
    };

    // Barrier control crossed mid-cell: partition pre-barrier (old branch) vs post-barrier (new branch)
    // and isolate post-barrier errors so the host still commits the timeline crossing cleanly.
    const charBudget = computeCharBudget(cellExec.maxOutputTokens);
    const resolveDirectSearchTruncated = (
      outputs: readonly CellOutputEvent[],
      returnTruncated?: boolean,
      hasReturnSection = false,
    ): boolean | undefined => {
      let sawFalse = false;
      let sawUnknown = false;
      for (const o of outputs) {
        if (o.upstreamTruncated === true) return true;
        if (o.upstreamTruncated === false) sawFalse = true;
        else sawUnknown = true;
      }
      if (returnTruncated === true) return true;
      if (returnTruncated === false) sawFalse = true;
      else if (hasReturnSection) sawUnknown = true;
      return sawFalse && !sawUnknown ? false : undefined;
    };
    const autoPageIfNeeded = (
      text: string,
      label: string,
      sourceCallId: string,
      seg: BarrierSegment = "pre",
      force = false,
      directSearchTruncated?: boolean,
    ): { pageId?: string; pageHint?: string; compactPageHint?: string; scopeLabel?: string } => {
      if ((!force && text.length <= charBudget) || !this.deps.pageStore) return {};
      const segSearch = searchOutputsBySeg.get(seg);
      const exactSearch = segSearch ? [...segSearch].reverse().find((e) => e.text === text) : undefined;
      const searchUpstreamClipped =
        directSearchTruncated !== undefined
          ? directSearchTruncated
          : exactSearch
            ? exactSearch.truncated
            : Boolean(
                segSearch?.some(
                  (e) =>
                    e.truncated &&
                    text.includes(e.text) &&
                    !segSearch.some((c) => !c.truncated && c.text.includes(e.text) && text.includes(c.text)),
                ),
              );
      const hasAuthoritativeSearchSignal = directSearchTruncated !== undefined || exactSearch !== undefined;
      const upstreamClipped = hasAuthoritativeSearchSignal
        ? searchUpstreamClipped
        : searchUpstreamClipped ||
          /bytes omitted|output truncated|some lines truncated|… \(truncated\)|\[\d+(?:\.\d+)?\s*(?:B|KB|MB|GB)\s+limit reached(?:\.|\]|\b)|\[\d+\s+(?:matches|results|entries)\s+limit reached(?:\.|\]|\b)/i.test(
            text,
          );
      try {
        const meta = this.deps.pageStore.put(text, {
          label,
          sourceCallId,
          truncatedUpstream: upstreamClipped,
        });
        createdPageIds.add(meta.id);
        const scopeLabel = upstreamClipped ? "received output" : "full output";
        const totalLines = text.length === 0 ? 1 : text.split(/\r?\n/).length;
        let jsonHint = "";
        if (/^\s*(?:[{["\-0-9]|true|false|null)/.test(text)) {
          try {
            JSON.parse(text);
            jsonHint = `(await page("${meta.id}", {json:true})).json for JSON, `;
          } catch { /* PageStore parses the entire page, not an embedded JSON section. */ }
        }
        return {
          pageId: meta.id,
          scopeLabel,
          pageHint: `[${scopeLabel} paged as ${meta.ref} (${totalLines} lines, ${meta.chars} chars); in JS: (await page("${meta.id}")).text, ${jsonHint}or (await page("${meta.id}", {grep:"..."})).matches; filter before returning]`,
          compactPageHint: `[${scopeLabel} paged as ${meta.ref}; (await page("${meta.id}")).text]`,
        };
      } catch {
        return {};
      }
    };

    const crossedBarrier = barrierState as ActiveBarrierState | null;
    if (crossedBarrier && !signal?.aborted) {
      const b = crossedBarrier;
      const barrierOutputIdx = cellExec.barrierOutputIndex ?? b.outputIndex;
      const preOutputs = cellExec.outputs.slice(0, barrierOutputIdx);
      const postOutputs = cellExec.outputs.slice(barrierOutputIdx);
      const preOutText = formatCellOutputs(preOutputs);
      const postOutText = formatCellOutputs(postOutputs);

      const preImages = images.filter((i) => i.seg === "pre").map(({ data, mimeType }) => ({ data, mimeType }));
      const postImages = images.filter((i) => i.seg === "post").map(({ data, mimeType }) => ({ data, mimeType }));

      const preLedgerEntries = ledgerEntries.filter((e) => (ledgerSegmentById.get(e.id) ?? "pre") === "pre");
      const postLedgerEntries = ledgerEntries.filter((e) => ledgerSegmentById.get(e.id) === "post");

      const preArgRepairs = argRepairNotices.filter((n) => n.seg === "pre").map((n) => n.notice);
      const postArgRepairs = argRepairNotices.filter((n) => n.seg === "post").map((n) => n.notice);

      const prePageIds = Array.from(b.prePageIds);
      const postPageIdSet = new Set<string>();
      for (const pid of createdPageIds) {
        if (!b.prePageIds.has(pid)) postPageIdSet.add(pid);
      }

      const preVe = buildVerifiedEffects("pre");
      const postVe = buildVerifiedEffects("post");

      const barrierResultText =
        b.resultValue === undefined
          ? ""
          : typeof b.resultValue === "string"
            ? b.resultValue
            : safeJsonStringify(b.resultValue);

      const preSyntaxRepairBlock = syntaxRepairNotice ? formatSyntaxRepairNotice(syntaxRepairNotice) : undefined;
      const preRepairBlock =
        preArgRepairs.length > 0
          ? `Arg repair notices (auto-replayed read-only tool; use the repaired schema directly next time):\n${preArgRepairs.map(formatArgRepairNotice).join("\n")}`
          : undefined;
      const preRetainedBlock = formatRetainedLedgerEntries(preLedgerEntries) || undefined;
      const preSlowBlock = formatSlowLedgerEntries(preLedgerEntries) || undefined;
      const prePreservedSuffix = [preRepairBlock, preRetainedBlock, waitNotice("pre")].filter(Boolean).join("\n\n") || undefined;
      const preOptionalSuffixes: OptionalDiagnosticSuffix[] = [];
      if (preSyntaxRepairBlock) preOptionalSuffixes.push({ kind: "syntax_repair", text: preSyntaxRepairBlock });
      if (preSlowBlock) preOptionalSuffixes.push({ kind: "slow_calls", text: preSlowBlock });
      const preBodySections: string[] = [];
      if (preOutText) preBodySections.push(preOutText);
      if (barrierResultText) preBodySections.push(barrierResultText);
      let preTruncated = false;
      let preBoundMeta: BoundedDeliveryMeta | undefined;
      let preText: string;
      let preSlowCallsOffset: number | undefined;
      if (preBodySections.length > 0) {
        const preDelivered = deliverBoundedSections({
          sections: preBodySections,
          jsonSectionIndex: preOutText ? 0 : -1,
          outputJsonSpans: preOutText ? extractTextJsonSpans(preOutputs, 0) : undefined,
          preservedSuffix: prePreservedSuffix,
          optionalSuffixes: preOptionalSuffixes,
          maxOutputTokens: cellExec.maxOutputTokens,
          keepTailOnFallback: false,
          autoPage: (fullText, force) =>
            autoPageIfNeeded(
              fullText,
              input.description?.trim() ? `${input.description.trim()} (pre-barrier)` : "pre-barrier-output",
              toolCallId,
              "pre",
              force,
              resolveDirectSearchTruncated(preOutputs),
            ),
        });
        preTruncated = preDelivered.truncated;
        preBoundMeta = preDelivered;
        if (preDelivered.pageId) prePageIds.push(preDelivered.pageId);
        preText = preDelivered.text;
        preSlowCallsOffset = preDelivered.slowCallsOffset;
      } else {
        const preBudget = computeSuccessCharBudget(cellExec.maxOutputTokens);
        const preDiag = attachOptionalDiagnosticSuffixes(
          prePreservedSuffix ?? "",
          preOptionalSuffixes,
          preBudget,
        );
        if (preDiag.text) {
          preText = preDiag.text;
          preSlowCallsOffset = preDiag.slowCallsOffset;
        } else {
          preText = fitPlaceholder("(barrier crossed)", preBudget);
        }
      }

      let postOk = cellExec.ok;
      let postHasContent = false;
      let postDeliveredText = "";
      let postSlowCallsOffset: number | undefined;
      let postErrorKind: CellExecResult["errorKind"] | undefined;
      let postErrorCode: string | undefined;
      let postBoundMeta: BoundedDeliveryMeta | undefined;
      let postReboundWithNotice: ((extraNotices: readonly string[]) => ReboundBoundedDelivery) | undefined;
      let terminalControlResult: { kind: TerminalControlKind; outcome: TerminalControlOutcome } | undefined;

      if (pendingTerminal) {
        const { kind, adapter, args } = pendingTerminal as {
          kind: TerminalControlKind;
          adapter?: ToolAdapterSpec;
          args: unknown[];
        };
        const vars = await this.deps.vm.getVars().catch(() => []);
        const termOutcome = await this.deps.onTerminalControl(
          {
            kind,
            adapter,
            args,
            publishedOutputs: postOutputs,
            ledgerEntries: postLedgerEntries,
            vars,
          },
          signal,
        );
        terminalControlResult = { kind, outcome: termOutcome };
        postOk = !termOutcome.isError;
        postHasContent = true;
        const postSections: string[] = [];
        if (postOutText) {
          if (termOutcome.isError) {
            const boundedPostOut = boundGuestText(postOutText, cellExec.maxOutputTokens);
            if (boundedPostOut !== postOutText) {
              postBoundMeta = { truncated: true, rawOutputChars: postOutText.length };
            }
            postSections.push(boundedPostOut);
          } else {
            const postTermDelivered = deliverBoundedSections({
              sections: [postOutText],
              jsonSectionIndex: 0,
              outputJsonSpans: extractTextJsonSpans(postOutputs, 0),
              maxOutputTokens: cellExec.maxOutputTokens,
              keepTailOnFallback: false,
              autoPage: (fullText) =>
                autoPageIfNeeded(
                  fullText,
                  input.description?.trim() ? `${input.description.trim()} (post-barrier)` : "post-barrier-output",
                  `${toolCallId}:post`,
                  "post",
                  false,
                  resolveDirectSearchTruncated(postOutputs),
                ),
            });
            postBoundMeta = postTermDelivered;
            if (postTermDelivered.pageId) postPageIdSet.add(postTermDelivered.pageId);
            postSections.push(postTermDelivered.text);
          }
        }
        postSections.push(termOutcome.text);
        if (postArgRepairs.length > 0) {
          postSections.push(
            `Arg repair notices (auto-replayed read-only tool; use the repaired schema directly next time):\n${postArgRepairs.map(formatArgRepairNotice).join("\n")}`,
          );
        }
        const postLedgerSummary = formatLedgerEntries(postLedgerEntries);
        if (postLedgerSummary) postSections.push(`Effect ledger:\n${postLedgerSummary}`);
        postDeliveredText = postSections.join("\n\n");
      } else if (jobPendingSeal) {
        postOk = true;
        postHasContent = true;
        const postSections: string[] = [];
        if (postOutText) {
          const boundedPostOut = boundGuestText(postOutText, cellExec.maxOutputTokens);
          if (boundedPostOut !== postOutText) {
            postBoundMeta = { truncated: true, rawOutputChars: postOutText.length };
          }
          postSections.push(boundedPostOut);
        }
        postSections.push(
          `job_pending: implicit observation budget (${sealedWaitForMs}ms) expired; cell sealed. Active jobs: ${launchedJobIds.join(", ") || "none"}`,
        );
        if (postArgRepairs.length > 0) {
          postSections.push(
            `Arg repair notices (auto-replayed read-only tool; use the repaired schema directly next time):\n${postArgRepairs.map(formatArgRepairNotice).join("\n")}`,
          );
        }
        const postLedgerSummary = formatLedgerEntries(postLedgerEntries);
        if (postLedgerSummary) postSections.push(`Effect ledger:\n${postLedgerSummary}`);
        postDeliveredText = postSections.join("\n\n");
      } else if (cellExec.ok) {
        const isImplicitBarrierTailReturn =
          cellExec.value === undefined || Boolean(cellExec.implicitBarrierTailReturn);

        const postSections: string[] = [];
        let postReturnSectionIndex = -1;
        if (postOutText) postSections.push(postOutText);
        if (!isImplicitBarrierTailReturn && cellExec.value !== undefined) {
          postReturnSectionIndex = postSections.length;
          postSections.push(
            typeof cellExec.value === "string" ? cellExec.value : safeJsonStringify(cellExec.value),
          );
        }
        const postRepairBlock =
          postArgRepairs.length > 0
            ? `Arg repair notices (auto-replayed read-only tool; use the repaired schema directly next time):\n${postArgRepairs.map(formatArgRepairNotice).join("\n")}`
            : undefined;
        const postRetainedBlock = formatRetainedLedgerEntries(postLedgerEntries) || undefined;
        const postBaseBlocks = [postRepairBlock, postRetainedBlock, waitNotice("post")].filter((s): s is string => Boolean(s));
        const postEmittedFullLedger =
          postSections.length === 0 && postBaseBlocks.length === 0 && (postLedgerEntries.length > 0 || postVe !== undefined);
        if (postEmittedFullLedger) {
          const postLedgerSummary = formatLedgerEntries(postLedgerEntries);
          if (postLedgerSummary) postSections.push(`Effect ledger:\n${postLedgerSummary}`);
        }
        const postSlowBlock = postEmittedFullLedger ? undefined : formatSlowLedgerEntries(postLedgerEntries) || undefined;
        const postOptionalSuffixes: OptionalDiagnosticSuffix[] = postSlowBlock
          ? [{ kind: "slow_calls", text: postSlowBlock }]
          : [];
        if (postSections.length > 0 || postBaseBlocks.length > 0 || postOptionalSuffixes.length > 0 || postImages.length > 0 || postPageIdSet.size > 0) {
          postHasContent = true;
          if (postSections.length > 0) {
            let cachedPostPage: { fullText: string; result: { pageId?: string; pageHint?: string; compactPageHint?: string; scopeLabel?: string } } | undefined;
            const memoPostAutoPage = (fullText: string, force?: boolean) => {
              if (cachedPostPage && cachedPostPage.fullText === fullText && cachedPostPage.result.pageId) {
                return cachedPostPage.result;
              }
              const res = autoPageIfNeeded(
                fullText,
                input.description?.trim() ? `${input.description.trim()} (post-barrier)` : "post-barrier-output",
                `${toolCallId}:post`,
                "post",
                force,
                resolveDirectSearchTruncated(postOutputs, postReturnSectionIndex >= 0 ? cellExec.returnUpstreamTruncated : undefined, postReturnSectionIndex >= 0),
              );
              if (res.pageId) cachedPostPage = { fullText, result: res };
              return res;
            };
            const runPostDeliver = (preservedBlocks: readonly string[]) =>
              deliverBoundedSections({
                sections: postSections,
                jsonSectionIndex: postReturnSectionIndex >= 0 ? postReturnSectionIndex : postSections.length === 1 ? 0 : -1,
                outputJsonSpans: postOutText ? extractTextJsonSpans(postOutputs, 0) : undefined,
                preservedBlocks,
                optionalSuffixes: postOptionalSuffixes,
                maxOutputTokens: cellExec.maxOutputTokens,
                keepTailOnFallback: true,
                autoPage: memoPostAutoPage,
              });
            const postDelivered = runPostDeliver(postBaseBlocks);
            postBoundMeta = postDelivered;
            if (postDelivered.pageId) postPageIdSet.add(postDelivered.pageId);
            postDeliveredText = postDelivered.text;
            postSlowCallsOffset = postDelivered.slowCallsOffset;
            postReboundWithNotice = (extraNotices: readonly string[]) => {
              const next = runPostDeliver([...postBaseBlocks, ...extraNotices]);
              if (next.pageId) postPageIdSet.add(next.pageId);
              return {
                text: next.text,
                ...(next.slowCallsOffset !== undefined ? { slowCallsOffset: next.slowCallsOffset } : {}),
                ...(next.pageId ? { pageId: next.pageId } : {}),
                truncated: next.truncated,
                boundMeta: next,
              };
            };
          } else {
            const postBudget = computeSuccessCharBudget(cellExec.maxOutputTokens);
            const postFittedBase = fitPreservedNoticeBlocks(postBaseBlocks, postBudget) ?? "";
            const postDiag = attachOptionalDiagnosticSuffixes(
              postFittedBase,
              postOptionalSuffixes,
              postBudget,
            );
            postDeliveredText = postDiag.text;
            postSlowCallsOffset = postDiag.slowCallsOffset;
            postReboundWithNotice = (extraNotices: readonly string[]) => {
              const fitted = fitPreservedNoticeBlocks([...postBaseBlocks, ...extraNotices], postBudget) ?? "";
              const next = attachOptionalDiagnosticSuffixes(fitted, postOptionalSuffixes, postBudget);
              return {
                text: next.text,
                ...(next.slowCallsOffset !== undefined ? { slowCallsOffset: next.slowCallsOffset } : {}),
                truncated: next.text.includes("[output truncated"),
              };
            };
          }
        }
      } else {
        postOk = false;
        postHasContent = true;
        postErrorKind = cellExec.errorKind;
        postErrorCode = cellExec.errorCode;
        const postSections: string[] = [];
        if (postOutText) {
          const boundedPostOut = boundGuestText(postOutText, cellExec.maxOutputTokens);
          if (boundedPostOut !== postOutText) {
            postBoundMeta = { truncated: true, rawOutputChars: postOutText.length };
          }
          postSections.push(boundedPostOut);
        }
        const rawErrMsg = cellExec.error ?? "unknown error";
        const lineMatch = /\(cell line (\d+)(?::(\d+))?(?:; in kept helper [^\s)]+ line \d+(?::\d+)?)?\)$/.exec(rawErrMsg);
        const sourceSnippet = lineMatch && !escapedEditPreflight
          ? formatSourceSnippet(
              Number(lineMatch[1]),
              lineMatch[2] ? Number(lineMatch[2]) : undefined,
              false,
              cellExec.errorSnippetSource ?? effectiveSource,
            )
          : "";
        const errMsg = boundGuestText(rawErrMsg, cellExec.maxOutputTokens, true);
        if (errMsg !== rawErrMsg && !postBoundMeta?.truncated) {
          postBoundMeta = { truncated: true, rawOutputChars: rawErrMsg.length };
        }
        const failedJobHeaderMatch = /^(?:Error:\s*)?Command failed \(job=([^,\n)]+)/.exec(rawErrMsg);
        const failedJobId = failedJobHeaderMatch?.[1];
        const logRec = failedJobId ? failedBashLogs.get(failedJobId) : undefined;
        const matchedBashLog = logRec && logRec.seg === "post" ? logRec : undefined;
        const logPathNote = matchedBashLog
          ? `\n${matchedBashLog.wrapped ? "Rolled tail output log" : "Full output log"}: ${matchedBashLog.path}`
          : "";
        postSections.push(`Error (${cellExec.errorKind ?? "runtime"}): ${errMsg}${sourceSnippet}${logPathNote}${editPreflightHint("post")}`);
        if (!b.preserveVm && barrierBackupArmed && cellExec.errorKind === "runtime" && !cellExec.errorToolName) {
          // QuickJS uses the same message for unknown names and cleared slots. Only give a conditional
          // hint for a mapped reference to a known cell binding, not for typos or TDZ failures.
          const missing = /^ReferenceError: '([$\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)' is not defined \(cell line (\d+):(\d+)\)$/u.exec(rawErrMsg);
          if (missing && cellExec.discardedBindings.includes(missing[1]!)) {
            const line = (cellExec.errorSnippetSource ?? effectiveSource).split(/\r\n|\r|\n|\u2028|\u2029/)[Number(missing[2]) - 1];
            const ref = line?.slice(Number(missing[3]) - 1).match(/^[$\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/u)?.[0];
            if (ref === missing[1]) {
              postSections.push("If this name came from before the barrier, that binding was cleared (preserveVm is off). Recreate the needed value on the new branch; do not repeat the crossing.");
            }
          }
        }
        if (postArgRepairs.length > 0) {
          postSections.push(
            `Arg repair notices (auto-replayed read-only tool; use the repaired schema directly next time):\n${postArgRepairs.map(formatArgRepairNotice).join("\n")}`,
          );
        }
        if (cellExec.lintWarnings.length > 0) {
          postSections.push(
            `Lint hints:\n${cellExec.lintWarnings.map((w) => `- ${w.message}`).join("\n")}`,
          );
        }
        const postLedgerSummary = formatLedgerEntries(postLedgerEntries);
        if (postLedgerSummary) postSections.push(`Effect ledger:\n${postLedgerSummary}`);
        postDeliveredText = postSections.join("\n\n");
        const postErrPrefix = `Error (${cellExec.errorKind ?? "runtime"}): `;
        const postErrRequiredTail = `${logPathNote}${editPreflightHint("post")}`;
        const postErrOtherSections = postSections.slice(postOutText ? 2 : 1);
        const postWait = waitNotice("post");
        const postError = postDeliveredText;
        postReboundWithNotice = (extraNotices: readonly string[]) =>
          deliverErrorWithNotices({
            outText: postOutText || undefined,
            rawErrMsg,
            errPrefix: postErrPrefix,
            sourceSnippet,
            errRequiredTail: postErrRequiredTail,
            otherSections: postErrOtherSections,
            extraNotices: postWait ? [postWait, ...extraNotices] : extraNotices,
            maxOutputTokens: cellExec.maxOutputTokens,
            baseText: postError,
            baseBoundMeta: postBoundMeta,
          });
        if (postWait) {
          const delivered = postReboundWithNotice([]);
          postDeliveredText = delivered.text;
          postBoundMeta = delivered.boundMeta;
        }
      }

      const postPageIds = Array.from(postPageIdSet);
      const postBarrier: BarrierPostResult = {
        tool: b.tool,
        callKey: b.callKey,
        ok: postOk,
        hasContent: postHasContent,
        text: postDeliveredText,
        ...(postSlowCallsOffset !== undefined ? { slowCallsOffset: postSlowCallsOffset } : {}),
        ...(postImages.length > 0 ? { images: postImages } : {}),
        ...(postPageIds.length > 0 ? { pageIds: postPageIds } : {}),
        ...(postVe ? { verifiedEffects: postVe } : {}),
        ...(postErrorKind ? { errorKind: postErrorKind } : {}),
        ...(postErrorCode ? { errorCode: postErrorCode } : {}),
      };
      if (postHasContent && postReboundWithNotice) {
        postBarrier.reboundWithNotice = postReboundWithNotice;
      }

      const barrierBoundMeta = pickDominantBoundMeta(preBoundMeta, postBoundMeta);
      recordCellSummary({
        ok: true,
        text: preText,
        truncated: preTruncated || Boolean(postBoundMeta?.truncated),
        boundMeta: barrierBoundMeta,
        preTruncated,
        preBoundMeta,
        jobPending: jobPendingSeal,
        postBarrier,
        ...(terminalControlResult ? { terminalControl: terminalControlResult.kind } : {}),
      });
      const barrierFacts = buildFacts("pre");
      const postBarrierKvEntries = this.deps.sessionKvStore.drainPostBarrierEntries?.() ?? [];
      return {
        ok: true,
        text: preText,
        ...(preSlowCallsOffset !== undefined ? { slowCallsOffset: preSlowCallsOffset } : {}),
        images: preImages,
        ledger: preLedgerEntries,
        outputs: preOutputs,
        ...(terminalControlResult ? { terminalControl: terminalControlResult } : {}),
        barrierCrossed: {
          tool: b.tool,
          callKey: b.callKey,
          preserveVm: b.preserveVm,
          ...(b.targetId !== undefined ? { targetId: b.targetId } : {}),
        },
        postBarrier,
        ...(postBarrierKeepEntries.length > 0 ? { postBarrierKeepEntries } : {}),
        ...(postBarrierKvEntries.length > 0 ? { postBarrierKvEntries } : {}),
        ...(postBarrierJobIds.length > 0 ? { postBarrierJobIds } : {}),
        ...(barrierHandoffJobIds.length > 0 ? { handoffJobIds: barrierHandoffJobIds } : {}),
        ...(jobPendingSeal ? { jobPending: { jobIds: launchedJobIds } } : {}),
        forgetUsed,
        forgetAllRequested,
        forgetAllIncludeKept,
        ...(preArgRepairs.length > 0 ? { argRepairNotices: preArgRepairs } : {}),
        ...(syntaxRepairNotice ? { syntaxRepairNotice } : {}),
        ...(barrierFacts ? { facts: barrierFacts } : {}),
        ...(touchedPaths.size > 0 ? { touchedPaths } : {}),
        ...(preVe ? { verifiedEffects: preVe } : {}),
        ...(prePageIds.length > 0 ? { pageIds: prePageIds } : {}),
        cellExec,
      };
    }

    // Aborted after crossing a barrier: never commit post-barrier work or terminal controls,
    // and signal SessionController to roll back the armed in-VM barrier backup.
    if (crossedBarrier && signal?.aborted) {
      if (cellExec.ok) {
        cellExec = {
          ...cellExec,
          ok: false,
          value: undefined,
          error: "Cell execution cancelled",
          errorKind: "cancelled",
        };
      }
      pendingTerminal = null;
      jobPendingSeal = false;
      forgetAllRequested = false;
      forgetAllIncludeKept = false;
    }

    // Execute terminal control AFTER guest cell ends (still within outer codemode call, SPEC §1.2.3)
    if (pendingTerminal) {
      const { kind, adapter, args } = pendingTerminal as {
        kind: TerminalControlKind;
        adapter?: ToolAdapterSpec;
        args: unknown[];
      };
      const vars = await this.deps.vm.getVars().catch(() => []);
      const termOutcome = await this.deps.onTerminalControl(
        {
          kind,
          adapter,
          args,
          publishedOutputs: cellExec.outputs,
          ledgerEntries,
          vars,
        },
        signal,
      );
      let autoPageId: string | undefined;
      let termTruncated = false;
      let termBoundMeta: BoundedDeliveryMeta | undefined;
      const sections: string[] = [];
      if (outText) {
        if (termOutcome.isError) {
          sections.push(boundGuestText(outText, cellExec.maxOutputTokens));
        } else {
          const termDelivered = deliverBoundedSections({
            sections: [outText],
            jsonSectionIndex: 0,
            outputJsonSpans: extractTextJsonSpans(cellExec.outputs, 0),
            maxOutputTokens: cellExec.maxOutputTokens,
            keepTailOnFallback: false,
            autoPage: (fullText) =>
              autoPageIfNeeded(
                fullText,
                input.description?.trim() || "cell-output",
                toolCallId,
                "pre",
                false,
                resolveDirectSearchTruncated(cellExec.outputs),
              ),
          });
          termTruncated = termDelivered.truncated;
          autoPageId = termDelivered.pageId;
          termBoundMeta = termDelivered;
          sections.push(termDelivered.text);
        }
      }
      sections.push(termOutcome.text);
      const plainArgRepairs = argRepairNotices.map((n) => n.notice);
      const plainImages = images.map(({ data, mimeType }) => ({ data, mimeType }));
      if (syntaxRepairNotice) {
        sections.push(formatSyntaxRepairNotice(syntaxRepairNotice));
      }
      if (plainArgRepairs.length > 0) {
        sections.push(`Arg repair notices (auto-replayed read-only tool; use the repaired schema directly next time):\n${plainArgRepairs.map(formatArgRepairNotice).join("\n")}`);
      }
      if (!termOutcome.isError) {
        const shadowNote = formatShadowedGlobalsNote();
        if (shadowNote) sections.push(shadowNote);
      }
      const ledgerSummary = ledger.formatSummary();
      if (ledgerSummary) sections.push(`Effect ledger:\n${ledgerSummary}`);
      const joined = sections.join("\n\n");
      recordCellSummary({
        ok: !termOutcome.isError,
        text: joined,
        truncated: termOutcome.isError ? joined.includes("[output truncated") : termTruncated,
        boundMeta: termOutcome.isError ? undefined : termBoundMeta,
        jobPending: false,
        terminalControl: kind,
        ...(termOutcome.isError ? { errorHead: termOutcome.text.split(/\r?\n/, 1)[0] ?? "" } : {}),
      });
      if (!termOutcome.isError && Array.isArray(termOutcome.details?.answers)) {
        for (const a of termOutcome.details.answers as Array<{ question?: unknown; answer?: unknown }>) {
          if (typeof a?.question === "string" && typeof a?.answer === "string") {
            factAnswers.push({ question: a.question, answer: a.answer, seg: "pre" });
            if (factAnswers.length > FACT_MAX_ANSWERS) factAnswers.shift();
          }
        }
      }
      const termFacts = buildFacts();
      const termVe = buildVerifiedEffects();
      return {
        ok: !termOutcome.isError,
        text: joined,
        images: plainImages,
        ledger: ledgerEntries,
        outputs: cellExec.outputs,
        terminalControl: { kind, outcome: termOutcome },
        forgetUsed,
        forgetAllRequested,
        forgetAllIncludeKept,
        ...(plainArgRepairs.length > 0 ? { argRepairNotices: plainArgRepairs } : {}),
        ...(syntaxRepairNotice ? { syntaxRepairNotice } : {}),
        ...(termFacts ? { facts: termFacts } : {}),
        ...(touchedPaths.size > 0 ? { touchedPaths } : {}),
        ...(termVe ? { verifiedEffects: termVe } : {}),
        ...(autoPageId ? { pageId: autoPageId } : {}),
        ...(createdPageIds.size > 0 ? { pageIds: Array.from(createdPageIds) } : {}),
        cellExec,
      };
    }

    if (jobPendingSeal) {
      const sections: string[] = [];
      if (outText) sections.push(boundGuestText(outText, cellExec.maxOutputTokens));
      sections.push(`job_pending: implicit observation budget (${sealedWaitForMs}ms) expired; cell sealed. Active jobs: ${launchedJobIds.join(", ") || "none"}`);
      const plainArgRepairs = argRepairNotices.map((n) => n.notice);
      const plainImages = images.map(({ data, mimeType }) => ({ data, mimeType }));
      if (syntaxRepairNotice) {
        sections.push(formatSyntaxRepairNotice(syntaxRepairNotice));
      }
      if (plainArgRepairs.length > 0) {
        sections.push(`Arg repair notices (auto-replayed read-only tool; use the repaired schema directly next time):\n${plainArgRepairs.map(formatArgRepairNotice).join("\n")}`);
      }
      const shadowNote = formatShadowedGlobalsNote();
      if (shadowNote) sections.push(shadowNote);
      const ledgerSummary = ledger.formatSummary();
      if (ledgerSummary) sections.push(`Effect ledger:\n${ledgerSummary}`);
      const joined = sections.join("\n\n");
      recordCellSummary({
        ok: true,
        text: joined,
        truncated: joined.includes("[output truncated"),
        jobPending: true,
      });
      const jobFacts = buildFacts();
      const jobVe = buildVerifiedEffects();
      return {
        ok: true,
        text: joined,
        images: plainImages,
        ledger: ledgerEntries,
        outputs: cellExec.outputs,
        jobPending: { jobIds: launchedJobIds },
        forgetUsed,
        forgetAllRequested,
        forgetAllIncludeKept,
        ...(plainArgRepairs.length > 0 ? { argRepairNotices: plainArgRepairs } : {}),
        ...(syntaxRepairNotice ? { syntaxRepairNotice } : {}),
        ...(jobFacts ? { facts: jobFacts } : {}),
        ...(touchedPaths.size > 0 ? { touchedPaths } : {}),
        ...(jobVe ? { verifiedEffects: jobVe } : {}),
        cellExec,
      };
    }

    const sections: string[] = [];
    let returnSectionIndex = -1;
    let plainErrBoundMeta: BoundedDeliveryMeta | undefined;
    let plainErrSpec:
      | {
          readonly rawErrMsg: string;
          readonly errPrefix: string;
          readonly sourceSnippet: string;
          readonly errRequiredTail: string;
        }
      | undefined;
    if (outText) {
      if (cellExec.ok) {
        sections.push(outText);
      } else {
        const boundedOut = boundGuestText(outText, cellExec.maxOutputTokens);
        if (boundedOut !== outText) {
          plainErrBoundMeta = { truncated: true, rawOutputChars: outText.length };
        }
        sections.push(boundedOut);
      }
    }

    if (cellExec.ok) {
      if (cellExec.value !== undefined) {
        returnSectionIndex = sections.length;
        sections.push(
          typeof cellExec.value === "string" ? cellExec.value : safeJsonStringify(cellExec.value),
        );
      }
      if (cellExec.shadowedHostGlobals && cellExec.shadowedHostGlobals.length > 0) {
        sections.push(
          `Note: cell-local variables shadowing built-in globals were not persisted: ${cellExec.shadowedHostGlobals.join(", ")}`,
        );
      }
    } else {
      const rawErrMsg = cellExec.error ?? "unknown error";
      const lineMatch = /\(cell line (\d+)(?::(\d+))?(?:; in kept helper [^\s)]+ line \d+(?::\d+)?)?\)$/.exec(rawErrMsg);
      const sourceSnippet = lineMatch && !escapedEditPreflight
        ? formatSourceSnippet(
            Number(lineMatch[1]),
            lineMatch[2] ? Number(lineMatch[2]) : undefined,
            false,
            cellExec.errorSnippetSource ?? effectiveSource,
          )
        : "";
      const errMsg = boundGuestText(rawErrMsg, cellExec.maxOutputTokens, true);
      if (errMsg !== rawErrMsg && !plainErrBoundMeta?.truncated) {
        plainErrBoundMeta = { truncated: true, rawOutputChars: rawErrMsg.length };
      }
      const failedJobHeaderMatch = /^(?:Error:\s*)?Command failed \(job=([^,\n)]+)/.exec(rawErrMsg);
      const matchedBashLog = failedJobHeaderMatch?.[1] ? failedBashLogs.get(failedJobHeaderMatch[1]) : undefined;
      const logPathNote = matchedBashLog
        ? `\n${matchedBashLog.wrapped ? "Rolled tail output log" : "Full output log"}: ${matchedBashLog.path}`
        : "";
      const discarded =
        cellExec.discardedBindings.length > 0
          ? `\nDiscarded bindings: ${cellExec.discardedBindings.join(", ")}`
          : "";
      const errPrefix = `Error (${cellExec.errorKind ?? "runtime"}): `;
      const errRequiredTail = `${logPathNote}${discarded}${editPreflightHint("pre")}`;
      plainErrSpec = { rawErrMsg, errPrefix, sourceSnippet, errRequiredTail };
      sections.push(`${errPrefix}${errMsg}${sourceSnippet}${errRequiredTail}`);
      if (syntaxRepairNotice) {
        sections.push(formatSyntaxRepairNotice(syntaxRepairNotice));
      }
      const plainErrRepairs = argRepairNotices.map((n) => n.notice);
      if (plainErrRepairs.length > 0) {
        sections.push(
          `Arg repair notices (auto-replayed read-only tool; use the repaired schema directly next time):\n${plainErrRepairs.map(formatArgRepairNotice).join("\n")}`,
        );
      }
      if (cellExec.lintWarnings.length > 0) {
        sections.push(
          `Lint hints:\n${cellExec.lintWarnings.map((w) => `- ${w.message}`).join("\n")}`,
        );
      }
      const ledgerSummary = ledger.formatSummary();
      if (ledgerSummary) sections.push(`Effect ledger:\n${ledgerSummary}`);
    }

    const plainOkRepairs = cellExec.ok ? argRepairNotices.map((n) => n.notice) : [];
    const plainOkRepairBlock =
      plainOkRepairs.length > 0
        ? `Arg repair notices (auto-replayed read-only tool; use the repaired schema directly next time):\n${plainOkRepairs.map(formatArgRepairNotice).join("\n")}`
        : undefined;
    const plainOkSyntaxBlock = cellExec.ok && syntaxRepairNotice ? formatSyntaxRepairNotice(syntaxRepairNotice) : undefined;
    const plainOkRetainedBlock = cellExec.ok ? formatRetainedLedgerEntries(ledgerEntries) || undefined : undefined;
    const plainOkSlowBlock = cellExec.ok ? formatSlowLedgerEntries(ledgerEntries) || undefined : undefined;
    const plainOkBaseBlocks = [plainOkRepairBlock, plainOkRetainedBlock, waitNotice("pre")].filter((s): s is string => Boolean(s));
    const plainOkOptionalSuffixes: OptionalDiagnosticSuffix[] = [];
    if (plainOkSyntaxBlock) plainOkOptionalSuffixes.push({ kind: "syntax_repair", text: plainOkSyntaxBlock });
    if (plainOkSlowBlock) plainOkOptionalSuffixes.push({ kind: "slow_calls", text: plainOkSlowBlock });
    const rawJoined = sections.join("\n\n");
    let autoPageId: string | undefined;
    let deliveredText: string;
    let deliveredSlowCallsOffset: number | undefined;
    let wasTruncated: boolean;
    let finalBoundMeta: BoundedDeliveryMeta | undefined;
    let plainReboundWithNotice: ((extraNotices: readonly string[]) => ReboundBoundedDelivery) | undefined;
    if (cellExec.ok && rawJoined.length > 0) {
      let cachedPlainPage: { fullText: string; result: { pageId?: string; pageHint?: string; compactPageHint?: string; scopeLabel?: string } } | undefined;
      const memoPlainAutoPage = (fullText: string, force?: boolean) => {
        if (cachedPlainPage && cachedPlainPage.fullText === fullText && cachedPlainPage.result.pageId) {
          return cachedPlainPage.result;
        }
        const res = autoPageIfNeeded(
          fullText,
          input.description?.trim() || "cell-output",
          toolCallId,
          "pre",
          force,
          resolveDirectSearchTruncated(cellExec.outputs, returnSectionIndex >= 0 ? cellExec.returnUpstreamTruncated : undefined, returnSectionIndex >= 0),
        );
        if (res.pageId) cachedPlainPage = { fullText, result: res };
        return res;
      };
      const runPlainDeliver = (preservedBlocks: readonly string[]) =>
        deliverBoundedSections({
          sections,
          jsonSectionIndex: returnSectionIndex >= 0 ? returnSectionIndex : sections.length === 1 ? 0 : -1,
          outputJsonSpans: outText ? extractTextJsonSpans(cellExec.outputs, 0) : undefined,
          preservedBlocks,
          optionalSuffixes: plainOkOptionalSuffixes,
          maxOutputTokens: cellExec.maxOutputTokens,
          keepTailOnFallback: true,
          autoPage: memoPlainAutoPage,
        });
      const delivered = runPlainDeliver(plainOkBaseBlocks);
      autoPageId = delivered.pageId;
      deliveredText = delivered.text;
      deliveredSlowCallsOffset = delivered.slowCallsOffset;
      wasTruncated = delivered.truncated;
      finalBoundMeta = delivered;
      plainReboundWithNotice = (extraNotices: readonly string[]) => {
        const next = runPlainDeliver([...plainOkBaseBlocks, ...extraNotices]);
        if (next.pageId) createdPageIds.add(next.pageId);
        return {
          text: next.text,
          ...(next.slowCallsOffset !== undefined ? { slowCallsOffset: next.slowCallsOffset } : {}),
          ...(next.pageId ? { pageId: next.pageId } : {}),
          truncated: next.truncated,
          boundMeta: next,
        };
      };
    } else if (cellExec.ok) {
      const okBudget = computeSuccessCharBudget(cellExec.maxOutputTokens);
      const fittedBase = fitPreservedNoticeBlocks(plainOkBaseBlocks, okBudget) ?? "";
      const diag = attachOptionalDiagnosticSuffixes(
        fittedBase,
        plainOkOptionalSuffixes,
        okBudget,
      );
      if (diag.text) {
        deliveredText = diag.text;
        deliveredSlowCallsOffset = diag.slowCallsOffset;
      } else {
        deliveredText = fitPlaceholder("(no output)", okBudget);
      }
      wasTruncated = deliveredText.includes("[output truncated");
      plainReboundWithNotice = (extraNotices: readonly string[]) => {
        const fitted = fitPreservedNoticeBlocks([...plainOkBaseBlocks, ...extraNotices], okBudget) ?? "";
        const next = attachOptionalDiagnosticSuffixes(fitted, plainOkOptionalSuffixes, okBudget);
        const text = next.text || fitPlaceholder("(no output)", okBudget);
        return {
          text,
          ...(next.slowCallsOffset !== undefined ? { slowCallsOffset: next.slowCallsOffset } : {}),
          truncated: text.includes("[output truncated"),
        };
      };
    } else {
      deliveredText = rawJoined || "(no output)";
      wasTruncated = Boolean(plainErrBoundMeta?.truncated) || deliveredText.includes("[output truncated");
      finalBoundMeta = plainErrBoundMeta;
      if (plainErrSpec) {
        const errSpec = plainErrSpec;
        const plainWait = waitNotice("pre");
        const plainErrOtherSections = sections.slice(outText ? 2 : 1);
        plainReboundWithNotice = (extraNotices: readonly string[]) =>
          deliverErrorWithNotices({
            outText: outText || undefined,
            rawErrMsg: errSpec.rawErrMsg,
            errPrefix: errSpec.errPrefix,
            sourceSnippet: errSpec.sourceSnippet,
            errRequiredTail: errSpec.errRequiredTail,
            otherSections: plainErrOtherSections,
            extraNotices: plainWait ? [plainWait, ...extraNotices] : extraNotices,
            maxOutputTokens: cellExec.maxOutputTokens,
            baseText: rawJoined,
            baseBoundMeta: plainErrBoundMeta,
          });
        if (plainWait) {
          const delivered = plainReboundWithNotice([]);
          deliveredText = delivered.text;
          finalBoundMeta = delivered.boundMeta;
          wasTruncated = delivered.truncated;
        }
      }
    }
    recordCellSummary({
      ok: cellExec.ok,
      text: deliveredText,
      truncated: wasTruncated,
      boundMeta: finalBoundMeta,
      jobPending: false,
    });
    const cellFacts = buildFacts();
    const plainFinalImages = images.map(({ data, mimeType }) => ({ data, mimeType }));
    const plainFinalRepairs = argRepairNotices.map((n) => n.notice);
    const finalVe = buildVerifiedEffects();
    return {
      ok: cellExec.ok,
      text: deliveredText,
      ...(deliveredSlowCallsOffset !== undefined ? { slowCallsOffset: deliveredSlowCallsOffset } : {}),
      ...(plainReboundWithNotice ? { reboundWithNotice: plainReboundWithNotice } : {}),
      images: plainFinalImages,
      ledger: ledgerEntries,
      outputs: cellExec.outputs,
      ...(barrierBackupArmed ? { barrierBackupPending: true } : {}),
      forgetUsed,
      forgetAllRequested,
      forgetAllIncludeKept,
      ...(plainFinalRepairs.length > 0 ? { argRepairNotices: plainFinalRepairs } : {}),
      ...(syntaxRepairNotice ? { syntaxRepairNotice } : {}),
      ...(cellFacts ? { facts: cellFacts } : {}),
      ...(touchedPaths.size > 0 ? { touchedPaths } : {}),
      ...(finalVe ? { verifiedEffects: finalVe } : {}),
      ...(autoPageId ? { pageId: autoPageId } : {}),
      ...(createdPageIds.size > 0 ? { pageIds: Array.from(createdPageIds) } : {}),
      cellExec,
    };
  }
}

function unwrapToolOutcome(outcome: NestedToolOutcome): unknown {
  const sc = outcome.structuredContent;
  if (sc !== undefined) {
    if (
      sc &&
      typeof sc === "object" &&
      !Array.isArray(sc) &&
      Array.isArray((sc as { content?: unknown }).content) &&
      !(sc as { isError?: unknown }).isError
    ) {
      const rec = sc as { content: Array<Record<string, unknown>>; structuredContent?: unknown };
      if (rec.structuredContent !== undefined && rec.structuredContent !== null) {
        return rec.structuredContent;
      }
      // Pure text-only MCP envelope `{ content: [{ type: "text", text }], isError? }`:
      // unwrap directly to the joined text string so callers never write `.content[0].text`.
      const extraKeys = Object.keys(rec).filter(
        (k) => k !== "content" && k !== "isError" && k !== "_meta" && k !== "structuredContent",
      );
      if (
        extraKeys.length === 0 &&
        rec.content.length > 0 &&
        rec.content.every((item) => item && typeof item === "object" && item.type === "text" && typeof item.text === "string")
      ) {
        return rec.content.map((item) => item.text as string).join("\n");
      }
    }
    return sc;
  }
  return outcome.text;
}

function safeJsonStringify(value: unknown): string {
  const ancestors: object[] = [];
  try {
    return JSON.stringify(
      value,
      function (this: unknown, _key, v) {
        if (typeof v === "bigint") return `${v}n`;
        if (v && typeof v === "object") {
          const parentIdx = this && typeof this === "object" ? ancestors.indexOf(this as object) : -1;
          if (parentIdx >= 0) ancestors.length = parentIdx + 1;
          else if (ancestors.length > 0 && this !== undefined) ancestors.length = 0;
          if (ancestors.includes(v as object)) return "[Circular]";
          ancestors.push(v as object);
        }
        return v;
      },
      2,
    );
  } catch {
    return String(value);
  }
}

const READ_ONLY_LEDGER_TOOLS = new Set([
  "read",
  "read.hex",
  "grep",
  "find",
  "ffind",
  "session_search",
  "session_read",
  "session_query",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

function isReadOnlyLedgerToolCall(
  toolName: string,
  args: unknown,
  adapters: readonly ToolAdapterSpec[] = DEFAULT_TOOL_ADAPTERS,
): boolean {
  const adapter = findExactAdapterByTool(toolName, adapters);
  if (adapter) return isAdapterReadOnly(adapter, args);
  return READ_ONLY_LEDGER_TOOLS.has(toolName);
}

const CURSOR_ARG_KEYS = [
  "cursor",
  "nextCursor",
  "afterPosition",
  "beforePosition",
  "pageToken",
  "nextPageToken",
  "offset",
  "charOffset",
] as const;

function extractConsumedCursorTokens(args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const rec = args as Record<string, unknown>;
  const tokens: string[] = [];
  for (const key of CURSOR_ARG_KEYS) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      tokens.push(val.trim());
    } else if (typeof val === "number" && Number.isFinite(val)) {
      tokens.push(String(val));
    }
  }
  return tokens;
}

interface TruncationContinuationIdentity {
  readonly toolName: string;
  readonly seg: BarrierSegment;
  readonly rawCursor?: string;
  readonly compositeNext?: Record<string, string | number | boolean>;
  readonly targetKey?: string;
  readonly unconsumableReason?: string;
}

interface DetectedOutcomeTruncation {
  readonly info: EffectTruncationInfo;
  readonly rawCursor?: string;
  readonly compositeNext?: Record<string, string | number | boolean>;
  readonly unconsumableReason?: string;
}

const CONTINUATION_TARGET_KEYS = [
  "ref",
  "path",
  "file",
  "id",
  "threadId",
  "session",
  "sessionPath",
  "itemId",
  "environmentId",
  "projectId",
] as const;

function extractContinuationTargetKey(
  toolName: string,
  args: unknown,
  compositeNext: Record<string, string | number | boolean>,
): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const rec = args as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of CONTINUATION_TARGET_KEYS) {
    if (key in compositeNext) continue;
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      const trimmed = val.trim();
      const norm = toolName === "acm_read" && key === "ref" ? trimmed.toUpperCase() : trimmed;
      parts.push(`${key}=${norm}`);
    } else if (typeof val === "number" && Number.isFinite(val)) {
      parts.push(`${key}=${val}`);
    }
  }
  return parts.join("\0");
}

function matchesCompositeNextArgs(
  toolName: string,
  args: Record<string, unknown>,
  compositeNext: Record<string, string | number | boolean>,
): boolean {
  for (const [key, expected] of Object.entries(compositeNext)) {
    const actual = args[key];
    if (typeof expected === "string") {
      if (typeof actual !== "string" || actual.trim() !== expected) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  if (toolName === "acm_read" || toolName === "page") {
    if (!("limit" in compositeNext)) {
      const actualLimit = args.limit;
      if (actualLimit !== undefined && actualLimit !== 0) return false;
    }
    if (Boolean(args.lineNumbers) !== Boolean(compositeNext.lineNumbers)) {
      return false;
    }
    if (toolName === "page") {
      const expectedCharOffset = typeof compositeNext.charOffset === "number" ? compositeNext.charOffset : 0;
      const actualCharOffset = typeof args.charOffset === "number" ? args.charOffset : 0;
      if (actualCharOffset !== expectedCharOffset) return false;
    }
  }
  return true;
}

function parseStructuredFindOutput(
  text: string,
  includeRaw: boolean,
  details?: Record<string, unknown>,
  resolvedPathsOverride?: string[],
  resolvePathLine?: (line: string) => string,
): { paths: string[]; cursor?: string; truncated: boolean; raw?: string } {
  if (resolvedPathsOverride !== undefined) {
    return { paths: resolvedPathsOverride, truncated: false, ...(includeRaw ? { raw: text } : {}) };
  }
  const paths: string[] = [];
  let cursor: string | undefined;
  const detailsTrunc = details?.truncation as { truncated?: boolean } | undefined;
  let truncated =
    typeof details?.resultLimitReached === "number" ||
    details?.hasMore === true ||
    details?.truncated === true ||
    Boolean(detailsTrunc?.truncated);
  if (text !== FIND_NO_MATCH) {
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const cursorMatch =
        /^(?:\[)?(?:Continue with )?cursor="([^"]+)"(?:\])?$/i.exec(trimmed) ??
        /^\[[^\]]*\bcursor="([^"]+)"[^\]]*\]$/i.exec(trimmed);
      if (cursorMatch) {
        cursor = cursorMatch[1];
        truncated = true;
        continue;
      }
      if (
        /^\[(?:\d+\s+(?:more match|results?\s+limit\s+reached)|[0-9.]+(?:B|KB|MB|GB)\s+limit\s+reached|Query "|Showing\s|Truncated\s)[^\]]*\]$/i.test(trimmed) ||
        /^(?:Showing\s+(?:\d+\s+\S+|(?:first|top)\s+\d+\b)|Truncated\s+(?:output|to\s+\d+|at\s+\d+|after\s+\d+|by\s+\d+|results?)\b)(?!.*[/\\])/i.test(trimmed)
      ) {
        const cappedMatch = /\bOutput capped at (\d+)\/(\d+)\b/i.exec(trimmed);
        if (
          /more match|truncated|limit reached/i.test(trimmed) ||
          (cappedMatch !== null && Number(cappedMatch[1]) < Number(cappedMatch[2]))
        ) {
          truncated = true;
        }
        continue;
      }
      paths.push(resolvePathLine ? resolvePathLine(trimmed) : trimmed);
    }
  }
  return {
    paths,
    ...(cursor ? { cursor } : {}),
    truncated,
    ...(includeRaw ? { raw: text } : {}),
  };
}

function detectReadHexDefaultWindowTruncation(
  args: unknown,
  sc?: Record<string, unknown>,
): EffectTruncationInfo | undefined {
  const argRec =
    args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : undefined;
  if (!argRec || argRec.hex !== true || argRec.maxBytes !== undefined) return undefined;
  if (!sc || typeof sc.hex !== "string" || typeof sc.totalBytes !== "number") return undefined;
  const byteCount = typeof sc.bytes === "number" ? sc.bytes : sc.hex.length / 2;
  const start =
    typeof sc.offsetBytes === "number"
      ? sc.offsetBytes
      : typeof argRec.offsetBytes === "number"
        ? argRec.offsetBytes
        : 0;
  if (start + byteCount < sc.totalBytes) {
    return { reason: `read ${byteCount}/${sc.totalBytes} bytes`, next: `offsetBytes=${start + byteCount}` };
  }
  return undefined;
}

function detectGrepOutcomeTruncation(outcome: NestedToolOutcome): {
  isTruncated: boolean;
  info?: EffectTruncationInfo;
  rawCursor?: string;
  reason?: string;
  unconsumableReason?: string;
} {
  const parsed = parseStructuredGrepOutput(outcome.text);
  const perFileCapReason = detectFffGrepPerFileCapNotice(outcome.text);
  const detailsTruncated = Boolean(
    outcome.details?.linesTruncated === true ||
      outcome.details?.matchLimitReached !== undefined ||
      (outcome.details?.truncation &&
        typeof outcome.details.truncation === "object" &&
        (outcome.details.truncation as { truncated?: unknown }).truncated === true),
  );
  const rawCursor = typeof parsed.cursor === "string" && parsed.cursor.trim() ? parsed.cursor.trim() : undefined;
  const isTruncated = detailsTruncated || parsed.truncated || Boolean(rawCursor) || Boolean(perFileCapReason);
  const unconsumableParts: string[] = [];
  if (perFileCapReason) unconsumableParts.push(perFileCapReason);
  if (outcome.details?.linesTruncated === true) unconsumableParts.push("lines truncated");
  const unconsumableReason = unconsumableParts.length > 0 ? unconsumableParts.join("; ") : undefined;
  const reasonParts: string[] = [];
  if (outcome.details?.matchLimitReached !== undefined) {
    reasonParts.push(`match limit (${outcome.details.matchLimitReached}) reached`);
  }
  if (unconsumableReason) reasonParts.push(unconsumableReason);
  const reason = reasonParts.length > 0 ? reasonParts.join("; ") : undefined;
  if (!isTruncated) return { isTruncated: false };
  return {
    isTruncated: true,
    ...(rawCursor ? { rawCursor } : {}),
    ...(reason ? { reason } : {}),
    ...(unconsumableReason ? { unconsumableReason } : {}),
    info: {
      ...(rawCursor ? { cursor: rawCursor } : {}),
      ...(reason ? { reason } : {}),
    },
  };
}

function detectFindOutcomeTruncation(outcome: NestedToolOutcome): {
  isTruncated: boolean;
  info?: EffectTruncationInfo;
  rawCursor?: string;
} {
  const sc = outcome.structuredContent;
  const parsed = parseStructuredFindOutput(outcome.text, false, outcome.details);
  const detailsTrunc = outcome.details?.truncation as { truncated?: unknown } | undefined;
  const scCursor = typeof sc?.cursor === "string" && sc.cursor.trim() ? sc.cursor.trim() : undefined;
  const isTruncated = Boolean(
    outcome.details?.resultLimitReached !== undefined ||
      outcome.details?.truncated === true ||
      outcome.details?.hasMore === true ||
      detailsTrunc?.truncated === true ||
      sc?.truncated === true ||
      sc?.hasMore === true ||
      parsed.truncated === true,
  );
  if (!isTruncated) return { isTruncated: false };
  const rawCursor =
    scCursor ?? (typeof parsed.cursor === "string" && parsed.cursor.trim() ? parsed.cursor.trim() : undefined);
  const reason =
    outcome.details?.resultLimitReached !== undefined
      ? `result limit (${outcome.details.resultLimitReached}) reached`
      : undefined;
  return {
    isTruncated: true,
    ...(rawCursor ? { rawCursor } : {}),
    info: {
      ...(rawCursor ? { cursor: rawCursor } : {}),
      ...(reason ? { reason } : {}),
    },
  };
}

const SPECIALIZED_TRUNCATION_TOOLS = new Set(["write", "edit"]);

function extractCursorAndNextFromRecord(rec: Record<string, unknown>): {
  cursor?: string;
  next?: string;
  compositeNext?: Record<string, string | number | boolean>;
} {
  let cursor: string | undefined;
  for (const key of ["cursor", "nextCursor", "nextPosition", "nextOffset", "nextPageToken"] as const) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      cursor = val.trim();
      break;
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      cursor = String(val);
      break;
    }
  }
  let next: string | undefined;
  let compositeNext: Record<string, string | number | boolean> | undefined;
  if (rec.next !== undefined && rec.next !== null) {
    if (typeof rec.next === "string" && rec.next.trim()) {
      next = rec.next.trim();
      if (!cursor) cursor = next;
    } else if (typeof rec.next === "number" && Number.isFinite(rec.next)) {
      next = String(rec.next);
      if (!cursor) cursor = next;
    } else if (typeof rec.next === "object" && !Array.isArray(rec.next)) {
      const nextRec = rec.next as Record<string, unknown>;
      const fields: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(nextRec)) {
        if (typeof v === "string" && v.trim()) fields[k] = v.trim();
        else if (typeof v === "number" && Number.isFinite(v)) fields[k] = v;
        else if (typeof v === "boolean") fields[k] = v;
      }
      const fieldKeys = Object.keys(fields);
      if (fieldKeys.length > 0) {
        if (!cursor && fieldKeys.length === 1 && (fieldKeys[0] === "cursor" || fieldKeys[0] === "nextCursor")) {
          cursor = String(fields[fieldKeys[0]!]);
        } else {
          compositeNext = fields;
        }
      }
      try {
        const serialized = JSON.stringify(nextRec);
        if (serialized && serialized.length <= 120) next = serialized;
      } catch {
        // ignore non-serializable next hint
      }
    }
  }
  return {
    ...(cursor ? { cursor } : {}),
    ...(next ? { next } : {}),
    ...(compositeNext ? { compositeNext } : {}),
  };
}

function detectTruncationFromRecord(rec: Record<string, unknown>): DetectedOutcomeTruncation | undefined {
  const nestedTrunc =
    rec.truncation && typeof rec.truncation === "object" && !Array.isArray(rec.truncation)
      ? (rec.truncation as { truncated?: unknown })
      : undefined;
  const isTrunc =
    rec.truncated === true ||
    rec.hasMore === true ||
    rec.partial === true ||
    nestedTrunc?.truncated === true;
  if (!isTrunc) return undefined;
  const { cursor, next, compositeNext } = extractCursorAndNextFromRecord(rec);
  const reason =
    rec.partial === true && rec.truncated !== true && rec.hasMore !== true
      ? "partial results"
      : rec.hasMore === true && rec.truncated !== true
        ? "hasMore"
        : undefined;
  return {
    info: {
      ...(reason ? { reason } : {}),
      ...(cursor ? { cursor } : {}),
      ...(next ? { next } : {}),
    },
    ...(cursor ? { rawCursor: cursor } : {}),
    ...(compositeNext ? { compositeNext } : {}),
  };
}

function buildBashTruncationInfo(
  isQuiet: boolean,
  outputBytes?: number,
  outputLogPath?: string,
  logWrapped = false,
): EffectTruncationInfo {
  return {
    reason: isQuiet
      ? "output truncated (quiet)"
      : logWrapped
        ? "output truncated (log wrapped)"
        : "output truncated",
    ...(outputBytes !== undefined ? { outputBytes } : {}),
    ...(!isQuiet && outputLogPath !== undefined
      ? { outputLogPath, ...(logWrapped ? { logWrapped: true } : {}) }
      : {}),
  };
}

function detectRunOutcomeTruncation(
  toolName: string,
  outcome: NestedToolOutcome,
  isQuiet: boolean,
  args?: unknown,
): DetectedOutcomeTruncation | undefined {
  if (toolName === "bash") {
    const sc = outcome.structuredContent;
    if (sc?.truncated !== true) return undefined;
    return {
      info: buildBashTruncationInfo(
        isQuiet,
        typeof sc.outputBytes === "number" ? sc.outputBytes : undefined,
        typeof sc.outputLogPath === "string" ? sc.outputLogPath : undefined,
        sc.logWrapped === true,
      ),
    };
  }
  if (toolName === "read") {
    const nestedTrunc =
      outcome.details?.truncation && typeof outcome.details.truncation === "object"
        ? (outcome.details.truncation as { truncated?: unknown })
        : undefined;
    if (
      outcome.details?.truncated === true ||
      nestedTrunc?.truncated === true ||
      outcome.structuredContent?.truncated === true
    ) {
      return { info: { reason: "output truncated" } };
    }
    const hexTrunc = detectReadHexDefaultWindowTruncation(args, outcome.structuredContent);
    return hexTrunc ? { info: hexTrunc } : undefined;
  }
  if (toolName === "grep") {
    const g = detectGrepOutcomeTruncation(outcome);
    return g.info
      ? {
          info: g.info,
          ...(g.rawCursor ? { rawCursor: g.rawCursor } : {}),
          ...(g.unconsumableReason ? { unconsumableReason: g.unconsumableReason } : {}),
        }
      : undefined;
  }
  if (toolName === "find" || toolName === "ffind") {
    const f = detectFindOutcomeTruncation(outcome);
    return f.info ? { info: f.info, ...(f.rawCursor ? { rawCursor: f.rawCursor } : {}) } : undefined;
  }
  if (SPECIALIZED_TRUNCATION_TOOLS.has(toolName)) return undefined;

  if (outcome.details && typeof outcome.details === "object") {
    const hit = detectTruncationFromRecord(outcome.details);
    if (hit) return hit;
  }
  if (outcome.structuredContent && typeof outcome.structuredContent === "object") {
    const hit = detectTruncationFromRecord(outcome.structuredContent);
    if (hit) return hit;
  }
  const unwrapped = unwrapToolOutcome(outcome);
  if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
    return detectTruncationFromRecord(unwrapped as Record<string, unknown>);
  }
  return undefined;
}
const DEFAULT_MAX_OUTPUT_CHARS = 48_000;

function computeCharBudget(maxOutputTokens?: number): number {
  return maxOutputTokens !== undefined && maxOutputTokens > 0
    ? Math.max(128, Math.floor(maxOutputTokens * 4))
    : DEFAULT_MAX_OUTPUT_CHARS;
}

function computeSuccessCharBudget(maxOutputTokens?: number): number {
  return maxOutputTokens !== undefined && maxOutputTokens > 0
    ? Math.floor(maxOutputTokens * 4)
    : DEFAULT_MAX_OUTPUT_CHARS;
}

function fitPlaceholder(placeholder: string, charBudget: number): string {
  if (charBudget <= 0) return "";
  return placeholder.length <= charBudget
    ? placeholder
    : sliceCodePointsAtOffsets(placeholder, 0, charBudget);
}

function makeTruncNoticeBase(originalLength: number, maxOutputTokens?: number): string {
  return maxOutputTokens !== undefined && maxOutputTokens > 0
    ? `… [output truncated to max_output_tokens=${maxOutputTokens}; original length ${originalLength} chars]`
    : `… [output truncated at default ${DEFAULT_MAX_OUTPUT_CHARS} chars (original ${originalLength} chars); pass // @options: {"max_output_tokens": ...} or slice/preview in JS]`;
}

interface BoundedDeliveryMeta {
  readonly truncated: boolean;
  readonly rawOutputChars: number;
  readonly truncationMode?: "compacted" | "structured" | "fallback";
  readonly truncationDetail?: string;
  readonly autoPaged?: boolean;
}

function pickDominantBoundMeta(
  pre?: BoundedDeliveryMeta,
  post?: BoundedDeliveryMeta,
): BoundedDeliveryMeta | undefined {
  if (!pre) return post;
  if (!post) return pre;
  if (post.truncated && !pre.truncated) return post;
  if (pre.truncated && !post.truncated) return pre;
  if (post.truncationMode && !pre.truncationMode) return post;
  if (pre.truncationMode && !post.truncationMode) return pre;
  return post.rawOutputChars >= pre.rawOutputChars ? post : pre;
}

type StructuredBoundAttempt =
  | { readonly ok: true; readonly json: string; readonly notice: string; readonly phase: string }
  | { readonly ok: false; readonly fallbackReason: string };

function tryBoundStructuredJson(opts: {
  readonly jsonText: string;
  readonly sectionBudget: number;
  readonly noticeBase: string;
  readonly pageHint?: string;
  readonly label: string;
}): StructuredBoundAttempt {
  const { jsonText, sectionBudget, noticeBase, pageHint, label } = opts;
  if (!looksLikeJsonContainer(jsonText)) return { ok: false, fallbackReason: "not_json_container" };
  const fixedNoticeLen = noticeBase.length + (pageHint ? 1 + pageHint.length : 0);
  const avail = sectionBudget - fixedNoticeLen - 1;
  if (avail < 64) return { ok: false, fallbackReason: "budget_too_small" };
  const summaryReserve = Math.min(768, Math.floor(avail * 0.25));
  const jsonBudget = avail - summaryReserve;
  const shortened = shortenStructuredJson(jsonText, jsonBudget);
  if (shortened.report.mode !== "structured") {
    return { ok: false, fallbackReason: shortened.report.fallbackReason ?? shortened.report.mode };
  }
  const maxNoticeChars = sectionBudget - shortened.text.length - 1;
  if (maxNoticeChars < fixedNoticeLen) return { ok: false, fallbackReason: "notice_over_budget" };
  const notice = fitStructuredNotice({
    noticeBase,
    report: shortened.report,
    pageHint,
    maxNoticeChars,
    label,
  });
  if (shortened.text.length + 1 + notice.length > sectionBudget) {
    return { ok: false, fallbackReason: "notice_over_budget" };
  }
  return { ok: true, json: shortened.text, notice, phase: shortened.report.phase ?? "strings" };
}

interface TextJsonSpan {
  readonly sectionIndex: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function extractTextJsonSpans(
  outputs: readonly CellOutputEvent[],
  sectionIndex: number,
): TextJsonSpan[] {
  const texts = outputs.filter((o) => o.kind === "text").map((o) => o.text);
  if (texts.length === 0) return [];
  if (texts.length === 1) {
    const t = texts[0]!;
    return t.length > 0 && looksLikeJsonContainer(t)
      ? [{ sectionIndex, start: 0, end: t.length, text: t }]
      : [];
  }
  const spans: TextJsonSpan[] = [];
  let cursor = 0;
  for (let i = 0; i < texts.length; i++) {
    if (i > 0) cursor += 1;
    const header = `==> text ${i + 1}/${texts.length} <==\n`;
    cursor += header.length;
    const t = texts[i]!;
    const start = cursor;
    const end = start + t.length;
    if (t.length > 0 && looksLikeJsonContainer(t)) {
      spans.push({ sectionIndex, start, end, text: t });
    }
    cursor = end;
  }
  return spans;
}

function applySpanReplacements(
  sections: readonly string[],
  replacements: ReadonlyArray<{ readonly span: TextJsonSpan; readonly replacement: string }>,
): string[] {
  const bySection = new Map<number, Array<{ readonly span: TextJsonSpan; readonly replacement: string }>>();
  for (const item of replacements) {
    const list = bySection.get(item.span.sectionIndex);
    if (list) list.push(item);
    else bySection.set(item.span.sectionIndex, [item]);
  }
  const next = sections.slice();
  for (const [secIdx, items] of bySection) {
    items.sort((a, b) => b.span.start - a.span.start);
    let sec = next[secIdx]!;
    for (const { span, replacement } of items) {
      sec = sec.slice(0, span.start) + replacement + sec.slice(span.end);
    }
    next[secIdx] = sec;
  }
  return next;
}

function fitOptionalDiagnosticBlock(block: string, maxChars: number): string | null {
  if (maxChars <= 0) return null;
  if (block.length <= maxChars) return block;
  if (block.startsWith("[slow calls: ") && block.endsWith("]")) {
    const inner = block.slice("[slow calls: ".length, -1);
    const items = inner.split(", ");
    let existingMore = 0;
    const moreMatch = /^\+(\d+) more >=([^,]+)$/.exec(items[items.length - 1] ?? "");
    let thresh = "1.0s";
    if (moreMatch) {
      existingMore = Number(moreMatch[1]);
      thresh = moreMatch[2]!;
      items.pop();
    }
    for (let keep = items.length - 1; keep >= 1; keep--) {
      const omitted = existingMore + (items.length - keep);
      const candidate = `[slow calls: ${items.slice(0, keep).join(", ")}, +${omitted} more >=${thresh}]`;
      if (candidate.length <= maxChars) return candidate;
      const shortCandidate = `[slow calls: ${items.slice(0, keep).join(", ")}, +${omitted} more]`;
      if (shortCandidate.length <= maxChars) return shortCandidate;
    }
    const countOnly = `[slow calls: ${items.length + existingMore} >=${thresh}]`;
    return countOnly.length <= maxChars ? countOnly : null;
  }
  const firstLine = block.split(/\r?\n/, 1)[0] ?? block;
  if (firstLine.length <= maxChars) return firstLine;
  if (maxChars >= 28) {
    return `${sliceCodePointsAtOffsets(firstLine, 0, maxChars - 3)}...`;
  }
  return null;
}

interface OptionalDiagnosticSuffix {
  readonly kind: "syntax_repair" | "slow_calls";
  readonly text: string;
}

function attachOptionalDiagnosticSuffixes(
  baseText: string,
  optionalSuffixes: readonly OptionalDiagnosticSuffix[] | undefined,
  totalBudget: number,
): { readonly text: string; readonly slowCallsOffset?: number } {
  if (!optionalSuffixes || optionalSuffixes.length === 0) return { text: baseText };
  let out = baseText;
  let slowCallsOffset: number | undefined;
  for (const item of optionalSuffixes) {
    if (!item.text) continue;
    const sep = out.length > 0 ? "\n\n" : "";
    const remaining = totalBudget - out.length - sep.length;
    if (remaining <= 0) break;
    const fitted = fitOptionalDiagnosticBlock(item.text, remaining);
    if (fitted) {
      const startOffset = out.length + sep.length;
      out = `${out}${sep}${fitted}`;
      if (item.kind === "slow_calls") {
        slowCallsOffset = startOffset;
      }
    }
  }
  return slowCallsOffset !== undefined ? { text: out, slowCallsOffset } : { text: out };
}

function fitPreservedNoticeBlocks(blocks: readonly string[], budget: number): string | undefined {
  if (budget <= 0 || blocks.length === 0) return undefined;
  let out = "";
  for (const raw of blocks) {
    const block = raw.trim();
    if (!block) continue;
    const sep = out.length > 0 ? "\n\n" : "";
    if (out.length + sep.length + block.length <= budget) {
      out = `${out}${sep}${block}`;
    }
  }
  return out || undefined;
}

function deliverErrorWithNotices(opts: {
  readonly outText?: string;
  readonly rawErrMsg: string;
  readonly errPrefix: string;
  readonly sourceSnippet: string;
  readonly errRequiredTail: string;
  readonly otherSections: readonly string[];
  readonly extraNotices: readonly string[];
  readonly maxOutputTokens?: number;
  readonly baseText: string;
  readonly baseBoundMeta?: BoundedDeliveryMeta;
}): ReboundBoundedDelivery {
  const errBudget = computeCharBudget(opts.maxOutputTokens);
  const asResult = (text: string, boundMeta?: BoundedDeliveryMeta): ReboundBoundedDelivery => ({
    text,
    truncated: Boolean(boundMeta?.truncated) || text.includes("[output truncated"),
    ...(boundMeta ? { boundMeta } : {}),
  });

  let noticeText = fitPreservedNoticeBlocks(opts.extraNotices, errBudget);
  if (!noticeText) return asResult(opts.baseText, opts.baseBoundMeta);
  const naive = opts.baseText.length > 0 ? `${opts.baseText}\n\n${noticeText}` : noticeText;
  if (naive.length <= errBudget) return asResult(naive, opts.baseBoundMeta);

  const otherJoined = opts.otherSections.join("\n\n");
  const otherOverhead = otherJoined ? otherJoined.length + 2 : 0;
  const minErr = Math.min(opts.rawErrMsg.length, makeTruncNoticeBase(opts.rawErrMsg.length, opts.maxOutputTokens).length + 34);
  const fixedFor = (tail: string, notice?: string) =>
    opts.errPrefix.length + tail.length + otherOverhead + (notice ? notice.length + 2 : 0);

  let errTail = `${opts.sourceSnippet}${opts.errRequiredTail}`;
  if (errBudget - fixedFor(errTail, noticeText) < minErr && opts.sourceSnippet) {
    errTail = opts.errRequiredTail;
  }
  if (errBudget - fixedFor(errTail, noticeText) < minErr) {
    noticeText = fitPreservedNoticeBlocks(opts.extraNotices, errBudget - fixedFor(errTail) - minErr - 2);
  }
  const guestAvail = errBudget - fixedFor(errTail, noticeText);
  if (guestAvail < Math.min(opts.rawErrMsg.length, 16)) {
    return asResult(opts.baseText.length > errBudget ? naive : opts.baseText, opts.baseBoundMeta);
  }

  const errAvail = Math.min(opts.rawErrMsg.length, guestAvail);
  const errStr = boundGuestTextWithBudget(opts.rawErrMsg, errAvail, opts.maxOutputTokens, true);
  const outAvail = opts.outText ? guestAvail - errStr.length - 2 : 0;
  const outStr = opts.outText && outAvail >= 16 ? boundGuestTextWithBudget(opts.outText, outAvail, opts.maxOutputTokens, false) : "";
  const parts = [outStr, `${opts.errPrefix}${errStr}${errTail}`, otherJoined, noticeText].filter(Boolean);
  const text = parts.join("\n\n");
  const outTrunc = Boolean(opts.outText) && outStr !== opts.outText;
  const errTrunc = errStr !== opts.rawErrMsg;
  const rawMax = Math.max(outTrunc && opts.outText ? opts.outText.length : 0, errTrunc ? opts.rawErrMsg.length : 0);
  const boundMeta = outTrunc || errTrunc ? { truncated: true, rawOutputChars: rawMax } : opts.baseBoundMeta;
  return asResult(text, boundMeta);
}

function deliverBoundedSections(opts: {
  readonly sections: readonly string[];
  readonly jsonSectionIndex: number;
  readonly outputJsonSpans?: readonly TextJsonSpan[];
  readonly preservedSuffix?: string;
  readonly preservedBlocks?: readonly string[];
  readonly optionalSuffixes?: readonly OptionalDiagnosticSuffix[];
  readonly maxOutputTokens?: number;
  readonly keepTailOnFallback: boolean;
  readonly autoPage: (fullText: string, force?: boolean) => { pageId?: string; pageHint?: string; compactPageHint?: string; scopeLabel?: string };
}): BoundedDeliveryMeta & { readonly text: string; readonly pageId?: string; readonly slowCallsOffset?: number } {
  const { optionalSuffixes, ...coreOpts } = opts;
  const totalBudget = computeSuccessCharBudget(opts.maxOutputTokens);
  const core = deliverBoundedSectionsCore(coreOpts);
  if (!optionalSuffixes || optionalSuffixes.length === 0) return core;
  const withOpt = attachOptionalDiagnosticSuffixes(core.text, optionalSuffixes, totalBudget);
  return withOpt.text === core.text && withOpt.slowCallsOffset === undefined
    ? core
    : { ...core, text: withOpt.text, ...(withOpt.slowCallsOffset !== undefined ? { slowCallsOffset: withOpt.slowCallsOffset } : {}) };
}

function deliverBoundedSectionsCore(opts: {
  readonly sections: readonly string[];
  readonly jsonSectionIndex: number;
  readonly outputJsonSpans?: readonly TextJsonSpan[];
  readonly preservedSuffix?: string;
  readonly preservedBlocks?: readonly string[];
  readonly maxOutputTokens?: number;
  readonly keepTailOnFallback: boolean;
  readonly autoPage: (fullText: string, force?: boolean) => { pageId?: string; pageHint?: string; compactPageHint?: string; scopeLabel?: string };
}): BoundedDeliveryMeta & { readonly text: string; readonly pageId?: string } {
  const { sections, jsonSectionIndex, outputJsonSpans, preservedBlocks, maxOutputTokens, keepTailOnFallback, autoPage } = opts;
  const totalBudget = computeSuccessCharBudget(maxOutputTokens);
  const preservedSuffix = preservedBlocks
    ? fitPreservedNoticeBlocks(preservedBlocks, totalBudget)
    : opts.preservedSuffix && opts.preservedSuffix.length <= totalBudget
      ? opts.preservedSuffix
      : undefined;
  const fullBody = sections.join("\n\n");
  const fullWithSuffix = preservedSuffix ? `${fullBody}\n\n${preservedSuffix}` : fullBody;
  if (fullWithSuffix.length <= totalBudget) {
    return { text: fullWithSuffix, truncated: false, rawOutputChars: fullWithSuffix.length };
  }

  const suffixOverhead = preservedSuffix ? preservedSuffix.length + 2 : 0;
  const bodyBudget = preservedSuffix ? Math.max(0, totalBudget - suffixOverhead) : totalBudget;
  const attachSuffix = (bodyText: string): string =>
    preservedSuffix ? `${bodyText}\n\n${preservedSuffix}` : bodyText;

  const candidateJson =
    jsonSectionIndex >= 0 && jsonSectionIndex < sections.length
      ? sections[jsonSectionIndex]!
      : undefined;
  const candidateSpan: TextJsonSpan | undefined =
    candidateJson !== undefined && looksLikeJsonContainer(candidateJson)
      ? { sectionIndex: jsonSectionIndex, start: 0, end: candidateJson.length, text: candidateJson }
      : undefined;

  const allJsonSpans: TextJsonSpan[] = [];
  if (candidateSpan) allJsonSpans.push(candidateSpan);
  if (outputJsonSpans) {
    for (const span of outputJsonSpans) {
      if (span.sectionIndex < 0 || span.sectionIndex >= sections.length) continue;
      if (sections[span.sectionIndex]!.slice(span.start, span.end) !== span.text) continue;
      if (
        candidateSpan &&
        span.sectionIndex === candidateSpan.sectionIndex &&
        span.start === candidateSpan.start &&
        span.end === candidateSpan.end
      ) {
        continue;
      }
      allJsonSpans.push(span);
    }
  }

  // Phase 0: lossless whitespace compaction when pretty-printing alone pushed JSON over budget.
  for (const span of allJsonSpans) {
    const spanRemBudget = bodyBudget - (fullBody.length - span.text.length);
    if (spanRemBudget < 2) continue;
    const compacted = tryCompactJsonContainerLosslessly(span.text, spanRemBudget);
    if (compacted !== null) {
      const next = applySpanReplacements(sections, [{ span, replacement: compacted }]);
      const joined = next.join("\n\n");
      if (joined.length <= bodyBudget) {
        return { text: attachSuffix(joined), truncated: false, rawOutputChars: fullWithSuffix.length, truncationMode: "compacted" };
      }
    }
  }

  const compactedBySpan = new Map<TextJsonSpan, string>();
  if (allJsonSpans.length >= 2) {
    let savedChars = 0;
    for (const span of allJsonSpans) {
      const cap = Math.min(span.text.length - 1, bodyBudget);
      if (cap < 2) continue;
      const compacted = tryCompactJsonContainerLosslessly(span.text, cap);
      if (compacted !== null && compacted.length < span.text.length) {
        compactedBySpan.set(span, compacted);
        savedChars += span.text.length - compacted.length;
        if (fullBody.length - savedChars <= bodyBudget) {
          const reps = Array.from(compactedBySpan.entries()).map(([s, replacement]) => ({ span: s, replacement }));
          const joined = applySpanReplacements(sections, reps).join("\n\n");
          if (joined.length <= bodyBudget) {
            return { text: attachSuffix(joined), truncated: false, rawOutputChars: fullWithSuffix.length, truncationMode: "compacted" };
          }
        }
      }
    }
  }

  // Real truncation needed: page full body first so @pN holds the lossless text.
  const paged = autoPage(fullBody, true);
  let fallbackReason: string | undefined;

  const structuredTarget: TextJsonSpan | undefined =
    candidateSpan ??
    allJsonSpans.reduce<TextJsonSpan | undefined>(
      (best, cur) => (!best || cur.text.length > best.text.length ? cur : best),
      undefined,
    );

  if (structuredTarget !== undefined) {
    const otherReps: Array<{ readonly span: TextJsonSpan; readonly replacement: string }> = [];
    for (const [span, replacement] of compactedBySpan) {
      if (span !== structuredTarget) otherReps.push({ span, replacement });
    }
    const baseSections = otherReps.length > 0 ? applySpanReplacements(sections, otherReps) : sections;
    const baseBodyLen = baseSections.join("\n\n").length;
    const remBudget = bodyBudget - (baseBodyLen - structuredTarget.text.length);
    if (remBudget < 64) {
      fallbackReason = "budget_too_small";
    } else {
      const noticeBase = makeTruncNoticeBase(fullBody.length, maxOutputTokens);
      const isWholeSingleSection =
        sections.length === 1 &&
        structuredTarget.start === 0 &&
        structuredTarget.end === sections[0]!.length;
      let structured = tryBoundStructuredJson({
        jsonText: structuredTarget.text,
        sectionBudget: remBudget,
        noticeBase,
        pageHint: paged.pageHint,
        label: isWholeSingleSection ? "structured JSON" : "structured return JSON",
      });
      if (!structured.ok && paged.compactPageHint && paged.compactPageHint !== paged.pageHint) {
        structured = tryBoundStructuredJson({
          jsonText: structuredTarget.text,
          sectionBudget: remBudget,
          noticeBase,
          pageHint: paged.compactPageHint,
          label: isWholeSingleSection ? "structured JSON" : "structured return JSON",
        });
      }
      if (structured.ok) {
        const allReps = [...otherReps, { span: structuredTarget, replacement: structured.json }];
        const next = applySpanReplacements(sections, allReps);
        const outText = `${next.join("\n\n")}\n${structured.notice}`;
        return {
          text: attachSuffix(outText),
          truncated: true,
          pageId: paged.pageId,
          rawOutputChars: fullWithSuffix.length,
          truncationMode: "structured",
          truncationDetail: structured.phase,
          autoPaged: Boolean(paged.pageId),
        };
      }
      fallbackReason = structured.fallbackReason;
    }
  }

  // Phase 5 fallback: character truncation (head/tail + pageHint), preserving critical suffix (e.g. Arg repair notices)
  // while keeping total delivery within totalBudget by falling back to compact page hints before truncating (INC3).
  const scopedShortRef = paged.pageId
    ? `[${paged.scopeLabel ?? "output"} paged as @${paged.pageId}]`
    : undefined;
  const pickFittingPageHint = (budget: number, noticeBase: string): string | undefined => {
    const candidates = [
      paged.pageHint,
      paged.compactPageHint,
      scopedShortRef,
    ].filter((c): c is string => Boolean(c));
    for (const c of candidates) {
      // Reserve space for newline separator + noticeBase + space + hint + at least 1 body char
      if (budget >= noticeBase.length + 1 + c.length + 2) return c;
    }
    return candidates[candidates.length - 1];
  };
  const noticeBaseForFallback = makeTruncNoticeBase(fullBody.length, maxOutputTokens);
  const chosenPageHint = pickFittingPageHint(bodyBudget, noticeBaseForFallback);
  const deliveredBody = preservedSuffix
    ? (() => {
        const noticeCore = chosenPageHint ? `${noticeBaseForFallback} ${chosenPageHint}` : noticeBaseForFallback;
        if (bodyBudget >= noticeCore.length + 16) {
          return boundGuestTextWithBudget(fullBody, bodyBudget, maxOutputTokens, keepTailOnFallback, chosenPageHint);
        }
        if (bodyBudget >= noticeCore.length) {
          return noticeCore;
        }
        const shortRefs = paged.pageId
          ? [
              `[${paged.scopeLabel ?? "output"} paged as @${paged.pageId}]`,
              `[output truncated; paged as @${paged.pageId}]`,
              `[paged as @${paged.pageId}]`,
              `[@${paged.pageId}]`,
            ]
          : ["[output truncated]"];
        if (bodyBudget <= 0) return "";
        for (const shortRef of shortRefs) {
          if (bodyBudget >= shortRef.length + 16) {
            const avail = bodyBudget - shortRef.length - 1;
            return `${sliceCodePointsAtOffsets(fullBody, 0, avail)}\n${shortRef}`;
          }
          if (bodyBudget >= shortRef.length) {
            return shortRef;
          }
        }
        return "";
      })()
    : boundGuestTextWithBudget(fullBody, bodyBudget, maxOutputTokens, keepTailOnFallback, chosenPageHint);
  const delivered = preservedSuffix
    ? (deliveredBody ? `${deliveredBody}\n\n${preservedSuffix}` : preservedSuffix)
    : deliveredBody;
  return {
    text: delivered,
    truncated: deliveredBody !== fullBody || delivered.includes("[output truncated"),
    pageId: paged.pageId,
    rawOutputChars: fullWithSuffix.length,
    truncationMode: "fallback",
    truncationDetail: fallbackReason ?? "plain_text",
    autoPaged: Boolean(paged.pageId),
  };
}

function boundGuestText(text: string, maxOutputTokens?: number, keepTail = false, pageHint?: string): string {
  return boundGuestTextWithBudget(text, computeCharBudget(maxOutputTokens), maxOutputTokens, keepTail, pageHint);
}

function boundGuestTextWithBudget(
  text: string,
  charBudget: number,
  maxOutputTokens?: number,
  keepTail = false,
  pageHint?: string,
): string {
  if (text.length <= charBudget) return text;
  const noticeBase = makeTruncNoticeBase(text.length, maxOutputTokens);
  const noticeCore = pageHint ? `${noticeBase} ${pageHint}` : noticeBase;
  const fitNotice = (rawNotice: string): string =>
    rawNotice.length <= charBudget ? rawNotice : sliceCodePointsAtOffsets(rawNotice, 0, charBudget);
  if (!keepTail) {
    const notice = `\n${noticeCore}`;
    if (notice.length >= charBudget) return fitNotice(noticeCore);
    return sliceCodePointsAtOffsets(text, 0, charBudget - notice.length) + notice;
  }
  const notice = `\n${noticeCore}\n`;
  const avail = Math.max(0, charBudget - notice.length);
  if (avail < 32) {
    const shortNotice = `\n${noticeCore}`;
    if (shortNotice.length >= charBudget) return fitNotice(noticeCore);
    return sliceCodePointsAtOffsets(text, 0, charBudget - shortNotice.length) + shortNotice;
  }
  // Keep head (~18K under default 48K cap so a 16 KiB bash head + omission path stays intact) and tail.
  const baseHeadChars =
    maxOutputTokens !== undefined && maxOutputTokens > 0
      ? Math.floor(avail * 0.4)
      : Math.min(18_000, Math.floor(avail * 0.4));
  const baseTailChars = avail - baseHeadChars;
  let effectiveNotice = notice;
  let effectiveAvail = avail;
  const omittedSlice = text.slice(baseHeadChars, Math.max(baseHeadChars, text.length - baseTailChars));
  const logMarkerMatch = /… \[\d+ bytes omitted; [^\n]+?output\.log\] …/.exec(omittedSlice);
  if (logMarkerMatch) {
    const candidateNotice = `\n${noticeCore}\n${logMarkerMatch[0]}\n`;
    if (charBudget - candidateNotice.length >= 64) {
      effectiveNotice = candidateNotice;
      effectiveAvail = charBudget - candidateNotice.length;
    }
  }
  const headChars =
    maxOutputTokens !== undefined && maxOutputTokens > 0
      ? Math.floor(effectiveAvail * 0.4)
      : Math.min(18_000, Math.floor(effectiveAvail * 0.4));
  const tailChars = effectiveAvail - headChars;
  const head = sliceCodePointsAtOffsets(text, 0, headChars);
  const tail = tailChars > 0 ? sliceCodePointsAtOffsets(text, text.length - tailChars, text.length) : "";
  return `${head}${effectiveNotice}${tail}`;
}

function formatCellOutputs(outputs: CellOutputEvent[]): string {
  const texts = outputs.filter((o) => o.kind === "text").map((o) => o.text);
  const consoles = outputs
    .filter((o) => o.kind === "console")
    .map((o) => (o.level && o.level !== "log" ? `[${o.level}] ${o.text}` : o.text));
  const parts: string[] = [];
  if (texts.length === 1) {
    parts.push(texts[0]!);
  } else if (texts.length > 1) {
    parts.push(texts.map((t, i) => `==> text ${i + 1}/${texts.length} <==\n${t}`).join("\n"));
  }
  if (consoles.length > 0) {
    parts.push(`<console_output>\n${consoles.join("\n")}\n</console_output>`);
  }
  return parts.join("\n");
}

function compactJobSnapshot<T extends { status?: string; receipt?: unknown }>(
  s: T,
): T & { state?: string; exitCode?: unknown; signal?: unknown; killedBy?: unknown } {
  const receiptRec = s.receipt && typeof s.receipt === "object" ? (s.receipt as Record<string, unknown>) : undefined;
  const liftedExitCode = receiptRec && "exitCode" in receiptRec ? receiptRec.exitCode : undefined;
  const liftedSignal = receiptRec && "signal" in receiptRec ? receiptRec.signal : undefined;
  const liftedKilledBy = receiptRec && "killedBy" in receiptRec ? receiptRec.killedBy : undefined;
  const compactReceipt = receiptRec
    ? (() => {
        const {
          jobId: _j,
          commandSummary: _c,
          elapsedMs: _e,
          branchId: _b,
          ownerBranchId: _ob,
          exitCode: _ec,
          signal: _sig,
          killedBy: _kb,
          ...rest
        } = receiptRec;
        return rest;
      })()
    : undefined;
  return {
    ...s,
    ...(typeof s.status === "string" ? { state: s.status } : {}),
    ...(liftedExitCode !== undefined ? { exitCode: liftedExitCode } : {}),
    ...(liftedSignal !== undefined ? { signal: liftedSignal } : {}),
    ...(liftedKilledBy !== undefined ? { killedBy: liftedKilledBy } : {}),
    ...(compactReceipt ? { receipt: compactReceipt } : {}),
  };
}

function compileGlobPattern(glob: string): RegExp {
  const clean = glob.replace(/^\.?\//, "").trim();
  const hasSlash = clean.includes("/");
  const pattern = hasSlash ? clean : `**/${clean}`;
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close > i) {
        const alts = pattern
          .slice(i + 1, close)
          .split(",")
          .map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        re += `(?:${alts.join("|")})`;
        i = close;
      } else {
        re += "\\{";
      }
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re);
}


