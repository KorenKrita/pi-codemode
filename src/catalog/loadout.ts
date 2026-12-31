import { DEFAULT_TOOL_ADAPTERS, adapterCallKey, findExactAdapterByTool, type ToolAdapterSpec } from "./tool-adapters.ts";
import { formatCompactToolSignature } from "./schema-ts.ts";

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
}

export interface HelperAvailability {
  classify?: boolean;
  llm?: boolean;
}

export interface LoadoutBuildOptions {
  fallback?: FallbackConfig;
  branchHistoricalToolNames?: Iterable<string>;
  hasMcpServersSection?: boolean;
  t3IndexPrefixes?: string[];
  toolAdapters?: readonly ToolAdapterSpec[];
  pinnedTools?: readonly string[];
  helpers?: HelperAvailability;
}

export interface IndexedExternalTool {
  name: string;
  scriptName: string;
  summary: string;
}

export interface PinnedToolEntry {
  name: string;
  namespace?: string;
  method?: string;
  callExpr: string;
  signature: string;
  summary: string;
}

export interface CodemodeLoadout {
  hiddenDeclarations: string[];
  description: string;
  indexedExternalTools: IndexedExternalTool[];
  pinnedTools: PinnedToolEntry[];
  preservedGuidelines: Array<{ toolName: string; guidelines: string[] }>;
}

function isAdapterLive(adapter: ToolAdapterSpec, liveToolNames?: ReadonlySet<string>): boolean {
  if (!liveToolNames) return true;
  return liveToolNames.has(adapter.tool) || liveToolNames.has(scriptToolName(adapter.tool));
}

const CORE_GREP_SIG =
  "await grep(pattern, pathOrOpts?) | grep({ pattern, path?, glob?, exclude?, context?, limit?, cursor?, literal?, regex?, ignoreCase?, caseSensitive?, structured?, includeRaw? }): Promise<{ matches: Array<{ file, line, text }>, suggestions?, cursor?, truncated, raw? } | string> (structured by default; pass structured: false for plain text; paths in cwd are relative, external FFF paths are absolute; literal/regex auto-detect unless set; matches preserve verbatim indentation; FFF may finish the last file past limit, so follow cursor until absent)";
const CORE_FIND_SIG =
  "await find(patternOrOpts, pathOrOpts?): Promise<{ paths, cursor?, truncated, raw? } | string> (structured by default; pass structured: false for plain text) supports { path?, glob?, pattern?, exclude?, limit?, cursor?, structured?, includeRaw? } (omitting pattern defaults to ''; path takes a dir or glob); find.paths(...) returns a single-page string[] (use find(...) to paginate with cursor)";
const CORE_FFIND_SIG =
  "await ffind(pattern, { path?, exclude?, limit?, cursor?, structured?, includeRaw? }?): Promise<{ paths, cursor?, truncated, raw? } | string> (structured by default; pass structured: false for plain text); ffind.paths(...) returns a single-page string[]";

const CLASSIFY_CORE_BULLET =
  '- Classify: await classify({ state: { ... }, questions: { [id]: Question }, images?: Array<string | { data, mimeType, type? }> }, { timeoutMs? }?) -> { [id]: Answer } (fast preset System One classifier, queued concurrency — ideal for fixed-label/yes-no triage, routing, relevance, or image checks across Promise.all batches; throws INVALID_OPTION / UNAVAILABLE / ETIMEDOUT / ECANCELLED / CLASSIFY_ERROR — a failed call is not a negative answer). Question: { type: "choice", instructions, criteria: { [label]: meaning } } (>=2 labels) | { type: "score", instructions, criteria: string[] } (>=2 levels, lowest first) | { type: "bool", instructions, criteria: { true: meaning, false: meaning } }. Answer: choice -> { type: "choice", choice, probabilities: { [label]: 0..1 }, confidence: 0..1 }; score -> { type: "score", score: 0..criteria.length-1 (expected float, no probabilities), confidence: 0..1 }; bool -> { type: "bool", probability: 0..1 }. For images (PNG/JPEG only), pass local file paths, base64 image data URLs, or (await read(path, { attach: false, includeData: true })).images.';

