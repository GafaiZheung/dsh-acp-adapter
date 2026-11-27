# DSH × ACP 接入详细执行计划（ACP 协议与 CLI 适配侧）

> 目标协议版本：**Agent Client Protocol (ACP) v1**（JSON-RPC 2.0 over stdio NDJSON）  
> 目标宿主版本：DeepSeek Harness `0.2.2-rc.5`（对应 [`docs/dsh-acp-wiring.md`](dsh-acp-wiring.md)）  
> 文档范围：**ACP 客户端核心 (`src/acp/`)、子进程与传输托管、协议归一化状态机、各 CLI 后端启动与能力矩阵、Fake ACP Server、分层验证与执行排期**。  
> 本文承接 [`docs/dsh-acp-wiring.md`](dsh-acp-wiring.md) §3.3 的 `AcpClient` 契约与附录 B 的全部 8 项移交清单；DSH 侧插件扩展点、会话投影与 UI 图标细节以 `dsh-acp-wiring.md` 为准。

**阅读路径：**

- 想快速判断核心结论与对 DSH 侧的修订点：§0 → §1 → §3 → §8。
- 要实现 `src/acp/` 核心代码：§2 → §4 → §5 → §6 → §7 → §9。
- 要接入 Codex / Antigravity / Claude Code：§8 → §11.4。
- 要写 Fake Server、测试与按里程碑推进：§10 → §11 → §12 → §13。

---

## 0. TL;DR

一句话：**在 `src/acp/` 中基于 `ctx.subprocess` 实现一个零外部 SDK 运行时依赖的 ACP v1 NDJSON 客户端，把不同 CLI 的启动差异、认证报错、工具增量补丁、权限取消语义和恢复策略全部收敛到 `AcpClient` 边界之内，使 DSH 侧无需触碰任何 JSON-RPC 细节。**

调研与源码核验后最关键的 5 项结论：

1. **真实 CLI 启动方式与占位符不同（必须修正）**：
   - **Codex CLI**：本机实测 `codex-cli 0.171.0-alpha.13` **没有** `codex acp` 子命令（它提供的是专有协议 `codex app-server`）；官方 ACP 接入方式是 **`@agentclientprotocol/codex-acp`**（可执行命令 `codex-acp`，v2.10.0），由它启动并桥接 `codex app-server`（可通过 `CODEX_PATH` 指向本机 `codex`）。
   - **Antigravity / 反重力 CLI**：官方原生支持 ACP v1，但命令是 **`agy acp`**（不是 `antigravity acp`），认证复用 `agy` / `agy acp --login` 缓存凭据或 `GEMINI_API_KEY`。
   - **Claude Code**：`claude` CLI 本身无 `--acp` 参数；官方 ACP 接入方式是 **`@agentclientprotocol/claude-agent-acp`**（可执行命令 `claude-agent-acp`，v0.110.0，原 `@zed-industries/claude-code-acp`）。
2. **协议固定协商 ACP v1，且不把 `@agentclientprotocol/sdk` 带入插件运行时**：
   - DSH `0.2.2-rc.5` 自身 profile 内已安装 `@agentclientprotocol/sdk@1.4.0`（供 `@deepseek-ai/dsh-acp` 服务端使用），而 npm 上游已演进到 `2.9.1` 且移除了 `ClientSideConnection`。为彻底避免双版本 SDK 冲突与宿主升级破坏，**运行时采用自研轻量 NDJSON JSON-RPC 2.0 + Zod 校验层**（约 500–700 行），仅把 `@agentclientprotocol/sdk` 作为 `devDependency` 用于协议一致性测试。
3. **`clientCapabilities` 全部声明为 `false` + 反向 RPC 显式拒答**：
   - `initialize` 声明 `fs: { readTextFile: false, writeTextFile: false }`、`terminal: false`、`auth: { terminal: false }`，不启用 AIR 私有扩展和 `subagents`，强制外部 CLI 在自包含本地工具模式下运行；若异常后端仍发来 `fs/*` / `terminal/*` / `elicitation/*`，一律立刻回复 `-32601 Method not found`，绝不挂起。
4. **对 `dsh-acp-wiring.md` §3.3 边界契约提出 5 处精准补齐（见 §3）**：
   - `respondPermission` 需支持 ACP v1 规范的 `{ outcome: 'cancelled' }`（不仅是 `optionId: string`），并在 `cancel()` / `close()` 时自动冲刷所有未决权限请求（ACP v1 MUST 要求）；
   - `newSession` 线缆层必须默认补齐必填字段 `mcpServers: []`；
   - `capabilities.permissions` 在 ACP v1 线缆中不是协商字段（属于基线能力），需明确定义映射语义；
   - `AcpSessionBinding` 的 pump 必须保证 **控制面（`permission` / `tool-update`）永不被数据面（`text` / `thought`）队列背压阻塞**，否则在 `acp_tool.execute()` 等待期间会产生经典死锁；
   - `ctx.subprocess` 会默认清洗环境变量中匹配 `/KEY|PASSWORD|SECRET|TOKEN/i` 与 `DSH_*` 的键，依赖 API Key 的后端必须通过显式 `config.env` 传入或依赖 CLI 自身登录态（`HOME` 保留）。
5. **诚实标注实测边界**：三大目标后端的协议能力均已通过官方发布包源码或官方文档逐项核验，但本机目前仅安装了 `codex`（未装 `codex-acp` / `agy` / `claude-agent-acp`），因此各 CLI 的**实机端到端 smoke 明确标记为 TBD**，并在 M1/M4 设为硬退出门禁；M0 先用零依赖 `fake-acp.mjs` 与本地 `@deepseek-ai/dsh-acp` 环回跑通协议闭环。

---

## 1. 范围、事实边界与移交清单对照

### 1.1 与 `dsh-acp-wiring.md` 附录 B 移交清单的逐项映射

| 附录 B 移交项 | 本文对应章节 | 交付物 |
|---|---|---|
| 1. 实现 §3.3 的 `AcpClient` / `AcpEvent` 规范化边界 | §2, §3, §4, §6 | `src/acp/` 模块设计与零 JSON-RPC 泄露边界 |
| 2. 给出 Codex / Claude Code / Antigravity 启动方式、认证、resume、权限能力（未实测标 TBD） | §8, §13 | 后端能力矩阵、修正配置模板、TBD 清单 |
| 3. 提供 fake ACP server（stdio JSON-RPC） | §10 | `test/fake-acp.mjs` 16 剧本规格 |
| 4. 明确 `tool_call` / `tool_call_update` 的 id 稳定性、状态机、错误结构 | §7.1 | `ToolCallTracker` 状态机、upsert 与截断规则 |
| 5. 明确 `request_permission` option kind 集合与降级策略 | §7.2 | `PermissionGate` fail-closed 决策矩阵 |
| 6. 明确 `session/resume` 可用性判断与失败语义 | §7.3 | `resume` / `load` 决策树与可恢复错误分类 |
| 7. 明确进程退出、stderr、超时、背压上限与错误码映射 | §5, §7.5, §9 | Teardown 阶梯、流控水位线、`ACP_*` 错误表 |
| 8. 用 fake server 跑通 DSH 集成测试，再逐 CLI smoke | §11, §12 | 4 层验证计划 + 对齐 M0–M4 的排期 |

### 1.2 事实边界表（已核验 vs 待实机验证）

| 事实项 | 依据来源 | 状态 |
|---|---|---|
| ACP v1 线缆 schema（方法名、必填字段、`ProtocolVersion` 为 `uint16`、错误码枚举、`RequestPermissionOutcome`） | 本机 `~/.dsh/profiles/node_modules/@agentclientprotocol/sdk/schema/schema.json`（v1.4.0） | ✅ 源码/Schema 确认 |
| `ctx.subprocess` 接口（`resolveExecutable`、`spawn`、`stdin/stdout: 'pipe'`、`stderr: { maxBytes }`、`terminate`、`waitForExit`、`SENSITIVE_ENV_PATTERN`） | 本机 `~/.dsh/profiles/node_modules/@deepseek-ai/dsh-subprocess/lib/types/*.d.ts` & `lib/index.js` | ✅ 源码确认 |
| DSH profile 已安装 `@agentclientprotocol/sdk@1.4.0`，而 npm 最新版为 `2.9.1`（移除 `ClientSideConnection`） | 本机 `~/.dsh/profiles/node_modules/@agentclientprotocol/sdk/package.json` + npm registry | ✅ 现场确认 |
| 本机 `codex` 为 `0.171.0-alpha.13`（`/Users/gafai/.local/bin/codex`），支持 `codex app-server`，无 `codex acp`；存在 `~/.codex/auth.json` | 本机执行 `codex --version` / `codex --help` / `codex app-server --help` | ✅ 本机实测确认 |
| `@agentclientprotocol/codex-acp@2.10.0`：`bin: codex-acp`、支持 `loadSession` + `sessionCapabilities.resume/close/list`、`allow_once`/`reject_once`、`CODEX_PATH` | npm registry tarball 源码与 `README.md` 核验 | ✅ 发布包源码确认；实机 smoke **TBD** |
| Antigravity CLI：`agy acp`、ACP v1、支持 `session/resume` / `session/load` / `session/close`、`-32000` 认证与 5 种 `authMethods`、支持 `--sandbox`/`--login`/`--log-file` | 官方文档 `https://antigravity.google/docs/cli/acp.md` 与 `docs/ide/extensions/acp.md` | ✅ 官方文档确认；本机未装 `agy`，实机 smoke **TBD** |
| `@agentclientprotocol/claude-agent-acp@0.110.0`：`bin: claude-agent-acp`、默认自动协商 v1/v2（请求 v1 得 v1）、支持 `loadSession` + `sessionCapabilities.resume/close`、`allow_once`/`reject_once` | npm registry tarball `dist/v1/acp-agent.js` 与 `README.md` 核验 | ✅ 发布包源码确认；实机 smoke **TBD** |
| 本地辅助验证目标：`@deepseek-ai/dsh-acp@0.1.5-rc.1`（支持 ACP v1 + `session/resume`/`session/close`）及本机 `/Users/gafai/.local/bin/hermes-acp` | 本机安装目录核验 | ✅ 本机存在（可作早期真实协议联调） |
| Windows `.cmd` shim、`SIGTERM` 退化与路径解析 | 尚未在 Windows 宿主验证 | ⚠️ **TBD**（M4 后单独验证） |

---

## 2. 协议选型与技术路线：ACP v1 与 SDK 策略

### 2.1 锁定 ACP v1，不启用 v2（Preview）与厂商私有扩展

当前生态正处于 ACP v1（稳定）向 ACP v2（Preview，未冻结）过渡的阶段：

- `agy acp` 官方明确声明：**“The server speaks ACP protocol version 1 over stdio”**；
- `codex-acp@2.10.0` 与 `claude-agent-acp@0.110.0` 均兼容 v1（客户端在 `initialize` 传 `protocolVersion: 1` 即稳定走 v1，且 `claude-agent-acp` 还支持 `CLAUDE_AGENT_ACP_PROTOCOL=v1` 显式锁定）；
- `@deepseek-ai/dsh-acp` 服务端同样只暴露标准 ACP v1。

因此 **v1 执行计划严格锁定 `protocolVersion: 1`**：

- 请求 `initialize` 时固定发送 `protocolVersion: 1`（整型 `uint16`，非字符串）；
- 校验服务端返回的 `result.protocolVersion === 1`；若返回其他版本，立即关闭连接并报错 `ACP_INCOMPATIBLE_PROTOCOL`（按 ACP 规范：*"The client should disconnect, if it doesn't support this version."*）；
- 不发送 JetBrains AIR `_meta.jetbrains.air`、不声明 `clientCapabilities.subagents`，避免后端切换为非标准扩展语义或拆出独立子代理流。

### 2.2 为什么运行时不依赖 `@agentclientprotocol/sdk`

