import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  classifyFileToolErrorCode,
  computeContentHash,
  FileMutationQueue,
  resolvePathSymlinkSafe,
  UndoStore,
  writeInvalidBase64Error,
} from "../src/files/index.ts";
import { registerToolOverrides } from "../src/pi-adapters/tool-overrides.ts";
import { resolveCodemodeConfig } from "../src/pi-adapters/config.ts";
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

  test("CM-023: undo rejects leaf and parent symlink retargets even when the new target has identical content and preserves history", async () => {
    if (process.platform === "win32") return;
    const dir = await mkdtemp(join("/tmp", "cm-b2-cm023-"));
    try {
      const undoStore = new UndoStore({ storageMode: "memory" });
      const fileQueue = new FileMutationQueue();
      const jobManager = new JobManager({ runDir: join(dir, "r"), receiptDir: join(dir, "j") });
      const config = resolveCodemodeConfig({ codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "r") } });
      const tools = new Map<string, any>();
      const pi = {
        registerTool: (def: any) => { tools.set(def.name, def); },
      } as unknown as ExtensionAPI;
      registerToolOverrides(pi, {
        getSessionId: () => "sess-cm023",
        getBranchId: () => "b1",
        getUndoStore: () => undoStore,
        getJobManager: () => jobManager,
        fileQueue,
        config,
        ownToolMarker: Symbol("own"),
      });
      const writeTool = tools.get("write");
      const editTool = tools.get("edit");
      const execCtx = { cwd: dir };

      const runCase = async (label: "leaf" | "parent") => {
        const sub = join(dir, label);
        await mkdir(sub, { recursive: true });
        let targetA: string;
        let targetB: string;
        let linkPath: string;
        let retarget: () => Promise<void>;
        if (label === "leaf") {
          targetA = join(sub, "a.txt");
          targetB = join(sub, "b.txt");
          linkPath = join(sub, "current");
          await writeFile(targetA, "v0");
          await writeFile(targetB, "v2");
          await symlink(targetA, linkPath);
          retarget = async () => {
            await unlink(linkPath);
            await symlink(targetB, linkPath);
          };
        } else {
          const dirA = join(sub, "dirA");
          const dirB = join(sub, "dirB");
          await mkdir(dirA, { recursive: true });
          await mkdir(dirB, { recursive: true });
          targetA = join(dirA, "doc.txt");
          targetB = join(dirB, "doc.txt");
          const dirLink = join(sub, "curdir");
          linkPath = join(dirLink, "doc.txt");
          await writeFile(targetA, "v0");
          await writeFile(targetB, "v2");
          await symlink(dirA, dirLink);
          retarget = async () => {
            await unlink(dirLink);
            await symlink(dirB, dirLink);
          };
        }

        // Control: unchanged link can undo cleanly
        await editTool.execute("e-ctrl", { path: linkPath, oldText: "v0", newText: "v1" }, undefined, undefined, execCtx);
        const ctrlToken = await undoStore.prepareUndo({
          sessionId: "sess-cm023",
          branchId: "b1",
          filePath: linkPath,
          steps: 1,
          currentHash: computeContentHash(Buffer.from("v1")),
        });
        await writeTool.execute("u-ctrl", { path: linkPath, undoToken: ctrlToken, expectedHash: computeContentHash(Buffer.from("v1")) }, undefined, undefined, execCtx);
        expect(await readFile(targetA, "utf8")).toBe("v0");

        // Two edits through symlink: v0 -> v1 -> v2
        await editTool.execute("e1", { path: linkPath, oldText: "v0", newText: "v1" }, undefined, undefined, execCtx);
        await editTool.execute("e2", { path: linkPath, oldText: "v1", newText: "v2" }, undefined, undefined, execCtx);
        expect(await readFile(targetA, "utf8")).toBe("v2");
        expect((await undoStore.list("b1", linkPath)).length).toBe(2);

        // Issue a valid token BEFORE retargeting, then retarget symlink to B (same "v2" content!)
        const preRetargetToken = await undoStore.prepareUndo({
          sessionId: "sess-cm023",
          branchId: "b1",
          filePath: linkPath,
          steps: 2,
          currentHash: computeContentHash(Buffer.from("v2")),
        });
        await retarget();

        // Applying the pre-issued token after retarget MUST reject and preserve history
        await expect(
          writeTool.execute(
            "u-toctou",
            { path: linkPath, undoToken: preRetargetToken, expectedHash: computeContentHash(Buffer.from("v2")) },
            undefined,
            undefined,
            execCtx,
          ),
        ).rejects.toThrow(/HASH_MISMATCH/);
        expect(await readFile(targetA, "utf8")).toBe("v2");
        expect(await readFile(targetB, "utf8")).toBe("v2");
        expect((await undoStore.list("b1", linkPath)).length).toBe(2);

        // Fresh prepareUndo after retarget MUST also reject and leave A, B, and both history entries untouched
        await expect(
          undoStore.prepareUndo({
            sessionId: "sess-cm023",
            branchId: "b1",
            filePath: linkPath,
            steps: 2,
            currentHash: computeContentHash(Buffer.from("v2")),
          }),
        ).rejects.toMatchObject({ code: "HASH_MISMATCH" });
        expect(await readFile(targetA, "utf8")).toBe("v2");
        expect(await readFile(targetB, "utf8")).toBe("v2");
        expect((await undoStore.list("b1", linkPath)).length).toBe(2);
      };

      await runCase("leaf");
      await runCase("parent");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});