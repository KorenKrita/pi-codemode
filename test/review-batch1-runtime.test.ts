import { describe, expect, test } from "bun:test";
import {
  extractReachesTools,
  parseCellOptions,
  stripPostludeRawBlocks,
  wrapCellSource,
} from "../src/source/index.ts";
import { scrubVmChildEnv, VmClient } from "../src/runtime/index.ts";

describe("Batch CM-1 regressions: runtime & source wrapping", () => {
  test("CM-002: scrubVmChildEnv removes all 4 confirmed provider credential keys while keeping BUN_BE_BUN", () => {
    const clean = scrubVmChildEnv({
      PATH: "/usr/bin",
      AZURE_OPENAI_API_KEY: "az",
      OPENROUTER_API_KEY: "or",
      GOOGLE_CLOUD_API_KEY: "gc",
      ANTHROPIC_OAUTH_TOKEN: "ao",
      KEEP_ME: "ok",
    });
    expect(clean.BUN_BE_BUN).toBe("1");
    expect(clean.KEEP_ME).toBe("ok");
    expect(clean.AZURE_OPENAI_API_KEY).toBeUndefined();
    expect(clean.OPENROUTER_API_KEY).toBeUndefined();
    expect(clean.GOOGLE_CLOUD_API_KEY).toBeUndefined();
    expect(clean.ANTHROPIC_OAUTH_TOKEN).toBeUndefined();
  });

  test("CM-079: parseCellOptions rejects both empty and whitespace-only // @options: directives", () => {
    expect(() => parseCellOptions("// @options:\nreturn 1;")).toThrow(/Invalid JSON in first-line \/\/ @options:/);
    expect(() => parseCellOptions("// @options:   \nreturn 1;")).toThrow(/Invalid JSON in first-line \/\/ @options:/);
  });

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

  test("CM-004, CM-005, CM-007, CM-026, CM-027, CM-078, CM-081: runtime invariants in isolated QuickJS worker", async () => {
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
      const info = await vm.ensureStarted();
      // CM-078: warmup info is populated and healthy on JIT
      expect(typeof info.jitWarmupMs).toBe("number");
      expect(info.jitHealthy).toBe(info.jitWarmupMs < 150);

      // CM-081: forget.all rejects unknown option keys without clearing state
      const setup = await vm.runCell({ source: "let progress = 3; const scratch = 99;" });
      expect(setup.ok).toBe(true);
      const badForget = await vm.runCell({ source: "forget.all({ includeKeptTypo: true });" });
      expect(badForget.ok).toBe(false);
      expect(badForget.errorCode).toBe("INVALID_OPTION");
      const stillThere = await vm.runCell({ source: "[progress, scratch];" });
      expect(stillThere.value).toEqual([3, 99]);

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

      // CM-005: unawaited host call marks VM non-quiescent and blocks exportSnapshot
      const unawaited = await vm.runCell({ source: "const later = sleep(500); 99;" });
      expect(unawaited.ok).toBe(true);
      expect(unawaited.hasUnsettledHostCalls).toBe(true);
      await expect(vm.exportSnapshot()).rejects.toThrow(/unsettled host calls/i);
      (pendingHostResolve as (() => void) | null)?.();
    } finally {
      await vm.dispose();
    }
  });
});