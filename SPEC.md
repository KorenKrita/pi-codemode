# `pi-codemode` 终极版设计规范（Ultimate Edition SPEC）

> 状态：现行实现规范（已同步 Path 3 参数修补、统一本地遥测、T3 25 分钟保活与零斜杠命令改动）。

---

## 0. 目标、运行环境与范围边界

### 0.1 目标
将 Pi 的日常执行平面重构为**单一顶层工具 `codemode`（Codemode-Only）**：
- 模型只面对一个极简、提示词缓存高度稳定的顶层工具声明，所有数据面读写、搜索、Shell/长任务、MCP 生态、工作笔记、历史检索、状态持久化和控制面交接均在统一脚本环境中完成。
- 面向多模型日常主力（Claude Opus / Sonnet / Fable、GPT-6 / 6.1 / 6.2 Astra / Sol / Luna、Gemini 4、DeepSeek / GLM / Kimi）与重度 MCP 场景（T3 80+ 工具、exa、anysearch、context7、cua、ocu、pinky）。

### 0.2 运行环境与跨平台矩阵
- **主要验证平台**：macOS arm64（Apple Silicon），支持标准 Pi 与 Pi-Bolt（AOT 独立二进制）以及 T3 Code（`pi --mode rpc`，30 分钟空闲回收）。`pi-codemode` 通过自身 `package.json` 精确锁定运行时依赖 `"quickjs-wasi": "3.7.0"`（不复用宿主可能自带的旧版本）。
- **跨平台支持**：支持 macOS、Linux 与 Windows。所有依赖平台原语的能力（macOS Keychain 加密快照/磁盘撤销、进程组脱离存活）在不支持的平台上**显式拒绝并清晰报错**，绝不静默降级为不安全实现。

### 0.3 明确不包含（Non-Goals）
- **不包含 `applyPatch`**（用户已明确取消；文件编辑收敛为 `edit`、`write`、`modify` + 后置 raw blocks）。
- **不包含项目/仓库级自动加载或自动执行助手库**（避免克隆不可信仓库时自动执行脚本）。
- **不包含明文快照回退或无条件明文磁盘撤销日志**（隐私边界与快照加密开关严格对齐）。
- **不包含空参数调用自动返回 schema 的魔术行为**（统一由 `help(x)` 与校验错误中的 TS 声明承担）。
- **不注册任何 `/` 斜杠命令**：保持宿主命令面板干净；状态查看、重置、清理与遥测复盘均通过脚本原语或离线脚本完成。

---

## 1. 工具表面与控制平面（Tool Surface & Control Plane）

### 1.1 单一顶层工具声明与被隐藏外部插件的自动索引
- **Wire name**：`codemode`，`executionMode: "sequential"`。
- **动态裁剪与延迟发现**：使用 `prepareLoadout` 隐藏其余数据面工具；使用 `reachesTools` 告知 Pi / 内置 MCP 需要准备哪些底层工具或 MCP 服务器。
- **极简声明描述（保障 Prompt Cache 稳定）**：顶层工具描述主体只保留 **12 个核心全局入口** 与极简的「读 → 改 → 跑 / 发现 / 作业」引导：
  1. `tools` / `mcp`
  2. `$`
  3. `read`
  4. `edit`
  5. `write`
  6. `modify`
  7. `grep`
  8. `find`
  9. `preview`
  10. `vars`
  11. `ask`
  12. `keep`
  - 末尾附加一行**固定不变的 `help()` 路标**：`help() lists all helpers; use help("files" | "jobs" | "state" | "mcp" | "output" | "options") for details.`（不在顶层卡片里逐一枚举 `undo`/`raw`/`ffind`/`table`/`diff`/`models` 等内置扩展助手）。
- **通过 `prepareLoadout` 自动索引被隐藏的外部插件工具与强制规则（替代 `codemode-only.ts`）**：
  - Pi 会在**所有 `before_agent_start` 执行完毕后**调用 `prepareLoadout(loadout)`（`core/agent-session.js:594-610, 1244-1291, 1394-1400, 1561-1599`），并在活跃工具集变化时重算。`pi-codemode` 的 `prepareLoadout` 同时返回 `hiddenDeclarations` 与 `descriptions.codemode`，**彻底消除 `codemode-only.ts` “必须放在 `settings.json` 最后加载”的脆弱顺序依赖，也不再注入冗余的 `<codemode_only_tools>` 系统提示段**。
  - **双起点派生（严格区分隐藏与宣传，零手写白名单）**：
    - **`hiddenDeclarations` 从 `loadout.registered` 与分支历史并集派生**：取 `loadout.registered` **并上当前分支历史 `system` 消息 `toolsAdded` 中出现过的工具名**，再减去 `codemode` 及按配置显式放回顶层的终结控制工具。此举既覆盖 `tool_search` 等 `model-only` 工具与同进程内被撤下后重注册为 `exposure: "hidden"` 的 MCP 工具，也覆盖**跨进程恢复旧会话时已完全卸载/尚未注册的历史工具**，防止 `_installHiddenDeclarationsProjection()`（`core/agent-session.js:1416-1433`）按集合过滤历史首条 system 消息的 `toolsAdded` 时把已失效工具 schema 漏回开启 `supportsMidConvoToolChanges` 的 Anthropic 顶层声明。
    - **隐藏外部插件索引从 `loadout.callable` 派生**：严禁把 `exposure: "hidden"`、未激活 `direct` 或 `model-only` 工具宣传为脚本可调；减去当前配置仍直接声明在顶层的工具，并跳过以下**摘要行**以避免重复：
    - `pi-codemode` 自己内置覆盖的 8 个 Pi 基础工具（`read`/`write`/`edit`/`bash`/`powershell`/`grep`/`find`/`ls`）；
    - `codemode` 自身与 `tool_search`；
    - §1.2 终结控制原语（`ask_user_question`/`advisor`/`new_context` 及其别名）；
    - 具有 `loadout.getNamespace(name)` 且**对应 MCP 命名空间已被 `<mcp_servers>` 覆盖**（命名空间级去重是有意的提示词压缩取舍：单个 MCP 子工具名不逐一塞进顶层描述，而是按需经 `searchTools()` / `help()` 发现，强制规则仍通过下方 `getPromptGuidelines` 完整保留），或 `t3-tool-index.ts` 的实际前缀 `mcp__t3-code__` 确实命中对应 T3 项时跳过其摘要行（若出现下划线规范名 `mcp__t3_code__*` 未被 `t3-tool-index.ts` 且未被 `<mcp_servers>` 覆盖则不盲跳，防止双跳过隐身）。
    - 其余全部自有或第三方扩展工具（如 `read_audio`、`read_video`、`session_search`/`session_read`/`session_query`、`memory_checkin`、`day_note`、`codex-research` 以及未来新装插件）均**自动收录**。
  - **区分「摘要去重」与「规则必留」**：
    - 对每个收录工具输出确定性的脚本可调用名（`-` → `_`）+ 首句短摘要（≤ 250 字符）；
    - 对所有适用工具（包括被包装工具若其有效覆写新增了规则）调用 `loadout.getPromptGuidelines(name)`，**原样不删减保留**（按工具分组、保持作者顺序、精确去重），绝不静默截断强制规则或仅藏在 `help()` 里；对自有扩展，强制性约束必须放在 `promptGuidelines` 中而非埋在长 `description` 里。
  - **字节确定性与缓存边界**：按规范 namespace/name 字典序排序，绝不写入就绪状态、时间戳、路径或连接数，保证在回退配置与工具元数据均未变时（含 MCP 常规断连/重连）不破坏 provider 提示词缓存（用户主动改动顶层回退配置导致的描述变化属预期行为）。运行期动态晚注册的工具在下次 `prepareLoadout` 触发前，可通过沙箱内实时 `help()` / `searchTools()` / `ALL_TOOLS` 发现。注明单编排器前提：多个 `prepareLoadout` hook 返回同键 `descriptions.codemode` 时按 last-hook-wins 合并。
