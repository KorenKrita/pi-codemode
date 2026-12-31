import { HOST_GLOBAL_NAMES } from "../source/index.ts";
import { compactFirstSentence, isDiscoverableExposure, namespaceName, scriptToolName, type HelperAvailability, type LoadoutToolInfo, type PrepareLoadoutInput } from "./loadout.ts";
import { inferMcpNamespace, resolveMcpServerTools } from "./mcp-resolver.ts";
import { formatJsonSchemaAsTs } from "./schema-ts.ts";
import { DEFAULT_TOOL_ADAPTERS, adapterCallKey, findAdapterByCallKey, findAdapterByGlobal, findAdapterByTool, findExactAdapterByTool, type ToolAdapterSpec } from "./tool-adapters.ts";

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
  toolAdapters?: readonly ToolAdapterSpec[];
  helpers?: HelperAvailability;
}

export interface SearchToolsOptions {
  namespace?: string;
  limit?: number;
  full?: boolean;
  nameOnly?: boolean;
  matchNameOnly?: boolean;
  namesOnly?: boolean;
  compact?: boolean;
}

export interface ToolSearchResult {
  call: string;
  backendCall?: string;
  aliasOf?: string;
  name?: string;
  scriptName?: string;
  description?: string;
  params?: string;
  namespace?: string;
}

const TOPICS = {
  files: "",
  jobs: [
    "Shell execution & unified jobs ($(cmd), $(['cmd', ...argv]), or $`...` in configured bash shell from settings.json shellPath, falling back to bash/sh):",
    "- Direct argv execution: $(['cmd', ...argv], opts?) spawns argv[0] directly with shell: false (no shell quoting or expansion; ideal for regexes, SQL, or inline scripts).",
    "- Lazy execution: nothing runs until awaited, and each await on the same builder launches a new job (save the resolved handle to re-observe).",
    "- Quoting: tagged $ templates auto-quote interpolated values (strings/numbers directly; arrays expand each element into a space-separated quoted arg, supporting nested arrays and $.raw() elements); wrap raw shell syntax in $.raw(val). Unwrapped ${val} inside heredoc bodies is rejected to prevent silent quoting corruption (use .stdin(text), $(['cmd', ...argv]), $(raw.NAME), or $.raw(val)). Use $(String.raw`...`) or raw('NAME') / raw.NAME for backslashes.",
    "- Modifiers (chain before await):",
    "  - .stdin(text): pipe a UTF-8 string (up to 16 MiB) to process stdin (also accepted via opts.stdin; chain before .background()).",
    "  - .cwd(dir): working directory (expands ~, relative to host cwd).",
    "  - .timeout(ms): kill deadline 1..14400000 (finite number truncated to ms; when used without .waitFor()/.background(), also raises the sync wait window up to min(timeout + 5s, 30 min) and extends the default cell wall timeout unless // @options sets timeout_ms; cell timeout does not kill running jobs).",
    "  - .waitFor(ms): observation window 0..2147483647 (default 45000; explicit waits past 45s also extend the default cell wall timeout); positive waitFor schedules a wakeup if still running at expiry; waitFor(0) launches without registering a wakeup.",
    "  - .nothrow(flag?): return nonzero exits/kills instead of throwing (rg/grep exit 1 on no match).",
    "  - .quiet(flag?): output is captured by default; .quiet() (flag defaults to true) blanks .output/.stdout and redacts ledger, errors & wakeups (handle.tail()/waitFor() still read captured output; .quiet(false) restores normal output; incompatible with .text()/.lines()/.json()/.background()).",
    "  - .survive(flag?): keep job alive past host exit.",
    "- Output capture & errors:",
    "  - Captures merged stdout/stderr decoded as UTF-8 directly into JS up to the 16 MiB physical ceiling (disk output.log spooled up to 64 MiB); outputs over 16 MiB keep head + omission marker with outputLogPath + tail (redirect huge/binary output to a file).",
    "  - Nonzero exit throws EXIT_NONZERO with { code, toolName: 'bash', exitCode, jobId, status, state, output (full redacted UTF-8 up to 16 MiB), truncated, outputBytes, outputLogPath? }; timeout/kill throws ETIMEDOUT / EKILLED.",
    "- Output shortcuts: $(cmd).text() | .lines() | .json() -> Promise<string | string[] | any | JobHandle> (.text()/.lines() strip one trailing \\n; .json() strips leading BOM, parses full output up to 16 MiB or reads disk output.log up to 64 MiB, and throws TRUNCATED_OUTPUT only if truncated past the physical cap; all three return a running JobHandle if still running past observation window).",
    "- Background jobs: await $(cmd).background({ wake: true }) starts the job and returns a handle. Save its ID, finish independent work and end the turn. Waiting inside a cell blocks chat, even with Promise.race. Do not sleep, poll or wait for the callback. After notification use await job(id).waitFor(0) to collect the result. Chain .cwd/.timeout/.nothrow/.survive before .background(). Wakeups arrive coalesced after the current turn ends; observing completion via handle.status()/waitFor() cancels not-yet-queued wakeups while jobs() does not. Use .background({ wake: false }) for guaranteed silent waits.",
    "- T3 keep-alive: in T3 Code, running background jobs trigger a periodic 'Keep-alive' follow-up every ~25 minutes (.quiet() jobs are redacted) to prevent idle cutoff; when one arrives, reply with one short status line and end the turn without starting new work (configured via codemode.t3KeepAliveMs or PI_CODEMODE_KEEPALIVE_MS).",
    "- Return shapes & handles:",
    "  - Plain await $(cmd) -> { jobId, state, exitCode?: number | null, output, truncated?, outputBytes?, outputLogPath?, signal?, killedBy? } (non-enumerable waitFor/tail/kill/status/adopt + .id/.stdout/.exit_code aliases; finished non-quiet results also support .text()/.lines()/.json()).",
    "  - jobs(opts?: { running: boolean } | { status: 'starting' | 'running' | 'exited' | 'killed' | 'unknown' }): Promise<Array<{ jobId, commandSummary, state, exitCode?, signal?, killedBy?, elapsedMs, reachable, receipt?: { startedAt, finishedAt, outputBytes?, truncated?, adoptions } }>>.",
    "  - job(id): synchronously validates non-empty string and returns chainable handle/thenable (unknown IDs reject asynchronously with JOB_NOT_FOUND; handle.tail/waitFor/adopt reject asynchronously on invalid arguments).",
    "  - handle.waitFor(ms?): Promise<{ outcome: 'finished' | 'pending', jobId, state, exitCode?, output?, reachable, ... }> (default 45000, never throws on nonzero). With a registered completion wakeup, a wait over 5000 ms checks once and returns finished or pending without waiting for exit; handle.tail({ bytes?, lines? }): Promise<string>; handle.kill(); handle.status(); handle.adopt(reason?: string).",
  ].join("\n"),
  state: "",
  mcp: 'Use mcp(name) or tools.mcp__<server>__<method>. Obtaining the namespace proxy `const ns = mcp(name)` is synchronous (no await), while all proxy methods are async: await ns.<method>(args), await ns.$tools(), await ns.$help(method?, { signatureOnly?, argsOnly? }), await ns.$schema(method), or await ns.$call("exactName", args) for reserved names and exact lookup. MCP tools return unwrapped structuredContent objects or plain text strings directly (no .structuredContent or .content[0].text wrapper). Call describeNamespace() with no args to list all live namespaces.',
  output: [
    "Direct emitters (append to cell output immediately): text(val), console.log/info/warn/error(...args), await image(dataUrl | { data: base64, mimeType }). Cell output order: text() blocks, then <console_output>, then return value.",
    "Formatters (RETURN a formatted string — they do NOT print automatically; pass the result to text(...), console.log(...), or return it):",
    "- await table(rows: unknown[], opts?: { columns?: string[]; maxRows?: number; maxCellChars?: number; maxColumns?: number; maxTotalChars?: number }): Promise<string>  (defaults: maxRows 50, maxCellChars 100 for <=3 cols / 60 for >3 cols; e.g. `text(await table(rows))`)",
    "- await diff(oldText: string, newText: string, opts?: { labelA?: string; labelB?: string; context?: number; maxLines?: number; maxTotalChars?: number; showFormat?: boolean; patch?: boolean }): Promise<string>  (standard unified diff with @@ -a,b +c,d @@ hunks; default context: 3; equal inputs return '' in patch mode, a format header with showFormat: true, and '(no differences)' otherwise; emits # format headers on BOM/EOL diff or always with showFormat: true; for git-applicable patches pass { patch: true, labelA: 'a/path', labelB: 'b/path' } — patch mode uses default maxLines 400 [clamped to 10..4000], maxTotalChars floor 128, enforces min context 1, and rejects with DIFF_TOO_LARGE if patch exceeds effective maxLines/maxTotalChars)",
    "- await preview(val, opts?: { maxDepth?: number; maxItems?: number; maxStringChars?: number; maxTotalChars?: number }): Promise<string>  (multi-line bounded preview; handles circular refs, BigInt, Map/Set/Error/RegExp/Date/TypedArray; defaults: maxDepth 3, maxItems 20, maxStringChars 200 [depth-0 800], maxTotalChars 16000)",
  ].join("\n"),
  options: [
    '// @options: { "timeout_ms"?: number, "max_output_tokens"?: number }',
    "Optional line-1 directive (exact `// @options: {...}` on line 1 only; lines 2+ are ignored; block `/* @options: */` fails). timeout_ms is a positive integer in 1..2147483647 (default 120000 ms); max_output_tokens is a positive integer controlling the display output cap at 4 chars/token (default 48000 chars / 12000 tokens).",
  ].join("\n"),
} as const;

type GlobalDoc = [signature: string, usage: string];

