# AppBus 详细设计方案

版本：V0.1（架构评审稿） | 适用：NestOS / TypeScript Browser + Node.js

## 1. 目标与约束

AppBus 是嵌入式应用通信 SDK，而不是独立消息中间件、API Gateway 或新的业务服务器。统一查询、命令、事件与流式交互的调用语义，使连接故障不传播至业务生命周期。

设计依据：NestOS《传输层稳定性与 REST 化改造任务文档》（RPC_VERSION=15）及本轮评审。未检查实际仓库，路径、接口及参数为拟定方案，需在实施前验证。

核心不变量：业务请求不依赖 View/bootstrap/clientId；连接断开不取消已接受的后台任务；任何自动重试必须有明确安全语义；数据队列有界；恢复失败可明确报告而非伪造成功；权限不因恢复或降级而放宽。

NestOS 的迁移目标是退役旧 HTTP View RPC。普通读模型和写命令经 AppBus 的 HTTP 资源接口访问，SSE 用于可见视图的状态失效通知和需要持续输出的数据。短时断线后的读请求按预算重试，写命令按原操作 ID 查询回执。

非目标包括自研 TCP/TLS/HTTP、保证所有外部副作用 exactly-once、保证任意网络下零中断、改造现有 LLM Token、Cells /v1/events 与 WeChat 委派协议。第一版暂缓 Kafka/Redis、跨标签页选主和独立微服务。

项目文件通过 `GET /api/v1/bus/project-files` 一次取得节点类型、访问能力及所需正文。二进制和大文件按需读取字节或范围，附件及相对图片使用同一资源下的读取端口，目录按需返回条目投影。文件保存和附件变更使用 AppBus 命令回执。提供 revision 的驱动使用对应正文快照的 revision 条件写入，其他工作台通过账号事件日志得知变更。文本刷新只在用户接受内容后替换保存用的 revision。宿主按用户将操作回执写入私有 SQLite，重启后可查询已确认的回执，无法确认结果的操作使用原操作 ID 核对。

HTTP 工作台通过 AppBus SSE 接收账号内事件日志的失效提示，通过 `GET /api/v1/bus/application-events` 补读有序持久记录。每个工作台独立保存自己的游标，宿主对同一账号的持久日志只登记一次观察。SSE 重连核对日志代际，先补读到建连时捕获的水位，再处理实时事件。超过历史保留范围时触发补读或按领域恢复快照。慢连接的背压和关闭由该连接独立处理。

Kanban 任务详情、决策快照和通用命令已通过 AppBus 资源接口访问。写入复用领域的 `operationId` 与 `expectedRevision`，账号内各端仍通过同一领域事务核对冲突。首屏复用启动接口返回的任务或决策快照，独立的 UI 文档读取与事件基线并行。后续决策筛选、排序和分页经 `POST /api/v1/bus/kanban/decisions/query` 执行只读查询，请求体携带搜索及批量筛选条件。协议 v18 删除旧决策快照 RPC，v19 删除旧任务快照 RPC，v20 删除看板通用 execute RPC；浏览器和远程 CLI 共用 AppBus 命令入口。任务切换和更新经 `GET /api/v1/bus/kanban/:boardId/tasks/:itemId` 读取。移动端隐藏侧栏时只读当前看板，已有独立侧栏的工作台在收到更新后也只重读当前任务及其看板。折叠的历史、评论和关联会话按需读取；仍在使用 View 的看板能力与会话、终端等模块需要按入口分别验收。

浏览器通过 `GET /api/v1/bus/pages/<page>` 读取非会话页面请求的界面偏好、事件基线、看板详情或邮件读模型。首屏读取与后续观察使用同一个 AppBus 实例，只有符合重试策略的只读失败才会在同一请求预算内重试。默认首页和直达邮件首屏只用这个 REST 请求。桌面邮件首页默认取首个可见线程，手机邮件首页只读列表，手机直达线程只读当前线程，返回列表时再取摘要。邮件、房间、通知和助手概览已接入 AppBus 并删除旧注册。通知状态和失效事件在同一事务保存，其他工作台按各自游标补读。默认首页、看板和邮件直接打开时只建立一条 AppBus SSE。看板仍并行准备工作台能力，会话首屏、终端及部分交互操作仍使用旧能力和观察协议。

## 2. 总体架构

