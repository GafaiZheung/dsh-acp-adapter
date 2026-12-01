# ACP Bridge — 外部 ACP agent CLI 接入 DeepSeek Harness

`@local/dsh-acp-bridge` 把 **外部 ACP (Agent Client Protocol) v1 agent CLI** —— Codex CLI、Claude Code、OpenCode（`opencode acp`）、Antigravity CLI（`agy`）等 —— 接入 DeepSeek Harness（DSH），让它们作为**普通 DSH 会话**出现在侧边栏、聊天时间线与审批流程中，并按后端显示不同的 CLI 图标。

一句话架构：**不替换 `AgentFactory`，不新增 session 事件，也不做 subagent**；把 ACP 注册成自定义 `LlmAdapter`（provider `acp`），由 DSH 标准 agent loop 继续拥有会话；ACP 的工具调用镜像成 `acp_tool`，权限请求映射到 `ctx.approval`，会话身份用 agent preset 标记，侧边栏图标从 `acp` session projection 读取。

---

## 它提供什么

| 能力 | 实现 |
|---|---|
| ACP v1 客户端 | 自研零运行时依赖的 NDJSON JSON-RPC 2.0 客户端（`src/acp/`），`@agentclientprotocol/sdk` 只用于测试对照 |
| 会话路由 | provider `acp`，model = backend id（`codex` / `claude-code` / `antigravity` / `opencode`） |
| 会话身份 | 每个可用后端一个 agent preset（`acp-codex`…，`plugins: []`） |
| 侧边栏图标 | `acp` session projection + `sidebar.session.row.trailing` / `sidebar.session.row.hover` 两个 slot |
| 工具展示 | ACP `tool_call` → DSH `tool/call`（工具名固定 `acp_tool`，仅镜像不执行） |
| 权限 | `session/request_permission` → `ctx.approval.request()`，严格 fail-closed |
| 恢复 | `session/resume`（无回放）或 `session/load`（抑制回放）后继续对话；映射记录在插件自己的 storage domain |
| 标题 | 优先采用后端 `session_info_update.title`；后端不推送时回退 `session/list`（best-effort），最后保留本地首条用户标题 |
| 安装/登录引导 | 统一的 `BackendSetup` 元数据驱动 preset/模型描述、`/acp-status`、Settings 状态行和错误提示 |
| 进程管理 | 每 DSH 会话一个 CLI 进程，懒启动、空闲回收、archived 立即关闭、stdin-EOF-first 4 级 teardown |

---

## 安装

bundle 结构：Host 入口 `index.js`，Client 入口 `client.js`，`cordis.patch.yml` 提供默认后端配置。

### 方式 A：插件管理器（推荐）

在 DSH 内用插件管理器安装本目录（bundle 的绝对路径）。安装后需要重启宿主以加载新的 JS generation。

### 方式 B：手动安装到某个 profile

```bash
# 以隔离 profile 为例；替换 <profile> 为你自己的 profile 名
dsh plugin --profile <profile> add /absolute/path/to/dsh-acp-adapter
```

> 不要手写 profile 的 `package.json` 或 `cordis.patch.yml`；让 launcher/插件管理器管理 bundle 层。

### 前置：安装并登录后端 CLI

完整的分后端安装、登录、PATH、Keychain 和验证说明见 [后端安装与授权指南](backend-setup.md)。速查：

```bash
npm install -g @agentclientprotocol/codex-acp          # codex-acp
npm install -g @agentclientprotocol/claude-agent-acp   # claude-agent-acp
curl -fsSL https://antigravity.google/cli/install.sh | bash  # agy
curl -fsSL https://opencode.ai/v2/install | bash       # opencode 2.x
```

- Codex：`codex login`（或 `codex login --device-auth`），或在 backend `env` 配置 `CODEX_API_KEY` / `OPENAI_API_KEY`。
- Claude Code：`claude auth login` 或 `claude-agent-acp --cli auth login --claudeai`；也可用 `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN`。macOS GUI 读不到 Keychain 时优先用 backend `env` 显式 token。
- Antigravity：`agy acp --login`（或交互式 `agy`），或配置 `GEMINI_API_KEY`。
- OpenCode：`opencode auth login`，用 `opencode auth list` / `opencode models` 确认凭据和模型。

**认证变量必须显式写在 backend `env` 里**：DSH 的 `ctx.subprocess` 会清洗父进程中匹配 `/KEY|PASSWORD|SECRET|TOKEN/i` 的变量和全部 `DSH_*` 变量；CLI 自身的登录态（`HOME` 保留）不受影响。

