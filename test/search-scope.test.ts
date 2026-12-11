import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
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
  backend: "fff" | "rg";
  cell: (source: string) => ReturnType<CellRunner["run"]>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cm-search-"));
  const cwd = join(dir, "cwd");
  const external = join(dir, "external folder");
  const vm = new VmClient();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const f = { cwd, external, calls, reply: (_name: string, _args: Record<string, unknown>): NestedToolOutcome | undefined => undefined,
    backend: "fff" as "fff" | "rg",
    cell: (source: string) => runner.run({ source, toolCallId: `cell-${++id}`, assistantEntryId: null }) };
  let id = 0;
  const nestedTools: NestedToolExecutor = {
    isOwnFileOverrideActive: (name) => name === "write",
    getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
    getToolSchema: (name) => name === "grep" || name === "find" || name === "ffind" ? {
      description: "FFF search",
      parameters: { type: "object", properties: Object.fromEntries(
        (name === "grep" ? (f.backend === "fff" ? ["regex", "caseSensitive"] : ["literal", "ignoreCase", "glob"]) : []).concat(["pattern", "path", "exclude", "limit", "context", "cursor"]).map((k) => [k, {}]),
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
    expect(value(await f.cell(`await grep("needle", "new.txt")`))).toEqual({ matches: [], truncated: false });
    expect(value(await f.cell(`await grep("needle", {path:"new.txt", structured:false})`))).toBe("No matches found");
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
    expect(value(await f.cell(`await grep("A+B", {path:${abs}, regex:true, caseSensitive:true})`))).toEqual({ matches: [{ file: "new file.txt", line: 2, text: "  AAB" }], truncated: false });
    expect(value(await f.cell(`await grep("A+B", {path:${abs}, regex:true, caseSensitive:true, structured:false})`))).toContain(" 2:   AAB");
    expect(value(await f.cell(`await grep("a+b", {path:${abs}, literal:true, glob:"*.ts"})`))).toEqual({ matches: [], truncated: false });
    expect(value(await f.cell(`await grep("a+b", {path:${abs}, literal:true, exclude:["*.txt"], structured:false})`))).toBe("No matches found");
  });
});

test("exact-file paging preserves interior BOMs at the start of subsequent pages", async () => {
  await fixture(async (f) => {
    const path = "joined.csv";
    const lines = ["\ufeffhit,1", "\ufeffid,2", "\thit,3  "];
    await writeFile(join(f.cwd, path), lines.join("\r\n"));
    const source = `const opts = ${JSON.stringify({ pattern: "^hit|^\\u{FEFF}id|hit,3", path, regex: true, structured: true, context: 1, includeRaw: true })};`;
    const once = JSON.parse(value(await f.cell(`${source} return JSON.stringify(await grep(opts));`)) as string) as { matches: unknown[] };
    expect(once.matches).toEqual(lines.map((text, i) => ({ file: path, line: i + 1, text })));
    const pages = JSON.parse(value(await f.cell(`${source}
      let cursor, matches = [], pagesText = [];
      for (let i = 0; i < 3; i++) {
        const result = await grep({...opts,limit:1,...(cursor ? {cursor} : {})});
        matches.push(...result.matches);
        pagesText.push(result.raw);
        cursor = result.cursor;
        if (!cursor) break;
      }
      return JSON.stringify({matches, raw: pagesText, done: !cursor});`)) as string);
    expect(pages).toMatchObject({ matches: once.matches, done: true });
    expect((pages as { raw: string[] }).raw[1]).toContain(` 1- ${lines[0]}\n 2: ${lines[1]}\n 3- ${lines[2]}`);
  });
});