```mermaid
flowchart TD
  UI[Web UI / CLI / Agent] --> N[NestOS typed adapter]
  N --> C[AppBus client]
  C --> Q[Query / Command]
  C --> E[Subscription supervisor]
  C --> S[Stream supervisor]
  Q --> H[HTTP adapter]
  E --> SSE[SSE adapter]
  E --> P[Polling adapter]
  S --> TS[Dedicated stream adapter]
  S -. optional .-> WS[WebSocket adapter]
  H --> A[Node-host authentication and routing]
  SSE --> A
  P --> A
  TS --> A
  WS --> A
  A --> R[AppBus server adapters]
  R --> D[Domain services]
  R --> J[Event source interface]
  R --> T[Terminal source interface]
  D --> DB[(Domain and Operation storage)]
  D --> J
  J --> B[(Journal / bounded event history)]
  T --> PTY[PTY session and output buffer]
  LEG[Legacy RPC adapter] --> D
```

| 层 | 职责 | 禁止事项 |
|---|---|---|
| Contract | 类型、运行时 schema、版本、错误码 | 引用 UI 或 Node 专属 API |
| Client | request/command/subscribe/stream | 实现领域业务逻辑 |
| Reliability | retry、supervisor、cursor、背压、诊断 | 假定所有写操作可重放 |
| Transport | HTTP/SSE/Polling/可选 WS | 决定业务授权或业务事务 |
| Server | 路由、连接管理、事件/流适配 | 保存具体领域状态 |
| NestOS integration | 权限、任务、持久化、快照、PTY | 将业务绑定于某条连接 |

默认 HTTP 查询/命令 + SSE 失效通知 + 轮询降级 + 独立终端 SSE/HTTP。WebSocket 是可选双向流适配器，不是 V0.1 前置条件。即使协议独立，HTTP/2 连接、CPU、带宽仍可能共享，需压力测试验证隔离。

## 3. 包结构与依赖

```text
libraries/appbus/
  src/core/{contracts,errors,context,policy}.ts
  src/client/{client,request,command,subscription,stream}.ts
  src/reliability/{retry,supervisor,cursor,recovery,flow-control}.ts
  src/transports/{http,sse,polling,websocket}.ts
  src/server/{router,event-stream,stream-router,ports}.ts
  src/diagnostics/{logger,metrics,tracing}.ts
  tests/{unit,contract,integration,chaos}/
  package.json
```

拟用 package exports `appbus/core`, `appbus/client`, `appbus/server`，Browser bundle 禁止导入 Node 模块。依赖方向：NestOS app-contracts 定义业务类型；app-transport 依赖 AppBus 并映射业务契约；node-host 注册服务适配；app-core 实现持久化和业务授权。AppBus 不反向依赖 NestOS。优先复用现有 app-transport 的可靠代码。包名可用性尚未核验，内部 workspace 先用 appbus。

## 4. 公共 API（拟定）

```ts
type Cursor = string; // opaque, only server interprets ordering
interface CallOptions { signal?: AbortSignal; deadlineMs?: number; }
interface CommandOptions extends CallOptions { operationId: string; }
interface Operation<T> {
  operationId: string;
  status: 'accepted'|'running'|'succeeded'|'failed'|'unknown';
  result?: T; error?: BusError; taskId?: string;
}
interface Subscription { close(): void; }
interface AppStream<In, Out> {
  readonly output: AsyncIterable<Out>;
  send(input: In): Promise<void>; // acceptance semantics, not execution proof
  close(): Promise<void>; // detach only
}
interface AppBus<C extends Contract> {
  request<K extends QueryKey<C>>(key: K, input: Input<C,K>, opt?: CallOptions): Promise<Output<C,K>>;
  command<K extends CommandKey<C>>(key: K, input: Input<C,K>, opt: CommandOptions): Promise<Operation<Output<C,K>>>;
  subscribe<K extends TopicKey<C>>(topic: K, handler: EventHandler<C,K>, opt?: SubscribeOptions): Subscription;
  stream<K extends StreamKey<C>>(key: K, opt: StreamOptions): AppStream<StreamInput<C,K>, StreamOutput<C,K>>;
}
```

上述 Contract、类型推导和 schema 由实现阶段定义；这是接口草案，不是可直接编译的完整 SDK。服务端注册每个方法的 kind、schema、授权策略、幂等级别、大小限制、超时、恢复能力。禁止根据任意字符串反射调用内部函数。订阅 handler 完成后才推进已应用 cursor；handler 失败局部恢复，不终止其他订阅。close() 仅关闭观察连接，取消业务任务使用明确 command。

## 5. Wire Protocol 与错误语义

