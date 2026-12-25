import { accessSync, constants as fsConstants, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface ResolvedRuntime {
  execPath: string;
  isFallbackSelf: boolean;
}

export interface ResolveRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  currentExecPath?: string;
  bypassCache?: boolean;
}

interface RuntimeCacheEntry {
  cacheKey: string;
  resolvedExecPath: string;
  overrideEntryPath?: string;
  isFallbackSelf: boolean;
}

const KNOWN_SHIM_BASENAMES = new Set([
  "mise",
  "mise.exe",
  "asdf",
  "volta",
  "volta.exe",
  "volta-shim",
  "volta-shim.exe",
  "sh",
  "bash",
  "dash",
  "zsh",
  "cmd.exe",
]);

let cachedRuntime: RuntimeCacheEntry | null = null;

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      accessSync(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function compareVersionDesc(a: string, b: string): number {
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

/**
 * If `candidate` is a mise shim (`<miseData>/shims/bun` -> `mise`), resolve it directly
 * to the underlying real `bun` binary under `<miseData>/installs/bun/...` without spawning mise.
 */
function unwrapMiseShim(candidate: string, platform: NodeJS.Platform): string {
  const exeName = platform === "win32" ? "bun.exe" : "bun";
  const realTarget = safeRealpath(candidate);
  const realBase = basename(realTarget).toLowerCase();
  if (realBase !== "mise" && realBase !== "mise.exe") {
    return candidate;
  }
  const parentDir = dirname(candidate);
  if (basename(parentDir).toLowerCase() !== "shims") {
    return candidate;
  }
  const miseRoot = dirname(parentDir);
  const installsBunDir = join(miseRoot, "installs", "bun");

  for (const alias of ["global", "latest"]) {
    const direct = join(installsBunDir, alias, "bin", exeName);
    if (isExecutableFile(direct, platform)) {
      const targetBase = basename(safeRealpath(direct)).toLowerCase();
      if (!KNOWN_SHIM_BASENAMES.has(targetBase)) {
        return direct;
      }
    }
  }

  try {
    const entries = readdirSync(installsBunDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory() || ent.isSymbolicLink())
      .map((ent) => ent.name)
      .sort(compareVersionDesc);
    for (const name of entries) {
      const direct = join(installsBunDir, name, "bin", exeName);
      if (isExecutableFile(direct, platform)) {
        const targetBase = basename(safeRealpath(direct)).toLowerCase();
        if (!KNOWN_SHIM_BASENAMES.has(targetBase)) {
          return direct;
        }
      }
    }
  } catch {
    // Fall back to the shim itself; vm-host init will still report the real execPath.
  }

  return candidate;
}

function isAbsoluteForPlatform(path: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
  }
  return isAbsolute(path);
}

function collectExecutablesOnPath(exeName: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const pathEnv = platform === "win32" ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
  const sep = platform === "win32" ? ";" : ":";
  const matches: string[] = [];
  for (const rawEntry of pathEnv.split(sep)) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !isAbsoluteForPlatform(dir, platform)) continue;
    const candidate = join(dir, exeName);
    if (isExecutableFile(candidate, platform)) {
      matches.push(candidate);
    }
  }
  return matches;
}

function collectFallbackBunCandidates(home: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    return [
      join(home, ".bun", "bin", "bun.exe"),
      join(home, "AppData", "Local", "mise", "installs", "bun", "global", "bin", "bun.exe"),
      join(home, "AppData", "Local", "mise", "installs", "bun", "latest", "bin", "bun.exe"),
      join(home, "AppData", "Local", "mise", "shims", "bun.exe"),
    ];
  }
  return [
    join(home, ".local", "share", "mise", "installs", "bun", "global", "bin", "bun"),
    join(home, ".local", "share", "mise", "installs", "bun", "latest", "bin", "bun"),
    join(home, ".local", "share", "mise", "shims", "bun"),
    join(home, ".bun", "bin", "bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
    join(home, ".local", "bin", "bun"),
  ];
}

export function isLikelyShimPath(execPath: string): boolean {
  const realBase = basename(safeRealpath(execPath)).toLowerCase();
  if (KNOWN_SHIM_BASENAMES.has(realBase)) return true;
  const parentBase = basename(dirname(execPath)).toLowerCase();
  return parentBase === "shims";
}

function buildCacheKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, currentExecPath: string): string {
  const pathVal = platform === "win32" ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
  return JSON.stringify([env.PI_CODEMODE_RUNTIME ?? "", pathVal, currentExecPath]);
}

/**
 * Resolve the JS/TS runtime used to spawn `vm-host.ts` and `supervisor.ts`.
 *
 * Order:
 * 1. Explicit `PI_CODEMODE_RUNTIME` override (env var)
 * 2. External `bun` from `PATH` (bypassing mise shims directly when possible)
 * 3. External `bun` from standard install locations (for GUI hosts with a minimal PATH)
 * 4. Fallback to `process.execPath` with `BUN_BE_BUN=1` (zero-external-dependency mode)
 */
