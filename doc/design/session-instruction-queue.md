# Session 指令队列

本地 Chat / Agent 与远程原生 Session 在执行时仍可发送后续指令。后端先持久接纳，当前轮历史提交完成、Session 打开且无运行任务、待交互任务或待清理副作用时自动发送下一条。页面只展示与编辑队列，释放页面观察不停止仍存活的宿主。HTTP 宿主可在关页后继续执行；纯浏览器本地运行在重开后恢复队列。本地与远程使用独立 llm-ui 的 InstructionQueueView，支持正文编辑、排序、合并、删除、暂停与继续；队列接纳与调度均归宿主，不在浏览器自动重发。

## 模块与 C4

```mermaid
C4Component
    title Session 指令队列的前后端边界
    Container_Boundary(frontend, "前端 ui/llm-ui-adapter") {
        Component(input, "ChatInput", "DOM / TypeScript", "执行时保留发送和停止；确认接纳后清除本次输入")
        Component(panel, "InstructionQueuePanel", "DOM / TypeScript", "展示、正文编辑、删除、排序、合并、暂停与继续")
    }
    Container_Boundary(backend, "后端") {
        Component(commands, "Session 命令契约", "llm-session/contracts", "可序列化请求、队列快照及版本条件")
        Component(owner, "SessionInstructionRuntime", "llm-session", "Runtime 内唯一队列、串行入口、投影及跨视图通知")
        Component(queue, "SessionInstructionQueues", "llm-session", "统一持久接纳、CAS 领取、按身份收尾及恢复")
        Component(run, "SessionRunCoordinator", "llm-session", "既有对话准入、上下文与执行提交")
        Component(host, "ApplicationRuntime", "app-core", "共享执行占用、持有上下文、启动恢复、单写者授权")
        ComponentDb(storage, "Kernel shared records", "durable-kernel", "通用持久化与版本 CAS")
    }
    Rel(input, commands, "session.send", "应用命令 / HTTP RPC")
    Rel(panel, commands, "instructions.get / edit", "应用命令 / HTTP RPC")
    Rel(commands, owner, "所有视图提交至同一服务")
    Rel(owner, queue, "串行接纳与编辑")
    Rel(queue, storage, "conversation/instructions", "expectedVersion")
    Rel(queue, run, "就绪后提交，完成后确认指令 ID")
    Rel(host, queue, "启动恢复与生命周期所有权")
    Rel(queue, owner, "提交新版本")
    Rel(owner, panel, "向各视图发布同一版本", "既有观察通道")
```

模型协议、付费请求、Task 恢复与停止仍由既有执行链负责。队列不解析厂商协议，不在前端调度，不为该功能修改 Kernel 内部调度器。

## 发送与编辑

```mermaid
sequenceDiagram
    actor User as 用户
    participant UI as 输入与队列面板
    participant Session as Session 后端
    participant Store as Kernel 版本化存储
    participant Run as 既有执行协调器
    User->>UI: 当前轮执行时发送下一条
    UI->>Session: session.send（稳定 submission.id）
    Session->>Store: 先登记恢复索引，再 CAS 持久接纳
    Store-->>Session: 新队列版本
    Session-->>UI: 接纳身份及队列变更
    User->>UI: 删除 / 调整顺序 / 合并
    UI->>Session: instructions.edit（expectedRevision）
    Session->>Store: 校验版本与可编辑状态，CAS 写入
    Run-->>Session: 上一轮历史已提交，释放运行占用
    Session->>Session: 检查 Session / Task / 副作用 / 分支
    Session->>Store: CAS 领取队首
    Session->>Run: 使用持久请求；此时读取最新历史
    Run-->>Session: 携带原指令 ID 收尾
    Session->>Store: 确认完成并移除对应指令
    Session-->>UI: 新快照；继续取下一条
```

