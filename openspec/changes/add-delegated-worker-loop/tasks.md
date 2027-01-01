# Tasks

执行纪律：每个行为任务先在 design 指定的公开 seam 写失败测试，再写最小实现到通过；不测私有函数或复制实现公式。每组在自己的任务内完成其测试与必要文档，不把测试债拖到最后。下列任务只描述计划，当前均未开始。

## 1. 工程基线

- [ ] 1.1 建立 private 根包、`pnpm-workspace.yaml`、六个包目录和最小公开入口，固定 `pnpm@12.18.0`、Node 24.x、TypeScript `6.0.3`；Verify: `pnpm install` 生成并提交 lockfile，`pnpm exec tsc --version` 精确输出 `Version 6.0.3`，workspace 列表与包清单一致。
- [ ] 1.2 建立严格基础 `tsconfig`、project references 与逐包 esbuild 入口：公共库产 JS／声明，DSH 插件和 PI extension 产自包含 ESM；Verify: `pnpm build` 成功，两个宿主 bundle 不残留未解析的 workspace 导入且可被 Node 作为 ESM 导入 smoke test 通过。
- [ ] 1.3 配置 ESLint flat config＋typescript-eslint type-aware、Prettier、Vitest 与分开的 `typecheck`、`lint`、`format:check`、`test`、`test:e2e` 脚本；Verify: 在最小公开导入 smoke test 上 `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build` 全部通过，故意引入一个 floating promise 时 lint 确实失败并随后移除。
- [ ] 1.4 写根 `README.md`：包职责表、固定版本、开发命令、隔离 home／真实宿主测试前提与不读取真实用户 profile 的规则；Verify: 新环境按 README 的冻结安装、构建、测试命令逐条执行通过，链接和脚本名无过期项。

## 2. Contracts、错误与诊断基础

- [ ] 2.1 在 contracts 实现 `Result<T>`／Failure、稳定错误码 registry、九类 category 与默认 `retryable` 映射，覆盖本 change 所需代码含 `INVALID_INPUT`、`INVALID_WORKDIR`、`HUMAN_ATTENTION_REQUIRED`、`HUB_UNAVAILABLE`、`HUB_BUSY`、`ROLE_FORBIDDEN`、`PI_START_FAILED`、`BRIDGE_DISCONNECTED` 等；Verify: 公共导出 contract tests 证明每个码有唯一映射、默认不可盲目重试，边界把未知异常转成不含 stack 的 `INTERNAL`。
- [ ] 2.2 在 contracts 定义协议 v1 的 Zod hello、delegate、report、session、worker、attach 消息判别联合及大小／字段约束；Verify: 每个合法帧往返解析一致，缺字段、未知 type／version、非法路径或超 1 MiB 输入返回结构化协议失败而不抛出未处理异常。
- [ ] 2.3 在 diagnostics 实现项目 Logger 接口、Pino adapter、每进程文件 sink、关联上下文与稳定事件码字段；Verify: 两个独立进程实例写不同文件且每行可按 JSON 解析，含 time／level／event／component／pid／instanceId，child context 正确带 correlation 与领域 id。
- [ ] 2.4 在 diagnostics 实现白名单安全字段、Pino redaction 第二道防线、默认 info／显式 debug、5 MiB×3 轮转、7 天旧文件清理与 200 MiB 目录上限，使用可注入 clock／阈值测试；Verify: 写入超阈值和过期夹具后活动文件、代数、旧文件清理与总量不变量均成立；prompt／报告正文／PTY 标记／token 永不落盘，开启 debug 也不放宽限制。
- [ ] 2.5 编写 `docs/engineering/diagnostics-and-errors.md`，说明 Diagnostic log 与 Shared thread log 的区别、目录／字段约定、错误码／类别使用法与日志失败不影响业务的规则；Verify: 文档中列出的错误码、事件前缀及默认数值与 exported registry／诊断常量测试一致，示例命令可运行。

## 3. Hub 持久化、命名管道与进程入口

