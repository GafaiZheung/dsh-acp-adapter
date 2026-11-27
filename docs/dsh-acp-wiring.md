# DSH × ACP 接线设计（DSH 侧）

> 目标运行版本：DeepSeek Harness `0.2.2-rc.5`（Desktop / Web profile）  
> 文档范围：**DSH 侧如何接线**，包括扩展点选择、会话生命周期、Host 插件结构、模型适配器、工具桥、权限、投影、侧边栏图标、持久化与验收。  
> ACP 协议细节、Codex / Claude Code / antigravity 的启动参数与能力矩阵，由独立的 ACP 执行计划承接；本文只定义双方交界的 `AcpClient` 契约和 DSH 侧约束。

**阅读路径：**

- 只想判断方案是否可行：§0 → §2 → §3 → §10.3。
- 要写 Host 插件：§4 → §5 → §6 → §7 → §8 → §10 → §11。
- 要写 Client/图标：§9。
- 要做验收/排期：§12 → §14 → §15 → §16。

---


## 0. TL;DR

一句话：**不要把 ACP 做成新的 Agent，也不要把 ACP 做成 subagent；把 ACP 伪装成一个 `LlmAdapter`，让 DSH 标准 agent loop 继续拥有会话。**

具体接线：

1. **Provider 路由 `acp`**：注册一个自定义 `LlmAdapter`，模型 id 就是后端 id（`codex`、`claude-code`、`antigravity`、`opencode`，后者对应 OpenCode CLI）。`stream(options)` 通过 `options.sessionId` 找到会话，把最新用户消息发给 ACP CLI，把 ACP 的文本/思考/工具更新翻译成 `StreamChunk`。
2. **Agent preset = 后端身份**：为每个 CLI 注册一个 preset（`acp-codex`、`acp-claude-code`、`acp-antigravity`、`acp-opencode`）。用户在 New Session 里选 preset，DSH 就创建一条**普通 root session**，header / preset projection 记录后端身份。
3. **Session projection = 图标数据源**：Host 注册一个 `acp` projection（`wire + summary`），从 `agentPreset` 推导 `{ backend, label, icon }`；Client 在 `sidebar.session.row.trailing` 读取 `projectionValues.acp`，渲染 14–16px CLI 图标。
4. **工具调用 = 反射工具**：ACP 的 `tool_call` 映射为 DSH 的 `tool-call`，工具名固定为内部工具 `acp_tool`；`acp_tool.execute()` 不执行命令，只等待 ACP 的 `tool_call_update` 完成并把结果作为 `tool/result` 返回。这样时间线、工具卡片、replay 都使用 DSH 原生机制。
5. **权限 = DSH approval**：ACP `session/request_permission` 映射到 `ctx.approval.request()`；用户拒绝/取消/超时都 fail-closed。
6. **不新增 SessionEvent 类型**：durable facts 只使用 `turn/*`、`step/*`、`user/message`、`assistant/message`、`tool/call`、`tool/result` 等现有事件。ACP 的 session id、进程状态等放在插件自己的 storage，不写进 session log。

这样做的结果：**从 SessionStore、会话列表、Chat 渲染、工具卡片、审批、归档、fork、resume 的角度看，ACP 会话就是一条正常 DSH 会话。**  
代价：ACP 进程的内部上下文是外部状态，不在 DSH log 里；详见 §10.3 的保真性边界。

---

## 1. 目标与非目标

### 1.1 目标

- 在 DSH Web UI 中创建、打开、继续 ACP 驱动的会话，与原生 DeepSeek 会话并列显示。
- 会话列表用不同 CLI 图标区分 Codex / Claude Code / antigravity / 其他后端。
- 复用 DSH 原生能力：
  - 会话历史、分页、搜索、标题、fork、archive；
  - Chat 时间线、reasoning、工具调用卡片；
  - 权限/审批 UI；
  - 工作目录、workspace、session list、composer；
  - 进程生命周期由 DSH 管理。
- ACP 后端故障不能拖垮 DSH Host；不能产生孤儿进程；不能把未记录的上下文偷偷塞给 CLI。
- 不修改 DSH 安装目录、不替换全局 agent loop、不依赖私有 RPC。

### 1.2 非目标（v1 明确不做）

- 不做 ACP 服务端（把 DSH 暴露成 ACP backend 是 `@deepseek-ai/dsh-acp` 的方向，反过来）。
- 不做 ACP subagent provider；subagent-origin 会话在侧边栏默认隐藏，且外部 child 是一次性执行。
- 不实现“把 ACP 会话变成 DSH 子代理”的嵌套树。
- 不把 ACP CLI 的内部 tool 调用变成 DSH 真实工具执行；CLI 自己执行，DSH 只做镜像展示。
- 不新增第三方 `SessionEvent` 类型；不修改 session format。
- 不做 ACP plan / commands / modes 的完整 UI（v1 可只记录/忽略，v2 再映射）。
- 不保证依赖 DSH 模型请求的辅助功能在 ACP 会话上可用：compaction、auto-review 等会带 `purpose`，adapter 默认拒绝；session title 先本地处理，随后由后端 `session_info_update.title` / `session/list` 覆盖。
- 不承诺 ACP CLI 的 sandbox 与 DSH sandbox 等价；见 §13。

---

## 2. 现状与约束（DSH 0.2.2-rc.5）

### 2.1 会话日志是唯一事实源

DSH 的一条会话是 append-only `SessionEvent` 日志；`turn/start`、`step/start`、`user/message`、`assistant/message`、`tool/call`、`tool/result`、`turn/end` 等是 durable facts。UI 的 Chat、工具卡片、replay、fork、resume 都从这些事件派生。

参考：

- `@deepseek-ai/dsh/docs/architecture.md` — “Session log is the source of truth”
- `@deepseek-ai/dsh/docs/subsystems/session.md`
- `@deepseek-ai/dsh/docs/subsystems/conversation.md`

**接线含义：** ACP 的文本、思考、工具调用必须落成上述现有事件，不能另起一套日志。

### 2.2 Agent loop 与 AgentFactory 是单槽的

`ctx.agents` 提供 `create()` / `resume()` / `register()`；真正的创建由某个插件通过 `ctx.agents.setFactory(factory)` 注册的 **唯一** `AgentFactory` 完成。当前安装里是 `@deepseek-ai/dsh-agent-loop`。

`setFactory()` 的契约写得很明确：**已经注册了 factory 时再注册会抛错**；disposer 只清除自己的槽。`AgentFactory` 是全局单例，不是按会话路由的注册表。

参考：

- `@deepseek-ai/dsh/docs/subsystems/core.md`
- `@deepseek-ai/dsh-agent/src/index.ts` — `AgentRegistry.setFactory`
- `@deepseek-ai/dsh-agent-loop/src/index.ts` — `ctx.effect(() => ctx.agents.setFactory(this), ...)`

**接线含义：** 不能简单地“给 ACP 再注册一个 factory”。替换现有 factory 会影响所有会话，包括原生 DeepSeek 会话。

### 2.3 在 agent loop 之外发布的 session 不会自动持久化

`ctx.sessions.create()` 的 JSDoc 明确说：持久化不是 SessionStore 自己实现的；agent 生命周期会给每个已发布 session 挂上 session-log writer，**“a session published outside that lifecycle persists nothing”**。

`@deepseek-ai/dsh-session-persistence` 的 JSONL backend 也确实按 `session/event` 路由到该 session 的 active write handle；没有 active handle 就没有写入。

**接线含义：** 自定义 Agent + `ctx.sessions.create()` 的路线，必须自己重做 persistence、scope、inbox、status、cancellation、agent/created 顺序等一整套；不建议 v1 走。

### 2.4 subagent-origin 会话不会出现在正常侧边栏

`@deepseek-ai/dsh-client-ui-workspace` 的 README 明确：**“subagent-origin Sessions remain hidden”**。外部 ACP children 又是一次性执行、不能 follow-up。

**接线含义：** 用 `ctx.subagents.registerProvider()` 把 Codex/Claude 接成 subagent，不能满足“正常会话 + 侧边栏图标”的产品要求。

### 2.5 可用的扩展点

| 需求 | 可用扩展点 | 本方案是否使用 | 说明 |
|---|---|---|---|
| 新增模型/provider 路由 | `ctx.llm.registerAdapter(providers, adapter)` | ✅ 核心 | `LlmAdapter` 是公开的抽象类 |
| 新增工具 | `ctx.tools.register(definition)` | ✅ `acp_tool` | 可全局注册 + `when` 限定 ACP 路由 |
| 每会话身份/能力 | `ctx.agentPresets.register(definition)` | ✅ 后端 preset | preset id 写入 session header/projection |
| 会话列表/图标数据 | `ctx.sessionProjections.register({ wire, summary })` | ✅ `acp` projection | Client 通过 `projectionValues.acp` 读取 |
| 侧边栏行图标 | `sidebar.session.row.trailing` slot | ✅ | 非交互、16px、在时间标签之后 |
| 行悬停信息 | `sidebar.session.row.hover` slot | ✅ 可选 | 显示后端名/连接说明 |
| 首轮前改模型路由 | `agent.model.select()` | ✅ | 在 `agent/created` 串行监听里执行 |
| 权限 | `ctx.approval.request()` | ✅ | 要求 turn 已打开 |
| 子进程 | `ctx.subprocess.spawn()` | ✅ | ACP CLI 的 stdio |
| 持久化 ACP session id | `ctx.storageDomain.open(spec)` | ✅ | 插件自己的 domain，不写 session log |
| 会话标题 | `LlmAdapter.stream` 本地处理 `purpose: 'session-title'`；`session_info_update.title` / `session/list` 覆盖 | ✅ | 不把标题请求发给 CLI；后端标题通过 `ctx.sessionTitle.rename()` 写入 |
| 自定义 Chat 节点 | `ctx.uiConversation.events.register` + `conversation.chat.node` | ❌ v1 | 标准 assistant/tool 节点已够；plan 等 v2 |
| 自定义 session event | `SessionEventMap` declaration merge | ❌ | 会破坏旧 reader/迁移；禁止 |

参考：`@deepseek-ai/dsh/docs/architecture.md` 的 “Where new behavior goes” 表。

### 2.6 备选方案对比

| 方案 | 做法 | 结论 |
|---|---|---|
| A. 替换 `AgentFactory` | 用自己的 factory 接管所有 `ctx.agents.create` | ❌ 全局影响原生会话；单槽；不可接受 |
| B. 自定义 `Agent` + `ctx.agents.register()` | 自己实现 Agent 接口，自己保活 session | ❌ 要重做 persistence/scope/inbox/status/cancellation；`sessions` 文档明确警告 |
| C. 注册为 subagent provider | `ctx.subagents.registerProvider()` | ❌ 侧边栏隐藏；一次性 child；不符合“正常会话” |
| D. Client-only 镜像 | 只做 UI，不进入 DSH agent | ❌ 不能 prompt、不能 resume、不能复用审批/工具卡片 |
| E. 自定义 `LlmAdapter`（本方案） | 标准 agent loop + ACP provider 路由 | ✅ 复用全部 session/UI 机制；代价见 §10.3 |
| F. fork `dsh-agent-loop` | 复制并改造 driver 进插件 | ⚠️ 只有保真性是硬要求时才考虑；维护成本极高 |

