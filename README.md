<p align="center">
  <img src="icon.svg" width="96" height="96" alt="ACP Bridge">
</p>

<h1 align="center">ACP Bridge</h1>

<p align="center">把外部 ACP agent CLI 接入 DeepSeek Harness，作为普通 DSH 会话使用。</p>

ACP Bridge 将 **Codex CLI、Claude Code、Antigravity、OpenCode** 等遵循 [Agent Client Protocol](https://agentclientprotocol.com/) 的 agent 接入 DSH。它们会像普通 DSH 会话一样出现在侧边栏、时间线和审批流程中，同时保留各 CLI 自己的模型、工具、权限模式和登录态。

> 当前只支持 ACP **v1**；外部 CLI 以 DSH Host 的用户权限运行，DSH sandbox 不覆盖它们。

## 能力

- **后端即会话**：每个 ACP 后端注册一个 Agent preset；也可以从模型选择器直接选择 `ACP bridge → <backend>`。
- **原生会话体验**：标准 DSH 用户/助手消息、工具卡片、审批弹窗、停止、排队和插话。
- **侧边栏图标**：按后端显示 Codex / Claude / Antigravity / OpenCode 图标，悬停显示后端名。
- **模型与权限**：在 Composer 中使用后端实际提供的模型、思考强度和权限模式，并在恢复/回收/重启及新建同后端会话时自动保留与继承选择；支持在一次选择中同时切换模型和思考强度；`/acp-model`、`/acp-effort`、`/acp-permissions` 同样可用。
- **Kind 感知工具视图**：按 ACP `kind` 自动路由到 DSH 原生终端 / Diff / 代码阅读 / 搜索 / 网页 / 问答视图，并在原生视图不匹配时通过 ErrorBoundary 平滑降级。
- **状态与诊断交互**：输入区上方 `AcpStatusDock` 自动提示未安装/未登录/暂停/工具运行与 `plan` 进度，会话头部 `AcpHeaderPill` 提供重启 CLI、重置上下文、暂停/恢复与一键复制诊断。
- **附件与提问**：按握手能力发送图片和文件；ACP 结构化提问直接使用 DSH 原生表单。
- **会话恢复与配置继承**：支持 `session/resume` 或 `session/load`；非 Codex 方言取消回合后保留进程不误杀；默认开启 `includeBuiltins: true`（局部覆盖不丢内置后端），搭配四级可执行文件解析与可选 `shellPathProbe`。
- **安装/登录引导**：`/acp-status`、Settings → General → ACP 后端，以及 preset/模型描述会在真正出错前显示安装与登录命令。
- **后端标题**：后端推送的 `session_info_update.title` 会同步到 DSH 侧边栏；用户手动重命名后，后端标题不再覆盖。

## 支持的后端

| 后端 | 启动命令 | 安装 | 登录 / 凭据 | 验证 |
|---|---|---|---|---|
| Codex CLI | `codex-acp` | `npm install -g @agentclientprotocol/codex-acp` | `codex login`；或 `CODEX_API_KEY` / `OPENAI_API_KEY` | `codex login status`、`codex-acp --version` |
| Claude Code | `claude-agent-acp` | `npm install -g @agentclientprotocol/claude-agent-acp` | `claude auth login` 或 `claude-agent-acp --cli auth login --claudeai`；或 `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` | `claude auth status`、`claude-agent-acp --cli auth status --json` |
| Antigravity | `agy acp` | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy acp --login` 或交互式 `agy`；或 `GEMINI_API_KEY` | `agy --version`、`agy acp --help` |
| OpenCode | `opencode acp` | `curl -fsSL https://opencode.ai/v2/install \| bash` 或 `npm install -g @opencode/cli` | `opencode auth login` | `opencode auth list`、`opencode acp --help` |

完整的安装、登录、PATH 和 GUI 权限说明见 [后端安装与授权指南](docs/backend-setup.md)。

## 快速开始

### 1. 安装插件

在 DSH 插件管理器中安装本目录（bundle 的绝对路径），或用 CLI：

```bash
node scripts/setup.mjs doctor
node scripts/setup.mjs install --profile desktop
# 或直接使用 DSH CLI：
dsh plugin --profile <profile> add /absolute/path/to/dsh-acp-adapter
```

安装或更新插件后重启 DSH。若本仓库以 `link:` 方式加载，profile 会直接读取根目录的 `index.js` / `client.js`；修改源码后必须重新构建：

```bash
pnpm build
# 或 npx pnpm@10 run build
```

`index.js` 和 `client.js` 被 `.gitignore` 忽略，不会随 `git checkout` 恢复。

### 2. 安装并登录至少一个后端

任选一个后端执行安装和登录。无论是交互式登录还是 API key，凭据都由外部 CLI 自己管理；DSH 只负责启动它。

> **重要：**DSH 会清洗父进程中匹配 `KEY` / `PASSWORD` / `SECRET` / `TOKEN` 的环境变量。因此 API key 不能只写在 shell 里，必须写进该后端的 `env`，例如 `backends.codex.env.OPENAI_API_KEY`。

### 3. 检查后端状态

安装插件并重启 DSH 后，有两种方式确认后端是否可用：

1. **Settings → General → ACP 后端**：显示每个后端的可执行文件解析结果；“检测”会启动 CLI 做一次 initialize，并在后端支持时读取登录状态（可能耗时数秒）。
2. **任意会话中运行 `/acp-status`**：文本输出，包含安装命令、登录命令、验证命令和文档链接。

未安装的后端仍会出现在 preset 列表中，描述会直接给出安装命令；不需要先选 preset、再等第一次报错。

### 4. 新建会话

新建会话，在 hero 区的 Agent preset 控件中选择 `Codex CLI`、`Claude Code`、`Antigravity` 或 `OpenCode`，然后发送消息。也可以在模型选择器中选择 `ACP bridge → <backend>`，插件会在首轮自动 attach。

## 使用说明

### 选择后端与模型

选定 ACP preset 后，原有模型选择器只列出该后端提供的模型；权限下拉菜单列出后端提供的权限模式。两处都会显示后端确认的当前值。

### 命令

以下命令可在 ACP 会话的输入框中使用：

| 命令 | 用途 |
| --- | --- |
| `/acp-status` | 查看所有 ACP 后端的安装、登录和验证状态；`refresh` 重新解析可执行文件，`check [backend]` 启动后端做一次 initialize/auth 检测。 |
| `/acp-model` | 打开后端模型选择，或在命令后附模型 ID 直接切换并持久化。 |
| `/acp-effort` | 查看或切换后端思考强度（`thought_level`）并持久化。 |
| `/acp-permissions` | 查看并选择后端提供的权限模式并持久化。单次审批仍走 DSH 审批窗口。 |
| `/acp-pause` / `/acp-resume` | 暂停并保留排队项，或恢复派发。 |
| `/acp-restart [--fresh]` | 重启 CLI 进程（`--fresh` 清空后端上下文并保留当前选择的模型与权限模式）。 |
| `/acp-doctor [refresh\|check]` | 输出后端就绪度、当前绑定会话状态、已选项与脱敏诊断详情。 |
| `/acp-cmd [list\|<cmd>]` | 列出或转发后端通过 `available_commands_update` 声明的斜杠命令。 |
| `/acp-interrupt 新消息` | 停止当前回合并把这条消息优先安排到下一轮；可附图片和文件。 |

### 会话标题

- 后端通过 `session_info_update.title` 推送标题时，ACP Bridge 会把标题写入 DSH 的持久 `session/title` 事件，侧边栏立即更新。
- 如果后端不推送标题（OpenCode 2.4.2 当前实测未推送），首次回合结束后会做一次 `session/list` 回退查询；这是 best-effort，标题生成时间由后端决定。
- 用户手动重命名 DSH 会话后，后续后端标题不会覆盖；如果后端声明 `sessionCapabilities.title`，DSH 的改名也会同步回后端。
- 后端没有提供标题时，保留原有的本地首条用户消息标题。

### 停止、排队与插话

使用 DSH 原有的停止按钮可停止当前回合。生成期间可以使用 DSH 原有的排队和插话发送操作；插话会打断当前 ACP 回合并优先发送该条消息。

### 附件

图片和文件通过输入框附件入口导入。ACP Bridge 按后端握手能力发送：支持图片的后端收到图片内容，支持文件引用的后端收到 `resource` / `resource_link`；不支持时会在发送前给出明确错误。

## 配置

插件的默认配置在 [`cordis.patch.yml`](cordis.patch.yml)（默认 `includeBuiltins: true`）。需要局部覆盖某一个内置后端或禁用它时，只需在当前 profile 的 `cordis.patch.yml` 写出想改的字段，其余内置后端与默认 `command` / `args` / 候选路径会自动继承：

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    sidebarIconPlacement: trailing   # 或 leading
    shellPathProbe: false            # 若 Desktop PATH 与默认常见目录均未找到时可开启
    catalogCacheTtlMs: 86400000
    backends:
      codex:
        env:
          NO_BROWSER: '1'
          # OPENAI_API_KEY: sk-...
```

Desktop 进程的 PATH 通常比终端窄。建议用 `which codex-acp` / `which opencode` 的输出作为 `command` 绝对路径。完整字段、超时、resume 策略和自定义后端示例见 [DETAIL](docs/DETAIL.md#配置) 和 [后端安装与授权指南](docs/backend-setup.md)。

## 排错

| 现象 | 处理 |
|---|---|
| preset 或模型列表提示 `not installed` | 按描述或 `/acp-status` 的安装命令安装；安装后重启 DSH。 |
| `ACP_BINARY_NOT_FOUND` | `which <command>`；Desktop 下改用绝对路径。 |
| `ACP_AUTH_REQUIRED` | 按错误中的登录命令执行；或把 API key 写进该后端 `env`。 |
| Claude Code 在 GUI 中登录失败 | macOS Keychain 可能对 GUI 子进程不可见；在 backend `env` 设置 `CLAUDE_CODE_OAUTH_TOKEN` 或 `ANTHROPIC_API_KEY`。 |
| Antigravity 需要浏览器登录 | 在终端运行 `agy acp --login`（或交互式 `agy`），再重启 DSH。 |
| `ACP_START_TIMEOUT` | CLI 版本不兼容或启动过慢；查看日志中的 stderr 尾部诊断。 |
| `ACP_PROTOCOL_ERROR` | 常见于用 `npx` 包装时下载提示混入 stdout；安装固定二进制。 |
| `ACP_RESUME_UNAVAILABLE` | 后端不支持 resume/load；下一轮会创建新的 CLI 上下文，DSH 历史仍在。 |
| `ACP_SESSION_LIMIT` | 调大 `maxConcurrentSessions`，或关闭其他 ACP 会话。 |
| 侧边栏没有 ACP 图标 | 确认会话确实使用 ACP preset/模型；刷新页面确认 `projectionValues.acp` 存在。 |

先运行 `/acp-status` 通常能定位大部分安装/登录问题。更多错误码和诊断见 [DETAIL 的排错章节](docs/DETAIL.md#排错)。

## 安全与边界

- ACP CLI 以 DSH Host 的用户权限运行，**DSH sandbox 不覆盖它们**。
- 不把 DSH 的模型 API key、`DSH_*` 变量或 profile 秘钥传给外部 CLI；API key 需要用户显式配置在 backend `env`。
- 工具审批 fail-closed：`ctx.approval` 不可用时不会静默放行；`allowed-once` 只匹配 ACP `allow_once`。
- ACP 后端独立管理自己的系统提示词、历史和工具上下文；DSH 日志只记录桥接层可见的标准事件。
- 取消、归档、空闲回收都会关闭或回收 CLI 进程，不留下孤儿进程。

## 开发与测试

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test              # 全部单元/契约/Client 测试
pnpm test:layer3       # 隔离 DSH composition
npx tsx test/acp-smoke/smoke.mjs [backend…]
```

分层说明：

- `test/acp-unit`：ACP 客户端、normalizer、错误映射等纯逻辑。
- `test/acp-contract`：真实 NDJSON 进程 + `test/fake-acp.mjs` 的 ACP v1 契约测试。
- `test/dsh-unit`：Host 适配层、preset、projection、storage、title policy。
- `test/client-unit`：Client slot、图标、Composer、Settings 状态行。
- `test/integration/layer3.mjs`：隔离 `DSH_HOME` 中的真实 DSH Host 组合。
- `test/acp-smoke`：真实 CLI smoke；结果见 [RESULTS](test/acp-smoke/RESULTS.md)。

## 文档

- [后端安装与授权指南](docs/backend-setup.md) — 每个后端的安装、登录、环境变量、验证和 Desktop 注意事项。
- [设计与实现细节](docs/DETAIL.md) — 架构、配置、权限、标题、生命周期、排错。
- [DSH 侧接线设计](docs/dsh-acp-wiring.md) — 扩展点、Host 插件结构、LlmAdapter、projection、验收。
- [ACP 接入执行计划](docs/acp-execution-plan.md) — ACP v1 传输、状态机、后端能力矩阵、测试剧本。
- [OpenCode ACP 接入指南](docs/opencode-acp-integration.md) — OpenCode 专用说明。