- [ ] 3.1 实现 hub home 路径解析、`node:sqlite` 连接 pragmas、migration runner 与 v1 schema（threads、messages、interval_runs、reports）；Verify: 空临时库应用 migration 后 `schema_migrations` 只有 v1，外键／唯一约束拒绝重复 message id、重复 interval report 与无效 thread 引用，重开数据库保留记录。
- [ ] 3.2 实现 thread／message 接受事务、message-id 去重、report 持久化与 outbox 查询／ack／delivery-message-id 保持；Verify: 经真实临时 SQLite 行为测试证明 commit 后才返回 accepted、重复 message 不建第二个 thread／任务、同 interval 重复 outcome 不写第二报告、未 ack 报告持续待送、ack 后不再待送。
- [ ] 3.3 实现受限 runtime 文件与 token、Windows named pipe 服务端、确定性用户 pipe 独占绑定、NDJSON 限长解析、hello 认证与协议版本握手；Verify: 在隔离 home 下真实 pipe 测试首个 hub 成功、并发第二实例只连入首个；缺 token／错 token／错版本／非法或超大帧被拒且无状态改变；不存在 TCP 监听路径。
- [ ] 3.4 实现 hub 请求路由的公共边界：health、delegate 基础校验流转、未授权角色拒绝、统一失败映射、仅无活跃 worker 时允许优雅 stop；Verify: 通过真实 pipe 客户端调用得到结构化成功／失败，验证 stop 在有空闲 worker 记录但不活跃时成功、活跃 worker 时 `HUB_BUSY` 且 runtime 文件不被误删。
- [ ] 3.5 实现 `dsh-pi hub start|stop|status` 与按需后台启动器（detach、windowsHide、不继承 TUI stdio、等待就绪且超时有界），并写 `docs/operations/hub.md` 说明 home、runtime 文件、退出与隔离方式；Verify: 从清理的隔离 home 运行文档命令，status 能真实连接，重复 start 不产生第二实例，stop 清理 runtime 文件，文档命令与 `dsh-pi --help` 一致。

## 4. PI trust 预检、PTY 宿主与虚拟屏幕

- [ ] 4.1 实现只读 `PiTrustResolver`，按 PI 1.12.0 的受保护资源、祖先优先 `trust.json` 与 settings `defaultProjectTrust` 决策；不写 PI 文件、不传 approve 参数；Verify: 在临时 workdir／agent dir 上覆盖无受保护资源、saved allow、saved deny、父目录继承、裸 `.pi`、ask／always／never 及未知格式 fail-closed，只有最终会询问的情形返回 `HUMAN_ATTENTION_REQUIRED`。
- [ ] 4.2 实现 `HubPtyHost` Windows adapter：以可解析 PI 命令启动原生进程、传递受控 env、chunk 字节与 seq、写入、resize、onExit 与回收进程树，默认虚拟尺寸 120×36；Verify: 用真实 ConPTY 测试子进程回显输入与尺寸、确认 onExit 触发、终止后无残留子进程，不依赖 pty 报告 pid。
- [ ] 4.3 实现 headless terminal mirror：按 seq 消费 PTY 输出、维护可序列化屏幕状态并支持 resize／close；Verify: 对彩色文本、换行、清屏、alt-screen／游标用例，serialize 后的快照经真实 xterm 终端回放得到与 mirror 同尺寸的可见文本、属性与游标；不兼容则记录证据并停下改方案，不退回无界原样重放。
- [ ] 4.4 实现 hub 侧 WorkerManager：分配 workerInstanceId／workerToken、spawn PI 原生 TUI 附 bridge 路径、等待 worker.register 超时、发送一次 task、处理 outcome／exit／断链、失败时回收 worker 并写报告；Verify: 以独立测试子进程走真实 named pipe／ConPTY（仅测试替身）覆盖登记成功、迟到登记超时、正常 outcome、重复 outcome、进程异常和断链，确保持久报告只写一次且失败后无 running 幽灵 worker。

## 5. PI bridge extension 与真实 PI worker

