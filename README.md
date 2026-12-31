# pi-codemode

A codemode-only execution plane for [Pi](https://github.com/earendil-works/pi) and [Pi-Bolt](https://github.com/opensec-git/Pi-Bolt): replaces sprawling tool schemas with a single `codemode` tool backed by a persistent QuickJS-WASI sandbox, unified background jobs, privacy-aligned multi-step undo, opt-in LLM argument repair, and local friction telemetry.

## Features

- **Single-tool loadout (`codemode`)**: Hides redundant tool declarations behind one stable top-level declaration via `prepareLoadout` while preserving verbatim `promptGuidelines`, pinning high-frequency tools via `pinnedTools`, and dynamically trimming tools/adapters absent in minimal hosts. Registers **zero slash commands** so your `/` palette stays uncluttered.
- **Persistent QuickJS-WASI runtime**: Executes cells in a lazily started `quickjs-wasi@3.7.0` Worker with `SharedArrayBuffer` cancellation, OOM containment, per-cell lexical scoping (`const`/`let`/`var`/`function`/`class` persist across successful cells without rewriting declarations), and mid-cell `barrier` controls (such as `acm.graft`) that atomically split pre/post-barrier output, clear or preserve VM state, and rebind target-branch `kept` helpers for same-cell continuation.
- **File I/O & zero-escape editing**:
  - `read`, `read.json`, `read.lines`, `read.hex` (strict UTF-8 text, BOM/CRLF handling, and pixel-verified PNG/JPEG/GIF/WebP/BMP image attachment)
  - `edit` (exact unique/batch replacement), `modify` (per-line EOL-preserving transform), `write` / `write.json` / `write.bytes` / `write.base64`, `trash`
  - For a per-call preview, pass `{ diff: true }` last to `edit` (single or batch), `modify`, `write` or `write.json`: `text((await modify(path, transform, { diff: true })).diff)`. An existing file must pass a full text read before the write. The preview includes two context lines, marks omissions and is capped at 3,000 characters. Only emit the parts you want in the conversation. For a known file changed by an external command, use `diff(before, after)` on two authorized reads; that interval includes concurrent edits too.
  - Postlude raw blocks (`=== raw:NAME === ... === end:NAME ===`) for literal text with no backslash, backtick, or `${...}` escaping
  - Privacy-aligned multi-step `undo(path, steps?)` / `undo.list(path?)` (`memory` by default, opt-in `encrypted-disk` using AES-256-GCM + macOS Keychain, with canonical-target symlink-retarget guards and zero plaintext preimage leakage into session JSONL)
- **Search, auto-paging & formatters**:
  - `grep`, `find`, `find.paths`, `ffind`, `ffind.paths` with transparent Pi built-in / FFF bridging and per-value upstream truncation tracking into auto-paged `@pN` pages
  - Oversized-output auto-paging with `page("pN")`, `page.put`, `page.list`, `page.pin`; branch-scoped `store`/`load`; and `preview`, `table`, `diff`, `image` helpers
- **Unified shell & background jobs**: `$(cmd)` / `` $`...` `` with `.background({ wake })`, `.timeout(ms)`, `.waitFor(ms)`, `.nothrow()`, `.quiet()`, `.cwd(dir)`, `.survive(flag?)`, `jobs()`, `job(id)`, and automatic T3 keep-alive while background jobs run.
- **Dual-track continuity**:
  - **Track A (always on)**: Branch-scoped `keep(name, fn)` and user-approved `personal.<name>` helpers.
  - **Track B (opt-in)**: Encrypted heap snapshots (`gzip` + `AES-256-GCM`, macOS Keychain) with 1 GiB global quota and 1h TTL pruning (prioritizing committed snapshots over orphaned `.tmp-*` files), plus automatic degradation to `off` with persistent context notices if the key store is unavailable.
- **MCP & tool discovery**: `describeNamespace()`, `searchTools()`, `describeTool()`, `describeTool.schema()`, `mcp(name)` proxy (`$tools`, `$help`, `$schema`, `$call`), and unified `help(topicOrGlobal?)`.
- **Opt-in Path 3 argument repair (`argRepair`)**: When an external or MCP tool fails immediate schema validation (tool body never executed), an optional repair model reshapes arguments under strict host-side **bidirectional value conservation** and **isolated tool-level risk classification** (cached on disk, never sees `rawArgs`). Strictly read-only tools auto-replay once with mandatory redacted `Arg repair notices`; write/mixed tools never auto-replay and attach co-redacted suggested arguments to the error. String and numeric credentials are symmetrically co-redacted across notices, suggestions, and telemetry.
- **Unified local friction telemetry**: Appends redacted, bounded JSONL events (`arg_repair`, `schema_normalize`, `cell_summary`, `tool_failure`, `discovery_lookup`, `runtime_lifecycle`, `ephemeral_vm_view`) to `<baseDir>/telemetry/events-YYYY-MM.jsonl` (`0700`/`0600`, offline-only, opt-outable, skipping test runners and non-persisted sessions by default) with a standalone CLI summary script.

## Installation

Install the package with Pi:

```bash
pi install git:github.com/KorenKrita/pi-codemode
```

Then enable `+codemode` in your Pi `settings.json` (`~/.pi/agent/settings.json` or `$PI_CODING_AGENT_DIR/settings.json`):

```json
{
  "defaultTools": ["+codemode"],
  "packages": [
    "git:github.com/KorenKrita/pi-codemode"
  ],
  "codemode": {
    "snapshots": "t3",
    "undoStorage": "encrypted-disk"
  }
}
```

If you run [Pi-Bolt](https://github.com/opensec-git/Pi-Bolt), recompile extensions after installing or updating:

```bash
pi-bolt compile
```

## Configuration (`settings.json`)

All options live under `codemode` (with optional environment variable overrides). Core `pi-codemode` has **zero LLM dependencies** unless `codemode.argRepair.enabled` is explicitly set to `true`.

| Key | Env override | Default | Description |
|---|---|---|---|
| `snapshots` | `PI_CODEMODE_SNAPSHOTS` | `"off"` | Track B encrypted heap snapshots: `"off"` \| `"t3"` \| `"on"` |
| `undoStorage` | `PI_CODEMODE_UNDO_STORAGE` | `"memory"` | Undo preimage storage: `"memory"` (RAM only) \| `"encrypted-disk"` (AES-256-GCM persisted across restarts) |
| `topLevelAsk` | `PI_CODEMODE_TOP_LEVEL_ASK` | `false` | Keep `ask_user_question` declared as a top-level tool |
| `topLevelAdvisor` | `PI_CODEMODE_TOP_LEVEL_ADVISOR` | `false` | Keep `advisor` declared as a top-level tool |
| `toolAdapters` | — | built-in defaults | Customize, rename, or disable `direct` / `terminal` / `barrier` tool adapters |
| `pinnedTools` | — | `[]` | Tool names or patterns pinned with compact signatures directly in the `codemode` description |
| `allowUnsafeLinuxSurvive` | `PI_CODEMODE_ALLOW_UNSAFE_LINUX_SURVIVE` | `false` | Allow `.survive(true)` under Linux systemd scopes |
| `baseDir` | `PI_CODING_AGENT_DIR` | `$PI_CODING_AGENT_DIR/codemode` (else `~/.pi/agent/codemode`) | Runtime state root (snapshots, undo, library, jobs, classify cache, telemetry) |
| `jobRunDir` | — | `~/.pi/agent/cm/run` | Short Unix socket directory for job supervisors |
| `defaultWaitForMs` | — | `45000` | Default shell observation window (ms) |
| `defaultCpuBudgetMs` | — | `30000` | Default per-cell synchronous CPU budget (ms) |
| `t3KeepAliveMs` | `PI_CODEMODE_KEEPALIVE_MS` | `1500000` (25m) | Keep-alive follow-up interval in T3 while background jobs run (`0` disables) |
| `t3ColdWake` | `PI_CODEMODE_T3_COLD_WAKE` | `false` | In T3 Code, auto-detach `.background({ wake: true })` jobs and cold-wake idle threads via `t3 thread send` + `input` hook conversion to `custom_message` |
| `t3BinPath` | `PI_CODEMODE_T3_BIN` | `~/.t3/bin/t3` or `t3` on `PATH` | Override path to the `t3` CLI binary used when `t3ColdWake` is enabled |

Set `PI_CODEMODE_WASM_OMG=1` to enable Bun’s optimizing WebAssembly compiler in Codemode VM children. This speeds up large checkpoint exports at the cost of extra memory per VM. An explicit `BUN_JSC_useOMGJIT` takes precedence.

Top-level Pi settings `shellPath`, `images.autoResize`, and `images.blockImages` are also honored.

### Opt-in Argument Repair (`codemode.argRepair`)

Disabled by default. Enable it to recover schema mismatches on external/MCP tools using a provider configured in your Pi `models.json`:

```json
{
  "codemode": {
    "argRepair": {
      "enabled": true,
      "provider": "local-responses",
      "model": "gpt-6-sol",
      "effort": "low"
    }
  }
}
```

| Key | Env override | Default | Description |
|---|---|---|---|
| `argRepair.enabled` | `PI_CODEMODE_ARG_REPAIR` | `false` | Enable Path 3 argument repair (`1`/`true` or `0`/`false`) |
| `argRepair.provider` | — | `"local-responses"` | Provider key in `models.json` (`openai-responses` or `openai-completions`) |
| `argRepair.model` | — | `"gpt-6-sol"` | Model ID used for argument repair |
| `argRepair.effort` | — | `"low"` | Reasoning effort: `"none"` \| `"low"` \| `"medium"` \| `"high"` |
| `argRepair.classifyProvider` / `classifyModel` / `classifyEffort` | — | inherits repair settings | Optional separate model for cold tool-level risk classification |
| `argRepair.baseUrl` / `apiKey` / `api` | — | resolved from `models.json` | Optional direct endpoint override (`api`: `"openai-responses"` \| `"openai-completions"`) |
| `argRepair.timeoutMs` | — | `10000` | Per-call timeout (ms, clamped `500..60000`) |
| `argRepair.readOnlyTools` | — | `[]` | Additional tool names treated as read-only (never overrides `nonReadOnlyTools` or mixed adapters) |
| `argRepair.nonReadOnlyTools` | — | `[]` | Tool names explicitly barred from auto-replay |
| `argRepair.cachePath` | — | `<baseDir>/arg-repair-classify-cache.json` | Disk cache path for tool-level risk classification (`false` disables disk cache) |

### Local Friction Telemetry (`codemode.telemetry`)

Enabled by default (strictly local, redacted, non-blocking JSONL):

| Key | Env override | Default | Description |
|---|---|---|---|
| `telemetry.enabled` | `PI_CODEMODE_TELEMETRY` | `true` | Enable local JSONL friction telemetry (`0`/`false` disables) |
| `telemetry.dir` | — | `<baseDir>/telemetry` | Directory storing monthly `events-YYYY-MM.jsonl` files (`0700`/`0600`) |
| `telemetry.maxPayloadChars` | — | `1200` | Per-field truncation bound for serialized payloads |

Inspect recent friction and argument-repair stats offline (no slash commands required):

```bash
bun scripts/telemetry-stats.ts [days=7] [telemetryDir]
```

## Development

```bash
bun run verify     # TypeScript typecheck + full test suite
bun run typecheck
bun test
```

See [`SPEC.md`](./SPEC.md) for the full design specification and runtime invariants.