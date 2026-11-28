import { inflateSync } from "node:zlib";
import { resizeImage } from "@earendil-works/pi-coding-agent";

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const VALID_PNG_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

/**
 * Structural integrity validator for PNG, JPEG, GIF, and WebP buffers.
 * Shared between `image()` and `read()` so corrupt/truncated image payloads
 * are rejected locally instead of causing provider HTTP 400 errors.
 */
export function validateImageStructure(mime: string, data: Buffer): boolean {
  if (mime === "image/png") {
    if (
      data.length < 33 ||
      data[0] !== 0x89 || data[1] !== 0x50 || data[2] !== 0x4e || data[3] !== 0x47 ||
      data[4] !== 0x0d || data[5] !== 0x0a || data[6] !== 0x1a || data[7] !== 0x0a
    ) return false;
    let off = 8;
    let seenIhdr = false;
    let seenIend = false;
    const idatChunks: Buffer[] = [];
    while (off + 12 <= data.length) {
      const len = data.readUInt32BE(off);
      const type = data.subarray(off + 4, off + 8).toString("ascii");
      if (off + 12 + len > data.length) return false;
      // Verify IEEE CRC-32 over chunk type + chunk data; strict decoders (e.g. OpenAI/Responses) reject bad CRCs with HTTP 400.
      const expectedCrc = data.readUInt32BE(off + 8 + len);
      const actualCrc = crc32(data.subarray(off + 4, off + 8 + len));
      if (actualCrc !== expectedCrc) return false;
      if (!seenIhdr) {
        if (type !== "IHDR" || len !== 13) return false;
        const w = data.readUInt32BE(off + 8);
        const h = data.readUInt32BE(off + 12);
        const bitDepth = data[off + 16]!;
        const colorType = data[off + 17]!;
        const compression = data[off + 18]!;
        const filter = data[off + 19]!;
        const interlace = data[off + 20]!;
        const allowedDepths = VALID_PNG_DEPTHS[colorType];
        if (
          w === 0 || h === 0 ||
          !allowedDepths || !allowedDepths.includes(bitDepth) ||
          compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)
        ) return false;
        seenIhdr = true;
      } else if (type === "IDAT") {
        if (len > 0) idatChunks.push(data.subarray(off + 8, off + 8 + len));
      } else if (type === "IEND") {
        if (len !== 0) return false;
        seenIend = true;
        off += 12;
        break;
      }
      off += 12 + len;
    }
    if (!seenIhdr || !seenIend || idatChunks.length === 0) return false;
    try {
      const raw = inflateSync(Buffer.concat(idatChunks));
      return raw.length > 0;
    } catch {
      return false;
    }
  }
  if (mime === "image/jpeg") {
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return false;
    let off = 2;
    let seenSof = false;
    let seenSos = false;
    while (off + 1 < data.length) {
      if (data[off] !== 0xff) return false;
      while (off < data.length && data[off] === 0xff) off++;
      if (off >= data.length) return false;
      const marker = data[off++]!;
      if (marker === 0xd9) return seenSof && seenSos;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (off + 2 > data.length) return false;
      const segLen = data.readUInt16BE(off);
      if (segLen < 2 || off + segLen > data.length) return false;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (segLen < 7) return false;
        const h = data.readUInt16BE(off + 3);
        const w = data.readUInt16BE(off + 5);
        if (w === 0 || h === 0) return false;
        seenSof = true;
      }
      off += segLen;
      if (marker === 0xda) {
        seenSos = true;
        while (off + 1 < data.length) {
          if (data[off] === 0xff) {
            const next = data[off + 1]!;
            if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
              off += 2;
              continue;
            }
            if (next === 0xd9) return seenSof;
            if (next === 0xff) { off++; continue; }
          }
          off++;
        }
        return false;
      }
    }
    return false;
  }
  if (mime === "image/gif") {
    if (data.length < 26) return false;
    const hdr = data.subarray(0, 6).toString("ascii");
    if (hdr !== "GIF87a" && hdr !== "GIF89a") return false;
    const w = data.readUInt16LE(6);
    const h = data.readUInt16LE(8);
    if (w === 0 || h === 0) return false;
    const packed = data[10]!;
    let off = 13;
    if (packed & 0x80) {
      off += 3 * (1 << ((packed & 0x07) + 1));
      if (off >= data.length) return false;
    }
    let seenImage = false;
    while (off < data.length) {
      const intro = data[off++]!;
      if (intro === 0x3b) {
        return seenImage;
      }
      if (intro === 0x21) {
        if (off >= data.length) return false;
        off++;
        while (off < data.length) {
          const subLen = data[off++]!;
          if (subLen === 0) break;
          if (off + subLen > data.length) return false;
          off += subLen;
        }
        continue;
      }
      if (intro === 0x2c) {
        if (off + 9 > data.length) return false;
        const imgW = data.readUInt16LE(off + 4);
        const imgH = data.readUInt16LE(off + 6);
        const imgPacked = data[off + 8]!;
        if (imgW === 0 || imgH === 0) return false;
        off += 9;
        if (imgPacked & 0x80) {
          off += 3 * (1 << ((imgPacked & 0x07) + 1));
          if (off >= data.length) return false;
        }
        if (off >= data.length) return false;
        const minCodeSize = data[off++]!;
        if (minCodeSize < 2 || minCodeSize > 8) return false;
        let lzwSubBlocks = 0;
        let closed = false;
        while (off < data.length) {
          const subLen = data[off++]!;
          if (subLen === 0) { closed = true; break; }
          if (off + subLen > data.length) return false;
          off += subLen;
          lzwSubBlocks++;
        }
        if (!closed || lzwSubBlocks === 0) return false;
        seenImage = true;
        continue;
      }
      return false;
    }
    return false;
  }
  if (mime === "image/webp") {
    if (
      data.length < 20 ||
      data.subarray(0, 4).toString("ascii") !== "RIFF" ||
      data.subarray(8, 12).toString("ascii") !== "WEBP"
    ) return false;
    const riffSize = data.readUInt32LE(4);
    if (riffSize < 12 || 8 + riffSize > data.length) return false;
    const chunkType = data.subarray(12, 16).toString("ascii");
    const chunkSize = data.readUInt32LE(16);
    if (chunkSize === 0 || 20 + chunkSize > 8 + riffSize) return false;
    if (chunkType === "VP8 ") {
      if (chunkSize < 10) return false;
      if ((data[20]! & 0x01) !== 0) return false;
      if (data[23] !== 0x9d || data[24] !== 0x01 || data[25] !== 0x2a) return false;
      const w = data.readUInt16LE(26) & 0x3fff;
      const h = data.readUInt16LE(28) & 0x3fff;
      return w > 0 && h > 0;
    }
    if (chunkType === "VP8L") {
      return chunkSize >= 5 && data[20] === 0x2f;
    }
    if (chunkType === "VP8X") {
      return chunkSize >= 10;
    }
    return false;
  }
  if (mime === "image/bmp") {
    if (data.length < 26 || data[0] !== 0x42 || data[1] !== 0x4d) return false;
    const declaredFileSize = data.readUInt32LE(2);
    const pixelDataOffset = data.readUInt32LE(10);
    const dibHeaderSize = data.readUInt32LE(14);
    if (declaredFileSize !== 0 && (declaredFileSize < 26 || declaredFileSize > data.length)) return false;
    if (pixelDataOffset < 14 + dibHeaderSize || pixelDataOffset >= data.length) return false;
    let width: number;
    let height: number;
    let planes: number;
    let bpp: number;
    let compression = 0;
    if (dibHeaderSize === 12) {
      width = data.readUInt16LE(18);
      height = data.readUInt16LE(20);
      planes = data.readUInt16LE(22);
      bpp = data.readUInt16LE(24);
    } else if (
      (dibHeaderSize === 40 || dibHeaderSize === 52 || dibHeaderSize === 56 || dibHeaderSize === 108 || dibHeaderSize === 124) &&
      data.length >= 14 + dibHeaderSize
    ) {
      width = data.readInt32LE(18);
      height = Math.abs(data.readInt32LE(22));
      planes = data.readUInt16LE(26);
      bpp = data.readUInt16LE(28);
      compression = data.readUInt32LE(30);
    } else {
      return false;
    }
    if (width <= 0 || height <= 0 || planes !== 1 || ![1, 4, 8, 16, 24, 32].includes(bpp)) return false;
    const effectiveLen = declaredFileSize !== 0 ? Math.min(declaredFileSize, data.length) : data.length;
    if (pixelDataOffset >= effectiveLen) return false;
    if (compression === 0 || compression === 3) {
      const rowStride = Math.floor((width * bpp + 31) / 32) * 4;
      const minPixelBytes = rowStride * height;
      if (!Number.isSafeInteger(minPixelBytes) || pixelDataOffset + minPixelBytes > effectiveLen) return false;
    }
    return true;
  }
  return false;
}

