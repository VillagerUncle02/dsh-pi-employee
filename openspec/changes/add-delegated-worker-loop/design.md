# Design

## Context

动机与新能力边界见 [proposal.md](proposal.md)，可观察行为合同见各 capability 的 `specs/**/spec.md`。本设计只回答第一版如何实现这些合同。

仓库目前没有生产代码。设计依据来自三份受限原型：真实 PI 1.12.0 原生 TUI 在 Windows ConPTY 中后台运行并可 attach；PI bridge extension 的 idle 注入、`agent_settled` 与脚本化 provider；以及 DSH `0.4.1-alpha.1` 安装包中真实 Cordis/Agent/LlmAdapter 接口上的工具注册、异步 `followup` 和 inbox 行为。原型只证明受限路径，不把它们写成宿主 ABI 保证。

工程决定来自 ADR-0008–0027；其中与本设计直接相关的约束是：TypeScript 6.0.3 strict、Node 24.x、pnpm single monorepo、ESM 编译产物、Vitest 分层测试、ESLint type-aware＋Prettier＋`tsc`、内置 `node:sqlite`、本地 Pino 诊断日志、显式错误结果、按需用户态单例 hub、认证 Windows named pipe、绝不自动回答人类确认。

```text
 DSH host process                         Windows current user
 ┌───────────────────────┐   named pipe   ┌──────────────────────────┐
 │ dsh-pi-employee plugin│◄──────────────►│ PI Hub                   │
 │ pi_delegate + inbound │  NDJSON/auth   │ SQLite + outbox + router │
 │ report -> Agent.followup              │ PTY supervisor + screen  │
 └───────────────────────┘                └───────────┬──────────────┘
                                                      │ ConPTY
 dsh-pi attach / hub CLI ◄── named pipe ──────────────┤
                                                      ▼
                                        real native PI TUI + bridge extension
```

## Goals / Non-Goals

**Goals:**

- 用一条真实、可运行的纵向闭环验证 DSH 异步派工、PI 原生 TUI 后台执行、终端附着与持久报告唤醒。
- 用少量稳定 adapter seam 隔离 DSH alpha、PI extension、Windows PTY 和终端序列化；其他模块只依赖 contracts 与显式结果。
- 让每个失败、等待人工、重复输入与跨进程操作可定位，且默认不泄露 prompt、凭据或原始 PTY。
- 从第一项代码起建立可持续的工程基线，不先把原型脚本原样提升为产品。

**Non-Goals:**

- 不实现 proposal 与 spec 之外的监督工具、skills、history、人工事件、认领／Takeover／unshare、自动回填或面板。
- 不把 hub 做成模型代理、网络服务或 Windows Service；不替用户管理 PI auth、信任决定或项目扩展。
- 不在本 change 设计多 hub 集群、跨机器同步、POSIX PTY、long-term storage compaction 或 hub 崩溃后在途任务续跑。
- 不为未来功能预建空包、抽象层或通用事件总线；只保留被当前合同需要的 seam。

## Decisions

### D1 — 六个可独立构建的包，公共库编译、宿主产物自包含

| 包目录 | 包名 | 职责 | 交付边界 |
|---|---|---|---|
| `packages/contracts` | `@dsh-pi-employee/contracts` | 版本化协议 schema、错误码／类别、领域 ID、结果类型 | 库；不读取文件、不写日志 |
| `packages/diagnostics` | `@dsh-pi-employee/diagnostics` | 项目自有 Logger 接口、Pino adapter、关联上下文、白名单／redaction、轮转 sink | 库；各宿主进程内使用 |
| `packages/hub` | `@dsh-pi-employee/hub` | SQLite repository、migration、IPC server、thread/worker/outbox 编排、PTY 与屏幕状态、PiTrustResolver | 库／hub 进程入口 |
| `packages/cli` | `@dsh-pi-employee/cli`，bin `dsh-pi` | hub 启动和停止、`attach`；不承载业务状态机 | Node CLI 产物 |
| `packages/dsh-plugin` | `dsh-pi-employee` | DSH Cordis plugin、`pi_delegate`、真实 DSH session adapter、HubLink | DSH 原生 ESM bundle 与 bundle patch metadata |
| `packages/pi-bridge` | `@dsh-pi-employee/pi-bridge` | PI extension：注册 worker、接收任务、调用官方输入、接收 settle、上报结果 | 单个自包含 ESM extension 入口 |

- 根 `package.json` 为 private，固定 `packageManager: pnpm@12.18.0`，`engines.node` 限 Node 24.x；提交 lockfile。TypeScript 精确固定 `6.0.3`，所有包继承严格 `tsconfig`。
- 公共库由 `tsc -b` 产出 JS 与声明；DSH 插件和 PI extension 由 esbuild 打包为自包含 ESM，外部化 Node 内置模块和宿主明确提供的模块，其余运行时依赖（Zod、诊断库等）入包。Hub／CLI 通过 workspace 链接运行已编译 JS，不依赖 loader。
- 运行时校验用 Zod schema 作为单一来源并导出推断类型；共享协议不把 DSH 或 PI 的类型声明作为编译依赖。宿主 API 用窄的结构化 adapter 类型和运行时 capability probe，loader／打包形态在真实宿主 smoke test 中确认。
- 根脚本分开 `typecheck`、`lint`、`format`、`format:check`、`test`、`test:e2e`、`build`；CI 顺序可独立定位失败。

### D2 — 真实 DSH session adapter 与持久 HubLink

**取得发起者。** `pi_delegate` 通过 `ctx.tools.register(defineTool(...))` 注册，`execute(args, exec)` 从 `exec.agent` 取得实际调用 Agent，使用 `exec.agent.id`（安装版中等于共享 session/agent id）作为 `dsh_session_id`。缺少 Agent 时返回显式失败，不创建孤儿 thread。所有 Cordis/Agent API 访问集中在 `packages/dsh-plugin/src/dsh-host-adapter` 后，业务逻辑不直接依赖内部字段路径。

**插件生命周期。** 插件加载时创建单例 HubLink，先尝试连接当前用户的 hub；不存在则按 D3 的按需启动流程启动一次再连接。HubLink 是持久 multiplexed connection，断线后只重连通知通道并重新宣告当前 live session；它不自动重放已派工的 `pi_delegate`。工具调用走同一连接的 request/response，报告走 hub 主动下发的 delivery。

**live session 集、首次/晚加载恢复与全量快照。** 不捕获并永久持有第一次调用的 Agent 对象，不使用 `inject` 或 `wake` 制造新通知。适配器使用 `ctx.agents.list()`、`ctx.agents.get(dshSessionId)` 与公开 `agent/created` 生命周期通知：

1. 连接、重连、插件初次加载或扩展重载时，主动枚举 `ctx.agents.list()` 的每个已 live Agent，先执行下面的恢复检查，再发送包含当前全部 id 的 `session.available{dshSessionIds:[...]}`。不能只依赖未来 `agent/created`，因为 Agent 可能在插件加载或重连之前已经存在。
2. 之后每观察到 `agent/created`（含 resume 的新 Agent），先执行该 Agent 的恢复检查，再重新发送 `ctx.agents.list()` 的完整 id 集。每条 `session.available` 都是全量快照，原子替换该连接之前的 live 集；重复 id 压成集合，空集合清空该连接的 live 集，hub 不认识的 id 仅作为“该连接宣告存在”保存而无其他副作用。Agent 被 dispose 后从插件内存移除；下一次全量快照排除它，若 hub 尚未收到新快照而发送了报告，则按下面的 notDelivered 分支移除。
3. **已入队报告的恢复检查**只读 `agent.inbox.nextTurn`／`nextStep` 中 `source.kind=dsh-pi-report` 的已有消息：若 Agent 空闲且存在此类 pending，调用公开 `agent.wake()` 一次来驱动 DSH 自己恢复的队列；不调用 `followup`／`inject`、不插入新消息；忙碌时不调用 `wake`，由 DSH 正常调度消耗既有 nextTurn。该检查不依赖 hub 是否仍把报告视为 pending，因此覆盖“hub 已记 delivered、DSH 却在消费前重启”和“插件晚于 live Agent 加载”两个窗口。
4. Hub 只把报告推给其绑定的 `dsh_session_id`，且该 id 必须在当前连接宣告的全量 live 集中。实际处理 `report.deliver` 时先按 raw log 分支判定，不先以 liveness 提前返回；原始日志判重与恢复优先级如下。

**投递形状。** 报告首次进入 DSH 时作为一条真实 user message 经 `agent.followup(message)` 进入 `nextTurn`；从不使用 `steer`、`inject` 或 `wake` 冒充新报告，`wake` 只在恢复分支驱动已存在的插件 pending。`message.id` 使用 hub 持久化的 `deliveryMessageId`，重投不变；`source.kind` 为通过 DSH `MessageSourceMap` 声明扩展的 `dsh-pi-report`；`content` 是固定简短 header（`thread_id`、`report_id`、`interval_id`、`status`、非完成终态的 `diagnostic_code`／`diagnostic_summary`、截断提示）和报告正文的文本 block，不包含隐藏 system 指令。

