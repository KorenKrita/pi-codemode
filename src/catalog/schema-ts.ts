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
  "thread",
  "threadId",
  "results",
  "message",
  "error",
  "next",
  "nodes",
  "turns",
  "matches",
  "branches",
  "activeLeaf",
  "nextOffset",
  "truncated",
  "tasks",
  "htmlRender",
  "link",
  "childThreadId",
  "taskId",
  "ok",
  "seq",
  "count",
  "hasMore",
  "nextCursor",
  "nextPosition",
  "earlierPosition",
  "scheduledTaskId",
  "providers",
  "output",
  "summary",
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

export interface CompactToolSignatureInput {
  toolName: string;
  callExpr: string;
  /** When set, formats invocation as `${callExpr}(${JSON.stringify(exactCallMethod)}, ...)` (for MCP `$call`). */
  exactCallMethod?: string;
  parameters?: unknown;
  outputSchema?: unknown;
  adapter?: {
    kind: "direct" | "terminal" | "barrier";
    positionalArgKey?: string;
    positionalArgs?: readonly string[];
  };
  summary?: string;
  maxObjectKeys?: number;
  maxReturnKeys?: number;
}

function isPlainPrimitiveSchema(schema: unknown): boolean {
  const rec = record(schema);
  if (!rec) return false;
  if (Object.hasOwn(rec, "const") || Array.isArray(rec.enum)) return false;
  if (Array.isArray(rec.anyOf) || Array.isArray(rec.oneOf) || Array.isArray(rec.allOf)) return false;
  return rec.type === "string" || rec.type === "number" || rec.type === "integer" || rec.type === "boolean";
}

function extractLiteralUnion(alternatives: unknown[]): unknown[] | null {
  const values: unknown[] = [];
  for (const alt of alternatives) {
    const rec = record(alt);
    if (!rec) return null;
    if (Object.hasOwn(rec, "const")) {
      values.push(rec.const);
      continue;
    }
    if (Array.isArray(rec.enum) && rec.enum.length > 0) {
      values.push(...rec.enum);
      continue;
    }
    return null;
  }
  return values.length > 0 ? values : null;
}

function renderCompactEnum(values: unknown[]): string {
  const unique = [...new Set(values.map(literal))];
  const joined = unique.join(" | ");
  if (unique.length <= 4 && joined.length <= 44) return joined;
  return `${unique.slice(0, 3).join(" | ")} | ...`;
}

function hasRequiredAlternativeConstraint(schema: Record<string, unknown>): boolean {
  const alts = schema.anyOf ?? schema.oneOf;
  if (!Array.isArray(alts) || alts.length === 0) return false;
  return alts.every((alt) => {
    const rec = record(alt);
    return Boolean(rec && Array.isArray(rec.required) && rec.required.some((k) => typeof k === "string" && k.length > 0));
  });
}

