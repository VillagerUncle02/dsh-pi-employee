# Pino-backed per-process structured diagnostic logs with correlation IDs

- **Status**: accepted (2027-01-01)
- **Context**: 诊断日志横跨 hub、DSH 插件宿主、多个 PI 进程和短命 CLI，必须能在单机还原跨进程因果链，又不能因 hub 不可用而整体丢失；共享文件多进程追加在 Windows 上也不可靠。
- **Decision**: 共享包定义项目自己的小 `Logger`／诊断事件接口，Pino 只作为 Node 后端实现，调用方不依赖 Pino API。每个进程实例写自己的 JSONL 诊断文件，不在进程间共享追加同一文件；hub 不是唯一日志汇聚点。CLI attach 默认只向用户显示人类可读错误，只有调试或故障需要时写诊断文件；日志绝不写入运行中的 TUI 输出流。每条机器事件包含时间、级别、稳定 `event` 码、组件、进程实例信息以及适用的 `threadId`、`messageId`、`taskId` 等领域 ID。外部操作进入时生成 `correlationId`，随 DSH↔hub↔extension 的请求／响应传播；它是项目自有的本地因果关联，不引入 W3C tracing、span 树或 OpenTelemetry。自由文本 `message` 只辅助阅读。
- **Consequences**: 测试和诊断依赖稳定事件码与结构化字段，不解析自由文本；失败时仍保留日志文件，所以日志实现自身不得成为业务操作的前置依赖。轮转库、目录路径和具体字段拼写在实现中固定。