**选择 E 的核心理由：** `AgentRegistry` 对 `Agent` 只做最小结构约束，但真正驱动会话的 `Agent` 接口还包含 `session`、`options`、`model`、`inbox`、`status`、`ctx`、`followup/steer/inject/cancel/whenIdle` 等一整套能力；更关键的是让一条会话“正常”的 turn/step 生命周期、session 写入、persistence 挂接和 AgentRegistry 顺序。E 把这些全部保留，只替换“provider call 之后的那一段”。

### 2.7 已验证 / 待验证

| 结论 | 依据 | 状态 |
|---|---|---|
| `AgentFactory` 单槽，重复 `setFactory` 抛错 | `dsh-agent/src/index.ts` + 安装版 Inspect | ✅ 源码确认 |
| agent loop 之外发布的 session 不会自动持久化 | `ctx.sessions.create` JSDoc | ✅ 源码确认 |
| subagent-origin 会话在侧边栏隐藏 | `dsh-client-ui-workspace` README | ✅ 文档确认 |
| `LlmAdapter` 可注册、`GenerateOptions.sessionId` 存在 | `dsh-llm/src/index.ts` + 安装版 Inspect | ✅ 源码确认 |
| `sessionProjections` 支持自定义 `wire + summary` | `dsh-session-projection/src/index.ts` | ✅ 源码确认 |
| `sidebar.session.row.trailing` 可用且 owner props 为 `{ sessionId }` | 安装版 Client Slots Inspect + `Rows.tsx` | ✅ 现场确认 |
| `agentPresets.register({ plugins: [] })` 可用 | `mountPreset` 源码 | ⚠️ 待集成验证 |
| New Session picker 展示自定义 preset | 版本相关 UI | ⚠️ 待集成验证 |
| `agent.model.select()` 在 `agent/created` 中生效 | `agent/created`/model API 契约 | ⚠️ 待集成验证（关键） |
| ACP CLI 的启动参数 / resume / permission 能力 | ACP 执行计划 | ⏳ 待 ACP 侧确认 |
| `acp` 路由在 composer 的 label 可解析 | GUI 行为 | ⚠️ 待 M1 验证 |

> 上表是本文的事实边界：DSH 机制部分有源码依据；“待验证”项不要当成 already works。M0/M1 的退出标准就是把这些 ⚠️ 变成 ✅ 或明确降级。

---

## 3. 总体架构

```mermaid
flowchart TB
  subgraph Browser["DSH Web / Desktop Client"]
    Row["Session row<br/>sidebar.session.row.trailing"]
    Chat["Conversation<br/>assistant / tool cards"]
    Composer["Composer / approval UI"]
  end

  subgraph Host["DSH Host"]
    SC["SessionController / Workspace"]
    Loop["AgentLoop<br/>turn/step/session writer"]
    Reg["AgentRegistry<br/>ctx.agents"]
    Proj["SessionProjection<br/>key: acp"]
    Adapter["AcpLlmAdapter<br/>provider: acp"]
    Tool["acp_tool<br/>synthetic mirror tool"]
    Store[("Session log + persistence<br/>standard events only")]
    PStore[("Plugin storage<br/>ACP session mapping")]
  end

  CLI["ACP agent CLI<br/>codex / claude / antigravity"]
  ACP["AcpClient<br/>JSON-RPC over stdio"]

  SC -->|"create/resume with agentPreset"| Reg
  Reg --> Loop
  Loop -->|"llm.stream(provider=acp, model=backend, sessionId)"| Adapter
  Adapter --> ACP
  ACP <-->|"stdio"| CLI
  Loop --> Store
  Loop -->|"tool/call + tool/result"| Tool
  Tool --> Adapter
  Loop -->|"session/event"| Proj
  Proj -->|"wire + summary"| Row
  Loop --> Chat
  Adapter --> PStore
  Composer -->|"ctx.approval.request"| Adapter
  Proj -. "projectionValues.acp" .-> Row
```

### 3.1 组件职责

| 组件 | 运行位置 | 职责 | 不负责 |
|---|---|---|---|
| `AcpBridgeService` | Host 插件 | 后端配置、preset 注册、ACP binding 表、storage、agent 生命周期挂钩、projection | 具体 ACP 协议细节 |
| `AcpLlmAdapter` | Host 插件 | 实现 `LlmAdapter`；把 `stream(options)` 路由到对应 session 的 `AcpSessionBinding`；翻译 chunks | 创建 DSH session；执行 DSH 工具 |
| `AcpClient` | Host 插件（ACP 执行计划） | 拉起 CLI、JSON-RPC、session/new/prompt/cancel/permission/close | DSH 会话/UI |
| `acp_tool` | Host 插件 | 反射 ACP tool call；等待完成；返回 `tool/result` 内容 | 真正执行命令 |
| `acp` projection | Host 插件 | 从 preset id 推导 `{ backend, label, icon }`，走 summary 到 Client | 连接状态（v1 不持久化） |
| `AcpSessionIcon` | Client 插件 | 读 `projectionValues.acp`，渲染 16px 图标 + 悬停标签 | 会话数据获取 |
| `AgentLoop` | DSH 自带 | turn/step、session 写入、persistence、工具调度、审批策略 | ACP 协议 |
| `SessionController` | DSH 自带 | list/prompt/resume/fork/archive | ACP 进程 |

### 3.2 一轮消息的时序

```mermaid
sequenceDiagram
  participant U as User
  participant C as DSH Client
  participant SC as SessionController
  participant A as AgentLoop
  participant L as LlmRuntime
  participant AD as AcpLlmAdapter
  participant X as AcpClient
  participant CLI as ACP CLI
  participant S as Session log

  U->>C: 选 preset "Codex CLI" + 输入
  C->>SC: session.prompt
  SC->>A: agent.followup
  A->>S: turn/start, step/start, user/message, request/header
  A->>L: stream(provider=acp, model=codex, sessionId)
  L->>AD: stream(options)
  AD->>X: ensureConnected() + prompt(last user text)
  X->>CLI: session/prompt
  loop ACP updates
    CLI-->>X: session/update
    X-->>AD: normalized event
    AD-->>A: text/reasoning/tool-call chunks
    A->>S: assistant/message / tool/call
  end
  A->>AD: next step (after tool result)
  AD->>X: continue same ACP prompt
  CLI-->>X: final text + stop
  AD-->>A: finish stop
  A->>S: assistant/message, step/end, turn/end
```

### 3.3 与 ACP 执行计划的边界契约

DSH 侧不直接消费 JSON-RPC。ACP 执行计划负责把 stdio/JSON-RPC/各 CLI 差异收敛成下面这组规范化类型；`AcpLlmAdapter` 只依赖这组类型。

```ts
/** 一条 ACP 连接 = 一个 DSH 会话（v1）。 */
export interface AcpClient {
  initialize(signal: AbortSignal): Promise<AcpInitializeResult>

  newSession(input: {
    cwd: string
    /** v1 不转发 MCP；保留字段给 v2 */
    mcpServers?: readonly unknown[]
    signal: AbortSignal
  }): Promise<AcpSessionInfo>

  /** 仅当 initialize 声明支持时存在；否则 adapter 走 newSession。 */
  resumeSession?(input: {
    sessionId: string
    cwd: string
    signal: AbortSignal
  }): Promise<AcpSessionInfo>

  /**
   * 开始一个 prompt，按顺序产出规范化事件。
   * 权限请求也作为事件产出；调用方决定后调用 respondPermission()。
   * 迭代结束表示 prompt settled；signal 中止时尽快抛出 AbortError。
   */
  prompt(input: {
    sessionId: string
    text: string
    signal: AbortSignal
  }): AsyncIterable<AcpEvent>

  /** 取消当前 prompt；可重复调用。 */
  cancel(sessionId: string): Promise<void>

  /** 回应 prompt() 产出的 permission 事件。 */
  respondPermission(requestId: string, optionId: string): void

  /** 关闭 CLI / 连接；幂等。 */
  close(): Promise<void>

  /** 失败诊断用；已截断。 */
  stderrTail(): string
}

export interface AcpInitializeResult {
  protocolVersion: string
  /** 后端声明的能力；adapter 只用布尔量，不解析 CLI 私有字段。 */
  capabilities: {
    resume?: boolean
    permissions?: boolean
    plans?: boolean
    usage?: boolean
  }
  authMethods?: readonly { id: string; name: string; description?: string }[]
}

export interface AcpSessionInfo {
  acpSessionId: string
  /** v1 可忽略；v2 用于 composer 的模型/模式展示。 */
  configOptions?: readonly unknown[]
}

/** DSH adapter 唯一消费的 ACP 事件集合。 */
export type AcpEvent =
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | {
      type: 'tool-start'
      callId: string
      title: string
      kind?: string
      rawInput?: unknown
    }
  | {
      type: 'tool-update'
      callId: string
      status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
      text?: string
      rawOutput?: unknown
    }
  | {
      type: 'permission'
      requestId: string
      callId?: string
      title: string
      options: readonly {
        optionId: string
        kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string
        name?: string
      }[]
    }
  | { type: 'plan'; entries: readonly unknown[] }
  | {
      type: 'usage'
      inputTokens?: number
      outputTokens?: number
      totalTokens?: number
    }
  | {
      type: 'done'
      stopReason: 'end_turn' | 'max_tokens' | 'cancelled' | 'refusal' | string
    }
  | { type: 'error'; code: string; message: string }
```

**契约要求：**

- `AcpClient` 不依赖 DSH 类型；只使用字符串 id 和规范化事件。这样 ACP 执行计划可以独立测试。
- `prompt()` 是**单消费者**的；adapter 不并发调用同一 binding 的 `prompt()`。
- `permission` 事件必须等待 `respondPermission()`；如果调用方拒绝/取消，`AcpClient` 负责把结果写回 CLI。
- `tool-start` / `tool-update` 的 `callId` 必须稳定；adapter 用它作为 DSH `ToolCallId`。
- `close()` 必须能让 `prompt()` 的迭代结束/抛错；不能留下挂起的 Promise。
- 具体 ACP 方法、能力协商、各 CLI 的启动参数、resume 支持情况由 ACP 执行计划负责；DSH 侧不假设这些细节。

---

## 4. 会话身份与生命周期

### 4.1 后端 → preset → model 三者关系