| 用途 | 拟定 HTTP 接口 | 说明 |
|---|---|---|
| 能力协商 | GET /api/v1/bus/capabilities | 独立于 View；返回协议版本及支持能力 |
| 查询 | GET 资源路由或 POST /api/v1/bus/query/:method | POST 查询仅在契约声明无副作用时可重试 |
| 命令 | POST /api/v1/bus/command/:method | Idempotency-Key 必填；业务 Adapter 可映射 REST |
| 操作查询 | GET /api/v1/operations/:id | 对象级鉴权 |
| 事件 | GET /api/v1/bus/events?after=... | SSE，授权范围由服务端决定 |
| 补偿 | GET /api/v1/bus/event-batch?after=...&waitMs=... | 同一 cursor 语义；wait=0 普通轮询 |
| 快照 | 领域 GET /api/v1/... | 返回 revision 与一致性边界 |
| 终端 | GET /api/v1/terminals/:id/stream?after=... | 独立 SSE，字节偏移 |
| 终端补偿 | GET /api/v1/terminals/:id/output?cursor=... | 有界分页 |
| 终端输入 | POST /api/v1/terminals/:id/input | 默认禁止自动重放 |

路由名称为拟定逻辑映射，避免新增一套重复领域 API；旧 RPC 与新 Adapter 必须调用同一服务。HTTP Header：x-request-id、traceparent（可选）、x-nestos-user、Idempotency-Key；身份来自认证上下文而非用户提供的 Header。版本独立于 RPC_VERSION=15；协议主版本不兼容明确失败，未知可选字段允许忽略，未知必需事件触发协商或恢复。

```json
{"error":{"code":"OPERATION_IN_PROGRESS","message":"Operation pending","retryable":true,"outcome":"unknown","requestId":"req-1","operationId":"op-1"}}
```

| 类别 | 行为 |
|---|---|
| AUTH_REQUIRED / FORBIDDEN | 停止自动重试，重新认证或报告拒绝 |
| INVALID_ARGUMENT / VERSION_UNSUPPORTED | 不重试 |
| CONFLICT / IDEMPOTENCY_MISMATCH | 不盲重试；刷新版本或拒绝 |
| OPERATION_IN_PROGRESS | 查询同一 operation，不生成新 ID |
| RATE_LIMITED / UNAVAILABLE | 仅安全操作按 Retry-After 和预算重试 |
| DEADLINE_EXCEEDED / CONNECTION_LOST | 读可重试；写结果可能 unknown |
| CURSOR_EXPIRED / EPOCH_CHANGED | 执行快照恢复 |

## 6. HTTP 重试与 Operation

查询与命令分开。建议单请求默认 deadline 10s（长任务返回 202，不等待执行结束），最多 3 次额外尝试，200/600/1500ms 带随机抖动，总 deadline 覆盖所有尝试；尊重 Retry-After，若超出预算则返回。主动取消停止本地等待，不等于服务端撤销。对 502/503/504/429 和明确网络错误按契约判断重试；禁止对普通 409、认证错误、schema 错误重试。

幂等由应用提供 durable OperationStore 接口，AppBus 只负责传递标识与策略。唯一约束至少覆盖主体/租户、规范化操作类型、operationId；requestHash 覆盖规范化参数及资源范围；同 ID 不同 hash 返回 409。RPC 与 REST 的同一业务命令需共享规范操作类型与 ID，而不是按 URL 分割。

```mermaid
stateDiagram-v2
  [*] --> Accepted
  Accepted --> Running
  Running --> Succeeded
  Running --> Failed
  Running --> Unknown: external result uncertain
  Unknown --> Succeeded: reconciliation
  Unknown --> Failed: confirmed not completed
```

数据库事务内创建 operation 和业务记录（或 outbox）；外部执行使用下游幂等键或查询对账。进程崩溃后扫描未终结 operation，禁止盲目重新执行未知外部操作。并发同键返回同一 operation 或 202 pending；完成后返回已保存结果或引用。客户端响应丢失时查询 operation；404 不证明旧执行从未发生（可能尚未可见或已过保留期）。关键操作建议保留至少 24h，实际期限按业务重试窗口及审计要求确定；未完成记录不得按普通 TTL 删除。内存 LRU 仅作加速。若持久化未就绪，禁用对应命令自动重试。

## 7. Event Hub 与恢复协议

事件分级：失效通知可按资源合并；可恢复状态变化依赖快照；必须观察每次转换的事件依赖持久化记录；telemetry 可采样；PTY/LLM 数据不进入共享业务队列。审批请求持久化并可独立查询，不能仅依赖 SSE callback。数据库变更与可靠事件应同事务写 outbox；纯失效通知允许 best-effort，但必须有版本核对或周期性补偿。

