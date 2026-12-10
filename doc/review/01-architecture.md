# 01 系统架构与多宿主

## 产品边界

项目提供工作上下文和授权范围。Session 承载用户看见的对话、分支和执行入口。Flow 把可重复工作表示为图。持久内核负责 Task 和副作用的调度与恢复。工作台把文件、会话、看板、蜂群等领域资源组合为用户操作。Cells 是远程项目、文件、进程和原生 Harness 的独立执行节点。 [系统架构](../architecture.md) · [运行时装配](../runtime-architecture.md) · [Cells 集成](../integration-chains.md)

```mermaid
flowchart TD
    U["Web 或桌面工作台 / CLI"]
    S["应用端口 · DTO · 能力权限"]
    L["本地宿主直接绑定"]
    H["HTTP 宿主 · AppBus / View RPC"]
    A["app-core · 应用用例和 Runtime 装配"]
    D["Session / Flow / Kanban / Room"]
    K["durable-kernel · Task / Effect / 资源"]
    V["VFS 视图 · 驱动与事务"]
    E["能力适配器 · 模型 / 工具 / Cells"]
    U --> S
    S --> L --> A
    S --> H --> A
    A --> D
    D --> K
    A --> V
    K --> V
    K --> E
```

## 代码如何分层

| 层 | 代表包和责任 | 关键约束 |
| --- | --- | --- |
| 界面 | `ui/app-shell` 管导航、工作台、生命周期。应用适配包接线。独立 DOM 组件包负责聊天、文件、编辑器、看板、终端 | 页面通过端口消费数据和命令，快照与编辑草稿由各自生命周期管理。[前后端模块边界](../design/frontend-backend-modules.md) |
| 公共契约 | `shared/app-contracts` 拥有应用 DTO、服务和能力接口。`shared/app-transport` 提供协议适配和 View RPC。AppBus 有独立 SDK | DTO 与能力端口可以被本地绑定与网络实现共同使用。[应用契约](../../shared/app-contracts/src/services.ts) · [AppBus](../../libraries/appbus/README.md) |
| 应用层 | `backend/app-core` 装配 Runtime，组合用户操作需要的领域服务。看板开发交付、Git 交付与总管能力有各自包 | 一次打开所需的读取由用例界定，可并行的读取在服务端并行。授权由应用和宿主在接入处注入。[策略与机制](../design/application-policy-boundaries.md) |
| 机制层 | `llm-session → llm-flow → llm-tasks → durable-kernel → vfs-core`。`llm-context` 拥有上下文规则。`driver-llm` 负责供应商通信 | 直接聊天和 Flow 节点共用 LLM Task Program。通用核心通过端口注入具体副作用。[包结构](../pkgstructure.md) |
| 宿主与生态 | `apps/` 控制入站身份、存储、进程和关闭。`tools/`、`mcp/`、`channel/` 提供额外能力 | Rust 服务和独立 Git/npm 制品各有接口与发布边界。[外部功能扩展](../design/function-extensions.md) · [HTTP 宿主](../http-app.md) |

## 同一产品的四种运行方式

| 宿主 | 执行与存储 | 用户入口 |
| --- | --- | --- |
| Web SPA | 浏览器本地 ApplicationRuntime 和 IndexedDB，平台受浏览器能力限制 | 原生 DOM 工作台 |
| Tauri | 桌面宿主注入本地存储与原生进程能力 | 复用 Web 的工作台与应用端口 |
| HTTP | Node 宿主与 SQLite/本地文件系统。浏览器通过 HTTPS 使用服务。启用多用户时按认证用户建立 Runtime | 同一工作台，可由多个客户端访问 |
| CLI | 应用命令默认本地装配，显式连接时调用 httpd。YAML/.flow 也可通过无 UI Kernel Runtime 执行 | 命令行、脚本与验收 |

应用完整入口为 `createApplicationRuntime`。无界面执行可用 `createKernelRuntime`。HTTP 入口与 CLI 共享 Node 宿主，界面由 `initApp` 消费注入的服务。浏览器和 WebView 使用项目兼容 UUID，Session 内部沿用 ULID。写操作另持有稳定提交身份。 [应用 Runtime](../../backend/app-core/src/runtime/create-application-runtime.ts) · [Kernel Runtime](../../backend/app-core/src/runtime/create-kernel-runtime.ts) · [UI 装配](../../ui/app-shell/src/bootstrap.ts) · [身份约定](../agent-workflows.md#uuid-与稳定身份)

## 一次工作如何横跨各层

以远程项目中打开会话并提交分析为例，路由先用已授权的项目和会话身份组合目标读模型，工作台复用已有观察源。发送时用稳定提交 ID 交给会话服务，后者按该执行绑定解析模型和能力。本地执行进入 Task Program。外部 Harness 由 Cells 负责实际派发及原生回执，NestOS 维护绑定和视图。结果通过各自事件与投影回到界面。可追问的三个时点是只读打开、执行接纳、外部执行结算。 [核心集成链](../integration-chains.md) · [远程 Harness](../design/remote-harness-connections.md) · [HTTP Protocol](../http-app.md#协议)

### 取舍

多宿主共享核心能避免聊天、运行和数据语义各自演进，但跨层操作需要维护显式契约、组合读模型和宿主测试。分包粒度按所有权和可独立消费性判断，变更成本包括适配、制品版本和兼容性验证。仓库用导入检查和实际前端根入口构建约束模块边界。 [独立库消费](../design/npm-library-consumption.md) · [前后端模块边界](../design/frontend-backend-modules.md)