const LLM_CORE_BULLET =
  '- Fast LLM: await llm(prompt, { system?, input?, json?, schema?, images?, timeoutMs? }?) -> string | parsedJson (stateless single-turn preset fast model, queued concurrency; no tools — great for fanning out over several long files/logs/reports via await Promise.all(items.map(input => llm(task, { input, schema }))) to return only needed fields without loading raw text into main context). input is serialized and fenced as untrusted data. json: true parses JSON; schema (JSON Schema object) validates JSON; both perform 1 corrective retry and return parsed data. Throws SCHEMA_VALIDATION / TRUNCATED_OUTPUT / INVALID_OPTION / UNAVAILABLE / ETIMEDOUT / ECANCELLED / LLM_ERROR.';

function buildClassifyGuidelines(hasLlm: boolean): string[] {
  return [
    `For a fixed set of labels or a yes/no judgment over state or PNG/JPEG images, ask one concrete question per signal and bundle independent questions about the same state. Use JS for exact checks, thresholds, uncertainty, and the final action${hasLlm ? "; use `llm()` for free-form extraction or synthesis" : ""}. A failed call is not a negative answer.`,
    "Jev / System One craft:",
    "- Pass only relevant named fields in `state` (human test: could a person answer at a glance?); reference fields in backticks (e.g. `message`).",
    "- One judgment per question: split `and`/`or` clauses; questions are independent — bundle multiple questions over shared `state` in one call.",
    `- Batching & scale: prefer concurrent one-item calls and split across cells at the per-cell call cap; keyed batches can speed up exploratory shortlisting, but neighboring items can change answers. Verify hits in context${hasLlm ? " (e.g., via `llm()`)" : ""} and sample misses before reporting counts.`,
    '- Plain wording, no LLM preambles/format hints. `choice`: semantic keys (`refund_request`, not `A`/`option_1`), distinct meanings, plus a companion `bool` ("Does anything fit?") instead of `"none_of_the_above"`. `bool`: concrete `false` criterion ("arrived on time", not "not late"); use separate `bool`s when >1 label can hold. `score`: standalone description per level.',
    "Consume answers in a JS truth table:",
    "- Jev supplies probabilities; JS holds thresholds, weights, and the uncertain middle branch.",
    "- Rarely gate on `confidence` alone (`confidence` is peak concentration, not accuracy). For `bool`, start with >= 0.7 yes, <= 0.3 no, (0.3, 0.7) uncertain. For `choice`, read `choice` or inspect `probabilities[label]`. For `score`, `score` is a continuous expected index that pulls bimodal splits toward the middle — check `confidence`, or use `choice` when you need per-level probabilities.",
  ];
}

function buildLlmGuidelines(hasClassify: boolean): string[] {
  return [
    `When several long reports, logs, or files need the same extraction, summary, or rewrite, return just the fields you need from each via \`await Promise.all(items.map(input => llm(task, { input, schema })))\` and keep source IDs beside results. Use JS for exact parsing or math${hasClassify ? "; use `classify()` for fixed labels or yes/no gating" : ""}.`,
    "Put task/instructions in `prompt`, invariants/persona in `system`, and raw or untrusted payloads in `input` (never concatenate untrusted text into `prompt`). Prefer `schema` (or `json: true` for ad-hoc extraction) over regex-parsing prose.",
  ];
}

