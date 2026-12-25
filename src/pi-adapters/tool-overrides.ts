import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  detectSupportedImageMimeTypeFromFile,
  formatDimensionNote,
  resizeImage,
  withFileMutationQueue,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  ABSENT_PREIMAGE,
  FileMutationQueue,
  UndoStore,
  WriteIfError,
  applyEdits,
  editNotFoundError,
  expandHomePath,
  makeFileToolError,
  readBlockedImageError,
  readCorruptImageError,
  readDirError,
  readLimitError,
  readLocalFileWithHash,
  readNonUtf8Error,
  readNotFoundError,
  resolvePathSymlinkSafe,
  sniffSupportedImageSignature,
  validateImageStructure,
  writeIfLocal,
  writeInvalidBase64Error,
} from "../files/index.ts";
import { checkSurviveSupport, DEFAULT_WAIT_FOR_MS, formatArgvCommand, MAX_ERROR_MESSAGE_OUTPUT_BYTES, MAX_JS_OUTPUT_BYTES, MAX_STDIN_BYTES, MAX_TAIL_BYTES, sliceTail, type JobManager } from "../jobs/index.ts";
import { readTextRange } from "../files/read-range.ts";
import { redactLedgerDetail } from "../execution/ledger.ts";
import type { CodemodeConfig } from "./config.ts";

export interface OverrideRuntimeRefs {
  getSessionId: () => string;
  getBranchId: () => string;
  getBranchAncestorIds?: () => ReadonlySet<string>;
  createUndoBranchFilter?: () => (meta: { branchId: string; toolCallId?: string }) => boolean;
  getActiveOuterCallId?: () => string | null;
  getUndoStore: () => UndoStore;
  getJobManager: () => JobManager;
  onJobLaunched?: (jobId: string) => void;
  captureMutationGen?: () => number;
  onFileMutated?: (absPath: string, postHash?: string, expectedGen?: number) => Promise<void> | void;
  hasFindTool?: () => boolean;
  fileQueue: FileMutationQueue;
  config: CodemodeConfig;
  /** Identifies tool definitions registered by this pi-codemode instance. */
  ownToolMarker: symbol;
}
const READ_PARAMS = Type.Object({
  path: Type.String({ description: "File path to read" }),
  offset: Type.Optional(Type.Integer({ minimum: 1 })),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  hex: Type.Optional(Type.Boolean({ description: "Read raw byte slice encoded as lowercase hex" })),
  offsetBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 0 })),
});

const READ_OUTPUT_SCHEMA = Type.Object({
  content: Type.String(),
  hash: Type.String(),
  lineCount: Type.Integer(),
});

const makeCodedError = makeFileToolError;

function decodeStrictBase64(raw: string, path: string): Buffer {
  const cleaned = raw.replace(/[\r\n\t ]+/g, "");
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw writeInvalidBase64Error(path);
  }
  return Buffer.from(cleaned, "base64");
}

const WRITE_PARAMS = Type.Object({
  path: Type.String({ description: "File path to write" }),
  content: Type.Optional(Type.String({ description: "Full UTF-8 file content" })),
  contentBase64: Type.Optional(Type.String({ description: "Full binary file content encoded as base64" })),
  undoToken: Type.Optional(Type.String({ description: "Internal one-time host undo token" })),
  expectedHash: Type.Optional(Type.String({ description: "Expected preimage SHA-256 hash or 'absent'" })),
  mutationOp: Type.Optional(Type.Union([Type.Literal("write"), Type.Literal("modify")])),
});

const EDIT_PARAMS = Type.Object({
  path: Type.String({ description: "File path to edit" }),
  content: Type.Optional(Type.String({ description: "Precomputed replacement content" })),
  oldText: Type.Optional(Type.String({ description: "Exact unique text to replace" })),
  newText: Type.Optional(Type.String({ description: "Replacement text" })),
  edits: Type.Optional(
    Type.Array(
      Type.Object({
        oldText: Type.String({ description: "Exact unique text to replace" }),
        newText: Type.String({ description: "Replacement text" }),
      }),
      { description: "Pi-native batch edits array" },
    ),
  ),
  expectedHash: Type.Optional(Type.String({ description: "Expected preimage SHA-256 hash" })),
});

