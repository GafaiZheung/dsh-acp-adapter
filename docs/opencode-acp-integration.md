# OpenCode ACP 接入指南

把 [OpenCode](https://opencode.ai/)（`opencode acp`）作为第四个 ACP 后端接入 `@local/dsh-acp-bridge`，让它和 Codex CLI、Claude Code、Antigravity 一样，以**普通 DSH 会话**出现在侧边栏、聊天时间线和审批流程里。

> 适用版本：OpenCode 2.x（`opencode acp`，ACP v1）+ dsh-acp-adapter `0.1.0` / DSH `0.2.2-rc.5`。  
> **状态：OpenCode 已作为第四个后端内置。** `src/acp/presets.ts` 的 `BUILTIN_BACKENDS`、`cordis.patch.yml` 默认配置、client 图标和 smoke 目录都已包含 `opencode`；安装 OpenCode CLI 后无需额外配置即可在 preset / 模型选择器里看到 `OpenCode`。backend 配置仍可按 §2.2 覆盖（绝对路径、超时、resume 等）。  
> **实测状态：** 本文的 OpenCode 协议行为来自 OpenCode 官方 ACP 文档（见 §9），并与 bridge 源码逐项对照；本机 `opencode` 2.4.2 可启动 ACP probe，但回合中未观察到 `session_info_update.title`，标题走 `session/list` 回退。完整真实模型 smoke 和 GUI 兼容性仍按 §6 自测。

---

## 1. 接入前检查

| 项目 | 要求 | 检查方式 |
|---|---|---|
| OpenCode CLI | 2.x，且包含 `acp` 子命令 | `opencode --version`、`opencode acp --help` |
| 登录 | OpenCode 自己保存的 provider 凭据 | `opencode auth list`；必要时 `opencode auth login` |
| 模型 | 当前项目目录下至少一个可用模型 | `opencode models`；在 TUI 里能正常对话 |
| 可执行路径 | Desktop 建议绝对路径 | `which opencode` |
| DSH | bridge 已安装并启用 | 设置 → 插件，或 profile 的 bundle 配置 |

### 1.1 安装 OpenCode 2

按官方文档任选一种方式（**包名和二进制名在不同大版本间有变化，以 `opencode acp --help` 为准**）：

```bash
# 官方安装脚本
curl -fsSL https://opencode.ai/v2/install | bash

# Homebrew
brew install anomalyco/tap/opencode-v2

# npm
npm install -g @opencode/cli
```

安装后确认：

```bash
which opencode
opencode --version
opencode acp --help
```

`opencode acp` 是一个 **stdio ACP v1 server**：从 stdin 读取 NDJSON JSON-RPC，向 stdout 写协议消息；直接运行它会看起来“卡住”，这是正常的，应该由 ACP client（本 bridge）启动。

> macOS 的 OpenCode.app 自带 `/Applications/OpenCode.app/Contents/Resources/opencode-cli`，但不会自动把 `opencode` 加进 PATH。若 `which opencode` 为空，可在 backend `command` 里直接写这个绝对路径（并确认 `opencode-cli --version` 与 `opencode-cli acp --help` 可用）。

### 1.2 登录与模型

OpenCode 使用它自己的 provider 凭据，**不是** DSH 的 DeepSeek 凭据：

```bash
opencode auth login
opencode auth list
opencode models
```

- `opencode auth login` 是交互式流程；也可以直接指定 provider，例如 `opencode auth login anthropic`。
- `opencode models` 列出当前可用的 `provider/model`。ACP 的 `session/new` 使用**会话 cwd 所在目录的默认模型和 primary agent**；至少要保证该目录能正常使用一个模型。
- bridge 不会把 DSH 的模型 API key 或 `DEEPSEEK_*` 变量传给 OpenCode；OpenCode 通过自己的登录态/config 取模型凭据。

> Desktop 进程的 PATH 通常比终端窄。若 `which opencode` 有输出但 bridge 报找不到，请把 `which opencode` 的**绝对路径**写进 backend `command`。

---

## 2. 默认配置与覆盖

### 2.1 内置默认配置

`cordis.patch.yml` 默认已经包含以下 backend，无需手工添加：

```yaml
  opencode:
    enabled: true
    label: OpenCode
    command: opencode
    args: ['acp']
    icon: opencode
    startupTimeoutMs: 30000
    promptTimeoutMs: 600000
    idleTimeoutMs: 600000
    resume: auto
    resumeStrategy: resume-or-load-drop-replay
    authHint: 'Run `opencode auth login` in a terminal first.'
```

安装 OpenCode 后（`which opencode` 有输出）重启 DSH，即可在 New Session 的 preset 列表看到 `OpenCode`。CLI 未安装时 preset 仍会注册，描述直接给出安装/登录命令；首次发送也会给出带命令的错误提示。

字段说明：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 关闭时该 backend 不注册 preset、不参与路由 |
| `label` | `OpenCode` | preset 选择器和侧边栏悬停提示显示的名字 |
| `command` | `opencode` | 可执行文件；Desktop 建议覆盖为 `which opencode` 的绝对路径 |
| `args` | `['acp']` | 参数数组，永不经过 shell |
| `icon` | `opencode` | 内置图标；也可选 `codex` / `claude` / `antigravity` / `generic` |
| `startupTimeoutMs` | `30000` | OpenCode 首次启动会拉起自己的私有 server，留足握手时间 |
| `sessionSetupTimeoutMs` | `20000`（插件默认） | `session/new` / `resume` / `load` 的时限 |
| `promptTimeoutMs` | `600000` | 回合内**连续无 session update** 的时限；等待审批/提问时暂停计时 |
| `idleTimeoutMs` | `600000` | 空闲 CLI 回收；保留 ACP session id，下轮可 resume |
| `resume` | `auto` | 让 OpenCode 的 `session/resume` / `session/load` 生效 |
| `resumeStrategy` | `resume-or-load-drop-replay` | 优先 `session/resume`；必要时 `session/load` 并抑制历史回放 |
| `authHint` | 登录提示 | 出现 `ACP_AUTH_REQUIRED` 时显示 |

### 2.2 覆盖默认值 / 追加到现有配置

`config` 是**整体替换**，不是深度合并。如果 profile 已经覆盖了 `acp-bridge.config`，请保留所有想用的后端，并把 `opencode:` 写全：

```yaml
        backends:
          codex:
            # ... 现有配置 ...
          claude-code:
            # ... 现有配置 ...
          antigravity:
            # ... 现有配置 ...
          opencode:
            enabled: true
            label: OpenCode
            # Desktop 建议写 `which opencode` 的绝对路径
            command: /Users/you/.local/bin/opencode
            args: ['acp']
            icon: opencode
            startupTimeoutMs: 30000
            sessionSetupTimeoutMs: 30000
            promptTimeoutMs: 600000
            idleTimeoutMs: 600000
            resume: auto
            resumeStrategy: resume-or-load-drop-replay
            authHint: 'Run `opencode auth login` in a terminal first.'
```

保存后重启 DSH。backend id 必须匹配 `^[a-z0-9-]+$`；preset id 为 `acp-opencode`。

### 2.3 可选项

**排障日志**：OpenCode 官方建议在 `acp` 前加 `--print-logs`，把 ACP 和私有 server 日志写到 stderr，stdout 仍然只走协议：

```yaml
        args: ['--print-logs', 'acp']
```

只在排障时开启；平时日志会明显变多。

**认证方法**：OpenCode 默认只提供 `opencode-login` 这一个 auth method，并且 `authenticate` 只接受该方法、不收集凭据。bridge 默认不会主动调用 `authenticate`，因为前置的 `opencode auth login` 已经完成登录；一般**不需要**配置 `authMethodId`。如果确实要显式调用，可加 `authMethodId: opencode-login`，但不要指望它代替 `opencode auth login`。

**环境变量**：通常不需要。如果必须给 OpenCode 传 provider key，写在 backend `env` 里；bridge 会过滤 `DSH_*` / `DEEPSEEK_*`，避免 DSH 身份泄漏给外部 CLI。更推荐直接用 OpenCode 自己的 `opencode auth login`，不要把长期密钥写进 `cordis.patch.yml`。

**并发**：bridge 为**每条 DSH 会话**启动一个 `opencode acp` 进程；OpenCode 官方说明每个 `opencode acp` 会启动自己的私有 server，不复用共享后台服务。因此 `maxConcurrentSessions` 应按机器内存调整（默认 4 通常合理）。

---

## 3. 在 GUI 里使用

装好并重启后，有三个入口，任选其一：

1. **New Session 的 preset（推荐）**：在 hero 区选择 `OpenCode`，创建普通 root session。bridge 会把 model selection 切到 `provider=acp, model=opencode`，但**不会立即 spawn**；首次发消息才懒启动 `opencode acp`。
2. **模型选择器**：选择 `ACP bridge → OpenCode`。即使没有先选 preset，bridge 也会在首轮自动 attach 到该 backend。
3. **Settings → Agent presets**：能看到 `OpenCode` 这个身份 preset；它只携带 backend 身份，不改变 DSH 的默认 preset。

首次使用时会按需执行：

```text
spawn `opencode acp`
  → initialize (ACP v1)
  → session/new { cwd, mcpServers: [] }
  → session/prompt
```

CLI 未安装时，preset 仍会出现在列表里，描述直接给出安装/登录命令；首次发送会得到可操作的安装错误，而不是静默消失。

### 3.1 常规操作

| 操作 | 行为 |
|---|---|
| 模型 | `/acp-model` 打开 OpenCode 的 `model` 选项（值形如 `provider/model`）；也可在模型选择器里切换。带 variant 的模型会同时提供思考强度档位 |
| 权限模式 | `/acp-permissions` 选择 OpenCode 的 `mode`（可见的 primary agent） |
| 暂停/恢复 | `/acp-pause` 结算当前回合并保留队列；`/acp-resume` 恢复派发 |
| 中断并插话 | `/acp-interrupt 新消息`：取消当前 ACP 回合，把这条消息安排到下一轮 |
| 停止 | DSH 原有停止按钮 → `session/cancel`；OpenCode 正常返回 `stopReason: cancelled` |
| 附件 | 通过输入框附件入口导入图片/文件；OpenCode 声明支持 `image` 和 `embeddedContext`，bridge 按握手能力转发 |
| 结构化提问 | OpenCode 的 `elicitation/create` 表单映射为 DSH 原生问答表单；`_custom` 补充字段折叠为原题的文本入口 |
| 审批 | OpenCode 的 `session/request_permission` 映射为 DSH 审批弹窗 |

会话标题优先采用 ACP 的 `session_info_update.title`。OpenCode 2.4.2 实测没有在回合中推送标题，因此 bridge 会在首轮结束后做一次 `session/list` 回退；若 OpenCode 已在列表里持久化标题，DSH 会采用，否则保留本地首条用户文本标题。用户手动改名后，后端标题不再覆盖。也可以运行 `/acp-status` 查看安装/登录状态。

---

## 4. 能力映射

OpenCode 的 `initialize` 响应（官方文档）声明了这些关键能力：

```json
{
  "loadSession": true,
  "mcpCapabilities": { "http": true, "sse": false },
  "promptCapabilities": { "embeddedContext": true, "image": true },
  "sessionCapabilities": {
    "additionalDirectories": {},
    "close": {},
    "delete": {},
    "fork": {},
    "list": {},
    "resume": {}
  }
}
```

bridge 的实际使用情况：

| OpenCode ACP 能力/更新 | bridge 行为 | DSH 中看到什么 |
|---|---|---|
| ACP v1 `initialize` | 握手、校验 `protocolVersion === 1` | 正常建立连接 |
| `session/resume` | **首选**；恢复同一 OpenCode session，无历史回放 | 重启 DSH 后继续对话，时间线不重复 |
| `session/load` | `resume` 不可用时的回退；bridge 在 load 期间**抑制所有回放 update** | 恢复成功时不会把旧消息重新灌进 DSH 时间线 |
| `session/close` | 归档/回收时 best-effort 调用 | 进程关闭；OpenCode 侧 session 仍保留 |
| `session/new { cwd, mcpServers: [] }` | bridge 传 DSH 会话 cwd；`mcpServers` 固定空 | OpenCode 使用该目录的 config（模型、agent、MCP、skills 等） |
| `agent_message_chunk` | `text-delta` | assistant 文本气泡/流式文本 |
| `agent_thought_chunk` | `reasoning-delta` | reasoning 折叠区 |
| `tool_call` / `tool_call_update` | 镜像成固定工具 `acp_tool`；状态、diff、结果写入 pending-tool 表 | 工具卡片、工具结果；OpenCode 自己执行工具，DSH 不重复执行 |
| `session/request_permission` | `ctx.approval.request()`；只把 `allow_once` 映射为 DSH 的一次性放行；拒绝走 `reject_once`，否则 `cancelled` | DSH 审批弹窗；`allow_always` 不会被 DSH 自动选中 |
| `elicitation/create`（form） | 映射为 DSH 原生问答；`_custom` 折叠为原题文本入口 | 原生表单；答案回传同一反向 RPC |
| `configOptions`：`model` / `effort` / `mode` | 解析为会话选项；`model` 用 `/acp-model` 或模型选择器，`effort` 走思考强度，`mode` 走 `/acp-permissions` | 模型、思考强度、权限模式三处控件 |
| `usage_update` | 记录 `used` / `size`，填充上下文占用表 | 输入框下方 token 百分比；点开看已用/窗口总量 |
| prompt response 的 `usage` | 转成 `usage` chunk | token 统计（best-effort） |
| `session/load` 回放 | 抑制 | 不重复显示历史 |
| `available_commands_update` | 记录 debug，忽略 | OpenCode 的 `/compact` 等命令**不会**出现在 DSH 命令面板 |
| `compaction_update` / `compaction_summary_chunk` | 忽略 | OpenCode 仍可在内部自动压缩；DSH 时间线不显示压缩卡片 |
| `session_info_update` | 记录 `title`；`_meta` 中的 `opencode/retry` 等扩展不影响 | 后端标题同步到 DSH；OpenCode 2.4.2 目前主要用它传 retry/compaction 元数据，不保证标题 |
| 子会话（child session）的 `session/update` | 按父 prompt 的更新处理；工具卡片照常显示；不创建嵌套 DSH 会话 | 子 agent 的工具会出现，前缀/标题保留 OpenCode 的 `ses_child:` 标识 |
| `session/list` / `session/delete` / `session/fork` | `session/list` 仅用于标题回退（首轮后 best-effort）；delete/fork 不调用 | DSH 的 fork 会创建**新的** OpenCode 会话，不复制源 ACP 上下文；archive 只 close，不 delete |
| `additionalDirectories` | bridge 不发送 | OpenCode 默认只拿到会话 cwd；额外目录授权需在 OpenCode 自己的 config/permission 里处理 |
| MCP over ACP | bridge 不转发 DSH 的 MCP server | OpenCode 使用自身目录 config 的 MCP；DSH 工具不会暴露给 OpenCode |
| 图片 / embeddedContext | OpenCode 声明支持，bridge 按握手能力转发 | 图片和文件附件可用；单次附件上限 7 MiB（含 Base64/JSON 开销） |

> 结构化提问依赖 DSH 的 `userQuestions` 服务：精简 profile 没有该服务时，bridge 不会向 OpenCode 宣告 `elicitation.form`，OpenCode 会取消提问并让模型继续。

---

## 5. 与内置后端的差异与边界

### 5.1 进程模型

- bridge 是**一条 DSH 会话一个 `opencode acp` 进程**（懒启动、空闲回收、归档立即关闭）。
- OpenCode 官方说明一个 `opencode acp` 进程可以服务多个 ACP session，并会为自身启动私有 OpenCode server；但 bridge v1 不做跨 DSH 会话的进程池，所以多会话 = 多进程 = 多份私有 server 内存。
- `maxConcurrentSessions` 默认 4；超过时返回 `ACP_SESSION_LIMIT`。关闭不用的 ACP 会话或调大上限。

### 5.2 cwd 与 resume

OpenCode 要求：

- `cwd` 必须是**绝对路径**；
- `session/resume` / `session/load` / `session/fork` 必须传入该 session 原来的 `cwd`，不同 cwd 会返回 invalid params。

因此：

- 不要把 DSH 会话移到另一个工作目录后再期待原 ACP 上下文续上；bridge 会按 backend 能力尝试 resume，失败时用户会看到 `ACP_RESUME_UNAVAILABLE` 或 invalid params，下一轮可能新建 ACP 上下文。
- 如果确实需要移动 workspace，建议把该 backend 设为 `resume: never`，明确接受“新目录 = 新 OpenCode 上下文”；DSH 历史不受影响。

### 5.3 fork / archive / delete

| 操作 | DSH 行为 | OpenCode 侧结果 |
|---|---|---|
| fork | 复制 DSH 日志，创建新 session | 新 session 没有 ACP mapping；首轮 `session/new`，**不复制**源 OpenCode 上下文 |
| archive | 侧边栏隐藏，bridge 主动 close 进程 | OpenCode session 保留；unarchive 后下一轮可按 `resume` 继续 |
| 删除 DSH 会话 | 移除本地 session | bridge 关闭进程并移除内存 binding，但保留 recovery metadata；不会调用 OpenCode 的 `session/delete`。需要清理磁盘时用 `opencode session list` / `opencode session delete <id>` |
| 插件卸载 | cleanup | 关闭全部 CLI；OpenCode 侧 session 保留 |

### 5.4 DSH 日志与 OpenCode 上下文是两套事实源

- DSH 的 session log 记录用户看到的：用户消息、assistant 文本/思考、工具卡片、工具结果、审批、turn/step。
- OpenCode 自己维护模型上下文、内部工具执行细节、plan/mode、token/成本等。
- bridge 只把 DSH 当前回合的用户文本和已准入附件发给 OpenCode；**不会**把 DSH 的完整历史、system prompt、工具 schema 重放给 OpenCode。
- 如果 OpenCode 侧 session 丢失（例如被手动删除、cwd 改变、后端不支持 resume），DSH 历史仍在，但模型上下文会重新开始；这是本方案有意接受的保真性边界。

### 5.5 安全与权限

**最重要的事实：OpenCode 以 DSH Host 的用户权限运行，DSH 的 sandbox 不覆盖它。**

- bridge 只对 OpenCode **主动发出**的 `session/request_permission` 走 DSH 审批；OpenCode 自己 config 里 auto-allow 的动作不会出现在 DSH。
- DSH 审批只有“一次性放行”；bridge 只会选择 OpenCode 的 `allow_once`，不会把一次授权静默升级成 `allow_always`。要减少审批，请在 OpenCode 的 `opencode.json` / permission 配置里显式设置规则。
- 审批链不可用时 bridge **fail-closed**：回 `cancelled`，回合取消。
- 取消/关闭时，所有 pending permission 立即回写 `cancelled`（ACP v1 MUST）。
- 不要把 DSH 的 API key、`DSH_*` 变量写进 backend `env`；bridge 会过滤 `DSH_*` / `DEEPSEEK_*`，但最小权限原则仍然适用。
- 外部 CLI 的日志可能包含敏感信息；`--print-logs` 只在排障时开。

### 5.6 模型与认证

- OpenCode 的默认模型/agent 来自**会话 cwd 所在目录的配置**，不是 DSH 的 `agentDefaultModel`。
- `/acp-model` 修改的是当前 OpenCode session 的 `model` 配置项，不会改 OpenCode 的全局默认。
- OpenCode 的 `effort` 选项（category `thought_level`）会以思考强度档位出现；`mode` 是可见 primary agent，不是 DSH 的沙箱权限。
- 认证走 `opencode auth login` / `opencode auth list`；bridge 默认不调用 `authenticate`。OpenCode 未登录时返回 ACP `auth_required`，bridge 映射为 `ACP_AUTH_REQUIRED` 并附上 `authHint`。
- bridge 在 `initialize` 中设置 `clientCapabilities.auth.terminal = false`，所以 OpenCode 把 `opencode-login` 作为 agent auth method 提供，而不是 terminal method；bridge 不会自动运行 `opencode acp --login`。

### 5.7 UI 覆盖范围

| 项 | 当前状态 |
|---|---|
| 侧边栏图标 | 内置 OpenCode 图标；自定义图标键需同时加入 `ICON_KEYS` 与 `provider-icons.json` |
| 模型 / 思考强度 / 权限模式 | 支持（OpenCode 的 `model` / `effort` / `mode` config options） |
| OpenCode 命令（`/compact` 等） | 不进入 DSH 命令面板；`available_commands_update` 被忽略 |
| OpenCode 压缩卡片 | 不显示；OpenCode 内部自动压缩仍工作 |
| provider 重试 | 不显示重试横幅；只要 OpenCode 继续发 update，prompt 超时不会误杀 |
| 子会话 | 工具/权限按父 prompt 处理；不会出现嵌套 DSH 会话树 |
| OpenCode session title | `session_info_update.title` 优先；未推送时首轮后查询一次 `session/list` 回退；否则用本地标题 |

### 5.8 版本漂移

OpenCode 的 ACP 实现和安装包名会随版本变化（1.x → 2.x 已经改过包名）。本文以 OpenCode 2.x 的官方 ACP 文档为准；升级 OpenCode 后至少重跑一次 §6 的 probe，并关注：

- `initialize` 的 capability 是否仍包含 `resume` / `loadSession` / `close`；
- `configOptions` 是否仍是 `model` / `effort` / `mode`；
- permission option kind 是否仍是 `allow_once` / `allow_always` / `reject_once`；
- `session/request_permission` 的 `sessionId` 在子会话场景下是否仍是父 prompt 的 session（bridge 会拒绝不匹配的 session，fail-closed）。

---

## 6. 验收

### 6.1 CLI 与协议

```bash
which opencode
opencode --version
opencode acp --help

opencode auth list
opencode models
```

仓库的 smoke harness 已内置 `opencode` 条目（`test/acp-smoke/lib.mjs`），可以直接跑一次真实的 ACP 握手 + `session/new` + prompt + resume：

```bash
npx tsx test/acp-smoke/probe.mjs opencode \
  --cwd /absolute/path/to/project \
  --prompt "用一句话说明这个仓库是做什么的" \
  --allow
```

> 如果 `opencode` 不在 PATH（例如只装了 OpenCode.app），可把 `ACP_SMOKE_OPENCODE_BIN` 指向实际二进制，例如 macOS 的 `/Applications/OpenCode.app/Contents/Resources/opencode-cli`；DSH 里对应的 backend `command` 也要写这个绝对路径。

期望：

- S0：能解析 `opencode`，`--version` 有输出；
- S1：`initialize` 返回 ACP v1；`capabilities.resume` 为 true（OpenCode 还声明 `loadSession` / `sessionCapabilities.close`，bridge 内部使用），并带有 `promptCapabilities` / `authMethods`；
- S2：`session/new` 返回 `ses_...`，`configOptions` 含 `model` / `mode`，带 variant 的模型含 `effort`；
- S3（可选，取决于 prompt）：文本、工具调用、权限请求、`usage`、`done` 至少各出现一次；
- S6：关闭后新进程 `session/resume` 成功（cwd 必须与 S2 相同）。

### 6.2 DSH GUI 验收清单

1. 新建会话，preset 选择 `OpenCode`；侧边栏出现 OpenCode 图标，悬停显示 `OpenCode`。
2. 首轮消息能启动 `opencode acp`；assistant 文本/思考正常流式显示；标题优先采用后端 `session_info_update.title`，未推送时首轮后 `session/list` 回退，最后保留 DSH 本地标题。
3. 触发一次 OpenCode 工具调用：DSH 出现 `acp_tool` 工具卡片；完成后显示结果；DSH 不重复执行该命令。
4. 触发一次权限请求：DSH 审批弹窗出现；允许 → OpenCode 继续；拒绝 → 回合取消/工具失败。
5. 触发一次结构化提问：DSH 原生表单出现；提交后 OpenCode 继续；带 `_custom` 的字段可输入自定义文本。
6. `/acp-model` 能列出 OpenCode 的 `provider/model`；切换后新回合使用新模型；有 variant 的模型出现思考强度档位。
7. `/acp-permissions` 能列出 OpenCode 的 primary agents，并显示当前 mode。
8. 点击停止：3 秒内回合结束，OpenCode 返回 `cancelled`，无挂起审批。
9. 重启 DSH 后打开同一会话发消息：按 `session/resume` 续上 OpenCode 上下文；DSH 时间线不重复。
10. archive 会话：`opencode acp` 进程被回收；unarchive 后下一轮能 resume 或明确报 `ACP_RESUME_UNAVAILABLE`。
11. 同时开超过 `maxConcurrentSessions` 个 ACP 会话：新会话得到 `ACP_SESSION_LIMIT`，而不是静默卡死。
12. 关闭 DSH / 卸载插件：没有孤儿的 `opencode acp` 进程（`pgrep -fl "opencode acp"` 检查）。

### 6.3 建议重点实测的项

| 项 | 关注点 |
|---|---|
| 子会话权限 | OpenCode 子会话的 permission 请求携带 `_meta["opencode/child-session"]`；确认 `session/request_permission.sessionId` 仍是父 prompt 的 session，否则 bridge 会 fail-closed 取消 |
| resume 跨进程 | 同一 cwd 下重启 DSH，`session/resume` 是否保留模型上下文；不同 cwd 是否按文档报 invalid params |
| 图片/附件 | `image` / `embeddedContext` 实际转发；7 MiB 上限内的文件引用是否可用 |
| 配置项 | `configOptions` 的 category/id 是否与 bridge 的 `model` / `thought_level` / `mode` 映射一致 |
| 取消时序 | 工具执行中取消，OpenCode 是否在 `cancelGraceMs` 内结算；未结算时 bridge 会回收进程 |

---

## 7. 排错

| 现象 / 错误 | 可能原因 | 处理 |
|---|---|---|
| preset 不在列表 / `ACP_BINARY_NOT_FOUND` | `command` 不在 PATH，或 Desktop PATH 太窄 | 用 `which opencode` 的绝对路径；重启 DSH |
| preset 描述提示未安装 | 启动时解析失败，但 preset 仍注册 | 按描述或 `/acp-status` 安装 OpenCode，或修正 `command`；不需要删 preset |
| `ACP_AUTH_REQUIRED` / `auth_required` | OpenCode 没有可用 provider 凭据 | 终端运行 `opencode auth login`；`opencode auth list` / `opencode models` 确认；检查 `authHint` |
| `ACP_START_TIMEOUT` | 首次启动私有 server 较慢，或 OpenCode 在等交互 | 调大 `startupTimeoutMs`；先在终端跑一次 `opencode` 完成初始化；检查 stderr |
| `ACP_PROTOCOL_ERROR` | stdout 被非协议输出污染（wrapper、npx 下载提示、shell rc 输出） | 用官方二进制/绝对路径，不要用 `npx` 包装；排障时用 `args: ['--print-logs', 'acp']` 把日志赶到 stderr |
| `ACP_RESUME_UNAVAILABLE` / invalid params | cwd 改变、OpenCode session 被删、后端不支持 resume | 保持 cwd 不变；必要时 `resume: never`；用 `opencode session list` 检查 |
| `/acp-model` 提示 backend 不提供 model selector | `configOptions` 缺失（版本差异/尚无模型/未登录） | 先确认 `opencode models`；升级 OpenCode；重启会话后重试 |
| `/acp-permissions` 提示没有 mode selector | OpenCode 未返回 `mode` config option，或当前版本用 `modes` 旧格式 | 查 `initialize` / `session/new` 的 config options；升级或降级到匹配版本 |
| 审批弹窗一直不出现 | OpenCode 自己 auto-allow 了；或它没有发 `session/request_permission` | 检查 OpenCode 的 permission 配置；bridge 只镜像后端主动发起的请求 |
| 工具卡片一直转圈 | OpenCode 没有发 `tool_call_update` 完成状态 | 停止回合；开 `debug: true`；必要时回收进程后重试 |
| 回合卡住/无响应 | 后端在等输入、协议帧损坏、或 provider 重试 | 开 `debug: true` + `--print-logs`；点击停止；检查 stderr 尾部 |
| 侧边栏没有图标 | 只有路由到 ACP 的会话才有 `acp` projection（preset 或模型选择器）；未知 `icon` 回退通用图标 | 确认 preset/route；OpenCode 默认 `icon: opencode`；自定义图标见 §8 |
| `/compact` 不可用 | `available_commands_update` 被 bridge 忽略 | 使用 OpenCode 内部自动压缩；DSH 不暴露该命令 |
| 子会话的审批被取消 | `request_permission.sessionId` 与当前 prompt 不匹配 | bridge 有意 fail-closed；记录 OpenCode 版本和请求帧，按 §6.3 验证后再决定是否调整 |

---

## 8. 内置实现与维护

OpenCode 现在和 Codex / Claude Code / Antigravity 一样是一等后端，相关位置：

| 位置 | 内容 |
|---|---|
| `src/acp/presets.ts` | `BUILTIN_BACKENDS.opencode`：`command: 'opencode'`、`args: ['acp']`、`icon: 'opencode'`、`startupTimeoutMs: 30000`；`ICON_KEYS` 已加入 `'opencode'` |
| `src/client/assets/provider-icons.json` | OpenCode 的 `light` / `dark` SVG data URI |
| `cordis.patch.yml` | 默认启用 `opencode` backend（可在 profile 中覆盖） |
| `test/acp-smoke/lib.mjs` | smoke 目录已包含 `opencode`，支持 `ACP_SMOKE_OPENCODE_BIN` 覆盖路径 |
| `test/dsh-unit/config.test.ts` | 断言内置模板与 `acp-opencode` preset |
| `test/client-unit/client-plugin.test.ts` | 断言 OpenCode 图标渲染与 light/dark 区分 |
| `src/projections.ts` | projection state version 已升到 `4`，让旧的通用图标缓存失效 |

维护注意：

- 如果以后修改 OpenCode 的 `label` 或 `icon`，必须同步提升 `ACP_PROJECTION_STATE_VERSION`，否则已持久化的 session projection 仍会显示旧值。
- 如果 OpenCode 改了启动方式（例如不再使用 `acp` 子命令），同时更新 `BUILTIN_BACKENDS.opencode`、`cordis.patch.yml` 和 smoke 目录；只改其中一处会让“默认行为”和“显式配置”分叉。
- 不要插件内置 OpenCode 二进制；它仍是外部 CLI 依赖，bridge 只负责 ACP 接线。
- 用户覆盖 `command` 为绝对路径时，`resolveBackendSpec` 仍会合并内置的 `label` / `args` / `authHint` / 超时默认值。

---

## 9. 参考

- [OpenCode ACP 官方文档](https://opencode.ai/docs/cli/acp/) — `opencode acp`、认证、能力、session/config/permission、prompt content、MCP、child session、usage 等。
- [OpenCode CLI 命令](https://opencode.ai/docs/cli/commands/) — `opencode auth`、`opencode models`、`opencode session`、`opencode acp`。
- [OpenCode 安装](https://opencode.ai/docs/) — curl / Homebrew / npm 等方式。
- [ACP 协议](https://agentclientprotocol.com/) — Agent Client Protocol v1。
- 本仓库：
  - [DSH × ACP 接线设计](dsh-acp-wiring.md)
  - [ACP 接入详细执行计划](acp-execution-plan.md)
  - [实现细节与后端矩阵](DETAIL.md)
  - [真实 CLI smoke 结果](../test/acp-smoke/RESULTS.md)
