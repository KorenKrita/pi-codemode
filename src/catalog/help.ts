import { HOST_GLOBAL_NAMES } from "../source/index.ts";
import { isDiscoverableExposure, namespaceName, scriptToolName, type LoadoutToolInfo, type PrepareLoadoutInput } from "./loadout.ts";
import { inferMcpNamespace, resolveMcpServerTools } from "./mcp-resolver.ts";
import { formatJsonSchemaAsTs } from "./schema-ts.ts";

export interface KeptHelperInfo {
  name: string;
  signature: string;
  description?: string;
  promptGuidelines?: readonly string[];
}

/** Supply a current snapshot at each guest discovery call, not at VM creation. */
export interface CatalogSnapshot extends Pick<PrepareLoadoutInput, "callable">,
  Partial<Pick<PrepareLoadoutInput, "getNamespace" | "getPromptGuidelines" | "getExposure">> {
  keptHelpers?: readonly KeptHelperInfo[];
}

export interface SearchToolsOptions {
  namespace?: string;
  limit?: number;
}

export interface ToolSearchResult {
  name: string;
  scriptName: string;
  description: string;
  namespace?: string;
}

const TOPICS = {
  files: [
    "Read with read(path), read.json(path), or read.lines(path). Use edit for exact replacements, modify for computed changes, and write for whole-file content. Use a postlude raw block for literal text. Use grep or find to locate content, and undo or undo.list for tracked edits.",
    "Signatures:",
    "- read(path, opts?: { offset?: number; limit?: number }): Promise<string>",
    "- read.json(path): Promise<any>; read.lines(path, optsOrStart?, endLine?): Promise<string[]> (strips trailing newline)",
    "- write(path, content, opts?: { expectedHash?: string }): Promise<{ path, hash, preHash, bytes }>",
    "- edit(path, oldStr, newStr) | edit(path, [oldStr, newStr][]): Promise<{ path, hash, preHash, bytes }>",
    "- modify(path, (lfText: string) => string | Promise<string>): Promise<{ path, hash, preHash, bytes }>",
    "- grep(pattern, pathOrOpts?) | grep({ pattern, path?, glob?, context?, limit?, literal?, ignoreCase? }): Promise<string>",
    "- find(pattern, pathOrOpts?) | find({ pattern, path?, exclude?, limit? }): Promise<string>",
    "- undo(path, steps = 1): Promise<{ undone, path, restoredHash, deleted, detail }>; undo.list(path?): Promise<UndoEntry[]>",
  ].join("\n"),
  jobs: [
    "Use $(command) or the $ tagged template. .timeout(ms) sets the kill deadline; .waitFor(ms) sets the observation budget. .waitFor(0) returns a job handle. Use jobs() or job(id) to inspect jobs.",
    "Signatures & return shapes:",
    "- $(cmd).cwd(dir).timeout(ms).waitFor(ms).nothrow().quiet().survive(flag?) -> Promise<{ jobId, state, exitCode, exit_code, output, stdout, waitFor, tail, kill, status, adopt }>",
    "- $(cmd).text(): Promise<string>; $(cmd).json(): Promise<any>; $(cmd).lines(): Promise<string[]> (strips single trailing newline)",
    "- jobs(): Promise<JobSnapshot[]>; job(id) -> chainable handle/Promise (both `await job(id).tail()` and `(await job(id)).tail()` work)",
    "- handle.status(): Promise<{ jobId, commandSummary, state, elapsedMs, reachable, receipt?: { exitCode, signal, killedBy } }>",
  ].join("\n"),
  state: [
    "Use vars(), forget(name), and recycle() for VM state. keep(name, fn) retains a pure helper on this branch; keep.save(name) requests approval to promote it to the personal library. store(key, val) and load(key) use session storage, not encrypted snapshots.",
    "Terminal controls (immediately seal and end the current cell; code after `await` will not run):",
    "- await ask(questions): returns structured { status, dialogId, response }",
    "- await advisor(): forwards cell outputs + effect ledger to advisor",
    "- await new_context(opts?): schedules context rollover and appends live vars when accepted",
  ].join("\n"),
  mcp: 'Use mcp(name) or tools.mcp__<server>__<method>. The namespace proxy can be used without await. MCP tools return unwrapped structuredContent directly (e.g. res.projects, not res.structuredContent.projects). Use ns.$tools(), ns.$help(method?), ns.$schema(method), or ns.$call("exactName", args) for reserved names and exact lookup. Call describeNamespace() with no args to list all live namespaces.',
} as const;

