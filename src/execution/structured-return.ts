/**
 * Five-level structured JSON shortening for oversized codemode outputs.
 *
 * Adapted for pi-codemode's UTF-16 char budget model (`DEFAULT_MAX_OUTPUT_CHARS` /
 * `max_output_tokens`) from MiniMax Code's `structured-return.ts` & `return-spill.ts`
 * (MIT License, https://github.com/MiniMax-AI/minimax-code).
 *
 * When a JSON object/array output exceeds the character budget:
 *   0. Lossless compaction: if removing pretty-print whitespace alone fits the budget,
 *      return the exact compacted JSON without truncating or paging.
 *   1. `strings`: long strings keep their start and end under a shared char limit L
 *      (floor 48 chars); short whitespace-free strings (<=256 UTF-8 bytes: URLs, IDs,
 *      paths, hashes) are never cut. Every key, array item, and depth level is kept.
 *   2. `array_items`: when L = 48 still does not fit, arrays keep head/tail items
 *      (at least 1 each), then L grows into remaining space.
 *   3. `object_keys`: objects keep head/tail keys (at least 1 each), then arrays and L grow.
 *   4. `depth`: non-empty containers at depth >= D collapse to summaries
 *      `"[object with N keys]"` / `"[array of N items]"`, then keys, items, and L grow.
 *   5. `fallback`: if parsing fails, nesting exceeds maxDepth, skeleton exceeds budget,
 *      or any unexpected error occurs, fall back to standard character truncation.
 *
 * Pure module: no I/O; never throws.
 */

export type StructuredShortenPhase = "strings" | "array_items" | "object_keys" | "depth";

export type StructuredFallbackReason =
  | "not_json_container"
  | "parse_failed"
  | "too_deep"
  | "skeleton_over_budget"
  | "internal_error";

export interface StructuredPathCount {
  readonly path: string;
  readonly count: number;
}

export interface StructuredShortenReport {
  /**
   * - `none`: input already fit `budgetChars` unchanged
   * - `compacted`: removing pretty-print whitespace alone fit `budgetChars` losslessly
   * - `structured`: re-rendered from the JSON tree under phases 1..4
   * - `fallback`: caller should fall back to standard character truncation (phase 5)
   */
  readonly mode: "none" | "compacted" | "structured" | "fallback";
  readonly phase?: StructuredShortenPhase;
  readonly fallbackReason?: StructuredFallbackReason;
  /** Shared char limit for long strings (L). */
  readonly stringLimitChars?: number;
  /** Max items kept per array (Ka); omitted when unlimited. */
  readonly arrayItemLimit?: number;
  /** Max keys kept per object (Ko); omitted when unlimited. */
  readonly objectKeyLimit?: number;
  /** Depth threshold before collapsing non-empty containers (D); omitted when unlimited. */
  readonly depthLimit?: number;
  readonly cutStrings: number;
  /** Unicode code points removed across all cut strings. */
  readonly cutChars: number;
  readonly omittedItems: number;
  readonly omittedKeys: number;
  readonly collapsedValues: number;
  /** Strings whose embedded JSON was parsed, shortened, and shown compacted. */
  readonly embeddedJson: number;
  /** Most frequent paths first (up to PATHS_REPORTED). */
  readonly cutStringPaths: readonly StructuredPathCount[];
  readonly omittedItemPaths: readonly StructuredPathCount[];
  readonly omittedKeyPaths: readonly StructuredPathCount[];
  readonly collapsedPaths: readonly StructuredPathCount[];
  /** Trial renders performed during binary search. */
  readonly passes: number;
  readonly elapsedMs: number;
}

export interface StructuredShortenResult {
  readonly text: string;
  readonly report: StructuredShortenReport;
}

export interface StructuredShortenOptions {
  /** Override max input chars parsed (defaults to 16_000_000). */
  readonly maxParseChars?: number;
  /** Override max nesting depth (defaults to 512). */
  readonly maxDepth?: number;
}

const LIMITS = {
  /** Floor of L (UTF-16 chars): below this, omit array items instead of shredding strings further. */
  minStringChars: 48,
  /** Strings up to 256 UTF-8 bytes without whitespace (URLs, IDs, paths) are atomic and never cut. */
  atomicMaxBytes: 256,
  /** Arrays and objects keep at least their first and last child. */
  minChildren: 2,
  /** Embedded JSON inside a string must be at least this many UTF-8 bytes to be parsed. */
  embedMinBytes: 256,
  /** Deeper JSON falls back to standard truncation. */
  maxDepth: 512,
  /** Nested JSON-in-string parsing depth cap. */
  maxEmbedDepth: 4,
  /** Guard against parsing gigantic multi-tens-of-megabytes payloads on the main thread. */
  maxParseChars: 16_000_000,
} as const;

