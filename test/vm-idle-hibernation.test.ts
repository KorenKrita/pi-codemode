import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { KeyStore } from "../src/crypto/index.ts";
import { DEFAULT_VM_IDLE_HIBERNATE_MS, resolveCodemodeConfig } from "../src/pi-adapters/config.ts";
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

async function waitFor(pred: () => boolean, timeoutMs = 4000, pollMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await Bun.sleep(pollMs);
  }
  return pred();
}

function makeHarness(
  dir: string,
  opts: { snapshots?: "on" | "off"; vmIdleHibernateMs?: number; sessionId?: string } = {},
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
    sessionManager: {
      getSessionId: () => sessionId,
      getLeafId: () => (branch.at(-1)?.id as string) ?? null,
      getBranch: () => branch,
      getEntries: () => branch,
    },
    tools: [],
    executeTool: async () => ({
      isError: true,
      result: { content: [{ type: "text", text: "unused" }] },
      durationMs: 0,
    }),
  } as unknown as ExtensionToolContext;

  const runCommittedCell = async (callId: string, code: string) => {
    const asstId = `a-${callId}`;
    branch.push({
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
    branch.push({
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

  return { ctrl, ctx, branch, baseDir, runCommittedCell };
}

describe("Guarded VM idle hibernation", () => {
  test("resolveCodemodeConfig parses vmIdleHibernateMs default, setting, env override, and disable via 0", () => {
    expect(resolveCodemodeConfig({}, {}).vmIdleHibernateMs).toBe(DEFAULT_VM_IDLE_HIBERNATE_MS);
    expect(resolveCodemodeConfig({ codemode: { vmIdleHibernateMs: 0 } }, {}).vmIdleHibernateMs).toBe(0);
    expect(resolveCodemodeConfig({ codemode: { vmIdleHibernateMs: 12_345 } }, {}).vmIdleHibernateMs).toBe(12_345);
    expect(
      resolveCodemodeConfig({ codemode: { vmIdleHibernateMs: 12_345 } }, { PI_CODEMODE_VM_IDLE_MS: "0" })
        .vmIdleHibernateMs,
    ).toBe(0);
    expect(
      resolveCodemodeConfig({ codemode: { vmIdleHibernateMs: 0 } }, { PI_CODEMODE_VM_IDLE_MS: "45000" })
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

  test("skips hibernation when snapshots are off or when the committed blob was evicted", async () => {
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
      // Delete committed encrypted blobs before idle timer fires (simulating prune eviction).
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
      // Append an unmapped trailing codemode call/result (same branch shape as skippedByLatch).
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
      // Must NOT hibernate because cold-start restore would fail with mapping_missing.
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("aborts in-flight hibernation probe if new activity arrives mid-check", async () => {
    const dir = makeTmp("cm-hib-race-");
    const { ctrl, ctx, runCommittedCell } = makeHarness(dir, { snapshots: "on", vmIdleHibernateMs: 60 });
    const internal = ctrl as unknown as {
      vm: { isRunning: boolean } | null;
      vmHibernated: boolean;
      coordinator: { canRestoreExactCheckpoint: (...args: unknown[]) => Promise<boolean> };
      tryHibernateIdleVm: () => Promise<void>;
    };
    try {
      const { res } = await runCommittedCell("c1", "const alive = 77; return alive;");
      expect(res.ok).toBe(true);
      const origProbe = internal.coordinator.canRestoreExactCheckpoint.bind(internal.coordinator);
      let releaseProbe!: () => void;
      const probeEntered = new Promise<void>((r) => {
        internal.coordinator.canRestoreExactCheckpoint = async (...args: unknown[]) => {
          r();
          await new Promise<void>((done) => {
            releaseProbe = done;
          });
          return origProbe(...(args as [never]));
        };
      });

      await probeEntered;
      // New agent turn starts while async checkpoint verification is in flight.
      ctrl.handleAgentStart(ctx);
      releaseProbe();
      await Bun.sleep(80);
      expect(internal.vm?.isRunning).toBe(true);
      expect(internal.vmHibernated).toBe(false);
    } finally {
      await ctrl.shutdown();
    }
  });
});