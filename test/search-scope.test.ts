import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AssistantBatchLatch, CellRunner, type NestedToolExecutor, type NestedToolOutcome } from "../src/execution/index.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

async function fixture(run: (f: {
  cwd: string;
  external: string;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  reply: (name: string, args: Record<string, unknown>) => NestedToolOutcome | undefined;
  cell: (source: string) => ReturnType<CellRunner["run"]>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cm-search-"));
  const cwd = join(dir, "cwd");
  const external = join(dir, "external folder");
  const vm = new VmClient();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const f = { cwd, external, calls, reply: (_name: string, _args: Record<string, unknown>): NestedToolOutcome | undefined => undefined,
    cell: (source: string) => runner.run({ source, toolCallId: `cell-${++id}`, assistantEntryId: null }) };
  let id = 0;
  const nestedTools: NestedToolExecutor = {
    isOwnFileOverrideActive: (name) => name === "write",
    getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
    getToolSchema: (name) => name === "grep" || name === "find" || name === "ffind" ? {
      description: "FFF search",
      parameters: { type: "object", properties: Object.fromEntries(
        (name === "grep" ? ["regex", "caseSensitive"] : []).concat(["pattern", "path", "exclude", "limit", "context", "cursor"]).map((k) => [k, {}]),
      ) },
    } : undefined,
    async executeTool(name, args) {
      const rec = args as Record<string, unknown>;
      calls.push({ name, args: rec });
      const overridden = f.reply(name, rec);
      if (overridden) return overridden;
      if (name === "write") {
        await writeFile(resolve(cwd, String(rec.path)), String(rec.content));
        return { isError: false, text: "wrote" };
      }
      if (name === "read") {
        const content = await readFile(String(rec.path), "utf8");
        return { isError: false, text: content, structuredContent: { content } };
      }
      return { isError: false, text: "No matches found" };
    },
  };
  const runner = new CellRunner({
    sessionId: "search", branchId: "main", cwd, vm, nestedTools,
    undoStore: new UndoStore({ storageMode: "memory" }),
    jobManager: new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "receipt") }),
    batchLatch: new AssistantBatchLatch(), sessionKvStore: new Map(),
    getCatalogSnapshot: () => ({ callable: [{ name: "find" }, { name: "ffind" }] }),
    getActiveKeepHelpers: () => new Map(), appendKeepEntry: () => {},
    onTerminalControl: async () => ({ text: "unexpected terminal control" }),
  });
  try {
    await mkdir(cwd);
    await mkdir(external);
    await run(f);
  } finally {
    await vm.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

const fff = (text: string): NestedToolOutcome => ({
  isError: false, text, details: { totalMatched: 1, totalFiles: 1, indexReady: true },
});

function value(result: Awaited<ReturnType<CellRunner["run"]>>) {
  expect(result.ok, result.text).toBe(true);
  return result.cellExec!.value;
}

test("concrete grep cannot promote unrelated FFF exact results", async () => {
  await fixture(async (f) => {
    await writeFile(join(f.cwd, "new.txt"), "different content\n");
    await writeFile(join(f.cwd, "old.txt"), "needle\n");
    f.reply = (name) => name === "grep" ? fff("old.txt\n 1: needle") : undefined;
    expect(value(await f.cell(`await grep("needle", {path:"new.txt", structured:true})`))).toEqual({ matches: [], truncated: false });
    expect(value(await f.cell(`await grep("needle", "new.txt")`))).toBe("No matches found");
  });
});

test("concrete grep sees fresh hits with literal, regex, case and file constraints", async () => {
  await fixture(async (f) => {
    const file = join(f.cwd, "new file.txt");
    f.reply = (name) => name === "grep" ? fff("old.txt\n 1: A+B") : undefined;
    const source = `await grep("A+B", {path:"new file.txt", literal:true, ignoreCase:true, structured:true, limit:1})`;
    const first = value(await f.cell(`await write("new file.txt", ${JSON.stringify("  a+b\n  AAB\n    a+b\n")}); return ${source};`)) as { matches: unknown[]; cursor: string; truncated: boolean };
    expect(first.matches).toEqual([{ file: "new file.txt", line: 1, text: "  a+b" }]);
    expect(first.truncated).toBe(true);
    expect(value(await f.cell(source.replace("limit:1", `limit:1, cursor:${JSON.stringify(first.cursor)}`)))).toEqual({ matches: [{ file: "new file.txt", line: 3, text: "    a+b" }], truncated: false });
    const abs = JSON.stringify(file);
    expect(value(await f.cell(`await grep("A+B", {path:${abs}, regex:true, caseSensitive:true})`))).toContain(" 2:   AAB");
    expect(value(await f.cell(`await grep("a+b", {path:${abs}, literal:true, glob:"*.ts"})`))).toBe("No matches found");
    expect(value(await f.cell(`await grep("a+b", {path:${abs}, literal:true, exclude:["*.txt"]})`))).toBe("No matches found");
  });
});

test("concrete grep does not bypass nested grep or raw-read policy", async () => {
  await fixture(async (f) => {
    await writeFile(join(f.cwd, "target.txt"), "needle\n");
    const source = `await grep("needle", "target.txt")`;
    f.reply = (name) => name === "grep" ? { isError: true, immediate: true, text: "grep denied by policy" } : undefined;
    expect((await f.cell(source)).text).toContain("grep denied by policy");
    expect(f.calls.map((c) => c.name)).toEqual(["grep"]);
    f.reply = (name) => name === "read" ? { isError: true, immediate: true, text: "read denied by policy" } : undefined;
    expect((await f.cell(source)).text).toContain("read denied by policy");
    expect(f.calls.map((c) => c.name)).toEqual(["grep", "grep", "read"]);
    f.reply = (name) => name === "read" ? { isError: false, text: "needle", structuredContent: { content: "needle", truncated: true } } : undefined;
    expect((await f.cell(source)).text).toContain("Grep needs the complete structured text");
  });
});

test("external FFF grep rebases both directory and glob hits, not cwd lookalikes", async () => {
  await fixture(async (f) => {
    const file = join(f.external, "nest", "example.txt");
    await mkdir(join(f.external, "nest"));
    await mkdir(join(f.cwd, "nest"));
    await writeFile(file, "    needle\n");
    await writeFile(join(f.cwd, "nest", "example.txt"), "\tneedle\n");
    f.reply = (name) => name === "grep" ? fff("nest/example.txt  [modified in git]\n 1: needle") : undefined;
    for (const path of [f.external, `${f.external}/**/*.txt`, "../external folder/**"]) {
      expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(path)}, structured:true})`))).toEqual({ matches: [{ file, line: 1, text: "    needle" }], truncated: false });
    }
    const exact = value(await f.cell(`await grep("needle", {path:${JSON.stringify(file)}, structured:true})`));
    expect(exact).toEqual({ matches: [{ file, line: 1, text: "    needle" }], truncated: false });
  });
});

test("external find preserves notices and does not guess across possible auxiliary roots", async () => {
  await fixture(async (f) => {
    const file = join(f.external, "example space.txt");
    await writeFile(file, "needle\n");
    const scope = JSON.stringify(`${f.external}/**`);
    const notice = '[1 more match available. cursor="3" to continue]';
    f.reply = (name) => name === "find" || name === "ffind" ? fff(`example space.txt  [untracked in git]\n\n${notice}`) : undefined;
    for (const helper of ["find", "ffind"]) {
      expect(value(await f.cell(`await ${helper}({path:${scope}})`))).toBe(`${file}\n\n${notice}`);
      expect(value(await f.cell(`await ${helper}.paths({path:${scope}})`))).toEqual([file]);
    }
    await writeFile(join(f.external, "..", "example space.txt"), "different\n");
    const found = await f.cell(`await find.paths({path:${scope}})`);
    expect(found.ok).toBe(false);
    expect(found.text).toContain("Cannot unambiguously resolve FFF result");
    f.reply = (name) => name === "grep" ? fff("example space.txt\n 1: needle") : undefined;
    expect((await f.cell(`await grep("needle", {path:${scope},structured:true})`)).text).toContain("Cannot unambiguously resolve FFF result");
    expect(f.calls.some((c) => c.name === "read")).toBe(false);
  });
});
