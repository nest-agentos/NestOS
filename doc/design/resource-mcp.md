# 总管会话的 MCP 资源访问

本文说明当前工作区已实现的接口。直连和 Cells 透明代理共用 NestOS 授权、协议、任务和回执。代理默认关闭。部署条件与尚待实测的项目见[实施任务计划](cells-resource-mcp-tasks.md)。

总管会话可以把部分资源授权给外部 MCP 客户端。宿主认证账号、检查权限、记录操作和回执。应用层将资源映射为逻辑路径，沿用各模块的读取和写入流程。[邮件工具](../../tools/mail-tools/README.md)继续负责邮件筛选、版本校验、Gmail 调用及送达核对。外部接口没有任意路径写入、命令执行、自动批准或读取令牌的能力。

## 启用和撤销

1. 按[离线预检与迁移](../http-app.md#mtls-多用户与可迁移-home)完成登记，使用显式多用户模式的 httpd，通过已登记的用户证书登录。普通账号默认关闭 `mcp.use`。管理员在「设置 → 账户与模块权限」授予 MCP 和总管查看权限。分析以及提交归档、恢复或删除提议还需要总管操作权限。原有工具白名单、模型预算、Google 连接和各模块权限仍然生效。
2. 在自己未归档的总管会话中打开「更多 → MCP 客户端授权」。填入客户端名称，选择有效期和最小范围。客户端名称仅供辨认，不能据此指定用户。只分析邮件时选邮件列表、邮件正文、并发分析。按需另选归档与恢复或删除提议。已有令牌不会自动获得新增范围，需要重新签发。
3. 令牌只在签发时返回，界面 60 秒后清空。将令牌提供给[可信本地代理](../../tools/mcp-stdio/README.md)，由代理固定目标地址并保管证书。**登录私钥可以访问工作台，严禁交给外部 Agent。** 代理和不受信任的客户端应使用不同操作系统身份或同等隔离。若客户端可以读取代理配置或私钥，令牌的范围无法限制其直接登录。
4. 在同一面板查看本人授权、撤销授权和查看近期审计。撤销后在途调用将停止接纳新工作，响应交付前再次核验。撤销无法追回已交付内容，已发出的远端修改须按回执核对。过期或已撤销的授权不能用另一份令牌接管。本人仍可在工作台查看原确认记录。

授权管理使用同源 JSON `POST /api/mcp/grants`，支持 `list`、`issue`、`revoke`、`bindProxy` 和 `release`，拒绝携带 Bearer 的管理请求。宿主仅在多用户证书入口开放 MCP。授权记录保存令牌 SHA-256 摘要、用户、登录证书指纹及撤销版本、客户端标识、会话、分支、权限版本和有效期。签发时长 60 秒到 24 小时，最长不超过证书剩余寿命。每用户至多 64 条未过期记录，包含已撤销的记录。文件访问还绑定会话挂载版本。账号失效、证书撤销和权限版本变化会使原授权失效。

### 外发与配对

- 旧版没有策略版本的授权需要重新签发。默认 `disclosure=metadata`，只向外部返回许可的标识、计数、状态和逻辑引用，过滤邮件标题、发件人、正文、文件名和子会话摘要等内容。下表列出业务能力上限，外发按授权另行裁剪。`mail.read` 允许在授权范围内为分析取材，默认外部客户端仍无法直接读取正文。
- 在[本地代理](../../tools/mcp-stdio/README.md)生成实例密钥，工作台填入 `instanceKey` 后签发。仅配对实例可选择高敏授权 `disclosure=sensitive`，最长 900 秒。宿主按请求签发一次性随机挑战，由代理签署实际请求字节。撤销、换钥或到期后需重新签发。
- 高敏授权调用邮件或文件 `fs_read`、`fs_read_many`、`session_results` 仍需逐次确认。收到 `pending_disclosure` 后在授权面板刷新并核对客户端、目标和字节数，批准后原样重读。凭据最多有效 120 秒。宿主只保留待批摘要和目标信息，重读结果不同会生成新申请。重启后需要重新申请。已批准的返回值仍受 1 MiB 上限约束。
- 管理 API 的 `issue` 可传 `parentId` 派生一层子授权。沿用登录用户、证书、会话和分支，不能扩展范围、外发级别或期限。父子共用限额，撤销父授权会中止子授权。每用户和每个授权族均限 12 个在途请求，每个 60 秒窗口限 600 次、16 MiB 响应。窗口驻留单个宿主进程。

### 受管 Cells 绑定

1. 为已登记的受管项目分配独享节点主体，启用 Cells 的项目和 MCP 插件。确认远程连接使用 HTTPS，证书被 NestOS 信任。仅回环测试支持明文 HTTP。共享、匿名或脱离宿主的项目不能绑定。
2. 由宿主服务账号运行 `node tools/mcp-stdio/tunnel-key.mjs <宿主根目录绝对路径> <serverId> <principalId>`。先确认 `_meta/user-permissions` 已存在、属于该账号且权限为 `0700`。命令仅打印 SHA-256 摘要，独占创建权限为 `0600` 的本地密钥。每对节点和主体分别生成。在 Cells TOML 的 `[plugin_options.mcp.nestos_proxy_hosts]` 表内增加 `alice = "此处替换为摘要"`，用实际节点主体替换 `alice`。密钥明文留在宿主，升级 WebSocket 时通过受保护的连接验证。
3. 重载节点配置后核对 `node.nestosMcpProxy === 1`。在授权面板选一份未配对的元数据授权，填写受管项目 ID。给原生会话注入时同时指定已获准的 `nativeProfileId` 和 `nativeSessionId`。工作台发送 `bindProxy`，携带 `grantId`、`projectId`、唯一 UUID `operationId` 和上述可选字段。宿主复核绑定，验证项目修订和节点身份，向 `/v1/nestos/mcp/tunnel` 建立反向 WebSocket。
4. 标准客户端使用返回的 `endpoint` 和一次展示的代理令牌。两端都向 `/api/mcp` 发送相同请求。代理令牌不能登录工作台，也不能访问 NestOS 直连入口。原有 `/v1/channel/mcp` 独立运行，看板的自动批准不能传递给这个代理。
5. 每份授权一个活动隧道，多条请求流并发。宿主每 10 秒检查心跳，30 秒未收到对端心跳关闭。断连或宿主重启后需要在授权面板重新绑定。按原任务 ID 查状态，避免重复提交。停用时先撤销授权和核对回执，再移除节点摘要配置。首次切换认证版本的回退限制见[部署手册](../http-app.md)。

## 请求和范围

可信代理或受控程序向 `https://<host>/api/mcp` 发送 JSON-RPC POST，使用签发时的证书、`Authorization: Bearer <token>` 和 `Content-Type: application/json`。先发送 `initialize`，再发送 `notifications/initialized`。支持版本 `2025-11-25`、`2025-06-18` 和 `2025-03-26`。后续请求可带协商的 `MCP-Protocol-Version`。请求返回 JSON，通知返回 202。当前为私有认证的无状态 HTTP 入口，未提供 OAuth 授权服务器、GET 事件流或公网服务发现。单次请求最多 32 KiB，响应最多 1 MiB，调用信号在 10 分钟后过期。

`tools/list` 返回当前可见工具和参数，`resources/list` 返回逻辑根。

`resources/templates/list` 只列出当前授权允许的可读路径模板，如 `nestos:///sessions/{id}/metadata.json`。展开模板后仍按实际会话、路径与披露级别校验。目录只包含有限的根、模板与工具，业务列表通过工具的 offset 和 limit 翻页。用 `tools/call` 调用 `fs_list`、`fs_stat`、`fs_query` 或 `fs_read`。`resources/read` 使用同一权限检查，例如 `nestos:///sessions`。请求中不能附加用户 ID 或替换当前会话。路径拒绝上级目录、空段、反斜线和百分号编码。

| 范围 | 外部可见内容 |
| --- | --- |
| `session.read` | `/sessions/<id>/metadata.json` 和 `status.json`，仅授权总管会话，不含对话正文 |
| `session.catalog.read` | `/sessions` 列出本人总管会话的标题、更新时间和归档状态，排除分析子会话。不提供其他会话的运行状态或对话正文 |
| `mail.list` | `/mail` 下当前用户的本地归档和可用 Google 连接，查询结果为固定集合，支持 `collection_filter` 和 `collection_diff` |
| `mail.read` | `fs_read_many` 每次至多预读 4 封，`fs_read` 按 `/mail/collections/<id>/<index>/body` 和游标读取正文 |
| `files.read` | `/files/attachments` 和授权挂载下的文本，单文件最多 64 KiB，隐藏路径、符号链接和受保护文件受限。可用 `collection_create` 固定一页文件路径和版本 |
| `calendar.read` | `/calendar` 下本地归档事件的标题与时间，省略描述、参会人和会议链接 |
| `kanban.read`、`swarm.read` | `/kanban` 和 `/swarms` 的看板与会话所在项目的房间摘要，沿用可见性限制 |
| `analysis.run` | 对已授权正文或文件运行 `session_batch`，子会话仅接收其分组材料，不启用工具 |
| `mail.archive.propose` | 提议归档邮件或移回收件箱，依赖 `mail.list` |
| `session.archive.propose` | 提议归档或恢复另一条本人总管会话，依赖 `session.catalog.read` |
| `swarm.archive.propose` | 提议归档或恢复当前项目的独立讨论室，依赖 `swarm.read` 和蜂群模块权限 |
| `mail.trash.propose`、`mail.delete.propose` | 分别提出 Gmail 移入回收站、本地归档永久删除。两者不可互换，均需用户在工作台确认 |

## 查询归档和恢复

用 `view` 选择 `active`、`archived` 或 `all`。会话和蜂群支持 `fs_list`、`fs_query`，默认仅列出未归档项。邮件用 `fs_query`，必须带稳定 `operationId`，默认沿用全部邮件查询，`active` 指收件箱。`fs_list /mail` 仅列出来源。对已固定的邮件集合再次读取会返回原结果，查看变更后状态请重新查询并换用新操作 ID。

| 操作目标 | `fs_archive` 和 `fs_restore` 的 `path` | 用户确认的范围 |
| --- | --- | --- |
| 本地邮件 | `/mail/collections/<collectionId>` | 最多 50 封，按完整邮件串执行。选中部分邮件串时返回 `MAIL_THREAD_INCOMPLETE`，新回复导致版本变化时停止处理对应邮件串 |
| Gmail | 同上，查询时指定 `connection` | 使用当前账号可写的 `google-mail` 连接，按封移除或添加 `INBOX` 标签，排除草稿、已发、垃圾邮件和回收站。恢复不会从回收站取回邮件 |
| 总管会话 | `/sessions/<id>` | 每次一条，拒绝授权所在会话、有子会话的目标和正在删除的会话，避免超出用户选择的范围 |
| 蜂群 | `/swarms/<id>.json` | 每次一个可归档、可写的独立讨论室，包含所有分支。归档后三个月到期清理，清理前可恢复。列表返回归档时间和到期时间 |

以下各行是独立的 `tools/call` 参数。示例先查看已归档会话，再对其中一条提出恢复。替换实际 ID 后调用，等待用户在总管工作台核对客户端、动作、目标及影响。

```jsonl
{"name":"fs_list","arguments":{"path":"/sessions","view":"archived"}}
{"name":"fs_restore","arguments":{"path":"/sessions/<id>","operationId":"restore-session-01"}}
{"name":"operation_status","arguments":{"sourceOperationId":"restore-session-01"}}
{"name":"operation_receipt","arguments":{"requestId":"<requestId>"}}
```

以下是另外三个独立示例。邮件提议使用已核对过的固定集合，蜂群提议使用列表中的精确路径。

```jsonl
{"name":"fs_query","arguments":{"path":"/mail","view":"archived","limit":50,"operationId":"find-archived-01"}}
{"name":"fs_archive","arguments":{"path":"/mail/collections/<activeCollectionId>","operationId":"archive-mail-01"}}
{"name":"fs_archive","arguments":{"path":"/swarms/<id>.json","operationId":"archive-swarm-01"}}
```

提议返回 `pending_confirmation` 时尚未执行。回执中 `archived` 表示请求的目标状态，实际结果以 `status` 和逐项回执为准。断线后用原 `sourceOperationId` 查询或原样重试提议。改换目标或操作方向需要新操作 ID 和新确认。用户拒绝、授权撤销和资源冲突都会阻止相应写入。遇到 `unknown` 请核对实际状态，避免重新发送修改。三个归档范围均不授予删除权限。

## 分析邮件和删除

下列每行是一条独立的 `tools/call` 的 `params`。先通过 `fs_list` 选择可用 Gmail 连接，按实际结果替换连接、集合与确认标识。读取本地归档时省略 `connection`。

```jsonl
{"name":"fs_list","arguments":{"path":"/mail"}}
{"name":"fs_query","arguments":{"path":"/mail","connection":"my-google","limit":50,"operationId":"select-01"}}
{"name":"session_batch","arguments":{"collectionId":"<collectionId>","operationId":"analyze-01","batchSize":10,"maxConcurrency":5,"mode":"full","prompt":"按序归纳要点、待办及截止日期，注明截断和未读部分"}}
{"name":"operation_status","arguments":{"sourceOperationId":"analyze-01"}}
{"name":"session_results","arguments":{"sourceOperationId":"analyze-01"}}
```

`session_batch` 在计划和查询索引落盘后返回 `status=accepted`、`operationId`、`batchId`、`total` 和 `groups`。原始 HTTP 连接断开不会取消已受理的任务。可按原 `sourceOperationId` 查询或调用 `operation_cancel`。也可使用 `batchId`。每个用户运行时同时接纳一个外部分析批次，最多 50 项、10 组、5 个并发子会话。文件每项取前 12000 个字符，邮件按正文预算分段。总管应核对覆盖数、截断、失败与未知项，再合并各组摘要。收到不完整结果时不能声称已读完全部内容。

操作 ID 在用户、授权、会话和分支内稳定。同一操作 ID 改参数会被拒绝。响应丢失后先查状态，同一任务运行中原样重提会取回受理回执，另一批任务需等待。宿主重启后在原授权仍有效时，可按原参数和操作 ID 重连原任务。用新操作 ID 加 `retryOf` 只重试已知失败组，保留已完成和结果未知的分组。取消后不再派发新组，已交给模型且结果无法核实的项标为未知。

只有在用户要求删除时才对原集合发起提议。单纯请求总结到此结束。

```jsonl
{"name":"fs_delete","arguments":{"collectionId":"<collectionId>","action":"gmail_trash","operationId":"trash-01"}}
{"name":"operation_receipt","arguments":{"requestId":"<requestId>"}}
```

收到 `pending_confirmation` 后，提示用户在返回的工作台链接中核对客户端、邮箱、动作和具体目标。`nestos approve <confirmationCode> --connect <HTTPS地址> --client-cert <用户证书> --client-key <用户私钥文件> --ca-cert <服务CA>` 使用个人证书定位待确认单，当前只提供 Web 入口，批准必须由用户在工作台独立完成。审批码本身没有执行权限。确认服务校验摘要、用户、会话、授权及消息版本，实际写入前复核权限。查询回执返回逐项状态和错误码。若提议响应丢失，使用 `operation_status` 传入 `sourceOperationId` 查询原删除提议，也可以原样重复 `fs_delete` 找回回执。网络中断、超时或回执未知时不得盲目重复删除。

## 审计和数据保留

主机按授权、请求、调用和子会话委派记录 `mcp.grant`、`mcp.request`、`mcp.operation`、`mcp.delegation`，另有代理生命周期 `mcp.binding` 和一次性外发审批 `mcp.disclosure`。操作日志可通过授权 ID、操作 ID、会话 ID、批次、子会话和确认 ID 关联。授权和工具准入、受托写入派发前必须成功记录审计。审计不保存邮件正文、模型输入、完整工具参数、密钥或令牌。授权文件为宿主私有文件，审计沿用轮转日志，未实现外部不可篡改归档。

会话存储与审计分开。集合保存筛选条件、邮件头或文件版本，子会话会将分析材料交给用户配置的模型并按会话机制保存历史。撤销授权不会删除会话历史。接入敏感数据前应确认模型接收范围与保留策略。

## 验收记录

### 异步受理与并发对照

2026-12-15，在基于 `26e25c01` 的工作区用 Node 26.12.1 和 pnpm 10.20.0 运行 `pnpm --filter @nestos/app-core test --fileParallelism=false tests/resource-gateway.test.ts tests/analysis-batch.test.ts tests/superadmin-mail-runtime.test.ts`。28 项通过，覆盖响应结束后继续执行、授权撤销、分片冲突、切换模型、缺失回执和恢复。邮件工具包另有 17 项通过，工作台确认与进度面板 8 项通过。

同一内存运行时只搜索一次模拟 Gmail，冻结 50 封邮件，先串行再用 5 个槽位分析这一集合。每次均读取 50 封，调用 5 次模拟模型，每次额外等待 160 ms。下表为单次观测，运行期间主机一分钟负载约 3。受理耗时计至计划和查询索引已持久化，总耗时包含读取最终状态。每次分析有两次直接应用调用，未经过 HTTP 网关。

| 执行顺序 | 并发上限 | 实测模型调用峰值 | 受理耗时 | 总耗时 |
| --- | ---: | ---: | ---: | ---: |
| 首次分析 | 1 | 1 | 7 ms | 1591 ms |
| 复用选集 | 5 | 4 | 6 ms | 1038 ms |

上述数据只验证受控场景中的并发和受理行为。运行顺序、缓存、提供方延迟和配额都会影响端到端耗时，不能据此预测真实邮箱、生产模型或页面性能。

### 直连与 Cells 代理交叉验证

2026-12-15，在 `tools/cells` 运行 `cargo test --offline --locked --test mcp nestos_node_client_parity -- --ignored --nocapture`。Rust 驱动连接回环 WebSocket 代理，Node 测试通过同一授权的直连 mTLS 与代理两条路径访问内存归档。模型由测试替身提供，不连接外部邮件服务。

测试先经代理选取 50 封邮件并提交 5 组分析，再经直连使用相同操作 ID 取回选集、受理回执和进度。两个入口返回相同的分组结果，审计记录 5 次委派。随后反向由直连提交第二批、代理取消，核对两端最终状态和回执。授权只允许外发元数据，检查响应和审计均未含测试正文、主题或模型摘要。

最终驱动中 7 项 Node 测试全部通过。18 个共享请求逐项对比 HTTP 状态码和 JSON 结果，另测 8 路并发和撤权。通过测试替身生成恰好 1 MiB 的响应，实际网关、mTLS、WS 与 Rust 分帧链路交付内容相同。请求为 32 KiB、响应为 1 MiB 时成功，各自再加 1 字节时两端均返回 413。另用隔离会话从代理发起归档，直连查回同一待确认单。模型自批被拒，独立确认后两端取得相同业务回执。绑定使用测试节点，受管目录及主体映射另用真实配置存储和测试节点驱动验证。

首次联调发现同一任务并发登记正文读取额度时发生版本竞争，出现 `MAIL_BODY_BUDGET_CONFLICT`，仅完成 40 封。仅对同一任务的额度回执排队写入，保留并发读取和存储层版本校验后，首批 50 封全部完成。另有单测同时登记 50 个回执，验证相同回执只计费一次，超额或内容不符的回执被拒绝。

### 本地选集验证

2026-12-15，基于 `22e0370e` 的工作区，Node 26.12.1，pnpm 10.20.0。主机测试在内存双工流上使用临时 CA、真实 TLS 握手和 HTTP/1.1，每次请求新建连接。运行时和总管草稿已创建，使用内存归档和测试审计端口，1 分钟平均负载为 4.37。

| 场景 | 邮件数 | 逻辑调用 | HTTP 请求 | 单次耗时 |
| --- | ---: | ---: | ---: | ---: |
| 首次查询并固定本地集合 | 50 | 1 | 1 | 53 ms |
| 相同操作 ID 重读集合 | 50 | 1 | 1 | 14 ms |

这两次测量仅覆盖本地集合选择，未计入登录、浏览器首屏、真实磁盘同步、网络传输、Gmail 或模型推理。另用模拟 Gmail 和模型响应验证 5 个子会话覆盖 50 封邮件、确认前零次写入、确认后每个目标一次移入回收站。重启及撤权测试覆盖已发出操作的回执保留、未执行项停止和本地临时隐藏解除。

### 归档往返验证

2026-12-15，在基于 `8c02cd94` 的工作区复测，Node 26.12.1，pnpm 10.20.0，1 分钟平均负载 4.52。同样使用内存双工流、临时证书和真实 HTTP 路由。总管运行时已启动，有一个授权会话和一个待归档会话。每行均为一次逻辑调用和一次全新 TLS 连接上的 HTTP 请求。

| 场景 | 单次耗时 |
| --- | ---: |
| 首次提交会话归档提议 | 26 ms |
| 用原操作 ID 找回待确认提议 | 11 ms |
| 确认后原样重复提交，读回已有结果 | 16 ms |
| 查询已归档列表，首次和再次读取 | 12 ms / 12 ms |
| 提交会话恢复提议 | 24 ms |
| 确认后查询恢复回执 | 10 ms |

人工确认由测试通过总管应用服务触发，不计入表内时延。撤销授权后，最后一张待确认单无法执行，目标仍处于未归档状态。测试未连接真实 Gmail，未测浏览器首屏。
