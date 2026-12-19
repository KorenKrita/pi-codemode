/**
 * L2 Content-Addressed Page Pool (`@pN`) for pi-codemode.
 *
 * Persists oversized cell outputs or explicit `page.put()` payloads on disk
 * under `<baseDir>/pages/<session>/p<N>.json` so the LLM context only carries
 * compact skeletons and `@pN` handles while full data stays losslessly readable
 * across folds and context rollovers, honoring branch visibility & context_edit(null).
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface PageMeta {
  id: string;
  ref: string;
  label: string;
  createdAt: number;
  chars: number;
  bytes: number;
  contentType: "text" | "json";
  sourceEntryId: string | null;
  sourceCallId: string | null;
  truncatedUpstream?: boolean;
  pinned?: boolean;
  preview: string;
}

interface StoredPage extends PageMeta {
  text: string;
}

export interface PageReadOpts {
  offset?: number;
  limit?: number;
  lineNumbers?: boolean;
  charOffset?: number;
  maxChars?: number;
  grep?: string;
  regex?: boolean;
  literal?: boolean;
  ignoreCase?: boolean;
  caseSensitive?: boolean;
  json?: boolean;
}

export interface PageReadNext {
  offset: number;
  limit?: number;
  charOffset?: number;
  lineNumbers?: boolean;
}

export interface PageReadResult {
  id: string;
  ref: string;
  label: string;
  totalLines: number;
  chars: number;
  offset?: number;
  returnedLines?: number;
  totalChars?: number;
  charOffset?: number;
  returnedChars?: number;
  truncated: boolean;
  next?: PageReadNext;
  hint?: string;
  truncatedUpstream?: boolean;
  text?: string;
  json?: unknown;
  matches?: Array<{ line: number; text: string }>;
}

export const DEFAULT_PAGE_READ_CHARS = 1_048_576;
/** Physical byte ceiling for page({ grep }) serialized matches returned into QuickJS memory. */
export const MAX_PAGE_GREP_BYTES = 16 * 1024 * 1024;
const MAX_GREP_REGEX_LENGTH = 500;

function readQuantifierAt(pattern: string, idx: number): { repeats: boolean; end: number } | null {
  const ch = pattern[idx];
  if (ch === "+" || ch === "*") {
    const end = pattern[idx + 1] === "?" ? idx + 2 : idx + 1;
    return { repeats: true, end };
  }
  if (ch === "?") {
    const end = pattern[idx + 1] === "?" ? idx + 2 : idx + 1;
    return { repeats: false, end };
  }
  if (ch === "{") {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx));
    if (m) {
      const min = Number(m[1]);
      const hasComma = m[0].includes(",");
      const maxStr = m[2];
      const max = !hasComma ? min : (maxStr === "" || maxStr === undefined ? Number.POSITIVE_INFINITY : Number(maxStr));
      let end = idx + m[0].length;
      if (pattern[end] === "?") end++;
      return { repeats: max > 1, end };
    }
  }
  return null;
}

function hasNestedQuantifier(pattern: string): boolean {
  const groupStack: boolean[] = [];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      if (pattern[i + 1] === "^") i++;
      if (pattern[i + 1] === "]") i++;
      continue;
    }
    if (ch === "(") {
      groupStack.push(false);
      if (pattern[i + 1] === "?") {
        if (pattern[i + 2] === ":" || pattern[i + 2] === "=" || pattern[i + 2] === "!") i += 2;
        else if (pattern[i + 2] === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!")) i += 3;
      }
      continue;
    }
    if (ch === ")") {
      const innerHasQuant = groupStack.pop() ?? false;
      const q = readQuantifierAt(pattern, i + 1);
      if (q) {
        if (innerHasQuant && q.repeats) return true;
        i = q.end - 1;
        if ((innerHasQuant || q.repeats) && groupStack.length > 0) {
          groupStack[groupStack.length - 1] = true;
        }
      } else if (innerHasQuant && groupStack.length > 0) {
        groupStack[groupStack.length - 1] = true;
      }
      continue;
    }
    const q = readQuantifierAt(pattern, i);
    if (q) {
      if (q.repeats && groupStack.length > 0) {
        groupStack[groupStack.length - 1] = true;
      }
      i = q.end - 1;
    }
  }
  return false;
}

