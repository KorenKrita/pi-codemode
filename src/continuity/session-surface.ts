/**
 * Read-only programmable `session` query surface for pi-codemode.
 *
 * Queries Pi's SessionManager on demand with pagination and slicing while
 * strictly enforcing `context_edit(null)` hiding and never copying raw full
 * session trees into the QuickJS heap.
 */

export interface RawSessionEntryLike {
  id: string;
  type?: string;
  parentId?: string | null;
  targetId?: string;
  replacement?: { content?: unknown } | null;
  label?: string;
  summary?: string;
  customType?: string;
  content?: unknown;
  details?: unknown;
  message?: {
    role?: string;
    content?: unknown;
    toolName?: string;
    command?: string;
    output?: string;
    excludeFromContext?: boolean;
  };
}

export interface SessionSurfaceProvider {
  getBranch: () => readonly RawSessionEntryLike[];
  getEntries?: () => readonly RawSessionEntryLike[];
}

export type SessionSurfaceOp =
  | { op: "branch"; offset?: number; limit?: number; roles?: readonly string[]; window?: number; order?: "newest" | "oldest"; maxChars?: number }
  | { op: "search"; query: string; regex?: boolean; ignoreCase?: boolean; scope?: "branch" | "archive" | "all"; window?: number; roles?: readonly string[]; limit?: number }
  | { op: "get"; id: string; offset?: number; limit?: number }
  | { op: "windows" };

export function collectHiddenEntryIds(entries: readonly RawSessionEntryLike[]): Set<string> {
  const edits = new Map<string, { content?: unknown } | null>();
  for (const e of entries) {
    if (e.type === "context_edit" && typeof e.targetId === "string") {
      edits.set(e.targetId, e.replacement ?? null);
    }
  }
  const hidden = new Set<string>();
  for (const [id, rep] of edits) {
    if (rep === null) hidden.add(id);
  }
  return hidden;
}

function collectReplacements(entries: readonly RawSessionEntryLike[]): Map<string, { content?: unknown } | null> {
  const edits = new Map<string, { content?: unknown } | null>();
  for (const e of entries) {
    if (e.type === "context_edit" && typeof e.targetId === "string") {
      edits.set(e.targetId, e.replacement ?? null);
    }
  }
  return edits;
}

function extractEntryText(e: RawSessionEntryLike, overrideContent?: unknown): string {
  if (e.type === "compaction" || e.type === "branch_summary") return String(e.summary ?? "");
  const rawContent = overrideContent !== undefined
    ? overrideContent
    : e.type === "custom_message"
      ? e.content
      : e.message?.content;
  if (e.type === "message" && e.message?.role === "bashExecution") {
    if (e.message.excludeFromContext) return "";
    return `$ ${e.message.command ?? ""}${e.message.output ? `\n${e.message.output}` : ""}`.trim();
  }
  if (typeof rawContent === "string") return rawContent;
  if (!Array.isArray(rawContent)) return "";
  return rawContent
    .map((p) => {
      if (!p || typeof p !== "object") return "";
      const b = p as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") return b.text;
      if (b.type === "toolCall" && typeof b.name === "string") return `[toolCall:${b.name}] ${JSON.stringify(b.arguments ?? {})}`;
      return b.type === "image" ? "[image]" : "";
    })
    .filter(Boolean)
    .join("\n");
}

function countImages(e: RawSessionEntryLike, overrideContent?: unknown): number {
  const raw = overrideContent !== undefined ? overrideContent : e.type === "custom_message" ? e.content : e.message?.content;
  if (!Array.isArray(raw)) return 0;
  return raw.filter((p) => p && typeof p === "object" && (p as { type?: unknown }).type === "image").length;
}

function entryRole(e: RawSessionEntryLike): string {
  if (e.type === "compaction" || e.type === "branch_summary") return e.type;
  if (e.type === "custom_message") return `custom:${e.customType ?? "msg"}`;
  if (e.type !== "message" || !e.message?.role) return e.type ?? "unknown";
  return e.message.role === "toolResult" ? `tool:${e.message.toolName ?? "result"}` : e.message.role === "bashExecution" ? "bash" : e.message.role;
}

function buildLabels(entries: readonly RawSessionEntryLike[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of entries) {
    if (e.type === "label" && typeof e.targetId === "string") {
      if (e.label) map.set(e.targetId, e.label);
      else map.delete(e.targetId);
    }
  }
  return map;
}

function isReadable(e: RawSessionEntryLike): boolean {
  return e.type === "message" || e.type === "custom_message" || e.type === "compaction" || e.type === "branch_summary";
}

