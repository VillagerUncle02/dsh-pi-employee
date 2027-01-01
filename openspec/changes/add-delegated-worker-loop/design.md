# Design

## Context

动机与新能力边界见 [proposal.md](proposal.md)，可观察行为合同见各 capability 的 `specs/**/spec.md`。本设计只回答第一版如何实现这些合同。

仓库目前没有生产代码。设计依据来自三份受限原型：真实 PI 1.12.0 原生 TUI 在 Windows ConPTY 中后台运行并可 attach；PI bridge extension 的 idle 注入、`agent_settled` 与脚本化 provider；以及 DSH `0.4.1-alpha.1` 安装包中真实 Cordis/Agent/LlmAdapter 接口上的工具注册、异步 `followup` 和 inbox 行为。原型只证明受限路径，不把它们写成宿主 ABI 保证。

工程决定来自 ADR-0008–0027；其中与本设计直接相关的约束是：TypeScript 6.0.3 strict、Node 24.x、pnpm single monorepo、ESM 编译产物、Vitest 分层测试、ESLint type-aware＋Prettier＋`tsc`、内置 `node:sqlite`、本地 Pino 诊断日志、显式错误结果、按需用户态单例 hub、认证 Windows named pipe、绝不自动回答人类确认。

```text
 DSH host process                         Windows current user
 ┌───────────────────────┐   named pipe   ┌──────────────────────────┐
 │ dsh-pi-employee plugin│◄──────────────►│ PI Hub                   │
 │ pi_delegate + inbound │  NDJSON/auth   │ SQLite + outbox + router │
 │ report -> Agent.followup              │ PTY supervisor + screen  │
 └───────────────────────┘                └───────────┬──────────────┘
                                                      │ ConPTY
 dsh-pi attach / hub CLI ◄── named pipe ──────────────┤
                                                      ▼
                                        real native PI TUI + bridge extension
```

## Goals / Non-Goals

**Goals:**

- 用一条真实、可运行的纵向闭环验证 DSH 异步派工、PI 原生 TUI 后台执行、终端附着与持久报告唤醒。
- 用少量稳定 adapter seam 隔离 DSH alpha、PI extension、Windows PTY 和终端序列化；其他模块只依赖 contracts 与显式结果。
- 让每个失败、等待人工、重复输入与跨进程操作可定位，且默认不泄露 prompt、凭据或原始 PTY。
- 从第一项代码起建立可持续的工程基线，不先把原型脚本原样提升为产品。

**Non-Goals:**

- 不实现 proposal 与 spec 之外的监督工具、skills、history、人工事件、认领／Takeover／unshare、自动回填或面板。
- 不把 hub 做成模型代理、网络服务或 Windows Service；不替用户管理 PI auth、信任决定或项目扩展。
- 不在本 change 设计多 hub 集群、跨机器同步、POSIX PTY、long-term storage compaction 或 hub 崩溃后在途任务续跑。
- 不为未来功能预建空包、抽象层或通用事件总线；只保留被当前合同需要的 seam。

## Decisions

### D1 — 六个可独立构建的包，公共库编译、宿主产物自包含

| 包目录 | 包名 | 职责 | 交付边界 |
|---|---|---|---|
| `packages/contracts` | `@dsh-pi-employee/contracts` | 版本化协议 schema、错误码／类别、领域 ID、结果类型 | 库；不读取文件、不写日志 |
| `packages/diagnostics` | `@dsh-pi-employee/diagnostics` | 项目自有 Logger 接口、Pino adapter、关联上下文、白名单／redaction、轮转 sink | 库；各宿主进程内使用 |
| `packages/hub` | `@dsh-pi-employee/hub` | SQLite repository、migration、IPC server、thread/worker/outbox 编排、PTY 与屏幕状态、PiTrustResolver | 库／hub 进程入口 |
| `packages/cli` | `@dsh-pi-employee/cli`，bin `dsh-pi` | hub 启动和停止、`attach`；不承载业务状态机 | Node CLI 产物 |
| `packages/dsh-plugin` | `dsh-pi-employee` | DSH Cordis plugin、`pi_delegate`、真实 DSH session adapter、HubLink | DSH 原生 ESM bundle 与 bundle patch metadata |
| `packages/pi-bridge` | `@dsh-pi-employee/pi-bridge` | PI extension：注册 worker、接收任务、调用官方输入、接收 settle、上报结果 | 单个自包含 ESM extension 入口 |

