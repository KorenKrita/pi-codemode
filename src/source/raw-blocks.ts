import { createHash } from "node:crypto";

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
const RAW_OPEN_TYPO_RE = /^===\s*raw(?:\.([A-Za-z0-9_$-]+)|:\s+([A-Za-z0-9_$-]+))\s*===$/;
const RAW_END_NEAR_RE = /^===\s*end([.:])\s*([A-Za-z0-9_$-]+)\s*===$/;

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

const CONTROL_COND_KEYWORDS = new Set(["if", "while", "for", "with"]);
const UNICODE_ID_START_RE = /^[\p{ID_Start}$_]$/u;
const UNICODE_ID_PART_RE = /^[\p{ID_Continue}$\u200C\u200D]$/u;

function readCharAt(source: string, index: number): { ch: string; width: number } {
  const code = source.codePointAt(index)!;
  if (code <= 0xffff) {
    return { ch: source[index]!, width: 1 };
  }
  return { ch: String.fromCodePoint(code), width: 2 };
}

function isIdentStart(ch: string): boolean {
  if (ch.length === 1) {
    const code = ch.charCodeAt(0);
    if (code < 0x80) {
      return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95 || code === 36;
    }
  }
  return UNICODE_ID_START_RE.test(ch);
}

function isIdentPart(ch: string): boolean {
  if (ch.length === 1) {
    const code = ch.charCodeAt(0);
    if (code < 0x80) {
      return (
        (code >= 97 && code <= 122) ||
        (code >= 65 && code <= 90) ||
        (code >= 48 && code <= 57) ||
        code === 95 ||
        code === 36
      );
    }
  }
  return UNICODE_ID_PART_RE.test(ch);
}

