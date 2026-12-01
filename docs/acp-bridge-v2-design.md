# ACP Bridge 架构演进、安装与体验交互优化设计文档

> **文档状态**：草案（待需求确认后分阶段实施）  
> **适用基线**：`@local/dsh-acp-bridge` `0.1.0` · DeepSeek Harness `0.2.2-rc.5` · ACP v1 · Node.js `>=22`  
> **关联文档**：[DSH 侧接线设计](dsh-acp-wiring.md) · [ACP 协议执行计划](acp-execution-plan.md) · [会话交互计划](acp-interaction-execution-plan.md) · [新会话加载与工具样式计划](acp-composer-loading-optimization-plan.md) · [OpenCode 接入指南](opencode-acp-integration.md)

---

## 0. TL;DR 与核心目标

当前 `dsh-acp-adapter` 已完成核心链路闭环（203/203 单测与契约测试通过、52/52 隔离 DSH 集成检查通过，内置 Codex / Claude Code / Antigravity / OpenCode 四个后端），验证了「`LlmAdapter` + 镜像 `acp_tool` + `acp` projection + 自研零 SDK ACP v1 客户端」总体路线的正确性。

但在真实安装部署、日常高频使用、多后端持续扩展以及面向 DSH 后续版本演进时，当前实现暴露出四类核心瓶颈。本设计文档围绕这四个维度制定系统化的演进方案：

1. **插件安装与配置零摩擦**：打通「源码开发 `link:`」与「离线 `.tgz` Bundle 分发」两条链路；解决 Desktop GUI 进程窄 `PATH` 导致的找不到 CLI 问题；将配置模型从「整体替换陷阱」改为「内置继承 + 局部覆盖」，并补齐 Schemastery 双语配置元数据与一键安装/自检工具。
2. **使用体验与交互深度打磨**：
   - **按 ACP `kind` 复用 DSH 原生工具调用样式**（终端、Diff、读文件、搜索、网页、问答、通用行），替代当前所有普通工具都被压平到单一通用样式的现状，并支持并发工具调用与执行中状态反馈；
   - **新会话目录与能力持久化缓存**，消除冷启动反复等待 6–9 秒的卡顿；
   - **可操作的会话内状态引导**（缺失 CLI / 未登录 / 会话暂停 / 上下文重置提示条与会话头状态胶囊）；
   - **可读化的权限审批、本地化且可纠错的结构化提问、补齐运维与诊断斜杠命令**。
3. **ACP → DSH 转接层工程化重构**：拆分超长核心类（`src/acp/client.ts` 1036 行、`src/bindings.ts` 902 行），建立显式双状态机与代次守卫；抽离 `BackendDescriptor` + `BackendDialect` 扩展 SPI（新增一个内置后端从改动 19 个文件收敛到 2–3 个文件）；抽离 Host/Client 共享纯逻辑层消除漂移。
4. **前向/后向兼容性与安全防线**：将所有依赖 DSH 宿主内部行为的接缝收拢至独立的 `HostCompat` 隔离层并配备能力探测 + ErrorBoundary 安全降级；保持对既有 `cordis.patch.yml`、旧版 `acp_bridge` 存储和历史 Session JSONL 的 100% 向后兼容；零妥协保留全部既有安全红线。

```mermaid
flowchart TB
  subgraph Install["安装与分发层"]
    Setup["scripts/setup.mjs\n(build / link / pack / doctor)"]
    Pkg["package.json + cordis.patch.yml\n(prepack / 离线 tgz / 轻量默认配置)"]
  end

  subgraph Registry["后端注册与扩展 SPI (src/backends/)"]
    Desc["BackendDescriptor\n(单一事实源: 命令/图标/提示/超时)"]
    Dialect["BackendDialect SPI\n(方言探测 / 工具归一化 / 问答折叠 / 错误分类)"]
    Resolver["ExecutableResolver\n(多级 PATH & App 路径探测 + 指纹缓存)"]
  end

  subgraph AcpCore["ACP 协议核心 (src/acp/)"]
    Transport["AcpTransport + NdjsonFramer + JsonRpcPeer"]
    SessionClient["AcpSessionClient + PromptRunner + OptionManager"]
    Tracker["ToolCallTracker (结构化 kind/diff/locations)\n+ PermissionGate + AcpNormalizer"]
  end

  subgraph DshBridge["DSH 宿主转接层 (src/bridge/)"]
    FSM["SessionBindingFSM\n(ConnectionFSM + TurnFSM + 代次守卫)"]
    Adapter["AcpLlmAdapter + StreamTranslator (批处理)"]
    ToolBridge["acp_tool (isConcurrencySafe + 富 presentCall/Result)"]
    Interaction["PermissionBridge + QuestionBridge + SteeringController"]
    Remote["Typert Remote v2 + 持久化 Catalog/Capability 缓存"]
  end

  subgraph Shared["Host / Client 共享纯逻辑 (src/shared/)"]
    Contract["BridgeContract + ErrorCatalog + QuestionModel + ToolPresentation"]
  end

  subgraph ClientUI["DSH 客户端 UI (src/client/)"]
    Compat["HostCompat 适配层 + ErrorBoundary"]
    ToolRouter["Kind → DSH 原生 ToolView 路由器"]
    SessionUI["Composer 接管 + Input Dock 引导条 + Header 状态胶囊 + 侧边栏图标"]
  end

  Install --> Registry
  Registry --> AcpCore
  AcpCore --> DshBridge
  DshBridge <--> Shared
  Shared <--> ClientUI
  Compat --> ToolRouter
  Compat --> SessionUI
```

---

## 1. 现状审计：源码级痛点清单

通过对仓库全部源码（Host / ACP / Client / Config / Locale / Tests）与 DSH `0.2.2-rc.5` 类型契约的逐项审查，梳理出现有实现的核心缺口：

| 维度 | 现状问题 | 代码位置 | 影响 |
|---|---|---|---|
| **安装与构建** | `index.js`/`client.js` 被 `.gitignore` 忽略且无 `prepare`/`prepack` 与安装引导脚本；`git clone` 后直接 `dsh plugin add` 无法直接使用 | `package.json`、`README.md` | 首次安装易踩坑，难以打包分发给其他用户 |
| **Desktop PATH** | 仅调用 `ctx.subprocess.resolveExecutable`，未覆盖 macOS/Linux GUI 启动后的窄 `PATH`（Homebrew、`~/.local/bin`、nvm/volta/pnpm、`OpenCode.app` 内置二进制） | `src/presets.ts`、`src/acp/transport.ts` | 终端装好 CLI 后 Desktop 仍报 `not found on PATH` |
| **配置覆盖陷阱** | `cordis.patch.yml` 写入完整 4 个后端；Cordis 对 `config` 是整体替换而非深度合并，用户只改一个后端路径会丢失其余全部内置后端；且 `Config` 缺少 Schemastery 描述元数据 | `cordis.patch.yml`、`src/config.ts` | 改配置心智负担极高，Settings UI 无中文/英文说明 |
| **工具样式单一** | `acp_tool.presentCall` 硬编码 `kind: 'other'`，`presentResult` 忽略 `result.meta`；Client `tool-card.ts` 仅硬编码借用 `get_goal` 与 `ask_user_question`，且 `tool-tracker.ts` 丢弃了 `locations` 并把 `diff` 拍扁为纯文本 | `src/tools.ts`、`src/acp/tool-tracker.ts`、`src/client/tool-card.ts` | Shell 命令、文件 Diff、代码读取、搜索等全部挤在普通通用行里，丧失原生可读性 |
| **并发与实时性** | `acp_tool` 未声明 `isConcurrencySafe`；`consume()` 每遇到一个 `tool-start` 立即结束 step；`bindings.ts` 丢弃 `in_progress` 工具更新与 `plan` 更新 | `src/tools.ts`、`src/bindings.ts` | 并行工具被迫串行化多轮 step；长耗时工具执行期间无实时进度 |
| **首屏与错误 UX** | Catalog 缓存仅驻内存且 TTL 仅 30 秒，重启或闲置后需重走 6–9 秒冷启动；`ComposerSettings.problem` 丢弃 `authHint` 和具体错误文案，非认证错误全合并成一句泛化提示；暂停/上下文重置/CLI 缺失均无醒目引导和操作按钮 | `src/composer.ts`、`src/client/composer.ts`、`src/bindings.ts` | 新会话等待久、失败不知如何修复、上下文重置静默发生 |
| **提问与审批细节** | `questions.ts` 硬编码双语拼接文案（如 `'Yes · 是'`）且校验失败静默转 `decline`；审批 `displayReason` 直接展示原始 JSON 字符串，`allow_always` 降级无 UI 说明 | `src/questions.ts`、`src/bindings.ts`、`src/acp/permission-gate.ts` | 交互生硬，用户填错格式被静默拒答，审批弹窗可读性差 |
| **扩展性瓶颈** | 厂商方言散落在 5+ 核心文件（`client.ts` 硬编码 Codex 2.12、`question-fields.ts` 巨型 if/else、`bindings.ts` 对全部后端强制取消后 250ms 回收、`composer.ts` 硬编码代理告警过滤）；新增 OpenCode（commit `38b38e1`）共改动 **19 个文件** | `src/acp/client.ts`、`src/acp/question-fields.ts`、`src/bindings.ts`、`src/acp/presets.ts`、`locale/*.json` | 每接入新后端成本高、极易漏改（例如 `locale/*.json` 描述仍漏写 OpenCode） |
| **工程化与宿主耦合** | `client.ts`（1036 行）与 `bindings.ts`（902 行）职责过重、状态由 10+ 布尔字段隐式组合；Host/Client 重复解析问答 schema；Client 直接 monkey-patch `projections.faceOf`、`modelDirectories.directoryFor`、`get_goal` 且无集中隔离和错误边界 | `src/acp/client.ts`、`src/bindings.ts`、`src/client/composer.ts`、`src/client/tool-card.ts` | 维护成本高，DSH 升级时存在局部崩溃风险 |

