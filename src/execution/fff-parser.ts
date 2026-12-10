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
    /Continue with cursor="/i.test(trimmed) ||
    /cursor="[^"]+"\s+to continue/i.test(trimmed) ||
    /truncated|limit reached|more match(?:es)?|matches-per-file cap|no exact matches|fuzzy|maybe you meant|suggestion/i.test(trimmed)
  );
}

export function rebaseExternalFffGrepText(raw: string, rebase: (resultPath: string) => string): string {
  const lines = raw.split(/\r?\n/);
  let currentFile = "";
  const out = lines.map((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "No matches found") return line;
    if (
      !isFffHitOrContextLine(lines[idx + 1]) &&
      /^(?:\[)?(?:No exact matches|Maybe you meant|Fuzzy fallback|0 exact matches)/i.test(trimmed)
    ) {
      currentFile = "";
      return line;
    }
    if (/^(?:\[)?(?:Continue with )?cursor="([^"]+)"(?:\])?$/.test(trimmed)) return line;
    if (isFffBracketNotice(trimmed, lines[idx + 1])) {
      if (/no exact matches|fuzzy|maybe you meant|suggestion/i.test(trimmed)) currentFile = "";
      return line;
    }
    if (currentFile && isFffHitOrContextLine(line)) return line;
    const rebased = rebase(line);
    currentFile = rebased;
    return rebased;
  });
  return out.join("\n");
}

export function formatFilteredGrepText(
  matches: Array<{ file: string; line: number; text: string }>,
  cursor?: string,
): string {
  const out: string[] = [];
  let curFile = "";
  for (const m of matches) {
    if (m.file !== curFile) {
      if (out.length > 0) out.push("");
      curFile = m.file;
      out.push(curFile);
    }
    out.push(` ${m.line}: ${m.text}`);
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

    const bucket = inSuggestionSection ? suggestions : matches;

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

    // Standard ripgrep / Pi builtin grep context line ("path-12- context") vs hit line ("path:12: content").
    // Classify before scanning for ":line:" so context bodies containing "file.ts:42: ..." are not misparsed as hits.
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