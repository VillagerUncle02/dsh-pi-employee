# DSH × PI 协作插件设计（v0.4）

日期：2027-01-01　状态：经 grilling 收敛的完整设计草案，尚未进入正式实现；版本基线已按 DSH 桌面 `0.4.1-alpha.1` 与 PI `1.12.0` 静态对齐。三个一次性原型已用本地脚本化模型/受控进程对受限路径做运行核对（见 §4、§7、§8、§10、§12、§16；真实模型、GUI 与产品验收仍未执行），未改变核心方案，只把已确认的约束合回本版。

> 本版整合并取代早期 v0.1–v0.3 草案（已从当前文档树移除）。决策记录见同目录 [GLOSSARY.md](GLOSSARY.md)、[ROADMAP.md](ROADMAP.md) 与 [ADR 0001–0027](adr/)；本次升级核对的一手证据、逐项结论与未验证项见 [升级影响研究](research/2027-01-01-upgrade-impact.md)。

## 1. 结论

做一个 DSH 的本地协作插件，把 PI 当作能被 DSH 与人共同监督的原生执行者。系统由四部分组成：

1. **PI Hub**：独立的本地协调与终端宿主。它持久保存 PI thread、共享聊天室和待送事件，协调独占绑定，并持有 hub-managed worker 的 PTY。
2. **PI bridge extension**：跑在每个接入的 PI 进程里，向 hub 发布目录与事件，并把 DSH 的结构化消息、技能调用、取消注入 PI 官方接口；还给 PI 一个只读历史工具。
3. **DSH 插件 `dsh-pi-employee`**：提供发现、技能查询、派工、补话、取消、回看历史等工具；把收工报告、人工干预等事件可靠地变成 DSH 的新输入——普通报告用 `followup` 排队，紧急人工控制用 `steer` 在下一个 step boundary 优先，不抢占正在生成的响应，也不用持久 `inject` 冒充临时资料或唤醒通知。
4. **终端附着客户端 `dsh-pi attach`**：像连接终端多路复用器一样，从 DSH 侧边栏终端、Windows Terminal 或 VS Code 终端附着到 hub 持有的原生 PI TUI。另有人工入口 `dsh-pi tui`。

**核心承诺：** DSH 派出的 PI 从第一刻就在后台运行真正的原生 PI TUI；人随时可看、可操作；DSH 可在不占键盘的情况下持续纠偏；双方各自压缩或重启后仍能找回对应 thread、共享历史与未完成的事实。

## 2. 领域语言

完整定义见 [GLOSSARY.md](GLOSSARY.md)，这里只列使用规则：

- **DSH session**：DSH 自己的持久对话。一个 DSH session 可拥有多个 PI thread。
- **PI session**：PI 自己的持久 JSONL 对话；属于其工作目录。
- **PI worker**：当下活着、服务某个 PI session 的进程。它是临时 incarnation，不是身份。
- **PI thread**：DSH session 与 PI session 的持久协作关系，是工具寻址、历史、归属和恢复的单位；对外稳定主键是 `thread_id`，不是 PID 或某次 worker id。
- **PTY-hosted worker**：原生 TUI 的终端由 hub 持有的 worker；归属方式与是否托管终端是两个维度。
- **Controller**：唯一能向某个被附着 TUI 发送原始键盘输入并决定其终端尺寸的客户端；DSH 的结构化消息不算原始键盘输入。
- **Shared thread log**：每个 thread 一份 hub 持有的追加式聊天记录，独立于任何模型上下文。
- **History restore**：按需或按配置把一段旧的共享记录作为只读资料放回某参与者当前模型请求；它不等于重新发言。
- **Takeover**：人明确发起、将 human-owned thread 转为 hub-managed 的操作；只允许空闲时切换，DSH 不能自行发起。

## 3. 职责与目标

- **DSH 是领导者与验收者。** 它决定何时派工、给确定性计划、选 skill、监督纠偏，并用文件、测试、日志或 CUA 验收。插件不内置 OpenSpec 流程，不替 DSH 写规划。
- **PI 是执行者。** 保留自己的轻量 system prompt、模型、工具、技能和 extension；不把 DSH 的历史与角色提示灌进 PI。
- **人始终在场。** 可以直接操作 PI 的原生 TUI，可以在 DSH 侧监督，可从任意终端附着；人对 human-owned thread 的生命周期有最终控制。
- **异步而不失忆。** DSH 不为等 PI 挂轮询；收工与人工控制事件会自动送达。持久 thread、共享聊天室和原生 session 共同保证上下文压缩或重启后还能查回历史。
- **不虚假承诺。** 没有 sandbox 保证；PI 以当前 OS 用户权限运行。插件不自动批准或代为回答 PI 的信任／交互确认，遇到需人处理的等待应如实报告；不自动重试可能产生副作用的在途任务。

## 4. 可行性与硬约束

### 4.1 PI 1.12.0

本次静态核对（1.11.0 → 1.12.0）确认下列接口假设的随包文档、类型与关键源码未变；随后在 `prototype/pi-tui-pty` 与 `prototype/pi-bridge-extension`（独立 prototype 分支）中用真实 PI 1.12.0 原生 TUI、ConPTY 和本地脚本化 `fauxProvider` 完成受限运行核对。以下只陈述已实测的路径，正式验收与未覆盖项仍见 §16。