function renderCompactObjectInline(
  schema: Record<string, unknown>,
  depth: number,
  maxKeys: number,
  skipKeys?: ReadonlySet<string>,
): { text: string; keyCount: number; hasRequired: boolean } {
  const baseProps = new Map<string, unknown[]>();
  const altProps = new Map<string, unknown[]>();
  const keyOrder: string[] = [];
  const pushProp = (target: Map<string, unknown[]>, k: string, v: unknown): void => {
    let list = target.get(k);
    if (!list) {
      list = [];
      target.set(k, list);
      keyOrder.push(k);
    }
    list.push(v);
  };
  const directProps = record(schema.properties);
  if (directProps) {
    for (const [k, v] of Object.entries(directProps)) pushProp(baseProps, k, v);
  }
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : [],
  );
  const branchRequiredAny = new Set<string>();

  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      const partRec = record(part);
      if (!partRec) continue;
      const partProps = record(partRec.properties);
      if (partProps) {
        for (const [k, v] of Object.entries(partProps)) pushProp(baseProps, k, v);
      }
      if (Array.isArray(partRec.required)) {
        for (const k of partRec.required) if (typeof k === "string") required.add(k);
      }
    }
  }

  const alts = schema.anyOf ?? schema.oneOf;
  const altCount = Array.isArray(alts) ? alts.length : 0;
  if (Array.isArray(alts) && alts.length > 0) {
    const branchReqSets: Set<string>[] = [];
    for (const alt of alts) {
      const altRec = record(alt);
      if (!altRec) continue;
      const branchProps = record(altRec.properties);
      if (branchProps) {
        for (const [k, v] of Object.entries(branchProps)) pushProp(altProps, k, v);
      }
      const reqSet = new Set(
        Array.isArray(altRec.required) ? altRec.required.filter((k): k is string => typeof k === "string") : [],
      );
      for (const k of reqSet) branchRequiredAny.add(k);
      branchReqSets.push(reqSet);
    }
    if (branchReqSets.length === alts.length && branchReqSets.length > 0) {
      for (const k of branchReqSets[0]!) {
        if (branchReqSets.every((s) => s.has(k))) required.add(k);
      }
    }
  }

  const allKeys = [
    ...new Set([
      ...keyOrder,
      ...[...required],
      ...[...branchRequiredAny],
    ]),
  ].filter((k) => !skipKeys?.has(k));

  if (allKeys.length === 0) {
    return { text: "{}", keyCount: 0, hasRequired: false };
  }

  // Required keys first (preserving schema declaration order), then branch-required, then optional keys
  const reqKeys = allKeys.filter((k) => required.has(k));
  const branchReqKeys = allKeys.filter((k) => !required.has(k) && branchRequiredAny.has(k));
  const optKeys = allKeys.filter((k) => !required.has(k) && !branchRequiredAny.has(k));
  const ordered = [...reqKeys, ...branchReqKeys, ...optKeys];
  const limit = Math.max(reqKeys.length, maxKeys);
  const shown = ordered.slice(0, limit);
  const overflow = ordered.length - shown.length;

  const isObjBranch = (v: unknown): boolean => {
    const r = record(v);
    if (!r || Object.hasOwn(r, "const") || Array.isArray(r.enum)) return false;
    return r.type === "object" || (r.type === undefined && (record(r.properties) !== undefined || Array.isArray(r.required)));
  };

  const parts = shown.map((key) => {
    const isReq = required.has(key);
    const namePart = `${propertyName(key)}${isReq ? "" : "?"}`;
    const base = baseProps.get(key) ?? [];
    const alt = altProps.get(key) ?? [];

    // Fast path: single schema without cross-branch collision
    if (base.length <= 1 && alt.length === 0) {
      const single = base[0];
      if (!single || isPlainPrimitiveSchema(single)) return namePart;
      const t = renderCompactType(single, depth + 1);
      return !t || t === "unknown" ? namePart : `${namePart}: ${t}`;
    }
    if (base.length === 0 && alt.length === 1 && !(isReq && altCount > 1 && isObjBranch(alt[0]))) {
      const single = alt[0];
      if (!single || isPlainPrimitiveSchema(single)) return namePart;
      const t = renderCompactType(single, depth + 1);
      return !t || t === "unknown" ? namePart : `${namePart}: ${t}`;
    }

    // Multiple same-named schemas across allOf / anyOf / oneOf (A83)
    let typeText = "";
    if (base.length > 0 && alt.length > 0 && base.every(isObjBranch) && alt.every(isObjBranch)) {
      const altList = isReq && alt.length < altCount ? [...alt, { type: "object" }] : alt;
      typeText = depth + 1 >= 2 ? "object" : renderCompactObjectInline({ allOf: base, anyOf: altList }, depth + 1, 5).text;
    } else if (alt.length > 0) {
      const altList = isReq && alt.length < altCount && alt.some(isObjBranch) ? [...alt, { type: "object" }] : alt;
      const lits = extractLiteralUnion(altList);
      if (lits) {
        typeText = renderCompactEnum(lits);
      } else if (altList.every(isPlainPrimitiveSchema)) {
        const uniq = [...new Set(altList.map((s) => renderCompactType(s, depth + 1)))];
        typeText = uniq.length === 1 ? "" : uniq.join(" | ");
      } else {
        const rendered = [...new Set(altList.map((opt) => renderCompactType(opt, depth + 1)))].filter((t) => t !== "never");
        const joined = rendered.join(" | ");
        typeText =
          rendered.length <= 3 && joined.length <= 56
            ? joined
            : altList.every(isObjBranch)
              ? depth + 1 >= 2
                ? "object"
                : renderCompactObjectInline({ anyOf: altList }, depth + 1, 5).text
              : `${rendered.slice(0, 2).join(" | ")} | ...`;
      }
    } else if (base.every(isObjBranch)) {
      typeText = depth + 1 >= 2 ? "object" : renderCompactObjectInline({ allOf: base }, depth + 1, 5).text;
    } else if (base.every(isPlainPrimitiveSchema)) {
      const uniq = [...new Set(base.map((s) => renderCompactType(s, depth + 1)))];
      typeText = uniq.length === 1 ? "" : uniq.join(" & ");
    } else {
      typeText = [...new Set(base.map((s) => renderCompactType(s, depth + 1)).filter((t) => t !== "unknown"))].join(" & ");
    }
    return !typeText || typeText === "unknown" ? namePart : `${namePart}: ${typeText}`;
  });

  if (overflow > 0) parts.push(`... +${overflow}`);
  return {
    text: `{ ${parts.join(", ")} }`,
    keyCount: allKeys.length,
    hasRequired: reqKeys.length > 0,
  };
}

