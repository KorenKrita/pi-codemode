import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HOST_GLOBAL_NAME_SET,
  SessionController,
  VmClient,
  buildCodemodeLoadout,
  createPiCodemodeExtension,
  help,
  resolveCodemodeConfig,
} from "../src/index.ts";
import { buildTrackAInstallScripts, installTrackAIntoVm } from "../src/continuity/branch-helpers.ts";
import { PersonalLibraryStore } from "../src/continuity/library.ts";
import { validateKeepHelper, validatePureFunctionSource } from "../src/continuity/keep-ast.ts";

function makeMemKeyStore() {
  const memKey = randomBytes(32);
  return {
    available: true,
    backendName: "memory-test",
    async getOrCreateKey() {
      return memKey;
    },
    async readKey() {
      return memKey;
    },
    async deleteKey() {},
  };
}

function makeUnavailableKeyStore() {
  return {
    available: false,
    backendName: "unavailable-test",
    async getOrCreateKey(): Promise<Buffer> {
      const { KeyStoreUnavailableError } = await import("../src/crypto/index.ts");
      throw new KeyStoreUnavailableError("keychain locked", process.platform);
    },
    async readKey(): Promise<Buffer> {
      const { KeyStoreUnavailableError } = await import("../src/crypto/index.ts");
      throw new KeyStoreUnavailableError("keychain locked", process.platform);
    },
    async deleteKey() {},
  };
}

function createHarness(cwd: string, settings: Record<string, unknown>, extraTools: Array<{ name: string; description?: string; parameters?: unknown; execute: (args: unknown) => unknown }> = []) {
  let branch: any[] = [];
  let seq = 1;
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    registerTool() {},
    on(event: string, fn: (...args: any[]) => any) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    appendEntry(customType: string, data: unknown) {
      branch.push({ id: `e${seq++}`, type: "custom", customType, data });
    },
    sendMessage() {},
    getAllTools() {
      return extraTools.map((t) => ({ name: t.name, description: t.description ?? "", parameters: t.parameters ?? {} }));
    },
    getActiveTools() {
      return ["codemode", ...extraTools.map((t) => t.name)];
    },
  } as any;

  const sessionManager = {
    getSessionId: () => "sess-compact-test",
    getLeafId: () => branch.at(-1)?.id ?? "root",
    getBranch: () => branch,
    getEntries: () => branch,
  };

  const makeCtx = () =>
    ({
      cwd,
      sessionManager,
      tools: extraTools.map((t) => ({
        name: t.name,
        description: t.description ?? "",
        parameters: t.parameters ?? { type: "object", properties: {} },
      })),
      async executeTool(name: string, args: unknown) {
        const tool = extraTools.find((t) => t.name === name);
        if (!tool) return { isError: true, result: { content: [{ type: "text", text: `unknown tool ${name}` }] } };
        const res = await tool.execute(args);
        return { isError: false, durationMs: 1, result: res };
      },
      ui: {
        notify() {},
        async confirm() {
          return true;
        },
      },
    }) as any;

  return {
    pi,
    listeners,
    setBranch(next: any[]) {
      branch = next;
    },
    pushBranch(entry: any) {
      branch.push(entry);
    },
    getBranch: () => branch,
    makeCtx,
    config: resolveCodemodeConfig(settings),
  };
}

