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

function renderObject(schema: Record<string, unknown>, depth: number, includeComments: boolean): string {
  const properties = record(schema.properties) ?? {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const keys = [...new Set([...Object.keys(properties), ...[...required].filter((key): key is string => typeof key === "string")])].sort();
  const extra = schema.additionalProperties;
  if (!keys.length) {
    return `Record<string, ${extra === false ? "never" : render(extra, depth, includeComments)}>`;
  }
  const indent = "  ".repeat(depth + 1);
  const lines = keys.flatMap((key) => {
    const field = properties[key];
    const description = record(field)?.description;
    return [
      ...(includeComments && typeof description === "string" && comment(description) ? [`${indent}/** ${comment(description)} */`] : []),
      `${indent}${propertyName(key)}${required.has(key) ? "" : "?"}: ${render(field, depth + 1, includeComments)};`,
    ];
  });
  if (extra === true) {
    lines.push(`${indent}[key: string]: unknown;`);
  } else if (record(extra)) {
    // An index signature would also constrain the named properties in TypeScript.
    lines.push(`${indent}/** Additional properties: ${comment(render(extra, depth + 1, includeComments))} */`);
  }
  return `{\n${lines.join("\n")}\n${"  ".repeat(depth)}}`;
}

const MAX_ENUM_LITERALS = 10;

function renderEnum(values: unknown[]): string {
  const unique = [...new Set(values.map(literal))];
  if (unique.length <= MAX_ENUM_LITERALS) return union(unique);
  const head = unique.slice(0, 8).join(" | ");
  return `${head} | string /* +${unique.length - 8} more enum values */`;
}

function render(value: unknown, depth: number, includeComments = true): string {
  if (value === false) return "never";
  const schema = record(value);
  if (!schema) return "unknown";
  if (Object.hasOwn(schema, "const")) return literal(schema.const);
  if (Array.isArray(schema.enum)) return renderEnum(schema.enum);
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives)) return union(alternatives.map((option) => render(option, depth, includeComments)));
  if (Array.isArray(schema.allOf)) {
    const types = schema.allOf.map((part) => render(part, depth, includeComments));
    if (types.includes("never")) return "never";
    return types.filter((type) => type !== "unknown").map((type) => `(${type})`).join(" & ") || "unknown";
  }
  if (Array.isArray(schema.type)) return union(schema.type.map((type) => render({ ...schema, type }, depth, includeComments)));
  const type = schema.type ?? (schema.properties || schema.additionalProperties !== undefined
    ? "object" : schema.items || schema.prefixItems ? "array" : undefined);
  switch (type) {
    case "object": return renderObject(schema, depth, includeComments);
    case "array": {
      const tuple = Array.isArray(schema.prefixItems) ? schema.prefixItems : Array.isArray(schema.items) ? schema.items : undefined;
      if (tuple) {
        const min = typeof schema.minItems === "number" ? schema.minItems : 0;
        const max = typeof schema.maxItems === "number" ? schema.maxItems : Infinity;
        const tail = Array.isArray(schema.items) ? schema.additionalItems : schema.items;
        const items = tuple.slice(0, max).map((item, i) => {
          const t = render(item, depth, includeComments);
          return i < min ? t : `(${t})?`;
        });
        if (tail !== false && max > tuple.length) items.push(`...Array<${render(tail, depth, includeComments)}>`);
        return `[${items.join(", ")}]`;
      }
      return `Array<${render(schema.items, depth, includeComments)}>`;
    }
    case "integer": return "number";
    case "string":
    case "number":
    case "boolean":
    case "null": return String(type);
    default: return "unknown";
  }
}

function unwrapMcpOutputSchema(schema: unknown): unknown {
  const rec = record(schema);
  const props = rec ? record(rec.properties) : undefined;
  if (props && "content" in props && "structuredContent" in props && props.structuredContent !== undefined) {
    return props.structuredContent;
  }
  return schema;
}

export interface FormatSchemaTsOptions {
  signatureOnly?: boolean;
}

export function formatJsonSchemaAsTs(
  toolName: string,
  description: string,
  parametersSchema: unknown,
  outputSchema?: unknown,
  opts?: FormatSchemaTsOptions,
): string {
  const signatureOnly = Boolean(opts?.signatureOnly);
  const doc = signatureOnly ? "" : comment(description);
  const ret = outputSchema === undefined ? "unknown" : render(unwrapMcpOutputSchema(outputSchema), 1, !signatureOnly);
  return `${doc ? `/** ${doc} */\n` : ""}declare const tools: {\n  ${propertyName(toolName)}(args: ${render(parametersSchema, 1, !signatureOnly)}): Promise<${ret}>;\n};`;
}
