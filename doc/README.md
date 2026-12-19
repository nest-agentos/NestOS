# 项目文档导航

当前代码、公开契约和对应版本的验证结果共同决定已实现范围。设计文档中的目标、历史测试数字和临时日志不能替代当前验收。

## 架构与开发

| 文档 | 内容 |
| --- | --- |
| [包结构](pkgstructure.md) | 工作区、独立库与职责分层 |
| [开发与验收规则](agent-workflows.md) | 按任务查阅启动、接口、日志、身份、部署和性能验收约束 |
| [系统架构](architecture.md) / [运行时装配](runtime-architecture.md) | 服务所有权、宿主装配与生命周期 |
| [面试设计复盘](review/README.md) | 架构、技术决策与会话证据、开发验收、面试讲稿和追问 |
| [前后端模块边界](design/frontend-backend-modules.md) / [策略与机制](design/application-policy-boundaries.md) | 目录、依赖与公共契约 |
| [接口契约](interface-contracts.md) / [集成链](integration-chains.md) / [事件流](event-flows.md) | 跨模块调用和事件消费 |
| [开发模式](dev-patterns.md) / [文件索引](file-index.md) | 常用扩展方式与源码入口 |
| [独立 npm 库](design/npm-library-consumption.md) | 源码工作区、构建与发布 |

## API 与运行

| 文档 | 内容 |
| --- | --- |
| [Kernel](kernel-api.md) / [Context](context-api.md) | 执行内核与上下文 |
| [独立 durable-kernel API](../libraries/durable-kernel/docs/api.md) / [事件契约](../libraries/durable-kernel/docs/events.md) / [Harness 验证](../libraries/durable-kernel/docs/harness-scenarios.md) | 随 npm 制品提供的接口、停止恢复、补读与验证边界 |
| [Tasks](llm-tasks-api.md) / [Flow](llm-flow-api.md) / [Session](llm-session-api.md) | 持久程序、编排与会话 |
| [RunDefinition](run-definition.md) / [联网搜索](web-search.md) | 调用输入与搜索策略 |
| [HTTP 宿主](http-app.md) / [CLI HTTP 模式](http-mode.md) | 共用界面、AppBus、View RPC 与远程 CLI |
| [WebDAV 文件连接](webdav.md) | 独立文件协议、显式挂载、版本条件和冲突恢复 |
| [Profile 与数据根](nestos-profile.md) / [最小系统](minimal-system.md) | 配置、部署和运行步骤 |
| [Firecracker 隔离服务](../tools/fc-server/README.md) | Rust microVM API、Debian 13、virtio-fs 目录直通、持久卷与 vsock |

## 领域设计与验证

