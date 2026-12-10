# NestOS 面试设计复盘

复盘基线为 2026-12-10 主仓 `ae011703`，工作区版本 `0.5.3`。这组文档用于技术面试，可从系统全貌讲到一次提交如何恢复、一项授权在哪里校验、一个性能数字如何测得。

## 先讲清项目

NestOS 是一个以项目为边界的 AI 工作台与执行平台。用户可以在同一个项目里管理资料、对话、运行工作流和协作交付。Web、桌面、HTTP 和 CLI 共用应用契约与执行机制，宿主负责注入存储、进程和网络能力。工程上的重点是让跨宿主执行在断网、重启、权限变化和并发竞争下仍可追踪，并让大规模历史数据下的首屏保持可用。

## 专题索引

| 专题 | 能回答的问题 |
| --- | --- |
| [01 系统架构与多宿主](01-architecture.md) | 项目在解决什么问题？前后端、独立包和宿主各自拥有什么？ |
| [02 持久执行与 LLM](02-durable-execution.md) | Session、Flow、Task、Effect 怎么协作？崩溃、重试、审批和取消怎么处理？ |
| [03 数据、同步与隔离](03-data-and-isolation.md) | VFS、SeqFile、SQLite、IndexedDB 为什么共存？怎样同步文件并隔离账号和执行？ |
| [04 通信、首屏与可观测性](04-transport-and-performance.md) | AppBus、View RPC、SSE 的边界是什么？如何测量和减少首屏开销？ |
| [05 产品系统与扩展](05-product-systems.md) | 看板如何把决策交付闭环？蜂群为何采用结构化黑板？知识与内容模块如何复用平台？ |
| [06 决策与会话证据](06-decisions-and-evidence.md) | 哪些取舍来自原始讨论，哪些从仓库复盘得出？如何核查决策和实施？ |
| [07 开发、验收与交付](07-engineering.md) | 怎样从需求和故障场景推到接口、测试、制品与部署？ |
| [08 面试讲稿与追问](08-interview.md) | 怎么讲 30 秒、3 分钟和技术深挖？哪些个人贡献需要自己补证？ |
| [09 Harness 封装与原生会话](09-harness-integration.md) | 怎样接入不同原生执行器，同时保留会话、审批、回执和精确停止？ |
| [10 Cells 节点设计](10-cells-node.md) | 目录怎样注册成可执行项目？节点如何处理权限、并发、持久队列和 VM 部署？ |
| [11 蜂群与多蜂群编排](11-swarms-and-orchestration.md) | 房间和多阶段 Run 怎样组合？黑板、控制信号、确认、分叉和根预算怎样工作？ |
| [12 Kanban 协调与软件交付](12-kanban-design.md) | 决策如何变成可派发、可恢复、可验收的任务？循环调度和 Git 交付怎样接入？ |
| [13 对话框与 Task 重启恢复](13-interaction-task-recovery.md) | 待确认界面为何会重现？Flow、看板和 Cells 如何找到原任务与原操作？ |

## 面试阅读顺序

- 快速过一遍，读[面试讲稿与追问](08-interview.md)，再选一个能亲自讲清的案例。
- 后端和基础设施方向，从[系统架构](01-architecture.md)进入[持久执行](02-durable-execution.md)，再看[数据与隔离](03-data-and-isolation.md)及 [Cells 节点](10-cells-node.md)。
- 全栈和性能方向，沿[系统架构](01-architecture.md)和[通信与性能](04-transport-and-performance.md)复述一次打开工作台的链路。
- AI 工程方向，串起[持久执行](02-durable-execution.md)、[Harness 封装](09-harness-integration.md)和[蜂群编排](11-swarms-and-orchestration.md)，重点讲计划、上下文、外部回执和人工门禁。
- 协作与交付方向，读 [Kanban 协调](12-kanban-design.md)，画出决策确认、工作派发、执行结果与软件验收的四个提交点。
- 复盘设计取舍时，同时查[决策来源](06-decisions-and-evidence.md)和[开发与验收](07-engineering.md)，用实际代码或验收说明采用范围。

## 证据口径

会话用来追溯需求、替代方案和明确授权。当前契约、实现和对应提交用来确认落点。指定版本的测试与运行报告用来说明已验证场景。本文使用仓库中的历史实测，基于各报告记录的样本、数据规模和运行条件引用。第一人称贡献、团队分工和业务收益留待本人用真实记录补充。长期更新仍以各专题的[仓库文档导航](../README.md)为入口。
