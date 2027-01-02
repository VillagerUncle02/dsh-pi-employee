# error-contract Specification

## Purpose

定义工具、本地 IPC 与 bridge 之间可预测的失败契约，让调用方区分请求被拒绝、已接受但稍后失败和意外内部错误，并以保守的重试语义保护有副作用的执行。

## Requirements
### Requirement: Public boundaries return explicit success or failure results
DSH 工具回执、DSH↔hub IPC、hub↔bridge 消息以及 attach 的控制请求 SHALL 使用明确的成功或失败结果。失败 MUST 可由稳定机器码与类别识别；原始异常对象、未处理 Promise rejection 或宿主堆栈 MUST NOT 直接跨边界传播给模型或远端。意外内部异常 MUST 在边界被捕获并转换、记录到本地诊断，再返回不含原始堆栈的失败结果。

#### Scenario: Invalid request returns a structured failure instead of throwing across IPC
- **WHEN** 客户端通过正式 IPC 发送缺少必填字段或取值非法的请求
- **THEN** 它收到带稳定错误码、类别和有界细节的失败结果，连接保持可用，对端不泄露异常 stack

#### Scenario: Unexpected internal fault is contained at the boundary
- **WHEN** 边界内部发生未预期的程序错误
- **THEN** 调用方收到 `internal` 类别的通用失败，详细 stack 只进入本地受限诊断文件，后续合法请求仍可处理

### Requirement: Error codes and categories have stable meanings
失败结果 SHALL 使用大写下划线的稳定错误码与有限类别集合：`invalid_input`、`not_found`、`conflict`、`permission_denied`、`unavailable`、`timeout`、`cancelled`、`protocol_error`、`internal`。同一码 MUST 表示同一可文档化条件，调用方 MUST NOT 通过解析自由文本判断类别；新增或改变码的含义 MUST 作为契约变更评审。

#### Scenario: Unresolved trust is distinguishable from malformed input
- **WHEN** 输入格式合法但目标 cwd 的 project trust 尚未解决
- **THEN** 失败结果使用 `HUMAN_ATTENTION_REQUIRED` 与 `conflict` 类别及对应结构，而不是把它归为 `INVALID_INPUT`、`PERMISSION_DENIED` 或仅靠一段中文说明区分的错误

#### Scenario: Task failure is not confused with request failure
- **WHEN** `pi_delegate` 已成功接受并回执任务，PI 随后在运行中失败
- **THEN** 接受回执仍保持 `accepted`，随后的报告终态是 `failed`；它不会被追写成派工调用失败或 `completed`

#### Scenario: Reusing an idempotency key with different payload is a conflict
- **WHEN** 调用方用已接受的同一 `messageId` 重新发送 `delegate.request`，但 `dshSessionId`、`workdir` 或 `content` 与原请求不同
- **THEN** hub 返回 `DELEGATION_CONFLICT`，类别为 `conflict`、`retryable=false`，原 thread、message、interval 与任务状态保持不变，不创建第二任务或 worker

### Requirement: Retry advice is conservative and side-effecting work is never retried automatically
失败结果的 `retryable` MUST 默认是 `false`，只有错误确属瞬时连接或资源问题且同一请求可安全重复时才可为 `true`。Hub、DSH 插件与 bridge MUST NOT 自动重试新的派工或有副作用的 PI 执行；请求可能已被对方接受的“结果未知”MUST 不得仅凭超时或断链判定为可盲目重试。唯一例外是 hub 的持久报告 outbox：`report.deliver` 可按 delegation 的 Preserve pending reports 规则在默认 10s ack 超时后以 250ms 起指数退避至 30s 重投，因为它始终复用同一 `reportId`／`deliveryMessageId`、每次只是新 `attemptId`，且 DSH 插件对 raw log 判重并只补 ack，不重复插入消息或再次执行 PI。

#### Scenario: Timeout after dispatch is not automatically retried
- **WHEN** DSH 插件发送的 `delegate.request` 在等待接受回执时超时或断链，且 hub 可能已经持久接受它
- **THEN** 那次工具调用返回保守失败且 `retryable=false`，插件不得自动再次发送派工、执行 PI 或产生第二个 thread／task；对同一 `messageId` 的显式幂等重送是独立调用方行为，由 hub 去重

#### Scenario: Idempotent repeated message is deduplicated rather than re-executed
- **WHEN** 外部调用方使用同一个消息 id 重试一个可去重请求
- **THEN** hub 或 bridge 依据持久或内存去重状态返回既有结果／明确去重，不创建第二个 thread、任务或 PI 输入

### Requirement: Boundary error diagnostics are bounded and sanitized
跨边界返回的失败细节 SHALL 有固定大小上限并仅包含定位问题所需的标识、稳定码和有界摘要。它们 MUST NOT 携带 PI 凭据、原始环境变量、完整 prompt、Shared thread log 正文、工具原始参数／输出、文件内容或原始 PTY 字节；本地未脱敏 stack 只允许进入受限诊断日志。

#### Scenario: Provider authentication failure does not leak the credential
- **WHEN** PI 模型 provider 因无效凭据失败并把可能含密钥的上游文本交给 bridge
- **THEN** DSH 收到的失败报告只含稳定错误码、类别和有界脱敏摘要，不包含原始密钥或完整环境变量
