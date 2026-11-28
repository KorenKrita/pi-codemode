import { expect, test } from "bun:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerToolOverrides, type OverrideRuntimeRefs } from "../src/pi-adapters/tool-overrides.ts";

function overrides(refs: Partial<OverrideRuntimeRefs>) {
  const tools = new Map<string, ToolDefinition>();
  const pi = { registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); } } as ExtensionAPI;
  registerToolOverrides(pi, { ownToolMarker: Symbol(), config: {}, ...refs } as OverrideRuntimeRefs);
  return (name: string, args: Record<string, unknown>) => tools.get(name)!.execute("test", args, undefined, undefined, { cwd: "/tmp" } as never);
}

test("silent bash jobs show the actual signal, kill reason, unknown code or numeric exit", async () => {
  for (const [status, exitCode, signal, killedBy, message] of [
    ["exited", null, "SIGTERM", null, "SIGTERM"], ["killed", null, "SIGTERM", "timeout", "timeout"],
    ["killed", null, null, null, "killed"], ["exited", null, null, null, "unknown"], ["exited", 0, null, null, "exited 0"],
  ] as const) {
    const initial = { outcome: "finished", status, receipt: { exitCode, signal, killedBy } };
    const run = overrides({ getBranchId: () => "test", getJobManager: () => ({launch: async () => ({ jobId: "job", initial })}) as never });
    const result = await run("bash", { command: "true", nothrow: true });
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(message) });
    if (exitCode === null) expect(JSON.stringify(result.content)).not.toContain("exited 0");
    expect(result.structuredContent).toMatchObject({ status, exitCode });
    if (killedBy) await expect(run("bash", { command: "true" })).rejects.toThrow(/exit_code=unknown, status=killed/);
  }
});