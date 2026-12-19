import { Markdown } from "@earendil-works/pi-tui";
import { describe, expect, test } from "bun:test";
import { marked } from "marked";
import { formatTable } from "../src/execution/formatters.ts";

describe("Markdown table output", () => {
  test("escapes literal pipes in discovered headers and string, JSON, and primitive cells", () => {
    expect(formatTable([{ "a|b": "c|d", json: { value: "e|f" } }, "g|h"])
      .split("\n").map((line) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim()))).toEqual([
      ["a\\|b", "json", "value"],
      ["----", "----------------", "-----"],
      ["c\\|d", '{"value":"e\\|f"}', ""],
      ["", "", "g\\|h"],
    ]);
  });

  test("preserves runs of backslashes immediately before pipes", () => {
    const header = "a\\|b";
    const cell = "c\\\\|d";
    const lines = formatTable([{ [header]: cell }], { columns: [header] }).split("\n");
    expect(lines[0]).toBe("| a" + "\\".repeat(3) + "|b   |");
    expect(lines[2]).toBe("| c" + "\\".repeat(5) + "|d |");
  });

  test("preserves rendered inline code and its neighboring cell", () => {
    for (const fence of ["`", "``"]) for (let count = 0; count < 5; count++) {
      const literal = "a" + "\\".repeat(count) + "|b";
      const source = fence + literal + fence;
      const html = marked.parse(formatTable([{ first: source, second: "OK" }]), { async: false, gfm: true });
      const cells = Array.from(html.matchAll(/<td>(.*?)<\/td>/g), ([, body]) => body!.replace(/<!--.*?-->|<\/?code>/g, ""));
      expect(cells).toEqual([literal, "OK"]);
    }
  });

  test.each([
    ["guarded literal backticks", "`` `a\\|b` ``", "`a\\|b`", undefined],
    ["guarded backticks with mixed slash runs", "``` ``a\\| b\\\\| c\\\\\\|d`` ```", "``a\\| b\\\\| c\\\\\\|d``", undefined],
    ["significant surrounding and interior spaces", "`  a  \\|  b  `", " a  \\|  b ", undefined],
    ["leading slash and final pipe", "`\\|`", "\\|", undefined],
    ["neighboring all-space and literal-backtick spans", "`   `/`` `a\\|b` ``/`` ` ``", "   /`a\\|b`/`", undefined],
    ["unmatched fence", "`a\\|b", "`a\\|b", undefined],
    ["clipped closing fence", "`a\\|b12345`", "`a\\|b…", 6],
  ] as const)("preserves %s in both renderers", (_, source, literal, maxCellChars) => {
    const markdown = formatTable([{ a: source, b: "OK" }], { maxCellChars });
    const html = marked.parse(markdown, { async: false, gfm: true });
    const cells = Array.from(html.matchAll(/<td>(.*?)<\/td>/g), ([, body]) => body!.replace(/<!--.*?-->|<\/?code>/g, ""));
    const theme = new Proxy({} as ConstructorParameters<typeof Markdown>[3], { get: () => (value: string) => value });
    const row = new Markdown(markdown, 0, 0, theme).render(100).find((line) => line.includes("OK"));
    expect({ gfm: cells, tui: row?.trimEnd() }).toEqual({
      gfm: [literal, "OK"], tui: `│ ${literal} │ OK │`,
    });
  });

  test("applies cell truncation before escaping and retains row and column limits", () => {
    const output = formatTable([{ "a|b|cd": "x|y|zz", ignored: true }, { ignored: false }], {
      columns: ["a|b|cd", "ignored"], maxCellChars: 5, maxColumns: 1, maxRows: 1,
    });
    expect(output.split("\n")).toEqual([
      "| a\\|b\\|… |",
      "| ------- |",
      "| x\\|y\\|… |",
      "",
      "… (1 more columns omitted)",
      "… (1 more rows omitted)",
    ]);
    const bounded = formatTable(["|".repeat(200)], { maxCellChars: 200, maxTotalChars: 128 });
    expect(bounded).toContain("chars truncated");
    expect(bounded.length).toBeLessThanOrEqual(128);
  });

  test("ASCII clipping ellipsis aligns with combining and wide text", () => {
    const result = formatTable(["abcdef", "e\u0301", "中中"], { maxCellChars: 4 });
    expect(result.split("\n")).toEqual(["| val… |", "| ---- |", "| abc… |", "| e\u0301    |", "| 中中 |"]);
  });

  test("aligns CJK and ASCII columns by monospace display width", () => {
    const output = formatTable([
      { id: 1, name: "中文测试", status: "ok" },
      { id: 2, name: "English", status: "ok" },
    ]);
    expect(output.split("\n")).toEqual([
      "| id  | name     | status |",
      "| --- | -------- | ------ |",
      "| 1   | 中文测试 | ok     |",
      "| 2   | English  | ok     |",
    ]);

    // Emoji presentation (VS16), skin-tone, ZWJ, non-Latin combining marks, spacing combining marks (Mc), and ASCII tabs align cleanly
    const emojiOut = formatTable([
      { a: "abc", b: "ok" },
      { a: "❤️", b: "ok" },
      { a: "👍🏽", b: "ok" },
      { a: "👩‍💻", b: "ok" },
      { a: "א\u05B0", b: "ok" },
      { a: "का", b: "ok" },
      { a: "நி", b: "ok" },
      { a: "กำ", b: "ok" },
      { a: "a\tb", b: "ok" },
    ]);
    const lines = emojiOut.split("\n");
    expect(lines[lines.length - 1]).toBe("| a\tb | ok  |");
    expect(lines[lines.length - 4]).toBe("| का  | ok  |");
    expect(lines[lines.length - 3]).toBe("| நி  | ok  |");
    expect(lines[lines.length - 2]).toBe("| กำ  | ok  |");
  });
});
