# Layered Vitest suites from business seams to real hosts

- **Status**: accepted (2027-01-01)
- **Context**: 系统需要验证纯逻辑、跨边界契约、SQLite 与 IPC，以及真实 PI/DSH/ConPTY；所有测试都以同一成本和隔离度运行既慢又不稳定。
- **Decision**: 用 Vitest 作为统一 runner，并按成本分层：unit/contract tests 进程内通过公共 seam 与注入的 clock、id generator、fake adapter 验证行为；integration tests 使用真实 SQLite、临时目录、子进程和本地 IPC；真实 PI 1.12.0、DSH 0.4.1-alpha.1、ConPTY 与原生 attach 组成独立的 `test:e2e` suite。E2E 必须使用隔离 home、临时目录、脚本化模型和明确超时，终端测试默认串行，不依赖真实用户 profile、真实凭据或真实模型调用。
- **Consequences**: 具体测试 seam 在每个 OpenSpec change 写入验收前与用户确认。测试重点是可观察行为，不靠大量 snapshot 或内部 mock；不因使用同一 runner 就把慢 E2E 混进默认快测试。
