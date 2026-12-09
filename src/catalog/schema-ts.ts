function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function comment(value: string): string {
  return value.trim().replace(/\s+/g, " ").replace(/\*\//g, "* /");
}

function identifier(value: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(value);
}

function propertyName(name: string): string {
  return identifier(name) ? name : JSON.stringify(name);
}

function literal(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(literal).join(", ")}]`;
  const obj = record(value);
  if (obj) return `{ ${Object.keys(obj).sort().map((key) => `${propertyName(key)}: ${literal(obj[key])}`).join("; ")} }`;
  return JSON.stringify(value) ?? "unknown";
}

function union(types: string[]): string {
  if (types.includes("unknown")) return "unknown";
  return [...new Set(types.filter((type) => type !== "never"))].join(" | ") || "never";
}

function isOpaqueField(schema: unknown): boolean {
  const rec = record(schema);
  if (!rec) return true;
  if (rec.type === "object" && (!rec.properties || Object.keys(record(rec.properties) ?? {}).length === 0)) return true;
  if (!rec.type && !rec.properties && !rec.enum && !rec.const && !rec.anyOf && !rec.oneOf && !rec.allOf && !rec.items) return true;
  return false;
}

function compactComment(value: string, maxLen = 100): string {
  const c = comment(value);
  // Prefer the first sentence when compacting so signatureOnly stays meaningfully tighter than argsOnly.
  let first = c;
  const re = /(?:[.!?](?=\s|$)|[。！？])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(c)) !== null) {
    const before = c.slice(Math.max(0, m.index - 6), m.index + 1).toLowerCase();
    if (/(?:^|[\s(—–-])(?:e\.g\.|i\.e\.|etc\.|vs\.)$/.test(before)) continue;
    first = c.slice(0, m.index + 1);
    break;
  }
  if (first.length <= maxLen) return first;
  let cut = first.slice(0, maxLen - 1);
  const sp = cut.lastIndexOf(" ");
  if (sp > Math.floor(maxLen * 0.6)) cut = cut.slice(0, sp);
  return `${cut.replace(/[,:;(\s-]+$/, "")}…`;
}

function isConstraintOnlyBranch(option: unknown): boolean {
  const rec = record(option);
  if (!rec) return false;
  return (
    rec.type === undefined &&
    rec.properties === undefined &&
    rec.additionalProperties === undefined &&
    rec.patternProperties === undefined &&
    rec.enum === undefined &&
    !Object.hasOwn(rec, "const") &&
    rec.items === undefined &&
    rec.prefixItems === undefined &&
    rec.anyOf === undefined &&
    rec.oneOf === undefined &&
    rec.allOf === undefined
  );
}

function summarizeRequiredAlternatives(alternatives: unknown[], kind: "anyOf" | "oneOf"): string | null {
  const groups: string[] = [];
  for (const alt of alternatives) {
    const rec = record(alt);
    if (!rec || !Array.isArray(rec.required)) return null;
    const reqs = rec.required.filter((k): k is string => typeof k === "string" && k.length > 0);
    if (reqs.length === 0) return null;
    groups.push(reqs.length === 1 ? reqs[0]! : `(${reqs.join(" & ")})`);
  }
  if (groups.length === 0) return null;
  const prefix = kind === "oneOf" ? "Requires exactly one of" : "Requires at least one of";
  return `${prefix}: ${groups.join(" | ")}`;
}

function mergeParentObjectIntoBranch(
  parent: Record<string, unknown>,
  option: unknown,
): unknown {
  const opt = record(option);
  if (!opt) return option;
  if (opt.type !== undefined && opt.type !== "object") return option;
  const parentProps = record(parent.properties) ?? {};
  const branchProps = record(opt.properties) ?? {};
  const parentReq = Array.isArray(parent.required) ? parent.required.filter((k): k is string => typeof k === "string") : [];
  const branchReq = Array.isArray(opt.required) ? opt.required.filter((k): k is string => typeof k === "string") : [];
  const mergedReq = [...new Set([...parentReq, ...branchReq])];
  return {
    ...opt,
    type: opt.type ?? parent.type ?? "object",
    properties: { ...parentProps, ...branchProps },
    ...(mergedReq.length > 0 ? { required: mergedReq } : {}),
    ...(opt.additionalProperties === undefined && parent.additionalProperties !== undefined
      ? { additionalProperties: parent.additionalProperties }
      : {}),
  };
}

function renderObject(
  schema: Record<string, unknown>,
  depth: number,
  commentMode: "all" | "compact" | "opaque" | "none",
  constraintNote?: string | null,
): string {
  const properties = record(schema.properties) ?? {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const keys = [...new Set([...Object.keys(properties), ...[...required].filter((key): key is string => typeof key === "string")])].sort();
  const extra = schema.additionalProperties;
  if (!keys.length) {
    const patternProps = record(schema.patternProperties);
    if (patternProps && (extra === undefined || extra === false)) {
      const patternValues = Object.values(patternProps);
      if (patternValues.length > 0) {
        const rendered = union(patternValues.map((v) => render(v, depth, commentMode)));
        return `Record<string, ${rendered}>`;
      }
    }
    return `Record<string, ${extra === false ? "never" : render(extra, depth, commentMode)}>`;
  }
  const indent = "  ".repeat(depth + 1);
  const lines: string[] = [];
  if (constraintNote && commentMode !== "none") {
    lines.push(`${indent}/* ${comment(constraintNote)} */`);
  }
  lines.push(...keys.flatMap((key) => {
    const field = properties[key];
    const description = record(field)?.description;
    const showComment =
      typeof description === "string" &&
      comment(description) &&
      (commentMode === "all" || commentMode === "compact" || (commentMode === "opaque" && isOpaqueField(field)));
    return [
      ...(showComment
        ? [`${indent}/** ${commentMode === "compact" ? compactComment(description, 100) : commentMode === "opaque" ? compactComment(description, 120) : comment(description)} */`]
        : []),
      `${indent}${propertyName(key)}${required.has(key) ? "" : "?"}: ${render(field, depth + 1, commentMode)};`,
    ];
  }));
  if (extra === true) {
    lines.push(`${indent}[key: string]: unknown;`);
  } else if (record(extra)) {
    // An index signature would also constrain the named properties in TypeScript.
    lines.push(`${indent}/** Additional properties: ${comment(render(extra, depth + 1, commentMode))} */`);
  }
  return `{\n${lines.join("\n")}\n${"  ".repeat(depth)}}`;
}

const MAX_ENUM_LITERALS = 10;

function renderEnum(values: unknown[]): string {
  const unique = [...new Set(values.map(literal))];
  if (unique.length <= MAX_ENUM_LITERALS) return union(unique);
  const head = unique.slice(0, 8).join(" | ");
  return `${head} | string /* +${unique.length - 8} more enum values; call describeTool.schema(name) */`;
}

const PRIORITY_RETURN_KEYS = new Set([
  "id",
  "title",
  "name",
  "path",
  "workspaceRoot",
  "status",
  "state",
  "type",
  "url",
  "text",
  "items",
  "projects",
  "threads",
  "results",
  "message",
  "error",
]);

function summarizeLargeReturnObject(schema: unknown): string | null {
  const rec = record(schema);
  if (!rec) return null;
  const props = record(rec.properties);
  if (!props) return null;
  const keys = Object.keys(props).sort((a, b) => {
    const ap = PRIORITY_RETURN_KEYS.has(a) ? 0 : 1;
    const bp = PRIORITY_RETURN_KEYS.has(b) ? 0 : 1;
    return ap !== bp ? ap - bp : a < b ? -1 : a > b ? 1 : 0;
  });
  if (keys.length === 0) return null;
  const preview = keys.slice(0, 6).join(", ");
  const more = keys.length > 6 ? `, ... /* +${keys.length - 6} fields; call describeTool(name) for full return type */` : "";
  return `{ ${preview}${more} }`;
}

function render(value: unknown, depth: number, commentMode: "all" | "compact" | "opaque" | "none" = "all"): string {
  if (value === false) return "never";
  const schema = record(value);
  if (!schema) return "unknown";
  if (Object.hasOwn(schema, "const")) return literal(schema.const);
  if (Array.isArray(schema.enum)) return renderEnum(schema.enum);
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives)) {
    const parentProps = record(schema.properties);
    const hasParentProps = Boolean(parentProps && Object.keys(parentProps).length > 0);
    if (hasParentProps && alternatives.length > 0) {
      if (alternatives.every(isConstraintOnlyBranch)) {
        const kind = Array.isArray(schema.anyOf) ? "anyOf" : "oneOf";
        return renderObject(schema, depth, commentMode, summarizeRequiredAlternatives(alternatives, kind));
      }
      return union(
        alternatives.map((option) =>
          render(mergeParentObjectIntoBranch(schema, option), depth, commentMode),
        ),
      );
    }
    return union(alternatives.map((option) => render(option, depth, commentMode)));
  }
  if (Array.isArray(schema.allOf)) {
    const types = schema.allOf.map((part) => render(part, depth, commentMode));
    if (types.includes("never")) return "never";
    return types.filter((type) => type !== "unknown").map((type) => `(${type})`).join(" & ") || "unknown";
  }
  if (Array.isArray(schema.type)) return union(schema.type.map((type) => render({ ...schema, type }, depth, commentMode)));
  const type = schema.type ?? (schema.properties || schema.additionalProperties !== undefined
    ? "object" : schema.items || schema.prefixItems ? "array" : undefined);
  switch (type) {
    case "object": return renderObject(schema, depth, commentMode);
    case "array": {
      const tuple = Array.isArray(schema.prefixItems) ? schema.prefixItems : Array.isArray(schema.items) ? schema.items : undefined;
      if (tuple) {
        const min = typeof schema.minItems === "number" ? schema.minItems : 0;
        const max = typeof schema.maxItems === "number" ? schema.maxItems : Infinity;
        const tail = Array.isArray(schema.items) ? schema.additionalItems : schema.items;
        const items = tuple.slice(0, max).map((item, i) => {
          const t = render(item, depth, commentMode);
          return i < min ? t : `(${t})?`;
        });
        if (tail !== false && max > tuple.length) items.push(`...Array<${render(tail, depth, commentMode)}>`);
        return `[${items.join(", ")}]`;
      }
      return `Array<${render(schema.items, depth, commentMode)}>`;
    }
    case "integer": return "number";
    case "string":
    case "number":
    case "boolean":
    case "null": return String(type);
    default: return "unknown";
  }
}

const MCP_ENVELOPE_KEYS = new Set(["content", "isError", "_meta"]);

function isContentBlockArraySchema(schema: unknown): boolean {
  const rec = record(schema);
  if (!rec) return false;
  const isArrayType =
    rec.type === "array" ||
    (Array.isArray(rec.type) && rec.type.includes("array")) ||
    rec.items !== undefined ||
    Array.isArray(rec.prefixItems);
  if (!isArrayType) return false;
  // Exclude arrays of primitives (e.g. string[]), which runtime unwrapToolOutcome never unwraps.
  const firstItem = Array.isArray(rec.prefixItems) ? record(rec.prefixItems[0]) : record(rec.items);
  if (firstItem && typeof firstItem.type === "string" && firstItem.type !== "object") {
    return false;
  }
  return true;
}

function unwrapMcpOutputSchema(
  _toolName: string,
  schema: unknown,
): { kind: "schema"; value: unknown } | { kind: "unwrapped_envelope" } {
  const rec = record(schema);
  const props = rec ? record(rec.properties) : undefined;
  if (props && "content" in props) {
    if ("structuredContent" in props && props.structuredContent !== undefined) {
      return { kind: "schema", value: props.structuredContent };
    }
    const keys = Object.keys(props);
    if (isContentBlockArraySchema(props.content) && keys.length > 0 && keys.every((k) => MCP_ENVELOPE_KEYS.has(k))) {
      return { kind: "unwrapped_envelope" };
    }
  }
  return { kind: "schema", value: schema };
}

export interface FormatSchemaTsOptions {
  signatureOnly?: boolean;
  argsOnly?: boolean;
}

export function formatJsonSchemaAsTs(
  toolName: string,
  description: string,
  parametersSchema: unknown,
  outputSchema?: unknown,
  opts?: FormatSchemaTsOptions,
): string {
  const argsOnly = Boolean(opts?.argsOnly);
  const signatureOnly = Boolean(opts?.signatureOnly) || argsOnly;
  const doc = signatureOnly ? "" : comment(description);
  const argCommentMode = argsOnly ? "all" : signatureOnly ? "compact" : "all";
  let ret: string;
  if (argsOnly) {
    ret = outputSchema === undefined ? "unknown" : "unknown /* omitted; argsOnly */";
  } else if (outputSchema === undefined) {
    ret = toolName.startsWith("mcp__") ? "unknown /* unwrapped MCP object or string */" : "unknown";
  } else {
    const unwrapped = unwrapMcpOutputSchema(toolName, outputSchema);
    if (unwrapped.kind === "unwrapped_envelope") {
      ret = "unknown /* unwrapped MCP object or string */";
    } else {
      const fullRet = render(unwrapped.value, 1, signatureOnly ? "none" : "all");
      if (signatureOnly && fullRet.split("\n").length > 8) {
        ret = summarizeLargeReturnObject(unwrapped.value) ?? fullRet;
      } else {
        ret = fullRet;
      }
    }
  }
  return `${doc ? `/** ${doc} */\n` : ""}declare const tools: {\n  ${propertyName(toolName)}(args: ${render(parametersSchema, 1, argCommentMode)}): Promise<${ret}>;\n};`;
}
