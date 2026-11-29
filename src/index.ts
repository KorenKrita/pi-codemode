import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CORE_CODEMODE_DESCRIPTION } from "./catalog/index.ts";
import { extractReachesTools, stripPostludeRawBlocks } from "./source/index.ts";
import { resolveCodemodeConfig, T3_IDLE_CUTOFF_MS, type RawSettingsLike } from "./pi-adapters/config.ts";
import { SessionController } from "./pi-adapters/session-controller.ts";
import { checkOwnFileOverrideActive, registerToolOverrides } from "./pi-adapters/tool-overrides.ts";

const CODEMODE_PARAMS = Type.Object({
  code: Type.String({
    description:
      "Raw JavaScript async cell body (no code fences). Optional postlude raw blocks (=== raw:NAME === ... === end:NAME ===) may follow after the JS.",
  }),
});

export interface CreatePiCodemodeOptions {
  settings?: RawSettingsLike;
  env?: NodeJS.ProcessEnv;
  extensionPathHint?: string;
}

function readAgentSettingsSync(): RawSettingsLike {
  try {
    const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
    const raw = readFileSync(join(agentDir, "settings.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as RawSettingsLike) : {};
  } catch {
    return {};
  }
}

export function createPiCodemodeExtension(opts: CreatePiCodemodeOptions = {}) {
  return function piCodemodeExtension(pi: ExtensionAPI): { controller: SessionController } {
    const rawSettings = opts.settings ?? readAgentSettingsSync();
    const config = resolveCodemodeConfig(rawSettings, opts.env);
    const ownToolMarker = Symbol("pi-codemode-override");
    const controller = new SessionController(pi, config, {
      extensionPathHint: opts.extensionPathHint,
      ownToolMarker,
    });

    // 1. Register owned overrides (read, write, edit, sole job-mode bash)
    registerToolOverrides(pi, {
      getSessionId: () => controller.getSessionId(),
      getBranchId: () => controller.getBranchId(),
      getBranchAncestorIds: () => controller.getBranchAncestorIds(),
      createUndoBranchFilter: () => controller.createUndoBranchFilter(controller.getActiveOuterCallId() ?? undefined),
      getActiveOuterCallId: () => controller.getActiveOuterCallId(),
      getUndoStore: () => controller.getUndoStore(),
      getJobManager: () => controller.getJobManager(),
      onJobLaunched: (jobId) => controller.notifyJobLaunched(jobId),
      hasFindTool: () => controller.hasCallableTool("find"),
      fileQueue: controller.fileQueue,
      config,
      ownToolMarker,
    });

    // 2. Register single top-level `codemode` orchestrator tool
    pi.registerTool({
      name: "codemode",
      label: "Codemode",
      description: CORE_CODEMODE_DESCRIPTION,
      parameters: CODEMODE_PARAMS,
      executionMode: "sequential",
      reachesTools(input) {
        const raw = typeof input.code === "string" ? input.code : "";
        try {
          const stripped = stripPostludeRawBlocks(raw);
          return extractReachesTools(stripped.jsSource);
        } catch {
          return [];
        }
      },
      prepareLoadout(loadout) {
        const built = controller.prepareLoadout(loadout);
        return {
          hiddenDeclarations: built.hiddenDeclarations,
          descriptions: {
            codemode: built.description,
          },
        };
      },
      async execute(toolCallId, params, signal, _onUpdate, ctx) {
        const res = await controller.executeCodemodeCall(toolCallId, params.code, signal, ctx);
        const content: Array<
          { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
        > = [{ type: "text", text: res.text }];
        for (const img of res.images) {
          content.push({ type: "image", data: img.data, mimeType: img.mimeType });
        }
        return {
          content,
          isError: !res.ok,
          details: {
            ok: res.ok,
            skippedByLatch: res.skippedByLatch ?? false,
            ledgerCount: res.ledger.length,
            jobPending: res.jobPending,
          },
        };
      },
    });

    // 3. Lifecycle hooks
    pi.on("tool_execution_end", (event, ctx) => {
      if (!event.parentToolCallId) {
        controller.handleTopLevelTerminalEnd(event.toolName, event.toolCallId, event.durationMs, ctx);
      }
    });

    pi.on("turn_end", async (event, ctx) => {
      await controller.handleTurnEnd(event.toolResultEntryIds ?? [], ctx, event.messageEntryId);
    });

    pi.on("agent_settled", () => {
      controller.handleAgentSettled();
    });
    // Listen to pi-note-context idleTidy busy/idle signals (SPEC §1.5 & §6.4)
    pi.events?.on?.("pi-note-context:busy", () => {
      controller.setNoteContextBusy(true);
    });
    pi.events?.on?.("pi-note-context:idle", () => {
      controller.setNoteContextBusy(false);
      controller.flushJobWakeups();
    });

    pi.on("session_start", async (event, ctx) => {
      if (config.inT3 && config.t3KeepAliveMs >= T3_IDLE_CUTOFF_MS) {
        ctx.ui?.notify?.("pi-codemode: t3KeepAliveMs >= 30m may fire after T3 Code's 30m idle cutoff", "warning");
      }
      if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
        await controller.resetForBranchOrSession(ctx);
      } else {
        controller.syncSessionMeta(ctx);
      }
      // Heal sessions reloaded/resumed from hashline-style extensions that disabled `edit`
      // while keeping `write` active: `/reload` does not re-enable previously disabled defaults.
      if (typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function") {
        const active = pi.getActiveTools();
        if (
          active.includes("codemode") &&
          active.includes("write") &&
          !active.includes("edit") &&
          checkOwnFileOverrideActive(pi, "edit", opts.extensionPathHint, ownToolMarker)
        ) {
          pi.setActiveTools([...active, "edit"]);
        }
      }
    });
    pi.on("session_tree", async (_event, ctx) => {
      await controller.resetForBranchOrSession(ctx);
    });
    pi.on("session_shutdown", async () => {
      await controller.shutdown();
    });

    pi.on("session_before_tree", async (event) => {
      const inv = await controller.getVarsInventoryLine();
      if (!inv) return undefined;
      const existing = (event as { preparation?: { customInstructions?: string } })?.preparation?.customInstructions;
      return { customInstructions: existing ? `${existing}\n\n${inv}` : inv };
    });

    // Expose live vars() inventory to pi-note-context during context rollover (SPEC §3.4)
    pi.events?.on?.("pi-codemode:query-vars", (payload: unknown) => {
      if (payload && typeof payload === "object" && typeof (payload as { reply?: unknown }).reply === "function") {
        void controller.getVarsInventoryLine().then(
          (inv) => {
            try {
              (payload as { reply: (line: string | null) => void }).reply(inv);
            } catch {}
          },
          () => {
            try {
              (payload as { reply: (line: string | null) => void }).reply(null);
            } catch {}
          },
        );
      }
    });
    pi.events?.on?.("pi-codemode:query-vars-sync", (payload: unknown) => {
      if (payload && typeof payload === "object") {
        (payload as { value?: string | null }).value = controller.getCachedVarsInventoryLine();
      }
    });

    // 4. User commands (`/codemode purge | undo-purge | library | status | recycle`)
    pi.registerCommand("codemode", {
      description: "Manage pi-codemode runtime, snapshots, undo history, and personal helper library",
      async handler(args: string, ctx: ExtensionContext) {
        const trimmed = args.trim();
        const sub = trimmed ? trimmed.split(/\s+/)[0]! : "status";
        if (sub === "purge") {
          if (ctx.hasUI && typeof ctx.ui?.confirm === "function") {
            const ok = await ctx.ui.confirm(
              "Purge all pi-codemode encrypted snapshots?",
              "This permanently removes all saved Track B snapshots across sessions.",
            );
            if (!ok) {
              ctx.ui.notify("Cancelled pi-codemode snapshot purge.", "info");
              return;
            }
          }
          await controller.snapshotStore.purgeAll();
          ctx.ui.notify("Purged all pi-codemode encrypted snapshots.", "info");
          return;
        }
        if (sub === "undo-purge") {
          if (ctx.hasUI && typeof ctx.ui?.confirm === "function") {
            const ok = await ctx.ui.confirm(
              "Purge pi-codemode undo history?",
              "This permanently clears tracked file undo history for this session.",
            );
            if (!ok) {
              ctx.ui.notify("Cancelled pi-codemode undo history purge.", "info");
              return;
            }
          }
          try {
            await controller.getUndoStore().purge();
          } catch {
            ctx.ui.notify("Could not fully purge pi-codemode undo history; some records may remain.", "error");
            return;
          }
          ctx.ui.notify("Purged pi-codemode undo history.", "info");
          return;
        }
        if (sub === "recycle") {
          if (controller.getActiveOuterCallId()) {
            ctx.ui.notify("Cannot recycle VM while a codemode cell is currently running.", "warning");
            return;
          }
          await controller.recycleVm(ctx);
          ctx.ui.notify("Recycled pi-codemode VM (branch-kept helpers preserved).", "info");
          return;
        }
        if (sub === "library") {
          const list = await controller.personalLibrary.list();
          const msg =
            list.length === 0
              ? "Personal helper library is empty."
              : list.map((h: { name: string; sha256: string }) => `- personal.${h.name} (${h.sha256.slice(0, 12)})`).join("\n");
          ctx.ui.notify(msg, "info");
          return;
        }
        if (sub === "status") {
          const inv = (await controller.getVarsInventoryLine()) ?? "VM not started (lazy).";
          ctx.ui.notify(
            `pi-codemode status | snapshots=${config.snapshots} | undo=${config.undoStorage} | keepAlive=${config.inT3 && config.t3KeepAliveMs > 0 ? `${Math.round(config.t3KeepAliveMs / 60_000)}m` : "off"} | argRepair=${config.argRepair.enabled ? `${config.argRepair.model}/${config.argRepair.effort}` : "off"} | ${inv}`,
            "info",
          );
          return;
        }
        ctx.ui.notify(
          `Unknown /codemode subcommand "${sub}". Usage: /codemode [status | library | recycle | purge | undo-purge]`,
          "warning",
        );
      },
    });

    return { controller };
  };
}

export default createPiCodemodeExtension();

// Re-export layered public APIs for programmatic testing and tooling
export * from "./source/index.ts";
export * from "./crypto/index.ts";
export * from "./files/index.ts";
export * from "./jobs/index.ts";
export * from "./runtime/index.ts";
export * from "./continuity/index.ts";
export * from "./catalog/index.ts";
export * from "./execution/index.ts";
export { resolveCodemodeConfig, type CodemodeConfig } from "./pi-adapters/config.ts";
export { SessionController, KEEP_BRANCH_ENTRY_TYPE } from "./pi-adapters/session-controller.ts";