---

## 2. 插件安装、分发与配置体验优化

### 2.1 双模式分发与一键安装工具

区分「开发者源码模式」与「终端用户分发模式」，避免因缺少构建产物导致安装失败：

1. **`package.json` 生命周期补齐**：
   - 增加 `prepack`：自动执行 `pnpm run typecheck && pnpm run build`，确保任何 `npm pack` / `pnpm pack` 产出的 `.tgz` 天然包含最新的 `index.js`、`client.js`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`docs/DETAIL.md`。
   - 增加 `verify:bundle`：打包前校验产物纯净度（零 `@agentclientprotocol/sdk`、零内置 React、仅保留 `@deepseek-ai/*` 与 `node:*` 外部依赖）。
   - `files` 清单保持精确，不把源码、测试和临时文件打入分发包。

2. **提供零依赖安装与诊断脚本 `scripts/setup.mjs`**：
   通过 `node scripts/setup.mjs <command>`（同时在 `package.json` 暴露 `pnpm run setup` / `pnpm run doctor`）提供完整自助流程：
   - `setup install [--profile <name>] [--mode link|pack]`:
     1. 校验 Node 版本（`>=22`）与包管理器可用性；
     2. 自动执行构建并校验 `index.js` / `client.js` 存在且与源码同步；
     3. 扫描本机所有内置后端 CLI 的实际路径与版本，输出直观表格（✅ 已就绪 / ⚠️ 已找到但可能未登录 / ❌ 未安装 + 安装命令）；
     4. 调用官方 `dsh plugin --profile <name> add <dir|tgz>` 完成安装（遵守不手改 profile `package.json` 的原则）；
     5. 若检测到 Desktop 窄 `PATH` 下需要路径提示，输出最小化可粘贴配置片段（不再要求复制全部后端）。
   - `setup doctor [--backend <id>] [--json]`：离线体检工具，检查构建产物时效、CLI 可执行性、非破坏性 `--version` / `initialize` 探活、已安装 DSH 版本兼容性。
   - `setup pack [--out <dir>]`：产出可直接发给他人通过 DSH 插件管理器本地安装的 `.tgz` 包与校验摘要。

### 2.2 Desktop 窄 PATH 自动发现：`ExecutableResolver`

将可执行文件解析从简单透传 `ctx.subprocess.resolveExecutable` 升级为独立的四级解析器（`src/backends/executable-resolver.ts`）：

| 优先级 | 解析策略 | 说明与安全约束 |
|---|---|---|
| **L1** | 用户显式绝对路径 | `config.backends[id].command` 为绝对路径时直接走 `subprocess.resolveExecutable` 校验，尊重用户覆写 |
| **L2** | 宿主默认环境 `PATH` | 直接调用 `ctx.subprocess.resolveExecutable(command, env, signal)`，兼容终端启动与已配置好 `PATH` 的环境 |
| **L3** | 平台与后端已知路径探测 | 当 L2 失败且 `command` 为裸名时，按平台有序探测常见安全目录（macOS: `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/Library/pnpm`、`~/.volta/bin`、`~/.asdf/shims`、`~/.mise/shims`、`~/.nvm/versions/node/<latest>/bin`、`~/.fnm/...`、`~/.npm-global/bin`；Linux: `/usr/local/bin`、`~/.local/bin`、`~/.npm-global/bin`、`~/.cargo/bin` 等；Windows: `%APPDATA%\npm`、`%LOCALAPPDATA%\pnpm` 等）以及后端声明的专属候选路径（例如 `opencode` 自动探测 `/Applications/OpenCode.app/Contents/Resources/opencode-cli` 与 `~/.opencode/bin/opencode`） |
| **L4** | 可选登录 Shell `PATH` 一次性探测（受配置控制） | 当 L3 仍未找到且开启 `shellPathProbe` 时，通过 `ctx.subprocess.terminalEnvironment()` 获取默认 shell，以短超时（2s）、非交互方式读取登录 `PATH` 并缓存，再对解析出的绝对路径用 `resolveExecutable` 验证。**绝不通过 shell 执行任何业务命令** |

**缓存与自愈机制**：
- 成功解析的结果按 `[backendId, command]` 缓存 `{ resolvedPath, source: 'explicit' | 'host-path' | 'well-known' | 'shell-path', mtimeMs, size, probedAt }`；
- 当 `spawn` 发生 `ENOENT` 时自动清空对应缓存并重走一次 L1–L4 解析；
- 支持通过 `/acp-doctor --refresh` 或 UI「重新检测」按钮在不重启 DSH 的前提下即时刷新解析状态（并更新可用状态，解决「先装插件、后装 CLI 必须重启 DSH」的痛点）。

### 2.3 配置模型升级：内置继承 + 局部覆盖 + Settings UI 友好化

#### 解决「整体覆盖陷阱」

引入 `includeBuiltins` 与基于内置模板的局部合并策略，并在 `resolveConfig()` 中落地：

```ts
export interface BridgeConfig {
  /** 是否自动合并内置后端默认定义（默认 true）。开启后 backends 仅需填写要覆盖或新增的项。 */
  includeBuiltins?: boolean
  /** 覆盖内置后端部分字段，或声明新的自定义 ACP 后端。 */
  backends?: Record<string, PartialBackendConfig>
  /** 是否为启用的后端注册 Agent Preset（默认 true）。 */
  registerPresets?: boolean
  /** 侧边栏图标位置：leading（空闲时左侧）/ trailing（右侧）/ auto（默认由配置确认）。 */
  sidebarIconPlacement?: 'leading' | 'trailing' | 'auto'
  /** 是否允许在常见目录未命中时，通过一次短超时登录 shell 读取 PATH（默认策略待确认）。 */
  shellPathProbe?: boolean
  /** 同时存活的 CLI 进程上限（默认 4）。 */
  maxConcurrentSessions?: number
  /** 持久化目录缓存 TTL（毫秒，默认 24 小时；0 表示禁用持久化缓存）。 */
  catalogCacheTtlMs?: number
  /** 详细协议与生命周期日志（默认 false）。 */
  debug?: boolean
}
```

