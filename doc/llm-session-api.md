# @nestos/llm-session — API 参考

`SessionCommand.ListTargets`（`session.targets.list`）只读列出 global Agent 和已发布 Flow 的 `RootTargetCatalog`，同 ID 的不同类型保持独立，坏定义通过 issues 隔离。`SessionCommand.Submit`（`session.submit`）接收 `SubmissionRequest`：`target`、可选 `expectedTarget/expectedSessionId/expectedBranch`、`source`、已准备附件和稳定 `submission`，复用现有 Session 指令队列。宿主核对实际 Session、目标版本及摘要后冻结定义、连接与默认参数；调用者不能注入预编译计划或 Invocation。普通 Agent 只接收其支持的输入，独立 Flow 不解析或伪造 Agent 定义。

参数表单确认后使用 `source: {kind: 'arguments', value}`，可选 `presentation.text` 仅保存原编辑文字用于历史，不参与 Flow 参数解析；composer 来源禁止提供另一份 presentation。`Round.callInput` 保存来源及接纳参数，`Round.target`、根 Task 标签与 SessionGroup 投影保留实际目标。结构化队列编辑使用 `update-input` 和展示时的 revision，按原冻结计划重新校验；未定义合并策略的 arguments 调用不能通过拼接文字合并。

`SessionCommand.GetSubmissionReceipt`（`session.submission.receipt`）接收原冻结的 `SubmissionRequest`，必须带已有 `submission`。它核对 Session 归属与原始摘要，从既有队列接纳记录或真实已提交历史返回 `{operationId, status: 'accepted' | 'unknown', evidence?: 'queue' | 'history'}`。同 ID 不同内容返回 `QUEUE_CONFLICT`；当前目录失效或 Flow 后来改为 local 不影响原接纳事实的只读核对。查不到证据只代表 unknown，不代表未发送；查询不创建身份、不接纳输入、不编译、不恢复或派发执行。accepted 只证明接纳，不证明执行完成；条目被用户删除后仍可能得到 accepted。

`SessionCommand.HasCommittedSubmission`（`session.submission.committed`）继续只核对完整提交身份、执行引用及已提交历史索引，排队接纳不算已提交历史。工作台将接纳回执结算到同一 `OperationLedger`，台账经已有 `ConversationUIState.operationRecords` 持久保存。参数草稿通过分支 `inputArguments` 保存同一 JSON 原文、修订与签名；`inputTarget` 保存目标。核对原请求不要求重新填写参数；迟到回执不能清除新文字、新参数、附件或另一分支草稿。

`SessionCommand.InspectSubmissionReceipt`（`session.submission.inspect`）使用相同 `SubmissionRequest/SubmissionReceipt`，但强制要求 `expectedSessionId`，无需绑定视图。它先确认 Session 存在及提交归属，再通过 Kernel inspect 和历史读取核对，不调用 bind/open/create/recover，不唤醒队列，不改变当前其他 Session 的绑定；未初始化 Kernel 存储返回 unknown，损坏或其他读取错误继续抛出。与绑定内 receipt 共用规范化、摘要及历史验证实现。目录、历史确认、receipt、inspect 均列入应用命令只读分类；未知命令仍按写操作处理。

新提交的 `expectedBranch` 与当前分支不符时返回 `QUEUE_BRANCH_CHANGED`；该检查在原接纳身份核对之后，因此切分支后仍可核对原提交。字段进入原始摘要，但缺省时保留旧摘要算法，不补造历史分支身份。本地项目首次草稿也使用此入口和已分配的 Session UUID；远程原生草稿的完整迁移仍待实施。

