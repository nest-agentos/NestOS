# 12 Kanban 协调与软件交付

Kanban 把已确认的决策变成有负责人、依赖、产物和验收标准的工作。它拥有协调事实和下一步的准入。Session、Flow、Kernel 和 Cells 提供真实的执行及控制回执，软件开发插件再把源码、合并、构建、部署与验收接进这条链路。 [Kanban 架构](../design/kanban-architecture.md) · [宿主边界审计](../design/kanban-host-boundary-audit.md)

## 模型与事实归属

| 对象 | 保存的事实 | 面试时要区分的身份 |
| --- | --- | --- |
| 看板与成员 | 协调范围、名册、角色、在制额度、自动化策略及工作项组织 | 看板 ID、成员主体和授权范围 |
| 决策 | 目标、约束、关联项目、原讨论与已确认修订。记录的 `confirmed` 表示决策有效 | 决策 ID、内容修订、草稿及确认身份 |
| 决策运行 | 本次冻结的决策版本、目标看板、管理任务和本轮执行 | RecordExecution ID。重复点击核对原运行，同一个决策可以有不同的历史运行 |
| 管理任务与执行任务 | `coordination` 负责澄清、拆分、汇总与原管理会话续办。实际工作由 `execution` 子任务承担 | 管理任务和子任务各有 ID，KBC/KBT 等可见编号用于导航 |
| 工作计划与派发 | 计划固定责任、验收、依赖与输入输出。派发绑定原定义摘要、尝试、执行 Session、产物引用与 fence | plan revision、dispatchId、attempt、fence。原生 session/turn 有独立身份 |
| 验收和交付 | 看板接纳、源码移交、Git 合入、运行版本验证、清理分别保留回执 | 操作 ID、冻结审批摘要、源提交、目标提交、制品及运行版本 |

