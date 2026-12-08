以下任务分解直接对齐 **v4 架构方案** 与代码仓结构，按 **M0（契约门禁）→ P0（架构地基）→ P1（体验闭环）→ P2（动态扩展）** 拆分为可直接建单（Kanban / Issue）的原子开发任务。单任务颗粒度控制在 **0.5–2 人日**，关键阶段设置 **架构师 Review Gate（合并卡点）**，防止实习生回退到旧工作流实现。

---

## M0：编码前设计门禁（约 2 人日）

> **强制规则**：本阶段未通过 Review 前，禁止修改后端业务代码。

| 任务 ID | 任务名称与交付要求 | 涉及路径 / 产物 | 估时 | 验收标准（DoD） |
| --- | --- | --- | --- | --- |
| **M0-1** | **定义核心类型契约与状态跃迁矩阵**<br>

<br>落盘 `RunnableNode`、`BlackboardEntry`、`ControlPlaneSignal`、`Branch`、`AuditSpan` 接口；列出全量节点状态与合法跃迁表。 | `shared/app-contracts/src/ports/room-chains.ts` | 1d | 1. TypeScript 零报错编译通过。<br>

<br>2. 明确删除旧版 `byteOffset` 分页与 Frontmatter 解析字段。 |
| **M0-2** | **绘制两条核心链路时序图**<br>

<br>① 检查点 `HumanOverride` 级联失效 + 下游回查拦截链路；② 运行中触发 `paused_human` 盘中插话与 `canceling` 信号传播链路。 | 设计文档（RFC 附图） | 0.5d | 时序图覆盖数据库事务边界、异常回滚点与工具返回守卫。 |
| **M0-3** | **编写红队破坏性测试用例清单**<br>

<br>至少覆盖 5 类极端并发与一致性场景（慢写超时回写、编辑后脑裂回查、预算并发触顶、运行中撤权、并行分支结论冲突）。 | 测试设计清单（后续合入 `room-chains.test.ts`） | 0.5d | 每个用例明确前置状态、并发注入时序与断言的不变量。 |

**🚦 Review Gate 0**：核对 `room-chains.ts` 契约是否彻底做到控制面与数据面分离、黑板实体化与分叉模型预留；签字放行后进入 P0。

---

## P0：架构地基 — 数据模型、控制面、核心调度与安全底线（约 15–18 人日）

P0 的默认验收环境为单机 SQLite WAL 和本地 CAS 目录。P0-1.1 验证单机事务与升级，P0-1.2 验证对象发布、回查和 GC。替换为远端存储时使用相同的契约测试。架构师签字对象见 [M0 契约评审](multi-swarm-m0-review.md)。

### Epic 1：ACID 存储层与内容寻址大对象（CAS Blob）

| 任务 ID | 任务名称与核心约束 | 目标文件 | 前置依赖 | 估时 | 验收标准（DoD） |
| --- | --- | --- | --- | --- | --- |
| **P0-1.1** | **实现数据库 Schema 与迁移脚本**<br>

<br>建表：`chain_runs`、`chain_branches`、`node_invocations`、`blackboard_snapshots`、`blackboard_entries`、`budget_ledger`、`audit_spans`、`operation_intents`。**严禁再使用本地 `room-chains.seq` 维护状态。** | `backend/app-core/src/rooms/chain-store.ts` | M0-1 | 1.5d | 1. 支持幂等建表与版本迁移。<br>

<br>2. `(branchId, nodeId, scopeTag)` 槽位建唯一索引，支撑 CAS 更新。 |
| **P0-1.2** | **实现 CAS Blob Store 与孤儿 GC**<br>

<br>按 `sha256` 不可变写入 Room 原始对话、大附件与工具原文；提供按行号区间读取（`fetchBlobLines`）与单 Blob 体积上限拦截（2MB）。 | `backend/app-core/src/rooms/chain-store.ts` | P0-1.1 | 1d | 1. 严格执行“先落 Blob 校验哈希 → 再提 DB 事务”。<br>

<br>2. **彻底移除按字节偏移切片逻辑**，验证多字节中文无乱码。 |
| **P0-1.3** | **封装核心 ACID 事务原语**<br>

<br>实现：`commitBlackboardSnapshot`（含 `attemptSeq` 单调 CAS 拦截）、`applyHumanOverride`（单事务级联失效旧条目）、`deductBudget`（行锁防超扣）、`recordOperationIntent`（幂等键去重）。 | `backend/app-core/src/rooms/chain-store.ts` | P0-1.1 | 1.5d | 1. 并发模拟旧 `attemptSeq` 提交被精准拒绝。<br>

<br>2. 重复 `operationId` 仅返回原回执不重复写库。 |

### Epic 2：结构化黑板、上下文编译与语义工具

| 任务 ID | 任务名称与核心约束 | 目标文件 | 前置依赖 | 估时 | 验收标准（DoD） |
| --- | --- | --- | --- | --- | --- |
| **P0-2.1** | **实现三层记忆组装与上下文编译器**<br>

<br>从固化的 `pinnedSnapshotIds` 确定性编译初始 Prompt：优先注入 `human_override` → `decision`/`claim` → `open_question` → **`dead_end` 证伪避坑清单** → `evidence` 目录索引（TOC）。 | [rooms 目录](../../backend/app-core/src/rooms/)下计划新增的 `context-compiler.ts` | P0-1.3 | 1.5d | 1. 超过预算时仅折叠 `evidence.body`，强制保留 `disputed`/`open_question`/TOC。<br>

