import {
  namespaceName,
  scriptToolName,
  type CatalogNamespace,
  type CatalogNamespaceLookup,
  type LoadoutToolInfo,
} from "./loadout.ts";

function serverName(namespace: string): string {
  return namespace.replace(/^mcp__/, "");
}

/**
 * Infers an implicit MCP namespace (`mcp__<server>`) from standard `mcp__<server>__<method>`
 * tool names when the host catalog's `getNamespace` lookup omits namespace metadata.
 */
export function inferMcpNamespace(toolName: string, info: CatalogNamespace | undefined): CatalogNamespace | undefined {
  if (namespaceName(info)) return info;
  if (!toolName.startsWith("mcp__")) return undefined;
  const sep = toolName.indexOf("__", 5);
  if (sep <= 5 || sep + 2 >= toolName.length) return undefined;
  const server = toolName.slice(5, sep);
  return { name: `mcp__${server}`, aliases: [server] };
}

export class McpAmbiguousServerError extends Error {
  constructor(query: string, readonly namespaces: readonly string[]) {
    super(`Ambiguous MCP server ${JSON.stringify(query)}: ${namespaces.join(", ")}`);
    this.name = "McpAmbiguousServerError";
  }
}

export class McpAmbiguousMethodError extends Error {
  constructor(readonly namespace: string, query: string, readonly methods: readonly string[]) {
    super(`Ambiguous MCP method ${JSON.stringify(query)} in ${namespace}: ${methods.join(", ")}; use $call with an exact name.`);
    this.name = "McpAmbiguousMethodError";
  }
}

export interface McpServerResolution {
  namespace: string;
  description?: string;
  instructions?: string;
  $tools(): string[];
  resolveMethod(name: string): LoadoutToolInfo | undefined;
  $call(exactName: string): LoadoutToolInfo | undefined;
}

/** Resolve against the supplied live catalog; this layer never executes a tool. */
export function resolveMcpServerTools(
  serverQuery: string,
  callableTools: readonly LoadoutToolInfo[],
  getNamespace: CatalogNamespaceLookup,
): McpServerResolution | undefined {
  const wanted = scriptToolName(serverName(serverQuery));
  const allByNamespace = new Map<string, { tools: LoadoutToolInfo[]; description?: string; instructions?: string }>();
  const matchedNamespaces = new Set<string>();
  for (const tool of callableTools) {
    const info = inferMcpNamespace(tool.name, getNamespace(tool.name));
    const namespace = namespaceName(info);
    if (!namespace) continue;
    let group = allByNamespace.get(namespace);
    if (!group) {
      group = {
        tools: [tool],
        ...(typeof info === "object" ? { description: info.description, instructions: info.instructions } : {}),
      };
      allByNamespace.set(namespace, group);
    } else {
      group.tools.push(tool);
      if (typeof info === "object") {
        if (!group.description && info.description) group.description = info.description;
        if (!group.instructions && info.instructions) group.instructions = info.instructions;
      }
    }
    const aliases = typeof info === "object" ? (info.aliases ?? []) : [];
    if ([namespace, ...aliases].some((name) => scriptToolName(serverName(name)) === wanted)) {
      matchedNamespaces.add(namespace);
    }
  }
  if (matchedNamespaces.size > 1) throw new McpAmbiguousServerError(serverQuery, [...matchedNamespaces].sort());
  const firstNamespace = matchedNamespaces.values().next().value;
  if (!firstNamespace) return undefined;
  const namespace: string = firstNamespace;

  const { tools, description, instructions } = allByNamespace.get(namespace)!;
  const prefix = `mcp__${serverName(namespace)}__`;
  const methods = new Map<string, LoadoutToolInfo[]>();
  for (const tool of tools) {
    const candidate = tool.name.slice(0, prefix.length);
    const method = scriptToolName(candidate) === scriptToolName(prefix)
      ? tool.name.slice(prefix.length)
      : tool.name;
    const group = methods.get(method);
    if (!group) methods.set(method, [tool]);
    else if (!group.some(({ name }) => name === tool.name)) group.push(tool);
  }
  const names = [...methods.keys()].sort();
  function exact(method: string): LoadoutToolInfo | undefined {
    const tools = methods.get(method);
    if (tools && tools.length > 1) {
      throw new McpAmbiguousMethodError(namespace, method, tools.map(({ name }) => name).sort());
    }
    return tools?.[0];
  }
  return {
    namespace,
    ...(description ? { description } : {}),
    ...(instructions ? { instructions } : {}),
    $tools: () => [...names],
    $call: exact,
    resolveMethod(name) {
      const alias = scriptToolName(name);
      const matching = names.filter((method) => scriptToolName(method) === alias);
      if (matching.length > 1) throw new McpAmbiguousMethodError(namespace, name, matching);
      return matching[0] === undefined ? undefined : exact(matching[0]);
    },
  };
}