function renderCompactType(value: unknown, depth: number): string {
  if (value === false) return "never";
  const schema = record(value);
  if (!schema) return "unknown";
  if (Object.hasOwn(schema, "const")) return literal(schema.const);
  if (Array.isArray(schema.enum)) return renderCompactEnum(schema.enum);

  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives) && alternatives.length > 0) {
    const lits = extractLiteralUnion(alternatives);
    if (lits) return renderCompactEnum(lits);
    const parentProps = record(schema.properties);
    if (parentProps && Object.keys(parentProps).length > 0 && alternatives.every(isConstraintOnlyBranch)) {
      if (depth >= 2) return "object";
      return renderCompactObjectInline(schema, depth, 5).text;
    }
    const rendered = [...new Set(alternatives.map((opt) => renderCompactType(opt, depth)))].filter((t) => t !== "never");
    if (rendered.length === 0) return "unknown";
    const joined = rendered.join(" | ");
    if (rendered.length <= 3 && joined.length <= 56) return joined;
    return `${rendered.slice(0, 2).join(" | ")} | ...`;
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const parts = schema.allOf.map((p) => renderCompactType(p, depth)).filter((t) => t !== "unknown");
    return parts.length > 0 ? parts.join(" & ") : "unknown";
  }

  if (Array.isArray(schema.type)) {
    const types = schema.type.map((t) => (t === "integer" ? "number" : String(t)));
    return [...new Set(types)].join(" | ");
  }

  const type =
    schema.type ??
    (schema.properties || schema.additionalProperties !== undefined
      ? "object"
      : schema.items || schema.prefixItems
        ? "array"
        : undefined);

  switch (type) {
    case "array": {
      const tuple = Array.isArray(schema.prefixItems)
        ? schema.prefixItems
        : Array.isArray(schema.items)
          ? schema.items
          : undefined;
      if (tuple) {
        return `[${tuple.map((item) => renderCompactType(item, depth + 1)).join(", ")}]`;
      }
      const itemSchema = record(schema.items);
      if (!itemSchema) return "unknown[]";
      if (
        !Object.hasOwn(itemSchema, "const") &&
        !Array.isArray(itemSchema.enum) &&
        !Array.isArray(itemSchema.anyOf) &&
        !Array.isArray(itemSchema.oneOf)
      ) {
        if (itemSchema.type === "string") return "string[]";
        if (itemSchema.type === "number" || itemSchema.type === "integer") return "number[]";
        if (itemSchema.type === "boolean") return "boolean[]";
      }
      if (depth >= 2 && (itemSchema.type === "object" || itemSchema.properties)) return "Array<object>";
      const itemText = renderCompactType(itemSchema, depth);
      return itemText.includes("|") || itemText.includes("{") ? `Array<${itemText}>` : `${itemText}[]`;
    }
    case "object": {
      const props = record(schema.properties);
      if (props && Object.keys(props).length > 0) {
        if (depth >= 2) return "object";
        return renderCompactObjectInline(schema, depth, 5).text;
      }
      if (record(schema.additionalProperties)) {
        return `Record<string, ${renderCompactType(schema.additionalProperties, depth + 1)}>`;
      }
      return "object";
    }
    case "integer":
      return "number";
    case "string":
    case "number":
    case "boolean":
    case "null":
      return String(type);
    default:
      return "unknown";
  }
}

