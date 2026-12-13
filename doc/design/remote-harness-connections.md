# 远程项目 Harness 执行连接

执行连接将已有 cells 连接、已授权项目与原生 harness profile 保存为一个具名目标。Agent 的 `execution.kind = 'harness'` 使用该目标；普通会话、Flow Agent 节点和 Composite 成员共用 `kernel-adapters.harness@1` 与 `harness.execute@1`。模型调用继续使用 `LLMConnection`，执行连接不参与模型档位或默认模型选择。

## 配置与使用

先在项目设置中连接 cells，完成远程项目注册与授权。项目必须具有完整的服务身份、项目 ID、修订和授权，服务需开放 projectRuntime harness 的 create、history、interrupt 能力。仅发现一个 harness 或配置本地工具列表不会授予远程执行权限。

在 Agent 编辑器的执行方式中选择「远程智能体」，点击「新建远程执行连接」，填写名称，从已授权项目与执行配置候选中选择目标。候选查询按需发起，不创建原生会话，不自动注册缺失授权的项目。连接选择支持重试；配置保存失败保留弹窗草稿。远程模型的选择和工具审批由原生 harness 管理。

连接保存的字段如下，不含地址、认证或新的挂载授权：

```json
{
  "id": "remote-review",
  "name": "远程项目审查",
  "kind": "harness",
  "nodeConnectionId": "existing-node-connection",
  "projectId": "existing-authorized-project",
  "profileId": "claude",
  "enabled": true
}
```

`profileId` 来自服务实际发布目录，不能假定每个节点均使用示例中的名称。可选 `selection: {modelId, reasoningEffort?}` 通过原生模型目录校验；当前设置界面保留已有 selection，不编辑该字段。

保存 Agent 定义，供普通会话和 Flow 引用：

```json
{
  "id": "remote-reviewer",
  "name": "远程项目审查员",
  "type": "agent",
  "config": {},
  "execution": { "kind": "harness", "connectionId": "remote-review" }
}
```

Flow 使用标准 `builtin.agent` 节点。`config.agentId` 引用该 Agent；也可在 inline Agent config 中提供 `execution: {kind: 'harness', connectionId}`，由宿主解析和冻结授权。请沿用 Flow 节点的 `config.instruction`、`inputs` 和依赖传值规则，不把远程连接 ID 写进模型专用的 `connections` 槽位。多个节点即使使用同一连接，也创建各自独立的原生会话。

[可执行示例](../../apps/cli/examples/remote-harness.flow)直接引用命名连接 `remote-review`。先在所用 profile 建立该连接，再运行 `pnpm cli run -f apps/cli/examples/remote-harness.flow --profile <profile> --params <参数文件>`；参数文件形如 `{"request":"读取项目 README 并概述结构"}`。这条执行链只包含 `.flow` 和原生 harness，不依赖额外业务脚本。CLI仍须通过宿主既有凭据解析器取得节点认证；使用credentialRef的连接需要向CLI进程提供对应的 `NESTOS_REMOTE_<credentialRef中的连字符替换为下划线>` 环境变量，凭据不写入Flow或执行连接定义。

Composite 可以使用本地模型主持者和远程成员。成员结果沿现有委派汇总链返回。远程主持者目前明确拒绝，因为原生 harness 尚未桥接本地委派工具。

## 远程项目的提示词与执行器选择

远程项目草稿把目标与执行器分开：目标可选原生直接对话或已发布 NestOS Agent/Flow；执行器及模型仍来自本项目授权的远程 harness 目录。选择 Agent 时只使用其系统提示词、共享提示词引用和本次输入/附件，不展开其直接工具、MCP、Skill 工具或记忆授权。Flow 继续由 NestOS 编排，将普通 Agent 节点绑定到所选 harness，各节点具有独立原生会话；显式 Tool 节点保留自身配置与授权，不会作为 Agent 工具传到远端。需要本地委派工具的主持节点继续明确拒绝，不能把整个 Flow 拼成 prompt。

