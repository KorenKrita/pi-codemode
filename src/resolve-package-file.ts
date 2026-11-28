import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EXPECTED_PACKAGE_NAME = "pi-codemode";

function isRealDiskPath(path: string): boolean {
  return path.length > 0 && !path.includes("/$bunfs/") && !path.includes("\\$bunfs\\") && existsSync(path);
}

function hasExpectedPackageIdentity(rootDir: string): boolean {
  try {
    const pkgPath = join(rootDir, "package.json");
    if (!isRealDiskPath(pkgPath)) return false;
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
    return parsed?.name === EXPECTED_PACKAGE_NAME;
  } catch {
    return false;
  }
}

function parseGitSpecToLocalRelPath(rawSpec: string): string | null {
  let s = rawSpec.slice(4).trim();
  if (!s) return null;
  // Handle SCP-style git@host:org/repo(.git)(@ref)
  const scpMatch = /^git@([^:/]+):(.+)$/.exec(s);
  if (scpMatch) {
    const host = scpMatch[1]!;
    const pathPart = scpMatch[2]!.split("@")[0]!.replace(/\.git$/i, "").replace(/^\/+/, "");
    return pathPart ? `${host}/${pathPart}` : null;
  }
  // Strip protocol prefix (https://, http://, ssh://, git://)
  s = s.replace(/^(?:https?|ssh|git):\/\//i, "");
  // Strip userinfo@ if present before host (e.g. git@github.com/...)
  s = s.replace(/^[^/@]+@/, "");
  // Strip trailing @ref (after the host/path)
  const atIdx = s.indexOf("@");
  if (atIdx > 0) s = s.slice(0, atIdx);
  s = s.replace(/\.git$/i, "").replace(/\/+$/, "");
  return s || null;
}

function collectPackageRootsFromSettings(settingsPath: string, baseDir: string, agentDir: string, out: string[]): void {
  try {
    if (!existsSync(settingsPath)) return;
    const raw = readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as { packages?: unknown };
    if (!Array.isArray(parsed.packages)) return;
    for (const entry of parsed.packages) {
      const spec = typeof entry === "string" ? entry : (entry as { source?: unknown })?.source;
      if (typeof spec !== "string" || !spec.trim()) continue;
      if (spec.startsWith("git:")) {
        const rel = parseGitSpecToLocalRelPath(spec);
        if (rel) {
          out.push(join(agentDir, "git", rel));
          out.push(join(baseDir, "git", rel));
        }
      } else if (spec.startsWith("npm:")) {
        const pkgName = spec.slice(4).trim().replace(/@[^/]+$/, "");
        if (pkgName) {
          out.push(join(agentDir, "npm", "node_modules", pkgName));
          out.push(join(baseDir, "npm", "node_modules", pkgName));
        }
      } else {
        const expanded = spec.startsWith("~/") ? join(homedir(), spec.slice(2)) : spec;
        out.push(isAbsolute(expanded) ? expanded : resolve(baseDir, expanded));
      }
    }
  } catch {
    // Ignore unreadable or malformed settings.json.
  }
}

/**
 * Resolve an entry script (`src/runtime/vm-host.ts` or `src/jobs/supervisor.ts`) to a real
 * on-disk path even when the extension itself has been AOT-compiled into a Bun single-file
 * binary (such as Pi-Bolt), where `import.meta.url` points inside `/$bunfs/`.
 */
export function resolvePackageFile(localRelative: string, callerMetaUrl: string, packageRelative: string): string {
  try {
    const direct = fileURLToPath(new URL(localRelative, callerMetaUrl));
    if (isRealDiskPath(direct)) return direct;
  } catch {
    // Fall through to on-disk package root discovery.
  }

  const envRoot = process.env.PI_CODEMODE_ROOT;
  if (envRoot) {
    const resolvedEnv = resolve(envRoot);
    const candidate = resolve(resolvedEnv, packageRelative);
    if (isRealDiskPath(candidate)) return candidate;
  }

  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
  const cwd = process.cwd();
  const candidateRoots: string[] = [];

  // 1. Project-level .pi/settings.json (relative paths resolve against <cwd>/.pi and <cwd>)
  collectPackageRootsFromSettings(join(cwd, ".pi", "settings.json"), join(cwd, ".pi"), agentDir, candidateRoots);
  collectPackageRootsFromSettings(join(cwd, ".pi", "settings.json"), cwd, agentDir, candidateRoots);

  // 2. Agent-level settings.json
  collectPackageRootsFromSettings(join(agentDir, "settings.json"), agentDir, agentDir, candidateRoots);

  // 3. Standard agent install locations
  candidateRoots.push(join(agentDir, "git/github.com/KorenKrita/pi-codemode"));
  candidateRoots.push(join(agentDir, "npm/node_modules/pi-codemode"));

  const seen = new Set<string>();
  for (const root of candidateRoots) {
    const absRoot = resolve(root);
    if (seen.has(absRoot)) continue;
    seen.add(absRoot);
    if (!hasExpectedPackageIdentity(absRoot)) continue;
    const candidate = resolve(absRoot, packageRelative);
    if (isRealDiskPath(candidate)) return candidate;
  }

  throw new Error(
    `Unable to locate on-disk "${packageRelative}" for package "${EXPECTED_PACKAGE_NAME}" under compiled binary. ` +
      `Set PI_CODEMODE_ROOT or register "${EXPECTED_PACKAGE_NAME}" in settings.json packages.`,
  );
}
