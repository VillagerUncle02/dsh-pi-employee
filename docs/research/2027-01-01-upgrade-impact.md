# DSH × PI 升级影响研究记录

- 日期：2027-01-01
- 范围：只读核对；不实现插件、不安装/升级软件、不修改 DSH/PI 配置。
- 升级前后：PI `1.11.0` → `1.12.0`；DSH `0.4.0-rc.1` → `0.4.1-alpha.1`（本机桌面应用包）。
- 结论状态：静态核对完成；**运行时行为一律未验证**。下文的“仍成立”均指接口/文档/源码契约仍成立，不等于已跑通。
- 对齐状态：主 agent 已按本报告修订当时的根目录 v0.4 设计稿与 `HANDOFF.md`；ADR、GLOSSARY、ROADMAP 及 v0.1–v0.3 旧稿未改。§2、§4 的行号与“建议修订”保留调查时快照，指对齐前的文件。
- 仓库整理（2027-01-01 稍后）：当前设计稿、术语表、路线图、ADR 与研究记录已统一迁入仓库根 `docs/`；v0.1–v0.3 旧稿与 `HANDOFF.md` 已移除。本文中出现的根目录路径、`HANDOFF.md` 行号及“待修订”表格是调查当时的历史记录，不再作为当前文件布局、链接或待办引用。

## 0. 结论摘要

1. **PI 侧没有发现设计依赖的能力变化。** 本机同时保留 `1.11.0` 与 `1.12.0` 两个 release；对非 bundled 文件做 SHA-256 对比后，`1.12.0` 只改动 9 个文件、移除 2 个内部文件（`dist/core/preferred-providers.*`），所有 `docs/`、extension 类型与关键实现文件（`agent-session.js`、`extensions/types.d.ts`、`runner.js`、`skills.js`、RPC `rpc-mode.js`）逐字节不变。`v0.4` §4.1、§10、§13 的 PI 断言在 `1.12.0` 源码/类型/文档上均仍成立；需要改的是版本引用（`1.11.0` → `1.12.0`），以及保留既有的契约测试项。
2. **DSH 侧确有升级变化，且 `v0.4` 的 DSH 基线已过期。** 桌面应用 `@deepseek-ai/dsh-desktop` 与内置 `@deepseek-ai/dsh-desktop-runtime` 均为 `0.4.1-alpha.1`；而 PATH 上的 npm 全局 `dsh` CLI 仍是 `0.4.0-rc.1`。设计文档必须区分这两个发行物，不能只写一个“当前版本”。
3. **DSH 的唤醒与输入基础设施在 `0.4.1-alpha.1` 静态存在。** `Agent` 公开 API 包括 `send(message, target, wakeup)`、`followup()`、`steer()`、`inject()`、`wake()`、`cancel({ keepInbox })`；`UserMessage.source` 是可合并扩展的来源联合类型，支持插件声明自己的 `kind`（没有通用 `plugin` kind）。但 `agent.inject()` 是**持久 user-role 上下文且不唤醒**，`agent/pre-step` 进入的批次也会落成持久 `user/message`。
4. **DSH 仍没有设计所需的“请求级、非持久、只读历史资料”注入挂点。** DSH 的硬规则是 **Model-visible means logged.**（`docs/architecture.md:131`）；`agent/request` 已被标记 deprecated 且明确 “this waterfall cannot mutate messages”（`dsh-agent/src/runtime-types.ts:417-439`）；`agent/pre-step` 只能改写要持久进入 step 的 `UserMessage[]`；`request/header`/`request/context` 是日志状态，不是注入点。因此 `v0.4` §12.2 关于“DSH 侧若做不到就保持按需”的 fallback 仍然适用；`after-context-loss` 在 DSH 侧不能宣称可用。
5. **DSH 0.4.1-alpha.1 有若干对插件作者可见的 breaking/incompatible 变化：** Cordis `4.3.0` → `4.3.1-alpha.1`（`bail` 对 `false` 短路、`CordisError`→`FiberError`、`ctx.plugin`→`ctx.use` 等）；`ctx.fs.writeText/writeBytes` 第三参数改为必填 `FsWriteOptions`；`ctx.agentPresets.recompose` 移除，改用 `select`；Web/Desktop 默认进入 Agent Mode（`ptc`），`standard` 变为默认关闭的 Legacy，内建 Creator（`cordis`）preset 移除。未来 `dsh-pi-employee` 插件实现必须针对这些 API 做版本适配；它们目前是静态事实，未做运行时验证。
6. **billion-context 仍是 `0.1.219`。** 三个本地 DSH profile（`acp`、`desktop`、`web`）均安装该版本。但其 `dsh.bundle.patch.yml` 仍引用 `preset-cordis` 等 preset row；`0.4.1-alpha.1` 已移除 `preset-cordis` 并改变 preset roster。它是否仍能在升级后的 DSH 中正常工作，本次没有运行验证，属于新增兼容风险。

## 1. 方法、核对版本与限制

### 1.1 只读方法

1. 先读 `DSH-PI协作插件设计-v0.4-2026-12-31.md` 与 `HANDOFF.md`，把其中接口/能力断言按行号摘出。
2. 用 PI 的 `~/.pi/agent/install/current-version` 与 `bin/pi-launcher.js` 确认实际启动的 release；读取新旧两份 `package.json`、`CHANGELOG.md`、`docs/`、`dist/`。
3. 在内存中解析 Electron `app.asar` 的 header 与文件树（Node 只读脚本），确认桌面应用版本、内置 `@deepseek-ai/*` 包版本、docs 与源码；没有解包到磁盘或修改安装目录。
4. 用 SHA-256 对 PI `1.11.0`/`1.12.0` 的所有非 bundled 文件做逐文件对比；对 DSH 旧 npm CLI `0.4.0-rc.1` 与桌面运行时的选定包/文档做逐文件对比。
5. 只引用本机随包一手来源；本次没有联网检索，也没有安装/运行插件、PTY 或真实 TUI 会话。

### 1.2 实际核对到的版本

| 组件 | 核对结果 | 一手证据 |
|---|---|---|
| PI（实际启动） | `1.12.0` | `PI112/package.json:2-3`；`C:/Users/ASUS/.pi/agent/install/current-version:1`；`pi --version` 输出 `1.12.0` |
| PI（旧版本） | `1.11.0`，仍在本机 | `PI111/package.json:2-3`；`releases/1.11.0` 目录存在 |
| DSH 桌面应用 | `0.4.1-alpha.1` | `DSH_ASAR/package.json:2-4`（`@deepseek-ai/dsh-desktop`）；`DSH_ASAR/dsh/package.json:2-4`（`@deepseek-ai/dsh-desktop-runtime`）；`C:/Users/ASUS/AppData/Local/Programs/DeepSeek Harness/resources/runtime/primary-runtime/runtime.json:2` |
| DSH npm CLI（PATH 上的 `dsh`） | `0.4.0-rc.1` | `C:/Users/ASUS/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/package.json:3-4`；`dsh --version` 输出 `0.4.0-rc.1` |
| DSH 内 Cordis | `4.3.1-alpha.1`（旧 CLI 中为 `4.3.0`） | `DSH_ASAR/dsh/package.json:7`；新旧 `cordis/package.json:3` 对比 |
| billion-context | `0.1.219`（`acp`/`desktop`/`web` profile 相同） | `BC/package.json:2-3`；`C:/Users/ASUS/.dsh/profiles/{acp,desktop,web}/node_modules/billion-context/package.json` |

### 1.3 来源缩写（下文所有路径均相对下列根）

- `PI112` = `C:/Users/ASUS/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent`
- `PI111` = `C:/Users/ASUS/.pi/agent/install/releases/1.11.0/node_modules/@earendil-works/pi-coding-agent`
- `DSH_ASAR` = `C:/Users/ASUS/AppData/Local/Programs/DeepSeek Harness/resources/app.asar`
- `DSH_DOCS` = `DSH_ASAR/dsh/node_modules/@deepseek-ai/dsh/docs`
- `DSH_PKGS` = `DSH_ASAR/dsh/node_modules/@deepseek-ai`
- `DSH040` = `C:/Users/ASUS/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh`（`0.4.0-rc.1` CLI 包）
- `BC` = `C:/Users/ASUS/.dsh/profiles/desktop/node_modules/billion-context`
- 项目文档路径相对项目根 `D:/Workbench/Agent/Local Workspace/projects/dsh-pi-employee`。

### 1.4 限制与证据强度

