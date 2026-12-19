# 后端安装与授权指南

[English](backend-setup.md) | 中文

本文是 ACP Bridge 的权威安装、登录、PATH 发现与错误码排错指南（适用基线：DSH `>= 0.3.0-rc.1`、ACP v1）。后端 CLI 的命令和参数会随版本演进，具体参数以各后端 `--help` 与官方文档为准。

## 快速检查清单

1. 安装至少一个 ACP v1 后端可执行文件。
2. 用该后端自己的 CLI 完成一次登录，或在 `backends.<id>.env` 中显式配置 API key。
3. 重启 DSH，运行 `/acp-status`，或在 **Settings → General → ACP 后端** 点击**检测**。
4. 新建会话时选择对应 preset；未安装的后端仍会列出并在描述中给出安装命令。

> **Desktop PATH：**GUI 进程的 `PATH` 通常比交互式终端窄。ACP Bridge 会自动探测常见目录（Homebrew、`~/.local/bin`、pnpm、volta、nvm、fnm、`OpenCode.app`），也支持开启 `shellPathProbe: true`。若仍找不到二进制，可将 `which <command>` 的绝对路径写入 `backends.<id>.command`。
>
> **API key：**DSH 的 `ctx.subprocess` 会清洗父进程中匹配 `KEY`、`PASSWORD`、`SECRET`、`TOKEN` 的环境变量以及全部 `DSH_*` 变量。API key 必须显式写在 `backends.<id>.env` 中，不能只依赖 shell export。
>
> **登录态复用：**ACP Bridge 不会读取或复制凭据；它保留 `HOME` 并启动 CLI，由 CLI 自行复用本地登录态。
>
> **macOS 系统代理：**当从 Finder/Dock 启动 DSH Desktop 且未继承终端 `HTTP_PROXY`/`HTTPS_PROXY` 环境变量时，ACP Bridge 默认会读取已启用的 macOS 系统代理（`scutil --proxy`）并注入给外部 CLI（`systemProxyFallback: true`）。若宿主环境或 `backends.<id>.env` 中已显式设置代理变量，始终以显式配置为准。

## 状态与诊断入口

| 入口 | 作用 |
|---|---|
| **Settings → General → ACP 后端** | 查看每个启用后端的可执行文件解析结果与登录状态；**检测**会启动 CLI 执行 `initialize`，并在后端声明时读取 `auth.status`。 |
| `/acp-status` | 任意会话可运行；输出缓存的就绪状态、安装、登录与验证命令。 |
| `/acp-status refresh` | 重新解析各后端可执行文件，不启动 CLI。 |
| `/acp-status check [backend]` | 显式初始化单个或全部后端，并读取其声明的登录与配额状态。 |
| `/acp-usage [refresh\|all\|<backend>]` | 查看套餐配额窗口、重置倒计时、上下文占用与单会话累计费用。 |
| `/acp-doctor [refresh\|check]` | 汇总后端就绪度、当前会话 FSM 状态、cwd/worktree 信息、已选配置项以及最近脱敏诊断记录。 |
| Preset 与模型描述 | 在真正发消息报错前提示安装命令或 `not installed` / `startup failed`。 |

## Codex CLI

### 安装

Codex CLI 本身没有 `codex acp` 子命令，需要安装官方 ACP 适配器包：

```sh
npm install -g @agentclientprotocol/codex-acp
```

确认安装：

```sh
which codex-acp
codex-acp --version
codex --version
```

### 登录

```sh
codex login
# 无浏览器或远程环境：
codex login --device-auth
# 或通过 stdin 写入 API key：
printenv OPENAI_API_KEY | codex login --with-api-key
codex login status
```

也可在 `cordis.patch.yml` 中显式配置 API key（`CODEX_API_KEY` 优先于 `OPENAI_API_KEY`；插件默认已设置 `NO_BROWSER: '1'`）：

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    backends:
      codex:
        env:
          OPENAI_API_KEY: sk-...
```

### 常见问题

- **找不到 `codex-acp`**：`codex` 与 `codex-acp` 是两个独立的包。Desktop 下找不到时，请把 `which codex-acp` 的绝对路径写入 `backends.codex.command`。如需指定底层 `codex` 二进制，可设置 `backends.codex.env.CODEX_PATH`。
- **终端 `codex login` 正常但 DSH 仍报未登录**：确认 `backends.codex.env` 未覆盖 `HOME` 或 `CODEX_HOME`，然后重启 DSH。
- **远程主机**：在运行 DSH 的主机上执行 `codex login --device-auth`。

官方文档：<https://github.com/agentclientprotocol/codex-acp> · <https://developers.openai.com/codex/cli/>

## Claude Code

### 安装

```sh
npm install -g @agentclientprotocol/claude-agent-acp
```

该适配器自带 Claude Code CLI，也支持用 `CLAUDE_CODE_EXECUTABLE` 指向本机已有 `claude`。确认安装：

```sh
which claude-agent-acp
claude-agent-acp --version 2>/dev/null || true
```

### 登录

本机已有 `claude` 时：

```sh
claude auth login
claude auth status
```

仅使用适配器自带 CLI 时：

```sh
claude-agent-acp --cli auth login --claudeai   # Claude 订阅
claude-agent-acp --cli auth login --console    # Anthropic Console / API 计费
claude-agent-acp --cli auth status --json
```

或显式配置 `backends.claude-code.env`：

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    backends:
      claude-code:
        env:
          # 二选一：
          ANTHROPIC_API_KEY: sk-ant-api03-...        # API 计费
          # CLAUDE_CODE_OAUTH_TOKEN: sk-ant-oat01-... # OAuth token
```

