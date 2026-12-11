import { concreteSearchFile, stripFffAnnotation } from "./search-scope.ts";

/**
 * Stateless output/cursor/header parsers for external `opensec-pi-fff` (plus ripgrep/hashline
 * text formats). Isolated from `cell-runner.ts` so upstream FFF formatting changes stay
 * confined to a single file.
 */

function isFffHitOrContextLine(line?: string): boolean {
  return line !== undefined && (/^\s+\d+: ?/.test(line) || /^\s+\d+- ?/.test(line));
}

function isFffBracketNotice(trimmed: string, nextLine?: string): boolean {
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return false;
  // A real bracketed filename (e.g. "[draft]" or "[No exact matches]") is followed by an FFF hit/context line.
  if (isFffHitOrContextLine(nextLine)) return false;
  return (
    /^\[mode:\s/i.test(trimmed) ||
    /^\[Dropped \d+ engine match(?:es)? that did not match within a single line\]$/i.test(trimmed) ||
    /Continue with cursor="/i.test(trimmed) ||
    /cursor="[^"]+"\s+to continue/i.test(trimmed) ||
    /truncated|limit reached|more match(?:es)?|matches-per-file cap|no exact matches|fuzzy|maybe you meant|suggestion/i.test(trimmed)
  );
}

export function rebaseExternalFffGrepText(
  raw: string,
  rebase: (resultPath: string) => string | null,
  opts: { keepOriginalHeader?: boolean } = {},
): string {
  const lines = raw.split(/\r?\n/);
  let currentFile: string | null = "";
  let keptHitOrHeader = false;
  let hasNoticeOrCursor = false;
  const out: string[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (!trimmed) {
      if (out.length > 0 && out[out.length - 1] !== "") out.push(line);
      continue;
    }
    if (trimmed === "No matches found") {
      out.push(line);
      continue;
    }
    if (
      !isFffHitOrContextLine(lines[idx + 1]) &&
      /^(?:\[)?(?:No exact matches|Maybe you meant|Fuzzy fallback|0 exact matches)/i.test(trimmed)
    ) {
      currentFile = "";
      hasNoticeOrCursor = true;
      out.push(line);
      continue;
    }
    if (/^(?:\[)?(?:Continue with )?cursor="([^"]+)"(?:\])?$/.test(trimmed)) {
      hasNoticeOrCursor = true;
      out.push(line);
      continue;
    }
    if (isFffBracketNotice(trimmed, lines[idx + 1])) {
      if (/no exact matches|fuzzy|maybe you meant|suggestion/i.test(trimmed)) currentFile = "";
      hasNoticeOrCursor = true;
      out.push(line);
      continue;
    }
    if (isFffHitOrContextLine(line)) {
      if (currentFile === null) continue;
      if (currentFile) {
        keptHitOrHeader = true;
        out.push(line);
        continue;
      }
    }
    const rebased = rebase(line);
    currentFile = rebased;
    if (rebased !== null) {
      keptHitOrHeader = true;
      out.push(opts.keepOriginalHeader ? line : rebased);
    }
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  if (!keptHitOrHeader && !hasNoticeOrCursor) return "No matches found";
  return out.join("\n");
}

export function detectFffGrepPerFileCapNotice(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip matched source code lines (ripgrep, hashline, FFF) before checking notices.
    if (/^([^:\s][^:]*?):(\d+):/.test(line) || /^([^:\s][^:]*?)-(\d+)-(?: |$)/.test(line)) continue;
    if (/^\s*\d+[:\-]│/.test(line) || isFffHitOrContextLine(line)) continue;
    if (isFffBracketNotice(trimmed, lines[idx + 1]) && /matches-per-file cap/i.test(trimmed)) {
      const capNum = /(\d+)-matches-per-file cap/i.exec(trimmed);
      return capNum ? `${capNum[1]}-matches-per-file cap reached` : "matches-per-file cap reached";
    }
  }
  return undefined;
}

