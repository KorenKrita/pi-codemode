import { createHash } from "node:crypto";
import { parse } from "acorn";
import { HOST_GLOBAL_NAME_SET, isReservedHostName } from "../source/reserved.ts";

const BUILTINS = new Set([
  "globalThis", "Infinity", "NaN", "undefined", "parseInt", "parseFloat", "isNaN", "isFinite",
  "encodeURI", "decodeURI", "encodeURIComponent", "decodeURIComponent", "escape", "unescape",
  "Object", "Function", "Boolean", "Symbol", "Number", "BigInt", "Math", "Date", "String", "RegExp",
  "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError",
  "Array", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
  "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
  "Map", "Set", "WeakMap", "WeakSet", "ArrayBuffer", "SharedArrayBuffer", "DataView", "Atomics",
  "JSON", "Promise", "Proxy", "Reflect", "Intl", "WeakRef", "FinalizationRegistry", "Iterator",
  "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "structuredClone", "crypto",
]);

interface Ast {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

interface Scope {
  parent?: Scope;
  names: Set<string>;
  varScope: Scope;
}

function scope(parent?: Scope, varBoundary = false): Scope {
  const next: Scope = { parent, names: new Set(), get varScope() { return varBoundary || !parent ? next : parent.varScope; } };
  return next;
}

export function isKeepIdentifier(name: string): boolean {
  if (!/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name) || isReservedHostName(name)) return false;
  try {
    parse(`let ${name};`, { ecmaVersion: "latest", sourceType: "module" });
    return true;
  } catch {
    return false;
  }
}

export function analyzeKeepHelper(
  name: string,
  fnSource: string,
  existingKeepNames: ReadonlySet<string>,
  shadowedNames?: ReadonlySet<string>,
) {
  if (!isKeepIdentifier(name)) return { ok: false, error: `Invalid or reserved keep helper name: ${name}` } as const;

  let fn: Ast;
  const prefix = '"use strict"; (\n';
  try {
    const body = parse(prefix + fnSource + "\n)", { ecmaVersion: "latest" }).body as unknown as Ast[];
    const expression = body[1]?.expression as Ast | undefined;
    if (body.length !== 2 || body[1]?.type !== "ExpressionStatement" || !expression ||
        !["FunctionExpression", "ArrowFunctionExpression"].includes(expression.type)) {
      return { ok: false, error: "keep() requires a function or arrow function; classes and other expressions are not supported" } as const;
    }
    // A function declaration parses as a function expression when parenthesized.
    fn = expression;
  } catch (err) {
    if (/^(?:async\s+)?(?:\*\s*)?[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*\s*\(/u.test(fnSource.trim())) {
      return {
        ok: false,
        error: "Method shorthand syntax is not supported in keep(); pass an arrow or function expression (e.g. (n) => ... or function(n) { ... })",
      } as const;
    }
    return { ok: false, error: `Invalid keep helper function: ${err instanceof Error ? err.message : String(err)}` } as const;
  }

  const root = scope();
  const references: Array<[string, Scope]> = [];
  const dependencies = new Set<string>();

  function bind(node: Ast | null, target: Scope, expr: Scope): void {
    if (!node) return;
    switch (node.type) {
      case "Identifier": target.names.add(node.name as string); break;
      case "RestElement": bind(node.argument as Ast, target, expr); break;
      case "AssignmentPattern":
        bind(node.left as Ast, target, expr);
        walk(node.right as Ast, expr);
        break;
      case "ArrayPattern":
        for (const el of node.elements as (Ast | null)[]) bind(el, target, expr);
        break;
      case "ObjectPattern":
        for (const prop of node.properties as Ast[]) {
          if (prop.computed) walk(prop.key as Ast, expr);
          bind(prop.type === "RestElement" ? prop : prop.value as Ast, target, expr);
        }
        break;
    }
  }

  function walk(node: Ast | null | undefined, current: Scope): void {
    if (!node) return;
    switch (node.type) {
      case "Identifier": references.push([node.name as string, current]); return;
      case "PrivateIdentifier":
      case "MetaProperty": // The identifiers in new.target and import.meta are not variable references.
      case "BreakStatement":
      case "ContinueStatement": return;
      case "LabeledStatement": walk(node.body as Ast, current); return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const params = scope(current);
        if (node.type === "FunctionDeclaration") bind(node.id as Ast, current, current);
        bind(node.id as Ast | null ?? null, params, params);
        if (node.type !== "ArrowFunctionExpression") params.names.add("arguments");
        for (const param of node.params as Ast[]) bind(param, params, params);
        // Body declarations are not visible from parameter initializers.
        walk(node.body as Ast, scope(params, true));
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        const inner = scope(current);
        if (node.type === "ClassDeclaration") bind(node.id as Ast, current, current);
        bind(node.id as Ast | null, inner, inner);
        walk(node.superClass as Ast, inner);
        walk(node.body as Ast, inner);
        return;
      }
      case "BlockStatement": current = scope(current); break;
      case "StaticBlock": current = scope(current, true); break;
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": current = scope(current); break;
      case "SwitchStatement": {
        walk(node.discriminant as Ast, current);
        const inner = scope(current);
        for (const entry of node.cases as Ast[]) walk(entry, inner);
        return;
      }
      case "CatchClause": {
        const inner = scope(current);
        bind(node.param as Ast | null, inner, inner);
        walk(node.body as Ast, inner);
        return;
      }
      case "VariableDeclaration":
        for (const decl of node.declarations as Ast[]) {
          bind(decl.id as Ast, node.kind === "var" ? current.varScope : current, current);
          walk(decl.init as Ast, current);
        }
        return;
      case "MemberExpression":
        walk(node.object as Ast, current);
        if (node.computed) walk(node.property as Ast, current);
        return;
      case "Property":
      case "PropertyDefinition":
      case "MethodDefinition":
        if (node.computed) walk(node.key as Ast, current);
        walk(node.value as Ast, current);
        return;
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === "object" && "type" in value) walk(value as Ast, current);
      if (Array.isArray(value)) for (const child of value) {
        if (child && typeof child === "object" && "type" in child) walk(child as Ast, current);
      }
    }
  }

  walk(fn, root);
  for (const [ref, at] of references) {
    let binding: Scope | undefined = at;
    while (binding && !binding.names.has(ref)) binding = binding.parent;
    if (binding || ref === name) continue;
    if (shadowedNames?.has(ref)) {
      return {
        ok: false,
        error: `keep helper ${name} references locally shadowed identifier ${ref}; pass it as a parameter`,
      } as const;
    }
    if (existingKeepNames.has(ref)) dependencies.add(ref);
    else if (!BUILTINS.has(ref) && !HOST_GLOBAL_NAME_SET.has(ref)) {
      return { ok: false, error: `keep helper ${name} references free identifier ${ref}; pass it as a parameter` } as const;
    }
  }
  const canonicalSource = fnSource.slice(fn.start - prefix.length, fn.end - prefix.length);
  return { ok: true, canonicalSource, sha256: createHash("sha256").update(canonicalSource).digest("hex"), dependencies } as const;
}