**合并语义与向后兼容性**：
- 当 `includeBuiltins !== false`（默认 `true`）时：
  1. 以 `BUILTIN_BACKENDS` 全部内置后端作为基线；
  2. 对用户 `config.backends` 中与内置同 ID 的条目执行**字段级浅合并**（`env` 执行键值合并，支持将某 key 设为空或覆盖；`command` 可省略以沿用内置默认值；设置 `enabled: false` 即可干净禁用单个内置后端）；
  3. 用户 `config.backends` 中的非内置 ID 作为自定义后端追加（此时 `command` 必填）。
- 当 `includeBuiltins === false` 时：保持纯显式模式，仅启用 `config.backends` 中列出的后端（完全兼容希望只保留特定自定义后端的高级用户）。
- **既有用户配置兼容**：老用户若已在 `cordis.patch.yml` 写了完整的 4 个后端配置，所有显式字段优先级均高于内置基线，最终解析结果 100% 一致，无任何破坏性变更。
- **内置 `cordis.patch.yml` 瘦身**：本仓库自带的 `cordis.patch.yml` 不再与 `src/backends/builtins/` 重复维护 70 行冗余 YAML，只需声明顶层开关与少量注释示例，彻底杜绝「代码默认值与 `cordis.patch.yml` 分叉」问题。

#### Settings UI Schema 注解化与本地化同步

- 在 `src/config.ts` 的 Schemastery `Config` 中为每个配置项添加双语 `.description({ en, zh })`、合理默认值、枚举约束，以及将高级超时参数归组折叠（`.collapse()`），使 DSH「设置 → 插件 → ACP Bridge」表单开箱可读。
- 同步修复 `locale/en.json` 和 `locale/zh.json` 的描述文案，改为涵盖全部内置及自定义 ACP CLI，后续新增内置后端不再写死在描述句子里。

---

## 3. 实际使用体验与交互优化设计

### 3.1 按 ACP `kind` 复用 DSH 原生工具调用样式（重点设计）

这是日常使用中视觉与信息密度提升最显著的改造。当前 DSH `0.2.2-rc.5` 在协议层（`@deepseek-ai/dsh-tools/presentation`）和 UI 层（`tool.call.toolview`）都已经为不同工具类型提供了丰富的原生卡片体系：

- **Host 展示契约（已核验 `dsh-tools/lib/types/presentation.d.ts`）**：
  - `ToolCallKind`：`'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'other'`（与 ACP v1 `ToolKind` 高度同构！）
  - `ToolCallView`：`GenericCallView`（带 `kind` 与 `locations?: FileLocation[]`）、`TerminalCallView`（`card: 'terminal'`）、`DiffCallView`（`card: 'diff'`）
  - `ToolResultView`：`GenericResultView`、`TerminalResultView`、`DiffResultView`、`SearchResultView`（`matches` / `paths`）、`ReadResultView`、`WebResultView`（`search` / `fetch`）
- **Client 原生工具视图槽位（`tool.call.toolview`）**：宿主各原生工具（如终端、编辑、读文件、搜索、网页、提问、通用详情等）均注册在该 keyed slot 下。

#### 端到端数据链路

```mermaid
flowchart LR
  ACP["ACP tool_call / tool_call_update\n(kind, title, rawInput, locations, content[diff/text/terminal], rawOutput)"]
  Tracker["ToolCallTracker + Dialect.normalizeToolCall\n提取有界结构化 AcpToolDetails"]
  Tool["acp_tool\n• output.presentationMeta → tool/result.meta.acp\n• presentCall() → ToolCallView\n• presentResult() → ToolResultView"]
  Log["DSH Session Log\n(标准 tool/call + tool/result, 100% 可回放)"]
  Client["Client tool.call.toolview (key: acp_tool)\nKindRouter → NativeToolViewAdapter\n→ 对应 DSH 原生样式 (带 ErrorBoundary 降级)"]

  ACP --> Tracker --> Tool --> Log --> Client
```

#### 第一层：结构化工具元数据提取（`AcpToolDetails` v2）

扩展 `src/acp/types.ts` 中的 `AcpToolDetails`（全部新增字段均为可选，严格受字节预算约束，100% 向后兼容旧日志）：

```ts
export type NormalizedAcpToolKind =
  | 'execute'
  | 'edit'
  | 'delete'
  | 'move'
  | 'read'
  | 'search'
  | 'fetch'
  | 'question'
  | 'think'
  | 'switch_mode'
  | 'other'

export interface AcpToolFileDiff {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

export interface AcpToolLocation {
  readonly path: string
  readonly line?: number
}

export interface AcpToolDetails {
  readonly title: string
  readonly kind?: NormalizedAcpToolKind | string
  readonly rawInput?: string
  /** 从 ACP locations 或 rawInput 提取的关联文件位置（最多 16 条） */
  readonly locations?: readonly AcpToolLocation[]
  /** 从 ACP content[type='diff'] 提取的结构化 diff（总预算 <= 48 KiB，最多 8 文件） */
  readonly diffs?: readonly AcpToolFileDiff[]
  /** execute 类工具提取的命令元数据 */
  readonly terminal?: {
    readonly command?: string
    readonly cwd?: string
    readonly exitCode?: number
    readonly signal?: string
  }
  /** read 类工具提取的读取元数据 */
  readonly read?: {
    readonly path?: string
    readonly offset?: number
    readonly limit?: number
    readonly lang?: string
  }
  /** search 类工具提取的检索元数据 */
  readonly search?: {
    readonly shape: 'matches' | 'paths'
    readonly pattern?: string
    readonly path?: string
    readonly paths?: readonly string[]
    readonly truncated?: boolean
    readonly total?: number
  }
  /** fetch 类工具提取的网页检索/抓取元数据 */
  readonly web?: {
    readonly mode: 'fetch' | 'search'
    readonly url?: string
    readonly query?: string
    readonly statusCode?: number
  }
}
```

**Kind 归一化与补全规则**：
1. 优先信任 ACP 线缆声明的标准 `kind`（`read | edit | delete | move | search | execute | fetch | think | switch_mode | question`）；
2. 若后端省略 `kind` 或统一填 `other`（部分 CLI 早期版本常见现象），依次交由 `BackendDialect.normalizeToolCall()` 与通用规则按 `title` / `name` / `rawInput` 结构（如含 `command`/`cmd`、含 `diff` content、含 `file_path`+`old_string`、含 `pattern`/`glob`、含 `url`）推断规范 `kind`；无法确信时回落 `other`，绝不误判。
3. 保留模型侧 `render()` 的可读文本输出，同时将 `AcpToolDetails` 通过 `output.presentationMeta` 写入 `tool/result.meta.acp`，确保实时流与重开会话的历史回放读取到完全一致的结构化视图数据。

#### 第二层：ACP `kind` × DSH 原生工具样式映射矩阵

在 Host `presentCall`/`presentResult` 与 Client `tool.call.toolview` 两处建立统一映射：

