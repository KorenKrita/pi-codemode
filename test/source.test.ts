import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QuickJS, EvalFlags } from "quickjs-wasi";
import { VmClient } from "../src/runtime/vm-client.ts";
import {
  CellOptionsError,
  CellWrapError,
  RawBlockError,
  extractReachesTools,
  isReservedHostName,
  normalizeMcpReachPrefix,
  parseCellOptions,
  stripPostludeRawBlocks,
  wrapCellSource,
  type BindingKind,
  CELL_WRAPPER_HASH,
  CELL_WRAPPER_PROTOCOL_VERSION,
  computeCellWrapperHash,
  RAW_BLOCKS_HASH,
} from "../src/source/index.ts";

const QJS_WASM = readFileSync(
  join(import.meta.dir, "../node_modules/quickjs-wasi/quickjs.wasm"),
);

async function createTestHarness() {
  const vm = await QuickJS.create({ wasm: QJS_WASM });
  vm.evalCode(`
    (() => {
      const ns = Object.create(null);
      const meta = Object.create(null);
      Object.defineProperty(globalThis, "__cm_get", {
        value: (k) => ns[k],
        writable: false, configurable: false, enumerable: false,
      });
      Object.defineProperty(globalThis, "__cm_set", {
        value: (k, v, kind) => { ns[k] = v; meta[k] = kind; },
        writable: false, configurable: false, enumerable: false,
      });
      Object.defineProperty(globalThis, "__cm_meta_snapshot", {
        value: () => JSON.stringify(meta),
        writable: false, configurable: false, enumerable: false,
      });
    })();
  `).dispose();

  const runCell = async (
    rawSource: string,
  ): Promise<{ ok: true; value: unknown; meta: Record<string, BindingKind>; lintWarnings: number } | { ok: false; error: string }> => {
    const stripped = stripPostludeRawBlocks(rawSource);
    parseCellOptions(stripped.jsSource);
    const meta = JSON.parse(
      vm.evalCode("globalThis.__cm_meta_snapshot()").consume((h) => h.toString()),
    ) as Record<string, BindingKind>;
    const wrapped = wrapCellSource(stripped.jsSource, meta);
    const pHandle = vm.evalCode(wrapped.wrappedSource, "cell.js", EvalFlags.TYPE_GLOBAL);
    const settledP = vm.resolvePromise(pHandle);
    pHandle.dispose();
    vm.executePendingJobs();
    const settled = await settledP;
    if ("value" in settled) {
      vm.evalCode(`if (typeof globalThis.__cellPublish === "function") { globalThis.__cellPublish(); delete globalThis.__cellPublish; }`).dispose();
      const val = vm.dump(settled.value);
      settled.value.dispose();
      const nextMeta = JSON.parse(
        vm.evalCode("globalThis.__cm_meta_snapshot()").consume((h) => h.toString()),
      ) as Record<string, BindingKind>;
      return { ok: true, value: val, meta: nextMeta, lintWarnings: wrapped.lintWarnings.length };
    }
    vm.evalCode(`delete globalThis.__cellPublish;`).dispose();
    const err = settled.error.toString();
    settled.error.dispose();
    return { ok: false, error: err };
  };

  return { vm, runCell };
}

