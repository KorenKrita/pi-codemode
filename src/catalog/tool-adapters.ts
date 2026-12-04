export type ToolInjectMode = "none" | "callMeta" | "cellEvidence";
export type ToolResponseFormat = "raw" | "dialogEnvelope" | "appendVars";
export type ToolReadOnlyRule = boolean | { readonly whenAbsent: readonly string[] };
export type ToolFallbackKey = "topLevelAsk" | "topLevelAdvisor" | "topLevelNewContext";

export interface ToolAdapterSpec {
  /** Backing Pi tool name (e.g. "ask_user_question", "advisor", "new_context", "notes", "history"). */
  readonly tool: string;
  /** Optional codemode guest global alias (e.g. "ask", "advisor", "new_context", "notes", "history"). */
  readonly global?: string;
  /** "direct" = regular nested tool call; "terminal" = seals cell, latches batch, runs outside cell. */
  readonly kind: "direct" | "terminal";
  /** Optional key used when a caller passes a single positional argument (e.g. ask(questions) -> { questions }). */
  readonly positionalArgKey?: string;
  /** Host context payload injected into tool args when kind === "terminal". */
  readonly inject?: ToolInjectMode;
  /** How a terminal control formats its cell result text. */
  readonly responseFormat?: ToolResponseFormat;
  /** Optional fallback config flag allowing the backing tool to remain declared top-level. */
  readonly fallbackKey?: ToolFallbackKey;
  /** Read-only rule used for Effect Ledger safe_retry advice. */
  readonly readOnly?: ToolReadOnlyRule;
  /** One-line description shown under help("state") terminal controls when active. */
  readonly stateDoc?: string;
}

export const DEFAULT_TOOL_ADAPTERS: readonly ToolAdapterSpec[] = [
  {
    tool: "ask_user_question",
    global: "ask",
    kind: "terminal",
    positionalArgKey: "questions",
    inject: "callMeta",
    responseFormat: "dialogEnvelope",
    fallbackKey: "topLevelAsk",
    stateDoc: "- await ask(questions): prompts the user and returns structured { status, dialogId, response } as the cell result",
  },
  {
    tool: "advisor",
    global: "advisor",
    kind: "terminal",
    inject: "cellEvidence",
    responseFormat: "raw",
    fallbackKey: "topLevelAdvisor",
    stateDoc: "- await advisor(): forwards cell outputs + effect ledger to advisor and returns its reply as the cell result",
  },
  {
    tool: "new_context",
    global: "new_context",
    kind: "terminal",
    inject: "none",
    responseFormat: "appendVars",
    fallbackKey: "topLevelNewContext",
    stateDoc: "- await new_context(opts): terminal control (seals cell); schedules a structured context rollover (use help(\"new_context\") or describeTool(\"new_context\") for active parameters)",
  },
  {
    tool: "notes",
    global: "notes",
    kind: "direct",
    readOnly: { whenAbsent: ["sections", "replaceAll", "reviewed"] },
  },
  {
    tool: "history",
    global: "history",
    kind: "direct",
    readOnly: true,
  },
];

import { HOST_GLOBAL_NAMES } from "../source/reserved.ts";

const DEFAULT_ADAPTER_GLOBALS = new Set(
  DEFAULT_TOOL_ADAPTERS.flatMap((a) => (a.global ? [a.global] : [])),
);

const JS_RESERVED_AND_BUILTIN_GLOBALS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if",
  "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw",
  "true", "try", "typeof", "var", "void", "while", "with", "yield", "let", "static",
  "implements", "interface", "package", "private", "protected", "public", "await", "async",
  "eval", "arguments", "keep_save",
  "globalThis", "Object", "Array", "Function", "Promise", "JSON", "Math", "Date", "RegExp",
  "Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError",
  "InternalError", "AggregateError", "SuppressedError", "Iterator", "queueMicrotask",
  "DisposableStack", "AsyncDisposableStack", "WeakRef", "FinalizationRegistry", "DOMException",
  "Map", "Set", "WeakMap", "WeakSet", "Symbol", "Proxy", "Reflect", "URL", "URLSearchParams",
  "TextEncoder", "TextDecoder", "crypto", "Crypto", "SubtleCrypto", "CryptoKey",
  "structuredClone", "performance", "atob", "btoa",
  "Uint8Array", "Uint8ClampedArray", "Int8Array", "Uint16Array", "Int16Array",
  "Uint32Array", "Int32Array", "BigInt64Array", "BigUint64Array",
  "Float16Array", "Float32Array", "Float64Array", "ArrayBuffer", "SharedArrayBuffer",
  "DataView", "Atomics", "WebAssembly", "Buffer", "Number", "String", "Boolean", "BigInt",
  "undefined", "NaN", "Infinity", "parseInt", "parseFloat", "isNaN", "isFinite",
  "encodeURI", "decodeURI", "encodeURIComponent", "decodeURIComponent", "escape", "unescape",
]);

const CORE_NON_ADAPTER_HOST_GLOBALS: ReadonlySet<string> = new Set<string>(
  HOST_GLOBAL_NAMES.filter((n) => !DEFAULT_ADAPTER_GLOBALS.has(n)),
);

