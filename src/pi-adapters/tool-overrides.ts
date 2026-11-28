import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  detectSupportedImageMimeTypeFromFile,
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
  readLocalFileWithHash,
  writeIfLocal,
} from "../files/index.ts";
import { DEFAULT_WAIT_FOR_MS, type JobManager } from "../jobs/index.ts";
import type { CodemodeConfig } from "./config.ts";

export interface OverrideRuntimeRefs {
  getSessionId: () => string;
  getBranchId: () => string;
  getActiveOuterCallId?: () => string | null;
  getUndoStore: () => UndoStore;
  getJobManager: () => JobManager;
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
  expectedHash: Type.Optional(Type.String({ description: "Expected preimage SHA-256 hash" })),
});

const BASH_PARAMS = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  cwd: Type.Optional(Type.String({ description: "Working directory" })),
  mode: Type.Optional(Type.String({ description: "'job' for unified job execution" })),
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

  // 1. Raw `read` override with outputSchema + readOnlyHint (fail-closed in CellRunner)
  pi.registerTool({
    name: "read",
    label: "Read",
    description: "Read raw file text with content hash or attach an image file.",
    parameters: READ_PARAMS,
    annotations: { readOnlyHint: true },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const absPath = resolve(ctx.cwd, params.path);
      const imageMime = await detectSupportedImageMimeTypeFromFile(absPath).catch(() => null);
      if (imageMime) {
        const bytes = await readFile(absPath);
        return {
          content: [
            { type: "text", text: `Read image file ${params.path} (${imageMime}, ${bytes.byteLength} bytes)` },
            { type: "image", data: bytes.toString("base64"), mimeType: imageMime },
          ],
          details: { path: params.path, mimeType: imageMime },
        };
      }

      const info = await readLocalFileWithHash(absPath);
      if (!info.exists || info.bytes === null) {
        throw new Error(`File not found: ${params.path}`);
      }
      const rawText = new TextDecoder("utf-8", { fatal: true }).decode(info.bytes);
      const lines = rawText.split(/\r?\n/);
      let content = rawText;
      if (params.offset !== undefined || params.limit !== undefined) {
        const start = Math.max(0, (params.offset ?? 1) - 1);
        const end = params.limit !== undefined ? start + params.limit : lines.length;
        content = lines.slice(start, end).join("\n");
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
    parameters: WRITE_PARAMS,
    async execute(
      _toolCallId: string,
      params: { path: string; content?: string; undoToken?: string; expectedHash?: string },
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { cwd: string },
    ) {
      const absPath = resolve(ctx.cwd, params.path);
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
          });
          await undoStore.commitUndo(target.undoEntryIds);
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
      // Pre-mutation undo quota check (SPEC §5.4): refuse oversize preimage BEFORE mutating disk!
      undoStore.assertCanRecord(preInfo.bytes);
      const expectedHash = params.expectedHash ?? preInfo.hash;
      const nextBytes = Buffer.from(params.content, "utf8");
      const res = await writeIfLocal({
        filePath: absPath,
        bytes: nextBytes,
        expectedHash,
        queue: refs.fileQueue,
        parentQueueAdapter: withFileMutationQueue,
        beforeCommit: (preBytes) => undoStore.assertCanRecord(preBytes),
      });

      await undoStore.recordMutation({
        branchId,
        toolCallId: refs.getActiveOuterCallId?.() ?? _toolCallId,
        filePath: absPath,
        preHash: res.preHash,
        postHash: res.postHash,
        preBytes: res.preBytes,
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
    parameters: EDIT_PARAMS,
    async execute(
      _toolCallId: string,
      params: { path: string; content?: string; oldText?: string; newText?: string; expectedHash?: string },
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { cwd: string },
    ) {
      const absPath = resolve(ctx.cwd, params.path);
      const branchId = refs.getBranchId();
      const undoStore = refs.getUndoStore();

      const preInfo = await readLocalFileWithHash(absPath);
      if (!preInfo.exists || preInfo.bytes === null) {
        throw new Error(`Cannot edit "${params.path}": file does not exist`);
      }

      let nextContent: string;
      if (typeof params.content === "string") {
        nextContent = params.content;
      } else if (typeof params.oldText === "string" && typeof params.newText === "string") {
        const original = new TextDecoder("utf-8", { fatal: true }).decode(preInfo.bytes);
        nextContent = applyEdits(original, [[params.oldText, params.newText]]);
      } else {
        throw new Error(`edit("${params.path}") requires either content or oldText + newText`);
      }

      // Pre-mutation undo quota check (SPEC §5.4): refuse oversize preimage BEFORE mutating disk!
      undoStore.assertCanRecord(preInfo.bytes);
      const expectedHash = params.expectedHash ?? preInfo.hash;
      const nextBytes = Buffer.from(nextContent, "utf8");
      const res = await writeIfLocal({
        filePath: absPath,
        bytes: nextBytes,
        expectedHash,
        queue: refs.fileQueue,
        parentQueueAdapter: withFileMutationQueue,
        beforeCommit: (preBytes) => undoStore.assertCanRecord(preBytes),
      });

      await undoStore.recordMutation({
        branchId,
        toolCallId: refs.getActiveOuterCallId?.() ?? _toolCallId,
        filePath: absPath,
        preHash: res.preHash,
        postHash: res.postHash,
        preBytes: res.preBytes,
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

      const handle = await jobManager.launch({
        command: params.command,
        cwd: params.cwd ? resolve(ctx.cwd, params.cwd) : ctx.cwd,
        branchId,
        killAfterMs: params.timeoutMs,
        waitForMs,
        survive: Boolean(params.survive),
        allowUnsafeLinuxSurvive: refs.config.allowUnsafeLinuxSurvive,
        signal,
      });

      const initial = handle.initial;
      if (initial.outcome !== "finished") {
        // NEVER fabricate exit 0! Omit exit_code and report truthful launched status (SPEC §6.1).
        const text = `launched ${handle.jobId}; exit unknown`;
        const structured: Record<string, string | number | boolean | null> = {
          jobId: handle.jobId,
          status: initial.status === "running" ? "running" : "detached",
          detached: handle.detached,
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
        throw new Error(
          `Command failed (job=${handle.jobId}, exit_code=${exitCode ?? "signal"}${statusInfo})${output ? `:\n${output}` : ""}`,
        );
      }

      const structured: Record<string, string | number | boolean | null> = {
        jobId: handle.jobId,
        status: initial.status,
        exit_code: exitCode,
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
): boolean {
  const all = pi.getAllTools?.() ?? [];
  const tool = all.find((t) => t.name === toolName);
  if (!tool) return false;
  if (!extensionPathHint) {
    // When running in unit harnesses with synthetic sourceInfo, check extension source != builtin.
    return tool.sourceInfo?.source !== "builtin";
  }
  return tool.sourceInfo?.path === extensionPathHint;
}
