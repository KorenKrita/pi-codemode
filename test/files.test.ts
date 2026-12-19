import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, readdir, realpath, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KeyStore } from "../src/crypto/index.ts";
import {
  ABSENT_PREIMAGE,
  FileMutationQueue,
  UndoStore,
  applyEdits, classifyFileToolErrorCode,
  computeContentHash,
  modify,
  readLocalFileWithHash,
  resolveCanonicalQueueKey,
  writeIfLocal,
} from "../src/files/index.ts";

async function cleanDir(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await cleanDir(path);
    else await unlink(path);
  }
  await rmdir(dir);
}

async function withFixture(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "codemode-files-"));
  try {
    await fn(dir);
  } finally {
    await cleanDir(dir);
  }
}

const b = (text: string) => Buffer.from(text);
const hash = (text: string) => computeContentHash(b(text));

const mockKeyStore: KeyStore = {
  backendName: "test-memory",
  available: true,
  async getOrCreateKey() { return Buffer.alloc(32, 0x42); },
  async deleteKey() {},
};

describe("conditional local writes", () => {
  test("shares canonical keys through symlinks and volume-specific case aliases before and after creation", () => withFixture(async (dir) => {
    const real = join(dir, "Real");
    const alias = join(dir, "link");
    await mkdir(real);
    await symlink(real, alias, "junction");
    const insensitive = await stat(join(dir, "REAL")).then(() => true, () => false);
    const first = join(real, "new.txt");
    const second = join(alias, insensitive ? "NEW.txt" : "new.txt");
    const beforeKey = await resolveCanonicalQueueKey(first);
    expect(await resolveCanonicalQueueKey(second)).toBe(beforeKey);
    if (insensitive) {
      expect(await resolveCanonicalQueueKey(join(real, "CAFÉ", "new.txt")))
        .toBe(await resolveCanonicalQueueKey(join(alias, "cafe\u0301", "NEW.txt")));
    } else {
      expect(await resolveCanonicalQueueKey(join(alias, "NEW.txt"))).not.toBe(beforeKey);
    }
    const queue = new FileMutationQueue();
    const writes = await Promise.allSettled([first, second].map((filePath, i) =>
      writeIfLocal({ filePath, bytes: b(`writer ${i}`), expectedHash: ABSENT_PREIMAGE, queue })));
    expect(writes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(writes.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "ALREADY_EXISTS" } });
    expect(await resolveCanonicalQueueKey(second)).toBe(beforeKey);
    expect(await readdir(real)).toHaveLength(1);
  }));

  test("kernel rejects competing exclusive creates even across independent queues", () => withFixture(async (dir) => {
    const filePath = join(dir, "nested", "value");
    const writes = await Promise.allSettled(["one", "two"].map((text) =>
      writeIfLocal({ filePath, expectedHash: ABSENT_PREIMAGE, bytes: b(text), queue: new FileMutationQueue() })));
    const winner = writes.findIndex(({ status }) => status === "fulfilled");
    expect(winner).not.toBe(-1);
    expect(writes[1 - winner]).toMatchObject({ status: "rejected", reason: { code: "ALREADY_EXISTS" } });
    expect(await readFile(filePath, "utf8")).toBe(["one", "two"][winner]!);
    expect(await readdir(join(dir, "nested"))).toEqual(["value"]);
  }));

  test("serializes callbacks and releases the queue after failure", () => withFixture(async (dir) => {
    const queue = new FileMutationQueue();
    const filePath = join(dir, "value");
    const start = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    const first = queue.run(filePath, async () => {
      calls.push("first");
      start.resolve();
      await release.promise;
      calls.push("released");
      throw new Error("expected failure");
    });
    const failure = first.catch((err: unknown) => err);
    await start.promise;
    const second = queue.run(filePath, async () => calls.push("second"));
    release.resolve();
    const [error] = await Promise.all([failure, second]);
    expect(error).toEqual(new Error("expected failure"));
    expect(calls).toEqual(["first", "released", "second"]);
  }));

  test("checks inside the parent turn and overwrites atomically while preserving mode and symlinks", () => withFixture(async (dir) => {
    const original = join(dir, "original");
    const alias = join(dir, "link");
    await writeFile(original, "initial", { mode: 0o751 });
    const mode = (await stat(original)).mode;
    await symlink(original, alias, "file");
    let calls = 0;
    const parentQueueAdapter = async <T>(path: string, fn: () => Promise<T>): Promise<T> => {
      calls++;
      expect(path).toBe(await realpath(original));
      if (calls === 1) await writeFile(path, "native");
      return fn();
    };
    const opts = { filePath: alias, bytes: b("result"), parentQueueAdapter };
    await expect(writeIfLocal({ ...opts, expectedHash: hash("initial") })).rejects.toMatchObject({ code: "HASH_MISMATCH" });
    expect(await writeIfLocal({ ...opts, expectedHash: hash("native") })).toEqual({
      preHash: hash("native"), postHash: hash("result"), preBytes: b("native"),
    });
    expect(calls).toBe(2);
    expect(await readFile(original, "utf8")).toBe("result");
    expect(await readFile(alias, "utf8")).toBe("result");
    expect((await stat(original)).mode).toBe(mode);
  }));

  test("rejects a symlink retargeted while entering the parent turn", () => withFixture(async (dir) => {
    const a = join(dir, "a");
    const z = join(dir, "z");
    const filePath = join(dir, "link");
    await writeFile(a, "before");
    await writeFile(z, "before");
    await symlink(a, filePath, "file");
    await expect(writeIfLocal({
      filePath, bytes: b("after"), expectedHash: hash("before"),
      parentQueueAdapter: async (_path, fn) => {
        await unlink(filePath);
        await symlink(z, filePath, "file");
        return fn();
      },
    })).rejects.toMatchObject({ code: "HASH_MISMATCH" });
    expect(await readFile(a, "utf8")).toBe("before");
    expect(await readFile(z, "utf8")).toBe("before");
  }));

  test("does not follow or replace a dangling leaf symlink on exclusive creation", () => withFixture(async (dir) => {
    const missing = join(dir, "missing");
    const filePath = join(dir, "alias");
    await symlink(missing, filePath, "file");
    await expect(writeIfLocal({ filePath, bytes: b("value"), expectedHash: ABSENT_PREIMAGE }))
      .rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    expect(await readdir(dir)).toEqual(["alias"]);
  }));
});