- 根 `package.json` 为 private，固定 `packageManager: pnpm@12.18.0`，`engines.node` 限 Node 24.x；提交 lockfile。TypeScript 精确固定 `6.0.3`，所有包继承严格 `tsconfig`。
- 公共库由 `tsc -b` 产出 JS 与声明；DSH 插件和 PI extension 由 esbuild 打包为自包含 ESM，外部化 Node 内置模块和宿主明确提供的模块，其余运行时依赖（Zod、诊断库等）入包。Hub／CLI 通过 workspace 链接运行已编译 JS，不依赖 loader。
- 运行时校验用 Zod schema 作为单一来源并导出推断类型；共享协议不把 DSH 或 PI 的类型声明作为编译依赖。宿主 API 用窄的结构化 adapter 类型和运行时 capability probe，loader／打包形态在真实宿主 smoke test 中确认。
- 根脚本分开 `typecheck`、`lint`、`format:check`、`test`、`test:e2e`、`build`；CI 顺序可独立定位失败。

### D2 — 真实 DSH session adapter 与持久 HubLink

**取得发起者。** `pi_delegate` 通过 `ctx.tools.register(defineTool(...))` 注册，`execute(args, exec)` 从 `exec.agent` 取得实际调用 Agent，使用 `exec.agent.id`（安装版中等于共享 session/agent id）作为 `dsh_session_id`。缺少 Agent 时返回显式失败，不创建孤儿 thread。所有 Cordis/Agent API 访问集中在 `packages/dsh-plugin/src/dsh-host-adapter` 后，业务逻辑不直接依赖内部字段路径。

**插件生命周期。** 插件加载时创建单例 HubLink，先尝试连接当前用户的 hub；不存在则按 D20 启动一次再连接。HubLink 是持久 multiplexed connection，断线后只重连通知通道并重新宣告当前 live session；它不自动重放已派工的 `pi_delegate`。工具调用走同一连接的 request/response，报告走 hub 主动下发的 delivery。

**定位原 session。** 不捕获并永久持有第一次调用的 Agent 对象，也不调用 `inject`／`wake` 假装通知。适配器使用 `ctx.agents.list()`、`ctx.agents.get(dshSessionId)` 与公开 `agent/created` 生命周期通知维护 live session 集：

1. 连接或重连完成后，发送当前 `ctx.agents.list()` 的 session id 集合作为 `session.available`。
2. 之后每观察到 `agent/created`（含 resume 的新 Agent），发送该 session id 的 `session.available`；Agent 被 dispose 后从内存 live 集移除。
3. hub 只把报告推给其绑定的 `dsh_session_id`；插件每次投递前重新用 `ctx.agents.get(id)` 取活 Agent，不能找到就返回 `TARGET_NOT_LIVE`，不 ack，hub 保留 pending。

**投递形状。** 报告作为一条真实 DSH user message 经 `agent.followup(message)` 进入 `nextTurn`，不使用 `steer`、`inject` 或 `wake`。`message.id` 使用 hub 持久化的 `deliveryMessageId`，重投不变；`source.kind` 为通过 DSH `MessageSourceMap` 声明扩展的 `dsh-pi-report`；`content` 是带固定简短 header（`thread_id`、`report_id`、`status`、截断提示）和报告正文的文本 block。它不包含隐藏 system 指令。`followup` 返回表示已入队，插件随后发送 `report.ack`；若 Agent 在调用前消失或调用失败，不 ack。若 DSH 因同一 pending id 已存在而拒绝，按幂等已接受处理；若语义不明确则保留 pending 并报告可诊断失败。

**为何不做自动恢复原 session。** DSH session 由用户在前端重新打开；插件可以唤醒已经 live 的原 Agent，不调用内部 session controller 越权恢复会话。真实重启唤醒属于首个 change 的强制 contract test；如果该公开路径无法达成，必须停下调整方案，不能用 `inject` 或新建 DSH session 冒充。