const GLOBALS = {
  $: ['$(command: string | string[], opts?: ShellOptions); $`command ${value}`', "Shell builder ($(['cmd', ...argv]) runs with shell: false): .stdin(text), .background({ wake: boolean }), .text(), .json(), .lines(), .nothrow(), .quiet(), .timeout(ms), .waitFor(ms), .cwd(dir), .survive(flag?). See help(\"jobs\")."],
  ALL_TOOLS: ["ALL_TOOLS: Array<{ call, backendCall?, name, scriptName, params?, description, namespace? }>", "Sync snapshot of all live callable tools. For built-ins wrapped by codemode ($/read/write/edit), params & description reflect the underlying backendCall (see help('files') / help('jobs') for the ergonomic wrapper signatures). Prefer searchTools() or describeNamespace() for filtered discovery."],
  _: ["_: unknown", "Result of the previous expression."],
  advisor: ["advisor()", "Consult the advisor and end this cell."],
  ask: ["ask(questions: AskQuestion[]): Promise<{ status, dialogId, processEpoch, response }>", "Ask the user and end this cell; inspect the structured outcome ({ status, dialogId, processEpoch, response })."],
  console: ["console.log(...args: unknown[])", "Emit a console message; also supports info, warn, and error."],
  describeNamespace: ["describeNamespace(namespace?: string, opts?: { filter?: string; prefix?: string; namesOnly?: boolean; limit?: number; full?: boolean; structured?: boolean })", "Without a namespace, lists all live MCP namespaces (`structured` controls output shape). With a namespace, inspects its tools (`filter`, `prefix`, `namesOnly`, `limit`, `full`, `structured`)."],
  describeTool: ["describeTool(nameOrHit: string | { call: string }, opts?: { signatureOnly?: boolean; argsOnly?: boolean })", "Show a callable tool's declaration and guidelines (for built-in globals like read.hex use help('<global>')). signatureOnly compacts param comments while keeping output schemas; argsOnly keeps full param comments and omits output schemas."],
  diff: ["diff(oldText: string, newText: string, opts?: { labelA?: string; labelB?: string; context?: number; maxLines?: number; maxTotalChars?: number; showFormat?: boolean; patch?: boolean }): Promise<string>", "Return a unified diff string for two text strings (does not auto-print; emit via text(...) or return; pass { patch: true, labelA: 'a/file', labelB: 'b/file' } for git-applicable patches — labels cannot contain NUL/CR/LF/tab, patch mode enforces min context 1, default maxLines 400 [hard cap 4000], and throws DIFF_TOO_LARGE instead of truncating)."],
  edit: ["edit(path: string, oldStr: string, newStr: string, opts?: { diff?: boolean }); edit(path: string, replacements: [string, string][], opts?: { diff?: boolean })", "Replace unique text; all batch matches use the original file. Use {diff:true} to get a bounded .diff (requires read)."],
  exit: ["exit(value?: unknown): never", "Exit the current cell early (commits prior variable bindings; optionally returns value). Implemented as a control signal — rethrow inside catch blocks and do not return from finally."],
  ffind: ["ffind(pattern: string, pathOrOpts?) | ffind({ pattern?, path?, exclude?, limit?, cursor?, structured?, includeRaw? })", "Fuzzy frecency path search (returns { paths, cursor?, truncated, raw? } by default; pass structured: false for plain text; aliases find when no separate ffind tool is registered). See also ffind.paths() and help(\"files\")."],
  find: ["find(pattern: string, pathOrOpts?) | find({ pattern?, path?, glob?, exclude?, limit?, cursor?, structured?, includeRaw? })", "Find paths (returns { paths, cursor?, truncated, raw? } by default; pass structured: false for plain text; bare patterns fuzzy-match across the whole path; use path globs like 'dir/**/*.ts' for exact matching). See also find.paths() and help(\"files\")."],
  forget: ["forget(name: string): boolean", "Remove a single VM binding or kept helper (reclaims memory via post-cell compaction when linear memory is high)."],
  grep: ["grep(pattern: string, pathOrOpts?) | grep({ pattern, path?, glob?, exclude?, context?, limit?, cursor?, literal?, regex?, ignoreCase?, caseSensitive?, structured?, includeRaw? })", "Search file contents (returns { matches, suggestions?, cursor?, truncated, raw? } by default; pass structured: false for plain text; pass literal: true or regex: true explicitly when exact semantics matter; with FFF, limit is a page target — follow cursor until absent). See help(\"files\")."],
  help: ["help(topic?: string)", "List the directory or inspect an exact topic, tool, namespace, or helper."],
  image: ["await image(base64DataUrl: string | { mimeType: string; data: string }): Promise<{ attached: true; mimeType: string }>", "Attach a complete PNG, JPEG, GIF, or WebP image to the cell result. Invalid image data rejects asynchronously with code: 'INVALID_IMAGE', toolName: 'image'; if an input getter throws, the promise rejects with that exception unchanged."],
  job: ["job(id: string)", "Look up a job. With wake: true, end the turn instead of waiting. After notification use await job(id).waitFor(0)."],
  jobs: ["jobs(opts?: { running?: boolean; status?: string })", "List jobs and their state (pass { running: true } for active jobs only)."],
  keep: ["keep(name: string, fn: Function): Promise<{ kept, revision, sha256 }>", "Retain a pure helper on this branch. Registers `name` directly — call `name(...)`, not the return value. See also keep.save(name)."],
  load: ["load(key: string)", "Read a value from session storage."],
  mcp: ["mcp(name: string)", TOPICS.mcp],
  page: [
    'await page(id: string, opts?: { offset?: number; limit?: number; lineNumbers?: boolean; charOffset?: number; maxChars?: number; grep?: string; regex?: boolean; literal?: boolean; ignoreCase?: boolean; caseSensitive?: boolean; json?: boolean }): Promise<{ id, ref, label, totalLines, chars, offset?, returnedLines?, totalChars?, charOffset?, returnedChars?, truncated, next?, hint?, truncatedUpstream?, text? | json? | matches? }>',
    'Read a session-scoped L2 paged output (@pN or "pN"). Text: (await page("p1")).text; parsed JSON: (await page("p1", {json:true})).json; line matches: (await page("p1", {grep:"..."})).matches. Defaults: full page from offset=1 up to 1 MiB (maxChars=1048576; pass maxChars=0 for unlimited, or explicit offset/limit/charOffset/maxChars to slice — filter in JS before returning). Truncated text reads include `next` continuation params and a `hint` (omitted when untruncated). grep mode returns all matching lines with full text (default literal, case-insensitive; no limit parameter; stops only at the 16 MiB physical JS ceiling); json: true parses full page as JSON. See also page.put(), page.list(), page.pin().',
  ],
  classify: [
    'await classify({ state: Record<string, unknown>, questions: Record<string, ChoiceQuestion | ScoreQuestion | BoolQuestion>, images?: Array<string | { data: string; mimeType: "image/png" | "image/jpeg"; type?: "image" }> }, { timeoutMs?: number }?): Promise<Record<string, ClassifierAnswer>>',
    'Run the preset System One classifier over structured state (and optional PNG/JPEG images: local file paths, base64 image data URLs, or objects from read(p, { attach: false, includeData: true }).images). Returns flattened answers map directly; throws structured INVALID_OPTION / UNAVAILABLE / ETIMEDOUT / ECANCELLED / CLASSIFY_ERROR on failure. Also tolerates positional classify(state, questions, opts?).',
  ],
  llm: [
    "await llm(prompt: string, opts?: { system?: string; input?: unknown; json?: boolean; schema?: Record<string, unknown>; images?: Array<string | { data: string; mimeType: string; type?: 'image' }>; timeoutMs?: number }): Promise<string | unknown>",
    "Stateless single-turn preset fast model call (queued concurrency; no tools). Serializes and fences `input` inside <input_data> as untrusted data; `images` accepts local file paths, base64 image data URLs, or { data, mimeType, type? } objects. `json: true` parses JSON; `schema` validates strictly against JSON Schema; both do 1 corrective retry. Throws SCHEMA_VALIDATION / TRUNCATED_OUTPUT / INVALID_OPTION / UNAVAILABLE / ETIMEDOUT / ECANCELLED / LLM_ERROR. Also tolerates single-object llm({ prompt, ...opts }).",
  ],
  modify: ["modify(path: string, fn: (lfText: string) => string | Promise<string>, opts?: { diff?: boolean })", "Transform normalized LF text while preserving the original line endings of unchanged lines. Use {diff:true} to get a bounded .diff."],

  personal: ["personal.<name>", "Read-only namespace of approved personal helpers."],
  preview: ["preview(val: unknown, opts?: { maxDepth?: number; maxItems?: number; maxStringChars?: number; maxTotalChars?: number }): Promise<string>", "Return a bounded preview string (does not auto-print; emit via text(...) or return)."],
  raw: ["raw(name: string): string; raw.NAME", 'Append a literal block after the JS: "=== raw:NAME ===", then the text, then "=== end:NAME ===" on its own line. Not an editor.'],
  read: ["read(path: string, opts?: { offset?: number; limit?: number; lineNumbers?: boolean; attach?: boolean; includeData?: boolean }): Promise<string | { text, attached, images }>", "Read text or an image (1-based offset; whole-file text preserves BOM & CRLF; offset/limit slices and read.lines normalize CRLF to LF while preserving BOM, and lineNumbers: true also strips leading UTF-8 BOM on line 1; image reads attach natively by default and return metadata without base64 unless includeData: true). See also read.json(path), read.lines(path, start?, end?), read.hex(path, opts?)."],
  searchTools: ["searchTools(query: string, opts?: { namespace?: string; limit?: number; matchNameOnly?: boolean; namesOnly?: boolean; compact?: boolean; full?: boolean })", "Search callable tools (default limit 15; multi-word queries AND-match; pass { full: true } for untruncated descriptions and no default limit). Each hit includes copy-ready `call` (e.g. mcp(\"t3_code\").t3_project_read). `matchNameOnly` restricts matching to names; `namesOnly`/`compact` returns lean `{ call, params? }[]` objects without descriptions."],
  sleep: ["sleep(ms: number)", "Wait before continuing the cell."],
  store: ["await store(key: string, val: unknown): Promise<void>", "Store a JSON round-trip of val under a non-empty string key for this session (survives forget.all()). Standard toJSON() applies; convert raw Map/Set first. Retrieve with await load(key)."],
  table: ["table(rows: unknown[], opts?: { columns?: string[]; maxRows?: number; maxCellChars?: number; maxColumns?: number; maxTotalChars?: number }): Promise<string>", "Return a formatted Markdown table string (does not auto-print; emit via text(await table(rows)) or return)."],
  text: ["text(val: unknown)", "Emit text or a JSON representation of the value."],
  tools: ["tools.<scriptName>(args)", "Call a tool by its script name. Use help(name) for the parameter declaration and any guidelines."],
  trash: ["trash(path: string, opts?: { ignoreMissing?: boolean }): Promise<{ trashed: boolean, path, resolvedPath, existedBefore: boolean }>", "Move a file or directory to Trash without shell quoting; throws structured ENOENT if absent unless { ignoreMissing: true }."],
  undo: ["undo(path: string, steps?: number)", "Undo tracked edits (default steps=1), refusing to overwrite a mismatched file. See also undo.list(path?)."],
  vars: ["vars(): Array<{ name, kind, typeSummary, sizeSummary, kept? }>", "List live variable names, kinds, and type/size summaries without invoking getters."],
  write: ["write(path: string, content: string, opts?: { expectedHash?: string; diff?: boolean })", "Write whole-file UTF-8 content (auto-creates parent dirs; expectedHash is SHA-256 hex or 'absent'). Use {diff:true} to get a bounded .diff (overwrites require read). See also write.json(path, val, opts?), write.bytes(path, bytes, opts?), write.base64(path, b64, opts?)."],
} satisfies Record<(typeof HOST_GLOBAL_NAMES)[number], GlobalDoc>;

