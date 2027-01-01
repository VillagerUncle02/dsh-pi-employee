# pnpm workspaces and compiled ESM packages

- **Status**: accepted (2027-01-01)
- **Context**: 单仓多包需要一致的依赖解析与内部包链接；同时各交付物最终运行在 Node 24 或宿主进程中，不能依赖开发期 TS loader。
- **Decision**: 用 pnpm workspaces 管理仓库，在根声明精确的 `packageManager` 版本并提交 lockfile，内部依赖使用 workspace 协议，经 Corepack 统一版本。源码与内部包统一 ESM，由 TypeScript 6.0.3 编译为 Node 24 原生支持的 JavaScript；生产环境不靠 `tsx`、`ts-node` 或宿主 loader 执行自有源码。公共库用 TypeScript project references 与 `tsc -b` 生成 JS 和声明文件；DSH 插件、PI extension 等独立安装入口按宿主实际加载规则生成自包含产物。
- **Consequences**: 不无故维护 CJS/ESM 双格式。具体 bundler 在脚手架阶段依据 DSH 与 PI 加载实测选择；运行时依赖源码路径或未声明的宿主内部模块不可接受。TypeScript 版本见 ADR-0013。
