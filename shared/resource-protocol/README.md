# NestOS 资源 MCP 契约

直连和 Cells 都提供 `POST /api/mcp`。客户端只更换地址和接入凭据。两端共享 [HTTP 入口和交付限制](../../apps/node-host/src/http/mcp-gateway.ts)、[JSON-RPC 方法](../../apps/node-host/src/http/mcp-protocol.ts)和[工具目录及参数校验](../../backend/app-core/src/resource-gateway/catalog.ts)。[接入手册](../../doc/design/resource-mcp.md)说明授权和示例。

| 边界 | 契约 |
| --- | --- |
| 协议 | 单条 UTF-8 JSON-RPC 2.0 对象。拒绝重复键。版本为 `2025-11-25`、`2025-06-18`、`2025-03-26`，可用 `MCP-Protocol-Version` 声明。请求类型为 `application/json` |
| 调用 | `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`、`resources/list`、`resources/templates/list`、`resources/read`。通知返回空的 HTTP 202，调用返回 HTTP 200 及原始 JSON-RPC 结果或错误 |
| 限制 | 请求 32768 字节，响应 1048576 字节。无效版本或消息 400，认证缺失 401，拒绝 403，方法 405，过大 413，类型 415，超额 429。授权入口自己的握手失败和隧道不可用属于传输错误 |
| 业务 | 工具错误保留 `isError` 和 `content[].text` 内的 `code`。可定位的策略拒绝另含 `deniedLayer`、`reasonCode`。受理、待确认、待外发与最终业务回执分开处理 |
| 传输 | [驱动](../../libraries/cells-driver/src/mcp-tunnel.ts)与 [Cells 数据帧](../../tools/cells/src/http/nestos_proxy/wire.rs)只传流标识、许可的 HTTP 头和字节。用户、上游登录凭据与工具白名单均不进入信封。隧道协议版本通过 `node.nestosMcpProxy === 1` 探测 |

[共享向量](contract-cases.json)每行是一个方法和参数对象。[同客户端联调](../../apps/node-host/tests/mcp-tls.test.ts)将同一请求送往真实 mTLS 入口和 Rust 代理，对比状态码及完整 JSON。另测并发、撤权、跨入口任务与回执。仓库根目录有前端依赖且 Rust 工具链可用时，在 `tools/cells` 运行以下测试。

```sh
cargo test --locked --test mcp nestos_node_client_parity -- --ignored --nocapture
```

[历史工具投影草案](archive-v1/README.md)仅供回溯。运行时不加载旧信封、远程工具策略或样例。
