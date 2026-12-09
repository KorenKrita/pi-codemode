import { createHash } from "node:crypto";
import type { VmClient } from "../runtime/index.ts";
import { analyzeKeepHelper } from "./keep-ast.ts";

export interface KeepBranchEntry {
  type: "keep_set" | "keep_delete";
  name: string;
  source?: string;
  sha256?: string;
  revision: number;
  createdAt: string;
}

export interface KeepBranchReader {
  readKeepEntries(): readonly KeepBranchEntry[] | Promise<readonly KeepBranchEntry[]>;
}

export interface KeepBranchWriter {
  appendKeepEntry(entry: KeepBranchEntry): void | Promise<void>;
}

export interface ActiveKeepHelper {
  name: string;
  source: string;
  sha256: string;
  revision: number;
}

export interface PersonalHelperSource {
  name: string;
  source: string;
  sha256: string;
}

export interface QuarantinedHelper {
  track: "branch" | "personal";
  name: string;
  error: string;
}

export function projectActiveKeepHelpers(entries: readonly KeepBranchEntry[]): Map<string, ActiveKeepHelper> {
  const latest = new Map<string, KeepBranchEntry>();
  for (const entry of entries) {
    const previous = latest.get(entry.name);
    if (!previous || previous.revision <= entry.revision) latest.set(entry.name, entry);
  }
  const active = new Map<string, ActiveKeepHelper>();
  for (const [name, entry] of latest) {
    if (entry.type === "keep_set" && entry.source !== undefined && entry.sha256 !== undefined) {
      active.set(name, { name, source: entry.source, sha256: entry.sha256, revision: entry.revision });
    }
  }
  return active;
}

export function computeBranchHelpersHash(activeHelpers: ReadonlyMap<string, ActiveKeepHelper>): string {
  return createHash("sha256").update(JSON.stringify([...activeHelpers.keys()].sort().map((name) => {
    const { revision, sha256, source } = activeHelpers.get(name)!;
    return [name, revision, sha256, createHash("sha256").update(source).digest("hex")];
  }))).digest("hex");
}

export interface CompiledTrackAScript {
  track: QuarantinedHelper["track"];
  name: string;
  script: string;
}

export function buildTrackAInstallScripts(
  activeBranchHelpers: ReadonlyMap<string, ActiveKeepHelper>,
  personalHelpers: Iterable<PersonalHelperSource>,
): { scripts: CompiledTrackAScript[]; quarantined: QuarantinedHelper[] } {
  const scripts: CompiledTrackAScript[] = [];
  const quarantined: QuarantinedHelper[] = [];
  const branchNames = new Set(activeBranchHelpers.keys());
  const noNames = new Set<string>();
  const compileOne = (helper: PersonalHelperSource, track: QuarantinedHelper["track"]): void => {
    const { name, source, sha256 } = helper;
    try {
      const validated = analyzeKeepHelper(name, source, track === "branch" ? branchNames : noNames);
      if (!validated.ok) throw new Error(validated.error);
      if (validated.sha256 !== sha256) throw new Error("Source hash does not match");
      const literal = JSON.stringify(name);
      const definition = `(() => { "use strict"; const ${name} = (${validated.canonicalSource}\n); return ${name}; })()`;
      // The strict function closes over lazy, read-only views of referenced kept helpers.
      const deps = JSON.stringify([...validated.dependencies]);
      const compiled = validated.dependencies.size === 0 ? definition : `(function () {
        const bindings = Object.create(null);
        for (const name of ${deps}) Object.defineProperty(bindings, name, { get: () => globalThis.__cm_get(name) });
        with (bindings) { return ${definition}; }
      })()`;
      const script = track === "branch"
        ? `globalThis.__cm_set(${literal}, ${compiled}, "const", true)`
        : `globalThis.__cm_set_personal(${literal}, ${compiled})`;
      scripts.push({ track, name, script });
    } catch (err) {
      quarantined.push({ track, name, error: err instanceof Error ? err.message : String(err) });
    }
  };
  for (const helper of personalHelpers) compileOne(helper, "personal");
  for (const helper of activeBranchHelpers.values()) compileOne(helper, "branch");
  return { scripts, quarantined };
}

export async function installTrackAIntoVm(
  vm: VmClient,
  activeBranchHelpers: ReadonlyMap<string, ActiveKeepHelper>,
  personalHelpers: Iterable<PersonalHelperSource>,
): Promise<{ quarantined: QuarantinedHelper[] }> {
  const { scripts, quarantined } = buildTrackAInstallScripts(activeBranchHelpers, personalHelpers);
  for (const item of scripts) {
    try {
      await vm.evalInternal(item.script);
    } catch (err) {
      quarantined.push({ track: item.track, name: item.name, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { quarantined };
}

export interface BranchPreservationMeta {
  /** Generic opt-in marker on branch_summary.details: preserve live VM heap across programmatic branch switch. */
  preserveVm?: boolean;
  /** Generic page IDs (e.g. ["p1", "p2"]) explicitly handed off across a branch switch. */
  handedOffPageIds?: readonly string[];
}

export function collectHiddenEntryIds(
  entries: readonly { id?: string; type?: string; targetId?: string; replacement?: unknown }[],
): Set<string> {
  const edits = new Map<string, unknown>();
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