首次提交通过草稿 `prepare({harness: {profileId, expectedProject?, selection?}})` 核对客户端已选的连接与远程项目身份，重新核验项目根挂载、远程项目注册和 profile 的 create/history/interrupt 能力。宿主复用按项目、profile 和模型选择生成的具名执行连接，定义不含凭据。草稿 CAS 先固定 `harnessConnectionId`，再以原草稿 UUID 创建本地编排 Session、保存执行设置和准备 Kernel 存储；普通无绑定的远程草稿仍不能创建本地 Session。重试保持原 Session、提交身份和执行器，不覆盖已发布 Agent/Flow，也不向项目写入指令文件。

会话的执行器固定，后续可更换提示词目标；已接纳队列保存冻结提示词身份和连接快照，Flow 的执行计划也保存逐节点的冻结目标。授权或连接修订变化时明确拒绝，不能改投默认模型或其他项目。原生直接对话继续走原远程 journal 及接纳转正规则；NestOS 编排会话按正式 Session 提交证据转正，并进入项目混合会话目录。

## 配置管理契约

`IAgentManagementService` 提供以下可选管理方法，已进入应用 RPC 显式方法表；未装配的宿主应隐藏管理入口：

| 方法 | 行为 |
| --- | --- |
| `getHarnessConnections()` | 读取连接定义，包含停用项；不访问原生模型，不携带凭据 |
| `getHarnessConnectionTargets()` | 按需读取已授权项目的可执行 profile，最多四个项目并发查询；失败项目保留安全 errorCode |
| `getHarnessConnectionRecord(id)` | 读取定义与当前 revision |
| `saveHarnessConnection(connection, expectedRevision)` | CAS 保存，首次创建传 0；冲突不得覆盖其他窗口的修改 |
| `removeHarnessConnection(id, expectedRevision)` | CAS 删除并保留修订墓碑，阻止旧写入复活连接 |
| `getHarnessConnection(id)` | 执行准入时解析、验证并冻结连接与项目授权；不用于普通目录展示 |

宿主内部通过 `ApplicationRuntime.executionConnections` 使用同一服务。定义和索引位于系统 VFS 的 `/etc/execution/connections/` 与 `/etc/execution/connections.seq`。平台入队保存连接修订及项目身份快照；执行前重新核对，修改或撤销授权会明确拒绝旧绑定，不自动改投其他项目或默认模型。

## 持久执行与停止

```mermaid
flowchart LR
  A[Agent / Flow / Composite 成员] --> P[Harness Program]
  P --> E[长活 Harness Effect]
  E --> J[Effect 所有的 CAS 调用记录]
  E --> H[项目限定 HarnessClient]
  H --> N[远程原生会话与 turn]
  E --> I[持久 Interaction 与响应]
  I --> E
  N --> T[精确 turn 终态与文本核对]
  T --> R[Task 输出]
```

每个原生修改前，先持久化由 Kernel Session、Task、Effect 和子步骤构造的稳定 requestId。创建会话、提交 turn、审批响应及 interrupt 均查询原回执，不因断线生成新身份盲目重放。原生 session/turn、操作回执、事件游标、交互身份和结果存在 Effect 所有的 CAS journal；进程内映射只用于等候当前观察者退出。

提交返回 turnId 只表示接纳。成功必须取得同一 native session/turn 的 completed 证据，核对历史文本，并保存结果。流中断或事件缺口可补读历史；idle、notLoaded、最后一条 assistant 消息或同 ID 的 user item 不作为 turn 成功证明。输出是该 turn 的 assistant 文本集合，当前公共协议不足以保证只取 final 阶段。

等待人工输入时 Effect 持续有效：Program 将通知转为 Kernel Interaction，回应持久写入共享响应通道，Effect 再提交原生响应。审批按服务提供的决策集合映射，不默认批准。取消先退出观察者，再用独立超时信号核对原操作、发送 interrupt，并等待该 turn 权威终态；断开连接与 AbortSignal 均不能作为停止证明。无执行授权的 cleanup 只能访问本 Session/Task/Effect 的 journal，并继续受应用 Session 写租约约束。

实时调用丢回复同样保留 Kernel `effect.indeterminate`，不会把 Task 终结为可盲目重做的普通失败。经核对后可用已有 `TaskHandle.resolveEffect()` 提交结果或显式授权同一 Effect 再核对；Harness Provider继续读取原journal，不更换原生请求身份。明确未启动与明确失败/取消的原生turn仍按失败处理。

