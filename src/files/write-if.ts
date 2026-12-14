import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { FileMutationQueue, resolveCanonicalQueueKey, resolvePathSymlinkSafe } from "./queue.ts";

export const ABSENT_PREIMAGE = "absent";

export class WriteIfError extends Error {
  constructor(
    readonly code: "HASH_MISMATCH" | "ALREADY_EXISTS" | "INVALID_ENCODING" | "BACKEND_UNSUPPORTED" | "POST_COMMIT_FAILED",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WriteIfError";
  }
}

export function computeContentHash(bytes: Buffer | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readLocalFileWithHash(filePath: string): Promise<{ exists: boolean; bytes: Buffer | null; hash: string }> {
  try {
    const bytes = await readFile(filePath);
    return { exists: true, bytes, hash: computeContentHash(bytes) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return { exists: false, bytes: null, hash: ABSENT_PREIMAGE };
  }
}

const defaultQueue = new FileMutationQueue();
type WriteResult = { preHash: string; postHash: string; preBytes: Buffer | null };

export async function writeIfLocal(opts: {
  filePath: string;
  bytes: Buffer | null;
  expectedHash: string;
  expectedTargetPath?: string;
  queue?: FileMutationQueue;
  parentQueueAdapter?: <T>(path: string, fn: () => Promise<T>) => Promise<T>;
  beforeCommit?: (preBytes: Buffer | null) => void | Promise<void>;
  afterCommit?: (result: WriteResult) => void | Promise<void>;
  // Called under the file queue; must call commit exactly once after successful preparation.
  aroundCommit?: (result: WriteResult, commit: () => Promise<void>, targetPath: string) => Promise<void>;
}): Promise<WriteResult> {
  const { queue = defaultQueue, parentQueueAdapter, beforeCommit, afterCommit, aroundCommit } = opts;
  const trimmedExpected = opts.expectedHash.trim();
  const expectedHash = /^[0-9a-fA-F]{64}$/.test(trimmedExpected) ? trimmedExpected.toLowerCase() : trimmedExpected;
  const filePath = await resolvePathSymlinkSafe(opts.filePath);
  const bytes = opts.bytes === null ? null : Buffer.from(opts.bytes);
  const mismatch = (currentHash: string) => new WriteIfError(
    "HASH_MISMATCH", `Expected ${expectedHash}, found ${currentHash} for ${filePath}`,
  );
  const alreadyExists = () => new WriteIfError("ALREADY_EXISTS", `File already exists: ${filePath}`);

  // Capture referent BEFORE queuing so a symlink retargeted while waiting in queue is rejected.
  let submittedRealPath: string | undefined;
  try {
    submittedRealPath = await realpath(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  return queue.run(filePath, async () => {
    let existingPath: string | undefined;
    try {
      existingPath = await realpath(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (submittedRealPath !== undefined && existingPath !== submittedRealPath) {
      throw new WriteIfError("HASH_MISMATCH", `Path resolved to a different target while queued: ${filePath}`);
    }
    const resolvedTargetPath = await resolveCanonicalQueueKey(filePath);
    if (opts.expectedTargetPath !== undefined && resolvedTargetPath !== opts.expectedTargetPath) {
      throw new WriteIfError("HASH_MISMATCH", `Path resolved to a different target: ${filePath}`);
    }
    // Replace the referent, not the symlink used to reach it.
    const target = existingPath ?? filePath;
    const verifyReferent = async () => {
      if (existingPath !== undefined) {
        const latest = await realpath(filePath).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
          return undefined;
        });
        if (latest !== existingPath) {
          throw new WriteIfError("HASH_MISMATCH", `Path resolved to a different target during mutation: ${filePath}`);
        }
      } else if (opts.expectedTargetPath !== undefined) {
        const latestTarget = await resolveCanonicalQueueKey(filePath);
        if (latestTarget !== opts.expectedTargetPath) {
          throw new WriteIfError("HASH_MISMATCH", `Path resolved to a different target during mutation: ${filePath}`);
        }
      }
    };
    const mutate = async () => {
      if (expectedHash === ABSENT_PREIMAGE && bytes === null) {
        throw new WriteIfError("HASH_MISMATCH", `Cannot delete an absent preimage: ${filePath}`);
      }
      const creating = expectedHash === ABSENT_PREIMAGE;
      if (creating && existingPath !== undefined) throw alreadyExists();
      await verifyReferent();
      const pre = creating ? { bytes: null, hash: ABSENT_PREIMAGE } : await readLocalFileWithHash(target);
      if (pre.hash !== expectedHash) throw mismatch(pre.hash);
      if (beforeCommit) await beforeCommit(pre.bytes);
      const result: WriteResult = {
        preHash: pre.hash,
        postHash: bytes === null ? ABSENT_PREIMAGE : computeContentHash(bytes),
        preBytes: pre.bytes,
      };
      let committed = false;
      let tmp: string | undefined;
      const publish = async () => {
        if (creating) {
          try {
            // Publish complete contents without ever replacing another directory entry.
            await link(tmp!, target);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") {
              const lst = await lstat(target).catch(() => null);
              if (lst?.isSymbolicLink()) {
                throw new WriteIfError("ALREADY_EXISTS", `Cannot write through dangling symlink (entry already exists): ${filePath}`);
              }
              throw alreadyExists();
            }
            throw err;
          }
        } else {
          // Catch observed external changes just before publication; this isn't an OS-level CAS.
          await verifyReferent();
          const latest = await readLocalFileWithHash(target);
          if (latest.hash !== expectedHash) throw mismatch(latest.hash);
          if (tmp === undefined) await unlink(target);
          else await rename(tmp, target);
        }
        committed = true;
      };
      try {
        try {
          if (bytes !== null) {
            const dir = dirname(target);
            if (creating) await mkdir(dir, { recursive: true });
            const tempPath = join(dir, `.codemode-${randomUUID()}.tmp`);
            const handle = await open(tempPath, "wx", creating ? 0o666 : 0o600);
            tmp = tempPath;
            try {
              await handle.writeFile(bytes);
              if (!creating) await handle.chmod((await stat(target)).mode & 0o7777);
            } finally {
              await handle.close();
            }
          }
          if (aroundCommit) await aroundCommit(result, publish, resolvedTargetPath);
          else await publish();
          if (afterCommit) await afterCommit(result);
        } finally {
          if (tmp !== undefined) {
            await unlink(tmp).catch((err: NodeJS.ErrnoException) => {
              if (err.code !== "ENOENT") throw err;
            });
          }
        }
      } catch (err) {
        if (!committed) throw err;
        throw new WriteIfError("POST_COMMIT_FAILED", `Disk changed for ${filePath}, but finalization failed; undo history may be incomplete. Inspect the file before retrying.`);
      }
      return result;
    };
    return existingPath !== undefined && parentQueueAdapter
      ? parentQueueAdapter(existingPath, mutate)
      : mutate();
  });
}

export function describeEditMatches(original: string, oldStr: string): string {
  let count = 0;
  let pos = 0;
  let scanned = 0;
  let line = 1;
  const lines: number[] = [];
  while ((pos = original.indexOf(oldStr, pos)) !== -1) {
    count++;
    if (lines.length < 5) {
      while (scanned < pos) if (original.charCodeAt(scanned++) === 10) line++;
      lines.push(line);
    }
    pos++; // Search for overlapping occurrences as well.
  }
  return `found ${count} matches at lines ${lines.join(", ")}${count > lines.length ? ", ..." : ""}`;
}

export function applyEdits(original: string, edits: Array<[string, string]>, { includeMatchDetails = true } = {}): string {
  if (!Array.isArray(edits)) {
    throw Object.assign(new TypeError("edits must be an array of [oldStr, newStr] tuples"), { code: "INVALID_OPTION", toolName: "edit" });
  }
  const matches = edits.map((tuple, i) => {
    if (!Array.isArray(tuple) || tuple.length !== 2 || typeof tuple[0] !== "string" || typeof tuple[1] !== "string") {
      throw Object.assign(new TypeError(`Edit ${i + 1}: expected a [string, string] tuple`), { code: "INVALID_OPTION", toolName: "edit", editIndex: i + 1 });
    }
    const [oldStr, replacement] = tuple;
    if (oldStr === "") throw Object.assign(new Error(`Edit ${i + 1}: empty match is not allowed`), { code: "EDIT_EMPTY_MATCH", toolName: "edit", editIndex: i + 1 });
    const start = original.indexOf(oldStr);
    if (start === -1) {
      const lfHint =
        includeMatchDetails && original.includes("\r\n") && !oldStr.includes("\r\n") && original.replace(/\r\n/g, "\n").includes(oldStr)
          ? " (hint: file contains CRLF \\r\\n line endings; match using \\r\\n or use modify() for LF-normalized editing)"
          : "";
      throw Object.assign(new Error(`Edit ${i + 1}: no match in original text${lfHint}`), { code: "EDIT_NO_MATCH", toolName: "edit", editIndex: i + 1 });
    }
    if (original.indexOf(oldStr, start + 1) !== -1) {
      if (!includeMatchDetails) {
        throw Object.assign(new Error(`Edit ${i + 1}: match is not unique`), { code: "EDIT_NOT_UNIQUE", toolName: "edit", editIndex: i + 1 });
      }
      throw Object.assign(new Error(`Edit ${i + 1}: match is not unique (${describeEditMatches(original, oldStr)})`), { code: "EDIT_NOT_UNIQUE", toolName: "edit" });
    }
    return { start, end: start + oldStr.length, replacement };
  }).sort((a, b) => a.start - b.start);
  let cursor = 0;
  const chunks: string[] = [];
  for (const { start, end, replacement } of matches) {
    if (start < cursor) throw Object.assign(new Error("Edits have overlapping match intervals in original text"), { code: "EDIT_OVERLAP", toolName: "edit" });
    chunks.push(original.slice(cursor, start), replacement);
    cursor = end;
  }
  return chunks.join("") + original.slice(cursor);
}

export function inspectTextFormat(bytes: Buffer): {
  hasBom: boolean;
  lineEndings: "lf" | "crlf" | "cr" | "mixed" | "none";
} {
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const text = bytes.toString("utf8", hasBom ? 3 : 0);
  let hasCrlf = false;
  let hasLf = false;
  let hasCr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        hasCrlf = true;
        i++;
      } else {
        hasCr = true;
      }
    } else if (ch === 10) {
      hasLf = true;
    }
  }
  const kinds = Number(hasCrlf) + Number(hasLf) + Number(hasCr);
  const lineEndings = kinds === 0 ? "none" : kinds > 1 ? "mixed" : hasCrlf ? "crlf" : hasLf ? "lf" : "cr";
  return { hasBom, lineEndings };
}