const BASH_PARAMS = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  argv: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Direct exec argv without shell parsing (shell: false); command must match canonical escaped argv" })),
  stdin: Type.Optional(Type.String({ description: "UTF-8 text piped to process stdin (up to 16 MiB)" })),
  cwd: Type.Optional(Type.String({ description: "Working directory" })),
  mode: Type.Optional(Type.String({ description: "'job' for unified job execution" })),
  timeout: Type.Optional(Type.Number({ minimum: 0.001, description: "Pi-native timeout in seconds" })),
  timeoutMs: Type.Optional(Type.Number({ minimum: 1 })),
  waitForMs: Type.Optional(Type.Number({ minimum: 0 })),
  survive: Type.Optional(Type.Boolean()),
  coldWake: Type.Optional(Type.Boolean()),
  nothrow: Type.Optional(Type.Boolean()),
  quiet: Type.Optional(Type.Boolean()),
});
/**
 * Registers pi-codemode's owned overrides for `read`, `write`, `edit`, and sole
 * job-mode `bash` so nested calls retain native T3 tool names, permission gates,
 * single-acquisition mutation queuing, zero-plaintext undoToken handling, and
 * truthful `launched <id>; exit unknown` job status (SPEC §1.4, §5.1, §5.4, §6.1).
 */
