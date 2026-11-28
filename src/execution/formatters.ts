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

function capTotalChars(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const omitted = text.length - limit;
  return `${text.slice(0, Math.max(0, limit - 32))}… (${omitted} chars truncated)`;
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
    k.length <= MAX_PREVIEW_KEY_CHARS ? k : `${k.slice(0, MAX_PREVIEW_KEY_CHARS - 1)}…`;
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
      return consume(`${JSON.stringify(v.slice(0, strLimit))}… (${v.length} chars)`);
    }
    if (typeof v === "bigint") return consume(`${v}n`);
    if (typeof v === "number" || typeof v === "boolean" || typeof v === "symbol") {
      return consume(String(v));
    }
    if (typeof v === "function") {
      return consume(v.name ? `[Function: ${v.name}]` : "[Function (anonymous)]");
    }
    if (typeof v === "object") {
      if (v instanceof Date) {
        return consume(Number.isNaN(v.getTime()) ? "Invalid Date" : `Date(${v.toISOString()})`);
      }
      if (v instanceof RegExp) return consume(String(v));
      if (active.has(v)) return consume("[Circular]");
      active.add(v);
      try {
        if (v instanceof Error) {
          const header = `${v.name || "Error"}${v.message ? `: ${v.message}` : ""}`;
          const extraKeys = Object.keys(v).filter((k) => k !== "name" && k !== "message" && k !== "stack");
          if (extraKeys.length === 0 || depth >= maxDepth) return consume(header);
          const shown: string[] = [];
          const limit = Math.min(extraKeys.length, maxItems);
          for (let i = 0; i < limit; i++) {
            const k = extraKeys[i]!;
            let propVal: unknown;
            try {
              propVal = (v as unknown as Record<string, unknown>)[k];
            } catch (err) {
              shown.push(`${consume(renderKey(k))}: ${consume(`[Thrown: ${err instanceof Error ? err.message : String(err)}]`)}`);
              continue;
            }
            shown.push(`${consume(renderKey(k))}: ${render(propVal, depth + 1)}`);
          }
          if (extraKeys.length > maxItems) shown.push(`… +${extraKeys.length - maxItems} keys`);
          return `${consume(header)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
        }
        if (ArrayBuffer.isView(v)) {
          const name = v.constructor?.name || "TypedArray";
          if (v instanceof DataView) return consume(`DataView(${v.byteLength})`);
          const ta = v as unknown as ArrayLike<number | bigint> & { length: number };
          if (depth >= maxDepth) return consume(`${name}(${ta.length})`);
          const shown: string[] = [];
          const limit = Math.min(ta.length, maxItems);
          for (let i = 0; i < limit; i++) {
            if (budgetRemaining <= 0) {
              shown.push(`… +${ta.length - i} more`);
              return `${consume(`${name}(${ta.length})`)} ${joinPreviewBlock("[", "]", shown, depth, false)}`;
            }
            const item = ta[i]!;
            shown.push(consume(typeof item === "bigint" ? `${item}n` : String(item)));
          }
          if (ta.length > maxItems) shown.push(`… +${ta.length - maxItems} more`);
          return `${consume(`${name}(${ta.length})`)} ${joinPreviewBlock("[", "]", shown, depth, false)}`;
        }
        if (v instanceof Map) {
          if (depth >= maxDepth) return consume(`Map(${v.size})`);
          const shown: string[] = [];
          let i = 0;
          for (const [mk, mv] of v.entries()) {
            if (i >= maxItems || budgetRemaining <= 0) {
              shown.push(`… +${v.size - i} more`);
              return `${consume(`Map(${v.size})`)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
            }
            shown.push(`${render(mk, depth + 1)} => ${render(mv, depth + 1)}`);
            i++;
          }
          return `${consume(`Map(${v.size})`)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
        }
        if (v instanceof Set) {
          if (depth >= maxDepth) return consume(`Set(${v.size})`);
          const shown: string[] = [];
          let i = 0;
          for (const sv of v.values()) {
            if (i >= maxItems || budgetRemaining <= 0) {
              shown.push(`… +${v.size - i} more`);
              return `${consume(`Set(${v.size})`)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
            }
            shown.push(render(sv, depth + 1));
            i++;
          }
          return `${consume(`Set(${v.size})`)} ${joinPreviewBlock("{", "}", shown, depth, true)}`;
        }
        if (Array.isArray(v)) {
          if (depth >= maxDepth) return consume(`Array(${v.length})`);
          const shown: string[] = [];
          const limit = Math.min(v.length, maxItems);
          for (let i = 0; i < limit; i++) {
            if (budgetRemaining <= 0) {
              shown.push(`… +${v.length - i} more`);
              return joinPreviewBlock("[", "]", shown, depth, false);
            }
            shown.push(render(v[i], depth + 1));
          }
          if (v.length > maxItems) shown.push(`… +${v.length - maxItems} more`);
          return joinPreviewBlock("[", "]", shown, depth, false);
        }
        const keys = Object.keys(v);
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
            shown.push(`${consume(renderKey(k))}: ${consume(`[Thrown: ${err instanceof Error ? err.message : String(err)}]`)}`);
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

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff
  );
}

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
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isZeroWidthCodePoint(cp)) continue;
    width += isWideCodePoint(cp) ? 2 : 1;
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
    const single = raw.replace(/\r?\n/g, " ");
    const clipped = single.length > maxCell ? `${single.slice(0, maxCell - 1)}…` : single;
    return escapeTablePipes(clipped);
  };

  const headers = cols.map((c) => cellText(c));
  const matrix: string[][] = [
    headers,
    ...sliced.map((row) =>
      cols.map((c) => {
        if (row && typeof row === "object" && !Array.isArray(row)) {
          return cellText((row as Record<string, unknown>)[c]);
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
  let splitA: ReturnType<typeof splitPatchLines>;
  let splitB: ReturnType<typeof splitPatchLines>;
  if (opts.patch) {
    if (a === b) return "";
    if ([labelA, labelB].some((label) => !label.trim() || /[\0\r\n\t]/.test(label))) {
      throw new Error("Patch labels must be non-empty and cannot contain NUL, CR, LF or tab.");
    }
    if ((labelA === "/dev/null" && a !== "") || (labelB === "/dev/null" && b !== "")) {
      throw new Error("A /dev/null patch label requires empty content on that side.");
    }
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

  // Compute LCS table for moderate inputs; fall back to linear prefix/suffix diff on huge texts.
  const maxDpCells = 400_000;
  let ops: Array<{ type: " " | "-" | "+"; text: string }> = [];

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
    for (let i = 0; i < prefix; i++) ops.push({ type: " ", text: linesA[i]! });
    for (let i = prefix; i < linesA.length - suffix; i++) ops.push({ type: "-", text: linesA[i]! });
    for (let i = prefix; i < linesB.length - suffix; i++) ops.push({ type: "+", text: linesB[i]! });
    for (let i = linesA.length - suffix; i < linesA.length; i++) ops.push({ type: " ", text: linesA[i]! });
  }

  // If the final line is shared text but trailing-newline state changed, expand it into -/+ ops
  // so unified diff emits standard `\\ No newline at end of file` markers alongside other edits.
  if (!opts.patch && splitA.trailingNewline !== splitB.trailingNewline && ops.length > 0 && ops[ops.length - 1]!.type === " ") {
    const sharedLast = ops.pop()!;
    ops.push({ type: "-", text: sharedLast.text }, { type: "+", text: sharedLast.text });
  }

  const changedIndices = new Set<number>();
  ops.forEach((op, i) => {
    if (op.type !== " ") {
      for (let k = Math.max(0, i - ctx); k <= Math.min(ops.length - 1, i + ctx); k++) {
        changedIndices.add(k);
      }
    }
  });

  if (changedIndices.size === 0) {
    if (splitA.trailingNewline === splitB.trailingNewline && formatNotes.length === 0) {
      return "(no differences)";
    }
    return [`--- ${labelA}`, `+++ ${labelB}`, ...formatNotes].join("\n");
  }

  // Precompute 1-based line coordinates in A and B for each diff op.
  const coords: Array<{ lineA: number; lineB: number }> = [];
  let curA = 1;
  let curB = 1;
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

  // Group contiguous included indices into standard unified diff hunks.
  const hunks: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ops.length; i++) {
    if (!changedIndices.has(i)) continue;
    const last = hunks[hunks.length - 1];
    if (last && i === last.end + 1) {
      last.end = i;
    } else {
      hunks.push({ start: i, end: i });
    }
  }

  // Git may parse a date-like filename suffix as the start of a timestamp.
  const header = (label: string) => opts.patch && label.includes(" ") ? `${label}\t` : label;
  const out: string[] = [`--- ${header(labelA)}`, `+++ ${header(labelB)}`, ...formatNotes];
  let truncatedLines = 0;
  let patchChars = out[0]!.length + out[1]!.length + 2;
  const pushLine = (line: string): void => {
    if (opts.patch) {
      if (out.length >= maxLines) throw new Error(`Patch exceeds maxLines (${maxLines}).`);
      patchChars += line.length + 1;
      if (patchChars > maxTotal) throw new Error(`Patch exceeds maxTotalChars (${maxTotal}).`);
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
  if (opts.patch) return `${out.join("\n")}\n`;
  if (truncatedLines > 0) {
    out.push(`… (${truncatedLines} more diff lines omitted)`);
  }
  return capTotalChars(out.join("\n"), maxTotal);
}
