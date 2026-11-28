export class RawBlockError extends Error {
  readonly line: number;

  constructor(message: string, line: number) {
    super(message);
    this.name = "RawBlockError";
    this.line = line;
  }
}

export interface StripRawBlocksResult {
  jsSource: string;
  rawBlocks: Record<string, string>;
  hasRawBlocks: boolean;
}

const RAW_OPEN_RE = /^=== raw:([A-Za-z0-9_$-]+) ===$/;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "yield",
  "await",
  "in",
  "instanceof",
  "of",
  "new",
  "else",
  "do",
]);

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isRegexAllowedAfter(lastTokenKind: "none" | "punct" | "value" | "keyword", lastToken: string): boolean {
  if (lastTokenKind === "none") return true;
  if (lastTokenKind === "keyword") return REGEX_PRECEDING_KEYWORDS.has(lastToken);
  if (lastTokenKind === "value") return false;
  // After punctuation: ')' and ']' and '++'/'--' usually precede division, not regex.
  return lastToken !== ")" && lastToken !== "]" && lastToken !== "++" && lastToken !== "--";
}

interface LineSpan {
  lineNumber: number;
  start: number;
  contentEnd: number;
  nextStart: number;
  eolLength: number;
  text: string;
}

function scanLineSpans(source: string, fromOffset: number, startingLineNumber: number): LineSpan[] {
  const spans: LineSpan[] = [];
  let pos = fromOffset;
  let lineNumber = startingLineNumber;
  const len = source.length;

  while (pos < len) {
    const start = pos;
    let contentEnd = pos;
    while (contentEnd < len && source[contentEnd] !== "\n" && source[contentEnd] !== "\r") {
      contentEnd++;
    }
    let eolLength = 0;
    if (contentEnd < len) {
      if (source[contentEnd] === "\r" && source[contentEnd + 1] === "\n") {
        eolLength = 2;
      } else {
        eolLength = 1;
      }
    }
    const nextStart = contentEnd + eolLength;
    spans.push({
      lineNumber,
      start,
      contentEnd,
      nextStart,
      eolLength,
      text: source.slice(start, contentEnd),
    });
    pos = nextStart;
    lineNumber++;
  }

  return spans;
}

/**
 * Finds the byte offset of the first standalone `=== raw:NAME ===` line
 * occurring in top-level JS code (strictly outside strings, template literals,
 * comments, and regex literals).
 */
