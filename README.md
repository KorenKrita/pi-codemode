# pi-codemode

Codemode-only execution plane for [Pi](https://github.com/earendil-works/pi) and Pi-Bolt: a persistent QuickJS-WASI sandbox with per-cell lexical scoping, dual-track continuity, unified background jobs, privacy-aligned multi-step undo, and dynamic single-tool discovery.

## Features

- **Single-tool loadout**: Masks redundant tool declarations behind `codemode` while preserving verbatim `promptGuidelines` and automatically trimming tools/adapters absent in minimal hosts (such as `barepi`).
- **Persistent QuickJS-WASI runtime**: Runs cells in an isolated `quickjs-wasi@3.7.0` Worker with sub-100ms `SharedArrayBuffer` cancellation, OOM containment, and cross-cell `const`/`let`/`var`/`function`/`class` persistence.
- **File I/O & zero-escape editing**:
  - `read`, `read.json`, `read.lines`, `read.hex` (UTF-8 strict text, BOM/CRLF handling, and pixel-decoded PNG/JPEG/GIF/WebP/BMP image attachment)
  - `edit` (exact unique/batch replacement), `modify` (line-ending-preserving transform), `write` / `write.json` / `write.bytes` / `write.base64`, `trash`
  - Postlude raw blocks (`=== raw:NAME === ... === end:NAME ===`) for literal text without escaping backslashes, backticks, or `${...}`
  - Privacy-aligned multi-step `undo(path, steps?)` / `undo.list(path?)` with symlink-retarget guards and zero plaintext preimage leakage into session JSONL
- **Unified shell & background jobs**: `$(cmd)` / `$\`...\`` with `.background({ wake: boolean })`, `.timeout(ms)`, `.waitFor(ms)`, `.nothrow()`, `.quiet()`, `.cwd(dir)`, `.survive(flag?)`, plus `jobs()` and `job(id)`.
- **Dual-track continuity**:
  - **Track A (always on)**: Branch-scoped `keep(name, fn)` and approved `personal.<name>` helpers.
  - **Track B (opt-in)**: Encrypted heap snapshots (`AES-256-GCM` + `gzip`, macOS Keychain).
- **MCP & tool discovery**: `describeNamespace()`, `searchTools()`, `describeTool()`, `describeTool.schema()`, `mcp(name)` proxy (with `$tools`, `$help`, `$schema`, `$call`), and unified `help(topicOrGlobal?)`.

## Installation

Add the package path to `packages` (last entry so `prepareLoadout` sees all registered tools) and enable `+codemode` in `~/.pi/agent/settings.json`:

```json
{
  "defaultTools": ["+codemode"],
  "packages": [
    "/path/to/pi-codemode"
  ],
  "codemode": {
    "snapshots": "t3",
    "undoStorage": "encrypted-disk"
  }
}
```

If you use Pi-Bolt, recompile extensions after installing or updating `pi-codemode`:

```bash
~/.pi/agent/skills/pi-bolt-full-compile/full-compile.sh --launcher ~/.pi/bare/pi
```

## Configuration (`settings.json`)

All keys live under `codemode` (with optional environment overrides):

| Key | Env override | Default | Description |
|---|---|---|---|
| `snapshots` | `PI_CODEMODE_SNAPSHOTS` | `"off"` | Track B encrypted heap snapshots: `"off"` \| `"t3"` \| `"on"` |
| `undoStorage` | `PI_CODEMODE_UNDO_STORAGE` | `"memory"` | Undo preimage storage: `"memory"` \| `"encrypted-disk"` |
| `topLevelAsk` | `PI_CODEMODE_TOP_LEVEL_ASK` | `false` | Keep `ask_user_question` declared top-level |
| `topLevelAdvisor` | `PI_CODEMODE_TOP_LEVEL_ADVISOR` | `false` | Keep `advisor` declared top-level |
| `topLevelNewContext` | `PI_CODEMODE_TOP_LEVEL_NEW_CONTEXT` | `false` | Keep `new_context` declared top-level |
| `toolAdapters` | — | built-in defaults | Customize, rename, or disable direct/terminal tool adapters |
| `allowUnsafeLinuxSurvive` | `PI_CODEMODE_ALLOW_UNSAFE_LINUX_SURVIVE` | `false` | Allow `.survive(true)` under Linux systemd scopes |
| `baseDir` | — | `~/.pi/agent/codemode` | Runtime state directory (snapshots, undo, library, jobs) |
| `jobRunDir` | — | `~/.pi/agent/cm/run` | Short Unix socket directory for job supervisors |
| `defaultWaitForMs` | — | `45000` | Default shell observation window (ms) |
| `defaultCpuBudgetMs` | — | `30000` | Default per-cell synchronous CPU budget (ms) |
| `t3KeepAliveMs` | `PI_CODEMODE_KEEPALIVE_MS` | `1500000` (25m) | Keep-alive follow-up interval in T3 while background jobs run (`0` disables) |

Top-level Pi settings `shellPath`, `images.autoResize`, and `images.blockImages` are also honored.

## Slash Commands

- `/codemode status` — Show runtime state, snapshot mode, undo storage, and VM memory.
- `/codemode library` — List saved personal helpers.
- `/codemode recycle` — Reset the QuickJS VM (preserves kept helpers and session `store`).
- `/codemode purge` — Permanently delete all encrypted snapshots (confirms in interactive UI).
- `/codemode undo-purge` — Permanently clear tracked undo history for the session.

## Development

```bash
bun run verify   # TypeScript typecheck + full test suite
bun run typecheck
bun test
```

See [`SPEC.md`](./SPEC.md) for the full design specification and runtime invariants.
