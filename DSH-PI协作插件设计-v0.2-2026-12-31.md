# DSH × PI 协作插件设计（v0.2）

日期：2026-12-31　状态：历史草案。

> **基础架构已被 [v0.3 设计](DSH-PI协作插件设计-v0.3-2026-12-31.md) 继承并扩展。** v0.3 在常驻 worker 与多端连接之上加入结构化 PI skill 发现和规范调用；v0.2 保留作演进记录。

> 本版补充并取代 [v0.1 的一次性外部 subagent 方案](DSH-PI雇员插件设计-2026-12-31.md) 中“PI 只是无头、一次派工换一份报告、不可续聊”的核心定位。v0.1 的环境事实、协议处理和验证思路仍可参考。

## 1. 结论：从“一次性派工”改为“常驻员工 + 多端连接”

目标不再只是把任务从 DSH 送到 PI，而是让**一个活着的 PI 工作现场同时被 DSH 和人看见、共同指挥**。因此核心从“直接把 PI 当 external subagent 启动”改为三件套：

1. **PI Hub**：一个本机常驻的轻量 broker。它知道有哪些活着的 PI worker，谁绑定了它，消息往哪里投，进度事件发给哪些终端，以及哪个 DSH 在等这次收工。
2. **PI bridge extension**：注入到每个要接入的 PI 进程里的 extension。它在 PI 进程内部观察事件，也通过 PI 官方 extension API 把远端消息送进正在运行的 PI。
3. **DSH 插件 `dsh-pi-employee`**：给 DSH 提供派工、追加指示、查看 worker、取消等工具；把 hub 送来的收工报告作为 DSH 的新输入唤醒它。另带一个终端客户端 `dsh-pi attach`，用于从 VS Code 终端、Windows Terminal 或 DSH 侧边栏终端进入会话旁观和发言。

三者关系不是 DSH 挂一个循环等 PI。DSH 调完工具就结束本轮或接着监督；hub 和 extension 一直在线；收工或故障由 hub 推回 DSH。

## 2. 人在这套系统里的位置

- **原生使用不被替代。** 你仍然可以在 VS Code 或 Windows Terminal 直接运行普通 `pi`。装了全局 bridge extension 后，它仍是你熟悉的 PI TUI；需要时执行一个命令把此会话开放给 DSH。原生输入、工具渲染、slash commands、回退/分叉都保留。
- **DSH 派出的 PI 也必须可旁观。** hub 启动的后台 worker 虽然走 RPC（无原生 TUI），但会持续把结构化活动发布到 hub；你在任意终端运行 `dsh-pi attach <worker>` 就能看见它正在说什么、调什么工具、读写了哪个文件、跑了什么命令、是否重试/压缩，并能直接给它发消息。
- **可旁观不等于可替代原生 TUI。** attach 客户端是事件流上的终端对话/活动视图，不是把原生 PI TUI 的 PTY 画面镜像出来。用原生 PI 可得到完整 TUI；attach 面向“看正在干什么、喂一句话”，不承诺实现 `/tree`、自定义 TUI 表单等原生交互。
- **人始终是所有者。** 手动启动的 PI 进程归启动它的终端所有，DSH 和 hub 都不能因解绑、重启或取消任务而杀掉它。人可在任何时刻对 DSH 共享的 PI 直接说话、打断、收回共享。DSH 是业务上的领导者，不是操作系统上的所有者。

## 3. 可行性依据

### PI 确实有两块现成能力，但组合起来需要我们做桥

本机 PI `1.11.0` 的随包文档与分发代码支持：

- **扩展可以在运行时往会话里送消息。** `pi.sendUserMessage(content, { deliverAs })` 发送真实 user message，像用户输入一样进入 transcript，空闲时启动新 turn，流式中必须用 `deliverAs: "steer"` 或 `"followUp"`。`pi.sendMessage(customMessage, { deliverAs, triggerTurn: true })` 可发带自定义类型、可注册 TUI renderer 的 message。
- **扩展能观察完整工作现场。** 可监听 `tool_execution_start/update/end`、`tool_result`、`input`、message/turn 事件和 `agent_settled` 等；官方文档明确 `agent_settled` 才是最终空闲信号，`agent_end` 之后仍可能有 retry、compaction 或 queued work。
- **扩展可在用户级全局加载。** 用户级 extension 对所有 cwd 生效；命令行 `--extension` 也能只给某个 PI 进程加载。因此手动开的 PI 和 hub 启动的 PI 可以加载同一座桥。

