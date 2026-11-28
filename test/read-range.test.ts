import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTextRange } from "../src/files/read-range.ts";

test("indexed ranges preserve UTF-8, split CRLF, BOM, trailing empty line and full-file metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-range-")), file = join(dir, "mixed");
  const data = "\ufeff" + "a".repeat(65532) + "\r\n😀\rsolo\r\n\n" + "界\n".repeat(100000);
  try {
    await writeFile(file, data);
    const lines = data.split(/\r?\n/);
    for (const [start, limit] of [[1,1], [2,2], [60000,2], [lines.length - 1,2], [lines.length,1], [lines.length + 1,1]] as const) {
      const page = await readTextRange(file, start, limit);
      expect(page.content).toBe(lines.slice(start-1, start-1+limit).join("\n"));
      expect(page.lineCount).toBe(lines.length);
      expect(page.hash).toBe(createHash("sha256").update(data).digest("hex"));
    }
    const fd = await open(file, "r+");
    try { await fd.write(Buffer.from("NEW"), 0, 3, 0); } finally { await fd.close(); }
    expect((await readTextRange(file, 1, 1)).content.startsWith("NEW")).toBe(true);
    await writeFile(file+".new", "a\rb\nlast\r"); await rename(file+".new", file);
    expect((await readTextRange(file, 1)).content).toBe("a\rb\nlast\r");
    await writeFile(file, Buffer.from([65,10,255]));
    await expect(readTextRange(file,1,1)).rejects.toMatchObject({ code: "INVALID_ENCODING" });
  } finally { await rm(dir, { recursive: true, force:true }); }
});