| ACP `kind` | Host `presentCall` / `presentResult` | Client 优先委托的 DSH 原生 ToolView（运行时探测） | 适配所需最小字段（`canAdapt` 守卫） | 不满足条件或宿主缺失时的降级路径 |
|---|---|---|---|---|
| **`execute`** | `TerminalCallView` / `TerminalResultView` | 终端命令视图（如 `bash`） | `terminal.command`（或可读命令标题）非空 | → 原生通用详情行（`kind: 'execute'`）→ 兼容折叠卡 |
| **`edit`** | `DiffCallView` / `DiffResultView`（有 diff 时）或 `GenericCallView(kind='edit')` | 文件编辑 / Diff 视图（如 `edit` / `write`） | 存在结构化 `diffs`（含 `path`+`newText`）或 `old_string`/`new_string` | → 原生通用详情行（展示 unified diff 文本）→ 兼容折叠卡 |
| **`delete` / `move`** | `DiffCallView`（若含 diff）或 `GenericCallView(kind='delete'\|'move', locations)` | 文件变更 / 通用详情视图 | `locations` 或 `diffs` | → 原生通用详情行 → 兼容折叠卡 |
| **`read`** | `GenericCallView(kind='read', locations)` / `ReadResultView`（当输出可解析行号时） | 文件读取视图（如 `read`） | `read.path` 或 `locations[0].path` 非空 | → 原生通用详情行 → 兼容折叠卡 |
| **`search`** | `GenericCallView(kind='search')` / `SearchResultView`（当可提取 matches 或 paths 时） | 内容/路径搜索视图（如 `grep` / `glob`） | `search.pattern` 或 `search.paths` 有效 | → 原生通用详情行 → 兼容折叠卡 |
| **`fetch`** | `GenericCallView(kind='fetch')` / `WebResultView`（若含 URL/sources） | 网页抓取 / 搜索视图（如 `web_fetch` / `web_search`） | `web.url` 或 `web.query` 非空 | → 原生通用详情行 → 兼容折叠卡 |
| **`question`** | `GenericCallView(kind='other')` | 原生问答视图（`ask_user_question`） | `questionArguments` 解析成功 | → ACP 兼容问答卡 |
| **`think` / `switch_mode` / `other`** | `GenericCallView(kind='other')` | 动态探测的标准通用详情行（**移除对 `get_goal` 的单点硬编码**，改为按优先级表探测可用通用行） | 始终可适配 | → ACP 兼容折叠卡 |

> **实施前实机探测核验（强制步骤）**：  
> DSH 宿主安装版的原生 `tool.call.toolview` 键名与每个组件实际消费的 `block` / `argsRaw` / `meta` / `t()` 约定属于宿主 UI 内部实现，且未完整出现在公开 `.d.ts` 中。因此在 Phase 2 实施编码前，**必须先在安装版 DSH `0.2.2-rc.5` 中枚举 `tool.call.toolview` 全部已注册 key 并核实每个组件的真实 props 契约**，只对契约经过实测验证的 `kind` 启用原生组件委托，其余 `kind` 通过官方 `presentCall`/`presentResult` + 原生通用详情行呈现。

#### 第三层：安全防护、并发工具与执行中实时反馈

1. **ErrorBoundary + 契约守卫**：每个委托给宿主原生 ToolView 的分支都经 `NativeToolViewAdapter.canAdapt()` 预检，并包裹在轻量级 React ErrorBoundary 中。一旦未来 DSH 版本修改了某个原生工具卡片的内部 props，ErrorBoundary 捕获异常后自动降级为原生通用行或兼容折叠卡，同时记录一次性兼容性警告，绝不白屏。
2. **并发工具调用支持**：
   - 在 `src/tools.ts` 中为 `acp_tool` 声明 `isConcurrencySafe: () => true`（每个调用仅依据自身 `callId` 等待独立 Promise，无共享可变状态竞争）；
   - 在 `StreamTranslator` (`consume()`) 中，当收到 `tool-start` 后若队列头部已有紧随其后的 `tool-start`（中间无可见文本块），批量输出到同一 DSH step 中（受单批上限保护，如最多 16 个），由 DSH 并发展示与调度；
   - `maybeConclude()` 继续保证仅当「prompt 正常结束 + 所有 pendingTools 归零 + 队列无剩余可见文本」时才 `concludeTurn()`。
3. **非终态 `in_progress` 进度透出**：
   - `bindings.ts` 不再静默丢弃 `in_progress` 的 `tool-update`，而是更新内存中的活跃工具快照（最新标题、最新流式输出尾部、最新 diff 预览）并通知当前会话的实时状态通道；
   - 运行中的工具卡片可实时刷新标题与流式输出预览，终结后再由 `tool/result` 写入持久历史，**绝不向 session log 写入中间噪音事件**。

---

### 3.2 新会话首屏加载与持久化目录缓存

基于 `docs/acp-composer-loading-optimization-plan.md` 的实测数据（Codex 冷启动 `session/new` 约 9 秒，而缓存命中仅 3–4 ms），将缓存与状态表达做彻底工程化：

1. **两级目录缓存（内存 L1 + `storageDomain` L2）**：
   - 在 `acp_bridge` 存储域新增 `catalogs` 表，key = `[backendId, executableFingerprint, cwd]`（`executableFingerprint = resolvedPath + mtimeMs + size`），缓存 `{ model?, mode?, promptCapabilities?, updatedAt, agentVersion? }`；
   - 默认 TTL = 24 小时（可配置 `catalogCacheTtlMs`）；当二进制文件更新、配置变化或用户切换认证状态时自动失效；
   - 新会话路由到 ACP 后，L2 缓存直接秒出候选模型与权限模式（`source: 'cache'`，p95 < 50 ms），同时后台单飞（single-flight）执行确认（若方言支持无会话目录 RPC 如 Codex ≥ 2.12 的 `session/options` 优先走轻量探测，否则按需创建/复用会话）；
   - 保持严格一致性原则：**缓存中的旧会话权限模式绝不当作新会话的生效状态**，仅展示候选与「确认中」态，未确认前禁止误应用。
2. **持久化 `promptCapabilities`**：
   - 将握手得到的 `{ image, embeddedContext }` 随目录缓存持久化，使重启 DSH 后 `AcpLlmAdapter.resolveModel().inputModalities` 立刻返回准确能力，图片拖放与附件准入无需等首次发消息才生效。
3. **模型与权限控件解耦状态表达**：
   - 拆分 `modelStatus` 与 `modeStatus`（`idle | cached | loading | ready | unavailable | error`），允许「后端提供模型但不提供权限模式」或单项失败时各自精准显示，避免互相遮盖。

---

### 3.3 会话内状态反馈与引导（基于 DSH 官方 UI Slots）

充分利用 DSH `0.2.2-rc.5` 已声明的公开 UI 槽位（全部已从 `dsh-client-ui-conversation` 与 `dsh-client-ui-workspace` `.d.ts` 核验），把目前隐藏在日志和泛化错误里的关键信息变成直观、可操作的 UI 反馈：

| 槽位（DSH 官方声明） | 组件 | 触发条件与展示内容 | 交互动作 |
|---|---|---|---|
| **`conversation.input.dock`**（输入框上方全宽条） | `AcpStatusDock` | 仅在以下需要用户感知或操作的状态出现（正常对话零占位）：<br>1. **CLI 未找到**（`ACP_BINARY_NOT_FOUND`）：显示后端名 + 安装命令 + 绝对路径指引<br>2. **需要登录**（`ACP_AUTH_REQUIRED`）：展示后端专属 `authHint`（如 `codex login` / `opencode auth login`）<br>3. **会话已暂停**（`paused: true`）：显示「已暂停 · 队列中有 N 条消息」<br>4. **上下文已重置**（`resume` 不可用或 `cwd` 变更）：一次性可关闭提示「已开启新的 CLI 上下文，历史消息仍保留在 DSH」<br>5. **（可选，Phase 4）ACP Plan 进度条**：后端发送 `plan` 时可折叠查看任务列表 | • 一键复制安装/登录命令<br>•「重新检测 / 重试」按钮<br>•「恢复会话」按钮<br>•「查看诊断」/ 关闭提示 |
| **`conversation.session.header.utilities`**（会话头部右侧工具区） | `AcpHeaderPill` | 仅 ACP 会话展示紧凑胶囊：后端 16px 图标 + 状态色点（灰=未启动 / 蓝=连接中 / 绿=就绪 / 琥珀=暂停 / 红=异常） | 点击展开轻菜单：<br>• 查看 CLI 版本 / PID / ACP Session ID / 能力列表<br>• 暂停 / 恢复会话<br>• 重启 CLI 进程（保留/重置上下文）<br>• 复制脱敏诊断报告 |
| **`sidebar.session.row.leading`** vs **`trailing`** | `AcpSessionIcon` | 目前图标放在 `trailing`，桌面端鼠标悬停时会被操作按钮隐藏。DSH 的 `sidebar.session.row.leading` 专为 16px 图标设计（空闲时显示图标、运行中/有待处理交互时自动让位给 DSH 状态点，悬停不消失） | 支持配置 `sidebarIconPlacement: 'leading' \| 'trailing'`，保留 `sidebar.session.row.hover` 完整后端名提示 |

