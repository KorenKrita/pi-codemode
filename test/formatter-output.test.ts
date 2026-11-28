import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantBatchLatch, CellRunner } from "../src/execution/index.ts";
import { formatUnifiedDiff, type DiffOptions } from "../src/execution/formatters.ts";
import { UndoStore } from "../src/files/index.ts";
import { JobManager } from "../src/jobs/index.ts";
import { VmClient } from "../src/runtime/index.ts";

const labels = { labelA: "a/named file.txt", labelB: "b/named file.txt" };

function expectPatchToApply(a: string, b: string, opts: DiffOptions = {}): void {
  const patch = formatUnifiedDiff(a, b, { ...labels, ...opts, patch: true });
  const cwd = mkdtempSync(join(tmpdir(), "codemode-formatter-"));
  const path = join(cwd, "named file.txt");
  try {
    if (opts.labelA !== "/dev/null") writeFileSync(path, a);
    for (const args of [["apply", "--check", "-"], ["apply", "-"]]) {
      const { status, stderr } = spawnSync("git", ["-c", "apply.whitespace=nowarn", ...args], {
        cwd, input: patch, encoding: "utf8", timeout: 5_000,
      });
      expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    }
    if (opts.labelB === "/dev/null") expect(existsSync(path)).toBe(false);
    else expect(readFileSync(path)).toEqual(Buffer.from(b));
    const expectedHeader = (label: string) => label === "/dev/null" ? label : `${label}\t`;
    expect(patch.split("\n", 2)).toEqual([`--- ${expectedHeader(opts.labelA ?? labels.labelA)}`, `+++ ${expectedHeader(opts.labelB ?? labels.labelB)}`]);
    expect(patch.endsWith("\n")).toBe(true);
    expect(patch).not.toContain("# format:");
  } finally {
    if (existsSync(path)) unlinkSync(path);
    rmdirSync(cwd);
  }
}

describe("strict unified diff output", () => {
  test.each([
    ["LF content change", "keep\nold\nlast\n", "keep\nnew\nlast\n"],
    ["CRLF content change", "keep\r\nold\r\nlast\r\n", "keep\r\nnew\r\nlast\r\n"],
    ["mixed endings and unterminated context", "keep\r\nold\nlast", "keep\r\nnew\r\nlast"],
    ["format-only mixed endings with unchanged dominant style", "a\r\nb\nc\n", "a\nb\r\nc\n"],
    ["format-only BOM removal", "\uFEFFkeep\n", "keep\n"],
    ["format-only BOM addition to an unterminated line", "keep", "\uFEFFkeep"],
    ["format-only CRLF to LF", "a\r\nb\r\n", "a\nb\n"],
    ["format-only final newline removal", "a\r\nb\n", "a\r\nb"],
    ["format-only final newline addition", "a\r\nb", "a\r\nb\r\n"],
    ["bare CR is content in Git line records", "old\rrest\r", "new\rrest\r"],
    ["append after an unterminated line", "first\nlast", "first\nlast\nnext"],
    ["insert at start", "first\n", "\nfirst\n"],
    ["delete at end", "first\nlast\n", "first\n"],
    ["empty preimage", "", "\n"],
    ["empty postimage", "\uFEFF", ""],
  ])("round-trips %s", (_name, a, b) => expectPatchToApply(a, b, { showFormat: true }));

  test.each(["report 2026-01-02", "report   "])("does not strip a timestamp or trailing spaces from %j", (name) => {
    const cwd = mkdtempSync(join(tmpdir(), "codemode-patch-label-"));
    try {
      for (const file of ["report", name]) writeFileSync(join(cwd, file), "old\n");
      const patch = formatUnifiedDiff("old\n", "new\n", { patch: true, labelA: `a/${name}`, labelB: `b/${name}` });
      const result = spawnSync("git", ["apply", "-"], { cwd, input: patch, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(cwd, "report"), "utf8")).toBe("old\n");
      expect(readFileSync(join(cwd, name), "utf8")).toBe("new\n");
    } finally {
      for (const file of ["report", name]) unlinkSync(join(cwd, file));
      rmdirSync(cwd);
    }
  });
  test("creates and deletes files with /dev/null labels", () => {
    expectPatchToApply("", "\uFEFFnew\r\nlast", { labelA: "/dev/null" });
    expectPatchToApply("\uFEFFold\r\nlast", "", { labelB: "/dev/null" });
  });

  test("uses enough context for git apply even when zero was requested", () => {
    expectPatchToApply("one\nold\nthree\n", "one\nnew\nthree\n", { context: 0 });
  });

  test("round-trips the large-input diff fallback", () => {
    const prefix = "keep\r\n".repeat(640);
    expectPatchToApply(`${prefix}old\r\nlast`, `${prefix}new\nlast`);
  });

  test("returns an empty patch for identical content", () => {
    expect(formatUnifiedDiff("", "", { patch: true })).toBe("");
    expect(formatUnifiedDiff("\uFEFFa\r\nb", "\uFEFFa\r\nb", { patch: true })).toBe("");
  });

  test("fails explicitly rather than returning a partial patch", () => {
    expect(() => formatUnifiedDiff("", "added\n".repeat(20), { patch: true, maxLines: 10 })).toThrow(/maxLines/);
    expect(() => formatUnifiedDiff("", "x".repeat(200), { patch: true, maxTotalChars: 128 })).toThrow(/maxTotalChars/);
  });
});

