import { createHash } from "node:crypto";
import * as acorn from "acorn";
import { analyzePureTopLevelFunction, isSafePureCaptureIdentifier } from "../continuity/keep-ast.ts";
import { RAW_BLOCKS_HASH, stripPostludeRawBlocks } from "./raw-blocks.ts";
import { HOST_GLOBAL_NAMES, isReservedHostName } from "./reserved.ts";

export type BindingKind = "const" | "let" | "var" | "function" | "class";

export interface DeclaredBinding {
  name: string;
  kind: BindingKind;
  line: number;
  column: number;
}

export interface EscapeLintWarning {
  callee: string;
  line: number;
  column: number;
  message: string;
}

export class CellWrapError extends Error {
  readonly line: number;
  readonly column: number;
  readonly hint?: string;
  readonly isSyntaxError: boolean;

  constructor(message: string, line: number, column: number, hint?: string, isSyntaxError = false) {
    super(message);
    this.name = "CellWrapError";
    this.line = line;
    this.column = column;
    if (hint) this.hint = hint;
    this.isSyntaxError = isSyntaxError;
  }
}

export class GraftPreflightError extends CellWrapError {}

function buildTemplateSyntaxHint(userLines: string[], line: number): string | undefined {
  const endLinesByName = new Map<string, number[]>();
  let firstRawOpen: { name: string; line: number } | undefined;
  for (let i = 0; i < userLines.length; i++) {
    const text = userLines[i]!;
    const openMatch = /^=== raw:([A-Za-z0-9_$-]+) ===$/.exec(text);
    if (openMatch && !firstRawOpen && i + 1 >= line) {
      firstRawOpen = { name: openMatch[1]!, line: i + 1 };
      continue;
    }
    const endMatch = /^=== end:([A-Za-z0-9_$-]+) ===$/.exec(text);
    if (endMatch) {
      const name = endMatch[1]!;
      const list = endLinesByName.get(name);
      if (list) list.push(i + 1);
      else endLinesByName.set(name, [i + 1]);
    }
  }
  for (const [name, lines] of endLinesByName) {
    if (lines.length >= 2) {
      return `Hint: found multiple "=== end:${name} ===" markers at lines ${lines.join(", ")}; a raw block may have closed early due to a colliding end marker — rename the block (e.g. === raw:${name}_2 === ... === end:${name}_2 ===).`;
    }
  }
  if (firstRawOpen) {
    return `Hint: found "=== raw:${firstRawOpen.name} ===" at line ${firstRawOpen.line} inside JS (not stripped as a postlude raw block) — check for an unclosed string, template literal, or comment before line ${firstRawOpen.line}.`;
  }
  const errLineText = userLines[line - 1] ?? "";
  const prevText = userLines.slice(0, Math.max(0, line - 1)).join("\n");
  if (errLineText.includes("`") || prevText.includes("`")) {
    return "Hint: if embedding text with backticks or ${...} (e.g. Markdown, prompts, inline scripts, or shell parameter expansion), put it in a postlude === raw:NAME === block and reference raw.NAME (or $(raw.NAME) for shell).";
  }
  return undefined;
}
export interface SourceSegment {
  genStart: number;
  genEnd: number;
  origStart: number;
  origEnd: number;
}

export interface CellSourceMap {
  segments: SourceSegment[];
  userLineStarts: number[];
}

export interface WrapCellOptions {
  /**
   * When true, binds non-reserved, non-builtin imported bindings and top-level
   * declarations through a per-cell lexical slot scope (`__cm_new_scope`) so
   * mid-cell barrier clears (`preserveVm: false`) invalidate pre-barrier bindings
   * immediately while preserving strict JS hoisting/TDZ, globalThis separation,
   * per-cell copy-in/copy-out closure capture, and exact user source locations.
   */
  barrierAware?: boolean;
  /** Additional global names (e.g. dynamic adapter globals/namespaces) that must stay lexical if shadowed. */
  protectedGlobalNames?: ReadonlySet<string>;
  /** Host-verified live acm.graft adapter and lazy keep inventory for unknown targets. */
  acmGraft?: {
    positionalArgs: readonly string[];
    getPossibleKeptNames: () => ReadonlySet<string> | undefined;
    terminalToolNames?: readonly string[];
  };
  // Kept helpers are imported into cell scope like other bindings; direct keep(name, fn) literals stay verbatim.
}

export const JS_BUILTIN_GLOBALS = new Set([
  "globalThis", "undefined", "NaN", "Infinity", "eval",
  "isFinite", "isNaN", "parseFloat", "parseInt",
  "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
  "Object", "Function", "Boolean", "Symbol",
  "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError", "InternalError",
  "Number", "BigInt", "Math", "Date", "String", "RegExp", "Array",
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
  "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
  "Map", "Set", "WeakMap", "WeakSet", "ArrayBuffer", "SharedArrayBuffer", "DataView", "Atomics",
  "JSON", "Promise", "Reflect", "Proxy", "FinalizationRegistry", "WeakRef",
  "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "crypto", "structuredClone",
  "atob", "btoa", "performance", "queueMicrotask", "arguments", "this",
]);

export interface WrapCellResult {
  wrappedSource: string;
  declaredBindings: DeclaredBinding[];
  shadowedHostGlobals: DeclaredBinding[];
  importedNames: string[];
  lintWarnings: EscapeLintWarning[];
  hasTailReturnRewrite: boolean;
  /** 1-indexed user line where `return (...)` was injected, if any. */
  tailReturnUserLine: number | null;
  /** Present only when TypeScript fallback stripping was used; holds the stripped JS body. */
  tsTranspiledBody?: string;
  /** Piecewise offset map back to original user JS source (present when body rewrites shift positions). */
  sourceMap?: CellSourceMap;
  /** Scoped shadowed declarations visible at each keep() call site (prevents false rejects from sibling scopes). */
  keepCallShadows: {
    byName: Record<string, { any: string[]; nested: string[] }>;
    fallback: { any: string[]; nested: string[] };
  };
}

const PARSE_PREFIX = '(async () => { "use strict";\n';
const PARSE_SUFFIX = "\n;})()";
const LINT_TARGET_CALLEES = new Set(["edit", "write", "modify"]);

interface AcornNode {
  type: string;
  start: number;
  end: number;
  loc?: { start: { line: number; column: number }; end: { line: number; column: number } };
  [key: string]: unknown;
}

// Recognize only the adapter's unambiguous positional and single-named-object forms.
// Return the target AST only if preserveVm is absent or literal false.
function clearingGraftTarget(call: AcornNode, keys: readonly string[]): AcornNode | undefined {
  const args = call.arguments as AcornNode[];
  if (args.length === 0 || args.length > keys.length + 1 || args.some((arg) => arg.type === "SpreadElement")) return;
  const first = args[0]!;
  const named = args.length === 1 && first.type === "ObjectExpression";
  const opts = named ? first : args[keys.length];
  let target = named ? undefined : first;
  if (opts) {
    if (opts.type !== "ObjectExpression") return;
    const seen = new Set<string>();
    for (const prop of opts.properties as AcornNode[]) {
      if (prop.type !== "Property" || prop.computed || prop.kind !== "init" || prop.method) return;
      const key = prop.key as AcornNode;
      const name = String(key.type === "Identifier" ? key.name : key.value);
      if (name === "__proto__" || name === "toJSON" || seen.has(name)) return;
      seen.add(name);
      const value = prop.value as AcornNode;
      if (name === "preserveVm" && (value.type !== "Literal" || value.value !== false)) return;
      if (named && name === "to") target = value;
    }
  } else if (args.length === 1 && (first.type !== "Literal" || typeof first.value !== "string")) {
    // This could evaluate to a named object with its own preserveVm flag.
    return;
  }
  return target;
}

function isLinearGraftStmt(stmt: AcornNode): boolean {
  switch (stmt.type) {
    case "EmptyStatement":
    case "ExpressionStatement":
    case "FunctionDeclaration":
      return true;
    case "VariableDeclaration":
      return true;
    case "BlockStatement":
      return (stmt.body as AcornNode[]).every(isLinearGraftStmt);
    default:
      return false;
  }
}

function graftPrimitiveSource(node: AcornNode | undefined): string | undefined {
  if (node?.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
    const arg = node.argument as AcornNode;
    if (arg.type === "Literal" && (typeof arg.value === "number" || (node.operator === "-" && typeof arg.value === "bigint"))) {
      return `${node.operator}${arg.raw}`;
    }
  }
  if (node?.type === "Literal") {
    if (typeof node.value === "number" || typeof node.value === "bigint") return String(node.raw);
    if (node.value === null || typeof node.value === "boolean") return String(node.value);
  }
  const str = node?.type === "Literal" ? node.value
    : node?.type === "TemplateLiteral" && (node.expressions as AcornNode[]).length === 0
      ? ((node.quasis as AcornNode[])[0]?.value as { cooked?: string } | undefined)?.cooked
      : undefined;
  return typeof str === "string" ? JSON.stringify(str).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029") : undefined;
}

function collectPatternIdentifiers(pattern: AcornNode | null | undefined, out: AcornNode[]): void {
  if (!pattern) return;
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern);
      break;
    case "AssignmentPattern":
      collectPatternIdentifiers(pattern.left as AcornNode, out);
      break;
    case "RestElement":
      collectPatternIdentifiers(pattern.argument as AcornNode, out);
      break;
    case "ArrayPattern":
      for (const el of (pattern.elements as Array<AcornNode | null>) ?? []) {
        if (el) collectPatternIdentifiers(el, out);
      }
      break;
    case "ObjectPattern":
      for (const prop of (pattern.properties as AcornNode[]) ?? []) {
        if (prop.type === "RestElement") {
          collectPatternIdentifiers(prop.argument as AcornNode, out);
        } else if (prop.type === "Property") {
          collectPatternIdentifiers(prop.value as AcornNode, out);
        }
      }
      break;
  }
}

/**
 * Collects all `var` declarations hoisted to the current async-IIFE cell scope
 * (walking arbitrary nested blocks/loops/try/switch/labels, but stopping at
 * nested function / class static-block boundaries).
 */
function collectHoistedVars(node: AcornNode | null | undefined, out: AcornNode[]): void {
  if (!node || typeof node !== "object") return;
  switch (node.type) {
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "StaticBlock":
      return;
    case "VariableDeclaration":
      if (node.kind === "var") {
        for (const decl of (node.declarations as AcornNode[]) ?? []) {
          collectPatternIdentifiers(decl.id as AcornNode, out);
        }
      }
      return;
    default:
      break;
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && "type" in item) {
          collectHoistedVars(item as AcornNode, out);
        }
      }
    } else if (value && typeof value === "object" && "type" in value) {
      collectHoistedVars(value as AcornNode, out);
    }
  }
}

function getCalleeLeafName(callee: AcornNode | null | undefined): string | null {
  if (!callee) return null;
  if (callee.type === "Identifier") {
    return String(callee.name);
  }
  if (callee.type === "MemberExpression" && callee.computed === false) {
    const prop = callee.property as AcornNode | undefined;
    if (prop?.type === "Identifier") return String(prop.name);
  }
  return null;
}

function inspectTemplateLiteralEscapes(
  node: AcornNode | null | undefined,
  calleeName: string,
  warnings: EscapeLintWarning[],
): void {
  if (!node || typeof node !== "object") return;
  if (calleeName === "modify" && (node.type === "ThrowStatement" || node.type === "TaggedTemplateExpression")) return;
  if (node.type === "TemplateLiteral") {
    const quasis = (node.quasis as AcornNode[]) ?? [];
    for (const quasi of quasis) {
      const value = quasi.value as { raw?: string; cooked?: string | null } | undefined;
      if (value && value.cooked !== undefined && value.raw !== value.cooked) {
        const startLoc = quasi.loc?.start ?? node.loc?.start;
        const userLine = startLoc ? Math.max(1, startLoc.line - 1) : 1;
        const userCol = startLoc ? startLoc.column + 1 : 1;
        warnings.push({
          callee: calleeName,
          line: userLine,
          column: userCol,
          message: `Template literal passed to ${calleeName}() contains backslash escapes (raw !== cooked) at line ${userLine}:${userCol}; consider a postlude raw block (=== raw:NAME ===) to avoid double-escaping.`,
        });
        break;
      }
    }
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && "type" in item) {
          inspectTemplateLiteralEscapes(item as AcornNode, calleeName, warnings);
        }
      }
    } else if (value && typeof value === "object" && "type" in value) {
      inspectTemplateLiteralEscapes(value as AcornNode, calleeName, warnings);
    }
  }
}

function collectEscapeLintWarnings(node: AcornNode | null | undefined, warnings: EscapeLintWarning[]): void {
  if (!node || typeof node !== "object") return;

  if (node.type === "CallExpression") {
    const leaf = getCalleeLeafName(node.callee as AcornNode);
    if (leaf && LINT_TARGET_CALLEES.has(leaf)) {
      for (const arg of (node.arguments as AcornNode[]) ?? []) {
        inspectTemplateLiteralEscapes(arg, leaf, warnings);
      }
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && "type" in item) {
          collectEscapeLintWarnings(item as AcornNode, warnings);
        }
      }
    } else if (value && typeof value === "object" && "type" in value) {
      collectEscapeLintWarnings(value as AcornNode, warnings);
    }
  }
}

/**
 * Analyzes and wraps a single codemode cell using Per-Cell Lexical Scope:
 * - Single-line `"use strict";` wrapper header so user line numbers shift by exactly -1.
 * - Imports prior bindings not redeclared/hoisted in this cell (`const` as `const`, others as `let`).
 * - Stages `globalThis.__cellPublish` to be invoked ONLY by the host after fulfillment or explicit seal.
 * - Rewrites a trailing ExpressionStatement into `return (<expr>);` without adding newlines so `_` captures it.
 */