### 状态检查

插件启动时会解析每个启用后端的可执行文件，结果用于 preset/模型描述和 `/acp-status`。设置页的“ACP 后端”行提供同一份状态；“检测”会显式启动后端做 initialize，并在后端声明 `agentCapabilities.auth.status` 时读取登录状态。`/acp-status check [backend]` 等价于该深检。

---

## 在 GUI 里怎么选后端

装好后有三种入口，任选其一：

1. **New Session 的 preset 控件（推荐）**：新建会话，在 hero 区（输入框上方）当前 preset 控件里选择 `Codex CLI` / `Claude Code` / `OpenCode` / `Antigravity`。插件会为每个启用的后端注册一个 `acp-<id>` 空 preset；选中后会话即绑定该后端，首轮按需启动 CLI，侧边栏显示对应图标（`acp` projection）。
2. **模型选择器**：模型菜单里的 `ACP bridge` 分组 → 选具体后端模型（model id 就是后端 id）。即使没有选 ACP preset，插件也会在首轮自动 `ensureAttached`，无需额外操作。
3. **Settings → Agent presets**：能看到自定义 preset 分组；默认项由 DSH 的 preset registry 管理，插件只注册身份、不改默认选择。

未安装某个后端 CLI 时，它的 preset **仍会出现在列表里**，描述直接包含安装命令和登录命令；模型选择器描述会标注 `not installed`。发送消息仍会得到带安装命令的错误，而不是静默消失。安装 CLI 后重启 DSH 即可使用。也可以随时运行 `/acp-status`，或打开 Settings → General → ACP 后端查看状态。

> Desktop 的 GUI 进程 PATH 往往比终端窄。若 `which codex-acp` 有输出但插件仍报找不到，请在 profile 的 `cordis.patch.yml` 中用绝对路径覆盖 `acp-bridge.config.backends.<id>.command`（`config` 整体替换，记得写全其他后端）。

---

## 配置

`cordis.patch.yml` 默认启用四个后端；命令解析失败的后端启动时记 warning，但其 preset 仍会注册（描述标注未安装），因此“先启用、后安装 CLI”是安全的，也便于在 GUI 里发现入口。配置字段：

| 字段 | 默认 | 说明 |
|---|---|---|
| `backends[id].command` | 必填 | 可执行文件；Desktop 下建议绝对路径（`which codex-acp`） |
| `args` | `[]` | 参数数组，永不经过 shell |
| `env` | `{}` | 显式环境覆盖；`DSH_*` / `DEEPSEEK_*` 会被插件再次过滤 |
| `icon` | 内置后端使用对应徽标，其余按 backend id 匹配 | 可选 `codex`、`claude`、`antigravity`、`opencode`、`generic`。未知键使用通用徽标 |
| `presetId` | `acp-<id>` | 全局唯一 |
| `startupTimeoutMs` | `20000` | initialize 握手 |
| `sessionSetupTimeoutMs` | `20000` | `session/new` / `resume` / `load` |
| `promptTimeoutMs` | `600000` | 当前 ACP 回合连续无更新的时限。等待提问或审批时暂停。`0` 表示由后端自行管理超时 |
| `idleTimeoutMs` | `600000` | 空闲 CLI 回收（保留 ACP session id 以便下轮 resume） |
| `resume` | `auto` | `never` 表示每轮新上下文 |
| `resumeStrategy` | `resume-or-load-drop-replay` | 无 `resume` 能力时是否用 `session/load` 并抑制回放 |
| `authMethodId` | – | 需要主动 `authenticate` 时使用 |
| `authHint` | 内置 | `ACP_AUTH_REQUIRED`、状态行和 `/acp-status` 里的可操作登录提示 |
| `installHint` | 内置 | 可执行文件找不到时显示的安装命令 |
| `docsUrl` | 内置 | 状态/错误里的官方文档链接 |
| `registerPresets` | `true` | 全局：是否注册 agent preset |
| `maxConcurrentSessions` | `4` | 同时存活的 CLI 进程上限，超出时 `ACP_SESSION_LIMIT` |
| `debug` | `false` | 详细日志 |

### 添加自定义后端

```yaml
backends:
  my-agent:
    enabled: true
    label: My Agent
    command: /usr/local/bin/my-agent-acp
    args: []
    icon: generic
    authHint: 'Run `my-agent login` first.'
```

backend id 必须匹配 `^[a-z0-9-]+$`，preset id 不能重复。OpenCode 已内置为 `acp-opencode`，其安装、默认配置覆盖、能力映射与验收清单见 [OpenCode ACP 接入指南](opencode-acp-integration.md)。

