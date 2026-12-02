# NestOS 前端/后端 API 清单与传输分析

本文件盘点 NestOS 前后端之间的全部 API：HTTP 端点、RPC 能力方法、SSE/流式通道。每条记录给出**定义、参数、功能所在模块、文件位置、传输形态**，并据此判断哪些可以改造成 REST API。文末汇总当前 SSE 过度使用导致的异常来源。

> 说明：`@nestos/app-contracts` 的 `ApplicationBackend` 与 `CAPABILITIES` 是 API 的权威定义。方法签名见 `shared/app-contracts/src/ports/*.ts`，方法可用性与模式（query/async/等）见 `shared/app-transport/src/application/capabilities.ts`。本文按模块归纳，超大接口（Harness、Kanban、Dream、DigitalTwin、AgentManagement）列出主要方法并标注完整签名所在文件，避免逐条复制。

## 0. 传输模型总览

| 形态 | 入口 | 说明 | 文件 |
|---|---|---|---|
| HTTPS + 双向 TLS | `node:https` | 每条连接依据已登记客户端证书鉴权，决定单用户/多用户路由 | `apps/node-host/src/http/http-server.ts:30,53,133` |
| JSON-RPC over POST | `POST /api/application` | 唯一应用 API 端点，body 用 `kind` 分派，`Call{target,method,args}` 用不透明句柄寻址方法 | `apps/node-host/src/http/view-api.ts:50,156` |
| SSE | `GET /api/application/events` | 唯一 `text/event-stream` 端点，承载服务端推送/回调/通知 | `apps/node-host/src/http/view-api.ts:268` |
| 二进制 | `POST /api/application/files` | `readContent`/`writeContent` 的文件字节，`X-View-Call` 头携带调用元数据 | `apps/node-host/src/http/view-api.ts:183` |
| REST/JSON 路径 | `/api/identity`、`/api/health`、`/api/user-permissions/*`、`/api/sessions/recovery` 等 | 少量独立路径的 GET/POST JSON | 见 §2 |
| 静态资源 | 非 `/api` 路径 | ETag + br/gzip 静态文件 | `apps/node-host/src/http/static-files.ts:30` |
| WebSocket | 无 | 没有 WS 传输；流式仅 SSE + RPC iterator | — |

协议版本：`RPC_VERSION = 15`（`shared/app-transport/src/rpc/protocol.ts:6`）。

### 方法模式图例（`capabilities.ts`）

| 模式 | 含义 | REST 化倾向 |
|---|---|---|
| `query` | 可批量只读查询（`kind:'queries'` 批量，≤32） | 高（GET/列表） |
| `async` | 变更型调用（`kind:'call'`） | 高（POST） |
| `refresh` / `snapshot` / `lookup` | 只读，值内联进能力描述 | 高（GET） |
| `subscribe` / `async-subscribe` | 服务端推送回调，骑 SSE 流 | 中（多为失效提示，可轮询） |
| `iterator` | 拉取式流（`next()/return()` 是普通请求） | 高（分页 GET） |
| `notify` | 即发即忘 | 中 |

关键事实：**`ApplicationBackend` 上的所有方法都是 request/response（`query`/`async`）**，是干净的 REST 改造目标。真正必须保留推送的只有少数实时通道（见 §7）。

## 1. 模块与文件索引

- 契约/端口：`shared/app-contracts/src/ports/application-client.ts`（`ApplicationBackend`，:50-122；`ApplicationServices`，:20-41）、`shared/app-contracts/src/ports/*.ts`（各能力接口）。
- 能力注册：`shared/app-transport/src/application/capabilities.ts`（方法模式白名单）。
- 服务端 RPC 绑定：`backend/app-core/src/host/application-client.ts`（`bindApplicationBackend`，:70）。
- HTTP 宿：`apps/node-host/src/http/*`（路由、视图、SSE、各 `*-api.ts`）。
- 前端客户端：`shared/app-transport/src/http/view-client.ts`（RPC 信封/SSE 消费）、`apps/http-app/src/client/*`（连接/恢复）。
- 前端消费：`ui/app-shell/src/*`、`libraries/*`。

## 2. HTTP 端点清单

### 2.1 核心服务器 / 静态（`apps/node-host/src/http/http-server.ts`）

| 方法 | 路径 | 定义 | 参数 / 返回 | 模块 | 文件 | 类别 |
|---|---|---|---|---|---|---|
| GET | `/api/identity` | 返回证书派生用户 | 无 / `{userId}` | core | `http-server.ts:88` | REST |
| GET | `/api/health` | 就绪探针 | 无 / `{ready,mode,version?,serviceId?}` | core | `http-server.ts:114` | REST |
| ANY | `/api/vfs` | 拒绝直连（存储私有） | — / `EACCES` | core | `http-server.ts:113` | 错误 |
| ANY | 其他 `/api/*` | 未知路由 | — / `ENOENT` | core | `http-server.ts:115` | 错误 |

### 2.2 应用 RPC（`POST /api/application`，`apps/node-host/src/http/view-api.ts`）

