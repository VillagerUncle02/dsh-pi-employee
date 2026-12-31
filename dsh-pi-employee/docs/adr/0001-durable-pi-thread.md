# Durable PI thread outlives the worker runtime

- **Status**: accepted (2027-01-01)
- **Context**: 每一方都有自己的持久 session，但活进程会被关闭、升级或重启。把活着的 worker 当成关系本身，会让 DSH 重开后认不出原 PI，也会让待送通知和在途工作无声消失。
- **Decision**: 持久保存 PI thread（DSH session ID、PI session ID、cwd、归属方式、标签、inbox/outbox），把活着的 worker 当作它可替换的 incarnation。DSH 重开原会话时能认出自己名下的 thread；hub-managed thread 由 hub 在需要时用原 PI session ID 冷恢复。human-owned thread 永不自动启动替代进程，只在人重新打开原 PI session 时重新附着。人可显式 Takeover 转成 hub-managed。被重启打断的在途工作标记为 interrupted，不自动重跑工具或消息。
- **Consequences**: hub 需要持久状态和带 id 的去重投递；thread 的身份不随 PID、worker_id 或一次 DSH 进程存在。恢复上下文与重试副作用是两件事，后者始终由 DSH 或人显式决定。
