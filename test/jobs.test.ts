import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { checkSurviveSupport, JobManager, resolveControlEndpoint, type ExitReceipt, type HandoffReceipt } from "../src/jobs/index.ts";
import { collapseCarriageReturns, encodeJsonLine, formatMiddleTruncatedOutput, MAX_TAIL_BYTES, readJsonLines, sliceHead, sliceTail, writeReceipt, type SupervisorInit, type SupervisorMessage } from "../src/jobs/protocol.ts";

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

function receiptPath(jobId: string, file: string) {
  return join(jobs.receiptDir, jobId, file);
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 150; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(20);
  }
  throw new Error("Timed out waiting for test state");
}

function readReceipt<T>(path: string): T | undefined {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

const posix = test.skipIf(process.platform === "win32");

posix("attached parent EOF kills the shell's entire process group and writes a private exit receipt", async () => {
  const job = await jobs.launch({
    command: `trap 'wait "$kid"; exit 143' TERM; sleep 30 & kid=$!; echo "$kid"; wait`,
    cwd: runDir, branchId: "A", waitForMs: 0,
  });
  expect(job.detached).toBe(false);
  const pid = await until(() => job.tail().then(tail => tail.trim() || undefined));
  await jobs.disposeAllAttached();
  const path = receiptPath(job.jobId, "exit.json");
  expect(readReceipt<ExitReceipt>(path)).toMatchObject({ jobId: job.jobId, killedBy: "host_exit" });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(existsSync(resolveControlEndpoint(runDir, job.jobId))).toBe(false);
  expect(() => process.kill(Number(pid), 0)).toThrow();
});

posix("raw supervisor handoff receipt is already visible when ACK arrives; EOF leaves job alive", async () => {
  const jobId = "abc12345";
  const init: SupervisorInit = {
    jobId, command: "while [ ! -f done ]; do sleep 0.05; done; exit 7", cwd: runDir, env: { PATH: process.env.PATH! },
    token: "test-token", runDir, receiptDir: runDir, outputLogPath: join(runDir, "direct.log"), requestSurvive: true,
    killAfterMs: 2500, allowUnsafeLinuxSurvive: true,
  };
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/jobs/supervisor.ts", import.meta.url))], {
    detached: true, env: { BUN_BE_BUN: "1" }, stdio: "pipe",
  });
  const closed = new Promise(resolve => child.once("close", resolve));
  const messages: SupervisorMessage[] = [];
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.stdin.on("error", () => {});
  readJsonLines(child.stdout, value => messages.push(value as SupervisorMessage), error => { stderr += error.message; });
  const path = join(runDir, "handoff.json");
  try {
    child.stdin.write(encodeJsonLine(init));
    const ready = await until(() => messages.find(message => message.type === "ready"));
    expect(existsSync(path)).toBe(false);
    expect(statSync(ready.socketPath).mode & 0o777).toBe(0o700);
    const unauthenticated = await new Promise<unknown>((resolve, reject) => {
      const socket = createConnection(ready.socketPath);
      socket.once("error", reject);
      socket.once("connect", () => socket.write(encodeJsonLine({ type: "status", token: "wrong-token" })));
      readJsonLines(socket, resolve, reject);
    });
    expect(unauthenticated).toEqual({ ok: false, error: "Unauthorized" });
    child.stdin.write(encodeJsonLine({ type: "commit_survive" }));
    expect(await until(() => messages.find(message => message.type === "committed"))).toEqual({ type: "committed", handoffPath: path });
    expect(readReceipt<HandoffReceipt>(path)).toMatchObject({ jobId, policy: "survive", pid: ready.pid });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    child.stdin.end();
    await delay(100);
    expect(existsSync(join(runDir, "exit.json"))).toBe(false);
    expect(() => process.kill(ready.pid, 0)).not.toThrow();
    await Bun.write(join(runDir, "done"), "");
    await closed;
    expect(readReceipt<ExitReceipt>(join(runDir, "exit.json"))).toMatchObject({ exitCode: 7, killedBy: null });
    expect(stderr).toBe("");
  } finally {
    child.stdin.end();
    await Bun.write(join(runDir, "done"), "");
    await closed;
  }
});

posix("cancelling launch before ready reaps the supervisor; cancelling observation leaves jobs alone", async () => {
  const controller = new AbortController();
  const launched = jobs.launch({ command: "sleep 30", cwd: runDir, branchId: "A", waitForMs: 0, signal: controller.signal });
  controller.abort();
  expect((await launched).initial.receipt?.killedBy).toBe("host_exit");
  const job = await jobs.launch({ command: "sleep 30", cwd: runDir, branchId: "A", waitForMs: 0 });
  const observer = new AbortController();
  const waiting = job.waitFor(5000, observer.signal);
  await delay(50);
  observer.abort();
  expect((await waiting).outcome).toBe("cancelled");
  expect(await jobs.status(job.jobId)).toMatchObject({ status: "running", reachable: true });
});

posix("aborting after writing commit_survive and before reading ACK explicitly kills the job", async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const addEventListener = signal.addEventListener.bind(signal);
  let abortListeners = 0;
  signal.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    addEventListener(type, listener, options);
    // Launch subscribes first for ready, then for ACK immediately after writing commit_survive.
    if (type === "abort" && ++abortListeners === 2) controller.abort();
  };
  try {
    const job = await jobs.launch({
      command: "sleep 30", cwd: runDir, branchId: "A", waitForMs: 0, signal: controller.signal,
      survive: true, allowUnsafeLinuxSurvive: true, killAfterMs: 2000,
    });
    expect(abortListeners).toBe(2);
    expect(job.status).toBe("killed");
    expect(readReceipt<ExitReceipt>(receiptPath(job.jobId, "exit.json"))).toMatchObject({ killedBy: "abort" });
    expect(existsSync(resolveControlEndpoint(runDir, job.jobId))).toBe(false);
  } finally {
    signal.addEventListener = addEventListener;
  }
});

