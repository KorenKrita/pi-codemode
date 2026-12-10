import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyFileToolErrorCode,
  computeContentHash,
  resolvePathSymlinkSafe,
  UndoStore,
  writeInvalidBase64Error,
} from "../src/files/index.ts";
import { redactLedgerDetail } from "../src/execution/ledger.ts";
import { JobManager } from "../src/jobs/index.ts";
import { writeReceipt } from "../src/jobs/protocol.ts";

describe("Batch CM-2 regressions: files, undo & background jobs", () => {
  test("CM-022: resolvePathSymlinkSafe resolves existing symlink directories before '..' components", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-b2-sym-"));
    try {
      await mkdir(join(dir, "sub", "nested"), { recursive: true });
      await writeFile(join(dir, "f"), "ROOT");
      await writeFile(join(dir, "sub", "f"), "SUB");
      await symlink(join(dir, "sub", "nested"), join(dir, "link"));

      const resolved = await resolvePathSymlinkSafe("link/../f", dir);
      expect(await readFile(resolved, "utf8")).toBe("SUB");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CM-069: classifyFileToolErrorCode prioritizes anchored errors over hostile filenames and preserves ENOTDIR", () => {
    expect(classifyFileToolErrorCode("ENOTDIR: not a directory, open '/a/b'", { strict: true })).toBe("ENOTDIR");
    const err = writeInvalidBase64Error("file does not exist.bin");
    expect(classifyFileToolErrorCode(err.message)).toBe("EINVAL");
  });

  test("CM-070: redactLedgerDetail does not cross newline into non-sensitive failure line after empty secret assignment", () => {
    const raw = "password=\nE_CONFIG_PASSWORD_EMPTY\n";
    expect(redactLedgerDetail(raw)).toBe(raw);
    expect(redactLedgerDetail("password=secret123\nE_NEXT\n")).toBe("password=[REDACTED]\nE_NEXT\n");
  });

  test("CM-103: releaseUndoToken frees unconsumed preimage token without deleting undo history", async () => {
    const store = new UndoStore({ storageMode: "memory" });
    await store.recordMutationAround(
      {
        branchId: "b1",
        filePath: "/tmp/a.txt",
        op: "write",
        preBytes: Buffer.from("before"),
        preHash: computeContentHash(Buffer.from("before")),
        postHash: "h1",
      },
      async () => {},
    );
    const token = await store.prepareUndo({
      sessionId: "s1",
      branchId: "b1",
      filePath: "/tmp/a.txt",
      steps: 1,
      currentHash: "h1",
    });
    expect(store.releaseUndoToken(token)).toBe(true);
    expect(() => store.consumeUndoToken({ token, sessionId: "s1", filePath: "/tmp/a.txt" })).toThrow();
    expect((await store.list("b1", "/tmp/a.txt")).length).toBe(1);
  });

  test("CM-021, CM-074, CM-075, CM-104: JobManager abort before handoff, signal->killed, quiet metadata, waitFor(0) unknown", async () => {
    if (process.platform === "win32") return;
    const dir = await mkdtemp(join("/tmp", "cm-b2-j-"));
    try {
      const mgr = new JobManager({ runDir: join(dir, "r"), receiptDir: join(dir, "j") });

      // CM-021: Esc/abort during initial foreground wait kills job before it can write after-esc
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 120);
      const afterEscPath = join(dir, "after-esc");
      const hAbort = await mgr.launch({
        command: `sleep 0.5 && touch ${JSON.stringify(afterEscPath)}`,
        cwd: dir,
        branchId: "b1",
        waitForMs: 5000,
        signal: ac.signal,
      });
      expect(hAbort.initial.outcome).toBe("finished");
      expect(hAbort.initial.status).toBe("killed");
      await new Promise((r) => setTimeout(r, 600));
      expect(existsSync(afterEscPath)).toBe(false);

      // CM-075: quiet flag persists in receipts and reloads cleanly in a new JobManager
      const hQuiet = await mgr.launch({
        command: "echo SECRET_Q",
        cwd: dir,
        branchId: "b1",
        waitForMs: 2000,
        quiet: true,
      });
      expect(hQuiet.initial.outcome).toBe("finished");
      const mgrReloaded = new JobManager({ runDir: join(dir, "r"), receiptDir: join(dir, "j") });
      expect(mgrReloaded.isJobQuiet(hQuiet.jobId)).toBe(true);

      // CM-104: waitFor(0) on handoff-only unreachable job reports pending/unknown/false
      const ghostId = "deadbeef";
      const ghostDir = join(dir, "j", ghostId);
      await mkdir(ghostDir, { recursive: true });
      writeReceipt(join(ghostDir, "handoff.json"), {
        jobId: ghostId,
        commandSummary: "sleep 10",
        ownerBranchId: "b1",
        startedAt: Date.now(),
        policy: "survive",
        token: "tok",
        pid: 999999,
        pgid: 999999,
        socketPath: join(dir, "r", "missing.sock"),
        committedAt: Date.now(),
        adoptions: [],
      });
      const w0 = await mgrReloaded.waitFor(ghostId, 0, undefined, "b1");
      expect(w0.outcome).toBe("pending");
      expect(w0.status).toBe("unknown");
      expect(w0.reachable).toBe(false);

      // CM-024: cold-wake skips thread send when t3 CLI lacks --no-answer
      const mockBin = join(dir, "mock-t3-unsafe");
      const logPath = join(dir, "unsafe.log");
      await writeFile(
        mockBin,
        `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\nif [ "$1" = "thread" ] && [ "$2" = "show" ]; then echo '{"thread":{"threadId":"t1","archived":false}}'; elif [ "$3" = "--help" ]; then echo 't3 thread send --json'; fi\n`,
        "utf8",
      );
      await chmod(mockBin, 0o755);
      await mgr.launch({
        command: "true",
        cwd: dir,
        branchId: "b1",
        waitForMs: 0,
        survive: true,
        coldWake: { threadId: "t1", t3BinPath: mockBin, homeDir: dir },
      });
      await new Promise((r) => setTimeout(r, 400));
      const logContent = existsSync(logPath) ? await readFile(logPath, "utf8") : "";
      expect(logContent).toContain("thread show");
      expect(logContent).not.toContain("[pi-codemode:job-done]");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});