import { normalizeArgsAgainstSchema } from "./schema-normalize.ts";

export type ToolInjectMode = "none" | "callMeta" | "cellEvidence";
export type ToolResponseFormat = "raw" | "dialogEnvelope";
export type ToolReadOnlyRule = boolean | { readonly whenAbsent: readonly string[] };
export type ToolFallbackKey = "topLevelAsk" | "topLevelAdvisor";

export interface ToolAdapterSpec {
  /** Backing Pi tool name (e.g. "ask_user_question", "advisor", "acm_graft"). */
  readonly tool: string;
  /** Optional standalone codemode guest global alias (e.g. "ask", "advisor"). */
  readonly global?: string;
  /** Optional grouped namespace object on globalThis (e.g. "acm" -> globalThis.acm.<method>). */
  readonly namespace?: string;
  /** Method name attached under `namespace` (required when `namespace` is set). */
  readonly method?: string;
  /** "direct" = regular nested tool call; "terminal" = seals cell, latches batch, runs outside cell; "barrier" = runs mid-cell, latches batch, optionally clears VM, and isolates post-barrier output/errors. */
  readonly kind: "direct" | "terminal" | "barrier";
  /** Optional single positional argument key (e.g. ask(questions) -> { questions }). */
  readonly positionalArgKey?: string;
  /** Optional ordered positional argument keys (e.g. ["to", "payload"]). Extra trailing plain object merges as options. */
  readonly positionalArgs?: readonly string[];
  /** Host context payload injected into tool args when kind === "terminal". */
  readonly inject?: ToolInjectMode;
  /** How a terminal control formats its cell result text. */
  readonly responseFormat?: ToolResponseFormat;
  /** Optional fallback config flag allowing the backing tool to remain declared top-level. */
  readonly fallbackKey?: ToolFallbackKey;
  /** Read-only rule used for Effect Ledger safe_retry advice. */
  readonly readOnly?: ToolReadOnlyRule;
  /** One-line description shown under help("state") terminal/barrier controls when active. */
  readonly stateDoc?: string;
  /** Optional concise description override for help("<namespace>") and help("<adapter>"). */
  readonly helpDescription?: string;
}

