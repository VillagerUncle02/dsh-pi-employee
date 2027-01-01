# First version ships on-demand history only

- **Status**: accepted (2027-01-01)
- **Context**: 原型只确认 PI 手动压缩时可观察 `session_compact` 与 `context`，没有验证真实请求级历史回填及持续有效；DSH 当前没有非持久请求级挂点；billion-context 与 DSH 0.4.1-alpha.1 的加载兼容性未验证。
- **Decision**: 第一版只交付共享历史的按需查询与导出，不交付 `after-context-loss`、`every-turn` 或 billion-context 自动适配，也不把尚未验证的模式暴露为可配置选项。
- **Consequences**: 自动回填与 billion-context 集成若以后需要，以独立 change 先验证、再决定是否启用；不能把持久 `inject` 或 user message 冒充请求级回填。
