# 核心集成链

独立 llm-ui 的 Chat/Flow 通过宿主 source 发布事实、actions 提交意图，操作结果进入宿主持有的 OperationLedger；视图关闭只释放 UI。以下原产品的 Session/Kernel 接线与编辑器兼容实现位于 llm-ui-adapter。

> 详细架构参见 [architecture.md](./architecture.md)

## 1. VFS 全栈链（@nestos/vfs-core）

```
vfs-ui (VFSUIShell)
  → IFileSystem (vfs.openFileSystem(rootPath))
     → FileSystemView.driver (IFSDriver) → VFSEngine → IStorageBackend
```

| 步骤 | 组件 | 关键文件 |
|---|---|---|
| 1. 创建 | `createVFS({ rootBackend, additionalMounts, devices, plugins })` | `https://github.com/nest-agentos/vfs-core/blob/main/src/impl/factory.ts` |
| 2. 引擎 | `VFSEngine` — 路径解析、系统节点映射 | `https://github.com/nest-agentos/vfs-core/blob/main/src/impl/engine/` |
| 3. 管理器 | `VFSManager` — 挂载/设备/插件 | `https://github.com/nest-agentos/vfs-core/blob/main/src/impl/services/` |
| 4. 文件视图 | `FileSystemView`（组合多个挂载点，按路径归一化） | `https://github.com/nest-agentos/vfs-core/blob/main/src/impl/services/` |
| 5. 存储 | `IStorageBackend`（IndexedDB / LocalFS） | `vfsdriver-*/src/` |

重命名使用路径型节点 ID，因此必须同步整条运行链：

```
node:renamed
  → VFSStore 原子迁移节点、后代路径和 active/selected/expanded 状态
  → app-shell/browser/editor-connector.setTitle() + updateNodeId()
  → LLMWorkspaceEditor
      ├─ StateManager / HistoryView 内嵌 MDX owner
      ├─ SessionRegistry / active task
      └─ RoundLog / manifest 路径缓存
```

HTTP 工作台通过一次 `GET /api/v1/bus/project-files` 打开普通项目文件，获取正文、节点、写权限和快照版本。保存携带该版本及稳定的操作 ID，并用原 ID 核对断网时丢失的回执。改名和删除通过工作台已订阅的 AppBus 事件同步标签。编辑中发生变更时保留草稿，保存时再检查版本。二进制预览、附件和文档内会话按需访问。浏览器本地开发和桌面继续直连各自的本地文件系统。

文件入口先识别 UTF-8（含 BOM）和带 BOM 的 UTF-16，再对常见文本类型尝试识别 GBK/GB18030。编辑器接收 Unicode，保存沿用读取时的编码和 BOM。原编码无法表示修改时，保存失败并保留原文件与编辑草稿。HTTP 正文返回的可选 `encoding` 随稳定操作 ID 和读取到的 revision 提交。超限项目文本的只读预览按同样规则解码前 256 KiB。

普通项目文件的源码阅读位置保存在当前用户的 `etc:/ui/file-reading-positions.seq`。每条记录以项目 ID 和文件相对路径为键，值只有一基行号。打开项目文件随正文查询读一条记录，不扫描全表。滚动停下后合并更新，保存进度不改文件正文、元数据或 revision，只读文件也能续读。位置以文件路径为准，改名后使用新路径；Markdown 渲染预览和 HTML 预览没有源码行号定位。

普通 TXT 文件的标题栏「目录」按需扫描已打开的文本。允许行首缩进，识别 `第123章`、`第十二章` 等章节前缀。「第」和「章」之间接受汉字或数字。章节按原文顺序显示，选择后定位到该行。章节缓存随编辑器文档版本更新，打开目录无需再读文件。

刷新文件目录不会清空会话导航缓存或重新查询项目导航；隐藏侧栏不读取其目录树。目录和侧栏可消费同一份有修订约束的节点种子，保持外部新增文件可见；侧栏显示时仍保留现有树状态恢复流程。

工作台侧栏未保存页签偏好时默认进入「标签」，已有偏好沿用上次选择。项目选择器与页签共用一行，侧栏过窄时分行，长项目名在选择弹窗中完整显示。工作台关闭最后一个窗口后，桌面展示欢迎页，手机回到侧栏，欢迎页不计入窗口列表。手机列表与正文由 app-shell 的 `setupMobileWorkspaceView` 切换，再由 `installMobileShellState` 决定底部导航是否隐藏。邮件按已激活会话、看板按非根资源判断详情，不能把空阅读器或看板根目录页面当作详情；进入列表保留底部导航，正文仍使用共享返回按钮。手机回退到列表时立即显示侧栏并恢复目录范围，历史记录中保留的资源路径不会触发正文重开。看板侧栏由宿主通过 `createVFSBrowser` 装配，独立 `kanban-ui` 负责正文。