- **编辑引导口径**：默认说明只教两种编辑原语（`edit` 做精准唯一定位替换，`modify` 做计算式变换）加一个字面量逃生舱（文本含 `\` 或反引号时使用后置 raw block；**`raw` 是字面量机制，不是第三套编辑器**）。

### 1.2 终结型控制请求（Terminal Controls：`ask` / `advisor` / `new_context`）
凡是语义上需要**宿主接管并中断当前模型决策链**的能力，均遵循统一终结协议（单靠 `sequential` 队列不足以保证语义安全）：

1. **关门与排空（Admission Close & Drain）**：guest 调用终结原语时，宿主**在等待 UI 或外部咨询之前**立刻关闭当前 cell 的新工具准入，拒绝之后任何并发微任务发起的新调用；对已发出但尚未结束的同胞副作用，按规则等待短暂收尾或标记为 `abandoned` 记入副作用账本。
2. **整批闩锁（Batch Latch）**：宿主设置绑定到**当前发出请求的 assistant 消息 ID**的 latch flag（由 `execute()` 通过 `ctx.sessionManager.getBranch()` 按当前 `outerToolCallId` 反查已写入分支树的所属 assistant 条目 ID，已核实 `agent-loop.js:325-338` 与 `agent-session.js:818-833` 在调用 `execute()` 前已完成 assistant 消息落盘），锁死同一条 assistant 消息里预先排队的后续同胞 `codemode` 调用（所有到达 `codemode` latch 入口的后续同胞直接返回 `"skipped: control request pending"`；若在顶层终结工具等待期间用户显式触发会话级 abort，Pi 原生会在进入 `execute()` 前直接以 `"Operation aborted"` 终止后续同胞，同样保证零副作用）。**当用户通过 §1.2.4 回退开关将 `ask_user_question`/`advisor`/`new_context` 放回顶层时，`pi-codemode` 同样经由 Pi 的 `tool_execution_end` 钩子确认该顶层工具实际执行过（`durationMs` 有值，包括 0），再按同一 assistant 消息 ID 置位此 Batch Latch**，防止顶层终结调用后同消息内预先排队的 `codemode` 绕过闩锁继续执行。在 `turn_end` 只释放该 assistant 的记录，`agent_settled` 时清理剩余记录；**用户中途排队发来的新输入绝不得解锁旧 assistant 消息尚未执行的同胞调用**。
3. **宿主接管与原样回显**：宿主先显式调用一次 `globalThis.__cellPublish()` 保存控制请求前已初始化的顶层绑定（见 §2.4），随后结束 guest cell，仍在当前外层 `codemode` 调用内接管执行控制动作，并将结果原样回显到外层输出中。
4. **独立回退开关**：`ask`、`advisor`、`new_context` 各自提供独立的配置项，若实测某模型收进脚本后显著性下降，可单独将其恢复为顶层工具，无需改动架构。
5. **可配置适配器表与精简宿主动态裁剪（`codemode.toolAdapters`）**：终结型（`ask_user_question`/`advisor`/`new_context`）与直通型（`notes`/`history`）适配器均由配置表驱动，支持自定义、改名或禁用；在未注册这些工具（或未注册 `grep`/`find`）的精简宿主（如 `barepi`）中，顶层工具描述、全局目录与 `help()` 自动隐藏缺失能力，运行期误调在封格前直接返回 `TOOL_NOT_FOUND`。

各终结原语的具体契约：
- **`ask(questions)`**：
  - 必须通过嵌套 `ctx.executeTool("ask_user_question", ...)` 调用（绝不直接调用裸 `ctx.ui.select`），确保 T3 收到完整的 `toolArgs` 以渲染交互 UI；已核实 T3 `customAnswerRoute` 支持单选自由文本输入，多选（multi-select）交互列为 §7.2 独立集成验收项。
  - 绑定 `{ processEpoch, outerToolCallId, dialogId }`，**严禁接受来自前一个进程纪元的迟到回答**。
  - 弹窗打开期间抑制异步 job 完成的 steering 抢占。
  - 返回明确区分四种终态的结构化结果：`answered`、`dismissed`、`not_displayed`、`interrupted`（不得压扁成裸数字索引）。
- **`advisor()`**：
  - 仅转发对话转录以及当前 cell **显式发布的有界证据与副作用账本**（含已记录的 `abandoned` 行），严禁倾倒整个 VM 堆或私密日志。
  - 保留原有的「在下一条可见回复中向用户说明 advisor 要点」披露提醒。
- **`new_context(opts?)`**：
  - 正常调度换窗，**不调用 `ctx.abort()`**，锁死同胞 batch。
  - 向换窗上下文注入当前 `vars()` 名称与类型元数据清单；**不自动宣称**易失内存数据已被持久保存。

### 1.3 普通数据面调用
- `notes(...)` 与 `history(...)` 属于普通数据调用，可直接在脚本内与读写、命令混排执行，不触发终结闩锁。

### 1.4 T3 权限语义与钩子分层
- 尽管用户日常在 T3 中使用全放行权限模式，本扩展仍保持与 T3 权限模型的完全兼容（零额外成本且同时保住 T3 原生卡片渲染与远程后端选择）：
  - 嵌套调用文件修改与命令执行时，**保留真实工具名 `bash`、`edit`、`write`**（保证 `auto-accept-edits` 按工具名识别和 T3 原生 `command_execution` 渲染不失效）。
  - 原始文件读取工具（raw-read）及 `grep`/`find` 包装器声明 `annotations.readOnlyHint: true`。
  - **钩子分层**：所有用户自维护的**展示类** `tool_result` 装饰器在检测到 `parentToolCallId` 时跳过修饰；**权限审批、敏感信息脱敏与用量计量钩子保持全程生效**。

### 1.5 既有扩展配套修改与退场清单
- **保留并打补丁（用户自有扩展）**：
  1. `pi-note-context`：
     - 维护/换窗保护守卫放行外层 `codemode`，同时拦截其内部非 `notes` 的嵌套调用；
     - 仅按实际发生的 checkpoint / review 计数；
     - `history` 标记并跳过自身回显（self-echo）结果；
     - 换窗时接入 `vars()` 元数据清单；
     - **25 分钟 `idleTidy` 协调**：① 当 `idleTidy` 触发 `new_context()` 换窗时，原样保留其 `TIDY_CONTINUE`（「整理完毕，不续跑 `Next`」）指令；② 鉴于 `pi-note-context/src/index.ts:771-800` 在 `agent_settled` 先清空 `idleTidy.activeRequest` 随后才调用 `ctx.compact` 并在 `onComplete` 中以 `followUp` 投递 `TIDY_CONTINUE`，且 `tidyContinuation` 在下一次 `agent_settled` 才由 `pi-note-context` 自己清零，`pi-note-context` 补丁既对外暴露完整整理忙态（`idleTidy.activeRequest !== null || inFlightRollover !== null || tidyContinuation !== null`），又在三字段**从忙转为全闲的瞬间主动发射 `pi.events.emit("pi-note-context:idle", { sessionId })`**；`pi-codemode` 同时监听 `agent_settled` 与 `pi-note-context:idle` 排空待发唤醒通知，无论扩展加载顺序先后都不会卡死，且绝不与 `TIDY_CONTINUE` 同批混入 `followUp` 队列；
     - 其展示类 `tool_result` 装饰器在 `parentToolCallId` 存在时跳过。
  2. `advisor`：支持接收有界的已发布 cell 证据与账本，并保持披露提醒不丢失。
  3. `rpiv-ask-user-question`：在 inline 模式下显式允许被嵌套调用（解除当前 `model-only` 限制，使 `ctx.executeTool("ask_user_question", ...)` 可调用）；支持四态结构化返回（`answered` / `dismissed` / `not_displayed` / `interrupted`）以及 `AbortSignal` / 取消处理。
- **保留不移除**：`block-tool-search`（注意它只拦执行不拦声明，必须在实现前验证晚连 MCP 后真实发送给 provider 的工具列表 payload）。
- **退场移除**：`pi-then-run`、`SoL-Pi`、`codemode-only.ts`、`pi-hashline-edit-pro`，以及**完整移除 `extensions/bg`**（该扩展注册了 `name: "bash"` 与独立 `bg_*`，移除后由 `pi-codemode` 注册唯一的 job-mode `bash` 覆写，避免同名工具冲突）。

---

## 2. 运行时架构与变量绑定语义（Runtime & Per-Cell Lexical Scope）

### 2.1 懒启动单会话 JIT 子进程
- **按需拉起与 Worker 异步中断分离**：仅在当前会话首次调用 `codemode` 时懒启动独立子进程：`BUN_BE_BUN=1 <process.execPath> <trusted-path>/vm-host.js`（已在实机 `pi --mode rpc` 验证 `process.execPath` 指向真实二进制 `~/.pi-bolt/pi-bolt-darwin-arm64/pi-bin`，而非外层 launcher）。`vm-host.js` 主线程仅负责与 Pi 主进程 IPC 通信，收到取消指令后立即写入共享内存原子标志 `Atomics.store(ctrlBuf, 0, 1)`；真正的 QuickJS-WASI VM 实例运行在 `vm-host.js` 内部的一个轻量子 `Worker` 线程中，彻底避免 guest 同步死循环或微任务排空阻塞子进程主线程接收 IPC 取消消息。
- **环境与路径卫生**：启动子进程前清洗继承的启动/preload 环境变量（如 `NODE_OPTIONS`、`BUN_OPTIONS`、`LD_PRELOAD`/`DYLD_*` 等）及与 VM 无关的凭据环境变量；固定使用受信辅助脚本路径与受信工作目录。
- **IPC 与标准流隔离**：子进程 `stdio: ['ignore', 'ignore', <logfd>, 'ipc']`，彻底杜绝任何日志污染 Pi RPC 的 `stdout` JSONL 通道。
- **热身 JIT 自检**：子进程启动时执行 700k 循环自检确认 JIT 已生效（通过阈值 `< 150 ms`；本机实测 38.9 ms；未开启 JIT 的解释执行会高一个量级，超时直接告警）。

### 2.2 QuickJS-WASI 沙箱与内置能力
- **引擎与精确依赖锁定**：在 `pi-codemode` 自身的 `package.json` 中**精确锁定 `"quickjs-wasi": "3.7.0"`**（不写 `^` 浮动范围，也不复用 Pi 本体自带的 `3.6.2`）；独立 JIT 子进程 `vm-host.js` 从同一个已解析包目录加载配套的 JS wrapper、`quickjs.wasm` 与全部 `.so` 扩展（与 Pi 内置 `3.6.2` 进程隔离、零冲突）。注意 `3.7.0` 升级 QuickJS-NG 至 0.18.0 后 **guest OOM 会跳过 `catch` 与 `finally`**（且 `3.6.3` 修复了 deferred Promise 未使用 resolver 的内存驻留、`3.6.4` 修复了回调名编码异常保留），因此变量发布、桥接清理与账本记账必须完全由宿主把控。WASM 沙箱内运行用户代码，不把模型代码放进 Bun `node:vm`。
- **内置 `.so` 动态链接扩展**：
  - `url` + **双向联动 `URL#searchParams` shim**（实测 `url.so` 原生 `URL.prototype.searchParams === undefined`；通过 `WeakMap` + `Proxy` 实现 `u.searchParams.set/append/delete/sort` 与 `u.search` 双向同步）。
  - `encoding`（`TextEncoder` / `TextDecoder`）。
  - `structured-clone`（`structuredClone`）。
  - `crypto`（通过扩展级 WASI `random_get` 桥接宿主 `crypto.getRandomValues`）。
- **可取消定时器**：宿主托管的 `sleep(ms)`，响应 cell 取消信号立即清理，不遗留悬挂定时器。
- **不可变引导 PRNG（解决快照重放）**：在首个用户 cell 执行前，以 `Object.defineProperty(Math, "random", { value: freshRandom, writable: false, configurable: false })` 安装基于宿主/WASI `crypto.getRandomValues` 的随机数源。即使首个 cell 提前捕获 `const r = Math.random`，快照恢复到新 VM 实例后每次调用仍读取当前纪元实时熵源，绝不重放旧随机序列。

