# NestOS 开发约定

中文交流，英文代码注释，提交遵循 Conventional Commits。使用 pnpm 10.20.0、TypeScript strict 和原生 DOM。先读目标包的 AGENTS.md，按需查[包结构](doc/pkgstructure.md)和[文档导航](doc/README.md)。

- 复用公开端口和读写流程。函数 ≤30 行，圈复杂度 ≤10。核心只提供通用机制，业务规则及副作用核对交给 Tool 或 Flow。见[策略边界](doc/design/application-policy-boundaries.md)。
- 写入、确认、重试和恢复须保留授权、稳定操作 ID 和真实回执。Session 沿用 ULID。浏览器和 WebView 禁用原生 `crypto.randomUUID()`，使用 `@nestos/common` 的 `randomUUID` 或库内兼容工具。
- 关键流程记录操作、阶段、结果、错误码、耗时和关联 ID。日志排除正文、用户消息、完整参数及凭据。
- 临时服务、watcher 和验收驱动使用 `withTemporaryScope` 或 `pnpm temp:run --scope <operation-id> -- <command>`，等待清理回执。
- 启动、读取、订阅、RPC、存储或恢复变更须运行相关 `pnpm test:performance [core|transport|ui]` 并实测。页面可操作耗时 <5 秒、逻辑 API 调用 <30 次，另计 HTTP 请求。

按任务查[开发与验收规则](doc/agent-workflows.md)中的数据访问、UI、身份、LLM、构建部署和验收章节。同步更新文档并运行 `pnpm docs:check`。