describe("precise edits", () => {
  test("supports single and unordered batch edits against the same original", () => {
    expect(applyEdits("abc", [["b", "X"]])).toBe("aXc");
    expect(applyEdits("one two three", [["two", "TWO"], ["one", "two"], [" three", "!"]])).toBe("two TWO!");
  });

  test("rejects absent, empty, ambiguous and overlapping matches", () => {
    expect(() => applyEdits("abc", [["other", ""]])).toThrow("no match");
    expect(() => applyEdits("abc", [["", "X"]])).toThrow("empty match");
    expect(() => applyEdits("aaa", [["aa", "X"]])).toThrow("not unique");
    expect(() => applyEdits("abcdef", [["abcd", "X"], ["cde", "Y"]])).toThrow("overlapping");
    expect(() => applyEdits("abcdef", [["abcdef", "X"], ["de", "Y"]])).toThrow("overlapping");
    expect(() => applyEdits("abc", [["abc", "X"], ["abc", "Y"]])).toThrow("overlapping");
  });
});

describe("line-preserving modify", () => {
  test("preserves mixed terminators and BOM, including across replacement and insertion", () => {
    const input = b("\ufefffirst\r\nsecond\rthird\nlast\r\n");
    expect(modify(input, (view) => {
      expect(view).toBe("first\nsecond\nthird\nlast\n");
      return view.replace("second\nthird", "2\n3\nextra").trimEnd();
    })).toEqual(b("\ufefffirst\r\n2\r3\nextra\nlast\r\n"));
    expect(modify(input, (s) => s)).toEqual(input);
    expect(modify(b("\ufeff\ufeffcontent"), (s) => s + "!")).toEqual(b("\ufeff\ufeffcontent!"));
    expect(() => modify(Buffer.from([0xc0, 0x80]), (s) => s)).toThrow(expect.objectContaining({ code: "INVALID_ENCODING" }));
  });

  test("rewrites uniform EOLs with a BOM without changing the final terminator or calling twice", () => {
    for (const eol of ["\n", "\r", "\r\n"]) for (const tail of ["", eol]) {
      const bytes = b("\ufeff" + ["a", "a", "b"].join(eol) + tail);
      let calls = 0;
      const output = modify(bytes, view => {
        calls++;
        expect(view).toBe("a\na\nb" + (tail ? "\n" : ""));
        return view.replaceAll("a", "😀\n");
      });
      expect(calls).toBe(1);
      expect(output).toEqual(b("\ufeff" + ["😀", "", "😀", "", "b"].join(eol) + tail));
    }
  });

  test("adds a dominant terminator to a formerly final line but keeps no-EOF-newline", () => {
    expect(modify(b("a\r\nb\r\nc"), (s) => s + "\nd\ne\n")).toEqual(b("a\r\nb\r\nc\r\nd\r\ne"));
    expect(modify(b("a\r\nb\rc"), (s) => "start\n" + s + "\nd")).toEqual(b("start\na\r\nb\rc\nd"));
    expect(modify(b("a\r\nb"), () => "a\n")).toEqual(b("a"));
    expect(modify(b(""), () => "one\n")).toEqual(b("one\n"));
    expect(modify(b("\ufeffa\n"), () => "")).toEqual(b("\ufeff"));
  });

  test("preserves the logical LF view when blanking a line between CR and a kept empty LF line", () => {
    const input = b("\ufeffa\rb\n\nc\r\n");
    const next = (s: string) => s.replace("b", "");
    const output = modify(input, next);
    expect(output.subarray(3).toString().replace(/\r\n|\r/g, "\n")).toBe("a\n\n\nc\n");
    expect(output).toEqual(b("\ufeffa\r\r\n\nc\r\n"));
    expect(modify(input, (s) => s)).toEqual(input);
    expect(modify(output, (s) => s)).toEqual(output);
  });

  test("round-trips consecutive empty edits across generated mixed EOLs", () => {
    const eols = ["\r", "\n", "\r\n"];
    for (const a of eols) for (const x of eols) for (const y of eols) for (const z of eols) {
      for (const tail of ["", ...eols]) {
        const input = b(`a${a}x${x}y${y}z${z}\nw${tail}`);
        expect(modify(input, (s) => s)).toEqual(input);
        for (let mask = 1; mask < 8; mask++) {
          const next = (s: string) => s.replace(/[xyz]/g, (line) =>
            mask & (1 << "xyz".indexOf(line)) ? "" : line);
          const view = input.toString().replace(/\r\n|\r/g, "\n");
          const output = modify(input, next);
          expect(output.toString().replace(/\r\n|\r/g, "\n")).toBe(next(view));
        }
      }
    }
  });

  test("preserves stationary repeated block EOLs inside large replacement hunks", () => {
    const eols = ["\r\n", "\r", "\n"];
    for (const anchored of [false, true]) for (const [left, right] of [[409, 411], [411, 410], [414, 406]] as const) {
      for (const block of [Array.from({ length: 6 }, () => "dup"), ["x", "y", "x", "y", "x", "y"]]) {
        const beforePrefix = anchored ? "old-head\nanchor-start\n" : "";
        const afterPrefix = anchored ? "new-head\nanchor-start\n" : "";
        const formatted = block.map((line, i) => line + eols[i % eols.length]!).join("");
        const input = b(`\ufeff${beforePrefix}${"old-left\n".repeat(410)}${formatted}${"old-right\n".repeat(410)}`);
        const next = `${afterPrefix}${"new-left\n".repeat(left)}${block.join("\n")}\n${"new-right\n".repeat(right)}`;
        const output = modify(input, () => next);
        expect(output.subarray(3).toString().replace(/\r\n|\r/g, "\n")).toBe(next);
        expect(output).toEqual(b(`\ufeff${afterPrefix}${"new-left\n".repeat(left)}${formatted}${"new-right\n".repeat(right)}`));
        expect(modify(input, (s) => s)).toEqual(input);
      }
    }
  });

  test("matches large repeated blocks on both sides of an internal replacement", () => {
    const left = "x\r\ny\rx\ny\r\nx\ry\n".repeat(200);
    const right = "z\rw\nz\r\nw\rz\nw\r\n".repeat(200);
    const input = b(`${"old\n".repeat(410)}${left}old-mid\r${right}${"old\n".repeat(409)}end`);
    const expected = `${"new\n".repeat(411)}${left}new-mid\r${right}${"new\n".repeat(409)}stop`;
    const normalize = (s: string) => s.replace(/\r\n|\r/g, "\n");
    const next = normalize(expected);
    const output = modify(input, () => next);
    expect(normalize(output.toString())).toBe(next);
    expect(output).toEqual(b(expected));
    expect(modify(input, (s) => s)).toEqual(input);
  });

  test.each([
    ["under budget", 1600, 750, 4, 0],
    ["asymmetric", 1600, 1500, 4, 0],
    ["both flanks shrink", 1600, 1500, 1100, 100],
    ["balanced but saturated", 1600, 1500, 1100, 2600],
    ["flank longer than the middle", 12500, 1500, 1100, 2600],
  ] as const)("retains an unanchored repeated middle (%s)", (_label, recordCount, removed, footerCount, nextFooterCount) => {
    const middle = "section\r\nvalue\r".repeat(5000);
    const lfMiddle = "section\nvalue\n".repeat(5000);
    const records = "record\n".repeat(recordCount);
    const input = b(`\ufeff${records}${middle}${"footer\n".repeat(footerCount)}old`);
    const prefix = `intro\n${"record\n".repeat(recordCount - removed)}`;
    const suffix = `${"footer\n".repeat(nextFooterCount)}end`;
    const output = modify(input, (view) => {
      expect(view).toBe(`${records}${lfMiddle}${"footer\n".repeat(footerCount)}old`);
      return `${prefix}${lfMiddle}${suffix}\n`;
    });
    expect(output.subarray(0, 3)).toEqual(b("\ufeff"));
    const body = output.subarray(3).toString();
    expect(body.replace(/\r\n|\r/g, "\n")).toBe(`${prefix}${lfMiddle}${suffix}`);
    const start = body.indexOf("section");
    const end = body.indexOf(nextFooterCount ? "footer" : "end", start);
    expect(body.slice(start, end) === middle).toBe(true);
  });

  test.each([
    ["stationary middle", false, 0, 0],
    ["middle shifted by insertion", false, 7, 0],
    ["mirrored suffix", true, 0, 0],
    ["longer contiguous flank", false, 0, 1600],
  ] as const)("preserves physical blocks rather than spaced matches (%s)", (_label, mirrored, inserted, keptCount) => {
    const normalize = (s: string) => s.replace(/\r\n|\r/g, "\n");
    const middle = "row\r\nvalue\r".repeat(700);
    const kept = "retained\r\n".repeat(keptCount);
    const spaced = "row\nold-left\nvalue\nold-value\n".repeat(550);
    const replaced = "new-left\n".repeat(2200 + inserted);
    const oldFlank = "old-right\n".repeat(1200);
    const newFlank = mirrored ? "new-right\nrow\nnew-right\nvalue\n".repeat(300) : "new-right\n".repeat(1200);
    const before = mirrored ? `${oldFlank}${middle}${spaced}` : `old\n${kept}${spaced}${middle}${oldFlank}`;
    const expected = mirrored ? `${newFlank}${middle}${replaced}` : `new\n${kept}${replaced}${middle}${newFlank}`;
    const next = normalize(expected) + "stop";
    const output = modify(b(`\ufeff${before}end`), (view) => {
      expect(view).toBe(normalize(before) + "end");
      return next + "\n";
    });
    expect(normalize(output.toString())).toBe(`\ufeff${next}`);
    expect(output.equals(b(`\ufeff${expected}stop`))).toBe(true);
  });

  test("uses deterministic Myers anchors around repetitions and distant hunks", () => {
    const input = b("A\r\ndup\rdup\nB\r\ndup\rC\r\n");
    const next = () => "A\ndup\nB\ndup\nnew\nC\n";
    expect(modify(input, next)).toEqual(b("A\r\ndup\rB\r\ndup\rnew\rC\r\n"));
    expect(modify(b("a\r\nb\rc\nd\n"), () => "b\nc\na\nd\n")).toEqual(b("b\rc\na\nd\n"));
  });
});

