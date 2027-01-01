# Production local IPC uses authenticated Windows named pipes only

- **Status**: accepted (2027-01-01)
- **Context**: 原型的 loopback NDJSON HTTP 只用于验证 PTY；生产设计要求 hub 不监听网络。HTTP 会额外引入端口、loopback 防火墙与令牌生命周期问题，与本地桌面插件威胁模型不匹配。
- **Decision**: 正式本地 IPC 使用 Windows named pipes，按当前用户隔离，并以受限 ACL 与本地令牌认证；协议带版本。Hub 不监听任何 TCP 端口。控制请求、事件与终端流可使用同一套带消息类型的 framed 协议或独立 pipe，具体帧格式在设计阶段确定。
- **Consequences**: 未授权客户端必须无法读取线程、控制 PTY 或 resize；协议不兼容时明确拒绝而不是猜测。首个 change 只实现最小闭环所需消息，但安全与版本握手从第一天就存在。