posix("an unreachable stale socket is unknown until an atomic exit receipt exists", async () => {
  const jobId = "stale123";
  const socketPath = resolveControlEndpoint(runDir, jobId);
  const listener = spawn(process.execPath, ["-e", "require('node:net').createServer().listen(process.argv[1], () => console.log('ready'))", socketPath], {
    env: { BUN_BE_BUN: "1" }, stdio: "pipe",
  });
  const closed = new Promise(resolve => listener.once("close", resolve));
  try {
    await new Promise<void>((resolve, reject) => {
      listener.stdout.once("data", () => resolve());
      listener.once("error", reject);
      listener.once("close", () => reject(new Error("Socket listener exited")));
    });
  } finally {
    listener.kill("SIGKILL");
    await closed;
  }
  expect(await new Promise(resolve => createConnection(socketPath).once("error", (e: NodeJS.ErrnoException) => resolve(e.code)))).toBe("ECONNREFUSED");
  const dir = join(jobs.receiptDir, jobId);
  mkdirSync(dir);
  const metadata = { jobId, commandSummary: "Shell command", ownerBranchId: "A", startedAt: Date.now(), adoptions: [] };
  writeReceipt(receiptPath(jobId, "handoff.json"), {
    ...metadata, policy: "survive", socketPath, token: "test", committedAt: Date.now(), pid: listener.pid!, pgid: listener.pid!,
  });
  expect(jobs.scanReceipts()).toContain(jobId);
  expect(await jobs.status(jobId)).toMatchObject({ status: "unknown", reachable: false });
  await Bun.write(receiptPath(jobId, "exit.json"), JSON.stringify({ ...metadata, exitCode: 17 }));
  expect(await jobs.status(jobId)).toMatchObject({ status: "unknown", reachable: false });
  writeReceipt(receiptPath(jobId, "exit.json"), {
    ...metadata, exitCode: 17, signal: null, killedBy: null, elapsedMs: 42, finishedAt: Date.now(),
  });
  expect(await jobs.status(jobId, "A")).toMatchObject({ status: "exited", elapsedMs: 42, receipt: { exitCode: 17 } });
});

posix("cross-branch callers get safe metadata and need an audited adoption for control", async () => {
  const job = await jobs.launch({
    command: "echo private-output; sleep 30", cwd: runDir, branchId: "A", waitForMs: 0, survive: true,
    allowUnsafeLinuxSurvive: true, killAfterMs: 3000,
  });
  const recovered = new JobManager({ runDir });
  const path = receiptPath(job.jobId, "handoff.json");
  let owner = "A";
  try {
    expect(recovered.scanReceipts()).toContain(job.jobId);
    const snapshot = await recovered.status(job.jobId);
    expect(Object.keys(snapshot).sort()).toEqual(["commandSummary", "elapsedMs", "jobId", "reachable", "status"]);
    expect(snapshot).toMatchObject({ commandSummary: "Shell command", status: "running" });
    await expect(recovered.kill(job.jobId, "B")).rejects.toThrow("another branch");
    await expect(recovered.tail(job.jobId, { branchId: "B" })).rejects.toThrow("another branch");
    const adoption = await recovered.adopt(job.jobId, "B", "resumed from tree");
    owner = "B";
    expect(adoption).toMatchObject({ fromBranchId: "A", toBranchId: "B", note: "resumed from tree" });
    expect(readReceipt<HandoffReceipt>(path)).toMatchObject({ ownerBranchId: "B", adoptions: [adoption] });
    await expect(job.kill()).rejects.toThrow("another branch");
    expect(await recovered.tail(job.jobId, { branchId: "B" })).toBe("private-output\n");
    expect(await recovered.kill(job.jobId, "B")).toMatchObject({ killedBy: "requested", ownerBranchId: "B", adoptions: [adoption] });
  } finally {
    if (!existsSync(receiptPath(job.jobId, "exit.json"))) await recovered.kill(job.jobId, owner);
    await until(() => existsSync(resolveControlEndpoint(runDir, job.jobId)) ? undefined : true);
  }
});

