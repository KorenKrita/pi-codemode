import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export function expandHomePath(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/") || (process.platform === "win32" && inputPath.startsWith("~\\"))) {
    const isWin = process.platform === "win32";
    const home = homedir().replace(isWin ? /[\\/]+$/ : /\/+$/, "");
    return `${home}${isWin ? "\\" : "/"}${inputPath.slice(2)}`;
  }
  return inputPath;
}

export async function resolvePathSymlinkSafe(inputPath: string, baseDir?: string): Promise<string> {
  const expanded = expandHomePath(inputPath);
  return baseDir ? resolve(expandHomePath(baseDir), expanded) : resolve(expanded);
}

export async function resolveCanonicalQueueKey(filePath: string): Promise<string> {
  let cursor = await resolvePathSymlinkSafe(filePath);
  const missing: string[] = [];
  for (;;) {
    try {
      const canonical = join(await realpath(cursor), ...missing.reverse());
      return process.platform === "darwin" || process.platform === "win32" ? canonical.normalize("NFC").toLowerCase() : canonical;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        const fallback = join(cursor, ...missing.reverse());
        return process.platform === "darwin" || process.platform === "win32" ? fallback.normalize("NFC").toLowerCase() : fallback;
      }
      missing.push(basename(cursor));
      cursor = parent;
    }
  }
}

export class FileMutationQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const key = await resolveCanonicalQueueKey(filePath);
    const previous = this.tails.get(key);
    let release!: () => void;
    const turn = new Promise<void>((resolveTurn) => { release = resolveTurn; });
    this.tails.set(key, turn);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === turn) this.tails.delete(key);
    }
  }
}