test("exact-file cursors reject other snapshots and never fall through after rotation", async () => {
  await fixture(async (f) => {
    const path = "rotating.log";
    const content = "  entry one\nentry two\n";
    const file = join(f.cwd, path);
    await writeFile(file, content);
    await writeFile(join(f.cwd, "copy.log"), content);
    await mkdir(join(f.cwd, "archive"));
    await writeFile(join(f.cwd, "archive", path), "entry archived\n");
    f.reply = (name) => name === "grep" ? fff("archive/rotating.log\n 1: entry archived") : undefined;
    const opts = { path, pattern: "entry", literal: true, ignoreCase: false, limit: 1, structured: true };
    const grep = (args: object) => f.cell(`await grep(${JSON.stringify({ ...opts, ...args })})`);
    const { cursor } = value(await grep({})) as { cursor: string };
    expect(value(await grep({ cursor }))).toEqual({ matches: [{ file: path, line: 2, text: "entry two" }], truncated: false });
    expect(f.calls.filter((c) => c.name === "grep").every((c) => c.args.cursor === undefined)).toBe(true);
    for (const changed of [{ path: "copy.log" }, { pattern: "one" }, { literal: false }, { ignoreCase: true }, { exclude: "*.log" }]) {
      expect((await grep({ cursor, ...changed })).text).toContain("Invalid or stale exact-file grep cursor");
    }
    await writeFile(file, `new line\n${content}`);
    expect((await grep({ cursor })).text).toContain("Invalid or stale exact-file grep cursor");
    await rename(file, `${file}.1`);
    for (const missing of [path, `./${path}`, file, "archive"]) {
      const callCount = f.calls.length;
      expect((await grep({ cursor, path: missing })).text).toContain("Invalid or stale exact-file grep cursor");
      expect(f.calls).toHaveLength(callCount);
    }
    expect(value(await grep({}))).toEqual({ matches: [{ file: "archive/rotating.log", line: 1, text: "entry archived" }], truncated: false });
  });
});

test("concrete FFF grep applies directory excludes to nested path components", async () => {
  await fixture(async (f) => {
    for (const dir of ["test", "contest"]) {
      await mkdir(join(f.cwd, "src", dir), { recursive: true });
      await writeFile(join(f.cwd, "src", dir, "a.ts"), "  needle\n");
    }
    for (const exclude of ["test/", "./test/", ["*.md", "!test/"], "*.md,test/", "src/test/", `${f.cwd}/src/test/`]) {
      f.calls.length = 0;
      expect(value(await f.cell(`await grep("needle", {path:"src/test/a.ts", exclude:${JSON.stringify(exclude)}, structured:true, includeRaw:true})`)))
        .toEqual({ matches: [], truncated: false, raw: "No matches found" });
      expect(f.calls.map((c) => c.name)).toEqual(["grep"]);
    }
    expect(value(await f.cell(`await grep("needle", {path:"src/contest/a.ts", exclude:"test/", glob:"src/**/*.ts", structured:true})`)))
      .toEqual({ matches: [{ file: "src/contest/a.ts", line: 1, text: "  needle" }], truncated: false });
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
    f.reply = (name) => name === "read" ? { isError: false, text: "needle" } : undefined;
    expect((await f.cell(source)).text).toContain("Grep needs the complete structured text");
  });
});

test("ordinary FFF grep preserves literal annotation-shaped paths, page order, raw and glob bridging", async () => {
  await fixture(async (f) => {
    const literal = "notes  [saved in git]";
    const annotated = "src/marked.ts";
    await mkdir(join(f.cwd, "src"));
    await writeFile(join(f.cwd, literal), "    needle\n");
    await writeFile(join(f.cwd, annotated), "\tneedle  \n");
    const raw = `${literal}\n 1: needle\n\n${annotated}  [modified in git]\n 1: needle\n\n[Continue with cursor="fff_next"]`;
    f.reply = (name) => name === "grep" ? fff(raw) : undefined;
    const matches = [{ file: literal, line: 1, text: "    needle" }, { file: annotated, line: 1, text: "\tneedle  " }];
    expect(value(await f.cell(`await grep("needle", {limit:1, structured:true, includeRaw:true})`)))
      .toEqual({ matches, truncated: true, cursor: "fff_next", raw });
    expect(value(await f.cell(`await grep("needle", {path:".", glob:"*.ts", cursor:"fff_next", structured:true})`)))
      .toEqual({ matches: matches.slice(1), truncated: true, cursor: "fff_next" });
    expect(f.calls.at(-1)?.args).toMatchObject({ path: "./**/*.ts", cursor: "fff_next" });
    expect(value(await f.cell(`await grep("needle")`))).toEqual({ matches, truncated: true, cursor: "fff_next" });
    expect(value(await f.cell(`await grep("needle", {structured:false})`))).toBe(raw);
  });
});