posix("a stale manager cannot consume a wakeup after another manager adopts the job", async () => {
  const { jobId } = await jobs.launch({
    command: "while [ ! -f done ]; do sleep 0.05; done", cwd: runDir, branchId: "A", waitForMs: 0,
    survive: true, allowUnsafeLinuxSurvive: true, killAfterMs: 3000,
  });
  const peer = new JobManager({ runDir });
  await peer.adopt(jobId, "B");
  expect(jobs.listNonTerminalOwnedJobIds("A")).not.toContain(jobId);
  expect(jobs.getOwnerBranchId(jobId)).toBe("B");
  await Bun.write(join(runDir, "done"), "");
  await until(() => readReceipt<ExitReceipt>(receiptPath(jobId, "exit.json")));
  expect(jobs.tryClaimWakeup(jobId, "delivered", "A")).toBe(false);
  jobs.markWakeupConsumed(jobId, "suppressed", "A");
  expect(jobs.isJobOwnedByBranch(jobId, "A")).toBe(false);
  expect(peer.tryClaimWakeup(jobId, "hot_pending", "B")).toBe(true);
  jobs.markWakeupConsumed(jobId, "delivered", "A");
  expect(jobs.tryAcquireHotPendingWakeup(jobId, "A")).toBe(false);
  expect(jobs.tryDeliverHotWakeup(jobId, "A")).toBe(false);
  expect(peer.readWakeupState(jobId)).toBe("hot_pending");
  await peer.adopt(jobId, "C");
  expect(jobs.isJobOwnedByBranch(jobId, "B")).toBe(false);
  expect(peer.tryAcquireHotPendingWakeup(jobId, "B")).toBe(false);
  expect(peer.tryDeliverHotWakeup(jobId, "B")).toBe(false);
  expect(jobs.tryAcquireHotPendingWakeup(jobId, "child", new Set(["C"]))).toBe(true);
  expect(jobs.tryDeliverHotWakeup(jobId, "child", new Set(["C"]), false)).toBe(true);
  expect(peer.readWakeupState(jobId)).toBe("delivered");
  expect(jobs.tryDeliverHotWakeup(jobId, "child", new Set(["C"]), true)).toBe(false);
});

posix("observation reuses an unchanged live tail across polls and waits, but not callers", async () => {
  const line = "x".repeat(1024);
  const job = await jobs.launch({
    command: `printf '%s\\n' '${line}'; while [ ! -f second ]; do sleep 0.01; done; printf 'second\\n'; while [ ! -f done ]; do sleep 0.01; done; printf 'final\\n'`,
    cwd: runDir, branchId: "A", waitForMs: 0,
  });
  await until(() => job.tail().then(tail => tail === `${line}\n` ? true : undefined));
  const control = jobs["control"].bind(jobs);
  const transfers: string[] = [];
  let polls = 0;
  let publishAtPoll = 0;
  let legacy = false;
  jobs["control"] = async (...args) => {
    const [, request] = args;
    const response = await control(...args);
    if (request.type === "status" && ++polls === publishAtPoll) {
      await Bun.write(join(runDir, "second"), "");
      await until(() => readFileSync(receiptPath(job.jobId, "output.log"), "utf8").endsWith("second\n") ? true : undefined);
    }
    if (response.type === "tail") transfers.push(response.tail);
    return legacy && (response.type === "status" || response.type === "tail")
      ? { ...response, outputRevision: undefined }
      : response;
  };
  try {
    expect(await job.waitFor(250)).toMatchObject({ outcome: "pending", tail: `${line}\n` });
    expect(polls).toBeGreaterThan(1);
    expect(transfers.splice(0)).toEqual([`${line}\n`]);
    polls = 0;
    expect(await job.waitFor(250)).toMatchObject({ outcome: "pending", tail: `${line}\n` });
    expect(polls).toBeGreaterThan(1);
    expect(transfers).toEqual([]);

    polls = 0;
    publishAtPoll = 3;
    expect(await job.waitFor(400)).toMatchObject({ outcome: "pending", tail: `${line}\nsecond\n` });
    expect(polls).toBeGreaterThan(4);
    expect(transfers.splice(0)).toEqual([`${line}\nsecond\n`]);

    const sibling = await jobs.waitFor(job.jobId, 100, undefined, "B");
    expect(sibling).toMatchObject({ outcome: "pending", commandSummary: "Shell command" });
    expect(sibling).not.toHaveProperty("tail");
    expect(transfers).toEqual([]);
    const ancestors = new Set(["A"]);
    expect(await jobs.waitFor(job.jobId, 100, undefined, "descendant", ancestors))
      .toMatchObject({ outcome: "pending", tail: `${line}\nsecond\n` });
    expect(transfers.splice(0)).toEqual([`${line}\nsecond\n`]);
    expect(await jobs.waitFor(job.jobId, 100, undefined, "descendant")).not.toHaveProperty("tail");
    expect(transfers).toEqual([]);

    legacy = true;
    expect(await jobs.waitFor(job.jobId, 250, undefined, "descendant", ancestors))
      .toMatchObject({ outcome: "pending", tail: `${line}\nsecond\n` });
    expect(transfers.length).toBeGreaterThan(0);
    legacy = false;
    expect(await job.waitFor(100)).toMatchObject({ outcome: "pending", tail: `${line}\nsecond\n` });
    expect(jobs["latestWaitTail"]?.tail).toBe(`${line}\nsecond\n`);
    await Bun.write(join(runDir, "done"), "");
    expect(await job.waitFor(2000)).toMatchObject({ outcome: "finished", tail: `${line}\nsecond\nfinal\n` });
    expect(jobs["latestWaitTail"]).toBeUndefined();
    expect(await job.tail()).toBe(`${line}\nsecond\nfinal\n`);
  } finally {
    jobs["control"] = control;
  }
});

posix("a late legacy status preserves only this wait's authorized tail", async () => {
  const job = await jobs.launch({ command: "echo second; sleep 30", cwd: runDir, branchId: "A", waitForMs: 0 });
  const control = jobs["control"].bind(jobs);
  try {
    await until(() => job.tail().then(tail => tail === "second\n" ? true : undefined));
    let polls = 0, transfers = 0;
    jobs["control"] = async (...args) => {
      const response = await control(...args);
      if (response.type === "status" && ++polls >= 2) await Bun.sleep(args[2]! + 5);
      if (response.type === "tail") transfers++;
      return { ...response, outputRevision: undefined };
    };
    const wait = () => jobs.waitFor(job.jobId, 250, undefined, "descendant", new Set(["A"]));
    expect(await wait()).toMatchObject({ outcome: "pending", tail: "second\n" });
    expect(polls).toBe(2);
    expect(await wait()).not.toHaveProperty("tail");
    expect(transfers).toBe(1);
  } finally {
    jobs["control"] = control;
    await job.kill();
  }
});

