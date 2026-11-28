import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir, writePrivateFileAtomic } from "../crypto/index.ts";
import { isKeepIdentifier, validateKeepHelper } from "./keep-ast.ts";

export interface PersonalLibraryEntry {
  file: string;
  sha256: string;
  updatedAt: string;
}

interface Manifest {
  helpers: Record<string, PersonalLibraryEntry>;
}

export class PersonalLibraryStore {
  constructor(readonly baseDir = join(homedir(), ".pi", "agent", "codemode", "library")) {}

  private async manifest(): Promise<Manifest> {
    await ensurePrivateDir(this.baseDir);
    let raw: string;
    try {
      raw = await readFile(join(this.baseDir, "manifest.json"), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return { helpers: Object.create(null) };
    }
    const { helpers } = JSON.parse(raw) as Manifest;
    const entries: Manifest["helpers"] = Object.create(null);
    for (const [name, entry] of Object.entries(helpers)) {
      if (!isKeepIdentifier(name) || entry.file !== `${name}.js` ||
          !/^[a-f0-9]{64}$/.test(entry.sha256) || typeof entry.updatedAt !== "string") {
        throw new Error(`Invalid personal helper manifest entry: ${name}`);
      }
      entries[name] = entry;
    }
    return { helpers: entries };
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

  async save(name: string, source: string): Promise<PersonalLibraryEntry> {
    const validated = validateKeepHelper(name, source, new Set());
    if (!validated.ok) throw new Error(validated.error);
    const entry = { file: `${name}.js`, sha256: validated.sha256, updatedAt: new Date().toISOString() };
    const manifest = await this.manifest();
    await writePrivateFileAtomic(join(this.baseDir, entry.file), Buffer.from(validated.canonicalSource));
    manifest.helpers[name] = entry;
    await this.writeManifest(manifest);
    return entry;
  }

  async remove(name: string): Promise<boolean> {
    const manifest = await this.manifest();
    const entry = manifest.helpers[name];
    if (!entry) return false;
    delete manifest.helpers[name];
    await this.writeManifest(manifest);
    await unlink(join(this.baseDir, entry.file)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    return true;
  }

  async loadForVm() {
    const entries = await this.list();
    const loaded = await Promise.all(entries.map(async (entry) => {
      const { name, sha256 } = entry;
      try {
        return { ok: true, name, sha256, source: await this.readSource(name, entry) } as const;
      } catch (err) {
        return { ok: false, track: "personal", name, error: err instanceof Error ? err.message : String(err) } as const;
      }
    }));
    const helpers = loaded.filter((entry) => entry.ok);
    const quarantined = loaded.filter((entry) => !entry.ok);
    const hash = createHash("sha256").update(JSON.stringify(helpers.map(({ name, sha256 }) => [name, sha256]))).digest("hex");
    return { helpers, hash, quarantined };
  }

  async computeManifestHash(): Promise<string> {
    const loaded = await this.loadForVm();
    if (loaded.quarantined.length > 0) throw new Error(loaded.quarantined[0]!.error);
    return loaded.hash;
  }
}
