import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PageStore } from "../src/continuity/index.ts";
import {
  AssistantBatchLatch,
  CellRunner,
  fitStructuredNotice,
  formatStructuredSummary,
  looksLikeJsonContainer,
  shortenStructuredJson,
  tryCompactJsonContainerLosslessly,
  utf8Length,
  type NestedToolExecutor,
} from "../src/execution/index.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

describe("structured-return: 5-level JSON shortening unit tests", () => {
  test("phase 0: lossless whitespace compaction fits pretty JSON without cutting anything", () => {
    const obj = {
      items: Array.from({ length: 20 }, (_, i) => ({
        id: `item-${i}`,
        label: `entry_${i}`,
        nested: { a: i, b: i * 2 },
      })),
    };
    const pretty = JSON.stringify(obj, null, 2);
    const compact = JSON.stringify(obj);
    expect(pretty.length).toBeGreaterThan(compact.length + 200);

    const budget = compact.length + 5;
    expect(pretty.length).toBeGreaterThan(budget);

    const direct = tryCompactJsonContainerLosslessly(pretty, budget);
    expect(direct).toBe(compact);

    const res = shortenStructuredJson(pretty, budget);
    expect(res.report.mode).toBe("compacted");
    expect(res.report.cutStrings).toBe(0);
    expect(res.report.omittedItems).toBe(0);
    expect(res.report.omittedKeys).toBe(0);
    expect(res.report.collapsedValues).toBe(0);
    expect(res.text.length).toBeLessThanOrEqual(budget);
    expect(JSON.parse(res.text)).toEqual(obj);
  });

  test("phase 1 (strings): keeps all keys/items while trimming long strings and protecting <=256B atomic strings", () => {
    const atomicUrl = "https://example.com/api/v2/resources/" + "a".repeat(180);
    expect(utf8Length(atomicUrl)).toBeLessThanOrEqual(256);

    const atomicCjk = "汉".repeat(85); // 85 * 3 = 255 UTF-8 bytes, no whitespace -> atomic
    expect(utf8Length(atomicCjk)).toBe(255);

    const nonAtomicCjk = "汉".repeat(86); // 86 * 3 = 258 UTF-8 bytes -> NOT atomic
    expect(utf8Length(nonAtomicCjk)).toBe(258);

    const data = {
      results: [
        {
          id: "doc-1",
          url: atomicUrl,
          tokenCjk: atomicCjk,
          longCjk: nonAtomicCjk,
          body: "HEAD_ONE " + "alpha beta gamma ".repeat(120) + " TAIL_ONE",
        },
        {
          id: "doc-2",
          url: atomicUrl + "2",
          tokenCjk: atomicCjk,
          longCjk: nonAtomicCjk,
          body: "HEAD_TWO " + "delta epsilon zeta ".repeat(120) + " TAIL_TWO",
        },
      ],
      meta: { total: 2, ok: true },
    };

    const raw = JSON.stringify(data);
    const budget = 1600;
    expect(raw.length).toBeGreaterThan(budget);

    const res = shortenStructuredJson(raw, budget);
    expect(res.report.mode).toBe("structured");
    expect(res.report.phase).toBe("strings");
    expect(res.text.length).toBeLessThanOrEqual(budget);
    expect(res.report.omittedItems).toBe(0);
    expect(res.report.omittedKeys).toBe(0);
    expect(res.report.collapsedValues).toBe(0);
    expect(res.report.cutStrings).toBeGreaterThanOrEqual(2);
    expect(res.report.cutStringPaths.map((p) => p.path)).toContain("$.results[*].body");

    const parsed = JSON.parse(res.text);
    expect(parsed.meta).toEqual({ total: 2, ok: true });
    expect(parsed.results).toHaveLength(2);
    // Atomic strings (<=256 UTF-8 bytes without whitespace) stay untouched
    expect(parsed.results[0].url).toBe(atomicUrl);
    expect(parsed.results[0].tokenCjk).toBe(atomicCjk);
    // Long bodies keep both start and end with cut marker
    expect(parsed.results[0].body).toContain("HEAD_ONE");
    expect(parsed.results[0].body).toContain("TAIL_ONE");
    expect(parsed.results[0].body).toMatch(/…\[\d+ chars cut\]…/);
    expect(parsed.results[1].body).toContain("HEAD_TWO");
    expect(parsed.results[1].body).toContain("TAIL_TWO");
  });

  test("phase 2 (array_items): keeps head and tail items with index range marker, then grows string limit", () => {
    const data = {
      items: Array.from({ length: 100 }, (_, i) => ({
        idx: i,
        summary: `item-${i} ` + "payload text ".repeat(10),
      })),
    };
    const raw = JSON.stringify(data);
    const budget = 1200;
    const res = shortenStructuredJson(raw, budget);

    expect(res.report.mode).toBe("structured");
    expect(res.report.phase).toBe("array_items");
    expect(res.text.length).toBeLessThanOrEqual(budget);
    expect(res.report.omittedItems).toBeGreaterThan(0);
    expect(res.report.omittedItemPaths[0]?.path).toBe("$.items");

    const parsed = JSON.parse(res.text);
    expect(parsed.items[0].idx).toBe(0);
    expect(parsed.items[parsed.items.length - 1].idx).toBe(99);
    const marker = parsed.items.find((x: unknown) => typeof x === "string" && x.includes("items omitted"));
    expect(marker).toMatch(/^…\[\d+ items omitted: index \d+–\d+\]…$/);
  });

  test("phase 3 (object_keys): keeps head and tail keys and avoids colliding with existing ellipsis key", () => {
    const record: Record<string, string> = { "…": "already-present" };
    for (let i = 0; i < 80; i++) {
      record[`field_${String(i).padStart(3, "0")}`] = `val_${i} ` + "lorem ipsum ".repeat(6);
    }
    const raw = JSON.stringify(record);
    const budget = 600;
    const res = shortenStructuredJson(raw, budget);

    expect(res.report.mode).toBe("structured");
    expect(res.report.phase).toBe("object_keys");
    expect(res.text.length).toBeLessThanOrEqual(budget);
    expect(res.report.omittedKeys).toBeGreaterThan(0);
    expect(res.report.omittedKeyPaths[0]?.path).toBe("$");

    const parsed = JSON.parse(res.text) as Record<string, string>;
    expect(parsed["…"]).toBe("already-present");
    expect(parsed["……"]).toMatch(/^\[\d+ keys omitted\]$/);
    expect(parsed["field_079"]).toBeDefined();
  });

  test("phase 4 (depth): collapses deep non-empty containers to summaries while preserving empty containers", () => {
    let deep: Record<string, unknown> = { leaf: "x ".repeat(40), emptyObj: {}, emptyArr: [] };
    for (let d = 0; d < 25; d++) {
      deep = { [`level_${d}`]: deep, [`sibling_${d}`]: { a: 1, b: 2, c: 3 } };
    }
    const raw = JSON.stringify(deep);
    const budget = 320;
    const res = shortenStructuredJson(raw, budget);

    expect(res.report.mode).toBe("structured");
    expect(res.report.phase).toBe("depth");
    expect(res.text.length).toBeLessThanOrEqual(budget);
    expect(res.report.collapsedValues).toBeGreaterThan(0);
    expect(res.report.collapsedPaths.length).toBeGreaterThan(0);
    expect(res.text).toMatch(/\[object with \d+ keys\]/);
  });

  test("phase 5 (fallback): handles non-JSON, malformed JSON, primitive JSON, too_deep, over-maxParseChars, and tiny budget safely", () => {
    expect(looksLikeJsonContainer("plain text")).toBe(false);
    expect(looksLikeJsonContainer("  {}")).toBe(true);
    expect(looksLikeJsonContainer("\n[1,2]")).toBe(true);

    const plain = shortenStructuredJson("Z".repeat(500), 100);
    expect(plain.report.mode).toBe("fallback");
    expect(plain.report.fallbackReason).toBe("not_json_container");

    const malformed = shortenStructuredJson("{not valid json" + "x".repeat(500), 100);
    expect(malformed.report.mode).toBe("fallback");
    expect(malformed.report.fallbackReason).toBe("parse_failed");

    const topString = shortenStructuredJson(JSON.stringify("S".repeat(500)), 100);
    expect(topString.report.mode).toBe("fallback");
    expect(topString.report.fallbackReason).toBe("not_json_container");

    let nested: unknown = { v: 1 };
    for (let i = 0; i < 12; i++) nested = { n: nested };
    const tooDeep = shortenStructuredJson(JSON.stringify(nested), 50, { maxDepth: 8 });
    expect(tooDeep.report.mode).toBe("fallback");
    expect(tooDeep.report.fallbackReason).toBe("too_deep");

    const overCap = shortenStructuredJson(JSON.stringify({ a: "x ".repeat(200) }), 100, {
      maxParseChars: 100,
    });
    expect(overCap.report.mode).toBe("fallback");
    expect(overCap.report.fallbackReason).toBe("parse_failed");

    const tiny = shortenStructuredJson(
      JSON.stringify({ very_long_key_name_one: "a", very_long_key_name_two: "b" }),
      12,
    );
    expect(tiny.report.mode).toBe("fallback");
    expect(tiny.report.fallbackReason).toBe("skeleton_over_budget");
  });

  test("embedded JSON inside strings is parsed, shortened, compacted, and preserves 64-bit integer precision", () => {
    const inner = JSON.stringify(
      {
        snowflakeId: "PLACEHOLDER",
        items: Array.from({ length: 15 }, (_, i) => ({
          id: i,
          text: `inner-row-${i} ` + "detail content ".repeat(15),
        })),
      },
      null,
      2,
    ).replace('"PLACEHOLDER"', "324237400418742274");

    const outer = JSON.stringify({
      topSnowflake: "TOP_PLACEHOLDER",
      toolOutput: `  ${inner}  --trailer-note`,
    }).replace('"TOP_PLACEHOLDER"', "9007199254740993123");

    const budget = 1100;
    expect(outer.length).toBeGreaterThan(budget);

    const res = shortenStructuredJson(outer, budget);
    expect(res.report.mode).toBe("structured");
    expect(res.text.length).toBeLessThanOrEqual(budget);
    expect(res.report.embeddedJson).toBe(1);
    // Exact 64-bit integer literals preserved in both top-level and embedded JSON
    expect(res.text).toContain("9007199254740993123");
    expect(res.text).toContain("324237400418742274");
    const parsed = JSON.parse(res.text);
    expect(parsed.toolOutput).toStartWith("  {");
    expect(parsed.toolOutput).toEndWith("--trailer-note");
  });

  test("surrogate-pair emoji and multibyte CJK strings never produce lone surrogates", () => {
    const data = {
      emojiText: "START " + "😀🎉🚀 ".repeat(300) + " END",
      cjkText: "开头 " + "这是一段中文测试内容，用来验证多字节字符截断。".repeat(200) + " 结尾",
    };
    const raw = JSON.stringify(data);
    const budget = 400;
    const res = shortenStructuredJson(raw, budget);

    expect(res.report.mode).toBe("structured");
    expect(res.text.length).toBeLessThanOrEqual(budget);
    expect(res.text).not.toMatch(/[\uD800-\uDFFF]/u);
    const parsed = JSON.parse(res.text);
    expect(parsed.emojiText).toContain("START");
    expect(parsed.emojiText).toContain("END");
    expect(parsed.cjkText).toContain("开头");
    expect(parsed.cjkText).toContain("结尾");
  });

  test("native shortening counts scalar cuts at both UTF-16 edges and preserves lone surrogates", () => {
    const text = "\ud800 " + "😀中🚀".repeat(90) + " \udfff";
    expect(utf8Length(text)).toBe(new TextEncoder().encode(text).length);
    for (const budget of [90, 91, 92, 93, 94, 95]) {
      const { text: output, report } = shortenStructuredJson(JSON.stringify([text]), budget);
      expect(report.phase).toBe("strings");
      expect(output.length).toBeLessThanOrEqual(budget);
      const [start, count, end] = JSON.parse(output)[0].split(/…\[(\d+) chars cut\]…/);
      expect(start.startsWith("\ud800 ") && end.endsWith(" \udfff")).toBe(true);
      expect(start).not.toMatch(/[\ud800-\udbff]$/);
      expect(end).not.toMatch(/^[\udc00-\udfff]/);
      const removed = [...text].length - [...start].length - [...end].length;
      expect([Number(count), report.cutChars]).toEqual([removed, removed]);
    }
  });

  test("fitStructuredNotice reduces path list from 3 down to 0 and respects maxNoticeChars", () => {
    const longPath = "$." + "segment_".repeat(18) + "leaf";
    const report = {
      mode: "structured" as const,
      phase: "strings" as const,
      stringLimitChars: 64,
      cutStrings: 12,
      cutChars: 9000,
      omittedItems: 0,
      omittedKeys: 0,
      collapsedValues: 0,
      embeddedJson: 0,
      cutStringPaths: [
        { path: longPath, count: 6 },
        { path: "$.second.path", count: 4 },
        { path: "$.third.path", count: 2 },
      ],
      omittedItemPaths: [],
      omittedKeyPaths: [],
      collapsedPaths: [],
      passes: 5,
      elapsedMs: 1,
    };

    const fullSummary = formatStructuredSummary(report, 3);
    expect(fullSummary).toContain("Every key and the structure are kept.");
    expect(fullSummary).toContain("$.second.path");
    expect(fullSummary).toContain("$.third.path");

    const noticeBase = "… [output truncated to max_output_tokens=200; original length 50000 chars]";
    const pageHint = '[full output paged as @p1; await page("p1", { offset?, limit?, grep?, json? })]';

    const roomy = fitStructuredNotice({ noticeBase, report, pageHint, maxNoticeChars: 1000 });
    expect(roomy.indexOf("[structured JSON:")).toBeGreaterThan(-1);
    expect(roomy.indexOf("[structured JSON:")).toBeLessThan(roomy.indexOf("[full output paged as @p1"));
    expect(roomy.length).toBeLessThanOrEqual(1000);

    // Tight notice budget drops paths but keeps summary + pageHint
    const tightBudget = noticeBase.length + pageHint.length + 140;
    const tight = fitStructuredNotice({ noticeBase, report, pageHint, maxNoticeChars: tightBudget });
    expect(tight.length).toBeLessThanOrEqual(tightBudget);
    expect(tight).toContain("[full output paged as @p1");
    expect(tight).not.toContain("$.third.path");
  });
});

