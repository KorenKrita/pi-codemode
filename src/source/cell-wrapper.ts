import { createHash } from "node:crypto";
import * as acorn from "acorn";
import { stripPostludeRawBlocks } from "./raw-blocks.ts";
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
  readonly hint?: string;

  constructor(message: string, line: number, column: number, hint?: string) {
    super(message);
    this.name = "CellWrapError";
    this.line = line;
    this.column = column;
    if (hint) this.hint = hint;
  }
}

function countUnescapedBackticks(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "`") count++;
  }
  return count;
}

function lastUnescapedBacktickIndex(text: string): number {
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "`") last = i;
  }
  return last;
}

function buildTemplateSyntaxHint(userLines: string[], line: number, column: number): string | undefined {
  const errLineText = userLines[line - 1] ?? "";
  const prevText = userLines.slice(0, Math.max(0, line - 1)).join("\n");
  const prevBackticks = countUnescapedBackticks(prevText);
  const errLineUpToCol = errLineText.slice(0, Math.max(0, column));
  const upToColBackticks = prevBackticks + countUnescapedBackticks(errLineUpToCol);
  const hasShellExpansionInTemplate =
    /\$\s*`/.test(errLineText) && /\$\{[^}]*[#%:\-\/!]/.test(errLineText);
  const hasMultipleBackticksOnLine = countUnescapedBackticks(errLineText) >= 2;

  // Entering the error line inside an unclosed multiline template literal (odd prevBackticks) signals
  // a backtick collision UNLESS the template was cleanly closed earlier on the line before a semicolon
  // starting a separate statement (e.g. `last`; const broken = ;`).
  let inOrCollidedWithMultilineTemplate = false;
  if (prevBackticks % 2 === 1) {
    const closeIdx = lastUnescapedBacktickIndex(errLineUpToCol);
    if (closeIdx < 0) {
      inOrCollidedWithMultilineTemplate = true;
    } else {
      const afterClose = errLineUpToCol.slice(closeIdx + 1);
      if (!afterClose.includes(";")) {
        inOrCollidedWithMultilineTemplate = true;
      }
    }
  }

  if (
    inOrCollidedWithMultilineTemplate ||
    upToColBackticks % 2 === 1 ||
    hasShellExpansionInTemplate ||
    hasMultipleBackticksOnLine
  ) {
    return "Hint: if embedding text with backticks or ${...} (e.g. Markdown, prompts, inline scripts, or shell parameter expansion), put it in a postlude === raw:NAME === block and reference raw.NAME (or $(raw.NAME) for shell).";
  }
  return undefined;
}

