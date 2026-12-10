import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";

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
  const sepRe = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  let current: string;
  let tail: string;
  if (isAbsolute(expanded)) {
    const root = parse(expanded).root;
    current = root;
    tail = expanded.slice(root.length);
  } else {
    current = baseDir ? resolve(expandHomePath(baseDir)) : process.cwd();
    tail = expanded;
  }

  const segments = tail.split(sepRe).filter((s) => s.length > 0 && s !== ".");
  for (const seg of segments) {
    if (seg === "..") {
      try {
        current = await realpath(current);
      } catch {
        // Missing intermediate directory: fall back to lexical parent so creation semantics work.
      }
      current = dirname(current);
    } else {
      current = join(current, seg);
    }
  }
  return current;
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