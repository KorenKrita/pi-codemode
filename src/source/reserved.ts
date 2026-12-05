/**
 * Single source of truth for host-owned sandbox globals.
 *
 * Used both by the compile-time reserved-name guard (`src/source/cell-wrapper.ts`)
 * and by the VM bootstrap (`src/runtime/`) when defining non-writable,
 * non-configurable globals.
 */
export const HOST_GLOBAL_NAMES = [
  "text",
  "image",
  "tools",
  "mcp",
  "$",
  "read",
  "edit",
  "write",
  "modify",
  "grep",
  "find",
  "ffind",
  "preview",
  "table",
  "diff",
  "_",
  "vars",
  "forget",
  "recycle",
  "ask",
  "advisor",
  "new_context",
  "keep",
  "jobs",
  "job",
  "undo",
  "trash",
  "store",
  "load",
  "models",
  "page",
  "session",
  "curate",
  "help",
  "raw",
  "console",
  "sleep",
  "exit",
  "searchTools",
  "describeTool",
  "describeNamespace",
  "ALL_TOOLS",
  "personal",
  "notes",
  "history",
] as const;

export const HOST_GLOBAL_NAME_SET: ReadonlySet<string> = new Set(HOST_GLOBAL_NAMES);

export function isReservedHostName(name: string): boolean {
  return name.startsWith("__") || HOST_GLOBAL_NAME_SET.has(name);
}
