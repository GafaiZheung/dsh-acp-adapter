# Layer 3 / Layer 4 验证结果（ACP Bridge）

> 生成环境：macOS arm64，DeepSeek Harness `0.2.2-rc.5`（Desktop 安装版），Node `v22.23.1`。
> 所有隔离验证都在 `/tmp` 下的临时 `DSH_HOME` 中进行；**未改动 `/Applications/DeepSeek Harness.app`，未向 `~/.dsh` 的任何正式 profile 安装本插件**。

## 命令

```bash
pnpm run typecheck                  # tsc --noEmit
pnpm test                           # Layer 1 + 2 + Host/Client 单测（vitest，全部 171）
pnpm run build                      # index.js + client.js
pnpm run test:layer3                # 隔离 DSH_HOME 的真实 host 集成（51 项）
npx tsx test/acp-smoke/probe.mjs <backend> [--prompt ...] [--json]
npx tsx test/acp-smoke/smoke.mjs [backend ...] [--allow] [--out results.json]
```

原始结果文件：`test/acp-smoke/results-*.json`。

## Layer 1–2（本地进程级，无外部依赖）

| 层 | 命令 | 结果 |
|---|---|---|
| Layer 1 `src/acp/` 纯逻辑 | `vitest run test/acp-unit` | **68/68 通过** |
| Layer 1 Host 适配层 | `vitest run test/dsh-unit` | **64/64 通过** |
| Layer 2 进程级契约（T1–T16） | `vitest run test/acp-contract` | **27/27 通过** |

Layer 2 覆盖：T1 文本/思考、T2 工具、T3 立即完成工具、T4 update-first、T5 多工具、T6 diff/大内容截断、T7 failed/未闭合结算、T8 权限 allow/reject、T9 只有 allow_always 时 fail-closed、T10 permission-before-tool、T11 带 pending permission 的 cancel、T12 忽略 cancel 的进程被杀且无孤儿、T13 resume / `-32002` / load 回放抑制、T14 `-32000` 认证错误映射、T15 启动噪声/启动超时/坏 JSON/超长行/崩溃与 stderr 脱敏、T16 未声明反向 RPC 立即 `-32601` + 文本洪泛下控制面不饿死。每个场景都断言 `close()` 后 PID 消失，并把出站参数对照 `@agentclientprotocol/sdk@1.4.0` 的 `schema.json` 校验（SDK 只在 devDependencies）。

## Layer 3：隔离 DSH 集成（`pnpm run test:layer3`）

测试 composition：shipped `headless` 模板 + 本插件 bundle + 两个测试 bundle（approval answerer、driver）+ 测试专用 `agent-preset-registry` + 两个 fake ACP backend；关闭 shipped headless runner。结果：**52/52 检查通过**。

### `docs/dsh-acp-wiring.md` §2.7 待验证项结论

| # | 待验证项 | 结论 | 证据 |
|---|---|---|---|
| 1 | `agentPresets.register({ plugins: [] })` 可用 | ✅ 成立 | 两个空 preset `acp-fake` / `acp-fake2` 注册成功并用于创建会话 |
| 2 | New Session preset roster 展示自定义 preset | ✅ 数据源已验证（GUI 渲染未在无头环境实测） | `agentPresets.list()` 返回 `standard / acp-fake / acp-fake2 / acp-ghost`；其中 `acp-ghost` 的 CLI 不可解析但仍会列出（描述标注未安装），保证 GUI 里始终能看到后端入口 |
| 3 | `agent.model.select()` 在 `agent/created` 生效 | ✅ 成立 | 会话以 `deepseek-official/deepseek-flash` 创建，首轮前 `agent.model.current()` 已是 `acp/fake` |
| 4 | pre-tool permission 的 approval 行为 | ✅ 成立（answerer 代 UI） | `approval/asked` 存在且 seq 早于 `tool/call`；`allowed-once` / `rejected` 均正确映射回 ACP |
| 5 | Session log 仅标准事件 | ✅ 成立 | 51 项检查中「no ACP-specific event types」「seq contiguous」「turn/step/tool 配对」全部通过 |
| 6 | archive / dispose 立即退出子进程 | ✅ 成立 | 心跳标记采样：archive 后与 plugin dispose 后进程数均归零；无孤儿 |
| 7 | replay / resume 完整 | ✅ 成立 | 持久化 JSONL 无坏行、seq 连续、tool 调用与结果一一对应；archive 后下一轮通过持久化 ACP session id resume |
| 8 | storage 持久化 | ✅ 成立 | 插件 storage domain（`acp_bridge.sessions`）写入 `acpSessionId`；未写入 session log |
| 9 | 真实 `~/.dsh` 未被改动 | ✅ 成立 | runner 前后比较 `~/.dsh` mtime 一致；所有写入限于一次性 `/tmp/dsh-acp-layer3` |

