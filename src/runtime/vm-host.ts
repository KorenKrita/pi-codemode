import { Worker } from "node:worker_threads";
import {
  CTRL_BUFFER_INTS,
  CTRL_CANCEL_SEQ_SLOT,
  CTRL_CANCEL_SLOT,
  CTRL_INTERRUPT_REASON_SLOT,
  INTERRUPT_CANCELLED,
  type HostToParentMessage,
  type ParentToHostMessage,
} from "./protocol.ts";

/**
 * Isolated JIT child host process (prefers external `bun`, falls back to `BUN_BE_BUN=1 <process.execPath>`).
 *
 * The main thread ONLY relays IPC and flips the `SharedArrayBuffer` cancel bit
 * via `Atomics.store`, so synchronous infinite loops or microtask drains inside
 * QuickJS (running on the Worker thread) can never block cancellation delivery.
 */
const ctrlSab = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * CTRL_BUFFER_INTS);
const ctrl = new Int32Array(ctrlSab);

const workerUrl = new URL("./vm-worker.ts", import.meta.url);
const worker = new Worker(workerUrl, {
  workerData: { ctrlSab },
});

function sendToParent(msg: HostToParentMessage): void {
  if (typeof process.send !== "function") return;
  try {
    process.send(msg);
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    console.error(`[pi-codemode vm-host] IPC send failed: ${errText}`);
    if (msg.type === "response") {
      try {
        process.send({
          type: "response",
          reqId: msg.reqId,
          ok: false,
          error: `Failed to serialize VM response: ${errText}`,
        } satisfies HostToParentMessage);
      } catch {
        // Give up only if the IPC channel itself is broken.
      }
    }
  }
}

worker.on("message", (msg: HostToParentMessage) => {
  sendToParent(msg);
});

worker.on("error", (err) => {
  console.error(`[pi-codemode vm-host] worker error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});

let shuttingDown = false;
let currentCellSeq = 0;

worker.on("exit", (code) => {
  if (shuttingDown) return;
  if (code !== 0) {
    console.error(`[pi-codemode vm-host] worker exited with code ${code}`);
    process.exit(code);
  }
});

process.on("message", (msg: ParentToHostMessage) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "cancel_cell") {
    Atomics.store(ctrl, CTRL_CANCEL_SEQ_SLOT, currentCellSeq);
    Atomics.store(ctrl, CTRL_INTERRUPT_REASON_SLOT, INTERRUPT_CANCELLED);
    Atomics.store(ctrl, CTRL_CANCEL_SLOT, 1);
    worker.postMessage({ type: "cancel_wakeup" });
    return;
  }
  if (msg.type === "run_cell") {
    const cellSeq = ++currentCellSeq;
    worker.postMessage({ ...msg, cellSeq });
    return;
  }
  worker.postMessage(msg);
  if (msg.type === "dispose") {
    shuttingDown = true;
    setTimeout(() => {
      void worker.terminate().catch(() => {}).finally(() => process.exit(0));
    }, 100);
  }
});

process.on("disconnect", () => {
  shuttingDown = true;
  Atomics.store(ctrl, CTRL_CANCEL_SLOT, 1);
  void worker.terminate().catch(() => {}).finally(() => process.exit(0));
});