- **全部为静态核对。** 未运行 PI/DSH 的真实 TUI、RPC、PTY/ConPTY、extension 加载、skill 展开、压缩、DSH 插件唤醒/队列/注入，也未安装任何插件；所以本文所有行为结论都只能算“源码/文档契约仍成立”，不是运行时验证。
- **DSH 旧基线是跨发行物对比。** 本机没有保留旧的 `app.asar`；旧侧用 npm 全局 `@deepseek-ai/dsh@0.4.0-rc.1` 中同名 `@deepseek-ai/*` 包与 `v0.4` 的精确陈述作为基线，新侧用桌面包 `0.4.1-alpha.1`。核心包结构一致，但桌面专属包不在旧 CLI 对比范围内；因此 DSH 变化清单是“核心包与文档层面的证据”，不是桌面应用全量 diff。
- **DSH 随包没有发现顶层 `CHANGELOG.md`。** `DSH_ASAR/dsh/node_modules/@deepseek-ai/dsh/` 顶层是 `LICENSE`、`README*`、`docs`、`lib`、`package.json`、`src`；随包可用的发行说明是 `docs/upgrade-guide/`，其中新增了 `v0.4.0-rc.2` 与 `v0.4.1-alpha.1` 迁移指南。并非所有改动都会进入 upgrade-guide。
- **negative claim 的强度较低。** “PI 没有文档化的第二个终端 attach 协议”是对 `1.12.0` 随包文档的负面检索；无法证明不存在未文档化能力。
- **`0.4.1-alpha.1` 是 alpha。** `v0.4` 原有“不把 rc 内建接口当稳定公共 ABI”的判断不仅仍成立，而且被 Cordis 实际改动进一步证明。
- **环境注入的预设例外。** 本机 desktop profile 的 `cordis.patch.yml:48-52` 显式写了 `agent-preset-registry.default: standard` 与 `selectedDefault: flash-lean-ptc-v3-balance`；因此不能直接把 0.4.1 的默认 PTC/Legacy 切换当成这台机器当前会话的唯一事实。该 profile 的实际模式与自定义 preset 行为本次未验证。

## 2. 逐项结论表

> 说明：行号均指本机当前文件；PI 断言全部以 `1.12.0` 源/类型/文档核对。证据强度：高 = 源码/类型/文档与新旧 hash 均可直接支持；中 = 文档或负面检索；低 = 仅有元数据或完全未测。

| # | 原断言（v0.4 行号） | 新证据（路径:行） | 结论 | 证据强度 | 建议文档修订 |
|---|---|---|---|---|---|
| 1 | PI 原生 TUI 完整功能；`--mode rpc` 无原生 TUI、`custom()` 返回 undefined；hub-managed 必须跑原生 TUI 而非 RPC（L44；§9 L164） | `PI112/docs/extensions.md:3305-3312`；`PI112/dist/core/extensions/types.d.ts:138-141,238-245`；`PI112/dist/modes/rpc/rpc-mode.js:157-160`（`custom()` 返回 `undefined`）；`PI112/docs/cli-integration.md:3-16`（四种 mode） | 仍成立 | 高（静态） | 改版本引用；保留 PTY 实测项 |
| 2 | extension 可观察工具/输入/`message_end`/`turn_end`/`agent_settled` 等；`agent_settled` 是最终空闲边界（L45） | `PI112/dist/core/extensions/types.d.ts:849-856`（`agent_settled` 说明）、`:904-933`（工具事件）、`:1260-1300`（事件注册表）；`PI112/docs/extensions.md:333-336,663-695` | 仍成立 | 高 | 不改设计；可更新为“1.12.0 核对” |
| 3 | `pi.sendUserMessage(content, {expandPromptTemplates, deliverAs})`；idle 新 turn；streaming 必须 `steer`/`followUp`；扩展默认 `expandPromptTemplates:false`（L46） | `PI112/dist/core/agent-session.js:2106-2133`（`sendUserMessage` 默认 false，传 `streamingBehavior: options?.deliverAs`）；`:1778-1819`（idle 启动/streaming 分流）；`:1861-1870`（无 `deliverAs` 抛错）；`:1815-1818`；`PI112/docs/extensions.md:1673-1679` | 仍成立 | 高 | 改“1.11.0”引用为“1.12.0”；见 #12 文档冲突 |
| 4 | `pi.getCommands()` 与 RPC `get_commands` 返回当前进程命令；skill 条目含 name/description/scope/来源；`disable-model-invocation` 仍可显式 `/skill:`（L47） | `PI112/dist/core/agent-session.js:2934-2953`（extension/templates/skills，`skill:${skill.name}`、`sourceInfo`）；`PI112/dist/modes/rpc/rpc-mode.js:551-577`；`PI112/dist/core/source-info.d.ts:1-11`；`PI112/dist/core/skills.js:262,277-284`；`PI112/docs/skills.md:43-53,79,85` | 仍成立 | 高 | 不改设计；改版本引用 |
| 5 | PI 启动扫描 skills；新增/改名/删除需 `/reload`/`ctx.reload()`；扩展可注册命令并从 `agent_settled` 安全请求 reload；编辑正文可能在下次 `/skill:` 展开时生效（L48） | `PI112/docs/skills.md:43,89`；`PI112/docs/extensions.md:1514-1538,1558-1565`；`PI112/dist/core/agent-session.js:1905-1919`（每次展开 `readFileSync`）；`PI112/dist/core/extensions/types.d.ts:847-856,852-856,1283-1284` | 仍成立（但 reload 只能经 command 上下文；tool 不能直接调用） | 高（静态） | 在 §10 的 refresh 说明中补精确限制；版本改 1.12.0 |
| 6 | 原生 compaction 在工具批次后、下一次模型响应前触发并继续此次 run；extension 有 `session_compact` 标记、`context` 在每次 LLM 调用前非破坏性修改消息（L49） | `PI112/docs/compaction.md:37-39`；`PI112/dist/core/extensions/types.d.ts:662,672,1273-1275`；`PI112/docs/extensions.md:534-572,815-827` | 仍成立（PI 术语：`prepareNextTurn` 内、工具结果之后、下一次 assistant 响应之前） | 高 | 改版本引用；可补精确触发点措辞 |
| 7 | PI 没有文档化“第二个终端实时附着到已运行 TUI 进程”的协议；只能托管 PTY（L50） | `PI112/docs/cli-integration.md:3-16,54-72`（仅为 interactive/print/JSON/RPC 进程模式）；`PI112/docs/tmux.md:1-3`（tmux 只讲键盘协议）；README/CLI 文档未发现 attach 命令 | 仍成立（文档层面；未运行验证） | 中（负面证据） | 保留；验证清单仍要 PTY 实测 |
| 8 | Skill 目录事实来源；`source === "skill"`、去 `skill:` 前缀、`sourceInfo.scope`（user/project/temporary）；覆盖加载位置；坏文件/无描述/碰撞失败者不出现（L180-181） | `PI112/dist/core/agent-session.js:2947-2952`；`PI112/dist/core/source-info.d.ts:1-11`；`PI112/docs/skills.md:59-65,85`；`PI112/docs/security.md:35-57`（项目 `.pi/skills`、项目 `.agents/skills` 受 trust 门控） | 仍成立 | 高 | 不改设计；改版本引用 |
| 9 | `pi_skills(refresh)` 在 worker idle 时走官方 reload；正在跑记 pending，`agent_settled` 后刷新；human-owned 不静默全量 reload（L183） | `PI112/docs/extensions.md:1514-1538`（`ctx.reload()` 只存在于 command 上下文；tool 用 `ExtensionToolContext`，不能 call `ctx.reload()`；Pi 运行中不能 reload）；`:1558-1565`（`agent_settled` 内注册命令 + `sendUserMessage(...,{expandPromptTemplates:true})` 的安全模式）；`:689-695`（settled 中的工作推迟到所有 handler 结束） | 仍成立（静态可行；实现需经注册命令派发，不能 tool 直调） | 高（静态）；运行时未测 | 可在 §10 增加该实现限制；改版本引用 |
| 10 | 规范触发只用 PI 公开的 `/skill:<name>` 文本，启动真实展开；插件不写内部头、不复制正文（L184） | `PI112/dist/core/agent-session.js:1905-1928`（读取 `SKILL.md`、去 frontmatter、生成 `<skill name=... location=...>` 块并追加 args）；`PI112/docs/skills.md:45-53` | 仍成立 | 高 | 不改设计 |
| 11 | PI 遇未知 skill 会原样当普通文本透传，因此发送前必须拒绝不存在/过期 skill（L185） | `PI112/dist/core/agent-session.js:1911-1913`（`if (!skill) return text; // Unknown skill, pass through`）；`:1920-1927`（读文件失败只报 extension error 并返回原文本） | 仍成立 | 高 | 不改设计 |
| 12 | 运行中强制 skill 需同时 `expandPromptTemplates:true` 与 `deliverAs`；当前 1.11.0 代码在入队前展开，需按版本做契约测试（L186） | `PI112/dist/core/agent-session.js:1825-1841`（`_preparePrompt` 先展开）→`:1798-1804,1815-1818`（再 queue）；`:2128-2133`（sendUserMessage 传参）；`:1861-1870`（队列）；`PI112/docs/extensions.md:1565` 却写 “when queued with `deliverAs` ... plain user message”（文档与源码不一致） | 仍成立（以 1.12.0 源码为准）；文档冲突需标注 | 高（源码） | 将 `1.11.0`→`1.12.0`；注明 docs:1565 与源码不一致，必须靠契约测试 |
| 13 | 未信任仓库的项目 `.pi/skills`、`.pi/extensions` 不加载且目录不列；`.agents/skills` 等按 PI 自身规则；`--no-approve` 仍存在（L257） | `PI112/docs/security.md:35-57,61-82`；`PI112/docs/skills.md:59-65`；`PI112/docs/cli.md:241-244,304` | 仍成立 | 高 | 不改设计；版本引用可更新 |
| 14 | 本机同时有 PI/DSH 原生压缩与 billion-context 0.1.219；后者增量、反复折叠，不是单一 `session_compact`（L54） | 版本存在性：`BC/package.json:2-3`；三个 profile 均 0.1.219；但其 `dsh.bundle.patch.yml:43-50` 仍引用 `preset-cordis` 等 row，而 DSH `0.4.1-alpha.1` 的 `session-modes` 指南 L14/L22 说明 `cordis` 移除、`preset-cordis` override 会被 Loader 警告并跳过 | 版本/存在仍成立；DSH 0.4.1 兼容性未验证 | 中（版本高、行为未测） | 保留原机制判断；新增“billion-context × DSH 0.4.1 未验证”风险说明 |
| 15 | DSH 最低目标为当前 `0.4.0-rc.1`；后续逐版契约测试；不承诺旧版、不把 rc 内建接口当稳定 ABI（L58） | 桌面 `0.4.1-alpha.1`（`DSH_ASAR/package.json:2-4`、`runtime.json:2`）；npm `dsh` CLI `0.4.0-rc.1`（`DSH040/package.json:3-4`、`dsh --version`）；Cordis `4.3.0`→`4.3.1-alpha.1` 实际 breaking changes（`DSH_DOCS/upgrade-guide/v0.4.1-alpha.1/cordis-bail-result/guide.md:12-17`、`cordis-fiber-error/guide.md:12-17`、`cordis-fiber-liveness/guide.md:12-19`） | 已变化（版本基线）；“不稳定 ABI/逐版契约测试”仍成立 | 高 | 更新目标版本；明确桌面包与 CLI 的双版本事实 |
| 16 | 唤醒 DSH、把通知作为 runtime-owned 输入投进父 agent、请求级上下文挂点可能依赖内建/rc 行为；缺失时明确拒绝，不静默丢失或假轮询（L59） | 静态已有：`Agent.send/followup/steer/inject/wake/cancel`（`DSH_DOCS/subsystems/core.md:90-187`）；`Agent.inject` 不唤醒、是持久上下文（`DSH_DOCS/cookbook/adding-a-tool.md:50`）；`sessionController.resolveAgent`（`DSH_PKGS/dsh-api-session-controller/src/agent.ts:147-154`）；`session_send_message` 仅 Web 且默认关闭（`DSH_PKGS/dsh-tool-session-control/README.md:12,123`）。请求级非持久挂点不存在：`DSH_PKGS/dsh-agent/src/runtime-types.ts:417-439`、`DSH_DOCS/architecture.md:131`。全部未运行验证。 | 原警示仍成立；具体状态：wake/input 静态存在，请求级挂点仍缺；运行时未验证 | 高（静态） | 在 §4.3/§12.2 写入静态 API 事实与“不得宣称已运行”；保留版本适配层 |
| 17 | 第一版只对 Windows 原生终端交付完整 TUI 多路复用；DSH 侧边栏终端、Windows Terminal、VS Code 终端为必测宿主；PTY 层可替换（L60；§9 L168-176） | 本次没有发现版本相关的反向证据；未运行任何终端/PTY/ConPTY 实验 | 仍成立（设计约束）/未验证（能力） | 低（未测） | 保留；验证清单不变 |
| 18 | 自动历史回填要求 DSH 侧有等价请求级上下文挂点与压缩检测；做不到就不能用真 user 消息冒充，保持按需（L244；§12.3） | 压缩检测静态存在：`compaction/start`/`compaction/summary`/`compaction/end`（`DSH_DOCS/subsystems/compaction.md:9-21`）、`compaction/summary-error`（`:259-281`）、`session/event`（`DSH_DOCS/subsystems/session.md:1859-1877`）。请求级非持久注入仍不存在（见 #16）。 | 仍成立（DSH 侧自动回填的结论不变：当前不可用，保持按需） | 高（静态） | 可在 §12.2 增加“DSH 0.4.1 静态仍无此挂点”与证据；不要把它写成已可用 |
| 19 | `v0.4` §7 的 DSH 工具面与 §16.4 的 DSH 集成验证（L292） | `DSH_DOCS/upgrade-guide/v0.4.1-alpha.1/session-modes/guide.md:12-16,21-22,39-40`：Web/Desktop 默认 `ptc`；`standard` 默认关闭的 Legacy；`minimal` hidden；Creator `cordis` 移除；新插件任务用 `ptc`；headless 默认 `run_code`。`DSH_DOCS/cookbook/adding-a-tool.md:62-66`：PTC 模式下所有可见注册工具自动以 `await tools.<name>(args)` 可达。 | 已变化（运行模式/工具调用面）；`v0.4` 未记录此环境事实 | 高（静态） | 在 §7/§16.4 补充 PTC/Legacy 与 `run_code` 可达性说明，验证项增加“PTC 下工具可见/调用” |
| 20 | 验证清单中的版本引用：PI 1.11.0 TUI、DSH rc 适配（L289；L292） | 实际版本：PI `1.12.0`；DSH 桌面 `0.4.1-alpha.1`、CLI `0.4.0-rc.1`；均在 1.2 表 | 已变化（纯版本引用） | 高 | L289 `PI 1.11.0`→`1.12.0`；L292 的 DSH rc 措辞改为 `0.4.1-alpha.1` |
| 21 | 作为兼容边界隐含假设：“不把 rc 内建接口当稳定公共 ABI”（L58）；未来插件需适配 DSH 插件 API | `DSH_DOCS/upgrade-guide/v0.4.1-alpha.1/cordis-bail-result/guide.md:12-17`；`cordis-fiber-error/guide.md:12-17`；`cordis-fiber-liveness/guide.md:12-19`；`cordis-fiber-signal/guide.md:12-17`；`agent-preset-select/guide.md:12-19`；`file-creation-mode/guide.md:12-16`；`inbox-admitting-projection/guide.md:12-23`；`DSH_PKGS/cordis/src/registry.ts` 与 `DSH_PKGS/dsh-agent-loop/src/inbox.ts` 源码 | 已变化（新增 breaking/incompatible 细节）；适配层必须纳入 | 高（静态） | 在 §4.3 或实现前置记录这组 API 变化；不要仅写版本号 |

