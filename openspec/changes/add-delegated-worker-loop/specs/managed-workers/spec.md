# Spec Delta

## Purpose

定义第一版 hub-managed PI worker 的最小运行契约：按需启动的本地 hub、持久 thread、在 ConPTY 中运行的原生 PI TUI、结构化任务注入，以及把一次忙碌周期收束为可交付终态。

## ADDED Requirements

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
Hub MUST 使用嵌入式 SQLite 保存每个 hub-managed PI thread 的稳定 `thread_id`、所属 DSH session ID、PI session ID（建立后补齐）、cwd、归属、接受的消息标识、报告与 outbox 交付状态。thread、已接受任务及唯一约束 MUST 在成功回执或启动 worker 前提交，重复消息 id MUST 不会产生第二份任务。

#### Scenario: Accepted task survives hub restart at rest
- **WHEN** hub 接受并回执一项任务，随后在没有在途 worker 时正常停止并重新启动
- **THEN** 同一个 `thread_id`、所属 DSH session、消息标识、报告或待送状态仍可读取，不生成新 thread 或新报告标识

#### Scenario: Duplicate request does not duplicate work
- **WHEN** 同一派工消息 id 被重送到 hub
- **THEN** hub 返回既有接受结果或明确的去重结果，只保留一份任务并至多启动一个 worker

### Requirement: Hub launches a real native PI TUI under Windows ConPTY
对于已接受的合法新派工，Hub SHALL 在给定 cwd 中启动真实 PI 1.12.0 交互式原生 TUI 作为 hub-managed worker，由 Windows ConPTY 持有终端，并加载 PI bridge extension。Worker MUST NOT 以 `--mode rpc`、无头简化重绘或伪造原生 UI 替代；即使没有任何 attach，Hub MUST 以有效虚拟终端尺寸持续消费其输出。

#### Scenario: Worker starts and runs with zero attach clients
- **WHEN** hub 为一个有效新派工启动 PI worker，且此时没有任何 `dsh-pi attach`
- **THEN** 真实 PI 原生 TUI 进程在 ConPTY 中启动并保持可运行，hub 持续维护其虚拟终端状态，后续 attach 能读取当前状态

#### Scenario: Startup failure does not create a live ghost worker
- **WHEN** PI 可执行文件缺失、ConPTY 启动失败或 extension 无法初始化
- **THEN** hub 回收半成品进程，把对应任务收束为可诊断的失败而不是 `completed`，且不存在仍被报告为 running 的 worker

### Requirement: Bridge injects accepted DSH text through PI official input path
PI bridge extension SHALL 通过认证的本地连接向 hub 标识当前 PI session 与 worker，并接收绑定到其 thread 的结构化文本任务。它 MUST 调用 PI 公开的输入管线 `pi.sendUserMessage` 以 extension source 注入为该 user message，MUST NOT 伪造 TUI 按键、把任务写成隐藏 system 指令或重复注入同一消息。

#### Scenario: Accepted DSH text reaches PI as a user message
- **WHEN** bridge 已连接且 hub 派发一条已持久化的文本任务
- **THEN** PI 的官方输入管线收到一次该文本，来源为 extension，真实 PI 运行与脚本化模型请求可观察到对应 user message；Hub 不向 ConPTY 写入伪造按键

#### Scenario: Repeated dispatch of one message is idempotent at the bridge
- **WHEN** hub 因超时重发同一消息标识，而 bridge 已接受过该标识
- **THEN** bridge 不再次调用 PI 输入管线，不向模型注入第二份相同任务

### Requirement: Each busy-to-settled interval yields one terminal outcome
Bridge SHALL 以 PI 的 `agent_settled` 作为最终空闲边界，为一个从忙碌开始到该边界结束的 interval 上报一次终态。正常且存在最后一段非空 assistant 文本时结果为 `completed`；错误终态、崩溃或桥接断链为 `failed`；正常收工却没有非空最终文本为 `incomplete`。Hub MUST 先持久保存终态报告，再尝试唤醒 DSH。

#### Scenario: Normal settlement produces one completed report
- **WHEN** PI 为已接受任务完成工作、输出非空最终 assistant 文本并触发一次 `agent_settled{idle:true, aborted:false}`
- **THEN** bridge 上报一个带终态与最终文本的 interval 结果，hub 只生成一份 `completed` 报告并先写入持久状态

#### Scenario: Runtime failure becomes a failed outcome
- **WHEN** PI 在已接受任务运行中出现模型错误、PTY 丢失或 bridge 到 hub 的连接中断
- **THEN** hub 不把该任务标为 `completed`，而是持久保存 `failed` 与有界诊断，不自动重新运行该任务

### Requirement: Human attention gates stay explicit inside managed workers
Hub 与 bridge MUST NOT 自动回答 PI 的 trust、confirm、select 或 input 对话框，也不得模拟终端按键。Bridge 能可靠观察到 worker 等待人工的信任或确认时 MUST 上报 `human_attention_required`；该等待 MUST NOT 被记为 `completed` 或 `failed`，人工处理并继续后同一 interval 仍以真实 `agent_settled` 收束。

#### Scenario: Observable confirmation wait is reported as human attention required
- **WHEN** hub-managed worker 在任务运行中可被 bridge 可靠观察到停留在需要人确认或输入的对话框
- **THEN** hub 收到 `human_attention_required`，任务不结算为成功或失败，也不自动发送确认或键盘输入

#### Scenario: Work continues after human resolves the prompt
- **WHEN** 人通过真实 TUI attach 回答该对话框且 PI 随后完成工作并正常 settled
- **THEN** 该 interval 以正常 `completed` 报告收束，不会因之前的人类等待被错误标记为 failed