function invalidPageOption(message: string): Error {
  return Object.assign(new Error(`page(): ${message}`), {
    code: "INVALID_OPTION",
    toolName: "page",
  });
}

function assertPageInt(val: unknown, name: string, min: number, max?: number, hint?: string): number {
  if (typeof val !== "number" || !Number.isInteger(val) || val < min || (max !== undefined && val > max)) {
    const range = max !== undefined ? `integer in ${min}..${max}` : `integer >= ${min}`;
    throw invalidPageOption(`${name} must be an ${range} (got ${JSON.stringify(val)})${hint ? `; ${hint}` : ""}`);
  }
  return val;
}
const PAGE_ID_RE = /^@?(p\d+)$/i;

function normalizePageId(raw: string): string {
  const m = PAGE_ID_RE.exec(String(raw ?? "").trim());
  if (!m) {
    throw Object.assign(new Error(`Invalid page id "${raw}" (expected "p1" or "@p1")`), {
      code: "INVALID_OPTION",
      toolName: "page",
    });
  }
  return m[1]!.toLowerCase();
}

function makePreview(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
  const meaningful = lines.find((l) => {
    const t = l.trim();
    return t.length > 0 && t !== "<console_output>" && t !== "</console_output>" && t !== "{" && t !== "[" && t !== "}" && t !== "]";
  }) ?? lines.find((l) => l.trim().length > 0) ?? "";
  const compact = meaningful.replace(/\s+/g, " ").trim();
  return compact.length > 90 ? `${compact.slice(0, 89)}…` : compact;
}

export function collectHandedOffPageIds(entries: readonly { type?: string; summary?: string; details?: unknown }[]): Set<string> {
  const ids = new Set<string>();
  for (const e of entries) {
    if (e.type === "custom_message") {
      const details = e.details as { pageIds?: unknown; handedOffPageIds?: unknown } | undefined;
      for (const rawList of [details?.pageIds, details?.handedOffPageIds]) {
        if (!Array.isArray(rawList)) continue;
        for (const raw of rawList) {
          if (typeof raw !== "string") continue;
          const m = /^@?(p\d+)$/i.exec(raw.trim());
          if (m) ids.add(m[1]!.toLowerCase());
        }
      }
      continue;
    }
    if (e.type !== "branch_summary" && e.type !== "compaction") continue;
    const details = e.details as { handedOffPageIds?: unknown; structuredPageHandoff?: unknown } | undefined;
    const rawList = details?.handedOffPageIds;
    const hasExplicitList = Array.isArray(rawList);
    if (hasExplicitList) {
      for (const raw of rawList) {
        if (typeof raw !== "string") continue;
        const m = /^@?(p\d+)$/i.exec(raw.trim());
        if (m) ids.add(m[1]!.toLowerCase());
      }
    }
    if (details?.structuredPageHandoff === true || hasExplicitList) continue;
    const summary = typeof e.summary === "string" ? e.summary : "";
    let searchFrom = 0;
    while (true) {
      const start = summary.indexOf("<active_pages>", searchFrom);
      if (start < 0) break;
      const end = summary.indexOf("</active_pages>", start);
      const block = end >= 0 ? summary.slice(start, end) : summary.slice(start);
      for (const m of block.matchAll(/@(p\d+)\b/gi)) {
        ids.add(m[1]!.toLowerCase());
      }
      if (end < 0) break;
      searchFrom = end + "</active_pages>".length;
    }
  }
  return ids;
}

export class PageStore {
  private readonly metaById = new Map<string, PageMeta>();
  private nextSeq = 1;
  private loaded = false;

