import { execFile, spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  checkSurviveSupport, collapseCarriageReturns, DEFAULT_HOT_WAKE_GRACE_MS, encodeJsonLine, formatColdWakeEnvelope, HEAD_CAPTURE_BYTES,
  MAX_JS_OUTPUT_BYTES, MAX_OUTPUT_LOG_BYTES, MAX_TAIL_BYTES, readJsonLines, resolveControlEndpoint, sliceTail, tryClaimWakeupMarker,
  validateKillAfterMs, writeReceipt,
  type Adoption, type ColdWakeConfig, type ControlRequest, type ControlResponse, type ExitReceipt, type HandoffReceipt,
  type JobMetadata, type KillReason, type ParentMessage, type Policy, type SupervisorInit, type SupervisorMessage,
} from "./protocol.ts";

function execFileAsync(
  file: string,
  args: readonly string[],
  opts: { env: Record<string, string>; timeout: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { env: opts.env, timeout: opts.timeout, maxBuffer: 512 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

async function waitForHotWakeGrace(coldWake: ColdWakeConfig, wakeupMarkerPath: string): Promise<boolean> {
  const graceMs =
    typeof coldWake.hotWakeGraceMs === "number" && Number.isFinite(coldWake.hotWakeGraceMs)
      ? Math.max(0, Math.trunc(coldWake.hotWakeGraceMs))
      : DEFAULT_HOT_WAKE_GRACE_MS;
  if (graceMs === 0) return existsSync(wakeupMarkerPath);
  const deadline = performance.now() + graceMs;
  while (performance.now() < deadline) {
    if (existsSync(wakeupMarkerPath)) return true;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(15, remaining));
  }
  return existsSync(wakeupMarkerPath);
}

async function deliverColdWake(coldWake: ColdWakeConfig, receipt: ExitReceipt, wakeupMarkerPath: string): Promise<void> {
  // Yield briefly so an active Pi session (including one resumed after idle reclamation) can claim
  // hot steer and suppress T3 CLI cold-wake without spawning t3 thread show/send.
  if (await waitForHotWakeGrace(coldWake, wakeupMarkerPath)) {
    return;
  }
  const baseDirArgs = coldWake.t3HomeDir ? ["--base-dir", coldWake.t3HomeDir] : [];
  const cliEnv: Record<string, string> = {
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    HOME: coldWake.homeDir,
    ...(coldWake.t3HomeDir ? { T3CODE_HOME: coldWake.t3HomeDir } : {}),
  };
  const showRes = await execFileAsync(
    coldWake.t3BinPath,
    ["thread", "show", ...baseDirArgs, coldWake.threadId, "--messages", "0", "--json"],
    { env: cliEnv, timeout: 10_000 },
  );
  const parsed = JSON.parse(showRes.stdout) as {
    thread?: { archived?: unknown; relationshipToParent?: unknown; pendingRequestCount?: unknown };
  };
  const thread = parsed?.thread;
  if (!thread || thread.archived === true || thread.relationshipToParent === "subagent") {
    return;
  }
  if (existsSync(wakeupMarkerPath)) {
    return;
  }
  // Prefer --no-answer when supported by t3 CLI; otherwise fall back to pendingRequestCount === 0
  // so cold-wake works on current t3 builds while still refusing to answer pending user prompts.
  let nonAnsweringFlag: string | null = null;
  try {
    const helpRes = await execFileAsync(
      coldWake.t3BinPath,
      ["thread", "send", "--help"],
      { env: cliEnv, timeout: 5_000 },
    );
    const helpText = `${helpRes.stdout ?? ""}\n${helpRes.stderr ?? ""}`;
    if (/(?:^|\s)--no-answer(?:\s|,|=|$)/m.test(helpText)) {
      nonAnsweringFlag = "--no-answer";
    }
  } catch {
    nonAnsweringFlag = null;
  }
  if (!nonAnsweringFlag && thread.pendingRequestCount !== 0) {
    process.stderr.write(
      `cold-wake delivery skipped for ${receipt.jobId}: pendingRequestCount=${String(thread.pendingRequestCount)} and t3 CLI lacks --no-answer\n`,
    );
    return;
  }
  // Atomically claim wakeup.done before invoking t3 thread send so hot steer and cold wake
  // are strictly mutually exclusive (at-most-once across processes).
  if (!tryClaimWakeupMarker(wakeupMarkerPath, "cold_dispatched")) {
    return;
  }
  const envelope = formatColdWakeEnvelope(receipt);
  const sendArgs = nonAnsweringFlag
    ? ["thread", "send", ...baseDirArgs, nonAnsweringFlag, coldWake.threadId, envelope, "--json"]
    : ["thread", "send", ...baseDirArgs, coldWake.threadId, envelope, "--json"];
  await execFileAsync(
    coldWake.t3BinPath,
    sendArgs,
    { env: cliEnv, timeout: 15_000 },
  );
}

function supervise(init: SupervisorInit): { commit: () => void; disconnect: () => void; fail: () => void } {
  const {
    jobId, command, cwd, token, runDir, receiptDir, outputLogPath,
    commandSummary = "Shell command", ownerBranchId = "", startedAt = Date.now(),
  } = init;
  const killAfterMs = validateKillAfterMs(init.killAfterMs);
  const windows = process.platform === "win32";
  if (init.requestSurvive) {
    const support = checkSurviveSupport({ platform: process.platform, allowUnsafeLinuxSurvive: init.allowUnsafeLinuxSurvive });
    if (!support.supported) throw new Error(support.reason);
  }
  const socketPath = resolveControlEndpoint(runDir, jobId);
  const handoffPath = join(receiptDir, "handoff.json");
  const metadata: JobMetadata = { jobId, commandSummary, ownerBranchId, startedAt, ...(init.quiet ? { quiet: true } : {}) };
  const adoptions: Adoption[] = [];
  const expectedToken = Buffer.from(token);
  const clients = new Set<Socket>();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const emit = (msg: SupervisorMessage) => process.stdout.write(encodeJsonLine(msg));
  let policy: Policy = "attached";
  let handoff: HandoffReceipt | undefined;
  let head = Buffer.alloc(0);
  let output = Buffer.alloc(0);
  let outputRevision = 0;
  const jsOutputCapBytes = init.maxJsOutputBytes ?? MAX_JS_OUTPUT_BYTES;
  const outputLogCapBytes = init.maxOutputLogBytes ?? MAX_OUTPUT_LOG_BYTES;
  let logBytes = 0;
  let logWrapped = false;
  let totalOutputBytes = 0;
  let logFd: number | null = null;
  let parentClosed = false;
  let wakeupSuppressed = false;
  let shutdown: Promise<ExitReceipt> | undefined;
  let stopping: KillReason | null = null;
  let child: ReturnType<typeof spawn> | undefined;
  let result: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
  let drained: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  logFd = openSync(outputLogPath, "wx", 0o600);
  process.umask(0o077);
  const server = createServer(socket => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let received = false;
    const reply = (response: ControlResponse) => socket.end(encodeJsonLine(response));
    readJsonLines(socket, value => {
      if (received) return;
      received = true;
      void control(value as ControlRequest).then(reply, error => reply({ ok: false, error: String(error) }));
    }, () => {
      if (!received) reply({ ok: false, error: "Invalid request" });
      received = true;
    });
  });

  function closeServer() {
    if (server.listening) server.close();
    for (const socket of clients) socket.end();
  }

  function signalGroup(signal: 0 | "SIGTERM" | "SIGKILL"): boolean {
    if (!child?.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      // On macOS, signaling -pid right after detached spawn (before setsid completes)
      // or during exit teardown can transiently return EPERM; fall back to child.pid.
      if (code === "EPERM") {
        try {
          process.kill(child.pid, signal);
          return true;
        } catch (inner) {
          if ((inner as NodeJS.ErrnoException).code === "ESRCH") return false;
          throw inner;
        }
      }
      throw error;
    }
  }

  async function stopGroup() {
    if (!child?.pid) return;
    if (windows) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const pid = child.pid;
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      await new Promise<void>((resolve, reject) => execFile(taskkill, ["/T", "/F", "/PID", String(pid)], error => {
        if (error && child?.exitCode === null && child.signalCode === null) reject(error);
        else resolve();
      }));
      return;
    }
    if (!signalGroup("SIGTERM")) return;
    // Wait for the group, not just the shell: a descendant can ignore TERM.
    const deadline = performance.now() + 500;
    while (signalGroup(0) && performance.now() < deadline) await delay(20);
    signalGroup("SIGKILL");
  }

  function finish(reason: KillReason | null): Promise<ExitReceipt> {
    if (shutdown) return shutdown;
    stopping = reason;
    clearTimeout(timer);
    shutdown = (async () => {
      await stopGroup();
      const terminal = await result;
      if (drained) {
        // A descriptor inherited by a process outside the group must not hold the supervisor open.
        const drainTimer = setTimeout(() => {
          child?.stdout?.destroy();
          child?.stderr?.destroy();
        }, 500);
        await drained;
        clearTimeout(drainTimer);
      }
      if (logFd !== null) {
        try { closeSync(logFd); } catch {}
        logFd = null;
      }
      if (init.stdinPath) {
        try { unlinkSync(init.stdinPath); } catch {}
      }
      if (logWrapped && head.length > 0) {
        try {
          writeFileSync(join(receiptDir, "head.log"), head, { mode: 0o600 });
        } catch {
          // Best-effort head capture must never block exit receipt creation.
        }
      }
      const receipt: ExitReceipt = {
        ...metadata, ...terminal, killedBy: stopping, elapsedMs: elapsed(), finishedAt: Date.now(), adoptions,
        outputBytes: totalOutputBytes,
        truncated: totalOutputBytes > jsOutputCapBytes,
        ...(logWrapped ? { logWrapped: true } : {}),
      };
      writeReceipt(join(receiptDir, "exit.json"), receipt);
      const shouldColdWake =
        Boolean(init.coldWake) &&
        !wakeupSuppressed &&
        !existsSync(join(receiptDir, "wakeup.done")) &&
        (stopping === null || stopping === "timeout");
      if (shouldColdWake && init.coldWake) {
        process.stdin.destroy();
        closeServer();
        try {
          await deliverColdWake(init.coldWake, receipt, join(receiptDir, "wakeup.done"));
        } catch (error) {
          process.stderr.write(`cold-wake delivery skipped/failed for ${jobId}: ${error instanceof Error ? error.message : String(error)}\n`);
        }
      }
      return receipt;
    })();
    void shutdown.catch(error => {
      process.stderr.write(`${error}\n`);
      process.exitCode = 1;
    }).finally(() => {
      process.stdin.destroy();
      setImmediate(closeServer);
    });
    return shutdown;
  }

  async function control(request: ControlRequest): Promise<ControlResponse> {
    const supplied = Buffer.from(typeof request?.token === "string" ? request.token : "");
    if (supplied.length !== expectedToken.length || !timingSafeEqual(supplied, expectedToken)) {
      return { ok: false, error: "Unauthorized" };
    }
    switch (request.type) {
      case "status":
        return { ok: true, type: "status", status: "running", elapsedMs: elapsed(), ownerBranchId: metadata.ownerBranchId, policy, outputRevision };
      case "tail":
        if (request.branchId !== metadata.ownerBranchId) return { ok: false, error: "Job belongs to another branch" };
        return { ok: true, type: "tail", tail: collapseCarriageReturns(sliceTail(output, request)), outputRevision };
      case "kill":
        if (request.branchId !== metadata.ownerBranchId) return { ok: false, error: "Job belongs to another branch" };
        return { ok: true, type: "kill", receipt: await finish(request.reason === "abort" ? "abort" : "requested") };
      case "adopt": {
        if (shutdown) return { ok: false, error: "Job is finishing" };
        if (typeof request.newBranchId !== "string" || !request.newBranchId) return { ok: false, error: "New branch ID required" };
        const adoption: Adoption = {
          fromBranchId: metadata.ownerBranchId, toBranchId: request.newBranchId, at: Date.now(),
          ...(request.auditNote === undefined ? {} : { note: request.auditNote }),
        };
        if (handoff) {
          const updated = { ...handoff, ownerBranchId: request.newBranchId, adoptions: [...adoptions, adoption] };
          writeReceipt(handoffPath, updated);
          handoff = updated;
        }
        metadata.ownerBranchId = request.newBranchId;
        adoptions.push(adoption);
        return { ok: true, type: "adopt", adoption };
      }
      case "suppress_wakeup":
        if (request.branchId !== metadata.ownerBranchId) return { ok: false, error: "Job belongs to another branch" };
        wakeupSuppressed = true;
        return { ok: true, type: "suppress_wakeup" };
      default:
        return { ok: false, error: "Unknown control request" };
    }
  }

  function capture(chunk: Buffer) {
    totalOutputBytes += chunk.length;
    if (head.length < HEAD_CAPTURE_BYTES && chunk.length > 0) {
      const need = HEAD_CAPTURE_BYTES - head.length;
      head = head.length === 0 ? Buffer.from(chunk.subarray(0, need)) : Buffer.concat([head, chunk.subarray(0, need)]);
    }
    const suffix = chunk.subarray(Math.max(0, chunk.length - MAX_TAIL_BYTES));
    output = Buffer.concat([output.subarray(Math.max(0, output.length + suffix.length - MAX_TAIL_BYTES)), suffix]);
    outputRevision++;
    try {
      if (logFd !== null) {
        if (logBytes + chunk.length > outputLogCapBytes) {
          ftruncateSync(logFd, 0);
          writeSync(logFd, output, 0, output.length, 0);
          logBytes = output.length;
          logWrapped = true;
        } else {
          writeSync(logFd, chunk, 0, chunk.length, logBytes);
          logBytes += chunk.length;
        }
      }
    } catch {
      void finish("supervisor_error");
    }
  }

  server.on("error", error => {
    process.stderr.write(`${error}\n`);
    process.exitCode = 1;
    if (child) void finish("supervisor_error");
    else process.stdin.destroy();
  });
  if (!windows) mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  server.listen(socketPath, () => {
    if (!windows) chmodSync(socketPath, 0o700);
    if (parentClosed) {
      // The parent disappeared before any target was spawned.
      result = Promise.resolve({ exitCode: null, signal: null });
      void finish("host_exit");
      return;
    }
    let stdinFd: number | undefined;
    try {
      if (init.stdinPath) {
        stdinFd = openSync(init.stdinPath, "r");
      }
      const stdio: [number | "ignore", "pipe", "pipe"] = [stdinFd ?? "ignore", "pipe", "pipe"];
      if (init.argv && init.argv.length > 0) {
        const [exe, ...exeArgs] = init.argv;
        child = spawn(exe!, exeArgs, { cwd, env: init.env ?? {}, detached: !windows, shell: false, stdio });
      } else {
        child = init.shell
          ? spawn(init.shell, [...(init.shellArgs ?? ["-c"]), command], { cwd, env: init.env ?? {}, detached: !windows, stdio })
          : spawn(command, { cwd, env: init.env ?? {}, detached: !windows, shell: true, stdio });
      }
    } catch (spawnErr) {
      const msg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
      if (msg) capture(Buffer.from(`${msg}\n`, "utf8"));
      result = Promise.resolve({ exitCode: null, signal: null });
      void finish("supervisor_error");
      return;
    } finally {
      if (stdinFd !== undefined) {
        try { closeSync(stdinFd); } catch {}
      }
      if (!windows && init.stdinPath) {
        try { unlinkSync(init.stdinPath); } catch {}
      }
    }
    drained = new Promise(resolve => {
      child!.once("close", () => resolve());
      child!.once("error", () => resolve());
    });
    result = new Promise(resolve => {
      child!.once("error", (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg) capture(Buffer.from(`${msg}\n`, "utf8"));
        resolve({ exitCode: null, signal: null });
        void finish("supervisor_error");
      });
      child!.once("exit", (exitCode, signal) => {
        resolve({ exitCode, signal });
        void finish(null);
      });
    });
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    timer = setTimeout(() => void finish("timeout"), killAfterMs);
    if (child.pid !== undefined) {
      emit({ type: "ready", jobId, pid: child.pid, pgid: windows ? null : child.pid, socketPath });
    }
  });
  server.once("close", () => {
    if (!windows) {
      try { unlinkSync(socketPath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  });

  return {
    commit() {
      if (!init.requestSurvive || policy !== "attached" || shutdown || !child?.pid) return;
      handoff = {
        ...metadata, policy: "survive", token, socketPath, pid: child.pid, pgid: windows ? null : child.pid,
        committedAt: Date.now(), adoptions: [...adoptions],
        ...(init.coldWake ? { coldWake: true } : {}),
      };
      writeReceipt(handoffPath, handoff);
      policy = "survive";
      emit({ type: "committed", handoffPath });
    },
    disconnect() {
      parentClosed = true;
      if (child && policy === "attached") void finish("host_exit");
    },
    fail() {
      process.exitCode = 1;
      parentClosed = true;
      if (child) void finish("supervisor_error");
    },
  };
}

let job: ReturnType<typeof supervise> | undefined;
const disconnect = () => job?.disconnect();
process.stdout.on("error", () => {});
process.stdin.on("end", disconnect);
process.stdin.on("close", disconnect);
process.stdin.on("error", disconnect);
readJsonLines(process.stdin, value => {
  if (!job) job = supervise(value as SupervisorInit);
  else if ((value as ParentMessage).type === "commit_survive") job.commit();
}, error => {
  process.stderr.write(`${error}\n`);
  process.exitCode = 1;
  job?.fail();
  process.stdin.destroy();
});