describe("structured-return: CellRunner + PageStore end-to-end integration", () => {
  async function makeHarness() {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-sr-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const pageStore = new PageStore(join(dir, "pages"));
    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => false,
      getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
      getToolSchema: () => undefined,
      executeTool: async (name) => ({ isError: true, text: `unexpected tool ${name}`, immediate: true }),
    };
    const kv = new Map<string, unknown>();
    const runner = new CellRunner({
      sessionId: "sess-sr",
      branchId: "br-sr",
      cwd: dir,
      vm,
      jobManager,
      undoStore,
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: kv,
      nestedTools,
      pageStore,
      getVisiblePageContext: () => ({ visibleEntryIds: null, hiddenIds: new Set() }),
      getCatalogSnapshot: () => ({ callable: [] }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      onTerminalControl: async () => ({ text: "ok" }),
    });
    const dispose = async () => {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    };
    return { runner, pageStore, dispose };
  }

  test("default 48K cap applies structured JSON shortening with path summary before @pN hint and keeps @pN lossless", async () => {
    const { runner, dispose } = await makeHarness();
    try {
      const res = await runner.run({
        toolCallId: "tc-sr-1",
        assistantEntryId: "asst-sr-1",
        source: `
          const searches = Array.from({ length: 4 }, (_, s) => ({
            query: "query_" + s,
            url: "https://search.example.com/q/" + s + "/" + "k".repeat(120),
            hits: Array.from({ length: 5 }, (_, h) => ({
              title: "Result " + s + "-" + h,
              body: "START_" + s + "_" + h + " " + "word ".repeat(650) + "END_" + s + "_" + h,
            })),
          }));
          return { searches, meta: { count: 4 } };
        `,
      });

      expect(res.ok, res.text).toBe(true);
      expect(res.text.length).toBeLessThanOrEqual(48_000);
      expect(res.pageId).toBe("p1");

      const nl = res.text.lastIndexOf("\n");
      const jsonPart = res.text.slice(0, nl);
      const noticePart = res.text.slice(nl + 1);

      // Output JSON is valid and preserves all 4 searches + atomic URLs + head/tail of bodies
      const parsed = JSON.parse(jsonPart);
      expect(parsed.meta).toEqual({ count: 4 });
      expect(parsed.searches).toHaveLength(4);
      expect(parsed.searches[3].url).toBe("https://search.example.com/q/3/" + "k".repeat(120));
      expect(parsed.searches[3].hits[4].body).toContain("START_3_4");
      expect(parsed.searches[3].hits[4].body).toContain("END_3_4");

      // Notice keeps [output truncated ...], places structured summary BEFORE @p1 hint, and names path
      expect(noticePart).toContain("output truncated at default 48000 chars");
      expect(noticePart).toContain("[structured JSON:");
      expect(noticePart).toContain("$.searches[*].hits[*].body");
      expect(noticePart).toContain("paged as @p1");
      expect(noticePart.indexOf("[structured JSON:")).toBeLessThan(noticePart.indexOf("paged as @p1"));

      // @p1 still contains the full lossless JSON readable via page("p1", { json: true })
      const readBack = await runner.run({
        toolCallId: "tc-sr-1b",
        assistantEntryId: "asst-sr-1b",
        source: `
          const hits = (await page("p1", { grep: "END_3_4" })).matches;
          const pageText = (await page("p1")).text;
          const data = (await page("p1", { json: true })).json;
          return {
            searchCount: data.searches.length,
            lastBodyLen: data.searches[3].hits[4].body.length,
            hasMarker: data.searches[3].hits[4].body.includes("chars cut"),
            textIsJson: JSON.parse(pageText).searches.length === data.searches.length,
            grepHasMatch: hits.length > 0,
          };
        `,
      });
      expect(readBack.ok, readBack.text).toBe(true);
      expect(JSON.parse(readBack.text)).toEqual({
        searchCount: 4,
        lastBodyLen: "START_3_4 ".length + "word ".length * 650 + "END_3_4".length,
        hasMarker: false,
        textIsJson: true,
        grepHasMatch: true,
      });
    } finally {
      await dispose();
    }
  });

  test("mixed console_output + large JSON return preserves console_output and shortens return JSON within max_output_tokens", async () => {
    const { runner, dispose } = await makeHarness();
    try {
      const res = await runner.run({
        toolCallId: "tc-sr-2",
        assistantEntryId: "asst-sr-2",
        source: `// @options: {"max_output_tokens": 350}
          console.log("STEP_OK: fetched 30 rows");
          return {
            rows: Array.from({ length: 30 }, (_, i) => ({
              id: "row-" + i,
              text: "BEGIN_" + i + " " + "detail ".repeat(40) + "FINISH_" + i,
            })),
            status: "complete",
          };
        `,
      });

      expect(res.ok, res.text).toBe(true);
      expect(res.text.length).toBeLessThanOrEqual(1400);
      expect(res.text).toContain("<console_output>\nSTEP_OK: fetched 30 rows\n</console_output>");
      expect(res.text).toContain("output truncated to max_output_tokens=350");
      expect(res.text).toContain("[structured return JSON:");
      expect(res.text).toContain("paged as @p1");
      expect(res.text.indexOf("[structured return JSON:")).toBeLessThan(res.text.indexOf("paged as @p1"));

      // Extract the JSON section between </console_output>\n\n and \n… [output truncated
      const afterConsole = res.text.split("</console_output>\n\n")[1]!;
      const nl = afterConsole.lastIndexOf("\n");
      const parsed = JSON.parse(afterConsole.slice(0, nl));
      expect(parsed.status).toBe("complete");
      expect(parsed.rows[0].id).toBe("row-0");
      expect(parsed.rows[parsed.rows.length - 1].id).toBe("row-29");
    } finally {
      await dispose();
    }
  });

  test("lossless compaction avoids truncation and paging when pretty-printing alone exceeds max_output_tokens", async () => {
    const { runner, dispose } = await makeHarness();
    try {
      const res = await runner.run({
        toolCallId: "tc-sr-3",
        assistantEntryId: "asst-sr-3",
        // Pretty JSON is ~560 chars (> 320), compact JSON is ~275 chars (<= 320)
        source: `// @options: {"max_output_tokens": 80}
          return {
            items: Array.from({ length: 12 }, (_, i) => ({ id: i, k: "v" + i })),
          };
        `,
      });

      expect(res.ok, res.text).toBe(true);
      expect(res.text.length).toBeLessThanOrEqual(320);
      expect(res.pageId).toBeUndefined();
      expect(res.text).not.toContain("output truncated");
      const parsed = JSON.parse(res.text);
      expect(parsed.items).toHaveLength(12);
      expect(parsed.items[11]).toEqual({ id: 11, k: "v11" });
    } finally {
      await dispose();
    }
  });

  test("phase 5 fallback drops cleanly to standard character truncation under extreme budget while keeping @pN", async () => {
    const { runner, dispose } = await makeHarness();
    try {
      const res = await runner.run({
        toolCallId: "tc-sr-4",
        assistantEntryId: "asst-sr-4",
        // max_output_tokens=32 -> charBudget=128 (smaller than fixed notice length + skeleton)
        source: `// @options: {"max_output_tokens": 32}
          return { a: "x ".repeat(500), b: "y ".repeat(500) };
        `,
      });

      expect(res.ok, res.text).toBe(true);
      expect(res.text.length).toBeLessThanOrEqual(128);
      expect(res.pageId).toBe("p1");
      expect(res.text).toContain("output truncated to max_output_tokens=32");
      expect(res.text).not.toContain("[structured JSON:");
    } finally {
      await dispose();
    }
  });

  test("plain non-JSON oversized text still uses standard character truncation without structured notice", async () => {
    const { runner, dispose } = await makeHarness();
    try {
      const res = await runner.run({
        toolCallId: "tc-sr-5",
        assistantEntryId: "asst-sr-5",
        source: `// @options: {"max_output_tokens": 200}
          return "PLAIN_TEXT_LINE ".repeat(300);
        `,
      });

      expect(res.ok, res.text).toBe(true);
      expect(res.text.length).toBeLessThanOrEqual(800);
      expect(res.pageId).toBe("p1");
      expect(res.text).toContain("output truncated to max_output_tokens=200");
      expect(res.text).toContain("paged as @p1");
      expect(res.text).not.toContain("[structured JSON:");
    } finally {
      await dispose();
    }
  });

  test("regression A3: Phase 0 losslessly compacts single text() JSON mixed with console or short return without paging", async () => {
    const { runner, dispose } = await makeHarness();
    try {
      const payload = JSON.stringify(
        Array.from({ length: 10 }, (_, i) => ({ id: i, tag: `row_${i}` })),
        null,
        2,
      );
      expect(payload.length).toBeGreaterThan(384);
      const compact = JSON.stringify(JSON.parse(payload));

      // console + text(prettyArray)
      const r1 = await runner.run({
        toolCallId: "tc-sr-a3-1",
        assistantEntryId: "asst-sr-a3-1",
        source: `// @options: {"max_output_tokens": 96}
          console.log("progress ok");
          text(${JSON.stringify(payload)});
        `,
      });
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.pageId).toBeUndefined();
      expect(r1.text).not.toContain("output truncated");
      expect(r1.text).toBe(`${compact}\n<console_output>\nprogress ok\n</console_output>`);

      // text(prettyArray) + short return
      const r2 = await runner.run({
        toolCallId: "tc-sr-a3-2",
        assistantEntryId: "asst-sr-a3-2",
        source: `// @options: {"max_output_tokens": 96}
          text(${JSON.stringify(payload)});
          return "done";
        `,
      });
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.pageId).toBeUndefined();
      expect(r2.text).not.toContain("output truncated");
      expect(r2.text).toBe(`${compact}\n\ndone`);

      // text(prettyBefore) + return after: neither single-side compaction fits, but compacting both fits losslessly
      const before = Array.from({ length: 8 }, (_, i) => ({ id: i, v: `old_${i}` }));
      const after = Array.from({ length: 8 }, (_, i) => ({ id: i, v: `new_${i}` }));
      const beforePretty = JSON.stringify(before, null, 2);
      const afterPretty = JSON.stringify(after, null, 2);
      const beforeCompact = JSON.stringify(before);
      const afterCompact = JSON.stringify(after);
      expect(beforeCompact.length + 2 + afterPretty.length).toBeGreaterThan(384);
      expect(beforePretty.length + 2 + afterCompact.length).toBeGreaterThan(384);
      expect(beforeCompact.length + 2 + afterCompact.length).toBeLessThanOrEqual(384);
      const r3 = await runner.run({
        toolCallId: "tc-sr-inc1",
        assistantEntryId: "asst-sr-inc1",
        source: `// @options: {"max_output_tokens": 96}
          text(${JSON.stringify(beforePretty)});
          return ${JSON.stringify(after)};
        `,
      });
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.pageId).toBeUndefined();
      expect(r3.text).not.toContain("output truncated");
      expect(r3.text).toBe(`${beforeCompact}\n\n${afterCompact}`);
    } finally {
      await dispose();
    }
  });

  test("regression A11: Phase 3 object_keys restores full short arrays when omission markers would be longer", () => {
    const wide: Record<string, unknown> = {
      mins: [4, 6, 3, 8, 3, 5, 1],
    };
    for (let i = 0; i < 30; i++) {
      wide[`sensor_${i}`] = `reading_${i} ` + "detail ".repeat(12);
    }
    wide.maxs = [9, 8, 5, 8, 9, 7, 8];

    const res = shortenStructuredJson(JSON.stringify(wide), 244);
    expect(res.report.mode).toBe("structured");
    expect(res.report.phase).toBe("object_keys");
    expect(res.text.length).toBeLessThanOrEqual(244);
    expect(res.report.omittedItems).toBe(0);
    const parsed = JSON.parse(res.text);
    expect(parsed.mins).toEqual([4, 6, 3, 8, 3, 5, 1]);
    expect(parsed.maxs).toEqual([9, 8, 5, 8, 9, 7, 8]);
  });

  test("regression A19 & A20: direct terminal failure stays legacy character truncation; post-barrier successful terminal gets structured delivery and post paging", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-sr-term-"));
    const vm = new VmClient();
    const jobManager = new JobManager({ runDir: join(dir, "run"), receiptDir: join(dir, "rcpt") });
    const undoStore = new UndoStore({ storageMode: "memory" });
    const pageStore = new PageStore(join(dir, "pages"));
    let terminalShouldFail = true;
    const nestedTools: NestedToolExecutor = {
      isOwnFileOverrideActive: () => false,
      getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
      getToolSchema: () => undefined,
      executeTool: async (name) => {
        if (name === "acm_graft") {
          return { isError: false, text: "graft ok", structuredContent: { preserveVm: false } };
        }
        return { isError: true, text: `unexpected tool ${name}`, immediate: true };
      },
    };
    const runner = new CellRunner({
      sessionId: "sess-sr-term",
      branchId: "br-sr-term",
      cwd: dir,
      vm,
      jobManager,
      undoStore,
      batchLatch: new AssistantBatchLatch(),
      sessionKvStore: new Map(),
      nestedTools,
      pageStore,
      toolAdapters: [
        {
          tool: "acm_graft",
          namespace: "acm",
          method: "graft",
          kind: "barrier",
          positionalArgs: ["to", "payload"],
        },
        {
          tool: "advisor",
          global: "advisor",
          kind: "terminal",
          positionalArgs: ["focus"],
        },
      ],
      getVisiblePageContext: () => ({ visibleEntryIds: null, hiddenIds: new Set() }),
      getCatalogSnapshot: () => ({
        callable: [
          { name: "acm_graft", description: "barrier graft" },
          { name: "advisor", description: "terminal advisor" },
        ],
      }),
      getActiveKeepHelpers: () => new Map(),
      appendKeepEntry: () => {},
      onTerminalControl: async () =>
        terminalShouldFail
          ? { isError: true, text: "Path not found" }
          : { isError: false, text: "manifest.txt\ntotals.txt" },
    });
    try {
      // A20: Direct terminal failure keeps legacy character truncation, no structured preview, no page
      terminalShouldFail = true;
      const errRes = await runner.run({
        toolCallId: "tc-sr-a20",
        assistantEntryId: "asst-sr-a20",
        source: `// @options: {"max_output_tokens": 80}
          text(JSON.stringify({ items: Array.from({ length: 20 }, (_, i) => ({ id: i, body: "entry " + i + " " + "x ".repeat(20) })) }, null, 2));
          await advisor("check");
        `,
      });
      expect(errRes.ok).toBe(false);
      expect(errRes.pageId).toBeUndefined();
      expect(errRes.text).toContain("Path not found");
      expect(errRes.text).not.toContain("[structured JSON:");
      expect(errRes.text).not.toContain("chars cut");

      // A19: Post-barrier successful terminal gets lossless compaction / structured preview + post page
      terminalShouldFail = false;
      const postRes = await runner.run({
        toolCallId: "tc-sr-a19",
        assistantEntryId: "asst-sr-a19",
        source: `// @options: {"max_output_tokens": 300}
          await acm.graft("root", "switch");
          text(JSON.stringify({ rows: Array.from({ length: 30 }, (_, i) => ({ id: i, body: "row " + i + " " + "payload ".repeat(12) })) }, null, 2));
          await advisor("finish");
        `,
      });
      expect(postRes.ok, postRes.text).toBe(true);
      expect(postRes.postBarrier?.ok).toBe(true);
      expect(postRes.postBarrier?.pageIds?.length).toBe(1);
      expect(postRes.postBarrier?.text).toContain("[structured JSON:");
      expect(postRes.postBarrier?.text).toContain("paged as @p1");
      expect(postRes.postBarrier?.text).toContain("manifest.txt\ntotals.txt");
    } finally {
      await jobManager.disposeAllAttached();
      await vm.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});