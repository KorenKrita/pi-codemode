import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { PageStore } from "../src/continuity/index.ts";
import type { KeyStore } from "../src/crypto/index.ts";
import { resolveCodemodeConfig } from "../src/pi-adapters/config.ts";
import { SessionController } from "../src/pi-adapters/session-controller.ts";

function makeKeyStore(): KeyStore {
  const key = randomBytes(32);
  return {
    backendName: "test",
    available: true,
    getOrCreateKey: async () => Buffer.from(key),
    deleteKey: async () => {},
    invalidateCache: () => {},
  };
}

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Batch CM-5C review regressions (lifecycle, barrier rollback, ask, bounded delivery, pages, telemetry)", () => {
  test("CM-012: keep.save forwards AbortSignal to ctx.ui.confirm so session abort ends confirmation wait", async () => {
    const dir = makeTmp("cm5c-keepsave-");
    const customBaseDir = join(dir, "custom-agent", "codemode");
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: customBaseDir,
        jobRunDir: join(dir, "run"),
      },
    });
    const branch: Array<Record<string, unknown>> = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        branch.push({ id: `k-${branch.length + 1}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    let seenSignal: AbortSignal | undefined;
    const ac = new AbortController();

    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const ctx = {
      cwd: dir,
      hasUI: true,
      ui: {
        confirm: async (_title: string, _msg: string, opts?: { signal?: AbortSignal }) => {
          seenSignal = opts?.signal;
          return await new Promise<boolean>((resolve) => {
            if (opts?.signal?.aborted) {
              resolve(false);
              return;
            }
            opts?.signal?.addEventListener("abort", () => resolve(false), { once: true });
            queueMicrotask(() => ac.abort());
          });
        },
        notify: () => {},
      },
      sessionManager: {
        getSessionId: () => "sess-cm012",
        getLeafId: () => (branch.at(-1)?.id as string) ?? null,
        getBranch: () => branch,
        getEntries: () => branch,
      },
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] }, durationMs: 0 }),
    } as unknown as ExtensionToolContext;

    try {
      const r1 = await ctrl.executeCodemodeCall("c1", `await keep("yesHelper", (x) => x + 1); return "kept";`, undefined, ctx);
      expect(r1.ok, r1.text).toBe(true);

      const r2 = await ctrl.executeCodemodeCall("c2", `await keep.save("yesHelper");`, ac.signal, ctx);
      expect(r2.ok, r2.text).toBe(true);
      expect(seenSignal).toBe(ac.signal);
      expect(r2.text).toContain('keep.save("yesHelper") interrupted.');
    } finally {
      await ctrl.shutdown();
    }
  });

  test("CM-014: dropped staged graft rolls back pre-barrier VM bindings instead of leaking uncommitted post-barrier state", async () => {
    const dir = makeTmp("cm5c-cm014-");
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier" },
        ],
      },
    });
    const branch: Array<Record<string, unknown>> = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        branch.push({ id: `e-${branch.length + 1}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const makeCtx = () =>
      ({
        cwd: dir,
        sessionManager: {
          getSessionId: () => "sess-cm014",
          getLeafId: () => (branch.at(-1)?.id as string) ?? null,
          getBranch: () => branch,
          getEntries: () => branch,
        },
        tools: [{ name: "acm_graft", description: "graft" }],
        executeTool: async (name: string, args: Record<string, unknown>) => {
          if (name === "acm_graft") {
            return {
              isError: false,
              result: {
                content: [{ type: "text", text: "Graft staged" }],
                details: { to: args.to, preserveVm: args.preserveVm === true },
              },
              durationMs: 1,
            };
          }
          return { isError: true, result: { content: [{ type: "text", text: "unknown" }] }, durationMs: 1 };
        },
      }) as unknown as ExtensionToolContext;

    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    try {
      // Turn 1: seed original branch VM state
      branch.push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `const orig = "ORIGINAL"; let count = 7; await keep("origFn", () => 99); return orig;`,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      branch.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } });
      await ctrl.handleTurnEnd(["tr1"], makeCtx(), "a1", { outcome: "completed", anyToolError: false });

      // Turn 2 (case A): sibling tool errored -> graft dropped at turn_end
      branch.push({
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c2a", name: "codemode" },
            { type: "toolCall", id: "c2b", name: "codemode" },
          ],
        },
      });
      const r2b = await ctrl.executeCodemodeCall(
        "c2b",
        `await acm.graft({ to: "root", headline: "h", payload: "p" }); const leaked = "NEW"; return leaked;`,
        undefined,
        makeCtx(),
      );
      expect(r2b.ok, r2b.text).toBe(true);
      expect(r2b.barrierCrossed).toBeDefined();
      branch.push({ id: "tr2a", type: "message", message: { role: "toolResult", toolCallId: "c2a", toolName: "codemode", isError: true } });
      branch.push({ id: "tr2b", type: "message", message: { role: "toolResult", toolCallId: "c2b", toolName: "codemode", details: { postBarrier: r2b.postBarrier } } });
      await ctrl.handleTurnEnd(["tr2a", "tr2b"], makeCtx(), "a2", { outcome: "completed", anyToolError: true });

      // Turn 3 on unchanged branch: original bindings must be intact, uncommitted post-barrier var must be absent
      branch.push({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } });
      const r3 = await ctrl.executeCodemodeCall(
        "c3",
        `return [typeof orig === "undefined" ? null : orig, typeof leaked === "undefined" ? null : leaked, count, origFn()];`,
        undefined,
        makeCtx(),
      );
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.cellExec?.value).toEqual(["ORIGINAL", null, 7, 99]);

      // Turn 4 (case B): graft dropped without anyToolError (e.g. boundary draft conflict), no branch_summary appended
      branch.push({ id: "a4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c4", name: "codemode" }] } });
      const r4 = await ctrl.executeCodemodeCall(
        "c4",
        `await acm.graft({ to: "root", headline: "h2", payload: "p2" }); const leaked2 = "NEW2"; return leaked2;`,
        undefined,
        makeCtx(),
      );
      expect(r4.ok, r4.text).toBe(true);
      branch.push({ id: "tr4", type: "message", message: { role: "toolResult", toolCallId: "c4", toolName: "codemode", details: { postBarrier: r4.postBarrier } } });
      await ctrl.handleTurnEnd(["tr4"], makeCtx(), "a4", { outcome: "completed", anyToolError: false });

      // Turn 5 on unchanged branch: ensureVmInitialized detects missing branch_summary and rolls back
      branch.push({ id: "a5", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c5", name: "codemode" }] } });
      const r5 = await ctrl.executeCodemodeCall(
        "c5",
        `return [typeof orig === "undefined" ? null : orig, typeof leaked2 === "undefined" ? null : leaked2];`,
        undefined,
        makeCtx(),
      );
      expect(r5.ok, r5.text).toBe(true);
      expect(r5.cellExec?.value).toEqual(["ORIGINAL", null]);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("A8: aborted post-barrier cell rolls back cleared/mutated VM bindings, KV overlay, and post-barrier forget.all()", async () => {
    const dir = makeTmp("cm5c-a8-abort-");
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "on",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier" },
        ],
      },
    });
    const branch: Array<Record<string, unknown>> = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        branch.push({ id: `e-${branch.length + 1}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const makeCtx = (signal?: AbortSignal) =>
      ({
        cwd: dir,
        ...(signal ? { signal } : {}),
        sessionManager: {
          getSessionId: () => "sess-a8-abort",
          getLeafId: () => (branch.at(-1)?.id as string) ?? null,
          getBranch: () => branch,
          getEntries: () => branch,
        },
        tools: [{ name: "acm_graft", description: "graft" }],
        executeTool: async (name: string, args: Record<string, unknown>) => {
          if (name === "acm_graft") {
            return {
              isError: false,
              result: {
                content: [{ type: "text", text: "Graft staged" }],
                details: { to: args.to, targetId: null, preserveVm: args.preserveVm === true },
              },
              durationMs: 1,
            };
          }
          return { isError: true, result: { content: [{ type: "text", text: "unknown" }] }, durationMs: 1 };
        },
      }) as unknown as ExtensionToolContext;

    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    try {
      // Turn 1: seed original branch VM state + KV
      branch.push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `const orig = 42; let count = 7; await keep("origFn", () => 99); await store("k", "ORIG_KV"); return orig;`,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      branch.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } });
      await ctrl.handleTurnEnd(["tr1"], makeCtx(), "a1", { outcome: "completed", anyToolError: false });
      const getVmPid = () => (ctrl as unknown as { vm?: { child?: { pid?: number } } }).vm?.child?.pid;
      const hotPid = getVmPid();
      expect(typeof hotPid).toBe("number");

      // Case 1 (abort-hot, default preserveVm: false): abort during post-barrier sleep after VM was cleared
      branch.push({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      const ac1 = new AbortController();
      setTimeout(() => ac1.abort(), 80);
      const r2 = await ctrl.executeCodemodeCall(
        "c2",
        `await acm.graft({ to: "root", headline: "h1", payload: "p1" }); const post = "LEAK"; await store("k", "LEAK_KV"); await sleep(5000); return post;`,
        ac1.signal,
        makeCtx(ac1.signal),
      );
      expect(r2.ok).toBe(false);
      expect(r2.barrierCrossed).toBeUndefined();
      expect(r2.postBarrier).toBeUndefined();
      expect(getVmPid()).toBe(hotPid);
      expect(ctrl.getCachedVarsInventoryLine()).toContain("orig");

      branch.push({ id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "codemode", isError: true } });
      await ctrl.handleTurnEnd(["tr2"], makeCtx(ac1.signal), "a2", { outcome: "completed", anyToolError: true });

      branch.push({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } });
      const r3 = await ctrl.executeCodemodeCall(
        "c3",
        `return [typeof orig === "undefined" ? "undefined" : orig, typeof post === "undefined" ? "undefined" : post, count, origFn(), await load("k")];`,
        undefined,
        makeCtx(),
      );
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.cellExec?.value).toEqual([42, "undefined", 7, 99, "ORIG_KV"]);
      branch.push({ id: "tr3", type: "message", message: { role: "toolResult", toolCallId: "c3", toolName: "codemode" } });
      await ctrl.handleTurnEnd(["tr3"], makeCtx(), "a3", { outcome: "completed", anyToolError: false });

      // Case 2 (abort-preserve + post-barrier forget.all / globalThis / keep): preserveVm: true still rolls back post-barrier mutations
      branch.push({ id: "a4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c4", name: "codemode" }] } });
      const ac2 = new AbortController();
      setTimeout(() => ac2.abort(), 80);
      const r4 = await ctrl.executeCodemodeCall(
        "c4",
        `await acm.graft({ to: "root", headline: "h2", payload: "p2", preserveVm: true }); globalThis.leakedG = "BAD"; await keep("postBad", () => 1); forget.all(); await sleep(5000);`,
        ac2.signal,
        makeCtx(ac2.signal),
      );
      expect(r4.ok).toBe(false);
      expect(r4.forgetAllRequested).toBe(false);
      expect(getVmPid()).toBe(hotPid);

      branch.push({ id: "tr4", type: "message", message: { role: "toolResult", toolCallId: "c4", toolName: "codemode", isError: true } });
      await ctrl.handleTurnEnd(["tr4"], makeCtx(ac2.signal), "a4", { outcome: "completed", anyToolError: true });

      branch.push({ id: "a5", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c5", name: "codemode" }] } });
      const r5 = await ctrl.executeCodemodeCall(
        "c5",
        `return [orig, count, origFn(), typeof globalThis.leakedG, typeof postBad];`,
        undefined,
        makeCtx(),
      );
      expect(r5.ok, r5.text).toBe(true);
      expect(r5.cellExec?.value).toEqual([42, 7, 99, "undefined", "undefined"]);
      branch.push({ id: "tr5", type: "message", message: { role: "toolResult", toolCallId: "c5", toolName: "codemode" } });
      await ctrl.handleTurnEnd(["tr5"], makeCtx(), "a5", { outcome: "completed", anyToolError: false });

      // Case 3: barrier cell finishes before abort, then ctx.signal aborts before turn_end (dropped_aborted with outcome=completed, anyToolError=false)
      branch.push({ id: "a6", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c6", name: "codemode" }] } });
      const r6 = await ctrl.executeCodemodeCall(
        "c6",
        `await acm.graft({ to: "root", headline: "h3", payload: "p3" }); const lateLeak = 123; return lateLeak;`,
        undefined,
        makeCtx(),
      );
      expect(r6.ok, r6.text).toBe(true);
      expect(r6.barrierCrossed).toBeDefined();
      const ac3 = new AbortController();
      ac3.abort();
      branch.push({ id: "tr6", type: "message", message: { role: "toolResult", toolCallId: "c6", toolName: "codemode", details: { postBarrier: r6.postBarrier } } });
      await ctrl.handleTurnEnd(["tr6"], makeCtx(ac3.signal), "a6", { outcome: "completed", anyToolError: false });

      // Must already be rolled back right after handleTurnEnd (even before next cell or agent_settled)
      expect(ctrl.getCachedVarsInventoryLine()).toContain("orig");
      branch.push({ id: "a7", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c7", name: "codemode" }] } });
      const r7 = await ctrl.executeCodemodeCall(
        "c7",
        `return [orig, typeof lateLeak];`,
        undefined,
        makeCtx(),
      );
      expect(r7.ok, r7.text).toBe(true);
      expect(r7.cellExec?.value).toEqual([42, "undefined"]);
    } finally {
      await ctrl.shutdown();
    }
  });


  test("CM-037: multi-text companion + pretty JSON compacts losslessly without truncation notice or auto-page", async () => {
    const dir = makeTmp("cm5c-cm037-");
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
      },
    });
    const pi = { appendEntry: () => {}, sendMessage: () => {}, getAllTools: () => [] } as unknown as ExtensionAPI;
    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const ctx = {
      cwd: dir,
      sessionManager: { getSessionId: () => "sess-cm037", getLeafId: () => null, getBranch: () => [], getEntries: () => [] },
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] }, durationMs: 0 }),
    } as unknown as ExtensionToolContext;

    try {
      const code = `// @options: {"max_output_tokens": 170}
const rows = Array.from({ length: 18 }, (_, i) => ({ id: i + 1, ok: true }));
text("ok");
text(JSON.stringify(rows, null, 2));`;
      const res = await ctrl.executeCodemodeCall("c1", code, undefined, ctx);
      expect(res.ok, res.text).toBe(true);
      expect(res.text).toContain("==> text 1/2 <==\nok");
      expect(res.text).toContain("==> text 2/2 <==\n[");
      expect(res.text).not.toContain("[output truncated");
      expect(res.pageId).toBeUndefined();
      expect(res.pageIds).toBeUndefined();
      expect(res.text.length).toBeLessThanOrEqual(170 * 4);
      const secondPart = res.text.split("==> text 2/2 <==\n")[1]!;
      expect(JSON.parse(secondPart)).toHaveLength(18);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("CM-038: PageStore preserves mixed CRLF/LF losslessly and auto-paging recognizes built-in grep limit reached notices", async () => {
    const dir = makeTmp("cm5c-cm038-");
    const store = new PageStore(join(dir, "pages"));
    const mixed = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0 ? `win-line-${i}\r\n` : `unix-line-${i}\n`,
    ).join("");
    const meta = store.put(mixed, { label: "mixed-eol", sourceEntryId: "e-1" });
    const readBack = store.read(meta.id, { offset: 1, limit: 200 }, new Set(["e-1"]));
    expect(readBack.truncated).toBe(false);
    expect(readBack.text).toBe(mixed);

    // Built-in grep truncation notice -> received output + truncatedUpstream: true
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
      },
    });
    const pi = { appendEntry: () => {}, sendMessage: () => {}, getAllTools: () => [] } as unknown as ExtensionAPI;
    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const grepPayload = `${"match-line: hello world\n".repeat(40)}\n[50.0KB limit reached]`;
    const ctx = {
      cwd: dir,
      sessionManager: { getSessionId: () => "sess-cm038", getLeafId: () => null, getBranch: () => [], getEntries: () => [] },
      tools: [{ name: "grep", description: "grep", parameters: { type: "object", properties: { pattern: { type: "string" } } } }],
      executeTool: async (name: string) => {
        if (name === "grep") {
          return {
            isError: false,
            result: { content: [{ type: "text", text: grepPayload }] },
            durationMs: 1,
          };
        }
        return { isError: true, result: { content: [{ type: "text", text: "unused" }] }, durationMs: 0 };
      },
    } as unknown as ExtensionToolContext;

    try {
      const res = await ctrl.executeCodemodeCall(
        "c-grep",
        `// @options: {"max_output_tokens": 80}\nreturn await grep("hello", { structured: false });`,
        undefined,
        ctx,
      );
      expect(res.ok, res.text).toBe(true);
      expect(res.text).toContain("received output paged as @p");
      expect(res.text).not.toContain("full output paged as @p");
      expect(res.pageId).toBeDefined();
      const verify = await ctrl.executeCodemodeCall(
        "c-check",
        `return (await page(${JSON.stringify(res.pageId)})).truncatedUpstream;`,
        undefined,
        ctx,
      );
      expect(verify.ok, verify.text).toBe(true);
      expect(verify.cellExec?.value).toBe(true);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("R1 SC1: rolled-back preserveVm=false barrier restores real checkpoint_expired oneShotVmNotice on original branch", async () => {
    const dir = makeTmp("cm-r1-sc1-oneshot-");
    const keyStore = makeKeyStore();
    const baseDir = join(dir, "cm");
    const makeCfg = (vmIdleHibernateMs = 0) =>
      resolveCodemodeConfig({
        codemode: {
          snapshots: "on",
          vmIdleHibernateMs,
          baseDir,
          jobRunDir: join(dir, "run"),
          toolAdapters: [{ tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier" }],
        },
      });
    const branch: Array<Record<string, unknown>> = [];
    const pushEntry = (entry: Record<string, unknown>) => {
      const parentId = (branch.at(-1)?.id as string | undefined) ?? null;
      branch.push({ parentId, ...entry });
    };
    const makePi = () =>
      ({
        appendEntry: (customType: string, data: unknown) => {
          pushEntry({ id: `e-${branch.length + 1}`, type: "custom", customType, data });
        },
        sendMessage: () => {},
        getAllTools: () => [{ name: "acm_graft", description: "graft", parameters: {} }],
        getActiveTools: () => ["codemode", "acm_graft"],
      }) as unknown as ExtensionAPI;
    const makeCtx = () =>
      ({
        cwd: dir,
        sessionManager: {
          getSessionId: () => "sess-r1-sc1",
          getLeafId: () => (branch.at(-1)?.id as string) ?? null,
          getBranch: () => branch,
          getEntries: () => branch,
          getSessionFile: () => join(dir, "sess.jsonl"),
          isPersisted: () => true,
        },
        tools: [{ name: "acm_graft", description: "graft" }],
        executeTool: async (name: string, args: Record<string, unknown>) => {
          if (name === "acm_graft") {
            return {
              isError: false,
              result: {
                content: [{ type: "text", text: "Graft staged" }],
                details: { to: args.to, preserveVm: args.preserveVm === true },
              },
              durationMs: 1,
            };
          }
          return { isError: true, result: { content: [{ type: "text", text: "unknown" }] }, durationMs: 1 };
        },
      }) as unknown as ExtensionToolContext;

    const ctrl = new SessionController(makePi(), makeCfg(80), { keyStore });
    const ctrlPrune = new SessionController(makePi(), makeCfg(0), { keyStore });
    try {
      // Turn 1: commit a cell with persistent `counter = 41`, then let idle hibernation dispose the VM.
      const code1 = `let counter = 41; return counter;`;
      pushEntry({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode", arguments: { code: code1 } }] } });
      ctrl.handleAgentStart(makeCtx());
      const r1 = await ctrl.executeCodemodeCall("c1", code1, undefined, makeCtx());
      expect(r1.ok, r1.text).toBe(true);
      pushEntry({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", content: [{ type: "text", text: r1.text }], isError: false } });
      await ctrl.handleTurnEnd(["tr1"], makeCtx(), "a1", { outcome: "completed", stopReason: "end_turn" });
      await ctrl.handleAgentSettled(makeCtx());

      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && !(ctrl as unknown as { vmHibernated: boolean }).vmHibernated) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect((ctrl as unknown as { vmHibernated: boolean }).vmHibernated).toBe(true);

      // Age snapshot blobs & mappings past 7-day TTL and trigger normal prune via a sibling session.
      const past = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      for (const sub of ["blobs", "mappings"]) {
        const p = join(baseDir, "snap", sub);
        for (const f of readdirSync(p)) utimesSync(join(p, f), past, past);
      }
      const otherBranch: Array<Record<string, unknown>> = [
        { id: "oa1", parentId: null, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "oc1", name: "codemode", arguments: { code: "return 77;" } }] } },
      ];
      const otherCtx = {
        cwd: dir,
        tools: [],
        executeTool: async () => ({ isError: true, result: { content: [] }, durationMs: 1 }),
        sessionManager: {
          getSessionId: () => "sess-r1-sc1-prune",
          getLeafId: () => String(otherBranch[otherBranch.length - 1]!.id),
          getBranch: () => otherBranch,
          getEntries: () => otherBranch,
          getSessionFile: () => join(dir, "other.jsonl"),
          isPersisted: () => true,
        },
      } as unknown as ExtensionToolContext;
      await ctrlPrune.executeCodemodeCall("oc1", `return 77;`, undefined, otherCtx);
      otherBranch.push({ id: "otr1", parentId: "oa1", type: "message", message: { role: "toolResult", toolCallId: "oc1", toolName: "codemode", content: [{ type: "text", text: "77" }], isError: false } });
      await ctrlPrune.handleTurnEnd(["otr1"], otherCtx, "oa1", { outcome: "completed", anyToolError: false });
      await ctrlPrune.shutdown();

      // Turn 2: wake after expired checkpoint -> real checkpoint_expired sets oneShotVmNotice;
      // first cell runs a preserveVm=false graft with no post-barrier content, then sibling tool fails -> rollback!
      const code2 = `await acm.graft({ to: "root", headline: "h", payload: "p", preserveVm: false });`;
      pushEntry({
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c2a", name: "other", arguments: {} },
            { type: "toolCall", id: "c2b", name: "codemode", arguments: { code: code2 } },
          ],
        },
      });
      ctrl.handleAgentStart(makeCtx());
      const r2 = await ctrl.executeCodemodeCall("c2b", code2, undefined, makeCtx());
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).not.toContain("checkpoint_expired");
      pushEntry({ id: "tr2a", type: "message", message: { role: "toolResult", toolCallId: "c2a", toolName: "other", isError: true } });
      pushEntry({ id: "tr2b", type: "message", message: { role: "toolResult", toolCallId: "c2b", toolName: "codemode", details: { postBarrier: r2.postBarrier } } });
      await ctrl.handleTurnEnd(["tr2a", "tr2b"], makeCtx(), "a2", { outcome: "completed", anyToolError: true });

      // Turn 3 on unchanged original branch: restored oneShotVmNotice must surface once with real checkpoint_expired & counter.
      pushEntry({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode", arguments: { code: "return typeof counter;" } }] } });
      const r3 = await ctrl.executeCodemodeCall("c3", `return typeof counter;`, undefined, makeCtx());
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.text).toContain("<codemode_vm>");
      expect(r3.text).toContain("checkpoint_expired");
      expect(r3.text).toContain("counter");
      pushEntry({ id: "tr3", type: "message", message: { role: "toolResult", toolCallId: "c3", toolName: "codemode", content: [{ type: "text", text: r3.text }], isError: false } });
      await ctrl.handleTurnEnd(["tr3"], makeCtx(), "a3", { outcome: "completed", anyToolError: false });

      // Turn 4: oneShotVmNotice must not repeat.
      pushEntry({ id: "a4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c4", name: "codemode", arguments: { code: "return typeof counter;" } }] } });
      const r4 = await ctrl.executeCodemodeCall("c4", `return typeof counter;`, undefined, makeCtx());
      expect(r4.ok, r4.text).toBe(true);
      expect(r4.text).not.toContain("checkpoint_expired");
    } finally {
      await ctrl.shutdown();
      await ctrlPrune.shutdown();
    }
  });
});