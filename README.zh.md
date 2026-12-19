<p align="center">
  <img src="icon.svg" width="96" height="96" alt="ACP Bridge">
</p>

<h1 align="center">ACP Bridge</h1>

<p align="center">把外部 ACP v1 agent CLI（Codex CLI、Claude Code、Antigravity、OpenCode）作为普通 DeepSeek Harness 会话使用。</p>

<p align="center"><a href="README.md">English</a> | 中文</p>

ACP Bridge（`dsh-acp-adapter`）将遵循 [Agent Client Protocol（ACP）](https://agentclientprotocol.com/) v1 的外部 agent CLI 接入 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness)。接入后的 agent 会作为普通 DSH 会话出现在侧边栏、时间线和审批流程中，同时保留各 CLI 自身的模型、工具、权限模式与登录态。

> **安全提示：**仅支持 ACP **v1**。外部 CLI 以 DSH Host 的用户权限运行，**不受 DSH sandbox 覆盖**。启动子进程前会清洗宿主凭据与 `DSH_*` 变量；工具审批严格 fail-closed。

## 核心能力

- **后端即普通会话**：为每个后端注册身份 preset（`acp-<id>`），不替换 DSH 的 `AgentFactory`，不新增自定义 `SessionEvent`，也不向非 ACP 预设的原生模型选择器注入 `acp` 提供商。
- **原生对话体验**：完整支持标准消息、思考过程、停止、排队、`/acp-interrupt`、原生审批弹窗与按后端区分的侧边栏图标。
- **原生模型、思考强度、权限与扩展 `configOptions` 控制**：在 Composer 与头部胶囊中展示后端确认的模型、思考强度、权限模式及厂商声明的扩展 `configOptions`（重启或新建同后端会话时按依赖级联重放），并支持 `/acp-model`、`/acp-effort`、`/acp-permissions`、`/acp-option` 与 `/acp-orchestrator`。
- **后端专属斜杠命令零冲突直通**：将当前 ACP 后端的斜杠命令（如 Antigravity 的 `/grill-me`、`/boost`、`/teamwork` 及工作区 Skills）通过 `agent.ctx` 会话级作用域注入该会话的 `/` 菜单，不污染普通 DSH 会话，且与 DSH 内置命令重名时自动映射前缀别名（如 `/agy-plan`、`/agy-compact`、`/claude-compact`），触发时仍向后端发送原始命令。
- **Kind 感知原生工具视图与 5 态步骤/后台任务接入**：按 ACP `kind` 将镜像工具路由至 DSH 原生终端、Diff、代码阅读、搜索、网页、问答、`todo_write` 以及紧凑步骤/`manage_task` 视图（带 `ErrorBoundary`），并将 ACP v2 与 ACP v1（`agy` 后台 `run_command`/`manage_task`、Claude `Bash`）后台任务统一接入 DSH Session 面板原生 **Background jobs**（`ctx.jobs`）。
- **实时状态、套餐用量与诊断交互**：`AcpStatusDock` 自动提示未安装、未登录、暂停状态、高水位配额预警与 5 态 `plan` / `update_steps` / `TodoWrite` 清单（全完成后自动收起）；`AcpHeaderPill` 展示套餐滑动窗口用量、本会话累计费用，并提供扩展选项切换、重启 CLI、重置上下文、暂停/恢复与一键复制脱敏诊断。
- **附件、结构化提问与 Worktree**：按握手 `promptCapabilities` 发送图片/文件，将 ACP 表单提问映射为原生 DSH 表单，同步后端会话标题，支持 linked Git worktree 与空闲静默回收。

## 支持的后端

| 后端 | 启动命令 | 安装 | 登录 / 凭据 | 验证 |
|---|---|---|---|---|
| Codex CLI | `codex-acp` | `npm install -g @agentclientprotocol/codex-acp` | `codex login`；或 `CODEX_API_KEY` / `OPENAI_API_KEY` | `codex login status`、`codex-acp --version` |
| Claude Code | `claude-agent-acp` | `npm install -g @agentclientprotocol/claude-agent-acp` | `claude auth login` 或 `claude-agent-acp --cli auth login --claudeai`；或 `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` | `claude auth status`、`claude-agent-acp --cli auth status --json` |
| Antigravity | `agy acp` | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy acp --login` 或 `agy`；或 `GEMINI_API_KEY` | `agy --version`、`agy acp --help` |
| OpenCode | `opencode acp` | `curl -fsSL https://opencode.ai/v2/install \| bash` 或 `npm install -g @opencode/cli` | `opencode auth login` | `opencode auth list`、`opencode acp --help` |

完整的安装、登录、Desktop `PATH`、自定义后端和错误码说明见 [docs/backend-setup.zh.md](docs/backend-setup.zh.md)。

## 快速开始

### 1. 安装插件

环境要求：Node.js `>= 22.0.0`，DSH `>= 0.3.0-rc.1`。

**从 npm 安装（推荐 —— 支持 DSH 原生更新检测与提示）：**

在 DSH 侧边栏打开 **插件 → 添加插件** 并输入 `dsh-acp-adapter`，或在终端执行：

```sh
dsh plugin --profile <profile> add dsh-acp-adapter
```

npm 注册表包内置预编译产物（`index.js`、`client.js`），无需批准构建脚本；后续发版后，打开 **插件 → ACP 桥接** 或在**插件**列表页点击**刷新**即可自动检测并提示一键更新。

**从 DSH「发现」标签页安装（可选自定义插件索引）：**

若已在 **插件 → 实验性插件** 中开启**自定义插件索引**，可在**发现**标签页添加索引源 `https://raw.githubusercontent.com/GafaiZheung/dsh-acp-adapter/market-index/index.json`（或仓库地址 `https://github.com/GafaiZheung/dsh-acp-adapter`）浏览与安装 `dsh-acp-adapter`。

**从本地源码克隆安装：**

```sh
git clone https://github.com/GafaiZheung/dsh-acp-adapter.git
cd dsh-acp-adapter
pnpm install
pnpm run doctor
pnpm run setup -- install --profile desktop
```

按提示重启 DSH。若通过 `link:` 挂载本仓库，修改 `src/` 后需重新执行 `pnpm run build`。

### 2. 安装并登录至少一个后端 CLI

按上表安装并登录任一后端。由于 DSH 会清洗父进程中匹配 `KEY`、`PASSWORD`、`SECRET`、`TOKEN` 的环境变量，API key 必须显式写在 `backends.<id>.env` 中，不能仅 export 到 shell。

### 3. 检查状态并新建会话

打开 **Settings → General → ACP 后端**（或在任意会话运行 `/acp-status`）确认二进制解析与登录状态。新建会话，在 hero 区 preset 选择器直接选中对应后端预设（`Codex CLI`、`Claude Code`、`Antigravity`、`OpenCode` 或自定义后端）即可开始对话。

## 斜杠命令

| 命令 | 用途 |
|---|---|
| `/acp-status [refresh\|check [backend]]` | 查看各后端安装、登录状态与已缓存套餐用量（`refresh` 重新解析可执行文件；`check` 执行 `initialize` 并读取登录与配额状态）。 |
| `/acp-usage [refresh\|all\|<backend>]` | 查看当前会话或各后端的套餐窗口百分比、重置倒计时、上下文占用与会话累计费用（`refresh` 强制刷新配额）。 |
| `/acp-model [id]` | 打开或切换后端模型并持久化。 |
| `/acp-effort [level]` | 查看或切换后端思考强度（`thought_level`）并持久化。 |
| `/acp-permissions [mode]` | 查看或切换后端权限模式并持久化。 |
| `/acp-option [list\|<id> [value]]` | 按 `configId` 查看或切换任意 ACP `configOptions`（含厂商扩展选项）。 |
| `/acp-orchestrator [id]` | 配置后端声明的 Orchestrator 规划/执行控制项，或切换 Antigravity Orchestrator 预设模型。 |
| `/acp-pause` / `/acp-resume` | 暂停会话并保留排队项，或恢复派发。 |
| `/acp-restart [--fresh]` | 重启 CLI 进程（`--fresh` 重置 ACP 上下文同时保留已选模型和权限模式）。 |
| `/acp-doctor [refresh\|check]` | 输出后端就绪度、当前会话 FSM/worktree 状态、已选项与最近脱敏诊断。 |
| `/acp-cmd [list\|<cmd>]` | 列出当前后端已解析的斜杠命令快捷入口（含无冲突别名映射），或携带附件透传原始后端命令。 |
| `/acp-interrupt <新消息>` | 取消当前回合并将新消息（含附件）优先安排到下一轮。 |

## 配置

打开 DSH 的 **插件 → ACP 桥接** 页面即可像内置子智能体插件一样可视化配置并实时保存生效（包括 `maxConcurrentSessions`、`catalogCacheTtlMs`、`includeBuiltins`、`registerPresets`、`sidebarIconPlacement`、`shellPathProbe`、`debug` 以及各后端开关、命令路径与空闲回收时长）。

默认 [`cordis.patch.yml`](cordis.patch.yml) 开启了 `includeBuiltins: true`，因此在 profile 的 `cordis.patch.yml` 中只需写出需要局部覆盖的字段，其余内置后端会自动继承：

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    sidebarIconPlacement: trailing   # 或 leading
    shellPathProbe: false            # 若 Desktop PATH 与常见目录均未找到 CLI 可开启
    backends:
      codex:
        env:
          NO_BROWSER: '1'
          # OPENAI_API_KEY: sk-...
```

完整配置字段见 [docs/DETAIL.zh.md](docs/DETAIL.zh.md#配置参考)，自定义 ACP CLI 示例见 [docs/backend-setup.zh.md](docs/backend-setup.zh.md#自定义-acp-后端)。

## 文档导航

- [后端安装与授权指南](docs/backend-setup.zh.md) — 分后端安装、登录、Desktop `PATH`、自定义后端与 `ACP_*` 错误码。
- [功能与配置参考](docs/DETAIL.zh.md) — 完整配置字段、界面交互行为、排错速查与卸载说明。
- [架构说明](docs/architecture.zh.md) — Cordis 扩展点、分层模块映射、双状态机生命周期与安全边界。
- [开发指南](docs/development.zh.md) — 贡献者搭建教程、Bundle 约束、4 层测试矩阵、新增内置后端与分发方式。
- [AGENTS.md](AGENTS.md) 与 [docs/AGENTS.md](docs/AGENTS.md) — 面向 AI 与开发者的仓库规则与文档规范。

## 参与贡献

欢迎参与贡献！详见 [CONTRIBUTING.zh.md](CONTRIBUTING.zh.md) 与 [开发指南](docs/development.zh.md)。

## 许可证

[MIT](LICENSE)