const TS_BODY_SENTINEL = "__cm_ts_body_start__";
function findOriginalImportExpressionLoc(rawJsSource: string): { line: number; column: number } | null {
  try {
    const it = acorn.tokenizer(rawJsSource, { ecmaVersion: "latest", locations: true });
    let prevLabel = "";
    let prevTok: acorn.Token | null = null;
    for (let tok = it.getToken(); tok.type.label !== "eof"; tok = it.getToken()) {
      if (prevTok && prevTok.type.label === "import" && tok.type.label === "(" && prevLabel !== "." && prevLabel !== "?.") {
        const loc = prevTok.loc?.start;
        if (loc) return { line: loc.line, column: loc.column + 1 };
      }
      prevLabel = prevTok ? prevTok.type.label : "";
      prevTok = tok;
    }
  } catch {
    // Fall back to transpiled coordinates if raw TS cannot be tokenized.
  }
  return null;
}

export function tryStripTypeScriptBody(rawJsSource: string): string | null {
  const bunGlobal = (globalThis as {
    Bun?: {
      Transpiler?: new (opts: {
        loader: "ts";
        deadCodeElimination?: boolean;
        trimUnusedImports?: boolean;
      }) => { transformSync(code: string): string };
    };
  }).Bun;
  if (!bunGlobal || typeof bunGlobal.Transpiler !== "function") return null;
  try {
    const transpiler = new bunGlobal.Transpiler({
      loader: "ts",
      deadCodeElimination: false,
      trimUnusedImports: false,
    });
    // Use an explicit call sentinel before user code so user expressions like `"use strict" as const`
    // are never mistaken for the wrapper's own strict-mode directive.
    const tsProbe = `${PARSE_PREFIX}${TS_BODY_SENTINEL}();\n${rawJsSource}${PARSE_SUFFIX}`;
    const transformed = transpiler.transformSync(tsProbe);
    const parsed = acorn.parse(transformed, {
      ecmaVersion: "latest",
      sourceType: "script",
      locations: false,
    }) as unknown as AcornNode;
    const body = parsed.body as AcornNode[];
    if (body.length !== 1 || body[0]?.type !== "ExpressionStatement") return null;
    const callExpr = body[0]!.expression as AcornNode | undefined;
    if (!callExpr || callExpr.type !== "CallExpression") return null;
    const arrowFn = callExpr.callee as AcornNode | undefined;
    if (!arrowFn || arrowFn.type !== "ArrowFunctionExpression" || !arrowFn.async) return null;
    const block = arrowFn.body as AcornNode | undefined;
    if (!block || block.type !== "BlockStatement") return null;
    const stmts = (block.body as AcornNode[]) ?? [];
    const sentinelIdx = stmts.findIndex(
      (s) =>
        s.type === "ExpressionStatement" &&
        (s.expression as AcornNode | undefined)?.type === "CallExpression" &&
        ((s.expression as AcornNode).callee as AcornNode | undefined)?.type === "Identifier" &&
        ((s.expression as AcornNode).callee as AcornNode).name === TS_BODY_SENTINEL,
    );
    if (sentinelIdx < 0) return null;
    if (sentinelIdx + 1 >= stmts.length) return "";
    const start = stmts[sentinelIdx + 1]!.start;
    const end = stmts[stmts.length - 1]!.end;
    return transformed.slice(start, end);
  } catch {
    return null;
  }
}

