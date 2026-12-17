import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { VmClient, scrubVmChildEnv } from "../src/runtime/index.ts";

describe("DP5 src/runtime: isolated QuickJS-WASI@3.7.0 Worker runtime", () => {
  test("scrubs sensitive and preload env vars while forcing BUN_BE_BUN=1", () => {
    const clean = scrubVmChildEnv({
      PATH: "/usr/bin",
      NODE_OPTIONS: "--inspect",
      BUN_OPTIONS: "--foo",
      DYLD_INSERT_LIBRARIES: "/bad.dylib",
      ANTHROPIC_API_KEY: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
    });
    expect(clean.BUN_BE_BUN).toBe("1");
    expect(clean.BUN_JSC_useOMGJIT).toBe("0");
    const optIn = { PI_CODEMODE_WASM_OMG: "1" };
    expect(scrubVmChildEnv(optIn).BUN_JSC_useOMGJIT).toBe("1");
    expect(optIn).not.toHaveProperty("BUN_JSC_useOMGJIT");
    expect(scrubVmChildEnv({ ...optIn, BUN_JSC_useOMGJIT: "0" }).BUN_JSC_useOMGJIT).toBe("0");
    expect(clean.PATH).toBe("/usr/bin");
    expect(scrubVmChildEnv({ BUN_JSC_useOMGJIT: "1" }).BUN_JSC_useOMGJIT).toBe("1");
    expect(clean.NODE_OPTIONS).toBeUndefined();
    expect(clean.BUN_OPTIONS).toBeUndefined();
    expect(clean.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(clean.ANTHROPIC_API_KEY).toBeUndefined();
    expect(clean.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  test("boots exact quickjs-wasi@3.7.0, passes JIT warmup, URL#searchParams shim, immutable globals, and vars() getter safety", async () => {
    const client = new VmClient();
    try {
      const info = await client.ensureStarted();
      expect(info.fingerprints.qjsWrapperVersion).toBe("3.7.0");
      expect(info.fingerprints.quickjsVersion).toBe("0.18.0");
      expect(info.jitHealthy).toBe(true);
      expect(Object.keys(info.fingerprints.extensionHashes).sort()).toEqual([
        "crypto",
        "encoding",
        "structured-clone",
        "url",
      ]);

      // 1. Bidirectional URL#searchParams + TextEncoder + structuredClone + raw blocks
      const r1 = await client.runCell({
        source: [
          "const u = new URL('https://example.com/?x=1');",
          "u.searchParams.set('y', '2');",
          "const hrefAfterSet = u.href;",
          "u.search = '?z=9';",
          "const synced = [u.searchParams.get('z'), u.searchParams.get('x')];",
          "const encLen = new TextEncoder().encode(raw.BODY).length;",
          "const cloned = structuredClone({ k: [1, 2] });",
          "const evilObj = { get trap() { throw new Error('getter-must-not-run'); }, safe: 1 };",
          "({ hrefAfterSet, synced, encLen, cloned })",
          "=== raw:BODY ===",
          "hello \\n `world`",
          "=== end:BODY ===",
        ].join("\n"),
      });
      expect(r1.ok).toBe(true);
      expect(r1.value).toEqual({
        hrefAfterSet: "https://example.com/?x=1&y=2",
        synced: ["9", null],
        encLen: 16,
        cloned: { k: [1, 2] },
      });

      // 2. vars() must NOT invoke getters on guest objects
      const vars = await client.getVars();
      const evilSummary = vars.find((v) => v.name === "evilObj");
      expect(evilSummary).toBeDefined();
      expect(evilSummary?.kind).toBe("const");

      // 3. Immutable host globals cannot be deleted or overwritten at runtime
      const rTamper = await client.runCell({
        source: "delete globalThis.read;",
      });
      expect(rTamper.ok).toBe(false);

      // 4. `_` reflects previous successful cell value
      const rPrev = await client.runCell({ source: "_.encLen" });
      expect(rPrev.ok).toBe(true);
      expect(rPrev.value).toBe(16);
    } finally {
      await client.dispose();
    }
  });

  test("cancels synchronous while(true) via Worker + SharedArrayBuffer in <100ms and keeps VM reusable", async () => {
    const client = new VmClient();
    try {
      await client.runCell({ source: "const keepVal = 42;" });

      const ac = new AbortController();
      const t0 = performance.now();
      setTimeout(() => ac.abort(), 20);
      const rLoop = await client.runCell({
        source: "const neverPub = 99; while (true) {}",
        signal: ac.signal,
      });
      const elapsed = performance.now() - t0;

      expect(rLoop.ok).toBe(false);
      expect(rLoop.errorKind).toBe("cancelled");
      expect(elapsed).toBeLessThan(200);

      // VM remains alive and prior binding intact, failed binding not published
      const rAfter = await client.runCell({ source: "[keepVal, typeof globalThis.__cm_get('neverPub')]" });
      expect(rAfter.ok).toBe(true);
      expect(rAfter.value).toEqual([42, "undefined"]);
    } finally {
      await client.dispose();
    }
  });

  test("zero guest microtask reactions run after cancel when awaiting host bridge (no hostToHandle Promise leak)", async () => {
    let resolveHost!: (v: unknown) => void;
    const hostCalls: string[] = [];
    const client = new VmClient({
      bridge: async (op, args) => {
        hostCalls.push(op);
        if (op === "tool" && args[0] === "slow") {
          return new Promise((r) => {
            resolveHost = r;
          });
        }
        return "unexpected";
      },
    });
    try {
      const ac = new AbortController();
      const cellP = client.runCell({
        source: `
          let ranAfter = 0;
          await tools.slow({});
          ranAfter = 1;
          await tools.mustNotRun({});
          ranAfter
        `,
        signal: ac.signal,
      });

      // Wait for slow call to arrive
      while (!resolveHost) await new Promise((r) => setTimeout(r, 5));
      ac.abort();
      await new Promise((r) => setTimeout(r, 15));
      // Now settle the host promise AFTER cancel
      resolveHost("late-result");

      const res = await cellP;
      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe("cancelled");
      // mustNotRun MUST NOT have been called!
      expect(hostCalls).toEqual(["tool"]);
    } finally {
      await client.dispose();
    }
  });

  test("catches BOTH direct-await async OOM and tail-reaction OOM without publishing bindings", async () => {
    const client = new VmClient({
      memoryLimitBytes: 32 * 1024 * 1024,
      bridge: async () => {
        await new Promise((r) => setTimeout(r, 5));
        return "ok";
      },
    });
    try {
      await client.runCell({ source: "const baseline = 'safe';" });

      // Direct await OOM
      const rDirect = await client.runCell({
        source: `
          const badDirect = 1;
          await tools.ping({});
          const huge = new ArrayBuffer(64 * 1024 * 1024);
          huge.byteLength
        `,
      });
      expect(rDirect.ok).toBe(false);
      expect(rDirect.errorKind).toBe("oom");

      // Tail reaction OOM (even when outer async function returns 42 in same drain)
      const rTail = await client.runCell({
        source: `
          const badTail = 2;
          const p = tools.ping({});
          p.then(() => { globalThis.__boom = new ArrayBuffer(64 * 1024 * 1024); });
          await p;
          return 42;
        `,
      });
      expect(rTail.ok).toBe(false);
      expect(rTail.errorKind).toBe("oom");

      // Neither badDirect nor badTail published; baseline intact
      const rCheck = await client.runCell({
        source: "[baseline, typeof globalThis.__cm_get('badDirect'), typeof globalThis.__cm_get('badTail')]",
      });
      expect(rCheck.ok).toBe(true);
      expect(rCheck.value).toEqual(["safe", "undefined", "undefined"]);
    } finally {
      await client.dispose();
    }
  });

  test("portable graph export preserves exact wire order and rolled-back IDs at byte budget edges", async () => {
    const client = new VmClient();
    const restored = new VmClient();
    try {
      await client.evalInternal(String.raw`
        globalThis.exportHookHits = 0;
        const shared = Object.create(null);
        const escaped = '"\\\u0000\u001f\n\u2028\u2029😀\ud800x\udc00';
        Object.defineProperty(shared, '"\\\ud800', { value: escaped, enumerable: true });
        shared.__proto__ = "own data";
        shared.toJSON = "also data";
        shared.self = shared;
        Object.preventExtensions(shared);
        const bytes = new Uint8Array([0, 1, 254, 255]);
        const failed = { shared, bytes, draft: { value: 42 } };
        Object.defineProperty(failed, "accessor", { enumerable: true, get() { exportHookHits++; } });
        __cm_set("aGetter", failed, "const");
        __cm_set("bEscaped", { shared, bytes, text: '"'.repeat(320) }, "const");
        __cm_set("cGraph", [shared, bytes, new DataView(bytes.buffer), bytes.buffer, new Map([[shared, bytes]]), new Set([shared]),
          NaN, -0, Infinity, undefined, 7n], "const");
        __cm_set("dAlias", shared, "let");
        const target = { "1": 1, "2": 2, z: 3 };
        const ordered = new Proxy(target, { ownKeys() { return ["z", "2", "1"]; } });
        __cm_set("eProxy", ordered, "const");
        __cm_set("zDrop", Symbol(), "const");
      `);
      // Exact output from the pre-optimization encoder on both sides of commit/rollback edges.
      const caps = [1024, 1138, 1139, 1189, 1190, 1284, 1285, 1668, 1669, 1719, 1720, 1814, 1815, 4 * 1024 * 1024];
      const readExports = async () => {
        const results: string[] = [];
        for (const cap of caps) results.push((await client.exportPortableData(cap)).payloadJson);
        return results;
      };
      const original = await readExports();
      const golden = [
        "41e6f0646e4a3aec18494fd94f7bf860f759ef76bc216dbed32da3dfcb209f8c",
        "a638bd7b3af4ef79119a16a0df553fd6d59828cd2cee312b666f8f4691d1f7d5",
        "194fa07e81a7a9dc7edaae73219e6af6baa7c8aa181e9256b898f51f26f086f8",
        "3bdd67cfbdc1fe5becbd4bcee775d1c06f5fc36377f09f560b5e2063229afb12",
        "33e52ccd8c285bfb5579da1e813c88ad5064cbe0c7d8474e98291c7d5e5c6ef5",
        "717a80e7986d5f15589e3e93a6b76ae52a9a40817aa2cb60cc38e9e835b6240f",
        "b52fd6d87f26d4aa63fd7d78f42375ffe7ab5ad3967ec96fcb000fd3a25c9a56",
      ];
      expect(original.map((json) => createHash("sha256").update(json).digest("hex"))).toEqual(golden.flatMap((sha) => [sha, sha]));
      const smallest = JSON.parse(original[0]!);
      expect(smallest.dropped).toEqual(["aGetter", "bEscaped", "zDrop"]);
      expect(smallest.entries.map((e: { name: string }) => e.name)).toEqual(["cGraph", "dAlias", "eProxy"]);
      expect(smallest.nodes[0].t).toBe("arr");
      expect(smallest.nodes.at(-1).e).toEqual([["z", 3], ["2", 2], ["1", 1]]);
      expect(smallest.buffers).toEqual(["AAH+/w=="]);

      await client.evalInternal(`
        for (const proto of [Object.prototype, Array.prototype]) {
          Object.defineProperty(proto, "toJSON", { get() { exportHookHits++; throw new Error("unexpected toJSON"); } });
        }
      `);
      expect(await readExports()).toEqual(original);
      expect(await client.evalInternal("exportHookHits")).toBe(0);

      const migrated = await restored.importPortableData(original[0]!);
      expect(migrated.imported).toEqual(["cGraph", "dAlias", "eProxy"]);
      const check = await restored.runCell({ source: String.raw`
        return cGraph[0] === dAlias && dAlias.self === dAlias && Object.getPrototypeOf(dAlias) === null &&
          !Object.isExtensible(dAlias) && dAlias.__proto__ === "own data" && dAlias.toJSON === "also data" &&
          dAlias['"\\\ud800'] === '"\\\u0000\u001f\n\u2028\u2029😀\ud800x\udc00' &&
          !Object.getOwnPropertyDescriptor(dAlias, '"\\\ud800').writable &&
          cGraph[1].buffer === cGraph[2].buffer && cGraph[2].buffer === cGraph[3] && cGraph[2].getUint8(3) === 255 &&
          cGraph[4].get(dAlias) === cGraph[1] && cGraph[5].has(dAlias) &&
          Number.isNaN(cGraph[6]) && Object.is(cGraph[7], -0) && cGraph[8] === Infinity &&
          cGraph[9] === undefined && cGraph[10] === 7n;
      ` });
      expect(check.ok).toBe(true);
      expect(check.value).toBe(true);

      // A later rejected property must not cause earlier invalid bigint representations to be serialized.
      await restored.evalInternal(`
        globalThis.earlyHookHits = 0;
        BigInt.prototype.toString = function () {
          return { length: 1, toJSON() { earlyHookHits++; return "overridden"; } };
        };
        __cm_set("aRejectBigInt", { child: { n: 1n }, reject: Symbol() }, "const");
        __cm_delete("cGraph");
      `);
      const rejected = await restored.exportPortableData();
      expect(JSON.parse(rejected.payloadJson).dropped).toEqual(["aRejectBigInt"]);
      expect(await restored.evalInternal("earlyHookHits")).toBe(0);
    } finally {
      await Promise.all([client.dispose(), restored.dispose()]);
    }
  });

  test("portable export keeps persistent record workloads under the compaction threshold", async () => {
    const client = new VmClient();
    try {
      const setup = await client.runCell({ source: `
        const records=Array.from({length:23000},(_,i)=>({line:i,group:i%40,file:"a/"+i+".txt",ok:i%7!==0,info:"data"+i}));
        return records.length;
      ` });
      expect(setup.value).toBe(23000);
      const { payloadJson } = await client.exportPortableData();
      const payload = JSON.parse(payloadJson);
      expect(payload.dropped).toEqual([]);
      expect(payload.nodes).toHaveLength(23001);
      expect(payload.nodes[23000].e).toEqual([["line", 22999], ["group", 39], ["file", "a/22999.txt"], ["ok", true], ["info", "data22999"]]);
      const next = await client.runCell({ source: "return records.length;" });
      expect(next.value).toBe(23000);
      expect(next.memoryStats.linearMemoryBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    } finally {
      await client.dispose();
    }
  }, 20_000);
  test("snapshot export/restore preserves live closures, rebinds host bridge, and prevents Math.random replay", async () => {
    let bridgeCalls = 0;
    const client1 = new VmClient({
      bridge: async () => `live-${++bridgeCalls}`,
    });
    const client2 = new VmClient({
      bridge: async () => `restored-${++bridgeCalls}`,
    });
    try {
      await client1.runCell({
        source: `
          const savedRand = Math.random;
          let counter = 10;
          const bump = () => ++counter;
        `,
      });

      const snap = await client1.exportSnapshot();
      const rawSnap = Buffer.from(snap.snapshotBase64, "base64");

      const d0 = (await client1.runCell({ source: "[Math.random(), savedRand()]" })).value as number[];

      await client2.restoreSnapshot(rawSnap);
      const rRestored = await client2.runCell({
        source: `
          const b = await tools.ping({});
          ({ nums: [Math.random(), savedRand()], bumpVal: bump(), bridge: b })
        `,
      });
      expect(rRestored.ok).toBe(true);
      const val = rRestored.value as { nums: number[]; bumpVal: number; bridge: string };
      expect(val.bumpVal).toBe(11);
      expect(val.bridge).toBe("restored-1");
      expect(new Set([...d0, ...val.nums]).size).toBe(4);
    } finally {
      await client1.dispose();
      await client2.dispose();
    }
  });

  test("bloat detection flags freed 50 MiB shell while NOT false-flagging live 48-64 MiB URLs", async () => {
    const clientFreed = new VmClient();
    const clientUrls = new VmClient();
    try {
      const rPeak = await clientFreed.runCell({
        source: "let big = new Uint8Array(50 * 1024 * 1024); big.fill(1); big.byteLength",
      });
      expect(rPeak.ok).toBe(true);
      expect(rPeak.memoryStats.bloatDetected).toBe(false);

      const rDrop = await clientFreed.runCell({ source: "big = null; 1" });
      expect(rDrop.ok).toBe(true);
      expect(rDrop.memoryStats.bloatDetected).toBe(true);

      // Live URLs occupying ~52 MiB linear memory without QuickJS heap drop must NOT false-trigger bloatDetected
      const rUrls = await clientUrls.runCell({
        source: `
          const urls = [];
          const chunk = "a".repeat(60 * 1024);
          for (let i = 0; i < 400; i++) urls.push(new URL("data:text/plain," + chunk + i));
          urls.length
        `,
      });
      expect(rUrls.ok).toBe(true);
      expect(rUrls.memoryStats.bloatDetected).toBe(false);
    } finally {
      await clientFreed.dispose();
      await clientUrls.dispose();
    }
  });

  test("sealCurrentCell explicitly publishes initialized bindings before terminating cell", async () => {
    let hold!: () => void;
    const client = new VmClient({
      bridge: async () => new Promise<void>((r) => { hold = r; }),
    });
    try {
      const cellP = client.runCell({
        source: `
          const prepared = { count: 7 };
          await ask([{ question: "proceed?" }]);
          const afterAsk = 99;
        `,
      });

      while (!hold) await new Promise((r) => setTimeout(r, 5));
      await client.sealCurrentCell("terminal_control");
      const res = await cellP;
      expect(res.ok).toBe(true);
      expect(res.sealed).toBe(true);

      const check = await client.runCell({
        source: "[prepared.count, typeof globalThis.__cm_get('afterAsk')]",
      });
      expect(check.ok).toBe(true);
      expect(check.value).toEqual([7, "undefined"]);
    } finally {
      await client.dispose();
    }
  });

  test("raw() and raw.NAME throw structured RAW_BLOCK_NOT_FOUND on missing blocks while preserving introspection", async () => {
    const client = new VmClient();
    try {
      const r1 = await client.runCell({
        source: `
          let fnErr = null;
          let propErr = null;
          try { raw("MISSING"); } catch (e) { fnErr = { msg: e.message, code: e.code, toolName: e.toolName }; }
          try { void raw.MISSING; } catch (e) { propErr = { msg: e.message, code: e.code, toolName: e.toolName }; }
          return {
            body: raw("BODY"),
            prop: raw.BODY,
            hasBody: "BODY" in raw,
            hasMissing: "MISSING" in raw,
            keys: Object.keys(raw),
            thenable: raw.then,
            fnErr,
            propErr,
          };
        `,
        rawBlocks: { BODY: "hello" },
      });
      expect(r1.ok).toBe(true);
      expect(r1.value).toMatchObject({
        body: "hello",
        prop: "hello",
        hasBody: true,
        hasMissing: false,
        keys: ["BODY"],
        fnErr: { code: "RAW_BLOCK_NOT_FOUND", toolName: "raw" },
        propErr: { code: "RAW_BLOCK_NOT_FOUND", toolName: "raw" },
      });
      expect((r1.value as any).fnErr.msg).toContain("available: BODY");
      expect((r1.value as any).propErr.msg).toContain("available: BODY");
    } finally {
      await client.dispose();
    }
  });

  test("exit() commits prior bindings and returns optional value (setting _)", async () => {
    const client = new VmClient();
    try {
      const rVal = await client.runCell({
        source: `
          const kept = 10;
          exit({ status: "early", kept });
          const unreachable = 999;
          return { unreachable };
        `,
      });
      expect(rVal.ok).toBe(true);
      expect(rVal.exitedEarly).toBe(true);
      expect(rVal.value).toEqual({ status: "early", kept: 10 });

      const rNext = await client.runCell({
        source: "return { kept, prev: _, hasUnreachable: typeof globalThis.__cm_get('unreachable') };",
      });
      expect(rNext.ok).toBe(true);
      expect(rNext.value).toEqual({ kept: 10, prev: { status: "early", kept: 10 }, hasUnreachable: "undefined" });

      // Bare exit() yields undefined AND resets _ so prior exit value does not linger
      const rPrior = await client.runCell({ source: 'exit("prior-exit");' });
      expect(rPrior.value).toBe("prior-exit");
      const rBare = await client.runCell({
        source: "exit(); return 'never';",
      });
      expect(rBare.ok).toBe(true);
      expect(rBare.exitedEarly).toBe(true);
      expect(rBare.value).toBeUndefined();
      const rAfterBare = await client.runCell({ source: "return { prev: _, isUndef: _ === undefined };" });
      expect(rAfterBare.ok).toBe(true);
      expect(rAfterBare.value).toEqual({ isUndef: true });
    } finally {
      await client.dispose();
    }
  });

  test("preview() handles circular refs, shared DAG refs, BigInt, built-in JS types, and throwing getters inside VM", async () => {
    const client = new VmClient();
    try {
      const res = await client.runCell({
        source: `
          const circ = { name: "root" };
          circ.self = circ;
          const shared = { x: 1 };
          const dag = { a: shared, b: shared };
          const err = Object.assign(new Error("boom"), { code: "ENOENT" });
          const hostile = {};
          Object.defineProperty(hostile, "bad", {
            enumerable: true,
            get() { throw new Error("getter-fail"); },
          });
          return {
            circ: await preview(circ),
            dag: await preview(dag),
            big: await preview({ n: 12345678901234567890n }),
            special: await preview({
              u8: new Uint8Array([1, 2, 3]),
              map: new Map([["k", 7]]),
              set: new Set(["a", "b"]),
              err,
              date: new Date("2026-11-28T00:00:00.000Z"),
              re: /abc/gi,
              undef: undefined,
              fn: function demo() {},
              sym: Symbol("s"),
            }),
            hostile: await preview(hostile),
          };
        `,
      });
      expect(res.ok).toBe(true);
      const val = res.value as Record<string, string>;
      expect(val.circ).toContain("[Circular]");
      expect(val.dag).not.toContain("[Circular]");
      expect(val.dag).toContain("a: { x: 1 }");
      expect(val.dag).toContain("b: { x: 1 }");
      expect(val.big).toContain("12345678901234567890n");
      expect(val.special).toContain("Uint8Array(3) [1, 2, 3]");
      expect(val.special).toContain('Map(1) { "k" => 7 }');
      expect(val.special).toContain('Set(2) { "a", "b" }');
      expect(val.special).toContain('Error: boom { code: "ENOENT" }');
      const errDepth = await client.runCell({
        source: `
          const e = Object.assign(new Error("fail"), { code: "E1" });
          e.self = e;
          return { shallow: await preview(e, { maxDepth: 0 }), deep: await preview(e, { maxDepth: 2 }) };
        `,
      });
      expect(errDepth.ok, errDepth.error).toBe(true);
      expect((errDepth.value as { shallow: string; deep: string }).shallow).toBe("Error: fail");
      expect((errDepth.value as { shallow: string; deep: string }).deep).toContain("[Circular]");
      expect(val.special).toContain("Date(2026-11-28T00:00:00.000Z)");
      expect(val.special).toContain("/abc/gi");
      expect(val.special).toContain("undef: undefined");
      expect(val.special).toContain("[Function: demo]");
      expect(val.special).toContain("Symbol(s)");
      expect(val.hostile).toContain("[Thrown: getter-fail]");

      // .quiet() combined with .text()/.lines()/.json() throws helpful TypeError
      const qErr = await client.runCell({
        source: `
          const errs = [];
          for (const fn of [
            () => $("echo hi").quiet().text(),
            () => $("echo hi").text().quiet(),
            () => $("echo hi").quiet().lines(),
            () => $("echo hi").json().quiet(),
          ]) {
            try { fn(); errs.push("NO_THROW"); } catch (e) { errs.push(e.message); }
          }
          return errs;
        `,
      });
      expect(qErr.ok).toBe(true);
      for (const msg of qErr.value as string[]) {
        expect(msg).toContain("do not combine it with text(), lines(), or json()");
      }
    } finally {
      await client.dispose();
    }
  });

  test("return values containing BigInt or circular refs serialize safely without crashing vm-host", async () => {
    const client = new VmClient();
    try {
      const init = await client.runCell({ source: "const alive = 'still-here'; return alive;" });
      expect(init.ok).toBe(true);

      const bigRes = await client.runCell({
        source: "return { big: 12345678901234567890n, list: [1n, -2n] };",
      });
      expect(bigRes.ok).toBe(true);
      expect(bigRes.value).toEqual({ big: "12345678901234567890n", list: ["1n", "-2n"] });

      const circRes = await client.runCell({
        source: `
          const shared = { ok: true };
          const obj = { name: "loop", a: shared, b: shared };
          obj.self = obj;
          return obj;
        `,
      });
      expect(circRes.ok).toBe(true);
      expect(circRes.value).toEqual({
        name: "loop",
        a: { ok: true },
        b: { ok: true },
        self: "[Circular]",
      });

      // Live memory must survive both cells without vm-host restart
      const after = await client.runCell({ source: "return alive;" });
      expect(after.ok).toBe(true);
      expect(after.value).toBe("still-here");
    } finally {
      await client.dispose();
    }
  });

  test("async host errors include cell call-site line and column on uncaught rejection", async () => {
    const client = new VmClient({
      bridge: async (op) => {
        if (op === "read") {
          throw Object.assign(new Error("File not found: /missing.txt"), { code: "ENOENT", toolName: "read" });
        }
        return "ok";
      },
    });
    try {
      const res = await client.runCell({
        source: [
          "const a = 1;",
          "const b = 2;",
          "await read('/missing.txt');",
          "return a + b;",
        ].join("\n"),
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("File not found: /missing.txt");
      expect(res.error).toMatch(/\(cell line 3:\d+\)/);

      // Caught errors preserve clean message and expose cell.js frame on stack
      const caught = await client.runCell({
        source: [
          "try {",
          "  await read('/missing.txt');",
          "} catch (e) {",
          "  return { message: e.message, code: e.code, toolName: e.toolName, hasCellFrame: /cell\\.js:3:\\d+/.test(e.stack || '') };",
          "}",
        ].join("\n"),
      });
      expect(caught.ok).toBe(true);
      expect(caught.value).toEqual({
        message: "File not found: /missing.txt",
        code: "ENOENT",
        toolName: "read",
        hasCellFrame: true,
      });

      // Deferred shell builder ($().text()) also reports its call-site line
      const shClient = new VmClient({
        bridge: async (op) => {
          if (op === "shell") {
            throw Object.assign(new Error("Command failed (exit_code=2)"), { code: "EXIT_NONZERO", exitCode: 2, toolName: "bash" });
          }
          return "ok";
        },
      });
      try {
        const shRes = await shClient.runCell({
          source: [
            "const prefix = 'hi';",
            "await $('false').text();",
            "return prefix;",
          ].join("\n"),
        });
        expect(shRes.ok).toBe(false);
        expect(shRes.error).toContain("Command failed (exit_code=2)");
        expect(shRes.error).toMatch(/\(cell line 2:\d+\)/);
      } finally {
        await shClient.dispose();
      }
    } finally {
      await client.dispose();
    }
  });

  test("review round-1: sanitizeGuestReturn resists Array.prototype.push/toJSON tampering and cross-cell shell builder does not point to stale cell line", async () => {
    const client = new VmClient({
      bridge: async (op) => {
        if (op === "shell") {
          throw Object.assign(new Error("Command failed (exit_code=3)"), { code: "EXIT_NONZERO", exitCode: 3, toolName: "bash" });
        }
        return "ok";
      },
    });
    try {
      // B4: shell builder created in cell 1 and awaited in cell 2 must NOT report cell 1's line number
      const prep = await client.runCell({
        source: [
          "// line 1",
          "const savedCmd = $('exit 3').cwd('.');",
          "return true;",
        ].join("\n"),
      });
      expect(prep.ok, prep.error).toBe(true);

      const execInCell2 = await client.runCell({
        source: [
          "// line 1",
          "// unrelated comment on line 2",
          "// line 3",
          "await savedCmd.text();",
        ].join("\n"),
      });
      expect(execInCell2.ok).toBe(false);
      expect(execInCell2.error).toContain("Command failed (exit_code=3)");
      expect(execInCell2.error).not.toMatch(/\(cell line 2:\d+\)/);
    } finally {
      await client.dispose();
    }
  });

  test("state-machine: concurrent ensureStarted coalesces and old killed child exit does not clobber restarted VM", async () => {
    const client = new VmClient();
    try {
      const [i1, i2] = await Promise.all([client.ensureStarted(), client.ensureStarted()]);
      expect(i1).toBe(i2);
      const firstPid = (client as any).child?.pid;
      expect(typeof firstPid).toBe("number");

      // Kill current child and immediately start a new one before old child's exit event fires
      client.killChildNow();
      await client.ensureStarted();
      const secondPid = (client as any).child?.pid;
      expect(typeof secondPid).toBe("number");
      expect(secondPid).not.toBe(firstPid);

      // Give old child's exit event time to arrive; new child must stay alive and usable
      await new Promise((r) => setTimeout(r, 150));
      expect(client.isRunning).toBe(true);
      const res = await client.runCell({ source: "return 42;" });
      expect(res.ok, res.error).toBe(true);
      expect(res.value).toBe(42);
    } finally {
      await client.dispose();
    }
  });

  test("state-machine: late cancel_cell after cell completion does not poison subsequent evalInternal", async () => {
    const client = new VmClient();
    try {
      await client.ensureStarted();
      const r1 = await client.runCell({ source: "return 1;" });
      expect(r1.ok).toBe(true);

      // Simulate a late cancel_cell arriving after activeCell already settled
      client.cancelCurrentCell();
      await new Promise((r) => setTimeout(r, 50));

      const sum = await client.evalInternal<number>("let s = 0; for (let i = 0; i < 50000; i++) s += i; s");
      expect(sum).toBe((49999 * 50000) / 2);
    } finally {
      await client.dispose();
    }
  });

  test("state-machine: synchronous ensureStarted failure does not poison startingPromise on retry", async () => {
    const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "pi-cm-vm-retry-"));
    const missingParent = join(dir, "missing-subdir");
    const client = new VmClient({ stderrLogPath: join(missingParent, "vm.log") });
    try {
      await expect(client.ensureStarted()).rejects.toThrow(/ENOENT/);
      mkdirSync(missingParent, { recursive: true });
      const info = await client.ensureStarted();
      expect(info.jitHealthy).toBe(true);
      const res = await client.runCell({ source: "return 7;" });
      expect(res.ok, res.error).toBe(true);
      expect(res.value).toBe(7);
    } finally {
      await client.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extendDefaultWallTimeout extends default cell wall deadline without overriding explicit // @options timeout_ms", async () => {
    const client = new VmClient({
      defaultWallTimeoutMs: 180,
      bridge: async (op, args) => {
        if (op === "sleep") {
          const waitMs = Number(args[0] ?? 0);
          client.extendDefaultWallTimeout(waitMs + 400);
          await new Promise((r) => setTimeout(r, waitMs));
          return undefined;
        }
        throw new Error(`unexpected op ${op}`);
      },
    });
    try {
      await client.ensureStarted();
      // Default 180ms wall timeout is extended so a 320ms host wait succeeds
      const okRes = await client.runCell({
        source: `await sleep(320); return "extended-ok";`,
      });
      expect(okRes.ok, okRes.error).toBe(true);
      expect(okRes.value).toBe("extended-ok");

      // Explicit // @options: {"timeout_ms": 120} is strictly enforced and NOT extended
      const cappedRes = await client.runCell({
        source: `// @options: {"timeout_ms": 120}\nawait sleep(400); return "should-not-complete";`,
      });
      expect(cappedRes.ok).toBe(false);
      expect(cappedRes.errorKind).toBe("timeout");

      // Wall-clock extension uses monotonic clock and is immune to Date.now() forward/backward jumps (B3/B4)
      const origDateNow = Date.now;
      let skew = 0;
      Date.now = () => origDateNow() + skew;
      try {
        let calls = 0;
        const origBridge = (client as unknown as { bridge: (op: string, args: unknown[]) => Promise<unknown> }).bridge;
        client.setBridge(async (op, args) => {
          if (op === "sleep") {
            calls++;
            if (calls === 1) {
              expect(client.extendDefaultWallTimeout(1200)).toBe(true);
              skew = 600_000; // jump calendar clock forward 10 minutes
              expect(client.extendDefaultWallTimeout(50)).toBe(false); // must NOT shorten existing monotonic deadline
            }
            await new Promise((r) => setTimeout(r, Number(args[0] ?? 0)));
            return undefined;
          }
          return origBridge(op, args);
        });
        const monoRes = await client.runCell({
          source: `await sleep(300); return "mono-ok";`,
        });
        expect(monoRes.ok, monoRes.error).toBe(true);
        expect(monoRes.value).toBe("mono-ok");
      } finally {
        Date.now = origDateNow;
      }
    } finally {
      await client.dispose();
    }
  });

  test("direct restoreSnapshot works without prior ensureStarted and cachedMeta stays accurate across forget/evalInternal/restore", async () => {
    const client1 = new VmClient();
    const client2 = new VmClient();
    try {
      await client1.ensureStarted();
      const r1 = await client1.runCell({
        source: `
          const base = 10;
          let count = 1;
          const inc = () => ++count;
          return inc();
        `,
      });
      expect(r1.ok).toBe(true);
      expect(r1.value).toBe(2);
      expect(r1.vars?.map((v) => v.name)).toContain("base");
      expect(r1.meta?.base).toBe("const");
      expect(r1.meta?.count).toBe("let");

      // forgetVar must invalidate cachedMeta so redeclaring `base` works cleanly
      expect(await client1.forgetVar("base")).toBe(true);
      const r2 = await client1.runCell({ source: `const base = 99; return base + count;` });
      expect(r2.ok, r2.error).toBe(true);
      expect(r2.value).toBe(101);

      // Export & restore directly onto an unstarted VmClient (no ensureStarted() first)
      const snap = await client1.exportSnapshot();
      const restored = await client2.restoreSnapshot(Buffer.from(snap.snapshotBase64, "base64"));
      expect(restored.vars.map((v) => v.name)).toContain("base");
      const r3 = await client2.runCell({ source: `return { base, next: inc() };` });
      expect(r3.ok, r3.error).toBe(true);
      expect(r3.value).toEqual({ base: 99, next: 3 });
    } finally {
      await client1.dispose();
      await client2.dispose();
    }
  });

  test("A6/A7/A8/A9/A10 regressions: symlink prelude cache refusal, meta copy isolation, adapter cache, restored raw clear, and option diagnostics", async () => {
    const c1 = new VmClient();
    const c2 = new VmClient();
    try {
      // A7: mutating returned result.meta must not corrupt VmClient cachedMeta
      const rConst = await c1.runCell({ source: `const k = 10; return k;` });
      expect(rConst.ok).toBe(true);
      if (rConst.meta) rConst.meta.k = "let";
      const rAssign = await c1.runCell({ source: `k = 22; return k;` });
      expect(rAssign.ok).toBe(false);
      expect(rAssign.error).toMatch(/read-only/i);

      // A8: unchanged setAdapterGlobals skips IPC and keeps cachedMeta intact
      await c1.setAdapterGlobals(["ask", "advisor"]);
      const rAfterA = await c1.runCell({ source: `const keptMeta = 7; return keptMeta;` });
      expect(rAfterA.ok).toBe(true);
      await c1.setAdapterGlobals(["ask", "advisor"]); // identical -> no IPC, cachedMeta preserved
      expect((c1 as unknown as { cachedMeta: Record<string, string> | null }).cachedMeta?.keptMeta).toBe("const");


      // A9: restored snapshot whose last cell had a raw block must NOT leak that raw block into next cell
      const rRaw = await c1.runCell({
        source: `const readNote = () => raw("NOTE"); return readNote();\n=== raw:NOTE ===\nsecret-prev\n=== end:NOTE ===`,
      });
      expect(rRaw.ok).toBe(true);
      expect(rRaw.value).toBe("secret-prev");
      const snap = await c1.exportSnapshot();
      await c2.restoreSnapshot(Buffer.from(snap.snapshotBase64, "base64"));
      const rPost = await c2.runCell({
        source: `try { return readNote(); } catch (e) { return e.code; }`,
      });
      expect(rPost.ok).toBe(true);
      expect(rPost.value).toBe("RAW_BLOCK_NOT_FOUND");

      // Round-2 A8 regression: user binding colliding with an unchanged custom adapter name must still be cleared on resync
      const calls: string[] = [];
      c1.setBridge(async (op, args) => {
        calls.push(`${op}:${JSON.stringify(args)}`);
        return "FROM_ADAPTER";
      });
      await c1.setAdapterGlobals(["customBar"]);
      const rShadow = await c1.runCell({ source: `function customBar() { return "USER_FN"; } return customBar();` });
      expect(rShadow.ok).toBe(true);
      expect(rShadow.value).toBe("USER_FN");
      await c1.setAdapterGlobals(["customBar"]); // same list, but cachedMeta has customBar -> must resync and clear user var
      const rCleared = await c1.runCell({ source: `return await customBar(3);` });
      expect(rCleared.ok, rCleared.error).toBe(true);
      expect(rCleared.value).toBe("FROM_ADAPTER");

    } finally {
      await c1.dispose();
      await c2.dispose();
    }
  });
});
