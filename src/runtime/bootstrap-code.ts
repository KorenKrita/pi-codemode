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
  let activeCellScope = null;
  let nextHostReqId = 1;
  let barrierCrossedHostReqId = 0;
  let barrierClearedThisCell = false;
  let postBarrierGlobalKeys = null;
  let preservedBarrierSlots = null;
  let hasPreservedPostBindings = false;
  let implicitTailCrossed = false;
  let pendingBarrierBackup = null;
  defineLocked(globalThis, "__cm_begin_cell", () => {
    activeCellScope = null;
    activeCellGen += 1;
    activeCellRunning = true;
    suppressPublishThisCell = false;
    barrierCrossedHostReqId = 0;
    barrierClearedThisCell = false;
    postBarrierGlobalKeys = null;
    preservedBarrierSlots = null;
    hasPreservedPostBindings = false;
    implicitTailCrossed = false;
    keptThisCell = Object.create(null);
    exitHasValue = false;
    exitValue = undefined;
    return activeCellGen;
  }, false);
  let keptThisCell = Object.create(null);
  defineLocked(globalThis, "__cm_end_cell", () => {
    activeCellScope = null;
    preservedBarrierSlots = null;
    hasPreservedPostBindings = false;
    activeCellRunning = false;
    keptThisCell = Object.create(null);
  }, false);

  const safeOwnCtorName = (proto) => {
    if (!proto || proto === nativeObjectProto) return "Object";
    const cDesc = nativeGetOwnPropertyDescriptor(proto, "constructor");
    if (!cDesc || !("value" in cDesc) || typeof cDesc.value !== "function") return "Object";
    const nDesc = nativeGetOwnPropertyDescriptor(cDesc.value, "name");
    return nDesc && "value" in nDesc && typeof nDesc.value === "string" && nDesc.value ? nDesc.value : "Object";
  };

  const describeSafe = (val) => {
    if (val === null) return { typeSummary: "null", sizeSummary: "-" };
    const t = typeof val;
    if (t === "string") return { typeSummary: "string", sizeSummary: val.length + " chars" };
    if (t !== "object") return { typeSummary: t, sizeSummary: "-" };
    try {
      if (nativeIsArray(val)) return { typeSummary: "Array", sizeSummary: val.length + " items" };
      const proto = nativeGetPrototypeOf(val);
      if (nativeIsView(val)) {
        const tag = VIEW_PROTO_TO_TAG.get(proto) || safeOwnCtorName(proto) || "TypedArray";
        const byteLen =
          tag === "DataView"
            ? nativeDataViewByteLengthGet.call(val)
            : nativeTypedArrayByteLengthGet.call(val);
        return { typeSummary: tag, sizeSummary: byteLen + " B" };
      }
      if (proto === nativeArrayBufferProto) {
        return { typeSummary: "ArrayBuffer", sizeSummary: nativeArrayBufferByteLengthGet.call(val) + " B" };
      }
      if (proto === nativeMapProto) {
        return { typeSummary: "Map", sizeSummary: nativeMapSizeGet.call(val) + " entries" };
      }
      if (proto === nativeSetProto) {
        return { typeSummary: "Set", sizeSummary: nativeSetSizeGet.call(val) + " items" };
      }
      if (proto === nativeRegExpProto) return { typeSummary: "RegExp", sizeSummary: "-" };
      if (proto === nativeDateProto) return { typeSummary: "Date", sizeSummary: "-" };
      const errTag = ERROR_PROTO_TO_TAG.get(proto);
      if (errTag) return { typeSummary: errTag, sizeSummary: nativeObjectKeys(val).length + " keys" };
      return { typeSummary: safeOwnCtorName(proto), sizeSummary: nativeObjectKeys(val).length + " keys" };
    } catch {
      return { typeSummary: "Object", sizeSummary: "uninspectable" };
    }
  };

  const keptBindings = Object.create(null);
  const keptGlobals = Object.create(null);
  defineLocked(globalThis, "__cm_get", (k) => ns[k], false);
  defineLocked(globalThis, "__cm_has", (k) => Object.hasOwn(meta, k), false);
  defineLocked(globalThis, "__cm_set", (k, v, kind, isKept = false) => {
    if (!isKept && (suppressPublishThisCell || Object.hasOwn(keptThisCell, k))) return;
    ns[k] = v;
    meta[k] = kind;
    if (isKept) {
      keptBindings[k] = true;
      if (!Object.hasOwn(globalThis, k) || Object.hasOwn(keptGlobals, k)) {
        keptGlobals[k] = true;
        Object.defineProperty(globalThis, k, {
          get: () => ns[k],
          enumerable: false,
          configurable: true,
        });
      }
    }
  }, false);
  defineLocked(globalThis, "__cm_delete", (k) => {
    const existed = Object.hasOwn(meta, k);
    delete ns[k];
    delete meta[k];
    delete keptBindings[k];
    if (Object.hasOwn(keptGlobals, k)) {
      try { delete globalThis[k]; } catch {}
      delete keptGlobals[k];
    }
    return existed;
  }, false);
  defineLocked(globalThis, "__cm_meta_json", () => safeJsonStringify(meta), false);
  defineLocked(globalThis, "__cm_vars_json", () => {
    const names = nativeObjectKeys(meta).sort();
    const list = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const info = describeSafe(ns[name]);
      const rec = nativeObjectCreate(null);
      rec.name = name;
      rec.kind = meta[name];
      rec.typeSummary = info.typeSummary;
      rec.sizeSummary = info.sizeSummary;
      if (nativeObjectHasOwn(keptBindings, name)) rec.kept = true;
      list.push(rec);
    }
    return safeJsonStringify(list);
  }, false);

  // Native built-in captures for prototype-tampering-resistant serialization & integrity checks.
  const nativeJsonStringify = JSON.stringify;
  const nativeJsonParse = JSON.parse;
  const nativeReflectOwnKeys = Reflect.ownKeys;
  const nativeGetOwnPropertySymbols = Object.getOwnPropertySymbols;
  const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const nativeGetPrototypeOf = Object.getPrototypeOf;
  const nativeObjectKeys = Object.keys;
  const nativeObjectIs = Object.is;
  const nativeObjectHasOwn = Object.hasOwn;
  const nativeObjectDefineProperty = Object.defineProperty;
  const nativeObjectCreate = Object.create;
  const nativeObjectIsExtensible = Object.isExtensible;
  const nativeObjectPreventExtensions = Object.preventExtensions;
  const nativeIsArray = Array.isArray;
  const nativeIsView = ArrayBuffer.isView;
  const nativeMapEntries = Map.prototype.entries;
  const nativeSetValues = Set.prototype.values;
  const nativeDateGetTime = Date.prototype.getTime;
  const nativeRegExpSourceGet = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")?.get;
  const nativeRegExpFlagsGet = Object.getOwnPropertyDescriptor(RegExp.prototype, "flags")?.get;
  const nativeTypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
  const nativeTypedArrayBufferGet = Object.getOwnPropertyDescriptor(nativeTypedArrayProto, "buffer")?.get;
  const nativeTypedArrayByteOffsetGet = Object.getOwnPropertyDescriptor(nativeTypedArrayProto, "byteOffset")?.get;
  const nativeTypedArrayByteLengthGet = Object.getOwnPropertyDescriptor(nativeTypedArrayProto, "byteLength")?.get;
  const nativeTypedArrayLengthGet = Object.getOwnPropertyDescriptor(nativeTypedArrayProto, "length")?.get;
  const nativeDataViewBufferGet = Object.getOwnPropertyDescriptor(DataView.prototype, "buffer")?.get;
  const nativeDataViewByteOffsetGet = Object.getOwnPropertyDescriptor(DataView.prototype, "byteOffset")?.get;
  const nativeDataViewByteLengthGet = Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")?.get;
  const nativeArrayBufferByteLengthGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;
  const nativeMapSizeGet = Object.getOwnPropertyDescriptor(Map.prototype, "size")?.get;
  const nativeSetSizeGet = Object.getOwnPropertyDescriptor(Set.prototype, "size")?.get;
  const nativeObjectProto = Object.prototype;
  const mcpProxies = new WeakMap();
  const jobHandleMeta = new WeakMap();
  const pureFnMeta = new WeakMap();
  const nativeAsyncFnProto = Object.getPrototypeOf(async function () {});
  const nativeGenFnProto = Object.getPrototypeOf(function* () {});
  const nativeAsyncGenFnProto = Object.getPrototypeOf(async function* () {});
  const recordPureFn = (fn, src, selfName, inferredName, depNames, getDeps) => {
    if (typeof fn !== "function" || typeof src !== "string" || !src) return fn;
    try {
      if (typeof inferredName === "string" && inferredName) {
        const curName = nativeGetOwnPropertyDescriptor(fn, "name");
        if (curName && "value" in curName && curName.value === "" && curName.configurable) {
          nativeObjectDefineProperty(fn, "name", {
            value: inferredName,
            writable: false,
            enumerable: false,
            configurable: true,
          });
        }
      }
      const proto = nativeGetPrototypeOf(fn);
      const nameDesc = nativeGetOwnPropertyDescriptor(fn, "name");
      const lenDesc = nativeGetOwnPropertyDescriptor(fn, "length");
      const protoDesc = nativeGetOwnPropertyDescriptor(fn, "prototype");
      const hasProtoProp = Boolean(protoDesc);
      const protoPropObj = hasProtoProp && protoDesc && "value" in protoDesc ? protoDesc.value : null;
      const expectedProtoParent =
        protoPropObj && typeof protoPropObj === "object" ? nativeGetPrototypeOf(protoPropObj) : null;
      const expectedProtoKeyCount =
        hasProtoProp && protoPropObj && typeof protoPropObj === "object"
          ? nativeReflectOwnKeys(protoPropObj).length
          : 0;
      const cleanDepNames =
        nativeIsArray(depNames) && depNames.length > 0 && typeof getDeps === "function"
          ? depNames.filter((d) => typeof d === "string" && d.length > 0)
          : null;
      const validDeps = cleanDepNames && cleanDepNames.length === depNames.length ? cleanDepNames : null;
      pureFnMeta.set(fn, {
        src,
        selfName: typeof selfName === "string" && selfName ? selfName : "",
        depNames: validDeps,
        getDeps: validDeps ? getDeps : null,
        proto,
        name: nameDesc && "value" in nameDesc ? nameDesc.value : "",
        nameW: Boolean(nameDesc?.writable),
        nameE: Boolean(nameDesc?.enumerable),
        nameC: Boolean(nameDesc?.configurable),
        len: lenDesc && "value" in lenDesc ? lenDesc.value : 0,
        lenW: Boolean(lenDesc?.writable),
        lenE: Boolean(lenDesc?.enumerable),
        lenC: Boolean(lenDesc?.configurable),
        hasProtoProp,
        protoPropW: Boolean(protoDesc?.writable),
        protoPropE: Boolean(protoDesc?.enumerable),
        protoPropC: Boolean(protoDesc?.configurable),
        protoPropObj,
        expectedProtoParent,
        expectedProtoKeyCount,
      });
    } catch {}
    return fn;
  };
  const recordComputedPureProp = (key, fn, src, selfName, depNames, getDeps) => {
    const holder = { [key]: fn };
    const propKey = nativeReflectOwnKeys(holder)[0];
    if (typeof fn === "function") {
      try {
        const curName = nativeGetOwnPropertyDescriptor(fn, "name");
        if (curName && "value" in curName && curName.value === "" && curName.configurable) {
          const inferred =
            typeof propKey === "symbol"
              ? (propKey.description === undefined ? "" : "[" + propKey.description + "]")
              : String(propKey);
          nativeObjectDefineProperty(fn, "name", {
            value: inferred,
            writable: false,
            enumerable: false,
            configurable: true,
          });
        }
      } catch {}
      recordPureFn(fn, src, selfName, "", depNames, getDeps);
    }
    return holder;
  };
  const isPureFnIntact = (fn, fm) => {
    if (nativeGetPrototypeOf(fn) !== fm.proto) return false;
    if (!nativeObjectIsExtensible(fn)) return false;
    const keys = nativeReflectOwnKeys(fn);
    const expectedCount = fm.hasProtoProp ? 3 : 2;
    if (keys.length !== expectedCount) return false;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k !== "length" && k !== "name" && !(fm.hasProtoProp && k === "prototype")) return false;
    }
    const lenDesc = nativeGetOwnPropertyDescriptor(fn, "length");
    if (
      !lenDesc || !("value" in lenDesc) ||
      lenDesc.value !== fm.len ||
      Boolean(lenDesc.writable) !== fm.lenW ||
      Boolean(lenDesc.enumerable) !== fm.lenE ||
      Boolean(lenDesc.configurable) !== fm.lenC
    ) return false;
    const nameDesc = nativeGetOwnPropertyDescriptor(fn, "name");
    if (
      !nameDesc || !("value" in nameDesc) ||
      nameDesc.value !== fm.name ||
      Boolean(nameDesc.writable) !== fm.nameW ||
      Boolean(nameDesc.enumerable) !== fm.nameE ||
      Boolean(nameDesc.configurable) !== fm.nameC
    ) return false;
    if (fm.hasProtoProp) {
      const pDesc = nativeGetOwnPropertyDescriptor(fn, "prototype");
      if (
        !pDesc || !("value" in pDesc) ||
        pDesc.value !== fm.protoPropObj ||
        Boolean(pDesc.writable) !== fm.protoPropW ||
        Boolean(pDesc.enumerable) !== fm.protoPropE ||
        Boolean(pDesc.configurable) !== fm.protoPropC
      ) return false;
      const pObj = pDesc.value;
      if (!pObj || typeof pObj !== "object") return false;
      if (nativeGetPrototypeOf(pObj) !== fm.expectedProtoParent) return false;
      if (!nativeObjectIsExtensible(pObj)) return false;
      const pKeys = nativeReflectOwnKeys(pObj);
      if (fm.expectedProtoKeyCount === 1) {
        if (pKeys.length !== 1 || pKeys[0] !== "constructor") return false;
        const cDesc = nativeGetOwnPropertyDescriptor(pObj, "constructor");
        if (!cDesc || !("value" in cDesc) || cDesc.value !== fn || !cDesc.writable || cDesc.enumerable || !cDesc.configurable) {
          return false;
        }
      } else if (fm.expectedProtoKeyCount === 0) {
        if (pKeys.length !== 0) return false;
      } else {
        return false;
      }
    }
    return true;
  };
  defineLocked(globalThis, "__cm_pure", recordPureFn, false);
  defineLocked(globalThis, "__cm_pure_prop", recordComputedPureProp, false);
  const nativeArrayProto = Array.prototype;
  const nativeDateProto = Date.prototype;
  const nativeRegExpProto = RegExp.prototype;
  const nativeMapProto = Map.prototype;
  const nativeSetProto = Set.prototype;
  const nativeArrayBufferProto = ArrayBuffer.prototype;
  const nativeDataViewProto = DataView.prototype;
  const nativeUint8ArrayCtor = Uint8Array;
  const nativeDataViewCtor = DataView;
  const nativeDateCtor = Date;
  const nativeRegExpCtor = RegExp;
  const nativeMapCtor = Map;
  const nativeSetCtor = Set;
  const nativeBigIntCtor = BigInt;

  const VIEW_PROTO_TO_TAG = new Map();
  const VIEW_TAG_TO_CTOR = Object.create(null);
  for (const [tag, Ctor] of [
    ["Int8Array", Int8Array],
    ["Uint8Array", Uint8Array],
    ["Uint8ClampedArray", Uint8ClampedArray],
    ["Int16Array", Int16Array],
    ["Uint16Array", Uint16Array],
    ["Int32Array", Int32Array],
    ["Uint32Array", Uint32Array],
    ["Float32Array", Float32Array],
    ["Float64Array", Float64Array],
    ["BigInt64Array", BigInt64Array],
    ["BigUint64Array", BigUint64Array],
    ["DataView", DataView],
  ]) {
    if (typeof Ctor === "function" && Ctor.prototype) {
      VIEW_PROTO_TO_TAG.set(Ctor.prototype, tag);
      VIEW_TAG_TO_CTOR[tag] = Ctor;
    }
  }
  if (typeof Float16Array === "function" && Float16Array.prototype) {
    VIEW_PROTO_TO_TAG.set(Float16Array.prototype, "Float16Array");
    VIEW_TAG_TO_CTOR.Float16Array = Float16Array;
  }

  const ERROR_PROTO_TO_TAG = new Map();
  const ERROR_TAG_TO_CTOR = Object.create(null);
  for (const [tag, Ctor] of [
    ["Error", Error],
    ["TypeError", TypeError],
    ["RangeError", RangeError],
    ["SyntaxError", SyntaxError],
    ["ReferenceError", ReferenceError],
    ["URIError", URIError],
    ["EvalError", EvalError],
    ["AggregateError", AggregateError],
  ]) {
    if (typeof Ctor === "function" && Ctor.prototype) {
      ERROR_PROTO_TO_TAG.set(Ctor.prototype, tag);
      ERROR_TAG_TO_CTOR[tag] = Ctor;
    }
  }
  const STD_ERROR_PROPS = new Set(["name", "message", "stack", "cause"]);

  const PORTABLE_TAG = "__cm_pt";
  const PORTABLE_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const B64_ENC = new Uint8Array(64);
  const B64_DEC = new Int16Array(128).fill(-1);
  for (let i = 0; i < 64; i++) {
    const code = PORTABLE_B64.charCodeAt(i);
    B64_ENC[i] = code;
    B64_DEC[code] = i;
  }
  const nativeTextDecoder = typeof TextDecoder === "function" ? new TextDecoder() : null;
  const nativeTextDecoderDecode = nativeTextDecoder ? TextDecoder.prototype.decode : null;
  const nativeTextEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
  const nativeTextEncoderEncode = nativeTextEncoder ? TextEncoder.prototype.encode : null;
  const encodeU8B64 = (bytes) => {
    const len = bytes.length;
    if (len === 0) return "";
    const outLen = Math.ceil(len / 3) * 4;
    const out = new nativeUint8ArrayCtor(outLen);
    let o = 0;
    const fullEnd = len - (len % 3);
    for (let i = 0; i < fullEnd; i += 3) {
      const t = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out[o++] = B64_ENC[(t >> 18) & 63];
      out[o++] = B64_ENC[(t >> 12) & 63];
      out[o++] = B64_ENC[(t >> 6) & 63];
      out[o++] = B64_ENC[t & 63];
    }
    if (fullEnd < len) {
      const a = bytes[fullEnd];
      const hasB = fullEnd + 1 < len;
      const b = hasB ? bytes[fullEnd + 1] : 0;
      const t = (a << 16) | (b << 8);
      out[o++] = B64_ENC[(t >> 18) & 63];
      out[o++] = B64_ENC[(t >> 12) & 63];
      out[o++] = hasB ? B64_ENC[(t >> 6) & 63] : 61;
      out[o++] = 61;
    }
    if (nativeTextDecoder && nativeTextDecoderDecode) {
      return nativeTextDecoderDecode.call(nativeTextDecoder, out);
    }
    const chunks = [];
    const CHUNK = 8192;
    for (let i = 0; i < outLen; i += CHUNK) {
      chunks.push(String.fromCharCode.apply(null, out.subarray(i, Math.min(outLen, i + CHUNK))));
    }
    return chunks.length === 1 ? chunks[0] : chunks.join("");
  };
  const decodeU8B64 = (str) => {
    const s = String(str);
    let end = s.length;
    while (end > 0 && s.charCodeAt(end - 1) === 61) end--;
    const out = new nativeUint8ArrayCtor(Math.floor((end * 3) / 4));
    let o = 0;
    for (let i = 0; i < end; i += 4) {
      const k0 = s.charCodeAt(i);
      const k1 = s.charCodeAt(i + 1);
      const c0 = k0 < 128 ? B64_DEC[k0] : -1;
      const c1 = k1 < 128 ? B64_DEC[k1] : -1;
      const k2 = i + 2 < end ? s.charCodeAt(i + 2) : 65;
      const k3 = i + 3 < end ? s.charCodeAt(i + 3) : 65;
      const c2 = i + 2 < end ? (k2 < 128 ? B64_DEC[k2] : -1) : 0;
      const c3 = i + 3 < end ? (k3 < 128 ? B64_DEC[k3] : -1) : 0;
      if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) throw new Error("Invalid base64");
      const t = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
      out[o++] = (t >> 16) & 255;
      if (i + 2 < end) out[o++] = (t >> 8) & 255;
      if (i + 3 < end) out[o++] = t & 255;
    }
    return out;
  };
  const UNPORTABLE = Symbol("unportable");
  const BUDGET_EXCEEDED = Symbol("budget_exceeded");
  const nativeArrayJoin = Array.prototype.join;
  const nativeObjectSetPrototypeOf = Object.setPrototypeOf;
  const wireParts = () => nativeObjectSetPrototypeOf([], null);
  const joinWire = (parts, sep = ",") => nativeReflectApply(nativeArrayJoin, parts, [sep]);
  const utf8ByteLength = (str) => {
    if (nativeTextEncoder && nativeTextEncoderEncode) {
      return nativeTextEncoderEncode.call(nativeTextEncoder, str).byteLength;
    }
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
  const safeJsonStringify = (val) => {
    // Fast C-native path when Array.prototype.toJSON and Object.prototype.toJSON are untouched.
    if (
      nativeGetOwnPropertyDescriptor(nativeArrayProto, "toJSON") === undefined &&
      nativeGetOwnPropertyDescriptor(nativeObjectProto, "toJSON") === undefined
    ) {
      return nativeJsonStringify(val);
    }
    const ser = (v) => {
      if (v === null) return "null";
      const t = typeof v;
      if (t === "string") return nativeJsonStringify(v);
      if (t === "boolean") return v ? "true" : "false";
      if (t === "number") return Number.isFinite(v) ? String(v) : "null";
      if (nativeIsArray(v)) {
        const parts = [];
        for (let i = 0; i < v.length; i++) parts.push(v[i] === undefined ? "null" : ser(v[i]));
        return "[" + parts.join(",") + "]";
      }
      const keys = nativeObjectKeys(v);
      const parts = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const pv = v[k];
        if (pv !== undefined) parts.push(nativeJsonStringify(k) + ":" + ser(pv));
      }
      return "{" + parts.join(",") + "}";
    };
    return ser(val);
  };

  let builtinProtoFingerprints = null;
  const captureBuiltinFingerprints = () => {
    const targets = [
      nativeObjectProto,
      nativeArrayProto,
      String.prototype,
      Number.prototype,
      Boolean.prototype,
      Function.prototype,
      nativeAsyncFnProto,
      nativeGenFnProto,
      nativeAsyncGenFnProto,
      nativeMapProto,
      nativeSetProto,
      nativeRegExpProto,
      nativeDateProto,
      Promise.prototype,
      nativeArrayBufferProto,
      nativeDataViewProto,
      nativeTypedArrayProto,
      ...ERROR_PROTO_TO_TAG.keys(),
      ...VIEW_PROTO_TO_TAG.keys(),
    ];
    const seenTargets = new Set();
    const out = [];
    for (const target of targets) {
      if (!target || seenTargets.has(target)) continue;
      seenTargets.add(target);
      const keys = nativeReflectOwnKeys(target);
      const descs = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const d = nativeGetOwnPropertyDescriptor(target, k);
        descs.push([
          k,
          Boolean(d?.enumerable),
          Boolean(d?.configurable),
          Boolean(d?.writable),
          Boolean(d && "value" in d),
          d?.value,
          d?.get,
          d?.set,
        ]);
      }
      out.push([target, nativeGetPrototypeOf(target), nativeObjectIsExtensible(target), descs]);
    }
    return out;
  };
  const areBuiltinsIntact = () => {
    if (!builtinProtoFingerprints) return false;
    for (let i = 0; i < builtinProtoFingerprints.length; i++) {
      const [target, wasProto, wasExtensible, descs] = builtinProtoFingerprints[i];
      if (nativeGetPrototypeOf(target) !== wasProto) return false;
      if (nativeObjectIsExtensible(target) !== wasExtensible) return false;
      const keys = nativeReflectOwnKeys(target);
      if (keys.length !== descs.length) return false;
      for (let j = 0; j < keys.length; j++) {
        const k = keys[j];
        const rec = descs[j];
        if (k !== rec[0]) return false;
        const d = nativeGetOwnPropertyDescriptor(target, k);
        if (!d) return false;
        if (
          Boolean(d.enumerable) !== rec[1] ||
          Boolean(d.configurable) !== rec[2] ||
          Boolean(d.writable) !== rec[3] ||
          ("value" in d) !== rec[4] ||
          !nativeObjectIs(d.value, rec[5]) ||
          !nativeObjectIs(d.get, rec[6]) ||
          !nativeObjectIs(d.set, rec[7])
        ) {
          return false;
        }
      }
    }
    return true;
  };

  const createGraphEncoder = (maxBytes, serializeNodes = false) => {
    // Compact export still builds a graph; portable export retains only completed JSON fragments.
    const nodes = serializeNodes ? wireParts() : [];
    const buffers = serializeNodes ? wireParts() : [];
    const objToId = new Map();
    const bufObjToId = new Map();
    const keyCosts = nativeObjectCreate(null);
    let cachedKeys = 0;
    const keyCost = (k) => {
      const cached = keyCosts[k];
      if (cached !== undefined) return cached;
      const cost = utf8ByteLength(k) + 12;
      // Repeated record shapes use the same exact key cost, even after a binding rolls back.
      if (cachedKeys < 128 && k.length <= 64) {
        keyCosts[k] = cost;
        cachedKeys++;
      }
      return cost;
    };
    const makeRef = (id) => {
      const r = nativeObjectCreate(null);
      r[PORTABLE_TAG] = "ref";
      r.id = id;
      return r;
    };
    let nodeOffset = 0;
    const reserveNode = (node) => {
      const index = nodes.length;
      if (serializeNodes) nodes[index] = "";
      else nodes.push(node);
      return nodeOffset + index;
    };
    let deferNodes = false;
    const finishNode = (id, node) => {
      if (serializeNodes) nodes[id - nodeOffset] = deferNodes ? node : safeJsonStringify(node);
      return makeRef(id);
    };
    let estBytes = 96;
    let addedObjs = null;
    let addedBufs = null;

    const addBudget = (delta) => {
      estBytes += delta;
      return estBytes <= maxBytes;
    };

    const allocBufferId = (ab) => {
      const existing = bufObjToId.get(ab);
      if (existing !== undefined) return existing;
      if (nativeGetPrototypeOf(ab) !== nativeArrayBufferProto) return UNPORTABLE;
      if (!nativeObjectIsExtensible(ab) || nativeReflectOwnKeys(ab).length !== 0) return UNPORTABLE;
      let byteLen;
      let view;
      try {
        if (ab.detached === true) return UNPORTABLE;
        byteLen = nativeArrayBufferByteLengthGet.call(ab);
        view = new nativeUint8ArrayCtor(ab);
      } catch {
        return UNPORTABLE;
      }
      const b64Bytes = Math.ceil(byteLen / 3) * 4 + 3;
      if (!addBudget(b64Bytes)) return BUDGET_EXCEEDED;
      const b64 = encodeU8B64(view);
      const id = buffers.length;
      if (serializeNodes) buffers[id] = b64;
      else buffers.push(b64);
      bufObjToId.set(ab, id);
      if (addedBufs) addedBufs.push(ab);
      return id;
    };

    const encode = (val, depth) => {
      if (depth > 128) return UNPORTABLE;
      if (val === null) {
        if (!addBudget(5)) return BUDGET_EXCEEDED;
        return null;
      }
      const t = typeof val;
      if (t === "boolean") {
        if (!addBudget(6)) return BUDGET_EXCEEDED;
        return val;
      }
      if (t === "string") {
        const len = val.length;
        // Fast O(1) path for strings well below cap; compute exact UTF-8 only when near limit.
        const byteCost = (estBytes + len * 3 + 4 <= maxBytes) ? (len + 4) : (utf8ByteLength(val) + 4);
        if (!addBudget(byteCost)) return BUDGET_EXCEEDED;
        return val;
      }
      if (t === "undefined") {
        if (!addBudget(22)) return BUDGET_EXCEEDED;
        const o = nativeObjectCreate(null);
        o[PORTABLE_TAG] = "undef";
        return o;
      }
      if (t === "number") {
        if (Number.isNaN(val)) {
          if (!addBudget(30)) return BUDGET_EXCEEDED;
          const o = nativeObjectCreate(null); o[PORTABLE_TAG] = "num"; o.v = "NaN"; return o;
        }
        if (!Number.isFinite(val)) {
          if (!addBudget(32)) return BUDGET_EXCEEDED;
          const o = nativeObjectCreate(null); o[PORTABLE_TAG] = "num"; o.v = val > 0 ? "Inf" : "-Inf"; return o;
        }
        if (nativeObjectIs(val, -0)) {
          if (!addBudget(30)) return BUDGET_EXCEEDED;
          const o = nativeObjectCreate(null); o[PORTABLE_TAG] = "num"; o.v = "-0"; return o;
        }
        if (!addBudget(16)) return BUDGET_EXCEEDED;
        return val;
      }
      if (t === "bigint") {
        const s = val.toString();
        if (!addBudget(s.length + 28)) return BUDGET_EXCEEDED;
        // A guest override can return something other than a string. Don't serialize
        // it while a binding is still being validated and may be rolled back.
        if (serializeNodes && typeof s !== "string") deferNodes = true;
        const o = nativeObjectCreate(null); o[PORTABLE_TAG] = "bigint"; o.v = s; return o;
      }
      if (t === "function") {
        const fm = pureFnMeta.get(val);
        if (!fm) return UNPORTABLE;
        const existingFnId = objToId.get(val);
        if (existingFnId !== undefined) {
          if (!addBudget(26)) return BUDGET_EXCEEDED;
          return makeRef(existingFnId);
        }
        if (!isPureFnIntact(val, fm)) return UNPORTABLE;
        let depBudget = 0;
        if (fm.depNames && fm.depNames.length > 0) {
          depBudget = 16;
          for (let i = 0; i < fm.depNames.length; i++) {
            depBudget += utf8ByteLength(fm.depNames[i]) + 4;
          }
        }
        if (!addBudget(utf8ByteLength(fm.src) + utf8ByteLength(fm.name) + utf8ByteLength(fm.selfName) + depBudget + 48)) {
          return BUDGET_EXCEEDED;
        }
        const fnNode = nativeObjectCreate(null);
        fnNode.t = "fn";
        fnNode.s = fm.src;
        if (fm.name) fnNode.n = fm.name;
        if (fm.selfName) fnNode.sn = fm.selfName;
        const fnId = reserveNode(fnNode);
        objToId.set(val, fnId);
        if (addedObjs) addedObjs.push(val);
        if (fm.depNames && fm.depNames.length > 0) {
          let depVals;
          try {
            depVals = fm.getDeps();
          } catch {
            return UNPORTABLE;
          }
          if (!nativeIsArray(depVals) || depVals.length !== fm.depNames.length) return UNPORTABLE;
          const encodedDeps = new Array(depVals.length);
          for (let i = 0; i < depVals.length; i++) {
            const ev = encode(depVals[i], depth + 1);
            if (ev === UNPORTABLE || ev === BUDGET_EXCEEDED) return ev;
            encodedDeps[i] = ev;
          }
          fnNode.dn = fm.depNames.slice();
          if (serializeNodes) deferNodes = true;
          fnNode.dv = encodedDeps;
        }
        return finishNode(fnId, fnNode);
      }
      if (t !== "object") return UNPORTABLE;

      const existingId = objToId.get(val);
      if (existingId !== undefined) {
        if (!addBudget(26)) return BUDGET_EXCEEDED;
        return makeRef(existingId);
      }

      const proto = nativeGetPrototypeOf(val);
      const placeholder = nativeObjectCreate(null);
      const id = reserveNode(placeholder);
      objToId.set(val, id);
      if (addedObjs) addedObjs.push(val);
      if (!addBudget(36)) return BUDGET_EXCEEDED;

      // Date
      if (proto === nativeDateProto) {
        if (!nativeObjectIsExtensible(val) || nativeReflectOwnKeys(val).length !== 0) return UNPORTABLE;
        let ms;
        try { ms = nativeDateGetTime.call(val); } catch { return UNPORTABLE; }
        placeholder.t = "date";
        placeholder.v = Number.isNaN(ms) ? "NaN" : ms;
        return finishNode(id, placeholder);
      }
      // RegExp
      if (proto === nativeRegExpProto) {
        if (!nativeObjectIsExtensible(val)) return UNPORTABLE;
        const keys = nativeReflectOwnKeys(val);
        if (keys.length !== 1 || keys[0] !== "lastIndex") return UNPORTABLE;
        const liDesc = nativeGetOwnPropertyDescriptor(val, "lastIndex");
        if (!liDesc || !("value" in liDesc) || typeof liDesc.value !== "number" || !Number.isInteger(liDesc.value) || liDesc.value < 0) {
          return UNPORTABLE;
        }
        let src;
        let flg;
        try {
          src = nativeRegExpSourceGet.call(val);
          flg = nativeRegExpFlagsGet.call(val);
        } catch {
          return UNPORTABLE;
        }
        if (!addBudget(utf8ByteLength(src) + flg.length + 24)) return BUDGET_EXCEEDED;
        placeholder.t = "regexp";
        placeholder.s = src;
        placeholder.f = flg;
        placeholder.li = liDesc.value;
        return finishNode(id, placeholder);
      }
      // ArrayBuffer
      if (proto === nativeArrayBufferProto) {
        const bufId = allocBufferId(val);
        if (bufId === UNPORTABLE || bufId === BUDGET_EXCEEDED) return bufId;
        placeholder.t = "ab";
        placeholder.b = bufId;
        return finishNode(id, placeholder);
      }
      // TypedArray & DataView
      if (nativeIsView(val)) {
        const viewTag = VIEW_PROTO_TO_TAG.get(proto);
        if (!viewTag || !nativeObjectIsExtensible(val)) return UNPORTABLE;
        let ab;
        let byteOffset;
        let lenOrByteLen;
        try {
          if (viewTag === "DataView") {
            if (nativeReflectOwnKeys(val).length !== 0) return UNPORTABLE;
            ab = nativeDataViewBufferGet.call(val);
            byteOffset = nativeDataViewByteOffsetGet.call(val);
            lenOrByteLen = nativeDataViewByteLengthGet.call(val);
          } else {
            const taLen = nativeTypedArrayLengthGet.call(val);
            if (nativeGetOwnPropertySymbols(val).length !== 0) return UNPORTABLE;
            ab = nativeTypedArrayBufferGet.call(val);
            byteOffset = nativeTypedArrayByteOffsetGet.call(val);
            lenOrByteLen = taLen;
            // Touch byteLength to ensure view is not detached.
            nativeTypedArrayByteLengthGet.call(val);
            // Check backing buffer budget in O(1) before scanning own keys on large views.
            if (!bufObjToId.has(ab)) {
              const abLen = nativeArrayBufferByteLengthGet.call(ab);
              if (estBytes + Math.ceil(abLen / 3) * 4 + 3 > maxBytes) return BUDGET_EXCEEDED;
            }
            if (taLen <= 16384) {
              if (nativeReflectOwnKeys(val).length !== taLen) return UNPORTABLE;
            } else if (typeof globalThis.__cm_ta_has_extra_keys !== "function" || globalThis.__cm_ta_has_extra_keys(val, taLen)) {
              return UNPORTABLE;
            }
          }
        } catch {
          return UNPORTABLE;
        }
        const bufId = allocBufferId(ab);
        if (bufId === UNPORTABLE || bufId === BUDGET_EXCEEDED) return bufId;
        placeholder.t = "view";
        placeholder.vt = viewTag;
        placeholder.b = bufId;
        placeholder.o = byteOffset;
        placeholder.l = lenOrByteLen;
        return finishNode(id, placeholder);
      }
      // Map
      if (proto === nativeMapProto) {
        if (!nativeObjectIsExtensible(val) || nativeReflectOwnKeys(val).length !== 0) return UNPORTABLE;
        const entries = [];
        let iter;
        try { iter = nativeMapEntries.call(val); } catch { return UNPORTABLE; }
        for (const [mk, mv] of iter) {
          const ek = encode(mk, depth + 1);
          if (ek === UNPORTABLE || ek === BUDGET_EXCEEDED) return ek;
          const ev = encode(mv, depth + 1);
          if (ev === UNPORTABLE || ev === BUDGET_EXCEEDED) return ev;
          entries.push([ek, ev]);
        }
        placeholder.t = "map";
        placeholder.e = entries;
        return finishNode(id, placeholder);
      }
      // Set
      if (proto === nativeSetProto) {
        if (!nativeObjectIsExtensible(val) || nativeReflectOwnKeys(val).length !== 0) return UNPORTABLE;
        const values = [];
        let iter;
        try { iter = nativeSetValues.call(val); } catch { return UNPORTABLE; }
        for (const sv of iter) {
          const ev = encode(sv, depth + 1);
          if (ev === UNPORTABLE || ev === BUDGET_EXCEEDED) return ev;
          values.push(ev);
        }
        placeholder.t = "set";
        placeholder.v = values;
        return finishNode(id, placeholder);
      }
      // Built-in Error subclasses
      const errTag = ERROR_PROTO_TO_TAG.get(proto);
      if (errTag) {
        if (!nativeObjectIsExtensible(val)) return UNPORTABLE;
        const keys = nativeReflectOwnKeys(val);
        const std = [];
        const props = [];
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (typeof k !== "string") return UNPORTABLE;
          const desc = nativeGetOwnPropertyDescriptor(val, k);
          if (!desc || !("value" in desc)) return UNPORTABLE;
          if (!desc.enumerable) {
            const isStd = STD_ERROR_PROPS.has(k) || (errTag === "AggregateError" && k === "errors");
            if (!isStd || !desc.writable || !desc.configurable) return UNPORTABLE;
            const ev = encode(desc.value, depth + 1);
            if (ev === UNPORTABLE || ev === BUDGET_EXCEEDED) return ev;
            if (!addBudget(utf8ByteLength(k) + 8)) return BUDGET_EXCEEDED;
            std.push([k, ev]);
          } else {
            const ev = encode(desc.value, depth + 1);
            if (ev === UNPORTABLE || ev === BUDGET_EXCEEDED) return ev;
            if (!addBudget(utf8ByteLength(k) + 12)) return BUDGET_EXCEEDED;
            if (!desc.writable || !desc.configurable) {
              props.push([k, ev, desc.writable ? 1 : 0, desc.configurable ? 1 : 0]);
            } else {
              props.push([k, ev]);
            }
          }
        }
        placeholder.t = "err";
        placeholder.et = errTag;
        placeholder.std = std;
        placeholder.p = props;
        return finishNode(id, placeholder);
      }
      // Dense plain Array
      if (nativeIsArray(val)) {
        if (proto !== nativeArrayProto || !nativeObjectIsExtensible(val)) return UNPORTABLE;
        const lenDesc = nativeGetOwnPropertyDescriptor(val, "length");
        if (!lenDesc || !("value" in lenDesc) || typeof lenDesc.value !== "number" || !Number.isInteger(lenDesc.value) || lenDesc.value < 0) {
          return UNPORTABLE;
        }
        const len = lenDesc.value;
        const ownKeys = nativeReflectOwnKeys(val);
        if (ownKeys.length !== len + 1) return UNPORTABLE; // sparse holes, expando props, or symbols
        const items = [];
        for (let i = 0; i < len; i++) {
          const desc = nativeGetOwnPropertyDescriptor(val, i);
          if (!desc || !("value" in desc) || !desc.enumerable || !desc.writable || !desc.configurable) return UNPORTABLE;
          const ev = encode(desc.value, depth + 1);
          if (ev === UNPORTABLE || ev === BUDGET_EXCEEDED) return ev;
          items.push(ev);
        }
        placeholder.t = "arr";
        placeholder.v = items;
        return finishNode(id, placeholder);
      }
      // Portable live MCP proxy handles created by mcp(serverName) (no custom target mutations).
      const mcpServerName = mcpProxies.get(val);
      if (mcpServerName !== undefined) {
        if (proto !== null || !nativeObjectIsExtensible(val) || nativeReflectOwnKeys(val).length !== 0) {
          return UNPORTABLE;
        }
        if (!addBudget(utf8ByteLength(mcpServerName) + 16)) return BUDGET_EXCEEDED;
        placeholder.t = "mcp";
        placeholder.s = mcpServerName;
        return finishNode(id, placeholder);
      }
      // Portable shell/lookup job handle objects created by makeJobHandleAttach()
      const jhMeta = jobHandleMeta.get(val);
      if (jhMeta && proto === nativeObjectProto) {
        const idDesc = nativeGetOwnPropertyDescriptor(val, "jobId");
        if (!idDesc || !("value" in idDesc) || !idDesc.enumerable || idDesc.value !== jhMeta.id) return UNPORTABLE;
        const jKeys = nativeReflectOwnKeys(val);
        let matchedAttached = 0;
        const jEntries = [];
        for (let i = 0; i < jKeys.length; i++) {
          const k = jKeys[i];
          if (typeof k !== "string") return UNPORTABLE;
          const desc = nativeGetOwnPropertyDescriptor(val, k);
          if (!desc) return UNPORTABLE;
          const orig = jhMeta.attached.get(k);
          if (orig) {
            if (
              Boolean(desc.enumerable) !== Boolean(orig.enumerable) ||
              Boolean(desc.configurable) !== Boolean(orig.configurable) ||
              Boolean(desc.writable) !== Boolean(orig.writable) ||
              ("value" in desc) !== ("value" in orig) ||
              !nativeObjectIs(desc.value, orig.value) ||
              !nativeObjectIs(desc.get, orig.get) ||
              !nativeObjectIs(desc.set, orig.set)
            ) {
              return UNPORTABLE;
            }
            matchedAttached++;
            continue;
          }
          if (!("value" in desc) || !desc.enumerable) return UNPORTABLE;
          const ev = encode(desc.value, depth + 1);
          if (ev === UNPORTABLE || ev === BUDGET_EXCEEDED) return ev;
          if (!addBudget(utf8ByteLength(k) + 12)) return BUDGET_EXCEEDED;
          if (!desc.writable || !desc.configurable) {
            jEntries.push([k, ev, desc.writable ? 1 : 0, desc.configurable ? 1 : 0]);
          } else {
            jEntries.push([k, ev]);
          }
        }
        if (matchedAttached !== jhMeta.attached.size) return UNPORTABLE;
        placeholder.t = "job";
        placeholder.jk = jhMeta.kind;
        if (jhMeta.hasOutput) placeholder.ho = 1;
        if (jhMeta.hasExitCode) placeholder.he = 1;
        if (jhMeta.quiet) placeholder.q = 1;
        if (!nativeObjectIsExtensible(val)) placeholder.ne = 1;
        placeholder.e = jEntries;
        return finishNode(id, placeholder);
      }
      // Plain / null-prototype object
      if (proto !== nativeObjectProto && proto !== null) return UNPORTABLE;
      const keys = nativeReflectOwnKeys(val);
      const entries = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (typeof k !== "string") return UNPORTABLE;
        const desc = nativeGetOwnPropertyDescriptor(val, k);
        if (!desc || !("value" in desc) || !desc.enumerable) return UNPORTABLE;
        const ev = encode(desc.value, depth + 1);
        if (ev === UNPORTABLE || ev === BUDGET_EXCEEDED) return ev;
        if (!addBudget(serializeNodes ? keyCost(k) : utf8ByteLength(k) + 12)) return BUDGET_EXCEEDED;
        if (!desc.writable || !desc.configurable) {
          entries.push([k, ev, desc.writable ? 1 : 0, desc.configurable ? 1 : 0]);
        } else {
          entries.push([k, ev]);
        }
      }
      placeholder.t = "obj";
      if (proto === null) placeholder.np = 1;
      if (!nativeObjectIsExtensible(val)) placeholder.ne = 1;
      placeholder.e = entries;
      return finishNode(id, placeholder);
    };

    const beginTx = () => {
      const snapNodes = nodes.length;
      const snapBufs = buffers.length;
      const snapBytes = estBytes;
      const txObjs = [];
      const txBufs = [];
      addedObjs = txObjs;
      addedBufs = txBufs;
      deferNodes = false;
      return {
        snapBufs,
        commit() {
          if (serializeNodes) {
            nodeOffset += nodes.length;
            nodes.length = 0;
          }
          addedObjs = null;
          addedBufs = null;
        },
        rollback() {
          nodes.length = snapNodes;
          buffers.length = snapBufs;
          estBytes = snapBytes;
          for (let i = 0; i < txObjs.length; i++) objToId.delete(txObjs[i]);
          for (let i = 0; i < txBufs.length; i++) bufObjToId.delete(txBufs[i]);
          addedObjs = null;
          addedBufs = null;
        },
      };
    };

    const encodeTransactional = (val) => {
      const tx = beginTx();
      const res = encode(val, 0);
      if (res === UNPORTABLE || res === BUDGET_EXCEEDED) tx.rollback();
      else tx.commit();
      return res;
    };

    const joinSerializedNodes = () => {
      if (deferNodes) {
        for (let i = 0; i < nodes.length; i++) {
          if (typeof nodes[i] !== "string") nodes[i] = safeJsonStringify(nodes[i]);
        }
      }
      return joinWire(nodes);
    };
    return { nodes, buffers, encode, beginTx, encodeTransactional, addBudget, joinSerializedNodes };
  };

  const decodePortableValV1 = (val) => {
    if (val === null || typeof val !== "object") return val;
    if (nativeIsArray(val)) return val.map(decodePortableValV1);
    if (nativeObjectHasOwn(val, PORTABLE_TAG)) {
      const tag = val[PORTABLE_TAG];
      if (tag === "undef") return undefined;
      if (tag === "num") return val.v === "NaN" ? NaN : val.v === "Inf" ? Infinity : val.v === "-Inf" ? -Infinity : -0;
      if (tag === "bigint") return nativeBigIntCtor(val.v);
      if (tag === "date") return new nativeDateCtor(val.v);
      if (tag === "regexp") return new nativeRegExpCtor(val.s, val.f);
      if (tag === "u8") return decodeU8B64(val.v);
      if (tag === "map") return new nativeMapCtor(val.entries.map(([k, v]) => [decodePortableValV1(k), decodePortableValV1(v)]));
      if (tag === "set") return new nativeSetCtor(val.values.map(decodePortableValV1));
      if (tag === "nullObj" || tag === "escObj") {
        const obj = tag === "nullObj" ? nativeObjectCreate(null) : {};
        for (const [k, v] of val.entries) {
          nativeObjectDefineProperty(obj, k, { value: decodePortableValV1(v), enumerable: true, writable: true, configurable: true });
        }
        return obj;
      }
    }
    const obj = {};
    for (const k of nativeObjectKeys(val)) {
      nativeObjectDefineProperty(obj, k, { value: decodePortableValV1(val[k]), enumerable: true, writable: true, configurable: true });
    }
    return obj;
  };

  const FAILED_NODE = Symbol("failed_node");
  const createGraphDecoder = (nodes, buffers, strict = true) => {
    const decodedBuffers = new Array(buffers.length);
    for (let i = 0; i < buffers.length; i++) {
      decodedBuffers[i] = decodeU8B64(buffers[i]).buffer;
    }
    const decodedNodes = new Array(nodes.length);
    const failedNodes = new Set();
    const fnDepBinders = new Map();
    // Pass 1: pre-allocate all containers so cycles & shared refs resolve cleanly.
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || typeof n !== "object") throw new Error("Invalid portable node");
      switch (n.t) {
        case "obj":
          decodedNodes[i] = n.np ? nativeObjectCreate(null) : {};
          break;
        case "job":
          decodedNodes[i] = {};
          break;
        case "mcp":
          if (typeof n.s !== "string" || !n.s.trim()) throw new Error("Invalid portable mcp node");
          decodedNodes[i] = mcpFn(n.s);
          break;
        case "fn": {
          try {
            if (typeof n.s !== "string" || !n.s || typeof globalThis.__cm_compile_pure !== "function") {
              throw new Error("Cannot restore pure function node");
            }
            const fnName = typeof n.n === "string" ? n.n : "";
            const fnSelf = typeof n.sn === "string" ? n.sn : "";
            const hasDeps = n.dn !== undefined || n.dv !== undefined;
            if (hasDeps) {
              if (!nativeIsArray(n.dn) || !nativeIsArray(n.dv) || n.dn.length === 0 || n.dn.length !== n.dv.length) {
                throw new Error("Invalid captured dependency metadata on pure function node");
              }
              const compiledPair = globalThis.__cm_compile_pure(n.s, fnName, fnSelf, n.dn);
              if (!nativeIsArray(compiledPair) || typeof compiledPair[0] !== "function" || typeof compiledPair[1] !== "function") {
                throw new Error("Pure function recompilation with dependencies did not return [fn, binder]");
              }
              fnDepBinders.set(i, {
                binder: compiledPair[1],
                src: n.s,
                fnSelf,
                fnName,
                depNames: n.dn.slice(),
              });
              decodedNodes[i] = compiledPair[0];
            } else {
              const compiled = globalThis.__cm_compile_pure(n.s, fnName, fnSelf);
              if (typeof compiled !== "function") {
                throw new Error("Pure function recompilation did not return a function");
              }
              recordPureFn(compiled, n.s, fnSelf, fnName);
              decodedNodes[i] = compiled;
            }
          } catch (err) {
            if (strict) throw err;
            failedNodes.add(i);
            decodedNodes[i] = FAILED_NODE;
          }
          break;
        }
        case "arr":
          decodedNodes[i] = new Array(n.v.length);
          break;
        case "map":
          decodedNodes[i] = new nativeMapCtor();
          break;
        case "set":
          decodedNodes[i] = new nativeSetCtor();
          break;
        case "date":
          decodedNodes[i] = new nativeDateCtor(n.v === "NaN" ? NaN : n.v);
          break;
        case "regexp": {
          const r = new nativeRegExpCtor(n.s, n.f);
          if (typeof n.li === "number") r.lastIndex = n.li;
          decodedNodes[i] = r;
          break;
        }
        case "ab":
          decodedNodes[i] = decodedBuffers[n.b];
          break;
        case "view": {
          const Ctor = VIEW_TAG_TO_CTOR[n.vt];
          if (!Ctor) throw new Error("Unsupported typed view: " + n.vt);
          decodedNodes[i] = new Ctor(decodedBuffers[n.b], n.o, n.l);
          break;
        }
        case "err": {
          const Ctor = ERROR_TAG_TO_CTOR[n.et];
          if (!Ctor) throw new Error("Unsupported error type: " + n.et);
          decodedNodes[i] = n.et === "AggregateError" ? new Ctor([], "") : new Ctor();
          break;
        }
        default:
          throw new Error("Unsupported portable node type: " + n.t);
      }
    }

    if (failedNodes.size > 0) {
      const valIsFailed = (v) =>
        v !== null &&
        typeof v === "object" &&
        nativeObjectHasOwn(v, PORTABLE_TAG) &&
        v[PORTABLE_TAG] === "ref" &&
        failedNodes.has(v.id);
      let changed = true;
      while (changed) {
        changed = false;
        for (let i = 0; i < nodes.length; i++) {
          if (failedNodes.has(i)) continue;
          const n = nodes[i];
          let tainted = false;
          if (n.t === "obj" || n.t === "job") {
            for (let j = 0; j < n.e.length; j++) if (valIsFailed(n.e[j][1])) { tainted = true; break; }
          } else if (n.t === "arr" || n.t === "set") {
            for (let j = 0; j < n.v.length; j++) if (valIsFailed(n.v[j])) { tainted = true; break; }
          } else if (n.t === "map") {
            for (let j = 0; j < n.e.length; j++) if (valIsFailed(n.e[j][0]) || valIsFailed(n.e[j][1])) { tainted = true; break; }
          } else if (n.t === "err") {
            for (let j = 0; j < n.std.length; j++) if (valIsFailed(n.std[j][1])) { tainted = true; break; }
            if (!tainted) for (let j = 0; j < n.p.length; j++) if (valIsFailed(n.p[j][1])) { tainted = true; break; }
          } else if (n.t === "fn" && nativeIsArray(n.dv)) {
            for (let j = 0; j < n.dv.length; j++) if (valIsFailed(n.dv[j])) { tainted = true; break; }
          }
          if (tainted) {
            failedNodes.add(i);
            decodedNodes[i] = FAILED_NODE;
            changed = true;
          }
        }
      }
    }

    const resolve = (val) => {
      if (val === null || typeof val !== "object") return val;
      if (nativeObjectHasOwn(val, PORTABLE_TAG)) {
        const tag = val[PORTABLE_TAG];
        if (tag === "ref") return decodedNodes[val.id];
        if (tag === "undef") return undefined;
        if (tag === "num") return val.v === "NaN" ? NaN : val.v === "Inf" ? Infinity : val.v === "-Inf" ? -Infinity : -0;
        if (tag === "bigint") return nativeBigIntCtor(val.v);
      }
      return val;
    };

    // Pass 2: populate containers.
    for (let i = 0; i < nodes.length; i++) {
      if (failedNodes.has(i)) continue;
      const n = nodes[i];
      const target = decodedNodes[i];
      if (n.t === "obj" || n.t === "job") {
        for (let j = 0; j < n.e.length; j++) {
          const item = n.e[j];
          nativeObjectDefineProperty(target, item[0], {
            value: resolve(item[1]),
            enumerable: true,
            writable: item.length > 2 ? Boolean(item[2]) : true,
            configurable: item.length > 3 ? Boolean(item[3]) : true,
          });
        }
        if (n.t === "job") {
          reattachJobHandle(target, n.jk === "lookup" ? "lookup" : n.jk === "list" ? "list" : "shell", Boolean(n.ho), Boolean(n.he), Boolean(n.q));
        }
      } else if (n.t === "arr") {
        for (let j = 0; j < n.v.length; j++) {
          target[j] = resolve(n.v[j]);
        }
      } else if (n.t === "map") {
        for (let j = 0; j < n.e.length; j++) {
          target.set(resolve(n.e[j][0]), resolve(n.e[j][1]));
        }
      } else if (n.t === "set") {
        for (let j = 0; j < n.v.length; j++) {
          target.add(resolve(n.v[j]));
        }
      } else if (n.t === "err") {
        const hasStd = new Set();
        for (let j = 0; j < n.std.length; j++) {
          const k = n.std[j][0];
          hasStd.add(k);
          nativeObjectDefineProperty(target, k, {
            value: resolve(n.std[j][1]),
            enumerable: false,
            writable: true,
            configurable: true,
          });
        }
        if (!hasStd.has("stack") && nativeObjectHasOwn(target, "stack")) {
          try { delete target.stack; } catch {}
        }
        if (!hasStd.has("message") && nativeObjectHasOwn(target, "message")) {
          try { delete target.message; } catch {}
        }
        for (let j = 0; j < n.p.length; j++) {
          const item = n.p[j];
          nativeObjectDefineProperty(target, item[0], {
            value: resolve(item[1]),
            enumerable: true,
            writable: item.length > 2 ? Boolean(item[2]) : true,
            configurable: item.length > 3 ? Boolean(item[3]) : true,
          });
        }
      } else if (n.t === "fn") {
        const pending = fnDepBinders.get(i);
        if (pending) {
          const resolvedDeps = new Array(n.dv.length);
          for (let j = 0; j < n.dv.length; j++) resolvedDeps[j] = resolve(n.dv[j]);
          pending.binder(resolvedDeps);
          recordPureFn(target, pending.src, pending.fnSelf, pending.fnName, pending.depNames, () => resolvedDeps);
          fnDepBinders.delete(i);
        }
      }
    }

    // Pass 3: apply non-extensibility after all cyclic properties are populated.
    for (let i = 0; i < nodes.length; i++) {
      if (failedNodes.has(i)) continue;
      if ((nodes[i].t === "obj" || nodes[i].t === "job") && nodes[i].ne) {
        nativeObjectPreventExtensions(decodedNodes[i]);
      }
    }

    return resolve;
  };

  defineLocked(globalThis, "__cm_export_portable_json", (maxBytes = 4 * 1024 * 1024) => {
    const enc = createGraphEncoder(maxBytes, true);
    const entries = wireParts();
    const nodeChunks = wireParts();
    const dropped = wireParts();
    const names = nativeObjectKeys(meta).sort().filter((n) => !nativeObjectHasOwn(keptBindings, n));
    // Preserve the existing 56-byte envelope charge and exact UTF-8 charges for fragments.
    let exactBytes = 56;
    const nameJson = wireParts();
    const droppedStrLens = wireParts();
    let remainingDroppedSum = 0;
    for (let i = 0; i < names.length; i++) {
      const json = nativeJsonStringify(names[i]);
      const len = utf8ByteLength(json);
      nameJson[i] = json;
      droppedStrLens[i] = len;
      remainingDroppedSum += len;
    }
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const nameJsonLen = droppedStrLens[i];
      remainingDroppedSum -= nameJsonLen;
      const remainingCount = names.length - 1 - i;
      const reserveIfAllRemainingDropped =
        remainingCount === 0
          ? 0
          : remainingDroppedSum + (dropped.length > 0 ? remainingCount : remainingCount - 1);
      const dropThis = () => {
        const comma = dropped.length > 0 ? 1 : 0;
        dropped[dropped.length] = nameJson[i];
        enc.addBudget(utf8ByteLength(name) + 6);
        exactBytes += nameJsonLen + comma;
      };
      const tx = enc.beginTx();
      const encoded = enc.encode(ns[name], 0);
      if (encoded === UNPORTABLE || encoded === BUDGET_EXCEEDED) {
        tx.rollback();
        dropThis();
        continue;
      }
      const item = nativeObjectCreate(null);
      item.name = name;
      item.kind = meta[name];
      item.v = encoded;
      const itemJson = safeJsonStringify(item);
      let deltaBytes = utf8ByteLength(itemJson) + (entries.length > 0 ? 1 : 0);
      // Commas separate complete JSON values, so one UTF-8 measurement equals summing
      // the old per-node byte counts (without encoding each record a second time).
      const newNodes = enc.nodes.length ? enc.joinSerializedNodes() : "";
      if (newNodes) deltaBytes += utf8ByteLength(newNodes) + (nodeChunks.length > 0 ? 1 : 0);
      for (let k = tx.snapBufs; k < enc.buffers.length; k++) {
        const bufferJson = safeJsonStringify(enc.buffers[k]);
        deltaBytes += utf8ByteLength(bufferJson) + (k > 0 ? 1 : 0);
        enc.buffers[k] = bufferJson;
      }
      if (exactBytes + deltaBytes + reserveIfAllRemainingDropped > maxBytes) {
        tx.rollback();
        dropThis();
        continue;
      }
      tx.commit();
      exactBytes += deltaBytes;
      entries[entries.length] = itemJson;
      if (newNodes) nodeChunks[nodeChunks.length] = newNodes;
    }
    return joinWire([
      '{"v":2,"nodes":[', joinWire(nodeChunks), '],"buffers":[', joinWire(enc.buffers),
      '],"entries":[', joinWire(entries), '],"dropped":[', joinWire(dropped), ']}',
    ], "");
  }, false);

  defineLocked(globalThis, "__cm_export_compact_json", (maxBytes = 48 * 1024 * 1024) => {
    if (!areBuiltinsIntact()) {
      const fail = nativeObjectCreate(null);
      fail.ok = false;
      fail.reason = "prototype_mutated";
      fail.blockers = [];
      return safeJsonStringify(fail);
    }
    const enc = createGraphEncoder(maxBytes);
    const entries = [];
    const globals = [];
    const blockers = [];
    let failReason = null;

    const addBlocker = (label) => {
      if (blockers.length < 5) blockers.push(label);
    };

    const names = nativeObjectKeys(meta).sort();
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (nativeObjectHasOwn(keptBindings, name)) continue;
      if (failReason === "budget_exceeded") break;
      const encoded = enc.encodeTransactional(ns[name]);
      if (encoded === UNPORTABLE) {
        failReason = "unportable";
        addBlocker(name);
        continue;
      }
      if (encoded === BUDGET_EXCEEDED) {
        if (failReason === null) failReason = "budget_exceeded";
        continue;
      }
      const item = nativeObjectCreate(null);
      item.name = name;
      item.kind = meta[name];
      item.v = encoded;
      entries.push(item);
    }

    let encodedLastResult = null;
    if (failReason !== "budget_exceeded") {
      const lr = enc.encodeTransactional(lastResult);
      if (lr === UNPORTABLE) {
        failReason = "unportable";
        addBlocker("_");
      } else if (lr === BUDGET_EXCEEDED) {
        if (failReason === null) failReason = "budget_exceeded";
      } else {
        encodedLastResult = lr;
      }
    }

    if (failReason !== "budget_exceeded" && initialGlobalKeys) {
      const gKeys = nativeReflectOwnKeys(globalThis);
      for (let i = 0; i < gKeys.length; i++) {
        const k = gKeys[i];
        if (
          initialGlobalKeys.has(k) ||
          dynamicAdapterGlobals.has(k) ||
          (typeof k === "string" && (nativeObjectHasOwn(keptGlobals, k) || BARRIER_TEMP_KEYS.has(k)))
        ) {
          continue;
        }
        if (typeof k !== "string") {
          failReason = "unportable";
          addBlocker("globalThis[Symbol]");
          continue;
        }
        const desc = nativeGetOwnPropertyDescriptor(globalThis, k);
        if (!desc || !("value" in desc)) {
          failReason = "unportable";
          addBlocker("globalThis." + k);
          continue;
        }
        const gv = enc.encodeTransactional(desc.value);
        if (gv === UNPORTABLE) {
          failReason = "unportable";
          addBlocker("globalThis." + k);
          continue;
        }
        if (gv === BUDGET_EXCEEDED) {
          if (failReason === null) failReason = "budget_exceeded";
          break;
        }
        const gItem = nativeObjectCreate(null);
        gItem.name = k;
        gItem.v = gv;
        gItem.w = desc.writable ? 1 : 0;
        gItem.e = desc.enumerable ? 1 : 0;
        gItem.c = desc.configurable ? 1 : 0;
        globals.push(gItem);
      }
    }

    if (failReason !== null) {
      const fail = nativeObjectCreate(null);
      fail.ok = false;
      fail.reason = failReason;
      fail.blockers = blockers;
      return safeJsonStringify(fail);
    }

    const payload = nativeObjectCreate(null);
    payload.ok = true;
    payload.v = 2;
    payload.nodes = enc.nodes;
    payload.buffers = enc.buffers;
    payload.entries = entries;
    payload.dropped = [];
    payload.hasLastResult = true;
    payload.lastResult = encodedLastResult;
    payload.globals = globals;
    const json = safeJsonStringify(payload);
    if (utf8ByteLength(json) > maxBytes) {
      const fail = nativeObjectCreate(null);
      fail.ok = false;
      fail.reason = "budget_exceeded";
      fail.blockers = [];
      return safeJsonStringify(fail);
    }
    return json;
  }, false);

  defineLocked(globalThis, "__cm_track_a_inventory_json", () => {
    const inv = nativeObjectCreate(null);
    inv.kept = nativeObjectKeys(keptBindings).sort();
    inv.personal = nativeObjectKeys(personalLib).sort();
    return safeJsonStringify(inv);
  }, false);

  defineLocked(globalThis, "__cm_import_portable_json", (jsonStr, strict = false) => {
    const parsed = nativeJsonParse(String(jsonStr));
    jsonStr = "";
    if (!parsed || (parsed.v !== 1 && parsed.v !== 2) || !nativeIsArray(parsed.entries)) {
      throw new Error("Invalid portable state payload");
    }
    const VALID_KINDS = new Set(["const", "let", "var", "function", "class"]);
    const imported = [];
    if (parsed.v === 1) {
      for (const item of parsed.entries) {
        if (!item || typeof item.name !== "string" || !item.name || item.name.startsWith("__")) continue;
        if (nativeObjectHasOwn(keptBindings, item.name) || nativeObjectHasOwn(meta, item.name)) continue;
        if (typeof globalsMap === "object" && nativeObjectHasOwn(globalsMap, item.name)) continue;
        if (!VALID_KINDS.has(item.kind)) continue;
        try {
          ns[item.name] = decodePortableValV1(item.v);
          meta[item.name] = item.kind;
          imported.push(item.name);
        } catch {
          // Skip malformed entry without aborting remaining portable bindings.
        }
      }
      return nativeJsonStringify({ imported });
    }
    if (!nativeIsArray(parsed.nodes) || !nativeIsArray(parsed.buffers)) {
      throw new Error("Invalid portable v2 state payload");
    }
    const resolve = createGraphDecoder(parsed.nodes, parsed.buffers, Boolean(strict));
    for (const item of parsed.entries) {
      if (!item || typeof item.name !== "string" || !item.name || item.name.startsWith("__")) continue;
      if (nativeObjectHasOwn(keptBindings, item.name) || nativeObjectHasOwn(meta, item.name)) continue;
      if (typeof globalsMap === "object" && nativeObjectHasOwn(globalsMap, item.name)) continue;
      if (!VALID_KINDS.has(item.kind)) continue;
      try {
        const val = resolve(item.v);
        if (val === FAILED_NODE) continue;
        ns[item.name] = val;
        meta[item.name] = item.kind;
        imported.push(item.name);
      } catch {
        // Skip malformed entry without aborting remaining portable bindings.
      }
    }
    if (parsed.hasLastResult === true) {
      const lr = resolve(parsed.lastResult);
      if (lr !== FAILED_NODE) lastResult = lr;
    }
    if (nativeIsArray(parsed.globals)) {
      for (const g of parsed.globals) {
        if (!g || typeof g.name !== "string" || !g.name) continue;
        if (
          (initialGlobalKeys && initialGlobalKeys.has(g.name)) ||
          dynamicAdapterGlobals.has(g.name) ||
          BARRIER_TEMP_KEYS.has(g.name)
        ) {
          continue;
        }
        const gv = resolve(g.v);
        if (gv === FAILED_NODE) continue;
        if (nativeObjectHasOwn(keptGlobals, g.name)) {
          delete globalThis[g.name];
          delete keptGlobals[g.name];
        }
        nativeObjectDefineProperty(globalThis, g.name, {
          value: gv,
          writable: Boolean(g.w),
          enumerable: Boolean(g.e),
          configurable: Boolean(g.c),
        });
      }
    }
    return nativeJsonStringify({ imported });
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

  const promiseToHostReqId = new WeakMap();
  const callHost = (op, args, explicitCallStack) => {
    const safeArgs = Array.isArray(args) ? args.slice() : [];
    while (safeArgs.length > 0 && safeArgs[safeArgs.length - 1] === undefined) {
      safeArgs.pop();
    }
    const callStack = explicitCallStack || (new Error().stack || "");
    const reqId = nextHostReqId++;
    const rawP = globalThis.__cm_host_call(op, JSON.stringify(safeArgs), callStack, reqId);
    if (rawP === null) { for (;;) {} }
    const p = rawP.catch((err) => {
      throw attachCallSiteStack(err, callStack);
    });
    if (op === "adapter_call" || op === "tool") promiseToHostReqId.set(p, reqId);
    return p;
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
  const assertPlainOpts = (toolName, opts, msg) => {
    if (opts !== undefined && (!opts || typeof opts !== "object" || Array.isArray(opts))) {
      throw invalidOptionError(toolName, msg || toolName + " options must be an object");
    }
  };
  const validateJobWaitFor = (ms) => {
    if (ms !== undefined && (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 2147483647)) {
      throw invalidOptionError("bash", "handle.waitFor(ms?) requires a finite number from 0 to 2147483647");
    }
  };
  const validateJobTail = (opts) => {
    assertPlainOpts("bash", opts, "handle.tail(opts?) requires an object ({ bytes?, lines? })");
    if (opts) {
      for (const k of Object.keys(opts)) {
        if (k !== "bytes" && k !== "lines") {
          throw invalidOptionError("bash", 'handle.tail(opts): unknown option "' + k + '" (allowed: bytes, lines)');
        }
      }
      for (const k of ["bytes", "lines"]) {
        if (opts[k] !== undefined && (typeof opts[k] !== "number" || !Number.isFinite(opts[k]) || opts[k] < 0)) {
          throw invalidOptionError("bash", "handle.tail(opts): " + k + " must be a non-negative finite number");
        }
      }
    }
    return opts;
  };
  const SHELL_JOB_BAD_METHOD_MSG = (m) =>
    "Cannot call ." + m + "() on an already-resolved job object; read .output instead, or chain ." + m + "() before awaiting (e.g. await $(cmd)." + m + "())";
  const LOOKUP_JOB_BAD_METHOD_MSG = (m) =>
    "Cannot call ." + m + "() on a job snapshot object; read .output or call .tail() instead";
  const QUIET_JOB_BAD_METHOD_MSG = (m) =>
    "Cannot call ." + m + "() on a quiet() shell result; remove .quiet() or use handle.tail() instead";

  const splitShellLines = (text) => {
    if (text === "") return [];
    if (text.length < 1048576) return text.replace(/\\r?\\n$/, "").split(/\\r?\\n/);
    let end = text.length;
    if (end > 0 && text.charCodeAt(end - 1) === 10) {
      end -= end > 1 && text.charCodeAt(end - 2) === 13 ? 2 : 1;
    }
    const out = [];
    const intern = Object.create(null);
    let internSize = 0;
    let start = 0;
    while (start <= end) {
      const foundNl = text.indexOf("\\n", start);
      const hasLf = foundNl !== -1 && foundNl < end;
      const nl = hasLf ? foundNl : end;
      const lineEnd = hasLf && nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      const line = text.slice(start, lineEnd);
      if (line.length <= 64 && internSize < 4096) {
        let hit = intern[line];
        if (hit === undefined) {
          intern[line] = line;
          internSize++;
          hit = line;
        }
        out.push(hit);
      } else {
        out.push(line);
      }
      if (nl === end) break;
      start = nl + 1;
    }
    return out;
  };

  const parseResolvedShellJson = (val) => {
    if (val.truncated) {
      const logHint = val.outputLogPath
        ? "full log: " + val.outputLogPath + " (use read.json(" + JSON.stringify(val.outputLogPath) + "))"
        : "redirect to a file and use read.json()";
      const e = new Error("bash .json(): output was truncated; " + logHint);
      e.code = "TRUNCATED_OUTPUT";
      e.toolName = "bash";
      e.truncated = true;
      if (typeof val.outputBytes === "number") e.outputBytes = val.outputBytes;
      if (val.outputLogPath) e.outputLogPath = val.outputLogPath;
      throw e;
    }
    const rawStr = String(val.output);
    try {
      return JSON.parse(rawStr.startsWith("\\uFEFF") ? rawStr.slice(1) : rawStr);
    } catch (err) {
      const e = new Error("bash .json(): invalid JSON output: " + (err && err.message ? err.message : String(err)));
      e.code = "INVALID_JSON";
      e.toolName = "bash";
      e.output = rawStr;
      e.truncated = false;
      throw e;
    }
  };

  const attachJobHandleDescriptors = (val, kind, badMethodMsg, attachFn, hasOutput, hasExitCode, isQuiet = false) => {
    const id = val.jobId;
    const attached = new nativeMapCtor();
    const defineAttached = (k, desc) => {
      nativeObjectDefineProperty(val, k, desc);
      attached.set(k, desc);
    };
    if (kind === "list") {
      if (typeof val.state === "string") {
        defineAttached("status", { get: () => val.state, enumerable: false, configurable: true });
      }
    } else {
      const methods = {
        waitFor: async (ms) => {
          validateJobWaitFor(ms);
          return attachFn(await callHost("job_wait_for", ms === undefined ? [id] : [id, Math.trunc(ms)]));
        },
        tail: async (opts) => callHost("job_tail", [id, validateJobTail(opts)]),
        kill: () => callHost("job_kill", [id]),
        status: () => callHost("job_status", [id]).then(attachFn),
        adopt: async (reason) => {
          if (reason !== undefined && typeof reason !== "string") {
            throw invalidOptionError("bash", "handle.adopt(reason?) requires a string reason when provided");
          }
          return callHost("job_adopt", [id, reason]);
        },
      };
      for (const [mk, mv] of Object.entries(methods)) {
        defineAttached(mk, { value: mv, enumerable: false, writable: true, configurable: true });
      }
    }
    defineAttached("id", { get: () => val.jobId, enumerable: false, configurable: true });
    if (hasOutput) {
      defineAttached("stdout", { get: () => val.output, enumerable: false, configurable: true });
    }
    if (hasExitCode) {
      defineAttached("exit_code", { get: () => val.exitCode, enumerable: false, configurable: true });
    }
    const canParseOutput =
      kind === "shell" && !isQuiet && hasOutput && val.state !== "running" && val.state !== "detached";
    const effectiveBadMsg = isQuiet ? QUIET_JOB_BAD_METHOD_MSG : badMethodMsg;
    for (const methodName of ["text", "lines", "json"]) {
      defineAttached(methodName, {
        value: canParseOutput
          ? methodName === "text"
            ? () => String(val.output).replace(/\\r?\\n$/, "")
            : methodName === "lines"
              ? () => splitShellLines(String(val.output))
              : () => parseResolvedShellJson(val)
          : () => {
              const e = new TypeError(effectiveBadMsg(methodName));
              e.code = "INVALID_OPERATION";
              e.toolName = "bash";
              throw e;
            },
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
    jobHandleMeta.set(val, { kind, id, attached, hasOutput, hasExitCode, quiet: Boolean(isQuiet) });
    return val;
  };

  const makeJobHandleAttach = (kind, badMethodMsg, isQuiet = false) => {
    const attach = (val) => {
      if (!val || typeof val !== "object" || typeof val.jobId !== "string") return val;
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
      return attachJobHandleDescriptors(val, kind, badMethodMsg, attach, output !== undefined, exitCode !== undefined, isQuiet);
    };
    return attach;
  };
  const attachListJobDescriptors = (val) =>
    !val || typeof val !== "object" || typeof val.jobId !== "string"
      ? val
      : attachJobHandleDescriptors(val, "list", LOOKUP_JOB_BAD_METHOD_MSG, attachLookupJobMethods, false, false, false);
  const attachShellJobMethods = makeJobHandleAttach("shell", SHELL_JOB_BAD_METHOD_MSG, false);
  const attachQuietShellJobMethods = makeJobHandleAttach("shell", SHELL_JOB_BAD_METHOD_MSG, true);
  const attachLookupJobMethods = makeJobHandleAttach("lookup", LOOKUP_JOB_BAD_METHOD_MSG, false);
  const reattachJobHandle = (val, kind, hasOutput, hasExitCode, isQuiet = false) => {
    if (kind === "list") {
      return attachListJobDescriptors(val);
    }
    if (kind === "lookup") {
      return attachJobHandleDescriptors(val, "lookup", LOOKUP_JOB_BAD_METHOD_MSG, attachLookupJobMethods, hasOutput, hasExitCode, false);
    }
    return attachJobHandleDescriptors(
      val,
      "shell",
      SHELL_JOB_BAD_METHOD_MSG,
      isQuiet ? attachQuietShellJobMethods : attachShellJobMethods,
      hasOutput,
      hasExitCode,
      isQuiet,
    );
  };
  const validateDescribeToolOpts = (toolName, _label, opts) => {
    assertPlainOpts(toolName, opts, toolName + " options must be an object");
    if (opts && opts.signatureOnly && opts.argsOnly) {
      throw invalidOptionError(toolName, toolName + ": specify either signatureOnly or argsOnly, not both");
    }
    return opts;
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
    if (obj.pattern === undefined) obj.pattern = "";
    return obj;
  };

  const RAW_RESERVED = new Set([
    "then", "toJSON", "constructor", "prototype", "valueOf", "toString",
    "inspect", "name", "length", "call", "apply", "bind", "__proto__",
  ]);
  const missingRawBlockError = (name) => {
    const avail = Object.keys(currentRaw);
    const detail = avail.length
      ? "available: " + avail.join(", ") + "; check spelling or append === raw:" + name + " === ... === end:" + name + " === after the JS"
      : "no raw blocks declared in this cell — raw blocks are cell-scoped and do not persist across cells; append === raw:" + name + " === ... === end:" + name + " === after the JS, or store the string in a top-level variable";
    const err = new Error('Raw block "' + name + '" not found (' + detail + ")");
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
    const proxy = new Proxy(Object.create(null), {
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
    mcpProxies.set(proxy, serverName);
    return proxy;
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
    const optArgv = (opts?.["argv"]);
    const optStdin = (opts?.["stdin"]);
    const optCwd = (opts?.["cwd"]);
    const optTimeoutMs = (opts?.["timeoutMs"]);
    const optWaitForMs = (opts?.["waitForMs"]);
    if (optArgv !== undefined) cfg.argv = optArgv;
    if (optStdin !== undefined) cfg.stdin = optStdin;
    if (optCwd !== undefined) cfg.cwd = optCwd;
    if (optTimeoutMs !== undefined) cfg.timeoutMs = optTimeoutMs;
    if (optWaitForMs !== undefined) cfg.waitForMs = optWaitForMs;
    cfg.nothrow = Boolean((opts?.["nothrow"]));
    cfg.quiet = Boolean((opts?.["quiet"]));
    if (opts?.["survive"] !== undefined) cfg.survive = Boolean(opts["survive"]);
    cfg.mode = (opts?.["mode"]) || "full";
    const activeStack = () => (cellGen === activeCellGen ? callStack : (new Error().stack || ""));
    const run = () => {
      const attachResolved = cfg.quiet ? attachQuietShellJobMethods : attachShellJobMethods;
      if (cfg.mode === "full") return callHost("shell", [cfg], activeStack()).then(attachResolved);
      const envCfg = Object.assign(Object.create(null), cfg, { envelope: true });
      return callHost("shell", [envCfg], activeStack()).then((res) =>
        res && res.kind === "job"
          ? attachResolved(res.value)
          : res && res.kind === "lines"
            ? splitShellLines(res.value)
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
      background(options) {
        if (!options || typeof options !== "object" || Array.isArray(options)) {
          throw invalidOptionError("bash", "background({wake}): wake must be a boolean");
        }
        const wake = options.wake;
        if (typeof wake !== "boolean") {
          throw invalidOptionError("bash", "background({wake}): wake must be a boolean");
        }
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
        for (const m of ["cwd", "timeout", "waitFor", "nothrow", "quiet", "survive", "stdin", "text", "lines", "json", "background"]) {
          Object.defineProperty(lazyHandle, m, {
            value: () => {
              throw invalidOptionError(
                "bash",
                "background() is terminal: no modifiers can be chained after it. Put .cwd()/.timeout()/.nothrow()/.survive()/.stdin() before it; .quiet(true), .waitFor(), .text(), .lines(), and .json() cannot be combined with background().",
              );
            },
            enumerable: false,
            configurable: true,
          });
        }
        return lazyHandle;
      },
      stdin(text) {
        if (typeof text !== "string") {
          throw invalidOptionError("bash", ".stdin(text) requires a string");
        }
        return nextBuilder({ ...cfg, stdin: text });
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
  const renderShellArg = (arg, seen) => {
    if (arg && typeof arg === "object" && rawShellTokens.has(arg)) {
      return rawShellTokens.get(arg);
    }
    if (Array.isArray(arg)) {
      const visited = seen || new Set();
      if (visited.has(arg)) {
        const e = new TypeError("Interpolated array in tagged $ template contains a circular reference");
        e.code = "INVALID_OPTION"; e.toolName = "bash";
        throw e;
      }
      visited.add(arg);
      const parts = [];
      for (let j = 0; j < arg.length; j++) {
        const item = arg[j];
        if (Array.isArray(item)) {
          const nested = renderShellArg(item, visited);
          if (nested !== "") parts.push(nested);
        } else {
          parts.push(renderShellArg(item, visited));
        }
      }
      visited.delete(arg);
      return parts.join(" ");
    }
    return shellEscapeArg(arg);
  };
  const createHeredocScanner = () => {
    let quote = "";
    let escaped = false;
    let inComment = false;
    let atWordStart = true;
    const frames = [];
    let pendingLt = 0;
    let pendingDollar = false;
    let pendingSubOpen = false;
    let pendingSubOuterQuote = "";
    let pendingParen = false;
    let arithCloseState = 0;
    let pending = [];
    let active = null;
    let physBuf = "";
    let lineBuf = "";
    let awaitingDelim = null;
    const topFrame = () => (frames.length > 0 ? frames[frames.length - 1] : null);
    const inArith = () => frames.length > 0 && frames[frames.length - 1].kind === "arith";
    const isDelimStop = (ch) =>
      ch === "\\n" || ch === "\\r" || ch === " " || ch === "\\t" ||
      ch === ";" || ch === "&" || ch === "|" || ch === "<" || ch === ">" || ch === "(" || ch === ")";
    const isWordSep = (ch) =>
      ch === " " || ch === "\\t" || ch === "\\n" || ch === "\\r" ||
      ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "<" || ch === ">";
    const finishDelim = () => {
      if (awaitingDelim && awaitingDelim.started) {
        pending.push({
          delim: awaitingDelim.delim,
          stripTabs: awaitingDelim.stripTabs,
          quoted: awaitingDelim.quoted,
        });
      }
      awaitingDelim = null;
    };
    const handleNewline = () => {
      inComment = false;
      atWordStart = true;
      if (pending.length > 0) {
        active = pending.shift();
        physBuf = "";
        lineBuf = "";
      }
    };
    return {
      inHeredocBody: () => active !== null,
      scan(text) {
        for (let i = 0; i < text.length; i++) {
          const ch = text[i];
          if (active !== null) {
            if (ch === "\\n") {
              const phys = physBuf.endsWith("\\r") ? physBuf.slice(0, -1) : physBuf;
              physBuf = "";
              if (!active.quoted) {
                let bs = 0;
                for (let k = phys.length - 1; k >= 0 && phys[k] === "\\\\"; k--) bs++;
                if (bs % 2 === 1) {
                  lineBuf += phys.slice(0, -1);
                  continue;
                }
              }
              let logical = lineBuf + phys;
              lineBuf = "";
              if (active.stripTabs) logical = logical.replace(/^\\t+/, "");
              if (logical === active.delim) {
                active = pending.length > 0 ? pending.shift() : null;
                physBuf = "";
                lineBuf = "";
                atWordStart = true;
              }
            } else {
              physBuf += ch;
            }
            continue;
          }
          if (pendingLt > 0) {
            if (ch === "<") {
              if (pendingLt === 1) {
                pendingLt = 2;
                continue;
              }
              // Third '<' completes a here-string ('<<<'), not a heredoc.
              pendingLt = 0;
              atWordStart = true;
              continue;
            }
            const count = pendingLt;
            pendingLt = 0;
            if (count === 2) {
              awaitingDelim = { stripTabs: false, canStripTabs: true, started: false, quoted: false, delim: "", delimQuote: "", delimEsc: false };
              atWordStart = false;
            } else {
              atWordStart = true;
            }
            i--;
            continue;
          }
          if (pendingDollar) {
            pendingDollar = false;
            if (ch === "(") {
              pendingSubOpen = true;
              pendingSubOuterQuote = quote;
              continue;
            }
            i--;
            continue;
          }
          if (pendingSubOpen) {
            pendingSubOpen = false;
            const outerQuote = pendingSubOuterQuote;
            pendingSubOuterQuote = "";
            if (ch === "(") {
              frames.push({ kind: "arith", outerQuote, parenDepth: 0 });
              quote = "";
              atWordStart = true;
              continue;
            }
            frames.push({ kind: "cmdsub", outerQuote, parenDepth: 0, outerPending: pending });
            pending = [];
            quote = "";
            atWordStart = true;
            i--;
            continue;
          }
          if (pendingParen) {
            pendingParen = false;
            if (ch === "(") {
              frames.push({ kind: "arith", outerQuote: "", parenDepth: 0 });
              atWordStart = true;
              continue;
            }
            const tf = topFrame();
            if (tf && tf.kind === "cmdsub") tf.parenDepth++;
            atWordStart = true;
            i--;
            continue;
          }
          if (arithCloseState !== 0) {
            if (arithCloseState === 1) {
              if (ch === ")") {
                arithCloseState = 0;
                const popped = frames.pop();
                quote = popped ? popped.outerQuote : "";
                atWordStart = quote === "";
                continue;
              }
              if (ch === "\\\\") {
                arithCloseState = 2;
                continue;
              }
              arithCloseState = 0;
              i--;
              continue;
            }
            if (arithCloseState === 2) {
              if (ch === "\\n") {
                arithCloseState = 1;
                continue;
              }
              if (ch === "\\r") {
                arithCloseState = 3;
                continue;
              }
              arithCloseState = 0;
              atWordStart = false;
              continue;
            }
            if (ch === "\\n") {
              arithCloseState = 1;
              continue;
            }
            arithCloseState = 0;
            i--;
            continue;
          }
          if (awaitingDelim !== null) {
            if (awaitingDelim.canStripTabs) {
              awaitingDelim.canStripTabs = false;
              if (ch === "-") {
                awaitingDelim.stripTabs = true;
                continue;
              }
            }
            if (!awaitingDelim.started && (ch === " " || ch === "\\t")) {
              continue;
            }
            if (awaitingDelim.delimEsc) {
              awaitingDelim.delim += ch;
              awaitingDelim.delimEsc = false;
              awaitingDelim.started = true;
              awaitingDelim.quoted = true;
              continue;
            }
            if (awaitingDelim.delimQuote === "'") {
              if (ch === "'") awaitingDelim.delimQuote = "";
              else awaitingDelim.delim += ch;
              continue;
            }
            if (awaitingDelim.delimQuote === '"') {
              if (ch === '"') awaitingDelim.delimQuote = "";
              else if (ch === "\\\\") awaitingDelim.delimEsc = true;
              else awaitingDelim.delim += ch;
              continue;
            }
            if (isDelimStop(ch)) {
              finishDelim();
              atWordStart = isWordSep(ch);
              if (ch === "\\n") {
                handleNewline();
                continue;
              }
              i--;
              continue;
            }
            if (ch === "'" || ch === '"') {
              awaitingDelim.delimQuote = ch;
              awaitingDelim.started = true;
              awaitingDelim.quoted = true;
              continue;
            }
            if (ch === "\\\\") {
              awaitingDelim.delimEsc = true;
              awaitingDelim.started = true;
              awaitingDelim.quoted = true;
              continue;
            }
            awaitingDelim.delim += ch;
            awaitingDelim.started = true;
            continue;
          }
          if (inComment) {
            if (ch === "\\n") handleNewline();
            continue;
          }
          if (escaped) {
            escaped = false;
            atWordStart = false;
            continue;
          }
          if (quote === "'") {
            if (ch === "'") quote = "";
            atWordStart = false;
            continue;
          }
          if (quote === '"') {
            if (ch === "\\\\") escaped = true;
            else if (ch === '"') quote = "";
            else if (ch === "$") pendingDollar = true;
            atWordStart = false;
            continue;
          }
          if (ch === "\\\\") {
            escaped = true;
            atWordStart = false;
            continue;
          }
          if (ch === "'" || ch === '"') {
            quote = ch;
            atWordStart = false;
            continue;
          }
          if (ch === "#" && atWordStart && !inArith()) {
            inComment = true;
            continue;
          }
          if (ch === "\\n") {
            handleNewline();
            continue;
          }
          if (ch === "$") {
            pendingDollar = true;
            atWordStart = false;
            continue;
          }
          if (ch === "(") {
            const tf = topFrame();
            if (tf && tf.kind === "arith") {
              tf.parenDepth++;
              atWordStart = true;
            } else {
              pendingParen = true;
            }
            continue;
          }
          if (ch === ")") {
            const tf = topFrame();
            if (tf && tf.kind === "arith") {
              if (tf.parenDepth > 0) {
                tf.parenDepth--;
              } else {
                arithCloseState = 1;
              }
              atWordStart = true;
              continue;
            }
            if (tf && tf.kind === "cmdsub") {
              if (tf.parenDepth > 0) {
                tf.parenDepth--;
              } else {
                frames.pop();
                quote = tf.outerQuote;
                pending = tf.outerPending;
              }
              atWordStart = quote === "";
              continue;
            }
            atWordStart = true;
            continue;
          }
          if (ch === "<" && !inArith()) {
            pendingLt = 1;
            atWordStart = false;
            continue;
          }
          atWordStart = isWordSep(ch);
        }
      },
    };
  };

  const normalizeShellOpts = (rawOpts, label) => {
    assertPlainOpts("bash", rawOpts, label + " options must be an object");
    if (!rawOpts) return {};
    const o = {};
    if (rawOpts.cwd !== undefined) {
      if (typeof rawOpts.cwd !== "string" || !rawOpts.cwd.trim()) {
        throw invalidOptionError("bash", label + ": cwd must be a non-empty directory path string");
      }
      o.cwd = rawOpts.cwd;
    }
    if (rawOpts.timeoutMs !== undefined) {
      if (typeof rawOpts.timeoutMs !== "number" || !Number.isFinite(rawOpts.timeoutMs) || rawOpts.timeoutMs < 1 || rawOpts.timeoutMs > 14400000) {
        throw invalidOptionError("bash", label + ": timeoutMs must be a finite number from 1 to 14400000");
      }
      o.timeoutMs = Math.trunc(rawOpts.timeoutMs);
    }
    if (rawOpts.waitForMs !== undefined) {
      if (typeof rawOpts.waitForMs !== "number" || !Number.isFinite(rawOpts.waitForMs) || rawOpts.waitForMs < 0 || rawOpts.waitForMs > 2147483647) {
        throw invalidOptionError("bash", label + ": waitForMs must be a finite number from 0 to 2147483647");
      }
      o.waitForMs = Math.trunc(rawOpts.waitForMs);
    }
    if (rawOpts.stdin !== undefined) {
      if (typeof rawOpts.stdin !== "string") {
        throw invalidOptionError("bash", label + ": stdin must be a string");
      }
      o.stdin = rawOpts.stdin;
    }
    for (const bk of ["nothrow", "quiet", "survive"]) {
      if (rawOpts[bk] !== undefined) {
        if (typeof rawOpts[bk] !== "boolean") throw invalidOptionError("bash", label + ": " + bk + " must be a boolean");
        o[bk] = rawOpts[bk];
      }
    }
    return o;
  };

  const validateShellArgv = (rawArgv) => {
    if (!Array.isArray(rawArgv) || rawArgv.length === 0) {
      throw invalidOptionError("bash", "$(argv) requires a non-empty array like $(['cmd', 'arg1'])");
    }
    const exe = rawArgv[0];
    if (typeof exe !== "string" || exe.trim() === "" || exe.indexOf("\\0") !== -1) {
      throw invalidOptionError("bash", "$(argv) executable (argv[0]) must be a non-empty string without NUL bytes");
    }
    const out = [exe];
    for (let i = 1; i < rawArgv.length; i++) {
      const el = rawArgv[i];
      if (typeof el === "string") {
        if (el.indexOf("\\0") !== -1) {
          throw invalidOptionError("bash", "$(argv) element at index " + i + " must not contain NUL bytes");
        }
        out.push(el);
      } else if (typeof el === "number" && Number.isFinite(el)) {
        out.push(String(el));
      } else {
        throw invalidOptionError("bash", "$(argv) elements must be strings or finite numbers (got " + (el === null ? "null" : typeof el) + " at index " + i + ")");
      }
    }
    return out;
  };

  const dollarFn = (first, ...rest) => {
    if (Array.isArray(first) && Object.hasOwn(first, "raw")) {
      if (first.some((part) => part === undefined)) {
        const e = new TypeError("Tagged $ template contains an invalid JS escape sequence (e.g. \\\\u or \\\\x); escape backslashes or use $(String.raw\`...\`) or raw(NAME)");
        e.code = "INVALID_OPTION"; e.toolName = "bash";
        throw e;
      }
      const scanner = createHeredocScanner();
      let cmd = first[0] ?? "";
      scanner.scan(cmd);
      for (let i = 0; i < rest.length; i++) {
        const val = rest[i];
        const isRawToken = Boolean(val && typeof val === "object" && rawShellTokens.has(val));
        if (scanner.inHeredocBody() && !isRawToken) {
          throw invalidOptionError(
            "bash",
            "Tagged $ template auto-quotes interpolations inside heredoc bodies (corrupting literal text). Use .stdin(text), $(['cmd', ...argv]), $(raw.NAME), or wrap raw heredoc content in $.raw(val).",
          );
        }
        const rendered = renderShellArg(val, null);
        if (rendered.indexOf("\\0") !== -1) {
          const e = new TypeError("Interpolated value in tagged $ template contains a NUL (\\\\0) byte; pass binary data via files or base64");
          e.code = "INVALID_OPTION"; e.toolName = "bash";
          throw e;
        }
        scanner.scan(rendered);
        const tail = first[i + 1] ?? "";
        scanner.scan(tail);
        cmd += rendered + tail;
      }
      return makeShellBuilder(validateShellCmd(cmd));
    }
    if (Array.isArray(first)) {
      const argv = validateShellArgv(first);
      const normalizedOpts = normalizeShellOpts(rest[0], "$(argv, opts?)");
      const displayCmd = argv.map(shellEscapeArg).join(" ");
      return makeShellBuilder(displayCmd, { ...normalizedOpts, argv });
    }
    if (typeof first !== "string") {
      const e = new TypeError("$(cmd) requires a command string, non-empty argv array, or tagged $ template, not " + typeof first);
      e.code = "INVALID_OPTION"; e.toolName = "bash";
      throw e;
    }
    const normalizedOpts = normalizeShellOpts(rest[0], "$(cmd, opts?)");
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
    for (const m of ["text", "lines", "json", "nothrow", "quiet", "timeout", "waitFor", "background", "cwd", "survive", "stdin", "then"]) {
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

  const formatPreviewVm = (value, rawOpts) => {
    assertPlainOpts("preview", rawOpts, "preview(val, opts?) options must be an object");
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
          if (v instanceof Error) {
            const head = (v.name || "Error") + (v.message ? ": " + v.message : "");
            if (depth >= maxDepth) return consume(head);
            const extra = Object.keys(v).filter((k) => k !== "name" && k !== "message");
            if (extra.length === 0) return consume(head);
            return consume(head + " { " + extra.slice(0, maxItems).map((k) => renderKey(k) + ": " + render(v[k], depth + 1)).join(", ") + " }");
          }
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
  const readFn = async (path, opts) => {
    const p = requirePathArg("read(path, opts?)", path);
    assertPlainOpts("read", opts, "read(path, opts?) options must be an object");
    if (opts) {
      for (const k of ["offset", "limit"]) {
        if (opts[k] !== undefined && (typeof opts[k] !== "number" || !Number.isInteger(opts[k]))) {
          throw invalidOptionError("read", "read(path, opts): " + k + " must be a finite integer >= 1");
        }
      }
    }
    return callHost("read", [p, opts]);
  };
  readFn.json = async (path) => {
    const p = requirePathArg("read.json(path)", path);
    const content = await callHost("read", [p, { attach: false }]);
    if (typeof content !== "string") {
      const e = new TypeError("Cannot parse JSON from " + JSON.stringify(p) + " (file is an image or binary)");
      e.code = "INVALID_JSON"; e.toolName = "read.json";
      throw e;
    }
    try {
      return JSON.parse(content.charCodeAt(0) === 0xfeff ? content.slice(1) : content);
    } catch (e) {
      const err = new SyntaxError("Failed to parse JSON in " + JSON.stringify(p) + ": " + safeErrMsg(e));
      err.code = "INVALID_JSON"; err.toolName = "read.json";
      throw err;
    }
  };
  readFn.lines = async (path, optsOrStart, endLine) => {
    const p = requirePathArg("read.lines(path, opts?)", path);
    let readOpts = { attach: false };
    let emptyRange = false;
    if (optsOrStart !== undefined) {
      if (typeof optsOrStart === "number") {
        if (!Number.isInteger(optsOrStart) || optsOrStart < 1) {
          throw invalidOptionError("read.lines", "read.lines(path, startLine?, endLine?): startLine must be an integer >= 1");
        }
        if (endLine !== undefined) {
          if (typeof endLine !== "number" || !Number.isInteger(endLine)) {
            throw invalidOptionError("read.lines", "read.lines(path, startLine?, endLine?): endLine must be a finite integer");
          }
          if (endLine < optsOrStart) {
            emptyRange = true;
            readOpts = { offset: optsOrStart, limit: 1, attach: false, emptyRange: true };
          } else {
            readOpts = { offset: optsOrStart, limit: endLine - optsOrStart + 1, attach: false };
          }
        } else {
          readOpts = { offset: optsOrStart, attach: false };
        }
      } else if (optsOrStart && typeof optsOrStart === "object" && !Array.isArray(optsOrStart)) {
        if (optsOrStart.offset !== undefined && (typeof optsOrStart.offset !== "number" || !Number.isInteger(optsOrStart.offset) || optsOrStart.offset < 1)) {
          throw invalidOptionError("read.lines", "read.lines(path, opts): offset must be a finite integer >= 1");
        }
        if (optsOrStart.limit !== undefined && (typeof optsOrStart.limit !== "number" || !Number.isInteger(optsOrStart.limit) || optsOrStart.limit < 1)) {
          throw invalidOptionError("read.lines", "read.lines(path, opts): limit must be a finite integer >= 1");
        }
        readOpts = { ...optsOrStart, attach: false };
      } else {
        throw invalidOptionError("read.lines", "read.lines(path, startLine?, endLine?) or read.lines(path, { offset?, limit?, lineNumbers? })");
      }
    }
    let content;
    try {
      content = await callHost("read", [p, { ...readOpts, asLines: true }]);
    } catch (err) {
      if (emptyRange && err && typeof err === "object" && err.code === "EFBIG") return [];
      if (err && typeof err === "object" && err.toolName === "read") err.toolName = "read.lines";
      throw err;
    }
    if (Array.isArray(content)) {
      return emptyRange ? [] : content;
    }
    if (typeof content !== "string") {
      const e = new TypeError("Cannot read " + JSON.stringify(p) + " as text lines (file is an image or binary)");
      e.code = "INVALID_ENCODING"; e.toolName = "read.lines";
      throw e;
    }
    if (emptyRange || content === "") return [];
    return content.replace(/\\r?\\n$/, "").split(/\\r?\\n/);
  };
  readFn.hex = async (path, opts) => {
    const p = requirePathArg("read.hex(path, opts?)", path);
    assertPlainOpts("read.hex", opts, "read.hex(path, opts?) options must be an object");
    return callHost("read_hex", [p, opts]);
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
  const wantsDiff = (toolName, opts) => {
    if (opts === undefined) return false;
    if (toolName === "edit" || toolName === "modify") {
      assertPlainOpts(toolName, opts);
      for (const k of Object.keys(opts)) {
        if (k !== "diff") throw invalidOptionError(toolName, toolName + ': unknown option "' + k + '"');
      }
    }
    const value = Object.hasOwn(opts, "diff") ? opts.diff : undefined;
    if (value !== undefined && typeof value !== "boolean") throw invalidOptionError(toolName, toolName + ": diff must be a boolean");
    return value === true;
  };
  const validateWriteOpts = (toolName, opts, allowIndent) => {
    if (opts === undefined) return undefined;
    assertPlainOpts(toolName, opts, toolName + " options must be an object");
    for (const k of Object.keys(opts)) {
      if (k === "diff" && (toolName === "write" || toolName === "write.json")) continue;
      if (k !== "expectedHash" && (!allowIndent || k !== "indent")) {
        throw invalidOptionError(toolName, toolName + ': unknown option "' + k + '"');
      }
    }
    const hostOpts = opts.expectedHash !== undefined ? { expectedHash: opts.expectedHash } : undefined;
    if (hostOpts && (typeof hostOpts.expectedHash !== "string" || !hostOpts.expectedHash.trim())) {
      throw invalidOptionError(toolName, toolName + ': expectedHash must be a non-empty SHA-256 hex string or "absent"');
    }
    if (allowIndent && opts.indent !== undefined) {
      if (typeof opts.indent !== "number" || !Number.isInteger(opts.indent) || opts.indent < 0 || opts.indent > 10) {
        throw invalidOptionError(toolName, toolName + ": indent must be an integer from 0 to 10");
      }
    }
    return hostOpts;
  };
  const writeFn = async (path, content, opts) => {
    const p = requirePathArg("write(path, content, opts?)", path);
    if (typeof content !== "string") {
      throw invalidOptionError("write", "write(path, content, opts?) requires a string content argument (use write.json for JSON, or write.bytes / write.base64 for binary data)");
    }
    return callHost("write", [p, content, validateWriteOpts("write", opts, false) ?? {}, wantsDiff("write", opts)]);
  };
  writeFn.json = async (path, val, opts) => {
    const p = requirePathArg("write.json(path, val, opts?)", path);
    const hostOpts = validateWriteOpts("write.json", opts, true);
    const indent = opts?.indent ?? 2;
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
    return callHost("write", [p, serialized + "\\n", hostOpts ?? {}, wantsDiff("write.json", opts)]).catch(remapWriteErr("write.json"));
  };
  writeFn.bytes = async (path, data, opts) => {
    const p = requirePathArg("write.bytes(path, data, opts?)", path);
    const hostOpts = validateWriteOpts("write.bytes", opts, false);
    return callHost("write_bytes", [p, encodeBytesToBase64(toUint8Array(data)), hostOpts]).catch(remapWriteErr("write.bytes"));
  };
  writeFn.base64 = async (path, b64, opts) => {
    const p = requirePathArg("write.base64(path, base64, opts?)", path);
    const hostOpts = validateWriteOpts("write.base64", opts, false);
    if (typeof b64 !== "string") {
      throw invalidOptionError("write.base64", "write.base64(path, base64, opts?) requires a base64 string");
    }
    return callHost("write_bytes", [p, b64, hostOpts]).catch(remapWriteErr("write.base64"));
  };

  const editFn = async (path, oldOrBatch, newStr, opts) => {
    const p = requirePathArg("edit(path, oldStr, newStr)", path);
    if (Array.isArray(oldOrBatch)) {
      if (opts !== undefined) throw invalidOptionError("edit", "Use edit(path, pairs, opts?) for a batch");
      const showDiff = wantsDiff("edit", newStr);
      if (oldOrBatch.length === 0) {
        throw invalidOptionError("edit", "edit(path, [[old, new], ...]) requires at least one [old, new] pair");
      }
      if (oldOrBatch.length === 2 && typeof oldOrBatch[0] === "string" && typeof oldOrBatch[1] === "string") {
        return callHost("edit", [p, oldOrBatch[0], oldOrBatch[1], showDiff]);
      }
      for (let i = 0; i < oldOrBatch.length; i++) {
        const pair = oldOrBatch[i];
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
          throw invalidOptionError("edit", "Edit " + (i + 1) + ": expected a [string, string] tuple");
        }
      }
      return callHost("edit_batch", [p, oldOrBatch, showDiff]);
    }
    if (typeof oldOrBatch !== "string" || typeof newStr !== "string") {
      throw invalidOptionError("edit", "edit(path, oldStr, newStr) requires string oldStr & newStr, or an array of [oldStr, newStr] pairs");
    }
    return callHost("edit", [p, oldOrBatch, newStr, wantsDiff("edit", opts)]);
  };

  const modifyFn = async (path, fn, opts) => {
    const p = requirePathArg("modify(path, fn)", path);
    if (typeof fn !== "function") {
      throw invalidOptionError("modify", "modify(path, fn) requires a transform function");
    }
    const prep = await callHost("modify_prepare", [p, wantsDiff("modify", opts)]);
    const nextLf = await fn(prep.lfText);
    if (typeof nextLf !== "string") {
      const err = new TypeError("modify(path, fn) transform function must return a string");
      err.code = "INVALID_RETURN"; err.toolName = "modify";
      throw err;
    }
    return callHost("modify_commit", [p, prep.prepareId, nextLf]);
  };

  const undoFn = async (path, steps = 1) => {
    if (typeof path !== "string" || !path.trim()) {
      throw invalidOptionError("undo", "undo(path, steps = 1) requires a file path string. Call undo.list() to see tracked files.");
    }
    const p = requirePathArg("undo(path, steps = 1)", path);
    if (typeof steps !== "number" || !Number.isInteger(steps) || steps < 1) {
      throw invalidOptionError("undo", "undo(path, steps = 1): steps must be a positive integer >= 1");
    }
    return callHost("undo", [p, steps]);
  };
  undoFn.list = async (path) => {
    if (path !== undefined) requirePathArg("undo.list(path?)", path);
    return callHost("undo_list", [path]);
  };
  const trashFn = async (path, opts) => {
    const p = requirePathArg("trash(path, opts?)", path);
    assertPlainOpts("trash", opts, "trash(path, opts?) options must be an object");
    return callHost("trash", [p, opts]);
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
      keptBindings[name] = true;
      if (activeCellScope) activeCellScope.syncKept(name, wrappedKept);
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
    if (rawOut && typeof rawOut === "object") {
      if (Array.isArray(rawOut.paths)) return rawOut.paths.map(String);
      if (Array.isArray(rawOut.files)) return rawOut.files.map(String);
    }
    if (rawOut === "No files found matching pattern") return [];
    return String(rawOut)
      .split(/\\r?\\n/)
      .map((line) => line.trim())
      .filter((line) =>
        line.length > 0 &&
        !/^\\[(?:\\d+\\s+(?:more match|results?\\s+limit\\s+reached)|[0-9.]+(?:B|KB|MB|GB)\\s+limit\\s+reached|Query "|Showing\\s|Truncated\\s|Continue with cursor=)[^\\]]*\\]$/i.test(line) &&
        !/^(?:Showing\\s+(?:\\d+\\s+\\S+|(?:first|top)\\s+\\d+\\b)|Truncated\\s+(?:output|to\\s+\\d+|at\\s+\\d+|after\\s+\\d+|by\\s+\\d+|results?)\\b)(?!.*[/\\\\])/i.test(line) &&
        !/^(?:Continue with )?cursor="[^"]+"$/i.test(line)
      );
  };

  const searchTruncatedMeta = new WeakMap();
  defineLocked(
    globalThis,
    "__cm_search_truncated",
    (val) => (val && typeof val === "object" && searchTruncatedMeta.has(val) ? searchTruncatedMeta.get(val) : undefined),
    false,
  );
  const unwrapSearchResult = (res, transform) => {
    if (res && typeof res === "object" && !Array.isArray(res) && res.__cm_search_meta__ === true) {
      const out = transform ? transform(res.value) : res.value;
      if (out && typeof out === "object") {
        searchTruncatedMeta.set(out, Boolean(res.truncated));
      }
      return out;
    }
    return transform ? transform(res) : res;
  };

  const globalsMap = {
    text: (val) => {
      const payload = { text: safeFormatDiagValue(val, true) };
      if (val && typeof val === "object" && searchTruncatedMeta.has(val)) {
        payload.upstreamTruncated = searchTruncatedMeta.get(val);
      }
      return emitSync("text", payload);
    },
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
    grep: async (first, second) => {
      const normalized =
        typeof first === "string"
          ? typeof second === "string"
            ? { pattern: first, path: second }
            : second && typeof second === "object"
              ? { ...second, pattern: first }
              : { pattern: first }
          : first;
      return unwrapSearchResult(await callHost("grep", [normalized]));
    },
    find: Object.assign(
      async (first, second) => unwrapSearchResult(await callHost("find", [normalizeFindArgs(first, second)])),
      { paths: async (first, second) => unwrapSearchResult(await callHost("find", [normalizeFindArgs(first, second), true]), parseFindPaths) },
    ),
    ffind: Object.assign(
      async (first, second) => unwrapSearchResult(await callHost("ffind", [normalizeFindArgs(first, second)])),
      { paths: async (first, second) => unwrapSearchResult(await callHost("ffind", [normalizeFindArgs(first, second), true]), parseFindPaths) },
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
      assertPlainOpts("table", opts, "table(rows, opts?) options must be an object");
      let explicitCols = null;
      let cleanOpts = opts;
      if (opts?.columns !== undefined) {
        if (!Array.isArray(opts.columns)) {
          throw invalidOptionError("table", "table(rows, opts): columns must be an array of column names");
        }
        explicitCols = opts.columns.map((c) => String(c));
        cleanOpts = { ...opts, columns: explicitCols };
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
      assertPlainOpts("diff", opts, "diff(a, b, opts?) options must be an object");
      return callHost("diff", [a, b, opts]);
    },
    vars: () => JSON.parse(globalThis.__cm_vars_json()),
    forget: Object.assign(
      (name) => {
        if (typeof name !== "string" || !name.trim()) {
          throw invalidOptionError("forget", "forget(name) requires a non-empty variable or helper name string");
        }
        const existed = globalThis.__cm_delete(name);
        emitSync("forget", { name, all: false });
        return existed;
      },
      {
        all: (opts) => {
          if (opts !== undefined) {
            if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
              throw invalidOptionError("forget.all", "forget.all(opts?) options must be a plain object ({ includeKept?: boolean })");
            }
            const proto = nativeGetPrototypeOf(opts);
            if (proto !== nativeObjectProto && proto !== null) {
              throw invalidOptionError("forget.all", "forget.all(opts?) options must be a plain object ({ includeKept?: boolean })");
            }
            const optKeys = nativeReflectOwnKeys(opts);
            for (let i = 0; i < optKeys.length; i++) {
              if (optKeys[i] !== "includeKept") {
                throw invalidOptionError("forget.all", 'forget.all(opts): unknown option "' + String(optKeys[i]) + '" (allowed: includeKept)');
              }
            }
            if (opts.includeKept !== undefined && typeof opts.includeKept !== "boolean") {
              throw invalidOptionError("forget.all", "forget.all(opts): includeKept must be a boolean");
            }
          }
          const includeKept = Boolean(opts?.includeKept);
          const globalsToDelete = [];
          if (initialGlobalKeys) {
            for (const k of nativeReflectOwnKeys(globalThis)) {
              if (initialGlobalKeys.has(k) || dynamicAdapterGlobals.has(k)) continue;
              if (typeof k === "string" && BARRIER_TEMP_KEYS.has(k)) continue;
              if (!includeKept && typeof k === "string" && nativeObjectHasOwn(keptGlobals, k)) continue;
              const desc = nativeGetOwnPropertyDescriptor(globalThis, k);
              if (desc && desc.configurable === false) {
                continue;
              }
              globalsToDelete.push(k);
            }
          }
          const names = Object.keys(meta)
            .filter((k) => includeKept || !nativeObjectHasOwn(keptBindings, k))
            .sort();
          for (const key of names) {
            globalThis.__cm_delete(key);
          }
          lastResult = undefined;
          for (let i = 0; i < globalsToDelete.length; i++) {
            const k = globalsToDelete[i];
            delete globalThis[k];
            if (!includeKept && typeof k === "string" && nativeObjectHasOwn(keptBindings, k)) {
              keptGlobals[k] = true;
              nativeObjectDefineProperty(globalThis, k, {
                get: () => ns[k],
                enumerable: false,
                configurable: true,
              });
            }
          }
          emitSync("forget", { name: "*", all: true, includeKept });
          // Suppress publishing newly declared bindings from this cleanup cell so
          // 'const cleared = forget.all(); return cleared;' leaves vars() empty.
          suppressPublishThisCell = true;
          return names;
        },
      },
    ),
    ask: (...args) => callHost("ask", args),
    advisor: (...args) => callHost("advisor", args),
    keep: keepFn,
    jobs: async (opts) => {
      assertPlainOpts("jobs", opts, "jobs(opts?) requires an object ({ running?, status? })");
      if (opts) {
        for (const k of Object.keys(opts)) {
          if (k !== "running" && k !== "status") {
            throw invalidOptionError("jobs", 'jobs(opts): unknown option "' + k + '" (allowed: running, status)');
          }
        }
        if (opts.running !== undefined && typeof opts.running !== "boolean") {
          throw invalidOptionError("jobs", "jobs(opts): running must be a boolean");
        }
        if (opts.status !== undefined && !["starting", "running", "exited", "killed", "unknown"].includes(opts.status)) {
          throw invalidOptionError("jobs", 'jobs(opts): status must be one of "starting", "running", "exited", "killed", "unknown"');
        }
        if (opts.running !== undefined && opts.status !== undefined) {
          throw invalidOptionError("jobs", "jobs(opts): specify either running or status, not both");
        }
      }
      return callHost("jobs", opts === undefined ? [] : [opts]).then((list) =>
        Array.isArray(list)
          ? list.map((item) => {
              if (!item || typeof item !== "object") return item;
              const st = typeof item.state === "string" ? item.state : typeof item.status === "string" ? item.status : undefined;
              delete item.status;
              if (st !== undefined) {
                item.state = st;
              }
              return attachListJobDescriptors(item);
            })
          : list,
      );
    },
    job: (id) => {
      const jid = typeof id === "string" ? id.trim() : "";
      if (!jid) {
        throw invalidOptionError("job", "job(id) requires a non-empty jobId string. Call jobs() to list jobs.");
      }
      let started = null;
      const start = () => (started ??= callHost("job", [jid]).then(attachLookupJobMethods));
      return {
        then(onFulfilled, onRejected) { return start().then(onFulfilled, onRejected); },
        catch(onRejected) { return start().catch(onRejected); },
        finally(onFinally) { return start().finally(onFinally); },
        waitFor: async (ms) => {
          validateJobWaitFor(ms);
          return attachLookupJobMethods(await callHost("job_wait_for", ms === undefined ? [jid] : [jid, Math.trunc(ms)]));
        },
        tail: async (opts) => callHost("job_tail", [jid, validateJobTail(opts)]),
        kill: () => callHost("job_kill", [jid]),
        status: () => callHost("job_status", [jid]).then(attachLookupJobMethods),
        adopt: (reason) => callHost("job_adopt", [jid, reason]),
      };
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
    classify: async (...args) => {
      if (args.length > 0 && args[0] && typeof args[0] === "object") {
        const checkJsonSafe = (val, label) => {
          try {
            const s = JSON.stringify(val, (_k, v) => {
              if (v instanceof Map || v instanceof Set) {
                throw new Error((v instanceof Map ? "Map" : "Set") + " is not JSON-serializable");
              }
              return v;
            });
            if (s === undefined) throw new Error("serialized to undefined");
          } catch (e) {
            throw invalidOptionError("classify", "classify(): " + label + " must be JSON-serializable (" + safeErrMsg(e) + ")");
          }
        };
        const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
        const looksLikeQuestions = (o) =>
          isPlain(o) && Object.values(o).some((v) => isPlain(v) && (v.type === "choice" || v.type === "score" || v.type === "bool"));
        const isPositional =
          (args.length === 3 && isPlain(args[0]) && isPlain(args[1])) ||
          (args.length === 2 && isPlain(args[0]) && isPlain(args[1]) && looksLikeQuestions(args[1]));
        if (isPositional) {
          checkJsonSafe(args[0], "state");
        } else if (isPlain(args[0]) && "state" in args[0] && isPlain(args[0].state)) {
          checkJsonSafe(args[0].state, "state");
        }
      }
      return callHost("classify", args);
    },
    llm: async (...args) => {
      const serializeVmInput = (val) => {
        if (val === undefined || typeof val === "string") return val;
        let serialized;
        try {
          serialized = JSON.stringify(val, (_k, v) => {
            if (v instanceof Map || v instanceof Set) {
              const kind = v instanceof Map ? "Map" : "Set";
              const convHint = kind === "Map" ? "[...map] or Object.fromEntries(map)" : "[...set]";
              const err = new Error("llm(): input contains a " + kind + " which does not serialize to JSON — convert via " + convHint + " first");
              err.code = "UNSERIALIZABLE"; err.toolName = "llm";
              throw err;
            }
            return v;
          }, 2);
        } catch (e) {
          if (e && typeof e === "object" && e.code === "UNSERIALIZABLE" && e.toolName === "llm") throw e;
          const err = new Error("llm(): input must be a string or JSON-serializable value (" + safeErrMsg(e) + ")");
          err.code = "UNSERIALIZABLE"; err.toolName = "llm";
          throw err;
        }
        if (serialized === undefined) {
          const err = new Error("llm(): input must be a string or JSON-serializable value (serialized to undefined)");
          err.code = "UNSERIALIZABLE"; err.toolName = "llm";
          throw err;
        }
        return serialized;
      };
      if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) && "input" in args[0] && args[0].input !== undefined && typeof args[0].input !== "string") {
        return callHost("llm", [{ ...args[0], input: serializeVmInput(args[0].input) }]);
      }
      if (args.length >= 2 && args[1] && typeof args[1] === "object" && !Array.isArray(args[1]) && "input" in args[1] && args[1].input !== undefined && typeof args[1].input !== "string") {
        return callHost("llm", [args[0], { ...args[1], input: serializeVmInput(args[1].input) }, ...args.slice(2)]);
      }
      return callHost("llm", args);
    },
    page: Object.assign(
      async (id, opts) => {
        if (opts !== undefined) {
          const proto = opts !== null && typeof opts === "object" ? Object.getPrototypeOf(opts) : undefined;
          if (opts === null || typeof opts !== "object" || Array.isArray(opts) || (proto !== Object.prototype && proto !== null)) {
            throw invalidOptionError("page", "page(id, opts) requires opts to be a plain object");
          }
          for (const key of ["json", "lineNumbers", "regex", "literal", "ignoreCase", "caseSensitive"]) {
            if (opts[key] !== undefined && typeof opts[key] !== "boolean") {
              throw invalidOptionError("page", "page() " + key + " must be a boolean");
            }
          }
          for (const key of ["offset", "limit", "charOffset", "maxChars"]) {
            if (opts[key] !== undefined && typeof opts[key] !== "number") {
              throw invalidOptionError("page", "page() " + key + " must be a number");
            }
          }
          if (opts.grep !== undefined && typeof opts.grep !== "string") {
            throw invalidOptionError("page", "page() grep must be a string");
          }
          return callHost("page_read", [id, opts]);
        }
        return callHost("page_read", [id]);
      },
      {
        put: (val, label) => callHost("page_put", label === undefined ? [val] : [val, label]),
        list: () => callHost("page_list", []),
        pin: (id, pinned = true) => callHost("page_pin", [id, pinned]),
      },
    ),
    help: (topic) => {
      if (topic === undefined || topic === null) return callHost("help", []);
      if (typeof topic === "string") return callHost("help", [topic]);
      if (typeof topic === "function" || typeof topic === "object") {
        const mapped = helpTargetNames.get(topic);
        if (mapped) return callHost("help", [mapped]);
        for (const k of Object.keys(keptBindings)) {
          if (ns[k] === topic) return callHost("help", [k, { preferKept: true }]);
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
      assertPlainOpts("searchTools", opts, "searchTools(query, opts?) options must be an object");
      let normOpts = opts;
      if (opts) {
        if (opts.namespace !== undefined && typeof opts.namespace !== "string") {
          throw invalidOptionError("searchTools", "searchTools(query, opts): namespace must be a string");
        }
        if (opts.limit !== undefined) {
          if (opts.limit === Infinity) normOpts = { ...opts, limit: 2147483647 };
          else if (typeof opts.limit !== "number" || !Number.isInteger(opts.limit) || opts.limit < 0) {
            throw invalidOptionError("searchTools", "searchTools(query, opts): limit must be a non-negative integer or Infinity");
          }
        }
        if (opts.namesOnly && opts.compact) {
          throw invalidOptionError("searchTools", "searchTools(query, opts): specify either namesOnly or compact, not both");
        }
      }
      return callHost("searchTools", normOpts === undefined ? [q] : [q, normOpts]);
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
      assertPlainOpts("describeNamespace", opts, "describeNamespace(ns?, opts?) options must be an object");
      let normOpts = opts;
      if (opts?.limit !== undefined) {
        if (opts.limit === Infinity) normOpts = { ...opts, limit: 2147483647 };
        else if (typeof opts.limit !== "number" || !Number.isInteger(opts.limit) || opts.limit < 0) {
          throw invalidOptionError("describeNamespace", "describeNamespace(ns?, opts): limit must be a non-negative integer or Infinity");
        }
      }
      return callHost("describeNamespace", normOpts === undefined ? (name === undefined ? [] : [name]) : [name, normOpts]);
    },
    personal: personalProxy,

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

  const dynamicAdapterGlobals = new Map();
  defineLocked(
    globalThis,
    "__cm_sync_adapter_globals",
    (specJson) => {
      const parsed = JSON.parse(specJson || "[]");
      const nextGlobals = Array.isArray(parsed)
        ? parsed.filter((x) => typeof x === "string" && x)
        : Array.isArray(parsed?.globals)
          ? parsed.globals.filter((x) => typeof x === "string" && x)
          : [];
      const nextNamespaces =
        parsed && !Array.isArray(parsed) && parsed.namespaces && typeof parsed.namespaces === "object"
          ? parsed.namespaces
          : {};
      const desired = new Map();
      for (const name of nextGlobals) desired.set(name, "fn");
      for (const [nsName, methods] of Object.entries(nextNamespaces)) {
        if (!nsName || !Array.isArray(methods) || methods.length === 0) continue;
        const cleanMethods = methods.filter((m) => typeof m === "string" && m);
        if (cleanMethods.length > 0) desired.set(nsName, "ns:" + cleanMethods.join(","));
      }
      for (const [oldName, oldSig] of dynamicAdapterGlobals) {
        if (desired.get(oldName) !== oldSig) {
          delete globalThis[oldName];
          dynamicAdapterGlobals.delete(oldName);
        }
      }
      for (const [name, sig] of desired) {
        if (Object.hasOwn(meta, name) || Object.hasOwn(keptGlobals, name)) {
          globalThis.__cm_delete(name);
        }
        if (dynamicAdapterGlobals.get(name) === sig) continue;
        if (Object.hasOwn(globalThis, name)) continue;
        if (sig === "fn") {
          const fn = (...args) => callHost("adapter_call", [name, args]);
          helpTargetNames.set(fn, name);
          Object.defineProperty(globalThis, name, {
            value: fn,
            writable: false,
            enumerable: true,
            configurable: true,
          });
        } else {
          const methods = sig.slice(3).split(",");
          const obj = {};
          for (const method of methods) {
            const callKey = name + "." + method;
            const fn = (...args) => callHost("adapter_call", [callKey, args]);
            helpTargetNames.set(fn, callKey);
            Object.defineProperty(obj, method, {
              value: fn,
              writable: false,
              enumerable: true,
              configurable: false,
            });
          }
          Object.freeze(obj);
          helpTargetNames.set(obj, name);
          Object.defineProperty(globalThis, name, {
            value: obj,
            writable: false,
            enumerable: true,
            configurable: true,
          });
        }
        dynamicAdapterGlobals.set(name, sig);
      }
    },
    false,
  );

  const BARRIER_TEMP_KEYS = new Set(["__cellPublish", "__cellSnapshotPreBarrier", "__cm_tmp_err", "__cm_tmp_res"]);
  let initialGlobalKeys = null;
  defineLocked(
    globalThis,
    "__cm_new_scope",
    (importsSpec, declsSpec) => {
      const slots = new Map();
      const acc = Object.create(null);
      const defineSlot = (name, slot) => {
        slots.set(name, slot);
        Object.defineProperty(acc, name, {
          configurable: false,
          enumerable: true,
          get() {
            if (slot.state === "tdz") throw new ReferenceError("Cannot access '" + name + "' before initialization");
            if (slot.state === "cleared") throw new ReferenceError("'" + name + "' is not defined");
            return slot.value;
          },
          set(v) {
            if (slot.state === "tdz") throw new ReferenceError("Cannot access '" + name + "' before initialization");
            if (slot.state === "cleared") throw new ReferenceError("'" + name + "' is not defined");
            if (slot.kind === "const") throw new TypeError("'" + name + "' is read-only");
            slot.value = v;
            slot.dirty = true;
          },
        });
      };
      if (Array.isArray(importsSpec)) {
        for (const item of importsSpec) {
          if (!Array.isArray(item) || item.length < 2) continue;
          const name = item[0];
          const kind = item[1];
          if (typeof name !== "string" || !Object.hasOwn(meta, name)) continue;
          defineSlot(name, { state: "init", value: ns[name], origValue: ns[name], kind, origin: "import", dirty: false });
        }
      }
      if (Array.isArray(declsSpec)) {
        for (const item of declsSpec) {
          if (!Array.isArray(item) || item.length < 3) continue;
          const name = item[0];
          const kind = item[1];
          const tdz = item[2] === 1;
          if (typeof name !== "string") continue;
          defineSlot(name, { state: tdz ? "tdz" : "init", value: undefined, kind, origin: "decl", dirty: !tdz });
        }
      }
      const ctrl = {
        t(name) {
          const slot = slots.get(name);
          if (!slot || slot.state === "cleared") return "undefined";
          if (slot.state === "tdz") throw new ReferenceError("Cannot access '" + name + "' before initialization");
          return typeof slot.value;
        },
        r(name) {
          const slot = slots.get(name);
          if (slot && slot.state === "cleared") {
            slot.state = "init";
            slot.value = undefined;
            slot.origin = "decl";
            slot.dirty = true;
          }
        },
        i(name, kind, val) {
          const slot = slots.get(name);
          if (slot) {
            slot.value = val;
            slot.kind = kind;
            slot.state = "init";
            slot.origin = "decl";
            slot.dirty = true;
          }
          return val;
        },
        clear() {
          for (const slot of slots.values()) {
            if (slot.state === "tdz") continue;
            slot.state = "cleared";
            slot.value = undefined;
            slot.dirty = false;
          }
        },
        rebindKept() {
          for (const [name, slot] of slots) {
            if (slot.state !== "cleared") continue;
            if (!Object.hasOwn(keptBindings, name)) continue;
            slot.state = "init";
            slot.value = ns[name];
            slot.origValue = ns[name];
            slot.kind = meta[name] || "const";
            slot.origin = "import";
            slot.dirty = false;
          }
        },
        syncKept(name, val) {
          const slot = slots.get(name);
          if (!slot) return;
          if (slot.state === "cleared" || slot.origin === "import") {
            slot.state = "init";
            slot.value = val;
            slot.origValue = val;
            slot.kind = "const";
            slot.origin = "import";
            slot.dirty = false;
          }
        },
        dirtyImports() {
          const out = [];
          for (const [name, slot] of slots) {
            if (slot.state === "init" && slot.origin === "import" && slot.kind !== "const" && slot.dirty && Object.hasOwn(meta, name) && !nativeObjectIs(slot.value, slot.origValue)) {
              out.push(name);
            }
          }
          return out;
        },
        snapshotBindings() {
          const snapshot = nativeObjectCreate(null);
          for (const [name, slot] of slots) {
            if (slot.state === "init") snapshot[name] = [slot.value, slot.kind];
          }
          return snapshot;
        },
        pub() {
          const pub = [];
          const track = preservedBarrierSlots && activeCellScope === ctrl;
          const publish = (name, slot) => {
            globalThis.__cm_set(name, slot.value, slot.kind);
            if (!track || hasPreservedPostBindings || suppressPublishThisCell || nativeObjectHasOwn(keptThisCell, name)) return;
            const before = preservedBarrierSlots[name];
            if (!before || !nativeObjectIs(before[0], slot.value) || before[1] !== slot.kind) {
              hasPreservedPostBindings = true;
            }
          };
          for (const [name, slot] of slots) {
            if (slot.state !== "init") continue;
            if (slot.origin === "import") {
              if (slot.kind !== "const" && slot.dirty && Object.hasOwn(meta, name)) {
                publish(name, slot);
              }
            } else {
              publish(name, slot);
              pub.push(name);
            }
          }
          return pub;
        },
      };
      activeCellScope = ctrl;
      return [acc, ctrl];
    },
    false,
  );
  const tailAwaitImpl = async (p) => {
    const reqId = p != null && (typeof p === "object" || typeof p === "function") ? promiseToHostReqId.get(p) : undefined;
    const val = await p;
    if (reqId !== undefined && reqId === barrierCrossedHostReqId) implicitTailCrossed = true;
    return val;
  };
  defineLocked(globalThis, "__cm_tail_await", tailAwaitImpl, false);
  defineLocked(
    globalThis,
    "__cm_tail_return",
    (v) => {
      const reqId = v != null && (typeof v === "object" || typeof v === "function") ? promiseToHostReqId.get(v) : undefined;
      if (reqId !== undefined) return tailAwaitImpl(v);
      return v;
    },
    false,
  );
  defineLocked(globalThis, "__cm_was_implicit_barrier_tail", () => implicitTailCrossed, false);
  defineLocked(
    globalThis,
    "__cm_mark_barrier_crossed",
    (hostReqId, preserveVm) => {
      // Read the live lexical slots, not the namespace, where pre-cross writes may still be pending.
      preservedBarrierSlots = null;
      try {
        if (preserveVm && activeCellScope) preservedBarrierSlots = activeCellScope.snapshotBindings();
      } catch {
        // Missing telemetry evidence must not block a crossing.
      }
      barrierCrossedHostReqId = typeof hostReqId === "number" ? hostReqId : 0;
      suppressPublishThisCell = false;
      return barrierCrossedHostReqId;
    },
    false,
  );
  defineLocked(globalThis, "__cm_has_preserved_post_bindings", () => hasPreservedPostBindings, false);
  defineLocked(
    globalThis,
    "__cm_has_post_globals",
    () => {
      if (!barrierClearedThisCell || !postBarrierGlobalKeys) return false;
      for (const k of Object.getOwnPropertyNames(globalThis)) {
        if (postBarrierGlobalKeys.has(k) || dynamicAdapterGlobals.has(k) || BARRIER_TEMP_KEYS.has(k) || Object.hasOwn(keptGlobals, k)) {
          continue;
        }
        return true;
      }
      return false;
    },
    false,
  );
  defineLocked(
    globalThis,
    "__cm_barrier_save_backup",
    () => {
      const nsSnap = Object.create(null);
      const metaSnap = Object.create(null);
      for (const k of Object.keys(meta)) {
        nsSnap[k] = ns[k];
        metaSnap[k] = meta[k];
      }
      const keptSnap = Object.create(null);
      for (const k of Object.keys(keptBindings)) keptSnap[k] = true;
      const keptGlobalsSnap = Object.create(null);
      for (const k of Object.keys(keptGlobals)) keptGlobalsSnap[k] = true;
      const extraGlobals = [];
      if (initialGlobalKeys) {
        for (const k of Object.getOwnPropertyNames(globalThis)) {
          if (
            initialGlobalKeys.has(k) ||
            dynamicAdapterGlobals.has(k) ||
            BARRIER_TEMP_KEYS.has(k) ||
            Object.hasOwn(keptGlobals, k)
          ) continue;
          const desc = Object.getOwnPropertyDescriptor(globalThis, k);
          if (desc) extraGlobals.push([k, desc]);
        }
      }
      pendingBarrierBackup = {
        ns: nsSnap,
        meta: metaSnap,
        keptBindings: keptSnap,
        keptGlobals: keptGlobalsSnap,
        lastResult,
        extraGlobals,
      };
      return true;
    },
    false,
  );
  defineLocked(
    globalThis,
    "__cm_barrier_commit_backup",
    () => {
      pendingBarrierBackup = null;
      return true;
    },
    false,
  );
  defineLocked(
    globalThis,
    "__cm_barrier_rollback",
    () => {
      if (!pendingBarrierBackup) return false;
      const b = pendingBarrierBackup;
      pendingBarrierBackup = null;
      for (const k of Object.keys(meta)) {
        delete ns[k];
        delete meta[k];
      }
      for (const k of Object.keys(keptBindings)) delete keptBindings[k];
      for (const k of Object.keys(keptGlobals)) {
        try { delete globalThis[k]; } catch {}
        delete keptGlobals[k];
      }
      if (initialGlobalKeys) {
        for (const k of Object.getOwnPropertyNames(globalThis)) {
          if (initialGlobalKeys.has(k) || dynamicAdapterGlobals.has(k) || BARRIER_TEMP_KEYS.has(k)) continue;
          try { delete globalThis[k]; } catch {}
        }
      }
      for (const k of Object.keys(b.meta)) {
        ns[k] = b.ns[k];
        meta[k] = b.meta[k];
      }
      for (const k of Object.keys(b.keptBindings)) keptBindings[k] = true;
      for (const k of Object.keys(b.keptGlobals)) {
        keptGlobals[k] = true;
        Object.defineProperty(globalThis, k, {
          get: () => ns[k],
          enumerable: false,
          configurable: true,
        });
      }
      for (let i = 0; i < b.extraGlobals.length; i++) {
        const [k, desc] = b.extraGlobals[i];
        try { Object.defineProperty(globalThis, k, desc); } catch {}
      }
      lastResult = b.lastResult;
      return true;
    },
    false,
  );
  defineLocked(
    globalThis,
    "__cm_barrier_clear",
    () => {
      if (activeCellScope) activeCellScope.clear();
      for (const k of Object.keys(meta)) {
        delete ns[k];
        delete meta[k];
      }
      for (const k of Object.keys(keptBindings)) {
        delete keptBindings[k];
      }
      for (const k of Object.keys(keptGlobals)) {
        try { delete globalThis[k]; } catch {}
        delete keptGlobals[k];
      }
      keptThisCell = Object.create(null);
      suppressPublishThisCell = false;
      lastResult = undefined;
      if (initialGlobalKeys) {
        for (const k of Object.getOwnPropertyNames(globalThis)) {
          if (initialGlobalKeys.has(k) || dynamicAdapterGlobals.has(k) || BARRIER_TEMP_KEYS.has(k)) continue;
          try { delete globalThis[k]; } catch {}
        }
      }
      barrierClearedThisCell = true;
      postBarrierGlobalKeys = new Set(Object.getOwnPropertyNames(globalThis));
      if (typeof globalThis.__cellSnapshotPreBarrier === "function") {
        try { globalThis.__cellSnapshotPreBarrier(); } catch {}
      }
      return true;
    },
    false,
  );
  defineLocked(
    globalThis,
    "__cm_barrier_rebind_kept",
    () => {
      if (activeCellScope) activeCellScope.rebindKept();
      return true;
    },
    false,
  );
  initialGlobalKeys = new Set(nativeReflectOwnKeys(globalThis));
  builtinProtoFingerprints = captureBuiltinFingerprints();
})();
`;

export const PRELUDE_HASH = createHash("sha256")
  .update(PRELUDE_SOURCE)
  .update(HOST_GLOBAL_NAMES.join(","))
  .digest("hex");
