# Never answer human trust or confirmation gates automatically

- **Status**: accepted (2027-01-01)
- **Context**: PI 工具调用默认不逐次请求批准，但未解决 project trust 的 cwd 默认会询问；extension 也可通过 `ctx.ui` 对话框无限等待人工。若 hub-managed worker 卡在这些提示上，DSH 只看到 `running` 会误判进展。
- **Decision**: Hub、DSH 插件与 bridge extension 永不自动回答信任、确认、选择或输入对话框，也不模拟终端按键。对将新启动的 hub-managed worker，若目标 cwd 尚未按 PI 保存的策略解决 trust、按默认会询问，`pi_delegate` 在启动 worker 前明确拒绝并返回 `HUMAN_ATTENTION_REQUIRED`，提示人先用 PI 或 `dsh-pi tui` 解决信任。运行中凡 bridge 能可靠观察到的等待人工状态，向 DSH 报告 `human_attention_required`，不得用成功或普通进度掩盖。
- **Consequences**: 无法可靠识别的第三方 extension 对话框不虚假保证自动检测；任务如实保持 `running`，需要人 attach 处理。首 change 的真实宿主验收只覆盖已知行为的内置工具与 bridge 自身，不承诺任意第三方确认 UI 的识别。
