# 09 Harness 封装与原生会话

Harness 封装的是完整的 Agent 运行环境。它处理原生会话、工作目录、工具与审批、模型或配置选择、事件、历史和停止。模型驱动则处理模型请求、SSE 结果和供应商协议。NestOS 使用独立的模型连接与执行连接，后者绑定已授权的 Cells 节点、项目和原生 profile。 [远程执行连接](../design/remote-harness-connections.md) · [模型驱动](../../libraries/driver-llm/README.md)

## 两种入口，一套原生驱动

| 入口 | 权威状态 | 适用场景 |
| --- | --- | --- |
| 原生直接会话 | Cells 和原生 Harness 拥有 thread/session、turn、历史、写锁及后台队列。NestOS 保存用户草稿、操作身份、映射和观察水位 | 在项目工作台继续已有的原生会话，管理队列、查看历史和处理审批 |
| NestOS 编排调用 | NestOS 以 Session 或 Flow 记录调用、Task 与 Effect，并保存对原生执行的引用和回执。Cells 仍拥有真正的原生执行 | 已发布 Agent、Flow 节点和 Composite 远程成员，用同一持久执行机制派发和收尾 |

对话页经 `cells-driver` 消费固定 API。编排调用经 Harness Program、`harness.execute@1` 和项目限定的客户端进入同一 Cells 节点。相同连接可以服务多个 Flow 节点，节点各自创建原生会话以隔离上下文和回执。远程 Composite 成员可用，但需要 NestOS 本地委派工具的远程主持者仍受能力限制。 [远程连接说明](../design/remote-harness-connections.md) · [调用与事实所有权](../design/agent-session-connection-review.md#142-单一调用链与三种事实)

## 如何封装不同 Harness

- **Rust 服务端**用 `HarnessPlugin` 校验并构建 profile，用 `HarnessDriver` 提供发现、读、执行、订阅与结果核对能力。可信插件注册在进程内，项目实例使用共同的 `ProjectRuntime`。Codex 使用 app-server stdio。Claude Code 使用流式 Agent SDK，每个受管会话一个子进程。DSH 使用原生 Remote HTTP/WebSocket。Antigravity 也有独立适配，ACP 与 stream-JSON 的能力按实际协议声明。
- **TypeScript 驱动**负责固定 API、能力协商、事件/历史解码与远程会话观察，接收宿主注入的凭据解析和传输。新增能力如 checkpoint fork、原生命令输出或 metrics 先看能力声明。查询、发消息和中断各有准入和回执，单个查询失败只影响相应读模型。
- **应用与界面**以冻结的项目、profile、连接修订和输入准备调用。保存草稿、队列、交互和结果的展示关系。能力发现、读历史与查看模型目录有各自的只读契约。对客户端显示的空闲、忙碌、运行未知和停止确认使用不同证据。

[Rust 驱动端口](../../tools/cells/src/plugin/harness/driver.rs) · [插件注册](../../tools/cells/src/plugin/harness/plugins.rs) · [Cells SDK](../../libraries/cells-driver/README.md) · [原生 UI 与控制矩阵](../design/invocation-control-state.md)

## 关键设计是对接原生语义

| 问题 | 机制及取舍 |
| --- | --- |
| 草稿、调用与原生身份怎样关联 | 用提交身份关联冻结输入与宿主执行，节点再给出原生 session/turn。不要用相同正文推断是同一轮。正式接纳后由对应草稿修订消耗原输入，队列派发不会清空用户后来正在写的草稿。 |
| 怎样证明执行真的完成 | `turnId` 表示接纳。终结需要精确的原生 session/turn 与终态，成功产物还需核对历史或不可变输出引用。事件流缺口使用受限的历史补读。最后一条助手消息和进程空闲只作观察。 |
| 掉线、重启与中断怎样区分 | 请求发出前保存稳定操作身份，丢回复按原身份查回执。节点 epoch 改变时先核对持久执行台账和真实原生记录。中断针对原 session/turn，确认停止前保留待清理责任。Codex app-server 可同时托管多个会话，进程强杀的影响范围大于一次 turn 中断。 |
| 提示词、附件与工作区如何绑定 | NestOS 固定本次可见材料和授权来源，传输内容摘要和可支持的附件。原生 Harness 按真实 cwd 加载自身配置和工具。NestOS Tool/MCP/Skill 权限不会随提示一起转授，具体启用取决于原生 profile 与显式绑定。 |
| 分支为什么要验证原生 checkpoint | App 的上下文分支、原生 thread 和调用尝试是不同身份。只有协商支持的 checkpoint fork 才传源 turn。返回新会话后再验证边界。对象已经创建但验证失败时保留真实回执，并阻止选用该分支。 |
| 运行 UI 的哪些东西能独立恢复 | 原生历史由执行端保存，宿主只维护映射和操作证据。进度、输出、额度和上下文占用来自各自的读模型。视图关闭只释放观察。 |

[执行上下文绑定](../design/execution-context-binding.md) · [原生会话与队列](../design/session-instruction-queue.md) · [原生控制及停止](../design/remote-harness-connections.md#持久执行与停止) · [原生驱动说明](../../tools/cells/README.md#原生管理与内联附件)

## 面试可以讲的故障

原生端接纳 turn 后客户端超时。节点的后台 worker 继续用原请求接收回执。前端恢复后查原操作并补读该 turn 的历史，匹配确切终态后才释放其队列屏障。若节点也重启，先核对原台账和当前原生占用。仅能证明原运行已脱离、无法证明结果时，显式恢复仍保留未知结果并暂停后续队列。这个案例说明为什么客户端请求超时、原生执行终止和用户重发应有独立语义。 [节点队列职责](../../tools/cells/README.md#native-queue-ownership-and-recovery) · [DSH 历史验收](../design/dsh-remote-acceptance-20261026.md)

远程连接记录中，隔离环境验证了普通 Agent、同一连接的独立 Flow 节点、Composite 远程成员和丢回执后原身份核对。原生协议夹具、真实 CLI/SDK 和实际模型调用分别有自己的验收。完整第三方交互程序还依赖 launcher 参数、cwd、私有 home 与配置，兼容范围需逐项核对。 [远程执行验收](../design/remote-harness-connections.md#真实模型验收2026-10-23) · [RAPTOR 兼容审查](../design/raptor-harness-integration.md)
