# local-diagnostics Specification

## Purpose

为本地多进程协作建立可还原因果链、默认不外发、不会复制敏感内容且有界的诊断日志契约，并提供与 TUI 屏幕分离的人类可读错误出口。

## Requirements
### Requirement: Each process instance writes its own structured JSONL diagnostic log
Hub、DSH 插件宿主、PI bridge extension 与需要记录诊断的 CLI SHALL 各自以独立 JSONL 文件写出本地诊断事件，每个文件只有一个写入进程，MUST NOT 由多个进程共享追加同一文件。每条事件 MUST 含时间、级别、稳定 `event` 码、组件与进程实例信息，并在适用时含 `threadId`、`messageId`、`intervalId`、`reportId` 等领域标识；自由文本不得作为唯一事件标识。

#### Scenario: Several long-lived processes produce independently parseable logs
- **WHEN** 同一个 DSH 插件与 hub 同时服务两次派工创建的两个不同 hub-managed thread，各自有一个 PI worker 运行并写诊断
- **THEN** 每个进程实例写自己的 JSONL 文件，每行可独立解析为带 `event`、组件、进程实例与时间的结构化事件，没有跨进程追加或截断其他进程的行；日志可按各自 correlation／thread 标识区分两次派工

#### Scenario: Event codes are stable keys for assertions and diagnosis
- **WHEN** 一次派工从接受进入报告交付阶段
- **THEN** 相关日志使用稳定事件码与结构化字段表达阶段，不要求消费者解析中文或英文自由文本才能识别事件

### Requirement: Correlation ID links one operation across process boundaries
外部操作进入系统时 SHALL 创建或接收一个项目自有的 `correlationId`，随 DSH↔hub↔bridge 的请求、响应与关联事件传播，使同一派工与报告路径上的结构化诊断可按该 ID 串联。该标识 MUST 只是本地因果关联，不要求 W3C tracing、span 树、OpenTelemetry 或网络上报。

#### Scenario: One delegation is traceable across DSH, hub, bridge, and report
- **WHEN** 一次 `pi_delegate` 调用经过 DSH 插件、hub、PI bridge 并最终触发报告投递
- **THEN** 这条路径上的关联诊断事件共享同一个 `correlationId`，并同时保留各自适用的 `threadId`、`messageId`、`intervalId` 或 `reportId` 标识，离线日志可被串联还原

### Requirement: Diagnostic payloads are allowlisted, bounded, and never copies of sensitive content
诊断调用点 SHALL 只传有界事件字段与安全摘要，采用白名单式构造。日志 MUST NOT 包含完整 prompt、任务正文、模型输出、Shared thread log 正文、工具原始参数或输出、文件内容、原始 PTY 字节、环境变量对象、配置对象或 PI 凭据；常见凭据键的 redaction MUST 作为第二层防线。意外异常 stack 只可进入受本地权限保护的诊断文件，不能由边界返回给 DSH 或模型。

#### Scenario: Task and PTY contents do not appear in logs
- **WHEN** 一个包含敏感标记的任务经 DSH 注入 PI，PTY 与模型输出也包含该标记
- **THEN** 各进程诊断日志只含关联标识、事件码和有界元数据，不包含该原始标记、任务正文、模型原文或 PTY 字节

#### Scenario: Debug level does not relax content restrictions
- **WHEN** 运维人员为某个组件显式开启 debug 级别
- **THEN** 该组件记录更详细的事件元数据，但仍不记录 prompt、消息正文、凭据、工具原始输出或原始 PTY，也不把本地 stack 回传给模型

### Requirement: Diagnostic levels and retention are explicitly bounded
诊断默认级别 SHALL 为 `info`；debug MUST 只能通过配置或单次 CLI 开关按组件显式开启。日志 MUST 按大小轮转，默认单文件上限 5 MiB、保留 3 个文件，旧进程日志默认 7 天后清理，并对整个诊断目录设总量上限，防止长期 worker 或多次启动无限增长。

#### Scenario: Verbose output cannot grow diagnostic storage without bound
- **WHEN** 测试注入超过轮转阈值及保留时限的诊断事件或旧进程文件
- **THEN** 单个活动文件不超过 5 MiB，保留的活动及轮转文件不超过 3 个，超过 7 天的旧文件被清理，诊断目录不越过配置的总量上限

#### Scenario: Debug is opt-in per component
- **WHEN** 系统在没有任何 debug 配置或单次 CLI 调试开关时正常运行
- **THEN** 各组件以 `info` 或更高的默认级别过滤事件，debug 事件不出现在诊断文件中

### Requirement: Human-readable CLI output is separate from machine logs and TUI control
终端 attach 客户端 SHALL 把人类可读的致命错误或状态提示显示在不会破坏原生 TUI 的位置，并保持 stdout 上的终端画面数据纯净。它 MUST NOT 把诊断日志写入正在运行的 TUI 输出流；常规 attach 仅在调试或故障需要时落诊断文件，所有静默失败 MUST 至少产生一个结构化失败结果或诊断事件。

#### Scenario: An attach failure is visible without corrupting the TUI
- **WHEN** attach 在连接前失败，或已在原生 TUI alternate screen 中遇到可报告错误
- **THEN** 用户看到可读的错误提示或退出后仍可读取的 stderr 信息，同时不向原生 TUI 的控制流插入日志文本；对应故障可在诊断文件中找到结构化事件
