# Allowlist-based diagnostic logging with bounded retention

- **Status**: accepted (2027-01-01)
- **Context**: 本地诊断日志可能包含路径、标识和故障上下文，不能变成 prompt、聊天记录、PTY 或凭据的副本；无限增长的日志会拖垮长期后台 worker。
- **Decision**: 日志默认采用白名单式构造：调用点只传有界事件字段和安全摘要，不传完整消息对象、prompt、共享聊天室正文、模型思考、工具入参／原始输出、文件内容、PTY 字节、环境变量或配置对象。Pino redaction 作为第二层防线覆盖 authorization、cookie、apiKey、token、password、secret 等常见键，但不取代主策略。意外异常的 stack 只进入本地受限权限诊断文件；返回给 DSH 或模型的只有稳定错误码、类别和有界摘要。默认级别为 `info`，debug 通过配置或单次 CLI 开关按组件显式开启，且不解除敏感信息限制。默认单文件 5 MiB、保留 3 个文件；旧进程日志 7 天后清理，并设整个诊断目录总量上限。
- **Consequences**: 具备有限大小、有限时间、可关闭 debug、不可无限增长的验收要求。具体轮转实现、目录路径、配置项名称可后续固定；提高 debug 级别不得放宽内容白名单。
