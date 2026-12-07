# 多蜂群编排实现复审 · 2026-12-07

审查基线为生产版本 `20261207T150400-c75a5e90`。本地工作树还包含取消演示单轮输出上限、项目蜂群与标签折叠导航的改动。下表注明仅涉及工作树的发现。设计依据为[架构方案](./multi-swarm-design.md)和[分期验收任务](./multi-swarm-task.md)。

## 阻碍验收的发现

| 优先级 | 触发条件与实际影响 | 修正后的验收条件 |
| --- | --- | --- |
| 高 · 根预算与模型准入，§7.4 | SQLite 对预留做原子额度检查，结算直接累加供应商实际回执。隔离库实测上限 100、预留 90、回执 105，结算成功，结果为 spent 105、reserved 0。额度耗尽后，已排队调用在各自再次申请时才撤出。工作树的收口请求还按 limit 减 spent 估算可用量，忽略其他在途预留，可能在尚有可用额度时被拒绝。[预留与结算](../../apps/node-host/src/storage/room-workflow-store.ts) · [收口请求](../../backend/app-core/src/rooms/workflow-handoff.ts) | 并发讨论、Fork、补查、收口共享可用余额。核验最大可计费用量后准入，对超预留的真实回执完整入账并标记异常，在途请求能对账，等待队列不再启动新调用。 |
| 高 · 正常发言提前截断，P0-4.3 | 生产演示给成员指定 2,048、给协调者指定 1,024 输出 token。一次取证发言输出达到 2,048 后收到 length，整个阶段 blocked，此时根账本仅消耗 3,027 / 400,000。工作树已移除这两处默认值，但普通讨论和收口仍分别计算额度，上下文估算使用 UTF-8 字节数。并行讨论又按发言顺序分剩余额度，第一位无显式上限时可取走几乎全部余量。[演示模板](../../backend/app-core/src/presets/swarm-benchmark.ts) · [普通发言](../../backend/app-core/src/rooms/targets.ts) · [并行分配](../../backend/app-core/src/rooms/execution.ts) | 无用户配置时不额外施加固定单轮上限。按模型能力、上下文和已批准余额准入，页面区分供应商截断与根预算耗尽。验证单人长输出、多人并行和紧预算收口。 |
| 高 · 收口误计失败，§3.1 | 任一工具异常都会给本次交换记 invalid。缺少原始交接时，一次独立收口里的文件读取错误就可能耗尽补交机会，随即返回 MISSING_HANDOFF。线上第二次打回演示在取证阶段有三次成功读取仓库文件、一次来源不存在，最终没有交接。[收口重试与工具结果](../../backend/app-core/src/rooms/workflow-handoff.ts) | 一次可纠正的只读调用失败后仍能提交黑板与信号。非法交接经独立补交仍失败则阻断，下游调用数为零。 |
| 高 · 定向补查的证据来源，§3.2 | 上游主持人只收到已固定条目的 ID、标题与正文，没有读取原始来源的工具。任一成功的非空文本都会写为 evidence，并引用整批条目。原文有重试窗口、摘要缺失时，模型回答“资料不足”也能成为有效证据。现有测试预制了一条肯定答复。[补查执行](../../backend/app-core/src/rooms/workflow-clarification.ts) · [宿主测试](../../apps/node-host/tests/room-workflow-gate.test.ts) | 用只存在于原文的数值验收。能找到时附具体来源和行号，找不到时保留未决问题。两种情况都保持原 Room、调用次数和预算边界。 |
| 高 · 决策记录的保留，§7.2 | AuditSpan 载荷加密且设 TTL。同一收口的完整模型输入另以普通 JSON 写入本地 CAS，工具交换从加密的待提交记录解密后也作为 JSON 持久化。两者有独立引用，审计记录过期不能证明这些重放副本一同过期。现有文件目录为账号私有，已验证的只读审计端口仍返回 403。[重放存储](../../apps/node-host/src/storage/room-workflow-store.ts) · [对象回收](../../apps/node-host/src/storage/room-workflow-blobs.ts) | 对含模型上下文和工具正文的重放副本明确加密和保留期限。用合成标记分别验证运行中崩溃恢复、终态后到期清理与审计鉴权。 |
| 中 · 打回焦点，§3.1、§5.1 | 控制信号接受 revisionFocusIds，但新调用只固定发送者和祖先的快照。上下文编译器没有接收焦点 ID。现有剧本主动写入一个问题和 dead_end，因此能通过，无法证明多个未决问题中指定的那一个会被重审。[信号路由](../../backend/app-core/src/rooms/workflow-routing.ts) · [上下文编译](../../backend/app-core/src/rooms/context-compiler.ts) | 构造两个问题，只打回其中一个。新 Room 显式显示所选 ID，并能核对来源、避坑记录和程序化 Diff。 |
| 中 · 自主规划和角色工具，§2.1、用例 1 | 演示协调者可以查询目录并从已编好的图中选一个提议，当前仅提供一个选项。普通成员发言时拿不到工作流读工具，工具集中在收口角色；“代码侦探自行查证并留下其工具 Span”尚未实现。契约另声明 single_agent，计划预览会拒绝它。[协调者](../../backend/app-core/src/rooms/workflow-coordinator.ts) · [发言权限](../../backend/app-core/src/rooms/execution.ts) · [节点解析](../../backend/app-core/src/rooms/workflow-plan.ts) | 分别验收模板选择、按任务生成图、授权成员只读取证及主持人控制信号。确认单 Agent 的交付范围或补齐执行器。 |
| 中 · 演示与核心的边界 | 通用工作流工具分派直接依赖 benchmark 来源键、repo 路径和固定的大促日志名。其他业务复用同一能力需要改核心，与项目的业务扩展约定有出入。[工具分派](../../backend/app-core/src/rooms/workflow-tools.ts) · [策略与机制边界](./application-policy-boundaries.md) | 用另一个只读材料集替换演示，核心工具分派不需要新增路径或判断。 |