describe("cell display output budget", () => {
  test.each([
    ["normal", 'return "x" + "😀".repeat(100);'],
    ["terminal", 'text("x" + "😀".repeat(100)); await advisor();'],
    ["pending", 'text("x" + "😀".repeat(100)); await $("synthetic");'],
    ["error", 'text("x" + "😀".repeat(100)); throw new Error("guest failed");\n//' + "a".repeat(196) + "😀".repeat(12)],
  ])("bounds guest text without cutting Unicode or status: %s", async (mode, body) => {
    const cwd = mkdtempSync(join(tmpdir(), "codemode-output-"));
    const vm = new VmClient();
    const terminalReply = `  advisor reply 😀\n\n${"verbatim\n".repeat(40)} `;
    try {
      const runner = new CellRunner({
        sessionId: "output-test",
        branchId: "branch",
        cwd,
        vm,
        undoStore: new UndoStore({ storageMode: "memory" }),
        jobManager: new JobManager({ runDir: cwd, receiptDir: cwd }),
        batchLatch: new AssistantBatchLatch(),
        sessionKvStore: new Map(),
        getCatalogSnapshot: () => ({ callable: [] }),
        getActiveKeepHelpers: () => new Map(),
        appendKeepEntry: () => {},
        nestedTools: {
          getToolSchema: () => undefined,
          getValidationHooks: () => ({ exists: true, validateArguments: () => ({ valid: true }) }),
          isOwnFileOverrideActive: () => false,
          executeTool: async () => ({ isError: false, text: "", structuredContent: { status: "running", jobId: "synthetic-job" } }),
        },
        onTerminalControl: async () => ({ text: terminalReply }),
      });
      const result = await runner.run({
        toolCallId: "cell",
        assistantEntryId: "assistant",
        source: `// @options: {"max_output_tokens": 40}\n${body}`,
      });
      const [guest, ...status] = result.text.split("\n\n");
      expect(result.ok, result.text).toBe(mode !== "error");
      expect(guest).toStartWith("x😀");
      expect(guest).toContain("output truncated to max_output_tokens=40");
      expect(guest).not.toMatch(/[\uD800-\uDFFF]/u);
      expect(guest!.length).toBeLessThanOrEqual(160);
      if (mode === "terminal") {
        expect(result.terminalControl?.kind).toBe("advisor");
        expect(status.join("\n\n")).toBe(terminalReply);
        expect(result.outputs[0]?.text).toBe(`x${"😀".repeat(100)}`);
      } else if (mode === "pending") {
        expect(result.jobPending?.jobIds).toEqual(["synthetic-job"]);
        expect(status[0]).toContain("cell sealed. Active jobs: synthetic-job");
        expect(status[1]).toStartWith("Effect ledger:");
      } else if (mode === "error") {
        expect(status[0]).toContain("guest failed");
        for (const pad of ["a", "界", "😀"]) {
          const line = `/*${pad.repeat(128)}*/throw new Error("position"); /*${"z".repeat(800)}*/`;
          const located = await runner.run({ toolCallId: `pos-${pad}`, assistantEntryId: "pos", source: `await 0;\n${line}` });
          expect(located.cellExec?.error).toBe(`Error: position (cell line 2:${line.indexOf("Error") + 1})`);
          expect(located.text.match(/^> 2 \| (.*)$/m)?.[1]).toContain('throw new Error("position")');
        }
        expect(status[0]).not.toMatch(/[\uD800-\uDFFF]/u);
      }
    } finally {
      await vm.dispose();
      rmdirSync(cwd);
    }
  });
});

describe("bounded display diff output", () => {
  test("keeps format notes, human-readable no-op output, and truncation", () => {
    expect(formatUnifiedDiff("\uFEFFa\r\n", "a\n")).toBe(
      "--- a\n+++ b\n# format: BOM removed (UTF-8 BOM -> no BOM)\n# format: line endings changed (CRLF -> LF)",
    );
    expect(formatUnifiedDiff("", "")).toBe("(no differences)");
    expect(formatUnifiedDiff("", "added\n".repeat(20), { maxLines: 10 })).toContain("more diff lines omitted");
    const bounded = formatUnifiedDiff("", "x".repeat(200), { maxTotalChars: 128 });
    expect(bounded).toContain("chars truncated");
    expect(bounded.length).toBeLessThanOrEqual(128);
  });
});
