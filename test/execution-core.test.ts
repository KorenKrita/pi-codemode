import { describe, expect, test } from "bun:test";
import {
  AssistantBatchLatch,
  BATCH_LATCH_SKIPPED_TEXT,
  CellAdmissionController,
  EffectLedger,
  classifyImmediateToolError,
  findAssistantEntryIdForToolCall,
  redactLedgerDetail,
} from "../src/execution/index.ts";

describe("DP8 src/execution core: 7-status ledger & independent control seams", () => {
  test("tracks all 7 statuses, redacts secrets, and never marks abandoned as safe_retry", () => {
    const ledger = new EffectLedger();

    const id1 = ledger.start({ toolName: "read", op: "read", detail: "Authorization: Bearer super_secret_token_12345" });
    ledger.finish(id1, { status: "ok" });

    const id2 = ledger.start({ toolName: "bash", op: "shell", jobId: "J7" });
    ledger.finish(id2, { status: "detached", jobId: "J7", detail: "launched J7; exit unknown" });

    const id3 = ledger.start({ toolName: "mcp__exa__search", op: "mcp_call" });
    const abandoned = ledger.abandonAllInFlight("terminal control ask()");

    ledger.recordNotStarted({ toolName: "write", op: "write", detail: "skipped after seal" });

    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]!.id).toBe(id3);
    expect(abandoned[0]!.status).toBe("abandoned");
    expect(abandoned[0]!.retryAdvice).toBe("verify_before_retry");

    const entries = ledger.snapshot();
    expect(entries.map((e) => e.status)).toEqual(["ok", "detached", "abandoned", "not_started"]);
    expect(entries[0]!.detail).not.toContain("super_secret_token_12345");
    expect(redactLedgerDetail("api_key=abcdef123456")).toContain("[REDACTED]");
  });

  test("classifies immediate Pi errors via prepareArguments + validateArguments without drift", () => {
    // 1. Legacy alias {file: "/deny"} normalized by prepareArguments -> valid -> blocked by hook!
    const preparedBlocked = classifyImmediateToolError(
      { file: "/deny" },
      {
        exists: true,
        prepareArguments: (a) => {
          const rec = a as Record<string, unknown>;
          return "file" in rec ? { path: rec.file } : rec;
        },
        validateArguments: (a) => {
          const rec = a as Record<string, unknown>;
          return typeof rec.path === "string" ? { valid: true } : { valid: false, error: "missing path" };
        },
      },
      false,
    );
    expect(preparedBlocked.status).toBe("blocked");

    // 2. Truly invalid args -> failed
    const invalid = classifyImmediateToolError(
      {},
      {
        exists: true,
        validateArguments: () => ({ valid: false, error: "missing path" }),
      },
      false,
    );
    expect(invalid.status).toBe("failed");

    // 3. Aborted signal -> killed
    const aborted = classifyImmediateToolError(
      { path: "a.ts" },
      { exists: true, validateArguments: () => ({ valid: true }) },
      true,
    );
    expect(aborted.status).toBe("killed");
  });

  test("AssistantBatchLatch isolates by assistant entry ID and ignores queued human messages", () => {
    const branch = [
      {
        id: "asst-1",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc-1", name: "advisor", arguments: {} },
            { type: "toolCall", id: "tc-2", name: "codemode", arguments: { code: "1" } },
          ],
        },
      },
      {
        id: "user-queued",
        type: "message",
        message: { role: "user", content: "queued human note" },
      },
      {
        id: "asst-2",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-3", name: "codemode", arguments: { code: "2" } }],
        },
      },
    ];

    expect(findAssistantEntryIdForToolCall(branch, "tc-1")).toBe("asst-1");
    expect(findAssistantEntryIdForToolCall(branch, "tc-2")).toBe("asst-1");
    expect(findAssistantEntryIdForToolCall(branch, "tc-3")).toBe("asst-2");

    const latch = new AssistantBatchLatch();
    // Top-level advisor fallback latches asst-1 on tc-1
    latch.latch("asst-1", "advisor", "tc-1");

    // Triggering call itself is not skipped; pre-queued sibling tc-2 IS skipped
    expect(latch.checkSibling("asst-1", "tc-1")).toBeNull();
    expect(latch.checkSibling("asst-1", "tc-2")?.controlKind).toBe("advisor");
    expect(BATCH_LATCH_SKIPPED_TEXT).toBe("skipped: control request pending");

    // Next assistant turn asst-2 is NOT affected
    expect(latch.checkSibling("asst-2", "tc-3")).toBeNull();
  });

  test("CellAdmissionController closes once and notifies listeners", () => {
    const ctrl = new CellAdmissionController();
    const events: string[] = [];
    ctrl.onClose((r, d) => events.push(`${r}:${d}`));

    expect(ctrl.isOpen).toBe(true);
    expect(ctrl.close("terminal_control", "ask")).toBe(true);
    expect(ctrl.close("cancelled", "esc")).toBe(false);
    expect(ctrl.isOpen).toBe(false);
    expect(ctrl.closeReason).toBe("terminal_control");
    expect(events).toEqual(["terminal_control:ask"]);
  });
});