但 PI **没有文档化的“第二个终端 attach 到某个正在运行的 TUI 进程”协议**。`--continue`、`--resume`、`--session <path|id>` 是用已有 JSONL 记录开一个新进程，不等于多客户端实时共享同一个活会话；文档也没有承诺两个 PI 进程同时写同一 session file。所以不能把设计建立在“用户再 `pi --session` 就跟上原生进程互通”之上，必须由 bridge extension 提供活会话内的多端入口。

### DSH 侧

DSH `0.4.0-rc.1` 的 external subagent provider 只有单向收工回报，明确不可续聊；用它做一次任务可以，做持续监督不够。新方案要在插件内管自己的 worker registry 和消息投递。DSH 内建收工通知是把一条带明确 source 的 user message 投进父 agent inbox，父空闲时唤醒、忙时排队或 steer；自建通知层要按同样语义实现并做真实集成验证。这是 rc 内建行为，兼容风险需封装在 DSH 适配层里。

## 4. 总体结构

```text
  VS Code 终端 ── 普通 pi TUI（含 bridge extension）──┐
  Windows Terminal ── 普通 pi TUI（含 extension）───┤
  DSH 侧边栏终端 ── 普通 pi TUI（含 extension）───┤
                                                     ├── 本机 IPC ──► PI Hub
  任意终端 ── dsh-pi attach <worker> ────────────────┤               │ registry / router / journal
                                                     │               │ spawn / lease / outbox
  hub 托管的后台 worker：pi --mode rpc + extension ────┘               │
                                                                       │
  DSH lead ── pi_delegate / pi_message / pi_list / pi_cancel           │
              └──── dsh-pi-employee 插件（另一个 hub client）◄──────────┘
                         ▲ 收工报告 / 故障通知 → DSH inbox 唤醒
```

**PI Hub 是独立本地进程，不寄生在 DSH host 里。** 否则手动开的 PI 在 DSH 关闭时无处注册，DSH 重启也会牵动所有工作会话。hub 只负责协调，不调用模型、不持有模型凭据；模型调用仍在各个 PI 进程内部完成。

**bridge extension 是每个 PI 进程里的代理。** 它启动时连 hub，注册会话快照；运行中把结构化事件发布给 hub；订阅自己的输入指令并调用 PI 官方 extension API 注入。它不把 DSH 工具定义给 PI，不改 PI 的 system prompt，也不替 PI 决定该干什么。

## 5. 实体与归属

### Worker

一个 worker 对应一个活着的 PI session/进程，具有稳定 `worker_id`，并记录：

- `pi_session_id`、`sessionFile`、`cwd`、PI model、启动方式（`tui` / `rpc`）、`pid` 仅用于诊断。
- `origin`：`hub_managed`（由 DSH 派工让 hub 启动）或 `human`（用户自己终端启动）。
- `status`：`starting` / `idle` / `running` / `waiting_input` / `stopped` / `failed`。`running` 覆盖 retry、compaction 等过程，直到 `agent_settled` 才回 idle。
- 绑定：`bound_dsh`（最多一个 DSH 会话 ID）或 `available`（人已将它开放，等 DSH 认领）。
- 最近活动摘要、最近一次收工报告、事件序号。

一个 worker 是一个上下文连续体。下次派工给同一个 idle worker 是往同一段 PI 上下文里继续，不会重开进程；每次“从忙到最终空闲”形成一个 settlement interval，对应一份给 DSH 的报告。

### 三种来源

