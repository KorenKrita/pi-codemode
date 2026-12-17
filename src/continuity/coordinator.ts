import { gunzipSync } from "node:zlib";
import { KeyStoreUnavailableError } from "../crypto/index.ts";
import type { PortableExportResult, SnapshotExportTimings } from "../runtime/protocol.ts";
import { VmClient, type SnapshotExportResult, type VarSummary, type VmInitInfo, type VmMemoryStats } from "../runtime/index.ts";
import {
  computeBranchHelpersHash, installTrackAIntoVm, projectActiveKeepHelpers,
  type KeepBranchEntry, type QuarantinedHelper,
} from "./branch-helpers.ts";
import { PersonalLibraryStore } from "./library.ts";
import {
  computeSnapshotMetadataHash, resolveEffectiveSnapshotMode, type BranchMessageRef, type PinnedExactCheckpoint,
  type SessionTreeEntryLike, type SnapshotContext, type SnapshotMetadata, type SnapshotMode, type SnapshotStore, type SnapshotStoreTimings,
} from "./snapshot-store.ts";

type ContinuityQuarantine = QuarantinedHelper | { track: "personal"; scope: "index"; name?: undefined; error: string };
const personalLibraryIntegrityFailed = "personal_library_integrity_failed";

export interface CellQuiescence {
  bridgeSealed: boolean;
  guestQuiescent: boolean;
  /** True only with positive host proof; read-only tools on their own do not qualify. */
  heapUnchanged?: boolean;
}

export function cleanCellCheck(proof: CellQuiescence): boolean {
  return proof.bridgeSealed && proof.guestQuiescent && proof.heapUnchanged === true;
}

export interface ContinuityCoordinatorOptions {
  snapshots?: SnapshotMode;
  env?: NodeJS.ProcessEnv;
  snapshotStore?: SnapshotStore;
  personalLibrary?: PersonalLibraryStore;
}

export interface PinnedHibernationCheckpoint {
  readonly storePinned: PinnedExactCheckpoint;
  readonly personalHelpers: ReadonlyMap<string, string>;
  readonly personalLibHash: string;
  release(): Promise<void>;
}

function isAppendOnlyPersonalLibraryChange(
  pinned: PinnedHibernationCheckpoint,
  currentHelpers: ReadonlyArray<{ name: string; sha256: string }>,
): boolean {
  const currentByName = new Map(currentHelpers.map((h) => [h.name, h.sha256]));
  for (const [name, sha256] of pinned.personalHelpers) {
    if (currentByName.get(name) !== sha256) return false;
  }
  return true;
}

export interface InitializeContinuityOptions {
  sessionId: string;
  keepEntries: readonly KeepBranchEntry[];
  /** Optional keep entries from the departed branch used solely to match its committed snapshot hash. */
  snapshotKeepEntries?: readonly KeepBranchEntry[];
  branchEntries: readonly BranchMessageRef[];
  rewriterHash: string;
  trustContext: unknown;
  createVm?: () => VmClient;
  /** Skip snapshot restoration (used by forget.all() VM rebuilds to start a clean heap with Track A helpers). */
  skipSnapshotRestore?: boolean;
  /** Active adapter globals to sync onto a fresh VM before importing portable data. */
  adapterGlobals?: Parameters<VmClient["setAdapterGlobals"]>[0];
  /** Same-instance hibernation pin used if disk retention evicted the blob or personal library grew append-only. */
  pinnedCheckpoint?: PinnedHibernationCheckpoint;
}

export interface ReusableCheckpoint {
  invocationNonce: string;
  vars: readonly VarSummary[];
}

interface InitializedVm {
  vm: VmClient;
  info: VmInitInfo;
  context: SnapshotContext;
  banner: string;
}

export type ContinuityInitResult = InitializedVm & (
  | { kind: "restored"; branchEntryId: string; checkpoint: ReusableCheckpoint }
  | { kind: "fresh"; reason: string; errorDetail?: string; quarantined: ContinuityQuarantine[]; lostVarNames: string[]; unknownLoss?: boolean; migratedVarNames?: string[] }
);