- [ ] 5.1 实现 PI bridge 的结构化 host adapter 与 extension 入口：仅当 hub env 完整时启用、在 `session_start` 用官方 SessionManager 读取 PI session id、认证连接并 `worker.register`，缺失 env 时正常 PI 启动保持无副作用；Verify: 把构建产物经 `--extension` 加载到真实 PI 1.12.0 原生 TUI（隔离 agent dir＋脚本 provider），测试观察到正确 thread／worker 身份登记，普通无 env PI 启动不连接。
- [ ] 5.2 在 bridge 实现接收 `worker.task`、seen-message-id 去重与 `pi.sendUserMessage(content)` 纯文本注入，不伪造 PTY 按键、不启用模板展开、不当作 steer；Verify: 真实 PI 原生 TUI＋脚本 provider 的下一模型请求收到一次 extension source 的文本 user message，重发同 message id 不产生第二请求，连接记录中无伪造输入。
- [ ] 5.3 在 bridge 实现 interval 与 outcome：追踪从任务／真实 user 输入到唯一 `agent_settled` 的周期，提取最后一段非空 assistant 文本，区分 completed／incomplete／failed 与稳定诊断码，并经认证连接上报一次；Verify: 真实 PI 脚本化场景分别产生正常文本、空最终文本、模型错误，断言终态／文本正确、重复 settled 不重复 outcome、诊断不含敏感正文。
- [ ] 5.4 在 bridge 实现可观察的人类等待：只观察 `project_trust`／bridge 自身可确认门并上报 `human_attention_required`，绝不选择答案或操作 TUI；Verify: 真实 PI 隔离场景中触发可观察 trust 等待时 hub 收到事件且任务不结算 completed／failed，待人处理继续后只产生一个正常终态；不承诺自动识别第三方 opaque 对话框并在文档说明。
- [ ] 5.5 将 WorkerManager 接到真实安装版 PI：解析用户 `pi` 命令，在真实 ConPTY 后台启动原生 TUI＋bridge，无 attach 也完成注入、settled 与持久报告；写 `docs/operations/pi-workers.md` 记录 env、路径、trust 边界与 opaque UI 限制；Verify: `pnpm test:e2e -- pi-worker` 通过真实 PI＋脚本 provider 得出 completed 报告、无 attach 持续消费、启动失败／extension 未登记有界失败且清理，无真实凭据／用户 profile 访问。

## 6. DSH 插件与真实会话报告回路

- [ ] 6.1 建立可被 DSH 0.4.1-alpha.1 原生加载的 `dsh-pi-employee` 包入口／必要 bundle patch metadata 和窄 DSH host adapter，经 `ctx.tools.register(defineTool(...))` 注册 `pi_delegate` 的严格 schema（content、绝对 workdir、可选 description）；Verify: 安装包内置运行时以隔离 `DSH_HOME`／headless profile 加载构建产物后，默认 PTC 的 `run_code` 内可 `await tools.pi_delegate(...)` 调用，参数非法被 schema／处理拒绝且没有真实模型调用。
- [ ] 6.2 接通真实工具调用：从 `exec.agent.id` 取得调用 DSH session，HubLink 按需启动／连接 hub并发送带 correlationId 的 `delegate.request`，成功返回 accepted＋thread_id＋message_id；把输入／workdir／trust／hub 不可用映射为稳定失败且不留幽灵状态；Verify: 真实 DSH 会话中脚本 adapter 发起 nested `tools.pi_delegate` 后工具结果为 accepted 且 SQLite 归属真实 `exec.agent.id`；非法 workdir、未解决 trust、无 hub 场景返回对应失败且无 thread／worker 记录。
- [ ] 6.3 实现 DSH 侧 live session 集与报告投递：用 `ctx.agents.list/get`、`agent/created` 维护目标；通过 `agent.followup` 投递持久 `deliveryMessageId` 与自定义 `dsh-pi-report` source，成功后 ack；仅原目标 session 可收到，忙时下一 turn 排队不抢占；Verify: 真实 DSH 隔离会话＋脚本 adapter 的 A 空闲被唤醒、A 忙时不打断、B 收到零条、tool invoked source 到达 adapter，重复 live notification 不重复投递。
- [ ] 6.4 完成离线与重开闭环：DSH 退出时 worker 仍完成后报告留 pending，重建真实 DSH 进程并恢复原 session id 后插件重新宣告／hub 补送一次，ack 持久化后不再唤醒；处理 followup 成功但 ack 丢失窗口的幂等策略；Verify: 真实 DSH 隔离 profile 测试覆盖 DSH 关闭重开与重复 session.available，只有原 session 收到同一报告一次；专门测试同 delivery id 的重复 followup 行为，若 DSH 不提供可满足合同的幂等／去重语义则任务失败并停下报告，不宣称通过。
- [ ] 6.5 写 `docs/usage/dsh-plugin.md`：本地隔离 profile 链接步骤、`pi_delegate` 参数／accepted 与 report 示例、忙／离线行为、不支持的工具与人工确认边界；Verify: 在全新隔离测试 profile 按文档加载构建产物并运行一条脚本化派工，文档中的实际工具名、返回字段和示例脚本与结果一致。

## 7. Terminal attach 快照、控制权与客户端