---

## 后端矩阵（实测状态见 §验证）

| backend | 真实命令 | ACP 版本 | resume | close | 认证 | 本机可用 |
|---|---|---|---|---|---|---|
| codex | `codex-acp`（桥接 `codex app-server`） | v1 | ✅ | ✅ | `codex login` / `CODEX_API_KEY` | 需安装 `codex-acp` |
| claude-code | `claude-agent-acp` | v1（`CLAUDE_AGENT_ACP_PROTOCOL=v1`） | ✅ | ✅ | `claude auth login` / `claude-agent-acp --cli auth login --claudeai` / `ANTHROPIC_API_KEY` | 需安装 |
| antigravity | `agy acp` | v1 | ✅ | ✅ | `agy acp --login` / `GEMINI_API_KEY` | 需安装 `agy` |
| opencode | `opencode acp` | v1 | ✅（声明） | ✅（声明） | `opencode auth login` | 需安装 OpenCode 2.x；本机仅 App 内置、PATH 未安装，待用户实测 |

> `codex` CLI 本身**没有** `codex acp` 子命令；`claude` CLI 也**没有** `--acp`。请使用官方 ACP 适配包。OpenCode 2.x 则**自带** `opencode acp`。

---

## 安全与权限

**最重要的事实：ACP CLI 以 DSH Host 的用户权限运行，DSH 的 sandbox 不覆盖它。** 插件不做这些事：

- 不传递 DSH 的模型 API key、`DSH_*` 变量或 profile 秘钥；
- 不绕过 `ctx.approval`：审批链不可用时一律 **fail-closed**（回答 `cancelled`，turn 取消）；
- 不把一次授权静默升级为永久放行：`allowed-once` **只**匹配 ACP `allow_once`；只有 `allow_always` 时降级为 reject / cancelled；
- 不在 `cancel()` / `close()` 时留下未决权限：所有 pending `session/request_permission` 立即回写 `{ outcome: { outcome: 'cancelled' } }`（ACP v1 MUST）；
- 控制面（permission / tool-update）永不排队在数据面（text/thought）之后：`acp_tool` 等待工具结果时不会死锁；
- 普通工具的输入展示上限为 16 KiB，结构化问题和工具结果分别为 64 KiB。ACP 附件请求上限为 7 MiB，包含 Base64 和 JSON 开销。入站 NDJSON 单行上限为 8 MiB。
- 错误诊断中的 stderr 尾部会脱敏（`sk-*`、`AIza*`、`Bearer …`、`api_key=…`）。

---

## 保真性边界（必须知道）

DSH 的架构原则是“模型可见的必须可记录”。

- **DSH 层**：用户消息、assistant 文本/思考、工具卡片、工具结果、审批、turn/step 全部是标准 session 事件；replay / fork / search / archive 正常工作。
- **ACP 层**：CLI 自己的上下文、内部工具执行细节、plan/mode、token 统计不在 DSH 日志里；ACP session id 存在插件 storage。

ACP 后端独立管理系统提示词、历史和工具上下文。桥接层从 DSH 当前回合入队并获准的原始用户消息提取文本和附件。工具续步根据 DSH 回合与 ACP 流的关联接收剩余事件。DSH 的镜像工具结果用于展示，`repeat-tool-reminder` 等宿主提示不会作为用户输入发送，也不会引发 ACP 续步重发。暂停和打断仍由 DSH 操作入口触发，ACP 客户端负责完成取消或恢复。
- Adapter 发送当前回合的用户文本和已准入的附件。文件引用从当前用户消息恢复，支持嵌入的后端收到 `resource`，可访问宿主文件的后端可以收到 `resource_link`。
- 因此 `request/header` 描述的是 DSH 的 provider call，而不是 ACP 的完整 prompt；这是本方案有意接受的偏差。为降低风险，ACP 会话会调用 `tools.restrict({ allow: ['acp_tool'] })`，让请求头只声明镜像工具。

### ACP 会话操作