### 2.3 句柄安全、微任务泵与资源上限
- **严格同步提取句柄**：所有注册到 QuickJS 的宿主回调函数必须在同步栈帧内把传入的 `JSValueHandle` 全部提取为原生 JS 值或完成 `dup()`/`dispose()`，严禁跨 `await` 持有任何借用句柄。
- **彻底绕开自动排干的有界单步微任务泵 + 共享内存实时中断（根治异步 OOM 吞没与取消偷跑）**：
  - 已实查 `quickjs-wasi@3.7.0`（`dist/index.js:728-730, 869-879, 1953-1992`）：① `3.7.0` 并无 `setInterruptHandler()` 方法，中断回调只能通过 `QuickJS.create(..., { interruptHandler })` 与 `QuickJS.restore(snapshot, { interruptHandler })` 选项传入；② `vm.hostToHandle(nativePromise)` 会在异步结算内部强行调用排干式 `this.executePendingJobs()`，且其 `catch` 分支用 `qjs_is_uncatchable_error()` 判断 interrupt，在 QuickJS-NG `0.18.0` 下会把**不可捕获的异步 OOM 误判为 interrupt 并直接 `dispose` 吞掉**（导致 cell 永挂，甚至同次排空中前序成功回调已触发而尾部 OOM 被吞、误调 `__cellPublish`）；同时短链微任务在取消已置位时也会在首次中断轮询前跑完。
  - **宿主强制契约**：
    1. **严禁将原生 JS `Promise` 传给 `vm.hostToHandle()`**。所有异步宿主桥接函数一律显式使用 `vm.newPromise()` 创建 `Deferred`（已实测 `deferred.resolve/reject` 绝不自动触发 `executePendingJobs()`）；
    2. 宿主异步操作完成准备结算 guest `Deferred` 时，**先检查取消/超预算/封口标志**：若已取消或超预算则直接拒绝结算、**不泵任何后续微任务**（确保零个后续 guest `.then` 反应偷跑）；
    3. 未取消时调用 `deferred.resolve/reject`，再由宿主自己通过 `quickjs-wasi@3.7.0` 带完整 TS 类型的内部访问器 **`vm._getExports().qjs_is_job_pending()` 与 `qjs_execute_pending_job()`**（在仓库 `strict` `tsconfig.json` 下零 `any`、零 `@ts-ignore` 通过 `tsc --noEmit`）逐批单步推进：每步前检查 `Atomics.load(ctrlBuf, 0)` 取消标志与累计 CPU 预算；每步检查返回值 `rc < 0` 时立即通过 `qjs_get_exception()` 与 `qjs_is_uncatchable_error()` 精确区分**宿主主动触发的中断**（仅当我们的 `interruptTriggered` 标志确曾置位）与**异步 OOM / 不可捕获致命异常**（`interruptTriggered === false`）；
    4. **整次排空零异常闸门**：只有在单步微任务队列完全排空、且整个排空过程零异常（无任何直接 await 或尾部 reaction 的 OOM/未捕获致命错）之后，才检查外层 cell promise 状态决定是否调用 `__cellPublish()`；任何 OOM 均直接判本次 cell 失败、**绝不调用 `__cellPublish()`**、在途调用记 `abandoned`，并对 `resolvePromise` 等待者做好 `dispose` 兜底（或直接用 `qjs_promise_state()` / `qjs_promise_result()` 读取终态）；
    5. **Worker + `SharedArrayBuffer` 实时中断**：`QuickJS.create` 与 `QuickJS.restore` 均传入同一 `options.interruptHandler`，直接检查 `Atomics.load(ctrlBuf, 0) !== 0 || performance.now() >= deadlineMs`（实测在 `pi-bin` 下约 2.5 ms 延迟即可穿透同步 `while(true)` 并保留 VM 可复用）。
- **CPU 与内存上限**：
  - 跨时间片累计 guest CPU 预算 + `Worker`/`SharedArrayBuffer` 实时 `options.interruptHandler` + 宿主超时 `SIGKILL` 兜底。
  - guest 堆上限（如 1 GiB）**不等同于**子进程常驻内存上限（快照拷贝、序列化、压缩、IPC 缓冲会同时驻留）；宿主同时实施跨会话的常驻内存总预算与并发快照序列化闸门，防止多会话并发峰值 OOM。

### 2.4 每 cell 独立词法作用域（Per-Cell Lexical Scope）
锁定采用 **Astra 的每 cell 独立词法作用域 + Opus 的宿主保留字护栏**（零声明重写）：

1. **执行包装与语义边界**：
   - **单 cell 内原生词法语义，跨 cell 按值发布（copy-in / copy-out）**：单个 cell 内部完整保留 `const`、`let`、`var`、`class`、`function`、解构的原生 JS 词法语义；跨 cell 时在入口按值导入上一轮已发布绑定，在提交时按值回写。因此，早期 cell 创建的闭包继续修改其原 cell 的词法绑定（而非后续 cell 的新导入副本）；若需让早期闭包与后续 cell 共享可变状态，必须放在对象属性内。
   - **导入规则**：
     - **外层强制严格模式与单行包装头**：外层 async IIFE 固定以 `"use strict";` 作为包装头的**首条语句**（置于任何导入语句与捕获闭包之前），并把整个包装头压为**单行无换行**（用户源码紧跟第 2 行，行号偏移恒为 `-1`，第 1 行列号做源映射修正），内部生成的标识符全部带防碰撞卫生前缀；用户源码后置 `\n;` 防尾部 `//` 单行注释吞掉闭合语法。由此所有 cell 始终在统一严格模式下执行，既不存在导入头打断用户 `"use strict"` directive prologue 的问题，也不受非严格模式 Annex B 块级函数提升冲突影响（严格模式下块级 `function` 为块作用域，不向顶层提升）。
     - **跳过导入集合（本 cell 声明名）** = 顶层词法声明名（`const`/`let`/`class`）∪ 任意嵌套块深度（嵌套函数体之外）提升出的全部 `var` 名 ∪ 顶层 `function` 名（避免如 `for (var i = 0; ...)` 与导入的 `i` 冲突报 `invalid redefinition of lexical identifier`）。
     - 对其余历史已发布绑定：仅当 `__nsMeta[x] === "const"` 时按 `const` 导入；`let`、`var`、`function`、`class` 均按 `let` 导入并在提交时回写，保证后续 cell 对其重新赋值不会触发 read-only 报错。
   - **提交时机（绝不在 `finally` 之前或未结算 promise 时发布）**：
     - IIFE 内定义捕获闭包并挂到不可枚举的 `globalThis.__cellPublish`（用于捕获本 cell 已初始化顶层声明并回写可变导入，对未执行到的后续 `const` 用 `try/catch` 跳过 TDZ），**不在用户源码或 `return` 语句内直接调用它**。
     - **正常结束**：待 async IIFE 返回的 Promise **真正 fulfill（`finally` 已执行完毕且返回 promise 已 resolve）之后**，由宿主调用一次 `__cellPublish()` 并立即清除；若发生抛错（含 `finally { throw }`）、返回 rejected promise、超时或 Esc 中断，则丢弃不调用，并在报错输出中列出被丢弃的变量名。
     - **终结控制请求与 `waitFor` 预算封口**：由宿主在封口当前 cell 时显式调用一次 `globalThis.__cellPublish()` 并立即清除，保住请求/封口前已算出的变量（例如 `const rows = await load(); ask(...)`）。
   - **尾表达式与 `_`**：若用户源码最后一条顶层语句为非声明表达式语句（ExpressionStatement），自动将其值作为 cell 返回值并写入 `_`；显式顶层 `return expr` 的返回值同样写入 `_`；无返回值时 `_` 为 `undefined`。
2. **核心实测特性（见 §7.1 与 §7.2.7）**：
   - 同名重复声明（如多轮连续写 `const res = ...`）天然成功：本 cell 的声明在词法层遮蔽上一轮绑定。
   - 声明前误读（如 `const seen = (() => res)(); const res = ...;`）立即抛出原生 `ReferenceError: res is not initialized`（真实 TDZ），绝不静默读到上一轮旧值。
   - 失败的 `await`、抛错、`finally` 异常或返回 rejected promise 均跳过发布，**绝不毒化下一轮**，上一轮已提交绑定保持完整不变。
   - 明确**发布语义而非回滚语义**：cell 失败时保留上一次已提交绑定并明确报告；不宣称回滚对已有对象的就地修改或外部副作用。
3. **宿主保留字护栏与不可变宿主全局**：
   - 保留名集合**由宿主全局表自动生成**，外加所有 `__` 开头的标识符（完整覆盖 `text`、`image`、`tools`、`mcp`、`$`、`read`、`edit`、`write`、`modify`、`grep`、`find`、`ffind`、`preview`、`table`、`diff`、`_`、`vars`、`forget`、`ask`、`advisor`、`new_context`、`keep`、`jobs`、`job`、`undo`、`store`、`load`、`models`、`help`、`raw`、`console`、`sleep`、`exit`、`searchTools`、`describeTool`、`describeNamespace`、`ALL_TOOLS`、`personal` 等）。`acorn` 在编译期拒绝任何同名顶层声明。
   - 所有宿主全局在 VM 引导阶段统一按 `writable: false, configurable: false` 定义（与 `Math.random` 一致），彻底阻断运行期 `delete` + `defineProperty` 篡改。
4. **私有元数据与行号映射**：
   - `vars()` 仅读取求值器维护的私有元数据（`__nsMeta` + 类型/尺寸摘要），**绝不遍历或触发 guest 对象的 getter**。
   - 包装头单行化与第 1 行列号源映射保证报错堆栈与副作用账本 `filename:line:col` 精确对应用户原始源码。

### 2.5 VM 生命周期与横幅
- **重置时机**：`fork`、会话切换、`/tree` 跳到无精确检查点的节点、或发生不可恢复致命异常时重建新 VM。
- **普通压缩（Compaction）**：保留当前活 VM，同时把 `vars()` 元数据清单注入压缩摘要输入，防止模型在压缩后忘记活变量。
- **状态横幅**：每次 VM 重置、快照恢复或跳过快照时，输出简明横幅说明当前模式与保留/丢失的变量名清单。

---

## 3. 双轨连续性（Dual-Track Continuity）

两轨职责正交，**全部保留**：
- **Track A（常开，全平台）**：保存显式命名的纯助手代码，跨 macOS / Windows / Linux、跨 `snapshots: "off"`、跨 `forget.all()`（默认保留 `keep()`；显式 `{ includeKept: true }` 才清除）与跨会话均可工作。
- **Track B（可选，macOS Keychain 加密）**：在用户主动启用后，让整个工作会话的活数据跨越 T3 30 分钟空闲回收。

### 3.1 唯一初始化路径契约（避免两轨冲突）
- **新 VM 路径**：编译并安装 Track A 当前分支上活跃的 `keep()` 助手及个人库 `personal.*`。
- **精确快照恢复路径**：快照内已包含已编译的 `keep()` 助手与个人库，**严禁再次编译或重放**；仅校验当前分支所有活跃 `keep()` 助手 **以及**已确认个人库（`personal.*`）的 revision/文件哈希是否全部一致，并重绑宿主权限句柄。两条路径最终产生完全等价的助手状态。

### 3.2 Track A：分支级 `keep()` + 个人助手库（Always On）
1. **分支级 `keep(name, fn)`**：
   - **严格类型约束**：仅接受纯函数字面量、箭头函数或 `async` 函数字面量（支持 `const f = ...; keep("f", f)` 当 `f` 无歧义绑定到该字面量）；**明确拒绝 `class`**。
   - **AST 源码提取与自由变量校验**：静态分析函数体内的自由标识符，仅允许参数、局部变量、JS 标准内置全局、宿主工具表及其他已 `keep` 的助手名；引用 cell 临时变量时直接报错拒绝（提示 `"pass it as a parameter"`）。
   - **分支正确持久化**：通过 `pi.appendEntry()` 写入带版本号（revision）和删除墓碑（tombstone）的记录，天然跟随 Pi `/tree` 与 `fork` 分支历史。
   - **急切编译与单助手熔断**：唤醒新 VM 时急切编译每个活跃助手（仅定义函数，不执行任何用户副作用）；单个损坏助手隔离熔断并上报，不拖垮其余助手。
