/**
 * Branch-scoped copy-on-write KV store for `store()` / `load()`.
 *
 * Persists mutations as `pi-codemode:kv` custom entries on the Pi session tree
 * so ancestor values inherit into child branches, child overrides/deletes stay
 * isolated from siblings, and values survive VM `recycle()`.
 */
export const KV_BRANCH_ENTRY_TYPE = "pi-codemode:kv";

export interface KvBranchEntry {
  op: "set" | "delete" | "clear";
  key?: string;
  value?: unknown;
}

interface RawKvBranchCarrier {
  type?: string;
  customType?: string;
  data?: unknown;
}

export function projectBranchKv(entries: readonly RawKvBranchCarrier[]): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== KV_BRANCH_ENTRY_TYPE || !entry.data || typeof entry.data !== "object") {
      continue;
    }
    const d = entry.data as KvBranchEntry;
    if (d.op === "clear") map.clear();
    else if (d.op === "delete" && typeof d.key === "string") map.delete(d.key);
    else if (d.op === "set" && typeof d.key === "string") map.set(d.key, d.value);
  }
  return map;
}

export class BranchKvStore {
  private readonly fallback = new Map<string, unknown>();
  private readonly overlay = new Map<string, { deleted: true } | { deleted: false; value: unknown }>();
  private clearedInCell = false;
  private inPostBarrier = false;
  private postBarrierBase: readonly RawKvBranchCarrier[] | undefined = undefined;
  private deferredPostBarrierEntries: KvBranchEntry[] = [];

  constructor(
    private readonly getBranchEntries: () => readonly RawKvBranchCarrier[],
    private readonly appendEntry?: (customType: string, data: KvBranchEntry) => void,
  ) {}

  private materialized(): Map<string, unknown> {
    let base: Map<string, unknown>;
    if (this.inPostBarrier && this.postBarrierBase !== undefined) {
      base = projectBranchKv(this.postBarrierBase);
    } else {
      const entries = this.getBranchEntries();
      base = this.appendEntry && entries.length > 0 ? projectBranchKv(entries) : new Map(this.fallback);
    }
    if (this.clearedInCell) base.clear();
    for (const [k, v] of this.overlay) {
      if (v.deleted) base.delete(k);
      else base.set(k, v.value);
    }
    return base;
  }

  beginPostBarrier(targetBranchEntries?: readonly RawKvBranchCarrier[]): void {
    this.inPostBarrier = true;
    this.postBarrierBase = targetBranchEntries;
    this.overlay.clear();
    this.clearedInCell = false;
    this.deferredPostBarrierEntries = [];
  }

  drainPostBarrierEntries(): KvBranchEntry[] {
    const out = this.deferredPostBarrierEntries;
    this.deferredPostBarrierEntries = [];
    this.inPostBarrier = false;
    this.postBarrierBase = undefined;
    return out;
  }

  resetOverlay(): void {
    this.overlay.clear();
    this.clearedInCell = false;
    this.inPostBarrier = false;
    this.postBarrierBase = undefined;
    this.deferredPostBarrierEntries = [];
  }

  resetAll(): void {
    this.fallback.clear();
    this.resetOverlay();
  }

  get size(): number {
    return this.materialized().size;
  }

  get(key: string): unknown {
    return this.materialized().get(key);
  }

  set(key: string, value: unknown): this {
    this.overlay.set(key, { deleted: false, value });
    if (this.inPostBarrier) {
      this.deferredPostBarrierEntries.push({ op: "set", key, value });
    } else {
      this.fallback.set(key, value);
      this.appendEntry?.(KV_BRANCH_ENTRY_TYPE, { op: "set", key, value });
    }
    return this;
  }

  delete(key: string): boolean {
    const existed = this.materialized().has(key);
    this.overlay.set(key, { deleted: true });
    if (this.inPostBarrier) {
      if (existed) this.deferredPostBarrierEntries.push({ op: "delete", key });
    } else {
      this.fallback.delete(key);
      if (existed) this.appendEntry?.(KV_BRANCH_ENTRY_TYPE, { op: "delete", key });
    }
    return existed;
  }

  keys(): MapIterator<string> {
    return this.materialized().keys();
  }

  clear(): void {
    this.overlay.clear();
    this.clearedInCell = true;
    if (this.inPostBarrier) {
      this.deferredPostBarrierEntries.push({ op: "clear" });
    } else {
      this.fallback.clear();
      this.appendEntry?.(KV_BRANCH_ENTRY_TYPE, { op: "clear" });
    }
  }
}