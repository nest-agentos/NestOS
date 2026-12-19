# 前后端目录与模块边界

本规范区分模块加载、应用能力和部署位置。前端负责展示、交互、草稿和视图缓存；后端负责持久数据、业务用例、授权、执行和恢复；宿主选择平台与传输并装配双方。

## 首屏 UI 依赖方向

| 层级 | 包与入口 | 允许的方向 |
|---|---|---|
| L0 基础层 | shared/app-contracts、shared/app-transport、libraries/appbus、libraries/vfs-core 的非 serialization 入口、libraries/ui-common、ui/ui-common-adapter | 不导入 L1 或 L2，通用组件通过端口接收宿主能力 |
| L1 领域 UI | libraries/vfs-ui、libraries/llm-ui、libraries/mdxeditor | 内部包只依赖 L0，各领域 UI 之间通过宿主组合 |
| L2 应用壳 | ui/app-shell/src/workbench、navigation 和宿主接线 | 使用 L0 和 L1 的公开入口，负责页面选择、按需加载和生命周期 |

层级描述源码依赖。构建保留各入口的加载时机，避免将全部基础功能合入一个首屏脚本。导航使用 ui-common/navigation、ui-common-adapter/presentation 和 vfs-ui/events。聊天编辑器使用 ui-common-adapter/editor。设置表单、文件清单编解码、YAML 和 front matter 在使用对应功能时才加载。学习视图及同步元数据读写从 mdxeditor/study 获取。

`pnpm architecture:check` 检查源码依赖。HTTP 构建还会遍历入口、开始页、工作台侧栏、草稿及原生会话的静态产物依赖，按实际保留的模块检查可选代码，防止打包合并引入首屏加载。

## 目录归属

所有业务 UI 工作区统一放在 ui/，后端业务工作区统一放在 backend/，app-contracts/common/app-transport 放在 shared/；apps/ 只承担宿主接线。原 packages/ 已清理，不再使用。独立 UI 库 vfs-ui、mdxeditor、llm-ui 位于 libraries/，支持源码工作区与 npm 制品；已有子模块身份不变，但加载边界按前端检查。