<br>2. **禁止调用 LLM 做二次压缩摘要**，输出完全确定可复现。 |
| **P0-2.2** | **实现程序化条目 Diff 生成器**<br>

<br>对比前后两轮快照，按 `entryId` 集合运算输出新增、修改、被推翻与新增 `dead_end` 列表，用于循环重跑与人类审查。 | [rooms 目录](../../backend/app-core/src/rooms/)下计划新增的 `context-compiler.ts` | P0-2.1 | 1d | 同一输入多次运行生成完全一致的 JSON Diff，零语义失真。 |
| **P0-2.3** | **实现语义读取工具与防脑裂守卫**<br>

<br>挂载工具：`read_entries(entryIds)`、`search_blackboard(query, filters)`、`fetch_blob_lines(blobSha, startLine, endLine)`。 | [rooms 目录](../../backend/app-core/src/rooms/)下计划新增的 `context-compiler.ts` | P0-1.2, P0-1.3 | 1d | 1. 默认检索过滤 `invalidated` 条目。<br>

<br>2. 显式请求被人类覆盖的旧 `entryId` 时，返回强制警告头指向 `human_override` ID。 |

### Epic 3：控制面解耦与执行引擎核心

| 任务 ID | 任务名称与核心约束 | 目标文件 | 前置依赖 | 估时 | 验收标准（DoD） |
| --- | --- | --- | --- | --- | --- |
| **P0-3.1** | **实现控制面工具与收口提取器（Committer Pass）**<br>

<br>向蜂群收口角色暴露 `submit_control_signal` 工具并做 JSON Schema 强校验；用满轮次未提交时自动触发一次独立收口提取，仍失败则转 `blocked (MISSING_HANDOFF)`。 | `backend/app-core/src/rooms/chain-execution.ts` | M0-1, P0-1.3 | 1.5d | 1. 禁止从 Markdown Frontmatter 解析 `verdict`。<br>

<br>2. 彻底删除“最后一条发言兜底”逻辑。 |
| **P0-3.2** | **重构单次执行器（隔离 Room + 证据复用）**<br>

<br>每次调用派生全新 Room；启动瞬间固化 `pinnedSnapshotIds` 写入 DB；同节点重试/循环时自动继承 L1 共享只读 `Evidence Pool`，隔离 L3 聊天记录。 | `backend/app-core/src/rooms/chain-execution.ts` | P0-2.1, P0-2.3, P0-3.1 | 1.5d | 1. 常规 Room 写接口拒绝修改受编排托管的 Room。<br>

<br>2. 重试节点复用已有 `Evidence` 且上游重跑不影响运行中下游视界。 |
| **P0-3.3** | **重构调度器为 `RunnableNode` DAG 状态机**<br>

<br>驱动 `pending → queued → running → waiting_approval / paused_human / paused_auth / canceling → canceled / completed / blocked`；支持 `dependsOn`、单阶段就地重试与 `onSignal` 有界循环计数。 | `backend/app-core/src/rooms/chain-program.ts` | P0-3.2 | 2d | 1. 触发 `cancel` 后底层 Room 在当前发言收尾中止并级联取消下游。<br>

<br>2. 达到 `maxIterations` 强制挂起进入 `waiting_approval`。 |

**🚦 Review Gate 1（核心引擎验收）**：跑通“阶段 1 → 检查点 → 阶段 2 → 打回重跑阶段 1”无 UI 后端全链路，重点审查事务边界、证据复用与 `dead_end` 注入效果。

### Gate 1 评审记录（2026-12-07，已按项目方继续指示进入 Epic 4）

Gate 0 已放行。Node 宿主按账号和项目延迟打开 SQLite WAL 与本地 SHA-256 对象目录。评审入口为应用运行时的 `roomWorkflows.preview/change/readBranch`。工作台现有入口继续使用已发布的线性协议，线上切换和旧数据兼容验收另行记录。

| 核对项 | 可复核的行为 |
| --- | --- |
| 黑板与控制信号 | 收口成员先通过工具提交黑板，再用快照 ID 提交信号。SQLite 在同一事务中校验调用代数、推进节点并分配下游。迟到的提交、错误的快照和未核验的证据引用都会被拒绝。 |
| 检查点恢复 | 阶段一完成后关闭应用和 SQLite，重新打开后仍在等待批准。重放相同启动与批准请求，四次调用仍对应四个独立 Room。 |
| 打回与证据复用 | 阶段二第一次提交 `REVISE` 后，阶段一的新 Room 收到固化证据和 `dead_end`。超出回边次数时挂起，人工批准必须指向本次提交，每次批准只额外放行一次。 |
| 缺失交接与取消 | 模型只输出正文中的 `PASS` 时，独立收口再尝试一次，仍缺少工具交接便以 `MISSING_HANDOFF` 阻断。取消等待中的分支会阻止后续批准与模型调用。 |

[后端链路测试](../../apps/node-host/tests/room-workflow-gate.test.ts)使用实际 Kernel、Room、SQLite 和本地文件，模型供应商响应由测试固定。[事务与并发测试](../../apps/node-host/tests/room-workflow-store.test.ts)覆盖两个数据库连接争用、回滚与根预算预留。[上下文测试](../../backend/app-core/tests/workflow-context.test.ts)检查折叠、差异和失效条目。盘中插话、撤权恢复、期限、审计与公开端口鉴权的后续验收见 Gate 2 记录。