export function wrapCellSource(
  rawJsSource: string,
  existingBindings: Record<string, BindingKind> = {},
  opts: WrapCellOptions = {},
): WrapCellResult {
  let jsSource = rawJsSource;
  let probeSource = `${PARSE_PREFIX}${jsSource}${PARSE_SUFFIX}`;
  let tsTranspiledBody: string | undefined;
  let program: AcornNode;
  try {
    program = acorn.parse(probeSource, {
      ecmaVersion: "latest",
      sourceType: "script",
      locations: true,
    }) as unknown as AcornNode;
  } catch (err) {
    const strippedTsBody = tryStripTypeScriptBody(rawJsSource);
    if (strippedTsBody !== null) {
      try {
        const nextProbe = `${PARSE_PREFIX}${strippedTsBody}${PARSE_SUFFIX}`;
        program = acorn.parse(nextProbe, {
          ecmaVersion: "latest",
          sourceType: "script",
          locations: true,
        }) as unknown as AcornNode;
        jsSource = strippedTsBody;
        probeSource = nextProbe;
        tsTranspiledBody = strippedTsBody;
      } catch {
        // Fall through to throw the original Acorn SyntaxError with exact user line/column.
        program = null as unknown as AcornNode;
      }
    } else {
      program = null as unknown as AcornNode;
    }

    if (!program) {
      const syntaxErr = err as Error & { loc?: { line: number; column: number } };
      const userLines = rawJsSource.split(/\r\n|\r|\n|\u2028|\u2029/);
      const rawLine = syntaxErr.loc ? Math.max(1, syntaxErr.loc.line - 1) : 1;
      const rawColumn = syntaxErr.loc ? syntaxErr.loc.column + 1 : 1;
      const clampedToEof = rawLine > userLines.length;
      const line = clampedToEof ? userLines.length : rawLine;
      const column = clampedToEof ? (userLines[userLines.length - 1]?.length ?? 0) + 1 : rawColumn;
      const locSuffix = syntaxErr.loc ? ` (${syntaxErr.loc.line}:${syntaxErr.loc.column})` : "";
      const cleanMessage =
        locSuffix && syntaxErr.message.endsWith(locSuffix)
          ? syntaxErr.message.slice(0, -locSuffix.length)
          : syntaxErr.message;
      const hint = buildTemplateSyntaxHint(userLines, line);
      throw new CellWrapError(`SyntaxError at line ${line}:${column}: ${cleanMessage}`, line, column, hint, true);
    }
  }

  const exprStmt = (program.body as AcornNode[])[0]!;
  const callExpr = exprStmt.expression as AcornNode;
  const arrowFn = callExpr.callee as AcornNode;
  const blockBody = (arrowFn.body as AcornNode).body as AcornNode[];
  // blockBody[0] is the `"use strict";` directive injected in PARSE_PREFIX.
  const userStmts = blockBody.slice(1);

  const declaredMap = new Map<string, DeclaredBinding>();
  const shadowedHostMap = new Map<string, DeclaredBinding>();
  const recordDecl = (ident: AcornNode, kind: BindingKind): void => {
    const name = String(ident.name);
    const line = ident.loc ? Math.max(1, ident.loc.start.line - 1) : 1;
    const column = ident.loc ? ident.loc.start.column + 1 : 1;
    if (name.startsWith("__")) {
      throw new CellWrapError(
        `Cannot declare reserved internal identifier "${name}" at line ${line}:${column} ("__" prefix is reserved by codemode; choose another variable name)`,
        line,
        column,
      );
    }
    if (isReservedHostName(name)) {
      // Allow standard JS lexical shadowing within this cell, but never publish to cross-cell state.
      if (!shadowedHostMap.has(name)) {
        shadowedHostMap.set(name, { name, kind, line, column });
      }
      return;
    }
    if (!declaredMap.has(name)) {
      declaredMap.set(name, { name, kind, line, column });
    }
  };

  // 1. Direct top-level lexical, var, function, and class declarations.
  for (const stmt of userStmts) {
    if (stmt.type === "VariableDeclaration") {
      const kind = stmt.kind as BindingKind;
      const idents: AcornNode[] = [];
      for (const decl of (stmt.declarations as AcornNode[]) ?? []) {
        collectPatternIdentifiers(decl.id as AcornNode, idents);
      }
      for (const ident of idents) {
        recordDecl(ident, kind);
      }
    } else if (stmt.type === "FunctionDeclaration" && stmt.id) {
      recordDecl(stmt.id as AcornNode, "function");
    } else if (stmt.type === "ClassDeclaration" && stmt.id) {
      recordDecl(stmt.id as AcornNode, "class");
    }
  }

  // 2. Hoisted `var` declarations inside nested blocks/loops/try/switch/labels.
  const hoistedVarIdents: AcornNode[] = [];
  for (const stmt of userStmts) {
    if (stmt.type !== "VariableDeclaration") {
      collectHoistedVars(stmt, hoistedVarIdents);
    }
  }
  for (const ident of hoistedVarIdents) {
    recordDecl(ident, "var");
  }

  const declaredBindings = Array.from(declaredMap.values());
  const shadowedHostGlobals = Array.from(shadowedHostMap.values());
  const keepByName = new Map<string, { any: Set<string>; nested: Set<string>; indirect: boolean }>();
  const keepFallbackAny = new Set<string>();
  const keepFallbackNested = new Set<string>();
  const topScopeDecls = new Set<string>([...declaredMap.keys(), ...shadowedHostMap.keys()]);
  const allCellNestedDecls = new Set<string>();

  const collectDirectScopeDecls = (stmts: AcornNode[], into: Set<string>, lexicalOnly = false): void => {
    for (const s of stmts) {
      if (!s || typeof s !== "object") continue;
      if (s.type === "VariableDeclaration" && (!lexicalOnly || s.kind !== "var")) {
        for (const decl of (s.declarations as AcornNode[]) ?? []) {
          const ids: AcornNode[] = [];
          collectPatternIdentifiers(decl.id as AcornNode, ids);
          for (const id of ids) if (typeof id.name === "string") into.add(id.name);
        }
      } else if (
        (s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") &&
        s.id &&
        typeof (s.id as AcornNode).name === "string"
      ) {
        into.add((s.id as AcornNode).name as string);
      }
    }
  };

  const recordKeepCallAt = (callNode: AcornNode, nestedStack: Set<string>[]): void => {
    const nested = new Set<string>();
    for (const s of nestedStack) for (const n of s) nested.add(n);
    const any = new Set<string>(topScopeDecls);
    for (const n of nested) any.add(n);

    const callArgs = (callNode.arguments as AcornNode[] | undefined) ?? [];
    const firstArg = callArgs[0];
    const secondArg = callArgs[1];
    const isDirectFnLiteral =
      secondArg && (secondArg.type === "FunctionExpression" || secondArg.type === "ArrowFunctionExpression");
    if (firstArg && firstArg.type === "Literal" && typeof firstArg.value === "string") {
      let bucket = keepByName.get(firstArg.value);
      if (!bucket) {
        bucket = { any: new Set<string>(), nested: new Set<string>(), indirect: false };
        keepByName.set(firstArg.value, bucket);
      }
      if (!isDirectFnLiteral) bucket.indirect = true;
      for (const n of any) bucket.any.add(n);
      for (const n of nested) bucket.nested.add(n);
    } else {
      for (const n of any) keepFallbackAny.add(n);
      for (const n of nested) keepFallbackNested.add(n);
    }
  };

  const topLevelMutated = new Set<string>();
  let cellHasDirectEval = false;
  let acmRefs = 0;
  let ambiguousGraft = false;
  let graftStmtStart = 0;
  let graftTerminalAt = Infinity;
  let graftUncertainAt = Infinity;
  const graftTerminalMembers = new WeakSet<AcornNode>();
  const markTopWrite = (pat: AcornNode | null | undefined, writeShadowStack: Set<string>[]): void => {
    const ids: AcornNode[] = [];
    collectPatternIdentifiers(pat, ids);
    for (const id of ids) {
      if (typeof id.name !== "string") continue;
      let shadowed = false;
      for (let i = writeShadowStack.length - 1; i >= 0; i--) {
        if (writeShadowStack[i]!.has(id.name)) {
          shadowed = true;
          break;
        }
      }
      if (!shadowed) topLevelMutated.add(id.name);
    }
  };

  const walkForKeepScopes = (
    node: AcornNode | null | undefined,
    nestedStack: Set<string>[],
    writeShadowStack: Set<string>[],
    inFunction: boolean,
    isDirectTopStmt: boolean,
    parent?: AcornNode,
  ): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "ImportExpression") {
      const origLoc = tsTranspiledBody !== undefined ? findOriginalImportExpressionLoc(rawJsSource) : null;
      const loc = node.loc?.start;
      const line = origLoc ? origLoc.line : loc ? Math.max(1, loc.line - 1) : 1;
      const column = origLoc ? origLoc.column : loc ? loc.column + 1 : 1;
      const src = node.source as AcornNode | undefined;
      const spec = src && src.type === "Literal" && typeof src.value === "string" ? JSON.stringify(src.value) : "...";
      throw new CellWrapError(
        `Dynamic import(${spec}) is not supported at line ${line}:${column} (sandboxed QuickJS has no Node/Bun module loader)`,
        line,
        column,
        "Use built-in helpers instead: read/write/edit/modify/trash/grep/find for files, $ for shell/node/bun scripts, or crypto.getRandomValues / $ for hashing.",
      );
    }
    if (opts.acmGraft?.terminalToolNames && !inFunction && node.type === "MemberExpression" &&
        !node.computed && !node.optional && parent?.type === "CallExpression" && parent.callee === node && !parent.optional) {
      const obj = node.object as AcornNode;
      const prop = node.property as AcornNode;
      if (obj.type === "Identifier" && obj.name === "tools" && prop.type === "Identifier" &&
          opts.acmGraft.terminalToolNames.includes(String(prop.name)) &&
          !topScopeDecls.has("tools") && !writeShadowStack.some((scope) => scope.has("tools"))) {
        // Arguments evaluate before this direct call transfers control.
        graftTerminalAt = Math.min(graftTerminalAt, parent.end);
        graftTerminalMembers.add(node);
      }
    }
    if (opts.acmGraft && node.type === "Identifier") {
      const name = String(node.name);
      if (name === "acm" && !(parent?.type === "MemberExpression" && parent.object === node &&
          parent.computed === false && (parent.property as AcornNode).name !== "graft")) acmRefs++;
      // Aliases, alternate entry points, mutable global lookup, and internal name collisions
      // are out of scope. Static tools.<other> accesses (e.g. a pre-graft write) are fine.
      if (name === "keep" || name === "globalThis" || name === "eval" || name === "Function" || name === "acm_graft" || name.startsWith("__")) {
        ambiguousGraft = true;
      } else if (name === "tools" && !(parent?.type === "MemberExpression" && parent.object === node && parent.computed === false)) {
        ambiguousGraft = true;
      } else if (name === "mcp" || name === "exit" || name === "ask" || name === "advisor" || name === "ask_user_question" || name === "new_context") {
        const memberName = parent?.type === "MemberExpression" && parent.property === node && !parent.computed;
        const objectKey = parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand;
        if (name === "mcp") {
          // The host factory's namespaced calls don't dispatch through the barrier adapter.
          // Allow literal reconstruction after the cut, but leave dynamic dependencies to runtime.
          const args = parent?.arguments as AcornNode[] | undefined;
          if (parent?.type === "CallExpression" && parent.callee === node && !parent.optional &&
              args?.length === 1 && args[0]?.type === "Literal" && typeof args[0].value === "string" &&
              !topScopeDecls.has(name) && !writeShadowStack.some((scope) => scope.has(name))) {
            graftUncertainAt = Math.min(graftUncertainAt, graftStmtStart);
          } else if (!memberName && !objectKey) {
            ambiguousGraft = true;
          }
        } else if (!objectKey && (!memberName || ((parent.object as AcornNode).name === "tools" && !graftTerminalMembers.has(parent)))) {
          // Direct call arguments evaluate before control transfers. For an indirect or
          // possibly shadowed control, stop at the statement. keep.save() is covered above.
          const terminalAt = parent?.type === "CallExpression" && parent.callee === node &&
              !parent.optional && !topScopeDecls.has(name) && !writeShadowStack.some((scope) => scope.has(name))
            ? parent.end : graftStmtStart;
          graftTerminalAt = Math.min(graftTerminalAt, terminalAt);
        }
      }
    }
    if (
      node.type === "CallExpression" &&
      node.callee &&
      (node.callee as AcornNode).type === "Identifier"
    ) {
      const calleeName = (node.callee as AcornNode).name;
      if (calleeName === "keep") {
        recordKeepCallAt(node, nestedStack);
      } else if (calleeName === "eval") {
        cellHasDirectEval = true;
      }
    }

    // Track writes to top-level bindings (including nested block `var` initializers/loops)
    // while ignoring writes to shadowed inner-scope bindings.
    if (node.type === "AssignmentExpression") {
      markTopWrite(node.left as AcornNode, writeShadowStack);
    } else if (node.type === "UpdateExpression") {
      markTopWrite(node.argument as AcornNode, writeShadowStack);
    } else if (node.type === "VariableDeclaration" && node.kind === "var" && !inFunction && !isDirectTopStmt) {
      for (const decl of (node.declarations as AcornNode[]) ?? []) {
        if (decl.init) markTopWrite(decl.id as AcornNode, writeShadowStack);
      }
    }

    let pushed: Set<string> | null = null;
    let pushedWrite: Set<string> | null = null;
    let nextInFunction = inFunction;
    if (node.type === "BlockStatement") {
      pushed = new Set<string>();
      collectDirectScopeDecls((node.body as AcornNode[]) ?? [], pushed);
      pushedWrite = new Set<string>();
      collectDirectScopeDecls((node.body as AcornNode[]) ?? [], pushedWrite, true);
    } else if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      nextInFunction = true;
      pushed = new Set<string>();
      pushedWrite = new Set<string>();
      if (node.id && typeof (node.id as AcornNode).name === "string") {
        const fnName = (node.id as AcornNode).name as string;
        pushed.add(fnName);
        if (node.type === "FunctionExpression") pushedWrite.add(fnName);
      }
      for (const p of (node.params as AcornNode[]) ?? []) {
        const ids: AcornNode[] = [];
        collectPatternIdentifiers(p, ids);
        for (const id of ids) {
          if (typeof id.name === "string") {
            pushed.add(id.name);
            pushedWrite.add(id.name);
          }
        }
      }
      if (node.body && (node.body as AcornNode).type === "BlockStatement") {
        const bodyStmts = ((node.body as AcornNode).body as AcornNode[]) ?? [];
        collectDirectScopeDecls(bodyStmts, pushed);
        collectDirectScopeDecls(bodyStmts, pushedWrite);
        const fnHoisted: AcornNode[] = [];
        for (const bs of bodyStmts) if (bs.type !== "VariableDeclaration") collectHoistedVars(bs, fnHoisted);
        for (const h of fnHoisted) if (typeof h.name === "string") pushedWrite.add(h.name);
      }
    } else if (node.type === "CatchClause") {
      pushed = new Set<string>();
      pushedWrite = new Set<string>();
      if (node.param) {
        const ids: AcornNode[] = [];
        collectPatternIdentifiers(node.param as AcornNode, ids);
        for (const id of ids) {
          if (typeof id.name === "string") {
            pushed.add(id.name);
            pushedWrite.add(id.name);
          }
        }
      }
    } else if (
      node.type === "ForStatement" ||
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      pushed = new Set<string>();
      pushedWrite = new Set<string>();
      const initNode = (node.init ?? node.left) as AcornNode | undefined;
      if (initNode && initNode.type === "VariableDeclaration") {
        collectDirectScopeDecls([initNode], pushed);
        if (initNode.kind !== "var") collectDirectScopeDecls([initNode], pushedWrite, true);
      }
      if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
        const left = node.left as AcornNode | undefined;
        if (left?.type === "VariableDeclaration") {
          if (left.kind === "var" && !inFunction) {
            for (const d of (left.declarations as AcornNode[]) ?? []) markTopWrite(d.id as AcornNode, writeShadowStack);
          }
        } else if (left) {
          markTopWrite(left, writeShadowStack);
        }
      }
    } else if (node.type === "SwitchStatement") {
      walkForKeepScopes(node.discriminant as AcornNode, nestedStack, writeShadowStack, nextInFunction, false);
      const swWrite = new Set<string>();
      for (const c of (node.cases as AcornNode[]) ?? []) {
        collectDirectScopeDecls((c.consequent as AcornNode[]) ?? [], swWrite, true);
      }
      writeShadowStack.push(swWrite);
      try {
        for (const c of (node.cases as AcornNode[]) ?? []) {
          walkForKeepScopes(c, nestedStack, writeShadowStack, nextInFunction, false);
        }
      } finally {
        writeShadowStack.pop();
      }
      return;
    } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      if (node.id && typeof (node.id as AcornNode).name === "string") {
        pushedWrite = new Set<string>([String((node.id as AcornNode).name)]);
      }
    } else if (node.type === "StaticBlock") {
      nextInFunction = true;
      pushedWrite = new Set<string>();
      collectDirectScopeDecls((node.body as AcornNode[]) ?? [], pushedWrite);
    }

    if (pushed) {
      for (const n of pushed) allCellNestedDecls.add(n);
      nestedStack.push(pushed);
    }
    if (pushedWrite) writeShadowStack.push(pushedWrite);
    try {
      for (const [k, v] of Object.entries(node)) {
        if (k === "loc" || k === "start" || k === "end") continue;
        if (Array.isArray(v)) {
          for (const item of v) {
            if (item && typeof item === "object" && "type" in item) {
              walkForKeepScopes(item as AcornNode, nestedStack, writeShadowStack, nextInFunction, false, node);
            }
          }
        } else if (v && typeof v === "object" && "type" in v) {
          walkForKeepScopes(v as AcornNode, nestedStack, writeShadowStack, nextInFunction, false, node);
        }
      }
    } finally {
      if (pushed) nestedStack.pop();
      if (pushedWrite) writeShadowStack.pop();
    }
  };
  for (const stmt of userStmts) {
    graftStmtStart = stmt.start;
    walkForKeepScopes(stmt, [], [], false, true);
  }

  const allNestedSorted = Array.from(allCellNestedDecls).sort();
  const keepCallShadows = {
    byName: Object.fromEntries(
      Array.from(keepByName.entries()).map(([k, v]) => [
        k,
        {
          any: Array.from(v.indirect ? new Set([...v.any, ...allCellNestedDecls]) : v.any).sort(),
          nested: Array.from(v.indirect ? new Set([...v.nested, ...allCellNestedDecls]) : v.nested).sort(),
        },
      ]),
    ),
    fallback: {
      any: Array.from(new Set([...keepFallbackAny, ...topScopeDecls, ...allCellNestedDecls])).sort(),
      nested: Array.from(new Set([...keepFallbackNested, ...allNestedSorted])).sort(),
    },
  };
  const skipImport = new Set(declaredMap.keys());

  // 3. Advisory escape lint on edit/write/modify template literals (deduplicated per callee).
  const rawLintWarnings: EscapeLintWarning[] = [];
  for (const stmt of userStmts) {
    collectEscapeLintWarnings(stmt, rawLintWarnings);
  }
  const lintWarningsByCallee = new Map<string, { first: EscapeLintWarning; count: number }>();
  for (const w of rawLintWarnings) {
    const existing = lintWarningsByCallee.get(w.callee);
    if (existing) {
      existing.count += 1;
    } else {
      lintWarningsByCallee.set(w.callee, { first: w, count: 1 });
    }
  }
  const lintWarnings: EscapeLintWarning[] = [];
  for (const { first, count } of lintWarningsByCallee.values()) {
    lintWarnings.push(
      count === 1
        ? first
        : {
            ...first,
            message: `Template literal passed to ${first.callee}() contains backslash escapes (raw !== cooked) at line ${first.line}:${first.column} (${count} occurrences in this cell); consider a postlude raw block (=== raw:NAME ===) to avoid double-escaping.`,
          },
    );
  }

  // 4. Body rewrites (per-cell barrier-clearable scope + tail ExpressionStatement + exact offset map).
  const barrierAware = opts.barrierAware === true;
  const isClearableName = (name: string): boolean =>
    !isReservedHostName(name) &&
    !JS_BUILTIN_GLOBALS.has(name) &&
    !(opts.protectedGlobalNames?.has(name));

  const nestedHoistedVarNames = new Set(hoistedVarIdents.map((id) => String(id.name)));
  const importedEntries = Object.entries(existingBindings)
    .filter(([name]) => !skipImport.has(name) && !isReservedHostName(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const clearableImports = barrierAware
    ? importedEntries.filter(([name]) => isClearableName(name))
    : [];
  const lexicalImports = barrierAware
    ? importedEntries.filter(([name]) => !isClearableName(name))
    : importedEntries;

  const rewrittenDeclNames = new Set<string>();
  const scopedDeclInfo = new Map<string, { kind: BindingKind; tdz: boolean }>();
  const rewrittenVarStmts = new Set<AcornNode>();
  const rewrittenFnStmts: AcornNode[] = [];
  const rewrittenFnStmtIndex = new Map<AcornNode, number>();
  const rewrittenClassStmts = new Set<AcornNode>();

  const hoistedScopedVarNames = new Set<string>();
  if (barrierAware) {
    for (const stmt of userStmts) {
      const stmtStart = stmt.start - PARSE_PREFIX.length;
      if (stmtStart < 0 || stmtStart > jsSource.length) continue;

      if (stmt.type === "VariableDeclaration") {
        const kind = stmt.kind as BindingKind;
        const decls = (stmt.declarations as AcornNode[]) ?? [];
        const allIds: AcornNode[] = [];
        for (const decl of decls) collectPatternIdentifiers(decl.id as AcornNode, allIds);
        const allNames = allIds.map((id) => String(id.name));
        const clearableNames = allNames.filter(isClearableName);
        if (clearableNames.length > 0) {
          rewrittenVarStmts.add(stmt);
          for (const n of clearableNames) {
            rewrittenDeclNames.add(n);
            if (!scopedDeclInfo.has(n)) {
              scopedDeclInfo.set(n, { kind, tdz: kind !== "var" });
            }
          }
        }
      } else if (stmt.type === "FunctionDeclaration" && stmt.id) {
        const name = String((stmt.id as AcornNode).name);
        if (isClearableName(name)) {
          rewrittenFnStmtIndex.set(stmt, rewrittenFnStmts.length);
          rewrittenFnStmts.push(stmt);
          rewrittenDeclNames.add(name);
          scopedDeclInfo.set(name, { kind: "function", tdz: false });
        }
      } else if (stmt.type === "ClassDeclaration" && stmt.id) {
        const name = String((stmt.id as AcornNode).name);
        if (isClearableName(name)) {
          rewrittenClassStmts.add(stmt);
          rewrittenDeclNames.add(name);
          if (!scopedDeclInfo.has(name)) {
            scopedDeclInfo.set(name, { kind: "class", tdz: true });
          }
        }
      }
    }
    for (const name of nestedHoistedVarNames) {
      if (!isClearableName(name)) continue;
      const existing = scopedDeclInfo.get(name);
      if (existing && existing.kind !== "var" && existing.kind !== "function") continue;
      hoistedScopedVarNames.add(name);
      rewrittenDeclNames.add(name);
      if (!existing) {
        scopedDeclInfo.set(name, { kind: "var", tdz: false });
      }
    }
  }

  const scopedNames = new Set<string>([
    ...clearableImports.map(([name]) => name),
    ...rewrittenDeclNames,
  ]);

  let graftCross: AcornNode | undefined;
  let postGraftEnd = -1;
  let possibleKeptNames: () => ReadonlySet<string> | undefined = () => undefined;
  const graftConsts = new Map<string, AcornNode | null>();
  if (barrierAware && opts.acmGraft && opts.protectedGlobalNames?.has("acm") && acmRefs === 1 &&
      !ambiguousGraft && !topScopeDecls.has("acm") && !Object.hasOwn(existingBindings, "acm")) {
    const { positionalArgs, getPossibleKeptNames } = opts.acmGraft;
    for (const [i, stmt] of userStmts.entries()) {
      if (stmt.end > Math.min(graftTerminalAt, graftUncertainAt) || !isLinearGraftStmt(stmt)) break;
      const decls = stmt.type === "VariableDeclaration" ? stmt.declarations as AcornNode[] : [];
      const expr = stmt.type === "ExpressionStatement" ? stmt.expression as AcornNode
        : decls.length === 1 && (decls[0]!.id as AcornNode).type === "Identifier" ? decls[0]!.init as AcornNode
        : undefined;
      const call = expr?.type === "AwaitExpression" ? expr.argument as AcornNode : undefined;
      const callee = call?.type === "CallExpression" && !call.optional ? call.callee as AcornNode : undefined;
      const obj = callee?.type === "MemberExpression" ? callee.object as AcornNode : undefined;
      const prop = callee?.type === "MemberExpression" ? callee.property as AcornNode : undefined;
      if (call && callee?.computed === false && !callee.optional && obj?.type === "Identifier" && obj.name === "acm" && prop?.type === "Identifier" && prop.name === "graft") {
        const target = clearingGraftTarget(call, positionalArgs);
        if (target && graftConsts.size > 0) {
          graftCross = stmt;
          possibleKeptNames = target.type === "Literal" && target.value === "root" ? () => new Set() : getPossibleKeptNames;
          for (let j = i + 1; j < userStmts.length; j++) {
            const next = userStmts[j]!;
            const ends = next.type === "ReturnStatement" || next.type === "ThrowStatement";
            if (next.start >= graftTerminalAt || (!ends && !isLinearGraftStmt(next))) break;
            postGraftEnd = Math.min(next.end, graftTerminalAt);
            if (ends || postGraftEnd === graftTerminalAt) break;
          }
        }
        break;
      }
      if (stmt.kind === "const") {
        for (const decl of decls) {
          const id = decl.id as AcornNode;
          const ids: AcornNode[] = [];
          collectPatternIdentifiers(id, ids);
          for (const ident of ids) {
            const name = String(ident.name);
            if (rewrittenDeclNames.has(name)) graftConsts.set(name, id.type === "Identifier" ? decl.init as AcornNode : null);
          }
        }
      }
    }
  }
  const graftAliases = new Map<string, { alias: string; source: string }>();
  const lostGraftReads = new Map<string, AcornNode>();
  let graftKeepNames: ReadonlySet<string> | undefined;
  let checkedGraftKeepNames = false;

  type PatchReplace = { start: number; end: number; text: string; anchor: number };
  type PatchInsert = { text: string; anchor: number };
  const makePatchSet = () => {
    const replaces: PatchReplace[] = [];
    const befores = new Map<number, PatchInsert[]>();
    const afters = new Map<number, PatchInsert[]>();
    const pushBefore = (pos: number, text: string, anchor = pos, prepend = false) => {
      let arr = befores.get(pos);
      if (!arr) { arr = []; befores.set(pos, arr); }
      if (prepend) arr.unshift({ text, anchor });
      else arr.push({ text, anchor });
    };
    const pushAfter = (pos: number, text: string, anchor = pos, appendOuter = false) => {
      let arr = afters.get(pos);
      if (!arr) { arr = []; afters.set(pos, arr); }
      if (appendOuter) arr.push({ text, anchor });
      else arr.unshift({ text, anchor });
    };
    const addReplace = (start: number, end: number, text: string, anchor = start) => {
      replaces.push({ start, end, text, anchor });
    };
    const renderRange = (
      rangeStart: number,
      rangeEnd: number,
      baseGenOffset: number,
      segmentsOut: SourceSegment[],
    ): string => {
      const sortedReps = replaces
        .filter((r) => r.start >= rangeStart && r.end <= rangeEnd)
        .sort((a, b) => a.start - b.start || a.end - b.end);
      const repByStart = new Map<number, PatchReplace>();
      for (const r of sortedReps) repByStart.set(r.start, r);
      const stopSet = new Set<number>();
      for (const r of sortedReps) stopSet.add(r.start);
      for (const p of befores.keys()) if (p >= rangeStart && p <= rangeEnd) stopSet.add(p);
      for (const p of afters.keys()) if (p >= rangeStart && p <= rangeEnd) stopSet.add(p);
      const stops = Array.from(stopSet).sort((a, b) => a - b);

      let out = "";
      let genPos = baseGenOffset;
      let cursor = rangeStart;
      const emitCopy = (from: number, to: number) => {
        if (to <= from) return;
        const slice = jsSource.slice(from, to);
        segmentsOut.push({ genStart: genPos, genEnd: genPos + slice.length, origStart: from, origEnd: to });
        out += slice;
        genPos += slice.length;
      };
      const emitSynth = (text: string, anchor: number) => {
        if (!text) return;
        segmentsOut.push({ genStart: genPos, genEnd: genPos + text.length, origStart: anchor, origEnd: anchor });
        out += text;
        genPos += text.length;
      };

      for (const pos of stops) {
        if (pos < cursor) continue;
        emitCopy(cursor, pos);
        cursor = pos;
        const af = afters.get(pos);
        if (af) {
          for (const ins of af) emitSynth(ins.text, ins.anchor);
        }
        if (pos === rangeEnd) break;
        const bf = befores.get(pos);
        if (bf) {
          for (const ins of bf) emitSynth(ins.text, ins.anchor);
        }
        const rep = repByStart.get(pos);
        if (rep) {
          emitSynth(rep.text, rep.anchor);
          cursor = rep.end;
        }
      }
      if (cursor < rangeEnd) {
        emitCopy(cursor, rangeEnd);
        const afEnd = afters.get(rangeEnd);
        if (afEnd && !stopSet.has(rangeEnd)) {
          for (const ins of afEnd) emitSynth(ins.text, ins.anchor);
        }
      }
      return out;
    };
    return { pushBefore, pushAfter, addReplace, renderRange };
  };

  // Static resolver for unambiguous non-reassigned function bindings passed to keep(name, ident)
  // so cell-wrapper's __cm_s rewrites inside the binding do not taint purity validation (CM-059).
  const keepBindingRawSources = new Map<AcornNode, string>();
  const mutatedNames = new Set<string>();
  {
    const markPatternMutated = (pat: AcornNode | null | undefined) => {
      const ids: AcornNode[] = [];
      collectPatternIdentifiers(pat, ids);
      for (const id of ids) if (typeof id.name === "string") mutatedNames.add(id.name);
    };
    const scanMutations = (node: AcornNode | null | undefined): void => {
      if (!node || typeof node !== "object") return;
      if (node.type === "AssignmentExpression") {
        markPatternMutated(node.left as AcornNode);
      } else if (node.type === "UpdateExpression") {
        markPatternMutated(node.argument as AcornNode);
      } else if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
        const left = node.left as AcornNode | undefined;
        if (left && left.type !== "VariableDeclaration") markPatternMutated(left);
      }
      for (const [k, v] of Object.entries(node)) {
        if (k === "loc" || k === "start" || k === "end") continue;
        if (Array.isArray(v)) {
          for (const item of v) if (item && typeof item === "object" && "type" in item) scanMutations(item as AcornNode);
        } else if (v && typeof v === "object" && "type" in v) {
          scanMutations(v as AcornNode);
        }
      }
    };
    for (const stmt of userStmts) scanMutations(stmt);

    type StaticKeepBinding =
      | { kind: "fn"; rawSource: string }
      | { kind: "alias"; target: string; scopeIdx: number }
      | { kind: "other" };

    const addBinding = (map: Map<string, StaticKeepBinding>, name: string, binding: StaticKeepBinding) => {
      if (map.has(name) || mutatedNames.has(name)) {
        map.set(name, { kind: "other" });
      } else {
        map.set(name, binding);
      }
    };

    const populateStmtListScope = (stmts: AcornNode[], map: Map<string, StaticKeepBinding>, scopeIdx: number) => {
      for (const stmt of stmts) {
        if (stmt.type === "FunctionDeclaration") {
          const id = stmt.id as AcornNode | null | undefined;
          if (id && typeof id.name === "string") {
            const s = stmt.start - PARSE_PREFIX.length;
            const e = Math.min(jsSource.length, stmt.end - PARSE_PREFIX.length);
            addBinding(map, id.name, s >= 0 && e > s ? { kind: "fn", rawSource: jsSource.slice(s, e) } : { kind: "other" });
          }
        } else if (stmt.type === "ClassDeclaration") {
          const id = stmt.id as AcornNode | null | undefined;
          if (id && typeof id.name === "string") addBinding(map, id.name, { kind: "other" });
        } else if (stmt.type === "VariableDeclaration") {
          for (const decl of (stmt.declarations as AcornNode[]) ?? []) {
            const id = decl.id as AcornNode | undefined;
            if (id && id.type === "Identifier" && typeof id.name === "string") {
              const init = decl.init as AcornNode | null | undefined;
              if (init && (init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression")) {
                const s = init.start - PARSE_PREFIX.length;
                const e = Math.min(jsSource.length, init.end - PARSE_PREFIX.length);
                addBinding(map, id.name, s >= 0 && e > s ? { kind: "fn", rawSource: jsSource.slice(s, e) } : { kind: "other" });
              } else if (stmt.kind === "const" && init && init.type === "Identifier" && typeof init.name === "string") {
                addBinding(map, id.name, { kind: "alias", target: init.name, scopeIdx });
              } else {
                addBinding(map, id.name, { kind: "other" });
              }
            } else {
              const ids: AcornNode[] = [];
              collectPatternIdentifiers(id, ids);
              for (const pid of ids) if (typeof pid.name === "string") addBinding(map, pid.name, { kind: "other" });
            }
          }
        }
      }
    };

    const resolveStaticFn = (
      name: string,
      scopes: Array<Map<string, StaticKeepBinding>>,
      startIdx = scopes.length - 1,
      visited = new Set<string>(),
    ): string | undefined => {
      if (visited.has(name)) return undefined;
      visited.add(name);
      for (let i = startIdx; i >= 0; i--) {
        const entry = scopes[i]!.get(name);
        if (!entry) continue;
        if (entry.kind === "fn") return entry.rawSource;
        if (entry.kind === "alias") return resolveStaticFn(entry.target, scopes, entry.scopeIdx, visited);
        return undefined;
      }
      return undefined;
    };

    const isNameBound = (name: string, scopes: Array<Map<string, StaticKeepBinding>>): boolean =>
      scopes.some((m) => m.has(name));

    const walkForKeepBindings = (node: AcornNode | null | undefined, scopes: Array<Map<string, StaticKeepBinding>>): void => {
      if (!node || typeof node !== "object") return;
      if (node.type === "CallExpression") {
        const callee = node.callee as AcornNode | undefined;
        const callArgs = (node.arguments as AcornNode[]) ?? [];
        if (
          callee?.type === "Identifier" &&
          callee.name === "keep" &&
          !isNameBound("keep", scopes) &&
          callArgs.length >= 2 &&
          callArgs[1]?.type === "Identifier"
        ) {
          const raw = resolveStaticFn(String(callArgs[1].name), scopes);
          if (raw !== undefined) keepBindingRawSources.set(node, raw);
        }
      }
      if (node.type === "SwitchStatement") {
        walkForKeepBindings(node.discriminant as AcornNode, scopes);
        const map = new Map<string, StaticKeepBinding>();
        const idx = scopes.length;
        const cases = (node.cases as AcornNode[]) ?? [];
        const caseStmts: AcornNode[] = [];
        for (const c of cases) {
          for (const s of (c.consequent as AcornNode[]) ?? []) caseStmts.push(s);
        }
        populateStmtListScope(caseStmts, map, idx);
        scopes.push(map);
        try {
          for (const c of cases) {
            if (c.test) walkForKeepBindings(c.test as AcornNode, scopes);
            for (const s of (c.consequent as AcornNode[]) ?? []) walkForKeepBindings(s, scopes);
          }
        } finally {
          scopes.pop();
        }
        return;
      }
      let pushed = false;
      if (node.type === "BlockStatement") {
        const map = new Map<string, StaticKeepBinding>();
        const idx = scopes.length;
        populateStmtListScope((node.body as AcornNode[]) ?? [], map, idx);
        scopes.push(map);
        pushed = true;
      } else if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        const map = new Map<string, StaticKeepBinding>();
        if (node.id && typeof (node.id as AcornNode).name === "string") {
          map.set(String((node.id as AcornNode).name), { kind: "other" });
        }
        for (const p of (node.params as AcornNode[]) ?? []) {
          const ids: AcornNode[] = [];
          collectPatternIdentifiers(p, ids);
          for (const id of ids) if (typeof id.name === "string") map.set(id.name, { kind: "other" });
        }
        scopes.push(map);
        pushed = true;
      } else if (node.type === "CatchClause") {
        const map = new Map<string, StaticKeepBinding>();
        const ids: AcornNode[] = [];
        collectPatternIdentifiers(node.param as AcornNode | undefined, ids);
        for (const id of ids) if (typeof id.name === "string") map.set(id.name, { kind: "other" });
        scopes.push(map);
        pushed = true;
      } else if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
        const map = new Map<string, StaticKeepBinding>();
        const initNode = (node.init ?? node.left) as AcornNode | undefined;
        if (initNode?.type === "VariableDeclaration") {
          populateStmtListScope([initNode], map, scopes.length);
        }
        scopes.push(map);
        pushed = true;
      }
      try {
        for (const [k, v] of Object.entries(node)) {
          if (k === "loc" || k === "start" || k === "end") continue;
          if (Array.isArray(v)) {
            for (const item of v) if (item && typeof item === "object" && "type" in item) walkForKeepBindings(item as AcornNode, scopes);
          } else if (v && typeof v === "object" && "type" in v) {
            walkForKeepBindings(v as AcornNode, scopes);
          }
        }
      } finally {
        if (pushed) scopes.pop();
      }
    };

    const topMap = new Map<string, StaticKeepBinding>();
    populateStmtListScope(userStmts, topMap, 0);
    const scopes = [topMap];
    for (const stmt of userStmts) walkForKeepBindings(stmt, scopes);
  }

  const bodyPatches = makePatchSet();
  const hoistedPatches = makePatchSet();
  const hoistedLocalVarNames = new Set<string>();

  const collectLexicalDecls = (stmts: AcornNode[], into: Set<string>): void => collectDirectScopeDecls(stmts, into, true);

  const rewriteScopeRefs = (
    patches: ReturnType<typeof makePatchSet>,
    rootNode: AcornNode,
    initialShadowed: Set<string>[] = [],
  ): void => {
    if (scopedNames.size === 0) return;
    const isScopedRef = (name: string, stack: Set<string>[]): boolean => {
      if (!scopedNames.has(name)) return false;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.has(name)) return false;
      }
      return true;
    };

    const walkDeclPattern = (pat: AcornNode | null | undefined, stack: Set<string>[]): void => {
      if (!pat || typeof pat !== "object") return;
      switch (pat.type) {
        case "Identifier":
          return;
        case "ArrayPattern":
          for (const el of (pat.elements as Array<AcornNode | null>) ?? []) {
            if (el) walkDeclPattern(el, stack);
          }
          return;
        case "RestElement":
          walkDeclPattern(pat.argument as AcornNode, stack);
          return;
        case "AssignmentPattern":
          walkDeclPattern(pat.left as AcornNode, stack);
          walkUncertainExpr(pat.right as AcornNode, stack);
          return;
        case "ObjectPattern":
          for (const prop of (pat.properties as AcornNode[]) ?? []) {
            if (prop.type === "RestElement") {
              walkDeclPattern(prop.argument as AcornNode, stack);
            } else {
              if (prop.computed) walkUncertainExpr(prop.key as AcornNode, stack);
              walkDeclPattern(prop.value as AcornNode, stack);
            }
          }
          return;
      }
    };

    const walkTargetPattern = (pat: AcornNode | null | undefined, stack: Set<string>[]): void => {
      if (!pat || typeof pat !== "object") return;
      switch (pat.type) {
        case "Identifier": {
          const name = String(pat.name);
          if (isScopedRef(name, stack)) {
            const s = pat.start - PARSE_PREFIX.length;
            const e = pat.end - PARSE_PREFIX.length;
            patches.addReplace(s, e, `__cm_s.${name}`, s);
          }
          return;
        }
        case "MemberExpression":
          walkExpr(pat, stack);
          return;
        case "ArrayPattern":
          for (const el of (pat.elements as Array<AcornNode | null>) ?? []) {
            if (el) walkTargetPattern(el, stack);
          }
          return;
        case "RestElement":
          walkTargetPattern(pat.argument as AcornNode, stack);
          return;
        case "AssignmentPattern":
          walkTargetPattern(pat.left as AcornNode, stack);
          walkExpr(pat.right as AcornNode, stack);
          return;
        case "ObjectPattern":
          for (const prop of (pat.properties as AcornNode[]) ?? []) {
            if (prop.type === "RestElement") {
              walkTargetPattern(prop.argument as AcornNode, stack);
            } else {
              if (prop.computed) walkExpr(prop.key as AcornNode, stack);
              if (prop.shorthand) {
                const keyNode = prop.key as AcornNode;
                const valNode = prop.value as AcornNode;
                const name = String(keyNode.name);
                if (valNode.type === "AssignmentPattern") {
                  walkExpr(valNode.right as AcornNode, stack);
                }
                if (isScopedRef(name, stack)) {
                  const keyEnd = keyNode.end - PARSE_PREFIX.length;
                  patches.pushAfter(keyEnd, `:__cm_s.${name}`, keyNode.start - PARSE_PREFIX.length);
                }
              } else {
                walkTargetPattern(prop.value as AcornNode, stack);
              }
            }
          }
          return;
      }
    };

    let fnDepth = 0;
    let suppressGraftRead = false;
    const walkUncertainExpr = (node: AcornNode, stack: Set<string>[]): void => {
      const prev = suppressGraftRead;
      suppressGraftRead = true;
      walkExpr(node, stack);
      suppressGraftRead = prev;
    };
    const graftRead = (node: AcornNode): string | undefined => {
      if (!graftCross || node.start < graftCross.end || node.end > postGraftEnd || fnDepth !== 0 || suppressGraftRead) return;
      const name = String(node.name);
      const init = graftConsts.get(name);
      if (init === undefined || topLevelMutated.has(name)) return;
      if (!checkedGraftKeepNames) {
        graftKeepNames = possibleKeptNames();
        checkedGraftKeepNames = true;
      }
      if (!graftKeepNames || graftKeepNames.has(name)) return;
      const ref = (alias: string) => `(__cm_c.t(${JSON.stringify(name)})==="undefined"?${alias}:__cm_s.${name})`;
      const alias = graftAliases.get(name);
      if (alias) return ref(alias.alias);
      if (lostGraftReads.has(name)) return;
      const source = graftPrimitiveSource(init ?? undefined);
      if (source === undefined) {
        if (node.start < graftUncertainAt) lostGraftReads.set(name, node);
        return;
      }
      const newAlias = `__cm_graft_${graftAliases.size}`;
      graftAliases.set(name, { alias: newAlias, source });
      // These primitive initializers cannot produce undefined. If the slot was preserved
      // or rebound to a keep, use it rather than the fallback literal.
      return ref(newAlias);
    };

    const walkFunction = (fn: AcornNode, stack: Set<string>[], includeId: boolean): void => {
      const paramScope = new Set<string>();
      if (includeId && fn.id && typeof (fn.id as AcornNode).name === "string") {
        paramScope.add((fn.id as AcornNode).name as string);
      }
      fnDepth++;
      stack.push(paramScope);
      try {
        const params = (fn.params as AcornNode[]) ?? [];
        for (const p of params) {
          const ids: AcornNode[] = [];
          collectPatternIdentifiers(p, ids);
          for (const id of ids) if (typeof id.name === "string") paramScope.add(id.name);
        }
        for (const p of params) {
          walkDeclPattern(p, stack);
        }
        const body = fn.body as AcornNode;
        if (body.type === "BlockStatement") {
          const bodyScope = new Set<string>();
          const stmts = (body.body as AcornNode[]) ?? [];
          collectLexicalDecls(stmts, bodyScope);
          const varIds: AcornNode[] = [];
          for (const s of stmts) collectHoistedVars(s, varIds);
          for (const id of varIds) if (typeof id.name === "string") bodyScope.add(id.name);
          stack.push(bodyScope);
          try {
            for (const s of stmts) walkStmt(s, stack);
          } finally {
            stack.pop();
          }
        } else {
          walkExpr(body, stack);
        }
      } finally {
        stack.pop();
        fnDepth--;
      }
    };

    const walkClass = (cls: AcornNode, stack: Set<string>[]): void => {
      if (cls.superClass) walkExpr(cls.superClass as AcornNode, stack);
      const classScope = new Set<string>();
      if (cls.id && typeof (cls.id as AcornNode).name === "string") {
        classScope.add((cls.id as AcornNode).name as string);
      }
      stack.push(classScope);
      try {
        const body = cls.body as AcornNode;
        for (const el of (body.body as AcornNode[]) ?? []) {
          if (el.type === "StaticBlock") {
            const sbScope = new Set<string>();
            const stmts = (el.body as AcornNode[]) ?? [];
            collectLexicalDecls(stmts, sbScope);
            const varIds: AcornNode[] = [];
            for (const s of stmts) collectHoistedVars(s, varIds);
            for (const id of varIds) if (typeof id.name === "string") sbScope.add(id.name);
            fnDepth++;
            stack.push(sbScope);
            try {
              for (const s of stmts) walkStmt(s, stack);
            } finally {
              stack.pop();
              fnDepth--;
            }
          } else {
            if (el.computed) walkExpr(el.key as AcornNode, stack);
            if (el.value) walkExpr(el.value as AcornNode, stack);
          }
        }
      } finally {
        stack.pop();
      }
    };

    const walkExpr = (node: AcornNode | null | undefined, stack: Set<string>[]): void => {
      if (!node || typeof node !== "object") return;
      switch (node.type) {
        case "Identifier": {
          const name = String(node.name);
          if (isScopedRef(name, stack)) {
            const s = node.start - PARSE_PREFIX.length;
            const e = node.end - PARSE_PREFIX.length;
            patches.addReplace(s, e, graftRead(node) ?? `__cm_s.${name}`, s);
          }
          return;
        }
        case "Literal":
        case "ThisExpression":
        case "Super":
        case "MetaProperty":
        case "PrivateIdentifier":
          return;
        case "UnaryExpression": {
          const arg = node.argument as AcornNode;
          if (node.operator === "typeof" && arg.type === "Identifier" && isScopedRef(String(arg.name), stack)) {
            const s = node.start - PARSE_PREFIX.length;
            const e = node.end - PARSE_PREFIX.length;
            patches.addReplace(s, e, `__cm_c.t(${JSON.stringify(String(arg.name))})`, s);
            return;
          }
          if (node.operator === "typeof" || node.operator === "delete") walkUncertainExpr(arg, stack);
          else walkExpr(arg, stack);
          return;
        }
        case "UpdateExpression":
          walkUncertainExpr(node.argument as AcornNode, stack);
          return;
        case "BinaryExpression":
          walkExpr(node.left as AcornNode, stack);
          walkExpr(node.right as AcornNode, stack);
          return;
        case "LogicalExpression":
          walkUncertainExpr(node.left as AcornNode, stack);
          walkUncertainExpr(node.right as AcornNode, stack);
          return;
        case "AssignmentExpression": {
          const prev = suppressGraftRead;
          suppressGraftRead = true;
          const left = node.left as AcornNode;
          const right = node.right as AcornNode;
          walkTargetPattern(left, stack);
          // The configured terminal won't return to assign the value, but its arguments
          // still evaluate. Reuse the recognized call without changing target handling.
          const call = right.type === "AwaitExpression" ? right.argument as AcornNode : right;
          if (node.operator === "=" && left.type === "Identifier" && call.type === "CallExpression" &&
              graftTerminalMembers.has(call.callee as AcornNode) && rootNode.type === "ExpressionStatement" &&
              rootNode.expression === node && userStmts.includes(rootNode)) {
            suppressGraftRead = prev;
          }
          walkExpr(right, stack);
          suppressGraftRead = prev;
          return;
        }
        case "ConditionalExpression":
          walkUncertainExpr(node.test as AcornNode, stack);
          walkUncertainExpr(node.consequent as AcornNode, stack);
          walkUncertainExpr(node.alternate as AcornNode, stack);
          return;
        case "SequenceExpression":
          for (const ex of (node.expressions as AcornNode[]) ?? []) walkExpr(ex, stack);
          return;
        case "ArrayExpression":
          for (const el of (node.elements as Array<AcornNode | null>) ?? []) {
            if (el) walkExpr(el, stack);
          }
          return;
        case "SpreadElement":
        case "AwaitExpression":
        case "YieldExpression":
        case "ChainExpression":
          if (node.type === "ChainExpression") walkUncertainExpr(node.expression as AcornNode, stack);
          else if (node.argument) walkExpr(node.argument as AcornNode, stack);
          return;
        case "ObjectExpression":
          for (const prop of (node.properties as AcornNode[]) ?? []) {
            if (prop.type === "SpreadElement") {
              walkExpr(prop.argument as AcornNode, stack);
            } else {
              if (prop.computed) walkExpr(prop.key as AcornNode, stack);
              if (prop.shorthand) {
                const keyNode = prop.key as AcornNode;
                const name = String(keyNode.name);
                if (isScopedRef(name, stack)) {
                  const keyEnd = keyNode.end - PARSE_PREFIX.length;
                  patches.pushAfter(keyEnd, `:${graftRead(keyNode) ?? `__cm_s.${name}`}`, keyNode.start - PARSE_PREFIX.length);
                }
              } else {
                walkExpr(prop.value as AcornNode, stack);
              }
            }
          }
          return;
        case "MemberExpression":
          walkExpr(node.object as AcornNode, stack);
          if (node.computed) walkExpr(node.property as AcornNode, stack);
          return;
        case "CallExpression": {
          const callee = node.callee as AcornNode;
          const isDirectKeep =
            callee.type === "Identifier" && callee.name === "keep" && !isScopedRef("keep", stack);
          if (callee.type === "Identifier" && isScopedRef(String(callee.name), stack)) {
            const s = callee.start - PARSE_PREFIX.length;
            const e = callee.end - PARSE_PREFIX.length;
            patches.addReplace(s, e, graftRead(callee) ?? `(0,__cm_s.${String(callee.name)})`, s);
          } else {
            walkExpr(callee, stack);
          }
          const callArgs = (node.arguments as AcornNode[]) ?? [];
          for (let i = 0; i < callArgs.length; i++) {
            // Preserve direct keep(name, fn) function literal verbatim for purity validation.
            const arg = callArgs[i];
            if (
              isDirectKeep &&
              i === 1 &&
              arg &&
              (arg.type === "FunctionExpression" || arg.type === "ArrowFunctionExpression")
            ) {
              continue;
            }
            const rawKeepSrc =
              isDirectKeep && i === 1 && arg && arg.type === "Identifier"
                ? keepBindingRawSources.get(node)
                : undefined;
            if (rawKeepSrc !== undefined && arg) {
              const s = arg.start - PARSE_PREFIX.length;
              const e = arg.end - PARSE_PREFIX.length;
              const argName = String(arg.name);
              const refExpr = isScopedRef(argName, stack) ? `__cm_s.${argName}` : argName;
              patches.addReplace(
                s,
                e,
                `((__cm_v)=>typeof __cm_v==="function"?(${rawKeepSrc}):__cm_v)(${refExpr})`,
                s,
              );
              continue;
            }
            walkExpr(callArgs[i], stack);
          }
          return;
        }
        case "NewExpression":
          walkExpr(node.callee as AcornNode, stack);
          for (const a of (node.arguments as AcornNode[]) ?? []) walkExpr(a, stack);
          return;
        case "TaggedTemplateExpression": {
          const tag = node.tag as AcornNode;
          if (tag.type === "Identifier" && isScopedRef(String(tag.name), stack)) {
            const s = tag.start - PARSE_PREFIX.length;
            const e = tag.end - PARSE_PREFIX.length;
            patches.addReplace(s, e, graftRead(tag) ?? `(0,__cm_s.${String(tag.name)})`, s);
          } else {
            walkExpr(tag, stack);
          }
          walkExpr(node.quasi as AcornNode, stack);
          return;
        }
        case "TemplateLiteral":
          for (const ex of (node.expressions as AcornNode[]) ?? []) walkExpr(ex, stack);
          return;

        case "FunctionExpression":
        case "ArrowFunctionExpression":
          walkFunction(node, stack, node.type === "FunctionExpression");
          return;
        case "ClassExpression": {
          const prev = suppressGraftRead;
          suppressGraftRead = true;
          walkClass(node, stack);
          suppressGraftRead = prev;
          return;
        }
      }
    };

    const walkStmt = (stmt: AcornNode | null | undefined, stack: Set<string>[]): void => {
      if (!stmt || typeof stmt !== "object") return;
      switch (stmt.type) {
        case "EmptyStatement":
        case "DebuggerStatement":
        case "BreakStatement":
        case "ContinueStatement":
          return;
        case "ExpressionStatement":
          walkExpr(stmt.expression as AcornNode, stack);
          return;
        case "ReturnStatement":
        case "ThrowStatement":
          if (stmt.argument) walkExpr(stmt.argument as AcornNode, stack);
          return;
        case "BlockStatement": {
          const blockScope = new Set<string>();
          const stmts = (stmt.body as AcornNode[]) ?? [];
          collectLexicalDecls(stmts, blockScope);
          stack.push(blockScope);
          try {
            for (const s of stmts) walkStmt(s, stack);
          } finally {
            stack.pop();
          }
          return;
        }
        case "VariableDeclaration": {
          const decls = (stmt.declarations as AcornNode[]) ?? [];
          if (fnDepth === 0 && stmt.kind === "var") {
            const ids: AcornNode[] = [];
            for (const decl of decls) collectPatternIdentifiers(decl.id as AcornNode, ids);
            const names = ids.map((id) => String(id.name));
            if (names.length > 0 && names.every((n) => hoistedScopedVarNames.has(n))) {
              const sStart = stmt.start - PARSE_PREFIX.length;
              let prevEnd = sStart;
              let lastClosedEnd = sStart;
              for (let idx = 0; idx < decls.length; idx++) {
                const decl = decls[idx]!;
                const idNode = decl.id as AcornNode;
                const initNode = decl.init as AcornNode | null | undefined;
                const dStart = decl.start - PARSE_PREFIX.length;
                const dEnd = Math.min(jsSource.length, decl.end - PARSE_PREFIX.length);
                const sep = idx > 0 ? "," : "";
                if (idNode.type === "Identifier") {
                  const name = String(idNode.name);
                  if (initNode) {
                    const idEnd = idNode.end - PARSE_PREFIX.length;
                    const initStart = initNode.start - PARSE_PREFIX.length;
                    let eqScan = idEnd;
                    let afterEq = initStart;
                    while (eqScan < initStart) {
                      const ch = jsSource[eqScan]!;
                      if (/\s/.test(ch)) eqScan++;
                      else if (ch === "/" && jsSource[eqScan + 1] === "/") {
                        eqScan += 2;
                        while (eqScan < initStart && jsSource[eqScan] !== "\n" && jsSource[eqScan] !== "\r" && jsSource[eqScan] !== "\u2028" && jsSource[eqScan] !== "\u2029") eqScan++;
                      } else if (ch === "/" && jsSource[eqScan + 1] === "*") {
                        eqScan += 2;
                        while (eqScan + 1 < initStart && !(jsSource[eqScan] === "*" && jsSource[eqScan + 1] === "/")) eqScan++;
                        eqScan += 2;
                      } else if (ch === "=") {
                        afterEq = eqScan + 1;
                        break;
                      } else break;
                    }
                    patches.addReplace(prevEnd, afterEq, `${sep}__cm_c.i(${JSON.stringify(name)},"var",(`, dStart);
                    walkExpr(initNode, stack);
                    patches.pushAfter(dEnd, "))", dEnd);
                  } else {
                    patches.addReplace(prevEnd, dEnd, `${sep}__cm_c.r(${JSON.stringify(name)})`, dStart);
                  }
                  prevEnd = dEnd;
                  lastClosedEnd = dEnd;
                } else {
                  const dIds: AcornNode[] = [];
                  collectPatternIdentifiers(idNode, dIds);
                  const dNames = dIds.map((id) => String(id.name));
                  const idStart = idNode.start - PARSE_PREFIX.length;
                  const rCalls = dNames.map((n) => `__cm_c.r(${JSON.stringify(n)}),`).join("");
                  patches.addReplace(prevEnd, idStart, `${sep}(${rCalls}(`, dStart);
                  walkTargetPattern(idNode, stack);
                  if (initNode) walkExpr(initNode, stack);
                  patches.pushAfter(dEnd, "))", dEnd);
                  prevEnd = dEnd;
                  lastClosedEnd = dEnd;
                }
              }
              if (lastClosedEnd === sStart) {
                patches.addReplace(sStart, stmt.end - PARSE_PREFIX.length, "", sStart);
              }
              return;
            }
          }
          for (const decl of decls) {
            walkDeclPattern(decl.id as AcornNode, stack);
            if (decl.init) walkExpr(decl.init as AcornNode, stack);
          }
          return;
        }
        case "FunctionDeclaration":
          walkFunction(stmt, stack, false);
          return;
        case "ClassDeclaration":
          walkClass(stmt, stack);
          return;
        case "IfStatement":
          walkExpr(stmt.test as AcornNode, stack);
          walkStmt(stmt.consequent as AcornNode, stack);
          if (stmt.alternate) walkStmt(stmt.alternate as AcornNode, stack);
          return;
        case "SwitchStatement": {
          walkExpr(stmt.discriminant as AcornNode, stack);
          const swScope = new Set<string>();
          for (const c of (stmt.cases as AcornNode[]) ?? []) {
            collectLexicalDecls((c.consequent as AcornNode[]) ?? [], swScope);
          }
          stack.push(swScope);
          try {
            for (const c of (stmt.cases as AcornNode[]) ?? []) {
              if (c.test) walkExpr(c.test as AcornNode, stack);
              for (const s of (c.consequent as AcornNode[]) ?? []) walkStmt(s, stack);
            }
          } finally {
            stack.pop();
          }
          return;
        }
        case "WhileStatement":
        case "DoWhileStatement":
          walkExpr(stmt.test as AcornNode, stack);
          walkStmt(stmt.body as AcornNode, stack);
          return;
        case "ForStatement": {
          const loopScope = new Set<string>();
          const init = stmt.init as AcornNode | null | undefined;
          if (init && init.type === "VariableDeclaration" && init.kind !== "var") {
            collectLexicalDecls([init], loopScope);
          }
          stack.push(loopScope);
          try {
            if (init) {
              if (init.type === "VariableDeclaration") walkStmt(init, stack);
              else walkExpr(init, stack);
            }
            if (stmt.test) walkExpr(stmt.test as AcornNode, stack);
            if (stmt.update) walkExpr(stmt.update as AcornNode, stack);
            walkStmt(stmt.body as AcornNode, stack);
          } finally {
            stack.pop();
          }
          return;
        }
        case "ForInStatement":
        case "ForOfStatement": {
          const loopScope = new Set<string>();
          const left = stmt.left as AcornNode;
          if (left.type === "VariableDeclaration" && left.kind !== "var") {
            collectLexicalDecls([left], loopScope);
          }
          stack.push(loopScope);
          try {
            let rewrittenForInVar = false;
            if (fnDepth === 0 && left.type === "VariableDeclaration" && left.kind === "var") {
              const decl = ((left.declarations as AcornNode[]) ?? [])[0];
              if (decl && decl.id) {
                const ids: AcornNode[] = [];
                collectPatternIdentifiers(decl.id as AcornNode, ids);
                const names = ids.map((id) => String(id.name));
                const scopedLoopNames = names.filter((n) => hoistedScopedVarNames.has(n));
                if (scopedLoopNames.length > 0) {
                  for (const n of names) {
                    if (!hoistedScopedVarNames.has(n)) hoistedLocalVarNames.add(n);
                  }
                  rewrittenForInVar = true;
                  const lStart = left.start - PARSE_PREFIX.length;
                  const idStart = (decl.id as AcornNode).start - PARSE_PREFIX.length;
                  patches.addReplace(lStart, idStart, "", lStart);
                  walkTargetPattern(decl.id as AcornNode, stack);
                  const rightNode = stmt.right as AcornNode;
                  const rStart = rightNode.start - PARSE_PREFIX.length;
                  const rEnd = Math.min(jsSource.length, rightNode.end - PARSE_PREFIX.length);
                  const rCalls = scopedLoopNames.map((n) => `__cm_c.r(${JSON.stringify(n)}),`).join("");
                  patches.pushBefore(rStart, `(${rCalls}(`, rStart);
                  walkExpr(rightNode, stack);
                  patches.pushAfter(rEnd, "))", rEnd);
                }
              }
            }
            if (!rewrittenForInVar) {
              if (left.type === "VariableDeclaration") walkStmt(left, stack);
              else walkTargetPattern(left, stack);
              walkExpr(stmt.right as AcornNode, stack);
            }
            walkStmt(stmt.body as AcornNode, stack);
          } finally {
            stack.pop();
          }
          return;
        }
        case "TryStatement": {
          walkStmt(stmt.block as AcornNode, stack);
          const handler = stmt.handler as AcornNode | null | undefined;
          if (handler) {
            const catchScope = new Set<string>();
            if (handler.param) {
              const ids: AcornNode[] = [];
              collectPatternIdentifiers(handler.param as AcornNode, ids);
              for (const id of ids) if (typeof id.name === "string") catchScope.add(id.name);
            }
            stack.push(catchScope);
            try {
              if (handler.param) walkDeclPattern(handler.param as AcornNode, stack);
              walkStmt(handler.body as AcornNode, stack);
            } finally {
              stack.pop();
            }
          }
          if (stmt.finalizer) walkStmt(stmt.finalizer as AcornNode, stack);
          return;
        }
        case "LabeledStatement":
          walkStmt(stmt.body as AcornNode, stack);
          return;

      }
    };

    if (rootNode.type === "FunctionDeclaration") {
      walkFunction(rootNode, [...initialShadowed], false);
    } else if (rootNode.type === "ClassDeclaration") {
      walkClass(rootNode, [...initialShadowed]);
    } else if (rootNode.type === "ExpressionStatement") {
      walkExpr(rootNode.expression as AcornNode, [...initialShadowed]);
    } else {
      walkStmt(rootNode, [...initialShadowed]);
    }
  };

  // Rewrite top-level statements & references in bodyPatches / hoistedPatches.
  if (barrierAware) {
    for (const stmt of userStmts) {
      const stmtStart = stmt.start - PARSE_PREFIX.length;
      const stmtEnd = Math.min(jsSource.length, stmt.end - PARSE_PREFIX.length);
      if (stmtStart < 0 || stmtStart > jsSource.length) continue;

      if (rewrittenVarStmts.has(stmt)) {
        const kind = stmt.kind as BindingKind;
        const decls = (stmt.declarations as AcornNode[]) ?? [];
        const blockKw = kind === "const" ? "const" : "let";
        let prevEnd = stmtStart;
        let lastClosedEnd = stmtStart;
        for (let idx = 0; idx < decls.length; idx++) {
          const decl = decls[idx]!;
          const idNode = decl.id as AcornNode;
          const initNode = decl.init as AcornNode | null | undefined;
          const dStart = decl.start - PARSE_PREFIX.length;
          const dEnd = Math.min(jsSource.length, decl.end - PARSE_PREFIX.length);
          const sep = idx > 0 ? ";" : "";
          if (idNode.type === "Identifier") {
            const name = String(idNode.name);
            if (!rewrittenDeclNames.has(name)) {
              bodyPatches.addReplace(prevEnd, dStart, `${sep}${blockKw} `, dStart);
              if (initNode) {
                rewriteScopeRefs(bodyPatches, { type: "ExpressionStatement", expression: initNode, start: initNode.start, end: initNode.end });
              }
              prevEnd = dEnd;
              lastClosedEnd = dEnd;
            } else if (initNode) {
              const idEnd = idNode.end - PARSE_PREFIX.length;
              const initStart = initNode.start - PARSE_PREFIX.length;
              let eqScan = idEnd;
              let afterEq = initStart;
              while (eqScan < initStart) {
                const ch = jsSource[eqScan]!;
                if (/\s/.test(ch)) {
                  eqScan++;
                } else if (ch === "/" && jsSource[eqScan + 1] === "/") {
                  eqScan += 2;
                  while (eqScan < initStart && jsSource[eqScan] !== "\n" && jsSource[eqScan] !== "\r" && jsSource[eqScan] !== "\u2028" && jsSource[eqScan] !== "\u2029") eqScan++;
                } else if (ch === "/" && jsSource[eqScan + 1] === "*") {
                  eqScan += 2;
                  while (eqScan + 1 < initStart && !(jsSource[eqScan] === "*" && jsSource[eqScan + 1] === "/")) eqScan++;
                  eqScan += 2;
                } else if (ch === "=") {
                  afterEq = eqScan + 1;
                  break;
                } else {
                  break;
                }
              }
              bodyPatches.addReplace(prevEnd, afterEq, `${sep}__cm_c.i(${JSON.stringify(name)},${JSON.stringify(kind)},(`, dStart);
              rewriteScopeRefs(bodyPatches, { type: "ExpressionStatement", expression: initNode, start: initNode.start, end: initNode.end });
              bodyPatches.pushAfter(dEnd, "))", dEnd);
              prevEnd = dEnd;
              lastClosedEnd = dEnd;
            } else {
              const noInitCall =
                kind === "var"
                  ? `${sep}__cm_c.r(${JSON.stringify(name)})`
                  : `${sep}__cm_c.i(${JSON.stringify(name)},${JSON.stringify(kind)},undefined)`;
              bodyPatches.addReplace(prevEnd, dEnd, noInitCall, dStart);
              prevEnd = dEnd;
              lastClosedEnd = dEnd;
            }
          } else {
            const dIds: AcornNode[] = [];
            collectPatternIdentifiers(idNode, dIds);
            const dNames = dIds.map((id) => String(id.name));
            const scopedDNames = dNames.filter((n) => rewrittenDeclNames.has(n));
            const lexicalDNames = dNames.filter((n) => !rewrittenDeclNames.has(n));
            const idStart = idNode.start - PARSE_PREFIX.length;
            if (scopedDNames.length === 0) {
              bodyPatches.addReplace(prevEnd, idStart, `${sep}${blockKw} `, dStart);
              if (initNode) {
                rewriteScopeRefs(bodyPatches, { type: "ExpressionStatement", expression: initNode, start: initNode.start, end: initNode.end });
              }
              const patShadow = new Set<string>(dNames);
              const fakeVarStmt: AcornNode = { type: "VariableDeclaration", kind: blockKw, declarations: [{ type: "VariableDeclarator", id: idNode, init: null, start: decl.start, end: decl.end }], start: decl.start, end: decl.end };
              rewriteScopeRefs(bodyPatches, fakeVarStmt, [patShadow]);
            } else if (lexicalDNames.length === 0) {
              bodyPatches.addReplace(prevEnd, idStart, `${sep}{ ${blockKw} `, dStart);
              if (initNode) {
                rewriteScopeRefs(bodyPatches, { type: "ExpressionStatement", expression: initNode, start: initNode.start, end: initNode.end });
              }
              const patShadow = new Set<string>(dNames);
              const fakeVarStmt: AcornNode = { type: "VariableDeclaration", kind: blockKw, declarations: [{ type: "VariableDeclarator", id: idNode, init: null, start: decl.start, end: decl.end }], start: decl.start, end: decl.end };
              rewriteScopeRefs(bodyPatches, fakeVarStmt, [patShadow]);
              const regCalls = scopedDNames.map((n) => `__cm_c.i(${JSON.stringify(n)},${JSON.stringify(kind)},${n});`).join("");
              bodyPatches.pushAfter(dEnd, `; ${regCalls} }`, dEnd);
            } else {
              const tmpDecls = lexicalDNames.map((_n, k) => `__cm_nc_${idx}_${k}`).join(",");
              bodyPatches.addReplace(prevEnd, idStart, `${sep}let ${tmpDecls}; { ${blockKw} `, dStart);
              if (initNode) {
                rewriteScopeRefs(bodyPatches, { type: "ExpressionStatement", expression: initNode, start: initNode.start, end: initNode.end });
              }
              const patShadow = new Set<string>(dNames);
              const fakeVarStmt: AcornNode = { type: "VariableDeclaration", kind: blockKw, declarations: [{ type: "VariableDeclarator", id: idNode, init: null, start: decl.start, end: decl.end }], start: decl.start, end: decl.end };
              rewriteScopeRefs(bodyPatches, fakeVarStmt, [patShadow]);
              const regCalls = scopedDNames.map((n) => `__cm_c.i(${JSON.stringify(n)},${JSON.stringify(kind)},${n});`).join("");
              const saveLex = lexicalDNames.map((n, k) => `__cm_nc_${idx}_${k}=${n};`).join("");
              const restoreLex = lexicalDNames.map((n, k) => `${blockKw} ${n}=__cm_nc_${idx}_${k};`).join("");
              bodyPatches.pushAfter(dEnd, `; ${regCalls} ${saveLex} } ${restoreLex}`, dEnd);
            }
            prevEnd = dEnd;
            lastClosedEnd = dEnd;
          }
        }
        bodyPatches.pushAfter(lastClosedEnd, ";", lastClosedEnd, true);
      } else if (rewrittenFnStmtIndex.has(stmt)) {
        const idNode = stmt.id as AcornNode;
        const fnIdx = rewrittenFnStmtIndex.get(stmt)!;
        const idStart = idNode.start - PARSE_PREFIX.length;
        const idEnd = idNode.end - PARSE_PREFIX.length;
        // Strip name from hoisted FunctionExpression so internal self-references go through __cm_s[name].
        hoistedPatches.addReplace(idStart, idEnd, "", idStart);
        rewriteScopeRefs(hoistedPatches, stmt);
        // Mark declaration site reached so post-barrier hoisted functions survive barrier clear while pre-barrier ones clear.
        bodyPatches.addReplace(stmtStart, stmtEnd, `__cm_fr[${fnIdx}]=1;`, stmtStart);
      } else if (rewrittenClassStmts.has(stmt)) {
        const name = String((stmt.id as AcornNode).name);
        bodyPatches.pushBefore(stmtStart, `__cm_c.i(${JSON.stringify(name)},"class",(`, stmtStart);
        rewriteScopeRefs(bodyPatches, stmt);
        bodyPatches.pushAfter(stmtEnd, "));", stmtEnd, true);
      } else {
        rewriteScopeRefs(bodyPatches, stmt);
      }
    }
  }

  // Identify pure top-level functions (aligned with keep() purity rules, plus read-only
  // captures of unmutated top-level persisted bindings) so Graph v2 compaction and
  // portable export can safely recompile them in a fresh VM.
  const pureFnDecls = new Map<AcornNode, { canonicalSource: string; name: string; selfName: string; capturedDeps: string[] }>();
  const pureExprNodes: Array<{ node: AcornNode; canonicalSource: string; inferredName: string; selfName: string; capturedDeps: string[] }> = [];
  const pureComputedProps: Array<{ prop: AcornNode; key: AcornNode; value: AcornNode; canonicalSource: string; capturedDeps: string[] }> = [];
  if (graftCross && lostGraftReads.size > 0) {
    const reads = [...lostGraftReads.entries()].slice(0, 8);
    const first = reads[0]![1].loc!.start;
    const sites = reads.map(([name, read]) => {
      const decl = declaredMap.get(name)!;
      const loc = read.loc!.start;
      return `${name} (declared at ${decl.line}:${decl.column}, read at ${loc.line - 1}:${loc.column + 1})`;
    });
    if (lostGraftReads.size > reads.length) sites.push(`and ${lostGraftReads.size - reads.length} more`);
    const inSource = tsTranspiledBody !== undefined ? " (locations in transpiled JS)" : "";
    throw new GraftPreflightError(
      `Cell was not executed: acm.graft would clear nonliteral const bindings before these reads${inSource}: ${sites.join(", ")}. Recompute them after the graft, use literal primitives, or request preserveVm: true if keeping the whole VM is intended.`,
      first.line - 1,
      first.column + 1,
    );
  }
  if (graftCross && graftAliases.size > 0) {
    const after = graftCross.end - PARSE_PREFIX.length;
    // Never publish these aliases. Emit each literal just once after the await; the original
    // slot remains cleared for all other reads, including typeof and deferred closures.
    const aliases = [...graftAliases.values()].map(({ alias, source }) => `const ${alias}=${source};`);
    bodyPatches.pushAfter(after, `;${aliases.join("")}`, after, true);
  }

  const formatPureDepArgs = (deps: readonly string[]): string => {
    if (deps.length === 0) return "";
    const exprs = deps.map((d) => (scopedNames.has(d) ? `__cm_s.${d}` : d));
    return `,${JSON.stringify(deps)},()=>[${exprs.join(",")}]`;
  };
  {
    const topDeclCounts = new Map<string, number>();
    const bumpDecl = (name: string) => topDeclCounts.set(name, (topDeclCounts.get(name) ?? 0) + 1);
    for (const stmt of userStmts) {
      if (stmt.type === "FunctionDeclaration" && stmt.id && typeof (stmt.id as AcornNode).name === "string") {
        bumpDecl(String((stmt.id as AcornNode).name));
      } else if (stmt.type === "ClassDeclaration" && stmt.id && typeof (stmt.id as AcornNode).name === "string") {
        bumpDecl(String((stmt.id as AcornNode).name));
      } else if (stmt.type === "VariableDeclaration") {
        for (const decl of (stmt.declarations as AcornNode[]) ?? []) {
          const ids: AcornNode[] = [];
          collectPatternIdentifiers(decl.id as AcornNode, ids);
          for (const id of ids) if (typeof id.name === "string") bumpDecl(id.name);
        }
      }
    }
    // Hoisted block `var` writes (initializers and for-in/of) are already tracked in `topLevelMutated`;
    // uninitialized `{ var x; }` redeclarations do not rebind and must not veto pure-function candidates.

    const topShadowedNames = new Set<string>([
      ...Object.keys(existingBindings),
      ...topScopeDecls,
    ]);
    const allowedGlobals = opts.protectedGlobalNames;
    const immutableTopBindings = new Set<string>();
    if (!cellHasDirectEval) {
      for (const [name] of importedEntries) {
        if (!topLevelMutated.has(name) && !topDeclCounts.has(name) && isSafePureCaptureIdentifier(name, allowedGlobals)) {
          immutableTopBindings.add(name);
        }
      }
      for (const name of declaredMap.keys()) {
        if (topDeclCounts.get(name) === 1 && !topLevelMutated.has(name) && isSafePureCaptureIdentifier(name, allowedGlobals)) {
          immutableTopBindings.add(name);
        }
      }
    }

    const tryRecordPureExpr = (node: AcornNode | null | undefined, inferredName: string, allowSelfName?: string) => {
      if (!node || (node.type !== "FunctionExpression" && node.type !== "ArrowFunctionExpression")) return;
      const s = node.start - PARSE_PREFIX.length;
      const e = Math.min(jsSource.length, node.end - PARSE_PREFIX.length);
      if (s < 0 || e <= s) return;
      const rawSrc = jsSource.slice(s, e);
      const res = analyzePureTopLevelFunction(node, rawSrc, {
        ...(allowSelfName ? { selfName: allowSelfName } : {}),
        shadowedNames: topShadowedNames,
        ...(allowedGlobals ? { allowedGlobals } : {}),
        ...(immutableTopBindings.size > 0 ? { allowedCapturedBindings: immutableTopBindings } : {}),
      });
      if (res.ok) {
        pureExprNodes.push({
          node,
          canonicalSource: res.canonicalSource,
          inferredName,
          selfName: res.usesSelf && allowSelfName ? allowSelfName : "",
          capturedDeps: res.capturedDeps,
        });
      }
    };

    for (const stmt of userStmts) {
      if (stmt.type === "FunctionDeclaration" && stmt.id && typeof (stmt.id as AcornNode).name === "string") {
        const name = String((stmt.id as AcornNode).name);
        if (!declaredMap.has(name) || topDeclCounts.get(name) !== 1 || topLevelMutated.has(name)) continue;
        const s = stmt.start - PARSE_PREFIX.length;
        const e = Math.min(jsSource.length, stmt.end - PARSE_PREFIX.length);
        if (s < 0 || e <= s) continue;
        const rawSrc = jsSource.slice(s, e);
        const res = analyzePureTopLevelFunction(stmt, rawSrc, {
          selfName: name,
          shadowedNames: topShadowedNames,
          ...(allowedGlobals ? { allowedGlobals } : {}),
          ...(immutableTopBindings.size > 0 ? { allowedCapturedBindings: immutableTopBindings } : {}),
        });
        if (res.ok) {
          pureFnDecls.set(stmt, { canonicalSource: res.canonicalSource, name, selfName: "", capturedDeps: res.capturedDeps });
        }
      } else if (stmt.type === "VariableDeclaration") {
        for (const decl of (stmt.declarations as AcornNode[]) ?? []) {
          const idNode = decl.id as AcornNode | undefined;
          const initNode = decl.init as AcornNode | null | undefined;
          if (!idNode || idNode.type !== "Identifier" || typeof idNode.name !== "string" || !initNode) continue;
          const name = idNode.name;
          if (initNode.type === "FunctionExpression" || initNode.type === "ArrowFunctionExpression") {
            const canSelf = declaredMap.has(name) && topDeclCounts.get(name) === 1 && !topLevelMutated.has(name);
            tryRecordPureExpr(initNode, name, canSelf ? name : undefined);
          } else if (initNode.type === "ObjectExpression") {
            for (const prop of (initNode.properties as AcornNode[]) ?? []) {
              if (prop.type !== "Property" || prop.kind !== "init" || prop.method) continue;
              const valNode = prop.value as AcornNode | undefined;
              if (prop.computed) {
                if (!valNode || (valNode.type !== "FunctionExpression" && valNode.type !== "ArrowFunctionExpression")) continue;
                const vs = valNode.start - PARSE_PREFIX.length;
                const ve = Math.min(jsSource.length, valNode.end - PARSE_PREFIX.length);
                if (vs < 0 || ve <= vs) continue;
                const rawSrc = jsSource.slice(vs, ve);
                const res = analyzePureTopLevelFunction(valNode, rawSrc, {
                  shadowedNames: topShadowedNames,
                  ...(allowedGlobals ? { allowedGlobals } : {}),
                  ...(immutableTopBindings.size > 0 ? { allowedCapturedBindings: immutableTopBindings } : {}),
                });
                if (res.ok) {
                  pureComputedProps.push({
                    prop,
                    key: prop.key as AcornNode,
                    value: valNode,
                    canonicalSource: res.canonicalSource,
                    capturedDeps: res.capturedDeps,
                  });
                }
                continue;
              }
              const keyNode = prop.key as AcornNode | undefined;
              const propName =
                keyNode?.type === "Identifier" && typeof keyNode.name === "string"
                  ? keyNode.name
                  : keyNode?.type === "Literal" &&
                      (typeof keyNode.value === "string" ||
                        typeof keyNode.value === "number" ||
                        typeof keyNode.value === "bigint")
                    ? String(keyNode.value)
                    : "";
              tryRecordPureExpr(valNode, propName);
            }
          } else if (initNode.type === "ArrayExpression") {
            for (const el of (initNode.elements as Array<AcornNode | null>) ?? []) {
              if (el) tryRecordPureExpr(el, "");
            }
          }
        }
      } else if (stmt.type === "ExpressionStatement") {
        const expr = stmt.expression as AcornNode | undefined;
        if (
          expr?.type === "AssignmentExpression" &&
          expr.operator === "=" &&
          (expr.left as AcornNode | undefined)?.type === "Identifier"
        ) {
          const leftName = String((expr.left as AcornNode).name);
          tryRecordPureExpr(expr.right as AcornNode | undefined, leftName);
        }
      }
    }

    for (const item of pureExprNodes) {
      const s = item.node.start - PARSE_PREFIX.length;
      const e = Math.min(jsSource.length, item.node.end - PARSE_PREFIX.length);
      bodyPatches.pushBefore(s, "__cm_pure((", s, false);
      bodyPatches.pushAfter(
        e,
        `),${JSON.stringify(item.canonicalSource)},${JSON.stringify(item.selfName)},${JSON.stringify(item.inferredName)}${formatPureDepArgs(item.capturedDeps)})`,
        e,
        false,
      );
    }

    for (const cp of pureComputedProps) {
      const pStart = cp.prop.start - PARSE_PREFIX.length;
      const pEnd = Math.min(jsSource.length, cp.prop.end - PARSE_PREFIX.length);
      const kStart = cp.key.start - PARSE_PREFIX.length;
      const kEnd = cp.key.end - PARSE_PREFIX.length;
      const vStart = cp.value.start - PARSE_PREFIX.length;
      const vEnd = Math.min(jsSource.length, cp.value.end - PARSE_PREFIX.length);
      if (pStart < 0 || kStart < pStart || kEnd > vStart || vEnd <= vStart || pEnd < vEnd) continue;
      bodyPatches.addReplace(pStart, kStart, "...__cm_pure_prop((", pStart);
      bodyPatches.addReplace(kEnd, vStart, "),(", kEnd);
      const closeText = `),${JSON.stringify(cp.canonicalSource)},""${formatPureDepArgs(cp.capturedDeps)})`;
      if (pEnd > vEnd) {
        bodyPatches.addReplace(vEnd, pEnd, closeText, vEnd);
      } else {
        bodyPatches.pushAfter(vEnd, closeText, vEnd, false);
      }
    }
  }

  let hasTailReturnRewrite = false;
  let tailReturnUserLine: number | null = null;
  let lastNonEmpty: AcornNode | null = null;
  for (let i = userStmts.length - 1; i >= 0; i--) {
    const stmt = userStmts[i]!;
    if (stmt.type !== "EmptyStatement") {
      lastNonEmpty = stmt;
      break;
    }
  }

  if (lastNonEmpty && lastNonEmpty.type === "ExpressionStatement") {
    const expr = lastNonEmpty.expression as AcornNode;
    const stmtStart = lastNonEmpty.start - PARSE_PREFIX.length;
    const exprStart = expr.start - PARSE_PREFIX.length;
    let exprEnd = Math.min(jsSource.length, expr.end - PARSE_PREFIX.length);
    if (stmtStart >= 0 && exprStart >= stmtStart && exprEnd <= jsSource.length) {
      // If Acorn excluded outer wrapping parens from expr.start..expr.end (e.g. `({ a: 1 })`),
      // advance exprEnd past matching closing `)` without crossing into `;` or trailing comments.
      let extraParens = 0;
      for (let i = stmtStart; i < exprStart; i++) {
        if (jsSource[i] === "(") extraParens++;
      }
      while (extraParens > 0 && exprEnd < jsSource.length) {
        const ch = jsSource[exprEnd]!;
        if (ch === ")") {
          extraParens--;
          exprEnd++;
        } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
          exprEnd++;
        } else {
          break;
        }
      }
      const rawExprEnd = Math.min(jsSource.length, expr.end - PARSE_PREFIX.length);
      if (barrierAware && expr.type === "AwaitExpression" && jsSource.slice(exprStart, exprStart + 5) === "await") {
        if (stmtStart === exprStart) {
          bodyPatches.addReplace(exprStart, exprStart + 5, "return await __cm_tail_await((", exprStart);
        } else {
          bodyPatches.pushBefore(stmtStart, "return ", stmtStart, true);
          bodyPatches.addReplace(exprStart, exprStart + 5, "await __cm_tail_await((", exprStart);
        }
        bodyPatches.pushAfter(rawExprEnd, "))", rawExprEnd, true);
      } else if (barrierAware) {
        bodyPatches.pushBefore(stmtStart, "return __cm_tail_return((", stmtStart, true);
        bodyPatches.pushAfter(exprEnd, "))", exprEnd, true);
      } else {
        bodyPatches.pushBefore(stmtStart, "return (", stmtStart, true);
        bodyPatches.pushAfter(exprEnd, ")", exprEnd, true);
      }
      hasTailReturnRewrite = true;
      tailReturnUserLine = lastNonEmpty.loc ? Math.max(1, lastNonEmpty.loc.start.line - 1) : 1;
    }
  }

  // 5. Build single-line `"use strict";` wrapper header + hoisted functions + transformed body + exact sourceMap.
  const declSpecs = Array.from(scopedDeclInfo.entries()).map(([name, info]) => [
    name,
    info.kind,
    info.tdz ? 1 : 0,
  ]);
  const useCellScope = barrierAware && (clearableImports.length > 0 || declSpecs.length > 0);

  const importStmts: string[] = [];
  if (useCellScope) {
    importStmts.push(
      `const [__cm_s, __cm_c] = __cm_new_scope(${JSON.stringify(clearableImports)}, ${JSON.stringify(declSpecs)});`,
    );
  }
  if (rewrittenFnStmts.length > 0) {
    importStmts.push(`const __cm_fn=[],__cm_fr=[];`);
  }
  const lexicalImportNames = new Set<string>();
  for (const [name, kind] of lexicalImports) {
    lexicalImportNames.add(name);
    const declKw = kind === "const" ? "const" : "let";
    importStmts.push(`${declKw} ${name} = __cm_get(${JSON.stringify(name)});`);
  }
  const localVarDeclNames = [...hoistedLocalVarNames].filter((n) => !lexicalImportNames.has(n));
  if (localVarDeclNames.length > 0) {
    importStmts.push(`var ${localVarDeclNames.join(",")};`);
  }

  const writeBackStmts = lexicalImports
    .filter(([, kind]) => kind !== "const")
    .map(([name, kind]) => `if (!__cm_has || __cm_has(${JSON.stringify(name)})) __cm_set(${JSON.stringify(name)}, ${name}, ${JSON.stringify(kind)});`);

  const lexicalDeclared = barrierAware
    ? declaredBindings.filter((d) => !rewrittenDeclNames.has(d.name))
    : declaredBindings;

  const snapshotPreStmts = lexicalDeclared.map(
    (d) => `try { __cm_pre.set(${JSON.stringify(d.name)}, ${d.name}); } catch {}`,
  );

  const publishNewStmts = lexicalDeclared.map(
    (d) => `try { const __cm_v = ${d.name}; if (!__cm_pre || !__cm_pre.has(${JSON.stringify(d.name)}) || !Object.is(__cm_pre.get(${JSON.stringify(d.name)}), __cm_v)) { __cm_set(${JSON.stringify(d.name)}, __cm_v, ${JSON.stringify(d.kind)}); __cm_pub.push(${JSON.stringify(d.name)}); } } catch {}`,
  );

  const publishCellCall = useCellScope ? "const __cm_pub = __cm_c.pub();" : "const __cm_pub = [];";
  const publishBody = `${publishCellCall} ${[...writeBackStmts, ...publishNewStmts].join(" ")} return __cm_pub;`;
  const dirtyImportChecks = lexicalImports
    .filter(([, kind]) => kind !== "const")
    .map(
      ([name]) =>
        `try { if ((!__cm_has || __cm_has(${JSON.stringify(name)})) && !Object.is(__cm_get(${JSON.stringify(name)}), ${name})) __cm_mut.push(${JSON.stringify(name)}); } catch {}`,
    );
  const dirtyCellCall = useCellScope ? "const __cm_mut = __cm_c.dirtyImports();" : "const __cm_mut = [];";
  const dirtyImportsBody = `${dirtyCellCall} ${dirtyImportChecks.join(" ")} return __cm_mut;`;
  const rehoistPostFns = rewrittenFnStmts.length > 0
    ? `for(let __i=0;__i<__cm_fn.length;__i++){if(!__cm_fr[__i])__cm_c.i(__cm_fn[__i][0],"function",__cm_fn[__i][1]);}`
    : "";
  const snapshotBody = `__cm_pre = new Map(); ${snapshotPreStmts.join(" ")} ${rehoistPostFns}`;
  const headerParams = barrierAware
    ? "(__cm_g, __cm_def, __cm_get, __cm_set, __cm_has, __cm_pure, __cm_pure_prop, __cm_new_scope, __cm_tail_await, __cm_tail_return)"
    : "(__cm_g, __cm_def, __cm_get, __cm_set, __cm_has, __cm_pure, __cm_pure_prop)";
  const headerArgs = barrierAware
    ? "globalThis, Object.defineProperty, globalThis.__cm_get, globalThis.__cm_set, globalThis.__cm_has, globalThis.__cm_pure || ((f) => f), globalThis.__cm_pure_prop || ((k, f) => ({ [k]: f })), globalThis.__cm_new_scope, globalThis.__cm_tail_await, globalThis.__cm_tail_return"
    : "globalThis, Object.defineProperty, globalThis.__cm_get, globalThis.__cm_set, globalThis.__cm_has, globalThis.__cm_pure || ((f) => f), globalThis.__cm_pure_prop || ((k, f) => ({ [k]: f }))";
  const nonRewrittenPureDeclStmts: string[] = [];
  for (const [fnStmt, info] of pureFnDecls) {
    if (!rewrittenFnStmtIndex.has(fnStmt)) {
      nonRewrittenPureDeclStmts.push(
        `__cm_pure(${info.name},${JSON.stringify(info.canonicalSource)},${JSON.stringify(info.selfName)},${JSON.stringify(info.name)}${formatPureDepArgs(info.capturedDeps)});`,
      );
    }
  }
  const headerParts = [
    `(${headerParams} => (async () => { "use strict"; let __cm_pre = null;`,
    ...importStmts,
    ...nonRewrittenPureDeclStmts,
    `__cm_def(__cm_g, "__cellSnapshotPreBarrier", { value: () => { ${snapshotBody} }, configurable: true, writable: true, enumerable: false });`,
    `__cm_def(__cm_g, "__cellMutatedImports", { value: () => { ${dirtyImportsBody} }, configurable: true, writable: true, enumerable: false });`,
    `__cm_def(__cm_g, "__cellPublish", { value: () => { ${publishBody} }, configurable: true, writable: true, enumerable: false });`,
  ];
  const singleLineHeader = headerParts.join(" ");

  const segments: SourceSegment[] = [];
  let genCursor = singleLineHeader.length + 1; // +1 for `\n` after header
  let hoistedPrefix = "";
  for (let fnIdx = 0; fnIdx < rewrittenFnStmts.length; fnIdx++) {
    const fnStmt = rewrittenFnStmts[fnIdx]!;
    const fnStart = fnStmt.start - PARSE_PREFIX.length;
    const fnEnd = fnStmt.end - PARSE_PREFIX.length;
    const name = String((fnStmt.id as AcornNode).name);
    const open = `{const __f=(`;
    segments.push({ genStart: genCursor, genEnd: genCursor + open.length, origStart: fnStart, origEnd: fnStart });
    hoistedPrefix += open;
    genCursor += open.length;

    const renderedFn = hoistedPatches.renderRange(fnStart, fnEnd, genCursor, segments);
    hoistedPrefix += renderedFn;
    genCursor += renderedFn.length;

    const pureInfo = pureFnDecls.get(fnStmt);
    const pureMark = pureInfo
      ? `__cm_pure(__f,${JSON.stringify(pureInfo.canonicalSource)},${JSON.stringify(pureInfo.selfName)},${JSON.stringify(pureInfo.name)}${formatPureDepArgs(pureInfo.capturedDeps)});`
      : "";
    const close = `);try{__cm_def(__f,"name",{value:${JSON.stringify(name)},configurable:true});}catch{}${pureMark}__cm_fn[${fnIdx}]=[${JSON.stringify(name)},__f];__cm_c.i(${JSON.stringify(name)},"function",__f);}\n`;
    segments.push({ genStart: genCursor, genEnd: genCursor + close.length, origStart: fnEnd, origEnd: fnEnd });
    hoistedPrefix += close;
    genCursor += close.length;
  }

  const bodySource = bodyPatches.renderRange(0, jsSource.length, genCursor, segments);
  const wrappedSource = `${singleLineHeader}\n${hoistedPrefix}${bodySource}\n;})())(${headerArgs})`;

  const userLineStarts: number[] = [0];
  for (let i = 0; i < jsSource.length; i++) {
    const ch = jsSource.charCodeAt(i);
    if (ch === 13) {
      if (jsSource.charCodeAt(i + 1) === 10) i++;
      userLineStarts.push(i + 1);
    } else if (ch === 10 || ch === 0x2028 || ch === 0x2029) {
      userLineStarts.push(i + 1);
    }
  }
  const sourceMap: CellSourceMap = { segments, userLineStarts };

  return {
    wrappedSource,
    declaredBindings,
    shadowedHostGlobals,
    importedNames: importedEntries.map(([name]) => name),
    lintWarnings,
    hasTailReturnRewrite,
    tailReturnUserLine,
    ...(tsTranspiledBody !== undefined ? { tsTranspiledBody } : {}),
    sourceMap,
    keepCallShadows,
  };
}

