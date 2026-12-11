import { readdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { resolvePathSymlinkSafe } from "../files/index.ts";

function canonicalToken(s: string): string {
  return s.toLowerCase().replace(/[-_./]/g, "");
}

/**
 * Optimal string alignment (Damerau-Levenshtein) distance supporting
 * insertions, deletions, substitutions, and adjacent transpositions.
 */
function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  if (a === b) return 0;

  let prevPrev = new Int32Array(n + 1);
  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        val = Math.min(val, prevPrev[j - 2]! + 1);
      }
      curr[j] = val;
    }
    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

export interface RankSuggestionsOptions {
  limit?: number;
}

/**
 * Returns up to `limit` (default 5) closest candidates to `query` for typo recovery.
 * Filters out distant/unrelated candidates so errors never spam noise.
 */
export function rankSuggestions(
  query: string,
  candidates: Iterable<string>,
  opts: RankSuggestionsOptions = {},
): string[] {
  const q = query.trim();
  const limit = Math.max(1, opts.limit ?? 5);
  if (!q) return [];

  const qLower = q.toLowerCase();
  const qCanon = canonicalToken(q);
  const seen = new Set<string>();
  const scored: Array<{ cand: string; score: number; dist: number }> = [];

  for (const raw of candidates) {
    if (!raw || raw === q || seen.has(raw)) continue;
    seen.add(raw);
    const cLower = raw.toLowerCase();
    const cCanon = canonicalToken(raw);
    const maxLen = Math.max(qLower.length, cLower.length);

    const distLower = damerauLevenshtein(qLower, cLower);
    const distCanon = qCanon && cCanon ? damerauLevenshtein(qCanon, cCanon) : distLower;
    const dist = Math.min(distLower, distCanon);

    const isPrefix =
      cLower.startsWith(qLower) ||
      qLower.startsWith(cLower) ||
      (qCanon.length >= 2 && (cCanon.startsWith(qCanon) || qCanon.startsWith(cCanon)));
    const isSubstr =
      (qLower.length >= 3 && cLower.includes(qLower)) ||
      (cLower.length >= 3 && qLower.includes(cLower)) ||
      (qCanon.length >= 3 && cCanon.includes(qCanon));

    const maxDist = Math.max(2, Math.floor(maxLen * 0.45));
    if (dist > maxDist && !isPrefix && !isSubstr) continue;

    // Lower score is better: exact canonical match (0), prefix boost, substring boost, then edit distance.
    let score = dist;
    if (qCanon && qCanon === cCanon) score = -2;
    else if (isPrefix) score = Math.min(dist, 1.25) - 0.5;
    else if (isSubstr) score = Math.min(dist, 2.25) - 0.25;

    scored.push({ cand: raw, score, dist });
  }

  scored.sort(
    (a, b) =>
      a.score - b.score ||
      a.dist - b.dist ||
      Math.abs(a.cand.length - q.length) - Math.abs(b.cand.length - q.length) ||
      a.cand.localeCompare(b.cand),
  );
  return scored.slice(0, limit).map((s) => s.cand);
}

/**
 * Inspects plain-object arguments against a JSON Schema `properties` map and
 * returns spelling suggestions for any unknown top-level keys.
 */
function collectTopLevelSchemaKeys(schema: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || !schema || typeof schema !== "object" || Array.isArray(schema)) return;
  const rec = schema as Record<string, unknown>;
  if (rec.properties && typeof rec.properties === "object" && !Array.isArray(rec.properties)) {
    for (const k of Object.keys(rec.properties as Record<string, unknown>)) out.add(k);
  }
  for (const branchKey of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = rec[branchKey];
    if (Array.isArray(branches)) {
      for (const b of branches) collectTopLevelSchemaKeys(b, out, depth + 1);
    }
  }
}

export function suggestUnknownArgKeys(
  rawArgs: unknown,
  parametersSchema: unknown,
  limit = 5,
): { suggestions: string[]; detail?: string } {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return { suggestions: [] };
  if (!parametersSchema || typeof parametersSchema !== "object" || Array.isArray(parametersSchema)) {
    return { suggestions: [] };
  }
  const validSet = new Set<string>();
  collectTopLevelSchemaKeys(parametersSchema, validSet);
  const validKeys = [...validSet];
  if (validKeys.length === 0) return { suggestions: [] };

  const unknownKeys = Object.keys(rawArgs as Record<string, unknown>).filter((k) => !validSet.has(k));
  if (unknownKeys.length === 0) return { suggestions: [] };

  const allSuggested: string[] = [];
  const seen = new Set<string>();
  const parts: string[] = [];

  for (const uk of unknownKeys) {
    if (allSuggested.length >= limit) break;
    const matches = rankSuggestions(uk, validKeys, { limit: 3 });
    const keptForKey: string[] = [];
    for (const m of matches) {
      if (allSuggested.length >= limit) break;
      if (!seen.has(m)) {
        seen.add(m);
        allSuggested.push(m);
        keptForKey.push(m);
      }
    }
    if (keptForKey.length > 0) {
      parts.push(`"${uk}" -> ${keptForKey.join(" / ")}`);
    }
  }

  if (allSuggested.length === 0) return { suggestions: [] };
  return {
    suggestions: allSuggested,
    detail: `Did you mean argument(s): ${parts.join("; ")}?`,
  };
}

const MAX_SIBLING_SCAN = 500;

/**
 * Suggests up to `limit` close sibling filenames in the parent directory of a missing path.
 * Preserves the caller's relative/directory prefix when formatting suggestions.
 */
export async function suggestSiblingPaths(
  filePath: string,
  cwd: string,
  limit = 5,
): Promise<string[]> {
  const trimmed = filePath.trim();
  if (!trimmed) return [];
  const abs = await resolvePathSymlinkSafe(trimmed, cwd);
  const absParent = dirname(abs);
  const targetName = basename(abs);
  if (!targetName || targetName === "." || targetName === "..") return [];

  let entries: string[];
  try {
    entries = await readdir(absParent);
  } catch {
    return [];
  }
  if (entries.length === 0) return [];
  const sample = entries.length > MAX_SIBLING_SCAN ? entries.slice(0, MAX_SIBLING_SCAN) : entries;
  const matchedNames = rankSuggestions(targetName, sample, { limit });
  if (matchedNames.length === 0) return [];

  // Preserve the caller's directory prefix verbatim (without lexical `..` collapse)
  // so retrying a symlink-relative path like `current/../config.json` reaches the exact same parent.
  const withoutTrailingSep = trimmed.replace(/[\\/]+$/, "");
  const lastSep = Math.max(withoutTrailingSep.lastIndexOf("/"), withoutTrailingSep.lastIndexOf("\\"));
  if (lastSep < 0) return matchedNames;
  const rawPrefix = withoutTrailingSep.slice(0, lastSep + 1);
  if (rawPrefix === "./" || rawPrefix === ".\\") return matchedNames;
  return matchedNames.map((name) => `${rawPrefix}${name}`);
}