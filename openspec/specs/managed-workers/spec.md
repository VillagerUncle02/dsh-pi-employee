# managed-workers Specification

## Purpose

定义第一版 hub-managed PI worker 的最小运行契约：按需启动的本地 hub、持久 thread、在 ConPTY 中运行的原生 PI TUI、结构化任务注入，以及把一次忙碌周期收束为可交付终态。

## Requirements
### Requirement: Hub is an on-demand per-user singleton with local-only IPC
Hub SHALL 作为 Windows 当前用户下的用户态单例按需启动，可由 `dsh-pi` CLI 或 DSH 插件在缺失时拉起，不安装 Windows 服务、托盘或开机自启动。正式 IPC MUST 只使用带协议版本的认证 Windows named pipe，MUST NOT 监听任何 TCP 端口。

#### Scenario: First client starts one hub for later clients
- **WHEN** 当前用户尚无运行中的 hub，DSH 工具首次发起需要 hub 的调用
- **THEN** 一个用户态 hub 被按需启动并通过本地 IPC 就绪；第二个并发客户端连接同一个 hub 实例，不产生第二个写入者

#### Scenario: Unauthenticated or incompatible client is rejected
- **WHEN** 客户端未提供有效本地认证，或协议版本与 hub 不兼容
- **THEN** hub 拒绝其请求且不读取 thread、不改变队列、不控制 PTY，并记录不含敏感载荷的诊断事件

#### Scenario: Hub does not listen on the network
- **WHEN** hub 正在运行并服务 DSH 或 attach 客户端
- **THEN** 它没有任何 TCP 监听端口，所有正式通信只经过当前用户的 named pipe

### Requirement: Hub durably stores thread identity and accepted work in SQLite
Hub MUST 使用嵌入式 SQLite 保存每个 hub-managed PI thread 的稳定 `thread_id`、所属 DSH session ID、PI session ID（建立后补齐）、cwd、归属、接受的消息标识、每个 DSH 任务的稳定 `interval_id`、任务派发阶段、interval 终态、报告与 outbox 交付状态。thread、已接受任务、对应 interval 及唯一约束 MUST 在成功回执或启动 worker 前提交，重复消息 id MUST 不会产生第二份任务。Hub 重启后 MUST 在服务新请求前把没有终态报告的未完成已接受任务收束为 `interrupted` 并写入 outbox，不启动替代 worker 或重新执行任务。

#### Scenario: Accepted task survives hub restart at rest
- **WHEN** hub 接受并回执一项任务，随后在没有在途 worker 时正常停止并重新启动
- **THEN** 同一个 `thread_id`、所属 DSH session、消息标识、报告或待送状态仍可读取，不生成新 thread 或新报告标识

#### Scenario: Duplicate request does not duplicate work
- **WHEN** DSH 插件为一次派工在首次发送前生成 `messageId`，之后该请求由调用方显式重送或传输层以同一 `messageId`、相同 payload（可有新的 `requestId`）再次到达 hub；插件本身在工具回执不确定时仍只返回保守失败、不自动重发
- **THEN** hub 按客户端提供的幂等键识别重复，返回既有接受结果（相同 `threadId`／`messageId`），只保留一份任务并至多启动一个 worker；同一 `messageId` 改 payload 返回 `DELEGATION_CONFLICT` 且不改原任务；新的有效 `pi_delegate` 调用生成新的 `messageId` 并得到新 thread

#### Scenario: Restart interrupts unfinished work instead of retrying it
- **WHEN** hub 在有已接受但尚无终态报告的任务时意外终止，随后重新启动
- **THEN** 新 hub 先把每个未终态任务持久记为 `interrupted` 并为各自唯一的 interval 生成待送报告，再连接新客户端；没有任务被重新派发，也没有新 worker 为旧任务启动

### Requirement: Hub stop refuses active DSH work without changing it
`dsh-pi hub stop` SHALL return `HUB_BUSY` without changing any worker, PTY, persisted state or runtime file whenever any DSH interval is queued, running (including a confirmed run waiting on human) or waiting_human. Stop MUST NOT act as cancel.

#### Scenario: Stop refuses while DSH work is still active
- **WHEN** 任一 DSH interval 仍处于 queued、running 或 waiting_human 非终态
- **THEN** `dsh-pi hub stop` 返回 `HUB_BUSY`，该 worker、相关 PTY、持久状态与 runtime 文件保持不变且任务继续，不把停止请求当作取消