### 常见问题

- **API key 与 OAuth token 区别**：`ANTHROPIC_API_KEY` 按 API 计费，与登录态并存时可能优先生效；`CLAUDE_CODE_OAUTH_TOKEN` 为 OAuth token，请勿混用。
- **macOS GUI 访问 Keychain 受限**：Claude Code 登录态常保存在 macOS Keychain，GUI 启动的 DSH 子进程可能读不到。若终端 `claude` 正常而 DSH 报认证失败，请在 `backends.claude-code.env` 中显式配置 `CLAUDE_CODE_OAUTH_TOKEN` 或 `ANTHROPIC_API_KEY`。
- **登录命令**：请使用 `claude auth login` 或 `claude-agent-acp --cli auth login`（不是 `claude login`）。

官方文档：<https://github.com/agentclientprotocol/claude-agent-acp> · <https://code.claude.com/docs/en/cli-reference>

## Antigravity（`agy`）

### 安装

macOS / Linux：

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

官方脚本默认安装到 `~/.local/bin/agy`。确认安装：

```sh
which agy
agy --version
agy acp --help
```

### 登录

```sh
agy acp --login
# 或进入交互式 `agy` 完成登录：
agy
```

也可在 `backends.antigravity.env` 配置 `GEMINI_API_KEY`：

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    backends:
      antigravity:
        env:
          GEMINI_API_KEY: ...
```

远程/SSH 无浏览器环境中，`agy acp --login` 会打印授权 URL，在本地浏览器完成后将授权码粘贴回终端即可。

### 常见问题

- **没有 `agy acp --help`**：当前版本过旧，请升级至支持 ACP 的版本。
- **Orchestrator 模型与 `/acp-effort`**：重名的 `Orchestrator` 变体会按选项值自动消歧为 `Orchestrator (Neon)`、`Orchestrator (Argon)`、`Orchestrator (Pro)`。当 `agy acp` 在服务端托管规划/执行模型与思考深度且未下发子模型配置项时，可通过 `/acp-model` 切换到独立模型来直接控制思考深度；当 `agy acp` 下发额外自定义 `configOptions` 时，ACP Bridge 会自动将其暴露到顶部栏菜单以及 `/acp-orchestrator`、`/acp-option` 命令中。
- **Antigravity 斜杠命令透传**：ACP Bridge 会在 Antigravity 会话的 `/` 补全中直接注册其专属命令（如 `/grill-me`、`/boost`、`/teamwork` 及工作区 skills）。与 DSH 内置命令重名的命令会自动加上 `agy-` 前缀别名（如 `/agy-plan`、`/agy-compact`、`/agy-goal`），并按原始线缆命令名原样转发给 `agy`。
- **企业账号 / ADC**：如环境要求 Application Default Credentials 与 `AGY_ADC_AUTH=true`，请参考 Antigravity 官方认证文档。

官方文档：<https://antigravity.google/docs/cli/acp> · <https://antigravity.google/docs/cli/install/>

## OpenCode

### 安装

OpenCode 2.x 原生内置 `opencode acp`：

```sh
# 官方安装脚本
curl -fsSL https://opencode.ai/v2/install | bash

# npm（OpenCode 2；请勿混用旧版 OpenCode 1 的 `opencode-ai`）
npm install -g @opencode/cli

