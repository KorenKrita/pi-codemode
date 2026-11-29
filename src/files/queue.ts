import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export function expandHomePath(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/") || (process.platform === "win32" && inputPath.startsWith("~\\"))) {
    // Preserve raw '..' segments verbatim so resolvePathSymlinkSafe applies POSIX symlink/.. semantics.
    const isWin = process.platform === "win32";
    const home = homedir().replace(isWin ? /[\\/]+$/ : /\/+$/, "");
    return `${home}${isWin ? "\\" : "/"}${inputPath.slice(2)}`;
  }
  return inputPath;
}

const caseSensitivity = new Map<string, Promise<boolean>>();

function alternateCase(name: string): string {
  return name.replace(/[a-zA-Z]/, (letter) => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase());
}

async function probeDirectory(dir: string): Promise<boolean> {
  for (let candidate = dir; ; candidate = dirname(candidate)) {
    const names = await readdir(candidate).catch(() => [] as string[]);
    const entries = new Set(names);
    for (const name of names) {
      const alternate = alternateCase(name);
      if (alternate === name) continue;
      if (entries.has(alternate)) return true;
      try {
        const original = await lstat(join(candidate, name), { bigint: true });
        const swapped = await lstat(join(candidate, alternate), { bigint: true });
        return original.dev !== swapped.dev || original.ino !== swapped.ino;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT" &&
            await lstat(join(candidate, name)).then(() => true, () => false)) return true;
      }
    }
    const parent = dirname(candidate);
    if (parent === candidate) break;
    try {
      const [childStat, parentStat] = await Promise.all([lstat(candidate), lstat(parent)]);
      if (childStat.dev !== parentStat.dev) break;
    } catch {
      break;
    }
  }
  // No observable spelling on this volume (e.g. an empty or unreadable root).
  return process.platform !== "darwin" && process.platform !== "win32";
}

function foldCaseInsensitive(key: string): string {
  return key.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

/**
 * Resolve `inputPath` (optionally relative to `baseDir`) while preserving POSIX
 * `symlink/..` semantics: any `..` segment following an existing directory symlink
 * resolves against the symlink's real target rather than lexically cancelling the link name.
 */
export async function resolvePathSymlinkSafe(inputPath: string, baseDir?: string): Promise<string> {
  const expanded = expandHomePath(inputPath);
  const isWin = process.platform === "win32";
  const isAbsInput = isWin ? /^[A-Za-z]:[\\/]|^\\\\/.test(expanded) : expanded.startsWith("/");
  const combined =
    baseDir && !isAbsInput
      ? `${expandHomePath(baseDir).replace(isWin ? /[\\/]+$/ : /\/+$/, "")}${isWin ? "\\" : "/"}${expanded}`
      : expanded;

  const rawParts = isWin ? combined.split(/[\\/]/) : combined.split("/");
  if (!rawParts.includes("..")) {
    return resolve(combined);
  }

  if (isWin) {
    return resolve(combined);
  }

  const isAbs = combined.startsWith("/");
  const parts = rawParts.filter((p) => p.length > 0 && p !== ".");
  let current = isAbs ? "/" : resolve(process.cwd());

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "..") {
      try {
        current = await realpath(current);
      } catch {
        // Parent doesn't exist on disk yet; fall back to lexical dirname.
      }
      current = dirname(current);
    } else {
      current = current === "/" ? `/${part}` : `${current}/${part}`;
    }
  }
  return current;
}

export async function resolveCanonicalQueueKey(filePath: string): Promise<string> {
  const missing: string[] = [];
  let cursor = await resolvePathSymlinkSafe(filePath);
  for (;;) {
    let canonical: string;
    try {
      canonical = await realpath(cursor);
    } catch (err) {
      const parent = dirname(cursor);
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === cursor) throw err;
      missing.push(basename(cursor));
      cursor = parent;
      continue;
    }
    const dir = (await lstat(canonical)).isDirectory() ? canonical : dirname(canonical);
    let sensitive = caseSensitivity.get(dir);
    if (!sensitive) {
      sensitive = probeDirectory(dir);
      caseSensitivity.set(dir, sensitive);
    }
    const key = join(canonical, ...missing.reverse());
    // Fold existing names too, so a queued key doesn't change when the file appears.
    return await sensitive ? key : foldCaseInsensitive(key);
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
