import { describe, expect, test } from "bun:test";
import {
  extractReachesTools,
  stripPostludeRawBlocks,
  wrapCellSource,
} from "../src/source/index.ts";
import { VmClient } from "../src/runtime/index.ts";

describe("Batch CM-1 regressions: runtime & source wrapping", () => {

  test("CM-029: stripPostludeRawBlocks treats regex after function declaration closing brace as regex, not division", () => {
    const src = [
      "function helper() { return 1; }",
      "/hello/.test(raw.BODY)",
      "=== raw:BODY ===",
      "hello world",
      "=== end:BODY ===",
    ].join("\n");
    const stripped = stripPostludeRawBlocks(src);
    expect(stripped.hasRawBlocks).toBe(true);
    expect(stripped.rawBlocks.BODY).toBe("hello world");
    expect(stripped.jsSource).not.toContain("=== raw:BODY ===");
  });

  test("CM-025 & CM-030: extractReachesTools handles TS fallback, opaque helpers, and normalized MCP bracket aliases", () => {
    expect(extractReachesTools('const answer: string = await mcp("demo").read({}); return answer;')).toEqual(["mcp__demo"]);
    expect(extractReachesTools("return await readManual();")).toBe("all");
    expect(extractReachesTools("return await personal.helper();")).toBe("all");
    expect(extractReachesTools('await tools["mcp__t3-code__read"]({});')).toEqual(["mcp__t3_code__read"]);
    // Locally declared function should NOT trigger opaque "all" fallback
    expect(extractReachesTools("function localFn() { return 1; } return localFn();")).toEqual([]);
  });

  test("CM-006: non-preserving barrier clears mixed top-level destructuring and loop-head var bindings", async () => {
    const vm = new VmClient({
      bridge: async (op, args) => {
        if (op === "adapter_call" && args[0] === "do_barrier") {
          await vm.markBarrierCross({ clearVm: true });
          return "crossed";
        }
        return undefined;
      },
    });
    try {
      await vm.ensureStarted();
      await vm.setAdapterGlobals({ globals: ["do_barrier"], namespaces: {} });
      const res = await vm.runCell({
        source: [
          'const { text, weight } = { text: "t", weight: 44 };',
          "for (var loopRow of [55]) {}",
          "if (true) { var nestedVar = 66; }",
          "await do_barrier();",
          "const probe = (fn) => { try { return fn(); } catch { return null; } };",
          "[probe(() => weight), probe(() => loopRow), probe(() => nestedVar)];",
        ].join("\n"),
      });
      expect(res.ok).toBe(true);
      expect(res.value).toEqual([null, null, null]);
    } finally {
      await vm.dispose();
    }
  });

  test("CM-003: unawaited confirmed terminal control seals immediately and blocks following declarations", async () => {
    const vm = new VmClient({
      bridge: async (op) => {
        if (op === "ask") {
          await vm.sealCurrentCell("terminal:ask");
          return new Promise(() => {});
        }
        return undefined;
      },
    });
    try {
      await vm.ensureStarted();
      await vm.setAdapterGlobals({
        globals: [],
        namespaces: {},
        terminalCallKeys: ["ask"],
        terminalToolNames: ["ask_user_question"],
      });
      const r1 = await vm.runCell({
        source: [
          "const beforePrompt = 31;",
          'ask([{ question: "q", header: "h", options: [] }]);',
          "const followingPrompt = 99;",
        ].join("\n"),
      });
      expect(r1.ok).toBe(true);
      expect(r1.sealed).toBe(true);
      const r2 = await vm.runCell({
        source: "[beforePrompt, typeof followingPrompt, vars().some((v) => v.name === 'followingPrompt')];",
      });
      expect(r2.ok).toBe(true);
      expect(r2.value).toEqual([31, "undefined", false]);
    } finally {
      await vm.dispose();
    }
  });

  test("CM-004, CM-005, CM-007, CM-026, CM-027: runtime invariants in isolated QuickJS worker", async () => {
    let pendingHostResolve: (() => void) | null = null;
    const vm = new VmClient({
      bridge: async (op) => {
        if (op === "sleep") {
          return new Promise<void>((resolve) => {
            pendingHostResolve = resolve;
          });
        }
        return undefined;
      },
    });
    try {
      await vm.ensureStarted();
      const setup = await vm.runCell({ source: "let progress = 3; const scratch = 99;" });
      expect(setup.ok).toBe(true);

      // CM-026: rejected cell reports mutated imported scalar in discardedBindings
      const rej = await vm.runCell({ source: 'progress = 12; const draft = 1; throw new Error("boom");' });
      expect(rej.ok).toBe(false);
      expect(rej.discardedBindings).toContain("draft");
      expect(rej.discardedBindings).toContain("progress");
      const unchanged = await vm.runCell({ source: "progress;" });
      expect(unchanged.value).toBe(3);

      // CM-027: cross-cell error maps to current cell call site, not prior cell line with current sourceMap
      await vm.runCell({
        source: [
          "// comment line 1",
          "// comment line 2",
          "function normalizeRow(v) {",
          "  return v.trim();",
          "}",
        ].join("\n"),
      });
      const crossErr = await vm.runCell({
        source: [
          "// cur 1",
          "// cur 2",
          "// cur 3",
          "// cur 4",
          "normalizeRow(null);",
        ].join("\n"),
      });
      expect(crossErr.ok).toBe(false);
      expect(crossErr.error).toContain("cell line 5:");

      // CM-004: compactVm refuses to strip methods from cached mcp() proxy
      const cacheMcp = await vm.runCell({ source: 'const docs = mcp("docs"); typeof docs.$tools;' });
      expect(cacheMcp.ok).toBe(true);
      expect(cacheMcp.value).toBe("function");
      const compactRes = await vm.compactVm();
      expect(compactRes.compacted).toBe(false);
      const afterCompact = await vm.runCell({ source: "typeof docs.$tools;" });
      expect(afterCompact.value).toBe("function");

      // CM-007: early cancellation during cell startup handoff cancels without publishing
      const ac = new AbortController();
      const cancelPromise = vm.runCell({
        source: "const shouldNotPublish = 7; let s = 0; for (let i = 0; i < 5_000_000; i++) s += i; s;",
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 1);
      const cancelRes = await cancelPromise;
      expect(cancelRes.ok).toBe(false);
      expect(cancelRes.errorKind).toBe("cancelled");
      const checkPub = await vm.runCell({ source: "typeof shouldNotPublish;" });
      expect(checkPub.value).toBe("undefined");

      // CM-005: unawaited host call marks VM non-quiescent and blocks exportSnapshot immediately after that cell
      const unawaited = await vm.runCell({ source: "const later = sleep(500); 99;" });
      expect(unawaited.ok).toBe(true);
      expect(unawaited.hasUnsettledHostCalls).toBe(true);
      await expect(vm.exportSnapshot()).rejects.toThrow(/unsettled host calls/i);

      // Late host reply from the abandoned call must be ignored and a subsequent clean cell must resume snapshotting
      (pendingHostResolve as (() => void) | null)?.();
      await new Promise((r) => setTimeout(r, 10));
      const cleanAfterUnawaited = await vm.runCell({ source: "const recoveredAfterUnawaited = 321; recoveredAfterUnawaited;" });
      expect(cleanAfterUnawaited.ok).toBe(true);
      expect(cleanAfterUnawaited.hasUnsettledHostCalls).toBeUndefined();
      const snapAfterClean = await vm.exportSnapshot();
      expect(snapAfterClean.snapshotBase64.length).toBeGreaterThan(0);
    } finally {
      await vm.dispose();
    }
  });

  test("unsettled host calls from Promise.all fail-fast do not permanently lock out snapshots", async () => {
    let releaseSlow: (() => void) | null = null;
    const vm = new VmClient({
      bridge: async (op, args) => {
        if (op === "sleep") {
          const ms = Number(args[0] ?? 0);
          if (ms === 1) throw new Error("fast fail");
          return await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
        }
        return undefined;
      },
    });
    try {
      await vm.ensureStarted();
      const failed = await vm.runCell({
        source: "await Promise.all([sleep(1), sleep(999)]);",
      });
      expect(failed.ok).toBe(false);
      expect(failed.hasUnsettledHostCalls).toBe(true);
      await expect(vm.exportSnapshot()).rejects.toThrow(/unsettled host calls/i);

      // Even before the slow host call resolves, a subsequent clean cell resets quiescence and snapshots succeed.
      const clean = await vm.runCell({ source: "const afterFailFast = 77; afterFailFast;" });
      expect(clean.ok).toBe(true);
      expect(clean.value).toBe(77);
      expect(clean.hasUnsettledHostCalls).toBeUndefined();
      const snap = await vm.exportSnapshot();
      expect(snap.snapshotBase64.length).toBeGreaterThan(0);

      // Late resolution of the abandoned slow call must not corrupt the VM or block further snapshots.
      (releaseSlow as (() => void) | null)?.();
      await new Promise((r) => setTimeout(r, 10));
      const next = await vm.runCell({ source: "afterFailFast + 1;" });
      expect(next.ok).toBe(true);
      expect(next.value).toBe(78);
      expect(next.hasUnsettledHostCalls).toBeUndefined();
      const snap2 = await vm.exportSnapshot();
      expect(snap2.snapshotBase64.length).toBeGreaterThan(0);
    } finally {
      await vm.dispose();
    }
  });

  test("A1: terminal control seal while a sibling host call is in flight still blocks snapshot export", async () => {
    let releaseSlow: (() => void) | null = null;
    const vm = new VmClient({
      bridge: async (op) => {
        if (op === "sleep") {
          return await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
        }
        if (op === "keep_save") {
          await vm.sealCurrentCell("terminal:keep_save");
          return await new Promise<never>(() => {});
        }
        return undefined;
      },
    });
    try {
      await vm.ensureStarted();
      const sealedWithSibling = await vm.runCell({
        source: `const bg = sleep(500); keep.save("demo");`,
      });
      expect(sealedWithSibling.ok).toBe(true);
      expect(sealedWithSibling.sealed).toBe(true);
      expect(sealedWithSibling.hasUnsettledHostCalls).toBe(true);
      await expect(vm.exportSnapshot()).rejects.toThrow(/unsettled host calls/i);

      // Next clean terminal seal (no other pending host call) does NOT flag unsettled host calls,
      // and a subsequent quiescent cell exports a snapshot cleanly.
      (releaseSlow as (() => void) | null)?.();
      const cleanSeal = await vm.runCell({ source: `const x = 1; keep.save("demo");` });
      expect(cleanSeal.ok).toBe(true);
      expect(cleanSeal.sealed).toBe(true);
      expect(cleanSeal.hasUnsettledHostCalls).toBeUndefined();
      const quiescent = await vm.runCell({ source: `return x + 1;` });
      expect(quiescent.ok).toBe(true);
      expect(quiescent.value).toBe(2);
      const snap = await vm.exportSnapshot();
      expect(snap.snapshotBase64.length).toBeGreaterThan(0);
    } finally {
      await vm.dispose();
    }
  });
});