| 概念 | 例子 | 存放位置 | 用途 |
|---|---|---|---|
| backend id | `codex` | 插件 Config | 选择 CLI、图标、存储 |
| preset id | `acp-codex` | session header / `agentPreset` projection | 标记“这条会话属于 ACP” |
| provider | `acp` | session 的 model selection / `request/header` | 让 `LlmRuntime` 选中 `AcpLlmAdapter` |
| model | `codex` | 同上 | adapter 内再路由到 backend |
| ACP session id | `sess_...` | 插件 storage | CLI 侧 resume/继续 |

**约定：**

- `backend.id` 只允许 `[a-z0-9-]+`，避免 preset id / model id 出现奇怪字符。
- `presetId = "acp-" + backend.id`，除非 Config 显式覆盖。
- `model = backend.id`；provider 固定 `acp`。
- 一个 backend 一个 preset；不要多个 backend 共用一个 preset。
- 不要用 `SessionHeader.cwd` 或 session title 编码 backend。

### 4.2 创建会话

首选路径（无需自定义 Remote）：

1. 插件启动时，对每个启用的 backend 调用 `ctx.agentPresets.register()`，注册一个 `plugins: []` 的“身份 preset”。
   - 注册前用 `ctx.subprocess.resolveExecutable()` 探测命令；找不到的后端**仍注册 preset**，但描述直接给出安装/登录命令，避免用户先选 preset 再等第一次报错。安装 CLI 后重启即可出现。
   - `resolveExecutable` 只证明命令存在，不证明已登录/支持 ACP；`/acp-status` 与 Settings 状态行会提供安装/登录提示，真正启动失败仍在首轮显示带 `installHint` / `authHint` 的错误。
2. 用户在 New Session 的 preset 选择器里选 `Codex CLI`，DSH 的标准 `session.create` 带 `agentPreset: "acp-codex"` 创建 blank session。
3. `agent/created` 串行监听触发；插件识别 preset，选好 `provider=acp` / `model=codex`，但**不启动 CLI**。
4. 用户第一次发送 prompt 时，adapter 才懒启动 CLI，创建/恢复 ACP session。

> **待验证：** 当前 `mountPreset()` 对空 `plugins` 是直接 `tree.root.update([])`，源码上没有拒绝；但请在 M0 用一次真实集成测试确认 `agentPresets.register({ plugins: [] })` + 创建会话可以走通。若某版本要求至少一行，可加一个 no-op 的 marker row（不要递归挂载整个 bridge）。
>
> **Roster 差异：** 某些版本的 New Session 选择器可能只展示内置/已配置的 preset 分组。若自定义 preset 没有出现在 picker 里，不代表注册失败；用下面的备选入口，或直接用 `session.create` 的 `agentPreset` 字段创建。M0 要先确认当前 Desktop profile 的 roster 行为，再决定是否默认启用 preset 入口。
>
> **语义说明：** DSH 的 agent preset 本来是“能力组合”；这里把它同时当作“后端选择器 + 身份标记”，是产品层的借用。好处是复用标准创建/切换/摘要投影；坏处是 preset picker 会混入 CLI 后端。如果产品要独立的“选择 CLI”入口，保留 preset 作身份，另加一个 `uiWorkspace.startSession(workspaceId, { agentPreset })` 的按钮即可。

备选路径（不想污染全局 preset 选择器时）：

- Config `registerPresets: false`。
- 插件自己的 Client 入口加一个“Connect agent CLI”按钮（`sidebar.footer.action` 或 `conversation.hero.options`），点击后调用 `ctx.uiWorkspace.startSession(workspaceId, { agentPreset: "acp-codex" })`。
- 这种路径仍需要 preset 已注册，否则标准创建会拒绝未知 preset；所以通常只是“隐藏入口”，不是“省掉 preset”。

### 4.3 首轮前把模型路由切到 ACP

`session.create` 的 `agentOptions` 来自 `agentDefaultModel`（通常是 DeepSeek）。插件必须在**第一次 prompt 之前**改写该会话的 model selection，否则首轮会调用 DeepSeek。

在 `agent/created`（serial）里：

```ts
// ACP preset 会被 subagent 继承；只给 root 会话挂桥，避免子代理误走 ACP。
// 用 origin 判断，不要用 parentSession：用户 fork 也可能带 lineage，但仍是正常会话。
if (agent.session.header.origin === 'subagent') {
  return
}

const preset = ctx.agentPresets?.presetForSession(agent.session)
  ?? agent.session.header.agentPreset
const backend = backendForPreset(preset)
if (!backend) return

const current = agent.model.current()
if (current?.provider !== 'acp' || current.model !== backend.id) {
  agent.model.select({ provider: 'acp', model: backend.id })
}
bridge.attach(agent, backend) // 只建 binding/映射，不 spawn
```

为什么不在 `agentOptions` 里改：`SessionController` 的创建路径统一使用 `agentDefaultModel`；插件没有创建入口的 hook 去替换 options。`agent.model.select()` 是公开 API，记录 `model/selection`，且在首轮 capture 之前生效。

注意：

- `agent/created` 监听器**不要** `await agent.whenIdle()` 或等待自身 disposal；这是该事件的明确限制。
- 不要在这里 spawn CLI；只绑定 state，保证打开/恢复会话不产生进程。
- 如果为了支持没有 `agentPresets` 的精简 profile 而把它改成可选查询，退回 `header.agentPreset`；动态切换 preset 的能力会缺失，但静态创建仍可用。
- **只挂 root 会话**：subagent 会继承父会话的 preset（`composeFrom`）；如果不拦，ACP 子代理会出现一条隐藏的 ACP 会话，甚至触发 CLI 进程。用 `origin === 'subagent'` 跳过；不要用 `parentSession` 判断，用户 fork 也可能是带 lineage 的正常会话。

### 4.4 blank session 上切换 preset

DSH 允许在首轮前用 `agentPresets.select()` 重新绑定 preset。该操作会 `recompose` 并 append 标准事件 `agent-preset/selected`。

插件需要监听：

```ts
ctx.on('agent-preset/selected', (sessionId, presetId) => {
  const agent = ctx.agents.get(sessionId)
  if (!agent || agent.session.header.origin === 'subagent') return
  const backend = backendForPreset(presetId)
  if (backend) {
    // 选择 ACP 路由，并 attach binding（仍不 spawn）；如果 backend 变了，先 detach 旧 binding。
    if (bridge.backendOf(sessionId) !== backend.id) bridge.detach(sessionId)
    agent.model.select({ provider: 'acp', model: backend.id })
    bridge.attach(agent, backend)
  } else {
    // 切回普通 preset：关闭该会话的 ACP binding，保留 session log
    bridge.detach(sessionId)
    // 关键：不要把 model 留在 acp/<old-backend>，否则首轮仍会选中 AcpLlmAdapter。
    const fallback = ctx.get('agentDefaultModel')?.currentSelection()
    if (fallback) agent.model.select(fallback)
    // 没有 agentDefaultModel 时不要静默留下 acp 路由；在 UI/日志里提示用户重选模型。
  }
})
```

同时，`acp` projection 的 `apply` 也要处理 `agent-preset/selected`，让图标实时变化。

### 4.5 resume / fork / archive

| 操作 | DSH 行为 | 插件行为 |
|---|---|---|
| 冷启动后打开已有会话 | `agent/created(source='resume')`，session 从持久化恢复 | 读 storage 里的 ACP session id；仍不 spawn；首轮时按 backend 能力 `session/resume` 或 `session/new` |
| 热 resume（进程还在） | `agent/created(source='resume')` | 复用已有 binding；不要重复 spawn |
| fork | 新 session 从源日志复制；header 继承 preset | 新 session 没有 ACP mapping；首轮创建新 ACP session。**不复制源 ACP 上下文**（见 §10.3） |
| archive | 从侧边栏隐藏；若带 `stopActivity` 会停止活动，否则 agent 可能仍活着 | 监听 `workspace/session-archived` **主动** close CLI，不能只依赖 `agent/disposed`；保留 mapping 以便 unarchive 后 resume |
| 用户删除（若未来提供） | session 移除 | 清理 mapping + 关闭进程 |
| 插件卸载 | HMR / profile 变更 | `ctx.effect` cleanup：先停新请求，再 close ACP，最后 dispose adapter/projection/presets |

### 4.6 会话生命周期状态机

```mermaid
stateDiagram-v2
  [*] --> Blank: preset 选中，session 创建
  Blank --> Attached: agent/created + 路由选择
  Attached --> Connecting: 首轮 stream
  Connecting --> Ready: initialize + session/new
  Ready --> Prompting: session/prompt
  Prompting --> ToolWait: ACP tool_start
  ToolWait --> Prompting: acp_tool 完成
  Prompting --> PermissionWait: request_permission
  PermissionWait --> Prompting: approval 结果
  Prompting --> Ready: prompt stop
  Prompting --> Cancelled: signal abort
  Prompting --> Failed: protocol/process error
  Connecting --> Failed: spawn/auth/protocol error
  Ready --> Closed: agent disposed
  Failed --> Closed: cleanup
  Cancelled --> Ready: cancel 完成
```

---

## 5. Host 插件结构

### 5.1 包布局

```text
dsh-acp-bridge/
├─ package.json
├─ cordis.patch.yml
├─ index.js                 # Host 入口（可编译自 src/）
├─ client.js                # Client bundle（window.__ModuleLoader__.load）
├─ src/
│  ├─ config.ts             # Config 类型 + schemastery
│  ├─ bridge.ts             # AcpBridgeService
│  ├─ adapter.ts            # AcpLlmAdapter
│  ├─ bindings.ts           # 每 session 的 AcpSessionBinding
│  ├─ projections.ts        # acp projection
│  ├─ presets.ts            # agentPresets 注册
│  ├─ tools.ts              # acp_tool
│  ├─ storage.ts            # storageDomain
│  ├─ errors.ts             # 错误码
│  └─ acp/                  # AcpClient（由 ACP 执行计划实现）
├─ locale/
│  ├─ en.json
│  └─ zh.json
├─ docs/
│  └─ DETAIL.md
└─ icon.svg                 # 插件自身的 Plugins 页图标（不是会话图标）
```

### 5.2 `package.json`（示意）

```json
{
  "name": "@local/dsh-acp-bridge",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./index.js",
    "./client": "./client.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "files": [
    "index.js", "client.js", "cordis.patch.yml",
    "locale/*.json", "docs", "icon.svg"
  ],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "immediately": true,
      "inject": ["@deepseek-ai/dsh-client-ui-workspace"]
    }
  }
}
```

说明：

- `@deepseek-ai/dsh-*` 由运行中的安装解析；不要把 DSH 包打进插件。
- ACP 客户端库（如果有）作为普通 dependency；不要让两套 ACP SDK 在运行中打架。
- `zod` 用于 projection/工具 schema；Host `Config` 用 `@deepseek-ai/schemastery`（与 DSH 插件模板一致）。
- Client 端的 React 由宿主 module table 提供，不要自带一份 React。
- `dsh.client.immediately: true` 让会话行图标在启动后即可用；`inject` 只用于激活顺序，不是运行时 import。

