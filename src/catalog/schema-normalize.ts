/**
 * Strict deterministic argument normalization against a tool's live JSON Schema (Path 2).
 *
 * Rules (zero guessing, never mutates input):
 * 1. Positional primitive shorthand: if caller passes a primitive (`string | number | boolean`)
 *    and optional extra options object, ONLY box into `{ [key]: primitive, ...extra }` when:
 *    - `required` has length === 1 and that sole required property accepts the primitive's type, OR
 *    - `required` is empty and `properties` has exactly 1 property accepting that primitive's type.
 * 2. Unambiguous key spelling normalization: for plain object arguments, map keys whose
 *    case/separator-normalized form (`toLowerCase().replace(/[-_]/g, "")`) uniquely matches a
 *    declared schema property (recursing into nested object schemas), while never overriding an
 *    exact key or silently resolving collisions between two input keys.
 */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function canonicalKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

function resolveLocalRef(ref: string, rootSchema: unknown): { resolved: true; value: unknown } | { resolved: false } {
  if (!ref.startsWith("#/")) return { resolved: false };
  const parts = ref
    .slice(2)
    .split("/")
    .map((seg) => seg.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = rootSchema;
  for (const part of parts) {
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { resolved: false };
      cur = cur[idx];
    } else if (cur && typeof cur === "object" && Object.hasOwn(cur, part)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return { resolved: false };
    }
  }
  return { resolved: true, value: cur };
}

function schemaAcceptsPrimitive(
  schema: unknown,
  primType: "string" | "number" | "boolean",
  rootSchema?: unknown,
  seenRefs: ReadonlySet<string> = new Set(),
  conservativeUnknown = false,
): boolean {
  if (schema === true) return conservativeUnknown;
  if (schema === false) return false;
  const rec = asRecord(schema);
  if (!rec) return false;
  if (typeof rec.$ref === "string") {
    if (seenRefs.has(rec.$ref)) return conservativeUnknown;
    const target = rootSchema ? resolveLocalRef(rec.$ref, rootSchema) : { resolved: false as const };
    if (!target.resolved) return conservativeUnknown;
    const nextSeen = new Set(seenRefs);
    nextSeen.add(rec.$ref);
    return schemaAcceptsPrimitive(target.value, primType, rootSchema, nextSeen, conservativeUnknown);
  }
  if (Object.hasOwn(rec, "const")) {
    return typeof rec.const === primType;
  }
  if (Array.isArray(rec.enum)) {
    return rec.enum.some((v) => typeof v === primType);
  }
  const alts = Array.isArray(rec.anyOf) ? rec.anyOf : Array.isArray(rec.oneOf) ? rec.oneOf : undefined;
  if (alts) {
    return alts.some((opt) => schemaAcceptsPrimitive(opt, primType, rootSchema, seenRefs, conservativeUnknown));
  }
  if (Array.isArray(rec.allOf)) {
    return rec.allOf.every((part) => schemaAcceptsPrimitive(part, primType, rootSchema, seenRefs, conservativeUnknown));
  }
  const t = rec.type;
  const types = Array.isArray(t) ? t : typeof t === "string" ? [t] : [];
  if (types.length === 0) {
    // Unconstrained schema (no type, enum, const, or combinator) cannot be ruled out as a competing field.
    return conservativeUnknown && !rec.properties && !rec.items;
  }
  if (primType === "number") {
    return types.includes("number") || types.includes("integer");
  }
  return types.includes(primType);
}

function normalizeObjectAgainstSchema(obj: Record<string, unknown>, schema: unknown): Record<string, unknown> {
  const rec = asRecord(schema);
  const properties = rec ? asRecord(rec.properties) : undefined;
  if (!properties) return obj;

  const byCanonical = new Map<string, string[]>();
  for (const propKey of Object.keys(properties)) {
    const canon = canonicalKey(propKey);
    const list = byCanonical.get(canon);
    if (list) list.push(propKey);
    else byCanonical.set(canon, [propKey]);
  }

  // Detect collisions where two distinct unknown input keys normalize to the same schema property.
  const targetHitCount = new Map<string, number>();
  for (const inputKey of Object.keys(obj)) {
    if (Object.hasOwn(properties, inputKey)) continue;
    const matches = byCanonical.get(canonicalKey(inputKey));
    if (matches?.length === 1) {
      const target = matches[0]!;
      targetHitCount.set(target, (targetHitCount.get(target) ?? 0) + 1);
    }
  }

  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [inputKey, rawVal] of Object.entries(obj)) {
    let targetKey = inputKey;
    if (!Object.hasOwn(properties, inputKey)) {
      const matches = byCanonical.get(canonicalKey(inputKey));
      if (
        matches?.length === 1 &&
        !Object.hasOwn(obj, matches[0]!) &&
        targetHitCount.get(matches[0]!) === 1
      ) {
        targetKey = matches[0]!;
        changed = true;
      }
    }

    const propSchema = properties[targetKey];
    let nextVal = rawVal;
    const nestedObj = asRecord(rawVal);
    if (nestedObj && propSchema) {
      nextVal = normalizeObjectAgainstSchema(nestedObj, propSchema);
      if (nextVal !== rawVal) changed = true;
    }
    out[targetKey] = nextVal;
  }

  return changed ? out : obj;
}

export function normalizeArgsAgainstSchema(
  rawArgs: unknown,
  parametersSchema: unknown,
  extraOpts?: unknown,
): unknown {
  const rec = asRecord(parametersSchema);
  const properties = rec ? asRecord(rec.properties) : undefined;
  if (!properties) return rawArgs;

  // Rule A: Positional primitive shorthand (strictly unambiguous single-field match)
  if (typeof rawArgs === "string" || typeof rawArgs === "number" || typeof rawArgs === "boolean") {
    const primType = typeof rawArgs as "string" | "number" | "boolean";
    const required = Array.isArray(rec?.required)
      ? rec.required.filter((k): k is string => typeof k === "string")
      : [];

    let targetKey: string | undefined;
    if (required.length === 1) {
      const sole = required[0]!;
      if (Object.hasOwn(properties, sole) && schemaAcceptsPrimitive(properties[sole], primType, rec)) {
        targetKey = sole;
      }
    } else if (required.length === 0) {
      const couldAccept = Object.keys(properties).filter((k) =>
        schemaAcceptsPrimitive(properties[k], primType, rec, new Set(), true),
      );
      if (couldAccept.length === 1 && schemaAcceptsPrimitive(properties[couldAccept[0]!], primType, rec)) {
        targetKey = couldAccept[0]!;
      }
    }

    if (!targetKey) return rawArgs;
    const extraObj = asRecord(extraOpts);
    const boxed: Record<string, unknown> = extraObj ? { ...extraObj, [targetKey]: rawArgs } : { [targetKey]: rawArgs };
    return normalizeObjectAgainstSchema(boxed, parametersSchema);
  }

  // Rule B: Unambiguous key spelling normalization on plain objects
  const obj = asRecord(rawArgs);
  if (!obj) return rawArgs;
  return normalizeObjectAgainstSchema(obj, parametersSchema);
}