回执 epoch 与事件缓存 epoch 独立。cells 进程重启会丢失临时回执并改变回执 epoch，不能把旧回执缺失解释为未执行。已持久化的完整结果可原样返回；结果仍未核对且无法证实原终态时保留 indeterminate，取消无法证明停止时保留 cleanup-pending。当前不承诺任意节点重启后自动完成或自动重跑。

## 真实模型验收（2026-10-23）

后续已使用实际推理服务复验，见[真实模型机器记录](fixtures/remote-harness-real-model-evidence.json)。Claude Code通过用户已配置的Anthropic兼容网关执行，配置中的Sonnet别名在原生usage中实际返回 `deepseek-v4-pro`；Composite主持者使用实际 `deepseek-v4-flash`。这些记录证明实际模型调用，不据配置别名声称Anthropic官方Sonnet直连。

普通Agent、两个独立远程Flow节点、真实主持者选择两名远程成员并汇总，以及Kernel丢回复后同身份回执核对，四项均通过。原生模型使用Read读取隔离项目代码和仅存在于文件中的随机挑战值，正确识别 `lookup_record` 的SQL拼接和 `run_job` 的命令拼接，并区分参数化SQL与argv数组的安全实现；原始模型输出、实际usage、native session/turn和持久终态逐项对应。CWE编号按数值身份比较，原始输出中的前导零保留。

CLI也已真实运行仓库原版 `.flow` 与 `agentId` 引用两个入口，核对Read历史、未入prompt的文件挑战值、计算结果和磁盘journal。旧固定响应协议测试继续独立保留，不改写为真实模型记录。真实模型曾请求Bash而停在审批门禁，旧验收未处理交互并超时；该失败记录保留，后续验收只允许读取指定测试文件，其他工具拒绝，不扩大项目授权。

可通过 `NESTOS_HARNESS_REAL_METADATA=<真实节点元数据文件>` 运行CLI真实验收；应用验收额外提供 `NESTOS_REAL_COORDINATOR_CONFIG=<受限模型配置文件>`：

```bash
pnpm --filter @nestos/app-core exec vitest run tests/harness-real-model-live.test.ts
pnpm --filter @nestos/cli exec vitest run tests/harness-real-model-live.test.ts
```

测试缺少显式环境变量时跳过，不隐式使用日常会话或发送用户消息。测试设施使用临时项目和profile；业务工作流仍由 `.flow` 声明。

## 真实环境补充回归（2026-10-29）

本次显式提供隔离环境元数据，app-core 原跳过的 13 项全部通过：原生 CLI 与固定模型 peer 的执行/审批/取消/回执恢复 4 项、Agent/Flow/Composite/恢复 4 项、20 会话容量与冷恢复 1 项，以及真实模型 4 项。固定 peer 的三个套件分别使用独立临时节点，避免容量测试遗留状态影响其他验收；不能将这些固定响应测试计为云模型验收。CLI 另有真实 `.flow` 与 Agent 入口验收 1 项通过。机器记录见 [本次回归结果](fixtures/harness-live-regression-20261029.json)。

真实模型曾将提示中的「short evidence」理解为 `shortEvidence`，导致验收字段缺失；提示现要求精确键 `evidence`，断言先核对字符串类型再检查长度，仍要求实际 Read、隐藏挑战值、正确发现与原回执恢复，未放宽条件。前次失败日志保留，修正后四项全部重跑通过。日常测试仍需显式环境变量，不能隐式写入个人项目。当前 httpd `20261029T044235-7b6a1026-dirty` 仅补验客户端证书认证、health 与 CLI 目录读取；本次没有部署，也没有将源码隔离环境的通过结果视为线上 httpd 执行链验收。

## 当前边界