export interface CheckpointPrepareTimings extends SnapshotExportTimings, SnapshotStoreTimings {
  snapshotRpcMs?: number;
  snapshotInflateMs?: number;
  fallbackPortableRpcMs?: number;
  fallbackPortableExportMs?: number;
}

export interface PrepareCheckpointOptions extends CellQuiescence {
  vm: VmClient;
  sessionId: string;
  cellCallId: string;
  invocationNonce: string;
  context: SnapshotContext;
  memoryStats: VmMemoryStats;
  vars: readonly VarSummary[];
  /** The checkpoint for the VM state immediately before this cell, not an earlier checkpoint across a gap. */
  previousCheckpoint?: ReusableCheckpoint;
  /** Optional specific reason when bridgeSealed or guestQuiescent is false (defaults to "not_quiescent"). */
  nonQuiescentReason?: string;
}

export interface PreparedCheckpoint {
  exportLinearGrowthBytes?: number;
  kind: "staged" | "reuse";
  sessionId: string;
  invocationNonce: string;
  metadata: SnapshotMetadata;
  cleanReuseOfNonce?: string;
  dataOnly?: boolean;
  dataOnlyReason?: string;
}

export interface CheckpointGap {
  kind: "gap";
  reason: string;
  errorDetail?: string;
  cellCallId: string;
  vars: readonly VarSummary[];
  banner: string;
  fallbackPrepared?: PreparedCheckpoint;
}

const MAX_BANNER_VARS = 20;

export function formatBannerVarList(names: readonly string[], opts: { live?: boolean } = {}): string {
  if (names.length === 0) return "none";
  if (names.length <= MAX_BANNER_VARS) return names.join(", ");
  const extra = names.length - MAX_BANNER_VARS;
  const hint = opts.live ? "; call vars()" : "";
  return `${names.slice(0, MAX_BANNER_VARS).join(", ")} … (+${extra} more${hint})`;
}

function formatErrorHead(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const singleLine = raw.replace(/\s+/g, " ").trim();
  return singleLine.length > 160 ? `${singleLine.slice(0, 159)}…` : singleLine;
}

function gap(
  cellCallId: string,
  vars: readonly VarSummary[],
  reason: string,
  suggestion = "",
  errorDetail?: string,
): CheckpointGap {
  return {
    kind: "gap",
    reason,
    ...(errorDetail ? { errorDetail } : {}),
    cellCallId,
    vars,
    banner: `checkpoint skipped (${reason}); current variables: ${formatBannerVarList(vars.map((v) => v.name), { live: true })}.${suggestion}`,
  };
}

function bloatReason(stats: VmMemoryStats): string | undefined {
  return stats.exceedsHardCap ? "memory_hard_cap" : stats.bloatDetected ? "memory_bloat" : undefined;
}

export class ContinuityCoordinator {
  private _snapshotMode: "off" | "on";
  private _degradedReason: string | null = null;
  private readonly library: PersonalLibraryStore;
  private readonly store?: SnapshotStore;

  constructor(options: ContinuityCoordinatorOptions = {}) {
    this._snapshotMode = resolveEffectiveSnapshotMode(options.snapshots ?? "off", options.env);
    this.library = options.personalLibrary ?? new PersonalLibraryStore();
    this.store = options.snapshotStore;
  }

  get snapshotMode(): "off" | "on" {
    return this._snapshotMode;
  }

  get degradedReason(): string | null {
    return this._degradedReason;
  }

  private degradeToOff(reason: string): void {
    this._snapshotMode = "off";
    this._degradedReason = reason;
  }

