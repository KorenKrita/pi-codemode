import * as acorn from "acorn";
import { isReservedHostName } from "./reserved.ts";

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

  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = "CellWrapError";
    this.line = line;
    this.column = column;
  }
}

export interface WrapCellResult {
  wrappedSource: string;
  declaredBindings: DeclaredBinding[];
  importedNames: string[];
  lintWarnings: EscapeLintWarning[];
  hasTailReturnRewrite: boolean;
  /** 1-indexed user line where `return (...)` was injected, if any (column shifts by +8). */
  tailReturnUserLine: number | null;
  /** All identifier names declared anywhere in the cell (including nested blocks/functions), used to detect shadowed builtins in keep(). */
  allLocalDeclaredNames: string[];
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
export function wrapCellSource(
  jsSource: string,
  existingBindings: Record<string, BindingKind> = {},
): WrapCellResult {
  const probeSource = `${PARSE_PREFIX}${jsSource}${PARSE_SUFFIX}`;
  let program: AcornNode;
  try {
    program = acorn.parse(probeSource, {
      ecmaVersion: "latest",
      sourceType: "script",
      locations: true,
    }) as unknown as AcornNode;
  } catch (err) {
    const syntaxErr = err as Error & { loc?: { line: number; column: number } };
    const line = syntaxErr.loc ? Math.max(1, syntaxErr.loc.line - 1) : 1;
    const column = syntaxErr.loc ? syntaxErr.loc.column + 1 : 1;
    throw new CellWrapError(`SyntaxError at line ${line}:${column}: ${syntaxErr.message}`, line, column);
  }

  const exprStmt = (program.body as AcornNode[])[0]!;
  const callExpr = exprStmt.expression as AcornNode;
  const arrowFn = callExpr.callee as AcornNode;
  const blockBody = (arrowFn.body as AcornNode).body as AcornNode[];
  // blockBody[0] is the `"use strict";` directive injected in PARSE_PREFIX.
  const userStmts = blockBody.slice(1);

  const declaredMap = new Map<string, DeclaredBinding>();
  const recordDecl = (ident: AcornNode, kind: BindingKind): void => {
    const name = String(ident.name);
    const line = ident.loc ? Math.max(1, ident.loc.start.line - 1) : 1;
    const column = ident.loc ? ident.loc.start.column + 1 : 1;
    if (isReservedHostName(name)) {
      throw new CellWrapError(
        `Cannot declare reserved host identifier "${name}" at line ${line}:${column}`,
        line,
        column,
      );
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
  const allLocalDeclaredSet = new Set<string>(declaredMap.keys());
  const collectAnyDecls = (node: AcornNode | null | undefined): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "VariableDeclaration") {
      for (const decl of (node.declarations as AcornNode[]) ?? []) {
        const ids: AcornNode[] = [];
        collectPatternIdentifiers(decl.id as AcornNode, ids);
        for (const id of ids) {
          if (typeof id.name === "string") allLocalDeclaredSet.add(id.name);
        }
      }
    } else if (
      (node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ClassDeclaration" ||
        node.type === "ClassExpression") &&
      node.id &&
      typeof (node.id as AcornNode).name === "string"
    ) {
      allLocalDeclaredSet.add((node.id as AcornNode).name as string);
    } else if (node.type === "CatchClause" && node.param) {
      const ids: AcornNode[] = [];
      collectPatternIdentifiers(node.param as AcornNode, ids);
      for (const id of ids) {
        if (typeof id.name === "string") allLocalDeclaredSet.add(id.name);
      }
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      for (const p of (node.params as AcornNode[]) ?? []) {
        const ids: AcornNode[] = [];
        collectPatternIdentifiers(p, ids);
        for (const id of ids) {
          if (typeof id.name === "string") allLocalDeclaredSet.add(id.name);
        }
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "loc" || k === "start" || k === "end") continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item && typeof item === "object" && "type" in item) collectAnyDecls(item as AcornNode);
        }
      } else if (v && typeof v === "object" && "type" in v) {
        collectAnyDecls(v as AcornNode);
      }
    }
  };
  for (const stmt of userStmts) collectAnyDecls(stmt);
  const allLocalDeclaredNames = Array.from(allLocalDeclaredSet).sort();
  const skipImport = new Set(declaredMap.keys());

  // 3. Advisory escape lint on edit/write/modify template literals.
  const lintWarnings: EscapeLintWarning[] = [];
  for (const stmt of userStmts) {
    collectEscapeLintWarnings(stmt, lintWarnings);
  }

  // 4. Tail ExpressionStatement rewrite (preserve exact line count).
  let bodySource = jsSource;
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
      const exprText = jsSource.slice(stmtStart, exprEnd);
      bodySource = `${jsSource.slice(0, stmtStart)}return (${exprText})${jsSource.slice(exprEnd)}`;
      hasTailReturnRewrite = true;
      tailReturnUserLine = lastNonEmpty.loc ? Math.max(1, lastNonEmpty.loc.start.line - 1) : 1;
    }
  }

  // 5. Build single-line `"use strict";` wrapper header (zero newlines before user source).
  const importedEntries = Object.entries(existingBindings)
    .filter(([name]) => !skipImport.has(name) && !isReservedHostName(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const importStmts = importedEntries.map(([name, kind]) => {
    const declKw = kind === "const" ? "const" : "let";
    return `${declKw} ${name} = __cm_get(${JSON.stringify(name)});`;
  });

  const writeBackStmts = importedEntries
    .filter(([, kind]) => kind !== "const")
    .map(([name, kind]) => `__cm_set(${JSON.stringify(name)}, ${name}, ${JSON.stringify(kind)});`);

  const publishNewStmts = declaredBindings.map(
    (d) => `try { __cm_set(${JSON.stringify(d.name)}, ${d.name}, ${JSON.stringify(d.kind)}); __cm_pub.push(${JSON.stringify(d.name)}); } catch {}`,
  );

  const publishBody = `const __cm_pub = []; ${[...writeBackStmts, ...publishNewStmts].join(" ")} return __cm_pub;`;
  const headerParts = [
    '((__cm_g, __cm_def, __cm_get, __cm_set) => (async () => { "use strict";',
    ...importStmts,
    `__cm_def(__cm_g, "__cellPublish", { value: () => { ${publishBody} }, configurable: true, writable: true, enumerable: false });`,
  ];
  const singleLineHeader = headerParts.join(" ");

  const wrappedSource = `${singleLineHeader}\n${bodySource}\n;})())(globalThis, Object.defineProperty, globalThis.__cm_get, globalThis.__cm_set)`;

  return {
    wrappedSource,
    declaredBindings,
    importedNames: importedEntries.map(([name]) => name),
    lintWarnings,
    hasTailReturnRewrite,
    tailReturnUserLine,
    allLocalDeclaredNames,
  };
}