- 队列属于 Session；指令捕获入队分支、用户选择的 Agent、覆盖参数、执行意图和附件元数据。历史头在实际执行时读取，不能在入队时固定旧历史。密钥与完整 Provider 配置不写入队列；实际执行重新校验配置与权限。
- `session.send` 始终返回稳定的指令 ID。空闲和繁忙使用同一接纳入口：先持久记录请求、摘要和回执，再领取并调用既有运行协调器。空闲首条在持久写入前只校验配置，不调用模型；持久化失败不启动付费执行。UI 读取权威队列确认接纳位置，不把未执行指令伪装为历史轮次；仅有当前 dispatching 指令时隐藏队列面板。
- 新指令首次领取时由宿主分配 `invocation.invocationId`，与 `dispatching` 状态同次 CAS 持久保存，先于根 Task 和付费调用。接纳入口只复制公开字段，不接受调用方注入 Invocation 或冻结连接/Flow 计划。恢复保留原领取身份；旧持久记录允许缺失身份，不能为核对未知结果补建新调用。根任务 labels 与 `Round.executions[].invocation` 沿用已领取身份，指令 ID 仍用于队列及提交去重，不充当原生上下文 binding。
- `session.instructions.get` 是只读命令。`session.instructions.edit` 接受 `expectedRevision` 和 `update / remove / reorder / merge / pause / resume / retry`。旧版本或已被领取的指令返回冲突，不覆盖服务器状态。
- `reorder.ids` 必须恰好包含全部 pending 指令。`merge.ids` 必须是相邻 pending 指令，且分支、Agent、执行意图与覆盖参数相同；按当前队列顺序用空行连接正文，合并附件，保留首条身份。
- 已领取指令不允许删除、排序或合并。面板的暂停只停止续发；停止当前执行会先暂停后续队列，再调用既有取消链。上一轮确认执行失败后，错误保留在原轮，按当前顺序继续下一条，不重试失败轮。旧版本因执行失败暂停的本地队列，在同分支接纳新的用户消息且队列全为待发送时恢复。重复提交、手动暂停、停止、分支变化、准入拒绝和结果未知均不触发这一恢复。
- 单条至多 1 MiB，队列至多 100 条、4 MiB；保存最近 256 个接纳身份与内容摘要。摘要滑出窗口后仍核对在队指令的原始身份。队列共享记录仅保留最新快照，收尾只确认当前已派发或待核对的队首。集中唤醒合并检查，读取期间收到的通知保留一次后续检查。同身份同内容返回原接纳结果，同身份异内容拒绝；删除、合并和完成后的近期重试不会重新添加已处理指令。
- 有界回执之外不承诺无限期去重。UI 对失败提交保留原身份与已上传附件引用，重试不重新分配身份；队列不会自动重试付费调用。
- 新 Round 保存原始请求摘要，近期回执被淘汰后仍可核对保留下来的历史。历史中已有相同身份但没有可信摘要时拒绝自动接纳，要求检查历史；不能仅凭 ID 把不同正文当作成功。摘要在宿主补充分支模式、默认连接和附件存储名之前计算，合并后保留各原始接纳回执。

## 并发、恢复与诊断

ApplicationRuntime 为所有 Session 视图注入同一个 `SessionExecutionActivity`，由它持有唯一 `SessionInstructionRuntime`。视图只登记执行上下文端口和观察者，不各自创建队列、发送串行表或权威投影。统一串行入口覆盖所有视图的接纳、编辑、领取和收尾；运行占用从异步准入前保持到历史收尾后。队列收尾必须确认原指令 ID，不能用“当前队首”代替。持久领取继续依靠 CAS，跨宿主写入沿用 Session 单写者租约。退出先关闭共享入口并排空持久写入，再释放视图和 Kernel。

附件使用稳定的提交身份及序号生成上传存储名，Markdown 标签保留原文件名；宿主在接纳前另存含 SHA-256 的内容快照，队列保存 `content={sha256,bytes}`。原始请求摘要保留上传引用及调用方内容预期，运行时 Blob 在计算该摘要前补上内容身份；宿主快照名不改写原摘要。已有同名同内容写入可核对成功，不同内容拒绝，后续上传不能覆盖排队内容。RPC 对同一观察回调按调用顺序完成编码和传送，防止较大的队列快照被后来的流式事件超越；普通查询及独立回调继续并行。

