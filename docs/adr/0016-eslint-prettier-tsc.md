# Separate lint, formatting, typechecking, and editor integration responsibilities

- **Status**: accepted (2027-01-01)
- **Context**: 工程需要及早发现 async、取消、Promise、跨边界对象和误用 `any` 等错误，同时避免格式规则与 lint 冲突。
- **Decision**: 使用 ESLint flat config 加 typescript-eslint 的 type-aware 规则负责代码质量；Prettier 作为唯一格式器；`tsc` 独立负责类型检查。ESLint 不启用与 Prettier 冲突的格式规则；提供独立的 `typecheck`、`lint`、`format`、`format:check` 脚本，后续接入提交前与 CI 检查。
- **Editor integration (2027-01-01)**: VS Code 是同一仓库工具链的标准消费者，不开发专属 extension，也不让质量闸门依赖编辑器进程。ESLint、Prettier、TypeScript 与 Vitest 的可执行文件和规则来自项目本地 devDependencies 与仓库配置；提交 `.vscode/extensions.json` 推荐 `dbaeumer.vscode-eslint`、`esbenp.prettier-vscode`、`vitest.explorer`，并用 `.vscode/settings.json` 让 VS Code 读取工作区 TypeScript 6.0.3、设 Prettier 为默认 formatter、在显式保存时格式化并应用 ESLint 安全自动修复（`source.fixAll.eslint: "explicit"`）。类型诊断来自工作区 TypeScript 语言服务；Test Explorer 运行默认 Vitest 配置管理的普通测试套件，真实宿主 E2E 仍由显式 `pnpm test:e2e` 执行，不进入默认发现或 watch。Prettier 的 `format`／`format:check` 与保存时格式化只覆盖代码和手写工程配置，不覆盖 `docs/` 与 `openspec/` 文档。同一文件坚持单写者；这些设置不提供文件锁、自动合并或未保存 buffer 恢复，也不在 agent／CI 中要求安装 VS Code。
- **Consequences**: 该组合依赖 TypeScript 6.0.3 的稳定 compiler API（ADR-0013），不启用 TS7 的 experimental backend。脚本的具体命名细节可在脚手架内固定，但三者不得混成一个不可定位失败原因的命令。编辑器只消费相同的本地配置与脚本，所以人工编辑、agent 和 CI 遵循同一套规则；扩展推荐只是安装提示，VS Code 手工 smoke 不是 CI 的必需门槛。