## 3. 详细证据

### 3.1 PI 1.11.0 → 1.12.0 的实际改动范围

**结论：** 对 `PI111` 与 `PI112` 排除 `dist/bundle/` 和 `*.map` 后做全量 SHA-256 对比（旧 732 文件，新 730 文件）：

- 新增：无。
- 移除：`dist/core/preferred-providers.d.ts`、`dist/core/preferred-providers.js`（仅内部 UI/auth 辅助；旧版被 `modes/interactive/interactive-mode.js` 与 `oauth-selector.js` 引用；新版改为 `@earendil-works/pi-ai/providers/preferred`）。
- 变更：`CHANGELOG.md`、`package.json`、`examples/tsconfig.json`、`dist/cli/auth-login.js`、`dist/core/client-identity.d.ts`、`dist/core/client-identity.js`、`dist/core/tools/bash.js`、`dist/modes/interactive/components/oauth-selector.js`、`dist/modes/interactive/interactive-mode.js`。
- **`docs/` 下所有文件、`dist/core/extensions/types.d.ts`、`dist/core/extensions/runner.js`、`dist/core/agent-session.js`、`dist/core/skills.js`、`dist/core/source-info.d.ts`、`dist/modes/rpc/rpc-mode.js`、`dist/index.d.ts`、`dist/core/agent-session.d.ts` 全部逐字节一致。**

`PI112/CHANGELOG.md:1-14` 的 `1.12.0` 段只有：Radius MCP 安装描述、Google AI Ultra 登录报错文案、`semver` 7.8.6 ReDoS 修复、`bash` 工具超时报错计时修复。`client-identity.*` 只是注释更新；`preferred-providers` 移除不触及 extension 导出。也就是说，本次 PI 升级对 `v0.4` 的 extension/发送/skill/压缩接口没有 API 级变化；改动集中在 auth/UI/工具细节与依赖版本。

### 3.2 PI 接口与行为断言（§4.1 / §10 / §13）

#### 3.2.1 原生 TUI vs RPC

- RPC 模式：`PI112/dist/modes/rpc/rpc-mode.js:140-160` 的 `setWidget`/`setFooter`/`setHeader` 等是 no-op，`async custom()` 明确 `return undefined`（注释 `// Custom UI not supported in RPC mode`）。
- 模式上下文：`PI112/dist/core/extensions/types.d.ts:238-245` 定义 `ExtensionMode = "tui" | "rpc" | "json" | "print"`，`ctx.mode === "tui"` 才应使用 terminal-only 特性；`ctx.hasUI` 在 TUI/RPC 都为 true 但 `custom()` 仍不可用。
- 文档：`PI112/docs/extensions.md:3305-3312` 的 Mode Behavior 表给出同样结论；`PI112/docs/cli-integration.md:3-16` 明确四种 mode 都复用同一 agent/session/resources/tools，但 RPC 是无 TUI 的 JSONL 双向进程。
- **对设计的意义：** `v0.4` L44“`--mode rpc` 无原生 TUI、extension `custom()` 返回 undefined，因此 hub-managed worker 必须运行原生 TUI”在 1.12.0 静态成立；但 PTY/ConPTY 中实际运行仍需验证。

