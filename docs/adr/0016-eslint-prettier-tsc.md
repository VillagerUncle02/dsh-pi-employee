# Separate lint, formatting, and typechecking responsibilities

- **Status**: accepted (2027-01-01)
- **Context**: 工程需要及早发现 async、取消、Promise、跨边界对象和误用 `any` 等错误，同时避免格式规则与 lint 冲突。
- **Decision**: 使用 ESLint flat config 加 typescript-eslint 的 type-aware 规则负责代码质量；Prettier 作为唯一格式器；`tsc` 独立负责类型检查。ESLint 不启用与 Prettier 冲突的格式规则；提供独立的 `typecheck`、`lint`、`format:check` 脚本，后续接入提交前与 CI 检查。
- **Consequences**: 该组合依赖 TypeScript 6.0.3 的稳定 compiler API（ADR-0013），不启用 TS7 的 experimental backend。脚本的具体命名细节可在脚手架内固定，但三者不得混成一个不可定位失败原因的命令。
