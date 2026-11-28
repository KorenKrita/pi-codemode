import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { UndoStore } from "../src/files/undo.ts";
import { createPiCodemodeExtension } from "../src/index.ts";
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
    if (killedBy) await expect(run("bash", { command: "true" })).rejects.toThrow(/status=killed, killedBy=timeout, signal=SIGTERM/);
  }
});

test("undo-purge distinguishes an incomplete purge from a successful one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-purge-ui-"));
  let run!: (args: string, ctx: unknown) => Promise<void>;
  const pi = { on() {}, registerTool() {}, registerCommand(name: string, command: { handler: typeof run }) {
    if (name === "codemode") run = command.handler;
  } } as unknown as ExtensionAPI;
  const { controller } = createPiCodemodeExtension({ settings: { codemode: { baseDir: dir, jobRunDir: join(dir, "run") } } })(pi);
  const events: string[] = [], ctx = { hasUI: false, ui: { notify: (_message: string, level: string) => events.push(level) } };
  try {
    const store = controller.getUndoStore();
    store.purge = async () => { throw new Error("unreadable record"); };
    await run("undo-purge", ctx);
    expect(events).toEqual(["error"]);
    store.purge = async () => {};
    await run("undo-purge", ctx);
    expect(events).toEqual(["error", "info"]);
  } finally { await controller.shutdown(); await rm(dir, { recursive: true, force: true }); }
});

test("session purge in memory mode also removes its earlier disk records", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-old-undo-"));
  // Memory mode must not create a directory, load a key or persist normal mutations.
  const history = join(dir, "session");
  const store = new UndoStore({ storageMode: "memory", purgeDirectory: history });
  try {
    await store.recordMutation({ filePath: join(dir, "f"), branchId: "a", preBytes: null, preHash: "absent", postHash: "updated" });
    expect(await readdir(dir)).toEqual([]);
    await mkdir(history);
    const id = randomUUID();
    for (const name of [id + ".undo", id + ".undo.pending", id + ".undo.evicted", "unrelated"]) await writeFile(join(history, name), "fixture");
    await store.purge();
    expect(await readdir(history)).toEqual(["unrelated"]);
    expect(await store.list()).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("direct read treats offset zero as the first line on both sides of the index threshold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-read-zero-"));
  const run = overrides({});
  try {
    for (const size of [65535, 65536]) {
      const path = join(dir, String(size));
      await writeFile(path, "one\ntwo\nthree\n".padEnd(size, "x"));
      for (const [offset, expected] of [[0, "one\ntwo"], [1, "one\ntwo"], [2, "two\nthree"]] as const) {
        const page = await run("read", { path, offset, limit: 2 });
        expect(page.structuredContent, `${size} bytes, offset ${offset}`).toMatchObject({ content: expected });
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});