本机基线提交 `855623f7`，Node v26.12.1，pnpm 10.20.0。独立验收作用域内以两个调用、一个快照复测后端检查点读取，等待批准期间无模型执行。应用重启后首次读取 3.37 ms，同一进程第二次读取 0.88 ms，每次一次应用调用、零次 HTTP 请求。核心性能回归 63 项通过。全仓架构检查与基线各有相同的 62 条告警，尚未全绿。

### Epic 4：人机协同防脑裂、生产硬保护与双轨审计

| 任务 ID | 任务名称与核心约束 | 目标文件 | 前置依赖 | 估时 | 验收标准（DoD） |
| --- | --- | --- | --- | --- | --- |
| **P0-4.1** | **实现盘中实时介入（Mid-flight Steering）**<br>

<br>暴露 `pauseRunningNode` 与 `injectHumanSteerAndResume` 接口；软中断 Room 后挂起为 `paused_human`，注入 `human_override` 条目并保留现场继续执行。 | `backend/app-core/src/rooms/chain-program.ts`<br>

<br>`backend/app-core/src/rooms/chain-service.ts` | P0-3.3 | 1.5d | 盘中插话后不重建 Room、不丢失已消耗上下文，后续发言立即遵循新指令。 |
| **P0-4.2** | **实现检查点编辑与级联失效接口**<br>

<br>暴露 `editBlackboardAndApprove`：写入 `human_override`，自动将旧 `claim` 置为 `invalidated`，并将依赖它的衍生论断标为 `disputed` 返回前端提示。 | `backend/app-core/src/rooms/chain-service.ts` | P0-1.3, P0-2.3 | 1d | 覆盖链完整可追溯；下游回查旧 ID 触发防脑裂警告。 |
| **P0-4.3** | **落地根级预算熔断、超时与权限撤回挂起**<br>

<br>预算绑定 `rootRunId`（阶段前检 + 每轮发言后检）；配置 Wall-clock 超时与检查点过期策略；运行中捕获权限/凭据失效平滑转入 `paused_auth` 并支持恢复续跑。 | `backend/app-core/src/rooms/chain-program.ts`<br>

<br>`backend/app-core/src/rooms/chain-execution.ts` | P0-3.3 | 1.5d | 1. 触顶精准触发 `BUDGET_EXCEEDED` 不再发起新模型请求。<br>

<br>2. 撤权后安全挂起，恢复凭据可从断点续跑。 |
| **P0-4.4** | **实现双轨日志与零信任 RBAC 鉴权**<br>

<br>① 轨道 A（Ops 脱敏日志，严禁打印正文与凭据）；② 轨道 B（加密 Append-only `AuditSpan` 记录完整 Prompt Hash、模型参数、工具报文与人工 Diff，带保留 TTL）；③ 所有写端口与审计读端口强制校验项目操作权限。 | `backend/app-core/src/rooms/chain-service.ts`<br>

<br>`backend/app-core/src/rooms/chain-store.ts` | P0-1.3 | 1.5d | 1. 只读账号直调任意写接口或越权读审计均返回 `403`。<br>

<br>2. 任意一次幻觉均可通过 `runId → spanId` 还原精确输入与工具返回。 |
| **P0-4.5** | **补齐 P0 自动化集成测试与红队用例**<br>

<br>将 M0-3 的 5+ 个混沌/并发红队用例及全状态机测试落盘自动化执行。 | `backend/app-core/tests/room-chains.test.ts` | P0-4.1 ~ P0-4.4 | 1.5d | CI 100% 通过，覆盖权限、防脑裂、CAS 拦截、幂等恢复、熔断与取消传播。 |

**🚦 Review Gate 2（P0 上线准出评审）**：安全审计检查（脱敏 + RBAC）、压力下并发一致性验证，通过后冻结 P0 后端契约。

### Gate 2 本地验收记录（2026-12-07，项目方已指示部署 P0 并继续 P1）

| 场景 | 验收结果 |
| --- | --- |
| 暂停、插话与迟到结果 | 运行中登记暂停，恢复后沿用原 invocation 和 Room。新一轮实际收到人工指令。同一编辑重放得到同一快照。旧轮收口结果仍结算用量，无法推进当前节点。 |
| 权限与凭据恢复 | 运行中撤回项目操作权，节点进入 `paused_auth`。恢复权限后核对原模型回执。模拟供应商返回 401 后更新凭据，可在同一 Room 继续。 |
| 根预算与期限 | 每轮讨论及收口都先预留根预算，再按回执结算。预算不足时供应商调用数为零。等待中的节点会由持久定时器以 `APPROVAL_EXPIRED` 或 `WORKFLOW_TIMEOUT` 终止。 |
| 检查点编辑 | 请求携带当前 `reviewSnapshotId`。旧论断失效，直接及间接依赖进入争议，编辑回执返回快照和争议条目 ID。到达回边上限时，人工编辑与批准也只放行一次重跑。 |
| 公开端口鉴权 | 回环 HTTP 经 AppBus 的命令、命令重放、已完成操作回执、审计分页与明细均复核项目权限。测试撤权后返回 HTTP 403。控制信号和代理快照提交只交给当前调用的工具端口。 |
| 审计与存储恢复 | 审计记录可还原模型输入及其 SHA-256、响应、工具报文和人工编辑。每项目 AES-256-GCM 密钥保存在账号私有目录。验证了密文篡改、跨 Run 读取、保留期内更新或删除均失败。SQLite v1 升级保留调用、交换顺序和既有预算预留。工具提交后、CAS 发布前中断，可重开恢复且无需重放副作用。 |

