/**
 * Ergonomic sandbox display helpers (`preview`, `table`, `diff`) exposed inside
 * the codemode cell (SPEC §4.3). Pure functions with zero Pi/runtime coupling.
 */

const MAX_PREVIEW_KEY_CHARS = 80;
const MAX_PREVIEW_TOTAL_CHARS = 16_000;
const MAX_TABLE_COLUMNS = 20;
const MAX_TABLE_ROWS = 500;
const MAX_TABLE_CELL_CHARS = 500;
const MAX_TABLE_TOTAL_CHARS = 32_000;
const MAX_DIFF_LINES = 400;
const MAX_DIFF_TOTAL_CHARS = 32_000;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function safeSlice(text: string, maxLen: number): string {
  let cut = Math.max(0, Math.min(text.length, maxLen));
  if (cut > 0 && cut < text.length) {
    const hi = text.charCodeAt(cut - 1);
    const lo = text.charCodeAt(cut);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) cut--;
  }
  return text.slice(0, cut);
}

function capTotalChars(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const omitted = text.length - limit;
  return `${safeSlice(text, Math.max(0, limit - 32))}… (${omitted} chars truncated)`;
}

export interface PreviewOptions {
  maxDepth?: number;
  maxItems?: number;
  maxStringChars?: number;
  maxTotalChars?: number;
}