const PROBE_VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
let pixelDecoderAvailablePromise: Promise<boolean> | null = null;

function isPixelDecoderAvailable(): Promise<boolean> {
  if (!pixelDecoderAvailablePromise) {
    pixelDecoderAvailablePromise = resizeImage(PROBE_VALID_1X1_PNG, "image/png")
      .then((res) => Boolean(res && res.originalWidth === 1 && res.originalHeight === 1))
      .catch(() => false);
  }
  return pixelDecoderAvailablePromise;
}

export interface DecodableImageResult {
  valid: boolean;
  resized?: Awaited<ReturnType<typeof resizeImage>>;
}

/**
 * Full decode verification for PNG, JPEG, GIF, and WebP buffers.
 * Runs fast structural/CRC validation first, then verifies real pixel decoding via
 * Pi's bundled Photon WASM decoder whenever available so malformed bitstreams (e.g.
 * zeroed VP8L WebP or bad JPEG scans) are rejected locally before hitting model APIs.
 */
export async function validateImageDecodable(mime: string, data: Buffer): Promise<DecodableImageResult> {
  if (!validateImageStructure(mime, data)) return { valid: false };
  if (!(await isPixelDecoderAvailable())) return { valid: true };
  try {
    const resized = await resizeImage(data, mime);
    if (!resized || resized.originalWidth <= 0 || resized.originalHeight <= 0) {
      return { valid: false };
    }
    return { valid: true, resized };
  } catch {
    return { valid: false };
  }
}