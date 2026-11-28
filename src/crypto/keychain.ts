import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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
}

export interface KeyStoreOptions {
  service?: string;
  account?: string;
  platform?: NodeJS.Platform;
}

const DEFAULT_SERVICE = "pi-codemode-vault";
const DEFAULT_ACCOUNT = "master-aes-256-gcm-v1";
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;

class MacOsKeychainStore implements KeyStore {
  readonly backendName = "macos-keychain";
  readonly available = true;
  private readonly service: string;
  private readonly account: string;

  constructor(service: string, account: string) {
    this.service = service;
    this.account = account;
  }

  async getOrCreateKey(): Promise<Buffer> {
    const existing = await this.findKey();
    if (existing) return existing;

    const freshKey = randomBytes(32);
    const hex = freshKey.toString("hex");
    try {
      await execFileAsync(
        "/usr/bin/security",
        ["add-generic-password", "-U", "-s", this.service, "-a", this.account, "-w", hex],
        { timeout: 10_000, windowsHide: true },
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new KeyStoreUnavailableError(
        `macOS Keychain refused to store key for service "${this.service}": ${detail}`,
        "darwin",
      );
    }

    const verified = await this.findKey();
    if (!verified || !verified.equals(freshKey)) {
      throw new KeyStoreUnavailableError(
        `macOS Keychain verification readback failed for service "${this.service}"`,
        "darwin",
      );
    }
    return verified;
  }

  async deleteKey(): Promise<void> {
    try {
      await execFileAsync(
        "/usr/bin/security",
        ["delete-generic-password", "-s", this.service, "-a", this.account],
        { timeout: 10_000, windowsHide: true },
      );
    } catch (err) {
      const e = err as { code?: unknown; stderr?: string };
      // exit code 44 = errSecItemNotFound -> idempotent delete.
      if (e.code === 44 || (typeof e.stderr === "string" && e.stderr.includes("could not be found"))) {
        return;
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new KeyStoreUnavailableError(
        `macOS Keychain failed to delete key for service "${this.service}": ${detail}`,
        "darwin",
      );
    }
  }

  private async findKey(): Promise<Buffer | null> {
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/security",
        ["find-generic-password", "-s", this.service, "-a", this.account, "-w"],
        { timeout: 10_000, windowsHide: true },
      );
      const trimmed = stdout.trim();
      if (!HEX_KEY_RE.test(trimmed)) {
        throw new KeyStoreUnavailableError(
          `macOS Keychain entry for "${this.service}" is corrupted (expected 64 hex chars)`,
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
      const detail = err instanceof Error ? err.message : String(err);
      throw new KeyStoreUnavailableError(
        `macOS Keychain is locked or unavailable for service "${this.service}": ${detail}`,
        "darwin",
      );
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

export function createSystemKeyStore(options: KeyStoreOptions = {}): KeyStore {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return new MacOsKeychainStore(
      options.service ?? DEFAULT_SERVICE,
      options.account ?? DEFAULT_ACCOUNT,
    );
  }
  return new UnsupportedKeyStore(platform);
}