**raw-log-first 的持久确认与去重。** 插件仅使用 Cordis 注入的公开 `ctx.sessionQuery`／`ctx.sessions`／`ctx.agents` 服务。对每条 `report.deliver`，先用 `ctx.sessionQuery.readSession(dshSessionId)` 读取原始 events（live 优先，冷 session 只读 persistence、不恢复 Agent），按 `deliveryMessageId` 与 `source.kind=dsh-pi-report` 检查 `agent/inbox/spliced.inserted[].id`（入队）与 `user/message.data.id`（已进入 step 消费）；该 append-only 原始记录跨插件／DSH 重启与 compaction 保留。不得读 `deriveMessages()` 当前 surface 或外部 `session.v4.jsonl.zstd` 路径。raw log 读取异常或结果不确定时既不 ack 也不 notDelivered，保持 pending 等 hub 重投。确定分支后的唯一动作表：

| raw log 证据 | 原 Agent 状态 | 唯一动作 |
|---|---|---|
| 已有 `user/message` 消费记录 | live | 先 `await ctx.sessions.flush(agent.session)===true` 证实持久（内存快照可能未落盘），再 ack；flush 非 true／抛错不 ack。永不再 followup 或 wake。 |
| 已有 `user/message` 消费记录 | 无 live Agent | 冷持久 log 已证明消费历史，直接补 ack；不因 liveness 改回 notDelivered，不再 followup 或 wake，也不要求重开 session。 |
| 仅 `inserted` pending | 无 live Agent | 无法确认新内存事件或调用 wake，回携带同三 ID 的 `report.notDelivered{reason:"TARGET_NOT_LIVE"}`，不 ack，hub 保持 pending 等重开。 |
| 仅 `inserted` pending | live、inbox 仍含该 id 且 Agent 空闲 | 先确保 `flush===true`；调用公开 `agent.wake()` 一次恢复既有插件 pending 后 ack，不 followup、不插入消息。 |
| 仅 `inserted` pending | live、inbox 仍含该 id 且 Agent 忙碌 | 先确保 `flush===true`；不调用 wake（不抢占），立即 ack，由 DSH 当前运行结束后的正常 nextTurn 调度消费一次。 |
| 仅 `inserted`，但 inbox 两队列已无该 id 且无 `user/message` | live | 先确保 `flush===true`；消息在持久入队后被 DSH／用户移除。仍 ack 一次（ack 曾持久入队的历史事实），写安全诊断 `report.pending_removed_after_accept`，不 wake、不重新 followup／插入、不再报告新终态。 |
| 无记录 | 无 live Agent | 回同三 ID 的 `report.notDelivered{reason:"TARGET_NOT_LIVE"}`，不 ack，保留 pending。 |
| 无记录 | live | 同一 session＋delivery id 串行队列内再次查 raw log；仍无记录时构造固定 message，调用 `agent.followup(message)`，随后 `await ctx.sessions.flush(agent.session)`，只有 flush 返回 `true` 才 ack。followup／flush 抛错或 false 不 ack 也不 notDelivered，交 hub 超时重投；若异常前已 append，下次重投由 inserted 分支补确认，不解析 `Error.message` 分类。 |

相同 session＋deliveryMessageId 的并发重投必须由插件串行处理，多个 attempt 不得产生第二份消息或第二次唤醒。ack 的语义是 DSH 已持久接受并入队，不代表模型已经处理；入队后的正常调度由 DSH inbox 负责，插件仅对 inbox 中确实存在的 `dsh-pi-report` pending 使用公开 `wake` 恢复队列。hub 收到合法 ack 后才可将 outbox 标 delivered。

**为何不做自动恢复原 session。** DSH session 由用户在前端重新打开；插件可以对已经 live 且 inbox 真正含插件报告的原 Agent 调用公开 `wake`，但不调用内部 session controller 越权恢复会话，也不对不存在／已消费的消息伪造唤醒。真实重启后的队列恢复与一次性消费属于首个 change 的强制 contract test；如果公开 `sessionQuery`／`flush`／`wake` 路径无法达成，必须停下调整方案，不能用 `inject` 或新建 DSH session 冒充。

**可测试性接缝（S1 分层）。** `packages/dsh-plugin/src/dsh-host-adapter` 导出不依赖 Cordis 运行时的报告协调器工厂 `createDshReportDelivery(ports)`，返回对象含 `deliver(reportDeliverFrame)`、`syncLiveAgents()`（初次加载／重载／连接／重连由插件调用：枚举所有 live Agent、执行同一只读检查并发送当前全量 `session.available`）与 `onAgentCreated(agent)`（注册宿主 Agent 创建／resume 事件：检查新 Agent 并发送含它的全量快照）；`dispose()` 供卸载清 pending／监听。`ports` 是显式且唯一外部依赖：`readSession(id)`、`flush(session)`、`agents.list()`／`agents.get(id)`、`isAgentIdle(agent)`（仅由公开 Agent 状态推导，不读私有）、`readInbox(agent)`（返回公开 `inbox.nextTurn`／`nextStep` 的只读快照）、`followup(agent,message)`、`wake(agent)`、`send(frame)`（仅允许类型化的 `report.ack{attemptId,reportId,deliveryMessageId}`／`report.notDelivered{同三 ID,reason:TARGET_NOT_LIVE}`／`session.available{dshSessionIds}`，由真实连接适配器发帧、fake 记录动作）及 `diagnostic(event,allowlistedFields)`（只接受预定义事件与白名单字段，不记录正文／token）。生产插件只把真实 `ctx`／公开 Agent 与连接包装成这些 ports；unit／contract 用 fake ports 精确制造 readSession 抛错／返回不确定、flush 返回 false／抛错／未决、inbox pending 存在／移除、idle／busy、并发重投与全部生命周期触发，并断言 send 的精确帧与 diagnostic，不向生产代码加环境开关或后门。真实 DSH integration／E2E 用真实 ports，只构造宿主公开 API 可产生的状态（慢脚本模型卡住 turn、杀进程再恢复、真实消费与 compaction、公开 dispose、宿主正式加载／重载扩展等）并验证同一合同；两层共用同一 factory 实现，fake 层不得替代真实宿主验收。

### D3 — Hub 是按需单例，状态目录显式且可隔离

- 默认 home 为 `%LOCALAPPDATA%\dsh-pi-employee`；所有组件接受绝对路径环境变量 `DSH_PI_EMPLOYEE_HOME` 覆盖，测试必须指向临时目录。其下固定 `state/hub.sqlite3`、`logs/`、`run/hub.json`。不读取或改写 PI auth、不写入 PI／DSH profile、不读取或修改用户 git 配置；除 D6 Trust 预检对 PI agent dir 中 `defaultProjectTrust`／`trust.json` 的只读策略外不访问真实用户 PI 配置。
- Hub 入口由 `@dsh-pi-employee/cli` 的隐藏内部子命令或独立 bin 启动。插件通过 `process.execPath` 启动已构建 hub JS，`detached: true`、`windowsHide: true`、stdio 不继承 DSH TUI，子进程 unref；CLI 用相同入口启动并等待 `run/hub.json` 与健康握手就绪。
- 单例通过该用户确定性的 pipe 名上的独占监听取得；同一时刻第二个 hub bind 失败后连接首个实例，不产生第二写入者。`run/hub.json` 只含协议版本、pipe 名、短期本地 token、hub 实例 id 与 pid；token 为随机 32 bytes，不写日志、不进错误摘要。
- **Windows 安全边界。** runtime 文件与 named pipe 不依赖父目录继承或 Node 默认 DACL：本机探测显示临时目录文件的继承 ACE 含额外主体，Node `net.createServer` 的默认 pipe DACL 给 `Everyone`／`Anonymous` read。实现必须通过窄的 Windows security／transport adapter（首选以 `koffi@3.6.0` 从 TypeScript 调用 Win32 API，最终版本在 3.3 验证）显式设置 protected DACL，只允许当前用户 SID、SYSTEM 与 Built-in Administrators，并给 named pipe 设置 `PIPE_REJECT_REMOTE_CLIENTS`；named pipe 必须由 `CreateNamedPipeW` 等 API 在创建时使用该安全描述符，不能先以宽 DACL 监听再补救。runtime 文件使用显式 ACL 原子创建，临时文件名不会先暴露给其他用户。若该 binding 不能同时在 Node 24 与 DSH Electron-as-Node 下工作，停止并报告后调整方案，不静默退回 `net.createServer`。token 认证仍为必需的第二层。
- 正常启动写 runtime 文件；退出删除它。客户端发现残留文件时尝试真实连接，不凭文件存在判断健康。**显式停止：** `dsh-pi hub stop` 先把 gate 置 stopping 拒绝新派工，再检查是否存在非终态 DSH interval（`queued`／`running`／`waiting_human`）；若有则返回 `HUB_BUSY` 并恢复 gate，所有 worker／PTY／SQLite／runtime 文件不动。若没有非终态 DSH interval，则逐个终止并回收所有仍存活的空闲 PI worker 及其 PTY（含仅在做纯人类输入的线程，关闭 attach 客户端），把 worker 标 retired，不重生已完成任务的报告，最后删除 runtime 文件并成功退出。该动作是 D7 所称独立于 attach 的显式停止，不留给用户手工杀进程。空闲 TTL、崩溃后自动接管与在途 worker 续跑不在本 change；意外崩溃后的在途任务只按 D5 收束为 `interrupted` 报告并从 outbox 投递，不恢复 worker。
- Hub 仅持有进程生命周期与 SQLite 写入权；每个 worker 是单独子进程。它不调用模型、不持久化 provider key。