### D3 — Hub 是按需单例，状态目录显式且可隔离

- 默认 home 为 `%LOCALAPPDATA%\dsh-pi-employee`；所有组件接受绝对路径环境变量 `DSH_PI_EMPLOYEE_HOME` 覆盖，测试必须指向临时目录。其下固定 `state/hub.sqlite3`、`logs/`、`run/hub.json`。不读取或改写 PI auth、DSH profile、用户 git 配置。
- Hub 入口由 `@dsh-pi-employee/cli` 的隐藏内部子命令或独立 bin 启动。插件通过 `process.execPath` 启动已构建 hub JS，`detached: true`、`windowsHide: true`、stdio 不继承 DSH TUI，子进程 unref；CLI 用相同入口启动并等待 `run/hub.json` 与健康握手就绪。
- 单例通过该用户确定性的 pipe 名上的独占监听取得；同一时刻第二个 hub bind 失败后连接首个实例，不产生第二写入者。`run/hub.json` 只含协议版本、pipe 名、短期本地 token、hub 实例 id 与 pid，以当前用户受限 ACL 创建；token 为随机 32 bytes，不写日志、不进错误摘要。
- 正常启动写 runtime 文件；退出删除它。客户端发现残留文件时尝试真实连接，不凭文件存在判断健康。`dsh-pi hub stop` 仅在无活跃 worker 时优雅关闭并清理 runtime 文件；有活跃 worker 时返回 `HUB_BUSY` 而不是悄悄打断。空闲 TTL、崩溃后自动接管与在途恢复不在本 change。
- Hub 仅持有进程生命周期与 SQLite 写入权；每个 worker 是单独子进程。它不调用模型、不持久化 provider key。

### D4 — IPC 是版本化 NDJSON over authenticated named pipe

- 所有消息是单行 UTF-8 JSON 对象，最大 1 MiB；超过上限、非法 JSON、缺字段或未知协议版本立即返回 `PROTOCOL_ERROR`／`PROTOCOL_VERSION_MISMATCH`，必要时关闭连接。Hub 使用共享 Zod discriminated union 解析每条消息。
- 首帧必须为 `hello`：`{protocolVersion: 1, token, clientKind: "dsh-plugin"|"pi-bridge"|"attach"|"cli", clientInstanceId, ...}`。认证失败或版本不符时只允许收到不带敏感信息的 error，然后断开。
- 连接按用途分为 DSH control、worker bridge、attach stream；同一连接内用 `requestId` 关联请求／响应，事件使用单向 notification。named pipe 只按当前用户 DACL 创建并拒绝额外 remote 访问；无 TCP/HTTP fallback。
- 主要消息族：

| 方向 | 消息 | 关键载荷 |
|---|---|---|
| DSH→hub | `delegate.request` | `requestId`, `correlationId`, `dshSessionId`, `workdir`, `content`, optional `description` |
| hub→DSH | `delegate.result` | accepted `{threadId,messageId,status:"accepted"}` 或显式 failure |
| hub→DSH | `report.deliver` | `reportId`, `deliveryMessageId`, `dshSessionId`, `threadId`, `status`, bounded `text`, `truncated`, optional diagnostic |
| DSH→hub | `report.ack` / `report.notDelivered` | `reportId` 与稳定原因；只有 ack 使 outbox 记为 delivered |
| DSH→hub | `session.available` | 当前或新 resume 的 `dshSessionId` 集合 |
| bridge→hub | `worker.register` | `threadId`, `workerInstanceId`, `workerToken`, `piSessionId`, `cwd` |
| hub→bridge | `worker.task` | `messageId`, `correlationId`, `content`（只文本） |
| bridge→hub | `worker.outcome` | `threadId`, `workerInstanceId`, 终态、最后非空文本或安全诊断码；同一 worker+interval 只接受一次 |
| attach↔hub | `attach.open`, `attach.opened`, `terminal.snapshot`, `terminal.output`, `terminal.input`, `terminal.resize`, `controller.takeover`, `attach.roleChanged`, `attach.closed` | 见 D7 |