function summarizeReturnObjectKeys(rec: Record<string, unknown>, maxKeys: number): string | null {
  const props = record(rec.properties);
  if (!props) return null;
  const keys = Object.keys(props);
  if (keys.length === 0) return null;
  const indexByKey = new Map(keys.map((k, i) => [k, i]));
  const sorted = [...keys].sort((a, b) => {
    const ap = PRIORITY_RETURN_KEYS.has(a) ? 0 : 1;
    const bp = PRIORITY_RETURN_KEYS.has(b) ? 0 : 1;
    return ap !== bp ? ap - bp : (indexByKey.get(a) ?? 0) - (indexByKey.get(b) ?? 0);
  });
  const shown = sorted.slice(0, maxKeys);
  const more = sorted.length > maxKeys ? ", ..." : "";
  return `{ ${shown.join(", ")}${more} }`;
}

function renderCompactReturn(toolName: string, outputSchema: unknown, maxReturnKeys: number): string | null {
  const unwrapped = unwrapMcpOutputSchema(toolName, outputSchema);
  if (unwrapped.kind === "unwrapped_envelope") return null;
  const rec = record(unwrapped.value);
  if (!rec) return null;

  const objSummary = summarizeReturnObjectKeys(rec, maxReturnKeys);
  if (objSummary) return objSummary;

  const alts = rec.anyOf ?? rec.oneOf;
  if (Array.isArray(alts) && alts.length > 0 && alts.length <= 3) {
    const branches = alts
      .map((alt) => {
        const altRec = record(alt);
        return altRec ? summarizeReturnObjectKeys(altRec, Math.min(4, maxReturnKeys)) : null;
      })
      .filter((s): s is string => Boolean(s));
    if (branches.length === alts.length) {
      const joined = [...new Set(branches)].join(" | ");
      if (joined.length <= 96) return joined;
    }
  }

  const compact = renderCompactType(rec, 1);
  if (!compact || compact === "unknown" || compact === "object") return null;
  return compact.length <= 64 ? compact : null;
}