### D4 — IPC 是版本化 NDJSON over authenticated named pipe

- 所有消息是单行 UTF-8 JSON 对象，最大 1 MiB；超过上限、非法 JSON、缺字段或未知协议版本立即返回 `PROTOCOL_ERROR`／`PROTOCOL_VERSION_MISMATCH`，必要时关闭连接。Hub 使用共享 Zod discriminated union 解析每条消息。
- 首帧必须为 `hello`：`{protocolVersion: 1, token, clientKind: "dsh-plugin"|"pi-bridge"|"attach"|"cli", clientInstanceId, ...}`。认证失败或版本不符时只允许收到不带敏感信息的 error，然后断开。
- 连接按用途分为 DSH control、worker bridge、attach stream；同一连接内用 `requestId` 关联请求／响应，事件使用单向 notification。正式 named pipe 由 D3 的显式 DACL Win32 transport 创建、拒绝 remote 客户端并叠加本地 token 认证；无 TCP/HTTP fallback。
- 主要消息族：

| 方向 | 消息 | 关键载荷 |
|---|---|---|
| DSH→hub | `delegate.request` | `messageId`（DSH 插件在首次发送前为每次工具调用生成的幂等键）, `requestId`（仅本次传输关联）, `correlationId`, `dshSessionId`, `workdir`, `content`, optional `description` |
| hub→DSH | `delegate.result` | accepted `{threadId,messageId,status:"accepted"}` 或显式 failure（已解析请求时回声同一 `messageId`） |
| hub→DSH | `report.deliver` | `attemptId`（每次发送随机 UUID）, `reportId`, `deliveryMessageId`, `dshSessionId`, `threadId`, `intervalId`, `status`（`completed`／`incomplete`／`failed`／`aborted`／`interrupted`）, bounded `text`, `truncated`, `diagnostic?{code,summary}`（非 completed 必填，completed 可省） |
| DSH→hub | `report.ack` | `attemptId`, `reportId`, `deliveryMessageId`；只有插件在 `flush` 成功或冷持久消费证据后发出的匹配 ack 使 outbox 记为 delivered；重复／迟到 ack 幂等，不复活已 delivered 报告 |
| DSH→hub | `report.notDelivered` | `attemptId`, `reportId`, `deliveryMessageId`, `reason:"TARGET_NOT_LIVE"`；只表示本次尝试未投且未 ack，使 hub 清除匹配 in-flight 并把该 session 从当前连接 live 集移除，报告保持 pending，等下一次 `session.available` 或重连才再送 |
| DSH→hub | `session.available` | 全量快照 `{dshSessionIds:string[]}`；原子替换该认证连接之前的 live 集，重复 id 去重、空集合清空、未知 id 无其他副作用；全量快照未包含的目标、连接断开或匹配 `notDelivered` 均从 hub 侧移除目标，快照替换本身无其他业务副作用 |
| bridge→hub | `worker.register` | `threadId`, `workerInstanceId`, `workerToken`, `piSessionId`, `cwd` |
| hub→bridge | `worker.task` | `intervalId`, `messageId`, `correlationId`, `content`（只文本） |
| bridge→hub | `worker.taskAccepted` / `worker.taskDeferred` | `intervalId`, `messageId`, `workerInstanceId`；accepted 只表示已观察到与本次注入因果对应、PI 官方 `before_agent_start{messageType:"user"}` 真正开始（不是 `sendUserMessage` 的同步 void 返回），deferred 只用于 `worker-busy` 且保证未注入，不得与 accepted 同发 |
| bridge→hub | `worker.idle` | `workerInstanceId`；纯人类 interval（或无需 outcome 的本地忙碌周期）结束后上报，不带文本或 DSH 报告 |
| bridge→hub | `worker.humanAttention` | `workerInstanceId`, `threadId`, `intervalId?`, `state:"waiting"|"resolved"`, `kind:"confirm"|"select"|"input"|"editor"|"custom"`；来自 PI `ui_prompt_start`／`ui_prompt_end`，只是非终态通知，不含 title／答案 |
| bridge→hub | `worker.outcome` | `intervalId`, `messageId`, `workerInstanceId`, `correlationId`, 终态、有界捕获文本与 `captureTruncated`、`diagnostic?{code,summary}`（非 completed 必填）；只用于 hub 分配的 DSH interval，同一 interval 只接受一次 |
| attach↔hub | `attach.open`, `attach.opened`, `terminal.snapshot`, `terminal.output`, `terminal.input`, `terminal.resize`, `terminal.resized`, `controller.takeover`, `attach.roleChanged`, `attach.closed` | 见 D7；`terminal.resized` 为 hub→所有 attach 的 `{rows, cols, seq}` 有序控制事件 |

**路由归属。** `HubRouter`（3.4）统一负责连接角色认证后的带类型 route 注册、共享 Zod 解析、成功／失败信封、未知异常的 `INTERNAL` 映射与连接关闭回调；任何业务模块不自行解帧或重复鉴权。3.4 自有 health、delegate 基础请求；3.7 的 OutboxDeliveryScheduler 向同一 router 注册 `session.available`／`report.ack`／`report.notDelivered`（及内部连接 close 回调），独占每连接 live 集、in-flight、attemptId 与定时器；报告仓库事务 commit 后通过 `createHub` 注入的进程内回调 `onReportCommitted(reportId)` 通知 scheduler，scheduler 再决定是否立即发送。4.4 的 WorkerManager 向同一 router 注册 `worker.register`／`worker.taskAccepted`／`worker.taskDeferred`／`worker.idle`／`worker.humanAttention`／`worker.outcome`（校验 bridge 角色与 workerToken）；7.1 的 AttachBroker 注册 `attach.*`（校验已认证 attach 连接与 Controller 角色）。worker→hub 的任务／报告持久变化由各 handler 调 repository/service 完成后再触发 scheduler 或回包。

- 所有成功／失败响应与任务终态分离；原始 Error stack 不进帧。Hub 接受 DSH 插件提供的 `messageId` 作为派工幂等键；`requestId` 只关联单次传输，断线重送同一派工复用 `messageId` 而可换 `requestId`；`correlationId` 贯穿原始派工及该次任务的 interval、报告与诊断，不拿任何 correlation 当主键。每个 DSH 任务 interval 使用同一 correlation 贯穿 task、accepted／deferred、outcome、report；bridge 与 attach 日志沿用。message/report/thread/interval 使用各自稳定 ID。`worker.outcome.capturedText` 是可选最终文本前缀，按 Unicode 标量边界截断到最多 64 KiB 原始 UTF-8 字节；即使都是需转义的控制字符，JSON 最坏 6 倍膨胀后仍小于 1 MiB 帧上限，`captureTruncated` 标明原文是否超过捕获上限。`diagnostic` 只允许 `contracts` 中固定 code 与模板 summary，不能携带原始 `errorMessage` 或 PTY 文本。

### D5 — SQLite 是唯一持久状态，事务边界短而明确

使用 `node:sqlite` 的单个 `DatabaseSync` 只存在于 hub。连接启动时设置 `foreign_keys=ON`、`journal_mode=WAL`、`synchronous=FULL`、`busy_timeout=5000`；每次 schema migration 在自己的事务内，版本记录在 `schema_migrations`。迁移是代码包内只向前编号 SQL，不在运行时读仓库外部任意脚本。

首个 migration 建立以下最小概念表（字段细节在 migration 中固定）：

- `threads`：`thread_id` 主键、`dsh_session_id`、建立后补齐的 `pi_session_id`、`cwd`、`ownership = hub-managed`、生命周期状态、创建／更新时间。thread 创建后永不因 worker 退出而换身份。
- `messages`：DSH 插件在首次发送前为每次调用生成的 `message_id` 主键（hub 不重新生成）、`thread_id` 外键、`correlation_id`、`kind = text`、`content`、可选 `description`、`dispatch_state = queued|offered|injected|closed`、接受时间；唯一主键即重投去重依据。Hub 在发出 `worker.task` 前事务改为 `offered`，只在收到匹配且 worker instance 有效的 `taskAccepted`（已观察到对应 PI user run 真正开始）后改 `injected`，收到最终 outcome／注入失败／收束后改 `closed`；只有显式 `taskDeferred`（保证未注入）可退回 `queued`，其余 `offered`／`injected` 永不重发。
- `interval_runs`：hub 为每个已接受 DSH 任务分配唯一 `interval_id` 主键、所属 `thread_id`、唯一 `message_id`、`correlation_id`、状态 `queued|running|waiting_human|completed|incomplete|failed|aborted|interrupted`、创建／开始注入／终态时间与可选 `attention_kind`。只有匹配 `taskAccepted` 确认注入并开始 run 时，`queued→running` 才发生；`taskAccepted` 在已 injected／running 时幂等，若 interval 已终态或 message 已 closed 则迟到的 accepted 被忽略并记安全诊断，绝不把终态改回 running。`worker.humanAttention` 只允许匹配 `running` 且 message 为 `injected` 的 interval：`waiting` 使其 `running→waiting_human`，`resolved` 使其 `waiting_human→running`；重复同态幂等，`queued`／`offered` 或终态 interval 不受影响而记诊断。第一版只有 hub 分配的 DSH 任务 interval 进入此表；纯人类 interval（含无 intervalId 的 humanAttention）只在 bridge 内存与诊断中存在，不产生 `interval_runs` 或 DSH 报告。
- `reports`：`report_id` 主键、`interval_id` 唯一、`thread_id`、非空 `source_message_id`、`delivery_message_id` 唯一、`correlation_id`、`status`（五个终态枚举之一）、`body`（最多 64 KiB 的捕获前缀）、`truncated`、非 completed 必填的稳定 `diagnostic_code`／白名单模板 `diagnostic_summary`、`created_at`、`delivered_at`。未交付报告即 outbox；不另建会与 reports 不一致的第二真相表。