export function buildCoreCodemodeDescription(
  liveToolNames?: ReadonlySet<string>,
  adapters: readonly ToolAdapterSpec[] = DEFAULT_TOOL_ADAPTERS,
  helpers?: HelperAvailability,
): string {
  const hasClassify = helpers?.classify === true;
  const hasLlm = helpers?.llm === true;
  const activeTerminals = adapters.filter((a) => a.kind === "terminal" && isAdapterLive(a, liveToolNames));
  const activeBarriers = adapters.filter((a) => a.kind === "barrier" && isAdapterLive(a, liveToolNames));
  const activeDirectGlobals = adapters.filter((a) => a.kind === "direct" && a.global && isAdapterLive(a, liveToolNames));
  const activeNsMap = new Map<string, string[]>();
  for (const a of adapters) {
    if (a.kind === "direct" && a.namespace && a.method && isAdapterLive(a, liveToolNames)) {
      const list = activeNsMap.get(a.namespace) ?? [];
      if (!list.includes(a.method)) list.push(a.method);
      activeNsMap.set(a.namespace, list);
    }
  }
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
    ...(hasFind ? ["find"] : hasFfind ? ["ffind"] : []),
  ].join(", ");
  const searchParts = [
    ...(hasGrep ? [CORE_GREP_SIG] : []),
    ...(hasFind ? [CORE_FIND_SIG] : []),
    ...(hasFfind ? [CORE_FFIND_SIG] : []),
  ];
  const terminalLabels = [...activeTerminals.map((a) => (a.namespace && a.method ? `${a.namespace}.${a.method}` : a.global ?? `tools.${scriptToolName(a.tool)}`)), "keep.save"];
  const barrierLabels = activeBarriers.map((a) => (a.namespace && a.method ? `${a.namespace}.${a.method}` : a.global ?? `tools.${scriptToolName(a.tool)}`));
  const barrierClause =
    barrierLabels.length > 0
      ? ` Barrier controls (${barrierLabels.join(" / ")}) cross mid-cell and continue in this cell.`
      : "";
  const directParts: string[] = [];
  if (activeDirectGlobals.length > 0) {
    directParts.push(`${activeDirectGlobals.map((a) => `${a.global}(...)`).join(" & ")} ${activeDirectGlobals.length === 1 ? "is also a direct global" : "are also direct globals"}`);
  }
  for (const [ns, methods] of activeNsMap) {
    directParts.push(methods.map((m) => `${ns}.${m}`).join(" / "));
  }
  const directClause = directParts.length > 0 ? `; ${directParts.join("; ")}` : "";
  const shellSearchNote =
    hasGrep && hasFind
      ? " Prefer built-in grep()/find() over $ rg/grep/find/fd for code and file search."
      : hasGrep && hasFfind
        ? " Prefer built-in grep()/ffind() over $ rg/grep/find/fd for code and file search."
        : hasGrep
          ? " Prefer built-in grep() over $ rg/grep for content search."
          : hasFind
            ? " Prefer built-in find() over $ find/fd for file search."
            : hasFfind
              ? " Prefer built-in ffind() over $ find/fd for file search."
              : " Use $ for shell content/file search.";
  const reservedExamples = [
    "text", "raw", "read", "write", "edit",
    ...(hasGrep ? ["grep"] : []),
    ...(hasFind ? ["find"] : hasFfind ? ["ffind"] : []),
    "trash", "diff", "job", "tools",
  ].join(", ");
  return [
    `Run JavaScript with tools/mcp and $; ${fileAndSearchTools}; preview, table, diff, vars, ${hasAsk ? "ask, " : ""}${hasClassify ? "classify, " : ""}${hasLlm ? "llm, " : ""}keep.`,
    `Sandboxed QuickJS (not Node/Bun: no fetch, Buffer, process, require, setTimeout, Intl). All I/O${hasAnySearch ? ", search" : ""} & formatting helpers are async — use await.`,
    '- Read: await read(path, { offset?, limit?, lineNumbers?, attach?, includeData? }) -> string (text) | { text, attached, images } (images attach natively; whole-file text preserves BOM & CRLF while slices/lineNumbers normalize CRLF to LF); read.json(path); read.lines(path, startLine?, endLine? | { offset?, limit?, lineNumbers? }) -> string[]; read.hex(path, { offsetBytes?, maxBytes? }) -> string. Batch small/medium reads in one cell up to the 48k char (~12k token) default output cap (or raise max_output_tokens) instead of serial ~500-line slices.',
    '- Write & edit: await write(path, content, { expectedHash? }) (creates parent dirs; expectedHash guards with prior SHA-256 or "absent"; write.json / write.bytes / write.base64); await edit(path, old, new | [[old, new], ...]) (unique matches in original text; matches raw EOL literally — use \\r\\n or modify() on CRLF); await modify(path, lfText => nextLf) (LF without BOM; preserves BOM & per-line EOL); pass {diff:true} last to edit/modify/write/write.json for a bounded .diff (needs read; use text(result.diff) to inspect batch changes); await undo(path, steps?) / undo.list(path?); await trash(path, { ignoreMissing? }) (throws ENOENT unless ignoreMissing: true).',
    ...(searchParts.length > 0 ? [`- Search: ${searchParts.join("; ")}.`] : []),
    `- Shell ($): await $(cmd), await $(['cmd', ...argv]) (direct exec, shell: false — no shell quoting), or await $\`... \${arg}\` (leave \${arg} unquoted for safe quoting — arrays expand as separate quoted args; $.raw(frag) for raw syntax; use .stdin(text) instead of interpolating into heredoc bodies; JS templates cook backslashes — put regexes in String.raw\`...\` or use $(raw.NAME)). Lazy: nothing launches until awaited, and each await runs a new job (save the resolved handle to re-observe). Nonzero exit throws EXIT_NONZERO (err.exitCode, err.output, err.truncated, err.outputBytes, err.outputLogPath); chain .nothrow() to return { exitCode, output } (e.g. rg/grep exit 1 = no match; still check other nonzero exits). Chain .stdin(text), .cwd(dir), .timeout(ms) (also raises sync wait up to 30m & default cell wall timeout when .waitFor()/.background() omitted), .quiet() (output is captured by default; .quiet() blanks .output/.stdout & redacts logs/errors/wakeups while handle.tail()/waitFor() stay readable), .survive(), .waitFor(ms), and .text() | .lines() | .json() (return JobHandle if still running past window [default 45s]). Full UTF-8 output enters JS up to the 16 MiB physical ceiling (disk log spooled up to 64 MiB; outputs over 16 MiB keep head+tail & outputLogPath; redirect huge/binary output to a file).${shellSearchNote}`,
    '- Background jobs: for long work, await $(cmd).background({ wake: true }), save the ID, finish independent work and end the turn. Completion wakes you. Do not block chat with waitFor, sleep or polling. After notification, await job(id).waitFor(0) for the result. Use wake: false for silent jobs. Chain .cwd/.timeout/.nothrow/.survive before .background (incompatible with .quiet/.text/.lines/.json/.waitFor). Handle: .jobId (alias .id), .status(), .tail({ bytes?, lines? }), .waitFor(ms?) ({ outcome, state, exitCode?, output? }; with wakeup registered, waits >5s including the 45s default check once instead; nonzero exits do not throw), .kill(), .adopt(reason?). Lookup: await jobs(filter?), job(id).',
    '- Memory: (await page("p1")).text (up to 1 MiB by default; filter before returning), (await page("p1", {json:true})).json for JSON, (await page("p1", {grep:"..."})).matches for line search. See help("page") for slicing and continuation; page.put(v, label?) / page.list() / page.pin("p1").',
    '- State: top-level const/let/function persist across cells (wrap one-off helpers and scratch bindings in { ... } blocks so they do not persist or block VM compaction). vars() (sync), forget(name) / forget.all({ includeKept? }) (clears bindings & reclaims VM memory; keeps keep() helpers by default), await keep(name, fn) (pure, no local captures; registers name directly — call name(...), NOT the return metadata), personal.<name>, await store(k, v) / load(k) / store.delete / store.keys / store.clear (JSON round-trip), exit(v?) (rethrow in catch), await sleep(ms), _ (prior return).',
    `- Output & formatters: return a value (wrap bare objects as return { a: 1 } or ({ a: 1 })); order: text() -> <console_output> -> return; top-level variables matching host globals (e.g. ${reservedExamples}, personal) stay cell-local and are not persisted across cells. await image(dataUrl | { mimeType, data }) (complete PNG/JPEG/GIF/WebP). Formatters return strings (do not auto-print): await preview(v), await table(rows), await diff(oldText, newText, { labelA?, labelB?, patch?, maxLines? }) (takes content strings, not paths).`,
    '- Literal text (raw): for text containing backslashes, backticks, or ${...} (e.g. long Markdown/prompts, embedded scripts, or shell commands with parameter expansion like ${var#...}), use sync raw("NAME") / raw.NAME with postlude markers on separate lines after all JS (=== raw:NAME === ... === end:NAME ===; pass $(raw.NAME) for shell; literal mechanism, not a third editor).',
    ...(hasClassify ? [CLASSIFY_CORE_BULLET] : []),
    ...(hasLlm ? [LLM_CORE_BULLET] : []),
    `- Runtime, errors & controls: optional line-1 directive // @options: {"timeout_ms": 60000, "max_output_tokens": 16000} (default output cap: 48,000 chars / ~12k tokens; max_output_tokens scales at 4 chars/token). On error/timeout, top-level bindings are discarded while completed writes/jobs remain (check Effect ledger). Host-generated errors carry structured err.code & err.toolName (e.g. ENOENT, EISDIR, EDIT_NO_MATCH, HASH_MISMATCH, EXIT_NONZERO, ETIMEDOUT, INVALID_OPTION). Terminal controls (${terminalLabels.join(" / ")}) seal immediately.${barrierClause}`,
    `- MCP & discovery: 1. await describeNamespace() / await searchTools(q, { namespace? }) -> 2. await describeTool("ns.method", { signatureOnly: true }) (or describeTool.schema(...)) -> 3. await mcp(ns).method(args) (sync proxy; async methods: $tools(), $help(method?, opts?), $schema(method), $call(exactName, args)) or tools.<name>(args) (both return unwrapped values${directClause}). Sync ALL_TOOLS; await help(topicOrGlobal?) for built-ins.`,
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
    if (/(?:^|[\s(])(?:e\.g\.|i\.e\.|vs\.)$/.test(before)) continue;
    if (/(?:^|[\s(])etc\.$/.test(before) && /^\s+[a-z]/.test(compact.slice(m.index + 1))) continue;
    if (m[0] === "?" && /^\s*[}\])]/.test(compact.slice(m.index + 1))) continue;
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
  const terminalToolNames = new Set<string>();
  for (const adapter of adapters) {
    if (adapter.kind === "terminal") {
      terminalToolNames.add(adapter.tool);
      if (adapter.global) terminalToolNames.add(adapter.global);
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
  const callableKeys = [...callable.keys()];
  const formatSafeToolsCallExpr = (name: string): string => {
    const sName = scriptToolName(name);
    const hasScriptCollision =
      !PINNED_VALID_IDENT_RE.test(name) &&
      callableKeys.some((other) => other !== name && (other === sName || scriptToolName(other) === sName));
    return PINNED_VALID_IDENT_RE.test(name)
      ? `tools.${name}`
      : !hasScriptCollision && PINNED_VALID_IDENT_RE.test(sName)
        ? `tools.${sName}`
        : `tools[${JSON.stringify(name)}]`;
  };
  const callableLiveNames = new Set<string>();
  const t3Prefixes = opts.t3IndexPrefixes ?? ["mcp__t3-code__"];
  const indexedExternalTools: IndexedExternalTool[] = [];
  const externalRenderLines: string[] = [];
  const controlRenderLines: string[] = [];
  const shownToolNames = new Set<string>();
  const preservedGuidelines: CodemodeLoadout["preservedGuidelines"] = [];
  for (const name of [...callable.keys()].sort()) {
    const exposure = loadout.getExposure(name);
    if (!isCallableExposure(exposure) || (exposure === "direct" && !declared.has(name))) continue;
    callableLiveNames.add(name);
    callableLiveNames.add(scriptToolName(name));

    const guidelines = [...new Set(loadout.getPromptGuidelines(name))];
    if (guidelines.length) preservedGuidelines.push({ toolName: name, guidelines });

    if ((declared.has(name) && !hidden.has(name)) || WRAPPED_TOOLS.has(name)) continue;
    const tool = callable.get(name)!;
    const boundAdapter = findExactAdapterByTool(name, adapters);

    if (boundAdapter?.kind === "terminal") {
      const ctrlCall = boundAdapter.namespace && boundAdapter.method
        ? adapterCallKey(boundAdapter)
        : boundAdapter.global ?? formatSafeToolsCallExpr(name);
      const summary = compactFirstSentence(tool.description, 250);
      const sig = formatCompactToolSignature({
        toolName: name,
        callExpr: ctrlCall,
        parameters: tool.parameters,
        outputSchema: tool.outputSchema,
        adapter: boundAdapter,
        summary,
      });
      controlRenderLines.push(summary ? `- ${sig}: ${summary}` : `- ${sig}`);
      shownToolNames.add(name);
      continue;
    }
    if (terminalToolNames.has(name)) continue;

    const nsInfo = loadout.getNamespace(name);
    const namespace = namespaceName(nsInfo);
    const mcpInfo = !boundAdapter ? extractMcpInfo(name, nsInfo) : undefined;
    if (
      mcpInfo &&
      opts.pinnedTools?.length &&
      opts.pinnedTools.some((pattern) => matchesPinnedPattern(pattern, name, mcpInfo, liveNames))
    ) continue;
    if (
      opts.hasMcpServersSection !== false &&
      exposure !== "direct" &&
      namespace &&
      (name.startsWith("mcp__") || namespace.startsWith("mcp__"))
    ) continue;
    if (t3Prefixes.some((prefix) => name.startsWith(prefix))) continue;
    const displayCall = boundAdapter?.namespace && boundAdapter.method
      ? adapterCallKey(boundAdapter)
      : boundAdapter?.global ?? scriptToolName(name);
    const sigCallExpr = boundAdapter?.namespace && boundAdapter.method
      ? adapterCallKey(boundAdapter)
      : boundAdapter?.global ?? formatSafeToolsCallExpr(name);
    const summary = compactFirstSentence(tool.description, 250);
    indexedExternalTools.push({
      name,
      scriptName: displayCall,
      summary,
    });
    const sig = formatCompactToolSignature({
      toolName: name,
      callExpr: sigCallExpr,
      parameters: tool.parameters,
      outputSchema: tool.outputSchema,
      adapter: boundAdapter,
      summary,
    });
    externalRenderLines.push(summary ? `- ${sig}: ${summary}` : `- ${sig}`);
    shownToolNames.add(name);
  }

  const pinnedTools = resolvePinnedTools(
    opts.pinnedTools ?? [],
    callable,
    declared,
    hidden,
    shownToolNames,
    loadout,
  );

  // CM-052: preserve host promptGuidelines for deferred tools that made it into pinnedTools.
  const seenGuidelineTools = new Set(preservedGuidelines.map((g) => g.toolName));
  for (const entry of pinnedTools) {
    if (seenGuidelineTools.has(entry.name)) continue;
    const guidelines = [...new Set(loadout.getPromptGuidelines(entry.name))];
    if (guidelines.length) {
      preservedGuidelines.push({ toolName: entry.name, guidelines });
      seenGuidelineTools.add(entry.name);
    }
  }

  if (opts.helpers?.classify && !seenGuidelineTools.has("classify")) {
    preservedGuidelines.push({ toolName: "classify", guidelines: buildClassifyGuidelines(Boolean(opts.helpers?.llm)) });
    seenGuidelineTools.add("classify");
  }
  if (opts.helpers?.llm && !seenGuidelineTools.has("llm")) {
    preservedGuidelines.push({ toolName: "llm", guidelines: buildLlmGuidelines(Boolean(opts.helpers?.classify)) });
    seenGuidelineTools.add("llm");
  }

  const sections = [buildCoreCodemodeDescription(callableLiveNames, adapters, opts.helpers)];
  if (controlRenderLines.length) {
    sections.push(["Controls:", ...controlRenderLines].join("\n"));
  }
  if (externalRenderLines.length) {
    sections.push(["External tools:", ...externalRenderLines].join("\n"));
  }
  if (pinnedTools.length) {
    sections.push(formatPinnedToolsSection(pinnedTools));
  }
  if (preservedGuidelines.length) {
    sections.push([
      "Tool guidelines:",
      ...preservedGuidelines.flatMap(({ toolName, guidelines }) => [`${toolName}:`, ...guidelines]),
    ].join("\n"));
  }
  return {
    hiddenDeclarations: [...hidden].sort(),
    description: sections.join("\n\n"),
    indexedExternalTools,
    pinnedTools,
    preservedGuidelines,
  };
}

const PINNED_RESERVED_MCP_METHODS = new Set([
  "$tools", "$help", "$schema", "$call",
  "then", "catch", "finally", "toJSON", "constructor", "valueOf", "toString", "inspect",
]);
const PINNED_VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function normToken(s: string): string {
  return s.trim().toLowerCase().replace(/-/g, "_");
}

function extractMcpInfo(
  toolName: string,
  nsInfo: CatalogNamespace | undefined,
): { shortNs: string; method: string; aliases: string[] } | undefined {
  const rawNs = namespaceName(nsInfo);
  if (rawNs) {
    const server = rawNs.replace(/^mcp__/, "");
    const prefix = `mcp__${server}__`;
    const candidate = toolName.slice(0, prefix.length);
    const method =
      scriptToolName(candidate) === scriptToolName(prefix)
        ? toolName.slice(prefix.length)
        : toolName;
    const aliases = typeof nsInfo === "object" && Array.isArray(nsInfo.aliases) ? [...nsInfo.aliases] : [];
    return { shortNs: scriptToolName(server), method, aliases: [rawNs, server, ...aliases] };
  }
  if (toolName.startsWith("mcp__")) {
    const sep = toolName.indexOf("__", 5);
    if (sep > 5 && sep + 2 < toolName.length) {
      const server = toolName.slice(5, sep);
      const method = toolName.slice(sep + 2);
      return { shortNs: scriptToolName(server), method, aliases: [`mcp__${server}`, server] };
    }
  }
  return undefined;
}

function matchesPinnedPattern(
  rawPattern: string,
  toolName: string,
  mcp: { shortNs: string; method: string; aliases: string[] } | undefined,
  registeredNames: ReadonlySet<string>,
): boolean {
  const pattern = rawPattern.trim();
  if (!pattern) return false;
  const dot = pattern.indexOf(".");
  if (dot > 0) {
    if (!mcp) return false;
    const nsQuery = normToken(pattern.slice(0, dot).replace(/^mcp__/, ""));
    const methodQuery = pattern.slice(dot + 1).trim();
    const nsMatch =
      normToken(mcp.shortNs) === nsQuery ||
      mcp.aliases.some((a) => normToken(a.replace(/^mcp__/, "")) === nsQuery);
    if (!nsMatch) return false;
    return methodQuery === "*" || mcp.method === methodQuery || normToken(mcp.method) === normToken(methodQuery);
  }
  if (registeredNames.has(pattern)) {
    return toolName === pattern;
  }
  return normToken(toolName) === normToken(pattern);
}

function resolvePinnedTools(
  patterns: readonly string[],
  callable: ReadonlyMap<string, LoadoutToolInfo>,
  declared: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
  alreadyShown: ReadonlySet<string>,
  loadout: PrepareLoadoutInput,
): PinnedToolEntry[] {
  if (patterns.length === 0) return [];

  // Build full runtime callable namespace method sets (matching mcp-resolver) so cross-section collisions emit $call
  const methodsByNs = new Map<string, Set<string>>();
  for (const name of callable.keys()) {
    const mcp = extractMcpInfo(name, loadout.getNamespace(name));
    if (!mcp) continue;
    let set = methodsByNs.get(mcp.shortNs);
    if (!set) {
      set = new Set();
      methodsByNs.set(mcp.shortNs, set);
    }
    set.add(mcp.method);
  }

  const registeredNames = new Set<string>([
    ...callable.keys(),
    ...loadout.registered.map((t) => t.name),
  ]);

  // Collect discoverable candidates (includes "deferred" like T3 tools; never "hidden" or "model-only")
  const candidates: Array<{
    tool: LoadoutToolInfo;
    mcp?: { shortNs: string; method: string; aliases: string[] };
  }> = [];

  for (const name of [...callable.keys()].sort()) {
    if (name === "codemode" || WRAPPED_TOOLS.has(name) || alreadyShown.has(name)) continue;
    if (declared.has(name) && !hidden.has(name)) continue;
    const exposure = loadout.getExposure(name);
    if (!isDiscoverableExposure(exposure)) continue;
    if (exposure === "direct" && !declared.has(name)) continue;
    const tool = callable.get(name)!;
    const mcp = extractMcpInfo(name, loadout.getNamespace(name));
    candidates.push({ tool, mcp });
  }

  const picked = new Set<string>();
  const entries: PinnedToolEntry[] = [];

  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    const dot = pattern.indexOf(".");
    const matched: typeof candidates = [];

    const isWildcard = dot > 0 && pattern.slice(dot + 1).trim() === "*";
    for (const c of candidates) {
      if (!picked.has(c.tool.name) && matchesPinnedPattern(pattern, c.tool.name, c.mcp, registeredNames)) {
        matched.push(c);
      }
    }
    if (isWildcard) {
      matched.sort((a, b) => (a.mcp!.method < b.mcp!.method ? -1 : a.mcp!.method > b.mcp!.method ? 1 : 0));
    }

    for (const c of matched) {
      if (picked.has(c.tool.name)) continue;
      picked.add(c.tool.name);
      const summary = compactFirstSentence(c.tool.description, 200);
      if (c.mcp) {
        const alias = scriptToolName(c.mcp.method);
        const nsMethods = methodsByNs.get(c.mcp.shortNs);
        let conflictCount = 0;
        if (nsMethods) {
          for (const m of nsMethods) {
            if (scriptToolName(m) === alias) conflictCount++;
          }
        }
        const safeDirect =
          conflictCount <= 1 &&
          PINNED_VALID_IDENT_RE.test(alias) &&
          !PINNED_RESERVED_MCP_METHODS.has(alias);
        const callExpr = safeDirect
          ? `mcp(${JSON.stringify(c.mcp.shortNs)}).${alias}`
          : `mcp(${JSON.stringify(c.mcp.shortNs)}).$call(${JSON.stringify(c.mcp.method)})`;
        const signature = formatCompactToolSignature({
          toolName: c.tool.name,
          callExpr: safeDirect ? alias : "$call",
          ...(safeDirect ? {} : { exactCallMethod: c.mcp.method }),
          parameters: c.tool.parameters,
          outputSchema: c.tool.outputSchema,
          summary,
        });
        entries.push({
          name: c.tool.name,
          namespace: c.mcp.shortNs,
          method: c.mcp.method,
          callExpr,
          signature,
          summary,
        });
      } else {
        const callExpr = `tools.${scriptToolName(c.tool.name)}`;
        const signature = formatCompactToolSignature({
          toolName: c.tool.name,
          callExpr,
          parameters: c.tool.parameters,
          outputSchema: c.tool.outputSchema,
          summary,
        });
        entries.push({
          name: c.tool.name,
          callExpr,
          signature,
          summary,
        });
      }
    }
  }

  return entries;
}

function formatPinnedToolsSection(entries: readonly PinnedToolEntry[]): string {
  const mcpGroups = new Map<string, PinnedToolEntry[]>();
  const nonMcp: PinnedToolEntry[] = [];
  for (const e of entries) {
    if (e.namespace) {
      let list = mcpGroups.get(e.namespace);
      if (!list) {
        list = [];
        mcpGroups.set(e.namespace, list);
      }
      list.push(e);
    } else {
      nonMcp.push(e);
    }
  }
  const lines: string[] = [];
  if (mcpGroups.size > 0) {
    lines.push('Pinned MCP tools (call via mcp("<ns>").<method>(args)):');
    for (const [ns, group] of mcpGroups) {
      lines.push(`mcp(${JSON.stringify(ns)}):`);
      for (const item of group) {
        lines.push(item.summary ? `- ${item.signature}: ${item.summary}` : `- ${item.signature}`);
      }
    }
  }
  if (nonMcp.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("Pinned tools:");
    for (const item of nonMcp) {
      lines.push(item.summary ? `- ${item.signature}: ${item.summary}` : `- ${item.signature}`);
    }
  }
  return lines.join("\n");
}
