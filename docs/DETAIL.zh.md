# ACP Bridge — 功能与配置参考

[English](DETAIL.md) | 中文

`dsh-acp-adapter` 将外部 Agent Client Protocol（ACP）v1 及实验性 ACP v2 agent CLI —— **Codex CLI**、**Claude Code**、**Antigravity**、**OpenCode** 以及自定义 ACP CLI —— 接入 DeepSeek Harness（DSH），作为普通 DSH 会话使用。

各后端 CLI 的安装、登录与错误码排错见 [后端安装与授权指南](backend-setup.zh.md)；内部架构与扩展点说明见 [架构说明](architecture.zh.md)。

## DSH 中的使用入口

1. **新建会话的 preset 选择器**：新建会话时在 hero 区的 preset 选择器直接选择 `Codex CLI`、`Claude Code`、`Antigravity`、`OpenCode` 或自定义后端预设。预设介绍保持精简并跟随 DSH 当前界面语言（中/英）；未安装后端提示运行 `/acp-status` 查看安装指引。DSH 默认预设及其他插件预设使用的原始模型选择器不再展示 `acp` 提供商。
2. **插件 → ACP 桥接（`plugins.bundle.config`）**：在 DSH 插件详情页直接配置并热生效运行限制（`maxConcurrentSessions`、`catalogCacheTtlMs`）、常规选项（`includeBuiltins`、`registerPresets`、`registerBackendCommands`、`experimentalAcpV2`、`sidebarIconPlacement`、`shellPathProbe`、`debug`）及各后端启用开关、可执行路径、空闲回收时长与轮次无更新超时。
3. **Settings → General → ACP 后端**：查看已解析的可执行文件并点击**检测**执行 `initialize` 与登录状态读取，或在任意会话运行 `/acp-status`。

## 配置参考

默认 [`cordis.patch.yml`](../cordis.patch.yml) 开启 `includeBuiltins: true`。在 profile 的 `cordis.patch.yml` 中局部覆盖某个内置后端或新增自定义后端时，只需填写需要改动的字段，其余内置后端和默认值会自动继承。

### 顶层配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `includeBuiltins` | `true` | 自动启用全部内置后端（`codex`、`claude-code`、`antigravity`、`opencode`），并将 `backends` 中的配置按字段合并覆盖。 |
| `backends` | `{}` | 后端配置映射（键须匹配 `^[a-z0-9-]+$`）；`includeBuiltins: true` 时只需写覆盖项或自定义后端。 |
| `registerPresets` | `true` | 是否为每个启用的后端注册 `acp-<id>` 身份 preset。 |
| `registerBackendCommands` | `true` | 是否将当前 ACP 后端的斜杠命令（如 `/grill-me`）通过 `agent.ctx` 会话级作用域注入该会话的 `/` 菜单，并与 DSH 内置命令零冲突隔离。 |
| `experimentalAcpV2` | `true` | 优先协商实验性 ACP v2 协议（后端仅支持 v1 时自动平滑回退到 ACP v1），并将 ACP v2 与 ACP v1 后台终端/任务接入 DSH Session 面板（`ctx.jobs`）。 |
| `sidebarIconPlacement` | `trailing` | 侧边栏后端图标位置：`leading`（空闲时位于标题前）或 `trailing`（位于时间后）。 |
| `shellPathProbe` | `false` | 当 Desktop `PATH` 与常见目录均未找到 CLI 时，是否执行一次非交互登录 shell `PATH` 探测。 |
| `systemProxyFallback` | `true` | 当宿主进程与单后端配置中均未设置 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 时，自动继承已启用的 macOS 系统代理（`scutil --proxy`）给外部 ACP CLI。 |
| `maxConcurrentSessions` | `4` | 同时存活的外部 ACP CLI 进程上限（超出返回 `ACP_SESSION_LIMIT`）。 |
| `catalogCacheTtlMs` | `86400000` | 持久化模型/权限模式目录缓存有效期（毫秒，默认 24 小时；`0` 关闭持久缓存）。 |
| `debug` | `false` | 是否输出详细 ACP 协议与生命周期日志。 |

