/**
 * Lightweight magic-header validation for PNG, JPEG, GIF, and WebP buffers.
 */
export function validateImageStructure(mime: string, data: Buffer): boolean {
  if (mime === "image/png") {
    return (
      data.length >= 24 &&
      data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
      data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
    );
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
