# terminal-attach Specification

## Purpose

定义 `dsh-pi attach` 对 hub 持有的同一原生 PI TUI 的终端查看与控制契约，使晚到者看到真实当前画面，并且多窗口不会争抢输入或尺寸。

## Requirements
### Requirement: Attach presents the current native TUI screen
`dsh-pi attach <thread_id>` SHALL 连接到该 thread 当前活着的 hub-managed worker 的 PTY，并在终端中渲染真实原生 PI TUI 的当前屏幕与后续实时输出。晚到或重连的客户端 MUST 从当前有效屏幕状态开始显示，不得只显示事件摘要、从空白等待下一次重绘或把无界历史输出当屏幕回放。Hub SHALL 为每个 attach 客户端使用有界的待发送队列并遵守 socket 背压；持续不消费输出的慢客户端 MAY 被断开并收到有界诊断，重连后取得新快照，但 MUST NOT 阻塞 PTY 消费、虚拟屏幕更新或其他客户端。

#### Scenario: Late attach reconstructs the current screen
- **WHEN** worker 已在后台运行并产生原生 TUI 输出，此时第一个 attach 客户端连接
- **THEN** 客户端显示与当前 worker 屏幕状态一致的原生 TUI（包含可见文本、布局和编辑器状态），并继续接收实时更新

#### Scenario: Reconnect restores after transient client disconnect
- **WHEN** 已显示 TUI 的客户端断开后重新 attach，而 worker 仍在运行
- **THEN** 新连接重新得到当前完整屏幕，原有可见状态与未提交编辑器文本不丢失，不需重启 worker

#### Scenario: Slow observer cannot exhaust hub memory or block others
- **WHEN** worker 持续产生大量输出，一个 Observer 停止读取 socket，而另一个客户端继续正常消费
- **THEN** 该 Observer 的待发送数据达到明确上限后被 hub 断开并记录有界诊断，另一个客户端仍收到有序实时输出，worker 与虚拟屏幕继续工作；慢客户端可重连取得新快照

### Requirement: At most one Controller may send raw keyboard input and resize
对同一 PTY-hosted worker，任意时刻 SHALL 至多有一个 Controller 被允许发送原始键盘输入并决定 PTY 的行列尺寸。第一个取得控制权的客户端成为 Controller；已有 Controller 时新客户端默认只读。DSH 经 bridge extension 注入的结构化消息不属于原始键盘输入，不受 Controller 限制。

#### Scenario: First client controls and a later client defaults to read-only
- **WHEN** 无 Controller 时客户端 A attach，随后客户端 B 也 attach 且未请求接管
- **THEN** A 是 Controller，可以向原生 PI 编辑器发送按键；B 是 Observer，只接收屏幕更新

#### Scenario: Controller input reaches PI and structured DSH input still works
- **WHEN** Controller 在真实 TUI 中输入字符并提交，而 DSH 又经 extension 注入一条独立结构化消息
- **THEN** 原生 PI 收到人的真实键盘输入，结构化消息也经官方输入管线进入同一个 PI 会话；两者不因输入归属互相丢弃或伪造

#### Scenario: Controller resize is observed in order by other clients
- **WHEN** Controller 请求一个新的有效 rows／cols，hub 已调整 PTY 与虚拟屏幕尺寸
- **THEN** 所有已附着客户端按序收到携带新 rows／cols 与 mirror `seq` 的 `terminal.resized` 控制事件；之后的输出和新快照按新尺寸解释，旧尺寸快照不被当作新尺寸状态

### Requirement: Observer clients are read-only
除当前 Controller 外的 Observer MUST NOT 修改 PI 输入、终端尺寸或 worker 生命周期；hub MUST 拒绝 Observer 的原始输入与 resize 请求，且不得把被拒内容写入 PTY 或改变屏幕。

#### Scenario: Observer cannot type into the TUI
- **WHEN** Observer 发送任意原始键盘输入，包括 Escape、方向键或普通字符
- **THEN** hub 拒绝该输入，PI 编辑器内容与屏幕状态保持不变，Controller 仍保持唯一控制权

#### Scenario: Observer cannot resize the PTY
- **WHEN** Observer 请求改变终端 rows／cols
- **THEN** hub 拒绝该 resize，PTY 尺寸仍由当前 Controller 或无人附着时的虚拟尺寸决定

### Requirement: Controller handoff requires an explicit takeover
控制权 SHALL 只能通过显式接管从当前 Controller 转移给另一名已附着客户端。接管成功后旧 Controller MUST 立即降为 Observer，其后续输入与 resize 被拒绝；新 Controller MUST 获得键盘输入和尺寸决定权。

#### Scenario: Explicit takeover demotes the previous controller
- **WHEN** Controller A 正在输入，已附着的客户端 B 显式请求接管且成功
- **THEN** B 成为唯一 Controller，A 立即只读；A 之后的输入和 resize 被拒，B 的输入能够到达 PI，且 worker 不重启

### Requirement: Detach does not stop the worker or lose its screen
关闭窗口、断线或 Controller 按 detach 快捷键 SHALL 只结束该客户端的附着；释放的 Controller 角色可由后续显式接管或首获客户端取得。所有客户端都 detach 后 worker MUST 继续运行，hub MUST 保留当前虚拟屏幕与编辑器状态，直到收到独立于 attach 的显式停止或 PI 自己退出。

#### Scenario: Controller detaches and worker keeps running
- **WHEN** Controller 的 attach 客户端退出或被执行 detach 操作，且没有其他客户端附着
- **THEN** attach 客户端正常退出并释放控制权，PI worker 与 hub 仍存活，后台任务继续，之后重新 attach 可看到包含此前输入的当前 TUI 状态
