import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

const CHUNK = 64 * 1024;
const MAX_PAGE = 16 * 1024 * 1024;
interface LineIndex {
  version: string;
  hash: string;
  lineCount: number;
  anchors: { line: number; byte: number }[];
}
// Cache offsets and metadata, never file contents. Conditional writes still hash the actual preimage.
const recent = new Map<string, LineIndex>();

function readError(code: string, message: string) {
  return Object.assign(new Error(message), { code, toolName: "read" });
}

async function buildIndex(fd: FileHandle, size: number, version: string, path: string): Promise<LineIndex> {
  const hash = createHash("sha256"), decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const buf = Buffer.allocUnsafe(Math.min(size || 1, CHUNK));
  const anchors = [{ line: 1, byte: 0 }];
  const stride = Math.max(CHUNK, Math.ceil(size / 256));
  let lineCount = 1, next = stride;
  try {
    for (let pos = 0; pos < size;) {
      const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, size - pos), pos);
      if (!bytesRead) throw readError("ESTALE", `File changed while reading: ${path}`);
      const block = buf.subarray(0, bytesRead);
      hash.update(block);
      decoder.decode(block, { stream: true });
      for (let i = 0; i < bytesRead; i++) {
        if (block[i] !== 10) continue;
        lineCount++;
        if (pos + i + 1 >= next) {
          anchors.push({ line: lineCount, byte: pos + i + 1 });
          next = pos + i + 1 + stride;
        }
      }
      pos += bytesRead;
    }
    decoder.decode();
  } catch (err) {
    if (err instanceof TypeError) throw readError("INVALID_ENCODING", `Cannot read "${path}" as UTF-8 text (binary or non-UTF-8 file; use read.hex() for raw bytes)`);
    throw err;
  }
  return { version, lineCount, hash: hash.digest("hex"), anchors };
}

function versionOf(s: BigIntStats) {
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

export async function readTextRange(path: string, offset: number, limit?: number) {
  const start = Math.max(1, offset);
  const fd = await open(path, "r");
  try {
    const stat = await fd.stat({ bigint: true }), version = versionOf(stat), size = Number(stat.size);
    let index = recent.get(path);
    if (index?.version !== version) index = await buildIndex(fd, size, version, path);
    const anchor = index.anchors.reduce((last, a) => a.line <= start ? a : last);
    let content = "";
    let selectedLineCount = 0;
    if (start <= index.lineCount) {
      const effectiveEndLine = limit === undefined ? index.lineCount : Math.min(index.lineCount, start + limit - 1);
      selectedLineCount = Math.max(0, effectiveEndLine - start + 1);
      const end = limit === undefined ? Infinity : start + limit;
      const blocks: Buffer[] = [];
      let line = anchor.line, length = 0, pos = anchor.byte;
      while (pos < size && line < end) {
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - pos));
        const { bytesRead } = await fd.read(buf, 0, buf.length, pos);
        if (!bytesRead) throw readError("ESTALE", `File changed while reading: ${path}`);
        let from = line >= start ? 0 : bytesRead, to = bytesRead;
        for (let i = 0; i < bytesRead; i++) {
          if (buf[i] !== 10) continue;
          if (++line === start) from = i + 1;
          if (line === end) { to = i + 1; break; }
        }
        if (to > from) { blocks.push(buf.subarray(from, to)); length += to - from; }
        if (length > MAX_PAGE * 2 + 2) throw readError("EFBIG", `File "${path}" text slice exceeds 16 MB cell safety limit; request fewer lines.`);
        pos += bytesRead;
      }
      let bytes = Buffer.concat(blocks, length);
      if (line === end) bytes = bytes.subarray(0, length - (bytes[length - 2] === 13 ? 2 : 1));
      content = bytes.toString("utf8").replaceAll("\r\n", "\n");
      if (Buffer.byteLength(content) > MAX_PAGE) throw readError("EFBIG", `File "${path}" text slice exceeds 16 MB cell safety limit; request fewer lines.`);
    }
    if (versionOf(await fd.stat({ bigint: true })) !== version) throw readError("ESTALE", `File changed while reading: ${path}`);
    recent.delete(path);
    if (recent.size >= 8) recent.delete(recent.keys().next().value!);
    recent.set(path, index);
    return { content, hash: index.hash, lineCount: index.lineCount, selectedLineCount };
  } finally {
    await fd.close();
  }
}