- 输入支持文本消息、已物化的文本/图片附件，以及标准 image/file 资产引用；原生 profile 必须声明相应能力。PDF 等其他格式须先显式转换，远程 URL 不由适配器自动下载。Agent 的 system/user 历史作为调用上下文传入，远端实际系统权限仍由原生 profile 控制。
- 当前返回核对后的终态文本，尚未将原生token流逐条投影为本地聊天增量。Harness Effect 默认没有总时限，以当前 turn 的权威终态收尾；Flow 节点或 Agent 可以显式设置合法的总 `timeoutMs`，超时仍须确认远程停止。总时限与无进展检测分开，不能因执行超过 30 分钟就判活跃会话失败。
- 本地模型、Bash、MCP 和 Skill 能力不自动转授原生会话；远端执行由已授权项目、profile 与原生审批控制。
- 本地模型 token 统计不代表原生会话成本；远端提供的 usage 保留在 harness 结果中，缺失不等于免费。
- 复用既有 cells 项目沙箱。Claude profile满16个加载进程时，回收最旧的空闲、未借用、无活动turn和无待审批会话；确认进程退出才腾槽，超时保留容量并返回具体错误，历史与回执保留供冷恢复。本次未新增 Firecracker、网络出口代理、远程机器部署或 RAPTOR 专用运行时。
- 通用远程执行与完整RAPTOR远程扫描分别验收；首轮固定peer协议记录与后续实际模型记录独立。跨机器项目节点部署、任意节点崩溃矩阵及完整RAPTOR远程业务迁移仍未验证。

源码入口：[连接与授权](../../backend/app-core/src/projects/harness-connections.ts)、[调用与核对](../../backend/app-core/src/projects/harness-execution.ts)、[Program](../../backend/kernel-adapters/src/programs/harness-program.ts)、[Effect](../../backend/kernel-adapters/src/effects/harness-execution-effect.ts)、[Session 绑定](../../backend/llm-session/src/session/harness-binding.ts)、[Flow 节点](../../backend/llm-flow/src/flow/harness-agent.ts)。验证记录见[机器记录](fixtures/remote-harness-evidence.json)与 [RAPTOR 与远程编排](raptor-harness-integration.md)。

### 远程恢复记录的本地存储一致性

RemoteConversationStore 只保存原生身份、草稿及操作回执，不保存另一份原生对话历史。同实例 load/save/submitted 串行，保存时冻结输入，读取返回副本；该边界不等待原生 turn。事务回执丢失时，下一次写先读取原键，只有写前或写后值能继续；出现第三值保持冲突，刷新不能重新授权旧实例覆盖。追加 submittedTurnId 先核对原写，再合并持久事实，不能用旧缓存覆盖已提交草稿修订。

默认原生 ChatView 在台账登记开始时立即显示“提交中”，登记完成前不派发输入；同一 operationId 的 `chat.operation` 浏览器日志区分 register 的 started/完成、dispatch 与 receipt 阶段及耗时。该浏览器日志不等于服务端已持久收集，也不能据服务端请求耗时推断点击后的完整等待。AGENTS.md 等上下文仍由原生 harness 按工作目录读取；展示只依据明确的 contentPartKinds 折叠规则及环境信息，保留原文复制与展开状态，不按正文前缀隐藏用户消息。

### 原生查询、控制及输出的独立通道

发布 Node 原生协议与宿主 RPC、两种 UI 消费者一同接通：目录及状态查询不等待原发送 tail；查询报告保存到原 journal，以 query receipt 更新同一台账，不生成新 turn 或消费原 pending input。取消携带具体 session/turn 与独立 operationId，接纳与实际停止分别展示和核对。结果读取以不可变输出引用分页核验，仅影响结果卡片可读性；结果 envelope 无效时查询原操作，不重发输入。默认工作台用提交计数保留仍在途的写入，只为声明为 query 的命令放行。Node 源码锁定不等于部署更新，原 Session 验收另行核对运行版本与能力。

## 不可变附件的执行传输

普通 Session 将已装配的消息交给 HarnessProgram；Flow 保存声明的 image/file 引用。kernel-adapters 的 `prepareHarnessInput` 只规范化消息及资产身份，不读取存储。app-core 在原生 create/turn 前通过注入的 TaskAssetReader，以实际 Effect 的 sessionId/taskId 授权读取，核验字节数和摘要，再转换为原生文本或图片。Task 文件只允许同一权威 Flow 或合法重试来源，其他调用须显式转交。