队列保存在 Session 的 `conversation/instructions` shared record；版本来自 Kernel 的 shared version。`/var/lib/kernel/instruction-queues.seq` 索引未排空的 Session，先写索引再写队列，持久排空后再删除索引；删除索引失败只记录安全诊断，残留索引只会多一次冷读取。这样统一接纳不会使后续启动扫描所有历史会话。恢复用例位于 app-core/session，runtime 只负责调用与生命周期接线。启动先冷读队列，跳过已排空的记录，只为仍有指令的 Session 打开宿主上下文并释放观察租约，执行上下文仍由 Runtime 持有。处于待发送或正在接纳状态的上下文不会被闲置清理回收；队列排空或暂停且执行空闲后可释放。

收到执行结束事件时，只释放与指令 ID 匹配的内存占位。写权限检查通过后，如果首次读取队列失败，当前指令通过常规调度入口再唤醒一次，根据持久记录核对结果。过期事件不能释放新指令的占位，授权失败时不自动唤醒。

恢复时 pending 指令可自动继续。dispatching 指令若已有完成的 Round，则确认并继续；若任务仍在执行或清理，则等待；若没有可信的持久收尾，则保留为 uncertain 并暂停，不重发原请求。自动续发前还检查上一轮历史是否完整，缺少结果时保留失败原因并等待处理，避免用不完整上下文继续执行。

聊天区复用队首观察和当前分支的执行摘要。模型回复中断（`LLM_INDETERMINATE`）时，标题显示中断，输入区上方保留原因和操作提示，即使指令队列折叠也可见。执行结果未知时仍保留原任务的占位与取消入口。先核对已执行的工具，再停止本轮并按需重新生成。查看会话不会重新发送请求，重新生成可能再次调用工具并产生费用。

关键日志包含 `operation=session.instructions`、阶段、结果、错误分类、Session/指令身份、队列版本、数量和耗时，不记录正文、完整参数、附件内容或凭据。前端保留错误原因，发生版本冲突后读取最新队列，不自动重放编辑命令。

验证覆盖 `llm-session/__tests__/instruction-queue.test.ts`、`app-core/tests/instruction-queue.test.ts`、`app-shell/tests/instruction-queue-panel.test.ts` 与输入就绪测试：持久 CAS、跨视图串行、关闭页面后续发、前一轮历史、删除/排序/合并、去重、失败及未知结果、界面转义和迟到响应。

## 远程原生 Session

Cells 原生队列由节点私有队列表及 worker 维护，`cells-driver/harness` 的 `HarnessInstructionRuntime` 通过 journal 的 instructions 端口提交命令。`HarnessRecovery.instructionQueue` 是组合读取的投影；具备节点队列端口时，app-core 的 `RemoteConversationStore` 写入客户端恢复元数据始终排除该字段，不以快照中的 owner 标记决定写权限。旧客户端队列只在登记绑定时由 Cells 迁移；无节点端口的旧 journal 仍沿用原 CAS。入队冻结文字、附件、原生模型/推理选择和命令种类；最近 256 个接纳身份保存原始内容摘要，编辑和合并不改变原始接纳回执。快照仅投影附件名称，不回传排队附件正文。支持 100 条、单条 1 MiB、整队列 4 MiB。

`enqueue` 返回持久接纳事实，`editInstructionQueue` 接收显示的 `expectedRevision`；正文编辑捕获开始编辑时的版本，后续通知不升级该写入条件。原生斜杠命令沿用原命令端口，不作为模型消息发送；命令不能合并，也不能在编辑中切换消息/命令种类。派发前重新校验命令能力与模型选择。

命令目录以 `execution: query|serial` 区分并发查询与串行操作，`kind: prompt|action` 继续表达输入语义；旧节点缺少 execution 时按 serial 处理。query 直接走 command，不进发送队列、不恢复或接管外部 Session，可在 active 时查询状态；仍需新鲜观察、授权及明确回执。普通消息和 serial 命令共用队列。入队冻结定义 id/revision，用户明确编辑后重新绑定；执行时客户端与节点复验 expectedCommand，目录变化须报错，不能按旧名字执行新定义。

