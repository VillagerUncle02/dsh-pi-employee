# Opt-in PTY-hosted human TUI; managed work survives DSH detach

- **Status**: accepted (2027-01-01)
- **Context**: 完整原生 TUI 需要真实的 TTY。普通手动启动的 PI 已经拥有调用终端的 TTY，足够人直接操作并接收 DSH 经 extension 发来的结构化消息；而多终端附着和关窗后后台继续运行，只有在启动时就由 hub 持有 PTY 才能做到。另一方面，DSH 派出的长任务不应因为 supervisor 暂时退出而被中途杀掉。
- **Decision**: 普通 `pi` 保持直接终端下的 human-owned 生命周期，不需要新入口；需要多终端完整 TUI 附着或关窗后继续运行的人显式使用 `dsh-pi tui`，它在 hub PTY 中运行原生 PI TUI，但归属仍是 human-owned，关闭最后一个附着只是 detach，只有显式停止或 PI 自己退出才结束，hub 不负责冷恢复它。hub-managed worker 在 DSH 退出后继续执行在途任务并持久保存报告；在 DSH 离线且 worker 已 idle 后按可配置 grace/TTL 正常关闭进程，thread 与 PI session 一直保留到显式删除，下一次需要时按 Q1 冷恢复。电脑重启后的在途状态是 interrupted，不自动重跑。
- **Consequences**: 必须区分附着断开、进程退出、thread 删除和 DSH 会话关闭四种生命事件。`dsh-pi tui` 的关窗即 detach 与普通 `pi` 的关窗即结束是两套有意不同的语义，UI/文档必须明示当前模式。托管进程的资源回收只能针对 DSH 离线后已 idle 的 worker，不能打断在途工作。
