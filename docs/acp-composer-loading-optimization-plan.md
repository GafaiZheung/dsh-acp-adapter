# ACP 新会话加载与原生工具样式优化计划

目标是在 DeepSeek Harness 新建 ACP 会话时，尽快显示可用模型和权限模式，明确告知加载失败发生在哪一步，并让 `acp_tool` 使用 DSH 原生工具行。按故障定位、目录加载、原生工具展示三个批次实施。适用基线为 DSH `0.2.2-rc.5` 和 ACP v1。 [ACP 交互与输入接入计划](acp-interaction-execution-plan.md)

## 已确认的请求链路

新会话的 `acp` 路由投影就绪后，`ComposerState` 调用 `acpComposer.list`。优化前，Host 取得绑定后调用 `ensureClient()`。冷启动依次经历解析可执行文件、启动 CLI、`initialize`、`session/new` 和会话映射写入，最后用同一份配置生成模型和权限模式。已有会话则可能走 `session/resume` 或 `session/load`。 [客户端加载](../src/client/composer.ts) · [Host Remote](../src/composer.ts) · [绑定生命周期](../src/bindings.ts) · [ACP 会话配置](https://agentclientprotocol.com/protocol/v1/session-config-options)

截图中两个控件同时失败，符合这条共享链路整体失败的表现。桥接收到 Codex CLI 的 JSON-RPC `-32603` 后，把远端错误和 stderr 尾部拼到提示里。提示丢失了失败的 RPC 阶段，而 `EnvHttpProxyAgent` 警告只是被附带在 stderr 中。当前链路可将问题缩小到 ACP 启动或会话设置的 RPC，上游具体失败点还需同次请求的远端错误数据或 App Server 日志确认。 [ACP 请求与错误映射](../src/acp/client.ts) · [错误格式化](../src/acp/errors.ts) · [JSON-RPC 错误定义](https://www.jsonrpc.org/specification#error_object)

### 隔离探测基线

以下为 2026-11-25 在同一工作目录进行的本地 stdio 探测。使用临时 `CODEX_HOME`，测试令牌只指向本机回环地址。探测发送初始化、测试认证和会话设置请求，计时从各 RPC 发出到收到响应。

| 场景 | 观察 |
| --- | --- |
| 无登录态，`codex-acp 2.12.0` 和 `2.10.0` | `initialize` 成功，`session/new` 分别在 6 ms 和 7 ms 返回明确的 `-32000 Authentication required` |
| `2.12.0`，本地测试认证，默认内置 Codex | `initialize` 190 ms，`session/new` 9,099 ms，返回模型、推理档位和权限模式。App Server `thread/start` 5,924 ms，`model/list` 3,164 ms |
| `2.12.0`，显式指向本机 Codex wrapper | `session/new` 9,196 ms，目录同样返回。App Server `thread/start` 5,986 ms，`model/list` 3,201 ms |
| `2.12.0`，配置本机相同的默认模型名，并使用测试代理环境 | 已出现同类代理实验性警告。`session/options` 在 2,913 ms 返回两组目录，未创建 ACP 会话。同一连接随后 `session/new` 6,335 ms，成功返回配置 |

这些数据说明启动握手约数百毫秒，主要等待集中在 App Server 的线程创建和目录读取。代理警告可以和成功响应同时出现。约 9 秒是本次隔离环境的观测值，正式 Desktop/Web 的 p50、p95 由第一批实测补齐。 [Codex ACP 与 App Server 接入](https://github.com/agentclientprotocol/codex-acp)

## 第一批定位新会话失败

1. **给每次加载加分段计时。** 在 `src/composer.ts` 生成诊断 ID，贯穿客户端路由切换、Host Remote 排队、`bindingForCommand`、可执行文件解析、spawn、`initialize`、可选 `authenticate`、`session/new`／`resume`／`load`、配置解析、storage 写入与首次渲染。每段记录耗时、结果、版本、诊断 ID 和方法名。日志只收集用于定位的脱敏字段。
2. **复现截图环境。** 从同一个 Desktop profile 和工作区各做冷启动、热启动、后端切换和失败后重试。登记实际加载的 bridge bundle、`codex-acp`、Node 和 App Server 版本，记录启动走内置 Codex 还是 `CODEX_PATH`，核对有效 cwd、认证状态及代理变量是否存在。需要上游日志时，用隔离 profile 和临时目录开启 `APP_SERVER_LOGS`，按诊断 ID 或时间窗口匹配请求。优先拿到失败的 JSON-RPC method、code、脱敏 `error.data`，以及对应的 `config/read`、`thread/start` 或 `model/list` 结果。 [Codex ACP 开发与诊断文档](https://github.com/agentclientprotocol/codex-acp/blob/main/readme-dev.md)
3. **一次只改一个条件。** 对比同一 cwd 下的桌面启动与终端直连，再依次用干净的后端配置、实际项目配置、明确的 App Server 二进制以及相同代理设置复测。判断登录态不可用、目录不可写、项目配置加载失败、App Server 版本不兼容或上游目录读取失败时，以首个失败请求和该条件的对照结果为准。若能取得 `session/new` 成功帧但菜单仍不可用，再对照 `configOptions`、旧式 `modes`／`models` 和 Host 输出，记录哪类选项丢失。
4. **区分失败与能力缺失。** UI 用简短的阶段说明、对应的修复动作和诊断 ID，详情区再附脱敏远端错误。认证、目录读取失败、启动超时、未提供选项和后端切换取消分别显示。stderr 单纯警告归入诊断详情。模型与权限可以分别展示成功、暂不可用和未声明状态，支持从原控件重试。

**交付验证**。用 fake ACP 固定 `initialize` 失败、`session/new` 返回 `-32603`、只有代理警告但请求成功，以及只缺其中一类选项的用例。真实截图问题要形成「工作区条件 → 失败 RPC → 上游错误」证据链。若复现受实际登录态、代理或 profile 限制，在验证记录标注缺少的证据和复现条件。

## 第二批缩短模型和权限模式的加载

### 将目录读取移出创建会话的等待链

1. 将 Host 读取拆成「目录预览」和「绑定会话确认」。优先复用当前连接已经确认的配置。新会话可先返回同一 profile、后端、认证与配置作用域下最近成功的目录候选。缓存只保存模型与模式目录，带采集时间和版本。后端二进制、配置、认证或适用工作区发生变化时失效。权限候选只有在当前作用域确认后才可应用，旧会话的当前模式不能当作新会话的生效状态。
2. 对已证实支持无会话目录读取的版本启用独立路径。Codex ACP `2.12.0` 的隔离探测已验证 `session/options` 可用。进一步核对其发布版本、能力声明、cwd 作用域、无登录行为和耗时，再按具体后端版本开启。收到不支持的响应时记录能力并沿用 ACP v1 的 `session/new`／`resume`／`load` 目录路径。首次实际发送或修改选项时按需建会话，用该会话确认目录和当前值。
3. 打开工作区或已经确认 ACP 预设后，可后台刷新该后端的目录候选。对同一作用域只允许一个受限并发的刷新，优先保障实际发送。空白列表、已暂停、已归档和隐藏会话仅消费已存在的快照。模型／权限变更成功或收到相关 ACP 配置通知后刷新，常规菜单开合和每轮结束复用仍有效的数据。

### 合并并发和改善加载状态

- Host 以会话、后端和连接代次为键，将初始绑定、目录读取、首个 prompt 与设置操作合并到一次可共享初始化。现有 `openingClient` 只在绑定创建后生效，并持有首个调用方的取消信号。初始化由 binding 生命周期持有，每个消费者可独立取消等待。关闭或换后端后，旧结果失效，相关进程和容量预留随之回收。验证模型菜单、权限菜单和首发同时触发时最多创建一个绑定和一个 ACP 会话。
- 客户端一次消费模型、模式和推理档位的同源快照。缓存命中时保留可见目录并标注确认中，冷启动时先渲染各控件的加载状态。后台失败只更新受影响的状态。用户显式重试需防连点，已发出的 `session/new` 先检查远端是否已创建，重试次数以生命周期边界为限。后端在创建线程后才发生目录错误时，分别记录线程状态和目录状态，避免多个隐形会话。
- 为 `sessionOptions()` 增加分类缺失、分组和旧式字段回归，记录每类实际收到与通过校验的选项数。对仅上报旧式模型目录的后端，版本兼容由能力与实际 setter 共同决定，界面注明可见目录和可切换能力。在当前会话确认所选模型或权限模式后再允许发送受该变更影响的下一轮。 [ACP 配置规范](https://agentclientprotocol.com/protocol/v1/session-config-options) · [选项解析](../src/acp/interaction.ts)

### 验收目标

| 观测项 | 建议验收门槛 |
| --- | --- |
| 热缓存首屏 | 模型候选和权限状态从路由就绪到可见，Desktop/Web p95 ≤ 200 ms |
| 冷启动目录 | 独立目录 RPC 可用的后端，p95 相对同环境的原实现下降 ≥ 40%。兼容路径报告实测值和最长等待阶段 |
| 强一致操作 | 用户选项成功时返回后端已确认值。失败后保留上次已确认值，待确认权限不能应用到 prompt |
| 并发、切换与清理 | 双菜单、重试和首发并发只产生一次必要的创建。切后端无串值。暂停、归档、离开或重启后，进程和旧状态按各自生命周期结算 |

分别测量目录首次可见、目录确认、真实会话可发送和首条回复四个时间点。每个选定主后端至少记录 20 次同环境样本，分冷／热、Desktop／Web 和权限／模型两个控件报告，同时记录失败率和每次加载发出的 RPC 数。

## 第三批复用 DSH 原生工具行

原实现使用独立的 HTML `details` 和 `section`。安装版的 `./client` 入口未导出 `ToolRow`，但 `tool.call.toolview` 注册表提供了 DSH 原生详情行和提问行，因此实现通过现有条目复用它们并传入 ACP 展示数据。缺少宿主条目的精简组合保留兼容渲染。 [ACP 工具卡片](../src/client/tool-card.ts) · [客户端注册](../src/client/index.ts)

1. **复用原生渲染。** 优先让 DSH 通用工具视图消费 `acp_tool` 已有的展示元数据，沿用 `ToolCallTree`、`GenericToolCard`、`ToolRow` 和宿主的 `useDisclosure`。先确认已有 `presentCall`／`presentResult` 数据是否进入 Client block。若安装版缺少接缝，依赖具备该能力的宿主版本，或在 DSH 工具插件增加一个小型的公开展示入口，允许扩展提供标题、摘要和详情数据。接通后移除 ACP 自绘普通工具卡。
2. **保持原调用语义。** Host 注册名仍为 `acp_tool`，ACP 的真实标题、输入、结果和错误通过展示字段传给原生行。统一使用宿主状态、图标、折叠、错误详情、键盘导航和复制行为。保留调用 ID、轨迹跳转以及迟到的元数据。历史记录优先使用已持久化字段，缺少标题时给出本地化后端操作名称。
3. **提问沿用原生问答外观。** 将提问内容接到 DSH 的原生提问行和答题组件可消费的数据入口，显示标题、正文、选项说明、等待状态和回答结果。表单提交继续写回原 ACP elicitation，原生工具行承担展示与打开答题面板。历史卡片只读。

**交付验证**。在同一会话界面并排检查原生工具和 ACP 工具，覆盖准备中、运行中、成功、失败、停止、长参数、无结果和迟到结果。对照浅色与深色、键盘展开、复制、轨迹链接及历史回放。另验证提问仍展示原始标题和完整选项，并且能够继续原请求。只有原生样式和 ACP 内容同时通过才移除旧渲染。

## 实施与回归

| 批次 | 主要改动 | 合并条件 |
| --- | --- | --- |
| 1 分段诊断 | `src/composer.ts`、`src/bindings.ts`、`src/acp/client.ts`、`src/acp/errors.ts`、fake ACP | 错误保留阶段和诊断 ID。提交同环境复现证据或明确缺失的现场证据 |
| 2 目录加载 | `src/composer-contract.ts`、`src/composer.ts`、`src/client/composer.ts`、binding 生命周期和后端能力读取 | 新会话两个控件能独立表达状态。达到相应冷／热目标，且无重复会话和权限误报 |
| 3 原生工具 | `src/client/tool-card.ts`、`src/client/index.ts`、`src/tools.ts`，以及所需的 DSH 工具展示接口 | 原生渲染、ACP 标题与内容、问答提交和历史回放全部通过 |

各批执行 `pnpm typecheck`、`pnpm test`、`pnpm build`，Host 路径使用隔离 profile 跑 `pnpm run test:layer3 --home "$(mktemp -d /tmp/dsh-acp-load.XXXXXXXX)"`。真实版本优先 Codex，补 Claude Code 与 Antigravity，记录加载模式、选项数量、功能支持和每阶段耗时。保留上一版目录路径作为版本兼容入口，逐后端放量。暂停、打断发送、审批、附件和原生 DSH 会话列入回归。

### 隔离 Web 接口验收

2026-11-25 使用安装版 DSH 的隔离 Web profile，经 `session/create` 和 `acpComposer/list` 验证模型及权限目录。模拟 ACP 的一次冷读取为 46 ms，共享缓存命中为 3–4 ms，当前连接重新读取为 40 ms。接口验收还确认了模型、权限切换后回读，以及共享缓存只显示模型和权限候选，先前会话的选择和依赖模型的推理档位留在各自会话内。耗时仅覆盖本地接口与模拟后端。

模拟后端的 `session/options` 不可用、回退的 `session/new` 返回 `-32603` 并附带代理警告时，首次加载与重试均返回 `session/new` 阶段、原始错误码和诊断 ID。代理警告没有进入界面所用的错误字段。原截图对应的 Codex App Server 错误仍待从实际 Desktop 会话复现。原生工具行和提问内容已通过组件与宿主回归，Desktop 中的视觉对照仍待验收。

## ACP 回合的上下文边界

DSH 入队的原始用户消息是 ACP 文本和附件的来源。桥接层以 DSH 当前回合和 ACP 流的关联判断工具续步。镜像工具结果用于 DSH 时间线，宿主注入的上下文从 ACP 回合的输入中排除。真实用户打断时先取消当前回合，再按队列规则启动下一次 ACP prompt。

隔离宿主回归模拟 DSH 在同轮第三次相同工具调用之后注入 `repeat-tool-reminder`，并在第一步添加额外上下文。验收要求三次工具均完成、后端收到原始输入、回合正常结束，且日志里没有这两处注入内容。 [宿主回归用例](../test/integration/driver-bundle/index.js)