  async pinExactCheckpoint(options: {
    sessionId: string;
    keepEntries: readonly KeepBranchEntry[];
    snapshotKeepEntries?: readonly KeepBranchEntry[];
    branchEntries: readonly BranchMessageRef[];
    context: SnapshotContext;
  }): Promise<PinnedHibernationCheckpoint | null> {
    if (this.snapshotMode !== "on" || !this.store) return null;
    const personal = await this.library.loadForVm();
    if (personal.quarantined.length > 0 || personal.hash === undefined) return null;
    if (personal.hash !== options.context.personalLibHash) return null;
    const branchHash = computeBranchHelpersHash(
      projectActiveKeepHelpers(options.snapshotKeepEntries ?? options.keepEntries),
    );
    if (branchHash !== options.context.branchHelpersHash) return null;
    const storePinned = await this.store.pinExactRestorableCheckpoint({
      branchEntries: options.branchEntries,
      sessionId: options.sessionId,
      expectedFingerprints: options.context.fingerprints,
      expectedRewriterHash: options.context.rewriterHash,
      expectedBranchHelpersHash: branchHash,
      expectedPersonalLibHash: personal.hash,
      expectedTrustContext: options.context.trustContext,
    });
    if (!storePinned) return null;
    const personalHelpers = new Map(personal.helpers.map((h) => [h.name, h.sha256]));
    return {
      storePinned,
      personalHelpers,
      personalLibHash: personal.hash,
      release: () => storePinned.release(),
    };
  }

  async isPersonalLibraryMatching(expectedHash: string): Promise<boolean> {
    const personal = await this.library.loadForVm();
    return personal.quarantined.length === 0 && personal.hash !== undefined && personal.hash === expectedHash;
  }