const SUBHELPERS = {
  "$.raw": ["$.raw(val: unknown)", "Interpolate intentional raw shell text instead of shell-quoting it."],
  "describeTool.schema": ["describeTool.schema(nameOrHit: string | { call: string }): Promise<ToolSchemaInfo | null>", "Return a tool descriptor ({ call, name, scriptName, description, parameters, outputSchema?, namespace?, promptGuidelines? }) or null if not found; read .parameters for the input JSON Schema."],
  "keep.save": ["keep.save(name: string)", "Terminal control: seals the current cell and asks for approval to save a branch helper in personal.<name>."],
  "page.put": ["await page.put(val: unknown, label?: string): Promise<{ id, ref, label, chars, preview, pinned, truncatedUpstream? }>", "Store a string or JSON-serializable value in the session L2 page store and return its PageMeta handle (@pN)."],
  "page.list": ["await page.list(): Promise<Array<{ id, ref, label, chars, preview, pinned, truncatedUpstream? }>>", "List visible session L2 pages on the active branch (including pinned and handed-off pages)."],
  "page.pin": ["await page.pin(id: string, pinned?: boolean): Promise<{ id, ref, label, chars, preview, pinned, truncatedUpstream? }>", "Pin (default true) or unpin a session L2 page so it stays visible across branches."],

  "read.json": ["read.json(path: string)", "Read and parse JSON."],
  "read.lines": ["read.lines(path: string, startLine?: number, endLine?: number) | read.lines(path: string, opts?: { offset?: number; limit?: number; lineNumbers?: boolean })", "Read text and split it into lines (1-based inclusive range for startLine/endLine, or 1-based offset + count for { offset, limit }; lineNumbers: true formats \"N: …\" and strips leading UTF-8 BOM on line 1)."],

  "read.hex": ["read.hex(path: string, opts?: { offsetBytes?: number; maxBytes?: number })", "Read raw bytes as lowercase hex."],
  "find.paths": ["find.paths(pattern: string | { pattern?, path?, glob?, exclude?, limit? }, pathOrOpts?)", "Return a single-page path array; external FFF paths are absolute. No matches returns []. For cursor pagination, use find({ ..., structured: true })."],
  "forget.all": ["forget.all(opts?: { includeKept?: boolean }): string[]", "Clear all ephemeral VM bindings, `_`, and custom globalThis properties, and rebuild a clean VM after this cell without publishing new bindings (preserves keep() helpers & store() by default; pass { includeKept: true } to also remove branch-kept helpers)."],
  "store.delete": ["store.delete(key: string): Promise<boolean>", "Delete a key from session storage."],
  "store.keys": ["store.keys(): Promise<string[]>", "List all keys in session storage."],
  "store.clear": ["store.clear(): Promise<number>", "Clear all keys from session storage and return how many were removed."],
  "undo.list": ["undo.list(path?: string)", "List tracked edits ({ id, filePath, branchId, toolCallId, op, createdAt, preHash, postHash, byteLength } — byteLength is pre-image size, 0 for create)."],
  "write.json": ["write.json(path: string, val: unknown, opts?: { expectedHash?: string; indent?: number; diff?: boolean })", "Serialize and write JSON."],
  "write.bytes": ["write.bytes(path: string, data: ArrayBufferView | ArrayBuffer | number[], opts?: WriteOptions)", "Write raw binary bytes through conditional write queue and undo history."],
  "write.base64": ["write.base64(path: string, base64: string, opts?: WriteOptions)", "Decode and write base64 binary data through conditional write queue and undo history."],
} satisfies Record<string, GlobalDoc>;

const globalDocs: ReadonlyMap<string, GlobalDoc> = new Map(Object.entries({ ...GLOBALS, ...SUBHELPERS }));

function callable(snapshot: CatalogSnapshot): LoadoutToolInfo[] {
  return snapshot.callable.filter(({ name }) => name !== "codemode" && isDiscoverableExposure(snapshot.getExposure?.(name)));
}

function namespaceOf(name: string, snapshot: CatalogSnapshot): string | undefined {
  return namespaceName(inferMcpNamespace(name, snapshot.getNamespace?.(name)));
}

function resolveNamespace(name: string, snapshot: CatalogSnapshot, tools = callable(snapshot)) {
  return resolveMcpServerTools(name, tools, (tool) => snapshot.getNamespace?.(tool));
}

function adaptersOf(snapshot: CatalogSnapshot): readonly ToolAdapterSpec[] {
  return snapshot.toolAdapters ?? DEFAULT_TOOL_ADAPTERS;
}

function liveToolNameSet(snapshot: CatalogSnapshot): Set<string> {
  const names = new Set<string>();
  for (const t of callable(snapshot)) {
    names.add(t.name);
    names.add(scriptToolName(t.name));
  }
  return names;
}

function isAdapterPresent(adapter: ToolAdapterSpec, liveNames: ReadonlySet<string>): boolean {
  return liveNames.has(adapter.tool) || liveNames.has(scriptToolName(adapter.tool));
}

const FILES_GREP_LINE =
  "- grep(pattern, pathOrOpts?) | grep({ pattern, path?, glob?, exclude?, context?, limit?, cursor?, literal?, regex?, ignoreCase?, caseSensitive?, structured?, includeRaw? }): Promise<{ matches: Array<{ file, line, text }>, suggestions?: Array<{ file, line, text }>, cursor?, truncated, raw? } | string> (structured by default; pass structured: false for plain text; omitting both literal and regex uses backend auto-detect/smart-case — pass literal: true or regex: true explicitly when exact semantics matter; structured matches contain only matched lines with verbatim leading indentation while context lines appear in plain output or in raw (raw is auto-included when context >= 1 unless includeRaw: false, and otherwise omitted unless includeRaw: true); FFF exact-file searches use rg on PATH or in Pi's bin directory and require a complete read; repeat the same query with its cursor. For FFF directory searches, limit is a page target: the last file can add extra matches. Follow cursor until absent, not matches.length.)";
const FILES_FIND_PART =
  "find(pattern, pathOrOpts?) | find({ pattern?, path?, glob?, exclude?, limit?, cursor?, structured?, includeRaw? }): Promise<{ paths: string[], cursor?, truncated, raw? } | string> (structured by default; pass structured: false for plain text); find.paths(patternOrOpts, pathOrOpts?): Promise<string[]> (single-page path array; use find(...) when paginating with cursor; bare patterns fuzzy-match across the whole path; use path globs like 'dir/**/*.ts' for exact matching; paths inside cwd are relative, external FFF paths are absolute; repeat the original path with each cursor)";
const FILES_FFIND_PART =
  "ffind(pattern, pathOrOpts?) | ffind({ pattern?, path?, exclude?, limit?, cursor?, structured?, includeRaw? }): Promise<{ paths: string[], cursor?, truncated, raw? } | string> (structured by default; pass structured: false for plain text; fuzzy frecency search; aliases find when no separate ffind tool is registered); ffind.paths(patternOrOpts, pathOrOpts?): Promise<string[]> (single-page path array; use ffind(...) when paginating with cursor)";

function buildFilesTopic(snapshot: CatalogSnapshot): string {
  const liveNames = liveToolNameSet(snapshot);
  const hasGrep = liveNames.has("grep");
  const hasFind = liveNames.has("find");
  const hasFfind = liveNames.has("ffind") || hasFind;
  const findLead = hasFind ? "find or find.paths" : "ffind";
  const searchLead = hasGrep && (hasFind || hasFfind)
    ? `Use grep, ${hasFind ? "find, or find.paths" : "or ffind"} to locate content/files, and undo or undo.list for tracked edits.`
    : hasGrep
      ? "Use grep to locate content, and undo or undo.list for tracked edits (use $ for file listing)."
      : hasFind || hasFfind
        ? `Use ${findLead} to locate files, and undo or undo.list for tracked edits (use $ for content search).`
        : "Use undo or undo.list for tracked edits (use $ for shell content/file search).";
  const findParts = [
    ...(hasFind ? [FILES_FIND_PART] : []),
    ...(hasFfind ? [FILES_FFIND_PART] : []),
  ];
  return [
    `Read with read(path), read.json(path), read.lines(path), or read.hex(path). Use edit for exact replacements, modify for computed changes, and write for whole-file content (auto-creates parent dirs). Use a postlude raw block for literal text. ${searchLead}`,
    "Signatures:",
    "- read(path, opts?: { offset?: number; limit?: number; lineNumbers?: boolean; attach?: boolean; includeData?: boolean }): Promise<string | { text, attached, images }>",
    "  - Text: 1-based offset; whole-file reads preserve BOM & CRLF; offset/limit slices normalize CRLF to LF keeping BOM; lineNumbers: true normalizes CRLF to LF and strips leading UTF-8 BOM on line 1.",
    "  - Images (PNG, JPEG, GIF, WebP, BMP): attach natively by default (attach: true) and omit base64 unless includeData: true. BMP files auto-convert to PNG when decoded; images[0] carries { mimeType, bytes, originalBytes?, width?, height?, originalWidth?, originalHeight?, scale?, wasResized?, data? }.",
    "- read.json(path): Promise<any> (strips UTF-8 BOM); read.lines(path, startLine?, endLine?) | read.lines(path, { offset?, limit?, lineNumbers? }): Promise<string[]> (1-based inclusive range [reversed range returns []], or 1-based offset + count; splits LF/CRLF, strips trailing newline; lineNumbers: true formats \"N: …\" and strips leading BOM on line 1).",
    "- read.hex(path, opts?: { offsetBytes?: number; maxBytes?: number }): Promise<string> (lowercase hex bytes, integer opts, default max 65536).",
    "- write(path, content: string, opts?: { expectedHash?: string; diff?: boolean }): Promise<{ path, hash, preHash, bytes, hasBom, lineEndings, diff? }> (SHA-256 hex or 'absent'; lineEndings: 'lf' | 'crlf' | 'cr' | 'mixed' | 'none').",
    "  - write.json(path, val, opts?: { expectedHash?, indent?, diff? }) (indent integer 0..10, default 2, trailing \\n); write.bytes(path, ArrayBufferView | ArrayBuffer | number[], opts?) / write.base64(path, b64, opts?) (binary, tracked by undo).",
    "- edit(path, oldStr, newStr, opts?) | edit(path, [[oldStr, newStr], ...], opts?): Promise<{ path, hash, preHash, bytes, replacedCount, hasBom, lineEndings, diff? }> (no expectedHash; unique non-overlapping matches in original text; matches raw EOL literally).",
    "- modify(path, (lfText: string) => string | Promise<string>, opts?): Promise<{ path, hash, preHash, bytes, hasBom, lineEndings, diff? }> (preserves BOM, per-line EOL & trailing-newline style; rejects invalid UTF-8 with INVALID_ENCODING without writing).",
    "- Pass {diff:true} last to edit, modify, write or write.json. Inspect text(result.diff): per-call display only (2 context lines, 3000 chars, omissions marked). Existing files require a full authorized text read before writing. Omit for no preview.",
    ...(hasGrep ? [FILES_GREP_LINE] : []),
    ...(findParts.length > 0 ? [`- ${findParts.join("; ")}`] : []),
    "- undo(path, steps = 1): Promise<{ undone, path, hash, preHash, restoredHash, deleted, bytes, hasBom?, lineEndings?, detail }> (keyed by supplied path; undoing creation deletes file).",
    "  - undo.list(path?): Promise<Array<{ id, filePath, branchId, toolCallId, op: 'write' | 'edit' | 'modify' | 'write_bytes', createdAt, preHash, postHash, byteLength }>> (byteLength is pre-image size, 0 for create).",
    "- Formatting: table(rows: unknown[], opts?): Promise<string>; diff(oldText: string, newText: string, opts?): Promise<string>; preview(val, opts?): Promise<string>.",
    "- trash(path: string, opts?: { ignoreMissing?: boolean }): Promise<{ trashed: boolean, path, resolvedPath, existedBefore: boolean }> (moves a file or directory to Trash safely without shell quoting; throws ENOENT if missing unless { ignoreMissing: true })",
    "Postlude raw block example (verbatim text without escaping backticks, ${...}, or backslashes; trailing newline before end marker is not included unless blank line added):",
    '  await write("/tmp/demo.txt", raw("BODY"));',
    "  === raw:BODY ===",
    "  literal `code` ${TEMPLATE} C:\\Users\\demo",
    "  === end:BODY ===",
  ].join("\n");
}

