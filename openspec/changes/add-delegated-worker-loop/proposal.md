# Proposal

## Why

DSH 擅长规划、验收和与人协作，PI 擅长携带轻量上下文执行任务；但今天让 PI 在后台持续工作，需要人手工搬运任务和结果，而且人无法从其他终端直接查看或接管 PI 的原生 TUI。先交付一条真实、可运行、可诊断的纵向闭环，验证 DSH 的异步派工不依赖轮询、PI 原生交互体验不被简化，并让后续 skills、人工干预与共享历史有可靠落点。

## What Changes

- 增加 DSH 工具 `pi_delegate`：只接受文本任务，为调用它的真实 DSH session 的每次有效派工创建一个新的 hub-managed PI thread（本 change 不提供按 `thread_id` 恢复或复用），返回“已接受”和稳定 `thread_id`，不把接受当成完成；参数无效、cwd 无效、依赖不可用或 cwd 尚未按 PI 策略解决 project trust 时返回显式失败。
- 增加按需启动的 per-user 单例 PI Hub：只通过认证且带版本的 Windows named pipe 提供本地 IPC，不监听 TCP；用内置 SQLite 持久保存 thread、任务消息、报告与去重状态；意外重启时把没有终态的已接受在途任务标记为 `interrupted` 并纳入待送报告，绝不自动重跑任务。
- Hub 在 Windows ConPTY 中启动真实 PI 1.12.0 原生 TUI，并加载 PI bridge extension；extension 接收 DSH 的结构化文本、通过 PI 官方输入管线作为 user message 注入，只在 PI 官方事件确认对应 user run 真正开始后确认已启动，并在 `agent_settled` 后按真实结果上报终态、最后一段非空 assistant 文本或有界诊断；运行中仅用 PI 官方通知事件向 hub 报告可观察的 `ctx.ui` 等待人工，不读取对话框内容也不替人回答。
- 增加最小 `dsh-pi attach` 终端客户端：附着到同一个 hub PTY，晚到可看到当前原生 TUI；同一时刻至多一个 Controller 可输入和 resize，其他 Observer 只读并可显式接管；关闭所有 attach 不停止 worker。
- 将为已接受 DSH 任务产生的唯一终态报告作为持久 outbox 事件送回发起派工的原真实 DSH session：终态包括 `completed`、`incomplete`、`failed`、`aborted`、`interrupted`；DSH 忙时用 `followup` 排队，不抢占当前响应；DSH 离线或会话暂未打开时保留，原 session 重开后送达一次，不重复叫醒。只有 DSH 任务 interval 产生报告，人在绑定线程中纯手动开启的 interval 只留在本地。人工控制事件不在本 change 范围。
- 从第一天建立可维护的工程基线：TypeScript 6.0.3 strict、Node 24.x、pnpm workspaces、源码 ESM 编译后运行、Vitest 分层测试、ESLint type-aware／Prettier／`tsc`、显式失败结果和本地结构化诊断日志；把 VS Code 作为这套本地工具链的标准消费者，提交推荐扩展与工作区设置，但不开发专属插件，也不让质量闸门依赖编辑器。
- 本 change 明确保持默认安全边界：不自动确认 trust 或 extension 对话框，不自动重试可能产生副作用的派工或 PI 执行；报告只按同一 `deliveryMessageId` 做可验证的幂等投递，DSH 已持久接受后不再重发或唤醒；不把原始 PTY、prompt 或聊天正文写进诊断日志。

## Capabilities

### New Capabilities

- `delegation`: DSH 对 hub-managed PI 的文本派工、接受回执、持久报告与原 session 唤醒契约。
- `managed-workers`: 按需用户态 hub、PI thread 的持久身份、hub-managed 原生 PI worker 的启动／注入／收工与失败语义。
- `terminal-attach`: 对同一原生 PI TUI 的终端查看、单 Controller 控制、只读 Observer、显式接管与 detach 生命周期。
- `error-contract`: 跨工具与 IPC 边界的显式失败结果、稳定错误分类与保守重试语义。
- `local-diagnostics`: 跨进程本地结构化诊断日志、稳定事件与关联标识、隐私白名单和有界保留。

### Modified Capabilities

无。这是项目第一个 OpenSpec change，尚无现行 capability spec。

## Impact

- **新增交付物**：pnpm monorepo 与共享 contracts；PI Hub、DSH 插件、PI bridge extension、`dsh-pi` CLI／attach CLI。当前没有生产代码需要迁移，三个 prototype 仅作一手验证来源，不直接当产品实现。
- **宿主与依赖**：目标为 Windows x64、单机单用户、Node 24.x、DSH 桌面 `0.4.1-alpha.1`、PI `1.12.0`；使用内置 `node:sqlite`、Pino、已验证的 Windows PTY 与 headless terminal 方案。DSH 与 PI 的 alpha／宿主接口变化必须由运行契约测试暴露，不视为稳定公共 ABI。
- **安全与数据**：新增本机命名管道、SQLite 状态与日志文件；不新增云服务、模型代理或网络监听，不读写 PI auth，不写入 PI／DSH profile。唯一允许读取的生产用户策略是 `PiTrustResolver` 对 PI agent dir 中 `settings.json` 的 `defaultProjectTrust` 与 `trust.json` 的只读预检，且绝不修改它们或传入 approve。真实宿主验收使用隔离 home／agent dir、临时目录与脚本化模型。
- **明确不在本 change**：`pi_message`、`pi_cancel`、skills 与刷新、DSH 侧 steer／cancel／纠偏等人工干预控制事件、human-owned 工人与认领、Takeover、unshare、共享历史工具与导出、自动 History restore、billion-context、专属 Worker 面板、公开 npm 发布、POSIX、hub 崩溃后继续保活 worker，以及后台空闲 TTL 回收等非显式停止触发的回收策略（显式 `hub stop` 回收空闲 worker 的语义见 `managed-workers`）。上面“人工干预控制事件”不含 ADR-0023 要求的运行中等待人工观察通知（本 change 仅交付不携带对话框内容的 `worker.humanAttention`，不交付任何人工控制指令）。验收只覆盖已列出的纵向闭环。