export interface WrapCellResult {
  wrappedSource: string;
  declaredBindings: DeclaredBinding[];
  shadowedHostGlobals: DeclaredBinding[];
  importedNames: string[];
  lintWarnings: EscapeLintWarning[];
  hasTailReturnRewrite: boolean;
  /** 1-indexed user line where `return (...)` was injected, if any (column shifts by +8). */
  tailReturnUserLine: number | null;
  /** Present only when TypeScript fallback stripping was used; holds the stripped JS body. */
  tsTranspiledBody?: string;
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
const NON_STRICT_PARSE_PREFIX = "(async () => {\n";

function isStrictModeOnlyJsError(rawJsSource: string): boolean {
  // If the code parses cleanly as non-strict JavaScript with Acorn, it contains no TypeScript syntax;
  // the original error was a strict-mode JS violation (e.g. legacy octal 010, with-statement) that must fail.
  try {
    acorn.parse(`${NON_STRICT_PARSE_PREFIX}${rawJsSource}${PARSE_SUFFIX}`, {
      ecmaVersion: "latest",
      sourceType: "script",
      locations: false,
    });
    return true;
  } catch {
    return false;
  }
}

function tryStripTypeScriptBody(rawJsSource: string): string | null {
  if (isStrictModeOnlyJsError(rawJsSource)) return null;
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

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VLQ_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < VLQ_CHARS.length; i++) VLQ_MAP[VLQ_CHARS.charCodeAt(i)] = i;

interface SourceMapSegment {
  genCol: number;
  origLine: number;
  origCol: number;
}

function decodeSourceMapSegments(mappings: string): SourceMapSegment[][] {
  const genLines = mappings.split(";");
  let origLine = 0;
  let origCol = 0;
  return genLines.map((lineStr) => {
    const out: SourceMapSegment[] = [];
    let genCol = 0;
    for (const seg of lineStr ? lineStr.split(",") : []) {
      if (!seg) continue;
      let i = 0;
      const fields: number[] = [];
      while (i < seg.length) {
        let val = 0;
        let shift = 0;
        let cont = true;
        while (cont && i < seg.length) {
          const code = seg.charCodeAt(i++);
          const digit = code < 128 ? VLQ_MAP[code]! : -1;
          if (digit < 0) return out;
          cont = (digit & 32) !== 0;
          val |= (digit & 31) << shift;
          shift += 5;
        }
        const neg = (val & 1) === 1;
        val >>= 1;
        fields.push(neg ? -val : val);
      }
      genCol += fields[0] ?? 0;
      if (fields.length >= 4) {
        origLine += fields[2]!;
        origCol += fields[3]!;
        out.push({ genCol, origLine: origLine + 1, origCol: origCol + 1 });
      }
    }
    return out;
  });
}

function lookupOriginalPosition(
  segmentsByLine: SourceMapSegment[][],
  genLine1: number,
  genCol1: number,
): { origLine: number; origCol: number } | null {
  const segs = segmentsByLine[genLine1 - 1];
  if (!segs || segs.length === 0) return null;
  const targetCol0 = Math.max(0, genCol1 - 1);
  let best: SourceMapSegment | null = null;
  for (const s of segs) {
    if (s.genCol <= targetCol0) best = s;
    else break;
  }
  if (!best || (best.genCol === 0 && segs.length > 1 && targetCol0 > 0)) {
    best = segs.find((s) => s.genCol > 0) ?? segs[0]!;
  }
  return best ? { origLine: best.origLine, origCol: best.origCol } : null;
}

/**
 * Remaps `(cell line L:C)` in a runtime error produced by a TS-fallback cell back to the
 * original user line/column via an in-memory Bun.build source map. Only invoked on TS runtime errors.
 */
export async function remapTranspiledCellError(
  rawUserSource: string,
  transpiledBody: string,
  errorText: string,
  tailReturnUserLine: number | null,
): Promise<{ errorText: string; mapped: boolean }> {
  // Match only the trailing location suffix appended by vm-worker, never `(cell line ...)` inside user error text.
  const locMatch = /\(cell line (\d+)(?::(\d+))?(; in kept helper [^\s)]+ line \d+(?::\d+)?)?\)$/.exec(errorText);
  if (!locMatch) return { errorText, mapped: false };
  const bunGlobal = (globalThis as {
    Bun?: {
      build?: (opts: {
        entrypoints: string[];
        files: Record<string, string>;
        sourcemap: "linked";
        minify: boolean;
      }) => Promise<{ success: boolean; outputs: Array<{ text(): Promise<string> }> }>;
    };
  }).Bun;
  if (!bunGlobal || typeof bunGlobal.build !== "function") {
    return { errorText, mapped: false };
  }

  const transLine1 = Number(locMatch[1]);
  let transCol1 = locMatch[2] ? Number(locMatch[2]) : 1;
  if (tailReturnUserLine !== null && transLine1 === tailReturnUserLine && transCol1 > 8) {
    transCol1 -= 8;
  }
  const transLines = transpiledBody.split(/\r\n|\r|\n|\u2028|\u2029/);
  const targetTransLine = transLines[transLine1 - 1];
  if (targetTransLine === undefined) return { errorText, mapped: false };
  const targetTrimmed = targetTransLine.trim();
  if (!targetTrimmed) return { errorText, mapped: false };