posix("an in-progress wait drops its cached tail when another branch adopts the job", async () => {
  const job = await jobs.launch({ command: "printf 'before\\n'; sleep 30", cwd: runDir, branchId: "A", waitForMs: 0 });
  await until(() => job.tail().then(tail => tail || undefined));
  const control = jobs["control"].bind(jobs);
  let adopted = false;
  jobs["control"] = async (...args) => {
    const response = await control(...args);
    if (response.type === "tail" && !adopted) {
      await jobs.adopt(job.jobId, "B");
      adopted = true;
    }
    return response;
  };
  try {
    const pending = await job.waitFor(250);
    expect(adopted).toBe(true);
    expect(pending).toMatchObject({ outcome: "pending", commandSummary: "Shell command" });
    expect(pending).not.toHaveProperty("tail");
    expect(await jobs.waitFor(job.jobId, 100, undefined, "B")).toMatchObject({ outcome: "pending", tail: "before\n" });
  } finally {
    jobs["control"] = control;
  }
});

posix("hard timeout kills descendants ignoring TERM and preserves the output and receipt", async () => {
  const job = await jobs.launch({
    command: "printf 'first\\nlast\\n'; (trap '' TERM; exec sleep 30) & wait", cwd: runDir, branchId: "A",
    killAfterMs: 100, waitForMs: 2000,
  });
  expect(job.initial).toMatchObject({ outcome: "finished", status: "killed", receipt: { killedBy: "timeout" }, tail: "first\nlast\n" });
  expect(await job.tail({ lines: 1, bytes: 5 })).toBe("last\n");
});

posix("large output keeps a bounded log at physical disk wall and returns full output below JS wall", async () => {
  const fullJob = await jobs.launch({
    command: "head -c 1200000 /dev/zero; printf 'end\\n'; exit 3", cwd: runDir, branchId: "A", waitForMs: 2000,
  });
  expect(fullJob.initial).toMatchObject({ outcome: "finished", status: "exited", receipt: { exitCode: 3, truncated: false } });
  expect(await fullJob.tail({ bytes: 4 })).toBe("end\n");
  expect(statSync(receiptPath(fullJob.jobId, "output.log")).size).toBe(1200004);

  const cappedJob = await jobs.launch({
    command: "head -c 1200000 /dev/zero; printf 'end\\n'; exit 3", cwd: runDir, branchId: "A", waitForMs: 2000,
    maxJsOutputBytes: 256 * 1024, maxOutputLogBytes: 1024 * 1024,
  });
  expect(cappedJob.initial).toMatchObject({ outcome: "finished", status: "exited", receipt: { exitCode: 3, truncated: true, logWrapped: true } });
  expect(await cappedJob.tail({ bytes: 4 })).toBe("end\n");
  expect(statSync(receiptPath(cappedJob.jobId, "output.log")).size).toBeLessThanOrEqual(1024 * 1024);
});

test("survive preflight fails closed on Windows and systemd or unreadable Linux", () => {
  expect(checkSurviveSupport({ platform: "darwin" })).toEqual({ supported: true });
  expect(checkSurviveSupport({ platform: "win32", allowUnsafeLinuxSurvive: true })).toEqual({
    supported: false, reason: "Windows does not support survive: true; use attached mode",
  });
  for (const cgroupContent of [null, "", "unrecognized", "0::/user.slice/user-1.slice/session.scope", "1:name=systemd:/"]) {
    expect(checkSurviveSupport({ platform: "linux", cgroupContent })).toMatchObject({ supported: false });
    expect(checkSurviveSupport({ platform: "linux", cgroupContent, allowUnsafeLinuxSurvive: true })).toEqual({ supported: true });
  }
  expect(checkSurviveSupport({ platform: "linux", cgroupContent: "0::/docker/example" })).toEqual({ supported: true });
});

test("launch rejects nonexistent and non-directory cwd with ENOENT/ENOTDIR and requireJob attaches JOB_NOT_FOUND", async () => {
  const missingDir = join(runDir, "does-not-exist-cwd");
  await expect(
    jobs.launch({ command: "pwd", cwd: missingDir, branchId: "A", waitForMs: 2000 }),
  ).rejects.toMatchObject({ code: "ENOENT", toolName: "bash", message: expect.stringContaining(missingDir) });

  const notADir = join(runDir, "plain-file.txt");
  writeFileSync(notADir, "hello");
  await expect(
    jobs.launch({ command: "pwd", cwd: notADir, branchId: "A", waitForMs: 2000 }),
  ).rejects.toMatchObject({ code: "ENOTDIR", toolName: "bash", message: expect.stringContaining(notADir) });

  await expect(jobs.status("no-such-job-id", "A")).rejects.toMatchObject({
    code: "JOB_NOT_FOUND",
    toolName: "job",
  });
});