---

### 3.4 权限审批与结构化提问体验优化

1. **权限审批可读化与 fail-closed 透明化**：
   - 在 `PermissionBridge` 中根据工具 `kind` 与 `rawInput` 提取结构化摘要，生成清晰的双语 `displayReason`：
     - `execute`：展示实际待执行命令（如 `Codex CLI 请求执行命令：npm test`）
     - `edit` / `delete` / `move`：展示目标文件路径与操作类型（如 `Claude Code 请求编辑文件：src/index.ts`）
     - 其余工具：展示标题与精简参数摘要，而非原始转义 JSON；
   - 当后端仅提供 `allow_always` 导致 DSH 一次性授权被安全策略 fail-closed 降级时，通过 `input.notify('info', ...)`（或会话通知）明确告知用户：「该操作未提供一次性授权选项，已按安全策略拒绝；如需放行请在对应 CLI 配置中调整权限策略」，消除「点了允许却被拒绝」的困惑。
2. **结构化提问体验打磨**：
   - **纯本地化标签**：通过宿主当前语言（或统一 locale 字典）渲染 `Yes`/`是`、`Required`/`必填`、`Continue`/`继续` 等文本，不再在 UI 上出现中英拼接的 `'Yes · 是'`；
   - **校验失败不再静默拒答**：当用户输入不满足 schema 约束（如整数框填了字母、缺少必填项、超出范围）时，返回具体字段级校验错误信息并允许用户重新作答（最多受控重试或用户主动取消），不再直接静默向 ACP 回复 `{ action: 'decline' }`。

---

### 3.5 斜杠命令体系补齐与后端原生命令桥接

| 命令 | 定位 | 行为说明 |
|---|---|---|
| `/acp-model [id]` | 既有（保留） | 交互式或直接切换当前 ACP 会话模型 |
| `/acp-permissions [mode]` | 既有（保留） | 交互式或直接切换当前 ACP 权限模式 |
| `/acp-effort [level]` | **新增** | 交互式或直接切换当前模型的思考/推理强度档位（`thought_level`） |
| `/acp-pause` / `/acp-resume` | 既有（保留） | 暂停并保留排队项 / 恢复派发（与 Dock 一键按钮共享同一 Host 动作） |
| `/acp-interrupt <msg>` | 既有（保留） | 取消当前回合并将消息置顶为下一轮 |
| `/acp-status`（别名 `/acp-doctor`） | **新增** | 输出当前会话连接态、解析后的二进制绝对路径、CLI `agentInfo` 版本、PID、ACP Session ID、已握手能力矩阵（`resume`/`image`/`embeddedContext`/`elicitation`）、上下文占用及全部已配置后端的健康概览 |
| `/acp-restart [--fresh]` | **新增** | 主动回收当前 CLI 进程；默认保留 ACP Session ID 下轮自动 resume，带 `--fresh` 时清空映射开启全新 CLI 上下文 |
| `/acp-cmd <name> [args]` | **新增（Phase 4）** | 安全透传后端通过 `available_commands_update` 宣告的原生命令（如 OpenCode 的 `/compact`、Claude Code 的 `/review`）；无参调用时列出当前后端可用命令，避免污染 DSH 原生 `/` 命令命名空间 |

### 3.6 附件与错误提示精细化

- 升级 `src/attachments.ts` 错误信息为结构化 `BridgeError`，带具体文件名、实际字节数、单文件/整条消息上限及后端能力原因（如「`diagram.png` (5.2 MiB) 超过 ACP 单附件 4 MiB 上限」或「当前后端不支持图片输入」）。
- 升级 `ComposerSettings.problem`（见 §4.4 共享错误目录），透传 `code`、`phase`、`rpcCode`、`diagnosticId`、`hint`、`installCommand`、`retryable`，使前端能针对不同错误渲染精准文案与操作按钮。

---

## 4. ACP → DSH 转接层工程化架构重构

### 4.1 模块分层与目标目录结构

为消除 `src/acp/client.ts`（1036 行）与 `src/bindings.ts`（902 行）的巨型单文件复杂度、杜绝 Host/Client 逻辑重复，建议将 `src/` 重构为清晰的六层架构：

```text
src/
├── index.ts                          # Host 插件薄入口（Cordis 生命周期装配）
├── config.ts                         # Schemastery 双语 Schema + 内置继承局部合并
│
├── shared/                           # ★ 零 Node 依赖，Host 与 Client 共用
│   ├── bridge-contract.ts            # Typert Remote 契约（向后兼容 acpComposer + 扩展会话状态/诊断）
│   ├── error-catalog.ts              # 统一错误码、用户引导分类、可重试判定
│   ├── question-model.ts             # 提问 Schema 归一化 + Companion 字段折叠模型（消除双份实现）
│   └── tool-presentation.ts          # AcpToolDetails v2 类型、Kind 归一化与展示提取纯函数
│
├── backends/                         # ★ 后端注册表与厂商方言扩展层（单一事实源）
│   ├── types.ts                      # BackendDescriptor / BackendDialect / BackendQuirks 接口
│   ├── registry.ts                   # 后端注册、别名解析、方言匹配（支持 builtin + 自定义）
│   ├── executable-resolver.ts        # 四级可执行文件探测 + 指纹缓存 + 热刷新
│   └── builtins/
│       ├── index.ts                  # 内置后端清单汇聚点
│       ├── codex.ts                  # Codex CLI 描述 + 方言（session/options、user_note、cancel 回收、代理告警过滤）
│       ├── claude-code.ts            # Claude Code 描述 + 方言（CLAUDE_AGENT_ACP_PROTOCOL=v1、跨进程 resume 说明）
│       ├── antigravity.ts            # Antigravity (agy) 描述 + 方言（_other 折叠、别名 agy）
│       └── opencode.ts               # OpenCode 描述 + 方言（OpenCode.app 路径候选、_custom 折叠）
│
├── acp/                              # ★ 纯 ACP v1 协议与传输核心（零 DSH 依赖，仅 dsh-spawner 除外）
│   ├── index.ts
│   ├── types.ts
│   ├── errors.ts
│   ├── wire-schema.ts
│   ├── ndjson.ts
│   ├── jsonrpc.ts
│   ├── transport.ts                  # stdio 传输 + 4 级 stdin-EOF-first 撕毁阶梯
│   ├── event-queue.ts                # 双平面（控制面/数据面）有界背压队列
│   ├── normalizer.ts                 # session/update 15 种变体分发（新增 available_commands 记录）
│   ├── tool-tracker.ts               # 结构化 tool_call/update 追踪（保留 diff/locations/terminal/read/search/web）
│   ├── permission-gate.ts            # 严格 fail-closed 权限门控
│   ├── option-manager.ts             # 从 client.ts 拆出：configOptions/modes/models 归一、探测与变更
│   ├── prompt-runner.ts              # 从 client.ts 拆出：单回合执行、活动超时、等待输入暂停、取消编排
│   ├── session-client.ts             # 精简后的 StdioAcpClient（只管连接握手、会话建/恢、反向 RPC 路由）
│   └── dsh-spawner.ts                # ctx.subprocess → AcpProcessSpawner 唯一桥接点
│
├── bridge/                           # ★ DSH 宿主转接层（从原 bindings.ts/bridge.ts 拆分）
│   ├── service.ts                    # AcpBridgeService 组合根与会话生命周期
│   ├── session-fsm.ts                # 显式 ConnectionFSM + TurnFSM + 双代次守卫
│   ├── stream-translator.ts          # AcpEvent → DSH StreamChunk（含并发 tool-start 批处理）
│   ├── adapter.ts                    # AcpLlmAdapter（provider: acp + 本地标题）
│   ├── tools.ts                      # acp_tool 定义（isConcurrencySafe + 富 presentCall/presentResult）
│   ├── permission-bridge.ts          # ACP 权限 → ctx.approval（可读化 reason + fail-closed 通知）
│   ├── question-bridge.ts            # ACP elicitation → ctx.userQuestions（本地化 + 校验纠错）
│   ├── steering-controller.ts        # 暂停门控、inbox 插话打断、防宿主注入边界
│   ├── attachments.ts                # DSH 附件 → ACP 内容块（精确字节预算与逐项错误）
│   ├── presets.ts                    # Identity Preset 注册（消费 ExecutableResolver）
│   ├── projections.ts                # acp session projection（自动哈希版本或平滑演进）
│   ├── storage.ts                    # acp_bridge storage domain v2（sessions + catalogs）
│   ├── diagnostics.ts                # 脱敏会话诊断环缓冲 + doctor 报告生成
│   ├── commands.ts                   # /acp-* 斜杠命令集
│   └── remote-service.ts             # Typert Remote 服务（目录缓存 + 状态查询 + 动作派发）
│
└── client/                           # ★ 浏览器侧插件（零内置 React）
    ├── index.ts                      # 入口注册与样式挂载
    ├── assets/provider-icons.json    # 内置提供商双色图标资产
    ├── host-compat/                  # ★ 宿主版本耦合集中隔离层
    │   ├── model-directory-bridge.ts # 包装 modelDirectories.directoryFor（带能力校验与恢复）
    │   ├── context-projection-bridge.ts # 包装 session.projections.faceOf
    │   ├── permission-slot-bridge.ts # 包装 conversation.input.permission
    │   └── error-boundary.ts         # 轻量 React ErrorBoundary（降级不白屏）
    ├── state/
    │   └── session-store.ts          # 统一会话状态机（选项 + 连接态 + 诊断 + 上下文 + 活跃工具进度）
    ├── tool-views/                   # ★ 按 kind 分发的原生工具样式系统
    │   ├── registry.ts               # 运行时探测宿主 tool.call.toolview + 降级链
    │   ├── adapters/                 # execute / edit / read / search / fetch / question / generic 适配器
    │   └── fallback-cards.ts         # 无宿主原生视图时的轻量兼容卡片
    └── components/
        ├── sidebar-badge.ts          # leading/trailing 图标与 hover 标签
        ├── status-dock.ts            # conversation.input.dock 引导条
        └── header-pill.ts            # conversation.session.header.utilities 状态胶囊
```

