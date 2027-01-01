# Unshare revokes DSH sharing without stopping PI

- **Status**: accepted (2027-01-01)
- **Context**: v0.4 曾写 DSH 的在途 interval 以 revoked／aborted 收束，但未明确 PI 本身是否继续。收回共享以恢复私聊与立即停止工作是两件事。
- **Decision**: 人执行 unshare／revoke 时只撤销 DSH 的绑定、控制与后续报告，不自动 abort 或杀掉 PI。PI 继续由人通过 TUI 操作，DSH 当前 interval 以 `revoked` 结束且不再收到该 thread 后续内容。要立即停止 PI，需人在 TUI 显式 abort 或使用取消机制。
- **Consequences**: revoke 不产生隐式中止副作用；绑定撤销后，人类发言、PI 输出与后续任务继续保留在本地 PI／thread 记录中，不发送给已撤销的 DSH session。
