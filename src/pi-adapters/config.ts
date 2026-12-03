import { homedir } from "node:os";
import { join } from "node:path";
import { parseToolAdapters, type FallbackConfig, type ToolAdapterSpec } from "../catalog/index.ts";
import type { SnapshotMode } from "../continuity/index.ts";
import type { ArgRepairApi, ArgRepairConfig, ArgRepairEffort, TelemetryConfig } from "../execution/index.ts";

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
  argRepair: ArgRepairConfig;
  telemetry: TelemetryConfig;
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
    argRepair?: unknown;
    telemetry?: unknown;
  };
}

function parseArgRepairConfig(
  raw: unknown,
  baseDir: string,
  env: NodeJS.ProcessEnv,
): ArgRepairConfig {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const envEnabled = env.PI_CODEMODE_ARG_REPAIR;
  const enabled =
    envEnabled === "1" || envEnabled === "true"
      ? true
      : envEnabled === "0" || envEnabled === "false"
        ? false
        : rec.enabled === true;
  const parseEffort = (v: unknown, fallback: ArgRepairEffort): ArgRepairEffort =>
    v === "none" || v === "low" || v === "medium" || v === "high" ? v : fallback;
  const parseStringArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  const provider = typeof rec.provider === "string" && rec.provider.trim() ? rec.provider.trim() : "local-responses";
  const model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : "gpt-6-sol";
  const effort = parseEffort(rec.effort, "low");
  const api: ArgRepairApi | undefined =
    rec.api === "openai-responses" || rec.api === "openai-completions" ? rec.api : undefined;
  const timeoutMs =
    typeof rec.timeoutMs === "number" && Number.isFinite(rec.timeoutMs) && rec.timeoutMs >= 500
      ? Math.min(60_000, Math.trunc(rec.timeoutMs))
      : 10_000;
  const cachePath =
    typeof rec.cachePath === "string" && rec.cachePath.trim()
      ? rec.cachePath.trim()
      : rec.cachePath === false
        ? undefined
        : join(baseDir, "arg-repair-classify-cache.json");
  return {
    enabled,
    provider,
    model,
    effort,
    ...(typeof rec.classifyProvider === "string" && rec.classifyProvider.trim() ? { classifyProvider: rec.classifyProvider.trim() } : {}),
    ...(typeof rec.classifyModel === "string" && rec.classifyModel.trim() ? { classifyModel: rec.classifyModel.trim() } : {}),
    ...(rec.classifyEffort !== undefined ? { classifyEffort: parseEffort(rec.classifyEffort, effort) } : {}),
    ...(typeof rec.baseUrl === "string" && rec.baseUrl.trim() ? { baseUrl: rec.baseUrl.trim() } : {}),
    ...(typeof rec.apiKey === "string" && rec.apiKey.trim() ? { apiKey: rec.apiKey.trim() } : {}),
    ...(api ? { api } : {}),
    timeoutMs,
    readOnlyTools: parseStringArray(rec.readOnlyTools),
    nonReadOnlyTools: parseStringArray(rec.nonReadOnlyTools),
    ...(cachePath ? { cachePath } : {}),
  };
}

function parseTelemetryConfig(
  raw: unknown,
  baseDir: string,
  env: NodeJS.ProcessEnv,
): TelemetryConfig {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const envEnabled = env.PI_CODEMODE_TELEMETRY;
  const enabled =
    envEnabled === "1" || envEnabled === "true"
      ? true
      : envEnabled === "0" || envEnabled === "false"
        ? false
        : rec.enabled !== false;
  const dir =
    typeof rec.dir === "string" && rec.dir.trim().length > 0
      ? rec.dir.trim()
      : join(baseDir, "telemetry");
  const maxPayloadChars =
    typeof rec.maxPayloadChars === "number" && Number.isFinite(rec.maxPayloadChars) && rec.maxPayloadChars >= 120
      ? Math.min(8_000, Math.trunc(rec.maxPayloadChars))
      : 1_200;
  return { enabled, dir, maxPayloadChars };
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

  const agentDir =
    typeof env.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim().length > 0
      ? env.PI_CODING_AGENT_DIR.trim()
      : join(homedir(), ".pi", "agent");
  const baseDir =
    typeof cm.baseDir === "string" && cm.baseDir.length > 0
      ? cm.baseDir
      : join(agentDir, "codemode");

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
      typeof cm.defaultWaitForMs === "number" && Number.isFinite(cm.defaultWaitForMs) && cm.defaultWaitForMs > 0
        ? Math.min(Math.trunc(cm.defaultWaitForMs), 2_147_483_647)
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
    argRepair: parseArgRepairConfig(cm.argRepair, baseDir, env),
    telemetry: parseTelemetryConfig(cm.telemetry, baseDir, env),
  };
}