export function formatKeepHelperSignature(name: string, fnSource: string): string {
  const firstLine = fnSource.split(/\r?\n/, 1)[0] ?? name;
  const trimmed = fnSource.trim();
  if (!trimmed.includes("\n") && firstLine.length <= 120) {
    return firstLine;
  }
  const prefix = '"use strict"; (\n';
  try {
    const body = parse(prefix + fnSource + "\n)", { ecmaVersion: "latest" }).body as unknown as Ast[];
    const expr = body[1]?.expression as (Ast & { body?: Ast }) | undefined;
    if (expr && expr.body && typeof expr.body.start === "number") {
      const bodyStart = Math.max(0, expr.body.start - prefix.length);
      const header = fnSource.slice(0, bodyStart).trim();
      if (header.length > 0) {
        return header.length > 300 ? `${header.slice(0, 299)}…` : header;
      }
    }
  } catch {
    // Fall back to first line on unparseable source
  }
  return firstLine.slice(0, 120);
}

export function isSafePureCaptureIdentifier(
  name: string,
  allowedGlobals?: ReadonlySet<string>,
): boolean {
  if (!name || name.startsWith("__") || name === "eval" || name === "arguments") return false;
  if (BUILTINS.has(name) || HOST_GLOBAL_NAME_SET.has(name) || allowedGlobals?.has(name)) return false;
  return isKeepIdentifier(name);
}

export interface PureTopLevelOptions {
  selfName?: string;
  shadowedNames?: ReadonlySet<string>;
  allowedGlobals?: ReadonlySet<string>;
  allowedCapturedBindings?: ReadonlySet<string>;
}

/**
 * Analyze a single FunctionDeclaration, FunctionExpression, or ArrowFunctionExpression AST
 * node for Graph v2 portability (aligned with keep() purity rules: no free mutable/local
 * captures, no direct eval, no outer this/arguments/new.target/super capture).
 * Optionally permits read-only captures of explicitly verified immutable top-level bindings.
 */