非聊天页面的主题和界面文档预读与事件基线并行；业务快照仍在基线完成后读取。看板侧栏与正文只共享进行中的目录读取，完成或失败后立即释放，不持久缓存权限或目录结果。创建看板或展示事项详情时才按需读取当前身份。设置编辑器通过可选异步加载函数注入，配置页/工具箱编辑器打开时才加载；邮件、日历、数字分身及会话工作区模块按路由导入，看板 Markdown 渲染器仅在详情需要时导入。HTTP 应用的大 JSON 回包按 Accept-Encoding 协商 gzip，压缩前检查原有大小上限，保持 no-store，审计不记录正文。

看板的工作区、决策和日志页签在正常导航时可使用宿主侧栏已加载的摘要作为只读展示投影，复制后使用，不修改原投影；目标数据仍从后端读取并授权。事件失效和本地提交清除宿主投影，显式刷新仍读取权威目录；无可用投影时，目录与目标列表并行读取。身份只在事项详情、创建看板及兼容的独立自动选择入口需要时加载。返回已打开窗口保留原 DOM、草稿和列表，不重复加载。

笔记工作区通过 `navigationView({fileFavorites: true, ...})` 一次准备根目录、展示偏好与收藏。工作台全局收藏和笔记复用同一个侧栏组件，分别使用项目收藏服务和工作区 UI 文档。详见[笔记与项目收藏夹](design/project-favorites.md)。

笔记工作区只注入 `loadPrompts`，打开学习管理视图时才与 MDX 适配模块并行加载预设；只读学习入口不加载创建预设，加载失败保留安全错误码并可重试。导航在激活工作区之前发出 `NAVIGATION_EVENTS.START`，解除目标页面加载状态后发出 `END`，包含独立操作 ID、工作区控制器是否已创建、结果和耗时，不含资源路径或正文。HTTP 客户端将操作 ID 映射为 trace ID，因此 pushState 导航不再依赖 hashchange 才切换追踪；已发出的请求保留原父链路；浏览器迟到的 hashchange 不覆盖操作追踪。超过 1 秒的慢导航及失败导航通过现有 reportClientDiagnostic 通道异步记录元数据，快速或被后续导航替代的操作不上报，不重试业务命令。

### 窗口、会话与蜂群的更新路径

- `libraries/workbench` 负责窗口身份、注册、排序、选中和批量关闭。同一轮通知复用窗口列表。宿主管理 DOM、编辑器、权限与布局持久化。标签按稳定身份复用元素，未保存状态不变时跳过重复通知。批量关闭保留逐个核对和确认，合并相邻布局更新，每个工作区最后处理当前窗口。
- 标签栏超过 100 项时由 `TabBarViewport` 按可见范围挂载标签，未激活的恢复面板延迟挂载。窗口管理按全量结果搜索和排序，每页最多 100 项。弹窗打开后按可见行补充描述，共享 4 个并发读取名额。缺少可见性观察能力时读取当前页。显式搜索可能需要补读所有缺少描述的窗口，关闭弹窗后停止排队。
- 本地会话活动按已加载的会话及别名去重，每批最多查 32 个会话。远端状态按项目快照建索引，等待用户处理的标记通过已有视图刷新通道更新。仅打开蜂群详情时加载房间页面。
- 蜂群调度列表读取期间收到多次失效通知，只保留一次待刷新请求。阶段尝试和快照按身份关联，优先显示最近记录，按 50 条展开。房间候选在全量搜索后分批显示。交互蜂群排队时展示调度状态，取得房间身份后切换到房间。归档按真实回执更新，迟到的读取无法恢复已归档的记录。