异步命令接纳返回 `status: running`，通过带 commandId/turnId 的 `harness/command/updated` 或确切原生 turn 终态确认完成。队列项单独持久保存自己的接纳回执；之后的状态查询不能覆盖它，也不能据无关 Session 空闲推断异步命令完成。观察快照的 scope/loaded 区分当前受控执行与外部历史，外部历史缺少进程证据时不宣称已经空闲。

app-core 的 `ConversationRegistry` 按项目、profile、Session、只读属性及授权指纹共享同一会话控制面；独立页面只持有视图租约。最后一个页面关闭时，未暂停的非空队列继续通过宿主的已有事件订阅和低频恢复推进；排空或暂停后可释放。宿主退出只关闭观察并保留持久记录；重开 Session 时恢复队列。当前不在宿主冷启动时扫描并主动连接所有远程队列。

原生空闲且无待答交互、未知回执时才能领取队首。派发接纳不代表模型完成；只有对应 turn 的终态证据，或原生空闲且对应助手消息已完成，才移除该指令并继续。AGY 等原生会话的 prompt 对应 turn 明确失败且会话空闲时，保留错误并继续下一条。取消或打断后暂停后续队列。未知结果保留原生 requestId 并核对 receipt，不能重放。明确拒绝后用户可重试，队列身份保持不变，原生执行尝试使用新 requestId，避免重放此前拒绝回执。原生 action command 的接纳和 handler 失败分别保留，失败暂停后续队列。

远程输入的冻结 submissionId 在发送前捕获。订阅可能先于发送响应确认接纳并清除草稿锁；发送回调必须用捕获的 ID 核对回执，不能读取已清空的 composer.submissionId 再把成功改成 unknown。队列的 acceptedIds 与实际 turn 回执分开；未执行内容显示在队列，不伪造已执行历史。

### 原生队列宿主入口

原生 Harness 队列由 Cells 持有，宿主通过 enqueue/editInstructionQueue 及修订 CAS 接入，不转换成已执行聊天消息。项目宿主复用同一 ConversationRegistry 控制器，视图关闭后保留可派发工作和未知控制/查询回执，暂停队列可按持久记录重新打开。转正不得清除后续草稿、队列、回答或未完成控制。RPC 显式开放队列方法；原发送响应悬挂时仍可接纳与编辑，队首派发期间仍消费原生观察。UI 草稿消费依赖持久接纳，由独立台账适配功能接入。

### 草稿身份与原生 Session 绑定

NestOS 分配并保持草稿的 conversationId，原生 Session ID 是独立的执行绑定。临时新会话也分配独立 UUID，不共享 `@new` 存储命名空间。打开、读取和保存输入不会创建原生 Session，也不冻结项目草稿的执行目标；首次修改意图持久化前，由宿主冻结项目、授权主体与 profile。首次发送创建原生 Session 后先持久保存 native→conversationId 关联，再提交输入。Kanban 已创建的 Session 通过同一适配入口绑定和观察，创建者不获得队列的覆盖权限。

原生创建成功但输入被拒绝时，保留原绑定和草稿，重开继续使用同一原生 Session。输入接纳后只清理对应版本的草稿；项目草稿在 begin 保存不透明输入摘要，转正时若输入已经改变，则把后续内容及附件作用域保留到新草稿。已绑定的节点恢复记录不会因空草稿而被清空。`llm-ui` 只消费宿主提供的展示与操作端口，不决定创建、绑定或队列所有权；远程恢复正文仍存于 Cells，NestOS 本机只保存身份映射及无正文恢复索引。

原生操作已经返回成功后，客户端绑定、队列登记或回执持久化失败只能产生结果待核对，不能把该原生操作改成 not-committed；恢复查询原 requestId，不再次创建或发送。失败日志记录阶段、稳定操作身份、Session ID、错误分类与耗时，不记录输入正文。

### 默认远程工作台的接纳等待

默认工作台直接用 ConversationControls 适配独立 InstructionQueueView，队列编辑不经过伪造的本地命令总线。持久队列接纳通知可以先于 enqueue RPC 回复结束当前输入等待，原 RPC 的迟到成功/失败只结束原调用。文字与附件仍按冻结修订消费，不覆盖等待期间的新草稿；视图销毁解除订阅和等待，不自动取消原生操作。独立 ChatView 通过 OperationLedger 接入属于后续单独迁移。

