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
    stateDoc: "- await new_context(opts?): schedules context rollover and appends live vars when accepted",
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
    const global = typeof rec.global === "string" && rec.global.trim() ? rec.global.trim() : prev?.global;
    const positionalArgKey =
      typeof rec.positionalArgKey === "string" && rec.positionalArgKey.trim()
        ? rec.positionalArgKey.trim()
        : prev?.positionalArgKey;
    const inject = isValidInject(rec.inject) ? rec.inject : prev?.inject;
    const responseFormat = isValidResponseFormat(rec.responseFormat) ? rec.responseFormat : prev?.responseFormat;
    const fallbackKey = isValidFallbackKey(rec.fallbackKey) ? rec.fallbackKey : prev?.fallbackKey;
    const readOnly = parseReadOnlyRule(rec.readOnly) ?? prev?.readOnly;
    const stateDoc = typeof rec.stateDoc === "string" && rec.stateDoc.trim() ? rec.stateDoc.trim() : prev?.stateDoc;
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