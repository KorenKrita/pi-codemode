import { TextDecoder } from "node:util";
import { inspectTextFormat, WriteIfError } from "./write-if.ts";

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

// Cap the O(D^2) Myers trace; strip equal edges before working on the middle.
const MAX_MYERS_D = 800;
const MAX_BLOCK_PASSES = 4;

function diffWithEdges(before: Line[], after: Line[], diffMiddle: (before: Line[], after: Line[]) => Step[]): Step[] {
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
  const midSteps = diffMiddle(midBefore, midAfter);

  const steps: Step[] = [];
  for (let i = 0; i < prefix; i++) steps.push("keep");
  for (const s of midSteps) steps.push(s);
  for (let i = 0; i < suffix; i++) steps.push("keep");
  return steps;
}

function myersCore(before: Line[], after: Line[]): Step[] | undefined {
  if (before.length === 0) return Array(after.length).fill("insert") as Step[];
  if (after.length === 0) return Array(before.length).fill("delete") as Step[];
  if (Math.abs(before.length - after.length) > MAX_MYERS_D) return undefined;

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
  return undefined;
}

// A suffix automaton finds an exact block in linear space and time instead of
// enumerating pairs of repeated lines.
function longestBlock(before: Line[], after: Line[], bStart: number, bEnd: number, aStart: number, aEnd: number) {
  type State = { length: number; link: number; end: number; next: Map<string, number> };
  const states: State[] = [{ length: 0, link: -1, end: -1, next: new Map() }];
  let last = 0;
  for (let i = bStart; i < bEnd; i++) {
    const text = before[i]!.text;
    const current = states.length;
    const node: State = { length: states[last]!.length + 1, link: 0, end: i, next: new Map() };
    states.push(node);
    let p = last;
    while (p !== -1 && !states[p]!.next.has(text)) {
      states[p]!.next.set(text, current);
      p = states[p]!.link;
    }
    if (p !== -1) {
      const q = states[p]!.next.get(text)!;
      const target = states[q]!;
      if (states[p]!.length + 1 === target.length) {
        node.link = q;
      } else {
        const clone = states.length;
        states.push({ ...target, length: states[p]!.length + 1, next: new Map(target.next) });
        while (p !== -1 && states[p]!.next.get(text) === q) {
          states[p]!.next.set(text, clone);
          p = states[p]!.link;
        }
        target.link = node.link = clone;
      }
    }
    last = current;
  }

  let state = 0;
  let length = 0;
  let best = 0;
  let b = bStart;
  let a = aStart;
  for (let i = aStart; i < aEnd; i++) {
    const text = after[i]!.text;
    while (state !== 0 && !states[state]!.next.has(text)) {
      state = states[state]!.link;
      length = states[state]!.length;
    }
    const next = states[state]!.next.get(text);
    if (next === undefined) continue;
    state = next;
    if (++length > best) {
      best = length;
      b = states[state]!.end + 1 - best;
      a = i + 1 - best;
    }
  }
  return { b, a, length: best };
}

// When even the shared lines exhaust Myers, keep the longest exact block of the
// reduced sequence.
function matchLongestBlock(before: Line[], after: Line[]): Step[] {
  const { b, a, length } = longestBlock(before, after, 0, before.length, 0, after.length);
  const steps: Step[] = [];
  for (let i = 0; i < b; i++) steps.push("delete");
  for (let j = 0; j < a; j++) steps.push("insert");
  for (let k = 0; k < length; k++) steps.push("keep");
  for (let i = b + length; i < before.length; i++) steps.push("delete");
  for (let j = a + length; j < after.length; j++) steps.push("insert");
  return steps;
}

