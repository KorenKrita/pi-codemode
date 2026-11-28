import { TextDecoder } from "node:util";
import { WriteIfError } from "./write-if.ts";

type Eol = "\n" | "\r\n" | "\r";
type Line = { text: string; eol: Eol | "" };
type Step = "keep" | "delete" | "insert";
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    lines.push({ text: text.slice(start, match.index), eol: match[0] as Eol });
    start = match.index + match[0].length;
  }
  if (start < text.length) lines.push({ text: text.slice(start), eol: "" });
  return lines;
}

function dominantEol(lines: Line[]): Eol {
  const counts: Record<Eol, number> = { "\n": 0, "\r\n": 0, "\r": 0 };
  for (const { eol } of lines) if (eol) counts[eol]++;
  if (counts["\r\n"] > counts["\r"] && counts["\r\n"] > counts["\n"]) return "\r\n";
  if (counts["\r"] > counts["\r\n"] && counts["\r"] > counts["\n"]) return "\r";
  return "\n";
}

// Myers with bounded edit distance (MAX_MYERS_D) + prefix/suffix stripping to avoid O(D^2) memory blowups.
const MAX_MYERS_D = 800;

function myers(before: Line[], after: Line[]): Step[] {
  let prefix = 0;
  const minLen = Math.min(before.length, after.length);
  while (prefix < minLen && before[prefix]!.text === after[prefix]!.text) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    before[before.length - 1 - suffix]!.text === after[after.length - 1 - suffix]!.text
  ) {
    suffix++;
  }

  const midBefore = before.slice(prefix, before.length - suffix);
  const midAfter = after.slice(prefix, after.length - suffix);
  const midSteps = myersCore(midBefore, midAfter);

  const steps: Step[] = [];
  for (let i = 0; i < prefix; i++) steps.push("keep");
  for (const s of midSteps) steps.push(s);
  for (let i = 0; i < suffix; i++) steps.push("keep");
  return steps;
}

function myersCore(before: Line[], after: Line[]): Step[] {
  if (before.length === 0) return Array(after.length).fill("insert") as Step[];
  if (after.length === 0) return Array(before.length).fill("delete") as Step[];

  const trace: Map<number, number>[] = [];
  let frontier = new Map([[1, 0]]);
  const goDown = (previous: Map<number, number>, k: number, d: number) =>
    k === -d || (k !== d && previous.get(k - 1)! < previous.get(k + 1)!);

  const maxD = Math.min(before.length + after.length, MAX_MYERS_D);
  for (let d = 0; d <= maxD; d++) {
    trace.push(frontier);
    const next = new Map<number, number>();
    for (let k = -d; k <= d; k += 2) {
      let x = goDown(frontier, k, d) ? frontier.get(k + 1)! : frontier.get(k - 1)! + 1;
      let y = x - k;
      while (x < before.length && y < after.length && before[x]!.text === after[y]!.text) {
        x++;
        y++;
      }
      if (x >= before.length && y >= after.length) {
        const steps: Step[] = [];
        for (let depth = d; depth > 0; depth--) {
          const previous = trace[depth]!;
          const diagonal = x - y;
          const insert = goDown(previous, diagonal, depth);
          const previousK = diagonal + (insert ? 1 : -1);
          const previousX = previous.get(previousK)!;
          const previousY = previousX - previousK;
          while (x > previousX && y > previousY) {
            steps.push("keep");
            x--;
            y--;
          }
          steps.push(insert ? "insert" : "delete");
          x = previousX;
          y = previousY;
        }
        while (x-- > 0) steps.push("keep");
        return steps.reverse();
      }
      next.set(k, x);
    }
    frontier = next;
  }
  // Fallback for large diffs exceeding MAX_MYERS_D: match unique lines via O(N log N) patience
  // anchors first so untouched middle sections keep their exact original EOLs with O(N) memory.
  return patienceFallback(before, after);
}