function findPostludeStart(source: string): { offset: number; lineNumber: number } | null {
  const len = source.length;
  let i = 0;
  let lineNumber = 1;
  let atLineStart = true;

  type State = "code" | "single" | "double" | "template" | "lineComment" | "blockComment" | "regex";
  let state: State = "code";
  let inRegexCharClass = false;
  // Stack of remaining brace depths for nested `${ ... }` inside template literals.
  const templateExprBraceDepths: number[] = [];
  let lastTokenKind: "none" | "punct" | "value" | "keyword" = "none";
  let lastToken = "";

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (state === "code") {
      if (atLineStart && templateExprBraceDepths.length === 0 && ch === "=" && source.startsWith("=== raw:", i)) {
        let lineEnd = i;
        while (lineEnd < len && source[lineEnd] !== "\n" && source[lineEnd] !== "\r") {
          lineEnd++;
        }
        const lineText = source.slice(i, lineEnd);
        if (RAW_OPEN_RE.test(lineText)) {
          return { offset: i, lineNumber };
        }
      }

      if (ch === "\n") {
        i++;
        lineNumber++;
        atLineStart = true;
        continue;
      }
      if (ch === "\r") {
        i += next === "\n" ? 2 : 1;
        lineNumber++;
        atLineStart = true;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") {
        atLineStart = false;
        i++;
        continue;
      }

      atLineStart = false;

      if (ch === "/" && next === "/") {
        state = "lineComment";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "blockComment";
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = "single";
        i++;
        continue;
      }
      if (ch === '"') {
        state = "double";
        i++;
        continue;
      }
      if (ch === "`") {
        state = "template";
        i++;
        continue;
      }
      if (ch === "/" && isRegexAllowedAfter(lastTokenKind, lastToken)) {
        state = "regex";
        inRegexCharClass = false;
        i++;
        continue;
      }

      if (ch === "{") {
        if (templateExprBraceDepths.length > 0) {
          templateExprBraceDepths[templateExprBraceDepths.length - 1]! += 1;
        }
        lastTokenKind = "punct";
        lastToken = "{";
        i++;
        continue;
      }
      if (ch === "}") {
        if (templateExprBraceDepths.length > 0) {
          const top = templateExprBraceDepths[templateExprBraceDepths.length - 1]!;
          if (top === 0) {
            templateExprBraceDepths.pop();
            state = "template";
            i++;
            continue;
          }
          templateExprBraceDepths[templateExprBraceDepths.length - 1] = top - 1;
        }
        lastTokenKind = "punct";
        lastToken = "}";
        i++;
        continue;
      }

      if (isIdentStart(ch)) {
        const start = i;
        i++;
        while (i < len && isIdentPart(source[i]!)) i++;
        const word = source.slice(start, i);
        if (REGEX_PRECEDING_KEYWORDS.has(word)) {
          lastTokenKind = "keyword";
        } else {
          lastTokenKind = "value";
        }
        lastToken = word;
        continue;
      }

      if (ch >= "0" && ch <= "9") {
        i++;
        while (i < len && (isIdentPart(source[i]!) || source[i] === ".")) i++;
        lastTokenKind = "value";
        lastToken = "0";
        continue;
      }

      if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
        lastTokenKind = "punct";
        lastToken = ch + next;
        i += 2;
        continue;
      }

      lastTokenKind = "punct";
      lastToken = ch;
      i++;
      continue;
    }

    if (state === "lineComment") {
      if (ch === "\n") {
        i++;
        lineNumber++;
        atLineStart = true;
        state = "code";
      } else if (ch === "\r") {
        i += next === "\n" ? 2 : 1;
        lineNumber++;
        atLineStart = true;
        state = "code";
      } else {
        i++;
      }
      continue;
    }

    if (state === "blockComment") {
      if (ch === "*" && next === "/") {
        i += 2;
        state = "code";
      } else if (ch === "\n") {
        i++;
        lineNumber++;
      } else if (ch === "\r") {
        i += next === "\n" ? 2 : 1;
        lineNumber++;
      } else {
        i++;
      }
      continue;
    }

    if (state === "single" || state === "double") {
      const quote = state === "single" ? "'" : '"';
      if (ch === "\\") {
        if (next === "\r" && source[i + 2] === "\n") {
          i += 3;
          lineNumber++;
        } else if (next === "\n" || next === "\r") {
          i += 2;
          lineNumber++;
        } else {
          i += 2;
        }
        continue;
      }
      if (ch === quote) {
        i++;
        state = "code";
        lastTokenKind = "value";
        lastToken = quote;
        continue;
      }
      if (ch === "\n") {
        i++;
        lineNumber++;
        atLineStart = true;
        state = "code";
        continue;
      }
      if (ch === "\r") {
        i += next === "\n" ? 2 : 1;
        lineNumber++;
        atLineStart = true;
        state = "code";
        continue;
      }
      i++;
      continue;
    }

    if (state === "template") {
      if (ch === "\\") {
        if (next === "\r" && source[i + 2] === "\n") {
          i += 3;
          lineNumber++;
        } else if (next === "\n" || next === "\r") {
          i += 2;
          lineNumber++;
        } else {
          i += 2;
        }
        continue;
      }
      if (ch === "`") {
        i++;
        state = "code";
        lastTokenKind = "value";
        lastToken = "`";
        continue;
      }
      if (ch === "$" && next === "{") {
        i += 2;
        templateExprBraceDepths.push(0);
        state = "code";
        lastTokenKind = "punct";
        lastToken = "{";
        atLineStart = false;
        continue;
      }
      if (ch === "\n") {
        i++;
        lineNumber++;
      } else if (ch === "\r") {
        i += next === "\n" ? 2 : 1;
        lineNumber++;
      } else {
        i++;
      }
      continue;
    }

    // state === "regex"
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inRegexCharClass = true;
      i++;
      continue;
    }
    if (ch === "]") {
      inRegexCharClass = false;
      i++;
      continue;
    }
    if (ch === "/" && !inRegexCharClass) {
      i++;
      while (i < len && isIdentStart(source[i]!)) i++;
      state = "code";
      lastTokenKind = "value";
      lastToken = "/";
      continue;
    }
    if (ch === "\n") {
      i++;
      lineNumber++;
      atLineStart = true;
      state = "code";
      continue;
    }
    if (ch === "\r") {
      i += next === "\n" ? 2 : 1;
      lineNumber++;
      atLineStart = true;
      state = "code";
      continue;
    }
    i++;
  }

  return null;
}

/**
 * Strips postlude raw blocks (`=== raw:NAME ===` ... `=== end:NAME ===`) from
 * codemode source before directive parsing (`// @options:`) and `acorn` parsing.
 *
 * Line numbers in the returned `jsSource` stay 1:1 aligned with the original input.
 */
export function stripPostludeRawBlocks(source: string): StripRawBlocksResult {
  const postlude = findPostludeStart(source);
  if (!postlude) {
    return { jsSource: source, rawBlocks: Object.create(null), hasRawBlocks: false };
  }

  const jsSource = source.slice(0, postlude.offset);
  const spans = scanLineSpans(source, postlude.offset, postlude.lineNumber);
  const rawBlocks: Record<string, string> = Object.create(null);

  let idx = 0;
  while (idx < spans.length) {
    const line = spans[idx]!;
    if (line.text.trim() === "") {
      idx++;
      continue;
    }

    const openMatch = RAW_OPEN_RE.exec(line.text);
    if (!openMatch) {
      throw new RawBlockError(
        `Unexpected content in raw block postlude at line ${line.lineNumber}: postlude raw blocks must appear at the end of the cell`,
        line.lineNumber,
      );
    }

    const blockName = openMatch[1]!;
    if (Object.prototype.hasOwnProperty.call(rawBlocks, blockName)) {
      throw new RawBlockError(`Duplicate raw block name "${blockName}" at line ${line.lineNumber}`, line.lineNumber);
    }

    const closeMarker = `=== end:${blockName} ===`;
    const bodyStart = line.nextStart;
    idx++;

    let closed = false;
    while (idx < spans.length) {
      const cur = spans[idx]!;
      if (cur.text === closeMarker) {
        if (cur.start === bodyStart) {
          rawBlocks[blockName] = "";
        } else {
          const prev = spans[idx - 1]!;
          // The single line break immediately before the closing marker is a delimiter, not payload.
          rawBlocks[blockName] = source.slice(bodyStart, cur.start - prev.eolLength);
        }
        closed = true;
        idx++;
        break;
      }
      idx++;
    }

    if (!closed) {
      throw new RawBlockError(
        `Unclosed raw block "${blockName}" opened at line ${line.lineNumber} (expected standalone "${closeMarker}")`,
        line.lineNumber,
      );
    }
  }

  return { jsSource, rawBlocks, hasRawBlocks: true };
}