### 4.2 显式双状态机与代次守卫（消除并发竞态）

将当前 `AcpSessionBinding` 中分散在 10 余个布尔/可空字段里的隐式状态收敛为两个正交的显式有限状态机，并引入单调递增的 `connectionGen` 与 `turnGen`：

```mermaid
stateDiagram-v2
  state "ConnectionFSM (connectionGen)" as Conn {
    [*] --> Detached
    Detached --> Connecting : ensureConnection
    Connecting --> Handshaked : initialize ok
    Connecting --> Detached : init failed / aborted
    Handshaked --> SessionReady : newSession / resume / load ok
    Handshaked --> Closing : idle / dispose / error
    SessionReady --> Closing : idle / archive / cancelRecycle / dispose / exit
    Closing --> Detached : teardown ladder done
  }

  state "TurnFSM (turnGen)" as Turn {
    [*] --> Idle
    Idle --> Starting : ensurePrompt
    Starting --> Streaming : prompt RPC sent
    Streaming --> WaitingTools : tool-start batch emitted
    WaitingTools --> Streaming : tools settled & more events
    Streaming --> Cancelling : user cancel / abort / timeout
    WaitingTools --> Cancelling : user cancel / abort / timeout
    Streaming --> Idle : done / error
    WaitingTools --> Idle : concludeTurn (prompt ended & queue empty)
    Cancelling --> Idle : cancel settled or connection recycled
  }
```

**关键工程不变量**：
1. **消费方取消与连接生命周期解耦**：每个 `listOptions` / `selectOption` / `ensurePrompt` 携带独立 `consumerSignal`，仅中止自身等待（`waitFor`），绝不误杀共享的 `openConnection` / `openSession`；只有 binding 主动关闭、切换后端或全部等待者离开且超限时才中止 `connectionAbort`。
2. **代次校验**：任何异步回调（`onExit`、延迟回收定时器、过期 `tool-update`、切后端前的 `discoverOptions` 返回）必须比对 `gen === this.connectionGen`（或 `turnGen`），不匹配则无副作用丢弃。
3. **单飞合并（Single-Flight）**：同一 `(sessionId, backendId, connectionGen)` 下，并发到达的「打开模型菜单 + 打开权限菜单 + 首轮发送」严格共享同一条 `Connecting → Handshaked → SessionReady` 链路，最多产生 1 个子进程与 1 个 ACP session。

### 4.3 `BackendDescriptor` + `BackendDialect` 扩展 SPI

通过统一描述符与可插拔方言接口，把「厂商差异」彻底从核心引擎剥离：

```ts
export interface BackendQuirks {
  /** 是否在 session/cancel 之后主动回收 CLI 进程（可按 agentInfo.version 精确判定，如 codex-acp < 2.13） */
  readonly recycleAfterCancel?: boolean | ((version: string | undefined) => boolean)
  /** 过滤已知无害的 stderr 噪声行（如 Node proxy 实验警告），不污染用户错误摘要 */
  readonly stderrNoisePatterns?: readonly RegExp[]
  /** 是否支持无会话 session/options 目录探测 */
  readonly supportsSessionOptions?: (agentInfo?: { name: string; version: string }) => boolean
}

export interface CompanionFieldRule {
  /** 从 elicitation properties 中识别并关联附带文本字段（如 Codex user_note / OpenCode _custom / Antigravity _other） */
  match(
    fieldId: string,
    field: Record<string, unknown>,
    allProperties: Record<string, unknown>,
    required: readonly unknown[],
  ): { questionId: string; customChoiceValue?: string; stripChoice?: (value: unknown, description: unknown) => boolean } | undefined
}

export interface BackendDialect {
  readonly id: string
  /** 通过 backendId 或握手返回的 agentInfo 自动匹配方言 */
  matches(context: { backendId: string; agentInfo?: { name: string; version: string } }): boolean
  readonly quirks?: BackendQuirks
  /** 问答附带自由文本字段折叠规则 */
  readonly companionFieldRule?: CompanionFieldRule
  /** 工具调用归一化钩子（补全缺失 kind、解析厂商特有 rawInput/locations） */
  normalizeToolCall?(raw: Record<string, unknown>, base: AcpToolDetails): AcpToolDetails
  /** 权限请求可读化钩子 */
  formatPermissionReason?(req: { title: string; kind?: string; rawInput?: unknown }, locale: 'en' | 'zh'): string | undefined
  /** 厂商特定 RPC/stderr 错误归类（如账号余额不足 402、沙箱权限不足 EPERM） */
  classifyError?(error: { code?: number; message: string; stderrTail?: string }): { hint?: string; retryable?: boolean } | undefined
}

export interface BackendDescriptor {
  readonly id: string
  readonly aliases?: readonly string[]
  readonly label: string
  readonly icon: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  /** 平台补充候选路径（仅在 PATH 未找到时按序检查） */
  readonly probeCandidates?: {
    readonly darwin?: readonly string[]
    readonly linux?: readonly string[]
    readonly win32?: readonly string[]
  }
  readonly installHint: { readonly en: string; readonly zh: string; readonly command?: string }
  readonly authHint: { readonly en: string; readonly zh: string; readonly command?: string }
  readonly startupTimeoutMs?: number
  readonly sessionSetupTimeoutMs?: number
  readonly promptTimeoutMs?: number
  readonly resumeStrategy: ResumeStrategy
  readonly dialect?: BackendDialect
}
```