### Requirement: Hub stop reaps idle workers including human-only activity
When no DSH interval is nonterminal, `dsh-pi hub stop` MUST stop accepting new work and treat every live worker whose thread has no nonterminal DSH interval as idle—even with an attach Controller or a human-only turn in progress. It MUST terminate and reap all these workers and PTYs, close attach clients, remove the runtime file, and exit successfully without regenerating terminal reports or leaving orphan PI workers.

#### Scenario: Stop succeeds when the only live workers are idle
- **WHEN** 所有已接受 DSH 任务均已终态，仍有已完成原生的 PI worker 进程存活，它可能没有任何 attach，也可能有 attach Controller 且正在执行纯人类输入的 turn
- **THEN** `dsh-pi hub stop` 把这些无活跃 DSH 工作的 worker 都视为 idle，终止并回收 worker 与 PTY，关闭所有 attach 客户端并清理 runtime 文件后成功退出，不创建新报告，也不残留 PI 子进程

### Requirement: Hub launches a real native PI TUI under Windows ConPTY
对于已接受的合法新派工，Hub SHALL 在给定 cwd 中启动真实 PI 1.12.0 交互式原生 TUI 作为 hub-managed worker，由 Windows ConPTY 持有终端，并加载 PI bridge extension。Worker MUST NOT 以 `--mode rpc`、无头简化重绘或伪造原生 UI 替代；即使没有任何 attach，Hub MUST 以有效虚拟终端尺寸持续消费其输出。

#### Scenario: Worker starts and runs with zero attach clients
- **WHEN** hub 为一个有效新派工启动 PI worker，且此时没有任何 `dsh-pi attach`
- **THEN** 真实 PI 原生 TUI 进程在 ConPTY 中启动并保持可运行，hub 持续维护其虚拟终端状态，后续 attach 能读取当前状态

#### Scenario: Startup failure does not create a live ghost worker
- **WHEN** PI 可执行文件缺失、ConPTY 启动失败或 extension 无法初始化
- **THEN** hub 回收半成品进程，把对应任务收束为可诊断的失败而不是 `completed`，且不存在仍被报告为 running 的 worker

### Requirement: Bridge injects only idle text through the official PI input path
Bridge SHALL identify current PI session/worker and accept hub-bound text with intervalId/correlation. It MUST call public pi.sendUserMessage only when PI idle and inject pure text as extension user message without template expansion; synchronous void return MUST NOT count as success. It MUST NOT fake keys, write hidden system input, inject while busy or invoke input twice for the same task.

#### Scenario: Repeated dispatch of one message is idempotent at the bridge
- **WHEN** 同一活连接上重复送达同一消息标识，而 bridge 已接受过该标识
- **THEN** bridge 不再次调用 PI 输入管线，不向模型注入第二份相同任务；连接中断或扩展重新加载后，hub 的持久派发阶段阻止旧任务被再次提供，并把断链收束为失败而非重试

#### Scenario: Busy human interval defers DSH injection
- **WHEN** worker 已因人的原生 TUI 输入而忙碌，hub 此时提供一条已接受的 DSH 文本任务
- **THEN** bridge 不调用 `pi.sendUserMessage`，只向 hub 明确回报该任务因忙碌被延迟且未注入；hub 保持其 queued，待人类 interval 正常收束并回报空闲后只提供一次，PI 不被伪造按键或并发注入

### Requirement: Task acceptance requires observable start of the injected PI run
Bridge MUST send taskAccepted only when official before_agent_start{messageType:"user"} follows its own extension input observed while pending, with no interactive/rpc input in between, before the handler returns. Hub keeps message offered and interval queued until matching accepted, then injected/running; accepted precedes outcome on same connection.

#### Scenario: Accepted DSH text reaches PI as a user message
- **WHEN** bridge 已连接且 hub 派发一条已持久化的文本任务
- **THEN** PI 的官方输入管线只收到一次该文本，bridge 的 `input` handler 读到 `source:"extension"`，随后观察到同一管线的 `before_agent_start{messageType:"user"}`；只有此时 bridge 才在该 handler 内先发送 `taskAccepted`，hub 此前保持 offered／queued，之后才置 injected／running；即使其他 extension 合法 transform 文本，仍按同一输入链归属，同一连接上 accepted 先于该 interval 的 outcome，Hub 不向 ConPTY 写入伪造按键

