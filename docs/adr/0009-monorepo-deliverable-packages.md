# Single monorepo with independently deliverable packages

- **Status**: accepted (2027-01-01)
- **Context**: 共享 contracts、hub、attach CLI、DSH 插件和 PI bridge extension 面向不同宿主，安装与运行方式不同；但其协议和契约测试必须一起演进。
- **Decision**: 采用单仓多包；包边界按可独立构建或交付的组件划分，至少区分共享 contracts、hub、attach CLI、DSH 插件和 PI extension，不按每个内部小模块过度拆包。具体包名、目录、发布与版本策略后续确定。
- **Consequences**: 协议变更和跨组件测试可在同一变更中完成；各交付物仍需有清晰的构建入口和独立产物，不能因为同仓就让运行时互相依赖源码路径。