审计默认保留 30 天。宿主环境变量 `NESTOS_WORKFLOW_AUDIT_TTL_MS` 以毫秒设置新记录的期限。到期数据立即退出审计读取范围，打开的项目库每五分钟分批回收过期记录。业务黑板和证据对象按自己的引用生命周期保留。

本机使用 Node v26.12.1、pnpm 10.20.0、SQLite WAL 和本地 CAS，模型响应使用测试供应商。一个等待批准的调用、零快照、后台无模型请求，同时运行类型检查和回归用例。宿主运行时重开后通过回环 HTTP 读取分支，首次 10.72 ms，再次 3.24 ms，每次一次逻辑调用、一次 HTTP 请求。这组测量覆盖后端端口。P1 工作台接入后再测页面可操作时间。

[运行与 HTTP 端口回归](../../apps/node-host/tests/room-workflow-gate.test.ts)覆盖实际 Kernel、Room 与 AppBus。[SQLite 事务与恢复回归](../../apps/node-host/tests/room-workflow-store.test.ts)覆盖独立线程争用写锁、根预算、审计和重开。32 个并发检查点编辑只接纳一个，重放获准请求返回原回执。核心性能套件通过 63 项，传输性能套件通过 37 项。全仓架构检查仍报告与 Gate 1 基线相同的 62 条问题，准出评审需保留此项。


---

## P1：人机体验闭环与高频复用（约 8–10 人日）

### Epic 5：总管会话闭环与 Playbook 防漂移

| 任务 ID | 任务名称与核心约束 | 目标文件 | 前置依赖 | 估时 | 验收标准（DoD） |
| --- | --- | --- | --- | --- | --- |
| **P1-1.1** | **打通总管会话带入与解耦投影索引**<br>

<br>支持勾选消息/轮次/附件转为初始 `Evidence`；维护独立会话卡片摘要投影表；完成时自动回填最终黑板摘要与深链。**删除或归档会话仅解绑投影，严禁级联删除 Run。** | `backend/app-core/src/rooms/chain-service.ts`<br>

<br>`ui/app-shell/src/rooms/chain-page.ts` | P0-4.4 | 1.5d | 删除发起会话后，项目编排列表可完整查阅 Run、黑板与审计 Trace。 |
| **P1-1.2** | **实现 Playbook 解析与 `confirmDigest` 动态重算**<br>

<br>支持 Playbook 模板展开与无副作用预览；检查点修改尚未开始阶段的成员、职责或模型（含显式 `fallbackModels`）时，重校验可用性并签发新 `confirmDigest`。 | `backend/app-core/src/rooms/chain-plan.ts` | P0-3.3 | 1.5d | 模型或成员配置在确认与启动间隙发生漂移时，服务端拒绝静默降级并报 `CONFIRM_DIGEST_DRIFT`。 |

### Epic 6：减负审查界面与 Git 式 Run Fork

| 任务 ID | 任务名称与核心约束 | 目标文件 | 前置依赖 | 估时 | 验收标准（DoD） |
| --- | --- | --- | --- | --- | --- |
| **P1-2.1** | **实现检查点减负审查面板**<br>

<br>① **分歧置顶**（默认折叠共识项，高亮 `disputed`/`open_question`）；② **条目级 Diff 视图**（对接 P0-2.2）；③ **论断一键证据溯源**（点击 `citation` 侧栏高亮原始 Blob 行号或工具输出）。 | `ui/app-shell/src/rooms/chain-page.ts` | P0-2.2, P0-4.2 | 2d | 用户无需翻看完整群聊即可在 30 秒内定位冲突项并核验原始依据。 |
| **P1-2.2** | **实现盘中插话控制条与运行监控面板**<br>

<br>运行态展示实时阶段状态、预算进度条与「暂停插话 / 注入指令 / 继续 / 取消」操作条；展示 `paused_auth` 恢复引导。 | `ui/app-shell/src/rooms/chain-page.ts` | P0-4.1, P0-4.3 | 1.5d | UI 操作与后端状态机实时同步，断网重连后状态准确还原。 |
| **P1-2.3** | **实现 Git 式 `Run Fork` 分支与 A/B 对照**<br>

<br>后端支持从任意历史检查点派生新 `branchId`（复用分叉点前所有快照，独立演化下游）；前端提供分支切换器与最终黑板对照视图。 | `backend/app-core/src/rooms/chain-program.ts`<br>

<br>`ui/app-shell/src/rooms/chain-page.ts` | P0-1.3, P1-2.1 | 2d | 分叉后修改假设重跑不污染原分支数据，两条分支共享根预算账本且可并排对比结果。 |
| **P1-2.4** | **补齐前端交互与端到端 UI 测试** | `ui/app-shell/tests/room-chain-ui.test.ts` | P1-2.1 ~ P1-2.3 | 1d | 覆盖检查点编辑溯源、盘中插话、分支切换与会话删除解耦回归。 |

### P1 首批交付（2026-12-07）

