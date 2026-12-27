import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import {
  adapterCallKey,
  buildAdapterBindingsPayload,
  buildCodemodeLoadout,
  findAdapterByCallKey,
  findAdapterByTool,
  findExactAdapterByTool,
  mapAdapterArgs,
  type CatalogSnapshot,
  type CodemodeLoadout,
  type HelperAvailability,
  type ToolAdapterSpec,
} from "../catalog/index.ts";
import {
  BranchKvStore,
  KV_BRANCH_ENTRY_TYPE,
  type KvBranchEntry,
  ContinuityCoordinator,
  type PinnedHibernationCheckpoint,
  PageStore,
  buildTrackAInstallScripts,
  collectHandedOffPageIds,
  collectHiddenEntryIds,
  formatBannerVarList,
  PersonalLibraryStore,
  SnapshotStore,
  installTrackAIntoVm,
  projectActiveKeepHelpers,
  computeBranchHelpersHash,
  type ActiveKeepHelper,
  type BranchMessageRef,
  type BranchPreservationMeta,
  type ContinuityInitResult,
  type KeepBranchEntry,
  type PreparedCheckpoint,
  type ReusableCheckpoint,
} from "../continuity/index.ts";
import type { SnapshotStoreTimings } from "../continuity/snapshot-store.ts";
import { createSystemKeyStore } from "../crypto/index.ts";
import type { ControllerTimings } from "../execution/telemetry.ts";
import {
  ArgRepairEngine,
  AssistantBatchLatch,
  CodemodeTelemetry,
  CellRunner,
  findAssistantEntryIdForToolCall,
  isClassifyHelperAvailable,
  isLlmHelperAvailable,
  redactLedgerDetail,
  type BranchEntryLike,
  type ModelHelperRegistry,
  type NestedToolExecutor,
  type NestedToolOutcome,
  type CellRunnerDeps,
  type DeferredCellSummaryUpdate,
  type RunCodemodeCellResult,
  type TelemetryContext,
  type TerminalControlOutcome,
  type TerminalControlRequest,
} from "../execution/index.ts";
import { ABSENT_PREIMAGE, FileMutationQueue, StaleFileTracker, UndoStore, formatStaleFilesNotice } from "../files/index.ts";
import { extractReachesTools } from "../source/index.ts";
import { JobManager, parseColdWakeEnvelope } from "../jobs/index.ts";
import { VmClient, type VarSummary, type VmMemoryStats } from "../runtime/index.ts";
import { PRELUDE_HASH } from "../runtime/bootstrap-code.ts";
import { CELL_WRAPPER_HASH } from "../source/index.ts";
import type { CodemodeConfig } from "./config.ts";
import { checkOwnFileOverrideActive } from "./tool-overrides.ts";

export const KEEP_BRANCH_ENTRY_TYPE = "pi-codemode:keep";
const COMPACT_AFTER_FORGET_LINEAR_BYTES = 16 * 1024 * 1024;
const COMPACT_AUTO_LINEAR_BYTES = 32 * 1024 * 1024;
const COMPACT_EARLY_WARN_LINEAR_BYTES = 40 * 1024 * 1024;
const COMPACT_MAX_LIVE_BYTES = 48 * 1024 * 1024;
const COMPACT_EXPORT_MAX_BYTES = 48 * 1024 * 1024;
const COMPACT_FAILURE_COOLDOWN_CELLS = 10;
const COMPACT_RETRY_GROWTH_BYTES = 16 * 1024 * 1024;

function computeBlockerSignature(blockers: readonly string[] | undefined, vars: readonly VarSummary[]): string {
  if (!blockers || blockers.length === 0) return "";
  const varMap = new Map(vars.map((v) => [v.name, `${v.kind}:${v.typeSummary}:${v.sizeSummary}`]));
  return blockers.map((b) => (b === "_" ? "_" : `${b}=${varMap.get(b) ?? "<gone>"}`)).join("|");
}

function sourceMentionsAnyBlocker(source: string, blockers: readonly string[] | undefined): boolean {
  if (!blockers || blockers.length === 0) return false;
  for (const raw of blockers) {
    if (raw === "_") continue;
    const ident = raw.startsWith("globalThis.") ? raw.slice("globalThis.".length) : raw;
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(ident)) {
      if (new RegExp(`(?<![\\p{ID_Continue}$_\\u200C\\u200D])${ident.replace(/[$]/g, "\\$")}(?![\\p{ID_Continue}$_\\u200C\\u200D])`, "u").test(source)) return true;
    } else if (raw.startsWith("globalThis[") && source.includes("globalThis")) {
      return true;
    }
  }
  return false;
}
const PERSISTENT_CHECKPOINT_GAP_REASONS = new Set([
  "key_store_unavailable",
  "snapshot_store_unavailable",
  "personal_library_integrity_failed",
]);
const REWRITER_HASH = createHash("sha256")
  .update("pi-codemode-rewriter-v2")
  .update(PRELUDE_HASH)
  .update(CELL_WRAPPER_HASH)
  .digest("hex");

interface RawBranchEntry extends BranchEntryLike {
  parentId?: string | null;
  customType?: string;
  data?: unknown;
  fromId?: string;
  details?: unknown;
  summary?: string;
  message?: {
    role?: string;
    content?: unknown;
    toolCallId?: string;
    toolName?: string;
    details?: Record<string, unknown>;
    toolsAdded?: Array<{ name: string }>;
  };
}

export interface PendingWakeupNotice {
  jobId: string;
  text: string;
  sessionId?: string;
  ownerBranchId?: string;
  coldWake?: boolean;
  hotClaimed?: boolean;
}

function sanitizeSessionSegment(sessionId: string): string {
  const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 32) || "default";
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  return `${cleaned}-${digest}`;
}

function findEntryLineNumber(entries: readonly RawBranchEntry[], entryId: string | null): number | null {
  if (!entryId) return null;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.id === entryId) return i + 2;
  }
  return null;
}

function appendStaleNotice(text: string, notice: string, slowCallsOffset?: number): string {
  if (slowCallsOffset !== undefined && slowCallsOffset >= 0 && slowCallsOffset <= text.length) {
    if (slowCallsOffset === 0) {
      return text.length > 0 ? `${notice}\n\n${text}` : notice;
    }
    const prefixEnd =
      slowCallsOffset >= 2 && text.slice(slowCallsOffset - 2, slowCallsOffset) === "\n\n"
        ? slowCallsOffset - 2
        : slowCallsOffset;
    return `${text.slice(0, prefixEnd)}\n\n${notice}\n\n${text.slice(slowCallsOffset)}`;
  }
  return text.length > 0 ? `${text}\n\n${notice}` : notice;
}

export class SessionController {
  readonly config: CodemodeConfig;
  readonly processEpoch = randomUUID();
  readonly fileQueue = new FileMutationQueue();
  private readonly staleTracker = new StaleFileTracker();

  captureStaleGeneration(): number {
    return this.staleTracker.generation;
  }

  async recordOwnFileMutation(absPath: string, postHash?: string, expectedGen?: number): Promise<void> {
    if (postHash === ABSENT_PREIMAGE) {
      await this.staleTracker.recordDeleted(absPath, expectedGen);
    } else {
      this.trashedPaths.delete(absPath);
      const canonical = await this.staleTracker.recordWrite(absPath, postHash, expectedGen);
      if (canonical) this.trashedPaths.delete(canonical);
    }
  }
  readonly batchLatch = new AssistantBatchLatch();
  readonly personalLibrary: PersonalLibraryStore;
  readonly snapshotStore: SnapshotStore;
  readonly coordinator: ContinuityCoordinator;
  readonly argRepair: ArgRepairEngine;
  readonly telemetry: CodemodeTelemetry;

  private readonly pi: ExtensionAPI;
  private readonly extensionPathHint?: string;
  private readonly ownToolMarker?: symbol;
  private readonly keyStore: ReturnType<typeof createSystemKeyStore>;

  private sessionId = "default";
  private branchId = "root";
  private vm: VmClient | null = null;
  private activeContextHash: {
    fingerprints?: unknown;
    context?: Parameters<ContinuityCoordinator["prepareCheckpoint"]>[0]["context"];
  } = {};
  private vmGeneration = 0;
  private latestCellCallId: string | null = null;
  private lastCheckpoint?: ReusableCheckpoint;
  private pendingStagedByCallId = new Map<
    string,
    {
      prepared?: PreparedCheckpoint;
      vmGeneration: number;
      isBarrierCrossed?: boolean;
      keepEntries?: KeepBranchEntry[];
      kvEntries?: KvBranchEntry[];
      postBarrierJobIds?: string[];
      handoffJobIds?: string[];
      handoffSource?: ReadonlySet<string>;
    }
  >();
  private pendingBarrierCheckpoints = new Map<
    string,
    {
      callId: string;
      prepared?: PreparedCheckpoint;
      vmGeneration: number;
      keepEntries?: KeepBranchEntry[];
      kvEntries?: KvBranchEntry[];
      postBarrierJobIds?: string[];
      handoffJobIds?: string[];
      handoffSource?: ReadonlySet<string>;
    }
  >();
  private pendingBarrierVmState: {
    callId: string;
    entryId: string | null;
    vmGeneration: number;
    recycledAfterBarrier: boolean;
    previousCheckpoint: ReusableCheckpoint | undefined;
    previousVarsInventoryLine: string | null;
    previousBranchHelpersHash: string | undefined;
    previousOneShotVmNotice: string | null;
  } | null = null;
  private extraKeepEntriesOverride: KeepBranchEntry[] | null = null;
  private baseKeepEntriesOverride: KeepBranchEntry[] | null = null;
  private sessionKvStore!: BranchKvStore;
  private pageStore!: PageStore;
  private vmBranchLeafId: string | null = null;
  private barrierHasPostState = false;
  private undoStore: UndoStore;
  private jobManager: JobManager;
  private lastLoadout: ToolLoadout | null = null;
  private latestBranchEntries: RawBranchEntry[] = [];
  private sessionManagerRef: {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
    isPersisted?: () => boolean;
    getLeafId?: () => string | null;
    getBranch?: (leafId?: string) => RawBranchEntry[];
    getEntries?: () => RawBranchEntry[];
  } | null = null;
  private lastModelMeta: { provider?: string; modelId?: string } = {};
  private modelRegistryRef: ModelHelperRegistry | null = null;
  private lastLoadoutHelpers: HelperAvailability | null = null;
  private watchedWakeupJobs = new Set<string>();
  private watchedWakeupAborts = new Map<string, AbortController>();
  private suppressedWakeupJobs = new Set<string>();
  private coldWakeJobs = new Set<string>();
  private deliveredColdWakeJobs = new Set<string>();
  private quietJobIds = new Set<string>();
  private registeredWakeupJobs = new Map<string, { sessionId: string; ownerBranchId: string; ownerAncestors: Set<string>; quiet: boolean }>();
  private trashedPaths = new Set<string>();
  private shutdownAbort = new AbortController();
  private sessionWakeupAbort = new AbortController();
  private disposed = false;
  private agentRunActive = false;
  private hostIsIdle: (() => boolean) | null = null;
  private activeCodemodeCallId: string | null = null;
  private pendingReadinessProbe:
    | { parentToolCallId: string; code: string; capturedTools?: ExtensionToolContext["tools"] }
    | undefined;
  private activeJobLaunchListener: ((jobId: string) => void) | null = null;
  private currentActiveKeepMap: Map<string, ActiveKeepHelper> | null = null;
  private cachedVarsInventoryLine: string | null = null;
  private lastMemoryNoticeLevel: "none" | "bloat" | "hard_cap" = "none";
  private oneShotVmNotice: string | null = null;
  private persistentVmDegradation: { kind: "memory" | "checkpoint"; text: string } | null = null;
  private lastCompaction: { generation: number; linearBytes: number; exportGrowthBytes: number } | null = null;
  private lastCompactionFailure: {
    linearMemoryBytes: number;
    reason?: string;
    blockers?: string[];
    blockerSignature: string;
    cellsSinceFailure: number;
    retriedOnlyLastResult?: boolean;
  } | null = null;

  private pendingWakeups: PendingWakeupNotice[] = [];
  // T3 25-minute idle keepalive while background jobs are running (SPEC §6.4)
  private lastActivityAt = Date.now();
  private vmActivitySeq = 0;
  private vmIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private vmIdleCheckInFlight = false;
  private vmIdleCheckPending = false;
  private vmHibernated = false;
  private pinnedHibernateCheckpoint: {
    pinned: PinnedHibernationCheckpoint;
    sessionId: string;
    branchLeafId: string | null;
  } | null = null;
  private hibernateDisposePromise: Promise<void> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private keepAliveInFlight = false;
  private storagePruneScheduled = false;
  constructor(
    pi: ExtensionAPI,
    config: CodemodeConfig,
    opts: {
      extensionPathHint?: string;
      ownToolMarker?: symbol;
      keyStore?: ReturnType<typeof createSystemKeyStore>;
    } = {},
  ) {
    this.pi = pi;
    this.config = config;
    this.extensionPathHint = opts.extensionPathHint;
    this.ownToolMarker = opts.ownToolMarker;

    this.keyStore = opts.keyStore ?? createSystemKeyStore();
    this.personalLibrary = new PersonalLibraryStore(join(config.baseDir, "library"));
    this.snapshotStore = new SnapshotStore({
      baseDir: join(config.baseDir, "snap"),
      keyStore: this.keyStore,
    });
    this.coordinator = new ContinuityCoordinator({
      snapshots: config.snapshots,
      snapshotStore: this.snapshotStore,
      personalLibrary: this.personalLibrary,
    });

    this.argRepair = new ArgRepairEngine(config.argRepair);
    this.telemetry = new CodemodeTelemetry(config.telemetry);
    this.undoStore = this.createUndoStore("default", this.keyStore);
    this.jobManager = this.createJobManager("default");
    this.pageStore = this.createPageStore("default");
    this.sessionKvStore = new BranchKvStore(
      () => this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries,
      (ct, data) => this.pi.appendEntry?.(ct, data),
    );
  }

  private createUndoStore(sessionId: string, keyStore = this.keyStore): UndoStore {
    const directory = join(this.config.baseDir, "undo", sanitizeSessionSegment(sessionId));
    if (this.config.undoStorage === "encrypted-disk") {
      return new UndoStore({
        storageMode: "encrypted-disk",
        directory,
        keyStore,
      });
    }
    return new UndoStore({ storageMode: "memory", purgeDirectory: directory });
  }

  private createPageStore(sessionId: string): PageStore {
    return new PageStore(join(this.config.baseDir, "pages", sanitizeSessionSegment(sessionId)));
  }

  private createJobManager(sessionId: string): JobManager {
    return new JobManager({
      runDir: this.config.jobRunDir,
      receiptDir: join(this.config.baseDir, "jobs", sanitizeSessionSegment(sessionId)),
      shellPath: this.config.shellPath,
    });
  }

  notifyJobLaunched(jobId: string): void {
    this.touchActivity();
    if (!this.jobManager.isColdWakeJob(jobId)) {
      this.ensureKeepAliveTimer();
    }
    this.activeJobLaunchListener?.(jobId);
  }

  touchActivity(): void {
    this.lastActivityAt = Date.now();
    this.vmActivitySeq++;
  }

  private captureHostIdle(ctx?: ExtensionContext): void {
    const candidate = (ctx as { isIdle?: unknown } | undefined)?.isIdle;
    if (typeof candidate === "function") {
      this.hostIsIdle = candidate as () => boolean;
    }
  }

  isAgentBusy(): boolean {
    if (this.activeCodemodeCallId !== null) return true;
    if (!this.agentRunActive) return false;
    if (this.hostIsIdle !== null) {
      try {
        return !this.hostIsIdle();
      } catch {
        // Fall back to lifecycle flag when host callback fails.
      }
    }
    return true;
  }

  handleAgentStart(ctx?: ExtensionContext): void {
    this.agentRunActive = true;
    this.stopVmIdleTimer();
    this.captureHostIdle(ctx);
    this.touchActivity();
  }

  private stopVmIdleTimer(): void {
    this.vmIdleCheckPending = false;
    if (this.vmIdleTimer !== null) {
      clearTimeout(this.vmIdleTimer);
      this.vmIdleTimer = null;
    }
  }

  private releasePinnedHibernateCheckpoint(): void {
    const current = this.pinnedHibernateCheckpoint;
    if (!current) return;
    this.pinnedHibernateCheckpoint = null;
    void current.pinned.release().catch(() => {});
  }

  private async awaitHibernateDispose(): Promise<void> {
    if (this.hibernateDisposePromise) {
      await this.hibernateDisposePromise.catch(() => {});
    }
  }

  private isHostBusyForHibernate(): boolean {
    if (this.hostIsIdle === null) return false;
    try {
      return !this.hostIsIdle();
    } catch {
      return true;
    }
  }

  private hasUnsettledJobWakeups(): boolean {
    for (const notice of this.pendingWakeups) {
      if (notice.sessionId !== undefined && notice.sessionId !== this.sessionId) continue;
      if (!this.suppressedWakeupJobs.has(notice.jobId) && !this.jobManager.isWakeupConsumed(notice.jobId)) {
        return true;
      }
    }
    for (const [jobId, reg] of this.registeredWakeupJobs) {
      if (reg.sessionId !== this.sessionId) continue;
      if (!this.jobManager.isJobOwnedByBranch(jobId, reg.ownerBranchId, reg.ownerAncestors) &&
          !this.jobManager.isJobOwnedByBranch(jobId, this.branchId, this.getBranchAncestorIds())) continue;
      if (!this.suppressedWakeupJobs.has(jobId) && !this.jobManager.isWakeupConsumed(jobId)) {
        return true;
      }
    }
    for (const jobId of this.watchedWakeupJobs) {
      if (!this.suppressedWakeupJobs.has(jobId) && !this.jobManager.isWakeupConsumed(jobId)) {
        return true;
      }
    }
    return false;
  }

  private scheduleVmIdleTimer(delayOverrideMs?: number): void {
    this.stopVmIdleTimer();
    if (
      this.disposed ||
      this.shutdownAbort.signal.aborted ||
      !(this.config.vmIdleHibernateMs > 0) ||
      !this.vm ||
      !this.vm.isRunning ||
      this.coordinator.snapshotMode !== "on"
    ) {
      return;
    }
    const delayMs = Math.max(1, Math.min(delayOverrideMs ?? this.config.vmIdleHibernateMs, 2_147_483_647));
    const timer = setTimeout(() => {
      this.vmIdleTimer = null;
      void this.tryHibernateIdleVm();
    }, delayMs);
    timer.unref?.();
    this.vmIdleTimer = timer;
  }

  private canHibernateVmSync(liveBranch: readonly RawBranchEntry[]): boolean {
    if (this.disposed || this.shutdownAbort.signal.aborted) return false;
    if (!(this.config.vmIdleHibernateMs > 0)) return false;
    if (this.coordinator.snapshotMode !== "on") return false;
    if (this.persistentVmDegradation?.kind === "checkpoint") return false;
    if (!this.vm || !this.vm.isRunning) return false;
    if (this.activeCodemodeCallId !== null) return false;
    if (this.agentRunActive || this.isAgentBusy() || this.isHostBusyForHibernate()) return false;
    if (this.jobManager.hasNonTerminalJobs()) return false;
    if (this.hasUnsettledJobWakeups()) return false;
    if (this.pendingStagedByCallId.size > 0) return false;
    if (this.pendingBarrierCheckpoints.size > 0 || this.pendingBarrierVmState !== null || this.barrierHasPostState) {
      return false;
    }
    if (!this.lastCheckpoint || !this.activeContextHash.context) return false;
    if (
      this.vmBranchLeafId &&
      liveBranch.length > 0 &&
      !this.isSameBranchUninterrupted(liveBranch, this.vmBranchLeafId)
    ) {
      return false;
    }
    return true;
  }

  private shouldRetryIdleHibernate(): boolean {
    if (this.disposed || this.shutdownAbort.signal.aborted) return false;
    if (!(this.config.vmIdleHibernateMs > 0)) return false;
    if (!this.vm || !this.vm.isRunning) return false;
    if (this.agentRunActive || this.activeCodemodeCallId !== null) return false;
    return this.isHostBusyForHibernate() || this.jobManager.hasNonTerminalJobs();
  }

  private rescheduleAfterSkippedHibernate(): void {
    const pending = this.vmIdleCheckPending;
    this.vmIdleCheckPending = false;
    if (this.shouldRetryIdleHibernate()) {
      if (this.isHostBusyForHibernate()) this.lastActivityAt = Date.now();
      this.scheduleVmIdleTimer();
    } else if (pending) {
      const nextDelay = Math.max(1, this.config.vmIdleHibernateMs - (Date.now() - this.lastActivityAt));
      this.scheduleVmIdleTimer(nextDelay);
    }
  }

