import { describe, expect, test } from "bun:test";
import { BranchKvStore, KV_BRANCH_ENTRY_TYPE, projectBranchKv } from "../src/continuity/branch-kv.ts";
import { formatVerifiedEffectsBlock } from "../src/execution/ledger.ts";

describe("Phase 1: BranchKvStore CoW & VerifiedEffects formatter", () => {
  test("inherits ancestor keys, isolates sibling overrides, tombstones deletes, and survives clear", () => {
    const rootLog: Array<{ type: string; customType: string; data: unknown }> = [];
    const appendTo = (log: typeof rootLog) => (ct: string, data: unknown) => log.push({ type: "custom", customType: ct, data });

    const rootKv = new BranchKvStore(() => rootLog, appendTo(rootLog));
    rootKv.set("a", 1);
    rootKv.set("b", 2);
    expect(rootKv.get("a")).toBe(1);
    expect(rootKv.get("b")).toBe(2);

    // Child branch 1: overrides a, deletes b, adds c
    const child1Log = [...rootLog];
    const c1 = new BranchKvStore(() => child1Log, appendTo(child1Log));
    c1.set("a", 10);
    c1.delete("b");
    c1.set("c", 30);
    expect(c1.get("a")).toBe(10);
    expect(c1.get("b")).toBeUndefined();
    expect(c1.get("c")).toBe(30);
    expect([...c1.keys()].sort()).toEqual(["a", "c"]);

    // Sibling branch 2 still sees original root values without contamination
    const child2Log = [...rootLog];
    const c2 = new BranchKvStore(() => child2Log, appendTo(child2Log));
    expect(c2.get("a")).toBe(1);
    expect(c2.get("b")).toBe(2);
    expect(c2.get("c")).toBeUndefined();

    // Tombstone survives fresh projection (e.g. after VM recycle)
    const proj = projectBranchKv(child1Log);
    expect(proj.get("a")).toBe(10);
    expect(proj.has("b")).toBe(false);
    expect(child1Log.some((e) => e.customType === KV_BRANCH_ENTRY_TYPE)).toBe(true);
  });

  test("formatVerifiedEffectsBlock deduplicates by toolCallId, redacts quiet commands, and distinguishes exit codes", () => {
    const eff1 = {
      toolCallId: "tc-1",
      writes: [{ op: "write" as const, path: "/tmp/a.ts", sha256: "abcdef1234567890" }],
      commands: [
        { cmd: "bun test", state: "exited" as const, exitCode: 0 },
        { cmd: "secret cmd", state: "exited" as const, exitCode: 1, quiet: true },
        { cmd: "npm run lint", state: "exited" as const, exitCode: 2 },
      ],
    };
    const out = formatVerifiedEffectsBlock([eff1, eff1], [{ jobId: "j1", commandSummary: "dev server" }]);
    expect(out).not.toBeNull();
    expect(out!).toContain("<verified_effects>");
    expect(out!).toContain("- write: /tmp/a.ts (sha256:abcdef123456)");
    expect(out!).toContain("- [exit=0] bun test");
    expect(out!).toContain("- [exit=1] [quiet command]");
    expect(out!).not.toContain("secret cmd");
    expect(out!).toContain("- [exit=2] npm run lint");
    expect(out!).toContain("job=j1");
    // Deduplicated: /tmp/a.ts appears once
    expect(out!.split("/tmp/a.ts").length - 1).toBe(1);
    expect(formatVerifiedEffectsBlock([])).toBeNull();

    // B2 regression: re-editing an earlier path after 20+ other writes keeps the re-edited path in top-20 recency window
    const batchWrites = Array.from({ length: 22 }, (_, i) => ({
      toolCallId: `batch-${i}`,
      writes: [{ op: "write" as const, path: `/tmp/item-${i}.ts`, sha256: `hash${i}` }],
      commands: [],
    }));
    const reEditFirst = {
      toolCallId: "batch-reedit",
      writes: [{ op: "edit" as const, path: "/tmp/item-0.ts", sha256: "newhash0" }],
      commands: [],
    };
    const recencyOut = formatVerifiedEffectsBlock([...batchWrites, reEditFirst])!;
    expect(recencyOut).toContain("edit: /tmp/item-0.ts (sha256:newhash0)");
  });
});