2. **跨会话个人助手库**：
   - 存放于 `<baseDir>/library/<name>.js`（默认 `$PI_CODING_AGENT_DIR/codemode/library`，目录 `0700`，文件 `0600`）并维护哈希清单（manifest）。
   - 晋升流程为**终结型交互**：`keep.save("name")` 触发宿主 `ctx.ui.confirm` 弹窗（附完整源码预览），必须经用户确认才写入磁盘。
   - 加载挂载在 `personal.<name>`（可被当前会话的 `keep()` 同名遮蔽），不注册额外 `/` 命令。
   - **严禁存在仓库/项目级自动运行层**。

### 3.3 Track B：可选加密堆快照（`codemode.snapshots: "off" | "t3" | "on"`，默认 `"off"`）
1. **模式判定、触发条件与干净 cell 映射闭环**：
   - `"t3"` 模式通过检测环境变量 `T3_MCP_URL` 存在来判定（与现有 T3 运行时约定一致）。
   - 仅当当前 cell 结束、宿主已封口桥接（无挂起宿主 promise、timer、控制请求）、guest 微任务队列排空（静默态 / quiescent）时才可做快照或推进映射。
   - **干净 cell 与堆变更判定**：只读工具调用本身**不证明**堆未变（更新 `_`、闭包捕获、对象原地修改均属于堆变更）。仅当宿主能明确证明堆状态完全未变（dirty flag 未置位）时，才跳过重拍镜像并**为最新一条 `codemode` 结果发布一条指向前一份镜像的认证映射**（避免精确匹配断链）；只要无法证明未变，就正常拍新快照，或在跳过时显式记录检查点缺口（恢复时退回干净新 VM）。
   - 拷贝静默态镜像后才允许下一个 cell 修改 VM。
2. **先压缩加密、后落盘（绝不降级明文）**：
   - 流水线：`QuickJS.serializeSnapshot(vm.snapshot())` → `gzip(level: 1)` → `AES-256-GCM` 加密 → 写入 `~/.pi/agent/codemode/snap/`（私有目录权限 `0700`，镜像文件权限 `0600`）。
   - 密钥存放于 macOS Keychain。若 Keychain 锁定/不可用，或运行在尚未接入已验证系统密钥库的 Windows / Linux 平台，**明确报告快照不可用并退回 `"off"`，发出可见警告，严禁降级为明文落盘**。
   - 明确声明：`store()` 与普通 Pi session entry **不继承**快照的加密保护边界。
3. **两阶段认证提交（解决 `branchEntryId` 尚未落盘的时序问题）**：
   - 阶段一：以当次调用随机 `invocationNonce` 为键，暂存加密镜像文件（头部携带未绑定最终条目 ID 的元数据哈希）。
   - 阶段二：绑定至 Pi 的 **`turn_end` boundary 事件**（已查证 `core/agent-session.js:814-833` 中 `tool_result`/`message_end` 派发早于 `sessionManager.appendMessage`，而 `turn_end` boundary `agent-session.js:546-572` 提供已落盘的 `toolResultEntryIds`）。由于 `toolResultEntryIds` 由 `flatMap` 生成且不保留空位，**必须按每个 `entryId` 回读对应条目并核验 `role === "toolResult"` 与 `toolCallId` 做精确关联（绝不按数组下标 zip）**；若某次调用的 `entryId` 缺失则不为它发布映射；拿到真实 `branchEntryId`（不假设它一定是分支叶节点）后，原子发布经过认证的映射记录（绑定 `{ session, cellCallId, branchEntryId, invocationNonce, qjsWrapperVersion, wasmHash, extensionHashes, preludeHash, rewriterHash, helperRevisions, trustContext }`，其中 `helperRevisions` 同时覆盖分支 `keep()` 与个人库文件哈希，`qjsWrapperVersion` + `wasmHash` + `extensionHashes` 锁定实际运行的 `quickjs-wasi` 产物）。
   - **精确检查点或新 VM（严防跳过未配对调用恢复旧快照）**：恢复时扫描整条当前分支父链，按 `toolCallId` 集合做完整配对（注意同批多次调用 A、B 共用同一个 assistant 条目，绝不能仅扫描结果 A 之后的条目），**不仅要求找到最新一条 `codemode` 结果精准匹配已认证映射且全部哈希吻合，还必须验证整条父链上不存在任何未配对的 `codemode` `toolCall`**；只要存在未配对调用、映射缺失或任意哈希不匹配，一律启动干净新 VM + Track A 助手，并打印丢失的临时变量名横幅。
4. **膨胀检测与主动回收**：
   - 实测 `quickjs-wasi@3.7.0` 删除 50 MiB 大对象并 `runGC()` 后，QuickJS 堆分配量回落至初始 `161.6 KiB`，但 Wasm 线性内存滞留在 `51.56 MiB`；同时实测确认 `url.so`（`ada` C++ 扩展）分配的大数据走 Wasm 内部 C malloc，不计入 `vm.getAllocatedSize()`。
   - **零拷贝且类型安全的指标分工（已在 `3.7.0` 与仓库 `strict` TS 下实测确认）**：使用 O(1) 常数时间的 **`vm.getAllocatedSize()`** 跟踪 QuickJS 堆分配量，使用带完整 TypeScript 类型声明的 **`vm._getMemory().buffer.byteLength`** 零拷贝读取 Wasm 线性内存字节数（不访问 `private` 的 `vm.exports`，无需 `any` 或 `@ts-ignore`）。
   - **零误杀阈值规则**：
     - **硬上限**：当 `vm._getMemory().buffer.byteLength > 64 MiB` 且格后自动紧缩无法回落时，无论活数据来自 QuickJS 还是 C++ 扩展，一律**跳过快照**，通过非持久 `<codemode_vm>` 提示当前主要占用，并建议按名 `forget(name)` 或 `forget.all()`（默认清临时绑定并保留 `keep()` 与 `store()`；传 `{ includeKept: true }` 时一并清 `keep()`）；
     - **确认释放滞留优化（48–64 MiB 区间）**：宿主在每个 cell 结束时先采样 `preGcAllocated = vm.getAllocatedSize()` 更新本 VM 历史峰值 `peakAllocatedSize`，再执行 `runGC()` 采样 `postGcAllocated`。格后优先尝试安全图保真紧缩；若仍满足 `vm._getMemory().buffer.byteLength > 48 MiB`、**本 VM 确曾观测到显著 QuickJS 堆释放回落（`peakAllocatedSize - postGcAllocated >= 32 MiB`）**、且当前 `postGcAllocated < 2 MiB`，则判定为释放后滞留空壳并跳过快照，通过非持久 `<codemode_vm>` 提示阻塞项并建议 `forget(name)` 或 `forget.all()`（重建干净 VM，默认保留 `keep()` 助手与 `store()`）。若在 48–64 MiB 区间内未观测到显著 QuickJS 堆回落（例如大量强可达的 `URL` 对象），则**绝不误杀跳过**，照常完成加密快照。
5. **保留与清理策略**：每个分支叶节点仅保留最新一份快照；每会话最多保留 3 份；7 天 TTL；全局总上限 1 GiB；支持通过 `SnapshotStore.purgeAll()` 或直接清理 `<baseDir>/snap/` 清除。

---

## 4. MCP 发现与人体工学语法糖（MCP & Ergonomic Sugar）

### 4.1 `mcp(name)` 代理与规范 `tools.*`
- 与规范 `tools.mcp__<server>__<tool>` 并存，提供 `mcp(name)` 命名空间代理：
  - **同步非 thenable Proxy**：`const exa = mcp("exa")` 与 `const exa = await mcp("exa")` 均合法；保留 `then`、`toJSON`、`constructor` 及所有 `Symbol` 属性不被误转发为远端工具调用。
  - **别名与防御性碰撞断言**：允许 `-` 与 `_` 书写习惯；尽管 Pi 命名层（`pi-mcp/naming.js:23-27`）已在配置期合并 `-`/`_` 并拒绝冲突配置，`mcp(name)` 仍保留防御性断言：若名称匹配多个服务器，**显式报错拒绝**而非静默猜测。
  - **无冲突作用域内省**：提供 `ns.$tools()`（列出该服务器全部工具名）、`ns.$help(tool?)`（别名，转调统一 `help`）、`ns.$call("exactName", args)`（逃生舱，调用含保留名或特殊字符的精确工具名）。
  - **实时动态解析**：每次调用实时对照当前 Pi 工具目录解析，绝不捕获过期 `ctx`。

### 4.2 MCP 就绪与 `reachesTools`（移除 `mcp_servers_change`）
- **禁止订阅 `mcp_servers_change` 或依赖 `getMcpServers()` 做就绪等待**（已查证 Pi 安装源码 `core/extensions/types.d.ts:584-590` 中该事件用于扩展注册 MCP 服务，订阅会将扩展标记为 connector）。
- 直接复用 Pi 内置 MCP 扩展的 `tool_call` 等待钩子（`extensions/mcp/index.js:1042-1068`）：
  - `codemode` 的 `reachesTools` 静态提取脚本中的 `tools.mcp__*` 标识符和 `mcp("...")` 字符串字面量，并按 Pi 匹配约定（`extensions/mcp/index.js:135-140`、`pi-mcp/naming.js:26`）将 `mcp("x")` 规范化为 `mcp__` + `x.replace(/-/g, "_")` 词项返回；
  - 仅当脚本使用 `searchTools`、`ALL_TOOLS`、动态计算的工具名或不透明辅助函数导致 reach 真正不可静态判定时，才回退返回 `"all"`（绝不在普通首次读文件时无脑返回 `"all"`）。

