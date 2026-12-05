import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PageStore, collectHandedOffPageIds } from "../src/continuity/page-store.ts";
import { collectHiddenEntryIds, querySessionSurface } from "../src/continuity/session-surface.ts";

const root = mkdtempSync(join(tmpdir(), "pi-cm-p2-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("Phase 2: L2 PageStore (@pN) & programmable session surface", () => {
  test("PageStore persists text/json pages, slices/greps losslessly, pins, and honors context_edit(null) hiding", () => {
    const store = new PageStore(join(root, "pages-1"));
    const m1 = store.put({ items: [1, 2, 3], tag: "P2_JSON_OK" }, { label: "payload", sourceCallId: "tc-1" });
    expect(m1.id).toBe("p1");
    expect(m1.ref).toBe("@p1");
    store.bindSourceEntry("tc-1", "e-1");

    const bigText = Array.from({ length: 300 }, (_, i) => `line-${i + 1}: ${i === 250 ? "NEEDLE_251" : "filler"}`).join("\n");
    const m2 = store.put(bigText, { label: "logs", sourceEntryId: "e-2", truncatedUpstream: true });
    expect(m2.id).toBe("p2");

    // Read JSON & grep & slice
    const rJson = store.read("@p1", { json: true }, new Set(["e-1", "e-2"]));
    expect((rJson.json as { tag: string }).tag).toBe("P2_JSON_OK");
    const rGrep = store.read("p2", { grep: "NEEDLE_251" }, new Set(["e-1", "e-2"]));
    expect(rGrep.matches).toEqual([{ line: 251, text: "line-251: NEEDLE_251" }]);
    expect(rGrep.truncatedUpstream).toBe(true);

    // Pinning prioritizes p1 in active pages block
    store.pin("p1", true);
    const blk = store.formatActivePagesBlock(new Set(["e-1", "e-2"]), new Set(), 10)!;
    expect(blk).toContain("<active_pages>");
    expect(blk).toContain("@p1");
    expect(blk).toContain("pinned");
    expect(blk).toContain("partial-upstream");
    const mWrap = store.put("<console_output>\n=== billing.log (1400 lines) ===\nline1\n</console_output>", { label: "Read all three files" });
    expect(mWrap.preview).toBe("=== billing.log (1400 lines) ===");

    // context_edit(null) hiding blocks reads and removes from active pages block
    expect(() => store.read("p1", {}, new Set(["e-1", "e-2"]), new Set(["e-1"]))).toThrow(/not found|not visible/i);
    const blkHidden = store.formatActivePagesBlock(new Set(["e-1", "e-2"]), new Set(["e-1"]), 10)!;
    expect(blkHidden).not.toContain("@p1");
    expect(blkHidden).toContain("@p2");

    // Sibling branch without e-2 cannot read unpinned e-2
    expect(() => store.read("p2", {}, new Set(["e-other"]), new Set())).toThrow(/not found|not visible/i);
    // However, if p2 was explicitly carried into the target branch via <active_pages> in a branch_summary/compaction, it stays readable (unless context_edit(null) hid its source)
    const handedOff = collectHandedOffPageIds([
      { type: "branch_summary", summary: "intro\n<active_pages>\n- @p2 [logs] (100 chars): line-1\n</active_pages>" },
    ]);
    expect(handedOff.has("p2")).toBe(true);
    expect(store.read("p2", { grep: "NEEDLE_251" }, new Set(["e-other"]), new Set(), handedOff).matches).toHaveLength(1);
    expect(() => store.read("p2", {}, new Set(["e-other"]), new Set(["e-2"]), handedOff)).toThrow(/not found|not visible/i);
  });

  test("querySessionSurface supports branch paging, regex search across branch/archive, full >16k get, windows, and context_edit(null) hiding", () => {
    const longBody = "X".repeat(17_000) + "TAIL_MARKER_17K";
    const branch = [
      { id: "u1", type: "message", message: { role: "user", content: "First prompt" } },
      { id: "t1", type: "message", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: longBody }] } },
      { id: "t-hid", type: "message", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "HIDDEN_SECRET_99" }] } },
      { id: "ce1", type: "context_edit", targetId: "t-hid", replacement: null },
      { id: "c2", type: "compaction", summary: "Window 2 summary", details: { window: 2 } },
      { id: "u2", type: "message", message: { role: "user", content: "Second window prompt" } },
    ];
    const archived = { id: "arch1", type: "message", message: { role: "assistant", content: "Archived finding ARCH_TOKEN_88" } };
    const provider = { getBranch: () => branch, getEntries: () => [...branch, archived] };

    expect(collectHiddenEntryIds(branch).has("t-hid")).toBe(true);

    // Hidden entry invisible to get & search
    expect(querySessionSurface(provider, { op: "get", id: "t-hid" })).toEqual({ found: false, id: "t-hid", reason: "hidden_or_missing" });
    expect((querySessionSurface(provider, { op: "search", query: "HIDDEN_SECRET_99", scope: "all" }) as { count: number }).count).toBe(0);

    // >16k paging works losslessly via offset
    const p2 = querySessionSurface(provider, { op: "get", id: "t1", offset: 16_000, limit: 4_000 }) as { found: boolean; text: string; truncated: boolean };
    expect(p2.found).toBe(true);
    expect(p2.text).toContain("TAIL_MARKER_17K");
    expect(p2.truncated).toBe(false);

    // Archive regex search finds off-branch entry
    const sArch = querySessionSurface(provider, { op: "search", query: "ARCH_TOKEN_\\d+", regex: true, scope: "archive" }) as { count: number; matches: Array<{ id: string }> };
    expect(sArch.count).toBe(1);
    expect(sArch.matches[0]!.id).toBe("arch1");

    // Windows summary
    const wins = querySessionSurface(provider, { op: "windows" }) as Array<{ window: number; count: number }>;
    expect(wins.map((w) => w.window)).toEqual([1, 2]);
  });
});