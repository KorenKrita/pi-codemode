import * as acorn from "acorn";
import { JS_BUILTIN_GLOBALS, tryStripTypeScriptBody } from "./cell-wrapper.ts";
import { HOST_GLOBAL_NAME_SET } from "./reserved.ts";

export type ReachesToolsResult = "all" | string[];

const PARSE_PREFIX = '(async () => { "use strict";\n';
const PARSE_SUFFIX = "\n;})()";
const DYNAMIC_DISCOVERY_CALLS = new Set(["searchTools", "describeNamespace"]);
const KNOWN_NON_OPAQUE_GLOBALS = new Set<string>([
  ...JS_BUILTIN_GLOBALS,
  ...[...HOST_GLOBAL_NAME_SET].filter((name) => name !== "personal"),
  "eval",
  "atob",
  "btoa",
  "structuredClone",
  "queueMicrotask",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
]);

interface AcornNode {
  type: string;
  [key: string]: unknown;
}

function getStaticStringValue(node: AcornNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral") {
    const exprs = (node.expressions as AcornNode[]) ?? [];
    const quasis = (node.quasis as AcornNode[]) ?? [];
    if (exprs.length === 0 && quasis.length === 1) {
      const val = quasis[0]!.value as { cooked?: string | null } | undefined;
      return typeof val?.cooked === "string" ? val.cooked : null;
    }
  }
  return null;
}

function collectPatternNames(pattern: AcornNode | null | undefined, out: Set<string>): void {
  if (!pattern || typeof pattern !== "object") return;
  switch (pattern.type) {
    case "Identifier":
      if (typeof pattern.name === "string") out.add(pattern.name);
      return;
    case "AssignmentPattern":
      collectPatternNames(pattern.left as AcornNode, out);
      return;
    case "RestElement":
      collectPatternNames(pattern.argument as AcornNode, out);
      return;
    case "ArrayPattern":
      for (const el of (pattern.elements as Array<AcornNode | null>) ?? []) {
        if (el) collectPatternNames(el, out);
      }
      return;
    case "ObjectPattern":
      for (const prop of (pattern.properties as AcornNode[]) ?? []) {
        if (prop.type === "RestElement") {
          collectPatternNames(prop.argument as AcornNode, out);
        } else {
          collectPatternNames(prop.value as AcornNode, out);
        }
      }
      return;
  }
}

/**
 * Normalizes an MCP server name to Pi's built-in MCP tool prefix (`mcp__<normalized>`).
 * Mirrors `pi-mcp/naming.js` (`-` -> `_`).
 */
export function normalizeMcpReachPrefix(serverName: string): string {
  return `mcp__${serverName.replace(/-/g, "_")}`;
}

/**
 * Normalizes a literal tool name accessed on `tools[...]` when it uses Pi's MCP naming prefix.
 */
function normalizeStaticToolReachName(toolName: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (m) {
    return `mcp__${m[1]!.replace(/-/g, "_")}__${m[2]!}`;
  }
  return toolName;
}

/**
 * Statically extracts tools and MCP server prefixes referenced by a codemode script.
 * Returns `"all"` when dynamic discovery (`searchTools`, `ALL_TOOLS`, computed `tools[expr]`,
 * non-literal `mcp(expr)`, or opaque historical/kept helper calls) makes reach statically undecidable.
 */