### 4.3 完整全局助手表与统一 `help(x)`
除 §1.1 声明卡片中的 12 个核心全局外，沙箱同时提供以下能力（全部可通过 `help()` 索引与 `help("name")` 查阅）：
- **Shell 与作业**：`$` 链式调用（`.text()`、`.json()`、`.lines()`、`.nothrow()`、`.quiet()`、`.timeout(ms)`、`.waitFor(ms)`、`.cwd(dir)`、`$.raw`）、`jobs()`、`job(id)`。
- **文件与数据处理**：`read.json(path)`、`read.lines(path, ...)`、`read.hex(path, opts?)`、`write.json(path, val, opts?)`、`write.bytes(path, data, opts?)`、`write.base64(path, b64, opts?)`、`trash(path, opts?)`、`table(rows, opts?)`、`preview(val, opts?)`、`diff(oldText, newText, opts?)`（`patch: true` 模式硬上限 4000 行 / 128000 字符，超限抛 `DIFF_TOO_LARGE`）、`_`（上一表达式返回值）、`raw`（后置原始块冻结对象 / `raw("NAME")`）。
- **状态与内存治理**：`vars()`、`forget(name)` / `forget.all(opts?: { includeKept?: boolean })`、`store(key, val)` / `store.delete(key)` / `store.keys()` / `store.clear()`、`load(key)`、`keep` / `keep.save`、`undo(path, n?)` / `undo.list(path?)`。
- **搜索与多模态**：
  - `find`：精确 glob / `fd` 路径检索；
  - `ffind`：封装 `opensec-pi-fff` 模糊 frecency 检索；
  - `grep`：调用当前宿主的内容搜索工具。指定具体文件时，只搜该文件当前可读内容；FFF 适配器需要 `read` 的完整文本以及 PATH 或 Pi 管理目录里已安装的 `rg`。工作目录内的路径相对于 cwd，工作目录外的 FFF 文件返回绝对路径。FFF 按目录搜索时，`limit` 是每页目标条数；为保留最后一个文件的全部命中，一页可能多于 `limit`。用返回的 `cursor` 继续查询，直到没有游标，不按 `matches.length` 判断是否翻完；
  - `image(dataUrlOrBlock)`：向结果附加图片；
  - `models`：`classify` / `generateImages`；
  - `text(val)`、`console.log(...)`、`exit()`、`sleep(ms)`。
- **统一帮助入口 `help(x)`**：
  - `help()` 返回分类目录索引；
  - `help(x)` 统一接受工具名、MCP 命名空间名、专题名（`"files"` / `"jobs"` / `"state"` / `"mcp"` / `"output"` / `"options"` / `"shell"`）、`keep` 助手名或全局函数名，返回精确签名与用法；对带 live schema 的适配器全局（如 `notes` / `history`）自动附带底层工具声明，对 JS/Proxy 保留名 MCP 工具统一输出 `mcp("ns").$call("name", args)`；
  - `searchTools`、`describeTool`、`describeNamespace`、`ns.$help` 保留为兼容别名；
  - 参数校验失败时，错误消息直接附带对应工具的 TypeScript 声明；绝不支持空参数调用隐式返回 schema。

---

## 5. 文件操作、零转义编辑与隐私对齐撤销（Files, Zero-Escape & Undo）

> 说明：本节按用户最终决定**不包含 `applyPatch`**。

### 5.1 单一写入核心 `writeIf`
- **单次队列获取与规范队列键（避免嵌套死锁与软链接目录队列分裂）**：Pi 原生 `write`/`edit` 内部已占用非重入的 `withFileMutationQueue`（`write.js:33`、`file-mutation-queue.js:27-51`），若外层再次包裹同一队列会必然死锁。因此，由 `pi-codemode` 的 `write`/`edit` 覆写接受内部 `expectedHash` 参数，**在单次队列获取内原子顺序完成哈希校验与文件写入**（绝不把嵌套 `write`/`edit` 再包进 `withFileMutationQueue`），同时保持 T3 权限语义与远程后端路由一致。
- **后端能力检测与显式边界（严禁冒用本地文件校验远程后端）**：已查证 Pi 的 `WriteOperations`（`core/tools/write.d.ts:15-20`）仅提供 `writeFile`/`mkdir`（不含 `readFile`/`unlink`），且 Pi 跨扩展同名工具为 **first-one-wins**（`core/extensions/runner.js:415-425`；扩展覆盖内置工具则由 `agent-session.js:2981-3032` 叠加）、无法从其他扩展闭包里读取其 `WriteOperations`。因此，`pi-codemode` 的条件写入与 `undo` 覆写默认仅服务本地文件系统（本地单次队列内直接用 `fs.readFile` 算哈希、经 `undoToken` 撤销新建时用受控 `fs.unlink` 删除）；若扩展经 `getAllTools` / `sourceInfo` 检测到当前活跃的 `write`/`edit` 工具并非 `pi-codemode` 自身注册实例（例如先加载的容器/远程后端扩展胜出），或远程后端未通过 `pi-codemode` 显式接入具备 `readFile`/`unlink` 的后端接口，**一律在变更前显式报错拒绝条件写入与撤销删除**，绝不借用本机同名文件做校验或静默降级为无条件写入。
- **队列键一致性、大小写不敏感卷折叠与内核排他创建**：Pi 内部 `fileMutationQueues` 与 `getMutationQueueKey`（`file-mutation-queue.js:11-20`）均为模块私有，且对缺失路径退回未解软链接的 `resolve(filePath)`。`pi-codemode` 自身管理的所有 `write`/`edit`/`modify`/`undo` 调用同时启用两层保护：① **规范队列键**：递归向上 `realpath` 最近存在祖先目录，并针对该目录缓存探测文件系统大小写敏感性——在大小写不敏感卷（macOS 默认 APFS、Windows）上，将尚不存在的剩余路径段统一做 `toLowerCase()` + NFC 规范化后再拼接，确保 `real/new.txt` 与 `link/NEW.txt` 落入同一串行队列，并对已存在路径协同调用 Pi 导出的 `withFileMutationQueue`；② **内核级排他创建**：当 `expectedHash === "absent"` 创建新文件时，底层写入强制采用 OS 原子排他语义（`O_CREAT | O_EXCL` / `fs.open(path, "wx")` 或先写同目录临时文件再原子 `fs.link(tmp, target)` 后删除临时文件），从操作系统内核层杜绝并发 `absent` 创建相互覆盖（第二次必收 `EEXIST` 并明确拒写）。同时明确边界：对绕开 `pi-codemode` 覆写直接调用原生 `createWriteToolDefinition` 在缺失软链接创建窗口的并发写、以及既有硬链接/悬空叶软链接别名，由落盘前紧贴写入点的 `expectedHash` 校验与 `O_EXCL` 兜底拒绝覆写。
- 写入前校验文件当前内容哈希等于 `expectedHash`（定义 `"absent"` 为文件尚不存在时的合法 preimage，用于文件创建与撤销删除），不匹配立即报错拒绝覆盖。

### 5.2 读取与编辑原语
- **`read(path, opts?)`**：
  - 通过带 `outputSchema` 且 `annotations.readOnlyHint: true` 的底层 raw-read 工具返回原始文本与内容哈希；
  - **Fail-closed**：若任意中间件/钩子剥离了 `structuredContent`，立即报错失败，绝不退回解析带装饰的文本输出；
  - 图片文件（PNG/JPEG/GIF/WebP/BMP）在附加前经完整结构与像素解码校验（损坏或截断图像本地以 `INVALID_IMAGE` 拒绝，PNG 魔数对任意 `>= 8` 字节文件均先嗅探）；BMP 解码后自动转 PNG 并回报实际编码字节数与 `originalBytes`。
- **`edit(path, oldStr, newStr)` / `edit(path, [[old1, new1], ...])`**：支持单次与批量精准替换；批量编辑统一针对**同一份原始 preimage** 匹配定位，若任意两个替换区间发生重叠（overlap）则直接报错拒绝；共享同一哈希校验后端。
- **`write(path, content)`**：创建或整文件覆写，基于同一哈希校验后端（创建新文件时校验 preimage 为 `"absent"`）。
- **`modify(path, fn)`**：
  - 严格 UTF-8 解码并记录是否存在 UTF-8 BOM；向 `fn` 提供规范化 LF 视图；
  - 使用 Myers 行级 diff 将变更精确映射回原始字节区间：**未改动行 100% 保留原始字节中的混合 `LF`/`CRLF`/`CR` 换行符**，并保留原文件末尾是否存在换行符（EOF newline）的既有状态；
  - **精确换行符规则**：
    - 同一 hunk 内「删后增」视为修改行，按顺序一对一继承被替换行的原换行符；
    - 多出的新增行继承前一行的换行符（若位于文件首部或无参考行，则取文件主换行符，平局取 `\n`）；
    - 若在**无末尾换行符的最后一行**之后追加新行，先给原最后一行补上文件主换行符（平局取 `\n`），新的最后一行保持无末尾换行符；
    - 当文件含重复行导致 hunk 锚定存在歧义时按 Myers 最小编辑脚本确定性映射到相邻上下文区间。

- **单次修改预览**：`edit`（含批量）、`modify`、`write`、`write.json` 的末尾选项接受 `diff: true`。默认不生成；请求时，已有文件须先通过 Pi 的整份文本读取检查，否则不写。按提交回执的前后哈希核对本次变更，不读 Git 基线，不在提交后重读磁盘。`result.diff` 为展示字符串，前后各两行上下文，最多 3,000 个 UTF-16 单元，省略处有提示；它不是可应用补丁。二进制写入不支持此选项。

### 5.3 零转义后置原始块（Postlude Raw Blocks）与建议性 Lint
- **语法**：在 JS 代码末尾追加：
  ```
  === raw:NAME ===
  ...任意原始内容（无需转义 \、`、$、引号）...
  === end:NAME ===
  ```
- **解析契约**：
  - **先剥离 raw block、再解析指令与编译**：输入源码必须**最先**经由后置 raw block 扫描器处理（仅在 **JS 字符串字面量、模板字面量与注释之外**识别 `=== raw:NAME ===` 起始标记，防止 JS 模板字符串里恰好出现形似标记的行被误切），把 raw block 剥离干净后，再对剩余纯 JS 部分执行任何首行指令解析（如 `// @options:`，避免 raw block 正文内出现 `// @options:` 独立行时被原 `parseCodemodeSource` 误拒）与 `acorn` 编译；JS 代码始终位于最前，确保报错和账本的**行号与原始代码完全一致**；
  - `=== end:NAME ===` 必须独占一行才视为闭合；若正文内确实包含字面界定符，支持使用带唯一后缀的块名（如 `=== raw:PATCH_7f2a ===` ... `=== end:PATCH_7f2a ===`）规避碰撞；
  - 重复块名或未闭合块直接报清晰语法错误；
  - 剥离后的块暴露为冻结对象 `raw.NAME`（同时支持 `raw("NAME")`）；
  - 精确规定末尾换行规则：开始标记行尾的换行不计入内容，结束标记前的那一个换行作为分隔符不计入内容（如需内容自带末尾换行，在结束标记前保留空行），对直接传原始源码和经 JSON 转义传参的两类 provider 均保持一致。
- **建议性 `acorn` Lint**：检测到传给 `edit`/`write`/`modify` 的模板字面量存在 `raw !== cooked`（发生了反斜杠转义）时，在结果中给出非阻断提示，建议使用后置 raw block。

