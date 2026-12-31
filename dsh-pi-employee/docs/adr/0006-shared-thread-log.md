# Shared append-only thread log lives in the hub

- **Status**: accepted (2027-01-01); automatic history restore policy accepted (default off; configurable)
- **Context**: DSH 与 PI 会各自 compaction、重启或切换 branch，原生 session 只保留各自视角，不能保证任一方长期知道双方共同说过什么、做过哪些任务决定。用户需要类似群聊的共享历史，但不想每轮把旧记录重新灌进模型。
- **Decision**: hub 为每个 PI thread 持久保存一份 append-only 的 Shared thread log，独立于 DSH/PI 的原生记录与模型上下文。记录 DSH→PI 的简报、纠偏、follow-up、取消及 skill 选择与 input；绑定期间人的发言、纠偏、中断；PI 可见文字回复与最终报告；以及任务开始/完成/失败/中断/重启打断/Takeover/分支切换等任务级系统事件。每条有稳定 id、时间、发送者、类型、内容、关联与送达状态。不记录 DSH 隐藏思考或未发消息，不抄 PI 思考、工具原始参数输出或文件内容。DSH 用只读 `pi_history`、PI 用 extension 注册的只读 `thread_history`、人用终端命令按需分页/搜索；读取结果只进入请求者当次上下文。默认不自动回填旧聊天内容。
- **Consequences**: 共享历史必须与原生 transcript、compaction 和 branch 解耦；它不能冒充新消息，也不能把历史中的指示当成当前授权再次执行。记录属于 thread：compaction/retry/reload/重启不清空；`/new` 或 fork/clone 的新 PI session 是新 thread、新日志；同一 session 的 `/tree` 只追加分支切换事件，不截断或重写历史；显式删除 thread 需确认并连带删除日志（可先导出）。自动回填若以后启用，应作为单独的 History restore 策略与预算配置。
