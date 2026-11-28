import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtempDisposable, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as crypto from "../src/crypto/index.ts";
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

const fixtures: Array<Awaited<ReturnType<typeof mkdtempDisposable>>> = [];
afterEach(async () => {
  for (const root of fixtures.splice(0)) await root.remove();
});

async function fixture() {
  const temp = await mkdtempDisposable(join(tmpdir(), "pi-cm-undo-failure-"));
  fixtures.push(temp);
  const root = temp.path;
  const directory = join(root, "undo");
  const filePath = join(root, "file");
  const options = { storageMode: "encrypted-disk", directory, keyStore } as const;
  return { directory, filePath, options, store: new UndoStore(options) };
}

function trackedWrite(store: UndoStore, filePath: string, bytes = after, expectedHash = preHash) {
  return writeIfLocal({
    filePath, bytes, expectedHash,
    aroundCommit: (result, commit) => store.recordMutationAround({ ...result, branchId: "main", filePath }, commit),
  });
}

test("does not publish the target when undo-record preparation fails after the readiness check", async () => {
  const { directory, filePath, store } = await fixture();
  await mkdir(directory);
  await writeFile(filePath, before);
  const failure = new Error("synthetic history persistence failure");
  const persist = spyOn(crypto, "writePrivateFileAtomic").mockRejectedValue(failure);
  try {
    const err = await trackedWrite(store, filePath).catch((err: unknown) => err);
    expect(await readFile(filePath)).toEqual(before);
    expect(err).toBe(failure);
    expect(persist).toHaveBeenCalledTimes(1);
  } finally {
    persist.mockRestore();
  }
});

test("does not publish the target when encrypted FIFO eviction fails", async () => {
  const { directory, filePath, store } = await fixture();
  await writeFile(filePath, before);
  const entries = await Promise.all(Array.from({ length: 100 }, () => store.recordMutation({
    branchId: "main", filePath, preBytes: null, preHash: ABSENT_PREIMAGE, postHash,
  })));
  const oldest = join(directory, `${entries[0]!.id}.undo`);
  await unlink(oldest);
  await mkdir(oldest);

  const err = await trackedWrite(store, filePath).catch((err: unknown) => err);
  expect(await readFile(filePath)).toEqual(before);
  expect(err).toBeInstanceOf(Error);
  expect(err).not.toMatchObject({ code: "POST_COMMIT_FAILED" });
  expect(await store.list()).toEqual(entries);
  expect((await readdir(directory)).sort()).toEqual(entries.map(({ id }) => `${id}.undo`).sort());
});

test("does not publish a pending undo record when a late hash check rejects the mutation", async () => {
  const { directory, filePath, store } = await fixture();
  const external = Buffer.from("external mutation");
  await writeFile(filePath, before);
  const writePrivateFileAtomic = crypto.writePrivateFileAtomic;
  const persist = spyOn(crypto, "writePrivateFileAtomic").mockImplementation(async (path, bytes) => {
    await writePrivateFileAtomic(path, bytes);
    await writeFile(filePath, external);
  });
  try {
    await expect(trackedWrite(store, filePath)).rejects.toMatchObject({ code: "HASH_MISMATCH" });
    expect(await readFile(filePath)).toEqual(external);
    expect(await store.list()).toEqual([]);
    expect(await readdir(directory)).toEqual([]);
  } finally {
    persist.mockRestore();
  }
});

test("records ordinary mutations and permits undo in memory and encrypted modes", async () => {
  const { filePath, store: encrypted, options } = await fixture();
  for (const store of [new UndoStore(), encrypted]) {
    await writeFile(filePath, before);
    expect(await trackedWrite(store, filePath)).toMatchObject({ postHash });
    const history = store === encrypted ? new UndoStore(options) : store;
    const request = { sessionId: "session", branchId: "main", filePath };
    const token = await history.prepareUndo({ ...request, steps: 1, currentHash: postHash });
    expect(history.consumeUndoToken({ ...request, token }).targetBytes).toEqual(before);
  }
});

test("purges unreadable and pending encrypted records without opening the Keychain", async () => {
  const { directory, filePath, options, store } = await fixture();
  const { id } = await store.recordMutation({ branchId: "main", filePath, preHash, postHash, preBytes: before });
  const record = join(directory, `${id}.undo`);
  await writeFile(`${record}.pending`, await readFile(record));
  await writeFile(join(directory, "unrelated"), "keep");
  const wrongKey = { ...keyStore, async getOrCreateKey() { return Buffer.alloc(32, 9); } };
  const unreadable = new UndoStore({ ...options, keyStore: wrongKey });
  expect(await unreadable.list()).toEqual([]);
  await expect(unreadable.purge("main")).rejects.toThrow(/unknown branch ownership/);
  expect(await readFile(record)).toEqual(await readFile(`${record}.pending`));
  const getOrCreateKey = () => Promise.reject(new Error("must not open mock Keychain"));
  const unavailable = new UndoStore({ ...options, keyStore: { ...keyStore, getOrCreateKey } });
  await unavailable.purge();
  expect(await readdir(directory)).toEqual(["unrelated"]);
  expect(await new UndoStore(options).list()).toEqual([]);
});

test("rejects an incomplete purge even when only unloaded records remain", async () => {
  const { directory, filePath, options, store } = await fixture();
  const { id } = await store.recordMutation({ branchId: "main", filePath, preHash, postHash, preBytes: before });
  const record = join(directory, `${id}.undo`);
  await unlink(record);
  await mkdir(record);
  const reopened = new UndoStore(options);
  expect(await reopened.list()).toEqual([]);
  await expect(reopened.purge()).rejects.toThrow(/incomplete/);
  expect(await readdir(directory)).toEqual([`${id}.undo`]);
});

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