| 所有者 | 负责 | 不负责 |
|---|---|---|
| llm-ui / UI adapter | 编辑、提交与状态显示 | 文件读取权限和原生编码 |
| Session / Flow | 冻结消息、实参和声明的材料 | 原生传输协议、隐式格式转换 |
| kernel-adapters | 消息规范化、资产引用契约、持久 Effect 请求 | 访问宿主文件系统 |
| app-core | 当前消费身份授权、内容核验、传输装配 | Flow 模板和业务文件处理 |
| node driver / 原生端 | 原生附件格式和大小约束 | 根据路径或临时 URL 推断授权 |

```mermaid
C4Component
    Container_Boundary(app, "NestOS") {
        Component(caller, "Session / Flow", "冻结输入", "消息和声明的资产引用")
        Component(program, "HarnessProgram", "持久执行", "规范化消息及附件，保留输入身份")
        Component(host, "Harness 执行宿主", "app-core", "先读 journal，决定核对或准备新输入")
        Component(reader, "TaskAssetReader", "授权读取", "消费 Task 与 Flow 归属，字节数及摘要")
        Component(journal, "ExecutionJournal", "Kernel shared state", "原操作身份与持久结果")
    }
    System_Ext(native, "远程 Harness", "原生 create / turn / operation")
    Rel(caller, program, "提交冻结输入")
    Rel(program, host, "通过 Effect 执行或核对")
    Rel(host, journal, "读取原操作；先持久意图再调用")
    Rel(host, reader, "仅未提交 turn 时读取并准备资产")
    Rel(host, native, "新输入校验后派发；已有 turn 只核对原操作")
```

原生内联协议目前最多 5 个附件，单个文本 64 KiB、图片解码后 256 KiB，编码后总附件 512 KiB；支持的图片为 PNG/JPEG/WebP，最终约束复用 driver 校验。宿主在读取大文件前先检查元数据，读后再核验真实内容。日志只记录操作身份、阶段、错误码、数量和大小，不记录正文或存储路径。

恢复沿原 journal 处理：已有 turn ID 或 turn 操作意图时不重读附件，也不重复上传、create 或 turn。结果丢失与文件后来删除不能变成再次发送。取消沿原清理链等待正在读取/派发的操作结束及连接释放；本切片不改变 Effect 的取消确认契约。

此范围不包括原生上下文续接、任意格式解析、OCR、产物目录或长期资产回收。Flow 结构化 route 将普通实参渲染为消息数据，不自动把参数里的任意引用变成附件；附件须通过已声明的消息材料协议消费。

## Connection 取消和核对事实桥

Connection Provider 报告原生执行事实；Effect 适配器将其转换为现有 Kernel 契约，不修改 `EffectAdapter.cancel(): Promise<void>` 的含义。只有原执行停止、清理确认、证据归属匹配并且本地在途操作退出，取消才允许正常返回。

| Provider 事实 | Effect / Kernel 行为 |
|---|---|
| stopped + cleanup confirmed，且 sessionId/taskId/effectId 与证据匹配 | 等待本地在途操作退出后正常返回，Kernel 再确认清理 |
| stopped + cleanup pending，或 pending | 抛出具体待清理/待停止错误；保留 cleanupPending |
| unknown、缺少结果或错误归属证据 | 不确认释放；保留原 journal 和执行身份 |
| reconcile completed | 返回原结果 |
| reconcile not-started，且证据属于本次 fenced 执行 | 允许 Kernel 按原 Effect 身份 retry |
| reconcile running / unknown | 保持 indeterminate，不创建新的远端操作 |

真实 Harness Provider 在恢复预算内观察原 turn；观察中断或原生 epoch 变化时报告 unknown。操作回执与 journal 都由宿主核对，不能将 UI 的“已请求停止”作为证据。故障日志保留安全错误码和归属，不包含 prompt、远端错误正文或密钥；日志通道异常不改变执行、核对和取消结果。

