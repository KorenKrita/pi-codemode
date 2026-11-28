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
  const shellSearchNote = !hasAnySearch ? " Use $ with rg/fd for content/file search." : "";
  const reservedExamples = hasAnySearch
    ? "text, raw, read, write, edit, grep, find, trash, diff, job, tools"
    : "text, raw, read, write, edit, trash, diff, job, tools";
  return [
    `Run JavaScript with tools/mcp and $; ${fileAndSearchTools}; preview, table, diff, vars, ${hasAsk ? "ask, " : ""}keep.`,
    `Quick signatures (all I/O${hasAnySearch ? ", search" : ""} & formatting helpers are async — use await):`,
    "- Read: await read(path, { offset?, limit?, lineNumbers?, attach?, includeData? }): Promise<string | { text, attached, images }> (text -> string, images -> object; 1-based offset; whole-file text reads preserve BOM & CRLF unless slicing or lineNumbers: true is enabled — offset/limit/lineNumbers normalize CRLF to LF keeping BOM, and lineNumbers: true strips leading BOM on line 1; images attach natively without base64 unless includeData: true); read.json(path): Promise<any> (strips UTF-8 BOM); read.lines(path, startLine?, endLine?) (1-based inclusive) | read.lines(path, { offset?, limit?, lineNumbers? }): Promise<string[]> (1-based offset + count; splits LF/CRLF, strips trailing \\n); read.hex(path, { offsetBytes?, maxBytes? }): Promise<string> (lowercase hex, default 64 KiB).",
    '- Write & edit: await write(path, content, { expectedHash? }): Promise<{ path, hash, preHash, bytes, hasBom, lineEndings }> (auto-creates parent dirs; expectedHash guards update with prior SHA-256 or "absent"); write.json(path, val, { expectedHash?, indent? }) (indent integer 0..10, default 2, trailing \\n) / write.bytes(path, ArrayBufferView | ArrayBuffer | number[], { expectedHash? }) / write.base64(path, b64, { expectedHash? }); await edit(path, old, new) | edit(path, [[old, new], ...]) (no expectedHash; unique non-overlapping matches in original text, atomic, matches raw EOL literally — use \\r\\n or modify() on CRLF files); await modify(path, lfText => nextLf) (no expectedHash; sync or async; receives LF without BOM; preserves BOM, per-line EOL & trailing-newline style — use write() for byte-exact formatting); await undo(path, steps?) (keyed by supplied path; refuses retargeted symlinks; returns { undone, deleted, restoredHash, ... }; undoing creation deletes file) / undo.list(path?); await trash(path, { ignoreMissing? }) (moves to Trash; throws ENOENT unless { ignoreMissing: true }; not tracked in undo).',
    ...(searchParts.length > 0 ? [`- Search: ${searchParts.join("; ")}.`] : []),
    `- Shell run: await $(cmd) or $\`... \${arg}\` (keep \${arg} unquoted so strings/numbers are shell-quoted safely; use $.raw(frag) only for raw shell syntax). Chain .cwd(dir) (expands ~, relative to host cwd), .timeout(ms) (kill deadline 1..14400000; cell timeout does not kill jobs), .nothrow(flag?) (returns nonzero exits/kills — rg/grep exit 1 on no match; invalid options and JSON decode/truncation still throw), .survive(flag?) (keeps job past host exit), and .text() | .lines() | .json() (merge stderr; .text()/.lines() strip one trailing \\n — use plain (await $(cmd)).output for byte-exact; return data only if finished within observation window [default 45s or .waitFor(ms)], else running job handle; BOM stripped for .json()). Captures last 64 KiB decoded as UTF-8 (check truncated & outputBytes on plain await $(); .text()/.lines() do not signal truncation and the first line may be partial; .json() throws TRUNCATED_OUTPUT if truncated; redirect large or binary output to a file).${shellSearchNote}`,
    "- Shell jobs: await $(cmd) / .quiet(flag?) (default true; blanks .output/.stdout on the resolved object and redacts Effect Ledger, errors & wakeups — output remains accessible via job handles; quiet(true) cannot combine with .text()/.lines()/.json()/.background(); quiet(false) clears quiet mode) / .waitFor(ms) -> { jobId, state, exitCode?, output, truncated?, outputBytes? }. Positive .waitFor(ms) schedules a wakeup if still running at expiry (including with .text()/.lines()/.json()); .waitFor(0) returns immediately without wakeup; for guaranteed silent background launch, end with await $(cmd).background({ wake: false }) -> JobHandle, then await handle.waitFor(ms?). Handle methods: .status(), .tail({ bytes?, lines? }), .waitFor(ms?) (default 45s; ms 0..2147483647; returns { outcome, state, exitCode?, output? } without throwing on nonzero exit), .kill(); await jobs({ running: boolean } | { status: 'starting'|'running'|'exited'|'killed'|'unknown' }) / job(id).",
    '- State: vars() (sync; prior bindings + current keep() [kept helpers carry kept: true]; block-scoped let/const inside `{ ... }` do not persist; persisted top-level const/let/var are copied per cell & re-declarable across cells so earlier closures keep their own copy — share mutable state via an object or store()), forget(name) (immediately removes a saved var or kept helper from vars(), future cells & cross-helper/self-recursive calls; in-scope name stays lexically bound until next cell) / forget.all() (clears saved vars & kept helpers and suppresses publishing this cell\'s declarations), await keep(name, fn) (no local captures; params, host globals, _, itself & other kept helpers allowed; call name(...) directly, not return metadata; replacing a prior-cell helper updates cross-helper calls immediately while direct calls keep the cell-entry binding until next cell — same-cell keeps update immediately), personal.<name> (saved helpers), await store(k, v) / await store.delete(k) / await store.keys() / await store.clear() / await load(k) (non-empty string keys; values round-trip via JSON — convert Map/Set first; missing key returns undefined), await recycle() (resets guest globals, bindings & _ after cell; kept helpers & store survive), exit(v?) (throws control signal — rethrow in catch, do not return in finally), await sleep(ms) (0..2147483647), _ (previous return).',
    '- Runtime & lifecycle: // @options: {"timeout_ms","max_output_tokens"} on line 1 only (timeout_ms integer 1..2147483647, default 120000; max_output_tokens positive integer, approximate display token budget). On error/timeout, this cell\'s top-level bindings are discarded while completed writes/jobs remain (check Effect ledger before retrying); do not batch dependent cells in parallel calls. QuickJS globals: URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, crypto, structuredClone, performance; no setTimeout, Buffer, fetch, process, or Intl.',
    `- Output: return a value (or trailing expression; wrap bare {...} in return {...}); emission order: text() -> <console_output> -> return value (truncation keeps the beginning of combined output — emit critical results first); do not declare top-level variables with reserved host global names (see help(), e.g. ${reservedExamples}, personal); prefer text(str) for large multiline source. await image(dataUrl | { mimeType, data }) (valid complete PNG/JPEG/GIF/WebP). Formatters return strings (do not auto-print): await preview(v) (depth-0 strings keep up to 800 chars), await table(rows) (maxCellChars 100 for <=3 cols / 60 for >3 cols), await diff(a, b, { labelA?, labelB?, showFormat?, patch? }) (# format headers on BOM/EOL diff or with showFormat: true; equal inputs return "" in patch mode, a format header with showFormat: true, and "(no differences)" otherwise; for git-applyable patches pass { patch: true, labelA: 'a/path', labelB: 'b/path' } — overrides showFormat).`,
    `- Errors & controls: host-generated file${hasAnySearch ? "/search" : ""}/shell errors carry structured err.code & err.toolName (e.g. ENOENT, EISDIR, EDIT_NO_MATCH, HASH_MISMATCH, EXIT_NONZERO, ETIMEDOUT, INVALID_OPTION; shell toolName is "bash"; exceptions thrown by your own getters/callbacks may not). Terminal controls (${terminalLabels.join(" / ")}) seal immediately, do not resume guest code, and return their outcome as the cell result.`,
    `- MCP & discovery: await mcp(ns).method(args) and tools.<name>(args) return unwrapped objects/strings directly${directClause}. Sync: ALL_TOOLS ({ call, backendCall?, name, scriptName, params?, description, namespace? }[]; params is a summary string; for $/read/write/edit rows, params/description reflect backendCall — see help('files')/help('jobs')). Async: await help(topicOrGlobal?) (for built-in globals like help('read.hex') or topics like help('shell')) / describeNamespace(ns?, { filter?, prefix?, namesOnly?, limit?, full?, structured? }) / describeTool(nameOrCallOrHit, { signatureOnly?, argsOnly? }) (for MCP/callable tools; accepts name, call, or { call }; signatureOnly keeps compact param comments + return type; argsOnly keeps full param comments and omits output schema); await searchTools(q, { namespace?, limit?, matchNameOnly?, namesOnly?, compact?, full? }) -> array ("" lists in directory order; namespace accepts short or full MCP name; default: 15 metadata rows with shortened descriptions; full: true lifts limit & truncation; namesOnly returns { call }[]; compact returns { call, params? }[]); await describeTool.schema(nameOrCallOrHit) -> descriptor | null (use .parameters for JSON Schema).`,
    'Use edit for exact, unique replacements and modify for computed changes. For backslashes or backticks use sync raw("NAME") / raw.NAME with postlude markers on separate lines after all JS (=== raw:NAME === ... === end:NAME ===; add a blank line before end to retain a trailing newline; a literal mechanism, not a third editor).',
    'help() lists all helpers; use help("files" | "jobs" | "state" | "mcp" | "output" | "options") for details.',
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