- 所有成功／失败响应与任务终态分离；原始 Error stack 不进帧。Hub 给每个外部请求生成 `/继承 correlationId`，bridge 与 attach 日志沿用；message/report/thread 使用各自稳定 ID，不拿 correlationId 当主键。

### D5 — SQLite 是唯一持久状态，事务边界短而明确

使用 `node:sqlite` 的单个 `DatabaseSync` 只存在于 hub。连接启动时设置 `foreign_keys=ON`、`journal_mode=WAL`、`synchronous=FULL`、`busy_timeout=5000`；每次 schema migration 在自己的事务内，版本记录在 `schema_migrations`。迁移是代码包内只向前编号 SQL，不在运行时读仓库外部任意脚本。

首个 migration 建立以下最小概念表（字段细节在 migration 中固定）：

- `threads`：`thread_id` 主键、`dsh_session_id`、建立后补齐的 `pi_session_id`、`cwd`、`ownership = hub-managed`、创建／更新时间。thread 创建后永不因 worker 退出而换身份。
- `messages`：DSH 接受的 `message_id` 主键、`thread_id` 外键、`correlation_id`、`kind = text`、`content`、可选 `description`、接受时间；唯一主键即重投去重依据。
- `interval_runs`：hub 跟踪的忙碌周期标识、所属 thread、可选触发 message、收工时间和状态；第一版每个已接受 DSH 任务只有一个待执行 interval，同时为人类在 TUI 触发的新 interval 留出可选触发来源而不伪造 DSH 消息。
- `reports`：`report_id` 主键、`interval_id` 唯一、`thread_id`、`source_message_id` 可空、`delivery_message_id` 唯一、`correlation_id`、`status`、`body`、`truncated`、可选稳定诊断码／摘要、`created_at`、`delivered_at`。未交付报告即 outbox；不另建会与 reports 不一致的第二真相表。

接受派工的顺序固定为：验证输入与 trust → 一个事务写 `threads` 与 `messages` → commit → 返回 accepted → 再异步启动 worker。任何写入失败不返回 accepted。报告在内存完成前先以事务写 `reports`，success 通知只在 commit 后发。报告正文交付上限默认 32 KiB，按 UTF-8 字符边界截断并置 `truncated`；hub 保留捕获到的完整正文，超过 bridge 捕获硬上限的最长输出仍完整保存在 PI 自有 session 中。

关闭／重启 hub 后，repository 重新读取未交付 reports 与未完成的 thread 状态；第一版不自动继续在途 worker，相关执行不作为成功报告。没有旧生产数据需要迁移；回滚只删除隔离测试 home 或本地构建产物。

### D6 — Worker 是 hub 拥有的原生 PTY 子进程，bridge 通过 env 令牌登记

