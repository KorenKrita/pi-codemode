import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CORE_CODEMODE_DESCRIPTION } from "./catalog/index.ts";
import { extractReachesTools, stripPostludeRawBlocks } from "./source/index.ts";
import { resolveCodemodeConfig, T3_IDLE_CUTOFF_MS, type RawSettingsLike } from "./pi-adapters/config.ts";
import { SessionController } from "./pi-adapters/session-controller.ts";
import { checkOwnFileOverrideActive, registerToolOverrides } from "./pi-adapters/tool-overrides.ts";

const CODEMODE_PARAMS = Type.Object({
  description: Type.Optional(
    Type.String({
      description:
        "Short one-line summary of what this cell does (recommended; shown in UI and logs).",
    }),
  ),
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
      captureMutationGen: () => controller.captureStaleGeneration(),
      onFileMutated: (absPath, postHash, expectedGen) => controller.recordOwnFileMutation(absPath, postHash, expectedGen),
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
        const res = await controller.executeCodemodeCall(toolCallId, params.code, signal, ctx, params.description);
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
            ...(res.facts ? { facts: res.facts } : {}),
            ...(res.verifiedEffects ? { verifiedEffects: res.verifiedEffects } : {}),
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
    // Listen to pi-curate busy/idle signals (with legacy pi-note-context fallback; SPEC §1.5 & §6.4)
    const onRolloverBusy = () => {
      controller.setCurateBusy(true);
    };
    const onRolloverIdle = () => {
      controller.setCurateBusy(false);
      controller.flushJobWakeups();
    };
    pi.events?.on?.("pi-curate:busy", onRolloverBusy);
    pi.events?.on?.("pi-curate:idle", onRolloverIdle);
    pi.events?.on?.("pi-note-context:busy", onRolloverBusy);
    pi.events?.on?.("pi-note-context:idle", onRolloverIdle);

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

    // Expose live vars() inventory to pi-curate / pi-note-context during context rollover (SPEC §3.4)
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
    pi.events?.on?.("pi-codemode:query-effects-sync", (payload: unknown) => {
      if (payload && typeof payload === "object") {
        const p = payload as { entries?: readonly unknown[]; activeToolCallId?: string; value?: string | null };
        p.value = controller.queryVerifiedEffects(p.entries as never, p.activeToolCallId);
      }
    });
    pi.events?.on?.("pi-codemode:query-pages-sync", (payload: unknown) => {
      if (payload && typeof payload === "object") {
        const p = payload as { entries?: readonly unknown[]; limit?: number; value?: string | null };
        p.value = controller.queryActivePages(p.entries as never, p.limit);
      }
    });
    pi.events?.on?.("pi-codemode:prepare-carry-vars", (payload: unknown) => {
      if (payload && typeof payload === "object") {
        (payload as { promise?: Promise<void> }).promise = controller.prepareCarrySnapshot();
      }
    });
    pi.events?.on?.("pi-codemode:bind-carry-vars", (payload: unknown) => {
      if (payload && typeof payload === "object") {
        const p = payload as { summaryEntryId?: string; names?: readonly string[]; bound?: string[] };
        p.bound = typeof p.summaryEntryId === "string" && Array.isArray(p.names)
          ? controller.bindCarryVars(p.summaryEntryId, p.names)
          : [];
      }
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