const VALID_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function isValidAdapterGlobal(name: string): boolean {
  if (!VALID_IDENTIFIER_RE.test(name)) return false;
  if (name.startsWith("__")) return false;
  if (JS_RESERVED_AND_BUILTIN_GLOBALS.has(name)) return false;
  if (CORE_NON_ADAPTER_HOST_GLOBALS.has(name)) return false;
  return true;
}

function normName(name: string): string {
  return name.replace(/-/g, "_");
}

function isValidInject(val: unknown): val is ToolInjectMode {
  return val === "none" || val === "callMeta" || val === "cellEvidence";
}

function isValidResponseFormat(val: unknown): val is ToolResponseFormat {
  return val === "raw" || val === "dialogEnvelope" || val === "appendVars";
}

function isValidFallbackKey(val: unknown): val is ToolFallbackKey {
  return val === "topLevelAsk" || val === "topLevelAdvisor" || val === "topLevelNewContext";
}

function parseReadOnlyRule(val: unknown): ToolReadOnlyRule | undefined {
  if (typeof val === "boolean") return val;
  if (val && typeof val === "object" && "whenAbsent" in val) {
    const rawList = (val as { whenAbsent?: unknown }).whenAbsent;
    if (Array.isArray(rawList) && rawList.every((k) => typeof k === "string" && k.length > 0)) {
      return { whenAbsent: [...rawList] };
    }
  }
  return undefined;
}

/**
 * Merges optional external `codemode.toolAdapters` entries from settings.json on top
 * of DEFAULT_TOOL_ADAPTERS by tool name. Passing `{ tool, disabled: true }` removes
 * a default adapter.
 */
export function parseToolAdapters(raw: unknown): ToolAdapterSpec[] {
  const byTool = new Map<string, ToolAdapterSpec>();
  for (const spec of DEFAULT_TOOL_ADAPTERS) {
    byTool.set(spec.tool, spec);
  }
  if (!Array.isArray(raw)) {
    return [...byTool.values()];
  }
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const tool = typeof rec.tool === "string" ? rec.tool.trim() : "";
    if (!tool) continue;
    if (rec.disabled === true) {
      byTool.delete(tool);
      continue;
    }
    const prev = byTool.get(tool);
    const kind = rec.kind === "direct" || rec.kind === "terminal" ? rec.kind : prev?.kind;
    if (!kind) continue;
    const rawGlobal = typeof rec.global === "string" ? rec.global.trim() : "";
    const globalClaimedByOther =
      rawGlobal.length > 0 &&
      [...byTool.values()].some((existing) => existing.tool !== tool && existing.global === rawGlobal);
    const global =
      rawGlobal.length > 0 && isValidAdapterGlobal(rawGlobal) && !globalClaimedByOther
        ? rawGlobal
        : prev?.global;
    const positionalArgKey =
      typeof rec.positionalArgKey === "string" && rec.positionalArgKey.trim()
        ? rec.positionalArgKey.trim()
        : prev?.positionalArgKey;
    const inject = kind === "terminal" ? (isValidInject(rec.inject) ? rec.inject : prev?.inject) : undefined;
    const responseFormat =
      kind === "terminal"
        ? (isValidResponseFormat(rec.responseFormat) ? rec.responseFormat : prev?.responseFormat)
        : undefined;
    const fallbackKey =
      kind === "terminal"
        ? (isValidFallbackKey(rec.fallbackKey) ? rec.fallbackKey : prev?.fallbackKey)
        : undefined;
    const readOnly = parseReadOnlyRule(rec.readOnly) ?? prev?.readOnly;
    const explicitStateDoc = typeof rec.stateDoc === "string" && rec.stateDoc.trim() ? rec.stateDoc.trim() : undefined;
    const globalRenamed = Boolean(prev?.global && global && global !== prev.global);
    const stateDoc =
      kind === "terminal"
        ? (explicitStateDoc ?? (globalRenamed ? undefined : prev?.stateDoc))
        : undefined;
    byTool.set(tool, {
      tool,
      ...(global ? { global } : {}),
      kind,
      ...(positionalArgKey ? { positionalArgKey } : {}),
      ...(inject ? { inject } : {}),
      ...(responseFormat ? { responseFormat } : {}),
      ...(fallbackKey ? { fallbackKey } : {}),
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(stateDoc ? { stateDoc } : {}),
    });
  }
  return [...byTool.values()];
}

export function findAdapterByTool(
  toolName: string,
  adapters: readonly ToolAdapterSpec[] = DEFAULT_TOOL_ADAPTERS,
): ToolAdapterSpec | undefined {
  const exact = adapters.find((a) => a.tool === toolName);
  if (exact) return exact;
  const normalized = normName(toolName);
  return adapters.find((a) => normName(a.tool) === normalized);
}

export function findAdapterByGlobal(
  globalName: string,
  adapters: readonly ToolAdapterSpec[] = DEFAULT_TOOL_ADAPTERS,
): ToolAdapterSpec | undefined {
  return adapters.find((a) => a.global === globalName);
}

export function isAdapterReadOnly(adapter: ToolAdapterSpec | undefined, args: unknown): boolean {
  if (!adapter || adapter.readOnly === undefined) return false;
  if (typeof adapter.readOnly === "boolean") return adapter.readOnly;
  if (args == null || typeof args !== "object") return true;
  const rec = args as Record<string, unknown>;
  return adapter.readOnly.whenAbsent.every((key) => rec[key] === undefined);
}