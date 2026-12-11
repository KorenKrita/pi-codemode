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

  test("CM-021, CM-074, CM-075: JobManager abort before handoff, signal->killed, and quiet metadata persistence", async () => {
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


    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});