  private async tryHibernateIdleVm(): Promise<void> {
    if (this.vmIdleCheckInFlight) {
      this.vmIdleCheckPending = true;
      return;
    }
    const liveBranch = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
    if (!this.canHibernateVmSync(liveBranch)) {
      if (this.shouldRetryIdleHibernate()) {
        if (this.isHostBusyForHibernate()) this.lastActivityAt = Date.now();
        this.scheduleVmIdleTimer();
      }
      return;
    }
    const remainingMs = this.config.vmIdleHibernateMs - (Date.now() - this.lastActivityAt);
    if (remainingMs > 0) {
      this.scheduleVmIdleTimer(remainingMs);
      return;
    }
    const targetVm = this.vm!;
    const startSeq = this.vmActivitySeq;
    const startSessionId = this.sessionId;
    const startContext = this.activeContextHash.context!;
    const continuityBranch = this.resolveColdContinuityBranch(liveBranch);
    const crossedBranch = continuityBranch !== liveBranch;
    const activeKeepEntries = this.extractKeepEntries(liveBranch);
    const snapshotKeepEntries = crossedBranch ? this.extractKeepEntries(continuityBranch) : undefined;
    if (
      crossedBranch &&
      computeBranchHelpersHash(projectActiveKeepHelpers(activeKeepEntries)) !== startContext.branchHelpersHash
    ) {
      return;
    }
    const branchRefs = this.extractBranchMessageRefs(continuityBranch);
    this.vmIdleCheckInFlight = true;
    let pinned: PinnedHibernationCheckpoint | null = null;
    try {
      pinned = await this.coordinator.pinExactCheckpoint({
        sessionId: startSessionId,
        keepEntries: activeKeepEntries,
        ...(snapshotKeepEntries ? { snapshotKeepEntries } : {}),
        branchEntries: branchRefs,
        context: startContext,
      });
      if (pinned) {
        // Re-check verified personal library hash after waiting on the snapshot store lock.
        const libStillMatches = await this.coordinator.isPersonalLibraryMatching(startContext.personalLibHash);
        if (!libStillMatches) {
          await pinned.release().catch(() => {});
          pinned = null;
        }
      }
    } catch {
      if (pinned) await pinned.release().catch(() => {});
      pinned = null;
    } finally {
      this.vmIdleCheckInFlight = false;
    }
    if (!pinned) {
      this.rescheduleAfterSkippedHibernate();
      return;
    }
    const freshBranch = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
    if (
      this.vmActivitySeq !== startSeq ||
      this.sessionId !== startSessionId ||
      this.vm !== targetVm ||
      !this.canHibernateVmSync(freshBranch)
    ) {
      void pinned.release().catch(() => {});
      this.rescheduleAfterSkippedHibernate();
      return;
    }
    // Detach synchronously before awaiting dispose so a concurrent wake can never be clobbered.
    this.releasePinnedHibernateCheckpoint();
    this.pinnedHibernateCheckpoint = {
      pinned,
      sessionId: startSessionId,
      branchLeafId: this.vmBranchLeafId ?? freshBranch.at(-1)?.id ?? null,
    };
    this.vm = null;
    this.vmGeneration++;
    this.vmHibernated = true;
    this.stopVmIdleTimer();
    this.telemetry.record(
      { event: "runtime_lifecycle", kind: "vm_hibernated", detail: "idle_snapshot_verified" },
      this.buildTelemetryContext(undefined, this.latestCellCallId ?? undefined),
    );
    const prev = this.hibernateDisposePromise ?? Promise.resolve();
    const next = prev.then(() => targetVm.dispose().catch(() => {}));
    this.hibernateDisposePromise = next;
    void next.finally(() => {
      if (this.hibernateDisposePromise === next) {
        this.hibernateDisposePromise = null;
      }
    });
  }

