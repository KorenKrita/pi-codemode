import { DEFAULT_TOOL_ADAPTERS, type ToolAdapterSpec } from "./tool-adapters.ts";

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
  toolAdapters?: readonly ToolAdapterSpec[];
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

function isAdapterLive(adapter: ToolAdapterSpec, liveToolNames?: ReadonlySet<string>): boolean {
  if (!liveToolNames) return true;
  return liveToolNames.has(adapter.tool) || liveToolNames.has(scriptToolName(adapter.tool));
}

const CORE_GREP_SIG =
  "await grep(pattern, pathOrOpts?) | grep({ pattern, path?, glob?, exclude?, context?, limit?, cursor?, literal?, regex?, ignoreCase?, caseSensitive?, structured?, includeRaw? }): Promise<string | { matches: Array<{ file, line, text }>, suggestions?, cursor?, truncated, raw? }> (paths in cwd are relative, external FFF paths are absolute; literal/regex auto-detect unless set; structured matches preserve verbatim indentation; FFF may finish the last file past limit, so follow cursor until absent)";
const CORE_FIND_SIG =
  "await find(patternOrOpts, pathOrOpts?): Promise<string | { paths, cursor?, truncated, raw? }> supports { path?, glob?, pattern?, exclude?, limit?, cursor?, structured?, includeRaw? } (omitting pattern defaults to ''; path takes a dir or glob); find.paths(...) returns a single-page string[] (use find({ ..., structured: true }) to paginate)";
const CORE_FFIND_SIG =
  "await ffind(pattern, { path?, exclude?, limit?, cursor?, structured? }?)";