- 每个已接受新 thread 由 hub 分配 `workerInstanceId` 与每 worker 随机 `workerToken`，仅通过子进程 env（`DSH_PI_*`）交给该 PI 进程；token 不写日志或 SQLite 明文字段。worker 进程是按需替换的 incarnation，持久身份只有 thread。
- Hub 启动真实 PI CLI 的交互式原生 TUI：cwd 固定为请求 workdir，env 继承用户运行环境并设置 `TERM=xterm-256color`、`COLORTERM=truecolor` 与 hub 连接信息；命令行显式加 `--extension <built pi-bridge entry>`，不加 `--mode rpc`、不关掉用户正常扩展／技能／会话持久化。PI 可执行路径由可配置 resolver 解析（默认用户 PATH 中的 `pi`，测试通过配置指向同一安装版），不接受 DSH 模型给出的任意可执行文件。
- PTY 适配器先固定原型验证的 `@homebridge/node-pty-prebuilt-multiarch@0.15.0`；不得依赖其报告的 `child.pid` 判活，使用 handle 生命周期、`onExit`、输出活动与 hub 关闭事件。PTY 与 Windows 绑定隔离在 `HubPtyHost` 后，未来 POSIX 仅替换该 adapter。
- process 输出按到达顺序作为二进制 chunk 交给 headless terminal mirror（`@xterm/headless@6.0.0`，序列化用与它兼容的官方 serialize addon），同时广播给 attach；无 attach 时仍持续消费，初始虚拟尺寸 120×36。最后一个 Controller 离开后保留其最后尺寸，不自动缩回。
- Hub 写完 accepted 后启动 worker。spawn 成功但 extension 未在配置超时内登记，或 PTY exit/timeout/bridge 连接中断 → 终止并回收该 worker 拥有的进程，写 `failed` 报告（如 `PI_START_FAILED`／`BRIDGE_DISCONNECTED`），不把状态留成 running，不自动重启。
- Bridge 在 `session_start` 用 `ctx.sessionManager.getSessionId()` 取得 PI 自己的 session id，带 env 凭据向 hub `worker.register`；hub 核对 thread、workerInstanceId 与 token 后补记 `pi_session_id`，再发送一次 `worker.task`。bridge 用内存 seen-message-id 集合保证同一 worker 内重送不重复调用 `pi.sendUserMessage(content)`；纯文本不启用 skill/template 展开，不传 deliverAs 模拟 steer。
- Bridge 维护当前 interval：只由 hub task 或真实 user 输入开启，收到唯一 `agent_settled` 收束；记录本次 interval 最后一段非空 assistant 文本。正常 settled 且有文本→`completed`；正常 settled 无文本→`incomplete`；模型错误、进程异常或连接断→`failed` 加稳定诊断码与有界摘要。最终 outcome 通过同一 worker 凭据上报，hub 只接受一次并先持久化 report。
- Bridge 不注册任何确认控件给自动调用；对 PI `project_trust` 事件只观察并返回 undecided／向 hub 发 `human_attention_required`，绝不替人选择。其他 extension 的 `ctx.ui.confirm/select/input` 若无法被本项目 bridge 可靠观察，不猜屏幕文字、不自动按键，保持真实 running 并需人 attach；bridge 自己第一版不弹交互对话框。

**Trust 预检。** Hub 内 `PiTrustResolver` 是只读、版本限定的 adapter：按 PI 1.12.0 的 protected-resource 列表检查 cwd／祖先，结合该 PI agent dir 的 settings `defaultProjectTrust` 与 `trust.json` 最近祖先决定。即使解析结果是已保存的 trust／no-trust 或全局 always／never，都按 PI 自身策略启动；只有“资源需要决定且最终落在 ask 且无人预先决定”才在创建 thread 前返回 `HUMAN_ATTENTION_REQUIRED`。Resolver 不认识版本／格式时 fail closed 到需要人处理，不自行写 trust.json、不传 `--approve`。真实 1.12.0 契约测试覆盖 saved allow、saved deny、parent inheritance、bare `.pi`、default ask/always/never。

### D7 — Attach 用有界屏幕快照加增量流，控制权由 hub 单点裁决

**不沿用原型的无界历史回放。** 正式 attach 的初始状态是 hub 的 headless terminal mirror 的当前屏幕。Hub 为 PTY 输出分配单调 `seq` 并依次写入 mirror；attach 打开时 hub 在 mirror 已处理到当前 seq N 后串行化屏幕（文字、颜色、光标／alt-screen 等可见状态），把 snapshot 标为 N，再发送 N 之后的已排队实时 chunk；注册期间新 chunk 先缓冲，snapshot 发出后按序 flush，不能让晚到客户端漏字节或收到重复旧字节。

- `terminal.output` 与 `terminal.input` 的原始字节用 base64 放在 JSON 帧中；attach 客户端只把 snapshot／output 写到 stdout，进入 raw mode，退出／错误时恢复终端状态。
- 第一个 attach 在无 Controller 时取得 Controller；已有 Controller 时默认 Observer。`--takeover` 是明确请求，hub 原子把旧 Controller 降级并向双方发 `attach.roleChanged`；旧端之后的 input／resize 一律 `PERMISSION_DENIED` 类显式失败且不写 PTY。
- Controller 输入原样转交 PTY；DSH extension 结构化任务完全绕开 Controller 检查。Controller resize 调 PTY 尺寸并同步更新 mirror 的 rows／cols；由新尺寸下真实 PTY 输出驱动后续重绘，已有 Observer 收到 `terminal.resized` 控制事件并按新尺寸渲染，不把旧尺寸 snapshot 当作新尺寸状态。
- 保留原型验证的 Ctrl+] detach 识别：既识别裸 `0x1d`，也识别外层 ConPTY 把 Ctrl+] 编成 Win32 input mode 的 `CSI 221;27;29;1;8;1_` 类事件，不把该保留键转发给 PI。连接关闭／进程退出即从 hub 客户端表移除并释放 Controller；最后客户端离开不杀 worker。
- 显式 `dsh-pi hub stop` 是独立于 attach 的 worker 生命周期动作，本 change 对活跃 worker 返回冲突，不靠关闭窗口停止任务。