describe("DP1 src/source: postlude raw blocks", () => {
  test("passes through plain JS unchanged", () => {
    const src = "const x = 1;\nx + 2;\n";
    const res = stripPostludeRawBlocks(src);
    expect(res.hasRawBlocks).toBe(false);
    expect(res.jsSource).toBe(src);
    expect(Object.keys(res.rawBlocks)).toEqual([]);
  });

  test("strips multiple raw blocks preserving backslashes, backticks, $, quotes, CRLF, and exact trailing newline rules", () => {
    const src = [
      "const a = raw.PATCH_1;",
      "const b = raw.EMPTY;",
      "const c = raw.WITH_NL;",
      "=== raw:PATCH_1 ===",
      "const s = `hello ${name} \\n \\\\ \"'`;",
      "// @options: {\"invalid\": true}",
      "=== end:PATCH_1 ===",
      "",
      "=== raw:EMPTY ===",
      "=== end:EMPTY ===",
      "=== raw:WITH_NL ===",
      "line1",
      "",
      "=== end:WITH_NL ===",
    ].join("\n");

    const res = stripPostludeRawBlocks(src);
    expect(res.hasRawBlocks).toBe(true);
    expect(res.jsSource).toBe("const a = raw.PATCH_1;\nconst b = raw.EMPTY;\nconst c = raw.WITH_NL;\n");
    expect(res.rawBlocks.PATCH_1).toBe("const s = `hello ${name} \\n \\\\ \"'`;\n// @options: {\"invalid\": true}");
    expect(res.rawBlocks.EMPTY).toBe("");
    expect(res.rawBlocks.WITH_NL).toBe("line1\n");
    // Ensure // @options: inside raw block does NOT interfere with JS directive parsing!
    expect(parseCellOptions(res.jsSource).found).toBe(false);
  });

  test("ignores marker-shaped lines inside template literals, strings, comments, and regexes", () => {
    const src = [
      "const t = `",
      "=== raw:FAKE_TPL ===",
      "body",
      "=== end:FAKE_TPL ===",
      "${`nested",
      "=== raw:FAKE_NESTED ===",
      "`}`;",
      "/*",
      "=== raw:FAKE_COMMENT ===",
      "*/",
      "// === raw:FAKE_LINE ===",
      "const r = /foo/;",
      "const out = t.length + (r.test('foo') ? 1 : 0);",
      "=== raw:REAL ===",
      "actual payload",
      "=== end:REAL ===",
    ].join("\n");

    const res = stripPostludeRawBlocks(src);
    expect(res.hasRawBlocks).toBe(true);
    expect(Object.keys(res.rawBlocks)).toEqual(["REAL"]);
    expect(res.rawBlocks.REAL).toBe("actual payload");
    expect(res.jsSource).toContain("=== raw:FAKE_TPL ===");
    expect(res.jsSource).toContain("=== raw:FAKE_NESTED ===");
  });

  test("supports unique suffix names when payload contains literal delimiter text", () => {
    const src = [
      "write('a.md', raw.DOC_7f2a);",
      "=== raw:DOC_7f2a ===",
      "=== raw:INNER ===",
      "=== end:INNER ===",
      "=== end:DOC_7f2a ===",
    ].join("\n");
    const res = stripPostludeRawBlocks(src);
    expect(res.rawBlocks.DOC_7f2a).toBe("=== raw:INNER ===\n=== end:INNER ===");
  });

  test("rejects unclosed block, duplicate block name, and trailing JS after postlude", () => {
    expect(() => stripPostludeRawBlocks("const x = 1;\n=== raw:A ===\nhello")).toThrow(RawBlockError);
    expect(() =>
      stripPostludeRawBlocks("const x = 1;\n=== raw:A ===\n1\n=== end:A ===\n=== raw:A ===\n2\n=== end:A ==="),
    ).toThrow(RawBlockError);
    expect(() =>
      stripPostludeRawBlocks("const x = 1;\n=== raw:A ===\n1\n=== end:A ===\nconst after = 2;"),
    ).toThrow(RawBlockError);
  });

  test("ignores indented marker-shaped lines", () => {
    const src = "const x = 1;\n  // comment\n";
    expect(stripPostludeRawBlocks(src).hasRawBlocks).toBe(false);
  });
});

describe("DP1 src/source: options directive", () => {
  test("parses valid first-line options and ignores later lines", () => {
    const res = parseCellOptions('// @options: {"timeout_ms": 30000, "max_output_tokens": 8000}\nconst x = 1;');
    expect(res.found).toBe(true);
    expect(res.options).toEqual({ timeout_ms: 30000, max_output_tokens: 8000 });

    const later = parseCellOptions('const x = 1;\n// @options: {"timeout_ms": 100}');
    expect(later.found).toBe(false);
  });

  test("rejects malformed or unknown option directives", () => {
    expect(() => parseCellOptions("// @options: {bad")).toThrow(CellOptionsError);
    expect(() => parseCellOptions('// @options: {"unknown": 1}')).toThrow(CellOptionsError);
    expect(() => parseCellOptions('// @options: {"timeout_ms": -5}')).toThrow(CellOptionsError);
    expect(() => parseCellOptions('// @options: {"max_output_tokens": 1.5}')).toThrow(CellOptionsError);
    expect(() => parseCellOptions('// @options: {"timeout_ms": 0.5}')).toThrow(CellOptionsError);
    expect(() => parseCellOptions('// @options: {"timeout_ms": 2147483648}')).toThrow(CellOptionsError);
    expect(() => parseCellOptions('/* @options: {"timeout_ms": 500} */')).toThrow(CellOptionsError);
  });
});

