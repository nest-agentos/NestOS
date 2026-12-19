
## Workspace Structure

pnpm monorepo：前端包位于 `ui/`，后端包位于 `backend/`，共享应用契约与基础工具位于 `shared/`，宿主位于 `apps/`（`apps/web-app` = `nestos-web`）。独立库（包括 llm-ui、mdxeditor、vfs-ui、kanban 和 terminal-ui）位于 `libraries/`。ui-common 为零运行时依赖的独立 UI 基础库；通用应用编辑器契约位于 ui-common-adapter，会话及草稿契约归 llm-ui-adapter/contracts。

| 目录 | 模块 |
|---|---|
| `ui/` | app-shell、app-settings、digital-twin-ui、llm-ui-adapter、mdx-adapter、ui-common-adapter |
| `backend/` | app-core、digital-twin、superadmin、kanban-development、git-delivery、llm-context、llm-session、llm-flow、llm-tasks、kernel-adapters、tools、sanbox、sync-adapters |
| `shared/` | app-contracts、common、app-transport |
| `libraries/` | driver-llm、cells-driver、vfs-core、vfs-sync、vfsdriver-indexeddb、vfsdriver-local、vfs-ui、mdxeditor、llm-ui、llm-swarm、image-parser、durable-kernel、device-tty、kanban、kanban-ui、dream-ui、mail、ui-common、terminal-ui 等 |
| [mcp/codemcp](../mcp/codemcp/README.md) | CodeMCP Git 子模块，包含 Rust 服务、NestOS 宿主扩展、管理页和部署助手 |
| `apps/` | web-app、tauri-app、cli、http-app、demo、node-host（共享 Node 宿主适配包） |

业务/共享包、独立库、应用和共享 Node 宿主适配包按上述目录组织；另有 `tools/cells` Rust 工具子模块（包名与命令为 `cells`），寓意蜂房中的单个巢室，将信息与 Agent 集成为 NestOS 的单个智能节点。原 `packages/` 已清理，不再使用。目录和加载规则见 [前后端模块边界](design/frontend-backend-modules.md)。

### LLM 子系统分层（单向依赖）

```
llm-session ──▶ llm-flow ──▶ llm-tasks ──▶ durable-kernel ──▶ vfs-core
（会话/持久化） （DAG 编排） （LLM 任务单元）  （执行内核）

app-core ─────────▶ llm-swarm
app-contracts ────▶ llm-swarm/contracts
```

### Package 清单