### D8 — 诊断日志是本地可观测性层，不决定业务成败

- `diagnostics` 包定义 `DiagnosticLogger` 与 `log(eventCode, safeFields)`；Pino 只在 adapter 内。每个进程实例创建独立文件 `logs/<component>/<instanceId>.jsonl`，自实现可控的同步 rotating sink，不启用 Pino worker-thread transport，不跨进程共享文件。
- 行 envelope 至少含 `time`、`level`、`event`、`component`、`pid`、`instanceId`；可选 `correlationId`、`threadId`、`messageId`、`taskId`、`reportId`、`code`、`category`、`retryable`、耗时／计数等有界标量。事件名使用稳定点分码（如 `delegation.accepted`、`worker.settled`、`report.delivered`），自由文本仅辅助。
- 日志写入失败只在允许的 stderr 诊断中报告一次，不使派工、报告或 PTY 操作失败；不递归记录 logger 错误正文／环境。
- 默认 `info`，debug 仅由配置 env 或单次 CLI 开关按组件开启；白名单事件调用只允许安全字段。Pino redaction 覆盖常见敏感键作为 defense-in-depth；任何层都不能记录 prompt、content、报告正文、PTY 字节、共享聊天内容、工具输入输出、env 对象或 token。stack 仅对捕获到的意外内部异常写入受限本地日志，边界只返回错误码与摘要。
- 默认 sink 单文件 5 MiB、活动+轮转最多 3 个、清理 7 天前非活动文件、整个诊断根默认 200 MiB 上限；常量有测试覆盖，后续可配置而路径／字段约定不变。启动与低频维护时只清理旧的非活动文件，忽略并发 unlink 的 ENOENT。
- attach 的人类可读错误写到 stderr／退出后的正常屏幕区域，stdout 在 raw TUI 期间只包含终端协议数据；不把日志 append 到 stdout 或 TUI 缓冲区。

### D9 — 显式错误结果与稳定 registries

- `contracts` 导出统一 `Result<T>`／`Failure`、错误码 registry 与类别映射。边界（DSH tool execute、IPC router、bridge→hub outcome、attach control）捕获未知异常并映射到 `INTERNAL`，写入本地安全诊断后返回无 stack 结构。
- 初版类别限 ADR-0020；最小错误码从实际合同提取：`INVALID_INPUT`、`INVALID_WORKDIR`、`HUMAN_ATTENTION_REQUIRED`、`HUB_UNAVAILABLE`、`HUB_BUSY`、`AUTHENTICATION_FAILED`、`PROTOCOL_VERSION_MISMATCH`、`PROTOCOL_ERROR`、`THREAD_NOT_FOUND`、`ROLE_FORBIDDEN`、`TARGET_NOT_LIVE`、`PI_START_FAILED`、`BRIDGE_DISCONNECTED`、`PI_HOST_UNSUPPORTED`、`INTERNAL`。registry 每个码固定 category、默认 retryable 与用户可读摘要模板；新增码集中管理。
- `retryable` 默认 false；`HUB_UNAVAILABLE` 仅表示未接受的连接失败时可标 true 作为建议，不触发自动重发；`HUMAN_ATTENTION_REQUIRED`、参数错误、角色拒绝、派工结果未知等 false。报告 status `failed`/`incomplete` 是任务终态，不是 failure result 类别。
- 去重与结果未知：同一 message id 的 `delegate.request` 重送返回既有 accepted；报告未收到 ack 用同一 delivery id 再推，不生成新报告。组件绝不自动重跑派工或 PI 工具。

## Testing Seams and Strategy