1. **hub-managed**：`pi_delegate` 不指定已有 worker 时，hub 在目标 cwd 启动后台 `pi --mode rpc`（强制加载 bridge extension），自动绑定发起的 DSH 会话。适合 DSH 想新建一个员工去干活，不需要先有人在终端开 PI。
2. **人启动并开放**：用户在任意终端原生运行 `pi`，执行 `/dsh-pi share`（名字暂定；也可用封装命令启动并自动开放）。extension 向 hub 注册为 `human` worker；默认不开放，未开放时 DSH 看不到其内容。DSH 用 `pi_list` 发现后，用 `pi_delegate({worker})` 以原子方式认领空闲的它。
3. **DSH 侧边栏终端**：用户在 DSH 侧边栏终端敲 `pi` 并共享，与第 2 种完全同路，扩展自动知道它是当前 DSH 的可用 worker 时可优先展示；也可以不走原生 TUI，让 DSH 自己启动 hub-managed worker，再在侧边栏里 `dsh-pi attach` 看。

同一 worker 同时只能绑定一个 DSH 会话，避免多个领导者同时改同一上下文。人类不受这个 lease 限制，始终可直接输入和收回。绑定是双向确认的：DSH 必须收到 extension 的“已注册且可接收”确认，不能凭一个 PID 就认为可派。

## 6. DSH 的工具面

模型只学四个动作，不把它们做成轮询接口：

| 工具 | 参数 | 语义与回执 |
|---|---|---|
| `pi_list` | 可选 `worker_id` | 列出本 DSH 可用的 worker：名称、id、cwd、来源、状态、是否已绑定自己、最近活动摘要。用来发现人类刚共享的 PI，也用来按需查看“它现在在干嘛”。 |
| `pi_delegate` | `description`、`prompt`；可选 `worker`、`workdir` | 派一个新的自包含任务。不指 worker：新建 hub-managed worker；指一个 idle 且可用/已绑定的 worker：在同一上下文开始新任务；指运行中的 worker：拒绝并提示改用 `pi_message`，避免把新任务悄悄混进当前工作。回执含稳定 `worker_id` 和“已接单”；不是完成结果。 |
| `pi_message` | `worker_id`、`message`；可选 `delivery: "steer" \| "follow_up"`，默认 `steer` | 给已有 worker 追加一句。它忙时排队进入当前上下文；它 idle 时直接开启新 turn。用于 DSH 监督中像人一样“顺便提一嘴”。回执确认消息已被 PI/hub 接受及投递方式；不保证 PI 已读到或照做。只能发给绑定给自己的 worker。 |
| `pi_cancel` | `worker_id`、可选 `reason` | 请求 PI abort 当前操作，保留 worker、会话历史与进程（人启动的 PI 绝不杀）。这是强操作，和“补一句话”分开。 |

DSH 完成一次派工后可以：直接结束本轮；继续用文件/终端/CUA 做自己的监督；或者调 `pi_message` 把新发现补进去。它不需要调用 `wait`、sleep 或轮询 `pi_list`。收工报告会自动进入 DSH inbox，像内置 subagent 完成通知一样作为新输入出现。

`prompt` 是 DSH 写的完整任务简报，仍归 DSH 决定是让 PI 查 Bug、写 OpenSpec 还是改代码。插件只加最小的来源标识和“最终答复会交给派发者，包含结果/证据/未解决项”的完成约定，不注入角色规划或 OpenSpec 模板。

## 7. 消息如何进 PI：观察与投递不是同一件事

### 观察

extension 把活动事件经 hub 广播给订阅者（终端 attach、DSH 插件状态缓存）。建议至少包含：

- assistant 可见文本与最终消息、用户/控制端输入；thinking 是否展示遵守该 PI 的显示设置，不单独抄进 DSH 模型上下文。
- tool call 开始/参数摘要/进度/结束与错误；对文件编辑显示路径和修改摘要，对 bash 显示命令与有界输出，让终端里能看出它改了哪里、跑了什么。真实文件内容仍以磁盘/VS Code/git 为准。
- retry、compaction、PI 自己的 extension 报错、等待交互等状态。

hub 为每个 worker 维护有界活动流供晚到的 attach 看当前现场；完整历史仍在 PI 自己的 session file。原始工具输出、思考、transcript 只给终端旁观和本地审计，**不自动灌进 DSH 的 LLM 上下文**；DSH 只收收工报告与必要诊断，想看细节自己用文件/git 工具读。

