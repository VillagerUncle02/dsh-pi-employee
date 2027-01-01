# Boundary failures use explicit results; exceptions mean unexpected faults

- **Status**: accepted (2027-01-01)
- **Context**: 系统同时包含预期业务失败（输入无效、不可用、冲突、超时、取消）、任务终态（failed、aborted、interrupted、incomplete）和程序缺陷。把三者都作为异常跨进程传播，会让调用方无法稳定区分“已接受但稍后失败”和“这次调用失败”。
- **Decision**: 对外工具、DSH↔hub IPC 和 hub↔extension 契约使用显式成功／失败结果；失败携带稳定错误码、类别、有界细节和重试属性。异常只保留给意外错误或程序缺陷，并在边界转换为失败结果；不跨进程或工具边界传播原始异常对象与 stack。任务生命周期终态独立于调用结果，调用被接受不等于任务完成。
- **Consequences**: 具体错误码表、类别、重试语义和诊断字段后续决定；边界转换不得把凭据、原始 PTY 内容或无限长度堆栈暴露给模型或对端。