这是对 Matt `/to-spec` 的 Testing Decisions 与 `/tdd` seam 纪律的落地：测试只从公开接口验证外部行为，优先走最高 seam；实现细节（私有函数、xterm 内部缓冲、Pino 输出格式细节）不锁。每个垂直切片先写公开行为失败测试，再最小实现。

**主验收 seam（最高）：真实宿主边界。** 在隔离 `DSH_HOME`、隔离 PI agent dir、临时工作目录、脚本化 LlmAdapter／faux provider 下，通过真实 DSH 工具 `await tools.pi_delegate(...)` 发出派工，观察原真实 DSH Agent 收到 `dsh-pi-report` user message；通过真实 `dsh-pi attach` 进程观察同一原生 PI TUI；通过关闭／重开 DSH session 观察 pending report。验收不直接调用 hub 私有方法或断言内部调度变量。

**辅助 seam（同一外部行为的分层，不另起一套真相）：**

| Seam | 被测公开面 | 负责的行为／测试类型 |
|---|---|---|
| S1 `pi_delegate` → DSH Agent | 真实 DSH Headless PTC 工具调用、原 Agent inbox／followup | 接受与持久、原 session 定位、忙时 nextTurn、重开唤醒、真实 DSH source／id 形状（integration + E2E） |
| S2 Hub typed pipe／CLI | 真实 hub 进程、真实 named pipe、真实 SQLite、`dsh-pi` 命令 | 单例与认证、schema/migration、去重、accepted 回执、outbox 状态、`hub stop`、重启后读取；不模拟 DB 行为（integration） |
| S3 PI bridge in real PI | 真实 PI 1.12.0 原生 TUI under ConPTY，测试 provider 控制成功／无文本／报错，真实 bridge extension | 官方输入来源、真实 `agent_settled`、终态与截断、trust 等待、原生屏幕（integration/E2E） |
| S4 Attach terminal | 真实 hub PTY worker，从 PTY 启动真实 `dsh-pi attach` 与哑 Observer 客户端，xterm headless 读屏幕 | 晚到快照、实时输出、Controller 独占、Observer 拒绝、takeover、Ctrl+] detach、重连状态（integration；真实宿主矩阵手工 smoke） |
| S5 Contracts & diagnostics | 导出的 Zod schemas、错误 registry、Logger facade 与真实日志文件；测试注入 clock／threshold | 协议版本、非法帧、错误类别／retryable、稳定事件码、correlation 传播、白名单与轮转上限（unit/contract） |

**测试夹具与隔离规则：**

- 生产代码不包含 faux provider、原型探针名或测试后门。脚本化 PI provider 是仅测试加载的 extension；脚本化 DSH `LlmAdapter` 只在隔离 profile patch 中注册。两者从不读取真实凭据或网络，运行前清理 credential-like env。
- E2E 使用已安装的 DSH 桌面 runtime（经 `ELECTRON_RUN_AS_NODE` + desktop-host CLI）与 PI 1.12.0，路径通过测试环境配置解析，不写死某台用户目录；真实宿主 smoke 结果记录版本与发行物，不进入默认快测试。
- `pnpm test` 只跑无需真实宿主安装的 unit／contract 与本地进程 integration；`pnpm test:e2e` 跑真实 DSH／PI／ConPTY／attach，终端用例默认串行，每个用例有界超时并回收子进程树。失败日志与屏幕证据写到 gitignored artifacts。
- 测试不要求真实模型或真实用户 DSH/PI profile；也不把原型文件当产品模块导入。原型只作为行为先例（prior art）：`prototype/pi-tui-pty/verify.js`、`prototype/pi-bridge-extension/verify.js`、`prototype/dsh-host-hooks/verify.js` 的脚本化模型、隔离 home、动态端口／会话断言可改写为生产测试，但去掉 HTTP token、探针工具和全历史回放。
- 每条 spec 场景映射到至少一个 seam 测试；无法自动化的真实终端视觉检查列为明确手工 smoke，不假称已自动验证。

## Risks / Trade-offs

