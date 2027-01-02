# delegation Specification

## Purpose

为 DSH 提供可异步派工给 hub-managed PI 的最小行为契约：接受文本任务、返回与完成分离的回执，并把有界终态报告可靠送回发起任务的真实 DSH session。

## Requirements
### Requirement: Accept a text task for a new managed thread
DSH 插件 SHALL 提供 `pi_delegate`，接收非空文本 `content`、已存在的绝对路径 `workdir` 与可选 `description`。它 MUST 从真实工具调用上下文识别调用方 DSH session，创建新的 hub-managed PI thread，并在返回成功回执前持久保存绑定的 thread 与已接受任务；回执 MUST 包含稳定 `thread_id`、消息标识和 `accepted`，不得表示任务已经完成。

#### Scenario: Valid delegation returns accepted before completion
- **WHEN** 一个真实 DSH session 在已解决 trust 的工作目录调用 `pi_delegate`，提供有效文本任务
- **THEN** 工具成功返回 `accepted`、稳定 `thread_id` 与消息标识，且 hub 的持久状态已经包含属于该 DSH session 的 hub-managed thread 与待执行任务；此时不存在 `completed` 终态

#### Scenario: Separate delegations create separate threads
- **WHEN** 同一 DSH session 连续两次调用 `pi_delegate` 且每次都是有效的新文本任务
- **THEN** 两次回执返回不同的 `thread_id`，两个任务不会合并到同一个 PI thread

### Requirement: Reject invalid or unavailable delegation without ghost activation
当 `content` 为空、`workdir` 不是已存在的绝对目录、hub 或 IPC 不可用，或目标 cwd 尚未按 PI 已保存策略解决 project trust 时，`pi_delegate` SHALL 返回显式失败。校验失败 MUST 不启动 PI worker，也不留下可见的幽灵 thread 或已接受任务。

#### Scenario: Invalid working directory is rejected
- **WHEN** 调用方传入相对路径、不存在的目录或指向普通文件的 `workdir`
- **THEN** `pi_delegate` 返回 `invalid_input` 类失败且没有创建 thread、任务或 PI 进程

#### Scenario: Unresolved project trust requires a human
- **WHEN** 目标 cwd 尚未按 PI 策略解决 trust，启动原生 PI 会弹出 project trust 询问
- **THEN** `pi_delegate` 在启动 worker 前失败并返回错误码 `HUMAN_ATTENTION_REQUIRED`，提示人先通过原生 PI 解决 project trust 后重试，不自动回答询问

#### Scenario: Unavailable hub is reported explicitly
- **WHEN** DSH 插件无法启动或连接本机 hub
- **THEN** `pi_delegate` 返回稳定失败码 `HUB_UNAVAILABLE`，不返回虚假的已接受回执

### Requirement: Deliver one terminal report per DSH task interval using followup
每个接受的 DSH 派工 SHALL 至多产生一份逻辑终态报告；interval 到达 completed、incomplete、failed、aborted，或 hub 重启恢复为 interrupted 时，hub MUST 恰好持久保存一份报告，并首次用 DSH 公开 followup 投递给原 DSH session。报告 MUST 带插件声明的 source kind、hub 生成唯一 deliveryMessageId 与稳定 reportId。仅 hub 分配的 DSH interval 产生报告，纯手动人类 interval 不报告或唤醒；human attention 等待不是终态。首次投递 MUST NOT 抢占响应或使用 steer/inject/wake 冒充新报告。

#### Scenario: Idle originating session is awakened with the report
- **WHEN** PI 正常收工且发起派工的 DSH session 空闲
- **THEN** hub 用 `followup` 投递一份 source 为插件、id 唯一的报告，原 DSH session 被唤醒并收到 `completed` 与 PI 最后一段非空 assistant 文本

#### Scenario: Busy DSH session is not preempted
- **WHEN** 报告产生时原 DSH session 正在生成响应或执行工具
- **THEN** 报告进入该 session 的下一 turn 队列，不会插入当前响应当前 step，也不会取消或重启当前 DSH 工作