### 5.4 隐私对齐的多步撤销（`undo(path, n)` / `undo.list()`）
- **解决隐私倒挂**：绝不在 `snapshots: "off"` 时把编辑前的完整文件内容明文落盘。
- **两种显式模式**：
  - `codemode.undoStorage: "memory"`（默认模式，当 `snapshots: "off"` 时强制默认）：撤销栈保存在 **Pi 扩展主进程内存**中（**绝不放在可被 `SIGKILL`、`forget.all()` 重建或重置销毁的 JIT 子进程里**），会话退出即消散，零明文落盘。
  - `codemode.undoStorage: "encrypted-disk"`（显式 opt-in，需用户明确同意将编辑前文件原文加密落盘）：共享 Track B 的 macOS Keychain + AES-256-GCM 加密边界，存放在 `~/.pi/agent/codemode/undo/<session>/`（目录 `0700`，文件 `0600`），在无已验证密钥库时显式拒绝而不降级明文。
- **配额、归属与全链校验**：
  - 最多 100 条目 / 50 MiB 总容量，执行**事前体积检查**（写入前计算是否超限并按 FIFO 淘汰或拒绝超大单文件），带独立分支归属标记并支持通过 `UndoStore.purge()` 清理。
  - 执行 `undo(path, n)` 前必须**先校验完整 `n` 步哈希链连续吻合**（当前磁盘哈希等于最近一条的 `postHash`，且每条的 `preHash` 串联上一条的 `postHash`；若目标步为文件创建，其 `preHash` 为 `"absent"`，撤销即校验后删除文件）：链上任意处不匹配或外部已改动则整步拒绝覆盖并明确提示（保护协作写入方并检测观察到的外部修改；文档明确说明不宣称操作系统级原子 CAS）。
    - **防 `NestedCallRecorder` 明文落盘泄漏与受控删除（关键隐私闭环）**：已查证 Pi 的 `NestedCallRecorder.start()`（`core/nested-tool-calls.js:40-52, 98-116`）会把嵌套工具的入参 JSON 复制到外层 `toolResult.nestedCalls` 并随会话明文写入 JSONL。因此 `undo(path, n)` 调用嵌套 `write` 覆写时，**严禁在工具入参中直接传递明文文件前像 `content`**，而是传递一个仅在扩展主进程内有效、用后即焚的一次性引用令牌 `{ path, undoToken, expectedHash }`；`write` 覆写在单次队列内凭 `undoToken` 直接从主进程内存（或现解密的 Keychain 密文）读取目标字节流落盘（或当令牌标记的目标前像为 `"absent"` 时执行受控删除，远程后端缺删除原语则显式拒绝），确保会话 JSONL 中零明文前像泄漏，同时完整保留 `write` 工具名身份与权限语义。

---

## 6. 统一作业模型与 7 态副作用账本（Unified Jobs & 7-Status Effect Ledger）

### 6.1 嵌套 `bash` 启动与真实退出语义
- `$` 通过嵌套 `bash`（`mode: "job"`）启动命令，保留 `bash` 权限门身份与 T3 原生 `command_execution` 子任务渲染。
- **严禁伪造成功退出码**：由 `pi-codemode` 注册唯一的 job-mode `bash` 覆写（移除 `extensions/bg`），在 job 模式下 `exit_code` 允许缺省（已核实 T3 `adapter.ts` 读取 `structuredContent.exit_code ?? details.exitCode`，缺省时不展示退出码）。当嵌套 `bash` 仅完成后台作业启动并交回控制权时，必须展示 **`launched J7; exit unknown`**（绝不汇报合成的 exit 0）；真实退出状态与退出码由作业终态回执另行发布。
- **输出截断（留头留尾 + 落盘日志路径）与报错预算**：
  - 正常/nothrow 返回在输出超过 256 KiB 时，按留头（约 64 KiB）+ 省略提示（含省略字节数与可读的 `outputLogPath`）+ 留尾（约 191 KiB）截断，总字节仍不超过 256 KiB，同时在返回对象上附带 `outputLogPath`（仅当前拥有者分支可见、`.quiet()` 下不暴露）；`output.log` 在 1 MiB 以内保留完整输出，超过 1 MiB 滚动为末尾 256 KiB 并另存 64 KiB `head.log` 且在回执标记 `logWrapped: true`。`handle.tail()` 保持纯尾语义不变。
  - 非零退出（`EXIT_NONZERO`）在完成敏感信息脱敏后严格按 8192 UTF-8 字节截尾（不破坏多字节字符与行边界），以真实回执字节数与脱敏后字节数为准设置 `err.truncated` / `err.outputBytes`（并在非 quiet 时附带 `err.outputLogPath`）；未捕获的截断报错在摘要后附带日志路径提示，在较紧 `max_output_tokens` 下由 `boundErrorText()` 保留首行错误头与末尾真实失败行。

### 6.2 双时钟一策略（Two Clocks + One Policy）
1. **`.timeout(ms)`（硬杀 `killAfterMs` + 同步等待窗联动）**：默认 60 分钟，硬上限 4 小时。到期由 supervisor 强制终止整个进程组。在未显式指定 `.waitFor()` / `.background()` 时，显式 `.timeout(ms)` 同时将本次同步观察窗抬升至 `max(defaultWaitForMs, min(timeoutMs + 5s, 30 min))`，并在未显式设置 `// @options: {"timeout_ms": ...}` 时同步顺延默认 120 秒 cell 墙钟上限（总上限 30m30s）。
2. **`.waitFor(ms)`（观察预算 `waitForMs`）**：默认 45 秒；实际等待的显式 `.waitFor(ms)` 超过默认观察窗时同样在未设 `// @options: {"timeout_ms": ...}` 时顺延默认 cell 墙钟上限。
   - **立即后台启动**：`await $(cmd).background({ wake: true })` 立即交回句柄，不封口，完成时请求在原会话的相应分支触发一次后续轮次；若调用方在通知投递前按作业 ID 或句柄查到该作业已结束，不重复通知。`jobs()` 只列状态，不撤销任何完成通知。`wake: false` 只交回句柄，后续查询或短等待也不会自动唤醒。`wake` 必须是布尔值；可先链式设置 `cwd`、`timeout` 和 `survive`。宿主退出后的存活策略与通知分开。
   - **兼容的显式 `.waitFor(0)`（启动时不登记完成唤醒）**：立即返回作业句柄，**不封口**当前 cell，脚本可继续执行后续逻辑；
   - **隐式默认观察预算到期**：**fail-closed 封口**当前 cell 后续所有副作用，宿主先调用一次 `globalThis.__cellPublish()` 保存封口前已初始化的绑定（见 §2.4），随后返回 `job_pending` 及本 cell 已启动的全部 job ID 列表；
   - **脚本内显式 `await job.waitFor(ms)`（`ms > 0`）**：对当前分支已登记完成唤醒的作业，超过 5000 ms 的请求（包括默认 45 秒）只检查一次：已完成照常取结果，仍在运行则返回 `pending` 并保留通知。原句柄和 `job(id)` 都适用。长任务启动后做完独立工作就结束本轮，不在 cell 内等通知；通知到达后用 `await job(id).waitFor(0)` 取结果。未登记唤醒或显式短等仍按请求预算等待。
3. **`onHostExit` 策略与交接瞬间（Handoff Instant）**：
   - **三步提交的交接协议与精确故障边界（`ready` → `commit_survive` → `committed`）**：`supervisor.js` 启动后**默认处于 `attached` 状态（父管道 EOF 必杀进程组）**，绝不单方切入 `survive`。当请求 `survive: true` 时执行三步提交：① `supervisor.js` 就绪（进程组已建、控制 socket 已绑定）后向父进程回报 `ready`；② 父进程确认本地未收到 Esc/退出信号后，经管道发回显式 `commit_survive` 指令（在此之前若发生任何 Esc、退出或宿主 `SIGKILL`，因从未写出 `commit_survive`，`supervisor.js` 收到管道 EOF 必无条件杀清进程组并原子写 `exit.json`）；③ `supervisor.js` 收到 `commit_survive` 后，**先原子落盘可发现的 `handoff.json` 回执，再把内存策略切换为 `survive`，最后向父进程回发 `committed` ACK**（父进程收到 `committed` 后向模型返回脱离回执）。
   - **提交窗口的取消与崩溃语义（绝不产生无回执孤儿）**：① 若父进程在发出 `commit_survive` 之后、收到 `committed` 之前收到用户 Esc，父进程立即通过鉴权控制 socket 发送显式 `kill` 终止该作业并返回 `killed`；② 若父进程在发出 `commit_survive` 之后立即遭遇 `SIGKILL` 崩溃（此时内核管道缓冲中已写入的 `commit_survive` 排在 EOF 之前），协议不宣称“一定杀掉”，而是保证**确定性二选一终态**：要么 supervisor 尚未读到 `commit_survive` 因而按 `attached` 杀清进程组并原子落盘 `exit.json`，要么已读到 `commit_survive` 因而**必先落盘 `handoff.json` 再切 `survive`**——绝不出现既无 `handoff.json` 又无 `exit.json` 却仍存活的孤儿进程组；宿主重启恢复时扫描 `handoff.json` / `exit.json` 即可精确识别真实终态。
   - 默认 `"kill"`：宿主退出或失去连接时，并行向子进程组发 `SIGTERM`，500 ms 后仍存活则发 `SIGKILL`，并写出原子终态回执。
   - 显式 `{ survive: true, killAfterMs }`：完成三步提交交接后允许作业脱离 T3 30 分钟空闲回收继续存活直到完成或达到 `killAfterMs` 上限。

### 6.3 独立托管监督器（`supervisor.js`）与跨平台契约
- **macOS（主力）**：
  - 启动脱离宿主进程组的 Bun `supervisor.js`（已核实 T3 `AgentScope` 在 Darwin 为 no-op，仅 Linux 生效）。
  - 监督器同时监听：① **父进程管道 EOF**（`onHostExit: "kill"` 下宿主异常崩溃或被杀时自动清理整个孙进程组）；② **带鉴权的 Unix 域控制套接字** `~/.pi/agent/cm/run/<8-char>.sock`（目录权限 `0700`，本机路径长度 48 字节 < Darwin 104 字节 `sun_path` 上限；启动时经由父进程 stdin 管道向 supervisor 注入每作业随机鉴权 token，每次控制请求必须携带匹配 token），提供 `status` / `tail` / `kill` / `adopt` 控制命令。
  - **终态真实性契约**：控制套接字返回 `ECONNREFUSED` 只说明**控制端点不可达，绝不等于证明工作进程已死**；已完成的终态结论必须依赖监督器原子写入的 `exit.json` 回执文件（无回执且端点不可达一律报告 `unknown / unreachable`）。