### 独立 ChatView 的原生台账

原生适配器把队列 acceptedIds/submissions 和原提交回执投影到同一 OperationLedger，持久接纳可释放尚未返回的旧发送。UI 仅在 canQueue 为真时调用 enqueue，首轮和未声明排队的端点继续 send；两者都传递稳定 operationId。队列本身不生成历史气泡，真实 turn 到达后按同 conversation、提交身份及 turn 关联，action 命令不占用用户提问。新草稿与旧传输结果分别处理，迟到成功或失败均不消费下一条输入。

### 独立原生视图的队列编辑区

createNativeChatView 经工具栏挂载同一 NativeInstructionQueuePanel，绑定 read/edit 最小端口；队列编辑携带显示修订，原发送悬挂不阻塞。工具栏保留宿主挂载、更新和销毁回调，视图隐藏后禁用队列操作，恢复时重新应用 canQueue，重复销毁共享同一 Promise。队列编辑不生成 Submission 或用户历史，迟到结果按原视图代次处理。

## 本地工作台的附件草稿恢复

输入编辑状态归 UI；Session 只保存不透明的分支草稿引用和 OperationLedger，不解释浏览器 File 或维护第二份执行状态。附件二进制复用已有 Session assets；项目首次草稿与原生兼容草稿复用宿主附件端口。DraftFilesCodec 统一处理这三条路径的引用、摘要校验及逻辑 File 身份，不增加存储服务。

```mermaid
C4Component
    title 附件草稿持久化与原提交核对
    Container_Boundary(ui, "llm-ui-adapter") {
        Component(input, "ChatInput", "编辑状态", "正文、参数、附件与草稿 token")
        Component(state, "StateManager", "保存协调", "捕获分支快照；发送前等待保存")
        Component(codec, "DraftFilesCodec", "文件编解码", "稳定 File 身份及内容校验")
        Component(send, "SendMessageCommand", "提交与核对", "冻结请求和匹配草稿证据")
        Component(ledger, "OperationLedger", "既有 UI 台账", "提交前持久登记；接纳后消费")
    }
    Component(store, "Session UIState / assets", "已有持久化", "分支引用、操作台账与不可变文件")
    Component(session, "Session 队列与回执", "执行准入", "按原冻结请求只读核对")
    Rel(input, state, "提交编辑快照；派发前 flush")
    Rel(state, codec, "编码或恢复文件")
    Rel(codec, store, "保存或读取字节并核验摘要")
    Rel(state, store, "保存所属分支及 token")
    Rel(send, ledger, "冻结请求及草稿证据")
    Rel(ledger, store, "复用既有 operationRecords")
    Rel(send, session, "首次提交；未知时只读查询原操作")
    Rel(send, input, "接纳且证据匹配时消费")
```

持久引用包含逻辑文件 ID、内容 SHA-256、大小、类型、名称和修改时间；图片额外保存原图及处理参数。重开后重新构造的 File 保留逻辑 ID，Flow 上传先查询原上传回执。文件缺失、字节损坏或元数据无效须报具体错误，不能恢复为空附件或静默换一份内容。新日志仅记录操作、阶段、身份、字节量、错误分类及耗时，不记录文件名、正文或原始异常内容。

每份编辑意图具有持久 token；文字、目标、有效参数、可编辑设置或附件变化时更换。重新确认相同参数不算新意图；持久设置的更新时间与执行锁不算用户编辑。发送前等待当前分支草稿及文件保存成功，期间发生编辑则取消此次派发。失败保留输入，不能先执行后补存。

台账保存原 Submission 与草稿证据：token、原编辑正文、可编辑设置和有序文件摘要。恢复查询使用原请求，不重新上传或 Submit。接纳只清除 Session、分支、目标、参数、token 和文件证据仍匹配的草稿；异步核验后再次检查当前视图和文件引用。旧接纳不得清除同名同大小的新文件或后来的编辑。已接纳但清空写入失败时，重开根据同一台账再次消费匹配草稿。旧格式没有充分证据时保留输入供用户核对。