## 实测结果

工作树重跑通过 47 项编排宿主与存储回归、19 项 Room 回归。前者实际启用了 Chromium，包括浏览器经 AppBus 审查证据和创建 Fork。已验证的机制包括确认摘要防漂移、无有效控制信号时阻断、旧尝试 CAS、下游固定快照、人工覆盖与级联失效、2/3 quorum、凭据恢复、操作 ID 重放和审计鉴权。不同故障在不同隔离测试中注入。

生产演示使用 Chromium 和 `deepseek-v4-flash`，时间为 2026-12-07 北京时间 23:06–23:08。四次均在取证或规划时意外阻断，未进入设计的最终决策或第二轮评审。

| 场景 | 运行页 | 可核对的结果 |
| --- | --- | --- |
| 提案 1 | [4aafe1a1](https://192.168.31.10:2000/#/workbench/root/rooms/chains/4aafe1a1-2773-4436-b43e-8546a6fcfe6d/4aafe1a1-2773-4436-b43e-8546a6fcfe6d) | 人工确认子图成功，取证阶段 ROOM_OUTPUT_LIMIT |
| 打回 1 | [b706d949](https://192.168.31.10:2000/#/workbench/root/rooms/chains/b706d949-2424-480b-8c28-41198c3c0aa8/b706d949-2424-480b-8c28-41198c3c0aa8) | 取证阶段 ROOM_OUTPUT_LIMIT，根预算尚有 396,973 |
| 提案 2 | [f36c8ba7](https://192.168.31.10:2000/#/workbench/root/rooms/chains/f36c8ba7-c344-4377-a486-d683e6bfc833/f36c8ba7-c344-4377-a486-d683e6bfc833) | 协调者出现 INVALID_WORKFLOW_TOOL，最终 MISSING_HANDOFF |
| 打回 2 | [e862a198](https://192.168.31.10:2000/#/workbench/root/rooms/chains/e862a198-12d0-4614-8a3b-d455467612a6/e862a198-12d0-4614-8a3b-d455467612a6) | 取证阶段 MISSING_HANDOFF |

真实模型驱动目前按最后一条调用记录的状态判定成功。有界循环用例的预期终点却是第二次 REVISE 后 waiting_approval，且必须附 MAX_ITERATIONS_REACHED，并且没有第三次架构调用。每个场景需要核对自己的快照、节点数、控制信号和预期终态。六组用例尚无逐一通过的生产浏览器回执，30 秒人工审批用时也待实际使用者测量。[真实模型驱动](../../scripts/benchmarks/multi-swarm-live.py)

## 工作台入口

顶层实体为项目的 ChainRun；阶段执行记录为 NodeInvocation；蜂群讨论保存在其关联的 Room 中。总管会话保存运行卡片，可在原会话删除后从项目恢复运行。按 Run 折叠阶段、Room、历史尝试及分叉，并把同一棵树投影到项目「蜂群」和「标签 → 蜂群」，符合该生命周期设计。工作树已实现两处入口的共享投影，原生子会话在阶段详情中仅显示 ID。新运行的列表刷新、超一页时的稳定排序、子会话跳转及两处冷启动性能仍需浏览器验收。
