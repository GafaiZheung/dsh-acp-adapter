# 架构说明

[English](architecture.md) | 中文

修改 `src/` 之前请先阅读本文。`dsh-acp-adapter` 将外部 Agent Client Protocol（ACP）v1 及实验性 ACP v2 agent CLI 接入 DeepSeek Harness（DSH），使其作为普通 DSH 会话运行，不替换全局 `AgentFactory`，不新增自定义 `SessionEvent` 类型，也不走 subagent 路径。

## 核心设计

本插件在 provider `acp` 下注册自定义 `LlmAdapter`，由 DSH 标准 agent loop 继续负责会话持久化、时间线回放、取消、收件箱排队、归档与权限审批。每条 ACP 会话最多对应一个按需懒启动的外部 CLI 子进程。

```mermaid
flowchart TB
  subgraph Backends["后端注册与扩展 SPI (src/backends/)"]
    Desc["BackendDescriptor 与 BackendDialect\n(builtins/codex, claude-code, antigravity, opencode)"]
    Resolver["ExecutableResolver\n(L1 绝对路径 → L2 PATH → L3 常见目录 → L4 登录 shell)"]
  end

  subgraph AcpCore["零 SDK 的 ACP v1/v2 客户端 (src/acp/)"]
    Transport["AcpTransport (ctx.subprocess)\n+ NdjsonFramer + JsonRpcPeer"]
    Client["StdioAcpClient + AcpOptionManager\n+ AcpNormalizer + ToolCallTracker + AcpBackgroundTracker + PermissionGate"]
    Queue["AcpEventQueue\n(控制面优先于数据面)"]
  end

  subgraph HostBridge["DSH Host 桥接层 (src/ 与 src/bridge/)"]
    Service["AcpBridgeService + AcpSessionBinding + AcpBackgroundJobBridge\n+ SessionBindingFSM + DiagnosticsLog"]
    Seams["LlmAdapter (acp) · acp_tool · agentPresets · ctx.jobs\nsessionProjections (acp) · commands · Typert Remotes"]
    Storage["插件存储域\n(acp_bridge 会话映射, acp_bridge_cache 目录/偏好)"]
  end

  subgraph Shared["Host/Client 共享纯逻辑 (src/shared/)"]
    SharedLogic["ErrorCatalog · FileLinks · PlanModel · QuestionModel · QuotaModel · ToolPresentation"]
  end

  subgraph ClientUI["DSH Web 客户端 (src/client/)"]
    Compat["host-compat/ (能力探测 + ErrorBoundary)"]
    UI["侧边栏图标 · Composer 控件 · AcpStatusDock\nAcpHeaderPill · Kind 感知 tool.call.toolview 路由"]
  end

  Backends --> AcpCore
  AcpCore --> HostBridge
  HostBridge <--> Shared
  Shared <--> ClientUI
  Compat --> UI
```

## DSH 扩展点接线

Host 入口 [`src/index.ts`](../src/index.ts) 声明 `inject = ['llm', 'tools', 'agents', 'subprocess', 'sessionProjections']`，并通过 `ctx.get` 按需读取可选服务（`approval`、`storageDomain`、`agentPresets`、`workingDirectory`、`userQuestions`、`sessionTitle`、`jobs`、`commands`、`typert`）：