### 单后端配置项（`backends.<id>`）

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 设为 `false` 可禁用某个内置后端并隐藏其 preset。 |
| `label` | 内置值或 `<id>` | 在 preset 选择器和侧边栏悬停提示中显示的名称。 |
| `command` | 内置值（自定义必填） | 可执行文件名或绝对路径（`which <command>`）。 |
| `args` | 内置值或 `[]` | 传给 CLI 的参数数组，绝不经过 shell。 |
| `env` | 内置值或 `{}` | 在宿主清洗凭据后合并的显式环境变量（仍会过滤 `DSH_*` 与 `DEEPSEEK_*`）。 |
| `icon` | 内置值或 `<id>` | `codex`、`claude`、`antigravity`、`opencode` 或 `generic`（未知键回退 `generic`）。 |
| `presetId` | `acp-<id>` | 全局唯一的 DSH agent preset ID。 |
| `dialect` | `auto` | 可选方言覆盖（`auto`、`codex`、`claude-code`、`antigravity`、`opencode`、`generic`）。 |
| `startupTimeoutMs` | `20000`（OpenCode 为 `30000`） | ACP `initialize` 握手超时（毫秒）。 |
| `sessionSetupTimeoutMs` | `20000`（Antigravity 为 `35000`） | `session/new`、`session/resume` 或 `session/load` 超时（毫秒）。 |
| `promptTimeoutMs` | `600000` | 回合内连续无会话更新的超时时限（`0` 关闭）；等待审批与提问期间自动暂停计时，存在未结束的镜像工具调用期间自动放宽至兜底上限 `openToolTimeoutMs`（默认 60 分钟）。 |
| `cancelGraceMs` | `3000` | 发送 `session/cancel` 后回收 CLI 进程前的宽限时间（毫秒）。 |
| `idleTimeoutMs` | `600000` | 空闲 CLI 进程回收间隔；保留持久化 ACP session ID 以便后续恢复。 |
| `resume` | `auto` | `auto` 按后端能力恢复；`never` 每次开启全新 ACP 上下文。 |
| `resumeStrategy` | `resume-or-load-drop-replay` | 优先 `session/resume`，不可用时回退抑制回放的 `session/load`；或设为 `resume-only`。 |
| `authMethodId` | — | 可选：握手后主动调用 `authenticate` 的 ACP auth method ID。 |
| `authHint` | 内置值 | 在 `ACP_AUTH_REQUIRED` 与状态视图中展示的可操作登录提示。 |
| `installHint` | 内置值 | 找不到可执行文件时展示的安装命令。 |
| `docsUrl` | 内置值 | 在状态与诊断信息中展示的官方文档链接。 |

## 会话交互与界面行为

- **模型、思考强度、权限模式与扩展 `configOptions`**：Composer 控件、`AcpHeaderPill` 及 `/acp-model`、`/acp-effort`、`/acp-permissions`、`/acp-option`、`/acp-orchestrator` 展示后端确认的当前值，并按会话与后端持久化，在空闲回收、`--fresh` 重启与新建同后端会话时按依赖顺序级联重放；同名 Antigravity `Orchestrator` 预设会自动按变体消歧显示（`Orchestrator (Neon)`、`Orchestrator (Argon)`）。
- **后端专属斜杠命令零冲突透传**：开启 `registerBackendCommands: true` 后，每个 ACP 会话仅在其自身的 `agent.ctx` 作用域内动态注册后端斜杠命令（首次启动 CLI 前按工作区 `acp_bridge_cache` 或方言静态基线预热，连接后随 `available_commands_update` 实时同步）。无冲突命令（如 `/grill-me`、`/boost`、`/teamwork` 与工作区 Skills）直接以原名注册；与 DSH 客户端 `commandUi`（`/model`、`/file`）、宿主内置命令（`/plan`、`/compact`、`/goal`、`/feedback`、`/permission`、`/export`、`/timeline`）、`/acp-*` 或其他全局命令重名的条目自动注册为后端前缀别名（如 `/agy-plan`、`/agy-compact`、`/claude-compact`），触发时仍向后端发送原始 `/<命令>` 与附件。
- **Kind 感知原生工具视图与 5 态步骤卡**：镜像的 `acp_tool` 按 ACP `kind` 路由至 DSH 原生终端、Diff、代码阅读、搜索、网页、问答、`todo_write`（3 态清单）及紧凑 5 态步骤卡/`manage_task` 视图，并由 `ErrorBoundary` 兜底。
- **状态条、头部胶囊与套餐用量**：`AcpStatusDock` 在正常回合保持静默，仅在缺失 CLI、登录引导、暂停状态、套餐高水位预警（已用 `>= 85%` / 余量 `<= 15%`）或配额耗尽重置倒计时（带环形进度指示）以及 5 态 ACP `plan` / `update_steps` / `TodoWrite` / `update_plan` 进度（全部完成或跳过且无失败时自动收起）时展示；`AcpHeaderPill` 在 DSH 原生 `Menu` 内以分组**套餐用量**面板展示各模型池余量（`剩余 XX%`）、环形进度条、重置倒计时与本会话累计费用（`usage_update.cost`），在已用 `>= 80%` 时于胶囊外露紧凑余量徽标，并提供扩展 `configOptions` 切换、重启 CLI、重置上下文、暂停/恢复、刷新选项/套餐用量及一键复制脱敏诊断。**Settings → General → ACP 后端**（点击**检测**后）及 `/acp-usage`、`/acp-status` 亦可查看同款分组配额卡片与报表。
- **结构化提问**：ACP 表单提问渲染为 DSH 原生问答表单，并将厂商补充字段（Codex `user_note`、Antigravity `_other`、OpenCode `_custom`）折叠为原题的自定义文本入口。
- **附件**：图片和文件在发送前按握手 `promptCapabilities`（`image`、`embeddedContext`）与 7 MiB 出站预算校验；`/acp-interrupt`、`/acp-cmd` 及动态注册的后端斜杠命令均支持携带附件发送。
- **会话标题**：后端 `session_info_update.title` 通过 `ctx.sessionTitle.rename()` 写入（不推送标题的后端在首轮后执行 `session/list` 回退）；用户手动改名后不再被覆盖，且后端声明 `sessionCapabilities.title` 时回写 `session/set_title`。
- **后台任务与定时提示**：在 ACP v2 连接（`codex-acp` 2.12+、`claude-agent-acp`）以及经方言观测的 ACP v1 后台工具（Antigravity 后台 `run_command` / `schedule` / `manage_task` 配合严格白名单校验的 `.system_generated/tasks/task-*.log` 增量追踪，以及 Claude Code v1 后台 `Bash` / `TaskStop`）上，后台终端与后台任务均接入 DSH Session 面板原生 **Background jobs**（`ctx.jobs`），支持实时输出流并在后台任务（含 Antigravity 跨回合 `IsDaemon: true` 守护服务）运行期间暂停空闲回收。ACP 会话同时放行 DSH 原生 `/schedule`（`source.kind === 'schedule'`）。
- **Worktree 与空闲回收**：自动识别 linked Git worktree，在下一回合前同步 DSH Forge worktree 切换；当工作树目录被删除或归档自动清理时，通过只读 `workingDirectory.get()` 与 `working-directory/access` 守卫保留原工作树路径，使 DSH Forge 正常弹出「恢复工作树 / 在原项目中继续」交互而不提前重置 ACP 上下文；同时静默回收空闲 CLI 进程而不影响 DSH 历史记录（存在活跃后台任务时暂停回收）。

