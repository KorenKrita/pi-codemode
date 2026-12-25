/**
 * Single source of truth for file-tool error messages and error-code classification.
 *
 * Pi's agent-loop strips `Error.code` when converting thrown tool errors into text.
 * Co-locating the canonical error builders (used by `pi-adapters/tool-overrides.ts`)
 * with the anchored classifier (used by `execution/cell-runner.ts`) keeps both layers
 * lower-triangular over `src/files/` and prevents error prose edits or hostile filenames
 * from desynchronizing `err.code`.
 */

export function makeFileToolError(message: string, props: Record<string, unknown>): Error {
  return Object.assign(new Error(message), props);
}

export function readDirError(path: string, hasFindTool: boolean, toolName: "read" | "read.hex"): Error {
  const listHint = hasFindTool ? "use find() or find.paths() to list files" : "use $ to list files";
  return makeFileToolError(`Cannot read "${path}": path is a directory (${listHint})`, {
    code: "EISDIR",
    toolName,
  });
}

export function readNotFoundError(path: string, toolName: "read" | "read.hex"): Error {
  return makeFileToolError(`File not found: ${path}`, { code: "ENOENT", toolName });
}

export function readNonUtf8Error(path: string): Error {
  return makeFileToolError(
    `Cannot read "${path}" as UTF-8 text (binary or non-UTF-8 file; use read.hex() for raw bytes)`,
    { code: "INVALID_ENCODING", toolName: "read" },
  );
}

export function readCorruptImageError(path: string, imageMime: string): Error {
  return makeFileToolError(
    `Cannot read image "${path}": file has ${imageMime} header but decoded bytes are corrupt or truncated (refusing to attach invalid image data)`,
    { code: "INVALID_IMAGE", toolName: "read" },
  );
}

export function readBlockedImageError(path: string): Error {
  return makeFileToolError(
    `Reading image "${path}" is disabled by settings.json (images.blockImages: true)`,
    { code: "IMAGE_BLOCKED", toolName: "read" },
  );
}

export function readLimitError(path: string, mb: string): Error {
  return makeFileToolError(
    `File "${path}" text slice is ${mb} MB (exceeds 16 MB cell safety limit); pass { offset, limit } to read in pages or use grep().`,
    { code: "EFBIG", toolName: "read" },
  );
}

export function writeInvalidBase64Error(path: string): Error {
  return makeFileToolError(`write.base64("${path}") received invalid base64 data`, {
    code: "EINVAL",
    toolName: "write",
  });
}

export function editNotFoundError(path: string): Error {
  return makeFileToolError(`Cannot edit "${path}": file does not exist`, {
    code: "ENOENT",
    toolName: "edit",
  });
}

const ERRNO_PREFIX_RE =
  /^(ENOENT|ENOTDIR|EISDIR|EACCES|EINVAL|ELOOP|ENAMETOOLONG|EPERM|EROFS|EMFILE|ENOSPC|EIO):/;
const READ_DIR_RE =
  /^Cannot read "[\s\S]*": path is a directory \(use (?:find\(\) or find\.paths\(\)|\$) to list files\)$/;
const READ_NON_UTF8_RE =
  /^Cannot read "[\s\S]*" as UTF-8 text \(binary or non-UTF-8 file; use read\.hex\(\) for raw bytes\)$/;
const READ_CORRUPT_IMAGE_RE =
  /^Cannot read image "[\s\S]*": file has [\s\S]* corrupt or truncated/;