### 输入与送达语义

人原生 TUI 里直接打字走 PI 原生路径；DSH、attach 终端和人工“远程补一句”都经 hub → extension → PI extension API。extension 把外部来源的文本作为真实 user message 注入（带 `[DSH]` 等来源前缀或可渲染的 custom message，方案实现时定一种，但同一 worker 内统一），让它进入同一对话树并像人发消息一样被模型看到。

- 运行中默认 `steer`：在当前 assistant turn 及其 tool calls 做完之后、下一次 LLM 请求之前插入。它不是异步抢占，不能中止正在跑的 bash；长工具未完时会等它结束。
- `follow_up`：等当前这轮待办工作做完再送，适合“收尾时顺便把 X 也处理一下”。
- idle 时：直接作为新的 user turn 启动。
- 多个客户端同时发，hub 对每个 worker 定序、带消息 id，并在 extension/hub 接受后回执；原生 TUI 直接输入由 PI 自己排序。重复提交同一 id 不重复注入。
- 要立即停下是 `pi_cancel` / 原生 Esc abort，不是发一条普通消息。abort 保留上下文，之后可继续同一 worker。

人类即使在原生 TUI 里直接改了 PI 的方向，extension 仍把该输入及其造成的最终空闲发布给 hub；所以绑定期间 DSH 能知道人插了手、当前工作结果变了，不会拿一份过期预期继续。

## 8. 收工、报告与唤醒

extension 和 DSH 都只认 PI 的 `agent_settled` 为最终空闲边界，不拿 `turn_end`、`agent_end` 或某个工具返回充当完成。

1. worker 从 busy 进入 settled 时，extension 把 `aborted` 状态、最后一段非空 assistant 收尾文本、终态错误（若有）和事件序号交给 hub。
2. hub 若看到此 worker 绑定着 DSH，就把该 interval 的结果排进给该 DSH 会话的 outbox。无论这次 interval 最初由 DSH 派工、DSH 的 `pi_message`、人手动输入还是人回答 PI 引起，只要绑定仍在，DSH 都应知道它收工了；若只是人 private 使用、未共享/已解绑，不发 DSH。
3. DSH 插件的通知适配层把 outbox 里的项目转成 runtime-owned 的 user/notice message，按父 agent 的空闲/忙碌状态排队或 steer，触发/续上下一轮。实现方式要和 DSH 自己的 subagent settlement 一样可靠：空闲唤醒不丢失，忙时不硬打断当前工具，连续多个 worker 同时收工都有序送达。
4. 映射保守：正常 settled 且有非空最终文本 → completed + closing report；有错误终态/异常退出/协议丢链/正常收尾却无最终文本 → failed/incomplete + 有界 diagnostic；取消 → aborted。只有真正推回 DSH 才算送达，失败/离线进入未投递队列，不假装已唤醒。
5. closing report 给 DSH 上下文设有界上限（如 32 KiB 可配置），截断时显式标注并指向完整 PI session/本地日志。完整报告留在 hub/PI session 供人看。

DSH 被唤醒后的验收仍是它自己的事：读 diff、跑测试、读日志、必要时用 CUA 操作真实界面。插件不判通过，也不自动把 CUA 失败写回 PI。DSH 可以据此决策：`pi_message` 让同一个 PI 接着修、`pi_delegate` 让它开新任务、`pi_cancel`，或问用户。

## 9. 两条主线怎么走

**A. DSH 派工，人旁观并插话。** DSH 说“修这个 Bug 并按 OpenSpec 实现”，调用 `pi_delegate`；hub 启动 RPC worker w1 并提交简报，DSH 结束本轮。你在 VS Code 终端运行 `dsh-pi attach w1`，看到 PI 读文件、编辑、跑测试。你发现它改错模块，输入“别动导出层，只改适配器”——hub 让 extension 以 steer 送进 w1，PI 在下一模型步看到并调整；DSH 此时没被这些噪声打扰。PI 最终空闲，DSH 被报告唤醒，开始验收或进一步 `pi_message` 纠偏。