  // Count both the 0-based occurrence index and total occurrences in transpiledBody.
  let targetOcc = 0;
  let transTotalOcc = 0;
  for (let i = 0; i < transLines.length; i++) {
    if ((transLines[i] ?? "").trim() === targetTrimmed) {
      if (i < transLine1 - 1) targetOcc++;
      transTotalOcc++;
    }
  }

  try {
    const probeSrc = `${PARSE_PREFIX}${rawUserSource}${PARSE_SUFFIX}`;
    const built = await bunGlobal.build({
      entrypoints: ["/virtual/cell.ts"],
      files: { "/virtual/cell.ts": probeSrc },
      sourcemap: "linked",
      minify: false,
    });
    if (!built.success || built.outputs.length < 2) return { errorText, mapped: false };
    const [jsText, mapText] = await Promise.all([built.outputs[0]!.text(), built.outputs[1]!.text()]);
    const map = JSON.parse(mapText) as { mappings?: string };
    if (typeof map.mappings !== "string") return { errorText, mapped: false };
    const jsLines = jsText.split(/\r\n|\r|\n/);

    const buildMatchLines: number[] = [];
    for (let i = 0; i < jsLines.length; i++) {
      if (jsLines[i]!.trim() === targetTrimmed) {
        buildMatchLines.push(i + 1);
      }
    }
    // If Bun.build eliminated dead-branch duplicates (occurrence count differs), refuse to guess a line.
    if (buildMatchLines.length !== transTotalOcc) return { errorText, mapped: false };
    const matchedBuildLine1 = buildMatchLines[targetOcc] ?? -1;
    if (matchedBuildLine1 < 0) return { errorText, mapped: false };

    const transIndent = targetTransLine.length - targetTransLine.trimStart().length;
    const buildLine = jsLines[matchedBuildLine1 - 1]!;
    const buildIndent = buildLine.length - buildLine.trimStart().length;
    const adjustedBuildCol1 = Math.max(1, transCol1 - transIndent + buildIndent);

    const segments = decodeSourceMapSegments(map.mappings);
    const pos = lookupOriginalPosition(segments, matchedBuildLine1, adjustedBuildCol1);
    if (!pos) return { errorText, mapped: false };
    // Subtract 1 for PARSE_PREFIX line
    const origUserLine = Math.max(1, pos.origLine - 1);
    const origUserCol = Math.max(1, pos.origCol);
    const keptSuffix = locMatch[3] ?? "";
    const replacement = locMatch[2]
      ? `(cell line ${origUserLine}:${origUserCol}${keptSuffix})`
      : `(cell line ${origUserLine}${keptSuffix})`;
    const remapped =
      errorText.slice(0, locMatch.index) +
      replacement +
      errorText.slice(locMatch.index + locMatch[0].length);
    return { errorText: remapped, mapped: true };
  } catch {
    return { errorText, mapped: false };
  }
}

