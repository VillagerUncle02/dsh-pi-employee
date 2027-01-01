# Pin TypeScript 6.0.3 for the first version

- **Status**: accepted (2027-01-01)
- **Context**: TypeScript 7.1.2 是正式稳定版，类型检查与 emit 可用；但其原生 Go 编译器采用新 API，typescript-eslint 8.79.0 的默认 peer 范围仍为 `typescript >=4.8.4 <6.1.0`。TS7.1 的 typed lint 需要同时安装 TS6 并启用 `EXPERIMENTAL_backend: 'tsgo'`，官方仍推荐多数项目使用 TS6。第一版希望减少双编译器与 experimental backend 的维护成本，稳定使用 type-aware lint。
- **Decision**: 第一版固定使用 TypeScript **6.0.3** 作为唯一编译器，启用 strict；根目录用精确版本声明，不跟随 npm 的 `latest` 漂移到 TS7。Node 运行时基线仍为 24.x（ADR-0008）。
- **Consequences**: `tsc -b` 和 typescript-eslint 的默认 typed-lint 路径可直接配合。升级 TS7 前须重新核对 typescript-eslint、测试与类型测试工具及双编译器策略，另作决定。拒绝 TS7 的理由是当前生态集成成本，而不是 TS7 不稳定或缺少类型检查。