### Requirement: Unconfirmed or foreign-started injection fails without acknowledgement
If the acceptance predicate is not confirmed within the bounded window, or external interactive/rpc input intervenes before confirmation, bridge MUST send exactly one failed PI_INPUT_FAILED outcome for the offered interval. It MUST NOT send accepted, retry, or emit another outcome for that interval; later unrelated runs are ignored.

#### Scenario: Injection handled by another extension never becomes accepted
- **WHEN** 隔离测试 extension 在 `input` 事件返回 `handled` 使 PI 没有开始对应 user run（无论它在 bridge handler 之前或之后拦截），直到有界确认窗口到期仍未有符合谓词的 `before_agent_start`
- **THEN** bridge 不发送 `taskAccepted`，只为该 offered interval 上报一次 `failed` 与固定 `PI_INPUT_FAILED` 诊断；hub 关闭任务并只生成一份 failed 报告，不把 interval 置 running、不重试或再次 followup；即使随后出现迟到或不相关 run，终态也不回退、不新增报告、不对其发送 accepted 或第二 outcome

#### Scenario: External human input is never attributed to the DSH injection
- **WHEN** bridge 已提交 idle 注入并等待确认，但尚未 accepted 时观察到 `input{source:"interactive"}` 或 `source:"rpc"` 的输入，之后该人的 run 到达 `before_agent_start`
- **THEN** bridge 把 pending 标为 tainted，只为 offered interval 发一次 `failed／PI_INPUT_FAILED`，不把人的 run 当 DSH 任务、不发 accepted／success outcome，也不报告人的文本；hub 关闭该任务后人的原生会话仍按自有生命周期运行

### Requirement: Each DSH task interval yields one terminal outcome
Bridge SHALL 以 PI 的 `agent_settled{aborted:boolean}` 作为最终空闲边界（不存在 `idle` 字段）。对经对应 `before_agent_start` 确认启动的 DSH interval，bridge MUST 携带 hub 分配的 `intervalId` 与 `correlationId` 恰好上报一次终态；人忙碌期间的输入属于同一 interval。Hub MUST 校验 thread、worker、message、interval 标识与状态，只接受 running 的正常终态或 offered 的 `PI_INPUT_FAILED` 注入失败；任何终态 MUST NOT 被迟到或重复的 accepted／deferred／outcome 改回非终态或生成第二报告。

#### Scenario: Normal settlement produces one completed report
- **WHEN** PI 为已接受任务完成工作，最终 assistant 消息 `stopReason:"stop"`、输出非空最终 assistant 文本，并触发一次 `agent_settled{aborted:false}`
- **THEN** bridge 上报一个带终态与最终文本的 interval 结果，hub 只生成一份 `completed` 报告并先写入持久状态

#### Scenario: Runtime failure becomes a failed outcome
- **WHEN** PI 在已接受任务运行中最终 assistant 的 `stopReason:"error"`、PTY 丢失或 bridge 到 hub 的连接中断
- **THEN** hub 不把该任务标为 `completed`，而是持久保存 `failed` 与固定诊断码／白名单摘要（模型错误为 `PI_RUNTIME_FAILED`，连接或进程故障为 `BRIDGE_DISCONNECTED` 等），不自动重新运行该任务

#### Scenario: Human abort yields an aborted outcome
- **WHEN** 一个 DSH interval 活跃期间人从原生 TUI 中止运行，没有 runtime error，PI 最终返回 `agent_settled{aborted:true}`
- **THEN** bridge 为原 `intervalId` 上报一次 `aborted` 而不是 `completed`、`incomplete` 或 `failed`，hub 持久保存该终态并只生成一份报告

#### Scenario: Non-normal stopReason is incomplete and keeps partial text
- **WHEN** PI 以无 runtime error／abort 的最终 assistant `stopReason:"length"`（或 `toolUse`／`pending`／`deferred`）settled，并可能已有非空 assistant 文本
- **THEN** bridge 上报 `incomplete` 与固定 `PI_INCOMPLETE_STOP`（不声称没有文本，也不误报 `completed`），hub 可有界保留该文本并先持久保存这一份报告；只有最终 `stopReason:"stop"` 才是正常完成候选

