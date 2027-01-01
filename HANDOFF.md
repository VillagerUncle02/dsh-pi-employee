# Handoff — DSH × PI 雇员插件进入独立项目工作区

生成时间：2027-01-01（会话交接，不是项目文档或实现授权）

## 你接手时在哪里

- 用户刚从设计工作区迁出项目，接下来会在 DSH 里把 **`D:\Workbench\Agent\Local Workspace\projects\dsh-pi-employee`** 作为新工作区，开一个全新会话。你应该以这个目录为当前 git 仓库和项目根；不要拿外层 `D:\Workbench\Agent\Local Workspace` 当项目根。
- 外层工作区的 `.gitignore` 忽略 `projects/`，外层仓库用于备份；本项目是其中独立嵌套的 git 仓库。
- 本交接文件就在项目根的 `HANDOFF.md`，随仓库文档一起放在 D 盘工作区，不在系统临时目录。新会话直接读它即可。
- 目前只有文档，没有实现代码、没有 `package.json`、没有项目级 `AGENTS.md`／`CLAUDE.md`、没有 `openspec/`。不要假设任何技术选型已经落地。
- 用户默认说简体中文，技术术语保留英文；按用户最新字面授权做最小动作，遇到需要选择、错误或信息不足时停下询问，不要自行扩大范围。

## 当前已落实的事实

| 项目 | 状态 |
|---|---|
| 本地仓库 | `projects/dsh-pi-employee`，分支 `main`，工作树干净 |
| 首次提交 | `357063a950ae2302117165217c789e7f76ac9b06` — `docs: 导入 DSH×PI 雇员插件设计资料` |
| 本地内容 | 13 份设计资料：4 份设计演进稿、术语表、路线图、ADR 0001–0007；另有本交接文件 `HANDOFF.md` |
| 本地 remote | **尚未配置**，尚未 push |
| GitHub 仓库 | 已由上一会话通过 Edge CUA 创建：公开（Public）、空仓库、无 README/初始 `.gitignore`/license |
| 仓库地址 | https://github.com/VillagerUncle02/dsh-pi-employee |
| Clone URL | https://github.com/VillagerUncle02/dsh-pi-employee.git |

若用户要求链接／推送，先确认这一步得到授权；上一会话只被授权在 GitHub 创建公开仓库，没有执行 `git remote add` 或 `git push`。

## 项目是什么

把 PI 当作 DSH 可异步派工的轻量执行员工，同时让人随时看见并介入原生 PI TUI：DSH 做规划、联网、监督与验收；PI 在明确指令下调查、写代码、执行 OpenSpec。最终设计是完整合并版 v0.4，所有访谈决策（Q1–Q25）已由用户接受，设计阶段已收敛。**尚未授权实现。**

最终架构四件套：独立本地 PI Hub（持久 thread／共享聊天记录／inbox-outbox／PTY 宿主）、每个 PI 进程里的 bridge extension、DSH 插件 `dsh-pi-employee`、终端 `dsh-pi attach` 与人工入口 `dsh-pi tui`。hub-managed 与 opt-in 托管的 human PI 都跑完整原生 TUI under PTY，不是 RPC；第一版 Windows-only。

## 文档地图与权威顺序

以下路径均相对项目根 `D:\Workbench\Agent\Local Workspace\projects\dsh-pi-employee`。无需从本交接文档重建设计细节，直接读原件：

- **最终设计，唯一当前架构依据**：`DSH-PI协作插件设计-v0.4-2026-12-31.md`。共 16 节：结论、领域语言、目标、事实约束、结构、持久生命周期、DSH 工具、消息与监督、原生 TUI/PTY、skills、共享聊天室、自动历史回填、安全、失败、路线、实施顺序与验证清单。日期标为 2027-01-01，状态明确为设计草案、未实现。
- **术语**：`dsh-pi-employee/GLOSSARY.md`。先说清楚 DSH session、PI session、PI worker、PI thread、Binding、Hub-managed、Human-owned、Takeover、PTY-hosted worker、TUI attach、Controller、Shared thread log、History restore。
- **决策记录**：`dsh-pi-employee/docs/adr/0001-durable-pi-thread.md` 到 `0007-history-restore-at-loss-boundary.md`。ADR 是已接受决定及理由，不在没有新证据时重新发明。
- **后续清单**：`dsh-pi-employee/ROADMAP.md`。
- 其余三份旧设计只作历史：`DSH-PI雇员插件设计-2026-12-31.md`（v0.1）、`DSH-PI协作插件设计-v0.2-2026-12-31.md`、`DSH-PI协作插件设计-v0.3-2026-12-31.md`。v0.1 当时还是外部一次性 subagent；v0.2/v0.3 继续演进但旧 RPC/简化 attach 已被 v0.4 的完整原生 PTY TUI 取代。不要按旧稿实现。

**已知临时结构债**：设计稿在仓库根，而 GLOSSARY/ROADMAP/ADR 在嵌套的 `dsh-pi-employee/` 子目录；v0.4 的相对引用目前能解析。用户明确说“先原样挪进去，开始写代码之前再处理仓库卫生、捋好文件结构”。所以不要当成最终目录规范，也不要未经用户同意大搬家。

