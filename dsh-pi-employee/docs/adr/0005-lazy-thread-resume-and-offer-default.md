# Dormant threads resume lazily; dsh-pi tui is offered by default

- **Status**: accepted (2027-01-01)
- **Context**: 重开 DSH 会话时应恢复此前的关系与未读事实，但为所有休眠 thread 立即启动原生 TUI 进程会产生无端资源开销和对话唤醒。两个人工 TUI 入口的默认隐私也不应相同：普通 `pi` 未表达与 DSH 协作的意图，`dsh-pi tui` 则是为可附着与 DSH 协作专门选择的入口。
- **Decision**: DSH 重开原会话即恢复其 PI thread 注册关系。有未送达报告或中断的在途任务时主动通知 DSH 一次；健康空闲的休眠 thread 不提前拉起进程，下一次派工或发消息时按稳定 thread ID 透明冷启动并沿用原 PI session。`dsh-pi tui` 启动的 human-owned thread 默认 available 可由 DSH 发现和认领，提供退回私有/收回共享的开关；普通 `pi` 默认私有，需显式共享。
- **Consequences**: DSH 工具以稳定 thread ID 寻址，worker/PID 只是运行时。空闲恢复与在途恢复必须区分；已交付且空闲的上下文恢复不能伪装成新用户输入来白白唤醒 DSH。隐私默认取决于入口，UI 与工具必须如实显示 thread 是否 available。