| `kind` | 定义 | 参数 | 返回 | 文件 |
|---|---|---|---|---|
| `bootstrap` | 建立证书作用域视图并返回能力图 | `{clientId,version,initialView?,initialRead?,knownSnapshots?,deferCatalogs?}` | 打包 `Reply{value,updates}` | `view-api.ts:64,125` |
| `bootstrap-data` | 重读已准备 bootstrap（不重放 open） | — | `Reply` | `view-api.ts:65` |
| `bootstrap-catalogs` | 刷新延迟快照目录 | — | `{updates}` | `view-api.ts:66` |
| `updates-read` | 读取大体积更新 | `{id}` | 暂存 JSON | `view-api.ts:67,95` |
| `updates-sync` | 拉取已发布快照 | `{targets:[ "server:<uuid>:<n>", ≤64 ]}` | `{updates}` | `view-api.ts:68,103` |
| `reply` | 回执服务端回调 | `{id,reply}` | `{}` | `view-api.ts:69` |
| `call` | 单元方法调用 | `{call:{target,method,args}}` | `Reply` | `view-api.ts:73,156` |
| `queries` | 批量只读（≤32） | `{calls:[Call]}` | `{replies,updates}` | `view-api.ts:164,206` |
| `bindings` | 批量订阅注册（≤32） | `{calls}` | `{replies,updates}` | `view-api.ts:164,206` |
| `close` | 释放视图与全部能力 | — | `{}` | `view-api.ts:60` |

另有 `POST /api/application/files`（读/写文件字节）与 `GET /api/application/events`（SSE，见 §5）。

### 2.3 独立 REST 路径

| 方法 | 路径 | 定义 | 参数 / 返回 | 模块 | 文件 |
|---|---|---|---|---|---|
| GET | `/api/tool-connections/callback` | 完成 OAuth 授权后 303 跳转 | `state,code,error` | tool-connections | `view-api.ts:76` |
| GET | `/api/tool-connections/result` | 授权完成页 | — / 文本 | tool-connections | `view-api.ts:78` |
| POST | `/api/sessions/recovery` | 查看/恢复阻塞的原生会话 | `{version:1,action:'inspect'|'recover',...}` | session-recovery | `apps/node-host/src/http/session-recovery-api.ts:10` |
| GET/POST | `/api/user-permissions/accounts` | 账户与证书总览 / 增删启停轮换 | `UserAccountCommand / UserAccountsOverview` | user-permissions | `user-accounts-api.ts:35` |
| GET | `/api/user-permissions/accounts/activity` | 鉴权审计 | `userId,failuresOnly` | user-permissions | `user-accounts-api.ts:59` |
| GET | `/api/user-permissions/accounts/ca-certificate` | CA 证书 PEM | — / `{fileName,pem,fingerprint}` | user-permissions | `user-accounts-api.ts:66` |
| GET/POST | `/api/user-permissions/modules` | 模块权限策略 | `UserModuleChange / UserModulePolicy` | user-permissions | `user-modules-api.ts:21` |
| GET/POST | `/api/user-permissions/models` | 个人模型配置 | `{action:'save'|'remove',...}` | user-permissions | `personal-models-api.ts:26` |
| GET/POST | `/api/user-permissions/model-budgets` | 全局模型预算 | `{action:'save'|'reconcile',...}` | user-permissions | `global-model-budgets-api.ts:31` |
| GET/POST | `/api/user-permissions/cells` | Cells 身份/态势 | `CellsIdentityChange / CellsIdentityNode` | user-permissions | `user-permissions-api.ts:30` |
| GET/POST | `/api/user-permissions/cells/projects` | Cells 项目授权 | `CellsProjectChange` | user-permissions | `user-permissions-api.ts:70` |
| GET/ANY | `/api/channel`、`/api/channel/status` | 委派外部 WeChat channel host | — | channel | `apps/node-host/src/http/channel.ts:20` |

以上均为标准 REST/JSON（`apps/node-host/src/http/http-response.ts`），且强制 mTLS + 同源 + `x-nestos-user` 匹配。

## 3. 应用 API（根 `ApplicationBackend`，全部 request/response）

定义：`shared/app-contracts/src/ports/application-client.ts:50-122`（下表简写为 `AC`）；实现绑定：`backend/app-core/src/host/application-client.ts:70`。以下按模块归纳；参数类型见对应 `.ts`。