const PATHS_REPORTED = 3;
const NOTICE_PATH_MAX_CHARS = 120;
const UNLIMITED = Number.MAX_SAFE_INTEGER;
const WHOLE_CACHE_MAX_CHARS = 1024;

/**
 * Checks in O(leading whitespace) whether `text` starts with `{` or `[`.
 */
export function looksLikeJsonContainer(text: string): boolean {
  let i = 0;
  while (i < text.length && isJsonWhitespace(text.charCodeAt(i))) i++;
  if (i >= text.length) return false;
  const first = text.charCodeAt(i);
  return first === 0x7b || first === 0x5b;
}

/**
 * Attempts lossless JSON compaction when `text` is a pretty-printed JSON container
 * that exceeds `budgetChars` only due to whitespace. Returns the compacted JSON string
 * if it fits `<= budgetChars`, or `null` otherwise. Never throws.
 */
export function tryCompactJsonContainerLosslessly(
  text: string,
  budgetChars: number,
  opts?: StructuredShortenOptions,
): string | null {
  if (budgetChars < 2 || !looksLikeJsonContainer(text)) return null;
  const maxParseChars = opts?.maxParseChars ?? LIMITS.maxParseChars;
  if (text.length > maxParseChars) return null;
  try {
    const parsed = parseJsonPreservingNumbers(text);
    if (parsed === null || typeof parsed !== "object") return null;
    const maxDepth = opts?.maxDepth ?? LIMITS.maxDepth;
    const tree = buildTree(parsed, maxDepth, false);
    const sink = new Sink(budgetChars, true);
    new Renderer(
      { L: UNLIMITED, Ka: UNLIMITED, Ko: UNLIMITED, D: UNLIMITED },
      undefined,
      false,
    ).emit(tree.root, { depth: 0, path: undefined }, sink);
    return sink.text();
  } catch {
    return null;
  }
}

/**
 * Shortens a JSON object/array text to at most `budgetChars` UTF-16 code units.
 * Never throws; returns `report.mode === "fallback"` when structured shortening cannot apply.
 */
export function shortenStructuredJson(
  valueJson: string,
  budgetChars: number,
  opts?: StructuredShortenOptions,
): StructuredShortenResult {
  const clock: Clock = { startedAt: performance.now(), passes: 0 };
  try {
    return shortenUnchecked(valueJson, Math.max(0, Math.floor(budgetChars)), opts, clock);
  } catch {
    return fallbackResult("internal_error", clock);
  }
}

/**
 * Formats a concise human/model-readable summary of what structured shortening
 * preserved and where truncation occurred, listing up to `maxPaths` hottest paths per category.
 */
export function formatStructuredSummary(
  report: StructuredShortenReport,
  maxPaths = PATHS_REPORTED,
): string {
  const at = (list: readonly StructuredPathCount[]): string =>
    maxPaths > 0 && list.length > 0
      ? ` (at ${list
          .slice(0, maxPaths)
          .map((entry) => clipNoticePath(entry.path))
          .join(", ")})`
      : "";
  const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);
  const parts: string[] = [
    report.omittedKeys > 0 || report.collapsedValues > 0
      ? "Some keys or nested values are omitted, as marked."
      : report.omittedItems > 0
        ? "Top-level structure is kept; some array items are omitted, as marked."
        : "Every key and the structure are kept.",
  ];
  if (report.cutStrings > 0) {
    parts.push(
      `${report.cutStrings} long ${plural(report.cutStrings, "string keeps", "strings keep")} only start/end, ${plural(report.cutStrings, "marked", "each marked")} "…[N chars cut]…"${at(report.cutStringPaths)}.`,
    );
  }
  if (report.embeddedJson > 0) {
    parts.push(
      `JSON inside ${report.embeddedJson} ${plural(report.embeddedJson, "string is", "strings is")} shown parsed and compacted.`,
    );
  }
  if (report.omittedItems > 0) {
    parts.push(
      `${report.omittedItems} array ${plural(report.omittedItems, "item is", "items are")} omitted, marked "…[N items omitted: index a–b]…"${at(report.omittedItemPaths)}.`,
    );
  }
  if (report.omittedKeys > 0) {
    parts.push(
      `${report.omittedKeys} object ${plural(report.omittedKeys, "key is", "keys are")} omitted, marked by an ellipsis key with "[N keys omitted]"${at(report.omittedKeyPaths)}.`,
    );
  }
  if (report.collapsedValues > 0) {
    parts.push(
      `${report.collapsedValues} nested ${plural(report.collapsedValues, "value is", "values are")} replaced by "[object with N keys]" or "[array of N items]"${at(report.collapsedPaths)}.`,
    );
  }
  return parts.join(" ");
}