#### Scenario: Late accepted cannot revive a terminal interval
- **WHEN** hub 已为某 interval 持久保存终态报告（例如 offered 注入失败或 running 已 completed），随后才收到该 interval 的 `taskAccepted` 或重复终态帧
- **THEN** hub 不改变 interval 的终态、message 的 closed、已有报告或 outbox，不创建第二份报告或启动 worker；仅在本地写一条不含载荷的安全诊断，表示忽略了迟到／无效状态帧

#### Scenario: Human input during an active DSH interval stays in that interval
- **WHEN** hub 已把 DSH 任务注入 PI 且其 interval 正在运行，人随后在 attach 的原生 TUI 中补充输入，最终只出现一个空闲 `agent_settled`
- **THEN** 人的输入不创建第二个 DSH interval；bridge 仍只对原 `intervalId` 上报一次终态，最终文本包含整个忙碌周期的最后一段非空 assistant 文本

### Requirement: Human-only intervals stay local and release deferred tasks
Bridge SHALL NOT 为没有 DSH 任务在途时纯由人输入形成并结束的 interval 发送 `worker.outcome`、最终 assistant 文本或 DSH 报告。该 interval 到达 `agent_settled` 后，bridge MUST 只发送不含内容的 `worker.idle`，使 hub 可以继续提供被延迟的 DSH 任务。

#### Scenario: Human-only interval is local and does not steal a queued DSH task
- **WHEN** 没有 DSH 任务在途时人开始并结束一个原生 TUI interval，而 hub 有一条因忙碌被延迟的 DSH 任务
- **THEN** bridge 不为人类 interval 发送 DSH outcome 或最终文本；它只上报 `worker.idle`，hub 随后再提供排队的 DSH 任务，之后产生的 `completed` 报告归属该 DSH 任务的 `intervalId`

#### Scenario: Human-only interval without queued work has no side effect on DSH
- **WHEN** 已完成的 DSH 任务之后，人又在绑定线程的原生 TUI 中单独输入并正常 settled
- **THEN** bridge 只发 `worker.idle` 或等价无文本空闲信号（若连接仍活跃），不创建 `interval_runs`／report，不向 hub 发送人类最终文本，原 DSH session 不被唤醒

### Requirement: Human attention gates are never answered automatically
Hub and bridge MUST NOT automatically answer PI trust, confirm, select, input or other dialogs, nor simulate terminal keys. Pre-start project trust is decided only by hub read-only preflight or the human. Waiting for a human MUST NOT itself be a terminal outcome or produce a terminal report.

#### Scenario: Prompt waits without hub or bridge answering for the human
- **WHEN** 一个已被接受且正在运行的 worker 在活跃 DSH interval 中等待官方可观察的 `ctx.ui.confirm` 对话框，人尚未回答
- **THEN** 只有人能通过真实原生 TUI 回答；hub 与 bridge 不发送答案、确认键或伪造输入，等待本身不产生终态或报告，也不把 interval 误记为 completed／failed／aborted

### Requirement: Bridge reports observable UI prompts without dialog content
Bridge SHALL subscribe to official `ui_prompt_start` and `ui_prompt_end` events and send `worker.humanAttention` for `ctx.ui` select/confirm/input/editor/custom with only worker, thread, optional intervalId, kind and waiting/resolved—never title or answers. Only an injected running DSH interval may enter `waiting_human` and return running; queued, terminal, mismatched or human-only notices leave interval and reports unchanged. Opaque UIs are not observable.

#### Scenario: Observable UI prompt wait is reported without ending the interval
- **WHEN** hub-managed worker 在 DSH interval 运行中由真实 PI 的第三方 extension 调用 `ctx.ui.confirm` 并保持等待，PI 发出 `ui_prompt_start`
- **THEN** bridge 发送 `worker.humanAttention(state=waiting, kind=confirm)`，hub 把 interval 置 `waiting_human`，不产生任何终态报告，也不自动发送确认或键盘输入；载荷不含对话框标题或答案

#### Scenario: Work continues after human resolves the prompt
- **WHEN** 人通过真实 TUI attach 回答该对话框，PI 发出 `ui_prompt_end` 并随后完成工作正常 settled
- **THEN** bridge 发送 `worker.humanAttention(state=resolved, kind=confirm)`，hub 将原 interval 从 `waiting_human` 恢复 `running` 后以唯一 `completed` 报告收束，不因等待产生额外报告；若 hub 在等待中重启，则启动恢复事务把 `waiting_human` 视为未终态，将其收束为 `interrupted` 并写入唯一含 `HUB_INTERRUPTED` 固定诊断的待送报告
