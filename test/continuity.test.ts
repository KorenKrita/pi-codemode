import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  cleanCellCheck, computeBranchHelpersHash, ContinuityCoordinator, formatBannerVarList, installTrackAIntoVm,
  PersonalLibraryStore, projectActiveKeepHelpers, resolveEffectiveSnapshotMode, SnapshotStore, validateKeepHelper,
  type BranchMessageRef, type ExactCheckpointOptions, type KeepBranchEntry, type SnapshotMetadata,
} from "../src/continuity/index.ts";
import type { CheckpointPrepareTimings } from "../src/continuity/coordinator.ts";
import { computeSnapshotMetadataHash, type SnapshotStoreTimings } from "../src/continuity/snapshot-store.ts";
import { compressGzipLevel1, type KeyStore } from "../src/crypto/index.ts";
import { VmClient, type VmMemoryStats } from "../src/runtime/index.ts";

const keyStore: KeyStore = {
  backendName: "memory", available: true,
  async getOrCreateKey() { return Buffer.alloc(32, 0x61); }, async deleteKey() {},
};
const locked: KeyStore = {
  ...keyStore, available: false,
  async getOrCreateKey() { throw new Error("Unavailable key must not be requested"); },
};
const when = "2025-01-01T00:00:00.000Z";
const memory: VmMemoryStats = { allocatedBytes: 100, linearMemoryBytes: 4096, peakAllocatedBytes: 200,
  postGcAllocatedBytes: 100, bloatDetected: false, exceedsHardCap: false };