本机制保证发送前已确认保存的草稿恢复；普通输入仍沿用延迟保存，尚未确认写入的最后编辑不在此保证内。UI 台账现通过已有 Session 修订条件合并保存，同分支草稿通过编辑基线和显式恢复决策防止覆盖；操作记录的并集仍不用于合并正文。资产长期回收、原生上下文续接、独立子 Session 路由与函数调用视图按各自计划推进。

## 多视图操作台账的条件合并

多个视图不能各自覆盖整组 operationRecords。独立 llm-ui 的 `mergeOperationRecords` 提供纯合并规则：不同操作保留并集；相同操作的冻结 context、来源会话、输入及草稿必须一致；终态不可被 submitting/unknown 覆盖；矛盾终态或已确认消息身份冲突须报错。register/settle 在进入异步保存队列前复制实参。宿主持久化 save 可以返回实际保存的合并快照；库核对提议操作确实存在后发布，不再发布旧的本地提议。注册时发现已接纳、拒绝或未知的原操作，不再次派发 Chat/Flow 动作。

```mermaid
C4Component
    title 多视图台账的 UI 合并与 Session 原子条件写入
    Container_Boundary(ui, "展示与输入层") {
        Component(viewA, "工作台 A", "OperationLedger", "保存提议操作与回执")
        Component(viewB, "工作台 B", "OperationLedger", "独立视图与局部快照")
        Component(merge, "mergeOperationRecords", "llm-ui 纯机制", "校验冻结身份并保留终态")
        Component(persist, "OperationPersistence", "宿主 UI 适配", "读当前修订、合并、条件写入和丢回执核对")
    }
    Component(port, "SessionRepository / RPC", "既有 Session 端口", "compareAndSetUIState 独立方法")
    Component(store, "Session SeqFile transaction", "既有持久存储", "核对原修订与更新不透明 UIState 原子提交")
    Rel(viewA, persist, "保存本视图提议")
    Rel(viewB, persist, "保存另一个视图提议")
    Rel(persist, merge, "合并当前持久记录与冻结提议")
    Rel(persist, port, "先读取；携带 expectedRevision 条件写入")
    Rel(port, store, "同一事务检查并写入")
    Rel(persist, viewA, "返回实际已保存快照")
    Rel(persist, viewB, "返回实际已保存快照")
```

条件使用 Session 已有的存储 revision，不增加执行版本或状态库。后端仅检查修订，不识别 OperationRecord 的状态和业务字段；UI 也不因此取得 Kernel 执行权威。条件写入使用独立方法，旧宿主缺少该能力时明确拒绝，不能把额外条件参数交给旧 updateUIState 后假定它已生效。普通布局写入仍使用既有 patch；每个写入与修订检查在同一事务完成，冲突不写入也不发布成功通知。

修订冲突后只重读并重新计算 UI 台账合并，最多八次；不重新发送业务指令。写入回复丢失时，只读核对持久记录是否包含原冻结提议；确认成功可以返回实际快照，无法确认则保留错误及本地输入。日志只含操作身份、阶段、尝试次数、耗时和稳定错误分类。类型、真实两个工作台、认证 HTTP 条件写入及回执悬挂回归分别验收。

台账合并与同分支正文编辑是两个问题：多个视图编辑同一分支时，草稿写入及旧接纳触发的清空仍需核对持久草稿基线，冲突时保留本地输入，不能用台账并集拼接正文。F09d 的基线检查和显式恢复决策见下一节；子 Session 路由与调用组继续按原安排实施。

## 同分支草稿的编辑基线与恢复决策

草稿保存在现有 Session UIState 与附件目录。每个编辑器只保留自己读取过的分支草稿基线；保存时比较当前持久草稿与该基线，再复用 Session 原有修订条件写入。不同分支可独立保存，同分支发生正文、参数、目标或附件变化时拒绝陈旧覆盖，保留本地输入和 dirty 状态。原操作的接纳事实不授予覆盖另一视图草稿的权利。