#### 3.2.2 事件与 `agent_settled`

- `PI112/dist/core/extensions/types.d.ts:849-856`：`agent_settled` 注释为 “Fired after an agent run has fully settled and no automatic retry, compaction, or queued continuation will run.”，并带 `aborted: boolean`。
- 同文件 `:1260-1300` 注册了 `agent_settled`、`agent_end`、`turn_end`、`message_end`、`tool_execution_start/update/end`、`tool_result`、`input`、`session_compact`、`context`、`context_with_system` 等。`:904-933` 给出工具事件字段（`toolCallId`、`toolName`、`args`、`result`、`isError`、`durationMs`）。
- `PI112/docs/extensions.md:333-336` 说明 `agent_end` 不是最终空闲，`agent_settled` 才是；`:689-695` 说明在 settled handler 内请求的工作会延迟到所有 handler 结束，且 `ctx.isIdle()` 为 true。
- 对照 `v0.4` L45：事件名与最终空闲边界仍成立。

#### 3.2.3 `pi.sendUserMessage` 与排队展开语义

- `PI112/dist/core/agent-session.js:2106-2133`：
  - `sendUserMessage` 默认 `expandPromptTemplates: options?.expandPromptTemplates ?? false`（:2129），满足 L46。
  - 传 `streamingBehavior: options?.deliverAs`（:2130）与 `source: "extension"`。
- `:1773-1820` 的 `prompt()`：先检查 extension command（仅当 `expandPromptTemplates && text.startsWith("/")`），随后 `_preparePrompt`；若 `isStreaming`，调用 `_queuePrompt` 并返回；否则 `_startRun`。
- `:1861-1870` 的 `_queuePrompt`：没有 `streamingBehavior` 时抛出原文：

  > `Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.`

  有 `followUp` 走 `_queueFollowUp`，其他值（`steer`）走 `_queueSteer`。
- `:1825-1841` 的 `_preparePrompt`：先 `_runInputHandlers`，随后如果 `expandPromptTemplates` 为 true，就 `_expandSkillCommand(expandedText)` 再 `expandPromptTemplate(...)`；**该步骤发生在 `isStreaming` 分流与队列之前**。`sendUserMessage` 经由 `prompt()` 调用，因此 1.12.0 中 `expandPromptTemplates:true + deliverAs` 仍会在入队前展开。
- **文档冲突（重要）：** `PI112/docs/extensions.md:1565` 写 “`expandPromptTemplates: true` dispatches the text as a command. Without it, or when queued with `deliverAs`, the text reaches the model as a plain user message.” 这与上述 `prompt()`/`_preparePrompt` 的源码顺序不一致（工具/命令检查在每个队列分支之前）。旧 1.11.0 同文件与同实现也一致。建议在设计中继续把“按版本做契约测试”作为硬要求，不要引用该句作为行为依据。
- `:1905-1928` 的 `_expandSkillCommand`：`/skill:` 后取 skill 名；找不到时 `return text; // Unknown skill, pass through`；找到则 `readFileSync(skill.filePath)`、`stripFrontmatter`、构造 `<skill name="..." location="...">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`，有 args 时追加在块后。读失败只 `emitError` 并返回原文本。
- `v0.4` L184-186 的“插件只生成 `/skill:<name>`，由 PI 自己读取/展开；未知 skill 不能静默透传；运行中强制 skill 需要契约测试”均静态成立；`1.12.0` 代码与 `1.11.0` 相同。

#### 3.2.4 `getCommands` / RPC `get_commands` / skill 目录

- `PI112/dist/core/agent-session.js:2934-2953`：
  - extension commands：`source: "extension"`；
  - prompt templates：`source: "prompt"`；
  - skills：`name: skill:${skill.name}`、`source: "skill"`、`sourceInfo: skill.sourceInfo`。
  - 顺序为 extensions → templates → skills。
- `PI112/dist/modes/rpc/rpc-mode.js:551-577` 的 `get_commands` 返回同样四字段（name/description/source/sourceInfo），顺序相同；`v0.4` L47“当前进程可调用命令”仍成立。
- `PI112/dist/core/source-info.d.ts:1-11`：`SourceScope = "user" | "project" | "temporary"`；`SourceOrigin = "package" | "top-level"`；`SourceInfo` 有 `path/source/scope/origin/baseDir?/changelogPath?`。
- `PI112/dist/core/skills.js:262,277-284`：`disableModelInvocation: frontmatter["disable-model-invocation"] === true`；`visibleSkills = skills.filter((s) => !s.disableModelInvocation)`（只影响模型自动提示）。`_expandSkillCommand` 不应用该过滤，所以显式 `/skill:name` 仍可调用。
- `PI112/docs/skills.md:85`：畸形/无 description 的 skill 不加载；同名碰撞保留先发现者并给 warning。`v0.4` L180 的“坏文件、无描述、同名碰撞淘汰者不出现”仍成立。
- 技能加载位置/trust：`PI112/docs/skills.md:59-65`；`PI112/docs/security.md:35-57` 列出 `.pi/settings.json`、`.pi/extensions`、`.pi/skills`、`.pi/prompts`、`.pi/themes`、项目 `.agents/skills`（当前目录或祖先）等受 project trust 保护的资源；`defaultProjectTrust` 默认 `"ask"`（security.md:65）；`--approve`/`--no-approve` 覆盖优先（security.md:61）。

#### 3.2.5 Reload + skills + `pi_skills(refresh)` 可行性

- `PI112/docs/extensions.md:1514-1536`：`ctx.reload()` 等价 `/reload`；会 emit `session_shutdown`，重载资源并 emit `session_start(reason: "reload")` 与 `resources_discover(reason: "reload")`。handler 在旧调用帧继续运行，reload 后不能依赖旧 extension 内存状态。
- `:1538`：`ExtensionToolContext` 不是 `ExtensionCommandContext`，**tool 不能调用 `ctx.reload()`**；Pi 在 agent 运行中不能 reload。要由 LLM 触发，可让 tool 记录请求并从 `agent_settled` 发送一个已注册 extension command（例如 `pi.sendUserMessage("/reload-runtime", { expandPromptTemplates: true })`）；`:1558-1565` 给出完整模式。结合 `:689-695`，在 `agent_settled` 内请求的工作会推迟到所有 settled handler 完成。
- 这与 `v0.4` L183 的“idle 时走官方 reload、运行中记 `refresh_pending`、`agent_settled` 后安全刷新”相容；但实现上不能从 tool 直接调用 `ctx.reload()`，必须通过 extension command 派发。`PI112` 中该行为与 `PI111` 一致。
- 编辑 skill 正文后的生效：`_expandSkillCommand` 每次调用 `readFileSync`（`agent-session.js:1915`），因此正文编辑会在下一次 `/skill:` 展开时直接读取新内容；skill 目录（新增/改名/删除）仍需 reload，符合 `v0.4` L48。

#### 3.2.6 原生 compaction 与 `context`

- `PI112/docs/compaction.md:37-39`：在多轮 agent run 中，Pi 在工具执行完成且结果追加后、开始下一次 assistant 响应前检查 canonical projected context；超过阈值则 `prepareNextTurn` 内压缩，然后 catch-up steering poll，再 `turn_start`；完成后继续。`/compact` 与 overflow/length 恢复也在这个机制内。`v0.4` L49/L186 的实质行为（工具批次后、下一次模型调用前）仍成立；注意 PI 的内部术语是 run 内的 turn（一次模型调用+工具）。
- `PI112/dist/core/extensions/types.d.ts:662,672`：`session_compact` 与 `session_compact_failed` 事件存在；`PI112/docs/extensions.md:534-572` 说明字段 `compactionEntry`、`fromExtension`、`reason`（`manual`/`threshold`/`overflow`）、`willRetry`。
- `PI112/docs/extensions.md:815-827`：`context` 在每次 LLM 调用前触发，“Modify messages non-destructively”；`event.messages` 是无 system 的对话深拷贝，可返回修改后列表；`context_with_system` 在 `context` 之后提供完整 transcript（含 system），每次请求可变但不会持久化。
- 这说明 PI 侧确有与 `v0.4` §12.2 对应的请求级非破坏性挂点；但只是一个静态接口事实，真正把历史块挂上去、持续有效、与 `session_compact` 协同仍需端到端验证。

#### 3.2.7 第二个终端 attach 的负面证据

