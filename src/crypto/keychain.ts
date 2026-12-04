import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
type KeychainCommand = (args: string[]) => Promise<{ stdout: string }>;
const runSecurity: KeychainCommand = (args) => execFileAsync("/usr/bin/security", args, { timeout: 10_000, windowsHide: true });

export class KeyStoreUnavailableError extends Error {
  readonly platform: NodeJS.Platform;

  constructor(message: string, platform: NodeJS.Platform) {
    super(message);
    this.name = "KeyStoreUnavailableError";
    this.platform = platform;
  }
}

export interface KeyStore {
  readonly backendName: string;
  readonly available: boolean;
  getOrCreateKey(): Promise<Buffer>;
  deleteKey(): Promise<void>;
  invalidateCache?(): void;
}

export interface KeyStoreOptions {
  service?: string;
  account?: string;
  platform?: NodeJS.Platform;
}

const DEFAULT_SERVICE = "pi-codemode-vault";
const DEFAULT_ACCOUNT = "master-aes-256-gcm-v1";
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;

function keychainFailure(err: unknown): string {
  const { code, killed } = (err ?? {}) as { code?: unknown; killed?: boolean };
  if (code === "ENOENT") return "utility unavailable";
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  if (killed) return "command interrupted";
  return "command failed";
}

class MacOsKeychainStore implements KeyStore {
  readonly backendName = "macos-keychain";
  readonly available = true;
  private readonly service: string;
  private readonly account: string;
  private cachedKey: Buffer | null = null;
  private inflightKey: Promise<Buffer> | null = null;
  private cacheEpoch = 0;

  constructor(service: string, account: string, private readonly run: KeychainCommand) {
    this.service = service;
    this.account = account;
  }

  invalidateCache(): void {
    this.cacheEpoch++;
    this.cachedKey = null;
    this.inflightKey = null;
  }

  async getOrCreateKey(): Promise<Buffer> {
    if (this.cachedKey) return Buffer.from(this.cachedKey);
    if (this.inflightKey) return Buffer.from(await this.inflightKey);
    const epoch = this.cacheEpoch;
    const req = this.fetchOrCreateKey();
    this.inflightKey = req;
    try {
      const resolved = await req;
      if (this.cacheEpoch === epoch) {
        this.cachedKey = Buffer.from(resolved);
      }
      return Buffer.from(resolved);
    } finally {
      if (this.inflightKey === req) this.inflightKey = null;
    }
  }

  private async fetchOrCreateKey(): Promise<Buffer> {
    const existing = await this.findKey();
    if (existing) return existing;

    const freshKey = randomBytes(32);
    const hex = freshKey.toString("hex");
    try {
      // Create-only (no -U): a concurrent Pi process creating the key first must win rather than be overwritten.
      await this.run(["add-generic-password", "-s", this.service, "-a", this.account, "-w", hex]);
    } catch (err) {
      const e = err as { code?: unknown; stderr?: string };
      // exit code 45 = errSecDuplicateItem -> another process created the key first; adopt its key.
      if (e.code === 45 || (typeof e.stderr === "string" && /already exists/i.test(e.stderr))) {
        const winner = await this.findKey();
        if (winner) return winner;
      }
      throw new KeyStoreUnavailableError(`macOS Keychain could not store key (${keychainFailure(err)})`, "darwin");
    }

    const verified = await this.findKey();
    if (!verified || !verified.equals(freshKey)) {
      throw new KeyStoreUnavailableError(
        "macOS Keychain verification readback failed",
        "darwin",
      );
    }
    return verified;
  }

  async deleteKey(): Promise<void> {
    this.invalidateCache();
    try {
      await this.run(["delete-generic-password", "-s", this.service, "-a", this.account]);
    } catch (err) {
      const e = err as { code?: unknown; stderr?: string };
      // exit code 44 = errSecItemNotFound -> idempotent delete.
      if (e.code === 44 || (typeof e.stderr === "string" && e.stderr.includes("could not be found"))) {
        return;
      }
      throw new KeyStoreUnavailableError(`macOS Keychain could not delete key (${keychainFailure(err)})`, "darwin");
    } finally {
      this.invalidateCache();
    }
  }

  private async findKey(): Promise<Buffer | null> {
    try {
      const { stdout } = await this.run(["find-generic-password", "-s", this.service, "-a", this.account, "-w"]);
      const trimmed = stdout.trim();
      if (!HEX_KEY_RE.test(trimmed)) {
        throw new KeyStoreUnavailableError(
          "macOS Keychain entry is corrupted (expected 64 hex chars)",
          "darwin",
        );
      }
      return Buffer.from(trimmed, "hex");
    } catch (err) {
      if (err instanceof KeyStoreUnavailableError) throw err;
      const e = err as { code?: unknown; stderr?: string };
      if (e.code === 44 || (typeof e.stderr === "string" && e.stderr.includes("could not be found"))) {
        return null;
      }
      throw new KeyStoreUnavailableError(`macOS Keychain could not read key (${keychainFailure(err)})`, "darwin");
    }
  }
}

class UnsupportedKeyStore implements KeyStore {
  readonly backendName = "unsupported";
  readonly available = false;
  private readonly platform: NodeJS.Platform;

  constructor(platform: NodeJS.Platform) {
    this.platform = platform;
  }

  async getOrCreateKey(): Promise<Buffer> {
    throw new KeyStoreUnavailableError(
      `Encrypted persistence requires a validated OS key store; platform "${this.platform}" is not supported (refusing plaintext fallback).`,
      this.platform,
    );
  }

  async deleteKey(): Promise<void> {
    throw new KeyStoreUnavailableError(
      `Encrypted persistence key store is not supported on platform "${this.platform}".`,
      this.platform,
    );
  }
}

export function createSystemKeyStore(options: KeyStoreOptions = {}, run: KeychainCommand = runSecurity): KeyStore {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return new MacOsKeychainStore(
      options.service ?? DEFAULT_SERVICE,
      options.account ?? DEFAULT_ACCOUNT,
      run,
    );
  }
  return new UnsupportedKeyStore(platform);
}