// Lines absent on the other side cannot be keeps. Remove them from the Myers search
// so that large replacement hunks do not exhaust the budget before matching repeated lines.
function matchSharedLines(before: Line[], after: Line[], bStart: number, bEnd: number, aStart: number, aEnd: number): Step[] | undefined {
  const beforeTexts = new Set<string>();
  for (let i = bStart; i < bEnd; i++) beforeTexts.add(before[i]!.text);
  const sharedTexts = new Set<string>();
  const sharedA: Line[] = [];
  for (let j = aStart; j < aEnd; j++) {
    const line = after[j]!;
    if (beforeTexts.has(line.text)) {
      sharedTexts.add(line.text);
      sharedA.push(line);
    }
  }
  if (sharedA.length === 0) return undefined;
  const sharedB: Line[] = [];
  for (let i = bStart; i < bEnd; i++) if (sharedTexts.has(before[i]!.text)) sharedB.push(before[i]!);
  const filtered = sharedB.length < bEnd - bStart || sharedA.length < aEnd - aStart;
  const sharedSteps = (filtered ? myersCore(sharedB, sharedA) : undefined)
    ?? diffWithEdges(sharedB, sharedA, matchLongestBlock);

  const steps: Step[] = [];
  let b = 0;
  let a = 0;
  for (const step of sharedSteps) {
    if (step === "keep") {
      while (before[bStart++] !== sharedB[b]) steps.push("delete");
      while (after[aStart++] !== sharedA[a]) steps.push("insert");
      steps.push("keep");
    }
    if (step !== "insert") b++;
    if (step !== "delete") a++;
  }
  for (let i = bStart; i < bEnd; i++) steps.push("delete");
  for (let j = aStart; j < aEnd; j++) steps.push("insert");
  return steps;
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
  const diffGap = (bStart: number, bEnd: number, aStart: number, aEnd: number, blockPasses = MAX_BLOCK_PASSES) => {
    while (bStart < bEnd && aStart < aEnd && before[bStart]!.text === after[aStart]!.text) {
      steps.push("keep");
      bStart++;
      aStart++;
    }
    let suffix = 0;
    while (bStart < bEnd && aStart < aEnd && before[bEnd - 1]!.text === after[aEnd - 1]!.text) {
      suffix++;
      bEnd--;
      aEnd--;
    }
    if (bStart < bEnd && aStart < aEnd) {
      const small = bEnd - bStart + aEnd - aStart <= MAX_MYERS_D;
      if (!small && blockPasses > 0) {
        // Filtering can turn spaced repeats into a false contiguous block. Keep
        // actual blocks first, then look for more in both gaps. Bound the number
        // of passes so skewed splits cannot cause quadratic rescans.
        const block = longestBlock(before, after, bStart, bEnd, aStart, aEnd);
        const { length } = block;
        if (length > 1) {
          let { b, a } = block;
          // With equally long runs of repeats, prefer the unchanged position.
          let run = 0;
          for (let k = 0; k < Math.min(bEnd - bStart, aEnd - aStart); k++) {
            run = before[bStart + k]!.text === after[aStart + k]!.text ? run + 1 : 0;
            if (run === length) {
              b = bStart + k + 1 - length;
              a = aStart + k + 1 - length;
              break;
            }
          }
          diffGap(bStart, b, aStart, a, blockPasses - 1);
          for (let k = 0; k < length; k++) steps.push("keep");
          diffGap(b + length, bEnd, a + length, aEnd, blockPasses - 1);
          for (let k = 0; k < suffix; k++) steps.push("keep");
          return;
        }
      }
      const matches = small
        ? myersCore(before.slice(bStart, bEnd), after.slice(aStart, aEnd))
        : matchSharedLines(before, after, bStart, bEnd, aStart, aEnd);
      if (matches) {
        for (const step of matches) steps.push(step);
        bStart = bEnd;
        aStart = aEnd;
      }
    }
    for (let i = bStart; i < bEnd; i++) steps.push("delete");
    for (let j = aStart; j < aEnd; j++) steps.push("insert");
    for (let k = 0; k < suffix; k++) steps.push("keep");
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
export function alignLines(before: Line[], after: Line[]): Step[] {
  return diffWithEdges(before, after, (b, a) => myersCore(b, a) ?? patienceFallback(b, a));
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
  const lfText = decoded.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const nextText = fn(lfText);
  if (nextText === lfText) return input;
  // Uniform EOL and unchanged trailing-newline style: no line alignment needed.
  if (typeof nextText === "string" && !nextText.includes("\r") && lfText.endsWith("\n") === nextText.endsWith("\n")) {
    const { lineEndings } = inspectTextFormat(input);
    if (lineEndings !== "mixed") {
      const eol = lineEndings === "crlf" ? "\r\n" : lineEndings === "cr" ? "\r" : "\n";
      const body = Buffer.from(eol === "\n" ? nextText : nextText.replaceAll("\n", eol), "utf8");
      return hasBom ? Buffer.concat([BOM, body]) : body;
    }
  }
  const before = splitLines(decoded);
  const after = splitLines(nextText);
  const dominant = dominantEol(before);
  const result: Array<Line & { kept: boolean }> = [];
  const steps = alignLines(before, after);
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
  // A CR followed by an empty LF line would coalesce. Use CRLF on the edited side
  // when possible: it neither starts with LF nor ends with CR, so it cannot create another clash.
  for (let j = 1; j < result.length; j++) {
    const prev = result[j - 1]!;
    const curr = result[j]!;
    if (prev.eol === "\r" && curr.text === "" && curr.eol === "\n") {
      if (!prev.kept && curr.kept) prev.eol = "\r\n";
      else curr.eol = "\r\n";
    }
  }
  const body = Buffer.from(result.map(({ text, eol }) => text + eol).join(""), "utf8");
  return hasBom ? Buffer.concat([BOM, body]) : body;
}
