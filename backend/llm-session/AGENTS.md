# llm-session 开发说明

管理用户可见的对话语义与运行协调，不实现执行内核（`@nestos/durable-kernel`）与 DAG 编排（`@nestos/llm-flow`）。见 [llm-session API](../../doc/llm-session-api.md)。

> 按需阅读：[llm-session 历史实现说明](../../doc/packages/llm-session-notes.md)——修改 Flow 调用/重跑、指令队列与附件、Agent 发布与解析、提交回执（session.submit/inspect）、独立调用控制、联网搜索、Memory 前先读对应段落（原文迁出，约束仍有效）。

## 目录

`src/session/`（SessionManager / BranchService / Run 协调 / AgentResolver）、`persistence/`（RoundLog / SessionRepository / FlowEngine）、`services/`（Agent 配置 / PromptHistory / VFSAgentService）、`plugins/`、`core/`、`utils/`。

## 铁律

- `llm-session/contracts` 拥有会话、命令/扩展、配置管理契约与纯策略函数；入口不加载 Session 运行时、VFS 或 YAML。
- 不依赖 common/llm-common；模型、上下文、工具、编排契约取自所属模块。只经 `@nestos/durable-kernel` 公开类型与 Effect 访问内核；DAG 经 `llm-flow`，本包不实现第二套编译器/执行器。
- 翻译、日志、启动追踪经 `ConversationSystemOptions.hostPorts` 实例注入；工厂返回独立 SessionManager 与幂等异步 dispose；禁止单例工厂、全局 getter 或全局配置覆盖。
- Agent 缺失行为经 `agentResolution` 注入；精确解析、授权与持久执行模式保持严格。业务提示词、评分阈值、预设留在宿主。
- 构建必须内联 kernel-adapters/contracts 的转发（Agent、连接管理、恢复、定价契约的权威在其中），发布产物不得导入适配器包。
- 日志只含 operationId、阶段、结果、错误分类与耗时，不含正文、参数、原异常文本。

## Round 与执行

- Round 只表达对话历史（`historyParentIds`）；Run 通过 `executions` 附着。Branch/merge 拓扑归本包；Context 选择/Profile 装配经 `@nestos/llm-context`，`RoundLog` 只管存储缓存。
- 共享 Round 修改经 `branchMeta.roundOverrides` 写时复制，逻辑 ID 与拓扑稳定；读取按目标 ref 解析，不得直接改其他分支共享文档。
- Chat/Agent 与 Flow 统一经 `submitRun(CompiledRunDefinition)`；普通 Chat 走直接任务路径（`directTaskSpec`），不包装成单节点 DAG；成员用 `RunExecution.tasks()`。
- executionMode 是会话偏好：队列接纳时解析并持久保存，派发/恢复沿用已接纳值；`SendIntent.execution.mode` 优先于 `ExecutionOverrides.executionMode`，提交前复制固定；无可用工具时拒绝；agent 显式 `capabilityPolicy.toolIds`（含空数组）优先于宿主默认；Flow 不消费该偏好。`capabilityPolicy` 在 Agent 定义顶层。
- 初始 Round 写入失败须取消已提交 Run；`DirectAgentPolicy` 附加提示须在 Context 装配前加入并计入 token，构造时校验并冻结。
- `SessionRepository.createSession` 的 `initialState` 与身份同事务；`createdWithAgentId` 不可变，不推断旧会话。

## 身份、接纳与回执

- 队列由 Session 后端经 Kernel shared version CAS 持久接纳/领取；`SessionExecutionActivity` 持有唯一 `SessionInstructionRuntime`，空闲发送也先持久接纳；收尾按原 instructionId 确认，不按队首删除；未知结果不自动重发。见 [Session 指令队列](../../doc/design/session-instruction-queue.md)。
- InvocationIdentity 在队列 claim 写入时分配，先于 Task 提交，恢复不换身份；公开输入不得注入内部身份、冻结计划/binding；重跑/重新生成创建新身份并校验原 Kernel 终态；旧记录用确定性别名，不在读取时迁移；原生 bindingId 不复用 Task/Invocation 身份。
- Flow 准入先完成完整 DAG 准入（`prepareFlowRun`），再持久 preparedGraph/plan 与意图，最后提交根 Task；连接经 `freezePlannedFlowConnections` 冻结，派发只复验不重选；计划损坏拒绝恢复。
- Agent/Flow 的 `AgentResolver` 根解析与 fallback 拒绝 local/无效 exposure（Flow `resolveExact` 保留 local）；范围复验在副作用前；后端准入不可由 UI 隐藏替代。`availability` 派生字段不写入 Agent 源文件。
- Agent 发布修订/回执在 agents VFS 的隐藏 SeqFile，旧 operationId 回执不回退指针；已发布身份优先，已接纳队列用原快照，凭据与实际上下文不进快照。
- `session.submit` 核对 expectedTarget/expectedSessionId/expectedBranch，原接纳核对先于分支检查；`session.submission.receipt/inspect` 只读，不创建/激活/恢复 Session、不派发，只有 Kernel `SESSION_NOT_FOUND` 视为未知回执，其他读取/损坏错误必须保留；accepted 不代表执行完成。
- 附件接纳前复制到 Session attachments，以提交身份/序号/SHA-256 命名，不可变写；派发前与物化时复验大小与摘要，缺失/损坏不得跳过；`validateCallAssets` 由宿主注入；ArtifactLoader 按 ExecutionTask 的 Session 调用，不用当前绑定。
- 独立调用只提交持久冻结的 Kernel Task 计划，缺策略或准备事实明确拒绝；`controlIndependentCall` 先冻结逻辑 action 与路由，首次 claim 才写，提交不明只查原回执，同 requestId 不得换动作/目标。
- 状态/ UI 台账（`ConversationUIState.operationRecords`）仅为不透明展示数据，不是执行权威。观察者独立拥有 disposer，取消订阅不停止执行。
- Memory 默认用 Session shared，显式 sharedMemory 经 SharedMemoryStore 授权，数据、回执、审计同事务；管理权限不暴露为模型工具。

## 联网搜索

三态 `webSearchMode` 经 `AgentResolver.resolveWebSearch` 解析；`directTaskSpec` 派生 `webSearch` 并剥离客户端 WebSearchTool；`webSearchEnabled=false` → `disabled`；citations 投影为 `message:citations`。见 [web-search.md](../../doc/web-search.md)。

## 运行

```bash
pnpm --filter @nestos/llm-session typecheck
pnpm --filter @nestos/llm-session test
```
