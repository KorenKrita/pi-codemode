import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { basename, dirname, isAbsolute, matchesGlob, relative, resolve, sep } from "node:path";
import { expandHomePath } from "../files/index.ts";

const globSyntax = /[*?[{]/;

function stat(path: string) {
  return statSync(path, { throwIfNoEntry: false });
}

export function concreteSearchFile(path: unknown, cwd: string): string | undefined {
  if (typeof path !== "string" || !path) return undefined;
  const file = resolve(cwd, expandHomePath(path));
  return stat(file)?.isFile() ? file : undefined;
}

function within(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export function searchResultPath(file: string, cwd: string): string {
  return within(cwd, file) ? relative(cwd, file) : file;
}

export function stripFffAnnotation(path: string): string {
  return path.replace(/ {2}\[(?:(?:VERY )?often touched file|[^\]\r\n]+ in git)\]$/, "");
}

// FFF does not expose the auxiliary root. It may reuse any previously indexed
// ancestor of its requested root; test full relative paths, never basenames.
export function externalFffScope(path: unknown, cwd: string): ((resultPath: string) => string | null) | undefined {
  if (typeof path !== "string") return undefined;
  const routed = expandHomePath(path.trim());
  if (!isAbsolute(routed) && routed !== ".." && !routed.startsWith(`..${sep}`)) return undefined;
  const scope = resolve(cwd, routed);
  if (within(cwd, scope)) return undefined;
  const parts = scope.split(sep);
  const firstGlob = parts.findIndex((part) => globSyntax.test(part));
  let root = firstGlob === -1 ? scope : parts.slice(0, firstGlob).join(sep) || sep;
  const exactFile = firstGlob === -1 && stat(root)?.isFile() ? root : undefined;
  while (root !== dirname(root) && !stat(root)?.isDirectory()) root = dirname(root);
  const suffix = relative(root, scope);
  const contains = (candidate: string) => exactFile ? candidate === exactFile
    : firstGlob !== -1 ? within(root, candidate) && matchesGlob(relative(root, candidate), suffix)
    : within(scope, candidate);
  return (resultPath) => {
    const candidates = new Set<string>();
    for (const name of new Set([resultPath, stripFffAnnotation(resultPath)])) {
      if (!name || name.split(sep).includes("..")) continue;
      for (let base = root; ; base = dirname(base)) {
        const candidate = resolve(base, name);
        if (contains(candidate) && stat(candidate)?.isFile()) candidates.add(candidate);
        if (isAbsolute(name) || base === dirname(base)) break;
      }
    }
    if (candidates.size === 0) return null;
    if (candidates.size > 1) {
      throw new Error(`Cannot unambiguously resolve FFF result ${JSON.stringify(resultPath)} in ${JSON.stringify(path)}`);
    }
    const [candidate] = candidates;
    return candidate!;
  };
}

export function fileMatchesSearchFilters(file: string, cwd: string, glob: string | undefined, exclude: unknown): boolean {
  const rel = within(cwd, file) ? relative(cwd, file) : basename(file);
  const parent = within(cwd, file) ? relative(cwd, dirname(file)) : dirname(file);
  const parentPosix = parent.split(sep).join("/");
  const matches = (p: string, excluding = false) => {
    let filter = expandHomePath(p.replace(/^\.\//, ""));
    if (excluding && filter && !isAbsolute(filter) && !filter.endsWith("/") && !globSyntax.test(filter)) {
      const lastSeg = filter.split("/").pop() ?? "";
      // Align with opensec-pi-fff normalizePathConstraint: bare tokens without an extension act as directory excludes.
      if (!/\.[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(lastSeg)) {
        filter = `${filter}/`;
      }
    }
    if (filter.endsWith("/")) {
      const dir = filter.slice(0, -1);
      if (excluding && dir) {
        if (!dir.includes("/")) {
          if (parent.split(sep).includes(dir)) return true;
        } else if (parentPosix === dir || parentPosix.endsWith(`/${dir}`) || parentPosix.includes(`/${dir}/`)) {
          return true;
        }
      }
      return within(resolve(cwd, filter), file);
    }
    if (isAbsolute(filter)) return matchesGlob(file, filter);
    return filter.includes("/") ? matchesGlob(rel, filter) : matchesGlob(basename(file), filter);
  };
  if (glob && (glob.startsWith("!") ? matches(glob.slice(1)) : !matches(glob))) return false;
  const excludes: unknown[] = Array.isArray(exclude) ? exclude : [exclude];
  return !excludes.some((item) => typeof item === "string" &&
    (matches(item.replace(/^!/, ""), true) || (item.match(/(?:\{[^}]*\}|[^,\s])+/g) ?? []).some((p) => matches(p.replace(/^!/, ""), true))));
}

export const exactGrepCursorError = "Invalid or stale exact-file grep cursor; repeat the search without cursor";

interface ExactGrepOptions {
  pattern: string;
  literal: boolean;
  ignoreCase: boolean;
  limit: number;
  context: number;
  cursor: unknown;
}

export async function grepAuthorizedFile(file: string, content: string, opts: ExactGrepOptions, signal?: AbortSignal) {
  const { pattern, literal, ignoreCase, limit, context, cursor } = opts;
  // Bind paging to this file, query and read snapshot rather than treating an
  // opaque FFF index cursor as a line offset into a newly read file.
  const hash = createHash("sha256").update(JSON.stringify([file, pattern, literal, ignoreCase])).update(content).digest("hex");
  const page = typeof cursor === "string" ? /^codemode-file:(\d+):([a-f0-9]{64})$/.exec(cursor) : null;
  if (cursor !== undefined && (!page || page[2] !== hash)) throw new Error(exactGrepCursorError);
  const start = page ? Number(page[1]) : 0;
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (!Number.isSafeInteger(start) || start > lines.length) throw new Error("Invalid exact-file grep cursor offset");
  // Match only text already returned by the admitted read tool. In particular,
  // rg never opens this path itself, and neither ambient rg config nor shell
  // interpolation can turn a search pattern into process arguments.
  const rgArgs = ["--no-config", "--json", "--line-number", "--color=never", "--max-count", String(limit + 1)];
  // A resumed slice begins at a real line boundary, not at the start of the
  // file. Do not allow rg to consume an interior U+FEFF as an encoding BOM.
  if (start > 0) rgArgs.push("--encoding", "none");
  if (literal) rgArgs.push("--fixed-strings");
  if (ignoreCase) rgArgs.push("--ignore-case");
  let offset = 0;
  for (let i = 0; i < start; i++) {
    const end = content.indexOf("\n", offset);
    offset = end < 0 ? content.length : end + 1;
  }
  const remaining = content.slice(offset);
  const runRg = (executable: string) => new Promise<string>((ok, fail) => {
    const child = execFile(executable, [...rgArgs, "--", pattern, "-"], { signal, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error || error.code === 1) ok(stdout);
      else if (error.code === "ENOENT") fail(error);
      else {
        const detail = stderr.trim() || error.message;
        const code = /regex parse error/i.test(detail) ? "INVALID_REGEX" : "GREP_FAILED";
        fail(Object.assign(new Error(`Exact-file grep failed: ${detail}`), { code, toolName: "grep" }));
      }
    });
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") fail(error); });
    child.stdin?.end(remaining);
  });
  const output = await runRg("rg").catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    // Pi's public SDK exposes getAgentDir, not its private downloader.
    const pi = await import("@earendil-works/pi-coding-agent").catch(() => undefined);
    const managed = pi && resolve(pi.getAgentDir(), "bin", process.platform === "win32" ? "rg.exe" : "rg");
    if (!managed || !stat(managed)?.isFile()) {
      throw new Error("Exact-file FFF grep requires ripgrep (rg on PATH or in Pi's managed bin directory)");
    }
    return runRg(managed);
  });
  const hits: number[] = [];
  for (const row of output.split("\n")) {
    if (!row) continue;
    const event = JSON.parse(row);
    if (event.type === "match") hits.push(start + Number(event.data.line_number));
  }
  const truncated = hits.length > limit;
  const matches = hits.slice(0, limit).map((line) => ({ file, line, text: lines[line - 1]! }));
  const next = truncated ? `codemode-file:${matches.at(-1)!.line}:${hash}` : undefined;
  const rendered: string[] = matches.length ? [file] : ["No matches found"];
  let lastLine = 0;
  for (const [idx, { line }] of matches.entries()) {
    for (let i = Math.max(1, line - context, lastLine + 1); i < line; i++) rendered.push(` ${i}- ${lines[i - 1]}`);
    rendered.push(` ${line}: ${lines[line - 1]}`);
    const after = Math.min(line + context, lines.length, (matches[idx + 1]?.line ?? Infinity) - 1);
    for (let i = line + 1; i <= after; i++) rendered.push(` ${i}- ${lines[i - 1]}`);
    lastLine = after;
  }
  if (next) rendered.push("", `Continue with cursor="${next}"`);
  return { matches, truncated, ...(next ? { cursor: next } : {}), raw: rendered.join("\n") };
}

/**
 * Validate a Rust regex pattern using ripgrep (same regex engine as opensec-pi-fff).
 * Returns null if valid (or if rg is unavailable), or the parse error text if invalid.
 */
export async function validateRustRegex(pattern: string, signal?: AbortSignal): Promise<string | null> {
  // rg wraps patterns in (?:...) internally; append a trailing newline when (?x)
  // extended mode is active so an end-of-line `#` comment does not swallow `)`.
  const probe = /\(\?[a-zA-Z-]*x/.test(pattern) && !pattern.endsWith("\n") ? `${pattern}\n` : pattern;
  const runCheck = (executable: string) => new Promise<string | null>((ok, fail) => {
    const child = execFile(executable, ["--no-config", "--quiet", "--", probe, "-"], { signal, timeout: 5_000, maxBuffer: 64 * 1024 }, (error, _stdout, stderr) => {
      if (!error || error.code === 1) ok(null);
      else if (error.code === "ENOENT") fail(error);
      else ok(stderr.trim() || error.message);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end("");
  });
  try {
    return await runCheck("rg");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    const pi = await import("@earendil-works/pi-coding-agent").catch(() => undefined);
    const managed = pi && resolve(pi.getAgentDir(), "bin", process.platform === "win32" ? "rg.exe" : "rg");
    if (!managed || !stat(managed)?.isFile()) return null;
    return await runCheck(managed).catch(() => null);
  }
}
