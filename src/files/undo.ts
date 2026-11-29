import { randomBytes, randomUUID } from "node:crypto";
import { access, constants as fsConstants, link, readdir, readFile, readlink, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import {
  KeyStoreUnavailableError,
  createSystemKeyStore,
  ensurePrivateDir,
  openEncryptedGzip,
  sealEncryptedGzip,
  writePrivateFileAtomic,
  type KeyStore,
} from "../crypto/index.ts";
import { resolvePathSymlinkSafe } from "./queue.ts";
import { ABSENT_PREIMAGE, computeContentHash } from "./write-if.ts";

export async function resolveUndoTargetPath(absPath: string, depth = 0): Promise<string> {
  if (depth > 40) return absPath;
  try {
    return await realpath(absPath);
  } catch {
    // Walk path components left-to-right expanding intermediate symlinks BEFORE
    // applying '..' so dangling paths like L -> X/../a (where X -> sub/deep)
    // resolve to sub/a instead of lexically collapsing X/.. to a.
    const parsed = parse(absPath);
    let cur = parsed.root || sep;
    const rest = absPath.slice(cur.length);
    const queue = rest.split(/[\\/]+/).filter((seg) => seg.length > 0);
    let linkHops = depth;
    while (queue.length > 0) {
      const seg = queue.shift()!;
      if (seg === ".") continue;
      if (seg === "..") {
        cur = dirname(cur);
        continue;
      }
      const next = join(cur, seg);
      try {
        const linkTarget = await readlink(next);
        linkHops += 1;
        if (linkHops > 40) return next;
        if (isAbsolute(linkTarget)) {
          const linkParsed = parse(linkTarget);
          cur = linkParsed.root || sep;
          const linkSegs = linkTarget.slice(cur.length).split(/[\\/]+/).filter((s) => s.length > 0);
          queue.unshift(...linkSegs);
        } else {
          const linkSegs = linkTarget.split(/[\\/]+/).filter((s) => s.length > 0);
          queue.unshift(...linkSegs);
        }
      } catch {
        try {
          cur = await realpath(next);
        } catch {
          cur = next;
        }
      }
    }
    return cur;
  }
}
const MAX_ENTRIES = 100;
const MAX_BYTES = 50 * 1024 * 1024;
const DISK_ENTRY = /^[0-9a-f-]{36}\.undo$/;
const DISK_HISTORY_FILE = /^[0-9a-f-]{36}\.undo(?:\.pending|\.evicted)?$/;

export type UndoOp = "write" | "write_bytes" | "edit" | "modify";

export interface UndoMutation {
  branchId: string;
  toolCallId?: string;
  filePath: string;
  targetPath?: string;
  preHash: string;
  postHash: string;
  preBytes: Buffer | null;
  op?: UndoOp;
  createdAt?: string;
}

export interface UndoEntry extends Omit<UndoMutation, "preBytes"> {
  id: string;
  byteLength: number;
}

export interface UndoTarget {
  filePath: string;
  expectedHash: string;
  targetBytes: Buffer | null;
  targetHash: string;
  undoEntryIds: string[];
}

interface UndoTokenRequest {
  token: string;
  sessionId: string;
  filePath: string;
}

export class UndoTokenVault {
  private readonly tokens = new Map<string, { sessionId: string; target: UndoTarget }>();

  issue(sessionId: string, target: UndoTarget): string {
    const token = randomBytes(32).toString("hex");
    this.tokens.set(token, {
      sessionId,
      target: {
        ...target,
        filePath: resolve(target.filePath),
        targetBytes: target.targetBytes === null ? null : Buffer.from(target.targetBytes),
        undoEntryIds: [...target.undoEntryIds],
      },
    });
    return token;
  }

  consumeUndoToken({ token, sessionId, filePath }: UndoTokenRequest): UndoTarget {
    const entry = this.tokens.get(token);
    if (!entry || entry.sessionId !== sessionId || entry.target.filePath !== resolve(filePath)) {
      throw new Error("Invalid or expired undo token for this session and file");
    }
    this.tokens.delete(token);
    return entry.target;
  }

  revokeEntries(ids: ReadonlySet<string>): void {
    for (const [token, { target }] of this.tokens) {
      if (target.undoEntryIds.some((id) => ids.has(id))) this.tokens.delete(token);
    }
  }
}

export type UndoStoreOptions =
  | { storageMode?: "memory"; purgeDirectory?: string }
  | { storageMode: "encrypted-disk"; directory: string; keyStore?: KeyStore };

type DiskMetadata = UndoEntry & { sequence: number };
type StoredEntry = { meta: DiskMetadata; preBytes?: Buffer | null };

export class UndoStore {
  private readonly entries = new Map<string, StoredEntry>();
  private readonly vault = new UndoTokenVault();
  private readonly disk?: { directory: string; keyStore: KeyStore };
  // A memory store touches prior on-disk history only on an explicit session purge.
  private readonly purgeDirectory?: string;
  private key?: Buffer;
  private tail = Promise.resolve();
  private nextSequence = 0;
  private totalBytes = 0;

  constructor(options: UndoStoreOptions = {}) {
    if (options.storageMode === "encrypted-disk") {
      const keyStore = options.keyStore ?? createSystemKeyStore();
      if (!keyStore.available) {
        throw new KeyStoreUnavailableError("Encrypted undo requires a verified key store", process.platform);
      }
      this.disk = { directory: resolve(options.directory), keyStore };
      this.purgeDirectory = this.disk.directory;
    } else if (options.purgeDirectory) {
      this.purgeDirectory = resolve(options.purgeDirectory);
    }
  }

  assertCanRecord(preBytes: Buffer | Uint8Array | null): void {
    const byteLength = preBytes?.byteLength ?? 0;
    if (byteLength > MAX_BYTES) {
      throw new Error("Undo preimage exceeds the 50 MiB quota");
    }
  }

  async assertCanRecordAsync(preBytes: Buffer | Uint8Array | null): Promise<void> {
    this.assertCanRecord(preBytes);
    if (this.disk) {
      await ensurePrivateDir(this.disk.directory);
      await access(this.disk.directory, fsConstants.W_OK);
      if (!this.key) {
        await this.run(() => undefined);
      }
    }
  }

  async isTokenChainCurrent(opts: {
    undoEntryIds: readonly string[];
    filePath: string;
    branchId: string;
    branchAncestorIds?: ReadonlySet<string>;
    branchFilter?: (meta: { branchId: string; toolCallId?: string }) => boolean;
  }): Promise<boolean> {
    const filePath = await resolvePathSymlinkSafe(opts.filePath);
    return this.run(() => {
      const ids = opts.undoEntryIds;
      if (ids.length === 0) return false;
      for (const id of ids) {
        if (!this.entries.has(id)) return false;
      }
      const chain = [...this.entries.values()]
        .filter(({ meta }) => {
          const branchOk = opts.branchFilter
            ? opts.branchFilter(meta)
            : opts.branchAncestorIds
              ? opts.branchAncestorIds.has(meta.branchId)
              : meta.branchId === opts.branchId;
          return branchOk && meta.filePath === filePath;
        })
        .slice(-ids.length);
      if (chain.length !== ids.length) return false;
      return chain.every((entry, idx) => entry.meta.id === ids[idx]);
    });
  }

  async recordMutationAround(mutation: UndoMutation, commit: () => Promise<void>): Promise<void> {
    await this.storeMutation(mutation, commit);
  }

  recordMutation(mutation: UndoMutation): Promise<UndoEntry> {
    return this.storeMutation(mutation);
  }

  private async storeMutation(mutation: UndoMutation, commit?: () => Promise<void>): Promise<UndoEntry> {
    this.assertCanRecord(mutation.preBytes);
    const byteLength = mutation.preBytes?.byteLength ?? 0;
    const { branchId, toolCallId, filePath, targetPath, preHash, postHash, op } = mutation;
    const createdAt = mutation.createdAt ?? new Date().toISOString();
    const preBytes = mutation.preBytes === null ? null : Buffer.from(mutation.preBytes);
    if ((preBytes === null ? ABSENT_PREIMAGE : computeContentHash(preBytes)) !== preHash) {
      return Promise.reject(new Error("Undo preimage does not match its hash"));
    }
    const path = resolve(filePath);
    return this.run(async () => {
      const meta: DiskMetadata = {
        id: randomUUID(),
        branchId,
        ...(toolCallId ? { toolCallId } : {}),
        filePath: path,
        ...(targetPath ? { targetPath } : {}),
        preHash,
        postHash,
        byteLength,
        ...(op ? { op } : {}),
        createdAt,
        sequence: this.nextSequence,
      };
      const recordPath = this.disk ? this.diskPath(meta.id) : undefined;
      // Prepare the encrypted preimage without exposing an entry for a mutation that hasn't happened.
      const pendingPath = recordPath === undefined ? undefined : `${recordPath}.pending`;
      if (pendingPath !== undefined) {
        const header = Buffer.from(JSON.stringify(meta) + "\n");
        const data = preBytes === null ? header : Buffer.concat([header, preBytes]);
        await writePrivateFileAtomic(pendingPath, sealEncryptedGzip(data, this.key!, meta.id));
      }
      const evictions = new Set<string>();
      let remainingBytes = this.totalBytes;
      for (const [id, entry] of this.entries) {
        if (this.entries.size - evictions.size < MAX_ENTRIES && remainingBytes + byteLength <= MAX_BYTES) break;
        evictions.add(id);
        remainingBytes -= entry.meta.byteLength;
      }
      const staged: Array<{ path: string; backup: string; unlinked: boolean }> = [];
      let targetCommitted = false;
      try {
        if (this.disk) {
          for (const id of evictions) {
            const path = this.diskPath(id);
            const backup = `${path}.evicted`;
            // Prove the old name can be unlinked before touching the target, but keep the ciphertext for rollback.
            await link(path, backup);
            const stage = { path, backup, unlinked: false };
            staged.push(stage);
            await unlink(path);
            stage.unlinked = true;
          }
        }
        if (commit) {
          await commit();
          targetCommitted = true;
        }
        if (pendingPath !== undefined) await rename(pendingPath, recordPath!);
      } catch (err) {
        if (targetCommitted) {
          // Target file has already changed on disk: never unlink pendingPath (it holds the only preimage),
          // and best-effort restore staged eviction backups so existing undo history remains restorable.
          if (staged.length > 0) {
            await Promise.allSettled(
              staged.map(({ path, backup, unlinked }) =>
                unlinked ? rename(backup, path) : this.unlinkDiskFile(backup),
              ),
            );
          }
          throw err;
        }
        const rollback = staged.map(({ path, backup, unlinked }) =>
          unlinked ? rename(backup, path) : this.unlinkDiskFile(backup));
        if (pendingPath !== undefined) rollback.push(this.unlinkDiskFile(pendingPath));
        const failures = (await Promise.allSettled(rollback))
          .flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (failures.length) throw new AggregateError([err, ...failures], "Undo history rollback incomplete");
        throw err;
      }
      this.vault.revokeEntries(evictions);
      for (const id of evictions) this.forgetEntry(id);
      this.nextSequence++;
      this.entries.set(meta.id, this.disk ? { meta } : { meta, preBytes });
      this.totalBytes += byteLength;
      await Promise.all(staged.map(({ backup }) => this.unlinkDiskFile(backup)));
      return this.summary(meta);
    });
  }

  list(
    branchId?: string,
    filePath?: string,
    branchAncestorIds?: ReadonlySet<string>,
    branchFilter?: (meta: { branchId: string; toolCallId?: string }) => boolean,
  ): Promise<UndoEntry[]> {
    const path = filePath === undefined ? undefined : resolve(filePath);
    return this.run(() => [...this.entries.values()]
      .filter(({ meta }) => {
        const branchOk = branchFilter
          ? branchFilter(meta)
          : branchAncestorIds
            ? branchAncestorIds.has(meta.branchId)
            : branchId === undefined || meta.branchId === branchId;
        return branchOk && (path === undefined || meta.filePath === path);
      })
      .map(({ meta }) => this.summary(meta)));
  }

  purge(branchId?: string): Promise<void> {
    const directory = this.purgeDirectory;
    if (!directory || branchId !== undefined) {
      return this.run(async () => {
        await this.removeEntries([...this.entries.values()]
          .filter(({ meta }) => branchId === undefined || meta.branchId === branchId)
          .map(({ meta }) => meta.id));
        if (this.disk) {
          const files = await this.readDiskDirectory(this.disk.directory);
          if (files.some((name) => DISK_HISTORY_FILE.test(name) && !this.entries.has(name.slice(0, -5)))) {
            throw new Error("Encrypted undo purge incomplete; some records have unknown branch ownership");
          }
        }
      });
    }
    return this.run(async () => {
      this.vault.revokeEntries(new Set(this.entries.keys()));
      let incomplete = false;
      const files = await this.readDiskDirectory(directory);
      const records = new Set(files.filter((name) => DISK_HISTORY_FILE.test(name)));
      // Records may have been skipped during load, and clearing them doesn't require decrypting them.
      if (this.disk) {
        for (const id of this.entries.keys()) records.add(`${id}.undo`);
      } else {
        for (const id of this.entries.keys()) this.forgetEntry(id);
      }
      for (const name of records) {
        try {
          await this.unlinkDiskFile(join(directory, name));
          if (DISK_ENTRY.test(name)) this.forgetEntry(name.slice(0, -5));
        } catch {
          incomplete = true;
        }
      }
      if (incomplete) throw new Error("Encrypted undo purge incomplete; some records could not be removed");
    }, false);
  }

  async prepareUndo(opts: {
    sessionId: string;
    branchId: string;
    branchAncestorIds?: ReadonlySet<string>;
    branchFilter?: (meta: { branchId: string; toolCallId?: string }) => boolean;
    filePath: string;
    steps: number;
    currentHash: string;
    currentTargetPath?: string;
    currentIsSymlink?: boolean;
  }): Promise<string> {
    const { sessionId, branchId, branchAncestorIds, branchFilter, steps, currentHash, currentTargetPath } = opts;
    const filePath = await resolvePathSymlinkSafe(opts.filePath);
    if (!Number.isSafeInteger(steps) || steps < 1) return Promise.reject(Object.assign(new Error("Undo steps must be a positive integer"), { code: "EINVAL", toolName: "undo" }));
    return this.run(async () => {
      const chain = [...this.entries.values()]
        .filter(({ meta }) => {
          const branchOk = branchFilter
            ? branchFilter(meta)
            : branchAncestorIds
              ? branchAncestorIds.has(meta.branchId)
              : meta.branchId === branchId;
          return branchOk && meta.filePath === filePath;
        })
        .slice(-steps);
      if (chain.length !== steps) throw Object.assign(new Error("Not enough undo history for this branch and file"), { code: "UNDO_NO_HISTORY", toolName: "undo" });
      if (currentTargetPath && (currentHash !== ABSENT_PREIMAGE || opts.currentIsSymlink)) {
        for (let i = chain.length - 1; i >= 0; i--) {
          const entryMeta = chain[i]!.meta;
          if (entryMeta.targetPath && entryMeta.targetPath !== currentTargetPath) {
            throw Object.assign(
              new Error(`Cannot undo "${opts.filePath}": symlink target changed since write (recorded "${entryMeta.targetPath}", now "${currentTargetPath}")`),
              { code: "SYMLINK_RETARGETED", toolName: "undo" },
            );
          }
        }
      }
      let expected = currentHash;
      for (let i = chain.length - 1; i >= 0; i--) {
        const { meta } = chain[i]!;
        if (meta.postHash !== expected) throw Object.assign(new Error("Undo hash chain mismatch; the file changed outside this history"), { code: "HASH_MISMATCH", toolName: "undo" });
        expected = meta.preHash;
      }
      const target = chain[0]!;
      const targetBytes = this.disk ? (await this.readEntry(target.meta.id)).preBytes! : target.preBytes!;
      return this.vault.issue(sessionId, {
        filePath, expectedHash: currentHash, targetBytes, targetHash: target.meta.preHash,
        undoEntryIds: chain.map(({ meta }) => meta.id),
      });
    });
  }

  consumeUndoToken(request: UndoTokenRequest): UndoTarget {
    return this.vault.consumeUndoToken(request);
  }

  // Only retire history after the caller's conditional write has succeeded.
  commitUndo(undoEntryIds: readonly string[]): Promise<void> {
    const ids = [...undoEntryIds];
    return this.run(() => this.removeEntries(ids));
  }

  private run<T>(fn: () => T | Promise<T>, loadDisk = true): Promise<T> {
    const next = this.tail.then(async () => {
      if (loadDisk && this.disk && !this.key) await this.loadDiskEntries(this.disk);
      return fn();
    });
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  private summary({ sequence: _sequence, ...summary }: DiskMetadata): UndoEntry {
    return summary;
  }

  private diskPath(id: string): string {
    return join(this.disk!.directory, `${id}.undo`);
  }

  private async readEntry(id: string, key = this.key!): Promise<StoredEntry> {
    const data = openEncryptedGzip(await readFile(this.diskPath(id)), key, id);
    const separator = data.indexOf(0x0a);
    const meta = JSON.parse(data.toString("utf8", 0, separator)) as DiskMetadata;
    const bytes = data.subarray(separator + 1);
    if (meta.id !== id || bytes.length !== meta.byteLength || (meta.preHash === ABSENT_PREIMAGE && bytes.length !== 0)) {
      throw new Error("Invalid encrypted undo entry");
    }
    return { meta, preBytes: meta.preHash === ABSENT_PREIMAGE ? null : bytes };
  }

  private readDiskDirectory(directory: string): Promise<string[]> {
    return readdir(directory).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [];
      throw err;
    });
  }

  private async loadDiskEntries({ directory, keyStore }: NonNullable<UndoStore["disk"]>): Promise<void> {
    const key = await keyStore.getOrCreateKey();
    if (key.length !== 32) throw new KeyStoreUnavailableError("Invalid key for encrypted undo", process.platform);
    const files = await this.readDiskDirectory(directory);
    const metadata: DiskMetadata[] = [];
    for (const name of files) {
      if (!DISK_ENTRY.test(name)) continue;
      try {
        metadata.push((await this.readEntry(name.slice(0, -5), key)).meta);
      } catch {
        // Isolate corrupted/tampered/wrong-key .undo files so unrelated history stays usable.
      }
    }
    metadata.sort((a, b) => a.sequence - b.sequence);
    for (const meta of metadata) {
      this.entries.set(meta.id, { meta });
      this.totalBytes += meta.byteLength;
      this.nextSequence = meta.sequence + 1;
    }
    this.key = key;
  }

  private unlinkDiskFile(filePath: string): Promise<void> {
    return unlink(filePath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
  }

  private forgetEntry(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.totalBytes -= entry.meta.byteLength;
  }

  private async removeEntries(ids: readonly string[]): Promise<void> {
    // Revoke before awaiting disk I/O, so a pending purge can't race token consumption.
    this.vault.revokeEntries(new Set(ids));
    for (const id of ids) {
      if (!this.entries.has(id)) continue;
      if (this.disk) await this.unlinkDiskFile(this.diskPath(id));
      this.forgetEntry(id);
    }
  }
}
