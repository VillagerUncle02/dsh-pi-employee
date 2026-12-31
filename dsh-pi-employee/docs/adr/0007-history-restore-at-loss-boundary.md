# History restore happens at the first model request after a real context loss

- **Status**: accepted (2027-01-01)
- **Context**: DSH 与 PI 在一轮任务内会发多次模型请求，原生 compaction 与 billion-context 增量折叠都可能在工具返回后发生，随后同一轮继续工作。若等下一个用户 turn 才补共享历史，参与者会带着残缺摘要干完后半段；若每次上下文变化都补，尤其 billion-context 反复折叠时会重复注入、token 反增甚至压缩循环。
- **Decision**: 自动回填模式正式称为 `after-context-loss`，默认 `off`。启用后，每个参与者的历史回填挂在实际丢失共享对话后的下一次 LLM 请求之前：同一轮还有请求就在同一轮带上，不再额外叫醒；若已无下一请求则顺延到下次激活的首次请求。回填是只读、带来源与时间的历史资料，不是新 user 消息、不进 Shared thread log、不触发完成通知。若最近窗口仍在该请求的可见上下文，就不重复给；每次上下文丢失每参与者至多自动一次，回填块再次被折叠不循环触发。PI 原生 compaction 用 `session_compact` 标记并由每次 LLM 请求前的 `context` 附带资料；billion-context 和 DSH 侧必须分别验证可靠丢失信号与请求级注入点，验证前保持按需，不能伪造 user turn。
- **Consequences**: 需要每参与者保存 pending restore、已注入消息 ID/水位和预算状态；回填必须在后续请求里保持有效直至该边界结束，而不只是一次调用闪现。billion-context 的增量折叠不是单一 compaction 事件，若没有可靠信号则该侧自动模式保持不可用，按需工具不受影响。配置：`historyRestore.dsh` 与 `.pi` 各自有 `mode`、`recentMessages`、`maxChars`；`every-turn` 仅可作不推荐的进阶选项。