#### Scenario: Other DSH sessions are not addressed
- **WHEN** 一条 PI thread 绑定的是 DSH session A 而 DSH session B 也在同一宿主中活着
- **THEN** 该 thread 的终态报告只以 A 为目标，B 不收到该报告也不被唤醒

#### Scenario: Human-only activity does not notify DSH
- **WHEN** 一条已完成 DSH 任务的 thread 仍绑定原 DSH session，人随后只在 attach 的原生 PI TUI 中输入并完成一个没有 DSH 任务在途的人类 interval
- **THEN** 该纯人类 interval 不产生 DSH 终态报告，原 DSH session 不因它收到 `followup`、被唤醒或改变已有任务的状态

### Requirement: Preserve pending reports across DSH absence with bounded outbox retries
报告在 DSH 离线或原会话未打开时 SHALL 保持 SQLite outbox pending。Hub 仅向已认证且宣告目标 live 的连接发送 report.deliver；无 ack 时默认 10s 超时、250ms 起指数退避至 30s，以同 reportId／deliveryMessageId、新 attemptId 重试直至收到匹配 ack；session.available／重连可立即重送 pending。离线不发；无 live Agent 且 raw log 无已消费记录时回 notDelivered／TARGET_NOT_LIVE，保持 pending 等下次 available。多次重试 MUST NOT 产生第二报告或唤醒其他 session。

#### Scenario: DSH exits while PI is still working
- **WHEN** DSH 派工后关闭而 PI worker 继续完成工作
- **THEN** PI 仍会完成，hub 将唯一报告保存在持久 outbox 中且不会发给另一个 DSH session

#### Scenario: Hub restart reconciles unfinished accepted work as interrupted
- **WHEN** hub 已接受任务，但在终态报告持久化前崩溃或重启
- **THEN** 新 hub 在服务新请求前把该任务收束为 `interrupted`，持久保存一份带稳定诊断码 `HUB_INTERRUPTED` 的终态报告到 outbox；不启动替代 worker、不重新注入任务，原 DSH session 可用后只收到这一份报告

### Requirement: Acknowledge reports only after durable DSH acceptance and resume pending safely
插件 MUST 先按 deliveryMessageId 与 dsh-pi-report 查原 session raw log，再结合实际 live Agent：已有 user/message 消费记录永不 followup／wake，持久后只补 ack（无 live Agent 的冷持久记录可直接 ack）；仅有 inserted 时永不 followup，无 live 回 notDelivered TARGET_NOT_LIVE 不 ack，有 live 须 flush 成功后按 inbox 状态 wake／ack；无记录时仅 live Agent 可 followup 且 flush 成功才 ack。raw log 读失败不 ack 不 notDelivered。ack 仅表示 DSH 已持久入队，不代表已消费。

#### Scenario: Reopening the original DSH session delivers once
- **WHEN** 用户重新打开原 DSH session 且该 session 对应 thread 有未送达报告
- **THEN** 原 Agent live 后插件按 raw log 缺失路径只 `followup` 一次并 `flush` 成功，随后 ack；原 session 被唤醒并收到该报告，hub 记录 delivered 后停止重投，之后再次打开同一 session 不会再次叫醒或重复插入

#### Scenario: Lost ack for pending or consumed report is idempotent
- **WHEN** DSH 已把 `deliveryMessageId` 写入 durable raw log，插件在发送 ack 前崩溃或 ack 丢失；该记录可能是待消费的 `agent/inbox/spliced` pending，也可能是已消费 `user/message` 且之后被 compaction，hub 在 DSH 仍在线时超时重投或重连后再投同一 id
- **THEN** 插件从 raw log 找到同一记录，只补 ack 不再 `followup`；pending 且 live inbox 仍含该 id 并空闲时仅用 `wake` 驱动既有队列，已消费时不再 wake，DSH 不产生第二份消息、额外 turn 或重复报告；若已消费记录来自 live 内存快照，`flush` 非 `true` 或抛错时不补 ack、保留 pending 等重投；hub commit delivered 后忽略重复／迟到 ack 并停止计时

