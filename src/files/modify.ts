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

// Myers: each frontier records the furthest x on each diagonal after d edits.
function myers(before: Line[], after: Line[]): Step[] {
  const trace: Map<number, number>[] = [];
  let frontier = new Map([[1, 0]]);
  const goDown = (previous: Map<number, number>, k: number, d: number) =>
    k === -d || (k !== d && previous.get(k - 1)! < previous.get(k + 1)!);

  for (let d = 0; ; d++) {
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
  const result: Line[] = [];
  const steps = myers(before, after);
  let x = 0;
  let y = 0;
  let i = 0;
  while (i < steps.length) {
    if (steps[i] === "keep") {
      result.push({ ...before[x++]! });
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
      result.push({ text: after[j]!.text, eol });
    }
  }
  const last = result.at(-1);
  if (last && before.length > 0) {
    if (before.at(-1)!.eol === "") last.eol = "";
  } else if (last && after.at(-1)!.eol === "") {
    last.eol = "";
  }
  for (let j = 0; j < result.length - 1; j++) {
    if (result[j]!.eol === "") result[j]!.eol = dominant;
  }
  // Prevent an isolated CR followed by an empty LF line from coalescing into a single CRLF.
  for (let j = 1; j < result.length; j++) {
    if (result[j - 1]!.eol === "\r" && result[j]!.text === "" && result[j]!.eol === "\n") {
      result[j]!.eol = "\r";
    }
  }
  const body = Buffer.from(result.map(({ text, eol }) => text + eol).join(""), "utf8");
  return hasBom ? Buffer.concat([BOM, body]) : body;
}
