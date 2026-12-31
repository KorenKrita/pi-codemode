/**
 * Ergonomic sandbox display helpers (`preview`, `table`, `diff`) exposed inside
 * the codemode cell (SPEC §4.3). Pure functions with zero Pi/runtime coupling.
 */

import { alignLines } from "../files/modify.ts";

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
  // ASCII and the clipping ellipsis have one column per code unit.
  if (!/[^\x00-\x7f…]/.test(text)) return text.length;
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

  const headerBlock = `${fmtRow(matrix[0]!)}\n${sep}`;
  const dataLines = matrix.slice(1).map(fmtRow);
  const omittedRowsByMax = Math.max(0, rows.length - sliced.length);
  const buildNotes = (extraOmittedRows: number): string => {
    const notes: string[] = [];
    if (omittedCols > 0) notes.push(`… (${omittedCols} more columns omitted)`);
    const totalOmittedRows = omittedRowsByMax + extraOmittedRows;
    if (totalOmittedRows > 0) notes.push(`… (${totalOmittedRows} more rows omitted)`);
    return notes.join("\n");
  };
  const assemble = (keptCount: number): string => {
    const body = keptCount > 0 ? `${headerBlock}\n${dataLines.slice(0, keptCount).join("\n")}` : headerBlock;
    const notes = buildNotes(dataLines.length - keptCount);
    return notes ? `${body}\n\n${notes}` : body;
  };
  const full = assemble(dataLines.length);
  if (full.length <= maxTotal) return full;
  // Fit as many complete table rows as possible within maxTotal without slicing mid-row.
  // Prefer keeping at least 1 complete data row with detailed notes; if detailed notes
  // leave no room for any data row, fall back to a short out-of-table ellipsis marker
  // so complete rows + omission signal still fit within budget (A92).
  for (let keep = dataLines.length - 1; keep >= 1; keep--) {
    const candidate = assemble(keep);
    if (candidate.length <= maxTotal) return candidate;
  }
  for (let keep = dataLines.length; keep >= 1; keep--) {
    const body = `${headerBlock}\n${dataLines.slice(0, keep).join("\n")}`;
    const shortCandidate = `${body}\n\n…`;
    if (shortCandidate.length <= maxTotal) return shortCandidate;
  }
  const zeroDetailed = assemble(0);
  if (zeroDetailed.length <= maxTotal) return zeroDetailed;
  if (`${headerBlock}\n\n…`.length <= maxTotal) return `${headerBlock}\n\n…`;
  if (`${headerBlock}\n…`.length <= maxTotal) return `${headerBlock}\n…`;
  if (headerBlock.length <= maxTotal) return headerBlock;
  return capTotalChars(headerBlock, maxTotal);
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