- 原生交互式 TUI 提供完整编辑器、slash 命令、选择器、`/tree`、extension 自定义界面；`--mode rpc` 无原生 TUI，extension `custom()` 返回 undefined。所以 hub-managed worker 必须运行原生 TUI，而不是 RPC。
- extension 可观察 `tool_execution_start/update/end`、`tool_result`、输入、`message_end`、`turn_end`、`agent_settled` 等；`agent_settled` 才是最终空闲边界。受限原型确认正常收工后 idle、abort 后 `aborted:true, idle:true`；`ctx.abort()` 保留部分文本并以 `stopReason:"aborted"` 收束。
- `pi.sendUserMessage(content, {expandPromptTemplates, deliverAs})` 能向运行中的 PI 注入真实 user message；idle 时启动新 turn，流式时要求 `deliverAs: "steer"` 或 `"followUp"`。扩展默认 `expandPromptTemplates: false`，强制 skill 时必须显式打开。受限原型确认 idle 调用以 extension source 进入输入管线、同步返回不代表 run 完成；流式中 `followUp` 在首条回复完整结束后成为同一次 agent run 的后续 turn，最终仍只以 `agent_settled` 判定空闲。
- `pi.getCommands()` 与 RPC `get_commands` 返回当前进程可调用命令，skill 条目含名字、描述、scope/来源；`disable-model-invocation: true` 的 skill 不在自动提示里但仍可被显式 `/skill:name` 强制调用。
- PI 启动时扫描 skills；新增/改名/删除需 `/reload`/`ctx.reload()`。扩展可以注册命令并从 `agent_settled` 安全时机请求 reload；编辑正文可能在下次 `/skill:` 展开时直接生效。
- 原生 compaction 会在一轮内的工具批次之间触发并继续同一轮；extension 有 `session_compact` 标记，并可在每次 LLM 请求前用 `context` 非破坏性地附带/修改消息。受限原型只覆盖 idle 的手动 `ctx.compact()`：`session_compact.reason:"manual"`，默认摘要时 `fromExtension:false`（该字段不表示触发者）；`context` 收到 `role:"compactionSummary"`、摘要位于 `.summary`，而 provider 请求看到包装成 user 的 `<summary>…</summary>` 与保留的近期消息。自动 threshold/overflow、同轮工具批次间压缩与实际历史注入仍未验证。
- PI 没有文档化的“第二个终端实时附着到已运行 TUI 进程”的协议；只能托管 PTY。

### 4.2 billion-context 与原生压缩

本机同时存在 PI/DSH 原生压缩能力与 `billion-context` 0.1.219。后者会在长任务中增量、反复折叠已消费上下文，并可给模型上下文管理工具；它不是单一的 `session_compact` 事件。任何自动历史回填都必须分别对原生压缩与 billion-context 做适配验证；检测不到可靠丢失信号时只用按需回读，不能假装触发。

- **升级后的兼容性风险（静态）**：`billion-context` 0.1.219 的 DSH bundle patch 仍引用 `preset-cordis` 等 preset row，而 DSH 0.4.1-alpha.1 已移除内建 Creator `cordis`；它与升级后 DSH 桌面运行时的实际加载与 compaction gate 兼容性尚未验证，后续契约测试必须先确认，不能沿用旧 DSH 上的经验宣称可用。

### 4.3 DSH 与平台

- **核对基线与发行物**：2027-01-01 本机升级后的 DSH 桌面应用及内置运行时为 `0.4.1-alpha.1`；PATH 上的 npm 全局 `dsh` CLI 仍是 `0.4.0-rc.1`，二者不是同一发行物。本设计以桌面运行时为当前目标基线，验证前必须确认被测发行物与路径，不能以 `dsh --version` 代表桌面版本。后续版本逐个用契约测试验证，不承诺兼容更老版本，也不把 alpha 内建接口当稳定公共 ABI。
- **唤醒、inbox 与请求级挂点（静态 + 受限运行）**：`0.4.1-alpha.1` 公开了 `Agent.send/followup/steer/inject/wake/cancel`、两条 durable inbox 队列及 `agent/inbox/*`、`agent/pre-step`、`agent/request-finish` 等基础接口；插件应通过 `MessageSourceMap` 声明并只使用自己的 `UserMessage.source.kind`（没有通用 `plugin` kind）。下列约束已由 `prototype/dsh-host-hooks` 在安装包自带的 desktop-host CLI、隔离 `DSH_HOME`、从 shipped `headless` 模板创建的受控 profile 与本地脚本化 `LlmAdapter` 上确认；只覆盖 Headless 默认 PTC，不代表 GUI 真人与真实模型：
  - **唯一消息 id 与输入形状**：每条 durable `UserMessage` 必须带调用方生成的唯一 `id`；重复 pending id 实测报 `message "undefined" is already pending`。由 `followup`/`steer`/`inject` 进入 inbox 的 user-role 消息，在自定义 adapter 收到的原始 `GenerateOptions.messages` 中形状为 `{id, source, content}`（没有 `role` 字段；assistant/tool 才有显式 role，DSH 的 runtime-context/skill-catalog 带 `role:"user"`）。正式适配层必须按 DSH 的 user-role 契约处理这类消息，不能只检查 `.role`。
  - **唤醒与排队优先级**：异步 worker 在 Agent idle 时调用 `followup` 可唤醒它：消息进入 `nextTurn`，随后状态 `running`、被 claim 并进入模型请求，回复后回到 `idle`。忙碌期间 `followup` 留在 `nextTurn`，`steer` 进入 `nextStep`；后来的 `steer` 会在当前响应完整结束后的下一个 step boundary 先于先前排队的 `followup` 被模型看到。`steer` 不抢占/中断正在生成的响应；真正中止当前操作属于 `cancel`（本次未测取消与 keepInbox 细节）。
  - **`inject` 与 `wake` 的持久边界**：`inject` 在 idle 时只进入 `nextStep`、不唤醒（受控原型等待 260 ms 无请求）；随后被 `followup` claim 时先于 prompt 成为模型输入，并在后续无关 turn 的请求历史中继续保留。显式 `agent.wake()` 可只凭 pending 的注入内容启动请求，但它仍是持久 user-role 上下文，不是请求级临时资料。`agent/pre-step` 输入也会持久落日志，`agent/request` 已 deprecated 且不能改消息；DSH 坚持 `Model-visible means logged`，没有 PI `context` 式非持久、只读、请求级注入点。因此 **DSH 侧 `after-context-loss` 当前不可用，继续关闭/按需查询，不能用 `inject`、`inject + wake` 或真 user 消息冒充**。
