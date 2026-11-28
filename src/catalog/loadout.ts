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
  "Run JavaScript with tools/mcp and $; read, edit, write, modify, grep, find; preview, table, diff, vars, ask, keep.",
  "Quick signatures (all I/O, search & formatting helpers are async — use await):",
  "- Files: await read(path, { offset?, limit?, lineNumbers?, attach?, includeData? }): Promise<string | { text, attached, images }> (1-based offset; text files always return string, raw UTF-8 preserving BOM & CRLF unless lineNumbers: true; image files attach natively by default and populate images[0].data only when includeData: true); read.json(path) / read.lines(path, start?, end?) / read.hex(path, { offsetBytes?, maxBytes? }): Promise<string> (lowercase hex); await write(path, content) (auto-creates parent dirs; returns { path, hash, preHash, bytes, hasBom, lineEndings }, SHA-256 hex hashes) / write.json / write.bytes(path, Uint8Array | number[]) / write.base64(path, b64); await edit(path, old, new | [[old,new]...]); await modify(path, lfText => nextLf) (preserves BOM & per-line EOL; returns { hasBom, lineEndings, ... }); await undo(path, steps?) (returns { undone, deleted, restoredHash, ... }; undoing a created file deletes it) / undo.list(path?); await trash(path) (moves file/dir to Trash without shell quoting; returns { trashed, path, resolvedPath, existedBefore }).",
  "- Search: await grep(pattern, pathOrOpts?) | grep({ pattern, path?, glob?, exclude?, context?, limit?, cursor?, literal?, regex?, ignoreCase?, caseSensitive?, structured?, includeRaw? }): Promise<string | { matches: Array<{ file, line, text }>, suggestions?, cursor?, truncated, raw? }> (file is relative to cwd; omitting literal/regex uses auto-detect; pass literal: true or regex: true for exact mode; structured matches preserve verbatim indentation); await find(patternOrOpts, pathOrOpts?) & find.paths(patternOrOpts, pathOrOpts?) share opts { path?, glob?, pattern?, exclude?, limit?, cursor? } (omitting pattern defaults to ''); await ffind(pattern, { path?, exclude?, limit? }?).",
  "- Shell: await $(cmd).cwd(dir).text() | .lines() | .json() merge stderr, throw on non-zero exit unless chained with .nothrow() (e.g. $(cmd).nothrow().text()), and return string/string[]/value directly (.text() strips a single trailing newline); await $(cmd) / .nothrow() / .quiet() / .waitFor(ms) resolves to { jobId, state, exitCode?, output } (exitCode omitted while running; do not call .text() on the resolved object; non-enumerable handle methods: .status(), .tail(), .waitFor(ms) -> { outcome, jobId, state, exitCode?, output?, reachable }, .kill()); await jobs({ running? }) / job(id).",
  "- State & output: vars() (sync; prior cells' bindings + any keep() registered in current cell; use `{ ... }` block scope for temporary large values), forget(name) / forget.all() (sync; in-scope names stay lexically bound until next cell; forget.all() suppresses publishing new vars from that cell), await keep(name, fn) (pure fn — registers name directly, call name(...), not the return value), await store(k, v) / store.delete / store.keys / store.clear / await load(k), await recycle(). Direct emitters: text(val) (do not declare top-level variables with reserved host global names like text, raw, read, write, edit, grep, find; prefer text(str) for large multiline text/source instead of wrapping inside returned JSON objects), await image(dataUrl | block). Formatters return strings (do not auto-print): await preview(v) (returns JSON-quoted/escaped string summary; depth-0 strings keep up to 800 chars), await table(rows), await diff(a, b, { showFormat?, patch? }) (emits # format headers when BOM/EOL differ, always with showFormat: true, or strict unified diff with patch: true). File/search/shell errors carry structured err.code & err.toolName (e.g. ENOENT on nonexistent concrete paths). Terminal controls (ask / advisor / new_context / keep.save) seal immediately, do not resume guest code, and return their outcome as the cell result.",
  "- MCP & discovery: await mcp(ns).method(args) and tools.<name>(args) return unwrapped objects/strings directly; notes(...) & history(...) are also direct globals. Sync directory: ALL_TOOLS (array of { call, name, scriptName, params?, description, namespace? }). Async discovery: await help(topic?) / describeNamespace(ns?, { filter?, prefix?, namesOnly?, limit?, full?, structured? }) / describeTool(nameOrNsDotMethod, { signatureOnly?, argsOnly? }) return strings; await searchTools(q, { namespace?, limit?, matchNameOnly?, namesOnly?, compact? }) returns an array; await describeTool.schema(name) returns a JSON schema object.",
  'Use edit for exact, unique replacements and modify for computed changes. For backslashes or backticks use sync raw("NAME") / raw.NAME with a postlude block === raw:NAME === ... === end:NAME === (a literal mechanism, not a third editor).',
  'help() lists all helpers; use help("files" | "jobs" | "state" | "mcp" | "output") for details.',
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
      summary: compactFirstSentence(callable.get(name)?.description, 250),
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