| 主题 | 入口 |
| --- | --- |
| 文件与挂载 | [VFS](design/VFS-design.md)、[Session 挂载](design/vfs-session-mount-access.md)、[HTTP 文件系统](design/vfs-http-driver.md)、[SeqFile 结构化查询与 ioctl](design/vfs-structured-records.md) |
| MCP 资源访问 | [当前接口与回执](design/resource-mcp.md)、[NestOS 与 Cells 完整设计](design/cells-resource-mcp.md)、[实施任务与验收计划](design/cells-resource-mcp-tasks.md) |
| 多用户管理 | [用户隔离、模块权限、模型额度和远端主体映射](design/multi-user-management.md) |
| 会话归档 | [账号 YAML 快照、恢复与到期清理](design/account-session-archive.md) |
| 项目与会话授权 | [项目默认、会话覆盖和工具调用询问（独立 RFC）](design/session-authorization-policy.md) |
| 工作台总管 | [httpd 资源管理、会话工具与定时执行（设计提案）](design/workbench-superadmin.md) |
| 会话与看板交接 | [会话、蜂群与 Kanban 的项目事件流及合并评估](design/session-swarm-kanban-event-flows.md)、[黑板提案、蜂群派发与验收指南](design/session-swarm-kanban.md)、[Kanban 列表查询读取瘦身与排序缓存设计](design/kanban-seqfile.md) |
| 助手入口 | [事件数、前三项待处理与个人快捷访问](design/assistant-menu.md) |
| 导航与编辑器 | [项目导航](design/project-session-navigation.md)、[工具箱](design/toolbox-navigation.md)、[浏览器边界](design/vfs-ui-boundary-review.md)、[编辑器生命周期](design/ui-lifecycle-refactoring.md) |
| LLM 能力 | [Tool / Skill / MCP](design/tool-skill-mcp-capabilities.md)、[Skill](design/skill-design.md)、[Context GC](design/context-gc.md) |
| 宿主扩展 | [通用宿主扩展](design/host-extensions.md) |
| CodeMCP | [NestOS 接入设计](design/nestos-codemcp.md)、[实施任务](design/nestos-codemcp-tasks.md)、[部署](design/nestos-codemcp-deploy.md)、[NestOS 项目 MCP 化](design/codemcp-project-tasks.md) |
| 项目协作房间 | [蜂群运行与渐进式界面](design/swarm-discussion-lifecycle.md)、[Room 成员、发言、预算和共享黑板](design/project-rooms.md) |
| 蜂群编排独立库 | [v5 设计方案](design/llm-swarm.md)、[任务与验收](design/llm-swarm-tasks.md) |
| 多蜂群编排 | [现行总管会话与蜂群编排](design/room-chain-design.md)、[v4 设计](design/multi-swarm-design.md)、[实施任务](design/multi-swarm-task.md)、[M0 契约评审](design/multi-swarm-m0-review.md) |
| 聊天界面与文档内对话 | [聊天界面模块](design/llm-ui-independent-module.md)、[Markdown 聊天入口](ai-chat.md)、[文档锚点与会话关系](design/document-ai-chat.md) |
| 子会话与函数调用视图 | [Session/Invocation 归属、最小输入输出视图、会话详情分期与 C4](design/session-invocation-ui.md) |
| Agent Session Connection 统一模型 | [执行抽象、Flow 实现、llm-ui 接口、存储与 C4 事件流评审稿](design/agent-session-connection-review.md) |
| 调用配套协议 | [上下文绑定](design/execution-context-binding.md)、[输入解析与文件传输](design/invocation-input-resolution.md)、[Invocation 展示](design/invocation-presentation.md)、[控制与状态矩阵](design/invocation-control-state.md) |
| 图片处理与聊天接入 | [image-parser、Scanic、裁剪及默认 1024 resize](design/chat-image-editing.md) |
| 非 ML 纸边检测验收 | [风险、68例回归与正式接入门槛](design/image-parser-detector-validation.md) |
| 远程项目与同步 | [Agent 服务](design/agent-server.md)、[项目模型](design/cells-project-model.md)、[客户端同步](design/project-sync.md)、[服务端同步](design/cells-sync.md) |
| VMM 受控出网 | [AgentCore Gateway 部署与验收](design/agentcore-gateway.md) |
| RAPTOR 用例与远程编排 | [现有 Flow、Composite、Claude Code、执行连接与沙箱边界](design/raptor-harness-integration.md)、[可执行 Flow 示例](../apps/cli/examples/raptor/README.md)、[远程 Harness 执行连接](design/remote-harness-connections.md) |
| Harness 通用原语 | [取自 RAPTOR 的可移植原语、现状实现位置、缺口与闭环方式](design/harness-borrowables.md) |
| Anki 工作流 | [三连接 Flow、Rust 工具、YAML 清单与打包](design/anki-flow.md) |
| 数字分身 | [当前规则驱动设计与支持边界](design/digital-twin.md) |
| Durable 契约 | [主协议](design/durable-harness-protocol.md)、[目标与证据映射](design/durable-harness-evidence.md)、[接口与事件审查](design/durable-kernel-interface-review.md) |
| Session 指令队列 | [前后端 C4、编辑规则与恢复边界](design/session-instruction-queue.md) |
| 默认模型与服务 | [用途默认、前后端 C4、迁移和执行快照](design/model-purpose-defaults.md) |
| 性能诊断 | [回归与验收](design/performance-regression.md)、[启动与导航](design/startup-diagnostics.md)、[会话打开](design/llm-ui-session-performance.md)、[VFS 读取](design/vfs-read-performance-review.md) |
| 待办与历史验收 | [目标与待办](todo.md)、[最小系统历史验收](minimal-system-acceptance.md) |
| Flow 文件输入与图片 | [文件引用与输入标准](design/resource-references.md)、[图片处理与资产引用](design/flow-image-processing.md) |
| 扩展与迁移 | [外部功能扩展](design/function-extensions.md)、[NestOS 命名与迁移](nestos-rename.md) |

包级历史实现说明（按需阅读）：[app-core](packages/app-core-notes.md)、[llm-session](packages/llm-session-notes.md)、[app-shell](packages/app-shell-notes.md)、[llm-ui-adapter](packages/llm-ui-adapter-notes.md)、[kernel-adapters](packages/kernel-adapters-notes.md)、[llm-flow](packages/llm-flow-notes.md)、[tools](packages/tools-notes.md)、[node-host](packages/node-host-notes.md)、[http-app](packages/http-app-notes.md)、[app-transport](packages/app-transport-notes.md)。

其他专题保留在 [design/](design/)，分别标明实现、设计目标与验证边界。[feat/](feat/README.md) 只保留当前协议仍引用的历史背景。

## 维护约定

- 同一功能保留一个当前设计入口，调用方链接到该入口。
- 已废弃方案、旧包文档副本和逐轮状态快照从工作树删除，历史内容通过 Git 查阅。
- 保留尚未完成的契约、支持限制和可复现验收依据；删除文档不改变交付状态。
- 更新文档后运行 `pnpm docs:check`；历史归档的文件链接也应保持可解析。
[Debian 发布包](deb-releases.md)记录 HTTP、Cells 和 VMM 制品的打包、导入及激活流程。