| 范围 | 实现与验收 |
| --- | --- |
| P1-1.2 阶段确认 | 项目列表可打开历史运行或新建多阶段 Playbook。预览展开讨论组，列出成员、职责、模型和预算。确认时服务端重算摘要。检查点修改限于尚未开始的阶段，可显式指定备用模型，再次确认才写入分支。成员调整和加密审计在同一事务提交。 |
| P1-2.1 黑板审查 | 默认折叠普通条目，置顶争议、已失效和待解决问题。逐项对比前次同阶段快照或上游输入，沿引用打开对应版本的证据。原文按行分页，每页 40 行。目前来源只存 Blob 引用，尚未记录可精确高亮的摘录行区间，30 秒人工核验指标待测。 |
| P1-2.2 运行监控 | 分支链接可直接打开。运行面板显示阶段、错误码、总预算和预留额，接入批准、暂停、人工插话、取消、凭据恢复与重试。可见时刷新，网络恢复后重新读取，编辑中的成员草稿保留。 |
| 后续交付 | P1-1.1 总管会话消息、轮次、附件的选择，以及会话卡片回填与解绑仍待接入。P1-2.3 历史分叉和分支对比、P1-2.4 完整端到端回归仍待交付。 |

入口为总管会话更多菜单中的“多蜂群编排”，也可直接打开 `#/workbench/root/rooms/chains`。每次提交带稳定操作 ID，预览不创建运行。新增的原始输入在项目本地 CAS 保存全文，模型按需读取证据。[集成验收](../../apps/node-host/tests/room-workflow-gate.test.ts)、[存储回归](../../apps/node-host/tests/room-workflow-store.test.ts)和[界面交互回归](../../ui/app-shell/tests/room-chain-ui.test.ts)分别覆盖确认与重放、引用与失效，以及重连期间的输入保留。

**部署实测。** P0 提交 `4a78d44b`，P1 工作台提交 `f8a70a8f`，项目列表合并读取提交 `da5afacf`。使用客户端证书访问 `192.168.31.10:2000`，健康接口返回 HTTP 200、`ready: true` 和运行版本 `20261207T131140-da5afacf`。Chrome 新上下文直接打开总管项目列表，同一上下文刷新作为热读。页面中有 0 条运行，正常宿主后台服务开启，验收未发起模型调用。

| 从导航到“新建编排”可操作 | 冷打开（两次） | 刷新（两次） |
| --- | --- | --- |
| 耗时 | 1424 / 920 ms | 875 / 890 ms |
| 逻辑 API 调用 | 11 / 6 | 9 / 12 |
| HTTP 请求（含页面资源） | 49 / 45 | 48 / 50 |

新旧编排摘要通过一次 `roomWorkflows.listRuns` 返回。两次上线实测均成功预览两个阶段的讨论成员，预览 HTTP 200，启动命令为零。实际执行、漂移拒绝与重启恢复在隔离宿主使用固定模型响应验证。五个受影响包通过类型检查。宿主集成与存储回归通过 25 项，工作台交互通过 3 项。最终版本性能回归通过核心 63 项、传输 37 项、界面 87 项。早期并行验收中，会话切换的文件 stat 计数曾达到 129（上限 120），单独复跑和最终版本全组复跑均通过。架构检查与 P0 基线逐条相同，保留 62 条存量问题。

---

### P1 第二批交付（2026-12-07）

总管会话的“多蜂群编排”保留来源分支。创建时可分页选择用户消息、助手回复、整轮和附件。预览包含材料摘要，启动时重新核对内容与授权，按内容哈希保存到本地 CAS。完成后，会话卡片给出结果摘要和运行入口。归档或删除使来源绑定失效，恢复会话也不会重新挂回旧卡片。已有运行、审计和原文可继续从项目编排列表打开。

运行黑板支持从可见快照分叉。新分支复用截至分叉点的不可变快照，在下一个阶段等待批准，后续编辑、失效记录和 Room 均按分支隔离，共用根预算和原有运行期限。可切换分支并并排查看各末端阶段的状态与产物。数据库升级前的快照缺少当时的成员版本，分叉采用来源分支当前确认的配置，继续前需核对。新引用可记录并高亮原文行区间，旧引用继续按页打开。30 秒人工核验指标尚待实际使用者计时。

隔离宿主使用 SQLite、真实 Room 和固定模型响应验证了来源解绑、运行重开、分叉重放、编辑隔离和共享预算。宿主与存储回归通过 27 项，工作台交互通过 5 项，包含材料翻页、仅以会话材料启动、盘中插话、原文高亮与分支对照。性能套件通过核心 63 项、传输 37 项和界面 87 项。

## P2：动态扩展、异构接入与高阶涌现（约 9–11 人日）

### Epic 7：动态扇出与冲突归约

| 任务 ID | 任务名称与核心约束 | 目标文件 | 前置依赖 | 估时 | 验收标准（DoD） |
| --- | --- | --- | --- | --- | --- |
| **P2-1.1** | **实现 `scatterBy` 动态扇出与部分失败策略**<br>

<br>调度器读取上游结构化列表动态派生 $N$ 个带 `scopeTag` 的并行 `NodeInvocation`；落实 `all_must_succeed` / `quorum(k/N)` / `best_effort_with_warning` 策略。 | `backend/app-core/src/rooms/chain-program.ts` | P0-3.3 | 2d | 模拟 10 路并行中 2 路超时，按 `quorum(8/10)` 自动进入 `partial_completed` 并放行下游。 |
| **P2-1.2** | **实现 Fan-in Reducer 冲突消解算子**<br>