type GlobalDoc = [signature: string, usage: string];

const GLOBALS = {
  $: ['$(command: string, opts?: ShellOptions); $`command ${value}`', "Shell builder: .text(), .json(), .lines(), .nothrow(), .quiet(), .timeout(ms), .waitFor(ms), .cwd(dir), .survive(flag?). See help(\"jobs\")."],
  ALL_TOOLS: ["ALL_TOOLS", "Live callable-tool directory."],
  _: ["_: unknown", "Result of the previous expression."],
  advisor: ["advisor()", "Consult the advisor and end this cell."],
  ask: ["ask(questions: AskQuestion[])", "Ask the user and end this cell; inspect the structured outcome."],
  console: ["console.log(...args: unknown[])", "Emit a console message; also supports info, warn, and error."],
  describeNamespace: ["describeNamespace(namespace: string)", "Show a live MCP namespace's tools and signatures."],
  describeTool: ["describeTool(name: string)", "Show a callable tool's declaration and guidelines."],
  diff: ["diff(a: unknown, b: unknown, opts?: DiffOptions)", "Compare two values."],
  edit: ["edit(path: string, oldStr: string, newStr: string); edit(path: string, replacements: [string, string][])", "Replace unique text; all batch matches use the original file."],
  exit: ["exit(): never", "Exit the current cell."],
  ffind: ["ffind(args: FfindArgs)", "Search paths by fuzzy frecency."],
  find: ["find(args: FindArgs)", "Find paths by exact glob or fd matching."],
  forget: ["forget(name: string): boolean", "Remove a VM binding."],
  grep: ["grep(args: GrepArgs)", "Find structured content matches."],
  help: ["help(topic?: string)", "List the directory or inspect an exact topic, tool, namespace, or helper."],
  history: ["history(args: HistoryArgs)", "Query session history."],
  image: ["image(dataUrlOrBlock: string | ImageBlock)", "Attach an image to the result."],
  job: ["job(id: string)", "Look up a job. An explicit job.waitFor(ms) observes it without applying a new kill deadline."],
  jobs: ["jobs()", "List jobs and their status."],
  keep: ["keep(name: string, fn: Function)", "Retain a pure function, arrow function, or async function on the current branch. See also keep.save(name)."],
  load: ["load(key: string)", "Read a value from session storage."],
  mcp: ["mcp(name: string)", TOPICS.mcp],
  models: ["models.classify(args); models.generateImages(args)", "Classify inputs or generate images."],
  modify: ["modify(path: string, fn: (lfText: string) => string | Promise<string>)", "Transform normalized LF text while preserving the original line endings of unchanged lines."],
  new_context: ["new_context(opts?: NewContextOptions)", "Schedule a context switch and end this cell."],
  notes: ["notes(args: NotesArgs)", "Access session notes."],
  personal: ["personal.<name>", "Read-only namespace of approved personal helpers."],
  preview: ["preview(val: unknown, opts?: PreviewOptions)", "Inspect a bounded preview of a value."],
  raw: ["raw(name: string): string; raw.NAME", 'Append a literal block after the JS: "=== raw:NAME ===", then the text, then "=== end:NAME ===" on its own line. Not an editor.'],
  read: ["read(path: string, opts?: ReadOptions)", "Read text or an image. See also read.json(path) and read.lines(path, opts?)."],
  recycle: ["recycle()", "Rebuild the VM to reclaim its memory."],
  searchTools: ["searchTools(query: string, opts?: { namespace?: string; limit?: number })", "Search currently callable tool names and descriptions."],
  sleep: ["sleep(ms: number)", "Wait before continuing the cell."],
  store: ["store(key: string, val: unknown)", "Write a value to session storage, not encrypted snapshots."],
  table: ["table(rows: unknown[], opts?: TableOptions)", "Present rows as a table."],
  text: ["text(val: unknown)", "Emit text or a JSON representation of the value."],
  tools: ["tools.<scriptName>(args)", "Call a tool by its script name. Use help(name) for the parameter declaration and any guidelines."],
  undo: ["undo(path: string, n?: number)", "Undo tracked edits, refusing to overwrite a mismatched file. See also undo.list(path?)."],
  vars: ["vars()", "List live variable names, kinds, and type/size summaries without invoking getters."],
  write: ["write(path: string, content: string, opts?: WriteOptions)", "Write whole-file content. See also write.json(path, val, opts?)."],
} satisfies Record<(typeof HOST_GLOBAL_NAMES)[number], GlobalDoc>;