# macOS Homebrew
brew install anomalyco/tap/opencode-v2
```

确认安装：

```sh
which opencode
opencode --version
opencode acp --help
```

在 macOS 上，若 `opencode` 不在 `PATH`，`ExecutableResolver` 也会自动探测 `/Applications/OpenCode.app/Contents/Resources/opencode-cli` 与 `~/.opencode/bin/opencode`。

### 登录与模型

OpenCode 使用自己的 provider 凭据，而非 DSH 的 DeepSeek key：

```sh
opencode auth login
opencode auth list
opencode models
```

请确认会话工作目录（`cwd`）下至少有一个可用模型；ACP `session/new` 会采用该目录的默认模型与 primary agent。

### 常见问题与后端特性

- **排障 stderr 日志**：仅在排障时可配置 `backends.opencode.args: ['--print-logs', 'acp']`，将 OpenCode 内部日志输出到 stderr，不污染 stdout 协议帧。
- **恢复会话需保持 `cwd` 不变**：OpenCode 要求 `session/resume` / `session/load` 传入原会话的 `cwd`；如刻意切换目录，建议将该后端设为 `resume: never`。
- **内存占用**：每条 DSH 会话启动一个独立 `opencode acp` 进程及其私有服务，请按机器内存合理调整 `maxConcurrentSessions`（默认 `4`）。
- **会话标题**：当 OpenCode 不主动推送 `session_info_update.title` 时，ACP Bridge 会在首轮后执行一次 best-effort `session/list` 回退，否则保留 DSH 本地标题。
- **子会话权限**：若 OpenCode 子会话发出与父 prompt `sessionId` 不匹配的 `session/request_permission`，ACP Bridge 会出于安全默认 fail-closed（`cancelled`）。

官方文档：<https://opencode.ai/docs/> · <https://opencode.ai/docs/cli/acp/>

## 自定义 ACP 后端

在默认开启 `includeBuiltins: true` 时，直接向 `backends:` 追加自定义后端即可，不会丢失内置后端：

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    backends:
      my-agent:
        enabled: true
        label: My Agent
        command: /usr/local/bin/my-agent-acp
        args: ['--stdio']
        icon: generic
        env:
          MY_AGENT_API_KEY: ...
        authHint: 'Run `my-agent login` first, or set MY_AGENT_API_KEY in this backend env.'
        installHint: 'npm install -g my-agent-acp'
        docsUrl: 'https://example.com/my-agent'
```

约束要求：

- backend id 必须匹配 `^[a-z0-9-]+$`。
- `presetId` 默认为 `acp-<id>`，且不能与其他后端重复。
- `args` 通过 `ctx.subprocess` 原样传递，绝不经过 shell 解释。

## 常见错误码参考

| 错误码 | 含义 | 处理方法 |
|---|---|---|
| `ACP_BINARY_NOT_FOUND` | 可执行文件解析或启动失败 | 按 `/acp-status` 的安装命令安装，或用 `which` 输出的绝对路径配置 `command`。 |
| `ACP_CONFIG_INVALID` | 插件配置项非法 | 根据报错修正 Settings 或 `cordis.patch.yml` 中的对应字段。 |
| `ACP_INVALID_CWD` | 会话 `cwd` 不是绝对路径或目录已不存在 | 检查 workspace 或 session header 的工作目录。 |
| `ACP_WORKTREE_MISSING` | 会话记录的 DSH worktree 目录已被删除或归档清理 | 通过 DSH Forge 的缺失工作树卡片恢复工作树，或选择在主项目中继续。 |
| `ACP_START_TIMEOUT` | `initialize` 握手超时 | 升级 CLI、查看日志 stderr 尾部，或调大 `startupTimeoutMs`。 |
| `ACP_AUTH_REQUIRED` | 后端要求认证 | 按 `authHint` 登录，或在 `backends.<id>.env` 中显式填写 API key。 |
| `ACP_QUOTA_EXCEEDED` | 套餐额度或速率限制耗尽（`-32003`） | 运行 `/acp-usage` 查看窗口重置时间，等待恢复或通过 `/acp-model` 切换模型。 |
| `ACP_INCOMPATIBLE_PROTOCOL` | 后端未协商 ACP v1 | 更换支持 ACP v1 的适配器或版本；本插件锁定 `protocolVersion: 1`。 |
| `ACP_PROTOCOL_ERROR` | 非法 NDJSON 或 JSON-RPC 帧 | 常见于用 `npx` 包装导致下载输出污染 stdout；请改用固定二进制。 |
| `ACP_RESUME_UNAVAILABLE` | 后端拒绝 `session/resume` 与 `session/load` | 下一轮将新建 ACP 上下文，DSH 会话历史不受影响。 |
| `ACP_TIMEOUT` | 在 `promptTimeoutMs` 内未收到会话更新 | 检查 `/acp-doctor` 与日志；等待审批或用户提问期间计时器会自动暂停。 |
| `ACP_SESSION_LIMIT` | 存活 CLI 进程达到 `maxConcurrentSessions` | 调大 `maxConcurrentSessions`，或关闭/归档其他 ACP 会话。 |

## 推荐排错顺序

1. 在终端运行 `command -v <command>` 与 `<command> --version`。
2. 直接在终端启动对应 ACP 服务（如 `codex-acp` 或 `opencode acp`），确认能够拉起（停在等待 stdio 输入属正常现象，按 `Ctrl+C` 退出）。
3. 完成登录并执行对应后端的验证命令。
4. 回到 DSH，打开 **Settings → General → ACP 后端 → 检测**，或运行 `/acp-status check` 与 `/acp-doctor`。
5. 若终端可用但 Desktop 仍找不到命令，将绝对路径写入 `backends.<id>.command`（或开启 `shellPathProbe: true`）并重启 DSH。