  async initialize(options: InitializeContinuityOptions): Promise<ContinuityInitResult> {
    const { createVm = () => new VmClient(), sessionId, rewriterHash, trustContext } = options;
    const branch = projectActiveKeepHelpers(options.keepEntries);
    let personal = await this.library.loadForVm();
    let vm = createVm();
    try {
      let info = await vm.ensureStarted();
      const context: SnapshotContext = { fingerprints: info.fingerprints, rewriterHash, trustContext,
        branchHelpersHash: computeBranchHelpersHash(branch),
        // An unknown index or any quarantined personal helper must never look like a verified library.
        personalLibHash: personal.quarantined.length > 0 || personal.hash === undefined ? personalLibraryIntegrityFailed : personal.hash };
      let reason = options.skipSnapshotRestore ? "recycled" : (this._degradedReason ?? "snapshots_off");
      let errorDetail: string | undefined;
      let lostVarNames: string[] = [];
      let unknownLoss = false;
      let portableFallbackJson: string | undefined;
      if (!options.skipSnapshotRestore && this.snapshotMode === "on") {
        if (!this.store) reason = "snapshot_store_unavailable";
        else if (personal.quarantined.length > 0) {
          reason = personalLibraryIntegrityFailed;
          unknownLoss = true;
        }
        else {
          const snapshotBranchHash = options.snapshotKeepEntries
            ? computeBranchHelpersHash(projectActiveKeepHelpers(options.snapshotKeepEntries))
            : context.branchHelpersHash;
          let checkpoint = await this.store.findExactRestorableCheckpoint({
            branchEntries: options.branchEntries, sessionId,
            expectedFingerprints: context.fingerprints, expectedRewriterHash: rewriterHash,
            expectedBranchHelpersHash: snapshotBranchHash, expectedPersonalLibHash: context.personalLibHash,
            expectedTrustContext: trustContext,
          });
          let restoredPersonalLibHash = context.personalLibHash;
          if (!checkpoint.ok && options.pinnedCheckpoint && personal.hash !== undefined) {
            const pinned = options.pinnedCheckpoint;
            const canReusePinnedPersonalHash =
              personal.hash === pinned.personalLibHash ||
              isAppendOnlyPersonalLibraryChange(pinned, personal.helpers);
            if (canReusePinnedPersonalHash) {
              const pinnedResult = await this.store.restorePinnedExactCheckpoint(pinned.storePinned, {
                branchEntries: options.branchEntries, sessionId,
                expectedFingerprints: context.fingerprints, expectedRewriterHash: rewriterHash,
                expectedBranchHelpersHash: snapshotBranchHash, expectedPersonalLibHash: pinned.personalLibHash,
                expectedTrustContext: trustContext,
              });
              if (pinnedResult.ok) {
                checkpoint = pinnedResult;
                restoredPersonalLibHash = pinned.personalLibHash;
              } else if (
                pinnedResult.reason === "checkpoint_expired" &&
                checkpoint.reason === "mapping_missing" &&
                checkpoint.lostVarNames.length === 0
              ) {
                checkpoint = pinnedResult;
              }
            }
          }
          if (checkpoint.ok && options.pinnedCheckpoint) {
            // Re-verify personal library right before importing exact bytes on same-instance hibernation wake.
            const freshPersonal = await this.library.loadForVm();
            const pinned = options.pinnedCheckpoint;
            const libraryEligible =
              freshPersonal.quarantined.length === 0 &&
              freshPersonal.hash !== undefined &&
              (freshPersonal.hash === pinned.personalLibHash ||
                isAppendOnlyPersonalLibraryChange(pinned, freshPersonal.helpers));
            if (!libraryEligible) {
              personal = freshPersonal;
              context.personalLibHash =
                freshPersonal.quarantined.length > 0 || freshPersonal.hash === undefined
                  ? personalLibraryIntegrityFailed
                  : freshPersonal.hash;
              if (freshPersonal.quarantined.length > 0) unknownLoss = true;
              checkpoint = {
                ok: false,
                reason:
                  freshPersonal.quarantined.length > 0 || freshPersonal.hash === undefined
                    ? personalLibraryIntegrityFailed
                    : "personal_lib_mismatch",
                lostVarNames: checkpoint.vars.map((v) => v.name),
              };
            }
          }
          if (checkpoint.ok) {
            try {
              // VmClient restore rebinds host callbacks. Track A must not run on this path.
              const restored = await vm.restoreSnapshot(checkpoint.snapshotBytes);
              return { kind: "restored", vm, info: { ...info, ...restored },
                context: restoredPersonalLibHash === context.personalLibHash
                  ? context
                  : { ...context, personalLibHash: restoredPersonalLibHash },
                branchEntryId: checkpoint.branchEntryId, checkpoint,
                banner: `checkpoint restored; retained variables: ${formatBannerVarList(restored.vars.map((v) => v.name), { live: true })}.` };
            } catch (err) {
              reason = "vm_restore_failed";
              errorDetail = formatErrorHead(err);
              lostVarNames = checkpoint.vars.map((v) => v.name);
              portableFallbackJson = checkpoint.portableDataJson;
              await vm.dispose();
              vm = createVm();
              info = await vm.ensureStarted();
              context.fingerprints = info.fingerprints;
            }
          } else {
            reason = checkpoint.reason;
            if (checkpoint.reason === "key_store_unavailable") {
              this.degradeToOff("key_store_unavailable");
            }
            lostVarNames = checkpoint.lostVarNames;
            portableFallbackJson = checkpoint.portableFallback?.payloadJson;
          }
        }
      }
      const installed = await installTrackAIntoVm(vm, branch, personal.helpers);
      if (options.adapterGlobals) {
        await vm.setAdapterGlobals(options.adapterGlobals);
      }
      const quarantined: ContinuityQuarantine[] = [...personal.quarantined, ...installed.quarantined];
      const quarantinedBranchNames = new Set(
        installed.quarantined.filter((item) => item.track === "branch").map((item) => item.name),
      );
      const preservedBranchNames = new Set(
        [...branch.keys()].filter((name) => !quarantinedBranchNames.has(name)),
      );
      let migratedVarNames: string[] = [];
      if (portableFallbackJson && !unknownLoss) {
        try {
          const mig = await vm.importPortableData(portableFallbackJson);
          migratedVarNames = mig.imported;
          if (migratedVarNames.length > 0 && lostVarNames.length > 0) {
            const migSet = new Set(migratedVarNames);
            lostVarNames = lostVarNames.filter((name) => !migSet.has(name));
          }
        } catch {
          // Best-effort portable migration must never block fresh VM startup.
        }
      }
      if (preservedBranchNames.size > 0 && lostVarNames.length > 0) {
        lostVarNames = lostVarNames.filter((name) => !preservedBranchNames.has(name));
      }
      const skipped = quarantined.map((item) => "scope" in item
        ? "personal library index (all personal helpers unavailable)"
        : `${item.track} helper ${JSON.stringify(item.name)}`);
      const migratedSegment =
        migratedVarNames.length > 0
          ? ` migrated data variables: ${formatBannerVarList(migratedVarNames, { live: true })};`
          : "";
      return {
        kind: "fresh",
        vm,
        info,
        context,
        reason,
        ...(errorDetail ? { errorDetail } : {}),
        lostVarNames,
        ...(unknownLoss ? { unknownLoss: true } : {}),
        ...(migratedVarNames.length > 0 ? { migratedVarNames } : {}),
        quarantined,
        banner: `fresh VM (${reason});${migratedSegment} lost variables: ${unknownLoss ? "unknown" : formatBannerVarList(lostVarNames)}.` +
          (skipped.length ? ` Quarantined: ${skipped.join(", ")}.` : ""),
      };
    } catch (err) {
      await vm.dispose();
      throw err;
    }
  }

