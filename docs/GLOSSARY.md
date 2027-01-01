# DSH × PI 协作

这个 context 描述 DSH 如何把 PI 当作可被 DSH 与人共同监督的执行者。它区分持久对话、活进程和二者之间的长期关系。

## Language

**DSH session**:
DSH 持久保存的一段 lead agent 对话，拥有自己的 session ID，重启后可由用户重新打开。
_Avoid_: 会话（不注明归属时）

**PI session**:
PI 自己持久保存并以 JSONL 记录的一段对话；它属于启动时的工作目录，进程退出后仍可用原 ID 恢复。
_Avoid_: worker、DSH 对话

**PI worker**:
当前活着并服务某一个 PI session 的 PI 进程，可以是原生 TUI 或 RPC 模式。它是可消失的运行时，不等同于对话本身。
_Avoid_: 用 worker 指代持久关系或历史记录

**PI thread**:
一个 DSH session 与一个 PI session 之间的持久协作关系，记录工作目录、归属方式、标签及未送达消息。它从一个 worker 开始，也可以在 worker 消失后以休眠状态存在。
_Avoid_: binding、连接、DSH session

**Binding**:
当前一个活着的 worker 正附着到某个 PI thread 并由某个 DSH session 持有的独占关系。它是可撤销的运行时状态，不是持久身份。
_Avoid_: 用它指代 PI thread 本身

**Hub-managed**:
PI thread 的归属方式之一：hub 被允许按该 thread 保存的 PI session 启动、停止和冷恢复它的 worker。
_Avoid_: DSH-owned（归属在 thread，不在某次 DSH 进程）

**Human-owned**:
PI thread 的归属方式之一：它的 worker 只由人在终端启动和结束，DSH 可以按授权监督和发消息，但不能为了唤醒它而另起进程。
_Avoid_: 共享 PI、外部的

**Takeover（接管）**:
人明确授权把一条 human-owned 的 PI thread 改为 hub-managed，从此允许 hub 冷恢复其 worker。DSH 自身不能发起或代替人完成接管。
_Avoid_: 自动恢复、认领

**PTY-hosted worker**:
运行原生 PI TUI、但其终端由 hub 持有的 PTY 的 worker，而不是直接占用用户打开的那个终端的 TTY。归属方式决定谁能启动和停止它，与是否 PTY-hosted 是两个维度。
_Avoid_: 无头 worker、RPC worker

**TUI attach（附着）**:
一个终端客户端连接到 hub 的 PTY，显示并可能操作其中那个原生 PI TUI。附着是进入已有 worker 的窗口，不是新开一个 PI session。
_Avoid_: 镜像事件流、resume

**Controller（主控）**:
当前唯一被允许向 PTY 发送原始键盘输入并决定终端尺寸的 TUI attach 客户端。其他附着者只读；DSH 经 extension 注入的消息不属于原始键盘输入，不受 Controller 限制。
_Avoid_: 管理员、owner

**DSH interval（DSH 工作轮次）**:
被一个 DSH session 见证的一段连续 PI 忙碌周期：从开始处理输入，到 PI 经 `agent_settled` 回到 idle 并结算一次终态报告。期间无论由 DSH、人还是 PI 自身推进，都属于同一个 interval；取消只撤销其内 DSH 来源的待执行工作。
_Avoid_: 把每次模型生成、每个工具调用或整份 PI session 当成一个 interval

**Human attention required（需人处理）**:
Hub-managed PI worker 因尚未解决的 project trust 或需要人回答的 extension 对话框而等待人工处理的状态或控制通知。它不是 failed 或 completed，也不授权 DSH、hub 或 bridge 代替人确认；无法可靠识别的第三方提示不能被宣称已自动检测。
_Avoid_: 自动批准、把等待人工当成正常进度、直接记为 failed

**Shared thread log（共享聊天室）**:
每个 PI thread 独有一份由 hub 持久保存的追加式记录，包含 DSH、PI 与人之间可见的发言及任务级系统事件，独立于任何一方的模型上下文与原生 transcript。
_Avoid_: 群聊上下文、压缩摘要、PI session 文件

**Diagnostic log（诊断日志）**:
系统为本地排障与运行审计产生的运行事件记录，与承载协作发言和任务事实的 Shared thread log 是两类数据。它有独立的受众、内容和保留策略，不作为协作发言自动进入模型上下文。
_Avoid_: 把 Shared thread log 简称为日志、把诊断日志当作聊天室

**History restore（历史回填）**:
把共享聊天室的一段有界旧记录重新放入某个参与者的当前上下文。按需读取是显式工具调用；自动回填是否发生、在哪些边界发生、最多带多少条由配置决定，不是聊天室的固有行为。
_Avoid_: 自动注入（未说明边界与预算时）、自动记忆
