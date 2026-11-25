# DSH ACP 会话交互接入执行计划

实施顺序为提问展示与回答、会话控制、模型与权限设置、图片和附件、侧边栏图标。提问是首个交付项。ACP 后端提出问题时，用户应能在当前会话看到标题、正文和选项，提交后由原 ACP 回合接收答案并继续。

目标宿主为 DSH `0.2.2-rc.5`，线缆沿用 ACP v1，DSH 标准 agent loop 继续负责回合和会话日志。 [DSH 接线设计](dsh-acp-wiring.md) · [ACP 协议执行计划](acp-execution-plan.md) · [现有验证结果](../test/acp-smoke/RESULTS.md)

## 1 当前缺口

| 功能 | 仓库现状 | 目标 |
| --- | --- | --- |
| 提问展示 | `acp_tool` 镜像只在 `tool-start` 时写标题和参数。后到的标题和输入留在 tracker 内，客户端也未处理 `elicitation/create`。 | 修复通用工具卡片，并让结构化问题支持完整展示、作答和历史回看。 |
| 模型选择 | DSH 模型选择器里的 `acp/<backend>` 选择 CLI 后端。真实 CLI 返回的会话配置尚未接到 UI。 | 在当前后端内选择真实模型，显示后端确认的当前值。 |
| 权限控制 | `session/request_permission` 已桥接 DSH 审批，审批理由主要取工具标题。 | 展示操作详情，并提供后端实际支持的会话权限模式。 |
| 图片与附件 | 路由自报仅支持文本，prompt 只发一个文本块。文字和图片一起提交时，适配层存在丢掉图片的路径。 | 复用宿主导入和历史预览，按能力发送内容块，提交失败时保留草稿。 |
| 图标 | Client 使用手绘徽标，投影只读 preset。 | 使用对应提供商的图标，覆盖从 preset 和模型选择器进入的会话。 |
| 会话控制 | ACP 已有取消和超时回收。适配层拒绝在活动 prompt 中再开 prompt。 | 打通停止、暂停和恢复、打断并发送，并保持队列一致。 |

## 2 P0 修复工具卡片并接入提问

### 2.1 复现只显示 acp-tool 的路径

1. 用触发问题的原会话流程复现，采集脱敏 ACP 报文、DSH `tool/call` 与 `tool/result`、GUI 卡片。分别标记问题正文出现在哪些字段，以及 UI 取的是线缆工具名、`presentCall()`，还是结果展示。
2. 将 `tool_call` 和 `tool_call_update` 按 `toolCallId` 合并。保留可展示的标题、输入和内容，处理只有 ID 的首包、update-first、同一更新直接终结和重复更新。`src/acp/tool-tracker.ts` 向 `src/bindings.ts` 传递有界的展示数据，内容更新沿同一调用标识刷新；持久化的工具结果保存最终展示所需字段，供重开会话回放。
3. `src/tools.ts` 已有 `presentCall()` 和 `presentResult()`。先验证目标构建能消费这两处展示数据；若时间线仍走通用工具渲染，在已公开的工具卡片扩展点补 ACP 专用渲染。标题依次取后端标题、识别到的业务操作名称、可读的通用操作名称。`acp_tool` 继续作为内部调度名。旧历史中已保存的标题和参数照常可读。

### 2.2 展示问题并回传答案

