/**
 * Lightweight magic-header validation for PNG, JPEG, GIF, and WebP buffers.
 */
export function validateImageStructure(mime: string, data: Buffer): boolean {
  if (mime === "image/png") {
    if (
      data.length < 33 ||
      data[0] !== 0x89 || data[1] !== 0x50 || data[2] !== 0x4e || data[3] !== 0x47 ||
      data[4] !== 0x0d || data[5] !== 0x0a || data[6] !== 0x1a || data[7] !== 0x0a
    ) {
      return false;
    }
    let offset = 8;
    let sawIhdr = false;
    let sawIdat = false;
    let sawIend = false;
    while (offset + 12 <= data.length) {
      const chunkLen = data.readUInt32BE(offset);
      if (chunkLen > 0x7fffffff) return false;
      const chunkEnd = offset + 12 + chunkLen;
      if (chunkEnd > data.length) return false;
      const type = data.subarray(offset + 4, offset + 8).toString("latin1");
      if (!/^[A-Za-z]{4}$/.test(type)) return false;
      if (!sawIhdr) {
        if (type !== "IHDR" || chunkLen !== 13) return false;
        const width = data.readUInt32BE(offset + 8);
        const height = data.readUInt32BE(offset + 12);
        if (width === 0 || height === 0) return false;
        sawIhdr = true;
      } else if (type === "IDAT") {
        sawIdat = true;
      } else if (type === "IEND") {
        if (chunkLen !== 0) return false;
        sawIend = true;
        offset = chunkEnd;
        break;
      }
      offset = chunkEnd;
    }
    return sawIhdr && sawIdat && sawIend;
  }
  if (mime === "image/jpeg") {
    return data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (mime === "image/gif") {
    return (
      data.length >= 14 &&
      data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38 &&
      (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61
    );
  }
  if (mime === "image/webp") {
    return (
      data.length >= 16 &&
      data.subarray(0, 4).toString("latin1") === "RIFF" &&
      data.subarray(8, 12).toString("latin1") === "WEBP"
    );
  }
  if (mime === "image/bmp") {
    return data.length >= 26 && data[0] === 0x42 && data[1] === 0x4d;
  }
  return false;
}

/**
 * Recognizes supported image format signatures even when truncated or missing later chunks
 * (such as an 8-byte PNG signature without a complete IHDR chunk) so corrupt images fail with
 * INVALID_IMAGE rather than falling through to UTF-8 text decoding (INVALID_ENCODING).
 */
export function sniffSupportedImageSignature(header: Buffer): string | null {
  if (
    header.length >= 8 &&
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
  ) {
    // Preserve APNG exclusion (acTL chunk before IDAT is unsupported animation, not corrupt static PNG).
    let offset = 8;
    while (offset + 8 <= header.length) {
      const chunkLen = header.readUInt32BE(offset);
      const type = header.subarray(offset + 4, offset + 8).toString("latin1");
      if (type === "acTL") return null;
      if (type === "IDAT") break;
      const next = offset + 8 + chunkLen + 4;
      if (next <= offset || next > header.length) break;
      offset = next;
    }
    return "image/png";
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff && header[3] !== 0xf7) {
    return "image/jpeg";
  }
  if (
    header.length >= 6 &&
    header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38 &&
    (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString("latin1") === "RIFF" &&
    header.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}
