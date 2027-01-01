# Diagnostic logging is local-first and does not emit telemetry by default

- **Status**: accepted (2027-01-01)
- **Context**: Diagnostic log 用于本地排障与运行审计，Shared thread log 用于协作发言和任务事实，两者不能混用。hub 的安全边界是本机 IPC，不监听网络；默认把运行数据发给外部日志、metrics 或 tracing 服务会扩大隐私与故障面。
- **Decision**: 第一版以本地诊断日志和本地状态为可观测性基础，不默认外发日志、metrics 或 tracing，也不引入依赖远端 collector 的 OpenTelemetry 架构。未来可提供由用户显式触发、内容可审阅的本地诊断包。
- **Consequences**: 诊断能力优先保证单机可还原因果链；任何导出必须保持显式且可审阅。日志库、格式、落盘位置、轮转、保留和脱敏在后续决定。
