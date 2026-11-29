import { homedir } from "node:os";
import { join } from "node:path";
import { parseToolAdapters, type FallbackConfig, type ToolAdapterSpec } from "../catalog/index.ts";
import type { SnapshotMode } from "../continuity/index.ts";

export type UndoStorageMode = "memory" | "encrypted-disk";

export const DEFAULT_T3_KEEPALIVE_MS = 25 * 60 * 1000;
export const T3_IDLE_CUTOFF_MS = 30 * 60 * 1000;

export interface CodemodeConfig {
  snapshots: SnapshotMode;
  undoStorage: UndoStorageMode;
  fallback: FallbackConfig;
  toolAdapters: ToolAdapterSpec[];
  allowUnsafeLinuxSurvive: boolean;
  baseDir: string;
  jobRunDir: string;
  defaultWaitForMs: number;
  defaultCpuBudgetMs: number;
  t3KeepAliveMs: number;
  inT3: boolean;
  shellPath?: string;
  images: {
    autoResize: boolean;
    blockImages: boolean;
  };
}

export interface RawSettingsLike {
  shellPath?: unknown;
  images?: {
    autoResize?: unknown;
    blockImages?: unknown;
  };
  codemode?: {
    snapshots?: unknown;
    undoStorage?: unknown;
    topLevelAsk?: unknown;
    topLevelAdvisor?: unknown;
    topLevelNewContext?: unknown;
    toolAdapters?: unknown;
    allowUnsafeLinuxSurvive?: unknown;
    baseDir?: unknown;
    jobRunDir?: unknown;
    defaultWaitForMs?: unknown;
    defaultCpuBudgetMs?: unknown;
    t3KeepAliveMs?: unknown;
  };
}

function parseKeepAliveMs(envVal: string | undefined, settingVal: unknown): number {
  if (envVal !== undefined && envVal.trim() !== "") {
    const parsed = Number(envVal);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  }
  if (typeof settingVal === "number") {
    return Number.isFinite(settingVal) && settingVal > 0 ? Math.trunc(settingVal) : 0;
  }
  return DEFAULT_T3_KEEPALIVE_MS;
}

export function resolveCodemodeConfig(
  settings?: RawSettingsLike,
  env: NodeJS.ProcessEnv = process.env,
): CodemodeConfig {
  const cm = settings?.codemode ?? {};

  const rawSnap = env.PI_CODEMODE_SNAPSHOTS ?? cm.snapshots;
  const snapshots: SnapshotMode =
    rawSnap === "on" || rawSnap === "t3" || rawSnap === "off" ? rawSnap : "off";

  const rawUndo = env.PI_CODEMODE_UNDO_STORAGE ?? cm.undoStorage;
  // Privacy alignment (SPEC §5.4): default strictly to "memory"; encrypted-disk requires explicit opt-in.
  const undoStorage: UndoStorageMode = rawUndo === "encrypted-disk" ? "encrypted-disk" : "memory";

  const boolVal = (envVal: string | undefined, settingVal: unknown): boolean => {
    if (envVal === "1" || envVal === "true") return true;
    if (envVal === "0" || envVal === "false") return false;
    return settingVal === true;
  };

  const baseDir =
    typeof cm.baseDir === "string" && cm.baseDir.length > 0
      ? cm.baseDir
      : join(homedir(), ".pi", "agent", "codemode");

  // Keep Unix socket path short (< 104 B Darwin sun_path limit, SPEC §6.3).
  const jobRunDir =
    typeof cm.jobRunDir === "string" && cm.jobRunDir.length > 0
      ? cm.jobRunDir
      : join(homedir(), ".pi", "agent", "cm", "run");

  const rawShellPath = typeof settings?.shellPath === "string" ? settings.shellPath.trim() : "";
  const shellPath = rawShellPath
    ? rawShellPath.startsWith("~/")
      ? join(homedir(), rawShellPath.slice(2))
      : rawShellPath
    : undefined;
  return {
    snapshots,
    undoStorage,
    fallback: {
      topLevelAsk: boolVal(env.PI_CODEMODE_TOP_LEVEL_ASK, cm.topLevelAsk),
      topLevelAdvisor: boolVal(env.PI_CODEMODE_TOP_LEVEL_ADVISOR, cm.topLevelAdvisor),
      topLevelNewContext: boolVal(env.PI_CODEMODE_TOP_LEVEL_NEW_CONTEXT, cm.topLevelNewContext),
    },
    toolAdapters: parseToolAdapters(cm.toolAdapters),
    allowUnsafeLinuxSurvive: boolVal(env.PI_CODEMODE_ALLOW_UNSAFE_LINUX_SURVIVE, cm.allowUnsafeLinuxSurvive),
    baseDir,
    jobRunDir,
    defaultWaitForMs:
      typeof cm.defaultWaitForMs === "number" && cm.defaultWaitForMs > 0
        ? cm.defaultWaitForMs
        : 45_000,
    defaultCpuBudgetMs:
      typeof cm.defaultCpuBudgetMs === "number" && cm.defaultCpuBudgetMs > 0
        ? cm.defaultCpuBudgetMs
        : 30_000,
    t3KeepAliveMs: parseKeepAliveMs(env.PI_CODEMODE_KEEPALIVE_MS, cm.t3KeepAliveMs),
    inT3: Boolean(env.T3_MCP_URL),
    ...(shellPath ? { shellPath } : {}),
    images: {
      autoResize: settings?.images?.autoResize !== false,
      blockImages: settings?.images?.blockImages === true,
    },
  };
}