  /** Await before allowing another cell to mutate the VM. Publish only after its tool result is durable. */
  async prepareCheckpoint(options: PrepareCheckpointOptions, timings?: CheckpointPrepareTimings): Promise<PreparedCheckpoint | CheckpointGap | { kind: "off" }> {
    if (this.snapshotMode === "off") return { kind: "off" };
    const { vm, sessionId, cellCallId, invocationNonce, memoryStats, vars, context, previousCheckpoint } = options;
    if (!this.store) return gap(cellCallId, vars, "snapshot_store_unavailable");
    if (context.personalLibHash === personalLibraryIntegrityFailed) return gap(cellCallId, vars, personalLibraryIntegrityFailed);
    const tryStageDataOnlyFallback = async (reason: string, stats: VmMemoryStats, curVars: readonly VarSummary[]): Promise<PreparedCheckpoint | undefined> => {
      if (!options.bridgeSealed || !options.guestQuiescent || !this.store) return undefined;
      try {
        const rpcStart = timings && performance.now();
        let portable: PortableExportResult;
        try {
          portable = await vm.exportPortableData(undefined, Boolean(timings));
        } finally {
          if (timings) timings.fallbackPortableRpcMs = performance.now() - rpcStart!;
        }
        if (timings && portable.portableExportMs !== undefined) timings.fallbackPortableExportMs = portable.portableExportMs;
        const fallbackNonce = `${invocationNonce}-data`;
        const metadata: SnapshotMetadata = { ...context, cellCallId, memoryStats: stats, vars: portable.vars.length ? portable.vars : curVars };
        await this.store.stageSnapshot({
          sessionId,
          invocationNonce: fallbackNonce,
          metadata,
          portableDataJson: portable.payloadJson,
          dataOnly: true,
        }, timings);
        return { kind: "staged", sessionId, invocationNonce: fallbackNonce, dataOnly: true, dataOnlyReason: reason, metadata };
      } catch (err) {
        if (err instanceof KeyStoreUnavailableError) this.degradeToOff("key_store_unavailable");
        return undefined;
      }
    };
    const oversized = bloatReason(memoryStats);
    if (oversized) {
      const fallbackPrepared = await tryStageDataOnlyFallback(oversized, memoryStats, vars);
      const g = gap(
        cellCallId,
        vars,
        oversized,
        fallbackPrepared
          ? " Portable data fallback staged for idle restart; use forget.all() to reclaim memory (clears ephemeral vars, kept helpers & store() survive)."
          : " Use forget.all() to reclaim memory.",
      );
      return fallbackPrepared ? { ...g, fallbackPrepared } : g;
    }
    if (!options.bridgeSealed || !options.guestQuiescent) return gap(cellCallId, vars, options.nonQuiescentReason ?? "not_quiescent");
    if (cleanCellCheck(options) && previousCheckpoint) {
      return { kind: "reuse", sessionId, invocationNonce, cleanReuseOfNonce: previousCheckpoint.invocationNonce,
        metadata: { ...context, cellCallId, memoryStats, vars: previousCheckpoint.vars } };
    }
    try {
      const provisional: SnapshotMetadata = { ...context, cellCallId, memoryStats, vars };
      const provisionalHash = computeSnapshotMetadataHash(provisional);
      const rpcStart = timings && performance.now();
      let exported: SnapshotExportResult;
      try {
        exported = await vm.exportSnapshot({ metadataHashHex: provisionalHash, reuseLastStats: true, measure: Boolean(timings) });
      } finally {
        if (timings) timings.snapshotRpcMs = performance.now() - rpcStart!;
      }
      if (timings && exported.timings) Object.assign(timings, exported.timings);
      const reason = bloatReason(exported.memoryStats);
      if (reason) {
        const fallbackPrepared = await tryStageDataOnlyFallback(reason, exported.memoryStats, exported.vars);
        const g = gap(
          cellCallId,
          exported.vars,
          reason,
          fallbackPrepared
            ? " Portable data fallback staged for idle restart; use forget.all() to reclaim memory (clears ephemeral vars, kept helpers & store() survive)."
            : " Use forget.all() to reclaim memory.",
        );
        return fallbackPrepared ? { ...g, fallbackPrepared } : g;
      }
      const metadata: SnapshotMetadata = { ...context, fingerprints: exported.fingerprints,
        cellCallId, memoryStats: exported.memoryStats, vars: exported.vars };
      const hashMatches = computeSnapshotMetadataHash(metadata) === provisionalHash;
      let precompressed: Buffer | undefined;
      let rawSnapshotBytes: Buffer | undefined;
      if (exported.snapshotGzipBase64) {
        const gzBuf = Buffer.from(exported.snapshotGzipBase64, "base64");
        if (hashMatches) {
          precompressed = gzBuf;
        } else {
          // Recover exact raw snapshot bytes by stripping the provisional 32-byte metadataHash prefix.
          const inflateStart = timings && performance.now();
          const decompressed = gunzipSync(gzBuf);
          if (timings) timings.snapshotInflateMs = performance.now() - inflateStart!;
          if (decompressed.byteLength <= 32) throw new Error("Invalid precompressed snapshot payload");
          rawSnapshotBytes = decompressed.subarray(32);
        }
      } else {
        rawSnapshotBytes = Buffer.from(exported.snapshotBase64, "base64");
      }
      await this.store.stageSnapshot({
        sessionId,
        invocationNonce,
        metadata,
        ...(precompressed ? { precompressedBoundGzip: precompressed } : { snapshotBytes: rawSnapshotBytes }),
        ...(exported.portableDataJson ? { portableDataJson: exported.portableDataJson } : {}),
      }, timings);
      return { kind: "staged", sessionId, invocationNonce, metadata, exportLinearGrowthBytes: exported.exportLinearGrowthBytes };
    } catch (err) {
      if (err instanceof KeyStoreUnavailableError) this.degradeToOff("key_store_unavailable");
      return gap(
        cellCallId,
        vars,
        err instanceof KeyStoreUnavailableError ? "key_store_unavailable" : "snapshot_stage_failed",
        "",
        formatErrorHead(err),
      );
    }
  }