```json
{"v":1,"eventId":"ev-42","streamEpoch":"e1","cursor":"42","type":"rooms.changed","scope":"project:p1","resourceId":"r1","revision":"103","payload":{}}
```

Cursor 是服务端不透明位置，不等于业务 revision；epoch 代表日志代际；按授权订阅范围判断缺口，不假定全局序号连续（过滤可产生正常跳号）。SSE `id` 使用可恢复 token；用 fetch streaming 适配器可携带现有身份 header 并控制重连，需实现 UTF-8 分段、CRLF、空行、多行 data、注释心跳、id/retry 解析。原生 EventSource 无任意请求头支持，不能直接代替现有鉴权路径。

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Event source
  participant D as Snapshot service
  C->>S: Subscribe after cursor
  S-->>C: resync required
  C->>D: snapshot(scope)
  S-->>C: Buffer later events (bounded)
  D-->>C: data + revision + epoch + snapshotCursor
  C->>C: Apply snapshot, preserve drafts
  C->>S: Replay after snapshotCursor if needed
  S-->>C: Catch-up then live
```

实现要求：快照与 cursor 具有一致切面（同事务或明确的版本栅栏）；订阅 replay 到 live 的切换原子或采用重复投递+去重；按 scope 串行应用；旧请求响应不能覆盖更新状态。客户端以已应用 cursor 恢复，不以已收到 cursor 恢复；失效事件需等相应刷新成功或显式记录待刷新状态。缓冲再次溢出则重新同步，并限制循环次数、进入降级。若某类事件不能由快照恢复，必须从持久记录补偿，不能清空即认为成功。

背压：每消费者独立有界队列，初始 256 条/1MiB；可合并通知先合并。服务端 write(false) 等待 drain（Node HTTP），不得持续写入；无法发送 resync 时关闭该流，重连时报告需恢复。慢消费者不得阻塞生产者或其他订阅。控制帧也受底层背压约束。

## 8. 连接状态机与弱网策略

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Connecting
  Connecting --> CatchingUp
  CatchingUp --> Live
  Live --> Degraded: loss or heartbeat timeout
  CatchingUp --> Degraded: recovery failed
  Connecting --> Degraded: connection failed
  Degraded --> Backoff
  Backoff --> Connecting
  Degraded --> Polling: sustained stream failure
  Polling --> Connecting: stable probe
  Connecting --> AuthRequired: authentication failed
  AuthRequired --> Connecting: credentials restored
  Live --> Closed: explicit close
  Polling --> Closed: explicit close
```

每通道独立 supervisor；实际实现所有非终止状态均可 close，close 取消计时器和 in-flight 请求。重连 single-flight，连接 generation 防止旧回调覆盖新状态；HTTP API 可用性独立于 SSE/WS。建议心跳 15s，失活阈值 60s，代理空闲超时至少 90s（按部署实测）；Equal Jitter: cap=min(1000*2^attempt,15000), delay=cap/2+random()*cap/2；稳定运行 30s 后再重置退避。浏览器 focus/online 触发去抖探测，不把 navigator.onLine 当作真实可达性证据。休眠恢复重新判断时钟与同步状态。

降级策略（初始参数）：连续 3 次连接失败或 60s 内多次断流，且短 HTTP 探测成功，进入轮询；冷却 60s 后探测 SSE，连续健康 30s 才恢复。完全离线暂停周期性请求并保留本地状态；恢复后只补偿安全操作。切换协议时先冻结旧消费者，使用最后已应用 cursor 启动新消费者，generation 丢弃旧回调。轮询默认可见时 10s，隐藏时暂停非关键轮询，focus 后立即补偿；仅活跃 scope，合并 in-flight。Long Polling 后续支持 wait<=25s，服务端限制并发等待。不要将每次 WS 断开误判为协议不可用。

## 9. Terminal 与 WebSocket 决策

第一版独立 SSE 输出 + HTTP input/resize + HTTP output 补偿；PTY session 与 stream 生命周期分离，关闭标签页不自动 kill PTY（由业务 TTL/配额策略控制）。高频双向需求经性能验证后增加 WS adapter；WS 并非天然不适合弱网，但无内建业务 resume，频繁断线时需要同一恢复协议。WS 与 SSE 都不能克服完全离线。不要自动将所有流绑定到单个 socket。

