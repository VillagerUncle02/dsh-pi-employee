# Embedded SQLite stores durable hub state

- **Status**: accepted (2027-01-01)
- **Context**: PI thread registry、binding、inbox/outbox、消息去重、恢复水位和 Shared thread log 需要事务、唯一约束、稳定顺序与崩溃恢复。多份 JSON/JSONL 文件难以避免半更新；本地单用户 hub 也不需要外部数据库服务。
- **Decision**: 从第一版起使用嵌入式 SQLite 持久保存 hub 的上述状态。PI 自己的 session transcript 仍归 PI，诊断日志仍是独立文件而不是 SQLite 中的业务表。
- **Consequences**: 必须设计并验证 schema 迁移、备份/恢复、崩溃一致性和单写入者约束；具体 SQLite driver 与迁移机制后续决定。