const SUBHELPERS = {
  "$.raw": ["$.raw(val: unknown)", "Interpolate intentional raw shell text instead of shell-quoting it."],
  "keep.save": ["keep.save(name: string)", "Ask for approval to save a branch helper in the personal library."],
  "models.classify": ["models.classify(args: ClassifyArgs)", "Classify an input."],
  "models.generateImages": ["models.generateImages(args: GenerateImagesArgs)", "Generate images."],
  "read.json": ["read.json(path: string)", "Read and parse JSON."],
  "read.lines": ["read.lines(path: string, opts?: ReadOptions)", "Read text and split it into lines."],
  "undo.list": ["undo.list(path?: string)", "List tracked edits, optionally for a single path."],
  "write.json": ["write.json(path: string, val: unknown, opts?: WriteOptions)", "Serialize and write JSON."],
} satisfies Record<string, GlobalDoc>;

const globalDocs: ReadonlyMap<string, GlobalDoc> = new Map(Object.entries({ ...GLOBALS, ...SUBHELPERS }));

function callable(snapshot: CatalogSnapshot): LoadoutToolInfo[] {
  return snapshot.callable.filter(({ name }) => isDiscoverableExposure(snapshot.getExposure?.(name)));
}

function namespaceOf(name: string, snapshot: CatalogSnapshot): string | undefined {
  return namespaceName(inferMcpNamespace(name, snapshot.getNamespace?.(name)));
}

function resolveNamespace(name: string, snapshot: CatalogSnapshot, tools = callable(snapshot)) {
  return resolveMcpServerTools(name, tools, (tool) => snapshot.getNamespace?.(tool));
}

function toolDoc(tool: LoadoutToolInfo, snapshot: CatalogSnapshot): string {
  return withGuidelines(
    formatJsonSchemaAsTs(scriptToolName(tool.name), tool.description ?? "", tool.parameters, tool.outputSchema),
    snapshot.getPromptGuidelines?.(tool.name),
  );
}

function withGuidelines(doc: string, guidelines?: readonly string[]): string {
  return guidelines?.length ? [doc, "", "Guidelines:", ...new Set(guidelines)].join("\n") : doc;
}

function toolByName(name: string, snapshot: CatalogSnapshot): LoadoutToolInfo | undefined {
  const tools = callable(snapshot);
  const exact = tools.find((tool) => tool.name === name);
  if (exact) return exact;

  const aliased = tools.filter((tool) => scriptToolName(tool.name) === scriptToolName(name));
  if (aliased.length > 1) {
    throw new Error(`Ambiguous tool ${JSON.stringify(name)}: ${aliased.map((tool) => tool.name).sort().join(", ")}`);
  }
  if (aliased.length) return aliased[0];

  const dot = name.indexOf(".");
  if (dot > 0) return resolveNamespace(name.slice(0, dot), snapshot, tools)?.resolveMethod(name.slice(dot + 1));
  return undefined;
}