describe("Part 1: recycle() removal, forget.all(opts?), graph-preserving compaction, and ephemeral <codemode_vm>", () => {
  test("recycle() is completely removed from guest globals, reserved names, help(), and loadout", async () => {
    expect(HOST_GLOBAL_NAME_SET.has("recycle" as any)).toBe(false);
    const loadout = buildCodemodeLoadout({
      declared: [],
      callable: [],
      registered: [],
      getExposure: () => undefined,
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    });
    expect(loadout.description).not.toContain("recycle");
    const emptyCatalog = { callable: [], keptHelpers: [], personalHelpers: [] };
    const helpAll = help(undefined, emptyCatalog);
    const helpState = help("state", emptyCatalog);
    expect(helpAll).not.toContain("recycle");
    expect(helpState).not.toContain("recycle");
    expect(helpState).toContain("forget.all(opts?: { includeKept?: boolean })");

    const vm = new VmClient();
    try {
      const res = await vm.runCell({ source: "return { recycleType: typeof recycle };" });
      expect(res.ok, res.error).toBe(true);
      expect(res.value).toEqual({ recycleType: "undefined" });
    } finally {
      await vm.dispose();
    }
  });

  test("graph-preserving in-worker compaction preserves shared refs, cycles, Date/RegExp, shared ArrayBuffers, Errors, _, custom globalThis, and Track A helpers while shrinking linear memory", async () => {
    const vm = new VmClient();
    try {
      await vm.ensureStarted();
      const keptSpec = validateKeepHelper("doubleVal", "(n) => n * 2", new Set());
      expect(keptSpec.ok).toBe(true);
      if (!keptSpec.ok) throw new Error(keptSpec.error);
      const activeKeep = new Map([
        ["doubleVal", { name: "doubleVal", source: keptSpec.canonicalSource, sha256: keptSpec.sha256, revision: 1 }],
      ]);
      const persSpec = validateKeepHelper("tripleVal", "(n) => n * 3", new Set());
      if (!persSpec.ok) throw new Error(persSpec.error);
      const personalHelpers = [{ name: "tripleVal", source: persSpec.canonicalSource, sha256: persSpec.sha256 }];

      const inst = await installTrackAIntoVm(vm, activeKeep, personalHelpers);
      expect(inst.quarantined).toEqual([]);

      // Build rich cyclic + shared-ref + binary + Error + custom globalThis state, plus a 40 MiB transient allocation
      const setup = await vm.runCell({
        source: `
          {
            // Transient bloat to push linear memory > 40 MiB
            const junk = new Uint8Array(40 * 1024 * 1024);
            junk[0] = 7;
          }
          const shared = { label: "core", count: 42 };
          const alias = shared;
          const cyclicObj = { name: "root" };
          cyclicObj.self = cyclicObj;
          cyclicObj.shared = shared;

          const cyclicArr = [1, 2];
          cyclicArr.push(cyclicArr);

          const cyclicMap = new Map();
          cyclicMap.set("self", cyclicMap);
          cyclicMap.set(cyclicObj, shared);

          const cyclicSet = new Set([shared]);
          cyclicSet.add(cyclicSet);

          const frozen = Object.freeze({ tag: "immutable", n: 9 });
          const nullProto = Object.assign(Object.create(null), { k: "v" });

          const dt = new Date("2026-12-09T12:34:56.789Z");
          const re = /foo\\d+/gi;
          re.lastIndex = 5;

          const ab = new ArrayBuffer(16);
          const u8 = new Uint8Array(ab, 0, 8);
          u8.set([10, 20, 30, 40, 50, 60, 70, 80]);
          const i32 = new Int32Array(ab, 8, 2);
          i32[0] = 0x12345678;
          i32[1] = -99;
          const dv = new DataView(ab, 4, 8);

          const rootErr = new TypeError("root failure");
          rootErr.code = "E_ROOT";
          const outerErr = new RangeError("outer failure", { cause: rootErr });
          outerErr.exitCode = 42;
          const aggErr = new AggregateError([rootErr, outerErr], "combined");

          const specials = [undefined, null, NaN, Infinity, -Infinity, -0, 123456789012345678901234567890n];

          globalThis.myCustomGlobal = shared;
          Object.defineProperty(globalThis, "roGlobal", { value: "locked", writable: false, enumerable: true, configurable: true });

          return shared;
        `,
      });
      expect(setup.ok, setup.error).toBe(true);
      expect(setup.memoryStats.linearMemoryBytes).toBeGreaterThan(32 * 1024 * 1024);

      const built = buildTrackAInstallScripts(activeKeep, personalHelpers);
      const compactRes = await vm.compactVm({
        maxBytes: 48 * 1024 * 1024,
        trackAScripts: built.scripts.map((s) => s.script),
      });

      expect(compactRes.compacted).toBe(true);
      expect(compactRes.afterLinearBytes).toBeLessThan(12 * 1024 * 1024);
      expect(compactRes.memoryStats.bloatDetected).toBe(false);
      expect(compactRes.memoryStats.peakAllocatedBytes).toBeLessThan(8 * 1024 * 1024);

      const verify = await vm.runCell({
        source: `
          const roDesc = Object.getOwnPropertyDescriptor(globalThis, "roGlobal");
          return {
            sharedIdentity: shared === alias && alias === _ && globalThis.myCustomGlobal === shared && cyclicObj.shared === shared,
            cyclicObjOk: cyclicObj.self === cyclicObj && cyclicObj.name === "root",
            cyclicArrOk: cyclicArr[0] === 1 && cyclicArr[2] === cyclicArr,
            cyclicMapOk: cyclicMap.get("self") === cyclicMap && cyclicMap.get(cyclicObj) === shared,
            cyclicSetOk: cyclicSet.has(shared) && cyclicSet.has(cyclicSet),
            frozenOk: Object.isFrozen(frozen) && frozen.tag === "immutable",
            nullProtoOk: Object.getPrototypeOf(nullProto) === null && nullProto.k === "v",
            dateOk: dt instanceof Date && dt.toISOString() === "2026-12-09T12:34:56.789Z",
            reOk: re instanceof RegExp && re.source === "foo\\\\d+" && re.flags === "gi" && re.lastIndex === 5,
            sharedAbOk: u8.buffer === ab && i32.buffer === ab && dv.buffer === ab && u8[0] === 10 && i32[0] === 0x12345678 && i32[1] === -99 && dv.getUint8(0) === 50,
            errOk:
              rootErr instanceof TypeError &&
              rootErr.message === "root failure" &&
              rootErr.code === "E_ROOT" &&
              outerErr instanceof RangeError &&
              outerErr.cause === rootErr &&
              outerErr.exitCode === 42 &&
              aggErr instanceof AggregateError &&
              aggErr.errors.length === 2 &&
              aggErr.errors[0] === rootErr &&
              aggErr.errors[1] === outerErr,
            specialsOk:
              specials[0] === undefined &&
              specials[1] === null &&
              Number.isNaN(specials[2]) &&
              specials[3] === Infinity &&
              specials[4] === -Infinity &&
              Object.is(specials[5], -0) &&
              specials[6] === 123456789012345678901234567890n,
            roGlobalOk: roDesc?.value === "locked" && roDesc?.writable === false,
            keptOk: doubleVal(21) === 42 && personal.tripleVal(7) === 21 && vars().find((v) => v.name === "doubleVal")?.kept === true,
          };
        `,
      });
      expect(verify.ok, verify.error).toBe(true);
      expect(verify.value).toEqual({
        sharedIdentity: true,
        cyclicObjOk: true,
        cyclicArrOk: true,
        cyclicMapOk: true,
        cyclicSetOk: true,
        frozenOk: true,
        nullProtoOk: true,
        dateOk: true,
        reOk: true,
        sharedAbOk: true,
        errOk: true,
        specialsOk: true,
        roGlobalOk: true,
        keptOk: true,
      });
    } finally {
      await vm.dispose();
    }
  });

  test("compaction safety refusals: closures, getters (never invoked), non-enumerable/Symbol keys, and mutated built-in prototypes keep live VM completely intact", async () => {
    // 1. Closure, getter, non-enumerable, Symbol own keys -> refuses with blockers & keeps live VM untouched
    const vm1 = new VmClient();
    try {
      const r1 = await vm1.runCell({
        source: `
          { const junk = new Uint8Array(36 * 1024 * 1024); junk[0] = 1; }
          let getterCalls = 0;
          const closureFn = (() => { let n = 10; return () => ++n; })();
          const getterObj = Object.defineProperty({}, "x", {
            enumerable: true,
            get() { getterCalls++; return 99; },
          });
          const hiddenObj = Object.defineProperty({ a: 1 }, "secret", { value: 2, enumerable: false });
          const symObj = { [Symbol("k")]: 3 };
          return "ready";
        `,
      });
      expect(r1.ok, r1.error).toBe(true);
      const c1 = await vm1.compactVm();
      expect(c1.compacted).toBe(false);
      expect(c1.reason).toBe("unportable");
      expect(c1.blockers).toContain("closureFn");
      expect(c1.blockers).toContain("getterObj");
      expect(c1.blockers).toContain("hiddenObj");
      expect(c1.blockers).toContain("symObj");

      // Verify live VM state is completely intact and getter was NEVER invoked!
      const check1 = await vm1.runCell({
        source: `return { getterCalls, next: closureFn(), secret: hiddenObj.secret };`,
      });
      expect(check1.ok, check1.error).toBe(true);
      expect(check1.value).toEqual({ getterCalls: 0, next: 11, secret: 2 });
    } finally {
      await vm1.dispose();
    }

    // 2. Mutated built-in prototype (including Array.prototype.toJSON) -> refuses with prototype_mutated
    const vm2 = new VmClient();
    try {
      const r2 = await vm2.runCell({
        source: `
          { const junk = new Uint8Array(36 * 1024 * 1024); junk[0] = 1; }
          Array.prototype.toJSON = () => "tampered";
          const arr = [1, 2, 3];
          return arr.length;
        `,
      });
      expect(r2.ok, r2.error).toBe(true);
      const c2 = await vm2.compactVm();
      expect(c2.compacted).toBe(false);
      expect(c2.reason).toBe("prototype_mutated");

      // Sidecar exportPortableData must ALSO be immune to Array.prototype.toJSON tampering!
      const port = await vm2.exportPortableData();
      expect(port.payloadJson).not.toContain("tampered");
      const parsed = JSON.parse(port.payloadJson) as { entries: Array<{ name: string }> };
      expect(parsed.entries.map((e) => e.name)).toContain("arr");
    } finally {
      await vm2.dispose();
    }
  });

  test("forget(name) and transient >32 MiB bloat automatically compact post-cell and stage clean snapshots", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-autocompact-"));
    const settings = { codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const h = createHarness(dir, settings);
    const ctrl = new SessionController(h.pi, h.config, { keyStore: makeMemKeyStore() });
    const ctx = h.makeCtx();
    try {
      // 1. Allocate 24 MiB binding, then forget("big") -> triggers post-cell compaction (> 16 MiB + forgetUsed)
      h.pushBranch({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `const keepMe = { ok: true }; const big = new Uint8Array(24 * 1024 * 1024); big[0] = 9; return big.byteLength;`,
        undefined,
        ctx,
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.cellExec!.memoryStats.linearMemoryBytes).toBeGreaterThan(20 * 1024 * 1024);
      h.pushBranch({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } });
      await ctrl.handleTurnEnd(["tr1"], ctx, "a1");

      h.pushBranch({ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] } });
      const r2 = await ctrl.executeCodemodeCall("c2", `return forget("big");`, undefined, ctx);
      expect(r2.ok, r2.text).toBe(true);
      // Post-cell auto-compaction shrunk linear memory dramatically!
      expect(r2.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);
      expect(ctrl.projectEphemeralContext([{ role: "toolResult", content: r2.text }])).toBeUndefined();
      h.pushBranch({ id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "codemode" } });
      await ctrl.handleTurnEnd(["tr2"], ctx, "a2");

      // 2. Transient 40 MiB allocation inside block scope -> auto-compacts (> 32 MiB && postGc < linear/2)
      h.pushBranch({ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode" }] } });
      const r3 = await ctrl.executeCodemodeCall(
        "c3",
        `{ const tmp = new Uint8Array(40 * 1024 * 1024); tmp[1] = 3; } return keepMe;`,
        undefined,
        ctx,
      );
      expect(r3.ok, r3.text).toBe(true);
      expect(JSON.parse(r3.text)).toEqual({ ok: true });
      expect(r3.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);
      expect(r3.cellExec!.memoryStats.bloatDetected).toBe(false);
    } finally {
      await ctrl.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function withCheckpoints(check: (run: (code: string) => ReturnType<SessionController["executeCodemodeCall"]>, ctrl: SessionController) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-scratch-"));
    const h = createHarness(dir, { codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const ctrl = new SessionController(h.pi, h.config, { keyStore: makeMemKeyStore() });
    const ctx = h.makeCtx();
    let seq = 0;
    const run = async (code: string) => {
      const id = `c${++seq}`;
      h.pushBranch({ id: `a${seq}`, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "codemode" }] } });
      const result = await ctrl.executeCodemodeCall(id, code, undefined, ctx);
      expect(result.ok, result.text).toBe(true);
      h.pushBranch({ id: `r${seq}`, type: "message", message: { role: "toolResult", toolCallId: id, toolName: "codemode" } });
      await ctrl.handleTurnEnd([`r${seq}`], ctx, `a${seq}`);
      return result;
    };
    try {
      await check(run, ctrl);
    } finally {
      await ctrl.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("checkpoint scratch space does not cause repeated compaction of stable bindings", async () => {
    await withCheckpoints(async (run, ctrl) => {
      await run(`const rows = Array.from({length: 23000}, (_, i) => ({id:i, text:'中文测试'+i})); return rows.length`);
      const vm = (ctrl as any).vm as VmClient;
      const compact = vm.compactVm.bind(vm);
      let attempts = 0;
      vm.compactVm = (...args) => { attempts++; return compact(...args); };
      await run(`{ const junk = new Uint8Array(35 * 1024 * 1024); junk[0] = 1; } return rows.length`);
      expect(attempts).toBe(1);
      expect((await run(`return rows[22999].text`)).text).toContain("中文测试22999");
      expect(attempts).toBe(1);
      const released = await run(`return forget('rows')`);
      expect(attempts).toBe(2);
      expect(released.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);
    });
  }, 15000);

  test("large text export does not count as guest memory growth", async () => {
    await withCheckpoints(async (run, ctrl) => {
      const title = "产品描述".repeat(25);
      await run(`const rows = Array.from({length:35000}, (_,i) => ${JSON.stringify(title)}+i); return rows.length`);
      const vm = (ctrl as any).vm as VmClient;
      const compact = vm.compactVm.bind(vm);
      let attempts = 0;
      vm.compactVm = (...args) => { attempts++; return compact(...args); };
      await run(`{ const junk = new Uint8Array(35 * 1024 * 1024); } return rows.length`);
      expect(attempts).toBe(1);
      const read = await run(`return [rows[0], rows.at(-1), rows.length]`);
      expect(JSON.parse(read.text)).toEqual([title+"0", title+"34999", 35000]);
      expect(attempts).toBe(1);
    });
  }, 15000);

  test("replacing a blocker retries compaction after a previous successful rebuild", async () => {
    await withCheckpoints(async (run) => {
      await run(`const rows = Array.from({length:23000}, (_,i) => ({id:i,text:'中文测试'+i})); const staging = rows.slice(0,100);`);
      await run(`{ const junk = new Uint8Array(35 * 1024 * 1024); } return rows.length`);
      const blocked = await run(`forget('staging'); let inc = (() => { let n = 40; return () => ++n; })(); return inc()`);
      expect(blocked.text).toBe("41");
      expect((await run(`return inc()`)).text).toBe("42");
      const unlocked = await run(`inc = 99; return inc`);
      expect(unlocked.text).toBe("99");
      expect(unlocked.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(blocked.cellExec!.memoryStats.linearMemoryBytes);
    });
  }, 15000);

  test("replacement VM compacts independently after its predecessor stopped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-replace-"));
    const h = createHarness(dir, { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } });
    const ctrl = new SessionController(h.pi, h.config, { keyStore: makeMemKeyStore() });
    const ctx = h.makeCtx();
    try {
      const first = await ctrl.executeCodemodeCall("c1", `const rows = Array.from({length:23000}, (_,i) => ({id:i,text:'中文测试'+i}));
        { const junk = new Uint8Array(40 * 1024 * 1024); } return rows.length`, undefined, ctx);
      expect(first.text).toBe("23000");
      expect(first.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(32 * 1024 * 1024);
      await ((ctrl as any).vm as VmClient).dispose();
      const fresh = await ctrl.executeCodemodeCall("c2", `{ const junk = new Uint8Array(34 * 1024 * 1024); } return typeof rows`, undefined, ctx);
      expect(fresh.text).toBe("undefined");
      expect(fresh.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);
    } finally {
      await ctrl.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("forget.all(opts?) validates options, clears synchronously, preserves keep() by default, rebuilds even on later throw, and respects barrier ordering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-forgetall-"));
    const settings = {
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        toolAdapters: [
          { tool: "acm_graft", namespace: "acm", method: "graft", kind: "barrier" },
        ],
      },
    };
    const h = createHarness(dir, settings, [
      {
        name: "acm_graft",
        description: "barrier test tool",
        parameters: { type: "object", properties: { preserveVm: { type: "boolean" } } },
        execute(args: any) {
          return {
            content: [{ type: "text", text: "graft staged" }],
            details: { preserveVm: Boolean(args?.preserveVm) },
          };
        },
      },
    ]);
    const ctrl = new SessionController(h.pi, h.config, { keyStore: makeMemKeyStore() });
    const ctx = h.makeCtx();
    try {
      // Invalid option check
      const bad1 = await ctrl.executeCodemodeCall("f-bad1", `forget.all("nope");`, undefined, ctx);
      expect(bad1.ok).toBe(false);
      expect(bad1.cellExec?.errorCode).toBe("INVALID_OPTION");

      const bad2 = await ctrl.executeCodemodeCall("f-bad2", `forget.all({ includeKept: "yes" });`, undefined, ctx);
      expect(bad2.ok).toBe(false);
      expect(bad2.cellExec?.errorCode).toBe("INVALID_OPTION");

      // Create var, globalThis prop, _, keep() helper, and 40 MiB bloat
      const s1 = await ctrl.executeCodemodeCall(
        "f1",
        `
          await keep("inc", (x) => x + 1);
          const x = 10;
          const big = new Uint8Array(40 * 1024 * 1024);
          globalThis.extraProp = "hello";
          return { seed: inc(x), len: big.byteLength };
        `,
        undefined,
        ctx,
      );
      expect(s1.ok, s1.text).toBe(true);

      // Default forget.all(): synchronously clears vars, _, extraProp; preserves inc(); then throws -> STILL rebuilds clean VM!
      const s2 = await ctrl.executeCodemodeCall(
        "f2",
        `
          const cleared = forget.all();
          if (typeof globalThis.extraProp !== "undefined") throw new Error("extraProp not cleared sync");
          if (typeof _ !== "undefined") throw new Error("_ not cleared sync");
          if (typeof inc !== "function") throw new Error("kept helper cleared unexpectedly");
          if (!cleared.includes("x") || cleared.includes("inc")) throw new Error("bad cleared list: " + JSON.stringify(cleared));
          throw new Error("boom after forget.all");
        `,
        undefined,
        ctx,
      );
      expect(s2.ok).toBe(false);
      expect(s2.text).toContain("boom after forget.all");

      // Next cell sees fresh clean VM (< 12 MiB linear memory), inc() preserved, x / extraProp / _ gone!
      const s3 = await ctrl.executeCodemodeCall(
        "f3",
        `return { incVal: inc(4), xType: typeof x, extraType: typeof globalThis.extraProp, prevType: typeof _ };`,
        undefined,
        ctx,
      );
      expect(s3.ok, s3.text).toBe(true);
      expect(JSON.parse(s3.text)).toEqual({ incVal: 5, xType: "undefined", extraType: "undefined", prevType: "undefined" });
      expect(s3.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);

      // forget.all({ includeKept: true }) removes kept helper too
      const s4 = await ctrl.executeCodemodeCall("f4", `return forget.all({ includeKept: true });`, undefined, ctx);
      expect(s4.ok, s4.text).toBe(true);
      expect(JSON.parse(s4.text)).toContain("inc");

      const s5 = await ctrl.executeCodemodeCall("f5", `return { incType: typeof inc, vars: vars() };`, undefined, ctx);
      expect(s5.ok, s5.text).toBe(true);
      expect(JSON.parse(s5.text)).toEqual({ incType: "undefined", vars: [] });

      // Barrier interaction: forget.all() BEFORE acm.graft() -> barrier governs new branch, post-barrier const persists!
      const s6 = await ctrl.executeCodemodeCall(
        "f6",
        `
          forget.all();
          await acm.graft({ preserveVm: false });
          const postVar = 777;
          return postVar;
        `,
        undefined,
        ctx,
      );
      expect(s6.ok, s6.text).toBe(true);
      expect(s6.forgetAllRequested).toBe(false);
      const s7 = await ctrl.executeCodemodeCall("f7", `return postVar;`, undefined, ctx);
      expect(s7.ok, s7.text).toBe(true);
      expect(s7.text).toBe("777");

      // Barrier interaction: forget.all() AFTER acm.graft() -> rebuilds post-cell and keeps barrierHasPostState = false
      const s8 = await ctrl.executeCodemodeCall(
        "f8",
        `
          await acm.graft({ preserveVm: false });
          const ephemeralPost = 1;
          forget.all();
          return "done";
        `,
        undefined,
        ctx,
      );
      expect(s8.ok, s8.text).toBe(true);
      expect(s8.forgetAllRequested).toBe(true);
      expect((ctrl as any).barrierHasPostState).toBe(false);
    } finally {
      await ctrl.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ephemeral <codemode_vm>: blocker reporting, persistent checkpoint errors, one-shot loss lifecycle, idempotency, ACM coexistence, and message targeting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-ephemeral-"));
    const settings = { codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const h = createHarness(dir, settings);
    const ctrl = new SessionController(h.pi, h.config, { keyStore: makeMemKeyStore() });
    const ctx = h.makeCtx();
    try {
      // 1. Closure + 68 MiB bloat -> auto-compaction blocked by closure -> <codemode_vm> names exact blocker!
      h.pushBranch({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `
          { const junk = new Uint8Array(68 * 1024 * 1024); junk[0] = 1; }
          const blockerFn = (() => { let n = 0; return () => ++n; })();
          return blockerFn();
        `,
        undefined,
        ctx,
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.text).toBe("1"); // zero persisted banner!

      const priorUser = { role: "user", content: "hello" };
      const toolMsg = { role: "toolResult", content: [{ type: "text", text: r1.text }], __acmViewInjected: true };
      const sysUpdate = { role: "system", toolsAdded: [{ name: "foo" }] };
      const customMsg = { role: "custom", content: "ui-only" };
      const msgs = [priorUser, toolMsg, sysUpdate, customMsg];

      // Targets toolResult behind trailing system tool-update + custom messages, coexists with __acmViewInjected
      const p1 = ctrl.projectEphemeralContext(msgs);
      expect(p1).toBeDefined();
      expect(p1!.messages[0]).toBe(priorUser); // prior messages untouched
      expect(p1!.messages[1]).not.toBe(toolMsg); // cloned
      expect((toolMsg.content as any[]).length).toBe(1); // original unmutated
      const injectedMsg = p1!.messages[1] as any;
      expect(injectedMsg.__cmVmViewInjected).toBe(true);
      expect(injectedMsg.__acmViewInjected).toBe(true);
      const injectedText = injectedMsg.content[1].text as string;
      expect(injectedText).toContain("<codemode_vm>");
      expect(injectedText).toContain("blockerFn");
      expect(injectedText).toContain("forget(name)");

      // Idempotent on re-entry
      expect(ctrl.projectEphemeralContext(p1!.messages)).toBeUndefined();

      // Forgetting the blocker automatically compacts VM and clears <codemode_vm>!
      const r2 = await ctrl.executeCodemodeCall("c2", `return forget("blockerFn");`, undefined, ctx);
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);
      expect(ctrl.projectEphemeralContext([{ role: "toolResult", content: r2.text }])).toBeUndefined();

      // 2. One-shot loss notice survives turn #1 turn_end (before shown), shows in context_with_system, and clears on turn #2 turn_end!
      (ctrl as any).oneShotVmNotice = { text: "VM restarted (test_loss); lost bindings: foo.", shownInContext: false };
      await ctrl.handleTurnEnd([], ctx); // turn #1 end before LLM sees it -> MUST survive!
      const pLoss1 = ctrl.projectEphemeralContext([{ role: "toolResult", content: "ok" }]);
      expect(pLoss1).toBeDefined();
      expect((pLoss1!.messages[0] as { content: string }).content).toContain("lost bindings: foo");

      // Re-calling on fresh un-projected array BEFORE turn #2 end (e.g. LLM retry) still shows it!
      const pLossRetry = ctrl.projectEphemeralContext([{ role: "toolResult", content: "ok" }]);
      expect(pLossRetry).toBeDefined();

      // Turn #2 end AFTER shownInContext=true -> clears!
      await ctrl.handleTurnEnd([], ctx);
      expect(ctrl.projectEphemeralContext([{ role: "toolResult", content: "ok" }])).toBeUndefined();
    } finally {
      await ctrl.shutdown();
      await rm(dir, { recursive: true, force: true });
    }

    // 3. Persistent key_store_unavailable surfaces in <codemode_vm>, wired via pi.on("context_with_system")
    const dir2 = await mkdtemp(join(tmpdir(), "pi-cm-keystore-err-"));
    const settings2 = { codemode: { snapshots: "on", baseDir: join(dir2, "cm"), jobRunDir: join(dir2, "run") } };
    const h2 = createHarness(dir2, settings2);
    const ctrl2 = new SessionController(h2.pi, h2.config, { keyStore: makeUnavailableKeyStore() });
    const ctx2 = h2.makeCtx();
    try {
      const r = await ctrl2.executeCodemodeCall("k1", `const a = 1; return a;`, undefined, ctx2);
      expect(r.ok, r.text).toBe(true);
      expect(r.text).toBe("1");
      const p = ctrl2.projectEphemeralContext([{ role: "toolResult", content: r.text }]);
      expect(p).toBeDefined();
      expect((p!.messages[0] as { content: string }).content).toContain("key_store_unavailable");
    } finally {
      await ctrl2.shutdown();
      await rm(dir2, { recursive: true, force: true });
    }

    // 4. Verify createPiCodemodeExtension registers context_with_system hook
    const dir3 = await mkdtemp(join(tmpdir(), "pi-cm-ext-hook-"));
    const h3 = createHarness(dir3, { codemode: { snapshots: "off", baseDir: join(dir3, "cm"), jobRunDir: join(dir3, "run") } });
    const ext = createPiCodemodeExtension({ settings: { codemode: { snapshots: "off", baseDir: join(dir3, "cm"), jobRunDir: join(dir3, "run") } } });
    const { controller: extCtrl } = ext(h3.pi);
    try {
      const hookList = h3.listeners.get("context_with_system") ?? [];
      expect(hookList.length).toBe(1);
      expect(hookList[0]!({ messages: [{ role: "user", content: "hi" }] })).toBeUndefined();
      (extCtrl as any).oneShotVmNotice = { text: "VM restarted (test); lost bindings: z.", shownInContext: false };
      const hooked = hookList[0]!({ messages: [{ role: "user", content: "hi" }] });
      expect(hooked).toBeDefined();
      expect(hooked.messages[0].content).toContain("<codemode_vm>");
      expect(hooked.messages[0].content).toContain("lost bindings: z");
    } finally {
      await extCtrl.shutdown();
      await rm(dir3, { recursive: true, force: true });
    }
  });

  test("review regressions (A3, A5): forget('*') does not clear all state, and globalThis-promoted keep() survives default forget.all()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-rev-a3a5-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const h = createHarness(dir, settings);
    const ctrl = new SessionController(h.pi, h.config, { keyStore: makeMemKeyStore() });
    const ctx = h.makeCtx();
    try {
      const r1 = await ctrl.executeCodemodeCall(
        "c1",
        `const tmp = 21;
         globalThis.note = "still";
         globalThis.double = (n) => n * 2;
         await keep("double", globalThis.double);
         return { star: forget("*"), vars: vars().map((v) => v.name) };`,
        undefined,
        ctx,
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(JSON.parse(r1.text)).toEqual({ star: false, vars: ["double"] });

      // After forget("*"), tmp and globalThis.note must STILL survive into the next cell!
      const r2 = await ctrl.executeCodemodeCall(
        "c2",
        `const rows = [1, 2];
         return { tmp, note: globalThis.note, dbl: double(3), rowsLen: rows.length };`,
        undefined,
        ctx,
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(JSON.parse(r2.text)).toEqual({ tmp: 21, note: "still", dbl: 6, rowsLen: 2 });

      // Default forget.all() must preserve double (promoted from globalThis) synchronously & return only non-kept names
      const r3 = await ctrl.executeCodemodeCall(
        "c3",
        `const cleared = forget.all();
         return { cleared, varsAfter: vars().map((v) => ({ name: v.name, kept: v.kept })), dblNow: double(4), noteNow: typeof globalThis.note };`,
        undefined,
        ctx,
      );
      expect(r3.ok, r3.text).toBe(true);
      expect(JSON.parse(r3.text)).toEqual({
        cleared: ["rows", "tmp"],
        varsAfter: [{ name: "double", kept: true }],
        dblNow: 8,
        noteNow: "undefined",
      });

      const r4 = await ctrl.executeCodemodeCall("c4", `return double(5);`, undefined, ctx);
      expect(r4.ok, r4.text).toBe(true);
      expect(JSON.parse(r4.text)).toBe(10);
    } finally {
      await ctrl.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("review regressions (A14, A15, A17, A28, A30): in-place blocker fix, large TypedArray metadata, Track A guard, getter/toJSON silence, and strict UTF-8 portable cap", async () => {
    // A14: Replacing a closure in-place on an existing object without changing var summary still triggers compaction
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-rev-a14-"));
    const settings = { codemode: { snapshots: "off", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const h = createHarness(dir, settings);
    const ctrl = new SessionController(h.pi, h.config, { keyStore: makeMemKeyStore() });
    const ctx = h.makeCtx();
    try {
      const r1 = await ctrl.executeCodemodeCall(
        "b1",
        `let tmp = new Uint8Array(40 * 1024 * 1024); tmp[0] = 1; tmp = null;
         let secret = 9;
         const box = { payload: () => ++secret };
         return 1;`,
        undefined,
        ctx,
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(r1.cellExec!.memoryStats.linearMemoryBytes).toBeGreaterThan(36 * 1024 * 1024);

      const r2 = await ctrl.executeCodemodeCall("b2", `box.payload = 9; return box.payload;`, undefined, ctx);
      expect(r2.ok, r2.text).toBe(true);
      expect(r2.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);
      expect(ctrl.projectEphemeralContext([{ role: "toolResult", content: r2.text }])).toBeUndefined();
    } finally {
      await ctrl.shutdown();
      await rm(dir, { recursive: true, force: true });
    }

    // A15 + A17 + A28 + A30 on VmClient
    const vm = new VmClient();
    try {
      await vm.ensureStarted();
      // A15: large TypedArray (65536) with own metadata must refuse compaction rather than dropping metadata
      await vm.runCell({
        source: `
          let tmp = new Uint8Array(40 * 1024 * 1024); tmp[0] = 1; tmp = null;
          const frame = new Uint8Array(65536);
          frame[5] = 173;
          frame.width = 128;
          frame.height = 128;
          return frame.length;
        `,
      });
      const c15 = await vm.compactVm();
      expect(c15.compacted).toBe(false);
      expect(c15.reason).toBe("unportable");
      const check15 = await vm.runCell({ source: `return [frame.width, frame.height, frame[5]];` });
      expect(check15.value).toEqual([128, 128, 173]);

      // Remove metadata -> plain large view still compacts cleanly!
      await vm.runCell({ source: `delete frame.width; delete frame.height; return frame[5];` });
      const c15Ok = await vm.compactVm();
      expect(c15Ok.compacted).toBe(true);
      expect(c15Ok.afterLinearBytes).toBeLessThan(12 * 1024 * 1024);
      const check15After = await vm.runCell({ source: `return [frame.length, frame[5]];` });
      expect(check15After.value).toEqual([65536, 173]);
    } finally {
      await vm.dispose();
    }

    // A17: compactVm() without trackAScripts refuses when Track A helpers are installed
    const vm17 = new VmClient();
    try {
      await vm17.ensureStarted();
      const v17 = validateKeepHelper("doubleIt", "(n) => n * 2", new Set());
      if (!v17.ok) throw new Error(v17.error);
      const keptMap = new Map([
        ["doubleIt", { name: "doubleIt", source: v17.canonicalSource, sha256: v17.sha256, revision: 1 }],
      ]);
      await installTrackAIntoVm(vm17, keptMap, []);
      await vm17.runCell({
        source: `let tmp = new Uint8Array(40 * 1024 * 1024); tmp[0] = 2; tmp = null; return doubleIt(4);`,
      });
      const c17 = await vm17.compactVm();
      expect(c17.compacted).toBe(false);
      expect(c17.reason).toBe("missing_track_a");
      const after17 = await vm17.runCell({ source: `return doubleIt(6);` });
      expect(after17.value).toBe(12);
    } finally {
      await vm17.dispose();
    }

    // A28: compactVm and exportPortableData must not invoke constructor getter or prototype toJSON
    const vm28 = new VmClient();
    try {
      await vm28.ensureStarted();
      await vm28.runCell({
        source: `
          globalThis.__hookHits = 0;
          const ctorTrap = {};
          Object.defineProperty(ctorTrap, "constructor", {
            get() { globalThis.__hookHits++; return { name: "Trap" }; },
            enumerable: false,
            configurable: true,
          });
          Array.prototype.toJSON = function () { globalThis.__hookHits++; return "hijacked"; };
          Object.prototype.toJSON = function () { globalThis.__hookHits++; return "hijacked"; };
          const samples = [17, 29];
          return globalThis.__hookHits;
        `,
      });
      await vm28.compactVm();
      const exported = await vm28.exportPortableData();
      const hitsRes = await vm28.runCell({ source: `return globalThis.__hookHits;` });
      expect(hitsRes.value).toBe(0);
      expect(JSON.parse(exported.payloadJson).v).toBe(2);
    } finally {
      await vm28.dispose();
    }

    // A30: exportPortableData(maxBytes) strictly obeys UTF-8 maxBytes even when JSON escaping expands strings
    const vm30 = new VmClient();
    try {
      await vm30.ensureStarted();
      await vm30.runCell({
        source: `
          const aSmall = { n: 42 };
          aSmall.self = aSmall;
          const bAlias = aSmall;
          const csvData = '"a","b"\\n'.repeat(12000);
          return csvData.length;
        `,
      });
      const budget = 100 * 1024;
      const exp30 = await vm30.exportPortableData(budget);
      expect(Buffer.byteLength(exp30.payloadJson, "utf8")).toBeLessThanOrEqual(budget);
      const parsed30 = JSON.parse(exp30.payloadJson);
      expect(parsed30.entries.map((e: any) => e.name).sort()).toEqual(["aSmall", "bAlias"]);
      expect(parsed30.dropped).toContain("csvData");
    } finally {
      await vm30.dispose();
    }
  });

  test("review regressions (A33, A35, A38, A39): forget.all checkpoint avoids false loss, personal_library_integrity_failed persists, unshown notice clears on graft, and host sections system update is skipped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-rev-a33-"));
    const keyStore = makeMemKeyStore();
    const settings = { codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };

    // A33: forget.all() with snapshots on commits a clean empty checkpoint -> reopening stays silent
    const h1 = createHarness(dir, settings);
    const ctrl1 = new SessionController(h1.pi, h1.config, { keyStore });
    const ctx1 = h1.makeCtx();
    const sharedBranch: any[] = [];
    try {
      sharedBranch.push({
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] },
      });
      h1.setBranch([...sharedBranch]);
      const r1 = await ctrl1.executeCodemodeCall("c1", `const picked = "keep-then-clear"; return picked;`, undefined, ctx1);
      expect(r1.ok, r1.text).toBe(true);
      sharedBranch.push({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } });
      h1.setBranch([...sharedBranch]);
      await ctrl1.handleTurnEnd(["tr1"], ctx1, "a1");

      sharedBranch.push({
        id: "a2",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] },
      });
      h1.setBranch([...sharedBranch]);
      const r2 = await ctrl1.executeCodemodeCall("c2", `return forget.all();`, undefined, ctx1);
      expect(r2.ok, r2.text).toBe(true);
      sharedBranch.push({ id: "tr2", type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "codemode" } });
      h1.setBranch([...sharedBranch]);
      await ctrl1.handleTurnEnd(["tr2"], ctx1, "a2");
    } finally {
      await ctrl1.shutdown();
    }

    // Reopen session -> must restore clean empty VM with ZERO false loss notice
    const hReopen = createHarness(dir, settings);
    hReopen.setBranch([...sharedBranch]);
    const ctrlReopen = new SessionController(hReopen.pi, hReopen.config, { keyStore });
    const ctxReopen = hReopen.makeCtx();
    try {
      const r3 = await ctrlReopen.executeCodemodeCall("c3", `return { vars: vars(), t: typeof picked };`, undefined, ctxReopen);
      expect(r3.ok, r3.text).toBe(true);
      expect(JSON.parse(r3.text)).toEqual({ vars: [], t: "undefined" });
      expect(ctrlReopen.projectEphemeralContext([{ role: "toolResult", content: r3.text }], ctxReopen)).toBeUndefined();
    } finally {
      await ctrlReopen.shutdown();
    }

    // A35: Partial personal library mismatch keeps personal_library_integrity_failed persistent across subsequent cells
    const libDir = join(dir, "cm", "library");
    const lib = new PersonalLibraryStore(libDir);
    await lib.save("twice", "(n) => n * 2");
    // Corrupt source on disk while keeping manifest pointing to old hash
    await writeFile(join(libDir, "twice.js"), "(n) => n * 3", "utf8");

    const h35 = createHarness(dir, settings);
    const ctrl35 = new SessionController(h35.pi, h35.config, { keyStore });
    const ctx35 = h35.makeCtx();
    try {
      const a = await ctrl35.executeCodemodeCall("p1", `const v = 10; return v;`, undefined, ctx35);
      expect(a.ok, a.text).toBe(true);
      await ctrl35.handleTurnEnd([], ctx35);
      const b = await ctrl35.executeCodemodeCall("p2", `return v + 3;`, undefined, ctx35);
      expect(b.ok, b.text).toBe(true);
      const pAfterB = ctrl35.projectEphemeralContext([{ role: "toolResult", content: b.text }], ctx35);
      expect(pAfterB).toBeDefined();
      expect((pAfterB!.messages[0] as any).content).toContain("personal_library_integrity_failed");

      // A39: Trailing host system message with only `sections` is skipped to target preceding toolResult,
      // while never crossing an assistant message.
      const msgsWithSections = [
        { role: "user", content: "go" },
        { role: "assistant", content: "running" },
        { role: "toolResult", content: "13" },
        { role: "system", content: "", sections: { preamble: "p", cwd: dir } },
      ];
      const pSec = ctrl35.projectEphemeralContext(msgsWithSections, ctx35);
      expect(pSec).toBeDefined();
      expect((pSec!.messages[2] as any).content).toContain("<codemode_vm>");
      expect((pSec!.messages[3] as any).content).toBe("");

      const msgsAfterAssistant = [
        { role: "user", content: "go" },
        { role: "assistant", content: "done" },
        { role: "system", content: "", sections: { cwd: dir } },
      ];
      expect(ctrl35.projectEphemeralContext(msgsAfterAssistant, ctx35)).toBeUndefined();

    } finally {
      await ctrl35.shutdown();
    }

    // A38: Unshown one-shot loss notice produced by real recovery clears after a branch_summary switch (e.g. ACM graft)
    const dir38 = await mkdtemp(join(tmpdir(), "pi-cm-rev-a38-"));
    const settings38 = { codemode: { snapshots: "on", baseDir: join(dir38, "cm"), jobRunDir: join(dir38, "run") } };
    const branch38: any[] = [];
    const h38a = createHarness(dir38, settings38);
    const ctrl38a = new SessionController(h38a.pi, h38a.config, { keyStore });
    const ctx38a = h38a.makeCtx();
    try {
      branch38.push({
        id: "ga1",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "gc1", name: "codemode" }] },
      });
      h38a.setBranch([...branch38]);
      const rg1 = await ctrl38a.executeCodemodeCall(
        "gc1",
        `const departOnlyFn = () => 7; const capBuf = new Uint8Array(68 * 1024 * 1024); capBuf[0] = 1; return capBuf.byteLength;`,
        undefined,
        ctx38a,
      );
      expect(rg1.ok, rg1.text).toBe(true);
      branch38.push({ id: "gtr1", type: "message", message: { role: "toolResult", toolCallId: "gc1", toolName: "codemode" } });
      h38a.setBranch([...branch38]);
      await ctrl38a.handleTurnEnd(["gtr1"], ctx38a, "ga1");
    } finally {
      await ctrl38a.shutdown();
    }

    // Reopen session -> cold start creates unshown one-shot loss notice for departOnlyFn on old branch;
    // then graft switches branch BEFORE context_with_system ever shows it.
    const h38b = createHarness(dir38, settings38);
    h38b.setBranch([...branch38]);
    const ctrl38b = new SessionController(h38b.pi, h38b.config, { keyStore });
    const ctx38b = h38b.makeCtx();
    try {
      branch38.push({
        id: "ga2",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "gc2", name: "codemode" }] },
      });
      h38b.setBranch([...branch38]);
      const rg2 = await ctrl38b.executeCodemodeCall("gc2", `return "grafting";`, undefined, ctx38b);
      expect(rg2.ok, rg2.text).toBe(true);
      // Do NOT call projectEphemeralContext on old branch (notice remains unshown).
      // Commit graft branch_summary onto root as ACM does at turn_end.
      h38b.setBranch([{ id: "bs-graft", type: "branch_summary", fromId: "ga2", summary: "grafted to root" }]);
      await ctrl38b.handleTurnEnd([], ctx38b, "ga2");
      expect(ctrl38b.projectEphemeralContext([{ role: "user", content: "new branch question" }], ctx38b)).toBeUndefined();
    } finally {
      await ctrl38b.shutdown();
      await rm(dir38, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("round-2 review regressions (A10, A13): 1080p RGBA TypedArray compacts without key materialization, and kept helper coexists with same-named user globalThis across compaction", async () => {
    // A10: Plain 1920x1080 RGBA Uint8ClampedArray (8.3M elements) with overlapping views compacts cleanly
    const vm10 = new VmClient();
    try {
      await vm10.ensureStarted();
      const setup = await vm10.runCell({
        source: `
          {
            const scratch = new Uint8Array(76 * 1024 * 1024);
            scratch[0] = 1;
          }
          const buf = new ArrayBuffer(1920 * 1080 * 4);
          const full = new Uint8ClampedArray(buf);
          const shifted = new Uint8ClampedArray(buf, 4, 16);
          full[4] = 99;
          return shifted[0];
        `,
      });
      expect(setup.ok, setup.error).toBe(true);
      expect(setup.value).toBe(99);
      const comp = await vm10.compactVm();
      expect(comp.compacted).toBe(true);
      expect(comp.afterLinearBytes).toBeLessThan(48 * 1024 * 1024);
      const after = await vm10.runCell({
        source: `shifted[0] = 132; return [full.buffer === shifted.buffer, full[4], shifted.byteOffset];`,
      });
      expect(after.ok, after.error).toBe(true);
      expect(after.value).toEqual([true, 132, 4]);
    } finally {
      await vm10.dispose();
    }

    // A13: Existing user globalThis.f survives alongside kept binding f across automatic post-cell compaction
    const dir13 = await mkdtemp(join(tmpdir(), "pi-cm-rev-a13-"));
    const settings13 = { codemode: { snapshots: "off", baseDir: join(dir13, "cm"), jobRunDir: join(dir13, "run") } };
    const h13 = createHarness(dir13, settings13);
    const ctrl13 = new SessionController(h13.pi, h13.config, { keyStore: makeMemKeyStore() });
    const ctx13 = h13.makeCtx();
    try {
      const s1 = await ctrl13.executeCodemodeCall(
        "k1",
        `globalThis.f = 17; await keep("f", (n) => n * 2); return "setup";`,
        undefined,
        ctx13,
      );
      expect(s1.ok, s1.text).toBe(true);

      const s1b = await ctrl13.executeCodemodeCall(
        "k1b",
        `return [f(3), typeof globalThis.f, globalThis.f];`,
        undefined,
        ctx13,
      );
      expect(s1b.ok, s1b.text).toBe(true);
      expect(JSON.parse(s1b.text)).toEqual([6, "number", 17]);

      const s2 = await ctrl13.executeCodemodeCall(
        "k2",
        `{ const tmp = new Uint8Array(40 * 1024 * 1024); tmp[0] = 1; } return [f(3), typeof globalThis.f, globalThis.f];`,
        undefined,
        ctx13,
      );
      expect(s2.ok, s2.text).toBe(true);
      expect(s2.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);

      const s3 = await ctrl13.executeCodemodeCall(
        "k3",
        `return [f(3), typeof globalThis.f, globalThis.f];`,
        undefined,
        ctx13,
      );
      expect(s3.ok, s3.text).toBe(true);
      expect(JSON.parse(s3.text)).toEqual([6, "number", 17]);
    } finally {
      await ctrl13.shutdown();
      await rm(dir13, { recursive: true, force: true });
    }
  });

  test("shell and lookup job handles survive Graph v2 compaction (including repeated compaction) while tampered handles stay unportable", async () => {
    const tailCalls: string[] = [];
    const vm = new VmClient({
      bridge: async (op, args) => {
        if (op === "shell") {
          return {
            jobId: "job-shell-1",
            status: "exited",
            output: "hello from shell\n",
            exitCode: 0,
            truncated: false,
          };
        }
        if (op === "job") {
          return {
            jobId: String(args[0] ?? "job-lookup-2"),
            status: "running",
            output: "partial log",
          };
        }
        if (op === "job_tail") {
          tailCalls.push(String(args[0]));
          return { output: `tail:${String(args[0])}` };
        }
        return undefined;
      },
    });
    try {
      await vm.ensureStarted();
      const setup = await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          const sh = await $("echo hi");
          sh.customTag = "kept-prop";
          const alias = sh;
          const lk = await job("job-lookup-2");
          return { shId: sh.id, lkId: lk.id };
        `,
      });
      expect(setup.ok, setup.error).toBe(true);
      expect(setup.memoryStats.linearMemoryBytes).toBeGreaterThan(32 * 1024 * 1024);

      const c1 = await vm.compactVm({ maxBytes: 48 * 1024 * 1024 });
      expect(c1.compacted).toBe(true);
      expect(c1.afterLinearBytes).toBeLessThan(12 * 1024 * 1024);

      const verify = await vm.runCell({
        source: `
          const shTail = await sh.tail({ lines: 5 });
          const lkTail = await lk.tail();
          const shText = sh.text();
          let lkBadMsg = "";
          try { lk.json(); } catch (e) { lkBadMsg = e.message; }
          return {
            sameRef: sh === alias,
            shFields: [sh.jobId, sh.id, sh.state, sh.output, sh.stdout, sh.exitCode, sh.exit_code, sh.customTag],
            lkFields: [lk.jobId, lk.id, lk.state, lk.output, lk.stdout, "exit_code" in lk],
            shTail,
            lkTail,
            shText,
            lkBadMsg,
          };
        `,
      });
      expect(verify.ok, verify.error).toBe(true);
      expect(verify.value).toEqual({
        sameRef: true,
        shFields: ["job-shell-1", "job-shell-1", "exited", "hello from shell\n", "hello from shell\n", 0, 0, "kept-prop"],
        lkFields: ["job-lookup-2", "job-lookup-2", "running", "partial log", "partial log", false],
        shTail: { output: "tail:job-shell-1" },
        lkTail: { output: "tail:job-lookup-2" },
        shText: "hello from shell",
        lkBadMsg: expect.stringContaining("job snapshot object"),
      });
      expect(tailCalls).toEqual(["job-shell-1", "job-lookup-2"]);

      // Second compaction after another bloat still succeeds (reattached jobHandleMeta)
      await vm.runCell({ source: `{ const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 2; } return sh.id;` });
      const c2 = await vm.compactVm({ maxBytes: 48 * 1024 * 1024 });
      expect(c2.compacted).toBe(true);

      // Mutating or deleting an attached handle method forces UNPORTABLE instead of silently dropping user edits
      await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 3; }
          sh.tail = () => "custom";
          return 1;
        `,
      });
      const c3 = await vm.compactVm({ maxBytes: 48 * 1024 * 1024 });
      expect(c3.compacted).toBe(false);
      expect(c3.reason).toBe("unportable");
      expect(c3.blockers?.some((b) => b === "alias" || b === "sh")).toBe(true);
    } finally {
      await vm.dispose();
    }
  });

  test("SessionController cools down repeated failing compactions until blocker changes or forget() is called, and loadout hints block scoping", async () => {
    const loadout = buildCodemodeLoadout({
      declared: [],
      callable: [],
      registered: [],
      getExposure: () => undefined,
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    });
    expect(loadout.description).toContain("wrap one-off helpers");
    expect(loadout.description).toContain("{ ... }");

    const dir = await mkdtemp(join(tmpdir(), "pi-cm-cooldown-"));
    const telDir = join(dir, "telemetry");
    const settings = {
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        telemetry: { enabled: true, dir: telDir },
      },
    };
    const h = createHarness(dir, settings);
    const ctrl = new SessionController(h.pi, h.config, { keyStore: makeMemKeyStore() });
    const ctx = h.makeCtx();
    try {
      // Cell 1 bloats linear memory and leaves a stateful closure blocker `inc`
      const c1 = await ctrl.executeCodemodeCall(
        "cd1",
        `{ const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
         let n = 0;
         const inc = () => ++n;
         return inc();`,
        undefined,
        ctx,
      );
      expect(c1.ok, c1.text).toBe(true);
      expect(c1.cellExec!.memoryStats.linearMemoryBytes).toBeGreaterThan(32 * 1024 * 1024);

      // Next 4 unrelated cells must stay in cooldown without repeating vm_compact_failed
      for (let i = 2; i <= 5; i++) {
        const ci = await ctrl.executeCodemodeCall(`cd${i}`, `const x${i} = ${i}; return x${i};`, undefined, ctx);
        expect(ci.ok, ci.text).toBe(true);
      }

      // Forgetting the blocker immediately bypasses cooldown and compacts linear memory
      const cf = await ctrl.executeCodemodeCall("cd6", `forget("inc"); return 1;`, undefined, ctx);
      expect(cf.ok, cf.text).toBe(true);
      expect(cf.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);
    } finally {
      await ctrl.shutdown();
    }
    try {
      const { readdir } = await import("node:fs/promises");
      const files = (await readdir(telDir)).filter((f) => f.endsWith(".jsonl"));
      expect(files.length).toBeGreaterThan(0);
      const allLines = (await Promise.all(files.map((f) => Bun.file(join(telDir, f)).text())))
        .join("\n")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { kind?: string });
      const compactFailures = allLines.filter((e) => e.kind === "vm_compact_failed");
      const compactSuccesses = allLines.filter((e) => e.kind === "vm_compact");
      expect(compactFailures).toHaveLength(1);
      expect(compactSuccesses).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("pure top-level functions survive Graph v2 compaction (including repeated compaction and shared refs) while closures, shadowed globals, and mutated functions stay unportable", async () => {
    const vm = new VmClient();
    try {
      const setup = await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          function findLines(text, re) {
            return text.split("\\n").filter((line) => re.test(line));
          }
          function fib(n) {
            return n <= 1 ? n : fib(n - 1) + fib(n - 2);
          }
          const fact = (n) => (n <= 1 ? 1 : n * fact(n - 1));
          const safeJson = (s) => {
            try { return JSON.parse(s); } catch { return null; }
          };
          const aliasSafeJson = safeJson;
          async function asyncDouble(n) {
            return Promise.resolve(n * 2);
          }
          function* range(n) {
            for (let i = 0; i < n; i++) yield i;
          }
          async function* asyncRange(n) {
            for (let i = 0; i < n; i++) yield i;
          }
          const utils = {
            stripHtml: (s) => s.replace(/<[^>]+>/g, ""),
            clamp: function (x, lo, hi) { return Math.min(hi, Math.max(lo, x)); },
          };
          const fns = [(x) => x + 1, (x) => x * 3];
          return "ok";
        `,
      });
      expect(setup.ok, setup.error).toBe(true);
      expect(setup.memoryStats.linearMemoryBytes).toBeGreaterThan(32 * 1024 * 1024);

      // 1st compaction
      const c1 = await vm.compactVm();
      expect(c1.compacted, JSON.stringify(c1)).toBe(true);
      expect(c1.afterLinearBytes).toBeLessThan(12 * 1024 * 1024);

      const check1 = await vm.runCell({
        source: `
          const asyncVals = [];
          for await (const v of asyncRange(3)) asyncVals.push(v);
          return {
            lines: findLines("a\\nb1\\nc2\\nd", /\\d/),
            fib7: fib(7),
            fact5: fact(5),
            jsonOk: safeJson('{"k":1}'),
            jsonBad: safeJson("{bad"),
            sharedRef: aliasSafeJson === safeJson,
            names: [findLines.name, fib.name, fact.name, safeJson.name, utils.stripHtml.name, utils.clamp.name],
            asyncDoubleVal: await asyncDouble(21),
            rangeVals: [...range(4)],
            asyncRangeVals: asyncVals,
            stripped: utils.stripHtml("<b>hi</b>"),
            clamped: utils.clamp(99, 0, 10),
            fnsRes: fns[1](fns[0](4)),
          };
        `,
      });
      expect(check1.ok, check1.error).toBe(true);
      expect(check1.value).toEqual({
        lines: ["b1", "c2"],
        fib7: 13,
        fact5: 120,
        jsonOk: { k: 1 },
        jsonBad: null,
        sharedRef: true,
        names: ["findLines", "fib", "fact", "safeJson", "stripHtml", "clamp"],
        asyncDoubleVal: 42,
        rangeVals: [0, 1, 2, 3],
        asyncRangeVals: [0, 1, 2],
        stripped: "hi",
        clamped: 10,
        fnsRes: 15,
      });

      // 2nd compaction after re-bloating verifies re-recorded pureFnMeta survives repeatedly
      const bloat2 = await vm.runCell({
        source: `{ const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 2; } return fact(6);`,
      });
      expect(bloat2.ok, bloat2.error).toBe(true);
      expect(bloat2.value).toBe(720);

      const c2 = await vm.compactVm();
      expect(c2.compacted, JSON.stringify(c2)).toBe(true);
      const check2 = await vm.runCell({ source: `return [fib(8), fact(4), aliasSafeJson === safeJson];` });
      expect(check2.ok, check2.error).toBe(true);
      expect(check2.value).toEqual([21, 24, true]);

      // Adding an expando property on a pure function forces UNPORTABLE instead of dropping state
      const mutate1 = await vm.runCell({
        source: `{ const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 3; } safeJson.tag = "mutated"; return safeJson.tag;`,
      });
      expect(mutate1.ok, mutate1.error).toBe(true);
      const c3 = await vm.compactVm();
      expect(c3.compacted).toBe(false);
      expect(c3.reason).toBe("unportable");
      expect(c3.blockers?.some((b) => b === "safeJson" || b === "aliasSafeJson")).toBe(true);

      // Removing expando restores portability; mutating Function.prototype of a pure function rejects again
      const mutate2 = await vm.runCell({
        source: `delete safeJson.tag; findLines.prototype.extra = 1; return findLines.prototype.extra;`,
      });
      expect(mutate2.ok, mutate2.error).toBe(true);
      const c4 = await vm.compactVm();
      expect(c4.compacted).toBe(false);
      expect(c4.reason).toBe("unportable");
      expect(c4.blockers).toContain("findLines");
    } finally {
      await vm.dispose();
    }

    // Shadowed builtin/global and stateful closures must NOT be marked pure
    const vm2 = new VmClient();
    try {
      const rShadow = await vm2.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          const Math = { abs: () => 999 };
          const usesShadowedMath = (x) => Math.abs(x);
          const outerThisArrow = () => this;
          return usesShadowedMath(-5);
        `,
      });
      expect(rShadow.ok, rShadow.error).toBe(true);
      expect(rShadow.value).toBe(999);

      const cShadow = await vm2.compactVm();
      expect(cShadow.compacted).toBe(false);
      expect(cShadow.reason).toBe("unportable");
      expect(cShadow.blockers).toContain("usesShadowedMath");
      expect(cShadow.blockers).toContain("outerThisArrow");
    } finally {
      await vm2.dispose();
    }

    // validatePureFunctionSource rejects injection, free captures, outer this, and invalid selfName
    expect(validatePureFunctionSource("(x) => x + 1").ok).toBe(true);
    expect(validatePureFunctionSource("(() => 1), (() => 2)").ok).toBe(false);
    expect(validatePureFunctionSource("(x) => secret + x").ok).toBe(false);
    expect(validatePureFunctionSource("() => this").ok).toBe(false);
    expect(validatePureFunctionSource('(x) => eval("x")').ok).toBe(false);
    expect(validatePureFunctionSource("(n) => n <= 1 ? 1 : n * fact(n - 1)", "fact").ok).toBe(true);
    expect(validatePureFunctionSource("(x) => x", "123bad").ok).toBe(false);
  });

  test("review regressions (A24, A28, A31, A33, A38, A41): $-prefixed blocker bypass, computed-key pure props, block var rebind, class computed key this, deleted prototype.constructor, and cold-start adapter/best-effort portable import", async () => {
    // A24: $-prefixed blocker name triggers in-place compaction retry bypass
    const dir24 = await mkdtemp(join(tmpdir(), "pi-cm-rev-a24-"));
    try {
      const h24 = createHarness(dir24, { codemode: { snapshots: "off", baseDir: join(dir24, "cm"), jobRunDir: join(dir24, "run") } });
      const ctrl24 = new SessionController(h24.pi, h24.config, { keyStore: makeMemKeyStore() });
      const ctx24 = h24.makeCtx();
      try {
        const r1 = await ctrl24.executeCodemodeCall(
          "a24-1",
          `{ const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
           let secret = 1;
           const $box = { payload: () => ++secret };
           return 1;`,
          undefined,
          ctx24,
        );
        expect(r1.ok, r1.text).toBe(true);
        expect(r1.cellExec!.memoryStats.linearMemoryBytes).toBeGreaterThan(32 * 1024 * 1024);

        const r2 = await ctrl24.executeCodemodeCall("a24-2", `$box.payload = 9; return $box.payload;`, undefined, ctx24);
        expect(r2.ok, r2.text).toBe(true);
        expect(r2.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(12 * 1024 * 1024);
      } finally {
        await ctrl24.shutdown();
      }
    } finally {
      await rm(dir24, { recursive: true, force: true });
    }

    // A28 + A31 + A33 + A38 on VmClient
    const vm = new VmClient();
    try {
      // A28: computed property key with pure arrow evaluates key once, preserves .name, and compacts
      // A31 (positive): inner local write to same name does not block top-level pure helper
      const r28 = await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          let keyEvals = 0;
          const column = "title";
          const normalizers = { [(keyEvals++, column)]: (s) => s.trim() };
          function helper(x) { return x + 1; }
          function other() { let helper = 0; helper = 99; return helper; }
          return { keyEvals, fnName: normalizers.title.name, val: normalizers.title(" hi ") };
        `,
      });
      expect(r28.ok, r28.error).toBe(true);
      expect(r28.value).toEqual({ keyEvals: 1, fnName: "title", val: "hi" });
      const c28 = await vm.compactVm();
      expect(c28.compacted, JSON.stringify(c28)).toBe(true);
      const after28 = await vm.runCell({
        source: `return [normalizers.title(" ok "), normalizers.title.name, helper(4), other()];`,
      });
      expect(after28.ok, after28.error).toBe(true);
      expect(after28.value).toEqual(["ok", "title", 5, 99]);

      // A31: nested block `var` rebinding of a recursive function must stay unportable
      const r31 = await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          var flatten = (x) => (Array.isArray(x) ? flatten(x[0]) : x);
          const savedFlatten = flatten;
          if (true) { var flatten = (x) => x; }
          return savedFlatten([[1]]);
        `,
      });
      expect(r31.ok, r31.error).toBe(true);
      expect(r31.value).toEqual([1]);
      const c31 = await vm.compactVm();
      expect(c31.compacted).toBe(false);
      expect(c31.reason).toBe("unportable");
      expect(c31.blockers).toContain("savedFlatten");

      // A33: class computed method key capturing outer `this` inside an arrow must stay unportable
      const r33 = await vm.runCell({
        source: `
          forget("flatten"); forget("savedFlatten");
          const makeRenderer = () => class { [this.renderMethod]() { return 1; } };
          return typeof makeRenderer;
        `,
      });
      expect(r33.ok, r33.error).toBe(true);
      const c33 = await vm.compactVm();
      expect(c33.compacted).toBe(false);
      expect(c33.reason).toBe("unportable");
      expect(c33.blockers).toContain("makeRenderer");

      // A38: deleting default Function.prototype.constructor must force UNPORTABLE rather than silently restoring it
      const r38 = await vm.runCell({
        source: `
          forget("makeRenderer");
          function F(x) { return x + 1; }
          delete F.prototype.constructor;
          return Object.hasOwn(F.prototype, "constructor");
        `,
      });
      expect(r38.ok, r38.error).toBe(true);
      expect(r38.value).toBe(false);
      const c38 = await vm.compactVm();
      expect(c38.compacted).toBe(false);
      expect(c38.reason).toBe("unportable");
      expect(c38.blockers).toContain("F");
      const check38 = await vm.runCell({ source: `return Object.hasOwn(F.prototype, "constructor");` });
      expect(check38.value).toBe(false);
    } finally {
      await vm.dispose();
    }

    // A41: cold recovery syncs active adapters before portable import, and best-effort import skips rejected fn without losing independent data
    const dir41 = await mkdtemp(join(tmpdir(), "pi-cm-rev-a41-"));
    try {
      const memKey = makeMemKeyStore();
      const adapterTool = {
        name: "local_inc",
        description: "increment",
        parameters: { type: "object", properties: { n: { type: "number" } } },
        execute: (args: any) => ({ content: [{ type: "text", text: String(Number(args?.n ?? 0) + 1) }] }),
      };
      const settingsWithAdapter = {
        codemode: {
          snapshots: "on",
          baseDir: join(dir41, "cm"),
          jobRunDir: join(dir41, "run"),
          toolAdapters: [{ tool: "local_inc", global: "localInc", kind: "direct" }],
        },
      };
      const h1 = createHarness(dir41, settingsWithAdapter, [adapterTool]);
      const ctrl1 = new SessionController(h1.pi, h1.config, { keyStore: memKey });
      const ctx1 = h1.makeCtx();
      let savedBranch: any[] = [];
      try {
        h1.pushBranch({ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode" }] } });
        const r1 = await ctrl1.executeCodemodeCall(
          "c1",
          `const big = new Uint8Array(68 * 1024 * 1024); big[0] = 1;
           const dynamicFn = async (x) => Number(await localInc({ n: x }));
           const pureHelper = (x) => x * 6;
           const numberValue = 23;
           let c = 0; const counter = () => ++c;
           return { d: await dynamicFn(8), h: pureHelper(7), n: numberValue, c: counter() };`,
          undefined,
          ctx1,
        );
        expect(r1.ok, r1.text).toBe(true);
        h1.pushBranch({ id: "tr1", type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "codemode" } });
        await ctrl1.handleTurnEnd(["tr1"], ctx1, "a1");
        savedBranch = [...h1.getBranch()];
      } finally {
        await ctrl1.shutdown();
      }

      // Cold start WITH the same adapter: dynamicFn + pureHelper + numberValue all recover
      const h2 = createHarness(dir41, settingsWithAdapter, [adapterTool]);
      h2.setBranch([...savedBranch]);
      const ctrl2 = new SessionController(h2.pi, h2.config, { keyStore: memKey });
      const ctx2 = h2.makeCtx();
      try {
        const r2 = await ctrl2.executeCodemodeCall(
          "c2",
          `return { d: await dynamicFn(8), h: pureHelper(7), n: numberValue, c: typeof counter };`,
          undefined,
          ctx2,
        );
        expect(r2.ok, r2.text).toBe(true);
        expect(JSON.parse(r2.text)).toEqual({ d: 9, h: 42, n: 23, c: "undefined" });
      } finally {
        await ctrl2.shutdown();
      }

      // Cold start WITHOUT the adapter: dynamicFn is skipped cleanly while independent pureHelper & numberValue survive
      const h3 = createHarness(dir41, { codemode: { snapshots: "on", baseDir: join(dir41, "cm"), jobRunDir: join(dir41, "run") } }, []);
      h3.setBranch([...savedBranch]);
      const ctrl3 = new SessionController(h3.pi, h3.config, { keyStore: memKey });
      const ctx3 = h3.makeCtx();
      try {
        const r3 = await ctrl3.executeCodemodeCall(
          "c3",
          `return { d: typeof dynamicFn, h: pureHelper(7), n: numberValue, c: typeof counter };`,
          undefined,
          ctx3,
        );
        expect(r3.ok, r3.text).toBe(true);
        expect(JSON.parse(r3.text)).toEqual({ d: "undefined", h: 42, n: 23, c: "undefined" });
      } finally {
        await ctrl3.shutdown();
      }
    } finally {
      await rm(dir41, { recursive: true, force: true });
    }
  });

  test("round-2 review regression (A6/A9): parenthesized computed-key pure function property compacts with name and alias preserved", async () => {
    const vm = new VmClient();
    try {
      await vm.ensureStarted();
      const setup = await vm.runCell({
        source: `
          let junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; junk = null;
          const freshKey = "title";
          const grouped = { [freshKey]: ((s) => s.trim()), tail: 1 };
          const alias = grouped.title;
          return [grouped.title("  Doc  "), grouped.title === alias, grouped.title.name, grouped.tail];
        `,
      });
      expect(setup.ok, setup.error).toBe(true);
      expect(setup.value).toEqual(["Doc", true, "title", 1]);

      const comp = await vm.compactVm();
      expect(comp.compacted).toBe(true);
      expect(comp.afterLinearBytes).toBeLessThan(12 * 1024 * 1024);

      const after = await vm.runCell({
        source: `return [grouped.title("  Hi  "), grouped.title === alias, grouped.title.name, grouped.tail];`,
      });
      expect(after.ok, after.error).toBe(true);
      expect(after.value).toEqual(["Hi", true, "title", 1]);
    } finally {
      await vm.dispose();
    }
  });

  test("round-2 review regression (A11): uninitialized block var redeclaration does not veto top-level recursive pure function compaction", async () => {
    const vm = new VmClient();
    try {
      await vm.ensureStarted();
      const setup = await vm.runCell({
        source: `
          let junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; junk = null;
          function helper(n) { return n <= 1 ? 1 : n * helper(n - 1); }
          const alias = helper;
          { var helper; }
          return [helper(5), helper === alias];
        `,
      });
      expect(setup.ok, setup.error).toBe(true);
      expect(setup.value).toEqual([120, true]);

      const comp = await vm.compactVm();
      expect(comp.compacted).toBe(true);
      expect(comp.afterLinearBytes).toBeLessThan(12 * 1024 * 1024);

      const after = await vm.runCell({
        source: `return [helper(5), helper === alias];`,
      });
      expect(after.ok, after.error).toBe(true);
      expect(after.value).toEqual([120, true]);
    } finally {
      await vm.dispose();
    }
  });

  test("2A: pure top-level functions capturing read-only persisted bindings & sibling pure functions survive repeated compaction (including mutual recursion, shared objects, and barrierAware)", async () => {
    const vm = new VmClient();
    try {
      // Cell 1: define immutable constants, shared mutable object, hoisted/arrow helpers, mutual recursion, and self-referencing module
      const c1 = await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          const tDec03 = Date.parse("2026-12-03T00:00:00Z");
          const cfg = { scale: 2 };
          function bucketDiff(a, b) {
            return runUtcMs(a) - runUtcMs(b);
          }
          const runUtcMs = (r) => Date.parse(r.ts);
          const eraOf = (r) => (runUtcMs(r) >= tDec03 ? "after" : "before");
          const diffTable = (rows) => rows.map((r) => ({ era: eraOf(r), delta: bucketDiff(r, { ts: new Date(tDec03).toISOString() }) * cfg.scale }));
          function isEven(n) { return n === 0 ? true : isOdd(n - 1); }
          function isOdd(n) { return n === 0 ? false : isEven(n - 1); }
          const mod = { factor: 3, mul: (x) => x * mod.factor };
          let snapX = 10;
          const getSnapX = () => snapX;
          return "ok";
        `,
      });
      expect(c1.ok, c1.error).toBe(true);

      // Cell 2: cross-cell pure function capturing Cell 1 bindings, plus reassigning snapX in Cell 2 (must not affect Cell 1's getSnapX lexical binding)
      const c2 = await vm.runCell({
        source: `
          snapX = 99;
          const labelRow = (r) => eraOf(r) + ":" + mod.mul(cfg.scale);
          return [labelRow({ ts: "2026-12-04T00:00:00Z" }), getSnapX(), snapX];
        `,
      });
      expect(c2.ok, c2.error).toBe(true);
      expect(c2.value).toEqual(["after:6", 10, 99]);

      // 1st compaction
      const comp1 = await vm.compactVm();
      expect(comp1.compacted, JSON.stringify(comp1)).toBe(true);
      expect(comp1.afterLinearBytes).toBeLessThan(12 * 1024 * 1024);

      // Verify behavior, shared object identity (mutating cfg.scale affects diffTable & labelRow), mutual recursion, and snapX lexical semantics
      const check1 = await vm.runCell({
        source: `
          cfg.scale = 5;
          mod.factor = 4;
          const rows = [{ ts: "2026-12-02T00:00:00Z" }, { ts: "2026-12-04T00:00:00Z" }];
          return {
            table: diffTable(rows),
            even6: isEven(6),
            odd6: isOdd(6),
            odd5: isOdd(5),
            modMul: mod.mul(7),
            label: labelRow(rows[1]),
            snap: [getSnapX(), snapX],
            names: [bucketDiff.name, eraOf.name, diffTable.name, labelRow.name],
          };
        `,
      });
      expect(check1.ok, check1.error).toBe(true);
      expect(check1.value).toEqual({
        table: [
          { era: "before", delta: -86400000 * 5 },
          { era: "after", delta: 86400000 * 5 },
        ],
        even6: true,
        odd6: false,
        odd5: true,
        modMul: 28,
        label: "after:20",
        snap: [10, 99],
        names: ["bucketDiff", "eraOf", "diffTable", "labelRow"],
      });

      // 2nd compaction after re-bloating verifies re-recorded depNames/getDeps survive repeatedly
      const bloat2 = await vm.runCell({
        source: `{ const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 2; } return labelRow({ ts: "2026-12-01T00:00:00Z" });`,
      });
      expect(bloat2.ok, bloat2.error).toBe(true);
      expect(bloat2.value).toBe("before:20");

      const comp2 = await vm.compactVm();
      expect(comp2.compacted, JSON.stringify(comp2)).toBe(true);

      const check2 = await vm.runCell({
        source: `cfg.scale = 1; return [labelRow({ ts: "2026-12-05T00:00:00Z" }), isEven(8), getSnapX()];`,
      });
      expect(check2.ok, check2.error).toBe(true);
      expect(check2.value).toEqual(["after:4", true, 10]);
    } finally {
      await vm.dispose();
    }
  });

  test("2A: rejects mutable captures, same-cell reassignments, unportable dep values (with clean blocker rollback), direct eval cells, and invalid validatePureFunctionSource deps", async () => {
    // 1. Mutable capture / same-cell reassignment / unportable dep value
    const vm = new VmClient();
    try {
      const r1 = await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          let counter = 0;
          const inc = () => ++counter;
          let reassigned = 1;
          const readReassigned = () => reassigned;
          reassigned = 2;
          const sym = Symbol("unportable");
          const readSym = () => sym;
          const boxOfReadSym = { fn: readSym };
          return [inc(), readReassigned(), typeof readSym()];
        `,
      });
      expect(r1.ok, r1.error).toBe(true);
      const comp = await vm.compactVm();
      expect(comp.compacted).toBe(false);
      expect(comp.reason).toBe("unportable");
      expect(comp.blockers).toContain("inc");
      expect(comp.blockers).toContain("readReassigned");
      // Transactional rollback prevents readSym from polluting objToId when checking boxOfReadSym
      expect(comp.blockers).toContain("boxOfReadSym");
    } finally {
      await vm.dispose();
    }

    // 2. Direct eval in defining cell disables captured top-level bindings for functions in that cell
    const vmEval = new VmClient();
    try {
      const rEval = await vmEval.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          let secret = 1;
          const readSecret = () => secret;
          eval("1 + 1");
          return readSecret();
        `,
      });
      expect(rEval.ok, rEval.error).toBe(true);
      expect(rEval.value).toBe(1);
      const compEval = await vmEval.compactVm();
      expect(compEval.compacted).toBe(false);
      expect(compEval.reason).toBe("unportable");
      expect(compEval.blockers).toContain("readSecret");
    } finally {
      await vmEval.dispose();
    }

    // 3. validatePureFunctionSource checks depNames strictly
    expect(validatePureFunctionSource("(x) => x + base", "", undefined, ["base"]).ok).toBe(true);
    expect(validatePureFunctionSource("(x) => { base = x; }", "", undefined, ["base"]).ok).toBe(false);
    expect(validatePureFunctionSource("(x) => { for (base of x) {} }", "", undefined, ["base"]).ok).toBe(false);
    expect(validatePureFunctionSource("(x) => x + base", "", undefined, ["__cm_bad"]).ok).toBe(false);
    expect(validatePureFunctionSource("(x) => x + Math.abs(x)", "", undefined, ["Math"]).ok).toBe(false);
    expect(validatePureFunctionSource("(x) => x + base", "base", undefined, ["base"]).ok).toBe(false);
    expect(validatePureFunctionSource("(x) => x + base", "", undefined, ["base", "base"]).ok).toBe(false);
  });

  test("2A: high-memory unportable early warning surfaces in <codemode_vm> at 40-64 MiB before hard cap and clears after forget()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-early-warn-"));
    const telDir = join(dir, "telemetry");
    const settings = {
      codemode: {
        snapshots: "off",
        baseDir: join(dir, "cm"),
        jobRunDir: join(dir, "run"),
        telemetry: { enabled: true, dir: telDir },
      },
    };
    const h = createHarness(dir, settings);
    const ctrl = new SessionController(h.pi, h.config, { keyStore: makeMemKeyStore() });
    const ctx = h.makeCtx();
    try {
      // Allocate ~44 MiB linear memory with ~4 MiB live so neither exceedsHardCap (>64 MiB) nor bloatDetected (live < 2 MiB) triggers,
      // while auto-compaction fails due to unportable closure `inc`.
      const r1 = await ctrl.executeCodemodeCall(
        "ew1",
        `{ const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
         const liveBuf = new Uint8Array(4 * 1024 * 1024); liveBuf[0] = 7;
         let n = 0;
         const inc = () => ++n;
         return inc();`,
        undefined,
        ctx,
      );
      expect(r1.ok, r1.text).toBe(true);
      const st1 = r1.cellExec!.memoryStats;
      expect(st1.linearMemoryBytes).toBeGreaterThanOrEqual(40 * 1024 * 1024);
      expect(st1.exceedsHardCap).toBe(false);
      expect(st1.bloatDetected).toBe(false);

      // Ephemeral <codemode_vm> must warn early with exact blocker name
      const proj1 = ctrl.projectEphemeralContext([{ role: "user", content: "next" }], ctx);
      expect(proj1).toBeDefined();
      const text1 = String((proj1!.messages[0] as any).content);
      expect(text1).toContain("<codemode_vm>");
      expect(text1).toContain("VM memory warning:");
      expect(text1).toContain("Auto-compaction blocked by non-portable bindings: inc");

      // Unrelated cell during cooldown keeps showing the early warning
      const r2 = await ctrl.executeCodemodeCall("ew2", `return liveBuf[0];`, undefined, ctx);
      expect(r2.ok, r2.text).toBe(true);
      const proj2 = ctrl.projectEphemeralContext([{ role: "user", content: "next2" }], ctx);
      expect(proj2).toBeDefined();
      expect(String((proj2!.messages[0] as any).content)).toContain("Auto-compaction blocked by non-portable bindings: inc");

      // Forgetting the blocker compacts VM and clears <codemode_vm>
      const r3 = await ctrl.executeCodemodeCall("ew3", `forget("inc"); return liveBuf[0];`, undefined, ctx);
      expect(r3.ok, r3.text).toBe(true);
      expect(r3.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(24 * 1024 * 1024);
      expect(r3.cellExec!.memoryStats.linearMemoryBytes).toBeLessThan(st1.linearMemoryBytes - 20 * 1024 * 1024);
      const proj3 = ctrl.projectEphemeralContext([{ role: "user", content: "next3" }], ctx);
      expect(proj3).toBeUndefined();
    } finally {
      await ctrl.shutdown();
    }

    try {
      const { readdir } = await import("node:fs/promises");
      const files = (await readdir(telDir)).filter((f) => f.endsWith(".jsonl"));
      const events = (await Promise.all(files.map((f) => Bun.file(join(telDir, f)).text())))
        .join("\n")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { kind?: string });
      // Must not emit spurious vm_hard_cap or vm_memory_bloat for early warning
      expect(events.filter((e) => e.kind === "vm_hard_cap" || e.kind === "vm_memory_bloat")).toHaveLength(0);
      expect(events.filter((e) => e.kind === "vm_compact_failed")).toHaveLength(1);
      expect(events.filter((e) => e.kind === "vm_compact")).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("A8: switch discriminant write to captured outer let is tracked outside case lexical scope and blocks compaction", async () => {
    const vm = new VmClient();
    try {
      const r1 = await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          let scale = 1;
          const getScale = () => scale;
          switch (scale = 3) {
            case 3:
              let scale = 99;
              void scale;
              break;
          }
          return [scale, getScale()];
        `,
      });
      expect(r1.ok, r1.error).toBe(true);
      expect(r1.value).toEqual([3, 3]);

      const comp = await vm.compactVm();
      expect(comp.compacted).toBe(false);
      expect(comp.reason).toBe("unportable");
      expect(comp.blockers).toContain("getScale");
    } finally {
      await vm.dispose();
    }
  });

  test("mcp(serverName) proxies survive vm_compact (repeatedly) and exportPortableData while rejecting mutated proxies", async () => {
    const seenCalls: Array<{ op: string; args: unknown[] }> = [];
    const vm = new VmClient({
      bridge: async (op: string, args: unknown[]) => {
        seenCalls.push({ op, args });
        if (op === "mcp_call") return { echoed: args };
        if (op === "mcp_tools") return ["ping"];
        throw new Error(`unexpected host call: ${op}`);
      },
    });
    try {
      await vm.ensureStarted();
      const r1 = await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 1; }
          const t3 = mcp("t3_code");
          const bag = { same: t3, exa: mcp("exa") };
          return await t3.ping({ step: 1 });
        `,
      });
      expect(r1.ok, r1.error).toBe(true);
      expect(r1.value).toEqual({ echoed: ["t3_code", "ping", { step: 1 }] });

      // First compaction succeeds and reclaims memory
      const c1 = await vm.compactVm();
      expect(c1.compacted, JSON.stringify(c1)).toBe(true);
      expect(c1.afterLinearBytes).toBeLessThan(12 * 1024 * 1024);

      const r2 = await vm.runCell({
        source: `
          { const junk = new Uint8Array(40 * 1024 * 1024); junk[0] = 2; }
          const sameRef = bag.same === t3;
          const resT3 = await t3.ping({ step: 2 });
          const resExa = await bag.exa.$tools();
          return { sameRef, resT3, resExa };
        `,
      });
      expect(r2.ok, r2.error).toBe(true);
      expect(r2.value).toEqual({
        sameRef: true,
        resT3: { echoed: ["t3_code", "ping", { step: 2 }] },
        resExa: ["ping"],
      });

      // Repeated compaction and data_only export both succeed
      const c2 = await vm.compactVm();
      expect(c2.compacted, JSON.stringify(c2)).toBe(true);
      const exported = await vm.exportPortableData();
      const parsed = JSON.parse(exported.payloadJson);
      expect(parsed.dropped).toEqual([]);
      expect(parsed.entries.map((e: any) => e.name).sort()).toEqual(["bag", "resExa", "resT3", "sameRef", "t3"]);

      // Mutating a proxy target with custom properties stays unportable so properties are never silently lost
      await vm.runCell({ source: `t3.customFlag = 123;` });
      const cMut = await vm.compactVm();
      expect(cMut.compacted).toBe(false);
      expect(cMut.reason).toBe("unportable");
      expect(cMut.blockers).toContain("t3");
    } finally {
      await vm.dispose();
    }
  });

  test("jobs() list snapshots reject text/lines/json with INVALID_OPERATION and survive vm_compact (A5)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cm-a5-"));
    const settings = { codemode: { snapshots: "on", baseDir: join(dir, "cm"), jobRunDir: join(dir, "run") } };
    const tools = new Map<string, any>();
    const branch: any[] = [];
    const pi = {
      registerTool(def: any) { tools.set(def.name, def); },
      registerCommand() {},
      on() { return () => {}; },
      events: { on: () => () => {}, emit: () => {} },
      appendEntry(customType: string, data?: unknown) { branch.push({ id: `e${branch.length + 1}`, type: "custom", customType, data }); },
      sendMessage() {},
      getSettings: () => settings,
      getAllTools: () => [...tools.values()].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, exposure: "direct" })),
    } as any;
    const makeCtx = (): any => ({
      cwd: dir,
      sessionManager: { getSessionId: () => "sess-a5", getLeafId: () => "leaf-a5", getBranch: () => branch },
      ui: { notify() {}, async confirm() { return true; } },
      tools: [...tools.values()],
      async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }) {
        const def = tools.get(name);
        if (!def) return { isError: true, durationMs: 1, result: { content: [{ type: "text", text: "missing" }] } };
        const res = await def.execute("nested", args, options?.signal, undefined, makeCtx());
        return { isError: false, durationMs: 1, result: res };
      },
    });
    const { controller } = createPiCodemodeExtension({ settings })(pi);
    const ctx = makeCtx();
    try {
      const r1 = await controller.executeCodemodeCall(
        "a5-1",
        `
          await $("printf hi");
          const list = await jobs();
          const filtered = await jobs({ status: "exited" });
          const item = list[0];
          const fItem = filtered[0];
          const codes = ["text", "lines", "json"].map((m) => {
            try { item[m](); return "OK"; } catch (e) { return e.code; }
          });
          { const junk = new Uint8Array(24 * 1024 * 1024); junk[0] = 1; }
          var savedItem = item;
          var savedFiltered = fItem;
          return { codes, status: item.status, idMatch: item.id === item.jobId, fStatus: fItem.status, fIdMatch: fItem.id === fItem.jobId };
        `,
        undefined,
        ctx,
      );
      expect(r1.ok, r1.text).toBe(true);
      expect(JSON.parse(r1.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({
        codes: ["INVALID_OPERATION", "INVALID_OPERATION", "INVALID_OPERATION"],
        status: "exited",
        idMatch: true,
        fStatus: "exited",
        fIdMatch: true,
      });

      const comp = await (controller as any).vm.compactVm({ force: true });
      expect(comp.compacted, JSON.stringify(comp)).toBe(true);

      const r2 = await controller.executeCodemodeCall(
        "a5-2",
        `
          const codes = ["text", "lines", "json"].map((m) => {
            try { savedItem[m](); return "OK"; } catch (e) { return e.code; }
          });
          const fCodes = ["text", "lines", "json"].map((m) => {
            try { savedFiltered[m](); return "OK"; } catch (e) { return e.code; }
          });
          return {
            codes,
            fCodes,
            status: savedItem.status,
            idMatch: savedItem.id === savedItem.jobId,
            fStatus: savedFiltered.status,
            fIdMatch: savedFiltered.id === savedFiltered.jobId,
          };
        `,
        undefined,
        ctx,
      );
      expect(r2.ok, r2.text).toBe(true);
      expect(JSON.parse(r2.text.split("\n\nEffect ledger (retained facts):")[0]!)).toEqual({
        codes: ["INVALID_OPERATION", "INVALID_OPERATION", "INVALID_OPERATION"],
        fCodes: ["INVALID_OPERATION", "INVALID_OPERATION", "INVALID_OPERATION"],
        status: "exited",
        idMatch: true,
        fStatus: "exited",
        fIdMatch: true,
      });
    } finally {
      await controller.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});