function isRegexAllowedAfter(
  lastTokenKind: "none" | "punct" | "value" | "keyword" | "control_kw" | "control_paren",
  lastToken: string,
): boolean {
  if (lastTokenKind === "none" || lastTokenKind === "control_paren") return true;
  if (lastTokenKind === "keyword") return REGEX_PRECEDING_KEYWORDS.has(lastToken);
  if (lastTokenKind === "value" || lastTokenKind === "control_kw") return false;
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
function hasMatchingClosingRawMarkerBeforeValidOpener(source: string, fromOffset: number, name: string): boolean {
  const len = source.length;
  let pos = fromOffset;
  if (pos < len && source[pos] === "\r" && source[pos + 1] === "\n") pos += 2;
  else if (pos < len && (source[pos] === "\n" || source[pos] === "\r")) pos += 1;
  while (pos < len) {
    let end = pos;
    while (end < len && source[end] !== "\n" && source[end] !== "\r") end++;
    const line = source.slice(pos, end);
    if (RAW_OPEN_RE.test(line)) return false;
    const nearEnd = RAW_END_NEAR_RE.exec(line);
    if (nearEnd && nearEnd[2] === name) return true;
    if (end < len && source[end] === "\r" && source[end + 1] === "\n") pos = end + 2;
    else if (end < len) pos = end + 1;
    else break;
  }
  return false;
}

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
  // Track whether each open '(' belongs to an if/while/for/with condition header.
  const parenControlStack: boolean[] = [];
  // Track whether each open '{' is an object literal expression (true) vs block statement (false).
  const braceExprStack: boolean[] = [];
  let lastTokenKind: "none" | "punct" | "value" | "keyword" | "control_kw" | "control_paren" = "none";
  let lastToken = "";

  const isObjectLiteralStart = (): boolean => {
    if (lastTokenKind === "none" || lastTokenKind === "control_paren") return false;
    if (lastTokenKind === "keyword") {
      // `else {` and `do {` open blocks; `return {`, `throw {`, `await {`, `in {`, etc. open object literals.
      return lastToken !== "else" && lastToken !== "do";
    }
    if (lastTokenKind === "value") {
      // `try {`, `finally {`, `function f() {`, `class C {` are blocks; `x {` is not an expression.
      return false;
    }
    if (lastTokenKind === "control_kw") return false;
    // Punctuation: `;`, `{`, `}`, and `)` precede statement/function/method blocks; `(`, `[`, `,`, `:`, `=`, `=>`, `?`, operators precede expressions.
    return lastToken !== ";" && lastToken !== "{" && lastToken !== "}" && lastToken !== ")";
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (state === "code") {
      if (atLineStart && templateExprBraceDepths.length === 0 && ch === "=" && source.startsWith("===", i)) {
        let lineEnd = i;
        while (lineEnd < len && source[lineEnd] !== "\n" && source[lineEnd] !== "\r") {
          lineEnd++;
        }
        const lineText = source.slice(i, lineEnd);
        if (RAW_OPEN_RE.test(lineText)) {
          return { offset: i, lineNumber };
        }
        const typoMatch = RAW_OPEN_TYPO_RE.exec(lineText);
        if (typoMatch) {
          const dotName = typoMatch[1];
          const spaceName = typoMatch[2];
          const canPrecedeStrictEq =
            lastTokenKind === "value" ||
            (lastTokenKind === "punct" &&
              (lastToken === ")" || lastToken === "]" || lastToken === "++" || lastToken === "--"));
          if (
            !dotName ||
            !canPrecedeStrictEq ||
            hasMatchingClosingRawMarkerBeforeValidOpener(source, lineEnd, dotName)
          ) {
            const name = dotName ?? spaceName!;
            throw new RawBlockError(
              `Invalid raw block opener "${lineText}" at line ${lineNumber}: use a colon with no spaces ("=== raw:${name} ===")`,
              lineNumber,
            );
          }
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

      if (ch === "=" && next === ">") {
        lastTokenKind = "punct";
        lastToken = "=>";
        i += 2;
        continue;
      }

      if (ch === "{") {
        if (templateExprBraceDepths.length > 0) {
          templateExprBraceDepths[templateExprBraceDepths.length - 1]! += 1;
        }
        braceExprStack.push(isObjectLiteralStart());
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
        const wasObjectExpr = braceExprStack.pop() ?? false;
        lastTokenKind = wasObjectExpr ? "value" : "punct";
        lastToken = "}";
        i++;
        continue;
      }

      if (ch === "(") {
        parenControlStack.push(lastTokenKind === "control_kw");
        lastTokenKind = "punct";
        lastToken = "(";
        i++;
        continue;
      }
      if (ch === ")") {
        const wasControlCond = parenControlStack.pop() ?? false;
        lastTokenKind = wasControlCond ? "control_paren" : "punct";
        lastToken = ")";
        i++;
        continue;
      }

      const firstChar = readCharAt(source, i);
      if (isIdentStart(firstChar.ch)) {
        const wasPropertyAccess = lastTokenKind === "punct" && lastToken === ".";
        const start = i;
        i += firstChar.width;
        while (i < len) {
          const cur = readCharAt(source, i);
          if (!isIdentPart(cur.ch)) break;
          i += cur.width;
        }
        const word = source.slice(start, i);
        if (wasPropertyAccess) {
          lastTokenKind = "value";
        } else if (CONTROL_COND_KEYWORDS.has(word)) {
          lastTokenKind = "control_kw";
        } else if (REGEX_PRECEDING_KEYWORDS.has(word)) {
          lastTokenKind = "keyword";
        } else {
          lastTokenKind = "value";
        }
        lastToken = word;
        continue;
      }

      if (ch >= "0" && ch <= "9") {
        i++;
        while (i < len) {
          const cur = readCharAt(source, i);
          if (!isIdentPart(cur.ch) && cur.ch !== ".") break;
          i += cur.width;
        }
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
  const closedBlocks: Array<{ name: string; closeLine: number }> = [];

  let idx = 0;
  while (idx < spans.length) {
    const line = spans[idx]!;
    if (line.text.trim() === "") {
      idx++;
      continue;
    }

    const openMatch = RAW_OPEN_RE.exec(line.text);
    if (!openMatch) {
      // Check whether a previously closed block actually closed early because its payload
      // contained a literal `=== end:NAME ===` line (leaving the real closing marker below).
      for (let b = closedBlocks.length - 1; b >= 0; b--) {
        const prevBlock = closedBlocks[b]!;
        const marker = `=== end:${prevBlock.name} ===`;
        const later = spans.slice(idx).find((s) => s.text === marker);
        if (later) {
          throw new RawBlockError(
            `Unexpected content in raw block postlude at line ${line.lineNumber}: raw block "${prevBlock.name}" closed early at line ${prevBlock.closeLine}, and another "${marker}" appears at line ${later.lineNumber} (payload likely contains a literal "${marker}"; rename the block, e.g. === raw:${prevBlock.name}_2 === ... === end:${prevBlock.name}_2 ===)`,
            line.lineNumber,
          );
        }
      }
      const typoMatch = RAW_OPEN_TYPO_RE.exec(line.text);
      if (typoMatch) {
        const name = typoMatch[1] ?? typoMatch[2]!;
        throw new RawBlockError(
          `Invalid raw block opener "${line.text}" at line ${line.lineNumber}: use a colon with no spaces ("=== raw:${name} ===")`,
          line.lineNumber,
        );
      }
      throw new RawBlockError(
        `Unexpected content after raw block postlude at line ${line.lineNumber}: all JS code must come BEFORE the first raw block at line ${postlude.lineNumber} (postlude raw blocks must appear at the end of the cell)`,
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
    let nearEnd: { text: string; lineNumber: number } | null = null;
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
        closedBlocks.push({ name: blockName, closeLine: cur.lineNumber });
        closed = true;
        idx++;
        break;
      }
      if (!nearEnd && RAW_END_NEAR_RE.test(cur.text)) {
        nearEnd = { text: cur.text, lineNumber: cur.lineNumber };
      }
      idx++;
    }

    if (!closed) {
      const nearHint = nearEnd ? `; found "${nearEnd.text}" at line ${nearEnd.lineNumber}` : "";
      throw new RawBlockError(
        `Unclosed raw block "${blockName}" opened at line ${line.lineNumber} (expected standalone "${closeMarker}"${nearHint})`,
        line.lineNumber,
      );
    }
  }

  return { jsSource, rawBlocks, hasRawBlocks: true };
}

export const RAW_BLOCKS_HASH = createHash("sha256")
  .update(
    [
      RAW_OPEN_RE.source,
      RAW_OPEN_RE.flags,
      RAW_OPEN_TYPO_RE.source,
      RAW_OPEN_TYPO_RE.flags,
      RAW_END_NEAR_RE.source,
      RAW_END_NEAR_RE.flags,
      JSON.stringify([...REGEX_PRECEDING_KEYWORDS]),
      JSON.stringify([...CONTROL_COND_KEYWORDS]),
      UNICODE_ID_START_RE.source,
      UNICODE_ID_START_RE.flags,
      UNICODE_ID_PART_RE.source,
      UNICODE_ID_PART_RE.flags,
      readCharAt.toString(),
      isIdentStart.toString(),
      isIdentPart.toString(),
      isRegexAllowedAfter.toString(),
      scanLineSpans.toString(),
      hasMatchingClosingRawMarkerBeforeValidOpener.toString(),
      findPostludeStart.toString(),
      stripPostludeRawBlocks.toString(),
    ].join("\0"),
  )
  .digest("hex");
