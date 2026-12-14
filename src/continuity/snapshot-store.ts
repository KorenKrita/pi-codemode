import { createHash, randomBytes } from "node:crypto";
import { open, readFile, readdir, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  compressGzipLevel1, ensurePrivateDir, KeyStoreUnavailableError, openEncryptedGzip,
  sealEncryptedPrecompressedGzip, withCrossProcessDirLock, writePrivateFileAtomic, type KeyStore,
} from "../crypto/index.ts";
import type { VarSummary, VmArtifactFingerprints, VmMemoryStats } from "../runtime/index.ts";

export type SnapshotMode = "off" | "t3" | "on";

export function resolveEffectiveSnapshotMode(configured: SnapshotMode, env: NodeJS.ProcessEnv = process.env): "off" | "on" {
  return configured === "t3" ? (env.T3_MCP_URL ? "on" : "off") : configured;
}

export interface SnapshotContext {
  fingerprints: VmArtifactFingerprints;
  rewriterHash: string;
  branchHelpersHash: string;
  personalLibHash: string;
  trustContext: unknown; // A JSON-serializable value supplied by the host adapter.
}

export interface SnapshotMetadata extends SnapshotContext {
  cellCallId: string;
  memoryStats: VmMemoryStats;
  vars: readonly VarSummary[];
}

/** Host-side checkpoint spans; passed separately from persisted options/metadata. */
export interface SnapshotStoreTimings {
  storeLockWaitMs?: number;
  storeKeyMs?: number;
  storeGzipMs?: number;
  storeEncryptWriteMs?: number;
  storePruneMs?: number;
}

export interface StageSnapshotOptions {
  sessionId: string;
  invocationNonce: string;
  snapshotBytes?: Uint8Array;
  precompressedBoundGzip?: Uint8Array;
  portableDataJson?: string;
  dataOnly?: boolean;
  metadata: SnapshotMetadata;
  keyStore?: KeyStore;
}

export interface SessionTreeEntryLike {
  id: string;
  parentId?: string | null;
}

export interface CommitSnapshotMappingOptions extends SnapshotMetadata {
  sessionId: string;
  branchEntryId: string;
  invocationNonce: string;
  cleanReuseOfNonce?: string;
  dataOnly?: boolean;
  dataOnlyReason?: string;
  sessionTreeEntries?: readonly SessionTreeEntryLike[];
}

export type BranchMessageRef =
  | { role: "assistant"; entryId: string; toolCalls: readonly { toolCallId: string; name: string }[] }
  | { role: "toolResult"; entryId: string; toolCallId: string; vmCleared?: boolean };

/** Supply the complete parent chain in root-to-leaf order, omitting non-tool messages. */
export interface ExactCheckpointOptions {
  branchEntries: readonly BranchMessageRef[];
  sessionId: string;
  expectedFingerprints: VmArtifactFingerprints;
  expectedRewriterHash: string;
  expectedBranchHelpersHash: string;
  expectedPersonalLibHash: string;
  expectedTrustContext: unknown;
}

export interface PortableFallbackCheckpoint {
  payloadJson: string;
  branchEntryId: string;
  invocationNonce: string;
}

export interface PinnedExactCheckpoint {
  release(): Promise<void>;
}

interface InternalPinnedExactCheckpoint extends PinnedExactCheckpoint {
  readonly _mapping: Mapping;
  readonly _purgeEpoch: string;
  _blobHandle: FileHandle | null;
  _released: boolean;
}

async function readAllFromHandle(handle: FileHandle): Promise<Buffer> {
  const { size } = await handle.stat();
  const buf = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buf, offset, size - offset, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === size ? buf : buf.subarray(0, offset);
}

function resolveBranchCodemodeResults(branchEntries: readonly BranchMessageRef[]): {
  results: Array<Extract<BranchMessageRef, { role: "toolResult" }>>;
  unpaired: boolean;
} {
  const waiting = new Set<string>();
  const calls = new Set<string>();
  const results: Array<Extract<BranchMessageRef, { role: "toolResult" }>> = [];
  let ambiguous = false;
  for (const entry of branchEntries) {
    if (entry.role === "assistant") {
      for (const call of entry.toolCalls) {
        if (call.name !== "codemode") continue;
        if (calls.has(call.toolCallId)) ambiguous = true;
        calls.add(call.toolCallId);
        waiting.add(call.toolCallId);
      }
    } else if (calls.has(entry.toolCallId)) {
      if (!waiting.delete(entry.toolCallId)) ambiguous = true;
      results.push(entry);
    }
  }
  return { results, unpaired: waiting.size > 0 || ambiguous };
}

export type ExactCheckpointResult =
  | {
      ok: true;
      snapshotBytes: Uint8Array;
      vars: readonly VarSummary[];
      branchEntryId: string;
      invocationNonce: string;
      memoryStats: VmMemoryStats;
      portableDataJson?: string;
    }
  | {
      ok: false;
      reason: string;
      lostVarNames: string[];
      portableFallback?: PortableFallbackCheckpoint;
    };

interface Mapping extends SnapshotMetadata {
  sessionId: string;
  cellCallId: string;
  branchEntryId: string;
  invocationNonce: string;
  blobNonce: string;
  blobMetadataHash: string;
  blobCreatedAt: number;
  committedAt: number;
  dataOnly?: boolean;
  dataOnlyReason?: string;
}

export interface SnapshotStoreOptions {
  baseDir?: string;
  keyStore: KeyStore;
}

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STAGED_TTL_MS = 60 * 60 * 1000;
const GLOBAL_CAP_BYTES = 1024 ** 3;
const MAX_PER_SESSION = 3;
const DIGEST_BYTES = 32;
const STAGED_NAME = /^[a-zA-Z0-9_-]{1,128}\.enc$/;
const TEMP_NAME = /^\.tmp-[a-zA-Z0-9._-]{1,128}$/;
const COMMITTED_NAME = /^[a-f0-9]{64}-[a-f0-9]{64}\.enc$/;