export function analyzePureTopLevelFunction(
  fnNode: Ast,
  rawSource: string,
  opts?: PureTopLevelOptions,
): { ok: true; canonicalSource: string; usesSelf: boolean; capturedDeps: string[] } | { ok: false; reason: string } {
  if (
    fnNode.type !== "FunctionDeclaration" &&
    fnNode.type !== "FunctionExpression" &&
    fnNode.type !== "ArrowFunctionExpression"
  ) {
    return { ok: false, reason: "not_a_function" };
  }

  const root = scope();
  const references: Array<[string, Scope]> = [];
  const writes: Array<[string, Scope]> = [];
  let impureReason: string | null = null;
  let usesSelf = false;
  const selfName = opts?.selfName && opts.selfName.length > 0 ? opts.selfName : undefined;
  const isFnDecl = fnNode.type === "FunctionDeclaration";

  function recordWritePattern(node: Ast | null | undefined, current: Scope): void {
    if (!node || impureReason) return;
    switch (node.type) {
      case "Identifier":
        writes.push([node.name as string, current]);
        break;
      case "RestElement":
        recordWritePattern(node.argument as Ast, current);
        break;
      case "AssignmentPattern":
        recordWritePattern(node.left as Ast, current);
        break;
      case "ArrayPattern":
        for (const el of node.elements as (Ast | null)[]) recordWritePattern(el, current);
        break;
      case "ObjectPattern":
        for (const prop of node.properties as Ast[]) {
          recordWritePattern(prop.type === "RestElement" ? (prop.argument as Ast) : (prop.value as Ast), current);
        }
        break;
    }
  }

  function bind(node: Ast | null | undefined, target: Scope, expr: Scope, hasOwnThis: boolean, classDepth: number): void {
    if (!node || impureReason) return;
    switch (node.type) {
      case "Identifier":
        target.names.add(node.name as string);
        break;
      case "RestElement":
        bind(node.argument as Ast, target, expr, hasOwnThis, classDepth);
        break;
      case "AssignmentPattern":
        bind(node.left as Ast, target, expr, hasOwnThis, classDepth);
        walk(node.right as Ast, expr, hasOwnThis, classDepth);
        break;
      case "ArrayPattern":
        for (const el of node.elements as (Ast | null)[]) bind(el, target, expr, hasOwnThis, classDepth);
        break;
      case "ObjectPattern":
        for (const prop of node.properties as Ast[]) {
          if (prop.computed) walk(prop.key as Ast, expr, hasOwnThis, classDepth);
          bind(prop.type === "RestElement" ? prop : (prop.value as Ast), target, expr, hasOwnThis, classDepth);
        }
        break;
    }
  }

  function walk(node: Ast | null | undefined, current: Scope, hasOwnThis: boolean, classDepth: number): void {
    if (!node || impureReason) return;
    switch (node.type) {
      case "Identifier":
        references.push([node.name as string, current]);
        return;
      case "ThisExpression":
        if (!hasOwnThis) impureReason = "captures_outer_this";
        return;
      case "Super":
        if (classDepth <= 0) impureReason = "uses_super";
        return;
      case "MetaProperty": {
        const metaName = (node.meta as Ast | undefined)?.name;
        const propName = (node.property as Ast | undefined)?.name;
        if (metaName === "new" && propName === "target") {
          if (!hasOwnThis) impureReason = "captures_outer_new_target";
        } else {
          impureReason = "uses_meta_property";
        }
        return;
      }
      case "WithStatement":
        impureReason = "uses_with";
        return;
      case "PrivateIdentifier":
      case "BreakStatement":
      case "ContinueStatement":
        return;
      case "LabeledStatement":
        walk(node.body as Ast, current, hasOwnThis, classDepth);
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const isRoot = node === fnNode;
        const nextHasOwnThis = node.type === "ArrowFunctionExpression" ? hasOwnThis : true;
        const params = scope(current);
        if (!isRoot && node.type === "FunctionDeclaration") {
          bind(node.id as Ast, current, current, hasOwnThis, classDepth);
        }
        if (node.type === "FunctionExpression" || (node.type === "FunctionDeclaration" && !isRoot)) {
          bind((node.id as Ast | null) ?? null, params, params, nextHasOwnThis, classDepth);
        } else if (isRoot && isFnDecl && node.id) {
          // For a root FunctionDeclaration, self-reference binds to the compiled NFE id itself.
          bind(node.id as Ast, params, params, nextHasOwnThis, classDepth);
        }
        if (node.type !== "ArrowFunctionExpression") params.names.add("arguments");
        for (const param of node.params as Ast[]) bind(param, params, params, nextHasOwnThis, classDepth);
        walk(node.body as Ast, scope(params, true), nextHasOwnThis, classDepth);
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        const inner = scope(current);
        if (node.type === "ClassDeclaration") bind(node.id as Ast, current, current, hasOwnThis, classDepth);
        bind(node.id as Ast | null, inner, inner, hasOwnThis, classDepth);
        walk(node.superClass as Ast, inner, hasOwnThis, classDepth);
        const classBody = node.body as Ast | undefined;
        for (const el of (classBody?.body as Ast[] | undefined) ?? []) {
          if (el.type === "MethodDefinition" || el.type === "PropertyDefinition") {
            if (el.computed) walk(el.key as Ast, inner, hasOwnThis, classDepth);
            walk(el.value as Ast, inner, true, classDepth + 1);
          } else if (el.type === "StaticBlock") {
            walk(el, inner, true, classDepth + 1);
          } else {
            walk(el, inner, hasOwnThis, classDepth);
          }
        }
        return;
      }
      case "BlockStatement":
        current = scope(current);
        break;
      case "StaticBlock":
        current = scope(current, true);
        hasOwnThis = true;
        break;
      case "AssignmentExpression":
        recordWritePattern(node.left as Ast, current);
        break;
      case "UpdateExpression":
        recordWritePattern(node.argument as Ast, current);
        break;
      case "ForStatement":
        current = scope(current);
        break;
      case "ForInStatement":
      case "ForOfStatement": {
        const left = node.left as Ast | undefined;
        if (left && left.type !== "VariableDeclaration") {
          recordWritePattern(left, current);
        }
        current = scope(current);
        break;
      }
      case "SwitchStatement": {
        walk(node.discriminant as Ast, current, hasOwnThis, classDepth);
        const inner = scope(current);
        for (const entry of node.cases as Ast[]) walk(entry, inner, hasOwnThis, classDepth);
        return;
      }
      case "CatchClause": {
        const inner = scope(current);
        bind(node.param as Ast | null, inner, inner, hasOwnThis, classDepth);
        walk(node.body as Ast, inner, hasOwnThis, classDepth);
        return;
      }
      case "VariableDeclaration":
        for (const decl of node.declarations as Ast[]) {
          bind(decl.id as Ast, node.kind === "var" ? current.varScope : current, current, hasOwnThis, classDepth);
          walk(decl.init as Ast, current, hasOwnThis, classDepth);
        }
        return;
      case "MemberExpression":
        walk(node.object as Ast, current, hasOwnThis, classDepth);
        if (node.computed) walk(node.property as Ast, current, hasOwnThis, classDepth);
        return;
      case "Property":
      case "PropertyDefinition":
      case "MethodDefinition":
        if (node.computed) walk(node.key as Ast, current, hasOwnThis, classDepth);
        walk(node.value as Ast, current, hasOwnThis, classDepth);
        return;
    }
    for (const value of Object.values(node)) {
      if (impureReason) return;
      if (value && typeof value === "object" && "type" in value) walk(value as Ast, current, hasOwnThis, classDepth);
      if (Array.isArray(value)) {
        for (const child of value) {
          if (impureReason) return;
          if (child && typeof child === "object" && "type" in child) walk(child as Ast, current, hasOwnThis, classDepth);
        }
      }
    }
  }

  walk(fnNode, root, fnNode.type !== "ArrowFunctionExpression", 0);
  if (impureReason) return { ok: false, reason: impureReason };

  const shadowedNames = opts?.shadowedNames;
  const allowedGlobals = opts?.allowedGlobals;
  const allowedCapturedBindings = opts?.allowedCapturedBindings;

  for (const [wName, wAt] of writes) {
    let binding: Scope | undefined = wAt;
    while (binding && !binding.names.has(wName)) binding = binding.parent;
    if (binding) continue;
    if (selfName && wName === selfName) {
      return { ok: false, reason: `mutates_self:${wName}` };
    }
    if (allowedCapturedBindings?.has(wName)) {
      return { ok: false, reason: `mutates_capture:${wName}` };
    }
  }

  const capturedDepSet = new Set<string>();
  for (const [ref, at] of references) {
    let binding: Scope | undefined = at;
    while (binding && !binding.names.has(ref)) binding = binding.parent;
    if (binding) continue;
    if (selfName && ref === selfName) {
      usesSelf = true;
      continue;
    }
    if (allowedCapturedBindings?.has(ref)) {
      if (!isSafePureCaptureIdentifier(ref, allowedGlobals)) {
        return { ok: false, reason: `shadowed:${ref}` };
      }
      capturedDepSet.add(ref);
      continue;
    }
    if (shadowedNames?.has(ref)) {
      return { ok: false, reason: `shadowed:${ref}` };
    }
    if (!BUILTINS.has(ref) && !HOST_GLOBAL_NAME_SET.has(ref) && !allowedGlobals?.has(ref)) {
      return { ok: false, reason: `free:${ref}` };
    }
  }

  return {
    ok: true,
    canonicalSource: rawSource.trim(),
    usesSelf,
    capturedDeps: Array.from(capturedDepSet).sort(),
  };
}

