import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";

const MAGIC = Buffer.from("PCM1", "ascii");
const FLAGS_GZIP1_AES256GCM = 0x01;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const HEADER_LENGTH = MAGIC.length + 1 + IV_LENGTH; // 17 bytes
const MIN_ENVELOPE_LENGTH = HEADER_LENGTH + AUTH_TAG_LENGTH; // 33 bytes

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeError";
  }
}

function assertAes256Key(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new EnvelopeError(`Expected 32-byte AES-256 key, got ${Buffer.isBuffer(key) ? key.length : typeof key}`);
  }
}

function buildAad(header: Buffer, callerAad?: Buffer | string): Buffer {
  if (callerAad === undefined) return header;
  const extra = typeof callerAad === "string" ? Buffer.from(callerAad, "utf8") : callerAad;
  return Buffer.concat([header, extra]);
}

/**
 * Compresses with gzip (level 1) and encrypts with AES-256-GCM before any disk write.
 * Header (`PCM1` + flags + IV) and optional caller AAD are authenticated.
 */
export function compressGzipLevel1(plaintext: Buffer | Uint8Array): Buffer {
  if (typeof Bun !== "undefined" && typeof Bun.gzipSync === "function") {
    const view: Uint8Array<ArrayBuffer> = plaintext.buffer instanceof ArrayBuffer
      ? new Uint8Array(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength)
      : new Uint8Array(plaintext);
    return Buffer.from(Bun.gzipSync(view, { level: 1 }));
  }
  return gzipSync(plaintext, { level: 1 });
}

export function sealEncryptedPrecompressedGzip(
  compressedGzip: Buffer | Uint8Array,
  key: Buffer,
  aad?: Buffer | string,
): Buffer {
  assertAes256Key(key);
  const iv = randomBytes(IV_LENGTH);
  const header = Buffer.allocUnsafe(HEADER_LENGTH);
  MAGIC.copy(header, 0);
  header[4] = FLAGS_GZIP1_AES256GCM;
  iv.copy(header, 5);

  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_LENGTH });
  cipher.setAAD(buildAad(header, aad));
  const ciphertext = Buffer.concat([cipher.update(compressedGzip), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([header, authTag, ciphertext]);
}

export function sealEncryptedGzip(
  plaintext: Buffer | Uint8Array,
  key: Buffer,
  aad?: Buffer | string,
): Buffer {
  return sealEncryptedPrecompressedGzip(compressGzipLevel1(plaintext), key, aad);
}

/**
 * Authenticates, decrypts, and decompresses a sealed envelope produced by `sealEncryptedGzip`.
 */
export function openEncryptedGzip(
  sealed: Buffer | Uint8Array,
  key: Buffer,
  aad?: Buffer | string,
): Buffer {
  assertAes256Key(key);
  const buf = Buffer.isBuffer(sealed) ? sealed : Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  if (buf.length < MIN_ENVELOPE_LENGTH) {
    throw new EnvelopeError(`Sealed envelope too short (${buf.length} bytes)`);
  }
  if (!buf.subarray(0, 4).equals(MAGIC)) {
    throw new EnvelopeError("Invalid encrypted envelope magic header");
  }
  if (buf[4] !== FLAGS_GZIP1_AES256GCM) {
    throw new EnvelopeError(`Unsupported encrypted envelope flags: 0x${buf[4]!.toString(16)}`);
  }

  const header = buf.subarray(0, HEADER_LENGTH);
  const iv = buf.subarray(5, HEADER_LENGTH);
  const authTag = buf.subarray(HEADER_LENGTH, MIN_ENVELOPE_LENGTH);
  const ciphertext = buf.subarray(MIN_ENVELOPE_LENGTH);

  let compressed: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAAD(buildAad(header, aad));
    decipher.setAuthTag(authTag);
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new EnvelopeError(`Encrypted envelope authentication failed: ${detail}`);
  }

  try {
    return gunzipSync(compressed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new EnvelopeError(`Encrypted envelope decompression failed: ${detail}`);
  }
}

/**
 * Ensures a private directory exists with `0700` permissions.
 */
export async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dirPath, 0o700);
  }
}

/**
 * Atomically writes a private file with `0600` permissions inside a `0700` parent directory.
 */
export async function writePrivateFileAtomic(
  filePath: string,
  data: Buffer | Uint8Array,
  options: { sync?: boolean } = {},
): Promise<void> {
  const dir = dirname(filePath);
  await ensurePrivateDir(dir);
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
  let handle;
  try {
    handle = await open(tmpPath, "wx", 0o600);
    await handle.writeFile(data);
    if (options.sync !== false) {
      await handle.sync();
    }
    await handle.close();
    handle = undefined;
    if (process.platform !== "win32") {
      await chmod(tmpPath, 0o600);
    }
    await rename(tmpPath, filePath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

const LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 60_000;

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Serializes store mutations across concurrent processes and async callers using
 * an atomic `mkdir` lock with dead-PID / stale-age reclamation.
 */
export async function withCrossProcessDirLock<T>(
  dirPath: string,
  fn: () => Promise<T>,
  opts: { lockName?: string; timeoutMs?: number } = {},
): Promise<T> {
  await ensurePrivateDir(dirPath);
  const lockDir = join(dirPath, opts.lockName ?? ".store.lock");
  const reclaimLockDir = `${lockDir}.reclaiming`;
  const ownerFile = join(lockDir, "owner");
  const myOwner = `${process.pid}:${randomBytes(8).toString("hex")}`;
  const deadline = performance.now() + (opts.timeoutMs ?? LOCK_ACQUIRE_TIMEOUT_MS);

  const isLockReclaimable = async (): Promise<boolean> => {
    const rawOwner = await readFile(ownerFile, "utf8").catch(() => "");
    if (rawOwner) {
      const pid = Number(rawOwner.split(":")[0]);
      return isPidDead(pid);
    }
    const st = await stat(lockDir);
    return Date.now() - st.mtimeMs > LOCK_STALE_MS;
  };

  for (;;) {
    try {
      await mkdir(lockDir, { mode: 0o700 });
      await writeFile(ownerFile, myOwner, "utf8").catch(() => {});
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (await isLockReclaimable()) {
          let gotReclaim = false;
          try {
            await mkdir(reclaimLockDir, { mode: 0o700 });
            gotReclaim = true;
          } catch (rErr) {
            if ((rErr as NodeJS.ErrnoException).code === "EEXIST") {
              const rSt = await stat(reclaimLockDir).catch(() => null);
              if (rSt && Date.now() - rSt.mtimeMs > LOCK_STALE_MS) {
                await rm(reclaimLockDir, { recursive: true, force: true }).catch(() => {});
              }
            }
          }
          if (gotReclaim) {
            try {
              if (await isLockReclaimable()) {
                await rm(lockDir, { recursive: true, force: true }).catch(() => {});
              }
            } finally {
              await rm(reclaimLockDir, { recursive: true, force: true }).catch(() => {});
            }
            continue;
          }
        }
      } catch {
        continue;
      }
      if (performance.now() >= deadline) {
        throw new Error(`Timed out waiting for store lock: ${lockDir}`);
      }
      await delay(15);
    }
  }

  try {
    return await fn();
  } finally {
    const cur = await readFile(ownerFile, "utf8").catch(() => "");
    if (cur === myOwner) {
      await rm(lockDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
