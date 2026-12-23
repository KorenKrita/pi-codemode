import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { withCrossProcessDirLock, type KeyStore } from "../src/crypto/index.ts";
import { createPiCodemodeExtension } from "../src/index.ts";
import { DEFAULT_VM_IDLE_HIBERNATE_MS, resolveCodemodeConfig } from "../src/pi-adapters/config.ts";
import { SessionController } from "../src/pi-adapters/session-controller.ts";
import { SnapshotStore } from "../src/continuity/snapshot-store.ts";
import { registerToolOverrides } from "../src/pi-adapters/tool-overrides.ts";

function makeKeyStore(sharedKey?: Buffer): KeyStore {
  const key = sharedKey ?? randomBytes(32);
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

async function waitFor(pred: () => boolean, timeoutMs = 6000, pollMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await Bun.sleep(pollMs);
  }
  return pred();
}

function makeHarness(
  dir: string,
  opts: {
    snapshots?: "on" | "off";
    vmIdleHibernateMs?: number;
    sessionId?: string;
    keyStore?: KeyStore;
    isIdle?: () => boolean;
    onSendMessage?: (msg: unknown) => void;
  } = {},
) {
  const sessionId = opts.sessionId ?? "sess-hibernate";
  const baseDir = join(dir, "cm");
  const config = resolveCodemodeConfig({
    codemode: {
      snapshots: opts.snapshots ?? "on",
      vmIdleHibernateMs: opts.vmIdleHibernateMs ?? 80,
      baseDir,
      jobRunDir: join(dir, "run"),
      telemetry: { enabled: false },
    },
  });
  let branch: Array<Record<string, unknown>> = [];
  const allEntries: Array<Record<string, unknown>> = [];
  const pushEntry = (entry: Record<string, unknown>) => {
    branch.push(entry);
    allEntries.push(entry);
  };
  const registeredTools = new Map<string, { name: string; description?: string; parameters?: unknown; execute: (...a: unknown[]) => Promise<unknown> }>();
  const pi = {
    registerTool: (def: { name: string; description?: string; parameters?: unknown; execute: (...a: unknown[]) => Promise<unknown> }) => {
      registeredTools.set(def.name, def);
    },
    appendEntry: (customType: string, data: unknown) => {
      pushEntry({ id: `e-${allEntries.length + 1}`, type: "custom", customType, data });
    },
    sendMessage: (msg: unknown) => {
      opts.onSendMessage?.(msg);
    },
    getAllTools: () => [...registeredTools.values()],
  } as unknown as ExtensionAPI;

  const ownToolMarker = Symbol("test-own-tool");
  const ctrl = new SessionController(pi, config, { keyStore: opts.keyStore ?? makeKeyStore(), ownToolMarker });
  registerToolOverrides(pi, {
    getSessionId: () => ctrl.getSessionId(),
    getBranchId: () => ctrl.getBranchId(),
    getBranchAncestorIds: () => ctrl.getBranchAncestorIds(),
    createUndoBranchFilter: () => ctrl.createUndoBranchFilter(ctrl.getActiveOuterCallId() ?? undefined),
    getActiveOuterCallId: () => ctrl.getActiveOuterCallId(),
    getUndoStore: () => ctrl.getUndoStore(),
    getJobManager: () => ctrl.getJobManager(),
    onJobLaunched: (jobId) => ctrl.notifyJobLaunched(jobId),
    captureMutationGen: () => ctrl.captureStaleGeneration(),
    onFileMutated: (absPath, postHash, expectedGen) => ctrl.recordOwnFileMutation(absPath, postHash, expectedGen),
    hasFindTool: () => false,
    fileQueue: ctrl.fileQueue,
    config,
    ownToolMarker,
  });
  let toolSeq = 0;
  const ctx = {
    cwd: dir,
    isIdle: () => (opts.isIdle ? opts.isIdle() : true),
    sessionManager: {
      getSessionId: () => sessionId,
      getLeafId: () => (branch.at(-1)?.id as string) ?? null,
      getBranch: () => branch,
      getEntries: () => allEntries,
    },
    tools: [...registeredTools.values()],
    executeTool: async (name: string, args: unknown, execOpts?: { signal?: AbortSignal }) => {
      const def = registeredTools.get(name);
      if (!def) {
        return { isError: true, result: { content: [{ type: "text", text: `unknown tool: ${name}` }] }, durationMs: 0 };
      }
      const result = await def.execute(`t-${++toolSeq}`, args, execOpts?.signal, undefined, ctx);
      return { isError: false, result, durationMs: 0 };
    },
  } as unknown as ExtensionToolContext;

  const runCommittedCell = async (callId: string, code: string) => {
    const asstId = `a-${callId}`;
    pushEntry({
      id: asstId,
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "codemode", arguments: { code } }],
      },
    });
    ctrl.handleAgentStart(ctx);
    const res = await ctrl.executeCodemodeCall(callId, code, undefined, ctx);
    const trId = `tr-${callId}`;
    pushEntry({
      id: trId,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: callId,
        toolName: "codemode",
        content: [{ type: "text", text: res.text }],
        isError: !res.ok,
      },
    });
    await ctrl.handleTurnEnd([trId], ctx, asstId, { outcome: "completed", stopReason: "end_turn" });
    await ctrl.handleAgentSettled(ctx);
    return { res, asstId, trId };
  };

  return {
    ctrl,
    ctx,
    get branch() {
      return branch;
    },
    setBranch(next: Array<Record<string, unknown>>) {
      branch = next;
    },
    baseDir,
    runCommittedCell,
  };
}

