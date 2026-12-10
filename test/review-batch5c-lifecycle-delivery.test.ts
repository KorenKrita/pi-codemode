import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
  test("CM-012 & CM-089: keep.save forwards AbortSignal to ctx.ui.confirm and shows effective personal library path", async () => {
    const dir = makeTmp("cm5c-keepsave-");
    const customBaseDir = join(dir, "custom-agent", "codemode");
    const expectedLibDir = join(customBaseDir, "library");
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

    let seenTitle = "";
    let seenSignal: AbortSignal | undefined;
    const ac = new AbortController();

    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const ctx = {
      cwd: dir,
      hasUI: true,
      ui: {
        confirm: async (title: string, _msg: string, opts?: { signal?: AbortSignal }) => {
          seenTitle = title;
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
      expect(seenTitle).toContain(expectedLibDir);
      expect(seenTitle).not.toContain("~/.pi/agent/codemode/library/");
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

  test("CM-036: ask() normalizes nested cancelled UI dismissal to dismissed while preserving interrupted priority", async () => {
    const dir = makeTmp("cm5c-cm036-");
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          {
            tool: "ask_user_question",
            callKey: "ask",
            kind: "terminal",
            positionalArgs: ["questions"],
            inject: "callMeta",
            responseFormat: "dialogEnvelope",
          },
        ],
      },
    });
    const pi = { appendEntry: () => {}, sendMessage: () => {}, getAllTools: () => [] } as unknown as ExtensionAPI;
    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const makeCtx = () =>
      ({
        cwd: dir,
        sessionManager: { getSessionId: () => "sess-cm036", getLeafId: () => null, getBranch: () => [], getEntries: () => [] },
        tools: [{ name: "ask_user_question", description: "ask", parameters: { type: "object", properties: { questions: { type: "array" } } } }],
        executeTool: async (_name: string, _args: unknown, opts?: { signal?: AbortSignal }) => {
          if (opts?.signal?.aborted) {
            return {
              isError: false,
              result: {
                content: [{ type: "text", text: "Aborted" }],
                details: { status: "cancelled", cancelled: true },
              },
              durationMs: 1,
            };
          }
          return {
            isError: false,
            result: {
              content: [{ type: "text", text: "User declined to answer questions" }],
              details: { status: "cancelled", cancelled: true },
            },
            durationMs: 1,
          };
        },
      }) as unknown as ExtensionToolContext;

    try {
      const rDismiss = await ctrl.executeCodemodeCall(
        "c1",
        `await ask([{ question: "Pick?", header: "Pick", options: [{ label: "A", description: "a" }] }]);`,
        undefined,
        makeCtx(),
      );
      expect(rDismiss.ok, rDismiss.text).toBe(true);
      const parsedDismiss = JSON.parse(rDismiss.text);
      expect(parsedDismiss.status).toBe("dismissed");
      expect(rDismiss.terminalControl?.outcome.details?.status).toBe("dismissed");

      const ac = new AbortController();
      const ctxAbort = {
        ...makeCtx(),
        executeTool: async () => {
          ac.abort();
          return {
            isError: false,
            result: {
              content: [{ type: "text", text: "User declined to answer questions" }],
              details: { status: "cancelled", cancelled: true },
            },
            durationMs: 1,
          };
        },
      } as unknown as ExtensionToolContext;
      const rInterrupt = await ctrl.executeCodemodeCall(
        "c2",
        `await ask([{ question: "Pick?", header: "Pick", options: [{ label: "A", description: "a" }] }]);`,
        ac.signal,
        ctxAbort,
      );
      expect(rInterrupt.ok, rInterrupt.text).toBe(true);
      const parsedInterrupt = JSON.parse(rInterrupt.text);
      expect(parsedInterrupt.status).toBe("interrupted");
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
        `// @options: {"max_output_tokens": 80}\nreturn await grep("hello");`,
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

  test("CM-090: post-barrier terminal error truncating guest output reports truncated: true in cell_summary telemetry", async () => {
    const dir = makeTmp("cm5c-cm090-");
    const telDir = join(dir, "telemetry");
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        telemetry: { enabled: true, dir: telDir },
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

    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const ctx = {
      cwd: dir,
      hasUI: false,
      sessionManager: {
        getSessionId: () => "sess-cm090",
        getLeafId: () => (branch.at(-1)?.id as string) ?? null,
        getBranch: () => branch,
        getEntries: () => branch,
      },
      tools: [{ name: "acm_graft", description: "graft" }],
      executeTool: async (name: string) => {
        if (name === "acm_graft") {
          return { isError: false, result: { content: [{ type: "text", text: "Graft staged" }], details: { preserveVm: false } }, durationMs: 1 };
        }
        return { isError: true, result: { content: [{ type: "text", text: "unused" }] }, durationMs: 0 };
      },
    } as unknown as ExtensionToolContext;

    try {
      const r1 = await ctrl.executeCodemodeCall(
        "c-tel",
        `// @options: {"max_output_tokens": 100}
text("short");
await acm.graft({ to: "root", headline: "h", payload: "p" });
await keep("h", () => 1);
text("Z".repeat(2000));
await keep.save("h");`,
        undefined,
        ctx,
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.postBarrier?.ok).toBe(false);
      expect(r1.postBarrier?.text).toContain("[output truncated");

    } finally {
      await ctrl.shutdown();
    }
    const telFiles = readdirSync(telDir).filter((f) => f.endsWith(".jsonl"));
    expect(telFiles.length).toBeGreaterThan(0);
    const lines = readFileSync(join(telDir, telFiles[0]!), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const summary = lines.find((e) => e.event === "cell_summary");
    expect(summary).toBeDefined();
    expect(summary?.truncated).toBe(true);
  });
});