- `PI112/docs/cli-integration.md:3-16` 只列 interactive/print/JSON/RPC；`:54-72` 的 RPC 是同进程控制，不是附着到已有 TUI 进程。`PI112/docs/tmux.md:1-3` 只说明如何在 tmux 内运行 Pi 并处理键盘协议，不是 attach 协议。随包 CLI 文档未见 attach/live-attach 命令或协议。
- 结论：在 1.12.0 文档层面 `v0.4` L50 仍成立；未运行验证是否存在未文档化能力。

### 3.3 DSH 0.4.1-alpha.1 的实际改动范围与版本分布

**版本分布（本机）：** 桌面应用与内置运行时均为 `0.4.1-alpha.1`；同一机器的 `dsh` CLI 是 `0.4.0-rc.1`（`DSH040/package.json:4`，`dsh --version` 输出 `0.4.0-rc.1`）。`dsh.ps1` 指向全局 npm 包，因此用 CLI 做检查会看到旧版本；本次核对桌面 GUI 运行时依据的是 `app.asar` 内版本与 `runtime.json:2`。`v0.4` 的“DSH 最低目标”应先更新为桌面运行时 `0.4.1-alpha.1`，并加一句“npm CLI 与桌面运行时在本机版本不同，验证前先确认目标发行物”。

**DSH 随包发行说明：** `DSH_DOCS/upgrade-guide/` 顶层有 `v0.4.0-rc.2` 与 `v0.4.1-alpha.1` 目录；`v0.4.1-alpha.1` 含 `agent-preset-select`、`auto-review-response-review`、`browser-binary-results`、`cordis-bail-result`、`cordis-fiber-error`、`cordis-fiber-liveness`、`cordis-fiber-signal`、`cua-preset-tools`、`deepseek-credential-sources`、`file-creation-mode`、`inbox-admitting-projection`、`local-shell-providers`、`pi-ai-1-12-model-catalog`、`schedule-cleanup`、`session-modes`、`sidebar-text-preview`、`workspace-installation-directory` 等条目；`v0.4.0-rc.2` 有 `new-text-file-permissions`。未发现 DSH 顶层 `CHANGELOG.md`，这些迁移指南是随包可核对的一手发行说明。

**对 `v0.4` 影响最大的几类变化：**

1. **会话模式/工具面（`session-modes`）**
   - `DSH_DOCS/upgrade-guide/v0.4.1-alpha.1/session-modes/guide.md:12-16`：Web/Desktop 启动在 Agent Mode（`ptc`）；`standard` 变为 Legacy，默认 disabled；`minimal` hidden；内建 Creator preset `cordis` 移除；保存为 Standard/Minimal/Creator 的默认值在 Web/Desktop 上改为选 Agent Mode（自定义默认仍适用）；`cordis` 解析为 `standard`除非 profile 自己声明。
   - `:21-22`：`agentPresets/list` 仍可能包含 Chat；新插件任务使用 `ptc`；`cordis.patch.yml` 与已安装 bundle 若仍 override `preset-cordis`，Loader 会警告并跳过；Agent Mode 的自定义应迁移到 `preset-ptc`。
   - `:39-40`：`sdk-preset` 默认 `ptc`；headless 新/续任务默认 `run_code`。
   - 工具可达性：`DSH_DOCS/cookbook/adding-a-tool.md:62-66`：“In PTC mode every visible registered tool is available as `await tools.<name>(args)` without extra integration”，调用回到同一执行管线；`output.schema` 同时是 native 与 PTC 的 canonical value 契约。
   - 对 `v0.4` §7 的影响：`pi_list`/`pi_skills`/`pi_delegate`/`pi_message`/`pi_cancel`/`pi_history` 作为 DSH 工具仍可注册，但在 Web/Desktop 默认 PTC 会话中，模型直接看到的是 `run_code`，插件工具通过 `tools.<name>` 在脚本里可达。`v0.4` §7 没有记录这一点；是否要写进设计由主 agent/用户决定，至少 §16.4 的集成验证应覆盖 PTC 和 Legacy 两种调用面。
2. **inbox admitting 投影（`inbox-admitting-projection`）**
   - `DSH_PKGS/dsh-agent/src/types.ts:39-87`：`InboxTarget = 'next-turn' | 'next-step'`；新增 `InboxSettlement`（`id/rpcId?/outcome:'committed'|'canceled'/seq`）、`AdmittingState { admitting, settled }`、`AdmittingWireState`；`SessionProjectionMap` 新增 `admitting`；`InboxState`/`InboxWireState` 仍是纯两条队列。
   - `DSH_PKGS/dsh-agent-loop/src/inbox.ts:252-298`：新增 `admittingProjectionDefinition`；`user/message` 提交时把 admitting 记为 `committed`；`request/context`、`step/end`、`turn/end` 时把仍在 admitting 的消息记为 `canceled`；settled 窗口上限 `MAX_SETTLED = 16`（`:24-25`）。`DSH_PKGS/dsh-agent-loop/src/index.ts` 在启动时注册该投影（约 `:203-204`）。
   - `DSH_PKGS/dsh-api-session-controller/src/types.ts:313-318`：`SessionPromptValue` 新增可选 `admitted?: boolean`，表示 prompt 绕过 pending queue 直接进入 step admission。`src/commands.ts:379-421` 通过比较 `agent.inbox.nextTurn/nextStep` 是否仍含该消息设置 `admitted`；`mode === 'steer'` 调 `agent.steer`，否则 `agent.followup`。
   - 影响：`InboxState` 仍是纯队列，`agent.inbox` 原有语义（`nextTurn`/`nextStep`、`append/prepend/replace/remove/splice`）没有变化；新增的 `admitting`/`settled` 是投影/UI/收据层。对 `dsh-pi-employee` 若只使用 `Agent`/`Inbox` 公共 API，不构成语义破坏；若读取 `SessionSnapshot.pendingSubmissions`/`PendingSubmissionPlacement === 'transcript'` 或实现自定义 Chat flow，则会受 breaking 影响（`inbox-admitting-projection/guide.md:12-23`）。
3. **Cordis 4.3.1-alpha.1（`cordis-bail-result` / `cordis-fiber-*`）**
   - `cordis-bail-result/guide.md:12-17`：`ctx.bail()` 与 `ctx.serial()` 现在在第一个非 `null`/`undefined` 的返回值停下；**`false` 以前表示继续，现在会短路**；导出的 `isBailed` 移除。`ctx.serial` 同理。对监听 bail/serial 事件的插件是行为变化。
   - `cordis-fiber-error/guide.md:12-17`：`CordisError` 更名为 `FiberError`；`INACTIVE_EFFECT` 拆成 `NOT_LIVE`（需要 live fiber 的操作/`assertLive()`）与 `DISPOSED`（`restart()`/`update()`/`ctx.schedule.submit()` 针对永久 disposed fiber）；新增 `FiberError.is(error)` 跨副本检查。
   - `cordis-fiber-liveness/guide.md:12-19`：`fiber.uid` deprecated；`fiber.id` 仅数字且 disposal 后保持；`fiber.isDisposed` 表示开始永久 disposal；`fiber.assertLive()` 取代 `assertActive()`（alias 仍保留）；`runtime.fibers` 改为 `Set<Fiber>`；不能用 `!fiber.isDisposed` 代替 `isLive`；`isReady` 只看 `ACTIVE`。
   - `cordis-fiber-signal/guide.md:12-17`：live fiber 获得的 signal 在进入 `UNLOADING` 时**同步** abort（早于旧的一微任务）；abort listener 不得改变 fiber 状态（不能调 `restart()`/`dispose()`）；LOADING 中 restart/dispose 的 signal 仍等 load 结束才 abort。
   - 源码：`DSH_PKGS/cordis/src/registry.ts` 新增 `use()`，旧 `plugin()` 保留但 deprecated 并委托 `use()`；`DSH_PKGS/cordis/src/events.ts` 的 `isBailed` 移除并改为 `!isNullable(result)`；`src/fiber.ts` 新增 `id`/`isLive`/`isReady`/`isDisposed`/`assertLive`。
   - 对 `v0.4` 的意义：`v0.4` L58 的“不把 rc 内建接口当稳定公共 ABI”被确认；未来插件代码应按 4.3.1-alpha.1 的新 API 写，并至少在适配层包一层生命周期/事件语义，不能假设 `false` 继续传递。
4. **agentPresets API（`agent-preset-select`）**
   - `agent-preset-select/guide.md:12-19`：`ctx.agentPresets.recompose(agent.ctx, id)` 移除；`ctx.agentPresets.select(agent, id)` 会对每个 Agent 串行化、检查 Session lock、记录每次改变并返回解析后的 preset ID；调用方不要再单独 append `agent-preset/selected`；可能抛 `agent-preset/locked`。
   - 源码：`DSH_PKGS/dsh-agent-preset-registry/src/index.ts` 新增 `legacyEnabled` 配置（默认 false）、`offered`/`canonicalId`、`defaultId` 回退到 `ptc`；`recompose` 删除；`select` 使用 `mount` 并记录 `agent-preset/selected`；`types.ts` 的 `BuiltInPresetCopyKey` 删除 `presetPtc*`/`presetCordis*`，改用 `presetAgent*`。
