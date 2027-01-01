# TypeScript on Node 24 for all production components

- **Status**: accepted (2027-01-01)
- **Context**: 系统横跨 hub、终端 attach 客户端、DSH 插件和 PI bridge extension；后两者运行在 JavaScript/TypeScript 宿主内。原型已用 Node 24 跑通 PTY、虚拟终端、DSH 插件加载与 PI extension，但没有为生产技术栈留下决定。若只把 extension 写成 TypeScript、hub 另用 Rust/Go，会增加跨语言协议、序列化、构建和测试成本。
- **Decision**: 所有正式交付组件统一使用 TypeScript（strict）与 Node 24.x，不使用两套实现语言。原型中的临时 JavaScript 不作为正式语言基线。
- **Consequences**: 协议、错误码和诊断事件可以共享类型定义；运行时阻塞风险用短临界区、流和必要的 worker thread 处理，而不是更换语言。版本固定、package manager、模块格式和构建工具另行决定。