- **插件作者可见的 API 变化**：`0.4.1-alpha.1` 内置 Cordis `4.3.1-alpha.1`，随包升级说明列出 `ctx.bail()`/`ctx.serial()` 对 `false` 改为短路、`CordisError`→`FiberError`、文档改用 `ctx.use()`（`ctx.plugin()` 旧名保留但 deprecated）、fiber 生命周期接口变化；另 `ctx.fs.writeText/writeBytes` 第三参数必填 `FsWriteOptions`，`ctx.agentPresets.recompose` 改为 `select`。这些变化不改变 §5–§14 的架构决定，但未来插件实现必须在 DSH 适配层按新契约封装，不能沿用旧接口假设。
- 第一版只对 Windows 原生终端交付完整 TUI 多路复用：DSH 侧边栏终端、Windows Terminal、VS Code 集成终端为必测宿主。PTY 层保留可替换接口，POSIX/WSL 后置。

## 5. 总体结构

```text
 DSH session ── tools ──► dsh-pi-employee ─┐
        ▲                                │ 本地 IPC
        └─ 报告/人工干预/恢复资料 ───────┤
                                         ▼
                        ┌──────────── PI Hub ────────────┐
                        │ thread store / chat log / inbox│
                        │ PTY host / attach router       │
                        └───┬─────────────────────┬──────┘
                            │ PTY                 │ IPC
               hub-managed  │ native PI TUI       │ human-owned native PI
               worker       │ + bridge extension  │ (bare pi or dsh-pi tui)
                            │                     │ + bridge extension
                            ▼                     ▼
               dsh-pi attach clients   original terminal or PTY attaches
```

- hub 是独立的本地用户态单例，不寄生在 DSH host，不装成 Windows 服务或开机自启动；`dsh-pi` CLI 或 DSH 插件按需拉起它。DSH 关闭后 human-owned PI 继续，hub-managed 的在途任务也继续。
- 第一版 hub 不监听任何 TCP 端口；正式本地 IPC 只走认证的 Windows named pipe，按当前用户隔离并带协议版本（ADR-0024、ADR-0025）。
- hub 不是模型代理，不持有模型 API key；模型调用都在每个 PI 进程里完成。
- bridge extension 不增改 PI 的角色提示，不向模型暴露 DSH 工具；它只增加连接、消息注入和小的只读历史工具。

## 6. 持久模型与生命周期

### 6.1 PI thread 是持久身份

hub 的持久存储为每线程保存：`thread_id`、DSH session ID、PI session ID、cwd、归属 `hub-managed | human-owned`、可用性/绑定、标签、创建/最近活动时间、生命周期状态、未读 outbox、控制事件、在途任务状态、恢复水位与预算。

worker 的 PID、PTY id、当前 WebSocket/IPC 连接都是易失的 runtime 信息。DSH 工具只以 `thread_id` 寻址；冷恢复后 thread_id 不变。

### 6.2 三种启动形态

| 形态 | 启动方式 | 归属与终端 | DSH 默认可见性 |
|---|---|---|---|
| 普通原生 PI | 用户自己运行 `pi`（全局装有 bridge） | human-owned；直接占用当前 TTY；关终端即结束；完整原生 TUI | 默认私有，显式共享后可被认领 |
| 托管终端的人工 PI | 用户运行 `dsh-pi tui` | human-owned；hub PTY 中运行原生 TUI；可多端附着；关最后一个窗口只 detach，显式停止/PI 自己退出才结束 | 默认 available，可被 DSH 认领；可设私有或收回 |
| DSH 后台员工 | `pi_delegate` 不指定 thread，或 DSH 的历史 thread 被按需冷恢复 | hub-managed；hub 在 PTY 中启动原生 TUI | 自动绑定发起它的 DSH session |

普通 `pi` 可直接接收 DSH 的结构化消息并让人在原终端操作，不需要 `dsh-pi tui`；后者只增加多终端完整附着、后台存活与可被认领的默认体验。

### 6.3 绑定与独占

- 一个 thread 同时至多绑定一个 DSH session；`pi_delegate` 对 available 的 human-owned thread 做原子认领。人类所有者不受绑定限制，始终可直接操作、收回共享。
- 绑定不会改变 human-owned 的进程所有权。`/dsh-pi unshare` 只撤销 DSH 的绑定、控制与后续报告，不自动 abort 或杀 PI；PI 继续由人在 TUI 操作，DSH 当前 interval 以 `revoked` 结束（ADR-0027）。
- Takeover 只能由人明确发起，且只在 PI idle 时执行。对 `dsh-pi tui` 托管的 human-owned thread，可原地改归属；对裸 `pi`，extension 在空闲时有序关闭该 TUI，hub 等待后以同一 PI session ID 冷启动 hub-managed 原生 TUI。DSH 只能提示，不能请求或代确认。

### 6.4 DSH 退出、空闲回收与重启

- **DSH 自己派出的 hub-managed thread**：DSH 暂时退出不打断在途任务；PI 继续在 PTY 中干完，收工报告持久留在 outbox。DSH 重开原 session 后看到未送达报告/被重启打断的事实时主动获知一次；健康空闲的休眠 thread 不提前拉进程，下一次派工/补话按 thread_id 透明冷启动并沿用原 PI session。
- DSH 离线且 hub-managed worker 已经 idle 时，按可配置 grace/TTL 正常关闭；thread、PI session、聊天记录和报告保留到显式删除。
- **human-owned thread** 永不自动启动替代进程。裸 `pi` 重建由人重新开；`dsh-pi tui` 的 worker 在其手动启动后若只是无人附着仍继续运行，但进程 exited/电脑重启后 thread 休眠，等人重新打开同一 PI session 或再次启动。DSH 发给离线 human-owned thread 的待补消息可持久排队，但 `pi_delegate` 不把全新任务静默排给不会自动启动的工人。
- **电脑重启/进程被强杀**：所有活进程消失。此前正在执行的任务标 `interrupted`，不自动重跑工具或消息；上下文可通过冷恢复回来，重试副作用由 DSH/人显式决定。
- **hub 自身崩溃**：持久 thread/日志不丢；活进程视为中断，hub 重启后恢复 registry，不自动恢复在途执行。是否让独立终端宿主在 hub 崩溃时继续存活属于实现加固，不作为已保证语义。

