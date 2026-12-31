# Hub-managed workers expose the native PI TUI through a PTY

- **Status**: accepted (2027-01-01)
- **Context**: 第一版曾提议 hub-managed worker 走 `--mode rpc`，人在 attach 客户端看简化的事件流。但用户明确指出完整原生 TUI 很重要：即使 PI 是 DSH 在后台派出的，也要能从 DSH 侧边栏终端或另一个 Windows Terminal 打开同一个真实 TUI，直接观察、操作、问 PI，而不只通过 DSH 转问；当没有 TUI 在前台时，后台也得先照常干活。
- **Decision**: hub-managed worker 一律运行原生交互式 PI TUI，由 hub 在 PTY（Windows 为 ConPTY）中持有。DSH 的派工、追加、取消仍走 PI bridge extension 的结构化 API，不伪造终端按键；人通过终端 attach 客户端连到同一 PTY，看到和操作的是原生 TUI。人自行启动的原生 PI 保留自己的 TUI；是否需要把它也从启动时托给 hub 以支持多终端附着，另由后续决定。
- **Consequences**: RPC 模式不再作为 hub-managed worker 的运行形态。hub 或其委托的终端宿主必须实现 PTY 生命周期、终端屏幕状态、附着会话、输入归属、resize、断线重连与清理；在后台无人附着时也必须有可用的虚拟终端尺寸并持续消费输出。完整 TUI 的可用性受真实 PTY 与终端兼容性测试约束，必须在 DSH 侧边栏终端和 Windows Terminal 中验证。