/**
 * Fits a full truncation notice `[output truncated ...] [structured JSON: ...] [pageHint]`
 * inside `maxNoticeChars` by reducing the number of listed paths from 3 down to 0,
 * falling back to `noticeBase` (+ `pageHint`) when the remaining budget is very tight.
 */
export function fitStructuredNotice(opts: {
  readonly noticeBase: string;
  readonly report: StructuredShortenReport;
  readonly pageHint?: string;
  readonly maxNoticeChars: number;
  readonly label?: string;
}): string {
  const { noticeBase, report, pageHint, maxNoticeChars, label = "structured JSON" } = opts;
  const tail = pageHint ? ` ${pageHint}` : "";
  for (let paths = PATHS_REPORTED; paths >= 0; paths--) {
    const summary = formatStructuredSummary(report, paths);
    const candidate = `${noticeBase} [${label}: ${summary}]${tail}`;
    if (candidate.length <= maxNoticeChars) return candidate;
  }
  return `${noticeBase}${tail}`;
}

// ---------------------------------------------------------------------------
// Core internals

interface Clock {
  readonly startedAt: number;
  passes: number;
}

/** Preserves exact JSON numeric source text (e.g. 64-bit integer IDs that would round in IEEE-754). */
class RawNumber {
  constructor(readonly source: string) {}
}

class ReturnTooDeep extends Error {}

/** Internal sentinel thrown by Sink when rendering exceeds budget. Never escapes this module. */
class RenderOverBudget extends Error {}
const OVER_BUDGET = new RenderOverBudget("over budget");

interface ParseContext {
  readonly source?: string;
}

const SOURCE_TEXT_SUPPORTED = (() => {
  try {
    const src = JSON.parse(
      "1",
      (_key: string, _value: unknown, context?: ParseContext) => context?.source,
    ) as unknown;
    return src === "1";
  } catch {
    return false;
  }
})();

function rawNumberReviver(_key: string, value: unknown, context?: ParseContext): unknown {
  return typeof value === "number" && typeof context?.source === "string"
    ? new RawNumber(context.source)
    : value;
}

function parseJsonPreservingNumbers(text: string): unknown {
  return SOURCE_TEXT_SUPPORTED ? JSON.parse(text, rawNumberReviver) : JSON.parse(text);
}

interface PrimitiveNode {
  readonly kind: "primitive";
  readonly text: string;
}

interface EmbeddedJson {
  readonly lead: string;
  readonly root: TreeNode;
  readonly trail?: StringNode;
}

interface StringNode {
  readonly kind: "string";
  readonly value: string;
  readonly chars: number;
  readonly bytes: number;
  readonly codePoints: number;
  /** Short (<=256 UTF-8 bytes) and whitespace-free: never cut. */
  readonly atomic: boolean;
  readonly embedded?: EmbeddedJson;
  /** Cached JSON-escaped representation for short whole strings. */
  whole?: { readonly text: string; readonly chars: number };
}

interface ArrayNode {
  readonly kind: "array";
  readonly items: readonly TreeNode[];
}

interface ObjectEntry {
  readonly key: string;
  /** JSON-escaped key followed by ":". */
  readonly keyText: string;
  readonly keyChars: number;
  readonly value: TreeNode;
}

interface ObjectNode {
  readonly kind: "object";
  readonly entries: readonly ObjectEntry[];
  /** Key used for the omitted-keys marker ("…" unless already present). */
  markerKey?: string;
}

type TreeNode = PrimitiveNode | StringNode | ArrayNode | ObjectNode;

interface TreeStats {
  maxStringChars: number;
  maxArrayItems: number;
  maxObjectKeys: number;
  maxDepth: number;
}

interface Tree {
  readonly root: TreeNode;
  readonly stats: TreeStats;
}

function isAtomicString(text: string, utf8Bytes: number): boolean {
  return utf8Bytes <= LIMITS.atomicMaxBytes && !/\s/u.test(text);
}