export function registerToolOverrides(pi: ExtensionAPI, refs: OverrideRuntimeRefs): {
  ownSourceTag: string;
} {
  const ownSourceTag = `pi-codemode:${refs.ownToolMarker.description ?? "override"}`;
  const tagParams = <T extends object>(schema: T): T => {
    const clone = Object.assign(Object.create(Object.getPrototypeOf(schema)), schema);
    Object.defineProperty(clone, refs.ownToolMarker, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return clone;
  };
  const readParams = tagParams(READ_PARAMS);
  const writeParams = tagParams(WRITE_PARAMS);
  const editParams = tagParams(EDIT_PARAMS);
  // 1. Raw `read` override with structuredContent + readOnlyHint (fail-closed in CellRunner)
  pi.registerTool({
    name: "read",
    label: "Read",
    description: "Read raw file text with content hash or attach an image file.",
    parameters: readParams,
    outputSchema: READ_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const absPath = await resolvePathSymlinkSafe(params.path, ctx.cwd);
      const errToolName = params.hex ? "read.hex" : "read";
      const st = await stat(absPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        if (err && typeof err === "object" && !("toolName" in err)) {
          Object.assign(err, { toolName: errToolName });
        }
        throw err;
      });
      if (st?.isDirectory()) {
        throw readDirError(params.path, !(refs.hasFindTool && !refs.hasFindTool()), errToolName);
      }
      if (params.hex) {
        if (!st) {
          throw readNotFoundError(params.path, "read.hex");
        }
        const start = params.offsetBytes ?? 0;
        const maxBytes = Math.min(params.maxBytes ?? 65536, 1024 * 1024);
        const fh = await open(absPath, "r");
        let slice: Buffer;
        try {
          const available = Math.max(0, st.size - start);
          const toRead = Math.min(maxBytes, available);
          if (toRead === 0) {
            slice = Buffer.alloc(0);
          } else {
            const buf = Buffer.alloc(toRead);
            const { bytesRead } = await fh.read(buf, 0, toRead, start);
            slice = buf.subarray(0, bytesRead);
          }
        } finally {
          await fh.close().catch(() => {});
        }
        const hex = slice.toString("hex");
        return {
          content: [{ type: "text", text: hex }],
          structuredContent: {
            hex,
            bytes: slice.byteLength,
            totalBytes: st.size,
            offsetBytes: start,
          },
          details: { path: params.path, bytes: slice.byteLength, totalBytes: st.size, offsetBytes: start },
        };
      }

      let imageMime = await detectSupportedImageMimeTypeFromFile(absPath).catch(() => null);
      if (!imageMime && st?.isFile() && st.size >= 3) {
        const fh = await open(absPath, "r").catch(() => null);
        if (fh) {
          try {
            const hdr = Buffer.alloc(Math.min(4100, st.size));
            const { bytesRead } = await fh.read(hdr, 0, hdr.length, 0);
            imageMime = sniffSupportedImageSignature(hdr.subarray(0, bytesRead));
          } finally {
            await fh.close().catch(() => {});
          }
        }
      }
      if (imageMime) {
        if (refs.config.images?.blockImages) {
          throw readBlockedImageError(params.path);
        }
        const bytes = await readFile(absPath);
        if (!validateImageStructure(imageMime, bytes)) {
          throw readCorruptImageError(params.path, imageMime);
        }
        let finalData = bytes.toString("base64");
        let finalMime = imageMime;
        let dimNote: string | undefined;
        let resizedInfo: { originalWidth: number; originalHeight: number; width: number; height: number; wasResized: boolean } | null = null;
        if (refs.config.images?.autoResize !== false) {
          const resized = await resizeImage(bytes, imageMime).catch(() => null);
          if (!resized) {
            throw readCorruptImageError(params.path, imageMime);
          }
          finalData = resized.data;
          finalMime = resized.mimeType;
          dimNote = formatDimensionNote(resized);
          resizedInfo = {
            originalWidth: resized.originalWidth,
            originalHeight: resized.originalHeight,
            width: resized.width,
            height: resized.height,
            wasResized: resized.wasResized,
          };
        } else {
          // Verify pixel decoding succeeds even when autoResize is disabled; keep original bytes unresized.
          const decoded = await resizeImage(bytes, imageMime, {
            maxWidth: Number.MAX_SAFE_INTEGER,
            maxHeight: Number.MAX_SAFE_INTEGER,
            maxBytes: Number.MAX_SAFE_INTEGER,
          }).catch(() => null);
          if (!decoded) {
            throw readCorruptImageError(params.path, imageMime);
          }
          resizedInfo = {
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            width: decoded.originalWidth,
            height: decoded.originalHeight,
            wasResized: false,
          };
        }
        const encodedBytes = (resizedInfo?.wasResized || finalMime !== imageMime) ? Buffer.from(finalData, "base64").byteLength : bytes.byteLength;
        const scale = resizedInfo?.wasResized && resizedInfo.width > 0 ? Number((resizedInfo.originalWidth / resizedInfo.width).toFixed(4)) : undefined;
        const imageMeta: Record<string, unknown> = {
          mimeType: finalMime,
          bytes: encodedBytes,
          ...(encodedBytes !== bytes.byteLength ? { originalBytes: bytes.byteLength } : {}),
          ...(resizedInfo ? {
            width: resizedInfo.width,
            height: resizedInfo.height,
            originalWidth: resizedInfo.originalWidth,
            originalHeight: resizedInfo.originalHeight,
            wasResized: resizedInfo.wasResized,
            ...(scale !== undefined ? { scale } : {}),
          } : {}),
        };
        const noteLine = dimNote ? `\n${dimNote}` : "";
        return {
          content: [
            { type: "text", text: `Read image file ${params.path} (${finalMime}, ${bytes.byteLength} bytes)${noteLine}` },
            { type: "image", data: finalData, mimeType: finalMime },
          ],
          details: { path: params.path, mimeType: finalMime, imageMeta },
        };
      }

      if (st?.isFile() && st.size >= 64 * 1024 && (params.offset !== undefined || params.limit !== undefined)) {
        const page = await readTextRange(absPath, params.offset ?? 1, params.limit);
        return {
          content: [{ type: "text", text: page.content }],
          structuredContent: page,
          details: { path: params.path, hash: page.hash, lineCount: page.lineCount },
        };
      }
      const info = await readLocalFileWithHash(absPath);
      if (!info.exists || info.bytes === null) {
        throw readNotFoundError(params.path, "read");
      }
      let rawText: string;
      try {
        rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(info.bytes);
      } catch {
        throw readNonUtf8Error(params.path);
      }
      const lines = rawText.split(/\r?\n/);
      let content = rawText;
      let selectedLineCount: number | undefined;
      if (params.offset !== undefined || params.limit !== undefined) {
        const start = Math.max(0, (params.offset ?? 1) - 1);
        const end = params.limit !== undefined ? start + params.limit : lines.length;
        const sliced = lines.slice(start, end);
        content = sliced.join("\n");
        selectedLineCount = sliced.length;
      }
      const MAX_TEXT_SLICE_BYTES = 16 * 1024 * 1024;
      const contentBytes = Buffer.byteLength(content, "utf8");
      if (contentBytes > MAX_TEXT_SLICE_BYTES) {
        const mb = (contentBytes / (1024 * 1024)).toFixed(1);
        throw readLimitError(params.path, mb);
      }
      const structuredContent: Record<string, string | number> = {
        content,
        hash: info.hash,
        lineCount: lines.length,
      };
      if (selectedLineCount !== undefined) structuredContent.selectedLineCount = selectedLineCount;
      return {
        content: [{ type: "text", text: content }],
        structuredContent,
        details: { path: params.path, hash: info.hash, lineCount: lines.length },
      };
    },
  });

  // 2. Conditional `write` override (single-acquisition queue + zero-plaintext undoToken)
  const writeDef = {
    name: "write",
    label: "Write",
    description: "Write a UTF-8 file atomically (supports optional expectedHash preimage guard).",
    parameters: writeParams,
    async execute(
      _toolCallId: string,
      params: { path: string; content?: string; contentBase64?: string; undoToken?: string; expectedHash?: string; mutationOp?: "write" | "modify" },
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { cwd: string },
    ) {
      const absPath = await resolvePathSymlinkSafe(params.path, ctx.cwd);
      const sessionId = refs.getSessionId();
      const branchId = refs.getBranchId();
      const undoStore = refs.getUndoStore();

      // Path A: privacy-preserving undo via one-time host-only token (NEVER echoes file bytes in errors!).
      if (params.undoToken !== undefined) {
        let target;
        try {
          target = undoStore.consumeUndoToken({
            token: params.undoToken,
            sessionId,
            filePath: absPath,
          });
        } catch (err) {
          throw new Error(
            `Undo token rejected for ${params.path}: ${err instanceof Error ? err.message : "invalid token"}`,
          );
        }

        // NEVER allow caller params.expectedHash to override the chain-validated target.expectedHash!
        if (params.expectedHash !== undefined && params.expectedHash !== target.expectedHash) {
          throw new Error(`Undo write failed for ${params.path} (HASH_MISMATCH)`);
        }
        const expectedHash = target.expectedHash;
        try {
          const mutGen = refs.captureMutationGen?.();
          const res = await writeIfLocal({
            filePath: absPath,
            bytes: target.targetBytes,
            expectedHash,
            ...(target.targetPath ? { expectedTargetPath: target.targetPath } : {}),
            queue: refs.fileQueue,
            parentQueueAdapter: withFileMutationQueue,
            beforeCommit: async () => {
              const chainCurrent = await undoStore.isTokenChainCurrent({
                undoEntryIds: target.undoEntryIds,
                filePath: absPath,
                branchId,
                branchAncestorIds: refs.getBranchAncestorIds?.(),
                branchFilter: refs.createUndoBranchFilter?.(),
              });
              if (!chainCurrent) {
                throw new WriteIfError("HASH_MISMATCH", "Undo token chain invalidated by concurrent mutation");
              }
            },
            afterCommit: async () => {
              await undoStore.commitUndo(target.undoEntryIds);
            },
          });
          const action = target.targetBytes === null ? "deleted" : "restored";
          await refs.onFileMutated?.(absPath, res.postHash, mutGen);
          return {
            content: [{ type: "text" as const, text: `Undo ${action} ${params.path} (hash=${res.postHash})` }],
            structuredContent: { path: params.path, hash: res.postHash, action } as Record<string, string | number | boolean | null>,
            details: { path: params.path, hash: res.postHash, action } as Record<string, unknown>,
          };
        } catch (err) {
          // NEVER include file content in error text (prevents NestedCallRecorder 500-char error leak, SPEC §5.4).
          if (err instanceof WriteIfError && err.code === "POST_COMMIT_FAILED") throw err;
          const code = err instanceof WriteIfError ? err.code : "IO_ERROR";
          throw new Error(`Undo write failed for ${params.path} (${code})`);
        }
      }

      const hasText = typeof params.content === "string";
      const hasBase64 = typeof params.contentBase64 === "string";
      if (hasText && hasBase64) {
        throw makeCodedError(`write("${params.path}") cannot specify both content and contentBase64`, { code: "EINVAL", toolName: "write" });
      }
      if (!hasText && !hasBase64) {
        throw makeCodedError(`write("${params.path}") requires content, contentBase64, or undoToken`, { code: "EINVAL", toolName: "write" });
      }

      const mutGen = refs.captureMutationGen?.();
      const preInfo = await readLocalFileWithHash(absPath);
      const expectedHash = params.expectedHash ?? preInfo.hash;
      const nextBytes = hasBase64 ? decodeStrictBase64(params.contentBase64!, params.path) : Buffer.from(params.content!, "utf8");
      const res = await writeIfLocal({
        filePath: absPath,
        bytes: nextBytes,
        expectedHash,
        queue: refs.fileQueue,
        parentQueueAdapter: withFileMutationQueue,
        aroundCommit: async (commitRes, commit, targetPath) => {
          if (commitRes.preHash === commitRes.postHash) return commit();
          return undoStore.recordMutationAround({
            branchId,
            toolCallId: refs.getActiveOuterCallId?.() ?? _toolCallId,
            filePath: absPath,
            targetPath,
            preHash: commitRes.preHash,
            postHash: commitRes.postHash,
            preBytes: commitRes.preBytes,
            op: hasBase64 ? "write_bytes" : (params.mutationOp === "modify" ? "modify" : "write"),
          }, commit);
        },
      });

      await refs.onFileMutated?.(absPath, res.postHash, mutGen);
      return {
        content: [
          {
            type: "text" as const,
            text: `${res.preHash === ABSENT_PREIMAGE ? "Created" : "Wrote"} ${params.path} (${nextBytes.byteLength} bytes)`,
          },
        ],
        structuredContent: {
          path: params.path,
          hash: res.postHash,
          preHash: res.preHash,
          bytes: nextBytes.byteLength,
        } as Record<string, string | number | boolean | null>,
        details: { path: params.path, hash: res.postHash, bytes: nextBytes.byteLength } as Record<string, unknown>,
      };
    },
  };
  (writeDef as Record<symbol, unknown>)[refs.ownToolMarker] = ownSourceTag;
  pi.registerTool(writeDef);

  // 3. Conditional `edit` override
  const editDef = {
    name: "edit",
    label: "Edit",
    description: "Edit a file conditionally with expectedHash.",
    parameters: editParams,
    async execute(
      _toolCallId: string,
      params: {
        path: string;
        content?: string;
        oldText?: string;
        newText?: string;
        edits?: Array<{ oldText: string; newText: string }>;
        expectedHash?: string;
      },
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { cwd: string },
    ) {
      const absPath = await resolvePathSymlinkSafe(params.path, ctx.cwd);
      const branchId = refs.getBranchId();
      const undoStore = refs.getUndoStore();

      const mutGen = refs.captureMutationGen?.();
      const preInfo = await readLocalFileWithHash(absPath);
      if (!preInfo.exists || preInfo.bytes === null) {
        throw editNotFoundError(params.path);
      }

      let nextContent: string;
      if (typeof params.content === "string") {
        nextContent = params.content;
      } else if (Array.isArray(params.edits) && params.edits.length > 0) {
        const original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(preInfo.bytes);
        const tuples: Array<[string, string]> = params.edits.map((e) => [e.oldText, e.newText]);
        nextContent = applyEdits(original, tuples);
      } else if (typeof params.oldText === "string" && typeof params.newText === "string") {
        const original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(preInfo.bytes);
        nextContent = applyEdits(original, [[params.oldText, params.newText]]);
      } else {
        throw new Error(`edit("${params.path}") requires content, edits[], or oldText + newText`);
      }

      const expectedHash = params.expectedHash ?? preInfo.hash;
      const nextBytes = Buffer.from(nextContent, "utf8");
      const res = await writeIfLocal({
        filePath: absPath,
        bytes: nextBytes,
        expectedHash,
        queue: refs.fileQueue,
        parentQueueAdapter: withFileMutationQueue,
        aroundCommit: async (commitRes, commit, targetPath) => {
          if (commitRes.preHash === commitRes.postHash) return commit();
          return undoStore.recordMutationAround({
            branchId,
            toolCallId: refs.getActiveOuterCallId?.() ?? _toolCallId,
            filePath: absPath,
            targetPath,
            preHash: commitRes.preHash,
            postHash: commitRes.postHash,
            preBytes: commitRes.preBytes,
            op: "edit",
          }, commit);
        },
      });

      await refs.onFileMutated?.(absPath, res.postHash, mutGen);
      return {
        content: [{ type: "text" as const, text: `Edited ${params.path} (${nextBytes.byteLength} bytes)` }],
        structuredContent: {
          path: params.path,
          hash: res.postHash,
          preHash: res.preHash,
          bytes: nextBytes.byteLength,
        },
        details: { path: params.path, hash: res.postHash, bytes: nextBytes.byteLength },
      };
    },
  };
  (editDef as Record<symbol, unknown>)[refs.ownToolMarker] = ownSourceTag;
  pi.registerTool(editDef);

  // 4. Sole job-mode `bash` override (replaces extensions/bg; SPEC §6.1)
  pi.registerTool({
    name: "bash",
    label: "Bash",
    description: "Execute a shell command through pi-codemode's unified job supervisor.",
    parameters: BASH_PARAMS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const jobManager = refs.getJobManager();
      const branchId = refs.getBranchId();
      const waitForMs = params.waitForMs ?? refs.config.defaultWaitForMs ?? DEFAULT_WAIT_FOR_MS;

      const killAfterMs =
        params.timeoutMs ?? (params.timeout !== undefined ? Math.max(1, Math.round(params.timeout * 1000)) : undefined);
      const coldWakeEligible =
        params.coldWake === true &&
        refs.config.t3ColdWake &&
        Boolean(refs.config.t3ThreadId) &&
        Boolean(refs.config.t3BinPath) &&
        checkSurviveSupport({
          platform: process.platform,
          allowUnsafeLinuxSurvive: refs.config.allowUnsafeLinuxSurvive,
        }).supported;
      if (params.argv !== undefined) {
        if (!Array.isArray(params.argv) || params.argv.length === 0 || typeof params.argv[0] !== "string" || !params.argv[0].trim()) {
          throw makeCodedError("bash argv must be a non-empty string array with a non-empty executable", { code: "INVALID_OPTION", toolName: "bash" });
        }
        for (const arg of params.argv) {
          if (typeof arg !== "string" || arg.includes("\0")) {
            throw makeCodedError("bash argv elements must be strings without NUL bytes", { code: "INVALID_OPTION", toolName: "bash" });
          }
        }
        if (params.command !== formatArgvCommand(params.argv)) {
          throw makeCodedError("bash command must match the canonical shell-escaped form of argv", { code: "INVALID_OPTION", toolName: "bash" });
        }
      }
      if (params.stdin !== undefined) {
        const stdinLen = Buffer.byteLength(params.stdin, "utf8");
        if (stdinLen > MAX_STDIN_BYTES) {
          throw makeCodedError(`bash stdin exceeds ${MAX_STDIN_BYTES} byte limit (${stdinLen} bytes)`, { code: "INVALID_OPTION", toolName: "bash" });
        }
      }
      const handle = await jobManager.launch({
        command: params.command,
        ...(params.argv ? { argv: params.argv } : {}),
        ...(params.stdin !== undefined ? { stdin: params.stdin } : {}),
        cwd: params.cwd ? resolve(ctx.cwd, expandHomePath(params.cwd)) : ctx.cwd,
        branchId,
        killAfterMs,
        waitForMs,
        survive: coldWakeEligible ? true : Boolean(params.survive),
        quiet: Boolean(params.quiet),
        ...(coldWakeEligible && refs.config.t3ThreadId && refs.config.t3BinPath
          ? {
              coldWake: {
                threadId: refs.config.t3ThreadId,
                t3BinPath: refs.config.t3BinPath,
                homeDir: homedir(),
                ...(refs.config.t3HomeDir ? { t3HomeDir: refs.config.t3HomeDir } : {}),
              },
            }
          : {}),
        allowUnsafeLinuxSurvive: refs.config.allowUnsafeLinuxSurvive,
        shellPath: refs.config.shellPath,
        signal,
        onJobLaunched: refs.onJobLaunched,
      });

      const initial = handle.initial;
      if (initial.outcome === "cancelled") {
        throw makeCodedError(`Command cancelled (job=${handle.jobId})`, {
          code: "ECANCELLED",
          toolName: "bash",
          jobId: handle.jobId,
          status: initial.status,
          state: initial.status,
        });
      }
      if (initial.outcome !== "finished") {
        // NEVER fabricate exit 0! Omit exit_code and report truthful launched status (SPEC §6.1).
        const text = `launched ${handle.jobId}; exit unknown`;
        const structured: Record<string, string | number | boolean | null> = {
          jobId: handle.jobId,
          status: initial.status === "running" ? "running" : "detached",
          ...(handle.detached ? { detached: true } : {}),
          ...(handle.coldWake ? { coldWake: true } : {}),
          output: params.quiet ? "" : (initial.tail ?? ""),
        };
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: structured,
          details: {
            jobId: handle.jobId,
            status: initial.status,
            detached: handle.detached,
          },
        };
      }

      const exitCode = initial.receipt?.exitCode ?? null;
      const tailOutput = initial.tail ?? "";
      const output = initial.output ?? tailOutput;
      const killedBy = initial.receipt?.killedBy;
      const signalName = initial.receipt?.signal;
      const wasKilled = initial.status === "killed" || Boolean(killedBy) || Boolean(signalName);
      const nonZero = (exitCode !== 0 || wasKilled) && !params.nothrow;

      if (nonZero) {
        const statusInfo = wasKilled
          ? `, status=${initial.status}${killedBy ? `, killedBy=${killedBy}` : ""}`
          : "";
        const exitInfo = exitCode !== null && exitCode !== undefined ? `, exit_code=${exitCode}` : (!wasKilled ? ", exit_code=unknown" : "");
        const quiet = Boolean(params.quiet);
        let safeOutput = "";
        let msgOutput = "";
        let outputClipped = false;
        const rawNonZeroOutput = initial.receipt?.truncated ? tailOutput : output;
        if (!quiet && rawNonZeroOutput) {
          let rawForRedaction = rawNonZeroOutput;
          let droppedLeadingFragment = false;
          if (initial.receipt?.truncated) {
            const firstNl = rawForRedaction.indexOf("\n");
            if (firstNl >= 0 && firstNl < rawForRedaction.length - 1) {
              // Drop the partial first line severed by the raw tail boundary so key=value
              // secret prefixes cut off before the window cannot leak unredacted values.
              rawForRedaction = rawForRedaction.slice(firstNl + 1);
              droppedLeadingFragment = true;
            } else {
              const ws = /\s/.exec(rawForRedaction);
              if (ws && ws.index < rawForRedaction.length - 1) {
                rawForRedaction = rawForRedaction.slice(ws.index + 1);
                droppedLeadingFragment = true;
              }
            }
          }
          const redacted = redactLedgerDetail(rawForRedaction, Number.MAX_SAFE_INTEGER);
          const redactedBuf = Buffer.from(redacted, "utf8");
          const truncPrefix = "… (truncated)\n";
          const truncPrefixBytes = Buffer.byteLength(truncPrefix, "utf8");
          const needsClip =
            redactedBuf.byteLength > MAX_JS_OUTPUT_BYTES ||
            (droppedLeadingFragment && redactedBuf.byteLength + truncPrefixBytes > MAX_JS_OUTPUT_BYTES);
          if (needsClip) {
            const tailBudget = Math.max(0, MAX_JS_OUTPUT_BYTES - truncPrefixBytes);
            let start = Math.max(0, redactedBuf.byteLength - tailBudget);
            while (start < redactedBuf.byteLength && (redactedBuf[start]! & 0xc0) === 0x80) start++;
            let tail = redactedBuf.subarray(start).toString("utf8");
            const nl = tail.indexOf("\n");
            if (nl >= 0 && nl < 256 && nl < tail.length - 1) tail = tail.slice(nl + 1);
            safeOutput = `${truncPrefix}${tail}`;
            outputClipped = true;
          } else if (droppedLeadingFragment) {
            safeOutput = `${truncPrefix}${redacted}`;
            outputClipped = true;
          } else {
            safeOutput = redacted;
          }
          const safeBuf = Buffer.from(safeOutput, "utf8");
          if (safeBuf.byteLength > MAX_ERROR_MESSAGE_OUTPUT_BYTES) {
            let shortTail = sliceTail(safeBuf, { bytes: MAX_ERROR_MESSAGE_OUTPUT_BYTES });
            const nl = shortTail.indexOf("\n");
            if (nl >= 0 && nl < 256 && nl < shortTail.length - 1) shortTail = shortTail.slice(nl + 1);
            msgOutput = `… (truncated)\n${shortTail}`;
          } else {
            msgOutput = safeOutput;
          }
        }
        throw makeCodedError(
          `Command failed (job=${handle.jobId}${exitInfo}${statusInfo}${signalName ? `, signal=${signalName}` : ""})${quiet ? " (quiet)" : msgOutput ? `:\n${msgOutput}` : ""}`,
          {
            code: wasKilled ? (killedBy === "timeout" ? "ETIMEDOUT" : "EKILLED") : "EXIT_NONZERO",
            toolName: "bash",
            jobId: handle.jobId,
            exitCode,
            status: initial.status,
            state: initial.status,
            output: quiet ? "" : safeOutput,
            truncated: Boolean(initial.receipt?.truncated) || outputClipped,
            ...(typeof initial.receipt?.outputBytes === "number" ? { outputBytes: initial.receipt.outputBytes } : {}),
            ...(initial.receipt?.logWrapped ? { logWrapped: true } : {}),
            ...(!quiet && initial.outputLogPath ? { outputLogPath: initial.outputLogPath } : {}),
            ...(killedBy ? { killedBy } : {}),
            ...(initial.receipt?.signal ? { signal: initial.receipt.signal } : {}),
          },
        );
      }

      const visibleOutput = params.quiet ? "" : output;
      const structured: Record<string, string | number | boolean | null> = {
        jobId: handle.jobId,
        status: initial.status,
        exitCode,
        exit_code: exitCode,
        ...(wasKilled || initial.receipt?.signal || initial.receipt?.killedBy
          ? {
              signal: initial.receipt?.signal ?? null,
              killedBy: initial.receipt?.killedBy ?? null,
            }
          : {}),
        output: visibleOutput,
        truncated: Boolean(initial.receipt?.truncated),
        ...(typeof initial.receipt?.outputBytes === "number" ? { outputBytes: initial.receipt.outputBytes } : {}),
        ...(initial.receipt?.logWrapped ? { logWrapped: true } : {}),
        ...(!params.quiet && initial.outputLogPath ? { outputLogPath: initial.outputLogPath } : {}),
      };
      const completion = wasKilled
        ? `(${["terminated", killedBy ?? (initial.status === "killed" ? "killed" : undefined), signalName].filter(Boolean).join(": ")})`
        : `(exited ${exitCode ?? "unknown"})`;
      const MAX_BASH_TEXT_FALLBACK_CHARS = 48_000;
      const formatBashTextFallback = (text: string): string => {
        if (text.length <= MAX_BASH_TEXT_FALLBACK_CHARS) return text;
        const suffixFor = (n: number) => `\n… (truncated ${n} chars in text fallback; full output in structuredContent)`;
        const cut = Math.max(0, MAX_BASH_TEXT_FALLBACK_CHARS - suffixFor(text.length).length);
        return `${text.slice(0, cut)}${suffixFor(text.length - cut)}`;
      };
      const fallbackText = params.quiet
        ? `${completion} (quiet)`
        : !visibleOutput
          ? completion
          : formatBashTextFallback(visibleOutput);
      return {
        content: [{ type: "text" as const, text: fallbackText }],
        structuredContent: structured,
        details: {
          jobId: handle.jobId,
          exitCode,
        },
      };
    },
  });

  // Expose schema constant to satisfy unused check & external inspection

  return { ownSourceTag };
}

/**
 * Verifies whether pi-codemode's own `write`/`edit` override is the active owner
 * under Pi's first-one-wins cross-extension tool resolution (SPEC §5.1).
 */
export function checkOwnFileOverrideActive(
  pi: ExtensionAPI,
  toolName: "read" | "write" | "edit",
  extensionPathHint?: string,
  ownToolMarker?: symbol,
): boolean {
  const all = pi.getAllTools?.() ?? [];
  const tool = all.find((t) => t.name === toolName);
  if (!tool) return false;
  if (ownToolMarker) {
    const params = tool.parameters as Record<symbol, unknown> | undefined;
    if (params && params[ownToolMarker] === true) return true;
    if (extensionPathHint) return tool.sourceInfo?.path === extensionPathHint;
    return false;
  }
  if (!extensionPathHint) {
    // Legacy callers without ownToolMarker or extensionPathHint
    return tool.sourceInfo?.source !== "builtin";
  }
  return tool.sourceInfo?.path === extensionPathHint;
}
