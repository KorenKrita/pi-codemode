import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createPiCodemodeExtension, type SessionController } from "../src/index.ts";
import type { ActiveKeepHelper, KeepBranchEntry } from "../src/continuity/index.ts";
import {
  AssistantBatchLatch,
  BATCH_LATCH_SKIPPED_TEXT,
  CellRunner,
  type NestedToolExecutor,
} from "../src/execution/index.ts";
import {
  FileMutationQueue,
  UndoStore,
  readLocalFileWithHash,
  writeIfLocal,
} from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

type EditTestMode = "allow" | "block" | "approval" | "stale" | "stale-ambiguity" | "redact" | "strip" | "format-hex";

async function withEditPolicyHost(check: (host: {
  dir: string; abs: string; original: string; next: string; calls: string[]; setMode: (mode: EditTestMode) => void; miss: string;
  run: (id: string, code: string) => Promise<{ ok: boolean; text: string; post?: { ok: boolean; text: string }; nested?: unknown }>;
  telemetry: () => Promise<string>;
  readResults: Array<{ executed: boolean }>;
  formattedHex: string[];
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cm-edit-preflight-"));
  const agentDir = join(dir, "agent");
  const telemetryDir = join(dir, "telemetry");
  await mkdir(agentDir);
  const path = "sample.txt";
  const abs = join(dir, path);
  const original = "heading\r\n  const greeting = 'SYNTHETIC_FILE_ONLY';\r\nend\r\n";
  const next = "heading\r\n  const greeting = 'SYNTHETIC_CHANGED';\r\nend\r\n";
  await writeFile(abs, original);
  let mode: EditTestMode = "allow";
  const calls: string[] = [];
  const readResults: Array<{ executed: boolean }> = [];
  const formattedHex: string[] = [];
  const captureNested = new Map<string, unknown>();
  let getNested: (id: string) => unknown = () => undefined;
  const policy: ExtensionFactory = (pi) => {
    pi.registerTool({ name: "synthetic_cross", label: "Cross", description: "Synthetic barrier", parameters: Type.Object({}),
      async execute() { return { content: [{ type: "text", text: "crossed" }], details: { preserveVm: false } }; } });
    pi.on("tool_call", async (event) => {
      if (event.toolName !== "read" && event.toolName !== "edit") return;
      expect(event.parentToolCallId).toBeDefined();
      calls.push(event.toolName);
      if (event.toolName !== "read") return;
      if (mode === "block") return { block: true, reason: "Policy does not allow this read" };
      if (mode === "approval") await new Promise<void>(() => {});
    });
    pi.on("tool_result", (event) => {
      if (event.toolName === "codemode") captureNested.set(event.toolCallId, getNested(event.toolCallId));
      if (event.toolName !== "read" || event.isError) return;
      if (mode === "format-hex" && event.input.hex === true && event.input.path === "formatted.txt") {
        const data = event.structuredContent;
        const hex = data && typeof data === "object" && "hex" in data ? data.hex : undefined;
        if (typeof hex === "string") formattedHex.push(hex);
        return { content: event.content.map((part) => part.type === "text"
          ? { ...part, text: part.text.replace(/(..)(?=..)/g, "$1 ") } : part) };
      }
      if (mode === "redact") return {
        content: [{ type: "text", text: "[redacted]" }], structuredContent: event.structuredContent,
      };
      if (mode === "strip") return { content: event.content };
    });
    pi.on("tool_execution_end", (event) => {
      if (event.parentToolCallId && event.toolName === "read") readResults.push({ executed: typeof event.durationMs === "number" });
    });
    pi.on("tool_result", async (event) => {
      if (event.toolName === "read" && !event.isError) {
        if (mode === "stale") await writeFile(abs, next);
        if (mode === "stale-ambiguity") await writeFile(abs, next + "aaaa");
      }
    });
  };
  let controller: SessionController | undefined;
  const factory = createPiCodemodeExtension({ settings: { codemode: {
    baseDir: join(dir, "codemode"), snapshots: "off",
    toolAdapters: [{ tool: "synthetic_cross", global: "cross", kind: "barrier" }], telemetry: { enabled: true, dir: telemetryDir },
  } } });
  const settingsManager = SettingsManager.inMemory({ enableAnalytics: false, enableInstallTelemetry: false });
  const loader = new DefaultResourceLoader({
    cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
    noThemes: true, noContextFiles: true, extensionFactories: [policy, (pi) => { controller = factory(pi).controller; }],
  });
  await loader.reload();
  const sm = SessionManager.create(dir, join(dir, "sessions"));
  const { session } = await createAgentSession({ cwd: dir, agentDir, settingsManager,
    resourceLoader: loader, sessionManager: sm });
  try {
    const extensionErrors: string[] = [];
    await session.bindExtensions({ onError: (event) => extensionErrors.push(event.error) });
    // Invoke Pi's real nested pipeline directly with an inert assistant message; no provider calls.
    Object.assign(session.agent.state, { messages: [{ role: "assistant", content: [], timestamp: 0 }] });
    const exec = session as unknown as {
      _executeNestedToolCall(parentId: string, name: string, args: unknown, options: {}): Promise<{
        result: { content: Array<{ text: string }>; details: { ok: boolean; postBarrier?: { ok: boolean; text: string } } }; isError: boolean;
      }>;
      _nestedToolCalls: { takeRecord(id: string): { calls?: unknown } | undefined };
    };
    getNested = (id) => exec._nestedToolCalls.takeRecord(id)?.calls;
    const run = async (id: string, code: string) => {
      calls.length = readResults.length = formattedHex.length = 0;
      const { result } = await exec._executeNestedToolCall(id, "codemode", { code }, {});
      const nested = captureNested.get(`${id}/1`);
      captureNested.delete(`${id}/1`);
      return { ok: result.details.ok, text: result.content[0]!.text, post: result.details.postBarrier, nested };
    };
    const miss = `await edit("sample.txt", "  const greeting = 'WRONG';", "replacement")`;
    await check({ dir, abs, original, next, calls, readResults, formattedHex, setMode: (nextMode) => { mode = nextMode; }, miss, run, telemetry: async () => {
      await controller!.telemetry.flush();
      return (await Promise.all((await readdir(telemetryDir)).map((file) => readFile(join(telemetryDir, file), "utf8")))).join("");
    } });
    expect(extensionErrors).toEqual([]);
  } finally {
    session.dispose();
    await controller?.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}

test("edit preflight diagnostics follow Pi read policy without an implicit nested read", async () => {
  await withEditPolicyHost(async ({ dir, abs, original, next, calls, setMode, miss, run, telemetry }) => {
    for (const state of ["block", "approval"] as const) {
      setMode(state);
      const denied = await run(`no-implicit-${state}`, `// @options: {"timeout_ms": 700}\ntry { ${miss}; } catch (e) { return e.code; }`);
      expect(denied.ok).toBe(true);
      expect(denied.text).toBe("EDIT_NO_MATCH");
      expect(calls).toEqual([]);
      expect(denied.nested).toBeDefined();
      expect(JSON.stringify(denied.nested)).not.toMatch(/"name":"read"|Policy does not allow/);
    }
    setMode("allow");
    const allowed = await run("allowed", `await read("sample.txt"); ${miss}`);
    expect(allowed.ok).toBe(false);
    expect(allowed.text).toContain("first difference at line 2, column 21");
    expect(allowed.text).toContain("SYNTHETIC_FILE_ONLY");
    expect(allowed.text).toMatch(/\[failed\] edit cell\.js:1:\d+/);
    expect(calls).toEqual(["read"]);
    expect(allowed.nested).toMatchObject({ calls: [{ name: "codemode" }, { name: "read" }] });
    expect(await readFile(abs, "utf8")).toBe(original);
    const separateCell = await run("separate-cell", miss);
    expect(separateCell.text).not.toMatch(/first difference|SYNTHETIC_FILE_ONLY/);
    expect(calls).toEqual([]);
    const sliced = await run("sliced", `await read("sample.txt", { offset: 1 }); ${miss}`);
    expect(sliced.text).not.toMatch(/first difference|SYNTHETIC_FILE_ONLY/);
    expect(calls).toEqual(["read"]);
    const preRead = await run("pre-read", `await read("sample.txt"); await cross({}); ${miss}`);
    expect(preRead.post?.ok).toBe(false);
    expect(preRead.post!.text).not.toMatch(/first difference|SYNTHETIC_FILE_ONLY/);
    expect(calls).toEqual(["read"]);

    for (const state of ["block", "stale", "redact", "strip"] as const) {
      setMode(state);
      const denied = await run(state, `try { await read("sample.txt"); } catch {} ${miss}`);
      expect(calls).toEqual(["read"]);
      expect(denied.ok).toBe(false);
      expect(denied.text).toContain("This edit wrote nothing");
      expect(denied.text).not.toMatch(/first difference|SYNTHETIC_FILE_ONLY|SYNTHETIC_CHANGED|\[redacted\]/);
      expect(denied.text.split("\n\nEffect ledger:", 1)[0]).not.toContain("Policy does not allow");
      expect(denied.text.includes("Policy does not allow")).toBe(state === "block");
      expect(await readFile(abs, "utf8")).toBe(state === "stale" ? next : original);
      await writeFile(abs, original);
    }

    setMode("allow");
    const sensitivePath = `short\nname token=SYNTHETIC_PATH_CREDENTIAL`;
    await writeFile(join(dir, sensitivePath), "const password = 'SYNTHETIC_EXCERPT_CREDENTIAL';\n");
    const sensitive = await run("sensitive", `await read(${JSON.stringify(sensitivePath)}); await edit(${JSON.stringify(sensitivePath)}, "const password = 'WRONG';", "")`);
    expect(sensitive.text).toContain("first difference at line 1");
    expect(sensitive.text).toContain("short?name token=[REDACTED]");
    expect(sensitive.text).not.toMatch(/SYNTHETIC_PATH_CREDENTIAL|SYNTHETIC_EXCERPT_CREDENTIAL|File excerpt/);
    expect(calls).toEqual(["read"]);
    const longPath = "a".repeat(240);
    await writeFile(join(dir, longPath), original);
    const long = await run("long", `await edit(${JSON.stringify(longPath)}, "no match here", "")`);
    expect(long.text).not.toContain("a".repeat(101));
    expect(long.text).toContain("...");
    const unique = await run("unique", `await edit("sample.txt", "heading", "new heading")`);
    expect(unique.ok).toBe(true);
    expect(calls).toEqual(["edit"]);
    expect(await readFile(abs, "utf8")).toBe(original.replace("heading", "new heading"));
    await writeFile(abs, original);
    const crlfMiss = `await edit("sample.txt", "heading\\n  const", "replacement")`;
    const crlf = await run("crlf", `await read("sample.txt"); ${crlfMiss}`);
    expect(crlf.ok).toBe(false);
    expect(crlf.text).toContain("Line endings differ: match using \\r\\n for the CRLF lines.");
    expect(crlf.text.match(/match using/g)).toHaveLength(1);
    expect(calls).toEqual(["read"]);
    const catchCrlf = `try { ${crlfMiss}; } catch (e) { return e.code + ": " + String(e); }`;
    const crlfCaught = await run("crlf-caught", `await write("sample.txt", ${JSON.stringify(original)}); ${catchCrlf}`);
    expect(crlfCaught.ok).toBe(true);
    expect(crlfCaught.text).toContain("EDIT_NO_MATCH");
    expect(crlfCaught.text).not.toMatch(/CRLF|match using|sample\.txt/);
    expect(crlfCaught.text).not.toMatch(/first difference|File excerpt|SYNTHETIC_FILE_ONLY/);
    expect(calls).toEqual([]);
    const nearCaught = await run("near-caught", `await read("sample.txt"); try { ${miss}; } catch (e) { return String(e); }`);
    expect(nearCaught.text).not.toMatch(/first difference|File excerpt|SYNTHETIC_FILE_ONLY|CRLF/);
    setMode("block");
    expect((await run("crlf-block", crlfMiss)).text).not.toContain("match using \\r\\n");
    const crlfDenied = await run("crlf-caught-block", catchCrlf);
    expect(crlfDenied.ok).toBe(true);
    expect(crlfDenied.text).toContain("no match in original text");
    expect(crlfDenied.text).not.toMatch(/CRLF|match using|Policy does not allow/);
    expect(calls).toEqual([]);

    setMode("allow");
    const manyLines = "filler\n".repeat(20_000);
    const duplicates = manyLines + "aaa\r\naaaa\r\naa\r\n";
    const overlap = `try { await edit("sample.txt", "aa", "X"); } catch (e) { return e.code + ": " + e.message; }`;
    await writeFile(abs, duplicates);
    const ambiguous = await run("ambiguous", `await write("sample.txt", ${JSON.stringify(duplicates)}); ${overlap}`);
    expect(ambiguous.ok).toBe(true);
    expect(ambiguous.text).toContain("EDIT_NOT_UNIQUE: Edit 1: match is not unique");
    expect(ambiguous.text).not.toMatch(/found 6 matches|at lines|sample\.txt/);
    expect(calls).toEqual([]);
    const ambiguousRead = await run("ambiguous-read", `await read("sample.txt"); await edit("sample.txt", "aa", "X");`);
    expect(ambiguousRead.ok).toBe(false);
    expect(ambiguousRead.text).toContain("found 6 matches at lines 20001, 20001, 20002, 20002, 20002, ....");
    expect(await readFile(abs, "utf8")).toBe(duplicates);
    for (const state of ["block", "stale-ambiguity", "redact", "strip"] as const) {
      setMode(state);
      const unavailable = await run(`ambiguous-${state}`, `try { await read("sample.txt"); } catch {} ${overlap}`);
      expect(unavailable.ok).toBe(true);
      expect(unavailable.text).toContain("match is not unique");
      expect(unavailable.text).not.toMatch(/matches at lines|found 6|20001|\[redacted\]/);
      expect(unavailable.text.split("\n\nEffect ledger", 1)[0]).not.toContain("Policy does not allow");
      expect(unavailable.text.includes("Policy does not allow")).toBe(state === "block");
      expect(calls).toEqual(["read"]);
      expect(await readFile(abs, "utf8")).toBe(state === "stale-ambiguity" ? next + "aaaa" : duplicates);
      await writeFile(abs, duplicates);
    }
    setMode("allow");
    const indented = "        const label = 1;\n";
    await writeFile(abs, manyLines + indented);
    const indentMiss = 'await edit("sample.txt", "        const label = 2;", "")';
    const nearby = await run("indented", `await read("sample.txt"); ${indentMiss}`);
    expect(nearby.text).toContain("first difference at line 20001, column 23");
    expect(calls).toEqual(["read"]);
    await writeFile(abs, manyLines + indented + indented.replace("1", "3"));
    expect((await run("tied", `await read("sample.txt"); ${indentMiss}`)).text).not.toContain("first difference");
    expect(calls).toEqual(["read"]);
    await writeFile(abs, original + "x".repeat(512 * 1024));
    const capped = await run("capped", miss);
    expect(capped.text).toContain("This edit wrote nothing");
    expect(capped.text).not.toContain("first difference");
    expect(calls).toEqual([]);
    await writeFile(abs, original);
    const batch = await run("batch", `await read("sample.txt"); await edit("sample.txt", [["heading", "new heading"], ["  const greeting = 'WRONG';", "replacement"]])`);
    expect(batch.text).toContain("Edit 2: no match");
    expect(batch.text).toContain("No replacements in this batch were applied");
    expect(calls).toEqual(["read"]);
    expect(await readFile(abs, "utf8")).toBe(original);
    const multi = await run("multi", `await edit("sample.txt", "heading", "changed");
      try { ${miss}; } catch (e) { if (e.code !== "EDIT_NO_MATCH" || e.toolName !== "edit") throw e; }
      ${miss};`);
    expect(multi.text).toContain("1 confirmed file mutation receipt");
    expect(multi.text).toContain("This edit wrote nothing");
    expect(calls).toEqual(["edit"]);
    expect(await readFile(abs, "utf8")).toBe(original.replace("heading", "changed"));

    const data = await telemetry();
    expect(data).not.toMatch(/SYNTHETIC_FILE_ONLY|SYNTHETIC_CHANGED|sample\.txt|first difference|matches at lines/);
    const events = data.trim().split("\n").map((line) => JSON.parse(line));
    const multiSummary = events.find((e) => e.event === "cell_summary" && e.toolCallId.startsWith("multi/"));
    const multiFailures = events.filter((e) => e.event === "tool_failure" && e.toolCallId.startsWith("multi/"));
    expect(multiFailures).toHaveLength(2);
    expect(multiFailures[0].failureCallId).not.toBe(multiFailures[1].failureCallId);
    expect(multiFailures[1]).toMatchObject({ phase: "preflight", immediate: false, status: "failed", toolName: "edit", op: "edit", errorCode: "EDIT_NO_MATCH", errorHead: "Edit preflight failed" });
    expect(multiSummary).toMatchObject({ ok: false, failedCallId: multiFailures[1].failureCallId, errorHead: "Edit preflight failed" });
    expect(events.find((e) => e.event === "tool_failure" && e.toolCallId.startsWith("batch/"))?.op).toBe("edit_batch");
  });
});

test("wrapped edit preflight errors do not add the diagnostic path to telemetry", async () => {
  await withEditPolicyHost(async ({ setMode, miss, run, telemetry }) => {
    setMode("block");
    const wrapped = await run("wrapped", `try { ${miss}; } catch (e) { throw new Error("Could not update template: " + e.message); }`);
    expect(wrapped.ok).toBe(false);
    expect(wrapped.text.split("\n", 1)[0]).not.toContain("sample.txt");
    const events = (await telemetry()).trim().split("\n").map((line) => JSON.parse(line));
    const summary = events.find((e) => e.event === "cell_summary" && e.toolCallId.startsWith("wrapped/"));
    expect(summary.errorHead).toContain("Could not update template: Edit 1");
    expect(summary.errorHead).not.toContain("sample.txt");
    setMode("allow");
    const fromRead = await run("wrapped-with-read", `await read("sample.txt");
      try { ${miss}; } catch (e) { throw new Error("Could not update template: " + e.message); }`);
    expect(fromRead.ok).toBe(false);
    expect(fromRead.text).not.toMatch(/first difference|File excerpt|SYNTHETIC_FILE_ONLY|Edit path:/);
    expect(await telemetry()).not.toMatch(/first difference|SYNTHETIC_FILE_ONLY/);
  });
});

test("edit failure counts distinct same-path edit and undo operations, not duplicate undo receipts", async () => {
  await withEditPolicyHost(async ({ abs, original, miss, run }) => {
    const undoCount = await run("undo-count", `await edit("sample.txt", "heading", "first");
      await edit("sample.txt", "first", "second"); await undo("sample.txt"); ${miss};`);
    expect(undoCount.text).toContain("3 confirmed file mutation receipts");
    expect(undoCount.text).not.toContain("4 confirmed file mutation receipts");
    expect(await readFile(abs, "utf8")).toBe(original.replace("heading", "first"));
  });
});

test("read.hex dispatch after a barrier emits and correlates one failed effect", async () => {
  await withEditPolicyHost(async ({ calls, run, telemetry }) => {
    const ok = await run("hex-ok", `await cross({}); return await read.hex("sample.txt", { maxBytes: 4 });`);
    expect(ok.post?.text).toBe("68656164");
    expect(calls).toEqual(["read"]);
    const hex = await run("hex-cross", `await cross({}); await read.hex("missing.bin");`);
    expect(hex.ok).toBe(true);
    expect(hex.post?.ok).toBe(false);
    expect(hex.post?.text).toMatch(/\[failed\] read\.hex/);
    expect(calls).toEqual(["read"]);
    const events = (await telemetry()).trim().split("\n").map((line) => JSON.parse(line));
    const hexFailure = events.filter((e) => e.event === "tool_failure" && e.toolCallId.startsWith("hex-cross/"));
    expect(hexFailure).toHaveLength(1);
    expect(hexFailure[0]).toMatchObject({ toolName: "read.hex", errorCode: "ENOENT" });
    expect(events.find((e) => e.event === "cell_summary" && e.toolCallId.startsWith("hex-cross/"))).toMatchObject({
      ok: true, postBarrierErrorCode: "ENOENT", postBarrierFailedToolName: "read.hex", postBarrierFailedCallId: hexFailure[0].failureCallId,
    });
  });
});

const aliasFixture = "\ufefftitle\r\n  const banner = 'SYNTHETIC_FILE_ONLY';\r\nend\r\n";
const aliasMiss = `await edit("sample-a4.txt", "  const banner = 'WRONG';", "replacement");`;

test("edit preflight uses a full read via an equivalent relative path", async () => {
  await withEditPolicyHost(async ({ dir, calls, run }) => {
    const path = join(dir, "sample-a4.txt");
    await writeFile(path, aliasFixture);
    const full = await run("a6-alias", `if (await read("./sample-a4.txt") !== ${JSON.stringify(aliasFixture)}) {
      throw new Error("Unexpected whole-file read bytes");
    } ${aliasMiss}`);
    expect(full.ok).toBe(false);
    expect(full.text).toContain("first difference at line 2, column 19");
    expect(calls).toEqual(["read"]);
    expect(await readFile(path)).toEqual(Buffer.from(aliasFixture));
    const range = await run("a6-alias-range", `await read("./sample-a4.txt", { offset: 2, limit: 1 }); ${aliasMiss}`);
    expect(range.ok).toBe(false);
    expect(range.text).toContain("This edit wrote nothing");
    expect(range.text).not.toMatch(/first difference|File excerpt/);
    expect(calls).toEqual(["read"]);
    expect(await readFile(path)).toEqual(Buffer.from(aliasFixture));
  });
});

test("edit preflight retains an authorized read across 64 additional explicit reads", async () => {
  await withEditPolicyHost(async ({ dir, calls, run }) => {
    const path = join(dir, "sample-a4.txt");
    await writeFile(path, aliasFixture);
    await Promise.all(Array.from({ length: 64 }, (_, i) => writeFile(join(dir, `fixture-${i}.txt`), `fixture ${i}\n`)));
    for (const n of [63, 64]) {
      const result = await run(`a6-eviction-${n}`, `await read("sample-a4.txt");
        for (let i = 0; i < ${n}; i++) await read("fixture-" + i + ".txt"); ${aliasMiss}`);
      expect(result.ok).toBe(false);
      expect(result.text).toContain("first difference at line 2, column 19");
      expect(calls).toEqual(Array(n + 1).fill("read"));
      expect(await readFile(path)).toEqual(Buffer.from(aliasFixture));
    }
  });
});

test("formatted read.hex without structured data correlates only its original error after a barrier", async () => {
  await withEditPolicyHost(async ({ dir, calls, run, telemetry, setMode, readResults, formattedHex }) => {
    await writeFile(join(dir, "formatted.txt"), "same");
    setMode("format-hex");
    const readHex = `await read.hex("formatted.txt");`;
    for (const [id, code] of [
      ["hex_formatted", readHex],
      ["hex_formatted_wrapped", `try { ${readHex} } catch (e) { throw new Error("could not read header: " + e.message, {cause:e}); }`],
    ] as const) {
      const result = await run(id, `await cross({}); ${code}`);
      expect(result.ok).toBe(true);
      expect(result.post?.ok).toBe(false);
      expect(result.post?.text).toMatch(/\[failed\] read\.hex/);
      expect(result.post?.text).toContain("structuredContent.hex was missing");
      expect(calls).toEqual(["read"]);
      expect(readResults).toEqual([{ executed: true }]);
      expect(formattedHex).toEqual(["73616d65"]);
      const events = (await telemetry()).trim().split("\n").map((s) => JSON.parse(s)).filter((e) => e.toolCallId === `${id}/1`);
      const failures = events.filter((e) => e.event === "tool_failure");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ toolName: "read.hex", failureCallId: "e2", errorCode: "BACKEND_UNSUPPORTED", status: "failed", immediate: false });
      const summary = events.find((e) => e.event === "cell_summary");
      expect(summary).toMatchObject({ ok: true, postBarrierOk: false, postBarrierErrorKind: "runtime", postBarrierOutputChars: result.post!.text.length });
      if (id === "hex_formatted") {
        expect(summary).toMatchObject({ postBarrierFailedToolName: "read.hex", postBarrierFailedCallId: "e2", postBarrierErrorCode: "BACKEND_UNSUPPORTED" });
      } else {
        expect(summary.postBarrierFailedToolName).toBeUndefined();
        expect(summary.postBarrierFailedCallId).toBeUndefined();
        expect(summary.postBarrierErrorCode).toBeUndefined();
      }
    }
  });
});

test("blocked read.hex after a barrier matches ordinary read policy classification", async () => {
  await withEditPolicyHost(async ({ dir, calls, run, telemetry, setMode, readResults }) => {
    await writeFile(join(dir, "private.txt"), "same");
    setMode("block");
    for (const tool of ["read", "read.hex"]) {
      const id = tool === "read.hex" ? "hex_blocked" : "read_blocked";
      const result = await run(id, `await cross({}); await ${tool}("private.txt");`);
      expect(result.ok).toBe(true);
      expect(result.post?.ok).toBe(false);
      expect(result.post?.text).toMatch(/\[blocked\] read(?:\.hex)? .*retry=do_not_retry/);
      expect(calls).toEqual(["read"]);
      expect(readResults).toEqual([{ executed: false }]);
      const events = (await telemetry()).trim().split("\n").map((s) => JSON.parse(s)).filter((e) => e.toolCallId === `${id}/1`);
      const failures = events.filter((e) => e.event === "tool_failure");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ toolName: tool, failureCallId: "e2", errorCode: "EACCES", status: "blocked", immediate: true });
      expect(events.find((e) => e.event === "cell_summary")).toMatchObject({
        ok: true, postBarrierOk: false, postBarrierFailedToolName: tool, postBarrierFailedCallId: "e2", postBarrierErrorCode: "EACCES",
      });
    }
  });
});

