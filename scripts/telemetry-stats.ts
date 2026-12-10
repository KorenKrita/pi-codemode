#!/usr/bin/env bun
/**
 * Offline friction & arg-repair telemetry summary for pi-codemode.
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

const cells = events.filter((e) => e.event === "cell_summary");
const repairs = events.filter((e) => e.event === "arg_repair");
const norms = events.filter((e) => e.event === "schema_normalize");
const toolFails = events.filter((e) => e.event === "tool_failure");
const lookups = events.filter((e) => e.event === "discovery_lookup");
const life = events.filter((e) => e.event === "runtime_lifecycle");
const vmViews = events.filter((e) => e.event === "ephemeral_vm_view");

const okCells = cells.filter((c) => c.ok).length;
const truncCells = cells.filter((c) => c.truncated).length;
const compactedCells = cells.filter((c) => c.truncationMode === "compacted").length;

console.log(`=== pi-codemode telemetry (last ${days}d | ${events.length} events | ${dir}) ===`);
console.log(
  `\n[1] Cells: ${cells.length} total | ${okCells} ok (${cells.length ? ((okCells / cells.length) * 100).toFixed(1) : "0.0"}%) | ${truncCells} truncated | ${compactedCells} lossless-compacted`,
);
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

console.log(`\n[4] Nested tool_failure events (incl. caught): ${toolFails.length}`);
if (toolFails.length > 0) {
  console.log(
    "    Top failures:",
    topCounts(toolFails.map((f) => `${f.toolName}${f.errorCode ? `:${f.errorCode}` : ""}${f.immediate ? "[imm]" : ""}`)),
  );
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