| 扩展点 | Host 注册方式 | 职责 |
|---|---|---|
| 模型路由 | `ctx.llm.registerAdapter(['acp'], bridge.adapter)` | 将绑定到 ACP 预设的 `acp/<backend>` 请求路由到外部 ACP CLI，并在本地处理 `purpose: 'session-title'`，不把标题生成发给外部 CLI。`listModels('acp')` 返回空目录，从而在非 ACP 预设的原生模型选择器中隐藏 `acp` 提供商。 |
| 镜像工具 | `ctx.tools.include(createAcpToolSource(bridge.acpTool))`（`host: 'independent'`） | 将 ACP `tool_call` / `tool_call_update` 镜像为原生 `tool/call` 与 `tool/result` 会话事件，不在 DSH 侧重复执行命令，且仅对当前模型路由为 `provider === 'acp'` 的 Agent 暴露。 |
| 会话身份 | `ctx.agentPresets.register({ id: 'acp-<id>', plugins: [] })` | 为每个启用后端注册空身份 preset，使用精简的双语介绍文案（中/英），并跟随 DSH `locale` 设置与客户端 `ctx.locale` 同步更新。 |
| 插件配置 | `.volatile()` `Config`（`dsh-settings`）+ `plugins.bundle.config` | 通过 `ctx.configForms.get('acp-bridge')` 在 DSH 插件详情页提供运行限制、常规开关与各后端覆盖项的可视化配置，并在 `loader/volatile-update` 时热生效而不重启插件。 |
| 侧边栏投影 | `ctx.sessionProjections.register({ wire, summary })` | 从 preset 或 `model/selection` 事件推导 `{ backend, label, icon }`，供客户端渲染侧边栏图标。 |
| 提示词与工具隔离 | `system-prompt/assemble`、`tools/post-execute`、`agent/pre-step`、`agent/inbox/inserted` | 清空 ACP 会话上的宿主系统提示词与重复工具提醒，放行 `user` 与 DSH 原生 `schedule` 提示，并过滤全局 `dsh-tool-jobs` 完成回注，确保外部 CLI 独立维护自身上下文。 |
| 后台任务接线 | `agent.ctx.get('jobs', false)?.attachController('acp-bridge')` + `src/jobs.ts` + `src/bridge/task-log-tailer.ts` | 将 ACP v2 后台终端/任务以及经方言观测的 ACP v1 后台任务（`run_command`、`schedule`、`manage_task`、Claude `Bash`）统一镜像到会话作用域的 DSH `ctx.jobs` 注册表，直接驱动 Session 面板原生 **Background jobs** 界面，支持白名单限域的 `task-*.log` 增量日志流、诚实停止语义，并在任务（含 `IsDaemon: true` 守护进程）运行期间暂停空闲回收。 |
| Host–Client RPC | `src/remotes.ts`（`acpComposer`、`acpStatus`） | 通过单一 Typert Host contribution 暴露实时会话流、模型/思考强度/权限模式/`extraOptions` 目录、上下文占用、套餐配额与会话费用、就绪度检测与会话操作。 |
| 斜杠命令 | `src/commands.ts` + `src/backend-commands.ts` | 全局注册 `/acp-status`、`/acp-usage`、`/acp-model`、`/acp-effort`、`/acp-permissions`、`/acp-option`、`/acp-orchestrator`、`/acp-pause`、`/acp-resume`、`/acp-restart`、`/acp-doctor`、`/acp-cmd`、`/acp-interrupt`，并通过 `agent.ctx` 会话级作用域动态注册零冲突的后端专属斜杠命令（冷启动缓存/静态种子预热、重名自动前缀别名与附件透传）。 |
| 插件存储 | `src/storage.ts` | 在会话 JSONL 日志之外持久化 ACP session ID（`acp_bridge`）与 24 小时目录缓存/后端选项偏好（`acp_bridge_cache`）。 |

## 分层模块映射

### 1. 后端扩展 SPI 与可执行文件解析（`src/backends/`）

- **`builtins/*.ts` 与 `registry.ts`**：各内置后端的单一事实源，包含 `BackendDescriptor`（ID、别名、命令、参数、环境变量、图标、安装/登录元数据、超时、候选路径）与 `BackendDialect`（后端识别、取消后回收策略、stderr 噪声过滤、补充问答字段折叠规则、选项规范化、错误分类、回合内文本错误识别、`usage_update._meta` 配额元数据提取、有界本地/官方 CLI 配额探针如 Codex 本地会话日志尾部扫描与 `agy usage --json`，以及流式助手文本规范化，如 `antigravity-links.ts` 将 Antigravity 的 `file://` 与 worktree 文档引用转换为 DSH 可直接点击打开的链接）。
- **`executable-resolver.ts`**：面向 Desktop 窄 `PATH` 的四级解析器：L1 显式绝对路径 → L2 宿主 `PATH` → L3 平台/后端常见目录（Homebrew、`~/.local/bin`、pnpm、volta、nvm、fnm、`OpenCode.app` 等）→ L4 可选非交互登录 shell 探测（`shellPathProbe: true`）。