输出帧：`{terminalId,generation,offset,nextOffset,encoding:'base64',data}`；offset 为字节位置字符串，客户端按实际已消费位置确认；使用流式解码，处理 ANSI/UTF-8 边界。初始 ring buffer 4MiB/terminal、全局 128MiB、chunk 4–32KiB、合并 10–30ms、每订阅待发送 256KiB；按实测调整。ring buffer 过期返回 gap/reset，若无真实终端屏幕快照则明确显示输出缺失，不能假装还原屏幕。generation 变化意味着 PTY 重建，不自动接续旧输入。

输入默认不自动重放、断线暂停输入并明确提示；HTTP 接受或 WS ACK 仅表示接收，不代表命令执行成功。resize 可采用最新值覆盖。多客户端输入权限由 NestOS 控制。WS 后续握手验证 Origin/身份/资源权限，使用同一 sessionId/generation/cursor；浏览器 WS 不能任意设置鉴权 header，采用已有可信认证或短期一次性绑定票据（不得泄漏至日志）；限制帧大小、发送队列和 bufferedAmount，服务端 ping/pong、应用级活性检查。协议切换仅输出恢复，未确认输入不自动转发。

## 10. 安全、资源与可观测性

复用 mTLS + 同源校验 + x-nestos-user 匹配；TLS passthrough 与 termination 分别配置。终止代理必须剥离伪造身份 Header 并注入可信身份，后端限制直连。每次读写/订阅/恢复均校验资源权限，长期流需支持撤权关闭或定期重新验证。禁止 cursor/token 泄漏其他用户信息；限制消息体、每用户连接数、订阅数、队列、请求并发；明确 429 与 Retry-After。命令接口防 CSRF，运行时校验输入输出 schema。日志脱敏，不记录凭据、提示词、终端正文或原始敏感响应。

结构化日志字段：requestId、traceId、operationId、taskId、streamId、connectionGeneration、transport、scope、reason、duration、outcome。高基数 ID 仅日志/trace，不做 metrics label。

指标：bus_request_duration_seconds、bus_retry_total、bus_connections_active、bus_reconnect_total、bus_resync_total、bus_queue_bytes、bus_event_lag_seconds、bus_operation_unknown_total、bus_idempotency_conflict_total、bus_terminal_gap_total、bus_fallback_total、view_fatal_abort_total。记录低基数 transport/reason/module 标签。

## 11. NestOS 迁移与兼容

1. 现网基线：检查 view-api、view-client、view-notifications、event-feed、PTY 路径；定位 TLS 错误，不假定超时配置是根因。
2. 先消除回调超时关闭主流、重复投递及全局 fatal 传播；分类回调，不能直接移除需要结果的调用。
3. 建 AppBus HTTP/SSE/恢复基础，用 Rooms 查询+事件+安全写操作闭环验证；保留旧 RPC，按模块 flag 切换；同一操作在一次执行中固定路由，不因回滚自动改 ID 或双写。
4. 独立 PTY 输出/输入；主视图不再因终端重连创建 clientId；保留现有工作台直接订阅直到替代刷新路径通过验证（SessionWorkbench.ts:642-651 是原文定位，需重新核对）。
5. 迁移 Kanban/Dream、DigitalTwin/Superadmin、Settings/Mail 等；先查询，后持久化命令；对权限及审批专项测试。
6. 稳定两个迭代后评估旧 RPC 清理；WS、跨标签页复用和更复杂动态路由按实际收益决定。

## 12. 验收标准与决策记录

以下是拟定 SLO，需基线测量后冻结：1000 次弱网业务操作（500ms±300ms、5% packet loss）在约定 15s 窗口内成功或已确认接受 ≥99.5%，未知结果单独统计；重复执行 0（限已支持持久化幂等操作）；SSE 黑洞 2min 时 REST 无级联失败；网络恢复后状态同步 P95≤5s（首选流可用且不在冷却期的测试条件）；正常事件延迟 P95≤500ms；100MB PTY 洪峰时主 API P95 增幅≤20%；72h soak 无持续资源增长；越权访问、快照回退、草稿丢失均为 0。测试报告必须包含并发数、环境、样本、资源限制、失败分类和基线；不得把未知当成功。

决策待确认：实际数据库与事务能力、已有事件日志是否可复用、权限主体/租户模型、浏览器最低版本、HTTP/1.1 vs HTTP/2 部署、终端并发容量、任务恢复语义、库是否外部发布。当前设计选择单进程嵌入式 SDK、先 HTTP/SSE、WS 延后，均为建议而非现有实现事实。
