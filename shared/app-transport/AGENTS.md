# @nestos/app-transport

同一观察回调的通知必须按调用顺序完成编码与传送，不能让较大的队列快照被后来的运行事件超越。只串行同一回调，普通查询及不同观察通道继续并行；失败回执继续报告，不重放写入。回归见 app-shell 的 rpc-notification-order 与 draft-promotion。

平台中立的应用传输适配；不依赖 DOM、Node、app-core 或 UI。

- rpc/ 仅负责协议、句柄、回调、快照和资源机制，通过注入获取应用描述；禁止反向导入 application/。
- application/ 负责能力分类和同步 selector；业务授权、发送与回执策略留在后端端口。
- 文件系统及 driver 的事件回调在 application/file-observers 按远程能力对象共享一条 onAny；类型过滤、重复监听及释放仍按各自注册管理，不按 viewId 跨实例或用户合并。描述符重建保留监听组；最后一个监听退出后才释放远程连接，旧连接的迟到事件不能进入新监听。RPC subscribe 返回函数的 ready 仅供本地适配识别登记失败，不改变线协议。
- http/ 实现有界查询/订阅批次、SSE、文件字节传输；fetch 和断线通知由宿主注入。
- 查询和订阅批次按能力句柄隔离，同一能力仍合并，保留全局两批在途与 1024 项上限；慢概览不与看板查询共用同一响应屏障。命令保持独立回执，不重放。
- RPC 回执随结果提供其中远程句柄及依赖的完整描述符，允许并发 HTTP 或 SSE 消息乱序到达。复用已经编码的描述符和版本，不额外读取业务快照；缺失引用记录解码阶段、方法、关联请求及耗时。
- 不自动重放写命令；跨传输保留稳定 code、remoteCode、outcome、requestId 和经过格式校验的 field，不序列化整个异常对象。
- SSE 短暂中断按最后连续应用成功的序号恢复同一视图，首次立即重连，连续失败按 1/2/4/8/15 秒退避，收到有效帧并确认应用到服务端水位后才报告恢复，响应头成功后立即 EOF 也累计退避；连接持续 15 秒后重置，online/focus 可提前唤醒；宿主在 visible/pageshow 时也可调用 retryConnection，30 秒无流活动时立即替换旧流，健康流保持。45 秒无心跳重连，重连不重复 bootstrap 或业务写入，销毁后不再订阅。视图过期停止旧句柄的查询、命令和文件请求，由宿主处理重载。
- HTTP 连接断开与视图更新失败分别通知宿主；快照/回调异常、事件解析失败和通知过载不能误报网络断开。解析失败或过载停止事件消费，保持队列有界，不自动重放命令。
- SSE 单帧与通知队列的字节预算按 UTF-8 线传字节计算，与服务端 2 MiB 上限一致，不能用字符数乘二替代；网络读块可能包含多帧，只对单帧及未完成尾部限制大小。通知仍限 256 项，临近超限时给已排队回调一次事件循环排空机会，不等待阻塞回调；真实过载报告数量/字节分类、队列量、序号和耗时，不记录正文。A→B→A 的大快照回归见 http-app 的 view-update-errors。
- 使用公开子入口；传输集成与资源生命周期回归在 apps/http-app/tests，pnpm modules:check 检查加载边界。
- 导航失效是有完成回执的 async 操作，不得使用 notify；ProjectService.navigation、sessionTasks 是聚合查询，createSessionDraft 是独立写命令，不自动重放。

- session.flow.invocations 是只读命令；客户端订阅屏障和请求分类使用同一动态查询规则，只读命令不等待订阅，写命令仍等待确认。

- 协议 v15 注册 openView、OpenedApplicationView 与 ApplicationViewObservation；observeView 为 async-subscribe，getViewCursor 为同步快照。通知回调的错误回执必须转为更新失败，不能静默丢掉应用事件。
- 协议 v16 删除首屏读数据与 Mail 的 RPC 能力注册，使用 AppBus 页面聚合与邮件资源接口。版本不匹配走视图过期恢复。
- 协议 v17 删除应用事件、通知、助手概览与房间的 RPC 注册。首屏页面读模型与后续订阅共用同一个工作台 AppBus 客户端，健康首屏只发送一次资源 GET。
- 协议 v18 删除看板决策快照的 RPC 注册。首屏沿用 `pages.open` 聚合数据，后续筛选、排序和分页通过 `POST /api/v1/bus/kanban/decisions/query` 使用 AppBus 只读请求策略。
- 协议 v19 删除看板任务快照的 RPC 注册。首屏复用 `pages.open` 聚合数据，任务切换和更新通过 `GET /api/v1/bus/kanban/:boardId/tasks/:itemId` 使用 AppBus 只读请求策略。
- 文件驱动按实际能力声明可选 `getNodes`、`readDirectoryWindow` 和 `getChildrenPage` 查询。逐项错误只携带错误码，受限视图可省略这些能力，客户端沿用可用的读取端口。
- 协议 v22 清理旧 VFS 方法。路径检查使用 `exists`，追加使用 `writeContent` 的 `mode: 'append'`，客户端和宿主同步升级。
- 协议 v21 注册总管会话切换与执行状态投影。已有总管视图通过 close 交接并释放旧能力，首开通过 openManagementSession。
- 协议 v20 删除看板通用 `execute` 的 RPC 注册。浏览器和远程 CLI 共用 `POST /api/v1/bus/kanban/operations`，使用原操作 ID 与领域版本。