#### Scenario: Advertised target is no longer live without durable consumption
- **WHEN** hub 向已宣告 live 的连接发送 `report.deliver`，插件此刻找不到目标 Agent，且 raw log 没有 `user/message` 消费记录（仅有 `inserted` pending 或完全没有记录）
- **THEN** 插件不 ack、不 `followup`，回复携带同一 `attemptId`／`reportId`／`deliveryMessageId` 的 `report.notDelivered{reason:"TARGET_NOT_LIVE"}`；hub 清除该 in-flight 并保持报告 pending，不把它标 delivered 或进入定时重试，等下一次 `session.available` 或重连再送

#### Scenario: Raw log read failure keeps the report pending without reply
- **WHEN** `ctx.sessionQuery.readSession` 抛错、超时或返回不确定／不完整的结果，插件无法判定该 `deliveryMessageId` 的消费或入队状态
- **THEN** 插件既不 ack 也不发 `report.notDelivered`，不 followup／wake／插入或关闭本地 pending；hub 因无 ack 按退避原 id 新 attempt 重投，下次读出明确分支后才结算

#### Scenario: Cold durable consumption is acknowledged even without a live Agent
- **WHEN** hub 重投报告，原 Agent 已 dispose，但原始持久化 session raw log 已有同 `deliveryMessageId` 的 `user/message` 消费记录（即使随后 compaction）
- **THEN** 插件按 raw-log-first 直接从冷持久记录确认消费历史并只补 `report.ack`，不返回 `notDelivered`、不要求重开、不 `followup`、不 `wake`，也不新增消息或 turn；hub 记录 delivered 后停止重投

#### Scenario: Busy live Agent with durable pending is acknowledged without waking
- **WHEN** raw log 仅有 `inserted` 且对应 `dsh-pi-report` 仍在忙碌 live Agent 的 nextTurn／nextStep 中，hub 又投递同一 id
- **THEN** 插件证实 `flush` 成功后不调用 `wake`、不抢占、不再次 `followup`，立即补 ack 确认早先的持久入队；DSH 在正常调度时消费既有消息恰好一次，hub 停止重投

#### Scenario: Persisted pending removed before consumption is still an accepted enqueue
- **WHEN** raw log 仅有 `inserted` 持久记录，live Agent 的 inbox 已不含该 id，且始终没有对应 `user/message`（例如用户在 DSH 队列中移除了它）
- **THEN** 插件先证实持久后 ack 一次并写安全诊断 `report.pending_removed_after_accept`，不 `wake`、不重新 `followup`／插入、不伪称已消费或成功执行；hub 记录该报告已入队并停止重投，不生成新报告

### Requirement: Resume already-pending report messages on every visible live Agent
插件 MUST 在初次加载、扩展重载、连接、重连时，对 `ctx.agents.list()` 枚举到的每个 live Agent，以及在 `agent/created`（含 resume）时对该新 Agent，执行同一只读检查：读 `inbox.nextTurn`／`nextStep` 中 `source.kind=dsh-pi-report` 的 pending；仅当 Agent 空闲且存在此类 pending 时调用公开 `agent.wake()` 一次恢复既有队列，忙碌时不 wake、由正常调度消费。不得 `followup`、`inject` 或插入新消息；该检查不依赖 hub outbox 是否仍认为报告 pending。

#### Scenario: Restored pending report on an idle live Agent is resumed without duplicate insertion
- **WHEN** 插件已把报告 `followup`＋`flush` 入队且 hub 已记 delivered，但 DSH 在消费前退出；用户重开原 session 恢复 `dsh-pi-report` pending 且 Agent 空闲，或插件初次加载／重载／连接／重连时该 Agent 已 live 且空闲并含此 pending
- **THEN** 插件在初次加载／重载／连接／重连枚举 `ctx.agents.list()` 的每个 live Agent，以及收到 `agent/created` 时，都只读检查 inbox 并发现该插件 pending，调用公开 `agent.wake()` 一次驱动既有队列，不 `followup`、不 `inject`、不插入新消息；原报告被消费恰好一次，无需 hub 再推，原 DSH 不因重复消息增加额外 turn