posix("state-machine: adopt succeeds when called during supervisor finish() teardown window", async () => {
  // Ignore SIGTERM so stopGroup() spends ~500ms waiting before SIGKILL + writing exit.json
  const job = await jobs.launch({
    command: `trap '' TERM; while true; do sleep 0.1; done`,
    cwd: runDir,
    branchId: "A",
    waitForMs: 0,
    killAfterMs: 120,
  });
  // At t=220ms, killAfterMs (120ms) has triggered finish("timeout"), so supervisor rejects live adopt with "Job is finishing"
  await delay(220);
  const adoption = await jobs.adopt(job.jobId, "B", "adopted during teardown");
  expect(adoption).toMatchObject({ fromBranchId: "A", toBranchId: "B", note: "adopted during teardown" });
  const exit = readReceipt<ExitReceipt>(receiptPath(job.jobId, "exit.json"));
  expect(exit).toMatchObject({ ownerBranchId: "B", killedBy: "timeout", adoptions: [adoption] });
});

test("sliceHead and formatMiddleTruncatedOutput preserve UTF-8 boundaries, head/tail, and log path hint", () => {
  const utf8 = Buffer.from("界界界ABC", "utf8"); // 3+3+3+3 = 12 bytes
  expect(sliceHead(utf8, 1)).toBe("");
  expect(sliceHead(utf8, 2)).toBe("");
  expect(sliceHead(utf8, 3)).toBe("界");
  expect(sliceHead(utf8, 5)).toBe("界");
  expect(sliceHead(utf8, 10)).toBe("界界界A");

  const headBuf = Buffer.from("HEAD_LINE_1\n" + "h".repeat(120) + "\nHEAD_LINE_2\n", "utf8");
  const tailBuf = Buffer.from("TAIL_LINE_1\n" + "t".repeat(120) + "\nTAIL_FINAL\n", "utf8");
  const fullHint = formatMiddleTruncatedOutput(headBuf, tailBuf, {
    totalBytes: 200_000,
    maxBytes: 300,
    outputLogPath: "/tmp/job/output.log",
    logWrapped: false,
  });
  expect(Buffer.byteLength(fullHint, "utf8")).toBeLessThanOrEqual(300);
  expect(fullHint).toContain("HEAD_LINE_1");
  expect(fullHint).toContain("TAIL_FINAL");
  expect(fullHint).toContain("full log (200000 bytes): /tmp/job/output.log");

  const wrappedHint = formatMiddleTruncatedOutput(headBuf, tailBuf, {
    totalBytes: 2_000_000,
    maxBytes: 300,
    outputLogPath: "/tmp/job/output.log",
    logWrapped: true,
  });
  expect(Buffer.byteLength(wrappedHint, "utf8")).toBeLessThanOrEqual(300);
  expect(wrappedHint).toContain("HEAD_LINE_1");
  expect(wrappedHint).toContain("TAIL_FINAL");
  expect(wrappedHint).toContain("output exceeded 64 MiB log cap");

  // Invalid-byte stream stays bounded and avoids O(N^2) in both sliceHead and sliceTail (A5/B7)
  const invalid = Buffer.alloc(64 * 1024, 0xff);
  const t0 = performance.now();
  const slicedInvalidHead = sliceHead(invalid, 16 * 1024);
  const slicedInvalidTail = sliceTail(invalid, { bytes: 32 * 1024 });
  const invalidElapsedMs = performance.now() - t0;
  expect(Buffer.byteLength(slicedInvalidHead, "utf8")).toBeLessThanOrEqual(16 * 1024);
  expect(Buffer.byteLength(slicedInvalidTail, "utf8")).toBeLessThanOrEqual(32 * 1024);
  expect(invalidElapsedMs).toBeLessThan(200);

  // Non-truncated input never duplicates head and tail
  const small = Buffer.from("only-once\n", "utf8");
  expect(formatMiddleTruncatedOutput(small, small, { totalBytes: small.length, maxBytes: 1024 })).toBe("only-once\n");
});