```mermaid
C4Component
    Container_Boundary(kernel_layer, "Kernel 与能力适配") {
        Component(kernel, "Kernel", "执行事实", "控制请求、cleanupPending、stopped / settled")
        Component(effect, "HarnessExecutionEffect", "事实桥", "校验归属；保持本地在途屏障")
    }
    Container_Boundary(host, "宿主") {
        Component(provider, "HarnessExecutionProvider", "操作核对", "核对原 turn；等待原操作和释放结果")
        Component(journal, "ExecutionJournal", "持久操作记录", "归属、意图、原生身份和终态")
        Component(cleanup, "HarnessConnectionCleanup", "本地资源所有权", "只保留关闭失败的连接，按 Effect 重试")
    }
    System_Ext(native, "原生 Harness", "原 operation / turn / interrupt")
    Rel(kernel, effect, "请求取消或核对")
    Rel(effect, provider, "按原执行身份调用")
    Rel(provider, journal, "经 Session 归属与 CAS 核对")
    Rel(provider, native, "查询或取消原操作")
    Rel(provider, cleanup, "等待已取得连接释放")
    Rel(provider, effect, "返回原生事实及归属证据")
    Rel(effect, kernel, "仅确认充分时解除清理等待")
```

未释放的本地连接句柄属于宿主资源生命周期机制，不能放入 UI、业务策略或 Kernel 的通用执行状态。关闭失败后保留原句柄；后续取消或恢复先重试该句柄，关闭成功后移除。连接的并发 release 共用同一 Promise，失败后允许重试，成功后保持幂等。该内存集合不是第二份持久执行状态库，宿主重启后的原生核对仍以 journal 和远端事实为准。

清理状态端口只允许访问原 journal，并在打开 Session 前及每次读写前复验写入归属；失去 lease 时不能借清理取得新所有权。上下文 binding 的清理及暂停期间审批准入仍分别属于 F20、F18，本批不提前加入这些契约。

## 原生命令审批

命令执行请求与业务决策分开：脚本语言属于智能体选择的文件或进程工具，审批仅决定是否允许该次副作用。浏览器将原生 `availableDecisions` / `decisions` 投影为操作按钮，不要求用户输入协议 JSON，也不把命令审批当成决策草稿。

审批选项解析与回填由 cells-driver 的公开纯规则统一处理，原生会话与宿主 Effect 桥复用。支持本次批准、会话批准、拒绝与取消；只展示请求实际提供且端到端支持的选项。暂不支持保存命令规则等结构化授权，界面说明部分选项不可用，但不能因此禁用同一请求的普通批准和取消。普通批准不得提升为会话或规则授权；没有可用选项时保留不支持提示。

回应必须匹配当前未解决请求及实际提供的选项，不能接受调用方扩大规则或发明未提供的授权。沿用现有 requestId、epoch、持久回应回执及未知结果核对，不重发命令、不清理工作树，也不因部署或刷新自动批准。

已接纳的原生命令等待同一命令的终态或正式结果。提交超时后核对原请求，已接纳命令的等待时间不作为完成或失败证据。旧同步命令若保存了与原请求、命令 ID 和执行 epoch 全部匹配的持久输出，Cells 可据此补齐结算并继续队列。缺少匹配证据的异步结果仍需核对原操作。

队列中的命令保留入队时的定义版本。若宿主以 `HARNESS_COMMAND_CHANGED` 拒绝提交，队列详情提示移除旧指令并按需从当前命令菜单重新选择。处理该条前，页面禁用继续队列和单条重试。重新选择仍需显式提交，并按当前定义核对授权。

## 注册与文件执行的锁边界

项目注册复用 Cells 项目目录事务及导出元数据锁，不再与整个原生轮次争用节点文件排他锁；因此已有执行或审批等待不应阻止独立目录登记。目录创建使用原有受控 mkdir 与修订更新，目录身份固定和授权检查继续保留，重复登记沿用原项目身份。已有项目的挂载、访问权限及执行环境变更仍有执行准入约束。

锁保护一致性不变量，而非某类文件名。普通读取不承诺快照；条件写需要内容修订核对；SeqFile 与元数据使用各自事务；原生进程的广泛物理访问不能用逻辑项目 ID 假装已隔离。注册失败由 Cells 分阶段记录 catalog-admission、directory-validation/create/pin、metadata-scope、catalog-persist，并使用既有 requestId/traceId 串联宿主绑定日志，不自动重试未知修改。


进程 epoch 改变后，已持有 committed turn 回执的执行可只读核对原 Session/turn 的正式历史。当前连接仍须通过原项目授权，ContextBinding 的 owner、node/profile/workspace、持久 contextId 和目录均须匹配；未知提交、namespace 改变、其他轮次或缺失终态均继续保持未知。核对使用当前 transport epoch 读取，不重写原 journal epoch，也不执行 create/resume/turn；取得原轮次终态与完整输出后，经原 context settlement 和 Effect 结算通知原调用者。历史匹配的失败/取消仍保留失败/取消。