### 3.1 会话 / 工作台
| 方法 | 定义 | 参数 → 返回 | 模式 | 文件 |
|---|---|---|---|---|
| `reportClientDiagnostic` | 上报客户端诊断 | `ClientDiagnostic` → void | query | `AC:59` |
| `sessionResponse` | 读取会话响应 | `sessionId,query?` → `SessionResponse?` | query | `AC:60` |
| `studyPromptPresets` | 学习提示预设 | — → `Array<{id,name,content}>` | query | `AC:61` |
| `listTextModels` | 文本模型列表 | `options?` → `Model[]` | query | `AC:62` |
| `generateText` | 生成文本 | `{sessionId,modelId?,connectionId?,operationId,prompt,...}` → string | async | `AC:63` |
| `cancelTextGeneration` | 取消生成 | `operationId` → void | async | `AC:65` |
| `assistantOverview` | 助手总览 | — → `AssistantOverview` | query | `AC:66` |
| `documentChatFile` | 文档聊天文件能力 | `DocumentChatFileRequest` → `DocumentChatFile` | async | `AC:68` |
| `documentChatBacklinks` | 文档反链 | `sessionId,branch` → `DocumentChatLink[]` | async | `AC:69` |
| `openView` | 打开应用视图 | `OpenViewRequest` → `OpenedApplicationView` | async | `AC:70` |
| `prepareSessionBranch` | 准备分支提交 | `SubmissionRequest` → `SubmissionRequest` | async | `AC:71` |
| `submitSession` | 提交会话 | `SubmissionRequest` → `SubmissionReceipt` | async | `AC:72` |
| `createSessionDraft` | 创建会话草稿 | `SessionDraftRequest` → string | async | `AC:73` |
| `mailView` | 邮件视图 | — → `MailClient` | async | `AC:74` |
| `navigationView` | 导航视图 | `{root,scope}` → `NavigationView` | query | `AC:75` |
| `warmNavigation` | 预热导航 | `roots:string[]` → void | query | `AC:76` |
| `workbenchView` | 工作台视图 | `options?` → `WorkbenchView` | async | `AC:79` |
| `openConversationWorkbench` | 打开会话工作台 | `WorkbenchOpenRequest` → `ConversationWorkbenchView` | async | `AC:78` |
| `openWorkbench` | 打开资源工作台 | `WorkbenchOpenRequest` → `ResourceWorkbenchView` | async | `AC:77` |
| `openSessionView` | 打开会话视图 | `sessionId` → `SessionOpenView` | async | `AC:80` |
| `openProjectDraft` | 打开项目草稿 | `path` → `ProjectDraftOpening` | async | `AC:81` |
| `readAgentProjectScopes` | 读代理项目作用域 | `ids` → `Record<id,AgentProjectScope>` | query | `AC:82` |
| `saveAgentProjectScope` | 保存作用域 | `id,scope` → ? | async | `AC:83` |
| `readStartup` | 启动读取 | `StartupReadRequest` → `StartupReadResult` | query | `AC:51` |
| `initialFiles` | 初始文件 | — → `NestosInitialFiles` | async | `AC:105` |
| `projectSessions` | 项目会话 | — → `ProjectSessions` | async | `AC:106` |
| `skillsFiles` | 技能文件 | — → `IFileSystem` | async | `AC:107` |
| `toolboxView` | 工具箱视图 | — → `ToolboxView` | async | `AC:108` |
| `archiveExporter` / `archiveImporter` | 归档导出/导入 | — → `WorkbenchArchiveExporter/Importer` | async | `AC:109-110` |
| `exportSession` / `exportRemoteSession` | 导出会话 | `sessionId` / `folder,profileId,sessionId,options?` → `SessionExport` | query | `AC:111-112` |
| `projectFiles.resolveSystemPath` | 解析系统路径 | `projectId,path,operationId` → 项目和相对路径 | AppBus query | `apps/node-host/src/http/appbus-project-document.ts` |
| `resolveFavorite` | 解析收藏 | `folder,favoriteId` → `ResolvedProjectFavorite` | query | `AC:114` |
| `manageRemoteSession` | 管理远程会话 | `folder,profileId,sessionId,NativeSessionCommand,options?` → `HarnessConversationSnapshot` | async | `AC:115` |
| `unmountProject` | 卸载项目 | `projectId` → void | async | `AC:116` |
| `conversationBranches` | 会话分支 | `folder,profileId,sessionId,options?` → `HarnessSession[]` | query | `AC:117` |
| `taskDetails` / `sessionTasks` / `taskEvents` / `taskAttachment` | 任务详情/列表/事件/附件 | 见文件 | query | `AC:118-121` |

视图对象（`openView`/`workbenchView` 返回）携带子能力：`ConversationWorkbenchView`（`eventSnapshot` sn、`subscribe` asub、`readNavigation/readRefresh` q、`prepareChat/openConversation/openSession/prepareDraftSession/setVisible/dispose` a）、`ApplicationViewObservation`（`observeView` asub、`getViewCursor/getSessionBaseline` sn、`dispose` a）— `capabilities.ts:18-26`。

### 3.2 房间（Rooms）
定义：`AC:84-89`；`RoomService` 绑定 `application-client.ts:151`。

| 方法 | 定义 | 参数 → 返回 | 模式 |
|---|---|---|---|
| `listRooms` | 房间摘要列表 | `projectId` → `RoomSummary[]` | query |
| `roomTargets` | 可发言目标 | `projectId` → `RoomTarget[]` | query |
| `roomMentions` | @ 候选 | `RoomScope & {query}` → `RoomMention[]` | query |
| `previewRoomReferences` | 引用预览 | `RoomScope & {text}` → `RoomReferencePreview` | query |
| `readRoom` | 读取房间正文 | `RoomScope` → `RoomView` | query |
| `changeRoom` | 变更房间（save/send/pause/verify/artifact） | `RoomChange` → `RoomView` | async |

> 房间进度由 UI 轮询 `readRoom`（`ui/app-shell/src/rooms/page.ts:24-31`），**已是 REST 读取**，未走 SSE。