posix("full output below 16 MiB enters JS untruncated; physical JS wall & disk wall middle-truncate with head+tail and outputLogPath", async () => {
  // 0. ~500 KiB output with default 16 MiB JS wall: returned untruncated with middle content intact
  const fullMid = await jobs.launch({
    command: `python3 -c 'import sys; sys.stdout.write("MID_HEAD_MARKER\\n"); sys.stdout.write("M"*250000 + "\\nMID_CENTER_SECRET\\n" + "N"*250000 + "\\n"); sys.stdout.write("MID_TAIL_MARKER\\n")'`,
    cwd: runDir,
    branchId: "A",
    waitForMs: 5000,
  });
  expect(fullMid.initial.outcome).toBe("finished");
  expect(fullMid.initial.receipt?.truncated).toBe(false);
  expect(fullMid.initial.output).toContain("MID_HEAD_MARKER");
  expect(fullMid.initial.output).toContain("MID_CENTER_SECRET");
  expect(fullMid.initial.output).toContain("MID_TAIL_MARKER");

  // 1. Over physical JS wall (tested with 256 KiB override) and below disk wall (1 MiB): middle-truncated with full disk log
  const midJob = await jobs.launch({
    command: `python3 -c 'import sys; sys.stdout.write("MID_HEAD_MARKER\\n"); sys.stdout.write("M"*250000 + "\\nMID_CENTER_SECRET\\n" + "N"*250000 + "\\n"); sys.stdout.write("MID_TAIL_MARKER\\n")'`,
    cwd: runDir,
    branchId: "A",
    waitForMs: 5000,
    maxJsOutputBytes: 256 * 1024,
    maxOutputLogBytes: 1024 * 1024,
  });
  expect(midJob.initial.outcome).toBe("finished");
  expect(midJob.initial.receipt?.truncated).toBe(true);
  expect(midJob.initial.receipt?.logWrapped).toBeUndefined();
  expect(midJob.initial.outputLogPath).toBe(receiptPath(midJob.jobId, "output.log"));
  expect(Buffer.byteLength(midJob.initial.output ?? "", "utf8")).toBeLessThanOrEqual(MAX_TAIL_BYTES);
  expect(midJob.initial.output).toContain("MID_HEAD_MARKER");
  expect(midJob.initial.output).toContain("MID_TAIL_MARKER");
  expect(midJob.initial.output).toContain("full log");
  expect(midJob.initial.output).toContain(midJob.initial.outputLogPath!);
  expect(midJob.initial.output).not.toContain("MID_CENTER_SECRET");
  expect(readFileSync(midJob.initial.outputLogPath!, "utf8")).toContain("MID_CENTER_SECRET");
  expect(await midJob.tail({ lines: 2 })).toContain("MID_TAIL_MARKER");
  expect(await midJob.tail({ lines: 2 })).not.toContain("MID_HEAD_MARKER");
  const foreignWait = await jobs.waitFor(midJob.jobId, 200, undefined, "B");
  expect(foreignWait.outputLogPath).toBeUndefined();
  expect(foreignWait.output).toBeUndefined();

  // 2. Over disk wall (tested with 1 MiB override): output.log rolls, head.log preserves head marker
  const bigJob = await jobs.launch({
    command: `python3 -c 'import sys; sys.stdout.write("BIG_HEAD_MARKER\\n"); sys.stdout.write(("x"*1023 + "\\n") * 1200); sys.stdout.write("BIG_TAIL_MARKER\\n")'`,
    cwd: runDir,
    branchId: "A",
    waitForMs: 5000,
    maxJsOutputBytes: 256 * 1024,
    maxOutputLogBytes: 1024 * 1024,
  });
  expect(bigJob.initial.outcome).toBe("finished");
  expect(bigJob.initial.receipt?.truncated).toBe(true);
  expect(bigJob.initial.receipt?.logWrapped).toBe(true);
  expect(statSync(receiptPath(bigJob.jobId, "output.log")).size).toBeLessThanOrEqual(1024 * 1024);
  expect(existsSync(receiptPath(bigJob.jobId, "head.log"))).toBe(true);
  expect(Buffer.byteLength(bigJob.initial.output ?? "", "utf8")).toBeLessThanOrEqual(MAX_TAIL_BYTES);
  expect(bigJob.initial.output).toContain("BIG_HEAD_MARKER");
  expect(bigJob.initial.output).toContain("BIG_TAIL_MARKER");
  expect(bigJob.initial.output).toContain("output exceeded 1 MiB log cap, rolled tail log:");
});

posix("getOutputLogPath refreshes live ownerBranchId after adopt by another manager (B11)", async () => {
  const job = await jobs.launch({
    command: "echo live-adopt; sleep 30",
    cwd: runDir,
    branchId: "A",
    waitForMs: 0,
    survive: true,
  });
  const peer = new JobManager({ runDir });
  try {
    await peer.adopt(job.jobId, "B", "transfer ownership");
    expect(await peer.getOutputLogPath(job.jobId, "B")).toBe(receiptPath(job.jobId, "output.log"));
    expect(await jobs.getOutputLogPath(job.jobId, "B")).toBe(receiptPath(job.jobId, "output.log"));
    expect(await jobs.getOutputLogPath(job.jobId, "A")).toBeUndefined();
  } finally {
    await peer.kill(job.jobId, "B").catch(() => {});
  }
});

posix("long runDir falls back to a short /tmp control socket path under 100 bytes and runs jobs", async () => {
  const deepRunDir = join(runDir, "a".repeat(35), "b".repeat(35), "c".repeat(35));
  mkdirSync(deepRunDir, { recursive: true });
  const sock = resolveControlEndpoint(deepRunDir, "deadbeef");
  expect(Buffer.byteLength(sock)).toBeLessThan(100);
  expect(sock.startsWith("/tmp/pi-cm-")).toBe(true);

  const deepMgr = new JobManager({ runDir: deepRunDir });
  try {
    const job = await deepMgr.launch({ command: "printf 'deep-ok\\n'", cwd: runDir, branchId: "A", waitForMs: 3000 });
    expect(job.initial).toMatchObject({ outcome: "finished", status: "exited", receipt: { exitCode: 0 }, tail: "deep-ok\n" });
  } finally {
    await deepMgr.disposeAllAttached();
  }
});

posix("branch ownership rejections attach structured JOB_WRONG_BRANCH code and toolName for both live and exited jobs", async () => {
  const live = await jobs.launch({
    command: "sleep 30",
    cwd: runDir,
    branchId: "A",
    waitForMs: 0,
  });
  try {
    let tailErr: any;
    try {
      await jobs.tail(live.jobId, { branchId: "B" });
    } catch (err) {
      tailErr = err;
    }
    expect(tailErr?.message).toBe("Job belongs to another branch");
    expect(tailErr?.code).toBe("JOB_WRONG_BRANCH");
    expect(tailErr?.toolName).toBe("job");

    let killErr: any;
    try {
      await jobs.kill(live.jobId, "B");
    } catch (err) {
      killErr = err;
    }
    expect(killErr?.message).toBe("Job belongs to another branch");
    expect(killErr?.code).toBe("JOB_WRONG_BRANCH");
    expect(killErr?.toolName).toBe("job");
  } finally {
    await jobs.kill(live.jobId, "A").catch(() => {});
  }

  const done = await jobs.launch({
    command: "printf 'done\\n'",
    cwd: runDir,
    branchId: "A",
    waitForMs: 3000,
  });
  let exitedTailErr: any;
  try {
    await jobs.tail(done.jobId, { branchId: "B" });
  } catch (err) {
    exitedTailErr = err;
  }
  expect(exitedTailErr?.code).toBe("JOB_WRONG_BRANCH");
  expect(exitedTailErr?.toolName).toBe("job");

  let exitedKillErr: any;
  try {
    await jobs.kill(done.jobId, "B");
  } catch (err) {
    exitedKillErr = err;
  }
  expect(exitedKillErr?.code).toBe("JOB_WRONG_BRANCH");
  expect(exitedKillErr?.toolName).toBe("job");
});