**B. DSH 边看边自动纠偏。** DSH 派工后继续做自己的检查；某个 lint/自动化把“PI 改了禁止修改的文件”作为事件交给 DSH。DSH 立刻调用 `pi_message(w1, "把 X 改回原样，那里不在范围内", steer)`，拿到 queued 回执后继续自己的事。消息不会新建 worker、不会清上下文、不会等 PI 结束；PI 跑完当前这步就读到并修正。最终仍只由一次 settled 报告收束。

**C. 人开的 PI 为 DSH 工作。** 在 VS Code/Windows Terminal 直接 `pi`，照常工作；需要时 `/dsh-pi share`。DSH 调 `pi_list` 看见 available 的 w2，调 `pi_delegate({worker:"w2", prompt})` 原子认领并派任务。原生 TUI 立即出现这条 user message；你可继续在原生界面看和插话。DSH 收到同一 worker 的回报。你执行 `/dsh-pi unshare` 后，DSH 失去控制，PI 进程和你的对话完全不受影响。

**D. DSH 侧边栏里启用。** 在 DSH 的侧边栏终端直接开 `pi` 并共享，就是 C；或者让 DSH 用 `pi_delegate` 启 hub-managed worker，再在侧边栏终端 `dsh-pi attach` 看。两种体验都覆盖，不要求用户预先选择唯一入口。

## 10. 终端 attach 的边界

`dsh-pi attach <worker>`（可带只读参数、也可多个终端同时看）通过本地 hub 连接：

- 启动时回放当前 interval 的关键活动和最近现场，然后实时追加；显示 worker 名、cwd、状态、模型、正在执行哪个工具、最近文件/命令。
- 输入一行并提交 → 经 hub/extension 注入，默认 steer；显示 accepted/queued 回执以及该消息随后是否出现在 transcript。
- 它只负责提交消息和旁观，不模拟方向键/鼠标，不把原始按键透传给另一个终端；不能替代原生 TUI 的 `/tree`、自定义表单等。完整原生体验请在终端直接开 PI。
- 对 hub-managed RPC worker，attach 就是它的主要人类窗口；对 human native-TUI worker，attach 是额外的远程旁观/插话入口，两个视图看同一 transcript。
- 人类想立即中止当前工作：原生 TUI 用 Esc；attach 可提供明确 `/abort` 或快捷键，经 `pi_cancel` 同路，和普通消息分开。

选择事件流而不是自己写 PTY/ConPTY 多路复用器，是因为要解决的是“看见活动并送消息”，不是克隆整套 TUI。PTY 镜像会引入终端状态同步、窗口大小、多个输入源争抢 stdin 等复杂度，也仍要 extension 提供 DSH 的结构化消息能力。若未来确实要求连原生 TUI 画面都远程镜像，可作为独立终端复用项目，不混进本插件核心。

## 11. 生命周期、解绑与故障

- **human worker 的进程寿命只归人的终端。** DSH 取消只 abort 当前 turn；DSH 退出/插件卸载/收回共享只解除绑定，绝不结束进程。
- **hub-managed worker 寿命归 hub + DSH lease。** 任务完成先保持 idle 供同一上下文继续；DSH 会话关闭、解绑或空闲超过可配置 TTL 后 orderly shutdown（PI session 已持久化供审计）。人 attach 只是旁观/插话，不会成为新的进程所有者；要长期保留可在原生终端自己启动 PI。
- **DSH 断开。** human PI 继续运行；hub 保留绑定与未送达 outbox 一段时间，同会话插件重连后补送，过期才释放。hub-managed worker 先给 grace，期限后停。消息/报告有稳定 id，重连去重。
- **extension 断链或 PI 异常退出。** hub 把 status 标 unknown/failed；在途 DSH interval 以 error/aborted 收束并带诊断，不自动重发可能产生副作用的消息或任务。是否重试由 DSH/人决定。
- **PI 被切换成另一个 session（如人执行 `/new`、`/resume`）。** 身份变了：旧绑定结束并通知 DSH，旧 interval 若未完成则失败/取消；新 session 重新注册，不把旧任务的回报误配到新上下文。compaction、retry、分支内正常继续不算换身份。
- **绑定中的人为输入。** 人可直接 steer/abort；DSH 会收到最终或取消通知。`/dsh-pi unshare` 立即撤销 DSH 后续控制，当前 interval 对 DSH 以 revoked/aborted 收束，不杀 PI。
- **交互式 extension 对话框。** 原生 TUI 由人当场回答；hub-managed 无头 worker 不自动批准。v0.2 可先按 v0.1 的 fail-closed 规则记录并让 RPC 侧取消，将来若需要把 `ctx.ui` 问题投给 attach/DSH，另做问题/回答协议，不用普通聊天消息冒充 UI 回执。