export function extractReachesTools(jsSource: string): ReachesToolsResult {
  let program: AcornNode;
  try {
    program = acorn.parse(`${PARSE_PREFIX}${jsSource}${PARSE_SUFFIX}`, {
      ecmaVersion: "latest",
      sourceType: "script",
    }) as unknown as AcornNode;
  } catch {
    const stripped = tryStripTypeScriptBody(jsSource);
    if (stripped === null) {
      // Let normal cell execution report the real syntax error without forcing `"all"`.
      return [];
    }
    try {
      program = acorn.parse(`${PARSE_PREFIX}${stripped}${PARSE_SUFFIX}`, {
        ecmaVersion: "latest",
        sourceType: "script",
      }) as unknown as AcornNode;
    } catch {
      return [];
    }
  }

  // Collect all declarations defined within this cell (variables, functions, classes, params, catch params)
  // so calls to local functions are not treated as opaque historical/kept helpers.
  const cellDeclaredNames = new Set<string>();
  const collectDecls = (node: AcornNode | null | undefined): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "VariableDeclaration") {
      for (const decl of (node.declarations as AcornNode[]) ?? []) {
        collectPatternNames(decl.id as AcornNode, cellDeclaredNames);
      }
    } else if (
      (node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ClassDeclaration" ||
        node.type === "ClassExpression") &&
      node.id &&
      typeof (node.id as AcornNode).name === "string"
    ) {
      cellDeclaredNames.add((node.id as AcornNode).name as string);
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      for (const p of (node.params as AcornNode[]) ?? []) {
        collectPatternNames(p, cellDeclaredNames);
      }
    }
    if (node.type === "CatchClause" && node.param) {
      collectPatternNames(node.param as AcornNode, cellDeclaredNames);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object" && "type" in item) collectDecls(item as AcornNode);
        }
      } else if (value && typeof value === "object" && "type" in value) {
        collectDecls(value as AcornNode);
      }
    }
  };
  collectDecls(program);

  const reached = new Set<string>();
  let fallbackAll = false;

  const walk = (node: AcornNode | null | undefined, parent?: AcornNode, parentKey?: string): void => {
    if (!node || typeof node !== "object" || fallbackAll) return;

    if (node.type === "Identifier" && node.name === "ALL_TOOLS") {
      // Ignore non-computed property keys like `obj.ALL_TOOLS` or `{ ALL_TOOLS: 1 }`.
      const isPropertyName =
        (parent?.type === "MemberExpression" && parent.computed === false && parentKey === "property") ||
        (parent?.type === "Property" && parent.computed === false && parentKey === "key");
      if (!isPropertyName) {
        fallbackAll = true;
        return;
      }
    }

    if (node.type === "CallExpression") {
      const callee = node.callee as AcornNode | undefined;
      if (callee?.type === "Identifier") {
        const name = String(callee.name);
        if (DYNAMIC_DISCOVERY_CALLS.has(name)) {
          fallbackAll = true;
          return;
        }
        if (name === "mcp") {
          const args = (node.arguments as AcornNode[]) ?? [];
          const firstArg = args[0];
          const staticName = getStaticStringValue(firstArg);
          if (staticName !== null && staticName.length > 0) {
            reached.add(normalizeMcpReachPrefix(staticName));
          } else {
            fallbackAll = true;
            return;
          }
        } else if (!cellDeclaredNames.has(name) && !KNOWN_NON_OPAQUE_GLOBALS.has(name)) {
          // Calling a helper not declared in this cell (e.g. kept helper or prior-cell binding)
          // may reach arbitrary MCP tools dynamically.
          fallbackAll = true;
          return;
        }
      } else if (callee?.type === "MemberExpression") {
        const obj = callee.object as AcornNode | undefined;
        if (obj?.type === "Identifier" && obj.name === "personal") {
          fallbackAll = true;
          return;
        }
      }
    }

    if (node.type === "MemberExpression") {
      const obj = node.object as AcornNode | undefined;
      if (obj?.type === "Identifier" && obj.name === "tools") {
        const prop = node.property as AcornNode | undefined;
        if (node.computed === false && prop?.type === "Identifier") {
          reached.add(normalizeStaticToolReachName(String(prop.name)));
        } else if (node.computed === true) {
          const staticProp = getStaticStringValue(prop);
          if (staticProp !== null && staticProp.length > 0) {
            reached.add(normalizeStaticToolReachName(staticProp));
          } else {
            fallbackAll = true;
            return;
          }
        }
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object" && "type" in item) {
            walk(item as AcornNode, node, key);
            if (fallbackAll) return;
          }
        }
      } else if (value && typeof value === "object" && "type" in value) {
        walk(value as AcornNode, node, key);
        if (fallbackAll) return;
      }
    }
  };

  walk(program);
  if (fallbackAll) return "all";
  return Array.from(reached).sort();
}