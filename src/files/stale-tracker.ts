import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { computeContentHash } from "./write-if.ts";

export type StaleFileReason = "modified" | "deleted";

export interface StaleFileNotice {
  path: string;
  reason: StaleFileReason;
}

interface TrackedFile {
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  size: number;
  hash?: string;
}

const MAX_TRACKED_FILES = 64;
const MAX_HASH_VERIFY_BYTES = 8 * 1024 * 1024;

function isDeletedErr(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function resolveCanonicalFileKey(inputPath: string): Promise<string> {
  try {
    return await realpath(inputPath);
  } catch {
    // When the leaf file was just deleted (e.g. undo-delete under /tmp -> /private/tmp or symlinked dir),
    // canonicalizing its parent directory still recovers the tracked physical key.
    const parent = dirname(inputPath);
    const base = basename(inputPath);
    if (parent && parent !== inputPath && base) {
      const realParent = await realpath(parent).catch(() => undefined);
      if (realParent) return join(realParent, base);
    }
    return inputPath;
  }
}

export class StaleFileTracker {
  private readonly tracked = new Map<string, TrackedFile>();
  private readonly maxFiles: number;
  private gen = 0;

  constructor(maxFiles = MAX_TRACKED_FILES) {
    this.maxFiles = maxFiles;
  }

  get size(): number {
    return this.tracked.size;
  }

  get generation(): number {
    return this.gen;
  }

  clear(): void {
    this.gen++;
    this.tracked.clear();
  }

  async recordRead(inputPath: string, hash?: string, expectedGen?: number): Promise<string | undefined> {
    if (!inputPath) return undefined;
    if (expectedGen !== undefined && expectedGen !== this.gen) return undefined;
    const key = await resolveCanonicalFileKey(inputPath);
    let st;
    try {
      st = await stat(key);
    } catch {
      return undefined;
    }
    if (!st.isFile()) return undefined;
    let effectiveHash = hash;
    if (!effectiveHash && st.size <= MAX_HASH_VERIFY_BYTES) {
      try {
        effectiveHash = computeContentHash(await readFile(key));
      } catch {
        effectiveHash = undefined;
      }
    }
    if (expectedGen !== undefined && expectedGen !== this.gen) return undefined;
    this.upsertRead(key, {
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      ino: st.ino,
      size: st.size,
      ...(effectiveHash ? { hash: effectiveHash } : {}),
    });
    return key;
  }

  async recordWrite(inputPath: string, hash?: string, expectedGen?: number): Promise<string | undefined> {
    if (!inputPath) return undefined;
    if (expectedGen !== undefined && expectedGen !== this.gen) return undefined;
    const key = await resolveCanonicalFileKey(inputPath);
    if (!this.tracked.has(key)) return key;
    let st;
    try {
      st = await stat(key);
    } catch (err) {
      if (isDeletedErr(err) && (expectedGen === undefined || expectedGen === this.gen)) {
        this.tracked.delete(key);
      }
      return key;
    }
    if (!st.isFile()) {
      if (expectedGen === undefined || expectedGen === this.gen) this.tracked.delete(key);
      return key;
    }
    let effectiveHash = hash;
    if (!effectiveHash && st.size <= MAX_HASH_VERIFY_BYTES) {
      try {
        effectiveHash = computeContentHash(await readFile(key));
      } catch {
        effectiveHash = undefined;
      }
    }
    if (expectedGen !== undefined && expectedGen !== this.gen) return key;
    // Update in place so writes do not alter read-LRU eviction order.
    if (this.tracked.has(key)) {
      this.tracked.set(key, {
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        ino: st.ino,
        size: st.size,
        ...(effectiveHash ? { hash: effectiveHash } : {}),
      });
    }
    return key;
  }

  async recordDeleted(inputPath: string, expectedGen?: number): Promise<string[]> {
    if (!inputPath) return [];
    if (expectedGen !== undefined && expectedGen !== this.gen) return [];
    const key = await resolveCanonicalFileKey(inputPath);
    if (expectedGen !== undefined && expectedGen !== this.gen) return [];
    const removed: string[] = [];
    const prefixes = [key];
    if (key !== inputPath) prefixes.push(inputPath);
    for (const p of prefixes) {
      const dirPrefix = p.endsWith("/") ? p : `${p}/`;
      for (const existing of [...this.tracked.keys()]) {
        if (existing === p || existing.startsWith(dirPrefix)) {
          this.tracked.delete(existing);
          removed.push(existing);
        }
      }
      if (!removed.includes(p)) removed.push(p);
    }
    return removed;
  }

  async checkStale(excludePaths?: ReadonlySet<string>): Promise<StaleFileNotice[]> {
    if (this.tracked.size === 0) return [];
    const checkGen = this.gen;
    const entries = [...this.tracked.entries()];
    const checks = await Promise.all(
      entries.map(async ([filePath, rec]): Promise<StaleFileNotice | null> => {
        if (excludePaths?.has(filePath)) return null;
        let st;
        try {
          st = await stat(filePath);
        } catch (err) {
          if (isDeletedErr(err)) {
            if (this.gen === checkGen && this.tracked.get(filePath) === rec) {
              this.tracked.delete(filePath);
            }
            return { path: filePath, reason: "deleted" };
          }
          return null;
        }
        if (!st.isFile()) {
          if (this.gen === checkGen && this.tracked.get(filePath) === rec) {
            this.tracked.delete(filePath);
          }
          return { path: filePath, reason: "deleted" };
        }
        if (
          st.mtimeMs === rec.mtimeMs &&
          st.ctimeMs === rec.ctimeMs &&
          st.ino === rec.ino &&
          st.size === rec.size
        ) {
          return null;
        }

        let nextHash: string | undefined;
        if (st.size <= MAX_HASH_VERIFY_BYTES) {
          try {
            const bytes = await readFile(filePath);
            const currentHash = computeContentHash(bytes);
            if (rec.hash && currentHash === rec.hash) {
              if (this.gen === checkGen && this.tracked.get(filePath) === rec) {
                this.tracked.set(filePath, {
                  mtimeMs: st.mtimeMs,
                  ctimeMs: st.ctimeMs,
                  ino: st.ino,
                  size: st.size,
                  hash: rec.hash,
                });
              }
              return null;
            }
            nextHash = currentHash;
          } catch {
            nextHash = undefined;
          }
        }

        if (this.gen === checkGen && this.tracked.get(filePath) === rec) {
          this.tracked.set(filePath, {
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            ino: st.ino,
            size: st.size,
            ...(nextHash ? { hash: nextHash } : {}),
          });
        }
        return { path: filePath, reason: "modified" };
      }),
    );
    return checks.filter((item): item is StaleFileNotice => item !== null);
  }

  private upsertRead(key: string, rec: TrackedFile): void {
    this.tracked.delete(key);
    this.tracked.set(key, rec);
    while (this.tracked.size > this.maxFiles) {
      const oldest = this.tracked.keys().next().value;
      if (oldest === undefined) break;
      this.tracked.delete(oldest);
    }
  }
}

export function formatStaleFilesNotice(items: readonly StaleFileNotice[]): string {
  const rawHome = process.env.HOME;
  const homePrefixes: string[] = [];
  if (rawHome) {
    const clean = rawHome.replace(/\/+$/, "");
    if (clean) homePrefixes.push(clean);
    try {
      const real = realpathSync(rawHome).replace(/\/+$/, "");
      if (real && !homePrefixes.includes(real)) homePrefixes.push(real);
    } catch {}
  }
  const formatPath = (p: string): string => {
    let shortened = p;
    for (const prefix of homePrefixes) {
      if (p.startsWith(`${prefix}/`)) {
        shortened = `~${p.slice(prefix.length)}`;
        break;
      }
    }
    return shortened
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
  };
  return `[Stale files changed on disk since last read: ${items.map((i) => `${formatPath(i.path)} (${i.reason})`).join(", ")}]`;
}