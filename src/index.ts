import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CORE_CODEMODE_DESCRIPTION } from "./catalog/index.ts";
import { extractReachesTools, stripPostludeRawBlocks } from "./source/index.ts";
import { resolveAgentDir, resolveCodemodeConfig, T3_IDLE_CUTOFF_MS, type RawSettingsLike } from "./pi-adapters/config.ts";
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

function readAgentSettingsSync(env: NodeJS.ProcessEnv = process.env): RawSettingsLike {
  try {
    const agentDir = resolveAgentDir(env);
    const raw = readFileSync(join(agentDir, "settings.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as RawSettingsLike) : {};
  } catch {
    return {};
  }
}

export function createPiCodemodeExtension(opts: CreatePiCodemodeOptions = {}) {
  return function piCodemodeExtension(pi: ExtensionAPI): { controller: SessionController } {
    const rawSettings = opts.settings ?? readAgentSettingsSync(opts.env);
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
            ...(res.pageId ? { pageId: res.pageId } : {}),
            ...(res.pageIds?.length ? { pageIds: res.pageIds } : {}),
            ...(res.postBarrier ? { postBarrier: res.postBarrier } : {}),
            ...(res.forgetAllRequested ? { vmCleared: true } : {}),
          },
        };
      },
    });

    // 3. Lifecycle hooks
    pi.on("input", (event, ctx) => controller.handleIncomingInput(event, ctx));

    pi.on("tool_execution_end", (event, ctx) => {
      if (!event.parentToolCallId) {
        controller.handleTopLevelTerminalEnd(event.toolName, event.toolCallId, event.durationMs, ctx);
      }
    });

    pi.on("context_with_system", (event, ctx) => {
      const projected = controller.projectEphemeralContext(event.messages as readonly unknown[], ctx);
      return projected ? { messages: projected.messages as typeof event.messages } : undefined;
    });

    pi.on("turn_end", async (event, ctx) => {
      const stopReason =
        event.message && typeof event.message === "object" && "stopReason" in event.message && typeof (event.message as { stopReason?: unknown }).stopReason === "string"
          ? (event.message as { stopReason: string }).stopReason
          : undefined;
      const anyToolError =
        Array.isArray(event.toolResults) &&
        event.toolResults.some((r) => Boolean((r as { isError?: unknown })?.isError));
      await controller.handleTurnEnd(event.toolResultEntryIds ?? [], ctx, event.messageEntryId, {
        outcome: event.outcome,
        stopReason,
        anyToolError,
      });
    });

    pi.on("agent_start", (_event, ctx) => {
      controller.handleAgentStart(ctx);
    });

    pi.on("agent_settled", async (_event, ctx) => {
      await controller.handleAgentSettled(ctx);
    });

    pi.on("session_start", async (event, ctx) => {
      if (config.inT3 && config.t3KeepAliveMs >= T3_IDLE_CUTOFF_MS) {
        ctx.ui?.notify?.("pi-codemode: t3KeepAliveMs >= 30m may fire after T3 Code's 30m idle cutoff", "warning");
      }
      if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
        await controller.resetForBranchOrSession(ctx);
      } else {
        controller.syncSessionMeta(ctx);
        await controller.recoverColdWakeWatchers();
        await controller.ensureRecoveredJobsKeepAlive();
      }
      if (
        controller.needsLoadoutRefreshForHelpers() &&
        typeof pi.getActiveTools === "function" &&
        typeof pi.setActiveTools === "function"
      ) {
        pi.setActiveTools(pi.getActiveTools());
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
      if (
        controller.needsLoadoutRefreshForHelpers() &&
        typeof pi.getActiveTools === "function" &&
        typeof pi.setActiveTools === "function"
      ) {
        pi.setActiveTools(pi.getActiveTools());
      }
    });
    pi.on("session_shutdown", async () => {
      await controller.shutdown();
    });

    pi.on("session_before_tree", async (event, ctx) => {
      controller.noteHostActivity(ctx, (event as { signal?: AbortSignal })?.signal);
      const inv = await controller.getVarsInventoryLine();
      if (!inv) return undefined;
      const existing = (event as { preparation?: { customInstructions?: string } })?.preparation?.customInstructions;
      return { customInstructions: existing ? `${existing}\n\n${inv}` : inv };
    });

    pi.on("session_compact", (_event, ctx) => {
      controller.noteHostActivity(ctx);
    });

    pi.on("session_compact_failed", (_event, ctx) => {
      controller.noteHostActivity(ctx);
    });

    pi.on("session_before_compact", async (event, ctx) => {
      controller.noteHostActivity(ctx, (event as { signal?: AbortSignal })?.signal);
      const inv = await controller.getVarsInventoryLine();
      if (!inv) return undefined;
      const prep = (event as {
        preparation?: {
          messagesToSummarize?: unknown[];
          turnPrefixMessages?: unknown[];
        };
      })?.preparation;
      if (!prep) return undefined;
      const target =
        Array.isArray(prep.messagesToSummarize) && prep.messagesToSummarize.length > 0
          ? prep.messagesToSummarize
          : Array.isArray(prep.turnPrefixMessages)
            ? prep.turnPrefixMessages
            : null;
      if (!target) return undefined;
      const alreadyIncluded = target.some(
        (m) =>
          m &&
          typeof m === "object" &&
          (m as { customType?: unknown }).customType === "pi-codemode:vars-inventory",
      );
      if (!alreadyIncluded) {
        target.push({
          role: "custom",
          customType: "pi-codemode:vars-inventory",
          content: inv,
          display: false,
          timestamp: Date.now(),
        });
      }
      return undefined;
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