<br>汇聚多 `scopeTag` 黑板：按哈希去重共享 `Evidence`，探测跨分支矛盾 `claim` 自动标记 `disputed` 并生成 `open_question`。**严禁简单拼接文本。** | [rooms 目录](../../backend/app-core/src/rooms/)下计划新增的 `context-compiler.ts`<br>

<br>`backend/app-core/src/rooms/chain-program.ts` | P2-1.1 | 2d | 模块 A/B 产出矛盾架构结论时，Reducer 准确标红冲突项并阻断自动跳过。 |

### Epic 8：宏观-微观协同、异构节点与并发流控

| 任务 ID | 任务名称与核心约束 | 目标文件 | 前置依赖 | 估时 | 验收标准（DoD） |
| --- | --- | --- | --- | --- | --- |
| **P2-2.1** | **实现跨蜂群轻量定向补查（`request_clarification`）**<br>

<br>下游运行中可向上游发起带独立 `budgetCap` 与最大 2 轮限制的只读补查，产出新 `Evidence` 直接挂载至当前黑板并归属 `rootRunId` 账本。 | `backend/app-core/src/rooms/chain-execution.ts`<br>

<br>`backend/app-core/src/rooms/chain-program.ts` | P0-3.2, P0-4.3 | 2d | 补查不重启下游、不重跑整个上游；主 Run 取消时补查子调用同步中止。 |
| **P2-2.2** | **接入确定性校验节点与外部 MCP/A2A 适配层**<br>

<br>在 `RunnableNode` 下实现 `deterministic_gate`（如编译/单测/Schema 校验，零 Token 消耗）与 `external_agent` 适配器；放开两段式「提议-确认」子编排与策略化深度控制。 | `backend/app-core/src/rooms/chain-execution.ts`<br>

<br>`backend/app-core/src/rooms/chain-plan.ts` | P0-3.3, P1-1.2 | 2d | 确定性节点失败直接阻断或回退，不浪费后续推理蜂群 Token；子编排深度受 `ExecutionPolicy` 动态约束。 |
| **P2-2.3** | **实现多级 RPM/TPM 并发流控调度器**<br>

<br>按 `Provider + Model` 维护全局与项目级信号量与令牌桶，超限节点平稳进入 `queued` 排队并上报等待耗时至轨道 A 遥测。 | `backend/app-core/src/rooms/chain-program.ts` | P2-1.1 | 1.5d | 20 路并行扇出压测下不触发 Provider 429 雪崩，限流排队可控且可被 `cancel` 立即移出队列。 |

---

### P2 第一批实现

工作流 API 的计划可以使用 `scatterBy`。上游用指定的 `entryId` 发布 `scatterItems`，每项包含唯一的 `scopeTag` 和 `task`。宿主按快照固定任务，创建独立 Room 和调用槽位，并按计划设置的成功策略归约。模型可用 `assertion.subject` 和 `assertion.value` 表达可比较的主张。归约按内容去重证据，遇到同一主题的不同结论，保留各自作用域，生成待解决问题，并在下游等待人工批准。

`deterministic_gate` 支持证据存在性（`evidence-present`）、争议检查（`no-disputes`）和指定黑板条目的 JSON Schema 校验（`json-schema`）。校验不调用模型，失败记录 `GATE_REJECTED` 并停止下游。存储验收模拟十个作用域中两个超时、八个通过，两个 SQLite 连接重复推进后只创建一组任务，归约结论进入检查点。宿主另验证了 JSON Schema 门禁失败时模型调用次数与根账本支出均为零。

P1 第二批运行版本 `20261207T133626-0ab74520` 已在 mTLS 宿主验证。Chrome 直接打开总管编排列表（0 条运行，正常后台服务），冷打开 1449 ms、8 次逻辑调用、47 个 HTTP 请求，热刷新 872 ms、7 次逻辑调用、46 个 HTTP 请求。两个阶段成员预览返回 HTTP 200。

### 模型流控

讨论发言与收口调用按供应商和模型在 SQLite 中申请令牌与并发槽位。全局桶由同一宿主授权数据目录下的项目共享，另设单项目桶。两级都允许才准入；重复操作复用登记。等待时工作台显示排队，取消会撤销等待登记。环境变量 `NESTOS_WORKFLOW_MODEL_LIMITS` 接受 JSON 对象，`global` 与 `project` 各配置正整数 `rpm`、`tpm` 和 `slots`。默认全局为 600、2000000、8，单项目为 300、1000000、4。限额须按实际供应商配额配置。20 个同模型并发申请的测试验证了槽位、请求与 token 的两级限制、时钟补充、重放与取消。

### 定向补查

收口阶段可调用 `request_clarification(targetNodeId, question, budgetCap)`。宿主只接受当前调用已固定的上游快照，过滤失效内容，使用上游主持人的已确认模型进行一轮只读查询。请求在根账本预留单次上限并按回执结算，同时占用相应供应商与项目的模型额度。答复以独立证据快照挂入当前调用，可回查上游条目。取消、撤权和代数变化后重新核对准入，未核实的调用不能发布证据。隔离宿主以两个 Room 实测，补查得到新证据，未重启任何阶段，结束时预留余额为零。

