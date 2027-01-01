# Cancel withdraws the current DSH interval, including unsent DSH work

- **Status**: accepted (2027-01-01)
- **Context**: 如果取消只打断当前一次生成而先前排队的 `follow_up` 随后又自动执行，用户会认为取消失败。PI 内部队列能否撤回尚未实测。
- **Decision**: `pi_cancel` 取消当前 DSH interval 的待执行 DSH 工作：请求 PI abort 当前生成或工具；hub 撤回尚未交给 PI 的 DSH 来源 steer 与 follow_up；该 interval 最终记为 `aborted`，之后的新 `pi_message` 才开始新工作。人不归 DSH 所有的自排消息不被擅自丢弃。
- **Consequences**: 已交给 PI 内部队列的 DSH 消息不得预先假定可撤回。实现前必须对 PI 1.12.0 的 `ctx.abort()` 做运行契约测试；若无法可靠清除，必须调整 hub 的预投递策略，不能承诺实际不存在的取消语义。