5. **插件文件写入 API（`file-creation-mode` / `new-text-file-permissions`）**
   - `file-creation-mode/guide.md:12-16`：`writeText`/`writeBytes` 第三参数从可选 guard 变为**必填** `FsWriteOptions`；省略或传裸 guard 会以 `FS_INVALID_ARGUMENT` 失败。共享文件用 `{ createMode: 0o644, expected }`，私有文件用 `0o600`；SSH/execution host 同步升级。
   - `v0.4.0-rc.2/new-text-file-permissions/guide.md:12`：POSIX 上 `write`/`apply_patch` 新文本文件从 `0600` 改为 `0644`（受 umask 影响）；也影响通过 `ctx.fs.writeText` 创建文件的插件。
   - 对 `dsh-pi-employee` 的影响：如果 hub/插件未来在 DSH 内写文件，必须按新签名；v0.4 本身没有绑定这些 API，但这是升级后的插件兼容风险。
6. **其他服务变化（只列与本设计边界相关）**
   - `DeepSeekAccount` 的 `resolveRequestCredential`、`openChatHistoryExport`、三个通知方法移除，通知迁到 `ctx.deepseekAccountNotifications`（`deepseek-credential-sources/guide.md:12-19`）；与本设计的 PI hub 无关，但如果未来插件读取账号服务需注意。
   - `dsh-plugin-manager`、`dsh-subagent`、`dsh-tool-subagent`、`dsh-session-auto-resume` 等也有源码变化；本次只核对了与唤醒/输入相关的 `Agent`/Session 接口，未把它们纳入设计断言。

### 3.4 DSH 唤醒 / 排队 / 输入 / 请求级上下文挂点

#### 3.4.1 `Agent` 公开 API（静态）

`DSH_DOCS/subsystems/core.md:90-187` 的 `Agent` 合同（与 0.4.0-rc.1 相比，本次 diff 仅新增 admitting 类型，Agent 方法未变）：

- `send(message: UserMessage, target: InboxTarget, wakeup: boolean): void`：把带 id/source 的输入送到 `next-turn`/`next-step`，可选是否唤醒 driver（core.md:149-160）。
- `wake(): void`：只唤醒 driver 消费已在 inbox 的输入，不插入新消息；无 pending 或已 disposed 时 no-op（core.md:141-147）。
- `followup(message)`：入队并唤醒；消息成为自己 turn 的唯一普通消息（:162-167）。
- `steer(message)`：提交给最近的 step；idle 启动 turn，running 在下一次 step 边界消费；被拒的 step 会让 steering 留在 inbox 直到下一次 wake；cancel/dispose 可能丢弃（:169-176）。
- `inject(message)`：把 model-facing context 放到下一次 pre-step，不唤醒；idle 会停在 inbox 等 `followup`/`steer` 唤醒；可能错过 pre-step 已 claim 的请求（:178-186）；`adding-a-tool.md:50` 明确 “appends durable context the NEXT model request sees — it is not a wake-up (an idle agent stays idle)”。
- `cancel(cause, { keepInbox })`：清空队列/steering（除非 keepInbox）并中止当前 turn 或 between-turn 维护任务；无活动时 no-op（core.md:112-120、`:389-410`）。
- `whenIdle()`：等待整个 agent 静止，不等同于某一个消息的完成通知（:122-128）；`runMaintenance()`：从真正 idle 执行一次非 turn 维护任务（:130-139）。

**队列/claim 语义：** `Agent.inbox` 是两条有序 durable 队列 `next-turn`/`next-step`；`Inbox.append/prepend/replace/remove/splice` 会据实记录 `agent/inbox/spliced`；step 边界由 agent-loop 移除拟议批次（全部 `next-step` + turn 边界时一个 `next-turn` 消息）并发 `agent/inbox/claimed`。`agent/inbox/inserted/claimed/discarded` 是 live 通知；`agent/status` 的 running/idle 语义见 core.md:1162-1176；`agent/turn-stopping` 是 turn 关闭前的串行检查点（:1185-1207）。

**对 `v0.4` 的落点：** `v0.4` §8.1 的 steer/follow_up/“立即停下是 abort，不是普通消息”、§8.2 的人工干预/终态通知、§12.2 的请求级资料，都可以在静态 API 上映射到上述方法；但 **`v0.4` 假设的“DSH 侧把通知作为 runtime-owned 输入投进父 agent”若指 `agent.inject`，注意它不唤醒且会持久化；若指向模型请求注入，需再用 `steer`/`followup`/`send(..., wakeup:true)` 触发唤醒**。本次未运行验证。

#### 3.4.2 消息来源（runtime-owned input 的类型基础）

- `DSH_DOCS/subsystems/llm-streaming.md:77-127` 与 `DSH_PKGS/dsh-llm/src/message.ts:80-140`：
  - `MessageSourceMap` 是可声明合并的来源联合类型；每个 producer 声明自己的 `kind`；注释明确 **"there is no shared catch-all plugin kind"**；user 消息可携带任意 producer 的 kind；未知 kind 由消费者 fall through。
  - `ContextForm` 包含 `'instructions' | 'catalog' | 'snapshot' | 'notice' | 'relay' | 'recall'`；含义中 `notice` = “A one-off account of something that just happened; it supersedes nothing”，`relay` = “A message another agent addressed to this one”，`recall` = “Material lifted out of another session's log, possibly reduced on the way in”。
  - `DSH_DOCS/cookbook/adding-a-tool.md:50`：插件要声明自己的 `kind` 通过 `MessageSourceMap`；session format V4 拒绝旧的 `{ kind: 'plugin', plugin: '<name>' }` wrapper。
- 具体范例：`DSH_PKGS/dsh-tool-session-control/src/index.ts:123-127` 用 `createUserMessage({ content: [...], source: { kind: 'agent-message', form: 'relay', senderSessionId: caller.id } })`，然后 `found.agent.steer(message)`；发送文本带 `Session <caller session id> sent a message: ` 前缀（README.md:66,109）。
- 因此 DSH 侧确有“带受控来源的用户输入”机制，可支持插件把收工报告/人工干预标成自己的来源/形式（例如 `form: 'notice'`）；但这些都是持久 `user/message`，不是 `v0.4` §12.2 要求的请求级只读非持久资料。插件若直接写 `{ kind: 'plugin', plugin: ... }` 会在 Session V4 归属检查被拒绝，必须用 `createUserMessage` 并在自己的模块里通过 `MessageSourceMap` 声明 kind。

#### 3.4.3 请求级上下文挂点：仍不存在

- `DSH_DOCS/architecture.md:131`：**“Model-visible means logged.”** 每个 model request 必须能从日志重建；新的 model-visible 输入必须有 session event。
- `DSH_DOCS/architecture.md:83-105` 的 turn flow：`agent/pre-step` 的 `enter(messages)` 后，step 开始、system/user 批次被提交成 `system/message`/`user/message`，再从日志派生请求。`DSH_DOCS/subsystems/core.md:426-440`：`PreStepDecision` 只有 `reject` 或 `enter(messages)`，enter 的批次会被追加；`DSH_DOCS/agent-lifecycle.md:96` 说明 steering 和 injected context 也走同一个 pre-step waterfall，被 claim 后按普通输入处理。
- `DSH_PKGS/dsh-agent/src/runtime-types.ts:417-439` 的 `agent/request`：注释说它可以替换 frozen call configuration，但 “**must keep the provider, model, and reasoning effort selection**”、“Model-visible content must use logged channels; **this waterfall cannot mutate messages**”、`@deprecated Retained for existing listeners; do not add new listeners.` 没有替代的 per-request 控制 API（`DSH_DOCS/upgrade-guide/v0.2.1-alpha.4/session-model-selection/guide.md` 也写过“Other per-request control overrides have no replacement API”）。
- `DSH_DOCS/subsystems/session.md:180-223`：`request/header` 是 call config/tools 的日志快照；`request/context` 是 route capacity 的日志状态；它们不是消息注入点。
- **结论：** DSH 0.4.1-alpha.1 没有 PI `context` 那种“每次 LLM 调用前、非破坏性改消息、不落日志”的挂点。`agent.inject`/`agent/pre-step` 都进入持久日志；若用它们冒充请求级历史回填，会违反 `v0.4` L244 “不是新 user message”“只读历史资料”的约束。设计文档应继续把 DSH 侧 `after-context-loss` 标为不可用/未验证，保持按需读取。

#### 3.4.4 DSH 侧压缩检测（静态存在）

- `DSH_DOCS/subsystems/compaction.md:9-21`：compaction 通过 declaration merging 扩展 `SessionEventMap`，三个 log-only 事件：`compaction/start { turn }`（数字=自动 turn，`null`=独立 manual attempt）、`compaction/summary { summary, rawOutput?, llmStreamCall?, shadowedRange, shadowedSeqs, omittedSeqs?, toolResultLimits?, shadowedTokenCount, provider, model, maxTokens?, usage? }`、`compaction/end { turn, error? }`；summary 的 `user/message` 带 `surfaceOp: { op: 'replace', startSeq, endSeq }`。
- `:99-101`：pressure compaction 在 `agent/pre-step`（相对 committed request header）与 `agent/request`（destination 改变时）运行；canonical overflow 走 `agent/request-finish`；失败请求恢复在 failed step 关闭后通过 `agent/request-finish` 返回 retry，仅当 surface replacement generation 前进。
- `DSH_DOCS/subsystems/session.md:1859-1877`：`session/event` 是 post-commit append feed，listener 收到 `session` 与 `event`，可据 `event.type` 识别 `compaction/*`。
- **结论：** DSH 侧“检测到压缩/上下文替换”静态上可行（监听 `session/event` 的 compaction 事件与 `shadowedSeqs`）；但“在紧接着的请求前非破坏性附加只读资料”仍不可行。即：检测有，注入点无。运行时行为未测。