test("collapseCarriageReturns collapses progress bars while preserving CRLF, standalone CR, and binary output", () => {
  expect(collapseCarriageReturns("plain\nlines\n")).toBe("plain\nlines\n");
  expect(collapseCarriageReturns("win\r\nlines\r\n")).toBe("win\r\nlines\r\n");
  expect(collapseCarriageReturns("10%\r50%\r100%\n")).toBe("100%\n");
  expect(collapseCarriageReturns("10%\r50%\r100%\r\n")).toBe("100%\r\n");
  expect(collapseCarriageReturns("10%\r50%\r100%\r")).toBe("100%");
  expect(collapseCarriageReturns("\rDone")).toBe("Done");
  expect(collapseCarriageReturns("head\n10%\r50%\r100%\ntail\r\n")).toBe("head\n100%\ntail\r\n");
  const sparse = "ok 中\n".repeat(16_000);
  expect(collapseCarriageReturns(`before\r\n0\r1\n${sparse}2\r3\r\n${sparse}`))
    .toBe(`before\r\n1\n${sparse}3\r\n${sparse}`);
  // Standalone CR-only lines (no overwritten text) and binary output stay untouched
  expect(collapseCarriageReturns("xxx\n\r")).toBe("xxx\n\r");
  expect(collapseCarriageReturns("xxx\n\r\r\n")).toBe("xxx\n\r\r\n");
  expect(collapseCarriageReturns("bin\x0010%\r100%")).toBe("bin\x0010%\r100%");
  // Middle truncation collapses progress bars in both head and tail
  const head = Buffer.from("hdr1\rHDR_FINAL\n" + "H".repeat(200) + "\n", "utf8");
  const tail = Buffer.from("T".repeat(200) + "\n10%\r50%\rTAIL_FINAL\n", "utf8");
  const middle = formatMiddleTruncatedOutput(head, tail, { totalBytes: 500_000, maxBytes: 300 });
  expect(middle).toContain("HDR_FINAL");
  expect(middle).not.toContain("hdr1");
  expect(middle).toContain("TAIL_FINAL");
  expect(middle).not.toContain("10%");
});

posix("shell progress bars collapse in output and live tail while keeping raw output.log intact", async () => {
  const finished = await jobs.launch({
    command: `python3 -c 'import sys; sys.stdout.write("start\\n" + "".join(f"dl {i}%\\r" for i in range(1, 101)) + "\\nerror: real cause\\n")'`,
    cwd: runDir,
    branchId: "A",
    waitForMs: 5000,
  });
  expect(finished.initial.outcome).toBe("finished");
  expect(finished.initial.output).toBe("start\ndl 100%\r\nerror: real cause\n");
  expect(finished.initial.tail).toBe("start\ndl 100%\r\nerror: real cause\n");
  // Disk output.log preserves raw bytes untouched
  const rawDisk = readFileSync(finished.initial.outputLogPath!, "utf8");
  expect(rawDisk).toContain("dl 1%\rdl 2%\r");

  const running = await jobs.launch({
    command: `python3 -u -c 'import sys, time; [sys.stdout.write(f"step {i}%\\r") or sys.stdout.flush() for i in range(1, 21)]; time.sleep(0.8); print("done")'`,
    cwd: runDir,
    branchId: "A",
    waitForMs: 300,
  });
  expect(running.initial.outcome).toBe("pending");
  const liveTail = await running.tail();
  expect(liveTail).not.toContain("step 1%");
  expect(liveTail).toContain("step 20%");
  const done = await running.waitFor(5000);
  expect(done.outcome).toBe("finished");
  expect(done.output).toContain("done");
});

test("direct argv execution (shell: false) preserves metacharacters and surfaces ENOENT promptly", async () => {
  const handle = await jobs.launch({
    command: "",
    argv: [
      "python3",
      "-c",
      "import sys; print('|'.join(sys.argv[1:]))",
      "$HOME",
      "$(whoami)",
      "`id`",
      "a'b\"c",
      "line1\nline2",
      "*",
    ],
    cwd: runDir,
    branchId: "A",
    waitForMs: 5000,
  });
  expect(handle.initial.outcome).toBe("finished");
  expect(handle.initial.receipt?.exitCode).toBe(0);
  expect(handle.initial.output).toBe("$HOME|$(whoami)|`id`|a'b\"c|line1\nline2|*\n");

  const missing = await jobs.launch({
    command: "__pcm_missing_binary_xyz_999__",
    argv: ["__pcm_missing_binary_xyz_999__", "--flag"],
    cwd: runDir,
    branchId: "A",
    waitForMs: 5000,
  });
  expect(missing.initial.outcome).toBe("finished");
  expect(missing.initial.status).toBe("killed");
  expect(missing.initial.receipt?.killedBy).toBe("supervisor_error");
  expect(missing.initial.output).toMatch(/ENOENT|not found/i);
});