const metadata: SnapshotMetadata = {
  cellCallId: "A", memoryStats: memory, vars: [{ name: "scratch", kind: "const", typeSummary: "array", sizeSummary: "2 items" }],
  fingerprints: { qjsWrapperVersion: "3.7.0", quickjsVersion: "0.18.0", wasmHash: "wasm", preludeHash: "prelude",
    extensionHashes: { url: "url", crypto: "crypto" } },
  rewriterHash: "rewriter", branchHelpersHash: "branch", personalLibHash: "personal", trustContext: { readonly: true, scope: "sandbox" },
};
function set(name: string, source: string, revision = 1): KeepBranchEntry {
  return { type: "keep_set", name, source, revision, createdAt: when, sha256: createHash("sha256").update(source).digest("hex") };
}
function assistant(...ids: string[]): BranchMessageRef {
  return { role: "assistant", entryId: `assistant-${ids.join("+")}`, toolCalls: ids.map((toolCallId) => ({ toolCallId, name: "codemode" })) };
}
function result(toolCallId: string): BranchMessageRef {
  return { role: "toolResult", entryId: `result-${toolCallId}`, toolCallId };
}
function expected(branchEntries: BranchMessageRef[], m = metadata, sessionId = "session"): ExactCheckpointOptions {
  return { branchEntries, sessionId, expectedFingerprints: m.fingerprints, expectedRewriterHash: m.rewriterHash,
    expectedBranchHelpersHash: m.branchHelpersHash, expectedPersonalLibHash: m.personalLibHash, expectedTrustContext: m.trustContext };
}
async function commit(store: SnapshotStore, id: string, sessionId = "session") {
  const current = { ...metadata, cellCallId: id };
  const invocationNonce = `nonce-${id}`;
  await store.stageSnapshot({ sessionId, invocationNonce, metadata: current, snapshotBytes: Buffer.from(`heap-${id}`) });
  await store.commitSnapshotMapping({ ...current, sessionId, invocationNonce, branchEntryId: `result-${id}` });
}
async function withTemp(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp("/tmp/pi-cm-continuity-");
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

describe("Track A", () => {
  test("validates strict function syntax, scopes, recursion, and available globals", () => {
    for (const source of [
      "function recurse(n) { return n ? recurse(n - 1) : arguments.length; }",
      "n => n ? helper(n - 1) : Math.min(0, 1)",
      "async function (path) { const rows = await read(path); text(rows); return other(rows); }",
      "({ key: a = Math.PI, ...rest }) => { if (true) { var v = a; } try { throw rest; } catch ({ x }) { return { x, value: v }; } }",
      "() => { const a = f(); function f() { return 1; } class C { static [a] = 1; #x = a; get x() { return this.#x; } } return new C().x; }",
      "async () => personal.other(await tools.example())",
      "(list) => { let local; ({ x: local } = list); loop: for (let i = 0; i < local; i++) break loop; }",
    ]) expect(validateKeepHelper("helper", source, new Set(["other"]))).toMatchObject({ ok: true });

    for (const source of ["class C {}", "(class {})", "[() => 3]", "(() => 3, () => 4)", "() => { with (obj) {} }", "42"]) {
      expect(validateKeepHelper("helper", source, new Set()).ok).toBe(false);
    }
    for (const source of [
      "() => scratch.length", "() => { if (true) { let scratch; } return scratch; }",
      "(x = scratch) => { var scratch; return x; }", "() => { try {} catch (scratch) {} return scratch; }",
      "() => ({ scratch })", "(x) => ({ [scratch]: x })", "() => { const f = () => { var scratch; }; return scratch; }",
    ]) expect(validateKeepHelper("helper", source, new Set())).toMatchObject({ ok: false, error: expect.stringContaining("pass it as a parameter") });
    for (const name of ["bad/name", "await", "class", "eval", "tools", "personal", "__proto__"]) {
      expect(validateKeepHelper(name, "() => 1", new Set()).ok).toBe(false);
    }
    expect(validateKeepHelper("λ", "  /* lead */ (((() => 7))) // end  ", new Set())).toEqual({
      ok: true, canonicalSource: "() => 7", sha256: createHash("sha256").update("() => 7").digest("hex"),
    });
  });

  test("stores canonical source privately, hashes sorted names and content without timestamps", async () => withTemp(async (root) => {
    const library = new PersonalLibraryStore(join(root, "library"));
    const empty = await library.computeManifestHash();
    expect(await library.list()).toEqual([]);
    await library.save("zeta", "() => personal.alpha() + 1");
    const alpha = await library.save("alpha", " (( () => 3 )) // comment");
    expect(await library.read("alpha")).toBe("() => 3");
    expect(await library.list()).toMatchObject([{ name: "alpha", ...alpha }, { name: "zeta" }]);
    await expect(library.save("invalid", "() => scratch")).rejects.toThrow("pass it as a parameter");
    expect((await stat(library.baseDir)).mode & 0o777).toBe(0o700);
    for (const file of ["manifest.json", "alpha.js", "zeta.js"]) {
      expect((await stat(join(library.baseDir, file))).mode & 0o777).toBe(0o600);
    }
    const digest = await library.computeManifestHash();
    const second = new PersonalLibraryStore(join(root, "other"));
    await second.save("alpha", "() => 3");
    await second.save("zeta", "() => personal.alpha() + 1");
    expect(await second.computeManifestHash()).toBe(digest);
    await library.save("alpha", "() => 4");
    expect(await library.computeManifestHash()).not.toBe(digest);
    expect(await library.remove("alpha")).toBe(true);
    expect(await library.remove("alpha")).toBe(false);
    expect(await library.read("alpha")).toBeUndefined();
    expect(await library.remove("zeta")).toBe(true);
    expect(await library.computeManifestHash()).toBe(empty);
  }));

  test("preserves case-only helper names according to the library filesystem, even with identical source", async () => withTemp(async (root) => {
    const library = new PersonalLibraryStore(join(root, "library"));
    const original = await library.save("mixed", "() => 3");
    const caseSensitive = await stat(join(library.baseDir, "MIXED.js")).then(() => false, (err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return true;
    });
    if (caseSensitive) {
      await library.save("MIXED", "() => 4");
      expect(await library.read("MIXED")).toBe("() => 4");
    } else {
      const manifest = await readFile(join(library.baseDir, "manifest.json"));
      for (const source of ["() => 3", "() => 4"]) {
        await expect(library.save("MIXED", source)).rejects.toThrow(/MIXED.*mixed/);
      }
      expect(await readFile(join(library.baseDir, "manifest.json"))).toEqual(manifest);
      expect(await library.list()).toEqual([{ name: "mixed", ...original }]);
    }
    expect(await library.read("mixed")).toBe("() => 3");
  }));

  test("keeps a missing personal source reserved for its original name on case-insensitive filesystems", async () => withTemp(async (root) => {
    const library = new PersonalLibraryStore(root);
    await library.save("foo", "() => 1");
    await library.save("other", "() => 2");
    const caseSensitive = await stat(join(root, "Foo.js")).then(() => false, (err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return true;
    });
    const manifest = await readFile(join(root, "manifest.json"));
    await unlink(join(root, "foo.js"));
    if (caseSensitive) {
      await library.save("Foo", "() => 3");
    } else {
      await expect(library.save("Foo", "() => 3")).rejects.toThrow(/Foo.*foo/);
      expect(await readFile(join(root, "manifest.json"))).toEqual(manifest);
      expect((await readdir(root)).sort()).toEqual(["manifest.json", "other.js"]);
    }
    await library.save("foo", "() => 4");
    expect(await library.read("foo")).toBe("() => 4");
    expect(await library.read("other")).toBe("() => 2");
    expect(await library.remove("foo")).toBe(true);
    expect(await library.read("Foo")).toBe(caseSensitive ? "() => 3" : undefined);
  }));

  test("serializes concurrent personal saves without losing entries or overwriting a case alias", async () => withTemp(async (root) => {
    const library = new PersonalLibraryStore(root);
    await library.save("probe", "() => 0");
    const caseSensitive = await stat(join(root, "PROBE.js")).then(() => false, (err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return true;
    });
    const fixture = [["mixed", "() => 1"], ["MIXED", "() => 2"], ["other", "() => 3"]] as const;
    const saves = await Promise.allSettled(fixture.map(([name, source]) => new PersonalLibraryStore(root).save(name, source)));
    expect(saves[2]?.status).toBe("fulfilled");
    expect(saves.filter((save) => save.status === "fulfilled")).toHaveLength(caseSensitive ? 3 : 2);
    const savedNames = ["probe"];
    for (const [i, [name, source]] of fixture.entries()) {
      if (saves[i]?.status === "fulfilled") {
        savedNames.push(name);
        expect(await library.read(name)).toBe(source);
      } else {
        expect(await library.read(name)).toBeUndefined();
      }
    }
    expect((await library.list()).map(({ name }) => name)).toEqual(savedNames.sort());
  }));

  test("projects revisions and tombstones and isolates an actual guest compilation failure", async () => {
    const active = projectActiveKeepHelpers([
      set("caller", "v => twice(v) + personal.constant()"),
      set("gone", "() => -1"), set("twice", "v => v * 2", 2),
      { type: "keep_delete", name: "gone", revision: 3, createdAt: when },
      set("gone", "() => -2", 2), set("twice", "v => v * 9"),
      set("invalid", "() => scratch"), set("later", "n => n ? later(n - 1) + 1 : 0"),
    ]);
    expect([...active.keys()]).toEqual(["caller", "twice", "invalid", "later"]);
    expect(computeBranchHelpersHash(new Map([...active].reverse()))).toBe(computeBranchHelpersHash(active));
    expect(computeBranchHelpersHash(projectActiveKeepHelpers([set("twice", "v => v * 2", 2)])))
      .not.toBe(computeBranchHelpersHash(projectActiveKeepHelpers([set("twice", "v => v * 2", 3)])));
    class TrackedVm extends VmClient {
      override evalInternal<T>(code: string): Promise<T> {
        return super.evalInternal<T>(code.includes('__cm_set("broken"') ? "const invalid = ;" : code);
      }
    }
    const vm = new TrackedVm();
    try {
      const broken = set("broken", "() => 0");
      active.set(broken.name, { name: broken.name, source: broken.source!, sha256: broken.sha256!, revision: 1 });
      active.set("after", { ...active.get("twice")!, name: "after" });
      const constant = set("constant", "() => 5");
      const installed = await installTrackAIntoVm(vm, active, [{ name: constant.name, source: constant.source!, sha256: constant.sha256! }]);
      expect(installed.quarantined.map((item) => item.name)).toEqual(["invalid", "broken"]);
      expect(await vm.runCell({ source: "[caller(3), later(4), after(4), typeof broken, typeof gone]" }))
        .toMatchObject({ ok: true, value: [11, 4, 8, "undefined", "undefined"] });
    } finally { await vm.dispose(); }
  });
});

describe("Track B", () => {
  test("stages only encrypted data, authenticates both phases, and pairs results by call ID", async () => withTemp(async (root) => {
    const store = new SnapshotStore({ baseDir: root, keyStore });
    const snapshotBytes = Buffer.from("highly private heap string");
    const options = { sessionId: "session", invocationNonce: "stage-A" };
    const branch = [assistant("A", "B"), result("B"), result("A")];
    await store.stageSnapshot({ ...options, metadata, snapshotBytes, keyStore });
    const staged = join(root, "staged", "stage-A.enc");
    expect((await stat(join(root, "staged"))).mode & 0o777).toBe(0o700);
    expect((await stat(staged)).mode & 0o777).toBe(0o600);
    expect((await readFile(staged)).includes(snapshotBytes)).toBe(false);
    expect(await store.findExactRestorableCheckpoint(expected(branch))).toMatchObject({ ok: false, reason: "mapping_missing" });
    await expect(store.commitSnapshotMapping({ ...options, ...metadata, cellCallId: "wrong", branchEntryId: "result-A" }))
      .rejects.toThrow("metadata does not match");
    await expect(store.commitSnapshotMapping({ ...options, ...metadata, sessionId: "wrong", branchEntryId: "result-A" }))
      .rejects.toThrow("session mismatch");
    await store.commitSnapshotMapping({ ...options, ...metadata, branchEntryId: "result-A" });
    expect(await readdir(join(root, "staged"))).toEqual([]);
    for (const dir of ["blobs", "mappings"]) {
      const files = await readdir(join(root, dir));
      expect(files).toHaveLength(1);
      expect((await stat(join(root, dir, files[0]!))).mode & 0o777).toBe(0o600);
    }
    expect(await store.findExactRestorableCheckpoint(expected(branch))).toMatchObject({ ok: true, snapshotBytes, branchEntryId: "result-A" });
    for (const incomplete of [[assistant("A", "B"), result("A")], [assistant("X"), assistant("A"), result("A")]]) {
      expect(await store.findExactRestorableCheckpoint(expected(incomplete))).toEqual({
        ok: false, reason: "unpaired_codemode_call", lostVarNames: ["scratch"],
      });
    }
    expect(await store.findExactRestorableCheckpoint(expected([assistant("A", "B"), result("A"), result("B")]))).toEqual({
      ok: false, reason: "mapping_missing", lostVarNames: ["scratch"],
    });
    const checks = expected(branch);
    for (const changed of [
      { expectedPersonalLibHash: "changed" }, { expectedBranchHelpersHash: "changed" }, { expectedRewriterHash: "changed" },
      { expectedTrustContext: { readonly: false, scope: "sandbox" } },
      ...Object.keys(metadata.fingerprints).map((key) => ({ expectedFingerprints: { ...metadata.fingerprints,
        [key]: key === "extensionHashes" ? { url: "different" } : "different" } })),
    ]) expect(await store.findExactRestorableCheckpoint({ ...checks, ...changed })).toMatchObject({ ok: false, lostVarNames: ["scratch"] });
    expect(await store.findExactRestorableCheckpoint({ ...checks,
      expectedFingerprints: { ...metadata.fingerprints, extensionHashes: { crypto: "crypto", url: "url" } },
      expectedTrustContext: { scope: "sandbox", readonly: true },
    })).toMatchObject({ ok: true });
    const blobDir = join(root, "blobs");
    const blobPath = join(blobDir, (await readdir(blobDir))[0]!);
    const blob = await readFile(blobPath);
    const corrupt = Buffer.from(blob);
    corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
    await writeFile(blobPath, corrupt);
    expect(await store.findExactRestorableCheckpoint(checks)).toMatchObject({ ok: false, reason: "blob_authentication_failed" });
    await writeFile(blobPath, blob);
    const dir = join(root, "mappings");
    const mappingPath = join(dir, (await readdir(dir))[0]!);
    const mapping = await readFile(mappingPath);
    mapping[mapping.length - 1] = mapping[mapping.length - 1]! ^ 1;
    await writeFile(mappingPath, mapping);
    expect(await store.findExactRestorableCheckpoint(checks)).toMatchObject({ ok: false, reason: "mapping_authentication_failed" });
  }));

  test("fails closed with an unavailable or locked key and never creates a plaintext file", async () => withTemp(async (root) => {
    for (const storeKey of [locked, { ...locked, available: true }]) {
      const store = new SnapshotStore({ baseDir: root, keyStore: storeKey });
      await expect(store.stageSnapshot({ sessionId: "session", invocationNonce: "A", metadata, snapshotBytes: Buffer.from("secret") })).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
      expect(await store.findExactRestorableCheckpoint(expected([assistant("A"), result("A")]))).toEqual({
        ok: false, reason: "key_store_unavailable", lostVarNames: [],
      });
    }
  }));

  test("coordinator initializes Track A once and restores live functions, closures and rebound callbacks", async () => withTemp(async (root) => {
    const personalLibrary = new PersonalLibraryStore(join(root, "library"));
    await personalLibrary.save("factor", "() => 2");
    const snapDir = join(root, "snap");
    const store = new SnapshotStore({ baseDir: snapDir, keyStore });
    const coordinator = new ContinuityCoordinator({ snapshots: "on", snapshotStore: store, personalLibrary });
    const keepEntries = [set("plus", "v => v + 4"), set("doublePlus", "v => personal.factor() * plus(v)"),
      set("fromHost", "async v => await read(v)")];
    const startup = { sessionId: "session", rewriterHash: "rewriter", trustContext: "trusted", keepEntries };
    const vms: VmClient[] = [];
    const createVm = (onEval: () => void, host: string) => () => {
      class ObserveVm extends VmClient {
        override evalInternal<T>(code: string): Promise<T> { onEval(); return super.evalInternal<T>(code); }
      }
      const vm = new ObserveVm({ bridge: (op) => `${host}:${op}` });
      vms.push(vm);
      return vm;
    };
    try {
      let freshEvaluations = 0;
      const first = await coordinator.initialize({ ...startup, branchEntries: [], createVm: createVm(() => freshEvaluations++, "old") });
      expect(first.kind).toBe("fresh");
      expect(freshEvaluations).toBe(4);
      const live = await first.vm.runCell({ source: "let count = 2; const tick = () => ++count; [tick(), doublePlus(5)]" });
      expect(live).toMatchObject({ ok: true, value: [3, 18] });
      const vars = await first.vm.getVars();
      const cell = { vm: first.vm, sessionId: startup.sessionId, context: first.context, vars,
        cellCallId: "A", invocationNonce: "capture-A", memoryStats: live.memoryStats, bridgeSealed: true, guestQuiescent: true };
      const staged = await coordinator.prepareCheckpoint(cell);
      if (staged.kind !== "staged") throw new Error(JSON.stringify(staged));
      const commitResult = await coordinator.commitCheckpoint(staged, "result-A");
      if (commitResult.kind !== "committed") throw new Error(JSON.stringify(commitResult));
      const { checkpoint } = commitResult;
      const next = { ...cell, cellCallId: "B", invocationNonce: "reuse-B", heapUnchanged: true, previousCheckpoint: checkpoint };
      for (const flag of ["bloatDetected", "exceedsHardCap"] as const) {
        const skipped = await coordinator.prepareCheckpoint({ ...next, memoryStats: { ...memory, [flag]: true } });
        if (skipped.kind !== "gap") throw new Error(JSON.stringify(skipped));
        expect(skipped.banner).toContain("checkpoint skipped");
        expect(skipped.banner).toContain("forget.all()");
      }
      expect(await coordinator.prepareCheckpoint({ ...next, bridgeSealed: false })).toMatchObject({ kind: "gap", reason: "not_quiescent" });
      expect(await coordinator.prepareCheckpoint({ ...next, guestQuiescent: false, nonQuiescentReason: "cell_error" }))
        .toMatchObject({ kind: "gap", reason: "cell_error", banner: expect.stringContaining("checkpoint skipped (cell_error)") });
      const gapBranch = [assistant("A", "B"), result("A"), result("B")];
      expect(await store.findExactRestorableCheckpoint(expected(gapBranch, { ...staged.metadata })))
        .toMatchObject({ ok: false, reason: "mapping_missing" });
      const reuseTiming: CheckpointPrepareTimings = {};
      const reused = await coordinator.prepareCheckpoint(next, reuseTiming);
      expect(reuseTiming).toEqual({});
      if (reused.kind !== "reuse") throw new Error(JSON.stringify(reused));
      expect(await coordinator.commitCheckpoint(reused, "result-B")).toMatchObject({ kind: "committed" });
      expect(await readdir(join(snapDir, "blobs"))).toHaveLength(1);
      const branchEntries = [assistant("A", "B"), result("A"), result("B")];
      await first.vm.dispose();
      let restoredEvaluations = 0;
      const restored = await coordinator.initialize({ ...startup, branchEntries, createVm: createVm(() => restoredEvaluations++, "current") });
      expect(restored).toMatchObject({ kind: "restored", branchEntryId: "result-B" });
      expect(restoredEvaluations).toBe(0);
      expect(await restored.vm.runCell({ source: "[tick(), doublePlus(7), await fromHost('path')]" }))
        .toMatchObject({ ok: true, value: [4, 22, "current:read"] });
      await personalLibrary.save("factor", "() => 3");
      const fresh = await coordinator.initialize({ ...startup, branchEntries, createVm: createVm(() => {}, "fresh") });
      if (fresh.kind === "fresh") {
        expect(fresh.lostVarNames).toContain("tick");
        expect(fresh.lostVarNames).not.toContain("doublePlus");
      }
      expect(fresh).toMatchObject({ kind: "fresh", reason: "personalLibHash_mismatch", lostVarNames: expect.arrayContaining(["tick"]) });
      expect(await fresh.vm.runCell({ source: "[typeof tick, doublePlus(7)]" })).toMatchObject({ ok: true, value: ["undefined", 33] });
    } finally { await Promise.all(vms.map((vm) => vm.dispose())); }
  }), 20_000);

  test("quarantines an unreadable personal index without blocking cells or trusting checkpoints", async () => withTemp(async (root) => {
    const personalLibrary = new PersonalLibraryStore(join(root, "library"));
    const store = new SnapshotStore({ baseDir: join(root, "snap"), keyStore });
    const coordinator = new ContinuityCoordinator({ snapshots: "on", snapshotStore: store, personalLibrary });
    const startup = { sessionId: "session", rewriterHash: "rewriter", trustContext: "trusted",
      keepEntries: [set("branchHelper", "() => 42")] };
    const vms: VmClient[] = [];
    const createVm = () => {
      const vm = new VmClient();
      vms.push(vm);
      return vm;
    };
    try {
      const clean = await coordinator.initialize({ ...startup, branchEntries: [], createVm });
      const cell = await clean.vm.runCell({ source: "const past = 'snapshot-only'; past" });
      expect(cell).toMatchObject({ ok: true });
      const checkpoint = await coordinator.prepareCheckpoint({ vm: clean.vm, sessionId: startup.sessionId, context: clean.context,
        cellCallId: "A", invocationNonce: "intact", memoryStats: cell.memoryStats, vars: await clean.vm.getVars(),
        bridgeSealed: true, guestQuiescent: true });
      if (checkpoint.kind !== "staged") throw new Error(JSON.stringify(checkpoint));
      expect(await coordinator.commitCheckpoint(checkpoint, "result-A")).toMatchObject({ kind: "committed" });
      const branchEntries = [assistant("A"), result("A")];
      expect(await store.findExactRestorableCheckpoint(expected(branchEntries, checkpoint.metadata))).toMatchObject({ ok: true });
      await personalLibrary.save("intactSource", "() => 5");
      const manifestPath = join(personalLibrary.baseDir, "manifest.json");
      const corrupt = '{"helpers":{"fixture-only-marker":';
      await writeFile(manifestPath, corrupt);
      for (const snapshots of ["on", "off"] as const) {
        const current = snapshots === "on" ? coordinator : new ContinuityCoordinator({ snapshots, personalLibrary });
        const fresh = await current.initialize({ ...startup, branchEntries, createVm });
        expect(fresh).toMatchObject({ kind: "fresh", reason: snapshots === "on" ? "personal_library_integrity_failed" : "snapshots_off",
          quarantined: [{ track: "personal", scope: "index" }] });
        expect(fresh.banner).toContain("personal library index");
        expect(fresh.banner).not.toContain("fixture-only-marker");
        if (snapshots === "on") expect(fresh.banner).toContain("lost variables: unknown");
        const live = await fresh.vm.runCell({ source: "[branchHelper(), typeof past, typeof personal.intactSource]" });
        expect(live).toMatchObject({ ok: true, value: [42, "undefined", "undefined"] });
        if (snapshots === "on") {
          expect(await current.prepareCheckpoint({ vm: fresh.vm, sessionId: startup.sessionId, context: fresh.context,
            cellCallId: "B", invocationNonce: "bad-index", memoryStats: live.memoryStats, vars: await fresh.vm.getVars(),
            bridgeSealed: true, guestQuiescent: true })).toMatchObject({ kind: "gap", reason: "personal_library_integrity_failed" });
        }
      }
      await expect(personalLibrary.save("newHelper", "() => 0")).rejects.toThrow("personal library manifest");
      expect(await readFile(manifestPath, "utf8")).toBe(corrupt);
      expect(await readFile(join(personalLibrary.baseDir, "intactSource.js"), "utf8")).toBe("() => 5");
      expect((await readdir(personalLibrary.baseDir)).sort()).toEqual(["intactSource.js", "manifest.json"]);
      expect(await store.findExactRestorableCheckpoint(expected(branchEntries, checkpoint.metadata))).toMatchObject({ ok: true });
    } finally { await Promise.all(vms.map((vm) => vm.dispose())); }
  }), 20_000);

  test("does not treat a malformed manifest shape as an empty index", async () => withTemp(async (root) => {
    const personalLibrary = new PersonalLibraryStore(root);
    const manifestPath = join(root, "manifest.json");
    for (const raw of ["null", "{}", '{"helpers":[]}']) {
      await writeFile(manifestPath, raw);
      expect(await personalLibrary.loadForVm()).toMatchObject({ helpers: [], quarantined: [{ track: "personal", scope: "index" }] });
      await expect(personalLibrary.save("newHelper", "() => 0")).rejects.toThrow("personal library manifest");
      expect(await readFile(manifestPath, "utf8")).toBe(raw);
      expect(await readdir(root)).toEqual(["manifest.json"]);
    }
  }));

  test("reports quarantined helper names and tracks without exposing raw errors", async () => withTemp(async (root) => {
    const personalLibrary = new PersonalLibraryStore(root);
    await personalLibrary.save("goodPersonal", "() => 2");
    await personalLibrary.save("badPersonal", "() => 3");
    await truncate(join(root, "badPersonal.js"), 0);
    const coordinator = new ContinuityCoordinator({ personalLibrary });
    const init = await coordinator.initialize({ sessionId: "session", rewriterHash: "rewriter", trustContext: "trusted", branchEntries: [],
      keepEntries: [set("goodBranch", "() => personal.goodPersonal() + 1"), set("badBranch", "() => privateFixtureText")] });
    try {
      expect(init).toMatchObject({ kind: "fresh", quarantined: [{ track: "personal", name: "badPersonal" }, { track: "branch", name: "badBranch" }] });
      expect(init.banner).toContain('personal helper "badPersonal"');
      expect(init.banner).toContain('branch helper "badBranch"');
      expect(init.banner).not.toContain("privateFixtureText");
      expect(init.banner).not.toContain("does not match the manifest");
      expect(await init.vm.runCell({ source: "[goodBranch(), typeof personal.badPersonal, typeof badBranch]" }))
        .toMatchObject({ ok: true, value: [3, "undefined", "undefined"] });
    } finally { await init.vm.dispose(); }
  }), 20_000);

  test("measures only the store stages reached and keeps timings outside checkpoint data", async () => withTemp(async (root) => {
    const store = new SnapshotStore({ baseDir: root, keyStore });
    const heap = Buffer.from("synthetic heap");
    const bound = Buffer.concat([Buffer.from(computeSnapshotMetadataHash(metadata), "hex"), heap]);
    const opts = { sessionId: "session", invocationNonce: "measured", metadata, precompressedBoundGzip: compressGzipLevel1(bound) };
    const stageTiming: SnapshotStoreTimings = {};
    await store.stageSnapshot(opts, stageTiming);
    expect(stageTiming.storeLockWaitMs).toBeGreaterThan(0);
    expect(stageTiming.storeEncryptWriteMs).toBeGreaterThan(0);
    expect(stageTiming.storePruneMs).toBeGreaterThan(0);
    expect(stageTiming).not.toHaveProperty("storeGzipMs"); // precompressed primary, no portable sidecar

    const failedTiming: SnapshotStoreTimings = {};
    await expect(store.stageSnapshot(opts, failedTiming)).rejects.toThrow("already staged or committed");
    expect(failedTiming.storeLockWaitMs).toBeGreaterThan(0);
    expect(failedTiming).not.toHaveProperty("storeEncryptWriteMs");
    expect(failedTiming).not.toHaveProperty("storePruneMs");

    const commitTiming: SnapshotStoreTimings = {};
    await store.commitSnapshotMapping({ ...metadata, sessionId: "session", invocationNonce: "measured", branchEntryId: "result-A" }, commitTiming);
    expect(commitTiming.storeGzipMs).toBeGreaterThan(0); // encrypted mapping, not a re-compressed heap
    const restored = await store.findExactRestorableCheckpoint(expected([assistant("A"), result("A")]));
    expect(restored.ok).toBe(true);
    if (restored.ok) expect(Buffer.from(restored.snapshotBytes)).toEqual(heap);
  }));
  test("counts encrypted staged files against the global cap", async () => withTemp(async (root) => {
    const store = new SnapshotStore({ baseDir: root, keyStore });
    const stage = (invocationNonce: string) => store.stageSnapshot({ sessionId: "session", invocationNonce, metadata, snapshotBytes: Buffer.from("heap") });
    await stage("sparse");
    await truncate(join(root, "staged", "sparse.enc"), 1024 ** 3);
    await stage("newest");
    expect(await readdir(join(root, "staged"))).toEqual(["newest.enc"]);
  }));

  test("A26: prune sacrifices orphaned .tmp-* files before evicting real committed snapshots or their mappings", async () => withTemp(async (root) => {
    const store = new SnapshotStore({ baseDir: root, keyStore });
    await commit(store, "target-cell", "sess-target");
    const [blobName] = await readdir(join(root, "blobs"));
    const [mapName] = await readdir(join(root, "mappings"));
    const blobSize = (await stat(join(root, "blobs", blobName!))).size;
    const mapSize = (await stat(join(root, "mappings", mapName!))).size;

    // Leave a fresh interrupted staged/.tmp-* large enough that real blob + temp fits in 1 GiB
    // ONLY by pushing out the required mapping if temp were allocated before mappings.
    const orphanTmp = join(root, "staged", ".tmp-99999-0123456789abcdef");
    await writeFile(orphanTmp, Buffer.alloc(1));
    await truncate(orphanTmp, 1024 ** 3 - blobSize - Math.floor(mapSize / 2));

    await store.stageSnapshot({
      sessionId: "sess-other",
      invocationNonce: "fresh-stage",
      metadata: { ...metadata, cellCallId: "fresh-stage" },
      snapshotBytes: Buffer.from("small-heap"),
    });

    expect(await readdir(join(root, "staged"))).toEqual(["fresh-stage.enc"]);
    expect(await readdir(join(root, "mappings"))).toEqual([mapName!]);
    expect(
      await store.findExactRestorableCheckpoint(
        expected([assistant("target-cell"), result("target-cell")], metadata, "sess-target"),
      ),
    ).toMatchObject({ ok: true });
  }));

  test("applies mode, quiescence/dirty proof, retention by image count, TTL and keyless purge", async () => withTemp(async (root) => {
    expect(resolveEffectiveSnapshotMode("t3", {})).toBe("off");
    expect(resolveEffectiveSnapshotMode("t3", { T3_MCP_URL: "http://t3" })).toBe("on");
    expect(resolveEffectiveSnapshotMode("off", { T3_MCP_URL: "http://t3" })).toBe("off");
    expect(cleanCellCheck({ guestQuiescent: true, bridgeSealed: true })).toBe(false);
    expect(cleanCellCheck({ guestQuiescent: false, bridgeSealed: true, heapUnchanged: true })).toBe(false);
    expect(cleanCellCheck({ guestQuiescent: true, bridgeSealed: true, heapUnchanged: true })).toBe(true);
    const store = new SnapshotStore({ baseDir: root, keyStore });
    const a = [assistant("A"), result("A")];
    await commit(store, "A");
    await commit(store, "other", "other-session");
    for (const id of ["B", "C", "D"]) await commit(store, id);
    expect(await readdir(join(root, "blobs"))).toHaveLength(4);
    expect(await store.findExactRestorableCheckpoint(expected(a))).toMatchObject({ ok: false, reason: "mapping_missing" });
    for (const id of ["C", "D"]) {
      expect(await store.findExactRestorableCheckpoint(expected([assistant(id), result(id)]))).toMatchObject({ ok: true });
    }
    const blobs = join(root, "blobs");
    const expired = new Date(Date.now() - 8 * 86400 * 1000);
    for (const file of await readdir(blobs)) await utimes(join(blobs, file), expired, expired);
    expect(await store.findExactRestorableCheckpoint(expected([assistant("D"), result("D")]))).toMatchObject({ ok: false, reason: "checkpoint_expired" });
    await store.stageSnapshot({ sessionId: "session", invocationNonce: "pending", metadata, snapshotBytes: Buffer.from("pending") });
    expect(await readdir(blobs)).toEqual([]);
    await commit(store, "E");
    await commit(store, "foreign", "other-session");
    const lockedStore = new SnapshotStore({ baseDir: root, keyStore: locked });
    await lockedStore.purgeSession("session");
    expect(await readdir(join(root, "staged"))).toEqual([]);
    expect(await readdir(blobs)).toHaveLength(1);
    expect(await store.findExactRestorableCheckpoint(expected([assistant("foreign"), result("foreign")], metadata, "other-session")))
      .toMatchObject({ ok: true });
    await lockedStore.purgeAll();
    for (const dir of ["staged", "blobs", "mappings"]) expect(await readdir(join(root, dir))).toEqual([]);
  }));

  test("prunes orphan staged snapshots older than 1 hour while keeping committed blobs younger than 7 days", async () => {
    await withTemp(async (root) => {
      const store = new SnapshotStore({ baseDir: join(root, "snap"), keyStore });
      await commit(store, "committed-2h", "sess-a");
      await store.stageSnapshot({
        sessionId: "sess-a",
        invocationNonce: "orphan-2h",
        metadata: { ...metadata, cellCallId: "orphan-2h" },
        snapshotBytes: Buffer.from("orphan-heap"),
      });

      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const blobs = await readdir(join(root, "snap", "blobs"));
      const stagedBefore = await readdir(join(root, "snap", "staged"));
      expect(blobs).toHaveLength(1);
      expect(stagedBefore).toHaveLength(1);

      await utimes(join(root, "snap", "blobs", blobs[0]!), twoHoursAgo, twoHoursAgo);
      await utimes(join(root, "snap", "staged", stagedBefore[0]!), twoHoursAgo, twoHoursAgo);

      await commit(store, "fresh", "sess-b");

      const stagedAfter = await readdir(join(root, "snap", "staged"));
      const blobsAfter = await readdir(join(root, "snap", "blobs"));
      expect(stagedAfter).toEqual([]);
      expect(blobsAfter).toHaveLength(2);
    });
  });

  test("staged precompressedBoundGzip roundtrips and rejects on-disk tampering despite in-memory receipt", async () => {
    await withTemp(async (root) => {
      const { compressGzipLevel1 } = await import("../src/crypto/index.ts");
      const { computeSnapshotMetadataHash } = await import("../src/continuity/snapshot-store.ts");
      const { readFile, writeFile } = await import("node:fs/promises");
      const store = new SnapshotStore({ baseDir: join(root, "snap"), keyStore });

      // 1. Valid precompressed fast-path roundtrip
      const rawHeap = Buffer.from("precompressed-heap-payload");
      const m1 = { ...metadata, cellCallId: "pre-1" };
      const bound1 = Buffer.concat([Buffer.from(computeSnapshotMetadataHash(m1), "hex"), rawHeap]);
      await store.stageSnapshot({
        sessionId: "sess-pre",
        invocationNonce: "nonce-pre-1",
        metadata: m1,
        precompressedBoundGzip: compressGzipLevel1(bound1),
      });
      await store.commitSnapshotMapping({
        ...m1,
        sessionId: "sess-pre",
        branchEntryId: "entry-pre-1",
        invocationNonce: "nonce-pre-1",
      });
      const found = await store.findExactRestorableCheckpoint({
        branchEntries: [
          { role: "assistant", entryId: "asst-1", toolCalls: [{ toolCallId: "pre-1", name: "codemode" }] },
          { role: "toolResult", entryId: "entry-pre-1", toolCallId: "pre-1" },
        ],
        sessionId: "sess-pre",
        expectedFingerprints: m1.fingerprints,
        expectedRewriterHash: m1.rewriterHash,
        expectedBranchHelpersHash: m1.branchHelpersHash,
        expectedPersonalLibHash: m1.personalLibHash,
        expectedTrustContext: m1.trustContext,
      });
      expect(found.ok).toBe(true);
      if (found.ok) expect(Buffer.from(found.snapshotBytes).equals(rawHeap)).toBe(true);

      // 2. Tampering staged file on disk invalidates SHA-256 receipt and fails authentication
      const m2 = { ...metadata, cellCallId: "pre-2" };
      await store.stageSnapshot({
        sessionId: "sess-pre",
        invocationNonce: "nonce-pre-2",
        metadata: m2,
        snapshotBytes: Buffer.from("authentic-heap"),
      });
      const stagedPath = join(root, "snap", "staged", "nonce-pre-2.enc");
      const diskBytes = await readFile(stagedPath);
      diskBytes[diskBytes.length - 1] = diskBytes[diskBytes.length - 1]! ^ 0xff;
      await writeFile(stagedPath, diskBytes);
      await expect(
        store.commitSnapshotMapping({
          ...m2,
          sessionId: "sess-pre",
          branchEntryId: "entry-pre-2",
          invocationNonce: "nonce-pre-2",
        }),
      ).rejects.toThrow(/authentication failed/i);
    });
  });

  test("A4 & A5 regressions: mappingCache detects same-size same-mtime replacement via inode and prepareCheckpoint never commits 0-byte fallback", async () => {
    await withTemp(async (root) => {
      const { rename, stat: fsStat, utimes: fsUtimes } = await import("node:fs/promises");
      const snapDir = join(root, "snap");
      const store1 = new SnapshotStore({ baseDir: snapDir, keyStore });
      const store2 = new SnapshotStore({ baseDir: snapDir, keyStore });

      // A4: warm store1 mappingCache, then atomically replace mapping file with another valid mapping matching size & mtime
      const mOrig = { ...metadata, cellCallId: "orig-1" };
      await store1.stageSnapshot({ sessionId: "sess-a4", invocationNonce: "orig-1", metadata: mOrig, snapshotBytes: Buffer.from("heap-orig-1") });
      await store1.commitSnapshotMapping({ ...mOrig, sessionId: "sess-a4", branchEntryId: "entry-same", invocationNonce: "orig-1" });
      const mapDir = join(snapDir, "mappings");
      const [mapName] = await readdir(mapDir);
      const mapPath = join(mapDir, mapName!);
      const origStat = await fsStat(mapPath);

      // Stage a second store's mapping for the same branchEntryId with a different blobNonce of equal length
      const tmpDir2 = join(root, "snap2");
      const altStore = new SnapshotStore({ baseDir: tmpDir2, keyStore });
      const mAlt = { ...metadata, cellCallId: "repl-2" };
      await altStore.stageSnapshot({ sessionId: "sess-a4", invocationNonce: "repl-2", metadata: mAlt, snapshotBytes: Buffer.from("heap-repl-2") });
      await altStore.commitSnapshotMapping({ ...mAlt, sessionId: "sess-a4", branchEntryId: "entry-same", invocationNonce: "repl-2" });
      const [altBlobName] = await readdir(join(tmpDir2, "blobs"));
      const [altMapName] = await readdir(join(tmpDir2, "mappings"));
      await rename(join(tmpDir2, "blobs", altBlobName!), join(snapDir, "blobs", altBlobName!));
      const altMapPath = join(tmpDir2, "mappings", altMapName!);
      await fsUtimes(altMapPath, origStat.atime, origStat.mtime);
      await rename(altMapPath, mapPath);
      await fsUtimes(mapPath, origStat.atime, origStat.mtime);

      // Trigger prune via store1 (warm cache); it must recognize the new inode and keep altBlobName
      await store1.stageSnapshot({
        sessionId: "sess-other",
        invocationNonce: "trigger-prune",
        metadata: { ...metadata, cellCallId: "trigger-prune" },
        snapshotBytes: Buffer.from("trigger-heap"),
      });
      const blobsAfter = await readdir(join(snapDir, "blobs"));
      expect(blobsAfter).toContain(altBlobName!);

      // A5: if VM changes via evalInternal between cell-end stats and exportSnapshot, prepareCheckpoint must still stage valid full bytes
      const coord = new ContinuityCoordinator({ snapshots: "on", snapshotStore: store2 });
      const init = await coord.initialize({
        sessionId: "sess-a5",
        branchEntries: [],
        keepEntries: [],
        rewriterHash: "r",
        trustContext: "t",
      });
      try {
        const cellRes = await init.vm.runCell({ source: `const anchor = 42; return anchor;` });
        expect(cellRes.ok).toBe(true);
        // Simulate keep.save syncing an external helper after cell-end sampling
        await init.vm.evalInternal(`globalThis.__cm_extra_sync_alloc = "x".repeat(65536);`);
        const prep = await coord.prepareCheckpoint({
          vm: init.vm,
          sessionId: "sess-a5",
          cellCallId: "cell-a5",
          invocationNonce: "nonce-a5",
          context: init.context,
          memoryStats: cellRes.memoryStats,
          vars: cellRes.vars ?? [],
          bridgeSealed: true,
          guestQuiescent: true,
        });
        expect(prep.kind).toBe("staged");
        if (prep.kind === "staged") {
          const committed = await coord.commitCheckpoint(prep, "entry-a5");
          expect(committed.kind).toBe("committed");
          const found = await store2.findExactRestorableCheckpoint({
            branchEntries: [
              { role: "assistant", entryId: "asst-a5", toolCalls: [{ toolCallId: "cell-a5", name: "codemode" }] },
              { role: "toolResult", entryId: "entry-a5", toolCallId: "cell-a5" },
            ],
            sessionId: "sess-a5",
            expectedFingerprints: prep.metadata.fingerprints,
            expectedRewriterHash: init.context.rewriterHash,
            expectedBranchHelpersHash: init.context.branchHelpersHash,
            expectedPersonalLibHash: init.context.personalLibHash,
            expectedTrustContext: init.context.trustContext,
          });
          expect(found.ok).toBe(true);
          if (found.ok) expect(found.snapshotBytes.byteLength).toBeGreaterThan(100_000);
        }
      } finally {
        await init.vm.dispose();
      }
    });
  });

  test("portable fallback migrates rich data across upgrade/rewriter mismatch and memory_hard_cap while dropping closures, guarding getters, and blocking trustContext/unpaired leaks", async () => {
    await withTemp(async (root) => {
      const snapDir = join(root, "snap");
      const store = new SnapshotStore({ baseDir: snapDir, keyStore });
      const coord = new ContinuityCoordinator({ snapshots: "on", snapshotStore: store });

      // 1. Capture rich data + closure + throwing getter + literal __cm_pt key + null-proto obj
      const init1 = await coord.initialize({
        sessionId: "sess-port",
        branchEntries: [],
        keepEntries: [set("keptAdd", "(x) => x + 1")],
        rewriterHash: "rev-v1",
        trustContext: { scope: "trusted" },
      });
      try {
        const r1 = await init1.vm.runCell({
          source: `
            globalThis.__getterHit = 0;
            const num = 42;
            const big = 9007199254740993123n;
            const specials = [NaN, Infinity, -Infinity, undefined, null];
            const dt = new Date("2026-12-04T10:00:00.000Z");
            const re = /abc\\d+/gi;
            const u8 = new Uint8Array([1, 2, 254, 255]);
            const mp = new Map([["k1", { nested: [1, 2] }]]);
            const st = new Set(["a", "b"]);
            const esc = { __cm_pt: "literal-value", ok: true };
            const nullObj = Object.assign(Object.create(null), { x: 9 });
            const clos = (() => { let c = 0; return () => ++c; })();
            const getterTrap = Object.defineProperty({}, "boom", {
              enumerable: true,
              get() { globalThis.__getterHit++; return "bad"; },
            });
            return clos();
          `,
        });
        expect(r1.ok, r1.error).toBe(true);
        const prep1 = await coord.prepareCheckpoint({
          vm: init1.vm,
          sessionId: "sess-port",
          cellCallId: "c1",
          invocationNonce: "n1",
          context: init1.context,
          memoryStats: r1.memoryStats,
          vars: r1.vars ?? [],
          bridgeSealed: true,
          guestQuiescent: true,
        });
        expect(prep1.kind).toBe("staged");
        if (prep1.kind === "staged") {
          const comm1 = await coord.commitCheckpoint(prep1, "result-c1");
          expect(comm1.kind).toBe("committed");
        }
        // Getter must NEVER have been invoked during portable export
        const getterHits = await init1.vm.evalInternal<number>("globalThis.__getterHit");
        expect(getterHits).toBe(0);
      } finally {
        await init1.vm.dispose();
      }

      const branch1 = [assistant("c1"), result("c1")];

      // 2. Simulate plugin upgrade (rewriterHash changed rev-v1 -> rev-v2): rich data migrates, closure & getterTrap dropped, keptAdd preserved
      const init2 = await coord.initialize({
        sessionId: "sess-port",
        branchEntries: branch1,
        keepEntries: [set("keptAdd", "(x) => x + 1")],
        rewriterHash: "rev-v2",
        trustContext: { scope: "trusted" },
      });
      try {
        expect(init2.kind).toBe("fresh");
        if (init2.kind === "fresh") {
          expect(init2.reason).toBe("rewriterHash_mismatch");
          expect(init2.migratedVarNames).toEqual(expect.arrayContaining(["num", "big", "specials", "dt", "re", "u8", "mp", "st", "esc", "nullObj"]));
          expect(init2.lostVarNames).toEqual(expect.arrayContaining(["clos", "getterTrap"]));
          expect(init2.lostVarNames).not.toContain("num");
          expect(init2.lostVarNames).not.toContain("keptAdd");
          expect(init2.banner).toContain("migrated data variables:");
        }
        const check = await init2.vm.runCell({
          source: `
            return {
              num,
              bigStr: big.toString(),
              nanOk: Number.isNaN(specials[0]),
              infOk: specials[1] === Infinity && specials[2] === -Infinity && specials[3] === undefined && specials[4] === null,
              dtIso: dt.toISOString(),
              reOk: re instanceof RegExp && re.source === "abc\\\\d+" && re.flags === "gi",
              u8Arr: [...u8],
              mpVal: mp.get("k1").nested,
              stHas: st.has("b"),
              esc,
              nullProtoOk: Object.getPrototypeOf(nullObj) === null && nullObj.x === 9,
              closType: typeof clos,
              trapType: typeof getterTrap,
              keptRes: keptAdd(10),
            };
          `,
        });
        expect(check.ok, check.error).toBe(true);
        expect(check.value).toEqual({
          num: 42,
          bigStr: "9007199254740993123",
          nanOk: true,
          infOk: true,
          dtIso: "2026-12-04T10:00:00.000Z",
          reOk: true,
          u8Arr: [1, 2, 254, 255],
          mpVal: [1, 2],
          stHas: true,
          esc: { __cm_pt: "literal-value", ok: true },
          nullProtoOk: true,
          closType: "undefined",
          trapType: "undefined",
          keptRes: 11,
        });

        // 3. Simulate memory_hard_cap: prepareCheckpoint returns gap WITH fallbackPrepared; committing & restarting migrates data cleanly
        const fallbackTiming: CheckpointPrepareTimings = {};
        const hardCapPrep = await coord.prepareCheckpoint({
          vm: init2.vm,
          sessionId: "sess-port",
          cellCallId: "c2",
          invocationNonce: "n2",
          context: init2.context,
          memoryStats: { ...memory, linearMemoryBytes: 70 * 1024 * 1024, exceedsHardCap: true },
          vars: check.vars ?? [],
          bridgeSealed: true,
          guestQuiescent: true,
        }, fallbackTiming);
        expect(fallbackTiming.fallbackPortableRpcMs).toBeGreaterThanOrEqual(fallbackTiming.fallbackPortableExportMs!);
        expect(fallbackTiming.storeGzipMs).toBeGreaterThan(0);
        expect(fallbackTiming).not.toHaveProperty("snapshotSerializeMs");
        expect(fallbackTiming).not.toHaveProperty("snapshotGzipMs");
        expect(hardCapPrep.kind).toBe("gap");
        if (hardCapPrep.kind !== "gap" || !hardCapPrep.fallbackPrepared) {
          throw new Error("Expected gap with fallbackPrepared");
        }
        expect(hardCapPrep.banner).toContain("checkpoint skipped (memory_hard_cap)");
        expect(hardCapPrep.banner).toContain("forget.all()");
        const comm2 = await coord.commitCheckpoint(hardCapPrep.fallbackPrepared, "result-c2");
        expect(comm2.kind).toBe("committed");
      } finally {
        await init2.vm.dispose();
      }

      // Restart after memory_hard_cap dataOnly commit
      const branch2 = [...branch1, assistant("c2"), result("c2")];
      const init3 = await coord.initialize({
        sessionId: "sess-port",
        branchEntries: branch2,
        keepEntries: [set("keptAdd", "(x) => x + 1")],
        rewriterHash: "rev-v2",
        trustContext: { scope: "trusted" },
      });
      try {
        expect(init3.kind).toBe("fresh");
        if (init3.kind === "fresh") {
          expect(init3.reason).toBe("memory_hard_cap");
          expect(init3.migratedVarNames).toContain("num");
        }
        const r3 = await init3.vm.runCell({ source: `return { num, kept: keptAdd(1) };` });
        expect(r3.ok).toBe(true);
        expect(r3.value).toEqual({ num: 42, kept: 2 });
      } finally {
        await init3.vm.dispose();
      }

      // 4. Security boundaries: trustContext_mismatch and unpaired_codemode_call MUST NOT migrate portable data
      const initWrongTrust = await coord.initialize({
        sessionId: "sess-port",
        branchEntries: branch2,
        keepEntries: [],
        rewriterHash: "rev-v2",
        trustContext: { scope: "untrusted" },
      });
      try {
        expect(initWrongTrust.kind).toBe("fresh");
        if (initWrongTrust.kind === "fresh") {
          expect(initWrongTrust.reason).toBe("trustContext_mismatch");
          expect(initWrongTrust.migratedVarNames).toBeUndefined();
        }
        const rT = await initWrongTrust.vm.runCell({ source: `return typeof num;` });
        expect(rT.value).toBe("undefined");
      } finally {
        await initWrongTrust.vm.dispose();
      }

      const initUnpaired = await coord.initialize({
        sessionId: "sess-port",
        branchEntries: [...branch2, assistant("c3-unpaired")],
        keepEntries: [],
        rewriterHash: "rev-v2",
        trustContext: { scope: "trusted" },
      });
      try {
        expect(initUnpaired.kind).toBe("fresh");
        if (initUnpaired.kind === "fresh") {
          expect(initUnpaired.reason).toBe("unpaired_codemode_call");
          expect(initUnpaired.migratedVarNames).toBeUndefined();
        }
        const rU = await initUnpaired.vm.runCell({ source: `return typeof num;` });
        expect(rU.value).toBe("undefined");
      } finally {
        await initUnpaired.vm.dispose();
      }

      // 5. purgeSession & purgeAll remove portable blobs, staged files, AND interrupted `.tmp-*` files
      const { createHash } = await import("node:crypto");
      const sessHashBuf = Buffer.from(createHash("sha256").update("sess-port").digest("hex"), "hex");
      const orphanTmp = join(snapDir, "portable", "staged", ".tmp-99999-deadbeef");
      await writeFile(orphanTmp, Buffer.concat([sessHashBuf, Buffer.from("interrupted-cipher")]));
      await store.purgeSession("sess-port");
      expect(await readdir(join(snapDir, "portable", "blobs"))).toEqual([]);
      expect(await readdir(join(snapDir, "portable", "staged"))).toEqual([]);

      // 6. Review regressions (A10/A11/A12/B4/INC2): Object.prototype.toJSON immunity, UTF-8 4MiB cap, Proxy array getter immunity, Track A precedence, and 1h dataOnly staged TTL
      const storeReg = new SnapshotStore({ baseDir: join(root, "snap-reg"), keyStore });
      const coordReg = new ContinuityCoordinator({ snapshots: "on", snapshotStore: storeReg });
      const initR = await coordReg.initialize({
        sessionId: "sess-reg",
        branchEntries: [],
        keepEntries: [],
        rewriterHash: "r1",
        trustContext: "t",
      });
      try {
        const resR = await initR.vm.runCell({
          source: `
            const clash = 12345;
            const okVal = 7;
            const bigCn = "汉".repeat(1500000); // 4.5MB UTF-8 > 4MiB cap
            return okVal;
          `,
        });
        expect(resR.ok, resR.error).toBe(true);
        const exported = await initR.vm.exportPortableData();
        expect(Buffer.byteLength(exported.payloadJson, "utf8")).toBeLessThanOrEqual(4 * 1024 * 1024);
        const parsed = JSON.parse(exported.payloadJson) as { entries: Array<{ name: string }>; dropped: string[] };
        expect(parsed.entries.map((e) => e.name)).toContain("okVal");
        expect(parsed.entries.map((e) => e.name)).toContain("clash");
        expect(parsed.dropped).toContain("bigCn");

        // Stage & commit dataOnly with Track A clash check
        const prepReg = await coordReg.prepareCheckpoint({
          vm: initR.vm,
          sessionId: "sess-reg",
          cellCallId: "rc1",
          invocationNonce: "rn1",
          context: initR.context,
          memoryStats: { ...memory, linearMemoryBytes: 70 * 1024 * 1024, exceedsHardCap: true },
          vars: resR.vars ?? [],
          bridgeSealed: true,
          guestQuiescent: true,
        });
        expect(prepReg.kind).toBe("gap");
        if (prepReg.kind === "gap" && prepReg.fallbackPrepared) {
          expect(await coordReg.commitCheckpoint(prepReg.fallbackPrepared, "result-rc1")).toMatchObject({ kind: "committed" });
        }

        // INC2: 2h-old dataOnly staged file must be rejected by commitSnapshotMapping
        const mOld = { ...metadata, cellCallId: "old-data" };
        await storeReg.stageSnapshot({
          sessionId: "sess-reg",
          invocationNonce: "old-d-1",
          metadata: mOld,
          portableDataJson: '{"v":1,"entries":[],"dropped":[]}',
          dataOnly: true,
        });
        const oldPath = join(root, "snap-reg", "portable", "staged", "old-d-1.enc");
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
        await utimes(oldPath, twoHoursAgo, twoHoursAgo);
        await expect(
          storeReg.commitSnapshotMapping({
            ...mOld,
            sessionId: "sess-reg",
            branchEntryId: "result-old-d",
            invocationNonce: "old-d-1",
            dataOnly: true,
            dataOnlyReason: "memory_hard_cap",
          }),
        ).rejects.toThrow(/expired/i);
      } finally {
        await initR.vm.dispose();
      }

      // A12: Fresh VM with Track A keep("clash", ...) MUST NOT let portable data overwrite `clash`
      const initTrackA = await coordReg.initialize({
        sessionId: "sess-reg",
        branchEntries: [assistant("rc1"), result("rc1")],
        keepEntries: [set("clash", "(x) => x * 2")],
        rewriterHash: "r1",
        trustContext: "t",
      });
      try {
        expect(initTrackA.kind).toBe("fresh");
        if (initTrackA.kind === "fresh") {
          expect(initTrackA.migratedVarNames).toContain("okVal");
          expect(initTrackA.migratedVarNames).not.toContain("clash");
        }
        const checkA12 = await initTrackA.vm.runCell({ source: `return { clashRes: clash(21), okVal };` });
        expect(checkA12.ok, checkA12.error).toBe(true);
        expect(checkA12.value).toEqual({ clashRes: 42, okVal: 7 });
      } finally {
        await initTrackA.vm.dispose();
      }

      // Real SnapshotStore commit failure preserves bounded errorDetail on CheckpointGap (no monkey-patching)
      const missingCommit = await coordReg.commitCheckpoint(
        {
          kind: "staged",
          sessionId: "sess-reg",
          invocationNonce: "never-staged-nonce",
          metadata: {
            fingerprints: initTrackA.info.fingerprints,
            rewriterHash: "r1",
            trustContext: "t",
            branchHelpersHash: "bh",
            personalLibHash: "pl",
            cellCallId: "rc-missing",
            memoryStats: initTrackA.info.memoryStats,
            vars: [],
          },
        },
        "result-missing",
      );
      expect(missingCommit.kind).toBe("gap");
      if (missingCommit.kind === "gap") {
        expect(missingCommit.reason).toBe("snapshot_commit_failed");
        expect(missingCommit.errorDetail).toMatch(/staged|missing|not found/i);
      }
    });
  });

  test("formatBannerVarList caps noisy variable lists at 20 and only appends call vars() for live lists", () => {
    expect(formatBannerVarList([])).toBe("none");
    const twenty = Array.from({ length: 20 }, (_, i) => `v${i + 1}`);
    expect(formatBannerVarList(twenty, { live: true })).toBe(twenty.join(", "));
    const many = Array.from({ length: 25 }, (_, i) => `v${i + 1}`);
    expect(formatBannerVarList(many, { live: true })).toBe(`${twenty.join(", ")} … (+5 more; call vars())`);
    expect(formatBannerVarList(many)).toBe(`${twenty.join(", ")} … (+5 more)`);
  });
});