> 未在 GUI 中逐像素验证 preset picker 与 approval 弹窗渲染；其数据链路（roster Remote、`projectionValues.acp`、`approval/asked` 审计）已被上述用例覆盖。

## Layer 4：真实 backend smoke（S0–S8）

`--allow` 表示允许 smoke 在收到 permission 时选择 `allow_once`（仅用于一次性测试命令）。

| backend | 版本 | ACP/capability 快照 | S0 | S1 | S2 new | S2 prompt | S3 tool | S4 permission | S5 cancel | S6 resume | S7 close |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **codex** (`@agentclientprotocol/codex-acp`) | 2.10.0 | protocol v1；`resume/close/loadSession` 均声明；`authMethods=[api-key]`；`agentInfo=Codex 2.10.0` | ✅ | ✅ | ✅ | ✅ `smoke-ok`（7.9–11.7s，多次复现） | ✅ 2 次 tool-start + 完成 | ⏭ SKIP：默认 agent 模式下未请求权限 | ✅ abort 3.0s（`session/cancel` 生效） | ✅ `session/resume` 成功；resume 后 prompt 曾多次返回 `resumed-ok`，后续重复运行时上游限流导致 90–300s 超时 | ✅ pid 退出 |
| **dsh-acp loopback** (`@deepseek-ai/dsh-acp`) | dsh 0.2.2-rc.5 | protocol v1；`resume/close`；`agentInfo=deepseek-harness-acp 0.0.1` | ✅ | ✅ | ✅ | ⏭ SKIP：隔离 profile 无模型凭据 | ⏭ | ⏭ | ⏭ | ✅ | ✅ pid 退出 |
| **claude-code** (`@agentclientprotocol/claude-agent-acp`) | 0.110.1 | protocol v1；`resume/close`；`agentInfo=Claude Agent 0.110.1`；`authMethods=[]` | ✅ | ✅ | ✅ | ❌ 上游 `402 insufficient balance`（账号余额不足） | ⏭ SKIP（上游不可用） | ⏭ SKIP | ⏭ SKIP | ❌ `-32002 Resource not found`（声明了 resume 但跨进程不可用） | ✅ pid 退出 |
| **hermes** (`hermes-acp`) | 0.19.0 | protocol v1；`resume/close/loadSession`；`authMethods=[deepseek, hermes-setup]` | ✅ | ✅ | ❌ `-32603`：`Operation not permitted: /Users/gafai/.hermes/logs/agent.log` | ⏭ | ⏭ | ⏭ | ⏭ SKIP（无 session） | ✅ pid 退出 |
| **antigravity** (`agy`) | 未安装 | – | ⏭ SKIP：`agy` 不在 PATH | – | – | – | – | – | – | – | – |
| **opencode** (`opencode acp`) | 2.4.2（`~/.opencode/bin`） | 已做 initialize/newSession/prompt probe；未跑完整 S0–S8 | ✅ | – | – | – | – | – | – | – | – |

S8（两个 backend 并列、侧边栏图标区分）属于 DSH-UI 属性，已由 Layer 3 的双 backend projection 断言覆盖，未对真实 CLI 重复执行。

### 跳过/失败原因与后续验证方法

- **antigravity**：本机未安装 Antigravity CLI。后续：按官方文档安装 `agy`，执行 `agy acp --login`（或配置 `GEMINI_API_KEY`），然后运行
  `npx tsx test/acp-smoke/smoke.mjs antigravity --allow`。
