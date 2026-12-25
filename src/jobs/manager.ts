import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolvePackageFile } from "../resolve-package-file.ts";
import { isLikelyShimPath, resolveChildRuntime } from "../resolve-runtime.ts";
import {
  checkSurviveSupport, collapseCarriageReturns, DEFAULT_WAIT_FOR_MS, encodeJsonLine, formatArgvCommand, formatMiddleTruncatedOutput, HEAD_CAPTURE_BYTES,
  MAX_JS_OUTPUT_BYTES, MAX_OUTPUT_LOG_BYTES, MAX_STDIN_BYTES, MAX_TAIL_BYTES, readJsonLines, readWakeupMarkerReason, resolveControlEndpoint, sliceTail,
  tryClaimWakeupMarker, validateKillAfterMs, writeReceipt, writeWakeupMarkerAtomic,
  type Adoption, type ColdWakeConfig, type ControlRequest, type ControlResponse, type ExitReceipt, type HandoffReceipt, type JobMetadata,
  type JobStatus, type ReadyMessage, type SupervisorInit, type SupervisorMessage, type TailOptions, type WakeupMarkerReason,
} from "./protocol.ts";

function redactArgvElement(arg: string): string {
  return arg
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{6,}/gi, "$1[REDACTED]")
    .replace(/(\b(?:token|api[_-]?key|secret|password|passwd|auth)\s*[:=]\s*)[\s\S]+$/i, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]");
}

function formatSummaryText(text: string): string {
  const flat = text.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t").trim();
  if (!flat) return "Shell command";
  return flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
}

function summarizeCommand(command: string): string {
  const flat = command.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t").trim();
  if (!flat) return "Shell command";
  const redacted = flat
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{6,}/gi, "$1[REDACTED]")
    .replace(/(\b(?:token|api[_-]?key|secret|password|passwd|auth)\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+)/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]");
  return redacted.length > 80 ? `${redacted.slice(0, 77)}...` : redacted;
}

function fileExists(path: string): boolean {
  try {
    accessSync(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(exe: string): string | null {
  if (process.platform === "win32") {
    // Never invoke Windows `where.exe` (it searches CWD before PATH); scan only absolute PATH entries.
    const pathEnv = process.env.PATH ?? process.env.Path ?? "";
    for (const rawDir of pathEnv.split(";")) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
      if (!dir || !/^[A-Za-z]:[\\/]/.test(dir)) continue;
      const candidate = join(dir, exe);
      if (fileExists(candidate)) return candidate;
    }
    return null;
  }
  try {
    const res = spawnSync("which", [exe], { encoding: "utf8", timeout: 5000, windowsHide: true });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (first && isAbsolute(first) && fileExists(first)) return first;
    }
  } catch {
    // ignore lookup failure
  }
  return null;
}

function resolveJobShell(customShellPath?: string): { shell?: string; shellArgs?: string[] } {
  if (customShellPath && fileExists(customShellPath)) {
    return { shell: customShellPath, shellArgs: ["-c"] };
  }
  if (process.platform === "win32") {
    const candidates = [
      process.env.ProgramFiles ? `${process.env.ProgramFiles}\\Git\\bin\\bash.exe` : "",
      process.env["ProgramFiles(x86)"] ? `${process.env["ProgramFiles(x86)"]}\\Git\\bin\\bash.exe` : "",
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (fileExists(candidate)) return { shell: candidate, shellArgs: ["-c"] };
    }
    const bashOnPath = findOnPath("bash.exe");
    if (bashOnPath) return { shell: bashOnPath, shellArgs: ["-c"] };
    return {};
  }
  if (fileExists("/bin/bash")) return { shell: "/bin/bash", shellArgs: ["-c"] };
  const bashOnPath = findOnPath("bash");
  if (bashOnPath) return { shell: bashOnPath, shellArgs: ["-c"] };
  return { shell: "/bin/sh", shellArgs: ["-c"] };
}

export interface JobManagerOptions {
  runDir?: string;
  receiptDir?: string;
  shellPath?: string;
}

export interface LaunchOptions {
  command: string;
  argv?: string[];
  stdin?: string;
  cwd: string;
  env?: Record<string, string>;
  branchId: string;
  killAfterMs?: number;
  waitForMs?: number;
  survive?: boolean;
  quiet?: boolean;
  coldWake?: ColdWakeConfig;
  signal?: AbortSignal;
  allowUnsafeLinuxSurvive?: boolean;
  shellPath?: string;
  onJobLaunched?: (jobId: string) => void;
  /** Internal test overrides for physical ceilings. */
  maxJsOutputBytes?: number;
  maxOutputLogBytes?: number;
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
  output?: string;
  outputLogPath?: string;
};

type ControlCommand = ControlRequest extends infer R ? R extends ControlRequest ? Omit<R, "token"> : never : never;

interface Entry extends JobMetadata {
  receiptDir: string;
  maxJsOutputBytes?: number;
  maxOutputLogBytes?: number;
  ready?: ReadyMessage;
  token?: string;
  child?: ChildProcessWithoutNullStreams;
  closed?: Promise<void>;
  launchSettled?: Promise<void>;
  launching?: boolean;
  survived?: boolean;
  localAdoptions?: number;
  coldWake?: boolean;
}

interface WaitTail {
  entry: Entry;
  branchId: string;
  ownerBranchId: string;
  outputRevision: number;
  tail: string;
}

class ControlUnavailable extends Error {}

function branchOwnershipError(): Error & { code: string; toolName: string } {
  return Object.assign(new Error("Job belongs to another branch"), {
    code: "JOB_WRONG_BRANCH",
    toolName: "job",
  });
}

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
    readonly coldWake: boolean = false,
  ) {}

  get status() { return this.initial.status; }
  tail(opts?: TailOptions) { return this.manager.tail(this.jobId, { ...opts, branchId: this.branchId }); }
  waitFor(ms: number, signal?: AbortSignal) { return this.manager.waitFor(this.jobId, ms, signal, this.branchId); }
  kill() { return this.manager.kill(this.jobId, this.branchId); }
}