### 3.3 项目 / 目录 / 文件
- `SessionBrowserPort`（`workbenchView` 返回）：`readDirectory(path,options?)`、`readFileDirectory(path,options?)`（`query`），`transferItems`、`invalidateNavigation`、`setSessionFilter`（`async`）— `ports/session.ts:150`，`capabilities.ts:32`。
- `ProjectService`（`ApplicationServices.projects`）：`navigation`（q），`chooseDirectory/list/get/forFolder/current/navigationFolders/storedProjectIds/create/createRemote/…`（a），`subscribeChanges`（sub）— `ports/projects.ts:104`，`capabilities.ts:85-86`。
- `IFileSystem`/`IFSDriver`：`getNode/getChildren/readContent/resolvePath/exists/walkTree/search/getStats`（q），`createFile/writeContent/appendContent/rename/move/delete/updateMetadata/copy/…`（a），`on/onAny`（sub）— `capabilities.ts:8-12`。字节走 `/api/application/files`。
- 资产/标签/SeqFile/引用：`IAssetOperations`、`ITagOperations`、`ISeqFileOperations`、`IRefOperations`（`capabilities.ts:35-41`）。

### 3.4 配置 / 模型 / 工具箱
- `settings(sources)` → `SettingsPort`（`onChange` sub；余 q/a）— `AC:97`，`capabilities.ts:122-123`。
- `services.llmDriver`（`IConnectionService`：连接/Provider/授权，`onChange` sub）、`services.agentService`（`IAgentManagementService`：代理/连接/系统提示/技能/MCP/定价，`onChange` sub）— `capabilities.ts:54-57`。
- `services.configuration`（`ModelConfigurationCommands`：删除预检/执行）— `capabilities.ts:116-117`。
- `ocr()` → `OcrService`（`subscribe` sub；`readSettings/connections/label/ready` q；`save/recognize/prepare*` a）— `AC:104`，`capabilities.ts:114-115`。
- `flowInstallations`（`list/check` q、`ensure` a）、`editorSwaps.openEditorSwap`（a）— `capabilities.ts:104-105,134-136`。

### 3.5 终端
- `serverTerminals`：`openTerminal/listLocalSessions/attachLocalSession/listCommands/saveCommand/deleteCommand/listHistory`（q/a）— `ports/server-terminal.ts:36`，`capabilities.ts:142`。
- `remoteTerminals`：`listConnections/saveConnection/deleteConnection/inspectHost/confirmHost/listSessions/openShell/attachSession`（q/a）— `capabilities.ts:141`。
- `ServerTerminal`：`readOutput(cursor)`（q）、`sendInput/resizeTerminal/dispose`（a）、**`onOutput`（asub，PTY 推送）** — `ports/server-terminal.ts:2-12`，`capabilities.ts:147-148`。
- `TmuxWindows`（`listWindows` q / `selectWindow/scrollHistory` a）、`TerminalInputHistory`（q/a）— `capabilities.ts:143-146`。

### 3.6 Kanban / Dream / DigitalTwin / 邮件 / 棋类
- `services.kanban`（`KanbanService` + `KanbanClient`）：读类 `query`（`decisionSnapshot/taskSnapshot/boardSettings/catalog/records/item/overview/events/…`），写类 `async`（`create/execute/scan/startRecordConversation/…`）— 完整签名 `libraries/kanban/src/contracts/contracts.ts:134-163`、`activity.ts:38+`，模式 `capabilities.ts:127`。
- `services.dream`（`DreamService`：`list/create/readConfig/run/runAll/adoptSuggestion/…`，全 q/a）— `ports/dream.ts:82+`，`capabilities.ts:128-129`。
- `services.digitalTwin`（`readView/workspaces/scannerTargets/snapshot/…` q，变更 a，`onChange` sub）— `ports/digital-twin.ts:84+`，`capabilities.ts:76-77`。
- `mailView()` → `MailClient`（`queryMail/readThread/refreshMail` q，`confirmThreadRead` a）— `capabilities.ts:15-16`。
- 棋类存档：`listGameSaves/readGameSave`（q）、`writeGameSave`（a）— `AC:90-92`。

### 3.7 账户 / 权限 / 超管
- `superadmin`：`capabilities/overview/listResources/inspectResource/getConfirmation/listRuns/getRun/…`（q），`proposeAction/confirmAction/rejectAction/openSession/…`（a），`onChange`（sub）— `shared/app-contracts/src/superadmin.ts:368+`，`capabilities.ts:150-151`，宿主 `apps/node-host/src/http/superadmin-host.ts:93`。
- `projectDiagnosticAccess`：`readDiagnosticAccess`（q）/`saveDiagnosticAccess`（a）— `capabilities.ts:149`。
- `diagnostics`：`query`（q）/`onChange`（sub）— `capabilities.ts:139`。

### 3.8 应用全局状态
- `readUiDocuments`/`writeUiDocuments`（q/a）、`listPinnedWindows`/`setPinnedWindow`（q/a）— `AC:93-96`。
- `events`（`ApplicationEvents`）：`eventBaseline/notificationSummary/readEvents/listNotifications`（q），`setNotificationRead`（a），**`onChange`（sub）** — `ports/events.ts:12-21`，`capabilities.ts:137-138`。

### 3.9 `ApplicationServices`（随 backend 一并注水，不按调用获取）
`vfs`、`llmDriver`、`agentService`、`configuration`、`sessionRepository`（`subscribe` sub）、`flowEngine`、`sessionFiles`（sub）、`directoryMounts`、`projects`、`projectSync`、`kernel`（`KernelViewPort`：`listSessions` **iterator**、`onChanged` sub）、`sessionManager`（`onEvent/onGlobalEvent` sub，`events` iterator）、`commandBus`、`kanban`、`digitalTwin`、`dream` — `AC:20-41`，`capabilities.ts:62-131`。另有 `startBackground`（notify）、`prepareSession`（async）。