接受派工的顺序固定为：验证输入、调用方 `messageId`、与 trust → 一个事务写 `threads`、`messages(dispatch_state=queued)` 与 `interval_runs(state=queued)` → commit → 返回带同一 `messageId` 的 accepted → 再异步启动 worker。同一 `messageId` 的后续 `delegate.request`（无论 `requestId` 是否变化）必须返回同一 thread／message／interval 的 accepted 或既有去重结果，不重复插入或启动第二个 worker；同一 `messageId` 携带不同 `dshSessionId`／`workdir`／`content` 属于状态冲突，返回 `DELEGATION_CONFLICT`（category `conflict`、retryable=false）且不改变原任务。任何写入失败不返回 accepted。

Bridge 只在空闲时调用注入，并在满足 D6 归属谓词（已观察自己的 extension input 后出现 user `before_agent_start`、无外部输入介入）后发 `taskAccepted`；hub 收到匹配事件才把 message `offered→injected`、interval `queued→running`。若确认窗口到期仍不满足谓词或外部输入先介入，bridge 对仍为 offered 的 interval 发 `worker.outcome(status=failed, diagnostic=PI_INPUT_FAILED)`；hub 只允许 `running` interval 的正常终态 outcome，以及 `offered` interval 的这一种注入失败 outcome 进入同一事务：写唯一 `reports`（含规定诊断码／摘要）、置 interval 终态、关闭 message。其他从 offered 到达的 outcome 是协议异常不落终态；任意终态后迟到的 accepted、deferred、outcome 均不得改变终态或重开报告。hub 收到匹配 `running` interval 的 `worker.humanAttention(waiting)` 置 `waiting_human`，收到 `resolved` 恢复 `running`，两者均不产生报告或终态时间；处于 `waiting_human` 时不把迟到的 taskAccepted 等当作新运行。commit 后才尝试投递报告。报告正文交付上限默认 32 KiB；hub 持久保存 bridge 捕获的前缀（最多 64 KiB），按 Unicode 标量边界截取 32 KiB 前缀并把 `truncated` 置为“捕获已截断或保存正文超过交付上限”。超过 bridge 捕获上限的完整原文仍完整保存在 PI 自有 session 中，不进入 hub 或诊断日志。

启动恢复在监听新连接前执行：一个事务扫描所有没有终态报告且状态为 `queued`／`running`／`waiting_human` 的 `interval_runs`，将 interval 置 `interrupted`、message 置 `closed`，各插入唯一 `reports(status=interrupted, code=HUB_INTERRUPTED, summary=固定模板, body=空)` 进入 outbox；已经终态的 interval／report 不修改。随后 repository 重新读取未交付 reports 与线程状态，由正常投递路径在 DSH 可用时唤醒一次。第一版不自动继续在途 worker、不重启子进程或重放任务，也不承诺 hub 崩溃后旧子进程立即停止；恢复报告只陈述控制面失去该任务终态，不把结果写成成功。没有旧生产数据需要迁移；回滚只删除隔离测试 home 或本地构建产物。

**Outbox 投递状态机。** `reports.delivered_at` 是唯一交付真相；`delivered_at IS NULL` 即 pending。Hub 仅在对应 DSH 插件连接已认证、该连接宣告目标 `dshSessionId` live，且此报告在当前连接没有 in-flight attempt 时发送 `report.deliver`，每次生成新的随机 UUID `attemptId`，稳定 `reportId`／`deliveryMessageId` 不变。触发发送的时机只有：报告事务 commit 后发现目标 live；收到 `session.available`（连接/重连或新 Agent 创建）发现 pending 且无 in-flight；ack 超时后的退避重试。默认 `reportAckTimeoutMs=10000`，超时后清除 in-flight 并按 `250ms` 起指数退避、上限 `30000ms` 在同一 live 连接上重发新 `attemptId`；交付后停止计时，报告只要 pending 就无最大尝试次数。每次 `session.available` 按 D4 全量替换该连接 live 集，不保留旧快照里已被排除的目标：仍在 in-flight 的其他目标不受影响，被替换移除目标的 pending 只等待其重新被宣告而不立即新发。同一目标的已有 in-flight 不因重复 `session.available` 被绕过或重复发送；连接断开清除该连接所有 in-flight，重连后以新 attempt 立即重送仍在完整快照内的目标 pending。Hub 重启后内存 in-flight 清空，按持久 pending 在插件重新宣告可用后重送。**组合接缝。** `packages/hub` 导出公开工厂 `createHub({home, clock, timers, config})`；CLI 与 DSH 插件按需启动走同一已构建 hub 入口，由 composition root 用统一 `parseHubConfig(env)` 一次性解析四个公开配置（D5 三个 report 超时及 D6 的 `DSH_PI_WORKER_REGISTER_TIMEOUT_MS`）并创建系统 `Clock`／timers。OutboxDeliveryScheduler 与 WorkerManager 共用同一注入实例（因此 6.4 的进程内 fake clock 测试直接构造 `createHub`；生产进程可经公开环境变量使用短真实超时）；业务 handler 只接依赖不自行读 env。超时、退避与当前时间由 scheduler 注入的 `Clock`／定时器接口驱动：生产 composition root 使用系统 clock，并允许公开配置环境变量 `DSH_PI_REPORT_ACK_TIMEOUT_MS`／`DSH_PI_REPORT_RETRY_BASE_MS`／`DSH_PI_REPORT_RETRY_MAX_MS`（ack timeout 取 1–300000ms、retry base 取 1–60000ms、retry max 取 1–3600000ms 且不小于 base；非整数、越界或 max<base 均启动失败）覆盖默认值；进程内测试可构造真实 hub 依赖时注入 fake clock，真实进程 E2E 可通过这些公开配置使用短超时。它们是生产定时策略，不是仅测试可用的后门。

插件只在 D2 的持久确认路径发 `report.ack`。Hub 仅接受当前认证连接已为该报告签发过的 `attemptId` 且 `reportId`／`deliveryMessageId` 匹配的 ack，在一个事务中把 `delivered_at` 从 `NULL` 设为当前时间并清除 in-flight，commit 后才停止重试。当前或更早 attempt 的合法 ack 都可确认成功；已 delivered 后的重复 ack 忽略为成功，无状态变化；未知或错配 ack 拒绝且不标记 delivered。插件不能找到 live Agent 时对本次 attempt 回 `report.notDelivered{reason:"TARGET_NOT_LIVE"}`：只有匹配当前 in-flight attempt 才清除它，把该 session 从该连接 live 集移除，`delivered_at` 保持 `NULL` 且不进入定时重试；下一次 `session.available` 或重连重发。迟到的 notDelivered、错配 attempt 一律忽略，不清除更新尝试也不标记 delivered。超时只触发幂等重投，所以 DSH 在线但 ack 丢失仍可收敛；插件侧同 session＋delivery id 串行使多个 attempt 不会产生第二份记录。

### D6 — Worker 是 hub 拥有的原生 PTY 子进程，bridge 通过 env 令牌登记