#### 3.4.5 唤醒 / 恢复 / 跨 Session 发送（Web/Desktop 组合限制）

- `DSH_PKGS/dsh-api-session-controller/src/agent.ts:147-154` 的 `resolveAgent(sessionId)`：先找 live agent；否则按 Session 去重和恢复，返回 `{ agent }` 或稳定错误（`session/not-found`、`session/writer-held`、`session/agent-busy` 等）；`src/index.ts:211-218` 作为 `ctx.sessionController.resolveAgent` 暴露。它支持 Web/Desktop 的 inactive session 恢复并保持 resident。
- `DSH_PKGS/dsh-tool-session-control/src/index.ts:100-129` 的 `session_send_message`：需要 calling agent；禁止发给自己；检查 archived；调用 `resolveAgent(id)`；`agent.steer(message)`；返回 `{ message_id }`。失败码：`SESSION_MESSAGE_SELF`、`SESSION_MESSAGE_ARCHIVED`、`SESSION_MESSAGE_SUBAGENT_OWNED`、`TOOL_CONTEXT_UNAVAILABLE`、`INVALID_ARGS`，以及 controller 的 `session/not-found`/`session/writer-held` 等。
- 限制：`DSH_PKGS/dsh-tool-session-control/README.md:123` 明确 headless/sdk/sdk-minimal/acp 没有 `session_send_message`；`:12` 说明工具默认关闭（需 profile patch）；`:127` 恢复的 Agent 会留在 Session controller 下。`v0.4` 若希望插件自己把事件投进父 agent，需明确目标 profile/组合；本次不替设计选型，只记录事实。
- 对“DSH 未开时”的语义：DSH 桌面都没进程时，任何 DSH 内的 plugin/Agent 都不存在，不能靠 DSH API 唤醒；只能是 `v0.4` 已有的 hub outbox 持久化 + DSH 重开后的补送。DSH 没有本次核对到的 OS 级外部唤醒入口。

### 3.5 billion-context（0.1.219）

- 存在性/版本：`BC/package.json:2-3`；`C:/Users/ASUS/.dsh/profiles/desktop/package.json:12` 与 `:30`（profile bundles 里也包含 billion-context）；`acp`/`web` profile 的 `node_modules/billion-context/package.json` 同为 0.1.219。
- 其 DSH bundle patch 关键行：`BC/dsh.bundle.patch.yml:21-28` 插入 `bili-native` 与 `bili-compaction-gate`；`:26-28` 对 host-plane `compaction-basic` 设 `auto:false`；`:38-39` disable `command-compact`；`:43-50` 给 `preset-standard`/`preset-ptc`/`preset-minimal`/`preset-cordis` 添加 `inject: [biliBasicCompactionPolicy]`。
- 与 DSH 0.4.1-alpha.1 的冲突证据：`DSH_DOCS/upgrade-guide/v0.4.1-alpha.1/session-modes/guide.md:14,22` 说明内建 Creator `cordis` 移除、引用 `preset-cordis` 的 override 会被 Loader 警告并跳过；`:21-22` 说明新插件任务用 `ptc`、`preset-standard` 变为默认关闭的 Legacy。`BC` 的 patch 仍有 `- id: preset-cordis`（`:49-50`），并仍向 `preset-standard` 注入。
- **判断：** `v0.4` L54 关于 billion-context 版本与“不是单一 `session_compact`”的旧判断，本次没有重测其机制；版本事实成立。组合 `billion-context 0.1.219 + DSH 0.4.1-alpha.1` 未验证，且 patch 与 preset 变更存在明确静态冲突风险；应列为运行时验证项，不能凭先前 `0.4.0-rc.1` 的经验声称兼容。

### 3.6 其他环境观察（不作为设计依据）

- 本机 desktop profile 的 `cordis.patch.yml:48-52` 设置 `agent-preset-registry.default: standard`、`selectedDefault: flash-lean-ptc-v3-balance`。这说明 0.4.1 的“Web/Desktop 默认 PTC”在本机被 profile/自定义 preset 覆盖；实际会话模式需看该 profile 与 `dsh-flash-presets` 定义，本次未启动会话验证。
- PI 的 `pi --version` 经 `bin/pi-launcher.js` 读取 `current-version` 后启动 `1.12.0`；全局 npm `@earendil-works` 下没有另一份 PI。因此“实际运行的 PI”与 release 1.12.0 一致。

## 4. 需要主 agent 修订的现行文档

### 4.1 已由静态证据证实、可直接改的版本/事实项

| 文档位置 | 现文/问题 | 建议修改（仅证据支持的事实） |
|---|---|---|
| `DSH-PI协作插件设计-v0.4-2026-12-31.md:42` | 标题 `### 4.1 PI 1.11.0` | 改为 `### 4.1 PI 1.12.0`；正文已核对 1.12.0 接口/文档/类型未变（见 §3.1-3.2） |
| 同文件 `:186` | “当前 1.11.0 代码在入队前展开” | 改为“当前 1.12.0 代码在入队前展开”；可注明 docs:1565 与源码不一致，以契约测试兜底 |
| 同文件 `:289` | “真实 PI 1.11.0 TUI 加载 extension” | 改为“真实 PI 1.12.0 TUI 加载 extension” |
| 同文件 `:58` | “DSH 最低目标为当前 `0.4.0-rc.1`” | 改为桌面运行时 `0.4.1-alpha.1`；紧接一句“本机 npm 全局 `dsh` CLI 仍为 `0.4.0-rc.1`，验证前先确认发行物/路径”；“不承诺旧版/不把 rc 内建接口当稳定 ABI”保留 |
| 同文件 `:292` | “DSH rc 适配版本不符明确拒绝” | 将“rc”替换为“当前 0.4.1-alpha.1”（或“当前 DSH 基线版本”），不要写成已通过 |
| `HANDOFF.md:55` | `目标 DSH 0.4.0-rc.1`、`PI 1.11.0 为实测基线` | 更新为桌面 `0.4.1-alpha.1`（另注 npm CLI `0.4.0-rc.1`）与 PI 1.12.0；保留“需封装适配并验证”的原意 |
| `HANDOFF.md:72` | “PI 1.11.0 真 TUI/ConPTY” | 改为 PI 1.12.0；其余验证问题保留 |
| `HANDOFF.md:73` | “DSH 0.4.0-rc.1 集成挂点” | 改为 DSH 0.4.1-alpha.1（桌面）；保留“不能带未验证 rc 假设写生产插件”的警示 |
| `HANDOFF.md:101` | PI 1.11.0 安装路径 | 改为 `C:/Users/ASUS/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent`（1.11.0 仍在，可作为 diff 基线） |
| `HANDOFF.md:102` | “DSH 当前安装 app.asar 内包版本标为 0.4.0-rc.1” | 改为桌面 `0.4.1-alpha.1`；注明 npm 全局 CLI 仍 `0.4.0-rc.1`，避免用 `dsh --version` 误判桌面版本 |
| `HANDOFF.md:103` | billion-context 0.1.219 | 版本仍 0.1.219，可保留；建议补“与 DSH 0.4.1-alpha.1 兼容性未验证” |

> ADR/GLOSSARY/ROADMAP 中未检索到 `1.11.0`/`0.4.0-rc.1` 等版本引用；无需因本次升级改它们（除主 agent 自己的其他决定）。旧稿 v0.1–v0.3 是历史，不改。

### 4.2 建议补充、但属于“证据已到、设计决定留给用户/主 agent”的条目

以下不是已批准的新设计决定，只是升级后应写进现行文档的**静态事实与风险**；若主 agent 采纳，建议按下列措辞修订：

1. **在 `v0.4` §4.3 或 §12.2 补 DSH 0.4.1-alpha.1 的接口事实：**
   - 可静态核对：`Agent.send/followup/steer/inject/wake`、`Inbox` 两条队列、`agent/inbox/*` 事件、`agent/pre-step` waterfall、`agent/request-finish`、`agent/turn-stopping`、`UserMessage.source` 可扩展 `kind`（无通用 `plugin` kind）、`MessageSourceMap` 必须按模块声明。
   - 仍不存在：非持久、请求级、只读历史资料注入挂点（`Model-visible means logged`；`agent/request` 不能改消息且 deprecated）。所以“DSH 侧 `after-context-loss` 保持不可用/仅按需”的结论不要改写成已可用。
   - 仍待验证：真实的 DSH 插件加载、父 agent 唤醒、忙时排队/steer、DSH 重启补送、`resolveAgent` 服务注入与 inactive 恢复。
