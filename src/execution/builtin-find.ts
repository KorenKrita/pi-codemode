import { execFile } from "node:child_process";
import { access, lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expandHomePath } from "../files/index.ts";

export const FIND_NO_MATCH = "No files found matching pattern";
const run = promisify(execFile);
const escapeGlob = (path: string) => path.replace(/[\\*?[\]{}]/g, "\\$&");

export async function confirmBuiltinFindSentinel(raw: Record<string, unknown>, cwd: string, signal?: AbortSignal): Promise<boolean> {
  if (typeof raw.pattern !== "string") return false;
  // Mirror Pi's native path handling; do not infer a root from the glob or walk up from a missing directory.
  let directory = (typeof raw.path === "string" && raw.path || ".").replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (process.platform === "win32") {
    const drive = !directory.includes("\\") && /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(directory);
    if (drive) directory = `${drive[1]}:\\${drive[2] ?? ""}`;
  }
  const root = resolve(cwd, directory.startsWith("file://") ? fileURLToPath(directory) : expandHomePath(directory));
  const candidate = join(root, FIND_NO_MATCH);
  try {
    await lstat(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const windows = process.platform === "win32";
  let pattern = (windows ? raw.pattern.replaceAll("\\", "/") : raw.pattern).replace(/^(?:\.\/)+/, "");
  const ignoreCase = pattern === pattern.toLowerCase();
  const fullPath = pattern.includes("/");
  if (windows && fullPath) {
    throw new Error("Cannot disambiguate the builtin find notice for a Windows path glob; search by basename inside the directory instead");
  }
  const rootPrefix = fullPath ? `${escapeGlob(root.replace(/\/+$/, ""))}/` : "";
  if (fullPath && !isAbsolute(pattern)) pattern = rootPrefix + pattern;

  // Use the same git-aware ignore mode as Pi, including .gitignore outside a repo.
  const insideRepo = async () => {
    for (let dir = root; ; dir = dirname(dir)) {
      if (await access(join(dir, ".git")).then(() => true, () => false)) return true;
      if (dir === dirname(dir)) return false;
    }
  };
  const pi = await import("@earendil-works/pi-coding-agent");
  const managed = join(pi.getAgentDir(), "bin", windows ? "fd.exe" : "fd");
  const binaries = await access(managed).then(() => [managed], () => ["fd", "fdfind"]);
  // Search only for this direct child, intersecting its name with the original
  // glob. fd still enforces ignore rules; existence alone never counts as a hit.
  const args = ["--color=never", "--hidden", "--glob", "--max-depth", "1", "--max-results", "1", "--print0",
    ignoreCase ? "--ignore-case" : "--case-sensitive"];
  if (!(await insideRepo())) args.push("--no-require-git");
  if (fullPath) args.push("--full-path");
  args.push("--and", rootPrefix + FIND_NO_MATCH, "--", pattern, root);
  for (const binary of binaries) {
    try {
      const { stdout } = await run(binary, args, { signal, timeout: 5_000, maxBuffer: 8_192 });
      return stdout === `${candidate}\0` || stdout === `${candidate}${sep}\0`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw new Error("Cannot disambiguate the builtin find notice: neither fd nor fdfind is available");
}