  async commitCheckpoint(
    prepared: PreparedCheckpoint,
    branchEntryId: string,
    sessionTreeEntries?: readonly SessionTreeEntryLike[],
    timings?: SnapshotStoreTimings,
  ): Promise<
    { kind: "committed"; checkpoint: ReusableCheckpoint } | CheckpointGap
  > {
    const { sessionId, invocationNonce, cleanReuseOfNonce, dataOnly, dataOnlyReason, metadata } = prepared;
    if (!this.store) return gap(metadata.cellCallId, metadata.vars, "snapshot_store_unavailable");
    try {
      await this.store.commitSnapshotMapping({
        ...metadata,
        sessionId,
        invocationNonce,
        branchEntryId,
        cleanReuseOfNonce,
        ...(dataOnly ? { dataOnly: true, ...(dataOnlyReason ? { dataOnlyReason } : {}) } : {}),
        ...(sessionTreeEntries ? { sessionTreeEntries } : {}),
      }, timings);
      return { kind: "committed", checkpoint: { invocationNonce, vars: metadata.vars } };
    } catch (err) {
      if (err instanceof KeyStoreUnavailableError) this.degradeToOff("key_store_unavailable");
      return gap(
        metadata.cellCallId,
        metadata.vars,
        err instanceof KeyStoreUnavailableError ? "key_store_unavailable" : "snapshot_commit_failed",
        "",
        formatErrorHead(err),
      );
    }
  }
}