测量范围、压力样本和复现命令见[工作台性能验收](design/performance-regression.md#工作台会话与蜂群调度)。

## 2. LLM Chat 链（Direct 会话）

工作台会话列表勾选 2–24 个平台会话后可打开「监视会话」。网格复用独立 `llm-ui` 的只读输出视图和工作台观察源。滚入视口的卡片按需加载，每批最多 6 个会话。每项首读最多沿当前分支扫描 12 轮，分页按历史父节点继续。运行中的最新一轮读取主任务最近 128 个已持久化事件中的可见文本。点会话标题走常规编辑器打开用例，保留目录标签内的监视视图和各卡片的滚动位置。隐藏时暂停读取，显示后补读，关闭时释放监听。

工作台侧栏「标签 → … → 最近活跃会话」默认打开「最近活跃」。点击后才通过 `readRecentProjectSessions(ids, {recentOverview: true})` 查询标签页选中的可读项目，支持多选。「所有项目」查询全部可读项目，不受「我的会话」保存的选择影响。服务端按项目和分组分页读取未归档会话摘要，结合本地执行活动、原生会话状态及可用观察结果，排除总管与房间内部执行。只列主会话，包括已完成的会话。已阻塞的会话置顶，组内及其余会话均按最后活动时间倒序。本地取摘要更新时间与内核执行活动时间的较新值，原生取会话与执行活动更新时间的较新值，单纯的观察更新时间不参与排序。每页读取 50 条，匹配前可扫描多页，3.2 秒后不再发起新一页读取。部分来源失败或超时保留已有结果，显示具体原因和重试入口。返回最多 25 条匹配项，第 25 条仅用于提示超过 24 张卡片的展示上限。

「最近活跃」在进入时确定展示范围，卡片复用工作台观察源和按需输出读取，完成后保留结果。切换至「我的选择」可恢复手动选择的会话，自动展示不会改写已选列表。项目视图保留原有进入方式。手动选择按项目时间线合并最近 50 条会话，可勾选 1–24 条进入概览。原生会话通过有项目授权的摘要接口读取正文，摘要能力及历史来源不可用时在对应卡片显示错误。

总管入口直接进入独立的受保护项目，复用工作台的会话、文件、梦境、蜂群导航和窗口。已有管理会话保留身份和存储位置。打开或创建管理会话通过服务端管理端口检查所有者与权限。资源、调度和操作确认使用原管理服务。编辑器使用打开响应中的会话快照呈现正文，实时观察接上同一会话的状态后继续更新。主区渲染后，按可见性加载会话侧栏。

HTTP 冷启动会话深链由 `workbenchView({initialSessionId})` 并行准备工作台和一个 `initialSession`，旧视图保存后才 `activate`。配置选择器消费 `chat.configuration` 的已就绪快照与共享订阅；主题和工作台 UI 文档按路由合并预取。事件注册后直接消费同会话的已观察快照，避免额外 GetSnapshot；普通切换保持 openSessionView → 保存/释放旧视图 → activate 的顺序。

后台 Task 恢复通过宿主注入的 `readTaskAttachment` 回调一次读取活动任务和待审批 ID，不改变前端会话绑定；无候选跳过重复 Flow 列表读取，有候选继续新鲜读取 Flow 归属并校验编辑器代次后附着。未注入时使用原 Kernel 端口。Flow 列表属于只读命令，不触发全域失效或等待写入的订阅屏障。

打开 Session 时，`SessionService.loadSession` 只绑定一次，完成目标分支选择后复用 manifest；输入状态在 HistoryView 创建前读取。新建 API 的侧栏刷新与编辑器打开并行。历史链读取和首屏 Markdown 去重的证据见 [Session 性能审查](./design/llm-ui-session-performance.md)。

默认本地 Session 编辑器从已绑定快照投影最近 24 个消息组，页边界补齐同一轮。历史顶部和提问目录可继续加载更早消息，已挂载的消息保持原位，打印时补齐完整历史。宿主绑定仍保有当前分支快照，存储和 HTTP 传输尚未按此页面裁剪。

原生会话输入状态栏在打开详情时异步读取额度。只有协商 metrics 的绑定发起查询；AGY 支持手动请求后台刷新，先展示带观测时间的缓存，再打开时读取更新。查询不占用发送或停止通道。

工作台侧栏标题区通过 npm 包 `@nestos/vfs-ui` 的工具栏动作定义呈现创建和刷新入口：“所有项目”只提供新建项目，进入项目后隐藏新建项目及切换器中的创建选项，仅提供新建会话；创建会话继续校验项目归属。导入、导出统一收进宿主标题区的“…”菜单，所有项目及项目内均可使用，操作读取点击时的选择与当前项目，导入完成只刷新列表，不自动打开首个结果。项目内菜单保留“项目操作”，继续使用原项目资源菜单。刷新经 `SessionWorkbench.refresh` 使导航缓存失效并刷新资源树、项目切换器与当前目录列表，等待现有刷新队列完成，复用工具栏的去重与禁用状态，不重新创建已打开的编辑器或恢复输入草稿。

从顶层导航或开始页进入工作台时显示所有项目，不恢复缓存的项目或会话正文；历史标签仍可主动选择。项目行单击只选择，双击、键盘 Enter、菜单“进入项目”或项目切换器的明确选择才进入项目；展开、勾选、创建项目、导入及后台刷新不切换项目。异步项目选择在工作区隐藏、切换项目或销毁时失效，旧结果不得发起导航。明确的深链接和历史前进/后退保留其资源目标。

当前桌面标签和窗口列表在固定按钮后提供全屏入口。窗口列表先按原有导航打开目标，再将当前编辑器原地放大到应用视口，保留草稿与编辑器状态。桌面全屏时移除标签栏，在窗口标题栏的向上箭头和更多菜单之间提供还原按钮。也可按 Esc 退出，关闭或切换当前窗口时恢复原布局。手机不提供全屏操作，桌面缩至手机宽度时退出全屏。

远程项目根的菜单保留重命名，提供“重新挂载为…”的只读/读写选择和“卸载项目”，隐藏复制、移动和通用删除。重新挂载先保存并关闭本项目标签，调用 `remountProject` 校验服务端导出权限、更新持久绑定并撤销旧视图；若原先打开了本项目资源则重建该资源，否则保持所有项目视图。卸载走独立后端 `unmountProject`，仅移除本地接入和本地会话，远端目录与原生会话保留，离线不阻止卸载。MCP 详情通过项目服务订阅显示当前挂载及客户端权限，不复制权威状态。

远程原生会话类型目录（如 codex · codex-main）的目录工具栏和侧栏提供“新建会话”，目标绑定当前项目及 profile，不回退本地会话。按钮复用后端投影的 `@new` 条目，无额外 profile 探测；只有可写挂载且 profile 声明 create 时返回该入口，归档页不显示。点击仅打开持久草稿，首条消息发送时经 ProjectConversationPort 执行原生 create/turn。分页和多个类型的侧栏路由缓存有界，后端仍在执行时检查授权。

```
ChatInput.send (llm-ui)
  → SendMessageCommand
    → llm-session SessionManager.sendMessage()
      → ConversationRunCoordinator
        → 对话：仅保留联网检索能力；执行：保留 Agent 已授权工具
          → session.submit(llm.chat / llm.agent，优先 v2)
          → bindCapabilities(llm[/tool] handle)
          → kernel drain → DurableAgentProgram.reduce → llm.chat effect
            → kernel-adapters LlmChatEffectAdapter（assertEffectGrant + chargeBudget）
              → ILLMService.chatStream
                → LLMServiceAdapter → LLMDeviceDriver.ioctl(CHAT)
                  → provider（OpenAI/Anthropic/Gemini）→ SSE 流式
```

| 步骤 | 组件 | 关键文件 |
|---|---|---|
| 输入 | `ChatInput.triggerSend()` | `llm-ui-adapter/src/components/input/` |
| 命令路由 | `SendMessageCommand` / `SlashCommandRouter` | `llm-ui-adapter/src/commands/`, `shell/` |
| 会话 | `SessionManager.sendMessage()` | `llm-session/src/session/session-manager.ts` |
| 编排 | `ConversationRunCoordinator`（Direct / Flow 分流） | `llm-session/src/session/conversation-run-coordinator.ts` |
| 程序 | `DurableChatProgram` / `DurableAgentProgram` | `llm-tasks/src/durable/` |
| 能力绑定 | `bindCapabilities` → capabilities signal | `durable-kernel/src/application/capabilities.ts` |
| Effect | `LlmChatEffectAdapter`（llm.chat） | `kernel-adapters/src/effects/llm-chat-effect.ts` |
| LLM | `ILLMService.chatStream` → provider | `kernel-adapters/llm/llm-service-adapter.ts`、`https://github.com/nest-agentos/driver-llm/blob/main/src/` |

输入工具栏提供「对话 / 执行」：`executionMode` 随 Session settings 保存，发送时写入 `SendIntent.execution.mode`，在异步上传/任务准入前复制。Task 固定 `labels.executionMode`、工具列表和预算；执行中的模式按钮禁用，程序恢复不重新读取 UI 设置。对话模式只允许已授权的 WebSearch 客户端工具或 Provider 内置搜索；执行模式使用 llm.agent，最多 50 次模型交换，外部操作继续审批。Flow 选择后禁用该开关，按 Flow 定义执行。两种模式均使用既有 Context/GC。

执行模式工具链：app-core 的 `resolveHarnessToolIds` 从 Session 工具目录选择已启用的 Read/Glob/Grep/Write/Edit/Bash → llm-session 仅在 Agent 未配置 toolIds 时采用该默认集 → `resolveTools` 装配定义 → Task 固定 tools/allowedToolIds。显式空白名单不回退，无工具时显示错误。ToolDeviceDriver 将内置工具编码为 `type: function` + `function.name/description/parameters`，供模型适配器使用；文件操作仍经 Session VFS。

工具结果回传：OpenAI 兼容适配器必须保留 assistant 的 `tool_calls`，并把 `thinking` 映射为 `reasoning_content`，随后才能发送带 `tool_call_id` 的 tool 消息；丢失前者会使 DeepSeek 拒绝第二轮请求。CLI 流式工具往返回归见 [prompt-harness.test.ts](../apps/cli/tests/prompt-harness.test.ts)。

会话右键/顶部「重新运行」统一调用 `LLMWorkspaceEditor.commands.rerunSession`：关联 Flow 进入参数表单；Chat/Harness 从当前分支最后一条用户消息调用 `SessionCommand.RegenerateFromUser`。已有回复时创建替代分支，新的 Task 重新执行工具，保留旧 Task；使用当前工作区文件状态，不撤销旧文件修改。执行模式在点击时固定，重复点击只提交一次，切换会话或关闭编辑器取消尚未提交的操作。消息旁「重新生成」仍可选择指定轮次。回归见 [session-rerun.test.ts](../ui/app-shell/tests/session-rerun.test.ts) 和 [harness-default-tools.test.ts](../backend/app-core/tests/harness-default-tools.test.ts)。

## 3. DAG Flow 链（CLI 工作流）

```
cli run (apps/cli)
  → config.ts: loadWorkflow（YAML → validate）
  → run-definition.ts: compileRunDefinition → runtime.ts compileDag（编译 tasks/edges/route 条件）
    → toDagRunSpec（RunDefinition → DagRunSpec）
  → runtime.ts: createCliRuntime
      ├─ openLocalFSBackend → createVFS
      ├─ createKernelRuntime（createKernelAdaptersRuntime + new Kernel + registerDurablePrograms）
      └─ DurableFlowExecutor（core.dagPlugins = createBuiltinDagPluginRegistry）
  → DurableFlowExecutor.submit(sessionId, DagRunSpec)
      → 就绪节点逐个 session.submit(TaskSpec) → bindFlowTaskCapabilities → start
      → kernel drain → 节点 program（llm.agent / flow.value / flow.human …）
      → 数据边经 extractNodeOutput 注入下游
      → route/loop/spawn/compensate/on_failure 动态调度
  → FlowAggregateProgram 汇聚 {nodes} → selectFinalResult → RunStore 落盘（result.txt/artifacts）
```

| 步骤 | 组件 | 关键文件 |
|---|---|---|
| 配置 | `loadWorkflow`（YAML → validate） | `cli/src/config.ts` |
| 编译 | `compileRunDefinition` → `compileDag` → `toDagRunSpec` | `cli/src/run-definition.ts`、`cli/src/runtime.ts`、`app-core/src/run/run-definition.ts` |
| 装配 | `createCliRuntime`（vfs + `createKernelRuntime` + flow） | `cli/src/runtime.ts` |
| 调度 | `DurableFlowExecutor.submit` | `llm-flow/src/flow/executor.ts` |
| 插件 | `createBuiltinDagPluginRegistry`（transform/reduce/route/spawn/agent/human） | `llm-flow/src/flow/builtin-plugins.ts` |
| 结果 | `selectFinalResult` → `RunStore.writeResult` | `cli/src/run-store.ts` |

## 4. App 装配链（app-shell）


正常入口为 `#/start`，只读取主题；`onShellReady` 结束全局启动提示。选择工作区后创建侧栏，用户点击或显式深链才进入正文加载链；持久展示偏好和历史标签不代表打开意图。工作区创建 Promise 共享，旧导航完成后不打开资源或写回当前 URL。后台恢复随 runtime 启动，不依赖用户进入工作台。

```
apps/web-app (entry)
  → createApplicationRuntime() (app-core)
    → createVFS() → LLMDeviceDriver → createKernelRuntime()
      → createKernelAdaptersRuntime（注册 effect/tool/skill）
      → new Kernel() + registerDurablePrograms（llm-tasks 的 agent/chat/plan + llm-flow 的 flow.*）
    → initializeConversationSystem({ agentService, sessionEngine, promptHistoryFiles, kernel, flowStore, dagPlugins })
      ├─ SessionManager / CommandBus / DagCommandService 装配
      └─ 插件激活（session / vcs / history）
  → initApp({ services, backend, ui, startPage: true, ... }) (app-shell)
    → 主题 + 路由就绪 → onShellReady → #/start 或显式深链
    → 选择模块 → WorkspaceConfig → Workbench / SessionWorkbench
    → 明确资源打开意图 → restoreWorkspaceResource
```

| 步骤 | 关键文件 |
|---|---|
| 入口 | `apps/web-app/src/main.ts` |
| 运行时装配 | `app-core/src/runtime/create-application-runtime.ts::createApplicationRuntime()` |
| 内核装配 | `app-core/src/runtime/create-kernel-runtime.ts::createKernelRuntime()` |
| 启动 | `app-shell/src/bootstrap.ts::initApp()` |
| VFS | `https://github.com/nest-agentos/vfs-core/blob/main/src/impl/factory.ts::createVFS()` |
| 内核 | `durable-kernel/src/application/kernel.ts::new Kernel()` |
| 能力 | `kernel-adapters/src/runtime/create-kernel-adapters-runtime.ts::createKernelAdaptersRuntime()` |
| LLM 系统 | `llm-session/src/index.ts::initializeConversationSystem()` |
| 工作区 | `app-shell/src/workspaces/`（`WorkspaceConfig`）+ `bootstrap.ts` 的 factories map |

## 5. TTY / 工具链（能力注入）

```
DurableAgentProgram.tool 调用（tool.call effect）
  → kernel-adapters ToolCallEffectAdapter（assertEffectGrant → resolveCapability）
    → tools 的 buildTool 实例（FileRead/Bash/…）
      → 经 vfs-core IDeviceDriver / VFS 访问实际资源
TTY：TtyEffectAdapter → device-tty（node-pty）
```

## HTTP 项目外挂

工作台项目 → ProjectRemoteMountService → 项目组合视图 → FileStorageAdapter → HttpFSBackend → fetch → Rust fs-server 的导出别名。Session 将同一项目视图挂到 `/workspace`。凭据由宿主 provider 持有；项目配置只保存 credentialRef。服务端源码位于 `tools/cells/`（独立 git 仓库，`tools/` 另放部署产物），协议与边界详见 [设计与实现边界](design/vfs-http-driver.md)。

命名连接入口：工具箱 → MCP → `MCPSettingsEditor` → MCPManager 标准发现及已注册扩展验证 → 保存统一配置及运行期凭据引用。宿主注入 `MCPConfigurationControlsRegistry`，只为已识别 cells 显示 `CellsMCPControls` 控制中心。工作台新建项目 → `ProjectService.createRemote` → `bindProject`，以服务地址和别名内路径去重，将远程根组合到项目 `/` 及 Session `/workspace`。连接名称可改，引用使用稳定 ID；Basic 密码仅存宿主凭据 provider。

## 会话与命令输出中的文件位置

会话正文和命令输出识别绝对路径及可选行号；同源 HTTPS 位置也可请求解析。点击时工作台调用聚合打开用例，在同一读取作用域内复用项目目录和当前连接的绑定，查询 Cells 并按目录边界选择最具体的唯一映射；`/workspace` 只在当前项目上下文解释。Cells 校验当前项目修订、挂载遮蔽与文件授权，再使用受限文件句柄检查目标，返回项目相对路径，不把系统路径作为读取凭据。用例返回受管文件视图及文件元数据，宿主复用该视图读取并打开文件、定位行号，同项目打开保留已有侧栏范围；无映射、歧义、授权变化或读取失败保留原文并显示原因。普通外部链接沿用原行为。解析请求与日志不记录路径、消息或文件正文。

## cells 与外部 harness 控制链

Web/Tauri/CLI → `createCellsDriver` → 同一命名连接和凭据解析器。节点 0.4 起，Harness、项目目录与进程观察复用按节点/身份共享的 fetch SSE；修改命令与回执查询继续使用 HTTP/MCP。文件/远程进程交给 cells-driver HTTP；同步交给 cells-driver 的 HttpSyncClient；外部会话交给 MCPHarnessClient → cells `/mcp` → 通用 Harnesses/收据表 → Codex HarnessDriver → `codex app-server --stdio`。

Web/Tauri 在“工具箱 → MCP → 对应 cells 配置 → 控制中心”打开 profile/workspace、会话和归档分页、历史、消息、输出、审批与中断。app-core 只解析连接并暴露 HarnessClient 类型端口；原生协议、主机目录和启动命令不进入 UI。外部会话不写入 NestOS 的 llm-session/Kernel，不共享其恢复日志或 Session 租约。

详情见 [cells-driver](../libraries/cells-driver/README.md) 和 [cells](../tools/cells/README.md)。

远程项目绑定为 MCP 配置 ID + 导出 alias/规范化路径 → 项目 ID。只有经过 cells 能力发现的 HTTP MCP 配置进入绑定列表，显示名不能冒充类型。标准发现元数据优先提供同源 HTTP 文件端点、fileProtocol 与 serverId；旧服务复用通用连接调用其已声明的能力工具。测试成功后保存、改名复用结果，地址或认证变化重新验证；普通 MCP 不发 cells 探测。同一安装身份（或规范化地址）、账号和路径只创建一个远程项目。

MCP 配置是唯一连接权威，`/etc/fs` 只保存项目授权；旧连接迁到 `/llm/.mcp`，保留 ID 与 credentialRef，清除旧配置和密码记录。旧文件服务作为 legacy cells 配置继续访问，升级并测试后开放 harness。删除或改指向已绑定配置由宿主注入的管理器钩子拒绝。跨窗口配置重载更新远程连接投影，不维护第二份连接目录。

远程项目 `displayName` 动态组成“服务器名:项目名”，导航 path 与项目 ID 不依赖服务器名；同名项目创建时可使用带项目 ID 的 navigationName 消除内部路径冲突。配置重命名刷新侧栏、切换器、标题和传输目标，不移动会话或远程目录。

聊天冷启动链：`app-shell.initApp` → `backend.openView` → 先登记源观察、并行文档/工作台、无旧绑定时激活、并行恢复读模型 → 返回快照及水位 → `OpenedViewProjection.start` 登记一次 observeView → 宿主补发并经 SSE 持续更新 → 本地分发给组件。已有编辑器切换继续走 openSessionView/保存/activate；不同 HTTP 客户端保持各自绑定。详见 [HTTP 打开与观察聚合](./http-app.md#打开与观察聚合已实现)。

HTTP v15 轻入口并行启动 SSE/初始 POST、Shell 模块与当前编辑器代码；POST 携带目标与已知数据摘要，宿主一次完成准备、激活、观察登记和能力导出。前端安装缓存校准后的服务图，再将 initialView 交给 initApp；首帧骨架保持至当前导航完成，后续变化复用同一 SSE。

### Agent 项目可用范围

宿主通过 `ApplicationBackend.readAgentProjectScopes` / `saveAgentProjectScope` 管理范围，保存在 `/etc/agent-project-scopes/<Agent ID SHA-256>.json`，不写入可移植 Agent 定义或发布快照。缺省为所有项目；指定项目至少一个，以项目稳定 ID 关联，改名不改授权。项目内创建先保存范围再保存 Agent，失败不会短暂暴露为全局 Agent。

`app-core/configuration/agent-project-scope.ts` 在聊天准入、排队执行复验、Flow 节点和委派模板绑定中检查当前范围。Session 的通用 `agentResolution.admitAgent` 只传递 Agent / Session 身份，项目解析与策略留在宿主；冻结执行定义不能保留已撤销范围。拒绝使用 `AGENT_PROJECT_SCOPE_DENIED`，保留历史读取并要求用户选择其他智能体。该策略不替代文件、连接和远程执行器授权。

工作台将项目选择放在项目／智能体页签上方，启动列表和会话调用目标经宿主投影，管理全部智能体仍使用完整目录。会话选择器绑定会话自己的项目，切换 sidebar 不修改会话；当前项目快捷启动复用原草稿、Session ID 和附件。配置／项目页签由 app-shell 装配，独立 llm-ui 不包含项目业务。策略变更使宿主列表观察失效，发送前再次检查。