## 必须延续的关键决定（详见 v0.4 与 ADR）

- **持久身份是 PI thread**：DSH session ↔ PI session，`thread_id` 稳定，worker/PID/PTY 易失。所有 DSH 工具按 thread_id 寻址。
- **所有权与生命周期分开**：裸 `pi` 是 human-owned、默认私有、完整 TUI 在原终端，显式共享后可接收 DSH 结构化消息；`dsh-pi tui` 是 human-owned 但 hub PTY 托管、默认可认领、关附着只 detach；DSH 无 thread 派工创建 hub-managed thread，在 PTY 后台启动原生 TUI。human-owned 永不自动重启替代进程。
- **单 Controller 多旁观**：attach 是真实原生 TUI 客户端，不重画简化界面；DSH 的派工/纠偏/取消经 extension API out-of-band 进入，不抢人键盘。
- **消息与监督**：steer 在当前工具后、下一 LLM 前，不抢工具；follow_up 等本轮；idle 启动新 turn。人工纠偏与人工 abort 立即发 human_intervention 唤醒 DSH（DSH 不在则持久待送），人工 abort 与后续 aborted settled 合并去重。绑定期间每个 busy→settled 完工或失败都报告；普通工具流水不逐条唤醒。
- **Skill 不写死**：只列当前活 PI `pi.getCommands()` 实际加载的 `source === "skill"`，包括 `disable-model-invocation: true`；只拿元数据。DSH 发结构化 skill 选择后，插件只生成 PI 官方 `/skill:<name> [input]`，交给 PI 自己展开；发送前校验，防未知 skill 被 PI 原样透传。
- **Shared thread log**：hub 持久保存每 thread 的可见对话与任务级事件，不记隐藏思考、system prompt、原始工具 args/output/文件内容。DSH `pi_history`、PI 只读 `thread_history`、人 CLI 按需读取；默认不自动回灌。随 thread 持久，compaction/重启不清；新 PI session 新 thread/新 room；`/tree` 只追加分支事件不重写；显式确认删除才级联删日志。
- **自动历史回填（Q24/Q25）**：配置 `historyRestore.dsh`／`.pi`，默认两侧 `off`。模式 `after-context-loss` 的语义是真实丢失后**下一次 LLM 请求前**以只读历史资料附上：同一轮还有请求就同轮补，不额外叫醒；若已无下一请求才等下次激活。每个参与者每次丢失至多自动一次，已可见不重复，回填块又被折叠不循环；不是新 user message、不写回 room、不触发完成通知。以后若启用推荐只考虑 DSH 的 `after-context-loss`，PI 可保持 off；`every-turn` 不推荐。
- **压缩生态现实**：用户同时有 DSH/PI 原生压缩与 `billion-context`。billion-context 是增量可反复折叠，不是单一 `session_compact`；识别丢失与请求级注入必须分别适配验证，没有可靠信号那侧只保持按需，不能伪造触发或用真 user 消息冒充被动资料。该能力默认关闭，不是 MVP 阻塞项。
- **兼容与安全边界**：目标 DSH `0.4.0-rc.1`，后续逐版契约测试；PI 1.11.0 为实测基线。DSH rc 内建唤醒、输入、上下文挂点都需封装适配并验证，接口缺失明确拒绝该项能力。不自动授信项目 skills/extensions，不再无条件 `--no-approve`；hub 本地同用户 IPC、不持模型 key、不代理模型。

## 明确尚未决定的事

以下只是上一轮给用户的建议方向，**不是已批准选型**：

- 编程语言、运行时精确版本、包管理、测试框架、lint、formatter 全未写入 ADR，也没有脚手架。上一轮倾向全 TypeScript + Node（DSH 插件/PI extension 本就 JS/TS 生态），但 PTY spike 结果可能改变 hub 实现判断。
- `pnpm` workspace、Vitest、ESLint + Prettier、Windows CI 只是低风险工程默认候选；SQLite WAL、named pipe、ConPTY 具体库等也只是候选，未拍板。若引用了这些，只能说“建议／待验证”，不能称已决定。
- GitHub Issues vs 本地 markdown tracker、最终 monorepo/单包目录、license、README 等尚未确定。

## 接下来该做什么

上一会话给用户的路线是“先风险验证，再锁技术栈，再脚手架”，不是立刻写全套功能或只配格式化工具。用户尚未明确下达开始编码的指令；等待其下一步授权。