| 归属 | 目录 | 入口规则 |
|---|---|---|
| 前端 | ui/app-shell、app-settings、digital-twin-ui、llm-ui-adapter、mdx-adapter、ui-common-adapter 的 src | 不导入后端实现，不创建执行 Runtime |
| 前端独立库 | libraries/vfs-ui、libraries/mdxeditor、libraries/llm-ui、libraries/ui-common | 保留通用展示、编辑和注入端口 |
| 后端应用 | backend/app-core/src/host、configuration、settings、projects、session、runtime 等 | 不加载 UI、CSS 或 DOM 组件 |
| 独立持久执行内核 | libraries/durable-kernel | 仅依赖 vfs-core，运行与纯契约入口分开 |
| 后端领域与能力 | backend/ 下的 digital-twin、kanban-development、git-delivery、llm-context、llm-session、llm-flow、llm-tasks、kernel-adapters、tools、sanbox、sync-adapters | 领域契约与实现入口分开 |
| 后端独立库 | device-tty、driver-llm、cells-driver、vfs-sync、vfsdriver-* 的实现 | 存储、网络和执行能力由宿主选择 |
| 共享应用契约 | shared/app-contracts/src | 应用 DTO、事件、设置端口、身份与纯变换；无执行或存储实现 |
| 所属领域契约 | 各包公开 contracts 入口及目录 | 类型、命令标识与纯校验；不转发执行类的运行时值 |
| 共享文件机制 | libraries/vfs-core | 文件接口和通用机制；展示文件源可使用 MemoryBackend，不装配应用执行 Runtime |
| 宿主装配 | apps/* 的 main 与平台装配代码 | 本地宿主可同时装配双方，前端模块本身不能反向创建后端 |
| 外部工具浏览器装配 | tools/image-tools/src/browser.ts | 独立 /browser 入口供 Web/Tauri 宿主共用；不作为后端根入口扫描，Node 入口仍禁止传递加载 DOM 实现 |
| 共享传输 | shared/app-transport | 无 DOM/Node 的 HTTP/SSE、RPC、应用描述与 selector；不执行后端业务 |
| Node 宿主 | apps/node-host | Node 存储、私密授权、锁、日志与 HTTPS；不导入 UI |
| HTTP 入口 | apps/http-app/src/client 与 src/server | client 挂载完整 UI；server 委托 node-host，不复制业务 |
| Web 存储适配 | apps/web-app/src/storage | 浏览器内的后端存储能力，不属于设置 UI |

“后端”是职责归属。Web 本地模式的执行与 IndexedDB 适配可以运行在浏览器内；Tauri 本地模式可通过直接 API。HTTP 浏览器只加载前端。当前未把 Web 的本地后端移到 Worker，也未把 Tauri 的整个执行内核移到 Rust 进程。

Kanban 是混合入口独立库：ui/ 属于前端，contracts/ 与 utils/ 属于共享，其余实现属于后端。安装制品中的匿名 chunk 按随包 sourcemap 的原始源码路径判定；全部来自共享目录才视为共享。缺失、损坏或越出包源码目录的映射按后端处理；混合前后端的 chunk 在双方构建中均拒绝。不能按 hash 文件名放行。前端公开入口构建在制品模式下读取已安装的 kanban/ui，HTTP release 构建验证真实快照依赖图。

## app-shell 与 app-core

应用协调层负责选择端口、传递当前授权、关联跨模块结果和释放资源。领域模块经公开入口接入，UI 只消费共享服务契约。以下工作区均随应用源码构建。

| 功能 | 规则和呈现归属 | 协调层保留 |
| --- | --- | --- |
| 数字分身 | [领域服务](../../backend/digital-twin/src/index.ts) 与[工作台](../../ui/digital-twin-ui/src/index.ts) | app-core 绑定授权空间、采集文件与邮件，app-shell 绑定窗口和工具箱 |
| 软件交付批量验证 | [开发插件](../../backend/kanban-development/src/software-batch-verification.ts) 和 Git 交付端口 | app-core 读取授权项目、部署、会话与通知端口 |
| 看板与梦境模型默认值 | [设置模块](../../ui/app-settings/src/factories/harness-sections.ts) | app-shell 传递服务，设置模块按页签延迟创建表单 |
| 工作台列表和窗口 | [vfs-ui](vfs-ui-boundary-review.md) 拥有行结构、勾选控件与范围计算，workbench 和 workbench-ui 提供窗口状态及控件 | app-shell 传递条目数据、可选范围与业务动作 |

分身的两端直接消费应用服务契约，后端还依赖执行栈，因此使用随 NestOS 构建的私有工作区。可跨项目使用的列表机制在现有 vfs-ui 维护。新增功能按职责选择入口，跨模块装配保留在协调层，避免在这里再建仅转发导出的文件。

2026-12-12 看板设置实测使用 Chrome 156.0.8078.47 和 v5.3 的 `c56f64e4` 工作树。两块看板、三个执行器字段，真实领域服务和 SeqFile 存储，进程内调用，无后台作业。冷开看板 101.4 ms，热开菜单设置 39.8 ms，保存 14 ms，热开侧栏设置 9.3 ms，每步 2 次逻辑调用、0 次 HTTP。验收命令为 `pnpm test:kanban-settings-browser`。

app-shell 接收 `ApplicationClient` 的 `services: ApplicationServices` 与 `backend: ApplicationBackend`。前端接口显式声明，不从 Runtime 或后端构造接口派生；UI 不传 repository、kernel、LLM service 或服务工厂。`AppHandle.services` 不提供 Runtime 的 dispose、openConversation、RunCatalog；宿主拥有运行时生命周期。

```ts
import { createApplicationRuntime } from '@nestos/app-core';
import { openApplicationView } from '@nestos/app-core/host';
import { initApp } from '@nestos/app-shell';

const runtime = await createApplicationRuntime(runtimeOptions);
const client = await openApplicationView(runtime);
const app = await initApp({ ...client, workspaces, ui });
app.onDestroy(() => client.close(), 'sources');
await app.destroy();
await runtime.dispose();
```

[应用门面](../../backend/app-core/src/host/application-client.ts) 在后端绑定构造依赖；本地与 HTTP 均使用同一门面。LocalApplicationServices 仅供宿主接线，UI 禁止引用。前端共享契约见 [application-client](../../shared/app-contracts/src/ports/application-client.ts)，本地构造接口见 [local](../../shared/app-contracts/src/ports/local.ts)。

`workbenchView` 返回侧栏文件视图、生命周期、检索、导航/当前项目、可选聊天控制和首目录数据；`openSessionView` 准备元信息与文件租约，activate 在旧编辑器保存后绑定并装配消息/设置；`readUiDocuments/writeUiDocuments` 只存储不透明 UI 文档；`toolboxView` 在后端完成工具箱装配并统一释放资源；`taskDetails/taskEvents` 返回任务状态、摘要与分页关键事件，UI 不把刚读到的任务和事件传回后端加工。界面布局、导航和交互仍归 app-shell。

文件、目录与原生会话通过 `ApplicationBackend.openWorkbench` 在 app-core/host 组合为 `ResourceWorkbenchView`；旧 `openConversationWorkbench` 委托同一实现。文件首次打开不准备聊天控制，后续进入会话时经 `prepareChat` 按需准备；导航独立读取，组件订阅由同一受管观察源在本地分发；app-shell 仅适配到现有 UI 端口并管理呈现事务。类型归 app-contracts，能力编码与本地事件分发归 app-transport，具体 harness 及看板策略继续各自独立。授权和执行命令不属于导航读取，不能由打开、订阅或缺口核对自动提交。

`ProjectService.navigation` 返回准备好的项目列表、目标归属、会话路径、离线项目、删除待办与不透明分组加载路径；前端不读取全量 Session 清单来判断当前归属，不按内部目录名补载分组。`navigationTransparent` 只表达应用投影的透明容器，通用 vfs-ui 不解释该业务标记。`invalidateNavigation` 是异步失效屏障，列表读取必须等待其确认。`sessionTasks` 在后端完成任务分页与字段裁剪，任务详情和事件分页由独立的 SessionTaskView 展示。

`createSessionDraft` 统一解析来源项目并创建带初始输入的会话；身份与初始输入通过 SessionRepository 同一事务提交。引用文本的排版、页面跳转和未提交输入仍属于前端。ViewRefresh 只协调可见页面刷新，不保存业务真相、不取消后端执行。

宿主会话上下文采用引用计数观察租约；SessionOpenView 持有至释放文件视图。无引用上下文默认闲置 5 分钟或超过 32 个闲置缓存时才进入回收检查，且必须核对任务已结束、无待确认控制和外部副作用。关闭浏览器视图只释放引用，不能取消任务。LocalApplicationServices.acquireConversation 不作为客户端能力暴露。

ConversationViews 将浏览器绑定寿命与执行收尾分开：浏览器关闭立即解绑；尚有运行或排队任务时由 Runtime 继续持有原会话系统和草稿投影监听，终态后排空恢复操作并销毁。Runtime 退出负责统一释放剩余视图，然后关闭 Kernel 与存储。

跨边界操作采用异步接口；同步 selector 只读取已加载快照。收藏身份、项目来源/访问与导航、工具授权默认值、远端会话关联和 Harness 展示状态使用 shared 中的纯规则。后端仍执行实际授权校验，前端 selector 不授予访问权限。

```mermaid
C4Component
    title 已实现的应用与传输边界
    Container_Boundary(frontend, "前端") {
        Component(ui, "App Shell 与功能 UI", "ui/*", "展示、交互、视图消费")
        Component(client, "ApplicationClient", "shared/app-contracts", "异步应用操作与快照能力")
    }
    Container_Boundary(host, "宿主与后端") {
        Component(local, "本地调用", "Web / Tauri / CLI", "直接注入应用门面")
        Component(http, "HTTP 双端适配", "HTTP / SSE", "编码、批次、通知、文件字节")
        Component(view, "应用门面", "app-core/host", "绑定构造依赖、聚合查询、资源作用域")
        Component(domain, "业务用例与领域", "app-core / domain", "项目、会话、配置、执行规则")
        Component(kernel, "Kernel 与存储端口", "机制", "执行、持久化、驱动")
    }
    Rel(ui, client, "消费契约")
    Rel(client, local, "由本地宿主绑定")
    Rel(client, http, "由 HTTP 宿主绑定")
    Rel(local, view, "直接调用")
    Rel(http, view, "应用调用")
    Rel(view, domain, "编排用例")
    Rel(domain, kernel, "使用机制")
```

图中的绑定箭头表示运行时接线；shared 契约不导入具体适配器。HTTP 的 rpc/ 只实现机制，通过注入 application/ 的能力描述与共享 selector 工作，不包含项目、收藏或工具授权规则。方法模式、订阅观察、领域和失效关系集中在一份应用能力描述，查询批次与失效使用同一来源。

启动时先安装 bootstrap 快照，再按序处理已缓冲 SSE；服务端在快照建立前不刷新通知描述。资源释放撤销其独占的句柄、子服务与订阅，共享文件句柄保留到其最后一个拥有者释放。宿主 ViewScope 不继续保留已显式释放的对象。见 [HTTP 应用说明](../http-app.md)。

## Settings 与配置导入

- app-settings 保留编辑器、导航投影、表单与展示文件源；SettingsService、LabelStore、导入导出与持久化位于 app-core/settings。
- createSettingsNavigation 不访问后端；SettingsPort 由后端初始化完成后返回。来源描述仅含工作区身份或已有授权视图，openWorkspace 按操作解析；HTTP 的延迟视图沿用原有写保护。OCR 首次读取由服务自行等待，readSettings 与显式 prepareConfiguration 分开，普通文档启动不加载 OCR 或设置数据。
- SnapshotService 位于 Web 存储宿主，通过 SnapshotPort 注入。Node/Tauri 未提供快照适配时，写维护操作明确拒绝；不会误操作浏览器数据库或关闭 VFS 后假成功。
- 存储估计、主题和日志偏好通过设置端口访问。浏览器存储 API 不出现在设置 UI。
- llm-ui/settings 保留文件选择、格式解析提示、冲突选择和结果展示。冲突查询、ID 分配、关联重映射、凭据保留与按依赖顺序保存由 app-core/configuration/configuration-import 执行；ConfigurationImportPort 属于配置领域契约。
- llm-ui 通过自身的 Chat/Flow 展示契约消费宿主 source/actions，仅依赖 ui-common。llm-ui-adapter 保留 NestOS 交互命令、投影、视图缓存与完整产品编辑器兼容入口，通过 Session/Task/Conversation 公开端口调用。

连接和原生会话状态由后端按观察需求共享探测；闲置状态缓存有身份、有效期和容量限制。前端读取快照并声明兴趣，不逐项目定时查询；后台执行记录仍以持久 Task 为准，缓存不授予操作权限。见 [业务装配与后台缓存](../http-app.md#业务装配与后台缓存)。

## 策略与机制

项目归属、配置关联、导入冲突、执行授权和产品默认值属于应用策略；存储事务、网络传输、通用格式与任务调度属于机制。页面布局、选择和展示筛选是前端策略。按职责分别组织，再通过契约连接，不能将所有策略都放到前端。

## 验证与限制

`pnpm modules:check` 检查所有前端、后端与共享生产源码的传递运行时依赖，包括 re-export、动态 import 和 require；应用类型引用也受检查：UI 和共享层禁止引用 app-core；后端和共享层禁止引用 UI。领域类型通过中立 contracts 入口引用。检查同时覆盖 HTTP client/server、共享传输、Node 宿主和 CLI 后端入口。通过共享 barrel 间接加载另一端也会失败。

`pnpm modules:buildcheck` 将九个前端包的完整公开根入口一起构建，构建图出现后端实现即失败。HTTP Vite 和服务端 tsup 另检查实际构建输入；这两种检查补充源码守卫，避免只靠 tree shaking 或 package.json 判断边界。

物理目录、独立应用服务接口与加载边界已实施。HTTP 完整工作区现在通过原 app-shell 接线，传输机制位于 shared/app-transport，Node 服务适配位于 apps/node-host；模块加载检查、完整 Shell 回归和真实 HTTPS 服务端口测试分别验证加载隔离、UI 复用与远端行为。平台原生能力由宿主注入，不能把统一 UI 当作各平台权限完全一致。


## 2026-10-14 目录隔离验收

- 六个业务 UI 包位于 ui/；十一个后端包位于 backend/；app-contracts/common 位于 shared/。九个独立库在 libraries/，其中 mdxeditor/vfs-ui/llm-ui 按前端检查；demo 移至 apps/demo。原 packages/ 已删除。
- 冻结锁文件离线安装与工作区实际链接检查通过；包名、公共入口和独立库 Git 子模块身份保持一致。
- 全仓类型检查、架构/目录/应用类型边界、文档和样式检查通过；脚本套件 45 项通过。
- 九个前端公开根入口的聚合构建通过，没有加载后端实现。所有有构建脚本的业务包/独立库、Web、Tauri 前端、HTTP 前后端、CLI 构建通过；llm-ui 的公开声明检查通过。
- pnpm test 完整矩阵退出码为 0：包括 app-core 510、app-shell 640（另 30 跳过）、HTTP 43、CLI 常规 202、CLI 崩溃恢复 22；Rust 沙箱 8、Tauri Rust 62 全部通过。
- npm registry 工作区 prepare-only 与目录迁移用例通过。后续补丁替代发布将 driver-llm 升级到 0.2.2、vfs-ui 升级到 0.5.8，已删除 patches/ 和补丁配置生成逻辑；详见 [独立库发布记录](npm-library-consumption.md)。本轮未执行完整 registry 安装/构建或桌面 GUI 验收。

## 2026-10-15 应用边界复核

- UI 与本地/远程应用门面完成接线；构造依赖不再从 UI 传递，前端不声明后端内部的 llmService、Session registry、Driver.init、VFS 注册/销毁、源注入和恢复回调。
- 新增架构守卫：UI 不引用宿主构造契约，RPC 机制不导入应用描述或业务模块。
- HTTP 回归覆盖 bootstrap/SSE 竞态、收藏写后快照与稳定身份、连续资源创建/释放、共享句柄保留、聚合资源内的服务和订阅释放、poll 后快照更新。
- 当前完整 UI 复用与进程位置仍是两项独立约束；Web/Tauri 本地宿主仍在浏览器/WebView 装配 TypeScript 后端。

本轮验证：全仓 typecheck、architecture:check、docs:check 通过；app-shell 636 通过、30 跳过；HTTP 54 通过；app-core 517 通过（单工作进程）。旧 IndexedDB 启动验收等待公共文件访问成功，避免把后台恢复中的历史文件创建当作提交完成；没有放宽超时或改变恢复行为。并行运行检查时，一项既有 IndexedDB 批量扫描用例触发 5 秒超时，无并行重任务的完整复跑全部通过。Web/Tauri 前端、HTTP 前后端和完整前端公开入口构建均通过；未进行 Tauri 原生安装包或桌面 GUI 验收。

## 事件与性能边界

应用能力描述负责读写分类、资源观察和投影策略。只读命令进入查询批次，不使所有域失效；会话、文件和 Kernel 观察只标记所属能力，未知写入仍保留域级失效。传输层合并域标记，每轮只扫描一次句柄。

会话消息的不可变投影位于 HTTP application/，消息事件定位受影响的分组，结构变化或未知事件从权威快照恢复；rpc/ 不识别 Session 事件类型。快照 DTO 编码、大小和能力引用扫描复用不变子树；历史不再同时编码 getSnapshot.sessions 与 getSessions。原生会话的游标推进和串行化属于 app-core/projects/conversation-view，订阅者共享一个轮询源；UI 接收通知后读取快照。

旧 ApplicationPort、ApplicationHost 和独立持久回执链已移除，相应废弃设计已从文档树清理。当前前端能力以 services.ts 与 application-client.ts 为准。

### 导航的读取与交互边界

后端准备资源元数据、分组、能力和业务读模型，前端通过应用端口消费，不能向后端传入前端实现的数据文件系统再回调读取。工具箱由 `app-core/configuration` 装配完整导航；`SkillsEngine` 从设置 UI 包迁移到后端。前端的一次性目录快照适配与原生 DOM 面包屑不包含资源分类或存储策略。

工作台目录面包屑保存每一级的真实路由和展示名称，复用 `openResource` 及已有异步导航代次同步侧栏展开/选中；返回缓存目录标签也执行侧栏同步。本地与远程项目共用，不额外创建后台数据服务或改动挂载权限。


## 公共 UI 与宿主适配

`libraries/ui-common`（@nestos/ui-common）是零运行时依赖的 DOM 导航基础库；原业务契约保留于 `ui/ui-common-adapter`（@nestos/ui-common-adapter）。Markdown、聊天和看板 UI 直接依赖基础库并共用标题栏布局，宿主只注入导航、项目/窗口状态、文案图标与业务菜单；不把 VFS、Session 或路由实现放入基础库。原编辑控件及菜单节点在重排中保留身份，手机次要动作移入同一菜单；视图和绑定销毁释放布局租约，迟到清理不能夺走新绑定的控件。

桌面工作台通过统一的 `WorkbenchTabs` 控制最大化。最大化时隐藏工作台标签栏及导航行，将恢复和固定按钮放入当前窗口标题栏的右侧，有更多菜单时排在菜单之前。象棋等未接入共用标题栏的页面在正文上方显示带操作的标题栏。点击恢复按钮或按 Esc 可恢复布局，正文和编辑状态继续保留。

最大化状态按当前账号和浏览器标签页保存在 `sessionStorage`，并随断线视图恢复检查点保留。刷新或重建视图时，仅当启动路由打开同一窗口时恢复最大化，不额外打开资源或发起服务端请求。

项目、笔记、私密、娱乐和普通文件工作区的完整目录内容页共用 `vfs-ui.createDirectoryView`，表格、工具栏、分页、多选、面包屑、文件变更订阅与列宽调整归独立库。app-shell 的 workbench/directory-list 适配翻译、图标、业务类型和诊断。项目聚合读取、权限、路由、收藏及搜索服务由宿主注入。创建时间作为末列，支持排序，缺失或无效值显示“—”。

娱乐工作区通过 `#/entertainment` 打开，根目录为 `/home/admin/entertainment`。独立库 `@nestos/entertainment-ui` 提供工作区配置和导航呈现，app-shell 注入翻译与图标。Web、HTTP 和 Tauri 共用标准文件工作台，首次访问通过现有 VFS 目录视图准备根目录。HTTP 将该根加入应用工作区授权表，Tauri 使用默认文件系统后端。

独立库提供游戏注册表、视图生命周期与可选 LLM 端口，见 [游戏插件规格 v1](../../libraries/entertainment-ui/plugin-spec.md)。侧栏通过静态清单在文件列表中生成游戏入口，可按名称搜索。中国象棋使用独立包 `@nestos/cchess`，由 `#/entertainment/games/xiangqi` 打开并按需加载，复用宿主文件工作台的窗口与返回操作。参谋在提问或自动讲解时通过模型连接生成，同一盘棋复用本地项目「娱乐／中国象棋」下的会话。会话文件夹与项目文件区的棋局存档各自显示。自动讲解要求连接支持关闭深度思考，能力由宿主按模型和协议核对。棋盘下方和棋谱共用按棋步保存的讨论，支持语音输入和按需朗读。每轮通过宿主携带完整棋谱文本附件，上下文使用对应棋步的局面及已有问答。结果经 JSON Schema 和棋规校验后，棋盘旁显示摘要、要点和可推演的合法着法。


### 决策首屏与手机布局

启动层读取的持久化文档名称放在独立常量模块，不通过 SessionWorkbench 或 ToolboxWorkbench 实现读取。OCR 设置、原生授权弹窗与 Flow 运行参数表单按用户操作动态加载；共同的 Flow 文件身份解析独立于运行器。HTTP HTML 仅预加载始终使用的应用外壳及其静态依赖，不预加载可选聊天或设置编辑器，也不新增业务缓存。

决策列表通过可选 `KanbanClient.decisionSnapshot(boardId, query)` 声明内容与条件：`sections` 选择 `page`、`catalog`、`projects`，另传项目引用、关注/归档筛选、排序、语言和分页游标。后端只读取所需来源及必要的排序依赖，并发获取已授权的摘要，统一组装状态、过滤、排序和分页；不保留跨请求结果缓存。状态与排序规则位于 kanban/contracts，UI 不依赖后端实现。主列表读取失败保留原错误，辅助会话或项目读取失败保留可用内容和具体诊断；排序依赖失败不能冒充正确排序。

首屏同时请求三项，正文与侧栏消费同一次响应；定时核对只请求 page。后台同一事件循环的刷新合并，带看板身份的事件只刷新对应正文；其他看板事件仍使侧栏失效。全局助手在初始正文读取完成后订阅，并忽略 Session 的纯 UI 状态变更。独立只读查询可以并发，写命令继续沿用绑定屏障、授权和回执，不与查询组合。旧宿主无组合接口时保留兼容读取。

组合读取验收记录见 [决策按需组合读取](./fixtures/decision-scoped-composition-20261114.json)：固定 11 行、390×844、100ms/200KBps/4×CPU 条件下，运行中的宿主首屏为 4.87/4.84 秒，逻辑调用 15→12、HTTP 14→12；重启后首次访问 5.17 秒，公网开发机探测 8.78 秒，后两项尚未通过 5 秒完整页面门槛。20 秒后台观察中，列表只追加一次 page 核对，没有重读目录和项目选项。测试作用域均收到成功清理回执。

HTTP 初始化支持 `initialRead` 声明，由 app-core 的 `readStartup` 组合已有授权端口。非聊天路由只读取请求的 UI 文档和事件基线；明确的决策列表路由再声明看板身份、排序、语言和所需 sections。先取得事件基线，再并发准备文档与领域快照，随 bootstrap 返回；页面只消费一次匹配条件的结果，后续刷新使用实时查询，不增加业务结果缓存。各部分保留独立错误码，错误或不匹配条件不能伪装成可用快照。HTTP 宿主仅转发声明，不实现领域读取规则。

全局助手复用 ShellApplicationEvents，只按会话、任务、扫描器和重置事件刷新，不再单独登记 Repository、Kernel、DigitalTwin 远程订阅；没有共享流的本地接入保留原端口兼容。已有 SSE 在 16ms 窗口合并通知，readEvents 按页传输事实；前端新增整页批量消费，按类型和资源分发。普通批次成功后才推进游标，重置标记分隔批次；失败仍保留可重试水位，不自动重放业务命令。运行时为非正文的会话状态变化追加 `session.activity.changed` 提示，以覆盖待授权等没有终结事实的变化；同轮多个身份在一个 journal 事务提交，纯 UI 状态不生成 Repository 提示。

初始化批量读取与共享事件流实测见 [首屏组合与事件批量验收](./fixtures/startup-batch-events-20261114.json)。当前版本固定 11 行、相同手机限速下为 4.86/4.75/4.83 秒，首屏逻辑调用与 HTTP 均由 12 降到 6；重启后首次访问本次也低于 5 秒。公网开发机探测约 9.04 秒，仍未通过整页门槛。后端普通样本的事件基线 0–1ms、UI 文档 9–15ms、决策 88–121ms；bootstrap 整体约 170–216ms，包含这些准备阶段，不能相加。底层存储调用数尚未完整计量，不得把 RPC 次数减半等同于存储读取减半。

窄屏决策列表保持同一数据和操作节点，以单列优先显示名称、状态/诊断、进度和会话入口，时间保留并排显示；排序入口继续保留，不要求横向滚动才能发现错误。权限原因导致的结果未知投影为需要处理，同时保留 unknown 阶段与具体原因；普通回执未确认仍显示核对中。
