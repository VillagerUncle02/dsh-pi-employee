# Diagnostics and Errors

本文说明本地结构化诊断日志、公开错误契约与任务终态的区别。所有表格与默认值对应 `packages/contracts` 与 `packages/diagnostics` 的导出常量；如有改动，必须同步更新契约测试与本文档。

## Diagnostic log 与 Shared thread log 的区别

- **Diagnostic log**：每个进程实例独占的本地 JSONL 文件，用于定位故障与还原因果链。只允许白名单事件码和有界安全字段，不复制任务 prompt、报告正文、模型输出、工具参数／输出、共享聊天内容、环境变量对象或原始 PTY 字节。
- **Shared thread log**：PI 自己的本地会话历史／原生会话内容，属于用户数据与执行上下文，不是诊断日志。共享线程历史可能包含完整任务和输出；诊断日志不读取、不转发、不落盘这些内容，也不把人类 interval 的最终文本写进诊断日志。

## 目录、文件名与字段约定

每个进程实例写自己的文件，路径为：

```text
<DSH_PI_EMPLOYEE_HOME>/logs/<component>/<instanceId>.jsonl
```

`component` 只能是 `hub`、`cli`、`dsh-plugin`、`pi-bridge`、`attach`。每个文件只有一个写入进程；不跨进程共享追加。轮转文件使用 `.1`、`.2` 后缀，不改变活动文件名。

每行是一个独立 JSON 对象，至少包含：

| 字段 | 含义 |
|---|---|
| `time` | ISO 时间戳，由注入的 `Clock` 生成（生产为系统时间） |
| `level` | `debug` / `info` / `warn` / `error` |
| `event` | 稳定点分码，非自由文本（见下方事件前缀） |
| `component` | 上述组件标识 |
| `pid` | 当前进程 PID |
| `instanceId` | 当前进程实例 ID（默认随机 UUID） |

可选白名单字段：`correlationId`、`threadId`、`messageId`、`intervalId`、`reportId`、`workerInstanceId`、`dshSessionId`、`hubInstanceId`、`attemptId`、`requestId`、`clientId`、`clientKind`、`code`、`category`、`retryable`、`state`、`role`、`kind`、`stage`、`reason`、`status`、`outcome`、`source`、`channel`、`mode`、`method`、`durationMs`、`count`、`bytes`、`rows`、`cols`、`seq`、`attempt`、`delayMs`、`limitBytes`、`maxBytes`、`truncated`、`ok`、`busy`。字符串值只允许短安全标识（字面空白或自由文本会被丢弃）；未知键（`content`、`prompt`、`body`、`text`、`pty`、`token`、`env` 等）一律丢弃。Pino `redact` 覆盖 `token`、`workerToken`、`hubToken`、`secret`、`password`、`credential`、`apiKey`、`authorization`、`content`、`prompt`、`body`、`text`、`pty`、`env` 及其一层嵌套键，作为第二道防线。

`child(context)` 会把关联标识合并进后续每条事件；人类 interval 日志只带 `threadId`／`workerInstanceId` 与 `worker.human_interval.*` 事件，不带 `reportId`／`intervalId`／`messageId`，不伪装成 DSH 报告。意外内部异常可通过 `logUnexpectedError` 写入受限本地日志，只保留有界 stack frame 行与安全 `errorName`，丢弃原始 `message`；边界仍只返回 `INTERNAL` 与固定摘要。

日志写入失败只在 stderr 输出一次固定诊断 `dsh-pi: diagnostic log write failed`，随后静默丢弃，不影响派工、报告、PTY 或 attach 业务；也不递归记录 logger 错误正文或环境。

### 轮转、保留与上限

| 约束 | 默认值 |
|---|---|
| 单文件轮转阈值 | 5 MiB（`LOG_ROTATE_BYTES = 5 * 1024 * 1024`） |
| 保留文件总数 | 3 个（活动文件 + `.1` + `.2`，`LOG_ROTATE_GENERATIONS = 3`） |
| 旧文件保留期 | 7 天（`LOG_RETENTION_DAYS = 7`） |
| 整个诊断目录总量上限 | 200 MiB（`LOG_DIR_MAX_BYTES = 200 * 1024 * 1024`） |