- HTTP 关闭先等待已发起的 RPC（包含从取消订阅到远程释放的整个异步过程）排空再销毁远程视图；排空、关闭请求及本地清理共用 5 秒上限，超时中止请求，不重放写入。重复关闭共用同一过程。聚合视图由显式能力拥有资源，不导出游离的 dispose 回调。
- ApplicationViewObservation 只通过公开 getSessionBaseline/observeView 编码和失效快照，不读取后端会话源或私有通知方法。RPC 支持等待异步观察登记，登记失败向调用者传播，关闭后才完成的登记立即释放。

- v14 初始握手可以同时打开目标并登记观察，SSE 与 bootstrap 并行。http/snapshot-cache 仅对不含能力的 Wire DTO 做 SHA-256 缓存，校验本地内容后才声明版本；缺块只补读已准备响应，不重放打开或写命令。应用事件由有界 viewEvents 队列接收，初始观察在本地适配。

RPC 身份与能力租约使用包内 randomUUID 兼容工具，不直接调用原生 crypto.randomUUID；机制层不因此依赖 common。SessionBrowserPort 显式注册 setSessionFilter，保持每个观察实例独立。

HarnessClient 的能力表显式注册 subscribe/eventSnapshot 与目录订阅/快照，禁止保留已移除的轮询 RPC。变更客户端接口时同时验证真实 RpcPeer 往返和取消订阅释放，不能只用直接对象替身验证 UI。

HarnessClient.readCommandOutput 及 HarnessConversationPort.readCommandOutput/loadCommandOutput 均为 query，不参与执行或草稿写域失效；结果可用性失败不把已确认执行改为未知。前端分段读取在本地取消边界停止后续页，不能假设 RPC 编码后的 AbortSignal 会传播后续 abort。

IConnectionService 的 getPricingConfig 与管理服务一样以 snapshot 暴露，保留 reference_catalog 厂商价格来源、日期、币种及单位；模型选择 UI 不通过传输外的厂商目录补齐。真实 HTTPS 回归覆盖该只读快照。

Agent 发布的 getAgentRevision/getAgentPublicationStatus/getAgentPublicationReceipt 为只读 query，publishAgent 为独立 async 写入。回执查询不能被原发布响应悬挂阻塞；返回既有精确操作事实，不自动重放发布或创建执行。认证 HTTP 回归见 view-api 的 suspended publication 场景。

TaskHandle.withdrawPause 在应用能力表显式注册为 async，保留原 requestId、expectedEpoch 与错误码。公开内核 API 的新增方法必须同时检查远程能力表；通用 RPC 编码器不通过反射自动开放所有方法。

原生 HarnessClient 的 queryCommand/commandCatalog/readCommandOutput 是只读查询；HarnessConversationPort 的 queryCommand/reconcileQuery 需要保存报告，属于独立 async 操作，不等待发送 tail。reconcileControl 与原输入回执分开，输出读取不改变执行接纳或草稿。能力表与真实 RPC 回归一同维护。

FileSystemView 是带独立 dispose 的文件能力，RPC 通过独立类型显式保留其释放方法及 openFile 本地投影；普通 IFileSystem 不自动获得生命周期权限。SessionRepository.openAttachments 的返回值必须可经真实 RPC 释放，释放后仓库和底层 VFS 继续可用。

- v15 的 Session 历史按 Session/分支分别保留有界基线，回到旧会话与自己的最新基线比较；大于 64 KiB 的数组补丁整段同步。超过 64 KiB 的 SSE 通知通过认证的 GET 读取准备好的响应。可恢复通知随流保留有序事件与目标身份，临时包被淘汰后用目标身份补读已发布快照。其他通知仍沿用视图过期恢复。恢复禁止重执行绑定或写命令。

- v15 的字符串补丁支持 append/splice，splice 使用经过范围校验的 UTF-16 索引并保留版本前置条件；中间小修改不重传完整正文，数组补丁超过 64 KiB 时整段替换。

ISeqFileOperations 显式公开 setEntry/setEntries/deleteEntry 写操作，供授权文件视图保存插件状态；保留 files/settings 失效域和服务端路径权限检查。真实 RPC 回归见 http-app 的 cloze-storage-rpc。

RPC close/dispose/release/return 在调用资源释放前建立关闭围栏；后台快照跳过关闭中的能力，已开始的快照若与同一能力的关闭竞争则丢弃。只有正式成功才退休句柄；失败撤销围栏并恢复失效通知，普通快照失败继续保留具体错误，正常关闭不得使整条应用连接失效。回归见 app-shell 的 rpc-closing-capability。

HTTP 关闭回执可能先于包含旧资源引用的 SSE 快照到达。解码快照字段时仅丢弃引用已知退休句柄的字段，继续应用该帧的其他状态；未知引用仍报告协议错误，已退休句柄仍拒绝调用。回归见 http-app 的 view-update-errors。
