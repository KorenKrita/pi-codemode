import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { resolveAgentDir } from "../agent-dir.ts";
export { resolveAgentDir };
import { parseToolAdapters, type FallbackConfig, type ToolAdapterSpec } from "../catalog/index.ts";
import type { SnapshotMode } from "../continuity/index.ts";
import {
  DEFAULT_CLASSIFY_CONFIG,
  DEFAULT_LLM_CONFIG,
  type ArgRepairApi,
  type ArgRepairConfig,
  type ArgRepairEffort,
  type ClassifyHelperConfig,
  type LlmHelperConfig,
  type LlmReasoningLevel,
  type TelemetryConfig,
} from "../execution/index.ts";

export type UndoStorageMode = "memory" | "encrypted-disk";

export const DEFAULT_T3_KEEPALIVE_MS = 25 * 60 * 1000;
export const T3_IDLE_CUTOFF_MS = 30 * 60 * 1000;
export const DEFAULT_VM_IDLE_HIBERNATE_MS = 3 * 60 * 1000;

export interface CodemodeConfig {
  snapshots: SnapshotMode;
  undoStorage: UndoStorageMode;
  fallback: FallbackConfig;
  toolAdapters: ToolAdapterSpec[];
  pinnedTools: string[];
  allowUnsafeLinuxSurvive: boolean;
  baseDir: string;
  jobRunDir: string;
  defaultWaitForMs: number;
  defaultCpuBudgetMs: number;
  vmIdleHibernateMs: number;
  t3KeepAliveMs: number;
  t3ColdWake: boolean;
  t3ThreadId?: string;
  t3HomeDir?: string;
  t3BinPath?: string;
  inT3: boolean;
  shellPath?: string;
  images: {
    autoResize: boolean;
    blockImages: boolean;
  };
  argRepair: ArgRepairConfig;
  telemetry: TelemetryConfig;
  classify: ClassifyHelperConfig;
  llm: LlmHelperConfig;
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
    toolAdapters?: unknown;
    pinnedTools?: unknown;
    allowUnsafeLinuxSurvive?: unknown;
    baseDir?: unknown;
    jobRunDir?: unknown;
    defaultWaitForMs?: unknown;
    defaultCpuBudgetMs?: unknown;
    vmIdleHibernateMs?: unknown;
    t3KeepAliveMs?: unknown;
    t3ColdWake?: unknown;
    t3BinPath?: unknown;
    argRepair?: unknown;
    telemetry?: unknown;
    helpers?: {
      classify?: unknown;
      llm?: unknown;
    };
    classify?: unknown;
    llm?: unknown;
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

function parseClampedInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val === "number" && Number.isFinite(val)) {
    const n = Math.trunc(val);
    if (n >= min) return Math.min(max, n);
  }
  return fallback;
}

function mergeHelperRawConfig(nested: unknown, flat: unknown): unknown {
  const n = nested && typeof nested === "object" && !Array.isArray(nested) ? (nested as Record<string, unknown>) : undefined;
  const f = flat && typeof flat === "object" && !Array.isArray(flat) ? (flat as Record<string, unknown>) : undefined;
  if (n && f) return { ...f, ...n };
  return n ?? f;
}

function parseClassifyConfig(raw: unknown, env: NodeJS.ProcessEnv): ClassifyHelperConfig {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const envEnabled = env.PI_CODEMODE_CLASSIFY;
  const enabled =
    envEnabled === "1" || envEnabled === "true"
      ? true
      : envEnabled === "0" || envEnabled === "false"
        ? false
        : rec.enabled !== false;
  const provider =
    typeof rec.provider === "string" && rec.provider.trim()
      ? rec.provider.trim()
      : DEFAULT_CLASSIFY_CONFIG.provider;
  const model =
    typeof rec.model === "string" && rec.model.trim()
      ? rec.model.trim()
      : DEFAULT_CLASSIFY_CONFIG.model;
  return {
    enabled,
    provider,
    model,
    maxConcurrency: parseClampedInt(rec.maxConcurrency, DEFAULT_CLASSIFY_CONFIG.maxConcurrency, 1, 128),
    maxCallsPerCell: parseClampedInt(rec.maxCallsPerCell, DEFAULT_CLASSIFY_CONFIG.maxCallsPerCell, 0, 10_000),
    timeoutMs: parseClampedInt(rec.timeoutMs, DEFAULT_CLASSIFY_CONFIG.timeoutMs, 500, 300_000),
  };
}

function parseLlmReasoning(v: unknown, fallback: LlmReasoningLevel): LlmReasoningLevel {
  return v === "off" || v === "minimal" || v === "low" || v === "medium" || v === "high" || v === "xhigh" || v === "max"
    ? v
    : fallback;
}

function parseLlmConfig(raw: unknown, env: NodeJS.ProcessEnv): LlmHelperConfig {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const envEnabled = env.PI_CODEMODE_LLM;
  const enabled =
    envEnabled === "1" || envEnabled === "true"
      ? true
      : envEnabled === "0" || envEnabled === "false"
        ? false
        : rec.enabled !== false;
  const provider =
    typeof rec.provider === "string" && rec.provider.trim()
      ? rec.provider.trim()
      : DEFAULT_LLM_CONFIG.provider;
  const model =
    typeof rec.model === "string" && rec.model.trim()
      ? rec.model.trim()
      : DEFAULT_LLM_CONFIG.model;
  return {
    enabled,
    provider,
    model,
    reasoning: parseLlmReasoning(rec.reasoning, DEFAULT_LLM_CONFIG.reasoning),
    maxConcurrency: parseClampedInt(rec.maxConcurrency, DEFAULT_LLM_CONFIG.maxConcurrency, 1, 64),
    maxCallsPerCell: parseClampedInt(rec.maxCallsPerCell, DEFAULT_LLM_CONFIG.maxCallsPerCell, 0, 10_000),
    timeoutMs: parseClampedInt(rec.timeoutMs, DEFAULT_LLM_CONFIG.timeoutMs, 1_000, 300_000),
    maxInputChars: parseClampedInt(rec.maxInputChars, DEFAULT_LLM_CONFIG.maxInputChars, 1_000, 2_000_000),
  };
}