## 12. 本地通信、安全和不变量

- hub 仅本机同用户 IPC（Windows named pipe；其他平台 UDS），不监听网络。随机会话令牌存用户目录并限制 ACL，客户端握手证明身份；所有事件可能含代码/命令输出，按敏感本地数据对待，不写云。
- 安装分两步且明确可见：DSH 插件装进 profile；bridge extension 注册到 PI 用户级扩展（或只在使用 `dsh-pi run` 时注入）。extension 是受信任本地代码，拥有 PI 进程同等权限；PI 用户自行安装的其他 extension 也可能和它共存，不能假定对方无副作用。
- hub 启动的 RPC worker 默认 `--no-approve`，避免目标仓库项目 extension 自动加载；手动启动的原生 PI 遵循用户自己的 trust 选择，用户主动 share 才接入。无 sandbox 承诺：PI 仍能改当前用户能改的一切。
- 凭据仍只在 PI 自己的配置里；hub 与 DSH 插件不读取/复制 PI auth。
- 并发：不同 worker 独立；同一 worker 的消息按 hub 序号排队；同一 cwd 多个 worker 的写冲突没有文件锁/worktree 隔离，仍由 DSH 和人协调。
- DSH 的模型上下文只增有界报告/诊断；活动流、工具日志、思考、人的闲聊默认不进 DSH。这样既保留人的完全可见性，又不把 DSH 变成大日志垃圾桶。

## 13. 实施顺序与验证（尚未执行）

先把最小闭环做真，再做花哨 UI：

1. **协议与 extension 冒烟。** 针对真实安装 PI 1.11.0 验证：extension 同时能在原生 TUI 和 RPC 模式加载；能观察 `agent_settled` 与工具事件；idle/streaming 两种状态调用 `sendUserMessage` 的 steer/follow_up 语义符合文档。版本不匹配立即拒绝。
2. **本地 hub 与 worker registry。** 命名、注册、lease、单写者绑定、消息序号/去重、有界活动流、outbox。核心不依赖 DSH 或终端 UI，可先用测试客户端驱动。
3. **hub-managed worker + DSH 工具。** 跑通 `pi_delegate` 新启 worker → 真实 PI 完成 → 插件把报告送进 DSH → DSH 下一轮继续；空闲唤醒、忙时排队、错误不冒充完成。
4. **运行中追加与 DSH 自动化场景。** PI 在长工具/生成过程中，DSH 调 `pi_message`；验证不重启、不丢原上下文、当前 tool 结束后生效；`follow_up` 不早到；多个消息有序；`pi_cancel` 保留 worker。
5. **人工终端接入。** attach 对 RPC worker 实时看工具/编辑并成功 steer；原生 TUI worker `/dsh-pi share` 后 DSH 可发现、认领、派工、收到回报，`unshare` 后 DSH 失去控制且原进程存活。
6. **故障矩阵。** extension 断链、PI 崩溃、人 `/new`、DSH 重启、hub 重启、worker 在 DSH 忙时/空闲时完成、多个 worker 同时完成、报告含 U+2028/U+2029、超大输出、无最终文本、extension confirm；确认无假 completed、无重复投递、无被 DSH 杀死的 human PI。

需要用户确认的产品取舍：**DSH 新派出的后台 worker 用“事件流 attach 终端”观战和插话，而不是原生 PI TUI 的像素级镜像；想要完整原生 TUI 就由人在终端开 PI 后共享给 DSH。** 如果必须让 DSH 启动的每个 worker 也自带完整原生 TUI 并可多终端附着，需要追加 PTY 多路复用范围，成本与风险另计。