- 每个已接受新 thread 由 hub 分配 `workerInstanceId` 与每 worker 随机 `workerToken`，由 hub 在 spawn 时显式设置且覆盖继承值的子进程 env 如下；任一项缺失或格式无效时 bridge 立即保持 inert，不连接 hub、不写日志或任何文件，正常原生 PI 仍可运行。完整契约为：`DSH_PI_EMPLOYEE_HOME`（resolved 绝对 hub home）、`DSH_PI_HUB_PIPE`（本实例确切 pipe 路径）、`DSH_PI_HUB_TOKEN`（runtime 本地认证 token）、`DSH_PI_HUB_PROTOCOL_VERSION`（精确 `"1"`）、`DSH_PI_THREAD_ID`、`DSH_PI_WORKER_INSTANCE_ID`、`DSH_PI_WORKER_TOKEN`（每 worker 随机秘密）。bridge 只从这七项读取连接与身份，不额外读取 run/hub.json 或用户其他配置；hubToken 与 workerToken 不写日志、不进错误摘要、不以 SQLite 明文字段持久化，连接只发往显式环境指定的当前用户 pipe。worker 进程是按需替换的 incarnation，持久身份只有 thread。
- Hub 启动真实 PI CLI 的交互式原生 TUI：cwd 固定为请求 workdir，env 继承用户运行环境并设置 `TERM=xterm-256color`、`COLORTERM=truecolor` 与 hub 连接信息；命令行显式加 `--extension <built pi-bridge entry>`，不加 `--mode rpc`、不关掉用户正常扩展／技能／会话持久化。PI 可执行路径由可配置 resolver 解析（默认用户 PATH 中的 `pi`，测试通过配置指向同一安装版），不接受 DSH 模型给出的任意可执行文件。
- PTY 适配器先固定原型验证的 `@homebridge/node-pty-prebuilt-multiarch@0.15.0`；不得依赖其报告的 `child.pid` 判活，使用 handle 生命周期、`onExit`、输出活动与 hub 关闭事件。PTY 与 Windows 绑定隔离在 `HubPtyHost` 后，未来 POSIX 仅替换该 adapter。
- process 输出按到达顺序作为二进制 chunk 交给 headless terminal mirror（`@xterm/headless@6.0.0`，序列化用与它兼容的官方 serialize addon），同时广播给 attach；无 attach 时仍持续消费，初始虚拟尺寸 120×36。最后一个 Controller 离开后保留其最后尺寸，不自动缩回。
- Hub 写完 accepted 后启动 worker。spawn 成功但 extension 未在 `registerTimeoutMs` 内登记（默认 contracts `DEFAULT_WORKER_REGISTER_TIMEOUT_MS=15000`，可由公开 `DSH_PI_WORKER_REGISTER_TIMEOUT_MS` 覆盖，允许整数 1000–120000ms；非法值由 hub 启动配置解析拒绝），或 PTY exit/timeout/bridge 连接中断 → 终止并回收该 worker 拥有的进程，把当前未终态 DSH interval 收束为 `failed` 报告（如 `PI_START_FAILED`／`BRIDGE_DISCONNECTED`），不把状态留成 running，不自动重启；该 worker instance 标记 retired，任何重连或重新登记都不能让它再次领取任务。
- Bridge 在 `session_start` 用 `ctx.sessionManager.getSessionId()` 取得 PI 自己的 session id，带 env 凭据向 hub `worker.register`；hub 核对 thread、workerInstanceId 与 token 后补记 `pi_session_id`。派发状态以 hub SQLite 为唯一权威：worker 空闲且 message 为 `queued` 时 hub 先持久置 `offered` 再发送携带 `intervalId` 的 `worker.task`。若 bridge 正处于人类输入导致的忙碌周期，它 MUST NOT 调用输入管线，只回 `worker.taskDeferred(reason="worker-busy")`，hub 将该 message 退回 `queued` 并等待 `worker.idle` 后再提供。

  **可观察的注入确认。** PI 1.12.0 的 `pi.sendUserMessage(content)` 返回 `void`，内部异步 prompt 失败只进入 runner error，直到整轮结束才完成；同步返回绝不能当作已注入或 accepted。每个 bridge 实例在 `session_start` 后、调用注入前只注册一次官方 `input` 与 `before_agent_start` handlers，保持到 `session_shutdown`／reload／断连；`pendingInjection` 是单条 per-task 记录，超时、tainted、终态或 shutdown 时清空，无 pending 时忽略 `before_agent_start`，连续注入不重复注册。Bridge 在真实 idle 时设置本地 `pendingInjection{intervalId,messageId,correlationId,submittedContent,ownInputSeen:false,tainted:false}`，同步调用 `pi.sendUserMessage(content)`（纯文本、不展开 skill/template、不传 deliverAs）。

  **归属谓词。** 仅 `before_agent_start` 没有 source 字段，所以来源从公开 `input` 观察：在 pending 未决期间，bridge 自己的 `input` handler 只读不改，若 `event.source==="extension"` 且尚未见到自己的输入，则记录 `ownInputSeen=true` 与当时的 `event.text`；若见到 `event.source==="interactive"|"rpc"`，立即置 `tainted=true`。只有 `pending.ownInputSeen===true && pending.tainted===false` 且随后观察到 `before_agent_start.messageType==="user"`，才认定该 user run 由本次注入开启；在该事件处理器返回前经同一连接发送 `worker.taskAccepted{intervalId,messageId,workerInstanceId}`，再把本地状态转为活跃 DSH interval。PI 的 input handlers 按加载顺序可合法 transform 文本，因此不以 `event.prompt` 必须逐字等于 `submittedContent` 作为归属条件；对应关系来自同一 input 管线这次 extension 输入的因果顺序。若 before_agent_start 前没有 ownInputSeen，它不是本任务，忽略。外部 interactive／rpc 输入在未决期间出现时立即 tainted，bridge 为仍为 offered 的 interval 发一次失败 outcome，绝不把之后的人的 run 归为 DSH 任务。

  **确认窗口与失败。** 窗口从调用 `sendUserMessage` 的时刻计，默认 `5000ms`（contracts 常量；真实 PI 的 preflight/transform 测试可注入 clock 验证边界）。到期时 pending 仍未确认：不论 PI 当前是否 idle（即使仍处 preflight／compaction 或等待较早的 handler），bridge 都立即按硬预算结算，包含 input 被其他 extension 返回 handled 而在桥自己观察之前或之后被拦截的情况，对 offered interval 发唯一 `worker.outcome(status="failed",diagnostic=PI_INPUT_FAILED)`，清 pending，之后任何迟到／不相关 `before_agent_start` 都不再发 accepted 或为该 interval 产生第二 outcome。只有谓词成立才 accepted；不因 `ctx.isIdle()` 在 preflight 期间为 true 就声称已证明 run 不存在，该硬窗口是明确的未确认注入失败策略，真实 PI 的慢 preflight／扩展顺序边界由任务 5.2 记录为 stop condition。对 `pi.sendUserMessage` 的防御性同步 catch 只防 stale context 等编程错误，也映射为同一失败路径；正常 PI 1.12 的拦截不通过同步 throw 暴露，测试夹具不伪造该路径。Hub 的 offered fallback timeout 默认 `10000ms` 是独立的传输层兜底，不是第二个确认窗口；它严格晚于 bridge 的 `5000ms` 硬窗口 5000ms，bridge 正常时在硬窗口内必发出 taskAccepted（成功立即）、taskDeferred（忙碌未调用输入）或 failed outcome（窗口到期未确认）之一，hub 收到这三类之一即停止 fallback 计时。只有 bridge 连 deferred／任何 outcome 都未发出且 fallback 到期（例如卡死或帧未送达，连接尚在）时才同样收束为 `PI_INPUT_FAILED` 并 retired，在 fallback 到期前到达的 bridge taskAccepted／taskDeferred／failed outcome 正常处理并停表；到期后到达的迟到帧一律忽略。若真实 PI 事件无法按上述谓词归属或正常 preflight 在窗口内不能被可靠区分，停下调整协议，不退回“调用返回即成功”。

  **运行时失败与重放防护。** 其他注入失败只有上述可观察通道；一旦 accepted，后续模型／运行时错误走正常 outcome。对于 `offered`／`injected` 后出现的超时、断链、`/reload` 或重新登记，hub 一律收束为失败并 retired，不重新发送旧 message；bridge 的内存 seen-message-id 集合仅是同一活连接上的重复帧防护，不承担跨 reload 幂等。
- Bridge 维护本地 interval：只有观察到对应 `before_agent_start` 并在发送 `taskAccepted` 后才开启绑定 `intervalId`／correlation 的活跃 DSH interval；真实 user 输入在无 DSH interval 时只开启人类 interval。两者都以 PI 官方 `agent_settled{aborted:boolean}` 为最终空闲边界（该事件没有 `idle` 字段）；DSH interval 活跃期间的人输入属于同一 DSH interval。

  **结果分类以真实字段为准。** Bridge 从 PI 公开 `message_end`（assistant 消息）记录每次最终 assistant `message.stopReason`，其类型值为 `pending|stop|length|toolUse|error|aborted|deferred`；从 `agent_settled` 取 `aborted`，并用 `turn_end`／`message_end` 更新最后 assistant 消息。不得使用不存在的 `stopReason:"completed"`，也不把中间的 `agent_end` 当最终空闲。对包含自动重试／compaction／工具轮的完整 interval，以 `agent_settled` 时最后一条 assistant 的 stopReason 与 `aborted` 分类：① 最终 `stopReason==="error"` 或 PTY／桥接故障 → `failed`（模型运行时错误用 `PI_RUNTIME_FAILED`，连接／进程故障按 `BRIDGE_DISCONNECTED` 等）；② 无 runtime error 且 `agent_settled.aborted===true`（或最终 `stopReason==="aborted"`）→ `aborted`／`PI_ABORTED`；③ `aborted===false`、最终 `stopReason==="stop"` 且存在最后非空 assistant 文本 → `completed`，可省略 diagnostic；④ 其余无 error／abort 的 settled：若最终 `stopReason==="stop"` 但没有 assistant 文本（或根本没有 assistant 消息）→ `incomplete`／`PI_NO_FINAL_TEXT`；若最终 `stopReason` 是 `length`／`toolUse`／`pending`／`deferred` 等其他值（不论是否有部分文本）→ `incomplete`／`PI_INCOMPLETE_STOP`，可有界携带已有文本但不声称正常完成。Bridge 只捕获该 DSH interval 的最后非空 assistant 文本到 64 KiB 硬上限，记录 `captureTruncated`，不缓存或上报超出前缀；纯人类 interval 不产生 outcome／最终文本或报告，settled 后只发 `worker.idle`。模型或工具错误原文可能含凭据时绝不跨边界透传，只按固定 code 与白名单模板摘要报告。Hub 校验 thread、worker、message、interval、correlation 与状态后按 D5 原子持久化，先持久化再尝试投递。