- **Windows**：使用命名管道（named pipe）作为控制通道，清理进程树采用 `taskkill /T /F`；**显式拒绝 `survive: true`** 并清楚告知仅支持前台/宿主绑定模式。
- **Linux**：通过 `/proc/self/cgroup` 启发式检测 systemd scope；当检测到 systemd scope、或 `/proc/self/cgroup` 不可读/无法辨认时，按 fail-closed **默认显式拒绝 `survive: true`**（同时提供显式配置覆写开关供已知安全的宿主机使用）。

### 6.4 取消语义、跨分支所有权与静默通知
- **取消语义**：
  - 作业完成交接（handoff）或 detach 前按 Esc：杀死并回收关联进程；
  - 在 `job.waitFor()` 观察期间按 Esc：仅取消当前观察等待，不杀已在后台运行的作业。
- **跨 `/tree` 分支隔离**：其他分支只能以只读方式查看作业的安全元数据（ID、命令摘要、状态、耗时），不能直接操作；需经显式、带审计记录且原子的 **`job.adopt()`** 完成所有权转移后方可控制。
- **通知与 T3 自动化静默保活（模型零感知原则）**：
  - 后台作业完成时的通知按调用形态区分：显式等待完成的后台作业在空闲主会话上可唤醒下一轮继续处理，但须先检查 `pi-note-context` 暴露的整理忙态（`idleTidy.activeRequest !== null || inFlightRollover !== null || tidyContinuation !== null`）；若当前处于整理忙态则暂存通知，同时监听 `agent_settled` 与 `pi-note-context` 在三字段转闲时主动发射的 `pi-note-context:idle` 事件，待三者全部清空后再独立投递（消除扩展加载顺序竞争导致的通知永挂），绝不与 `TIDY_CONTINUE` 同批混入 `followUp` 队列；显式指定 `wake: false` 的作业不投递完成通知；同会话切换树节点不会取消静默策略。
  - **T3 30 分钟空闲回收的 25 分钟保活（与 `pi-note-context` 协同）**：已在实装 T3 Code (Nightly) `app.asar` 源码核实 `PiAdapterV2.hasPendingBackgroundWork` 仅识别 `pendingWake !== null || piAsyncRuns.size > 0`（`piAsyncRuns` 仅追踪 `pi-subagents`），普通扩展发 `setStatus` / `setWidget` 无法阻止 30 分钟空闲回收。因此在 `T3_MCP_URL` 存在且当前会话存在运行中后台作业时，`pi-codemode` 默认每 25 分钟（可通过 `codemode.t3KeepAliveMs` 或 `PI_CODEMODE_KEEPALIVE_MS` 调整，设 `0` 关闭）在 `pi-note-context` 非整理忙态时投递一次轻量 `pi-codemode:keepalive` `followUp` 续命（对 `.quiet()` 作业脱敏命令摘要），同时保留 `supervisor.js` 的 `{ survive: true }` 作为进程级托底。

### 6.5 7 态副作用账本（7-Status Effect Ledger）
每次 `codemode` 执行均在宿主侧维护结构化副作用账本，记录每条外部调用的：
- **状态（精确 7 态）与宿主判定来源**：
  - `ok`：嵌套工具调用正常返回且 `outcome.isError !== true`；
  - `failed`：嵌套工具因不存在、参数不合法（经目标工具真实的 `tool.prepareArguments` 与 `@earendil-works/pi-ai` 官方 `validateToolArguments` 复验失败，同时附带 TS 声明报错），或进入工具本体真实执行后返回 `outcome.isError === true` / 抛出执行异常；
  - `blocked`：参数经 `prepareArguments` + `validateToolArguments` 校验合法后，调用在进入工具本体前被 Pi `tool_call` 权限/策略钩子拒绝，或被宿主准入策略阻断。宿主**不做可能与 `prepareArguments` 和 Pi 类型强转漂移的“前置原始 schema 拒载”**，而是直接交由 `ctx.executeTool()` 走 Pi 原生 `prepareToolCallArguments → validateToolArguments → beforeToolCall` 管线；当调用未进入工具本体而以 `isError: true` 返回（且非 `signal.aborted`）时，复用同一 `prepareArguments` + `validateToolArguments` 复验（复验失败或工具不存在记 `failed`，复验通过记 `blocked`，既零漂移又不受上游 `tool_call` 钩子提前短路影响）；
  - `not_started`：因前序终结控制请求、`waitFor` 观察预算封口或取消导致调用在发出前即被跳过；
  - `detached`：作业已成功交接给独立 `supervisor.js` 并在后台继续运行（不代表命令已成功退出）；
  - `killed`：作业或调用因 `.timeout()`、Esc 取消或宿主退出策略被终止并已确认收尸；
  - `abandoned`：调用已发出但在 cell 终结、封口或异常中断时仍处于在途未知终局；
- **独立重试建议字段 `retryAdvice`**：与状态分离；严禁仅凭未验证的 MCP `readOnlyHint` 就把 `abandoned` 标为可自动重放；
- **定位与诊断字段**：`filename:line:col`（映射回用户原始源码位置）、耗时 `elapsedMs`、脱敏摘要 `detail`、关联 `jobId`（若适用）。

---

## 7. 前置实测探针结果与实现前集成验证闸门

### 7.1 已完成的本机前置核心探针（macOS arm64 · Pi-Bolt 内嵌 Bun `1.4.3-canary.1` · 已精确安装并复测 `quickjs-wasi@3.7.0` / QuickJS-NG `0.18.0`）

| 探针项 | 验证内容 | 实测结果 |
|---|---|---|
| **1. macOS Keychain CLI** | `security add/find/delete-generic-password` 非交互闭环 | 全部 exit 0，`roundtripMatch: true` |
| **2. 64 MiB 快照压缩加密** | 64 MiB 合成缓冲 → `gzip(level:1)` → `AES-256-GCM` → 解密解压回读 | 压缩后 2.89 MiB；gzip 31.1 ms，加密 1.7 ms，解密+解压 22.6 ms；**已通过全量 `Buffer.equals` 逐字节精确核验（`full64MBBufferEquals: true`）**；进程 RSS 80.7 MiB → 221.9 MiB（验证需跨会话限制并发常驻内存） |
| **3. Supervisor + Unix Socket + 父管道 EOF** | `~/.pi/agent/cm/run/12345678.sock`（48 B < 104 B）、stdin EOF 清理孙进程组 `sleep 30 & wait`、SIGKILL 后 stale socket 行为 | 被测 `sleep 30 & wait` 进程树在父管道 EOF 后 **154.5 ms** 实测清零（`groupAliveAfterEof: false`，此为该样本观测值而非通用上限保证）并写出原子 `exit.json`；SIGKILL 后旧 socket 稳定返回 `ECONNREFUSED` |
| **4. Pi-Bolt `process.execPath` 与 `pi --mode rpc`** | 在真实 `pi --mode rpc` 加载测试扩展检查 `process.execPath` 与 stdout 纯净度 | `process.execPath` = `~/.pi-bolt/pi-bolt-darwin-arm64/pi-bin`（非 launcher）；stdout 100% 合法 JSONL |
| **5. `quickjs-wasi@3.7.0` 运行时全量复测** | 已在 `<repo>/node_modules/quickjs-wasi` 精确锁定安装 `3.7.0`（QuickJS-NG `0.18.0` / ada `3.4.3` / mbedtls `4.0.0`），同包加载 `url`/`encoding`/`structured-clone`/`crypto`（WASI `random_get`） | ① 700k JIT 循环 **39.0 ms**（< 150 ms 阈值）；<br>② 膨胀与类型校准：采用严格 TS 合法的 `vm._getMemory().buffer.byteLength` 与 `vm.getAllocatedSize()`——空 VM `161,632 B` / `1,638,400 B`，分配 50 MiB 后 `52,590,476 B` / `54,067,200 B`，删除+`runGC()` 后回落至 **`161,632 B`** 而线性内存滞留 **`54,067,200 B (51.56 MiB)`**；同时实测 800 个活 `URL` 占 `106 MiB` 线性内存但 `getAllocatedSize()` 仅 `296 KiB`，据此确立“64 MiB 硬上限 + 48–64 MiB 需观测到 ≥32 MiB QuickJS 堆回落”零误杀规则；<br>③ 证实 `3.7.0` `url.so` 仍缺失 `URL#searchParams`（`undefined`），双向 WeakMap+Proxy shim 必需且已验通；<br>④ 实证 QuickJS-NG `0.18.0` **guest OOM 跳过 `catch` 与 `finally`**（`catchRan: false`, `finallyRan: false`），且 `quickjs-wasi` 的 `hostToHandle(Promise)` 会把异步排空 OOM 误判为 interrupt 吞掉；<br>⑤ 实证 **`vm.newPromise()` 结算绝不自动排干微任务**（`ranRightAfterResolve: 0`, `pendingAfterResolve: 1`），改用 `vm._getExports().qjs_is_job_pending()` / `qjs_execute_pending_job()` 单步泵后，直接 await OOM 与尾部 reaction OOM 均被 100% 捕获（`rc: -1, uncatchable: true, interruptedByUs: false, shouldPublish: false`）且 VM 仍存活；<br>⑥ 实证 `Worker` + `SharedArrayBuffer` + `options.interruptHandler` 在 `pi-bin` 下 15 ms 置取消后 **17.52 ms**（延迟 2.52 ms）穿透同步 `while(true)` 并保留 VM 活内存（`stillAlive: 123`）；<br>⑦ 单行 `"use strict"` 包装 + fulfillment 后 `__cellPublish` 实测全绿；首个 cell 前不可变 `Math.random` + 两次 `QuickJS.restore` 跨 3 实例共 6 次采样全部唯一（`allUnique: true`，快照原始 1.63 MiB） |