2. **在 `v0.4` §7（DSH 工具面）与 §16.4（DSH 集成）补 PTC 环境事实：** DSH 0.4.1-alpha.1 的 Web/Desktop 默认 `ptc`，`standard` 为默认关闭的 Legacy，Creator `cordis` 移除，headless 默认 `run_code`。插件工具在 PTC 中通过 `await tools.<name>(args)` 可达（`adding-a-tool.md:62-66`）。建议验证项明确加“PTC 与 Legacy 下的工具可见性/调用面”，而不是假设模型只看到 native 工具。
3. **在 `v0.4` §10 的 reload/refresh 说明补精确限制：** `ctx.reload()` 只能在 `ExtensionCommandContext` 调用，不能在 `ExtensionToolContext`/tool 内调用，且 Pi 运行中不能 reload；刷新应通过注册命令并从 `agent_settled` 触发（`extensions.md:1514-1538,1558-1565`）。这与现有设计方向一致，只是把实现限制写明。
4. **在 `v0.4` §4.2 或 `HANDOFF` 的 billion-context 处补风险：** 0.1.219 未变；其 `dsh.bundle.patch.yml` 仍含 `preset-cordis`（0.4.1 已移除）、`preset-standard`/`preset-ptc`/`preset-minimal` row 注入；需要把“billion-context × DSH 0.4.1-alpha.1”列为真实验证项，不要在未测前写兼容。
5. **在 `v0.4` §4.3 的“版本适配层”说明里列已证实的 DSH 插件 API 变化：** Cordis `bail(false)`、`FiberError`、`ctx.use`、`fiber.isLive`/`isDisposed`、`agentPresets.select`、`writeText/writeBytes` 必填 `FsWriteOptions` 等；否则实现者会按旧 Cordis 4.3.0 语义写。
6. **`v0.4` §12.2 可加一条数据来源提示：** 若将来要把历史资料作为 DSH 的持久 context（不是请求级只读资料），DSH 要求 plugin 自己声明 `MessageSourceMap` 的 `kind`/`form`（如 `form: 'notice'`/`'relay'`/`'recall'`），并拒绝 `{ kind: 'plugin', plugin }` 旧 wrapper（Session V4）；但这不应被写成已满足 `after-context-loss`。

### 4.3 仍需真实运行验证、不得先写成既成事实的清单

1. **DSH 插件 API 运行时**：插件按 Cordis 4.3.1-alpha.1 加载、`ctx.use`/`ctx.tools.register`/`ctx.on` 行为、`FiberError` 与 `bail` 语义、插件卸载 cleanup。
2. **DSH 唤醒/排队/输入**：真实 DSH 会话中 `Agent.send/followup/steer/inject/wake`、`agent/inbox/*`、`agent/pre-step`、`agent/status`、`agent/request-finish` 的行为；`ctx.sessionController.resolveAgent` 在 Web/Desktop 的插件注入权限与 inactive session 恢复；`session_send_message` 在 desktop profile 是否启用（默认关闭）及是否满足“外部通知”需求。
3. **DSH 请求级上下文**：确认 `agent/pre-step`/`agent.inject` 的持久化后果、是否可在同轮下一次请求稳定看到、是否造成 cache 抖动；当前静态结论“无非持久挂点”需通过 spike 再确认后再决定是否保持 `after-context-loss` 关闭。
4. **DSH 压缩检测与 billion-context**：监听 `session/event` 读取 `compaction/start/summary/end` 在实跑中是否及时；billion-context 0.1.219 在 0.4.1-alpha.1 的 preset/loader 下是否加载、compaction gate 是否工作、是否破坏会话创建。
5. **DSH 会话模式/PTC**：Web/Desktop 默认 PTC、`standard` Legacy、Creator 移除对 `dsh-pi-employee` 工具可见性、schema、回执显示与调用路径的影响；本机 desktop profile 的 `selectedDefault` 与自定义 `dsh-flash-presets` 是否仍可用。
6. **PI 端**：真实 1.12.0 TUI 加载 bridge extension；`agent_settled`、输入/工具事件、`sendUserMessage` idle/streaming、`expandPromptTemplates:true + deliverAs`（特别针对 docs:1565 冲突）、`session_compact`/`context`、`getCommands`、`ctx.reload`/command 派发、skill body 编辑后下次展开。
7. **PTY / 终端**：ConPTY 中运行原生 PI TUI、DSH 侧边栏终端、Windows Terminal、VS Code 集成终端；晚到画面、resize、断线重连、单 Controller、多旁观、关闭窗口 detach、显式停止、`/tree`、extension 自定义 UI。
8. **DSH 0.4.1 运行时之外的模型/凭据变化**：`pi-ai 1.12.0` model catalog 移除/容量变更（`DSH_DOCS/upgrade-guide/v0.4.1-alpha.1/pi-ai-1-12-model-catalog/guide.md`）不属于 `v0.4` 插件断言，但可能影响用户当前保存的模型配置，建议另做环境检查。

### 4.4 不应由本次升级改动的文档/决定

- 不修改 `v0.1`、`v0.2`、`v0.3` 旧稿；不改 ADR/GLOSSARY/ROADMAP/HANDOFF/v0.4（由主 agent 处理；本文件只给建议）。
- 不把 “wake/input 静态存在” 写成 “DSH 端已运行验证”；不把 “DSH 没有请求级挂点” 写成 “改用持久 user 消息做自动回填”。
- 不替用户决定 `dsh-pi-employee` 是否要求 DSH 会话必须处于 PTC/Legacy、是否依赖 `sessionController` 还是 `ctx.agents`、是否启用 `after-context-loss`；这些留待 spike/用户决定。

## 5. 关键命令与输出（只读证据）

- `pi --version` → `1.12.0`（exit 0）。
- `dsh --version` → `0.4.0-rc.1`（exit 0；PATH 上的全局 CLI，不是桌面 app.asar）。
- PI 文件列表对比（`releases/1.11.0` vs `releases/1.12.0`）：旧 1363 文件、新 1359 文件；差异集中在 `dist/bundle/chunks/*`（构建 hash 变化）、`CHANGELOG.md`、`package.json`、`dist/core/client-identity.*`、`dist/core/tools/bash.js`、`dist/modes/interactive/*`、`dist/cli/auth-login.js`；移除 `dist/core/preferred-providers.d.ts/.js`。
- PI 非 bundled、非 `.map` 逐文件 SHA-256：旧 732/新 730；新增 0；删除 `dist/core/preferred-providers.d.ts/.js`；变更 9 个文件（`CHANGELOG.md`、`package.json`、`examples/tsconfig.json`、`dist/cli/auth-login.js`、`dist/core/client-identity.d.ts`、`dist/core/client-identity.js`、`dist/core/tools/bash.js`、`dist/modes/interactive/components/oauth-selector.js`、`dist/modes/interactive/interactive-mode.js`）。`docs/**` 与 `dist/core/extensions/types.d.ts` 等均未变。
- DSH 选定核心包对比（`DSH040` vs `DSH_PKGS`）：`dsh-agent` 仅新增 admitting 类型文件变更；`dsh-agent-loop` 新增 admitting 投影；`dsh-api-session-controller` 新增 `admitted` 收据/内部 `ctx.use`；`cordis` 5 个 src 文件变更；`dsh-session`/`dsh-tools`/`dsh-llm`/`dsh-system-prompt`/`dsh-skill`/`dsh-tool-skill`/`dsh-compaction` 仅 `package.json` 变化。
- DSH 文档对比（`DSH_DOCS` 0.4.1 vs `DSH040/docs` 0.4.0-rc.1）：新增 36 个 upgrade-guide 文件（含 `v0.4.0-rc.2` 与 `v0.4.1-alpha.1`），70 个文档文件变更；其中 `subsystems/session.md` 仅 sidechat 文案变化，`subsystems/core.md` 仅 agent preset 相关变化，`user/develop/framework/index.md` 将 `ctx.plugin` 改为 `ctx.use`，`user/develop/framework/events.md` 将 bail/serial 的 `false` 从“继续（不短路）”改为“非 nullish 即停止”语义。

## 6. 结论

`v0.4` 的 PI 侧接口事实这次没有被升级推翻；需要做的是把版本引用从 1.11.0 改到 1.12.0，并把 PI 1.12.0 源码与 docs 的一处矛盾（`deliverAs` 时的 skill/command 展开）留在契约测试里。DSH 侧基线必须改成 `0.4.1-alpha.1`（同时标明 CLI 仍是 `0.4.0-rc.1`），并补上 Cordis/fs/preset/PTC 的升级事实。最重要的未变结论是：DSH 0.4.1-alpha.1 仍没有非持久请求级上下文挂点；`v0.4` §12.2 在 DSH 侧坚持按需/关闭自动回填的设计判断不能因为版本升级而放宽。所有新增 API 的存在都只是静态证据，真实 TUI/PTY、DSH 插件唤醒与排队、billion-context 兼容性都必须在后续 spike 里运行验证。