export function searchTools(query: string, snapshot: CatalogSnapshot, opts: SearchToolsOptions = {}): ToolSearchResult[] {
  const tokens = scriptToolName(query.trim().toLowerCase()).split(/\s+/).filter(Boolean);
  const tools = callable(snapshot);
  const namespace = opts.namespace === undefined ? undefined : resolveNamespace(opts.namespace, snapshot, tools)?.namespace;
  if (opts.namespace !== undefined && namespace === undefined) return [];

  const results: ToolSearchResult[] = [];
  const seen = new Set<string>();
  for (const tool of [...tools].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    const ns = namespaceOf(tool.name, snapshot);
    if (namespace !== undefined && namespace !== ns) continue;
    const description = tool.description ?? "";
    const haystack = scriptToolName(`${tool.name} ${ns ?? ""} ${description}`.toLowerCase());
    if (!tokens.every((token) => haystack.includes(token))) continue;
    results.push({ name: tool.name, scriptName: scriptToolName(tool.name), description, ...(ns ? { namespace: ns } : {}) });
  }
  return opts.limit === undefined ? results : results.slice(0, Math.max(0, opts.limit));
}

export interface ToolSchemaInfo {
  name: string;
  scriptName: string;
  description: string;
  namespace?: string;
  parameters?: unknown;
  outputSchema?: unknown;
  promptGuidelines?: string[];
}

export interface DescribeNamespaceOptions {
  full?: boolean;
}

const COMPACT_NAMESPACE_THRESHOLD = 12;

export function describeTool(name: string, snapshot: CatalogSnapshot): string {
  const tool = toolByName(name, snapshot);
  return tool ? toolDoc(tool, snapshot) : `No callable tool named ${JSON.stringify(name)}.`;
}

function unwrapMcpOutputSchemaForInfo(schema: unknown): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const props = (schema as { properties?: Record<string, unknown> }).properties;
  if (props && typeof props === "object" && "content" in props && "structuredContent" in props && props.structuredContent !== undefined) {
    return props.structuredContent;
  }
  return schema;
}

export function describeToolSchema(name: string, snapshot: CatalogSnapshot): ToolSchemaInfo | null {
  const tool = toolByName(name, snapshot);
  if (!tool) return null;
  const ns = namespaceOf(tool.name, snapshot);
  const guidelines = snapshot.getPromptGuidelines?.(tool.name);
  return {
    name: tool.name,
    scriptName: scriptToolName(tool.name),
    description: tool.description ?? "",
    ...(ns ? { namespace: ns } : {}),
    ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
    ...(tool.outputSchema !== undefined ? { outputSchema: unwrapMcpOutputSchemaForInfo(tool.outputSchema) } : {}),
    ...(guidelines?.length ? { promptGuidelines: [...new Set(guidelines)] } : {}),
  };
}

function summarizeParamsInline(parameters: unknown): string {
  if (!parameters || typeof parameters !== "object") return "";
  const schema = parameters as { properties?: Record<string, unknown>; required?: unknown };
  if (!schema.properties || typeof schema.properties !== "object") return "";
  const req = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []);
  const keys = Object.keys(schema.properties).sort((a, b) => {
    const ar = req.has(a) ? 0 : 1;
    const br = req.has(b) ? 0 : 1;
    return ar !== br ? ar - br : a < b ? -1 : a > b ? 1 : 0;
  });
  const preview = keys.slice(0, 6).map((k) => (req.has(k) ? k : `${k}?`));
  if (keys.length > 6) preview.push(`+${keys.length - 6}`);
  return preview.join(", ");
}

function compactFirstSentence(description = ""): string {
  const compact = description.trim().replace(/\s+/g, " ");
  if (!compact) return "";
  const end = compact.search(/[.!?](?=\s|$)/);
  const sentence = end === -1 ? compact : compact.slice(0, end + 1);
  return sentence.length > 100 ? `${sentence.slice(0, 99).trimEnd()}…` : sentence;
}

function listLiveNamespacesText(snapshot: CatalogSnapshot): string {
  const tools = searchTools("", snapshot);
  const counts = new Map<string, number>();
  for (const t of tools) {
    if (!t.namespace) continue;
    counts.set(t.namespace, (counts.get(t.namespace) ?? 0) + 1);
  }
  const names = [...counts.keys()].sort();
  if (names.length === 0) return "Live MCP namespaces: none";
  const lines = names.map((ns) => {
    const short = ns.replace(/^mcp__/, "").replace(/-/g, "_");
    return `- ${ns} (${counts.get(ns)} tools) — mcp("${short}") / describeNamespace("${short}")`;
  });
  return [`Live MCP namespaces (${names.length}):`, ...lines].join("\n");
}

