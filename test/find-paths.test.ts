import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantBatchLatch, CellRunner, type NestedToolExecutor } from "../src/execution/index.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

const noMatch = "No files found matching pattern";

async function runSearchCell(source: string, executeTool: NestedToolExecutor["executeTool"], dedicatedFfind = true) {
  const cwd = await mkdtemp(join(tmpdir(), "cm-find-paths-"));
  const vm = new VmClient();
  try {
    const runner = new CellRunner({
      sessionId: "find-paths",
      branchId: "find-paths",
      cwd,
      vm,
      undoStore: new UndoStore({ storageMode: "memory" }),
      jobManager: new JobManager({ runDir: join(cwd, "run") }),
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: new Map(),
      getCatalogSnapshot: () => ({
        callable: [
          { name: "find", description: "Find paths." },
          ...(dedicatedFfind ? [{ name: "ffind", description: "Fuzzy find paths." }] : []),
        ],
        getExposure: () => "deferred",
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      nestedTools: {
        isOwnFileOverrideActive: () => true,
        getToolSchema: () => ({ description: "FFF find", parameters: { type: "object", properties: { pattern: {}, path: {}, cursor: {}, exclude: {} } } }),
        getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
        executeTool,
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });
    const result = await runner.run({ toolCallId: "search", assistantEntryId: "assistant", source });
    expect(result.cellExec?.error).toBeUndefined();
    expect(result.ok).toBe(true);
    return result.cellExec?.value;
  } finally {
    await vm.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
}

for (const dedicatedFfind of [true, false]) {
  test(`paths helpers return [] on an FFF no-hit result (ffind ${dedicatedFfind ? "dedicated" : "fallback"})`, async () => {
    const called: string[] = [];
    const value = await runSearchCell(`return [
      await find.paths('missing'), await ffind.paths('missing'),
      await find('missing'), await ffind('missing'),
    ];`, async (name) => {
      called.push(name);
      return { isError: false, text: noMatch, details: { totalMatched: 0, totalFiles: 2, pageIndex: 0, hasMore: false } };
    }, dedicatedFfind);
    const fuzzyTool = dedicatedFfind ? "ffind" : "find";
    expect(called).toEqual(["find", fuzzyTool, "find", fuzzyTool]);
    expect(value).toEqual([[], [], noMatch, noMatch]);
  });
}

test("paths helpers preserve matches, strip footers, and forward normalized glob and pagination arguments", async () => {
  const called: Array<{ name: string; args: unknown }> = [];
  const value = await runSearchCell(`return [
    await find.paths('*.ts', { path: 'src', limit: 2 }),
    await ffind.paths({ path: 'src', glob: '*.ts', cursor: 'next', limit: 2 }),
  ];`, async (name, args) => {
    called.push({ name, args });
    return {
      isError: false,
      text: name === "find"
        ? 'src/a.ts\r\nsrc/b.ts\r\n\r\n[1 more match available. cursor="next" to continue]'
        : "src/c.ts\nShowing 1 result\nTruncated output",
    };
  });
  expect(called).toEqual([
    { name: "find", args: { pattern: "", path: "src/**/*.ts", limit: 2 } },
    { name: "ffind", args: { pattern: "", path: "src/**/*.ts", cursor: "next", limit: 2 } },
  ]);
  expect(value).toEqual([["src/a.ts", "src/b.ts"], ["src/c.ts"]]);
});

test("paths helpers keep sentinel-like filenames when the response is not the standalone sentinel", async () => {
  const value = await runSearchCell(`return [
    await find.paths('matching pattern'), await ffind.paths({ pattern: 'matching pattern', limit: 1 }),
  ];`, async (name) => ({
    isError: false,
    text: name === "find"
      ? `${noMatch}\nsrc/${noMatch}`
      : `${noMatch}\n\n[1 more match available. cursor="next" to continue]`,
  }));
  expect(value).toEqual([[noMatch, `src/${noMatch}`], [noMatch]]);
});

test("a sole filename identical to the FFF no-hit notice is still a match", async () => {
  const result = await runSearchCell(`return [await find.paths('pattern'), await ffind.paths('pattern')];`, async () => ({
    isError: false, text: noMatch, details: { totalMatched: 1, totalFiles: 1, pageIndex: 0, hasMore: false },
  }));
  expect(result).toEqual([[noMatch], [noMatch]]);
});