**扩展便捷性对比**：

| 场景 | 重构前 | 重构后 |
|---|---|---|
| 新增一个内置后端（如 Gemini CLI / Goose） | 需修改 19 个文件，手工同步 `presets.ts` / `cordis.patch.yml` / `question-fields.ts` / `projections.ts` / `locale/*.json` / 图标表 / smoke | **仅 2–3 处**：新增 `src/backends/builtins/<id>.ts`、在 `builtins/index.ts` 注册、可选添加双色 SVG 到 `provider-icons.json` |
| 用户接入自定义 ACP Server | 需在 `cordis.patch.yml` 复制全部内置后端后再追加，否则内置全部消失；无法复用已有方言 | 在 `cordis.patch.yml` 仅写 5 行新后端配置即可；支持 `dialect: 'auto' \| 'codex' \| ...` 自动按 `agentInfo` 继承方言能力，支持自定义图标或默认通用图标 |
| 修复某一版本 CLI 的兼容 bug（如仅 `codex-acp 2.10` 需要 cancel 后回收） | 改 `bindings.ts` 影响所有后端 | 仅修改 `src/backends/builtins/codex.ts` 的 `quirks.recycleAfterCancel` 断言，零波及其他后端 |

### 4.4 Host ↔ Client 通信协议演进（Typert Contract v2）

- 保持现有 `acpComposer` 命名空间及其 `list` / `select` / `contextUsage` 方法签名向后兼容（或在同一服务内增量扩展新方法，避免拆成多个分散的远程服务）：
  - `list(agent, backend, fresh, signal)` → 扩展返回结构化 `problem`（含 `hint`、`installCommand`、`retryable`）及分项状态；
  - `select(agent, backend, change, signal)` → 支持 `model` / `mode` / `thought_level`；
  - `sessionState(agent, backend, signal)` → 返回统一会话快照：`{ connectionPhase, paused, queueSize, agentInfo?, acpSessionId?, capabilities?, contextUsage?, activeNotice?, activeTools?, plan? }`；
  - `action(agent, backend, op, signal)` → 执行 UI 触发的会话操作（`pause` / `resume` / `restart` / `restart-fresh` / `dismiss-notice` / `reprobe`）；
  - `diagnostics(agent, backend, signal)` → 返回脱敏诊断报告用于一键复制；
- **消除 `1000ms` 无条件轮询（Phase 4）**：`dsh-typert-protocol` 已原生提供 `RemoteStream<Out, In>` 能力；Phase 4 将验证在安装版 DSH Gateway 上为插件注册 `subscribeSession(agent, backend)` 流式推送，实现连接态、上下文占用、运行中工具进度与 `plan` 的事件驱动实时推送；若精简宿主不支持自定义流，自动降级为事件触发 + 自适应低频拉取。

### 4.5 存储架构平滑演进（`acp_bridge` Domain v2）

- 将 `acpDomainSpec` 演进为两张表（保持 `sessions` 表原有 schema 字段完全向后兼容，新增字段全部 `optional`）：
  1. `sessions`：`{ backend, acpSessionId?, cwd, createdAt, lastUsedAt, paused?, lastResetReason?, lastAgentInfo? }`
  2. `catalogs`：`{ key, backend, executableFingerprint, cwd, model?, mode?, promptCapabilities?, updatedAt, agentVersion? }`（带最大条目 LRU 淘汰，如上限 128 条）
- 若宿主 `storageDomain` 不支持同 domain 增量建表或存在版本迁移约束，验证 `defineDomain` 的版本升级机制（或采用独立辅助 domain `acp_bridge_cache` 避免触碰已有 `acp_bridge` v1 表结构，**优先保证既有用户的 `sessions` 映射零丢失**）。

### 4.6 可观测性与诊断体系

- 每个会话维护有界内存 Ring Buffer（最近 50 条结构化事件：阶段名、耗时 ms、RPC method、错误码、`diagnosticId`、已脱敏 stderr 尾部），绝不记录用户 prompt 正文、工具大文本或任何凭据；
- `AcpBridgeDiagnostics.buildReport(sessionId?)` 生成可直接贴入 issue 的 Markdown/JSON 脱敏诊断摘要（含插件版本、DSH 版本、OS/Node 版本、各后端解析路径与健康状态、最近 10 条阶段计时）。

---

## 5. 兼容性、安全边界与测试验证体系

### 5.1 兼容性矩阵与 `HostCompat` 隔离原则

| 兼容维度 | 风险点 | 工程化保障策略 |
|---|---|---|
| **DSH 宿主版本演进** (`0.2.2-rc.5` → `0.2.x` / `0.3.x`) | Client 端依赖非公开接缝：`modelDirectories.directoryFor` 包装、`session.projections.faceOf` 包装、`conversation.input.permission` 劫持、`tool.call.toolview` 原生委托、`body[data-ds-dark-theme]` | 全部收拢到 `src/client/host-compat/`，每项接缝独立封装「特性探测 → 启用 → 清理还原」生命周期；任一接缝失效时记录一次结构化 warning 并平滑退化到标准能力（斜杠命令、原生通用行或兼容卡片），**绝不抛出未捕获异常阻塞宿主渲染** |
| **ACP 协议演进** (v1 → v1.x / 未来 v2) | 后端新增 `sessionUpdate` 变体、新 `configOptions` category、或未来协议号升级 | 保留 `z.looseObject` 与未知 update 静默忽略；在 `AcpSessionClient` 抽象 `ProtocolNegotiator` 边界，当前严格锁定 v1，未来新增 v2 适配只需扩展 negotiator 与 wire codec 而不动 DSH 转接层 |
| **用户旧配置** | 已有 profile `cordis.patch.yml` 完整声明了 4 个后端或自定义后端 | 深度局部合并策略保证显式配置永远优先生效；所有旧配置字段与默认值 100% 保持语义一致 |
| **历史 Session 日志回放** | 旧会话 JSONL 中的 `tool/call` 仅含 `{ title, kind?, input? }`，`tool/result` 无 `meta.acp` 扩展字段 | `ToolPresentation` 解析器对所有新增字段按 `optional` 处理；旧日志回放与新日志一样正常呈现，不破坏任何既有历史会话 |
| **跨平台 (macOS / Linux / Windows)** | PATH 分隔符、可执行扩展名（`.cmd`/`.exe`）、桌面 App 路径、文件 URL 转换 | `ExecutableResolver` 按 `process.platform` 分治；所有路径校验与 `file://` URL 使用 `node:path` 与 `node:url` |

### 5.2 安全不变量（零退让红线）

本次优化与重构**严禁突破**以下既有安全红线，所有 PR/里程碑均须自动回归检验：

1. **权限严格 Fail-Closed**：审批服务缺失/异常一律返回 `cancelled`；`allowed-once` **仅**匹配 `allow_once`，绝不静默升级为 `allow_always`；`cancel()` / `close()` / 进程退出瞬间冲刷所有未决权限为 `cancelled`。
2. **凭据与环境变量隔离**：继续由 `ctx.subprocess` 清洗父进程敏感变量，且插件层二次过滤 `DSH_*` 与 `DEEPSEEK_*`；绝不把 DSH 模型秘钥透传给外部 CLI。
3. **无 Shell 注入**：业务 CLI 始终以 `argv` 数组直接 `spawn`，永不经 shell 解释参数。
4. **严格有界资源**：保留单行 NDJSON 8 MiB、入参 16 KiB、结构化问题与工具输出 64 KiB、结构化 diff 48 KiB、附件单文件 4 MiB / 单回合 7 MiB、事件队列 4 MiB 背压上限。
5. **全链路脱敏**：stderr 尾部、错误消息、诊断报告均强制经 `redactSecrets` 处理。
6. **产物纯净度**：Host bundle 零 `@agentclientprotocol/sdk` 运行时依赖；Client bundle 零内置 React，仅从宿主模块表 `require('react')`。

