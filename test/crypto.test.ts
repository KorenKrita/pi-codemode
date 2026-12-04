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

  test("deepsec: Keychain getOrCreateKey uses create-only add (no -U) and adopts winner on errSecDuplicateItem", async () => {
    const winningKey = randomBytes(32);
    const winningHex = winningKey.toString("hex");
    const seenArgs: string[][] = [];
    let findCalls = 0;
    const store = createSystemKeyStore({ platform: "darwin", service: "svc", account: "acct" }, async (args) => {
      seenArgs.push(args);
      if (args[0] === "find-generic-password") {
        findCalls++;
        if (findCalls === 1) throw { code: 44, stderr: "The specified item could not be found in the keychain." };
        return { stdout: `${winningHex}\n` };
      }
      if (args[0] === "add-generic-password") {
        expect(args).not.toContain("-U");
        throw { code: 45, stderr: "The specified item already exists in the keychain." };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const adopted = await store.getOrCreateKey();
    expect(adopted.equals(winningKey)).toBe(true);
    expect(seenArgs.map((a) => a[0])).toEqual([
      "find-generic-password",
      "add-generic-password",
      "find-generic-password",
    ]);
  });

  test("deepsec: withCrossProcessDirLock serializes concurrent access and reclaims dead-PID markers without races", async () => {
    const { readdir, writeFile } = await import("node:fs/promises");
    const { createHash } = await import("node:crypto");
    const { hostname } = await import("node:os");
    const { withCrossProcessDirLock } = await import("../src/crypto/index.ts");
    const hostTag = createHash("sha256").update(hostname()).digest("hex").slice(0, 8);
    const root = await mkdtemp(join(tmpdir(), "pi-cm-lock-"));
    try {
      // Dead-PID choosing + ticket markers left behind by crashed processes
      await writeFile(join(root, `.store.lock.c-999999991-${hostTag}-${Date.now() - 60_000}-dead01`), "");
      await writeFile(join(root, `.store.lock.t-0000000000000001-999999991-${hostTag}-${Date.now() - 60_000}-dead02`), "");
      const order: string[] = [];
      await Promise.all([
        withCrossProcessDirLock(root, async () => {
          order.push("a-start");
          await new Promise((r) => setTimeout(r, 35));
          order.push("a-end");
        }),
        withCrossProcessDirLock(root, async () => {
          order.push("b-start");
          await new Promise((r) => setTimeout(r, 15));
          order.push("b-end");
        }),
      ]);
      expect(order[0]!.slice(0, 1)).toBe(order[1]!.slice(0, 1));
      expect(order[2]!.slice(0, 1)).toBe(order[3]!.slice(0, 1));
      expect(await readdir(root)).toEqual([]);

      // Live local PID with an old timestamp (> 120s) must NEVER be preempted
      const liveMarker = join(root, `.store.lock.t-0000000000000001-${process.pid}-${hostTag}-${Date.now() - 120_000}-cafe01`);
      await writeFile(liveMarker, "");
      await expect(
        withCrossProcessDirLock(root, async () => "should-not-enter", { timeoutMs: 80 }),
      ).rejects.toThrow(/Timed out waiting for store lock/);
      await rm(liveMarker, { force: true });

      // 8 concurrent waiters racing to reclaim dead-PID choosing + ticket markers across 10 rounds must maintain maxInside === 1
      for (let round = 0; round < 10; round++) {
        await writeFile(join(root, `.store.lock.c-999999991-${hostTag}-${Date.now() - 60_000}-dc${round.toString(16)}`), "");
        await writeFile(join(root, `.store.lock.t-0000000000000001-999999991-${hostTag}-${Date.now() - 60_000}-da${round.toString(16)}`), "");
        let inside = 0;
        let maxInside = 0;
        await Promise.all(
          Array.from({ length: 8 }, () =>
            withCrossProcessDirLock(root, async () => {
              inside++;
              if (inside > maxInside) maxInside = inside;
              await new Promise((r) => setTimeout(r, 8));
              inside--;
            }),
          ),
        );
        expect(maxInside).toBe(1);
        expect(await readdir(root)).toEqual([]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("caches Keychain key with defensive copy, coalesces concurrent reads, and invalidates on deleteKey/invalidateCache", async () => {
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    let currentHex = key1.toString("hex");
    let findCount = 0;
    const store = createSystemKeyStore({ platform: "darwin", service: "svc-cache", account: "acct-cache" }, async (args) => {
      if (args[0] === "find-generic-password") {
        findCount++;
        await new Promise((r) => setTimeout(r, 10));
        return { stdout: `${currentHex}\n` };
      }
      if (args[0] === "delete-generic-password") {
        currentHex = key2.toString("hex");
        return { stdout: "" };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const [a, b] = await Promise.all([store.getOrCreateKey(), store.getOrCreateKey()]);
    expect(findCount).toBe(1);
    expect(a.equals(key1)).toBe(true);
    expect(b.equals(key1)).toBe(true);

    // Mutating returned buffer must not corrupt cached key
    a.fill(0);
    const c = await store.getOrCreateKey();
    expect(findCount).toBe(1);
    expect(c.equals(key1)).toBe(true);

    // invalidateCache forces fresh lookup
    store.invalidateCache?.();
    const d = await store.getOrCreateKey();
    expect(findCount).toBe(2);
    expect(d.equals(key1)).toBe(true);

    // deleteKey invalidates cache and picks up rotated key
    await store.deleteKey();
    const e = await store.getOrCreateKey();
    expect(findCount).toBe(3);
    expect(e.equals(key2)).toBe(true);
  });

  test("A1 regression: in-flight getOrCreateKey across deleteKey/invalidateCache does not poison new epoch", async () => {
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let findCalls = 0;
    let currentHex = key1.toString("hex");
    const store = createSystemKeyStore({ platform: "darwin", service: "svc-epoch", account: "acct-epoch" }, async (args) => {
      if (args[0] === "find-generic-password") {
        findCalls++;
        if (findCalls === 1) {
          const snap = currentHex;
          await firstGate;
          return { stdout: `${snap}\n` };
        }
        return { stdout: `${currentHex}\n` };
      }
      if (args[0] === "delete-generic-password") {
        currentHex = key2.toString("hex");
        return { stdout: "" };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const pOld = store.getOrCreateKey();
    await store.deleteKey();
    const pNew = store.getOrCreateKey();
    releaseFirst();
    const [oldKey, newKey, hotKey] = await Promise.all([pOld, pNew, store.getOrCreateKey()]);
    expect(oldKey.equals(key1)).toBe(true);
    expect(newKey.equals(key2)).toBe(true);
    expect(hotKey.equals(key2)).toBe(true);
    expect(findCalls).toBe(2);
  });
});
