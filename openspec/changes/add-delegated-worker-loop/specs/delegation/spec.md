# Spec Delta

## Purpose

为 DSH 提供可异步派工给 hub-managed PI 的最小行为契约：接受文本任务、返回与完成分离的回执，并把有界终态报告可靠送回发起任务的真实 DSH session。

## ADDED Requirements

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
- **THEN** `pi_delegate` 在启动 worker 前失败并返回错误码 `HUMAN_ATTENTION_REQUIRED`，提示人先通过 PI 或 `dsh-pi tui` 处理，不自动回答询问

#### Scenario: Unavailable hub is reported explicitly
- **WHEN** DSH 插件无法启动或连接本机 hub
- **THEN** `pi_delegate` 返回稳定失败码 `HUB_UNAVAILABLE`，不返回虚假的已接受回执

### Requirement: Deliver a terminal report to the originating DSH session using followup
每个被接受的派工 SHALL 最终产生且只产生一个逻辑终态报告，并通过 DSH 公开的 `followup` 投递给派工时的原 DSH session；报告 MUST 使用插件声明的 source kind、调用方生成的唯一消息 id 和稳定的报告标识。该投递 MUST NOT 抢占正在生成的 DSH 响应，也 MUST NOT 使用 `steer`、`inject` 或 `wake` 冒充普通报告。

#### Scenario: Idle originating session is awakened with the report
- **WHEN** PI 正常收工且发起派工的 DSH session 空闲
- **THEN** hub 用 `followup` 投递一份 source 为插件、id 唯一的报告，原 DSH session 被唤醒并收到 `completed` 与 PI 最后一段非空 assistant 文本

#### Scenario: Busy DSH session is not preempted
- **WHEN** 报告产生时原 DSH session 正在生成响应或执行工具
- **THEN** 报告进入该 session 的下一 turn 队列，不会插入当前响应当前 step，也不会取消或重启当前 DSH 工作

#### Scenario: Other DSH sessions are not addressed
- **WHEN** 一条 PI thread 绑定的是 DSH session A 而 DSH session B 也在同一宿主中活着
- **THEN** 该 thread 的终态报告只以 A 为目标，B 不收到该报告也不被唤醒

### Requirement: Preserve pending reports across DSH absence and avoid duplicate wakeups
原 DSH 进程退出或原 session 尚未打开时，报告 SHALL 保持持久待送。原 session 重开后 hub MUST 将其送达一次并持久记录已交付状态；未送达报告 MUST 使用同一逻辑报告标识重试，MUST NOT 为同一 interval 再生成第二份报告或重复唤醒其他 session。

#### Scenario: DSH exits while PI is still working
- **WHEN** DSH 派工后关闭而 PI worker 继续完成工作
- **THEN** PI 仍会完成，hub 将唯一报告保存在持久 outbox 中且不会发给另一个 DSH session

#### Scenario: Reopening the original DSH session delivers once
- **WHEN** 用户重新打开原 DSH session 且该 session 对应 thread 有未送达报告
- **THEN** 原 session 被 `followup` 唤醒一次并收到该报告；hub 记录报告已交付，之后再次打开同一 session 不会再次叫醒

### Requirement: Bound reports and represent incomplete outcomes honestly
报告正文 SHALL 有界并保留能表明截断的标志，完整内容仍留在本地持久状态。PI 以错误终态、崩溃、桥接断链或正常收工却没有非空 assistant 文本结束时，DSH MUST 收到 `failed` 或 `incomplete` 与有界诊断，不得记作 `completed` 或静默消失。

#### Scenario: Oversized final answer is truncated explicitly
- **WHEN** PI 正常收工的最后一段非空 assistant 文本超过报告上限
- **THEN** DSH 收到 `completed`、受上限约束的报告前缀和明确的截断标志，完整文本仍保存在本地

#### Scenario: Settled without final text is not success
- **WHEN** PI 回到 `agent_settled` 但本次 interval 没有任何非空 assistant 文本
- **THEN** hub 产生 `incomplete` 报告并附带不含原始 PTY 或敏感内容的有界诊断，DSH 不会收到 `completed`