function buildStateTopic(snapshot: CatalogSnapshot): string {
  const liveNames = liveToolNameSet(snapshot);
  const adapters = adaptersOf(snapshot);
  const activeTerminals = adapters.filter((a) => a.kind === "terminal" && isAdapterPresent(a, liveNames));
  const activeBarriers = adapters.filter((a) => a.kind === "barrier" && isAdapterPresent(a, liveNames));
  const terminalLines = [
    ...activeTerminals.map((a) => {
      if (a.stateDoc) return a.stateDoc;
      const paramHint = formatAdapterParamHint(a, toolByName(a.tool, snapshot));
      const callExpr = a.namespace && a.method ? `${a.namespace}.${a.method}(${paramHint})` : a.global ? `${a.global}(${paramHint})` : `tools.${scriptToolName(a.tool)}(${paramHint})`;
      return `- await ${callExpr}: terminal control for ${a.tool}`;
    }),
    "- await keep.save(name): prompts user approval to save a branch-kept helper to personal.<name>",
  ];
  const barrierLines = activeBarriers.map((a) => {
    if (a.stateDoc) return a.stateDoc;
    const paramHint = formatAdapterParamHint(a, toolByName(a.tool, snapshot));
    const callExpr = a.namespace && a.method ? `${a.namespace}.${a.method}(${paramHint})` : a.global ? `${a.global}(${paramHint})` : `tools.${scriptToolName(a.tool)}(${paramHint})`;
    return `- await ${callExpr}: barrier control for ${a.tool}`;
  });
  return [
    "Persistence TL;DR: top-level const/let, keep(name, fn), and store(k, v) persist across cells; { ... } block-scoped locals do NOT; forget(name) drops one binding/helper, forget.all({ includeKept? }) resets the VM cleanly (keeping keep() helpers by default), and store.delete()/store.clear() clears session store.",
    "Sync VM helpers:",
    "- vars(): VarSummary[] — prior cells' bindings + any keep() registered in this cell (kept helpers carry kept: true). Top-level const/let/var persist across cells (and globalThis properties persist until forget.all()); `{ ... }` block scope does not. Persisted top-level let/var are copied per cell so earlier closures keep their own copy — share mutable state via an object or store().",
    "- forget(name): boolean — removes a saved var or kept helper from vars(), future cells & cross-helper/self-recursive calls (prior-cell bindings stay lexically bound until next cell; same-cell keep() helpers unbind immediately).",
    "- forget.all(opts?: { includeKept?: boolean }): string[] — clears ephemeral vars(), `_`, and custom globalThis properties immediately, suppresses publishing this cell's declarations, and rebuilds a clean VM after this cell to reclaim linear memory (branch-kept helpers & store() survive by default; pass { includeKept: true } to also remove branch-kept helpers).",
    "- _ (previous cell's return value), exit(value?) (exits early, committing prior bindings — rethrow in catch, do not return in finally), personal.<name> (approved read-only personal helpers).",
    "Async helpers:",
    "- await keep(name, fn) -> { kept, revision, sha256 } — registers `name` directly (call `name(...)`, NOT the return metadata); pure/no local captures (params, host globals, _, itself & other kept helpers allowed); replacing a prior-cell helper updates cross-helper calls immediately while direct calls keep the cell-entry binding until next cell (same-cell keeps update immediately).",
    "- await store(key, val) / await load(key) / await store.delete(key) / await store.keys() / await store.clear() — session JSON storage (survives forget.all()).",
    "- await sleep(ms) (0..2147483647).",
    ...(barrierLines.length > 0
      ? [
          "Barrier controls (run mid-cell, clear or preserve prior VM bindings per adapter, and isolate post-barrier output/errors onto the new branch):",
          ...barrierLines,
        ]
      : []),
    "Terminal controls (immediately seal and end the current cell; code after `await` will not run, and the outcome is returned as the cell's final tool result):",
    ...terminalLines,
    "Sandbox runtime: standard ES plus URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, crypto, structuredClone, and performance; no setTimeout (use await sleep(ms)), Buffer (use Uint8Array/TextEncoder), fetch, process, or Intl.",
  ].join("\n");
}

const MCP_PROXY_RESERVED = new Set(["then", "toJSON", "constructor", "valueOf", "toString", "inspect", "$tools", "$help", "$schema", "$call"]);
const VALID_JS_PROP_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isReservedMcpMethod(method: string): boolean {
  return MCP_PROXY_RESERVED.has(method) || !VALID_JS_PROP_RE.test(method);
}

function formatMcpCallExpr(shortNs: string, method: string, withArgs = false, forceExact = false): string {
  if (forceExact || isReservedMcpMethod(method)) {
    return withArgs ? `mcp("${shortNs}").$call(${JSON.stringify(method)}, args)` : `mcp("${shortNs}").$call(${JSON.stringify(method)})`;
  }
  return withArgs ? `mcp("${shortNs}").${method}(args)` : `mcp("${shortNs}").${method}`;
}

function extractRawMcpMethod(toolName: string, ns: string): string {
  const prefix = `mcp__${ns.replace(/^mcp__/, "")}__`;
  const candidate = toolName.slice(0, prefix.length);
  if (scriptToolName(candidate).toLowerCase() === scriptToolName(prefix).toLowerCase()) {
    return toolName.slice(prefix.length);
  }
  const nsScript = scriptToolName(ns);
  const sName = scriptToolName(toolName);
  return sName.toLowerCase().startsWith(`${nsScript.toLowerCase()}__`)
    ? toolName.slice(nsScript.length + 2)
    : toolName;
}

function hasConflictingMcpAlias(ns: string, method: string, snapshot: CatalogSnapshot): boolean {
  const alias = scriptToolName(method);
  const seen = new Set<string>();
  for (const t of callable(snapshot)) {
    if (namespaceOf(t.name, snapshot) !== ns) continue;
    const m = extractRawMcpMethod(t.name, ns);
    if (scriptToolName(m) === alias) {
      seen.add(m);
      if (seen.size > 1) return true;
    }
  }
  return false;
}

function formatAdapterParamHint(adapter: ToolAdapterSpec, tool: LoadoutToolInfo | undefined): string {
  const schema = tool?.parameters as { properties?: Record<string, unknown>; required?: unknown } | undefined;
  const propKeys =
    schema?.properties && typeof schema.properties === "object" ? Object.keys(schema.properties) : null;
  const required = new Set(Array.isArray(schema?.required) ? schema.required.filter((x): x is string => typeof x === "string") : []);

  if (adapter.positionalArgs && adapter.positionalArgs.length > 0) {
    const pos = adapter.positionalArgs;
    const posSet = new Set(pos);
    const extraKeys = propKeys !== null ? propKeys.filter((k) => !posSet.has(k)) : [];
    if (extraKeys.length === 0) return pos.join(", ");
    const hasRequiredExtra = extraKeys.some((k) => required.has(k));
    return `${pos.join(", ")}, ${hasRequiredExtra ? "opts" : "opts?"}`;
  }
  if (adapter.positionalArgKey) {
    return adapter.positionalArgKey;
  }
  if (propKeys !== null) {
    if (propKeys.length === 0) return "";
    return required.size === 0 ? "opts?" : "args";
  }
  return adapter.inject === "cellEvidence" ? "" : "args";
}

function formatToolsAccessor(toolName: string, snapshot?: CatalogSnapshot): string {
  if (VALID_JS_PROP_RE.test(toolName)) return `tools.${toolName}`;
  const sName = scriptToolName(toolName);
  const hasCollision = Boolean(
    snapshot &&
      callable(snapshot).some((t) => t.name !== toolName && (t.name === sName || scriptToolName(t.name) === sName)),
  );
  if (!hasCollision && VALID_JS_PROP_RE.test(sName)) return `tools.${sName}`;
  return `tools[${JSON.stringify(toolName)}]`;
}

function preferredCallHint(tool: LoadoutToolInfo, snapshot: CatalogSnapshot): string | undefined {
  const toolsRef = formatToolsAccessor(tool.name, snapshot);
  const ns = namespaceOf(tool.name, snapshot);
  if (ns) {
    const shortNs = ns.replace(/^mcp__/, "").replace(/-/g, "_");
    const shortMethod = extractRawMcpMethod(tool.name, ns);
    const forceExact = hasConflictingMcpAlias(ns, shortMethod, snapshot);
    return `// Call via ${formatMcpCallExpr(shortNs, shortMethod, true, forceExact)} (or ${toolsRef}(args))`;
  }
  const adapter = findExactAdapterByTool(tool.name, adaptersOf(snapshot));
  const terminalNote = adapter?.kind === "terminal" ? " [terminal: seals cell]" : adapter?.kind === "barrier" ? " [barrier: mid-cell crossing]" : "";
  if (adapter?.namespace && adapter.method) {
    const paramHint = formatAdapterParamHint(adapter, tool);
    const toolsArg = paramHint === "" ? "" : paramHint === "opts?" ? "opts?" : "args";
    return `// Call directly as ${adapter.namespace}.${adapter.method}(${paramHint}) (or ${toolsRef}(${toolsArg}))${terminalNote}`;
  }
  if (adapter?.global) {
    const paramHint = formatAdapterParamHint(adapter, tool);
    const toolsArg = paramHint === "" ? "" : paramHint === "opts?" ? "opts?" : "args";
    return `// Call directly as ${adapter.global}(${paramHint}) (or ${toolsRef}(${toolsArg}))${terminalNote}`;
  }
  if (adapter?.kind === "terminal") {
    const paramHint = formatAdapterParamHint(adapter, tool);
    const toolsArg = paramHint === "" ? "" : paramHint === "opts?" ? "opts?" : "args";
    return `// Call via ${toolsRef}(${toolsArg})${terminalNote}`;
  }
  if (SHADOWED_BUILTIN_TOOLS.has(tool.name)) {
    const globalKey = tool.name === "bash" || tool.name === "powershell" ? "$" : tool.name;
    const g = GLOBALS[globalKey as keyof typeof GLOBALS];
    const topic = tool.name === "bash" || tool.name === "powershell" ? "jobs" : "files";
    return `// NOTE: In codemode, prefer global ${g ? g[0] : globalKey} (see help("${topic}")); below is the underlying wrapped Pi tool:`;
  }
  return undefined;
}

function sanitizePublicParameters(toolName: string, parameters: unknown): unknown {
  if (toolName !== "write" || !parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    return parameters;
  }
  const rec = parameters as Record<string, unknown>;
  if (!rec.properties || typeof rec.properties !== "object" || Array.isArray(rec.properties)) {
    return parameters;
  }
  const filteredProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec.properties as Record<string, unknown>)) {
    if (!INTERNAL_OVERRIDE_PARAMS.has(k)) filteredProps[k] = v;
  }
  const filteredRequired = Array.isArray(rec.required)
    ? rec.required.filter((r) => typeof r === "string" && !INTERNAL_OVERRIDE_PARAMS.has(r))
    : rec.required;
  return {
    ...rec,
    properties: filteredProps,
    ...(filteredRequired !== undefined ? { required: filteredRequired } : {}),
  };
}

function toolDoc(tool: LoadoutToolInfo, snapshot: CatalogSnapshot): string {
  const pubParams = sanitizePublicParameters(tool.name, tool.parameters);
  const body = formatJsonSchemaAsTs(scriptToolName(tool.name), tool.description ?? "", pubParams, tool.outputSchema);
  const hint = preferredCallHint(tool, snapshot);
  return withGuidelines(hint ? `${hint}\n${body}` : body, snapshot.getPromptGuidelines?.(tool.name));
}