function patienceFallback(before: Line[], after: Line[]): Step[] {
  const beforeCounts = new Map<string, number>();
  const beforePos = new Map<string, number>();
  for (let i = 0; i < before.length; i++) {
    const t = before[i]!.text;
    beforeCounts.set(t, (beforeCounts.get(t) ?? 0) + 1);
    beforePos.set(t, i);
  }
  const afterCounts = new Map<string, number>();
  for (let j = 0; j < after.length; j++) {
    const t = after[j]!.text;
    afterCounts.set(t, (afterCounts.get(t) ?? 0) + 1);
  }

  const pairs: Array<{ bi: number; aj: number }> = [];
  for (let j = 0; j < after.length; j++) {
    const t = after[j]!.text;
    if (beforeCounts.get(t) === 1 && afterCounts.get(t) === 1) {
      pairs.push({ bi: beforePos.get(t)!, aj: j });
    }
  }

  if (pairs.length === 0) {
    const fallback: Step[] = [];
    for (let i = 0; i < before.length; i++) fallback.push("delete");
    for (let j = 0; j < after.length; j++) fallback.push("insert");
    return fallback;
  }

  // Patience LIS on `bi` (O(K log K))
  const tails: number[] = [];
  const prev = new Int32Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    const bi = pairs[i]!.bi;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]!.bi < bi) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  }

  const anchors: Array<{ bi: number; aj: number }> = [];
  for (let k = tails.length > 0 ? tails[tails.length - 1]! : -1; k !== -1; k = prev[k]!) {
    anchors.push(pairs[k]!);
  }
  anchors.reverse();

  const steps: Step[] = [];
  let prevB = 0;
  let prevA = 0;
  const diffGap = (bStart: number, bEnd: number, aStart: number, aEnd: number) => {
    const gapB = before.slice(bStart, bEnd);
    const gapA = after.slice(aStart, aEnd);
    if (gapB.length === 0) {
      for (let k = 0; k < gapA.length; k++) steps.push("insert");
      return;
    }
    if (gapA.length === 0) {
      for (let k = 0; k < gapB.length; k++) steps.push("delete");
      return;
    }
    // Strip common prefix/suffix inside the gap, then run Myers if bounded, else linear replace.
    let pre = 0;
    const minL = Math.min(gapB.length, gapA.length);
    while (pre < minL && gapB[pre]!.text === gapA[pre]!.text) pre++;
    let suf = 0;
    while (
      suf < minL - pre &&
      gapB[gapB.length - 1 - suf]!.text === gapA[gapA.length - 1 - suf]!.text
    ) {
      suf++;
    }
    for (let k = 0; k < pre; k++) steps.push("keep");
    const subB = gapB.slice(pre, gapB.length - suf);
    const subA = gapA.slice(pre, gapA.length - suf);
    if (subB.length + subA.length <= MAX_MYERS_D) {
      for (const s of myersCore(subB, subA)) steps.push(s);
    } else {
      for (let k = 0; k < subB.length; k++) steps.push("delete");
      for (let k = 0; k < subA.length; k++) steps.push("insert");
    }
    for (let k = 0; k < suf; k++) steps.push("keep");
  };

  for (const anchor of anchors) {
    diffGap(prevB, anchor.bi, prevA, anchor.aj);
    steps.push("keep");
    prevB = anchor.bi + 1;
    prevA = anchor.aj + 1;
  }
  diffGap(prevB, before.length, prevA, after.length);
  return steps;
}
export function modify(bytes: Buffer | Uint8Array, fn: (lfText: string) => string): Buffer {
  const input = Buffer.from(bytes);
  const hasBom = input.subarray(0, BOM.length).equals(BOM);
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(hasBom ? input.subarray(BOM.length) : input);
  } catch (err) {
    throw new WriteIfError("INVALID_ENCODING", "Cannot modify a file that is not valid UTF-8", { cause: err });
  }
  const before = splitLines(decoded);
  const lfText = before.map(({ text, eol }) => text + (eol ? "\n" : "")).join("");
  const nextText = fn(lfText);
  if (nextText === lfText) return input;
  const after = splitLines(nextText);
  const dominant = dominantEol(before);
  const result: Array<Line & { kept: boolean }> = [];
  const steps = myers(before, after);
  let x = 0;
  let y = 0;
  let i = 0;
  while (i < steps.length) {
    if (steps[i] === "keep") {
      result.push({ ...before[x++]!, kept: true });
      y++;
      i++;
      continue;
    }
    const deleted: Line[] = [];
    const start = y;
    while (i < steps.length && steps[i] !== "keep") {
      if (steps[i++] === "delete") deleted.push(before[x++]!);
      else y++;
    }
    for (let j = start; j < y; j++) {
      const eol = (deleted[j - start]?.eol ?? result.at(-1)?.eol) || dominant;
      result.push({ text: after[j]!.text, eol, kept: false });
    }
  }
  const last = result.at(-1);
  if (last && before.length > 0) {
    if (before.at(-1)!.eol === "" && last.text !== "") last.eol = "";
  } else if (last && after.at(-1)!.eol === "") {
    last.eol = "";
  }
  for (let j = 0; j < result.length - 1; j++) {
    if (result[j]!.eol === "") result[j]!.eol = dominant;
  }
  // Prevent an isolated CR followed by an empty LF line from coalescing into a single CRLF.
  // Never mutate an untouched kept line's EOL when an adjacent newly inserted line caused the clash.
  for (let j = 1; j < result.length; j++) {
    if (result[j - 1]!.eol === "\r" && result[j]!.text === "" && result[j]!.eol === "\n") {
      if (!result[j - 1]!.kept && result[j]!.kept) {
        result[j - 1]!.eol = "\n";
      } else {
        result[j]!.eol = "\r";
      }
    }
  }
  const body = Buffer.from(result.map(({ text, eol }) => text + eol).join(""), "utf8");
  return hasBom ? Buffer.concat([BOM, body]) : body;
}