export function buildCoreCodemodeDescription(
  liveToolNames?: ReadonlySet<string>,
  adapters: readonly ToolAdapterSpec[] = DEFAULT_TOOL_ADAPTERS,
): string {
  const activeTerminals = adapters.filter((a) => a.kind === "terminal" && isAdapterLive(a, liveToolNames));
  const activeDirectGlobals = adapters.filter((a) => a.kind === "direct" && a.global && isAdapterLive(a, liveToolNames));
  const hasAsk = activeTerminals.some((a) => a.global === "ask");
  const hasGrep = !liveToolNames || liveToolNames.has("grep");
  const hasFind = !liveToolNames || liveToolNames.has("find");
  const hasFfind = !liveToolNames || liveToolNames.has("ffind") || liveToolNames.has("find");
  const hasAnySearch = hasGrep || hasFind || hasFfind;
  const fileAndSearchTools = [
    "read",
    "edit",
    "write",
    "modify",
    "trash",
    ...(hasGrep ? ["grep"] : []),
    ...(hasFind ? ["find"] : []),
  ].join(", ");
  const searchParts = [
    ...(hasGrep ? [CORE_GREP_SIG] : []),
    ...(hasFind ? [CORE_FIND_SIG] : []),
    ...(hasFfind ? [CORE_FFIND_SIG] : []),
  ];
  const terminalLabels = [...activeTerminals.map((a) => a.global ?? `tools.${scriptToolName(a.tool)}`), "keep.save"];
  const directClause =
    activeDirectGlobals.length > 0
      ? `; ${activeDirectGlobals.map((a) => `${a.global}(...)`).join(" & ")} ${activeDirectGlobals.length === 1 ? "is also a direct global" : "are also direct globals"}`
      : "";
  return [
    `Run JavaScript with tools/mcp and $; ${fileAndSearchTools}; preview, table, diff, vars, ${hasAsk ? "ask, " : ""}keep.`,
    `Quick signatures (all I/O${hasAnySearch ? ", search" : ""} & formatting helpers are async — use await):`,
    "- Read: await read(path, { offset?, limit?, lineNumbers?, attach?, includeData? }): Promise<string | { text, attached, images }> (1-based offset; whole-file text preserves BOM & CRLF; offset/limit slices and read.lines normalize CRLF to LF keeping BOM, while lineNumbers: true also strips leading UTF-8 BOM on line 1; images attach natively and omit base64 unless includeData: true); read.json(path) / read.lines(path, start?, end?) / read.hex(path, { offsetBytes?, maxBytes? }): Promise<string> (lowercase hex).",
    "- Write & edit: await write(path, content) (auto-creates parent dirs; returns { path, hash, preHash, bytes, hasBom, lineEndings }, SHA-256 hex) / write.json / write.bytes(path, Uint8Array | number[]) / write.base64(path, b64); await edit(path, old, new | [[old,new]...]); await modify(path, lfText => nextLf) (preserves BOM & per-line EOL); await undo(path, steps?) (returns { undone, deleted, restoredHash, ... }; undoing a created file deletes it) / undo.list(path?); await trash(path, { ignoreMissing? }) (safe Trash move without shell quoting; throws ENOENT if missing unless { ignoreMissing: true }; returns { trashed, path, resolvedPath, existedBefore }).",
    ...(searchParts.length > 0 ? [`- Search: ${searchParts.join("; ")}.`] : []),
    "- Shell: await $(cmd).cwd(dir).text() | .lines() | .json() merge stderr, throw on non-zero exit unless .nothrow() is chained (e.g. $(cmd).nothrow().text()), and return string/string[]/value directly (.text() strips one trailing newline); await $(cmd).background({ wake: true }) to return a handle and request a completion follow-up, or { wake: false } to stay silent; await $(cmd) / .nothrow() / .quiet() / .waitFor(ms) resolves to { jobId, state, exitCode?, output } (exitCode omitted while running; do not call .text() on the resolved object; handle methods: .status(), .tail(), .waitFor(ms) -> { outcome, jobId, state, exitCode?, output?, reachable }, .kill()); await jobs({ running? }) / job(id).",
    "- State: vars() (sync; prior cells' bindings + current keep(); use `{ ... }` block scope for temporary large values), forget(name) / forget.all() (sync; in-scope names stay lexically bound until next cell; forget.all() suppresses publishing new vars from that cell), await keep(name, fn) (pure fn — registers name directly, call name(...), not return value), await store(k, v) / store.delete / store.keys / store.clear / await load(k), await recycle().",
    "- Output: text(val) (do not declare top-level variables with reserved host global names like text, raw, read, write, edit, grep, find, trash; prefer text(str) for large multiline source instead of JSON-wrapping), await image(dataUrl | block). Formatters return strings (do not auto-print): await preview(v) (JSON-quoted/escaped string summary; depth-0 strings keep up to 800 chars), await table(rows), await diff(a, b, { showFormat?, patch? }) (# format headers on BOM/EOL diff, always with showFormat: true, or strict unified diff with patch: true).",
    `- Errors & controls: file${hasAnySearch ? "/search" : ""}/shell errors carry structured err.code & err.toolName (e.g. ENOENT on nonexistent concrete paths). Terminal controls (${terminalLabels.join(" / ")}) seal immediately, do not resume guest code, and return their outcome as the cell result.`,
    `- MCP & discovery: await mcp(ns).method(args) and tools.<name>(args) return unwrapped objects/strings directly${directClause}. Sync: ALL_TOOLS ({ call, name, scriptName, params?, description, namespace? }[]). Async: await help(topicOrGlobal?) / describeNamespace(ns?, { filter?, prefix?, namesOnly?, limit?, full?, structured? }) / describeTool(nameOrNsDotMethod, { signatureOnly?, argsOnly? }) (signatureOnly keeps compact param comments + return type; argsOnly keeps full param comments and omits return type); await searchTools(q, { namespace?, limit?, matchNameOnly?, namesOnly?, compact? }) -> array (namesOnly returns { call }[]; compact returns { call, params? }[]); await describeTool.schema(name) -> JSON schema.`,
    'Use edit for exact, unique replacements and modify for computed changes. For backslashes or backticks use sync raw("NAME") / raw.NAME with a postlude block === raw:NAME === ... === end:NAME === (a literal mechanism, not a third editor).',
    'help() lists all helpers; use help("files" | "jobs" | "state" | "mcp" | "output") for details.',
  ].join("\n");
}