| 方案 | 优点 | 风险与缺点 | 结论 |
|---|---|---|---|
| A. `peerDependency` 复用 DSH 内的 `@agentclientprotocol/sdk@1.4.0` | 零额外体积 | 精简 profile 可能未安装 `dsh-acp`；DSH 升级 SDK 到 2.x 时 `ClientSideConnection` 消失导致插件崩坏 | ❌ 脆弱 |
| B. 插件自带 `@agentclientprotocol/sdk@^2.9.1` | 使用最新 builder API | 与 DSH 宿主 1.4.0 并存（违反 `dsh-acp-wiring.md` §5.2“不要让两套 SDK 打架”）；`ndJsonStream` 依赖 WebStreams 转换，对超长行/杂散 stdout/背压细粒度控制不足 | ❌ 冲突与可控性弱 |
| C. **自研轻量 ACP v1 NDJSON JSON-RPC 2.0 客户端 + Zod 校验**（SDK 仅作 `devDependency` 跑一致性测试） | 零 SDK 冲突；直接基于 `ctx.subprocess` Node streams；完全掌控 8 MiB 行上限、启动杂散输出容忍、背压水位、cancel 时强制冲刷权限、未声明反向 RPC 显式 `-32601` | 需自行维护约 500–700 行核心传输与 schema 校验代码 | ✅ **推荐采用** |

**约束**：ACP v1 客户端所需的方法面极窄——仅 8 个出站方法/通知 + 2 个入站处理器。使用 Zod（DSH 插件已必选）按 `schema.json` 定义最小入站/出站校验器，并在测试套件中用 `@agentclientprotocol/sdk`（`devDependency`）的 `schema.json` 与 `dsh-acp` 做线缆一致性回归测试，即可兼具“零运行时冲突”与“严格遵循标准”。

### 2.3 `initialize` 握手与 `clientCapabilities` 最小权限声明

