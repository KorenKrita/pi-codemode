import { createHash } from "node:crypto";
import { open, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ensurePrivateDir, KeyStoreUnavailableError, openEncryptedGzip, sealEncryptedGzip,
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

export interface StageSnapshotOptions {
  sessionId: string;
  invocationNonce: string;
  snapshotBytes?: Uint8Array;
  precompressedBoundGzip?: Uint8Array;
  metadata: SnapshotMetadata;
  keyStore?: KeyStore;
}

export interface CommitSnapshotMappingOptions extends SnapshotMetadata {
  sessionId: string;
  branchEntryId: string;
  invocationNonce: string;
  cleanReuseOfNonce?: string;
}

export type BranchMessageRef =
  | { role: "assistant"; entryId: string; toolCalls: readonly { toolCallId: string; name: string }[] }
  | { role: "toolResult"; entryId: string; toolCallId: string };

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

export type ExactCheckpointResult =
  | { ok: true; snapshotBytes: Uint8Array; vars: readonly VarSummary[]; branchEntryId: string; invocationNonce: string; memoryStats: VmMemoryStats }
  | { ok: false; reason: string; lostVarNames: string[] };

interface Mapping extends SnapshotMetadata {
  sessionId: string;
  cellCallId: string;
  branchEntryId: string;
  invocationNonce: string;
  blobNonce: string;
  blobMetadataHash: string;
  blobCreatedAt: number;
  committedAt: number;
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

  private serialize<T>(operation: () => Promise<T>, crossProcess = true): Promise<T> {
    const run = crossProcess
      ? () => withCrossProcessDirLock(this.baseDir, operation)
      : operation;
    const next = this.pending.then(run);
    this.pending = next.catch(() => {});
    return next;
  }

  private async key(store = this.keyStore): Promise<Buffer> {
    if (!store.available) throw new KeyStoreUnavailableError("Snapshots unavailable: refusing plaintext fallback", process.platform);
    try {
      return await store.getOrCreateKey();
    } catch (err) {
      if (err instanceof KeyStoreUnavailableError) throw err;
      throw new KeyStoreUnavailableError(`Snapshots unavailable: ${err instanceof Error ? err.message : String(err)}`, process.platform);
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

  private openBlob(bytes: Buffer, key: Buffer, sessionId: string, nonce: string): Buffer {
    if (bytes.subarray(0, DIGEST_BYTES).toString("hex") !== hash(sessionId)) throw new Error("Snapshot session mismatch");
    return openEncryptedGzip(bytes.subarray(DIGEST_BYTES), key, json(["snapshot-blob-v1", sessionId, nonce]));
  }

  stageSnapshot(options: StageSnapshotOptions): Promise<void> {
    return this.serialize(async () => {
      const { sessionId, invocationNonce, metadata, snapshotBytes, precompressedBoundGzip } = options;
      const key = await this.key(options.keyStore);
      if (options.keyStore && options.keyStore !== this.keyStore && !key.equals(await this.key())) {
        throw new Error("Staging and mapping must use the same snapshot key");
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
      const sealed = precompressedBoundGzip
        ? sealEncryptedPrecompressedGzip(precompressedBoundGzip, key, aad)
        : sealEncryptedGzip(Buffer.concat([Buffer.from(metadataHash(metadata), "hex"), snapshotBytes!]), key, aad);
      const fileBytes = Buffer.concat([Buffer.from(hash(sessionId), "hex"), sealed]);
      await ensurePrivateDir(this.baseDir);
      await writePrivateFileAtomic(path, fileBytes, { sync: false });
      await this.prune(key, path);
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
    });
  }

  commitSnapshotMapping(options: CommitSnapshotMappingOptions): Promise<void> {
    return this.serialize(async () => {
      const { sessionId, branchEntryId, invocationNonce, cleanReuseOfNonce, ...metadata } = options;
      const key = await this.key();
      const name = this.mappingName(sessionId, branchEntryId);
      const target = join(this.baseDir, "mappings", name);
      const mapping: Mapping = {
        ...metadata, sessionId, branchEntryId, invocationNonce, blobNonce: invocationNonce,
        blobMetadataHash: metadataHash(metadata), blobCreatedAt: 0, committedAt: Date.now(),
      };
      let moved: { staged: string; blob: string } | undefined;
      if (cleanReuseOfNonce !== undefined) {
        if (invocationNonce === cleanReuseOfNonce) throw new Error("Reuse requires a fresh invocation nonce");
        const previous = (await this.readMappings(key, sessionId)).find((entry) =>
          entry.mapping.invocationNonce === cleanReuseOfNonce)?.mapping;
        if (!previous || mismatch(previous, metadata) || json(previous.vars) !== json(metadata.vars) ||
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
      }
      try {
        await writePrivateFileAtomic(
          target,
          sealEncryptedGzip(Buffer.from(json(mapping)), key, json(["snapshot-mapping-v1", name])),
          { sync: false },
        );
      } catch (err) {
        if (moved) await rename(moved.blob, moved.staged);
        throw err;
      }
      await this.prune(key, join(this.baseDir, "blobs", this.blobName(sessionId, mapping.blobNonce)), target);
      if (!await fileExists(target)) throw new Error("Snapshot mapping exceeds retention limits");
    });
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

  private async findExactRestorableCheckpointLocked(options: ExactCheckpointOptions): Promise<ExactCheckpointResult> {
      const { branchEntries, sessionId } = options;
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
      const unpaired = waiting.size > 0 || ambiguous;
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
          continue;
        }
        if (mapping.sessionId !== sessionId || mapping.cellCallId !== entry.toolCallId || mapping.branchEntryId !== entry.entryId) {
          if (entry === latest) reason = "mapping_identity_mismatch";
          continue;
        }
        if (entry !== latest || unpaired) return fail(reason, mapping.vars);
        const changed = mismatch(mapping, {
          fingerprints: options.expectedFingerprints, rewriterHash: options.expectedRewriterHash,
          branchHelpersHash: options.expectedBranchHelpersHash, personalLibHash: options.expectedPersonalLibHash,
          trustContext: options.expectedTrustContext,
        });
        if (changed) return fail(`${changed}_mismatch`, mapping.vars);
        try {
          if (await this.blobExpired(mapping)) return fail("checkpoint_expired", mapping.vars);
          const snapshotBytes = await this.readBlob(mapping, key);
          return { ok: true, snapshotBytes, vars: mapping.vars, branchEntryId: mapping.branchEntryId,
            invocationNonce: mapping.invocationNonce, memoryStats: mapping.memoryStats };
        } catch (err) {
          return fail(isMissing(err) ? "blob_missing" : "blob_authentication_failed", mapping.vars);
        }
      }
      return fail(reason);
  }

  private async files(dir: string) {
    const entries = await readdir(join(this.baseDir, dir), { withFileTypes: true }).catch((err: unknown) => {
      if (isMissing(err)) return [];
      throw err;
    });
    const pattern = dir === "staged" ? STAGED_NAME : COMMITTED_NAME;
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

  private async prune(key: Buffer, preferredImage: string, preferredMapping?: string): Promise<void> {
    const now = Date.now();
    const cut = now - TTL_MS;
    const stagedCut = now - STAGED_TTL_MS;
    const mappings = await this.readMappings(key);
    const referenced = new Set(mappings.filter(({ mapping }) => Math.min(mapping.committedAt, mapping.blobCreatedAt) > cut)
      .map(({ mapping }) => this.blobName(mapping.sessionId, mapping.blobNonce)));
    const [staged, blobs, records] = await Promise.all([this.files("staged"), this.files("blobs"), this.files("mappings")]);
    const images = [...staged, ...blobs].sort((a, b) =>
      Number(b.path === preferredImage) - Number(a.path === preferredImage) || b.mtime - a.mtime);
    const keptBlobs = new Set<string>();
    const keptMappings = new Map(mappings.map(({ file, mapping }) => [file.name, mapping]));
    const sessions = new Map<string, number>();
    let size = 0;
    // Allocate space for actual heap images first. Aliases do not count toward the per-session image cap.
    for (const file of images) {
      const session = file.name.slice(0, 64);
      const count = sessions.get(session) ?? 0;
      const expired = file.dir === "staged" ? file.mtime <= stagedCut : file.mtime <= cut;
      if (expired || size + file.size > GLOBAL_CAP_BYTES ||
          (file.dir === "blobs" && (!referenced.has(file.name) || count >= MAX_PER_SESSION))) {
        await removeFile(file.path);
      } else {
        size += file.size;
        if (file.dir === "blobs") {
          keptBlobs.add(file.name);
          sessions.set(session, count + 1);
        }
      }
    }
    const mappedBlobs = new Set<string>();
    for (const file of records.sort((a, b) =>
      Number(b.path === preferredMapping) - Number(a.path === preferredMapping) || b.mtime - a.mtime)) {
      const mapping = keptMappings.get(file.name);
      const blob = mapping && this.blobName(mapping.sessionId, mapping.blobNonce);
      if (!mapping || Math.min(mapping.committedAt, mapping.blobCreatedAt) <= cut || !blob || !keptBlobs.has(blob) || size + file.size > GLOBAL_CAP_BYTES) {
        await removeFile(file.path);
      } else {
        size += file.size;
        mappedBlobs.add(blob);
      }
    }
    for (const blob of keptBlobs) {
      if (!mappedBlobs.has(blob)) await removeFile(join(this.baseDir, "blobs", blob));
    }
  }

  purgeAll(): Promise<void> {
    return this.serialize(async () => {
      for (const dir of ["staged", "blobs", "mappings"]) {
        for (const file of await this.files(dir)) await removeFile(file.path);
      }
    });
  }

  purgeSession(sessionId: string): Promise<void> {
    return this.serialize(async () => {
      const session = hash(sessionId);
      for (const dir of ["blobs", "mappings"]) {
        for (const file of await this.files(dir)) {
          if (file.name.startsWith(`${session}-`)) await removeFile(file.path);
        }
      }
      for (const file of await this.files("staged")) {
        // Only a session hash is stored outside the authenticated envelope, for keyless purging.
        const handle = await open(file.path, "r");
        try {
          const prefix = Buffer.alloc(DIGEST_BYTES);
          await handle.read(prefix, 0, DIGEST_BYTES, 0);
          if (prefix.toString("hex") === session) await removeFile(file.path);
        } finally {
          await handle.close();
        }
      }
    });
  }
}