## 4. 前端调用与传输实现

- **统一 RPC 信封**：前端所有方法调用 `POST /api/application`，body `{kind, call|calls, clientId, version}`（`shared/app-transport/src/http/view-client.ts:155-186`；`kind` 见 §2.2）。方法身份在 body 的 `Call{target,method,args}`，能力用不透明句柄 id（`target`）寻址。诊断头 `X-NestOS-RPC-Kind/Method/Batch-Size`。
- **批量读**：`query/refresh/lookup/snapshot` 归为视图查询，走 `kind:'queries'`（同 target，≤32，≤2 并发）— `view-client.ts:60-89`、`shared/app-transport/src/http/query-batcher.ts:13-47`；订阅走 `kind:'bindings'`。仅批量读在连接丢失后可重试一次；`call` 变更不重放，丢失回执标记 `outcome:'unknown'`（`view-client.ts:162-200`）。
- **SSE 消费**：`GET /api/application/events?clientId=&resume=1[&after=N&version=15]`，解析 `id:`/`data:` 帧，回执窗口与 1s→15s 重连退避、45s 空闲中止（`view-client.ts:229-353`）。流是**双向**的：服务端通过 `data:{id,call}` 调用客户端能力（如终端 `onOutput`），客户端 `POST kind:'reply'` 回执（`view-client.ts:393-405`）。
- **文件字节**：`POST /api/application/files`，`X-View-Call` 头携带 `Call`（`shared/app-transport/src/http/file-transport.ts:7-32`）。
- **Bootstrap / 恢复**：`kind:'bootstrap'` 在 RPC 代码加载前预取（`startup.ts:19-77`、`apps/http-app/src/client/application-connection.ts:36-50`）；断连仅探测 `GET /api/health`，绝不重放调用（`apps/http-app/src/client/connection-recovery.ts:16-27`）。
- **消费方**（主要）：`ui/app-shell/src/projects/SessionWorkbench.ts`、`ui/app-shell/src/rooms/page.ts`、`ui/app-shell/src/bootstrap.ts`、`ui/app-shell/src/kanban/*`、`ui/app-shell/src/digital-twin/*`、`apps/http-app/src/client/terminal-view.ts`、`ui/app-settings/src/editors/*-terminal-settings.ts`。完整映射见各 `file:line`（构建期可再以本文件 §3 的方法名 grep 定位）。

## 5. SSE / 流式通道清单

| 通道 | 端点 / RPC | 流内容 | 生命周期 / 并发 | 文件 |
|---|---|---|---|---|
| A. 视图事件流 | `GET /api/application/events` | 服务端回调帧 + 批量视图通知（会话/内核/文件/收藏/草稿/远程挂载变更）+ 心跳 | 每 `clientId`（每标签页）一条；每用户 ≤128 客户端；≤16 并发请求；≤128 待回调；空闲 5 分钟释放；重连替换旧流 | 产:`view-api.ts:268`、`view-event-stream.ts:5`、`view-notifications.ts:47`、`view-heartbeat.ts:7`；消:`view-client.ts:229` |
| B. 应用事件源 | `events.onChange`（订阅提示）+ `readEvents`（HTTP 轮询） | 通知/事件 | 350ms 去抖 + 15s 独立轮询；可见性门控 | `shared/app-transport/src/application/event-feed.ts:27-74`、`ui/app-shell/src/lifecycle/application-events.ts:49` |
| C. 终端输出 | `ServerTerminal.onOutput`（asub 唤醒）+ `readOutput(cursor)` 轮询 | PTY 字节（256KB 缓冲，32KB/页） | 每终端推送/轮询；≤8 观察者，超限 `EBUSY` 回退 150ms 轮询；tmux 3s 轮询 | `apps/node-host/src/terminal/server-terminals.ts:130`、`output-notifier.ts:17`、`libraries/terminal-ui/src/index.ts:705-764`、`tmux-tabs.ts:87` |
| D. Cells 上游事件 | `POST <cells>/v1/events`（外部） | 远端 harness 事件 | 每身份 ≤8 流、每流 ≤32 topic；心跳 45s/8MB；500ms→30s 退避 | `libraries/cells-driver/src/events.ts:18-175` |
| E. LLM Provider 流 | provider `fetchStream` | 模型 token 流 | 上游 push | `libraries/driver-llm/src/providers/chatgpt.ts:70` |
| （委派）WeChat | `/api/channel` 转发 | 外部轮询 | 宿主外 | `apps/node-host/src/http/channel.ts:20` |

> 关键结论：仓库内**只有一个** `text/event-stream` 端点（通道 A）。"SSE 很多"的感受来自：大量逻辑订阅/回调全部复用到这一条流（A+B+C），以及每个标签页各自一条流；再加 Cells 上游每身份多条流（D）。

## 6. SSE 过度使用与异常来源（证据）