function buildTree(input: unknown, maxDepth: number, parseEmbedded: boolean): Tree {
  const stats: TreeStats = { maxStringChars: 0, maxArrayItems: 0, maxObjectKeys: 0, maxDepth: 0 };

  const plainString = (text: string): StringNode => {
    const { bytes, codePoints } = measure(text);
    const chars = text.length;
    if (chars > stats.maxStringChars) stats.maxStringChars = chars;
    return {
      kind: "string",
      value: text,
      chars,
      bytes,
      codePoints,
      atomic: isAtomicString(text, bytes),
    };
  };

  const tryEmbeddedJson = (
    text: string,
    depth: number,
    embedDepth: number,
  ): EmbeddedJson | undefined => {
    let start = 0;
    while (start < text.length && isJsonWhitespace(text.charCodeAt(start))) start++;
    if (start >= text.length) return undefined;
    const first = text.charCodeAt(start);
    if (first !== 0x7b && first !== 0x5b) return undefined;
    const end = jsonValueEnd(text, start);
    if (end < 0) return undefined;
    const source = text.slice(start, end);
    if (utf8Length(source) < LIMITS.embedMinBytes) return undefined;
    let parsed: unknown;
    try {
      parsed = parseJsonPreservingNumbers(source);
    } catch {
      return undefined;
    }
    const root = build(parsed, depth + 1, embedDepth + 1);
    const trail = text.slice(end);
    return {
      lead: text.slice(0, start),
      root,
      ...(trail ? { trail: plainString(trail) } : {}),
    };
  };

  const stringNode = (text: string, depth: number, embedDepth: number): StringNode => {
    const { bytes, codePoints } = measure(text);
    const chars = text.length;
    const atomic = isAtomicString(text, bytes);
    const mayEmbed =
      parseEmbedded &&
      !atomic &&
      SOURCE_TEXT_SUPPORTED &&
      bytes >= LIMITS.embedMinBytes &&
      embedDepth < LIMITS.maxEmbedDepth;
    const embedded = mayEmbed ? tryEmbeddedJson(text, depth, embedDepth) : undefined;
    if (embedded) return { kind: "string", value: text, chars, bytes, codePoints, atomic, embedded };
    if (chars > stats.maxStringChars) stats.maxStringChars = chars;
    return { kind: "string", value: text, chars, bytes, codePoints, atomic };
  };

  const objectNode = (
    record: Readonly<Record<string, unknown>>,
    depth: number,
    embedDepth: number,
  ): ObjectNode => {
    const keys = Object.keys(record);
    if (keys.length > stats.maxObjectKeys) stats.maxObjectKeys = keys.length;
    return {
      kind: "object",
      entries: keys.map((key) => {
        const keyText = `${JSON.stringify(key)}:`;
        return {
          key,
          keyText,
          keyChars: keyText.length,
          value: build(record[key], depth + 1, embedDepth),
        };
      }),
    };
  };

  const build = (value: unknown, depth: number, embedDepth: number): TreeNode => {
    if (depth > maxDepth) throw new ReturnTooDeep();
    if (depth > stats.maxDepth) stats.maxDepth = depth;
    if (typeof value === "string") return stringNode(value, depth, embedDepth);
    if (value instanceof RawNumber) return { kind: "primitive", text: value.source };
    if (value === null || typeof value !== "object") {
      return { kind: "primitive", text: JSON.stringify(value) };
    }
    if (!Array.isArray(value)) {
      return objectNode(value as Readonly<Record<string, unknown>>, depth, embedDepth);
    }
    if (value.length > stats.maxArrayItems) stats.maxArrayItems = value.length;
    return { kind: "array", items: value.map((item) => build(item, depth + 1, embedDepth)) };
  };

  return { root: build(input, 0, 0), stats };
}