  constructor(private readonly dir: string, private readonly maxGrepBytes = MAX_PAGE_GREP_BYTES) {}

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const files = readdirSync(this.dir);
      for (const f of files) {
        const m = /^p(\d+)\.json$/i.exec(f);
        if (!m) continue;
        const seq = Number(m[1]);
        if (seq >= this.nextSeq) this.nextSeq = seq + 1;
        try {
          const parsed = JSON.parse(readFileSync(join(this.dir, f), "utf8")) as StoredPage;
          if (parsed && typeof parsed.id === "string" && typeof parsed.text === "string") {
            const { text: _drop, ...meta } = parsed;
            this.metaById.set(parsed.id, meta);
          }
        } catch {}
      }
    } catch {}
  }

  private writeRecord(rec: StoredPage): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const target = join(this.dir, `${rec.id}.json`);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
    renameSync(tmp, target);
  }

  private loadRecord(id: string): StoredPage | null {
    this.ensureLoaded();
    try {
      const parsed = JSON.parse(readFileSync(join(this.dir, `${id}.json`), "utf8")) as StoredPage;
      return parsed && typeof parsed.text === "string" ? parsed : null;
    } catch {
      return null;
    }
  }

  put(
    value: unknown,
    opts: {
      label?: string;
      sourceEntryId?: string | null;
      sourceCallId?: string | null;
      truncatedUpstream?: boolean;
      pinned?: boolean;
    } = {},
  ): PageMeta {
    this.ensureLoaded();
    const isString = typeof value === "string";
    const text = isString ? value : JSON.stringify(value, null, 2);
    if (typeof text !== "string") {
      throw Object.assign(new Error("page.put(val): value must be a string or JSON-serializable"), {
        code: "UNSERIALIZABLE",
        toolName: "page",
      });
    }
    const id = `p${this.nextSeq++}`;
    const rec: StoredPage = {
      id,
      ref: `@${id}`,
      label: (opts.label ?? (isString ? "text" : "json")).trim().slice(0, 80) || "page",
      createdAt: Date.now(),
      chars: text.length,
      bytes: Buffer.byteLength(text, "utf8"),
      contentType: isString ? "text" : "json",
      sourceEntryId: opts.sourceEntryId ?? null,
      sourceCallId: opts.sourceCallId ?? null,
      ...(opts.truncatedUpstream ? { truncatedUpstream: true } : {}),
      ...(opts.pinned ? { pinned: true } : {}),
      preview: makePreview(text),
      text,
    };
    this.writeRecord(rec);
    const { text: _drop, ...meta } = rec;
    this.metaById.set(id, meta);
    return meta;
  }

  bindSourceEntry(toolCallId: string, entryId: string): void {
    this.ensureLoaded();
    for (const [id, meta] of this.metaById) {
      if (meta.sourceCallId === toolCallId && !meta.sourceEntryId) {
        const rec = this.loadRecord(id);
        if (!rec) continue;
        rec.sourceEntryId = entryId;
        this.writeRecord(rec);
        meta.sourceEntryId = entryId;
      }
    }
  }

  backfillSourceEntriesFromEntries(
    entries: readonly {
      id?: string;
      type?: string;
      details?: unknown;
      message?: { role?: string; toolCallId?: string; details?: Record<string, unknown> };
    }[],
  ): void {
    this.ensureLoaded();
    let hasUnbound = false;
    for (const meta of this.metaById.values()) {
      if (!meta.sourceEntryId) {
        hasUnbound = true;
        break;
      }
    }
    if (!hasUnbound) return;

    const entryByCallId = new Map<string, string>();
    const entryByPageId = new Map<string, string>();
    const indexDetailsPages = (d: unknown, entryId: string): void => {
      if (!d || typeof d !== "object") return;
      const rec = d as Record<string, unknown>;
      if (typeof rec.pageId === "string" && /^@?p\d+$/i.test(rec.pageId)) {
        entryByPageId.set(rec.pageId.replace(/^@/, "").toLowerCase(), entryId);
      }
      if (Array.isArray(rec.pageIds)) {
        for (const raw of rec.pageIds) {
          if (typeof raw === "string" && /^@?p\d+$/i.test(raw)) {
            entryByPageId.set(raw.replace(/^@/, "").toLowerCase(), entryId);
          }
        }
      }
    };
    for (const e of entries) {
      if (!e.id) continue;
      if (e.type === "custom_message") {
        indexDetailsPages(e.details, e.id);
        continue;
      }
      if (e.type !== "message" || e.message?.role !== "toolResult") continue;
      if (typeof e.message.toolCallId === "string" && e.message.toolCallId) {
        entryByCallId.set(e.message.toolCallId, e.id);
      }
      indexDetailsPages(e.message.details, e.id);
    }

    for (const [id, meta] of this.metaById) {
      if (meta.sourceEntryId) continue;
      const resolved =
        entryByPageId.get(id) ?? (meta.sourceCallId ? entryByCallId.get(meta.sourceCallId) : undefined);
      if (!resolved) continue;
      const rec = this.loadRecord(id);
      if (!rec) continue;
      rec.sourceEntryId = resolved;
      this.writeRecord(rec);
      meta.sourceEntryId = resolved;
    }
  }

  pin(
    idOrRef: string,
    pinned = true,
    visibleEntryIds: ReadonlySet<string> | null = null,
    hiddenIds: ReadonlySet<string> = new Set(),
    handedOffPageIds?: ReadonlySet<string>,
    activeCallId?: string | null,
  ): PageMeta {
    const id = normalizePageId(idOrRef);
    const rec = this.loadRecord(id);
    if (!rec) {
      throw Object.assign(new Error(`Page "${idOrRef}" not found in this session`), { code: "ENOENT", toolName: "page" });
    }
    const { text: _initialDrop, ...initialMeta } = rec;
    if (!this.isVisible(initialMeta, visibleEntryIds, hiddenIds, handedOffPageIds, activeCallId)) {
      throw Object.assign(new Error(`Page "${idOrRef}" not found or not visible on this branch`), { code: "ENOENT", toolName: "page" });
    }
    rec.pinned = Boolean(pinned);
    this.writeRecord(rec);
    const { text: _drop, ...meta } = rec;
    this.metaById.set(id, meta);
    return meta;
  }

  private isVisible(
    meta: PageMeta,
    visibleEntryIds: ReadonlySet<string> | null,
    hiddenIds: ReadonlySet<string>,
    handedOffPageIds?: ReadonlySet<string>,
    activeCallId?: string | null,
  ): boolean {
    if (meta.sourceEntryId && hiddenIds.has(meta.sourceEntryId)) return false;
    if (meta.pinned || !visibleEntryIds) return true;
    if (!meta.sourceEntryId) {
      if (meta.sourceCallId && meta.sourceCallId.endsWith(":post")) {
        if (activeCallId && meta.sourceCallId === `${activeCallId}:post`) return true;
        return Boolean(handedOffPageIds?.has(meta.id));
      }
      return true;
    }
    if (handedOffPageIds?.has(meta.id)) return true;
    return visibleEntryIds.has(meta.sourceEntryId);
  }

  read(
    idOrRef: string,
    rawOpts?: PageReadOpts,
    visibleEntryIds: ReadonlySet<string> | null = null,
    hiddenIds: ReadonlySet<string> = new Set(),
    handedOffPageIds?: ReadonlySet<string>,
    activeCallId?: string | null,
  ): PageReadResult {
    if (rawOpts !== undefined) {
      const proto = rawOpts !== null && typeof rawOpts === "object" ? Object.getPrototypeOf(rawOpts) : undefined;
      if (rawOpts === null || typeof rawOpts !== "object" || Array.isArray(rawOpts) || (proto !== Object.prototype && proto !== null)) {
        const got = rawOpts === null ? "null" : Array.isArray(rawOpts) ? "array" : typeof rawOpts;
        throw invalidPageOption(`options must be a plain object (got ${got})`);
      }
      const recOpts = rawOpts as Record<string, unknown>;
      for (const flag of ["json", "lineNumbers", "regex", "literal", "ignoreCase", "caseSensitive"] as const) {
        if (recOpts[flag] !== undefined && typeof recOpts[flag] !== "boolean") {
          throw invalidPageOption(`${flag} must be a boolean (got ${JSON.stringify(recOpts[flag])})`);
        }
      }
    }
    const opts: PageReadOpts = rawOpts ?? {};
    const id = normalizePageId(idOrRef);
    const rec = this.loadRecord(id);
    if (!rec || !this.isVisible(rec, visibleEntryIds, hiddenIds, handedOffPageIds, activeCallId)) {
      throw Object.assign(new Error(`Page "${idOrRef}" not found or not visible on this branch`), {
        code: "ENOENT",
        toolName: "page",
      });
    }
    if (rawOpts === undefined && rec.text.length <= DEFAULT_PAGE_READ_CHARS) {
      let totalLines = 1;
      for (let i = rec.text.indexOf("\n"); i !== -1; i = rec.text.indexOf("\n", i + 1)) totalLines++;
      return {
        id: rec.id, ref: rec.ref, label: rec.label, totalLines, offset: 1, returnedLines: totalLines,
        totalChars: rec.text.length, charOffset: 0, returnedChars: rec.text.length, chars: rec.chars,
        truncated: false, ...(rec.truncatedUpstream ? { truncatedUpstream: true } : {}), text: rec.text,
      };
    }
    const splitParts = rec.text.split(/(\r?\n)/);
    const allLines: string[] = [];
    const lineSeps: string[] = [];
    for (let i = 0; i < splitParts.length; i += 2) {
      allLines.push(splitParts[i]!);
      lineSeps.push(splitParts[i + 1] ?? "");
    }
    const totalLines = allLines.length;

    if (opts.json) {
      const forbidden = (["offset", "limit", "lineNumbers", "charOffset", "maxChars", "grep", "regex", "literal", "ignoreCase", "caseSensitive"] as const)
        .filter((k) => opts[k] !== undefined);
      if (forbidden.length > 0) {
        throw invalidPageOption(`json: true parses the whole page and cannot be combined with ${forbidden.join(", ")}`);
      }
      try {
        return {
          id: rec.id, ref: rec.ref, label: rec.label, totalLines, chars: rec.chars, truncated: false,
          ...(rec.truncatedUpstream ? { truncatedUpstream: true } : {}),
          json: JSON.parse(rec.text),
        };
      } catch (err) {
        throw Object.assign(new Error(`Page "${rec.ref}" is not valid JSON: ${err instanceof Error ? err.message : String(err)}`), {
          code: "INVALID_JSON",
          toolName: "page",
        });
      }
    }

    if (opts.grep !== undefined) {
      if (typeof opts.grep !== "string" || opts.grep.length === 0) {
        throw invalidPageOption("grep must be a non-empty string");
      }
      const forbidden = (["offset", "limit", "charOffset", "maxChars", "lineNumbers"] as const)
        .filter((k) => opts[k] !== undefined);
      if (forbidden.length > 0) {
        throw invalidPageOption(`grep mode cannot be combined with ${forbidden.join(", ")}`);
      }
      if (opts.literal !== undefined && opts.regex !== undefined && Boolean(opts.literal) === Boolean(opts.regex)) {
        throw invalidPageOption(`conflicting options literal=${Boolean(opts.literal)} and regex=${Boolean(opts.regex)}`);
      }
      if (opts.ignoreCase !== undefined && opts.caseSensitive !== undefined && Boolean(opts.ignoreCase) === Boolean(opts.caseSensitive)) {
        throw invalidPageOption(`conflicting options ignoreCase=${Boolean(opts.ignoreCase)} and caseSensitive=${Boolean(opts.caseSensitive)}`);
      }
      const useRegex = opts.regex !== undefined ? Boolean(opts.regex) : (opts.literal !== undefined ? !Boolean(opts.literal) : false);
      const ignoreCase = opts.ignoreCase !== undefined ? Boolean(opts.ignoreCase) : (opts.caseSensitive !== undefined ? !Boolean(opts.caseSensitive) : true);
      let matcher: RegExp | null = null;
      if (useRegex) {
        if (opts.grep.length > MAX_GREP_REGEX_LENGTH) {
          throw Object.assign(new Error(`page(): regex exceeds max length (${MAX_GREP_REGEX_LENGTH} chars)`), {
            code: "INVALID_REGEX",
            toolName: "page",
          });
        }
        if (hasNestedQuantifier(opts.grep)) {
          throw Object.assign(new Error(`page(): unsafe nested quantifier in regex ${JSON.stringify(opts.grep)}`), {
            code: "INVALID_REGEX",
            toolName: "page",
          });
        }
        try {
          matcher = new RegExp(opts.grep, ignoreCase ? "i" : "");
        } catch (err) {
          throw Object.assign(new Error(`page(): invalid regex ${JSON.stringify(opts.grep)}: ${err instanceof Error ? err.message : String(err)}`), {
            code: "INVALID_REGEX",
            toolName: "page",
          });
        }
      }
      const needle = ignoreCase ? opts.grep.toLowerCase() : opts.grep;
      const maxGrepBytes = this.maxGrepBytes;
      const grepHintText = `Results hit the ${Math.round(maxGrepBytes / (1024 * 1024)) || 1} MiB physical JS payload ceiling. Narrow the grep pattern via (await page("${rec.id}", { grep: "..." })).matches.`;
      const baseFields = {
        id: rec.id,
        ref: rec.ref,
        label: rec.label,
        totalLines,
        chars: rec.chars,
        ...(rec.truncatedUpstream ? { truncatedUpstream: true } : {}),
      };
      const untruncatedBaseBytes = Buffer.byteLength(
        JSON.stringify({ ...baseFields, truncated: false, matches: [] }),
        "utf8",
      );
      const truncatedBaseBytes = Buffer.byteLength(
        JSON.stringify({ ...baseFields, truncated: true, hint: grepHintText, matches: [] }),
        "utf8",
      );
      const matches: Array<{ line: number; text: string }> = [];
      const entryByteSizes: number[] = [];
      let itemsBytes = 0;
      let truncated = false;
      for (let i = 0; i < allLines.length; i++) {
        const l = allLines[i]!;
        const hit = matcher ? matcher.test(l) : (ignoreCase ? l.toLowerCase().includes(needle) : l.includes(needle));
        if (!hit) continue;
        const entry = { line: i + 1, text: l };
        const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
        const nextItemsBytes = itemsBytes + (matches.length > 0 ? 1 : 0) + entryBytes;
        if (untruncatedBaseBytes + nextItemsBytes > maxGrepBytes) {
          truncated = true;
          break;
        }
        matches.push(entry);
        entryByteSizes.push(entryBytes);
        itemsBytes = nextItemsBytes;
      }
      if (truncated) {
        while (matches.length > 0 && truncatedBaseBytes + itemsBytes > maxGrepBytes) {
          const poppedBytes = entryByteSizes.pop()!;
          matches.pop();
          itemsBytes -= poppedBytes + (matches.length > 0 ? 1 : 0);
        }
      }
      return {
        ...baseFields,
        truncated,
        ...(truncated ? { hint: grepHintText } : {}),
        matches,
      };
    }

    const searchOnly = (["regex", "literal", "ignoreCase", "caseSensitive"] as const)
      .filter((k) => opts[k] !== undefined);
    if (searchOnly.length > 0) {
      throw invalidPageOption(`${searchOnly.join(", ")} require grep`);
    }

    const offset = opts.offset !== undefined
      ? assertPageInt(opts.offset, "offset", 1, undefined, "offset is 1-based line number (use charOffset >= 0 for characters)")
      : 1;
    const rawLimit = opts.limit !== undefined
      ? assertPageInt(opts.limit, "limit", 0)
      : undefined;
    const limit = rawLimit !== undefined && rawLimit > 0 ? rawLimit : undefined;
    const charOffset = opts.charOffset !== undefined
      ? assertPageInt(opts.charOffset, "charOffset", 0)
      : 0;
    const effectiveMaxChars = opts.maxChars !== undefined
      ? assertPageInt(opts.maxChars, "maxChars", 0)
      : DEFAULT_PAGE_READ_CHARS;

    const startIdx = offset - 1;
    const sliced = limit !== undefined ? allLines.slice(startIdx, startIdx + limit) : allLines.slice(startIdx);
    const formattedLines = opts.lineNumbers
      ? sliced.map((l, i) => `${offset + i}: ${l}`)
      : sliced;
    let lineSlicedText = "";
    for (let i = 0; i < formattedLines.length; i++) {
      lineSlicedText += formattedLines[i]!;
      if (i + 1 < formattedLines.length) {
        lineSlicedText += lineSeps[startIdx + i] || "\n";
      }
    }
    const totalChars = lineSlicedText.length;
    const lineTruncated = limit !== undefined && startIdx + sliced.length < totalLines;
    const afterSliceLines = Math.max(0, totalLines - (startIdx + sliced.length));
    let afterSliceChars = 0;
    if (afterSliceLines > 0) {
      const prevSep = lineSeps[startIdx + sliced.length - 1] ?? "\n";
      afterSliceChars += prevSep.length;
      for (let i = startIdx + sliced.length; i < totalLines; i++) {
        afterSliceChars += allLines[i]!.length + (opts.lineNumbers ? String(i + 1).length + 2 : 0);
        if (i + 1 < totalLines) afterSliceChars += (lineSeps[i] ?? "\n").length;
      }
    }
    const windowLineEnds: number[] = [];
    {
      let pos = 0;
      for (let i = 0; i < formattedLines.length; i++) {
        const end = pos + formattedLines[i]!.length;
        windowLineEnds.push(end);
        pos = end + (i + 1 < formattedLines.length ? (lineSeps[startIdx + i] || "\n").length : 0);
      }
    }
    const lnOpt = opts.lineNumbers ? { lineNumbers: true } : {};
    const limitOpt = limit !== undefined ? { limit } : rawLimit === 0 ? { limit: 0 } : {};

    const buildTextHint = (returnedLen: number, isCharTrunc: boolean, nextObj: PageReadNext): string => {
      const deliveredEnd = charOffset + returnedLen;
      let unfinishedWindowLines = 0;
      for (let i = 0; i < windowLineEnds.length; i++) {
        if (windowLineEnds[i]! > deliveredEnd) unfinishedWindowLines++;
      }
      const remainingLines = unfinishedWindowLines + afterSliceLines;
      const sliceRemainingChars = Math.max(0, totalChars - deliveredEnd);
      const totalRemainingChars = sliceRemainingChars + afterSliceChars;
      const slicePages = isCharTrunc
        ? (effectiveMaxChars > 0 ? Math.ceil(sliceRemainingChars / effectiveMaxChars) : 1)
        : 0;
      const linePages = lineTruncated && limit !== undefined
        ? Math.max(Math.ceil(afterSliceLines / limit), effectiveMaxChars > 0 ? Math.ceil(afterSliceChars / effectiveMaxChars) : 0)
        : 0;
      const estPages = Math.max(1, slicePages + linePages);
      const remParts: string[] = [];
      if (remainingLines > 0) remParts.push(`${remainingLines} ${remainingLines === 1 ? "line" : "lines"}`);
      remParts.push(`${totalRemainingChars} chars`);
      const nextArgs: string[] = [`offset: ${nextObj.offset}`];
      if (nextObj.limit !== undefined) nextArgs.push(`limit: ${nextObj.limit}`);
      if (nextObj.charOffset !== undefined) nextArgs.push(`charOffset: ${nextObj.charOffset}`);
      if (opts.maxChars !== undefined) nextArgs.push(`maxChars: ${opts.maxChars}`);
      if (nextObj.lineNumbers) nextArgs.push("lineNumbers: true");
      return `Truncated; remaining: ${remParts.join(", ")} (~${estPages} ${estPages === 1 ? "page" : "pages"} left). Next: await page("${rec.id}", { ${nextArgs.join(", ")} }).`;
    };

    let text = effectiveMaxChars > 0
      ? lineSlicedText.slice(charOffset, charOffset + effectiveMaxChars)
      : lineSlicedText.slice(charOffset);
    let charTruncated = charOffset + text.length < totalChars;
    let truncated = charTruncated || lineTruncated;
    let next: PageReadNext | undefined = charTruncated
      ? { offset, ...limitOpt, charOffset: charOffset + text.length, ...lnOpt }
      : lineTruncated
        ? { offset: offset + sliced.length, limit: limit!, ...lnOpt }
        : undefined;
    let hint: string | undefined = truncated && next ? buildTextHint(text.length, charTruncated, next) : undefined;

    if (effectiveMaxChars > 0) {
      for (let pass = 0; pass < 4; pass++) {
        if (!hint || text.length + hint.length <= effectiveMaxChars) break;
        const reservedBudget = effectiveMaxChars - hint.length;
        if (reservedBudget < 1) break;
        const candText = lineSlicedText.slice(charOffset, charOffset + reservedBudget);
        if (candText.length === 0) break;
        const candCharTrunc = charOffset + candText.length < totalChars;
        const candTrunc = candCharTrunc || lineTruncated;
        const candNext: PageReadNext | undefined = candCharTrunc
          ? { offset, ...limitOpt, charOffset: charOffset + candText.length, ...lnOpt }
          : lineTruncated
            ? { offset: offset + sliced.length, limit: limit!, ...lnOpt }
            : undefined;
        const candHint = candTrunc && candNext ? buildTextHint(candText.length, candCharTrunc, candNext) : undefined;
        if (candHint && candText.length + candHint.length > effectiveMaxChars && effectiveMaxChars - candHint.length < 1) {
          break;
        }
        text = candText;
        charTruncated = candCharTrunc;
        truncated = candTrunc;
        next = candNext;
        hint = candHint;
      }
    }

    return {
      id: rec.id,
      ref: rec.ref,
      label: rec.label,
      totalLines,
      offset,
      returnedLines: sliced.length,
      totalChars,
      charOffset,
      returnedChars: text.length,
      chars: rec.chars,
      truncated,
      ...(next ? { next } : {}),
      ...(hint ? { hint } : {}),
      ...(rec.truncatedUpstream ? { truncatedUpstream: true } : {}),
      text,
    };
  }

  list(visibleEntryIds: ReadonlySet<string> | null = null, hiddenIds: ReadonlySet<string> = new Set(), handedOffPageIds?: ReadonlySet<string>, activeCallId?: string | null): PageMeta[] {
    this.ensureLoaded();
    return [...this.metaById.values()]
      .filter((m) => this.isVisible(m, visibleEntryIds, hiddenIds, handedOffPageIds, activeCallId))
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.createdAt - a.createdAt);
  }

  formatActivePagesBlock(
    visibleEntryIds: ReadonlySet<string> | null,
    hiddenIds: ReadonlySet<string>,
    limit = 10,
    handedOffPageIds?: ReadonlySet<string>,
  ): string | null {
    const items = this.list(visibleEntryIds, hiddenIds, handedOffPageIds).slice(0, Math.max(1, limit));
    if (items.length === 0) return null;
    const lines = ["<active_pages>"];
    for (const m of items) {
      const flags = [m.pinned ? "pinned" : "", m.truncatedUpstream ? "partial-upstream" : ""].filter(Boolean).join(",");
      lines.push(`- ${m.ref} [${m.label}${flags ? ` · ${flags}` : ""}] (${m.chars} chars): ${m.preview}`);
    }
    lines.push('Read text via (await page("p1")).text (up to 1 MiB; filter before returning), JSON via (await page("p1", {json:true})).json, or search via (await page("p1", {grep:"..."})).matches. Replace "p1" with the page ID; see help("page") to slice or continue.');
    lines.push("</active_pages>");
    return lines.join("\n");
  }
}