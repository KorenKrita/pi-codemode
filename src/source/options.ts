export class CellOptionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CellOptionsError";
  }
}

export interface CellOptions {
  timeout_ms?: number;
  max_output_tokens?: number;
}

export interface ParseCellOptionsResult {
  options: CellOptions;
  found: boolean;
}

const OPTIONS_LINE_RE = /^\s*\/\/\s*@options\s*:(.*)$/i;
const BLOCK_OPTIONS_LINE_RE = /^\s*\/\*\s*@options\s*:/i;

export function isOptionsDirectiveLine(line: string): boolean {
  const clean = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
  return OPTIONS_LINE_RE.test(clean) || BLOCK_OPTIONS_LINE_RE.test(clean);
}
const MAX_TIMEOUT_MS = 2_147_483_647;
const ALLOWED_OPTION_KEYS = new Set(["timeout_ms", "max_output_tokens"]);

/**
 * Parses an optional first-line `// @options: { ... }` directive.
 * Must be called AFTER `stripPostludeRawBlocks` so raw block contents never interfere.
 */
export function parseCellOptions(jsSource: string): ParseCellOptionsResult {
  const firstNewline = jsSource.search(/\r\n|\r|\n/);
  const firstLine = firstNewline === -1 ? jsSource : jsSource.slice(0, firstNewline);
  const cleanFirstLine = firstLine.charCodeAt(0) === 0xfeff ? firstLine.slice(1) : firstLine;
  if (BLOCK_OPTIONS_LINE_RE.test(cleanFirstLine)) {
    throw new CellOptionsError("Use single-line comment syntax // @options: { ... } on line 1 (block /* @options: ... */ is not supported)");
  }
  const match = OPTIONS_LINE_RE.exec(cleanFirstLine);
  if (!match) {
    return { options: {}, found: false };
  }

  const rawPayload = match[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CellOptionsError(`Invalid JSON in first-line // @options: directive: ${detail} (allowed keys: timeout_ms, max_output_tokens; JSON requires quoted keys)`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CellOptionsError("First-line // @options: directive must be a JSON object");
  }

  const record = parsed as Record<string, unknown>;
  const options: CellOptions = {};

  for (const [key, value] of Object.entries(record)) {
    if (!ALLOWED_OPTION_KEYS.has(key)) {
      throw new CellOptionsError(`Unknown // @options: key "${key}" (allowed: timeout_ms, max_output_tokens)`);
    }
    if (key === "timeout_ms") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
        throw new CellOptionsError(`// @options: timeout_ms must be a positive integer from 1 to ${MAX_TIMEOUT_MS}`);
      }
      options.timeout_ms = value;
    } else if (key === "max_output_tokens") {
      if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new CellOptionsError("// @options: max_output_tokens must be a positive integer");
      }
      options.max_output_tokens = value;
    }
  }

  return { options, found: true };
}