## 安全与保真概要

- 外部 ACP CLI 以 DSH Host 用户权限运行，**不受 DSH sandbox 覆盖**。
- 绝不向外部 CLI 传递 DSH 模型 API key、`DSH_*` 或 `DEEPSEEK_*` 变量。
- 审批严格 fail-closed（`allowed-once` 仅对应 `allow_once`；取消或关闭时立即将全部未决权限回写为 `cancelled`）。
- DSH 会话日志记录用户消息、助手文本/思考、镜像工具卡片/结果与审批；外部 CLI 的系统提示词与私有历史由后端自行管理。

## 排错速查

| 现象 | 处理 |
|---|---|
| 不确定哪个后端未安装或未登录 | 运行 `/acp-status`，或打开 **Settings → General → ACP 后端**。 |
| `ACP_BINARY_NOT_FOUND` | 按 [后端安装与授权指南](backend-setup.zh.md) 安装 CLI，或用 `which <command>` 的绝对路径覆盖 `command`。 |
| `ACP_AUTH_REQUIRED` | 按报错中的登录命令执行，或在 `backends.<id>.env` 显式配置 API key。 |
| `ACP_QUOTA_EXCEEDED` | 后端套餐窗口或 API 速率限制已耗尽；运行 `/acp-usage` 查看重置倒计时，或使用 `/acp-model` 切换模型。 |
| Claude Code 在 macOS Desktop 登录失败 | 在 `backends.claude-code.env` 中显式设置 `CLAUDE_CODE_OAUTH_TOKEN` 或 `ANTHROPIC_API_KEY`。 |
| `ACP_PROTOCOL_ERROR` | 避免用 `npx` 包装导致下载日志混入 stdout，改用固定二进制。 |
| `ACP_RESUME_UNAVAILABLE` | 后端拒绝恢复；下一轮会新建 ACP 上下文，DSH 历史仍在。 |
| `ACP_SESSION_LIMIT` | 调大 `maxConcurrentSessions`，或关闭/归档其他 ACP 会话。 |
| 回合疑似卡住 | 运行 `/acp-doctor`、开启 `debug: true`，或通过 `/acp-restart` 重启进程。 |

## 更新与卸载

从 npm 安装 `dsh-acp-adapter` 后，可在 DSH 中打开 **插件 → ACP 桥接**（或在**插件**列表页点击**刷新**）自动检测新版本并原地一键更新。若当前 profile 曾通过早期包名 `@local/dsh-acp-bridge` 安装，可执行 `dsh plugin --profile <profile> remove @local/dsh-acp-bridge && dsh plugin --profile <profile> add dsh-acp-adapter` 平滑切换，历史会话映射（`acp_bridge`、`acp_bridge_cache`）与 `id: acp-bridge` 配置均完整保留。

通过 DSH 插件管理器移除，或运行 `dsh plugin --profile <profile> remove dsh-acp-adapter`。卸载时插件会拒绝新请求、取消活动回合、关闭全部 CLI 子进程、注销 preset 与 `acp` projection，并关闭存储域（保留磁盘映射便于后续重装恢复）。
