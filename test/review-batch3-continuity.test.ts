import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { KeyStore } from "../src/crypto/index.ts";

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
import { createPiCodemodeExtension } from "../src/index.ts";
import { resolveAgentDir, resolveCodemodeConfig } from "../src/pi-adapters/config.ts";
import { SessionController } from "../src/pi-adapters/session-controller.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch CM-3 + ACM-04 review regressions (continuity, pages, snapshots, session control)", () => {
  test("CM-018: page.pin refuses redacted source entries instead of leaking preview", async () => {
    const dir = makeTmp("cm3-cm018-");
    const config = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const entries: any[] = [];
    const appended: any[] = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const controller = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: {
        getSessionId: () => "sess-cm018",
        getLeafId: () => entries.at(-1)?.id ?? null,
        getBranch: () => entries,
        getEntries: () => entries,
      },
    } as unknown as ExtensionToolContext);

    try {
      entries.push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await controller.executeCodemodeCall("c1", `const m = await page.put("REDACTED-FIXTURE-42", "secret"); await page.pin(m.id, true); return m.id;`, undefined, makeCtx());
      expect(r1.ok, r1.text).toBe(true);
      const pid = String(r1.cellExec?.value);
      entries.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", details: { pageIds: [pid] } } });
      await controller.handleTurnEnd(["tr1"], makeCtx(), "a1");

      // Redact authoritative source entry on current branch
      entries.push({ id: "ce1", type: "context_edit", targetId: "tr1", content: null });

      entries.push({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      const r2 = await controller.executeCodemodeCall(
        "c2",
        `
          let readErr = null, pinErr = null;
          try { await page(${JSON.stringify(pid)}); } catch (e) { readErr = e.code; }
          try { await page.pin(${JSON.stringify(pid)}, true); } catch (e) { pinErr = e.code; }
          return { readErr, pinErr, list: (await page.list()).map(p => p.id) };
        `,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).not.toContain("REDACTED-FIXTURE-42");
      expect(r2.cellExec?.value).toEqual({ readErr: "ENOENT", pinErr: "ENOENT", list: [] });
    } finally {
      await controller.shutdown();
    }
  });

  test("ACM-04: post-barrier continuation sees target ancestry pages and single-hop departed pages without rolling over prior handoffs", async () => {
    const dir = makeTmp("cm3-acm04-");
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier", positionalArgs: ["to", "headline", "payload"] },
        ],
      },
    });
    const branches = new Map<string, any[]>();
    const allEntries: any[] = [];
    let activeBranch: any[] = [];
    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const controller = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const makeCtx = (graftDetails?: Record<string, unknown>): ExtensionToolContext => ({
      cwd: dir,
      tools: [{ name: "acm_graft", description: "graft" }],
      executeTool: async (name: string) => {
        if (name === "acm_graft") {
          return {
            isError: false,
            durationMs: 1,
            result: {
              content: [{ type: "text", text: "staged" }],
              details: { status: "staged", preserveVm: false, ...graftDetails },
            },
          };
        }
        return { isError: true, result: { content: [{ type: "text", text: "unused" }] } };
      },
      sessionManager: {
        getSessionId: () => "sess-acm04",
        getLeafId: () => activeBranch.at(-1)?.id ?? null,
        getBranch: (leafId?: string) => (leafId && branches.has(leafId) ? branches.get(leafId)! : activeBranch),
        getEntries: () => allEntries,
      },
    } as unknown as ExtensionToolContext);

    try {
      // Branch target has p1 (not on current branch)
      const tCall = { id: "ta1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "codemode" }] } };
      activeBranch = [tCall];
      allEntries.push(tCall);
      const rt = await controller.executeCodemodeCall("tc1", `return (await page.put("target-branch-text", "target")).id;`, undefined, makeCtx());
      expect(rt.ok, rt.text).toBe(true);
      const pTarget = String(rt.cellExec?.value);
      const tRes = { id: "ttr1", type: "message", message: { role: "toolResult", toolCallId: "tc1", toolName: "codemode", details: { pageIds: [pTarget] } } };
      activeBranch.push(tRes);
      allEntries.push(tRes);
      branches.set("ttr1", [...activeBranch]);
      await controller.handleTurnEnd(["ttr1"], makeCtx(), "ta1");

      // Separate old branch has pOld (only handed off from an even earlier branch) and pDirect (created directly on active branch)
      const oldCall = { id: "oa1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "oc1", name: "codemode" }] } };
      activeBranch = [oldCall];
      allEntries.push(oldCall);
      const ro = await controller.executeCodemodeCall("oc1", `return (await page.put("two-hops-ago", "old")).id;`, undefined, makeCtx());
      const pOld = String(ro.cellExec?.value);
      const oldRes = { id: "otr1", type: "message", message: { role: "toolResult", toolCallId: "oc1", toolName: "codemode", details: { pageIds: [pOld] } } };
      activeBranch.push(oldRes);
      allEntries.push(oldRes);
      await controller.handleTurnEnd(["otr1"], makeCtx(), "oa1");

      // Current branch starts with branch_summary handing off pOld, then creates pDirect directly
      const bsPrior = { id: "bs0", type: "branch_summary", parentId: null, fromId: "otr1", summary: "prior", details: { handedOffPageIds: [pOld], structuredPageHandoff: true } };
      const curCall = { id: "ca1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "cc1", name: "codemode" }] } };
      activeBranch = [bsPrior, curCall];
      allEntries.push(bsPrior, curCall);
      const rc = await controller.executeCodemodeCall("cc1", `return (await page.put("direct-departing", "direct")).id;`, undefined, makeCtx());
      const pDirect = String(rc.cellExec?.value);
      const curRes = { id: "ctr1", type: "message", message: { role: "toolResult", toolCallId: "cc1", toolName: "codemode", details: { pageIds: [pDirect] } } };
      activeBranch.push(curRes);
      allEntries.push(curRes);
      await controller.handleTurnEnd(["ctr1"], makeCtx(), "ca1");

      // Mid-cell graft back to target "ttr1": pi-context staged details expose targetId="ttr1" and single-hop handedOffPageIds=[pDirect]
      const gCall = { id: "ga1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "gc1", name: "codemode" }] } };
      activeBranch.push(gCall);
      allEntries.push(gCall);
      const rg = await controller.executeCodemodeCall(
        "gc1",
        `
          const pPre = (await page.put("pre-barrier-same-cell", "pre")).id;
          await acm.graft("L2", "return to target", "carry");
          const visible = (await page.list()).map(x => x.id).sort();
          const targetRead = (await page(${JSON.stringify(pTarget)})).text;
          const directRead = (await page(${JSON.stringify(pDirect)})).text;
          let oldErr = null;
          try { await page(${JSON.stringify(pOld)}); } catch (e) { oldErr = e.code; }
          return { visible, targetRead, directRead, oldErr };
        `,
        undefined,
        makeCtx({ targetId: "ttr1", handedOffPageIds: [pDirect] }),
      );
      expect(rg.ok, rg.text).toBe(true);
      const postVal = rg.cellExec?.value as { visible: string[]; targetRead: string; directRead: string; oldErr: string | null };
      expect(postVal.targetRead).toBe("target-branch-text");
      expect(postVal.directRead).toBe("direct-departing");
      expect(postVal.oldErr).toBe("ENOENT");
      expect(postVal.visible).toContain(pTarget);
      expect(postVal.visible).toContain(pDirect);
      expect(postVal.visible).not.toContain(pOld);
    } finally {
      await controller.shutdown();
    }
  });

  test("CM-019: explicit preserveVm:false clear boundary prevents hot-reinit/cold-recovery from resurrecting pre-clear ancestor heap", async () => {
    const dir = makeTmp("cm3-cm019-");
    const keyStore = makeKeyStore();
    const config = resolveCodemodeConfig({ codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const branches = new Map<string, any[]>();
    const allEntries: any[] = [];
    let activeBranch: any[] = [];
    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const controller = new SessionController(pi, config, { keyStore });
    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: {
        getSessionId: () => "sess-cm019",
        getLeafId: () => activeBranch.at(-1)?.id ?? null,
        getBranch: (leafId?: string) => (leafId && branches.has(leafId) ? branches.get(leafId)! : activeBranch),
        getEntries: () => allEntries,
      },
    } as unknown as ExtensionToolContext);

    try {
      // Branch A: commit checkpoint with secretVal = 7
      const a1 = { id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } };
      activeBranch = [a1];
      allEntries.push(a1);
      const r1 = await controller.executeCodemodeCall("c1", `const secretVal = 7; return secretVal;`, undefined, makeCtx());
      expect(r1.ok, r1.text).toBe(true);
      const tr1 = { id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } };
      activeBranch.push(tr1);
      allEntries.push(tr1);
      branches.set("tr1", [...activeBranch]);
      await controller.handleTurnEnd(["tr1"], makeCtx(), "a1");

      // Branch B: programmatic graft onto non-root ancestor (still containing tr1!) with preserveVm: false
      const bsClear = { id: "bsB", type: "branch_summary", parentId: "tr1", fromId: "tr1", summary: "cleared", details: { preserveVm: false } };
      const branchB = [...activeBranch, bsClear];
      allEntries.push(bsClear);
      branches.set("bsB", branchB);

      // Branch C: programmatic graft from B to root with preserveVm: true
      const bsKeep = { id: "bsC", type: "branch_summary", parentId: null, fromId: "bsB", summary: "to root", details: { preserveVm: true } };
      const a2 = { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } };
      activeBranch = [bsKeep, a2];
      allEntries.push(bsKeep, a2);

      // Hot switch in same process MUST NOT resurrect secretVal = 7 from pre-clear ancestor tr1
      const r2 = await controller.executeCodemodeCall("c2", `return typeof secretVal;`, undefined, makeCtx());
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toBe("undefined");
    } finally {
      await controller.shutdown();
    }
  });

  test("CM-058: auto-paging marks native grep line truncation as truncatedUpstream with received output hint", async () => {
    const dir = makeTmp("cm3-cm058-");
    const config = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const controller = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const bigLine = "OBS " + "x".repeat(490);
    const bigText = Array.from({ length: 120 }, (_, i) => `records.log:${i + 1}: ${bigLine}`).join("\n") +
      "\n\n[Some lines truncated to 500 chars. Use read tool to see full lines]";
    const ctx: ExtensionToolContext = {
      cwd: dir,
      tools: [{ name: "grep", description: "native grep", parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } } }],
      executeTool: async (name: string) => {
        if (name === "grep") {
          return {
            isError: false,
            durationMs: 2,
            result: {
              content: [{ type: "text", text: bigText }],
              details: { linesTruncated: true },
            },
          };
        }
        return { isError: true, result: { content: [{ type: "text", text: "unused" }] } };
      },
      sessionManager: {
        getSessionId: () => "sess-cm058",
        getLeafId: () => null,
        getBranch: () => [],
        getEntries: () => [],
      },
    } as unknown as ExtensionToolContext;

    try {
      const r = await controller.executeCodemodeCall("g1", `return await grep("OBS", "records.log");`, undefined, ctx);
      expect(r.ok, r.text).toBe(true);
      expect(r.pageId).toBeTruthy();
      expect(r.text).toContain("received output paged as @");
      expect(r.text).not.toContain("full output paged as @");

      const rCheck = await controller.executeCodemodeCall("g2", `return (await page(${JSON.stringify(r.pageId)})).truncatedUpstream;`, undefined, ctx);
      expect(rCheck.ok, rCheck.text).toBe(true);
      expect(rCheck.cellExec?.value).toBe(true);
    } finally {
      await controller.shutdown();
    }
  });

  test("CM-059: keep(name, boundFn) validates unambiguous function binding using original source without relaxing capture checks", async () => {
    const dir = makeTmp("cm3-cm059-");
    const config = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const entries: any[] = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        entries.push({ id: `k-${entries.length}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const controller = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: {
        getSessionId: () => "sess-cm059",
        getLeafId: () => entries.at(-1)?.id ?? null,
        getBranch: () => entries,
        getEntries: () => entries,
      },
    } as unknown as ExtensionToolContext);

    try {
      const r1 = await controller.executeCodemodeCall("k1", `await keep("quote", n => n * 10); return quote(7);`, undefined, makeCtx());
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.cellExec?.value).toBe(70);

      // Bound variable referencing prior kept helper must succeed
      const r2 = await controller.executeCodemodeCall(
        "k2",
        `const netQuote = n => quote(n) - 1; await keep("netQuote", netQuote); return netQuote(7);`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toBe(69);

      // Bound variable capturing cell-local value must STILL be rejected
      const r3 = await controller.executeCodemodeCall(
        "k3",
        `const bias = 5; const bad = n => quote(n) + bias; await keep("bad", bad);`,
        undefined,
        makeCtx(),
      );
      expect(r3.ok).toBe(false);
      expect(r3.text).toContain("bias");
    } finally {
      await controller.shutdown();
    }

    // Reopen fresh controller: persisted canonical source must reinstall cleanly
    const c2 = new SessionController(pi, config, { keyStore: makeKeyStore() });
    try {
      const rReopen = await c2.executeCodemodeCall("k4", `return [typeof netQuote, netQuote(7)];`, undefined, makeCtx());
      expect(rReopen.ok, rReopen.text).toBe(true);
      expect(rReopen.cellExec?.value).toEqual(["function", 69]);
    } finally {
      await c2.shutdown();
    }
  });

  test("CM-060: snapshot eviction prioritizes leaf-latest images over internal-node checkpoints within 3-image cap", async () => {
    const dir = makeTmp("cm3-cm060-");
    const keyStore = makeKeyStore();
    const config = resolveCodemodeConfig({ codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const allEntries: any[] = [];
    const branches = new Map<string, any[]>();
    let activeBranch: any[] = [];
    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: {
        getSessionId: () => "sess-cm060",
        getLeafId: () => activeBranch.at(-1)?.id ?? null,
        getBranch: (leafId?: string) => (leafId && branches.has(leafId) ? branches.get(leafId)! : activeBranch),
        getEntries: () => allEntries,
      },
    } as unknown as ExtensionToolContext);

    const runStep = async (
      ctrl: SessionController,
      parentId: string | null,
      idBase: string,
      code: string,
    ) => {
      const base = parentId ? [...(branches.get(parentId) ?? [])] : [];
      const a = { id: `a_${idBase}`, parentId, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `call_${idBase}`, name: "codemode" }] } };
      activeBranch = [...base, a];
      allEntries.push(a);
      const r = await ctrl.executeCodemodeCall(`call_${idBase}`, code, undefined, makeCtx());
      expect(r.ok, r.text).toBe(true);
      const tr = { id: `tr_${idBase}`, parentId: a.id, type: "message", message: { role: "toolResult", toolCallId: `call_${idBase}`, toolName: "codemode" } };
      activeBranch.push(tr);
      allEntries.push(tr);
      branches.set(tr.id, [...activeBranch]);
      await ctrl.handleTurnEnd([tr.id], makeCtx(), a.id);
      return tr.id;
    };

    const c1 = new SessionController(pi, config, { keyStore });
    let leafA = "";
    let leafB = "";
    let leafC = "";
    try {
      // Root shared node
      const rootNode = await runStep(c1, null, "r", `let mark = "root"; return mark;`);
      // Leaf A
      leafA = await runStep(c1, rootNode, "A", `mark = "A"; return mark;`);
      await new Promise((r) => setTimeout(r, 15));
      // Branch B intermediate internal node B1 (newer than A)
      const nodeB1 = await runStep(c1, rootNode, "B1", `mark = "B1"; return mark;`);
      await new Promise((r) => setTimeout(r, 15));
      // Leaf B extends B1
      leafB = await runStep(c1, nodeB1, "B", `mark = "B"; return mark;`);
      await new Promise((r) => setTimeout(r, 15));
      // Leaf C forks from B1 (so B1 is now an internal node, leaves are A, B, C)
      leafC = await runStep(c1, nodeB1, "C", `mark = "C"; return mark;`);
    } finally {
      await c1.shutdown();
    }

    // Cold-restore leaf A, leaf B, leaf C — all three MUST still have their checkpoints!
    for (const [leaf, expected] of [
      [leafA, "A"],
      [leafB, "B"],
      [leafC, "C"],
    ] as const) {
      const probeCtrl = new SessionController(pi, config, { keyStore });
      try {
        activeBranch = [
          ...(branches.get(leaf) ?? []),
          { id: `probe_${expected}`, parentId: leaf, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `p_${expected}`, name: "codemode" }] } },
        ];
        const r = await probeCtrl.executeCodemodeCall(`p_${expected}`, `return typeof mark === "string" ? mark : null;`, undefined, makeCtx());
        expect(r.ok, r.text).toBe(true);
        expect(r.cellExec?.value).toBe(expected);
      } finally {
        await probeCtrl.shutdown();
      }
    }
  });

  test("CM-061: page(id, { grep: fn }) rejects non-string grep in guest before JSON serialization", async () => {
    const dir = makeTmp("cm3-cm061-");
    const config = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const pi = { appendEntry: () => {}, sendMessage: () => {}, getAllTools: () => [] } as unknown as ExtensionAPI;
    const controller = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const ctx: ExtensionToolContext = {
      cwd: dir,
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: { getSessionId: () => "sess-cm061", getLeafId: () => null, getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionToolContext;

    try {
      const r = await controller.executeCodemodeCall(
        "p1",
        `
          const m = await page.put('{"s":"alpha"}', "j");
          let err1 = null, err2 = null;
          try { await page(m.id, { grep: line => line.includes("never") }); } catch (e) { err1 = e.code; }
          try { await page(m.id, { grep: line => true, json: true }); } catch (e) { err2 = e.code; }
          return { err1, err2 };
        `,
        undefined,
        ctx,
      );
      expect(r.ok, r.text).toBe(true);
      expect(r.cellExec?.value).toEqual({ err1: "INVALID_OPTION", err2: "INVALID_OPTION" });
    } finally {
      await controller.shutdown();
    }
  });

  test("CM-064: one-shot VM restart loss notice survives a failed turn_end and clears only after a completed turn", async () => {
    const dir = makeTmp("cm3-cm064-");
    const keyStore = makeKeyStore();
    const config = resolveCodemodeConfig({ codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const entries: any[] = [];
    const pi = { appendEntry: () => {}, sendMessage: () => {}, getAllTools: () => [] } as unknown as ExtensionAPI;
    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: { getSessionId: () => "sess-cm064", getLeafId: () => entries.at(-1)?.id ?? null, getBranch: () => entries, getEntries: () => entries },
    } as unknown as ExtensionToolContext);

    const c1 = new SessionController(pi, config, { keyStore });
    try {
      entries.push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      await c1.executeCodemodeCall("c1", `const onOldBranch = 123; return onOldBranch;`, undefined, makeCtx());
      entries.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } });
      await c1.handleTurnEnd(["tr1"], makeCtx(), "a1", { outcome: "completed" });
      // Add an unmapped second toolResult so cold restart produces mapping_missing with lost bindings: onOldBranch
      entries.push({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      entries.push({ id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "codemode" } });
    } finally {
      await c1.shutdown();
    }

    const c2 = new SessionController(pi, config, { keyStore });
    try {
      entries.push({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } });
      const r3 = await c2.executeCodemodeCall("c3", `return typeof onOldBranch;`, undefined, makeCtx());
      expect(r3.cellExec?.value).toBe("undefined");

      // First request shows the notice, then fails with 503 (outcome: "error")
      const p1 = c2.projectEphemeralContext([{ role: "toolResult", content: "ok" }], makeCtx());
      expect(JSON.stringify(p1)).toContain("onOldBranch");
      await c2.handleTurnEnd([], makeCtx(), "a3", { outcome: "error", stopReason: "error" });

      // Retry request MUST STILL show the notice!
      const p2 = c2.projectEphemeralContext([{ role: "toolResult", content: "ok" }], makeCtx());
      expect(JSON.stringify(p2)).toContain("onOldBranch");
      await c2.handleTurnEnd([], makeCtx(), "a3", { outcome: "completed", stopReason: "stop" });

      // Subsequent completed turn clears the one-shot notice
      const p3 = c2.projectEphemeralContext([{ role: "toolResult", content: "ok" }], makeCtx());
      expect(p3).toBeUndefined();
    } finally {
      await c2.shutdown();
    }
  });

  test("CM-065: T3 session reopen restarts keep-alive timer for surviving running background jobs", async () => {
    const dir = makeTmp("cm3-cm065-");
    const env = { ...process.env, T3_MCP_URL: "http://127.0.0.1:9999/mcp" };
    const config = resolveCodemodeConfig(
      { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run"), t3KeepAliveMs: 80 } },
      env,
    );
    const keepAlives: any[] = [];
    const makePi = () => ({
      appendEntry: () => {},
      sendMessage: (msg: any) => keepAlives.push(msg),
      getAllTools: () => [],
    }) as unknown as ExtensionAPI;

    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: { getSessionId: () => "sess-cm065", getLeafId: () => "root", getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionToolContext);

    const c1 = new SessionController(makePi(), config, { keyStore: makeKeyStore() });
    let jobId = "";
    try {
      c1.syncSessionMeta(makeCtx());
      const started = await c1.getJobManager().launch({
        command: "sleep 3",
        cwd: dir,
        branchId: "root",
        survive: true,
        waitForMs: 0,
      });
      jobId = started.jobId;
      c1.notifyJobLaunched(jobId);
    } finally {
      await c1.shutdown();
    }

    // Reopen session in a new controller without launching any new job
    const beforeCount = keepAlives.length;
    const c2 = new SessionController(makePi(), config, { keyStore: makeKeyStore() });
    try {
      await c2.resetForBranchOrSession(makeCtx());
      await new Promise((r) => setTimeout(r, 320));
      expect(keepAlives.length).toBeGreaterThan(beforeCount);
      await c2.getJobManager().kill(jobId, "root", new Set(["root"])).catch(() => {});
    } finally {
      await c2.shutdown();
    }
  });

  test("CM-066: tilde-prefixed PI_CODING_AGENT_DIR expands consistently for settings.json and default baseDir", () => {
    const fakeHome = makeTmp("cm3-cm066-");
    const profileDir = join(fakeHome, "profile");
    const explicitBase = join(fakeHome, "third-base");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      join(profileDir, "settings.json"),
      JSON.stringify({ codemode: { baseDir: explicitBase } }),
    );

    const env = { ...process.env, HOME: fakeHome, PI_CODING_AGENT_DIR: "~/profile" };
    expect(resolveAgentDir(env)).toBe(profileDir);

    const cfgFallback = resolveCodemodeConfig({}, env);
    expect(cfgFallback.baseDir).toBe(join(profileDir, "codemode"));

    const registeredTools: ToolDefinition[] = [];
    const handlers = new Map<string, Function[]>();
    const pi = {
      registerTool: (def: ToolDefinition) => registeredTools.push(def),
      on: (ev: string, fn: Function) => {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      getAllTools: () => registeredTools,
    } as unknown as ExtensionAPI;

    const ext = createPiCodemodeExtension({ env });
    const { controller } = ext(pi);
    try {
      expect((controller as unknown as { config: { baseDir: string } }).config.baseDir).toBe(explicitBase);
    } finally {
      void controller.shutdown();
    }
  });

  test("CM-094 & CM-096: raw read override declares outputSchema and native bash override uses config.defaultWaitForMs", async () => {
    const dir = makeTmp("cm3-cm094-096-");
    const registeredTools = new Map<string, ToolDefinition>();
    const pi = {
      registerTool: (def: ToolDefinition) => registeredTools.set(def.name, def),
      on: () => {},
      getAllTools: () => [...registeredTools.values()],
    } as unknown as ExtensionAPI;

    const ext = createPiCodemodeExtension({
      settings: { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run"), defaultWaitForMs: 80 } },
    });
    const { controller } = ext(pi);
    try {
      // CM-094: read declares READ_OUTPUT_SCHEMA
      const readDef = registeredTools.get("read");
      expect(readDef?.outputSchema).toBeDefined();
      expect((readDef?.outputSchema as { properties?: Record<string, unknown> })?.properties).toHaveProperty("content");
      expect((readDef?.outputSchema as { properties?: Record<string, unknown> })?.properties).toHaveProperty("hash");
      expect((readDef?.outputSchema as { properties?: Record<string, unknown> })?.properties).toHaveProperty("lineCount");

      // CM-096: native bash override respects config.defaultWaitForMs when waitForMs omitted
      const bashDef = registeredTools.get("bash");
      expect(bashDef).toBeDefined();
      const ctx = {
        cwd: dir,
        tools: [],
        executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
        sessionManager: { getSessionId: () => "sess-cm096", getLeafId: () => "root", getBranch: () => [], getEntries: () => [] },
      } as unknown as ExtensionToolContext;
      const res = await bashDef!.execute(
        "b1",
        { command: "sleep 0.6; printf done" },
        undefined,
        undefined,
        ctx,
      );
      const sc = (res as { structuredContent?: { status?: string; job_id?: string } }).structuredContent;
      expect(sc?.status).toBe("running");
      if (sc?.job_id) await controller.getJobManager().kill(sc.job_id, "root", new Set(["root"])).catch(() => {});
    } finally {
      await controller.shutdown();
    }
  });

  test("CM-095: keep.save treats ctx.hasUI === false as unavailable even when stub confirm exists", async () => {
    const dir = makeTmp("cm3-cm095-");
    const config = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const pi = { appendEntry: () => {}, sendMessage: () => {}, getAllTools: () => [] } as unknown as ExtensionAPI;
    const controller = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const headlessCtx = {
      cwd: dir,
      hasUI: false,
      ui: { confirm: async () => false },
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: { getSessionId: () => "sess-cm095", getLeafId: () => null, getBranch: () => [], getEntries: () => [] },
    } as unknown as ExtensionToolContext;

    try {
      const r = await controller.executeCodemodeCall(
        "ks1",
        `await keep("inc", x => x + 1); await keep.save("inc");`,
        undefined,
        headlessCtx,
      );
      expect(r.ok).toBe(false);
      expect(r.text).toContain("non-interactive mode");
      expect(r.text).not.toContain("cancelled by user");
    } finally {
      await controller.shutdown();
    }
  });

  test("CM-098: forget.all() in a cell that subsequently throws does not report cleared bindings as lost after cold restart", async () => {
    const dir = makeTmp("cm3-cm098-");
    const keyStore = makeKeyStore();
    const config = resolveCodemodeConfig({ codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const entries: any[] = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        entries.push({ id: `k-${entries.length}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      tools: [],
      executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
      sessionManager: { getSessionId: () => "sess-cm098", getLeafId: () => entries.at(-1)?.id ?? null, getBranch: () => entries, getEntries: () => entries },
    } as unknown as ExtensionToolContext);

    const c1 = new SessionController(pi, config, { keyStore });
    try {
      // Cell 1 commits scratch + kept helper twice
      entries.push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await c1.executeCodemodeCall("c1", `const scratch = 42; await keep("twice", n => n * 2); return twice(scratch);`, undefined, makeCtx());
      expect(r1.ok, r1.text).toBe(true);
      entries.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } });
      await c1.handleTurnEnd(["tr1"], makeCtx(), "a1");

      // Cell 2 runs forget.all({ includeKept: true }) and then throws
      entries.push({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      const r2 = await c1.executeCodemodeCall("c2", `forget.all({ includeKept: true }); throw new Error("after clear");`, undefined, makeCtx());
      expect(r2.ok).toBe(false);
      expect(r2.forgetAllRequested).toBe(true);
      entries.push({
        id: "tr2",
        type: "message",
        message: { role: "toolResult", toolCallId: "c2", toolName: "codemode", details: { ok: false, vmCleared: true } },
      });
      await c1.handleTurnEnd(["tr2"], makeCtx(), "a2");
    } finally {
      await c1.shutdown();
    }

    // Cold restart before any subsequent successful cell
    const c2 = new SessionController(pi, config, { keyStore });
    try {
      entries.push({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } });
      const r3 = await c2.executeCodemodeCall("c3", `return { s: typeof scratch, t: typeof twice };`, undefined, makeCtx());
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.cellExec?.value).toEqual({ s: "undefined", t: "undefined" });
      // Must NOT claim scratch or twice were lost!
      const projected = c2.projectEphemeralContext([{ role: "toolResult", content: "ok" }], makeCtx());
      expect(projected).toBeUndefined();
    } finally {
      await c2.shutdown();
    }
  });
});