function snippetAround(text: string, pos: number, len: number): string {
  const start = Math.max(0, pos - 70);
  const end = Math.min(text.length, pos + len + 150);
  const s = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${s}${end < text.length ? "…" : ""}`;
}

export function querySessionSurface(provider: SessionSurfaceProvider, req: SessionSurfaceOp): unknown {
  const branch = provider.getBranch();
  const allEntries = provider.getEntries ? provider.getEntries() : branch;
  const edits = collectReplacements(branch);
  const labels = buildLabels(allEntries);

  const materialize = (list: readonly RawSessionEntryLike[]) => {
    let win = 1;
    const out: Array<{ id: string; type: string; role: string; window: number; label?: string; text: string; images: number; onBranch: boolean }> = [];
    const branchIds = new Set(branch.map((e) => e.id));
    for (const e of list) {
      if (e.type === "compaction") {
        const d = e.details as { window?: number } | undefined;
        win = typeof d?.window === "number" ? d.window : win + 1;
      }
      if (!isReadable(e)) continue;
      if (edits.has(e.id) && edits.get(e.id) === null) continue;
      const override = edits.get(e.id)?.content;
      const text = extractEntryText(e, override);
      const images = countImages(e, override);
      if (!text && images === 0) continue;
      const lbl = labels.get(e.id);
      out.push({
        id: e.id, type: e.type ?? "message", role: entryRole(e), window: win,
        ...(lbl ? { label: lbl } : {}), text, images, onBranch: branchIds.has(e.id),
      });
    }
    return out;
  };

  if (req.op === "windows") {
    const windows: Array<{ window: number; entryId: string | null; count: number; summaryHead: string }> = [];
    let cur = { window: 1, entryId: null as string | null, count: 0, summaryHead: "(initial window)" };
    for (const e of branch) {
      if (e.type === "compaction") {
        windows.push(cur);
        const d = e.details as { window?: number } | undefined;
        const nextWin = typeof d?.window === "number" ? d.window : cur.window + 1;
        cur = { window: nextWin, entryId: e.id, count: 0, summaryHead: String(e.summary ?? "").split("\n")[0]?.slice(0, 140) ?? "" };
      } else if (isReadable(e) && !(edits.has(e.id) && edits.get(e.id) === null)) {
        cur.count++;
      }
    }
    windows.push(cur);
    return windows;
  }

  if (req.op === "get") {
    const id = String(req.id ?? "").trim();
    if (!id) throw Object.assign(new Error("session.get(id) requires a non-empty entry id"), { code: "INVALID_OPTION", toolName: "session" });
    if (edits.has(id) && edits.get(id) === null) {
      return { found: false, id, reason: "hidden_or_missing" };
    }
    const target = branch.find((e) => e.id === id) ?? allEntries.find((e) => e.id === id);
    if (!target || !isReadable(target)) return { found: false, id, reason: "hidden_or_missing" };
    const override = edits.get(id)?.content;
    const full = extractEntryText(target, override);
    const offset = Math.max(0, Math.floor(req.offset ?? 0));
    const limit = Math.max(1, Math.min(100_000, Math.floor(req.limit ?? 16_000)));
    const slice = full.slice(offset, offset + limit);
    return {
      found: true, id: target.id, type: target.type ?? "message", role: entryRole(target),
      ...(labels.get(id) ? { label: labels.get(id) } : {}),
      chars: full.length, offset, truncated: offset + limit < full.length,
      images: countImages(target, override), text: slice,
    };
  }

  if (req.op === "branch") {
    const rows = materialize(branch).filter((r) => {
      if (req.window !== undefined && r.window !== req.window) return false;
      if (req.roles?.length && !req.roles.some((role) => r.role === role || r.role.startsWith(`${role}:`))) return false;
      return true;
    });
    const ordered = req.order === "oldest" ? rows : [...rows].reverse();
    const offset = Math.max(0, Math.floor(req.offset ?? 0));
    const limit = Math.max(1, Math.min(100, Math.floor(req.limit ?? 20)));
    const maxChars = Math.max(80, Math.min(8_000, Math.floor(req.maxChars ?? 500)));
    const page = ordered.slice(offset, offset + limit).map((r) => ({
      id: r.id, type: r.type, role: r.role, window: r.window,
      ...(r.label ? { label: r.label } : {}),
      chars: r.text.length, images: r.images,
      text: r.text.length > maxChars ? `${r.text.slice(0, maxChars)}…` : r.text,
    }));
    return { total: ordered.length, offset, count: page.length, items: page };
  }

  // search
  const q = String(req.query ?? "").trim();
  if (!q) throw Object.assign(new Error("session.search(query) requires a non-empty query"), { code: "INVALID_OPTION", toolName: "session" });
  const scope = req.scope ?? "branch";
  const baseList = scope === "branch" ? branch : allEntries;
  const rows = materialize(baseList).filter((r) => {
    if (scope === "archive" && r.onBranch) return false;
    if (req.window !== undefined && r.window !== req.window) return false;
    if (req.roles?.length && !req.roles.some((role) => r.role === role || r.role.startsWith(`${role}:`))) return false;
    return true;
  });
  const limit = Math.max(1, Math.min(100, Math.floor(req.limit ?? 25)));
  const re = req.regex ? new RegExp(q, req.ignoreCase !== false ? "i" : "") : null;
  const needle = req.ignoreCase !== false ? q.toLowerCase() : q;
  const matches: Array<{ id: string; role: string; window: number; onBranch: boolean; label?: string; chars: number; excerpt: string }> = [];
  for (let i = rows.length - 1; i >= 0 && matches.length < limit; i--) {
    const r = rows[i]!;
    let pos = -1;
    let len = q.length;
    if (re) {
      const m = re.exec(r.text);
      if (m) { pos = m.index; len = m[0].length; }
    } else {
      const hay = req.ignoreCase !== false ? r.text.toLowerCase() : r.text;
      pos = hay.indexOf(needle);
    }
    if (pos < 0) continue;
    matches.push({
      id: r.id, role: r.role, window: r.window, onBranch: r.onBranch,
      ...(r.label ? { label: r.label } : {}),
      chars: r.text.length, excerpt: snippetAround(r.text, pos, len),
    });
  }
  return { query: q, scope, count: matches.length, matches };
}