1. **单流多路复用 → 队头阻塞 / 回调风暴**：所有回调/通知串行写成单帧（`view-api.ts:251-260`），客户端严格串行应用（`view-client.ts:45,354-368`）。一个慢回调阻塞共享该流的所有通道。
2. **同一日志双份投递**：应用事件既作为 viewEvents 推送（`backend/app-core/src/host/view-observation.ts:31`），又被事件源轮询 `readEvents`（`event-feed.ts:57-74`），另加 15s 定时器（`application-events.ts:49`）。
3. **工作台直接订阅（非重复，先前判断更正）**：`SessionWorkbench` 在存在 `options.sources`（`WorkbenchSources`）时直接订阅 `repository/files/favorites/kernel.onChanged`（`ui/app-shell/src/projects/SessionWorkbench.ts:642-651`），而 `invalidateFromEvents` 在 `this.sources` 存在时对多数事件直接 `return`（`SessionWorkbench.ts:952`）——这些订阅是**实际刷新路径**，不是与 `viewEvents` 重复，**不应移除**。
4. **每标签页扩散流**：每页新 `clientId` → 独立视图与流（`application-connection.ts:34`），服务端每用户上限 128（`view-api.ts:225`）；多标签成倍放大刷新/日志工作。
5. **终端恢复开第二条完整视图**：视图丢失时 `TerminalView` 重新 `connect()`（`apps/http-app/src/client/terminal-view.ts:34-52`），新建 `clientId` 与第二条 SSE 流，瞬时双流。
6. **重挂载可能杀掉健康流 / 令视图过期**：`ViewEventStream.attach` 结束旧流（`view-event-stream.ts:18`），`VIEW_STREAM_INVALIDATED`（`view-api.ts:235`）、`VIEW_HISTORY_EXPIRED`（`view-api.ts:276`）。
7. **心跳间隔导致误断**：服务端 15s 心跳（`view-heartbeat.ts:22`）vs 客户端 45s 空闲中止（`view-client.ts:302`）；事件循环卡顿、`authorize` 或 `refresh` 变慢即漏 3 次心跳强制重连，退避上限 15s（`view-client.ts:275`）。
8. **单次更新失败中止整个客户端**：`showUpdateError` 中止视图并抛 `HTTP_VIEW_UPDATE_FAILED`（`view-client.ts:437-446`），诱因含 `EBUSY` 溢出（:360-392）、`VIEW_ACK_WINDOW_FULL`（:377）、超限帧（:327-334）、序号缺口（:342）、观察缺口 `VIEW_OBSERVATION_SEQUENCE_GAP`。
9. **服务端通知溢出即断流**：`>256` 条或 `>1MB` 直接 `stream.end()`（`view-notifications.ts:23-34`）；日志自毁于 2MB/1MB 待决（`view-event-stream.ts:26`）。
10. **慢回调超时断全视图**：30s 回调计时器触发 `events.end()`（`view-api.ts:257`）。
11. **恢复/协议不匹配是致命错误**：`VIEW_PROTOCOL_MISMATCH`/`VIEW_HISTORY_EXPIRED`（`view-api.ts:271-277`）、`VIEW_RESUME_UNSUPPORTED`/`_HEAD_INVALID`/`_REPLAY_INCOMPLETE`（`view-client.ts:238-250,319-321`）。
12. **预取更新读取重试后过期**：`HTTP_CONNECTION_LOST`/`HTTP_RESPONSE_READ_FAILED` 1s→15s 重试；60s 条目过期抛 `VIEW_UPDATE_EXPIRED`/`VIEW_UPDATE_TOO_LARGE`（`view-api.ts:95-101`、`view-update-reads.ts:18-35`）。
13. **传输错误码反复上浮**：`HTTP_CONNECTION_LOST`/`HTTP_RESPONSE_READ_FAILED`/`HTTP_RESPONSE_INVALID`/`HTTP_REQUEST_ABORTED`（`request-trace.ts:78,97`、`view-client.ts:169-207`）；命令回执不确定 `outcome:'unknown'`（`view-client.ts:163,175`）。
14. **终端订阅上限迫使轮询**：`output-notifier.ts:17` 超 8 观察者抛 `EBUSY`，终端回退 150ms 轮询（`terminal-ui/src/index.ts:430-451,741`），叠加 tmux 3s 轮询（`tmux-tabs.ts:87`）。
15. **Cells SSE 准入/帧上限抛错**：`>8` 流抛 `EFBIG`（`events.ts:39-44`）、8MB 帧（`events/parser.ts:19,23`）、非法信封（`events.ts:132`）、重连退避至 30s；多连接 hub 叠加流（`provider.ts:40-49`）。
16. **事件源重置放大轮询**：`ECONFLICT` → 重读基线并重置（`event-feed.ts:64-69`）；`runtime.reset`/`source.reset` 强制重置（:79-84），`ViewRefresh` 以 1s→15s 重试失败刷新（`ui/app-shell/src/lifecycle/view-refresh.ts:47-52`）。

## 7. REST 化评估（哪些可以变成 REST）

### 7.1 已经是 REST（保持）
`/api/identity`、`/api/health`、`/api/application` POST 命令（bootstrap/catalogs/updates-read/updates-sync/reply/close）、`/api/application/files`、`/api/sessions/recovery`、全部 `/api/user-permissions/*`、`/api/channel`、静态资源。