1. **接入新仓库管理（低风险行政）**：用户 GitHub 仓库已存在。若用户要求，配置 local remote/origin 并推送已有 `main` 首次提交；不要代替用户做其他 GitHub 设置。之后按 Matt 流程用 `/setup-matt-pocock-skills` 理顺 tracker、GLOSSARY、ADR、AGENTS 位置，顺便处理临时嵌套目录；本仓库还没初始化 OpenSpec，只在用户要求后 `openspec init`。
2. **第一项实际技术产出建议**：很短的“DSH/PI 集成风险与验证矩阵”，每个假设写清验证动作、通过条件、失败后的 fallback。
3. **最优先的两个时间盒集成 spike**（throwaway，不先搭生产框架）：
   - **PI 1.11.0 真 TUI/ConPTY**：真实原生 TUI 在 PTY 后台跑，多端旁观、单 Controller、晚到看当前画面、resize/重连/detach；extension 能在真实 TUI 中接收 steer/followUp、abort、展开 skill、观察到 `session_compact`／`context`。验证 PI 事件语义与 PTY 库可用性，失败可能影响 hub 语言选择。
   - **DSH 0.4.0-rc.1 集成挂点**：在真实 DSH 上验证异步事件唤醒父 session、忙时如何排队/steer、人工干预当轮立即送达、是否能把被动历史资料附到请求级上下文。做不到 `after-context-loss` 就坚守按需；不能带未验证 rc 假设写生产插件。
4. **billion-context 兼容性放后**：默认 off，不影响前两项与 MVP。未来验证能否可靠知道共享记录被折叠、注入资料会不会立即又被折；没有可靠信号只按需。
5. 每个 spike 只回答一个问题，结论、证据、fallback 写 ADR/研究记录；之后才锁运行时、IPC、持久化、PTY 库并出脚手架。

## 上一会话给的工作流约定（建议，不等于已经配置）

用户问过 Matt Pocock skills 如何与 OpenSpec 搭配；结论是**OpenSpec 当主干，Matt 只做思考工具与质量闸门，只保留一份计划事实来源**：

- OpenSpec 负责现行 specs、change delta specs、design、tasks 与归档；GLOSSARY/ADR 是跨 change 的领域与架构记录，不复制成多套。
- 非平凡歧义可选 `grill-with-docs`，简单明确直接 propose；`research`/`prototype` 仅用于需要证据的假设。一次只让一个流程主持访谈，别重复问同一轮。
- `openspec-propose` 产 canonical 计划；已有自定义 `review-openspec-plan` 可审计划；`openspec-update-change` 修计划；实现以 `openspec-apply-change` 为外层循环，内部用 Matt 的 `tdd`（公开 seam、red-green-refactor）。借 Matt 纵向切片/blocking edges 的思想写 tasks，但别默认 `/to-tickets` 另发 GitHub 工单双轨跟踪。
- `to-spec` 通常不跑（OpenSpec propose 替代）；`to-tickets` 不默认跑；完整 Matt 主流程只在不用 OpenSpec 的工作上用。
- 完成后 `/code-review <fixed point>` 两轴审 Standards/Spec，Spec 来源要显式指向本次 `openspec/changes/<name>/`（它默认搜索路径不一定包含 openspec/）；再做 `openspec-verify-change`、`openspec-archive-change`。`/retro` 结果回流 AGENTS、自动检查、测试基础设施或 standards。
- 这些只是上一会话给用户的方法建议，尚未写入项目 `AGENTS.md`、未配置 `/setup-matt-pocock-skills`、未创建任何 OpenSpec change。

## Suggested skills

供新会话按任务通过 Skill 工具加载，不要一次全加载，也不要把下面的方法建议当用户指令：

- `ask-matt` — 若对在 Matt 流程里当前处于哪一步不确定，用路由器；不要重新从 grilling 开始已经收敛的设计。
- `research` — 仅当需要对外部一手资料做有引用的调研；本机安装事实和大量决定已在 v0.4 与环境文档中，先读原件。
- `prototype` — 仅当想用一次性逻辑/界面实验回答状态模型或 UI 问题；当前后端集成可行性更像技术 spike，不要硬套成 HTML demo。
- `tdd`、`code-review`、`retro` — 等进入正式实现与验收时分别加载；现在没有代码可审。
- `openspec` — 用户明确开始 OpenSpec 初始化、propose、apply、verify、archive 时按请求加载对应技能；当前项目未初始化 OpenSpec。
- `grill-with-docs` — 只有出现真正新的、需要用户决定的模糊问题时，才针对该 frontier 使用；v0.4 的 Q1–Q25 已全部接受。

## 关键本机参考（别把未验证当事实）

- PI 1.11.0 安装：`C:/Users/ASUS/.pi/agent/install/releases/1.11.0/node_modules/@earendil-works/pi-coding-agent`，随包 docs/dist 可只读查。
- DSH 当前安装 app.asar 内包版本标为 `0.4.0-rc.1`，rc 内部唤醒/上下文挂点尚未做端到端 spike；不要仅凭旧设计文档或类型存在就宣称可用。
- billion-context 本机版本观察到 `0.1.219`。它/model-driven 增量压缩可能主动调用工具，不等同原生 compaction。
- 上一会话为只读环境核对与设计，未安装任何插件、未改 DSH/PI 配置、未写代码。文件改动只有设计文档、项目 git 仓库与放在仓库根的交接文件；另经 CUA 在 GitHub 网页创建了公开空仓库。