const MAX_PURE_CAPTURE_DEPS = 256;

/**
 * Independently validate serialized pure function source before recompilation in a fresh VM.
 */
export function validatePureFunctionSource(
  fnSource: string,
  selfName?: string,
  allowedGlobals?: ReadonlySet<string>,
  depNames?: readonly string[],
): { ok: true; canonicalSource: string; selfName: string; depNames: string[] } | { ok: false; error: string } {
  const cleanSelf = typeof selfName === "string" && selfName.length > 0 ? selfName : "";
  if (cleanSelf && (!isKeepIdentifier(cleanSelf) || cleanSelf.startsWith("__") || cleanSelf === "eval" || cleanSelf === "arguments")) {
    return { ok: false, error: `Invalid selfName identifier: ${cleanSelf}` };
  }
  const cleanDeps: string[] = [];
  const depSet = new Set<string>();
  if (depNames !== undefined) {
    if (!Array.isArray(depNames) || depNames.length > MAX_PURE_CAPTURE_DEPS) {
      return { ok: false, error: "Invalid captured dependency list for pure function" };
    }
    for (const rawDep of depNames) {
      if (typeof rawDep !== "string" || !isSafePureCaptureIdentifier(rawDep, allowedGlobals)) {
        return { ok: false, error: `Invalid captured binding identifier: ${String(rawDep)}` };
      }
      if (rawDep === cleanSelf || depSet.has(rawDep)) {
        return { ok: false, error: `Duplicate or self-colliding captured binding: ${rawDep}` };
      }
      depSet.add(rawDep);
      cleanDeps.push(rawDep);
    }
  }
  const prefix = '"use strict"; (\n';
  let fn: Ast;
  try {
    const body = parse(prefix + fnSource + "\n)", { ecmaVersion: "latest" }).body as unknown as Ast[];
    const expression = body[1]?.expression as Ast | undefined;
    if (
      body.length !== 2 ||
      body[1]?.type !== "ExpressionStatement" ||
      !expression ||
      (expression.type !== "FunctionExpression" && expression.type !== "ArrowFunctionExpression")
    ) {
      return { ok: false, error: "Pure function source must parse as a single function or arrow expression" };
    }
    fn = expression;
  } catch (err) {
    return { ok: false, error: `Invalid pure function source: ${err instanceof Error ? err.message : String(err)}` };
  }
  const canonicalSource = fnSource.slice(fn.start - prefix.length, fn.end - prefix.length);
  const analysis = analyzePureTopLevelFunction(fn, canonicalSource, {
    ...(cleanSelf ? { selfName: cleanSelf } : {}),
    ...(allowedGlobals ? { allowedGlobals } : {}),
    ...(depSet.size > 0 ? { allowedCapturedBindings: depSet } : {}),
  });
  if (!analysis.ok) {
    return { ok: false, error: `Pure function rejected (${analysis.reason})` };
  }
  return { ok: true, canonicalSource: analysis.canonicalSource, selfName: cleanSelf, depNames: cleanDeps };
}

export function validateKeepHelper(
  name: string,
  fnSource: string,
  existingKeepNames: ReadonlySet<string>,
  shadowedNames?: ReadonlySet<string>,
): { ok: true; canonicalSource: string; sha256: string } | { ok: false; error: string } {
  const result = analyzeKeepHelper(name, fnSource, existingKeepNames, shadowedNames);
  if (!result.ok) return result;
  return { ok: true, canonicalSource: result.canonicalSource, sha256: result.sha256 };
}