function json(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === undefined) throw new Error("Snapshot metadata must be JSON-serializable");
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    }
    return item;
  });
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function computeSnapshotMetadataHash(m: SnapshotMetadata): string {
  return hash(json([m.cellCallId, m.fingerprints, m.rewriterHash, m.branchHelpersHash, m.personalLibHash,
    m.trustContext, m.memoryStats, m.vars]));
}

function metadataHash(m: SnapshotMetadata): string {
  return computeSnapshotMetadataHash(m);
}

function mismatch(actual: SnapshotContext, expected: SnapshotContext): string | undefined {
  for (const key of ["qjsWrapperVersion", "quickjsVersion", "wasmHash", "extensionHashes", "preludeHash"] as const) {
    if (json(actual.fingerprints[key]) !== json(expected.fingerprints[key])) return key;
  }
  for (const key of ["rewriterHash", "branchHelpersHash", "personalLibHash", "trustContext"] as const) {
    if (json(actual[key]) !== json(expected[key])) return key;
  }
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

async function removeFile(path: string): Promise<void> {
  await unlink(path).catch((err: unknown) => { if (!isMissing(err)) throw err; });
}

async function fileExists(path: string): Promise<boolean> {
  return stat(path).then(() => true, (err: unknown) => { if (isMissing(err)) return false; throw err; });
}

interface StagedReceipt {
  sessionId: string;
  keyDigest: string;
  blobMetadataHash: string;
  blobSha256: string;
}

interface CachedMappingEntry {
  ino: number;
  ctime: number;
  mtime: number;
  size: number;
  keyDigest: string;
  mapping: Mapping;
}

export class SnapshotStore {
  readonly baseDir: string;
  private readonly keyStore: KeyStore;
  private pending: Promise<unknown> = Promise.resolve();
  private readonly stagedReceipts = new Map<string, StagedReceipt>();
  private readonly mappingCache = new Map<string, CachedMappingEntry>();

  constructor({ baseDir = join(homedir(), ".pi", "agent", "codemode", "snap"), keyStore }: SnapshotStoreOptions) {
    this.baseDir = baseDir;
    this.keyStore = keyStore;
  }

  private serialize<T>(operation: () => Promise<T>, crossProcess = true, timings?: SnapshotStoreTimings): Promise<T> {
    const queuedAt = timings && performance.now();
    const run = crossProcess
      ? timings
        ? async () => {
            try {
              return await withCrossProcessDirLock(this.baseDir, () => {
                timings.storeLockWaitMs = performance.now() - queuedAt!;
                return operation();
              });
            } finally {
              // Even failed lock acquisition consumed time; downstream spans remain absent.
              timings.storeLockWaitMs ??= performance.now() - queuedAt!;
            }
          }
        : () => withCrossProcessDirLock(this.baseDir, operation)
      : operation;
    const next = this.pending.then(run);
    this.pending = next.catch(() => {});
    return next;
  }

  private async key(store = this.keyStore, timings?: SnapshotStoreTimings): Promise<Buffer> {
    if (!store.available) throw new KeyStoreUnavailableError("Snapshots unavailable: refusing plaintext fallback", process.platform);
    const startedAt = timings && performance.now();
    try {
      return await store.getOrCreateKey();
    } catch (err) {
      if (err instanceof KeyStoreUnavailableError) throw err;
      throw new KeyStoreUnavailableError(`Snapshots unavailable: ${err instanceof Error ? err.message : String(err)}`, process.platform);
    } finally {
      if (timings) timings.storeKeyMs = (timings.storeKeyMs ?? 0) + (performance.now() - startedAt!);
    }
  }

  private staged(nonce: string): string {
    const file = `${nonce}.enc`;
    if (!STAGED_NAME.test(file)) throw new Error("Invalid snapshot invocation nonce");
    return join(this.baseDir, "staged", file);
  }

  private blobName(sessionId: string, nonce: string): string {
    return `${hash(sessionId)}-${hash(nonce)}.enc`;
  }

  private mappingName(sessionId: string, branchEntryId: string): string {
    return `${hash(sessionId)}-${hash(branchEntryId)}.enc`;
  }

  private portableStaged(nonce: string): string {
    const file = `${nonce}.enc`;
    if (!STAGED_NAME.test(file)) throw new Error("Invalid snapshot invocation nonce");
    return join(this.baseDir, "portable", "staged", file);
  }

  private portableBlobPath(sessionId: string, nonce: string): string {
    return join(this.baseDir, "portable", "blobs", this.blobName(sessionId, nonce));
  }

  private openBlob(bytes: Buffer, key: Buffer, sessionId: string, nonce: string): Buffer {
    if (bytes.subarray(0, DIGEST_BYTES).toString("hex") !== hash(sessionId)) throw new Error("Snapshot session mismatch");
    return openEncryptedGzip(bytes.subarray(DIGEST_BYTES), key, json(["snapshot-blob-v1", sessionId, nonce]));
  }

  private openPortableBlob(bytes: Buffer, key: Buffer, sessionId: string, nonce: string): Buffer {
    if (bytes.subarray(0, DIGEST_BYTES).toString("hex") !== hash(sessionId)) throw new Error("Snapshot session mismatch");
    return openEncryptedGzip(bytes.subarray(DIGEST_BYTES), key, json(["snapshot-portable-v1", sessionId, nonce]));
  }

  private async readPortableData(mapping: Mapping, key: Buffer): Promise<string | undefined> {
    const p = this.portableBlobPath(mapping.sessionId, mapping.blobNonce);
    try {
      const st = await stat(p);
      if (st.mtimeMs <= Date.now() - TTL_MS) return undefined;
      const bytes = await readFile(p);
      const bound = this.openPortableBlob(bytes, key, mapping.sessionId, mapping.blobNonce);
      if (bound.subarray(0, DIGEST_BYTES).toString("hex") !== mapping.blobMetadataHash) return undefined;
      return bound.subarray(DIGEST_BYTES).toString("utf8");
    } catch {
      return undefined;
    }
  }

  private async writeSealedSnapshot(
    path: string,
    payload: Uint8Array,
    key: Buffer,
    aad: string,
    timings?: SnapshotStoreTimings,
    prefix?: Buffer,
    precompressed = false,
  ): Promise<Buffer> {
    let compressed = payload;
    if (!precompressed) {
      const gzipStart = timings && performance.now();
      compressed = compressGzipLevel1(payload);
      if (timings) timings.storeGzipMs = (timings.storeGzipMs ?? 0) + (performance.now() - gzipStart!);
    }
    const writeStart = timings && performance.now();
    try {
      const sealed = sealEncryptedPrecompressedGzip(compressed, key, aad);
      const fileBytes = prefix ? Buffer.concat([prefix, sealed]) : sealed;
      await writePrivateFileAtomic(path, fileBytes, { sync: false });
      return fileBytes;
    } finally {
      if (timings) timings.storeEncryptWriteMs = (timings.storeEncryptWriteMs ?? 0) + (performance.now() - writeStart!);
    }
  }
  stageSnapshot(options: StageSnapshotOptions, timings?: SnapshotStoreTimings): Promise<void> {
    return this.serialize(async () => {
      const { sessionId, invocationNonce, metadata, snapshotBytes, precompressedBoundGzip, portableDataJson, dataOnly } = options;
      const key = await this.key(options.keyStore, timings);
      if (options.keyStore && options.keyStore !== this.keyStore && !key.equals(await this.key(undefined, timings))) {
        throw new Error("Staging and mapping must use the same snapshot key");
      }
      await ensurePrivateDir(this.baseDir);
      const mHashBuf = Buffer.from(metadataHash(metadata), "hex");
      const sessHashBuf = Buffer.from(hash(sessionId), "hex");

      if (dataOnly) {
        if (!portableDataJson) throw new Error("Refusing to stage empty data-only snapshot");
        const pPath = this.portableStaged(invocationNonce);
        if (await fileExists(pPath) || await fileExists(this.portableBlobPath(sessionId, invocationNonce))) {
          throw new Error("Snapshot invocation nonce already staged or committed");
        }
        await this.writeSealedSnapshot(pPath, Buffer.concat([mHashBuf, Buffer.from(portableDataJson, "utf8")]),
          key, json(["snapshot-portable-v1", sessionId, invocationNonce]), timings, sessHashBuf);
        await this.prune(key, pPath, timings);
        if (!await fileExists(pPath)) throw new Error("Staged snapshot exceeds retention limits");
        return;
      }

      const path = this.staged(invocationNonce);
      if (await fileExists(path) || await fileExists(join(this.baseDir, "blobs", this.blobName(sessionId, invocationNonce)))) {
        throw new Error("Snapshot invocation nonce already staged or committed");
      }
      if (precompressedBoundGzip) {
        if (precompressedBoundGzip.byteLength === 0) throw new Error("Refusing to stage empty snapshot payload");
      } else if (!snapshotBytes || snapshotBytes.byteLength === 0) {
        throw new Error("Refusing to stage empty snapshot payload");
      }
      const aad = json(["snapshot-blob-v1", sessionId, invocationNonce]);
      const fileBytes = await this.writeSealedSnapshot(path,
        precompressedBoundGzip ?? Buffer.concat([mHashBuf, snapshotBytes!]), key, aad, timings, sessHashBuf, Boolean(precompressedBoundGzip));
      if (portableDataJson) {
        try {
          const pPath = this.portableStaged(invocationNonce);
          await this.writeSealedSnapshot(pPath, Buffer.concat([mHashBuf, Buffer.from(portableDataJson, "utf8")]),
            key, json(["snapshot-portable-v1", sessionId, invocationNonce]), timings, sessHashBuf);
        } catch {
          // Optional sidecar must never block primary binary snapshot staging.
        }
      }
      await this.prune(key, path, timings);
      if (!await fileExists(path)) throw new Error("Staged snapshot exceeds retention limits");
      if (this.stagedReceipts.size >= 32) {
        const oldest = this.stagedReceipts.keys().next().value;
        if (oldest !== undefined) this.stagedReceipts.delete(oldest);
      }
      this.stagedReceipts.set(invocationNonce, {
        sessionId,
        keyDigest: createHash("sha256").update(key).digest("hex"),
        blobMetadataHash: metadataHash(metadata),
        blobSha256: createHash("sha256").update(fileBytes).digest("hex"),
      });
    }, true, timings);
  }

  commitSnapshotMapping(options: CommitSnapshotMappingOptions, timings?: SnapshotStoreTimings): Promise<void> {
    return this.serialize(async () => {
      const { sessionId, branchEntryId, invocationNonce, cleanReuseOfNonce, dataOnly, dataOnlyReason, sessionTreeEntries, ...metadata } = options;
      const key = await this.key(undefined, timings);
      const name = this.mappingName(sessionId, branchEntryId);
      const target = join(this.baseDir, "mappings", name);
      const mapping: Mapping = {
        ...metadata, sessionId, branchEntryId, invocationNonce, blobNonce: invocationNonce,
        blobMetadataHash: metadataHash(metadata), blobCreatedAt: 0, committedAt: Date.now(),
        ...(dataOnly ? { dataOnly: true, ...(dataOnlyReason ? { dataOnlyReason } : {}) } : {}),
      };
      let moved: { staged: string; blob: string } | undefined;
      let movedPortable: { staged: string; blob: string } | undefined;
      if (dataOnly) {
        const pStaged = this.portableStaged(invocationNonce);
        const pBlobDir = join(this.baseDir, "portable", "blobs");
        const pBlob = this.portableBlobPath(sessionId, invocationNonce);
        const pBytes = await readFile(pStaged);
        const bound = this.openPortableBlob(pBytes, key, sessionId, invocationNonce);
        if (bound.subarray(0, DIGEST_BYTES).toString("hex") !== mapping.blobMetadataHash) {
          throw new Error("Staged snapshot metadata does not match the mapping");
        }
        mapping.blobCreatedAt = (await stat(pStaged)).mtimeMs;
        if (mapping.blobCreatedAt <= Date.now() - STAGED_TTL_MS) throw new Error("Staged snapshot has expired");
        await ensurePrivateDir(pBlobDir);
        await rename(pStaged, pBlob);
        movedPortable = { staged: pStaged, blob: pBlob };
      } else if (cleanReuseOfNonce !== undefined) {
        if (invocationNonce === cleanReuseOfNonce) throw new Error("Reuse requires a fresh invocation nonce");
        const previous = (await this.readMappings(key, sessionId)).find((entry) =>
          entry.mapping.invocationNonce === cleanReuseOfNonce)?.mapping;
        if (!previous || previous.dataOnly || mismatch(previous, metadata) || json(previous.vars) !== json(metadata.vars) ||
            await this.blobExpired(previous)) {
          throw new Error("No compatible checkpoint for clean-cell reuse");
        }
        mapping.blobNonce = previous.blobNonce;
        mapping.blobMetadataHash = previous.blobMetadataHash;
        mapping.blobCreatedAt = previous.blobCreatedAt;
        await this.readBlob(previous, key);
      } else {
        const staged = this.staged(invocationNonce);
        const blobDir = join(this.baseDir, "blobs");
        const blob = join(blobDir, this.blobName(sessionId, invocationNonce));
        const stagedBytes = await readFile(staged);
        const receipt = this.stagedReceipts.get(invocationNonce);
        this.stagedReceipts.delete(invocationNonce);
        const receiptValid =
          receipt !== undefined &&
          receipt.sessionId === sessionId &&
          receipt.blobMetadataHash === mapping.blobMetadataHash &&
          receipt.keyDigest === createHash("sha256").update(key).digest("hex") &&
          receipt.blobSha256 === createHash("sha256").update(stagedBytes).digest("hex");
        if (!receiptValid) {
          const bound = this.openBlob(stagedBytes, key, sessionId, invocationNonce);
          if (bound.subarray(0, DIGEST_BYTES).toString("hex") !== mapping.blobMetadataHash) {
            throw new Error("Staged snapshot metadata does not match the mapping");
          }
        }
        mapping.blobCreatedAt = (await stat(staged)).mtimeMs;
        if (mapping.blobCreatedAt <= Date.now() - TTL_MS) throw new Error("Staged snapshot has expired");
        await ensurePrivateDir(blobDir);
        await rename(staged, blob);
        moved = { staged, blob };

        // Promote optional portable sidecar if staged alongside binary snapshot.
        const pStaged = this.portableStaged(invocationNonce);
        if (await fileExists(pStaged)) {
          try {
            const pBytes = await readFile(pStaged);
            const pBound = this.openPortableBlob(pBytes, key, sessionId, invocationNonce);
            if (pBound.subarray(0, DIGEST_BYTES).toString("hex") === mapping.blobMetadataHash) {
              const pBlobDir = join(this.baseDir, "portable", "blobs");
              const pBlob = this.portableBlobPath(sessionId, invocationNonce);
              await ensurePrivateDir(pBlobDir);
              await rename(pStaged, pBlob);
              movedPortable = { staged: pStaged, blob: pBlob };
            } else {
              await removeFile(pStaged);
            }
          } catch {
            await removeFile(pStaged);
          }
        }
      }
      try {
        await this.writeSealedSnapshot(target, Buffer.from(json(mapping)), key, json(["snapshot-mapping-v1", name]), timings);
      } catch (err) {
        if (moved) await rename(moved.blob, moved.staged);
        if (movedPortable) await rename(movedPortable.blob, movedPortable.staged).catch(() => {});
        throw err;
      }
      const preferred = dataOnly
        ? this.portableBlobPath(sessionId, mapping.blobNonce)
        : join(this.baseDir, "blobs", this.blobName(sessionId, mapping.blobNonce));
      await this.prune(key, preferred, timings, target, sessionId, sessionTreeEntries);
      if (!await fileExists(target)) throw new Error("Snapshot mapping exceeds retention limits");
    }, true, timings);
  }

  private async readMapping(name: string, key: Buffer): Promise<Mapping> {
    const raw = await readFile(join(this.baseDir, "mappings", name));
    return JSON.parse(openEncryptedGzip(raw, key, json(["snapshot-mapping-v1", name])).toString("utf8")) as Mapping;
  }

  private async readBlob(mapping: Mapping, key: Buffer): Promise<Buffer> {
    const bytes = await readFile(join(this.baseDir, "blobs", this.blobName(mapping.sessionId, mapping.blobNonce)));
    const bound = this.openBlob(bytes, key, mapping.sessionId, mapping.blobNonce);
    if (bound.subarray(0, DIGEST_BYTES).toString("hex") !== mapping.blobMetadataHash) {
      throw new Error("Snapshot metadata authentication failed");
    }
    return bound.subarray(DIGEST_BYTES);
  }

  private async blobExpired(mapping: Mapping): Promise<boolean> {
    if (Math.min(mapping.committedAt, mapping.blobCreatedAt) <= Date.now() - TTL_MS) return true;
    const path = join(this.baseDir, "blobs", this.blobName(mapping.sessionId, mapping.blobNonce));
    return (await stat(path)).mtimeMs <= Date.now() - TTL_MS;
  }

  findExactRestorableCheckpoint(options: ExactCheckpointOptions): Promise<ExactCheckpointResult> {
    return this.serialize(async () => {
      // Do not create baseDir or lock files on read-only probes when no snapshot store exists or keystore is unavailable.
      if (!(await fileExists(this.baseDir)) || !this.keyStore.available) {
        return this.findExactRestorableCheckpointLocked(options);
      }
      return withCrossProcessDirLock(this.baseDir, async () => this.findExactRestorableCheckpointLocked(options));
    }, false);
  }

  pinExactRestorableCheckpoint(options: ExactCheckpointOptions): Promise<PinnedExactCheckpoint | null> {
    return this.serialize(async () => {
      if (!(await fileExists(this.baseDir)) || !this.keyStore.available) {
        return null;
      }
      return withCrossProcessDirLock(this.baseDir, async () => this.pinExactRestorableCheckpointLocked(options));
    }, false);
  }

  private purgeEpochPath(): string {
    return join(this.baseDir, "purge-epoch");
  }

  private async readPurgeEpoch(): Promise<string> {
    try {
      return (await readFile(this.purgeEpochPath(), "utf8")).trim();
    } catch (err) {
      if (isMissing(err)) return "";
      throw err;
    }
  }

  private async bumpPurgeEpoch(): Promise<void> {
    const tmp = join(this.baseDir, `.tmp-purge-epoch-${randomBytes(8).toString("hex")}`);
    const fd = await open(tmp, "w", 0o600);
    try {
      await fd.writeFile(`${randomBytes(16).toString("hex")}\n`, "utf8");
    } finally {
      await fd.close().catch(() => {});
    }
    await rename(tmp, this.purgeEpochPath());
  }

  restorePinnedExactCheckpoint(
    pinned: PinnedExactCheckpoint,
    options: ExactCheckpointOptions,
  ): Promise<ExactCheckpointResult> {
    return this.serialize(async () => {
      const run = async (): Promise<ExactCheckpointResult> => {
        const internal = pinned as InternalPinnedExactCheckpoint;
        const mapping = internal._mapping;
        const fail = (reason: string, includeVars = true): ExactCheckpointResult => ({
          ok: false,
          reason,
          lostVarNames: includeVars && mapping ? mapping.vars.map((v) => v.name) : [],
        });
        if (!mapping || internal._released || !internal._blobHandle) {
          return fail("pinned_checkpoint_released");
        }
        const currentEpoch = await this.readPurgeEpoch();
        if (currentEpoch !== internal._purgeEpoch) {
          return fail("mapping_missing", false);
        }
        const { results, unpaired } = resolveBranchCodemodeResults(options.branchEntries);
        const latest = results.at(-1);
        if (unpaired) return fail("unpaired_codemode_call");
        if (!latest) return fail("no_codemode_result");
        if (
          options.sessionId !== mapping.sessionId ||
          latest.entryId !== mapping.branchEntryId ||
          latest.toolCallId !== mapping.cellCallId
        ) {
          return fail("mapping_identity_mismatch");
        }
        const changed = mismatch(mapping, {
          fingerprints: options.expectedFingerprints,
          rewriterHash: options.expectedRewriterHash,
          branchHelpersHash: options.expectedBranchHelpersHash,
          personalLibHash: options.expectedPersonalLibHash,
          trustContext: options.expectedTrustContext,
        });
        if (changed) return fail(`${changed}_mismatch`);
        let key: Buffer;
        try {
          key = await this.key();
        } catch {
          return fail("key_store_unavailable");
        }
        try {
          const now = Date.now();
          const st = await internal._blobHandle.stat();
          if (Math.min(mapping.committedAt, mapping.blobCreatedAt, st.mtimeMs) <= now - TTL_MS) {
            return fail("checkpoint_expired");
          }
          const bytes = await readAllFromHandle(internal._blobHandle);
          const bound = this.openBlob(bytes, key, mapping.sessionId, mapping.blobNonce);
          if (bound.subarray(0, DIGEST_BYTES).toString("hex") !== mapping.blobMetadataHash) {
            return fail("blob_authentication_failed");
          }
          return {
            ok: true,
            snapshotBytes: bound.subarray(DIGEST_BYTES),
            vars: mapping.vars,
            branchEntryId: mapping.branchEntryId,
            invocationNonce: mapping.invocationNonce,
            memoryStats: mapping.memoryStats,
          };
        } catch (err) {
          return fail(isMissing(err) ? "blob_missing" : "blob_authentication_failed");
        }
      };
      if (!(await fileExists(this.baseDir))) return run();
      return withCrossProcessDirLock(this.baseDir, run);
    }, false);
  }

  private async pinExactRestorableCheckpointLocked(options: ExactCheckpointOptions): Promise<PinnedExactCheckpoint | null> {
    const { branchEntries, sessionId } = options;
    const { results, unpaired } = resolveBranchCodemodeResults(branchEntries);
    const latest = results.at(-1);
    if (unpaired || !latest) return null;
    let key: Buffer;
    try {
      key = await this.key();
    } catch {
      return null;
    }
    let mapping: Mapping;
    try {
      mapping = await this.readMapping(this.mappingName(sessionId, latest.entryId), key);
    } catch {
      return null;
    }
    if (
      mapping.sessionId !== sessionId ||
      mapping.cellCallId !== latest.toolCallId ||
      mapping.branchEntryId !== latest.entryId ||
      mapping.dataOnly
    ) {
      return null;
    }
    const changed = mismatch(mapping, {
      fingerprints: options.expectedFingerprints,
      rewriterHash: options.expectedRewriterHash,
      branchHelpersHash: options.expectedBranchHelpersHash,
      personalLibHash: options.expectedPersonalLibHash,
      trustContext: options.expectedTrustContext,
    });
    if (changed) return null;
    const cut = Date.now() - TTL_MS;
    if (Math.min(mapping.committedAt, mapping.blobCreatedAt) <= cut) return null;
    const blobPath = join(this.baseDir, "blobs", this.blobName(mapping.sessionId, mapping.blobNonce));
    let blobHandle: FileHandle | null = null;
    try {
      blobHandle = await open(blobPath, "r");
      const blobStat = await blobHandle.stat();
      if (blobStat.mtimeMs <= cut) {
        await blobHandle.close().catch(() => {});
        return null;
      }
      const bytes = await readAllFromHandle(blobHandle);
      const bound = this.openBlob(bytes, key, mapping.sessionId, mapping.blobNonce);
      if (bound.subarray(0, DIGEST_BYTES).toString("hex") !== mapping.blobMetadataHash) {
        await blobHandle.close().catch(() => {});
        return null;
      }
      const purgeEpoch = await this.readPurgeEpoch();
      const pinned: InternalPinnedExactCheckpoint = {
        _mapping: mapping,
        _purgeEpoch: purgeEpoch,
        _blobHandle: blobHandle,
        _released: false,
        async release() {
          if (pinned._released) return;
          pinned._released = true;
          const bh = pinned._blobHandle;
          pinned._blobHandle = null;
          if (bh) await bh.close().catch(() => {});
        },
      };
      return pinned;
    } catch {
      if (blobHandle) await blobHandle.close().catch(() => {});
      return null;
    }
  }

  private async findExactRestorableCheckpointLocked(options: ExactCheckpointOptions): Promise<ExactCheckpointResult> {
      const { branchEntries, sessionId } = options;
      const { results, unpaired } = resolveBranchCodemodeResults(branchEntries);
      const fail = (reason: string, vars: readonly VarSummary[] = []): ExactCheckpointResult => ({
        ok: false, reason: unpaired ? "unpaired_codemode_call" : reason, lostVarNames: vars.map((v) => v.name),
      });
      const latest = results.at(-1);
      if (!latest) return fail("no_codemode_result");
      let key: Buffer;
      try { key = await this.key(); } catch { return fail("key_store_unavailable"); }

      let reason = "mapping_missing";
      for (let i = results.length - 1; i >= 0; --i) {
        const entry = results[i]!;
        let mapping: Mapping;
        try {
          mapping = await this.readMapping(this.mappingName(sessionId, entry.entryId), key);
        } catch (err) {
          if (entry === latest && !isMissing(err)) reason = "mapping_authentication_failed";
          if (entry.vmCleared) return fail(reason, []);
          continue;
        }
        if (mapping.sessionId !== sessionId || mapping.cellCallId !== entry.toolCallId || mapping.branchEntryId !== entry.entryId) {
          if (entry === latest) reason = "mapping_identity_mismatch";
          continue;
        }
        if (entry !== latest || unpaired) return fail(reason, mapping.vars);
        const trustMatches = json(mapping.trustContext) === json(options.expectedTrustContext);
        if (!trustMatches) return fail("trustContext_mismatch", mapping.vars);
        if (mapping.dataOnly) {
          if (Math.min(mapping.committedAt, mapping.blobCreatedAt) <= Date.now() - TTL_MS) {
            return fail("checkpoint_expired", mapping.vars);
          }
          const payloadJson = await this.readPortableData(mapping, key);
          return {
            ok: false,
            reason: mapping.dataOnlyReason ?? "memory_hard_cap",
            lostVarNames: mapping.vars.map((v) => v.name),
            ...(payloadJson
              ? { portableFallback: { payloadJson, branchEntryId: mapping.branchEntryId, invocationNonce: mapping.invocationNonce } }
              : {}),
          };
        }
        const changed = mismatch(mapping, {
          fingerprints: options.expectedFingerprints, rewriterHash: options.expectedRewriterHash,
          branchHelpersHash: options.expectedBranchHelpersHash, personalLibHash: options.expectedPersonalLibHash,
          trustContext: options.expectedTrustContext,
        });
        if (changed) {
          const expired = Math.min(mapping.committedAt, mapping.blobCreatedAt) <= Date.now() - TTL_MS;
          const payloadJson = expired ? undefined : await this.readPortableData(mapping, key);
          return {
            ok: false,
            reason: `${changed}_mismatch`,
            lostVarNames: mapping.vars.map((v) => v.name),
            ...(payloadJson
              ? { portableFallback: { payloadJson, branchEntryId: mapping.branchEntryId, invocationNonce: mapping.invocationNonce } }
              : {}),
          };
        }
        try {
          if (await this.blobExpired(mapping)) return fail("checkpoint_expired", mapping.vars);
          const snapshotBytes = await this.readBlob(mapping, key);
          const portableDataJson = await this.readPortableData(mapping, key);
          return { ok: true, snapshotBytes, vars: mapping.vars, branchEntryId: mapping.branchEntryId,
            invocationNonce: mapping.invocationNonce, memoryStats: mapping.memoryStats,
            ...(portableDataJson ? { portableDataJson } : {}) };
        } catch (err) {
          return fail(isMissing(err) ? "blob_missing" : "blob_authentication_failed", mapping.vars);
        }
      }
      return fail(reason);
  }

  private async files(dir: string, patternOverride?: RegExp) {
    const entries = await readdir(join(this.baseDir, dir), { withFileTypes: true }).catch((err: unknown) => {
      if (isMissing(err)) return [];
      throw err;
    });
    const pattern = patternOverride ?? (dir === "staged" || dir === join("portable", "staged") ? STAGED_NAME : COMMITTED_NAME);
    return (await Promise.all(entries.filter((entry) => entry.isFile() && pattern.test(entry.name)).map(async (entry) => {
      const path = join(this.baseDir, dir, entry.name);
      const stats = await stat(path).catch((err: unknown) => { if (!isMissing(err)) throw err; });
      return stats && { name: entry.name, path, ino: stats.ino, ctime: stats.ctimeMs, mtime: stats.mtimeMs, size: stats.size, dir };
    }))).filter((file) => file !== undefined);
  }

  private async readMappings(key: Buffer, sessionId?: string) {
    const all = await this.files("mappings");
    const keyDigest = createHash("sha256").update(key).digest("hex");
    if (sessionId === undefined) {
      const liveNames = new Set(all.map((f) => f.name));
      for (const cachedName of this.mappingCache.keys()) {
        if (!liveNames.has(cachedName)) this.mappingCache.delete(cachedName);
      }
    }
    const filtered = sessionId !== undefined
      ? all.filter((file) => file.name.startsWith(`${hash(sessionId)}-`))
      : all;
    const loaded = await Promise.all(
      filtered.map(async (file) => {
        const cached = this.mappingCache.get(file.name);
        if (
          cached &&
          cached.ino === file.ino &&
          cached.ctime === file.ctime &&
          cached.mtime === file.mtime &&
          cached.size === file.size &&
          cached.keyDigest === keyDigest
        ) {
          return { file, mapping: cached.mapping };
        }
        try {
          const mapping = await this.readMapping(file.name, key);
          if (file.name === this.mappingName(mapping.sessionId, mapping.branchEntryId)) {
            this.mappingCache.set(file.name, { ino: file.ino, ctime: file.ctime, mtime: file.mtime, size: file.size, keyDigest, mapping });
            return { file, mapping };
          }
        } catch {
          this.mappingCache.delete(file.name);
          // An unauthenticated record is not a retention root.
        }
        return undefined;
      }),
    );
    return loaded.filter((item): item is NonNullable<typeof item> => item !== undefined);
  }

  private async prune(
    key: Buffer,
    preferredImage: string,
    timings?: SnapshotStoreTimings,
    preferredMapping?: string,
    activeSessionId?: string,
    sessionTreeEntries?: readonly SessionTreeEntryLike[],
  ): Promise<void> {
    const startedAt = timings && performance.now();
    const now = Date.now();
    const cut = now - TTL_MS;
    const stagedCut = now - STAGED_TTL_MS;
    const mappings = await this.readMappings(key);
    const liveMappings = mappings.filter(({ mapping }) => Math.min(mapping.committedAt, mapping.blobCreatedAt) > cut);
    const referencedBinary = new Set(liveMappings.filter(({ mapping }) => !mapping.dataOnly)
      .map(({ mapping }) => this.blobName(mapping.sessionId, mapping.blobNonce)));
    const referencedDataOnly = new Set(liveMappings.filter(({ mapping }) => mapping.dataOnly)
      .map(({ mapping }) => this.blobName(mapping.sessionId, mapping.blobNonce)));
    const [staged, blobs, records, pStaged, pBlobs, stagedTemps, pStagedTemps, mappingTemps] = await Promise.all([
      this.files("staged"),
      this.files("blobs"),
      this.files("mappings"),
      this.files(join("portable", "staged")),
      this.files(join("portable", "blobs")),
      this.files("staged", TEMP_NAME),
      this.files(join("portable", "staged"), TEMP_NAME),
      this.files("mappings", TEMP_NAME),
    ]);
    const dataOnlyBlobs = pBlobs.filter((f) => referencedDataOnly.has(f.name));
    const sidecarBlobs = pBlobs.filter((f) => !referencedDataOnly.has(f.name));
    // Identify latest mapped image per Pi tree leaf for the active session so internal-node
    // snapshots cannot evict active leaf checkpoints under the per-session image cap (SPEC §3.3.5).
    const leafLatestBlobs = new Set<string>();
    if (activeSessionId && sessionTreeEntries && sessionTreeEntries.length > 0) {
      const mappingByEntryId = new Map<string, Mapping>();
      for (const { mapping } of liveMappings) {
        if (mapping.sessionId === activeSessionId) {
          mappingByEntryId.set(mapping.branchEntryId, mapping);
        }
      }
      if (mappingByEntryId.size > 0) {
        const entryById = new Map<string, SessionTreeEntryLike>();
        const parentIds = new Set<string>();
        for (const e of sessionTreeEntries) {
          if (!e?.id) continue;
          entryById.set(e.id, e);
          if (typeof e.parentId === "string" && e.parentId) parentIds.add(e.parentId);
        }
        for (const e of sessionTreeEntries) {
          if (!e?.id || parentIds.has(e.id)) continue;
          let curId: string | null | undefined = e.id;
          const visited = new Set<string>();
          while (curId && !visited.has(curId)) {
            visited.add(curId);
            const m = mappingByEntryId.get(curId);
            if (m) {
              leafLatestBlobs.add(this.blobName(m.sessionId, m.blobNonce));
              break;
            }
            curId = entryById.get(curId)?.parentId;
          }
        }
      }
    }
    const images = [...staged, ...pStaged, ...blobs, ...dataOnlyBlobs].sort((a, b) =>
      Number(b.path === preferredImage) - Number(a.path === preferredImage) ||
      Number(leafLatestBlobs.has(b.name)) - Number(leafLatestBlobs.has(a.name)) ||
      b.mtime - a.mtime);
    const keptBinaryBlobs = new Map<string, number>();
    const keptDataOnlyBlobs = new Map<string, number>();
    const keptMappings = new Map(mappings.map(({ file, mapping }) => [file.name, mapping]));
    const sessions = new Map<string, number>();
    let size = 0;
    // Allocate space for actual heap/data-only images first. Aliases do not count toward the per-session image cap.
    for (const file of images) {
      const isStaged = file.dir === "staged" || file.dir === join("portable", "staged");
      const isBinaryBlob = file.dir === "blobs";
      const isDataOnlyBlob = file.dir === join("portable", "blobs");
      const session = file.name.slice(0, 64);
      const count = sessions.get(session) ?? 0;
      const expired = isStaged ? file.mtime <= stagedCut : file.mtime <= cut;
      const unreferenced = (isBinaryBlob && !referencedBinary.has(file.name)) || (isDataOnlyBlob && !referencedDataOnly.has(file.name));
      if (expired || size + file.size > GLOBAL_CAP_BYTES ||
          (!isStaged && (unreferenced || count >= MAX_PER_SESSION))) {
        await removeFile(file.path);
      } else {
        size += file.size;
        if (isBinaryBlob) {
          keptBinaryBlobs.set(file.name, file.size);
          sessions.set(session, count + 1);
        } else if (isDataOnlyBlob) {
          keptDataOnlyBlobs.set(file.name, file.size);
          sessions.set(session, count + 1);
        }
      }
    }
    const mappedBinary = new Set<string>();
    const mappedDataOnly = new Set<string>();
    for (const file of records.sort((a, b) =>
      Number(b.path === preferredMapping) - Number(a.path === preferredMapping) || b.mtime - a.mtime)) {
      const mapping = keptMappings.get(file.name);
      const blob = mapping && this.blobName(mapping.sessionId, mapping.blobNonce);
      const hasBacking = mapping && blob && (mapping.dataOnly ? keptDataOnlyBlobs.has(blob) : keptBinaryBlobs.has(blob));
      if (!mapping || Math.min(mapping.committedAt, mapping.blobCreatedAt) <= cut || !hasBacking || size + file.size > GLOBAL_CAP_BYTES) {
        await removeFile(file.path);
      } else {
        size += file.size;
        if (mapping.dataOnly) mappedDataOnly.add(blob!);
        else mappedBinary.add(blob!);
      }
    }
    for (const [blob, blobSize] of keptBinaryBlobs) {
      if (!mappedBinary.has(blob)) {
        await removeFile(join(this.baseDir, "blobs", blob));
        size = Math.max(0, size - blobSize);
      }
    }
    for (const [blob, blobSize] of keptDataOnlyBlobs) {
      if (!mappedDataOnly.has(blob)) {
        await removeFile(join(this.baseDir, "portable", "blobs", blob));
        size = Math.max(0, size - blobSize);
      }
    }
    // Keep portable sidecars only while their owning binary blob is retained and within global cap.
    for (const file of sidecarBlobs) {
      if (!mappedBinary.has(file.name) || file.mtime <= cut || size + file.size > GLOBAL_CAP_BYTES) {
        await removeFile(file.path);
      } else {
        size += file.size;
      }
    }
    // Allocate any remaining global quota to unexpired writer temp files (.tmp-*) across all atomic-write dirs.
    for (const file of [...stagedTemps, ...pStagedTemps, ...mappingTemps].sort((a, b) => b.mtime - a.mtime)) {
      if (file.mtime <= stagedCut || size + file.size > GLOBAL_CAP_BYTES) {
        await removeFile(file.path);
      } else {
        size += file.size;
      }
    }
    if (timings) timings.storePruneMs = performance.now() - startedAt!;
  }

  private async allDirFiles(dir: string): Promise<string[]> {
    const fullDir = join(this.baseDir, dir);
    const entries = await readdir(fullDir, { withFileTypes: true }).catch((err: unknown) => {
      if (isMissing(err)) return [];
      throw err;
    });
    return entries.filter((entry) => entry.isFile()).map((entry) => join(fullDir, entry.name));
  }

  purgeAll(): Promise<void> {
    return this.serialize(async () => {
      for (const dir of ["staged", "blobs", "mappings", join("portable", "staged"), join("portable", "blobs")]) {
        for (const filePath of await this.allDirFiles(dir)) await removeFile(filePath);
      }
      await this.bumpPurgeEpoch();
    });
  }

  purgeSession(sessionId: string): Promise<void> {
    return this.serialize(async () => {
      const session = hash(sessionId);
      for (const dir of ["blobs", "mappings", join("portable", "blobs")]) {
        for (const file of await this.files(dir)) {
          if (file.name.startsWith(`${session}-`)) await removeFile(file.path);
        }
      }
      for (const stagedDir of ["staged", join("portable", "staged")]) {
        for (const filePath of await this.allDirFiles(stagedDir)) {
          // Only a session hash is stored outside the authenticated envelope, for keyless purging.
          // Scanning all files (including interrupted `.tmp-*` atomic writes) prevents leaked temp files.
          const handle = await open(filePath, "r").catch((err: unknown) => {
            if (isMissing(err)) return undefined;
            throw err;
          });
          if (!handle) continue;
          try {
            const prefix = Buffer.alloc(DIGEST_BYTES);
            const { bytesRead } = await handle.read(prefix, 0, DIGEST_BYTES, 0);
            if (bytesRead === DIGEST_BYTES && prefix.toString("hex") === session) await removeFile(filePath);
          } finally {
            await handle.close();
          }
        }
      }
    });
  }
}