Agent 可声明 `execution: {kind: 'flow', flowId, revision?, parameters?, connectionBindings?}`，通过普通发送入口运行内部注册的 Flow；省略修订号时跟随最新已发布版本。`ExecutionOverrides.flowParameters/flowConnectionBindings` 为本次覆盖，提示词通过 `DagRunSpec.input.prompt` 传入。接纳队列时冻结 Agent、所选定义及外部依赖，既有请求不受后续文件删除影响；新请求检查只读 `availability`，被引用文件缺失时拒绝且不回退默认助手。资源可用性由宿主通过 `VFSAgentService.configureFlowAvailability` 注入，具体交互、版本与归档见 [Agent 引用内部 Flow](design/flow-invocation-composition.md#agent-引用内部-flow)。

会话 Flow 与 Flow Agent 的新指令在 `flowBinding.plan` 持久保存预编译图及引用身份快照；派发时补入当前历史并复验连接，不重新选择定义或模型。计划摘要损坏会拒绝恢复，无计划的旧队列保持兼容。可用性检查按 Flow ID/修订缓存，资源事件失效，读取单个 Agent 只等待相关绑定；正式准入独立执行。静态引用的 Skill 初始上下文也使用已接纳版本，工具发现与运行授权仍由现有执行链负责。

`FlowInvocationService` 提供 `session.flow.invoke` / `session.flow.invocations`：以 `sessionId + requestId` 幂等启动固定 revision 的独立 Flow Run，同一 Session 可并行调用，调用意图和根 Task 引用持久化，结果不会推进普通对话的 branch head。`SessionCommand.CreateFromFlow` 的 `invocation: true` 直接创建调用；未指定时保留旧 Flow Session 路径。恢复与 UI 交互边界见 [Flow 调用与组合](design/flow-invocation-composition.md)。启动恢复先用上述标记筛出候选 Session：标记存在且不含该 Session 时完全不做 `listShared` 探测；先按标记写入、后写调用记录的顺序保证标记故障只会多扫一次，不会漏恢复。

新独立 Flow 调用在原记录内持久保存 ULID invocationId，根 DagRunSpec.invocation 携带同一身份。requestId 继续表示提交去重；丢回执、恢复或并发接纳复用原调用和根任务。用户再次运行使用新 requestId、新 Invocation，可携带 retryOfInvocationId/retryOfSessionId；宿主验证原调用已具有真实根任务终态，跨 Session 只接受目标会话的持久 parentSessionId。旧记录使用纯函数 flowInvocationId(record) 得到确定性 legacy 别名，读取不迁移或重新分配身份。调用入口只接收请求字段，不能注入 invocationId、根任务、定义或预编译图；记录与实际根身份冲突时拒绝核对或启动。普通 Agent、Flow Agent 队列及全部子调用的同一身份模型仍在统一执行设计中继续迁移。


`session.flow.invoke` 可显式传入 `execution: 'child'`：输入 `sessionId` 表示调用来源，宿主幂等创建并准备子 Session，在子 Session 中接纳一次 Invocation。父级记录返回 `executionSessionId` 指向执行所属 Session；子级记录保存 `callerSessionId`，父级引用与子级执行共用同一个 `invocationId` 和真实 `rootTaskId`。查询根 Task 必须使用 `executionSessionId ?? sessionId`。这些关联是宿主字段，调用者不能通过请求注入。目的地属于请求身份的一部分，同一 requestId 不能从当前 Session 改为子 Session 或反向切换。

父级先固定根发布修订、来源材料和解析实参，保存的是路由意图；子级在实际接纳前固定编译计划。调用接口只有在原根 Task 得到确认后才成功返回，创建子会话的成功不等于执行已接纳。重启与丢回复沿原父意图、子会话创建身份及子调用核对，不新建另一个调用。组织关系不传播控制、队列或完整聊天上下文。普通调用不传 execution 时继续原 Session；工作台默认独立调用及函数卡片尚需迁移，见合入计划 F16。

`ContentTransferService` 提供显式材料传递：`session.content.capture({sessionId})` 固定当前分支的可见文本和已完成 Flow 输出；`session.content.resolve({sessionId,captureId,selection})` 准备消息选择或摘要；`session.content.create-child({sessionId,requestId,title,transfer?})` 幂等创建独立子会话并准备执行存储。`FlowInvocationInput.inputSources` 按参数名引用 `{sessionId,id}`，准入核对实际参数后保存完整 `inputTransfers`。`SessionCreation.initialContext` 与身份同事务创建且不可变；Context 装配将它作为显式材料，父子关系本身不继承聊天历史。摘要由可选 `ConversationSystemOptions.summarizeContent` 宿主端口注入。来源、预算及界面边界见 [显式内容来源与独立子会话](design/flow-invocation-composition.md#显式内容来源与独立子会话)。

宿主可通过 prepareSessionExecution 在子会话元数据已保存后、执行恢复写入门之前准备 Kernel 存储。app-core 复用 createSessionExecutionPreparer，先取得元数据写租约，再打开或创建同一身份的执行存储，随后经过 canWriteSession 的恢复门；避免新子会话尚无 Kernel 记录就尝试恢复。拒租不会触碰执行存储，准备与后续调用各自保留具体阶段诊断。

> 用户可见的会话语义 + 持久化：Session 生命周期、Round/Branch、SessionRepository（会话目录持久化）、RoundLog、SessionEventBus、UI projections、Durable Conversation。同时是上层装配入口：`initializeConversationSystem()` 统一注册 `llm.chat/agent/plan` 与 `flow.*` Programs 并装配 CommandBus/DAG。公共 API 从 `@nestos/llm-session` 根导出；少数内部工具（`RUNTIME_KEY`、`ulid`/`extractTimestamp`、`log`、`ContextProfileStore`、`VFSEntityStore`、`SessionFolder` 类型）仅按源码路径可用。

**依赖方向**：`llm-session → llm-flow → llm-tasks → durable-kernel`（本包 re-export `@nestos/llm-flow` 全部 API）。

## 目录

- [装配入口：initializeConversationSystem](#装配入口)
- [会话管理：SessionManager](#会话管理sessionmanager)
- [会话核心：CommandBus / ExtensionRegistry / 插件](#会话核心)
- [持久化：SessionRepository（ISessionRepository）](#持久化sessionrepository)
- [Round：RoundLog / RoundGraphService / RoundOperations](#round)
- [分支：BranchService](#分支branchservice)
- [状态与事件：SessionState / SessionEventBus](#状态与事件)
- [服务：VFSAgentService / PromptHistoryService / AgentResolver](#服务)
- [Kernel 存储桥接：SessionDirectoryStorageResolver](#kernel-存储桥接)
- [Durable Projection：DurableConversationProjection](#durable-projection)
- [工具函数](#工具函数)
- [源码结构：文件与路径](#源码结构文件与路径)

---

## 装配入口

```ts
interface ConversationSystemOptions {
    agentService: IAgentConfigService;
    sessionEngine: ISessionRepository;
    promptHistoryFiles: IFileSystem;              // prompt 历史的文件系统
    kernel: Kernel;
    flowStore: FlowStore;                        // 独立 flows 模块的工作流存储
    resolveSessionContext?(sessionId: string, userMessage: string): Promise<{
        projectInstructions: string; skillInstructions: string; skillIndex: string;
    }>;
    resolveTools?(sessionId, allowedIds): Promise<{ definitions: ToolDefinition[]; externalIds: string[] }>;
    retrieveMemory?: ConversationRunCoordinatorOptions['retrieveMemory'];
    dagPlugins: DagPluginCatalog;
}

interface ConversationSystem {
    sessionManager: SessionManager;
    commandBus: CommandBus;
    dag: DagCommandService;
}

async function initializeConversationSystem(options: ConversationSystemOptions): Promise<ConversationSystem>;
```

装配流程：初始化 services（`agentService.init()` / `sessionEngine.init()` / 实例 `PromptHistoryService.init()`）→ `registerDurablePrograms(kernel)` 注册 Programs（`llm.chat/agent/plan` + `flow.value/human/aggregate`）→ 创建 SessionManager → 用 `new FlowDefinitionStore(flowStore, dagPlugins)` 装配 CommandBus + DagCommandService → 激活插件（session/vcs/history）。

---

## 会话管理：SessionManager

`SessionManager implements ISession, SessionQuery` —— 会话门面，UI 主要入口。`ISession`（`llm-session/contracts`）：`signal(s)` 入站 + `events()` 出站事件流（Unix 进程模型）。

```ts
class SessionManager implements ISession, SessionQuery {
    signal(s: Signal): void;
    events(): AsyncIterable<AgentEvent>;

    // 会话绑定（会话 id ↔ 运行时）
    async bindSession(sessionId: string): Promise<SessionSnapshot>;
    unbindSession(): void;
    getCurrentSessionId(): string | null;
    getSnapshot(): SessionSnapshot;
    getSessions(): SessionGroup[];
    getStatus(): SessionStatus | 'unbound';
    isGenerating(): boolean;

    // 消息
    async sendMessage(
        text: string, files: ChatAttachment[], agentId: string,
        overrides?: ExecutionOverrides, origin?: SessionOrigin,
        historyPolicy?: HistoryPolicy, sendIntent?: SendIntent,
    ): Promise<string>;
    abort(): void;

    // 编辑/权限判定
    canRegenerate(messageId): { allowed: boolean; reason?: string };
    canDeleteMessage(messageId): { allowed: boolean; reason?: string };
    canEdit(messageId): { allowed: boolean; reason?: string };

    // 上下文模式（round 级 include/exclude）
    async setContextMode(roundIds: string[], mode: 'include'|'exclude', scope?: 'node'|'subtree'): Promise<void>;
    async getContextModes(roundIds: string[]): Promise<…>;

    // 事件
    onEvent(handler: (e: SessionEventEnvelope) => void): () => void;
    onGlobalEvent(handler: (e: RegistryEvent) => void): () => void;
}
```

并发绑定由最后一次调用生效。旧绑定中未完成的请求以 `ABORTED` 结束，原绑定的 `events()` 迭代器随解绑关闭。迭代器输出平铺的 Agent 事件，`onEvent` 保留含 payload 的会话事件。实时迭代器积压超过 1024 条时报 `EVENT_STREAM_OVERRUN`，消费者应重建订阅并补读快照。分支切换重新解析共享 Round 的分支内容。详见[并发与历史压力验证](design/llm-session-performance.md)。

**装配**：使用 `initializeConversationSystem(options)` 返回的实例和异步 `dispose()`；低层使用 `new SessionManager(engine, agentService, options)`，由持有者调用 `destroy()`。单例工厂与 getter 已删除。

**项目草稿来源**：首次提交可携带 `SendIntent.submission = { id, source: { kind: 'project-draft', ownerId: projectId, id: draftId } }`。Session 层将 `submissionId` 用作该 Round 的身份，并将来源保存到 `Round.submission`；历史提交完成后的 `execution_task_projected` 同时携带该来源。应用层验证持久 Round、执行引用和历史索引后，事务性地记录草稿转正并补建下一份草稿。普通 `createSession` 不触发此流程，内存队列返回成功也不作为转正依据。生命周期、恢复及通知详见 [项目内的新会话草稿](design/vfs-session-browser.md#项目内的新会话草稿)。

**对话 / 执行模式**：`ChatSessionSettings.executionMode` 与 `ExecutionOverrides.executionMode` 使用 `ChatExecutionMode = 'chat' | 'agent'`；UI 默认 chat，Session settings 持久化该偏好。`SendIntent.execution` 的 agent 分支可携带 `mode`，优先于 overrides。发送准入前复制意图与覆盖参数，创建的 Task 在 labels 固定 executionMode。chat 剥离工作区工具，保留显式授权的客户端 WebSearch / Provider 内置搜索；agent 固定 llm.agent 与默认 50 次交换预算。未配置 `capabilityPolicy.toolIds` 时，宿主 `resolveHarnessToolIds(sessionId)` 提供已启用的 Read/Glob/Grep/Write/Edit/Bash；Bash 需要宿主注入 Shell。显式白名单（含空数组）优先，无可用工具时拒绝提交。工具仍受 Session 挂载与 external 审批限制；执行提示要求实际使用工具并按 Session 虚拟路径操作。无 mode 的旧 API 调用继续按工具自动选择程序；Flow 分支不消费该偏好。实现见 [direct-execution-mode.ts](../backend/llm-session/src/session/direct-execution-mode.ts)，完整调用链回归见 [harness-default-tools.test.ts](../backend/app-core/tests/harness-default-tools.test.ts)。

---

## 会话核心

`session.bind` 的响应通过可选字段 `boundBranch` 返回本次持久化同步所用的分支。重新激活标签页时优先使用 `view.manifest.currentBranch`，其次使用 `boundBranch`，两者均缺失时才补读清单。该字段仅代表绑定时刻，不能代替后续分支变更通知。

Session 指令队列由 Runtime 共享的后端服务持久接纳及自动续发；空闲和运行中的 `session.send` 均返回稳定指令 ID，持久写入成功后才进入执行。`session.instructions.get` 读取 `SessionInstructionQueue`，`session.instructions.edit` 使用 `InstructionQueueEdit.expectedRevision` 删除、调整顺序、合并、暂停、继续或重试准入失败的指令。各视图的 `SessionSnapshot.instructionQueue` 和 `instructions:changed` 提供同一版本读模型。状态、恢复边界及前后端 C4 见 [Session 指令队列](design/session-instruction-queue.md)。

### CommandBus

`CommandBus implements ICommandBus` —— 会话命令总线（slash 命令注册/分发；`DagCommandService.register(bus)` 与插件命令均注册于此）。

### ExtensionRegistry

`ExtensionRegistry implements IExtensionRegistry` —— 插件扩展注册表（`register()` + `activate({ commands })`）。

### 插件工厂

| 工厂 | 用途 |
|---|---|
| `createSessionPlugin(sessionManager)` | 会话生命周期命令 |
| `createVcsPlugin(sessionManager)` | 分支/版本控制命令 |
| `createHistoryPlugin(sessionManager)` | 历史/上下文命令 |

---

## 持久化：SessionRepository

`SessionRepository implements ISessionRepository`（`persistence/session-repository.ts`）—— 会话身份、历史文档与附件的唯一事实源。构造参数为根文件系统（`IFileSystem`）；存储布局与一致性约定见[会话数据仓库：SessionRepository](#会话数据仓库sessionrepository)。

```ts
class SessionRepository implements ISessionRepository {
    constructor(fs: IFileSystem);
    init(): Promise<void>;
    dispose(): Promise<void>;
    subscribe(listener: (change?: SessionRepositoryChange) => void): () => void;

    // 会话生命周期
    createSession(title: string, folder?: string | null, parentSessionId?: string | null,
        initialState?: ConversationUIState, creation?: {agentId?: string}): Promise<string>;   // 返回 sessionId
    ensureSession(id: string, title: string, origin?: SessionOrigin, folder?: string | null,
        parentSessionId?: string | null, creation?: {agentId?: string}): Promise<string>;

    // Manifest / 列表 / 删除
    getManifest(sessionId: string): Promise<ConversationManifest>;
    getLoadState(sessionId: string): Promise<SessionLoadState>;
    list(): Promise<ConversationManifest[]>;
    listSummaries(): Promise<SessionSummary[]>;
    walkSummaries(visit: (summary: SessionSummary) => boolean | void | Promise<boolean | void>): Promise<void>;
    listActiveRootWindow?(folders: string[], limit: number, before?: number): Promise<SessionSummary[] | undefined>;
    listSummaryPage(folder: string | null, options: {cursor?: string; limit: number; agentId?: string}): Promise<{items: SessionSummary[]; nextCursor?: string}>;
    deleteSession(sessionId: string): Promise<void>;

    // 文件夹
    listFolders(): Promise<SessionFolder[]>;
    createFolder(path: string): Promise<SessionFolder>;
    deleteFolder(path: string, recursive?: boolean): Promise<void>;
    renameFolder(from: string, to: string): Promise<void>;

    // Manifest / UI 状态 / 设置
    updateManifest(sessionId: string, patch: Partial<ConversationManifest>): Promise<void>;
    getUIState(sessionId: string): Promise<ConversationUIState | null>;
    updateUIState(sessionId: string, patch: Partial<ConversationUIState>): Promise<void>;
    compareAndSetUIState?(sessionId: string, expectedRevision: number, patch: Partial<ConversationUIState>, returnState?: true): Promise<SessionUIStateRevision | void>;
    getSessionSettings(sessionId: string): Promise<ChatSessionSettings>;
    saveSessionSettings(sessionId: string, patch: Partial<ChatSessionSettings>): Promise<void>;

    // 历史文档与附件
    readHistoryChain(sessionId: string): Promise<SessionHistoryChain>;
    readDocument(sessionId: string, name: string): Promise<string | null>;
    writeDocument(sessionId: string, name: string, content: string): Promise<void>;
    listHistory(sessionId: string): Promise<string[]>;
    writeAttachment(sessionId: string, name: string, content: ArrayBuffer): Promise<void>;
    openAttachments(sessionId: string): Promise<FileSystemView>;
    readSessionAsset(sessionId: string, name: string): Promise<Blob | null>;
}
```

**`ISessionRepository`**（`persistence/types.ts`）：上述契约接口。会话身份即 `<id>` 目录，不存在 UI 节点 ↔ 会话的映射 API；会话标题是 manifest 的 `title` 字段，经 `updateManifest()` 修改。

创建与恢复使用不同语义：`createSession` 在事务中预占存储身份，已有 ID 返回 `EEXIST`；`ensureSession` 幂等沿用已登记位置，未登记的中央会话优先保留原位置，安装项目 resolver 不会复制旧会话。读取始终核对持久存储索引，不使用实例启动时的“存在项目存储”标志。`validateProjectSessions(directory)` 是只读预检，项目创建及旧目录接管在写项目身份前调用；`indexProjectSessions` 在同一事务先验证整批目录名、manifest ID、已有位置与迁移状态，再发布索引。重复身份返回 `ECONFLICT`，包含 ID、登记路径和候选路径，不自动覆盖或删除副本。中央迁移和恢复也必须核对来源仍是登记位置，拒绝用过期来源重置索引。正式导入继续分配新 Session ID。

`SessionRepository` 构造函数第三个可选参数接受实例级 logger。存储扫描、身份校验、迁移意图、目录传输、附件复制、索引提交及恢复记录 `session.storage` 事件，包含 operation、operationId、stage、outcome、durationMs 和安全错误分类。重复身份额外记录 sessionId、registered、candidate；迁移及恢复通过稳定 moveKey 关联。日志不写 manifest、历史、附件正文或原始异常；实际 HTTP 运行时输出到 runtime 日志，独立仓储默认静默。

`listSummaries()` 是导航专用读取：每批最多 64 个 Session，使用跨文件 `getEntriesMany` 只读取 `session.seq::session`，返回 `SessionSummary`（身份、标题、摘要、来源、时间及组织关系），不读取 history index，也不返回分支、草稿和 UI 状态。缺失 Session 记录跳过，身份/版本错误仍拒绝。已完成且包含助手消息的 Round 写入时，在同一事务更新 `lastResponseAt` 及导航索引。旧会话缺少该字段时保留未知，侧栏读取无需访问历史正文。摘要不证明历史完整；打开会话时仍由完整读取校验历史。该能力在 `ISessionRepository` 上可选，旧实现回退 `list()`。Session browser、项目导航和家族选择均使用摘要；完整编辑、导出及恢复保留原接口。

`SessionRepositoryChange` 为 `{ kind: 'session' | 'ui-state'; sessionId?: string }`。纯 UI 状态保存通知 `ui-state`，sidebar 不因此重新枚举；旧实现不提供事件参数时仍按普通变更处理。manifest 更新只读写受影响的记录，UI 状态不触碰 history index；相同内容不增加 revision、不写记录、不通知。比较和分支草稿合并仍在持久事务内完成，不使用跨加载的状态缓存。

---

附件接纳通过 [attachment-integrity.ts](../backend/llm-session/src/session/attachment-integrity.ts) 在现有 Session 附件目录保存不可变内容快照，`ChatAttachment.content` 记录 SHA-256 与字节数。宿主核验客户端预期，队列派发和 Context 消费再次核验；缺失、读失败、内容不符及写入未确认分别报错，不跳过附件。`writeAttachment` 同名同内容幂等，同名不同内容拒绝。原始 `submissionDigest` 与后续快照名分开保存，旧引用没有摘要时保留兼容读取，不宣称已冻结旧内容。Round 持久消息只保存引用、MIME 和内容身份，经宿主物化后才进入模型请求。普通 Agent→Harness 现支持经内容核验的 UTF-8 文本及 PNG/JPEG/WebP 内联附件，实际发送前按目标正向能力与原生限制校验；宿主装配模式发送选定历史，显式检查点 fork 仅发送本轮增量附件。通用文件的授权工作区传输及远端产物导入仍待接通。

## Round

### RoundLog

`RoundLog implements ILog` —— round 级消息日志（VFS 持久化）。

```ts
class RoundLog implements ILog {
    get(key: string): ChatMessage[] | null;
    set(key: string, messages: ChatMessage[]): void;
    invalidate(ref: Ref): void; invalidateAll(): void;

    // Ref（分支引用）管理
    create(name: string, at: RoundId): Promise<Ref>;
    move(ref: Ref, to: RoundId): Promise<void>;
    delete(ref: Ref): Promise<void>;
    list(): Promise<Ref[]>;
    refs(): RefStore;

    // Round 追加/折叠
    async append(ref: Ref, round: Round): Promise<RoundId>;
    async appendExpected(ref: Ref, round: Round, expectedHead: RoundId | null): Promise<RoundId>;
    async fold(ref: Ref, strategy?: AssemblyStrategy): Promise<ChatMessage[]>;
    setEventListener(fn: (event: RoundLogEvent) => void): void;
}
```

**辅助**：`roundToProjection(round, roundId): RoundProjection`、`hasEffectiveAssistant(round): boolean`。

**助手占位投影规则（2026-09-11 第六十一/六十二轮）**：chat round 若没有 assistant 输出，`roundToProjection` 仍会按以下规则投影助手占位，否则转写会以用户消息结尾，下一次发送被 `Cannot send consecutive user messages` 拒绝：
1. 终态（`failed`/`cancelled`）且有用户输入 → 投影 `failed`/`aborted` 占位（含 `error`）；
2. **已记录 execution 但仍为 `running`/`pending`**（拥有它的宿主已消失）→ 投影 `running` 占位，`SessionRegistry.getSnapshot().interruptedAssistantId` 据此提示「上次执行未完成」；重新执行前必须核对原 Kernel 任务，仍活动或未知时拒绝新调用，不能凭历史占位推断原任务已停止；
3. `waiting`（等待人工输入）与从未启动过执行的 round 保持仅用户消息。
回归：`backend/llm-session/__tests__/failed-round-projection.test.ts`（7 通过）与 `ui/app-shell/tests/host-restart-inflight.test.ts`（真实本地存储 + 永不回包模型，宿主在运行途中退出后重开：转写以助手占位结尾、`interruptedAssistantId` 存在、新消息不再被拒）。

### RoundGraphService

Round DAG 图服务（加载/保存 manifest + 依赖图）：

```ts
class RoundGraphService {
    setEventListener(fn: (event: RoundLogEvent) => void): void;
    async loadManifest(): Promise<RoundManifest>;
    async saveManifest(manifest: RoundManifest): Promise<void>;
    async append(ref: Ref, round: Round, expectedHead?: RoundId | null): Promise<RoundId>;
    // …
}
```

**`RoundGraphError`**：图操作错误（`code` 标识具体规则）。

### RoundOperations

`class RoundOperations` —— round 业务操作（sendMessage 执行、regenerate 判定）。`hasRegenerateAssistant(...)` 辅助。

Chat/Harness 重跑沿用 regenerate：已有执行时创建替代分支、新 Round、新 Invocation 和新 Task，保留原历史和 Task；空助手结果同样保留，只有从未执行的草稿可原位填充。重跑从真实 Kernel 根终态验证来源，保存 `retryOfInvocationId/retryOfSessionId`；原任务活动或身份冲突时拒绝。工具重新执行，使用当前文件状态，不自动撤销文件修改。顶部与会话右键入口选择当前分支最后一条用户消息，消息旁入口可选择指定轮次；执行模式由 UI 固定后传入 overrides。`SessionRunCoordinator` 在执行结束后等待 `refreshSession` 同步持久 Round，再发布终态，避免刚完成的临时消息缺少轮次索引而无法立即重新生成。相关真实工具回归见 [harness-default-tools.test.ts](../backend/app-core/tests/harness-default-tools.test.ts)，成功/无正文失败后的新身份与历史不变回归见 [instruction-queue.test.ts](../backend/app-core/tests/instruction-queue.test.ts)。

`InvocationIdentity` 来自 llm-flow 纯契约。Session 队列在领取前持久分配身份，直接根任务 labels、Flow 根快照及 `ExecutionRef.invocation` 使用同一身份；调用方不能通过 `session.send` 注入该身份。`RoundProjection.execution` 与 `SessionGroup.execution/invocation` 为只读关联，不另建调用状态权威。`attachExecution` 在写入后发出含 execution 的 `round:updated`，运行协调器将此关联应用到已有历史投影并发出 `message:updated.execution`；正文与终态仍按既有刷新链投影。老记录缺少身份时可读，重新运行通过确定性的旧 Task 别名保存来源，不在读时迁移存储。

普通 Harness Agent 的直接 Task 输入保存宿主装配 provenance：messages 为实际 canonical 消息，contextSnapshot 为同一快照的其余字段，context.input 引用该 ID/摘要；不依赖未持久化快照 ID 推断实际输入。new 会话创建独立 binding 并返回 contextBinding。可通过 ExecutionOverrides.harnessConversation 显式选择已确认源 binding 的 fork（sourceBindingId、expectedBindingRevision、expectedGeneration、checkpointRef）；队列冻结该选择，派发验证来源与兼容性后按 checkpointFork 能力精确复制，并只发送本次增量 prompt。非直接 Harness 目标拒绝该覆盖，创建后边界验证失败保留引用且不发 turn。严格原 thread 续接、UI 绑定选择与 Flow worker 全部接线仍待实现，不能把 Task ID 或上一轮 native session ID 自动当作续接选择。详见[上下文绑定覆盖](design/execution-context-binding.md#8-当前实施覆盖)。

`SessionCommand.ContextBindings`（`session.context.bindings`）接收 `ContextBindingQuery`，通过可选 `ConversationSystemOptions.readContextBindings: ContextBindingReader` 查询宿主 binding 目录。请求显式 sessionId，可选 branchId、bindingId、limit 和 cursor；不绑定或激活 Session。`ContextBindingPage` 返回集合修订、绑定安全摘要，以及选定绑定的分页检查点。游标同时核对集合修订和查询范围；推进后须重新查询。检查点区分 terminal 的真实 Invocation 与未归属的 legacy-head；目录读取不写迁移、不取得原生控制权。缺失端口报 CONTEXT_QUERY_UNSUPPORTED，存储异常不返回空目录。宿主注入及 CLI 选择见[上下文协议 8.4](design/execution-context-binding.md#84-已确认检查点与只读目录)。

`SessionCommand.ContextOptions`（`session.context.options`）通过可选 `ConversationSystemOptions.readContextOptions` 查询精确已发布目标的静态上下文资格。ContextOptionsQuery 显式指定目的 sessionId/branchId/TargetRef；bindingId 切换为检查点分页，checkpointRef 用于精确重验。Page 的 sources/checkpoints 含具体资格原因，dynamicPolicy 固定为 dispatch-validation-required，basis 仅是观察指纹。fork 来源可跨分支；查询不加载上下文或取得原生 writer。此命令属于只读传输分类，发送回执悬挂也可查询。详见[上下文协议 8.5](design/execution-context-binding.md#85-被动资格查询)。


---

## 分支：BranchService

手动创建分支与编辑提问具有不同边界：`createBranch` 保留目标消息所属完整 Round（用户提问、智能体回复与工具记录），将新分支 head 指向该已有 Round，后续轮次不进入新分支，也不自动运行。目标用户消息和对应回复均解析到同一 persisted Round；原分支及历史身份保留。RoundLog.branchAfterRound 通过结构写入队列创建并激活新 ref，不复制用户消息或生成占位 Round。多个分支可以暂时共享同一 head，切换必须使用分支名，不能用 head 反推唯一分支。

编辑并运行继续使用 createBranchForReplacement：从目标 Round 的父级建立替换分支，保存修改后的提问并重新运行。原来的提问和回复留在原分支。执行中或等待交互的 Round 不允许作为手动分支的新边界。

共享历史的首次修改使用写时复制：`branchMeta.roundOverrides` 将逻辑 Round ID 映射到分支独立的内容文档 ID。文档文件名与存储 ID 一致，读取投影恢复逻辑 ID，父子拓扑、消息身份和 Context 规则不变；删除回复、删除轮次与后续更新只影响当前分支。新分支继承现有映射，之后修改再独立复制。批量历史快照、Context 装配、分支查询、项目搜索和导入导出均按目标分支解析映射；共享 head 的 `getBranchMessages` 查询必须显式提供分支名。回归见 `round-log.test.ts`、`history-snapshot.test.ts`、`session-bundle.test.ts` 与 `local-session-search.test.ts`。

```ts
class BranchService {
    constructor(registry: SessionRegistry);
    async switchToSibling(messageId: string, siblingIndex: number): Promise<void>;
    async getSiblings(messageId: string): Promise<SessionGroup[]>;
    async createBranch(branchNodeId: string, options?: { name?: string }): Promise<string>;
    async switchBranch(branchName: string): Promise<void>;
    async getBranchTree(): Promise<BranchTreeNode>;
    async renameBranch(oldName: string, newName: string): Promise<void>;
    async deleteBranch(branchName: string): Promise<void>;
}
```

---

## 状态与事件

### SessionState

`class SessionState` —— Round 的 UI 投影（非运行事实源）。`HistoryMessage`：历史消息投影类型。

### SessionEventBus

`class SessionEventBus` —— 会话事件分发（`SessionEventEnvelope` 流）。

### SessionRegistry

`class SessionRegistry` —— 会话运行时注册表（状态取 `SessionStatus`：`idle` / `queued` / `running` / `completed` / `failed` / `aborted`）。`BoundContext`：绑定上下文类型。

注册和分支重载优先用 `ISessionRepository.loadView` 同时获取 manifest、设置和当前主父链。旧仓库依次回退到 `readHistoryChain` 和按 manifest 逐轮读取。事务结束后再恢复并投影轮次。一次投影中，缺少交互缓存的已结束 Flow 按需共享同一会话的任务列表和父子索引，每轮仍单独核对成员及重试。下一次加载重新读取，不跨加载缓存任务或正文。单条 `SessionRepository.readDocument` 仍在同一事务内校验 Session/历史版本并读取正文，`getSessionSettings` 同样合并校验与设置读取。测量与验证见 [Session 性能审查](./design/llm-ui-session-performance.md)。

分支切换在所需轮次全部恢复后才更新内存历史、分支标记和编辑器快照并发出事件。manifest 已提交但恢复失败时保留旧历史，再次选择目标分支只重试读取和投影。重载按状态标识区分新旧请求，同分支并发刷新也会丢弃较早返回的过期投影。压力测试见[工作台性能验收](design/performance-regression.md#工作台会话与蜂群调度)。

可选 `getLoadState` 返回同一事务内的 `{ manifest, settings }`，编辑器在绑定与显式分支切换完成后读取一次，标题、Flow 来源、分支草稿、折叠状态和设置复用该结果。每次打开或显式重载重新读取，不跨打开缓存；旧仓库实现回退原有读取入口。Session 列表使用轻量目录条目，保留物理文件存在性及身份/版本校验，每批最多 64 个 manifest 共用一次事务。

---

## 服务


Agent 独立发布继续使用 `.agent` 草稿和 agents VFS 的 `/.agent-publications.seq`。`getAgentPublicationStatus(id)` 返回 sourceDigest、draftDigest、latest 和 hasDraftChanges；`publishAgent({agentId, operationId, expectedSourceDigest, expectedRevisionDigest, expectedPublishedVersion})` 事务保存不可变正文、最新指针与原操作回执。`getAgentRevision(id, version?)` 读取最新或指定发布，`getAgentPublicationReceipt(request)` 只核对原请求。版本为不透明 `ap1_<SHA-256>`，旧 source.version 和历史不会重写。来源或依赖改变、并发指针冲突、同操作换输入均明确拒绝；丢回复只核对原身份，旧回执不回退最新指针。

首次发布前保持旧配置兼容；发布后 AgentResolver、typed 根调用、目标目录及聊天配置投影使用发布定义。配置编辑仍读取草稿。共享提示词从持久文件冻结，Flow 实现锁定修订及默认参数；后续编辑不混入已接纳调用，Runtime 重建仍派发原快照。发布不运行 Agent、不创建 Task，不替代运行授权检查。完整契约、C4、已验证范围及尚未完成的传递依赖/归档迁移见[统一执行设计 5.1.1](design/agent-session-connection-review.md#511-agent-独立发布的当前实施)。

会话 `ChatSessionSettings.connectionId` 为可选覆盖；未设置时使用 `IConnectionService.getDefaultConnection()`。
`setDefaultConnection(id | null)` 显式设置或清空全局默认。`session.get-connections` 返回连接列表与 `defaultId`，供 Flow 运行表单使用。

`session.check-flow-connections` 是只读预检：接收 `flow` 草稿/修订快照，或 `flowId/revision`，以及 `parameters?/connectionId?/connectionBindings?`，在不创建 Session、不启动 Task、不请求模型的情况下展开依赖并执行连接准入。必需槽位未覆盖时继承声明或用途默认连接，仍缺失时抛出 `FLOW_CONNECTION_BINDING_MISSING`；非法覆盖使用 `FLOW_CONNECTION_BINDING_INVALID`，能力等其他错误保留具体 `FLOW_CONNECTION_*` 分类。槽位错误通过 `field` 标识槽位，RPC 保留该字段；可选空绑定表示显式解绑。表单提交时预检，`session.create-from-flow` 在创建会话前再次按当前配置预检，正式运行仍执行完整授权和连接准入。
`session.check-flow-connection-slots` 接收 `flow/parameters?`，只检查声明槽位及节点派生需求，返回 `{code, field, message}[]`；安装报告复用此入口，不伪造空节点图。
Agent 定义不再包含连接、模型层级和 `modelPolicy`。普通执行在接收请求时冻结解析后的配置。
Flow Invocation 记录请求的 `connectionId`、`connectionBindings` 与接收时的 `resolvedConnectionId`。正式装配通过 `DagCommandService.prepareRun` 完成默认值、宿主身份与子 Flow 展开，将包含模型身份、协议和能力要求的完整 `preparedGraph` 与调用意图一并持久化，再通过 `submitPrepared` 创建根 Task。提交中断后重试复用该图；根 Task 创建成功后，调用记录移除临时图，由根 Task 的执行快照持有配置。已有根 Task 直接重挂，旧的无根调用记录在再次提交前补做准入；普通命令调用仍通过 `RunStart` 校验和编译。

显式节点 `connectionSlot` 与 `connectionId` 都阻断 Flow 默认连接及默认模型的继承；节点自己的显式 `modelName` 仍参与槽位冲突检查。这一规则同时适用于普通绑定和隔离子 Flow 的默认值合并。


| 类 | 职责 | 关键 API |
|---|---|---|
| `VFSAgentService extends FileBackedService implements IAgentManagementService` | Agent 配置的 VFS 持久化 | CRUD（实现 `IAgentManagementService` / `IAgentConfigService` / `IConnectionService`） |
| `PromptHistoryService extends FileBackedService` | prompt 历史（注入的文件系统） | `new PromptHistoryService(fs)`、`init()`、`dispose()`；经 SessionManager 实例注入 |
| `AgentResolver` | 独立解析 Agent 身份，再按会话/全局连接解析执行模型 | `AgentInfo` / `ModelInfo` 类型 |
| `AttachmentProcessor` | 附件处理（文件 → 内联） | — |
| `ContextProfileStore`（`persistence/context-profile-store.ts`） | 上下文画像（VFS） | — |
| `VFSEntityStore<T>`（`utils/vfs-entity-store.ts`） | 通用 VFS 实体存储 | `EntityStoreConfig` / `Identifiable` |

**服务接口**（`services/agent-service.ts`）：`IAgentConfigService`、`IAgentManagementService`、`IConnectionService`、`MCPServer` 等。

---

## Kernel 存储桥接

```ts
const SESSION_DIRECTORY_STORAGE_KIND = 'session-directory';

class SessionDirectoryStorageResolver implements SessionStorageResolver {
    readonly kind = SESSION_DIRECTORY_STORAGE_KIND;
    constructor(fs: IFileSystem);
    async resolve(reference: StorageBindingRef): Promise<ResolvedStorageBinding>;
}

function sessionDirectoryStorage(sessionId: string): StorageBindingRef;
```

将 Kernel Session 存储绑定到会话目录：`rootPath = /var/lib/sessions/<id>/kernel`（`sessionExecutionRoot()`，`persistence/session-storage-layout.ts`）。`sessionDirectoryStorage(sessionId)` 生成 `StorageBindingRef` 传给 `kernel.createSession({ storage })`（`SessionManager.bindSession()` 即以此绑定）。

---

## 会话数据仓库：SessionRepository

`SessionRepository implements ISessionRepository`（`persistence/session-repository.ts`）——会话身份、历史文档与附件的唯一事实源。

**存储布局**（`/var/lib/sessions` 下，与 Kernel 的 `session-directory` 存储根 `<id>/kernel` 同级）：

| 路径 | 内容 |
|---|---|
| `<id>/session.seq` | `session` 记录（身份/标题/所属文件夹/uiState）+ `settings` |
| `<id>/history.seq` | `index`（RoundManifest v3：branches/branchMeta/currentBranch/currentHead/children）+ `document/*` |
| `<id>/attachments/` | 会话附件（二进制） |
| `folders.seq` | 文件夹表（单条 `folders` 记录） |

**一致性约定**：

- **删除顺序**：`deleteSession()` 先做物理删除（目录），成功后才清除 SeqFile 记录。SeqFile 记录独立于文件存在（删文件不清理记录），若先清记录而物理删除失败（Kernel 固定布局 `vfsFixedLayout`、宿主权限），会话将不可恢复地消失。
- **Kernel 存储先删**：`<id>/kernel` 属于 Kernel，仓库不触碰。调用方须先 `kernel.removeSession(id)`（解除固定布局并删除该子树），再调 `deleteSession()`。应用层统一走 `SessionLifecycleService`（`@nestos/app-core`）：close → 等待 `closed` → `removeSession` → `deleteSession`，任一步失败都保留数据。
- **文件夹读写**：`createFolder/deleteFolder/renameFolder` 的读-改-写在同一 `fs.meta.seq.transaction` 内完成；`renameFolder` 把文件夹表与所有受影响会话的归属更新提交在同一事务里。
- **归属校验**：新建会话或修改 `folder` 时目标文件夹必须已存在，否则抛 `ENOENT`（避免产生任何列表都看不到的"幽灵会话"）。
- **全新 seq 文件先清空**：`ensureSession()` 重建缺失的 seq 文件时会清掉同名遗留记录，防止复用身份时复活已删除会话。

---

## Durable Projection

```ts
const RUNTIME_KEY = 'conversation/runtime';

class DurableConversationProjection {
    // 把 Kernel 事件流投影为 Conversation UI 状态（Round 列表/状态）
}
```

---

## 工具函数

| 函数 | 用途 |
|---|---|
| `formatErrorMessage(error)` | 统一错误格式化（`utils/error-formatter.ts`，根导出） |
| `ulid()` / `extractTimestamp(id)` | ULID 生成 / 时间戳提取（`persistence/ulid.ts`，仅按源码路径导入） |
| `log` | 模块日志器（`utils/logger.ts`，scope `llm-conversation`，仅按源码路径导入） |

**常量**：`CONVERSATION_DEFAULTS`（`core/constants.ts`，根导出）、`RUNTIME_KEY`（`persistence/durable-conversation-projection.ts`，仅按源码路径导入）、`SESSION_DIRECTORY_STORAGE_KIND`（根导出）。

**错误**：`ConversationError` + `ConversationErrorCode`（`core/errors.ts`）。

---

## 源码结构：文件与路径

`@nestos/llm-session` 的公共 API 从 `backend/llm-session/src/index.ts` 根导出（并 re-export `@nestos/llm-flow`）。包内按 **core / session / persistence / plugins / services / utils** 组织：

```
backend/llm-session/src/
├── index.ts                      根导出 + initializeConversationSystem() 装配入口
├── core/                         会话核心契约
│   ├── types.ts                  NodeStatus/ExecutorType/ExecutionNode/SessionTokenUsage/HistoryPolicy 等
│   ├── command-bus.ts            CommandBus（ICommandBus 实现）
│   ├── extension-registry.ts     ExtensionRegistry（IExtensionRegistry 实现）
│   ├── constants.ts              CONVERSATION_DEFAULTS
│   └── errors.ts                 ConversationError + ConversationErrorCode
├── session/                      会话运行时（内存态 + 编排）
│   ├── session-manager.ts        SessionManager（实例生命周期）
│   ├── session-registry.ts       SessionRegistry + BoundContext（运行时状态）
│   ├── session-state.ts          SessionState + HistoryMessage（UI 投影）
│   ├── session-event-bus.ts      SessionEventBus
│   ├── session-query.ts          SessionQuery 接口
│   ├── round-operations.ts       RoundOperations + hasRegenerateAssistant
│   ├── branch-service.ts         BranchService
│   ├── agent-resolver.ts         AgentResolver + AgentInfo/ModelInfo
│   ├── attachment-processor.ts   AttachmentProcessor
│   ├── flow-node-binder.ts       bindStandaloneFlowNode（独立 Flow 节点绑定）
│   ├── session-memory-provider.ts  SessionMemoryProvider + MemoryWrite
│   ├── MarkdownAnalyzer.ts       Markdown 结构分析（DocumentInfo 等）
│   ├── conversation-run-coordinator.ts  ConversationRunCoordinator（执行协调）
│   └── session-run-coordinator.ts      SessionRunCoordinator + SessionRunCallbacks
├── persistence/                  会话与 Flow 持久化
│   ├── session-repository.ts     SessionRepository（ISessionRepository 实现）
│   ├── types.ts                  ISessionRepository/ConversationManifest/ConversationUIState/BranchTreeNode
│   ├── session-storage-layout.ts SESSION_STORAGE_ROOT/sessionStorageRoot/sessionExecutionRoot
│   ├── session-directory-storage.ts  SessionDirectoryStorageResolver + sessionDirectoryStorage
│   ├── session-projection.ts     createSessionDataProjection（会话记录的只读文件投影）
│   ├── flow-engine.ts            FlowEngine + FLOW_MODULE_NAME（flows 模块，实现 FlowStore）
│   ├── round-log.ts              RoundLog + roundToProjection/hasEffectiveAssistant
│   ├── round-graph-service.ts    RoundGraphService + RoundGraphError
│   ├── round-types.ts            RoundManifest/PersistedRound/RoundProjection/BranchMeta
│   ├── round-events.ts           RoundLogEvent/RoundChangeSet
│   ├── projection.ts             toolCallsFromResult/buildToolChildren（Round → UI 投影助手）
│   ├── durable-conversation-projection.ts  DurableConversationProjection + RUNTIME_KEY
│   ├── context-profile-store.ts  ContextProfileStore
│   └── vfs-utils.ts / ulid.ts    VFS 助手 / ULID
├── plugins/                      会话插件工厂
│   ├── session-plugin.ts         createSessionPlugin
│   ├── vcs-plugin.ts             createVcsPlugin
│   └── history-plugin.ts         createHistoryPlugin
├── services/                    业务服务（注入文件系统持久化）
│   ├── agent-service.ts          IAgentConfigService/IAgentManagementService/IConnectionService 接口
│   ├── vcells-service.ts      VFSAgentService（Agent 配置 CRUD）
│   ├── privileged-command.ts     IPrivilegedCommandService/PlanCommandRequest/ExecCommandRequest
│   └── prompt-history-service.ts PromptHistoryService（实例生命周期）
└── utils/                        error-formatter / file-backed-service / logger / vfs-entity-store
```

### VFS 路径设定

| 路径 / 常量 | 说明 |
|---|---|
| `/var/lib/sessions` | 会话存储根（`SESSION_STORAGE_ROOT`，`persistence/session-storage-layout.ts`），`SessionRepository` 在其下按 `<id>/` 组织 |
| `/var/lib/sessions/<id>/kernel` | Kernel Session 存储根（`sessionExecutionRoot()`，由 `SessionDirectoryStorageResolver` 解析，含 `catalog.seq/session.seq/tasks/…`，见 `kernel-api.md`） |
| `FLOW_MODULE_NAME = 'flows'` | 独立 flows 模块名（`persistence/flow-engine.ts`）；应用装配于 `/home/admin/flows`（`app-core/src/runtime/create-application-runtime.ts:106`），每个 Flow 一个 `.flow` 文件 |
| `/home/admin/.config/nestos/prompt-history` | prompt 历史文件系统（经 `initializeConversationSystem({ promptHistoryFiles })` 传入，`create-application-runtime.ts:192`） |
| `RUNTIME_KEY = 'conversation/runtime'` | Durable Conversation 运行时共享键 |
| `/var/lib/kernel/catalog.seq` 的 `shared-recovery/session.flow.admission/` | 未完成 Flow 接纳意图的精确引用；与冻结 shared 记录同事务登记，根绑定或明确失败后同事务移除 |

**约定**：Round 只表达对话历史（`historyParentIds`）；Run 引用经 `executions` 附着到 Round；Branch/merge/context fold 只在本包实现；普通 Chat 用 Direct Scheduler，不伪装成单节点 DAG；不访问 Kernel Dispatcher/ProcessTable 内部对象。

记忆检索注入：`initializeConversationSystem({ retrieveMemory, ... })` 将回调传递到 SessionManager。回调签名为 `(plan, agent, { sessionId, policy }) => Promise<RetrievedMemoryEntry[]>`；policy 是当前 Agent memoryPolicy 的独立副本，缺少策略时为 undefined。`retrievalLimit: 0` 明确禁止本轮检索，Session 在调用回调前跳过，避免额外的数字分身或外部记忆注入。结果经 ContextAssembler 进入 Task 输入快照。app-core 默认装配 SessionMemoryProvider（`createKernelRuntime` 创建共享 provider，`createConversationSystem` 注入其 retrieve 与管理接口）。

`SessionMemoryProvider(kernel)` 提供 `upsert(sessionId, policy, { entryId, scope, content })`、`remove(sessionId, policy, scope, entryId)`、`prune(sessionId, policy, before)`（按宿主水位裁剪 writeScopes 内未更新的条目）和可直接注入的 `retrieve` 回调。存储在目标 Kernel Session shared，按 namespace/scope 精确隔离，写入校验 writeScopes、检索校验 readScopes。检索默认 10 项（0 禁用），使用词项包含匹配及更新时间排序，返回内容和 SHA-256 摘要。返回 entryId 是 JSON 编码的 `[scope, entryId]`，修改/删除使用原始 entryId。**保留期（2026-09-11）**：`MemoryPolicy.retention` 支持 `maxEntriesPerScope`（写入后优先保留本次写入、再按更新时间保留至 N 条；before 水位仍可剔除本次写入）与 `before` 水位（写入/裁剪时丢弃更早条目），作用范围仅限该策略的 scope；`prune` 只作用于 `writeScopes`，非法上限/水位在打开存储前拒绝。当前存储按 scope 整组加载，未提供跨 Session 共享或向量检索；模型写入工具由下述 TaskMemoryService 接线，调用方必须提供可信的 Agent 策略。

记忆继承边界：executeDirect 保持 memory 检索；executeDag 在组装上下文时禁用 provider，避免父 Agent 的长期记忆进入临时 Flow 的编译快照。需要给 Flow 的信息应作为显式输入传递。

记忆管理：`SessionMemoryProvider.list(sessionId, policy)` 返回 `MemoryEntry[]`（原始 entryId、scope、namespaceId、content、contentHash、updatedAt），仅枚举 readScopes，按 scope/entryId 排序并去重 scope，不受 retrievalLimit 限制；返回值与存储隔离。此接口仍按 scope 整组读取，不是分页接口。`upsert`/`remove` 可传末尾参数 `MemoryMutationOptions`：`expectedContentHash` 省略时保持无条件写语义，null 要求条目不存在，SHA-256 要求当前内容匹配。每次 CAS 重试重新检查条件，冲突拒绝并提示重新加载；这是内容级检查，不是历史版本检查，相同内容的删除重建无法据此识别。策略仍由可信宿主提供，接口不赋予模型选择策略的权限。

会话管理入口：`SessionManager.memory` 提供 `list(agentId)`、`upsert(agentId, entry, options?)` 和 `remove(agentId, scope, entryId, options?)`。每次调用先固定当前绑定 Session，再从 Agent 配置服务读取该 Agent 的 memoryPolicy；Agent 不存在或无策略时拒绝，不使用聊天默认 Agent 回退。调用方不传授权策略，写操作遵守宿主 canWriteSession 门控，读取仍按 readScopes。该接口面向宿主管理 UI，不是模型工具；运行中的模型写入需要单独绑定冻结的 Agent 策略。

`SessionMemoryControls.forSession(sessionId)` 创建固定 Session 的宿主管理视图，沿用同一 Agent 配置服务和写租约检查。app-shell 的会话 Files 页用此视图打开记忆管理对话框，避免后台切换绑定会话后窗口后续操作写错目标。

任务级记忆执行：`TaskMemoryService(kernel).invoke(toolId, args, context)` 支持 memory_list/memory_write/memory_remove/memory_compact。context 的 sessionId/taskId/abortSignal 必须由可信宿主 Effect 适配器提供，不能来自模型参数。服务从持久 Task input 读取 memoryPolicy 和 allowedToolIds，要求 llm.agent、工具在白名单且 Task 未终态；模型不能覆盖 Session/策略。写入参数为 scope、entryId、content，可选 expectedContentHash 与 expectedRevision；删除不含 content。共享 createKernelRuntime 已将服务接入工具目录与 tool.call Effect；调用方需显式允许对应 toolIds。取消等待服务实际完成，不能回滚已经提交的存储操作；写入/删除按 local 副作用，崩溃时不自动重放。

存储失败边界：CAS 只对 KernelErrorCode.CONFLICT 重试（最多三次），每次重新读取并校验内容条件；其他存储错误直接返回，包括已提交但回执失败的情况，调用方应先重新加载再决定操作。prune 按 scope 分别提交，不提供跨 scope 原子性，后续 scope 失败时此前提交仍然保留。

### 失败与取消的消费收尾

ConversationRunCoordinator 在根等待或最终任务发现失败后仍等待所有已启动事件消费者结束。失败和取消的 Round 保留原因以及已开始的工具调用；未完成工具调用生成错误结果，重载投影保留相同错误原因。Session 删除的关闭调用及状态读取共享超时，超时保留记录，迟到结果不会触发删除；已关闭 Session 可安全重试删除。

### 发送失败、审批恢复与终态展示批次（2026-09-14）

发送返回错误时恢复草稿并显示错误，不再按发送前后轮次差集推测并删除记录：回复丢失不能证明请求未被受理，已有历史与执行事实需保留。发送不依赖额外历史查询；附件上传失败不发起 Send。发送期间切换会话的完整草稿/请求归属仍需另行验收。

编辑器重开时优先恢复仍未终态的已记录特权 Task，否则查找当前 Session 最新的待交互 Task。查找返回后核验编辑器身份、Session 与挂接操作代数，关闭或新挂接使旧结果失效；销毁开始就解除挂接。挂接在首次异步让出前捕获代数，detach 后不会复活。事件重放仅向审批界面转发持久记录仍为 pending 的请求；已有历史审批不会再次弹出。

复用正式 Session 编辑器时，从 Bind 返回的分支快照恢复历史与执行任务关联。审批区按该分支的执行根读取待处理请求，也可复用任务挂接已读取的状态。晚到的执行列表不能覆盖更新的挂接状态；回答前仍通过原 Task 重新核对待审批请求及其修订。工具权限请求使用工具执行模式的审批卡；工具未声明读写时按可写处理，卡片提供拒绝、允许一次和允许所有三个选项。

TTY 首次结束信息保持不变，后续结束通知与输出不覆盖；已知退出码与未知退出码分别显示，新增文案同步中英文。failed/aborted 历史节点均显示经过转义的原因。

隔离快照验证：llm-ui 28 项，app-shell 整包 178 项及新增终态原因 2 项，共 208 项通过；30 项既有条件跳过。Web/Tauri 类型检查及 Tauri 前端构建通过。发送回归原逻辑 3 失败/1 通过、修复后 4 通过；关闭挂接回归修复前失败、修复后通过。真实 Kernel 重建后，待审批 Task 重新挂接并批准，原 Task 成功且没有新建替代任务。该测试使用内存 VFS 的持久记录重建，不等同于进程 SIGKILL 或真实 GUI；P0-02/P0-04/P0-05 仍开放。

### 共享 Memory、版本冲突与内容压缩

`createKernelRuntime` 暴露 `memory: SessionMemoryProvider`，其 `shared: SharedMemoryStore` 使用系统文件 `/var/lib/memory/shared.seq`。未配置 `MemoryPolicy.sharedMemory` 时仍使用原 Session shared；配置 `{id, incarnation}` 后使用独立资源。同 namespace 不授予访问权：每次操作在事务内校验资源 incarnation/namespace、当前 Session 的精确 scope grants 与冻结 Task policy 的交集。

宿主管理 API 为 `create(id, namespaceId, creatorSessionId)`、`inspect(ref)`、`list()`、`grant(ref, sessionId, grant|null, expectedRevision)`、`remove(ref, expectedRevision)`、`history(ref, limit?)`。创建不隐式授权；`grant=null` 撤权；删除写墓碑并清空授权，同 ID 重建产生新 incarnation。创建者 Session 删除不删除共享数据。审计与操作回执目前无限期保留，删除不物理清除历史；不支持跨主机/跨数据库原子性。history 默认最多返回前 100 项，上限 1000；尚无分页归档/历史物理 GC。

条目新增 `revision`（每次写入的 UUID）、可信 `source.sessionId/taskId/effectId`。`expectedRevision=null` 要求条目不存在，字符串要求当前 revision 相同，省略保持无条件写语义。管理 UI 先比较最新内容、显式采用比较版本后重提，保留草稿。旧条目读取时生成兼容 revision，下一次写入转为 UUID。

`memory_compact` 参数为目标 scope/entryId/content、`sources: [{entryId, revision}]` 和可选目标版本条件；要求摘要比源总 UTF-8 字节数少、1–100 个同 scope 来源，目标不能覆盖来源。提交时在同一事务校验来源版本、读写授权和目标条件，保存 `compression.version=1/sources/model`，保留全部原文。容量不足以同时保留原文与摘要时拒绝。模型与 Task/Effect 来源由宿主从持久 Task 获取；摘要生成沿用持久 Agent 和 tool.call，不新增语义检索或独立模型调度器。共享写入用可信 Task/Effect 操作身份保存幂等回执，重放不改新版本、不复活已删除内容；工具结果不确定时仍沿用默认阻断、显式恢复策略。

`SessionMemoryControls.sharing` 提供固定 Session 的宿主管理入口；管理权限不注册为模型工具。CLI 和桌面通过同一 provider 写入，共享引用会冻结到 Task policy。词项检索保持原行为，语义检索延期。


## 独立子会话与归属

`ConversationManifest.parentSessionId?: string | null` 表示组织关系，缺省为顶层会话。`SessionRepository.createSession(title, folder?, parentSessionId?)` 创建独立历史与草稿，并使用父会话的项目分组。`updateManifest(id, { parentSessionId })` 调整归属；null 提升到顶层，循环及跨项目操作拒绝。父关系与子树目录在同一结构事务中更新，`folders.seq` 的关系版本防止并发结构修改遗漏新成员。

工作台接纳删除时，在会话关系索引原子保存删除意图和操作 ID，同时撤下导航索引。`prepareSessionDeletion(id)` 在后台确认停止后提升直接子会话，`pendingSessionDeletions()` 提供待清理 ID、操作 ID 及安全错误码。意图在物理清理完成后移除，重启可以按原操作 ID 继续处理。详见 [项目抽屉与子会话导航](design/project-session-navigation.md)。

会话工厂接受实例级 `hostPorts` 与 `agentResolution`，返回独立 SessionManager 和幂等异步 dispose。UI 必须接入返回实例；不再提供全局单例入口。业务预设移到 `backend/app-core/src/presets/default-flows.ts` 与 `backend/app-core/src/resources/flows/essay-review.json`；默认安装和系统恢复仅提供这一版作文模板，已有旧文件保留。


会话领域存储支持项目定位：`setStorageDirectoryResolver` 为新会话选择数据目录，`indexProjectSessions` 从项目目录重建会话位置索引；索引位于 `/var/lib/sessions/folders.seq`。本地项目使用 `.nestos/sessions/<sessionId>/`，只读远程项目使用本地 `.nestos/readonly/<项目名>/sessions/<sessionId>/`。没有设置定位器的独立仓库继续使用原默认路径。运行控制文件与执行内核存储不随领域目录移动。移动日志位于 `/var/lib/sessions/storage-moves.seq`，恢复完成前相关领域记录报告 EBUSY；来源与目标同时存在时保留双方并报告冲突，不猜测或清理正文。

会话文件夹是虚拟目录。项目导航读取同一 `folders.seq` 的文件夹记录，透过 `@sessions` 在所属项目内展示会话文件夹。项目「会话」列表的第一页也提供这些目录入口，并分页展示直属会话。打开子文件夹才按该目录的 `navigation/<folder>/` 索引前缀读取直属摘要。目录层级读取不打开会话正文，文件区的目录和文件由对应项目文件系统提供。

已有中心目录会话迁入项目时只复制 `session` / `settings` 领域记录、历史与附件，再事务提交会话定位；`files` 挂载授权和 kernel 控制记录留在 `/var/lib/sessions/<id>/`。迁移路径先校验后写日志；历史版本留下的中心目录迁移日志可在启动恢复中完成。附件复制出现无法确认的中断时保留来源并报告冲突，不覆盖未知目标。

会话目录迁移恢复对已复制附件逐项校验并补齐缺项，不覆盖不同内容。冲突保持 moving 标记与原始数据，记录 `[Session storage] Recovery deferred`；受影响会话不参与普通枚举和自动运行恢复，直接访问返回 EBUSY，其他项目仍可启动。未知的非空项目归属不回退到当前项目。

`ConversationManifest.createdWithAgentId` 记录创建时智能体，由 createSession/ensureSession 的 creation 参数在首次身份事务写入；SessionSummary 和导航索引包含该字段。之后切换轮次智能体不改变它，普通 manifest 更新不能覆盖；旧记录保持缺省。项目草稿由宿主捕获来源，Session bundle 导入导出保留来源。

### Agent 与 Flow 的调用范围

Agent 定义及冻结的 ExecutorConfig 保留 `exposure`。根 `AgentResolver.resolve/resolveForChat` 拒绝 local 与无效值，不能降级为缺失 Agent fallback；宿主提供的 fallback 也须通过相同准入。Flow 内部 `resolveExact` 可解析 local Agent，并保留其身份。Agent 保存拒绝未知范围，管理目录仍包含 local 定义。

独立 Flow Invocation 和 Flow Agent 在输入解析及材料绑定之前拒绝 local 根 Flow。Agent 直接绑定 local Flow 同样不能开放入口；宿主可用性投影将这种绑定标记为 flow-invalid。已接纳调用核对使用已保存的定义、计划与根身份，不用新的目录快照覆盖它们。根选择器与管理目录分开投影，被隐藏的 default 不会由合成选项重新引入。完整的独立 Agent 发布与统一 TargetRef 仍在迁移中。

新接纳的普通 Agent 指令在 `connectionBinding.agent` 保存带版本及摘要的身份快照，包括提示词、Agent 版本与声明策略。派发和重启恢复复用该身份，连接授权仍在执行时复验，实际对话上下文仍在派发时装配；后续把定义改为 local 或修改提示词，不会改变已接纳项。该身份只保留在宿主队列及执行记录，普通队列显示投影不携带它；公开输入不能注入内部 binding。旧队列缺少该字段时继续原兼容路径，不伪造历史准入快照。

## 宿主产物读取

`ConversationSystemOptions.loadArtifact?: ArtifactLoader` 接收实际调用的 `(sessionId, artifactId)`。`SessionManager.getArtifact` / `session.artifact.get` 读取当前绑定 Session 的文字或 JSON 语义值，Context 运行路径传入 ExecutionTask 所属 Session，预览固定其开始时的 Session。宿主使用 Kernel 终态输出核对引用与内容摘要，未注入端口时明确报 `ARTIFACT_READER_UNAVAILABLE`。二进制下载与目录分页通过应用协议 `app.artifacts.list/read` 完成；二进制和未导入的远端文件不能隐式作为文字上下文。

产物服务及协议见 [执行产物读取](./interface-contracts.md#执行产物读取)。此读取能力不表示远程 Harness 文件已导入，也不创建新的 Kernel、History 或资产注册表。

### Agent 不可变发布与队列身份

Agent 的文件保存只改变草稿。VFSAgentService 的 getAgentPublicationStatus 读取持久源定义、共享提示词和宿主解析的 Flow 修订；publishAgent 以 operationId、源摘要、依赖快照摘要和期望发布版本提交。AgentRevisionStore 在既有 VFS 定义平面的 /.agent-publications.seq 内原子保存不可变修订、当前指针和操作回执，不保存 Task 或控制状态。

AgentResolver 使用发布修订中的提示词和实现锁，精确版本查询不回退到新草稿；未发布定义保留兼容读取。已删除资源保留旧修订以供追溯，但拒绝新调用。global/local 在根准入校验，Flow 内部精确解析可以使用 local；Agent 不能直接封装 local Flow 作为根入口。配置目录仅投影可调用的发布元数据，不把策略正文或凭据发送给选择器。

普通 Agent 在 SessionRunCoordinator 的队列接纳阶段冻结执行身份和策略，并校验摘要。模型连接、授权与实际历史上下文仍按各自边界处理；连接凭据不进入身份快照，公开队列投影移除普通 Agent 策略正文。Flow 与 Harness 继续复用各自已有冻结绑定。新身份元数据带 identityVersion，旧接纳记录保持原 Task 提交形状；这不声称能够还原旧记录从未保存过的策略。

```mermaid
C4Dynamic
    title Agent 发布与执行准入的职责
    Component(ui, "设置 UI", "保存草稿、显式发布、查询回执")
    Component(publication, "AgentPublications", "准备并核对源与依赖")
    Component(dependencies, "app-core 发布依赖端口", "解析公开 Flow 的不可变修订")
    Component(store, "AgentRevisionStore", "VFS 定义事务与操作回执")
    Component(queue, "SessionRunCoordinator", "接纳时冻结身份，派发时绑定上下文")
    Component(kernel, "Kernel", "既有持久执行与控制")
    RelIndex(1, ui, publication, "发布冻结请求")
    RelIndex(2, publication, dependencies, "解析实现修订，检查默认实参")
    RelIndex(3, publication, store, "原子写修订、发布指针及回执")
    RelIndex(4, ui, store, "通过服务端口独立查询原操作回执")
    RelIndex(5, queue, store, "接纳时解析发布身份并保存队列快照")
    RelIndex(6, queue, kernel, "派发原接纳身份，复验当前连接与授权")
```

发布结果未知时，设置界面保留原请求并允许独立只读核对；精确回执能够释放原写响应仍悬挂的操作限制。迟到响应不能覆盖后续操作，重试沿用原 operationId，核对不会创建执行。注入日志失败不改变持久发布结果或原始拒绝原因。实现证据见 agent-revisions、agent-publications、agent-publication 和认证 view-api 测试；新目标入口、完整队列编辑及 Invocation 历史仍按各自功能合入。

### 统一根调用、队列编辑与调用身份

session.targets.list 提供 Agent/Flow 平级发布目录，session.submit 将 composer/arguments 规范化为既有 SessionInstructionInput。Flow 不借用包装 Agent 身份；宿主校验目标摘要、输入签名与当前 Session/分支，再冻结定义、依赖、默认实参和连接选择。参数为空、只采用默认值或零参数的 Flow 可以接纳；普通空聊天仍拒绝。外部请求只接收公开字段，不能指定内部计划或 Invocation。

队列保留原提交摘要，编辑使用 expectedRevision CAS。编辑 composer 正文或参数时，从已接纳定义与身份重新编译，不能跟随后来发布的定义；非法编辑不更新持久队列。arguments 来源不做隐式合并。Session 队列在派发 claim 中先保存 Invocation，再提交 Task；核对沿用同一身份，用户重新执行创建新 Invocation，保存 retryOfInvocationId，保留原 Kernel 终态和 Round。Round.executions、Task labels 与结构化调用输入保持关联；本批完成根调用身份，Flow 内部循环/动态子调用的完整身份树仍待后续合入。

session.submission.receipt 核对当前绑定，session.submission.inspect 要求显式 expectedSessionId，直接只读既有队列回执或已提交历史。查询不激活视图、不创建 Kernel Session、不重新解释目标或派发输入；不存在证据返回 unknown，内容冲突明确拒绝。移除队列项后仍可在既有有界回执窗口核对；窗口外仅在真实历史仍可证明时确认，长期回执保留仍属生命周期补项。CLI 的 prepare/submit/receipt 共用这些端口；冻结请求文件在派发前独占写入并同步，未知结果不自动重放。CLI 等待本次 Submission 的实际执行或交互，不用 Session 总状态推断完成。

Session 附件随接纳复制到按操作和内容标识的不可变存储，实际模型消息在 Context 装配、预算和提供方校验前读取并核验字节。ContextAssembler 只提供 resolveMessage 机制端口，不认识 Session、附件路径或业务文件类型；Session 实现来源选择及材料转换。存储复用 SessionRepository 的附件目录，重复相同字节允许，冲突写拒绝；缺失必选附件、内容变化与存储故障分别报告。显示层的共享 InstructionQueueView 仅接收正文、参数及状态等展示数据，不接收编译图；迟到编辑响应不能回退用于后续编辑的来源信封。通用文件参数的宿主授权/传输及原生 Harness 文件编码另行验收。

```mermaid
C4Dynamic
    title 统一根调用沿用既有 Session 与 Kernel 路径
    Component(entry, "CLI / 应用命令入口", "公开目标与结构化来源")
    Component(admission, "SessionManager / 输入准入", "核对绑定、签名与发布身份")
    Component(queue, "SessionInstructionQueues", "原提交摘要、CAS 编辑、持久接纳与 claim")
    Component(files, "Session 附件机制", "冻结内容并核验，复用原存储")
    Component(view, "InstructionQueuePanel", "共享编辑器，保留最新来源版本")
    Component(context, "ConversationContextBuilder", "派发时装配实际输入与上下文")
    Component(kernel, "Kernel / Flow", "既有 Task 执行事实")
    Component(history, "Round / Session 投影", "根 Invocation 与 Task 关联")
    RelIndex(1, entry, admission, "提交原请求与目标签名")
    RelIndex(2, admission, queue, "冻结目标与有效实参")
    RelIndex(3, queue, files, "接纳前冻结附件")
    RelIndex(4, queue, view, "持久接纳后的版本投影")
    RelIndex(5, view, queue, "按原版本编辑正文或参数")
    RelIndex(6, queue, context, "claim 持久分配根 Invocation 后派发")
    RelIndex(7, context, files, "读取并核验实际材料")
    RelIndex(8, context, kernel, "统一执行，保存根调用关联")
    RelIndex(9, kernel, history, "按实际结果更新原 Round")
```

本批不改变 Kernel Effect.cancel 的确认契约，不开放原生续接，也不把本地队列展示等同默认工作台 OperationLedger 已迁移。默认工作台目标选择、持久台账与草稿修订消费仍需独立完成接线和迟到响应验收。

## 通用输入资产的接纳与派发

通用文件由宿主 `app.assets.import-file` 上传，`app.assets.inspect` 只读核对同一上传身份；`uploadId/name/mimeType/bytes/sha256` 固定，正文在进入异步持久化前复制。宿主复用 profile 的 `inputs.seq` 与不可变内容块，核对依据是实际字节及摘要，不另存一份 ready 状态。单文件上传上限 20 MiB；它不代表远程 Harness 支持该格式或大小。原图片导入继续兼容。

UI 文件及图片字段共享上传端口，浏览器 File 不进入 Flow 实参。选择、重试和丢回复核对保留同一 uploadId；关闭弹窗只取消当前观察，不改写远端上传结果。多个附件参数由用户明确分类，未绑定文件阻止确认；清除使用显式 `[]`。Session 聊天附件也采用不可变写，同名不同内容不能覆盖已入队文件。

```mermaid
C4Dynamic
    title 通用文件从选择到执行的校验边界
    Component(ui, "输入表单", "UI adapter")
    Component(host, "输入资产端口", "app-core")
    Component(store, "既有资产存储", "profile VFS")
    Component(session, "调用与队列", "llm-session")
    Component(flow, "Flow 准备", "llm-flow")
    Component(kernel, "持久执行", "durable-kernel")
    RelIndex(1, ui, host, "冻结上传身份，Inspect 后上传或核对")
    RelIndex(2, host, store, "保留上传回执与不可变内容；读取核验摘要")
    RelIndex(3, ui, session, "提交 JSON 实参与资产引用")
    RelIndex(4, session, host, "有效参数接纳及实际编辑时验证材料")
    RelIndex(5, session, session, "保存原提交摘要与持久接纳事实")
    RelIndex(6, session, host, "新派发前复验，失败不创建 Task")
    RelIndex(7, session, flow, "使用已冻结定义、实参和身份")
    RelIndex(8, flow, kernel, "创建执行任务；消费时仍按 Task 授权读取")
```

`ConversationSystemOptions.validateCallAssets` 是宿主校验端口，贯通 Session 根调用、队列实参编辑及 DagCommandService；独立 FlowInvocation 经过同一 Flow 准备边界。只验证标准 file/image 的 asset 内容块，不把任意业务 JSON 当作文件授权。现有 Task 输出引用必须显式导入，不能冒充新输入资产。

原提交核对不重跑输入解析或材料校验；已接纳文件后来丢失时，原回执仍可查询，真正的新派发则拒绝。接纳不是执行完成。该机制不提供 Harness 文件传输、完整子调用上下文、资产回收或导出保证；这些能力分别在连接适配与生命周期中完成。

上传接口见 [输入契约](../shared/app-contracts/src/presets/input-assets.ts)，存储与核验见 [资产存储](../backend/app-core/src/runtime/input-asset-store.ts)；回归覆盖丢回复、冲突、空文件、上传中原始字节变化、排队期间损坏，以及不泄露正文的失败日志。

## UI 的提交台账与目标恢复

默认工作台和独立 ChatView 通过 `session.targets.list` 选择已发布 Agent/Flow，按 kind、id、version、digest 保持身份。Flow 不创建包装 Agent，空正文的参数/默认值调用也能提交。参数表单保存确认后的 JSON 草稿及签名，展示文字单独进入 presentation，不改变执行实参；按分支恢复目标和参数，损坏草稿明确报错。

默认工作台复用原 OperationLedger，在现有 Session UI state 的 operationRecords 保存冻结请求后才派发。独立 ChatView 的宿主包装同一台账的 register，额外冻结 sessionRequest，保存原 Session/分支及输入；不是新的状态库。新的调用入口以相同 submissionId 对应接纳 Instruction，Kernel Task/Invocation 继续由宿主分配。

```mermaid
C4Dynamic
    title 调用入口从草稿到持久回执
    Component(ui, "工作台或独立 ChatView", "输入与显示")
    Component(binding, "宿主 UI 适配", "目标选择与冻结请求")
    Component(ledger, "原 OperationLedger", "现有 UI state 持久化")
    Component(session, "Session 命令与队列", "既有准入和接纳事实")
    Component(kernel, "Kernel / Flow", "执行事实与结果")
    RelIndex(1, ui, binding, "捕获本次目标、参数及草稿修订")
    RelIndex(2, binding, ledger, "先保存冻结输入及原 Session/分支")
    RelIndex(3, binding, session, "提交原请求一次")
    RelIndex(4, session, binding, "队列通知触发完整摘要回执查询")
    RelIndex(5, binding, ledger, "持久保存接纳事实，可先于发送 RPC 回复")
    RelIndex(6, ledger, ui, "释放提交等待并只消费匹配草稿")
    RelIndex(7, session, kernel, "按原队列及资源约束执行")
```

队列中的相同 ID 只触发核对，不能直接证明实参一致。接纳使用原冻结请求的完整摘要，由显式 Session 的只读 `session.submission.inspect` 核对；恢复不重新填表、读取最新定义或发送原输入。核对进行期间的新通知合并为后续一次读取，防止丢掉接纳变化。发送 RPC 迟到的成功或失败只影响原操作，不能覆盖已持久终态，也不能消费其他分支或较新的文字/参数/文件。

调用参数在用户历史中以独立 JSON 详情显示；已确认实参使用参数表单重跑，形成新 Invocation 并保留旧结果。JSON 渲染写入转义内容，历史节点从现有 DOM 归属引用定位，避免重新扫描整个历史。正常发送只移除本次捕获的附件；自动回执消费当前覆盖无附件且目标、分支、参数和修订匹配的草稿。完整附件崩溃恢复仍需单独验收，不能由无附件用例推导为完成。

这里的普通聊天/目标发送继续使用当前 Session。独立任务的子 Session 路由、最小函数调用组与打开真实子会话入口按[子会话设计](design/session-invocation-ui.md)呈现。独立提交经 [统一准入](#独立调用的统一准入) 进入 Kernel。

## UI 台账的条件持久化

`ConversationManifest.revision` 暴露现有 Session 存储修订；它是 UI 条件写入的观察值，不是 Task/Effect 控制版本。`ISessionRepository.compareAndSetUIState(sessionId, expectedRevision, patch)` 在同一 SeqFile 事务核对修订并合并不透明 UIState；陈旧值返回 `SESSION_UI_STATE_CONFLICT`，无效修订返回 `SESSION_UI_STATE_VERSION_INVALID`。条件冲突不落盘、不发布成功通知。传入 patch 在第一个 await 前复制，公开 manifest patch 不能写入 revision。

该方法通过 SessionRepository 的应用 RPC 能力表以独立 async 方法开放。旧 `updateUIState` 继续用于普通 UI patch；缺少条件方法的宿主不能安全保存多视图台账，客户端须报不支持，不能忽略条件后覆盖。后端不合并 OperationRecord，也不将 UI 接纳状态转为 Kernel 执行事实。

宿主 UI 的 OperationPersistence 调用独立 llm-ui 的纯合并函数，再携带观察到的修订条件保存。独立会话编辑器的草稿与台账串行共用同一编辑器绑定内的版本。条件写显式传入 `returnState: true` 时可取得同一事务提交的 UI 状态和修订，下一次修改可直接尝试带此修订写入。缓存计算为无变化或存在冲突时，重新读取后再判断；旧宿主未返回状态时逐次读取。写入回复丢失只读核对原提议是否已持久保存。save 返回实际保存快照，OperationLedger 核对后才发布；原操作已接纳、拒绝或未知时不再次派发。回归分别覆盖 SessionRepository 原子并发、真实两个工作台、认证 HTTP 条件冲突及安全诊断。

同一分支正文草稿的并发冲突通过 F09d 的持久基线检查和显式恢复处理：不同分支独立保存；同分支有新编辑时，旧视图不得覆盖或清空该草稿，失败保留本地输入。台账记录的并集不能用来合并用户正文。

## 同分支草稿的编辑基线与恢复决策

草稿保存在现有 Session UIState 与附件目录。每个编辑器只保留自己读取过的分支草稿基线；保存时比较当前持久草稿与该基线，再复用 Session 原有修订条件写入。不同分支可独立保存，同分支发生正文、参数、目标或附件变化时拒绝陈旧覆盖，保留本地输入和 dirty 状态。原操作的接纳事实不授予覆盖另一视图草稿的权利。

冲突栏提供两个明确动作：加载最新已保存草稿，或以当前输入替换用户看到的冲突版本。替换仍核对该冲突快照；远端再次推进时更新提示，要求重新选择。加载附件期间发生新编辑、分支切换或视图隐藏时保留本地输入，丢弃迟到恢复。读取失败、损坏记录和缺少基线均明确报错，不转换成可覆盖的空草稿。恢复动作只改变草稿，不创建调用或重发原操作。

保存先完成草稿条件检查，再保存确实有修改的共享偏好；陈旧草稿不能顺带覆盖会话设置。普通关闭跳过未修改的配置，发送前额外核对已保存输入。台账与草稿共用 conditional-ui-state 的有界条件写入和未知写回执核对；各自的记录合并、草稿基线及恢复规则仍由适配层调用方提供。存储权威在 SessionRepository，展示组件不读写底层文件目录。

验证覆盖真实两个工作台的旧接纳清空、新正文与同名附件、显式替换及再次冲突、加载中的编辑与隐藏；服务回归覆盖不同分支并发、丢写回执、失败读取、无基线、损坏记录及安全日志。子 Session 路由、调用树、控制/上下文和产物能力按各自交付单元继续实施。


### 独立根调用路由

`IndependentCallCommand.Submit`（session.call.submit）接收 `IndependentCallInput`：`request` 是带 expectedSessionId、expectedBranch、expectedTarget 与 submission 的原冻结请求，另有 title 和可选 transfer。宿主注入可信准备器与调用策略，冻结 Kernel Task 计划后沿同一 Kernel 调用协议提交；不再将独立调用退回普通 Session 队列，也不改变调用方 UI 绑定。

`IndependentCallCommand.Inspect`（session.call.inspect）携带同一输入，只读核对原路由与子队列/历史；返回 IndependentCallReceipt 的 callerSessionId、可用时的 executionSessionId 与实际 ExecutionRef。unknown 不证明未创建或未提交；accepted 只证明子队列持久接纳。路由不复制 Task 状态，关闭观察不取消执行。父子默认不继承历史，材料经 transfer 显式传入；附件通过原存储冻结与校验。参见[合入计划第 37 节](https://github.com/nest-agentos/NestOS/blob/dad0311b165f1cf7a7b7295cefc1d8815ba26c66/doc/design/functional-merge-plan.md#37-f16-统一独立调用的宿主路由与接纳查询)。


### 独立调用取消与原回执核对

`session.call.cancel` 接受 `{sessionId, branchId, callId, executionSessionId, taskId, requestId, expectedEpoch}`。前三项定位父会话原持久调用路由，子 Session 与主任务必须与原接纳和 Round.executions 的 primary 完全匹配；仅有父子会话关系或任意 taskId 不构成控制依据。尚未产生主执行身份时拒绝，不能猜测将取消映射为队列删除。Session 当前绑定不参与寻址，不切换父视图。

控制前分别复验父、子会话写权限。Flow 主执行复用 `dag.run.cancel` 的显式身份与调度租约；普通 Agent/Task 主执行委托 Kernel.cancel，不创建第二份执行状态。返回原查询身份及 `receipt`；其 status 表示真实终态，完成先发生时保持 succeeded。资源清理及整树停止仍须另外观察。

`session.call.cancellation.receipt` 接受相同身份但不含 expectedEpoch；先核对原路由与 primary，再冷读持久取消回执。无回执返回不带 receipt 的身份信封，不表示可重新发送。读取不调用写权限获取、不打开执行 Session、不重发取消，进入共享只读命令策略。日志包含请求/调用/任务关联、阶段、结果、错误分类和耗时，不包含消息、参数、取消原因或远端异常正文；诊断回调失败不能替换持久结果。


取消与取消回执查询支持可选 `targetTaskId`。省略时仍控制原 primary；提供时 `taskId` 继续标识原调用根，宿主沿真实父链确认目标属于该调用，再使用目标自己的 `expectedEpoch` 和取消回执。根已终态不阻止显式取消仍有效后代；目标自身已经成功/失败时仍保留其真实终态。后代 Flow 走原 Flow 取消端口，普通后代走 Kernel。状态控制不接受此扩展；不代表跨 Session 控制权或“一键取消所有剩余任务”。


`session.calls.list` 的可选 `descendants` 与根状态共享一次 Kernel 快照：`{total, items}` 最多包含 50 个未收尾后代，每项提供 `taskId/parentTaskId/executionState/cancel`。`executionState.controlEpoch` 属于该目标，不能使用根 epoch 替代；`cancel` 仅声明协议支持，写入时仍复验权限。清理中的终态任务也保留展示，但没有新取消按钮。未确认取消即使目标已从列表移除，也由 UI 原 OperationLedger 保留只读核对入口；列表并非完整分页树。


`IndependentCallCommand.Descendants`（`session.call.descendants`）接收 `{sessionId, branchId, callId, executionSessionId, taskId, afterTaskId?}`，核对原调用及 primary 后冷读当前页；返回相同作用域、`asOfSequence` 与 `descendants: {total, items, nextAfterTaskId?}`。每页最多 50 项，按任务 ID 固定字符顺序推进。游标任务结束不使查询失败，新插入且排序靠前的任务需返回首页查看。每页使用当次快照，不保证多页是同一个历史水位；当前实现仍扫描执行 Session 任务集合。命令属于共享只读策略，不打开写会话或等待在途提交回执。

### 独立调用状态控制

`IndependentCallCommand.Control`（`session.call.control`）接受 `IndependentCallStateControlRequest`，在原调用归属与父子写权限验证后处理 `pause | resume | withdraw`。请求固定 `sessionId/branchId/callId/executionSessionId/taskId/requestId/expectedEpoch`；撤销仅适用于未确认暂停，恢复不能替代审批回答或新调用。

`IndependentCallCommand.ControlReceipt`（`session.call.control.receipt`）接受不含 epoch 的查询与原动作，返回同作用域及可选 `TaskControlReceipt`。缺失表示尚无证据；`accepted` 是原接纳事实，`current` 是当前控制状态，二者不可混用。查询不重新派发，也不打开写会话。Flow 控制复用既有句柄、租约和控制树，普通 Task 使用 Kernel 控制；不新增调度器或状态库。`controlCapabilities.pause = 'boundary'` 不承诺原生 Harness 内部暂停。

### 独立调用回答

`IndependentCallCommand.Respond`（`session.call.respond`）接收 `IndependentCallResponseRequest`：原调用控制作用域，加 `targetTaskId/interactionId/value`，`requestId` 为回答操作身份。宿主核对成员父链并复验父子写权限，Flow 回答保持原调度租约。value 必须是深度不超过 64 的 JSON 值；缺失或非 JSON 值不会自动转换。

`IndependentCallCommand.ResponseReceipt`（`session.call.response.receipt`）接收同作用域但不含 value 的查询，返回可选 `InteractionResponseReceipt`。查询只读，不获取写权限或重新回答；缺失表示未知。回执不含正文，且不代表恢复执行或整树完成。Flow 的 RunRespond 新增可选 responseRequestId，原 requestId 仍为交互 ID。

### 独立调用完整交互详情

`IndependentCallCommand.Interaction`（`session.call.interaction`）接受 `IndependentCallResponseQuery`，返回同作用域及 `IndependentCallInteractionDetail.interaction`。只有请求详情和状态，不含已保存回答。查询沿原路由与任务父链验证成员，且不获取写权限。详情超过 1 MiB 时报告 CALL_INTERACTION_DETAIL_TOO_LARGE，不能返回截断后仍允许批准的请求。`controlCapabilities.respond` 表示支持回答端口，当前授权仍在写入时复验。

### 独立调用的剩余任务停止

`IndependentCallCommand.CancelRemaining`（`session.call.cancel-remaining`）使用
`{sessionId, branchId, callId, executionSessionId, taskId, requestId, expectedEpoch}`：前五项须与
原持久调用路由及主执行完全一致，不能指定另一个 targetTaskId，也不能注入 lease 或 reason。
它针对已终结根下的剩余工作，独立于普通取消、暂停/恢复和后代单任务取消。

Session 先复用原调用归属解析，再检查调用者与执行 Session 的当前写权限。Flow 根进入
RunCancelRemaining，由 Flow 持有并围栏原调度租约；其他执行根进入 Kernel 同名机制。
任务终态、动态子任务屏障和清理责任仍由 Kernel 维护，Session 不另存执行状态。

`IndependentCallCommand.TreeCancellationReceipt`（`session.call.tree-cancellation.receipt`）
使用相同身份但不带 expectedEpoch。它是只读命令，返回原调用身份和可选 receipt，不打开
执行 Session、不恢复 Run、不重复取消。没有回执表示未知，不是允许重发。写路径缺少回执
明确报 CALL_CONTROL_RECEIPT_MISSING；错误身份、epoch、任务数或根终态报
CALL_CONTROL_RECEIPT_MISMATCH。接纳不代表物理清理完成，显示仍以 executionTree 为准。

`controlCapabilities.cancelRemaining` 是协议支持标记，UI 仍须结合根终态和剩余工作决定按钮。
旧宿主省略此字段时不能推断支持。日志沿用 call 控制通道，并区分 validate、ownership、
authorization、cancel-remaining 和 receipt；不记录参数、取消原因或底层错误正文。


## 子 Session 创建回执

`session.content.child-receipt(CreateChildInput)` 只读核对原 `sessionId/requestId/title/transfer`，返回 `ChildCreationReceipt`：`unknown` 没有原意图，`reserved` 已有固定子身份，`created` 原会话创建与执行存储准备已完成并保存回执。查询不创建、绑定、恢复、补存储或调用写租约；错误与损坏不会降级为空结果。DTO 只含父/子身份、请求身份与阶段，不返回材料或标题。

完成事实位于原 `content.child.<requestId>` 记录；它不等于子任务成功或资源停止，也不授予当前执行权限。完成后删除子 Session 不回退原回执；同一已完成请求不再创建，真正新建必须换请求 ID。旧无完成标记记录保留 `reserved`，只读查询不补写。`ContentTransferService` 保留公开入口，私有 `session/child-session-creation.ts` 负责身份和回执机制；表单失败仅查询同一冻结请求，缺少完成事实不自动重发。

机制、C4 与未完成的跨 Session 受管控制见 [合入计划第 80 节](https://github.com/nest-agentos/NestOS/blob/dad0311b165f1cf7a7b7295cefc1d8815ba26c66/doc/design/functional-merge-plan.md#80-子-session-创建完成事实与只读回执)。


## 独立调用的统一准入

独立调用只保留 prepare → 持久冻结 Kernel 计划 → 提交/核对原 Kernel 调用的路径。未配置准备器或策略时明确拒绝；没有普通 Session 队列降级。已移除无人使用的 guard 提交接点及宿主队列提交端口。跨 Session 执行归属、期限、取消与结算由 Kernel 机制承担。

旧记录缺少 Kernel 准备事实时返回模式冲突，不补造执行身份、不自动重新提交。接纳查询与执行投影分离；Web 和 CLI 读取同一 `session.calls.list` 投影。

## 准备直接运行的 Task 定义

根入口的 `prepareDirectRun(DirectRunPreparation)` 在实际提交前构造原 llm-flow TaskRunDefinition。输入是最小 DirectConversationInput（Session/实参、已解析配置、Round 与可选本轮 Harness 输入）、已装配 ContextSnapshot、工具目录、Skill 和宿主策略，不需要 SessionState、AbortController 或活动 Run。Context 装配、默认工具/MCP/Skill 解析及目标/授权准入仍先由原 Session/宿主完成；该函数不重新读取历史、不追加系统提示词，也不创建 Task 或发模型请求。

普通 ConversationRunCoordinator 通过同一准备函数再走 submitRun。受信编排宿主可以将返回的 JSON 定义交给 llm-flow 的 prepareTaskCall / submitTaskCall，继续使用 Kernel 的调用归属、目标身份、工作额度和清理确认。准备结果复制消息、工具和策略数据，后续修改源配置不改变已准备请求；程序版本选择、Invocation labels、普通 requestId 和旧直接提交的序列化顺序保持。已持久接纳的普通 Task 因而可以按原 requestId 核对。

Flow 使用图准备和工作区生命周期。直接运行准备器会报告显式无工具 Agent 或非法宿主预算等不支持的请求。Flow Agent 的业务入口见 [Flow 的同一独立调用主链](#flow-的同一独立调用主链)。


## 宿主直接调用准备

`prepareDirectConversationRun(input, ports)` 将默认工具、MCP、Skill、历史/材料装配与直接 Task 编译串成同一宿主准备路径，普通 ConversationRunCoordinator 也复用它。input 仅需准备请求身份、真实 Session/TaskInput、已解析 ExecutorConfig、Round ID、该 Session 的 RoundLog 和附件；不需要 SessionState、AbortController、活动 Kernel Task、事件总线或 DAG 插件。历史和资产端口由可信宿主绑定到实际目标 Session；该函数不是可由 RPC/模型自行授予目标或权限的新命令，发布身份与授权仍在已有准入完成。

返回 `{definition: TaskRunDefinition, context: PreparedConversationContext}`。context 仅保存实际装配的 id/digest、准备请求身份、时间、branch/head、profile、agent 与 tokenCount，不再复制消息或内容块，也不声称该 ID 已对应持久存储。definition 中包含本次实际输入与能力，可在序列化后交给原 submitRun 或 submitTaskCall；准备不提交 Task、不申请执行能力、不追加 Round，也不请求模型。低层 prepareDirectRun 仍接受已装配快照，供不需要 Session 历史的宿主使用。

输入和 DirectAgentPolicy 在首次异步读取前复制；默认工具列表与 Skill 返回后立即隔离，避免等待宿主上下文期间被外部修改。显式 Agent 的主提示、默认工具、MCP、Skill 策略保持原规则，系统提示先经 Context 预算，再进入 Task，不在编译后重复追加。Harness 继续跳过本地工具/Skill 装配，本轮资产按实际 Session 校验并物化，fork/续接的增量输入由原编译契约决定。

已有 frozen.branchHead 的 null 是明确的空历史，不能用最新 head 替代。frozen.contextProfile 的缺省表示当时没有 Profile，已选择的 revision 沿用不可变记录；不能在准备时换成最新分支设置。未冻结的旧调用继续读取当前分支选择。普通协调器只在准备后执行原提交与 Round/事件投影，Flow 保留原图准备、调度及工作区收尾。

诊断 `session.direct.prepare` 区分 input、tools-and-skills、context、tool-catalog、compile，记录安全请求/Session 身份、结果、错误分类、耗时及 token 数量；不记录消息、提示词、文件内容、原始错误正文或完整参数。日志回调异常不改变准备结果与原错误。

本接口提供准备结果，不代替持久调用接纳。独立业务路由仍须先持久冻结原准备结果，再由 Kernel 持有执行责任，并将真实目标 TaskRef 映射回 Round/Invocation；恢复不能重新调用本接口装配“同一次”调用。完整进度见[功能合入计划第 88 节](https://github.com/nest-agentos/NestOS/blob/dad0311b165f1cf7a7b7295cefc1d8815ba26c66/doc/design/functional-merge-plan.md#88-宿主上下文与直接调用准备共用同一入口)。


## 独立调用的持久 Task 准备

可信宿主可用 IndependentCallService.prepareTaskCall(input, {maxDepth, timeoutMs?, prepare}) 准备独立 Agent/Harness 调用。prepare 回调接收原子分配的 Invocation 与已绑定实际子 Session 的 SubmissionRequest，应复用 prepareDirectConversationRun；回调及完整计划不开放为 RPC/模型输入。类和运行时类型从根入口导出，正式 session.call.submit 由宿主调用准备与提交服务，旧队列记录继续提供原回执。

首次在原 conversation/call/<submissionId> 路由中声明 kernelPreparation.version=1、Invocation 和期限/深度策略；真正缺少路由时才产生 Invocation 候选，同一请求重试读取持久胜者。随后复用原幂等子会话创建和附件快照，验证准备结果的实际 Session、Round、Invocation、发布目标与空子分支，最终将 TaskCallPlan、精简 context 及摘要用原 shared CAS 一起保存。两个宿主准备出不同的有效快照时，后提交者返回已持久的胜者。保存失败不返回未提交计划；丢写回执后核对原记录。

返回 PreparedIndependentTaskCall，包含 operationId、caller（源 sessionId 与持久 requestId）、executionSessionId、invocation、plan、context。caller.requestId 在原路由首次保存，重试不能换成新的 Kernel 请求身份。它不是 SubmissionReceipt，也不是已运行或完成事实；原 inspect/List 不因准备而伪造 queue/history 接纳。调用宿主可用原 kernel.call 与 bindTaskCall 为 plan 授予确切能力，真正创建、调度、取消及资源收尾仍由 Kernel 持有。准备只保存本次调用的数据；写准备会取得原 Session 写端口，不宣称停止同一宿主已有任务。

inspectPreparedTaskCall 是冷读取，不获取 writer、不创建子会话、不装配上下文，也不发起执行。已完成准备的重放不重新读取目录或附件；当前分支/设置变化不改变原计划。准备失败但未提交计划时，原 Invocation、策略和子会话保留，允许宿主重新准备；这不代表任何已有执行“未开始”。不同标题、请求或期限/深度策略拒绝复用身份；显式新调用使用新的 submissionId，得到独立 Invocation 和子会话。

队列路由与 Kernel 准备路由按首次声明固定，同一身份不能互相解释。旧无 kernelPreparation 的记录沿用队列语义；新增 Kernel 路由要求所有应用 writer 升级后使用，不支持旧应用宿主回滚读取新路由。Session 写租约继续防止并发失权写，格式声明不替代授权。新写在异步准备结束后复验两侧写权限，损坏摘要、未知版本与身份不符明确拒绝，不静默重建。

诊断 call.prepare/call.prepare.inspect 区分 validate、route、attachments、prepare、persist、lookup、plan，带安全源/目标 Session、operationId、分类与耗时，不记录计划、正文、文件或原始错误。Kernel 执行引用与 Round/Invocation 的关联见 [原查询与 Kernel 事实](#独立调用的原查询与-kernel-事实)。持久路由保留原计划。详见[功能合入计划第 89 节](https://github.com/nest-agentos/NestOS/blob/dad0311b165f1cf7a7b7295cefc1d8815ba26c66/doc/design/functional-merge-plan.md#89-独立调用在原路由中持久冻结-task-计划)。


## 已准备独立 Task 调用的可信宿主提交

`IndependentCallService.submitPreparedTaskCall(input)` 只消费原路由中已经保存的准备计划；缺少计划报 CALL_PREPARATION_REQUIRED，不在此阶段重新装配目标。它复验源与目标 Session 写权，使用已冻结 caller/plan 进入原 Kernel 调用 SDK，再核对真实的源 Task 接纳记录。返回 `IndependentTaskCallAdmission {operationId, invocation, executionSessionId, submission: TaskSubmissionReceipt}`，不新增路由执行状态或 callerTaskId 指针，也不返回伪造的队列或历史完成回执。

`inspectTaskCallSubmission(input)` 冷读取原计划并按同一完整 TaskSpec 查询 Kernel；没有准备或没有保留的接纳返回 undefined，内容冲突、存储损坏和其他读取失败仍抛错。它不取得 writer、不恢复 Session、不调用旧队列。提交或能力绑定发生异常时可能已经接纳，异常不能改写成“未发送”；重试必须保留原身份。源 Task 的接纳、目标实际 TaskRef、调用结果与 Round 历史完成属于不同事实，接纳回执不确认后三者。

这两个方法仅用于可信宿主，没有注册成新的 RPC 或替换现有 session.call.submit。诊断 call.submit.prepared / call.submit.inspect 沿用安全操作身份、源/目标 Session、阶段、分类和耗时，内层 SDK 记录实际 caller Task ID；不输出准备计划或输入。正式入口、TaskRef 与历史恢复见 [原查询与 Kernel 事实](#独立调用的原查询与-kernel-事实)。见[功能合入计划第 90 节](https://github.com/nest-agentos/NestOS/blob/dad0311b165f1cf7a7b7295cefc1d8815ba26c66/doc/design/functional-merge-plan.md#90-以原-kernel-事实提交和核对已准备调用)。


## 已发布独立调用的宿主准备入口

initializeConversationSystem 在已配置独立调用宿主时返回 independentCalls；应用运行时也保留同一可信服务。`independentCalls.prepareTaskCall(input, {maxDepth, timeoutMs?})` 可直接使用装配时注入的发布目标准备器，无需调用方构造 ExecutorConfig、TaskSpec 或上下文快照。显式提供 prepare 回调的旧可信调用方式保持兼容；显式无效回调不能静默替换成默认实现。该服务属性不属于 RPC 或 UI 契约，没有开放客户端提交计划的命令。

准备器经 SessionManager.prepareIndependentTaskCall 和原 SessionRunCoordinator 读取真实子 Session，核对 independent-call 来源、父归属、空分支和原 Invocation；复验写权后，使用原 AgentResolver 解析确切发布身份，复用队列的目标与连接冻结规则、工具/MCP/Skill 和 Context 装配。只接受已发布的直接 Chat/Agent/Harness 实现，未发布旧定义和 local 根调用拒绝；普通 Agent 不静默丢弃结构化参数。Flow Agent 仍报 CALL_GRAPH_PREPARATION_REQUIRED，不能借裸 Task 调用绕过工作区收尾。

准备与普通运行共用只读输入准备函数；只有原普通提交路径写入 executionModeLocked。准备不会绑定视图、入队、创建 Kernel Task 或 Round，也不锁定子 Session 的运行偏好。已持久计划的重放直接返回原计划，不重读新草稿或发布目录。源与目标权限在原服务持久保存前复验，管理器在异步准备后再次检查目标写权。

诊断 session.call.prepare 区分 input/permission/published-target，携带入口捕获的安全 Session/operationId、分类、结果与耗时，不记录用户输入、附件、策略正文或原异常。单独调用准备接口不会执行模型；正式 session.call.submit 现由宿主对普通已发布 Agent 选择持久准备及 Kernel 提交，接纳、输出与历史完成分别核对。Flow 与 Flow Agent 的图准备见下文。已有队列记录继续按原路由核对。


### 独立调用的原查询与 Kernel 事实

原 session.call.inspect 识别已冻结 Kernel 路由，仅按原 caller 规格核对接纳；list 与控制另经 Kernel 验证实际目标，不让历史写入影响接纳核对或取消。inspect 的回执返回 evidence=kernel、callerExecution；list 的回执另含已存在的真实 primary execution；列表分别返回 callerState、目标 executionState 和 historyPending；exitStatus 直接区分 Kernel 的成功、失败和取消，phase=done 本身不代表成功。已接纳但未生成目标时仍为 accepted，不伪造目标；失败、取消及源宿主重启后仍可核对同一关联。原队列路由保持原语义。

没有新增 Session 公共执行查询命令或重复执行状态。未提交 Kernel 的计划不能凭子队列回执变成 accepted。Round 的摘要、发布身份、Invocation、实际目标和索引必须匹配后才能用于历史摘要；未索引文件保留 historyPending，不展示为已提交历史。查询不获取 writer、不恢复执行、不因历史失败重跑目标。

正式入口按原路由固定执行方式。新普通已发布 Agent 由 app-core 选择 Kernel 路径（深度 8、允许持久人工等待）；Flow/Flow Agent 和旧队列记录不自动迁移。宿主共享同一 IndependentCallService，视图关闭不关闭后台历史观察。启动 recover 只跟随已有 Kernel 接纳，恢复尚未绑定的原 caller，等待收尾后从真实 target 写终态 Round；没有接纳的准备记录不派发。reconcileTaskCallHistory 是宿主内部恢复方法，不是 RPC，不执行模型或工具。RoundLog.commitExpected 允许完全相同的正文补交缺失索引，内容不同或空分支已变化明确拒绝。失败记录 call.history.recover / call.history.reconcile 的阶段、身份、错误分类和耗时，下次宿主恢复或原请求重试继续处理。父卡片从 Kernel 事实展示运行/失败/取消及待保存历史；正文结果仍以已提交 Round 为准。


### Flow 的同一独立调用主链

新独立 Flow 和 Flow Agent 经同一 session.call.submit 持久准备进入 Kernel。SessionRunCoordinator 复用原参数/连接冻结与 flowSpecification，ConversationRunCoordinator.prepareDag 复用上下文装配并输出原 aggregate Task 定义。IndependentCallService 按 Kernel 验证的真实目标调用原 RunResume；不再让队列重复派发这个请求。终态结果与实际 Flow 修订、参数和主 Task 写入原 Round，父卡片沿用现有读取、交互和控制。旧队列请求保持原路由身份。


### 独立调用的恢复目录

历史队列调用保留只读回执与列表投影，缺少 `kernelPreparation` 不影响同一来源 Session 的新调用查询；新的提交仍只接受持久冻结的 Kernel 计划，不恢复队列提交降级。

独立调用的 caller Task 声明 `recovery: {scope: "session.call.history", key: operationId, until: "acknowledged"}`，在接纳事务内进入 Kernel catalog 的待办索引；仅 prepare 不登记恢复责任。启动通过 `kernel.listRecoveryTasks("session.call.history")` 读取精确 caller 引用，再按 key 读取原路由，不枚举 Session 或历史调用。执行结算并核验 Round/提交索引完成后，`acknowledgeTaskRecovery` 同事务确认 Task 与移除待办；终态但历史未提交的 caller 仍保留。历史提交后确认丢失可在重启时只核对并完成确认，不重提执行。恢复 I/O 阶段最多 8 个并发，长时间等待不占用并发槽；暂停 Session 不自动续办。旧 membership 文件、兼容扫描及回填已移除。

### 提取助手正文

`assistantResponseText(round)` 从 `@nestos/llm-session/contracts` 导出，只拼接 assistant 的文本内容，不包含 reasoning/thinking、工具、图片或用户输入。生成回填与应用层的 `ApplicationBackend.sessionResponse` 共用此实现，后者提供按分支、轮次或提交操作选择结果的只读 API。

工作台与最近活动列表对已授权的可见会话调用 `sessionActivityPage`。内核在任务状态变更的同一事务增量更新 `index.seq` 中的 `activity/summary/1`，保存各阶段计数、待处理数量和最近结束记录。可写宿主首次启动按 32 个会话一批迁移，校验会话归属及任务数量，完成后登记版本。后续批量查询先解析存储绑定，再在同一快照核对活动修订号、任务数量和会话状态。仅缺失或校验失败的条目需要单独复核。

项目标签在 `tags.seq` 内同步维护 `navigation/1`。项目初始化时补齐已有标签索引。首页按授权项目批量取标签目录与文件标识，小目录附带非文件资源的标签映射。超过 64 条记录或映射序列化长度超过 8192 个 UTF-16 代码单元时，仍按资源键查询标签。此阈值只决定是否内联，所有记录都保留。

工作台默认首屏和续页使用 `listActiveRootWindow`。支持结构化 SeqFile 的后端在 `folders.seq` 的 `session-roots/` 上维护目录、归档时间和修改时间两组复合索引。首次定义时回填，以后随导航摘要同事务维护。查询只接受宿主已授权的普通目录，SQL 先排除归档并按修改时间倒序取候选，再在同一快照读取摘要、迁移标记和子项计数。50 行首屏最多取 53 个索引键、52 个摘要，未限制 SQLite 内部扫描量。遇到边界同时间、迁移中、超过 100 个目录或后端不支持时沿用逐目录分页。续页按上页末项的时间上界查询，最多多取 8 条同时间候选，按浏览器路径排除已展示项。边界超出窗口时恢复逐目录游标。总管目录独立鉴权，候选绑定按 ID 批量核对所有者和归档状态。远端和蜂群保留各自的授权来源。

`listSummaryPage` 使用 navigation-version=4 的目录/来源/修改时间有序摘要索引，在底层限制返回行数；不加载 history、UI 草稿或完整 manifest。索引随权威摘要原子维护，升级时重建。仅为可见项按需批量补充 `parentTitle`；完整组织检查仍使用原有仓储接口。

智能体定义目录完整加载，不以交互搜索默认 50 条作为注册边界。优先在注入的定义文件视图中遍历元数据；仅支持搜索的视图读取全部分页。正文读取最多八路并发，坏记录单独分类并脱敏记录，扫描完成后统一替换内存索引；发布身份继续读取既有修订存储。队列接纳前的精确目标解析失败携带 `executionOutcome: not-started`，不得将该确定拒绝归为提交回执未知；接纳后的传输或执行结果未知仍沿原身份核对，不重发。

`session.instructions.edit` 的 `cancel` 操作按 revision CAS 在原队列持久化 `cancelledIds`，可以取消尚未接纳或仍在等待的提交，并阻止相同 ID 的迟到请求。取消回执与队列同一份存储，重启或丢回执后读取核对；取消身份不随普通接纳历史的有界裁剪丢弃。已派发、结果不明或已有接纳历史但缺少轮次的请求不能用该入口推断原结果，仍沿既有轮次控制核对。显式取消只证明停止后续执行，不声称撤销已经发生的副作用。

重启若发生在执行结束与对话历史收尾之间，指令队列保留原指令为 `uncertain`，不能重发。恢复只在原 Session/分支、提交摘要、Round、Task 与 invocation 身份一致且整棵执行树已结算时，从正式 Task exit 投影原 Round 的终态和输出。失败仍记录失败；未结算、缺失或身份冲突保持阻塞。仅由恢复引起的暂停可在正式历史补齐后释放；用户手工暂停不自动解除。诊断使用 `session.history.recover`，记录阶段、身份、实际终态和耗时，不记录正文。

### 持久独立调用控制

`controlIndependentCall(ports, journal, request, keys?)` 在现有独立调用控制命令之上提供持久编排。请求为 `{sessionId, callId, requestId, action}`，action 是 pause/resume/cancel；返回 accepted/paused/resumed/cancelled/unknown。同 requestId 的动作或目标变化返回 `CALL_CONTROL_IDEMPOTENCY_CONFLICT`，即使原调用已终结也不能换动作。调用方与执行树同时终结才满足 `independentCallSettled`。

`CallControlJournal` 仅要求 get/update/claim；update 和 claim 必须跨所有写者原子化，claim 必须在发出控制命令前持久保存。库先冻结请求和原 executionSessionId/taskId/epoch，只有首次 claim 执行写命令，后续只查原请求回执；查询不携带已过期的写入 epoch。claim 后但发命令前崩溃也保留 unknown，不猜测未执行并重发。

默认 key 是 `independent-call-control:` 加 Session/request 身份。可信宿主可注入旧 key/legacyKey；旧 submitting 标记保持不变，旧 query-only 暂停/恢复记录按明确 action 兼容，withdraw 按原 resume 意图核对。不支持的控制、坏记录、目标变化及缺失回执保留具体原因。`DurableCallControlPorts.log` 只接收操作身份、阶段、结果、错误码和耗时，日志异常不改变已持久结果。

本机制不依赖 Kanban、应用目录、项目、提示词、UI 或通知；NestOS 的直接 submission fallback 留在宿主。底层授权、调用成员、Flow/Kernel 控制和回执校验仍复用 `IndependentCallControls`，不创建第二套执行器。

### 宿主提交与执行观察端口

`createSessionSubmission` 由宿主注入 contexts、repository、Kernel inspection 和可选 writer 准入，只发送正式 Session Submit 并观察同身份 Round/Task。`createPublishedOperation` 复用 IndependentCallService 的 prepare/submit/inspect，读取已发布 Flow 的正式 Return。二者不另建队列，unknown 只观察，不重发原输入；Round 结算未追上已结束 Task 时继续报告 running。执行树的结算/不确定性归 Kernel 的 taskExecutionStat。原 app-core/run 的实现已删除，调用方直接使用 llm-session 公开入口。

`createSubmissionControl` 在原 Session 中控制原 Round 的 primary Task，复用 Kernel 执行树事实和 Flow 正式控制命令；队列撤回以持久回执确认，丢失响应只查询原请求，不重发。

### 导航页的存储快照

会话目录按逆序时间和会话 ID 定位一页键，在同一只读快照批取该页摘要和 moving 标记。仅根会话页同时取子项计数。迁移中的会话不显示，续页游标仍按本次读到的最后一个存储键推进。普通分页不扫描全部迁移记录，也不打开会话历史。无键分页能力时，按有序范围读取至多一页加一条，再批量核对标记。
工作台单次导航共用一次目录读取。首次初始化从现有导航键和待删除键回填 `folders.seq` 的 `directory-presence/1`。创建、跨目录移动、移除和删除请求在同一事务维护非空前缀。未建索引时保留原查询。请求结束后释放快照，权限仍逐次核验。
本地 HTTP 宿主就绪后预热普通会话首屏和最多两个总管目录。单个目录预热最多探测 129 条，超过 128 条则跳过缓存，正常读取不截断。进程内最多缓存 16 份未授权的原始存储页，按文件夹、分页边界及 `directory-version/1` 精确匹配。摘要、移动和删除标记变更在写事务内更新版本。缓存不保存授权结果，命中后仍校验当前用户和归档绑定。



会话活动检查在支持只读事务的存储上使用只读快照，在同一批次读取会话记录、活动版本、事件游标和最后活动时间。任务状态与活动投影在该快照中核对，只有旧记录缺失投影时才批读对应任务正文。无只读事务能力时保留原事务路径。