function namespaceDoc(
  resolution: NonNullable<ReturnType<typeof resolveNamespace>>,
  snapshot: CatalogSnapshot,
  opts?: DescribeNamespaceOptions,
): string {
  const methodNames = resolution.$tools();
  if (!opts?.full && methodNames.length > COMPACT_NAMESPACE_THRESHOLD) {
    const short = resolution.namespace.replace(/^mcp__/, "").replace(/-/g, "_");
    const lines = methodNames.map((method) => {
      const tool = resolution.$call(method)!;
      const params = summarizeParamsInline(tool.parameters);
      const summary = compactFirstSentence(tool.description);
      return `- ${method}({ ${params} })${summary ? `: ${summary}` : ""}`;
    });
    return [
      `MCP namespace: ${resolution.namespace} (${methodNames.length} tools — compact summary)`,
      resolution.description,
      resolution.instructions,
      lines.join("\n"),
      `Use describeTool("${short}.<method>") or describeTool.schema("${short}.<method>") for full schema, or describeNamespace("${short}", { full: true }).`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const methods = methodNames.map((method) => {
    // $call intentionally uses exact lookup, so all colliding alias spellings can be documented.
    const tool = resolution.$call(method)!;
    return `${method}:\n${toolDoc(tool, snapshot)}`;
  });
  return [`MCP namespace: ${resolution.namespace}`, resolution.description, resolution.instructions, ...methods]
    .filter(Boolean)
    .join("\n\n");
}

export function describeNamespace(
  name: string | undefined,
  snapshot: CatalogSnapshot,
  opts?: DescribeNamespaceOptions,
): string {
  if (!name || !name.trim()) {
    return listLiveNamespacesText(snapshot);
  }
  const resolution = resolveNamespace(name, snapshot);
  return resolution ? namespaceDoc(resolution, snapshot, opts) : `No callable MCP namespace named ${JSON.stringify(name)}.\n${listLiveNamespacesText(snapshot)}`;
}

export function help(topic: string | undefined, snapshot: CatalogSnapshot): string {
  if (topic === undefined) {
    const tools = searchTools("", snapshot);
    const namespaces = [...new Set(tools.flatMap(({ namespace }) => namespace ? [namespace] : []))].sort();
    const kept = [...new Set(snapshot.keptHelpers?.map(({ name }) => name))].sort();
    return [
      `Topics: ${Object.keys(TOPICS).join(", ")}`,
      `Globals: ${[...globalDocs.keys()].sort().join(", ")}`,
      `External tools: ${tools.filter(({ namespace }) => !namespace).map(({ scriptName }) => scriptName).join(", ") || "none"}`,
      `MCP namespaces: ${namespaces.join(", ") || "none"}`,
      `MCP tools: ${tools.filter(({ namespace }) => namespace).map(({ scriptName }) => scriptName).join(", ") || "none"}`,
      `Kept helpers: ${kept.join(", ") || "none"}`,
    ].join("\n");
  }
  if (topic === "mcp") {
    return `${GLOBALS.mcp.join("\n")}\n\n${listLiveNamespacesText(snapshot)}`;
  }
  if (Object.hasOwn(TOPICS, topic)) return TOPICS[topic as keyof typeof TOPICS];
  const global = globalDocs.get(topic);
  if (global) return withGuidelines(global.join("\n"), snapshot.getPromptGuidelines?.(topic));
  const kept = snapshot.keptHelpers?.find(({ name }) => name === topic);
  if (kept) {
    return withGuidelines([kept.signature, kept.description].filter(Boolean).join("\n"), kept.promptGuidelines);
  }
  const tool = toolByName(topic, snapshot);
  if (tool) return toolDoc(tool, snapshot);
  const resolution = resolveNamespace(topic, snapshot);
  return resolution ? namespaceDoc(resolution, snapshot) : `No help for ${JSON.stringify(topic)}. Call help() for the directory.`;
}
