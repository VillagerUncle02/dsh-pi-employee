# Hub is an on-demand per-user singleton, not an OS service

- **Status**: accepted (2027-01-01)
- **Context**: 第一版面向 Windows 单机单用户；系统服务、托盘或开机自启动会增加安装、权限与生命周期复杂度，而用户只在需要协作时使用 hub-managed workers。
- **Decision**: Hub 是按需启动的用户态单例，由 `dsh-pi` CLI 或 DSH 插件在发现它未运行时拉起，用本地锁与 IPC 防止重复实例。不提供 Windows Service、系统托盘或 boot autostart。已有 worker 或待送报告时，DSH 关闭不终止 hub；最终退出遵循已有显式 stop 与空闲策略。
- **Consequences**: 首个 change 的安装验收是本机仓库构建并链接到隔离 profile；公开 npm 发布、安装器、跨机器分发不属于前置条件。DSH 重启后如何重新发现正在运行的 hub 和原 thread 属于集成验收。