- **人类等待观察。** Hub 预检负责启动前 `project_trust` 决策，bridge 在 `session_start` 之前不连接也不承诺上报启动 trust；bridge 仍可对 `project_trust` 返回 undecided 作为 defense-in-depth，绝不替人选择。运行中 bridge 订阅 PI 1.12.0 官方通知型事件 `ui_prompt_start`／`ui_prompt_end`（覆盖 `ctx.ui.select/confirm/input/editor/custom`），只传 `worker.humanAttention` 的 kind 与等待状态，不读取或发送 title、prompt、答案或屏幕。对于已注入且 `running` 的活跃 DSH interval，hub 收到 `waiting` 置 `waiting_human` 并记录 kind，收到 `resolved` 恢复 `running`，均不写报告或终态时间；`queued` 或终态 interval 不因该通知改状态，重复同态幂等，忙碌周期内的失败仍由最终真实 `agent_settled` 收束。没有发出这些官方事件的 opaque 界面不在保证内，bridge 自己第一版不打开交互对话框，也不模拟任何回答或按键。

**Trust 预检。** Hub 内 `PiTrustResolver` 是只读、版本限定的 adapter：按 PI 1.12.0 的 protected-resource 列表检查 cwd／祖先，结合该 PI agent dir 的 settings `defaultProjectTrust` 与 `trust.json` 最近祖先决定。即使解析结果是已保存的 trust／no-trust 或全局 always／never，都按 PI 自身策略启动；只有“资源需要决定且最终落在 ask 且无人预先决定”才在创建 thread 前返回 `HUMAN_ATTENTION_REQUIRED`。Resolver 不认识版本／格式时 fail closed 到需要人处理，不自行写 trust.json、不传 `--approve`。真实 1.12.0 契约测试覆盖 saved allow、saved deny、parent inheritance、bare `.pi`、default ask/always/never。

### D7 — Attach 用有界屏幕快照加增量流，控制权由 hub 单点裁决

**不沿用原型的无界历史回放。** 正式 attach 的初始状态是 hub 的 headless terminal mirror 的当前屏幕。Hub 为 PTY 输出分配单调 `seq` 并依次写入 mirror；attach 打开时 hub 在 mirror 已处理到当前 seq N 后串行化屏幕（文字、颜色、光标／alt-screen 等可见状态），把 snapshot 标为 N，再发送 N 之后的已排队实时 chunk；注册期间新 chunk 先缓冲，snapshot 发出后按序 flush，不能让晚到客户端漏字节或收到重复旧字节。

- **有界发送与背压。** 每个 attach 客户端有独立有序发送队列，上限 2 MiB（含待发 snapshot／tail 与 socket 尚未接受的帧）；socket `write` 返回 false 后停止继续写直到 `drain`。达到上限的慢客户端被 hub 关闭并记有界 backpressure 诊断，不丢弃字节后假装仍在同步；它重连时取得新 snapshot。Hub 的 PTY 消费、mirror 更新与快发送者从不等待慢客户端。PTY 输出先按原始字节切成不超过 256 KiB 的 chunk 再 base64，保证单帧小于 1 MiB；`terminal.snapshot` 只序列化当前可见屏幕，若单帧编码仍超限则明确拒绝该次 attach 而不截断屏幕。
- `terminal.output` 与 `terminal.input` 的原始字节用 base64 放在 JSON 帧中；attach 客户端只把 snapshot／output 写到 stdout，进入 raw mode，退出／错误时恢复终端状态。
- 第一个 attach 在无 Controller 时取得 Controller；已有 Controller 时默认 Observer。`--takeover` 是明确请求，hub 原子把旧 Controller 降级并向双方发 `attach.roleChanged`；旧端之后的 input／resize 一律 `PERMISSION_DENIED` 类显式失败且不写 PTY。
- Controller 输入原样转交 PTY；DSH extension 结构化任务完全绕开 Controller 检查。Controller resize 调 PTY 尺寸并同步更新 mirror 的 rows／cols；hub 在同一 per-client 有序队列中向所有已附着客户端广播 `terminal.resized{rows,cols,seq}`，`seq` 是 mirror 应用新尺寸时的已处理输出序号；由新尺寸下真实 PTY 输出驱动后续重绘，客户端按新尺寸解释其后的 output 与新 snapshot，不把旧尺寸 snapshot 当作新尺寸状态。
- 保留原型验证的 Ctrl+] detach 识别：既识别裸 `0x1d`，也识别外层 ConPTY 把 Ctrl+] 编成 Win32 input mode 的 `CSI 221;27;29;1;8;1_` 类事件，不把该保留键转发给 PI。连接关闭／进程退出即从 hub 客户端表移除并释放 Controller；最后客户端离开不杀 worker。
- 显式 `dsh-pi hub stop` 是独立于 attach 的 worker 生命周期动作，语义按 D3：有非终态 DSH interval 时返回 `HUB_BUSY`；只有空闲活 worker 时由 hub 终止并回收所有 worker／PTY、释放客户端、保留已完成报告不重生，然后退出。不能把关闭窗口当作停止，也不在成功 stop 后遗留 PI 子进程。

### D8 — 诊断日志是本地可观测性层，不决定业务成败

- `diagnostics` 包定义 `DiagnosticLogger` 与 `log(eventCode, safeFields)`；Pino 只在 adapter 内。每个进程实例创建独立文件 `logs/<component>/<instanceId>.jsonl`，自实现可控的同步 rotating sink，不启用 Pino worker-thread transport，不跨进程共享文件。
- 行 envelope 至少含 `time`、`level`、`event`、`component`、`pid`、`instanceId`；可选 `correlationId`、`threadId`、`messageId`、`intervalId`、`reportId`、`code`、`category`、`retryable`、耗时／计数等有界标量。事件名使用稳定点分码（如 `delegation.accepted`、`worker.settled`、`report.delivered`），自由文本仅辅助。
- 日志写入失败只在允许的 stderr 诊断中报告一次，不使派工、报告或 PTY 操作失败；不递归记录 logger 错误正文／环境。
- 默认 `info`，debug 仅由配置 env 或单次 CLI 开关按组件开启；白名单事件调用只允许安全字段。Pino redaction 覆盖常见敏感键作为 defense-in-depth；任何层都不能记录 prompt、content、报告正文、PTY 字节、共享聊天内容、工具输入输出、env 对象或 token。stack 仅对捕获到的意外内部异常写入受限本地日志，边界只返回错误码与摘要。
- 默认 sink 单文件 5 MiB、活动+轮转最多 3 个、清理 7 天前非活动文件、整个诊断根默认 200 MiB 上限；常量有测试覆盖，后续可配置而路径／字段约定不变。启动与低频维护时只清理旧的非活动文件，忽略并发 unlink 的 ENOENT。
- attach 的人类可读错误写到 stderr／退出后的正常屏幕区域，stdout 在 raw TUI 期间只包含终端协议数据；不把日志 append 到 stdout 或 TUI 缓冲区。

### D9 — 显式错误结果与稳定 registries