### 5.3 四层验证与验收门槛

| 测试层 | 覆盖重点（新增 + 回归） | 验收标准 |
|---|---|---|
| **Layer 1 单元测试** (`test/acp-unit`, `test/dsh-unit`, `test/client-unit`) | • `ExecutableResolver` 四级探测与指纹失效<br>• `resolveConfig` 内置继承/局部覆盖/旧配置兼容<br>• `BackendDialect` 匹配、方言规则与错误分类<br>• `SessionBindingFSM` 代次守卫与并发单飞<br>• `ToolCallTracker` 结构化 `diff`/`locations`/`terminal`/`read`/`search`/`web` 提取与字节预算<br>• `Kind → Native ToolView` 路由、降级链与 ErrorBoundary<br>• `HostCompat` 在完整/精简/变更宿主下的优雅降级 | 全部通过，无回归；新增模块核心分支覆盖率 ≥ 90% |
| **Layer 2 协议契约测试** (`test/acp-contract` × `test/fake-acp.mjs`) | 扩展 fake ACP 剧本：结构化 diff/terminal/read/search 工具、并发多工具调用、执行中 `in_progress` 流、仅提供 `allow_always` 的权限请求、`available_commands_update`、`plan` 更新、目录持久化缓存命中与失效 | 全量契约测试通过 + 出站报文 100% 通过 `@agentclientprotocol/sdk` schema 校验 + 零孤儿进程 |
| **Layer 3 隔离 DSH Host 集成** (`pnpm run test:layer3`) | 隔离 `DSH_HOME` 验证：局部覆盖配置、并发 `acp_tool` 执行与 `concludeTurn`、`presentationMeta` 落盘与重开回放、持久化 catalog 缓存、`/acp-status` & `/acp-restart` & `/acp-effort`、旧 Session 日志回放 | 100% 通过且不触碰真实 `~/.dsh` |
| **Layer 4 实机 Smoke & GUI 验收** | Codex / Claude Code / OpenCode / Antigravity 实机探针 + Desktop/Web 并排视觉核对：每类 `kind` 工具卡片（终端/Diff/读文件/搜索/网页/问答）与原生工具视觉一致性、浅/深主题、缺失 CLI/未登录/暂停 Dock 引导条、冷/热首屏耗时对比 | 逐后端记录实测矩阵；热缓存首屏 p95 ≤ 100 ms；工具卡片视觉与交互无割裂 |

---

## 6. 分阶段实施路线图

建议按 4 个独立可验证、可独立发布的阶段推进，每阶段交付后即可在真实 DSH Desktop/Web 环境验收：

| 阶段 | 主题 | 核心交付物 | 合并/验收门槛 |
|---|---|---|---|
| **Phase 1** | **工程底座 + 安装与配置体验重构** | • 建立 `src/shared/` 与 `src/backends/`（`BackendDescriptor` + `BackendDialect` SPI，迁移 4 个内置后端）<br>• `ExecutableResolver` 四级探测与热刷新<br>• `resolveConfig` 内置继承与局部覆盖 + Schemastery 双语配置元数据 + `cordis.patch.yml` 瘦身 + `locale/*.json` 同步<br>• `package.json` `prepack` 打包完善 + `scripts/setup.mjs`（install/link/pack/doctor） | `typecheck` + 全量测试 + `test:layer3` 通过；Desktop 窄 PATH 下无需手改配置即可自动找到常见位置已安装的 CLI；局部覆盖单个后端不丢失其余内置后端 |
| **Phase 2** | **按 `kind` 复用 DSH 原生工具样式 + 核心状态机拆分** | • 实机盘点 DSH `0.2.2-rc.5` 全部原生 `tool.call.toolview` 契约<br>• 扩展 `ToolCallTracker` 与 `AcpToolDetails` 保留 `diffs`/`locations`/`terminal`/`read`/`search`/`web`<br>• 升级 `acp_tool`（`isConcurrencySafe` + 富 `presentCall`/`presentResult`）与 `consume()` 并发工具批处理<br>• Client 端实现 `KindRouter` + `NativeToolViewAdapter` + `HostCompat` + ErrorBoundary<br>• 拆分 `src/acp/client.ts` 与 `src/bindings.ts` 为显式双状态机与子模块 | 终端/Diff/读文件/搜索/网页/问答等不同 `kind` 在 DSH 中呈现对应原生样式；缺少字段或宿主变更时无白屏平滑降级；旧会话日志回放 100% 正常 |
| **Phase 3** | **日常使用交互与诊断体验跃升** | • 持久化 Catalog & `promptCapabilities` 缓存（L1 内存 + L2 storage）与独立 model/mode 状态表达<br>• `conversation.input.dock` 场景引导条（缺失 CLI / 未认证 / 暂停 / 上下文重置）<br>• `conversation.session.header.utilities` 连接状态胶囊与快捷菜单<br>• 侧边栏图标位优化（`leading`/`trailing`）<br>• 审批 `displayReason` 可读化 + `allow_always` 降级提示；提问纯本地化与校验纠错；补齐 `/acp-status`、`/acp-restart`、`/acp-effort` 与附件精确错误 | 冷启动热缓存首屏显著提速；常见异常（未装 CLI / 未登录 / 暂停 / 重置）在 UI 内闭环可见可操作；所有新增命令与交互通过 Layer 1–3 验证 |
| **Phase 4** | **实时推送与生态高阶能力** | • 调研并接入 Typert `RemoteStream` 替代 1s 轮询（带自动降级）<br>• 工具执行中 `in_progress` 实时进度透出与 ACP `plan` 进度条展示<br>• 安全桥接后端 `available_commands_update`（`/acp-cmd`）<br>• 跨平台（macOS/Linux/Windows）全量回归与文档刷新 | 流式状态低开销同步；长耗时工具与多步规划过程透明可观测；不污染 DSH Session Log |

---

## 7. 待确认需求与决策清单

在进入代码实施前，请确认以下 6 个关键需求与设计取舍：

1. **实施范围与优先顺序**：是否认可上述 **Phase 1 → Phase 2 → Phase 3 → Phase 4** 的全量规划？或者希望调整优先级（例如把「Phase 2 按 `kind` 复用原生工具样式」提到最前面，或暂缓 Phase 4）？
2. **侧边栏图标默认位置**：DSH 提供 `sidebar.session.row.leading`（16px 左侧图标位，悬停不消失，运行中自动让位给状态点）和 `sidebar.session.row.trailing`（当前位置，右侧、悬停时被操作按钮隐藏）。你更倾向默认改为 **`leading`**、保持 **`trailing`**，还是做成配置项（你指定默认值）？
3. **Desktop 窄 PATH 探测策略**：除自动扫描固定安全目录（Homebrew / `~/.local/bin` / nvm / fnm / volta / pnpm / OpenCode.app 等）外，L4 的「一次性非交互登录 Shell `PATH` 探测」是否默认开启，还是默认关闭由用户显式开启？
4. **配置模型默认行为**：`includeBuiltins` 默认为 `true`（用户在 profile 的 `cordis.patch.yml` 中只需局部覆盖想改的后端，禁用某内置后端写 `enabled: false`），是否符合你的预期？
5. **按 `kind` 映射 DSH 原生工具样式的覆盖策略**：是否在 Phase 2 实施前先基于本机安装版 DSH `0.2.2-rc.5` 实际探明并优先适配全部核心 `kind`（`execute` 终端、`edit`/`delete`/`move` Diff、`read` 代码、`search` 搜索、`fetch` 网页、`question` 问答、`other` 通用）？对于后端没传 `kind` 的工具，是否开启基于工具名与入参特征的启发式归类？
6. **插件安装与分发目标**：除本地开发 `link:` 与一键安装脚本 `scripts/setup.mjs` 外，是否还需要考虑面向外部用户的离线 `.tgz` Release 产物或 npm 包发布规范（例如将包名从 `@local/dsh-acp-bridge` 保留还是规划正式包名）？
