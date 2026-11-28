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

const OPTIONS_LINE_RE = /^\s*\/\/\s*@options:\s*(.+?)\s*$/;
const ALLOWED_OPTION_KEYS = new Set(["timeout_ms", "max_output_tokens"]);

/**
 * Parses an optional first-line `// @options: { ... }` directive.
 * Must be called AFTER `stripPostludeRawBlocks` so raw block contents never interfere.
 */
export function parseCellOptions(jsSource: string): ParseCellOptionsResult {
  const firstNewline = jsSource.search(/\r?\n/);
  const firstLine = firstNewline === -1 ? jsSource : jsSource.slice(0, firstNewline);
  const match = OPTIONS_LINE_RE.exec(firstLine);
  if (!match) {
    return { options: {}, found: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CellOptionsError(`Invalid JSON in first-line // @options: directive: ${detail}`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CellOptionsError("First-line // @options: directive must be a JSON object");
  }

  const record = parsed as Record<string, unknown>;
  const options: CellOptions = {};

  for (const [key, value] of Object.entries(record)) {
    if (!ALLOWED_OPTION_KEYS.has(key)) {
      throw new CellOptionsError(`Unknown // @options: key "${key}"`);
    }
    if (key === "timeout_ms") {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        throw new CellOptionsError("// @options: timeout_ms must be a positive finite number");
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
