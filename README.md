# dsh-acp-adapter

把外部 ACP agent CLI（Codex CLI、Claude Code、OpenCode、antigravity / 反重力 CLI 等）接入 DeepSeek Harness，作为正常的 DSH 会话显示，并用不同 CLI 图标区分。

## 设计文档

- [DSH 侧接线设计](docs/dsh-acp-wiring.md) — 扩展点选择、会话生命周期、Host 插件结构、LlmAdapter、工具桥、权限、session projection、侧边栏图标、持久化与验收。
- [ACP 接入详细执行计划](docs/acp-execution-plan.md) — ACP v1 协议与零 SDK 冲突传输层、`AcpClient` 契约对齐、工具/权限/恢复/取消状态机、Codex (`codex-acp`) / Antigravity (`agy acp`) / Claude Code (`claude-agent-acp`) 启动与能力矩阵、Fake ACP Server 16 剧本、分层测试与 M0–M4 执行排期。
- [OpenCode ACP 接入指南](docs/opencode-acp-integration.md) — 内置 `opencode acp` 后端：安装/登录、默认配置与覆盖、能力映射、验收清单与排错。

## 一句话方案

不要替换 DSH 的 `AgentFactory`，也不要把 ACP 做成 subagent；把 ACP 注册成一个自定义 `LlmAdapter`（provider `acp`），让标准 agent loop 继续拥有会话；用 agent preset 标记后端，用 session projection + `sidebar.session.row.trailing` 显示 CLI 图标。

## 如何使用（Desktop / Web）

插件已安装到 profile 后（本机 `desktop` profile 以 `link:` 指向本仓库），按下面方式使用。ACP 后端是外部 CLI，需要单独安装：

> **本仓库以 `link:` 方式加载时，profile 直接读取根目录的 `index.js` / `client.js`。修改源码后必须重新执行 `pnpm build`（或 `npx pnpm@10 run build`）生成这两个文件；它们被 `.gitignore` 忽略，不会随 git checkout 恢复。**

| 后端 | 安装命令 | 登录方式 |
|---|---|---|
| Codex CLI | `npm install -g @agentclientprotocol/codex-acp` | 复用 `~/.codex` 登录（`codex login`）；Codex CLI 本身没有 ACP 子命令，必须装 `codex-acp` |
| Claude Code | `npm install -g @agentclientprotocol/claude-agent-acp` | `claude login` 或 `ANTHROPIC_API_KEY` |
| Antigravity | 官方分发的 `agy`（npm 上没有） | `agy acp --login` 或 `GEMINI_API_KEY` |
| OpenCode | 官方安装脚本（opencode.ai），或 `npm install -g @opencode/cli` | `opencode auth login` |

OpenCode 已作为第四个内置后端接入（`opencode acp`），安装 CLI 后即可在 preset 或模型选择器中使用；完整说明见 [OpenCode ACP 接入指南](docs/opencode-acp-integration.md)。

**方式 A：New Session 的 preset 控件（推荐）**

1. 新建会话，在 hero 区（输入框上方）的 Agent preset / 当前模式控件里选择 `Codex CLI`、`Claude Code`、`OpenCode` 或 `Antigravity`；
2. 等待 CLI 返回模型和权限模式后即可切换，也可直接发消息。CLI 的工具调用会镜像成 `acp_tool`，单次权限请求走 DSH 自己的审批弹窗；
3. 会话侧边栏显示对应 CLI 图标，会话日志仍是标准 DSH 事件。

**方式 B：模型选择器**

在模型选择器里选择 `ACP bridge → Codex CLI` 也能直接使用：插件会在首轮自动 attach 到该后端（无需先选 ACP preset）。

> 列表里没有 ACP 后端时：确认「设置 → 插件」里 `ACP Bridge` 已启用并重启 DSH。后端 CLI 未安装时 preset 仍会列出（描述带 “not found” 提示），首次使用的错误信息会给出安装命令；也可用下方绝对路径配置。

### ACP 会话操作

选定 ACP 预设后，原有模型选择器只列出该后端为当前会话提供的模型，原有权限上拉菜单列出后端权限模式。两处都会显示后端确认的当前选项。生成期间可用 DSH 原有的排队与插话发送操作，插话会打断当前 ACP 回合并优先发送该条消息。

当前模型提供思考强度选项时，可以在同一个模型菜单中选择档位。收到后端的上下文用量后，输入框下方的占用表会显示百分比，点开可查看已用 token 和窗口总量。

以下命令也可在 ACP 会话的输入框中使用。

| 命令 | 用途 |
| --- | --- |
| `/acp-model` | 打开后端模型选择，或在命令后附模型 ID 直接切换。 |
| `/acp-permissions` | 查看并选择后端提供的权限模式。后端发起的单次审批仍走 DSH 审批窗口。 |
| `/acp-pause`、`/acp-resume` | 暂停并保留排队项，或恢复派发。暂停中的活动回合会停止。 |
| `/acp-interrupt 新消息` | 停止当前回合，将这条消息优先安排到下一轮。可附图片和文件。 |

使用 DSH 原有的停止按钮可停止当前回合。后端发起结构化提问时，直接在原生表单作答。历史里的 ACP 提问卡片显示题目和处理状态。通过输入框的附件入口导入图片和文件，ACP 桥接按后端握手能力发送。

### 配置后端路径（Desktop 推荐绝对路径）

Desktop 进程的 PATH 可能比终端窄。编辑当前 profile 的 `cordis.patch.yml`（`config` 是整体替换，不是深度合并，要写全所有想保留的后端），例如：

```yaml
- id: acp-bridge
  config:
    backends:
      codex:
        command: /Users/you/.local/bin/codex-acp
        label: Codex CLI
        env:
          NO_BROWSER: '1'
```

重启 DSH 生效。更多配置项（超时、resume 策略、authHint、自定义 ACP server）见 [DETAIL](docs/DETAIL.md)。

## 状态

**本项目已构建并在隔离 DSH profile 完成分层验证。本机 desktop profile 通过 `link:` 加载工作区的构建产物。**

- Host 插件：`src/*.ts` → `index.js`（provider `acp`、`acp_tool`、`acp` projection、agent presets、storage、生命周期）。
- ACP 核心：`src/acp/*`（零 `@agentclientprotocol/sdk` 运行时依赖的自研 NDJSON JSON-RPC 2.0 客户端）。
- Client 插件 `src/client/*` → `client.js`。侧栏的 ACP 会话行按当前后端显示 16 px 图标，悬停显示后端名称。
- 验证包含 ACP 线缆契约、Host 和 Client 单测、隔离 `DSH_HOME` 集成与真实 CLI smoke。
- OpenCode 已作为第四个内置后端加入（preset、图标、默认配置、smoke 目录）；本机 PATH 未安装 OpenCode，真实 ACP 兼容性由用户实测。

关键待验证项（`docs/dsh-acp-wiring.md` §2.7）已在隔离 composition 中确认：

1. `agentPresets.register({ plugins: [] })` 可用，空 preset 能创建会话（Layer 3）；
2. preset roster 通过 `agentPresets.list()` 暴露自定义 preset（GUI picker 的数据源）；GUI 渲染本身未在无头环境实测；
3. `agent.model.select()` 在 `agent/created` 中生效（首轮前路由到 `acp/<backend>`）；
4. pre-tool permission 会产生 `approval/asked`，且早于 `tool/call`（不依赖先有工具节点）；
5. Session log 仅含标准事件；archive/dispose 会立即回收 CLI 进程。

详见 [设计与实现细节](docs/DETAIL.md)、[Layer 3/4 验证结果](test/acp-smoke/RESULTS.md)。