describe("undo", () => {
  test("validates the entire branch/file hash chain and consumes tokens only once", async () => {
    const store = new UndoStore();
    const filePath = "file";
    const add = (pre: string, post: string, branchId = "main") => store.recordMutation({
      branchId, filePath, preHash: hash(pre), postHash: hash(post), preBytes: b(pre),
    });
    const first = await add("A", "B");
    const second = await add("B", "C");
    await add("X", "Y", "other");
    const opts = { sessionId: "session", branchId: "main", filePath, steps: 2, currentHash: hash("C") };
    await expect(store.prepareUndo({ ...opts, currentHash: hash("external") })).rejects.toThrow("hash chain");
    await expect(store.prepareUndo({ ...opts, branchId: "other" })).rejects.toThrow("Not enough");
    await expect(store.prepareUndo({ ...opts, steps: 0 })).rejects.toThrow("positive integer");
    const token = await store.prepareUndo(opts);
    const req = { token, sessionId: "session", filePath };
    expect(() => store.consumeUndoToken({ ...req, token: "forged" })).toThrow("Invalid or expired");
    expect(() => store.consumeUndoToken({ ...req, sessionId: "foreign" })).toThrow("Invalid or expired");
    expect(() => store.consumeUndoToken({ ...req, filePath: "wrong" })).toThrow("Invalid or expired");
    const target = store.consumeUndoToken(req);
    expect(target).toMatchObject({ expectedHash: hash("C"), targetHash: hash("A"), targetBytes: b("A"), undoEntryIds: [first.id, second.id] });
    expect(() => store.consumeUndoToken(req)).toThrow("Invalid or expired");
    expect(await store.list("main", filePath)).toEqual([first, second]);
    await store.commitUndo(target.undoEntryIds);
    expect(await store.list("main")).toEqual([]);
    expect(await store.list("other")).toHaveLength(1);
    await add("A", "B");
    await add("external", "C");
    await add("C", "D");
    await expect(store.prepareUndo({ ...opts, steps: 3, currentHash: hash("D") })).rejects.toThrow("hash chain");
  });

  test("undoes a creation via hash-checked deletion and rejects absent-as-delete-preimage", () => withFixture(async (dir) => {
    const store = new UndoStore();
    const filePath = join(dir, "created");
    const bytes = b("created contents");
    const branchId = "main";
    const created = await writeIfLocal({ filePath, bytes, expectedHash: ABSENT_PREIMAGE });
    await store.recordMutation({ branchId, filePath, ...created });
    const sessionId = "session";
    const token = await store.prepareUndo({ sessionId, branchId, filePath, steps: 1, currentHash: created.postHash });
    const target = store.consumeUndoToken({ token, sessionId, filePath });
    expect(target.targetHash).toBe(ABSENT_PREIMAGE);
    expect(target.targetBytes).toBeNull();
    await expect(writeIfLocal({ filePath, bytes: null, expectedHash: "wrong" })).rejects.toMatchObject({ code: "HASH_MISMATCH" });
    expect(await writeIfLocal({ filePath, bytes: target.targetBytes, expectedHash: target.expectedHash })).toEqual({
      preHash: created.postHash, preBytes: bytes, postHash: ABSENT_PREIMAGE,
    });
    await store.commitUndo(target.undoEntryIds);
    expect(await readLocalFileWithHash(filePath)).toEqual({ exists: false, bytes: null, hash: ABSENT_PREIMAGE });
    await expect(writeIfLocal({ filePath, bytes: null, expectedHash: ABSENT_PREIMAGE })).rejects.toMatchObject({ code: "HASH_MISMATCH" });
  }));

  test("enforces FIFO entry and byte quotas; rejects oversize before evicting", async () => {
    const store = new UndoStore();
    const add = (i: number) => store.recordMutation({
      branchId: "main", filePath: `file-${i}`, preBytes: null, preHash: ABSENT_PREIMAGE, postHash: hash(`${i}`),
    });
    const entries = await Promise.all(Array.from({ length: 101 }, (_, i) => add(i)));
    expect((await store.list()).map(({ id }) => id)).toEqual(entries.slice(1).map(({ id }) => id));
    await store.purge();
    const fiftyMiB = 50 * 1024 * 1024;
    const addBytes = (bytes: Buffer, preHash: string) => store.recordMutation({
      branchId: "main", filePath: "file", preBytes: bytes, preHash, postHash: hash("change"),
    });
    const max = Buffer.alloc(fiftyMiB);
    const full = await addBytes(max, computeContentHash(max));
    await expect(addBytes(Buffer.alloc(fiftyMiB + 1), "not used")).rejects.toThrow("50 MiB quota");
    expect(await store.list()).toEqual([full]);
    const small = await addBytes(b("x"), hash("x"));
    expect(await store.list()).toEqual([small]);
  });

  test("persists only authenticated ciphertext, reloads history, and purges by branch", () => withFixture(async (dir) => {
    const directory = join(dir, "undo");
    const options = { storageMode: "encrypted-disk", directory, keyStore: mockKeyStore } as const;
    const store = new UndoStore(options);
    const secret = "plaintext that must never be written to undo storage";
    const filePath = join(dir, "file");
    const record = { filePath, preBytes: b(secret), preHash: hash(secret), postHash: hash("updated") };
    const entry = await store.recordMutation({ ...record, branchId: "main" });
    const other = await store.recordMutation({ ...record, branchId: "other" });
    const path = join(directory, `${entry.id}.undo`);
    const ciphertext = await readFile(path);
    expect(ciphertext.subarray(0, 4).toString()).toBe("PCM1");
    expect(ciphertext.includes(b(secret))).toBe(false);
    if (process.platform !== "win32") {
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    const prepare = { sessionId: "session", branchId: "main", filePath, steps: 1, currentHash: record.postHash };
    const first = await store.prepareUndo(prepare);
    const reopened = new UndoStore(options);
    expect(() => reopened.consumeUndoToken({ ...prepare, token: first })).toThrow("Invalid or expired");
    expect(await reopened.list()).toEqual([entry, other]);
    const token = await reopened.prepareUndo(prepare);
    expect(reopened.consumeUndoToken({ ...prepare, token }).targetBytes).toEqual(b(secret));
    const outstanding = await reopened.prepareUndo(prepare);
    await reopened.purge("main");
    expect(() => reopened.consumeUndoToken({ ...prepare, token: outstanding })).toThrow("Invalid or expired");
    expect(await readdir(directory)).toEqual([`${other.id}.undo`]);
    expect(await new UndoStore(options).list()).toEqual([other]);
  }));

  test("rejects authenticated undo data after ciphertext is changed on disk", () => withFixture(async (directory) => {
    const store = new UndoStore({ storageMode: "encrypted-disk", directory, keyStore: mockKeyStore });
    const entry = await store.recordMutation({
      branchId: "main", filePath: "file", preHash: hash("before"), postHash: hash("after"), preBytes: b("before"),
    });
    const path = join(directory, `${entry.id}.undo`);
    const ciphertext = await readFile(path);
    const last = ciphertext.length - 1;
    ciphertext[last] = ciphertext[last]! ^ 1;
    await writeFile(path, ciphertext);
    await expect(store.prepareUndo({ sessionId: "session", branchId: "main", filePath: "file", steps: 1, currentHash: hash("after") }))
      .rejects.toThrow("authentication failed");
  }));

  test("refuses encrypted-disk writes when key store is unavailable or cannot verify a key", () => withFixture(async (directory) => {
    expect(() => new UndoStore({ storageMode: "encrypted-disk", directory, keyStore: { ...mockKeyStore, available: false } }))
      .toThrow("requires a verified key store");
    const keyStore = { ...mockKeyStore, async getOrCreateKey() { throw new Error("verification failed"); } };
    const store = new UndoStore({ storageMode: "encrypted-disk", directory, keyStore });
    await expect(store.recordMutation({ branchId: "main", filePath: "file", preHash: hash("private"), preBytes: b("private"), postHash: hash("new") }))
      .rejects.toThrow("verification failed");
    expect(await readdir(directory)).toEqual([]);
  }));
});

describe("applyEdits structured error codes", () => {
  test("attaches EDIT_EMPTY_MATCH / INVALID_OPTION and toolName edit", () => {
    expect(() => applyEdits("hello", [["", "x"]])).toThrow(
      expect.objectContaining({ code: "EDIT_EMPTY_MATCH", toolName: "edit" }),
    );
    expect(() => applyEdits("hello", "bad" as unknown as Array<[string, string]>)).toThrow(
      expect.objectContaining({ code: "INVALID_OPTION", toolName: "edit" }),
    );
  });

  test("classifyFileToolErrorCode preserves strict read.hex/modify and general fallback semantics", () => {
    expect(classifyFileToolErrorCode("EPERM: operation not permitted", { strict: true })).toBe("EACCES");
    expect(classifyFileToolErrorCode("ENOTDIR: not a directory", { strict: true })).toBe("ENOTDIR");
    expect(classifyFileToolErrorCode("EMFILE: too many open files", { strict: true })).toBeUndefined();
    expect(
      classifyFileToolErrorCode('Reading image "a.png" is disabled by settings.json (images.blockImages: true)', {
        strict: true,
        mapCorruptImageToInvalidEncoding: true,
      }),
    ).toBeUndefined();
    expect(
      classifyFileToolErrorCode('Cannot read image "policy.png": unsupported format', {
        strict: true,
        mapCorruptImageToInvalidEncoding: true,
      }),
    ).toBe("INVALID_ENCODING");
    expect(classifyFileToolErrorCode("File not found:x")).toBe("ENOENT");
    expect(classifyFileToolErrorCode("File not found:")).toBe("ENOENT");
  });
});