test("colliding FFF headers identify hits by the source line, never just by existence", async () => {
  await fixture(async (f) => {
    const file = "real.ts", literal = `${file}  [modified in git]`;
    await writeFile(join(f.cwd, file), "    first\n\tshared\n");
    await writeFile(join(f.cwd, literal), "    second\n shared\n");
    const search = (preview: string, line = 1) => {
      f.reply = (name) => name === "grep" ? fff(`${literal}\n ${line}: ${preview}`) : undefined;
      return f.cell(`await grep(${JSON.stringify(preview)}, {structured:true})`);
    };
    f.reply = (name) => name === "grep" ? fff(`${literal}\n 1: first\n 1: second`) : undefined;
    const both = value(await f.cell(`await grep("first|second", { regex: true, structured: true })`));
    expect(both).toEqual({ matches: [
      { file, line: 1, text: "    first" },
      { file: literal, line: 1, text: "    second" },
    ], truncated: false });
    expect(f.calls.filter(call => call.name === "read")).toHaveLength(2);
    for (const [preview, line] of [["shared", 2], ["stale", 1]] as const) {
      const res = await search(preview, line);
      expect(res.ok).toBe(false);
      expect(res.text).toContain("Cannot unambiguously resolve FFF");
    }
  });
});

test("ordinary rg grep leaves glob, cursor and single-line parsing with the backend", async () => {
  await fixture(async (f) => {
    f.backend = "rg";
    const file = "notes  [saved in git]";
    await writeFile(join(f.cwd, file), "  needle\n");
    const raw = `${file}:1:  needle\nContinue with cursor="rg_next"`;
    f.reply = (name) => name === "grep" ? { text: raw, isError: false } : undefined;
    expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(file)}, regex:false, caseSensitive:true, glob:"notes*", cursor:"rg_prev", structured:true, includeRaw:true})`)))
      .toEqual({ matches: [{ file, line: 1, text: "  needle" }], truncated: true, cursor: "rg_next", raw });
    expect(f.calls).toEqual([{ name: "grep", args: { path: file, pattern: "needle", literal: true, ignoreCase: false, glob: "notes*", cursor: "rg_prev" } }]);
  });
});

test("structured FFF directory and glob grep restore complete source lines", async () => {
  await fixture(async (f) => {
    const file = "long.txt";
    const lines = [
      "\ufeff\tneedle  ", `  needle ${"é".repeat(498)}  `, "    needle\u2028next field\u2029last field\rjoined  ",
      `    needle ${"x".repeat(750)}  `, `needle ${"😀".repeat(150)}`, `needle${" ".repeat(520)}tail`,
    ];
    const display = ["needle", `needle ${"é".repeat(251)}`, "needle\u2028next field\u2029last field\rjoined",
      `needle ${"x".repeat(493)}...`, `needle ${"😀".repeat(126)}`, "needle"];
    for (const dir of [f.cwd, f.external]) {
      await writeFile(join(dir, file), lines.join("\r\n"));
      const raw = `${file}\n${display.map((line, i) => ` ${i + 1}: ${line}`).join("\n")}`;
      f.reply = (name) => name === "grep" ? fff(raw) : undefined;
      const query = (path: string) => f.cell(`JSON.stringify(await grep("needle", {path:${JSON.stringify(path)}, structured:true, includeRaw:true}))`);
      for (const path of [dir, `${dir}/**/*.txt`]) {
        expect(JSON.parse(value(await query(path)) as string)).toEqual({
          matches: lines.map((text, i) => ({ file: dir === f.cwd ? file : join(dir, file), line: i + 1, text })), truncated: false, raw,
        });
      }
    }
    f.reply = (name) => name === "grep" ? fff(`${file}\n 1: stale needle`) : undefined;
    expect(value(await f.cell(`await grep("needle", {structured:true})`))).toEqual({
      matches: [{ file, line: 1, text: "stale needle" }], truncated: false,
    });
    f.reply = (name) => name === "grep" ? fff(`${file}\n 1: needle`) : name === "read" ? { isError: true, text: "external read denied" } : undefined;
    expect((await f.cell(`await grep("needle", {path:${JSON.stringify(f.external)}, structured:true})`)).text).toContain("external read denied");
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
      expect(value(await f.cell(`await grep("needle", ${JSON.stringify(path)})`))).toEqual({ matches: [{ file, line: 1, text: "    needle" }], truncated: false });
      expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(path)}, structured:false})`))).toBe(`${file}\n 1: needle`);
    }
    const exact = value(await f.cell(`await grep("needle", {path:${JSON.stringify(file)}, structured:true})`));
    expect(exact).toEqual({ matches: [{ file, line: 1, text: "    needle" }], truncated: false });

    // Bracketed filenames like "[draft]" and "[No exact matches]" must be rebased as file headers,
    // while genuine FFF audit-mode headers like "[mode: literal, case-sensitive]" stay verbatim.
    const bracketFile = join(f.external, "[draft]");
    const bannerFile = join(f.external, "[No exact matches]");
    await writeFile(bracketFile, "needle special\n");
    await writeFile(bannerFile, "ctx\nneedle banner\n");
    f.reply = (name) => name === "grep" ? fff("[mode: literal, case-sensitive]\n\n[draft]\n 1: needle special") : undefined;
    expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(f.external)}, structured:false})`)))
      .toBe(`[mode: literal, case-sensitive]\n\n${bracketFile}\n 1: needle special`);
    f.reply = (name) => name === "grep" ? fff("[No exact matches]\n 1- ctx\n 2: needle banner") : undefined;
    expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(f.external)}, structured:false})`)))
      .toBe(`${bannerFile}\n 1- ctx\n 2: needle banner`);
    expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(f.external)}, structured:true})`)))
      .toEqual({ matches: [{ file: bannerFile, line: 2, text: "needle banner" }], truncated: false });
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
      expect(value(await f.cell(`await ${helper}({path:${scope}})`))).toEqual({ paths: [file], cursor: "3", truncated: true });
      expect(value(await f.cell(`await ${helper}({path:${scope}, structured:false})`))).toBe(`${file}\n\n${notice}`);
      expect(value(await f.cell(`await ${helper}.paths({path:${scope}})`))).toEqual([file]);
    }
    // Ancestor files outside scope (e.g. ~/.DS_Store or parent AGENTS.md) must not cause false ambiguity
    await writeFile(join(f.external, "..", "example space.txt"), "different\n");
    expect(value(await f.cell(`await find.paths({path:${scope}})`))).toEqual([file]);
    f.reply = (name) => name === "grep" ? fff("example space.txt\n 1: needle") : undefined;
    expect(value(await f.cell(`await grep("needle", {path:${scope},structured:true})`))).toEqual({
      matches: [{ file, line: 1, text: "needle" }],
      truncated: false,
    });

    // Genuine within-scope ambiguity (e.g. nested same-named dir sub/dup.txt vs sub/sub/dup.txt) must still throw
    const subDir = join(f.external, "sub");
    await mkdir(join(subDir, "sub"), { recursive: true });
    await writeFile(join(subDir, "dup.txt"), "outer\n");
    await writeFile(join(subDir, "sub", "dup.txt"), "inner\n");
    const subScope = JSON.stringify(`${subDir}/**`);
    f.reply = (name) => name === "find" ? fff("sub/dup.txt") : name === "grep" ? fff("sub/dup.txt\n 1: outer") : undefined;
    const ambigFind = await f.cell(`await find.paths({path:${subScope}})`);
    expect(ambigFind.ok).toBe(false);
    expect(ambigFind.text).toContain("Cannot unambiguously resolve FFF result");
    const ambigGrep = await f.cell(`await grep("outer", {path:${subScope},structured:true})`);
    expect(ambigGrep.ok).toBe(false);
    expect(ambigGrep.text).toContain("Cannot unambiguously resolve FFF result");
  });
});

test("external FFF find and grep silently filter out-of-scope sibling and deeper glob hits", async () => {
  await fixture(async (f) => {
    const siblingDir = join(f.external, "..", "sibling-repo");
    await mkdir(siblingDir, { recursive: true });
    await writeFile(join(siblingDir, "outside.ts"), "needle outside\n");
    await mkdir(join(f.external, "nested"), { recursive: true });
    const topFile = join(f.external, "top.ts");
    const deepFile = join(f.external, "nested", "deep.ts");
    await writeFile(topFile, "  needle top\n");
    await writeFile(deepFile, "  needle deep\n");

    // 1. Out-of-scope sibling returned alongside an in-scope file (ancestor index reuse)
    f.reply = (name) => name === "find"
      ? fff("sibling-repo/outside.ts\ntop.ts")
      : name === "grep"
        ? fff("sibling-repo/outside.ts\n 1: needle outside\n\ntop.ts\n 1: needle top")
        : undefined;
    expect(value(await f.cell(`await find.paths({path:${JSON.stringify(f.external)}})`))).toEqual([topFile]);
    expect(value(await f.cell(`await find({path:${JSON.stringify(f.external)}, structured:false})`))).toBe(topFile);
    expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(f.external)}, structured:true})`))).toEqual({
      matches: [{ file: topFile, line: 1, text: "  needle top" }],
      truncated: false,
    });
    expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(f.external)}, structured:false})`))).toBe(`${topFile}\n 1: needle top`);

    // 2. Single-level glob (dir/*) filters out deeper recursive hits returned by FFF instead of throwing
    const shallowGlob = JSON.stringify(`${f.external}/*`);
    f.reply = (name) => name === "find"
      ? fff("nested/deep.ts\ntop.ts")
      : name === "grep"
        ? fff("nested/deep.ts\n 1: needle deep\n\ntop.ts\n 1: needle top")
        : undefined;
    expect(value(await f.cell(`await find.paths({path:${shallowGlob}})`))).toEqual([topFile]);
    expect(value(await f.cell(`await grep("needle", {path:${shallowGlob}, structured:true})`))).toEqual({
      matches: [{ file: topFile, line: 1, text: "  needle top" }],
      truncated: false,
    });
    // A10: external structured grep raw (explicit includeRaw or context-implied) filters out-of-scope file blocks while preserving original in-scope preview text
    expect(value(await f.cell(`await grep("needle", {path:${shallowGlob}, structured:true, includeRaw:true})`))).toEqual({
      matches: [{ file: topFile, line: 1, text: "  needle top" }],
      truncated: false,
      raw: "top.ts\n 1: needle top",
    });
    f.reply = (name) => name === "grep"
      ? fff("nested/deep.ts\n 1- out before\n 2: needle deep\n 3- out after\n\ntop.ts\n 1: needle top")
      : undefined;
    expect(value(await f.cell(`await grep("needle", {path:${shallowGlob}, structured:true, context:1})`))).toEqual({
      matches: [{ file: topFile, line: 1, text: "  needle top" }],
      truncated: false,
      raw: "top.ts\n 1: needle top",
    });

    // 3. All hits out of scope yields empty results / "No matches found" cleanly
    f.reply = (name) => name === "find"
      ? fff("sibling-repo/outside.ts")
      : name === "grep"
        ? fff("sibling-repo/outside.ts\n 1: needle outside")
        : undefined;
    expect(value(await f.cell(`await find({path:${JSON.stringify(f.external)}})`))).toEqual({ paths: [], truncated: false });
    expect(value(await f.cell(`await find({path:${JSON.stringify(f.external)}, structured:false})`))).toBe("No files found matching pattern");
    expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(f.external)}, structured:true})`))).toEqual({ matches: [], truncated: false });
    expect(value(await f.cell(`await grep("needle", {path:${JSON.stringify(f.external)}, structured:false})`))).toBe("No matches found");
  });
});

test("FFF ignoreCase/caseSensitive bridges auto, regex, literal, and exact-file paths consistently", async () => {
  await fixture(async (f) => {
    const file = join(f.cwd, "case.ts");
    await writeFile(file, "const FOO_BAR = 1;\nconst foo_bar = 2;\n");

    // 1. Directory auto (plain uppercase) + ignoreCase: true -> lowercase literal for FFF
    await f.cell(`await grep({ pattern: "FOO_BAR", path: ${JSON.stringify(f.cwd)}, ignoreCase: true })`);
    // 2. Directory auto (plain uppercase) + caseSensitive: false -> lowercase literal for FFF
    await f.cell(`await grep({ pattern: "FOO_BAR", path: ${JSON.stringify(f.cwd)}, caseSensitive: false })`);
    // 3. Directory regex + ignoreCase: true -> inline (?i:...) for FFF
    await f.cell(`await grep({ pattern: "FOO.BAR", path: ${JSON.stringify(f.cwd)}, regex: true, ignoreCase: true })`);
    // 4. Directory regex + caseSensitive: false -> inline (?i:...) for FFF
    await f.cell(`await grep({ pattern: "FOO|BAR", path: ${JSON.stringify(f.cwd)}, regex: true, caseSensitive: false })`);
    // 5. Directory auto with regex metachars + ignoreCase: true -> regex + inline (?i:...)
    await f.cell(`await grep({ pattern: "FOO.BAR", path: ${JSON.stringify(f.cwd)}, ignoreCase: true })`);

    const grepCalls = f.calls.filter((c) => c.name === "grep").map((c) => c.args);
    expect(grepCalls).toEqual([
      { path: f.cwd, pattern: "foo_bar", caseSensitive: false },
      { path: f.cwd, pattern: "foo_bar", caseSensitive: false },
      { path: f.cwd, pattern: "(?i)FOO.BAR", regex: true, caseSensitive: false },
      { path: f.cwd, pattern: "(?i)FOO|BAR", regex: true, caseSensitive: false },
      { path: f.cwd, pattern: "foo.bar", caseSensitive: false },
    ]);

    // 6. Exact-file path with caseSensitive: false matches both uppercase and lowercase lines
    const exactCaseFalse = value(await f.cell(
      `await grep({ pattern: "FOO_BAR", path: ${JSON.stringify(file)}, caseSensitive: false, structured: true })`,
    )) as { matches: Array<{ line: number; text: string }> };
    expect(exactCaseFalse.matches.map((m) => m.line)).toEqual([1, 2]);
  });
});

test("invalid regex fails with INVALID_REGEX across both FFF directory and exact-file grep", async () => {
  await fixture(async (f) => {
    const file = join(f.cwd, "re.ts");
    await writeFile(file, "const alpha = 1;\n");

    const dirErr = value(await f.cell(`
      try {
        await grep({ pattern: "[unclosed", path: ${JSON.stringify(f.cwd)}, regex: true });
        return { threw: false };
      } catch (e) {
        return { threw: true, code: e.code, toolName: e.toolName, message: e.message };
      }
    `)) as { threw: boolean; code?: string; toolName?: string; message?: string };
    expect(dirErr.threw).toBe(true);
    expect(dirErr.code).toBe("INVALID_REGEX");
    expect(dirErr.toolName).toBe("grep");

    const fileErr = value(await f.cell(`
      try {
        await grep({ pattern: "[unclosed", path: ${JSON.stringify(file)}, regex: true });
        return { threw: false };
      } catch (e) {
        return { threw: true, code: e.code, toolName: e.toolName, message: e.message };
      }
    `)) as { threw: boolean; code?: string; toolName?: string; message?: string };
    expect(fileErr.threw).toBe(true);
    expect(fileErr.code).toBe("INVALID_REGEX");
    expect(fileErr.toolName).toBe("grep");

    // Valid Rust regex syntax (inline flags, POSIX classes, literal ] first in class) must pass
    for (const pat of ["(?i)alpha", "[[:alpha:]]+", "[]a]"]) {
      const ok = await f.cell(`await grep({ pattern: ${JSON.stringify(pat)}, path: ${JSON.stringify(f.cwd)}, regex: true })`);
      expect(ok.ok, `expected valid regex ${pat} to succeed, got: ${ok.text}`).toBe(true);
    }
  });
});

test("review round-1: FFF (?i) prefix preserves (?x) comments & partial groups, accepts [^^], rejects [z-a]/a{2,1}, and falls back to literal on auto invalid regex", async () => {
  await fixture(async (f) => {
    // B5: (?x) comment and partial (?i:FOO)BAR must use leading (?i), never wrap trailing )
    await f.cell(`await grep({ pattern: "(?x)alpha # note", path: ${JSON.stringify(f.cwd)}, regex: true, ignoreCase: true })`);
    await f.cell(`await grep({ pattern: "(?i:FOO)BAR", path: ${JSON.stringify(f.cwd)}, regex: true, caseSensitive: false })`);
    // B6: [^^] is valid Rust regex (not caret)
    await f.cell(`await grep({ pattern: "[^^]", path: ${JSON.stringify(f.cwd)}, regex: true })`);
    await f.cell(`await grep({ pattern: "[^^]", path: ${JSON.stringify(f.cwd)}, regex: true, ignoreCase: true })`);
    // A3 note: auto mode with unclosed paren + ignoreCase falls back to lowercase literal instead of throwing
    await f.cell(`await grep({ pattern: "FOO(", path: ${JSON.stringify(f.cwd)}, ignoreCase: true })`);

    const grepCalls = f.calls.filter((c) => c.name === "grep").map((c) => c.args);
    expect(grepCalls).toEqual([
      { path: f.cwd, pattern: "(?i)(?x)alpha # note", regex: true, caseSensitive: false },
      { path: f.cwd, pattern: "(?i)(?i:FOO)BAR", regex: true, caseSensitive: false },
      { path: f.cwd, pattern: "[^^]", regex: true },
      { path: f.cwd, pattern: "(?i)[^^]", regex: true, caseSensitive: false },
      { path: f.cwd, pattern: "foo(", caseSensitive: false },
    ]);

    // A4 & B7: reversed character class range [z-a] and reversed repetition range a{2,1} fail with INVALID_REGEX
    for (const bad of ["[z-a]", "a{2,1}"]) {
      const errRes = value(await f.cell(`
        try {
          await grep({ pattern: ${JSON.stringify(bad)}, path: ${JSON.stringify(f.cwd)}, regex: true });
          return { threw: false };
        } catch (e) {
          return { threw: true, code: e.code, toolName: e.toolName };
        }
      `)) as { threw: boolean; code?: string; toolName?: string };
      expect(errRes).toEqual({ threw: true, code: "INVALID_REGEX", toolName: "grep" });
    }
  });
});

test("review round-2: Rust regex validation via rg accepts (?x) comments, [a--b], and [😀-😂] while rejecting [\\q]", async () => {
  await fixture(async (f) => {
    // B3: (?i)(?x) comment containing [z-a] must pass in both explicit regex and auto+ignoreCase modes
    await f.cell(`await grep({ pattern: "(?i)(?x)foo # [z-a]", path: ${JSON.stringify(f.cwd)}, regex: true, ignoreCase: true })`);
    await f.cell(`await grep({ pattern: "(?i)(?x)foo # [z-a]", path: ${JSON.stringify(f.cwd)}, caseSensitive: false })`);
    // B11: Rust character class set difference [a--b] in auto mode + caseSensitive:false stays regex
    await f.cell(`await grep({ pattern: "[a--b]", path: ${JSON.stringify(f.cwd)}, caseSensitive: false })`);
    // INC2: non-BMP emoji range [😀-😂] passes
    await f.cell(`await grep({ pattern: "[😀-😂]", path: ${JSON.stringify(f.cwd)}, regex: true })`);

    const grepCalls = f.calls.filter((c) => c.name === "grep").map((c) => c.args);
    expect(grepCalls).toEqual([
      { path: f.cwd, pattern: "(?i)(?x)foo # [z-a]", regex: true, caseSensitive: false },
      { path: f.cwd, pattern: "(?i)(?x)foo # [z-a]", caseSensitive: false },
      { path: f.cwd, pattern: "[a--b]", caseSensitive: false },
      { path: f.cwd, pattern: "[😀-😂]", regex: true },
    ]);

    // B12: invalid escape [\q] fails with INVALID_REGEX without invoking FFF backend
    const callsBefore = f.calls.length;
    const badEsc = value(await f.cell(`
      try {
        await grep({ pattern: "[\\\\q]", path: ${JSON.stringify(f.cwd)}, regex: true });
        return { threw: false };
      } catch (e) {
        return { threw: true, code: e.code, toolName: e.toolName };
      }
    `)) as { threw: boolean; code?: string; toolName?: string };
    expect(badEsc).toEqual({ threw: true, code: "INVALID_REGEX", toolName: "grep" });
    expect(f.calls.length).toBe(callsBefore);
  });
});

test("A87 regression: equivalent absolute search root inside cwd keeps matching FFF glob results", async () => {
  await fixture(async (f) => {
    const absSrc = join(f.cwd, "src");
    await mkdir(join(absSrc, "components"), { recursive: true });
    await mkdir(join(absSrc, "views", "components"), { recursive: true });
    await writeFile(join(absSrc, "Other.ts"), "export const other = 'ScopeMarker';\n");
    await writeFile(join(absSrc, "components", "Button.ts"), "export const btn = 'ScopeMarker';\n");
    await writeFile(join(absSrc, "views", "components", "Panel.ts"), "export const panel = 'ScopeMarker';\n");
    await writeFile(join(absSrc, "notes.md"), "ScopeMarker in markdown\n");

    f.reply = (name) =>
      name === "grep"
        ? {
            isError: false,
            text: [
              "src/Other.ts",
              " 1: export const other = 'ScopeMarker';",
              "src/components/Button.ts",
              " 1: export const btn = 'ScopeMarker';",
              "src/views/components/Panel.ts",
              " 1: export const panel = 'ScopeMarker';",
              "src/notes.md",
              " 1: ScopeMarker in markdown",
            ].join("\n"),
          }
        : undefined;

    const res = value(await f.cell(
      `await grep("ScopeMarker", { path: ${JSON.stringify(absSrc)}, glob: "*.ts", exclude: "test/", structured: true, includeRaw: true })`,
    )) as { matches: Array<{ file: string; line: number; text: string }>; truncated: boolean };

    expect(res.matches.map((m) => m.file)).toEqual([
      "src/Other.ts",
      "src/components/Button.ts",
      "src/views/components/Panel.ts",
    ]);
  });
});

test("A1 regression: Pi builtin structured grep hydrates indentation from search root or target file", async () => {
  await fixture(async (f) => {
    f.backend = "rg";
    await mkdir(join(f.cwd, "sub"), { recursive: true });
    await writeFile(join(f.cwd, "same.ts"), "export const a = 0;\n\tconst needleKey = 1;\n");
    await writeFile(join(f.cwd, "sub", "same.ts"), "export const a = 0;\n    const needleKey = 1;\n");

    f.reply = (name) =>
      name === "grep"
        ? { isError: false, text: "same.ts:2: const needleKey = 1;" }
        : undefined;

    const dirRes = value(await f.cell(
      `await grep("needleKey", { path: "sub", glob: "*.ts" })`,
    )) as { matches: Array<{ file: string; line: number; text: string }> };
    expect(dirRes.matches).toEqual([
      { file: "same.ts", line: 2, text: "    const needleKey = 1;" },
    ]);

    const fileRes = value(await f.cell(
      `await grep("needleKey", { path: "sub/same.ts" })`,
    )) as { matches: Array<{ file: string; line: number; text: string }> };
    expect(fileRes.matches).toEqual([
      { file: "same.ts", line: 2, text: "    const needleKey = 1;" },
    ]);

    // R2 A1: leading '@' on raw.path matches Pi builtin path-utils stripping
    const atDirRes = value(await f.cell(
      `await grep("needleKey", { path: "@sub", glob: "*.ts" })`,
    )) as { matches: Array<{ file: string; line: number; text: string }> };
    expect(atDirRes.matches).toEqual([
      { file: "same.ts", line: 2, text: "    const needleKey = 1;" },
    ]);

    const atFileRes = value(await f.cell(
      `await grep("needleKey", { path: "@sub/same.ts" })`,
    )) as { matches: Array<{ file: string; line: number; text: string }> };
    expect(atFileRes.matches).toEqual([
      { file: "same.ts", line: 2, text: "    const needleKey = 1;" },
    ]);
  });
});

test("A5 regression: bridgedGlob plain-text grep preserves context lines for matching files", async () => {
  await fixture(async (f) => {
    f.backend = "fff";
    await mkdir(join(f.cwd, "src"), { recursive: true });
    await writeFile(join(f.cwd, "src", "keep.ts"), "const before = 1;\nconst targetHit = 2;\nconst after = 3;\n");
    await writeFile(join(f.cwd, "src", "drop.md"), "before md\ntargetHit md\nafter md\n");

    f.reply = (name) =>
      name === "grep"
        ? {
            isError: false,
            text: [
              "src/keep.ts",
              " 1- const before = 1;",
              " 2: const targetHit = 2;",
              " 3- const after = 3;",
              "",
              "src/drop.md",
              " 1- before md",
              " 2: targetHit md",
              " 3- after md",
              "",
              'Continue with cursor="c-ctx"',
            ].join("\n"),
          }
        : undefined;

    const plain = value(
      await f.cell(`await grep("targetHit", { path: "src", glob: "*.ts", context: 1, structured: false })`),
    ) as string;
    expect(plain).toContain("src/keep.ts");
    expect(plain).toContain(" 1- const before = 1;");
    expect(plain).toContain(" 2: const targetHit = 2;");
    expect(plain).toContain(" 3- const after = 3;");
    expect(plain).not.toContain("src/drop.md");
    expect(plain).not.toContain("before md");
    expect(plain).toContain('Continue with cursor="c-ctx"');
  });
});