#### Scenario: Busy live Agent with restored plugin pending is not woken
- **WHEN** 初次加载／重载／连接／重连枚举或 `agent/created` 检查时，已 live Agent 正在运行且其 nextTurn／nextStep 含先前已持久入队的 `dsh-pi-report` pending
- **THEN** 插件只读识别但不调用 `agent.wake()`、不 `followup`／`inject`／插入或抢占，由 DSH 在当前运行结束后的正常调度消费该 pending 恰好一次；该行为不依赖 hub 是否重投

### Requirement: Terminal reports carry stable bounded diagnostics
每个非 completed 终态报告 MUST 带稳定 diagnostic code 与固定白名单 summary：incomplete 正常无文本用 PI_NO_FINAL_TEXT，非正常 stopReason 用 PI_INCOMPLETE_STOP；aborted 用 PI_ABORTED；interrupted 用 HUB_INTERRUPTED；failed 用其稳定失败码。Raw errors、stack、dialog content、environment、PTY bytes MUST NOT appear；completed MAY omit diagnostic。

#### Scenario: Provider failure report uses only a fixed safe diagnostic
- **WHEN** PI 模型调用因包含随机 secret 标记的 provider 错误而结束，原 interval 被收束为 `failed`
- **THEN** DSH 收到的报告带 `diagnostic.code=PI_RUNTIME_FAILED` 与固定白名单摘要模板，不含 provider 原文、secret、堆栈、环境或 PTY 内容；同一诊断进入 hub outcome／report，二者不出现原始标记

### Requirement: Bound reports and represent incomplete outcomes honestly
报告正文 SHALL 有界并保留截断标志，完整原文留在 PI 自有 session。只有最终 `stopReason:"stop"` 且非空文本的正常收工是 completed；错误终态、崩溃、桥接断链、非正常 `stopReason` 或无最终非空文本 MUST 报 failed 或 incomplete，不得误记 completed。人工中止 MUST 是独立 aborted 终态，可有界保留部分文本。human attention 等待不是终态、不产生报告；人解决或重启恢复后才收束。

#### Scenario: Oversized final answer is truncated explicitly
- **WHEN** PI 正常收工的最后一段非空 assistant 文本超过报告上限
- **THEN** DSH 收到 `completed`、受交付上限约束的报告前缀和明确的截断标志；hub 只持久保存有界捕获前缀，完整原文仍保存在 PI 自有本地 session，不因截断丢失或误报成功

#### Scenario: Settled without final text is not success
- **WHEN** PI 以最终 `stopReason:"stop"` 正常 settled，但本次 interval 没有任何非空 assistant 文本
- **THEN** hub 产生 `incomplete` 报告并附带稳定码 `PI_NO_FINAL_TEXT` 与固定安全摘要，不含原始 PTY、模型错误文本或敏感内容；DSH 收到该有界诊断且不会收到 `completed`

#### Scenario: Output limit stop is incomplete and preserves partial text
- **WHEN** PI 以最终 `stopReason:"length"` settled 且已输出非空部分 assistant 文本，期间无 runtime error／abort
- **THEN** DSH 收到 `incomplete` 与 `diagnostic={code:"PI_INCOMPLETE_STOP",summary:固定模板}`，报告可携带该文本的有界前缀及截断标志，不能冒充 `completed` 或用 `PI_NO_FINAL_TEXT` 声称没有文本

#### Scenario: Human abort ends as aborted rather than completed
- **WHEN** 一个已接受的 DSH 任务在运行时被人在原生 PI TUI 中中止，PI 以 `agent_settled{aborted:true}` 结束并可能保留部分 assistant 文本
- **THEN** hub 持久产生且只产生一份 `aborted` 报告，可有界携带部分文本但不记为 `completed`、`failed` 或静默消失

#### Scenario: Human attention wait is not a terminal outcome
- **WHEN** 一个已接受的 DSH 任务到达可可靠观察的等待人工状态且人暂未处理
- **THEN** interval 保持非终态，不产生 `completed`、`incomplete`、`failed`、`aborted` 或 `interrupted` 报告；人解决后该 interval 仍只按其真实 `agent_settled` 产生一份报告，若 hub 重启则按 interrupted 恢复