### 设置中的远程会话用量

展开「设置 → 费用 → 远程 Harness 会话」，在项目列表中选择已登记的 Cells 项目。今日、本周、本月按 UTC 日期筛选，按 Harness 展示小时、模型和会话排行。此处按当前模型价格估算，不写入本地费用账本，也不应用账本的供应商过滤。缺少价格的汇总显示未定价。项目查询不创建绑定、不打开会话、不发起推理。

- NestOS 只列出当前可见的已登记远程项目。选择项目后，服务端检查绑定和授权版本，通过已有项目客户端按规范 profile ID 查询声明 `hourlyUsage` 的驱动。最多两个 profile 并发，返回前复核绑定。旧节点与不支持的驱动单独说明，不以空结果当作零消耗。
- Cells 为已加载项目在原生 turn 完成后合并触发采集，并在约 60 秒的维护周期及读取时核对目录。无需保持浏览器打开。节点重启后首次加载对应项目时恢复采集。外部 CLI 必须使用该 profile 可见的原生目录，且会话工作目录属于所选项目。Codex 依赖本地 threads 索引和 JSONL，Claude Code 依赖项目历史目录。无法读取的记录、缺失时间戳和未完成的补录均不能推断为免费。
- SQLite 位于各 profile 的 `.cells/hourly/`，按项目所有者、项目身份和版本、profile 及工作目录分隔。以原生事件时间按 UTC 整点聚合，会话、小时、供应商和模型共同确定一行。Codex 使用累计值差分，Claude 使用消息 ID 去重。缓存读写与普通输入分开，推理 token 已包含在输出中。只保存计量字段、身份、文件版本及额度快照，不保存对话内容。事务替换前核对旧版本，不完整读取不覆盖已有完整结果。查询只返回当前目录中仍可访问的会话。
- 单次请求最多跨 32 天，单 profile 返回最近 4096 行，超过上限提示缩小范围。每轮最多启动 32 个变化文件的补读，约 2.5 秒后停止启动新补读，普通 JSONL 每文件每次最多读取 32 MiB，AGY 限 32 MiB 步骤元数据，DSH 解压后限 256 MiB。目录检查和文件元数据核对另计。补录期间可稍后刷新。使用前须同步升级 NestOS 和远端 Cells。
- 账号额度按项目及 profile 隔离，每小时仅保留时间最近的一次观测，页内展示所选时段的最新快照及重置时间。来源为原生指标读取及 Codex 日志中的额度窗口。AGY 另从原生 SQLite 读取步骤用量，按消息 ID 去重，无需修改状态栏，不把上下文占用算作 token 消耗。本地托管的 DSH 按事件序号去重，优先读取 v4 压缩日志，外接 URL 不支持。没有快照时，可在对应会话的「更多 → 会话信息」刷新。会话关闭不会清除小时数据。

下方「当前窗口会话」沿用原有视图快照，不受日期筛选影响，关闭视图后移除。累计 token 属于会话。预算优先显示账号额度窗口及重置时间（如 Codex 的 `account/rateLimits/read`），其次使用原生费用估算（如 Claude Code 的 `total_cost_usd`），最后使用宿主价格估算。多个会话可能共享同一账号额度，不累加，也不能据此推算单个会话扣款。缺失显示未知。

#### 小时统计验收

2026-12-13，NestOS `08df6162` 与 Cells `1b2ad89` 加本次工作树变更。在临时目录启动本机 Cells debug 服务，一个已授权项目，20 个模拟 Codex 日志和一个重复同一消息 ID 的 Claude 日志。Chrome 加载源码打包的费用组件，通过测试桥调用应用查询和真实 Cells HTTP 客户端。未启动模型。首次创建及展开约 86 ms，热重建约 26 ms，各 3 次界面逻辑读取（含模拟的项目目录及空本地账本）和 4 次 Cells HTTP 请求，后台一分钟负载 3.01。验证 Codex 22,000 token、Claude 123 token 和账号剩余 65%，两次结果一致。此计时不含资源加载、完整 NestOS 应用传输和生产网络延迟。