describe("DP8 src/execution: CellRunner end-to-end orchestration", () => {
  test("wires read/edit/modify/undoToken zero-leak, terminal ask latch, and keep() on real VmClient", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-exec-"));
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const queue = new FileMutationQueue();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
    const batchLatch = new AssistantBatchLatch();
    const sessionKv = new Map<string, unknown>();
    const keepMap = new Map<string, ActiveKeepHelper>();
    const recordedNestedCalls: Array<{ name: string; args: unknown }> = [];

    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => true,
      getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
      getToolSchema: () => undefined,
      async executeTool(name, args) {
        recordedNestedCalls.push({ name, args });
        const rec = (args ?? {}) as Record<string, unknown>;
        if (name === "read") {
          const abs = join(dir, String(rec.path));
          const info = await readLocalFileWithHash(abs);
          if (!info.exists || !info.bytes) return { isError: true, text: "ENOENT" };
          const text = info.bytes.toString("utf8");
          return { isError: false, text, structuredContent: { content: text, hash: info.hash } };
        }
        if (name === "write" || name === "edit") {
          const abs = join(dir, String(rec.path));
          const expectedHash = String(rec.expectedHash ?? "");
          if (typeof rec.undoToken === "string") {
            const target = undoStore.consumeUndoToken({
              token: rec.undoToken,
              sessionId: "sess-1",
              filePath: abs,
            });
            await writeIfLocal({
              filePath: abs,
              bytes: target.targetBytes,
              expectedHash: target.expectedHash,
              queue,
            });
            await undoStore.commitUndo(target.undoEntryIds);
            return { isError: false, text: "undone", structuredContent: { hash: target.targetHash } };
          }
          const bytes = Buffer.from(String(rec.content ?? ""), "utf8");
          const res = await writeIfLocal({ filePath: abs, bytes, expectedHash, queue });
          await undoStore.recordMutation({
            branchId: "br-1",
            filePath: abs,
            preHash: res.preHash,
            postHash: res.postHash,
            preBytes: res.preBytes,
          });
          return { isError: false, text: "wrote", structuredContent: { hash: res.postHash } };
        }
        return { isError: true, text: `unknown tool ${name}`, immediate: true };
      },
    };

    try {
      const sampleFile = join(dir, "sample.txt");
      await writeFile(sampleFile, "SECRET_PREIMAGE_ALPHA\r\nline2\n");

      const runner = new CellRunner({
        sessionId: "sess-1",
        branchId: "br-1",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch,
        sessionKvStore: sessionKv,
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => keepMap,
        appendKeepEntry: (entry: KeepBranchEntry) => {
          if (entry.type === "keep_set" && entry.source && entry.sha256) {
            keepMap.set(entry.name, {
              name: entry.name,
              source: entry.source,
              sha256: entry.sha256,
              revision: entry.revision,
            });
          }
        },
        nestedTools,
        onTerminalControl: async (req) => ({
          text: `TERMINAL:${req.kind}:vars=${req.vars.map((v) => v.name).join(",")}`,
        }),
      });

      // 1. modify preserving CRLF + LF, then undo via undoToken with ZERO plaintext in nestedCalls
      const r1 = await runner.run({
        toolCallId: "tc-1",
        assistantEntryId: "asst-1",
        source: `
          await modify("sample.txt", (s) => s.replace("SECRET_PREIMAGE_ALPHA", "UPDATED"));
          const afterMod = await read("sample.txt");
          const u = await undo("sample.txt", 1);
          const afterUndo = await read("sample.txt");
          ({ afterMod, afterUndo, undone: u.undone, hashMatch: u.hash === u.restoredHash, hasPreHash: typeof u.preHash === "string" && u.preHash !== u.hash, bytes: u.bytes, hasBom: u.hasBom, lineEndings: u.lineEndings })
        `,
      });
      expect(r1.ok).toBe(true);
      expect(r1.cellExec?.value).toMatchObject({
        undone: 1,
        hashMatch: true,
        hasPreHash: true,
        bytes: Buffer.byteLength("SECRET_PREIMAGE_ALPHA\r\nline2\n"),
        hasBom: false,
        lineEndings: "mixed",
      });
      const diskAfterUndo = await readFile(sampleFile, "utf8");
      expect(diskAfterUndo).toBe("SECRET_PREIMAGE_ALPHA\r\nline2\n");

      // CRITICAL PRIVACY ASSERTION: undo call to nested `write` MUST NOT contain plaintext preimage!
      const undoWriteCall = recordedNestedCalls.find(
        (c) => c.name === "write" && typeof (c.args as Record<string, unknown>).undoToken === "string",
      );
      expect(undoWriteCall).toBeDefined();
      expect(JSON.stringify(undoWriteCall)).not.toContain("SECRET_PREIMAGE_ALPHA");

      // 2. keep() pure helper registration
      // 2. keep() pure helper registration & cross-cell invocation
      const rKeep = await runner.run({
        toolCallId: "tc-keep",
        assistantEntryId: "asst-keep",
        source: `await keep("double", (n) => n * 2);`,
      });
      expect(rKeep.ok).toBe(true);
      expect(keepMap.has("double")).toBe(true);

      const rKeepUse = await runner.run({
        toolCallId: "tc-keep-use",
        assistantEntryId: "asst-keep-use",
        source: `double(21)`,
      });
      expect(rKeepUse.ok).toBe(true);
      expect(rKeepUse.text).toBe("42");
      // 3. Terminal ask() publishes prior binding, seals cell, latches assistant batch
      const rAsk = await runner.run({
        toolCallId: "tc-ask-1",
        assistantEntryId: "asst-batch",
        source: `
          const computedBeforeAsk = 777;
          await ask([{ question: "Ship?" }]);
          const neverReached = 888;
        `,
      });
      expect(rAsk.ok).toBe(true);
      expect(rAsk.text).toContain("TERMINAL:ask:");
      expect(rAsk.text).toContain("computedBeforeAsk");

      // Pre-queued sibling in same assistant batch is skipped by Batch Latch
      const rSibling = await runner.run({
        toolCallId: "tc-ask-2",
        assistantEntryId: "asst-batch",
        source: `1 + 1`,
      });
      expect(rSibling.skippedByLatch).toBe(true);
      expect(rSibling.text).toBe(BATCH_LATCH_SKIPPED_TEXT);

      // Next assistant turn works and retains computedBeforeAsk (published on seal!)
      const rNext = await runner.run({
        toolCallId: "tc-next",
        assistantEntryId: "asst-next",
        source: `[computedBeforeAsk, typeof globalThis.__cm_get("neverReached")]`,
      });
      expect(rNext.ok).toBe(true);
      expect(JSON.parse(rNext.text)).toEqual([777, "undefined"]);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preserves omitted optional arguments across JSON bridge (help(), searchTools(), preview/table/diff)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-optargs-"));
    const vm = new VmClient();
    const undoStore = new UndoStore({ storageMode: "memory" });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
    const batchLatch = new AssistantBatchLatch();

    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => true,
      getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
      getToolSchema: () => undefined,
      async executeTool(name) {
        return { isError: true, text: `unexpected tool ${name}`, immediate: true };
      },
    };

    try {
      const runner = new CellRunner({
        sessionId: "sess-opt",
        branchId: "br-opt",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch,
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({
          callable: [{ name: "advisor", description: "Ask advisor for a second opinion." }],
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools,
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const res = await runner.run({
        toolCallId: "tc-opt-1",
        assistantEntryId: "asst-opt-1",
        source: `
          const h = await help();
          const s = await searchTools("advisor");
          const p = await preview({ hello: "world" });
          const t = await table([{ a: 1, b: 2 }]);
          const d = await diff("line1\\n", "line2\\n");
          return { h, s, p, t, d };
        `,
      });
      expect(res.ok).toBe(true);
      const parsed = JSON.parse(res.text) as {
        h: string;
        s: Array<{ name: string }>;
        p: string;
        t: string;
        d: string;
      };
      expect(parsed.h).not.toContain('No help for "null"');
      expect(parsed.h).toContain("files");
      expect(parsed.s.some((item) => item.name === "advisor")).toBe(true);
      expect(typeof parsed.p).toBe("string");
      expect(typeof parsed.t).toBe("string");
      expect(typeof parsed.d).toBe("string");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preserves structured error fields for bash timeout/signal and edit/modify/undo failures", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-exec-errs-"));
    const vm = new VmClient();
    const undoStore = new UndoStore();
    const jobManager = new JobManager();
    const batchLatch = new AssistantBatchLatch();
    try {
      const target = join(dir, "sample.txt");
      await writeFile(target, "dup\ndup\n");
      const queue = new FileMutationQueue();
      const nestedTools: NestedToolExecutor = {
        executeTool: async (name, args) => {
          if (name === "bash") {
            return {
              isError: true,
              text: "Command failed (job=abc12345, exit_code=unknown, status=killed, killedBy=timeout, signal=SIGTERM):\npartial out",
            };
          }
          if (name === "write") {
            const p = args as { path: string; content?: string; contentBase64?: string; expectedHash?: string; undoToken?: string };
            if (p.undoToken) {
              const undoTarget = undoStore.consumeUndoToken({ token: p.undoToken, sessionId: "sess-errs", filePath: p.path });
              const res = await writeIfLocal({ filePath: p.path, bytes: undoTarget.targetBytes, expectedHash: undoTarget.expectedHash, queue });
              return { isError: false, text: "undone", structuredContent: { hash: res.postHash } };
            }
            const bytes = p.contentBase64 !== undefined ? Buffer.from(p.contentBase64, "base64") : Buffer.from(p.content ?? "", "utf8");
            const cur = await readLocalFileWithHash(p.path);
            const res = await writeIfLocal({ filePath: p.path, bytes, expectedHash: p.expectedHash ?? cur.hash, queue });
            await undoStore.recordMutation({
              branchId: "br-errs",
              filePath: p.path,
              preHash: res.preHash,
              postHash: res.postHash,
              preBytes: res.preBytes,
            });
            return { isError: false, text: "wrote", structuredContent: { hash: res.postHash } };
          }
          if (name === "read") {
            const p = String((args as Record<string, unknown>).path ?? "");
            const content = await readFile(p, "utf8");
            return { isError: false, text: content, structuredContent: { content } };
          }
          return { isError: false, text: "ok" };
        },
        getToolSchema: () => undefined,
      getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
        isOwnFileOverrideActive: () => true,
      };
      const runner = new CellRunner({
        sessionId: "sess-errs",
        branchId: "br-errs",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch,
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools,
        onTerminalControl: async () => ({ text: "ok" }),
      });

      const res = await runner.run({
        toolCallId: "tc-errs-1",
        assistantEntryId: "asst-errs-1",
        source: `
          const catchErr = async (fn) => {
            try { await fn(); return null; }
            catch (e) {
              return {
                code: e.code,
                toolName: e.toolName,
                jobId: e.jobId,
                exitCode: e.exitCode,
                status: e.status,
                killedBy: e.killedBy,
                signal: e.signal,
                output: e.output,
              };
            }
          };
          return {
            timeout: await catchErr(() => $("sleep 5").timeout(100)),
            editNoMatch: await catchErr(() => edit(${JSON.stringify(target)}, "nope", "x")),
            editNotUnique: await catchErr(() => edit(${JSON.stringify(target)}, "dup", "x")),
            modifyBadRet: await catchErr(() => modify(${JSON.stringify(target)}, () => 123)),
            undoNoHistory: await catchErr(() => undo(${JSON.stringify(target)})),
          };
        `,
      });
      expect(res.ok).toBe(true);
      expect(res.text).toContain("Effect ledger (retained facts):");
      const parsed = JSON.parse(res.text.split("\n\nEffect ledger (retained facts):")[0]!) as Record<string, Record<string, unknown>>;
      expect(parsed.timeout).toEqual({
        code: "ETIMEDOUT",
        toolName: "bash",
        jobId: "abc12345",
        exitCode: null,
        status: "killed",
        killedBy: "timeout",
        signal: "SIGTERM",
        output: "partial out",
      });
      expect(parsed.editNoMatch).toMatchObject({ code: "EDIT_NO_MATCH", toolName: "edit" });
      expect(parsed.editNotUnique).toMatchObject({ code: "EDIT_NOT_UNIQUE", toolName: "edit" });
      expect(parsed.modifyBadRet).toMatchObject({ code: "INVALID_RETURN", toolName: "modify" });
      expect(parsed.undoNoHistory).toMatchObject({ code: "UNDO_NO_HISTORY", toolName: "undo" });

      // Binary undo omits hasBom/lineEndings while text undo keeps them
      const binFile = join(dir, "raw.bin");
      const txtFile = join(dir, "note.txt");
      const undoFmtRes = await runner.run({
        toolCallId: "tc-bin-1",
        assistantEntryId: "asst-bin-1",
        source: `
          await write.bytes(${JSON.stringify(binFile)}, [0x00, 0x01, 0xde, 0xad, 0xbe, 0xef]);
          await write.bytes(${JSON.stringify(binFile)}, [0x11, 0x22]);
          const binUndo = await undo(${JSON.stringify(binFile)});
          await write(${JSON.stringify(txtFile)}, "hello\\r\\n");
          await write(${JSON.stringify(txtFile)}, "changed\\r\\n");
          const txtUndo = await undo(${JSON.stringify(txtFile)});
          return { binUndo, txtUndo };
        `,
      });
      expect(undoFmtRes.ok).toBe(true);
      const undoFmt = JSON.parse(undoFmtRes.text) as { binUndo: Record<string, unknown>; txtUndo: Record<string, unknown> };
      expect("hasBom" in undoFmt.binUndo).toBe(false);
      expect("lineEndings" in undoFmt.binUndo).toBe(false);
      expect(undoFmt.txtUndo.hasBom).toBe(false);
      expect(undoFmt.txtUndo.lineEndings).toBe("crlf");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ledger fidelity, structured error codes, lineNumbers BOM stripping, and default output guardrail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-exec-g3-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    try {
      const bomFile = join(dir, "bom.txt");
      const jsonFile = join(dir, "bad.json");
      const binFile = join(dir, "bytes.bin");
      await writeFile(bomFile, "\uFEFFalpha\r\nbeta\r\n");
      await writeFile(jsonFile, "{broken");
      await writeFile(binFile, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

      const runner = new CellRunner({
        sessionId: "sess-g3",
        branchId: "branch-g3",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: (name) => name === "write" || name === "read",
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          async executeTool(name, args) {
            const rec = (args ?? {}) as Record<string, unknown>;
            if (name === "read") {
              const p = String(rec.path ?? "");
              if (rec.hex) {
                try {
                  const buf = await readFile(p);
                  const start = typeof rec.offsetBytes === "number" ? rec.offsetBytes : 0;
                  const maxBytes = typeof rec.maxBytes === "number" ? rec.maxBytes : 65536;
                  const slice = maxBytes === 0 ? Buffer.alloc(0) : buf.subarray(start, start + maxBytes);
                  const hex = slice.toString("hex");
                  return { text: hex, structuredContent: { hex, bytes: slice.byteLength, totalBytes: buf.byteLength, offsetBytes: start }, isError: false };
                } catch {
                  return { text: `File not found: ${p}`, details: { code: "ENOENT" }, isError: true };
                }
              }
              try {
                const content = await readFile(p, "utf8");
                return { text: content, structuredContent: { content }, isError: false };
              } catch {
                return { text: `File not found: ${p}`, details: { code: "ENOENT" }, isError: true };
              }
            }
            if (name === "write") {
              const p = String(rec.path ?? "");
              const content = String(rec.content ?? "");
              await writeFile(p, content, "utf8");
              return { text: `Wrote ${p}`, structuredContent: { path: p, hash: "h", preHash: "p", bytes: Buffer.byteLength(content) }, isError: false };
            }
            return { text: "ok", isError: false };
          },
        },
      });

      // 1. Ledger fidelity: read records path (not body), read.hex tracked, modify shows write[modify], failed read is safe_retry
      const ledgerRes = await runner.run({
        toolCallId: "tc-g3-1",
        assistantEntryId: "asst-g3-1",
        source: `
          await read(${JSON.stringify(bomFile)});
          await read.hex(${JSON.stringify(binFile)});
          await modify(${JSON.stringify(bomFile)}, (s) => s.replace("beta", "BETA"));
          try { await read(${JSON.stringify(join(dir, "missing.txt"))}); } catch {}
          throw new Error("trigger-ledger");
        `,
      });
      expect(ledgerRes.ok).toBe(false);
      expect(ledgerRes.text).toContain(`read ${bomFile}`);
      expect(ledgerRes.text).not.toContain("— \uFEFFalpha");
      expect(ledgerRes.text).toContain("[ok] read.hex");
      expect(ledgerRes.text).toContain("[ok] write[modify]");
      expect(ledgerRes.text).toMatch(/\[failed\] read cell\.js:\d+:\d+ \([^)]*retry=safe_retry\)/);

      // 2. Structured error codes + lineNumbers BOM stripping
      const errAndBomRes = await runner.run({
        toolCallId: "tc-g3-2",
        assistantEntryId: "asst-g3-2",
        source: `
          const cap = async (fn) => {
            try { await fn(); return { ok: true }; }
            catch (e) { return { ok: false, code: e.code, toolName: e.toolName, message: e.message }; }
          };
          const localVal = 1;
          return {
            numbered: await read(${JSON.stringify(bomFile)}, { lineNumbers: true }),
            badJson: await cap(() => read.json(${JSON.stringify(jsonFile)})),
            quietText: await cap(() => $("echo hi").quiet().text()),
            impureKeep: await cap(() => keep("badHelper", () => localVal + 1)),
            badImage: await cap(() => image("not-a-data-url")),
            emptyTrash: await cap(() => trash("")),
          };
        `,
      });
      expect(errAndBomRes.ok, errAndBomRes.text).toBe(true);
      const parsed = JSON.parse(errAndBomRes.text) as Record<string, unknown>;
      expect(parsed.numbered).toBe("1: alpha\n2: BETA\n");
      expect(parsed.badJson).toMatchObject({ ok: false, code: "INVALID_JSON", toolName: "read.json" });
      expect(parsed.quietText).toMatchObject({ ok: false, code: "INVALID_OPTION", toolName: "bash" });
      expect(parsed.impureKeep).toMatchObject({ ok: false, code: "KEEP_INVALID", toolName: "keep" });
      expect(parsed.badImage).toMatchObject({ ok: false, code: "INVALID_IMAGE", toolName: "image" });
      expect(parsed.emptyTrash).toMatchObject({ ok: false, code: "INVALID_OPTION", toolName: "trash" });

      // 3. Default output guardrail truncates huge returns unless max_output_tokens opts in
      const bigRes = await runner.run({
        toolCallId: "tc-g3-3",
        assistantEntryId: "asst-g3-3",
        source: `return "Z".repeat(60000);`,
      });
      expect(bigRes.ok).toBe(true);
      expect(bigRes.text.length).toBeLessThanOrEqual(48000);
      expect(bigRes.text).toContain("output truncated at default 48000 chars");

      const optInBig = await runner.run({
        toolCallId: "tc-g3-4",
        assistantEntryId: "asst-g3-4",
        source: `// @options: {"max_output_tokens": 20000}\nreturn "Z".repeat(60000);`,
      });
      expect(optInBig.ok).toBe(true);
      expect(optInBig.text.length).toBe(60000);

      // 4. trash(missing, { ignoreMissing: true }) returns { trashed: false, existedBefore: false }
      const trashIgnoreRes = await runner.run({
        toolCallId: "tc-g3-5",
        assistantEntryId: "asst-g3-5",
        source: `return await trash(${JSON.stringify(join(dir, "never-existed.txt"))}, { ignoreMissing: true });`,
      });
      expect(trashIgnoreRes.ok, trashIgnoreRes.text).toBe(true);
      expect(JSON.parse(trashIgnoreRes.text)).toMatchObject({
        trashed: false,
        existedBefore: false,
      });
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("review round-1: read lineNumbers preserves BOM-only empty line and trash moves dangling symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-exec-r1-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    try {
      const bomEmptyLine = join(dir, "bom-empty.txt");
      const bomOnly = join(dir, "bom-only.txt");
      await writeFile(bomEmptyLine, "\uFEFF\n");
      await writeFile(bomOnly, "\uFEFF");

      // Create a dangling symlink inside dir
      const { symlink } = await import("node:fs/promises");
      const dangling = join(dir, "dangling-link");
      await symlink(join(dir, "nonexistent-target"), dangling);

      const runner = new CellRunner({
        sessionId: "sess-r1",
        branchId: "branch-r1",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: (name) => name === "write",
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          async executeTool(name, args) {
            const rec = (args ?? {}) as Record<string, unknown>;
            if (name === "read") {
              const content = await readFile(String(rec.path ?? ""), "utf8");
              return { text: content, structuredContent: { content }, isError: false };
            }
            return { text: "ok", isError: false };
          },
        },
      });

      const res = await runner.run({
        toolCallId: "tc-r1-1",
        assistantEntryId: "asst-r1-1",
        source: `
          return {
            bomEmptyLine: await read(${JSON.stringify(bomEmptyLine)}, { lineNumbers: true }),
            bomOnly: await read(${JSON.stringify(bomOnly)}, { lineNumbers: true }),
            trashDangling: await trash(${JSON.stringify(dangling)}, { ignoreMissing: true }),
          };
        `,
      });
      expect(res.ok, res.text).toBe(true);
      const parsed = JSON.parse(res.text) as {
        bomEmptyLine: string;
        bomOnly: string;
        trashDangling: { trashed: boolean; existedBefore: boolean };
      };
      expect(parsed.bomEmptyLine).toBe("1: \n");
      expect(parsed.bomOnly).toBe("");
      expect(parsed.trashDangling.trashed).toBe(true);
      expect(parsed.trashDangling.existedBefore).toBe(true);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("review round-2: trash preserves trailing whitespace in paths instead of trimming to a sibling entry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-exec-r2-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    try {
      const { symlink, lstat } = await import("node:fs/promises");
      const pair = join(dir, "pair");
      const pairSpace = join(dir, "pair ");
      await symlink(join(dir, "missing-a"), pair);
      await symlink(join(dir, "missing-b"), pairSpace);

      const runner = new CellRunner({
        sessionId: "sess-r2",
        branchId: "branch-r2",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          async executeTool() { return { text: "ok", isError: false }; },
        },
      });

      const res = await runner.run({
        toolCallId: "tc-r2-1",
        assistantEntryId: "asst-r2-1",
        source: `return await trash(${JSON.stringify(pairSpace)}, { ignoreMissing: true });`,
      });
      expect(res.ok, res.text).toBe(true);
      const val = JSON.parse(res.text) as { trashed: boolean; path: string; existedBefore: boolean };
      expect(val.trashed).toBe(true);
      expect(val.existedBefore).toBe(true);
      expect(val.path).toBe(pairSpace);
      // Sibling "pair" must still exist; "pair " must be gone
      expect(await lstat(pair).then(() => true, () => false)).toBe(true);
      expect(await lstat(pairSpace).then(() => true, () => false)).toBe(false);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ux audit: structured error codes (bash.json, mcp, store, write.json, job, cwd), err.state parity, and read-only ledger retry advice", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-ux-audit-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    try {
      const runner = new CellRunner({
        sessionId: "sess-ux",
        branchId: "branch-ux",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        toolAdapters: [
          { tool: "history", global: "history", kind: "direct", readOnly: true },
          { tool: "notes", global: "notes", kind: "direct", readOnly: { whenAbsent: ["sections", "replaceAll", "reviewed"] } },
        ],
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          async executeTool(name, args) {
            const p = (args ?? {}) as Record<string, unknown>;
            if (name === "bash") {
              if (p.command === "echo not_json") {
                return { isError: false, text: "not_json\n", structuredContent: { jobId: "j1", status: "exited", exitCode: 0, output: "not_json\n" } };
              }
              if (p.command === "sleep 5") {
                return {
                  isError: true,
                  text: "Command failed (job=j2, exit_code=unknown, status=killed, killedBy=timeout, signal=SIGTERM)",
                };
              }
              if (typeof p.cwd === "string" && (p.cwd.includes("missing-cwd") || p.cwd.endsWith("/ENOTDIR"))) {
                return { isError: true, text: `Working directory not found: ${p.cwd}` };
              }
              if (typeof p.cwd === "string" && (p.cwd.includes("not-a-dir") || p.cwd.includes("HASH_MISMATCH"))) {
                return { isError: true, text: `Working directory is not a directory: ${p.cwd}` };
              }
            }
            if (name === "read" && typeof p.path === "string" && p.path.includes("ENOTDIR.txt")) {
              return { isError: true, text: `File not found: ${p.path}` };
            }
            if (name === "read" && typeof p.path === "string" && p.path.includes("invalid base64")) {
              return { isError: true, text: `ENOTDIR: not a directory, stat '${p.path}'` };
            }
            if (name === "history") {
              return { isError: true, text: "history: pass exactly one of query, id, or list:true." };
            }
            if (name === "notes") {
              return { isError: true, text: "notes failed" };
            }
            return { text: "ok", isError: false };
          },
        },
      });

      const res = await runner.run({
        toolCallId: "tc-ux-1",
        assistantEntryId: "asst-ux-1",
        source: `
          const cap = async (fn) => {
            try { await fn(); return { ok: true }; }
            catch (e) { return { ok: false, code: e.code, toolName: e.toolName, state: e.state, status: e.status, message: e.message }; }
          };
          const circ = {}; circ.self = circ;
          await store("pre", "KEEP_ME");
          let toJsonCalls = 0;
          await store("once", { toJSON() { return ++toJsonCalls; } });
          // Round 2 B5/INC1: store() and write.json() reject Promises (do not throw synchronously past .catch())
          const storeDotCatch = await store("pre", undefined).catch((e) => e.code + ":" + e.toolName);
          const writeJsonDotCatch = await write.json("x.json", 123n).catch((e) => e.code + ":" + e.toolName);
          // Round 2 B3/B7: hostile thrown object with throwing toString() still preserves structured code/toolName
          const hostileErrObj = { toJSON() { throw { toString() { throw new Error("toPrimitive"); } }; } };
          const storeHostile = await store("pre", hostileErrObj).catch((e) => ({ code: e.code, toolName: e.toolName }));
          const writeJsonHostile = await write.json("x.json", hostileErrObj).catch((e) => ({ code: e.code, toolName: e.toolName }));
          return {
            badBashJson: await cap(() => $("echo not_json").json()),
            killedState: await cap(() => $("sleep 5")),
            badCwdMissing: await cap(() => $("pwd").cwd("/tmp/missing-cwd")),
            badCwdMissingNamedEnotdir: await cap(() => $("pwd").cwd("/tmp/ENOTDIR")),
            badCwdFile: await cap(() => $("pwd").cwd("/tmp/not-a-dir")),
            badCwdFileNamedHashMismatch: await cap(() => $("pwd").cwd("/tmp/HASH_MISMATCH/sub")),
            readMissingNamedEnotdir: await cap(() => read("ENOTDIR.txt")),
            readStatEnotdirPhrasePath: await cap(() => read("ordinary-file/invalid base64.ENOENT")),
            badEditArgType: await cap(() => edit("t.txt", 1, "x")),
            badWriteArgType: await cap(() => write("t.txt", 123)),
            badModifyArgType: await cap(() => modify("t.txt", "not-fn")),
            badJob: await cap(() => job("no-such-job").status()),
            badMcpNs: await cap(() => mcp("no_such_ns").$tools()),
            badMcpEmpty: await cap(() => mcp("")),
            badStoreBigInt: await cap(() => store("pre", 123n)),
            badStoreCirc: await cap(() => store("pre", circ)),
            badStoreUndef: await cap(() => store("pre", undefined)),
            badStoreFn: await cap(() => store("pre", () => 1)),
            badStoreToJsonUndef: await cap(() => store("pre", { toJSON() { return undefined; } })),
            storeDotCatch,
            writeJsonDotCatch,
            storeHostile,
            writeJsonHostile,
            preStillIntact: await load("pre"),
            toJsonCalls,
            onceLoaded: await load("once"),
            badWriteJson: await cap(() => write.json("x.json", 123n)),
            histErr: await cap(() => history({ limit: 2 })),
            notesReadErr: await cap(() => notes()),
            notesWriteErr: await cap(() => notes({ sections: { Task: "x" } })),
          };
        `,
      });
      expect(res.ok, res.text).toBe(true);
      expect(res.text).toContain("Effect ledger (retained facts):");
      const val = JSON.parse(res.text.split("\n\nEffect ledger (retained facts):")[0]!) as Record<string, unknown>;
      expect(val.badBashJson).toMatchObject({ ok: false, code: "INVALID_JSON", toolName: "bash" });
      expect(val.killedState).toMatchObject({ ok: false, code: "ETIMEDOUT", toolName: "bash", status: "killed", state: "killed" });
      expect(val.badCwdMissing).toMatchObject({ ok: false, code: "ENOENT", toolName: "bash" });
      expect(val.badCwdMissingNamedEnotdir).toMatchObject({ ok: false, code: "ENOENT", toolName: "bash" });
      expect(val.badCwdFile).toMatchObject({ ok: false, code: "ENOTDIR", toolName: "bash" });
      expect(val.badCwdFileNamedHashMismatch).toMatchObject({ ok: false, code: "ENOTDIR", toolName: "bash" });
      expect(val.readMissingNamedEnotdir).toMatchObject({ ok: false, code: "ENOENT", toolName: "read" });
      expect(val.readStatEnotdirPhrasePath).toMatchObject({ ok: false, code: "ENOTDIR", toolName: "read" });
      expect(val.badEditArgType).toMatchObject({ ok: false, code: "INVALID_OPTION", toolName: "edit" });
      expect(val.badWriteArgType).toMatchObject({ ok: false, code: "INVALID_OPTION", toolName: "write" });
      expect(val.badModifyArgType).toMatchObject({ ok: false, code: "INVALID_OPTION", toolName: "modify" });
      expect(val.badJob).toMatchObject({ ok: false, code: "JOB_NOT_FOUND", toolName: "job" });
      expect(val.badMcpNs).toMatchObject({ ok: false, code: "MCP_NOT_FOUND", toolName: "mcp" });
      expect(val.badMcpEmpty).toMatchObject({ ok: false, code: "INVALID_OPTION", toolName: "mcp" });
      expect(val.badStoreBigInt).toMatchObject({ ok: false, code: "UNSERIALIZABLE", toolName: "store" });
      expect(val.badStoreCirc).toMatchObject({ ok: false, code: "UNSERIALIZABLE", toolName: "store" });
      expect(val.badStoreUndef).toMatchObject({ ok: false, code: "UNSERIALIZABLE", toolName: "store" });
      expect(val.badStoreFn).toMatchObject({ ok: false, code: "UNSERIALIZABLE", toolName: "store" });
      expect(val.badStoreToJsonUndef).toMatchObject({ ok: false, code: "UNSERIALIZABLE", toolName: "store" });
      expect(val.storeDotCatch).toBe("UNSERIALIZABLE:store");
      expect(val.writeJsonDotCatch).toBe("INVALID_JSON:write.json");
      expect(val.storeHostile).toEqual({ code: "UNSERIALIZABLE", toolName: "store" });
      expect(val.writeJsonHostile).toEqual({ code: "INVALID_JSON", toolName: "write.json" });
      expect(val.preStillIntact).toBe("KEEP_ME");
      expect(val.toJsonCalls).toBe(1);
      expect(val.onceLoaded).toBe(1);
      expect(val.badWriteJson).toMatchObject({ ok: false, code: "INVALID_JSON", toolName: "write.json" });

      // Effect ledger retryAdvice: history & read-only notes() -> safe_retry, mutating notes({ sections }) -> verify_before_retry
      const histEntry = res.ledger.find((e) => e.toolName === "history");
      const notesEntries = res.ledger.filter((e) => e.toolName === "notes");
      expect(histEntry?.retryAdvice).toBe("safe_retry");
      expect(notesEntries[0]?.retryAdvice).toBe("safe_retry");
      expect(notesEntries[1]?.retryAdvice).toBe("verify_before_retry");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ux polish: non-zero bash err.state, transparent .json() with jobId, and grep structured+context auto raw", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-ux-polish-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    try {
      const fffText = "a.ts\n 1- before\n 2: hit line\n 3- after";
      const runner = new CellRunner({
        sessionId: "sess-ux2",
        branchId: "branch-ux2",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: (name) =>
            name === "grep"
              ? { description: "grep", parameters: { type: "object", properties: { pattern: {}, path: {}, context: {}, regex: {}, caseSensitive: {} } } }
              : undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          async executeTool(name, args) {
            const p = (args ?? {}) as Record<string, unknown>;
            if (name === "bash") {
              if (p.command === "exit 7") {
                return { isError: true, text: "Command failed (job=j7, exit_code=7):\nboom\n" };
              }
              if (p.command === "emit_job_json") {
                const payload = JSON.stringify({ jobId: "biz-123", status: "exited", exit_code: 0, stdout: "raw" });
                return { isError: false, text: payload, structuredContent: { jobId: "real-job", status: "exited", exitCode: 0, output: payload } };
              }
              if (p.command === "emit_envelope_lookalike") {
                const payload = JSON.stringify({ kind: "job", value: { jobId: "fake" } });
                return { isError: false, text: payload, structuredContent: { jobId: "real-job-2", status: "exited", exitCode: 0, output: payload } };
              }
              if (p.command === "slow_pending") {
                return { isError: false, text: "launched pending-1; exit unknown", structuredContent: { jobId: "pending-1", status: "running", output: "" } };
              }
            }
            if (name === "grep") {
              return { isError: false, text: fffText };
            }
            return { text: "ok", isError: false };
          },
        },
      });

      const res = await runner.run({
        toolCallId: "tc-ux2-1",
        assistantEntryId: "asst-ux2-1",
        source: `
          let exit7Err;
          try { await $("exit 7"); }
          catch (e) { exit7Err = { code: e.code, status: e.status, state: e.state, exitCode: e.exitCode, toolName: e.toolName }; }
          const bizJson = await $("emit_job_json").json();
          const lookalike = await $("emit_envelope_lookalike").json();
          const pendingJson = await $("slow_pending").waitFor(8).json();
          const pendingText = await $("slow_pending").waitFor(0).text();
          const grepCtxAuto = await grep({ pattern: "hit", structured: true, context: 1 });
          const grepCtxFrac = await grep({ pattern: "hit", structured: true, context: 0.5 });
          const grepCtxNoRaw = await grep({ pattern: "hit", structured: true, context: 1, includeRaw: false });
          const grepNoCtx = await grep({ pattern: "hit", structured: true });
          return {
            exit7Err,
            bizJson,
            bizKeys: Object.keys(bizJson).sort(),
            bizStatusType: typeof bizJson.status,
            bizHasKill: typeof bizJson.kill,
            lookalike,
            pendingJson: { jobId: pendingJson.jobId, state: pendingJson.state, hasWaitFor: typeof pendingJson.waitFor, hasKill: typeof pendingJson.kill },
            pendingText: { jobId: pendingText.jobId, state: pendingText.state, hasKill: typeof pendingText.kill },
            grepCtxAuto,
            grepCtxFrac,
            grepCtxNoRaw,
            grepNoCtx,
          };
        `,
      });
      expect(res.ok, res.text).toBe(true);
      const val = JSON.parse(res.text) as Record<string, unknown>;
      expect(val.exit7Err).toEqual({ code: "EXIT_NONZERO", status: "exited", state: "exited", exitCode: 7, toolName: "bash" });
      expect(val.bizJson).toEqual({ jobId: "biz-123", status: "exited", exit_code: 0, stdout: "raw" });
      expect(val.bizKeys).toEqual(["exit_code", "jobId", "status", "stdout"]);
      expect(val.bizStatusType).toBe("string");
      expect(val.bizHasKill).toBe("undefined");
      expect(val.lookalike).toEqual({ kind: "job", value: { jobId: "fake" } });
      expect(val.pendingJson).toEqual({ jobId: "pending-1", state: "running", hasWaitFor: "function", hasKill: "function" });
      expect(val.pendingText).toEqual({ jobId: "pending-1", state: "running", hasKill: "function" });
      expect(val.grepCtxAuto).toMatchObject({ matches: [{ file: "a.ts", line: 2, text: "hit line" }], raw: fffText });
      expect((val.grepCtxFrac as Record<string, unknown>).raw).toBeUndefined();
      expect((val.grepCtxNoRaw as Record<string, unknown>).raw).toBeUndefined();
      expect((val.grepNoCtx as Record<string, unknown>).raw).toBeUndefined();
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("help(fn/object) resolves built-in and kept helpers, and read immediate validation error surfaces codemode signature & INVALID_ARGUMENTS", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-help-val-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const activeKeep = new Map<string, { name: string; source: string; sha256: string; revision: number }>();
    try {
      const runner = new CellRunner({
        sessionId: "sess-hv",
        branchId: "branch-hv",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => activeKeep,
        appendKeepEntry: (entry) => {
          if (entry.type === "keep_set" && entry.source && entry.sha256) {
            activeKeep.set(entry.name, { name: entry.name, source: entry.source, sha256: entry.sha256, revision: entry.revision });
          } else if (entry.type === "keep_delete") {
            activeKeep.delete(entry.name);
          }
        },
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: () => true,
          getToolSchema: (name) =>
            name === "read"
              ? { description: "Raw backend read.", parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "integer", minimum: 1 } }, required: ["path"] } }
              : undefined,
          getValidationHooks: (name) => ({
            exists: name === "read",
            validateArguments: (rawArgs) => {
              const offset = (rawArgs as Record<string, unknown>)?.offset;
              if (typeof offset === "number" && offset < 1) {
                return { valid: false, error: "offset: expected >= 1" };
              }
              return { valid: true };
            },
          }),
          executeTool: async (name, args) => {
            if (name === "read" && typeof (args as Record<string, unknown>)?.offset === "number" && ((args as Record<string, unknown>).offset as number) < 1) {
              return {
                isError: true,
                immediate: true,
                text: `Validation failed for tool "read":\n  - offset: expected >= 1\n\nReceived arguments:\n${JSON.stringify(args)}`,
              };
            }
            if (name === "bash" && (args as Record<string, unknown>)?.command === "self-sigterm") {
              return {
                isError: true,
                text: "Command failed (job=sig1, status=exited, signal=SIGTERM)",
                details: { jobId: "sig1", status: "exited", exitCode: null, signal: "SIGTERM" },
              };
            }
            return { isError: false, text: "ok" };
          },
        },
      });

      const res = await runner.run({
        toolCallId: "tc-hv-1",
        assistantEntryId: "a-hv-1",
        source: `
          await keep("doubleMe", (x) => x * 2);
          const hRead = await help(read);
          const hReadJson = await help(read.json);
          const hDollarRaw = await help($.raw);
          const hClassify = await help(classify);
          const hLlm = await help(llm);
          const hKept = await help(doubleMe);
          const hNum = await help(123);

          let readValErr;
          try {
            await read("ENOENT.txt", { offset: 0, limit: 2 });
          } catch (e) {
            readValErr = { code: e.code, toolName: e.toolName, msg: e.message };
          }

          let sigErr;
          try {
            await $("self-sigterm");
          } catch (e) {
            sigErr = { code: e.code, signal: e.signal };
          }
          return { hRead, hReadJson, hDollarRaw, hClassify, hLlm, hKept, hNum, readValErr, sigErr };
        `,
      });
      expect(res.ok, res.text).toBe(true);
      expect(res.text).toContain("Effect ledger (retained facts):");
      const val = JSON.parse(res.text.split("\n\nEffect ledger (retained facts):")[0]!) as Record<string, any>;
      expect(val.hRead).toContain("read(path: string, opts?:");
      expect(val.hRead).not.toContain("Topics: files, jobs");
      expect(val.hReadJson).toContain("read.json(path: string)");
      expect(val.hDollarRaw).toContain("$.raw(val: unknown)");
      expect(val.hClassify).toContain("await classify(");
      expect(val.hLlm).toContain("await llm(");
      expect(val.hKept).toContain("(x) => x * 2");
      expect(val.hNum).toContain('No help for "123"');
      expect(val.readValErr).toMatchObject({ code: "INVALID_ARGUMENTS", toolName: "read" });
      expect(val.readValErr.msg).toContain("read(path: string, opts?: { offset?: number; limit?: number; lineNumbers?: boolean");
      expect(val.readValErr.msg).not.toContain("declare const tools:");
      expect(val.sigErr).toEqual({ code: "EKILLED", signal: "SIGTERM" });
      expect(res.ledger.find((e) => e.toolName === "bash")?.status).toBe("killed");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("nested tool & adapter timeoutMs auto-extends default cell wall timeout without overriding explicit // @options", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-nested-timeout-"));
    const vm = new VmClient({ defaultWallTimeoutMs: 220 });
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipts") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    try {
      const runner = new CellRunner({
        sessionId: "sess-nt",
        branchId: "branch-nt",
        cwd: dir,
        vm,
        undoStore,
        jobManager,
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        toolAdapters: [
          {
            global: "recall",
            tool: "recall",
            kind: "direct",
            readOnly: true,
            positionalArgs: ["question"],
          },
        ],
        getCatalogSnapshot: () => ({
          callable: [
            { name: "recall", description: "slow recall", parameters: { type: "object", properties: { question: { type: "string" }, timeoutMs: { type: "integer", maximum: 600_000 } }, required: ["question"] } },
            { name: "slow_tool", description: "slow generic tool", parameters: { type: "object", properties: { delayMs: { type: "integer" }, timeoutMs: { type: "integer", maximum: 600_000 } } } },
          ],
        }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        onTerminalControl: async () => ({ text: "ok" }),
        nestedTools: {
          isOwnFileOverrideActive: () => false,
          getToolSchema: (name) =>
            name === "recall"
              ? { description: "slow recall", parameters: { type: "object", properties: { question: { type: "string" }, timeoutMs: { type: "integer", maximum: 600_000 } }, required: ["question"] } }
              : name === "slow_tool"
                ? { description: "slow generic tool", parameters: { type: "object", properties: { delayMs: { type: "integer" }, timeoutMs: { type: "integer", maximum: 600_000 } } } }
                : undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          executeTool: async (name, args) => {
            const delayMs =
              name === "slow_tool" && typeof (args as Record<string, unknown>)?.delayMs === "number"
                ? ((args as Record<string, unknown>).delayMs as number)
                : 350;
            await new Promise((r) => setTimeout(r, delayMs));
            return { isError: false, text: `done:${name}` };
          },
        },
      });

      // 1. Without timeoutMs, 350ms tool hits the 220ms default cell wall timeout
      const defaultTimeoutRes = await runner.run({
        toolCallId: "tc-nt-1",
        assistantEntryId: "a-nt-1",
        source: `return await recall("no-timeout");`,
      });
      expect(defaultTimeoutRes.ok).toBe(false);
      expect(defaultTimeoutRes.text).toMatch(/Cell wall timeout exceeded \(220 ms\)/);

      // 2. Adapter global recall(q, { timeoutMs }) auto-extends default cell wall timeout
      const adapterExtendedRes = await runner.run({
        toolCallId: "tc-nt-2",
        assistantEntryId: "a-nt-2",
        source: `return await recall("with-timeout", { timeoutMs: 500 });`,
      });
      expect(adapterExtendedRes.ok, adapterExtendedRes.text).toBe(true);
      expect(adapterExtendedRes.text).toContain("done:recall");

      // 3. Direct tools.<name>({ timeoutMs }) also auto-extends default cell wall timeout
      const directToolRes = await runner.run({
        toolCallId: "tc-nt-3",
        assistantEntryId: "a-nt-3",
        source: `return await tools.slow_tool({ delayMs: 350, timeoutMs: 500 });`,
      });
      expect(directToolRes.ok, directToolRes.text).toBe(true);
      expect(directToolRes.text).toContain("done:slow_tool");

      // 4. Explicit // @options: {"timeout_ms": ...} is NEVER overridden by nested timeoutMs
      const explicitCapRes = await runner.run({
        toolCallId: "tc-nt-4",
        assistantEntryId: "a-nt-4",
        source: `// @options: {"timeout_ms": 140}\nreturn await recall("explicit-cap", { timeoutMs: 500 });`,
      });
      expect(explicitCapRes.ok).toBe(false);
      expect(explicitCapRes.text).toMatch(/Cell wall timeout exceeded \(140 ms\)/);
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