1. 在 `src/acp/wire-schema.ts`、`src/acp/types.ts`、`src/acp/client.ts` 校验并实现表单模式的 `elicitation/create`。只有表单处理和回答入口都可用时，才在 `initialize` 声明 `clientCapabilities.elicitation.form`。按连接、用户、会话、当前回合和反向 RPC ID 校验归属，存在 `toolCallId` 时关联原工具卡。首批覆盖会话内提问，其他作用域与 URL 模式按协议返回对应的未支持结果。 [ACP v1 Elicitation](https://agentclientprotocol.com/protocol/v1/elicitation)
2. 在 `src/bindings.ts` 把问题交给控制面，与输出流和工具结果等待独立处理。通过会话范围的 Host 接口读取待答状态和提交答案。先复用 `conversation.input.dock` 展示待答表单，时间线显示与工具关联的问题及已处理状态。卡片包括后端名称、标题、正文、字段说明、选项、必填提示，以及提交、拒答和取消入口。协议没有独立标题时使用本地化标题，`message` 原样作为正文显示。按 schema 支持自由文本、单选、多选、布尔和数值输入，并在 Host 再校验一遍。
3. 提交、拒答、取消分别回复原 JSON-RPC 的 `accept`、`decline`、`cancel`。Host 确认结算后收起输入控件，答案随原请求返回。断线重连时从 Host 恢复仍然有效的问题。停止、超时、回合结束和进程退出时结算未决问题，重复提交和迟到答案不能改变已结算状态。联调时验证 prompt 超时为用户留下足够的答题时间。通过工具展示数据或插件存储保留可回看的题目与结算状态，敏感内容不进入日志。
4. 对有明确协议和复现报文的后端兼容旧版问答载荷，按后端和版本归一成同一 UI 表单。只收到工具显示事件时，仍展示能取得的标题及正文。可作答要求有可回传的协议入口，通过联调验证后再启用提交控件。用触发问题的原后端完成验收，优先补 `agy` 的真实报文。 [Google Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/)、[Codex ACP 变更记录](https://github.com/agentclientprotocol/codex-acp/blob/main/CHANGELOG.md)、[Claude Agent ACP 的 AskUserQuestion 映射](https://github.com/agentclientprotocol/claude-agent-acp/blob/main/docs/air-extensions.md)

**验收** · 标题晚到的工具持续显示为同一张卡片。提问早于工具、后于工具或独立出现时，界面都显示可用的标题、正文和选项。用户回答后原回合继续，拒答和取消有明确结果。刷新后待答表单可继续使用，重开历史会话可读已结算题目。假后端同时发送文本、工具更新和问题时，回答与取消能及时完成。

## 3 P0 打通停止、暂停和打断发送

| 操作 | 用户可见行为 | 实现路径 |
| --- | --- | --- |
| 停止生成 | 结束当前回合，保留已显示的输出和队列。 | 复用 DSH Stop 与 `SessionController.cancel()`。中止信号到 binding 后向 ACP 发送 `session/cancel`，等原 prompt 结算，超时走已有进程回收。 |
| 暂停会话 | 停止活动回合，暂停期间禁止自动派发排队项，保留草稿、队列和会话记录。 | 先设置会话级派发门控，再取消活动回合。暂停状态落插件存储并投影给 UI。验证门控能覆盖宿主自动取队列的路径；若现版入口不足，补受支持的调度接缝后再发布。 |
| 恢复会话 | 解除暂停，继续排队工作或接受下一条消息。 | 优先复用健康连接。回收后按原 session id 执行 `session/resume` 或 `session/load`。旧上下文无法恢复时显示原因，让用户选择开启新后端上下文。 |
| 打断并发送 | 停止当前回合，下一轮优先发送编辑框中的这条消息，原队列保留顺序。 | 先确认消息与附件可发送，再为这次提交固定 `requestId`。等待旧回合、工具、审批和提问结算后，用同一 ID 派发下一轮并处理重试。提交确认后再清理草稿。 |

ACP v1 的通用取消结束当前 prompt。暂停采用 DSH 会话级派发门控，恢复从下一轮继续。实现时统一管理回合标识与取消状态，防止快速连点、切换会话或迟到的进程回收影响新回合。对 DSH 原有 steer 入口明确处理能力和失败状态，首批以「打断并发送」完成跨后端交付；同轮插入只在该后端的协议、宿主入口和回归验证齐备时开放。 [ACP v1 取消语义](https://agentclientprotocol.com/protocol/v1/prompt-turn#cancellation)

**验收** · 分别在流式输出、工具运行、等待审批和等待提问时触发停止。暂停后，即使刷新页面或宿主重启也不会自动执行排队消息。恢复后保留原顺序。打断并发送在取消慢、CLI 不响应、双击、并发提交或切换会话时，最多派发目标消息一次，且后端同时最多运行一个 ACP prompt。

## 4 P1 接入真实模型和权限控制

### 4.1 会话内模型选择

- 保留 `acp/<backend>` 作为 DSH 路由。选定 ACP 预设后，在原有模型选择器内加载该会话所属后端的 `model` 选项。从 `session/new`、`session/resume` 或 `session/load` 读取 `configOptions`，接收 `config_option_update`。空白会话按需启动已选后端并显示载入状态。未选择 ACP 预设的普通会话继续使用 DSH 模型目录。
- 选择时通过绑定会话的 `session/set_config_option` 发送后端返回的 `configId` 和选项值，用响应中的完整配置刷新 UI。处理分组、模型切换带来的联动、切换失败、恢复后选项变化。首批在回合间应用变更，下一次 prompt 等待设置完成。模型列表缺失时展示后端默认模型。 [ACP v1 会话配置](https://agentclientprotocol.com/protocol/v1/session-config-options)
- 在 `src/adapter.ts`、`src/bridge.ts`、`src/bindings.ts` 中按当前路由校验绑定。同一后端切换模型沿用 ACP 会话。切换后端时先收尾旧绑定，恢复记录必须匹配后端和工作目录，界面提示后端上下文的切换结果。

### 4.2 权限模式和单次审批

- 原有权限上拉菜单直接读取当前 ACP 后端上报的权限模式。优先使用 `session/set_config_option`，后端只暴露旧模式接口时按能力使用 `session/set_mode`。界面使用后端提供的名称并显示确认后的当前值。模型和权限切换通过 DSH 以会话为范围的接口读写。
- `session/request_permission` 继续走 `ctx.approval.request()`。从权限请求及已知工具数据读取标题、操作类别、文件或命令摘要及可选决策，支持审批早于工具事件。校验 `optionId` 属于本次请求，常规允许优先对应 `allow_once`，取消和不可用按现有 fail-closed 策略结算。持久授权只在宿主 UI 能明确展示范围、用户主动选择且后端支持时开放。 [ACP v1 工具审批](https://agentclientprotocol.com/protocol/v1/tool-calls)
- 权限模式只约束后端声明的行为。对无需走 `session/request_permission` 的操作，UI 以 CLI 的实际模式和约束说明为准。提问表单提交与工具审批分别写回自己的请求。

**验收** · 在同一会话切换真实模型后，下一轮用后端确认的新模型，失败时显示原值。用可触发审批的后端验证模式切换、允许一次、拒绝、取消，以及请求早于工具卡的场景。停止或暂停发生时，旧审批无法授权新回合。

## 5 P1 接入图片和附件

1. 复用 DSH 输入区的选文件、拖放、粘贴及附件预览。先贯通 `AcpInitializeResult` 的 `promptCapabilities` 和 DSH 图片准入。宿主 Session Controller 会在入队前检查 `resolveModel().inputModalities`，因此要让 ACP 路由在这里得到准确能力，并在发送前按当前已握手连接做二次校验。
2. 将 `pendingUserText()` 改为按原顺序构造本轮内容块。使用 DSH 附件服务读取已准入的内容，图片在 `image` 能力开启时发送 `image` 块，保留 MIME 与内容。普通文件在 `embeddedContext` 开启时使用 `resource` 文本或二进制块，或在验证 CLI 能读取同一份受控资源后使用 `resource_link`。DSH 在请求组装阶段可能已把 `file` 投影为文本句柄，优先从本轮已准入的结构化引用取数据，沿宿主公开接缝走通。 [ACP v1 提示能力](https://agentclientprotocol.com/protocol/v1/initialization#prompt-capabilities)、[ACP v1 内容块](https://agentclientprotocol.com/protocol/v1/content)
3. 在入队前检查附件类型、单文件和整条消息大小，序列化后以 UTF-8 字节数核对出站预算，计入 Base64 和 JSON 开销。当前 8 MiB 上限属于桥接入站 NDJSON parser，出站预算根据 CLI 接收能力单独验证。后端不支持、附件丢失或读取失败时给出逐项原因并保留草稿。文件历史继续使用 DSH 附件引用，临时传输内容在回合结束或取消后回收。

**验收** · 图片单发、图文混合、多图片和文件单发都能按原顺序抵达支持的后端。对不支持图片的后端、不可达文件及超限请求，界面明确提示且不偷偷降为纯文本。测试 fake ACP 收到的内容块类型、MIME、顺序和内容摘要，并在至少一个真实后端验证模型能读取图片和文件。

## 6 P1 使用提供商侧边栏图标

- 在 `src/acp/presets.ts` 保留稳定的后端标识和图标键，`agy` 配置别名与 `antigravity` 都映射到 Antigravity App 图标。Codex 和 Claude Code 分别使用其提供商图标。优先使用提供商官方素材或本机已安装 App 的图标，记录来源并核对素材的分发条件。将可分发的素材打入 Client bundle，自定义后端可配置本地受控图标键，缺失或加载失败时回退到通用图标。 [Google Antigravity 官方图标](https://antigravity.google/press)
- 在 `src/projections.ts` 中读取可回放的 DSH `model/selection`，与 preset 和实际路由保持一致，覆盖模型选择器入口、后端切换及旧历史。调整投影版本并验证回放，原生会话和子代理按宿主原有展示规则处理。
- 在 `src/client/index.ts` 复用会话行和 hover 的图标渲染。先验证 `sidebar.session.row.leading` 是否能在左侧栏直接标识会话，用现有 trailing slot 兼容宿主布局变体。单行展示一枚图标，悬停显示后端名，并检查深浅色、16 px 清晰度和可访问名称。

**验收** · 通过 preset 和模型选择器分别创建 `agy` 会话，与 Codex、Claude Code 会话并列。刷新、重启和切换后端后，图标与实际后端一致。自定义后端无素材时可正常显示通用图标，原生会话行仍按宿主布局展示。

## 7 合并顺序和交付验证

| 批次 | 实施内容 | 合并条件 |
| --- | --- | --- |
| 1 | ACP 问题报文复现、工具卡片元数据、表单回答 | fake ACP 协议测试、隔离 DSH 集成和原问题后端 GUI 复测通过。 |
| 2 | 停止、暂停、恢复、打断发送 | 队列门控和取消竞态经隔离集成验证。真实后端验证取消后还能继续会话，后端拒绝恢复时 UI 表达准确。 |
| 3 | 真实模型、会话权限模式、审批详情、附件 | 按后端和版本登记功能支持状态。配置写入、审批回包、附件能力降级及用户可见错误通过验证。 |
| 4 | 官方图标和全量回归 | 会话投影回放、交叉后端图标及 Desktop/Web 的正常入口验证通过。图标资产可与前三批并行准备。 |

- 在 `test/fake-acp.mjs` 和 `test/acp-contract/` 增加问答、配置、内容块、并发与取消用例，保持线缆格式与仓库锁定的 SDK schema 对齐。Host 与 Client 行为分别落 `test/dsh-unit/`、`test/client-unit/`，通过 `test/integration/layer3.mjs` 回归宿主会话日志、状态、队列及进程回收。
- 提交前运行 `pnpm run typecheck`、`pnpm test`、`pnpm run build`、`pnpm run test:layer3`。在 Desktop 和 Web 验证选择模型、回答问题、审批、上传、换后端、暂停和打断发送。留存脱敏报文及 UI 证据。
- 真实后端优先 `agy` 和 Codex，再补 Claude Code 与 DSH 环回。现有 smoke 的 `agy` 条目未运行，Claude Code 的 prompt 曾受账号余额限制。以实际安装版本记录每项「通过」「不支持」或「待验证」及原因。