### 5.3 `cordis.patch.yml`（示意）

```yaml
- insert:
    - id: acp-bridge
      name: '@local/dsh-acp-bridge'
      config:
        backends:
          codex:
            enabled: true
            label: Codex CLI
            command: codex
            args: ["acp"]
            icon: codex
          claude-code:
            enabled: true
            label: Claude Code
            command: claude
            args: ["--acp"]
            icon: claude
          antigravity:
            enabled: false
            label: Antigravity
            command: antigravity
            args: ["acp"]
            icon: antigravity
        registerPresets: true
```

> 上面的 `args` 只是占位，**不要当真**；实际启动方式以 ACP 执行计划/各 CLI 官方文档为准。

### 5.4 Host 入口骨架

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from './src/config.ts'
import { AcpBridgeService } from './src/bridge.ts'

export const name = 'acp-bridge'
export const inject = [
  'llm', 'tools', 'agents', 'sessions', 'subprocess',
  'sessionProjections', 'agentPresets',
]

// approval / storageDomain / workingDirectory 是可选依赖，用 ctx.get() 查询；
// 缺失时分别 fail-closed / 退化为内存记录 / 用 session cwd fallback。
export const Config = {
  // schemastery 示意，实际按 @deepseek-ai/schemastery 语法
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  const bridge = new AcpBridgeService(ctx, config)

  // 1) provider 路由（必须最先，保证首轮前可用）
  ctx.effect(() => ctx.llm.registerAdapter(['acp'], bridge.adapter))

  // 2) 图标 projection（Host 侧）
  await bridge.registerProjection()

  // 3) 合成工具
  ctx.effect(() => ctx.tools.register(bridge.acpTool))

  // 4) preset 注册（可选；失败不能让插件整体崩）
  if (config.registerPresets) {
    await bridge.registerPresets()
  }

  // 5) 会话生命周期
  ctx.on('agent/created', payload => bridge.onAgentCreated(payload))
  ctx.on('agent-preset/selected', (sessionId, presetId) => bridge.onPresetSelected(sessionId, presetId))
  ctx.on('agent/disposed', ({ agent }) => bridge.onAgentDisposed(agent))
  ctx.on('session/disposed', session => bridge.onSessionDisposed(session))
  // archive 不一定 dispose agent；显式关闭该会话的 ACP 进程，mapping 保留给 unarchive。
  ctx.on('workspace/session-archived', request => bridge.onSessionArchived(request))

  // 6) HMR/重载：给已经 live 的 ACP agent 重新挂 binding（不 spawn）
  bridge.hydrateLiveAgents()

  // 7) 插件卸载：先拒绝新流，再关 ACP，最后 adapter/projection 自动回收
  ctx.effect(() => () => bridge.dispose())
}
```

实际实现里要处理：

- `ctx.llm.registerAdapter` 可能抛 `DUPLICATE_ADAPTER`（`acp` 被别的插件占用）——启动时明确报错，不要静默降级。
- `registerPresets()` 是异步的；如果失败，会话仍可通过手工 header 创建，但 New Session 里没有入口。要记录 warning。
- `registerPresets()` 要可重复加载：HMR/重新激活时先释放旧的 preset disposer，再注册同名 id；否则容易撞上 “preset already exists” 或留下旧 generation。
- **HMR/插件重载**：`agent/created` 只对“之后创建/恢复”的 agent 触发。插件重新加载时，要扫描 `ctx.agents.list()`，对已经 live 的 ACP 会话重新 attach（仍不 spawn）；否则旧会话下一次 prompt 会找不到 binding。已经进行中的 `stream` 属于旧 adapter，重载不应假装无缝——最稳妥是提示用户重启会话。
- `bridge.dispose()` 必须幂等，且等待所有 `AcpClient.close()` 完成。

### 5.5 Config 形状（示意）

```ts
export interface BackendConfig {
  enabled: boolean
  label: string
  command: string
  args: string[]
  env?: Record<string, string>
  icon?: string
  /** 覆盖默认 acp-<id> */
  presetId?: string
  startupTimeoutMs?: number
  promptTimeoutMs?: number
  idleTimeoutMs?: number
  resume?: 'auto' | 'never'
}

export interface Config {
  backends: Record<string, BackendConfig>
  registerPresets: boolean
  maxConcurrentSessions?: number
  debug?: boolean
}
```

校验：

- backend id 非空、唯一、匹配 `^[a-z0-9-]+$`。
- preset id 全局唯一，且不以保留前缀冲突。
- `command` 非空；`args` 全是字符串。
- `env` 的值是字符串；不要把 DSH 的 API key 放进这里。
- `maxConcurrentSessions` 为正整数；超限时拒绝新 prompt，给出明确错误。
- 至少启用一个 backend 才有意义；全部禁用时插件仍可加载，只是没有 preset。

---

## 6. LlmAdapter：把 ACP 伪装成 provider

### 6.1 为什么是 `LlmAdapter`

DSH 的 `LlmAdapter` 是公开的抽象类，注册在 `ctx.llm`，`GenerateOptions` 带 `sessionId`，`stream()` 返回 `AsyncIterable<StreamChunk>`。这正是我们需要的：

- 标准 agent loop 继续负责 turn/step、session 写入、工具调度、审批策略；
- 我们只负责“这一次 provider call 的流”；
- 会话持久化、fork、resume、UI 全免费。

`LlmAdapter` 的最小契约：

```ts
abstract class LlmAdapter {
  providerInfo(provider: string): LlmProviderInfo
  providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined
  listModels(provider: string): Promise<readonly LlmModelInfo[]>
  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
  prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>
  abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}
```

### 6.2 provider 与 model 命名

| 字段 | 值 | 说明 |
|---|---|---|
| provider | `acp` | 固定；所有 ACP 后端共用 |
| model | backend id | `codex` / `claude-code` / `antigravity` / `opencode` |
| provider display name | `ACP bridge` | `providerInfo('acp').name` |
| model display name | backend.label | `listModels` / `resolveModel` |

`listModels('acp')` 只返回已启用的 backend。`resolveModel` 对未知 model 抛 `ACP_UNKNOWN_BACKEND`，不要 fallback 到其他后端。v1 在两个方法里都声明 `inputModalities: ['text']`，让 GUI 不把图片附件当作可用输入；ACP 的 image prompt 支持等 ACP 执行计划确认后再开。

> GUI 的模型选择器可能按 `listConfigurableProviders` 决定展示哪些 provider；`acp` 是运行时注册的 adapter，不一定自动出现在“可配置 provider”目录里。M1 要验证 composer 对 `acp/codex` 的 label 是否可解析；如果显示 unknown，优先用 session 级自定义标签（不要 shadow 整个 composer 控件），或给 adapter 注册一个 settings namespace。**会话本身不依赖 GUI catalog 才能运行**，因为 model selection 是程序化写入的。

### 6.3 重试策略

ACP 请求是有副作用的（CLI 已经开始执行），**不能**让 `dsh-llm-retry` 自动重放。`providerRetryPolicy()` 返回：

```ts
{
  mode: 'normal',
  maxRetries: 0,
  retryableCodes: ['ACP_ERROR'], // schema 要求至少一个；实际不会重试
  initialDelayMs: 1,
  maxDelayMs: 1,
  jitterRatio: 0,
}
```

失败由 ACP 层决定是否允许用户手动重试；不要在 adapter 内静默重发 prompt。

### 6.4 `stream(options)` 状态机

```mermaid
stateDiagram-v2
  [*] --> ResolveBinding
  ResolveBinding --> Auxiliary: purpose=session-title
  ResolveBinding --> Connecting: 无 binding / 未连接
  Connecting --> NewSession: 首次
  NewSession --> Prompting: session/new + prompt
  Connecting --> Resume: 有 acpSessionId
  Resume --> Prompting: session/resume 成功
  Resume --> NewSession: resume 不支持/失败
  Prompting --> StreamingText: agent_message_chunk
  StreamingText --> Prompting: chunk 继续
  Prompting --> ToolCall: tool_call
  ToolCall --> [*]: finish tool-calls（交给 DSH 执行）
  Prompting --> Done: prompt stop
  Done --> [*]: finish stop
  Prompting --> Aborted: signal abort
  Aborted --> [*]: finish aborted
  Prompting --> Error: protocol/process failure
  Error --> [*]: finish error