## 7. DSH 工具面

DSH 不轮询，也不为等结果挂着。工具如下：

| 工具 | 参数 | 语义与回执 |
|---|---|---|
| `pi_list` | 可选 `thread_id` | 列出可用的 PI thread：稳定 id、标签、cwd、归属、是否共享/绑定、实时状态（running/idle/dormant/interrupted 等）、最近活动摘要。用于发现人启动并开放的 PI、了解休眠关系或按需查看它现在在做什么。 |
| `pi_skills` | `thread_id` 或 `workdir` 二选一；可选 `refresh` | 返回该活 thread（或目标工作目录预览）真实加载的可显式调用 skills：name、description、scope、来源摘要、目录版本/刷新状态。只回元数据，不回 `SKILL.md` 正文。 |
| `pi_delegate` | `description`、`content`；可选 `thread_id`、`workdir` | 开始一条新任务。不指 thread：新建 hub-managed thread 并启动原生 TUI worker；指 idle/休眠且可用的 thread：绑定或冷恢复后在同一上下文继续；指 running：拒绝并提示用 `pi_message`。回执是已接单，不是完成。 |
| `pi_message` | `thread_id`、`content`；可选 `delivery: steer 或 follow_up`，默认 steer | 对已有 thread 追加一段文字或一次 skill 调用。运行中按 PI inbox 语义送达，idle 时启动新 turn；绑定 human-owned thread 的离线排队遵守前述边界。回执确认被接受及投递方式。 |
| `pi_cancel` | `thread_id`、可选 `reason` | 请求 PI abort 当前操作，保留 worker、上下文与历史；不杀 human-owned 进程。 |
| `pi_history` | `thread_id`；可选游标、时间范围、`limit`、关键字查询、正序/倒序 | 只读、分页/搜索该 thread 的共享聊天室。只在 DSH 主动调用时把请求片段带入上下文。 |

`pi_delegate` 与 `pi_message` 的 `content` 是同一 tagged union：

```json
{ "kind": "text", "text": "普通任务或补充说明" }
{ "kind": "skill", "name": "openspec-apply-change", "input": "change=add-foo；按仓库规范实现并验证" }
```

`skill.input` 可省略，是追加在技能说明之后、由 PI 当作本次 user request 的自由文本；插件不声称能推导每个 skill 的参数 schema。工具说明要求 DSH 先用 `pi_skills` 查真实目录再选 name，不凭记忆拼 `/skill:` 或手写 `<skill>` 头。

> **DSH 0.4.1-alpha.1 工具调用面（静态 + Headless 受限运行）**：随包迁移说明记载 Web/Desktop 发行默认进入 Agent Mode（`ptc`），`standard` 成为默认关闭的 Legacy，内建 Creator `cordis` 移除，headless 默认走 `run_code`；本机 profile 可覆盖默认。PTC 中所有可见注册工具自动以 `await tools.<name>(args)` 可达，调用仍走同一执行管线。`prototype/dsh-host-hooks` 在安装包 Headless 默认 PTC 中实测：所有普通模型请求的直调 `toolNames` 只有 `["run_code"]`；通过标准 `ctx.tools.register(defineTool(...))` 注册的探针工具没有手工改 SDK，即被 `run_code` 程序以 `await tools.<name>(args)` 实际调用并返回 canonical JSON。因此上表 `pi_*` 继续按 DSH 普通插件工具注册，但集成验收必须在 PTC 中用 nested tool call 实测执行与返回值，不能只看注册/目录或只断言 `run_code` schema；启用 Legacy 时另测 native 直调，Desktop/Web 默认组合与真实前端另行验收。

## 8. 消息、人工干预与完成报告

### 8.1 投递语义

所有来源（DSH、原生人输入、attach 人输入、PI 自己）的消息都汇入同一原生 PI transcript；来源标识与普通文本/skill 调用分开记录。

- `steer`：当前 assistant turn 与其工具调用结束后、下一次 LLM 请求前插入；不抢占正在跑的长工具或模型生成。
- `follow_up`：等当前待办工作结束再送；idle 消息启动新 turn。
- 多客户端消息按 hub 序号排队、带稳定 id；同 id 重投去重。回执只表示被接受，不保证模型已照做。
- 立即停下是 `pi_cancel`/原生 abort，不是普通消息。`pi_cancel` 取消当前 DSH interval 的待执行 DSH 工作：请求 PI abort 当前生成或工具，hub 撤回尚未交给 PI 的 DSH 来源 steer／follow_up，该 interval 最终记为 `aborted`，之后的新消息才开新工作。已交给 PI 内部队列的消息不能先假定可撤回，须按 PI 1.12.0 的 `ctx.abort()` 做运行契约测试决定 hub 的预投递策略；人的自排消息不由 DSH 擅自丢弃（ADR-0026）。

### 8.2 监督事件：不要等收工才说人工干预

事件分三类：

1. **控制事件优先投给 DSH 并唤醒**：绑定期间人经原生 TUI 或 attach 发来的纠偏、follow-up、人工 abort；还有 revoke、hub/extension 断链、关键故障。人工纠偏一旦被 PI 接受就报告来源、内容、delivery、时间；人工 abort 立即通知，后续 PI 的 aborted settled 合并为同一终态，不重复叫醒。若 DSH 正忙，控制事件用 `steer` 进入 `nextStep`，优先于不紧急通知的 `followup`（进入 `nextTurn`）；这里的优先是当前 DSH 响应完整结束后的下一个 step boundary 被模型看到，不抢占正在生成的响应，真正中止当前操作另走 cancel。每条 DSH 投递使用唯一 message id 与明确的 source kind；若 DSH 进程没开，事件持久留到原 session 重开。
2. **终态报告送达并唤醒**：worker 从 busy 到 `agent_settled` 时，把 interval 状态与最后一段非空 assistant 文本交 hub。绑定期间无论该 interval 最初由 DSH 派工、DSH 补话、人输入还是人回答 PI，都通知 DSH。正常且有最终文本→completed；错误终态/崩溃/断链/正常收尾却无文本→failed/incomplete+有界诊断；取消→aborted。若 DSH 正忙，非紧急终态报告用 `followup` 进入 `nextTurn` 排队，人工控制事件按上条用 `steer` 优先；`inject` 不唤醒且持久，不作为唤醒通知或请求级资料。
3. **普通进度默认不逐条唤醒**：每个 token、工具调用、文件编辑不自动进入 DSH 模型上下文。DSH 可继续自己的检查/自动化，需要时 `pi_list` 或自己读文件/git。它的自动化若发现偏离，按普通 `pi_message` 纠偏。