### 7.2 实现阶段的集成验证闸门（Release Blockers）
以下项目依赖真实构建后的扩展或实时 T3 会话，列为正式发布前的必过验收项（非功能削减）：
1. **T3 嵌套 `ask_user_question`**：验证解除 `model-only` 限制后通过 `ctx.executeTool` 嵌套调用；分别验证**单选**与**多选（multi-select）**交互 UI、`customAnswerRoute` 自由输入、四态返回（含关闭/中断）、跨进程纪元迟到回答拒绝，以及新排队用户输入不会解锁旧 assistant 消息的同胞闩锁。
2. **T3 嵌套 `bash` 作业与批量审批**：验证移除 `extensions/bg` 后唯一 `bash` 覆写、`launched J7; exit unknown` 渲染（`exit_code` 缺省且绝不出现合成 exit 0）、单次 cell 含多次 `bash` 的 T3 审批交互、`ctx.ui.confirm`（`keep.save` 源码预览）文本适配。
3. **真实 T3 30 分钟空闲回收、静默保活与 `idleTidy` 协调**：验证交接（handoff）前后 `onHostExit: "kill"` 与 `{ survive: true }` 的行为边界；实测 T3 无模型感知静默保活通道（确认零 UI 污染）；验证快照两阶段提交绑定 `turn_end` boundary（`toolResultEntryIds`）、未配对 `codemode` `toolCall` 拒用旧快照、分支切换/中断恢复一致性与干净 cell 映射闭环；验证 `pi-note-context` 25 分钟 `idleTidy` 与 `new_context()`（保留 `TIDY_CONTINUE`）及后台作业回调互不冲突。
4. **锁屏/休眠后的 macOS Keychain 行为**：验证从 T3 派生子进程访问 Keychain 在锁屏/唤醒时的表现，以及不可用时干净退回 `"off"`（零明文落盘）。
5. **晚连 MCP 与晚注册插件后的真实 provider payload**：验证启用 `block-tool-search` 与各种顶层回退开关组合下，发给模型 provider 的真实工具列表未泄露冗余声明（断言 Anthropic provider payload 时显式忽略 Pi 内置 `defer_loading: true` 缓存稳定占位符 `__pi_deferred_placeholder__`）；验证一个由较晚 `before_agent_start` 注册的外部插件工具能被 `prepareLoadout` 自动收入 `descriptions.codemode` 且其 `promptGuidelines` 原样保留、MCP 无关重连不改变字节序列；验证 `mcp("x")` 规范化为 `mcp__<x_normalized>` 后内置 MCP 等待钩子正常生效。
6. **`writeIf` 防死锁、大小写不敏感并发创建与 `undoToken` 零泄漏验证**：验证单次队列获取无重入死锁、macOS APFS 上软链接及不同大小写拼写（`real/new.txt` vs `link/NEW.txt`）并发 `expectedHash: "absent"` 创建至多成功一次（队列折叠 + `O_EXCL` 双保险）、同内容写入校验一致、`absent` preimage 创建/撤销删除、多步 `undo(path, n)` 全链校验；实现 `write` 覆写与 `undo` 后验证正常路径、权限拒绝路径及后端错误路径下持久化会话 JSONL 的 `nestedCalls` 与错误文本**绝不回显文件前像明文**，且重放/伪造/跨会话 `undoToken` 均被拒绝。
7. **词法作用域、单步微任务泵、异步 OOM 与后置 Raw Block 语料库测试**：至少 60 组对抗用例，显式覆盖：解构、嵌套函数、`for await`、labeled block、`try/finally` 内 `return`、**`finally { throw }` 与 `return Promise.reject(...)` 不发布**、**跨 cell 旧闭包修改 `let` 的按值边界**、**`var`/`function`/`class` 跨 cell 重赋值**、**`for (var i = 0; ...)` 提升遮蔽**、终结控制请求与 `waitFor` 封口时的 `globalThis.__cellPublish()` 保留、不可写不可配置宿主全局防 `delete` 篡改、`vm.newPromise()` 取消后零后续微任务偷跑、直接 await OOM 与尾部 reaction OOM 均被单步泵捕获且不误发布、800 活 `URL` 不误触发空壳跳过、raw block 先于 `// @options:` 指令解析（正文含 `// @options:` 行不被误拒）、raw block 位于模板字面量内不被误切、界定符冲突与行号列号源映射对齐。
8. **快照静默态断言与实现期单测**：验证恢复路径绝不会进入半执行态（由静默态快照闸门与恢复断言双重保障），并保留 64 MiB 加密快照全量 `Buffer.equals` 回归单测。
9. **`quickjs-wasi` 精确版本升级复测闸门（常驻规则）**：当前 `3.7.0` 产物、OOM、`vm._getMemory()`/`vm._getExports()` strict TS 编译、`vm.newPromise()` 单步泵、`Worker`/`SharedArrayBuffer` 异步中断、膨胀阈值与快照 PRNG 已在 §7.1 实测通过；实现阶段需补充真实 `vm-host.js` 子进程 IPC → `SharedArrayBuffer` 打断集成测试以及与 Pi 内置 `3.6.2` 共存隔离验证；此后每次升级 `quickjs-wasi` 精确版本均须重跑 §7.1 全套探针。

---

## 8. 可选参数修补与统一本地遥测（Opt-In Path 3 Arg Repair & Unified Local Telemetry）

### 8.1 可选 Path 3 参数修补（`codemode.argRepair`，默认关闭）
在不引入核心强依赖的前提下（`argRepair.enabled` 默认 `false`），允许用户按需启用模型辅助参数修补，减少外部/MCP 工具因轻微结构、键名或单位偏差浪费整轮主模型交互：

1. **严格触发边界**：
   - 仅在 `outcome.immediate === true`（由 Pi 保证工具体未执行）、`cls.status === "failed"` 且 `hooks.exists` 时触发；
   - 排除全部内置工具（`HARD_EXCLUDED_TOOLS` 含 `bash`/`powershell`/`read`/`write`/`edit`/`grep`/`find`/`ffind`/`ls` 与终结控制工具，以及 `pi.getAllTools()` 中 `sourceInfo.source === "builtin"` 的任意工具）；
   - `rawArgs` 无有效输入叶子或超过大小上限时直接跳过（`decision: "skipped"`），不发请求。
2. **工具级只读风险分类（与 `rawArgs` 绝对隔离）**：
   - 分类优先级（fail-closed，任何异常/超时/非严格 JSON/未闭合围栏一律判 `write`）：
     1. 内置与终结工具、`nonReadOnlyTools` → `write`；
     2. 声明适配器：仅 `adapter.readOnly === true`（如 `history`）判 `read_only`，混合读写适配器（如条件式 `notes`）固定判 `write` 且不可被 `readOnlyTools` 覆盖；
     3. `readOnlyTools` / 静态只读表 → `read_only`；
     4. 从 `pi.getAllTools()` 回读的 `annotations`（`destructiveHint === true` 优先判 `write`，否则按 `readOnlyHint`）；
     5. 本地持久化分类缓存 `<baseDir>/arg-repair-classify-cache.json`（`0600` 原子写，按 `name + description + stableJson(schema)` SHA-256 索引）；
     6. 未命中时并发调用分类模型（仅传工具元数据，**绝不传 `rawArgs`**）。
3. **宿主机两道机械硬锁**：
   - **锁 1（真实校验）**：候选先经 `normalizeArgsAgainstSchema`，再通过目标工具真实的 `prepareArguments` + `validateToolArguments` 复验；
   - **锁 2（双向值守恒 `checkBidirectionalValueConservation`）**：
     - 禁止凭空造值、改值、子串/URL 截断、自由文本抽数字、单值复制填双字段；仅允许显式行锚点（`^(.+?)(?:#L|:)(\d+)$`）完整双片拆分（且不可拆分后又保留原串）；嵌套判别标签仅限嵌套对象内的 `type` 且同对象必含已保留输入值；
     - 保留空数组/空对象哨兵（禁跨键互换）、数组元素重数与嵌套子数组分组结构、方向性键（`from`/`to`/`src`/`dst` 等）同键保值且禁合并；
     - 布尔值严格 1 对 1 匹配：同名键保值、同值禁反极性（含 `force` → `noForce`）、反转仅限同词干非安全标志（`SAFETY_BOOL_TOKEN_RE` 排除）；
     - 零静默删字段：除已知 schema 键与未知同值非方向别名折叠外，不得丢弃任何输入字段。
4. **执行策略与脱敏披露**：
   - `read_only`：复查 `admission.isOpen && !effectiveSignal?.aborted && !cellAbort.signal.aborted` 后**最多自动重放 1 次**，在全部返回路径（正常/报错/终结控制/`job_pending`）输出脱敏后的 `Arg repair notices`（`sent`/`used`/`changes`）；重放失败或抛异常均附加 `[arg-repair attempted with: <redacted>]`。
   - `write`：**绝不自动重放**，仅在 `INVALID_ARGUMENTS` 报错中附带脱敏建议参数与改动说明。
   - `models.json` 凭据支持 `$ENV_VAR` / `${ENV_VAR}` / `$$` / `$!` 模板解析（检查自有属性，不执行 `!cmd`），缺失环境变量时返回 `null` 静默降级不发请求。

### 8.2 统一本地摩擦遥测（`codemode.telemetry`，默认开启、零 `/` 命令）
- **存储与权限**：按 UTC 月份写入 `<baseDir>/telemetry/events-YYYY-MM.jsonl`（`<baseDir>` 遵循 `$PI_CODING_AGENT_DIR/codemode`，目录 `0700`、文件 `0600`），异步有界队列（上限 500）、进程退出时 `flush()`、落盘失败静默忽略绝不影响执行；可通过 `codemode.telemetry.enabled: false` 或 `PI_CODEMODE_TELEMETRY=0` 关闭。
- **脱敏**：全字段统一经 `redactLedgerDetail` 脱敏（覆盖 Bearer/Basic、`sk-`/`ghp_`、短密码与 `*_secret_access_key` 等键）并按 `maxPayloadChars` 截断。
- **6 类结构化事件（`v: 1`）**：
  1. `arg_repair`：记录改前 `rawArgs`、`validationError`、决策（`replay`/`suggest`/`rejected_by_model`/`rejected_by_conservation`/`rejected_by_validation`/`skipped`/`error`）、`rejectReason`、改后/候选 `repairedArgs`、`changes`、`risk`、`classificationSource`、`model`/`effort`、`elapsedMs`、`replayOutcome`、`replayErrorHead`；
  2. `schema_normalize`：记录确定性归一化命中；
  3. `cell_summary`：每个 cell 一条汇总（`ok`、`errorKind`、`errorCode`、`failedToolName`、脱敏 `errorHead`（含 `CellWrapError`）、`elapsedMs`、`nestedCallCount`、`outputChars`、`truncated`、`lintWarnings`、`discardedBindingsCount`、`argRepairCount`、`jobPending`、`terminalControl`）；
  4. `tool_failure`：cell 内任意嵌套工具失败（含被 `try/catch` 捕获者）；
  5. `discovery_lookup`：`help`/`searchTools`/`describeTool`/`describeToolSchema`/`describeNamespace` 查询与命中数；
  6. `runtime_lifecycle`：`vm_cold_start`、`vm_recycle`、`vm_memory_bloat`、`vm_hard_cap`、`t3_keepalive_sent`、`job_wakeup_delivered`。
- **离线统计**：提供独立脚本 `scripts/telemetry-stats.ts`（`bun scripts/telemetry-stats.ts [days=7] [dir]`），不注册任何 `/` 斜杠命令。