- **[DSH alpha 公共路径不稳定：真实工具、resume 事件、followup 语义可能和静态阅读不同]** → 把首个实现切片就压到真实 DSH 会话验收，接口全部收拢在 DSH adapter；先证明 tool→followup→resume 再扩展监督功能。若不存在公开恢复路径，按已定边界停下重议，不能改用 `inject` 或伪造 session。
- **[followup 入队返回与 hub 持久 ack 之间存在崩溃窗口，DSH 不承诺 exactly-once]** → 同一报告永远复用持久 `deliveryMessageId` 与 `reportId`，只在 followup 返回后 ack；按已接受重复 id 幂等处理，并专门测 DSH 忙／离线／重开；若 DSH 实际会重复唤醒或吞掉已入队报告，本 change 不能带病宣称 once，需要修协议或调整设计。
- **[Trust 预检复制 PI 决策规则会随 PI 升级漂移]** → 只支持声明的 PI 1.12.0，只读、fail closed、不写 trust.json、不传 `--approve`；契约测试覆盖规则矩阵并以版本不符拒绝替代猜测。真实 TUI 中第三方 extension 的对话框仍可能无法观察，这是已声明边界，不通过屏幕猜测扩权。
- **[原型只验证全历史重放，生产屏幕快照序列化是新路径]** → 以 xterm headless mirror 的 seq 屏障、snapshot 后缓冲 tail 保证不丢／不重，使用真实 Windows Terminal／DSH 侧栏终端 smoke 验证颜色、光标、alt screen、resize 与离屏恢复；若 serialize addon 与 headless 不兼容，先选择受控 VT 状态快照方案，不退回无界 replay。
- **[Node-pty Windows 预编译包生命周期细节与 Node 24／ConPTY 绑定]** → 仅 hub 依赖 native PTY 并封装在一个 adapter；以真实 PI TUI 子进程、onExit 和子进程清理测试验证，不读不可靠 pid。失败按显式启动／断链错误回收，不自动重启副作用工作。
- **[内置 SQLite 同步调用阻塞 hub 事件循环]** → 事务只做短小本地写入，不在事务内等待 PTY／IPC；migration 启动时完成。若实测长报告写入阻塞 attach 流，则分块或移 worker thread，但不改变 repository 公共接口。
- **[在一个宿主进程里打包 Pino 与自写轮转会增大 bundle 或干扰退出]** → 仅依赖纯 JS 同步路径、不要 transport worker；两种真实宿主做加载／退出 smoke，日志失败不传播为业务失败。
- **[首个 change 跨越审批、持久、进程、终端与真实宿主，范围仍偏大]** → tasks 按可演示切片排序，先打通最小真实派工与报告，再完成 attach 细节与诊断加固；任何未通过 seam 合同的能力不能以 mock 结果宣称完成。非目标不顺手加入。

## Migration Plan

这是 greenfield 仓库，没有生产数据或已发布用户需要迁移。

1. 在根建立 pnpm workspace、TS 6.0.3／Node 24 约束、质量脚本与空包骨架；先确认 `typecheck/lint/format:check/test/build` 基线可运行。
2. 实现 contracts 与 diagnostics，再实现 hub 的 SQLite schema v1、migration runner、typed pipe 与单例生命周期；通过公开 hub seam 测试后才接 PTY。
3. 实现 PI bridge 与 hub-managed worker 启动／登记／输入／settle／report 持久化，用真实 PI＋脚本化 provider 打通 worker 侧。
4. 实现 DSH adapter、真实 session 捕获、HubLink、followup 与重开补送，用真实 DSH 隔离 profile 打通派工侧。
5. 实现 attach 快照／控制与错误、日志收尾，完成纵向 E2E 和宿主 smoke；只保留文档和验证通过的产物。

回滚：本 change 不修改生产数据库、不发布 npm、不改真实用户 profile。回退代码和隔离 profile 链接即可；测试与开发生成的 home、日志、artifacts 全在 gitignored 临时目录。第一条 schema migration 只向前，破坏性 schema 改动必须由后续 change 自己提供迁移，不回写已应用 migration。

## Open Questions

无会改变本设计或任务拆分的未决问题。bundled host ESM 的确切 loader 细节、xterm serialize addon 实例可用性和真实 DSH resume 事件路径是需在首轮合同测试中证明的技术假设，已分别落在对应 task 与风险缓解中；若实测失败，按该任务的 stop condition 处理，不在文档中假装已证实。
