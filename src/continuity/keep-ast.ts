import { createHash } from "node:crypto";
import { parse } from "acorn";
import { HOST_GLOBAL_NAME_SET, isReservedHostName } from "../source/index.ts";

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
      const rawHeader = fnSource.slice(0, bodyStart);
      let collapsed = "";
      let inWhitespace = false;
      let quote: "'" | '"' | null = null;
      let templateDepth = 0;
      const exprBraceStack: number[] = [];
      let inTemplateText = false;
      for (let i = 0; i < rawHeader.length; i++) {
        const ch = rawHeader[i]!;
        if (quote) {
          collapsed += ch;
          if (ch === "\\" && i + 1 < rawHeader.length) {
            collapsed += rawHeader[++i]!;
          } else if (ch === quote) {
            quote = null;
          }
          continue;
        }
        if (inTemplateText) {
          collapsed += ch;
          if (ch === "\\" && i + 1 < rawHeader.length) {
            collapsed += rawHeader[++i]!;
          } else if (ch === "$" && rawHeader[i + 1] === "{") {
            collapsed += rawHeader[++i]!;
            exprBraceStack.push(1);
            inTemplateText = false;
            inWhitespace = false;
          } else if (ch === "`") {
            templateDepth--;
            inTemplateText = false;
          }
          continue;
        }
        if (ch === "'" || ch === '"') {
          if (inWhitespace && collapsed.length > 0) collapsed += " ";
          inWhitespace = false;
          quote = ch;
          collapsed += ch;
          continue;
        }
        if (ch === "`") {
          if (inWhitespace && collapsed.length > 0) collapsed += " ";
          inWhitespace = false;
          templateDepth++;
          inTemplateText = true;
          collapsed += ch;
          continue;
        }
        if (templateDepth > 0 && exprBraceStack.length > 0) {
          if (ch === "{") {
            exprBraceStack[exprBraceStack.length - 1]!++;
          } else if (ch === "}") {
            exprBraceStack[exprBraceStack.length - 1]!--;
            if (exprBraceStack[exprBraceStack.length - 1] === 0) {
              exprBraceStack.pop();
              if (inWhitespace && collapsed.length > 0) collapsed += " ";
              inWhitespace = false;
              collapsed += ch;
              inTemplateText = true;
              continue;
            }
          }
        }
        if (/\s/.test(ch)) {
          inWhitespace = true;
        } else {
          if (inWhitespace && collapsed.length > 0) collapsed += " ";
          inWhitespace = false;
          collapsed += ch;
        }
      }
      const header = collapsed.trim();
      if (header.length > 0) {
        return header.length > 300 ? `${header.slice(0, 299)}…` : header;
      }
    }
  } catch {
    // Fall back to first line on unparseable source
  }
  return firstLine.slice(0, 120);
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
