# DSH × PI Employee

本地 DSH × PI 协作插件 monorepo：把 PI 作为 hub-managed 原生 TUI worker 派工、持久保存报告、送回原 DSH session，并提供只读／可控终端附着。

## 包职责

| 目录                   | 包名                                   | 职责                                                                      |
| ---------------------- | -------------------------------------- | ------------------------------------------------------------------------- |
| `packages/contracts`   | `@dsh-pi-employee/contracts`           | 版本化协议 schema、错误码／类别、领域 ID、结果类型                        |
| `packages/diagnostics` | `@dsh-pi-employee/diagnostics`         | 本地结构化 JSONL 诊断 Logger、关联上下文、白名单与轮转 sink               |
| `packages/hub`         | `@dsh-pi-employee/hub`                 | SQLite 持久化、IPC、thread/worker/outbox 编排、PTY 与虚拟屏幕、Trust 预检 |
| `packages/cli`         | `@dsh-pi-employee/cli`（bin `dsh-pi`） | `hub start/stop/status`、`attach`                                         |
| `packages/dsh-plugin`  | `dsh-pi-employee`                      | DSH 插件入口、`pi_delegate`、DSH session adapter、HubLink                 |
| `packages/pi-bridge`   | `@dsh-pi-employee/pi-bridge`           | PI extension：登记 worker、接收任务、确认注入、上报 outcome               |

## 固定版本与前提

- Windows x64、Node 24.x（`>=24.0.0 <25.0.0`）
- pnpm `12.18.0`（`packageManager` 固定；由 Corepack 或本机 pnpm 提供）
- TypeScript `6.0.3`
- 当前真实宿主基线：DSH Desktop `0.4.1-alpha.2`、PI `1.12.0`（通过环境配置解析安装路径，不在仓库写死用户目录；旧 `0.4.1-alpha.1` 仅保留为历史验收记录）

## 开发命令

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
pnpm format
pnpm format:check
pnpm test
pnpm test:e2e
pnpm test:e2e -- pi-worker
pnpm test:e2e -- -t delegated-loop
```

- `pnpm test` 只发现 `packages/*/test/**/*.test.ts` 与 `tests/{unit,contract,integration}/**/*.test.ts` 的 unit／contract／integration 测试。
- `pnpm test:e2e` 使用独立的 `vitest.e2e.config.ts`，不隐式调用 build；`--` 后的字符串会原样传给 Vitest（按文件名或 `-t` 测试名过滤）。Suite 标签约定为 `pi-worker`、`delegated-loop`、`attach`；无过滤运行全部 E2E。
- `pnpm format`／`format:check` 由 `.prettierignore` 排除 `docs/` 与 `openspec/`，不会自动改写中文设计、ADR 与 OpenSpec 文档。

## VS Code 工作区

- 推荐扩展（`.vscode/extensions.json`）：`dbaeumer.vscode-eslint`、`esbenp.prettier-vscode`、`vitest.explorer`。
- `.vscode/settings.json` 将 Prettier 设为默认 formatter，开启保存时格式化与 `source.fixAll.eslint: "explicit"`，并让 `typescript.tsdk` 指向工作区 `node_modules/typescript/lib`（6.0.3）。
- 首次打开时若 VS Code 提示选择 TypeScript 版本，请选择工作区版本（或执行 `TypeScript: Select TypeScript Version` → `Use Workspace Version`），状态栏应显示 `6.0.3`。
- Test Explorer 只使用 `vitest.config.ts` 管理的普通测试，不发现或启动 `vitest.e2e.config.ts` 的 E2E；E2E 只由显式 `pnpm test:e2e` 运行。
- 同一文件坚持单写者：VS Code、PI、DSH 共享文件系统但不提供文件锁、自动合并或未保存 buffer 恢复；一方正在编辑时其他方应避开该文件。
- VS Code 接入是开发体验的一部分，不作为 CI 必需门槛；GUI smoke 结果记录在 gitignored `artifacts/`。

## 隔离与凭据边界

- 所有 hub 状态（`state/hub.sqlite3`、`logs/`、`run/hub.json`）位于 `DSH_PI_EMPLOYEE_HOME` 指定的绝对路径下；测试必须指向临时目录，不读写真实用户 DSH／PI profile。
- 真实宿主测试使用隔离的 `DSH_HOME`／headless profile、隔离 PI agent dir、临时工作目录与脚本化模型（不调用真实模型、网络或真实凭据），运行前清理 credential-like 环境变量。
- 生产路径唯一允许读取的用户策略是 `PiTrustResolver` 对 PI agent dir 中 `settings.json` 的 `defaultProjectTrust` 与 `trust.json` 的只读预检；绝不修改它们、绝不自动传入 approve，也不读写 PI auth。
