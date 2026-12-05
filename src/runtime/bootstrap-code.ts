import { createHash } from "node:crypto";
import { HOST_GLOBAL_NAMES } from "../source/reserved.ts";

/**
 * Guest bootstrap script executed ONCE on every fresh QuickJS-WASI VM before
 * the first user cell runs. Restored snapshots already contain these bindings
 * and only rebind host callbacks via `vm.registerHostCallback()`.
 *
 * Guarantees:
 * 1. Immutable `Math.random` backed by `crypto.getRandomValues` (no snapshot PRNG replay).
 * 2. Bidirectional `URL#searchParams` WeakMap+Proxy shim on top of `url.so`.
 * 3. Non-writable, non-configurable private cell namespace & host globals.
 * 4. Getter-safe `vars()` summary (never invokes guest getters).
 */
export const PRELUDE_SOURCE = `
(() => {
  "use strict";

  const defineLocked = (target, key, value, enumerable = true) => {
    Object.defineProperty(target, key, {
      value,
      writable: false,
      configurable: false,
      enumerable,
    });
  };

  // 1. Immutable Math.random backed by live WASI crypto.getRandomValues
  const freshRandom = () => {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return arr[0] / 4294967296;
  };
  Object.defineProperty(Math, "random", {
    value: freshRandom,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  // 2. Bidirectional URL#searchParams shim (url.so omits URL.prototype.searchParams)
  if (typeof URL === "function" && typeof URLSearchParams === "function") {
    const existingDesc = Object.getOwnPropertyDescriptor(URL.prototype, "searchParams");
    if (!existingDesc) {
      const spMap = new WeakMap();
      const MUTATING_METHODS = new Set(["append", "delete", "set", "sort"]);

      const getSyncedParams = (urlObj) => {
        let entry = spMap.get(urlObj);
        const curSearch = urlObj.search || "";
        const normalized = curSearch.startsWith("?") ? curSearch.slice(1) : curSearch;
        if (!entry) {
          const sp = new URLSearchParams(normalized);
          entry = { sp, lastSearch: normalized, proxy: null };
          const proxy = new Proxy(sp, {
            get(target, prop) {
              // Refresh from urlObj.search if URL was mutated externally (u.search / u.href)
              const live = (urlObj.search || "").replace(/^\\?/, "");
              if (live !== entry.lastSearch) {
                const fresh = new URLSearchParams(live);
                for (const k of Array.from(target.keys())) target.delete(k);
                for (const [k, v] of fresh.entries()) target.append(k, v);
                entry.lastSearch = live;
              }
              const val = target[prop];
              if (typeof val !== "function") return val;
              return (...args) => {
                const ret = val.apply(target, args);
                if (MUTATING_METHODS.has(String(prop))) {
                  const nextStr = target.toString();
                  entry.lastSearch = nextStr;
                  urlObj.search = nextStr ? "?" + nextStr : "";
                }
                return ret;
              };
            },
          });
          entry.proxy = proxy;
          spMap.set(urlObj, entry);
        } else if (normalized !== entry.lastSearch) {
          const fresh = new URLSearchParams(normalized);
          for (const k of Array.from(entry.sp.keys())) entry.sp.delete(k);
          for (const [k, v] of fresh.entries()) entry.sp.append(k, v);
          entry.lastSearch = normalized;
        }
        return entry.proxy;
      };

      Object.defineProperty(URL.prototype, "searchParams", {
        get() {
          return getSyncedParams(this);
        },
        enumerable: true,
        configurable: false,
      });
    }
  }

  // 3. Private per-session cell namespace + metadata + raw blocks + last result
  const ns = Object.create(null);
  const meta = Object.create(null);
  const personalLib = Object.create(null);
  let currentRaw = Object.freeze(Object.create(null));
  let lastResult = undefined;

  const safeErrMsg = (e) => {
    try {
      if (e && typeof e === "object" && typeof e.message === "string" && e.message) return e.message;
      return String(e);
    } catch {
      return "unserializable error";
    }
  };

  // Cell-generation guard for Promise reactions so cancelled cells cannot mutate live state later.
  let activeCellGen = 0;
  let activeCellRunning = false;
  let suppressPublishThisCell = false;
  const nativePromiseThen = Promise.prototype.then;
  const nativeReflectApply = Reflect.apply;
  Promise.prototype.then = function (onFulfilled, onRejected) {
    const gen = activeCellGen;
    const guard = (fn) =>
      typeof fn === "function"
        ? function (...a) {
            if (!activeCellRunning || activeCellGen !== gen) return undefined;
            return nativeReflectApply(fn, this, a);
          }
        : fn;
    return nativePromiseThen.call(this, guard(onFulfilled), guard(onRejected));
  };
  defineLocked(globalThis, "__cm_begin_cell", () => {
    activeCellGen += 1;
    activeCellRunning = true;
    suppressPublishThisCell = false;
    keptThisCell = Object.create(null);
    exitHasValue = false;
    exitValue = undefined;
    return activeCellGen;
  }, false);
  let keptThisCell = Object.create(null);
  defineLocked(globalThis, "__cm_end_cell", () => {
    activeCellRunning = false;
    keptThisCell = Object.create(null);
  }, false);

  const describeSafe = (val) => {
    if (val === null) return { typeSummary: "null", sizeSummary: "-" };
    const t = typeof val;
    if (t === "string") return { typeSummary: "string", sizeSummary: val.length + " chars" };
    if (t !== "object") return { typeSummary: t, sizeSummary: "-" };
    try {
      if (Array.isArray(val)) return { typeSummary: "Array", sizeSummary: val.length + " items" };
      if (ArrayBuffer.isView(val)) return { typeSummary: val.constructor?.name || "TypedArray", sizeSummary: val.byteLength + " B" };
      if (val instanceof ArrayBuffer) return { typeSummary: "ArrayBuffer", sizeSummary: val.byteLength + " B" };
      if (val instanceof Map) return { typeSummary: "Map", sizeSummary: val.size + " entries" };
      if (val instanceof Set) return { typeSummary: "Set", sizeSummary: val.size + " items" };
      if (val instanceof RegExp) return { typeSummary: "RegExp", sizeSummary: "-" };
      if (val instanceof Date) return { typeSummary: "Date", sizeSummary: "-" };
      return { typeSummary: val.constructor?.name || "Object", sizeSummary: Object.keys(val).length + " keys" };
    } catch {
      return { typeSummary: "Object", sizeSummary: "uninspectable" };
    }
  };

  defineLocked(globalThis, "__cm_get", (k) => ns[k], false);
  defineLocked(globalThis, "__cm_has", (k) => Object.hasOwn(meta, k), false);
  defineLocked(globalThis, "__cm_set", (k, v, kind) => {
    if (suppressPublishThisCell || Object.hasOwn(keptThisCell, k)) return;
    ns[k] = v;
    meta[k] = kind;
  }, false);
  const keptGlobals = Object.create(null);
  defineLocked(globalThis, "__cm_delete", (k) => {
    const existed = Object.hasOwn(meta, k);
    delete ns[k];
    delete meta[k];
    if (Object.hasOwn(keptGlobals, k)) {
      try { delete globalThis[k]; } catch {}
      delete keptGlobals[k];
    }
    return existed;
  }, false);
  defineLocked(globalThis, "__cm_meta_json", () => JSON.stringify(meta), false);
  defineLocked(globalThis, "__cm_vars_json", () => {
    const list = Object.keys(meta).sort().map((name) => {
      const info = describeSafe(ns[name]);
      const rec = { name, kind: meta[name], typeSummary: info.typeSummary, sizeSummary: info.sizeSummary };
      if (Object.hasOwn(keptGlobals, name)) rec.kept = true;
      return rec;
    });
    return JSON.stringify(list);
  }, false);

  const PORTABLE_TAG = "__cm_pt";
  const PORTABLE_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const encodeU8B64 = (bytes) => {
    let out = "";
    const len = bytes.length;
    for (let i = 0; i < len; i += 3) {
      const a = bytes[i];
      const hasB = i + 1 < len;
      const hasC = i + 2 < len;
      const b = hasB ? bytes[i + 1] : 0;
      const c = hasC ? bytes[i + 2] : 0;
      const t = (a << 16) | (b << 8) | c;
      out += PORTABLE_B64[(t >> 18) & 63] + PORTABLE_B64[(t >> 12) & 63] + (hasB ? PORTABLE_B64[(t >> 6) & 63] : "=") + (hasC ? PORTABLE_B64[t & 63] : "=");
    }
    return out;
  };
  const decodeU8B64 = (str) => {
    const clean = String(str).replace(/=+$/, "");
    const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
    let o = 0;
    for (let i = 0; i < clean.length; i += 4) {
      const c0 = PORTABLE_B64.indexOf(clean[i]);
      const c1 = PORTABLE_B64.indexOf(clean[i + 1]);
      const c2 = i + 2 < clean.length ? PORTABLE_B64.indexOf(clean[i + 2]) : 0;
      const c3 = i + 3 < clean.length ? PORTABLE_B64.indexOf(clean[i + 3]) : 0;
      if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) throw new Error("Invalid base64");
      const t = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
      out[o++] = (t >> 16) & 255;
      if (i + 2 < clean.length) out[o++] = (t >> 8) & 255;
      if (i + 3 < clean.length) out[o++] = t & 255;
    }
    return out;
  };
  const UNPORTABLE = Symbol("unportable");
  const utf8ByteLength = (str) => {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  };
  const encodePortableVal = (val, depth, seen) => {
    if (depth > 32) return UNPORTABLE;
    if (val === null || typeof val === "string" || typeof val === "boolean") return val;
    if (val === undefined) return { [PORTABLE_TAG]: "undef" };
    if (typeof val === "number") {
      if (Number.isNaN(val)) return { [PORTABLE_TAG]: "num", v: "NaN" };
      if (!Number.isFinite(val)) return { [PORTABLE_TAG]: "num", v: val > 0 ? "Inf" : "-Inf" };
      if (Object.is(val, -0)) return { [PORTABLE_TAG]: "num", v: "-0" };
      return val;
    }
    if (typeof val === "bigint") return { [PORTABLE_TAG]: "bigint", v: val.toString() };
    if (typeof val !== "object") return UNPORTABLE;
    if (seen.has(val)) return UNPORTABLE;
    if (val instanceof Date) return { [PORTABLE_TAG]: "date", v: val.getTime() };
    if (val instanceof RegExp) return { [PORTABLE_TAG]: "regexp", s: val.source, f: val.flags };
    if (val instanceof Uint8Array && Object.getPrototypeOf(val) === Uint8Array.prototype) {
      return { [PORTABLE_TAG]: "u8", v: encodeU8B64(val) };
    }
    seen.add(val);
    try {
      if (val instanceof Map) {
        const entries = [];
        for (const [mk, mv] of val.entries()) {
          const ek = encodePortableVal(mk, depth + 1, seen);
          const ev = encodePortableVal(mv, depth + 1, seen);
          if (ek === UNPORTABLE || ev === UNPORTABLE) return UNPORTABLE;
          entries.push([ek, ev]);
        }
        return { [PORTABLE_TAG]: "map", entries };
      }
      if (val instanceof Set) {
        const values = [];
        for (const sv of val.values()) {
          const ev = encodePortableVal(sv, depth + 1, seen);
          if (ev === UNPORTABLE) return UNPORTABLE;
          values.push(ev);
        }
        return { [PORTABLE_TAG]: "set", values };
      }
      if (Array.isArray(val)) {
        const lenDesc = Object.getOwnPropertyDescriptor(val, "length");
        if (!lenDesc || !("value" in lenDesc) || typeof lenDesc.value !== "number" || !Number.isInteger(lenDesc.value) || lenDesc.value < 0) {
          return UNPORTABLE;
        }
        const out = [];
        for (let i = 0; i < lenDesc.value; i++) {
          const desc = Object.getOwnPropertyDescriptor(val, i);
          if (!desc || !("value" in desc)) return UNPORTABLE;
          const ev = encodePortableVal(desc.value, depth + 1, seen);
          if (ev === UNPORTABLE) return UNPORTABLE;
          out.push(ev);
        }
        return out;
      }
      const proto = Object.getPrototypeOf(val);
      if (proto !== Object.prototype && proto !== null) return UNPORTABLE;
      const keys = Object.keys(val);
      const needsEscape = proto === null || Object.hasOwn(val, PORTABLE_TAG);
      if (needsEscape) {
        const entries = [];
        for (const k of keys) {
          const desc = Object.getOwnPropertyDescriptor(val, k);
          if (!desc || !("value" in desc)) return UNPORTABLE;
          const ev = encodePortableVal(desc.value, depth + 1, seen);
          if (ev === UNPORTABLE) return UNPORTABLE;
          entries.push([k, ev]);
        }
        return { [PORTABLE_TAG]: proto === null ? "nullObj" : "escObj", entries };
      }
      const out = Object.create(null);
      for (const k of keys) {
        const desc = Object.getOwnPropertyDescriptor(val, k);
        if (!desc || !("value" in desc)) return UNPORTABLE;
        const ev = encodePortableVal(desc.value, depth + 1, seen);
        if (ev === UNPORTABLE) return UNPORTABLE;
        out[k] = ev;
      }
      return out;
    } finally {
      seen.delete(val);
    }
  };
  const decodePortableVal = (val) => {
    if (val === null || typeof val !== "object") return val;
    if (Array.isArray(val)) return val.map(decodePortableVal);
    if (Object.hasOwn(val, PORTABLE_TAG)) {
      const tag = val[PORTABLE_TAG];
      if (tag === "undef") return undefined;
      if (tag === "num") return val.v === "NaN" ? NaN : val.v === "Inf" ? Infinity : val.v === "-Inf" ? -Infinity : -0;
      if (tag === "bigint") return BigInt(val.v);
      if (tag === "date") return new Date(val.v);
      if (tag === "regexp") return new RegExp(val.s, val.f);
      if (tag === "u8") return decodeU8B64(val.v);
      if (tag === "map") return new Map(val.entries.map(([k, v]) => [decodePortableVal(k), decodePortableVal(v)]));
      if (tag === "set") return new Set(val.values.map(decodePortableVal));
      if (tag === "nullObj" || tag === "escObj") {
        const obj = tag === "nullObj" ? Object.create(null) : {};
        for (const [k, v] of val.entries) {
          Object.defineProperty(obj, k, { value: decodePortableVal(v), enumerable: true, writable: true, configurable: true });
        }
        return obj;
      }
    }
    const obj = {};
    for (const k of Object.keys(val)) {
      Object.defineProperty(obj, k, { value: decodePortableVal(val[k]), enumerable: true, writable: true, configurable: true });
    }
    return obj;
  };
  defineLocked(globalThis, "__cm_export_portable_json", (maxBytes = 4 * 1024 * 1024) => {
    const entries = [];
    const dropped = [];
    let used = 40;
    const recordDropped = (name) => {
      dropped.push(name);
      used += utf8ByteLength(JSON.stringify(name)) + 1;
    };
    for (const name of Object.keys(meta).sort()) {
      if (Object.hasOwn(keptGlobals, name)) continue;
      const encoded = encodePortableVal(ns[name], 0, new Set());
      if (encoded === UNPORTABLE) {
        recordDropped(name);
        continue;
      }
      const item = { name, kind: meta[name], v: encoded };
      const piece = JSON.stringify(item);
      if (typeof piece !== "string") {
        recordDropped(name);
        continue;
      }
      const pieceBytes = utf8ByteLength(piece);
      if (used + pieceBytes + 2 > maxBytes) {
        recordDropped(name);
        continue;
      }
      used += pieceBytes + 1;
      entries.push(item);
    }
    return JSON.stringify({ v: 1, entries, dropped });
  }, false);
  defineLocked(globalThis, "__cm_import_portable_json", (jsonStr) => {
    const parsed = JSON.parse(String(jsonStr));
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error("Invalid portable state payload");
    }
    const VALID_KINDS = new Set(["const", "let", "var", "function", "class"]);
    const imported = [];
    for (const item of parsed.entries) {
      if (!item || typeof item.name !== "string" || !item.name || item.name.startsWith("__")) continue;
      if (Object.hasOwn(keptGlobals, item.name) || Object.hasOwn(meta, item.name)) continue;
      if (typeof globalsMap === "object" && Object.hasOwn(globalsMap, item.name)) continue;
      if (!VALID_KINDS.has(item.kind)) continue;
      try {
        ns[item.name] = decodePortableVal(item.v);
        meta[item.name] = item.kind;
        imported.push(item.name);
      } catch {
        // Skip malformed entry without aborting remaining portable bindings.
      }
    }
    return JSON.stringify({ imported });
  }, false);

  defineLocked(globalThis, "__cm_set_raw", (blocksJson) => {
    const obj = Object.create(null);
    const parsed = JSON.parse(blocksJson);
    for (const k of Object.keys(parsed)) obj[k] = parsed[k];
    currentRaw = Object.freeze(obj);
  }, false);
  defineLocked(globalThis, "__cm_set_last_result", (v) => { lastResult = v; }, false);
  defineLocked(globalThis, "__cm_get_last_result", () => lastResult, false);

  const sanitizeGuestReturn = (root) => {
    const ancestors = new Set();
    const walk = (v, depth) => {
      if (v === null || v === undefined) return v;
      const t = typeof v;
      if (t === "string" || t === "number" || t === "boolean") return v;
      if (t === "bigint") return v.toString() + "n";
      if (t === "symbol") return String(v);
      if (t === "function") return v.name ? "[Function: " + v.name + "]" : "[Function]";
      if (t !== "object") return String(v);
      if (ancestors.has(v)) return "[Circular]";
      if (depth >= 64) return "[MaxDepth]";
      if (v instanceof Date) return Number.isNaN(v.getTime()) ? "Invalid Date" : v.toISOString();
      if (v instanceof RegExp) return v.toString();
      if (ArrayBuffer.isView(v)) {
        const view = v instanceof DataView ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v;
        return Array.from(view, (item) => (typeof item === "bigint" ? item.toString() + "n" : item));
      }
      ancestors.add(v);
      try {
        if (Array.isArray(v)) {
          return v.map((item) => {
            try { return walk(item, depth + 1); }
            catch (e) { return "[Thrown: " + safeErrMsg(e) + "]"; }
          });
        }
        if (v instanceof Set) return Array.from(v, (item) => walk(item, depth + 1));
        if (v instanceof Map) return Array.from(v.entries(), ([k, val]) => [walk(k, depth + 1), walk(val, depth + 1)]);
        const out = Object.create(null);
        if (v instanceof Error) {
          out.name = typeof v.name === "string" ? v.name : "Error";
          out.message = typeof v.message === "string" ? v.message : "";
        }
        let keys;
        try { keys = Object.keys(v); } catch (e) { return "[Thrown: " + safeErrMsg(e) + "]"; }
        for (const k of keys) {
          try {
            const propVal = v[k];
            if (propVal !== undefined) out[k] = walk(propVal, depth + 1);
          } catch (e) {
            out[k] = "[Thrown: " + safeErrMsg(e) + "]";
          }
        }
        return out;
      } finally {
        ancestors.delete(v);
      }
    };
    const sanitized = walk(root, 0);
    return sanitized === undefined ? "" : JSON.stringify(sanitized);
  };
  defineLocked(globalThis, "__cm_serialize_return", sanitizeGuestReturn, false);
  defineLocked(
    globalThis,
    "__cm_set_personal",
    (name, fn) => {
      Object.defineProperty(personalLib, name, {
        value: fn,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
    false,
  );
  defineLocked(globalThis, "__cm_delete_personal", (name) => { delete personalLib[name]; }, false);
  defineLocked(globalThis, "__cm_personal_keys", () => Reflect.ownKeys(personalLib), false);
  defineLocked(globalThis, "__cm_def_pub", (fn) => {
    Object.defineProperty(globalThis, "__cellPublish", {
      value: fn,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }, false);

  const hasCellFrame = (str) => typeof str === "string" && /cell\\.js:\\d/.test(str);
  const hasKeptFrame = (str) => typeof str === "string" && str.includes("kept:") && str.includes(".js:");
  const attachCallSiteStack = (err, callStack) => {
    if (!err || typeof err !== "object" || !callStack) return err;
    const existing = typeof err.stack === "string" ? err.stack : "";
    const needCell = !hasCellFrame(existing);
    const needKept = !hasKeptFrame(existing);
    if (!needCell && !needKept) return err;
    const add = callStack
      .split("\\n")
      .filter((ln) => (needCell && hasCellFrame(ln)) || (needKept && hasKeptFrame(ln)))
      .join("\\n");
    if (!add) return err;
    try {
      Object.defineProperty(err, "stack", { value: existing ? existing + "\\n" + add : add, writable: true, configurable: true, enumerable: false });
    } catch {}
    return err;
  };

  const callHost = (op, args, explicitCallStack) => {
    const safeArgs = Array.isArray(args) ? args.slice() : [];
    while (safeArgs.length > 0 && safeArgs[safeArgs.length - 1] === undefined) {
      safeArgs.pop();
    }
    const callStack = explicitCallStack || (new Error().stack || "");
    return globalThis.__cm_host_call(op, JSON.stringify(safeArgs)).catch((err) => {
      throw attachCallSiteStack(err, callStack);
    });
  };

  const emitSync = (kind, payload) => {
    globalThis.__cm_host_sync(kind, JSON.stringify(payload ?? {}));
  };
  // Exit sentinel + optional return payload
  const EXIT_SENTINEL = Object.freeze(
    Object.defineProperties(
      { __cm_exit_sentinel: true },
      {
        name: { value: "CodemodeExit", enumerable: false },
        message: { value: "exit() early cell termination (rethrow or avoid catching inside try/catch)", enumerable: false },
        toString: { value: () => "CodemodeExit: early cell termination (do not catch exit() inside try/catch)", enumerable: false },
      },
    ),
  );
  let exitHasValue = false;
  let exitValue = undefined;
  defineLocked(globalThis, "__cm_is_exit_sentinel", (e) => e === EXIT_SENTINEL, false);
  defineLocked(globalThis, "__cm_exit_has_value", () => exitHasValue, false);
  defineLocked(globalThis, "__cm_take_exit_value", () => {
    const v = exitValue;
    exitHasValue = false;
    exitValue = undefined;
    return v;
  }, false);

  // 4. Core immutable sandbox globals & shared validation helpers
  const invalidOptionError = (toolName, msg) => {
    const e = new TypeError(msg);
    e.code = "INVALID_OPTION";
    e.toolName = toolName;
    return e;
  };
  const noExtraArgs = (toolName, extra, msg) => {
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError(toolName, msg);
    }
  };
  const checkOpts = (toolName, label, opts, spec, objMsg, allowedList) => {
    if (opts === undefined) return undefined;
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      throw invalidOptionError(toolName, objMsg || label + " options must be an object");
    }
    const keys = Object.keys(spec);
    const allowedText = allowedList || keys.join(", ");
    const clean = Object.create(null);
    for (const k of Object.keys(opts)) {
      if (!Object.hasOwn(spec, k)) {
        throw invalidOptionError(toolName, label + ': unknown option "' + k + '" (allowed: ' + allowedText + ")");
      }
      const v = (opts?.[k]);
      if (v === undefined) continue;
      const rule = spec[k];
      if (rule === "bool") {
        if (typeof v !== "boolean") throw invalidOptionError(toolName, label + ": " + k + " must be a boolean");
        clean[k] = v;
      } else if (rule === "str") {
        if (typeof v !== "string") throw invalidOptionError(toolName, label + ": " + k + " must be a string");
        clean[k] = v;
      } else if (rule === "num") {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw invalidOptionError(toolName, label + ": " + k + " must be a finite number");
        }
        clean[k] = v;
      } else if (rule === "nonNegNum") {
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
          throw invalidOptionError(toolName, label + ": " + k + " must be a non-negative finite number");
        }
        clean[k] = v;
      } else if (rule === "int") {
        if (typeof v !== "number" || !Number.isInteger(v)) {
          throw invalidOptionError(toolName, label + ": " + k + " must be a finite integer >= 1");
        }
        clean[k] = v;
      } else if (rule === "limitInf") {
        if (v === Infinity) clean[k] = 2147483647;
        else if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
          throw invalidOptionError(toolName, label + ": " + k + " must be a non-negative integer or Infinity");
        } else clean[k] = v;
      } else if (typeof rule === "function") {
        clean[k] = rule(v, k);
      }
    }
    return clean;
  };
  const validateJobWaitFor = (ms) => {
    if (ms !== undefined && (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 2147483647)) {
      throw invalidOptionError("bash", "handle.waitFor(ms?) requires a finite number from 0 to 2147483647");
    }
  };
  const validateJobTail = (opts) =>
    checkOpts("bash", "handle.tail(opts)", opts, { bytes: "nonNegNum", lines: "nonNegNum" }, "handle.tail(opts?) requires an object ({ bytes?, lines? })");
  const makeJobHandleAttach = (badMethodMsg) => {
    const attach = (val) => {
      if (!val || typeof val !== "object" || typeof val.jobId !== "string") return val;
      const id = val.jobId;
      const state = typeof val.status === "string" ? val.status : (typeof val.state === "string" ? val.state : undefined);
      const output = typeof val.output === "string" ? val.output : (typeof val.tail === "string" ? val.tail : undefined);
      const exitCode =
        val.exitCode !== undefined
          ? val.exitCode
          : val.exit_code !== undefined
            ? val.exit_code
            : val.receipt && val.receipt.exitCode !== undefined
              ? val.receipt.exitCode
              : undefined;
      delete val.exit_code;
      delete val.stdout;
      delete val.status;
      Object.assign(val, {
        ...(state !== undefined ? { state } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
      const methods = {
        waitFor: async (ms) => {
          validateJobWaitFor(ms);
          return attach(await callHost("job_wait_for", ms === undefined ? [id] : [id, Math.trunc(ms)]));
        },
        tail: async (opts) => callHost("job_tail", [id, validateJobTail(opts)]),
        kill: () => callHost("job_kill", [id]),
        status: () => callHost("job_status", [id]).then(attach),
        adopt: async (reason) => {
          if (reason !== undefined && typeof reason !== "string") {
            throw invalidOptionError("bash", "handle.adopt(reason?) requires a string reason when provided");
          }
          return callHost("job_adopt", [id, reason]);
        },
      };
      for (const [mk, mv] of Object.entries(methods)) {
        Object.defineProperty(val, mk, { value: mv, enumerable: false, writable: true, configurable: true });
      }
      if (output !== undefined) {
        Object.defineProperty(val, "stdout", { get: () => val.output, enumerable: false, configurable: true });
      }
      if (exitCode !== undefined) {
        Object.defineProperty(val, "exit_code", { get: () => val.exitCode, enumerable: false, configurable: true });
      }
      for (const badMethod of ["text", "lines", "json"]) {
        Object.defineProperty(val, badMethod, {
          value: () => {
            const e = new TypeError(badMethodMsg(badMethod));
            e.code = "INVALID_OPERATION";
            e.toolName = "bash";
            throw e;
          },
          enumerable: false,
          writable: true,
          configurable: true,
        });
      }
      return val;
    };
    return attach;
  };
  const attachShellJobMethods = makeJobHandleAttach(
    (m) => "Cannot call ." + m + "() on an already-resolved job object; read .output instead, or chain ." + m + "() before awaiting (e.g. await $(cmd)." + m + "())",
  );
  const attachLookupJobMethods = makeJobHandleAttach(
    (m) => "Cannot call ." + m + "() on a job snapshot object; read .output or call .tail() instead",
  );
  const validateDescribeToolOpts = (toolName, label, opts) => {
    const clean = checkOpts(
      toolName,
      label,
      opts,
      { signatureOnly: "bool", argsOnly: "bool" },
      label.slice(0, -1) + "?) options must be an object ({ signatureOnly?, argsOnly? })",
    );
    if (clean && clean.signatureOnly && clean.argsOnly) {
      throw invalidOptionError(toolName, label + ": specify either signatureOnly or argsOnly, not both");
    }
    return clean;
  };
  const extractToolTarget = (toolName, sig, name) => {
    const target = typeof name === "string"
      ? name
      : name && typeof name === "object" && typeof (name?.["call"]) === "string"
        ? (name?.["call"])
        : null;
    if (target === null) {
      throw invalidOptionError(toolName, sig + " requires a tool name/call string or { call } object");
    }
    return target;
  };
  const normalizeFindArgs = (first, second) => {
    const obj =
      typeof first === "string"
        ? typeof second === "string"
          ? { pattern: first, path: second }
          : second && typeof second === "object"
            ? { ...second, pattern: first }
            : { pattern: first }
        : first && typeof first === "object"
          ? { ...first }
          : { pattern: "" };
    if (typeof obj.glob === "string" && obj.glob.trim()) {
      const g = obj.glob.trim();
      const base = typeof obj.path === "string" && obj.path.trim() ? obj.path.trim().replace(/\\/+$/, "").replace(/\\/\\*\\*$/, "") : "";
      obj.path = base ? base + "/**/" + g : "**/" + g;
      delete obj.glob;
    }
    if (obj.pattern === undefined) obj.pattern = "";
    const pat = typeof obj.pattern === "string" ? obj.pattern.trim() : "";
    if ((pat === "*" || /^\\*\\.[A-Za-z0-9._-]+$/.test(pat)) && typeof obj.path === "string" && obj.path.trim()) {
      const p = obj.path.trim().replace(/\\/+$/, "");
      const base = p.endsWith("/**") ? p.slice(0, -3) : p;
      if (!base.includes("*")) {
        obj.path = pat === "*" ? base + "/**" : base + "/**/" + pat;
        obj.pattern = "";
      }
    }
    return obj;
  };

  const RAW_RESERVED = new Set([
    "then", "toJSON", "constructor", "prototype", "valueOf", "toString",
    "inspect", "name", "length", "call", "apply", "bind", "__proto__",
  ]);
  const missingRawBlockError = (name) => {
    const avail = Object.keys(currentRaw);
    const availText = avail.length ? "available: " + avail.join(", ") : "no raw blocks declared in this cell";
    const err = new Error(
      'Raw block "' + name + '" not found (' + availText + "; append === raw:" + name + " === ... === end:" + name + " === after the JS)",
    );
    err.code = "RAW_BLOCK_NOT_FOUND";
    err.toolName = "raw";
    return err;
  };
  const rawFn = (name) => {
    if (typeof name !== "string" || !name.trim() || /[\\r\\n]/.test(name)) {
      const e = new TypeError("raw(name) requires a non-empty single-line block name string");
      e.code = "INVALID_OPTION";
      e.toolName = "raw";
      throw e;
    }
    if (!Object.hasOwn(currentRaw, name)) throw missingRawBlockError(name);
    return currentRaw[name];
  };
  const rawProxy = new Proxy(rawFn, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      if (Object.hasOwn(currentRaw, prop)) return currentRaw[prop];
      if (RAW_RESERVED.has(prop)) return undefined;
      throw missingRawBlockError(prop);
    },
    has(_t, prop) {
      return typeof prop === "string" && Object.hasOwn(currentRaw, prop);
    },
    ownKeys() {
      return Object.keys(currentRaw);
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop === "string" && Object.hasOwn(currentRaw, prop)) {
        return { configurable: true, enumerable: true, writable: false, value: currentRaw[prop] };
      }
      return undefined;
    },
  });

  const toolsProxy = new Proxy(Object.create(null), {
    get(_t, prop) {
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON" || prop === "constructor") {
        return undefined;
      }
      return (args, extra) => callHost("tool", extra === undefined ? [prop, args ?? {}] : [prop, args, extra]);
    },
  });

  const MCP_RESERVED = new Set(["then", "toJSON", "constructor", "valueOf", "toString", "inspect"]);
  const mcpFn = (serverName) => {
    if (typeof serverName !== "string" || !serverName.trim()) {
      const e = new TypeError("mcp(name) requires a non-empty server name string");
      e.code = "INVALID_OPTION"; e.toolName = "mcp";
      throw e;
    }
    return new Proxy(Object.create(null), {
      get(_t, prop) {
        if (typeof prop !== "string") return undefined;
        if (MCP_RESERVED.has(prop)) return undefined;
        if (prop === "$tools") return () => callHost("mcp_tools", [serverName]);
        if (prop === "$help") return async (toolName, opts) => {
          if (!toolName) return callHost("help", [serverName]);
          if (opts === undefined) return callHost("help", [serverName + "." + toolName]);
          const cleanOpts = validateDescribeToolOpts("mcp", "$help(toolName, opts)", opts);
          return callHost("describeTool", [serverName + "." + toolName, cleanOpts]);
        };
        if (prop === "$schema") return (toolName) => callHost("describeToolSchema", [serverName + "." + toolName]);
        if (prop === "$call") return (exactName, args, extra) => callHost("mcp_call", extra === undefined ? [serverName, exactName, args ?? {}, true] : [serverName, exactName, args, true, extra]);
        return (args, extra) => callHost("mcp_call", extra === undefined ? [serverName, prop, args ?? {}] : [serverName, prop, args, false, extra]);
      },
    });
  };

  // Chainable shell builder ($)
  const SAFE_SHELL_ARG_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;
  const shellEscapeArg = (v) => {
    const s = String(v);
    if (SAFE_SHELL_ARG_RE.test(s)) return s;
    return "'" + s.replace(/'/g, "'\\\\''") + "'";
  };

  const makeShellBuilder = (command, opts = Object.create(null), capturedStack = "", capturedGen = activeCellGen) => {
    const isSameCell = capturedGen === activeCellGen;
    const callStack = (isSameCell && capturedStack) ? capturedStack : (new Error().stack || "");
    const cellGen = activeCellGen;
    const cfg = Object.create(null);
    cfg.command = command;
    const optCwd = (opts?.["cwd"]);
    const optTimeoutMs = (opts?.["timeoutMs"]);
    const optWaitForMs = (opts?.["waitForMs"]);
    if (optCwd !== undefined) cfg.cwd = optCwd;
    if (optTimeoutMs !== undefined) cfg.timeoutMs = optTimeoutMs;
    if (optWaitForMs !== undefined) cfg.waitForMs = optWaitForMs;
    cfg.nothrow = Boolean((opts?.["nothrow"]));
    cfg.quiet = Boolean((opts?.["quiet"]));
    cfg.survive = Boolean((opts?.["survive"]));
    cfg.mode = (opts?.["mode"]) || "full";
    const activeStack = () => (cellGen === activeCellGen ? callStack : (new Error().stack || ""));
    const run = () => {
      if (cfg.mode === "full") return callHost("shell", [cfg], activeStack()).then(attachShellJobMethods);
      const envCfg = Object.assign(Object.create(null), cfg, { envelope: true });
      return callHost("shell", [envCfg], activeStack()).then((res) =>
        res && res.kind === "job"
          ? attachShellJobMethods(res.value)
          : res && res.kind === "value"
            ? res.value
            : res,
      );
    };
    const nextBuilder = (nextOpts) => makeShellBuilder(command, nextOpts, cellGen === activeCellGen ? callStack : "", cellGen === activeCellGen ? cellGen : activeCellGen);
    const setMode = (mode) => {
      if (cfg.quiet) throw invalidOptionError("bash", "quiet() suppresses output on the resolved job object; do not combine it with text(), lines(), or json()");
      return nextBuilder({ ...cfg, mode });
    };
    const setBoolFlag = (name, flag) => {
      if (typeof flag !== "boolean") throw invalidOptionError("bash", "." + name + "(flag?) requires a boolean when provided");
      if (name === "quiet" && flag && cfg.mode !== "full") {
        throw invalidOptionError("bash", "quiet() suppresses output on the resolved job object; do not combine it with text(), lines(), or json()");
      }
      return nextBuilder({ ...cfg, [name]: flag });
    };
    const builder = {
      cwd(dir) {
        if (typeof dir !== "string" || !dir.trim()) throw invalidOptionError("bash", ".cwd(dir) requires a non-empty directory path string");
        return nextBuilder({ ...cfg, cwd: dir });
      },
      timeout(ms) {
        if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 1 || ms > 14400000) {
          throw invalidOptionError("bash", ".timeout(ms) requires a finite number from 1 to 14400000");
        }
        return nextBuilder({ ...cfg, timeoutMs: Math.trunc(ms) });
      },
      waitFor(ms) {
        if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 2147483647) {
          throw invalidOptionError("bash", ".waitFor(ms) requires a finite number from 0 to 2147483647");
        }
        return nextBuilder({ ...cfg, waitForMs: Math.trunc(ms) });
      },
      background(options, ...extra) {
        noExtraArgs("bash", extra, "background({ wake }) takes only 1 argument");
        if (!options || typeof options !== "object" || Array.isArray(options)) {
          throw invalidOptionError("bash", "background({wake}): wake must be a boolean");
        }
        for (const k of Object.keys(options)) {
          if (k !== "wake") throw invalidOptionError("bash", 'background(opts): unknown option "' + k + '" (allowed: wake)');
        }
        const wake = options.wake;
        if (typeof wake !== "boolean") throw invalidOptionError("bash", "background({wake}): wake must be a boolean");
        if (cfg.waitForMs !== undefined || cfg.mode !== "full" || cfg.quiet) {
          throw invalidOptionError("bash", "background() returns a job handle; use it instead of waitFor(), quiet(), text(), lines() or json()");
        }
        const bgCfg = Object.assign(Object.create(null), cfg, { waitForMs: 0, backgroundWake: wake });
        const stackAtCall = activeStack();
        let started = null;
        const start = () => (started ??= callHost("shell", [bgCfg], stackAtCall).then(attachShellJobMethods));
        const lazyHandle = {
          then(onFulfilled, onRejected) { return start().then(onFulfilled, onRejected); },
          catch(onRejected) { return start().catch(onRejected); },
          finally(onFinally) { return start().finally(onFinally); },
        };
        for (const m of ["cwd", "timeout", "waitFor", "nothrow", "quiet", "survive", "text", "lines", "json", "background"]) {
          Object.defineProperty(lazyHandle, m, {
            value: () => {
              throw invalidOptionError(
                "bash",
                "background() is terminal: no modifiers can be chained after it. Put .cwd()/.timeout()/.nothrow()/.survive() before it; .quiet(true), .waitFor(), .text(), .lines(), and .json() cannot be combined with background().",
              );
            },
            enumerable: false,
            configurable: true,
          });
        }
        return lazyHandle;
      },
      nothrow(flag = true) { return setBoolFlag("nothrow", flag); },
      quiet(flag = true) { return setBoolFlag("quiet", flag); },
      survive(flag = true) { return setBoolFlag("survive", flag); },
      text() { return setMode("text"); },
      json() { return setMode("json"); },
      lines() { return setMode("lines"); },
      then(onFulfilled, onRejected) {
        return run().then(onFulfilled, onRejected);
      },
      catch(onRejected) {
        return run().catch(onRejected);
      },
      finally(onFinally) {
        return run().finally(onFinally);
      },
    };
    return builder;
  };

  const validateShellCmd = (cmd) => {
    if (typeof cmd !== "string" || cmd.trim() === "") {
      const e = new TypeError("$(cmd) requires a non-empty command string or tagged $ template");
      e.code = "INVALID_OPTION"; e.toolName = "bash";
      throw e;
    }
    if (cmd.indexOf("\\0") !== -1) {
      const e = new TypeError("Shell command must not contain NUL (\\\\0) bytes (template literals cook \\\\0; use $(String.raw\`...\`) or raw(NAME))");
      e.code = "INVALID_OPTION"; e.toolName = "bash";
      throw e;
    }
    return cmd;
  };
  const rawShellTokens = new WeakMap();
  const dollarFn = (first, ...rest) => {
    if (Array.isArray(first) && Object.hasOwn(first, "raw")) {
      if (first.some((part) => part === undefined)) {
        const e = new TypeError("Tagged $ template contains an invalid JS escape sequence (e.g. \\\\u or \\\\x); escape backslashes or use $(String.raw\`...\`) or raw(NAME)");
        e.code = "INVALID_OPTION"; e.toolName = "bash";
        throw e;
      }
      let cmd = first[0] ?? "";
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        const rendered =
          arg && typeof arg === "object" && rawShellTokens.has(arg)
            ? rawShellTokens.get(arg)
            : shellEscapeArg(arg);
        if (rendered.indexOf("\\0") !== -1) {
          const e = new TypeError("Interpolated value in tagged $ template contains a NUL (\\\\0) byte; pass binary data via files or base64");
          e.code = "INVALID_OPTION"; e.toolName = "bash";
          throw e;
        }
        cmd += rendered + (first[i + 1] ?? "");
      }
      return makeShellBuilder(validateShellCmd(cmd));
    }
    if (typeof first !== "string") {
      const e = new TypeError("$(cmd) requires a command string or tagged $ template, not " + (Array.isArray(first) ? "an array" : typeof first));
      e.code = "INVALID_OPTION"; e.toolName = "bash";
      throw e;
    }
    if (rest.length > 1 && rest.slice(1).some((a) => a !== undefined)) {
      const e = new TypeError("$(cmd, opts?) takes at most 2 arguments");
      e.code = "INVALID_OPTION"; e.toolName = "bash";
      throw e;
    }
    const rawOpts = rest[0];
    let normalizedOpts = {};
    if (rawOpts !== undefined) {
      if (!rawOpts || typeof rawOpts !== "object" || Array.isArray(rawOpts)) {
        const e = new TypeError("$(cmd, opts?) options must be an object ({ cwd?, timeoutMs?, waitForMs?, nothrow?, quiet?, survive? })");
        e.code = "INVALID_OPTION"; e.toolName = "bash";
        throw e;
      }
      const allowed = new Set(["cwd", "timeoutMs", "waitForMs", "nothrow", "quiet", "survive"]);
      for (const k of Object.keys(rawOpts)) {
        if (!allowed.has(k)) {
          const e = new TypeError('$(cmd, opts): unknown option "' + k + '" (allowed: cwd, timeoutMs, waitForMs, nothrow, quiet, survive — or chain .cwd()/.timeout()/.waitFor()/.nothrow()/.quiet()/.survive())');
          e.code = "INVALID_OPTION"; e.toolName = "bash";
          throw e;
        }
      }
      const o = Object.create(null);
      const cwdOpt = (rawOpts?.["cwd"]);
      if (cwdOpt !== undefined) {
        if (typeof cwdOpt !== "string" || !cwdOpt.trim()) {
          const e = new TypeError("$(cmd, opts): cwd must be a non-empty directory path string");
          e.code = "INVALID_OPTION"; e.toolName = "bash";
          throw e;
        }
        o.cwd = cwdOpt;
      }
      const timeoutOpt = (rawOpts?.["timeoutMs"]);
      if (timeoutOpt !== undefined) {
        if (typeof timeoutOpt !== "number" || !Number.isFinite(timeoutOpt) || timeoutOpt < 1 || timeoutOpt > 14400000) {
          const e = new TypeError("$(cmd, opts): timeoutMs must be a finite number from 1 to 14400000");
          e.code = "INVALID_OPTION"; e.toolName = "bash";
          throw e;
        }
        o.timeoutMs = Math.trunc(timeoutOpt);
      }
      const waitForOpt = (rawOpts?.["waitForMs"]);
      if (waitForOpt !== undefined) {
        if (typeof waitForOpt !== "number" || !Number.isFinite(waitForOpt) || waitForOpt < 0 || waitForOpt > 2147483647) {
          const e = new TypeError("$(cmd, opts): waitForMs must be a finite number from 0 to 2147483647");
          e.code = "INVALID_OPTION"; e.toolName = "bash";
          throw e;
        }
        o.waitForMs = Math.trunc(waitForOpt);
      }
      for (const bk of ["nothrow", "quiet", "survive"]) {
        const bv = (rawOpts?.[bk]);
        if (bv !== undefined) {
          if (typeof bv !== "boolean") {
            const e = new TypeError("$(cmd, opts): " + bk + " must be a boolean");
            e.code = "INVALID_OPTION"; e.toolName = "bash";
            throw e;
          }
          o[bk] = bv;
        }
      }
      normalizedOpts = o;
    }
    return makeShellBuilder(validateShellCmd(first), normalizedOpts);
  };
  dollarFn.raw = (val) => {
    const textVal = String(val);
    const marker = { value: textVal };
    const misuse = () => {
      const e = new TypeError(
        '$.raw(val) returns an interpolation token for tagged $ templates — pass it inside a tagged $ template or use $("...").text(), not $.raw("...").text()',
      );
      e.code = "INVALID_OPERATION";
      e.toolName = "bash";
      throw e;
    };
    for (const m of ["text", "lines", "json", "nothrow", "quiet", "timeout", "waitFor", "background", "cwd", "survive", "then"]) {
      Object.defineProperty(marker, m, { value: misuse, enumerable: false, configurable: false });
    }
    const frozen = Object.freeze(marker);
    rawShellTokens.set(frozen, textVal);
    return frozen;
  };

  const requirePathArg = (fnName, path) => {
    if (typeof path !== "string" || !path.trim()) {
      const e = new TypeError(fnName + " requires a non-empty file path string");
      e.code = "INVALID_OPTION";
      e.toolName = fnName.split("(")[0];
      throw e;
    }
    if (path.indexOf("\\0") !== -1) {
      const e = new TypeError(fnName + " path must not contain NUL (\\\\0) bytes");
      e.code = "INVALID_OPTION";
      e.toolName = fnName.split("(")[0];
      throw e;
    }
    return path;
  };

  const PREVIEW_ALLOWED_KEYS = new Set(["maxDepth", "maxItems", "maxStringChars", "maxTotalChars"]);
  const formatPreviewVm = (value, rawOpts) => {
    if (rawOpts !== undefined) {
      if (!rawOpts || typeof rawOpts !== "object" || Array.isArray(rawOpts)) {
        throw invalidOptionError("preview", "preview(val, opts?) options must be an object ({ maxDepth?, maxItems?, maxStringChars?, maxTotalChars? })");
      }
      for (const k of Object.keys(rawOpts)) {
        if (!PREVIEW_ALLOWED_KEYS.has(k)) {
          throw invalidOptionError("preview", 'preview(val, opts): unknown option "' + k + '" (allowed: maxDepth, maxItems, maxStringChars, maxTotalChars)');
        }
      }
    }
    const opts = rawOpts || {};
    const clampInt = (v, fb, min, max) =>
      typeof v !== "number" || !Number.isFinite(v) ? fb : Math.max(min, Math.min(max, Math.trunc(v)));
    const maxDepth = clampInt(opts.maxDepth, 3, 0, 12);
    const maxItems = clampInt(opts.maxItems, 20, 0, 200);
    const maxStr = clampInt(opts.maxStringChars, 200, 1, 4000);
    const maxTotal = clampInt(opts.maxTotalChars, 16000, 64, 64000);
    const active = new Set();
    let budgetRemaining = maxTotal;
    const consume = (chunk) => { budgetRemaining -= chunk.length; return chunk; };
    const safeCut = (s, max) => {
      let cut = Math.max(0, Math.min(s.length, max));
      if (cut > 0 && cut < s.length) {
        const hi = s.charCodeAt(cut - 1);
        const lo = s.charCodeAt(cut);
        if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) cut--;
      }
      return s.slice(0, cut);
    };
    const safeThrown = (err) => {
      const msg = safeErrMsg(err);
      return consume("[Thrown: " + (msg.length > 160 ? safeCut(msg, 159) + "…" : msg) + "]");
    };
    const renderKey = (k) => (k.length <= 80 ? k : safeCut(k, 79) + "…");
    const joinBlock = (open, close, items, depth, spaceInside) => {
      if (items.length === 0) return open + close;
      const inline = spaceInside ? open + " " + items.join(", ") + " " + close : open + items.join(", ") + close;
      if (!inline.includes("\\n") && inline.length <= 80) return inline;
      const pad = "  ".repeat(depth + 1);
      return open + "\\n" + items.map((it) => pad + it).join(",\\n") + "\\n" + "  ".repeat(depth) + close;
    };
    const render = (v, depth) => {
      if (budgetRemaining <= 0) return "…";
      if (v === null) return consume("null");
      if (v === undefined) return consume("undefined");
      if (typeof v === "string") {
        const limit = depth === 0 && opts.maxStringChars === undefined ? Math.max(maxStr, 800) : maxStr;
        if (v.length <= limit) return consume(JSON.stringify(v));
        return consume(JSON.stringify(safeCut(v, limit)) + "… (" + v.length + " chars)");
      }
      if (typeof v === "bigint") return consume(v + "n");
      if (typeof v === "number" || typeof v === "boolean" || typeof v === "symbol") return consume(String(v));
      if (typeof v === "function") return consume(v.name ? "[Function: " + v.name + "]" : "[Function (anonymous)]");
      if (typeof v === "object") {
        if (v instanceof Date) return consume(Number.isNaN(v.getTime()) ? "Invalid Date" : "Date(" + v.toISOString() + ")");
        if (v instanceof RegExp) return consume("/" + v.source + "/" + v.flags);
        if (v instanceof Error) {
          const head = (v.name || "Error") + (v.message ? ": " + v.message : "");
          const extra = Object.keys(v).filter((k) => k !== "name" && k !== "message");
          if (extra.length === 0) return consume(head);
          return consume(head + " { " + extra.slice(0, maxItems).map((k) => renderKey(k) + ": " + render(v[k], depth + 1)).join(", ") + " }");
        }
        if (ArrayBuffer.isView(v)) {
          const name = v.constructor?.name || "TypedArray";
          if (v instanceof DataView) return consume(name + "(" + v.byteLength + " B)");
          const limit = Math.min(v.length, maxItems);
          const elems = [];
          for (let i = 0; i < limit; i++) elems.push(typeof v[i] === "bigint" ? v[i] + "n" : String(v[i]));
          if (v.length > maxItems) elems.push("… +" + (v.length - maxItems) + " more");
          return consume(name + "(" + v.length + ") [" + elems.join(", ") + "]");
        }
        if (v instanceof ArrayBuffer) return consume("ArrayBuffer(" + v.byteLength + " B)");
        if (active.has(v)) return consume("[Circular]");
        active.add(v);
        try {
          if (v instanceof Map) {
            if (depth >= maxDepth) return consume("Map(" + v.size + ")");
            const shown = [];
            let i = 0;
            for (const [mk, mv] of v.entries()) {
              if (i >= maxItems || budgetRemaining <= 0) { shown.push("… +" + (v.size - i) + " more"); break; }
              shown.push(render(mk, depth + 1) + " => " + render(mv, depth + 1));
              i++;
            }
            return joinBlock("Map(" + v.size + ") {", "}", shown, depth, true);
          }
          if (v instanceof Set) {
            if (depth >= maxDepth) return consume("Set(" + v.size + ")");
            const shown = [];
            let i = 0;
            for (const sv of v.values()) {
              if (i >= maxItems || budgetRemaining <= 0) { shown.push("… +" + (v.size - i) + " more"); break; }
              shown.push(render(sv, depth + 1));
              i++;
            }
            return joinBlock("Set(" + v.size + ") {", "}", shown, depth, true);
          }
          if (Array.isArray(v)) {
            if (depth >= maxDepth) return consume("Array(" + v.length + ")");
            const shown = [];
            const limit = Math.min(v.length, maxItems);
            for (let i = 0; i < limit; i++) {
              if (budgetRemaining <= 0) { shown.push("… +" + (v.length - i) + " more"); return joinBlock("[", "]", shown, depth, false); }
              try { shown.push(render(v[i], depth + 1)); } catch (err) { shown.push(safeThrown(err)); }
            }
            if (v.length > maxItems) shown.push("… +" + (v.length - maxItems) + " more");
            return joinBlock("[", "]", shown, depth, false);
          }
          let keys;
          try { keys = Object.keys(v); } catch (err) { return safeThrown(err); }
          if (depth >= maxDepth) return consume("Object(" + keys.length + " keys)");
          const shown = [];
          const limit = Math.min(keys.length, maxItems);
          for (let i = 0; i < limit; i++) {
            if (budgetRemaining <= 0) { shown.push("… +" + (keys.length - i) + " keys"); return joinBlock("{", "}", shown, depth, true); }
            const k = keys[i];
            try { shown.push(consume(renderKey(k)) + ": " + render(v[k], depth + 1)); }
            catch (err) { shown.push(consume(renderKey(k)) + ": " + safeThrown(err)); }
          }
          if (keys.length > maxItems) shown.push("… +" + (keys.length - maxItems) + " keys");
          return joinBlock("{", "}", shown, depth, true);
        } finally {
          active.delete(v);
        }
      }
      return consume(String(v));
    };
    const out = render(value, 0);
    if (out.length <= maxTotal) return out;
    return safeCut(out, Math.max(0, maxTotal - 32)) + "… (" + (out.length - maxTotal) + " chars truncated)";
  };
  const readFn = async (path, opts, ...extra) => {
    const p = requirePathArg("read(path, opts?)", path);
    noExtraArgs("read", extra, "read(path, opts?) takes at most 2 arguments");
    const cleanReadOpts = checkOpts(
      "read",
      "read(path, opts)",
      opts,
      { offset: "int", limit: "int", lineNumbers: "bool", attach: "bool", includeData: "bool" },
      "read(path, opts?) options must be an object ({ offset?, limit?, lineNumbers?, attach?, includeData? })",
    );
    return callHost("read", [p, cleanReadOpts]);
  };
  readFn.json = async (path, ...extra) => {
    const p = requirePathArg("read.json(path)", path);
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("read.json", "read.json(path) takes only a path argument (no options)");
    }
    let rawText;
    try {
      const noAttach = Object.create(null);
      noAttach.attach = false;
      rawText = await callHost("read", [p, noAttach]);
    } catch (err) {
      if (err && typeof err === "object" && err.toolName === "read") {
        err.toolName = "read.json";
      }
      throw err;
    }
    if (typeof rawText !== "string") {
      const e = new SyntaxError("Cannot parse non-text file as JSON: " + p);
      e.code = "INVALID_JSON";
      e.toolName = "read.json";
      throw e;
    }
    const cleanText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
    try {
      return JSON.parse(cleanText);
    } catch (e) {
      if (e && typeof e === "object") {
        e.code = "INVALID_JSON";
        e.toolName = "read.json";
      }
      throw e;
    }
  };
  const READ_LINES_ALLOWED_KEYS = new Set(["offset", "limit", "lineNumbers", "attach", "includeData"]);
  readFn.lines = async (path, optsOrStart, endLine, ...extra) => {
    const p = requirePathArg("read.lines(path, opts?)", path);
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("read.lines", "read.lines() takes at most 3 arguments: (path, startLine?, endLine?) or (path, { offset?, limit?, lineNumbers? })");
    }
    let readOpts = { attach: false };
    let emptyRange = false;
    if (optsOrStart !== undefined) {
      if (typeof optsOrStart === "number") {
        if (!Number.isInteger(optsOrStart) || optsOrStart < 1) {
          throw invalidOptionError("read.lines", "read.lines(path, startLine?, endLine?): startLine must be an integer >= 1");
        }
        const offset = optsOrStart;
        if (endLine !== undefined) {
          if (typeof endLine !== "number" || !Number.isInteger(endLine)) {
            throw invalidOptionError("read.lines", "read.lines(path, startLine?, endLine?): endLine must be a finite integer");
          }
          const end = endLine;
          if (end < offset) {
            emptyRange = true;
            readOpts = { offset, limit: 1, attach: false };
          } else {
            readOpts = { offset, limit: end - offset + 1, attach: false };
          }
        } else {
          readOpts = { offset, attach: false };
        }
      } else if (optsOrStart && typeof optsOrStart === "object" && !Array.isArray(optsOrStart)) {
        if (endLine !== undefined) {
          throw invalidOptionError("read.lines", "read.lines(path, { offset?, limit?, lineNumbers? }) takes only 2 arguments");
        }
        for (const k of Object.keys(optsOrStart)) {
          if (!READ_LINES_ALLOWED_KEYS.has(k)) {
            throw invalidOptionError(
              "read.lines",
              'read.lines(path, opts): unknown option "' + k + '" (use read.lines(path, startLine, endLine) or read.lines(path, { offset?, limit?, lineNumbers? }))',
            );
          }
        }
        const off = (optsOrStart?.["offset"]);
        if (off !== undefined && (typeof off !== "number" || !Number.isInteger(off) || off < 1)) {
          throw invalidOptionError("read.lines", "read.lines(path, opts): offset must be a finite integer >= 1");
        }
        const lim = (optsOrStart?.["limit"]);
        if (lim !== undefined && (typeof lim !== "number" || !Number.isInteger(lim) || lim < 1)) {
          throw invalidOptionError("read.lines", "read.lines(path, opts): limit must be a finite integer >= 1");
        }
        readOpts = Object.create(null);
        for (const k of Object.keys(optsOrStart)) readOpts[k] = optsOrStart[k];
        readOpts.attach = false;
      } else {
        throw invalidOptionError("read.lines", "read.lines(path, startLine?, endLine?) or read.lines(path, { offset?, limit?, lineNumbers? })");
      }
    }
    const cleanLineOpts = Object.assign(Object.create(null), readOpts);
    let content;
    try {
      content = await callHost("read", [p, cleanLineOpts]);
    } catch (err) {
      // EFBIG is thrown only after existence, readability, non-image, and UTF-8 checks pass;
      // an empty reversed range asks for zero lines and should still succeed.
      if (emptyRange && err && typeof err === "object" && err.code === "EFBIG") {
        return [];
      }
      if (err && typeof err === "object" && err.toolName === "read") {
        err.toolName = "read.lines";
      }
      throw err;
    }
    if (typeof content !== "string") {
      const e = new TypeError("Cannot read " + JSON.stringify(p) + " as text lines (file is an image or binary)");
      e.code = "INVALID_ENCODING";
      e.toolName = "read.lines";
      throw e;
    }
    if (emptyRange || content === "") return [];
    const trimmed = content.replace(/\\r?\\n$/, "");
    return trimmed.split(/\\r?\\n/);
  };
  readFn.hex = async (path, opts, ...extra) => {
    const p = requirePathArg("read.hex(path, opts?)", path);
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("read.hex", "read.hex(path, opts?) takes at most 2 arguments");
    }
    let cleanHexOpts;
    if (opts !== undefined) {
      if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
        throw invalidOptionError("read.hex", "read.hex(path, opts?) options must be an object ({ offsetBytes?, maxBytes? })");
      }
      cleanHexOpts = Object.create(null);
      for (const k of Object.keys(opts)) cleanHexOpts[k] = opts[k];
    }
    return callHost("read_hex", [p, cleanHexOpts]);
  };

  const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const encodeBytesToBase64 = (bytes) => {
    let out = "";
    const len = bytes.length;
    for (let i = 0; i < len; i += 3) {
      const a = bytes[i];
      const hasB = i + 1 < len;
      const hasC = i + 2 < len;
      const b = hasB ? bytes[i + 1] : 0;
      const c = hasC ? bytes[i + 2] : 0;
      const triplet = (a << 16) | (b << 8) | c;
      out += B64_CHARS[(triplet >> 18) & 63];
      out += B64_CHARS[(triplet >> 12) & 63];
      out += hasB ? B64_CHARS[(triplet >> 6) & 63] : "=";
      out += hasC ? B64_CHARS[triplet & 63] : "=";
    }
    return out;
  };
  const toUint8Array = (data) => {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (Array.isArray(data)) {
      const out = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) {
        const v = data[i];
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 255) {
          const e = new TypeError("write.bytes(path, data, opts?) array elements must be integers in 0..255 (invalid element at index " + i + ")");
          e.code = "INVALID_OPTION"; e.toolName = "write.bytes";
          throw e;
        }
        out[i] = v;
      }
      return out;
    }
    const e = new TypeError("write.bytes(path, data, opts?) requires a Uint8Array, ArrayBuffer, TypedArray, or number[] of bytes (0..255)");
    e.code = "INVALID_OPTION"; e.toolName = "write.bytes";
    throw e;
  };

  const remapWriteErr = (subName) => (err) => {
    if (err && typeof err === "object" && err.toolName === "write") {
      err.toolName = subName;
    }
    throw err;
  };
  const validateWriteOpts = (toolName, opts, allowIndent) => {
    if (opts === undefined) return undefined;
    const example = allowIndent ? "{ expectedHash, indent }" : "{ expectedHash: ... }";
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      throw invalidOptionError(
        toolName,
        toolName + " options must be an object (e.g. " + example + "), not " + (opts === null ? "null" : Array.isArray(opts) ? "an array" : typeof opts),
      );
    }
    const allowed = allowIndent ? ["expectedHash", "indent"] : ["expectedHash"];
    for (const k of Object.keys(opts)) {
      if (!allowed.includes(k)) {
        throw invalidOptionError(
          toolName,
          toolName + ': unknown option "' + k + '" (allowed: ' + allowed.join(", ") + ")",
        );
      }
    }
    const clean = Object.create(null);
    const expHash = (opts?.["expectedHash"]);
    if (expHash !== undefined) {
      if (typeof expHash !== "string" || !expHash.trim()) {
        throw invalidOptionError(toolName, toolName + ': expectedHash must be a non-empty SHA-256 hex string or "absent"');
      }
      clean.expectedHash = expHash;
    }
    const indOpt = allowIndent ? (opts?.["indent"]) : undefined;
    if (indOpt !== undefined) {
      if (typeof indOpt !== "number" || !Number.isInteger(indOpt) || indOpt < 0 || indOpt > 10) {
        throw invalidOptionError(toolName, toolName + ": indent must be an integer from 0 to 10");
      }
      clean.indent = indOpt;
    }
    return clean;
  };
  const makeHostWriteOpts = (clean) => {
    if (!clean || clean.expectedHash === undefined) return undefined;
    const hostOpts = Object.create(null);
    hostOpts.expectedHash = clean.expectedHash;
    return hostOpts;
  };
  const writeFn = async (path, content, opts, ...extra) => {
    const p = requirePathArg("write(path, content, opts?)", path);
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("write", "write(path, content, opts?) takes at most 3 arguments");
    }
    if (typeof content !== "string") {
      throw invalidOptionError("write", "write(path, content, opts?) requires a string content argument (use write.json for JSON, or write.bytes / write.base64 for binary data)");
    }
    const clean = validateWriteOpts("write", opts, false);
    return callHost("write", [p, content, makeHostWriteOpts(clean)]);
  };
  writeFn.json = async (path, val, opts, ...extra) => {
    const p = requirePathArg("write.json(path, val, opts?)", path);
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("write.json", "write.json(path, val, opts?) takes at most 3 arguments");
    }
    const clean = validateWriteOpts("write.json", opts, true);
    const indent = clean?.indent ?? 2;
    let serialized;
    try {
      serialized = JSON.stringify(val, null, indent);
    } catch (e) {
      const err = new Error("write.json(" + JSON.stringify(p) + "): value is not JSON-serializable (" + safeErrMsg(e) + ")");
      err.code = "INVALID_JSON"; err.toolName = "write.json";
      throw err;
    }
    if (serialized === undefined) {
      const err = new Error("write.json(" + JSON.stringify(p) + "): value serialized to undefined");
      err.code = "INVALID_JSON"; err.toolName = "write.json";
      throw err;
    }
    return callHost("write", [p, serialized + "\\n", makeHostWriteOpts(clean)]).catch(remapWriteErr("write.json"));
  };
  writeFn.bytes = async (path, data, opts, ...extra) => {
    const p = requirePathArg("write.bytes(path, data, opts?)", path);
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("write.bytes", "write.bytes(path, data, opts?) takes at most 3 arguments");
    }
    const clean = validateWriteOpts("write.bytes", opts, false);
    const u8 = toUint8Array(data);
    return callHost("write_bytes", [p, encodeBytesToBase64(u8), makeHostWriteOpts(clean)]).catch(remapWriteErr("write.bytes"));
  };
  writeFn.base64 = async (path, b64, opts, ...extra) => {
    const p = requirePathArg("write.base64(path, base64, opts?)", path);
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("write.base64", "write.base64(path, base64, opts?) takes at most 3 arguments");
    }
    if (typeof b64 !== "string") {
      throw invalidOptionError("write.base64", "write.base64(path, base64, opts?) requires a base64 string");
    }
    const clean = validateWriteOpts("write.base64", opts, false);
    return callHost("write_bytes", [p, b64, makeHostWriteOpts(clean)]).catch(remapWriteErr("write.base64"));
  };

  const editFn = async (path, oldOrBatch, newStr, ...extra) => {
    const p = requirePathArg("edit(path, oldStr, newStr)", path);
    if (Array.isArray(oldOrBatch)) {
      if (newStr !== undefined || (extra.length > 0 && extra.some((a) => a !== undefined))) {
        throw invalidOptionError("edit", "edit(path, [[old, new], ...]) takes no options (no expectedHash; use write(path, content, { expectedHash }) for hash-guarded writes)");
      }
      if (oldOrBatch.length === 0) {
        throw invalidOptionError("edit", "edit(path, [[old, new], ...]) requires at least one [old, new] pair");
      }
      // Clone pairs and neutralize inherited Array.prototype.toJSON before crossing JSON bridge.
      const cleanBatch = [];
      for (let i = 0; i < oldOrBatch.length; i++) {
        const pair = oldOrBatch[i];
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
          throw invalidOptionError("edit", "Edit " + (i + 1) + ": expected a [string, string] tuple");
        }
        const cleanPair = [pair[0], pair[1]];
        cleanBatch.push(cleanPair);
      }
      return callHost("edit_batch", [p, cleanBatch]);
    }
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("edit", "edit(path, oldStr, newStr) takes no options (no expectedHash; use write(path, content, { expectedHash }) for hash-guarded writes)");
    }
    if (typeof oldOrBatch !== "string" || typeof newStr !== "string") {
      throw invalidOptionError("edit", "edit(path, oldStr, newStr) requires string oldStr & newStr, or an array of [oldStr, newStr] pairs");
    }
    return callHost("edit", [p, oldOrBatch, newStr]);
  };

  const modifyFn = async (path, fn, ...extra) => {
    const p = requirePathArg("modify(path, fn)", path);
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("modify", "modify(path, fn) takes no options (no expectedHash; use write(path, content, { expectedHash }) for hash-guarded writes)");
    }
    if (typeof fn !== "function") {
      throw invalidOptionError("modify", "modify(path, fn) requires a transform function");
    }
    const prep = await callHost("modify_prepare", [p]);
    const nextLf = await fn(prep.lfText);
    if (typeof nextLf !== "string") {
      const err = new TypeError("modify(path, fn) transform function must return a string");
      err.code = "INVALID_RETURN";
      err.toolName = "modify";
      throw err;
    }
    return callHost("modify_commit", [p, prep.prepareId, nextLf]);
  };

  const undoFn = async (path, steps = 1, ...extra) => {
    if (typeof path !== "string" || !path.trim()) {
      throw invalidOptionError("undo", "undo(path, steps = 1) requires a file path string. Call undo.list() to see tracked files.");
    }
    const p = requirePathArg("undo(path, steps = 1)", path);
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("undo", "undo(path, steps = 1) takes at most 2 arguments");
    }
    if (typeof steps !== "number" || !Number.isInteger(steps) || steps < 1) {
      throw invalidOptionError("undo", "undo(path, steps = 1): steps must be a positive integer >= 1");
    }
    return callHost("undo", [p, steps]);
  };
  undoFn.list = async (path, ...extra) => {
    if (extra.length > 0 && extra.some((a) => a !== undefined)) {
      throw invalidOptionError("undo.list", "undo.list(path?) takes at most 1 argument");
    }
    if (path !== undefined) requirePathArg("undo.list(path?)", path);
    return callHost("undo_list", [path]);
  };
  const trashFn = async (path, opts, ...extra) => {
    const p = requirePathArg("trash(path, opts?)", path);
    noExtraArgs("trash", extra, "trash(path, opts?) takes at most 2 arguments");
    const cleanTrashOpts = checkOpts(
      "trash",
      "trash(path, opts)",
      opts,
      { ignoreMissing: "bool" },
      "trash(path, opts?) options must be an object ({ ignoreMissing? })",
    );
    return callHost("trash", [p, cleanTrashOpts]);
  };

  const keepFn = async (name, fn) => {
    if (typeof name !== "string" || !name.trim()) {
      throw invalidOptionError("keep", "keep(name, fn) requires a helper name string");
    }
    if (typeof fn !== "function") {
      throw invalidOptionError("keep", "keep(name, fn) requires a pure function, arrow function, or async function");
    }
    const fnSource = Function.prototype.toString.call(fn);
    return callHost("keep", [name, fnSource]).then((res) => {
      keptThisCell[name] = true;
      let compiledFn = fn;
      if (typeof globalThis.__cm_compile_kept === "function") {
        try {
          const candidate = globalThis.__cm_compile_kept(name, fnSource);
          if (typeof candidate === "function") compiledFn = candidate;
        } catch {
          compiledFn = fn;
        }
      }
      const wrappedKept = function (...callArgs) {
        const callStack = new Error().stack || "";
        const resVal = compiledFn.apply(this, callArgs);
        if (resVal && typeof resVal === "object" && typeof resVal.then === "function") {
          return resVal.catch((err) => {
            throw attachCallSiteStack(err, callStack);
          });
        }
        return resVal;
      };
      try {
        Object.defineProperty(wrappedKept, "name", { value: name, configurable: true });
      } catch {}
      ns[name] = wrappedKept;
      meta[name] = "const";
      if (!Object.hasOwn(globalThis, name) || Object.hasOwn(keptGlobals, name)) {
        keptGlobals[name] = true;
        Object.defineProperty(globalThis, name, {
          get: () => ns[name],
          enumerable: false,
          configurable: true,
        });
      }
      return res;
    });
  };
  keepFn.save = (name) => callHost("keep_save", [name]);

  const safeFormatDiagValue = (val, pretty) => {
    if (typeof val === "string") return val;
    if (val === undefined) return "undefined";
    if (val && typeof val === "object" && (val instanceof Map || val instanceof Set || val instanceof RegExp || val instanceof Error || ArrayBuffer.isView(val))) {
      return formatPreviewVm(val, { maxDepth: 4, maxItems: 50, maxStringChars: 500 });
    }
    try {
      const s = pretty ? JSON.stringify(val, null, 2) : JSON.stringify(val);
      if (typeof s === "string") return s;
    } catch {}
    return formatPreviewVm(val, { maxDepth: 4, maxItems: 50, maxStringChars: 500 });
  };
  const formatConsoleArgs = (args) =>
    args.map((a) => safeFormatDiagValue(a, false)).join(" ");

  const consoleObj = Object.freeze({
    log: (...args) => emitSync("console", { level: "log", text: formatConsoleArgs(args) }),
    info: (...args) => emitSync("console", { level: "info", text: formatConsoleArgs(args) }),
    warn: (...args) => emitSync("console", { level: "warn", text: formatConsoleArgs(args) }),
    error: (...args) => emitSync("console", { level: "error", text: formatConsoleArgs(args) }),
  });

  const personalProxy = new Proxy(personalLib, {
    get(target, prop) { return target[prop]; },
    set() { throw new TypeError("personal library namespace is read-only"); },
    deleteProperty() { throw new TypeError("personal library namespace is read-only"); },
    defineProperty() { throw new TypeError("personal library namespace is read-only"); },
    setPrototypeOf() { throw new TypeError("personal library namespace is read-only"); },
    preventExtensions() { throw new TypeError("personal library namespace is read-only"); },
  });

  const parseFindPaths = (rawOut) => {
    if (Array.isArray(rawOut)) return rawOut;
    if (rawOut === "No files found matching pattern") return [];
    return String(rawOut)
      .split(/\\r?\\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("[") && !/^Showing\\s|^Truncated\\s/i.test(line));
  };

  const globalsMap = {
    text: (val) => emitSync("text", { text: safeFormatDiagValue(val, true) }),
    image: async (val) => {
      if (typeof val === "string") return callHost("image", [val]);
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const clean = Object.create(null);
        if (Object.hasOwn(val, "mimeType")) clean.mimeType = val.mimeType;
        if (Object.hasOwn(val, "data")) clean.data = val.data;
        return callHost("image", [clean]);
      }
      return callHost("image", [val]);
    },
    tools: toolsProxy,
    mcp: mcpFn,
    $: dollarFn,
    read: readFn,
    edit: editFn,
    write: writeFn,
    modify: modifyFn,
    grep: (first, second) => {
      const normalized =
        typeof first === "string"
          ? typeof second === "string"
            ? { pattern: first, path: second }
            : second && typeof second === "object"
              ? { ...second, pattern: first }
              : { pattern: first }
          : first;
      return callHost("grep", [normalized]);
    },
    find: Object.assign(
      (first, second) => callHost("find", [normalizeFindArgs(first, second)]),
      { paths: async (first, second) => parseFindPaths(await callHost("find", [normalizeFindArgs(first, second), true])) },
    ),
    ffind: Object.assign(
      (first, second) => callHost("ffind", [normalizeFindArgs(first, second)]),
      { paths: async (first, second) => parseFindPaths(await callHost("ffind", [normalizeFindArgs(first, second), true])) },
    ),
    preview: (val, opts) => Promise.resolve().then(() => formatPreviewVm(val, opts)),
    table: async (rows, opts) => {
      if (!Array.isArray(rows)) {
        throw invalidOptionError("table", "table(rows, opts?) requires an array of rows");
      }
      const safeCellVal = (v) => {
        if (v === undefined || v === null) return null;
        const t = typeof v;
        if (t === "string" || t === "number" || t === "boolean") return v;
        if (t === "bigint" || t === "symbol" || t === "function") {
          return formatPreviewVm(v, { maxDepth: 2, maxItems: 8, maxStringChars: 200 });
        }
        try {
          if (
            v instanceof Map ||
            v instanceof Set ||
            v instanceof RegExp ||
            v instanceof Error ||
            ArrayBuffer.isView(v)
          ) {
            return formatPreviewVm(v, { maxDepth: 2, maxItems: 8, maxStringChars: 200 });
          }
          const json = JSON.stringify(v);
          return typeof json === "string" ? json : formatPreviewVm(v, { maxDepth: 2, maxItems: 8, maxStringChars: 200 });
        } catch {
          return formatPreviewVm(v, { maxDepth: 2, maxItems: 8, maxStringChars: 200 });
        }
      };
      let explicitCols = null;
      let cleanOpts;
      if (opts !== undefined) {
        if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
          throw invalidOptionError("table", "table(rows, opts?) options must be an object");
        }
        const TABLE_KEYS = new Set(["columns", "maxRows", "maxCellChars", "maxColumns", "maxTotalChars"]);
        cleanOpts = Object.create(null);
        for (const ok of Object.keys(opts)) {
          if (!TABLE_KEYS.has(ok)) {
            throw invalidOptionError("table", 'table(rows, opts): unknown option "' + ok + '" (allowed: columns, maxRows, maxCellChars, maxColumns, maxTotalChars)');
          }
          const ov = opts[ok];
          if (ok === "columns") {
            if (ov !== undefined) {
              if (!Array.isArray(ov)) {
                throw invalidOptionError("table", "table(rows, opts): columns must be an array of column names");
              }
              explicitCols = ov.map((c) => String(c));
              cleanOpts.columns = explicitCols;
            }
          } else if (ov !== undefined) {
            if (typeof ov !== "number" || !Number.isFinite(ov)) {
              throw invalidOptionError("table", "table(rows, opts): " + ok + " must be a finite number");
            }
            cleanOpts[ok] = ov;
          }
        }
      }
      // Preserve own keys whose value is undefined across the JSON host bridge (JSON.stringify omits undefined values).
      // When explicit columns are provided, read ONLY those keys without touching unrequested getters or ownKeys.
      const normalizedRows = rows.map((row) => {
        if (!row || typeof row !== "object" || Array.isArray(row)) return safeCellVal(row);
        const out = Object.create(null);
        let keys;
        if (explicitCols) {
          keys = explicitCols;
        } else {
          try {
            keys = Object.keys(row);
          } catch (e) {
            Object.defineProperty(out, "error", {
              value: "[Thrown: " + safeErrMsg(e) + "]",
              enumerable: true,
              writable: true,
              configurable: true,
            });
            return out;
          }
        }
        for (const k of keys) {
          if (Object.hasOwn(out, k)) continue;
          let v;
          try {
            v = Object.hasOwn(row, k) ? row[k] : undefined;
          } catch (e) {
            v = "[Thrown: " + safeErrMsg(e) + "]";
          }
          Object.defineProperty(out, k, {
            value: safeCellVal(v),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      });
      // Neutralize tampered Array.prototype.toJSON before crossing JSON bridge
      return callHost("table", [normalizedRows, cleanOpts]);
    },
    diff: async (a, b, opts) => {
      if (typeof a !== "string" || typeof b !== "string") {
        throw invalidOptionError("diff", "diff(a, b, opts?) requires string arguments for a and b");
      }
      const cleanDiffOpts = checkOpts(
        "diff",
        "diff(a, b, opts)",
        opts,
        { labelA: "str", labelB: "str", context: "num", maxLines: "num", maxTotalChars: "num", showFormat: "bool", patch: "bool" },
        "diff(a, b, opts?) options must be an object",
      );
      return callHost("diff", [a, b, cleanDiffOpts]);
    },
    vars: () => JSON.parse(globalThis.__cm_vars_json()),
    forget: Object.assign(
      (name) => {
        if (typeof name !== "string" || !name.trim()) {
          throw invalidOptionError("forget", "forget(name) requires a non-empty variable or helper name string");
        }
        const existed = globalThis.__cm_delete(name);
        emitSync("forget", { name });
        return existed;
      },
      {
        all: () => {
          const names = Object.keys(meta).sort();
          for (const key of names) {
            globalThis.__cm_delete(key);
            emitSync("forget", { name: key });
          }
          emitSync("forget", { name: "*" });
          // Suppress publishing newly declared bindings from this cleanup cell so
          // 'const cleared = forget.all(); return cleared;' leaves vars() empty.
          suppressPublishThisCell = true;
          return names;
        },
      },
    ),
    recycle: () => callHost("recycle", []),
    ask: (questions) => callHost("ask", [questions]),
    advisor: (...args) => callHost("advisor", args),
    new_context: (opts) => callHost("new_context", [opts]),
    keep: keepFn,
    jobs: async (opts, ...extra) => {
      noExtraArgs("jobs", extra, "jobs(opts?) takes at most 1 argument");
      const VALID_JOB_STATUSES = new Set(["starting", "running", "exited", "killed", "unknown"]);
      const cleanJobOpts = checkOpts(
        "jobs",
        "jobs(opts)",
        opts,
        {
          running: "bool",
          status: (v) => {
            if (typeof v !== "string" || !VALID_JOB_STATUSES.has(v)) {
              throw invalidOptionError("jobs", 'jobs(opts): status must be one of "starting", "running", "exited", "killed", "unknown"');
            }
            return v;
          },
        },
        "jobs(opts?) requires an object ({ running?, status? })",
      );
      if (cleanJobOpts && cleanJobOpts.running !== undefined && cleanJobOpts.status !== undefined) {
        throw invalidOptionError("jobs", "jobs(opts): specify either running or status, not both");
      }
      return callHost("jobs", cleanJobOpts === undefined ? [] : [cleanJobOpts]).then((list) =>
        Array.isArray(list)
          ? list.map((item) => {
              if (!item || typeof item !== "object") return item;
              const st = typeof item.state === "string" ? item.state : typeof item.status === "string" ? item.status : undefined;
              delete item.status;
              if (st !== undefined) {
                item.state = st;
                Object.defineProperty(item, "status", { get: () => item.state, enumerable: false, configurable: true });
              }
              return item;
            })
          : list,
      );
    },
    job: (id) => {
      const jid = typeof id === "string" ? id.trim() : "";
      if (!jid) {
        throw invalidOptionError("job", "job(id) requires a non-empty jobId string. Call jobs() to list jobs.");
      }
      const p = callHost("job", [jid]).then(attachLookupJobMethods);
      return Object.assign(p, {
        waitFor: async (ms) => {
          validateJobWaitFor(ms);
          return attachLookupJobMethods(await callHost("job_wait_for", ms === undefined ? [jid] : [jid, Math.trunc(ms)]));
        },
        tail: async (opts) => callHost("job_tail", [jid, validateJobTail(opts)]),
        kill: () => callHost("job_kill", [jid]),
        status: () => callHost("job_status", [jid]).then(attachLookupJobMethods),
        adopt: (reason) => callHost("job_adopt", [jid, reason]),
      });
    },
    undo: undoFn,
    trash: trashFn,
    store: Object.assign(async (k, v) => {
      if (typeof k !== "string" || !k) {
        const err = new TypeError("store(key, value) requires a non-empty string key");
        err.code = "INVALID_OPTION"; err.toolName = "store";
        throw err;
      }
      const keyStr = k;
      // Reject Map/Set explicitly in a single JSON.stringify pass so object getters run only once.
      let serialized;
      try {
        serialized = JSON.stringify(v, (_k, val) => {
          if (val instanceof Map || val instanceof Set) {
            const kind = val instanceof Map ? "Map" : "Set";
            const convHint = kind === "Map" ? "[...map] or Object.fromEntries(map)" : "[...set]";
            const err = new Error("store(" + JSON.stringify(keyStr) + "): " + kind + " does not serialize to JSON — convert via " + convHint + " first");
            err.code = "UNSERIALIZABLE"; err.toolName = "store";
            throw err;
          }
          return val;
        });
      } catch (e) {
        if (e && typeof e === "object" && e.code === "UNSERIALIZABLE" && e.toolName === "store") throw e;
        const err = new Error("store(" + JSON.stringify(keyStr) + "): value must be JSON-serializable (" + safeErrMsg(e) + ")");
        err.code = "UNSERIALIZABLE"; err.toolName = "store";
        throw err;
      }
      if (serialized === undefined) {
        const err = new Error("store(" + JSON.stringify(keyStr) + "): value must be JSON-serializable (serialized to undefined)");
        err.code = "UNSERIALIZABLE"; err.toolName = "store";
        throw err;
      }
      return callHost("store_json", [keyStr, serialized]);
    }, {
      delete: async (k) => {
        if (typeof k !== "string" || !k) {
          throw invalidOptionError("store.delete", "store.delete(key) requires a non-empty string key");
        }
        return callHost("store_delete", [k]);
      },
      keys: () => callHost("store_keys", []),
      clear: () => callHost("store_clear", []),
    }),
    load: async (k) => {
      if (typeof k !== "string" || !k) {
        throw invalidOptionError("load", "load(key) requires a non-empty string key");
      }
      return callHost("load", [k]);
    },
    models: Object.freeze({
      classify: (args) => callHost("models_classify", [args]),
      generateImages: (args) => callHost("models_generate_images", [args]),
    }),
    help: (topic) => {
      if (topic === undefined || topic === null) return callHost("help", []);
      if (typeof topic === "string") return callHost("help", [topic]);
      if (typeof topic === "function" || typeof topic === "object") {
        const mapped = helpTargetNames.get(topic);
        if (mapped) return callHost("help", [mapped]);
        for (const k of Object.keys(keptGlobals)) {
          if (ns[k] === topic) return callHost("help", [k]);
        }
        for (const k of Object.keys(ns)) {
          if (ns[k] === topic) return callHost("help", [k]);
        }
        if (typeof topic === "function" && topic.name) {
          return callHost("help", [topic.name]);
        }
      }
      let label;
      try {
        label = String(topic);
      } catch {
        label = Object.prototype.toString.call(topic);
      }
      return callHost("help", [label]);
    },
    raw: rawProxy,
    console: consoleObj,
    sleep: async (ms) => {
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 2147483647) {
        throw invalidOptionError("sleep", "sleep(ms) requires a finite number from 0 to 2147483647");
      }
      return callHost("sleep", [ms]);
    },
    exit: (...args) => {
      exitHasValue = args.length > 0;
      exitValue = args.length > 0 ? args[0] : undefined;
      throw EXIT_SENTINEL;
    },
    searchTools: async (query, opts) => {
      const q = query === undefined ? "" : query;
      if (typeof q !== "string") {
        throw invalidOptionError("searchTools", "searchTools(query, opts?) requires a string query");
      }
      const cleanOpts = checkOpts(
        "searchTools",
        "searchTools(query, opts)",
        opts,
        { namespace: "str", limit: "limitInf", full: "bool", nameOnly: "bool", matchNameOnly: "bool", namesOnly: "bool", compact: "bool" },
        "searchTools(query, opts?) options must be an object",
        "namespace, limit, matchNameOnly, namesOnly, compact, full",
      );
      if (cleanOpts && cleanOpts.namesOnly && cleanOpts.compact) {
        throw invalidOptionError("searchTools", "searchTools(query, opts): specify either namesOnly or compact, not both");
      }
      return callHost("searchTools", cleanOpts === undefined ? [q] : [q, cleanOpts]);
    },
    describeTool: Object.assign(
      async (name, opts) => {
        const target = extractToolTarget("describeTool", "describeTool(nameOrCall, opts?)", name);
        const cleanOpts = validateDescribeToolOpts("describeTool", "describeTool(nameOrCall, opts)", opts);
        return callHost("describeTool", cleanOpts === undefined ? [target] : [target, cleanOpts]);
      },
      {
        schema: async (name) => callHost("describeToolSchema", [extractToolTarget("describeTool.schema", "describeTool.schema(nameOrCall)", name)]),
      },
    ),
    describeNamespace: async (name, opts) => {
      if (name !== undefined && typeof name !== "string") {
        throw invalidOptionError("describeNamespace", "describeNamespace(ns?, opts?) requires a namespace string or undefined");
      }
      const cleanOpts = checkOpts(
        "describeNamespace",
        "describeNamespace(ns?, opts)",
        opts,
        { filter: "str", prefix: "str", namesOnly: "bool", limit: "limitInf", full: "bool", structured: "bool" },
        "describeNamespace(ns?, opts?) options must be an object",
      );
      return callHost("describeNamespace", cleanOpts === undefined ? (name === undefined ? [] : [name]) : [name, cleanOpts]);
    },
    personal: personalProxy,
    notes: (args) => callHost("notes", [args]),
    history: (args) => callHost("history", [args]),
  };

  const helpTargetNames = new WeakMap();
  const proxyGlobals = { raw: true, tools: true, personal: true };
  for (const [k, v] of Object.entries(globalsMap)) {
    if (v && (typeof v === "function" || typeof v === "object")) {
      helpTargetNames.set(v, k);
      if (!proxyGlobals[k]) {
        for (const sk of Object.keys(v)) {
          const sv = v[sk];
          if (sv && typeof sv === "function") {
            helpTargetNames.set(sv, k + "." + sk);
          }
        }
      }
    }
    defineLocked(globalThis, k, v, true);
  }

  Object.defineProperty(globalThis, "_", {
    get() { return lastResult; },
    enumerable: true,
    configurable: false,
  });

  Object.defineProperty(globalThis, "ALL_TOOLS", {
    get() {
      const rawJson = globalThis.__cm_host_sync("all_tools", "[]");
      return JSON.parse(rawJson || "[]");
    },
    enumerable: true,
    configurable: false,
  });

  const dynamicAdapterGlobals = new Set();
  defineLocked(
    globalThis,
    "__cm_sync_adapter_globals",
    (namesJson) => {
      const parsed = JSON.parse(namesJson || "[]");
      const next = new Set(Array.isArray(parsed) ? parsed : []);
      for (const oldName of dynamicAdapterGlobals) {
        if (!next.has(oldName)) {
          delete globalThis[oldName];
          dynamicAdapterGlobals.delete(oldName);
        }
      }
      for (const name of next) {
        if (typeof name !== "string" || !name) continue;
        if (Object.hasOwn(meta, name)) {
          delete ns[name];
          delete meta[name];
        }
        if (Object.hasOwn(globalThis, name)) continue;
        const fn = (...args) => callHost("adapter_call", [name, args]);
        helpTargetNames.set(fn, name);
        Object.defineProperty(globalThis, name, {
          value: fn,
          writable: false,
          enumerable: true,
          configurable: true,
        });
        dynamicAdapterGlobals.add(name);
      }
    },
    false,
  );
})();
`;

export const PRELUDE_HASH = createHash("sha256")
  .update(PRELUDE_SOURCE)
  .update(HOST_GLOBAL_NAMES.join(","))
  .digest("hex");
