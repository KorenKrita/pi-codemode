import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolvePackageFile } from "../resolve-package-file.ts";
import {
  checkSurviveSupport, DEFAULT_WAIT_FOR_MS, encodeJsonLine, MAX_TAIL_BYTES, readJsonLines, resolveControlEndpoint,
  sliceTail, validateKillAfterMs, type Adoption, type ControlRequest, type ControlResponse, type ExitReceipt,
  type HandoffReceipt, type JobMetadata, type JobStatus, type ReadyMessage, type SupervisorInit, type SupervisorMessage,
  type TailOptions,
} from "./protocol.ts";

export interface JobManagerOptions {
  runDir?: string;
  receiptDir?: string;
}

export interface LaunchOptions {
  command: string;
  cwd: string;
  env?: Record<string, string>;
  branchId: string;
  killAfterMs?: number;
  waitForMs?: number;
  survive?: boolean;
  signal?: AbortSignal;
  allowUnsafeLinuxSurvive?: boolean;
}

export interface JobSnapshot {
  jobId: string;
  commandSummary: string;
  status: JobStatus;
  elapsedMs: number;
  reachable: boolean;
}

export type WaitResult = { outcome: "finished" | "pending" | "cancelled" } & JobSnapshot & {
  receipt?: ExitReceipt;
  tail?: string;
};

type ControlCommand = ControlRequest extends infer R ? R extends ControlRequest ? Omit<R, "token"> : never : never;

interface Entry extends JobMetadata {
  receiptDir: string;
  ready?: ReadyMessage;
  token?: string;
  child?: ChildProcessWithoutNullStreams;
  closed?: Promise<void>;
  launchSettled?: Promise<void>;
  launching?: boolean;
  survived?: boolean;
}

class ControlUnavailable extends Error {}