test("stdin pipes UTF-8 payloads (empty, multiline, 256 KiB delayed read) and removes stdin.data", async () => {
  const payload = "line1 'single' \"double\" $HOME \\n\n第二行 🚀\n";
  const h1 = await jobs.launch({
    command: "cat",
    stdin: payload,
    cwd: runDir,
    branchId: "A",
    waitForMs: 5000,
  });
  expect(h1.initial.outcome).toBe("finished");
  expect(h1.initial.receipt?.exitCode).toBe(0);
  expect(h1.initial.output).toBe(payload);
  expect(existsSync(receiptPath(h1.jobId, "stdin.data"))).toBe(false);

  // Delayed consumer reading 256 KiB proves child inherited fd even after supervisor closes/unlinks it
  const bigPayload = "x".repeat(256 * 1024);
  const hBig = await jobs.launch({
    command: "sleep 0.1; wc -c",
    stdin: bigPayload,
    cwd: runDir,
    branchId: "A",
    waitForMs: 5000,
  });
  expect(hBig.initial.outcome).toBe("finished");
  expect(hBig.initial.receipt?.exitCode).toBe(0);
  expect(Number(hBig.initial.output?.trim())).toBe(256 * 1024);
  expect(existsSync(receiptPath(hBig.jobId, "stdin.data"))).toBe(false);

  // Empty stdin gives immediate EOF
  const hEmpty = await jobs.launch({
    command: "wc -c",
    stdin: "",
    cwd: runDir,
    branchId: "A",
    waitForMs: 5000,
  });
  expect(hEmpty.initial.outcome).toBe("finished");
  expect(Number(hEmpty.initial.output?.trim())).toBe(0);
  expect(existsSync(receiptPath(hEmpty.jobId, "stdin.data"))).toBe(false);

  // Invalid argv / oversized stdin rejected before creating receipt dir
  await expect(jobs.launch({ command: "", argv: [], cwd: runDir, branchId: "A" })).rejects.toThrow(/non-empty/);
  await expect(jobs.launch({ command: "", argv: ["echo", "a\0b"], cwd: runDir, branchId: "A" })).rejects.toThrow(/NUL/);
});

test("JobManager.launch cleans up stdin.data if runtime resolution fails before spawn (SC1)", async () => {
  const prevRuntime = process.env.PI_CODEMODE_RUNTIME;
  process.env.PI_CODEMODE_RUNTIME = "missing-bveg-runtime-binary";
  try {
    await expect(
      jobs.launch({ command: "cat", stdin: "secret-stdin-payload", cwd: runDir, branchId: "A" }),
    ).rejects.toThrow(/PI_CODEMODE_RUNTIME|not found|executable/i);
  } finally {
    if (prevRuntime === undefined) delete process.env.PI_CODEMODE_RUNTIME;
    else process.env.PI_CODEMODE_RUNTIME = prevRuntime;
  }
  const leftover = readdirSync(jobs.receiptDir).filter((d) => existsSync(join(jobs.receiptDir, d, "stdin.data")));
  expect(leftover).toEqual([]);

  const h = await jobs.launch({ command: "cat", stdin: "secret-stdin-payload", cwd: runDir, branchId: "A", waitForMs: 5000 });
  expect(h.initial.outcome).toBe("finished");
  expect(h.initial.output).toBe("secret-stdin-payload");
  expect(existsSync(receiptPath(h.jobId, "stdin.data"))).toBe(false);
});

test("JobManager.launch redacts full multi-word sensitive argv values in commandSummary and exit.json (SC2)", async () => {
  const h1 = await jobs.launch({
    command: "/usr/bin/true '--password=demo secret-77'",
    argv: ["/usr/bin/true", "--password=demo secret-77"],
    cwd: runDir,
    branchId: "A",
    quiet: true,
    waitForMs: 5000,
  });
  const exitJson1 = readFileSync(receiptPath(h1.jobId, "exit.json"), "utf8");
  expect(h1.initial.commandSummary).not.toContain("secret-77");
  expect(h1.initial.commandSummary).not.toContain("demo");
  expect(exitJson1).not.toContain("secret-77");
  expect(exitJson1).not.toContain("demo");

  const h2 = await jobs.launch({
    command: "/usr/bin/true '--password=demo '\''s'\'' 77'",
    argv: ["/usr/bin/true", "--password=demo 's' 77"],
    cwd: runDir,
    branchId: "A",
    quiet: true,
    waitForMs: 5000,
  });
  const exitJson2 = readFileSync(receiptPath(h2.jobId, "exit.json"), "utf8");
  expect(h2.initial.commandSummary).not.toContain("demo");
  expect(h2.initial.commandSummary).not.toContain("77");
  expect(exitJson2).not.toContain("demo");
  expect(exitJson2).not.toContain("77");
});

test("JobManager.launch redacts plain-shell secret starting with [REDACTED] without leaking suffix (R2 A2)", async () => {
  const h = await jobs.launch({
    command: "true password=[REDACTED]'suffix' --keep",
    cwd: runDir,
    branchId: "A",
    quiet: true,
    waitForMs: 5000,
  });
  const exitJson = readFileSync(receiptPath(h.jobId, "exit.json"), "utf8");
  expect(h.initial.commandSummary).toBe("true password=[REDACTED] --keep");
  expect(h.initial.commandSummary).not.toContain("suffix");
  expect(exitJson).not.toContain("suffix");
});