function splitDiffLines(text: string): { lines: string[]; trailingNewline: boolean; hasBom: boolean; lineEndings: DiffLineEnding; eolSeq: string } {
  const hasBom = text.startsWith("\uFEFF");
  const body = hasBom ? text.slice(1) : text;
  if (!body) return { lines: [], trailingNewline: false, hasBom, lineEndings: "none", eolSeq: "" };
  const trailingNewline = body.endsWith("\n") || body.endsWith("\r");
  let lineEndings: DiffLineEnding;
  let eolSeq = "";
  if (!body.includes("\r")) lineEndings = body.includes("\n") ? "LF" : "none";
  else if (!body.includes("\n")) lineEndings = "CR";
  else {
    // Per-line sequences are needed only when CR and LF are both present.
    const breaks = body.match(/\r\n?|\n/g)!;
    if (breaks.every((s) => s === "\r\n")) lineEndings = "CRLF";
    else {
      lineEndings = "mixed";
      eolSeq = breaks.map((s) => s === "\r\n" ? "C" : s === "\r" ? "R" : "L").join("");
    }
  }
  const lines = lineEndings === "mixed" ? body.replace(/\r\n?/g, "\n").split("\n")
    : body.split(lineEndings === "CRLF" ? "\r\n" : lineEndings === "CR" ? "\r" : "\n");
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline, hasBom, lineEndings, eolSeq };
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
    } else if (displayA.lineEndings === "mixed" && displayA.eolSeq !== displayB.eolSeq) {
      formatNotes.push("# format: line endings changed (mixed -> mixed, per-line endings differ)");
    }
    if (displayA.trailingNewline !== displayB.trailingNewline) {
      formatNotes.push(
        `# format: trailing newline ${displayB.trailingNewline ? "added" : "removed"} (${displayA.trailingNewline ? "yes" : "no"} -> ${displayB.trailingNewline ? "yes" : "no"})`,
      );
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
  if (linesA.length * linesB.length <= maxDpCells) {
    const m = linesA.length;
    const n = linesB.length;
    // Trimming the common suffix subtracts the same score from both LCS choices.
    const stride = n - prefix - suffix + 1;
    const dp = new Int32Array((m - prefix - suffix + 1) * stride);
    const idx = (i: number, j: number) => (i - prefix) * stride + j - prefix;
    for (let i = m - suffix - 1; i >= prefix; i--) {
      const line = linesA[i];
      let pos = idx(i, n - suffix - 1);
      for (let j = n - suffix - 1; j >= prefix; j--, pos--) {
        if (line === linesB[j]) {
          dp[pos] = dp[pos + stride + 1]! + 1;
        } else {
          const down = dp[pos + stride]!;
          const right = dp[pos + 1]!;
          dp[pos] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    // At the suffix one remainder is a subsequence of the other. Skip from
    // the longer on mismatch; greedily match duplicates exactly as before.
    while (i < m && j < n) {
      if (linesA[i] === linesB[j]) {
        ops.push({ type: " ", text: linesA[i]! });
        i++;
        j++;
      } else if (i >= m - suffix || j >= n - suffix
        ? m - i > n - j
        : dp[idx(i + 1, j)]! >= dp[idx(i, j + 1)]!) {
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
    // Keep only bounded leading/trailing context lines instead of allocating ops for the full shared prefix/suffix.
    // When display mode also needs an EOF newline change and the shared suffix is small enough that a
    // separate EOF hunk would overlap the main hunk's trailing context, keep the full suffix so they merge cleanly.
    // The EOF correction below can turn the last prefix line into an edit.
    const prefixEndsAtEOF = !opts.patch &&
      ((prefix === linesA.length && !splitA.trailingNewline) !== (prefix === linesB.length && !splitB.trailingNewline));
    const keepPrefix = Math.max(ctx + Number(prefixEndsAtEOF), 1);
    skippedPrefix = Math.max(0, prefix - keepPrefix);
    const suffixStart = linesA.length - suffix;
    const mustKeepFullSuffix =
      !opts.patch && splitA.trailingNewline !== splitB.trailingNewline && suffix <= Math.max(ctx, 1) + ctx;
    const suffixEnd = mustKeepFullSuffix ? linesA.length : Math.min(linesA.length, suffixStart + Math.max(ctx, 1));
    suffixTruncated = suffixEnd < linesA.length;
    for (let i = skippedPrefix; i < prefix; i++) ops.push({ type: " ", text: linesA[i]! });
    if (!opts.patch && prefix < suffixStart && prefix < linesB.length - suffix) {
      // Keep distant edits visible instead of spending the preview on unchanged lines.
      const middle = (lines: string[]) => lines.slice(prefix, lines.length - suffix).map(text => ({ text, eol: "" as const }));
      let i = prefix;
      let j = prefix;
      for (const step of alignLines(middle(linesA), middle(linesB))) {
        if (step === "insert") ops.push({ type: "+", text: linesB[j++]! });
        else if (step === "delete") ops.push({ type: "-", text: linesA[i++]! });
        else { ops.push({ type: " ", text: linesA[i++]! }); j++; }
      }
    } else {
      for (let i = prefix; i < suffixStart; i++) ops.push({ type: "-", text: linesA[i]! });
      for (let i = prefix; i < linesB.length - suffix; i++) ops.push({ type: "+", text: linesB[i]! });
    }
    for (let i = suffixStart; i < suffixEnd; i++) ops.push({ type: " ", text: linesA[i]! });
  }

  // A shared line can be unterminated on just one side even when both files
  // lack a final newline. Only the last shared op can meet either EOF.
  if (!opts.patch && !suffixTruncated && (!splitA.trailingNewline || !splitB.trailingNewline)) {
    let oldEOF = !splitA.trailingNewline;
    let newEOF = !splitB.trailingNewline;
    for (let i = ops.length - 1; i >= 0 && (oldEOF || newEOF); i--) {
      const op = ops[i]!;
      if (op.type === "-") oldEOF = false;
      else if (op.type === "+") newEOF = false;
      else {
        if (oldEOF !== newEOF) {
          ops[i] = { type: "-", text: op.text };
          ops.splice(newEOF ? ops.length : i + 1, 0, { type: "+", text: op.text });
        }
        break;
      }
    }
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