closing report 对 DSH 上下文有界（如默认 32 KiB 可配置），截断显式标注并保留完整报告/PI session 供查。绑定期间人若想与 PI 私聊，先收回共享。

## 9. 原生 TUI、PTY 与终端附着

### 9.1 hub-managed worker 一律原生 TUI

hub 在 PTY（Windows ConPTY）中启动原生交互式 `pi`，不是 RPC。后台无人附着时也保持虚拟终端屏幕、默认尺寸并持续消费输出；晚到的客户端应看到当前真实 TUI 状态。DSH 的派工、纠偏、取消通过 extension API 进入，不发送伪造按键。

### 9.2 单 Controller、多旁观

同一 PTY-hosted worker 可同时被多个终端附着；任何时刻至多一个 Controller 发送原始键盘输入并决定 rows/cols，其他客户端实时只读。显式接管后旧 Controller 立即降为只读。`dsh-pi attach <thread>` 在没有 Controller 时可取得主控；已有主控时默认只读，用显式参数/快捷键切换。没有客户端时由配置的虚拟尺寸运行；无人值守需可调以避免过小换行。

DSH 的 `pi_delegate`/`pi_message`/`pi_cancel` 是独立结构化通道，不受 Controller 限制；原生 TUI 中看到的是这些消息进入 transcript 的效果。完整 TUI 的外观和 extension 交互由真实原生进程负责，不是简化重绘。

### 9.3 attach 与终端范围

- `dsh-pi attach` 是原始终端客户端：显示同一原生 TUI 画面并转发主控的按键；关闭最后一个附着不会停止 worker。
- 第一版在 DSH 现有侧边栏终端运行该命令，不另做专属 Worker 面板；DSH 侧边栏、Windows Terminal、VS Code 集成终端必须实测色彩、行宽、resize、重连与离屏恢复。
- 需要查看/操作裸 `pi` 的同一 TUI，原始终端就是完整视图；它不能被事后搬进 hub PTY。要在别的终端附着这份完整 TUI，一开始就用 `dsh-pi tui`。

## 10. Skill 的动态发现与规范调用

- **目录事实来源**：每个跑着的 thread 的 bridge 调用 `pi.getCommands()`，过滤 `source === "skill"`，去掉 `skill:` 前缀，保留描述、`sourceInfo.scope`（user/project/temporary）、来源/路径。覆盖用户级、项目/祖先目录、`.agents/skills`、额外配置路径与 packages；只列该 PI 实际加载的最终赢家。坏文件、无描述、同名碰撞淘汰者不出现。
- **仅显式技能也可选**：`disable-model-invocation: true` 的技能已加载但不在自动模型提示里；DSH 明确选择后用 `/skill:<name>` 强制触发，正是把用户专用入口交给 DSH。extension commands、prompt templates、内建 TUI slash commands 不进入选择面。
- **不写死 schema enum**：目录随 thread/cwd/配置动态变化。`pi_skills` 返回实时能力菜单，`content.kind = "skill"` 做结构化选择，发送时按该 thread 的目录版本再校验；以后若 DSH 支持动态 tool schema，可直接投影为 enum。workdir 预览由 PI loader/不调用模型的短命探测生成，正式发送再次校验活 thread。
- **刷新**：启动、session 建立、原生 `/reload` 后 bridge 重新发布目录版本。hub 可用文件/配置变化作为“可能脏了”的提示，但不把自行扫描结果当可用技能。`pi_skills(refresh)` 在 worker idle 时走官方 reload 流程；正在跑则不打断，记 `refresh_pending`，`agent_settled` 后安全刷新（PI 1.12.0 的 `ctx.reload()` 只在 extension command 上下文可用，tool 不能直接调用，且 agent 运行中不能 reload；因此刷新应由注册命令从 `agent_settled` 派发）。billion-context 等其它 extension 也会被 reload 影响，human-owned 原生 PI 不静默全量 reload，只标记过期并等待人显式 `/reload` 或同意；hub-managed idle 可自动。
- **规范触发**：bridge 验证名字仍可加载后，只生成 PI 公开的用户触发文本 `/skill:<name>`，有 input 时用一个空格原样附上；通过官方输入管线 `pi.sendUserMessage(invocation, {expandPromptTemplates:true, deliverAs?})`（或等价 RPC prompt，如适用）交给 PI。PI 自己读取当前 `SKILL.md`、去 frontmatter、生成带真实 name/location 的内部指令块并追加 input。插件不手写内部头、不复制正文。
- **防静默失败**：PI 遇未知 skill 会原样当普通文本透传，所以 hub 必须发送前拒绝不存在、已删、目录过期、属于别 cwd/未加载的技能；文件读取失败等 extension error 进状态与最终诊断。回执只表示输入已接受并入队。
- **运行中强制 skill 的排队语义**：运行中 `pi_message` 强制 skill 时同时要求 `expandPromptTemplates:true` 与 `deliverAs`。PI 1.12.0 源码仍先经 `_preparePrompt` 展开 skill/template，再在流式时入队；随包 `docs/extensions.md` 却写排队后为普通 user message。`prototype/pi-bridge-extension` 在 PI 1.12.0 原生 TUI 实测：显式 `--skill` 的 manual-only fixture（`disable-model-invocation:true`）在 `deliverAs:"steer"` 排队后，下一次模型请求收到 PI 生成的 `<skill name="…">…</skill>` 块与追加 input，而不是字面 slash。该结论只覆盖此路径；正式实现仍须按 PI 版本做运行契约测试，覆盖其它模板/delivery 组合，若实际行为不能保证规范展开则明确不支持，而不是退化成字面 `/skill:`。