冲突栏提供两个明确动作：加载最新已保存草稿，或以当前输入替换用户看到的冲突版本。替换仍核对该冲突快照；远端再次推进时更新提示，要求重新选择。加载附件期间发生新编辑、分支切换或视图隐藏时保留本地输入，丢弃迟到恢复。读取失败、损坏记录和缺少基线均明确报错，不转换成可覆盖的空草稿。恢复动作只改变草稿，不创建调用或重发原操作。

保存先完成草稿条件检查，再保存确实有修改的共享偏好；陈旧草稿不能顺带覆盖会话设置。普通关闭跳过未修改的配置，发送前额外核对已保存输入。台账与草稿共用 conditional-ui-state 的有界条件写入和未知写回执核对；各自的记录合并、草稿基线及恢复规则仍由适配层调用方提供。存储权威在 SessionRepository，展示组件不读写底层文件目录。

验证覆盖真实两个工作台的旧接纳清空、新正文与同名附件、显式替换及再次冲突、加载中的编辑与隐藏；服务回归覆盖不同分支并发、丢写回执、失败读取、无基线、损坏记录及安全日志。子 Session 路由、调用树、控制/上下文和产物能力按各自交付单元继续实施。

## 长时间无进展与手动处理

宿主为队首原执行提供只读 `observation`：最近执行活动时间、安全错误码和停止待确认标记。明确的执行阻塞立即显示红色“需检查”；宿主配置 30 分钟无执行进展后提醒。本地队列在领取时保存 dispatchedAt，按领取时间、任务更新时间和会话活动时间中的最新值计算停滞时长，排队时间不计入执行耗时。会话工具栏独立显示运行与排队数量，暂停、等待交互或未知结果保留对应提示。普通刷新及心跳不刷新执行活动时间，超时不推断失败、不取消、不重新提交。UI 只设置本地提醒定时器，不增加后台轮询；折叠状态也保留提示。

队首的“核对并恢复”使用原 Round、Task 和 Invocation 核对实际结果；已受理消息不显示为工具执行。“取消本次操作”需在同一队列版本再次确认。取消前在 Kernel Shared 中固定原任务及控制 epoch，并以稳定取消 ID 核对接纳回执；重试不改用新执行。取消接纳不等于停止完成，必须确认任务与后代的外部操作均已收尾才移出队列。后续消息保持原身份和顺序；取消收尾后暂停队列，由用户点击继续。执行失败且已确认收尾时按队列顺序继续，手动暂停仍然有效。会话链接由宿主提供，库不推断业务任务或原生资源路径。

本次源码验收（2026-11-09，基于 `a21a09f` 的修改工作树）：移动 WebKit、100 条指令、无后台负载，冷/热打开组件至可操作分别为 103/72ms，各 7 个 HTTP 资源请求，核对一次为 1 次逻辑命令；后续 99 条指令保持不变。该记录是组件命令端口场景，不代替完整工作台的端到端性能验收。Core/UI 性能回归矩阵通过。

若原操作只有初始化 journal、没有原生 create/fork/turn，也未取得该 binding 的控制权，取消按“未启动”确认；既有 binding 不变，不释放其他操作的控制权。取消失败向 UI 保留聚合错误内的安全具体错误码，不展示正文或原始内部异常。会话打开不是执行前置条件：prompt 到达队首后恢复原生 Session，控制命令通过持久执行身份直接处理。

未显式选择原生上下文时，NestOS 宿主在编译实际执行前按本 Session、分支、连接、目标与策略定位唯一保留的 native binding，并冻结其当前 revision/generation。连接目录身份一致时可沿用该 binding 原 Task 中经过摘要核对的连接快照；不以目录映射元数据更新为理由另建 Session，实际获取连接仍经过现有授权和路径校验。多个候选、策略不符或占用均报明确错误；用户显式的新建/恢复/分叉选择优先。独立 llm-session 仅提供可选 `resolveHarnessConversation` 端口，不内置宿主选择策略。

连接授权比较保留项目、服务、远程项目版本、principal 授权、挂载源、目标、alias 与读写权限；仅本机 remount 记录的 `mountId` 不参与授权等价比较。旧连接快照可在实际授权不变时继续使用，源目录、访问权限或 principal 改变仍拒绝，并记录 `harness.connection.validate-remount` 诊断。