export function resolveChildRuntime(options: ResolveRuntimeOptions = {}): ResolvedRuntime {
  const useCache =
    !options.bypassCache &&
    options.env === undefined &&
    options.platform === undefined &&
    options.homeDir === undefined &&
    options.currentExecPath === undefined;

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const currentExecPath = options.currentExecPath ?? process.execPath;
  const cacheKey = useCache ? buildCacheKey(env, platform, currentExecPath) : "";

  if (useCache && cachedRuntime && cachedRuntime.cacheKey === cacheKey) {
    const targetValid = isExecutableFile(cachedRuntime.resolvedExecPath, platform);
    const entryValid =
      !cachedRuntime.overrideEntryPath || isExecutableFile(cachedRuntime.overrideEntryPath, platform);
    if (targetValid && entryValid) {
      return {
        execPath: cachedRuntime.resolvedExecPath,
        isFallbackSelf: cachedRuntime.isFallbackSelf,
      };
    }
    cachedRuntime = null;
  }

  const overrideRaw = env.PI_CODEMODE_RUNTIME?.trim();
  if (overrideRaw) {
    let resolvedOverride = overrideRaw;
    let overrideEntryPath: string | undefined;
    if (isAbsoluteForPlatform(overrideRaw, platform)) {
      if (isExecutableFile(overrideRaw, platform)) {
        overrideEntryPath = overrideRaw;
        resolvedOverride = unwrapMiseShim(overrideRaw, platform);
      }
    } else if (!overrideRaw.includes("/") && !overrideRaw.includes("\\")) {
      const found = collectExecutablesOnPath(overrideRaw, env, platform)[0];
      if (!found) {
        throw new Error(
          `PI_CODEMODE_RUNTIME command "${overrideRaw}" not found in absolute PATH entries (runtime=${overrideRaw})`,
        );
      }
      overrideEntryPath = found;
      resolvedOverride = unwrapMiseShim(found, platform);
    }
    const isFallbackSelf = safeRealpath(resolvedOverride) === safeRealpath(currentExecPath);
    if (useCache && isExecutableFile(resolvedOverride, platform)) {
      cachedRuntime = {
        cacheKey,
        resolvedExecPath: resolvedOverride,
        ...(overrideEntryPath ? { overrideEntryPath } : {}),
        isFallbackSelf,
      };
    }
    return { execPath: resolvedOverride, isFallbackSelf };
  }

  const exeName = platform === "win32" ? "bun.exe" : "bun";
  const currentReal = safeRealpath(currentExecPath);
  const currentBase = basename(currentReal).toLowerCase();
  const currentIsNonBunHost = currentBase !== "bun" && currentBase !== "bun.exe";

  const tryCandidate = (candidate: string): ResolvedRuntime | null => {
    if (!isExecutableFile(candidate, platform)) return null;
    const unwrapped = unwrapMiseShim(candidate, platform);
    if (!isExecutableFile(unwrapped, platform)) return null;
    if (currentIsNonBunHost && safeRealpath(unwrapped) === currentReal) {
      return null;
    }
    if (useCache) {
      cachedRuntime = {
        cacheKey,
        resolvedExecPath: unwrapped,
        isFallbackSelf: false,
      };
    }
    return { execPath: unwrapped, isFallbackSelf: false };
  };

  for (const onPath of collectExecutablesOnPath(exeName, env, platform)) {
    const resolved = tryCandidate(onPath);
    if (resolved) return resolved;
  }

  for (const fallbackCandidate of collectFallbackBunCandidates(home, platform)) {
    const resolved = tryCandidate(fallbackCandidate);
    if (resolved) return resolved;
  }

  const fallbackResult: ResolvedRuntime = { execPath: currentExecPath, isFallbackSelf: true };
  if (useCache) {
    cachedRuntime = {
      cacheKey,
      resolvedExecPath: currentExecPath,
      isFallbackSelf: true,
    };
  }
  return fallbackResult;
}

/**
 * Upgrade the cached runtime path when a child process started via an unknown shim
 * (e.g. asdf/volta/wrapper) reports its underlying `process.execPath` during init.
 */
export function recordObservedRuntimeExecPath(
  requestedExecPath: string,
  observedExecPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!cachedRuntime || cachedRuntime.isFallbackSelf) return;
  if (!observedExecPath || !isAbsoluteForPlatform(observedExecPath, platform)) return;
  if (!isExecutableFile(observedExecPath, platform)) return;
  if (isLikelyShimPath(observedExecPath)) return;
  // Preserve stable symlinks (e.g. mise global/bin/bun -> 1.5.0/bin/bun) when they already target the same binary.
  if (safeRealpath(requestedExecPath) === safeRealpath(observedExecPath)) return;
  if (cachedRuntime.resolvedExecPath !== requestedExecPath) {
    return;
  }
  cachedRuntime.resolvedExecPath = observedExecPath;
}

export function resetResolvedRuntimeCache(): void {
  cachedRuntime = null;
}