describe("DP1 src/source: cell-wrapper + real QuickJS@3.7.0 lexical scope", () => {
  test("preserves strict mode, exact line offset -1, and single-line header", () => {
    const wrapped = wrapCellSource("const a = 1;\nthrow new Error('boom');", { prev: "let", k: "const" });
    const lines = wrapped.wrappedSource.split("\n");
    expect(lines[0]).toContain('"use strict";');
    expect(lines[1]).toBe("const a = 1;");
    expect(lines[2]).toBe("throw new Error('boom');");
  });

  test("allows cell-local shadowing of host globals without persisting, while rejecting __-prefixed identifiers", async () => {
    expect(isReservedHostName("read")).toBe(true);
    expect(isReservedHostName("__internal")).toBe(true);
    expect(isReservedHostName("myVar")).toBe(false);

    // __-prefixed internal identifiers remain compile-time errors
    expect(() => wrapCellSource("let __secret = 1;")).toThrow(CellWrapError);

    // Host globals can be shadowed locally without entering declaredBindings
    const wText = wrapCellSource("const text = 123; const ok = text + 1;");
    expect(wText.declaredBindings.map((b) => b.name)).toEqual(["ok"]);
    expect(wText.shadowedHostGlobals.map((b) => b.name)).toEqual(["text"]);
    expect(wText.wrappedSource).not.toContain('__cm_set("text"');

    const wLoop = wrapCellSource("for (var read = 0; read < 1; read++) {}");
    expect(wLoop.declaredBindings).toEqual([]);
    expect(wLoop.shadowedHostGlobals.map((b) => b.name)).toEqual(["read"]);

    const wDestruct = wrapCellSource("const { a: edit } = obj;");
    expect(wDestruct.declaredBindings).toEqual([]);
    expect(wDestruct.shadowedHostGlobals.map((b) => b.name)).toEqual(["edit"]);

    // keepCallShadows still tracks shadowed host globals so keep() rejects closures capturing them
    const wKeep = wrapCellSource('const raw = "local"; await keep("fn", () => raw);');
    expect(wKeep.keepCallShadows.byName.fn?.any).toContain("raw");

    // Real QuickJS execution: non-writable host globals can be shadowed locally without persisting
    const { vm, runCell } = await createTestHarness();
    try {
      vm.evalCode(`
        Object.defineProperty(globalThis, "raw", { value: () => "host-raw", writable: false, configurable: false });
        Object.defineProperty(globalThis, "text", { value: () => "host-text", writable: false, configurable: false });
      `).dispose();
      const c1 = await runCell('const raw = "local-raw"; const text = 42; const kept = raw + ":" + text; return kept;');
      expect(c1.ok).toBe(true);
      if (c1.ok) {
        expect(c1.value).toBe("local-raw:42");
        expect(Object.keys(c1.meta)).toEqual(["kept"]);
      }
      const c2 = await runCell('return { kept, rawOut: raw(), textOut: text() };');
      expect(c2.ok).toBe(true);
      if (c2.ok) {
        expect(c2.value).toEqual({
          kept: "local-raw:42",
          rawOut: "host-raw",
          textOut: "host-text",
        });
      }
    } finally {
      await vm.dispose();
    }
  });

  test("strips TypeScript annotations on Acorn SyntaxError fallback while preserving true JS SyntaxErrors", async () => {
    const tsCell = [
      "interface Pair { label: string; count: number; }",
      "type Tag = 'a' | 'b';",
      "const mustReplace = (src: string, oldStr: string, newStr: string): string => src.replace(oldStr, newStr);",
      "const tuple = ['x', 'y'] as [string, string];",
      "const item: Pair = { label: mustReplace(tuple[0], 'x', 'ok'), count: 2 };",
      "item",
    ].join("\n");

    const wrapped = wrapCellSource(tsCell);
    expect(wrapped.declaredBindings.map((b) => b.name)).toEqual(["mustReplace", "tuple", "item"]);

    // Execute in real QuickJS and verify tail return + cross-cell persistence
    const { vm, runCell } = await createTestHarness();
    try {
      const c1 = await runCell(tsCell);
      expect(c1.ok).toBe(true);
      if (c1.ok) {
        expect(c1.value).toEqual({ label: "ok", count: 2 });
        expect(Object.keys(c1.meta)).toEqual(["mustReplace", "tuple", "item"]);
      }
      const c2 = await runCell("return mustReplace(item.label, 'ok', 'done');");
      expect(c2.ok).toBe(true);
      if (c2.ok) expect(c2.value).toBe("done");
    } finally {
      await vm.dispose();
    }

    // True JS syntax errors still throw original CellWrapError with accurate line/column and raw-block hint
    try {
      wrapCellSource("const a = 1;\nconst s = `broken `backtick``;");
      throw new Error("expected CellWrapError");
    } catch (err) {
      expect(err).toBeInstanceOf(CellWrapError);
      const cw = err as CellWrapError;
      expect(cw.line).toBe(2);
      expect(cw.message).toContain("SyntaxError at line 2:");
      expect(cw.hint).toContain("=== raw:NAME ===");
    }

    // Shell parameter expansion inside $`...` also attaches the raw-block hint
    try {
      wrapCellSource('await $`echo "${d#/tmp/}"`;');
      throw new Error("expected CellWrapError");
    } catch (err) {
      expect(err).toBeInstanceOf(CellWrapError);
      expect((err as CellWrapError).hint).toContain("$(raw.NAME)");
    }

    // B7: User expression `"use strict" as const` must not be swallowed as the wrapper's strict directive
    const wStrictExpr = wrapCellSource('"use strict" as const');
    expect(wStrictExpr.hasTailReturnRewrite).toBe(true);
    expect(wStrictExpr.wrappedSource).toMatch(/return \((?:"use strict"|`use strict`)\)/);


    // B10: Multiline template literal with a single embedded backtick on the error line must still emit raw-block hint
    try {
      wrapCellSource("const doc = `Use this command:\n`printf\n  hello`\nfor the example.`;");
      throw new Error("expected CellWrapError");
    } catch (err) {
      expect(err).toBeInstanceOf(CellWrapError);
      expect((err as CellWrapError).hint).toContain("=== raw:NAME ===");
    }


    // Plain non-template syntax errors do not emit spurious raw-block hints
    try {
      wrapCellSource("const x = [1, 2;");
      throw new Error("expected CellWrapError");
    } catch (err) {
      expect(err).toBeInstanceOf(CellWrapError);
      expect((err as CellWrapError).hint).toBeUndefined();
    }
  });

  test("emits advisory lint warning when edit/write/modify receives escaped template literal", () => {
    const clean = wrapCellSource("edit('a.ts', `plain text`, `other`);");
    expect(clean.lintWarnings).toHaveLength(0);

    const escaped = wrapCellSource("edit('a.ts', [[`line1\\nline2`, `ok`]]);");
    expect(escaped.lintWarnings).toHaveLength(1);
    expect(escaped.lintWarnings[0]!.callee).toBe("edit");
    expect(escaped.lintWarnings[0]!.line).toBe(1);

    const multi = wrapCellSource(
      "edit('a.ts', [[`a\\nb`, `c\\nd`], [`e\\nf`, `ok`]]);\nwrite('b.ts', `x\\ny`);",
    );
    expect(multi.lintWarnings).toHaveLength(2);
    expect(multi.lintWarnings[0]!.callee).toBe("edit");
    expect(multi.lintWarnings[0]!.message).toContain("3 occurrences in this cell");
    expect(multi.lintWarnings[1]!.callee).toBe("write");
    expect(multi.lintWarnings[1]!.message).not.toContain("occurrences");
  });

  test("executes full adversarial lexical scope corpus on real quickjs-wasi@3.7.0", async () => {
    const { vm, runCell } = await createTestHarness();
    try {
      // 1. Tail expression captured as return value + destructuring + nested var/function/class
      const c1 = await runCell(`
        const { a, b: [c, ...rest] } = { a: 10, b: [20, 30, 40] };
        let count = 1;
        function bump() { return ++count; }
        class Box { constructor(v) { this.v = v; } }
        const closed = () => count;
        count + a + c
      `);
      expect(c1.ok).toBe(true);
      if (c1.ok) expect(c1.value).toBe(31);

      // 2. Cross-cell const read-only, let/function/class re-assignable, old closure keeps value semantics
      const c2 = await runCell(`
        count += 5;
        bump = () => 99;
        Box = class { constructor(v) { this.v = v * 2; } };
        [count, bump(), new Box(3).v, closed(), rest.length]
      `);
      expect(c2.ok).toBe(true);
      if (c2.ok) expect(c2.value).toEqual([6, 99, 6, 1, 2]);

      // 3. Writing to imported const fails and does NOT publish mutations
      const c3 = await runCell(`
        count = 999;
        a = 123;
      `);
      expect(c3.ok).toBe(false);

      // Verify count stayed 6 (not poisoned to 999)
      const c3Check = await runCell("count");
      expect(c3Check.ok && c3Check.value).toBe(6);

      // 4. Genuine TDZ when reading redeclared binding before declaration (must NOT read old value)
      const c4 = await runCell(`
        const seen = (() => count)();
        const count = 42;
        seen
      `);
      expect(c4.ok).toBe(false);
      if (!c4.ok) expect(c4.error).toContain("is not initialized");

      // 5. Strict mode Annex B block function does NOT leak over imported binding
      const c5 = await runCell(`
        { function count() { return 777; } }
        count
      `);
      expect(c5.ok && c5.value).toBe(6);

      // 6. Early return skips later uninitialized const without TDZ crash
      const c6 = await runCell(`
        const early = 55;
        if (early > 0) return early;
        const neverReached = 88;
      `);
      expect(c6.ok).toBe(true);
      if (c6.ok) {
        expect(c6.value).toBe(55);
        expect(c6.meta.early).toBe("const");
        expect(c6.meta.neverReached).toBeUndefined();
      }

      // 7. finally { throw } and return Promise.reject() MUST NOT publish
      const c7a = await runCell(`
        const badFin = 1;
        try { return badFin; } finally { throw new Error("fin-boom"); }
      `);
      expect(c7a.ok).toBe(false);

      const c7b = await runCell(`
        const badRej = 2;
        return Promise.reject(new Error("rej-boom"));
      `);
      expect(c7b.ok).toBe(false);

      const c7Check = await runCell(`[typeof globalThis.__cm_get("badFin"), typeof globalThis.__cm_get("badRej")]`);
      expect(c7Check.ok && c7Check.value).toEqual(["undefined", "undefined"]);

      // 8. Hoisted var inside for / labeled block / for-await does NOT collide with imported binding
      const c8 = await runCell(`
        for (var count = 0; count < 3; count++) {}
        lbl: { var lblVar = 12; }
        async function* gen() { yield 10; yield 7; }
        let acc = 0;
        for await (var item of gen()) { acc += item; }
        [count, lblVar, item, acc]
      `);
      expect(c8.ok).toBe(true);
      if (c8.ok) expect(c8.value).toEqual([3, 12, 7, 17]);

      // 9. Trailing single-line comment after expression + parenthesized object literal
      const c9 = await runCell("lblVar + item // trailing comment");
      expect(c9.ok && c9.value).toBe(19);

      const c10 = await runCell("({ ok: true, sum: lblVar + item }); // obj literal");
      expect(c10.ok).toBe(true);
      if (c10.ok) expect(c10.value).toEqual({ ok: true, sum: 19 });
    } finally {
      vm.dispose();
    }
  });
});