- `contracts` 导出统一 `Result<T>`／`Failure`、错误码 registry 与类别映射。边界（DSH tool execute、IPC router、bridge→hub outcome、attach control）捕获未知异常并映射到 `INTERNAL`，写入本地安全诊断后返回无 stack 结构。
- 初版类别限 ADR-0020；最小错误码从实际合同提取，registry 固定 code → category／默认 retryable 的唯一映射：`INVALID_INPUT`→`invalid_input`/false；`INVALID_WORKDIR`→`invalid_input`/false；`HUMAN_ATTENTION_REQUIRED`→`conflict`/false；`DELEGATION_CONFLICT`→`conflict`/false（同一 `messageId` payload 不同）；`HUB_UNAVAILABLE`→`unavailable`/true；`HUB_BUSY`→`conflict`/false；`AUTHENTICATION_FAILED`→`permission_denied`/false；`PROTOCOL_VERSION_MISMATCH`、`PROTOCOL_ERROR`→`protocol_error`/false；`THREAD_NOT_FOUND`→`not_found`/false；`ROLE_FORBIDDEN`→`permission_denied`/false；`TARGET_NOT_LIVE`、`PI_START_FAILED`、`PI_INPUT_FAILED`、`PI_RUNTIME_FAILED`、`BRIDGE_DISCONNECTED`、`PI_HOST_UNSUPPORTED`、`HUB_INTERRUPTED`→`unavailable`/false；`INTERNAL`→`internal`/false。`HUMAN_ATTENTION_REQUIRED`、`DELEGATION_CONFLICT` 是需人解决或幂等键状态冲突，不是输入格式或权限错误；`timeout`／`cancelled` 类别保留给未来明确使用它们的稳定码，不把任务终态伪装成失败结果。
- `retryable` 默认 false；只有 `HUB_UNAVAILABLE` 在请求尚未被接受且只是瞬时连接失败时可标 true 作为建议，不触发自动重发；`HUMAN_ATTENTION_REQUIRED`、参数错误、角色拒绝、派工结果未知等均 false。报告 status `completed`／`incomplete`／`failed`／`aborted`／`interrupted` 是任务终态领域词汇，不是 failure result 类别；`HUB_INTERRUPTED` 只作对应终态报告的稳定诊断码。
- **报告诊断 registry。** 任务终态诊断与 failure result 分开：`completed` 可省略；`incomplete` 按原因使用 `PI_NO_FINAL_TEXT`（固定摘要“PI settled normally without non-empty final text.”）或 `PI_INCOMPLETE_STOP`（“PI settled without a normal stop completion.”，用于 length／toolUse／pending／deferred 等非正常 stopReason，可带已有部分文本）；`aborted`→`PI_ABORTED`（“PI run ended aborted.”）；`interrupted`→`HUB_INTERRUPTED`（“Hub lost the active task before a terminal outcome.”）；`failed` 使用同一稳定错误码 `PI_START_FAILED`／`PI_INPUT_FAILED`／`PI_RUNTIME_FAILED`／`BRIDGE_DISCONNECTED` 及其白名单摘要模板。所有 summary 都是固定安全文本，不透传 `errorMessage`、堆栈、工具输出或 PTY 内容。`report.deliver.diagnostic` 与 DSH user message header 使用同一 `{code,summary}`。`worker.humanAttention` 是小写通知事件，`HUMAN_ATTENTION_REQUIRED` 是启动前 failure code，`waiting_human` 是 interval 非终态，三者不得互相替代。
- 去重与结果未知：`delegate.request` 的幂等键是 DSH 插件生成并由请求携带的 `messageId`；同一 `messageId` 重送返回既有 accepted，不新建任务，payload 不同则 `DELEGATION_CONFLICT`。插件自身遇到派工回执不确定只返回保守失败、`retryable=false`，不自动重派；hub 的幂等合同供显式重送或传输测试使用。报告未收到 ack 时 hub 按 D5 outbox 状态机用同一 `reportId`／`deliveryMessageId`、新 `attemptId` 重投；插件按 D2 raw log 判重并补 ack，已持久接受则不再 followup，仅对 inbox 中确实 pending 的插件报告用公开 wake 恢复。组件绝不自动重跑派工或 PI 工具。

### D10 — VS Code 是本地工程工具链的标准消费者，不是质量闸门

- **单一来源与无专属插件。** ESLint、Prettier、TypeScript 6.0.3 与 Vitest 均由项目本地 devDependencies 提供，规则与工作区配置在仓库中；VS Code 只读取它们。不开发 VS Code extension，不把质量检查写进编辑器扩展进程；`pnpm typecheck`／`lint`／`format:check`／`test`／`test:e2e`／`build` 对人工、agent、其他编辑器与 CI 都可独立运行。
- **Workspace 接入。** 提交 `.vscode/extensions.json` 推荐 `dbaeumer.vscode-eslint`、`esbenp.prettier-vscode`、`vitest.explorer`；提交 `.vscode/settings.json` 指定 Prettier 为默认 formatter、ESLint 使用仓库 flat config、TypeScript 语言服务使用工作区 6.0.3，并开启显式保存时的 Prettier 格式化与 ESLint 安全自动修复（`source.fixAll.eslint: "explicit"`）。类型与 type-aware lint 诊断始终实时显示；安全修复不在打字过程中运行。
- **格式化范围。** 默认 `pnpm format`／`format:check` 和保存时格式化只覆盖源代码与手写工程配置（TypeScript／JavaScript／JSON／JSONC／YAML 等），由 `.prettierignore` 排除 `docs/` 与 `openspec/`。中文设计、ADR 与 OpenSpec 流程文档不进入默认自动格式化，避免段落重排和模板 diff；仍可由用户按需手动格式化。
- **编辑器内测试。** Vitest Explorer 纳入必选体验；Test Explorer 默认只发现默认 Vitest 配置管理的普通测试套件（`pnpm test` 的 unit／contract／integration），可运行单文件、单测试或整套；watch 由用户在界面显式开启。真实宿主 E2E 需要隔离 home、脚本化模型、串行与有界超时，只由独立配置与显式 `pnpm test:e2e` 运行，不进入默认发现、保存触发或 watch。
- **并发手动编辑。** 同一文件坚持单写者：VS Code、PI、DSH 共享文件系统，但不提供文件锁、自动合并、未保存 buffer 恢复或写入冲突仲裁。人正在编辑某文件时，PI／DSH 应避开该文件，反之亦然；保存后的外部文件变更由 VS Code 正常检测。自动格式化与安全修复只改写用户显式保存的当前文件，不能把编辑器变成绕过人工协调的自动写入者。
- **验收方式。** 工程基线落地后核对三个扩展 ID、默认 formatter、工作区 TypeScript 版本、忽略范围、默认测试发现与 E2E 隔离。在真实 VS Code 中用临时夹具确认 Problems 面板出现类型与 type-aware lint 诊断、保存由 Prettier 格式化并仅应用安全 autofix、Test Explorer 可运行普通测试且不发现或启动 E2E、保存 `docs/`／`openspec/` 文档不被 Prettier 改写；记录 VS Code／扩展版本与结果到 gitignored artifacts。GUI 手工 smoke 不加入 CI 必需门槛，也不替代 `pnpm` 质量脚本。

## Testing Seams and Strategy

这是对 Matt `/to-spec` 的 Testing Decisions 与 `/tdd` seam 纪律的落地：测试只从公开接口验证外部行为，优先走最高 seam；实现细节（私有函数、xterm 内部缓冲、Pino 输出格式细节）不锁。每个垂直切片先写公开行为失败测试，再最小实现。

**主验收 seam（最高）：真实宿主边界。** 在隔离 `DSH_HOME`、隔离 PI agent dir、临时工作目录、脚本化 LlmAdapter／faux provider 下，通过真实 DSH 工具 `await tools.pi_delegate(...)` 发出派工，观察原真实 DSH Agent 收到 `dsh-pi-report` user message；通过真实 `dsh-pi attach` 进程观察同一原生 PI TUI；通过关闭／重开 DSH session 观察 pending report。验收不直接调用 hub 私有方法或断言内部调度变量。

**辅助 seam（同一外部行为的分层，不另起一套真相）：**

| Seam | 被测公开面 | 负责的行为／测试类型 |
|---|---|---|
| S1 `pi_delegate` → DSH Agent | 真实 DSH Headless PTC 工具调用、原 Agent inbox／followup／wake、公开 `sessionQuery` 与 `sessions.flush` | 接受与持久、独立 thread、原 session 定位、忙时 nextTurn；durable raw log 去重覆盖 `inserted` pending、已消费 `user/message`、消费后 compaction；live 命中先 `flush` 再 ack，冷持久消费记录可直接 ack，cold 仅 pending 等重开，重开后只对 inbox 真正存在的插件报告 `wake` 并消费一次；注入失败／target 不 live 不 ack 且 `notDelivered` 语义正确，真实 DSH source／id／header／diagnostic 形状（integration + E2E）；对应导出 `createDshReportDelivery(ports)` 经 fake ports 做同 factory 的 unit／contract 故障分支，见 D2 |
| S2 Hub typed pipe／CLI | 真实 hub 进程、真实 named pipe、真实 SQLite、`dsh-pi` 命令、注入 Clock 的 outbox scheduler 与公开超时配置 | 单例与显式 DACL、认证、schema/migration、去重、accepted 回执、offered／injected 不重发、全量 live 快照替换、outbox attempt 签发／ack／notDelivered／超时退避／断连清理／重启重送、`hub stop`、重启恢复 interrupted；不模拟 DB 或真实 pipe 行为（integration） |
| S3 PI bridge in real PI | 真实 PI 1.12.0 原生 TUI under ConPTY，测试 provider 控制 stop／空文本／length 等非正常 stopReason／error／abort，测试 extension 可拦截 input 或弹官方 UI prompt，真实 bridge extension | 官方输入来源、同步 void 后以 `before_agent_start` 确认启动与 accepted 先于 outcome、拦截注入失败 `PI_INPUT_FAILED`、hub 拒绝终态回退；真实 `agent_settled{aborted}`、DSH 与人类 interval 边界、五种终态与固定诊断、64 KiB 捕获与 32 KiB 交付截断、凭据脱敏、reload 不重注入、官方 UI prompt 等待／恢复（integration/E2E） |
| S4 Attach terminal | 真实 hub PTY worker，从 PTY 启动真实 `dsh-pi attach` 与哑 Observer 客户端，xterm headless 读屏幕 | 晚到快照、实时输出、`terminal.resized` 顺序、背压与慢客户端隔离、Controller 独占、Observer 拒绝、takeover、Ctrl+] detach、重连状态（integration；真实宿主矩阵手工 smoke） |
| S5 Contracts & diagnostics | 导出的 Zod schemas、错误 registry、Logger facade 与真实日志文件；测试注入 clock／threshold | 协议版本、非法帧、错误类别／retryable、稳定事件码、correlation 传播、白名单与轮转上限（unit/contract） |

