export interface LoadoutToolInfo {
  name: string;
  description?: string;
  parameters?: unknown;
  outputSchema?: unknown;
}

export interface LoadoutInput {
  declared: LoadoutToolInfo[];
  callable: LoadoutToolInfo[];
  registered: LoadoutToolInfo[];
  getExposure(name: string): string | undefined;
  getNamespace(name: string): string | undefined;
  getPromptGuidelines(name: string): string[];
}

/** Pi's prepareLoadout also accepts named namespace metadata and readonly arrays. */
export type CatalogNamespace = string | {
  name: string;
  aliases?: readonly string[];
  description?: string;
  instructions?: string;
};
export type CatalogNamespaceLookup = (name: string) => CatalogNamespace | undefined;

export interface PrepareLoadoutInput {
  readonly declared: readonly LoadoutToolInfo[];
  readonly callable: readonly LoadoutToolInfo[];
  readonly registered: readonly LoadoutToolInfo[];
  getExposure(name: string): string | undefined;
  getNamespace: CatalogNamespaceLookup;
  getPromptGuidelines(name: string): readonly string[];
}

export function namespaceName(namespace: CatalogNamespace | undefined): string | undefined {
  return typeof namespace === "string" ? namespace : namespace?.name;
}

export interface FallbackConfig {
  topLevelAsk?: boolean;
  topLevelAdvisor?: boolean;
  topLevelNewContext?: boolean;
}

export interface LoadoutBuildOptions {
  fallback?: FallbackConfig;
  branchHistoricalToolNames?: Iterable<string>;
  hasMcpServersSection?: boolean;
  t3IndexPrefixes?: string[];
}

export interface IndexedExternalTool {
  name: string;
  scriptName: string;
  summary: string;
}

export interface CodemodeLoadout {
  hiddenDeclarations: string[];
  description: string;
  indexedExternalTools: IndexedExternalTool[];
  preservedGuidelines: Array<{ toolName: string; guidelines: string[] }>;
}

export const CORE_CODEMODE_DESCRIPTION = [
  "Run JavaScript with tools/mcp and $; read, edit, write, modify, grep, find; preview, vars, ask, keep.",
  "Quick signatures:",
  "- Files: read(path, { offset?, limit?, lineNumbers? }) -> string (1-based offset, raw text unless lineNumbers: true); read.json / read.lines / read.hex; write(path, content) (auto-creates parent dirs) / write.json; edit(path, old, new | [[old,new]...]); modify(path, lfText => nextLf).",
  "- Search: grep(pattern, pathOrOpts?) -> string; find(pattern, pathOrOpts?) -> string; find.paths(...) -> string[].",
  "- Shell: $(cmd).text() | .lines() | .json() | .nothrow() | .waitFor(ms) (single command shorthand: `return await $(\"...\").text()`; stderr is merged into output); jobs() / job(id).",
  "- MCP & tools: mcp(ns).method(args) and tools.<name>(args) return unwrapped objects/strings directly (no .structuredContent or .content[0].text wrapper). Use describeNamespace(ns), describeTool(name, { signatureOnly? }), searchTools(q).",
  "Use edit for exact, unique replacements and modify for computed changes. For backslashes or backticks use a postlude raw block (a literal mechanism, not a third editor).",
  'help() lists all helpers; use help("files" | "jobs" | "state" | "mcp") for details.',
].join("\n");

const FALLBACK_TOOLS = {
  topLevelAsk: "ask_user_question",
  topLevelAdvisor: "advisor",
  topLevelNewContext: "new_context",
} as const;

const WRAPPED_TOOLS = new Set([
  "read", "write", "edit", "bash", "powershell", "grep", "find", "ls",
  "codemode", "tool_search",
]);
const TERMINAL_CONTROLS = new Set([...Object.values(FALLBACK_TOOLS), "ask"]);

export function scriptToolName(name: string): string {
  return name.replace(/-/g, "_");
}

export function isCallableExposure(exposure: string | undefined): boolean {
  return exposure !== "hidden" && exposure !== "model-only" && exposure !== "deferred";
}

export function isDiscoverableExposure(exposure: string | undefined): boolean {
  return exposure !== "hidden" && exposure !== "model-only";
}

function firstSentence(description = ""): string {
  const compact = description.trim().replace(/\s+/g, " ");
  const end = compact.search(/[.!?](?=\s|$)/);
  const sentence = end === -1 ? compact : compact.slice(0, end + 1);
  return sentence.length > 250 ? sentence.slice(0, 249).trimEnd() + "…" : sentence;
}

export function buildCodemodeLoadout(loadout: PrepareLoadoutInput, opts: LoadoutBuildOptions = {}): CodemodeLoadout {
  const hidden = new Set([
    ...loadout.registered.map(({ name }) => name),
    ...(opts.branchHistoricalToolNames ?? []),
  ]);
  hidden.delete("codemode");
  const liveNames = new Set([
    ...loadout.registered.map(({ name }) => name),
    ...loadout.callable.map(({ name }) => name),
  ]);
  for (const flag of Object.keys(FALLBACK_TOOLS) as Array<keyof FallbackConfig>) {
    if (opts.fallback?.[flag] && liveNames.has(FALLBACK_TOOLS[flag])) {
      hidden.delete(FALLBACK_TOOLS[flag]);
    }
  }

  const declared = new Set(loadout.declared.map(({ name }) => name));
  const callable = new Map(loadout.callable.map((tool) => [tool.name, tool]));
  const t3Prefixes = opts.t3IndexPrefixes ?? ["mcp__t3-code__"];
  const indexedExternalTools: IndexedExternalTool[] = [];
  const preservedGuidelines: CodemodeLoadout["preservedGuidelines"] = [];
  for (const name of [...callable.keys()].sort()) {
    const exposure = loadout.getExposure(name);
    if (!isCallableExposure(exposure) || (exposure === "direct" && !declared.has(name))) continue;

    const guidelines = [...new Set(loadout.getPromptGuidelines(name))];
    if (guidelines.length) preservedGuidelines.push({ toolName: name, guidelines });

    if ((declared.has(name) && !hidden.has(name)) || WRAPPED_TOOLS.has(name) || TERMINAL_CONTROLS.has(scriptToolName(name))) continue;
    const namespace = namespaceName(loadout.getNamespace(name));
    if (
      opts.hasMcpServersSection !== false &&
      exposure !== "direct" &&
      namespace &&
      (name.startsWith("mcp__") || namespace.startsWith("mcp__"))
    ) continue;
    if (t3Prefixes.some((prefix) => name.startsWith(prefix))) continue;
    indexedExternalTools.push({
      name,
      scriptName: scriptToolName(name),
      summary: firstSentence(callable.get(name)?.description),
    });
  }

  const sections = [CORE_CODEMODE_DESCRIPTION];
  if (indexedExternalTools.length) {
    sections.push([
      "External tools (tools):",
      ...indexedExternalTools.map(({ scriptName, summary }) =>
        summary ? `- ${scriptName}: ${summary}` : `- ${scriptName}`),
    ].join("\n"));
  }
  if (preservedGuidelines.length) {
    sections.push([
      "Tool guidelines:",
      ...preservedGuidelines.flatMap(({ toolName, guidelines }) => [`${toolName}:`, ...guidelines]),
    ].join("\n"));
  }
  return { hiddenDeclarations: [...hidden].sort(), description: sections.join("\n\n"), indexedExternalTools, preservedGuidelines };
}