export const CELL_WRAPPER_PROTOCOL_VERSION = "cell-wrapper-v2";

export interface CellWrapperHashInputs {
  protocolVersion: string;
  jsBuiltinGlobals: readonly string[];
  parsePrefix: string;
  parseSuffix: string;
  lintTargetCallees: readonly string[];
  tsBodySentinel: string;
  hostGlobalNames: readonly string[];
  isReservedHostNameSource: string;
  rawBlocksHash: string;
  helperSources: readonly string[];
}

export function computeCellWrapperHash(overrides?: Partial<CellWrapperHashInputs>): string {
  const inputs: CellWrapperHashInputs = {
    protocolVersion: CELL_WRAPPER_PROTOCOL_VERSION,
    jsBuiltinGlobals: [...JS_BUILTIN_GLOBALS],
    parsePrefix: PARSE_PREFIX,
    parseSuffix: PARSE_SUFFIX,
    lintTargetCallees: [...LINT_TARGET_CALLEES],
    tsBodySentinel: TS_BODY_SENTINEL,
    hostGlobalNames: HOST_GLOBAL_NAMES,
    isReservedHostNameSource: isReservedHostName.toString(),
    rawBlocksHash: RAW_BLOCKS_HASH,
    helperSources: [
      buildTemplateSyntaxHint.toString(),
      clearingGraftTarget.toString(),
      isLinearGraftStmt.toString(),
      graftPrimitiveSource.toString(),
      collectPatternIdentifiers.toString(),
      collectHoistedVars.toString(),
      getCalleeLeafName.toString(),
      inspectTemplateLiteralEscapes.toString(),
      collectEscapeLintWarnings.toString(),
      tryStripTypeScriptBody.toString(),
      isSafePureCaptureIdentifier.toString(),
      analyzePureTopLevelFunction.toString(),
      wrapCellSource.toString(),
    ],
    ...overrides,
  };
  const h = createHash("sha256");
  for (const part of [
    inputs.protocolVersion,
    JSON.stringify(inputs.jsBuiltinGlobals),
    inputs.parsePrefix,
    inputs.parseSuffix,
    JSON.stringify(inputs.lintTargetCallees),
    inputs.tsBodySentinel,
    JSON.stringify(inputs.hostGlobalNames),
    inputs.isReservedHostNameSource,
    inputs.rawBlocksHash,
    ...inputs.helperSources,
  ]) {
    h.update(part);
    h.update("\0");
  }
  return h.digest("hex");
}

export const CELL_WRAPPER_HASH = computeCellWrapperHash();