```

关键点：

- 一次 `stream()` 调用 = 一个 DSH assistant message / 一个 step 的 provider call。
- 一次 ACP `session/prompt` 可以跨多个 `stream()`：遇到 `tool_call` 时以 `finish {kind:'tool-calls'}` 结束当前 step；DSH 执行 `acp_tool` 后再调用 `stream()`，adapter 继续消费同一个 ACP prompt 的后续事件。
- `options.sessionId` 是唯一路由键；不要用全局“最近活跃”指针。
- 辅助调用（`purpose === 'session-title'`）本地处理，不能发给 CLI。
- 其他 `purpose`（如 `compaction`）直接以 `finish error` 拒绝；不要伪造摘要。

### 6.5 伪代码

```ts
async *stream(options: GenerateOptions) {
  if (options.purpose === 'session-title') {
    yield* this.localTitle(options)
    return
  }
  if (options.purpose !== undefined) {
    yield finishError('ACP_UNSUPPORTED_PURPOSE', `ACP session does not support auxiliary purpose "${options.purpose}"`)
    return
  }
  if (options.provider !== 'acp') {
    yield finishError('ACP_ROUTE_MISMATCH', 'AcpLlmAdapter only serves provider "acp"')
    return
  }

  const sessionId = options.sessionId
  if (sessionId === undefined) {
    yield finishError('ACP_NO_SESSION', 'ACP call requires a DSH session id')
    return
  }

  const binding = this.bindings.get(sessionId)
  if (binding === undefined) {
    yield finishError('ACP_NO_BINDING', 'This session is not an ACP session')
    return
  }

  const isContinuation = options.messages.at(-1)?.role === 'tool'
  try {
    if (!isContinuation) {
      if (binding.promptOpen) throw acpError('ACP_STEERING_UNSUPPORTED', 'ACP prompt is still open; steering is not supported in v1')
      const text = pendingUserText(options.messages)
      if (text === undefined) throw acpError('ACP_EMPTY_PROMPT', 'No user text to send')
      await binding.ensurePrompt(text, options.signal)
    }
    yield* binding.consume(options.signal)
  } catch (error) {
    yield finishErrorFrom(error)
  }
}
```

`binding.consume()` 的大意：

```ts
async *consume(signal: AbortSignal): AsyncIterable<StreamChunk> {
  let index = 0
  while (true) {
    const event = await this.queue.next(signal) // 可取消的异步队列
    switch (event.type) {
      case 'text': {
        ensureBlock(index, 'text')
        yield { type: 'text-delta', index, text: event.text }
        break
      }
      case 'thought': {
        ensureBlock(index, 'reasoning')
        yield { type: 'reasoning-delta', index, text: event.text }
        break
      }
      case 'usage': {
        yield { type: 'usage', usage: { inputTokens: event.inputTokens ?? 0, outputTokens: event.outputTokens ?? 0, totalTokens: event.totalTokens } }
        break
      }
      case 'plan': {
        // v1 仅记录最近一次 plan，供 debug/未来 UI 使用；不要伪造 session event。
        this.lastPlan = event.entries
        break
      }
      case 'tool-start': {
        closeOpenBlocks()
        const callIndex = index++
        const args = JSON.stringify({ title: event.title, kind: event.kind, input: event.rawInput })
        yield { type: 'block-start', index: callIndex, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: callIndex, id: event.callId, name: 'acp_tool', argumentsDelta: args }
        yield { type: 'block-end', index: callIndex, block: { type: 'tool-call', id: event.callId, name: 'acp_tool', arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      case 'done': {
        closeOpenBlocks()
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      case 'error': {
        yield finishError(event.code, event.message)
        return
      }
    }
  }
}
```

注意：`tool-call-delta` 的 `argumentsDelta` 和 `block-end` 的 `arguments` 必须一致；DSH 的 assembler 会校验。工具调用最好一次性给完整 JSON，不要拆多个 delta（除非确实需要流式参数展示）。

**一个 prompt 只能有一个 pump，不能一个 `stream()` 一个迭代器。** binding 在首次 prompt 时启动一个后台 pump，把 `AcpClient.prompt()` 的事件推进有界队列；`stream()` 只消费队列。否则“第一个 stream 在 tool-call 处 return”之后，第二个 stream 无法继续同一个 ACP 迭代。

**权限事件必须在 pump 里立即处理，不能只排队等 `stream()` 消费。** 场景：ACP 发出 tool_call 后等待权限；DSH 已经进入 `acp_tool` 等待结果，此时没有 `stream()` 在运行。如果 permission 事件只是排在队列里，就会死锁。正确做法：

- pump 收到 `permission` 时，立刻通过 binding 的 agent 调 `ctx.approval.request()`；
- 拿到 outcome 后调用 `AcpClient.respondPermission()`；
- 同时可以往队列里放一个“等待审批”的展示事件（v1 可不展示）；
- pump 继续读 ACP，不阻塞 `stream()` 消费已到达的文本。

`AcpClient.prompt()` 的 `permission` 事件因此是“通知 + 需要外部响应”，不是普通 chunk。`stream()` 不应该把 permission 事件直接当成文本/工具输出。

同理，`tool-update` 不进入 `stream` 的 chunk 队列：pump 直接写入 binding 的 pending-tool 表，`acp_tool.execute()` 从那里取结果。`stream` 只负责在 `tool-start` 时发 `tool-call` block 并以 `finish tool-calls` 结束当前 step。

### 6.6 ACP 更新 → DSH chunk 映射

| ACP 事件 | DSH `StreamChunk` / 事件 | UI 结果 |
|---|---|---|
| `agent_message_chunk` | `text-delta` → `assistant/message` text | 普通 assistant 气泡/流式文本 |
| `agent_thought_chunk` | `reasoning-delta` → reasoning block | reasoning 折叠区 |
| `tool_call` | `block-start`/`tool-call-delta`/`block-end` + `finish tool-calls` | 工具卡片（`acp_tool`） |
| `tool_call_update`（completed） | 不产生 chunk；`acp_tool.execute()` 读取结果 | `tool/result` |
| `tool_call_update`（failed） | `acp_tool` 抛错 | 工具错误卡片 |
| `plan` | v1 仅日志；v2 可做 Chat 节点/侧栏 | 无（v1） |
| `session/request_permission` | `ctx.approval.request()` | DSH 审批 UI |
| prompt stop | `finish stop` | assistant message + turn 结束 |
| prompt cancelled | `finish aborted` | turn aborted |
| prompt refusal | `finish error`（`ACP_REFUSAL`） | turn error 卡片 |
| prompt error | `finish error` | turn error 卡片 |
| usage update | `usage` chunk（若有 token 计数） | token 统计 |
| session config/mode update | v1 忽略；v2 映射 composer | 无（v1） |

> 大多数 ACP CLI 不一定上报完整 token usage；`resolveModel` 也拿不到真实 context window。v1 把 token 统计当作 best-effort，不要用它做压缩/计费承诺。

### 6.7 历史消息与“最新用户消息”

ACP 的 `session/prompt` 只需要当前这一轮的输入，不是 DSH 的完整派生历史。adapter 应从 `options.messages` 里取**最后一个 assistant/tool 消息之后的所有 `role === 'user'` 文本**（按顺序拼接），而不是把所有历史拼给 CLI。

- 正常单 prompt：就是最后一条 user。
- 队列里有多条 user（例如快速连发）：按声明顺序拼接，作为同一轮 ACP prompt。
- 首轮之前的 system/developer 历史、工具 schema、profile 提示词**不发给 ACP**。
- v1 不支持图片/文件附件；如果 user 内容只有图片/文件，返回 `ACP_UNSUPPORTED_CONTENT`，不要静默丢弃。

**v1 限制：不支持 steering。** 如果 `binding.promptOpen` 为真，而这次 `stream()` 的最后一条消息又是 user（不是 tool），说明 DSH 在 ACP prompt 还未结束时想插入新的用户输入。v1 直接返回 `ACP_STEERING_UNSUPPORTED`，让 DSH 结束该 turn；不要在同一个 ACP 连接上并发第二个 `session/prompt`。v2 可以在 prompt settled 后排队发送，或取消当前 prompt 再重发。

这是有意的保真性取舍：ACP 维护自己的上下文；DSH log 记录用户看到的消息。adapter 的输入必须能由 DSH log 确定性推出，避免“偷偷加摘要/system prompt”。详见 §10.3。

### 6.8 辅助请求：title / compaction

DSH 的 session title provider 会通过 `ctx.llm` 发起 `purpose: 'session-title'` 的辅助请求，route 会跟随主请求（`acp/<backend>`）。如果 adapter 不特殊处理，标题请求会被当成用户 prompt 发给 CLI，污染 ACP 会话。

处理：

- `purpose === 'session-title'`：从 `agent.session.deriveMessages()` 取第一条 user 文本，截断到 ~60 字符，按 title provider 期望的纯文本格式返回 `text-delta` + `finish stop`。不要启动/调用 CLI。若调用没有 `sessionId`/agent（极端情况），返回一个通用标题或 `finish error` 让宿主 fallback，仍然不得触达 CLI。
- `purpose === 'compaction'`：返回 `finish error`（`ACP_UNSUPPORTED_PURPOSE`），保留 DSH 的 fallback；v1 不支持 ACP 会话压缩。
- 其他未知 purpose：同样拒绝。

本地标题只是 fallback。ACP 客户端会处理 `session_info_update.title`（包括 load 回放期间），Bridge 通过 `ctx.sessionTitle.rename()` 写入持久标题；如果首轮没有推送标题，会在首轮结束后 best-effort 查询 `session/list` 并采用匹配 session 的 title。用户手动改名后，bridge 记录 eventSeq 并停止覆盖。若后端声明 `sessionCapabilities.title`，DSH 用户改名会通过 `session/set_title` 同步回后端。

这样 ACP 会话仍有标题，且不会把辅助调用混进 CLI 上下文。

### 6.9 取消、超时、进程死亡

- `options.signal` 中止：调用 ACP `session/cancel`（或等价取消），等待短暂 grace，必要时 `terminate()`；向 DSH 返回 `finish {kind:'aborted', failure:{code:'ABORTED', message:'...'}}`。
- 首事件超时 / prompt 超时：终止本次 prompt，返回 `finish error`（`ACP_TIMEOUT`）；是否杀进程由 binding 决定（v1 建议杀掉并标记 `DISCONNECTED`，下轮重连）。
- CLI 进程退出：`AcpClient` 的 `done` 触发，所有 pending tool wait reject；当前 `stream` 返回 `finish error`（`ACP_PROCESS_EXITED`）；binding 状态置失败，下轮可尝试重启。
- ACP 协议错误：终止进程，错误日志包含 stderr 最后 N 行；用户看到 turn error。
- 取消后 CLI 仍输出：丢弃；在 prompt 结束前不再向 DSH 发送 chunk。

### 6.10 并发与进程池

v1 建议：**一条 DSH 会话一个 CLI 进程**，懒启动，idle 超时回收（默认 10 分钟）。

- 实现简单，cwd/auth/session 隔离清晰；
- 多会话 = 多进程，`maxConcurrentSessions` 限制（默认 4）；
- 同一会话内，adapter 用一个串行队列保证不会并发 `session/prompt`；
- 辅助 title 本地处理，不占进程；
- v2 若某个 CLI 支持一个进程多 ACP session，再考虑按 backend 共享进程池；不要 v1 就做。

---

## 7. 工具调用桥：`acp_tool`

### 7.1 为什么需要合成工具

DSH 的 Chat 时间线只认 `tool/call` / `tool/result` 事件。ACP 的 `tool_call` 是 CLI 自己执行的；DSH 不应该再执行一次。因此：

- adapter 在 stream 里发出一个 `tool-call` block，工具名固定 `acp_tool`，参数携带 ACP 的 title/kind/rawInput；
- agent loop 照常 append `tool/call`，然后调度 `acp_tool.execute()`；
- `execute()` 不执行任何命令，只等待 ACP 对应 callId 的 `tool_call_update` 完成，把结果返回；
- agent loop append `tool/result`，UI 显示工具卡片；replay 时事件仍在。

这是一种**反射工具**（mirror tool），不是 ACP 工具的替代执行器。

### 7.2 注册方式

推荐全局注册 + `when` 限定，避免在 `agent/created` 里动态注册造成时序问题：

```ts
const acpTool = defineTool({
  name: 'acp_tool',
  description: 'Mirrors a tool executed by an external ACP agent. Do not call directly.',
  parameters: z.object({
    title: z.string(),
    kind: z.string().optional(),
    input: z.string().optional(), // 已序列化的 rawInput，避免任意 JSON schema
  }),
  output: {
    schema: z.object({ text: z.string() }),
    render: (_args, value) => [{ type: 'text', text: value.text }],
  },
  timeoutMs: 10 * 60_000,
  async execute(args, exec) {
    const agent = exec.agent
    if (agent === undefined) throw new Error('acp_tool requires an agent')
    return bridge.completeTool(agent.session.id, exec.callId, exec.signal)
  },
  presentCall(args) {
    return {
      card: 'generic',
      title: args.title,
      kind: 'other',
      rawInput: args.input === undefined ? undefined : safeJson(args.input),
    }
  },
  presentResult(args, result) {
    return { card: 'generic', title: args.title }
  },
})
```

`input` 是字符串，不是任意 JSON：adapter 在发 tool-call 前要 `JSON.stringify` 并做**有界**清理（截断、循环引用兜底、只保留 lossless JSON）；`acp_tool` 的 `presentCall` 再 `safeJson()` 还原用于展示。这样 `tool/call.arguments` 永远是合法 JSON，replay 不会因为 ACP 返回了奇怪对象而炸。

注册：

```ts
ctx.effect(() => ctx.tools.register(acpTool, {
  when: ({ modelSelection }) => modelSelection.provider === 'acp',
}))
```

这样：

- 普通 DeepSeek 会话看不到 `acp_tool`（`when` 排除声明与调度）；
- ACP 会话每一步都有它；
- 不需要在 `agent/created` 里动态注册，避免“先 prompt 后注册”的竞态；
- 工具名是固定的，UI 不需要为每个 ACP 工具注册 renderer。

### 7.3 调用/结果生命周期

```mermaid
sequenceDiagram
  participant AD as AcpLlmAdapter
  participant A as AgentLoop
  participant T as acp_tool
  participant X as AcpClient
  participant CLI as ACP CLI

  CLI-->>X: tool_call { callId, title, kind, rawInput }
  AD-->>A: tool-call block + finish tool-calls
  A->>A: append tool/call
  A->>T: execute(args, exec.callId)
  T->>T: wait pending(callId)
  CLI-->>X: tool_call_update { status: completed, content }
  X-->>T: resolve(callId, result)
  T-->>A: { text }
  A->>A: append tool/result
```

细节：

- **callId 对齐**：DSH 的 `ToolCallId` 直接使用 ACP 的 `toolCallId`（branded string）。如果 ACP 没给 id，adapter 生成一个并缓存映射。
- **早到结果**：`tool_call_update` 可能在 `acp_tool.execute()` 之前就到；binding 要缓存 `completed/failed` 状态，execute 直接取。
- **晚到结果**：execute 等待；超时/取消/进程退出都 reject。
- **失败**：ACP status `failed` → `execute` 抛错；agent loop 记录 `tool/result` 带 error，UI 显示错误卡片。
- **并行工具**：ACP 可能连续发多个 tool call。v1 一次 `stream()` 只发一个 tool call，剩余事件留在队列；DSH 串行执行，下一个 step 继续。这样不会打乱顺序，代价是并行变串行（可接受）。
- **concludeTurn**：如果 ACP prompt 在**当前 step 最后一个 tool** 完成后已经结束，**且 binding 的可见事件队列为空、没有其他 pending tool**，`acp_tool.execute()` 可以调用 `exec.concludeTurn()`，避免 DSH 再发一次空的 assistant step。如果 prompt settled 但队列里还有最终文本/思考，绝不能 conclude，否则会截断；让下一个 `stream()` 消费完再 finish。多工具 step 里不要在第一个 tool 就 conclude。
- **结果内容**：v1 只支持文本；ACP 的 image/resource 内容先转成文本占位或忽略（记录 debug）。v2 可保存 attachment 并返回 image block。

### 7.4 展示

- `presentCall` 用 ACP 的 `title` 作为卡片标题；`kind` 可以映射到 DSH 的 `ToolCallKind`（read/write/command/search/other），但 ACP kind 的枚举可能与 DSH 不同，v1 统一 `other`。
- `rawInput` 用 `JSON.stringify` 后的字符串；UI 展开时能看到 ACP 原始输入。
- 不需要 `conversation.chat.node` 自定义节点；DSH 的通用工具卡片足够。
- **结果要有上限**：`acp_tool` 返回的文本按字节截断（例如 64 KiB），超出部分写插件日志/截断提示；不要把 CLI 的整段 stderr/输出塞进 `tool/result`，否则会污染模型上下文和 session log。
- **入参也要有上限**：`rawInput` 序列化后截断（例如 16 KiB），否则一条超大的 ACP tool call 会把 session log 撑爆；UI 只需要看到足够定位的片段。
- 如果后续要做 ACP 专属卡片（例如 diff / terminal），可以注册 `tool.call.toolview` keyed by `acp_tool`，但 v1 不做。

---

## 8. 权限与审批

### 8.1 映射

ACP 的 `session/request_permission` 由 `AcpClient` 收到，转成 bridge 的 permission 请求；bridge 调 DSH：

```ts
const outcome = await ctx.approval.request({
  agent,
  toolName: request.title ?? 'ACP tool',
  callId: request.toolCallId,
  reason: request.title,
  displayReason: { en: request.title, zh: request.title },
  signal: promptSignal,
})
```

| DSH `ApprovalOutcome` | ACP 响应 | 说明 |
|---|---|---|
| `allowed-once` | 选择 ACP 的 allow_once 选项 | 唯一 grant；不持久化 |
| `rejected` | 选择 reject 选项 | CLI 自己决定是否继续 |
| `cancelled` | 取消本次 prompt | 终止 stream，finish aborted |
| `unavailable` | 取消/拒绝（fail-closed） | 没有 UI/answerer 时绝不自动放行 |

如果 `ctx.approval.request()` 本身抛错（例如 turn 已经关闭、没有 open turn），pump 必须把 ACP 侧按 cancel/reject 处理并结束 prompt；不要把异常吞掉后继续等 CLI。

### 8.2 约束

- `ctx.approval.request()` 要求**当前 turn 已打开**；ACP permission 只在 prompt 期间出现，满足条件。启动期/空闲期的 permission 直接拒绝。
- 如果 ACP 只提供 `allow_always` 而没有 `allow_once`：v1 默认拒绝（或选择 reject），不要因为“没有 once 选项”就永久放行；如果产品确实需要 always，必须新增显式的用户确认与持久化策略，不能由插件静默决定。
- `ApprovalPolicy` 由 DSH 会话/策略决定；插件不绕过 `ctx.approval` 直接回复 ACP。
- 审批结果会写进 DSH session 的 approval 审计事件；replay 时不会重复弹窗。
- 如果 DSH 的 approval 服务不存在（精简 profile）或没有 answerer，默认 fail-closed；**Config 不提供 auto-approve 开关**，避免一个配置项绕过 DSH 审批。

### 8.3 与 ACP 自带 approval mode 的关系

Codex/Claude 可能有自己的 approval/sandbox mode。v1 不尝试把 DSH permission preset 翻译成 ACP mode；CLI 按照它自己的配置运行，ACP 只在它主动请求权限时询问 DSH。v2 可以映射 `session/set_mode` / config options。

---

## 9. UI 接线：图标、悬停、状态

### 9.1 Host：注册 `acp` projection

```ts
import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    acp: { backend: string; label: string; icon: string } | null
  }
}

const AcpSummary = z.object({
  backend: z.string(),
  label: z.string(),
  icon: z.string(),
}).nullable()

const definition: ProjectionDefinition<'acp', z.infer<typeof AcpSummary>> = {
  key: 'acp',
  stateSchema: AcpSummary,
  stateVersion: 2,
  init(header) {
    if (header.origin === 'subagent') return null
    return backendForPreset(header.agentPreset) ?? null
  },
  apply(state, event) {
    if (event.type !== 'agent-preset/selected') return state
    return backendForPreset(event.data.agentPreset) ?? null
  },
  wire: {
    viewSchema: AcpSummary,
    view: state => state,
    summary: true,
  },
}

await ctx.sessionProjections.register(definition)
```

说明：

- `init` 只能看到 `SessionHeader` 和 `inheritedEventCount`；`header.agentPreset` 是创建时的 preset。如果 preset 是后来在 blank session 上选的，靠 `apply` 的 `agent-preset/selected` 补上。
- `wire.summary: true` 让这个值进入 Session list summary；Client 侧就能从 `projectionValues.acp` 读到，**不需要额外的 Remote 接口**。
- `stateVersion` 在字段/语义变化时递增；这是 projection cache 的失效契约。
- 不要在这里放连接状态/进程 id；projection 必须是纯 log fold，连接状态是 ephemeral。
- 普通会话得到 `null`，Client 不渲染图标。
- `origin === 'subagent'` 直接返回 `null`：虽然 subagent 行默认隐藏，但避免任何“子代理继承 ACP preset 后也显示 CLI 图标”的误伤。
- **注册时机**：尽量在插件 `apply` 早期注册（早于首屏 session list 拉取）。如果 HMR 让 projection 晚于已有会话的 summary cache，客户端可能需要刷新/重连才能看到新 key；这属于投影缓存失效问题，不要用轮询硬刷。
- **配置变更**：`backendForPreset` 依赖 Config 的 `label/icon`；改这些字段不会自动让已缓存的 projection checkpoint 失效。要么递增 `stateVersion`，要么接受旧会话在新配置下仍显示旧图标，直到 cache 重建。不要用“每次读都重新映射”的假投影来绕开缓存契约。

### 9.2 Client：注册 `sidebar.session.row.trailing`

[Client 插件](../src/client/index.ts)根据 `sessionId`，通过 `useSessions` 读取 `projectionValues.acp`。

- `sidebar.session.row.trailing` 在时间右侧、置顶标记之前显示 16px 徽标。徽标带有本地化的读屏标签。
- 鼠标悬停时，宿主把行尾切换为会话操作。`sidebar.session.row.hover` 在悬停卡片内显示同一徽标和后端名称。
- 行首单元格保留给宿主状态。会话出现首条消息后，宿主才会挂载行尾。

### 9.3 图标资产

| 后端 | `icon` | 图形 |
|---|---|---|
| Codex CLI | `codex` | 蓝底终端提示符 |
| Claude Code | `claude` | 铜橙底星芒 |
| Antigravity | `antigravity` | 紫底 A 形 |
| 自定义后端 | `generic` | 灰蓝底插头 |

徽标采用 16×16 原创矢量图形，白色笔画与彩底在深浅主题中保持相同对比度，直接打包到 `client.js`。显式配置的 `icon` 优先。未配置时，内置后端使用预设图标，其余按后端 ID 匹配。未知键使用通用徽标。

### 9.4 可选 UI（v1 不做，v2 再加）

- Composer 底部状态条：显示“Codex CLI · connected / reconnecting / offline”；需要 Host → Client 的 ephemeral 状态通道，不要塞进 session log。
- New Session 专用入口：`sidebar.footer.action` 或 `conversation.hero.options`，调用 `ctx.uiWorkspace.startSession(workspaceId, { agentPreset })`。
- ACP plan 面板：用插件自己的 Client store + `shell.overlay` / 右侧栏，不要伪造 `SessionEvent`。
- Settings 页：显示后端探测结果、命令路径、并发上限；v1 用 `cordis.patch.yml` 配置即可。
- 会话 tab / 主视图标题的图标：当前公开 slot 里没有稳定的会话 tab 图标位；不要 shadow 宿主 header。v1 以侧边栏 trailing 图标为准。

### 9.5 行状态与图标的关系

- DSH 的行状态（running / pending interaction / unread）优先级高于 leading 图标；trailing 图标不受影响。
- 正在运行时，用户仍能看到 trailing 的 CLI 图标；这就是把图标放在 trailing 的原因。
- 已归档会话的行尾徽标沿用后端颜色，通过标题灰度和悬停状态行体现归档。

---

## 10. 持久化、恢复与保真性

### 10.1 插件 storage

不把 ACP session id 写进 SessionEvent；用 Host storage domain。

```ts
const acpDomainSpec = defineDomain({
  name: 'acp-bridge',
  version: 1,
  tables: {
    sessions: domainTable(z.object({
      backend: z.string(),
      acpSessionId: z.string().optional(),
      cwd: z.string(),
      createdAt: z.number(),
      lastUsedAt: z.number(),
    })),
  },
})
```

- key = DSH `SessionId`。
- 首次 `session/new` 成功后写入 `acpSessionId`。
- `agent/disposed` 不删除记录；archive/unarchive 后仍可 resume。
- 如果 `storageDomain` 不可用：退回内存 Map；resume 会丢失 ACP session id，首轮新建 ACP session，并在 UI 里给出降级提示。
- 不要把 prompt 内容、token、stderr 全文写进 storage；只保留恢复所需的最小元数据。

### 10.2 恢复路径

| 场景 | 行为 |
|---|---|
| DSH 进程重启，ACP CLI 已退出 | 首轮 `session/resume`（若 CLI 支持且 id 存在）；否则 `session/new` |
| DSH 进程重启，CLI 仍在（不太可能，由 subprocess 管理） | 通常已被 DSH 子进程清理；不要依赖跨进程复用 |
| 当前 turn 中途崩溃 | DSH 侧 resume 会补 interrupted closers；ACP 侧 prompt 已断，首轮新 prompt；工具等待 reject |
| fork | 新 ACP session；不继承源 ACP 上下文 |
| 后端配置被删除 | 旧会话仍可通过 header/projection 显示图标；打开时找不到 backend，给明确错误，不静默 fallback |

### 10.3 保真性边界（必须承认）

DSH 的架构原则是“模型可见的必须可记录”。本方案复用标准 agent loop，因此存在两个层次：

**DSH 层（强保证）：**

- 用户看到的 user/assistant/tool 消息、工具结果、审批、turn/step 全部在 Session log 里；
- replay、fork、search、title、archive 都基于这些事件；
- 不新增事件类型，旧 reader 可以打开。

**ACP 层（外部状态）：**

- CLI 自己的上下文、内部 tool 执行细节、plan、mode、token 统计不在 DSH log 里；
- ACP 的 session id / 进程状态在插件 storage；
- 如果 CLI 的 session 丢失/不支持 resume，ACP 侧上下文会重置，DSH 侧历史仍在。

**必须遵守的输入规则：**

- adapter 发给 ACP 的内容必须是 DSH log 的**确定性函数**（v1 是“最后一条 user 文本”）；
- 不要偷偷注入摘要、system prompt、隐藏的 developer 消息；
- 如果 v2 需要“把 DSH 历史压缩后发给 ACP”，必须先以标准 `developer/message` / `user/message` 记录该摘要，再由 adapter 读取；不能只在 adapter 内存里生成。

**已知偏差：**

- `request/header` 会记录 DSH 组装的 system prompt 和 tool schema，但 adapter 实际只把 user 文本发给 ACP；这份 header 描述的是“DSH 的 provider call”，不是“ACP 的完整 prompt”。这是本方案最大的架构妥协。
- 缓解方向（按成本排序）：
  1. 给 ACP 会话使用一个**最小 preset**：在 `agent/created` 里对 ACP agent 调 `agent.ctx.tools.restrict({ allow: ['acp_tool'] })`，让 `request/header` 只声明反射工具；这同时防止 adapter/流异常时误调度 DSH 原生工具。注意 `acp_tool` 必须已经全局注册，`restrict` 才认识这个名字。
  2. 在插件文档/UI 里明确“ACP 是外部 agent，DSH log 记录的是前端展示历史”。
  3. 如果保真性是硬性验收项，改用 fork agent-loop 的自定义 Agent driver（方案 F），不要用 adapter shim。

> 不建议为了“清空 prompt”去 shadow `system-prompt/assemble`：它会影响整个 agent 的 prompt 组装，风险远大于收益；v1 只做工具限制，并在文档里承认 header 偏差。
>
> 建议：v1 接受偏差，但把“adapter 不注入未记录内容”作为 code review 的硬规则；这至少保证 DSH log 能解释“我们发送了什么”。

---

## 11. 配置、安装与升级

### 11.1 安装

1. 在 workspace 完成 bundle（含 `package.json`、`cordis.patch.yml`、Host/Client 入口、locale、icon、docs）。
2. 用 `plugin_manager` 的 `install_bundle`，target 指向绝对目录；不要手写 profile 的 `package.json` / `cordis.patch.yml`。
3. 读安装结果的 `application` / `warnings`；`applied` 才算生效。
4. 新建会话验证 preset 是否出现在选择器；已有会话不会自动获得新 preset。
5. 如果是替换已安装版本，通常需要重启以加载新的 JS module generation；HMR 不保证 Client/Server 代码都更新。

### 11.2 升级

- `stateVersion` / storage domain `version` / config 字段变更都要走兼容路径：
  - projection：递增 `stateVersion`；
  - storage：递增 domain `version`，声明 `compatibleVersions`，或写迁移；
  - config：新增字段给默认值，不要删除旧字段。
- ACP CLI 的协议版本/能力变化由 `AcpClient` 的 `initialize` 协商；不支持的 capability 要降级/报错，不要假设。
- 升级后验证旧 session 的图标、resume、storage 记录仍可读。

### 11.3 配置示例（YAML）

```yaml
- insert:
    - id: acp-bridge
      name: '@local/dsh-acp-bridge'
      config:
        registerPresets: true
        maxConcurrentSessions: 4
        backends:
          codex:
            enabled: true
            label: Codex CLI
            command: /usr/local/bin/codex
            args: ["acp"]
            icon: codex
            startupTimeoutMs: 20000
            idleTimeoutMs: 600000
            resume: auto
          claude-code:
            enabled: true
            label: Claude Code
            command: claude
            args: ["--acp"]
            icon: claude
          antigravity:
            enabled: false
            label: Antigravity
            command: antigravity
            args: ["acp"]
            icon: antigravity
```

> `args` 仅为示意。真实命令以 ACP 执行计划为准；不要把不存在的 `--acp` 写死到发布配置里。

---

## 12. 失败模式与错误码

| 场景 | 检测 | 用户看到 | 恢复 |
|---|---|---|---|
| 命令不存在 | `subprocess.resolveExecutable` 抛错 | turn error：找不到 CLI，检查 `command` | 修复配置/安装后重试 |
| 未登录/需要 auth | `initialize`/`authenticate` 失败 | 错误提示运行 `codex login` 等 | 用户登录后重试 |
| 启动超时 | `startupTimeoutMs` | `ACP_START_TIMEOUT` | 重试；检查 CLI 版本 |
| 协议错误/坏 JSON | JSON-RPC parse/校验 | `ACP_PROTOCOL_ERROR` + stderr 尾部 | 进程终止；下轮重启 |
| 进程崩溃 | `done` reject / 非零退出 | `ACP_PROCESS_EXITED`；当前工具失败 | 下轮重连 |
| 工具超时 | `acp_tool` timeout | 工具错误卡片；turn error | 重试/取消 |
| 权限拒绝 | approval `rejected` | CLI 自行继续/报错 | 用户重试 |
| 无审批通道 | approval `unavailable` | fail-closed，turn 错误 | 打开有 UI 的客户端 |
| resume 不支持 | capability 缺失 | 提示“CLI 上下文将重新开始” | 接受或换后端 |
| 并发超限 | `maxConcurrentSessions` | `ACP_SESSION_LIMIT` | 关闭其他会话 |
| 路由不匹配 | adapter 收到非 acp provider | `ACP_ROUTE_MISMATCH` | 重新选 preset |
| 辅助调用 | `purpose` 非 title | `ACP_UNSUPPORTED_PURPOSE` | 不压缩/不自动摘要 |
| 插件被卸载 | disposal | 当前 turn 失败/取消 | 重新加载插件 |

错误消息要包含**可操作信息**：命令、后端名、`codex login` 之类的提示、stderr 最后几行（截断）。不要把完整 prompt/密钥写进错误。

---

## 13. 安全边界

**最重要的一条：ACP CLI 运行在 DSH Host 的用户权限下，DSH 的 sandbox 不自动覆盖它。**

- DSH 的 `ctx.sandbox` 只约束 DSH 自己的工具/子进程；ACP CLI 是独立的 agent 进程，它自己的文件写入、shell 命令、网络访问由它自己的策略决定。
- ACP 的 `request_permission` 是唯一的细粒度 gate；DSH approval 只在你把它接上时生效。
- 不要把 DSH 的 provider API key、`DSH_*` 环境变量、profile 密钥传给 CLI；用显式 env allowlist（`PATH`、`HOME`、locale、终端相关变量），其余不继承。
- CLI 的凭据由 CLI 自己管理（login/keychain）；插件不读取、不存储。
- `command` 是受信任配置；用 `spawn(argv)`，不要 shell 拼接；`cwd` 必须是绝对路径，优先 `workingDirectory.ensure(agent)`。
- Desktop 应用的 PATH 可能和用户终端不同；推荐配置**绝对路径**，或在 `env.PATH` 里显式列出 CLI 所在目录。`resolveExecutable` 只使用 provider 的 PATH 语义，不会替你读 shell rc。
- 如果 DSH Web 暴露给远程用户：任何能操作该 session 的 peer 都可能通过 prompt 驱动 Host 上的 CLI。要明确这是 Host 级能力，按 DSH remote access policy 收紧；不要把 ACP 会话暴露给不可信 peer。
- 输出按不可信文本处理：Markdown 渲染由 DSH 负责；不要 `dangerouslySetInnerHTML`；工具输出/大文本要截断/落 spill，避免把 Host 拖死。
- 进程数、输出字节、等待时间都要有上限；`maxConcurrentSessions` + `idleTimeoutMs` + bounded queue。
- `ctx.subprocess.terminate()` 管理的是 provider 的受管进程范围；CLI 自己 detach 的子进程不保证被回收。不要把“杀了 CLI”当成“杀了它启动的所有东西”。

---

## 14. 验证计划

### 14.1 单元测试

- `AcpLlmAdapter` 用 fake `AcpClient`：
  - text/thought/tool-call 的 chunk 顺序；
  - tool call 后 `finish tool-calls`；
  - 下一个 `stream()` 继续同一个 prompt；
  - `purpose: session-title` 不触达 CLI；
  - abort → `finish aborted` + `session/cancel`；
  - 错误 → `finish error`。
- `acp_tool`：
  - 早到/晚到/失败/取消/超时；
  - callId 对齐；
  - `concludeTurn` 只在最后一个 pending tool、prompt settled、队列无后续可见事件时调用。
- projection：
  - header preset → state；
  - `agent-preset/selected` → state；
  - 普通 preset → null；
  - wire schema 校验。
- 配置校验：非法 id/重复 preset/未知 backend。

### 14.2 集成测试（fake ACP CLI）

实现一个 Node 脚本 `fake-acp.mjs`，通过 stdio 收 JSON-RPC，按脚本发 `session/update`。覆盖：

- 正常文本 + 工具调用 + 权限 + 完成；
- cancel；
- 进程崩溃；
- 大输出；
- 慢启动。

在临时 DSH profile 或测试 composition 中创建会话，确认：

- session log 只有标准事件；
- 工具卡片/审批出现；
- 关闭会话后进程退出。

### 14.3 真实 CLI smoke

对每个 backend：

1. 新建 preset 会话 → 首轮文本；
2. 触发一次工具调用；
3. 触发一次权限请求（allow 和 reject 各一次）；
4. 取消一个长任务；
5. 关闭 DSH / 重新打开 → resume；
6. archive → 进程关闭；unarchive → 可继续；
7. 两个不同 backend 会话并排 → 图标不同。

### 14.4 GUI 验收

- New Session 选择器出现配置的 preset（如果启用）。
- 侧边栏两份会话分别显示 Codex/Claude 徽标；悬停卡片显示对应后端名与徽标。
- running 时 trailing 图标仍在；leading 状态点不被破坏。
- 打开会话，历史/工具卡片/审批正常。
- 刷新页面后图标仍在（projection summary 从冷 session 恢复）。
- 重启 DSH 后图标仍在；打开旧会话可继续。
- `cordis_inspect_query` Client `Slots.listSubTree` 的 `sidebar.session.row.trailing` 能看到 `acp-backend-icon` occupant。
- 卸载插件后，进程清理、slot 消失、preset 消失、原生会话不受影响。

### 14.5 验收标准

- [ ] ACP 会话在侧边栏与原生会话并列，图标可区分后端。
- [ ] 一次 prompt 的文本/工具/审批在 DSH Chat 中按顺序显示，刷新后仍可 replay。
- [ ] 取消/进程崩溃不会让 DSH Host 崩溃，也不会留下孤儿进程。
- [ ] 不新增 SessionEvent 类型；旧版本能打开这些 session（至少不会因未知事件失败）。
- [ ] 普通 DeepSeek 会话的默认模型/工具/标题生成不受影响；ACP provider 若出现在模型选择器里，误选会被明确 turn error 拒绝（v1 已知 UX 限制）。
- [ ] 权限默认 fail-closed；没有审批 UI 时不自动放行。
- [ ] 插件卸载/重启清理干净。

---

## 15. 里程碑（DSH 侧）

| 阶段 | 交付 | 退出标准 | 粗估 |
|---|---|---|---|
| M0 | 契约冻结；fake ACP；adapter 骨架；projection + trailing 图标 | 能创建 ACP preset 会话并看到图标；fake 流能出文本 | 2–3 天 |
| M1 | Codex CLI 端到端：spawn/initialize/session/new/prompt/cancel | 真实 Codex 会话能完成一轮文本；取消干净 | 3–5 天 |
| M2 | `acp_tool` + permission + title 本地 fallback / 后端同步 | 工具卡片/审批/标题可用；replay 正确 | 3–4 天 |
| M3 | resume/archive/fork/多会话/错误分类 | 重启后继续；archive 关进程；并发限制 | 3–4 天 |
| M4 | Claude Code / antigravity；安全/文案/打包/验收 | 三个后端矩阵通过；文档/图标/配置齐全 | 3–5 天 |

> 估算是工程日，不含 ACP 执行计划中每个 CLI 的调研成本；真实 CLI 的兼容性可能把 M1/M4 拉长。

---

## 16. 开放问题

1. **空 preset 是否可注册**：源码上 `mountPreset` 接受空 rows，但需要一次真实集成确认；否则加 no-op marker。
2. **各 CLI 的 ACP 能力**（是否支持 resume、permission、config options、multi-session）：由 ACP 执行计划确认；本文的 adapter 只依赖标准化后的 `AcpClient` 事件。
3. **模型选择器污染**：`acp` provider 会出现在模型选择器里；v1 用 adapter 的 `ACP_NO_BINDING` / `ACP_ROUTE_MISMATCH` 兜底，v2 是否要做 scoped 隐藏？
4. **ACP plan/commands/modes**：v1 不做；v2 需要决定用哪些现有投影/节点承载，不能新增 session event。
5. **allow_always 映射**：DSH approval 只有 `allowed-once`；如果 ACP 只给 allow_always，v1 是否一律拒绝？建议是。
6. **approval UI 的承载**：ACP permission 可能发生在 `tool_call` 之前。要验证 DSH 的 approval UI 是否只依赖 `ctx.approval.request` 的审计事件，而不要求先有一个 `tool/call`；如果依赖，需要先发一个 pending synthetic tool call，或改用 `userQuestions`。
7. **保真性硬化**：是否给 ACP 会话做“最小 preset”（限制工具到 `acp_tool`），以降低 §10.3 的偏差。
8. **进程池**：是否有 CLI 支持一个进程多 session；v2 再评估。
9. **Windows**：`.cmd` shim、路径、signal 语义需要单独验证。

---

## 附录 A：关键 API 签名（安装版本）

```ts
// ctx.llm
registerAdapter(providers: string[], adapter: LlmAdapter): AdapterRegistrationHandle

// ctx.agents
setFactory(factory: AgentFactory): () => void
async create(options: CreateAgentOptions): Promise<AgentHandle>
async resume(options: ResumeAgentOptions): Promise<AgentHandle>
get(id: SessionId): Agent | undefined

// ctx.agentPresets
async register(definition: PresetDefinition): Promise<() => Promise<void>>
presetForSession(session: Session): string | null

// ctx.sessionProjections
register(definition: ProjectionDefinition<K, S>): Promise<ProjectionHandle<S>>
summaryKeys(): ReadonlySet<string>

// ctx.approval
async request(req: ApprovalRequest): Promise<ApprovalOutcome>

// ctx.subprocess
abstract spawn(spec: SubprocessSpawnSpec): SubprocessHandle
abstract resolveExecutable(command: string, env?: Record<string, string>, signal?: AbortSignal): Promise<string>

// ctx.tools
register(definition: ToolDefinition, options?: ToolRegistrationOptions): () => void

// Client slots
'sidebar.session.row.trailing' // owner props: { sessionId }
'sidebar.session.row.hover'    // owner props: { sessionId }
```

`PresetDefinition`：

```ts
interface PresetDefinition {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly order?: number
  readonly plugins: readonly EntryOptions[]
}
```

`ProjectionDefinition` 关键字段：

```ts
interface ProjectionDefinition<K extends string, S> {
  key: K
  stateSchema: ZodType<S>
  init(header: SessionHeader, inheritedEventCount: SessionLogOffset): S
  apply(state: S, event: SessionEvent): S
  wire?: {
    viewSchema: ZodType
    view(state: S): unknown
    summary?: boolean
  }
  stateVersion: number
}
```

`GenerateOptions` 关键字段：

```ts
interface GenerateOptions {
  provider: string
  model: string
  messages: RequestMessage[]
  tools?: ToolSchema[]
  signal?: AbortSignal
  sessionId?: Branded<'SessionId'>
  purpose?: LlmRequestPurpose
  // ...
}
```

---

## 附录 B：移交给 ACP 执行计划的清单

本文档不替 ACP 执行计划做协议细节，但下列事项必须在 ACP 侧交付，DSH 侧才能按本设计接线：

1. 实现 §3.3 的 `AcpClient` / `AcpEvent` 规范化边界；DSH 侧不直接碰 JSON-RPC。
2. 给出 Codex CLI / Claude Code / antigravity 的**实测**启动方式、认证前提、resume 能力、权限能力；未实测的标记 TBD。
3. 提供 fake ACP server（stdio JSON-RPC），覆盖文本、工具、权限、取消、崩溃、慢启动。
4. 明确 `tool_call` / `tool_call_update` 的 id 稳定性、状态机、错误结构；DSH 侧依赖 `callId` 做 `acp_tool` 等待。
5. 明确 `request_permission` 的 option kind 集合；DSH 侧只承诺 `allow_once`，其余需要降级策略。
6. 明确 `session/resume` 的可用性判断（capability）与失败语义；DSH 侧据此决定是否新建 session。
7. 明确进程退出、stderr、超时、背压上限；DSH 侧错误码映射依赖这些事实。
8. 用 §14.2 的 fake server 跑通 DSH 集成测试，再逐 CLI smoke。

---

## 附录 C：参考文件（DSH 0.2.2-rc.5）

| 主题 | 文件 |
|---|---|
| 架构/扩展点 | `@deepseek-ai/dsh/docs/architecture.md` |
| Agent/Factory 生命周期 | `@deepseek-ai/dsh/docs/subsystems/core.md` |
| Session 日志 | `@deepseek-ai/dsh/docs/subsystems/session.md` |
| Conversation/Chat 节点 | `@deepseek-ai/dsh/docs/subsystems/conversation.md` |
| LLM adapter | `@deepseek-ai/dsh/docs/subsystems/llm-streaming.md` |
| Persistence | `@deepseek-ai/dsh/docs/subsystems/persistence.md` |
| `LlmAdapter` 源码 | `@deepseek-ai/dsh-llm/src/index.ts` |
| `AgentFactory` 源码 | `@deepseek-ai/dsh-agent/src/index.ts` |
| agent-loop factory 注册 | `@deepseek-ai/dsh-agent-loop/src/index.ts` |
| Session projection | `@deepseek-ai/dsh-session-projection/src/index.ts` |
| agentPreset 投影 | `@deepseek-ai/dsh-agent-preset-registry/src/session.ts` |
| preset 定义 | `@deepseek-ai/dsh-agent-preset-registry/src/definition.ts` |
| SessionController 创建路径 | `@deepseek-ai/dsh-api-session-controller/src/agent.ts` |
| 会话行 slot 渲染 | `@deepseek-ai/dsh-client-ui-workspace/src/client/rows/Rows.tsx` |
| 会话行 slot 契约 | `@deepseek-ai/dsh-client-ui-workspace/src/client/contract/slots.ts` |
| ACP 服务端（反向参考） | `@deepseek-ai/dsh-acp/README.md` |
| ACP 官方协议 | https://agentclientprotocol.com |

> 以上路径按包名/仓库相对路径书写；安装版的源码位于 `DSH_INSTALL_DIR/node_modules/@deepseek-ai/`。本文档只读检查了安装版源码，未修改 profile 或安装任何插件。
