/**
 * Independent control state machines (MIT Axiomatic Design Seam ✓3):
 *
 * 1. `CellAdmissionController` — single-cell admission gate (open -> closed due to
 *    terminal control, waitFor observation budget seal, or cancellation).
 * 2. `AssistantBatchLatch` — cross-sibling batch latch keyed strictly by the
 *    issuing assistant message entry ID (so queued human input NEVER unlocks
 *    pre-queued sibling calls from an earlier assistant message, SPEC §1.2.2).
 *
 * Job observation cancellation stays completely separate in DP4 (`src/jobs/`).
 */

export type CellCloseReason = "terminal_control" | "wait_for_seal" | "cancelled";

export class CellAdmissionController {
  private closed = false;
  private reason: CellCloseReason | null = null;
  private detail: string | null = null;
  private readonly closeListeners: Array<(reason: CellCloseReason, detail: string) => void> = [];

  get isOpen(): boolean {
    return !this.closed;
  }

  get closeReason(): CellCloseReason | null {
    return this.reason;
  }

  get closeDetail(): string | null {
    return this.detail;
  }

  close(reason: CellCloseReason, detail: string = reason): boolean {
    if (this.closed) return false;
    this.closed = true;
    this.reason = reason;
    this.detail = detail;
    const listeners = this.closeListeners.splice(0, this.closeListeners.length);
    for (const listener of listeners) {
      listener(reason, detail);
    }
    return true;
  }

  onClose(listener: (reason: CellCloseReason, detail: string) => void): () => void {
    if (this.closed) {
      listener(this.reason ?? "cancelled", this.detail ?? this.reason ?? "cancelled");
      return () => {};
    }
    this.closeListeners.push(listener);
    return () => {
      const idx = this.closeListeners.indexOf(listener);
      if (idx >= 0) this.closeListeners.splice(idx, 1);
    };
  }
}

export type TerminalControlKind = "ask" | "advisor" | "new_context" | "keep_save" | (string & {});

export interface BatchLatchRecord {
  assistantEntryId: string;
  controlKind: TerminalControlKind;
  triggerToolCallId: string;
  latchedAt: number;
}

export const BATCH_LATCH_SKIPPED_TEXT = "skipped: control request pending";

export class AssistantBatchLatch {
  private readonly latchedByAssistantId = new Map<string, BatchLatchRecord>();

  /**
   * Latches all subsequent pre-queued sibling calls belonging to `assistantEntryId`.
   * Idempotent: keeps the first triggering control record if already latched.
   */
  latch(assistantEntryId: string, controlKind: TerminalControlKind, triggerToolCallId: string): BatchLatchRecord {
    const existing = this.latchedByAssistantId.get(assistantEntryId);
    if (existing) return existing;
    const record: BatchLatchRecord = {
      assistantEntryId,
      controlKind,
      triggerToolCallId,
      latchedAt: Date.now(),
    };
    this.latchedByAssistantId.set(assistantEntryId, record);
    return record;
  }

  /**
   * Returns the active latch record if `assistantEntryId` was latched by an earlier
   * sibling tool call (with a different toolCallId).
   */
  checkSibling(assistantEntryId: string, currentToolCallId: string): BatchLatchRecord | null {
    const rec = this.latchedByAssistantId.get(assistantEntryId);
    if (!rec) return null;
    if (rec.triggerToolCallId === currentToolCallId) return null;
    return rec;
  }

  isLatched(assistantEntryId: string): boolean {
    return this.latchedByAssistantId.has(assistantEntryId);
  }

  /** Retires only the assistant batch Pi reports complete at turn_end. */
  complete(assistantEntryId: string): void {
    this.latchedByAssistantId.delete(assistantEntryId);
  }

  /** Prunes old entries; only clear all once Pi confirms no batch is in flight. */
  pruneExcept(activeAssistantEntryId?: string): void {
    if (!activeAssistantEntryId) {
      this.latchedByAssistantId.clear();
      return;
    }
    for (const key of this.latchedByAssistantId.keys()) {
      if (key !== activeAssistantEntryId) {
        this.latchedByAssistantId.delete(key);
      }
    }
  }
}

/**
 * Resolves the issuing assistant branch entry ID for a given `toolCallId` by
 * scanning the branch from newest to oldest (SPEC §1.2.2).
 */
export interface BranchEntryLike {
  id: string;
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
  };
}

export function findAssistantEntryIdForToolCall(
  branchEntries: readonly BranchEntryLike[],
  toolCallId: string,
): string | null {
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i]!;
    const msg = entry.message;
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "toolCall" &&
        (part as { id?: unknown }).id === toolCallId
      ) {
        return entry.id;
      }
    }
  }
  return null;
}