轮转在写入会超过单文件阈值前发生；超过保留期的旧进程文件在创建 logger 与轮转时清理；总量超限时按最旧文件优先淘汰（当前活动文件除外）。clock 与阈值可注入用于测试。

### Debug 级别

默认级别为 `info`。Debug 只按组件显式开启：

- 环境变量 `DSH_PI_DEBUG`：逗号分隔的组件值 `hub`／`cli`／`dsh-plugin`／`pi-bridge`／`attach`，或 `all`。未知标识忽略，并写一条安全的 `diagnostics.unknown_debug_component` warning（只含 `count`，不写原始标识）。
- `dsh-pi hub start --debug` 与 `dsh-pi attach --debug`：只影响该次进程的 `--debug` 开关。
- 开启 debug 只放宽级别过滤，不放宽内容限制；prompt、报告正文、PTY 字节、凭据与自由文本仍永不落盘。

### 事件前缀

稳定事件码使用 `<prefix>.<name>`；已约定 prefix 列表由 `DIAGNOSTIC_EVENT_PREFIXES` 导出：`delegation`、`worker`、`report`、`session`、`attach`、`hub`、`protocol`、`diagnostics`、`pi`。示例：`delegation.accepted`、`worker.settled`、`report.delivered`、`report.pending_removed_after_accept`、`diagnostics.unknown_debug_component`。不符合点分小写格式的事件码会归一化为 `diagnostics.invalid_event`。

## 公开失败结果：错误码、类别与 retryable

`Failure` 形状为 `{ ok: false, code, category, retryable, summary, details? }`；`Success<T>` 为 `{ ok: true, value }`。未知异常在边界统一转为 `failureFromUnknown`／`internalFailure` 的 `INTERNAL`，不携带 stack、原始 message 或环境。九类 category 为 `invalid_input`、`not_found`、`conflict`、`permission_denied`、`unavailable`、`timeout`、`cancelled`、`protocol_error`、`internal`；`timeout`／`cancelled` 保留给未来稳定码。

| code | category | retryable | 固定安全摘要模板 |
|---|---|---|---|
| `INVALID_INPUT` | `invalid_input` | `false` | `Input is invalid.` |
| `INVALID_WORKDIR` | `invalid_input` | `false` | `Working directory is invalid or does not exist.` |
| `HUMAN_ATTENTION_REQUIRED` | `conflict` | `false` | `Project trust requires human attention.` |
| `DELEGATION_CONFLICT` | `conflict` | `false` | `The delegation message id was reused with a different payload.` |
| `HUB_UNAVAILABLE` | `unavailable` | `true` | `The local hub is unavailable.` |
| `HUB_BUSY` | `conflict` | `false` | `The hub is busy with active DSH work.` |
| `AUTHENTICATION_FAILED` | `permission_denied` | `false` | `Authentication failed.` |
| `PROTOCOL_VERSION_MISMATCH` | `protocol_error` | `false` | `Protocol version mismatch.` |
| `PROTOCOL_ERROR` | `protocol_error` | `false` | `Protocol message is invalid.` |
| `THREAD_NOT_FOUND` | `not_found` | `false` | `Thread was not found.` |
| `ROLE_FORBIDDEN` | `permission_denied` | `false` | `The client role is not permitted for this operation.` |
| `TARGET_NOT_LIVE` | `unavailable` | `false` | `The target DSH session is not live.` |
| `PI_START_FAILED` | `unavailable` | `false` | `PI worker failed to start.` |
| `PI_INPUT_FAILED` | `unavailable` | `false` | `PI did not confirm the injected task input.` |
| `PI_RUNTIME_FAILED` | `unavailable` | `false` | `PI run failed at runtime.` |
| `BRIDGE_DISCONNECTED` | `unavailable` | `false` | `PI bridge connection was lost.` |
| `PI_HOST_UNSUPPORTED` | `unavailable` | `false` | `The PI host is not supported.` |
| `HUB_INTERRUPTED` | `unavailable` | `false` | `Hub lost the active task before a terminal outcome.` |
| `INTERNAL` | `internal` | `false` | `Internal error.` |