export class JobManager {
  readonly runDir: string;
  readonly receiptDir: string;
  readonly defaultShellPath?: string;
  private readonly jobs = new Map<string, Entry>();
  private latestWaitTail?: WaitTail;

  constructor(opts: JobManagerOptions = {}) {
    this.runDir = resolve(opts.runDir ?? join(homedir(), ".pi", "agent", "cm", "run"));
    this.defaultShellPath = opts.shellPath;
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
    if (jobId.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(jobId)) return undefined;
    const known = this.jobs.get(jobId);
    if (known) return known;
    const receiptDir = join(this.receiptDir, jobId);
    const exit = readReceipt<ExitReceipt>(join(receiptDir, "exit.json"), jobId);
    const handoff = readReceipt<HandoffReceipt>(join(receiptDir, "handoff.json"), jobId);
    const metadata = exit ?? handoff;
    if (!metadata) return undefined;
    const { startedAt, ownerBranchId, commandSummary, quiet } = metadata;
    const entry: Entry = { jobId, startedAt, ownerBranchId, commandSummary, ...(quiet ? { quiet: true } : {}), receiptDir, token: handoff?.token };
    if (handoff) entry.ready = { type: "ready", jobId, pid: handoff.pid, pgid: handoff.pgid, socketPath: handoff.socketPath };
    this.jobs.set(jobId, entry);
    return entry;
  }

  private requireJob(jobId: string): Entry {
    const entry = this.lookup(jobId);
    if (!entry) {
      const idChars = [...jobId];
      const displayId = idChars.length > 80 ? `${idChars.slice(0, 79).join("")}…` : jobId;
      throw Object.assign(new Error(`Unknown job: ${displayId}. Call jobs() to list jobs.`), { code: "JOB_NOT_FOUND", toolName: "job" });
    }
    return entry;
  }

  private forgetWaitTail(entry: Entry) {
    if (this.latestWaitTail?.entry === entry) this.latestWaitTail = undefined;
  }

  private exit(entry: Entry) {
    const receipt = readReceipt<ExitReceipt>(join(entry.receiptDir, "exit.json"), entry.jobId);
    if (receipt) this.forgetWaitTail(entry);
    return receipt;
  }

  private snapshot(
    entry: Entry,
    status: JobStatus,
    reachable: boolean,
    elapsedMs = Math.max(0, Date.now() - entry.startedAt),
    owned = false,
  ): JobSnapshot {
    return {
      jobId: entry.jobId,
      commandSummary: owned ? entry.commandSummary : "Shell command",
      status,
      reachable,
      elapsedMs,
    };
  }

  isJobQuiet(jobId: string): boolean {
    return this.lookup(jobId)?.quiet === true;
  }

  getOwnerBranchId(jobId: string): string | undefined {
    // Another manager may have adopted this job since our last status check.
    const entry = this.lookup(jobId);
    if (!entry) return undefined;
    return this.exit(entry)?.ownerBranchId ??
      readReceipt<HandoffReceipt>(join(entry.receiptDir, "handoff.json"), jobId)?.ownerBranchId ??
      entry.ownerBranchId;
  }

  private terminal(entry: Entry, receipt: ExitReceipt, owned = false) {
    return this.snapshot(entry, receipt.killedBy || receipt.signal ? "killed" : "exited", false, receipt.elapsedMs, owned);
  }

