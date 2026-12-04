import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { hostname } from "node:os";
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

const LOCK_FOREIGN_HOST_STALE_MS = 5 * 60 * 1000;
const LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
const HOST_TAG = createHash("sha256").update(hostname()).digest("hex").slice(0, 8);
const CHOOSING_SUFFIX_RE = /^c-(\d+)-([0-9a-f]{8})-(\d+)-([0-9a-f]+)$/;
const TICKET_SUFFIX_RE = /^t-(\d{16})-(\d+)-([0-9a-f]{8})-(\d+)-([0-9a-f]+)$/;

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

interface ParsedBakeryEntry {
  kind: "choosing" | "ticket";
  name: string;
  suffix: string;
  seq: number;
  pid: number;
  hostTag: string;
  at: number;
}

function parseBakeryEntry(name: string, prefix: string): ParsedBakeryEntry | null {
  if (!name.startsWith(prefix)) return null;
  const suffix = name.slice(prefix.length);
  const tm = TICKET_SUFFIX_RE.exec(suffix);
  if (tm) {
    return {
      kind: "ticket",
      name,
      suffix,
      seq: Number(tm[1]),
      pid: Number(tm[2]),
      hostTag: tm[3]!,
      at: Number(tm[4]),
    };
  }
  const cm = CHOOSING_SUFFIX_RE.exec(suffix);
  if (cm) {
    return {
      kind: "choosing",
      name,
      suffix,
      seq: 0,
      pid: Number(cm[1]),
      hostTag: cm[2]!,
      at: Number(cm[3]),
    };
  }
  return null;
}

function isEntryDead(entry: ParsedBakeryEntry): boolean {
  if (entry.hostTag === HOST_TAG) {
    // Never preempt a live local PID regardless of lock age.
    return isPidDead(entry.pid);
  }
  return Date.now() - entry.at > LOCK_FOREIGN_HOST_STALE_MS;
}

async function createMarkerFile(dirPath: string, fileName: string): Promise<string> {
  const fullPath = join(dirPath, fileName);
  const handle = await open(fullPath, "wx", 0o600);
  await handle.close();
  return fullPath;
}

/**
 * Serializes store mutations across concurrent processes (and concurrent async callers
 * in the same process) sharing `dirPath` using a two-pass filesystem Lamport Bakery.
 *
 * Each contender creates only uniquely named `${lockName}.c-*` / `${lockName}.t-*` marker
 * files directly inside `dirPath` (no lock subdirectory to create/rmdir, avoiding directory
 * lifecycle races and leaving zero stray entries once all contenders exit). Dead-PID cleanup
 * unlinks only the dead owner's unique filename, and the two-pass `readdir()` scan preserves
 * mutual exclusion even on non-atomic directory iterators.
 */
export async function withCrossProcessDirLock<T>(
  dirPath: string,
  fn: () => Promise<T>,
  opts: { lockName?: string; timeoutMs?: number } = {},
): Promise<T> {
  await ensurePrivateDir(dirPath);
  const lockName = opts.lockName ?? ".store.lock";
  const prefix = `${lockName}.`;

  const token = randomBytes(12).toString("hex");
  const at = Date.now();
  const choosingName = `${prefix}c-${process.pid}-${HOST_TAG}-${at}-${token}`;
  let choosingPath: string | null = null;
  let ticketPath: string | null = null;
  let ticketName = "";
  const deadline = performance.now() + (opts.timeoutMs ?? LOCK_ACQUIRE_TIMEOUT_MS);

  try {
    // Step 1: Publish choosing marker before scanning max ticket number.
    choosingPath = await createMarkerFile(dirPath, choosingName);

    // Step 2: Pick strictly higher ticket number than all currently visible tickets.
    const initialEntries = await readdir(dirPath);
    let maxSeq = 0;
    for (const name of initialEntries) {
      const parsed = parseBakeryEntry(name, prefix);
      if (parsed?.kind === "ticket" && parsed.seq > maxSeq) {
        maxSeq = parsed.seq;
      }
    }
    const seqStr = String(maxSeq + 1).padStart(16, "0");
    ticketName = `${prefix}t-${seqStr}-${process.pid}-${HOST_TAG}-${at}-${token}`;

    // Step 3: Publish ticket BEFORE removing choosing marker so at least one marker is always present.
    ticketPath = await createMarkerFile(dirPath, ticketName);
    await unlink(choosingPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    choosingPath = null;

    // Step 4: Two-pass Bakery wait. A contender enters only after two consecutive scans
    // observe zero live choosing markers and zero live tickets ordered before `ticketName`.
    const sweepDeadEntries = async (checkBlocking: boolean): Promise<boolean> => {
      const names = await readdir(dirPath);
      let blocked = false;
      for (const name of names) {
        if (name === ticketName) continue;
        const parsed = parseBakeryEntry(name, prefix);
        if (!parsed) continue;
        if (isEntryDead(parsed)) {
          await unlink(join(dirPath, parsed.name)).catch(() => {});
          continue;
        }
        if (checkBlocking && (parsed.kind === "choosing" || (parsed.kind === "ticket" && parsed.name < ticketName))) {
          blocked = true;
        }
      }
      return !blocked;
    };

    for (;;) {
      if ((await sweepDeadEntries(true)) && (await sweepDeadEntries(true))) {
        break;
      }
      if (performance.now() >= deadline) {
        throw new Error(`Timed out waiting for store lock: ${join(dirPath, lockName)}`);
      }
      await delay(15);
    }

    return await fn();
  } finally {
    if (choosingPath) {
      await unlink(choosingPath).catch(() => {});
    }
    if (ticketPath) {
      await unlink(ticketPath).catch(() => {});
    }
    // Sweep any dead markers (including crashed tail-queued contenders) so dirPath returns cleanly empty of lock files.
    await readdir(dirPath)
      .then((names) =>
        Promise.all(
          names.map((name) => {
            const parsed = parseBakeryEntry(name, prefix);
            return parsed && isEntryDead(parsed) ? unlink(join(dirPath, name)).catch(() => {}) : Promise.resolve();
          }),
        ),
      )
      .catch(() => {});
  }
}
