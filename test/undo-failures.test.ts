import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UndoStore } from "../src/files/undo.ts";
import { ABSENT_PREIMAGE, computeContentHash, writeIfLocal } from "../src/files/write-if.ts";

const keyStore = {
  available: true,
  backendName: "test",
  async getOrCreateKey() { return Buffer.alloc(32, 7); },
  async deleteKey() {},
};
const before = Buffer.from("before");
const after = Buffer.from("after");
const preHash = computeContentHash(before);
const postHash = computeContentHash(after);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-cm-undo-failure-"));
  const directory = join(root, "undo");
  const filePath = join(root, "file");
  const options = { storageMode: "encrypted-disk", directory, keyStore } as const;
  return { directory, filePath, options, store: new UndoStore(options) };
}

test("reports that disk changed when history retirement fails after undo", async () => {
  for (const bytes of [before, null]) {
    const { directory, filePath, store } = await fixture();
    await writeFile(filePath, after);
    const entry = await store.recordMutation({ branchId: "main", filePath, preHash, postHash, preBytes: before });
    const record = join(directory, `${entry.id}.undo`);
    await unlink(record);
    await mkdir(record);

    const err = await writeIfLocal({
      filePath, bytes, expectedHash: postHash,
      afterCommit: () => store.commitUndo([entry.id]),
    }).catch((err: unknown) => err);
    if (bytes === null) await expect(readFile(filePath)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(filePath)).toEqual(before);
    expect(err).toMatchObject({ code: "POST_COMMIT_FAILED" });
    expect(String(err)).toMatch(/Disk changed.*before retrying/);
    expect(String(err)).not.toContain(record);
  }
});