export function formatPreview(value: unknown, opts: PreviewOptions = {}): string {
  const maxDepth = clampInt(opts.maxDepth, 3, 0, 12);
  const maxItems = clampInt(opts.maxItems, 20, 0, 200);
  const maxStr = clampInt(opts.maxStringChars, 200, 1, 4000);
  const maxTotal = clampInt(opts.maxTotalChars, MAX_PREVIEW_TOTAL_CHARS, 64, 64_000);

  const active = new Set<object>();
  let budgetRemaining = maxTotal;

  const consume = (chunk: string): string => {
    budgetRemaining -= chunk.length;
    return chunk;
  };

  const renderKey = (k: string): string =>
    k.length <= MAX_PREVIEW_KEY_CHARS ? k : `${safeSlice(k, MAX_PREVIEW_KEY_CHARS - 1)}…`;
  const joinPreviewBlock = (open: string, close: string, items: string[], depth: number, spaceInside: boolean): string => {
    if (items.length === 0) return `${open}${close}`;
    const inline = spaceInside ? `${open} ${items.join(", ")} ${close}` : `${open}${items.join(", ")}${close}`;
    const hasMultiline = items.some((s) => s.includes("\n"));
    if (!hasMultiline && inline.length <= 80) return inline;
    const pad = "  ".repeat(depth + 1);
    const closePad = "  ".repeat(depth);
    return `${open}\n${items.map((it) => `${pad}${it}`).join(",\n")}\n${closePad}${close}`;
  };

  const render = (v: unknown, depth: number): string => {
    if (budgetRemaining <= 0) return "…";
    if (v === null) return consume("null");
    if (v === undefined) return consume("undefined");
    if (typeof v === "string") {
      const strLimit = depth === 0 && opts.maxStringChars === undefined ? Math.max(maxStr, 800) : maxStr;
      if (v.length <= strLimit) return consume(JSON.stringify(v));
      let cut = strLimit;
      if (cut > 0) {
        const hi = v.charCodeAt(cut - 1);
        const lo = v.charCodeAt(cut);
        if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) cut--;
      }
      return consume(`${JSON.stringify(v.slice(0, cut))}… (${v.length} chars)`);
    }
    if (typeof v === "bigint") return consume(`${v}n`);
    if (typeof v === "number" || typeof v === "boolean" || typeof v === "symbol") {
      return consume(String(v));
    }
    const safeThrown = (err: unknown): string => {
      let detail = "";
      try {
        if (err && typeof err === "object") {
          const msg = (err as { message?: unknown }).message;
          if (typeof msg === "string" && msg) detail = msg;
        }
      } catch {}
      if (!detail) {
        try {
          detail = String(err);
        } catch {
          detail = "unprintable error";
        }
      }
      if (detail.length > 160) detail = `${detail.slice(0, 159)}…`;
      return consume(`[Thrown: ${detail}]`);
    };
    if (typeof v === "function") {
      let fnName = "";
      try {
        const rn = v.name;
        fnName = typeof rn === "string" ? rn : "";
      } catch {}
      return consume(fnName ? `[Function: ${fnName}]` : "[Function (anonymous)]");
    }
    if (typeof v === "object") {
      try {
        const ts = Date.prototype.getTime.call(v);
        return consume(Number.isNaN(ts) ? "Invalid Date" : `Date(${Date.prototype.toISOString.call(v)})`);
      } catch {}
      try {
        const src = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")?.get?.call(v);
        const flg = Object.getOwnPropertyDescriptor(RegExp.prototype, "flags")?.get?.call(v);
        if (typeof src === "string" && typeof flg === "string") return consume(`/${src}/${flg}`);
      } catch {}
      if (active.has(v)) return consume("[Circular]");
      active.add(v);
      try {
        let isErr = false;
        try { isErr = v instanceof Error; } catch {}
        if (isErr) {
          let eName = "Error";
          let eMsg = "";
          let hasMsgErr = false;
          let msgErr: unknown = null;
          try {
            const rn = (v as Error).name;
            if (typeof rn === "string" && rn) eName = rn;
          } catch (err) {
            hasMsgErr = true;
            msgErr = err;
          }
          try {
            const rm = (v as Error).message;
            if (typeof rm === "string") eMsg = rm;
          } catch (err) {
            hasMsgErr = true;
            msgErr = err;
          }
          const header = hasMsgErr ? `${eName}: ${safeThrown(msgErr)}` : `${eName}${eMsg ? `: ${eMsg}` : ""}`;
          let extraKeys: string[];
          try {
            extraKeys = Object.keys(v).filter((k) => k !== "name" && k !== "message" && k !== "stack");
          } catch (err) {
            return `${consume(header)} ${safeThrown(err)}`;
          }
          if (extraKeys.length === 0 || depth >= maxDepth) return consume(header);
          const shown: string[] = [];
          const limit = Math.min(extraKeys.length, maxItems);
          for (let i = 0; i < limit; i++) {
            const k = extraKeys[i]!;
            let propVal: unknown;
            try {
              propVal = (v as unknown as Record<string, unknown>)[k];
            } catch (err) {
              shown.push(`${consume(renderKey(k))}: ${safeThrown(err)}`);
              continue;
            }
            shown.push(`${consume(renderKey(k))}: ${render(propVal, depth + 1)}`);
          }
          if (extraKeys.length > maxItems) shown.push(`… +${extraKeys.length - maxItems} keys`);
          return `${consume(header)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
        }
        if (ArrayBuffer.isView(v)) {
          try {
            const dvLen = Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")?.get?.call(v);
            if (typeof dvLen === "number") return consume(`DataView(${dvLen})`);
          } catch {}
          let name = "TypedArray";
          try { name = v.constructor?.name || "TypedArray"; } catch {}
          const taProto = Object.getPrototypeOf(Uint8Array.prototype);
          const taLenGet = taProto ? Object.getOwnPropertyDescriptor(taProto, "length")?.get : undefined;
          let len = 0;
          try { len = taLenGet ? Number(taLenGet.call(v)) : (v as unknown as { length: number }).length; } catch {}
          if (depth >= maxDepth) return consume(`${name}(${len})`);
          const shown: string[] = [];
          const limit = Math.min(len, maxItems);
          for (let i = 0; i < limit; i++) {
            if (budgetRemaining <= 0) {
              shown.push(`… +${len - i} more`);
              return `${consume(`${name}(${len})`)} ${joinPreviewBlock("[", "]", shown, depth, false)}`;
            }
            try {
              const item = (v as unknown as ArrayLike<number | bigint>)[i]!;
              shown.push(consume(typeof item === "bigint" ? `${item}n` : String(item)));
            } catch (err) {
              shown.push(safeThrown(err));
            }
          }
          if (len > maxItems) shown.push(`… +${len - maxItems} more`);
          return `${consume(`${name}(${len})`)} ${joinPreviewBlock("[", "]", shown, depth, false)}`;
        }
        let mapSize = -1;
        try {
          const sz = Object.getOwnPropertyDescriptor(Map.prototype, "size")?.get?.call(v);
          if (typeof sz === "number") mapSize = sz;
        } catch {}
        if (mapSize >= 0) {
          if (depth >= maxDepth) return consume(`Map(${mapSize})`);
          const shown: string[] = [];
          let i = 0;
          try {
            for (const [mk, mv] of Map.prototype.entries.call(v)) {
              if (i >= maxItems || budgetRemaining <= 0) {
                shown.push(`… +${mapSize - i} more`);
                return `${consume(`Map(${mapSize})`)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
              }
              shown.push(`${render(mk, depth + 1)} => ${render(mv, depth + 1)}`);
              i++;
            }
          } catch (err) {
            shown.push(safeThrown(err));
          }
          return `${consume(`Map(${mapSize})`)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
        }
        let setSize = -1;
        try {
          const sz = Object.getOwnPropertyDescriptor(Set.prototype, "size")?.get?.call(v);
          if (typeof sz === "number") setSize = sz;
        } catch {}
        if (setSize >= 0) {
          if (depth >= maxDepth) return consume(`Set(${setSize})`);
          const shown: string[] = [];
          let i = 0;
          try {
            for (const sv of Set.prototype.values.call(v)) {
              if (i >= maxItems || budgetRemaining <= 0) {
                shown.push(`… +${setSize - i} more`);
                return `${consume(`Set(${setSize})`)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
              }
              shown.push(render(sv, depth + 1));
              i++;
            }
          } catch (err) {
            shown.push(safeThrown(err));
          }
          return `${consume(`Set(${setSize})`)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
        }
        let isArr = false;
        try { isArr = Array.isArray(v); } catch {}
        if (isArr) {
          let arrLen = 0;
          try {
            const rawLen = (v as unknown[]).length;
            arrLen = typeof rawLen === "number" && Number.isFinite(rawLen) && rawLen >= 0 ? Math.trunc(rawLen) : 0;
          } catch (err) { return safeThrown(err); }
          if (depth >= maxDepth) return consume(`Array(${arrLen})`);
          const shown: string[] = [];
          const limit = Math.min(arrLen, maxItems);
          for (let i = 0; i < limit; i++) {
            if (budgetRemaining <= 0) {
              shown.push(`… +${arrLen - i} more`);
              return joinPreviewBlock("[", "]", shown, depth, false);
            }
            let elem: unknown;
            try {
              elem = (v as unknown[])[i];
            } catch (err) {
              shown.push(safeThrown(err));
              continue;
            }
            shown.push(render(elem, depth + 1));
          }
          if (arrLen > maxItems) shown.push(`… +${arrLen - maxItems} more`);
          return joinPreviewBlock("[", "]", shown, depth, false);
        }
        let keys: string[];
        try {
          keys = Object.keys(v);
        } catch (err) {
          return safeThrown(err);
        }
        if (depth >= maxDepth) return consume(`Object(${keys.length} keys)`);
        const shown: string[] = [];
        const limit = Math.min(keys.length, maxItems);
        for (let i = 0; i < limit; i++) {
          if (budgetRemaining <= 0) {
            shown.push(`… +${keys.length - i} keys`);
            return joinPreviewBlock("{", "}", shown, depth, true);
          }
          const k = keys[i]!;
          let val: unknown;
          try {
            val = (v as Record<string, unknown>)[k];
          } catch (err) {
            shown.push(`${consume(renderKey(k))}: ${safeThrown(err)}`);
            continue;
          }
          shown.push(`${consume(renderKey(k))}: ${render(val, depth + 1)}`);
        }
        if (keys.length > maxItems) shown.push(`… +${keys.length - maxItems} keys`);
        return joinPreviewBlock("{", "}", shown, depth, true);
      } finally {
        active.delete(v);
      }
    }
    return consume(String(v));
  };

  return capTotalChars(render(value, 0), maxTotal);
}

export interface TableOptions {
  columns?: string[];
  maxRows?: number;
  maxCellChars?: number;
  maxColWidth?: number;
  maxColumns?: number;
  maxTotalChars?: number;
}

function escapeTablePipes(text: string): string {
  if (!text.includes("|")) return text;
  const plain = (s: string) => s.replace(/(\\*)\|/g, (_, slashes: string) => `${slashes}${slashes}\\|`);
  if (!text.includes("`")) return plain(text);
  const fences = [...text.matchAll(/`+/g)];
  let out = "", offset = 0;
  for (let i = 0; i < fences.length; i++) {
    const open = fences[i]!, start = open.index!, fence = open[0];
    if ((text.slice(offset, start).match(/\\+$/)?.[0].length ?? 0) % 2) continue;
    const close = fences.findIndex((m, n) => n > i && m[0] === fence);
    if (close === -1) continue;
    const end = fences[close]!.index!;
    const body = text.slice(start + fence.length, end);
    out += plain(text.slice(offset, start));
    // Only re-serialize split spans. A span with an odd run cannot be all spaces,
    // so Markdown removes one guard space from each end if both are present.
    const content = body.startsWith(" ") && body.endsWith(" ") ? body.slice(1, -1) : body;
    const fragments: string[] = [];
    let from = 0;
    // GFM consumes one backslash before each escaped pipe. Split odd runs
    // from their pipe so the table escape does not become part of the run.
    for (const match of content.matchAll(/(?<!\\)(?:\\\\)*\\\|/g)) {
      const pipe = match.index! + match[0].length - 1;
      fragments.push(content.slice(from, pipe));
      from = pipe;
    }
    if (fragments.length === 0) {
      out += fence + body.replaceAll("|", "\\|") + fence;
    } else {
      fragments.push(content.slice(from));
      out += fragments.map((fragment) => {
        // Each fragment starts with a pipe or ends with a backslash. It needs
        // guards only where literal backticks would merge with the fence.
        const pad = fragment.startsWith("`") || fragment.endsWith("`") ? " " : "";
        return fence + pad + fragment.replaceAll("|", "\\|") + pad + fence;
      }).join("<!-- -->");
    }
    offset = end + fence.length;
    i = close;
  }
  return out + plain(text.slice(offset));
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Only nonspacing/enclosing marks (Mn/Me) and format chars (Cf) are zero-width; spacing combining marks (Mc) occupy 1 column.
const ZERO_WIDTH_CLUSTER_RE = /^[\p{Mn}\p{Me}\p{Cf}\u200B-\u200F\uFEFF]+$/u;
const ZERO_WIDTH_CHAR_RE = /^[\p{Mn}\p{Me}\p{Cf}\u200B-\u200F\uFEFF]$/u;
const WIDE_EMOJI_CLUSTER_RE = /\p{Emoji_Presentation}|\uFE0F|\u200D|\p{Regional_Indicator}{2}|\u20E3/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1b000 && cp <= 0x1b0ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function displayWidth(text: string): number {
  let width = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    if (ZERO_WIDTH_CLUSTER_RE.test(segment)) continue;
    if ((EXTENDED_PICTOGRAPHIC_RE.test(segment) || /[0-9#*]\uFE0F?\u20E3/.test(segment) || /\p{Regional_Indicator}{2}/u.test(segment)) && WIDE_EMOJI_CLUSTER_RE.test(segment)) {
      width += 2;
      continue;
    }
    for (const ch of segment) {
      if (ZERO_WIDTH_CHAR_RE.test(ch)) continue;
      width += isWideCodePoint(ch.codePointAt(0)!) ? 2 : 1;
    }
  }
  return width;
}

function padDisplayEnd(text: string, targetWidth: number): string {
  const pad = targetWidth - displayWidth(text);
  return pad > 0 ? `${text}${" ".repeat(pad)}` : text;
}

export function formatTable(rows: unknown, opts: TableOptions = {}): string {
  if (!Array.isArray(rows) || rows.length === 0) {
    return "(empty table)";
  }
  const maxRows = clampInt(opts.maxRows, 50, 1, MAX_TABLE_ROWS);
  const maxCols = clampInt(opts.maxColumns, MAX_TABLE_COLUMNS, 1, 100);
  const maxTotal = clampInt(opts.maxTotalChars, MAX_TABLE_TOTAL_CHARS, 128, 128_000);
  const sliced = rows.slice(0, maxRows);

  const allCols =
    opts.columns ??
    Array.from(
      new Set(
        sliced.flatMap((r) => (r && typeof r === "object" && !Array.isArray(r) ? Object.keys(r) : ["value"])),
      ),
    );
  if (allCols.length === 0) return "(empty table)";
  const omittedCols = Math.max(0, allCols.length - maxCols);
  const cols = allCols.slice(0, maxCols);
  const defaultCellChars = cols.length <= 3 ? 100 : 60;
  const maxCell = clampInt(opts.maxCellChars ?? opts.maxColWidth, defaultCellChars, 4, MAX_TABLE_CELL_CHARS);

  const cellText = (v: unknown): string => {
    let raw: string;
    if (v === undefined || v === null) {
      raw = "";
    } else if (typeof v === "string") {
      raw = v;
    } else {
      try {
        raw = JSON.stringify(v) ?? String(v);
      } catch {
        raw = String(v);
      }
    }
    const single = raw.replace(/\r\n|\r|\n/g, " ").replace(/\0/g, "\\0");
    const clipped = single.length > maxCell ? `${safeSlice(single, maxCell - 1)}…` : single;
    return escapeTablePipes(clipped);
  };

  const headers = cols.map((c) => cellText(c));
  const matrix: string[][] = [
    headers,
    ...sliced.map((row) =>
      cols.map((c) => {
        if (row && typeof row === "object" && !Array.isArray(row)) {
          return Object.hasOwn(row, c) ? cellText((row as Record<string, unknown>)[c]) : "";
        }
        return c === "value" ? cellText(row) : "";
      }),
    ),
  ];

  const widths = cols.map((_, ci) => Math.max(...matrix.map((r) => displayWidth(r[ci]!)), 3));
  const fmtRow = (r: string[]) => `| ${r.map((cell, ci) => padDisplayEnd(cell, widths[ci]!)).join(" | ")} |`;
  const sep = `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`;

  const lines = [fmtRow(matrix[0]!), sep, ...matrix.slice(1).map(fmtRow)];
  if (omittedCols > 0) {
    lines.push(`… (${omittedCols} more columns omitted)`);
  }
  if (rows.length > maxRows) {
    lines.push(`… (${rows.length - maxRows} more rows omitted)`);
  }
  return capTotalChars(lines.join("\n"), maxTotal);
}

export interface DiffOptions {
  context?: number;
  labelA?: string;
  labelB?: string;
  maxLines?: number;
  maxTotalChars?: number;
  showFormat?: boolean;
  patch?: boolean;
}

/**
 * Compact unified line diff for sandbox inspection (`diff(a, b)`).
 */
type DiffLineEnding = "LF" | "CRLF" | "CR" | "mixed" | "none";

function detectLineEnding(text: string): DiffLineEnding {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (ch === 10) {
      lf++;
    }
  }
  const kinds = (crlf > 0 ? 1 : 0) + (lf > 0 ? 1 : 0) + (cr > 0 ? 1 : 0);
  if (kinds === 0) return "none";
  if (kinds > 1) return "mixed";
  if (crlf > 0) return "CRLF";
  if (lf > 0) return "LF";
  return "CR";
}

function splitDiffLines(text: string): { lines: string[]; trailingNewline: boolean; hasBom: boolean; lineEndings: DiffLineEnding } {
  const hasBom = text.startsWith("\uFEFF");
  const withoutBom = hasBom ? text.slice(1) : text;
  const lineEndings = detectLineEnding(withoutBom);
  if (withoutBom.length === 0) return { lines: [], trailingNewline: false, hasBom, lineEndings };
  const trailingNewline = /(?:\r\n|\n|\r)$/.test(withoutBom);
  const body = trailingNewline ? withoutBom.replace(/(?:\r\n|\n|\r)$/, "") : withoutBom;
  return { lines: body.split(/\r\n|\n|\r/), trailingNewline, hasBom, lineEndings };
}

function splitPatchLines(text: string): { lines: string[]; trailingNewline: boolean } {
  // Git splits at LF; retain it in the comparison so an unterminated line
  // cannot match a terminated line, even when both files lack a final LF.
  return { lines: text.match(/[^\n]*\n|[^\n]+$/g) ?? [], trailingNewline: text.endsWith("\n") };
}

export function formatUnifiedDiff(a: string, b: string, opts: DiffOptions = {}): string {
  const labelA = opts.labelA ?? "a";
  const labelB = opts.labelB ?? "b";
  // Context-free interior hunks require git apply --unidiff-zero.
  const ctx = clampInt(opts.context, 3, opts.patch ? 1 : 0, 50);
  const maxLines = clampInt(opts.maxLines, MAX_DIFF_LINES, 10, 4000);
  const maxTotal = clampInt(opts.maxTotalChars, MAX_DIFF_TOTAL_CHARS, 128, 128_000);
  const formatNotes: string[] = [];
  if (opts.patch) {
    if (a === b) return "";
    if ([labelA, labelB].some((label) => !label.trim() || /[\0\r\n\t]/.test(label))) {
      throw Object.assign(
        new TypeError("Patch labels must be non-empty and cannot contain NUL, CR, LF or tab."),
        { code: "INVALID_OPTION", toolName: "diff" },
      );
    }
    if ((labelA === "/dev/null" && a !== "") || (labelB === "/dev/null" && b !== "")) {
      throw new Error("A /dev/null patch label requires empty content on that side.");
    }
  }

  // Reject oversized inputs BEFORE splitting into per-line arrays to prevent OOM on huge or newline-dense inputs.
  const MAX_DIFF_INPUT_BYTES = 8 * 1024 * 1024;
  const MAX_DIFF_INPUT_LINES = 100_000;
  const exceedsBytes =
    a.length + b.length > MAX_DIFF_INPUT_BYTES ||
    Buffer.byteLength(a, "utf8") + Buffer.byteLength(b, "utf8") > MAX_DIFF_INPUT_BYTES;
  if (exceedsBytes) {
    if (opts.patch) {
      throw Object.assign(
        new Error(`Diff inputs exceed ${MAX_DIFF_INPUT_BYTES} bytes; split the diff or run git diff via $.`),
        { code: "DIFF_TOO_LARGE", toolName: "diff" },
      );
    }
    return capTotalChars(
      [`--- ${labelA}`, `+++ ${labelB}`, `… (inputs exceed ${MAX_DIFF_INPUT_BYTES} bytes; run git diff via $ for large diffs)`].join("\n"),
      maxTotal,
    );
  }

  // Zero-allocation line-break count (handles LF, CRLF, and bare CR) before any per-line array split.
  const exceedsNewlines = (() => {
    let total = 0;
    for (const s of [a, b]) {
      const len = s.length;
      const startIdx = !opts.patch && len > 0 && s.charCodeAt(0) === 0xfeff ? 1 : 0;
      if (len <= startIdx) continue;
      const lastCode = s.charCodeAt(len - 1);
      // Display mode treats trailing \r or \n as ending the final line; patch mode splits on \n only.
      const endsWithBreak = opts.patch ? lastCode === 10 : lastCode === 10 || lastCode === 13;
      if (!endsWithBreak) total += 1;
      for (let i = startIdx; i < len; i++) {
        const ch = s.charCodeAt(i);
        if (ch === 10) {
          total += 1;
          if (total > MAX_DIFF_INPUT_LINES) return true;
        } else if (!opts.patch && ch === 13) {
          // Count bare CR (skip CR immediately followed by LF, which is counted at the LF).
          if (i + 1 >= len || s.charCodeAt(i + 1) !== 10) {
            total += 1;
            if (total > MAX_DIFF_INPUT_LINES) return true;
          }
        }
      }
      if (total > MAX_DIFF_INPUT_LINES) return true;
    }
    return false;
  })();
  if (exceedsNewlines) {
    if (opts.patch) {
      throw Object.assign(
        new Error(`Diff inputs exceed ${MAX_DIFF_INPUT_LINES} lines; split the diff or run git diff via $.`),
        { code: "DIFF_TOO_LARGE", toolName: "diff" },
      );
    }
    return capTotalChars(
      [`--- ${labelA}`, `+++ ${labelB}`, `… (inputs exceed ${MAX_DIFF_INPUT_LINES} lines; run git diff via $ for large diffs)`].join("\n"),
      maxTotal,
    );
  }

  let splitA: ReturnType<typeof splitPatchLines>;
  let splitB: ReturnType<typeof splitPatchLines>;
  if (opts.patch) {
    splitA = splitPatchLines(a);
    splitB = splitPatchLines(b);
  } else {
    const displayA = splitDiffLines(a);
    const displayB = splitDiffLines(b);
    splitA = displayA;
    splitB = displayB;
    if (displayA.hasBom !== displayB.hasBom) {
      formatNotes.push(displayB.hasBom ? "# format: BOM added (no BOM -> UTF-8 BOM)" : "# format: BOM removed (UTF-8 BOM -> no BOM)");
    }
    if (displayA.lineEndings !== displayB.lineEndings) {
      formatNotes.push(`# format: line endings changed (${displayA.lineEndings} -> ${displayB.lineEndings})`);
    }
    if (opts.showFormat && formatNotes.length === 0) {
      formatNotes.push(`# format: bom=${displayA.hasBom ? "yes" : "no"} eol=${displayA.lineEndings} eof_nl=${displayA.trailingNewline ? "yes" : "no"} (unchanged)`);
    }
  }

  const linesA = splitA.lines;
  const linesB = splitB.lines;
  if (linesA.length + linesB.length > MAX_DIFF_INPUT_LINES) {
    if (opts.patch) {
      throw Object.assign(
        new Error(`Diff inputs exceed ${MAX_DIFF_INPUT_LINES} lines; split the diff or run git diff via $.`),
        { code: "DIFF_TOO_LARGE", toolName: "diff" },
      );
    }
    return [`--- ${labelA}`, `+++ ${labelB}`, ...formatNotes, `… (inputs exceed ${MAX_DIFF_INPUT_LINES} lines; run git diff via $ for large diffs)`].join("\n");
  }

  // Compute LCS table for moderate inputs; fall back to linear prefix/suffix diff on huge texts.
  const maxDpCells = 400_000;
  let ops: Array<{ type: " " | "-" | "+"; text: string }> = [];
  let skippedPrefix = 0;
  let suffixTruncated = false;

  if (linesA.length * linesB.length <= maxDpCells) {
    const m = linesA.length;
    const n = linesB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const idx = (i: number, j: number) => i * (n + 1) + j;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (linesA[i] === linesB[j]) {
          dp[idx(i, j)] = dp[idx(i + 1, j + 1)]! + 1;
        } else {
          const down = dp[idx(i + 1, j)]!;
          const right = dp[idx(i, j + 1)]!;
          dp[idx(i, j)] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (linesA[i] === linesB[j]) {
        ops.push({ type: " ", text: linesA[i]! });
        i++;
        j++;
      } else if (dp[idx(i + 1, j)]! >= dp[idx(i, j + 1)]!) {
        ops.push({ type: "-", text: linesA[i]! });
        i++;
      } else {
        ops.push({ type: "+", text: linesB[j]! });
        j++;
      }
    }
    while (i < m) ops.push({ type: "-", text: linesA[i++]! });
    while (j < n) ops.push({ type: "+", text: linesB[j++]! });
  } else {
    let prefix = 0;
    while (prefix < linesA.length && prefix < linesB.length && linesA[prefix] === linesB[prefix]) {
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < linesA.length - prefix &&
      suffix < linesB.length - prefix &&
      linesA[linesA.length - 1 - suffix] === linesB[linesB.length - 1 - suffix]
    ) {
      suffix++;
    }
    // Keep only bounded leading/trailing context lines instead of allocating ops for the full shared prefix/suffix.
    // When display mode also needs an EOF newline change and the shared suffix is small enough that a
    // separate EOF hunk would overlap the main hunk's trailing context, keep the full suffix so they merge cleanly.
    const keepPrefix = Math.max(ctx, 1);
    skippedPrefix = Math.max(0, prefix - keepPrefix);
    const suffixStart = linesA.length - suffix;
    const mustKeepFullSuffix =
      !opts.patch && splitA.trailingNewline !== splitB.trailingNewline && suffix <= Math.max(ctx, 1) + ctx;
    const suffixEnd = mustKeepFullSuffix ? linesA.length : Math.min(linesA.length, suffixStart + Math.max(ctx, 1));
    suffixTruncated = suffixEnd < linesA.length;
    for (let i = skippedPrefix; i < prefix; i++) ops.push({ type: " ", text: linesA[i]! });
    for (let i = prefix; i < suffixStart; i++) ops.push({ type: "-", text: linesA[i]! });
    for (let i = prefix; i < linesB.length - suffix; i++) ops.push({ type: "+", text: linesB[i]! });
    for (let i = suffixStart; i < suffixEnd; i++) ops.push({ type: " ", text: linesA[i]! });
  }

  // If the true final line is shared text in `ops` and trailing-newline state changed, expand it into -/+ ops
  // so unified diff emits standard `\\ No newline at end of file` markers alongside other edits.
  // When `suffixTruncated` is true, `ops[ops.length - 1]` is a mid-file context line — emit a dedicated EOF hunk below instead.
  if (!opts.patch && !suffixTruncated && splitA.trailingNewline !== splitB.trailingNewline && ops.length > 0 && ops[ops.length - 1]!.type === " ") {
    const sharedLast = ops.pop()!;
    ops.push({ type: "-", text: sharedLast.text }, { type: "+", text: sharedLast.text });
  }

  // Merge changed intervals directly in O(N) without expanding context indices into a Set.
  const hunks: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type === " ") continue;
    const start = Math.max(0, i - ctx);
    const end = Math.min(ops.length - 1, i + ctx);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) {
      if (end > last.end) last.end = end;
    } else {
      hunks.push({ start, end });
    }
  }

  if (hunks.length === 0) {
    if (splitA.trailingNewline === splitB.trailingNewline && formatNotes.length === 0) {
      return "(no differences)";
    }
    return [`--- ${labelA}`, `+++ ${labelB}`, ...formatNotes].join("\n");
  }

  // Precompute 1-based line coordinates in A and B for each diff op.
  const coords: Array<{ lineA: number; lineB: number }> = [];
  let curA = 1 + skippedPrefix;
  let curB = 1 + skippedPrefix;
  for (const op of ops) {
    coords.push({ lineA: curA, lineB: curB });
    if (op.type === " ") {
      curA += 1;
      curB += 1;
    } else if (op.type === "-") {
      curA += 1;
    } else {
      curB += 1;
    }
  }

  // Git may parse a date-like filename suffix as the start of a timestamp.
  const header = (label: string) => opts.patch && label.includes(" ") ? `${label}\t` : label;
  const out: string[] = [`--- ${header(labelA)}`, `+++ ${header(labelB)}`, ...formatNotes];
  let truncatedLines = 0;
  let patchChars = out[0]!.length + out[1]!.length + 2;
  const pushLine = (line: string): void => {
    if (opts.patch) {
      if (out.length >= maxLines) {
        const hint = maxLines >= 4000
          ? "split the diff, omit patch: true, or run git diff via $"
          : "increase { maxLines } (hard cap 4000)";
        throw Object.assign(new Error(`Patch exceeds maxLines (${maxLines}); ${hint}.`), { code: "DIFF_TOO_LARGE", toolName: "diff" });
      }
      patchChars += line.length + 1;
      if (patchChars > maxTotal) {
        const hint = maxTotal >= 128_000
          ? "split the diff, omit patch: true, or run git diff via $"
          : "increase { maxTotalChars }, split the diff, omit patch: true, or run git diff via $";
        throw Object.assign(new Error(`Patch exceeds maxTotalChars (${maxTotal}); ${hint}.`), { code: "DIFF_TOO_LARGE", toolName: "diff" });
      }
    }
    if (out.length < maxLines) out.push(line);
    else truncatedLines++;
  };
  for (const hunk of hunks) {
    let countA = 0;
    let countB = 0;
    for (let i = hunk.start; i <= hunk.end; i++) {
      const t = ops[i]!.type;
      if (t !== "+") countA += 1;
      if (t !== "-") countB += 1;
    }
    const startA = countA === 0 ? Math.max(0, coords[hunk.start]!.lineA - 1) : coords[hunk.start]!.lineA;
    const startB = countB === 0 ? Math.max(0, coords[hunk.start]!.lineB - 1) : coords[hunk.start]!.lineB;
    pushLine(`@@ -${startA},${countA} +${startB},${countB} @@`);
    for (let i = hunk.start; i <= hunk.end; i++) {
      const op = ops[i]!;
      const text = opts.patch && op.text.endsWith("\n") ? op.text.slice(0, -1) : op.text;
      pushLine(`${op.type}${text}`);
      if (op.type === "-" && !splitA.trailingNewline && linesA.length > 0 && coords[i]!.lineA === linesA.length) {
        pushLine("\\ No newline at end of file");
      } else if (op.type === "+" && !splitB.trailingNewline && linesB.length > 0 && coords[i]!.lineB === linesB.length) {
        pushLine("\\ No newline at end of file");
      } else if (op.type === " " && !splitA.trailingNewline && !splitB.trailingNewline && linesA.length > 0 && coords[i]!.lineA === linesA.length) {
        pushLine("\\ No newline at end of file");
      }
    }
  }
  if (suffixTruncated && !opts.patch && splitA.trailingNewline !== splitB.trailingNewline && linesA.length > 0 && linesB.length > 0) {
    const eofCtx = Math.min(ctx, linesA.length - 1, linesB.length - 1);
    const eofStartA = linesA.length - eofCtx;
    const eofStartB = linesB.length - eofCtx;
    pushLine(`@@ -${eofStartA},${eofCtx + 1} +${eofStartB},${eofCtx + 1} @@`);
    for (let c = eofCtx; c >= 1; c--) {
      pushLine(` ${linesA[linesA.length - 1 - c]!}`);
    }
    pushLine(`-${linesA[linesA.length - 1]!}`);
    if (!splitA.trailingNewline) pushLine("\\ No newline at end of file");
    pushLine(`+${linesB[linesB.length - 1]!}`);
    if (!splitB.trailingNewline) pushLine("\\ No newline at end of file");
  }
  if (opts.patch) return `${out.join("\n")}\n`;
  if (truncatedLines > 0) {
    out.push(`… (${truncatedLines} more diff lines omitted)`);
  }
  return capTotalChars(out.join("\n"), maxTotal);
}