## 11. 共享聊天室与按需回看

### 11.1 记录什么

每个 PI thread 一间由 hub 持有的 append-only 聊天室。记录：

- DSH→PI 的任务简报、纠偏、follow-up、取消、选中的 skill 与 input（结构化记录＋实际规范化调用可关联）；
- 绑定期间人的发言/纠偏/中断，标注来自原生 TUI 还是 attach；
- PI 可见文字回复、最终报告、失败信息；
- 任务级系统事件：接单、开始、完成、失败、人工中止、revoked、Takeover、重启打断、分支切换等。

**不记录** DSH 隐藏思考、system prompt、未发送给 PI 的工具调用；不抄 PI 隐藏思考、工具原始参数/输出/文件内容或完整 transcript。那些留在各自原生 session 与 TUI 活动里。每条有稳定 id、timestamp、sender、kind、content、关联 task/message/reply、投递状态。实时送达照常进入对方上下文；记录本身不会被模型自动看到。

### 11.2 按需读取

- DSH：`pi_history(thread_id, cursor/range, limit, query, order)`，分页/搜索归属自己的 thread；读取片段只进本次请求上下文。
- PI：bridge 注册只读 `thread_history` 工具，默认当前 thread，仅查询/分页参数；模型主动调用才读取。它不把 DSH 大提示带进 PI，只多一个小工具定义。
- 人：`dsh-pi history <thread>` 或导出命令查看同一记录。

### 11.3 与压缩、分支、删除的关系

- compaction、retry、`/reload`、进程退出重启、DSH/PI 换上下文，都不清空或覆盖聊天室。
- `/new`、fork/clone 得到新 PI session ID，是新 thread、新聊天室；旧记录保留但不自动复制。切回旧 PI session/旧 thread 时原记录仍在。
- 同一 PI session 内 `/tree` 换分支不删历史；追加“切换到某分支”的系统事件，room 保留此前全部发言，不伪装成单一线性上下文。
- thread 仅显式删除（需确认）才删除，连带删除 hub 聊天记录；可先导出。PI/DSH 自己的原生 session 是否删除由各自主管，不由 hub 的 thread 删除自动代劳。

## 12. 自动历史回填（History restore）

### 12.1 默认与配置

默认 `off`：共享记录始终完整保留，DSH/PI 只靠按需工具读，不自动回放旧聊天内容。设置文件给 DSH 与 PI 各自独立配置，例如：

```yaml
historyRestore:
  dsh:
    mode: "off"              # DSH currently supports off/on-demand only; after-context-loss unavailable on 0.4.1-alpha.1
    recentMessages: 20       # 最近多少条可见对话/任务消息
    maxChars: 8000
  pi:
    mode: "off"
    recentMessages: 12
    maxChars: 6000
```

- `off` 是默认。PI 已有原生 session 与压缩摘要，且轻量省 token 是目标，可保持 `off`；DSH 当前没有请求级非持久挂点，`after-context-loss` 在该侧**不可用**，必须保持 `off`/按需查询（见 §4.3、§12.2），不能通过把配置写成 `after-context-loss` 悄悄切换为持久 `inject`。只有未来 DSH 提供真正请求级机制并通过契约测试，才重新评估该侧的启用。
- 第一版只交付按需历史查询与导出，不交付 `after-context-loss`、`every-turn` 或 billion-context 自动适配，也不把未验证模式暴露为可配置选项；后续若启用，以独立 change 先验证（ADR-0022）。
- `every-turn` 仅作为不推荐的进阶选项，须提示重复、成本和旧指令污染风险；实现时不得重复灌已可见消息。
- 计数用可见消息条数而不是含糊的“轮”；再有字符硬上限，从最旧截断；系统状态事件默认不计入窗口。

### 12.2 触发时机：同一轮的下一次模型请求，而非下一次用户 turn

`after-context-loss` 指在一次真实上下文丢失后，**该参与者准备发起的下一次 LLM 请求之前**附带一段历史资料：

- 若压缩发生在同一轮中途、后面还有模型请求（例如 PI 工具批次间阈值压缩后继续）：就在同一轮紧接着的请求中带上，不等下一轮用户发话。
- 若压缩后这一轮已无后续模型请求：不为此额外叫醒；下一轮/冷恢复后的首次模型请求前带。
- 冷恢复、重新认领旧 thread：首次模型请求前按配置回填。

回填必须是请求级、只读历史资料：明确标时间、来源、消息 id 和“这是过去记录，不是新指令”；不是新 user message、不写回聊天室、不触发完成通知、不唤醒另一个参与者。资料要在该边界后的后续请求中持续有效，不能只出现一次然后下一工具调用又丢。PI 原生 compaction 可用 `session_compact` 标记，`context` 在每次调用前非破坏性附带；受限原型已确认手动压缩时两者可观察（§4.1），但把历史资料实际附带并跨后续请求持续有效仍需实现级验证，不能只凭可观察宣称自动回填已完成。DSH 0.4.1-alpha.1 静态核对显示压缩检测事件存在（`compaction/start`、`compaction/summary`、`compaction/end`），但没有等价的非持久请求级上下文挂点：`agent.inject()` 与 `agent/pre-step` 输入都会进入持久日志，`agent/request` 已 deprecated 且不能改消息，DSH 要求 `Model-visible means logged`。受限运行原型（§4.3）已进一步确认 `inject` 不唤醒、被后续 `followup` 或显式 `wake` claim 后作为 user-role 进入请求，并在后续 turn 继续保留；所以 `inject`、`inject + wake`、`agent/pre-step` 输入或真 user 消息都不能冒充。因此 **DSH 侧 `after-context-loss` 当前不可用，保持关闭/按需查询**；只有未来 DSH 提供真正请求级且不落持久日志的机制并通过契约测试后，才可重新评估，当前不把启用留作待 spike 决定的选项。

### 12.3 适配 billion-context 与防循环

