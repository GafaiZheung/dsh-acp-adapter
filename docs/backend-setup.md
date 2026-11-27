# 后端安装与授权指南

本文是 ACP Bridge 的 canonical 安装/登录指南。README 只保留速查表；实际排错以本文和 `/acp-status` 为准。

适用版本：DSH `0.2.2-rc.5` 及以上、ACP Bridge `0.1.0`、ACP v1。后端 CLI 版本会变化，命令以各后端官方文档和 `--help` 输出为准。

## 0. 先看结论

1. 安装至少一个 ACP 后端可执行文件。
2. 用该后端自己的 CLI 完成一次登录，或在 backend `env` 显式配置 API key。
3. 重启 DSH，运行 `/acp-status`，或在 Settings → General → ACP 后端点“检测”。
4. 新建会话时选择对应 preset；后端还没安装时，preset 描述和 `/acp-status` 已经会给出安装命令。

> **PATH：**Desktop 应用的 PATH 通常比终端窄。`which <command>` 有输出但 DSH 找不到时，把绝对路径写进该后端的 `command`。
>
> **API key：**DSH 会清洗父进程里匹配 `KEY` / `PASSWORD` / `SECRET` / `TOKEN` 的环境变量。API key 必须写在 backend `env`，不能只 export 到 shell。
>
> **登录态共享：**ACP Bridge 不会复制或读取凭据；它只启动 CLI，CLI 自己复用 `~/.codex`、Keychain、`~/.local/share/opencode` 等位置的登录态。

## 1. 状态与引导面

| 入口 | 作用 |
|---|---|
| Settings → General → ACP 后端 | 查看每个后端的可执行文件、登录状态；“检测”会做一次 initialize + auth 状态读取。 |
| `/acp-status` | 任意会话可运行；输出安装、登录、验证命令。 |
| `/acp-status refresh` | 重新解析可执行文件。 |
| `/acp-status check [backend]` | 启动后端做 initialize；可能触发 CLI 进程，显式操作。 |
| preset 描述 | 未安装时直接显示安装命令，不需要先选择再等报错。 |
| 模型选择器描述 | 未安装/启动失败时标注 `not installed` / `startup failed`。 |
| 首次对话错误 | `ACP_BINARY_NOT_FOUND` / `ACP_AUTH_REQUIRED` 附带可执行命令。 |

## 2. Codex CLI

### 安装

Codex CLI 本身没有 `codex acp` 子命令。需要安装 ACP 适配器：

```bash
npm install -g @agentclientprotocol/codex-acp
```

适配器会桥接本机安装的 `codex` CLI。确认：

```bash
which codex-acp
codex-acp --version
codex --version
```

### 登录

```bash
codex login
# 无浏览器/远程环境：
codex login --device-auth
# 或从 stdin 写入 API key：
printenv OPENAI_API_KEY | codex login --with-api-key
codex login status
```

也可以不登录，在 backend `env` 中显式设置：

```yaml
backends:
  codex:
    command: codex-acp
    env:
      OPENAI_API_KEY: sk-...
```

`CODEX_API_KEY` 优先于 `OPENAI_API_KEY`。`NO_BROWSER=1` 默认已由插件设置，避免后台进程尝试打开浏览器。

### 常见问题

- `codex-acp` 找不到：Desktop 下写绝对路径；`codex` 找到但 `codex-acp` 没找到是两个不同包。
- `codex login` 成功但 DSH 仍报 auth：确认 backend `env` 没有覆盖 `HOME` / `CODEX_HOME`，并重启 DSH。
- 远程机器：先 `codex login --device-auth`，或把 `~/.codex/auth.json` 同步到同一用户下。

官方文档：<https://github.com/agentclientprotocol/codex-acp>、<https://developers.openai.com/codex/cli/>

## 3. Claude Code

### 安装

```bash
npm install -g @agentclientprotocol/claude-agent-acp
```

该适配器会带上自己的 Claude Code CLI；也可以用 `CLAUDE_CODE_EXECUTABLE` 指向已有的 `claude`。

确认：

```bash
which claude-agent-acp
claude-agent-acp --version 2>/dev/null || true
```

### 登录

有 Claude Code CLI 时：

```bash
claude auth login
claude auth status
```

只用适配器自带的 CLI 时：

```bash
claude-agent-acp --cli auth login --claudeai   # Claude 订阅
claude-agent-acp --cli auth login --console    # Anthropic Console / API 计费
claude-agent-acp --cli auth status --json
```

也可以显式配置环境变量：

```yaml
backends:
  claude-code:
    command: claude-agent-acp
    env:
      # 二选一：
      ANTHROPIC_API_KEY: sk-ant-api03-...        # API 计费
      # CLAUDE_CODE_OAUTH_TOKEN: sk-ant-oat01-... # OAuth token
```

注意：

- `ANTHROPIC_API_KEY` 是 API key，按 API 计费；`CLAUDE_CODE_OAUTH_TOKEN` 是 OAuth token，两者不能混用。
- 同时存在登录态和 `ANTHROPIC_API_KEY` 时，API key 可能优先生效并产生 API 费用。
- macOS 上 Claude Code 的登录通常存在 Keychain。GUI 启动的 DSH 子进程可能读不到 Keychain，表现为“终端里 claude 正常，DSH 报 Authentication required”。此时在 backend `env` 显式设置 `CLAUDE_CODE_OAUTH_TOKEN` 或 `ANTHROPIC_API_KEY`。
- 旧文案 `claude login` 不是 Claude Code 的命令；请使用 `claude auth login` 或适配器的 `--cli auth login`。