**测试夹具与隔离规则：**

- 生产代码不包含 faux provider、原型探针名或测试后门。脚本化 PI provider 是仅测试加载的 extension；脚本化 DSH `LlmAdapter` 只在隔离 profile patch 中注册。两者从不读取真实凭据或网络，运行前清理 credential-like env。
- E2E 使用已安装的 DSH 桌面 runtime（经 `ELECTRON_RUN_AS_NODE` + desktop-host CLI）与 PI 1.12.0，路径通过测试环境配置解析，不写死某台用户目录；真实宿主 smoke 结果记录版本与发行物，不进入默认快测试。
- `pnpm test` 只跑无需真实宿主安装的 unit／contract 与本地进程 integration；`pnpm test:e2e` 跑真实 DSH／PI／ConPTY／attach，终端用例默认串行，每个用例有界超时并回收子进程树。失败日志与屏幕证据写到 gitignored artifacts。
- 测试不要求真实模型或真实用户 DSH/PI profile；也不把原型文件当产品模块导入。原型只作为行为先例（prior art），分别保存在独立分支 `prototype/pi-tui-pty`、`prototype/pi-bridge-extension`、`prototype/dsh-host-hooks`，不在 `main` 工作树。对应 `prototype/pi-tui-pty/verify.js`、`prototype/pi-bridge-extension/verify.js`、`prototype/dsh-host-hooks/verify.js` 可用 `git show <branch>:<path>` 只读查看；其中的脚本化模型、隔离 home、会话断言可改写为生产测试，但去掉 HTTP token、探针工具和全历史回放。
- 每条 spec 场景映射到至少一个 seam 测试；无法自动化的真实终端视觉检查列为明确手工 smoke，不假称已自动验证。

## Risks / Trade-offs

- **[DSH alpha 公共路径不稳定：真实工具、resume 事件、followup／wake 语义可能和静态阅读不同]** → 把首个实现切片就压到真实 DSH 会话验收，接口全部收拢在 DSH adapter；先证明 tool→followup→flush→resume/wake 再扩展监督功能。若不存在公开恢复路径，按已定边界停下重议，不能改用 `inject` 或伪造 session。
- **[DSH alpha 的 raw log／flush／wake 契约可能漂移，且 followup 返回不等于已落盘]** → 正式投递只在 live Agent 上调用公开 `followup`，随后以 `ctx.sessions.flush` 返回 `true` 证明持久，才允许 ack；每次重投先用公开 `ctx.sessionQuery.readSession` 查 append-only `agent/inbox/spliced` 与 `user/message`，覆盖已消费、compaction、插件／DSH 重启及 ack 丢失后的同一 `deliveryMessageId` 去重。仅有 inserted 且无 live Agent 时保持未 ack；live 时先确保 flush 为 true，再只对 inbox 真正仍 pending 的插件报告调用公开 `wake` 恢复既有队列，ack 不代表已消费。同一会话内串行，任何异常不解析错误文本、不把仅 followup 返回当作成功。首版接受每次判重读取完整 raw log 的开销；真实 DSH 合同测试必须覆盖 ack 丢失前后、消费后 compaction、已 flush 入队但未消费即重启并重开、接收后崩溃，若公开 API 不具备所述行为或 pending 无法被驱动则停下调整，绝不退回仅检查 pending 并宣称 exactly-once。
- **[PI 1.12 的 `sendUserMessage` 同步返回 void，官方事件未必能证明任意第三方 extension 环境下的注入因果]** → 不把 API 返回当成功；先观察自己的 `input{source:"extension"}`，只有其后出现 user `before_agent_start` 且期间无 interactive/rpc 输入介入才在 handler 返回前发 taskAccepted；外部输入介入或确认窗口到期则只发 offered 的 `PI_INPUT_FAILED`，hub 拒绝终态回退。真实 PI 必须验证正常、其他 extension 在 bridge 前后返回 input handled、外部输入 taint、合法 transform 和小于窗口的延迟 preflight；同步 throw 被 PI 内部 catch，不能当正常失败夹具。若慢 preflight／扩展延迟能跨过窗口并产生迟到真实 run，停下调整协议，不退回“调用返回即成功”、虚假同步 throw 测试或把人的 run 误归属。
- **[hub 意外终止后旧 PI 子进程可能暂时继续运行，且 hub 已失去它的 PTY 句柄]** → 新 hub 只把未终态 DSH 任务持久收束为 `interrupted` 并投递唯一报告，不自动重派、不启动替代 worker、不宣称已经停止旧副作用；取消与进程级接管属于独立控制面，不在本 change 假装具备。
- **[Trust 预检复制 PI 决策规则会随 PI 升级漂移]** → 只支持声明的 PI 1.12.0，只读、fail closed、不写 trust.json、不传 `--approve`；契约测试覆盖规则矩阵并以版本不符拒绝替代猜测。启动 trust 不由 bridge 上报；运行中只使用 PI 官方 `ui_prompt_start`／`ui_prompt_end` 通知观察 `ctx.ui` 等待，未发出这些事件的 opaque 界面不保证观察，也不通过屏幕猜测扩权。
- **[原型只验证全历史重放，生产屏幕快照序列化是新路径]** → 以 xterm headless mirror 的 seq 屏障、snapshot 后缓冲 tail 保证不丢／不重，使用真实 Windows Terminal／DSH 侧栏终端 smoke 验证颜色、光标、alt screen、resize 与离屏恢复；若 serialize addon 与 headless 不兼容，先选择受控 VT 状态快照方案，不退回无界 replay。
- **[Node-pty Windows 预编译包生命周期细节与 Node 24／ConPTY 绑定]** → 仅 hub 依赖 native PTY 并封装在一个 adapter；以真实 PI TUI 子进程、onExit 和子进程清理测试验证，不读不可靠 pid。失败按显式启动／断链错误回收，不自动重启副作用工作。
- **[显式 Win32 named pipe DACL 需要绕过 Node 默认 transport，FFI binding 可能不兼容 Electron-as-Node]** → 3.3 首先在 Node 24 与 DSH 安装包 runtime 下验证选定 binding 可创建显式 SDDL 的 `CreateNamedPipeW` 服务端并查询到无 `Everyone`／`Anonymous` ACE，再实现完整 transport；若不满足则停止报告并调整方案，绝不退回默认 DACL 或去掉 token。
- **[内置 SQLite 同步调用阻塞 hub 事件循环]** → 事务只做短小本地写入，不在事务内等待 PTY／IPC；migration 启动时完成。若实测长报告写入阻塞 attach 流，则分块或移 worker thread，但不改变 repository 公共接口。
- **[在一个宿主进程里打包 Pino 与自写轮转会增大 bundle 或干扰退出]** → 仅依赖纯 JS 同步路径、不要 transport worker；两种真实宿主做加载／退出 smoke，日志失败不传播为业务失败。
- **[首个 change 跨越审批、持久、进程、终端与真实宿主，范围仍偏大]** → tasks 按可演示切片排序，先打通最小真实派工与报告，再完成 attach 细节与诊断加固；任何未通过 seam 合同的能力不能以 mock 结果宣称完成。非目标不顺手加入。

## Migration Plan

这是 greenfield 仓库，没有生产数据或已发布用户需要迁移。

1. 在根建立 pnpm workspace、TS 6.0.3／Node 24 约束、质量脚本、空包骨架与 VS Code 工作区接入；先确认 `typecheck/lint/format:check/test/build` 基线可运行，且编辑器只消费同一本地工具链。
2. 实现 contracts 与 diagnostics，再实现 hub 的 SQLite schema v1、migration runner、typed pipe 与单例生命周期；通过公开 hub seam 测试后才接 PTY。
3. 实现 PI bridge 与 hub-managed worker 启动／登记／输入／settle／report 持久化，用真实 PI＋脚本化 provider 打通 worker 侧。
4. 实现 DSH adapter、真实 session 捕获、HubLink、followup 与重开补送，用真实 DSH 隔离 profile 打通派工侧。
5. 实现 attach 快照／控制与错误、日志收尾，完成纵向 E2E 和宿主 smoke；只保留文档和验证通过的产物。

回滚：本 change 不修改生产数据库、不发布 npm、不改真实用户 profile。回退代码和隔离 profile 链接即可；测试与开发生成的 home、日志、artifacts 全在 gitignored 临时目录。第一条 schema migration 只向前，破坏性 schema 改动必须由后续 change 自己提供迁移，不回写已应用 migration。

## Open Questions

无未决的产品或设计方向问题。目前需由真实宿主合同测试或安全可行性检查证明的关键假设是：PI 1.12 的 `before_agent_start` 能区分正常注入与 input 拦截并确保 accepted 先于 outcome、`message_end.stopReason` 与 `agent_settled.aborted` 覆盖成功／length／error／abort；DSH 的 `sessionQuery.readSession`、`sessions.flush` 与公开 `agent.wake()` 能实现 durable 判重并驱动已恢复的插件 pending 报告恰好消费一次；以及 bundled host ESM loader、xterm serialize addon 与显式 Win32 named pipe／ACL binding 在 Node 24 和 DSH runtime 下可行。它们已落到任务与风险缓解；若实测失败，按 stop condition 停下调整，不在文档中假装已证实。
