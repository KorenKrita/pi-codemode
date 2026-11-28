import { createHash } from "node:crypto";
import { lstat, open, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir, writePrivateFileAtomic } from "../crypto/index.ts";
import { FileMutationQueue } from "../files/queue.ts";
import { isKeepIdentifier, validateKeepHelper } from "./keep-ast.ts";

export interface PersonalLibraryEntry {
  file: string;
  sha256: string;
  updatedAt: string;
}

interface Manifest {
  helpers: Record<string, PersonalLibraryEntry>;
}

const mutations = new FileMutationQueue();

function sourceStat(path: string) {
  return lstat(path, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
}

export class PersonalLibraryStore {
  constructor(readonly baseDir = join(homedir(), ".pi", "agent", "codemode", "library")) {}

  private async readManifestPartitioned(): Promise<{
    helpers: Manifest["helpers"];
    invalid: Array<{ ok: false; track: "personal"; name: string; error: string }>;
  }> {
    await ensurePrivateDir(this.baseDir);
    let raw: string;
    try {
      raw = await readFile(join(this.baseDir, "manifest.json"), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return { helpers: Object.create(null), invalid: [] };
    }
    const parsed = JSON.parse(raw) as Partial<Manifest>;
    const rawHelpers = parsed?.helpers && typeof parsed.helpers === "object" ? parsed.helpers : {};
    const entries: Manifest["helpers"] = Object.create(null);
    const invalid: Array<{ ok: false; track: "personal"; name: string; error: string }> = [];
    for (const [name, entry] of Object.entries(rawHelpers)) {
      if (
        !isKeepIdentifier(name) ||
        !entry ||
        typeof entry !== "object" ||
        entry.file !== `${name}.js` ||
        !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        typeof entry.updatedAt !== "string"
      ) {
        invalid.push({ ok: false, track: "personal", name, error: `Invalid personal helper manifest entry: ${name}` });
        continue;
      }
      entries[name] = entry;
    }
    return { helpers: entries, invalid };
  }

  private async manifest(): Promise<Manifest> {
    const { helpers, invalid } = await this.readManifestPartitioned();
    if (invalid.length > 0) throw new Error(invalid[0]!.error);
    return { helpers };
  }

  private async writeManifest(manifest: Manifest): Promise<void> {
    await writePrivateFileAtomic(join(this.baseDir, "manifest.json"), Buffer.from(JSON.stringify(manifest)));
  }

  private async readSource(name: string, entry: PersonalLibraryEntry): Promise<string> {
    const source = await readFile(join(this.baseDir, entry.file), "utf8");
    if (createHash("sha256").update(source).digest("hex") !== entry.sha256) {
      throw new Error(`Personal helper source does not match the manifest: ${name}`);
    }
    return source;
  }

  async list(): Promise<Array<PersonalLibraryEntry & { name: string }>> {
    const { helpers } = await this.manifest();
    return Object.keys(helpers).sort().map((name) => ({ name, ...helpers[name]! }));
  }

  async read(name: string): Promise<string | undefined> {
    const entry = (await this.manifest()).helpers[name];
    return entry && this.readSource(name, entry);
  }

  private async assertUnsharedSource(name: string, manifest: Manifest): Promise<void> {
    const source = await sourceStat(join(this.baseDir, `${name}.js`));
    if (!source) return;
    for (const [other, entry] of Object.entries(manifest.helpers)) {
      if (other === name) continue;
      const candidate = await sourceStat(join(this.baseDir, entry.file));
      if (candidate?.dev === source.dev && candidate.ino === source.ino) {
        throw new Error(`Personal helper ${name} shares a source file with ${other}`);
      }
    }
  }

  async save(name: string, source: string): Promise<PersonalLibraryEntry> {
    const validated = validateKeepHelper(name, source, new Set());
    if (!validated.ok) throw new Error(validated.error);
    const entry = { file: `${name}.js`, sha256: validated.sha256, updatedAt: new Date().toISOString() };
    await ensurePrivateDir(this.baseDir);
    return mutations.run(join(this.baseDir, "manifest.json"), async () => {
      const manifest = await this.manifest();
      const path = join(this.baseDir, entry.file);
      await this.assertUnsharedSource(name, manifest);
      const existing = manifest.helpers[name] !== undefined;
      if (existing) {
        await writePrivateFileAtomic(path, Buffer.from(validated.canonicalSource));
      } else {
        // Exclusive creation follows the volume's filename equivalence rules,
        // including concurrent first saves from another Pi process.
        const handle = await open(path, "wx", 0o600).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "EEXIST") throw err;
          throw new Error(`Personal helper ${name} conflicts with an existing source file`);
        });
        try {
          try {
            await handle.writeFile(validated.canonicalSource);
            await handle.sync();
          } finally {
            await handle.close();
          }
        } catch (err) {
          await unlink(path).catch(() => {});
          throw err;
        }
      }
      manifest.helpers[name] = entry;
      try {
        await this.writeManifest(manifest);
      } catch (err) {
        if (!existing) await unlink(path).catch(() => {});
        throw err;
      }
      return entry;
    });
  }

  async remove(name: string): Promise<boolean> {
    await ensurePrivateDir(this.baseDir);
    return mutations.run(join(this.baseDir, "manifest.json"), async () => {
      const manifest = await this.manifest();
      const entry = manifest.helpers[name];
      if (!entry) return false;
      await this.assertUnsharedSource(name, manifest);
      delete manifest.helpers[name];
      await this.writeManifest(manifest);
      await unlink(join(this.baseDir, entry.file)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
      return true;
    });
  }

  async loadForVm() {
    const { helpers: manifestHelpers, invalid } = await this.readManifestPartitioned();
    const entries = Object.keys(manifestHelpers)
      .sort()
      .map((name) => ({ name, ...manifestHelpers[name]! }));
    const loaded = await Promise.all(entries.map(async (entry) => {
      const { name, sha256 } = entry;
      try {
        return { ok: true, name, sha256, source: await this.readSource(name, entry) } as const;
      } catch (err) {
        return { ok: false, track: "personal", name, error: err instanceof Error ? err.message : String(err) } as const;
      }
    }));
    const helpers = loaded.filter((entry) => entry.ok);
    const quarantined = [...invalid, ...loaded.filter((entry) => !entry.ok)];
    const hash = createHash("sha256").update(JSON.stringify(helpers.map(({ name, sha256 }) => [name, sha256]))).digest("hex");
    return { helpers, hash, quarantined };
  }

  async computeManifestHash(): Promise<string> {
    const loaded = await this.loadForVm();
    if (loaded.quarantined.length > 0) throw new Error(loaded.quarantined[0]!.error);
    return loaded.hash;
  }
}
