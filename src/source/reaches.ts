import * as acorn from "acorn";

export type ReachesToolsResult = "all" | string[];

const PARSE_PREFIX = '(async () => { "use strict";\n';
const PARSE_SUFFIX = "\n;})()";
const DYNAMIC_DISCOVERY_CALLS = new Set(["searchTools", "describeNamespace"]);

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

/**
 * Normalizes an MCP server name to Pi's built-in MCP tool prefix (`mcp__<normalized>`).
 * Mirrors `pi-mcp/naming.js` (`-` -> `_`).
 */
export function normalizeMcpReachPrefix(serverName: string): string {
  return `mcp__${serverName.replace(/-/g, "_")}`;
}

/**
 * Statically extracts tools and MCP server prefixes referenced by a codemode script.
 * Returns `"all"` ONLY when dynamic discovery (`searchTools`, `ALL_TOOLS`, computed `tools[expr]`,
 * or non-literal `mcp(expr)`) makes reach statically undecidable.
 */
export function extractReachesTools(jsSource: string): ReachesToolsResult {
  let program: AcornNode;
  try {
    program = acorn.parse(`${PARSE_PREFIX}${jsSource}${PARSE_SUFFIX}`, {
      ecmaVersion: "latest",
      sourceType: "script",
    }) as unknown as AcornNode;
  } catch {
    // Let normal cell execution report the real syntax error without forcing `"all"`.
    return [];
  }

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
        }
      }
    }

    if (node.type === "MemberExpression") {
      const obj = node.object as AcornNode | undefined;
      if (obj?.type === "Identifier" && obj.name === "tools") {
        const prop = node.property as AcornNode | undefined;
        if (node.computed === false && prop?.type === "Identifier") {
          reached.add(String(prop.name));
        } else if (node.computed === true) {
          const staticProp = getStaticStringValue(prop);
          if (staticProp !== null && staticProp.length > 0) {
            reached.add(staticProp);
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
