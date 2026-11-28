/**
 * Ergonomic sandbox display helpers (`preview`, `table`, `diff`) exposed inside
 * the codemode cell (SPEC §4.3). Pure functions with zero Pi/runtime coupling.
 */

export interface PreviewOptions {
  maxDepth?: number;
  maxItems?: number;
  maxStringChars?: number;
}

export function formatPreview(value: unknown, opts: PreviewOptions = {}): string {
  const maxDepth = opts.maxDepth ?? 3;
  const maxItems = opts.maxItems ?? 20;
  const maxStr = opts.maxStringChars ?? 200;

  const seen = new WeakSet<object>();

  const render = (v: unknown, depth: number): string => {
    if (v === null) return "null";
    if (v === undefined) return "undefined";
    if (typeof v === "string") {
      if (v.length <= maxStr) return JSON.stringify(v);
      return `${JSON.stringify(v.slice(0, maxStr))}… (${v.length} chars)`;
    }
    if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") {
      return String(v);
    }
    if (typeof v === "object") {
      if (seen.has(v)) return "[Circular]";
      seen.add(v);
      if (Array.isArray(v)) {
        if (depth >= maxDepth) return `Array(${v.length})`;
        const shown = v.slice(0, maxItems).map((item) => render(item, depth + 1));
        if (v.length > maxItems) shown.push(`… +${v.length - maxItems} more`);
        return `[${shown.join(", ")}]`;
      }
      const keys = Object.keys(v);
      if (depth >= maxDepth) return `Object(${keys.length} keys)`;
      const shown = keys.slice(0, maxItems).map((k) => {
        const val = (v as Record<string, unknown>)[k];
        return `${k}: ${render(val, depth + 1)}`;
      });
      if (keys.length > maxItems) shown.push(`… +${keys.length - maxItems} keys`);
      return `{ ${shown.join(", ")} }`;
    }
    return String(v);
  };

  return render(value, 0);
}

export interface TableOptions {
  columns?: string[];
  maxRows?: number;
  maxCellChars?: number;
}

export function formatTable(rows: unknown, opts: TableOptions = {}): string {
  if (!Array.isArray(rows) || rows.length === 0) {
    return "(empty table)";
  }
  const maxRows = opts.maxRows ?? 50;
  const maxCell = opts.maxCellChars ?? 60;
  const sliced = rows.slice(0, maxRows);

  const cols =
    opts.columns ??
    Array.from(
      new Set(
        sliced.flatMap((r) => (r && typeof r === "object" && !Array.isArray(r) ? Object.keys(r) : ["value"])),
      ),
    );
  if (cols.length === 0) return "(empty table)";

  const cellText = (v: unknown): string => {
    const raw = v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v);
    const single = raw.replace(/\r?\n/g, " ");
    return single.length > maxCell ? `${single.slice(0, maxCell - 1)}…` : single;
  };

  const matrix: string[][] = [
    cols,
    ...sliced.map((row) =>
      cols.map((c) => {
        if (row && typeof row === "object" && !Array.isArray(row)) {
          return cellText((row as Record<string, unknown>)[c]);
        }
        return c === "value" ? cellText(row) : "";
      }),
    ),
  ];

  const widths = cols.map((_, ci) => Math.max(...matrix.map((r) => r[ci]!.length), 3));
  const fmtRow = (r: string[]) => `| ${r.map((cell, ci) => cell.padEnd(widths[ci]!)).join(" | ")} |`;
  const sep = `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`;

  const lines = [fmtRow(matrix[0]!), sep, ...matrix.slice(1).map(fmtRow)];
  if (rows.length > maxRows) {
    lines.push(`… (${rows.length - maxRows} more rows omitted)`);
  }
  return lines.join("\n");
}

export interface DiffOptions {
  context?: number;
  labelA?: string;
  labelB?: string;
}

/**
 * Compact unified line diff for sandbox inspection (`diff(a, b)`).
 */
export function formatUnifiedDiff(a: string, b: string, opts: DiffOptions = {}): string {
  const linesA = a.split(/\r?\n/);
  const linesB = b.split(/\r?\n/);
  const labelA = opts.labelA ?? "a";
  const labelB = opts.labelB ?? "b";
  const ctx = opts.context ?? 3;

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

  const changedIndices = new Set<number>();
  ops.forEach((op, i) => {
    if (op.type !== " ") {
      for (let k = Math.max(0, i - ctx); k <= Math.min(ops.length - 1, i + ctx); k++) {
        changedIndices.add(k);
      }
    }
  });

  if (changedIndices.size === 0) {
    return "(no differences)";
  }

  const out: string[] = [`--- ${labelA}`, `+++ ${labelB}`];
  let prevIncluded = -1;
  for (let i = 0; i < ops.length; i++) {
    if (!changedIndices.has(i)) continue;
    if (prevIncluded !== -1 && i > prevIncluded + 1) {
      out.push("@@ ... @@");
    }
    out.push(`${ops[i]!.type}${ops[i]!.text}`);
    prevIncluded = i;
  }
  return out.join("\n");
}