  private finished(
    entry: Entry,
    receipt: ExitReceipt,
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): WaitResult {
    const owned = this.isBranchOwned(receipt.ownerBranchId, branchId, branchAncestorIds);
    const result: WaitResult = { outcome: "finished", ...this.terminal(entry, receipt, owned) };
    if (owned) {
      result.receipt = receipt;
      const logPath = join(entry.receiptDir, "output.log");
      if (fileExists(logPath)) {
        result.outputLogPath = logPath;
      }
      try {
        const tailBuf = this.readOutputLogTailBytes(entry);
        const tailText = collapseCarriageReturns(sliceTail(tailBuf));
        result.tail = tailText;
        const jsCapBytes = entry.maxJsOutputBytes ?? MAX_JS_OUTPUT_BYTES;
        const logCapBytes = entry.maxOutputLogBytes ?? MAX_OUTPUT_LOG_BYTES;
        const effectiveLogWrapped = Boolean(
          receipt.logWrapped ||
            (typeof receipt.outputBytes === "number" && receipt.outputBytes > logCapBytes),
        );
        const fullLogBuf = !receipt.truncated && !effectiveLogWrapped
          ? this.readFullOutputLogBounded(entry, jsCapBytes)
          : null;
        if (fullLogBuf !== null) {
          result.output = collapseCarriageReturns(fullLogBuf.toString("utf8"));
        } else {
          const headBuf = this.readHeadBytes(entry, receipt, effectiveLogWrapped);
          result.output = formatMiddleTruncatedOutput(headBuf, tailBuf, {
            totalBytes: receipt.outputBytes ?? tailBuf.length,
            outputLogPath: result.outputLogPath,
            logWrapped: effectiveLogWrapped,
            logCapBytes,
          });
        }
      } catch {
        // A missing or unreadable log must not hide the exit receipt.
      }
    }
    return result;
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
        else if (response.error === "Job belongs to another branch") reject(branchOwnershipError());
        else reject(new Error(response.error));
        socket.destroy();
      }, error => fail(error.message));
    });
  }

  async launch(opts: LaunchOptions): Promise<JobHandle> {
    const killAfterMs = validateKillAfterMs(opts.killAfterMs);
    const waitForMs = opts.waitForMs ?? DEFAULT_WAIT_FOR_MS;
    this.validateWait(waitForMs);
    if (opts.argv !== undefined) {
      if (!Array.isArray(opts.argv) || opts.argv.length === 0 || typeof opts.argv[0] !== "string" || !opts.argv[0].trim()) {
        throw Object.assign(new TypeError("argv must be a non-empty string array with a non-empty executable"), { code: "INVALID_OPTION", toolName: "bash" });
      }
      for (const arg of opts.argv) {
        if (typeof arg !== "string" || arg.includes("\0")) {
          throw Object.assign(new TypeError("argv elements must be strings without NUL bytes"), { code: "INVALID_OPTION", toolName: "bash" });
        }
      }
    }
    let stdinBytes: Buffer | undefined;
    if (opts.stdin !== undefined) {
      if (typeof opts.stdin !== "string") {
        throw Object.assign(new TypeError("stdin must be a string"), { code: "INVALID_OPTION", toolName: "bash" });
      }
      stdinBytes = Buffer.from(opts.stdin, "utf8");
      if (stdinBytes.byteLength > MAX_STDIN_BYTES) {
        throw Object.assign(
          new RangeError(`stdin exceeds ${MAX_STDIN_BYTES} byte limit (${stdinBytes.byteLength} bytes)`),
          { code: "INVALID_OPTION", toolName: "bash" },
        );
      }
    }
    if (opts.survive) {
      const support = checkSurviveSupport({ platform: process.platform, allowUnsafeLinuxSurvive: opts.allowUnsafeLinuxSurvive });
      if (!support.supported) throw new Error(support.reason);
    }
    try {
      const cwdStat = statSync(opts.cwd);
      if (!cwdStat.isDirectory()) {
        throw Object.assign(new Error(`Working directory is not a directory: ${opts.cwd}`), { code: "ENOTDIR", toolName: "bash" });
      }
    } catch (error) {
      const errObj = error as NodeJS.ErrnoException & { toolName?: string };
      if (errObj?.toolName === "bash") throw error;
      if (errObj?.code === "ENOENT") {
        throw Object.assign(new Error(`Working directory not found: ${opts.cwd}`), { code: "ENOENT", toolName: "bash" });
      }
      if (errObj?.code === "ENOTDIR") {
        throw Object.assign(new Error(`Working directory is not a directory: ${opts.cwd}`), { code: "ENOTDIR", toolName: "bash" });
      }
      throw Object.assign(
        new Error(`Cannot access working directory "${opts.cwd}": ${errObj?.message ?? String(error)}`),
        { code: errObj?.code ?? "EACCES", toolName: "bash" },
      );
    }
    const jobId = randomBytes(4).toString("hex");
    const receiptDir = join(this.receiptDir, jobId);
    const summary = opts.argv
      ? formatSummaryText(formatArgvCommand(opts.argv.map(redactArgvElement)))
      : summarizeCommand(opts.command);
    const entry: Entry = {
      jobId, commandSummary: summary, ownerBranchId: opts.branchId, startedAt: Date.now(), receiptDir,
      ...(opts.quiet ? { quiet: true } : {}),
      ...(opts.coldWake ? { coldWake: true } : {}),
      ...(opts.maxJsOutputBytes !== undefined ? { maxJsOutputBytes: opts.maxJsOutputBytes } : {}),
      ...(opts.maxOutputLogBytes !== undefined ? { maxOutputLogBytes: opts.maxOutputLogBytes } : {}),
    };
    const handle = (initial: WaitResult) => new JobHandle(this, jobId, opts.branchId, Boolean(entry.survived), initial, Boolean(entry.coldWake && entry.survived));
    if (opts.signal?.aborted) return handle({ outcome: "finished", ...this.snapshot(entry, "killed", false, undefined, true) });
    resolveControlEndpoint(this.runDir, jobId);
    const token = randomBytes(32).toString("hex");
    const { shell, shellArgs } = resolveJobShell(opts.shellPath ?? this.defaultShellPath);
    const runtime = resolveChildRuntime();
    const keepShimEnv = isLikelyShimPath(runtime.execPath);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|ComSpec|PATH|TEMP|TMP|WINDIR)$/i.test(key) ||
      (keepShimEnv && /^(HOME|USERPROFILE|MISE_DATA_DIR|MISE_CONFIG_DIR|ASDF_DATA_DIR|VOLTA_HOME|XDG_DATA_HOME)$/i.test(key))));
    const supervisor = resolvePackageFile("./supervisor.ts", import.meta.url, "src/jobs/supervisor.ts");
    // On macOS Pi-Bolt's spawn helper can kill its direct child on T3 idle
    // reclaim, even when detached. Let a shell wait on the real supervisor.
    const isolate = opts.survive && process.platform === "darwin";
    mkdirSync(receiptDir, { mode: 0o700 });
    let stdinPath: string | undefined;
    const cleanupStdinFile = () => {
      if (!stdinPath) return;
      try { unlinkSync(stdinPath); } catch {}
    };
    let child: ChildProcessWithoutNullStreams;
    let diagnostic = "";
    let closed: Promise<void>;
    const launchSettled = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<ReadyMessage>();
    const committed = Promise.withResolvers<void>();
    try {
      if (stdinBytes !== undefined) {
        stdinPath = join(receiptDir, "stdin.data");
        writeFileSync(stdinPath, stdinBytes, { mode: 0o600 });
      }
      const init: SupervisorInit = {
        jobId, commandSummary: entry.commandSummary, ownerBranchId: opts.branchId, startedAt: entry.startedAt, ...(opts.quiet ? { quiet: true } : {}),
        command: opts.command,
        ...(opts.argv ? { argv: opts.argv } : {}),
        ...(stdinPath ? { stdinPath } : {}),
        ...(shell ? { shell, shellArgs } : {}), cwd: opts.cwd,
        env: { ...process.env, ...opts.env } as Record<string, string>, token,
        killAfterMs, runDir: this.runDir, receiptDir, outputLogPath: join(receiptDir, "output.log"),
        requestSurvive: opts.survive === true, allowUnsafeLinuxSurvive: opts.allowUnsafeLinuxSurvive,
        ...(opts.coldWake && opts.survive === true ? { coldWake: opts.coldWake } : {}),
        ...(opts.maxJsOutputBytes !== undefined ? { maxJsOutputBytes: opts.maxJsOutputBytes } : {}),
        ...(opts.maxOutputLogBytes !== undefined ? { maxOutputLogBytes: opts.maxOutputLogBytes } : {}),
      };
      child = spawn(isolate ? "/bin/sh" : runtime.execPath, isolate
        ? ["-c", '"$@"; exit $?', "sh", runtime.execPath, supervisor]
        : [supervisor], {
        detached: true, env: { ...env, BUN_BE_BUN: "1" }, stdio: ["pipe", "pipe", "pipe"],
      });
      child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
      child.stdin.on("error", () => {});
      child.once("error", error => { diagnostic = error.message; });
      closed = new Promise<void>(resolve => child.once("close", () => resolve()));
      Object.assign(entry, { child, closed, token, launching: true, launchSettled: launchSettled.promise });
      void closed.then(() => {
        entry.child = undefined;
        this.forgetWaitTail(entry);
      }).catch(() => {});
      this.jobs.set(jobId, entry);
      opts.onJobLaunched?.(jobId);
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
    } catch (error) {
      cleanupStdinFile();
      this.jobs.delete(jobId);
      entry.launching = false;
      launchSettled.resolve();
      throw error;
    }

    const terminalHandle = (receipt = this.exit(entry)) => {
      cleanupStdinFile();
      if (receipt) return handle(this.finished(entry, receipt, opts.branchId));
      if (!entry.ready) {
        this.jobs.delete(jobId);
      }
      throw new Error(`Supervisor closed without an exit receipt (runtime=${runtime.execPath})${diagnostic ? `: ${diagnostic.trim()}` : ""}`);
    };
    const cancel = async (duringCommit: boolean) => {
      try {
        if (duringCommit) {
          try {
            await this.control(entry, { type: "kill", branchId: opts.branchId, reason: "abort" });
          } catch {
            if (this.exit(entry)) return terminalHandle();
            await delay(50);
            if (this.exit(entry)) return terminalHandle();
            await this.control(entry, { type: "kill", branchId: opts.branchId, reason: "abort" });
          }
        }
      } catch (error) {
        if (!this.exit(entry)) {
          // If supervisor already committed handoff.json, stdin EOF is ignored: detach cleanly
          // so disposeAllAttached() won't hang waiting on a survived job's closed promise.
          const committedHandoff = readReceipt<HandoffReceipt>(join(entry.receiptDir, "handoff.json"), entry.jobId);
          if (committedHandoff) {
            entry.survived = true;
            child.stdin.end();
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
            throw new Error(
              `Abort failed after survive handoff committed for job ${entry.jobId}; job may still be running (${error instanceof Error ? error.message : String(error)})`,
            );
          }
          throw error;
        }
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
    } catch (error) {
      if (!entry.ready) cleanupStdinFile();
      throw error;
    } finally {
      entry.launching = false;
      launchSettled.resolve();
    }
    const exit = this.exit(entry);
    if (exit) return terminalHandle(exit);
    if (waitForMs === 0) return handle({ outcome: "pending", ...this.snapshot(entry, "running", true) });
    const observed = await this.waitFor(jobId, waitForMs, opts.signal, opts.branchId);
    if (observed.outcome === "cancelled" && opts.signal?.aborted) {
      return await cancel(true);
    }
    return handle(observed);
  }

  private isBranchOwned(
    ownerBranchId: string,
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): boolean {
    if (branchId === undefined) return false;
    return ownerBranchId === branchId || Boolean(branchAncestorIds?.has(ownerBranchId));
  }

  async status(
    jobId: string,
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): Promise<JobSnapshot & { receipt?: ExitReceipt }> {
    const entry = this.requireJob(jobId);
    const exit = this.exit(entry);
    const terminal = (receipt: ExitReceipt) => {
      const owned = this.isBranchOwned(receipt.ownerBranchId, branchId, branchAncestorIds);
      return {
        ...this.terminal(entry, receipt, owned),
        ...(owned ? { receipt } : {}),
      };
    };
    if (exit) return terminal(exit);
    if (entry.launching && !entry.ready) {
      return this.snapshot(entry, "starting", false, undefined, this.isBranchOwned(entry.ownerBranchId, branchId, branchAncestorIds));
    }
    try {
      const response = await this.control(entry, { type: "status" });
      if (response.type === "status") {
        entry.ownerBranchId = response.ownerBranchId;
        const owned = this.isBranchOwned(response.ownerBranchId, branchId, branchAncestorIds);
        return this.snapshot(entry, response.status, true, response.elapsedMs, owned);
      }
    } catch (error) {
      if (!(error instanceof ControlUnavailable)) throw error;
    }
    const racedExit = this.exit(entry);
    return racedExit
      ? terminal(racedExit)
      : this.snapshot(entry, "unknown", false, undefined, this.isBranchOwned(entry.ownerBranchId, branchId, branchAncestorIds));
  }

  private readFullOutputLogBounded(entry: Entry, maxBytes: number): Buffer | null {
    const fd = openSync(join(entry.receiptDir, "output.log"), "r");
    try {
      const size = fstatSync(fd).size;
      if (size > maxBytes) return null;
      if (size === 0) return Buffer.alloc(0);
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const count = readSync(fd, bytes, offset, size - offset, offset);
        if (count <= 0) break;
        offset += count;
      }
      return bytes.subarray(0, offset);
    } finally {
      closeSync(fd);
    }
  }

  private readOutputLogTailBytes(entry: Entry): Buffer {
    const fd = openSync(join(entry.receiptDir, "output.log"), "r");
    try {
      const size = fstatSync(fd).size;
      const bytes = Buffer.alloc(Math.min(size, MAX_TAIL_BYTES));
      const count = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
      return bytes.subarray(0, count);
    } finally {
      closeSync(fd);
    }
  }

  private readHeadBytes(entry: Entry, _receipt: ExitReceipt, logWrapped: boolean): Buffer {
    const srcPath = logWrapped
      ? join(entry.receiptDir, "head.log")
      : join(entry.receiptDir, "output.log");
    try {
      const fd = openSync(srcPath, "r");
      try {
        const size = fstatSync(fd).size;
        const bytes = Buffer.alloc(Math.min(size, HEAD_CAPTURE_BYTES));
        const count = readSync(fd, bytes, 0, bytes.length, 0);
        return bytes.subarray(0, count);
      } finally {
        closeSync(fd);
      }
    } catch {
      return Buffer.alloc(0);
    }
  }

  private readOutputLog(entry: Entry, opts?: TailOptions): string {
    return collapseCarriageReturns(sliceTail(this.readOutputLogTailBytes(entry), opts));
  }

  async getOutputLogPath(
    jobId: string,
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): Promise<string | undefined> {
    let entry: Entry;
    try {
      entry = this.requireJob(jobId);
    } catch {
      return undefined;
    }
    let ownerBranchId: string;
    const exit = this.exit(entry);
    if (exit) {
      ownerBranchId = exit.ownerBranchId;
    } else {
      ownerBranchId = entry.ownerBranchId;
      try {
        const response = await this.control(entry, { type: "status" });
        if (response.type === "status") {
          entry.ownerBranchId = response.ownerBranchId;
          ownerBranchId = response.ownerBranchId;
        }
      } catch (error) {
        if (!(error instanceof ControlUnavailable)) throw error;
        const racedExit = this.exit(entry);
        if (racedExit) ownerBranchId = racedExit.ownerBranchId;
      }
    }
    if (!this.isBranchOwned(ownerBranchId, branchId, branchAncestorIds)) {
      return undefined;
    }
    const logPath = join(entry.receiptDir, "output.log");
    return fileExists(logPath) ? logPath : undefined;
  }

  async tail(
    jobId: string,
    opts?: TailOptions & { branchId?: string; branchAncestorIds?: ReadonlySet<string> },
  ): Promise<string> {
    const entry = this.requireJob(jobId);
    if (opts?.branchId === undefined) {
      throw Object.assign(new Error("Branch ID required to read job output"), {
        code: "INVALID_OPTION",
        toolName: "job",
      });
    }
    const branchId = opts.branchId;
    const branchAncestorIds = opts.branchAncestorIds;
    const terminalTail = (receipt: ExitReceipt) => {
      if (!this.isBranchOwned(receipt.ownerBranchId, branchId, branchAncestorIds)) {
        throw branchOwnershipError();
      }
      return this.readOutputLog(entry, opts);
    };
    const exit = this.exit(entry);
    if (exit) return terminalTail(exit);
    try {
      // Refresh live ownerBranchId when ancestor chain is provided so post-turn leafId advances stay authorized,
      // while still rejecting sibling/adopted branches cleanly.
      let effectiveBranchId = branchId;
      if (branchAncestorIds && branchAncestorIds.size > 0) {
        const st = await this.control(entry, { type: "status" }).catch(() => undefined);
        if (st?.type === "status") {
          entry.ownerBranchId = st.ownerBranchId;
          if (this.isBranchOwned(st.ownerBranchId, branchId, branchAncestorIds)) {
            effectiveBranchId = st.ownerBranchId;
          }
        }
      }
      const response = await this.control(entry, {
        type: "tail",
        branchId: effectiveBranchId,
        lines: opts.lines,
        bytes: opts.bytes,
      });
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

  async waitFor(
    jobId: string,
    ms: number,
    signal?: AbortSignal,
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): Promise<WaitResult> {
    this.validateWait(ms);
    const entry = this.requireJob(jobId);
    if (ms === 0) {
      if (signal?.aborted) {
        const snap = await this.status(jobId, branchId, branchAncestorIds);
        return { outcome: "cancelled", ...snap };
      }
      const exit = this.exit(entry);
      if (exit) return this.finished(entry, exit, branchId, branchAncestorIds);
      const snap = await this.status(jobId, branchId, branchAncestorIds);
      if (snap.receipt) return this.finished(entry, snap.receipt, branchId, branchAncestorIds);
      const racedExit = this.exit(entry);
      if (racedExit) return this.finished(entry, racedExit, branchId, branchAncestorIds);
      return { outcome: "pending", ...snap };
    }
    const deadline = performance.now() + ms;
    const initiallyOwned = this.isBranchOwned(entry.ownerBranchId, branchId, branchAncestorIds);
    let snapshot: JobSnapshot & { tail?: string } = entry.ready
      ? this.snapshot(entry, "running", true, undefined, initiallyOwned)
      : this.snapshot(entry, entry.launching ? "starting" : "unknown", false, undefined, initiallyOwned);
    let cachedTail: WaitTail | undefined;
    let legacyTail: { ownerBranchId: string; adoptions: number; tail: string } | undefined;
    const adoptionCount = () => entry.child && !entry.survived ? entry.localAdoptions ?? 0 :
      readReceipt<HandoffReceipt>(join(entry.receiptDir, "handoff.json"), jobId)?.adoptions?.length;
    for (;;) {
      if (signal?.aborted) return { outcome: "cancelled", ...snapshot };
      const exit = this.exit(entry);
      if (exit) return this.finished(entry, exit, branchId, branchAncestorIds);
      const remaining = deadline - performance.now();
      if (remaining <= 0) return { outcome: "pending", ...snapshot };
      try {
        const response = await this.control(entry, { type: "status" }, Math.min(2000, remaining), signal);
        if (response.type === "status") {
          entry.ownerBranchId = response.ownerBranchId;
          const owned = this.isBranchOwned(response.ownerBranchId, branchId, branchAncestorIds);
          snapshot = this.snapshot(entry, response.status, true, response.elapsedMs, owned);
          const latest = this.latestWaitTail;
          if (latest?.entry === entry &&
            (latest.ownerBranchId !== response.ownerBranchId || latest.outputRevision !== response.outputRevision)) {
            this.forgetWaitTail(entry);
          }
          // Only reuse output after this poll has independently confirmed ownership and revision.
          const matches = (tail?: WaitTail) => tail?.entry === entry && tail.branchId === branchId &&
            tail.ownerBranchId === response.ownerBranchId && tail.outputRevision === response.outputRevision;
          if (!owned || response.outputRevision !== undefined || legacyTail?.ownerBranchId !== response.ownerBranchId) {
            legacyTail = undefined;
          }
          if (!owned) cachedTail = undefined;
          else if (!matches(cachedTail)) cachedTail = matches(this.latestWaitTail) ? this.latestWaitTail : undefined;
          if (cachedTail) {
            snapshot.tail = cachedTail.tail;
          } else {
            const tailBudget = deadline - performance.now();
            // Legacy output must be refreshed on every poll with budget left.
            if (tailBudget <= 0 && legacyTail) {
              if (legacyTail.adoptions === adoptionCount()) snapshot.tail = legacyTail.tail;
            } else if (owned && branchId !== undefined && tailBudget > 0) {
              // A surviving job may change hands and return between two status polls.
              const adoptions = response.outputRevision === undefined ? adoptionCount() : undefined;
              const output = await this.control(
                entry,
                { type: "tail", branchId: response.ownerBranchId },
                Math.min(2000, tailBudget),
                signal,
              ).catch(() => undefined);
              if (output?.type === "tail") {
                snapshot.tail = output.tail;
                // Use the revision of the actual output, not the preceding status response.
                if (response.outputRevision !== undefined && output.outputRevision !== undefined) {
                  cachedTail = {
                    entry, branchId, ownerBranchId: response.ownerBranchId,
                    outputRevision: output.outputRevision, tail: output.tail,
                  };
                  if (entry.ownerBranchId === response.ownerBranchId && !this.exit(entry)) this.latestWaitTail = cachedTail;
                } else if (adoptions !== undefined && output.outputRevision === undefined) {
                  legacyTail = { ownerBranchId: response.ownerBranchId, adoptions, tail: output.tail };
                } else {
                  legacyTail = undefined;
                }
              }
            }
          }
        }
      } catch (error) {
        if (!(error instanceof ControlUnavailable)) throw error;
        if (signal?.aborted) return { outcome: "cancelled", ...snapshot };
        if (this.exit(entry)) continue;
        snapshot = this.snapshot(entry, "unknown", false);
        cachedTail = undefined;
        legacyTail = undefined;
        this.forgetWaitTail(entry);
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

  async killWithDisposition(
    jobId: string,
    branchId: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): Promise<{ receipt: ExitReceipt; disposition: "killed" | "already_terminal" }> {
    const entry = this.requireJob(jobId);
    const existingExit = this.exit(entry);
    if (existingExit) {
      if (!this.isBranchOwned(existingExit.ownerBranchId, branchId, branchAncestorIds)) {
        throw branchOwnershipError();
      }
      return { receipt: existingExit, disposition: "already_terminal" };
    }
    let effectiveBranchId = branchId;
    if (branchAncestorIds && branchAncestorIds.size > 0) {
      const st = await this.control(entry, { type: "status" }).catch(() => undefined);
      if (st?.type === "status") {
        entry.ownerBranchId = st.ownerBranchId;
        if (this.isBranchOwned(st.ownerBranchId, branchId, branchAncestorIds)) {
          effectiveBranchId = st.ownerBranchId;
        }
      }
    }
    try {
      const response = await this.control(entry, { type: "kill", branchId: effectiveBranchId });
      if (response.type !== "kill") throw new Error("Unexpected kill response");
      this.forgetWaitTail(entry);
      return {
        receipt: response.receipt,
        disposition: response.receipt.killedBy === "requested" ? "killed" : "already_terminal",
      };
    } catch (error) {
      const racedExit = this.exit(entry);
      if (error instanceof ControlUnavailable && racedExit) {
        if (!this.isBranchOwned(racedExit.ownerBranchId, branchId, branchAncestorIds)) {
          throw branchOwnershipError();
        }
        return { receipt: racedExit, disposition: "already_terminal" };
      }
      throw error;
    }
  }

  async kill(jobId: string, branchId: string, branchAncestorIds?: ReadonlySet<string>): Promise<ExitReceipt> {
    return (await this.killWithDisposition(jobId, branchId, branchAncestorIds)).receipt;
  }

  private adoptTerminalReceipt(entry: Entry, existingExit: ExitReceipt, newBranchId: string, auditNote?: string): Adoption {
    const adoption: Adoption = {
      fromBranchId: existingExit.ownerBranchId,
      toBranchId: newBranchId,
      at: Date.now(),
      ...(auditNote === undefined ? {} : { note: auditNote }),
    };
    const updatedExit: ExitReceipt = {
      ...existingExit,
      ownerBranchId: newBranchId,
      adoptions: [...existingExit.adoptions, adoption],
    };
    writeReceipt(join(entry.receiptDir, "exit.json"), updatedExit);
    const handoff = readReceipt<HandoffReceipt>(join(entry.receiptDir, "handoff.json"), entry.jobId);
    if (handoff) {
      writeReceipt(join(entry.receiptDir, "handoff.json"), {
        ...handoff,
        ownerBranchId: newBranchId,
        adoptions: [...handoff.adoptions, adoption],
      });
    }
    this.forgetWaitTail(entry);
    entry.ownerBranchId = newBranchId;
    return adoption;
  }

  async adopt(jobId: string, newBranchId: string, auditNote?: string): Promise<Adoption> {
    const entry = this.requireJob(jobId);
    if (entry.launching) throw new Error("Job handoff is in progress");
    const existingExit = this.exit(entry);
    if (existingExit) {
      return this.adoptTerminalReceipt(entry, existingExit, newBranchId, auditNote);
    }
    try {
      const response = await this.control(entry, { type: "adopt", newBranchId, auditNote });
      if (response.type !== "adopt") throw new Error("Unexpected adoption response");
      if (entry.child && !entry.survived) entry.localAdoptions = (entry.localAdoptions ?? 0) + 1;
      this.forgetWaitTail(entry);
      entry.ownerBranchId = newBranchId;
      return response.adoption;
    } catch (error) {
      const isFinishing = error instanceof Error && error.message === "Job is finishing";
      if (!(error instanceof ControlUnavailable) && !isFinishing) throw error;
      let racedExit = this.exit(entry);
      if (!racedExit) {
        // Supervisor finish() waits up to 500ms SIGTERM->SIGKILL plus 500ms drain before writing exit.json.
        const waitMs = isFinishing ? 1_500 : 150;
        const deadline = performance.now() + waitMs;
        while (!racedExit && performance.now() < deadline) {
          await delay(20);
          racedExit = this.exit(entry);
        }
      }
      if (racedExit) {
        return this.adoptTerminalReceipt(entry, racedExit, newBranchId, auditNote);
      }
      throw error;
    }
  }

  async rebindBranch(jobId: string, newBranchId: string, auditNote?: string): Promise<boolean> {
    let entry: Entry;
    try {
      entry = this.requireJob(jobId);
    } catch {
      return false;
    }
    if (entry.launching && entry.launchSettled) {
      await entry.launchSettled;
    }
    const existingExit = this.exit(entry);
    if (existingExit) {
      if (existingExit.ownerBranchId === newBranchId) {
        entry.ownerBranchId = newBranchId;
        return false;
      }
      this.adoptTerminalReceipt(entry, existingExit, newBranchId, auditNote);
      return true;
    }
    if (this.getOwnerBranchId(jobId) === newBranchId) {
      return false;
    }
    await this.adopt(jobId, newBranchId, auditNote);
    return true;
  }

  rebindTerminalBranchSync(jobId: string, newBranchId: string, auditNote?: string): boolean {
    let entry: Entry;
    try {
      entry = this.requireJob(jobId);
    } catch {
      return false;
    }
    const existingExit = this.exit(entry);
    if (!existingExit) return false;
    if (existingExit.ownerBranchId === newBranchId) {
      entry.ownerBranchId = newBranchId;
      return false;
    }
    this.adoptTerminalReceipt(entry, existingExit, newBranchId, auditNote);
    return true;
  }

  isJobOwnedByBranch(
    jobId: string,
    branchId: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): boolean {
    const ownerBranchId = this.getOwnerBranchId(jobId);
    if (ownerBranchId === undefined) return true;
    return this.isBranchOwned(ownerBranchId, branchId, branchAncestorIds);
  }

  hasTerminalReceipt(jobId: string): boolean {
    const entry = this.lookup(jobId);
    return entry ? this.exit(entry) !== undefined : false;
  }

  listNonTerminalOwnedJobIds(
    branchId: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): string[] {
    this.scanReceipts();
    const out: string[] = [];
    for (const [jobId, entry] of this.jobs) {
      if (this.exit(entry) !== undefined) continue;
      if (this.isJobOwnedByBranch(jobId, branchId, branchAncestorIds)) {
        out.push(jobId);
      }
    }
    return out;
  }

  hasNonTerminalJobs(): boolean {
    this.scanReceipts();
    for (const entry of this.jobs.values()) {
      if (this.exit(entry) === undefined) return true;
    }
    return false;
  }

  readWakeupState(jobId: string): WakeupMarkerReason | "absent" | "unknown" {
    const existing = this.jobs.get(jobId);
    const receiptDir = existing?.receiptDir ?? join(this.receiptDir, jobId);
    return readWakeupMarkerReason(join(receiptDir, "wakeup.done"));
  }

  isWakeupConsumed(jobId: string): boolean {
    const state = this.readWakeupState(jobId);
    return state === "delivered" || state === "suppressed" || state === "unknown";
  }

  private resolveWakeupMarkerIfOwned(
    jobId: string,
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): string | null {
    const existing = this.jobs.get(jobId);
    const receiptDir = existing?.receiptDir ?? join(this.receiptDir, jobId);
    if (!existsSync(receiptDir)) return null;
    if (branchId !== undefined && !this.isJobOwnedByBranch(jobId, branchId, branchAncestorIds)) return null;
    return join(receiptDir, "wakeup.done");
  }

  tryClaimWakeup(
    jobId: string,
    reason: "delivered" | "hot_pending" | "suppressed",
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): boolean {
    const markerPath = this.resolveWakeupMarkerIfOwned(jobId, branchId, branchAncestorIds);
    if (!markerPath) return false;
    return tryClaimWakeupMarker(markerPath, reason);
  }

  tryAcquireHotPendingWakeup(
    jobId: string,
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): boolean {
    const markerPath = this.resolveWakeupMarkerIfOwned(jobId, branchId, branchAncestorIds);
    if (!markerPath) return false;
    return tryClaimWakeupMarker(markerPath, "hot_pending") || readWakeupMarkerReason(markerPath) === "hot_pending";
  }

  tryDeliverHotWakeup(
    jobId: string,
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
    allowAbsent = true,
  ): boolean {
    const markerPath = this.resolveWakeupMarkerIfOwned(jobId, branchId, branchAncestorIds);
    if (!markerPath) return false;
    if (allowAbsent && tryClaimWakeupMarker(markerPath, "delivered")) return true;
    if (readWakeupMarkerReason(markerPath) !== "hot_pending") return false;
    const claimPath = `${markerPath}.deliver`;
    const deadline = performance.now() + 5;
    while (!tryClaimWakeupMarker(claimPath, "delivered")) {
      if (readWakeupMarkerReason(markerPath) !== "hot_pending" || performance.now() >= deadline) {
        return false;
      }
    }
    if (
      (branchId !== undefined && !this.isJobOwnedByBranch(jobId, branchId, branchAncestorIds)) ||
      readWakeupMarkerReason(markerPath) !== "hot_pending"
    ) {
      try { unlinkSync(claimPath); } catch {}
      return false;
    }
    try {
      writeWakeupMarkerAtomic(markerPath, "delivered");
      return true;
    } catch {
      try { unlinkSync(claimPath); } catch {}
      return false;
    }
  }

  markWakeupConsumed(
    jobId: string,
    reason: "delivered" | "suppressed",
    branchId?: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): void {
    const markerPath = this.resolveWakeupMarkerIfOwned(jobId, branchId, branchAncestorIds);
    if (!markerPath) return;
    if (tryClaimWakeupMarker(markerPath, reason)) return;
    const current = readWakeupMarkerReason(markerPath);
    if (current === "cold_dispatched" || current === "hot_pending") {
      try {
        writeWakeupMarkerAtomic(markerPath, reason);
      } catch {
        // Best-effort persistence; never break control flow if directory is gone.
      }
    }
  }

  // Ordinary watchers live in one controller; a peer adopting the job needs
  // to distinguish an explicit watch from a silent job, even after exit.
  registerOrdinaryWake(jobId: string): void {
    const entry = this.lookup(jobId);
    if (entry) closeSync(openSync(join(entry.receiptDir, "wake.requested"), "a", 0o600));
  }

  hasOrdinaryWake(jobId: string): boolean {
    const entry = this.lookup(jobId);
    return !!entry && existsSync(join(entry.receiptDir, "wake.requested"));
  }

  isColdWakeJob(jobId: string): boolean {
    const existing = this.jobs.get(jobId);
    if (existing?.coldWake) return true;
    const receiptDir = existing?.receiptDir ?? join(this.receiptDir, jobId);
    const handoff = readReceipt<HandoffReceipt>(join(receiptDir, "handoff.json"), jobId);
    if (handoff?.coldWake) {
      if (existing) existing.coldWake = true;
      return true;
    }
    return false;
  }

  async suppressWakeup(jobId: string, branchId: string, branchAncestorIds?: ReadonlySet<string>): Promise<void> {
    let entry: Entry;
    try {
      entry = this.requireJob(jobId);
    } catch {
      return;
    }
    if (this.exit(entry)) return;
    const owner = this.getOwnerBranchId(jobId) ?? entry.ownerBranchId;
    if (!this.isBranchOwned(owner, branchId, branchAncestorIds)) return;
    try {
      await this.control(entry, { type: "suppress_wakeup", branchId: owner });
    } catch {
      // Best-effort suppression; if the job already exited or closed, handleIncomingInput still suppresses locally.
    }
  }

  readExitWakeupInfo(
    jobId: string,
    branchId: string,
    branchAncestorIds?: ReadonlySet<string>,
  ): { receipt: ExitReceipt; status: "exited" | "killed"; tail: string } | null {
    let entry: Entry;
    try {
      entry = this.requireJob(jobId);
    } catch {
      return null;
    }
    const receipt = this.exit(entry);
    if (!receipt) return null;
    if (!this.isBranchOwned(receipt.ownerBranchId, branchId, branchAncestorIds)) return null;
    let tail = "";
    try {
      tail = this.readOutputLog(entry, { bytes: 2048 });
    } catch {
      tail = "";
    }
    const status = receipt.killedBy || receipt.signal ? "killed" : "exited";
    return { receipt, status, tail };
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
