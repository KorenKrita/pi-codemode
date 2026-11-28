import { readFile, stat } from "node:fs/promises";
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
  expandHomePath,
  readLocalFileWithHash,
  resolvePathSymlinkSafe,
  writeIfLocal,
} from "../files/index.ts";
import { DEFAULT_WAIT_FOR_MS, type JobManager } from "../jobs/index.ts";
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
  fileQueue: FileMutationQueue;
  config: CodemodeConfig;
  /** Identifies tool definitions registered by this pi-codemode instance. */
  ownToolMarker: symbol;
}
const READ_PARAMS = Type.Object({
  path: Type.String({ description: "File path to read" }),
  offset: Type.Optional(Type.Integer({ minimum: 1 })),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
});

const READ_OUTPUT_SCHEMA = Type.Object({
  content: Type.String(),
  hash: Type.String(),
  lineCount: Type.Integer(),
});

const WRITE_PARAMS = Type.Object({
  path: Type.String({ description: "File path to write" }),
  content: Type.Optional(Type.String({ description: "Full UTF-8 file content" })),
  undoToken: Type.Optional(Type.String({ description: "Internal one-time host undo token" })),
  expectedHash: Type.Optional(Type.String({ description: "Expected preimage SHA-256 hash or 'absent'" })),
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
  cwd: Type.Optional(Type.String({ description: "Working directory" })),
  mode: Type.Optional(Type.String({ description: "'job' for unified job execution" })),
  timeout: Type.Optional(Type.Number({ minimum: 0.001, description: "Pi-native timeout in seconds" })),
  timeoutMs: Type.Optional(Type.Number({ minimum: 1 })),
  waitForMs: Type.Optional(Type.Number({ minimum: 0 })),
  survive: Type.Optional(Type.Boolean()),
  nothrow: Type.Optional(Type.Boolean()),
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
  const writeParams = tagParams(WRITE_PARAMS);
  const editParams = tagParams(EDIT_PARAMS);
  // 1. Raw `read` override with outputSchema + readOnlyHint (fail-closed in CellRunner)
  pi.registerTool({
    name: "read",
    label: "Read",
    description: "Read raw file text with content hash or attach an image file.",
    parameters: READ_PARAMS,
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const absPath = await resolvePathSymlinkSafe(params.path, ctx.cwd);
      const st = await stat(absPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (st?.isDirectory()) {
        throw new Error(`Cannot read "${params.path}": path is a directory (use find() or find.paths() to list files)`);
      }

      const imageMime = await detectSupportedImageMimeTypeFromFile(absPath).catch(() => null);
      if (imageMime) {
        if (refs.config.images?.blockImages) {
          throw new Error(`Reading image "${params.path}" is disabled by settings.json (images.blockImages: true)`);
        }
        const bytes = await readFile(absPath);
        let finalData = bytes.toString("base64");
        let finalMime = imageMime;
        let dimNote: string | undefined;
        if (refs.config.images?.autoResize !== false) {
          const resized = await resizeImage(bytes, imageMime).catch(() => null);
          if (resized) {
            finalData = resized.data;
            finalMime = resized.mimeType;
            dimNote = formatDimensionNote(resized);
          }
        }
        const noteLine = dimNote ? `\n${dimNote}` : "";
        return {
          content: [
            { type: "text", text: `Read image file ${params.path} (${finalMime}, ${bytes.byteLength} bytes)${noteLine}` },
            { type: "image", data: finalData, mimeType: finalMime },
          ],
          details: { path: params.path, mimeType: finalMime },
        };
      }

      const info = await readLocalFileWithHash(absPath);
      if (!info.exists || info.bytes === null) {
        throw new Error(`File not found: ${params.path}`);
      }
      let rawText: string;
      try {
        rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(info.bytes);
      } catch {
        throw new Error(`Cannot read "${params.path}" as UTF-8 text (binary or non-UTF-8 file; use read.hex() for raw bytes)`);
      }
      const lines = rawText.split(/\r?\n/);
      let content = rawText;
      if (params.offset !== undefined || params.limit !== undefined) {
        const start = Math.max(0, (params.offset ?? 1) - 1);
        const end = params.limit !== undefined ? start + params.limit : lines.length;
        content = lines.slice(start, end).join("\n");
      }
      const MAX_TEXT_SLICE_BYTES = 16 * 1024 * 1024;
      const contentBytes = Buffer.byteLength(content, "utf8");
      if (contentBytes > MAX_TEXT_SLICE_BYTES) {
        const mb = (contentBytes / (1024 * 1024)).toFixed(1);
        throw new Error(
          `File "${params.path}" text slice is ${mb} MB (exceeds 16 MB cell safety limit); pass { offset, limit } to read in pages or use grep().`,
        );
      }
      return {
        content: [{ type: "text", text: content }],
        structuredContent: {
          content,
          hash: info.hash,
          lineCount: lines.length,
        },
        details: { path: params.path, hash: info.hash, lineCount: lines.length },
      };
    },
  });

  // 2. Conditional `write` override (single-acquisition queue + zero-plaintext undoToken)
  const writeDef = {
    name: "write",
    label: "Write",
    description: "Write a file conditionally with expectedHash or consume a host-only undoToken.",
    parameters: writeParams,
    async execute(
      _toolCallId: string,
      params: { path: string; content?: string; undoToken?: string; expectedHash?: string },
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
          const res = await writeIfLocal({
            filePath: absPath,
            bytes: target.targetBytes,
            expectedHash,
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
          return {
            content: [{ type: "text" as const, text: `Undo ${action} ${params.path} (hash=${res.postHash})` }],
            structuredContent: { path: params.path, hash: res.postHash, action } as Record<string, string | number | boolean | null>,
            details: { path: params.path, hash: res.postHash, action } as Record<string, unknown>,
          };
        } catch (err) {
          // NEVER include file content in error text (prevents NestedCallRecorder 500-char error leak, SPEC §5.4).
          const code = err instanceof WriteIfError ? err.code : "IO_ERROR";
          throw new Error(`Undo write failed for ${params.path} (${code})`);
        }
      }

      if (typeof params.content !== "string") {
        throw new Error(`write("${params.path}") requires either content or undoToken`);
      }

      const preInfo = await readLocalFileWithHash(absPath);
      // Pre-mutation undo quota & storage readiness check (SPEC §5.4): refuse BEFORE mutating disk!
      await undoStore.assertCanRecordAsync(preInfo.bytes);
      const expectedHash = params.expectedHash ?? preInfo.hash;
      const nextBytes = Buffer.from(params.content, "utf8");
      const res = await writeIfLocal({
        filePath: absPath,
        bytes: nextBytes,
        expectedHash,
        queue: refs.fileQueue,
        parentQueueAdapter: withFileMutationQueue,
        beforeCommit: async (preBytes) => {
          await undoStore.assertCanRecordAsync(preBytes);
        },
        afterCommit: async (commitRes) => {
          await undoStore.recordMutation({
            branchId,
            toolCallId: refs.getActiveOuterCallId?.() ?? _toolCallId,
            filePath: absPath,
            preHash: commitRes.preHash,
            postHash: commitRes.postHash,
            preBytes: commitRes.preBytes,
          });
        },
      });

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

      const preInfo = await readLocalFileWithHash(absPath);
      if (!preInfo.exists || preInfo.bytes === null) {
        throw new Error(`Cannot edit "${params.path}": file does not exist`);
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

      // Pre-mutation undo quota & storage readiness check (SPEC §5.4): refuse BEFORE mutating disk!
      await undoStore.assertCanRecordAsync(preInfo.bytes);
      const expectedHash = params.expectedHash ?? preInfo.hash;
      const nextBytes = Buffer.from(nextContent, "utf8");
      const res = await writeIfLocal({
        filePath: absPath,
        bytes: nextBytes,
        expectedHash,
        queue: refs.fileQueue,
        parentQueueAdapter: withFileMutationQueue,
        beforeCommit: async (preBytes) => {
          await undoStore.assertCanRecordAsync(preBytes);
        },
        afterCommit: async (commitRes) => {
          await undoStore.recordMutation({
            branchId,
            toolCallId: refs.getActiveOuterCallId?.() ?? _toolCallId,
            filePath: absPath,
            preHash: commitRes.preHash,
            postHash: commitRes.postHash,
            preBytes: commitRes.preBytes,
          });
        },
      });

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
      const waitForMs = params.waitForMs ?? DEFAULT_WAIT_FOR_MS;

      const killAfterMs =
        params.timeoutMs ?? (params.timeout !== undefined ? Math.max(1, Math.round(params.timeout * 1000)) : undefined);
      const handle = await jobManager.launch({
        command: params.command,
        cwd: params.cwd ? resolve(ctx.cwd, expandHomePath(params.cwd)) : ctx.cwd,
        branchId,
        killAfterMs,
        waitForMs,
        survive: Boolean(params.survive),
        allowUnsafeLinuxSurvive: refs.config.allowUnsafeLinuxSurvive,
        shellPath: refs.config.shellPath,
        signal,
        onJobLaunched: refs.onJobLaunched,
      });

      const initial = handle.initial;
      if (initial.outcome !== "finished") {
        // NEVER fabricate exit 0! Omit exit_code and report truthful launched status (SPEC §6.1).
        const text = `launched ${handle.jobId}; exit unknown`;
        const structured: Record<string, string | number | boolean | null> = {
          jobId: handle.jobId,
          status: initial.status === "running" ? "running" : "detached",
          ...(handle.detached ? { detached: true } : {}),
          output: initial.tail ?? "",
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
      const output = initial.tail ?? "";
      const killedBy = initial.receipt?.killedBy;
      const wasKilled = initial.status === "killed" || Boolean(killedBy);
      const nonZero = (exitCode !== 0 || wasKilled) && !params.nothrow;

      if (nonZero) {
        const statusInfo = wasKilled
          ? `, status=${initial.status}${killedBy ? `, killedBy=${killedBy}` : ""}`
          : "";
        const safeOutput = output ? redactLedgerDetail(output, Math.max(output.length + 64, 4096)) : "";
        throw new Error(
          `Command failed (job=${handle.jobId}, exit_code=${exitCode ?? "signal"}${statusInfo})${safeOutput ? `:\n${safeOutput}` : ""}`,
        );
      }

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
        output,
      };
      return {
        content: [{ type: "text" as const, text: output || `(exited ${exitCode ?? 0})` }],
        structuredContent: structured,
        details: {
          jobId: handle.jobId,
          exitCode,
        },
      };
    },
  });

  // Expose schema constant to satisfy unused check & external inspection
  void READ_OUTPUT_SCHEMA;

  return { ownSourceTag };
}

/**
 * Verifies whether pi-codemode's own `write`/`edit` override is the active owner
 * under Pi's first-one-wins cross-extension tool resolution (SPEC §5.1).
 */
export function checkOwnFileOverrideActive(
  pi: ExtensionAPI,
  toolName: "write" | "edit",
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
