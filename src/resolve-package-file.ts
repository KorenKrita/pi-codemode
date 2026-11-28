import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function isRealDiskPath(path: string): boolean {
  return path.length > 0 && !path.includes("/$bunfs/") && !path.includes("\\$bunfs\\") && existsSync(path);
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
    const candidate = resolve(envRoot, packageRelative);
    if (isRealDiskPath(candidate)) return candidate;
  }

  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
  const candidateRoots: string[] = [];

  try {
    const raw = readFileSync(join(agentDir, "settings.json"), "utf8");
    const parsed = JSON.parse(raw) as { packages?: unknown };
    if (Array.isArray(parsed.packages)) {
      for (const entry of parsed.packages) {
        const spec = typeof entry === "string" ? entry : (entry as { source?: unknown })?.source;
        if (typeof spec !== "string") continue;
        if (spec.startsWith("git:")) {
          const rest = spec.slice(4).split("@")[0] ?? "";
          candidateRoots.push(join(agentDir, "git", rest));
        } else if (!spec.startsWith("npm:")) {
          const expanded = spec.startsWith("~/") ? join(homedir(), spec.slice(2)) : spec;
          candidateRoots.push(isAbsolute(expanded) ? expanded : resolve(agentDir, expanded));
        }
      }
    }
  } catch {
    // Ignore unreadable settings.json.
  }

  candidateRoots.push(join(agentDir, "git/github.com/KorenKrita/pi-codemode"));
  candidateRoots.push(join(homedir(), "Coding/pi-codemode"));

  for (const root of candidateRoots) {
    const candidate = resolve(root, packageRelative);
    if (isRealDiskPath(candidate)) return candidate;
  }

  return fileURLToPath(new URL(localRelative, callerMetaUrl));
}