billion-context 是增量、可逆、可反复折叠的独立机制，模型还可能主动调用 `compress`；不能“每次折叠都自动补”。有效实现必须：

1. 只把确认为“共享对话内容刚被移出当前可见请求”的变化算丢失；最近窗口消息若仍在请求里就不重复给。
2. 每个参与者对一次上下文丢失最多自动回填一次，记录注入的消息 id 水位/预算；回填块若被 billion-context 再次折叠，不因此自动再补，避免压缩—恢复循环与 cache 抖动。
3. 只有拿到可靠丢失信号与请求级注入点时该机制才启用；PI 原生 compaction 是已知锚点，billion-context 与 DSH 侧适配分别验证。未验证时该侧自动模式不可用，按需工具始终有效。

## 13. 安全、隐私与兼容边界

- hub 仅本机同用户 IPC，第一版只走带版本认证的 Windows named pipe，不监听任何 TCP 端口；随机令牌与受限 ACL 保护 attach/控制客户端（ADR-0025）。PTY 流含代码、提示、工具输出，按敏感本地数据对待，不写云。
- bridge extension 是受信任本地代码，经全局安装或命令行加载；原生 PI 保持用户自己的 trust 设置。hub-managed TUI 不再强制 `--no-approve`，而是遵循 PI 保存的 trust 决定：未信任仓库的项目 `.pi/skills`、`.pi/extensions` 不加载且目录不列；DSH 不替人信任或传任意 skill 路径。`.agents/skills` 等加载仍按 PI 自身规则。
- skill 目录只给 DSH 元数据；描述/路径来自仓库内容时视为数据而非指令。选中 skill 是授权 PI 加载该技能说明，不等于 sandbox 或批准任意操作。
- 永不自动回答 project trust 或 extension confirm/select/input，也不模拟终端按键。尚未按 PI 策略解决 trust 的新 hub-managed worker 应在启动前拒绝并返回 `HUMAN_ATTENTION_REQUIRED`；运行中可可靠观察到的等待人工应报告 `human_attention_required`，无法可靠识别的第三方对话框仍需人 attach（ADR-0023）。
- 凭据归 PI；hub、DSH 插件不读/复制 PI auth。
- DSH/PI 的模型默认只得到有界报告/诊断与显式请求的历史片段；原始 TUI、工具输出和隐藏思考不会自动进入 DSH。
- 同一 cwd 多 worker 的写入冲突不靠插件文件锁/worktree 解决，由 DSH 与人协调；控制事件与报告不自动重跑已发生副作用。

## 14. 失败语义速查

| 情况 | 行为 |
|---|---|
| PI 可执行/PTY 启动失败、cwd 无效、prompt 被拒 | 工具调用当场失败，清理半成品；不产生幽灵 thread activation |
| PI 运行中模型报错/崩溃/PTY 丢失 | 终态 failed + 有界诊断；thread/session/日志保留；不自动重试 |
| 找不到/过期/不可用的 skill | 发送前拒绝并给可用名称或刷新提示，绝不把未知 `/skill:` 透传后称成功 |
| 人工输入纠偏/abort | human_intervention 控制事件立即送 hub；通知 DSH 时用 `steer` 在下一个 step boundary 优先（不抢占当前响应），若 DSH 进程未开则持久待送；abort 后续 settled 合并去重 |
| worker 等待 project trust 或扩展确认 | 不自动确认，也不记 completed／failed；未解决 trust 的新 hub-managed 启动在启动前拒绝并报 `HUMAN_ATTENTION_REQUIRED`；运行中可可靠观察时报告 `human_attention_required`，其余需人 attach（ADR-0023） |
| 人 unshare／revoke | 只撤销 DSH 绑定、控制与后续报告；PI 继续由人在 TUI 操作，DSH 当前 interval 记 `revoked`；要停止 PI 另走显式 abort／取消（ADR-0027） |
| DSH 执行 `pi_cancel` | 请求 PI abort 当前生成／工具，撤回尚未交给 PI 的 DSH 来源排队输入，interval 记 `aborted`；已交付 PI 队列能否清除待契约测试，不得假定；人的自排消息不丢（ADR-0026） |
| DSH 退出但 PI 在途 | 任务继续；报告持久存 outbox，DSH 重开补送或按恢复规则告知 interrupted |
| 重启/强杀中断在途 | 标 interrupted，不自动重跑工具；冷恢复只恢复上下文，是否继续由 DSH/人决定 |
| human-owned 进程被关/电脑重启 | thread 休眠，hub 不另起替代；等人重新打开原 PI session、重新 `dsh-pi tui` 或显式 Takeover |
| 手动 PI 执行 `/new`、fork/clone | 新 PI session → 新 thread、新聊天室；旧绑定结束并通知 DSH，不把旧回报串到新上下文 |
| `/tree` 换分支 | 同一 thread 与聊天室保留全部历史，追加分支切换事件；不重写过去 |
| 回填后又被折叠 | 不回填循环；记录已尝试水位，必要时按需查或下一丢失边界再评估 |

## 15. 后续改进（已明确不遗忘）

完整清单见 [ROADMAP.md](ROADMAP.md)，至少包括：

- **DSH 专属 Worker 面板**：thread 列表、状态、点击附着/接管、只读缩略视图等；第一版先用现有侧边栏终端 `dsh-pi attach`，核心 PTY 稳定后增强。
- **POSIX PTY 后端**：WSL/Linux/macOS 终端兼容与验收；第一版 Windows-only，内部保留 PTY 接口。
- 更智能/可调的自动历史回填策略：PI 原生压缩需先完成实际请求级注入/持续有效验证；DSH 仅在最新版提供真正非持久请求级机制后重新评估，不能以持久 `inject` 替代；与 billion-context 的正式适配也在可靠信号与真实使用数据前不强开。
- 任何后来想到的增强先记入 ROADMAP，不残留为只存在对话里的口头承诺。

## 16. 实施顺序与验证清单（探索性原型已覆盖受限子集；正式实现与验收尚未执行）

