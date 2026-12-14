import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

    const warnings: string[] = [];
    const makeCtx = (): ExtensionToolContext => ({
      cwd: dir,
      ui: { notify: (msg: string) => warnings.push(msg) },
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
      // Realistic Pi SessionEntry objects carry undefined optional fields; they must never leak into snapshot mapping JSON.
      const tr = { id: `tr_${idBase}`, parentId: a.id, type: "message", customType: undefined, message: { role: "toolResult", toolCallId: `call_${idBase}`, toolName: "codemode", details: undefined } };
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
      expect(warnings).toEqual([]);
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

  test("A3/A6 regression: barrier graft with intervening custom boundary draft anchors snapshot, bindings, and KV onto new branch", async () => {
    const dir = makeTmp("cm3-a3-a6-");
    const ks = makeKeyStore();
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "on",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier", positionalArgs: ["to", "headline", "payload"] },
        ],
      },
    });

    type Entry = {
      id: string;
      parentId: string | null;
      type: string;
      customType?: string;
      data?: unknown;
      fromId?: string;
      details?: Record<string, unknown>;
      message?: Record<string, unknown>;
    };
    const allEntries: Entry[] = [
      { id: "u0", parentId: null, type: "message", message: { role: "user", content: [] } },
    ];
    let leafId = "u0";
    let seq = 0;
    const nextId = (p: string) => `${p}${++seq}`;
    const getBranch = (from?: string): Entry[] => {
      const byId = new Map(allEntries.map((e) => [e.id, e]));
      const out: Entry[] = [];
      let cur = from ?? leafId;
      while (cur) {
        const e = byId.get(cur);
        if (!e) break;
        out.push(e);
        cur = e.parentId ?? "";
      }
      return out.reverse();
    };
    const appendRaw = (e: Omit<Entry, "id" | "parentId"> & { id?: string; parentId?: string | null }): Entry => {
      const full: Entry = {
        ...e,
        id: e.id ?? nextId("e"),
        parentId: e.parentId !== undefined ? e.parentId : leafId,
      };
      allEntries.push(full);
      leafId = full.id;
      return full;
    };

    const makePi = () =>
      ({
        appendEntry: (customType: string, data: unknown) => {
          appendRaw({ type: "custom", customType, data });
        },
        sendMessage: () => {},
        getAllTools: () => [],
      }) as unknown as ExtensionAPI;

    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [{ name: "acm_graft", description: "barrier", parameters: { type: "object", properties: {} } }],
        executeTool: async (name: string) => {
          if (name === "acm_graft") {
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: "staged" }],
                details: { targetId: "u0", preserveVm: false },
              },
            };
          }
          return { isError: true, result: { content: [{ type: "text", text: "unexpected" }] } };
        },
        sessionManager: {
          getSessionId: () => "sess-a3-a6",
          getLeafId: () => leafId,
          getBranch,
          getEntries: () => allEntries,
        },
      }) as unknown as ExtensionToolContext;

    const c1 = new SessionController(makePi(), config, { keyStore: ks });
    try {
      const a1 = appendRaw({
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] },
      });
      const r1 = await c1.executeCodemodeCall(
        "c1",
        `await acm.graft("u0", "departed", "summary"); const afterVal = 23; await store("k", 42); return afterVal;`,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      const tr1 = appendRaw({
        id: "tr1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "codemode",
          details: { postBarrier: r1.postBarrier },
        },
      });
      // Non-model-visible boundary draft flushed BEFORE branch_summary, so summary.fromId points to the draft
      const draft = appendRaw({
        id: "draft1",
        type: "custom",
        customType: "review:batch-audit",
        data: { ok: true },
      });
      const summary = appendRaw({
        id: "sum1",
        parentId: "u0",
        type: "branch_summary",
        fromId: draft.id,
        details: { preserveVm: false },
      });
      appendRaw({
        id: "post1",
        parentId: summary.id,
        type: "custom_message",
        customType: "acm:post_barrier",
      });
      // turn_end fires after ACM commits graft
      await c1.handleTurnEnd([tr1.id], makeCtx(), a1.id);

      // Hot continuation must preserve post-barrier VM binding and KV
      const a2 = appendRaw({
        id: "a2",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] },
      });
      const r2 = await c1.executeCodemodeCall(
        "c2",
        `return { afterVal: typeof afterVal === "number" ? afterVal : null, kv: await load("k") };`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toEqual({ afterVal: 23, kv: 42 });
      const tr2 = appendRaw({
        id: "tr2",
        type: "message",
        message: { role: "toolResult", toolCallId: "c2", toolName: "codemode", details: {} },
      });
      await c1.handleTurnEnd([tr2.id], makeCtx(), a2.id);
    } finally {
      await c1.shutdown();
    }

    // Cold reopen on the grafted branch must restore snapshot binding and KV
    const c2 = new SessionController(makePi(), config, { keyStore: ks });
    try {
      const a3 = appendRaw({
        id: "a3",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] },
      });
      const r3 = await c2.executeCodemodeCall(
        "c3",
        `return { afterVal: typeof afterVal === "number" ? afterVal : null, kv: await load("k") };`,
        undefined,
        makeCtx(),
      );
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.cellExec?.value).toEqual({ afterVal: 23, kv: 42 });
    } finally {
      await c2.shutdown();
    }
  });

  test("A7 regression: post-barrier keep->forget->keep allocates monotonic revisions and forget.all({includeKept:true}) clears target-branch helpers", async () => {
    const dir = makeTmp("cm3-a7-");
    const ks = makeKeyStore();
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

    type Entry = {
      id: string;
      parentId: string | null;
      type: string;
      customType?: string;
      data?: unknown;
      fromId?: string;
      details?: Record<string, unknown>;
      message?: Record<string, unknown>;
    };
    const allEntries: Entry[] = [
      { id: "u0", parentId: null, type: "message", message: { role: "user", content: [] } },
      // Target branch has an exclusive kept helper targetOnly@1
      {
        id: "k_tgt",
        parentId: "u0",
        type: "custom",
        customType: "pi-codemode:keep",
        data: {
          type: "keep_set",
          name: "targetOnly",
          source: "(x) => x + 70",
          sha256: "e0773b2f6a16552f709075498b44787cf7e3d42f834e7c6a0d1b9fd9f6664ec8",
          revision: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      },
      // Departed sibling branch forks from u0 (does NOT have targetOnly)
      { id: "u_dep", parentId: "u0", type: "message", message: { role: "user", content: [] } },
    ];
    let leafId = "u_dep";
    let seq = 0;
    const nextId = (p: string) => `${p}${++seq}`;
    const getBranch = (from?: string): Entry[] => {
      const byId = new Map(allEntries.map((e) => [e.id, e]));
      const out: Entry[] = [];
      let cur = from ?? leafId;
      while (cur) {
        const e = byId.get(cur);
        if (!e) break;
        out.push(e);
        cur = e.parentId ?? "";
      }
      return out.reverse();
    };
    const appendRaw = (e: Omit<Entry, "id" | "parentId"> & { id?: string; parentId?: string | null }): Entry => {
      const full: Entry = {
        ...e,
        id: e.id ?? nextId("e"),
        parentId: e.parentId !== undefined ? e.parentId : leafId,
      };
      allEntries.push(full);
      leafId = full.id;
      return full;
    };

    const makePi = () =>
      ({
        appendEntry: (customType: string, data: unknown) => {
          appendRaw({ type: "custom", customType, data });
        },
        sendMessage: () => {},
        getAllTools: () => [],
      }) as unknown as ExtensionAPI;

    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [{ name: "acm_graft", description: "barrier", parameters: { type: "object", properties: {} } }],
        executeTool: async (name: string) => {
          if (name === "acm_graft") {
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: "staged" }],
                details: { targetId: "k_tgt", preserveVm: false },
              },
            };
          }
          return { isError: true, result: { content: [{ type: "text", text: "unexpected" }] } };
        },
        sessionManager: {
          getSessionId: () => "sess-a7",
          getLeafId: () => leafId,
          getBranch,
          getEntries: () => allEntries,
        },
      }) as unknown as ExtensionToolContext;

    const c1 = new SessionController(makePi(), config, { keyStore: ks });
    try {
      // Case 1: post-barrier forget.all({includeKept:true}) clears targetOnly, then keep->forget->keep registers aaRetry monotonically
      const a1 = appendRaw({
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] },
      });
      const r1 = await c1.executeCodemodeCall(
        "c1",
        `
          await acm.graft("k_tgt", "departed", "summary");
          forget.all({ includeKept: true });
          await keep("aaRetry", (n) => n + 10);
          forget("aaRetry");
          await keep("aaRetry", (n) => n + 30);
          return aaRetry(2);
        `,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.cellExec?.value).toBe(32);

      const tr1 = appendRaw({
        id: "tr1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "codemode",
          details: { postBarrier: r1.postBarrier },
        },
      });
      const summary = appendRaw({
        id: "sum1",
        parentId: "k_tgt",
        type: "branch_summary",
        fromId: tr1.id,
        details: { preserveVm: false },
      });
      appendRaw({
        id: "post1",
        parentId: summary.id,
        type: "custom_message",
        customType: "acm:post_barrier",
      });
      await c1.handleTurnEnd([tr1.id], makeCtx(), a1.id);
    } finally {
      await c1.shutdown();
    }

    // Reopen on the grafted branch: targetOnly must be gone and aaRetry must survive with rev 3 returning 32
    const c2 = new SessionController(makePi(), config, { keyStore: ks });
    try {
      appendRaw({
        id: "a2",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] },
      });
      const r2 = await c2.executeCodemodeCall(
        "c2",
        `return { hasTargetOnly: typeof targetOnly !== "undefined", aa: typeof aaRetry === "function" ? aaRetry(2) : null };`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toEqual({ hasTargetOnly: false, aa: 32 });
    } finally {
      await c2.shutdown();
    }
  });

  test("INC1 regression: ordinary Pi /tree branch_summary (no preserveVm field) preserves target branch checkpoints", async () => {
    const dir = makeTmp("cm3-inc1-");
    const ks = makeKeyStore();
    const config = resolveCodemodeConfig({
      codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    });

    type Entry = {
      id: string;
      parentId: string | null;
      type: string;
      fromId?: string;
      fromHook?: boolean;
      details?: Record<string, unknown>;
      message?: Record<string, unknown>;
    };
    const allEntries: Entry[] = [
      { id: "u0", parentId: null, type: "message", message: { role: "user", content: [] } },
    ];
    let leafId = "u0";
    const getBranch = (from?: string): Entry[] => {
      const byId = new Map(allEntries.map((e) => [e.id, e]));
      const out: Entry[] = [];
      let cur = from ?? leafId;
      while (cur) {
        const e = byId.get(cur);
        if (!e) break;
        out.push(e);
        cur = e.parentId ?? "";
      }
      return out.reverse();
    };
    const appendRaw = (e: Entry): Entry => {
      allEntries.push(e);
      leafId = e.id;
      return e;
    };

    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [],
        executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
        sessionManager: {
          getSessionId: () => "sess-inc1",
          getLeafId: () => leafId,
          getBranch,
          getEntries: () => allEntries,
        },
      }) as unknown as ExtensionToolContext;

    const c1 = new SessionController(pi, config, { keyStore: ks });
    try {
      appendRaw({
        id: "a1",
        parentId: "u0",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] },
      });
      const r1 = await c1.executeCodemodeCall("c1", "const savedVal = 201; return savedVal;", undefined, makeCtx());
      expect(r1.ok, r1.text).toBe(true);
      appendRaw({
        id: "tr1",
        parentId: "a1",
        type: "message",
        message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", details: {} },
      });
      await c1.handleTurnEnd(["tr1"], makeCtx(), "a1");

      // Departed work on sibling branch
      appendRaw({ id: "u_dep", parentId: "tr1", type: "message", message: { role: "user", content: [] } });
      // Ordinary Pi /tree navigation back to tr1 with summarize:true (fromHook=false, no preserveVm in details)
      appendRaw({
        id: "tree_sum",
        parentId: "tr1",
        type: "branch_summary",
        fromId: "u_dep",
        fromHook: false,
        details: { readFiles: [], modifiedFiles: [] },
      });
    } finally {
      await c1.shutdown();
    }

    // Cold reopen after /tree summary must still restore tr1's checkpoint (savedVal === 201)
    const c2 = new SessionController(pi, config, { keyStore: ks });
    try {
      appendRaw({
        id: "a2",
        parentId: "tree_sum",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] },
      });
      const r2 = await c2.executeCodemodeCall(
        "c2",
        `return typeof savedVal === "number" ? savedVal : null;`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toBe(201);
    } finally {
      await c2.shutdown();
    }
  });

  test("A73 regression: tilde-prefixed PI_CODING_AGENT_DIR writes VM prelude cache into expanded profile directory, never extension tree", async () => {
    const fakeHome = makeTmp("cm3-a73-home-");
    const profileDir = join(fakeHome, "profile");
    mkdirSync(profileDir, { recursive: true });
    const prevHome = process.env.HOME;
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevCache = process.env.PI_CODEMODE_PRELUDE_CACHE;
    const { existsSync, readdirSync } = await import("node:fs");
    const { VmClient } = await import("../src/runtime/index.ts");
    const runtimeTildeDir = join(process.cwd(), "src", "runtime", "~");
    const existedBefore = existsSync(runtimeTildeDir);
    process.env.HOME = fakeHome;
    process.env.PI_CODING_AGENT_DIR = "~/profile";
    delete process.env.PI_CODEMODE_PRELUDE_CACHE;
    const vm = new VmClient();
    try {
      await vm.ensureStarted();
      const cacheDir = join(profileDir, "codemode", "cache");
      expect(existsSync(cacheDir)).toBe(true);
      const files = readdirSync(cacheDir).filter((f) => f.startsWith("prelude-") && f.endsWith(".snap.gz"));
      expect(files.length).toBeGreaterThanOrEqual(1);
      if (!existedBefore) {
        expect(existsSync(runtimeTildeDir)).toBe(false);
      }
    } finally {
      await vm.dispose();
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevCache === undefined) delete process.env.PI_CODEMODE_PRELUDE_CACHE;
      else process.env.PI_CODEMODE_PRELUDE_CACHE = prevCache;
    }
  });

  test("prelude cache keeps only the latest snapshot on write and hit while preserving non-prelude files, temp files, and symlinks", async () => {
    const fakeAgent = makeTmp("cm3-prelude-prune-");
    const cacheDir = join(fakeAgent, "codemode", "cache");
    const externalTarget = join(fakeAgent, "outside.txt");
    mkdirSync(cacheDir, { recursive: true });
    const { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } = await import("node:fs");
    const { VmClient } = await import("../src/runtime/index.ts");

    writeFileSync(externalTarget, "untouched");
    writeFileSync(join(cacheDir, "prelude-000000000000000000000001.snap.gz"), "stale-1");
    writeFileSync(join(cacheDir, "prelude-000000000000000000000002.snap.gz"), "stale-2");
    writeFileSync(join(cacheDir, ".tmp-prelude-999-abcdef123456"), "inflight");
    writeFileSync(join(cacheDir, "keep-me.txt"), "keep");
    symlinkSync(externalTarget, join(cacheDir, "prelude-aaaaaaaaaaaaaaaaaaaaaaaa.snap.gz"));

    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevCache = process.env.PI_CODEMODE_PRELUDE_CACHE;
    process.env.PI_CODING_AGENT_DIR = fakeAgent;
    delete process.env.PI_CODEMODE_PRELUDE_CACHE;

    const vm1 = new VmClient();
    const vm2 = new VmClient();
    try {
      // 1. Cold start (write path) prunes old prelude-*.snap.gz files
      await vm1.ensureStarted();
      const afterWrite = readdirSync(cacheDir).sort();
      const preludeAfterWrite = afterWrite.filter((f) => /^prelude-[a-f0-9]{24}\.snap\.gz$/.test(f));
      // Only the newly written prelude + untouched symlink remain matching the pattern
      expect(preludeAfterWrite.length).toBe(2);
      expect(preludeAfterWrite).toContain("prelude-aaaaaaaaaaaaaaaaaaaaaaaa.snap.gz");
      const activeName = preludeAfterWrite.find((f) => f !== "prelude-aaaaaaaaaaaaaaaaaaaaaaaa.snap.gz")!;
      expect(activeName).toBeDefined();
      expect(afterWrite).toContain(".tmp-prelude-999-abcdef123456");
      expect(afterWrite).toContain("keep-me.txt");
      expect(readFileSync(externalTarget, "utf8")).toBe("untouched");

      // 2. Warm start (hit path) also prunes any stale prelude-*.snap.gz left behind
      writeFileSync(join(cacheDir, "prelude-000000000000000000000003.snap.gz"), "stale-3");
      await vm2.ensureStarted();
      expect(existsSync(join(cacheDir, "prelude-000000000000000000000003.snap.gz"))).toBe(false);
      expect(existsSync(join(cacheDir, activeName))).toBe(true);
      expect(readFileSync(externalTarget, "utf8")).toBe("untouched");
    } finally {
      await vm1.dispose();
      await vm2.dispose();
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevCache === undefined) delete process.env.PI_CODEMODE_PRELUDE_CACHE;
      else process.env.PI_CODEMODE_PRELUDE_CACHE = prevCache;
    }
  });

  test("A81 regression: keep(name, boundFn) respects switch lexical scope and does not fall back to outer same-named function", async () => {
    const dir = makeTmp("cm3-a81-");
    const ks = makeKeyStore();
    const config = resolveCodemodeConfig({
      codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    });
    const entries: any[] = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        entries.push({ id: `k${entries.length}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [],
        executeTool: async () => ({ isError: true, result: { content: [{ type: "text", text: "unused" }] } }),
        sessionManager: {
          getSessionId: () => "sess-a81",
          getLeafId: () => entries.at(-1)?.id ?? null,
          getBranch: () => entries,
          getEntries: () => entries,
        },
      }) as unknown as ExtensionToolContext;

    const c1 = new SessionController(pi, config, { keyStore: ks });
    try {
      entries.push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await c1.executeCodemodeCall(
        "c1",
        `
          await keep("basePrice", (cents) => cents + 2);
          const priceRule = (cents) => basePrice(cents);
          let selected = null;
          switch ("member") {
            case "member":
              const priceRule = (cents) => basePrice(cents) - 3;
              selected = priceRule(20);
              await keep("activePrice", priceRule);
              break;
          }
          // Ambiguous mutated switch binding must NOT fall back to outer priceRule
          let ambigErr = null;
          switch ("x") {
            case "x":
              let priceRule2 = (cents) => basePrice(cents) - 5;
              priceRule2 = (cents) => basePrice(cents) - 6;
              try {
                await keep("ambigPrice", priceRule2);
              } catch (e) {
                ambigErr = e.code || e.message;
              }
              break;
          }
          return { selected, kept: activePrice(20), ambigErr };
        `,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect((r1.cellExec?.value as any).selected).toBe(19);
      expect((r1.cellExec?.value as any).kept).toBe(19);
    } finally {
      await c1.shutdown();
    }

    // Reopen session and confirm activePrice persisted with the switch-case discount (- 3)
    const c2 = new SessionController(pi, config, { keyStore: ks });
    try {
      entries.push({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      const r2 = await c2.executeCodemodeCall("c2", `return activePrice(20);`, undefined, makeCtx());
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toBe(19);
    } finally {
      await c2.shutdown();
    }
  });

  test("INC4 regression: for..of mixed var destructuring with host-global name writes and reads both bindings consistently", async () => {
    const dir = makeTmp("cm3-inc4-");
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
    const entries: any[] = [{ id: "u0", parentId: null, type: "message", message: { role: "user", content: [] } }];
    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    const makeCtx = (preserveVm: boolean): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [{ name: "acm_graft", description: "barrier", parameters: { type: "object", properties: {} } }],
        executeTool: async (name: string) =>
          name === "acm_graft"
            ? { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "staged" }], details: { targetId: "u0", preserveVm } } }
            : { isError: true, result: { content: [{ type: "text", text: "unused" }] } },
        sessionManager: {
          getSessionId: () => "sess-inc4",
          getLeafId: () => entries.at(-1)?.id ?? null,
          getBranch: () => entries,
          getEntries: () => entries,
        },
      }) as unknown as ExtensionToolContext;

    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    try {
      entries.push({ id: "a1", parentId: "u0", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `
          const nodes = [{ text: "hello", ref: "L31" }];
          const seen = [];
          for (var { text, ref } of nodes) {
            seen.push([text, ref]);
          }
          await acm.graft("u0", "dep", "sum");
          return { seen, afterType: typeof ref };
        `,
        undefined,
        makeCtx(true),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.cellExec?.value).toEqual({ seen: [["hello", "L31"]], afterType: "string" });
    } finally {
      await ctrl.shutdown();
    }
  });

  test("INC2 regression: auto-paging reflects upstream truncation of the actually paged output without segment stickiness or global last-call reset", async () => {
    const dir = makeTmp("cm3-inc2-");
    const config = resolveCodemodeConfig({
      codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    });
    const entries: any[] = [];
    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const smallTruncated = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts:${i + 1}: match_line_${i}_${"x".repeat(40)}`).join("\n");
    const fullResult = Array.from({ length: 28 }, (_, i) => `src/f${i}.ts:${i + 1}: match_line_${i}_${"x".repeat(40)}`).join("\n");
    const unrelatedClean = "src/other.ts:1: tiny";

    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [{ name: "grep", description: "grep", parameters: { type: "object", properties: { pattern: { type: "string" }, limit: { type: "number" } } } }],
        executeTool: async (_name: string, args: any) => {
          if (args.pattern === "probe" && args.limit === 12) {
            return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: smallTruncated }], details: { matchLimitReached: 12 } } };
          }
          if (args.pattern === "probe" && args.limit === 50) {
            return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: fullResult }], details: {} } };
          }
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: unrelatedClean }], details: {} } };
        },
        sessionManager: {
          getSessionId: () => "sess-inc2",
          getLeafId: () => entries.at(-1)?.id ?? null,
          getBranch: () => entries,
          getEntries: () => entries,
        },
      }) as unknown as ExtensionToolContext;

    try {
      entries.push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `// @options: {"max_output_tokens": 120}\nconst probe = await grep({ pattern: "probe", limit: 12 });\nconst full = await grep({ pattern: "probe", limit: 50 });\nreturn full;`,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.text).toContain("full output paged as @p1");
      expect(r1.text).not.toContain("received output paged as");
      entries.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", details: { pageIds: ["p1"] } } });
      entries.push({ id: "a1b", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1b", name: "codemode" }] } });
      const r1Read = await ctrl.executeCodemodeCall("c1b", `return (await page("p1")).truncatedUpstream ?? false;`, undefined, makeCtx());
      expect(r1Read.ok, r1Read.text).toBe(true);
      expect(r1Read.cellExec?.value).toBe(false);

      entries.push({ id: "tr1b", type: "message", message: { role: "toolResult", toolCallId: "c1b", toolName: "codemode", details: {} } });
      entries.push({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      const r2 = await ctrl.executeCodemodeCall(
        "c2",
        `// @options: {"max_output_tokens": 80}\nconst partial = await grep({ pattern: "probe", limit: 12 });\nawait grep({ pattern: "unrelated", limit: 50 });\nreturn partial;`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("received output paged as @p2");
      entries.push({ id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "codemode", details: { pageIds: ["p2"] } } });
      entries.push({ id: "a2b", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2b", name: "codemode" }] } });
      const r2Read = await ctrl.executeCodemodeCall("c2b", `return (await page("p2")).truncatedUpstream ?? false;`, undefined, makeCtx());
      expect(r2Read.ok, r2Read.text).toBe(true);
      expect(r2Read.cellExec?.value).toBe(true);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("CM-062: forget.all() skips non-configurable self-created globals and removes them via post-cell VM recycle", async () => {
    const dir = makeTmp("cm3-cm062-");
    const config = resolveCodemodeConfig({
      codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    });
    const entries: any[] = [];
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        entries.push({ id: `e-${entries.length + 1}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [],
        executeTool: async () => ({ isError: false, durationMs: 1, result: { content: [{ type: "text", text: "" }] } }),
        sessionManager: {
          getSessionId: () => "sess-cm062",
          getLeafId: () => entries.at(-1)?.id ?? null,
          getBranch: () => entries,
          getEntries: () => entries,
        },
      }) as unknown as ExtensionToolContext;
    try {
      const rSetup = await ctrl.executeCodemodeCall(
        "c1",
        `const tempVal = 42;\nawait keep("doubler", (n) => n * 2);\nawait store("saved", 84);\nObject.defineProperty(globalThis, "reportVersion", { value: "v1" });\nreturn "before-clear";`,
        undefined,
        makeCtx(),
      );
      expect(rSetup.ok, rSetup.text).toBe(true);

      const rClear = await ctrl.executeCodemodeCall("c2", `return forget.all();`, undefined, makeCtx());
      expect(rClear.ok, rClear.text).toBe(true);

      const rProbe1 = await ctrl.executeCodemodeCall(
        "c3",
        `return [typeof tempVal, globalThis.reportVersion ?? null, _ ?? null, doubler(9), await load("saved")];`,
        undefined,
        makeCtx(),
      );
      expect(rProbe1.ok, rProbe1.text).toBe(true);
      expect(rProbe1.cellExec?.value).toEqual(["undefined", null, null, 18, 84]);

      const rClearKept = await ctrl.executeCodemodeCall(
        "c4",
        `Object.defineProperty(globalThis, "reportVersion2", { value: "v2" });\nreturn forget.all({ includeKept: true });`,
        undefined,
        makeCtx(),
      );
      expect(rClearKept.ok, rClearKept.text).toBe(true);

      const rProbe2 = await ctrl.executeCodemodeCall(
        "c5",
        `return [globalThis.reportVersion2 ?? null, typeof doubler, await load("saved")];`,
        undefined,
        makeCtx(),
      );
      expect(rProbe2.ok, rProbe2.text).toBe(true);
      expect(rProbe2.cellExec?.value).toEqual([null, "undefined", 84]);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("CM-031: dynamic toolAdapters namespace replaces stale kept-helper getter on reload while keeping fixed globals locked", async () => {
    const dir = makeTmp("cm3-cm031-");
    const entries: any[] = [];
    const makePi = () =>
      ({
        appendEntry: (customType: string, data: unknown) => {
          entries.push({ id: `e-${entries.length + 1}`, type: "custom", customType, data });
        },
        sendMessage: () => {},
        getAllTools: () => [],
      }) as unknown as ExtensionAPI;

    const makeCtx = (withHandbookTool: boolean): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: withHandbookTool
          ? [
              {
                name: "handbook_read",
                description: "Read handbook",
                parameters: { type: "object", properties: { topic: { type: "string" } } },
              },
            ]
          : [],
        executeTool: async (name: string, args: any) => {
          if (name === "handbook_read") {
            return {
              isError: false,
              durationMs: 1,
              result: { content: [{ type: "text", text: `handbook:${args?.topic ?? "default"}` }] },
            };
          }
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "" }] } };
        },
        sessionManager: {
          getSessionId: () => "sess-cm031",
          getLeafId: () => entries.at(-1)?.id ?? null,
          getBranch: () => entries,
          getEntries: () => entries,
        },
      }) as unknown as ExtensionToolContext;

    const keyStore = makeKeyStore();
    const cfg1 = resolveCodemodeConfig({
      codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    });
    const ctrl1 = new SessionController(makePi(), cfg1, { keyStore });
    try {
      const rKeep = await ctrl1.executeCodemodeCall(
        "k1",
        `await keep("handbook", () => "old-user-helper");\nreturn handbook();`,
        undefined,
        makeCtx(false),
      );
      expect(rKeep.ok, rKeep.text).toBe(true);
      expect(rKeep.cellExec?.value).toBe("old-user-helper");
    } finally {
      await ctrl1.shutdown();
    }

    const cfg2 = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [{ tool: "handbook_read", namespace: "handbook", method: "read", kind: "direct" }],
      },
    });
    const ctrl2 = new SessionController(makePi(), cfg2, { keyStore });
    try {
      const rCall = await ctrl2.executeCodemodeCall(
        "k2",
        `return [typeof handbook, typeof handbook.read, await handbook.read({ topic: "intro" })];`,
        undefined,
        makeCtx(true),
      );
      expect(rCall.ok, rCall.text).toBe(true);
      expect(rCall.cellExec?.value).toEqual(["object", "function", "handbook:intro"]);
    } finally {
      await ctrl2.shutdown();
    }
  });

  test("R2-A22: auto-paging propagates upstream truncation for structured and paths find results", async () => {
    const dir = makeTmp("cm3-r2a22-");
    const config = resolveCodemodeConfig({
      codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    });
    const entries: any[] = [];
    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const twelveNames = Array.from({ length: 12 }, (_, i) => `names/sample-${String(i + 1).padStart(2, "0")}-${"x".repeat(32)}.txt`).join("\n");
    const fullNames = Array.from({ length: 28 }, (_, i) => `names/sample-${String(i + 1).padStart(2, "0")}-${"x".repeat(32)}.txt`).join("\n");

    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [{ name: "find", description: "find", parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, limit: { type: "number" } } } }],
        executeTool: async (_name: string, args: any) => {
          if (args.limit === 12) {
            return {
              isError: false,
              durationMs: 1,
              result: {
                content: [{ type: "text", text: `${twelveNames}\n[12 results limit reached]` }],
                details: { resultLimitReached: 12 },
              },
            };
          }
          return {
            isError: false,
            durationMs: 1,
            result: {
              content: [{ type: "text", text: fullNames }],
              details: {},
            },
          };
        },
        sessionManager: {
          getSessionId: () => "sess-r2a22",
          getLeafId: () => entries.at(-1)?.id ?? null,
          getBranch: () => entries,
          getEntries: () => entries,
        },
      }) as unknown as ExtensionToolContext;

    try {
      entries.push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "f1", name: "codemode" }] } });
      const rTrunc = await ctrl.executeCodemodeCall(
        "f1",
        `// @options: {"max_output_tokens": 80}\nreturn await find({ pattern: "sample-*.txt", limit: 12, structured: true });`,
        undefined,
        makeCtx(),
      );
      expect(rTrunc.ok, rTrunc.text).toBe(true);
      expect(rTrunc.text).toContain("received output paged as @p1");
      expect(rTrunc.text).not.toContain("full output paged as");
      entries.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "f1", toolName: "codemode", details: { pageIds: ["p1"] } } });
      entries.push({ id: "a1b", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "f1b", name: "codemode" }] } });
      const rTruncRead = await ctrl.executeCodemodeCall("f1b", `return (await page("p1")).truncatedUpstream ?? false;`, undefined, makeCtx());
      expect(rTruncRead.ok, rTruncRead.text).toBe(true);
      expect(rTruncRead.cellExec?.value).toBe(true);

      // Non-truncated structured find after truncated probe stays full output
      entries.push({ id: "tr1b", type: "message", message: { role: "toolResult", toolCallId: "f1b", toolName: "codemode", details: {} } });
      entries.push({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "f2", name: "codemode" }] } });
      const rFull = await ctrl.executeCodemodeCall(
        "f2",
        `// @options: {"max_output_tokens": 120}\nawait find({ pattern: "sample-*.txt", limit: 12, structured: true });\nreturn await find({ pattern: "sample-*.txt", limit: 50, structured: true });`,
        undefined,
        makeCtx(),
      );
      expect(rFull.ok, rFull.text).toBe(true);
      expect(rFull.text).toContain("full output paged as @p2");
      entries.push({ id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "f2", toolName: "codemode", details: { pageIds: ["p2"] } } });
      entries.push({ id: "a2b", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "f2b", name: "codemode" }] } });
      const rFullRead = await ctrl.executeCodemodeCall("f2b", `return (await page("p2")).truncatedUpstream ?? false;`, undefined, makeCtx());
      expect(rFullRead.ok, rFullRead.text).toBe(true);
      expect(rFullRead.cellExec?.value).toBe(false);

      // A16: identical path arrays from two find.paths calls (one full, one truncated) preserve per-value truncation regardless of return order
      mkdirSync(join(dir, "schemas", "v1"), { recursive: true });
      mkdirSync(join(dir, "schemas", "v2"), { recursive: true });
      const makeSchemaCtx = (): ExtensionToolContext =>
        ({
          cwd: dir,
          tools: [{ name: "find", description: "find", parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, limit: { type: "number" } } } }],
          executeTool: async (_name: string, args: any) => {
            if (args.path === "schemas/v2") {
              return {
                isError: false,
                durationMs: 1,
                result: { content: [{ type: "text", text: `${twelveNames}\n[12 results limit reached]` }], details: { resultLimitReached: 12 } },
              };
            }
            return {
              isError: false,
              durationMs: 1,
              result: { content: [{ type: "text", text: twelveNames }], details: {} },
            };
          },
          sessionManager: {
            getSessionId: () => "sess-r2a22",
            getLeafId: () => entries.at(-1)?.id ?? null,
            getBranch: () => entries,
            getEntries: () => entries,
          },
        }) as unknown as ExtensionToolContext;

      entries.push({ id: "tr2b", type: "message", message: { role: "toolResult", toolCallId: "f2b", toolName: "codemode", details: {} } });
      entries.push({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "f3", name: "codemode" }] } });
      const rV1 = await ctrl.executeCodemodeCall(
        "f3",
        `// @options: {"max_output_tokens": 80}\nconst v1 = await find.paths({ pattern: "*.txt", path: "schemas/v1", limit: 12 });\nconst v2 = await ffind.paths({ pattern: "*.txt", path: "schemas/v2", limit: 12 });\nif (JSON.stringify(v1) !== JSON.stringify(v2)) throw new Error("mismatch");\nreturn v1;`,
        undefined,
        makeSchemaCtx(),
      );
      expect(rV1.ok, rV1.text).toBe(true);
      expect(rV1.text).toContain("full output paged as @p3");
      entries.push({ id: "tr3", type: "message", message: { role: "toolResult", toolCallId: "f3", toolName: "codemode", details: { pageIds: ["p3"] } } });
      entries.push({ id: "a3b", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "f3b", name: "codemode" }] } });
      const rV1Read = await ctrl.executeCodemodeCall("f3b", `return (await page("p3")).truncatedUpstream ?? false;`, undefined, makeSchemaCtx());
      expect(rV1Read.cellExec?.value).toBe(false);

      entries.push({ id: "tr3b", type: "message", message: { role: "toolResult", toolCallId: "f3b", toolName: "codemode", details: {} } });
      entries.push({ id: "a4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "f4", name: "codemode" }] } });
      const rV2 = await ctrl.executeCodemodeCall(
        "f4",
        `// @options: {"max_output_tokens": 80}\nconst v2 = await ffind.paths({ pattern: "*.txt", path: "schemas/v2", limit: 12 });\nconst v1 = await find.paths({ pattern: "*.txt", path: "schemas/v1", limit: 12 });\nif (JSON.stringify(v1) !== JSON.stringify(v2)) throw new Error("mismatch");\nreturn v2;`,
        undefined,
        makeSchemaCtx(),
      );
      expect(rV2.ok, rV2.text).toBe(true);
      expect(rV2.text).toContain("received output paged as @p4");
      entries.push({ id: "tr4", type: "message", message: { role: "toolResult", toolCallId: "f4", toolName: "codemode", details: { pageIds: ["p4"] } } });
      entries.push({ id: "a4b", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "f4b", name: "codemode" }] } });
      const rV2Read = await ctrl.executeCodemodeCall("f4b", `return (await page("p4")).truncatedUpstream ?? false;`, undefined, makeSchemaCtx());
      expect(rV2Read.cellExec?.value).toBe(true);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("R2-A16: cold reopen after acm.graft continuation changing both kept helper and ephemeral closure restores full heap", async () => {
    const dir = makeTmp("cm3-r2a16-");
    const ks = makeKeyStore();
    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "on",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier", positionalArgs: ["to", "headline", "payload"] },
        ],
      },
    });

    type Entry = {
      id: string;
      parentId: string | null;
      type: string;
      customType?: string;
      fromId?: string;
      data?: unknown;
      details?: Record<string, unknown>;
      message?: Record<string, unknown>;
    };
    const allEntries: Entry[] = [];
    const byId = new Map<string, Entry>();
    let leafId: string | null = null;
    const appendRaw = (entry: Omit<Entry, "parentId"> & { parentId?: string | null }) => {
      const full: Entry = { ...entry, parentId: entry.parentId !== undefined ? entry.parentId : leafId };
      allEntries.push(full);
      byId.set(full.id, full);
      leafId = full.id;
      return full;
    };
    const getBranch = (fromId?: string): Entry[] => {
      const out: Entry[] = [];
      let cur = fromId !== undefined ? fromId : leafId;
      while (cur) {
        const e = byId.get(cur);
        if (!e) break;
        out.push(e);
        cur = e.parentId;
      }
      return out.reverse();
    };
    appendRaw({ id: "u0", parentId: null, type: "message", message: { role: "user", content: "start" } });

    const makePi = () =>
      ({
        appendEntry: (customType: string, data: unknown) => {
          appendRaw({ id: `ce-${allEntries.length + 1}`, type: "custom", customType, data });
        },
        sendMessage: () => {},
        getAllTools: () => [],
      }) as unknown as ExtensionAPI;

    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [{ name: "acm_graft", description: "barrier", parameters: { type: "object", properties: {} } }],
        executeTool: async (name: string) => {
          if (name === "acm_graft") {
            return {
              isError: false,
              durationMs: 1,
              result: { content: [{ type: "text", text: "staged" }], details: { targetId: "u0", preserveVm: false } },
            };
          }
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "" }] } };
        },
        sessionManager: {
          getSessionId: () => "sess-r2a16",
          getLeafId: () => leafId,
          getBranch,
          getEntries: () => allEntries,
        },
      }) as unknown as ExtensionToolContext;

    // Target history up to u0 already has kept helpers (stable, updateMe, eraseMe);
    // departed branch adds departOnly before grafting back to u0 (A28).
    const c1 = new SessionController(makePi(), config, { keyStore: ks });
    let targetAnchorId = "u0";
    try {
      const a0 = appendRaw({
        id: "a0",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c0", name: "codemode" }] },
      });
      const r0 = await c1.executeCodemodeCall(
        "c0",
        `await keep("stable", () => 11); await keep("updateMe", () => 12); await keep("eraseMe", () => 13); return stable();`,
        undefined,
        makeCtx(),
      );
      expect(r0.ok, r0.text).toBe(true);
      const tr0 = appendRaw({
        id: "tr0",
        type: "message",
        message: { role: "toolResult", toolCallId: "c0", toolName: "codemode", details: {} },
      });
      targetAnchorId = tr0.id;
      await c1.handleTurnEnd([tr0.id], makeCtx(), a0.id);

      const makeTargetCtx = (): ExtensionToolContext =>
        ({
          ...makeCtx(),
          executeTool: async (name: string) => {
            if (name === "acm_graft") {
              return {
                isError: false,
                durationMs: 1,
                result: { content: [{ type: "text", text: "staged" }], details: { targetId: targetAnchorId, preserveVm: false } },
              };
            }
            return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "" }] } };
          },
        }) as unknown as ExtensionToolContext;

      const aDep = appendRaw({
        id: "aDep",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "cDep", name: "codemode" }] },
      });
      const rDep = await c1.executeCodemodeCall("cDep", `await keep("departOnly", () => 99); return departOnly();`, undefined, makeTargetCtx());
      expect(rDep.ok, rDep.text).toBe(true);
      const trDep = appendRaw({
        id: "trDep",
        type: "message",
        message: { role: "toolResult", toolCallId: "cDep", toolName: "codemode", details: {} },
      });
      await c1.handleTurnEnd([trDep.id], makeTargetCtx(), aDep.id);

      const a1 = appendRaw({
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] },
      });
      const r1 = await c1.executeCodemodeCall(
        "c1",
        `await acm.graft(${JSON.stringify(targetAnchorId)}, "departed", "summary");
forget("eraseMe");
await keep("updateMe", () => 22);
await keep("triple", (n) => n * 3);
const closureFn = (() => { const base = 600; return (x) => base + x; })();
return [triple(7), closureFn(17)];`,
        undefined,
        makeTargetCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.postBarrier?.ok).toBe(true);
      const tr1 = appendRaw({
        id: "tr1",
        type: "message",
        message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", details: { postBarrier: r1.postBarrier } },
      });
      const summary = appendRaw({
        id: "sum1",
        parentId: targetAnchorId,
        type: "branch_summary",
        fromId: tr1.id,
        details: { preserveVm: false },
      });
      appendRaw({
        id: "post1",
        parentId: summary.id,
        type: "custom_message",
        customType: "acm:post_barrier",
      });
      await c1.handleTurnEnd([tr1.id], makeTargetCtx(), a1.id);
    } finally {
      await c1.shutdown();
    }

    // Cold reopen on the new grafted branch MUST restore unmodified target helper (stable),
    // updated/added helpers, ephemeral closure, and omit erased/departed helpers.
    const c2 = new SessionController(makePi(), config, { keyStore: ks });
    try {
      appendRaw({
        id: "a2",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] },
      });
      const r2 = await c2.executeCodemodeCall(
        "c2",
        `return {
  triple: typeof triple === "function" ? triple(7) : null,
  closure: typeof closureFn === "function" ? closureFn(17) : null,
  stable: typeof stable === "function" ? stable() : null,
  updated: typeof updateMe === "function" ? updateMe() : null,
  erased: typeof eraseMe,
  depart: typeof departOnly,
};`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toEqual({
        triple: 21,
        closure: 617,
        stable: 11,
        updated: 22,
        erased: "undefined",
        depart: "undefined",
      });
    } finally {
      await c2.shutdown();
    }
  });

  test("A22: memory pressure warning preserves key_store_unavailable checkpoint degradation notice in projected context", async () => {
    const dir = makeTmp("cm3-a22-");
    const entries: any[] = [];
    let keyAttempts = 0;
    const deniedKeyStore: KeyStore = {
      backendName: "denied-keychain",
      available: true,
      async getOrCreateKey() {
        keyAttempts++;
        throw new Error("Keychain read denied");
      },
      async deleteKey() {},
    };
    const config = resolveCodemodeConfig({
      codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    });
    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    const ctrl = new SessionController(pi, config, { keyStore: deniedKeyStore });
    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [],
        executeTool: async () => ({ isError: false, durationMs: 1, result: { content: [{ type: "text", text: "" }] } }),
        sessionManager: {
          getSessionId: () => "sess-a22",
          getLeafId: () => entries.at(-1)?.id ?? null,
          getBranch: () => entries,
          getEntries: () => entries,
        },
      }) as unknown as ExtensionToolContext;
    try {
      entries.push({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await ctrl.executeCodemodeCall("c1", `const base = 1; return base;`, undefined, makeCtx());
      expect(r1.ok, r1.text).toBe(true);
      const attemptsAfterFirst = keyAttempts;
      expect(attemptsAfterFirst).toBe(1);

      // Retain >64 MiB live buffer so memory hard-cap notice activates alongside key_store_unavailable degradation
      entries.push({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      const r2 = await ctrl.executeCodemodeCall(
        "c2",
        `const frames = [new Uint8Array(35 * 1024 * 1024), new Uint8Array(35 * 1024 * 1024)]; return frames.length;`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(keyAttempts).toBe(attemptsAfterFirst);

      const projected = ctrl.projectEphemeralContext([{ role: "toolResult", content: "ok" }], makeCtx());
      const projectedJson = JSON.stringify(projected);
      expect(projectedJson).toContain("VM memory:");
      expect(projectedJson).toContain("key_store_unavailable");
      expect(projectedJson).toContain("live bindings will not survive restart");
    } finally {
      await ctrl.shutdown();
    }
  });

  test("A5: tail-only clearVm graft onto anchor with kept helpers disposes VM before next fresh cell", async () => {
    const dir = makeTmp("cm3-a5-");
    const telDir = join(dir, "telemetry");
    const ks = makeKeyStore();
    const allEntries: any[] = [];
    let leafId: string | null = null;
    const appendRaw = (entry: Record<string, unknown>) => {
      const id = (entry.id as string) ?? `e-${allEntries.length + 1}`;
      const parentId = "parentId" in entry ? (entry.parentId as string | null) : leafId;
      const full = { ...entry, id, parentId };
      allEntries.push(full);
      leafId = id;
      return full;
    };
    const getBranch = (fromId?: string) => {
      const byId = new Map<string, any>();
      for (const e of allEntries) byId.set(e.id, e);
      const chain: any[] = [];
      let cur = fromId ?? leafId;
      while (cur) {
        const node = byId.get(cur);
        if (!node) break;
        chain.push(node);
        cur = node.parentId ?? null;
      }
      return chain.reverse();
    };
    appendRaw({ id: "u0", parentId: null, type: "message", message: { role: "user", content: "hi" } });

    const config = resolveCodemodeConfig({
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        telemetry: { enabled: true, dir: telDir },
        toolAdapters: [
          { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier", positionalArgs: ["to", "headline", "payload"] },
        ],
      },
    });
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        appendRaw({ type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const ctrl = new SessionController(pi, config, { keyStore: ks });
    let targetAnchorId = "u0";
    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [{ name: "acm_graft", description: "barrier", parameters: { type: "object", properties: {} } }],
        executeTool: async (name: string) => {
          if (name === "acm_graft") {
            return {
              isError: false,
              durationMs: 1,
              result: { content: [{ type: "text", text: "staged" }], details: { targetId: targetAnchorId, preserveVm: false } },
            };
          }
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "" }] } };
        },
        sessionManager: {
          getSessionId: () => "sess-a5",
          getLeafId: () => leafId,
          getBranch,
          getEntries: () => allEntries,
        },
      }) as unknown as ExtensionToolContext;

    const readLifecycleEvents = async (): Promise<Array<{ event?: string; kind?: string; detail?: string }>> => {
      await ctrl.telemetry.flush();
      const files = readdirSync(telDir).filter((f) => f.endsWith(".jsonl")).sort();
      return files
        .flatMap((f) =>
          readFileSync(join(telDir, f), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { event?: string; kind?: string; detail?: string }),
        )
        .filter((e) => e.event === "runtime_lifecycle");
    };

    try {
      const a0 = appendRaw({
        id: "a0",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c0", name: "codemode" }] },
      });
      const r0 = await ctrl.executeCodemodeCall(
        "c0",
        `await keep("base", () => 11); return base();`,
        undefined,
        makeCtx(),
      );
      expect(r0.ok, r0.text).toBe(true);
      const tr0 = appendRaw({
        id: "tr0",
        type: "message",
        message: { role: "toolResult", toolCallId: "c0", toolName: "codemode", details: {} },
      });
      targetAnchorId = tr0.id;
      await ctrl.handleTurnEnd([tr0.id], makeCtx(), a0.id);

      const aDep = appendRaw({
        id: "aDep",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "cDep", name: "codemode" }] },
      });
      const rDep = await ctrl.executeCodemodeCall(
        "cDep",
        `await keep("departOnly", () => 99); return departOnly();`,
        undefined,
        makeCtx(),
      );
      expect(rDep.ok, rDep.text).toBe(true);
      const trDep = appendRaw({
        id: "trDep",
        type: "message",
        message: { role: "toolResult", toolCallId: "cDep", toolName: "codemode", details: {} },
      });
      await ctrl.handleTurnEnd([trDep.id], makeCtx(), aDep.id);

      const a1 = appendRaw({
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] },
      });
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `await acm.graft(${JSON.stringify(targetAnchorId)}, "departed", "summary");`,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.postBarrier?.ok).toBe(true);
      const tr1 = appendRaw({
        id: "tr1",
        type: "message",
        message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", details: { postBarrier: r1.postBarrier } },
      });
      const summary = appendRaw({
        id: "sum1",
        parentId: targetAnchorId,
        type: "branch_summary",
        fromId: tr1.id,
        details: { preserveVm: false },
      });
      appendRaw({
        id: "post1",
        parentId: summary.id,
        type: "custom_message",
        customType: "acm:post_barrier",
      });
      await ctrl.handleTurnEnd([tr1.id], makeCtx(), a1.id);

      const beforeNextCount = (await readLifecycleEvents()).length;
      appendRaw({
        id: "a2",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] },
      });
      const r2 = await ctrl.executeCodemodeCall(
        "c2",
        `return { base: base(), depart: typeof departOnly };`,
        undefined,
        makeCtx(),
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec?.value).toEqual({ base: 11, depart: "undefined" });

      const nextEvents = (await readLifecycleEvents()).slice(beforeNextCount).map((e) => ({
        kind: e.kind,
        detail: e.detail,
      }));
      expect(nextEvents).toEqual([
        { kind: "vm_branch_switch", detail: "disposed" },
        { kind: "vm_cold_start", detail: "init=fresh" },
      ]);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("R1 A15 + R2 A9: FFF find hasMore/Output capped and exact-file grep text() preserve truncatedUpstream on auto-page", async () => {
    const dir = makeTmp("cm3-a15-a9-");
    const logLines = Array.from({ length: 13 }, (_, i) => `line-${String(i + 1).padStart(2, "0")}: handling request payload ${"x".repeat(40)}`).join("\n");
    writeFileSync(join(dir, "services.log"), logLines + "\n");

    const entries: any[] = [];
    const config = resolveCodemodeConfig({
      codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") },
    });
    const pi = {
      appendEntry: () => {},
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;

    const makeFffCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [
          {
            name: "find",
            description: "FFF find",
            parameters: {
              type: "object",
              properties: { pattern: { type: "string" }, path: { type: "string" }, limit: { type: "number" }, cursor: { type: "string" } },
            },
          },
          {
            name: "grep",
            description: "FFF grep",
            parameters: {
              type: "object",
              properties: { pattern: { type: "string" }, path: { type: "string" }, limit: { type: "number" }, cursor: { type: "string" }, regex: { type: "boolean" }, caseSensitive: { type: "boolean" } },
            },
          },
        ],
        executeTool: async (name: string, args: Record<string, unknown>) => {
          if (name === "find") {
            const pat = String(args.pattern ?? "");
            if (pat === "report") {
              const body = Array.from({ length: 8 }, (_, i) => `reports/report-item-long-name-${i + 1}.txt`).join("\n") +
                '\n\n[37 more matches available. cursor="4" to continue]';
              return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: body }], details: { totalMatched: 45, pageIndex: 0, hasMore: true } } };
            }
            if (pat === "weakcap") {
              const body = Array.from({ length: 5 }, (_, i) => `weak/archive/2026/reconciliation-scattered-fuzzy-candidate-record-long-filename-${i + 1}.txt`).join("\n") +
                '\n\n[Query "weakcap" produced only weak scattered fuzzy matches. Output capped at 5/45.]';
              return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: body }], details: { totalMatched: 45, pageIndex: 0, hasMore: false } } };
            }
            const body = Array.from({ length: 3 }, (_, i) => `weak/archive/2026/reconciliation-small-complete-fuzzy-candidate-record-long-filename-${i + 1}.txt`).join("\n") +
              '\n\n[Query "weakfull" produced only weak scattered fuzzy matches. Output capped at 3/3.]';
            return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: body }], details: { totalMatched: 3, pageIndex: 0, hasMore: false } } };
          }
          if (name === "read") {
            const raw = readFileSync(String(args.path), "utf8");
            return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: raw }], structuredContent: { content: raw }, details: { content: raw } } };
          }
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "services.log:1: handling request" }], details: { mode: "plain" } } };
        },
        sessionManager: {
          getSessionId: () => "sess-a15-a9",
          getLeafId: () => entries.at(-1)?.id ?? null,
          getBranch: () => entries,
          getEntries: () => entries,
        },
      }) as unknown as ExtensionToolContext;

    const ctrl = new SessionController(pi, config, { keyStore: makeKeyStore() });
    const runAndCheckPage = async (id: string, code: string, expectTrunc: boolean) => {
      entries.push({ id: `a-${id}`, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "codemode" }] } });
      const res = await ctrl.executeCodemodeCall(id, `// @options: {"max_output_tokens": 50}\n${code}`, undefined, makeFffCtx());
      expect(res.ok, res.text).toBe(true);
      expect(res.pageId, res.text).toBeTruthy();
      expect(res.text).toContain(expectTrunc ? "received output paged as @" : "full output paged as @");
      entries.push({ id: `tr-${id}`, type: "message", message: { role: "toolResult", toolCallId: id, toolName: "codemode", details: { pageIds: [res.pageId!] } } });
      const checkId = `${id}-chk`;
      entries.push({ id: `a-${checkId}`, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: checkId, name: "codemode" }] } });
      const metaRes = await ctrl.executeCodemodeCall(checkId, `return (await page(${JSON.stringify(res.pageId)})).truncatedUpstream ?? false;`, undefined, makeFffCtx());
      expect(metaRes.cellExec?.value).toBe(expectTrunc);
    };

    try {
      await runAndCheckPage("p-hasmore-txt", `return await find({ pattern: "report", limit: 8 });`, true);
      await runAndCheckPage("p-weak-txt", `return await find({ pattern: "weakcap", limit: 8 });`, true);
      await runAndCheckPage("p-weak-paths", `return await ffind.paths({ pattern: "weakcap", limit: 8 });`, true);
      await runAndCheckPage("p-weak-full", `return await find({ pattern: "weakfull", limit: 8 });`, false);
      await runAndCheckPage(
        "p-exact-grep",
        `const hit = await grep("handling request", { path: "services.log", structured: true, literal: true, limit: 12, includeRaw: false }); text(hit); return;`,
        true,
      );

      // A8: non-truncated grep whose matched source text contains "output truncated" / "bytes omitted" stays full output
      const literalNoise = Array.from({ length: 40 }, (_, i) => `src/noise.ts\n ${i + 1}: // output truncated and 123 bytes omitted in fixture`).join("\n");
      const noiseCtx = (): ExtensionToolContext =>
        ({
          cwd: dir,
          tools: [
            {
              name: "grep",
              description: "fff grep",
              parameters: {
                type: "object",
                properties: {
                  pattern: { type: "string" },
                  path: { type: "string" },
                  regex: { type: "boolean" },
                  caseSensitive: { type: "boolean" },
                },
              },
            },
          ],
          executeTool: async () => ({
            isError: false,
            durationMs: 1,
            result: { content: [{ type: "text", text: literalNoise }], details: {} },
          }),
          sessionManager: {
            getSessionId: () => "sess-r3-a10",
            getLeafId: () => entries.at(-1)?.id ?? null,
            getBranch: () => entries,
            getEntries: () => entries,
          },
        }) as unknown as ExtensionToolContext;

      const checkNoise = async (id: string, code: string, expectTrunc: boolean) => {
        entries.push({ id: `a-${id}`, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "codemode" }] } });
        const res = await ctrl.executeCodemodeCall(id, `// @options: {"max_output_tokens": 50}\n${code}`, undefined, noiseCtx());
        expect(res.ok, res.text).toBe(true);
        expect(res.pageId, res.text).toBeTruthy();
        expect(res.text).toContain(expectTrunc ? "received output paged as @" : "full output paged as @");
        entries.push({ id: `tr-${id}`, type: "message", message: { role: "toolResult", toolCallId: id, toolName: "codemode", details: { pageIds: [res.pageId!] } } });
        const chk = `${id}-chk`;
        entries.push({ id: `a-${chk}`, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: chk, name: "codemode" }] } });
        const meta = await ctrl.executeCodemodeCall(chk, `return (await page(${JSON.stringify(res.pageId)})).truncatedUpstream ?? false;`, undefined, noiseCtx());
        expect(meta.cellExec?.value).toBe(expectTrunc);
      };

      await checkNoise("a8-plain", `return await grep("output truncated", { structured: false });`, false);
      await checkNoise("a8-struct", `return await grep("output truncated", { structured: true });`, false);
      await checkNoise("a8-mixed", `const g = await grep("output truncated", { structured: true }); text(g); return "other output: 500 bytes omitted " + "x".repeat(400);`, true);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("R2 A1: clearVm graft rebinds activeCellScope slots so post-barrier bare-name calls invoke target kept helpers", async () => {
    const dir = makeTmp("cm3-r2a1-");
    const ks = makeKeyStore();
    const allEntries: any[] = [];
    let leafId: string | null = null;
    const appendRaw = (entry: Record<string, unknown>) => {
      const id = (entry.id as string) ?? `e-${allEntries.length + 1}`;
      const parentId = "parentId" in entry ? (entry.parentId as string | null) : leafId;
      const full = { ...entry, id, parentId };
      allEntries.push(full);
      leafId = id;
      return full;
    };
    const getBranch = (fromId?: string) => {
      const byId = new Map<string, any>();
      for (const e of allEntries) byId.set(e.id, e);
      const chain: any[] = [];
      let cur = fromId ?? leafId;
      while (cur) {
        const node = byId.get(cur);
        if (!node) break;
        chain.push(node);
        cur = node.parentId ?? null;
      }
      return chain.reverse();
    };
    appendRaw({ id: "u0", parentId: null, type: "message", message: { role: "user", content: "hi" } });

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
    const pi = {
      appendEntry: (customType: string, data: unknown) => {
        appendRaw({ type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI;
    const ctrl = new SessionController(pi, config, { keyStore: ks });
    let targetAnchorId = "u0";
    const makeCtx = (): ExtensionToolContext =>
      ({
        cwd: dir,
        tools: [{ name: "acm_graft", description: "barrier", parameters: { type: "object", properties: {} } }],
        executeTool: async (name: string) => {
          if (name === "acm_graft") {
            return {
              isError: false,
              durationMs: 1,
              result: { content: [{ type: "text", text: "staged" }], details: { targetId: targetAnchorId, preserveVm: false } },
            };
          }
          return { isError: false, durationMs: 1, result: { content: [{ type: "text", text: "" }] } };
        },
        sessionManager: {
          getSessionId: () => "sess-r2a1",
          getLeafId: () => leafId,
          getBranch,
          getEntries: () => allEntries,
        },
      }) as unknown as ExtensionToolContext;

    try {
      const a0 = appendRaw({ id: "a0", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c0", name: "codemode" }] } });
      const r0 = await ctrl.executeCodemodeCall(
        "c0",
        `await keep("base", () => 11); await keep("dependent", () => base() + 1); return [base(), dependent()];`,
        undefined,
        makeCtx(),
      );
      expect(r0.ok, r0.text).toBe(true);
      expect(r0.cellExec?.value).toEqual([11, 12]);
      const tr0 = appendRaw({ id: "tr0", type: "message", message: { role: "toolResult", toolCallId: "c0", toolName: "codemode", details: {} } });
      targetAnchorId = tr0.id;
      await ctrl.handleTurnEnd([tr0.id], makeCtx(), a0.id);

      const aDep = appendRaw({ id: "aDep", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "cDep", name: "codemode" }] } });
      const rDep = await ctrl.executeCodemodeCall(
        "cDep",
        `await keep("base", () => 99); await keep("departOnly", () => 7); return [base(), dependent(), departOnly()];`,
        undefined,
        makeCtx(),
      );
      expect(rDep.ok, rDep.text).toBe(true);
      expect(rDep.cellExec?.value).toEqual([99, 100, 7]);
      const trDep = appendRaw({ id: "trDep", type: "message", message: { role: "toolResult", toolCallId: "cDep", toolName: "codemode", details: {} } });
      await ctrl.handleTurnEnd([trDep.id], makeCtx(), aDep.id);

      appendRaw({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `await acm.graft(${JSON.stringify(targetAnchorId)}, "departed", "summary"); return [base(), dependent(), typeof departOnly];`,
        undefined,
        makeCtx(),
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.postBarrier?.ok, r1.postBarrier?.text).toBe(true);
      expect(r1.cellExec?.value).toEqual([11, 12, "undefined"]);
    } finally {
      await ctrl.shutdown();
    }
  });
});