- [ ] 7.1 在 hub 实现 attach broker：注册／注销客户端、首获 Controller、Observer 只读、显式 takeover 与角色通知、input／resize 写入 PTY 前鉴权、无 Controller 保留最后尺寸；输入与 resize 的 Observer 请求返回 `ROLE_FORBIDDEN` 且不改变 PTY；Verify: 真实 named pipe／hub＋PTY 测试两个客户端角色正确、非法输入／resize 被拒且屏幕不变、takeover 后旧端被拒新端生效、全 detach worker 仍运行。
- [ ] 7.2 实现 snapshot＋tail 缓冲：mirror 处理到 seq N 后生成当前屏幕，注册期间新 chunks 排队并在 snapshot 后按序发送，验证无丢无重；Verify: 在持续输出和 resize 下连接多个晚到客户端，用 headless xterm 回放各自收到的 snapshot＋tail 得到的屏幕与 hub mirror 当前状态一致，重连恢复此前输入文本。
- [ ] 7.3 实现 `dsh-pi attach <thread_id> [--takeover]` 真实终端客户端：raw mode、stdout 只写终端协议、snapshot／output 显示、Controller input／resize、Observer 默认且带 takeover 请求、裸 `0x1d` 与 ConPTY Win32 Ctrl+] 编码识别、detach／断线恢复终端并释放角色；致命错误可读且不污染 TUI，按配置写诊断；Verify: 在 PTY 中启动构建后的真实 attach 对实际 hub PTY worker 做输入／退出／重连／双客户端测试，断言角色、屏幕文本、退出码、worker 存活和无日志正文混入 stdout。
- [ ] 7.4 写 `docs/usage/attach.md`：命令、默认角色、`--takeover` 与 Ctrl+] detach、只读承诺、关闭窗口不杀 worker、当前不支持第三方对话框自动识别；Verify: 文档命令与 `dsh-pi attach --help` 一致，并在隔离环境按示例完成一次控制、一次 observer 拒绝与一次重连。

## 8. 跨组件验收与收尾

- [ ] 8.1 增加跨全部真实组件的首要 E2E：独立 `DSH_HOME` 的安装版 DSH Headless PTC 用脚本 LlmAdapter 经 `tools.pi_delegate` 派含随机标记的文本任务，真实 hub 启动隔离真实 PI 原生 TUI＋bridge＋脚本 provider 返回标记，原真实 DSH Agent 以 followup 收到唯一 completed 报告；另一场景 DSH 在途退出后重开原 session 收到一个待送报告；Verify: `pnpm test:e2e -- delegated-loop` 通过，断言真实 session id／source／report id、一次模型调用、一次报告唤醒与无第二个目标；真实 DSH/PI 版本不符或缺件时明确失败。
- [ ] 8.2 在首要 E2E 产物上核对可观测性与隐私：同一派工的 DSH 插件、hub、bridge、attach（若参与）诊断日志按 correlationId 可串联，事件码／进程实例字段完整，日志中不存在任务／报告正文标记、PTY 字节、token 或凭据；Verify: 自动断言实际目录 JSONL 与轮转／保留结果；关闭 debug 无 debug 事件，开启 debug 仍无敏感标记。
- [ ] 8.3 在真实宿主的实际终端中做手工 smoke：DSH 侧边栏终端、Windows Terminal、VS Code 集成终端分别 attach 正在后台运行并含颜色／中文／resize／编辑器文本的原生 PI TUI，执行控制、Observer 只读、接管、detach、重连；Verify: 记录每个宿主版本、实际观测结果与限制到 gitignored evidence；若有环境不可用明确记录未验证项而不是宣称通过，发现产品缺陷回到对应任务修复并重测。
- [ ] 8.4 运行整套质量闸门并按 spec 场景逐条核对实现／测试证据：`pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm test:e2e && pnpm build`；确认无默认真实 profile／凭据／网络访问，文档命令、错误码和事件名与实际一致，所有已实现范围外能力仍保持未暴露；Verify: 记录命令与退出结果、场景→seam 测试映射、未覆盖的真实宿主手工项，任何失败都回到所属任务修复而非在收尾豁免。
- [ ] 8.5 执行 Matt `code-review` 的 Standards＋Spec 两轴审查（对照 ADR 0008–0027、design 与全部 delta specs），修复阻塞 findings 并回归相关测试；Verify: 给出审查结论、修复 diff 摘要、重跑的 gates；无未解决 blocking finding 后才可交给用户决定是否进入 apply 完成状态或归档。

## Workflow follow-up

- 只有用户明确要求时才进入 `openspec-apply-change` 实现本任务清单；本规划不自动开始编码。
- 实现、验证并获用户确认后，再按 `/openspec-verify-change` 与 `/openspec-archive-change` 的独立流程检查并归档，不提前同步 main specs。