export interface AdapterBindingsPayload {
  readonly globals: string[];
  readonly namespaces: Record<string, string[]>;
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
const RESERVED_PROP_NAMES = new Set(["__proto__", "constructor", "prototype", "then", "toJSON", "valueOf", "toString"]);

export function isValidAdapterGlobal(name: string): boolean {
  if (!VALID_IDENTIFIER_RE.test(name)) return false;
  if (name.startsWith("__")) return false;
  if (RESERVED_PROP_NAMES.has(name) || name in Object.prototype) return false;
  if (JS_RESERVED_AND_BUILTIN_GLOBALS.has(name)) return false;
  if (CORE_NON_ADAPTER_HOST_GLOBALS.has(name)) return false;
  return true;
}

function isValidAdapterMethod(name: string): boolean {
  return (
    VALID_IDENTIFIER_RE.test(name) &&
    !name.startsWith("__") &&
    !RESERVED_PROP_NAMES.has(name) &&
    !(name in Object.prototype)
  );
}

function normName(name: string): string {
  return name.replace(/-/g, "_");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isValidInject(val: unknown): val is ToolInjectMode {
  return val === "none" || val === "callMeta" || val === "cellEvidence";
}

function isValidResponseFormat(val: unknown): val is ToolResponseFormat {
  return val === "raw" || val === "dialogEnvelope";
}

function isValidFallbackKey(val: unknown): val is ToolFallbackKey {
  return val === "topLevelAsk" || val === "topLevelAdvisor";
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

function parsePositionalArgs(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const cleaned = val
    .filter((k): k is string => typeof k === "string")
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** Canonical guest call expression for an adapter (e.g. "acm.graft", "ask", or backing tool). */
export function adapterCallKey(adapter: ToolAdapterSpec): string {
  if (adapter.namespace && adapter.method) return `${adapter.namespace}.${adapter.method}`;
  return adapter.global ?? adapter.tool;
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
    const kind = rec.kind === "direct" || rec.kind === "terminal" || rec.kind === "barrier" ? rec.kind : prev?.kind;
    if (!kind) continue;

    const rawNs = typeof rec.namespace === "string" ? rec.namespace.trim() : "";
    const rawMethod = typeof rec.method === "string" ? rec.method.trim() : "";
    let namespace = prev?.namespace;
    let method = prev?.method;
    if (rawNs && rawMethod && isValidAdapterGlobal(rawNs) && isValidAdapterMethod(rawMethod)) {
      const nsCollidesWithGlobal = [...byTool.values()].some(
        (existing) => existing.tool !== tool && existing.global === rawNs,
      );
      const methodClaimed = [...byTool.values()].some(
        (existing) => existing.tool !== tool && existing.namespace === rawNs && existing.method === rawMethod,
      );
      if (!nsCollidesWithGlobal && !methodClaimed) {
        namespace = rawNs;
        method = rawMethod;
      }
    }

    const rawGlobal = typeof rec.global === "string" ? rec.global.trim() : "";
    const globalClaimedByOther =
      rawGlobal.length > 0 &&
      [...byTool.values()].some(
        (existing) => existing.tool !== tool && (existing.global === rawGlobal || existing.namespace === rawGlobal),
      );
    const global =
      !namespace && rawGlobal.length > 0 && isValidAdapterGlobal(rawGlobal) && !globalClaimedByOther
        ? rawGlobal
        : namespace
          ? undefined
          : prev?.global;

    const positionalArgKey =
      typeof rec.positionalArgKey === "string" && rec.positionalArgKey.trim()
        ? rec.positionalArgKey.trim()
        : prev?.positionalArgKey;
    const positionalArgs = parsePositionalArgs(rec.positionalArgs) ?? prev?.positionalArgs;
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
    const prevKey = prev ? adapterCallKey(prev) : undefined;
    const nextKey = namespace && method ? `${namespace}.${method}` : global ?? tool;
    const keyRenamed = Boolean(prevKey && prevKey !== nextKey);
    const stateDoc =
      kind === "terminal" || kind === "barrier"
        ? (explicitStateDoc ?? (keyRenamed ? undefined : prev?.stateDoc))
        : undefined;
    const explicitHelpDesc =
      typeof rec.helpDescription === "string" && rec.helpDescription.trim()
        ? rec.helpDescription.trim()
        : undefined;
    const helpDescription = explicitHelpDesc ?? (keyRenamed ? undefined : prev?.helpDescription);

    byTool.set(tool, {
      tool,
      ...(global ? { global } : {}),
      ...(namespace && method ? { namespace, method } : {}),
      kind,
      ...(positionalArgKey ? { positionalArgKey } : {}),
      ...(positionalArgs ? { positionalArgs } : {}),
      ...(inject ? { inject } : {}),
      ...(responseFormat ? { responseFormat } : {}),
      ...(fallbackKey ? { fallbackKey } : {}),
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(stateDoc ? { stateDoc } : {}),
      ...(helpDescription ? { helpDescription } : {}),
    });
  }
  return [...byTool.values()];
}

export function findExactAdapterByTool(
  toolName: string,
  adapters: readonly ToolAdapterSpec[] = DEFAULT_TOOL_ADAPTERS,
): ToolAdapterSpec | undefined {
  return adapters.find((a) => a.tool === toolName);
}

export function findAdapterByTool(
  toolName: string,
  adapters: readonly ToolAdapterSpec[] = DEFAULT_TOOL_ADAPTERS,
): ToolAdapterSpec | undefined {
  const exact = findExactAdapterByTool(toolName, adapters);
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

export function findAdapterByCallKey(
  callKey: string,
  adapters: readonly ToolAdapterSpec[] = DEFAULT_TOOL_ADAPTERS,
): ToolAdapterSpec | undefined {
  const dot = callKey.indexOf(".");
  if (dot > 0) {
    const ns = callKey.slice(0, dot);
    const method = callKey.slice(dot + 1);
    return adapters.find((a) => a.namespace === ns && a.method === method);
  }
  return findAdapterByGlobal(callKey, adapters);
}

/**
 * Maps JS call arguments from a guest adapter invocation onto the backing Pi tool's
 * named parameter object. Supports:
 * - `positionalArgs`: e.g. `acm.graft("root", payload)` or `acm.read("L42", { offset: 1 })`,
 *   while still accepting a single named object `acm.graft({ to: "root", payload })`.
 * - `positionalArgKey`: legacy single-key positional wrapper (e.g. `ask(questions)`).
 * - Default: passes first argument if it is a plain object, else `{}`.
 */
export function mapAdapterArgs(
  adapter: ToolAdapterSpec,
  callArgs: readonly unknown[],
  schemaProps?: ReadonlySet<string>,
  requiredKeys?: ReadonlySet<string>,
  parametersSchema?: unknown,
): Record<string, unknown> {
  const canPassNamedObject = (first: Record<string, unknown>, keys: readonly string[]): boolean => {
    if (keys.some((k) => k in first)) return true;
    if (!schemaProps || schemaProps.size === 0) return false;
    const objKeys = Object.keys(first);
    if (!objKeys.every((k) => schemaProps.has(k))) return false;
    const firstKeyRequired = requiredKeys ? requiredKeys.has(keys[0]!) : false;
    // Empty {} or pure options object passes through whenever the leading positional key is optional
    // (or when non-empty and requiredKeys wasn't provided by legacy callers).
    if (objKeys.length === 0) return !firstKeyRequired;
    return !firstKeyRequired;
  };

  if (adapter.positionalArgs && adapter.positionalArgs.length > 0) {
    const keys = adapter.positionalArgs;
    if (callArgs.length === 0) return {};
    const first = callArgs[0];
    if (callArgs.length === 1 && isPlainObject(first) && canPassNamedObject(first, keys)) {
      return { ...first };
    }
    const out: Record<string, unknown> = {};
    // Optional trailing options object after all positional keys
    if (callArgs.length === keys.length + 1 && isPlainObject(callArgs[keys.length])) {
      Object.assign(out, callArgs[keys.length] as Record<string, unknown>);
    }
    for (let i = 0; i < Math.min(keys.length, callArgs.length); i++) {
      if (callArgs[i] !== undefined) {
        out[keys[i]!] = callArgs[i];
      }
    }
    return out;
  }
  if (adapter.positionalArgKey) {
    const first = callArgs[0];
    const key = adapter.positionalArgKey;
    if (callArgs.length === 1 && isPlainObject(first) && canPassNamedObject(first, [key])) {
      return { ...first };
    }
    const wrappedVal = key === "questions" ? (Array.isArray(first) ? first : []) : first;
    return { [key]: wrappedVal };
  }
  const first = callArgs[0];
  if (isPlainObject(first)) return { ...first };
  if (typeof first === "string" && parametersSchema) {
    const extra = isPlainObject(callArgs[1]) ? callArgs[1] : undefined;
    const boxed = normalizeArgsAgainstSchema(first, parametersSchema, extra);
    if (isPlainObject(boxed)) return { ...boxed };
  }
  return {};
}

export function buildAdapterBindingsPayload(
  adapters: readonly ToolAdapterSpec[],
): AdapterBindingsPayload {
  const globals: string[] = [];
  const namespaces: Record<string, string[]> = Object.create(null);
  for (const a of adapters) {
    if (a.namespace && a.method) {
      if (!isValidAdapterGlobal(a.namespace) || !isValidAdapterMethod(a.method)) continue;
      const list = Object.hasOwn(namespaces, a.namespace) ? namespaces[a.namespace]! : (namespaces[a.namespace] = []);
      if (!list.includes(a.method)) list.push(a.method);
    } else if (a.global) {
      if (!isValidAdapterGlobal(a.global)) continue;
      if (!globals.includes(a.global)) globals.push(a.global);
    }
  }
  return { globals, namespaces: { ...namespaces } };
}

export function isAdapterReadOnly(adapter: ToolAdapterSpec | undefined, args: unknown): boolean {
  if (!adapter || adapter.readOnly === undefined) return false;
  if (typeof adapter.readOnly === "boolean") return adapter.readOnly;
  if (args == null || typeof args !== "object") return true;
  const rec = args as Record<string, unknown>;
  return adapter.readOnly.whenAbsent.every((key) => rec[key] === undefined);
}