export function filterPlainTextGrepOutput(
  raw: string,
  globRe: RegExp,
  opts: { fffCwd?: string; cursor?: string } = {},
): string {
  const lines = raw.split(/\r?\n/);
  let inSuggestionSection = false;
  const pendingSuggestionBanner: string[] = [];
  let currentSection: { matched: boolean; lines: string[]; isSuggestion: boolean } | null = null;
  const keptMatchSections: string[][] = [];
  const keptSuggestionSections: string[][] = [];
  const flatKeptLines: string[] = [];
  let pendingFlatSeparator = false;
  let lastFlatKept = false;
  const notices: string[] = [];

  const flushSection = () => {
    if (!currentSection) return;
    if (currentSection.matched) {
      const trimmedLines = [...currentSection.lines];
      while (trimmedLines.length > 0 && trimmedLines[trimmedLines.length - 1]!.trim() === "") {
        trimmedLines.pop();
      }
      if (trimmedLines.length > 0) {
        if (currentSection.isSuggestion) keptSuggestionSections.push(trimmedLines);
        else keptMatchSections.push(trimmedLines);
      }
    }
    currentSection = null;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const trimmed = line.trim();

    if (!trimmed) {
      if (currentSection) {
        if (isFffHitOrContextLine(lines[idx + 1])) {
          if (currentSection.matched) currentSection.lines.push(line);
        } else {
          flushSection();
        }
      }
      continue;
    }

    if (trimmed === "No matches found") continue;

    if (
      !isFffHitOrContextLine(lines[idx + 1]) &&
      /^(?:\[)?(?:No exact matches|Maybe you meant|Fuzzy fallback|0 exact matches)/i.test(trimmed)
    ) {
      flushSection();
      inSuggestionSection = true;
      pendingSuggestionBanner.push(line);
      continue;
    }

    // Flat ripgrep / Pi builtin hit and context lines
    const rgHit = /^([^:\s][^:]*?):(\d+):(.*)$/.exec(line);
    const rgCtx = /^([^:\s][^:]*?)-(\d+)-(?: |$)/.exec(line);
    if (!currentSection && (rgHit || rgCtx)) {
      const file = rgCtx && (!rgHit || rgCtx[1]!.length < rgHit[1]!.length) ? rgCtx[1]! : rgHit![1]!;
      if (globRe.test(file)) {
        if (pendingFlatSeparator && flatKeptLines.length > 0) {
          flatKeptLines.push("--");
        }
        pendingFlatSeparator = false;
        lastFlatKept = true;
        flatKeptLines.push(line);
      } else {
        lastFlatKept = false;
      }
      continue;
    }

    if (!currentSection && trimmed === "--") {
      if (lastFlatKept) pendingFlatSeparator = true;
      continue;
    }

    const standaloneCursor = /^(?:\[)?(?:Continue with )?cursor="([^"]+)"(?:\])?$/.exec(trimmed);
    if (standaloneCursor) {
      flushSection();
      notices.push(line);
      continue;
    }

    if (isFffBracketNotice(trimmed, lines[idx + 1])) {
      flushSection();
      if (/no exact matches|fuzzy|maybe you meant|suggestion/i.test(trimmed)) {
        inSuggestionSection = true;
        pendingSuggestionBanner.push(line);
      } else {
        const fileCapMatch = /^\[(.+?)\s+reached the \d+-matches-per-file cap/i.exec(trimmed);
        if (!fileCapMatch || globRe.test(fileCapMatch[1]!)) {
          notices.push(line);
        }
      }
      continue;
    }

    const hashHeader = /^===\s+(.+?)\s+===$/.exec(trimmed);
    if (hashHeader) {
      flushSection();
      currentSection = {
        matched: globRe.test(hashHeader[1]!),
        lines: [line],
        isSuggestion: inSuggestionSection,
      };
      continue;
    }

    if (currentSection && (/^\s*\d+[:\-]│/.test(line) || isFffHitOrContextLine(line) || trimmed === "--")) {
      if (currentSection.matched) currentSection.lines.push(line);
      continue;
    }

    if (!line.startsWith(" ") && !line.startsWith("\t")) {
      let cleaned = line;
      if (opts.fffCwd !== undefined) {
        const unannotated = stripFffAnnotation(line);
        if (unannotated !== line && !concreteSearchFile(line, opts.fffCwd)) {
          cleaned = unannotated;
        }
      } else {
        cleaned = trimmed.replace(/\s+\[(?:VERY )?often touched file\]$/, "");
      }
      if (cleaned && !cleaned.includes(": ")) {
        flushSection();
        currentSection = {
          matched: globRe.test(cleaned),
          lines: [line],
          isSuggestion: inSuggestionSection,
        };
        continue;
      }
    }

    if (currentSection?.matched) {
      currentSection.lines.push(line);
    }
  }
  flushSection();

  const blocks: string[] = [];
  if (flatKeptLines.length > 0) {
    blocks.push(flatKeptLines.join("\n"));
  }
  for (const sec of keptMatchSections) {
    blocks.push(sec.join("\n"));
  }
  if (keptSuggestionSections.length > 0) {
    if (pendingSuggestionBanner.length > 0) {
      blocks.push(pendingSuggestionBanner.join("\n"));
    }
    for (const sec of keptSuggestionSections) {
      blocks.push(sec.join("\n"));
    }
  }
  if (blocks.length === 0) {
    return "No matches found";
  }
  if (notices.length > 0) {
    blocks.push(notices.join("\n"));
  } else if (opts.cursor) {
    blocks.push(`Continue with cursor="${opts.cursor}"`);
  }
  return blocks.join("\n\n");
}

export function formatFilteredGrepText(
  matches: Array<{ file: string; line: number; text: string }>,
  cursor?: string,
  opts?: { context?: number; getFileLines?: (file: string) => string[] | null },
): string {
  const ctx = opts?.context && opts.context > 0 ? Math.floor(opts.context) : 0;
  const getFileLines = opts?.getFileLines;
  const out: string[] = [];
  if (ctx > 0 && getFileLines) {
    const groups: Array<{ file: string; items: Array<{ line: number; text: string }> }> = [];
    const byFile = new Map<string, Array<{ line: number; text: string }>>();
    for (const m of matches) {
      let list = byFile.get(m.file);
      if (!list) {
        list = [];
        byFile.set(m.file, list);
        groups.push({ file: m.file, items: list });
      }
      list.push({ line: m.line, text: m.text });
    }
    for (const g of groups) {
      if (out.length > 0) out.push("");
      out.push(g.file);
      const fileLines = getFileLines(g.file);
      const lineCount =
        fileLines && fileLines.length > 0 && fileLines[fileLines.length - 1] === ""
          ? fileLines.length - 1
          : (fileLines?.length ?? 0);
      if (!fileLines || lineCount === 0) {
        for (const item of g.items) out.push(` ${item.line}: ${item.text}`);
        continue;
      }
      const hitByLine = new Map<number, string>();
      const ranges: Array<[number, number]> = [];
      for (const item of g.items) {
        hitByLine.set(item.line, item.text);
        const start = Math.max(1, item.line - ctx);
        const end = Math.min(Math.max(lineCount, item.line), item.line + ctx);
        ranges.push([start, end]);
      }
      ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const merged: Array<[number, number]> = [];
      for (const r of ranges) {
        const last = merged[merged.length - 1];
        if (last && r[0] <= last[1] + 1) {
          if (r[1] > last[1]) last[1] = r[1];
        } else {
          merged.push([r[0], r[1]]);
        }
      }
      for (let i = 0; i < merged.length; i++) {
        if (i > 0) out.push("--");
        const [start, end] = merged[i]!;
        for (let ln = start; ln <= end; ln++) {
          if (hitByLine.has(ln)) {
            out.push(` ${ln}: ${hitByLine.get(ln)!}`);
          } else {
            out.push(` ${ln}- ${fileLines[ln - 1] ?? ""}`);
          }
        }
      }
    }
  } else {
    let curFile = "";
    for (const m of matches) {
      if (m.file !== curFile) {
        if (out.length > 0) out.push("");
        curFile = m.file;
        out.push(curFile);
      }
      out.push(` ${m.line}: ${m.text}`);
    }
  }
  if (cursor) {
    out.push("", `Continue with cursor="${cursor}"`);
  }
  return out.join("\n");
}

export function matchesFffGrepPreview(line: string, text: string): boolean {
  const display = (source: string) => {
    const trimmed = source.trim();
    return trimmed.length > 500 ? `${trimmed.slice(0, 500)}...` : trimmed;
  };
  if (display(line) === text) return true;
  // The native engine may first cap the raw line at 512 UTF-8 bytes. Its
  // trimmed preview then need not have the JS formatter's ellipsis at all.
  const bytes = Buffer.from(line.slice(0, 513), "utf8");
  if (bytes.length <= 512) return false;
  let end = 512;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return display(bytes.toString("utf8", 0, end)) === text;
}

export function parseStructuredGrepOutput(
  raw: string,
  opts: { includeRaw?: boolean; preserveFffHeader?: boolean; fffCwd?: string; collisions?: Map<string, string> } = {},
): {
  matches: Array<{ file: string; line: number; text: string }>;
  suggestions?: Array<{ file: string; line: number; text: string }>;
  cursor?: string;
  truncated: boolean;
  raw?: string;
} {
  const matches: Array<{ file: string; line: number; text: string }> = [];
  const suggestions: Array<{ file: string; line: number; text: string }> = [];
  let cursor: string | undefined;
  let truncated = false;
  let currentFile = "";
  let inSuggestionSection = false;
  const fffHitPattern = opts.fffCwd !== undefined || opts.preserveFffHeader ? /^\s+(\d+): ?(.*)$/s : /^\s+(\d+): ?(.*)$/;

  const lines = raw.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed === "No matches found") continue;

    // Detect opensec-pi-fff fuzzy fallback / suggestion banners so suggestions NEVER become exact matches.
    if (
      !isFffHitOrContextLine(lines[idx + 1]) &&
      /^(?:\[)?(?:No exact matches|Maybe you meant|Fuzzy fallback|0 exact matches)/i.test(trimmed)
    ) {
      inSuggestionSection = true;
      currentFile = "";
      continue;
    }

    const bucket = inSuggestionSection ? suggestions : matches;

    // Classify ripgrep / Pi builtin grep hit & context lines before FFF bracket notices so
    // bracketed filenames like "[slug].mdx:2: ...['Continue with cursor="..."']" are never treated as notices.
    if (!opts.preserveFffHeader) {
      const rgHit = /^([^:\s][^:]*?):(\d+):(.*)$/.exec(line);
      const rgContextBeforeColon = /^([^:\s][^:]*?)-(\d+)-(?: |$)/.exec(line);
      if (rgContextBeforeColon && (!rgHit || rgContextBeforeColon[1]!.length < rgHit[1]!.length)) {
        continue;
      }
      if (rgHit) {
        bucket.push({ file: rgHit[1]!, line: Number(rgHit[2]), text: rgHit[3]! });
        continue;
      }
    }

    // Only parse cursor/truncation from standalone notice lines (never from matched source code!).
    const standaloneCursor = /^(?:\[)?(?:Continue with )?cursor="([^"]+)"(?:\])?$/.exec(trimmed);
    if (standaloneCursor) {
      cursor = standaloneCursor[1];
      truncated = true;
      continue;
    }
    if (isFffBracketNotice(trimmed, lines[idx + 1])) {
      const embeddedCursor = /Continue with cursor="([^"]+)"/.exec(trimmed);
      if (embeddedCursor) {
        cursor = embeddedCursor[1];
        truncated = true;
      }
      if (/truncated|limit reached|more match(?:es)?|matches-per-file cap|Continue with cursor=/i.test(trimmed)) {
        truncated = true;
      }
      if (/no exact matches|fuzzy|maybe you meant|suggestion/i.test(trimmed)) {
        inSuggestionSection = true;
        currentFile = "";
      }
      continue;
    }

    // Hashline header: === path ===
    const hashHeader = /^===\s+(.+?)\s+===$/.exec(trimmed);
    if (hashHeader) {
      currentFile = hashHeader[1]!;
      continue;
    }

    // Hashline hit: 12:│ abcde│content (preserve leading spaces inside content!)
    const hashHit = /^\s*(\d+):│\s*[a-z]{5}│(.*)$/.exec(line);
    if (hashHit && currentFile) {
      bucket.push({ file: currentFile, line: Number(hashHit[1]), text: hashHit[2]! });
      continue;
    }
    if (/^\s*\d+-│/.test(line)) continue;

    // opensec-pi-fff hit: " 12: content" (preserve content indentation after the single delimiter space!)
    const fffHit = fffHitPattern.exec(line);
    if (fffHit && currentFile) {
      bucket.push({ file: currentFile, line: Number(fffHit[1]), text: fffHit[2]! });
      continue;
    }
    if (/^\s+\d+- ?/.test(line)) continue;

    // opensec-pi-fff file header: "src/foo.ts" or "src/foo.ts  [often touched file]"
    if (opts.preserveFffHeader || (!line.startsWith(" ") && !line.startsWith("\t"))) {
      let cleaned = line;
      if (opts.fffCwd !== undefined) {
        const unannotated = stripFffAnnotation(line);
        // Suffixes that look like annotations may be part of the actual name.
        if (unannotated !== line) {
          if (!concreteSearchFile(line, opts.fffCwd)) cleaned = unannotated;
          else if (concreteSearchFile(unannotated, opts.fffCwd)) opts.collisions?.set(line, unannotated);
        }
      } else if (!opts.preserveFffHeader) {
        cleaned = trimmed.replace(/\s+\[(?:VERY )?often touched file\]$/, "");
      }
      if (cleaned && (opts.preserveFffHeader || !cleaned.includes(": "))) {
        currentFile = cleaned;
      }
    }
  }

  return {
    matches,
    ...(suggestions.length > 0 ? { suggestions } : {}),
    ...(cursor ? { cursor } : {}),
    truncated,
    ...(opts.includeRaw ? { raw } : {}),
  };
}