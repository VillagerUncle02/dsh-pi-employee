# Native TUI attach has one controller; DSH steers out of band

- **Status**: accepted (2027-01-01)
- **Context**: 原生 PI TUI 只有一个输入光标和一组行宽。DSH 侧边栏终端、Windows Terminal、VS Code 终端可能同时附着同一后台 worker；若都直接发原始按键，双方会争抢编辑器内容与尺寸， Escape、方向键等也会互相干扰。但人仍希望从任意一个窗口接着操作，同时 DSH 能在不抢键盘的情况下继续补话。
- **Decision**: 同一 PTY-hosted worker 可有多个 TUI attach，但任何时刻至多一个 Controller，由它发送原始键盘输入并决定 PTY 尺寸；其他附着者实时只读。切换主控必须显式发起，旧 Controller 随即降为只读。DSH 的 `pi_delegate` / `pi_message` / `pi_cancel` 走 PI bridge extension 的结构化通道，不对应终端按键，也不是 TUI 输入竞争的一方。
- **Consequences**: PTY 宿主需维护后台虚拟屏幕、默认尺寸、Controller 交接与尺寸变更、只读重绘；在没有客户端附着时 worker 继续运行。第一版只在 Windows 验证 DSH 侧边栏终端、Windows Terminal、VS Code 集成终端；Linux/WSL 等其他平台后置。