### 7.2 纯请求响应，REST 化低风险（推荐优先）
整个 `ApplicationBackend`（§3.1–3.8 的 query/async 方法，含房间 `readRoom`/`changeRoom`、Kanban/Dream/DigitalTwin 读写、终端控制、配置、超管读等）。这些方法都有明确请求对象与 JSON 回执，可直接映射：

- `query/snapshot/lookup` → `GET`（列表/资源读，支持分页参数）；
- `async` → `POST`（含幂等 operationId，避免重放副作用）。

### 7.3 失效提示型订阅 → 可改轮询/短轮询（中风险）
仅用于"快照已变"信号、但数据另经 `readEvents`/`query` 拉取的订阅：`events.onChange`、`sessionManager.onEvent/onGlobalEvent`、`projects.subscribeChanges`、`remoteMounts.onChange`、`sessionRepository.subscribe`、`sessionFiles.subscribe`、`settings.onChange`、`llmDriver.onChange`、`agentService.onChange`、`superadmin.onChange`、`remoteSessionStatus.subscribe`、`ocr.subscribe`、`toolboxResources.subscribe`、`favorites.subscribe`、`drafts.onPromoted`。这些可改为定时/可见性触发的 REST 轮询，显著减少 SSE 上的订阅数量与回调风暴。

### 7.4 游标轮询，已可 REST
- 终端字节：`readOutput(cursor)` 本就是游标分页读（`server-terminals.ts:141-147`）；`onOutput` 推送只是加速，已有 150ms 轮询兜底。
- tmux 窗口列表 3s 轮询（`tmux-tabs.ts:87`）、终端保活——普通轮询。
- iterator 方法（`KernelViewPort.listSessions`、`SessionHandle.watch/events`、`TaskHandle.watch/events`、`SessionManagementPort.events`）已是拉取式 `next()/return()`，可分页 REST。

### 7.5 真流式，建议保留推送（不要 REST 化）
- 会话/令牌增量：`HarnessConversationPort.subscribe`（`capabilities.ts:82`）、`ResourceWorkbenchView.subscribe`（:18-20）。
- 应用观察日志：`ApplicationViewObservation.observeView`（:24-26）。
- 交互式终端输出：`ServerTerminal.onOutput`（:147）。
- 上游 Cells `/v1/events`、LLM provider token 流。

### 7.6 净结论
- `ApplicationBackend` 是一个干净的 request/response 表面，整体可 REST 化。
- **只有一个**宿主 SSE 端点 `/api/application/events`；异常主要源于**把过多订阅/回调复用在这一条流**，以及**重复订阅与双份投递**，而非端点数量多。
- 最高收益改造：把 §7.3 的失效提示订阅改成轮询；把 `events` 通知改为 REST 拉取，避免"A 推送 + B 轮询"双投递。注意：工作台的 `repository/files/favorites/kernel` 直接订阅是 `WorkbenchSources` 的实际刷新路径（见 §6.3），**不可移除**。

## 8. 建议后续动作（待评审）
1. 以 §7.3 清单为目标，逐个把"失效提示订阅"替换为可见性门控的 REST 轮询，降低单流负载。
2. 工作台的直接订阅（有 `options.sources` 时）是实际刷新路径，保留；对没有直接来源的场景，确保 `invalidateFromEvents` 仍能驱动刷新。
3. 评估把 `ApplicationBackend` 的 query 方法暴露为 REST GET（保留 RPC 作为兼容层），async 方法暴露为带 `operationId` 的 POST。
4. 为 SSE 增加更宽松的回调/帧上限或按通道拆分（会话 vs 终端 vs 失效提示），缓解队头阻塞与"单次更新失败中止整个客户端"。

## 9. 网络不稳定下的传输健壮性（已实现）

客户端被要求"在抖动网络下照常工作"。传输层按"是否可安全重放"分类处理，其余一律不重试，避免重复副作用。

### 9.1 重试分类

| 调用类型 | 断连/瞬时失败时的处理 | 依据 |
|---|---|---|
| 只读批量 `queries` | 重发一次（`X-NestOS-RPC-Attempt:2`） | `view-client.ts:188-200` |
| 幂等快照读 `updates-sync` / `updates-read` | 1s→15s 退避重试；`updates-sync` 见 §9.3 | `prepared-update-reader.ts:8-22`、`view-client.ts` `syncSnapshots` |
| 命令 `call`（变更） | **不自动重放**；回执丢失标记 `outcome:'unknown'` | `view-client.ts:162-165` |
| UI 状态写 `writeUiDocuments` | 瞬时错误有界重试（见 §9.4） | `ui/app-shell/src/persistence/vfs-json-store.ts` |

传输错误码：`HTTP_CONNECTION_LOST`（`fetch` 抛 `TypeError`，含 `ERR_SSL_PROTOCOL_ERROR`/断网）、`HTTP_RESPONSE_READ_FAILED`、`HTTP_RESPONSE_INVALID`、`HTTP_REQUEST_ABORTED`（`view-client.ts:169-207`）。

### 9.2 SSE 断线与恢复