function withGuidelines(doc: string, guidelines?: readonly string[]): string {
  return guidelines?.length ? [doc, "", "Guidelines:", ...new Set(guidelines)].join("\n") : doc;
}

function unquoteJsStringLiteral(lit: string): string | undefined {
  if (lit.startsWith('"') && lit.endsWith('"')) {
    try {
      const parsed = JSON.parse(lit);
      return typeof parsed === "string" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return lit.length >= 2 ? lit.slice(1, -1) : undefined;
}

function parseExactMcpLookup(raw: string): { ns: string; method: string } | undefined {
  const trimmed = raw.trim();
  const m = /^mcp\(\s*(['"`])([^'"`]+)\1\s*\)\.\$call\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`)\s*\)$/.exec(trimmed);
  if (!m) return undefined;
  const method = unquoteJsStringLiteral(m[3]!);
  return method !== undefined ? { ns: m[2]!, method } : undefined;
}

function normalizeToolLookupName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "$") return "bash";
  const mcpCall = /^mcp\(\s*(['"`])([^'"`]+)\1\s*\)\.([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
  if (mcpCall) {
    return `${mcpCall[2]}.${mcpCall[3]}`;
  }
  const toolsCall = /^tools\.([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
  if (toolsCall) {
    return toolsCall[1]!;
  }
  return trimmed;
}

function toolByName(rawName: string, snapshot: CatalogSnapshot): LoadoutToolInfo | undefined {
  const tools = callable(snapshot);
  const exactMcp = parseExactMcpLookup(rawName);
  if (exactMcp) {
    return resolveNamespace(exactMcp.ns, snapshot, tools)?.$call(exactMcp.method);
  }
  const name = normalizeToolLookupName(rawName);
  const exact = tools.find((tool) => tool.name === name);
  if (exact) return exact;

  const aliased = tools.filter((tool) => scriptToolName(tool.name) === scriptToolName(name));
  if (aliased.length > 1) {
    throw new Error(`Ambiguous tool ${JSON.stringify(name)}: ${aliased.map((tool) => tool.name).sort().join(", ")}`);
  }
  if (aliased.length) return aliased[0];

  const bound = findAdapterByCallKey(name, adaptersOf(snapshot));
  if (bound) {
    const hit = tools.find((t) => t.name === bound.tool || scriptToolName(t.name) === scriptToolName(bound.tool));
    if (hit) return hit;
  }

  const dot = name.indexOf(".");
  if (dot > 0) {
    const res = resolveNamespace(name.slice(0, dot), snapshot, tools);
    const method = name.slice(dot + 1);
    return res?.$call(method) ?? res?.resolveMethod(method);
  }

  // Unique bare MCP method lookup (e.g. describeTool("t3_thread_list") -> mcp__t3_code__t3_thread_list).
  const target = scriptToolName(name).toLowerCase();
  const suffixMatches = tools.filter((tool) => {
    const ns = namespaceOf(tool.name, snapshot);
    if (!ns) return false;
    const nsScript = scriptToolName(ns).toLowerCase();
    const sName = scriptToolName(tool.name).toLowerCase();
    return sName.startsWith(`${nsScript}__`) && sName.slice(nsScript.length + 2) === target;
  });
  if (suffixMatches.length === 1) return suffixMatches[0];
  return undefined;
}
const DEFAULT_SEARCH_LIMIT = 15;
const COMPACT_HELP_MCP_THRESHOLD = 12;
const SHADOWED_BUILTIN_TOOLS = new Set([
  "read", "write", "edit", "bash", "powershell", "grep", "find", "ls", "codemode", "tool_search",
]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const WRAPPED_GLOBAL_CALLS: Readonly<Record<string, string>> = {
  read: "read",
  write: "write",
  edit: "edit",
  grep: "grep",
  find: "find",
  bash: "$",
  powershell: "$",
};

const READ_INTENT_RE = /(?:^|_)(?:read|list|search|get|query|find|status|help|inspect|preview|snapshot|check|describe)(?:$|_)/;
const MUTATION_INTENT_RE = /(?:^|_)(?:create|clone|delete|remove|update|write|kill|interrupt|cancel|discard|unlink|transfer|stop|set|send|run|launch)(?:$|_)/;

function toolIntentBias(shortMethodLower: string): number {
  if (READ_INTENT_RE.test(shortMethodLower)) return 0;
  if (MUTATION_INTENT_RE.test(shortMethodLower)) return 2;
  return 1;
}

function resolveToolCallExpr(
  toolName: string,
  ns: string | undefined,
  adapters: readonly ToolAdapterSpec[] = DEFAULT_TOOL_ADAPTERS,
  snapshot?: CatalogSnapshot,
  conflicts?: ReadonlySet<string>,
): { call: string; backendCall?: string } {
  const sName = scriptToolName(toolName);
  if (ns) {
    const shortNs = ns.replace(/^mcp__/, "").replace(/-/g, "_");
    const shortMethod = extractRawMcpMethod(toolName, ns);
    const forceExact = conflicts ? conflicts.has(scriptToolName(shortMethod)) : Boolean(snapshot && hasConflictingMcpAlias(ns, shortMethod, snapshot));
    return { call: formatMcpCallExpr(shortNs, shortMethod, false, forceExact) };
  }
  const toolsRef = formatToolsAccessor(toolName, snapshot);
  if (Object.hasOwn(WRAPPED_GLOBAL_CALLS, toolName)) {
    return { call: WRAPPED_GLOBAL_CALLS[toolName]!, backendCall: toolsRef };
  }
  const adapter = findExactAdapterByTool(toolName, adapters);
  if (adapter?.namespace && adapter.method) {
    return { call: adapterCallKey(adapter), backendCall: toolsRef };
  }
  if (adapter?.global) {
    if (adapter.kind === "terminal" && adapter.global === sName) {
      return { call: adapter.global };
    }
    return { call: adapter.global, backendCall: toolsRef };
  }
  return { call: toolsRef };
}

export function searchTools(query: string, snapshot: CatalogSnapshot, opts: SearchToolsOptions = {}): ToolSearchResult[] {
  const rawTrimmed = query.trim();
  const mcpPartialMatch = /^mcp\(\s*(['"])([^'"]+)\1\s*\)(?:\.([A-Za-z0-9_$-]*))?$/.exec(rawTrimmed);
  const inferredNs = mcpPartialMatch ? mcpPartialMatch[2] : undefined;
  const trimmed = mcpPartialMatch ? (mcpPartialMatch[3] ?? "") : rawTrimmed;
  const tokens = scriptToolName(trimmed.toLowerCase()).split(/\s+/).filter(Boolean);
  const tools = callable(snapshot);
  const requestedNs = opts.namespace ?? inferredNs;
  const adapters = adaptersOf(snapshot);
  const namespace = requestedNs === undefined ? undefined : resolveNamespace(requestedNs, snapshot, tools)?.namespace;
  const adapterNamespace =
    requestedNs !== undefined && namespace === undefined && !inferredNs
      ? adapters.some((a) => a.namespace === requestedNs && a.method)
        ? requestedNs
        : undefined
      : undefined;
  if (requestedNs !== undefined && namespace === undefined && adapterNamespace === undefined) return [];

  const compact = !opts.full;
  const ranked: Array<{ rank: number; intentBias: number; descWordHit: boolean; result: ToolSearchResult }> = [];
  const seen = new Set<string>();
  const qNorm = scriptToolName(trimmed.toLowerCase());
  const wordBoundaryRe = qNorm ? new RegExp(`(?:^|_)${escapeRegExp(qNorm)}(?:$|_)`) : null;
  const wordPrefixRes = tokens.map((tok) => new RegExp(`(?:^|[\\s_.])${escapeRegExp(tok)}`));
  const descWordRes = tokens.map((tok) => new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(tok)}(?:$|[^a-z0-9_])`));

  // Alias ambiguity is determined by all discoverable methods, not just hits.
  // The next query may have different exposure or namespace bindings.
  const namespaces = new Map<string, string>();
  const aliases = new Map<string, { methods: Map<string, string>; conflicts: Set<string> }>();
  for (const { name } of tools) {
    const ns = namespaceOf(name, snapshot);
    if (!ns) continue;
    namespaces.set(name, ns);
    let group = aliases.get(ns);
    if (!group) {
      group = { methods: new Map(), conflicts: new Set() };
      aliases.set(ns, group);
    }
    const method = extractRawMcpMethod(name, ns);
    const alias = scriptToolName(method);
    const previous = group.methods.get(alias);
    if (previous !== undefined && previous !== method) group.conflicts.add(alias);
    group.methods.set(alias, method);
  }
  for (const tool of [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    // Exclude self-reference `codemode` unless explicitly queried.
    if (tool.name === "codemode" && qNorm !== "codemode" && !opts.full) continue;
    const ns = namespaces.get(tool.name);
    if (namespace !== undefined && namespace !== ns) continue;
    const boundAdapter = findExactAdapterByTool(tool.name, adapters);
    if (adapterNamespace !== undefined && boundAdapter?.namespace !== adapterNamespace) continue;
    const rawDesc = tool.description ?? "";
    const sName = scriptToolName(tool.name);
    const { call: callExpr, backendCall } = resolveToolCallExpr(tool.name, ns, adapters, snapshot, ns ? aliases.get(ns)!.conflicts : undefined);
    let rank = 5;
    let intentBias = 1;
    let descWordHit = false;
    if (trimmed) {
      const lowerName = sName.toLowerCase();
      const nsScript = ns ? scriptToolName(ns.toLowerCase()) : undefined;
      const shortNsLower = nsScript ? nsScript.replace(/^mcp__/, "") : "";
      const shortMethod = nsScript && lowerName.startsWith(`${nsScript}__`)
        ? sName.slice(nsScript.length + 2)
        : sName;
      const shortMethodLower = shortMethod.toLowerCase();
      const trimmedLower = trimmed.toLowerCase();
      const normalizedLookup = trimmed ? normalizeToolLookupName(trimmed).toLowerCase() : "";
      const exactCallMatch = Boolean(
        trimmed &&
        (callExpr.toLowerCase() === trimmedLower ||
          backendCall?.toLowerCase() === trimmedLower ||
          tool.name.toLowerCase() === trimmedLower ||
          lowerName === trimmedLower ||
          tool.name.toLowerCase() === normalizedLookup ||
          lowerName === normalizedLookup ||
          (shortNsLower && `${shortNsLower}.${shortMethodLower}` === normalizedLookup)),
      );
      const adapterHay = boundAdapter?.namespace && boundAdapter.method
        ? `${boundAdapter.namespace}.${boundAdapter.method} ${boundAdapter.namespace}_${boundAdapter.method}`
        : (boundAdapter?.global ?? "");
      const nameHay = scriptToolName(`${tool.name} ${ns ?? ""} ${adapterHay}`.toLowerCase());
      const fullHay = scriptToolName(`${tool.name} ${ns ?? ""} ${adapterHay} ${rawDesc}`.toLowerCase());
      if (!exactCallMatch) {
        if (opts.nameOnly || opts.matchNameOnly) {
          if (!wordPrefixRes.every((re) => re.test(nameHay))) continue;
        } else if (!tokens.every((token) => fullHay.includes(token))) {
          continue;
        }
      }

      // Prioritize exact canonical call / method name (exactCall > exact > word-boundary > word-prefix > substring)
      // over pure namespace-name or description-only hits so queries like "code" do not
      // flood rank 1 with unrelated tools from `mcp__t3_code`.
      const adapterHayLower = scriptToolName(adapterHay.toLowerCase());
      const adapterNsLower = boundAdapter?.namespace ? scriptToolName(boundAdapter.namespace.toLowerCase()) : "";
      const exposedMethodLower = boundAdapter?.method
        ? scriptToolName(boundAdapter.method.toLowerCase())
        : boundAdapter?.global
          ? scriptToolName(boundAdapter.global.toLowerCase())
          : "";
      const methodMatchesPrefix =
        wordPrefixRes.every((re) => re.test(shortMethodLower)) ||
        Boolean(adapterHayLower && wordPrefixRes.every((re) => re.test(adapterHayLower)));
      const methodMatchesSub =
        tokens.every((token) => shortMethodLower.includes(token)) ||
        Boolean(adapterHayLower && tokens.every((token) => adapterHayLower.includes(token)));
      const nsMatchesExact = Boolean(
        (nsScript && (qNorm === nsScript || qNorm === shortNsLower)) ||
          (adapterNsLower && qNorm === adapterNsLower),
      );
      const nsMatchesSub = Boolean(
        (nsScript && tokens.every((token) => nsScript.includes(token))) ||
          (adapterNsLower && tokens.every((token) => adapterNsLower.includes(token))),
      );
      let firstSentLower = compactFirstSentence(rawDesc, 160).toLowerCase();
      if (shortNsLower) {
        const nsPhraseRe = new RegExp(`\\b${shortNsLower.split("_").map(escapeRegExp).join("[\\s_-]+")}\\b`, "g");
        firstSentLower = firstSentLower.replace(nsPhraseRe, " ");
      }
      descWordHit = descWordRes.every((re) => re.test(firstSentLower));
      if (exactCallMatch) {
        rank = -1;
      } else {
        const subjectPrefixRe = tokens.length === 1 ? new RegExp(`(?:^|_)${escapeRegExp(qNorm)}_`) : null;
        const verbBeforeSubjectRe = tokens.length === 1
          ? new RegExp(`^(?:list|get|read|find|search|create|update|delete|set|watch|unwatch|link|unlink|comment|run)_${escapeRegExp(qNorm)}_`)
          : null;
        const isSubjectPrefix = Boolean(
          subjectPrefixRe &&
            ((subjectPrefixRe.test(shortMethodLower) && !(verbBeforeSubjectRe && verbBeforeSubjectRe.test(shortMethodLower))) ||
              (exposedMethodLower &&
                subjectPrefixRe.test(exposedMethodLower) &&
                !(verbBeforeSubjectRe && verbBeforeSubjectRe.test(exposedMethodLower)))),
        );
        if (lowerName === qNorm || shortMethodLower === qNorm || (exposedMethodLower && exposedMethodLower === qNorm)) {
          rank = 0;
        } else if (isSubjectPrefix) {
          rank = 0.5;
        } else if (
          wordBoundaryRe &&
          (wordBoundaryRe.test(shortMethodLower) || (exposedMethodLower && wordBoundaryRe.test(exposedMethodLower)))
        ) {
          rank = 1;
        } else if (methodMatchesPrefix) {
          rank = 2;
        } else if (methodMatchesSub || nsMatchesExact) {
          rank = 3;
        } else if (descWordHit) {
          rank = 4;
        } else if (nsMatchesSub) {
          rank = 5;
        } else {
          rank = 6;
        }
      }
      intentBias = Math.min(toolIntentBias(shortMethodLower), exposedMethodLower ? toolIntentBias(exposedMethodLower) : 2);
    }
    const wantCompact = Boolean(opts.compact);
    const wantNamesOnly = Boolean(opts.namesOnly) && !wantCompact;
    const params = summarizeParamsInline(tool.parameters) || undefined;
    ranked.push({
      rank,
      intentBias,
      descWordHit,
      result: wantNamesOnly
        ? { call: callExpr }
        : wantCompact
          ? {
              call: callExpr,
              ...(params ? { params } : {}),
            }
          : {
              call: callExpr,
              ...(backendCall ? { backendCall } : {}),
              name: tool.name,
              scriptName: sName,
              description: compact ? compactFirstSentence(rawDesc, 120) : rawDesc,
              ...(params ? { params } : {}),
              ...(ns ? { namespace: scriptToolName(ns) } : {}),
            },
    });
  }

  // Expose global `ffind` alias in explicit searches even when only `find` is registered.
  if (tokens.length > 0 && opts.namespace === undefined && !seen.has("ffind")) {
    const findTool = tools.find((t) => t.name === "find");
    if (findTool) {
      const ffindDesc = "Fuzzy frecency path search (global alias for find when no separate ffind tool is registered).";
      const nameHay = "ffind";
      const fullHay = `ffind ${ffindDesc.toLowerCase()}`;
      const matched =
        opts.nameOnly || opts.matchNameOnly
          ? wordPrefixRes.every((re) => re.test(nameHay))
          : tokens.every((token) => fullHay.includes(token));
      if (matched) {
        let rank = 4;
        if (qNorm === "ffind") rank = 0;
        else if (wordBoundaryRe?.test(nameHay)) rank = 1;
        else if (wordPrefixRes.every((re) => re.test(nameHay))) rank = 2;
        else if (tokens.every((token) => nameHay.includes(token))) rank = 3;
        const wantCompact = Boolean(opts.compact);
        const wantNamesOnly = Boolean(opts.namesOnly) && !wantCompact;
        const params = compact || wantCompact ? summarizeParamsInline(findTool.parameters) : undefined;
        ranked.push({
          rank,
          intentBias: 0,
          descWordHit: true,
          result: wantNamesOnly
            ? { call: "ffind" }
            : wantCompact
              ? {
                  call: "ffind",
                  ...(params ? { params } : {}),
                }
              : {
                  call: "ffind",
                  aliasOf: "find",
                  name: "ffind",
                  scriptName: "ffind",
                  description: compact ? compactFirstSentence(ffindDesc, 120) : ffindDesc,
                  ...(params ? { params } : {}),
                },
        });
      }
    }
  }

  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.rank === 4 && a.descWordHit !== b.descWordHit) return a.descWordHit ? -1 : 1;
    if (a.intentBias !== b.intentBias) return a.intentBias - b.intentBias;
    const ak = a.result.name ?? a.result.call;
    const bk = b.result.name ?? b.result.call;
    return ak < bk ? -1 : ak > bk ? 1 : 0;
  });
  const strongWordHits = ranked.filter((r) => r.rank <= 2);
  const nameMatches = ranked.filter((r) => r.rank <= 3);
  const relevantHits = ranked.filter((r) => r.rank <= 4);
  const filtered =
    trimmed.length > 0 && !opts.full && strongWordHits.length >= 4
      ? strongWordHits
      : trimmed.length > 0 && !opts.full && nameMatches.length >= 3
        ? nameMatches
        : trimmed.length > 0 && !opts.full && relevantHits.length > 0 && relevantHits.length < ranked.length
          ? relevantHits
          : ranked;
  const results = filtered.map((r) => r.result);
  const effectiveLimit = opts.limit !== undefined ? opts.limit : opts.full ? undefined : DEFAULT_SEARCH_LIMIT;
  return effectiveLimit === undefined ? results : results.slice(0, Math.max(0, effectiveLimit));
}

export interface ToolSchemaInfo {
  call: string;
  aliasOf?: string;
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
  filter?: string;
  prefix?: string;
  namesOnly?: boolean;
  limit?: number;
  structured?: boolean;
}

export interface StructuredNamespaceTool {
  name: string;
  call: string;
  params?: string;
  description?: string;
}

export interface StructuredNamespaceInfo {
  namespace: string;
  shortName?: string;
  found: boolean;
  total?: number;
  matched?: number;
  shown?: number;
  omitted?: number;
  tools?: StructuredNamespaceTool[];
  availableNamespaces?: Array<{ namespace: string; shortName: string; count: number }>;
}

export interface StructuredNamespaceList {
  namespaces: Array<{ namespace: string; shortName: string; count: number }>;
}

export interface DescribeToolOptions {
  signatureOnly?: boolean;
  argsOnly?: boolean;
}

export function describeTool(name: string, snapshot: CatalogSnapshot, opts?: DescribeToolOptions): string {
  const directTool = toolByName(name, snapshot);
  const ffindFallback = !directTool && name === "ffind" ? toolByName("find", snapshot) : undefined;
  const tool = directTool ?? ffindFallback;
  if (!tool) {
    const trimmedName = name.trim();
    const defaultAdapterGlobalNames = new Set(DEFAULT_TOOL_ADAPTERS.flatMap((a) => (a.global ? [a.global] : [])));
    if (trimmedName && globalDocs.has(trimmedName) && !defaultAdapterGlobalNames.has(trimmedName)) {
      return `${JSON.stringify(trimmedName)} is a built-in codemode global (not an MCP/external tool). Call help(${JSON.stringify(trimmedName)}) for its signature and usage.`;
    }
    const suggestions = searchTools(name, snapshot, { namesOnly: true, limit: 5 });
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.map((s) => s.call).join(", ")}?` : "";
    return `No callable tool named ${JSON.stringify(name)}.${hint}`;
  }
  const aliasNote = ffindFallback
    ? `// NOTE: Global ffind(args) aliases find(args) when no separate ffind tool is registered (see help("files")).`
    : "";
  const renderedName = ffindFallback ? "ffind" : scriptToolName(tool.name);
  const pubParams = sanitizePublicParameters(tool.name, tool.parameters);
  if (opts?.signatureOnly || opts?.argsOnly) {
    const body = formatJsonSchemaAsTs(renderedName, tool.description ?? "", pubParams, tool.outputSchema, {
      signatureOnly: opts.signatureOnly,
      argsOnly: opts.argsOnly,
    });
    if (ffindFallback) {
      return `${body}\n${aliasNote}`;
    }
    const hint = preferredCallHint(tool, snapshot);
    return hint ? `${hint}\n${body}` : body;
  }
  if (ffindFallback) {
    const body = formatJsonSchemaAsTs(renderedName, tool.description ?? "", tool.parameters, tool.outputSchema);
    return `${aliasNote}\n${withGuidelines(body, snapshot.getPromptGuidelines?.(tool.name))}`;
  }
  return toolDoc(tool, snapshot);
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
  const directTool = toolByName(name, snapshot);
  const ffindFallback = !directTool && name === "ffind" ? toolByName("find", snapshot) : undefined;
  const tool = directTool ?? ffindFallback;
  if (!tool) return null;
  const ns = namespaceOf(tool.name, snapshot);
  const sName = scriptToolName(tool.name);
  const nsScript = ns ? scriptToolName(ns) : undefined;
  const resolvedCall = ffindFallback ? { call: "ffind" } : resolveToolCallExpr(tool.name, ns, adaptersOf(snapshot), snapshot);
  const guidelines = snapshot.getPromptGuidelines?.(tool.name);
  return {
    call: resolvedCall.call,
    ...(ffindFallback ? { aliasOf: "find" } : {}),
    name: ffindFallback ? "ffind" : tool.name,
    scriptName: ffindFallback ? "ffind" : sName,
    description: tool.description ?? "",
    ...(nsScript ? { namespace: nsScript } : {}),
    ...(tool.parameters !== undefined ? { parameters: sanitizePublicParameters(tool.name, tool.parameters) } : {}),
    ...(tool.outputSchema !== undefined ? { outputSchema: unwrapMcpOutputSchemaForInfo(tool.outputSchema) } : {}),
    ...(guidelines?.length ? { promptGuidelines: [...new Set(guidelines)] } : {}),
  };
}

const INTERNAL_OVERRIDE_PARAMS = new Set(["undoToken", "mutationOp", "contentBase64"]);

function summarizeParamsInline(parameters: unknown): string {
  if (!parameters || typeof parameters !== "object") return "";
  const schema = parameters as { properties?: Record<string, unknown>; required?: unknown };
  if (!schema.properties || typeof schema.properties !== "object") return "";
  const req = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []);
  const keys = Object.keys(schema.properties).filter((k) => !INTERNAL_OVERRIDE_PARAMS.has(k)).sort((a, b) => {
    const ar = req.has(a) ? 0 : 1;
    const br = req.has(b) ? 0 : 1;
    return ar !== br ? ar - br : a < b ? -1 : a > b ? 1 : 0;
  });
  const preview = keys.slice(0, 6).map((k) => (req.has(k) ? k : `${k}?`));
  if (keys.length > 6) preview.push(`+${keys.length - 6}`);
  return preview.join(", ");
}

// compactFirstSentence is imported from ./loadout.ts so loadout & help stay in lockstep.

function listLiveNamespacesData(snapshot: CatalogSnapshot): Array<{ namespace: string; shortName: string; count: number }> {
  const tools = searchTools("", snapshot, { limit: Number.MAX_SAFE_INTEGER });
  const counts = new Map<string, number>();
  for (const t of tools) {
    if (!t.namespace) continue;
    counts.set(t.namespace, (counts.get(t.namespace) ?? 0) + 1);
  }
  return [...counts.keys()].sort().map((ns) => ({
    namespace: ns,
    shortName: ns.replace(/^mcp__/, "").replace(/-/g, "_"),
    count: counts.get(ns) ?? 0,
  }));
}

function listLiveNamespacesText(snapshot: CatalogSnapshot): string {
  const tools = searchTools("", snapshot, { limit: Number.MAX_SAFE_INTEGER });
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
): string | StructuredNamespaceInfo {
  const allMethodNames = resolution.$tools();
  const prefixNorm = opts?.prefix?.trim().toLowerCase();
  const filterNorm = opts?.filter?.trim().toLowerCase();
  let filteredMethods = allMethodNames;
  if (prefixNorm) {
    filteredMethods = filteredMethods.filter((m) => m.toLowerCase().startsWith(prefixNorm));
  }
  if (filterNorm) {
    const fNorm = scriptToolName(filterNorm);
    const nsHead = resolution.namespace.replace(/^mcp__/, "").replace(/-/g, "_").split("_")[0]?.toLowerCase() ?? "";
    const fBoundary = new RegExp(`(?:^|_)${escapeRegExp(fNorm)}(?:$|_)`);
    const scored = filteredMethods
      .map((m) => {
        const ml = scriptToolName(m.toLowerCase());
        const subject = nsHead && ml.startsWith(`${nsHead}_`) ? ml.slice(nsHead.length + 1) : ml;
        if (subject === fNorm || subject.startsWith(`${fNorm}_`) || ml.startsWith(`${fNorm}_`)) {
          return { m, rank: 0, bias: toolIntentBias(ml) };
        }
        if (fBoundary.test(ml)) return { m, rank: 1, bias: toolIntentBias(ml) };
        if (ml.includes(fNorm)) return { m, rank: 2, bias: toolIntentBias(ml) };
        const desc = (resolution.$call(m)?.description ?? "").toLowerCase();
        if (desc.includes(filterNorm)) return { m, rank: 3, bias: toolIntentBias(ml) };
        return null;
      })
      .filter((x): x is { m: string; rank: number; bias: number } => x !== null);
    scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.bias !== b.bias ? a.bias - b.bias : a.m < b.m ? -1 : a.m > b.m ? 1 : 0));
    filteredMethods = scored.map((x) => x.m);
  }
  const totalMatched = filteredMethods.length;
  const limitVal = typeof opts?.limit === "number" && Number.isFinite(opts.limit) ? Math.max(0, Math.trunc(opts.limit)) : undefined;
  const shownMethods = limitVal !== undefined ? filteredMethods.slice(0, limitVal) : filteredMethods;
  const omittedCount = Math.max(0, totalMatched - shownMethods.length);
  const short = resolution.namespace.replace(/^mcp__/, "").replace(/-/g, "_");
  const matchCriteria =
    opts?.prefix && opts?.filter ? "prefix/filter" : opts?.prefix ? "prefix" : "filter";
  const countLabel =
    omittedCount > 0
      ? totalMatched === allMethodNames.length
        ? `showing ${shownMethods.length} of ${allMethodNames.length} tools`
        : `showing ${shownMethods.length} of ${totalMatched} matching (${allMethodNames.length} total)`
      : totalMatched === allMethodNames.length
        ? `${allMethodNames.length} tools`
        : `${totalMatched} of ${allMethodNames.length} tools matching ${matchCriteria}`;

  if (opts?.structured) {
    return {
      namespace: scriptToolName(resolution.namespace),
      shortName: short,
      found: true,
      total: allMethodNames.length,
      matched: totalMatched,
      shown: shownMethods.length,
      omitted: omittedCount,
      tools: shownMethods.map((method) => {
        const tool = resolution.$call(method)!;
        const forceExact = allMethodNames.some((m) => m !== method && scriptToolName(m) === scriptToolName(method));
        if (opts?.namesOnly) {
          return {
            name: method,
            call: formatMcpCallExpr(short, method, false, forceExact),
          };
        }
        const params = summarizeParamsInline(tool.parameters) || undefined;
        return {
          name: method,
          call: formatMcpCallExpr(short, method, false, forceExact),
          ...(params ? { params } : {}),
          description: opts?.full ? (tool.description ?? "") : compactFirstSentence(tool.description, 120),
        };
      }),
    };
  }
  if (opts?.namesOnly) {
    const header = `MCP namespace: ${scriptToolName(resolution.namespace)} — ${countLabel} (namesOnly; call via mcp("${short}").<method>(args))`;
    const body =
      shownMethods.length > 0
        ? shownMethods.join(", ")
        : totalMatched > 0
          ? `(limit=0; ${totalMatched} matching tools omitted)`
          : "(no matching tools)";
    const more = shownMethods.length > 0 && omittedCount > 0 ? `\n… (+${omittedCount} more; raise limit or narrow prefix/filter)` : "";
    return `${header}\n${body}${more}`;
  }
  if (!opts?.full) {
    let hasExactCall = false;
    const lines = shownMethods.map((method) => {
      const tool = resolution.$call(method)!;
      const params = summarizeParamsInline(tool.parameters);
      const summary = compactFirstSentence(tool.description, 120);
      const argObj = params ? `{ ${params} }` : "{}";
      const forceExact = hasConflictingMcpAlias(resolution.namespace, method, snapshot) || isReservedMcpMethod(method);
      if (forceExact) {
        hasExactCall = true;
        return `- $call(${JSON.stringify(method)}, ${argObj})${summary ? `: ${summary}` : ""}`;
      }
      return `- ${method}(${argObj})${summary ? `: ${summary}` : ""}`;
    });
    if (omittedCount > 0) {
      lines.push(`… (+${omittedCount} more; pass { limit } or { prefix, filter } to narrow)`);
    }
    let notesTruncated = false;
    const noteParts = [resolution.description, resolution.instructions]
      .filter((s): s is string => Boolean(s && s.trim()))
      .map((s) => {
        const cleaned = s.trim().replace(/\s+/g, " ");
        if (cleaned.length > 240) {
          notesTruncated = true;
          return `${cleaned.slice(0, 239).trimEnd()}…`;
        }
        return cleaned;
      });
    const notesSuffix = notesTruncated ? " (truncated — pass { full: true } for complete server notes)" : "";
    return [
      `MCP namespace: ${scriptToolName(resolution.namespace)} — ${countLabel} (compact summary; call via mcp("${short}").<method>(args)${hasExactCall ? `, or mcp("${short}").$call("name", args) for $call entries` : ""}; required params have no ?)`,
      lines.length > 0 ? lines.join("\n") : totalMatched > 0 ? `(limit=0; ${totalMatched} matching tools omitted)` : "(no matching tools)",
      ...(noteParts.length ? [`Notes: ${noteParts.join(" | ")}${notesSuffix}`] : []),
      `Use describeNamespace("${short}", { prefix?, filter?, namesOnly?, limit?, full?, structured? }) or describeTool("${short}.<method>", { signatureOnly?, argsOnly? }).`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const methods = shownMethods.map((method) => {
    // $call intentionally uses exact lookup, so all colliding alias spellings can be documented.
    const tool = resolution.$call(method)!;
    return `${method}:\n${toolDoc(tool, snapshot)}`;
  });
  if (omittedCount > 0) {
    methods.push(`… (+${omittedCount} more; raise limit or narrow prefix/filter)`);
  }
  return [`MCP namespace: ${scriptToolName(resolution.namespace)}`, resolution.description, resolution.instructions, ...methods]
    .filter(Boolean)
    .join("\n\n");
}

export function describeNamespace(
  name: string | undefined,
  snapshot: CatalogSnapshot,
  opts: DescribeNamespaceOptions & { structured: true },
): StructuredNamespaceInfo | StructuredNamespaceList;
export function describeNamespace(
  name: string | undefined,
  snapshot: CatalogSnapshot,
  opts?: DescribeNamespaceOptions & { structured?: false },
): string;
export function describeNamespace(
  name: string | undefined,
  snapshot: CatalogSnapshot,
  opts?: DescribeNamespaceOptions,
): string | StructuredNamespaceInfo | StructuredNamespaceList;
export function describeNamespace(
  name: string | undefined,
  snapshot: CatalogSnapshot,
  opts?: DescribeNamespaceOptions,
): string | StructuredNamespaceInfo | StructuredNamespaceList {
  if (!name || !name.trim()) {
    return opts?.structured ? { namespaces: listLiveNamespacesData(snapshot) } : listLiveNamespacesText(snapshot);
  }
  const resolution = resolveNamespace(name, snapshot);
  if (!resolution) {
    const trimmed = name.trim();
    const liveNames = liveToolNameSet(snapshot);
    const extAdapters = adaptersOf(snapshot).filter(
      (a) => a.namespace === trimmed && a.method && isAdapterPresent(a, liveNames),
    );
    if (extAdapters.length > 0) {
      if (opts?.structured) {
        return {
          namespace: trimmed,
          shortName: trimmed,
          found: true,
          total: extAdapters.length,
          matched: extAdapters.length,
          shown: extAdapters.length,
          omitted: 0,
          tools: extAdapters.map((a) => {
            const t = toolByName(a.tool, snapshot);
            const params = t ? summarizeParamsInline(t.parameters) : "";
            return {
              name: a.method!,
              call: adapterCallKey(a),
              ...(params ? { params } : {}),
              description: t?.description?.trim().replace(/\s+/g, " ") ?? "",
            };
          }),
        };
      }
      return help(trimmed, snapshot);
    }
    return opts?.structured
      ? { namespace: name, found: false, availableNamespaces: listLiveNamespacesData(snapshot) }
      : `No callable MCP namespace named ${JSON.stringify(name)}.\n${listLiveNamespacesText(snapshot)}`;
  }
  return namespaceDoc(resolution, snapshot, opts);
}

export function help(topic: string | undefined, snapshot: CatalogSnapshot, opts?: { preferKept?: boolean }): string {
  const adapters = adaptersOf(snapshot);
  const liveNames = liveToolNameSet(snapshot);
  if (topic === undefined) {
    const tools = searchTools("", snapshot, { limit: Number.MAX_SAFE_INTEGER });
    const nsCounts = new Map<string, number>();
    for (const t of tools) {
      if (t.namespace) nsCounts.set(t.namespace, (nsCounts.get(t.namespace) ?? 0) + 1);
    }
    const namespaces = [...nsCounts.keys()].sort();
    const mcpTools = tools.filter(({ namespace }) => Boolean(namespace));
    const kept = [...new Set(snapshot.keptHelpers?.map(({ name }) => name))].sort();
    const mcpToolsLine =
      mcpTools.length <= COMPACT_HELP_MCP_THRESHOLD
        ? `MCP tools: ${mcpTools.map(({ scriptName }) => scriptName).join(", ") || "none"}`
        : `MCP tools: ${mcpTools.length} across ${namespaces.length} namespaces (use describeNamespace("<ns>") or searchTools("<query>"))`;
    const hasGrep = liveNames.has("grep");
    const hasFind = liveNames.has("find");
    const hasFfind = liveNames.has("ffind") || hasFind;
    const searchGlobals = [
      ...(hasGrep ? ["grep"] : []),
      ...(hasFind ? ["find/find.paths"] : []),
      ...(hasFfind ? ["ffind"] : []),
    ];
    const searchSegment = searchGlobals.length > 0 ? ` | search: ${searchGlobals.join(", ")}` : "";
    const activeAdapters = adapters.filter((a) => isAdapterPresent(a, liveNames));
    const terminalToolNames = new Set<string>();
    for (const a of activeAdapters) {
      if (a.kind === "terminal") {
        terminalToolNames.add(scriptToolName(a.tool));
        if (a.global) terminalToolNames.add(scriptToolName(a.global));
      }
    }
    const activeAdapterGlobals = [
      ...new Set(
        activeAdapters
          .map((a) => {
            if (a.global) return a.global;
            if (a.namespace && a.method) return a.namespace;
            if (a.kind === "terminal") return `tools.${scriptToolName(a.tool)}`;
            return undefined;
          })
          .filter((name): name is string => Boolean(name)),
      ),
    ];
    const directExternalGlobals = [
      ...new Set(
        activeAdapters
          .filter((a) => a.kind !== "terminal")
          .map((a) => a.global ?? (a.namespace && a.method ? a.namespace : undefined))
          .filter((name): name is string => Boolean(name)),
      ),
    ];
    const controlGlobals = [...activeAdapterGlobals, "sleep", "exit", "_"];
    const aiGlobals = [
      ...(snapshot.helpers?.classify !== false ? ["classify"] : []),
      ...(snapshot.helpers?.llm !== false ? ["llm"] : []),
    ];
    const aiSegment = aiGlobals.length > 0 ? ` | ai: ${aiGlobals.join(", ")}` : "";
    const directAliasNote =
      directExternalGlobals.length > 0
        ? `; ${directExternalGlobals.join("/")} ${directExternalGlobals.length === 1 ? "is also a global" : "are also globals"}`
        : "";
    const externalTools = tools
      .filter(({ namespace, name, scriptName }) => {
        if (namespace) return false;
        if (SHADOWED_BUILTIN_TOOLS.has(name ?? "")) return false;
        const sName = scriptName ?? scriptToolName(name ?? "");
        if (terminalToolNames.has(sName)) return false;
        return true;
      })
      .map(({ name, scriptName, call }) => {
        const boundAdapter = name ? findExactAdapterByTool(name, activeAdapters) : undefined;
        if (boundAdapter?.namespace && boundAdapter.method) return adapterCallKey(boundAdapter);
        return scriptName ?? call;
      });
    return [
      `Topics: ${Object.keys(TOPICS).join(", ")}, shell (alias of jobs) — call help("<topic>") or help("<global>") for signatures & examples, e.g. help("exit"), help("$.raw")`,
      `Globals — files: read/read.json/read.lines/read.hex, write/write.json/write.bytes/write.base64, edit, modify, undo/undo.list, trash, raw${searchSegment} | shell: $, $.raw, jobs, job | state: vars, forget/forget.all, keep/keep.save, store/store.delete/store.keys/store.clear, load, page/page.put/page.list/page.pin, personal | output: text, image, console, preview, table, diff${aiSegment} | discovery: help, searchTools, describeTool, describeNamespace, tools, mcp, ALL_TOOLS | control: ${controlGlobals.join(", ")}`,
      `External tools: ${externalTools.join(", ") || "none"} (call via tools.<name>(...)${directAliasNote})`,
      `MCP namespaces: ${namespaces.map((ns) => `${scriptToolName(ns)} (${nsCounts.get(ns)})`).join(", ") || "none"}`,
      mcpToolsLine,
      `Kept helpers: ${kept.join(", ") || "none"}`,
    ].join("\n");
  }
  const resolveAdapterDesc = (adapter: ToolAdapterSpec, raw: string | undefined): string =>
    (adapter.helpDescription ?? raw ?? "").trim().replace(/\s+/g, " ");
  const nsAdapters = adapters.filter((a) => a.namespace === topic && a.method && isAdapterPresent(a, liveNames));
  const nsSection =
    nsAdapters.length > 0
      ? [
          `Extension namespace: ${topic} (call directly as ${topic}.<method>; use describeTool("${topic}.<method>") for full parameter & return schemas)`,
          ...nsAdapters.map((a) => {
            const t = toolByName(a.tool, snapshot);
            const paramHint = formatAdapterParamHint(a, t);
            const desc = resolveAdapterDesc(a, t?.description);
            return `- ${a.namespace}.${a.method}(${paramHint})${a.kind === "terminal" ? " [terminal]" : a.kind === "barrier" ? " [barrier]" : ""}${desc ? `: ${desc}` : ""}`;
          }),
        ].join("\n")
      : null;
  const withNs = (base: string) => (nsSection ? `${base}\n\n${nsSection}` : base);

  if (opts?.preferKept) {
    const keptPreferred = snapshot.keptHelpers?.find(({ name }) => name === topic);
    if (keptPreferred) {
      return withGuidelines([keptPreferred.signature, keptPreferred.description].filter(Boolean).join("\n"), keptPreferred.promptGuidelines);
    }
  }
  if (topic === "mcp") {
    return withNs(`${GLOBALS.mcp.join("\n")}\n\n${listLiveNamespacesText(snapshot)}`);
  }
  if (topic === "files") {
    return withNs(buildFilesTopic(snapshot));
  }
  if (topic === "state") {
    return withNs(buildStateTopic(snapshot));
  }
  if (topic === "shell") {
    return withNs(TOPICS.jobs);
  }
  if (Object.hasOwn(TOPICS, topic)) return withNs(TOPICS[topic as keyof typeof TOPICS]);
  if (topic === "grep" && !liveNames.has("grep")) {
    return 'grep is not available in this environment (backing tool "grep" is not registered). Use $ instead.';
  }
  if ((topic === "find" || topic === "find.paths") && !liveNames.has("find")) {
    return `${topic} is not available in this environment (backing tool "find" is not registered). Use $ instead.`;
  }
  if (topic === "ffind" && !liveNames.has("ffind") && !liveNames.has("find")) {
    return 'ffind is not available in this environment (backing tool "ffind"/"find" is not registered). Use $ instead.';
  }
  if (topic === "classify" && snapshot.helpers?.classify === false) {
    return "classify is not available in this environment (disabled in config or configured classifier model/credentials unavailable).";
  }
  if (topic === "llm" && snapshot.helpers?.llm === false) {
    return "llm is not available in this environment (disabled in config or configured model/credentials unavailable).";
  }
  const defaultAdapterGlobalNames = new Set(DEFAULT_TOOL_ADAPTERS.flatMap((a) => (a.global ? [a.global] : [])));
  if (nsSection) {
    return nsSection;
  }
  const exactToolForTopic = callable(snapshot).find((t) => t.name === topic);
  const adapterForTopic =
    findAdapterByCallKey(topic, adapters) ??
    (exactToolForTopic ? findExactAdapterByTool(exactToolForTopic.name, adapters) : findAdapterByTool(topic, adapters));
  if (adapterForTopic) {
    if (!isAdapterPresent(adapterForTopic, liveNames)) {
      return `${topic} is not available in this environment (backing tool ${JSON.stringify(adapterForTopic.tool)} is not registered).`;
    }
    const defaultOwner = findAdapterByGlobal(topic, DEFAULT_TOOL_ADAPTERS);
    const sameDefaultOwner =
      defaultOwner !== undefined &&
      defaultOwner.tool === adapterForTopic.tool &&
      defaultOwner.kind === adapterForTopic.kind;
    const global = sameDefaultOwner ? globalDocs.get(topic) : undefined;
    const backingTool = toolByName(adapterForTopic.tool, snapshot);
    const docTool = backingTool
      ? (() => {
          const desc = resolveAdapterDesc(adapterForTopic, backingTool.description);
          return desc && desc !== (backingTool.description ?? "")
            ? { ...backingTool, description: desc }
            : backingTool;
        })()
      : undefined;
    if (global && docTool && docTool.parameters !== undefined) {
      if (adapterForTopic.kind === "direct") return toolDoc(docTool, snapshot);
      return `${global.join("\n")}\n\n${toolDoc(docTool, snapshot)}`;
    }
    if (global) {
      const globalText = adapterForTopic.helpDescription
        ? `${global[0]}\n${adapterForTopic.helpDescription}`
        : global.join("\n");
      return withGuidelines(globalText, snapshot.getPromptGuidelines?.(adapterForTopic.tool));
    }
    if (docTool) {
      if (adapterForTopic.kind === "terminal") return `Terminal control (seals this cell).\n\n${toolDoc(docTool, snapshot)}`;
      if (adapterForTopic.kind === "barrier") return `Barrier control (mid-cell crossing; post-barrier code continues in this cell and its output/errors land on the new branch).\n\n${toolDoc(docTool, snapshot)}`;
      return toolDoc(docTool, snapshot);
    }
  } else if (!defaultAdapterGlobalNames.has(topic)) {

    const global = globalDocs.get(topic);
    if (global) return withGuidelines(global.join("\n"), snapshot.getPromptGuidelines?.(topic));
  }
  const kept = snapshot.keptHelpers?.find(({ name }) => name === topic);
  if (kept) {
    return withGuidelines([kept.signature, kept.description].filter(Boolean).join("\n"), kept.promptGuidelines);
  }
  const tool = toolByName(topic, snapshot);
  if (tool) return toolDoc(tool, snapshot);
  const resolution = resolveNamespace(topic, snapshot);
  return resolution ? (namespaceDoc(resolution, snapshot) as string) : `No help for ${JSON.stringify(topic)}. Call help() for the directory.`;
}