官方文档：<https://github.com/agentclientprotocol/claude-agent-acp>、<https://code.claude.com/docs/en/cli-reference>

## 4. Antigravity（agy）

### 安装

macOS / Linux：

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

默认安装到 `~/.local/bin/agy`。确认：

```bash
which agy
agy --version
agy acp --help
```

### 登录

```bash
agy acp --login
# 或先进入交互式 agy 完成登录：
agy
```

也可以显式配置：

```yaml
backends:
  antigravity:
    command: agy
    args: ['acp']
    env:
      GEMINI_API_KEY: ...
```

远程/SSH 没有浏览器时，`agy acp --login` 会打印授权 URL；在本地浏览器完成登录后把 code 粘回终端。

### 常见问题

- `agy acp --help` 不存在：安装版本过旧，升级到包含 ACP 的版本。
- 终端可用但 Desktop 不可用：把 `~/.local/bin/agy` 绝对路径写进 `command`。
- Google 企业账号 / ADC：参考 Antigravity 官方 Authenticate 文档；部分环境需要 `AGY_ADC_AUTH=true` 和 Application Default Credentials。

官方文档：<https://antigravity.google/docs/cli/acp>、<https://antigravity.google/docs/cli/install/>

## 5. OpenCode

### 安装

OpenCode 2.x 自带 `opencode acp`：

```bash
# 官方安装脚本
curl -fsSL https://opencode.ai/v2/install | bash

# 或 npm
npm install -g @opencode/cli

# macOS Homebrew
brew install anomalyco/tap/opencode-v2
```

> npm 包名是 `@opencode/cli`（OpenCode 2）。旧的 `opencode-ai` 是 OpenCode 1，不要混用。

确认：

```bash
which opencode
opencode --version
opencode acp --help
```

### 登录与模型

OpenCode 使用自己的 provider 凭据，不是 DSH 的 DeepSeek key：

```bash
opencode auth login
opencode auth list
opencode models
```

至少要保证会话 cwd 所在的目录能使用一个模型；ACP `session/new` 会使用该目录的默认模型和 primary agent。

Desktop 若找不到 `opencode`，可以写 `/Applications/OpenCode.app/.../opencode-cli` 或 `which opencode` 的绝对路径。

### 标题

OpenCode 2.4.2 当前实测没有在会话过程中推送 `session_info_update.title`。ACP Bridge 会在首轮结束后尝试一次 `session/list` 回退；标题是否出现取决于 OpenCode 自己何时生成并持久化标题。即使没有，DSH 仍保留本地首条消息标题。

官方文档：<https://opencode.ai/docs/>、<https://opencode.ai/docs/cli/>

## 6. 自定义 ACP 后端

在 profile 的 `cordis.patch.yml` 中添加：

```yaml
- id: acp-bridge
  config:
    backends:
      my-agent:
        enabled: true
        label: My Agent
        command: /usr/local/bin/my-agent-acp
        args: []
        icon: generic
        env:
          MY_AGENT_API_KEY: ...
        authHint: 'Run `my-agent login` first, or set MY_AGENT_API_KEY in this backend env.'
        installHint: 'npm install -g my-agent-acp'
        docsUrl: 'https://example.com/my-agent'
```

要求：

- backend id 匹配 `^[a-z0-9-]+$`。
- `presetId` 默认 `acp-<id>`，不能与其他后端重复。
- 子进程不会经过 shell；`args` 原样传递。
- 自定义后端没有内置安装/登录元数据时，`/acp-status` 仍显示可执行文件状态和你的 `authHint` / `installHint`。

## 7. 常见错误码

| 错误 | 含义 | 处理 |
|---|---|---|
| `ACP_BINARY_NOT_FOUND` | 可执行文件解析失败或 spawn 失败 | 按错误中的安装命令；或用 `which` 输出设置绝对路径。 |
| `ACP_INVALID_CWD` | 会话 cwd 不是绝对路径 | 检查 workspace / session header cwd。 |
| `ACP_START_TIMEOUT` | initialize 超时 | 升级 CLI；检查 stderr；必要时调大 `startupTimeoutMs`。 |
| `ACP_AUTH_REQUIRED` | 后端要求登录 | 按 `authHint` 登录；或在 backend `env` 给 key。 |
| `ACP_INCOMPATIBLE_PROTOCOL` | 后端不是 ACP v1 | 换成支持 v1 的适配器/版本；本插件不支持 v2。 |
| `ACP_PROTOCOL_ERROR` | 非法 JSON/协议帧 | 常见于 `npx` 包装污染 stdout；改固定二进制或绝对路径。 |
| `ACP_RESUME_UNAVAILABLE` | 不支持 resume/load | 下一轮新建 ACP 上下文；DSH 历史仍保留。 |
| `ACP_TIMEOUT` | 回合内长时间无更新 | 查看日志；等待用户输入/审批期间不会计时。 |
| `ACP_SESSION_LIMIT` | 并发 CLI 达到上限 | 调大 `maxConcurrentSessions` 或关闭其他 ACP 会话。 |

## 8. 排错顺序

1. `command -v <command>` / `which <command>`，再执行一次 `--version`。
2. 在终端运行对应的 ACP server（例如 `codex-acp`、`opencode acp`），确认它至少能启动；stdin/stdout 会“卡住”是正常的，按 Ctrl+C 退出。
3. 完成登录，执行本文对应后端的验证命令。
4. 回到 DSH：Settings → General → ACP 后端 → “检测”。或运行 `/acp-status check`。
5. 检查 DSH 日志中 `acp-bridge` 的 warning / stderr 尾部。
6. Desktop 仍找不到命令时，写绝对路径并重启 DSH。
