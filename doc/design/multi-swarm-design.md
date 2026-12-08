# 多蜂群编排系统架构设计方案（第一性原理重构版 v4）

**文档定位**：本方案重构自初版线性工作流设计，确立多蜂群编排的底层数据模型、执行抽象、人机协同机制与可观测性基准。**保留并强化初版中 `confirmDigest` 防漂移、总管会话生命周期解耦、禁止末条发言兜底、根级预算熔断与 `paused_auth` 挂起五项优秀设计**，彻底推翻本地 Markdown 字节分页、Frontmatter 驱动路由、盲目重建空白房间及审计盲区等结构性缺陷。

Node 宿主以 SQLite WAL 和本地内容寻址目录运行。总管会话可选取材料并预览各阶段的讨论成员，运行后可从项目列表恢复、核验引用和比较分支。注册的确定性门禁、子编排策略和 MCP/A2A 绑定方式见[分期实现与验收记录](multi-swarm-task.md#子编排确认与外部代理)。

单蜂群的开放讨论亦使用 Run 与 Invocation。用户可在原运行中封板并追加收敛阶段，界面按节点数展示讨论或编排。兼容迁移和分叉语义见[蜂群运行与渐进式界面](swarm-discussion-lifecycle.md)。

---

## 1. 第一性原理与五大架构公理

传统工作流引擎（如 Airflow、审批流）调度的是**确定性函数**；多蜂群编排调度的是**高熵、非确定性的多智能体认知系统**。系统的核心瓶颈从来不是“把节点串起来”，而是**在有限 Token 预算内实现高信噪比的认知收敛、状态演进与可控人机协同**。

全系统必须遵守五条不可违背的工程公理（Invariants）：

1. **控制面与数据面严格分离**：**路由判定、打回信号、子任务派生必须通过强类型 Tool Call 或控制事件提交，严禁从大模型生成的自由文本或 Markdown Frontmatter 中正则解析状态流转指令。**
2. **结构化认知黑板优先**：**黑板不是静态结案报告，而是带稳定 ID、来源锚点与状态生命周期的实体集合**；底层按语义寻址，彻底废弃字节/字符硬切片。
3. **三层记忆解耦**：**跨重试与跨循环调用时，必须区分“不可变事实证据”、“演进中的推演结论与证伪路径”和“一次性讨论噪音”**，防止机构失忆与重复查证烧钱。
4. **统一组合执行契约（Composite Runnable）**：单 Agent、蜂群 Room、确定性校验器、外部 MCP/A2A 服务、子编排对外暴露完全一致的执行协议，扩展靠策略配置而非硬编码特例。
5. **决策可追溯且人机无脑裂**：**人工介入不仅要支持盘中实时纠偏，还必须在修改结论时自动使冲突的旧证据/旧论断失效**；所有决策上下文必须通过加密 Span Trace 完整留痕，支持事后归因与分叉对比。

---

## 2. 顶层抽象与可扩展调度模型

### 2.1 统一执行节点契约（`RunnableNode`）

彻底废除“单个蜂群”与“编排链”异构建模的做法，以及硬编码的 `2–8` 阶段上限和 `maxDepth = 1` 结构限制。所有可调度单元统一实现 `RunnableNode` 接口：

| 节点类型 (`nodeKind`) | 典型用途 | 执行特性 |
| --- | --- | --- |
| `swarm_room` | 多角色协作讨论、方案评审、复杂调研 | 多轮发言、支持盘中中断、可挂载只读/受控工具 |
| `deterministic_gate` | 代码编译、单测运行、Schema 校验、静态扫描 | 零 LLM 成本、强确定性、**优先前置拦截低级错误** |
| `sub_chain` | 嵌套子编排或预审批 Playbook | **嵌套深度、并发度与总预算全部通过运行时 `ExecutionPolicy` 控制，不写死在数据模型里** |
| `external_agent` | 外部 MCP Server、A2A 远端专家服务、沙箱编码器 | 通过标准适配层接入，统一纳管超时、重试与凭据隔离 |

### 2.2 拓扑原语：DAG + 动态扇出 + 有界循环 + 版本树

* **静态依赖与动态扇出（Dynamic Scatter-Gather）**：除 `dependsOn` 静态依赖外，原生支持 `scatterBy` 原语。当上游产出一个结构化任务数组（如“扫描出的 12 个待审模块”）时，调度器可在运行时动态派生 $N$ 个带独立 `scopeTag` 的并行实例，并在下游通过 **Reducer 节点**收敛。
* **部分失败与法定人数策略（Partial Failure Policy）**：**动态并行扇出必须显式定义失败容忍策略**（`all_must_succeed` | `quorum(k/N)` | `best_effort_with_warning`），避免 12 个分支里 1 个偶发超时就导致其余 11 个昂贵产物全部作废。
* **有界循环（Bounded Loop）**：通过独立的控制边 `onSignal: { signal: "REVISE", targetNodeId, maxIterations }` 驱动；达上限后自动挂起进入 `waiting_approval`，交由人类拍板。
* **Git 式运行分叉（Run Forking）**：**放弃单一线性的 `latest_valid` 时间轴，改为 `(runId, branchId)` 有向无环版本树**。用户可从任意历史检查点 `fork` 出新分支修改假设并重跑，保留原分支做 A/B 效果对照。

### 2.3 资源调度与反压保护（Resource & Quota Scheduler）

多蜂群并行极易瞬间打穿底层模型提供方的限流阈值，调度层必须独立于业务状态机实现流控：

* **多级信号量与令牌桶**：按 `Provider + Model` 维度维护全局与租户级 RPM/TPM 并发槽位，超限时节点进入 `queued` 状态排队，而非盲目并发触发 429 雪崩。
* TPM 准入先预留预计输入和最大可能输出，收到实际用量回执后在同一许可上结算，重复回执只结算一次。尚未获得根预算预留的收口请求可按最新可用额度缩小预估，已经接纳的请求保留冻结输入。页面把限流排队显示为自动续跑的等待状态。
* **显式降级与防静默降级**：沿用初版的 `confirmDigest` 校验，**严禁未经授权静默将高阶模型降级为廉价模型**；若需容灾，必须在 Playbook 中由用户显式勾选 `fallbackModels` 并在摘要中签章确认。

---

## 3. 控制面与数据面解耦设计

### 3.1 控制面：强类型信号提交

阶段结束或需要流转时，蜂群主持人或收口 Agent **必须通过受控 Tool Call 提交控制信号**，由服务端执行 JSON Schema 强校验：

```ts
// 宿主暴露给蜂群收口角色的受控控制面工具
interface ControlPlaneSignal {
  signal: "PASS" | "REVISE" | "BLOCKED" | "PROPOSE_SUBPLAN";
  targetNodeId?: string;          // 仅 REVISE 时必填，且必须在合法回边集合内
  revisionFocusIds?: string[];    // 指向具体需要重审的 OpenQuestion 或 Claim ID
  blockerReasonCode?: string;     // 仅 BLOCKED 时必填
  subPlanDraft?: SubPlanSpec;     // 两段式“提议-确认”子编排草案
  blackboardCommitId: string;     // 强绑定本次提交对应的不可变黑板快照 ID
}

```

* **容错与自愈**：若蜂群在达到最大讨论轮次时仍未调用合法控制信号工具，宿主可自动触发一次**独立的“收口提取器（Committer Pass）”**，仅要求模型基于当前讨论补交结构化黑板与信号；若二次提取仍失败，则严格转入 `blocked (MISSING_HANDOFF)`，**绝不用最后一条聊天发言兜底**。

### 3.2 宏观-微观协同：跨蜂群轻量定向补查（Targeted Sub-query）

**需要重点考虑的点：不要把上游蜂群当成“只能整体重跑”的铁板。**
当下游阶段 2 在推理中途发现缺少某项具体事实（例如“未核对支付模块的幂等键定义”），不必整段打回重跑阶段 1。调度器开放受配额限制的 `request_clarification(targetNodeId, question, budgetCap)` 工具：

* 向上游节点发起一次**轻量只读补查调用**（共享上游证据池、限制最多 2 轮工具调用），产出新的 `Evidence` 条目直接挂载回黑板，既保住阶段 2 的已有推理现场，又将补查成本压缩一个数量级。

---

## 4. 数据存储、结构化黑板与语义读取架构

### 4.1 存储分层：彻底废弃本地文件与 `.seq` 伪事务

* **事务状态与结构化索引层（Relational DB，如 PostgreSQL / SQLite WAL）**：存储 `ChainRun`、`Branch`、`NodeInvocation`、结构化 `BlackboardEntry`、证据索引、审计事件流与预算账本。**所有指针推进、CAS 校验与状态跃迁全部在原生数据库 ACID 事务内完成，由事务存储适配器负责各宿主之间的一致性。**
* **内容寻址大对象层（CAS Blob Store，本地对象目录或 S3/OSS）**：按 `sha256` 不可变存储完整 Room 原始对话记录、大型工具返回报文、代码片段与附件原文。**写流程严格遵循“先落 Blob 并校验哈希 → 再在 DB 事务提交元数据引用”**，配合后台定时 GC 清理超期孤儿 Blob。

**单机默认部署**采用账号私有的 SQLite WAL 数据库与本地 CAS 对象目录。复用 Node 宿主已有 SQLite 驱动和持久化配置。宿主向编排服务注入事务仓库和 Blob 端口，调度器、工具和前端只使用项目作用域、快照 ID 与内容摘要。安装、启动和恢复均可在离线单机上完成。单机并行计算可共享数据库，写事务由 SQLite 串行化。

本地对象用同文件系统暂存、摘要校验和原子发布保障持久性。跨机器共享时可将 Blob 适配器换成 S3/OSS，需要多主机并发事务时可另行切换 PostgreSQL。在切换前逐项复制并校验引用对象，冻结写入或追平增量，核对快照、预算和操作回执后切换宿主绑定。保留原库和对象直到回退窗口结束。具体写入、GC 竞争与验收见 [M0 契约评审](multi-swarm-m0-review.md)。

### 4.2 结构化认知黑板 Schema（替代单体 Markdown）

黑板由一组带全局唯一 ID 的结构化条目构成，每次提交生成不可变快照 `snapshotId`（类似 Git Commit）：

```ts
type EntryKind =
  | "claim"          // 核心论断 / 结论
  | "evidence"       // 原始事实依据（文件路径、行号、日志哈希、工具输出锚点）
  | "open_question"  // 遗留分歧 / 待拍板风险
  | "decision"       // 已确认决策
  | "dead_end"       // 已证伪的废弃路径及失败原因（防循环震荡的核心！）
  | "human_override";// 人工检查点或盘中注入的最高优先级覆盖声明

interface BlackboardEntry {
  entryId: string;                // 稳定语义 ID，如 clm_019a, evd_042f
  kind: EntryKind;
  scopeTag?: string;              // 并行扇出时的业务域标签，如 "payment-module"
  title: string;                  // 简短索引标题（用于目录编译，不超 80 字符）
  body: string;                   // 完整结构化内容
  status: "active" | "disputed" | "superseded" | "invalidated";
  citations: string[];            // 依赖的 Evidence ID 或 Blob 锚点（blobSha#L12-L48）
  supersedes?: string[];          // 替代或推翻的旧 entryId 列表
  provenance: {
    runId: string;
    branchId: string;
    nodeId: string;
    invocationId: string;
    attemptSeq: number;
    authorType: "agent" | "human" | "system_reducer";
    authorId: string;
    createdAt: string;
  };
}

```

### 4.3 语义寻址与反“检索惰性”上下文编译

彻底废除 `byteOffset + limit` 字节分页（既切碎 UTF-8 中文，Agent 也无法按字节定位语义）。下游读取改为“上下文编译器（Context Compiler）+ 语义工具按需拉取”：

1. **编译初始上下文包（确定性生成，非 LLM 二次总结）**：
* 宿主从上游固化的 `pinnedSnapshotIds` 中，按优先级组装初始上下文：**`human_override`（必选最高权）→ `decision` 与活跃 `claim` 列表 → 未决 `open_question` → `dead_end` 避坑清单 → 结构化目录索引（TOC，仅含每条 `evidence` 的 `entryId` + `title` + `scopeTag`）**。
* **解决模型“检索惰性”的关键设计**：当上下文超出目标预算时，系统只折叠 `evidence.body` 详情，但**强制保留所有 `open_question`、`disputed` 条目和 `evidence` 目录清单**，并在系统提示中明确要求：“引用任何证据做出结论时，必须先调用 `read_entries(entryIds)` 核验原文并回填 `citations` ID，未核验的引用将被校验器拒绝。”


2. **语义读取工具接口**：
* `read_entries(entryIds: string[])`：按精确 ID 拉取条目完整正文与关联来源，自动过滤或显式标记 `invalidated` 状态。
* `search_blackboard(query, filters: { kind?, scopeTag?, status? })`：按关键词、类型或作用域检索。
* `fetch_blob_lines(blobSha, startLine, endLine)`：**按行号或语义块（Chunk）分页读取大体积原文**，严禁按字节劈裂。



---

## 5. 多次调度与并发场景下的资料治理

同一个蜂群在单次 Run 中被多次调用（重试、打回循环、并行扇出、工具调用）时，数据治理必须同时解决**并发一致性**与**认知连续性**。

### 5.1 三层记忆分离模型

每次派生新的 `invocationId` 时，严禁简单粗暴地“清空一切”或“全量复制旧聊天室”，而是按三层结构精准投递：

| 记忆层 | 跨重试/循环策略 | 设计考量（为什么必须这样） |
| --- | --- | --- |
| **L1 共享只读证据池 (`Evidence Pool`)** | **默认继承复用**（按内容哈希去重） | **避免重复调用外部工具查同一份代码/日志**，大幅降低耗时与 Token 消耗；每条证据带采集时间戳，超 TTL 可触发刷新。 |
| **L2 结构化状态与证伪日志 (`Working State + DeadEnds`)** | **精准注入增量上下文** | 循环重跑时注入：上轮活跃 `claim` + 评审打回指向的 `revisionFocusIds` + **上轮已证伪的 `dead_end` 清单**。**没有 `dead_end` 注入，空白新 Room 极易在两个错误方案之间反复横跳。** |
| **L3 临时推演草稿 (`Room Transcript`)** | **每次调用严格隔离新建** | 避免旧 Room 中冗长的试错对话与废话污染新轮次注意力；旧 Transcript 归档为只读 Blob，仅在人工审计或显式溯源时查阅。 |

### 5.2 并发写拦截与静态快照固化

* **单调序号 CAS 保护**：保留初版优秀的 `attemptSeq` 校验。每个 `(branchId, nodeId, scopeTag)` 槽位维护 `latestAttemptSeq`，仅当提交事务满足 `incoming.attemptSeq 大于 current.latestAttemptSeq` 且节点未取消时，才允许推进槽位指针。
* **下游不可变输入快照**：下游节点启动瞬间，将读取策略解析出的精确 `pinnedSnapshotIds` 与 `pinnedEntryIds` 写入自身 DB 记录。即使运行期间上游被人工触发重试或新分支写入，运行中的下游视界完全静止，杜绝数据撕裂。

### 5.3 程序化 Diff 与并行归约算子（Reducer）

* **零失真结构化 Diff**：因为每个黑板条目都有稳定 `entryId`，循环第 $k$ 轮相对第 $k-1$ 轮的变化（新增了哪条 `claim`、推翻了哪条旧论断、补齐了哪条 `evidence`）**由服务端直接通过集合运算精准生成，绝不再让一个 LLM 去总结另一个 LLM 的摘要导致传话失真**。
* **并行扇出归约（Fan-in Reducer）**：当同一评审蜂群并行评审模块 A 和模块 B（不同 `scopeTag`）后，**严禁把两份黑板直接拼成大字符串扔给下游**。必须经过显式的 Reducer 阶段（规则去重 + 冲突探测）：
1. 按内容哈希合并跨分支重复的共享 `evidence`。
2. 识别不同 `scopeTag` 之间语义冲突的 `claim` 或 `decision`，自动标记为 `status = "disputed"` 并生成新的 `open_question`。
3. 强制下游决策蜂群或人类检查点逐项消解 `disputed` 冲突后才能放行。



---

## 6. 全生命周期人机协同（HITL）与防脑裂机制

### 6.1 盘中实时介入（Mid-flight Steering）

**长耗时蜂群绝不能只允许“事后审批”。** 针对运行中的 `swarm_room`，支持无损中断与实时纠偏：

* 用户点击「暂停插话」→ 调度器向 Room 下发软中断信号，待当前正在生成的单条发言收尾后挂起，节点进入 `paused_human`。
* 用户输入纠偏指令或补充证据 → 服务端写入一条 `kind = "human_override"` 的条目并追加至 Room 发言流（以高权重 System/Supervisor 身份呈现）。
* 用户点击「继续」→ Room 保留当前已有上下文与已花成本就地恢复，**彻底告别“发现第 2 轮跑偏只能 Cancel 全部重来”的灾难体验**。

### 6.2 检查点编辑与彻底根除“数据脑裂”

当用户在检查点执行「编辑黑板后放行」时，**必须建立级联失效机制，否则下游按需回查原始讨论时一定会读到与人工修改矛盾的旧结论**：

1. **生成最高优先级覆盖条目**：用户修改某条 `claim`（假设原 ID 为 `clm_01`）时，服务端创建新条目 `ovr_09`（`kind: "human_override"`, `supersedes: ["clm_01"]`），严禁原地覆盖旧数据。
2. **自动标记旧条目与衍生链失效**：在同一个 DB 事务中，将 `clm_01` 的状态置为 `invalidated`，并将所有以 `clm_01` 为前提推导出的子论断标记为 `disputed`（提醒用户一并确认是否废止）。
3. **读取工具强制守卫**：下游 Agent 调用 `read_entries` 或 `search_blackboard` 时，默认不返回 `invalidated` 条目；如果 Agent 通过历史引用显式请求了 `clm_01`，工具必须返回强制前缀警告：`[INVALIDATED BY HUMAN OVERRIDE ovr_09: 请以 ovr_09 结论为准，勿采信此旧论断]`。

### 6.3 总管会话闭环（保留并增强）

* 总管会话支持勾选消息、轮次与附件作为初始 `Evidence` 注入；启动后在会话流渲染实时投影卡片。
* **会话与 Run 生命周期彻底解耦**：删除或归档总管会话仅解除投影绑定，项目下的 `ChainRun`、分支树、黑板快照与审计追踪完整保留。

---

## 7. 生产级状态机、双轨可观测性与审查日志

### 7.1 完整节点与编排状态机

* `pending`（等待上游快照就绪）→ `queued`（等待 RPM/TPM 并发槽位）→ `running`（执行中）
* 运行中可平滑转入：`paused_human`（盘中人工插话挂起）、`paused_auth`（凭据失效或权限撤销安全挂起）、`waiting_approval`（检查点/循环达上限/子计划草案待确认）、`canceling` → `canceled`（安全中止当前发言并级联取消下游）
* 终态或异常态：`completed`、`partial_completed`（动态扇出按 Quorum 放行）、`blocked`（带精确错误码：`BUDGET_EXCEEDED` / `MISSING_HANDOFF` / `CONFIRM_DIGEST_DRIFT` / `TIMEOUT` / `MAX_ITERATIONS_REACHED`）

### 7.2 双轨日志与全链路决策审计追踪（解决审计盲区）

**需要重点纠正的误区：安全合规不等于“什么正文都不记”，而是将“运维脱敏日志”与“受控加密审计追踪”物理隔离。**

| 轨道 | 用途与消费者 | 存储与脱敏策略 | 记录内容 |
| --- | --- | --- | --- |
| **轨道 A：运维遥测日志 (Ops Telemetry)** | 监控告警、SLA 排查、SRE | 标准输出/日志收集器，**严禁落盘业务正文与凭据** | `runId`、`branchId`、`invocationId`、状态跃迁、错误码、耗时、Token/费用消耗、限流等待时长 |
| **轨道 B：决策审计追踪 (Decision Audit Trace)** | 事后幻觉归因、合规审查、效果复盘 | **独立加密存储、Append-only 不可篡改、按项目 RBAC 鉴权访问、支持配置保留 TTL** | 完整 OpenTelemetry 风格 Span 树：`Run → Branch → Node → Invocation → Turn → {RenderedPromptHash, ModelParams, ToolCallInput/Output, ControlSignal, HumanEditDiff}` |

### 7.3 面向人类的“减负审查界面”设计

审查不是把几万字聊天记录倒给用户，UI 必须基于结构化黑板提供三项核心审查能力：

1. **分歧与风险置顶（Disagreement Surfacing）**：检查点面板默认折叠共识项，优先高亮所有 `disputed`、`open_question` 以及跨分支冲突项。
2. **程序化轮次 Diff 视图**：重试或循环审查时，直接展示结构化条目级增删改 Diff，一眼看清本轮到底改了什么。
3. **论断一键证据溯源（Click-through Provenance）**：点击任意 `claim` 中的 `citation` 标签，侧栏直接定位高亮到原始工具输出、代码行号或上游讨论原文，实现秒级事实核查。

### 7.4 幂等恢复与硬熔断

* **Write-Ahead Intent Log（预写意图日志）**：所有写操作（`start`、`approve`、`override`、`retry`、`cancel`、`fork`）携带客户端幂等键 `operationId`；进程崩溃重启后，优先按 `operationId` 与底层执行回执对账，确认终态前绝不盲目重发扣费请求。
* 阶段的房间会话暂时不可读时，在编排期限内沿用相同操作 ID 重试准入。单独重试已阻塞的普通阶段会建立新尝试并保留其他阶段的快照，继续共用根预算。动态扇出的单个作用域和远端回执未知的阶段不开放这个重试入口。
* **根级预算账本（Root Budget Ledger）**：所有子编排、定向补查、重试分支强制绑定至 `rootRunId` 统一扣减预算；按阶段前检 + 每轮发言后检双保险触发 `BUDGET_EXCEEDED` 平滑熔断。 编排内的普通发言和收口共享根余额。新计划预览移除独立蜂群的成员输出上限；Room 的上下文折叠目标不截断发言。调用按模型能力、可用上下文及扣除在途预留后的根余额准入，按真实用量结算。定向补查保留请求中明确批准的 budgetCap。
* **服务端零信任鉴权**：所有 HTTP/AppBus 写端口与轨道 B 审计读取端口强制校验用户对目标项目的操作权限，严禁依赖前端隐藏入口。

---

## 8. 工程落地路线图与代码改造落点

**核心落地原则：P0 阶段宁可砍掉炫酷的 UI 功能，也必须一次性把底层数据模型（结构化黑板、数据库事务、控制面工具、Trace Span Schema）打牢。** 数据模型债是全系统利息最高、后期最难偿还的债。

### 8.1 分期范围

* **P0（架构地基 — 零技术债上线底线）**：
1. 落地 `RunnableNode` 契约、结构化 `BlackboardEntry` Schema 与独立的 `ControlPlaneSignal` 工具。
2. 存储层切换为 DB 事务 + CAS Blob Store，彻底移除本地 `.seq` 与字节分页，实现语义读取工具（`read_entries` / `fetch_blob_lines`）。
3. 落地三层记忆（共享 Evidence Pool + `dead_end` 注入 + Room 隔离）、`attemptSeq` CAS 保护与下游 `pinnedSnapshotIds` 快照。
4. 实现完整状态机（含 `canceling/canceled`、`paused_auth`、盘中 `paused_human`）、防脑裂 `HumanOverride` 级联失效、根级预算熔断与双轨 Trace 存储。


* **P1（人机体验闭环与高频复用）**：
1. 打通总管会话（勾选消息/附件转初始 `Evidence`、折叠状态卡片、解耦删除）。
2. 上线检查点审查 UI（分歧置顶、程序化 Diff、论断一键溯源）与 Git 式 `Run Fork` 分支对照。
3. 上线 Playbook 模板与 `confirmDigest` 动态重算（支持检查点修改下游配置）。


* **P2（高阶涌现与异构扩展）**：
1. 开放动态扇出（`scatterBy`）、部分失败 Quorum 策略与 Fan-in Reducer 冲突消解。
2. 上线跨蜂群轻量定向补查（`request_clarification`）与确定性校验节点（`deterministic_gate`）。
3. 接入异构外部节点（MCP/A2A 适配层）与多级 RPM/TPM 并发流控调度器。



### 8.2 代码改造映射索引

* `shared/app-contracts/src/ports/room-chains.ts`：定义 `RunnableNode`、`BlackboardEntry`、`ControlPlaneSignal`、`Branch`、`AuditSpan` 及全量读写/介入/分叉端口契约。
* `backend/app-core/src/rooms/chain-store.ts`（新增）：封装 DB ACID 事务（黑板提交、级联失效、CAS 指针、预算账本）与 CAS Blob 存储读写。
* [rooms 目录](../../backend/app-core/src/rooms/)下计划新增的 `context-compiler.ts`（新增）：实现三层记忆组装、反惰性目录编译、程序化 Diff 与语义读取工具处理器。
* `backend/app-core/src/rooms/chain-program.ts`：升级为基于 `RunnableNode` 与控制面事件的调度引擎，实现有界循环、动态扇出、盘中暂停信号与流控队列。
* `backend/app-core/src/rooms/chain-execution.ts`：负责派生隔离 Room、固化 `pinnedSnapshotIds`、挂载控制面/语义读取工具及上报轨道 B 加密 Span Trace。
* `backend/app-core/src/rooms/chain-plan.ts` & `chain-service.ts`：Playbook 解析、`confirmDigest` 校验、服务端 RBAC 鉴权拦截及会话投影索引维护。
* `ui/app-shell/src/rooms/chain-page.ts`：盘中插话控制条、分歧高亮审查面板、条目级 Diff 与证据一键溯源侧栏、分支树切换器。

---

## 9. 实习生架构能力指导（给实习生的复盘与进阶手册）

你初版方案展现出了非常扎实的工程防御意识（`confirmDigest`、CAS 防覆盖、取消级联、预算熔断、废除末条兜底都写得很好），这说明你的后端基本功底子不错。但从“写好业务模块”进阶到“做对系统架构”，你需要跨过下面四道思维坎：

### 第一课：识别“用局部补丁掩盖底层模型错误”的信号

* **复盘你的原方案**：你在 5.1 节准确看到了“字符硬截断会破坏语义”，却在 5.4 节为了防止大 Markdown OOM 引入了 `byteOffset` 字节分页——这在工程上叫**局部最优击穿全局约束**。
* **架构心法**：**当你发现自己为了解决一个问题（如 OOM、并发冲突、摘要丢失），不得不不断叠加丑陋的防御补丁时，立刻停下来质疑你的底层数据抽象。** 把 Markdown 换成结构化条目 + Blob 存储后，OOM、中文乱码、无法精准 Diff、模型不知道回查哪段这四个问题会一次性同时消失。好架构是“让整类 Bug 无法表达”，而不是“给每个 Bug 写一个 `if` 拦截”。

### 第二课：先定“系统不变量（Invariants）”，再画流程图

* **复盘你的原方案**：你先画了阶段 1 → 阶段 2 → 阶段 3 的流程图，然后顺手把 `verdict` 塞进 Markdown 头，把人工编辑做成覆盖文档。结果没注意到“LLM 输出格式抖动会瘫痪状态机”和“人工改完摘要但旧讨论还在，下游回查直接脑裂”。
* **架构心法**：动笔写详细设计前，强迫自己用 5 句话写下**系统绝不允许发生的状态**（例如：“控制面决策绝不依赖自由文本解析”、“任何被人类否决的论断绝不能以有效身份再次被下游检索到”）。之后每设计一个接口，都拿这 5 条不变量去反向攻击自己的设计。

### 第三课：分清“基础设施一致性”与“业务认知一致性”

* **复盘你的原方案**：你用 `attemptSeq` CAS 和 `pinned_artifact_ids` 完美解决了**分布式存储层的一致性**（防写覆盖、防读撕裂），却忽略了**多智能体认知层的一致性**——重启空白 Room 让 Agent 忘记上一轮已经证伪的死胡同，导致死循环震荡；或者并行分支结论打架直接拼在一起让下游精分。
* **架构心法**：做 AI Agent 系统时，**永远要戴上“我是那个只看得到 Prompt 的大模型”的视角去走查链路**。问自己三个问题：我现在看到的信息够不够做决策？有没有自相矛盾的旧垃圾混在里面？我上一轮踩过的坑有没有人告诉我？

### 第四课：不要混淆“日志脱敏”与“放弃可观测性”

* **复盘你的原方案**：出于安全意识，你规定日志“不落盘敏感正文”。在传统 CRUD 系统里这很对，但在非确定性的 AI 编排系统里，**没有输入快照、工具返回和人工 Diff 的系统上线后就是纯黑盒，出一次生产事故根本无从复盘**。
* **架构心法**：成熟架构师面对“安全合规”与“可观测性”冲突时，不会二选一，而是做**架构分层隔离**（运维日志脱敏放开查 + 审计追踪加密按权限查并设过期自动销毁）。

### 给你的下一阶段实操验收任务（动手内化）

在写业务逻辑代码之前，请独立完成以下三份小交付物，我们一起 Review 后再进编码：

1. **TypeScript 契约与状态跃迁表**：把本文第 3、4 节的 `BlackboardEntry`、`ControlPlaneSignal` 和 `AuditSpan` 落成可直接编译的 `room-chains.ts` 类型定义，并补齐所有非法状态跃迁的拦截矩阵。
2. **“防脑裂”与“定向补查”时序图**：分别画出两张 Sequence Diagram——① 人类在检查点修改 `clm_01` 后，下游 Agent 调用 `read_entries` 企图回查旧证据时的完整数据流；② 阶段 2 运行中触发 `request_clarification` 时的预算扣减与取消信号传播路径。
3. **红队破坏性测试用例（至少 5 个）**：站在攻击者和混沌工程视角写测试场景（例如：上游慢任务超时晚到 + 下游刚好启动 + 人类同时触发 Fork 分支；或者并行分支 A 与 B 产出直接矛盾论断），验证新数据模型在极端并发下依然守住所有不变量。
