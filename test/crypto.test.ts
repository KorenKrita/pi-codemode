import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EnvelopeError,
  KeyStoreUnavailableError,
  createSystemKeyStore,
  openEncryptedGzip,
  sealEncryptedGzip,
  writePrivateFileAtomic,
} from "../src/crypto/index.ts";

describe("DP2 src/crypto: AES-256-GCM + gzip(1) envelope", () => {
  test("roundtrips payloads including 64 MiB full Buffer.equals check", () => {
    const key = randomBytes(32);
    const small = Buffer.from("hello pi-codemode encrypted vault", "utf8");
    const sealedSmall = sealEncryptedGzip(small, key, "session-1:nonce-a");
    expect(openEncryptedGzip(sealedSmall, key, "session-1:nonce-a").equals(small)).toBe(true);

    // 64 MiB full byte-exact regression check (SPEC §7.2.8)
    const big = Buffer.alloc(64 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4096) {
      big.writeUInt32LE(i, i);
    }
    const sealedBig = sealEncryptedGzip(big, key, "snap-64m");
    const openedBig = openEncryptedGzip(sealedBig, key, "snap-64m");
    expect(openedBig.equals(big)).toBe(true);
  });

  test("rejects wrong key, mismatched AAD, tampered ciphertext, and truncated header", () => {
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const sealed = sealEncryptedGzip(Buffer.from("secret payload"), key1, "aad-1");

    expect(() => openEncryptedGzip(sealed, key2, "aad-1")).toThrow(EnvelopeError);
    expect(() => openEncryptedGzip(sealed, key1, "aad-2")).toThrow(EnvelopeError);

    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    expect(() => openEncryptedGzip(tampered, key1, "aad-1")).toThrow(EnvelopeError);

    expect(() => openEncryptedGzip(sealed.subarray(0, 10), key1, "aad-1")).toThrow(EnvelopeError);
  });

  test("enforces 0700 dir and 0600 atomic private file permissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-cm-crypto-"));
    try {
      const privateDir = join(root, "vault");
      const filePath = join(privateDir, "item.enc");
      const payload = Buffer.from([1, 2, 3, 4]);
      await writePrivateFileAtomic(filePath, payload);

      const readBack = await readFile(filePath);
      expect(readBack.equals(payload)).toBe(true);

      if (process.platform !== "win32") {
        const dirMode = (await stat(privateDir)).mode & 0o777;
        const fileMode = (await stat(filePath)).mode & 0o777;
        expect(dirMode).toBe(0o700);
        expect(fileMode).toBe(0o600);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports only safe Keychain failure categories", async () => {
    const synthetic = "synthetic-command-argument";
    for (const action of ["add", "find", "delete"] as const) {
      const calls: string[] = [];
      let mockedCommand = "";
      const store = createSystemKeyStore({ platform: "darwin", service: synthetic, account: synthetic }, async ([command, ...args]) => {
        calls.push(command!);
        if (action === "add" && command === "find-generic-password") throw { code: 44 };
        if (command === "add-generic-password") expect(args.at(-1)).toMatch(/^[0-9a-f]{64}$/);
        mockedCommand = [command, ...args].join(" ");
        throw Object.assign(new Error(`command failed: ${mockedCommand}`), {
          code: 1, stdout: synthetic, stderr: synthetic, cmd: mockedCommand,
        });
      });
      const error = await (action === "delete" ? store.deleteKey() : store.getOrCreateKey()).catch((err: unknown) => err);
      expect(calls).toEqual(action === "add" ? ["find-generic-password", "add-generic-password"] : [`${action}-generic-password`]);
      expect(error).toBeInstanceOf(KeyStoreUnavailableError);
      expect(String(error)).toContain("command failed");
      expect(String(error)).not.toContain(synthetic);
      expect(String(error)).not.toContain(mockedCommand);
      expect((error as Error).cause).toBeUndefined();
    }
  });

  test("fails closed without plaintext fallback on unsupported platforms", async () => {
    const winStore = createSystemKeyStore({ platform: "win32" });
    expect(winStore.available).toBe(false);
    await expect(winStore.getOrCreateKey()).rejects.toThrow(KeyStoreUnavailableError);

    const linuxStore = createSystemKeyStore({ platform: "linux" });
    expect(linuxStore.available).toBe(false);
    await expect(linuxStore.getOrCreateKey()).rejects.toThrow(KeyStoreUnavailableError);
  });
});