describe("Guarded VM idle hibernation", () => {
  test("resolveCodemodeConfig parses vmIdleHibernateMs default, setting, PI_CODEMODE_IDLE_HIBERNATE_MS override, and disable via <= 0", () => {
    expect(resolveCodemodeConfig({}, {}).vmIdleHibernateMs).toBe(DEFAULT_VM_IDLE_HIBERNATE_MS);
    expect(resolveCodemodeConfig({ codemode: { vmIdleHibernateMs: 0 } }, {}).vmIdleHibernateMs).toBe(0);
    expect(resolveCodemodeConfig({ codemode: { vmIdleHibernateMs: 12_345 } }, {}).vmIdleHibernateMs).toBe(12_345);
    expect(resolveCodemodeConfig({}, { PI_CODEMODE_IDLE_HIBERNATE_MS: "250" }).vmIdleHibernateMs).toBe(250);
    expect(
      resolveCodemodeConfig({ codemode: { vmIdleHibernateMs: 12_345 } }, { PI_CODEMODE_IDLE_HIBERNATE_MS: "0" })
        .vmIdleHibernateMs,
    ).toBe(0);
    expect(
      resolveCodemodeConfig({ codemode: { vmIdleHibernateMs: 12_345 } }, { PI_CODEMODE_IDLE_HIBERNATE_MS: "-5" })
        .vmIdleHibernateMs,
    ).toBe(0);
    expect(
      resolveCodemodeConfig({ codemode: { vmIdleHibernateMs: 0 } }, { PI_CODEMODE_IDLE_HIBERNATE_MS: "45000" })
        .vmIdleHibernateMs,
    ).toBe(45_000);
  });

  test("hibernates idle VM after committed binary snapshot, preserves vars inventory without waking, and restores closures losslessly", async () => {
    const dir = makeTmp("cm-hib-ok-");
    const { ctrl, runCommittedCell } = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 80 });
    const internal = ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      const { res: r1 } = await runCommittedCell(
        "c1",
        "const secret = { n: 41 }; function addOne() { return secret.n + 1; } return addOne();",
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.text).toContain("42");
      expect(internal.vm?.isRunning).toBe(true);

      const hibernated = await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000);
      expect(hibernated).toBe(true);

      // Inventory stays available during hibernation without waking the VM.
      const cachedLine = ctrl.getCachedVarsInventoryLine();
      expect(cachedLine).toContain("secret");
      expect(cachedLine).toContain("addOne");
      const liveLine = await ctrl.getVarsInventoryLine();
      expect(liveLine).toContain("secret");
      expect(liveLine).toContain("addOne");
      expect(internal.vm).toBeNull();

      // Next cell wakes seamlessly from the exact binary snapshot (closure + function survive).
      const { res: r2 } = await runCommittedCell("c2", "secret.n += 10; return addOne();");
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("52");
      expect(internal.vmHibernated).toBe(false);
      // No loss notice should be injected on lossless restore.
      expect(ctrl.projectEphemeralContext([{ role: "user", content: "hi" }])).toBeUndefined();
    } finally {
      await ctrl.shutdown();
    }
  });

  test("skips hibernation when snapshots are off or when the committed blob was evicted before hibernation", async () => {
    const dirOff = makeTmp("cm-hib-off-");
    const hOff = makeHarness(dirOff, { snapshots: "off", vmIdleHibernateMs: 50 });
    const internalOff = hOff.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };
    try {
      const { res } = await hOff.runCommittedCell("c-off", "const x = 7; return x;");
      expect(res.ok).toBe(true);
      await Bun.sleep(160);
      expect(internalOff.vm?.isRunning).toBe(true);
      expect(internalOff.vmHibernated).toBe(false);
    } finally {
      await hOff.ctrl.shutdown();
    }

    const dirEvict = makeTmp("cm-hib-evict-");
    const hEvict = makeHarness(dirEvict, { snapshots: "on", vmIdleHibernateMs: 120 });
    const internalEvict = hEvict.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };
    try {
      const { res } = await hEvict.runCommittedCell("c-evict", "const closureVal = () => 99; return closureVal();");
      expect(res.ok).toBe(true);
      const blobsDir = join(hEvict.baseDir, "snap", "blobs");
      for (const f of readdirSync(blobsDir)) {
        unlinkSync(join(blobsDir, f));
      }
      await Bun.sleep(240);
      expect(internalEvict.vm?.isRunning).toBe(true);
      expect(internalEvict.vmHibernated).toBe(false);
      const { res: r2 } = await hEvict.runCommittedCell("c-evict-2", "return closureVal();");
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("99");
    } finally {
      await hEvict.ctrl.shutdown();
    }
  });

  test("skips hibernation when a trailing codemode toolResult has no checkpoint mapping (e.g. skippedByLatch)", async () => {
    const dir = makeTmp("cm-hib-latch-");
    const { ctrl, branch, runCommittedCell } = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 100 });
    const internal = ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };
    try {
      const { res } = await runCommittedCell("c1", "const keepMe = () => 123; return keepMe();");
      expect(res.ok).toBe(true);
      branch.push({
        id: "a-skip",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "c-skip", name: "codemode", arguments: { code: "return 1;" } }],
        },
      });
      branch.push({
        id: "tr-skip",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c-skip",
          toolName: "codemode",
          content: [{ type: "text", text: "skipped: control request pending" }],
          isError: false,
        },
      });
      await Bun.sleep(220);
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("keeps hibernated closure restorable even after a second instance evicts the disk snapshot via retention (A5)", async () => {
    const dir = makeTmp("cm-hib-a5-");
    const sharedKey = makeKeyStore(randomBytes(32));
    const instA = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 80, sessionId: "shared-sess", keyStore: sharedKey });
    const instB = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 0, sessionId: "shared-sess", keyStore: sharedKey });
    const internalA = instA.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      const { res: r1 } = await instA.runCommittedCell("a1", "let n = 40; const bump = () => ++n; return bump();");
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.text).toContain("41");

      expect(await waitFor(() => internalA.vm === null && internalA.vmHibernated === true, 4000)).toBe(true);

      // Second instance opens same session and commits 3 new checkpoints, evicting A's blob & mapping under MAX_PER_SESSION=3.
      instB.setBranch([...instA.branch]);
      await instB.runCommittedCell("b1", "return 101;");
      await instB.runCommittedCell("b2", "return 102;");
      await instB.runCommittedCell("b3", "return 103;");

      // Instance A wakes at its original branch position and still restores the pinned closure losslessly.
      const { res: r2 } = await instA.runCommittedCell("a2", "return bump();");
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("42");
    } finally {
      await instA.ctrl.shutdown();
      await instB.ctrl.shutdown();
    }
  });

  test("blocks hibernation while a background job is running (A6), then hibernates cleanly even with retained terminal shell/job handles", async () => {
    const dir = makeTmp("cm-hib-a6-terminal-handles-");
    const { ctrl, runCommittedCell } = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 120 });
    const internal = ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      // A6: running background job without retaining a handle in the VM must still block hibernation.
      const { res: launchRes } = await runCommittedCell(
        "j1",
        'const jid = (await $("sleep 0.6; echo done").background({ wake: false })).jobId; return jid;',
      );
      expect(launchRes.ok, launchRes.text).toBe(true);
      await Bun.sleep(280);
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);

      // Retained completed $() result + terminal job(jid) handle must NOT block hibernation:
      // all JobHandle methods dispatch via callHost() to JobManager receipts and survive binary restore losslessly.
      const { res: waitRes } = await runCommittedCell(
        "j2",
        'const dl = await $("echo shell_ok").nothrow(); const h = await job(jid); return { state: (await h.waitFor(5000)).state, out: dl.output.trim() };',
      );
      expect(waitRes.ok, waitRes.text).toBe(true);
      expect(waitRes.text).toContain("exited");
      expect(waitRes.text).toContain("shell_ok");

      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);

      // Wake from hibernated snapshot and verify both retained handles work losslessly.
      const { res: wakeRes } = await runCommittedCell(
        "j3",
        'const st = await h.status(); const t = await h.tail(); return { dlOut: dl.output.trim(), dlCode: dl.exitCode, stState: st.state, tail: (typeof t === "string" ? t : t.output ?? t.text ?? "").trim() };',
      );
      expect(wakeRes.ok, wakeRes.text).toBe(true);
      expect(wakeRes.cellExec?.value).toEqual({
        dlOut: "shell_ok",
        dlCode: 0,
        stState: "exited",
        tail: "done",
      });
    } finally {
      await ctrl.shutdown();
    }
  });

  test("a job finished under another manager does not block idle hibernation", async () => {
    if (process.platform === "win32") return;
    const dir = makeTmp("cm-hib-transferred-");
    const messages: unknown[] = [];
    const h = makeHarness(dir, { onSendMessage: m => messages.push(m) });
    const peer = makeHarness(dir, { vmIdleHibernateMs: 0 });
    try {
      peer.ctrl.syncSessionMeta(peer.ctx);
      const { res } = await h.runCommittedCell("transfer",
        'return (await $("while [ ! -f go ]; do sleep .04; done; echo done").timeout(4000).survive().background({ wake: true })).jobId;');
      expect(res.ok, res.text).toBe(true);
      const id = res.cellExec!.value as string;
      const jobs = peer.ctrl.getJobManager();
      await jobs.adopt(id, "B");
      writeFileSync(join(dir, "go"), "");
      expect((await jobs.waitFor(id, 2000, undefined, "B")).receipt?.exitCode).toBe(0);
      expect(await waitFor(() => !h.ctrl["watchedWakeupJobs"].has(id))).toBe(true);
      await h.ctrl.handleAgentSettled(h.ctx);
      expect(await waitFor(() => h.ctrl["vmHibernated"], 1500)).toBe(true);
      expect(messages).toHaveLength(0);
      expect(jobs.readWakeupState(id)).toBe("absent");
    } finally {
      await Promise.all([h.ctrl.shutdown(), peer.ctrl.shutdown()]);
    }
  });

  test("blocks hibernation when a sibling branch has an unconsumed completion notice (INC2)", async () => {
    const dir = makeTmp("cm-hib-inc2-");
    const delivered: unknown[] = [];
    const h = makeHarness(dir, {
      snapshots: "on",
      vmIdleHibernateMs: 120,
      onSendMessage: (m) => delivered.push(m),
    });
    const internal = h.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      await h.runCommittedCell("base", "const v = 1; return v;");
      const forkPrefix = [...h.branch];
      const { res: launchRes } = await h.runCommittedCell(
        "bg",
        'await $("sleep 0.25; echo sib_done").background({ wake: true }); return "launched";',
      );
      expect(launchRes.ok, launchRes.text).toBe(true);
      const ownerBranch = [...h.branch];

      // Navigate to a sibling branch before the wake:true job completes.
      h.setBranch([...forkPrefix]);
      await h.ctrl.resetForBranchOrSession(h.ctx);
      await h.runCommittedCell("sib", "const s = 2; return s;");

      // Wait past job completion and idle threshold: notice is deferred on owner branch, so VM must stay alive.
      await Bun.sleep(450);
      expect(delivered.length).toBe(0);
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);

      // Return to owner branch so the deferred notice delivers and settles.
      h.setBranch(ownerBranch);
      await h.ctrl.resetForBranchOrSession(h.ctx);
      expect(await waitFor(() => delivered.length === 1, 3000)).toBe(true);
    } finally {
      await h.ctrl.shutdown();
    }
  });

  test("defers hibernation while host.isIdle() is false even when agentRunActive is false (A7)", async () => {
    const dir = makeTmp("cm-hib-a7-");
    let hostIdle = false;
    const { ctrl, runCommittedCell } = makeHarness(dir, {
      snapshots: "on",
      vmIdleHibernateMs: 80,
      isIdle: () => hostIdle,
    });
    const internal = ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      const { res } = await runCommittedCell("c1", "const keep = 11; return keep;");
      expect(res.ok).toBe(true);
      // Host remains busy (e.g. tree navigation summarization); agentRunActive is already false.
      await Bun.sleep(220);
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);

      // Once host becomes idle again, the deferred timer hibernates the VM without requiring a new turn.
      hostIdle = true;
      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("aborts hibernation if personal library changes while waiting on the snapshot store lock (INC4) and coalesces due timers (INC5)", async () => {
    // INC4: personal library updated while idle probe waits on real snapshot dir lock.
    const dir4 = makeTmp("cm-hib-inc4-");
    const h4 = makeHarness(dir4, { snapshots: "on", vmIdleHibernateMs: 60 });
    const internal4 = h4.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };
    try {
      const { res: r1 } = await h4.runCommittedCell("c1", "let c = 40; const fn = () => ++c; return fn();");
      expect(r1.ok).toBe(true);
      let releaseLock!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        void withCrossProcessDirLock(join(h4.baseDir, "snap"), async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseLock = done;
          });
        });
      });
      await lockHeld;
      // Wait for idle timer to start probing and block on the snapshot dir lock, then mutate personal library.
      await Bun.sleep(120);
      await h4.ctrl.personalLibrary.save("addedHelper", "function addedHelper(x) { return x + 1; }");
      releaseLock();
      await Bun.sleep(200);
      expect(internal4.vm?.isRunning).toBe(true);
      expect(internal4.vmHibernated).toBe(false);
      const { res: r2 } = await h4.runCommittedCell("c2", "return fn();");
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("42");
    } finally {
      await h4.ctrl.shutdown();
    }

    // INC5: new timer expires while prior idle probe is still waiting on real store lock; must reschedule after probe ends.
    const dir5 = makeTmp("cm-hib-inc5-");
    const h5 = makeHarness(dir5, { snapshots: "on", vmIdleHibernateMs: 60 });
    const internal5 = h5.ctrl as unknown as {
      vm: { isRunning: boolean } | null;
      vmHibernated: boolean;
      vmIdleCheckInFlight: boolean;
    };
    try {
      const { res } = await h5.runCommittedCell("c1", "const alive = 77; return alive;");
      expect(res.ok).toBe(true);
      let releaseLock!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        void withCrossProcessDirLock(join(h5.baseDir, "snap"), async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseLock = done;
          });
        });
      });
      await lockHeld;
      expect(await waitFor(() => internal5.vmIdleCheckInFlight === true, 2000)).toBe(true);

      // Simulate a plain-text follow-up turn settling while the old probe is still blocked on the lock,
      // and wait past the new idle interval so the new timer fires while vmIdleCheckInFlight is still true.
      h5.ctrl.handleAgentStart(h5.ctx);
      await h5.ctrl.handleAgentSettled(h5.ctx);
      await Bun.sleep(100);
      expect(internal5.vmIdleCheckInFlight).toBe(true);

      releaseLock();
      // After lock release, the coalesced pending check must reschedule and hibernate automatically.
      expect(await waitFor(() => internal5.vm === null && internal5.vmHibernated === true, 4000)).toBe(true);
    } finally {
      await h5.ctrl.shutdown();
    }
  });

  test("preserves hibernated closure across append-only personal library additions from another session (SC1)", async () => {
    const dir = makeTmp("cm-hib-sc1-");
    const h = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 80 });
    const internal = h.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      await h.ctrl.personalLibrary.save("existingHelper", "function existingHelper(n) { return n * 2; }");
      const { res: r1 } = await h.runCommittedCell(
        "c1",
        "let count = 41; const nextCounter = () => ++count; return personal.existingHelper(21);",
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.text).toContain("42");

      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);

      // Another session appends an unrelated helper via keep.save / PersonalLibraryStore.save.
      await h.ctrl.personalLibrary.save("unrelatedHelper", "function unrelatedHelper(x) { return x + 100; }");

      const { res: r2 } = await h.runCommittedCell("c2", "return nextCounter();");
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("42");
      expect(h.ctrl.projectEphemeralContext([{ role: "user", content: "hi" }])).toBeUndefined();
    } finally {
      await h.ctrl.shutdown();
    }
  });

  test("re-arms idle timer after incoming input consumed without starting an agent turn (SC2)", async () => {
    const dir = makeTmp("cm-hib-sc2-");
    const h = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 90 });
    const internal = h.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      const { res } = await h.runCommittedCell("c1", "const x = 5; return x;");
      expect(res.ok).toBe(true);
      await Bun.sleep(30);

      // Incoming input handled by another extension: no agent_start or agent_settled follows.
      h.ctrl.handleIncomingInput({ text: "/custom-command", source: "interactive" }, h.ctx);

      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);
    } finally {
      await h.ctrl.shutdown();
    }
  });

  test("does not collide cell stack frame locations after waking into a fresh vm-host worker (SC3)", async () => {
    const dir = makeTmp("cm-hib-sc3-");
    const h = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 80 });
    const internal = h.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      const { res: r1 } = await h.runCommittedCell(
        "c1",
        [
          "function parseRecord(v) {",
          "  if (!v) {",
          "    const msg = 'invalid record';",
          "    throw new Error(msg);",
          "  }",
          "  return v;",
          "}",
          "return parseRecord('ok');",
        ].join("\n"),
      );
      expect(r1.ok, r1.text).toBe(true);

      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);

      // First cell in the newly woken worker calls the pre-hibernation multiline function on line 1.
      const { res: r2 } = await h.runCommittedCell("c2", "return parseRecord(null);");
      expect(r2.ok).toBe(false);
      expect(r2.text).toContain("Error: invalid record (cell line 1:");
      expect(r2.text).toContain("> 1 | return parseRecord(null);");
      expect(r2.text).not.toContain("cell line 4");
    } finally {
      await h.ctrl.shutdown();
    }
  });

  test("reports checkpoint_expired and lost bindings when a hibernated checkpoint expires and is pruned (R2-A2)", async () => {
    const dir = makeTmp("cm-hib-r2-a2-");
    const sharedKey = makeKeyStore(randomBytes(32));
    const instA = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 80, sessionId: "ttl-sess", keyStore: sharedKey });
    const instB = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 0, sessionId: "ttl-sess", keyStore: sharedKey });
    const internalA = instA.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      const { res: r1 } = await instA.runCommittedCell("a1", "let counter = 41; return counter;");
      expect(r1.ok, r1.text).toBe(true);
      expect(await waitFor(() => internalA.vm === null && internalA.vmHibernated === true, 4000)).toBe(true);

      // Age committed blob & mapping past the 7-day TTL, then commit another cell to trigger normal retention prune.
      const past = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      for (const sub of ["blobs", "mappings"]) {
        const p = join(instA.baseDir, "snap", sub);
        for (const f of readdirSync(p)) utimesSync(join(p, f), past, past);
      }
      await instB.runCommittedCell("b1", "return 77;");

      const { res: r2 } = await instA.runCommittedCell("a2", "return typeof counter;");
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("undefined");
      const projected = instA.ctrl.projectEphemeralContext([{ role: "user", content: "next" }]);
      const notice = JSON.stringify(projected?.messages ?? []);
      expect(notice).toContain("checkpoint_expired");
      expect(notice).toContain("counter");
    } finally {
      await instA.ctrl.shutdown();
      await instB.ctrl.shutdown();
    }
  });

  test("rejects stale exact restore if personal library helper is modified during wake lock wait (R2-A3)", async () => {
    const dir = makeTmp("cm-hib-r2-a3-");
    const h = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 80 });
    const internal = h.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      await h.ctrl.personalLibrary.save("calc", "function calc(x) { return x + 10; }");
      const { res: r1 } = await h.runCommittedCell("c1", "let secret = 42; return personal.calc(1);");
      expect(r1.ok, r1.text).toBe(true);
      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);

      // Hold the snapshot store dir lock so wake blocks before restore, then replace the existing helper on disk.
      let releaseLock!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        void withCrossProcessDirLock(join(h.baseDir, "snap"), async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseLock = done;
          });
        });
      });
      await lockHeld;

      const wakePromise = h.runCommittedCell("c2", "return [typeof secret, personal.calc(1)].join(',');");
      await Bun.sleep(100);
      await h.ctrl.personalLibrary.save("calc", "function calc(x) { return x + 20; }");
      releaseLock();

      const { res: r2 } = await wakePromise;
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("undefined,21");
      const notice = JSON.stringify(h.ctrl.projectEphemeralContext([{ role: "user", content: "next" }])?.messages ?? []);
      expect(notice).toContain("personal_lib_mismatch");
    } finally {
      await h.ctrl.shutdown();
    }
  });

  test("invalidates an in-flight idle probe via extension hooks on aborted tree navigation and manual compaction (R2-A6)", async () => {
    const dir = makeTmp("cm-hib-r2-a6-");
    const baseDir = join(dir, "cm");
    const events = new Map<string, Array<(ev: unknown, ctx: unknown) => Promise<unknown> | unknown>>();
    const branch: Array<Record<string, unknown>> = [];
    const registeredTools = new Map<string, { name: string; execute: (...a: unknown[]) => Promise<unknown> }>();
    const pi = {
      on: (name: string, fn: (ev: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
        const list = events.get(name) ?? [];
        list.push(fn);
        events.set(name, list);
      },
      registerTool: (def: { name: string; execute: (...a: unknown[]) => Promise<unknown> }) => {
        registeredTools.set(def.name, def);
      },
      appendEntry: (customType: string, data: unknown) => {
        branch.push({ id: `e-${branch.length + 1}`, type: "custom", customType, data });
      },
      sendMessage: () => {},
      getAllTools: () => [...registeredTools.values()],
      getActiveTools: () => [...registeredTools.keys()],
      setActiveTools: () => {},
    } as unknown as ExtensionAPI;
    const emit = async (name: string, ev: unknown, ctx: unknown) => {
      for (const fn of events.get(name) ?? []) await fn(ev, ctx);
    };

    const { controller } = createPiCodemodeExtension({
      settings: {
        codemode: {
          snapshots: "on",
          baseDir,
          vmIdleHibernateMs: 220,
          telemetry: { enabled: false },
        },
      },
    })(pi);
    const internal = controller as unknown as {
      vm: { isRunning: boolean } | null;
      vmHibernated: boolean;
      vmIdleCheckInFlight: boolean;
    };
    const ctx = {
      cwd: dir,
      isIdle: () => true,
      sessionManager: {
        getSessionId: () => "sess-r2-a6",
        getLeafId: () => (branch.at(-1)?.id as string) ?? null,
        getBranch: () => branch,
        getEntries: () => branch,
      },
      tools: [...registeredTools.values()],
      executeTool: async () => ({ isError: true, result: { content: [] }, durationMs: 0 }),
    } as unknown as ExtensionToolContext;
    const runCell = async (callId: string, code: string) => {
      branch.push({ id: `a-${callId}`, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "codemode", arguments: { code } }] } });
      await emit("agent_start", {}, ctx);
      const res = await registeredTools.get("codemode")!.execute(callId, { code }, undefined, undefined, ctx);
      const trId = `tr-${callId}`;
      branch.push({ id: trId, type: "message", message: { role: "toolResult", toolCallId: callId, toolName: "codemode", isError: false, content: [{ type: "text", text: "ok" }] } });
      await emit("turn_end", { toolResultEntryIds: [trId] }, ctx);
      await emit("agent_settled", { aborted: false }, ctx);
      return res;
    };

    try {
      await runCell("c1", "let v = 99; return v;");

      // 1) Aborted tree navigation invalidates an in-flight probe blocked on the snapshot dir lock.
      let releaseLock1!: () => void;
      await new Promise<void>((resolve) => {
        void withCrossProcessDirLock(join(baseDir, "snap"), async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseLock1 = done;
          });
        });
      });
      expect(await waitFor(() => internal.vmIdleCheckInFlight === true, 2000)).toBe(true);
      const abortCtrl = new AbortController();
      await emit("session_before_tree", { preparation: {}, signal: abortCtrl.signal }, ctx);
      await Bun.sleep(40);
      abortCtrl.abort();
      const cancelledAt = Date.now();
      releaseLock1();
      await Bun.sleep(90);
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);
      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);
      expect(Date.now() - cancelledAt).toBeGreaterThanOrEqual(180);

      // 2) Manual compaction completion invalidates an in-flight probe and resets the idle window from session_compact.
      await runCell("c2", "return ++v;");
      let releaseLock2!: () => void;
      await new Promise<void>((resolve) => {
        void withCrossProcessDirLock(join(baseDir, "snap"), async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseLock2 = done;
          });
        });
      });
      expect(await waitFor(() => internal.vmIdleCheckInFlight === true, 2000)).toBe(true);
      await emit("session_before_compact", { preparation: {}, signal: new AbortController().signal }, ctx);
      await Bun.sleep(40);
      await emit("session_compact", {}, ctx);
      const compactedAt = Date.now();
      releaseLock2();
      await Bun.sleep(90);
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);
      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);
      expect(Date.now() - compactedAt).toBeGreaterThanOrEqual(180);
    } finally {
      await controller.shutdown();
    }
  });

  test("does not resurrect a hibernated checkpoint after explicit SnapshotStore.purgeAll() (R2-INC1)", async () => {
    const dir = makeTmp("cm-hib-r2-inc1-");
    const sharedKey = makeKeyStore(randomBytes(32));
    const h = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 80, keyStore: sharedKey });
    const internal = h.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      const { res: r1 } = await h.runCommittedCell("c1", "const hidden = () => 42; return hidden();");
      expect(r1.ok, r1.text).toBe(true);
      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);

      const store = new SnapshotStore({ baseDir: join(h.baseDir, "snap"), keyStore: sharedKey });
      await store.purgeAll();

      const { res: r2 } = await h.runCommittedCell("c2", "return typeof hidden;");
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("undefined");
    } finally {
      await h.ctrl.shutdown();
    }
  });

  test("refuses hibernation before detaching VM when the committed encrypted blob is corrupted (R2-INC2)", async () => {
    const dir = makeTmp("cm-hib-r2-inc2-");
    const h = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 80 });
    const internal = h.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      const { res: r1 } = await h.runCommittedCell("c1", "const liveVal = () => 88; return liveVal();");
      expect(r1.ok, r1.text).toBe(true);

      const blobsDir = join(h.baseDir, "snap", "blobs");
      for (const f of readdirSync(blobsDir)) {
        const p = join(blobsDir, f);
        const buf = Buffer.from(readFileSync(p));
        buf[buf.length - 1] = buf[buf.length - 1]! ^ 0x01;
        writeFileSync(p, buf);
      }

      await Bun.sleep(240);
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);

      const { res: r2 } = await h.runCommittedCell("c2", "return liveVal();");
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.text).toContain("88");
    } finally {
      await h.ctrl.shutdown();
    }
  });

  test("rechecks and hibernates automatically after a silent wake:false background job finishes (R2-INC4)", async () => {
    const dir = makeTmp("cm-hib-r2-inc4-");
    const h = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 120 });
    const internal = h.ctrl as unknown as { vm: { isRunning: boolean } | null; vmHibernated: boolean };

    try {
      const { res } = await h.runCommittedCell(
        "j1",
        'const jid = (await $("sleep 0.35; echo ok").background({ wake: false })).jobId; return jid;',
      );
      expect(res.ok, res.text).toBe(true);

      // Still running past first idle tick: must stay alive.
      await Bun.sleep(200);
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);

      // Once the silent job exits, bounded timer recheck must hibernate without any new user input.
      expect(await waitFor(() => internal.vm === null && internal.vmHibernated === true, 4000)).toBe(true);
    } finally {
      await h.ctrl.shutdown();
    }
  });
});