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

  test("display exposes the unterminated side when a final line becomes interior context", () => {
    const marker = "\\ No newline at end of file";
    for (const prefix of ["heading\n", "same\n".repeat(800)]) {
      const a = `${prefix}last`;
      for (const tail of ["added\n", "added"]) {
        const b = `${a}\n${tail}`;
        const forward = formatUnifiedDiff(a, b, { showFormat: true });
        const reverse = formatUnifiedDiff(b, a, { showFormat: true });
        if (prefix.length > 800) {
          expect(forward).toContain("@@ -798,4 +798,5 @@");
          expect(reverse).toContain("@@ -798,5 +798,4 @@");
        }
        expect(forward).toContain(`-last\n${marker}\n+last\n+added`);
        expect(reverse).toContain(`-last\n-added${tail.endsWith("\n") ? "" : `\n${marker}`}\n+last\n${marker}`);
        expect(forward.endsWith(`+added\n${marker}`)).toBe(!tail.endsWith("\n"));
      }
    }
  });

  test("a patch accessor cannot change the display path when scanning LF-only input", () => {
    let reads = 0;
    const opts = { get patch() { return ++reads === 9; }, showFormat: true };
    expect(formatUnifiedDiff("\n", "\n", opts)).toBe("--- a\n+++ b\n# format: bom=no eol=LF eof_nl=yes (unchanged)");
  });

  test("stable duplicate matching survives a trimmed suffix in both directions", () => {
    const a = "a\n";
    const b = "b\na\na\n";
    expect(formatUnifiedDiff(a, b, { patch: true })).toBe("--- a\n+++ b\n@@ -1,1 +1,3 @@\n+b\n a\n+a\n");
    expect(formatUnifiedDiff(b, a)).toBe("--- a\n+++ b\n@@ -1,3 +1,1 @@\n-b\n a\n-a");
    expectPatchToApply(a, b);
    expectPatchToApply(b, a);
    expectPatchToApply("\ufeffa\r\na\na\r", "\ufeffa\r\nb\na\na\r");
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

  test("deepsec: bounds huge diff inputs before per-line allocation and preserves exact line coordinates in prefix/suffix fallback", () => {
    const huge = "\n".repeat(60_000);
    expect(() => formatUnifiedDiff(huge, `${huge}x\n`, { patch: true })).toThrow(/DIFF_TOO_LARGE|exceed 100000 lines/);
    const displayHuge = formatUnifiedDiff(huge, `${huge}x\n`);
    expect(displayHuge).toContain("exceed 100000 lines");

    const prefix = "keep-line\n".repeat(1200);
    expectPatchToApply(`${prefix}old-tail\n`, `${prefix}new-tail\n`);

    // 3. Multi-byte UTF-8 input (> 8 MiB bytes even when JS .length < 8M) is rejected by input byte budget
    const cjk = "汉".repeat(3_000_001); // 9,000,003 UTF-8 bytes
    expect(() => formatUnifiedDiff(cjk, `${cjk}x`, { patch: true })).toThrow(/DIFF_TOO_LARGE|exceed 8388608 bytes/);
    expect(formatUnifiedDiff(cjk, `${cjk}x`)).toContain("exceed 8388608 bytes");

    // 4. Display mode fallback with middle edit + EOF newline change does not falsely mark a mid-file context line
    const lines = Array.from({ length: 800 }, (_, i) => `l${i + 1}`);
    const aText = `${lines.join("\n")}\n`;
    const bLines = [...lines];
    bLines[399] = "l400-changed";
    const bText = bLines.join("\n"); // no trailing newline
    const disp = formatUnifiedDiff(aText, bText);
    expect(disp).toContain("-l400\n+l400-changed");
    expect(disp).not.toContain("-l403\n+l403");
    expect(disp).toContain("-l800\n+l800\n\\ No newline at end of file");

    // 5. Bare-CR oversized input is rejected pre-split and early-return display respects maxTotalChars
    const hugeCr = "\r".repeat(120_001);
    const capped = formatUnifiedDiff(hugeCr, `${hugeCr}x`, {
      labelA: "a/" + "long/".repeat(20) + "file.txt",
      labelB: "b/" + "long/".repeat(20) + "file.txt",
      maxTotalChars: 128,
    });
    expect(capped.length).toBeLessThanOrEqual(128);

    // 6. Display mode fallback with short shared suffix (ctx < suffix <= 2*ctx) merges cleanly with EOF without overlapping hunks
    const shortSuffixLines = [...lines];
    shortSuffixLines[794] = "l795-changed";
    const shortDisp = formatUnifiedDiff(aText, shortSuffixLines.join("\n"), { context: 3 });
    const hunkHeaders = shortDisp.match(/^@@ .* @@$/gm) ?? [];
    expect(hunkHeaders).toHaveLength(1);
    expect(shortDisp).toContain("-l800\n+l800\n\\ No newline at end of file");

    // 7. Display mode treats BOM-only file as 0 lines in pre-split check (100000 + 0 <= 100000)
    const exact100k = "\r".repeat(100_000);
    const bomDiff = formatUnifiedDiff(exact100k, "\uFEFF");
    expect(bomDiff).toContain("# format: BOM added");
    expect(bomDiff).toContain("@@ -1,100000 +0,0 @@");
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