export function formatCompactToolSignature(input: CompactToolSignatureInput): string {
  const maxObjectKeys = input.maxObjectKeys ?? 10;
  const maxReturnKeys = input.maxReturnKeys ?? 6;
  const paramsRec = record(input.parameters);
  const formatInvoke = (argList: string | null): string => {
    if (input.exactCallMethod !== undefined) {
      const first = JSON.stringify(input.exactCallMethod);
      if (argList === null) return `${input.callExpr}(${first}, args?)`;
      return argList ? `${input.callExpr}(${first}, ${argList})` : `${input.callExpr}(${first})`;
    }
    return argList === null ? input.callExpr : `${input.callExpr}(${argList})`;
  };
  let callPart = formatInvoke(null);

  if (paramsRec) {
    const props = record(paramsRec.properties) ?? {};
    const required = new Set(
      Array.isArray(paramsRec.required) ? paramsRec.required.filter((k): k is string => typeof k === "string") : [],
    );

    if (input.adapter?.positionalArgKey) {
      const key = input.adapter.positionalArgKey;
      const propSchema = props[key];
      const isReq = required.has(key);
      const namePart = `${propertyName(key)}${isReq ? "" : "?"}`;
      const typePart = propSchema && !isPlainPrimitiveSchema(propSchema) ? renderCompactType(propSchema, 0) : "";
      const arg = typePart && typePart !== "unknown" ? `${namePart}: ${typePart}` : namePart;
      callPart = formatInvoke(arg);
    } else if (input.adapter?.positionalArgs && input.adapter.positionalArgs.length > 0) {
      const posKeys = input.adapter.positionalArgs;
      const posSet = new Set(posKeys);
      const args: string[] = posKeys.map((key) => {
        const propSchema = props[key];
        const isReq = required.has(key);
        const namePart = `${propertyName(key)}${isReq ? "" : "?"}`;
        if (!propSchema || isPlainPrimitiveSchema(propSchema)) return namePart;
        const typePart = renderCompactType(propSchema, 0);
        return typePart && typePart !== "unknown" && typePart.length <= 40 ? `${namePart}: ${typePart}` : namePart;
      });
      const rest = renderCompactObjectInline(paramsRec, 0, maxObjectKeys, posSet);
      if (rest.keyCount > 0) {
        args.push(`${rest.text}${rest.hasRequired ? "" : "?"}`);
      }
      callPart = formatInvoke(args.join(", "));
    } else {
      const rendered = renderCompactObjectInline(paramsRec, 0, maxObjectKeys);
      const hasMinProps = typeof paramsRec.minProperties === "number" && paramsRec.minProperties > 0;
      const hasOpenProps =
        paramsRec.additionalProperties === true ||
        Boolean(record(paramsRec.additionalProperties)) ||
        Boolean(record(paramsRec.patternProperties)) ||
        hasMinProps;
      const isKnownEmptyObject =
        (paramsRec.type === "object" || record(paramsRec.properties) !== undefined) &&
        !hasOpenProps &&
        !Array.isArray(paramsRec.anyOf) &&
        !Array.isArray(paramsRec.oneOf) &&
        !Array.isArray(paramsRec.allOf);
      if (rendered.keyCount === 0 && !hasRequiredAlternativeConstraint(paramsRec)) {
        if (isKnownEmptyObject) {
          callPart = formatInvoke("");
        } else if (hasOpenProps) {
          const valType = record(paramsRec.additionalProperties)
            ? renderCompactType(paramsRec.additionalProperties, 1)
            : "unknown";
          callPart = formatInvoke(`Record<string, ${valType}>${hasMinProps ? "" : "?"}`);
        } else {
          callPart = formatInvoke("args?");
        }
      } else {
        const optionalObj = !rendered.hasRequired && !hasRequiredAlternativeConstraint(paramsRec) && !hasMinProps;
        callPart = formatInvoke(`${rendered.text}${optionalObj ? "?" : ""}`);
      }
    }
  }

  const summaryHasReturn = Boolean(input.summary && /(?:^|\s)->\s/.test(input.summary));
  const retText =
    input.outputSchema !== undefined && !summaryHasReturn
      ? renderCompactReturn(input.toolName, input.outputSchema, maxReturnKeys)
      : null;

  const badge =
    input.adapter?.kind === "terminal"
      ? " [terminal — seals cell]"
      : input.adapter?.kind === "barrier"
        ? " [barrier — crosses mid-cell, continues]"
        : "";

  return `${callPart}${retText ? ` -> ${retText}` : ""}${badge}`;
}