### 2. 零 SDK 的 ACP v1/v2 客户端（`src/acp/`）

- **`transport.ts` + `dsh-spawner.ts`**：通过 `ctx.subprocess` 启动 CLI，清洗宿主敏感变量，并执行 4 级退出阶梯（stdin EOF → SIGTERM → SIGKILL → 退出确认），防止孤儿进程残留。
- **`ndjson.ts` + `jsonrpc.ts` + `wire-schema.ts`**：有界 NDJSON 帧解析（单行上限 8 MiB，容忍启动杂散行）、支持实验性 ACP v2 协商（`experimentalAcpV2: true` 默认开启）并自动平滑回退 ACP v1 的 JSON-RPC 2.0 对等端以及 v1/v2 Zod 线缆校验。`@agentclientprotocol/sdk` 仅保留在 `devDependencies` 用于 v1/v2 契约测试。
- **`client.ts` + `option-manager.ts` + `normalizer.ts` + `tool-tracker.ts` + `background-tracker.ts` + `permission-gate.ts`**：处理 `initialize`（v2→v1 降级及按可执行文件指纹缓存 v1）、可选 `authenticate` / `auth/login`、`auth/status`、`quota/status` 与 `quota/status_update`、`usage_update`（`used`/`size` 上下文占用、单会话累计 `cost` 与 `_meta`）、`session/new`、`session/resume`、`session/load`（抑制历史回放）、`session/prompt`（v1 直接返回或 v2 受理 + `state_update`）、`session/cancel`、`terminal/cancel`、`tool_call/cancel`、`session/close`、`session/set_config_option`、`session/set_mode`、`session/set_title`、`session/list`、后台终端/任务输出流以及反向 RPC（v1/v2 `session/request_permission`、`elicitation/create`）。
- **`event-queue.ts`**：双通道有界队列，保证控制面事件（权限、提问、工具状态更新）优先于文本/思考增量流，避免文本洪泛阻塞 `acp_tool.execute()` 引发死锁。

### 3. Host 桥接层与双状态机（`src/`、`src/bridge/`）

- **`bridge/session-fsm.ts`**：独立维护连接状态机（`idle`、`connecting`、`ready`、`closing`、`error`）与回合状态机（`idle`、`running`、`cancelling`、`paused`），通过代次守卫防止旧进程回收回调污染新回合。
- **`bridge/diagnostics.ts`**：按会话记录有界脱敏诊断环，供 `/acp-doctor` 与 `AcpHeaderPill` 展示或复制。
- **`bindings.ts`、`bridge.ts` 与 `jobs.ts`**：管理会话绑定、懒启动、并发上限（`maxConcurrentSessions`）、等待审批/提问期间暂停计时且在活跃工具调用期间受 `openToolTimeoutMs` 兜底上限保护的无更新超时、空闲静默回收（后台任务运行期间暂停）、会话作用域 `ctx.jobs` 镜像与有限时间取消兜底、`end_turn` 时按文件大小快照有界冲刷 ACP v1 任务日志、归档清理、重启后选项重放与标题同步（`session_info_update.title` → `session/list` 回退 → `session/set_title` 回写）。
- **`worktree.ts`**：纯文件系统检查 linked Git worktree，在不引入实验性 Forge 包的前提下只读解析 DSH/Forge worktree 投影；通过只读 `workingDirectory.get()` 挂载并在 `working-directory/access`（`ensure`）上保留缺失工作树目录，使 DSH Forge 能够展示恢复/继续卡片；在下一回合前同步 DSH Forge worktree 切换与恢复，并在后端声明 `additionalDirectories` 能力时传入共享 Git common dir。

### 4. 共享纯逻辑与 Web 客户端（`src/shared/`、`src/client/`）