- **流中断（`consume` 抛错）** → `listen()` 捕获，标记断连并进入 `reconnect()`：1s 起、每次翻倍、上限 15s；连续稳定 15s 后重置退避（`view-client.ts:253-280`）。
- **断线续传**：重连带 `?resume=1&after=<appliedEventId>`，服务端从已应用事件回放日志；缺口补发后继续（`view-client.ts:229-252`）。
- **初始订阅失败不再阻塞启动**：首个 `/events` 握手若因瞬时网络/TLS 失败，`startEventStream` 不再 reject，而是后台 `recoverStream()` 按退避重连（bootstrap 数据已可用，页面照常渲染）。`recoverStream` 复用 `reconnect()`（`view-client.ts` `startEventStream`/`recoverStream`）。
- **空闲/心跳**：服务端 15s 心跳；客户端 45s 无活动中止并重连（`view-client.ts:302`）；`online`/`focus`/`visibilitychange`/`nestos:http-retry` 触发 `retryConnection()` 立即唤醒退避（`apps/http-app/src/client/live-connection.ts:19-21`）。
- **协议/历史不可续** 才视为致命：`VIEW_PROTOCOL_MISMATCH`、`VIEW_RESUME_UNSUPPORTED`、`VIEW_RESUME_REPLAY_INCOMPLETE` 触发视图整体恢复（`view-api.ts:271-277`、`view-client.ts:319-321`）。

### 9.3 快照缺口修补重试

更新应用时若 `RPC_VIEW_UPDATE_MISSING`，客户端调用 `updates-sync` 补快照。该调用**幂等**（按键 last-writer-wins 读已发布快照），此前一次传输抖动会直接 `showUpdateError` 中止整个视图。现改为：`HTTP_CONNECTION_LOST`/`HTTP_RESPONSE_READ_FAILED` 时最多 3 次、250ms→2s 退避重试，成功则 `[View] Snapshot gap repaired`，耗尽才失败（`shared/app-transport/src/http/view-client.ts` `syncSnapshots` + `pauseFor`）。这正是把日志里 `[View] Update failed {lastEventId:5, appliedEventId:3}` 转为可自愈的关键改动。

### 9.4 UI 状态持久化（`[ui-state]`）的容错

`VfsJsonStore.drain()` 通过 `writeUiDocuments` 写界面状态（展开项、标签布局、主题等），是 `kind:'call'` 的写、传输层不自动重放。现对**瞬时**传输错误（`HTTP_CONNECTION_LOST`/`HTTP_RESPONSE_READ_FAILED`）在写批次内做有界重试（100ms→200ms→400ms，最多 3 次），成功即消静默；仍失败则保留本批 `pending` 供下次 `write()/flush()` 再写；`suspend()`（视图恢复中）立即停止重试。`writeUiDocuments` 是幂等按键覆盖，重发安全（`ui/app-shell/src/persistence/vfs-json-store.ts` `writeBatch`）。

> 注意：界面布局属于 presentation 状态；恢复视图时 `suspend()` 会清空未落盘 `pending`（由新视图重读），因此**长时间断网**下未落盘的"布局"变更可能丢弃，但**不影响会话/文件等真实内容**。

### 9.5 视图恢复的降级

- `bootstrap.captureRecovery` 遇到无法快照的工作区（缺 `captureRecovery` 或抛 `RECOVERY_UNSUPPORTED_EDITOR`/`RECOVERY_UNSUPPORTED_WORKSPACE`）时**跳过该工作区、恢复其余内容**，不再因单个后台工作区整体失败；`RECOVERY_BUSY` 仍作为可重试阻塞（`ui/app-shell/src/bootstrap.ts`）。
- `SuperadminWorkspace` 现实现 `captureRecovery/restoreRecovery/suspendForRecovery`，不再触发 `RECOVERY_UNSUPPORTED_WORKSPACE`（`ui/app-shell/src/superadmin/SuperadminWorkspace.ts`）。

### 9.6 观测到的错误与归属

| 现象 | 根因 | 是否已自愈 |
|---|---|---|
| `POST .../api/application net::ERR_SSL_PROTOCOL_ERROR` | 到入口的 TLS 握手失败（反代层），归为 `HTTP_CONNECTION_LOST` | 传输层重连；部署侧仍应修复 |
| `[View] Connection lost` / `Read batch retry` | 连接中断 | 自动重试一次 |
| `[View] Update failed {lastEventId,appliedEventId}` | 快照修补时再次断连 | 现重试（§9.3） |
| `[ui-state] failed to persist Error: Application connection interrupted` | UI 状态写因断连失败 | 现重试（§9.4） |
| `http.view.recovery ... RECOVERY_UNSUPPORTED_WORKSPACE` | 某工作区不可快照 | 现降级跳过（§9.5） |
| `[Shell] Workspace visibility failed: ...view stopped after an update failure` | `showUpdateError` 中止视图 | 由 §9.3 缓解 |
| `Unrecognized feature: 'browsing-topics'` | 浏览器忽略 Permissions-Policy 实验特性 | 无害，忽略 |

### 9.7 部署侧建议

`ERR_SSL_PROTOCOL_ERROR` 是客户端与入口（如 `https://<host>:2000`）之间的 TLS 握手失败，通常源于反向代理：未正确转发/要求客户端证书、协议版本不匹配、或连接不稳定。应用已对这些抖动容错；要彻底消除错误，请核对反向代理的 mTLS 终止/透传、TLS 版本与证书链，并保证长连接（SSE）不被中途切断。