看板列表综合决策效力、当前任务组进展及交付事实。原讨论会话可以继续对话，子任务可以完成交接，管理任务仍要处理整体整合或发布验收。会话通道和普通参与者都保留历史关系，是否为实际执行者由派发保存的 Session 绑定决定。 [决策与下游进度](../design/kanban-session-coordination.md#决策状态与下游进展) · [派发契约](../../libraries/kanban/src/contracts/workflow.ts)

## 从决策到结果接纳

```mermaid
sequenceDiagram
    actor U as 人类协调者
    participant A as NestOS 与原决策会话
    participant K as Kanban 领域与事务存储
    participant E as Session / Flow / Cells
    participant D as 交付与验收端口
    U->>A: 审阅提案，确认冻结的目标与约束
    A->>K: 按原操作身份接纳已确认修订
    K->>E: 准备原管理会话并取得结构化计划
    E-->>K: 返回计划提案与调用回执
    K->>K: 校验责任、依赖、额度与验收，原子发布计划
    K->>K: 认领并保存派发意图、尝试及 fence
    K->>E: 以冻结请求启动已授权执行
    E-->>K: 返回正式终态与产物引用
    K->>D: 核对原执行与真实产物，按策略接纳
    D-->>K: 记录验收或交付证据
    K-->>U: 更新工作进展，满足条件时放行下游
```

1. **确认决策。** 预览关联真实用户消息、提案内容和一次性确认身份。补充要求改变提案后重新预览。宿主重验人类确认与摘要后接纳正式决策。创建决策、协调和执行可使用不同 Harness，明确选定的目标随操作或运行冻结。
2. **发布计划。** 管理者提出责任、验收、依赖和输入输出。领域校验悬空引用、版本和环路，事务内接纳工作项。sealed 计划遵守专用派发和验收协议。依赖以已验收或按策略正式接纳的事实为准，取消的任务保留失败语义。
3. **领取和派发。** 就绪条件包括前置完成、暂停或阻塞状态、操作者权限、编辑租约与额度。通过 CAS 同事务记录领取、派发尝试、事件和回执。执行桥在实际调用前冻结输入和发布版本，并取得唯一提交权。
4. **核对结果。** Agent 的 report 是进展、问题或交付申请。宿主依据同一派发、原生终态和当前 fence 验证产物归属、摘要及字节数。独立验收和看板按规则接纳分别保留真实证据。软件开发中的执行子任务已核验交接可自动结算，整体验收仍归原管理范围。
5. **续办与重做。** 断网先沿原操作查询接纳和终态。确认未接纳时才允许按原请求安全重试。已接纳但结果未知时保留责任、占用、任务和工作区。明确重做须先结算旧执行，再按新派发冻结当前版本。原会话中的澄清、后续动作和修补可以分别持有新操作身份，继续定位已验证的原绑定。

[决策与原会话操作](../design/kanban-session-coordination.md) · [计划与执行协议](../design/kanban-coordination.md#管理主体计划与执行协议) · [执行、编辑与 Fix](../design/kanban-task-execution.md) · [Task 与确认卡恢复](13-interaction-task-recovery.md)

## 如何保持核心可独立复用

| 层 | 职责 |
| --- | --- |
| `@nestos/kanban` | 公开契约、纯 reducer、工作项与 DAG、权限和准入、事务、派发意图、回执、清理协调、循环调度、后台恢复。可通过公开运行时安装独立看板 |
| `@nestos/kanban-ui` | 原生 DOM 看板、决策、循环、时间线和详情。通过 `KanbanClient` 消费同一 DTO 与操作投影，由宿主注入文案、资源和导航 |
| `app-core` | 注入用户与项目授权、会话来源、正式运行绑定、已发布 Agent/Flow、通知及远程存储。在写端核对实际主体和资源 |
| `kanban-development` | 软件开发操作与审批策略，定义动作、依赖、占用、证据和投影。以插件 ID/版本绑定操作 |
| `git-delivery` 与 `project-verification` | 前者负责 Git 源与批次、工作树、gitlink、合入和清理事实。后者以冻结版本和用例 ID 调用项目验收端口，返回逐项回执 |

核心接收不透明资源引用及正式回执。核心内的 SeqFile 提交把状态、依赖、派发意图、事件和幂等回执一起保存。Cells scope 通道的业务提交和外部 ACK 是不同的步骤。先冻结合作命令和消息身份，再提交领域状态，最后回写 ACK。丢失 ACK 时补交原 ACK，重启后不会重新创建已接纳的子任务。 [独立运行时入口](../../libraries/kanban/src/runtime/index.ts) · [操作插件契约](../design/kanban-operation-plugins.md) · [协作提交与恢复](../design/kanban-coordination.md#宿主职责迁移与持久控制)

## 软件交付、循环与增长

| 维度 | 设计要点 |
| --- | --- |
| 工作树与合入 | 按派发准备隔离 worktree，冻结源提交、目标提交和子模块证据。同一远程仓库与目标分支的整合通过持久队列串行准入，开始前复验版本。不同目标可以并行。合入结果未知时沿原记录核对，未合入或有未提交内容的工作树保留。 [工作树与整合](../design/kanban-task-execution.md#用户介入的最小边界) |
| 构建、发布与验收 | 源码、仅构建和受管发布有各自授权及证据。构建成功后，发布仍须核对冻结制品和服务回执。独立验收可以分批按实际运行版本核对覆盖提交和已登记用例。明确豁免保存确认人、原因和受影响步骤，展示有豁免完成。 [交付选项](../design/kanban-coordination.md#决策验证与交付选项) · [批量验证](../design/kanban-session-coordination.md#批量验证) |
| 循环决策 | 来源看板保存周期、时区、并发与决策。到时先预约并冻结轮次，用稳定轮次身份沿检查点接纳，再使用轮次执行看板和通用任务链。既有预约/执行有各自的暂停和结算规则。普通循环可用专用项目目录，软件循环可选 Git 工作树，也支持经确认的手工清单。 [循环架构](../design/kanban-architecture.md#循环如何复用普通看板能力) |
| 性能与数据增长 | 列表用授权批量摘要和目标分页。执行历史按决策/运行拆行，详细冻结快照按需读取，活动索引只收未结算记录。支持条件的 SQLite 决策查询可使用结构化索引。正文、历史页和会话绑定按实际打开的目标读取。 [执行历史冷热拆分](../design/kanban-coordination.md#执行历史的冷热拆分与读取索引) · [决策页源码](../../libraries/kanban/src/runtime/decision-page.ts) |
| 归档与删除 | 归档改变可见范围并保留执行事实。任务组清理按子树、组外依赖、外部停止与资源证据判断。删除保留墓碑，防止旧扫描和重复请求复活对象。 [任务组清理](../design/kanban-session-coordination.md#清理与重跑) · [决策归档](../design/kanban-coordination.md#决策归档与批量操作) |

Flow 编排通用可执行过程，蜂群负责讨论与证据交接，Kanban 负责工作责任、依赖、派发与验收。一个项目可以先用蜂群澄清方案，把已确认目标纳入看板，再由看板通过发布的 Agent 或 Flow 执行。 [持久执行](02-durable-execution.md) · [蜂群编排](11-swarms-and-orchestration.md)

## 面试深挖用例

**任务已经在 Cells 接纳，NestOS 进程却在写最终状态前退出。** 先找原派发、fence 与 native session/turn，核对权限和原回执。状态未知时保留任务占用。重新取得精确终态和冻结产物后，以原身份结算，确认采用已有源码，再执行独立验收。2026-11-02 的远程 CLI 样本走过中断后的派发恢复、工作树与原生会话关联、21 项业务测试及类型检查和独立验收。首次超时尝试确认停止以后才开始后续派发。该轮证据来自 CLI 和宿主。 [CLI 真实验收](../design/kanban-coordination.md#2026-11-02-真实-cli-验收)

**一次状态数据增长如何影响性能？** 2026-11-07 的隔离 HTTPS 对照固定 2 个看板、50 个事项、空 Session、无后台扫描。390×844 的 Chrome 新上下文，每个应用 POST 额外等待 150 ms，首屏可操作从 1013 ms 降到 802 ms。逻辑调用 13 → 12，HTTP 都是 11 次。这个样本反映读取聚合、按需加载及压缩组合后的变化。公网代理另有 13.5 秒与 32.4 秒的冷样本。 [看板整页启动对照](../design/performance-regression.md#看板整页启动与公网诊断)

可沿[计划回归](../../libraries/kanban/tests/workflow.test.ts)、[协作 ACK 恢复](../../libraries/kanban/tests/collaboration-commit.test.ts)、[循环准入测试](../../libraries/kanban/tests/recurrence-admission.test.ts)和[结果核对](../../libraries/kanban/tests/task-result-recovery.test.ts)定位验证。2026-11-01 的项目会话明确提出独立通用 Kanban 与 NestOS 薄适配，随后文档和实现将通用协调、软件交付及宿主授权拆到相应层。 [会话索引](06-decisions-and-evidence.md) · [迁移实施记录](../design/kanban-host-boundary-audit.md#实施结果)