### 子编排确认与外部代理

蜂群主持人通过 `PROPOSE_SUBPLAN` 将草案与本阶段快照一起提交。工作台在检查点逐阶段展示成员、角色、指令和模型。确认时核对草案与父分支两个摘要，再将子节点写入当前分支。后继阶段等待子图末端完成。所有子阶段共用根账本、运行期限和并发上限，`maxDepth = 0` 关闭嵌套。固定子编排可通过同项目已确认的计划摘要 `playbookRevisionId` 引入。

宿主环境变量 `NESTOS_WORKFLOW_EXTERNAL_BINDINGS` 接受 JSON 数组。每项包含 `id`、`project`、`protocol`（`MCP` 或 `A2A`）、`endpoint`、`version` 和 `budgetCap`。MCP 另指定 `tool`，需要令牌时填写宿主环境变量名 `tokenEnv`。计划只引用项目绑定 ID。地址、版本或预算变动后须重新预览。MCP 调用注册工具，A2A 发送后按远端任务 ID 查询或取消。外部协议缺少可信用量时，根账本按批准的调用上限结算。[A2A 0.3 协议](https://a2a-protocol.org/v0.3.0/specification/)

发送意图、远端任务 ID、回执内容哈希分步持久化。重启后优先核对原任务，查询撤权会暂停，恢复授权后继续查询。发送结果未知时保留错误码 `EXTERNAL_RECEIPT_UNKNOWN` 并阻止重复派单。扇入若存在矛盾主张，必须在检查点逐项解决争议后，才允许下游继续。

### P2 交付验收

| 场景 | 实测结果 |
| --- | --- |
| 同模型的 20 个阶段 | 隔离宿主将供应商并发上限设为 2。20 个阶段均完成，测试供应商收到的超限请求为 0。取消运行可移除等待项，进行中的补查也停止，未发布迟到证据。 |
| 子编排 | 未批准时没有启动子阶段。批准后子图按冻结计划执行，重复批准复用原回执。已确认项目版本可以再次引用，越过根深度的提案直接阻断。 |
| 外部代理 | 本地 HTTP 对端验证了 MCP 协商和工具调用、A2A 任务的跨重启查询、取消和版本漂移拒绝。已接纳的远端任务只发送一次。 |
| 浏览器审查 | Chromium 通过真实 AppBus 和 SQLite 打开分支、处置争议并查看原文。删除来源会话后仍可核验证据。在一次自动化计时中，从点击争议引用到显示高亮原文为 127 ms。30 秒的人工核验指标留待实际使用者计时。 |

宿主、协议与浏览器用例位于[运行验收](../../apps/node-host/tests/room-workflow-gate.test.ts)和[存储回归](../../apps/node-host/tests/room-workflow-store.test.ts)。浏览器用例使用 esbuild 将[浏览器入口](../../ui/app-shell/tests/fixtures/workflow-browser-entry.ts)打包为单个浏览器脚本。为宿主测试指定 `NESTOS_WORKFLOW_BROWSER_BUNDLE`、`NESTOS_PLAYWRIGHT_MODULE` 和 `NESTOS_CHROMIUM_EXECUTABLE`，分别指向脚本、Playwright 模块与 Chromium 可执行文件。

### 生产部署验收（2026-12-07）

P2 分批部署了扇出与门禁 `e570e1e3`、模型限流与补查 `4bda33dd`（包含 `9fb019db`）、子编排与外部回执 `99034dd8`。最终运行版本为 `20261207T140750-99034dd8`。持客户端证书访问实际宿主，健康接口返回 HTTP 200 和 `ready=true`，列表读取与确定性门禁预览均返回 HTTP 200。

| Chrome 打开至页面可操作 | 冷打开 | 热刷新 |
| --- | --- | --- |
| 总管编排列表 | 1079 ms，8 次逻辑调用，47 个 HTTP 请求 | 870 ms，10 次逻辑调用，49 个 HTTP 请求 |
| 带总管来源会话的编排入口 | 1479 ms，8 次逻辑调用，47 个 HTTP 请求 | 922 ms，7 次逻辑调用，46 个 HTTP 请求 |

生产项目有 0 条既有编排，正常后台服务开启，同机运行自动化回归。浏览器从真实总管会话的 26 项可选材料中勾选 1 项，两阶段成员预览返回 HTTP 200。线上验证共提交 0 次启动命令。模型执行和 MCP/A2A 往返在隔离宿主验证。

最终宿主与存储回归通过 38 项，编排核心通过 2 项，工作台交互通过 5 项。7 个相关包通过 TypeScript 检查。性能回归通过核心 63 项、传输 37 项、界面 87 项和预算工具 6 项。全仓架构检查仍报告与基线逐条相同的 62 条问题。

### 生产模型与人工核验样例（2026-12-07）

在总管项目使用三行合成盘点记录执行两个蜂群，分别由材料核对员、独立复核员使用 `deepseek-v4-flash`。第一组生成了带原文行号的论断。第二组首次收口在同一回复中请求两个只读工具，之后又引用同批尚未发布的条目，运行以 `MISSING_HANDOFF` 停止。加密审计分别记录了 `ONE_TOOL_PER_HANDOFF_EXCHANGE` 和 `ENTRY_NOT_IN_VIEW`。

提交 `89c2e1fe` 允许同一回复分组读取黑板，各工具分别核验、记录和返回结果。含写入或控制信号的混合批次整体拒绝；写入须独立提交并引用已发布的来源。版本 `20261207T142648-89c2e1fe` 上只重试第二组，在同一运行复用了第一组原快照。第二次讨论发布了带两个引用的决定，后继证据门禁通过。根账本累计结算 40,098 tokens（含失败尝试），预留为 0，上限为 60,000。

保留独立练习分支供人工计时。打开分支后开始计时，找到材料核对员的争议结论并点击其证据，能指出最终登记数量和原文行号时停止计时。原分支的相同论断仍为有效。练习入口为 `#/workbench/root/rooms/chains/a05518ba-0103-461c-bbc8-5a68aa1aed82/818cd9ed-fe5c-4ef2-b171-ca07e535d418`。Chrome 验证了争议置顶和对应行高亮。真人用时须由实际使用者提供。

宿主与存储回归通过 40 项，覆盖只读批次和混合批次。生产总管项目当前配置的外部代理为 0，两个协议对未注册绑定的预览均返回 `EXTERNAL_BINDING_NOT_FOUND`。外部代理的成功执行回执见前述隔离宿主协议测试。

最终工作台版本 `20261207T143044-7b83e632` 已部署并通过 mTLS 健康检查。重启后复查了原运行的两阶段引用、分支争议和根账本。历史失败仍可查看错误码；已有后续尝试时，历史行只供审查。Chrome 在原运行确认旧行的重试按钮为 0 个。在同一项目的 1 次运行、2 个分支和正常后台服务下，争议分支冷打开 1490 ms、11 次逻辑调用、49 个 HTTP 请求，热刷新 860 ms、6 次逻辑调用、45 个 HTTP 请求。自动化从页面可操作到定位原文高亮分别为 409 ms 和 301 ms。工作台交互回归 6 项、核心性能回归 63 项、界面性能回归 87 项均通过。

#### 人工核验步骤与回执时间

1. 打开上面的练习分支时启动秒表，进入“材料核对员”的“黑板”。
2. 在置顶的“存在争议”条目中点击“核验证据”，直到右侧高亮原始登记行。记录托盘数、行号和耗时。人工验收目标为 30 秒以内。
3. 如需核对门禁结果，在练习分支的 `verify-evidence` 行查看校验时间，点击“查看原始输入”可看到唯一的证据已失效。在主分支查看同一阶段，可对照成功回执。

此次生产记录中，主分支在北京时间 2026-12-07 22:28:01.439 通过校验；练习分支在 22:28:07.098 写入模拟争议修订，在 22:28:07.303 因有效证据数为零而被阻断。界面按浏览器的本地时区显示校验时间。上述时间来自持久化记录，人工操作耗时需要现场计量。

## 关键执行路径与协作排期建议

* **核心关键路径（Critical Path）**：`M0-1 → P0-1.1 → P0-1.3 → P0-2.1 / P0-3.1 → P0-3.2 → P0-3.3 → P0-4.3 → P0-4.5`。这条链路决定了 P0 能否按期闭环，建议实习生前两周全力推进，**不穿插任何前端美化工作**。
* **可并行拆分的任务**：一旦 `M0-1` 契约冻结，`P0-1.2`（Blob Store）与 `P0-4.4`（双轨日志框架）可与核心调度器穿插开发；若有前端人力协同，`P1-2.1`（审查面板）可在 `P0-2.2` 产出 Mock JSON Diff 后提前并行启动。
* **带教节奏控制**：除上述 3 个正式 Review Gate 外，建议在 **P0-1.3（事务原语）** 和 **P0-3.1（控制面工具）** 提交 PR 时做逐行 Code Review——这两处最容易出现隐蔽的竞态条件与文本解析偷懒。
## 总管会话的自然语言提案

总管按单蜂群、蜂群编排和看板决策识别业务意图。蜂群请求读取讨论组目录，使用现有预览端口固定阶段、成员、模型和源会话。总管确认卡展示归属项目、成员名单、按所选讨论组汇总的根额度和原始输入，批准后使用同一操作 ID 提交，成功回执返回蜂群链接。执行时复核预览摘要，目录绑定漂移要求重新提议。手动表单与总管共用内置讨论组目录。

蜂群提案默认归入总管项目。审批人可在同一张确认卡中选择有执行权限的项目。切换后根据目标项目重新解析成员、模型和额度，保留请求和操作 ID，并用新摘要作废旧预览。批准跨项目提案时只将已核对的讨论输入交给目标项目，原总管会话继续保存历史、附件和蜂群回执链接。

成员读取黑板后，同一发言轮次用工具回执继续生成自然语言。初次调用与续答共用根预算，各有独立的持久调用身份和用量回执。房间只展示最终发言，工具输出保留在审计记录里。蜂群指令的 HTTP 回执超时时，客户端按原操作 ID 查询房间是否已接纳，避免重复提交。

## 防超卖演示与复验

恢复入口、四种工作台剧本、六组确定性回归、真实模型复验命令和 Trace 复盘题见[多蜂群防超卖演示与验收](./multi-swarm-benchmark.md)。

2026-12-07 的[设计与实现复审](./multi-swarm-implementation-review.md)记录了确定性回归、四次生产演示的实际终点，以及预算、收口、补查和审计保留仍需满足的验收条件。
