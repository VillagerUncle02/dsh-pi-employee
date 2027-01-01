# Stable error taxonomy and conservative retry advice

- **Status**: accepted (2027-01-01)
- **Context**: ADR-0012 已决定预期失败以显式结果跨边界传递；需要统一机器码、类别和重试含义，避免调用方解析自由文本或把未知结果盲目重放。
- **Decision**: 稳定错误码使用大写下划线形式（如 `SKILL_NOT_FOUND`、`THREAD_BOUND`、`HUB_UNAVAILABLE`）；初版类别为 `invalid_input`、`not_found`、`conflict`、`permission_denied`、`unavailable`、`timeout`、`cancelled`、`protocol_error`、`internal`。每个失败结果是明确类型，例如读取失败、调用被拒绝或任务运行中失败，不能靠自由文本分类。`retryable` 只是给调用方的建议且默认 `false`，仅当错误确属瞬时连接／资源问题且操作可安全重复时才可为 `true`。任何组件都不自动重试有副作用的调用；请求可能已被对方接受的“结果未知”必须视为不可盲目重试。
- **Consequences**: 完整错误码表随后续接口与 change 定义并保持向后兼容；线程生命周期状态（failed、aborted、interrupted、incomplete）仍使用领域词汇，不混入错误类别。