| Package | Role |
|---|---|
| `@nestos/common` | 通用工具、导航接口、日志、i18n 与图标元数据；无运行时包依赖，不再转发 LLM 契约。 |
| `@nestos/workbench` | 工作台快照、窗口注册和排序。应用注入状态存储和业务操作。 |
| `@nestos/ui-common` | 零运行时依赖的通用 DOM 组件和样式，包括 `createInputSurface` 可扩展输入区、独立语音子入口 `/voice`、按钮、确认详情、折叠区、分段选择、标签条和标签编辑器。 |
| `@nestos/workbench-ui` | 工作台标签页视口、编辑器恢复、资源图标和工作流展示。通过 ui-common 兼容导出原有通用控件。 |
| `@nestos/llm-context` | 零运行时依赖的上下文领域：Profile、装配、窗口预算、Notes、原始历史、不可变请求与内容存储端口。详见 [Context API](context-api.md)。 |
| `@nestos/durable-kernel` | 持久化执行内核：`DurableTaskProgram`（init/reduce 状态机）、`EffectAdapter`、Task/Resource/Budget/Interaction 调度与恢复。 |
| `@nestos/llm-tasks` | 平台无关的 LLM Durable Program 层：`llm.agent`/`llm.chat`/`llm.plan` 状态机、依赖收集（`collectDependency`/`dependenciesReady`/`dependencyWait`）、`extractNodeOutput`、分类型输入构造器、原生 v2 上下文阶段。 |
| `@nestos/llm-flow` | DAG 编排：`DurableFlowExecutor`（route/loop/spawn/compensate/on_failure/budget）、内置插件、Flow programs、环检测（`findCycles`）、FlowDefinitionStore。 |
| `@nestos/llm-swarm` | [蜂群编排](design/llm-swarm.md)独立库。主入口提供依赖图校验、候选调度、路由、黑板投影、交付验收、归约、子计划、重大阻断策略和离线评估。`/contracts` 提供节点、调用、控制信号和输入输出契约。无运行时包依赖。 |
| `@nestos/llm-session` | 用户可见的会话语义 + 持久化：SessionManager、Round/Branch、SessionRepository（会话资产）、FlowEngine（Flow 定义存储）、RoundLog、SessionEventBus、UI projections。依赖 llm-flow。 |
| `@nestos/kernel-adapters` | Kernel 能力适配器：Effect、Exec/ApprovedEffect 程序与运行时装配；`/llm` 子入口提供 VFS 模型设备、配置、费用、Skill 和 MCP 管理。 |
| kernel-adapters `catalogs/` | LLM 设备支持目录：内置 Provider、模型能力、接口资料与价格；只经可选 `/llm/presets` 入口加载并返回独立快照，`/contracts` 提供不加载目录的纯契约。 |
| `@nestos/driver-llm` | 独立模型通信：OpenAI/Responses/Anthropic/Gemini/Codex、SSE、取消与注入式网络/日志/重试；通信消息契约归本包，源码与发布产物不依赖其他 itookit 包；独立仓库 `mushuanli/driver-llm`。 |
| `@nestos/device-tty` | 独立 Node TTY 驱动：pipe / node-pty 交互会话，拥有 /contracts；tools/contracts 兼容转发，唯一直接运行依赖 node-pty。 |
| `@nestos/terminal-ui` | 独立 DOM 终端控件，宿主注入 PTY、命令存储、文案与身份生成；依赖 xterm 及 addon-fit，不依赖 vfs-core、设置页或 HTTP 宿主。 |
| `@nestos/sanbox` | Seatbelt / Bubblewrap 策略与启动计划；根入口平台无关，`/node` 负责真实路径与启动探测，`native/` Rust crate 已接入 Tauri Session/Flow Bash，见 [系统沙箱](design/system-sandbox.md)。 |
| `@nestos/tools` | 内置工具实现（`buildTool()` 工厂）：File/Search/Shell/Task/Agent/Bash/Skill 等；拥有 Tool/TTY 公共执行契约，Skill/子代理契约和 MCP 纯协议入口也归本包；外部 Skill/Agent 经最小端口注入。 |
| `@nestos/vfs-sync` | 多端文件同步核心：规范 manifest、扫描完整性与三方计划、持久操作序列、冲突决策和恢复；零运行时依赖，I/O 由端口注入。 |
| `@nestos/vfs-core` | VFS 引擎核心：协议层 + 引擎实现 + 事件总线 + 通用 IO（IIOStream/pipe）。 |
| `@nestos/vfsdriver-indexeddb` | IndexedDB 存储后端（浏览器）；既有 SeqFile 记录存储与通用原生事务能力；同步适配、原子应用与 Web Locks 由 sync-adapters 提供。 |
| `@nestos/cells-driver` | 统一 cells 连接/凭据接入：文件、远程进程、HTTP 同步与 MCP harness 控制；独立于应用策略与 UI。 |
| `@nestos/vfsdriver-local` | SQLite + 本地 FS 后端（Node/Electron）。 |
| `@nestos/llm-ui` | 独立 Chat、Flow 与设置 UI；仅依赖 ui-common，正文由宿主注入渲染端口，Flow 与设置分别通过 /flow、/settings 可选子入口提供。 |
| `@nestos/image-parser` | 独立图片缩放、裁剪与 Scanic 透视校正；/ui 多图编辑面板，/vfs 可选授权读取。 |
| `@nestos/llm-ui-adapter` | NestOS 的 Session/Task/Flow/VFS 接线与原产品编辑器兼容入口。 |
| `@nestos/vfs-ui` | 独立文件/资源浏览 UI：目录导航、通用目录内容页（排序、多选、创建时间列）、标签、内容大纲；依赖 vfs-core 和零依赖 UI 基础库 ui-common，通过公开接口注入数据源、动作、展示和持久化。 |
| `@nestos/mdxeditor` | 独立 CodeMirror 6 编辑器（[独立仓库](https://github.com/nest-agentos/mdxeditor)，源码工作区接入），复用 ui-common 内容框架。宿主通过公共附件、存储、导航和保存接口注入能力。 |
| `@nestos/ocr` | [图文识别](../libraries/ocr/README.md)提供结构化版面、印刷体与手写分类、裁图和校对。app-core 使用现有 OCR 模型，app-shell 为 Markdown 图片和聊天附件注入校对能力。 |
| `@nestos/mdx-adapter` | NestOS 编辑器适配：VFS/namespace/Session 校验、文件格式、插件元数据、笔记挖空复习状态的共享 seqfile（路径作用域、评分时按卡写入）、附件管理 UI、文件聊天引用及会话打印。 |
| `@nestos/ui-common-adapter` | 通用编辑器宿主契约、应用设置基类与保存/恢复基础设施；导航、弹窗和浏览器工具由独立 ui-common 提供。 |
| `@nestos/app-settings` | 设置 UI 与导航投影、看板和梦境的模型默认值表单、看板设置编辑器。技能文件系统、持久化、标签和维护用例归 app-core，Web 快照归宿主。 |
| `@nestos/kanban` | 独立协调库，仅依赖 vfs-core：责任、计划 DAG、产物引用、派发意图、验收、SeqFile 原子事件与回执、条件事务存储、来源扫描、执行恢复；DOM 界面独立为 kanban-ui；Session/Flow/Kernel/notify 接入归 app-core，呈现和导航接线归 app-shell。 |
| `@nestos/kanban-ui` | 独立 DOM 看板界面，仅消费 kanban/contracts、ui-common 和 mdxeditor（只读 Markdown 渲染）；宿主注入本地/远程客户端、文案、图标、窗口与导航。 |
| `@nestos/entertainment-ui` | 娱乐工作区配置和导航呈现，由宿主注入文案、图标并接入标准 VFS 工作台。 |
| `@nestos/cchess` | 独立中国象棋插件，提供规则、Worker 引擎、棋盘和推演，AI 参谋通过宿主模型端口工作。 |
| `@nestos/app-contracts` | 共享应用 DTO、事件、设置端口、身份与纯变换；不加载后端执行或 UI 实现。 |
| `@nestos/app-transport` | 平台中立的 HTTP/SSE 与能力 RPC，应用描述/selector 注入机制，不加载 Node 或 UI。 |
| `@nestos/kanban-development` | 软件开发操作插件：构建、部署、批量验证与修复、合并分析、合并及清理；向 Kanban 注册插件，接收已授权的 Session/Git/部署端口，不依赖 app-core 或 Kernel。 |
| `@nestos/git-delivery` | Git 交付领域：工作树、源与批次快照、提交来源、合并与 gitlink 核验、归档及清理回执；仅消费进程/日志/VFS 端口，不依赖 app-core 或执行运行时。 |
| `@nestos/superadmin` | 总管内部插件契约与注册、活动时间窗口、基于授权 VFS 的笔记活动投影；由应用宿主接入资源与权限。 |
| `@nestos/dream` | 位于 `libraries/dream` 的独立库。主入口提供零运行时依赖的有界扫描、授权复验和证据校验；`/vfs` 依赖 vfs-core 的 SeqFile 事务，原子保存证据、游标和回执。项目来源、配置、调度和看板接入由 app-core 装配，项目工作台提供「梦境」入口。 |
| `@nestos/dream-ui` | 位于 `libraries/dream-ui` 的独立 DOM 界面，包含梦境配置、运行历史、发现与记忆处理。app-shell 注入服务、文案、导航和操作 ID。 |
| `@nestos/vmmmanager` | 位于 [libraries/vmmmanager](../libraries/vmmmanager/README.md) 的独立 Node 库，封装受管 VMM 的宿主控制与登录准备，账号和项目授权由 NestOS 注入。 |
| `@nestos/usermanagement-ui` | 位于 `libraries/usermanagement-ui` 的独立 DOM 多用户管理界面，将账号与证书、模块与工具权限、模型权限与额度、个人模型连接、Cells 权限与认证日志整合为统一工作台；零内部包依赖，由 app-settings 注入服务、文案、日志与 ID 生成器。 |
| `@nestos/digital-twin` | 数字分身领域服务、来源发现、扫描与执行核对、知识和 SeqFile 存储。由 app-core 绑定授权空间、模型、邮件和文件端口。 |
| `@nestos/digital-twin-ui` | 数字分身工作台、来源对话框、扫描器表单与样式。由 app-shell 注入快捷项、工具箱和导航能力。 |
| `@nestos/app-core` | 无 UI 应用核心：NestOS profile、RunDefinition、共享 Session 文件/目录服务，以及统一装配 `createApplicationRuntime`（VFS/LLM/Session/Flow）与 headless `createKernelRuntime`（durable-kernel + kernel-adapters + Flow programs）。Web/Tauri/CLI 共用。 |
| `@nestos/app-shell` | Web/Tauri UI shell：`initApp()`（宿主注入 services/localBackend，不创建 Runtime）、workspace 策略、路由、Workbench/编辑器装配；通过 shared/app-contracts 的独立服务接口与宿主注入端口调用后端。 |

### App 清单

| App | Role |
|---|---|
| `nestos-web`（`apps/web-app`） | 主浏览器 SPA（IndexedDB 后端、workspace 配置、入口）。 |
| `@nestos/cli`（`apps/cli`） | 命令行表示层：应用命令默认本地直调，显式 --connect 调 httpd；保留 YAML 离线执行入口。 |
| `tauri-app`（`apps/tauri-app`） | Tauri 桌面壳。 |
| `@nestos/http-app`（`apps/http-app`） | HTTP/SSE 薄入口：委托 node-host，client 只加载前端。 |
| `@nestos/node-host`（`apps/node-host`） | CLI/httpd 共用的 Node Runtime、SQLite、私密授权、锁、日志、mTLS 客户端和 HTTPS 服务。 |
| `@nestos/demo`（`apps/demo`） | 历史演示宿主，部分脚本使用已弃用 API。 |

### 独立 npm 库与同步接入

独立库均位于 `libraries/`，参与 pnpm workspace；既有库以 Git 子模块固定提交，包括 [durable-kernel](https://github.com/nest-agentos/durable-kernel)、[llm-ui](https://github.com/nest-agentos/llm-ui) 与 [device-tty](https://github.com/nest-agentos/device-tty)。[kanban](https://github.com/nest-agentos/kanban)、[kanban-ui](https://github.com/nest-agentos/kanban-ui) 与 [mail](https://github.com/nest-agentos/mail) 也已拥有独立仓库并以子模块接入；仓库上传不代表 npm 发布完成。libraries 下的目录就是唯一开发工作树；子模块先向各自远端提交，再由主仓库记录子模块提交；npm 发布独立进行。日常开发通过源码 exports 联调；`pnpm lib:build [库名]` 增量准备本地 tarball 快照，供 `pnpm httpd:build` 在隔离目录消费。`pnpm libraries:use <ID>` 可显式将整个工作区切到制品验收模式，`pnpm libraries:source` 恢复源码。各库保留独立 npm 发布能力，`pnpm build:registry` 在隔离目录构建固定 npm 版本。原 HTTP 驱动并入 cells-driver，文件与进程实现位于其 src/files。目录、安装和发布流程见 [独立库接入](design/npm-library-consumption.md)。

VFS 驱动的内部运行依赖仅为 vfs-core；vfs-ui 另复用 ui-common 的通用 UI 与时间展示工具；本地驱动另依赖 better-sqlite3。vfs-sync、driver-llm 没有运行时包依赖。`backend/sync-adapters` 负责宿主同步接入，调用 vfs-sync 与驱动公共端口；同步范围和项目绑定由应用决定。

VFS `IPlugin` 可以提供变更提示，但不能替代跨窗口扫描、恢复日志与条件提交。core 不内置同步业务。

协作看板核心位于独立库 `@nestos/kanban`，仅依赖 vfs-core；应用端口直接引用库自包含的 KanbanClient，`@nestos/app-core/kanban` 显式装配 Session 观察端口、操作插件、远程存储、调度与 notify，身份授权由宿主注入。项目/系统看板及相关 Session 登记独立于聊天 Session 生命周期，运行时装配用户个人看板，Web/桌面通过共享看板工作区和 RPC 访问，AI 协作默认关闭，按看板显式绑定并启用后才自动分析依赖与派发。见[Kanban 协调模块](design/kanban-coordination.md)。

邮件归档核心位于独立库 `@nestos/mail`：公开 contracts、VFS SeqFile 摘要/搜索索引与可选 ui 入口。app-core 只绑定用户授权的邮件空间、索引路径及共享租约，app-shell 只注入 MDXEditor、文案、图标和路由；RPC 通过 MailClient 返回每页 20 个主题摘要，正文按需读取。详见 [邮件模块](../libraries/mail/README.md)。

主题已读状态由 mail 库在同一 SeqFile 的独立 `read/` 元数据项持久化；MailClient.confirmThreadRead 是显式 RPC 写命令。阅读器仅在当前代次正文成功挂载后确认成员/版本快照，侧栏保留选中态并更新已读文字和字重；新邮件使快照不匹配，恢复未读。确认与索引更新通过事务修订检查隔离，过期确认不能覆盖新快照；查询仅补读当前页状态元数据，不重读原始正文。旧归档缺少状态时默认未读，状态保存失败显示具体安全错误码。

数字分身前后端通过 `@nestos/app-contracts/services` 的服务契约连接。kernel-adapters 仅注入通用发送前钩子，vfsdrivers 的 IndexedDB/SQLite schema 不加入分身表或业务字段；固定槽分页与版本链由 SeqTwinStore 管理。见[数字分身实施边界](design/digital-twin.md#实现与边界)。

`tools/image-tools` 是参与 pnpm 工作区的通用外部 Tool 包；核心工厂与 Node 引擎位于该包，Canvas 装配在 Web 宿主，Tauri 复用公开宿主入口。Rust `tools/anki-cli` 与 Node `tools/googlecli` 均为独立 Git 子模块，未加入 pnpm 包工作区；各自的提交先推送到外部仓库，再由主仓库记录子模块提交。

`tools/fc-hp` 是 NestOS 使用的 Firecracker 源码子模块，提供 virtio-fs 目录直通与 Rust 测试工具；`tools/fc-server` 默认从相邻 `../fc-hp` 构建该分支。

[MCP 资源入口](design/resource-mcp.md)由 `apps/node-host/src/http/mcp-endpoint.ts` 认证并选择当前用户运行时。`backend/app-core/src/resource-gateway/` 组合逻辑资源、受限集合、批次和确认回执。[本地 stdio 代理](../tools/mcp-stdio/README.md)只转发到固定 HTTPS 入口。

[tools/mail-tools](../tools/mail-tools/README.md) 是独立 Git 子模块和 pnpm 工作区包。可移植入口提供邮件集合、并发读取、Gmail 请求和回执核对。Node 扩展注册连接与验证工具。app-core 在总管会话中装配用户授权、Session 状态、预算和确认端口。