export function wrapCellSource(
  rawJsSource: string,
  existingBindings: Record<string, BindingKind> = {},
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
      const hint = buildTemplateSyntaxHint(userLines, line, column);
      throw new CellWrapError(`SyntaxError at line ${line}:${column}: ${cleanMessage}`, line, column, hint);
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

  const collectDirectScopeDecls = (stmts: AcornNode[], into: Set<string>): void => {
    for (const s of stmts) {
      if (!s || typeof s !== "object") continue;
      if (s.type === "VariableDeclaration") {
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

  const walkForKeepScopes = (node: AcornNode | null | undefined, nestedStack: Set<string>[]): void => {
    if (!node || typeof node !== "object") return;
    if (
      node.type === "CallExpression" &&
      node.callee &&
      (node.callee as AcornNode).type === "Identifier" &&
      (node.callee as AcornNode).name === "keep"
    ) {
      recordKeepCallAt(node, nestedStack);
    }

    let pushed: Set<string> | null = null;
    if (node.type === "BlockStatement") {
      pushed = new Set<string>();
      collectDirectScopeDecls((node.body as AcornNode[]) ?? [], pushed);
    } else if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      pushed = new Set<string>();
      if (node.id && typeof (node.id as AcornNode).name === "string") {
        pushed.add((node.id as AcornNode).name as string);
      }
      for (const p of (node.params as AcornNode[]) ?? []) {
        const ids: AcornNode[] = [];
        collectPatternIdentifiers(p, ids);
        for (const id of ids) if (typeof id.name === "string") pushed.add(id.name);
      }
      if (node.body && (node.body as AcornNode).type === "BlockStatement") {
        collectDirectScopeDecls(((node.body as AcornNode).body as AcornNode[]) ?? [], pushed);
      }
    } else if (node.type === "CatchClause") {
      pushed = new Set<string>();
      if (node.param) {
        const ids: AcornNode[] = [];
        collectPatternIdentifiers(node.param as AcornNode, ids);
        for (const id of ids) if (typeof id.name === "string") pushed.add(id.name);
      }
    } else if (
      node.type === "ForStatement" ||
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      pushed = new Set<string>();
      const initNode = (node.init ?? node.left) as AcornNode | undefined;
      if (initNode && initNode.type === "VariableDeclaration") {
        collectDirectScopeDecls([initNode], pushed);
      }
    }

    if (pushed) {
      for (const n of pushed) allCellNestedDecls.add(n);
      nestedStack.push(pushed);
    }
    try {
      for (const [k, v] of Object.entries(node)) {
        if (k === "loc" || k === "start" || k === "end") continue;
        if (Array.isArray(v)) {
          for (const item of v) {
            if (item && typeof item === "object" && "type" in item) walkForKeepScopes(item as AcornNode, nestedStack);
          }
        } else if (v && typeof v === "object" && "type" in v) {
          walkForKeepScopes(v as AcornNode, nestedStack);
        }
      }
    } finally {
      if (pushed) nestedStack.pop();
    }
  };
  for (const stmt of userStmts) walkForKeepScopes(stmt, []);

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
    .map(([name, kind]) => `if (!__cm_has || __cm_has(${JSON.stringify(name)})) __cm_set(${JSON.stringify(name)}, ${name}, ${JSON.stringify(kind)});`);

  const publishNewStmts = declaredBindings.map(
    (d) => `try { __cm_set(${JSON.stringify(d.name)}, ${d.name}, ${JSON.stringify(d.kind)}); __cm_pub.push(${JSON.stringify(d.name)}); } catch {}`,
  );

  const publishBody = `const __cm_pub = []; ${[...writeBackStmts, ...publishNewStmts].join(" ")} return __cm_pub;`;
  const headerParts = [
    '((__cm_g, __cm_def, __cm_get, __cm_set, __cm_has) => (async () => { "use strict";',
    ...importStmts,
    `__cm_def(__cm_g, "__cellPublish", { value: () => { ${publishBody} }, configurable: true, writable: true, enumerable: false });`,
  ];
  const singleLineHeader = headerParts.join(" ");

  const wrappedSource = `${singleLineHeader}\n${bodySource}\n;})())(globalThis, Object.defineProperty, globalThis.__cm_get, globalThis.__cm_set, globalThis.__cm_has)`;

  return {
    wrappedSource,
    declaredBindings,
    shadowedHostGlobals,
    importedNames: importedEntries.map(([name]) => name),
    lintWarnings,
    hasTailReturnRewrite,
    tailReturnUserLine,
    ...(tsTranspiledBody !== undefined ? { tsTranspiledBody } : {}),
    keepCallShadows,
  };
}

export const CELL_WRAPPER_HASH = createHash("sha256")
  .update(wrapCellSource.toString())
  .update(stripPostludeRawBlocks.toString())
  .digest("hex");