- **`src/shared/`**：Host 与 Client 共享的纯逻辑模块，包括错误目录（`error-catalog.ts`）、`file://` 与工作树文档链接解析/地址构造（`file-links.ts`）、5 态跨后端步骤/清单归一化（`plan-model.ts`）、精简双语会话预设文案（`preset-descriptions.ts`）、补充问答字段折叠（`question-model.ts`，覆盖 Codex `user_note`、Antigravity `_other`、OpenCode `_custom`）、套餐配额池/计量器与会话费用归一化展示（`quota-model.ts`）与工具展示元数据（`tool-presentation.ts`）。
- **`src/client/index.ts`**：通过 `window.__ModuleLoader__` 注册的压缩 IIFE 产物，直接消费宿主 `react` 而不自带 React 副本。负责侧边栏图标（`sidebar.session.row.leading` / `trailing` / `hover`）、Composer 模型/思考强度/权限控件、`AcpStatusDock`、`AcpHeaderPill`、DSH 插件详情页配置表单（`plugin-settings.ts` → `plugins.bundle.config`）、Settings → General 独立后端状态分组卡片（`status.ts` → `settings.general.group`），以及按 `kind` 路由的 `tool.call.toolview`（终端、Diff、代码阅读、搜索、网页、问答与通用降级视图）。
- **`src/client/host-compat/`**：将所有依赖 DSH 宿主 UI 内部能力的接缝（`model-directory-bridge.ts`、`permission-slot-bridge.ts`、`context-projection-bridge.ts`、面向 ACP 对话与右侧边栏 Markdown 预览 `file://` 跳转的 `file-link-bridge.ts`、`preset-i18n-bridge.ts`、`ui-primitives.ts`、`error-boundary.ts`）隔离在能力探测与 `ErrorBoundary` 之后，保证宿主演进时平滑降级。

## 会话生命周期

1. 用户在新建会话时直接选择对应 ACP preset（`acp-<id>`）；DSH 及其他插件预设使用的原始模型选择器不暴露 `acp` 提供商。
2. `agent/created` / `agent-preset/selected` 将 `agent.model` 切至 `acp/<backend>` 并建立绑定，此时不启动 CLI。
3. 首次发送消息或打开会话选项时懒启动 CLI，完成 `initialize`（`experimentalAcpV2` 开启时优先协商 ACP v2 并自动回退 v1；关闭时锁定 v1）后按能力执行 `session/resume` 或抑制回放的 `session/load`，不可恢复时回退 `session/new`。
4. 文本与思考流映射为标准 assistant 增量；ACP 工具调用镜像为 `acp_tool` 并等待 ACP 完成状态；ACP v2 后台终端与任务镜像至 DSH `ctx.jobs`；权限请求走 `ctx.approval.request()`，表单提问走 `ctx.userQuestions`。
5. 当不存在活跃后台任务时，空闲超时回收子进程但保留持久化 ACP session ID；归档或卸载插件时取消活动回合、冲刷未决权限、结算后台任务并关闭全部 CLI 进程。

## 安全与保真边界

- **不受 DSH sandbox 覆盖**：外部 ACP CLI 以 DSH Host 的用户权限运行。
- **凭据清洗**：`ctx.subprocess` 清洗 `DSH_*`、`DEEPSEEK_*` 以及匹配 `KEY`/`PASSWORD`/`SECRET`/`TOKEN` 的父进程变量；后端凭据仅来自 CLI 自身登录态或显式配置的 `backends.<id>.env`。
- **审批 fail-closed**：`ctx.approval` 不可用时权限一律回 `cancelled`；DSH 的 `allowed-once` 仅映射为 ACP `allow_once`，绝不静默升级为 `allow_always`；`cancel()` 与 `close()` 立即冲刷全部未决权限为 `cancelled`。
- **载荷上限与脱敏**：普通工具输入上限 16 KiB，结构化问题与工具结果上限 64 KiB，出站附件上限 7 MiB，入站 NDJSON 单行上限 8 MiB；stderr 诊断尾部对常见 API key 与 Bearer token 做脱敏。
- **双事实源边界**：DSH 会话日志记录用户可见的消息、思考、镜像工具卡/结果与审批；外部 CLI 自己的系统提示词、内部历史与压缩由后端自行维护。