function readReceipt<T extends HandoffReceipt | ExitReceipt>(path: string, jobId: string): T | undefined {
  try {
    const receipt = JSON.parse(readFileSync(path, "utf8")) as T;
    if (!receipt || receipt.jobId !== jobId || typeof receipt.ownerBranchId !== "string" ||
      typeof receipt.commandSummary !== "string" || !Number.isFinite(receipt.startedAt)) return undefined;
    if ("exitCode" in receipt) {
      if ((receipt.exitCode !== null && !Number.isInteger(receipt.exitCode)) ||
        !Number.isFinite(receipt.finishedAt) || !Number.isFinite(receipt.elapsedMs)) return undefined;
    } else if (!("policy" in receipt) || receipt.policy !== "survive" ||
      typeof receipt.token !== "string" || typeof receipt.socketPath !== "string") return undefined;
    if (path.endsWith("exit.json") !== ("exitCode" in receipt)) return undefined;
    return receipt;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      resolve(undefined);
    };
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class JobHandle {
  constructor(
    private readonly manager: JobManager,
    readonly jobId: string,
    private readonly branchId: string,
    readonly detached: boolean,
    readonly initial: WaitResult,
  ) {}

  get status() { return this.initial.status; }
  tail(opts?: TailOptions) { return this.manager.tail(this.jobId, { ...opts, branchId: this.branchId }); }
  waitFor(ms: number, signal?: AbortSignal) { return this.manager.waitFor(this.jobId, ms, signal, this.branchId); }
  kill() { return this.manager.kill(this.jobId, this.branchId); }
}

export class JobManager {
  readonly runDir: string;
  readonly receiptDir: string;
  private readonly jobs = new Map<string, Entry>();

  constructor(opts: JobManagerOptions = {}) {
    this.runDir = resolve(opts.runDir ?? join(homedir(), ".pi", "agent", "cm", "run"));
    this.receiptDir = resolve(opts.receiptDir ?? join(this.runDir, "receipts"));
    for (const dir of [this.runDir, this.receiptDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") chmodSync(dir, 0o700);
    }
    this.scanReceipts();
  }

  scanReceipts(): string[] {
    for (const dir of readdirSync(this.receiptDir, { withFileTypes: true })) {
      if (dir.isDirectory()) this.lookup(dir.name);
    }
    return [...this.jobs.keys()];
  }

  private lookup(jobId: string): Entry | undefined {
    if (!/^[a-zA-Z0-9_-]+$/.test(jobId)) return undefined;
    const known = this.jobs.get(jobId);
    if (known) return known;
    const receiptDir = join(this.receiptDir, jobId);
    const exit = readReceipt<ExitReceipt>(join(receiptDir, "exit.json"), jobId);
    const handoff = readReceipt<HandoffReceipt>(join(receiptDir, "handoff.json"), jobId);
    const metadata = exit ?? handoff;
    if (!metadata) return undefined;
    const { startedAt, ownerBranchId, commandSummary } = metadata;
    const entry: Entry = { jobId, startedAt, ownerBranchId, commandSummary, receiptDir, token: handoff?.token };
    if (handoff) entry.ready = { type: "ready", jobId, pid: handoff.pid, pgid: handoff.pgid, socketPath: handoff.socketPath };
    this.jobs.set(jobId, entry);
    return entry;
  }

  private requireJob(jobId: string): Entry {
    const entry = this.lookup(jobId);
    if (!entry) throw new Error(`Unknown job: ${jobId}`);
    return entry;
  }

  private exit(entry: Entry) {
    return readReceipt<ExitReceipt>(join(entry.receiptDir, "exit.json"), entry.jobId);
  }

  private snapshot(entry: Entry, status: JobStatus, reachable: boolean, elapsedMs = Math.max(0, Date.now() - entry.startedAt)): JobSnapshot {
    return { jobId: entry.jobId, commandSummary: entry.commandSummary, status, reachable, elapsedMs };
  }

  private terminal(entry: Entry, receipt: ExitReceipt) {
    return this.snapshot(entry, receipt.killedBy ? "killed" : "exited", false, receipt.elapsedMs);
  }

  private control(entry: Entry, command: ControlCommand, timeoutMs = 2000, signal?: AbortSignal): Promise<Extract<ControlResponse, { ok: true }>> {
    const { ready, token } = entry;
    if (!ready || !token) return Promise.reject(new ControlUnavailable("Job control is unreachable"));
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new ControlUnavailable("Job control cancelled"));
      const socket = createConnection(ready.socketPath);
      const fail = (message: string) => {
        socket.destroy();
        reject(new ControlUnavailable(message));
      };
      const abort = () => fail("Job control cancelled");
      const timer = setTimeout(() => fail("Job control timed out"), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      socket.once("close", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        fail("Job control closed without a response");
      });
      socket.once("error", error => fail(error.message));
      socket.once("connect", () => socket.write(encodeJsonLine({ ...command, token })));
      readJsonLines(socket, value => {
        const response = value as ControlResponse;
        if (response.ok) resolve(response);
        else reject(new Error(response.error));
        socket.destroy();
      }, error => fail(error.message));
    });
  }

  async launch(opts: LaunchOptions): Promise<JobHandle> {
    const killAfterMs = validateKillAfterMs(opts.killAfterMs);
    const waitForMs = opts.waitForMs ?? DEFAULT_WAIT_FOR_MS;
    this.validateWait(waitForMs);
    if (opts.survive) {
      const support = checkSurviveSupport({ platform: process.platform, allowUnsafeLinuxSurvive: opts.allowUnsafeLinuxSurvive });
      if (!support.supported) throw new Error(support.reason);
    }
    const jobId = randomBytes(4).toString("hex");
    const receiptDir = join(this.receiptDir, jobId);
    const entry: Entry = {
      jobId, commandSummary: "Shell command", ownerBranchId: opts.branchId, startedAt: Date.now(), receiptDir,
    };
    const handle = (initial: WaitResult) => new JobHandle(this, jobId, opts.branchId, Boolean(entry.survived), initial);
    if (opts.signal?.aborted) return handle({ outcome: "finished", ...this.snapshot(entry, "killed", false) });
    resolveControlEndpoint(this.runDir, jobId);
    mkdirSync(receiptDir, { mode: 0o700 });
    const token = randomBytes(32).toString("hex");
    const init: SupervisorInit = {
      jobId, commandSummary: entry.commandSummary, ownerBranchId: opts.branchId, startedAt: entry.startedAt,
      command: opts.command, cwd: opts.cwd, env: { ...process.env, ...opts.env } as Record<string, string>, token,
      killAfterMs, runDir: this.runDir, receiptDir, outputLogPath: join(receiptDir, "output.log"),
      requestSurvive: opts.survive === true, allowUnsafeLinuxSurvive: opts.allowUnsafeLinuxSurvive,
    };
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|ComSpec|PATH|TEMP|TMP|WINDIR)$/i.test(key)));
    const child = spawn(process.execPath, [resolvePackageFile("./supervisor.ts", import.meta.url, "src/jobs/supervisor.ts")], {
      detached: true, env: { ...env, BUN_BE_BUN: "1" }, stdio: ["pipe", "pipe", "pipe"],
    });
    let diagnostic = "";
    child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
    child.stdin.on("error", () => {});
    child.once("error", error => { diagnostic = error.message; });
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    const launchSettled = Promise.withResolvers<void>();
    Object.assign(entry, { child, closed, token, launching: true, launchSettled: launchSettled.promise });
    void closed.then(() => { entry.child = undefined; });
    this.jobs.set(jobId, entry);
    const ready = Promise.withResolvers<ReadyMessage>();
    const committed = Promise.withResolvers<void>();
    readJsonLines(child.stdout, value => {
      const msg = value as SupervisorMessage;
      if (msg.type === "ready") {
        entry.ready = msg;
        ready.resolve(msg);
      } else if (msg.type === "committed") committed.resolve();
    }, error => {
      diagnostic = error.message;
      child.stdin.end();
    });
    child.stdin.write(encodeJsonLine(init));

    const terminalHandle = () => {
      const receipt = this.exit(entry);
      if (receipt) return handle({ outcome: "finished", ...this.terminal(entry, receipt), receipt });
      throw new Error(`Supervisor closed without an exit receipt${diagnostic ? `: ${diagnostic.trim()}` : ""}`);
    };
    const cancel = async (duringCommit: boolean) => {
      try {
        if (duringCommit) await this.control(entry, { type: "kill", branchId: opts.branchId, reason: "abort" });
      } catch (error) {
        if (!this.exit(entry)) throw error;
      } finally {
        child.stdin.end();
      }
      await closed;
      return terminalHandle();
    };

    try {
      const startup = await abortable(Promise.race([ready.promise, closed]), opts.signal);
      if (opts.signal?.aborted) return await cancel(false);
      if (!startup) return terminalHandle();
      if (opts.survive) {
        child.stdin.write(encodeJsonLine({ type: "commit_survive" }));
        const ack = await abortable(Promise.race([committed.promise.then(() => true), closed.then(() => false)]), opts.signal);
        if (opts.signal?.aborted) return await cancel(true);
        if (!ack) return terminalHandle();
        entry.survived = true;
        child.stdin.end();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
    } finally {
      entry.launching = false;
      launchSettled.resolve();
    }
    if (this.exit(entry)) return terminalHandle();
    if (waitForMs === 0) return handle({ outcome: "pending", ...this.snapshot(entry, "running", true) });
    const observed = await this.waitFor(jobId, waitForMs, opts.signal, opts.branchId);
    return handle(observed);
  }

  async status(jobId: string, branchId?: string): Promise<JobSnapshot & { receipt?: ExitReceipt }> {
    const entry = this.requireJob(jobId);
    const exit = this.exit(entry);
    const terminal = (receipt: ExitReceipt) => ({
      ...this.terminal(entry, receipt), ...(branchId === receipt.ownerBranchId ? { receipt } : {}),
    });
    if (exit) return terminal(exit);
    if (entry.launching && !entry.ready) return this.snapshot(entry, "starting", false);
    try {
      const response = await this.control(entry, { type: "status" });
      if (response.type === "status") return this.snapshot(entry, response.status, true, response.elapsedMs);
    } catch (error) {
      if (!(error instanceof ControlUnavailable)) throw error;
    }
    const racedExit = this.exit(entry);
    return racedExit ? terminal(racedExit) : this.snapshot(entry, "unknown", false);
  }

  async tail(jobId: string, opts?: TailOptions & { branchId?: string }): Promise<string> {
    const entry = this.requireJob(jobId);
    if (opts?.branchId === undefined) throw new Error("Branch ID required to read job output");
    const branchId = opts.branchId;
    const terminalTail = (receipt: ExitReceipt) => {
      if (receipt.ownerBranchId !== branchId) throw new Error("Job belongs to another branch");
      const path = join(entry.receiptDir, "output.log");
      const fd = openSync(path, "r");
      try {
        const size = fstatSync(fd).size;
        const bytes = Buffer.alloc(Math.min(size, MAX_TAIL_BYTES));
        const count = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
        return sliceTail(bytes.subarray(0, count), opts);
      } finally {
        closeSync(fd);
      }
    };
    const exit = this.exit(entry);
    if (exit) return terminalTail(exit);
    try {
      const response = await this.control(entry, { type: "tail", branchId, lines: opts.lines, bytes: opts.bytes });
      if (response.type === "tail") return response.tail;
    } catch (error) {
      const racedExit = this.exit(entry);
      if (error instanceof ControlUnavailable && racedExit) return terminalTail(racedExit);
      throw error;
    }
    throw new Error("Unexpected tail response");
  }

  private validateWait(ms: number) {
    if (!Number.isInteger(ms) || ms < 0 || ms > 2_147_483_647) throw new RangeError("Invalid waitForMs");
  }

  async waitFor(jobId: string, ms: number, signal?: AbortSignal, branchId?: string): Promise<WaitResult> {
    this.validateWait(ms);
    const entry = this.requireJob(jobId);
    const deadline = performance.now() + ms;
    let snapshot: JobSnapshot & { tail?: string } = this.snapshot(entry, "unknown", false);
    for (;;) {
      if (signal?.aborted) return { outcome: "cancelled", ...snapshot };
      const exit = this.exit(entry);
      if (exit) {
        const owned = branchId === exit.ownerBranchId;
        const tail = owned ? await this.tail(jobId, { branchId }).catch(() => undefined) : undefined;
        return { outcome: "finished", ...this.terminal(entry, exit), ...(owned ? { receipt: exit, tail } : {}) };
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) return { outcome: "pending", ...snapshot };
      try {
        const response = await this.control(entry, { type: "status" }, Math.min(2000, remaining), signal);
        if (response.type === "status") {
          snapshot = this.snapshot(entry, response.status, true, response.elapsedMs);
          const tailBudget = deadline - performance.now();
          if (branchId !== undefined && branchId === response.ownerBranchId && tailBudget > 0) {
            // The supervisor rechecks ownership in case an adoption raced the status read.
            const output = await this.control(entry, { type: "tail", branchId }, Math.min(2000, tailBudget), signal)
              .catch(() => undefined);
            if (output?.type === "tail") snapshot.tail = output.tail;
          }
        }
      } catch (error) {
        if (!(error instanceof ControlUnavailable)) throw error;
        if (signal?.aborted) return { outcome: "cancelled", ...snapshot };
        if (this.exit(entry)) continue;
        snapshot = this.snapshot(entry, "unknown", false);
      }
      const left = deadline - performance.now();
      if (left <= 0) continue;
      try {
        await delay(Math.min(left, 50), undefined, { signal });
      } catch (error) {
        if (!signal?.aborted) throw error;
      }
    }
  }

  async kill(jobId: string, branchId: string): Promise<ExitReceipt> {
    const entry = this.requireJob(jobId);
    const response = await this.control(entry, { type: "kill", branchId });
    if (response.type !== "kill") throw new Error("Unexpected kill response");
    return response.receipt;
  }

  async adopt(jobId: string, newBranchId: string, auditNote?: string): Promise<Adoption> {
    const entry = this.requireJob(jobId);
    if (entry.launching) throw new Error("Job handoff is in progress");
    const response = await this.control(entry, { type: "adopt", newBranchId, auditNote });
    if (response.type !== "adopt") throw new Error("Unexpected adoption response");
    return response.adoption;
  }

  async disposeAllAttached(): Promise<void> {
    const attached = [...this.jobs.values()].filter(entry => entry.child && !entry.survived);
    for (const entry of attached) entry.child!.stdin.end();
    await Promise.all(attached.map(async entry => {
      // A commit already queued on stdin may still ACK before the supervisor handles EOF.
      await entry.launchSettled;
      if (!entry.survived) await entry.closed;
    }));
  }
}