- `/acp-status` 可在任意会话运行；不带参数读取缓存，`refresh` 重新解析可执行文件，`check [backend]` 启动后端做 initialize 并读取可选 auth 状态；`/acp-doctor` 进一步汇总当前会话 FSM 状态、已选项快照与最近 5 条脱敏诊断记录。
- `/acp-model`、`/acp-effort`、`/acp-permissions` 使用 `binding.selectOption()` 修改并同步持久化到 `acp_bridge` 会话记录及 `acp_bridge_cache` 后端偏好，支持在恢复/`--fresh` 重启与新建同后端会话时自动重放。
- `/acp-restart [--fresh]` 重启底层 CLI 进程（`--fresh` 重新建立 ACP 上下文同时保持用户所选模型/思考强度/权限模式）；`/acp-cmd` 可查看与发送 `available_commands_update` 广告的后端斜杠命令。
- Composer Dock 与 Header Pill：通过 Typert `acpComposer/subscribeSession` 实时流推送工具标题、计划进度条（`plan`）、连接态与降级通知；当宿主不支持自定义流时自动退回受运行态约束的轮询机制。
- `/acp-pause` 保留 DSH 队列和历史，并结算活动回合。`/acp-resume` 唤醒队列。`/acp-interrupt 消息` 走取消后下一轮优先发送的路径。
- ACP 表单模式的提问映射到 DSH 原生问答。取消关联回合时撤回表单，提交结果回传同一反向 RPC。用户答案不会作为单独的聊天消息写入历史。
- Codex 在选项题中声明的可选 `user_note` 使用同一道 DSH 问题的原生文本入口。只选选项即可提交。填写自定义答案时，桥接层把文本写回 Codex 对应的补充字段。
- Antigravity 的可选 `_other` 字段通过题目 ID 和描述关联到原题。单选和多选保留各自的选项 ID，填入的文本单独回传给 Antigravity 的 `_other` 字段。
- OpenCode 的可选 `_custom` 字段通过后缀、标题和描述关联到原题，填入的文本使用同一道 DSH 问题的原生文本入口，并回传给 OpenCode 的 `_custom` 字段。单选时由 OpenCode 用文本替换所选选项，多选时追加到所选选项。
- 图片需要该 ACP 连接支持 `image`。普通输入遇到后端不支持的附件时，会话显示发送错误。在 `/acp-interrupt` 中，附件预检发生在当前回合取消前。
- 侧栏使用透明图标。Codex 使用带有终端符号的产品图形，Claude Code 使用 ACP Registry 的图形，Antigravity 使用 Google 发布的彩色与白色标志，OpenCode 使用其官方方形标记的浅色/深色变体。图标随 DSH 当前浅色或深色主题切换。 [Codex 图形来源](https://github.com/lobehub/lobe-icons/blob/master/packages/static-svg/icons/codex.svg) · [Claude Code 图标](https://github.com/agentclientprotocol/registry/blob/main/claude-acp/icon.svg) · [Antigravity 官方图标](https://antigravity.google/press) · [OpenCode](https://opencode.ai/)

### 会话标题同步

- ACP v1 的 `session_info_update.title` 是 agent → client 的稳定通知。`AcpNormalizer` 在普通回合和 `session/load` 回放期间都会读取标题；回放的其他内容仍然抑制。
- Bridge 使用 DSH 的 `ctx.sessionTitle.rename()` 写入持久 `session/title` 事件。该 API 会规范化、截断并 pin 标题，因此 DSH 内建的标题生成不会随后覆盖后端标题。
- 记录最近一次写入的 `eventSeq`：相同标题去重；如果当前标题来自用户且 eventSeq 不是 bridge 写入的那次，则判定为用户手动改名，后续后端标题不再覆盖。
- 首次 prompt 结束后若没有收到标题推送，会尝试一次 `session/list`（2 秒后重试一次）匹配当前 ACP session id；这是 best-effort，覆盖只维护列表标题的后端（OpenCode 2.4.2 实测未推送标题）。
- 用户手动改名时，如果后端声明 `sessionCapabilities.title`，Bridge 在进程存活时调用 `session/set_title`；没有 live client 时把标题挂起，下次握手/打开会话时发送。不支持该能力的后端直接跳过，不强行调用。
- Codex ACP 2.12.0 已实测推送标题并声明 `session/set_title`；Claude Agent ACP 0.99.1+ 的源码确认会转发/生成标题；Antigravity 1.5.17 二进制包含标题更新；OpenCode 走 `session/list` 回退。

---

## 生命周期

1. 新建会话时选择 `Codex CLI` 等 preset → 创建普通 root session。
2. `agent/created` 串行监听把 model selection 切到 `provider=acp, model=<backend>`，并 attach binding；**不 spawn**。
3. 首次发送或打开会话配置时按需启动 CLI，先执行 `initialize`，再创建或恢复会话。
4. ACP 文本/思考 → assistant message；`tool_call` → `acp_tool` 卡片 → 工具结果 → 继续同一个 ACP prompt。
5. 空闲超时回收进程（保留映射）；archive 立即关进程；unarchive 后下一轮 resume；插件卸载关闭全部进程。

---

## 排错

| 现象 | 处理 |
|---|---|
| 不确定哪个后端未安装/未登录 | 运行 `/acp-status`，或打开 Settings → General → ACP 后端；不要等到选 preset 后报错 |
| preset 选择器里没有后端 | 该后端 `command` 解析失败（启动日志有 warning）。安装 CLI 或改绝对路径后重启 |
| `ACP_BINARY_NOT_FOUND` | 按错误中的安装命令；`which <command>`；Desktop 应用 PATH 通常比终端窄，建议绝对路径 |
| `ACP_AUTH_REQUIRED` | 按错误里的 `authHint` 登录，或在 backend `env` 显式配置 API key；`/acp-status check` 可提前发现 |
| `ACP_START_TIMEOUT` | CLI 版本不兼容或启动过慢；检查 stderr 尾部诊断 |
| `ACP_PROTOCOL_ERROR` | CLI 吐了非法 JSON（常见于用 `npx` 包装：npx 的下载提示破坏 NDJSON）。安装固定二进制 |
| `ACP_RESUME_UNAVAILABLE` | 后端不支持 resume/load；下一轮开启新 CLI 上下文（DSH 历史仍在） |
| `ACP_SESSION_LIMIT` | 调大 `maxConcurrentSessions` 或关闭其他 ACP 会话 |
| 会话没有图标 | 图标只对 ACP preset 会话出现；刷新页面确认 `projectionValues.acp` 存在 |
| 后端标题没有出现在侧边栏 | 后端可能只维护 `session/list` 标题；首轮后等 2–5 秒。OpenCode 2.4.2 不一定推送 `session_info_update`。用户手动改名后后端标题会停止覆盖 |
| 轮次卡住/无响应 | 运行 `debug: true` 查看协议帧与 stderr 尾部；取消应 3 秒内结束 turn |

---

## 验证

完整命令、通过/跳过项、真实 CLI 版本与 capability 快照见 [`test/acp-smoke/RESULTS.md`](../test/acp-smoke/RESULTS.md)。分层命令：

1. **Layer 1**：`pnpm run test:unit` — `src/acp/` 纯逻辑 + Host 适配层单测（161）。
2. **Layer 2**：`pnpm run test:contract` — `StdioAcpClient` × `test/fake-acp.mjs` 覆盖 T1–T16 + 标题/auth 契约，含无孤儿进程断言与 ACP SDK schema 出站校验（39）。
3. **Layer 3**：`pnpm run test:layer3` — 隔离 `DSH_HOME` 中的真实 DSH host（base+headless 组合 + 测试 preset registry/approval answerer/driver），73 项检查全部通过（空 preset、roster、`agent.model.select()`、pre-tool approval、标准事件、replay、archive/dispose、storage 持久化、真实 profile 未改动）。
4. **Layer 4**：`npx tsx test/acp-smoke/smoke.mjs [backend…]` — S0–S8 真实 backend smoke；`probe.mjs` 为单 backend 快速探针。

### 实测发现（已在实现中处理）

- 旧版提示 `session/prompt timed out after 600000ms` 指回合总耗时，单凭该提示无法判断当时是否在等用户。新版收到当前会话更新后重新计时，提问和审批等待结束后恢复计时。持续无更新时发送 `session/cancel` 并回收进程，下次发送按后端能力恢复上下文。提问诊断只记录收到、结束与结果类型。
- `codex-acp 2.10.0` 在 `session/cancel` 之后可能接受新的 `session/prompt` 却永不响应。Binding 在 cancelled prompt 结算后 250ms 主动回收 CLI 进程，下一轮重新 `initialize` + `resume`，避免 turn 被拖到 prompt 超时。
- `claude-agent-acp 0.110.1` 在 `initialize` 中声明 `sessionCapabilities.resume`，但跨进程 `session/resume` 返回 `-32002 Resource not found`；客户端把它映射为可恢复的 `ACP_RESUME_UNAVAILABLE`，binding 会记 warning 并新建 ACP 会话（DSH 历史不受影响）。
- 某些后端（本机 `hermes-acp 0.19.0`）在 `session/new` 时写自身日志目录；若宿主进程受文件沙箱限制，会得到 `-32603`。这是运行环境限制，不是协议不兼容。

---

## 卸载

通过插件管理器禁用/移除本 bundle。插件 disposer 会：拒绝新流 → 取消活动 prompt → 关闭全部 CLI 进程 → 释放 presets 与 projection → 关闭 storage domain（保留映射文件，便于重新安装后 resume）。
