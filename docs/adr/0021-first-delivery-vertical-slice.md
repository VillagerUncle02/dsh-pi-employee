# First delivery is a delegated-worker vertical slice

- **Status**: accepted (2027-01-01)
- **Context**: v0.4 覆盖 hub、DSH 插件、PI bridge、attach、skills、聊天室、自动回填与多种归属方式；若全部塞进一个 OpenSpec change，首个可演示结果过晚且任务面过大。
- **Decision**: 把 v0.4 拆成多个 OpenSpec changes。第一个 change 只交付一条纵向最小闭环：真实 DSH 插件工具 `pi_delegate` 接收文本，为新任务创建 hub-managed thread，hub 在 ConPTY 中启动真实原生 PI TUI 和 bridge extension，extension 接收任务，最小 `dsh-pi attach` 可查看并控制该 TUI，PI 经 `agent_settled` 收工后 hub 持久生成报告并用 `followup` 唤醒原真实 DSH session。该切片从第一天包含 SQLite 持久与去重、显式错误结果、基础结构化诊断日志。
- **Consequences**: 首 change 不包括 `pi_skills` 与刷新、`pi_message` 的 steer/follow_up 进阶语义、人工干预事件、`pi_cancel`、`pi_history`、human-owned `pi`／`dsh-pi tui` 认领、Takeover、unshare、自动 History restore、billion-context 适配与专属面板，它们按能力分成后续 changes。首 change 必须实测真实 DSH 工具上下文取得 session、后台报告定位到原活 session，以及 DSH 重开后的待送唤醒；自建 probe Agent 的原型结果不能替代这些验收。
