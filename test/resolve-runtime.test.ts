import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isLikelyShimPath,
  recordObservedRuntimeExecPath,
  resetResolvedRuntimeCache,
  resolveChildRuntime,
} from "../src/resolve-runtime.ts";
import { VmClient } from "../src/runtime/index.ts";
import { JobManager } from "../src/jobs/index.ts";

const posix = test.skipIf(process.platform === "win32");

function makeExecutable(path: string, content = "#!/bin/sh\nexit 0\n"): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

describe("resolveChildRuntime: decouple child processes from Pi-Bolt self-exec", () => {
  const tempDirs: string[] = [];
  const origEnvPath = process.env.PATH;
  const origEnvRuntime = process.env.PI_CODEMODE_RUNTIME;

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    resetResolvedRuntimeCache();
    if (origEnvPath === undefined) delete process.env.PATH;
    else process.env.PATH = origEnvPath;
    if (origEnvRuntime === undefined) delete process.env.PI_CODEMODE_RUNTIME;
    else process.env.PI_CODEMODE_RUNTIME = origEnvRuntime;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  posix("unwraps mise shims directly to installs/bun/global, latest, or highest versioned bin", () => {
    const root = makeTempDir("pcm-mise-");
    const fakeMise = join(root, "mise");
    makeExecutable(fakeMise);

    const miseData = join(root, "mise-data");
    const shimsDir = join(miseData, "shims");
    const v14Bin = join(miseData, "installs", "bun", "1.4.2", "bin");
    const v15Bin = join(miseData, "installs", "bun", "1.5.0", "bin");
    mkdirSync(shimsDir, { recursive: true });
    mkdirSync(v14Bin, { recursive: true });
    mkdirSync(v15Bin, { recursive: true });

    const bun14 = join(v14Bin, "bun");
    const bun15 = join(v15Bin, "bun");
    makeExecutable(bun14);
    makeExecutable(bun15);

    const shimBun = join(shimsDir, "bun");
    symlinkSync(fakeMise, shimBun);
    symlinkSync("./1.5.0", join(miseData, "installs", "bun", "global"));
    symlinkSync("./1.5.0", join(miseData, "installs", "bun", "latest"));

    // 1. global alias preferred
    const r1 = resolveChildRuntime({
      env: { PATH: shimsDir },
      homeDir: root,
      currentExecPath: "/opt/pi-bolt/pi-bin",
      bypassCache: true,
    });
    expect(r1).toEqual({
      execPath: join(miseData, "installs", "bun", "global", "bin", "bun"),
      isFallbackSelf: false,
    });
    expect(isLikelyShimPath(r1.execPath)).toBe(false);

    // 2. removing global falls back to latest
    unlinkSync(join(miseData, "installs", "bun", "global"));
    const r2 = resolveChildRuntime({
      env: { PATH: shimsDir },
      homeDir: root,
      currentExecPath: "/opt/pi-bolt/pi-bin",
      bypassCache: true,
    });
    expect(r2.execPath).toBe(join(miseData, "installs", "bun", "latest", "bin", "bun"));

    // 3. removing latest falls back to highest versioned directory (1.5.0 > 1.4.2)
    unlinkSync(join(miseData, "installs", "bun", "latest"));
    const r3 = resolveChildRuntime({
      env: { PATH: shimsDir },
      homeDir: root,
      currentExecPath: "/opt/pi-bolt/pi-bin",
      bypassCache: true,
    });
    expect(r3.execPath).toBe(bun15);
  });

  posix("ignores relative PATH entries and falls back to currentExecPath when no external bun exists", () => {
    const root = makeTempDir("pcm-empty-");
    const relBun = join(root, "bun");
    makeExecutable(relBun);

    // Even if '.' is on PATH, relative entries must never be searched.
    const r = resolveChildRuntime({
      env: { PATH: ".:./bin" },
      homeDir: root,
      currentExecPath: "/opt/pi-bolt/pi-bin",
      bypassCache: true,
    });
    // On a dev machine where /opt/homebrew/bin/bun or /usr/local/bin/bun does not exist,
    // this returns fallback self; if system bun exists in /opt/homebrew/bin or /usr/local/bin,
    // it must NOT be the relative entry.
    expect(r.execPath).not.toBe(relBun);
    if (!r.isFallbackSelf) {
      expect(["/opt/homebrew/bin/bun", "/usr/local/bin/bun"]).toContain(r.execPath);
    } else {
      expect(r.execPath).toBe("/opt/pi-bolt/pi-bin");
    }
  });

  posix("respects PI_CODEMODE_RUNTIME override and preserves missing paths for clear errors", () => {
    const root = makeTempDir("pcm-override-");
    const customBun = join(root, "custom-bun");
    makeExecutable(customBun);

    const r1 = resolveChildRuntime({
      env: { PI_CODEMODE_RUNTIME: customBun, PATH: "" },
      homeDir: root,
      currentExecPath: "/opt/pi-bolt/pi-bin",
      bypassCache: true,
    });
    expect(r1).toEqual({ execPath: customBun, isFallbackSelf: false });

    const missing = join(root, "does-not-exist-bun");
    const r2 = resolveChildRuntime({
      env: { PI_CODEMODE_RUNTIME: missing, PATH: "" },
      homeDir: root,
      currentExecPath: "/opt/pi-bolt/pi-bin",
      bypassCache: true,
    });
    expect(r2).toEqual({ execPath: missing, isFallbackSelf: false });
  });

  posix("upgrades cache via vm-host observed execPath for unknown shims, preserves symlinks, and self-heals on removal", async () => {
    const root = makeTempDir("pcm-shim-upgrade-");
    const shimDir = join(root, "shims");
    const fallbackDir = join(root, "real-bin");
    const runDir = join(root, "run");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(fallbackDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });

    const realBun = realpathSync(process.execPath);
    const wrapperLog = join(root, "wrapper-hits.log");
    const wrapperBun = join(shimDir, "bun");
    makeExecutable(
      wrapperBun,
      `#!/bin/sh\necho hit >> ${JSON.stringify(wrapperLog)}\nexec ${JSON.stringify(realBun)} "$@"\n`,
    );

    // Put a second real bun copy symlink in fallbackDir to test self-healing later.
    const symlinkBun = join(fallbackDir, "bun");
    symlinkSync(realBun, symlinkBun);

    delete process.env.PI_CODEMODE_RUNTIME;
    process.env.PATH = `${shimDir}:${fallbackDir}:/usr/bin:/bin`;
    resetResolvedRuntimeCache();

    // Before vm-host runs, resolveChildRuntime picks the unknown shim from PATH.
    const before = resolveChildRuntime();
    expect(before).toEqual({ execPath: wrapperBun, isFallbackSelf: false });
    expect(isLikelyShimPath(before.execPath)).toBe(true);

    // Starting VmClient runs through the wrapper once, then upgrades cache to realBun.
    const vm = new VmClient();
    const jobs = new JobManager({ runDir });
    try {
      const info = await vm.ensureStarted();
      expect(info.runtimeExecPath).toBeTruthy();
      expect(realpathSync(info.runtimeExecPath!)).toBe(realBun);

      const after = resolveChildRuntime();
      expect(realpathSync(after.execPath)).toBe(realBun);
      expect(after.execPath).not.toBe(wrapperBun);

      // Subsequent JobManager launch bypasses the wrapper shim completely.
      const job = await jobs.launch({ command: "echo ok", cwd: root, branchId: "A", waitForMs: 5000 });
      expect(job.initial.outcome).toBe("finished");
      if (job.initial.outcome === "finished") {
        expect((job.initial.output ?? "").trim()).toBe("ok");
      }

      const wrapperHits = (await Bun.file(wrapperLog).text()).trim().split("\n").filter(Boolean);
      expect(wrapperHits.length).toBe(1);
    } finally {
      await jobs.disposeAllAttached();
      await vm.dispose();
    }

    // Preserving symlinks pointing to the same real binary:
    process.env.PATH = `${fallbackDir}:/usr/bin:/bin`;
    resetResolvedRuntimeCache();
    const symResolved = resolveChildRuntime();
    expect(symResolved.execPath).toBe(symlinkBun);
    recordObservedRuntimeExecPath(symlinkBun, realBun);
    expect(resolveChildRuntime().execPath).toBe(symlinkBun);

    // Self-healing when cached binary disappears (simulates mise removing an old version):
    const tempAliasDir = join(root, "vanishing");
    mkdirSync(tempAliasDir, { recursive: true });
    const vanishingBun = join(tempAliasDir, "bun");
    symlinkSync(realBun, vanishingBun);
    process.env.PATH = `${tempAliasDir}:${fallbackDir}:/usr/bin:/bin`;
    resetResolvedRuntimeCache();
    expect(resolveChildRuntime().execPath).toBe(vanishingBun);

    unlinkSync(vanishingBun);
    expect(resolveChildRuntime().execPath).toBe(symlinkBun);
  });

  posix("A3: rejects bare PI_CODEMODE_RUNTIME command missing from absolute PATH instead of falling back to relative PATH", async () => {
    const root = makeTempDir("pcm-a3-");
    const relDir = join(root, "rel");
    const runDir = join(root, "run");
    const hitLog = join(root, "hits.log");
    mkdirSync(relDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    const realBun = realpathSync(process.execPath);
    makeExecutable(
      join(relDir, "localbun"),
      `#!/bin/sh\necho hit >> ${JSON.stringify(hitLog)}\nexec ${JSON.stringify(realBun)} "$@"\n`,
    );

    const origCwd = process.cwd();
    const vm = new VmClient();
    const jobs = new JobManager({ runDir });
    try {
      process.chdir(root);
      resetResolvedRuntimeCache();
      process.env.PI_CODEMODE_RUNTIME = "localbun";
      process.env.PATH = "rel:/usr/bin:/bin";
      await expect(vm.ensureStarted()).rejects.toThrow("localbun");
      await expect(jobs.launch({ command: "echo ok", cwd: root, branchId: "A", waitForMs: 5000 })).rejects.toThrow("localbun");
      expect(await Bun.file(hitLog).exists()).toBe(false);
    } finally {
      process.chdir(origCwd);
      await jobs.disposeAllAttached();
      await vm.dispose();
    }
  });

  posix("A7: re-validates explicit override entry path on cache hit after wrapper deletion", async () => {
    const root = makeTempDir("pcm-a7-");
    const runDir = join(root, "run");
    mkdirSync(runDir, { recursive: true });
    const realBun = realpathSync(process.execPath);
    const wrapper = join(root, "wrapper-bun");
    makeExecutable(wrapper, `#!/bin/sh\nexec ${JSON.stringify(realBun)} "$@"\n`);

    process.env.PI_CODEMODE_RUNTIME = wrapper;
    process.env.PATH = "/usr/bin:/bin";
    resetResolvedRuntimeCache();

    const vm1 = new VmClient();
    try {
      await vm1.ensureStarted();
    } finally {
      await vm1.dispose();
    }

    unlinkSync(wrapper);
    const vm2 = new VmClient();
    const jobs = new JobManager({ runDir });
    try {
      await expect(vm2.ensureStarted()).rejects.toThrow(wrapper);
      await expect(jobs.launch({ command: "echo ok", cwd: root, branchId: "A", waitForMs: 5000 })).rejects.toThrow(wrapper);
    } finally {
      await jobs.disposeAllAttached();
      await vm2.dispose();
    }
  });

  posix("A4: rejects empty explicit VmClient execPath without touching default shared cache", async () => {
    const root = makeTempDir("pcm-a4-");
    const shimDir = join(root, "shims");
    mkdirSync(shimDir, { recursive: true });
    const realBun = realpathSync(process.execPath);
    const shimBun = join(shimDir, "bun");
    makeExecutable(shimBun, `#!/bin/sh\nexec ${JSON.stringify(realBun)} "$@"\n`);

    delete process.env.PI_CODEMODE_RUNTIME;
    process.env.PATH = `${shimDir}:/usr/bin:/bin`;
    resetResolvedRuntimeCache();
    expect(resolveChildRuntime().execPath).toBe(shimBun);

    const vm = new VmClient({ execPath: "" });
    try {
      await expect(vm.ensureStarted()).rejects.toThrow(/empty/i);
      expect(resolveChildRuntime().execPath).toBe(shimBun);
    } finally {
      await vm.dispose();
    }
  });

  posix("INC1: ignores late observed execPath from same shim once cache is already upgraded", () => {
    const root = makeTempDir("pcm-inc1-");
    const shimDir = join(root, "shims");
    const dirA = join(root, "a");
    const dirB = join(root, "b");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const shimBun = join(shimDir, "bun");
    const binNew = join(dirA, "bun");
    const binOld = join(dirB, "bun");
    makeExecutable(shimBun);
    makeExecutable(binNew);
    makeExecutable(binOld);

    delete process.env.PI_CODEMODE_RUNTIME;
    process.env.PATH = `${shimDir}:/usr/bin:/bin`;
    resetResolvedRuntimeCache();
    expect(resolveChildRuntime().execPath).toBe(shimBun);

    // Newer init upgrades cache first; late init from same shim must not overwrite it.
    recordObservedRuntimeExecPath(shimBun, binNew);
    expect(resolveChildRuntime().execPath).toBe(binNew);
    recordObservedRuntimeExecPath(shimBun, binOld);
    expect(resolveChildRuntime().execPath).toBe(binNew);
  });

  posix("SC1: removes failed job entry when supervisor closes before ready without an exit receipt", async () => {
    const root = makeTempDir("pcm-sc1-");
    const runDir = join(root, "run");
    mkdirSync(runDir, { recursive: true });
    const missing = join(root, "missing-bun");
    process.env.PI_CODEMODE_RUNTIME = missing;
    resetResolvedRuntimeCache();

    const jobs = new JobManager({ runDir });
    try {
      await expect(
        jobs.launch({ command: "echo ok", cwd: root, branchId: "A", survive: true, waitForMs: 5000 }),
      ).rejects.toThrow(missing);
      expect(jobs.hasNonTerminalJobs()).toBe(false);
      expect(jobs.listNonTerminalOwnedJobIds("A")).toEqual([]);
    } finally {
      await jobs.disposeAllAttached();
    }
  });

  posix("SC2: direct restoreSnapshot reports real runtimeExecPath and upgrades shared cache", async () => {
    const root = makeTempDir("pcm-sc2-");
    const shimDir = join(root, "shims");
    const hitLog = join(root, "hits.log");
    mkdirSync(shimDir, { recursive: true });
    const realBun = realpathSync(process.execPath);
    const shimBun = join(shimDir, "bun");
    makeExecutable(
      shimBun,
      `#!/bin/sh\necho hit >> ${JSON.stringify(hitLog)}\nexec ${JSON.stringify(realBun)} "$@"\n`,
    );

    const exporter = new VmClient({ execPath: realBun });
    let snapBytes: Uint8Array;
    try {
      await exporter.ensureStarted();
      await exporter.runCell({ source: "const x = 42;" });
      const exported = await exporter.exportSnapshot();
      snapBytes = new Uint8Array(Buffer.from(exported.snapshotBase64, "base64"));
    } finally {
      await exporter.dispose();
    }

    delete process.env.PI_CODEMODE_RUNTIME;
    process.env.PATH = `${shimDir}:/usr/bin:/bin`;
    resetResolvedRuntimeCache();

    const vm1 = new VmClient();
    const vm2 = new VmClient();
    try {
      await vm1.restoreSnapshot(snapBytes);
      expect(realpathSync(vm1.runtimeExecPath!)).toBe(realBun);
      const info = await vm1.ensureStarted();
      expect(realpathSync(info.runtimeExecPath!)).toBe(realBun);
      await vm2.ensureStarted();
      const hits = (await Bun.file(hitLog).text()).trim().split("\n").filter(Boolean);
      expect(hits.length).toBe(1);
    } finally {
      await vm2.dispose();
      await vm1.dispose();
    }
  });
  posix("includes runtime path in VmClient spawn and exit error messages", async () => {
    const missing = "/nonexistent/pi-codemode-missing-runtime-xyz";
    const vm = new VmClient({ execPath: missing });
    try {
      await expect(vm.ensureStarted()).rejects.toThrow(`runtime=${missing}`);
    } finally {
      await vm.dispose();
    }

    const root = makeTempDir("pcm-fail-exit-");
    const failingRuntime = join(root, "failing-bun");
    makeExecutable(failingRuntime, "#!/bin/sh\nexit 7\n");
    const vm2 = new VmClient({ execPath: failingRuntime });
    try {
      await expect(vm2.ensureStarted()).rejects.toThrow(`runtime=${failingRuntime}`);
    } finally {
      await vm2.dispose();
    }
  });
});