const READ_LIMIT_RE =
  /^File "[\s\S]*" text slice (?:is [^\n]+ \()?exceeds 16 MB cell safety limit/;
const READ_BLOCKED_IMAGE_RE =
  /^Reading image "[\s\S]*" is disabled by settings\.json \(images\.blockImages: true\)$/;

export interface ClassifyErrorOptions {
  /**
   * When true (used by `read.hex` and `modify_prepare`), only match anchored canonical
   * shapes and errno prefixes so arbitrary filenames cannot spoof error codes.
   */
  strict?: boolean;
  /** Map corrupt-image read errors to INVALID_ENCODING (used by text-only `modify`). */
  mapCorruptImageToInvalidEncoding?: boolean;
}

export function classifyFileToolErrorCode(
  detail: string,
  opts: ClassifyErrorOptions = {},
): string | undefined {
  const { strict = false, mapCorruptImageToInvalidEncoding = false } = opts;

  // Strict mode (`read.hex` and `modify_prepare`): only match anchored canonical shapes and
  // the exact errno set expected by those paths so hostile filenames cannot spoof codes.
  if (strict) {
    if (/^(?:File not found: |ENOENT:\s)/.test(detail)) return "ENOENT";
    if (/^ENOTDIR:\s/.test(detail)) return "ENOTDIR";
    if (READ_DIR_RE.test(detail) || /^EISDIR:\s/.test(detail)) return "EISDIR";
    if (
      mapCorruptImageToInvalidEncoding &&
      (READ_NON_UTF8_RE.test(detail) || /^(?:Cannot read image "[\s\S]*": |INVALID_ENCODING:\s)/.test(detail))
    ) {
      return "INVALID_ENCODING";
    }
    if (/^(?:ELOOP:\s|[\s\S]*: too many symbolic links$)/i.test(detail)) return "ELOOP";
    if (/^(?:EACCES:\s|EPERM:\s|[\s\S]*: permission denied$)/i.test(detail)) return "EACCES";
    return undefined;
  }

  // General nested-tool path: check anchored errno & canonical prefixes first, then loose fallbacks.
  const errnoPrefix = ERRNO_PREFIX_RE.exec(detail);
  if (errnoPrefix) return errnoPrefix[1];
  if (/^Working directory not found:|^File not found:|^Cannot edit "[\s\S]*": file does not exist$/.test(detail)) return "ENOENT";
  if (/^Working directory is not a directory:/.test(detail)) return "ENOTDIR";
  if (/^INVALID_OPTION:\s|^bash (?:argv |command must match |stdin exceeds )/.test(detail)) return "INVALID_OPTION";
  if (/^write\.base64\("[\s\S]*"\) received invalid base64 data$/.test(detail)) return "EINVAL";
  if (/^Expected \S+, found \S+ for /.test(detail)) return "HASH_MISMATCH";
  if (/^(?:File already exists:|Cannot write through dangling symlink)/.test(detail)) return "ALREADY_EXISTS";
  if (READ_DIR_RE.test(detail) || /^Cannot read "[\s\S]*": path is a directory/.test(detail)) return "EISDIR";
  if (READ_CORRUPT_IMAGE_RE.test(detail)) return "INVALID_IMAGE";
  if (READ_NON_UTF8_RE.test(detail) || /^Cannot read "[\s\S]*" as UTF-8 text \(binary or non-UTF-8/.test(detail)) {
    return "INVALID_ENCODING";
  }
  if (READ_LIMIT_RE.test(detail)) return "EFBIG";
  if (READ_BLOCKED_IMAGE_RE.test(detail) || /images\.blockImages:\s*true/.test(detail)) return "IMAGE_BLOCKED";
  if (/as UTF-8 text \(binary or non-UTF-8/.test(detail)) return "INVALID_ENCODING";
  if (/exceeds 16 MB cell safety limit/.test(detail)) return "EFBIG";
  if (/path is a directory/.test(detail)) return "EISDIR";
  if (/file does not exist/.test(detail)) return "ENOENT";
  if (/invalid base64/.test(detail)) return "EINVAL";
  if (/permission denied/i.test(detail)) return "EACCES";
  if (/\bHASH_MISMATCH\b/.test(detail)) return "HASH_MISMATCH";
  if (/\bALREADY_EXISTS\b/.test(detail)) return "ALREADY_EXISTS";
  if (/\bINVALID_ENCODING\b/.test(detail)) return "INVALID_ENCODING";
  if (/\bENOTDIR\b/.test(detail)) return "ENOTDIR";
  if (/\bEISDIR\b/.test(detail)) return "EISDIR";
  if (/\bENOENT\b/.test(detail)) return "ENOENT";
  if (/\bEINVAL\b/.test(detail)) return "EINVAL";
  if (/\bEACCES\b/.test(detail)) return "EACCES";
  return undefined;
}