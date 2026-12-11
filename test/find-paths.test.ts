import { expect, test } from "bun:test";
import { createFindToolDefinition, type ExtensionAPI, type ExtensionToolContext, type FindToolInput } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantBatchLatch, CellRunner, type NestedToolExecutor } from "../src/execution/index.ts";
import { formatFilteredGrepText } from "../src/execution/fff-parser.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { resolveCodemodeConfig } from "../src/pi-adapters/config.ts";
import { SessionController } from "../src/pi-adapters/session-controller.ts";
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
      await find('missing', { structured: false }), await ffind('missing', { structured: false }),
    ];`, async (name) => {
      called.push(name);
      return { isError: false, text: noMatch, details: { totalMatched: 0, totalFiles: 2, pageIndex: 0, hasMore: false } };
    }, dedicatedFfind);
    const fuzzyTool = dedicatedFfind ? "ffind" : "find";
    expect(called).toEqual(["find", fuzzyTool, "find", fuzzyTool, "find", fuzzyTool]);
    expect(value).toEqual([
      [],
      [],
      { paths: [], truncated: false },
      { paths: [], truncated: false },
      noMatch,
      noMatch,
    ]);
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

test.skipIf(!Bun.which("fd") && !Bun.which("fdfind"))("builtin find distinguishes a sole sentinel filename from a miss without escaping its search scope", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "cm-find-builtin-"));
  const cwd = join(tmp, "project");
  const find = createFindToolDefinition(cwd);
  // Pi wraps executable AgentTools without source info. getAllTools exposes provenance.
  let sourceInfo: { source: string } | undefined = { source: "builtin" };
  const pi = { getAllTools: () => [{ name: "find", parameters: find.parameters, sourceInfo }] } as unknown as ExtensionAPI;
  const config = resolveCodemodeConfig({ codemode: { baseDir: tmp, jobRunDir: join(tmp, "run") } }, {});
  const controller = new SessionController(pi, config);
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => "find-paths", getLeafId: () => null, getBranch: () => [] },
    tools: [find],
    async executeTool(_name: string, args: FindToolInput, opts?: { signal?: AbortSignal }) {
      const result = await find.execute("nested", args, opts?.signal, undefined, ctx);
      return { isError: false, result };
    },
  } as unknown as ExtensionToolContext;
  try {
    await mkdir(cwd);
    for (const dir of ["ignored", "empty"]) await mkdir(join(cwd, dir));
    for (const dir of ["", "ignored"]) await writeFile(join(cwd, dir, noMatch), "");
    await writeFile(join(cwd, "ignored", ".gitignore"), `${noMatch}\n`);

    const actualHit = await ctx.executeTool("find", { pattern: noMatch });
    const actualMiss = await ctx.executeTool("find", { pattern: "missing" });
    expect(actualHit.result).toEqual({ content: [{ type: "text", text: noMatch }], details: undefined });
    expect(actualMiss.result).toEqual(actualHit.result);

    const absoluteGlob = process.platform === "win32" ? "" : `await find.paths(${JSON.stringify(join(cwd, "No*pattern"))}),`;
    const result = await controller.executeCodemodeCall("find-paths", `
      const name = ${JSON.stringify(noMatch)};
      return [
        await find.paths(name), await ffind.paths(name), await find.paths('missing'),
        await find.paths('n* pattern'), await find.paths('./[N]o* pattern'),
        ${absoluteGlob}
        await find.paths(name, 'ignored'), await ffind.paths(name, 'empty'),
        await find(name), await ffind('missing'),
        await find(name, { structured: false }), await ffind('missing', { structured: false }),
      ];
    `, undefined, ctx);
    expect(result.cellExec?.error).toBeUndefined();
    expect(result.cellExec?.value).toEqual([
      [noMatch], [noMatch], [], [noMatch], [noMatch], ...(absoluteGlob ? [[noMatch]] : []), [], [],
      { paths: [noMatch], truncated: false }, { paths: [], truncated: false },
      noMatch, noMatch,
    ]);

    for (const source of [{ source: "local" }, undefined]) {
      sourceInfo = source;
      const override = await controller.executeCodemodeCall("override", `return await find.paths(${JSON.stringify(noMatch)});`, undefined, ctx);
      expect(override.cellExec?.value).toEqual([]);
    }
  } finally {
    await controller.shutdown();
    await rm(tmp, { recursive: true, force: true });
  }
});

test("find and ffind support structured pagination with cursor, truncated, and optional raw", async () => {
  const seenArgs: Array<Record<string, unknown>> = [];
  const value = await runSearchCell(
    `
      const page1 = await find({ path: "src", limit: 2, structured: true });
      const page2 = await find({ path: "src", limit: 2, cursor: page1.cursor, structured: true, includeRaw: true });
      const empty = await ffind({ pattern: "missing", structured: true });
      return { page1, page2, empty };
    `,
    async (_name, rawArgs) => {
      const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
      seenArgs.push(args);
      if (args.pattern === "missing") {
        return { isError: false, text: noMatch };
      }
      if (!args.cursor) {
        return {
          isError: false,
          text: "src/a.ts  [often touched file]\nsrc/b.ts\n\n[2 more matches available. cursor=\"c-2\" to continue]",
        };
      }
      return {
        isError: false,
        text: "src/c.ts\nsrc/d.ts",
      };
    },
  );
  expect(value).toEqual({
    page1: { paths: ["src/a.ts", "src/b.ts"], cursor: "c-2", truncated: true },
    page2: { paths: ["src/c.ts", "src/d.ts"], truncated: false, raw: "src/c.ts\nsrc/d.ts" },
    empty: { paths: [], truncated: false },
  });
  for (const args of seenArgs) {
    expect("structured" in args).toBe(false);
    expect("includeRaw" in args).toBe(false);
  }
});

test("structured find and find.paths handle Pi builtin limit notices without dropping Showing.txt", async () => {
  const value = await runSearchCell(
    `
      const lim = await find("*.ts", { limit: 1, structured: true });
      const showStruct = await find("Showing.txt", { structured: true });
      const showPaths = await find.paths("Showing.txt");
      const bracketFile = await find("*limit reached*", { structured: true });
      return { lim, showStruct, showPaths, bracketFile };
    `,
    async (_name, rawArgs) => {
      const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
      if (args.pattern === "Showing.txt") {
        return { isError: false, text: "Showing.txt" };
      }
      if (args.pattern === "*limit reached*") {
        return { isError: false, text: "[1 results limit reached].md" };
      }
      return {
        isError: false,
        text: "a.ts\n\n[1 results limit reached. Use limit=2 for more, or refine pattern]",
        details: { resultLimitReached: 1 },
      };
    },
  );
  expect(value).toEqual({
    lim: { paths: ["a.ts"], truncated: true },
    showStruct: { paths: ["Showing.txt"], truncated: false },
    showPaths: ["Showing.txt"],
    bracketFile: { paths: ["[1 results limit reached].md"], truncated: false },
  });
});

test("A4 regression: find.paths() and ffind.paths() project path arrays from structuredContent backends", async () => {
  const value = await runSearchCell(
    `
      const fromPaths = await find.paths({ pattern: "p" });
      const fromFiles = await ffind.paths({ pattern: "f" });
      const fromMetaOnly = await find.paths({ pattern: "m" });
      return { fromPaths, fromFiles, fromMetaOnly };
    `,
    async (_name, rawArgs) => {
      const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
      if (args.pattern === "p") {
        return {
          isError: false,
          text: "src/a.ts\nsrc/b.ts",
          structuredContent: { paths: ["src/a.ts", "src/b.ts"], truncated: false },
        };
      }
      if (args.pattern === "f") {
        return {
          isError: false,
          text: "lib/x.ts",
          structuredContent: { files: ["lib/x.ts"], truncated: false },
        };
      }
      return {
        isError: false,
        text: "docs/readme.md",
        structuredContent: { truncated: false },
      };
    },
  );
  expect(value).toEqual({
    fromPaths: ["src/a.ts", "src/b.ts"],
    fromFiles: ["lib/x.ts"],
    fromMetaOnly: ["docs/readme.md"],
  });
});

test("find.paths() and structured find preserve filenames starting with Showing or Truncated", async () => {
  const value = await runSearchCell(
    `
      const s = await find("notes", { structured: true });
      const p = await find.paths("notes");
      return { s, p };
    `,
    async () => ({
      isError: false,
      text: "Showing notes.txt\nTruncated log.txt\nShowing 2 results\nTruncated output",
    }),
  );
  expect(value).toEqual({
    s: { paths: ["Showing notes.txt", "Truncated log.txt"], truncated: true },
    p: ["Showing notes.txt", "Truncated log.txt"],
  });
});

test("formatFilteredGrepText preserves requested context lines and group separators", () => {
  const lines = ["line1", "line2", "hitA", "line4", "line5", "line6", "hitB", "line8"];
  const text = formatFilteredGrepText(
    [
      { file: "a.ts", line: 3, text: "hitA" },
      { file: "a.ts", line: 7, text: "hitB" },
    ],
    undefined,
    { context: 1, getFileLines: () => lines },
  );
  expect(text).toBe(
    "a.ts\n 2- line2\n 3: hitA\n 4- line4\n--\n 6- line6\n 7: hitB\n 8- line8",
  );
});

test("builtin grep @-prefixed path normalizes NBSP when hydrating structured matches", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-cm-nbsp-grep-"));
  const vm = new VmClient();
  try {
    await writeFile(join(cwd, "my file.ts"), "    const hit = 42;\n");
    const runner = new CellRunner({
      sessionId: "sess-nbsp",
      branchId: "main",
      cwd,
      vm,
      undoStore: new UndoStore({ storageMode: "memory" }),
      jobManager: new JobManager({ runDir: join(cwd, "run") }),
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: new Map(),
      getCatalogSnapshot: () => ({
        callable: [{ name: "grep", description: "Builtin grep" }],
        getExposure: () => "deferred",
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      nestedTools: {
        isOwnFileOverrideActive: () => true,
        getToolSchema: () => ({ description: "Builtin grep", parameters: { type: "object", properties: { pattern: {}, path: {} } } }),
        getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
        executeTool: async (name) => {
          if (name === "grep") return { isError: false, text: "my file.ts:1:const hit = 42;" };
          return { isError: true, text: "unknown" };
        },
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });
    const res = await runner.run({
      toolCallId: "tc-nbsp",
      assistantEntryId: "a-nbsp",
      source: `return await grep("hit", { path: "@my\\u00A0file.ts", structured: true });`,
    });
    expect(res.ok).toBe(true);
    const out = res.cellExec?.value as { matches: Array<{ file: string; line: number; text: string }> };
    expect(out.matches).toEqual([{ file: "my file.ts", line: 1, text: "    const hit = 42;" }]);
  } finally {
    await vm.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("FFF split-collision plain-text grep with context preserves FFF match preview", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-cm-fff-preview-"));
  const vm = new VmClient();
  try {
    const longHit = `\tbridge_marker ${"x".repeat(520)} END_OF_LONG_SOURCE`;
    const preview = `${longHit.trim().slice(0, 500)}...`;
    await writeFile(join(cwd, "real.ts"), `before line\n${longHit}\nafter line\n`);
    await writeFile(join(cwd, "real.ts  [modified in git]"), "other before\nbridge_marker decoy\nother after\n");
    const runner = new CellRunner({
      sessionId: "sess-fff-preview",
      branchId: "main",
      cwd,
      vm,
      undoStore: new UndoStore({ storageMode: "memory" }),
      jobManager: new JobManager({ runDir: join(cwd, "run") }),
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: new Map(),
      getCatalogSnapshot: () => ({
        callable: [
          { name: "grep", description: "FFF grep" },
          { name: "read", description: "Read file" },
        ],
        getExposure: () => "deferred",
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      nestedTools: {
        isOwnFileOverrideActive: () => true,
        getToolSchema: (name) =>
          name === "grep"
            ? { description: "FFF grep", parameters: { type: "object", properties: { pattern: {}, path: {}, cursor: {}, exclude: {}, context: {}, regex: {}, caseSensitive: {} } } }
            : { description: "Read file", parameters: { type: "object", properties: { path: {} } } },
        getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
        executeTool: async (name, args) => {
          if (name === "grep") {
            return {
              isError: false,
              text: `real.ts  [modified in git]\n 2: ${preview}\n 2: bridge_marker decoy`,
            };
          }
          if (name === "read") {
            const p = (args as { path: string }).path;
            const content = await Bun.file(p).text();
            return { isError: false, text: content, structuredContent: { content } };
          }
          return { isError: true, text: "unknown" };
        },
      },
      onTerminalControl: async () => ({ text: "ok" }),
    });
    const res = await runner.run({
      toolCallId: "tc-fff-preview",
      assistantEntryId: "a-fff-preview",
      source: `return await grep("bridge_marker", { glob: "*.ts", structured: false, context: 1 });`,
    });
    expect(res.ok).toBe(true);
    expect(res.cellExec?.value).toBe(`real.ts\n 1- before line\n 2: ${preview}\n 3- after line`);
  } finally {
    await vm.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});
