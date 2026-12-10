# 06 决策与会话证据

## 可以从会话恢复什么

本次从项目目录筛选可访问的本地 Codex 会话，抽查了与架构拆分、运行恢复、项目存储、看板、AppBus 和蜂群相关的对话。下表用日期和议题概括原始讨论，再用 Git 和仓库文档核对实际结果。会话中用户确认的原则、记录里的方案建议、正式发布和已验收场景各有自己的证据。

| 本地讨论时间 | 可追溯的需求或决定 | 仓库中的落点 |
| --- | --- | --- |
| 2026-09-06 至 09-07，审查 Durable Kernel | 讨论用持久内核运行 Harness，Session 内有多任务和相对作用域的 IPC。它解释了项目选择 Task/Session 抽象的动机。 | 内核契约与记录使用独立试验、租约与会话内/跨会话消息语义。 [内核证据](../design/durable-harness-evidence.md) |
| 2026-09-21，上下文模块评审 | 提出独立 Context 模块，要求适配长任务和可恢复内核。会话中的外部系统比较属于当时设计输入。 | 上下文预算、原始历史、Notes 和持久执行请求归 llm-context。 [Context API](../context-api.md) |
| 2026-09-27 至 09-28，启动与远程文件 | 提出从存储结构、表设计和渐进披露减少读取，并要求远程目录可进入项目、跨 Web/Tauri/CLI 复用。 | 局部读取、授权视图和远端 VFS 的契约逐步落地。 [读取成本](../design/vfs-sidecar-read-cost.md) · [远端 VFS](../design/vfs-http-driver.md) |
| 2026-10-14 至 10-16，前后端拆分 | 明确要求 HTTP 与 Web/Tauri 保持同一界面、宿主共用数据结构。CLI 默认本地直调，显式选择远程。由后台准备前端所需数据。 | app-shell、app-core 与宿主注入分开。Node 宿主由 CLI/httpd 复用。 [模块边界](../design/frontend-backend-modules.md) · [Runtime](../runtime-architecture.md) |
| 2026-10-17、10-21，库独立化 | 询问 llm-ui 作为独立模块的最小依赖。确认独立 Durable 核心路线并要求复核停止恢复和 Session IPC。 | llm-ui 当前有 mdxeditor 和 ui-common 两个直接内部依赖。Durable Kernel 通过 vfs-core 的端口接入持久记录。 [UI 独立模块](../design/llm-ui-independent-module.md) · [内核契约](../../libraries/durable-kernel/docs/api.md) |
| 2026-10-23，原生工具的 microVM 加固 | 提出独立 Rust Firecracker 服务加固原生执行环境。 | Firecracker 服务提供预设资源与独立 VM 生命周期，Cells 可作为 Guest 内的工作负载。 [Cells 与隔离](10-cells-node.md) |
| 2026-10-24，指令队列 | 提出本地与远程共用可编辑队列，并追问远端提交待确认后的核对路径。 | 统一界面语义。执行端各自持有本地或原生队列责任，恢复复用原身份。 [队列设计](../design/session-instruction-queue.md) |
| 2026-11-01、11-27，Kanban 与 Dream 边界 | 要求 Kanban 保持独立、应用薄适配。要求 Dream 跟随项目及 Harness，并定义避免反复扫描的条件。 | 模块各自拥有协调/扫描机制，NestOS 组合授权、来源、观察和运行绑定。 [Kanban 复盘](12-kanban-design.md) · [Dream 宿主](../design/dream-host.md) |
| 2026-11-30，项目 Room | 提出在项目里加入多个模型连接和 Harness 成员、明确角色提示与发言约束。 | 项目房间提供成员、主持、共享黑板和持久发言，后来成为多阶段编排的执行单元。 [蜂群与编排](11-swarms-and-orchestration.md) |
| 2026-12-02，通信迁移 | 要求提高不稳定网络、多客户端和手机首屏下的表现，讨论用 AppBus/SSE 迁移旧绑定。 | `6ef819ee` 接入 AppBus，`d7f11052` 聚合读并清理已迁移绑定。会话等现行视图能力仍保留 View RPC。 [现行 HTTP 协议](../http-app.md#协议) |
| 2026-12-07，总管多蜂群与 Gate 0 | 用户提出阶段黑板、成员确认和有界上下文，关注用单机轻量部署替代引入 S3。明确批准以 SQLite WAL 和本地 CAS 目录进入 P0。 | `192d2d98` 留下线性方案。`4a78d44b` 实施 v4 的持久编排。 [M0 放行与事务边界](../design/multi-swarm-m0-review.md) |
| 2026-12-08，单房间与编排合一 | 讨论共享底层和渐进披露，单节点可先开聊，再封板追加。阶段之间只交付固定材料和黑板。 | `7eec98e4` 统一可装配工作流仓库的宿主入口，保留旧链接和旧房间的兼容。 [统一房间与编排](../design/swarm-discussion-lifecycle.md) |

按日期和议题可以使用本地 `codex resume` 查找已保存会话。这组材料保留与技术判断相关的转述及仓库入口，分享时可直接使用文档。 [Codex CLI 官方说明](https://learn.chatgpt.com/docs/codex/cli)

## 设计取舍速查

| 面试爱问的决策 | 采用的方案与代价 | 比较时看什么 |
| --- | --- | --- |
| 执行引擎为何独立 | Kernel 只理解持久 Program、Effect、资源和等待。上层要写适配与可靠性契约，可用同一机制承接不同用例 | 如果直接在聊天循环里执行，主进程在外部完成与保存结果之间退出时，如何描述和恢复原操作？ [执行证据](../design/durable-harness-evidence.md) |
| VFS 与 SQLite 如何共存 | VFS 保持跨宿主坐标和能力。SQLite 侧车提供结构化记录、事务和索引，需要维护文件和记录的提交边界 | 纯 JSON 文件、通用事务记录和数据库专用布局各自承诺什么？ [VFS](../design/VFS-design.md) |
| 为何增加结构化索引 | 按热查询定义复合索引和列投影，原始值兼容，付出物化和写放大成本 | 对照底层扫描、字节、排序与分页语义。 [查询设计](../design/vfs-structured-records.md) |
| 为何聚合首屏读取 | 按用户意图合并目标读取，建立观察水位。服务端维护多个视图的选择器和授权 | 粗粒度 API 也可能过度读取。用首屏真实需求、HTTP 和逻辑调用双计数判断。 [读取原则](../agent-workflows.md#启动接口与数据访问原则) |
| 为何按恢复责任建索引 | 在接纳事务登记待处理责任，重启只定位未结算根。需处理旧记录兼容、异常索引和清理 | 扫历史读全量、只读冷扫和事务待办索引的成本及失败模式不同。 [恢复性能](../design/performance-regression.md#按恢复责任定位取消历史扫描) |
| 多蜂群为何用事务库加本地 CAS | SQLite 负责引用与状态，目录保存不可变正文，适合单机轻量部署。跨主机要验证存储和故障契约 | 拿两个恢复窗口说明条件写与对象发布怎样衔接，以及怎样做一致备份。 [存储评审](../design/multi-swarm-m0-review.md#单机存储与扩展边界) |
| 为什么拆独立包但继续放在工作区 | 日常使用源码联调。HTTP 构建消费不可变制品。独立 npm 发布仍保留 | 排查本地源码正确、运行版本仍旧时，要核对 gitlink、制品与实际健康版本。 [库和快照](../design/npm-library-consumption.md) |

表内比较用于面试复盘。涉及动机的说法以有明确会话或设计记录的条目为准，其余可以表述为对当前实现的技术解释。项目历史含源码导入快照和独立仓库，一些早期权衡无法从主仓提交单独追溯。可以用日期、原议题和仓库落点相互印证。