- **opencode**：本机 `opencode` 2.4.2 已可启动 ACP probe，但完整 S0–S8 尚未跑；回合中未观察到标题推送，标题回退为 `session/list`。命令：
  `npx tsx test/acp-smoke/probe.mjs opencode --allow`（或设置 `ACP_SMOKE_OPENCODE_BIN` 指向实际二进制）。
- **hermes**：`initialize` 正常，但 `session/new` 需要写 `~/.hermes/logs/agent.log`，被本会话的 workspace-write 文件沙箱拒绝（`EPERM`），因此返回 `-32603`。这不是协议不兼容。后续：在非沙箱环境（或给 `~/.hermes` 写权限）重跑同一命令即可。
- **claude-code**：ACP 协议层全部正常（initialize/session/new），但账号余额不足导致模型调用返回 402；`resume` 声明了却返回 `-32002`。后续：为对应账号充值/换可用账号后重跑，或等待上游修复跨进程 resume。
- **codex**：稳定通过 S0/S1/S2/session-new/S3 工具/S5 cancel/S6 resume/S7，文本与 `resumed-ok` 也曾多次通过；重复压力运行时会遇到上游模型限流（单轮 90–300s 超时，S6b 因此在本轮记录为 FAIL）。另观察到 `session/cancel` 后立即再 prompt 时 adapter 偶发永久不响应；插件已实现「cancelled prompt 后回收 CLI 进程」的兜底（见 `src/bindings.ts`），这是为真实后端加入的健壮性措施。
- **安装方式**：`codex-acp` / `claude-agent-acp` 安装到 `/tmp/acp-tools`（`npm install --prefix /tmp/acp-tools …`），未做全局安装；codex 的 `CODEX_HOME` 指向 `/tmp/codex-home`（复制 `~/.codex/auth.json`+`config.toml` 的隔离副本），避免写入用户真实 `~/.codex`。测试完成后该副本已删除。

## 标题与 auth 状态探针（2026-11-26）

- `codex-acp 2.12.0`：initialize 声明 `auth.status`、`sessionCapabilities.title`；prompt 结束后发送 `session_info_update {"title":"..."}`。本机复现成功。
- `claude-agent-acp 0.112.0`：源码/变更记录确认 0.99.1+ 会转发或生成标题；本机未安装，未做 live smoke。
- `agy 1.5.17`：二进制包含 `session_info_update ... title=%q`，未做 live smoke。
- `opencode 2.4.2`：本地 probe 未观察到 `session_info_update.title`；`session/list` 可返回标题，因此 bridge 增加首轮后的 list 回退。

## DSH Web 上下文窗口验收（2026-11-27）

用隔离 DSH Web profile 新建 ACP 会话，读取后端的模型和权限目录，发送一条测试消息，再通过 `acpComposer/contextUsage` 读取占用。`acpStatus/list` 同时可用。

| 后端 | 模型数 | 权限模式数 | 已用 / 窗口总量（token） |
| --- | ---: | ---: | ---: |
| Codex ACP 2.12.0 | 10 | 4 | 20,557 / 475,000 |
| Antigravity 1.5.17 | 11 | 4 | 9,543 / 1,048,576 |
| OpenCode 2.4.2（本地模型服务） | 1 | 2 | 811 / 32,768 |

Codex 和 Antigravity 使用本机已配置的模型服务。OpenCode 默认上游在探测时间内未返回，改用真实 CLI 和隔离的本地模型接口复测。Claude Code 跳过本轮实机验收。另用模拟 ACP 验证了同一会话在生成中的占用更新、模型与权限切换，以及模型切换后清除原窗口占用。

## 结论

- 分层实现与全部本地可重复验证（Layer 1/2/3 + loopback + codex 真实 ACP 往返）通过；未发现需要修改 DSH 安装目录或正式 profile 的问题。
- 真实 CLI 的完整 S0–S8 受**账号/沙箱/上游限流**影响的后端均已在表格中逐项标出原因，未伪造通过。