  private stopKeepAliveTimer(): void {
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private ensureKeepAliveTimer(): void {
    if (this.disposed || this.shutdownAbort.signal.aborted) return;
    if (!this.config.inT3 || !(this.config.t3KeepAliveMs > 0)) return;
    if (this.keepAliveTimer !== null) return;
    const pollMs = Math.min(60_000, Math.max(25, Math.floor(this.config.t3KeepAliveMs / 10)));
    const timer = setInterval(() => {
      void this.keepAliveTick();
    }, pollMs);
    timer.unref?.();
    this.keepAliveTimer = timer;
  }

  private async keepAliveTick(): Promise<void> {
    if (
      this.disposed ||
      this.shutdownAbort.signal.aborted ||
      !this.config.inT3 ||
      !(this.config.t3KeepAliveMs > 0)
    ) {
      this.stopKeepAliveTimer();
      return;
    }
    if (this.keepAliveInFlight) return;
    if (this.activeCodemodeCallId !== null) {
      this.lastActivityAt = Date.now();
      return;
    }
    if (Date.now() - this.lastActivityAt < this.config.t3KeepAliveMs) return;
    this.keepAliveInFlight = true;
    const tickSessionId = this.sessionId;
    const tickBranchId = this.branchId;
    const tickManager = this.jobManager;
    try {
      const ids = tickManager.scanReceipts();
      const ancestors = this.getBranchAncestorIds();
      const snaps = await Promise.all(
        ids.map((id) => tickManager.status(id, tickBranchId, ancestors).catch(() => null)),
      );
      const active = snaps.filter((j): j is NonNullable<typeof j> =>
        Boolean(
          j &&
            (j.status === "running" || j.status === "starting") &&
            !this.coldWakeJobs.has(j.jobId) &&
            !tickManager.isColdWakeJob(j.jobId),
        ),
      );
      if (
        this.disposed ||
        this.shutdownAbort.signal.aborted ||
        this.sessionId !== tickSessionId ||
        this.activeCodemodeCallId !== null ||
        Date.now() - this.lastActivityAt < this.config.t3KeepAliveMs
      ) {
        return;
      }
      if (active.length === 0) {
        this.stopKeepAliveTimer();
        return;
      }
      this.lastActivityAt = Date.now();
      const formatElapsed = (ms: number | undefined): string => {
        if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "0s";
        const sec = Math.floor(ms / 1000);
        if (sec < 60) return `${sec}s`;
        const min = Math.floor(sec / 60);
        return `${min}m${sec % 60}s`;
      };
      const lines = active.map((j) => {
        const cmd =
          this.quietJobIds.has(j.jobId) || tickManager.isJobQuiet(j.jobId)
            ? "Shell command (quiet)"
            : j.commandSummary;
        return `[${j.jobId}] ${cmd} — ${j.status} (${formatElapsed(j.elapsedMs)})`;
      });
      this.pi.sendMessage(
        {
          customType: "pi-codemode:keepalive",
          content:
            `Keep-alive: ${active.length} background job${active.length > 1 ? "s" : ""} still running. ` +
            "T3 Code stops idle Pi sessions after 30 minutes; this turn keeps the session alive so running jobs are not killed and wakeups can still be delivered. " +
            "If nothing else needs attention, reply with one short status line and end your turn.\n" +
            lines.join("\n"),
          display: true,
          details: { piKind: "heartbeat", jobIds: active.map((j) => j.jobId) },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      this.telemetry.record(
        { event: "runtime_lifecycle", kind: "t3_keepalive_sent", detail: `jobs=${active.length}` },
        this.buildTelemetryContext(),
      );
    } catch {
      // Ignore transient status-probe errors; next tick will retry.
    } finally {
      this.keepAliveInFlight = false;
    }
  }
  getSessionId(): string {
    return this.sessionId;
  }

  getBranchId(): string {
    return this.branchId;
  }

  getUndoStore(): UndoStore {
    return this.undoStore;
  }

  getJobManager(): JobManager {
    return this.jobManager;
  }

  hasCallableTool(name: string): boolean {
    return this.lastLoadout ? this.lastLoadout.callable.some((t) => t.name === name) : true;
  }

  getActiveOuterCallId(): string | null {
    return this.activeCodemodeCallId;
  }

  createUndoBranchFilter(currentOuterCallId?: string): (meta: { branchId: string; toolCallId?: string }) => boolean {
    const liveEntries = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
    // Provider call IDs can repeat. Only a result in the issuing assistant's batch
    // completes that call; a fork at the assistant alone does not inherit the write.
    const pendingByEntry = new Map<string, Set<string>>();
    let pending = new Set<string>();
    for (const entry of liveEntries) {
      const msg = entry.message;
      if (msg?.role === "assistant" || msg?.role === "user") {
        pending = new Set<string>();
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
            pending.add(part.id);
          }
        }
      } else if (msg?.role === "toolResult" && msg.toolCallId) {
        pending.delete(msg.toolCallId);
      }
      pendingByEntry.set(entry.id, pending);
    }
    const leaf = this.sessionManagerRef?.getLeafId?.() ?? this.branchId;
    return (meta) => {
      const batch = pendingByEntry.get(meta.branchId);
      if (!batch) return meta.branchId === leaf || meta.branchId === "root";
      if (!meta.toolCallId || !batch.has(meta.toolCallId)) return true;
      return batch === pending && meta.toolCallId === currentOuterCallId;
    };
  }

  getBranchAncestorIds(): ReadonlySet<string> {
    const liveEntries = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
    const set = new Set<string>(["root"]);
    for (const entry of liveEntries) {
      if (entry && typeof entry.id === "string") set.add(entry.id);
    }
    set.add(this.branchId);
    return set;
  }

  markJobQuiet(jobId: string): void {
    this.quietJobIds.add(jobId);
  }

  watchJobForWakeup(
    jobId: string,
    opts?: { quiet?: boolean; ownerBranchId?: string; ownerAncestors?: ReadonlySet<string> },
  ): void {
    const isQuiet = Boolean(opts?.quiet) || this.quietJobIds.has(jobId) || this.jobManager.isJobQuiet(jobId);
    if (isQuiet) this.quietJobIds.add(jobId);
    const watchedSessionId = this.sessionId;
    const watchedBranchId = opts?.ownerBranchId ?? this.branchId;
    const watchedAncestors = new Set<string>(opts?.ownerAncestors ?? this.getBranchAncestorIds());
    if (
      !this.disposed &&
      !this.suppressedWakeupJobs.has(jobId) &&
      !this.jobManager.isWakeupConsumed(jobId)
    ) {
      if (!this.jobManager.isColdWakeJob(jobId) && this.jobManager.isJobOwnedByBranch(jobId, watchedBranchId, watchedAncestors)) {
        this.jobManager.registerOrdinaryWake(jobId);
      }
      this.registeredWakeupJobs.set(jobId, {
        sessionId: watchedSessionId,
        ownerBranchId: watchedBranchId,
        ownerAncestors: watchedAncestors,
        quiet: isQuiet,
      });
    }
    if (
      this.disposed ||
      this.watchedWakeupJobs.has(jobId) ||
      this.suppressedWakeupJobs.has(jobId) ||
      this.shutdownAbort.signal.aborted
    ) return;
    this.watchedWakeupJobs.add(jobId);
    const watchedJobManager = this.jobManager;
    const sessionSignal = this.sessionWakeupAbort.signal;
    const combined = new AbortController();
    this.watchedWakeupAborts.set(jobId, combined);
    const onStop = () => combined.abort();
    this.shutdownAbort.signal.addEventListener("abort", onStop, { once: true });
    sessionSignal.addEventListener("abort", onStop, { once: true });
    if (this.shutdownAbort.signal.aborted || sessionSignal.aborted) combined.abort();

    void (async () => {
      try {
        while (!combined.signal.aborted && !this.disposed) {
          const res = await watchedJobManager.waitFor(
            jobId,
            30_000,
            combined.signal,
            watchedBranchId,
            watchedAncestors,
          );
          if (combined.signal.aborted || this.disposed) return;
          if (res.outcome === "finished") {
            // A foreign completion is metadata only. Leave the registration available
            // for adoption to restart the watch with the new owner's permissions.
            if (!res.receipt) return;
            const exitCode = res.receipt.exitCode;
            const rawCmd = !isQuiet && typeof res.receipt?.commandSummary === "string"
              ? res.receipt.commandSummary.replace(/\s+/g, " ").trim()
              : "";
            const cmdTag = rawCmd ? ` [${rawCmd.length > 48 ? `${rawCmd.slice(0, 47)}…` : rawCmd}]` : "";
            const rawSummary = isQuiet
              ? `Background job ${jobId} finished (status=${res.status}${
                  exitCode !== undefined && exitCode !== null ? `, exit_code=${exitCode}` : ""
                }) (quiet).`
              : `Background job ${jobId}${cmdTag} finished (status=${res.status}${
                  exitCode !== undefined && exitCode !== null ? `, exit_code=${exitCode}` : ""
                }).${res.tail ? `\n${res.tail.slice(-500)}` : ""}`;
            const summary = rawSummary.endsWith("\n") ? rawSummary : `${rawSummary}\n`;
            const isColdWake = this.coldWakeJobs.has(jobId) || watchedJobManager.isColdWakeJob(jobId);
            if (isColdWake) {
              const killedBy = res.receipt?.killedBy ?? null;
              if (
                this.sessionId !== watchedSessionId ||
                this.suppressedWakeupJobs.has(jobId) ||
                (killedBy !== null && killedBy !== "timeout")
              ) {
                this.registeredWakeupJobs.delete(jobId);
                return;
              }
              const hotPending = watchedJobManager.readWakeupState(jobId) === "hot_pending";
              if (!hotPending && !this.isAgentBusy()) {
                // Idle Pi yields to supervisor T3 cold-wake so T3 initiates a fresh turn cleanly.
                this.registeredWakeupJobs.delete(jobId);
                return;
              }
              const currentAncestors = this.getBranchAncestorIds();
              if (!currentAncestors.has(watchedBranchId)) {
                // Never claim wakeup.done from a non-owner sibling branch.
                return;
              }
              if (this.activeCodemodeCallId !== null) {
                if (!watchedJobManager.tryAcquireHotPendingWakeup(jobId, this.branchId, currentAncestors)) {
                  this.registeredWakeupJobs.delete(jobId);
                  return;
                }
                this.enqueueJobWakeup({
                  jobId,
                  text: summary,
                  sessionId: watchedSessionId,
                  ownerBranchId: watchedBranchId,
                  coldWake: true,
                  hotClaimed: true,
                });
                return;
              }
              this.enqueueJobWakeup({
                jobId,
                text: summary,
                sessionId: watchedSessionId,
                ownerBranchId: watchedBranchId,
                coldWake: true,
                ...(hotPending ? { hotClaimed: true } : {}),
              });
              return;
            }
            this.enqueueJobWakeup({
              jobId,
              text: summary,
              sessionId: watchedSessionId,
              ownerBranchId: watchedBranchId,
            });
            return;
          }
          if (res.status === "unknown") {
            // Poll gently while receipt hasn't landed yet
            await new Promise((r) => setTimeout(r, 250));
          }
        }
      } catch {
        // Shutdown or unreachable job: do not fabricate completion
      } finally {
        this.shutdownAbort.signal.removeEventListener("abort", onStop);
        sessionSignal.removeEventListener("abort", onStop);
        if (this.watchedWakeupAborts.get(jobId) === combined) {
          this.watchedWakeupAborts.delete(jobId);
          this.watchedWakeupJobs.delete(jobId);
        }
      }
    })();
  }

  isT3ColdWakeEligible(): boolean {
    return Boolean(
      this.config.inT3 &&
        this.config.t3ColdWake &&
        this.config.t3ThreadId &&
        this.config.t3BinPath,
    );
  }

  registerColdWakeJob(jobId: string): void {
    this.coldWakeJobs.add(jobId);
  }

  cancelJobWakeup(jobId: string): void {
    if (!this.jobManager.isJobOwnedByBranch(jobId, this.branchId, this.getBranchAncestorIds())) {
      return;
    }
    this.suppressedWakeupJobs.add(jobId);
    this.jobManager.markWakeupConsumed(jobId, "suppressed", this.branchId, this.getBranchAncestorIds());
    const ac = this.watchedWakeupAborts.get(jobId);
    if (ac) {
      this.watchedWakeupAborts.delete(jobId);
      ac.abort();
    }
    this.watchedWakeupJobs.delete(jobId);
    this.registeredWakeupJobs.delete(jobId);
    if (this.pendingWakeups.length > 0) {
      this.pendingWakeups = this.pendingWakeups.filter((n) => n.jobId !== jobId);
    }
    if (this.coldWakeJobs.has(jobId) || this.jobManager.isColdWakeJob(jobId)) {
      void this.jobManager.suppressWakeup(jobId, this.branchId, this.getBranchAncestorIds()).catch(() => {});
    }
  }

  noteHostActivity(ctx?: ExtensionContext, abortSignal?: AbortSignal): void {
    if (this.disposed || this.shutdownAbort.signal.aborted) return;
    if (ctx) this.captureHostIdle(ctx);
    this.touchActivity();
    this.scheduleVmIdleTimer();
    if (abortSignal) {
      const onAbort = () => {
        if (this.disposed || this.shutdownAbort.signal.aborted) return;
        this.touchActivity();
        this.scheduleVmIdleTimer();
      };
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  handleIncomingInput(
    event: { text?: unknown; source?: unknown },
    ctx: ExtensionContext,
  ): { action: "continue" } | { action: "handled" } {
    if (this.disposed || this.shutdownAbort.signal.aborted) return { action: "continue" };
    this.captureHostIdle(ctx);
    this.touchActivity();
    this.scheduleVmIdleTimer();
    if (!this.config.t3ColdWake) return { action: "continue" };
    if (event.source !== "rpc" || typeof event.text !== "string") return { action: "continue" };
    const envelope = parseColdWakeEnvelope(event.text);
    if (!envelope) return { action: "continue" };
    this.syncSessionMeta(ctx);
    const { jobId } = envelope;
    const wakeupState = this.jobManager.readWakeupState(jobId);
    if (
      this.suppressedWakeupJobs.has(jobId) ||
      this.deliveredColdWakeJobs.has(jobId) ||
      (wakeupState !== "absent" && wakeupState !== "cold_dispatched")
    ) {
      return { action: "handled" };
    }
    this.rebindPendingTerminalBarrierJob(jobId);
    const info = this.jobManager.readExitWakeupInfo(jobId, this.branchId, this.getBranchAncestorIds());
    if (!info) {
      return { action: "handled" };
    }
    this.deliveredColdWakeJobs.add(jobId);
    this.jobManager.markWakeupConsumed(jobId, "delivered", this.branchId, this.getBranchAncestorIds());
    const isQuiet = this.quietJobIds.has(jobId) || this.jobManager.isJobQuiet(jobId);
    const exitCode = info.receipt.exitCode;
    const rawCmd =
      !isQuiet && typeof info.receipt.commandSummary === "string"
        ? info.receipt.commandSummary.replace(/\s+/g, " ").trim()
        : "";
    const cmdTag = rawCmd ? ` [${rawCmd.length > 48 ? `${rawCmd.slice(0, 47)}…` : rawCmd}]` : "";
    const rawSummary = isQuiet
      ? `Background job ${jobId} finished (status=${info.status}${
          exitCode !== undefined && exitCode !== null ? `, exit_code=${exitCode}` : ""
        }) (quiet).`
      : `Background job ${jobId}${cmdTag} finished (status=${info.status}${
          exitCode !== undefined && exitCode !== null ? `, exit_code=${exitCode}` : ""
        }).${info.tail ? `\n${info.tail.slice(-500)}` : ""}`;
    const summary = rawSummary.endsWith("\n") ? rawSummary : `${rawSummary}\n`;
    this.pi.sendMessage(
      {
        customType: "pi-codemode:job-done",
        content: summary,
        display: true,
        details: { jobId, coldWake: true },
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
    this.telemetry.record(
      { event: "runtime_lifecycle", kind: "job_wakeup_delivered", detail: "cold_wake=1" },
      this.buildTelemetryContext(ctx),
    );
    return { action: "handled" };
  }

  enqueueJobWakeup(notice: PendingWakeupNotice): void {
    if (this.disposed || this.shutdownAbort.signal.aborted) return;
    const tagged: PendingWakeupNotice = {
      ...notice,
      sessionId: notice.sessionId ?? this.sessionId,
      ownerBranchId: notice.ownerBranchId ?? this.branchId,
    };
    if (tagged.sessionId !== this.sessionId) return;
    if (this.suppressedWakeupJobs.has(tagged.jobId)) return;
    this.pendingWakeups.push(tagged);
    if (this.activeCodemodeCallId === null) {
      this.flushJobWakeups();
    }
  }

  flushJobWakeups(): number {
    if (
      this.disposed ||
      this.shutdownAbort.signal.aborted ||
      this.activeCodemodeCallId !== null ||
      this.pendingWakeups.length === 0
    ) {
      return 0;
    }
    const batch = this.pendingWakeups.splice(0, this.pendingWakeups.length);
    const ancestors = this.getBranchAncestorIds();
    const deferred: PendingWakeupNotice[] = [];
    let delivered = 0;
    let hotSteerDelivered = 0;
    for (const notice of batch) {
      if (notice.sessionId !== undefined && notice.sessionId !== this.sessionId) continue;
      if (this.suppressedWakeupJobs.has(notice.jobId) || this.jobManager.isWakeupConsumed(notice.jobId)) {
        this.registeredWakeupJobs.delete(notice.jobId);
        continue;
      }
      if (notice.ownerBranchId !== undefined && !ancestors.has(notice.ownerBranchId)) {
        deferred.push(notice);
        continue;
      }
      if (!this.jobManager.isJobOwnedByBranch(notice.jobId, this.branchId, ancestors)) {
        this.registeredWakeupJobs.delete(notice.jobId);
        continue;
      }
      if (notice.coldWake) {
        if (!this.jobManager.tryDeliverHotWakeup(notice.jobId, this.branchId, ancestors, this.isAgentBusy())) {
          // Idle before claiming, supervisor/cancel won the claim, or ownership changed.
          this.registeredWakeupJobs.delete(notice.jobId);
          continue;
        }
      } else {
        this.jobManager.markWakeupConsumed(notice.jobId, "delivered", this.branchId, ancestors);
      }
      this.registeredWakeupJobs.delete(notice.jobId);
      this.pi.sendMessage(
        {
          customType: "pi-codemode:job-done",
          content: notice.text,
          display: true,
          details: { jobId: notice.jobId },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
      delivered++;
      if (notice.coldWake) hotSteerDelivered++;
    }
    if (deferred.length > 0) {
      this.pendingWakeups.push(...deferred);
    }
    if (delivered > 0) {
      this.telemetry.record(
        {
          event: "runtime_lifecycle",
          kind: "job_wakeup_delivered",
          detail: hotSteerDelivered > 0 ? `count=${delivered},hot_steer=${hotSteerDelivered}` : `count=${delivered}`,
        },
        this.buildTelemetryContext(),
      );
    }
    return delivered;
  }

  private timingContext(toolCallId: string, ctx?: ExtensionContext): TelemetryContext | undefined {
    if (!this.telemetry.isEnabled()) return undefined;
    const sm =
      (ctx?.sessionManager as typeof this.sessionManagerRef | undefined) ?? this.sessionManagerRef;
    const isPersisted =
      typeof sm?.isPersisted === "function"
        ? sm.isPersisted()
        : typeof sm?.getSessionFile === "function"
          ? Boolean(sm.getSessionFile())
          : undefined;
    if (!this.telemetry.shouldRecord(isPersisted)) return undefined;
    return { toolCallId, sessionId: sm?.getSessionId?.() ?? this.sessionId, isPersisted };
  }

  private buildTelemetryContext(ctx?: ExtensionContext, toolCallId?: string): TelemetryContext {
    const sm =
      (ctx?.sessionManager as typeof this.sessionManagerRef | undefined) ?? this.sessionManagerRef;
    const entries = sm?.getEntries?.() ?? this.latestBranchEntries;
    const rawLeafId =
      typeof sm?.getLeafId === "function"
        ? (sm.getLeafId() ?? null)
        : this.branchId === "root"
          ? null
          : this.branchId;
    const leafLine = findEntryLineNumber(entries, rawLeafId);
    const sessionFile = typeof sm?.getSessionFile === "function" ? (sm.getSessionFile() ?? null) : null;
    const isPersisted =
      typeof sm?.isPersisted === "function"
        ? sm.isPersisted()
        : typeof sm?.getSessionFile === "function"
          ? Boolean(sessionFile)
          : undefined;
    const model = (ctx as { model?: { provider?: string; id?: string } } | undefined)?.model;
    const provider = model?.provider ?? this.lastModelMeta.provider;
    const modelId = model?.id ?? this.lastModelMeta.modelId;
    if (model?.provider || model?.id) {
      this.lastModelMeta = {
        ...(model.provider ? { provider: model.provider } : {}),
        ...(model.id ? { modelId: model.id } : {}),
      };
    }
    return {
      sessionId: this.sessionId,
      sessionFile,
      ...(isPersisted !== undefined ? { isPersisted } : {}),
      entriesCount: entries.length,
      branchId: rawLeafId ?? (typeof sm?.getLeafId === "function" ? "root" : this.branchId),
      leafId: rawLeafId,
      leafLine,
      ...(toolCallId ? { toolCallId } : {}),
      inT3: this.config.inT3,
      ...(provider ? { provider } : {}),
      ...(modelId ? { modelId } : {}),
    };
  }

  syncSessionMeta(ctx: ExtensionContext): void {
    const sm = ctx.sessionManager as {
      getSessionId?: () => string;
      getSessionFile?: () => string | undefined;
      isPersisted?: () => boolean;
      getLeafId?: () => string | null;
      getBranch?: (leafId?: string) => RawBranchEntry[];
      getEntries?: () => RawBranchEntry[];
    };
    this.sessionManagerRef = sm;
    this.captureHostIdle(ctx);
    const mr = (ctx as { modelRegistry?: ModelHelperRegistry } | undefined)?.modelRegistry;
    if (mr) {
      this.modelRegistryRef = mr;
    }
    const model = (ctx as { model?: { provider?: string; id?: string } } | undefined)?.model;
    if (model?.provider || model?.id) {
      this.lastModelMeta = {
        ...(model.provider ? { provider: model.provider } : {}),
        ...(model.id ? { modelId: model.id } : {}),
      };
    }
    const nextSessionId = sm.getSessionId?.() ?? this.sessionId;
    if (nextSessionId !== this.sessionId) {
      const prevJobManager = this.jobManager;
      this.sessionId = nextSessionId;
      this.undoStore = this.createUndoStore(nextSessionId);
      this.jobManager = this.createJobManager(nextSessionId);
      this.pageStore = this.createPageStore(nextSessionId);
      void prevJobManager.disposeAllAttached().catch(() => {});
      this.sessionKvStore.resetAll();
      this.vmBranchLeafId = null;
      this.pendingBarrierCheckpoints.clear();
      this.pendingWakeups.length = 0;
      this.watchedWakeupJobs.clear();
      this.watchedWakeupAborts.clear();
      this.suppressedWakeupJobs.clear();
      this.coldWakeJobs.clear();
      this.deliveredColdWakeJobs.clear();
      this.quietJobIds.clear();
      this.registeredWakeupJobs.clear();
      this.trashedPaths.clear();
      this.sessionWakeupAbort.abort();
      this.sessionWakeupAbort = new AbortController();
    }
    this.branchId = sm.getLeafId?.() ?? "root";
    this.latestBranchEntries = sm.getBranch?.() ?? [];
    const allEntries = sm.getEntries?.();
    if (allEntries && allEntries.length > 0) {
      this.pageStore.backfillSourceEntriesFromEntries(allEntries);
    } else if (this.latestBranchEntries.length > 0) {
      this.pageStore.backfillSourceEntriesFromEntries(this.latestBranchEntries);
    }
    if (!this.storagePruneScheduled && !this.disposed) {
      this.storagePruneScheduled = true;
      const activeSeg = sanitizeSessionSegment(this.sessionId);
      void Promise.allSettled([
        pruneExpiredSessionDirs({ rootDir: join(this.config.baseDir, "jobs"), activeSegment: activeSeg, checkLiveJobs: true }),
        pruneExpiredSessionDirs({ rootDir: join(this.config.baseDir, "undo"), activeSegment: activeSeg, checkLiveJobs: false }),
        pruneExpiredSessionDirs({ rootDir: join(this.config.baseDir, "pages"), activeSegment: activeSeg, checkLiveJobs: false }),
      ]);
    }
  }

  extractBranchHistoricalTools(entries: readonly RawBranchEntry[]): string[] {
    const names = new Set<string>();
    for (const entry of entries) {
      if (entry.message?.role === "system" && Array.isArray(entry.message.toolsAdded)) {
        for (const tool of entry.message.toolsAdded) {
          if (tool && typeof tool.name === "string") names.add(tool.name);
        }
      }
    }
    return Array.from(names);
  }

  extractKeepEntries(entries: readonly RawBranchEntry[]): KeepBranchEntry[] {
    const out: KeepBranchEntry[] = [];
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === KEEP_BRANCH_ENTRY_TYPE && entry.data) {
        out.push(entry.data as KeepBranchEntry);
      }
    }
    return out;
  }

  private findBarrierSourceEntry(
    fromId: string | undefined,
    allById: ReadonlyMap<string, RawBranchEntry>,
  ): RawBranchEntry | null {
    let curId = fromId;
    const visited = new Set<string>();
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const entry = allById.get(curId);
      if (!entry) break;
      // Non-model-visible boundary drafts (custom / context_edit) may be flushed
      // between the batch's toolResult entries and ACM's branch_summary; walk past them.
      if (entry.type === "custom" || entry.type === "context_edit") {
        curId = entry.parentId ?? undefined;
        continue;
      }
      if (!entry.message || entry.message.role !== "toolResult") break;
      const details = entry.message.details;
      if (details && typeof details === "object" && "postBarrier" in details && details.postBarrier) {
        return entry;
      }
      curId = entry.parentId ?? undefined;
    }
    return null;
  }

  private findBarrierSourceCallId(fromId: string | undefined, allById: ReadonlyMap<string, RawBranchEntry>): string | null {
    const src = this.findBarrierSourceEntry(fromId, allById);
    if (!src?.message) return null;
    return typeof src.message.toolCallId === "string" && src.message.toolCallId ? src.message.toolCallId : null;
  }

  private isInSameBatchResultChain(
    fromId: string | undefined,
    targetEntryId: string,
    allById: ReadonlyMap<string, RawBranchEntry>,
  ): boolean {
    let curId = fromId;
    const visited = new Set<string>();
    while (curId && !visited.has(curId)) {
      if (curId === targetEntryId) return true;
      visited.add(curId);
      const entry = allById.get(curId);
      if (!entry) break;
      if (entry.type === "custom" || entry.type === "context_edit") {
        curId = entry.parentId ?? undefined;
        continue;
      }
      if (!entry.message || entry.message.role !== "toolResult") break;
      curId = entry.parentId ?? undefined;
    }
    return false;
  }

  private findPostCrossingCheckpointAnchor(
    allEntries: readonly RawBranchEntry[],
    oldToolResultEntryId: string,
  ): string | null {
    const allById = new Map<string, RawBranchEntry>();
    for (const e of allEntries) allById.set(e.id, e);
    let summary: RawBranchEntry | null = null;
    for (let i = allEntries.length - 1; i >= 0; i--) {
      const e = allEntries[i]!;
      if (
        e.type === "branch_summary" &&
        this.isInSameBatchResultChain(e.fromId, oldToolResultEntryId, allById)
      ) {
        summary = e;
        break;
      }
    }
    if (!summary) return null;
    for (let i = allEntries.length - 1; i >= 0; i--) {
      const e = allEntries[i]!;
      if (e.type === "custom_message" && e.customType === "acm:post_barrier" && e.parentId === summary.id) {
        return e.id;
      }
    }
    return summary.id;
  }

  private refreshBranchFromSessionManager(): void {
    const sm = this.sessionManagerRef;
    if (!sm) return;
    if (typeof sm.getLeafId === "function") {
      this.branchId = sm.getLeafId() ?? "root";
    }
    if (typeof sm.getBranch === "function") {
      this.latestBranchEntries = sm.getBranch() ?? [];
    }
  }

  private collectAnchorAncestors(anchorId: string, liveBranch: readonly RawBranchEntry[], liveIds: ReadonlySet<string>): Set<string> {
    const byAnchor = this.sessionManagerRef?.getBranch?.(anchorId);
    const source = byAnchor && byAnchor.length > 0 ? byAnchor : liveIds.has(anchorId) ? liveBranch : [];
    const ancestors = new Set<string>(["root", anchorId]);
    for (const e of source) {
      if (e && typeof e.id === "string") ancestors.add(e.id);
    }
    return ancestors;
  }

  private collectBarrierHandoffJobIds(exclude?: ReadonlySet<string>): string[] {
    const ancestors = this.getBranchAncestorIds();
    const ids = new Set<string>();
    for (const jobId of this.jobManager.listNonTerminalOwnedJobIds(this.branchId, ancestors)) {
      if (!exclude?.has(jobId)) ids.add(jobId);
    }
    for (const notice of this.pendingWakeups) {
      if (exclude?.has(notice.jobId)) continue;
      if (notice.sessionId !== undefined && notice.sessionId !== this.sessionId) continue;
      if (this.suppressedWakeupJobs.has(notice.jobId) || this.jobManager.isWakeupConsumed(notice.jobId)) continue;
      if ((notice.ownerBranchId === undefined || ancestors.has(notice.ownerBranchId)) &&
          this.jobManager.isJobOwnedByBranch(notice.jobId, this.branchId, ancestors)) {
        ids.add(notice.jobId);
      }
    }
    for (const [jobId, reg] of this.registeredWakeupJobs) {
      if (exclude?.has(jobId)) continue;
      if (reg.sessionId !== this.sessionId) continue;
      if (this.suppressedWakeupJobs.has(jobId) || this.jobManager.isWakeupConsumed(jobId)) continue;
      if (ancestors.has(reg.ownerBranchId) && this.jobManager.isJobOwnedByBranch(jobId, this.branchId, ancestors)) {
        ids.add(jobId);
      }
    }
    if (this.isT3ColdWakeEligible()) {
      for (const jobId of this.jobManager.scanReceipts()) {
        if (exclude?.has(jobId) || ids.has(jobId)) continue;
        if (this.suppressedWakeupJobs.has(jobId) || this.deliveredColdWakeJobs.has(jobId)) continue;
        const wakeupState = this.jobManager.readWakeupState(jobId);
        if (wakeupState !== "absent" && wakeupState !== "cold_dispatched") continue;
        if (!this.coldWakeJobs.has(jobId) && !this.jobManager.isColdWakeJob(jobId)) continue;
        if (this.jobManager.isJobOwnedByBranch(jobId, this.branchId, ancestors)) {
          ids.add(jobId);
        }
      }
    }
    return Array.from(ids);
  }

  handleJobAdopted(jobId: string): void {
    if (this.disposed || this.shutdownAbort.signal.aborted) return;
    const targetBranchId = this.branchId;
    const targetAncestors = this.getBranchAncestorIds();
    for (const notice of this.pendingWakeups) {
      if (notice.jobId === jobId) {
        notice.ownerBranchId = targetBranchId;
      }
    }
    const reg = this.registeredWakeupJobs.get(jobId);
    const oldAbort = this.watchedWakeupAborts.get(jobId);
    if (oldAbort) {
      this.watchedWakeupAborts.delete(jobId);
      this.watchedWakeupJobs.delete(jobId);
      oldAbort.abort();
    }
    const alreadyQueued = this.pendingWakeups.some((n) => n.jobId === jobId);
    const canWatch =
      !this.suppressedWakeupJobs.has(jobId) &&
      !this.jobManager.isWakeupConsumed(jobId) &&
      !alreadyQueued;
    if (reg && reg.sessionId === this.sessionId) {
      const nextAncestors = new Set<string>(targetAncestors);
      this.registeredWakeupJobs.set(jobId, {
        ...reg,
        ownerBranchId: targetBranchId,
        ownerAncestors: nextAncestors,
      });
      if (canWatch) {
        this.watchJobForWakeup(jobId, {
          quiet: reg.quiet,
          ownerBranchId: targetBranchId,
          ownerAncestors: nextAncestors,
        });
      }
    } else if (!reg && canWatch && this.jobManager.hasOrdinaryWake(jobId)) {
      this.watchJobForWakeup(jobId);
    } else if (
      !reg &&
      canWatch &&
      this.jobManager.isColdWakeJob(jobId) &&
      (this.jobManager.readWakeupState(jobId) === "hot_pending" ||
        (this.isT3ColdWakeEligible() &&
          this.jobManager.readWakeupState(jobId) === "absent" &&
          !this.jobManager.hasTerminalReceipt(jobId)))
    ) {
      this.registerColdWakeJob(jobId);
      this.watchJobForWakeup(jobId, {
        quiet: this.quietJobIds.has(jobId) || this.jobManager.isJobQuiet(jobId),
        ownerBranchId: targetBranchId,
        ownerAncestors: targetAncestors,
      });
    }
  }

  private rebindPendingTerminalBarrierJob(jobId: string): void {
    if (this.pendingBarrierCheckpoints.size === 0) return;
    const allEntries = this.sessionManagerRef?.getEntries?.() ?? this.latestBranchEntries;
    const liveBranch = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
    const liveIds = new Set(liveBranch.map((e) => e.id));
    for (const [oldEntryId, pending] of this.pendingBarrierCheckpoints.entries()) {
      const isPost = Boolean(pending.postBarrierJobIds?.includes(jobId));
      const isHandoff = !isPost && Boolean(pending.handoffJobIds?.includes(jobId));
      if (!isPost && !isHandoff) continue;
      const anchorId = this.findPostCrossingCheckpointAnchor(allEntries, oldEntryId);
      if (!anchorId || !liveIds.has(anchorId)) continue;
      if (isHandoff) {
        const currentOwner = this.jobManager.getOwnerBranchId(jobId);
        if (currentOwner !== undefined && !pending.handoffSource?.has(currentOwner)) return;
        const anchorAncestors = this.collectAnchorAncestors(anchorId, liveBranch, liveIds);
        if (currentOwner !== undefined && anchorAncestors.has(currentOwner)) return;
      }
      this.jobManager.rebindTerminalBranchSync(jobId, anchorId, isPost ? "post-barrier commit" : "barrier handoff");
      return;
    }
  }

  private async migrateBarrierJobs(
    jobIds: readonly string[],
    anchorId: string,
    anchorAncestors: ReadonlySet<string>,
    anchorIsLive: boolean,
    auditNote: string,
    handoffSource?: ReadonlySet<string>,
  ): Promise<void> {
    const uniqueIds = Array.from(new Set(jobIds));
    await Promise.allSettled(
      uniqueIds.map(async (jobId) => {
        const reg = this.registeredWakeupJobs.get(jobId);
        const currentOwner = handoffSource ? this.jobManager.getOwnerBranchId(jobId) : undefined;
        if (currentOwner !== undefined && !handoffSource?.has(currentOwner)) return;
        const alreadyOwned = currentOwner !== undefined && anchorAncestors.has(currentOwner);
        const effectiveOwnerId = alreadyOwned ? currentOwner : anchorId;
        if (!alreadyOwned) {
          // Stop any pre-crossing watcher before rebinding so it cannot observe the new ownerBranchId with stale branch args.
          const oldAbort = this.watchedWakeupAborts.get(jobId);
          if (oldAbort) {
            this.watchedWakeupAborts.delete(jobId);
            this.watchedWakeupJobs.delete(jobId);
            oldAbort.abort();
          }
          await this.jobManager.rebindBranch(jobId, anchorId, auditNote).catch(() => false);
        }
        for (const notice of this.pendingWakeups) {
          if (notice.jobId === jobId && (notice.ownerBranchId === undefined || !anchorAncestors.has(notice.ownerBranchId))) {
            notice.ownerBranchId = effectiveOwnerId;
          }
        }
        if (reg && reg.sessionId === this.sessionId) {
          const needsWatcherRebind = !alreadyOwned || !anchorAncestors.has(reg.ownerBranchId);
          if (!needsWatcherRebind) return;
          if (alreadyOwned) {
            const oldAbort = this.watchedWakeupAborts.get(jobId);
            if (oldAbort) {
              this.watchedWakeupAborts.delete(jobId);
              this.watchedWakeupJobs.delete(jobId);
              oldAbort.abort();
            }
          }
          const nextAncestors = new Set<string>(anchorAncestors);
          this.registeredWakeupJobs.set(jobId, {
            ...reg,
            ownerBranchId: effectiveOwnerId,
            ownerAncestors: nextAncestors,
          });
          const alreadyQueued = this.pendingWakeups.some((n) => n.jobId === jobId);
          if (
            anchorIsLive &&
            !this.disposed &&
            !this.shutdownAbort.signal.aborted &&
            !this.suppressedWakeupJobs.has(jobId) &&
            !this.jobManager.isWakeupConsumed(jobId) &&
            !alreadyQueued
          ) {
            this.watchJobForWakeup(jobId, {
              quiet: reg.quiet,
              ownerBranchId: effectiveOwnerId,
              ownerAncestors: nextAncestors,
            });
          }
        }
      }),
    );
  }

  private async flushPendingBarrierCheckpoints(
    dropIfMissing: boolean,
    ctx?: ExtensionContext,
    opts: { rollbackUnbound?: boolean; deferWakeupFlush?: boolean; boundary?: "turn_end" } = {},
  ): Promise<void> {
    if (this.pendingBarrierCheckpoints.size === 0 && this.pendingBarrierVmState === null) return;
    this.refreshBranchFromSessionManager();
    const allEntries = this.sessionManagerRef?.getEntries?.() ?? this.latestBranchEntries;
    const liveBranch = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
    const liveIds = new Set(liveBranch.map((e) => e.id));
    let migratedAnyJobs = false;
    let processedAnyBarrier = false;

    if (this.pendingBarrierVmState) {
      const pendingVm = this.pendingBarrierVmState;
      const anchorId = pendingVm.entryId
        ? this.findPostCrossingCheckpointAnchor(allEntries, pendingVm.entryId)
        : null;
      if (anchorId) {
        this.pendingBarrierVmState = null;
        if (this.vm && this.vm.isRunning && this.vmGeneration === pendingVm.vmGeneration) {
          await this.vm.commitBarrierBackup().catch(() => {});
        }
      } else if (dropIfMissing && (pendingVm.entryId !== null || opts.rollbackUnbound)) {
        this.pendingBarrierVmState = null;
        this.barrierHasPostState = false;
        this.pendingStagedByCallId.delete(pendingVm.callId);
        if (this.vm && this.vm.isRunning && this.vmGeneration === pendingVm.vmGeneration) {
          const rolled = pendingVm.recycledAfterBarrier
            ? { restored: false, vars: [] as VarSummary[] }
            : await this.vm.rollbackBarrierBackup().catch(() => ({ restored: false, vars: [] as VarSummary[] }));
          if (rolled.restored) {
            this.lastCheckpoint = pendingVm.previousCheckpoint;
            this.cachedVarsInventoryLine =
              formatVarsInventoryLine(rolled.vars) ?? pendingVm.previousVarsInventoryLine;
            if (this.activeContextHash.context && pendingVm.previousBranchHelpersHash !== undefined) {
              this.activeContextHash.context = {
                ...this.activeContextHash.context,
                branchHelpersHash: pendingVm.previousBranchHelpersHash,
              };
            }
            if (pendingVm.previousOneShotVmNotice !== null && this.oneShotVmNotice === null) {
              this.oneShotVmNotice = pendingVm.previousOneShotVmNotice;
            }
          } else {
            this.vmGeneration++;
            this.latestCellCallId = null;
            await this.vm.dispose().catch(() => {});
            this.vm = null;
            this.lastCheckpoint = undefined;
            this.cachedVarsInventoryLine = null;
          }
        }
      }
    }

    for (const [oldEntryId, pending] of Array.from(this.pendingBarrierCheckpoints.entries())) {
      const anchorId = this.findPostCrossingCheckpointAnchor(allEntries, oldEntryId);
      if (!anchorId) {
        if (dropIfMissing) {
          this.pendingBarrierCheckpoints.delete(oldEntryId);
          processedAnyBarrier = true;
          if (pending.prepared) {
            this.telemetry.record(
              {
                event: "runtime_lifecycle",
                kind: "checkpoint_gap",
                reason: "anchor_missing",
                detail: "stage=barrier_drop",
              },
              this.buildTelemetryContext(ctx, pending.callId),
            );
          }
        }
        continue;
      }
      this.pendingBarrierCheckpoints.delete(oldEntryId);
      processedAnyBarrier = true;
      const anchorIsLive = liveIds.has(anchorId);
      const hasPostJobs = Boolean(pending.postBarrierJobIds?.length);
      const hasHandoffJobs = Boolean(pending.handoffJobIds?.length);
      if (hasPostJobs || hasHandoffJobs) {
        const anchorAncestors = this.collectAnchorAncestors(anchorId, liveBranch, liveIds);
        if (hasHandoffJobs) {
          const postSet = new Set(pending.postBarrierJobIds ?? []);
          const handoffOnly = pending.handoffJobIds!.filter((id) => !postSet.has(id));
          if (handoffOnly.length > 0) {
            await this.migrateBarrierJobs(handoffOnly, anchorId, anchorAncestors, anchorIsLive, "barrier handoff", pending.handoffSource);
            migratedAnyJobs = true;
          }
        }
        if (hasPostJobs) {
          await this.migrateBarrierJobs(pending.postBarrierJobIds!, anchorId, anchorAncestors, anchorIsLive, "post-barrier commit");
          migratedAnyJobs = true;
        }
      }
      if (anchorIsLive) {
        if (pending.keepEntries?.length) {
          for (const entry of pending.keepEntries) {
            this.pi.appendEntry(KEEP_BRANCH_ENTRY_TYPE, entry);
          }
        }
        if (pending.kvEntries?.length) {
          for (const entry of pending.kvEntries) {
            this.pi.appendEntry(KV_BRANCH_ENTRY_TYPE, entry);
          }
        }
        this.refreshBranchFromSessionManager();
        if (this.activeContextHash.context) {
          const updatedKeepMap = projectActiveKeepHelpers(this.extractKeepEntries(this.latestBranchEntries));
          this.activeContextHash.context = {
            ...this.activeContextHash.context,
            branchHelpersHash: computeBranchHelpersHash(updatedKeepMap),
          };
        }
      }
      if (!pending.prepared) continue;
      const committed = await this.commitCheckpointAtBoundary(
        pending.prepared, anchorId, pending.callId, opts.boundary ?? "barrier_flush", ctx,
      );
      if (committed.kind === "committed") {
        if (
          anchorIsLive &&
          pending.vmGeneration === this.vmGeneration &&
          pending.callId === this.latestCellCallId &&
          !pending.prepared.dataOnly
        ) {
          this.lastCheckpoint = committed.checkpoint;
        }
      } else if (committed.kind === "gap") {
        const safeErr = committed.errorDetail ? redactLedgerDetail(committed.errorDetail, 160) : undefined;
        this.telemetry.record(
          {
            event: "runtime_lifecycle",
            kind: "checkpoint_gap",
            reason: committed.reason,
            detail: "stage=barrier_commit",
            ...(safeErr ? { errorHead: safeErr } : {}),
          },
          this.buildTelemetryContext(ctx, pending.callId),
        );
        ctx?.ui?.notify?.(
          `pi-codemode checkpoint commit skipped (${committed.reason}${safeErr ? `: ${safeErr}` : ""}): ${committed.banner}`,
          "warning",
        );
      }
    }
    if ((migratedAnyJobs || processedAnyBarrier) && !opts.deferWakeupFlush && this.activeCodemodeCallId === null) {
      this.flushJobWakeups();
    }
  }

  extractBranchMessageRefs(entries: readonly RawBranchEntry[]): BranchMessageRef[] {
    const refs: BranchMessageRef[] = [];
    const seenCallIds = new Set<string>();
    const allById = new Map<string, RawBranchEntry>();
    for (const e of this.sessionManagerRef?.getEntries?.() ?? entries) {
      allById.set(e.id, e);
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.type === "branch_summary") {
        const meta = entry.details as BranchPreservationMeta | undefined;
        const barrierCallId = this.findBarrierSourceCallId(entry.fromId, allById);
        // Only clear ancestor checkpoints across a branch_summary with explicit VM-clearing
        // semantics (preserveVm === false, or a barrier crossing without preserveVm: true).
        // Ordinary Pi /tree branch summaries carry no preserveVm flag and must keep target checkpoints.
        if (meta?.preserveVm === false || (barrierCallId !== null && meta?.preserveVm !== true)) {
          refs.length = 0;
        }
        if (barrierCallId && !seenCallIds.has(barrierCallId)) {
          const next = entries[i + 1];
          const anchorId =
            next && next.type === "custom_message" && next.customType === "acm:post_barrier" && next.parentId === entry.id
              ? next.id
              : entry.id;
          seenCallIds.add(barrierCallId);
          refs.push({
            entryId: `${anchorId}:barrier_call`,
            role: "assistant",
            toolCalls: [{ toolCallId: barrierCallId, name: "codemode" }],
          });
          refs.push({
            entryId: anchorId,
            role: "toolResult",
            toolCallId: barrierCallId,
          });
        }
        continue;
      }
      const msg = entry.message;
      if (!msg) continue;
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const toolCalls: Array<{ toolCallId: string; name: string }> = [];
        for (const part of msg.content) {
          if (
            part &&
            typeof part === "object" &&
            (part as { type?: unknown }).type === "toolCall" &&
            typeof (part as { id?: unknown }).id === "string" &&
            typeof (part as { name?: unknown }).name === "string"
          ) {
            const id = (part as { id: string }).id;
            seenCallIds.add(id);
            toolCalls.push({
              toolCallId: id,
              name: (part as { name: string }).name,
            });
          }
        }
        if (toolCalls.length > 0) {
          refs.push({ entryId: entry.id, role: "assistant", toolCalls });
        }
      } else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
        const vmCleared =
          msg.details && typeof msg.details === "object" && (msg.details as { vmCleared?: unknown }).vmCleared === true;
        refs.push({
          entryId: entry.id,
          role: "toolResult",
          toolCallId: msg.toolCallId,
          ...(vmCleared ? { vmCleared: true } : {}),
        });
      }
    }
    return refs;
  }

  getHelperAvailability(registry?: ModelHelperRegistry | null): HelperAvailability {
    const reg = registry ?? this.modelRegistryRef;
    return {
      classify: isClassifyHelperAvailable(this.config.classify, reg),
      llm: isLlmHelperAvailable(this.config.llm, reg),
    };
  }

  needsLoadoutRefreshForHelpers(): boolean {
    if (!this.lastLoadoutHelpers) return false;
    const cur = this.getHelperAvailability();
    return cur.classify !== this.lastLoadoutHelpers.classify || cur.llm !== this.lastLoadoutHelpers.llm;
  }

  prepareLoadout(loadout: ToolLoadout): CodemodeLoadout {
    this.lastLoadout = loadout;
    // Read live branch entries directly from sessionManager so AgentSession.navigateTree
    // (which refreshes loadout BEFORE emitting session_tree) immediately sees the new branch.
    const liveEntries = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
    if (this.sessionManagerRef?.getBranch) {
      this.latestBranchEntries = liveEntries;
      this.branchId = this.sessionManagerRef.getLeafId?.() ?? this.branchId;
    }
    const historicalTools = this.extractBranchHistoricalTools(liveEntries);
    const t3IndexPrefixes = process.env.T3_MCP_URL ? ["mcp__t3-code__"] : [];
    const helpers = this.getHelperAvailability();
    this.lastLoadoutHelpers = helpers;
    return buildCodemodeLoadout(loadout, {
      fallback: this.config.fallback,
      branchHistoricalToolNames: historicalTools,
      hasMcpServersSection: true,
      t3IndexPrefixes,
      toolAdapters: this.config.toolAdapters,
      pinnedTools: this.config.pinnedTools,
      helpers,
    });
  }

  async ensureVmInitialized(
    ctx: ExtensionContext,
    opts: {
      skipSnapshotRestore?: boolean;
      toolCallId?: string;
      inFlightCall?: { assistantEntryId: string; toolCallId: string };
      onInitMemoryStats?: (stats: VmMemoryStats) => void;
    } = {},
  ): Promise<VmClient> {
    this.syncSessionMeta(ctx);
    await this.flushPendingBarrierCheckpoints(true, ctx, { deferWakeupFlush: true });
    const callId = opts.toolCallId ?? opts.inFlightCall?.toolCallId;
    if (this.vm && this.vm.isRunning) {
      const stillOnBranch =
        !this.vmBranchLeafId ||
        this.latestBranchEntries.length === 0 ||
        this.isSameBranchUninterrupted(this.latestBranchEntries, this.vmBranchLeafId);
      if (stillOnBranch) {
        return this.vm;
      }
      const preserveMode = this.canPreserveVmAcrossBranchSwitch();
      if (preserveMode) {
        this.barrierHasPostState = false;
        this.vmBranchLeafId = this.latestBranchEntries.at(-1)?.id ?? null;
        this.lastCheckpoint = undefined;
        this.sessionKvStore.resetOverlay();
        const keepMap = projectActiveKeepHelpers(this.extractKeepEntries(this.latestBranchEntries));
        if (preserveMode === "barrier_post_state" && keepMap.size > 0) {
          const existingVars = await this.vm.getVars().catch(() => [] as VarSummary[]);
          const existingNames = new Set(existingVars.map((v) => v.name));
          const missingKeepMap = new Map<string, ActiveKeepHelper>();
          for (const [k, v] of keepMap) {
            if (!existingNames.has(k)) missingKeepMap.set(k, v);
          }
          if (missingKeepMap.size > 0) {
            await installTrackAIntoVm(this.vm, missingKeepMap, []);
          }
        }
        if (this.activeContextHash.context) {
          this.activeContextHash.context = {
            ...this.activeContextHash.context,
            branchHelpersHash: computeBranchHelpersHash(keepMap),
          };
        }
        this.telemetry.record(
          {
            event: "runtime_lifecycle",
            kind: "vm_branch_switch",
            detail: preserveMode,
          },
          this.buildTelemetryContext(ctx, callId),
        );
        return this.vm;
      }
      // Branch switched without preserveVm opt-in: dispose the departed branch's VM to prevent leakage.
      this.telemetry.record(
        {
          event: "runtime_lifecycle",
          kind: "vm_branch_switch",
          detail: "disposed",
        },
        this.buildTelemetryContext(ctx, callId),
      );
      this.stopVmIdleTimer();
      this.vmHibernated = false;
      this.releasePinnedHibernateCheckpoint();
      this.barrierHasPostState = false;
      this.vmGeneration++;
      this.latestCellCallId = null;
      await this.vm.dispose();
      this.vm = null;
      this.lastCheckpoint = undefined;
      this.cachedVarsInventoryLine = null;
      this.lastMemoryNoticeLevel = "none";
      this.oneShotVmNotice = null;
      this.persistentVmDegradation = null;
      this.lastCompactionFailure = null;
      this.sessionKvStore.resetOverlay();
    }

    const vmStartT0 = performance.now();
    const continuityBranch = opts.skipSnapshotRestore
      ? this.latestBranchEntries
      : this.resolveColdContinuityBranch(this.latestBranchEntries, opts.inFlightCall);
    const crossedBranch = continuityBranch !== this.latestBranchEntries;
    const baseKeepEntries = this.baseKeepEntriesOverride ?? this.extractKeepEntries(this.latestBranchEntries);
    const activeKeepEntries = this.extraKeepEntriesOverride
      ? [...baseKeepEntries, ...this.extraKeepEntriesOverride]
      : baseKeepEntries;
    const snapshotKeepEntries = crossedBranch ? this.extractKeepEntries(continuityBranch) : undefined;
    const rawBranchRefs = this.extractBranchMessageRefs(continuityBranch);
    const branchRefs =
      !crossedBranch && opts.inFlightCall && this.isInFlightTailAssistant(this.latestBranchEntries, opts.inFlightCall)
        ? this.stripInFlightCall(rawBranchRefs, opts.inFlightCall)
        : rawBranchRefs;
    const adapterBindings = buildAdapterBindingsPayload(this.config.toolAdapters);
    const availableToolNames = new Set((this.pi.getAllTools?.() ?? []).map((t) => t.name));
    const terminalCallKeys: string[] = [];
    const terminalToolNames: string[] = [];
    for (const adapter of this.config.toolAdapters) {
      if (adapter.kind !== "terminal") continue;
      if (availableToolNames.has(adapter.tool)) {
        terminalCallKeys.push(adapterCallKey(adapter));
        terminalToolNames.push(adapter.tool);
      }
    }
    const pinnedState = this.pinnedHibernateCheckpoint;
    this.pinnedHibernateCheckpoint = null;
    const pinnedForInit =
      pinnedState &&
      this.vmHibernated &&
      !opts.skipSnapshotRestore &&
      pinnedState.sessionId === this.sessionId &&
      (!pinnedState.branchLeafId ||
        (this.latestBranchEntries.length > 0 &&
          this.isSameBranchUninterrupted(this.latestBranchEntries, pinnedState.branchLeafId)))
        ? pinnedState.pinned
        : undefined;
    if (pinnedState && !pinnedForInit) {
      void pinnedState.pinned.release().catch(() => {});
    }
    let init: Awaited<ReturnType<ContinuityCoordinator["initialize"]>>;
    try {
      init = await this.coordinator.initialize({
        sessionId: this.sessionId,
        keepEntries: activeKeepEntries,
        ...(snapshotKeepEntries ? { snapshotKeepEntries } : {}),
        branchEntries: branchRefs,
        rewriterHash: REWRITER_HASH,
        trustContext: { cwd: ctx.cwd, mode: this.config.snapshots },
        skipSnapshotRestore: opts.skipSnapshotRestore,
        ...(pinnedForInit ? { pinnedCheckpoint: pinnedForInit } : {}),
        adapterGlobals: {
          ...adapterBindings,
          terminalCallKeys,
          terminalToolNames,
        },
        createVm: () =>
          new VmClient({
            defaultCpuBudgetMs: this.config.defaultCpuBudgetMs,
          }),
      });
    } finally {
      if (pinnedForInit) {
        void pinnedForInit.release().catch(() => {});
      }
    }

    this.vm = init.vm;
    this.lastCompaction = null;
    this.lastCompactionFailure = null;
    this.vmHibernated = false;
    opts.onInitMemoryStats?.(init.info.memoryStats);
    const keepHashChanged =
      crossedBranch &&
      computeBranchHelpersHash(projectActiveKeepHelpers(snapshotKeepEntries!)) !== init.context.branchHelpersHash;
    this.activeContextHash.context = init.context;
    const coldDetailParts = [`init=${init.kind}`];
    if (crossedBranch) coldDetailParts.push("crossed=1");
    if (init.kind === "fresh" && init.unknownLoss) coldDetailParts.push("unknownLoss=1");
    if (init.info.jitHealthy === false) {
      coldDetailParts.push(`jit_slow=${init.info.jitWarmupMs}ms`);
      const warnMsg = `pi-codemode: QuickJS JIT warmup slow (${init.info.jitWarmupMs}ms >= 150ms threshold); VM may be running interpreted`;
      console.warn(warnMsg);
      ctx.ui?.notify?.(warnMsg, "warning");
    }
    this.telemetry.record(
      {
        event: "runtime_lifecycle",
        kind: "vm_cold_start",
        elapsedMs: Math.max(0, Math.round(performance.now() - vmStartT0)),
        detail: coldDetailParts.join(" "),
        ...(init.kind === "fresh" && init.reason ? { reason: init.reason } : {}),
        ...(init.kind === "fresh" && init.errorDetail ? { errorHead: redactLedgerDetail(init.errorDetail, 160) } : {}),
        ...(init.kind === "fresh" && init.lostVarNames.length > 0 ? { lostVarsCount: init.lostVarNames.length } : {}),
        ...(init.kind === "fresh" && init.quarantined.length > 0 ? { quarantinedCount: init.quarantined.length } : {}),
      },
      this.buildTelemetryContext(ctx, callId),
    );
    if (init.kind === "restored") {
      this.lastCheckpoint = keepHashChanged ? undefined : init.checkpoint;
    } else {
      this.lastCheckpoint = undefined;
      if (init.lostVarNames.length > 0 || init.unknownLoss || init.quarantined.length > 0) {
        this.oneShotVmNotice = formatFreshLossNotice(init);
      }
      if (PERSISTENT_CHECKPOINT_GAP_REASONS.has(init.reason)) {
        this.persistentVmDegradation = {
          kind: "checkpoint",
          text: formatCheckpointUnavailableNotice(init.reason),
        };
      }
    }
    this.vmBranchLeafId = this.latestBranchEntries.at(-1)?.id ?? null;
    return this.vm;
  }

  async executeCodemodeCall(
    toolCallId: string,
    code: string,
    signal: AbortSignal | undefined,
    ctx: ExtensionToolContext,
    description?: string,
  ): Promise<RunCodemodeCellResult> {
    if (
      this.pendingReadinessProbe &&
      this.pendingReadinessProbe.code === code &&
      toolCallId.startsWith(`${this.pendingReadinessProbe.parentToolCallId}/`)
    ) {
      this.pendingReadinessProbe.capturedTools = ctx.tools;
      return {
        ok: true,
        text: "",
        images: [],
        ledger: [],
        outputs: [],
        forgetUsed: false,
        forgetAllRequested: false,
        forgetAllIncludeKept: false,
      };
    }
    const timingCtx = this.timingContext(toolCallId, ctx);
    const startedAt = timingCtx ? performance.now() : 0;
    const timing: (ControllerTimings & { runnerFinishedAt?: number }) | undefined = timingCtx ? {} : undefined;
    let outcome: "ok" | "error" | "threw" | "skipped" = "threw";
    let finishCellSummary: ((update?: DeferredCellSummaryUpdate) => void) | undefined;
    let summaryUpdate: DeferredCellSummaryUpdate | undefined;
    try {
      const result = await this.executeCodemodeCallInternal(
        toolCallId,
        code,
        signal,
        ctx,
        description,
        timing,
        (finish) => { finishCellSummary = finish; },
        (reboundUpdate) => { summaryUpdate = reboundUpdate; },
      );
      summaryUpdate = {
        ...summaryUpdate,
        outputChars: result.text.length,
        ...(result.postBarrier ? { postBarrierOutputChars: result.postBarrier.text.length } : {}),
      };
      outcome = result.skippedByLatch ? "skipped" : result.ok ? "ok" : "error";
      return result;
    } finally {
      finishCellSummary?.(summaryUpdate);
      if (timingCtx && timing) {
        const now = performance.now();
        const { runnerFinishedAt, ...spans } = timing;
        this.telemetry.record({
          event: "tool_timing", boundary: "controller", outcome, controllerWallMs: now - startedAt,
          ...spans,
          ...(runnerFinishedAt === undefined ? {} : { afterRunnerMs: now - runnerFinishedAt }),
        }, timingCtx);
      }
    }
  }

  private async executeCodemodeCallInternal(
    toolCallId: string,
    code: string,
    signal: AbortSignal | undefined,
    ctx: ExtensionToolContext,
    description?: string,
    timing?: ControllerTimings & { runnerFinishedAt?: number },
    deferCellSummary?: CellRunnerDeps["deferCellSummary"],
    onReboundSummary?: (update: DeferredCellSummaryUpdate) => void,
  ): Promise<RunCodemodeCellResult> {
    this.touchActivity();
    this.stopVmIdleTimer();
    this.syncSessionMeta(ctx);
    const assistantEntryId =
      findAssistantEntryIdForToolCall(this.latestBranchEntries, toolCallId) ??
      findAssistantEntryIdForToolCall(this.sessionManagerRef?.getEntries?.() ?? [], toolCallId);

    // Check batch latch BEFORE even lazily booting the VM!
    if (assistantEntryId && this.batchLatch.checkSibling(assistantEntryId, toolCallId)) {
      const skippedText = "skipped: control request pending";
      this.telemetry.record(
        {
          event: "cell_summary",
          ok: true,
          skippedByLatch: true,
          elapsedMs: 0,
          nestedCallCount: 0,
          outputChars: skippedText.length,
          truncated: false,
          lintWarningCount: 0,
          discardedBindingsCount: 0,
          argRepairCount: 0,
          jobPending: false,
        },
        this.buildTelemetryContext(ctx, toolCallId),
      );
      return {
        ok: true,
        skippedByLatch: true,
        text: skippedText,
        images: [],
        ledger: [],
        outputs: [],
        forgetUsed: false,
        forgetAllRequested: false,
        forgetAllIncludeKept: false,
      };
    }


    const prevOuter = this.activeCodemodeCallId;
    const prevKeepMap = this.currentActiveKeepMap;
    this.activeCodemodeCallId = toolCallId;
    this.touchActivity();
    const sourceAncestors = this.getBranchAncestorIds();
    let result: RunCodemodeCellResult;
    let runnerStart: number | undefined;
    let barrierCrossedInCell = false;
    let activeKeepMap: Map<string, ActiveKeepHelper>;
    let preCellCheckpoint = this.lastCheckpoint;
    let preCellVarsInventoryLine = this.cachedVarsInventoryLine;
    let preCellBranchHelpersHash = this.activeContextHash.context?.branchHelpersHash;
    let vm: VmClient;
    try {
      vm = await this.ensureVmInitialized(ctx, {
        toolCallId,
        ...(assistantEntryId ? { inFlightCall: { assistantEntryId, toolCallId } } : {}),
      });
    this.barrierHasPostState = false;

    const keepEntries = this.extractKeepEntries(this.latestBranchEntries);
    activeKeepMap = projectActiveKeepHelpers(keepEntries);
    const maxKeepRevByName = new Map<string, number>();
    for (const ke of keepEntries) {
      maxKeepRevByName.set(ke.name, Math.max(maxKeepRevByName.get(ke.name) ?? 0, ke.revision));
    }

    let liveTools = ctx.tools;
    const findLiveTool = (name: string) =>
      liveTools.find((tool) => tool.name === name) ??
      this.lastLoadout?.callable.find((tool) => tool.name === name);
    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: (name) =>
        checkOwnFileOverrideActive(this.pi, name, this.extensionPathHint, this.ownToolMarker),
      getToolSchema: (name) => {
        const t = findLiveTool(name);
        // Pi's runtime wrapper (wrapToolDefinition) omits provenance AND annotations;
        // recover them (and fall back for outputSchema via Pi 1.9+'s pi.getAllTools()) from the registered tool inventory.
        const registered = this.pi.getAllTools?.().find((tool) => tool.name === name);
        const isBuiltin = Boolean(registered && registered.sourceInfo?.source === "builtin");
        const isBuiltinFind = Boolean(name === "find" && isBuiltin && (!t || registered?.parameters === t.parameters));
        type ToolAnn = { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
        const annotations =
          (t as { annotations?: ToolAnn } | undefined)?.annotations ??
          (registered as { annotations?: ToolAnn } | undefined)?.annotations;
        const outputSchema =
          (t as { outputSchema?: unknown } | undefined)?.outputSchema ??
          (registered as { outputSchema?: unknown } | undefined)?.outputSchema;
        return t
          ? {
              description: t.description ?? "",
              parameters: t.parameters,
              outputSchema,
              isBuiltinFind,
              isBuiltin,
              ...(annotations ? { annotations } : {}),
            }
          : undefined;
      },
      getValidationHooks: (name) => {
        const t = findLiveTool(name);
        if (!t) {
          return { exists: false, validateArguments: () => ({ valid: false, error: "Tool not found" }) };
        }
        return {
          exists: true,
          prepareArguments: (t as { prepareArguments?: (a: unknown) => unknown }).prepareArguments,
          validateArguments: (preparedArgs) => {
            try {
              validateToolArguments(t, { type: "toolCall", id: "validate", name, arguments: preparedArgs as Parameters<typeof validateToolArguments>[1]["arguments"] });
              return { valid: true };
            } catch (err) {
              return { valid: false, error: err instanceof Error ? err.message : String(err) };
            }
          },
        };
      },
      executeTool: async (name, args, callSignal): Promise<NestedToolOutcome> => {
        const outcome = await ctx.executeTool(name, args, { signal: callSignal });
        const resultObj = (outcome as { result?: { content?: unknown[]; structuredContent?: Record<string, unknown>; details?: Record<string, unknown> } }).result;
        const content = Array.isArray(resultObj?.content) ? resultObj.content : [];
        const textParts: string[] = [];
        const imgParts: Array<{ data: string; mimeType: string }> = [];
        for (const item of content) {
          if (item && typeof item === "object") {
            const rec = item as { type?: string; text?: string; data?: string; mimeType?: string };
            if (rec.type === "text" && typeof rec.text === "string") textParts.push(rec.text);
            else if (rec.type === "image" && typeof rec.data === "string" && typeof rec.mimeType === "string") {
              imgParts.push({ data: rec.data, mimeType: rec.mimeType });
            }
          }
        }
        const isError = Boolean((outcome as { isError?: boolean }).isError);
        const durationMs = (outcome as { durationMs?: number }).durationMs;
        const explicitImmediate = (outcome as { immediate?: boolean }).immediate;
        // In Pi 1.6.0 agent-loop.js:runToolCall(), `preparation.kind === "immediate"` (unknown tool,
        // schema error, or beforeToolCall policy block) ALWAYS omits `durationMs` (`undefined`),
        // whereas executePreparedToolCall ALWAYS populates a numeric `durationMs` (even 0).
        const immediate =
          isError && (explicitImmediate !== undefined ? explicitImmediate : durationMs === undefined);
        return {
          isError,
          text: textParts.join("\n"),
          structuredContent: resultObj?.structuredContent,
          details: resultObj?.details,
          immediate,
          images: imgParts.length > 0 ? imgParts : undefined,
        };
      },
    };

    const getCatalogSnapshot = (): CatalogSnapshot => {
      const registeredOutputSchemaByName = new Map<string, unknown>();
      for (const rt of this.pi.getAllTools?.() ?? []) {
        const os = (rt as { outputSchema?: unknown }).outputSchema;
        if (os !== undefined) registeredOutputSchemaByName.set(rt.name, os);
      }
      const withFallbackOutputSchema = <T extends { name: string; outputSchema?: unknown }>(tool: T): T => {
        if (tool.outputSchema !== undefined) return tool;
        const os = registeredOutputSchemaByName.get(tool.name);
        return os !== undefined ? { ...tool, outputSchema: os } : tool;
      };
      if (this.lastLoadout) {
        const merged = new Map<string, { name: string; description?: string; parameters?: unknown; outputSchema?: unknown }>();
        for (const t of this.lastLoadout.callable) merged.set(t.name, t);
        for (const t of liveTools) {
          const prev = merged.get(t.name);
          if (!prev) {
            merged.set(t.name, t);
          } else if (prev.outputSchema === undefined && (t as { outputSchema?: unknown }).outputSchema !== undefined) {
            merged.set(t.name, { ...prev, outputSchema: (t as { outputSchema?: unknown }).outputSchema });
          }
        }
        return {
          callable: [...merged.values()].map(withFallbackOutputSchema),
          getExposure: (n) => this.lastLoadout!.getExposure(n),
          getNamespace: (n) => this.lastLoadout!.getNamespace(n),
          getPromptGuidelines: (n) => this.lastLoadout!.getPromptGuidelines(n),
          toolAdapters: this.config.toolAdapters,
          helpers: this.getHelperAvailability((ctx as { modelRegistry?: ModelHelperRegistry }).modelRegistry),
        };
      }
      return {
        callable: liveTools.map(withFallbackOutputSchema),
        toolAdapters: this.config.toolAdapters,
        helpers: this.getHelperAvailability((ctx as { modelRegistry?: ModelHelperRegistry }).modelRegistry),
      };
    };

    const runner = new CellRunner({
      sessionId: this.sessionId,
      branchId: this.branchId,
      branchAncestorIds: sourceAncestors,
      undoBranchFilter: this.createUndoBranchFilter(toolCallId),
      isJobWakeupRegistered: (jobId) => this.registeredWakeupJobs.has(jobId) &&
        this.jobManager.isJobOwnedByBranch(jobId, this.branchId, sourceAncestors),
      onJobWatchForWakeup: (jobId, opts) => this.watchJobForWakeup(jobId, opts),
      onJobRegisteredColdWake: (jobId) => this.registerColdWakeJob(jobId),
      isT3ColdWakeEligible: () => this.isT3ColdWakeEligible(),
      onJobMarkQuiet: (jobId) => this.markJobQuiet(jobId),
      isJobQuiet: (jobId) => this.quietJobIds.has(jobId) || this.jobManager.isJobQuiet(jobId),
      onJobCancelWakeup: (jobId) => this.cancelJobWakeup(jobId),
      onJobAdopted: (jobId) => this.handleJobAdopted(jobId),
      snapshotBarrierHandoffJobs: () => this.collectBarrierHandoffJobIds(),
      registerActiveJobLaunchListener: (cb) => {
        this.activeJobLaunchListener = cb;
      },
      cwd: ctx.cwd,
      vm,
      measureVmRun: Boolean(timing),
      deferCellSummary,
      undoStore: this.undoStore,
      jobManager: this.jobManager,
      batchLatch: this.batchLatch,
      sessionKvStore: this.sessionKvStore,
      onBarrierCrossKv: (targetId) => {
        if (targetId === undefined) {
          this.sessionKvStore.beginPostBarrier(undefined);
        } else {
          const targetBranch = targetId === null ? [] : (this.sessionManagerRef?.getBranch?.(targetId) ?? []);
          this.sessionKvStore.beginPostBarrier(targetBranch);
        }
      },
      pageStore: this.pageStore,
      getVisiblePageContext: (barrierOverride) => {
        const all = this.sessionManagerRef?.getEntries?.();
        const live = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
        if (all && all.length > 0) {
          this.pageStore.backfillSourceEntriesFromEntries(all);
        } else if (live.length > 0) {
          this.pageStore.backfillSourceEntriesFromEntries(live);
        }
        if (barrierOverride && barrierOverride.targetId !== undefined) {
          const targetBranch =
            barrierOverride.targetId === null
              ? []
              : (this.sessionManagerRef?.getBranch?.(barrierOverride.targetId) ?? []);
          const hiddenIds = collectHiddenEntryIds(targetBranch);
          const visibleTarget = targetBranch.filter((e) => !hiddenIds.has(e.id));
          const handedOff = collectHandedOffPageIds(visibleTarget);
          for (const raw of barrierOverride.handedOffPageIds ?? []) {
            const m = /^@?(p\d+)$/i.exec(raw.trim());
            if (m) handedOff.add(m[1]!.toLowerCase());
          }
          for (const pid of barrierOverride.prePageIds ?? []) {
            handedOff.add(pid);
          }
          return {
            visibleEntryIds: new Set(targetBranch.map((e) => e.id)),
            hiddenIds,
            handedOffPageIds: handedOff,
          };
        }
        const hiddenIds = collectHiddenEntryIds(live);
        const visibleLive = live.filter((e) => !hiddenIds.has(e.id));
        return {
          visibleEntryIds: live.length > 0 ? new Set(live.map((e) => e.id)) : null,
          hiddenIds,
          handedOffPageIds: collectHandedOffPageIds(visibleLive),
        };
      },
      getCatalogSnapshot,
      getActiveKeepHelpers: () => activeKeepMap,
      acmGraftCallable: ctx.tools.some((tool) => tool.name === "acm_graft"),
      getPossibleAcmTargetKeptNames: () => {
        const entries = this.sessionManagerRef?.getEntries?.();
        if (!entries) return undefined;
        // A resolved targetId is only available after execution. Include even historical
        // keep_set entries on other branches, since a target can precede a deletion.
        return new Set(this.extractKeepEntries(entries).filter((e) => e.type === "keep_set").map((e) => e.name));
      },
      getTargetKeepEntries: (targetId) => {
        if (targetId === undefined) {
          return this.extractKeepEntries(this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries);
        }
        if (targetId === null) return [];
        const targetBranch = this.sessionManagerRef?.getBranch?.(targetId) ?? [];
        return this.extractKeepEntries(targetBranch);
      },
      getNextKeepRevision: (name) => (maxKeepRevByName.get(name) ?? 0) + 1,
      appendKeepEntry: (entry) => {
        this.pi.appendEntry(KEEP_BRANCH_ENTRY_TYPE, entry);
        maxKeepRevByName.set(entry.name, Math.max(maxKeepRevByName.get(entry.name) ?? 0, entry.revision));
        if (entry.type === "keep_set" && entry.source && entry.sha256) {
          activeKeepMap.set(entry.name, {
            name: entry.name,
            source: entry.source,
            sha256: entry.sha256,
            revision: entry.revision,
          });
        } else if (entry.type === "keep_delete") {
          activeKeepMap.delete(entry.name);
        }
        if (this.activeContextHash.context) {
          this.activeContextHash.context = {
            ...this.activeContextHash.context,
            branchHelpersHash: computeBranchHelpersHash(activeKeepMap),
          };
        }
      },
      toolAdapters: this.config.toolAdapters,
      argRepair: this.argRepair,
      onSyntaxRepaired: async (repairedJs, callSignal) => {
        const reach = extractReachesTools(repairedJs);
        if (reach === "all" || (Array.isArray(reach) && reach.length > 0)) {
          const probe: NonNullable<SessionController["pendingReadinessProbe"]> = {
            parentToolCallId: toolCallId,
            code: repairedJs,
          };
          this.pendingReadinessProbe = probe;
          try {
            await ctx.executeTool("codemode", { code: repairedJs }, { signal: callSignal });
          } catch (err) {
            if (callSignal?.aborted) throw err;
          } finally {
            if (this.pendingReadinessProbe === probe) {
              this.pendingReadinessProbe = undefined;
            }
          }
          if (probe.capturedTools) {
            liveTools = probe.capturedTools;
          }
        }
      },
      telemetry: this.telemetry,
      getTelemetryContext: () => this.buildTelemetryContext(ctx, toolCallId),
      nestedTools,
      onTerminalControl: (req, termSignal) =>
        this.handleTerminalControl(req, toolCallId, ctx, termSignal),
      staleTracker: this.staleTracker,
      fileQueue: this.fileQueue,
      trashedPaths: this.trashedPaths,
      modelRegistry: (ctx as { modelRegistry?: ModelHelperRegistry }).modelRegistry ?? this.modelRegistryRef ?? undefined,
      classifyConfig: this.config.classify,
      llmConfig: this.config.llm,
    });

    preCellCheckpoint = this.lastCheckpoint;
    preCellVarsInventoryLine = this.cachedVarsInventoryLine;
    preCellBranchHelpersHash = this.activeContextHash.context?.branchHelpersHash;
    this.currentActiveKeepMap = activeKeepMap;
    runnerStart = timing && performance.now();
    result = await runner.run({
      toolCallId,
      assistantEntryId,
      source: code,
      description,
      signal,
      defaultWaitForMs: this.config.defaultWaitForMs,
    });
    barrierCrossedInCell = Boolean(result.barrierCrossed);
    } finally {
      if (timing && runnerStart !== undefined) {
        const now = performance.now();
        timing.runnerWallMs = now - runnerStart;
        timing.runnerFinishedAt = now;
      }
      this.activeCodemodeCallId = prevOuter;
      this.touchActivity();
      this.currentActiveKeepMap = prevKeepMap;
      // Defer wakeup delivery across a barrier crossing until the graft commits (or rolls back).
      if (this.activeCodemodeCallId === null && !barrierCrossedInCell) {
        this.flushJobWakeups();
      }
    }

    if (timing && result.cellExec?.vmRunMs !== undefined) timing.vmRunMs = result.cellExec.vmRunMs;
    this.latestCellCallId = toolCallId;

    // Stage Track B Phase-1 checkpoint BEFORE returning (commits on turn_end boundary, SPEC §3.3.3)
    const liveAfterCell = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
    if (
      liveAfterCell.length > 0 &&
      (!this.vmBranchLeafId || this.isSameBranchUninterrupted(liveAfterCell, this.vmBranchLeafId))
    ) {
      this.vmBranchLeafId = liveAfterCell.at(-1)!.id;
    }
    const postBarrierKeepEntries =
      result.postBarrierKeepEntries && result.postBarrierKeepEntries.length > 0
        ? result.postBarrierKeepEntries
        : undefined;
    const postBarrierKvEntries =
      result.postBarrierKvEntries && result.postBarrierKvEntries.length > 0
        ? result.postBarrierKvEntries
        : undefined;
    const postBarrierJobIds =
      result.postBarrierJobIds && result.postBarrierJobIds.length > 0
        ? result.postBarrierJobIds
        : undefined;
    const postJobSet = new Set(postBarrierJobIds ?? []);
    const mergedHandoffJobIds = result.barrierCrossed
      ? Array.from(
          new Set([
            ...(result.handoffJobIds ?? []),
            ...this.collectBarrierHandoffJobIds(postJobSet),
          ]),
        ).filter((id) => !postJobSet.has(id))
      : [];
    const handoffJobIds = mergedHandoffJobIds.length > 0 ? mergedHandoffJobIds : undefined;
    if (result.barrierCrossed || postBarrierKeepEntries || postBarrierKvEntries || postBarrierJobIds || handoffJobIds) {
      this.pendingStagedByCallId.set(toolCallId, {
        vmGeneration: this.vmGeneration,
        isBarrierCrossed: true,
        ...(postBarrierKeepEntries ? { keepEntries: postBarrierKeepEntries } : {}),
        ...(postBarrierKvEntries ? { kvEntries: postBarrierKvEntries } : {}),
        ...(postBarrierJobIds ? { postBarrierJobIds } : {}),
        ...(handoffJobIds ? { handoffJobIds, handoffSource: sourceAncestors } : {}),
      });
    }

    let postVm: VmClient | null = vm;
    if (result.barrierBackupPending) {
      this.sessionKvStore.resetOverlay();
      if (postVm && postVm.isRunning) {
        const rolled = await postVm.rollbackBarrierBackup().catch(() => ({ restored: false, vars: [] as VarSummary[] }));
        if (rolled.restored) {
          this.lastCheckpoint =
            this.activeContextHash.context?.branchHelpersHash === preCellBranchHelpersHash
              ? preCellCheckpoint
              : undefined;
          this.cachedVarsInventoryLine = formatVarsInventoryLine(rolled.vars) ?? preCellVarsInventoryLine;
          if (result.cellExec) {
            result.cellExec.vars = rolled.vars;
          }
        } else {
          this.vmGeneration++;
          this.latestCellCallId = null;
          await postVm.dispose().catch(() => {});
          this.vm = null;
          this.lastCheckpoint = undefined;
          this.cachedVarsInventoryLine = null;
        }
      }
      postVm = null;
    } else if (result.forgetAllRequested) {
      const barrierTargetKeepBase =
        result.barrierCrossed && result.barrierCrossed.targetId !== undefined
          ? result.barrierCrossed.targetId === null
            ? []
            : this.extractKeepEntries(this.sessionManagerRef?.getBranch?.(result.barrierCrossed.targetId) ?? [])
          : undefined;
      const cleanStats = await this.recycleVm(ctx, toolCallId, result.postBarrierKeepEntries, barrierTargetKeepBase);
      this.latestCellCallId = toolCallId;
      postVm = this.vm;
      if (result.cellExec) {
        if (cleanStats) result.cellExec.memoryStats = cleanStats;
        result.cellExec.vars = undefined;
      }
    }

    if (result.cellExec && this.activeContextHash.context && postVm && postVm.isRunning) {
      let vars: VarSummary[] | null = result.cellExec.vars ?? null;
      if (vars === null) {
        try {
          vars = await postVm.getVars();
        } catch {
          vars = null;
        }
      }

      // Post-cell safe in-worker compaction (never mid-cell, mid-barrier, or after forget.all rebuild).
      if (
        !result.forgetAllRequested &&
        !result.barrierCrossed &&
        vars !== null &&
        postVm.isRunning &&
        result.cellExec.ok &&
        !result.jobPending &&
        !result.terminalControl
      ) {
        const preStats = result.cellExec.memoryStats;
        // Portable checkpoint export can regrow the same scratch space after every rebuild.
        const last = this.lastCompaction;
        const prevFailure = this.lastCompactionFailure;
        const blockersChanged = prevFailure?.reason === "unportable" &&
          (computeBlockerSignature(prevFailure.blockers, vars) !== prevFailure.blockerSignature ||
            sourceMentionsAnyBlocker(code, prevFailure.blockers));
        const retryAuto = !last || last.generation !== this.vmGeneration ||
          preStats.linearMemoryBytes - last.exportGrowthBytes >= last.linearBytes + COMPACT_RETRY_GROWTH_BYTES ||
          preStats.exceedsHardCap || preStats.bloatDetected || blockersChanged;
        const shouldCompact =
          preStats.postGcAllocatedBytes <= COMPACT_MAX_LIVE_BYTES &&
          ((result.forgetUsed && preStats.linearMemoryBytes > COMPACT_AFTER_FORGET_LINEAR_BYTES) ||
            (retryAuto && preStats.linearMemoryBytes > COMPACT_AUTO_LINEAR_BYTES &&
              preStats.postGcAllocatedBytes < preStats.linearMemoryBytes / 2));
        const currentVars = vars;
        let compactionInCooldown = false;
        if (shouldCompact && !result.forgetUsed && prevFailure) {
          prevFailure.cellsSinceFailure += 1;
          const grewSignificantly = preStats.linearMemoryBytes >= prevFailure.linearMemoryBytes + COMPACT_RETRY_GROWTH_BYTES;
          const isOnlyLastResult =
            prevFailure.reason === "unportable" &&
            prevFailure.blockers?.length === 1 &&
            prevFailure.blockers[0] === "_";
          const retryUnderscoreOnce = isOnlyLastResult && !prevFailure.retriedOnlyLastResult;
          if (!grewSignificantly && !blockersChanged && !retryUnderscoreOnce && prevFailure.cellsSinceFailure < COMPACT_FAILURE_COOLDOWN_CELLS) {
            compactionInCooldown = true;
          } else if (retryUnderscoreOnce) {
            prevFailure.retriedOnlyLastResult = true;
          }
        }
        if (shouldCompact && !compactionInCooldown) {
          const recordFailure = (reason: string, blockers?: string[]) => {
            const sameOnlyLastResult =
              reason === "unportable" &&
              blockers?.length === 1 &&
              blockers[0] === "_" &&
              Boolean(prevFailure?.retriedOnlyLastResult);
            this.lastCompactionFailure = {
              linearMemoryBytes: preStats.linearMemoryBytes,
              reason,
              blockers,
              blockerSignature: computeBlockerSignature(blockers, currentVars),
              cellsSinceFailure: 0,
              ...(sameOnlyLastResult ? { retriedOnlyLastResult: true } : {}),
            };
          };
          const compactT0 = performance.now();
          try {
            const personal = await this.personalLibrary.loadForVm();
            const liveKeepEntries = this.extractKeepEntries(this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries);
            const liveKeepMap = projectActiveKeepHelpers(liveKeepEntries);
            if (
              personal.quarantined.length === 0 &&
              personal.hash !== undefined &&
              personal.hash === this.activeContextHash.context.personalLibHash
            ) {
              const builtTrackA = buildTrackAInstallScripts(liveKeepMap, personal.helpers);
              if (builtTrackA.quarantined.length === 0) {
                const compactRes = await postVm.compactVm({
                  maxBytes: COMPACT_EXPORT_MAX_BYTES,
                  trackAScripts: builtTrackA.scripts.map((s) => s.script),
                });
                if (compactRes.compacted) {
                  result.cellExec.memoryStats = compactRes.memoryStats;
                  result.cellExec.vars = compactRes.vars;
                  vars = compactRes.vars;
                  this.lastCompaction = { generation: this.vmGeneration, linearBytes: compactRes.afterLinearBytes, exportGrowthBytes: 0 };
                  this.lastCompactionFailure = null;
                  const beforeMb = +(compactRes.beforeLinearBytes / (1024 * 1024)).toFixed(1);
                  const afterMb = +(compactRes.afterLinearBytes / (1024 * 1024)).toFixed(1);
                  this.telemetry.record(
                    {
                      event: "runtime_lifecycle",
                      kind: "vm_compact",
                      elapsedMs: Math.max(0, Math.round(performance.now() - compactT0)),
                      detail: `${beforeMb}MiB->${afterMb}MiB`,
                    },
                    this.buildTelemetryContext(ctx, toolCallId),
                  );
                } else {
                  recordFailure(compactRes.reason ?? "unknown", compactRes.blockers);
                  const mb = +(preStats.linearMemoryBytes / (1024 * 1024)).toFixed(1);
                  const blockerText = compactRes.blockers?.length ? ` blockers=${compactRes.blockers.slice(0, 6).join(",")}` : "";
                  this.telemetry.record(
                    {
                      event: "runtime_lifecycle",
                      kind: "vm_compact_failed",
                      elapsedMs: Math.max(0, Math.round(performance.now() - compactT0)),
                      reason: compactRes.reason ?? "unknown",
                      detail: `${mb}MiB${blockerText}`,
                    },
                    this.buildTelemetryContext(ctx, toolCallId),
                  );
                }
              } else {
                recordFailure("track_a_quarantined");
                this.telemetry.record(
                  {
                    event: "runtime_lifecycle",
                    kind: "vm_compact_failed",
                    elapsedMs: Math.max(0, Math.round(performance.now() - compactT0)),
                    reason: "track_a_quarantined",
                    detail: `quarantined=${builtTrackA.quarantined.length}`,
                  },
                  this.buildTelemetryContext(ctx, toolCallId),
                );
              }
            } else {
              const pReason = personal.quarantined.length > 0 ? "personal_lib_quarantined" : "personal_lib_hash_mismatch";
              recordFailure(pReason);
              this.telemetry.record(
                {
                  event: "runtime_lifecycle",
                  kind: "vm_compact_failed",
                  elapsedMs: Math.max(0, Math.round(performance.now() - compactT0)),
                  reason: pReason,
                },
                this.buildTelemetryContext(ctx, toolCallId),
              );
            }
          } catch (err) {
            // Best-effort compaction must never break a completed cell.
            recordFailure("exception");
            const msg = err instanceof Error ? err.message : String(err);
            this.telemetry.record(
              {
                event: "runtime_lifecycle",
                kind: "vm_compact_failed",
                elapsedMs: Math.max(0, Math.round(performance.now() - compactT0)),
                reason: "exception",
                detail: msg.split(/\r?\n/, 1)[0] ?? "",
              },
              this.buildTelemetryContext(ctx, toolCallId),
            );
          } finally {
            if (timing) timing.compactionMs = performance.now() - compactT0;
          }
        }
      }

      if (vars !== null && postVm.isRunning) {
        this.cachedVarsInventoryLine = formatVarsInventoryLine(vars);
        let checkpointContext = this.activeContextHash.context;
        if (result.barrierCrossed && !result.forgetAllRequested) {
          const targetBaseKeep =
            result.barrierCrossed.targetId !== undefined
              ? result.barrierCrossed.targetId === null
                ? []
                : this.extractKeepEntries(this.sessionManagerRef?.getBranch?.(result.barrierCrossed.targetId) ?? [])
              : this.extractKeepEntries(this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries);
          const postKeepMap = projectActiveKeepHelpers([...targetBaseKeep, ...(postBarrierKeepEntries ?? [])]);
          checkpointContext = {
            ...checkpointContext,
            branchHelpersHash: computeBranchHelpersHash(postKeepMap),
          };
        }
        const prepareStart = timing && this.coordinator.snapshotMode !== "off" ? performance.now() : undefined;
        const prep = await this.coordinator.prepareCheckpoint({
          vm: postVm,
          sessionId: this.sessionId,
          cellCallId: toolCallId,
          invocationNonce: randomUUID(),
          context: checkpointContext,
          memoryStats: result.cellExec.memoryStats,
          vars,
          bridgeSealed: !result.cellExec.hasUnsettledHostCalls,
          guestQuiescent: !result.jobPending && result.cellExec.ok && !result.cellExec.hasUnsettledHostCalls,
          nonQuiescentReason: result.cellExec.hasUnsettledHostCalls
            ? "unsettled_host_calls"
            : result.jobPending
              ? "job_pending"
              : !result.cellExec.ok
                ? "cell_error"
                : undefined,
          heapUnchanged: false,
          previousCheckpoint: result.forgetAllRequested ? undefined : this.lastCheckpoint,
        }, timing);
        if (timing) {
          timing.checkpointPrepareOutcome = prep.kind === "gap" && prep.fallbackPrepared?.dataOnly ? "data_only" : prep.kind;
          if (prepareStart !== undefined && (timing.snapshotRpcMs !== undefined || timing.fallbackPortableRpcMs !== undefined)) {
            timing.checkpointPrepareMs = performance.now() - prepareStart;
          }
        }
        const isBarrierCrossed = Boolean(result.barrierCrossed);
        const mergeStagedBarrier = (prepared: PreparedCheckpoint) => {
          const existing = isBarrierCrossed ? this.pendingStagedByCallId.get(toolCallId) : undefined;
          this.pendingStagedByCallId.set(toolCallId, {
            ...existing,
            prepared,
            vmGeneration: this.vmGeneration,
            ...(isBarrierCrossed ? { isBarrierCrossed: true } : {}),
          });
        };
        if (prep.kind === "staged" || prep.kind === "reuse") {
          if (this.lastCompaction?.generation === this.vmGeneration) {
            this.lastCompaction.exportGrowthBytes += prep.exportLinearGrowthBytes ?? 0;
          }
          mergeStagedBarrier(prep);
        } else if (prep.kind === "gap") {
          this.lastCheckpoint = undefined;
          const safeErr = prep.errorDetail ? redactLedgerDetail(prep.errorDetail, 160) : undefined;
          this.telemetry.record(
            {
              event: "runtime_lifecycle",
              kind: "checkpoint_gap",
              reason: prep.reason,
              detail: `stage=prepare fallback=${prep.fallbackPrepared ? (prep.fallbackPrepared.dataOnly ? "data_only" : "staged") : "none"}`,
              ...(safeErr ? { errorHead: safeErr } : {}),
            },
            this.buildTelemetryContext(ctx, toolCallId),
          );
          if (prep.fallbackPrepared) {
            mergeStagedBarrier(prep.fallbackPrepared);
          }
        }

        const memStats = result.cellExec.memoryStats;
        const memLevel: "none" | "bloat" | "hard_cap" = memStats.exceedsHardCap
          ? "hard_cap"
          : memStats.bloatDetected
            ? "bloat"
            : "none";
        const activeFailure =
          this.lastCompactionFailure &&
          memStats.linearMemoryBytes >= this.lastCompactionFailure.linearMemoryBytes &&
          (this.lastCompactionFailure.reason !== "unportable" ||
            computeBlockerSignature(this.lastCompactionFailure.blockers, vars) ===
              this.lastCompactionFailure.blockerSignature)
            ? this.lastCompactionFailure
            : null;
        const earlyUnportableWarn =
          memLevel === "none" &&
          memStats.linearMemoryBytes >= COMPACT_EARLY_WARN_LINEAR_BYTES &&
          activeFailure?.reason === "unportable" &&
          Boolean(activeFailure.blockers && activeFailure.blockers.length > 0);
        if (memLevel !== "none" || earlyUnportableWarn) {
          if (memLevel !== "none") {
            if (
              memLevel !== this.lastMemoryNoticeLevel &&
              !(memLevel === "bloat" && this.lastMemoryNoticeLevel === "hard_cap")
            ) {
              this.lastMemoryNoticeLevel = memLevel;
              const mb = Math.round(memStats.linearMemoryBytes / (1024 * 1024));
              this.telemetry.record(
                {
                  event: "runtime_lifecycle",
                  kind: memLevel === "hard_cap" ? "vm_hard_cap" : "vm_memory_bloat",
                  detail: `${mb}MiB`,
                },
                this.buildTelemetryContext(ctx, toolCallId),
              );
            }
          } else {
            this.lastMemoryNoticeLevel = "none";
          }
          this.persistentVmDegradation = {
            kind: "memory",
            text: buildMemoryDegradationLine(
              memStats,
              vars,
              activeFailure,
              this.coordinator.snapshotMode === "on",
            ),
          };
        } else {
          this.lastMemoryNoticeLevel = "none";
          if (prep.kind === "gap" && PERSISTENT_CHECKPOINT_GAP_REASONS.has(prep.reason)) {
            this.persistentVmDegradation = {
              kind: "checkpoint",
              text: formatCheckpointUnavailableNotice(prep.reason),
            };
          } else if (prep.kind === "off" && this.coordinator.degradedReason) {
            this.persistentVmDegradation = {
              kind: "checkpoint",
              text: formatCheckpointUnavailableNotice(this.coordinator.degradedReason),
            };
          } else if (
            prep.kind === "staged" ||
            prep.kind === "reuse" ||
            prep.kind === "off" ||
            this.persistentVmDegradation?.kind === "memory"
          ) {
            this.persistentVmDegradation = null;
          }
        }
      }
    }

    if (result.barrierCrossed) {
      this.pendingBarrierVmState = {
        callId: toolCallId,
        entryId: null,
        vmGeneration: this.vmGeneration,
        recycledAfterBarrier: Boolean(result.forgetAllRequested),
        previousCheckpoint: preCellCheckpoint,
        previousVarsInventoryLine: preCellVarsInventoryLine,
        previousBranchHelpersHash: preCellBranchHelpersHash,
        previousOneShotVmNotice: result.barrierCrossed.preserveVm ? null : this.oneShotVmNotice,
      };
    }

    const hasPostBarrierNonKeptVar = result.cellExec?.vars?.some((v) => !v.kept) === true;
    const hasPostBarrierKeepSet = postBarrierKeepEntries?.some((e) => e.type === "keep_set") === true;
    if (
      result.barrierCrossed &&
      !result.barrierCrossed.preserveVm &&
      !result.forgetAllRequested &&
      result.cellExec?.ok &&
      (result.cellExec.publishedBindings.length > 0 ||
        hasPostBarrierNonKeptVar ||
        hasPostBarrierKeepSet ||
        result.cellExec.hasPostBarrierState === true)
    ) {
      this.barrierHasPostState = true;
    }

    if (result.barrierCrossed && !result.barrierCrossed.preserveVm) {
      this.oneShotVmNotice = null;
    }

    const extraNotices: string[] = [];
    if (!result.terminalControl && !result.skippedByLatch && this.staleTracker.size > 0) {
      const staleStart = timing && performance.now();
      const stale = await this.staleTracker.checkStale(result.touchedPaths);
      if (timing) timing.staleCheckMs = performance.now() - staleStart!;
      if (stale.length > 0) {
        extraNotices.push(formatStaleFilesNotice(stale));
      }
    }
    const canAttachVmNotice =
      !result.terminalControl &&
      !result.skippedByLatch &&
      (!result.barrierCrossed || Boolean(result.postBarrier?.hasContent));
    const pendingVmNotice = canAttachVmNotice
      ? this.peekVmNoticeForCell({
          excludeMemoryDegradation: Boolean(
            result.barrierCrossed && !result.barrierCrossed.preserveVm && !this.barrierHasPostState,
          ),
        })
      : null;
    if (pendingVmNotice) extraNotices.push(pendingVmNotice.viewText);
    const postRebound = result.postBarrier?.reboundWithNotice;
    const plainRebound = result.reboundWithNotice;
    delete result.reboundWithNotice;
    if (result.postBarrier) delete result.postBarrier.reboundWithNotice;
    let finalDeliveredNoticeTarget = result.postBarrier?.hasContent ? result.postBarrier.text : result.text;
    if (extraNotices.length > 0) {
      const combined = extraNotices.join("\n\n");
      if (result.postBarrier?.hasContent) {
        if (postRebound) {
          const rebound = postRebound(extraNotices);
          result.postBarrier.text = rebound.text;
          result.postBarrier.slowCallsOffset = rebound.slowCallsOffset;
          if (rebound.pageId) {
            const existing = result.postBarrier.pageIds ?? [];
            if (!existing.includes(rebound.pageId)) {
              result.postBarrier.pageIds = [...existing, rebound.pageId];
            }
          }
          onReboundSummary?.({
            rebound: {
              segment: "post",
              truncated: rebound.truncated,
              boundMeta: rebound.boundMeta,
            },
          });
        } else {
          result.postBarrier.text = appendStaleNotice(
            result.postBarrier.text,
            combined,
            result.postBarrier.slowCallsOffset,
          );
        }
        finalDeliveredNoticeTarget = result.postBarrier.text;
      } else if (plainRebound) {
        const rebound = plainRebound(extraNotices);
        result.text = rebound.text;
        result.slowCallsOffset = rebound.slowCallsOffset;
        if (rebound.pageId) {
          result.pageId = rebound.pageId;
          const existing = result.pageIds ?? [];
          if (!existing.includes(rebound.pageId)) {
            result.pageIds = [...existing, rebound.pageId];
          }
        }
        onReboundSummary?.({
          rebound: {
            segment: "plain",
            truncated: rebound.truncated,
            boundMeta: rebound.boundMeta,
          },
        });
        finalDeliveredNoticeTarget = result.text;
      } else {
        result.text = appendStaleNotice(result.text, combined, result.slowCallsOffset);
        finalDeliveredNoticeTarget = result.text;
      }
    }
    if (pendingVmNotice && finalDeliveredNoticeTarget.includes(pendingVmNotice.viewText)) {
      this.commitVmNoticeForCell(ctx, toolCallId, pendingVmNotice);
    }

    return result;
  }

  private async handleTerminalControl(
    req: TerminalControlRequest,
    outerToolCallId: string,
    ctx: ExtensionToolContext,
    signal?: AbortSignal,
  ): Promise<TerminalControlOutcome> {
    if (req.kind === "keep_save" && !req.adapter) {
      const helperName = String(req.args[0] ?? "");
      const liveEntries = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
      const helper =
        this.currentActiveKeepMap?.get(helperName) ??
        projectActiveKeepHelpers(this.extractKeepEntries(liveEntries)).get(helperName);
      if (!helper) {
        return { text: `keep.save failed: helper "${helperName}" is not kept on this branch.`, isError: true };
      }
      if (signal?.aborted) {
        return { text: `keep.save("${helperName}") interrupted.`, isError: false };
      }
      if (ctx.hasUI === false || typeof ctx.ui?.confirm !== "function") {
        return {
          text: `keep.save("${helperName}") is unavailable in non-interactive mode (no confirmation UI).`,
          isError: true,
        };
      }
      const home = homedir();
      const libDir = this.personalLibrary.baseDir;
      const displayLibDir =
        libDir === home
          ? "~"
          : libDir.startsWith(`${home}/`)
            ? `~/${libDir.slice(home.length + 1)}`
            : libDir;
      const approved = await ctx.ui.confirm(
        `Save helper "${helperName}" to personal library (${displayLibDir})?`,
        helper.source,
        signal ? { signal } : undefined,
      );
      if (signal?.aborted) {
        return { text: `keep.save("${helperName}") interrupted.`, isError: false };
      }
      if (!approved) {
        return { text: `keep.save("${helperName}") cancelled by user.`, isError: false };
      }
      const saved = await this.personalLibrary.save(helperName, helper.source);
      const refreshed = await this.personalLibrary.loadForVm();
      const diskIntegrityOk = refreshed.quarantined.length === 0 && refreshed.hash !== undefined;
      let liveSynced = false;
      let attemptedLiveMutation = false;
      if (this.vm && this.vm.isRunning) {
        attemptedLiveMutation = true;
        const helpersToInstall = diskIntegrityOk
          ? refreshed.helpers
          : [{ name: helperName, source: helper.source, sha256: saved.sha256 }];
        try {
          const installed = await installTrackAIntoVm(this.vm, new Map(), helpersToInstall);
          if (diskIntegrityOk) {
            const expectedNames = helpersToInstall.map((h) => h.name);
            const verified = await this.vm.evalInternal<boolean>(
              `(() => {
                const expected = new Set(${JSON.stringify(expectedNames)});
                const keys = typeof globalThis.__cm_personal_keys === "function"
                  ? globalThis.__cm_personal_keys()
                  : Object.getOwnPropertyNames(globalThis.personal);
                for (const key of keys) {
                  if (typeof key !== "string" || !expected.has(key)) {
                    if (typeof globalThis.__cm_delete_personal === "function") {
                      globalThis.__cm_delete_personal(key);
                    } else {
                      return false;
                    }
                  }
                }
                const remaining = typeof globalThis.__cm_personal_keys === "function"
                  ? globalThis.__cm_personal_keys()
                  : Object.getOwnPropertyNames(globalThis.personal);
                if (remaining.length !== expected.size) return false;
                for (const name of expected) {
                  if (typeof globalThis.personal[name] !== "function") return false;
                }
                return true;
              })()`,
            );
            liveSynced = installed.quarantined.length === 0 && verified === true;
          } else {
            // Disk integrity failed: only install the newly saved helper without pruning already-loaded live helpers.
            liveSynced = installed.quarantined.length === 0;
          }
        } catch {
          liveSynced = false;
        }
      }
      if (this.activeContextHash.context) {
        if (!diskIntegrityOk || (attemptedLiveMutation && !liveSynced)) {
          // Partial or failed live sync invalidates the heap against both old and new disk hashes.
          this.activeContextHash.context = {
            ...this.activeContextHash.context,
            personalLibHash: "personal_library_integrity_failed",
          };
        } else if (liveSynced) {
          this.activeContextHash.context = {
            ...this.activeContextHash.context,
            personalLibHash: refreshed.hash!,
          };
        }
        // When the VM was not running (no live mutation attempted), keep the prior personalLibHash so restore fails closed.
      }
      const liveNote = liveSynced
        ? `Available as personal.${helperName}.`
        : "Saved on disk, but live VM personal namespace could not be synchronized; call forget.all() to reload.";
      return {
        text: `Saved helper "${helperName}" to personal library (sha256=${saved.sha256.slice(0, 12)}). ${liveNote}`,
        isError: false,
      };
    }

    const adapter: ToolAdapterSpec | undefined =
      req.adapter ??
      findAdapterByCallKey(req.kind, this.config.toolAdapters) ??
      findAdapterByTool(req.kind, this.config.toolAdapters);
    if (!adapter || adapter.kind !== "terminal") {
      return { text: `Unsupported terminal control: ${req.kind}`, isError: true };
    }

    const dialogId = adapter.inject === "callMeta" || adapter.responseFormat === "dialogEnvelope" ? randomUUID() : undefined;
    const toolDef =
      ctx.tools.find((t) => t.name === adapter.tool) ??
      this.lastLoadout?.callable.find((t) => t.name === adapter.tool);
    const termParams =
      toolDef?.parameters && typeof toolDef.parameters === "object"
        ? (toolDef.parameters as { properties?: Record<string, unknown>; required?: unknown })
        : undefined;
    const termSchemaProps =
      termParams?.properties && typeof termParams.properties === "object"
        ? new Set(Object.keys(termParams.properties))
        : undefined;
    const termRequiredKeys = Array.isArray(termParams?.required)
      ? new Set(termParams.required.filter((k): k is string => typeof k === "string"))
      : undefined;
    const payload = mapAdapterArgs(adapter, req.args, termSchemaProps, termRequiredKeys, termParams);

    if (adapter.inject === "callMeta") {
      payload.__cmMeta = { processEpoch: this.processEpoch, outerToolCallId, dialogId };
    } else if (adapter.inject === "cellEvidence") {
      // Forward only bounded published cell evidence + effect ledger (SPEC §1.2)
      const evidenceLines = req.publishedOutputs.map((o) => o.text).join("\n").slice(0, 4000);
      payload.__cmCellEvidence = {
        outputs: evidenceLines,
        ledger: req.ledgerEntries,
      };
    }


    if (adapter.responseFormat === "dialogEnvelope") {
      try {
        const outcome = await ctx.executeTool(adapter.tool, payload, { signal });
        const resultObj = (outcome as { result?: { content?: Array<{ type: string; text?: string }>; details?: Record<string, unknown> } }).result;
        const text = (resultObj?.content ?? [])
          .filter((c) => c.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n");
        const isErr = Boolean((outcome as { isError?: boolean }).isError);
        const rawStatus = resultObj?.details?.status as string | undefined;
        const status = signal?.aborted
          ? "interrupted"
          : rawStatus === "cancelled" ||
              rawStatus === "canceled" ||
              (rawStatus === undefined && !isErr && resultObj?.details?.cancelled === true)
            ? "dismissed"
            : rawStatus ?? (isErr ? "not_displayed" : "answered");
        const answers =
          !isErr &&
          status === "answered" &&
          resultObj?.details?.cancelled !== true &&
          Array.isArray(resultObj?.details?.answers)
            ? (
                resultObj.details.answers as Array<{
                  question?: unknown;
                  answer?: unknown;
                  selected?: unknown;
                }>
              )
                .map((a) => {
                  if (typeof a?.question !== "string") return null;
                  const parts: string[] = [];
                  if (Array.isArray(a.selected)) {
                    for (const s of a.selected) {
                      if (typeof s === "string" && s.trim()) parts.push(s.trim());
                    }
                  }
                  if (typeof a.answer === "string" && a.answer.trim()) {
                    parts.push(a.answer.trim());
                  }
                  const formatted = parts.join(", ");
                  return formatted ? { question: a.question, answer: formatted } : null;
                })
                .filter((a): a is { question: string; answer: string } => a !== null)
            : [];
        return {
          text: JSON.stringify({ status, dialogId, processEpoch: this.processEpoch, response: text }, null, 2),
          details: {
            status,
            dialogId,
            processEpoch: this.processEpoch,
            ...(answers.length > 0 ? { answers } : {}),
          },
          isError: false,
        };
      } catch (err) {
        const status = signal?.aborted ? "interrupted" : "not_displayed";
        const msg = err instanceof Error ? err.message : String(err);
        return {
          text: JSON.stringify({ status, dialogId, processEpoch: this.processEpoch, response: msg }, null, 2),
          details: { status, dialogId, processEpoch: this.processEpoch },
          isError: false,
        };
      }
    }

    const outcome = await ctx.executeTool(adapter.tool, payload, { signal });
    const resultObj = (outcome as { result?: { content?: Array<{ type: string; text?: string }>; details?: Record<string, unknown> } }).result;
    const text = (resultObj?.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    const isErr = Boolean((outcome as { isError?: boolean }).isError);


    return {
      text: text || `(${adapterCallKey(adapter)} returned no text)`,
      isError: isErr,
    };
  }

  private async commitCheckpointAtBoundary(
    prepared: PreparedCheckpoint,
    entryId: string,
    callId: string,
    boundary: "turn_end" | "barrier_flush",
    ctx?: ExtensionContext,
  ): ReturnType<ContinuityCoordinator["commitCheckpoint"]> {
    const entries = this.sessionManagerRef?.getEntries?.();
    const timingCtx = this.timingContext(callId, ctx);
    if (!timingCtx) return this.coordinator.commitCheckpoint(prepared, entryId, entries);
    const startedAt = performance.now();
    const timings: SnapshotStoreTimings = {};
    const committed = await this.coordinator.commitCheckpoint(prepared, entryId, entries, timings);
    this.telemetry.record({
      event: "tool_timing", boundary, outcome: committed.kind,
      checkpointCommitMs: performance.now() - startedAt, ...timings,
    }, timingCtx);
    return committed;
  }
  /**
   * Commits Phase-2 Track B checkpoint mappings at Pi's `turn_end` boundary by
   * reading back each `entryId` in `toolResultEntryIds` and pairing on exact
   * `role === "toolResult"` + `toolCallId` (NEVER zipping by index, SPEC §3.3.3).
   */
  async handleTurnEnd(
    toolResultEntryIds: readonly string[],
    ctx: ExtensionContext,
    messageEntryId?: string,
    turnInfo?: { outcome?: string; stopReason?: string; anyToolError?: boolean },
  ): Promise<void> {
    this.touchActivity();
    this.syncSessionMeta(ctx);
    if (messageEntryId) this.batchLatch.complete(messageEntryId);
    this.sessionKvStore.resetOverlay();
    if (this.vm && this.vm.isRunning && this.latestBranchEntries.length > 0) {
      const stillOnBranch =
        !this.vmBranchLeafId || this.isSameBranchUninterrupted(this.latestBranchEntries, this.vmBranchLeafId);
      if (stillOnBranch) {
        this.vmBranchLeafId = this.latestBranchEntries.at(-1)!.id;
      }
    }

    const liveIds = new Set(this.latestBranchEntries.map((e) => e.id));
    const byId = new Map<string, RawBranchEntry>();
    const allEntries = this.sessionManagerRef?.getEntries?.();
    for (const entry of allEntries && allEntries.length > 0 ? allEntries : this.latestBranchEntries) {
      byId.set(entry.id, entry);
    }

    for (const entryId of toolResultEntryIds) {
      const entry = byId.get(entryId);
      if (!entry?.message || entry.message.role !== "toolResult") continue;
      const callId = entry.message.toolCallId;
      if (!callId) continue;
      this.pageStore.bindSourceEntry(callId, entryId);
      if (this.pendingBarrierVmState && this.pendingBarrierVmState.callId === callId) {
        this.pendingBarrierVmState.entryId = entryId;
      }
      if (this.pendingStagedByCallId.size === 0) continue;
      const stagedEntry = this.pendingStagedByCallId.get(callId);
      if (!stagedEntry) continue;
      this.pendingStagedByCallId.delete(callId);

      if (stagedEntry.isBarrierCrossed) {
        this.pendingBarrierCheckpoints.set(entryId, {
          callId,
          ...(stagedEntry.prepared ? { prepared: stagedEntry.prepared } : {}),
          vmGeneration: stagedEntry.vmGeneration,
          ...(stagedEntry.keepEntries ? { keepEntries: stagedEntry.keepEntries } : {}),
          ...(stagedEntry.kvEntries ? { kvEntries: stagedEntry.kvEntries } : {}),
          ...(stagedEntry.postBarrierJobIds ? { postBarrierJobIds: stagedEntry.postBarrierJobIds } : {}),
          ...(stagedEntry.handoffJobIds ? { handoffJobIds: stagedEntry.handoffJobIds, handoffSource: stagedEntry.handoffSource } : {}),
        });
        continue;
      }

      const committed = await this.commitCheckpointAtBoundary(stagedEntry.prepared!, entryId, callId, "turn_end", ctx);
      if (committed.kind === "committed") {
        if (
          liveIds.has(entryId) &&
          stagedEntry.vmGeneration === this.vmGeneration &&
          callId === this.latestCellCallId &&
          !stagedEntry.prepared?.dataOnly
        ) {
          this.lastCheckpoint = committed.checkpoint;
        }
      } else if (committed.kind === "gap") {
        const safeErr = committed.errorDetail ? redactLedgerDetail(committed.errorDetail, 160) : undefined;
        this.telemetry.record(
          {
            event: "runtime_lifecycle",
            kind: "checkpoint_gap",
            reason: committed.reason,
            detail: "stage=commit",
            ...(safeErr ? { errorHead: safeErr } : {}),
          },
          this.buildTelemetryContext(ctx, callId),
        );
        if (PERSISTENT_CHECKPOINT_GAP_REASONS.has(committed.reason)) {
          this.persistentVmDegradation = {
            kind: "checkpoint",
            text: formatCheckpointUnavailableNotice(committed.reason),
          };
        }
        ctx.ui?.notify?.(
          `pi-codemode checkpoint commit skipped (${committed.reason}${safeErr ? `: ${safeErr}` : ""}): ${committed.banner}`,
          "warning",
        );
      }
    }

    const turnAborted = Boolean(
      (ctx as { signal?: AbortSignal } | undefined)?.signal?.aborted ||
        turnInfo?.stopReason === "aborted",
    );
    const barrierCannotCommit = Boolean(
      turnAborted || turnInfo?.anyToolError || (turnInfo?.outcome && turnInfo.outcome !== "completed"),
    );
    await this.flushPendingBarrierCheckpoints(barrierCannotCommit, ctx, { boundary: "turn_end" });
    this.scheduleVmIdleTimer();
  }

  /**
   * A batch containing codemode runs sequentially. Arm the fallback latch after
   * Pi confirms execute() ran, before the next sibling runs (SPEC §1.2.2).
   */
  handleTopLevelTerminalEnd(
    toolName: string,
    toolCallId: string,
    durationMs: number | undefined,
    ctx: ExtensionContext,
  ): void {
    if (durationMs === undefined) return;
    if (toolName === "codemode" && Number.isFinite(durationMs) && durationMs >= 0) {
      const timingCtx = this.timingContext(toolCallId, ctx);
      if (timingCtx) this.telemetry.record({ event: "tool_timing", boundary: "pi_receipt", piExecuteMs: durationMs }, timingCtx);
    }
    const adapter = findExactAdapterByTool(toolName, this.config.toolAdapters);
    if (!adapter || (adapter.kind !== "terminal" && adapter.kind !== "barrier")) return;
    const kind = adapterCallKey(adapter);
    this.syncSessionMeta(ctx);
    const assistantId =
      findAssistantEntryIdForToolCall(this.latestBranchEntries, toolCallId) ??
      findAssistantEntryIdForToolCall(this.sessionManagerRef?.getEntries?.() ?? [], toolCallId);
    if (assistantId) {
      this.batchLatch.latch(assistantId, kind, toolCallId);
    }
    if (adapter.kind === "barrier") {
      this.stopVmIdleTimer();
      this.vmHibernated = false;
      this.releasePinnedHibernateCheckpoint();
      const handoffJobIds = this.collectBarrierHandoffJobIds();
      this.pendingStagedByCallId.set(toolCallId, {
        vmGeneration: this.vmGeneration,
        isBarrierCrossed: true,
        ...(handoffJobIds.length > 0 ? { handoffJobIds, handoffSource: this.getBranchAncestorIds() } : {}),
      });
    }
  }

  async handleAgentSettled(ctx?: ExtensionContext): Promise<void> {
    this.agentRunActive = false;
    this.captureHostIdle(ctx);
    // An interrupted run may settle without emitting turn_end for every batch.
    this.batchLatch.pruneExcept();
    this.sessionKvStore.resetOverlay();
    this.refreshBranchFromSessionManager();
    await this.flushPendingBarrierCheckpoints(true, undefined, { rollbackUnbound: true });
    this.touchActivity();
    this.flushJobWakeups();
    this.scheduleVmIdleTimer();
  }

  /**
   * Generic branch continuity protocol: preserves the live VM across programmatic
   * branch switches (branch_summary) that explicitly set details.preserveVm === true
   * and departed from the branch holding this VM's last known leaf.
   */
  private isInFlightTailAssistant(
    entries: readonly RawBranchEntry[],
    inFlightCall: { assistantEntryId: string; toolCallId: string },
  ): boolean {
    const targetIdx = entries.findIndex(
      (entry) => entry.id === inFlightCall.assistantEntryId && entry.message?.role === "assistant",
    );
    if (targetIdx < 0) return false;
    // Check unfiltered branch entries so a subsequent text-only assistant turn still blocks exemption.
    return !entries.slice(targetIdx + 1).some((entry) => entry.message?.role === "assistant");
  }

  private stripInFlightCall(
    refs: readonly BranchMessageRef[],
    inFlightCall: { assistantEntryId: string; toolCallId: string },
  ): BranchMessageRef[] {
    return refs.flatMap((ref) => {
      if (ref.role !== "assistant" || ref.entryId !== inFlightCall.assistantEntryId) {
        return [ref];
      }
      const cut = ref.toolCalls.findIndex((tc) => tc.toolCallId === inFlightCall.toolCallId);
      if (cut < 0) return [ref];
      const priorCalls = ref.toolCalls.slice(0, cut);
      return priorCalls.length > 0 ? [{ ...ref, toolCalls: priorCalls }] : [];
    });
  }

  /**
   * Cold-start counterpart to `canPreserveVmAcrossBranchSwitch`: when a process restarts
   * after a `branch_summary` with `details.preserveVm === true` and no prior `codemode`
   * turn has executed on the new branch yet, follows `fromId` (up to 8 hops, cycle-checked)
   * so the departed branch's encrypted snapshot restores seamlessly.
   */
  private resolveColdContinuityBranch(
    entries: readonly RawBranchEntry[],
    inFlightCall?: { assistantEntryId: string; toolCallId: string },
  ): readonly RawBranchEntry[] {
    const seen = new Set<string>();
    const allById = new Map<string, RawBranchEntry>();
    for (const e of this.sessionManagerRef?.getEntries?.() ?? entries) {
      allById.set(e.id, e);
    }
    let branch = entries;
    for (let hop = 0; hop < 8; hop++) {
      let newestIdx = -1;
      for (let i = branch.length - 1; i >= 0; i--) {
        if (branch[i]!.type === "branch_summary") {
          newestIdx = i;
          break;
        }
      }
      if (newestIdx < 0) return branch;
      const newest = branch[newestIdx]!;
      // Barrier-crossed cells anchor their post-crossing checkpoint on THIS branch (acm:post_barrier or branch_summary),
      // never on the departed old toolResult entry.
      if (this.findBarrierSourceCallId(newest.fromId, allById)) return branch;
      const meta = newest.details as BranchPreservationMeta | undefined;
      if (meta?.preserveVm !== true) return branch;
      if (typeof newest.fromId !== "string" || !newest.fromId || newest.fromId === "root") {
        return branch;
      }
      const tail = branch.slice(newestIdx + 1);
      const tailRefs = this.extractBranchMessageRefs(tail);
      const effectiveTailRefs =
        hop === 0 && inFlightCall && this.isInFlightTailAssistant(branch, inFlightCall)
          ? this.stripInFlightCall(tailRefs, inFlightCall)
          : tailRefs;
      const hasCodemodeAfterSummary =
        effectiveTailRefs.some((ref) => ref.role === "assistant" && ref.toolCalls.some((tc) => tc.name === "codemode")) ||
        tail.some((e) => e.message?.role === "toolResult" && (e.message as { toolName?: unknown }).toolName === "codemode");
      if (hasCodemodeAfterSummary) return branch;
      if (seen.has(newest.fromId)) return branch;
      seen.add(newest.fromId);
      const departed = this.sessionManagerRef?.getBranch?.(newest.fromId);
      if (!Array.isArray(departed) || departed.length === 0 || departed.at(-1)?.id !== newest.fromId) {
        return branch;
      }
      branch = departed;
    }
    return branch;
  }

  private isSameBranchUninterrupted(entries: readonly RawBranchEntry[], leafId: string): boolean {
    const idx = entries.findIndex((e) => e.id === leafId);
    if (idx < 0) return false;
    for (let i = idx + 1; i < entries.length; i++) {
      if (entries[i]!.type === "branch_summary") return false;
    }
    return true;
  }

  private canPreserveVmAcrossBranchSwitch(): "preserve" | "barrier_post_state" | false {
    if (!this.vmBranchLeafId) return false;
    const seen = new Set<string>();
    let branch: readonly RawBranchEntry[] = this.latestBranchEntries;
    for (let hop = 0; hop < 8; hop++) {
      const vmIdx = branch.findIndex((e) => e.id === this.vmBranchLeafId);
      let newest: RawBranchEntry | undefined;
      for (let i = branch.length - 1; i > vmIdx; i--) {
        const entry = branch[i]!;
        if (entry.type === "branch_summary") {
          newest = entry;
          break;
        }
      }
      if (!newest) return false;
      const meta = newest.details as BranchPreservationMeta | undefined;
      if (typeof newest.fromId !== "string" || !newest.fromId || newest.fromId === "root") {
        return false;
      }
      if (meta?.preserveVm !== true) {
        if (hop === 0 && this.barrierHasPostState) {
          if (newest.fromId === this.vmBranchLeafId) return "barrier_post_state";
          const departed = this.sessionManagerRef?.getBranch?.(newest.fromId);
          if (
            Array.isArray(departed) &&
            departed.length > 0 &&
            departed.at(-1)?.id === newest.fromId &&
            this.isSameBranchUninterrupted(departed, this.vmBranchLeafId)
          ) {
            return "barrier_post_state";
          }
        }
        return false;
      }
      if (newest.fromId === this.vmBranchLeafId) return "preserve";
      if (seen.has(newest.fromId)) return false;
      seen.add(newest.fromId);
      const departed = this.sessionManagerRef?.getBranch?.(newest.fromId);
      if (!Array.isArray(departed) || departed.length === 0 || departed.at(-1)?.id !== newest.fromId) {
        return false;
      }
      if (this.isSameBranchUninterrupted(departed, this.vmBranchLeafId)) return "preserve";
      branch = departed;
    }
    return false;
  }

  private getHibernatedVarsInventoryLine(): string | null {
    if (!this.vmHibernated || !this.lastCheckpoint) return null;
    const liveBranch = this.sessionManagerRef?.getBranch?.() ?? this.latestBranchEntries;
    if (
      this.vmBranchLeafId &&
      liveBranch.length > 0 &&
      !this.isSameBranchUninterrupted(liveBranch, this.vmBranchLeafId)
    ) {
      return null;
    }
    return this.cachedVarsInventoryLine ?? formatVarsInventoryLine(this.lastCheckpoint.vars);
  }

  getCachedVarsInventoryLine(): string | null {
    if (!this.vm || !this.vm.isRunning) {
      return this.getHibernatedVarsInventoryLine();
    }
    return this.cachedVarsInventoryLine;
  }

  async getVarsInventoryLine(): Promise<string | null> {
    await this.flushPendingBarrierCheckpoints(true);
    if (!this.vm || !this.vm.isRunning) {
      const hibernated = this.getHibernatedVarsInventoryLine();
      if (hibernated !== null) {
        this.cachedVarsInventoryLine = hibernated;
        return hibernated;
      }
      this.cachedVarsInventoryLine = null;
      return null;
    }
    const vars = await this.vm.getVars().catch(() => [] as VarSummary[]);
    const line = formatVarsInventoryLine(vars);
    this.cachedVarsInventoryLine = line;
    return line;
  }

  private peekVmNoticeForCell(
    opts?: { excludeMemoryDegradation?: boolean },
  ): {
    readonly viewText: string;
    readonly hasOneShot: boolean;
    readonly effectiveDegradationKind?: "memory" | "checkpoint";
  } | null {
    const lines: string[] = [];
    const hasOneShot = Boolean(this.oneShotVmNotice);
    if (this.oneShotVmNotice) lines.push(this.oneShotVmNotice);
    const activePersistent =
      opts?.excludeMemoryDegradation && this.persistentVmDegradation?.kind === "memory"
        ? null
        : this.persistentVmDegradation;
    if (activePersistent?.text) lines.push(activePersistent.text);
    const effectiveDegradationKind =
      activePersistent?.kind ?? (this.coordinator.degradedReason ? "checkpoint" : undefined);
    if (
      this.coordinator.degradedReason &&
      activePersistent?.kind !== "checkpoint"
    ) {
      lines.push(formatCheckpointUnavailableNotice(this.coordinator.degradedReason));
    }
    if (lines.length === 0) return null;
    return {
      viewText: `<codemode_vm>\n${lines.join("\n")}\n</codemode_vm>`,
      hasOneShot,
      effectiveDegradationKind,
    };
  }

  private commitVmNoticeForCell(
    ctx: ExtensionContext,
    toolCallId: string,
    notice: {
      readonly viewText: string;
      readonly hasOneShot: boolean;
      readonly effectiveDegradationKind?: "memory" | "checkpoint";
    },
  ): void {
    this.oneShotVmNotice = null;
    this.telemetry.record(
      {
        event: "ephemeral_vm_view",
        hasOneShot: notice.hasOneShot,
        ...(notice.effectiveDegradationKind ? { degradationKind: notice.effectiveDegradationKind } : {}),
        viewChars: notice.viewText.length,
        viewText: notice.viewText,
      },
      this.buildTelemetryContext(ctx, toolCallId),
    );
  }

  async recycleVm(
    ctx: ExtensionContext,
    toolCallId?: string,
    extraKeepEntries?: KeepBranchEntry[],
    baseKeepEntries?: KeepBranchEntry[],
  ): Promise<VmMemoryStats | undefined> {
    this.stopVmIdleTimer();
    this.vmHibernated = false;
    this.releasePinnedHibernateCheckpoint();
    this.vmActivitySeq++;
    this.vmGeneration++;
    this.latestCellCallId = null;
    if (this.vm) {
      await this.vm.dispose();
      this.vm = null;
    }
    this.lastCheckpoint = undefined;
    this.cachedVarsInventoryLine = null;
    this.lastMemoryNoticeLevel = "none";
    this.oneShotVmNotice = null;
    this.persistentVmDegradation = null;
    this.lastCompactionFailure = null;
    this.barrierHasPostState = false;
    this.telemetry.record(
      { event: "runtime_lifecycle", kind: "vm_recycle" },
      this.buildTelemetryContext(ctx, toolCallId),
    );
    let initStats: VmMemoryStats | undefined;
    const prevOverride = this.extraKeepEntriesOverride;
    const prevBaseOverride = this.baseKeepEntriesOverride;
    this.extraKeepEntriesOverride = extraKeepEntries && extraKeepEntries.length > 0 ? extraKeepEntries : null;
    this.baseKeepEntriesOverride = baseKeepEntries !== undefined ? baseKeepEntries : null;
    try {
      await this.ensureVmInitialized(ctx, {
        skipSnapshotRestore: true,
        ...(toolCallId ? { toolCallId } : {}),
        onInitMemoryStats: (stats) => {
          initStats = stats;
        },
      });
    } finally {
      this.extraKeepEntriesOverride = prevOverride;
      this.baseKeepEntriesOverride = prevBaseOverride;
    }
    return initStats;
  }

  async resetForBranchOrSession(ctx: ExtensionContext): Promise<void> {
    this.stopVmIdleTimer();
    this.vmHibernated = false;
    this.releasePinnedHibernateCheckpoint();
    this.vmActivitySeq++;
    this.syncSessionMeta(ctx);
    await this.flushPendingBarrierCheckpoints(false, ctx);
    this.vmGeneration++;
    this.latestCellCallId = null;
    if (this.vm) {
      await this.vm.dispose();
      this.vm = null;
    }
    await this.awaitHibernateDispose();
    this.lastCheckpoint = undefined;
    this.cachedVarsInventoryLine = null;
    this.lastMemoryNoticeLevel = "none";
    this.oneShotVmNotice = null;
    this.persistentVmDegradation = null;
    this.lastCompactionFailure = null;
    this.pendingStagedByCallId.clear();
    this.pendingBarrierCheckpoints.clear();
    this.pendingBarrierVmState = null;
    this.vmBranchLeafId = null;
    this.barrierHasPostState = false;
    this.sessionKvStore.resetOverlay();
    this.staleTracker.clear();
    this.touchActivity();
    this.syncSessionMeta(ctx);
    const nextAncestors = this.getBranchAncestorIds();
    this.flushJobWakeups();
    for (const [jobId, reg] of this.registeredWakeupJobs) {
      if (reg.sessionId !== this.sessionId) continue;
      if (this.suppressedWakeupJobs.has(jobId) || this.jobManager.isWakeupConsumed(jobId)) {
        this.registeredWakeupJobs.delete(jobId);
        continue;
      }
      if (nextAncestors.has(reg.ownerBranchId) && !this.watchedWakeupJobs.has(jobId)) {
        this.watchJobForWakeup(jobId, {
          quiet: reg.quiet,
          ownerBranchId: reg.ownerBranchId,
          ownerAncestors: reg.ownerAncestors,
        });
      }
    }
    await this.recoverColdWakeWatchers();
    await this.ensureRecoveredJobsKeepAlive();
  }

  async recoverColdWakeWatchers(): Promise<void> {
    if (this.disposed || this.shutdownAbort.signal.aborted) return;
    if (!this.isT3ColdWakeEligible()) return;
    const expectedSessionId = this.sessionId;
    const ids = this.jobManager.scanReceipts();
    if (ids.length === 0) return;
    const candidates = ids.filter(
      (id) =>
        (this.coldWakeJobs.has(id) || this.jobManager.isColdWakeJob(id)) &&
        !this.watchedWakeupJobs.has(id) &&
        !this.suppressedWakeupJobs.has(id) &&
        ["absent", "hot_pending"].includes(this.jobManager.readWakeupState(id)),
    );
    if (candidates.length === 0) return;
    const ancestors = this.getBranchAncestorIds();
    const snaps = await Promise.all(
      candidates.map(async (id) => ({
        id,
        snap: await this.jobManager.status(id, this.branchId, ancestors).catch(() => null),
      })),
    );
    if (this.disposed || this.shutdownAbort.signal.aborted || this.sessionId !== expectedSessionId) return;
    const currentAncestors = this.getBranchAncestorIds();
    for (const { id, snap } of snaps) {
      if (!snap || this.watchedWakeupJobs.has(id) || this.suppressedWakeupJobs.has(id)) continue;
      // A terminal hot_pending claim already excluded supervisor delivery, but its in-memory notice may be lost.
      const state = this.jobManager.readWakeupState(id);
      const live = snap.status === "running" || snap.status === "starting";
      const terminal = snap.status === "exited" || snap.status === "killed";
      if (!(state === "absent" && live) && !(state === "hot_pending" && terminal)) continue;
      const ownerBranchId = this.jobManager.getOwnerBranchId(id);
      if (ownerBranchId === undefined || !currentAncestors.has(ownerBranchId)) continue;
      this.registerColdWakeJob(id);
      this.watchJobForWakeup(id, {
        quiet: this.jobManager.isJobQuiet(id),
        ownerBranchId,
        ownerAncestors: currentAncestors,
      });
    }
  }

  async ensureRecoveredJobsKeepAlive(): Promise<void> {
    if (this.disposed || this.shutdownAbort.signal.aborted) return;
    if (!this.config.inT3 || !(this.config.t3KeepAliveMs > 0)) return;
    if (this.keepAliveTimer !== null) return;
    const ids = this.jobManager.scanReceipts();
    if (ids.length === 0) return;
    const candidates = ids.filter((id) => !this.coldWakeJobs.has(id) && !this.jobManager.isColdWakeJob(id));
    if (candidates.length === 0) return;
    const ancestors = this.getBranchAncestorIds();
    const snaps = await Promise.all(
      candidates.map((id) => this.jobManager.status(id, this.branchId, ancestors).catch(() => null)),
    );
    if (snaps.some((j) => j && (j.status === "running" || j.status === "starting"))) {
      this.ensureKeepAliveTimer();
    }
  }

  async shutdown(): Promise<void> {
    this.stopKeepAliveTimer();
    this.stopVmIdleTimer();
    this.vmHibernated = false;
    this.releasePinnedHibernateCheckpoint();
    this.vmActivitySeq++;
    await this.flushPendingBarrierCheckpoints(true).catch(() => {});
    this.disposed = true;
    this.agentRunActive = false;
    this.hostIsIdle = null;
    this.barrierHasPostState = false;
    this.staleTracker.clear();
    this.shutdownAbort.abort();
    this.sessionWakeupAbort.abort();
    this.watchedWakeupJobs.clear();
    this.watchedWakeupAborts.clear();
    this.suppressedWakeupJobs.clear();
    this.coldWakeJobs.clear();
    this.deliveredColdWakeJobs.clear();
    this.quietJobIds.clear();
    this.pendingWakeups.length = 0;
    if (this.vm) {
      await this.vm.dispose();
      this.vm = null;
    }
    await this.awaitHibernateDispose();
    await this.jobManager.disposeAllAttached();
    await this.telemetry.flush();
  }
}


function parseApproximateVarWeight(sizeSummary: string): number {
  const m = /^(\d+)\s+(B|chars|items|entries|keys)$/.exec(sizeSummary.trim());
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  switch (m[2]) {
    case "B":
      return n;
    case "chars":
      return n * 2;
    case "items":
      return n * 16;
    case "entries":
    case "keys":
      return n * 32;
    default:
      return 0;
  }
}

function summarizeLargestVars(vars: readonly VarSummary[], maxItems = 3): string {
  const ranked = vars
    .filter((v) => !v.kept)
    .map((v) => ({ v, weight: parseApproximateVarWeight(v.sizeSummary) }))
    .filter((item) => item.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, maxItems);
  if (ranked.length === 0) return "";
  return ranked.map(({ v }) => `${v.name} (${v.typeSummary}, ${v.sizeSummary})`).join(", ");
}

function buildMemoryDegradationLine(
  stats: VmMemoryStats,
  vars: readonly VarSummary[],
  compactFailure: { reason?: string; blockers?: string[] } | null,
  snapshotsOn: boolean,
): string {
  const linearMb = Math.round(stats.linearMemoryBytes / (1024 * 1024));
  const liveMb = +(stats.postGcAllocatedBytes / (1024 * 1024)).toFixed(1);
  const head = stats.exceedsHardCap
    ? `VM memory: ${linearMb} MiB linear (live ~${liveMb} MiB, >64 MiB cap)${snapshotsOn ? "; checkpoints paused" : ""}.`
    : stats.bloatDetected
      ? `VM memory bloat: ${linearMb} MiB linear (live ~${liveMb} MiB)${snapshotsOn ? "; checkpoints paused" : ""}.`
      : `VM memory warning: ${linearMb} MiB linear (live ~${liveMb} MiB; 64 MiB cap).`;
  if (compactFailure?.reason === "unportable" && compactFailure.blockers && compactFailure.blockers.length > 0) {
    return `${head} Auto-compaction blocked by non-portable bindings: ${compactFailure.blockers.join(", ")}. Call forget(name) or forget.all() to reclaim.`;
  }
  if (compactFailure?.reason === "prototype_mutated") {
    return `${head} Auto-compaction skipped (built-in prototype mutated). Call forget.all() to reclaim.`;
  }
  const largest = summarizeLargestVars(vars, 3);
  if (largest) {
    return `${head} Largest bindings (approx): ${largest}. Call forget(name) or forget.all() to reclaim.`;
  }
  return `${head} Call forget(name) or forget.all() to reclaim.`;
}

function formatCheckpointUnavailableNotice(reason: string): string {
  return `VM checkpoints unavailable (${reason}); live bindings will not survive restart.`;
}

function formatFreshLossNotice(init: Extract<ContinuityInitResult, { kind: "fresh" }>): string {
  const parts: string[] = [`VM restarted (${init.reason})`];
  if (init.unknownLoss) {
    parts.push("lost bindings: unknown");
  } else if (init.lostVarNames.length > 0) {
    parts.push(`lost bindings: ${formatBannerVarList(init.lostVarNames)}`);
  }
  if (init.migratedVarNames && init.migratedVarNames.length > 0) {
    parts.push(`migrated: ${formatBannerVarList(init.migratedVarNames, { live: true })}`);
  }
  if (init.quarantined.length > 0) {
    const skipped = init.quarantined.map((item) =>
      "scope" in item
        ? "personal library index"
        : `${item.track} helper ${JSON.stringify(item.name)}`,
    );
    parts.push(`quarantined: ${skipped.join(", ")}`);
  }
  return `${parts.join("; ")}.`;
}

const MAX_VARS_INVENTORY_ITEMS = 25;

function formatVarsInventoryList(
  vars: readonly VarSummary[],
  includeSize: boolean,
): string {
  if (!Array.isArray(vars) || vars.length === 0) return "";
  const shown = vars.slice(0, MAX_VARS_INVENTORY_ITEMS).map((v) =>
    includeSize
      ? `${v.name} (${v.kind}: ${v.typeSummary}, ${v.sizeSummary})`
      : `${v.name} (${v.kind}: ${v.typeSummary})`,
  );
  if (vars.length > MAX_VARS_INVENTORY_ITEMS) {
    shown.push(`… (+${vars.length - MAX_VARS_INVENTORY_ITEMS} more; call vars() or forget.all())`);
  }
  return shown.join(", ");
}

function formatVarsInventoryLine(vars: readonly VarSummary[]): string | null {
  const list = formatVarsInventoryList(vars, true);
  return list ? `Live codemode VM variables: ${list}` : null;
}

export const STORAGE_RETENTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user; only ESRCH proves it is gone.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function inspectDirNewestMtime(dirPath: string, depth: number): Promise<number> {
  let newest = 0;
  try {
    const st = await lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return Number.POSITIVE_INFINITY;
    newest = st.mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  for (const ent of entries) {
    const full = join(dirPath, ent.name);
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink()) return Number.POSITIVE_INFINITY;
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      if (st.isDirectory() && depth > 0) {
        const sub = await inspectDirNewestMtime(full, depth - 1);
        if (sub > newest) newest = sub;
      }
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }
  return newest;
}

async function hasLiveSurvivingJob(sessionJobsDir: string): Promise<boolean> {
  let jobDirs;
  try {
    jobDirs = await readdir(sessionJobsDir, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const ent of jobDirs) {
    if (!ent.isDirectory()) continue;
    const jobDir = join(sessionJobsDir, ent.name);
    const handoffPath = join(jobDir, "handoff.json");
    const exitPath = join(jobDir, "exit.json");
    if (!existsSync(handoffPath) || existsSync(exitPath)) continue;
    try {
      const raw = await readFile(handoffPath, "utf8");
      const firstLine = raw.split(/\r?\n/).find((l) => l.trim().length > 0);
      if (!firstLine) return true;
      const parsed = JSON.parse(firstLine) as { supervisorPid?: unknown; pid?: unknown; childPid?: unknown };
      if (isPidAlive(parsed.supervisorPid) || isPidAlive(parsed.pid) || isPidAlive(parsed.childPid)) {
        return true;
      }
    } catch {
      // Conservative: keep unreadable in-flight handoff receipts.
      return true;
    }
  }
  return false;
}

/**
 * Best-effort cleanup of expired per-session subdirectories under `jobs/`, `undo/`, or `pages/`.
 * Never touches `activeSegment`, symlinks, directories modified within `ttlMs`,
 * or job directories containing a still-running surviving job.
 */
export async function pruneExpiredSessionDirs(opts: {
  rootDir: string;
  activeSegment: string;
  ttlMs?: number;
  nowMs?: number;
  checkLiveJobs?: boolean;
}): Promise<number> {
  const ttlMs = opts.ttlMs ?? STORAGE_RETENTION_TTL_MS;
  const cut = (opts.nowMs ?? Date.now()) - ttlMs;
  let entries;
  try {
    entries = await readdir(opts.rootDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const ent of entries) {
    if (ent.name === opts.activeSegment) continue;
    const full = join(opts.rootDir, ent.name);
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const newest = await inspectDirNewestMtime(full, 2);
      if (newest > cut) continue;
      if (opts.checkLiveJobs && (await hasLiveSurvivingJob(full))) continue;
      await rm(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Best-effort cleanup: ignore transient concurrent removals.
    }
  }
  return removed;
}
