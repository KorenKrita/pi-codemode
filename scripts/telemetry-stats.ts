#!/usr/bin/env bun
/**
 * Offline friction, arg-repair and stage timing summary for pi-codemode.
 * Usage: bun scripts/telemetry-stats.ts [days=7] [telemetryDir]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const days = Math.max(1, Number(process.argv[2] ?? 7) || 7);
const dir =
  process.argv[3] ||
  join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "codemode", "telemetry");

if (!existsSync(dir)) {
  console.log(`No telemetry directory found at ${dir}`);
  process.exit(0);
}

const cutoff = Date.now() - days * 86_400_000;
const files = readdirSync(dir)
  .filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f))
  .sort();

const events: Array<Record<string, any>> = [];
for (const f of files) {
  const raw = readFileSync(join(dir, f), "utf8");
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const t = Date.parse(obj.ts);
      if (Number.isFinite(t) && t >= cutoff) events.push(obj);
    } catch {}
  }
}

function topCounts(items: string[], limit = 8): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const x of items) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

function isMeasurement(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
}

function formatLatencySummary(values: number[]): string {
  return `p50=${percentile(values, 0.5)}ms | p95=${percentile(values, 0.95)}ms | p99=${percentile(values, 0.99)}ms`;
}

const cells = events.filter((e) => e.event === "cell_summary");
const repairs = events.filter((e) => e.event === "arg_repair");
const norms = events.filter((e) => e.event === "schema_normalize");
const toolFails = events.filter((e) => e.event === "tool_failure");
const lookups = events.filter((e) => e.event === "discovery_lookup");
const life = events.filter((e) => e.event === "runtime_lifecycle");
const vmViews = events.filter((e) => e.event === "ephemeral_vm_view");
const modelHelpers = events.filter((e) => e.event === "model_helper");

const okCells = cells.filter((c) => c.ok).length;
const truncCells = cells.filter((c) => c.truncated).length;
const compactedCells = cells.filter((c) => c.truncationMode === "compacted").length;

console.log(`=== pi-codemode telemetry (last ${days}d | ${events.length} events | ${dir}) ===`);
console.log(
  `\n[1] Cells: ${cells.length} total | ${okCells} ok (${cells.length ? ((okCells / cells.length) * 100).toFixed(1) : "0.0"}%) | ${truncCells} truncated | ${compactedCells} lossless-compacted`,
);
const normalCells = cells.filter((c) => !c.terminalControl && !c.skippedByLatch && isMeasurement(c.elapsedMs));
const terminalCells = cells.filter((c) => Boolean(c.terminalControl) && isMeasurement(c.elapsedMs));
if (normalCells.length > 0) {
  console.log(`    Latency (normal n=${normalCells.length}): ${formatLatencySummary(normalCells.map((c) => c.elapsedMs))}`);
}
if (terminalCells.length > 0) {
  console.log(
    `    Latency (terminalControl n=${terminalCells.length}): ${formatLatencySummary(terminalCells.map((c) => c.elapsedMs))}`,
  );
  console.log("    By terminalControl:", topCounts(terminalCells.map((c) => String(c.terminalControl))));
}
const truncBreakdown = cells
  .filter((c) => typeof c.truncationMode === "string")
  .map((c) => `${c.truncationMode}${c.truncationDetail ? `:${c.truncationDetail}` : ""}${c.autoPaged ? "[paged]" : ""}`);
if (truncBreakdown.length > 0) {
  console.log("    Truncation modes:", topCounts(truncBreakdown));
}
function classifyCellErrorLabel(c: Record<string, any>): string {
  const kind = String(c.errorKind ?? "unknown");
  const head = String(c.errorHead ?? "");
  if (kind === "wrap") {
    if (head.includes("Cannot declare reserved internal identifier")) return "wrap:reserved_internal";
    if (head.includes("Cannot declare reserved host identifier")) return "wrap:reserved_host";
    if (head.startsWith("SyntaxError")) return "wrap:syntax";
    if (/raw block|RAW_BLOCK/i.test(head)) return "wrap:raw_block";
    return "wrap:other";
  }
  if (
    kind === "runtime" &&
    !c.errorCode &&
    !c.failedToolName &&
    /^SyntaxError:\s*(?:unexpected token:|Expected property name|Unexpected end of JSON|JSON\.parse)/i.test(head)
  ) {
    return "runtime:JSON_PARSE(inferred)";
  }
  return `${kind}${c.errorCode ? `:${c.errorCode}` : ""}${c.failedToolName ? `@${c.failedToolName}` : ""}`;
}

if (cells.length > okCells) {
  console.log(
    "    Top cell errors:",
    topCounts(cells.filter((c) => !c.ok).map(classifyCellErrorLabel)),
  );
  const heads = cells.filter((c) => !c.ok && typeof c.errorHead === "string" && c.errorHead.trim()).map((c) => String(c.errorHead));
  if (heads.length > 0) {
    console.log("    Recent cell error heads:");
    for (const h of heads.slice(-5)) console.log(`      - ${h}`);
  }
}
const postBarrierCells = cells.filter((c) => typeof c.postBarrierOk === "boolean");
if (postBarrierCells.length > 0) {
  const failures = postBarrierCells.filter((c) => !c.postBarrierOk);
  console.log(`    Post-barrier: ${postBarrierCells.length} measured | ${postBarrierCells.length - failures.length} ok | ${failures.length} failed`);
  const outputChars = postBarrierCells.map((c) => c.postBarrierOutputChars).filter(isMeasurement);
  if (outputChars.length > 0) {
    console.log(`    Post-barrier output (n=${outputChars.length}): p50=${percentile(outputChars, 0.5)} chars | p95=${percentile(outputChars, 0.95)} chars`);
  }
  if (failures.length > 0) {
    console.log("    Top post-barrier errors:", topCounts(failures.map((c) => classifyCellErrorLabel({
      errorKind: c.postBarrierErrorKind, errorCode: c.postBarrierErrorCode, failedToolName: c.postBarrierFailedToolName,
    }))));
  }
}
const allLint = cells.flatMap((c) => (Array.isArray(c.lintWarnings) ? c.lintWarnings : []));
if (allLint.length > 0) {
  console.log("    Top lint warnings:", topCounts(allLint, 5));
}

console.log(`\n[2] Arg Repair: ${repairs.length} attempts`);
if (repairs.length > 0) {
  console.log("    By decision:", topCounts(repairs.map((r) => String(r.decision))));
  console.log("    By replayOutcome:", topCounts(repairs.map((r) => String(r.replayOutcome))));
  console.log("    Top tools:", topCounts(repairs.map((r) => String(r.toolName))));
  console.log("    Recent 5 samples:");
  for (const r of repairs.slice(-5)) {
    console.log(
      `      - [${r.ts}] ${r.toolName} | decision=${r.decision} | replay=${r.replayOutcome} | ${r.elapsedMs}ms` +
        (r.rejectReason ? ` | reason=${r.rejectReason}` : ""),
    );
    console.log(`        before: ${r.rawArgs}`);
    if (r.repairedArgs) console.log(`        after:  ${r.repairedArgs}`);
  }
}

console.log(`\n[3] Deterministic schema_normalize hits: ${norms.length}`);
if (norms.length > 0) {
  console.log("    Top tools:", topCounts(norms.map((n) => `${n.toolName}(${n.rawKind})`)));
}

const readId = (value: unknown) => typeof value === "string" && value ? value : undefined;
function indexEvents(rows: Array<Record<string, any>>, keyOf: (row: Record<string, any>) => string | undefined) {
  const index = new Map<string, Array<Record<string, any>>>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    const group = index.get(key);
    if (group) group.push(row);
    else index.set(key, [row]);
  }
  return index;
}
const callIdOf = (row: Record<string, any>) => readId(row.toolCallId);
const cellsByCall = indexEvents(cells, callIdOf);
const cellsByExecution = indexEvents(cells, (c) => readId(c.executionId));
const legacyFailuresByCall = indexEvents(toolFails.filter((f) => !readId(f.executionId)), callIdOf);
const compatibleScope = (a: Record<string, any>, b: Record<string, any>) => ["sessionId", "procId"].every((key) => {
  const x = readId(a[key]);
  const y = readId(b[key]);
  return !x || !y || x === y;
});
const escapes = (c: Record<string, any>, f: Record<string, any>) => {
  const failureId = readId(f.failureCallId);
  return failureId
    ? (c.ok === false && c.failedCallId === failureId) || (c.postBarrierOk === false && c.postBarrierFailedCallId === failureId)
    : c.ok === false && (!c.failedToolName || c.failedToolName === f.toolName) && (!c.errorCode || c.errorCode === f.errorCode);
};

function cellForFailure(f: Record<string, any>): Record<string, any> | undefined {
  const executionId = readId(f.executionId);
  const callId = callIdOf(f);
  const failureId = readId(f.failureCallId);
  if (executionId) {
    const exact = cellsByExecution.get(executionId);
    const cell = exact?.length === 1 ? exact[0] : undefined;
    return failureId && cell && callId === callIdOf(cell) && compatibleScope(f, cell) ? cell : undefined;
  }
  if (!callId || (f.phase === "preflight" && (!readId(f.sessionId) || !failureId))) return undefined;
  const candidates = cellsByCall.get(callId)?.filter((c) => compatibleScope(f, c) &&
    (f.phase !== "preflight" || c.sessionId === f.sessionId));
  if (candidates?.length !== 1) return undefined;
  const cell = candidates[0]!;
  if (readId(cell.executionId) || cell.skippedByLatch) return undefined;
  // A retained summary can also be ambiguous when the same legacy failure ID
  // appears in multiple rows (e.g. at a report window edge).
  const ambiguous = legacyFailuresByCall.get(callId)?.some((other) => other !== f &&
    compatibleScope(f, other) && compatibleScope(cell, other) &&
    (failureId ? failureId === readId(other.failureCallId) :
      (escapes(cell, f) && escapes(cell, other)) ||
      (!readId(other.failureCallId) && f.toolName === other.toolName && f.errorCode === other.errorCode)));
  return ambiguous ? undefined : cell;
}

const uncaughtToolFails: Array<Record<string, any>> = [];
const caughtToolFails: Array<Record<string, any>> = [];
const escapedPreflight: Array<Record<string, any>> = [];
const caughtPreflight: Array<Record<string, any>> = [];
let unlinkedToolFails = 0;
let unlinkedPreflight = 0;
let probingReadEnoent = 0;
for (const f of toolFails) {
  const cell = cellForFailure(f);
  const escaped = cell !== undefined && escapes(cell, f);
  if (f.phase === "preflight") {
    if (escaped) escapedPreflight.push(f);
    else if (cell) caughtPreflight.push(f);
    else unlinkedPreflight += 1;
  } else if (escaped) {
    uncaughtToolFails.push(f);
  } else if (cell) {
    caughtToolFails.push(f);
    if (f.toolName === "read" && f.errorCode === "ENOENT") probingReadEnoent += 1;
  } else {
    unlinkedToolFails += 1;
  }
}
const formatToolFailKey = (f: Record<string, any>) =>
  `${f.toolName}${f.errorCode ? `:${f.errorCode}` : ""}${f.immediate ? "[imm]" : ""}`;
console.log(
  `\n[4] Nested tool_failure events: ${uncaughtToolFails.length + caughtToolFails.length + unlinkedToolFails} total | ${uncaughtToolFails.length} uncaught | ${caughtToolFails.length} caught (incl. ${probingReadEnoent} probing read:ENOENT)${unlinkedToolFails ? ` | ${unlinkedToolFails} unlinked` : ""}`,
);
if (uncaughtToolFails.length > 0) {
  console.log("    Top uncaught failures:", topCounts(uncaughtToolFails.map(formatToolFailKey)));
}
const nonProbingCaught = caughtToolFails.filter((f) => !(f.toolName === "read" && f.errorCode === "ENOENT"));
if (nonProbingCaught.length > 0) {
  console.log("    Top caught failures (excl. probing read:ENOENT):", topCounts(nonProbingCaught.map(formatToolFailKey)));
}
const preflightCount = escapedPreflight.length + caughtPreflight.length + unlinkedPreflight;
if (preflightCount > 0) {
  console.log(`    Preflight tool_failure events: ${preflightCount} total | ${escapedPreflight.length} escaped | ${caughtPreflight.length} caught | ${unlinkedPreflight} unlinked`);
  if (escapedPreflight.length > 0) console.log("    Top escaped preflight failures:", topCounts(escapedPreflight.map(formatToolFailKey)));
  if (caughtPreflight.length > 0) console.log("    Top caught preflight failures:", topCounts(caughtPreflight.map(formatToolFailKey)));
}
console.log(`\n[5] Discovery lookups: ${lookups.length}`);
if (lookups.length > 0) {
  console.log("    By helper:", topCounts(lookups.map((l) => String(l.helper))));
  const zeroHits = lookups.filter((l) => l.hitCount === 0);
  if (zeroHits.length > 0) {
    console.log("    Zero-hit queries:", topCounts(zeroHits.map((l) => `${l.helper}:${l.target ?? ""}`)));
  }
}

console.log(`\n[6] Runtime lifecycle events: ${life.length}`);
if (life.length > 0) {
  console.log("    By kind:", topCounts(life.map((l) => String(l.kind))));
  const details = life
    .filter((l) => l.reason || l.kind === "vm_branch_switch" || l.kind === "vm_compact_failed" || l.kind === "checkpoint_gap")
    .map((l) => `${l.kind}${l.reason ? `:${l.reason}` : l.detail ? `:${l.detail}` : ""}`);
  if (details.length > 0) {
    console.log("    Lifecycle breakdown:", topCounts(details));
  }
}

console.log(`\n[7] Ephemeral <codemode_vm> injections: ${vmViews.length}`);
if (vmViews.length > 0) {
  console.log(
    "    Breakdown:",
    topCounts(vmViews.map((v) => `${v.hasOneShot ? "oneShot" : "noOneShot"}+${v.degradationKind ?? "none"}`)),
  );
}

console.log(`\n[8] Model helpers (classify / llm): ${modelHelpers.length} calls`);
if (modelHelpers.length > 0) {
  const mhOk = modelHelpers.filter((m) => m.ok).length;
  const mhRetried = modelHelpers.filter((m) => m.retried).length;
  const mhTotalTokens = modelHelpers.reduce((sum, m) => sum + (Number(m.usage?.totalTokens) || 0), 0);
  const mhLatencies = modelHelpers.filter((m) => typeof m.elapsedMs === "number").map((m) => m.elapsedMs);
  console.log(
    `    ${mhOk}/${modelHelpers.length} ok (${((mhOk / modelHelpers.length) * 100).toFixed(1)}%) | ${mhRetried} retried | totalTokens=${mhTotalTokens} | ${formatLatencySummary(mhLatencies)}`,
  );
  console.log("    By helper:model:", topCounts(modelHelpers.map((m) => `${m.helper}:${m.model}`)));
  const mhErrs = modelHelpers.filter((m) => !m.ok);
  if (mhErrs.length > 0) {
    console.log("    Errors:", topCounts(mhErrs.map((m) => `${m.helper}:${m.errorCode ?? "unknown"}`)));
  }
}

function timingPercentiles(label: string, samples: number[]): void {
  if (samples.length === 0) return;
  const display = (p: number) => {
    const value = percentile(samples, p);
    return value > 0 && value < 0.01 ? "<0.01" : Number(value.toFixed(2));
  };
  console.log(`    ${label} (n=${samples.length}): p50=${display(0.5)}ms | p95=${display(0.95)}ms`);
}

const timings = events.filter((e) => e.event === "tool_timing");
if (timings.length > 0) {
  console.log("\n[9] Tool and checkpoint timing (nested wall spans; not additive)");
  const controllers = timings.filter((e) => e.boundary === "controller");
  const receipts = timings.filter((e) => e.boundary === "pi_receipt");
  const completed = controllers.filter((e) => e.outcome !== "skipped");
  console.log(`    Controller calls: ${completed.length} entered | ${controllers.length - completed.length} skipped by latch`);
  const timingPairKey = (row: Record<string, any>) => {
    const ids = [row.sessionId, row.procId, row.toolCallId].map(readId);
    return ids.every(Boolean) ? JSON.stringify(ids) : undefined;
  };
  const receiptsByPair = indexEvents(receipts, timingPairKey);
  const cellForReceipt = (receipt: Record<string, any>) => {
    const candidates = cellsByCall.get(receipt.toolCallId)
      ?.filter((c) => readId(c.sessionId) === readId(receipt.sessionId) && c.procId === receipt.procId);
    return candidates?.length === 1 ? candidates[0] : undefined;
  };
  const receiptWall: number[] = [];
  const outsideRunner: number[] = [];
  for (const receipt of receipts) {
    if (!isMeasurement(receipt.piExecuteMs)) continue;
    const cell = cellForReceipt(receipt);
    if (cell?.skippedByLatch) continue;
    receiptWall.push(receipt.piExecuteMs);
    // Compare matched per-call values, not unrelated percentiles. A rounded or
    // incomplete sample that cannot establish the gap does not contribute.
    const key = timingPairKey(receipt);
    if (key && receiptsByPair.get(key)?.length === 1 && cell && isMeasurement(cell.elapsedMs) && receipt.piExecuteMs >= cell.elapsedMs) {
      outsideRunner.push(receipt.piExecuteMs - cell.elapsedMs);
    }
  }
  timingPercentiles("Pi execute", receiptWall);
  timingPercentiles("Pi execute minus cell_summary.elapsedMs", outsideRunner);

  const storeFields = [
    ["storeLockWaitMs", "Store queue + lock acquire"],
    ["storeKeyMs", "Store key lookup"],
    ["storeGzipMs", "Store gzip"],
    ["storeEncryptWriteMs", "Store encryption + atomic write"],
    ["storePruneMs", "Store prune"],
  ] as const;
  for (const [field, label] of [
    ["controllerWallMs", "Controller wall"],
    ["runnerWallMs", "Runner wall"],
    ["vmRunMs", "VM run IPC"],
    ["afterRunnerMs", "After runner"],
    ["compactionMs", "Post-cell compaction"],
    ["staleCheckMs", "Stale check"],
    ["checkpointPrepareMs", "Checkpoint prepare"],
    ["snapshotRpcMs", "Snapshot export IPC"],
    ["snapshotSerializeMs", "VM snapshot capture + serialization"],
    ["portableExportMs", "VM portable JSON export"],
    ["snapshotGzipMs", "VM snapshot gzip"],
    ["snapshotInflateMs", "Host snapshot inflate (hash mismatch)"],
    ["fallbackPortableRpcMs", "Data-only fallback export IPC"],
    ["fallbackPortableExportMs", "Data-only fallback portable JSON export"],
    ...storeFields,
  ] as const) {
    timingPercentiles(label, completed.map((e) => e[field]).filter(isMeasurement));
  }
  const prepareOutcomes = completed.map((e) => e.checkpointPrepareOutcome).filter((value) => typeof value === "string");
  if (prepareOutcomes.length > 0) console.log("    Checkpoint prepare outcomes:", topCounts(prepareOutcomes));
  for (const boundary of ["turn_end", "barrier_flush"]) {
    const commits = timings.filter((e) => e.boundary === boundary);
    if (commits.length === 0) continue;
    const committed = commits.filter((e) => e.outcome === "committed").length;
    console.log(`    ${boundary} commits: ${commits.length} attempted | ${committed} committed | ${commits.length - committed} gaps`);
    timingPercentiles("Checkpoint commit", commits.map((e) => e.checkpointCommitMs).filter(isMeasurement));
    for (const [field, label] of storeFields) timingPercentiles(label, commits.map((e) => e[field]).filter(isMeasurement));
  }
}