客户端发起 `initialize` 的固定载荷：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": 1,
    "clientCapabilities": {
      "fs": {
        "readTextFile": false,
        "writeTextFile": false
      },
      "terminal": false,
      "auth": {
        "terminal": false
      }
    },
    "clientInfo": {
      "name": "dsh-acp-bridge",
      "title": "DeepSeek Harness ACP Bridge",
      "version": "0.1.0"
    }
  }
}
```

**关键理由**：

- `fs.readTextFile = false` / `fs.writeTextFile = false` / `terminal = false`：确保 CLI 在自身进程内完成文件读写与命令执行，不把工具执行反向委托回 DSH（契合 `dsh-acp-wiring.md` §1.2 非目标）；
- `auth.terminal = false`：v1 不在 DSH Host 内承载交互式终端登录，避免服务端推送需要 TTY 交互的 `terminal` 认证流程；
- 纵深防御：即使个别不规范 CLI 忽略 `clientCapabilities` 仍发来 `fs/*`、`terminal/*`、`elicitation/*` 等反向请求，`JsonRpcPeer` 也必须立刻回 `error: { code: -32601, message: "Client does not support method <method>" }`，绝不静默丢弃导致 CLI 永久卡死。

---

## 3. 与 DSH 接线设计的契约对齐与修订建议

逐条核对 [`docs/dsh-acp-wiring.md`](dsh-acp-wiring.md) §3.3 与 ACP v1 `schema.json` 后，发现 6 处必须在 M0 契约冻结前明确对齐的细节（全部可向后兼容或微调落位）：

### 3.1 `respondPermission` 必须支持 `cancelled` 结果

- **现状差距**：`dsh-acp-wiring.md` §3.3 定义为 `respondPermission(requestId: string, optionId: string): void`。但 ACP v1 `RequestPermissionOutcome` 有且仅有两种合法响应：
  - `{ outcome: "selected", optionId: "<id>" }`
  - `{ outcome: "cancelled" }`
- **为什么必须补齐**：
  1. 当 DSH `ctx.approval.request()` 返回 `cancelled` 或 `unavailable`，或审批调用抛错，或 ACP 给出的 `options` 中压根没有 `reject_once`/`reject_always` 时，客户端无法传一个合法 `optionId`，必须回复 `{ outcome: "cancelled" }`；
  2. ACP v1 规范明确规定：**发送 `session/cancel` 时，客户端 MUST 对所有挂起的 `session/request_permission` 返回 `cancelled` outcome**。
- **修订建议（向后兼容扩展）**：
  ```ts
  export type AcpPermissionDecision =
    | { kind: 'selected'; optionId: string }
    | { kind: 'cancelled' }

  // AcpClient 上支持：
  respondPermission(requestId: string, decision: string | AcpPermissionDecision): void
  ```
  传 `string` 等价于 `{ kind: 'selected', optionId }`；DSH 侧在 `cancelled` / `unavailable` / 无合法 reject option 时传 `{ kind: 'cancelled' }`。同时 `AcpClient.cancel()` / `close()` 内部也会自动把所有未决 `requestId` 按 `cancelled` 冲刷给 CLI。

### 3.2 `AcpInitializeResult` 字段与 ACP v1 线缆的精确映射

| §3.3 契约字段 | ACP v1 线缆来源 | 精确映射规则 |
|---|---|---|
| `protocolVersion: string` | `InitializeResponse.protocolVersion: uint16` | 校验为 `1`，转为 `"1"` |
| `capabilities.resume?: boolean` | `agentCapabilities.sessionCapabilities?.resume` 与 `agentCapabilities.loadSession` | `resumeStrategy === 'resume-only'` 时取 `sessionCapabilities?.resume != null`；默认 `'resume-or-load-drop-replay'` 时取 `sessionCapabilities?.resume != null \|\| loadSession === true` |
| `capabilities.permissions?: boolean` | 无对应能力位（ACP v1 基线反向 RPC） | 固定返回 `true`（表示本客户端已挂载 `session/request_permission` 处理器） |
| `capabilities.plans?: boolean` | 无对应能力位（`plan` 是可选通知） | 返回 `undefined`（按需消费 `plan` 通知） |
| `capabilities.usage?: boolean` | 无对应能力位（`usage_update` / `PromptResponse.usage` 可选） | 返回 `undefined`（按需消费） |
| `authMethods` | `InitializeResponse.authMethods` | 透传 `{ id, name, description }`（忽略 `null`） |
| （建议可选补充）`agentInfo?` | `InitializeResponse.agentInfo` | `{ name: string; title?: string; version: string }`，便于日志诊断与悬停展示 |

### 3.3 `newSession` 线缆必填 `mcpServers: []`

`schema.json` 中 `NewSessionRequest` 的 `required` 为 `["cwd", "mcpServers"]`，`LoadSessionRequest` 的 `required` 为 `["cwd", "sessionId", "mcpServers"]`。`AcpClient` 内部必须将未传的 `mcpServers` 规范化为空数组 `[]`，避免严格实现返回 `-32602 Invalid params`。另外 `ResumeSessionResponse` 与 `LoadSessionResponse` 的响应体不包含 `sessionId`，`AcpClient.resumeSession()` 必须把入参 `input.sessionId` 回填到返回的 `AcpSessionInfo.acpSessionId`。

### 3.4 `AcpClient` 与 DSH `ctx.subprocess` 的解耦适配器

为遵守 `dsh-acp-wiring.md` §3.3 的要求（*“`AcpClient` 不依赖 DSH 类型，可独立测试”*），`src/acp/` 定义一个极薄的 `ProcessSpawner` 接口，形状与 `@deepseek-ai/dsh-subprocess` 的 `SubprocessRuntime` 子集一一对应：

```ts
export interface AcpProcessHandle {
  readonly stdin: import('node:stream').Writable
  readonly stdout: import('node:stream').Readable
  readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  readStderrTail(): string
  terminate(): void
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

export interface AcpProcessSpawner {
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>
  spawn(spec: {
    argv: readonly string[]
    cwd: string
    env?: Readonly<Record<string, string | undefined>>
    graceMs: number
    stderrMaxBytes: number
    signal?: AbortSignal
  }): AcpProcessHandle
}
```

- 在 DSH Host 内：写一个 25 行的 `createDshProcessSpawner(ctx.subprocess)` 适配器，把 `stderr: { maxBytes: spec.stderrMaxBytes }` 直接交给 `ctx.subprocess.spawn`，`readStderrTail()` 直接调 `handle.collected.stderr?.readFrom(0).text ?? ''`；
- 在纯单测 / 独立 CLI smoke 工具内：写一个 `createNodeProcessSpawner()` 基于 `node:child_process.spawn`（复用相同 env scrub 与 stderr 环形尾缓冲）即可脱离 DSH 独立运行全部 `src/acp/` 测试。

### 3.5 控制面 vs 数据面防死锁约束（写给 DSH `AcpSessionBinding`）

在 `dsh-acp-wiring.md` §6.5 中，`binding` 通过单个后台 `pump` 消费 `AcpClient.prompt()`，将 `text`/`thought`/`tool-start` 推入 `streamQueue`，同时立即处理 `permission` 和 `tool-update`。

**隐藏死锁风险**：当 `stream()` 在 `tool-start` 处 `return` 后，DSH 会进入 `acp_tool.execute()` 等待 `tool-update(completed)`，此时**没有消费者在读 `streamQueue`**。如果期间 CLI 产生大量输出塞满 `streamQueue`，而 `pump` 又 `await streamQueue.push()`，则 `pump` 被阻塞，后续到达的 `permission` 与 `tool-update(completed)` 永远无法送达——**死锁**。

**必须共同遵守的契约**：
1. **`AcpClient.prompt()` 内部**：将 `permission` 与 `tool-update` 放在**高优先级控制槽**（或优先出队），并对队列尾部的连续 `text` / 连续 `thought` 自动合并（coalescing，单片上限 64 KiB），防止高频小 delta 撑爆队列；
2. **`AcpSessionBinding.pump()` 侧**：`pump` 拉取 `AcpClient.prompt()` 时**绝不可因 `streamQueue` 满而 `await` 阻塞**；`streamQueue` 对连续 `text`/`thought` 做合并，并在总缓冲达到硬上限（如 4 MiB）时主动中止本次 prompt（发 `cancel()` 并报错 `ACP_OUTPUT_OVERFLOW`），确保控制面事件始终零阻塞送达。

### 3.6 `ctx.subprocess` 环境变量清洗对 API Key 后端的影响

源码核验 `@deepseek-ai/dsh-subprocess/lib/index.js` 证实：

```js
const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i
```

`ctx.subprocess.spawn()` 自动以 `scrubbedParentEnv()` 为基线——保留 `PATH`、`HOME`、locale、代理变量，**移除所有 `DSH_*` 及名称命中 `KEY|PASSWORD|SECRET|TOKEN` 的父进程环境变量**，然后再叠加 `spec.env`。

**工程含义**：
- 使用本地 OAuth/登录缓存的 CLI（`codex login` 的 `~/.codex/auth.json`、`agy` / `agy acp --login`、`claude auth login`）因保留 `HOME` 而开箱即用；
- 如果用户在 shell 里仅导出了 `OPENAI_API_KEY` / `CODEX_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` 而未登录 CLI，这些变量会**被 DSH 自动清洗**，导致 CLI 报 `-32000 Authentication required`。文档与错误提示必须明确说明：优先使用 CLI 原生登录（推荐），或显式在对应 backend 的 `config.env` 中配置，且绝不把 DSH 自身的 `DEEPSEEK_API_KEY` 传入。

---

## 4. `src/acp/` 模块架构与文件布局

### 4.1 目录与文件职责

与 `dsh-acp-wiring.md` §5.1 的包结构严格对齐，细化 `src/acp/` 与 `test/` 目录：

```text
dsh-acp-bridge/
├─ src/
│  ├─ acp/
│  │  ├─ index.ts             # 公共导出：createAcpClient / AcpClient / AcpEvent / AcpError / Spawner
│  │  ├─ types.ts             # 契约类型（对齐 wiring §3.3 + §3.1 扩展）与 BackendSpec
│  │  ├─ errors.ts            # AcpError 类、ACP_* 错误码、JSON-RPC 错误码翻译与诊断格式化
│  │  ├─ wire-schema.ts       # ACP v1 入站/出站 Zod Schema（对齐 schema.json）
│  │  ├─ ndjson.ts            # 行帧编码/解码器（8 MiB 行上限、UTF-8 流、启动杂散行诊断）
│  │  ├─ jsonrpc.ts           # 双向 JSON-RPC 2.0 Peer（请求关联、超时、反向 RPC 派发、-32601 拒答）
│  │  ├─ transport.ts         # 进程托管（resolveExecutable、spawn、stdin-EOF-first teardown 阶梯、stderrTail）
│  │  ├─ tool-tracker.ts      # ToolCallTracker（状态机、upsert、内容渲染、16 KiB / 64 KiB 截断、结算兜底）
│  │  ├─ permission-gate.ts   # PermissionGate（pending 表、option 选择、cancelled 冲刷、防重入）
│  │  ├─ normalizer.ts        # SessionUpdate / PromptResponse → AcpEvent 规范化翻译器
│  │  ├─ event-queue.ts       # 可取消异步队列（控制面优先 + 连续 text/thought coalescing + 硬字节上限）
│  │  ├─ client.ts            # StdioAcpClient 主实现（编排生命周期、initialize/new/resume/prompt/cancel/close）
│  │  ├─ dsh-spawner.ts       # ctx.subprocess → AcpProcessSpawner 薄适配器
│  │  └─ presets.ts           # 内置后端预设模板与 auth 诊断文案（codex / antigravity / claude-code）
│  └─ ...                     # DSH 侧文件（见 dsh-acp-wiring.md §5.1）
└─ test/
   ├─ fake-acp.mjs            # 零依赖 Fake ACP v1 Server（stdio JSON-RPC，16 个可控剧本）
   ├─ node-spawner.ts         # 脱离 DSH 的 Node child_process Spawner（仅测试用）
   ├─ acp-unit/               # ndjson / jsonrpc / tool-tracker / permission-gate / normalizer 单测
   ├─ acp-contract/           # StdioAcpClient × fake-acp.mjs 进程级契约测试（含无孤儿进程断言）
   └─ acp-smoke/              # 可选实机 CLI smoke harness（dsh-acp / codex-acp / agy / claude-agent-acp）
```

### 4.2 内部数据流架构

```mermaid
flowchart LR
  Adapter["AcpLlmAdapter / AcpSessionBinding"]
  Client["StdioAcpClient"]
  Queue["PriorityCoalescingQueue"]
  Norm["Normalizer"]
  Tracker["ToolCallTracker"]
  Perm["PermissionGate"]
  Rpc["JsonRpcPeer"]
  Ndjson["NdjsonFramer"]
  Trans["SubprocessTransport"]
  CLI["ACP CLI Process"]

  Adapter -->|"initialize / new / resume / prompt / cancel / close"| Client
  Adapter -->|"respondPermission(id, decision)"| Client
  Client -->|"AsyncIterable AcpEvent"| Adapter

  Client --> Rpc
  Client --> Perm
  Client --> Queue
  Rpc -->|"session/update"| Norm
  Norm --> Tracker
  Norm --> Queue
  Rpc -->|"session/request_permission"| Perm
  Perm -->|"permission event (priority)"| Queue
  Perm -->|"RequestPermissionResponse"| Rpc
  Rpc <--> Ndjson
  Ndjson <-->|"stdin / stdout pipes"| Trans
  Trans <-->|"ctx.subprocess"| CLI
```

---

## 5. 传输层、子进程托管与撕毁阶梯（Teardown Ladder）

### 5.1 进程启动与 `ctx.subprocess` 参数契约

`SubprocessTransport.start(signal)` 执行顺序：

1. **命令解析**：调用 `spawner.resolveExecutable(spec.command, resolvedEnv, signal)`。
   - 若抛出找不到可执行文件错误 → 包装为 `ACP_BINARY_NOT_FOUND`，提示检查 `command` 或填写 `which <cmd>` 绝对路径（macOS Desktop 应用常不继承交互式 shell PATH）。
   - 注意：`ctx.subprocess.resolveExecutable` 拒绝带路径分隔符的相对路径（如 `./bin/codex-acp`），配置校验层也应提前拦截。
2. **工作目录检查**：`cwd` 必须为非空绝对路径（`path.isAbsolute(cwd)`），否则启动前即报错 `ACP_INVALID_CWD`。
3. **环境变量合并**：
   - `ctx.subprocess` 已自动清洗 `DSH_*` 与 `/KEY|PASSWORD|SECRET|TOKEN/i`；
   - `spec.env` 仅传递用户显式配置的后端覆盖项（如 `CODEX_PATH`、`CLAUDE_AGENT_ACP_PROTOCOL: "v1"`、必要时的 `PATH` 补充或用户显式配置的 API key）；
   - 严禁把 DSH 的 `DEEPSEEK_API_KEY` 写入 `spec.env`；
   - 若需额外安全拦截，`presets.ts` 在构造 `env` 前显式过滤任何 `DSH_*` 与 `DEEPSEEK_*` 键。
4. **受管子进程启动**：
   ```ts
   const handle = spawner.spawn({
     argv: [executablePath, ...spec.args],
     cwd,
     env: sanitizedEnv,
     graceMs: 5_000,
     stderrMaxBytes: 16 * 1024, // SubprocessCollect 诊断尾模式，进程退出后仍可读
   })
   ```
   - `stdin: 'pipe'`、`stdout: 'pipe'`、`stderr: { maxBytes: 16 * 1024 }`（无 spill 文件，避免写盘垃圾）。
   - 不使用 `shell: true`，绝不拼接命令行字符串。
5. **退出监听**：立刻订阅 `handle.done`：
   - 进程意外退出（非 `close()` 主动触发）时，立刻将传输态切为 `EXITED`，记录 `{ exitCode, signal }` 与 `stderrTail()`，拒绝所有未决 JSON-RPC 请求、冲刷 `ToolCallTracker` 与 `PermissionGate`，并向活跃 `prompt()` 推送 `ACP_PROCESS_EXITED` 终态错误。

### 5.2 NDJSON 帧编解码规范 (`ndjson.ts`)

- **出站编码**：`JSON.stringify(message) + '\n'`，UTF-8 编码写入 `stdin`。禁止在单个 JSON 对象内部出现未转义换行；写操作串行化，若 `stdin.write()` 返回 `false`，等待 `'drain'` 事件（或中止/关闭信号），防止写出缓冲区失控。
- **入站解码**：
  - 使用 `StringDecoder('utf8')`（避免多字节 UTF-8 汉字/emoji 跨 chunk 切分乱码）；
  - 按 `\n` 切分并剥离尾部 `\r`（兼容 Windows CRLF）；忽略纯空白行；
  - **单行长度硬上限 `8 MiB`（`8 * 1024 * 1024` 字节）**：累计当前行超过上限时，停止缓存、抛出 `ACP_LINE_TOO_LARGE` 并终止连接，防止异常 CLI 吐出超大 JSON 导致 Host OOM；
  - **非 JSON 杂散行处理（实用防御）**：
    - 在 `initialize` 响应到达**之前**：部分通过 `npx` / Node wrapper / shell 脚本启动的 CLI 可能向 stdout 输出少量告警文本。允许最多跳过 `5` 行且总字节 `<= 4 KiB` 的非 JSON 启动杂散行（计入内部 `startupStdoutNoise` 供错误诊断），一旦超过阈值或 `initialize` 之后再出现任何非法 JSON 行，立即触发 `ACP_PROTOCOL_ERROR` 并关闭进程。
    - 这样既不因 `npx` 的一行提示脆弱崩溃，又不在运行期放任协议流损坏。

### 5.3 Stdin-EOF-First 撕毁阶梯（Teardown Ladder）

参考 `@deepseek-ai/dsh-subprocess` README §Known Limitations 推荐的 in-repo ACP 模板，实现幂等、无孤儿进程的 4 级优雅关闭阶梯：

```mermaid
sequenceDiagram
  participant C as StdioAcpClient
  participant P as ACP CLI
  participant S as ctx.subprocess

  Note over C: close() 被调用（幂等复用同一 Promise）
  C->>C: 标记 closing=true，取消活跃 prompt，冲刷 pending permissions(cancelled)
  alt 连接仍健康 && 支持 session/close && 存在 acpSessionId
    C->>P: session/close (timeout 1500ms)
    P-->>C: {} (best-effort，超时忽略)
  end
  C->>P: stdin.end() (发送 EOF)
  C->>S: waitForExit(timeout 1500ms)
  alt 1500ms 内自行退出
    S-->>C: true (干净退出)
  else 仍存活
    C->>S: handle.terminate() (SIGTERM -> grace 5000ms -> SIGKILL)
    C->>S: waitForExit(timeout 6500ms)
    S-->>C: settled
  end
  C->>C: 清理定时器、流监听器、释放引用
```

**不变量**：
- `close()` 必须**幂等**：并发多次调用共享同一个 `closePromise`；
- `close()` 必须在 `finally` 中保证所有挂起的 `JsonRpcPeer` Promise、`EventQueue` 读取器、`PermissionGate` 等待者全部 settle，**绝不留下悬空 Promise**；
- `stderrTail()` 在 `close()` 之后仍可安全调用（`dsh-subprocess` 保证 collect-mode reader 退出后可读），返回最后 `4 KiB` 且最多 `30` 行，并做基础脱敏（遮蔽形如 `sk-...`、`Bearer ...`、`AIza...` 的疑似凭据片段）。

---

## 6. JSON-RPC 2.0 引擎与 ACP v1 方法全集

### 6.1 双向 JSON-RPC 2.0 规则 (`jsonrpc.ts`)

- 所有报文携带 `"jsonrpc": "2.0"`；
- 客户端自增整型 `id`（`1, 2, 3, ...`）；
- 每个出站请求支持独立 `timeoutMs` 与 `AbortSignal`；
- 入站消息分流：
  1. 含 `method` 且含 `id`（非 `null`）→ **Agent → Client 反向请求**（`session/request_permission` 或未支持方法）；
  2. 含 `method` 且无 `id` → **Agent → Client 通知**（`session/update` 等）；
  3. 含 `id` 且含 `result` 或 `error` → **出站请求的响应**（按 `id` 匹配并清理 pending 表；未知 `id` 记 debug 日志忽略）。
- **严格顺序性**：通知与反向请求按 `stdout` 到达顺序串行派发到处理器（反向请求异步等待外部 `respondPermission` 时，**不阻塞**后续 `session/update` 通知的继续消费——否则在等待权限期间 CLI 发来的进度更新会被卡住）。

### 6.2 出站方法（Client → Agent）清单

| 方法 | 类型 | 必填线缆参数 | 关键响应字段 | 说明 |
|---|---|---|---|---|
| `initialize` | Request | `protocolVersion: 1`, `clientCapabilities`, `clientInfo` | `protocolVersion`, `agentCapabilities`, `authMethods`, `agentInfo` | 必须首个调用；协商版本必须为 `1` |
| `authenticate` | Request | `methodId` | `{}` | v1 默认不自动触发 OAuth；仅当配置显式指定 `authMethodId`（如非交互 API key）时按需调用 |
| `session/new` | Request | `cwd`, `mcpServers: []` | `sessionId`, `configOptions?`, `modes?` | v1 固定传 `mcpServers: []` |
| `session/resume` | Request | `sessionId`, `cwd`, `mcpServers: []` | `configOptions?`, `modes?` | 仅当 `sessionCapabilities.resume != null` 调用；不回放历史 |
| `session/load` | Request | `sessionId`, `cwd`, `mcpServers: []` | `configOptions?`, `modes?` | 仅当无 `resume` 但 `loadSession === true` 且策略允许时调用；调用期间抑制历史回放通知 |
| `session/close` | Request | `sessionId` | `{}` | 仅当 `sessionCapabilities.close != null` 在 `close()` 阶段 best-effort 调用 |
| `session/prompt` | Request | `sessionId`, `prompt: [{ type: 'text', text }]` | `stopReason`, `usage?` | 单连接同时只允许 1 个 in-flight prompt |
| `session/cancel` | Notification | `sessionId` | 无（通知） | 取消当前 prompt；发送前/同时冲刷全部未决权限为 `cancelled` |

### 6.3 入站消息（Agent → Client）与 `session/update` 全量分发

#### 反向请求

| 方法 | 处理方式 |
|---|---|
| `session/request_permission` | 校验 `sessionId` 与活跃 prompt 匹配；未在 prompt 期间收到则直接返回 `{ outcome: { outcome: 'cancelled' } }`；否则交由 `PermissionGate` 产出高优先级 `permission` 事件并挂起响应直至 `respondPermission()` 或取消 |
| `fs/read_text_file`, `fs/write_text_file`, `terminal/*`, `elicitation/*` 及一切其他未知方法 | 立刻回 JSON-RPC error `{ code: -32601, message: "Method not supported by client" }`，记 warn 日志 |

#### `session/update` 的全部 15 种变体处理策略

核验 ACP v1 `schema.json` 中 `SessionUpdate` 的全部 `sessionUpdate` 判别值：

| `update.sessionUpdate` | v1 规范化产出 (`AcpEvent`) | 说明 |
|---|---|---|
| `agent_message_chunk` | `{ type: 'text', text }` | 提取 `content`：`text` 直接输出；`resource_link` 转为 `[resource: name (uri)]`；`image`/`audio` 转为 `[unsupported <type> output]` 占位（记 debug） |
| `agent_thought_chunk` | `{ type: 'thought', text }` | 同上文本提取，供 DSH reasoning 块显示 |
| `tool_call` | `tool-start`（若自带终态则紧接 `tool-update`） | 交由 `ToolCallTracker` 处理（见 §7.1） |
| `tool_call_update` | `tool-update`（若未见过该 id 则先补 `tool-start`） | 交由 `ToolCallTracker` 增量合并（见 §7.1） |
| `plan` | `{ type: 'plan', entries }` | 透传 `entries` 数组（DSH v1 仅记录 `lastPlan`） |
| `usage_update` | 以 `{ used, size }` 驱动 DSH 输入框下方的上下文占用表。 | LLM step usage 继续取自 `PromptResponse.usage` 的本轮增量。 |
| `user_message_chunk` | 忽略（回放期丢弃；活态记 debug） | 主要出现在 `session/load` 回放或某些后端回显用户输入 |
| `available_commands_update` | 忽略（记 debug） | v2 映射 slash commands |
| `current_mode_update` | 忽略（记 debug） | v2 映射模式选择器 |
| `config_option_update` | 缓存最新会话配置。 | 原有模型菜单读取 `model` 和当前模型的 `thought_level`，权限菜单读取 `mode`。 |
| `session_info_update` | 读取 `title` 并交给 Bridge；load 回放期间仍处理标题 | 后端标题通过 `ctx.sessionTitle.rename()` 写入 DSH；无推送时 `session/list` best-effort 回退；用户改名后停止覆盖 |
| `plan_update` / `plan_removed` / `compaction_update` / `compaction_summary_chunk` | 忽略（记 debug） | ACP v1 UNSTABLE 扩展，未知变体一律宽容忽略、不抛协议错误 |

**向前兼容铁律**：`session/update` 收到未知 `sessionUpdate` 枚举值时，**只记录 debug 日志并忽略，绝不报 `ACP_PROTOCOL_ERROR`**——因为各 CLI（Codex/Claude/Antigravity）都会陆续增加新的非破坏性更新类型。

---

## 7. 核心子状态机设计

### 7.1 工具调用追踪器 (`ToolCallTracker`)

DSH 侧 `acp_tool.execute()` 强依赖 `callId` 的唯一性、稳定性以及“有始必有终”（否则会挂起直到 10 分钟工具超时）。

```mermaid
stateDiagram-v2
  [*] --> Unseen
  Unseen --> Open: tool_call (status missing/pending/in_progress)
  Unseen --> Open: tool_call_update upsert (补发 tool-start)
  Unseen --> Terminal: tool_call (status already completed/failed, 发 tool-start + tool-update)
  Open --> Open: tool_call_update (pending/in_progress, 合并 patch 与 content)
  Open --> Terminal: tool_call_update (completed/failed)
  Open --> Terminal: cancel / PromptResponse 到达时仍未终态 (补发 cancelled/completed/failed)
  Terminal --> Terminal: 迟到重复 update (忽略并记 debug)
```

**关键规则**：

1. **`callId` 稳定性与兜底**：
   - 优先直接使用 ACP 线缆的 `toolCallId`（非空字符串）；
   - 若某不规范后端缺失 `toolCallId`，生成确定性合成 id `acp_call_<promptSeq>_<n>` 并记录警告。
2. **单次 `tool_call` 即终态**：
   - 若 `tool_call` 携带 `status: 'completed'` 或 `'failed'`，立刻按序发出 `tool-start` 和 `tool-update(completed|failed)`，确保 DSH 侧 `acp_tool.execute()` 命中“早到结果缓存”直接返回。
3. **`tool_call_update` 先到（Upsert 兼容）**：
   - 若收到未见过的 `toolCallId` 的 `tool_call_update`（部分适配器或 v2 风格实现采用 upsert），先合成 `{ type: 'tool-start', callId, title: update.title ?? update.name ?? 'ACP tool', kind: update.kind, rawInput: boundedInput(update.rawInput) }`，再正常应用该 update。
4. **增量补丁与内容累积**：
   - `ToolCallUpdate` 中所有非 `toolCallId` 字段均为可选；仅覆盖非 `undefined`/`null` 的字段；
   - `content?: ToolCallContent[]` 渲染为纯文本（供 `tool-update.text` 与 DSH `tool/result` 展示）：
     - `{ type: 'content', content: { type: 'text', text } }` → 原始文本；
     - `{ type: 'content', content: { type: 'resource_link', name, uri } }` → `[resource: <name> (<uri>)]`；
     - `{ type: 'content', content: { type: 'resource', resource } }` → 内嵌文本（若为 blob 则 `[binary resource: <uri>]`）；
     - `{ type: 'content', content: { type: 'image' | 'audio' } }` → `[<type> content omitted in v1]`；
     - `{ type: 'diff', path, oldText, newText }` → 渲染简洁 diff 摘要头 `--- <path>\n+++ <path>` 及受限前后片段（总长受 64 KiB 预算约束）；
     - `{ type: 'terminal', terminalId }` → `[terminal output: <terminalId>]`（v1 未开启 `terminal` 能力，通常不出现）；
   - 若最终 `completed` / `failed` update 未携带 `content`，则回退使用之前 `in_progress` 阶段累积的 `content`，再无则序列化 `rawOutput`（截断至 64 KiB），再无则返回空字符串 `""`（failed 时返回 `"Tool failed"`）。
5. **严格大小与安全预算**：
   - `rawInput`：安全序列化（防循环引用、防 BigInt 报错），上限 **`16 KiB`** UTF-8 字节，超出截断并附 `[truncated: N bytes total]`（对齐 `dsh-acp-wiring.md` §7.4）；
   - `tool-update.text` / `rawOutput`：上限 **`64 KiB`** UTF-8 字节，超出截断并附截断提示，同时完整摘要仅打到 debug 日志。
6. **Prompt 结束 / 取消 / 崩溃时的强制封口（防挂起保证）**：
   - 当 `session/prompt` 返回 `PromptResponse` 或因错误/取消结束时，扫描 `ToolCallTracker` 中所有仍处于 `Open` 状态的 `callId`：
     - `stopReason === 'cancelled'` 或用户中止 → 对每个未闭环 tool 合成 `{ type: 'tool-update', callId, status: 'cancelled', text: 'Cancelled' }`；
     - `PromptResponse` 正常结束但后端漏发终态 → 合成 `{ type: 'tool-update', callId, status: 'completed', text: accumulatedText }`（记 warn）；
     - 进程崩溃/协议错误 → 合成 `{ type: 'tool-update', callId, status: 'failed', text: errorSummary }`。
   - **结果**：在任何异常路径下，DSH 侧 `acp_tool.execute()` 都会在毫秒级内结束，绝不出现 10 分钟僵尸挂起。

### 7.2 权限门控 (`PermissionGate`) 与 Fail-Closed 决策矩阵

ACP v1 `PermissionOptionKind` 的标准集合为 4 种：`allow_once`、`allow_always`、`reject_once`、`reject_always`（外加兼容未来扩展 `string`）。

#### 决策映射矩阵（DSH `ApprovalOutcome` → ACP `RequestPermissionResponse`）

| DSH 侧审批结果 | 候选 `options` 匹配优先级 | 实际写回 ACP 的 `outcome` | 安全说明 |
|---|---|---|---|
| `allowed-once` | 存在 `kind === 'allow_once'` | `{ outcome: 'selected', optionId: firstAllowOnce.optionId }` | 唯一放行路径 |
| `allowed-once` | **不存在 `allow_once`**（仅 `allow_always` 等） | **Fail-Closed**：优先选 `reject_once`，无则选 `reject_always`，再无则 `{ outcome: 'cancelled' }` | 遵守 `dsh-acp-wiring.md` §8.2：绝不把一次授权静默升级为永久放行；同时记 warn |
| `rejected` | 优先 `reject_once` → 次选 `reject_always` | `{ outcome: 'selected', optionId: rejectOpt.optionId }` | 让 CLI 感知显式拒绝并决定后续行为 |
| `rejected` | 无任何 `reject_*` 选项 | `{ outcome: 'cancelled' }` | 仍安全阻断，不挂起 |
| `cancelled` | 不查选项 | `{ outcome: 'cancelled' }` | 触发 prompt 取消流程 |
| `unavailable` / `ctx.approval.request` 抛错 / 无活跃 turn | 不查选项 | `{ outcome: 'cancelled' }` | 严格 Fail-Closed，无审批 UI 时绝不放行 |

#### 关键边界情况

1. **权限请求早于 `tool_call` 到达**（对应 `dsh-acp-wiring.md` §16 开放问题 #6）：
   - `session/request_permission` 自带 `params.toolCall: ToolCallUpdate`（必含 `toolCallId`，常含 `title`/`kind`/`rawInput`）；
   - `PermissionGate` 从 `params.toolCall.title ?? tracker.get(callId)?.title ?? 'ACP tool'` 提取展示标题，并在 `AcpEvent(permission)` 中附带 `callId`；
   - `AcpClient` 本身不因为尚未收到 `tool_call` 而延迟或丢弃该权限事件；若 DSH 集成测试验证 `ctx.approval.request()` 确实要求先存在 `tool/call` 节点，由 DSH `AcpSessionBinding` 或 M2 集成测试决定是否先发占位卡片（见 §12 M2）。
2. **取消时强制冲刷（ACP v1 MUST 规则）**：
   - `PermissionGate` 维护 `Map<requestId, { sessionId, options, resolve }>`；
   - `cancel(sessionId)`、`prompt` 的 `AbortSignal` 触发或 `close()` 时，立刻遍历该 `sessionId` 下所有未决项，全部回写 `{ outcome: { outcome: 'cancelled' } }` 并从表中移除。
3. **防重入 / 过期响应**：
   - `respondPermission(requestId, decision)` 若找不到 `requestId`（已因取消冲刷或重复调用），安静返回并记 debug，绝不抛未捕获异常。
4. **单权限超时**：
   - 不对用户人工审批设短超时（审批本身受 `prompt` 的 `AbortSignal` 和 `promptTimeoutMs` 控制）；但一旦 prompt signal abort，立刻走取消冲刷。

### 7.3 会话恢复 (`session/resume` vs `session/load`) 决策树

```mermaid
flowchart TD
  Start["AcpSessionBinding 持有已持久化的 acpSessionId 且 config.resume === 'auto'"]
  CheckResume{"agentCapabilities.sessionCapabilities.resume != null ?"}
  CallResume["调用 session/resume(sessionId, cwd, mcpServers:[])"]
  CheckLoad{"resumeStrategy === 'resume-or-load-drop-replay' && agentCapabilities.loadSession === true ?"}
  CallLoad["开启 replaySuppression=true\n调用 session/load(sessionId, cwd, mcpServers:[])\n丢弃返回前全部 session/update\n完成后关闭 replaySuppression"]
  NoCap["抛出 ACP_RESUME_UNAVAILABLE (无恢复能力)"]
  Ok["返回 { acpSessionId: input.sessionId, configOptions }"]
  ErrCheck{"错误码分类"}
  Recoverable["-32002 Resource not found / -32601 Method not found\ncwd 不匹配或会话过期 -> 抛 ACP_RESUME_UNAVAILABLE"]
  FatalAuth["-32000 Auth required\n-> 抛 ACP_AUTH_REQUIRED (不回退 newSession)"]
  FatalOther["进程崩溃 / 超时 / 协议错误\n-> 抛对应致命错误 (不静默吞错)"]

  Start --> CheckResume
  CheckResume -- Yes --> CallResume
  CheckResume -- No --> CheckLoad
  CheckLoad -- Yes --> CallLoad
  CheckLoad -- No --> NoCap
  CallResume -- 成功 --> Ok
  CallLoad -- 成功 --> Ok
  CallResume -- 失败 --> ErrCheck
  CallLoad -- 失败 --> ErrCheck
  ErrCheck --> Recoverable
  ErrCheck --> FatalAuth
  ErrCheck --> FatalOther
```

**为什么必须区分可恢复与致命错误**：
- 只有 `ACP_RESUME_UNAVAILABLE` 允许 DSH `AcpSessionBinding` 自动回退 `newSession()` 并提示“CLI 上下文已重新开始”；
- 若失败原因是 `-32000 Authentication required` 或进程崩溃，回退 `newSession()` 只会再次失败或掩盖根因，因此必须直接向上抛错给用户看清原因。
- **`session/load` 回放抑制屏障**：在 `session/load` 请求在途期间，`Normalizer` 将所有收到的 `session/update` 通知静默丢弃（不推送到 `EventQueue`），同时若收到任何反向请求（理论上回放期不应有）直接拒绝。`session/load` 响应返回后关闭抑制标记，随后再接收新 `session/prompt` 的实时更新。

### 7.4 取消 (`session/cancel`)、Prompt 结算与竞态处理

1. **用户中止 (`options.signal.abort()`) 时序**：
   - `prompt()` 监听 `input.signal`；触发瞬间：
     1. 立刻标记 `activePrompt.cancelling = true`；
     2. 调用 `permissionGate.cancelAll(sessionId)`（将所有未决权限回复 `{ outcome: { outcome: 'cancelled' } }`）；
     3. 发送 JSON-RPC 通知 `session/cancel`（`{ sessionId }`）；
     4. 对外立即合成未闭环工具的 `tool-update(cancelled)`，并停止将后续迟到的 `text`/`thought`/`tool-start` 推入队列；
     5. 最多等待 **`cancelGraceMs`（默认 `3000ms`）** 让 `session/prompt` RPC 正常返回 `{ stopReason: 'cancelled' }`（从而复用该 CLI 进程继续下一轮，无需重启）；
     6. 若 `3000ms` 内 CLI 仍未结算 `session/prompt`，判定 CLI 取消失灵：调用 `close()` 强行回收进程，标记连接断开（下一轮自动重连），并确保 `prompt()` 迭代尽快以 `AbortError` 结束。
2. **单 prompt 互斥**：
   - 同一 `StdioAcpClient` 实例同时只允许 1 个活跃 `prompt()`；若前一个 prompt 仍在 `cancelGraceMs` 收尾中，新调用立刻抛 `ACP_PROMPT_BUSY`，严禁在同一会话并发发两个 `session/prompt`。
3. **结算后迟到通知**：
   - `session/prompt` 返回 `PromptResponse` 后，如果极短时间内再收到属于同一 `sessionId` 的游离 `session/update`（异步竞态），直接忽略并记 debug。

### 7.5 流控、背压与防死锁机制 (`event-queue.ts`)

| 保护项 | 默认上限 | 触发行为 |
|---|---|---|
| NDJSON 单行长度 | `8 MiB` | 中止解析，抛 `ACP_LINE_TOO_LARGE`，关闭进程 |
| `EventQueue` 最大元素数 | `512` 条 | 启动 `stdout.pause()` 施加操作系统管道背压；降至低水位 `128` 时 `stdout.resume()` |
| 连续 `text` / `thought` 合并 | 单合并块最大 `64 KiB` | 若队尾同类型且合并后 `<= 64 KiB`，就地合并减少队列占用 |
| `EventQueue` 总缓冲字节上限 | `4 MiB` | 若消费者持续不消费仍超上限，抛 `ACP_OUTPUT_OVERFLOW` 并取消 prompt |
| 控制面优先级 | `permission` / `tool-update` 优先通道 | 独立于数据面水位计数，**任何情况下都不被 `text`/`thought` 堆积阻塞** |
| `rawInput` 单次上限 | `16 KiB` | 截断 + `[truncated]` 标记 |
| `tool-update.text` 单次上限 | `64 KiB` | 截断 + `[truncated]` 标记 |
| `stderr` 诊断尾缓存 | 采集 `16 KiB` / 暴露 `4 KiB`（末 30 行） | 环形尾缓存 + 凭据脱敏 |

---

## 8. 目标 CLI 后端接入规范与能力矩阵

### 8.1 总览能力矩阵

> **验证口径说明**：`✅ 源码/文档` 表示已核验官方发布包源码或官方文档；`⏳ TBD` 表示尚未在本机拉起真实进程端到端跑通（将在 M1/M4 实机验证后回填版本号与结果）。

| 维度 | Codex CLI（主目标） | Antigravity / 反重力 CLI（主目标） | Claude Code（主目标） | Gemini CLI（扩展） | OpenCode（内置） | Hermes（本机可用扩展） |
|---|---|---|---|---|---|---|
| `backend.id` | `codex` | `antigravity` | `claude-code` | `gemini` | `opencode` | `hermes` |
| `presetId` | `acp-codex` | `acp-antigravity` | `acp-claude-code` | `acp-gemini` | `acp-opencode` | `acp-hermes` |
| 真实命令与参数 | `codex-acp`（`args: []`） | `agy`（`args: ["acp"]`） | `claude-agent-acp`（`args: []`） | `gemini`（`args: ["--experimental-acp"]`） | `opencode`（`args: ["acp"]`） | `hermes`（`args: ["acp"]`）或 `hermes-acp` |
| 来源/安装方式 | `npm i -g @agentclientprotocol/codex-acp`（v2.10.0） | 官方安装 Antigravity CLI（`agy >= 1.5.0`） | `npm i -g @agentclientprotocol/claude-agent-acp`（v0.110.0）或 GitHub 独立二进制 | `@google/gemini-cli` | OpenCode 2.x（官方脚本 / `npm i -g @opencode/cli`） | 已装于 `~/.local/bin/hermes-acp` |
| ACP 协议版本 | v1（及 v2，请求 `1` 得 `1`） | v1（`Antigravity ACP Server`） | v1（及 v2，请求 `1` 得 `1`） | v1 | v1 | v1 |
| `session/resume`（无回放） | ✅ 源码确认 (`sessionCapabilities.resume`) | ✅ 官方文档确认 | ✅ 源码确认 (`sessionCapabilities.resume`) | ⚠️ 待测（部分版本仅 `loadSession`） | ✅ 官方文档确认 | ⚠️ 待测 |
| `session/load` | ✅ 源码确认 (`loadSession: true`) | ✅ 官方文档确认 | ✅ 源码确认 (`loadSession: true`) | ✅ 文档确认 | ✅ 官方文档确认 | ⚠️ 待测 |
| `session/close` | ✅ 源码确认 | ✅ 官方文档确认 | ✅ 源码确认 | ⚠️ 待测 | ✅ 官方文档确认 | ⚠️ 待测 |
| `request_permission` | ✅ `allow_once` / `allow_always` / `reject_once` / `reject_always` | ✅ Allow / Deny + 本地 rules | ✅ `allow_once` / `allow_always` / `reject_once` | ✅ 文档确认 | ✅ `allow_once` / `allow_always` / `reject_once` | ⚠️ 待测 |
| 认证前提 | `codex login`（`~/.codex/auth.json`）或显式 `CODEX_API_KEY`/`OPENAI_API_KEY` | `agy` / `agy acp --login` 缓存凭据，或 `GEMINI_API_KEY` / GCP ADC | `claude auth login` 缓存凭据，或显式 `ANTHROPIC_API_KEY` / Bedrock / Vertex | `gemini` 登录或 `GEMINI_API_KEY` | `opencode auth login`（OpenCode 自己的凭据存储） | `hermes acp --setup` |
| 核验状态 | 源码确认；本机 `codex` 已装；**实机 smoke TBD** | 官方文档确认；本机未装 `agy`；**实机 smoke TBD** | 源码确认；本机未装；**实机 smoke TBD** | 文档参考；**TBD** | 已内置；官方文档确认；本机 PATH 未安装；**用户实测 TBD** | 本机已装；**smoke TBD** |

> OpenCode 已内置为 `acp-opencode` 后端；接入、默认配置与兼容性验证见 [OpenCode ACP 接入指南](opencode-acp-integration.md)。

---

### 8.2 Codex CLI 接入详解（`@agentclientprotocol/codex-acp`）

1. **为什么不是 `codex acp`**：
   - 本机实测 `/Users/gafai/.local/bin/codex`（`codex-cli 0.171.0-alpha.13`）的子命令列表不含 `acp`，其本地 IPC 服务是 `codex app-server`（Codex 专有协议）；
   - 官方 ACP 适配层是 **`@agentclientprotocol/codex-acp`**（原 `zed-industries/codex-acp`，现已迁至 `agentclientprotocol/codex-acp`，npm 最新稳定版 `2.10.0`），它以 stdio ACP Server 形式运行，内部启动并桥接 `codex app-server`。
2. **安装与可执行路径**：
   - 推荐全局安装固定二进制（**不推荐**在生产配置里直接写 `command: npx, args: ["-y", "@agentclientprotocol/codex-acp"]`，因为 `npx` 冷启动慢、依赖外网、且可能向 stdout 打印下载信息破坏 NDJSON 帧）：
     ```bash
     npm install -g @agentclientprotocol/codex-acp
     which codex-acp
     ```
   - 该包自带 `@openai/codex` 依赖；若希望复用用户本机已安装的 `codex`（如 `/Users/gafai/.local/bin/codex`），在 `config.env` 中设置 `CODEX_PATH: "/Users/gafai/.local/bin/codex"`。
3. **认证前提与失败提示**：
   - 本机已有 `~/.codex/auth.json`，因 `ctx.subprocess` 保留 `HOME`，`codex-acp` 默认直接复用 ChatGPT 登录态；
   - 若改用 API Key，需在 backend `config.env` 显式传入 `CODEX_API_KEY` 或 `OPENAI_API_KEY`（不可依赖父进程环境变量，原因见 §3.6）；
   - 建议在 `config.env` 设 `NO_BROWSER: "1"`，避免在无界面/后台进程里意外拉起浏览器登录窗口；
   - 遇 `-32000` 报错时提示：`请先在终端运行 codex login 完成登录，或在后端 env 中显式配置 CODEX_API_KEY / OPENAI_API_KEY`。
4. **权限与模式细节**：
   - `codex-acp` 支持 `INITIAL_AGENT_MODE`（`read-only`、`workspace-write`、`agent`、`agent-full-access` 等）；v1 **不覆盖用户默认安全策略**，尊重 `~/.codex/config.toml`，遇到需要审批的命令/文件修改/计划确认时由 `session/request_permission` 走 DSH approval；
   - `codex-acp` 已确认提供 `allow_once` 与 `reject_once` 选项，与 DSH `allowed-once`/`rejected` 一一对应。
5. **已知差异与实机验证重点（M1 TBD）**：
   - 实测 `CODEX_PATH` 指向本机 `0.171.0-alpha.13` 时与 `codex-acp@2.10.0` 的 `app-server` 协议兼容性（若 alpha 版不兼容，移除 `CODEX_PATH` 改用 `codex-acp` 自带 `@openai/codex`）；
   - 实测 `session/resume` 跨进程重启后是否完整恢复线程上下文；
   - 实测取消长命令时 `codex-acp` 是否正确终止子 shell 且在 3s 内返回 `stopReason: 'cancelled'`。

---

### 8.3 Antigravity / 反重力 CLI 接入详解（`agy acp`）

1. **启动命令与参数**：
   - 命令：`agy`（或 `which agy` 绝对路径，Desktop Profile 强烈建议绝对路径）；
   - 参数：`["acp"]`；
   - 可选安全/诊断参数：
     - `["acp", "--sandbox"]`：如需启用 Antigravity 自身终端沙箱；
     - `["acp", "--disable-telemetry"]`：按需关闭遥测；
     - `["acp", "--log-file", "/path/to/acp.log"]`：排障时重定向日志（默认写 `~/.gemini/antigravity-cli/log/acp-*.log`）；
   - **禁止默认配置** `--dangerously-skip-permissions`（会绕过 DSH approval 门控，违反 `dsh-acp-wiring.md` §8.2 & §13）。
   - v1 每条 DSH 会话已独立一个 `agy acp` 进程，因此无需加 `--process-per-session`（该参数用于单进程多会话场景）。
2. **认证前提与失败提示**：
   - 首次使用前需在终端运行一次交互式 `agy` 登录，或运行 `agy acp --login`（无浏览器/SSH 环境适用）；
   - 也支持在 backend `config.env` 显式配置 `GEMINI_API_KEY`，或使用 GCP ADC（`GOOGLE_CLOUD_PROJECT` + `GOOGLE_CLOUD_LOCATION`）；
   - 未登录时 `agy acp` 返回标准 JSON-RPC 错误码 **`-32000`**（`Authentication required`），并在 `initialize.authMethods` 中列出 `oauth-personal` / `oauth-business` / `gemini-api-key` / `agent-platform` / `terminal-login`；
   - 报错提示：`请先在终端运行 agy 或 agy acp --login 登录 Google 账号，或在后端 env 中配置 GEMINI_API_KEY`。
3. **会话、工具与权限能力**：
   - 官方文档明确支持 ACP v1、`session/load`、`session/resume`（无历史回放）、`session/list`、`session/close`；
   - 文件编辑以 `diff` 内容块回传，`ToolCallTracker` 会渲染为统一 diff 文本供 DSH 工具卡片展示；
   - 权限请求遵循用户 `~/.gemini/antigravity-cli/settings.json` 中已配规则，其余动作发 `session/request_permission`；
   - 取消（`session/cancel`）官方明确承诺结束打开的 tool calls 并放弃挂起的 permission requests。
4. **已知限制与实机验证重点（M4 TBD）**：
   - 本机目前安装了 `Antigravity.app` 与 `Antigravity IDE.app`，但 `PATH` 上尚无 `agy` CLI 可执行文件；实机 smoke 前需先安装 Antigravity CLI 并验证 `agy acp --help`；
   - 注意官方文档提到：`agy acp` 仅对特定白名单 IDE 暴露第三方模型，在自定义客户端（DSH）中暴露账户可用的 Gemini 模型集合（可通过 `configOptions` 查看，v2 再做 UI 选择器）；
   - 实测 `agy acp` 收到 `session/request_permission` 时具体的 `optionId`/`kind` 集合，确认包含 `allow_once` 与 `reject_once`。

---

### 8.4 Claude Code 接入详解（`@agentclientprotocol/claude-agent-acp`）

1. **启动命令与安装**：
   - 命令：`claude-agent-acp`（`args: []`）；
   - 安装方式二选一：
     - npm 全局安装：`npm install -g @agentclientprotocol/claude-agent-acp`（当前 `0.110.0`）；
     - GitHub Release 独立二进制（免 Node，内含 `claude-agent-acp` + 配套 `claude` CLI；**安全提示**：官方明确指出，使用配套 CLI 时 MCP 配置经 stdin 传递，若通过 `CLAUDE_CODE_EXECUTABLE` 指定外部 `claude`，MCP 的 env/headers 会暴露在命令行参数中——虽然 v1 不转发 MCP，仍优先推荐配套 CLI）。
2. **协议锁定**：
   - 在 `initialize` 中发送 `protocolVersion: 1` 即可自动协商到 ACP v1；也可在 `config.env` 中显式加 `CLAUDE_AGENT_ACP_PROTOCOL: "v1"` 双重保险。
3. **认证前提与失败提示**：
   - 复用本地 Claude Code 登录态（终端执行 `claude auth login`），或在 backend `config.env` 中显式配置 `ANTHROPIC_API_KEY`（或 Bedrock/Vertex 对应环境变量）；
   - 遇 `-32000` 报错提示：`请先在终端运行 claude auth login 完成认证，或在后端 env 中显式配置 ANTHROPIC_API_KEY`。
4. **能力细节与实机验证重点（M4 TBD）**：
   - 源码核验 `dist/v1/acp-agent.js` 证实支持 `loadSession: true`、`sessionCapabilities.resume: {}`、`sessionCapabilities.close: {}`、`sessionCapabilities.list: {}`；
   - 源码核验 `dist/permissions/options/shared.js` 与 `tools.js` 证实权限请求包含 `allow_once`（`Yes`）、`reject_once`（`No`）以及多个 `allow_always` 变体（例如精确 skill / 前缀命令 / 切换 auto 模式）；这也进一步验证了 §7.2 “严格只匹配 `allow_once`、绝不回退选 `allow_always`” 的必要性；
   - 实测 `claude-agent-acp` 的 `session/resume` 跨进程恢复与 `session/cancel` 响应速度。

---

### 8.5 修正后的 `cordis.patch.yml` 参考配置

直接替换 `dsh-acp-wiring.md` §5.3 / §11.3 中的占位 `args`，并建议在 `BackendConfig` 中增加两个可选 ACP 侧字段：`resumeStrategy` 与 `authHint`：

```yaml
- insert:
    - id: acp-bridge
      name: '@local/dsh-acp-bridge'
      config:
        registerPresets: true
        maxConcurrentSessions: 4
        backends:
          codex:
            enabled: true
            label: Codex CLI
            # 推荐填 `which codex-acp` 的绝对路径，避免 Desktop PATH 差异
            command: codex-acp
            args: []
            env:
              NO_BROWSER: '1'
              # 如需复用本机特定 codex 可执行文件可取消注释：
              # CODEX_PATH: /Users/gafai/.local/bin/codex
            icon: codex
            startupTimeoutMs: 20000
            promptTimeoutMs: 600000
            idleTimeoutMs: 600000
            resume: auto
            resumeStrategy: resume-or-load-drop-replay
            authHint: 'Run `codex login` in terminal, or set CODEX_API_KEY / OPENAI_API_KEY in backend env.'

          antigravity:
            enabled: true
            label: Antigravity
            # 安装 Antigravity CLI 后填 `which agy` 绝对路径；未安装时仍注册 preset，描述给出安装/登录命令
            command: agy
            args: ['acp']
            icon: antigravity
            startupTimeoutMs: 20000
            promptTimeoutMs: 600000
            idleTimeoutMs: 600000
            resume: auto
            resumeStrategy: resume-or-load-drop-replay
            authHint: 'Run `agy` or `agy acp --login` in terminal, or set GEMINI_API_KEY in backend env.'

          claude-code:
            enabled: true
            label: Claude Code
            command: claude-agent-acp
            args: []
            env:
              CLAUDE_AGENT_ACP_PROTOCOL: 'v1'
            icon: claude
            startupTimeoutMs: 20000
            promptTimeoutMs: 600000
            idleTimeoutMs: 600000
            resume: auto
            resumeStrategy: resume-or-load-drop-replay
            authHint: 'Run `claude auth login` (or `claude-agent-acp --cli auth login --claudeai`), or set ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN in backend env.'
```

> **探测降级友好**：按 `dsh-acp-wiring.md` §4.2，Host 启动时对每个 `enabled: true` 的 backend 执行 `resolveExecutable()`；未安装的 CLI（例如当前尚未安装 `agy` 或 `claude-agent-acp`）不会报错，仅记 warning 并跳过注册 preset，用户后续安装重启即可自动出现。

---

## 9. 超时预算、错误码与诊断规范

### 9.1 全链路超时预算表

| 阶段 | 配置项 / 常量 | 默认值 | 超时行为 |
|---|---|---|---|
| 可执行文件解析 | `resolveTimeoutMs` | `5_000 ms` | 抛 `ACP_BINARY_NOT_FOUND` |
| 启动 + `initialize` 握手 | `startupTimeoutMs` | `20_000 ms` | 执行 teardown 阶梯，抛 `ACP_START_TIMEOUT` |
| `session/new` / `session/resume` / `session/load` | `sessionSetupTimeoutMs` | `20_000 ms` | 抛 `ACP_SESSION_SETUP_TIMEOUT`（`load` 回放慢时可调大） |
| `session/prompt` 总时长 | `promptTimeoutMs` | `600_000 ms`（10 分钟） | 发送 `session/cancel` + 冲刷权限 → 若无响应则杀进程；抛 `ACP_TIMEOUT` |
| `session/cancel` 结算宽限 | `cancelGraceMs` | `3_000 ms` | 超时强杀进程，释放会话状态，防止僵尸连接 |
| `session/close` RPC 宽限 | `closeRpcGraceMs` | `1_500 ms` | 超时跳过，进入 `stdin.end()` |
| `stdin` EOF 自行退出宽限 | `eofExitGraceMs` | `1_500 ms` | 超时升级到 `handle.terminate()` |
| `terminate()` 退场总等待 | `terminateWaitMs` | `6_500 ms`（大于 `graceMs: 5000`） | 超时记 error 日志并释放引用 |
| 空闲进程自动回收 | `idleTimeoutMs` | `600_000 ms`（10 分钟） | 仅在无活跃 prompt 时执行 `close()`；保留 `acpSessionId` 供下轮 `resume` |

### 9.2 完整错误码映射表（扩展 `dsh-acp-wiring.md` §12）

| 错误码 (`AcpError.code`) | 触发源（线缆 / OS / 协议） | 可恢复性 / 建议动作 | 用户可见诊断模板（含脱敏 `stderrTail`） |
|---|---|---|---|
| `ACP_BINARY_NOT_FOUND` | `resolveExecutable` 失败 / `ENOENT` / `EACCES` | 不可自动重试；检查安装与绝对路径 | `找不到 <label> 可执行文件 (<command>)。请确认已安装或改为 which 的绝对路径。` |
| `ACP_INVALID_CWD` | `cwd` 非绝对路径 | 不可重试 | `无效的工作目录：<cwd>` |
| `ACP_START_TIMEOUT` | `initialize` 超过 `startupTimeoutMs` | 杀进程；下轮可重连 | `<label> 启动握手超时 (<ms>ms)。请检查 CLI 版本及 stderr 诊断。` |
| `ACP_INCOMPATIBLE_PROTOCOL` | `InitializeResponse.protocolVersion !== 1` | 关闭进程；提示升级 CLI/插件 | `<label> 返回不兼容的 ACP 协议版本 (<got>)，当前仅支持 v1。` |
| `ACP_AUTH_REQUIRED` | JSON-RPC `-32000`（`Authentication required`） | **不回退 newSession**；引导用户登录 | `<label> 需要认证：<authHint>（可用方式：<authMethods>）` |
| `ACP_RESUME_UNAVAILABLE` | 无 `resume`/`load` 能力，或返回 `-32002` / `-32601` / cwd 不匹配 | **允许 DSH 回退 `newSession()`** 并提示上下文重置 | `<label> 无法恢复旧会话 (<reason>)，将开启新的 CLI 上下文。` |
| `ACP_PROTOCOL_ERROR` | 非法 JSON（握手后或超杂散上限）、Zod 校验失败、`-32700`/`-32600`/`-32602` | 杀进程；下轮重连 | `<label> ACP 协议异常：<detail>（stderr 尾部：<tail>）` |
| `ACP_LINE_TOO_LARGE` | 单行 NDJSON `> 8 MiB` | 杀进程；保护 Host 内存 | `<label> 输出单条协议消息超过 8 MiB 上限，已中止连接。` |
| `ACP_OUTPUT_OVERFLOW` | `EventQueue` 缓冲超 `4 MiB` | 取消 prompt；必要时关进程 | `<label> 输出积压超过上限，已中止本轮。` |
| `ACP_PROCESS_EXITED` | 非预期退出（非零 exitCode / signal / stdout 提前 EOF） | 冲刷 pending 工具与权限；下轮可重启 | `<label> 进程意外退出 (code=<c>, signal=<s>)。stderr：<tail>` |
| `ACP_TIMEOUT` | `promptTimeoutMs` 到期 | 发 cancel + 必要时杀进程 | `<label> 本轮执行超时 (<ms>ms)。` |
| `ACP_PROMPT_BUSY` | 并发调用 `prompt()` | 拒绝并发请求 | `<label> 上一轮请求尚未结束，请等待或先取消。` |
| `ACP_REFUSAL` | `PromptResponse.stopReason === 'refusal'` | 正常结束本轮并展示拒绝卡片 | `<label> 拒绝继续处理该请求。` |
| `ACP_AGENT_ERROR` | JSON-RPC `-32603` 或其他服务端业务错误 | 结束本轮；连接可按状态决定保留或重建 | `<label> 返回错误 (<code>)：<message>` |
| `ACP_CLOSED` | 调用时连接已关闭或正在卸载 | 拒绝新请求 | `<label> 连接已关闭。` |

**诊断脱敏规则**：所有写入错误消息和日志的 `stderrTail()` 必须经过固定正则清洗（替换 `sk-[A-Za-z0-9_-]{16,}`、`AIza[A-Za-z0-9_-]{20,}`、`Bearer\s+\S+`、`(?i)(api[_-]?key|token|secret|password)\s*[:=]\s*\S+` 为 `[REDACTED]`），且绝不回显完整用户 prompt。

---

## 10. Fake ACP Server (`test/fake-acp.mjs`) 规格与测试剧本

`test/fake-acp.mjs` 是一个**零外部依赖的纯 Node.js ESM 脚本**（仅用 `node:readline` / `node:process`），通过 stdio 完整实现 ACP v1 服务端，作为 M0–M3 的确定性测试基座。

### 10.1 触发与配置方式

- 支持两种驱动方式，便于单元测试与 DSH 集成测试共用：
  1. **环境变量预设**：`FAKE_ACP_MODE=<scenario>`、`FAKE_ACP_CAPS=<json>`、`FAKE_ACP_STARTUP_DELAY_MS=<n>`、`FAKE_ACP_NOISE_LINES=<n>`；
  2. **Prompt 指令触发**（默认模式）：根据用户消息前缀（如 `/scenario tool-perm-allow`）决定当轮剧本，使得在同一条 DSH 会话内可以连续走完多轮不同测试场景！

### 10.2 必选 16 项测试剧本清单（T1–T16）

| 编号 | 剧本名 | 模拟线缆行为 | 验收断言 |
|---|---|---|---|
| T1 | `text-and-thought` | 流式发多片 `agent_thought_chunk` + `agent_message_chunk` + `PromptResponse(end_turn, usage)` | DSH 出现 reasoning 折叠区 + assistant 文本 + token usage；无多余错误 |
| T2 | `tool-single` | `tool_call(pending)` → `tool_call_update(in_progress)` → `tool_call_update(completed, text)` → 后续文本 → `end_turn` | `acp_tool` 成功完成，结果一致，后续文本正常续流 |
| T3 | `tool-immediate-done` | 单条 `tool_call` 直接带 `status: 'completed'` + `content` | `AcpClient` 补发 `tool-start` + `tool-update`，`acp_tool` 零阻塞命中早到缓存 |
| T4 | `tool-upsert-only` | 不发 `tool_call`，直接发 `tool_call_update(in_progress)` → `completed` | `ToolCallTracker` 自动合成 `tool-start` 并完成状态迁移 |
| T5 | `tool-multi-serial` | 连续发 2 个 `tool_call`（id1, id2），均完成后输出总结文本 | DSH 串行渲染两张工具卡片 + 总结文本；`concludeTurn` 不提前截断文本 |
| T6 | `tool-diff-and-large` | 返回 `diff` 块 + `128 KiB` 超大文本输出 + `32 KiB` `rawInput` | 输入截断至 `<= 16 KiB`，输出截断至 `<= 64 KiB`，合法 JSON 可 replay |
| T7 | `tool-failed-and-unclosed` | id1 报 `status: 'failed'`；id2 保持 `in_progress` 直到 `PromptResponse(end_turn)` | id1 显示工具错误卡片；id2 自动封口不挂起 |
| T8 | `perm-allow-reject` | `tool_call` 后发 `session/request_permission`（含 `allow_once`/`allow_always`/`reject_once`） | DSH 允许时线缆收到 `selected(allow_once)`；拒绝时收到 `selected(reject_once)` |
| T9 | `perm-only-allow-always` | 权限选项仅提供 `allow_always`（无 `allow_once`） | 即使 DSH 点允许，仍 fail-closed 回复 `cancelled`（不静默永久放行） |
| T10 | `perm-before-tool` | 先发 `session/request_permission`，通过后再发 `tool_call` | `PermissionGate` 正常透出并关联 `callId`，验证 DSH approval UI 兼容性 |
| T11 | `cancel-with-pending-perm` | 挂起权限请求且持续流式输出；客户端中止 | 服务端**先/同时**收到权限 `cancelled` outcome + `session/cancel` 通知，随后回 `stopReason: 'cancelled'`，进程复用存活 |
| T12 | `cancel-hang-kill` | 收到 `session/cancel` 后故意不回复 `PromptResponse` | 超过 `cancelGraceMs(3s)` 后进程被强杀，无孤儿进程，`prompt()` 按时退出 |
| T13 | `resume-and-load` | 模式 A：`session/resume` 成功；模式 B：`session/resume` 报 `-32002`；模式 C：仅 `loadSession: true` 并回放 5 条旧通知 | A 复用成功；B 产 `ACP_RESUME_UNAVAILABLE` 回退 `newSession`；C 回放通知被完全抑制不重复入库 |
| T14 | `auth-required` | `session/new` 返回 `-32000` (`Authentication required`) | 产 `ACP_AUTH_REQUIRED` 含可操作登录提示，不静默回退 |
| T15 | `crash-and-protocol-fault` | 子场景：启动超时 / 启动 2 行杂散噪声后正常 / 运行期吐坏 JSON / 9 MiB 超长行 / prompt 中途 `process.exit(137)` + stderr 含假 API key | 杂散启动行容忍成功；其余精准映射错误码，stderr 脱敏截断，pending 工具全部 reject |
| T16 | `unadvertised-rpc-and-flood` | 服务端违规发 `fs/read_text_file` 反向请求 + 快速灌入 2000 条小 `text` delta 同时夹带 `tool_call_update(completed)` | `fs/*` 立刻获 `-32601`；delta 自动合并；控制面 `tool-update` 零死锁到达 |

---

## 11. 分层验证与实机 CLI Smoke 剧本

### 11.1 Layer 1：纯单元测试（毫秒级，零子进程）

针对 `src/acp/` 纯逻辑模块，用 Vitest / Node test runner 覆盖：
- `ndjson.ts`：跨 chunk UTF-8 多字节字符、CRLF、空行、启动期杂散行容忍与越界拒断、8 MiB 行超限；
- `jsonrpc.ts`：并发请求 id 关联、单请求超时、未知反向 RPC 回 `-32601`、连接断开时清空 pending；
- `tool-tracker.ts`：T2–T7 全状态迁移、循环引用 `rawInput` 清理、16 KiB / 64 KiB 字节截断、prompt 结束兜底封口；
- `permission-gate.ts`：§7.2 全决策矩阵（含无 `allow_once`、无 `reject_*`、cancel 批量冲刷、重复响应幂等）；
- `event-queue.ts`：text/thought coalescing、水位线 pause/resume 回调、控制面优先出队、4 MiB 溢出中止；
- `errors.ts`：全部 JSON-RPC 错误码翻译 + stderr 密钥正则脱敏。

### 11.2 Layer 2：进程级契约测试（`StdioAcpClient` × `fake-acp.mjs`）

在真实 Node 子进程与真实管道上完整跑通 **T1–T16**，并附加两项强制系统级断言：
1. **无孤儿进程断言**：每个用例结束调用 `close()` 后，通过 PID 探活确认子进程已完全退出（`kill(pid, 0)` 报 `ESRCH`）；
2. **SDK Schema 一致性断言**：在测试中用 `devDependency` `@agentclientprotocol/sdk` 的 `schema.json` 校验客户端发出的所有出站 JSON-RPC 报文完全符合 ACP v1 规范。

### 11.3 Layer 3：DSH 集成测试与 `dsh-acp` 本地环回验证

1. **Fake Server × DSH Host 集成测试**（对齐 `dsh-acp-wiring.md` §14.2）：
   - 将 `AcpLlmAdapter` + `acp_tool` + `acp` projection + `AcpBridgeService` 接入测试用 DSH composition，后端指向 `test/fake-acp.mjs`；
   - 重点验证 `dsh-acp-wiring.md` §2.7 中标记的 4 项 ⚠️ 风险点（空 preset、`agent.model.select()` 生效、approval UI 是否依赖先有 `tool/call`、Session log 仅含标准事件且可 replay）。
2. **`@deepseek-ai/dsh-acp` 本地环回验证（零外部 CLI 依赖）**：
   - 使用 DSH 自带的 `dsh --profile acp` 作为真实 ACP v1 服务端跑一次 `StdioAcpClient` 协议握手、`session/new`、`session/resume`、`session/close` 闭环，验证我们的自研 NDJSON 客户端与标准 `@agentclientprotocol/sdk` 服务端 100% 互通；
   - 本机已有 `/Users/gafai/.local/bin/hermes-acp`，也可在装完 `codex-acp` 前作为第三方真实 ACP 进程做早期 `initialize` 兼容性探针。

### 11.4 Layer 4：实机 CLI Smoke 剧本（逐后端验收）

对每个真实后端（**Codex `codex-acp` → Antigravity `agy acp` → Claude Code `claude-agent-acp`**）执行以下 9 步验收脚本，并记录实测版本、耗时与 quirk 回填到 §8.1：

| 步骤 | 操作 | 通过标准 |
|---|---|---|
| S0 | 前置检查：`<cmd> --version` / 登录态检查 | 二进制可解析，无缺失依赖 |
| S1 | 独立探针：`node test/acp-smoke/probe.mjs <backend>` 跑 `initialize` | `protocolVersion === 1`，打印并归档 `agentInfo`、`agentCapabilities`、`authMethods` |
| S2 | DSH UI 创建对应 preset 会话，发纯文本 prompt（如“用一句话说明当前目录名”） | 侧边栏出现对应 CLI 图标；Chat 流式输出文本；Session log 仅标准事件；标题由本地 fallback 或后端 session_info_update 提供，未触发 CLI |
| S3 | 触发一次只读工具调用（如“列出当前目录文件”） | 出现 `acp_tool` 工具卡片，标题与输出可读，刷新页面 replay 完整 |
| S4 | 触发一次需审批动作（如写入临时测试文件 / 运行命令），分别测 **Allow** 与 **Reject** | DSH 审批 UI 弹出；Allow 走 `allow_once` 成功执行；Reject 走 `reject_once` 被阻断 |
| S5 | 发起长任务（如 `sleep 20` 或大仓库搜索），中途点 **Cancel** | 3 秒内 turn 结束为 aborted；进程不僵尸、不崩；下一轮仍可继续提问 |
| S6 | 重启 DSH Host（或等待 idle 回收后），打开同一会话追问上轮细节 | 触发 `session/resume` 成功恢复上下文（若该 CLI 不支持则明确提示上下文重置并新开） |
| S7 | Archive 该会话 → 检查 `ps` 确认 CLI 进程退出 → Unarchive 并继续 | Archive 立即关进程（无孤儿）；Unarchive 后 `acpSessionId` 仍在可继续 |
| S8 | 并排打开 Codex + Antigravity（或 Claude）+ 原生 DeepSeek 会话 | 侧边栏 trailing 图标清晰区分 3 类会话；running 态图标不消失；原生 DeepSeek 会话完全不受影响 |

---

## 12. 执行路线图与里程碑（对齐 DSH M0–M4）

与 [`docs/dsh-acp-wiring.md`](dsh-acp-wiring.md) §15 的 5 个里程碑严格同步，拆出 ACP 侧并行交付物与联合门禁：

```mermaid
flowchart LR
  M0["M0: 契约冻结 + 传输骨架 + Fake Server (2-3 天)"]
  M1["M1: Codex CLI 端到端文本与取消 (3-5 天)"]
  M2["M2: 工具追踪 + 权限门控 + 防死锁 (3-4 天)"]
  M3["M3: Resume/Load + Teardown + 容错压测 (3-4 天)"]
  M4["M4: Antigravity + Claude Code + 验收 (3-5 天)"]

  M0 --> M1 --> M2 --> M3 --> M4
```

| 里程碑 | ACP 侧核心交付 | 与 DSH 侧的联合退出门禁 | 预估 |
|---|---|---|---|
| **M0** | 1. 冻结 §3 契约修订（`respondPermission` 支持 `cancelled`、`AcpProcessSpawner`）；<br/>2. 实现 `ndjson.ts`、`jsonrpc.ts`、`transport.ts`、`dsh-spawner.ts`、`errors.ts`；<br/>3. 交付 `test/fake-acp.mjs`（先覆盖 T1, T11, T15）及 Layer 1 单测 | `StdioAcpClient` 跑通 `fake-acp.mjs` 基础文本流与取消；同步协助 DSH 侧验证 §2.7 的空 preset + `agent.model.select()` + 图标 projection | 2–3 天 |
| **M1** | 1. 完成 `StdioAcpClient` 主流程（`initialize`/`newSession`/`prompt`/`cancel`/`close`）与 `event-queue.ts`；<br/>2. 完成本地 `dsh-acp` 环回兼容性测试；<br/>3. 安装 `@agentclientprotocol/codex-acp` 并跑通 Codex 探针 S0–S2、S5 | 真实 Codex 会话在 DSH 中完成多轮纯文本对话与干净取消；确认本机 `CODEX_PATH` 兼容性并归档 `codex-acp` 真实 capability 快照 | 3–5 天 |
| **M2** | 1. 完成 `tool-tracker.ts`（含 upsert、diff 渲染、16K/64K 截断、终态封口）与 `permission-gate.ts`（fail-closed 矩阵）；<br/>2. 补齐 `fake-acp.mjs` 的 T2–T10, T16（含防背压死锁测试） | Codex 实机跑通 S3（工具卡片 + replay）与 S4（Allow/Reject 审批）；**实测验证开放问题 #6**（权限早于 `tool_call` 时 DSH approval UI 的表现并定案） | 3–4 天 |
| **M3** | 1. 完成 `session/resume` + `session/load` 回放抑制屏障；<br/>2. 完善 stdin-EOF-first 4 级 teardown 阶梯、idle 回收、stderr 脱敏与全套 `ACP_*` 错误码；<br/>3. 补齐 T12–T15 全部契约测试与无孤儿进程断言 | 跑通 S6（重启后 resume + `-32002` 回退）、S7（archive 关进程 / unarchive 续聊）、多会话并发上限与进程崩溃恢复 | 3–4 天 |
| **M4** | 1. 安装并实机验证 **Antigravity CLI (`agy acp`)** 与 **Claude Code (`claude-agent-acp`)**；<br/>2. 按实测结果更新 §8 能力矩阵、消除所有 TBD、固化 `cordis.patch.yml` 模板与中英文错误文案；<br/>3. 完成全量 S0–S8 验收矩阵 | 三个主后端（Codex / Antigravity / Claude Code）全部通过 S0–S8；原生 DeepSeek 会话零回归；插件卸载后零残留进程 | 3–5 天 |

---

## 13. 风险登记表与待确认事项 (TBD)

| 编号 | 风险 / TBD 项 | 影响 | 缓解措施与确认节点 |
|---|---|---|---|
| R1 | **`codex-acp@2.10.0` 与本机 `codex 0.171.0-alpha.13` 兼容不确定** | 若配置 `CODEX_PATH` 指向 alpha 版，可能出现 `app-server` 协议不匹配 | M1 优先用 `codex-acp` 自带的 `@openai/codex` 跑通基线，再单独测 `CODEX_PATH` |
| R2 | **本机尚未安装 `agy`（Antigravity CLI）与 `claude-agent-acp`** | M4 实机 smoke 依赖本机完成 CLI 安装与账号登录 | M0–M3 不受阻塞（以 `fake-acp.mjs` + `codex-acp` 推进）；M4 开始前安装并登录 `agy` 与 `claude-agent-acp` |
| R3 | **权限请求早于 `tool_call` 时 DSH approval UI 行为未验证** | 若 DSH UI 要求先有 `tool/call` 节点才渲染审批弹窗，T10 场景可能不弹窗 | M2 在 DSH 集成测试中用 `fake-acp.mjs` T10 实测；如依赖则由 DSH `AcpSessionBinding` 先发占位 `tool-call` |
| R4 | **后端 CLI 自己 detach 的孙进程无法被 `ctx.subprocess` 完全回收** | 极端情况下关闭会话后 CLI 启动的后台 daemon 仍存活 | 严格执行 `session/cancel` → `session/close` → `stdin` EOF 优雅退出阶梯，让 CLI 自己清理子任务，最后才 `terminate()` |
| R5 | **macOS Desktop GUI 进程 PATH 缺失用户 shell 路径** | 配置裸命令 `codex-acp` / `agy` 时 `resolveExecutable` 找不到 | 文档与 `cordis.patch.yml` 模板推荐写绝对路径（`which <cmd>`），并支持在 `config.env.PATH` 中补充目录 |
| R6 | **Windows 平台（`.cmd` shim / `SIGTERM` 语义）** | npm 全局安装在 Windows 上生成 `.cmd` 包装器，信号传播弱 | 标记为 v1.1 TBD；实现层保留 CRLF 兼容与 stdin-EOF-first 退出（Windows 下关闭 stdin 比发信号更可靠） |
| R7 | **v2 扩展预留（模型/思考深度切换、图片输入、Steering、Plan 面板、ACP v2）** | 避免 v1 设计把未来路堵死 | `AcpSessionInfo.configOptions` 与 `AcpEvent(plan)` 已在边界预留；`client.ts` 将协议版本号抽成常量以便未来引入 `v2/` 翻译层 |

---

## 附录 A：ACP v1 线缆报文完整示例（Wire Trace）

以下展示一轮包含“握手 → 建会话 → 思考 + 文本 → 工具调用 + 权限审批 → 完成 → 优雅关闭”的标准 NDJSON 报文（每条实际传输为单行 JSON + `\n`）：

```json
// 1. Client -> Agent: initialize
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"auth":{"terminal":false}},"clientInfo":{"name":"dsh-acp-bridge","title":"DeepSeek Harness ACP Bridge","version":"0.1.0"}}}

// 2. Agent -> Client: initialize response
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"@agentclientprotocol/codex-acp","title":"Codex","version":"2.10.0"},"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{},"close":{},"list":{}}},"authMethods":[]}}

// 3. Client -> Agent: session/new (注意 mcpServers: [] 必填)
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/Users/gafai/project","mcpServers":[]}}

// 4. Agent -> Client: session/new response
{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess_01JXYZ"}}

// 5. Client -> Agent: session/prompt
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"sess_01JXYZ","prompt":[{"type":"text","text":"Check git status"}]}}

// 6. Agent -> Client: session/update (thought + text + tool_call)
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess_01JXYZ","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"I will run git status."}}}}
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess_01JXYZ","update":{"sessionUpdate":"tool_call","toolCallId":"call_1","title":"Run git status","kind":"execute","status":"pending","rawInput":{"command":"git status"}}}}

// 7. Agent -> Client (反向请求): session/request_permission
{"jsonrpc":"2.0","id":"perm_1","method":"session/request_permission","params":{"sessionId":"sess_01JXYZ","toolCall":{"toolCallId":"call_1","title":"Run git status"},"options":[{"optionId":"allow_1","name":"Allow once","kind":"allow_once"},{"optionId":"reject_1","name":"Reject","kind":"reject_once"}]}}

// 8. Client -> Agent (审批通过响应)
{"jsonrpc":"2.0","id":"perm_1","result":{"outcome":{"outcome":"selected","optionId":"allow_1"}}}

// 9. Agent -> Client: tool_call_update (完成) + agent_message_chunk + PromptResponse
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess_01JXYZ","update":{"sessionUpdate":"tool_call_update","toolCallId":"call_1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"On branch main\nnothing to commit"}}]}}}
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess_01JXYZ","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Working tree is clean on branch main."}}}}
{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","usage":{"inputTokens":120,"outputTokens":28,"totalTokens":148}}}

// 10. 关闭阶段 Client -> Agent: session/close (best-effort) 后关闭 stdin EOF
{"jsonrpc":"2.0","id":4,"method":"session/close","params":{"sessionId":"sess_01JXYZ"}}
```

---

## 附录 B：参考依据（已核验源码与官方文档）

| 主题 | 核验来源 | 版本 / 位置 |
|---|---|---|
| DSH 侧接线设计 | 本仓库 `docs/dsh-acp-wiring.md` | 目标 DSH `0.2.2-rc.5` |
| DSH 子进程抽象与环境清洗 | `@deepseek-ai/dsh-subprocess` (`README.md`, `lib/types/*.d.ts`, `lib/index.js`) | 本机 `~/.dsh/profiles/node_modules/@deepseek-ai/dsh-subprocess` |
| DSH ACP 服务端（反向参考） | `@deepseek-ai/dsh-acp` (`README.md`, `package.json`, `lib/types/index.d.ts`) | `0.1.5-rc.1` |
| ACP v1 JSON Schema | `@agentclientprotocol/sdk` (`schema/schema.json`) | 本机安装 `1.4.0`（同步对比 npm `2.9.1`） |
| Codex ACP 适配器 | `@agentclientprotocol/codex-acp` (`README.md`, `dist/index.js`) + 本机 `codex --help` | `codex-acp@2.10.0` / 本机 `codex-cli 0.171.0-alpha.13` |
| Antigravity CLI ACP | Google Antigravity 官方文档 `docs/cli/acp.md` 与 `docs/ide/extensions/acp.md` | `https://antigravity.google/docs/cli/acp` |
| Claude Code ACP 适配器 | `@agentclientprotocol/claude-agent-acp` (`README.md`, `dist/v1/acp-agent.js`, `dist/permissions/options/*`) | `0.110.0` |
| ACP 官方规范站点 | Agent Client Protocol Specification | `https://agentclientprotocol.com` |
