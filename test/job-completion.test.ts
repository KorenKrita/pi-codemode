import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { JobManager, type JobHandle } from "../src/jobs/index.ts";

let runDir: string;
let jobs: JobManager;

beforeEach(() => {
  runDir = mkdtempSync("/tmp/pcm-");
  jobs = new JobManager({ runDir });
});

afterEach(async () => {
  await jobs.disposeAllAttached();
  rmSync(runDir, { recursive: true });
});

const posix = test.skipIf(process.platform === "win32");

async function launchWithEarlyReceipt(command: string): Promise<JobHandle> {
  let jobId!: string;
  let stdout!: Readable;
  const launched = jobs.launch({
    command, cwd: runDir, branchId: "A", waitForMs: 0,
    onJobLaunched: id => {
      jobId = id;
      // Let the real supervisor finish before the manager can process the ready message.
      stdout = jobs["requireJob"](id).child!.stdout.pause();
    },
  });
  const receipt = join(jobs.receiptDir, jobId, "exit.json");
  try {
    const deadline = performance.now() + 2000;
    while (!existsSync(receipt) && performance.now() < deadline) await delay(5);
    expect(existsSync(receipt)).toBe(true);
  } finally {
    stdout.resume();
  }
  return launched;
}

posix("initial terminal receipt includes captured text and JSON output even with zero wait", async () => {
  const job = await launchWithEarlyReceipt(`printf '%s\\n' '{"answer":42}'`);
  expect(job.initial).toMatchObject({
    outcome: "finished", status: "exited", receipt: { exitCode: 0, signal: null, killedBy: null },
    tail: '{"answer":42}\n',
  });
  expect(JSON.parse(job.initial.tail!)).toEqual({ answer: 42 });
  expect(await job.waitFor(0)).toEqual(job.initial);
  expect(await jobs.waitFor(job.jobId, 0, undefined, "B")).toEqual({
    outcome: "finished", jobId: job.jobId, status: "exited", elapsedMs: job.initial.elapsedMs,
    reachable: false, commandSummary: "Shell command",
  });
  await jobs.adopt(job.jobId, "B");
  expect(await job.waitFor(0)).not.toHaveProperty("tail");
  expect(await jobs.waitFor(job.jobId, 0, undefined, "C", new Set(["B"]))).toMatchObject({
    outcome: "finished", tail: '{"answer":42}\n', receipt: { ownerBranchId: "B" },
  });
});

posix("silent exit zero retains an empty tail and a real exit code", async () => {
  const job = await launchWithEarlyReceipt("exit 0");
  expect(job.initial).toMatchObject({
    outcome: "finished", status: "exited", receipt: { exitCode: 0, signal: null, killedBy: null }, tail: "",
  });
});

posix("a silent self-signal has no exit code and preserves the actual signal", async () => {
  const job = await launchWithEarlyReceipt("kill -TERM $$");
  expect(job.initial).toMatchObject({
    outcome: "finished", status: "killed", receipt: { exitCode: null, signal: "SIGTERM", killedBy: null }, tail: "",
  });
});

posix("a silent timeout preserves its kill reason and does not fabricate a successful exit", async () => {
  const job = await jobs.launch({
    command: "exec /bin/sleep 10", cwd: runDir, branchId: "A", waitForMs: 2000, killAfterMs: 100,
  });
  expect(job.initial).toMatchObject({
    outcome: "finished", status: "killed", receipt: { exitCode: null, signal: "SIGTERM", killedBy: "timeout" }, tail: "",
  });
});

posix("a failed spawn never invents a code or signal", async () => {
  const badShell = join(runDir, "non-exec-shell");
  writeFileSync(badShell, "");
  chmodSync(badShell, 0o600);
  const job = await jobs.launch({
    command: "exit 0", cwd: runDir, shellPath: badShell, branchId: "A", waitForMs: 2000,
  });
  expect(job.initial).toMatchObject({
    outcome: "finished", status: "killed", receipt: { exitCode: null, signal: null, killedBy: "supervisor_error" },
  });
  expect(job.initial.tail).toMatch(/EACCES|permission denied/i);
});
