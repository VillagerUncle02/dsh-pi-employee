# Use built-in node:sqlite behind a hub repository boundary

- **Status**: accepted (2027-01-01)
- **Context**: ADR-0010 已选定 SQLite；本机 Node v24.22.3 已只读验证内置 `node:sqlite` 可打开数据库并查询到 SQLite 3.54.1，无启动警告，导出包含 `DatabaseSync`、`StatementSync`、`Session` 和 `backup`。
- **Decision**: SQLite driver 使用 Node 内置 `node:sqlite` 的 `DatabaseSync`，不引入 `better-sqlite3` 等 native addon。所有同步数据库调用封装在 hub 的 repository 边界，不进入 TUI 渲染热路径；启用外键约束、合适的 WAL 与 busy timeout，状态迁移使用显式事务。schema 由版本化、只向前的 SQL migration 管理，不使用 ORM。
- **Consequences**: 避免 native addon 的 ABI 与打包成本；并发或长查询若阻塞 hub 事件循环，应先在 repository 内部调整或隔离，而不是把同步调用泄漏给其他组件。具体表、索引和迁移文件在实现 change 中确定。
