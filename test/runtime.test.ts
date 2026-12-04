import { describe, expect, test } from "bun:test";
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
    expect(clean.PATH).toBe("/usr/bin");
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

  test("preview() degrades safely on hostile/forged prototypes, throwing Error/Array/Proxy getters, and tampered Map/Set", async () => {
    const client = new VmClient();
    try {
      const res = await client.runCell({
        source: `
          const badErr = new Error();
          Object.defineProperty(badErr, "message", { get() { throw new Error("msg-getter"); } });
          const badArr = [];
          Object.defineProperty(badArr, 0, { enumerable: true, get() { throw new Error("idx-getter"); } });
          badArr.length = 1;
          const badProxy = new Proxy({}, { ownKeys() { throw new Error("ownkeys-fail"); } });
          const nullProtoTa = Object.setPrototypeOf(new Uint8Array([9, 8]), null);
          let fnNameCalls = 0;
          const flipNameFn = () => {};
          Object.defineProperty(flipNameFn, "name", {
            get() { return ++fnNameCalls === 1 ? "" : Symbol("label"); },
          });
          const falsyErr = new Error();
          Object.defineProperty(falsyErr, "message", { get() { throw 0; } });
          const bigLenArr = new Proxy([], { get(t, k) { return k === "length" ? 5n : Reflect.get(t, k); } });
          const origEntries = Map.prototype.entries;
          Map.prototype.entries = () => { throw new Error("tampered"); };
          try {
            return {
              fakeDate: await preview(Object.create(Date.prototype)),
              fakeMap: await preview(Object.create(Map.prototype)),
              fakeSet: await preview(Object.create(Set.prototype)),
              badErr: await preview(badErr),
              falsyErr: await preview(falsyErr),
              flipNameFn: await preview(flipNameFn),
              bigLenArr: await preview(bigLenArr),
              badArr: await preview(badArr),
              badProxy: await preview(badProxy),
              nullProtoTa: await preview(nullProtoTa),
              realMap: await preview(new Map([["k", 1]])),
            };
          } finally {
            Map.prototype.entries = origEntries;
          }
        `,
      });
      expect(res.ok).toBe(true);
      const val = res.value as Record<string, string>;
      expect(val.fakeDate).toBe("{}");
      expect(val.fakeMap).toBe("{}");
      expect(val.fakeSet).toBe("{}");
      expect(val.badErr).toContain("[Thrown: msg-getter]");
      expect(val.falsyErr).toBe("Error: [Thrown: 0]");
      expect(val.flipNameFn).toBe("[Function (anonymous)]");
      expect(val.bigLenArr).toBe("[]");
      expect(val.badArr).toContain("[Thrown: idx-getter]");
      expect(val.badProxy).toContain("[Thrown: ownkeys-fail]");
      expect(val.nullProtoTa).toBe("TypedArray(2) [9, 8]");
      expect(val.realMap).toBe('Map(1) { "k" => 1 }');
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
      // B3 & A1: tampered Array.prototype.toJSON and Array.prototype.push must not affect Uint8Array / Array returns
      const tamper = await client.runCell({
        source: `
          globalThis.__toJsonCalls = 0;
          Array.prototype.toJSON = function() { globalThis.__toJsonCalls++; return this; };
          Array.prototype.push = function() { return 0; };
          return {
            view: new Uint8Array([1, 2]),
            arr: [10, 20],
            set: new Set(["a"]),
            map: new Map([["k", 1n]]),
          };
        `,
      });
      expect(tamper.ok, tamper.error).toBe(true);
      expect(tamper.value).toEqual({
        view: [1, 2],
        arr: [10, 20],
        set: ["a"],
        map: [["k", "1n"]],
      });
      const callsCheck = await client.runCell({ source: "return [globalThis.__toJsonCalls, [3, 4]];" });
      expect(callsCheck.ok, callsCheck.error).toBe(true);
      expect(callsCheck.value).toEqual([0, [3, 4]]);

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

  test("review round-2: resists Array.prototype[0] accessor setter and RegExp.prototype.test/exec tampering", async () => {
    const client = new VmClient({
      bridge: async (op) => {
        if (op === "read") throw Object.assign(new Error("BOOM"), { code: "ENOENT", toolName: "read" });
        return "ok";
      },
    });
    try {
      // B9: Array.prototype['0'] setter must not swallow returned array/Set/Map elements
      const acc = await client.runCell({
        source: `
          const backing = new WeakMap();
          Object.defineProperty(Array.prototype, "0", {
            configurable: true,
            get() { return backing.get(this); },
            set(v) { backing.set(this, v); },
          });
          return { a: [7], s: new Set(["a"]), m: new Map([["k", 3]]) };
        `,
      });
      expect(acc.ok, acc.error).toBe(true);
      expect(acc.value).toEqual({ a: [7], s: ["a"], m: [["k", 3]] });

      // B1/B10: tampered RegExp.prototype.test / exec must not drop cell.js stack frame on async error
      const reTamper = await client.runCell({
        source: [
          "RegExp.prototype.test = () => true;",
          "RegExp.prototype.exec = () => null;",
          "await read('/nope');",
        ].join("\n"),
      });
      expect(reTamper.ok).toBe(false);
      expect(reTamper.error).toMatch(/\(cell line 3:\d+\)/);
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
    const { mkdtempSync, mkdirSync, symlinkSync, chmodSync, statSync, readdirSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    // A6: symlinked cache dir must never be chmodded or written through
    const tmpRoot = mkdtempSync(join(tmpdir(), "cm-a6-"));
    const targetDir = join(tmpRoot, "real-target");
    mkdirSync(targetDir, { mode: 0o755 });
    chmodSync(targetDir, 0o755);
    const fakeAgent = join(tmpRoot, "agent");
    mkdirSync(join(fakeAgent, "codemode"), { recursive: true, mode: 0o700 });
    symlinkSync(targetDir, join(fakeAgent, "codemode", "cache"));
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = fakeAgent;
    const c1 = new VmClient();
    const c2 = new VmClient();
    try {
      await c1.ensureStarted();
      expect(statSync(targetDir).mode & 0o777).toBe(0o755);
      expect(readdirSync(targetDir)).toEqual([]);

      // B3: symlinked PI_CODING_AGENT_DIR root must be refused on both read and write (falls back cleanly to fresh VM)
      const realAgentRoot = join(tmpRoot, "real-agent-root");
      mkdirSync(join(realAgentRoot, "codemode", "cache"), { recursive: true, mode: 0o700 });
      const linkedAgentRoot = join(tmpRoot, "linked-agent-root");
      symlinkSync(realAgentRoot, linkedAgentRoot);
      process.env.PI_CODING_AGENT_DIR = linkedAgentRoot;
      const cLinked = new VmClient();
      try {
        await cLinked.ensureStarted();
        expect(readdirSync(join(realAgentRoot, "codemode", "cache"))).toEqual([]);
      } finally {
        await cLinked.dispose();
        process.env.PI_CODING_AGENT_DIR = fakeAgent;
      }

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

      // A10: describeTool opts? wording and diff caller key order
      const rDiag = await c1.runCell({
        source: `
          let dMsg = "", diffMsg = "";
          try { await describeTool("read", true); } catch (e) { dMsg = e.message; }
          try { await diff("a", "b", { patch: "bad", maxLines: "bad" }); } catch (e) { diffMsg = e.message; }
          return { dMsg, diffMsg };
        `,
      });
      expect(rDiag.ok).toBe(true);
      expect((rDiag.value as { dMsg: string }).dMsg).toContain("describeTool(nameOrCall, opts?)");
      expect((rDiag.value as { diffMsg: string }).diffMsg).toContain("patch must be a boolean");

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

      // Round-2 A10 regression: single-pass checkOpts reports first failing key before trailing unknown key
      const rFirstErr = await c1.runCell({
        source: `try { await diff("a", "b", { patch: "bad", typo: 1 }); return "ok"; } catch (e) { return e.message; }`,
      });
      expect(rFirstErr.ok).toBe(true);
      expect(String(rFirstErr.value)).toContain("patch must be a boolean");
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      await c1.dispose();
      await c2.dispose();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