只有 `HUB_UNAVAILABLE` 的默认 `retryable` 为 `true`，且只是建议，不触发任何自动重试。`HUMAN_ATTENTION_REQUIRED` 属于 `conflict`（不是 `invalid_input` 或 `permission_denied`）；`waiting_human` 是 interval 非终态，`worker.humanAttention` 是小写通知帧，三者各司其职。

## 任务终态与报告诊断

任务终态 `completed`／`incomplete`／`failed`／`aborted`／`interrupted` 是报告领域词汇，不是 Failure category，也不会被塞进失败码 registry。`completed` 可省略 `diagnostic` 且当前不允许携带；其余终态 MUST 携带对应 registry 的固定模板诊断，原始错误文本、堆栈、工具输出和 PTY 内容绝不透传。

| diagnostic code | 允许的 status | 固定摘要模板 |
|---|---|---|
| `PI_NO_FINAL_TEXT` | `incomplete` | `PI settled normally without non-empty final text.` |
| `PI_INCOMPLETE_STOP` | `incomplete` | `PI settled without a normal stop completion.` |
| `PI_ABORTED` | `aborted` | `PI run ended aborted.` |
| `HUB_INTERRUPTED` | `interrupted` | `Hub lost the active task before a terminal outcome.` |
| `PI_START_FAILED` | `failed` | `PI worker failed to start.` |
| `PI_INPUT_FAILED` | `failed` | `PI did not confirm the injected task input.` |
| `PI_RUNTIME_FAILED` | `failed` | `PI run failed at runtime.` |
| `BRIDGE_DISCONNECTED` | `failed` | `PI bridge connection was lost.` |

## 时间常量与环境配置边界

| 常量 | 精确值 | 环境变量与范围 |
|---|---|---|
| `PI_TASK_CONFIRM_TIMEOUT_MS` | `5000` | bridge 本地硬确认预算，无 env |
| `DEFAULT_TASK_ACK_FALLBACK_MS` | `10000` | hub offered fallback，无 env |
| `DEFAULT_REPORT_ACK_TIMEOUT_MS` | `10000` | `DSH_PI_REPORT_ACK_TIMEOUT_MS`，整数 `1–300000` |
| `DEFAULT_REPORT_RETRY_BASE_MS` | `250` | `DSH_PI_REPORT_RETRY_BASE_MS`，整数 `1–60000` |
| `DEFAULT_REPORT_RETRY_MAX_MS` | `30000` | `DSH_PI_REPORT_RETRY_MAX_MS`，整数 `1–3600000` 且 `max >= base` |
| `DEFAULT_WORKER_REGISTER_TIMEOUT_MS` | `15000` | `DSH_PI_WORKER_REGISTER_TIMEOUT_MS`，整数 `1000–120000` |
| `DEFAULT_HUB_READY_TIMEOUT_MS` | `10000` | CLI ready 等待上限；无 env |

非法值（非整数、越界、`max < base`）由 hub 启动配置解析拒绝，不创建半初始化 runtime 文件。

## 可运行示例

```powershell
# 从仓库根目录构建并输出错误／诊断 registry
pnpm build
node --input-type=module -e "import { FAILURE_REGISTRY, REPORT_DIAGNOSTICS, fail, failureFromUnknown } from './packages/contracts/dist/index.js'; console.log(fail('HUMAN_ATTENTION_REQUIRED')); console.log(failureFromUnknown(new Error('SECRET'))); console.log(REPORT_DIAGNOSTICS.PI_NO_FINAL_TEXT);"

# 写一条安全诊断事件到临时 home
node --input-type=module -e "import os from 'node:os'; import path from 'node:path'; import { createDiagnosticLogger } from './packages/diagnostics/dist/index.js'; const home = path.join(os.tmpdir(), 'dsh-pi-doc-example'); const logger = createDiagnosticLogger({ home, component: 'hub', instanceId: 'doc-example' }); logger.info('delegation.accepted', { correlationId: 'corr-1', threadId: 'thread-1' }); console.log(path.join(home, 'logs', 'hub', 'doc-example.jsonl'));"
```