describe("ACM graft compilation", () => {
  const opts = {
    barrierAware: true,
    protectedGlobalNames: new Set(["acm"]),
    acmGraft: { positionalArgs: ["to", "headline", "payload"], getPossibleKeptNames: () => new Set<string>() },
  };

  test("reconstructs literals once and anchors replacements to the original reads", () => {
    const large = "y".repeat(50_000);
    const src = `const long = "${large}";\r\nawait acm.graft("root", "title", "payload", { preserveVm: false });\r\nreturn {long, again: long, tail: 1};`;
    const wrapped = wrapCellSource(src, {}, opts);
    const aliases = wrapped.wrappedSource.match(/const (__cm_graft_\d+)=/g);
    expect(aliases).toHaveLength(1);
    expect(wrapped.wrappedSource.length - src.length).toBeLessThan(52_000);
    expect(wrapped.wrappedSource).toContain('long:(__cm_c.t("long")==="undefined"?__cm_graft_0:__cm_s.long), again:');
    const genOffset = wrapped.wrappedSource.indexOf("__cm_graft_0", wrapped.wrappedSource.indexOf("again:"));
    const loc = wrapped.sourceMap!.segments.find((s) => genOffset >= s.genStart && genOffset < s.genEnd);
    expect(loc?.origStart).toBe(src.indexOf("long, tail"));
  });

  test("skips candidate calls and reads outside the narrow syntax contract", () => {
    const unchanged = [
      'const acm = local; const x = make(); await acm.graft("root"); x;',
      'const x = make(); if (flag) await acm.graft("root"); x;',
      'const x = make(); await (flag && acm.graft("root")); x;',
      'const x = make(); await acm.graft({ to: "root", preserveVm: flag }); x;',
      'const x = make(); await acm.graft({ to: "root", get preserveVm() { return false; } }); x;',
      'const x = make(); await acm.graft({ to: "root", ...opts }); x;',
      'const x = make(); await acm.graft("root", "title", "payload", { preserveVm: true }); x;',
      'const x = make(); const cross = acm.graft; await cross("root"); x;',
      'const x = make(); const cross = acm.graft; await cross("root"); await acm.graft("root"); x;',
      'const x = make(); await tools.acm_graft({}); x;',
      'const x = make(); await acm.graft("root"); flag && x;',
      'const x = make(); await acm.graft("root"); if (flag) text(x);',
      'const x = make(); await acm.graft("root"); typeof x;',
      'const x = make(); await acm.graft("root"); typeof x.foo;',
      'const x = make(); await acm.graft("root"); x = 1; return x;',
      'const x = make(); await acm.graft("root"); elseWhere = x;',
      'const x = make(); await acm.graft("root"); delete x.foo;',
      'const x = make(); await acm.graft("root"); const [tmp = x] = []; tmp;',
      'const x = make(); await acm.graft("root"); return { get read() { return x; } };',
      'const x = make(); await acm.graft("root"); return () => x;',
      'const x = make(); await acm.graft("root"); { const x = 2; text(x); }',
      'await acm.graft("root"); text(x); const x = 1;',
      'const x = make(); await acm.graft("root"); await keep("x", () => 2); return x();',
    ];
    for (const src of unchanged) {
      expect(wrapCellSource(src, {}, opts).wrappedSource).toBe(wrapCellSource(src, {}, { ...opts, acmGraft: undefined }).wrappedSource);
    }
    const importedAcm = 'const x = make(); await acm.graft("root"); x;';
    expect(wrapCellSource(importedAcm, { acm: "const" }, opts).wrappedSource).not.toContain("__cm_graft_");
  });

  test("does not reject reads that may be unreachable after terminal control", () => {
    const cut = 'await acm.graft("root", "head", "data");';
    const start = 'const dyn = await Promise.resolve(2);';
    const controls = [
      "exit(42);",
      "const stop = exit; stop(42);",
      "flag && exit(42);",
      "await ask([]);",
      "await advisor();",
      "await keep.save('fixture');",
      "await tools.ask_user_question({});",
    ];
    for (const terminal of controls) {
      for (const code of [start + terminal + cut, start + cut + terminal]) {
        const src = code + "return dyn;";
        expect(wrapCellSource(src, {}, opts).wrappedSource).toBe(wrapCellSource(src, {}, { ...opts, acmGraft: undefined }).wrappedSource);
      }
    }
    expect(() => wrapCellSource(start + "if (flag) { return 42; }" + cut + "return dyn;", {}, opts)).not.toThrow();
    expect(() => wrapCellSource(start + cut + "text(dyn); exit(42);", {}, opts)).toThrow(/dyn \(declared at/);
    expect(() => wrapCellSource(start + cut + "text(exit(42), dyn);", {}, opts)).not.toThrow();
  });

  const mcpContinuation = 'const id = "foo", path = "bar"; await acm.graft("before_current_turn", "title", "data"); await mcp("some-server").someCall({id}); return {path};';

  test("reconstructs literal MCP arguments without guessing dynamic dependencies or factories", () => {
    expect(wrapCellSource(mcpContinuation, {}, opts).wrappedSource).toContain("__cm_graft_1");
    expect(wrapCellSource(mcpContinuation.replace("{id}", "{mcp: true, id}"), {}, opts).wrappedSource).toContain("__cm_graft_1");
    const uncertain = mcpContinuation.replace('path = "bar"', 'path = makePath()');
    expect(wrapCellSource(uncertain, {}, opts).wrappedSource).toContain("{path:__cm_s.path}");
    for (const src of [
      'const resolve = mcp; ' + mcpContinuation.replace('mcp("some-server")', 'resolve("some-server")'),
      'const mcp = custom; ' + mcpContinuation,
      mcpContinuation.replace('mcp("some-server")', 'mcp(selectedServer)'),
    ]) {
      expect(wrapCellSource(src, {}, opts).wrappedSource).not.toContain("__cm_graft_");
    }
  });

  test("real VM stops at exit and reconstructs literals in ordinary post-graft MCP arguments", async () => {
    const vm = new VmClient();
    const calls: Array<[string, unknown[]]> = [];
    vm.setBridge(async (op, args, meta) => {
      calls.push([op, args]);
      if (op === "adapter_call") {
        const marked = await vm.markBarrierCross({ clearVm: true, barrierHostReqId: meta?.hostReqId });
        expect(marked.marked).toBe(true);
      }
    });
    const cut = 'await acm.graft("root", "head", "data");';
    const start = 'const dyn = await Promise.resolve(2);';
    const options = { acmGraft: opts.acmGraft };
    try {
      await vm.setAdapterGlobals({ globals: [], namespaces: { acm: ["graft"] } });
      expect(await vm.runCell({ ...options, source: start + "exit(42);" + cut + "return dyn;" })).toMatchObject({ ok: true, value: 42 });
      expect(calls).toEqual([]);
      expect(await vm.runCell({ ...options, source: start + cut + "exit(43); return dyn;" })).toMatchObject({ ok: true, value: 43 });
      expect(calls).toHaveLength(1);
      expect(await vm.runCell({ ...options, source: 'const result = 44;' + cut + 'exit(result);' })).toMatchObject({ ok: true, value: 44 });
      expect(calls).toHaveLength(2);

      expect(await vm.runCell({ ...options, source: mcpContinuation })).toMatchObject({ ok: true, value: { path: "bar" } });
      expect(calls.slice(2)).toEqual([
        ["adapter_call", ["acm.graft", ["before_current_turn", "title", "data"]]],
        ["mcp_call", ["some-server", "someCall", { id: "foo" }]],
      ]);
      expect(await vm.getVars()).toEqual([]);

    } finally {
      await vm.dispose();
    }
  });

  test("SC1: configured tools terminal call delimits graft preflight after evaluating its arguments", async () => {
    const vm = new VmClient();
    const calls: Array<[string, unknown]> = [];
    const terminalToolNames = ["review_gate"];
    const acmGraft = { ...opts.acmGraft, terminalToolNames };
    const start = 'const dyn = await Promise.resolve(2); const literal = "proof";';
    const cut = 'await acm.graft("root", "head", "data");';
    const gate = 'await tools.review_gate({literal});';
    vm.setBridge(async (op, args, meta) => {
      calls.push([String(args[0]), args[1]]);
      if (op === "adapter_call") await vm.markBarrierCross({ clearVm: true, barrierHostReqId: meta?.hostReqId });
      if (op === "tool") await vm.sealCurrentCell("terminal:review_gate");
    });
    try {
      await vm.setAdapterGlobals({ globals: [], namespaces: { acm: ["graft"] }, terminalToolNames });
      expect(await vm.runCell({ acmGraft, source: start + gate + cut + "return dyn;" })).toMatchObject({ ok: true, sealed: true });
      expect(calls).toEqual([["review_gate", { literal: "proof" }]]);
      expect(await vm.runCell({ acmGraft, source: start + cut + gate + "return dyn;" })).toMatchObject({ ok: true, sealed: true });
      expect(calls.slice(1)).toEqual([["acm.graft", ["root", "head", "data"]], ["review_gate", { literal: "proof" }]]);
      await expect(vm.runCell({ acmGraft, source: start + cut + 'await tools.review_gate({dyn});' })).rejects.toThrow(/dyn \(declared at/);
      expect(calls).toHaveLength(3);
    } finally {
      await vm.dispose();
    }
  });

  test("checks all direct reads, but leaves possible target keep rebinds alone", () => {
    const src = 'const fromTarget = make(); const literal = 7, dynamic = /synthetic-secret/;\nawait acm.graft({ to: "L7", preserveVm: false });\ntext(fromTarget); text(literal); return dynamic;';
    expect(() => wrapCellSource('const {x} = make(); await acm.graft("root"); return x;', {}, opts)).toThrow(/x \(declared at/);
    const withKept = { ...opts, acmGraft: { ...opts.acmGraft, getPossibleKeptNames: () => new Set(["fromTarget"]) } };
    expect(() => wrapCellSource(src, {}, withKept)).toThrow(/dynamic \(declared at 1:\d+, read at 3:\d+\)/);
    const wrapped = wrapCellSource(src.replace("return dynamic;", "return literal;"), {}, withKept);
    expect(wrapped.wrappedSource).toContain("text(__cm_s.fromTarget)");
    expect(wrapped.wrappedSource).toContain('return (__cm_c.t("literal")==="undefined"?__cm_graft_0:__cm_s.literal)');
    const readAfter = 'const x = 1; await acm.graft("root"); await acm.read("L1"); x;';
    expect(wrapCellSource(readAfter, {}, opts).wrappedSource).toContain('return __cm_tail_return(((__cm_c.t("x")==="undefined"?__cm_graft_0:__cm_s.x)))');
    expect(wrapCellSource(src, {}, { ...opts, acmGraft: { ...opts.acmGraft, getPossibleKeptNames: () => undefined } }).wrappedSource).not.toContain("__cm_graft_");
  });
});

describe("DP1 src/source: reachesTools static analysis", () => {
  test("extracts static tools.* and normalizes mcp('server-name') without falling back to 'all'", () => {
    expect(extractReachesTools("const x = await read('a.ts'); return x;")).toEqual([]);
    expect(
      extractReachesTools(`
        const t3 = mcp("t3-code");
        const exa = mcp(\`exa\`);
        await tools.read_audio({ path: "a.mp3" });
        await tools["mcp__cua__snapshot"]({});
      `),
    ).toEqual(["mcp__cua__snapshot", "mcp__exa", "mcp__t3_code", "read_audio"]);
    expect(normalizeMcpReachPrefix("t3-code")).toBe("mcp__t3_code");
  });

  test("falls back to 'all' only for dynamic discovery or computed tool names", () => {
    expect(extractReachesTools("await searchTools('web');")).toBe("all");
    expect(extractReachesTools("return ALL_TOOLS.length;")).toBe("all");
    expect(extractReachesTools("const n = 'exa'; mcp(n);")).toBe("all");
    expect(extractReachesTools("const k = 'foo'; tools[k]();")).toBe("all");
    // Property key named ALL_TOOLS must NOT trigger fallback
    expect(extractReachesTools("const o = { ALL_TOOLS: 1 }; return o.ALL_TOOLS;")).toEqual([]);
  });
});

describe("DP1 src/source: SyntaxError location formatting", () => {
  test("strips Acorn's trailing wrapped (line:col) suffix without mutating earlier regex text", () => {
    expect(() => wrapCellSource("const x = [1, 2, 3;\nreturn x;")).toThrow(
      /^SyntaxError at line 1:19: Unexpected token$/,
    );
    expect(() => wrapCellSource("/x (2:1){3,2}/")).toThrow(
      /^SyntaxError at line 1:2: Invalid regular expression: \/x \(2:1\)\{3,2\}\/: numbers out of order in \{\} quantifier$/,
    );
    expect(() => wrapCellSource("if (true) {")).toThrow(
      /^SyntaxError at line 1:12: Unexpected token$/,
    );
    expect(() => wrapCellSource("const a = 1;\nif (true) {")).toThrow(
      /^SyntaxError at line 2:12: Unexpected token$/,
    );
  });
});

describe("DP1 src/source: CELL_WRAPPER_HASH completeness", () => {
  test("incorporates explicit protocol version, wrapping/transpiling constants, reserved globals, raw-blocks hash, and helper sources", () => {
    expect(CELL_WRAPPER_PROTOCOL_VERSION).toBe("cell-wrapper-v2");
    expect(CELL_WRAPPER_HASH).toMatch(/^[0-9a-f]{64}$/);
    expect(RAW_BLOCKS_HASH).toMatch(/^[0-9a-f]{64}$/);
    expect(computeCellWrapperHash()).toBe(CELL_WRAPPER_HASH);

    // Every category of wrapper/transpiler input must perturb the hash.
    expect(computeCellWrapperHash({ protocolVersion: "cell-wrapper-v3" })).not.toBe(CELL_WRAPPER_HASH);
    expect(computeCellWrapperHash({ parsePrefix: "(async () => {\n" })).not.toBe(CELL_WRAPPER_HASH);
    expect(computeCellWrapperHash({ parseSuffix: "\n})()" })).not.toBe(CELL_WRAPPER_HASH);
    expect(computeCellWrapperHash({ tsBodySentinel: "__cm_ts_body_v2__" })).not.toBe(CELL_WRAPPER_HASH);
    expect(computeCellWrapperHash({ jsBuiltinGlobals: ["Object"] })).not.toBe(CELL_WRAPPER_HASH);
    expect(computeCellWrapperHash({ lintTargetCallees: ["edit"] })).not.toBe(CELL_WRAPPER_HASH);
    expect(computeCellWrapperHash({ hostGlobalNames: ["read"] })).not.toBe(CELL_WRAPPER_HASH);
    expect(computeCellWrapperHash({ rawBlocksHash: "0".repeat(64) })).not.toBe(CELL_WRAPPER_HASH);
    expect(computeCellWrapperHash({ helperSources: ["function mutated() {}"] })).not.toBe(CELL_WRAPPER_HASH);
  });
  test("raw block end-marker collision hints pinpoint early close and unstripped raw markers on syntax errors", () => {
    const collided = [
      "return raw.DOC;",
      "=== raw:DOC ===",
      "Example usage:",
      "=== end:DOC ===",
      "Trailing prose that was meant to stay inside DOC",
      "=== end:DOC ===",
    ].join("\n");
    expect(() => stripPostludeRawBlocks(collided)).toThrow(RawBlockError);
    try {
      stripPostludeRawBlocks(collided);
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('raw block "DOC" closed early at line 4');
      expect(msg).toContain('another "=== end:DOC ===" appears at line 6');
      expect(msg).toContain("DOC_2");
    }

    // Unclosed template literal before === raw:NAME === prevents postlude stripping; wrapCellSource hints clearly
    const swallowedRaw = [
      "const broken = `unclosed template",
      "=== raw:BODY ===",
      "hello",
      "=== end:BODY ===",
    ].join("\n");
    try {
      wrapCellSource(swallowedRaw);
      throw new Error("expected CellWrapError");
    } catch (err) {
      expect(err).toBeInstanceOf(CellWrapError);
      const wrapErr = err as CellWrapError;
      expect(wrapErr.hint).toContain("=== raw:BODY ===");
      expect(wrapErr.hint).toContain("line 2");
    }

    // Duplicate === end:NAME === markers inside broken JS trigger collision hint
    const dupEndInJs = [
      "const x = `unclosed",
      "=== end:DOC ===",
      "more",
      "=== end:DOC ===",
    ].join("\n");
    try {
      wrapCellSource(dupEndInJs);
      throw new Error("expected CellWrapError");
    } catch (err) {
      expect(err).toBeInstanceOf(CellWrapError);
      const wrapErr = err as CellWrapError;
      expect(wrapErr.hint).toContain('multiple "=== end:DOC ===" markers at lines 2, 4');
    }
  });

  test("dynamic import() throws clear CellWrapError and raw block typos surface targeted diagnostics", () => {
    expect(() => wrapCellSource('const fs = await import("node:fs");')).toThrow(CellWrapError);
    try {
      wrapCellSource('async function f() { return await import("fs"); }');
      throw new Error("expected CellWrapError");
    } catch (err) {
      expect(err).toBeInstanceOf(CellWrapError);
      const e = err as CellWrapError;
      expect(e.message).toContain('Dynamic import("fs") is not supported');
      expect(e.hint).toContain("read/write/edit");
    }

    // Raw block opener dot typo
    expect(() => stripPostludeRawBlocks("return raw.X;\n=== raw.X ===\nhello\n=== end:X ===")).toThrow(
      /use a colon with no spaces \("=== raw:X ==="\)/,
    );
    // Raw block opener space typo
    expect(() => stripPostludeRawBlocks("return raw.X;\n=== raw: X ===\nhello\n=== end:X ===")).toThrow(
      /use a colon with no spaces \("=== raw:X ==="\)/,
    );
    // Raw block near-miss closer
    expect(() => stripPostludeRawBlocks("return raw.X;\n=== raw:X ===\nhello\n=== end.X ===")).toThrow(
      /found "=== end\.X ===" at line 4/,
    );
    // JS after closing marker
    expect(() => stripPostludeRawBlocks("const a = raw.X;\n=== raw:X ===\nhello\n=== end:X ===\nreturn a;")).toThrow(
      /all JS code must come BEFORE the first raw block at line 2/,
    );
  });

  test("TypeScript fallback reports original source line and column for dynamic import() (A2)", () => {
    const tsSource = 'interface Info {\n  a: string;\n}\nconst fs = await import("node:fs");';
    try {
      wrapCellSource(tsSource);
      throw new Error("expected CellWrapError");
    } catch (err) {
      expect(err).toBeInstanceOf(CellWrapError);
      const e = err as CellWrapError;
      expect(e.message).toContain('Dynamic import("node:fs") is not supported at line 4:18');
      expect(e.line).toBe(4);
      expect(e.column).toBe(18);
    }

    try {
      wrapCellSource("const x: any = await import('abc');");
      throw new Error("expected CellWrapError");
    } catch (err) {
      expect(err).toBeInstanceOf(CellWrapError);
      const e = err as CellWrapError;
      expect(e.line).toBe(1);
      expect(e.column).toBe(22);
    }
  });

  test("multiline strict equality '=== raw.A ===' before valid raw postlude parses as JS while real dot typo still fails (A3)", () => {
    const validJs = [
      "return raw.expected",
      "=== raw.A ===",
      "true",
      "=== raw:expected ===",
      "x",
      "=== end:expected ===",
      "=== raw:A ===",
      "x",
      "=== end:A ===",
    ].join("\n");
    const stripped = stripPostludeRawBlocks(validJs);
    expect(stripped.hasRawBlocks).toBe(true);
    expect(stripped.rawBlocks).toEqual({ expected: "x", A: "x" });
    expect(stripped.jsSource.trim()).toBe("return raw.expected\n=== raw.A ===\ntrue");

    expect(() => stripPostludeRawBlocks("const x = raw.A\n=== raw.A ===\nhello\n=== end:A ===")).toThrow(
      /Invalid raw block opener "=== raw\.A ===" at line 2: use a colon with no spaces \("=== raw:A ==="\)/,
    );
  });

  test("ignores === end:A === inside comments or templates when disambiguating === raw.A === (R2 A4)", () => {
    const withComment = [
      "return raw.expected",
      "=== raw.A ===",
      "true",
      "/*",
      "=== end:A ===",
      "*/",
      "=== raw:expected ===",
      "x",
      "=== end:expected ===",
      "=== raw:A ===",
      "x",
      "=== end:A ===",
    ].join("\n");
    const strippedComment = stripPostludeRawBlocks(withComment);
    expect(strippedComment.hasRawBlocks).toBe(true);
    expect(strippedComment.rawBlocks).toEqual({ expected: "x", A: "x" });

    const withTemplate = [
      "const s = `",
      "=== end:A ===",
      "`;",
      "return raw.expected",
      "=== raw.A ===",
      "true",
      "=== raw:expected ===",
      "x",
      "=== end:expected ===",
      "=== raw:A ===",
      "x",
      "=== end:A ===",
    ].join("\n");
    const strippedTemplate = stripPostludeRawBlocks(withTemplate);
    expect(strippedTemplate.hasRawBlocks).toBe(true);
    expect(strippedTemplate.rawBlocks).toEqual({ expected: "x", A: "x" });
  });
});