> **首个 OpenSpec change 的范围见 ADR-0021：** 只交付“DSH `pi_delegate` 文本派工 → hub-managed 原生 PI（ConPTY＋bridge）→ 最小 attach 查看／控制 → 报告 `followup` 唤醒原真实 DSH session”的纵向最小闭环，并从第一天带 SQLite、显式错误与基础诊断日志。下表是完整 v0.4 的演进与验收清单，不表示全部进入同一个 change；skills、历史工具、人工共享／Takeover、自动回填与 billion-context 均按后续 changes 交付。

1. **PI bridge 冒烟（`prototype/pi-bridge-extension` 已完成受限运行核对）。** 真实 PI 1.12.0 原生 TUI 加载显式 extension 和本地 `fauxProvider`：已验证 `agent_settled`（正常/abort）、`sendUserMessage` idle/steer/followUp、运行中 manual-only skill + `steer` 的真实展开、`ctx.abort()`、`ctx.compact()`/`session_compact`/`context`、`getCommands`、`agent_settled` 后经注册 command 的 `ctx.reload()`（新实例继续服务）。该结果不代表正式实现验收；真实模型、自动 threshold/overflow 与同轮工具批次间压缩、`context` 实际历史注入及其持续性、完整 skill 发现/碰撞矩阵、人工 Escape、其它 delivery/template 组合仍需按版本做契约测试。tool 仍不得直接调用 `ctx.reload()`。
2. **PTY 宿主最小验证（`prototype/pi-tui-pty` 已完成 ConPTY 受限运行核对）。** 已用真实 PI 1.12.0 TUI + ConPTY + 独立 attach 客户端验证无客户端后台持续运行、晚到重放重建、首 Controller、只读 Observer 拒绝输入/resize、resize、显式 takeover、全部 detach 后 worker 存活、显式 shutdown。正式验收仍需在 DSH 侧边栏、Windows Terminal、VS Code 真实宿主中测色彩/行宽/重连/多 Observer，验证 `/tree`、extension 自定义 UI、真正 Windows Terminal/VS Code 交互与显式停止的完整产品语义。
3. **Hub 持久存储与 thread。** 稳定 thread_id、独占绑定、inbox/outbox、消息 id 去重、重启/强杀/中断、休眠按需冷恢复、human-owned 不自动启动、Takeover 仅人工空闲；模拟电脑重启。
4. **DSH 集成（`prototype/dsh-host-hooks` 已完成 Headless PTC 受限运行核对）。** 以安装包桌面运行时 `0.4.1-alpha.1` 为基线（npm CLI `0.4.0-rc.1` 不等同），在隔离 `DSH_HOME`、shipped `headless` 模板的默认 PTC 与本地脚本化 `LlmAdapter` 中已确认：外部 extension 经 `--patch` 加载；模型直调工具只有 `run_code`，nested `await tools.<name>()` 实际执行并返回 canonical JSON；自定义 source kind 到达 adapter；空闲 Agent 可被异步 `followup` 唤醒；`inject` 不唤醒且持久保留在后续请求；`inject` 后显式 `wake` 仍产生持久 user-role 输入；忙时 `steer` 在下一个 step boundary 先于早排队的 `followup` 送达且不抢占当前响应。正式实现/验收仍需覆盖真实前端与发行 UI、真实人工输入/审批路径、`pi_*` 工具 schema与回执、版本/发行物不符时拒绝、Legacy native 直调、真实 `cancel`/keepInbox 中止与队列清理、DSH 退出在途继续、重开补报告/interrupted，以及把 `inject` 误用于回填的负向测试；真实模型、跨进程 worker 与 `billion-context` 共存仍属后续验收。
5. **Skill 真值。** 在真实 TUI 安装 user/project/祖先/package 技能，含 `disable-model-invocation: true`；目录与 PI `get_commands` 一致；未 trust、坏文件、碰撞失败、别的 cwd 不出现；`pi_skills(refresh)` 与 idle 自动/human 不静默；DSH 选择后真实 transcript 是 PI 自己展开的技能指令；选错/删除/过期在发送前拒绝；运行中 `expandPromptTemplates:true + deliverAs` 可靠验证（原型已确认 manual-only skill + `steer` 路径收到 PI 自己展开的指令块；源码与 docs 的其它冲突路径、prompt templates、`followUp` 携带 skill 等仍须按版本实测判定）。
6. **共享聊天室。** DSH、PI、人(原生/attach)三类发言与系统事件完整记录且不重复；隐藏思考/工具流水不进入；按需 `pi_history`/`thread_history` 分页搜索只进请求者上下文；重启/压缩/分支后仍可查；新 session 新 room；显式删除确认级联。
7. **自动回填。** 默认 off 无自动历史内容；PI 若未来实现自动回填，启用后须验证原生 compaction 同轮下一次请求前可见且资料持续有效、无后续请求不额外叫醒、已可见不重复、每次丢失最多一次、被再次压缩不循环、预算生效、不写回 room 不触发完成；受限原型只确认 PI 手动压缩的 `session_compact`/`context` 可观察及消息形状（§4.1），实际注入/持续有效仍未验证。DSH 0.4.1-alpha.1 无等价非持久请求级挂点：除静态契约外，`prototype/dsh-host-hooks` 已运行确认 `inject`/`inject + wake` 是持久 user-role 路径，因此 **DSH 侧自动回填不在当前范围，保持关闭/按需，不得用持久消息冒充，也不把配置模式写成 `after-context-loss` 后悄悄改用 inject**。billion-context 0.1.219 在 DSH 0.4.1-alpha.1 下实际加载与 compaction gate 仍未验证（其 patch 仍引用已移除的 `preset-cordis`）；无可靠请求级信号或兼容性未证实则保持按需。
8. **安全与故障矩阵。** 未授权客户端不能写 PTY/读他 thread；token/ACL；extension 断链、PI 崩溃、hub 崩溃、DSH 重启、多个 thread 同时收工、大报告截断、U+2028/U+2029、未知 skill、无最终文本、人工 revoke、删除归档。

设计阶段到此收敛；后续如进入实现，以本文件、ADR 与验证结果为准，不把尚未测试的 alpha 内建行为或静态推断写成既成事实。