function parseTree(valueJson: string, maxDepth: number): Tree | StructuredFallbackReason {
  let parsed: unknown;
  try {
    parsed = parseJsonPreservingNumbers(valueJson);
  } catch {
    return "parse_failed";
  }
  if (parsed === null || typeof parsed !== "object") {
    return "not_json_container";
  }
  try {
    return buildTree(parsed, maxDepth, true);
  } catch (error) {
    if (error instanceof ReturnTooDeep) return "too_deep";
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Rendering

interface RenderLimits {
  /** Max UTF-16 chars kept per long string (marker included). */
  readonly L: number;
  /** Max items kept per array. */
  readonly Ka: number;
  /** Max keys kept per object. */
  readonly Ko: number;
  /** Non-empty containers at depth >= D become summaries. */
  readonly D: number;
}

interface At {
  readonly depth: number;
  readonly path: string | undefined;
}

class Tally {
  cutStrings = 0;
  cutChars = 0;
  omittedItems = 0;
  omittedKeys = 0;
  collapsedValues = 0;
  embeddedJson = 0;
  readonly cutAt = new Map<string, number>();
  readonly itemsAt = new Map<string, number>();
  readonly keysAt = new Map<string, number>();
  readonly collapsedAt = new Map<string, number>();

  cut(path: string | undefined, chars: number): void {
    this.cutStrings += 1;
    this.cutChars += chars;
    bump(this.cutAt, path);
  }

  items(path: string | undefined, count: number): void {
    this.omittedItems += count;
    bump(this.itemsAt, path, count);
  }

  keys(path: string | undefined, count: number): void {
    this.omittedKeys += count;
    bump(this.keysAt, path, count);
  }

  collapsed(path: string | undefined): void {
    this.collapsedValues += 1;
    bump(this.collapsedAt, path);
  }
}

/** Tracks UTF-16 char budget and aborts rendering as soon as it overflows. */
class Sink {
  chars = 0;
  private readonly parts: string[] | undefined;

  constructor(
    private readonly limit: number,
    collect: boolean,
  ) {
    this.parts = collect ? [] : undefined;
  }

  push(text: string, chars = text.length): void {
    this.chars += chars;
    if (this.chars > this.limit) throw OVER_BUDGET;
    this.parts?.push(text);
  }

  remaining(): number {
    return this.limit - this.chars;
  }

  text(): string {
    return this.parts?.join("") ?? "";
  }
}

function render(
  root: TreeNode,
  limits: RenderLimits,
  budget: number,
  tally?: Tally,
  expandEmbedded = true,
): string {
  const sink = new Sink(budget, tally !== undefined);
  new Renderer(limits, tally, expandEmbedded).emit(
    root,
    { depth: 0, path: tally ? "$" : undefined },
    sink,
  );
  return sink.text();
}

class Renderer {
  constructor(
    private readonly limits: RenderLimits,
    private readonly tally: Tally | undefined,
    private readonly expandEmbedded: boolean,
  ) {}

  emit(node: TreeNode, at: At, sink: Sink): void {
    if (node.kind === "primitive") sink.push(node.text, node.text.length);
    else if (node.kind === "string") this.emitString(node, at, sink);
    else this.emitContainer(node, at, sink);
  }

  private shownWhole(node: StringNode): boolean {
    return node.atomic || node.chars <= this.limits.L;
  }

  private emitString(node: StringNode, at: At, sink: Sink): void {
    if ((!this.expandEmbedded || !node.embedded) && this.shownWhole(node)) {
      const whole = wholeJson(node);
      sink.push(whole.text, whole.chars);
      return;
    }
    const text = this.stringText(node, at, sink);
    sink.push(JSON.stringify(text));
  }

  private stringText(node: StringNode, at: At, sink: Sink): string {
    const embedded = this.expandEmbedded ? node.embedded : undefined;
    if (!embedded) return this.shownWhole(node) ? node.value : this.cutString(node, at.path);
    const availForInner = sink.remaining() - embedded.lead.length;
    if (availForInner < 2) throw OVER_BUDGET;
    const inner = new Sink(availForInner, true);
    const path = at.path === undefined ? undefined : `${at.path}<json>`;
    this.emit(embedded.root, { depth: at.depth + 1, path }, inner);
    if (this.tally) this.tally.embeddedJson += 1;
    const trail = embedded.trail ? this.stringText(embedded.trail, at, sink) : "";
    return `${embedded.lead}${inner.text()}${trail}`;
  }

  /** Keeps start and end of a string within `limits.L` UTF-16 chars (marker included), surrogate-safe. */
  private cutString(node: StringNode, path: string | undefined): string {
    const maxMarkerLen = cutMarker(node.codePoints).length;
    const keep = Math.max(0, this.limits.L - maxMarkerLen);
    const head = takeStartChars(node.value, Math.ceil(keep / 2));
    const tail = takeEndChars(node.value, keep - head.units, head.end);
    const cut = node.codePoints - head.codePoints - tail.codePoints;
    if (cut <= 0) return node.value;
    this.tally?.cut(path, cut);
    return `${node.value.slice(0, head.end)}${cutMarker(cut)}${node.value.slice(tail.start)}`;
  }

  private emitContainer(node: ArrayNode | ObjectNode, at: At, sink: Sink): void {
    const length = childCount(node);
    if (length > 0 && at.depth >= this.limits.D) {
      this.tally?.collapsed(at.path);
      sink.push(JSON.stringify(summary(node, length)));
      return;
    }
    const kept = keptRange(length, node.kind === "array" ? this.limits.Ka : this.limits.Ko);
    const [open, close] = BRACKETS[node.kind];
    sink.push(open, 1);
    for (let index = 0; index < kept.head; index++) {
      if (index > 0) sink.push(",", 1);
      this.emitChild(node, index, at, sink);
    }
    if (kept.tailStart > kept.head) {
      sink.push(",", 1);
      this.emitOmitted(node, kept, at.path, sink);
      for (let index = kept.tailStart; index < length; index++) {
        sink.push(",", 1);
        this.emitChild(node, index, at, sink);
      }
    }
    sink.push(close, 1);
  }

  private emitChild(node: ArrayNode | ObjectNode, index: number, at: At, sink: Sink): void {
    const depth = at.depth + 1;
    if (node.kind === "array") {
      const path = at.path === undefined ? undefined : `${at.path}[*]`;
      this.emit(node.items[index]!, { depth, path }, sink);
      return;
    }
    const entry = node.entries[index]!;
    sink.push(entry.keyText, entry.keyChars);
    const path = at.path === undefined ? undefined : keyPath(at.path, entry.key);
    this.emit(entry.value, { depth, path }, sink);
  }

  private emitOmitted(
    node: ArrayNode | ObjectNode,
    kept: KeptRange,
    path: string | undefined,
    sink: Sink,
  ): void {
    const omitted = kept.tailStart - kept.head;
    if (node.kind === "array") {
      sink.push(
        JSON.stringify(`…[${omitted} items omitted: index ${kept.head}–${kept.tailStart - 1}]…`),
      );
      this.tally?.items(path, omitted);
      return;
    }
    node.markerKey ??= omittedKeysMarker(node.entries);
    sink.push(`${JSON.stringify(node.markerKey)}:${JSON.stringify(`[${omitted} keys omitted]`)}`);
    this.tally?.keys(path, omitted);
  }
}

const BRACKETS = { array: ["[", "]"], object: ["{", "}"] } as const;

interface KeptRange {
  readonly head: number;
  readonly tailStart: number;
}

function keptRange(length: number, cap: number): KeptRange {
  if (length <= cap) return { head: length, tailStart: length };
  return { head: Math.ceil(cap / 2), tailStart: length - Math.floor(cap / 2) };
}

function childCount(node: ArrayNode | ObjectNode): number {
  return node.kind === "array" ? node.items.length : node.entries.length;
}

function summary(node: ArrayNode | ObjectNode, length: number): string {
  return node.kind === "array" ? `[array of ${length} items]` : `[object with ${length} keys]`;
}

function wholeJson(node: StringNode): { readonly text: string; readonly chars: number } {
  if (node.whole) return node.whole;
  const text = JSON.stringify(node.value);
  const whole = { text, chars: text.length };
  if (node.chars <= WHOLE_CACHE_MAX_CHARS) node.whole = whole;
  return whole;
}

function cutMarker(chars: number): string {
  return `…[${chars} chars cut]…`;
}

function omittedKeysMarker(entries: readonly ObjectEntry[]): string {
  const keys = new Set(entries.map((entry) => entry.key));
  let marker = "…";
  while (keys.has(marker)) marker += "…";
  return marker;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

function keyPath(path: string, key: string): string {
  return IDENTIFIER.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function bump(counts: Map<string, number>, path: string | undefined, by = 1): void {
  const key = path ?? "$";
  counts.set(key, (counts.get(key) ?? 0) + by);
}

// ---------------------------------------------------------------------------
// Phase selection (binary search over one limit at a time)

class LimitSearch {
  constructor(
    private readonly root: TreeNode,
    readonly budget: number,
    private readonly clock: Clock,
  ) {}

  fits(limits: RenderLimits): boolean {
    this.clock.passes += 1;
    try {
      render(this.root, limits, this.budget);
      return true;
    } catch (error) {
      if (error === OVER_BUDGET) return false;
      throw error;
    }
  }

  largest(
    low: number,
    high: number,
    limitsFor: (value: number) => RenderLimits,
  ): number | undefined {
    let lo = low;
    let hi = Math.max(low, high);
    if (!this.fits(limitsFor(lo))) return undefined;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (this.fits(limitsFor(mid))) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

interface ChosenLimits {
  readonly limits: RenderLimits;
  readonly phase: StructuredShortenPhase;
}

function chooseLimits(search: LimitSearch, stats: TreeStats): ChosenLimits | undefined {
  const floor = LIMITS.minStringChars;
  const fewest = LIMITS.minChildren;
  const longest = Math.min(stats.maxStringChars, Math.max(0, search.budget));
  const unlimited = { Ka: UNLIMITED, Ko: UNLIMITED, D: UNLIMITED };

  const withLargestL = (limits: Omit<RenderLimits, "L">): RenderLimits => ({
    ...limits,
    L: search.largest(floor, longest, (L) => ({ ...limits, L })) ?? floor,
  });
  const largestItems = (limits: Omit<RenderLimits, "Ka">): number => {
    // Omission markers can be longer than short arrays; try full arrays first.
    if (search.fits({ ...limits, Ka: UNLIMITED })) return UNLIMITED;
    return search.largest(fewest, stats.maxArrayItems, (Ka) => ({ ...limits, Ka })) ?? fewest;
  };
  const largestKeys = (limits: Omit<RenderLimits, "Ko">): number =>
    search.largest(fewest, stats.maxObjectKeys, (Ko) => ({ ...limits, Ko })) ?? fewest;

  const strings = (): ChosenLimits | undefined => {
    const L = search.largest(floor, longest, (value) => ({ ...unlimited, L: value }));
    return L === undefined ? undefined : { limits: { ...unlimited, L }, phase: "strings" };
  };
  const arrayItems = (): ChosenLimits | undefined => {
    const Ka = search.largest(fewest, stats.maxArrayItems, (value) => ({
      ...unlimited,
      L: floor,
      Ka: value,
    }));
    return Ka === undefined
      ? undefined
      : { limits: withLargestL({ ...unlimited, Ka }), phase: "array_items" };
  };
  const objectKeys = (): ChosenLimits | undefined => {
    const Ko = search.largest(fewest, stats.maxObjectKeys, (value) => ({
      L: floor,
      Ka: fewest,
      Ko: value,
      D: UNLIMITED,
    }));
    if (Ko === undefined) return undefined;
    const Ka = largestItems({ L: floor, Ko, D: UNLIMITED });
    return { limits: withLargestL({ Ka, Ko, D: UNLIMITED }), phase: "object_keys" };
  };
  const depth = (): ChosenLimits | undefined => {
    const D = search.largest(1, stats.maxDepth, (value) => ({
      L: floor,
      Ka: fewest,
      Ko: fewest,
      D: value,
    }));
    if (D === undefined) return undefined;
    const Ko = largestKeys({ L: floor, Ka: fewest, D });
    const Ka = largestItems({ L: floor, Ko, D });
    return { limits: withLargestL({ Ka, Ko, D }), phase: "depth" };
  };

  return strings() ?? arrayItems() ?? objectKeys() ?? depth();
}

function shortenUnchecked(
  valueJson: string,
  budgetChars: number,
  opts: StructuredShortenOptions | undefined,
  clock: Clock,
): StructuredShortenResult {
  if (valueJson.length <= budgetChars) {
    return { text: valueJson, report: emptyReport("none", clock) };
  }
  if (!looksLikeJsonContainer(valueJson)) {
    return fallbackResult("not_json_container", clock);
  }
  const maxParseChars = opts?.maxParseChars ?? LIMITS.maxParseChars;
  if (valueJson.length > maxParseChars) {
    return fallbackResult("parse_failed", clock);
  }
  const maxDepth = opts?.maxDepth ?? LIMITS.maxDepth;
  const tree = parseTree(valueJson, maxDepth);
  if (typeof tree === "string") {
    return fallbackResult(tree, clock);
  }

  // Phase 0: check if lossless compaction (no embedded JSON changes, no cuts) fits budget.
  clock.passes += 1;
  try {
    const sink = new Sink(budgetChars, true);
    new Renderer(
      { L: UNLIMITED, Ka: UNLIMITED, Ko: UNLIMITED, D: UNLIMITED },
      undefined,
      false,
    ).emit(tree.root, { depth: 0, path: undefined }, sink);
    return { text: sink.text(), report: emptyReport("compacted", clock) };
  } catch (error) {
    if (error !== OVER_BUDGET) throw error;
  }

  const chosen = chooseLimits(new LimitSearch(tree.root, budgetChars, clock), tree.stats);
  if (!chosen) {
    return fallbackResult("skeleton_over_budget", clock);
  }
  const tally = new Tally();
  const text = render(tree.root, chosen.limits, budgetChars, tally, true);
  return { text, report: structuredReport(chosen, tally, clock) };
}

// ---------------------------------------------------------------------------
// Reports

function emptyReport(
  mode: StructuredShortenReport["mode"],
  clock: Clock,
): StructuredShortenReport {
  return {
    mode,
    cutStrings: 0,
    cutChars: 0,
    omittedItems: 0,
    omittedKeys: 0,
    collapsedValues: 0,
    embeddedJson: 0,
    cutStringPaths: [],
    omittedItemPaths: [],
    omittedKeyPaths: [],
    collapsedPaths: [],
    passes: clock.passes,
    elapsedMs: performance.now() - clock.startedAt,
  };
}

function fallbackResult(
  fallbackReason: StructuredFallbackReason,
  clock: Clock,
): StructuredShortenResult {
  return {
    text: "",
    report: { ...emptyReport("fallback", clock), fallbackReason },
  };
}

function structuredReport(
  { limits, phase }: ChosenLimits,
  tally: Tally,
  clock: Clock,
): StructuredShortenReport {
  const finite = (key: string, value: number) => (value === UNLIMITED ? {} : { [key]: value });
  return {
    ...emptyReport("structured", clock),
    phase,
    stringLimitChars: limits.L,
    ...finite("arrayItemLimit", limits.Ka),
    ...finite("objectKeyLimit", limits.Ko),
    ...finite("depthLimit", limits.D),
    cutStrings: tally.cutStrings,
    cutChars: tally.cutChars,
    omittedItems: tally.omittedItems,
    omittedKeys: tally.omittedKeys,
    collapsedValues: tally.collapsedValues,
    embeddedJson: tally.embeddedJson,
    cutStringPaths: topPaths(tally.cutAt),
    omittedItemPaths: topPaths(tally.itemsAt),
    omittedKeyPaths: topPaths(tally.keysAt),
    collapsedPaths: topPaths(tally.collapsedAt),
  };
}

function topPaths(counts: ReadonlyMap<string, number>): readonly StructuredPathCount[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, PATHS_REPORTED)
    .map(([path, count]) => ({ path, count }));
}

function clipNoticePath(path: string): string {
  if (path.length <= NOTICE_PATH_MAX_CHARS) return path;
  let end = NOTICE_PATH_MAX_CHARS - 1;
  if (isHighSurrogate(path.charCodeAt(end - 1))) end -= 1;
  return `${path.slice(0, end)}…`;
}

// ---------------------------------------------------------------------------
// Text & Unicode helpers

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function jsonValueEnd(text: string, start: number): number {
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x22) index = closingQuote(text, index);
    else if (code === 0x7b || code === 0x5b) depth += 1;
    else if (code === 0x7d || code === 0x5d) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

function closingQuote(text: string, open: number): number {
  for (let index = open + 1; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x5c) index += 1;
    else if (code === 0x22) return index;
  }
  return text.length;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function codePointAt(
  text: string,
  index: number,
): { readonly units: number; readonly bytes: number } {
  const code = text.charCodeAt(index);
  if (code < 0x80) return { units: 1, bytes: 1 };
  if (code < 0x800) return { units: 1, bytes: 2 };
  if (isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(index + 1))) {
    return { units: 2, bytes: 4 };
  }
  return { units: 1, bytes: 3 };
}

function measure(text: string): { readonly bytes: number; readonly codePoints: number } {
  let bytes = 0;
  let codePoints = 0;
  for (let index = 0; index < text.length; ) {
    const next = codePointAt(text, index);
    bytes += next.bytes;
    codePoints += 1;
    index += next.units;
  }
  return { bytes, codePoints };
}

export function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(index + 1))) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function takeStartChars(
  text: string,
  maxUnits: number,
): { readonly end: number; readonly units: number; readonly codePoints: number } {
  let end = 0;
  let units = 0;
  let codePoints = 0;
  while (end < text.length) {
    const next = codePointAt(text, end);
    if (units + next.units > maxUnits) break;
    units += next.units;
    end += next.units;
    codePoints += 1;
  }
  return { end, units, codePoints };
}

function takeEndChars(
  text: string,
  maxUnits: number,
  floor: number,
): { readonly start: number; readonly codePoints: number } {
  let start = text.length;
  let units = 0;
  let codePoints = 0;
  while (start > floor) {
    const index = start - 1 > floor && isSurrogatePairEnd(text, start - 1) ? start - 2 : start - 1;
    const next = codePointAt(text, index);
    if (units + next.units > maxUnits) break;
    units += next.units;
    start = index;
    codePoints += 1;
  }
  return { start, codePoints };
}

function isSurrogatePairEnd(text: string, index: number): boolean {
  return isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1));
}