export const CORE_CODEMODE_DESCRIPTION = buildCoreCodemodeDescription();

const WRAPPED_TOOLS = new Set([
  "read", "write", "edit", "bash", "powershell", "grep", "find", "ls",
  "codemode", "tool_search",
]);

export function scriptToolName(name: string): string {
  return name.replace(/-/g, "_");
}

export function isCallableExposure(exposure: string | undefined): boolean {
  return exposure !== "hidden" && exposure !== "model-only" && exposure !== "deferred";
}

export function isDiscoverableExposure(exposure: string | undefined): boolean {
  return exposure !== "hidden" && exposure !== "model-only";
}

export function compactFirstSentence(description = "", maxChars = 250): string {
  const compact = description.trim().replace(/\s+/g, " ");
  if (!compact) return "";
  let end = -1;
  const re = /[.!?](?=\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(compact)) !== null) {
    const before = compact.slice(Math.max(0, m.index - 6), m.index + 1).toLowerCase();
    if (/(?:^|[\s(])(?:e\.g\.|i\.e\.|etc\.|vs\.)$/.test(before)) continue;
    end = m.index;
    break;
  }
  const sentence = end === -1 ? compact : compact.slice(0, end + 1);
  if (sentence.length <= maxChars) return sentence;
  let cut = sentence.slice(0, Math.max(1, maxChars - 1));
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace > Math.floor(maxChars * 0.5)) cut = cut.slice(0, lastSpace);
  cut = cut.replace(/\s*\((?:e\.g\.|i\.e\.|[^)]*)?$/i, "").replace(/[,:;(\-\s]+$/, "");
  return `${cut}…`;
}

export function buildCodemodeLoadout(loadout: PrepareLoadoutInput, opts: LoadoutBuildOptions = {}): CodemodeLoadout {
  const hidden = new Set([
    ...loadout.registered.map(({ name }) => name),
    ...(opts.branchHistoricalToolNames ?? []),
  ]);
  hidden.delete("codemode");
  const adapters = opts.toolAdapters ?? DEFAULT_TOOL_ADAPTERS;
  const terminalNames = new Set<string>();
  for (const adapter of adapters) {
    if (adapter.kind === "terminal") {
      terminalNames.add(scriptToolName(adapter.tool));
      if (adapter.global) terminalNames.add(scriptToolName(adapter.global));
    }
  }

  const liveNames = new Set([
    ...loadout.registered.map(({ name }) => name),
    ...loadout.callable.map(({ name }) => name),
  ]);
  for (const adapter of adapters) {
    if (adapter.fallbackKey && opts.fallback?.[adapter.fallbackKey] && liveNames.has(adapter.tool)) {
      hidden.delete(adapter.tool);
    }
  }

  const declared = new Set(loadout.declared.map(({ name }) => name));
  const callable = new Map(loadout.callable.map((tool) => [tool.name, tool]));
  const callableLiveNames = new Set<string>();
  const t3Prefixes = opts.t3IndexPrefixes ?? ["mcp__t3-code__"];
  const indexedExternalTools: IndexedExternalTool[] = [];
  const preservedGuidelines: CodemodeLoadout["preservedGuidelines"] = [];
  for (const name of [...callable.keys()].sort()) {
    const exposure = loadout.getExposure(name);
    if (!isCallableExposure(exposure) || (exposure === "direct" && !declared.has(name))) continue;
    callableLiveNames.add(name);
    callableLiveNames.add(scriptToolName(name));

    const guidelines = [...new Set(loadout.getPromptGuidelines(name))];
    if (guidelines.length) preservedGuidelines.push({ toolName: name, guidelines });

    if ((declared.has(name) && !hidden.has(name)) || WRAPPED_TOOLS.has(name) || terminalNames.has(scriptToolName(name))) continue;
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
      summary: compactFirstSentence(callable.get(name)?.description, 250),
    });
  }

  const sections = [buildCoreCodemodeDescription(callableLiveNames, adapters)];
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