function parseTelemetryConfig(
  raw: unknown,
  baseDir: string,
  env: NodeJS.ProcessEnv,
): TelemetryConfig {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const envEnabled = env.PI_CODEMODE_TELEMETRY;
  const hasExplicitEnv =
    envEnabled === "1" || envEnabled === "true" || envEnabled === "0" || envEnabled === "false";
  const enabled =
    envEnabled === "1" || envEnabled === "true"
      ? true
      : envEnabled === "0" || envEnabled === "false"
        ? false
        : rec.enabled !== false;
  const hasExplicitDir = typeof rec.dir === "string" && rec.dir.trim().length > 0;
  const dir = hasExplicitDir ? (rec.dir as string).trim() : join(baseDir, "telemetry");
  const maxPayloadChars =
    typeof rec.maxPayloadChars === "number" && Number.isFinite(rec.maxPayloadChars) && rec.maxPayloadChars >= 120
      ? Math.min(8_000, Math.trunc(rec.maxPayloadChars))
      : 1_200;
  const autoGuard = !hasExplicitEnv && typeof rec.enabled !== "boolean" && !hasExplicitDir;
  return { enabled, dir, maxPayloadChars, ...(autoGuard ? { autoGuard: true } : {}) };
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

function parseVmIdleHibernateMs(envVal: string | undefined, settingVal: unknown): number {
  if (envVal !== undefined && envVal.trim() !== "") {
    const parsed = Number(envVal);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.trunc(parsed), 2_147_483_647) : 0;
  }
  if (typeof settingVal === "number") {
    return Number.isFinite(settingVal) && settingVal > 0 ? Math.min(Math.trunc(settingVal), 2_147_483_647) : 0;
  }
  return DEFAULT_VM_IDLE_HIBERNATE_MS;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveT3BinPath(env: NodeJS.ProcessEnv, settingVal: unknown): string | undefined {
  const explicitRaw =
    typeof env.PI_CODEMODE_T3_BIN === "string" && env.PI_CODEMODE_T3_BIN.trim()
      ? env.PI_CODEMODE_T3_BIN.trim()
      : typeof settingVal === "string" && settingVal.trim()
        ? settingVal.trim()
        : "";
  if (explicitRaw) {
    const resolved = explicitRaw.startsWith("~/") ? join(homedir(), explicitRaw.slice(2)) : explicitRaw;
    return isExecutableFile(resolved) ? resolved : undefined;
  }
  const homeCandidate = join(homedir(), ".t3", "bin", "t3");
  if (isExecutableFile(homeCandidate)) return homeCandidate;
  if (process.platform !== "win32") {
    try {
      const which = spawnSync("which", ["t3"], { encoding: "utf8", timeout: 2000, windowsHide: true });
      const found = which.status === 0 ? which.stdout.trim().split(/\r?\n/)[0]?.trim() : "";
      if (found && isAbsolute(found) && isExecutableFile(found)) return found;
    } catch {
      // ignore lookup error
    }
  }
  return undefined;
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

  const agentDir = resolveAgentDir(env);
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
    },
    toolAdapters: parseToolAdapters(cm.toolAdapters),
    pinnedTools: Array.isArray(cm.pinnedTools)
      ? [...new Set(cm.pinnedTools.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean))]
      : [],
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
    vmIdleHibernateMs: parseVmIdleHibernateMs(env.PI_CODEMODE_IDLE_HIBERNATE_MS, cm.vmIdleHibernateMs),
    t3KeepAliveMs: parseKeepAliveMs(env.PI_CODEMODE_KEEPALIVE_MS, cm.t3KeepAliveMs),
    t3ColdWake: boolVal(env.PI_CODEMODE_T3_COLD_WAKE, cm.t3ColdWake),
    ...(typeof env.T3CODE_THREAD_ID === "string" && env.T3CODE_THREAD_ID.trim()
      ? { t3ThreadId: env.T3CODE_THREAD_ID.trim() }
      : {}),
    ...(typeof env.T3CODE_HOME === "string" && env.T3CODE_HOME.trim()
      ? { t3HomeDir: env.T3CODE_HOME.trim() }
      : {}),
    ...(boolVal(env.PI_CODEMODE_T3_COLD_WAKE, cm.t3ColdWake)
      ? (() => {
          const bin = resolveT3BinPath(env, cm.t3BinPath);
          return bin ? { t3BinPath: bin } : {};
        })()
      : {}),
    inT3: Boolean(env.T3_MCP_URL),
    ...(shellPath ? { shellPath } : {}),
    images: {
      autoResize: settings?.images?.autoResize !== false,
      blockImages: settings?.images?.blockImages === true,
    },
    argRepair: parseArgRepairConfig(cm.argRepair, baseDir, env),
    telemetry: parseTelemetryConfig(cm.telemetry, baseDir, env),
    classify: parseClassifyConfig(mergeHelperRawConfig(cm.helpers?.classify, cm.classify), env),
    llm: parseLlmConfig(mergeHelperRawConfig(cm.helpers?.llm, cm.llm), env),
  };
}
