# NestOS HTTP 会话启动治本优化交接

更新于 2026-12-18 00:42（北京时间）。范围为普通会话深链的启动瀑布、首屏静态资源与 Bootstrap 数据瘦身、以及完整编辑器直达加载。

**已上线并达成首屏就绪前严格 1 次 API 启动。** 当前线上版本为 `20261217T163943-3db8b456-dirty`（初始实习生双轨版为 `20261217T154020-43884923-dirty`）。`editor-ready` 之前仅发起 **1 次 `bootstrap` API 请求**；回环冷开首次突破 1 秒大关（**0.976s** / 2 次逻辑 API），受控公网模拟（100ms RTT / 5Mbps）冷开 **3.180s** / 2 次逻辑 API，真实域名热刷新 **2.332s**，全部严格通过门槛；本机域名冷开（mihomo fake-IP 代理环回，首字节 3.52s）从 17.54–20.31s 缩短至 **10.93s（快 6.6–9.4 秒）**，逻辑 API 从 15 次降至 **3 次**，HTTP 请求从 80 个降至 **66 个**。

## 版本与复现对象

- 运行版本：`20261217T163943-3db8b456-dirty`（通过客户端证书访问 `https://127.0.0.1:2000/api/health` 确认 `ready=true`）。
- 构建标签：`build/httpd/20261217T163943-3db8b456-dirty`，构建提交 `761b7133ab36ba2d5039afdaba190a39432085cb`，本地库快照 `28807d5c6decfea304872f48037c1048392c340b606704fab04bc4d8cfbf5234`。
- 验收会话：`/#/workbench/root/session/98aeaa4a-4d87-4153-a206-5a9b7b9f56b1?branch=main`（root 项目、main 分支、4 条消息）。

## 治本重构方案（替代双轨假页面）

1. **消除启动串行瀑布与多余首屏 RPC**
   - [open-view.ts](./backend/app-core/src/host/open-view.ts) 与 [editor-presentation.ts](./backend/app-core/src/host/editor-presentation.ts)：普通会话打开时并发准备 `targets`、`independentCalls`、`skills`、`taskAttachment`、`instructionQueue`、`executionTasks`、`modelConnections`、`flowInvocations` 与 `committedSubmissionIds`，一次 bootstrap 下发完备数据。
   - [session-view.ts](./backend/app-core/src/host/session-view.ts)、[session.ts](./shared/app-contracts/src/ports/session.ts)、[capabilities.ts](./shared/app-transport/src/application/capabilities.ts) 与 [SessionWorkbench.ts](./ui/app-shell/src/projects/SessionWorkbench.ts)：将服务端已并发查得的 `managementCapabilities` 经 RPC 投影透传，彻底消除首屏 `capabilities()` 重复请求。
   - [opened-view.ts](./ui/app-shell/src/lifecycle/opened-view.ts)、[session-execution.ts](./ui/llm-ui-adapter/src/independent/session-execution.ts)、[workbench-panels.ts](./ui/app-shell/src/superadmin/workbench-panels.ts) 与 [bootstrap.ts](./ui/app-shell/src/bootstrap.ts)：修复 `taskAttachment` 缓存命中与 `setActive` 幂等去重，彻底消除 `taskAttachment`、`readSessionExecution` 与 `session.submission.committed` 重复 RPC；将 Superadmin 辅助面板、黑板挂载与延迟事件流（`onChange`/`application-events`）延后至首屏可交互之后从 `eventBaseline` 无缝续接。
   - [main.ts](./apps/http-app/src/main.ts) 与 [preload-shell.mjs](./scripts/preload-shell.mjs)：移除 `connection.ready.then(loadWorkbench)` 的人为串行阻塞，保持入口脚本独占首波带宽并在执行瞬间并行拉起 `bootstrap` 与工作台/编辑器。
2. **首屏静态资源与 Bootstrap 瘦身**
   - [index.ts](./ui/app-shell/src/index.ts)：将 `kanban`、`calendar`、`digital-twin`、`mail`、`superadmin` 的跨子应用 CSS 移至各自动态路由入口，`hosted-application.css` 从 **63.6 KB 降至 0.75 KB（-98.8%）**。
   - [bootstrap.ts](./ui/app-shell/src/bootstrap.ts) 与 [settings-access.ts](./ui/app-shell/src/configuration/settings-access.ts)：剥离 `@nestos/kanban-ui`、`./kanban/windows`、`@nestos/app-settings` 静态依赖，并避免在 `initialData` 已完备时阻塞等待 311 KB 的 `bootstrap-catalogs`；`hosted-application.js` 从 **222 KB 降至 162 KB**。
   - [shell-icons.css](./apps/web-app/src/styles/shell-icons.css)：补齐会话页剩余两个图标（`fa-clipboard-list`、`fa-print`）的内联 SVG mask，首屏 **113.5 KB 的 `fa-solid-900.woff2` 字体彻底清零**。
   - [reader.ts](./libraries/mdxeditor/src/content/reader.ts)：将仅用于 HTML/untrusted 清洗的 `static-html`（`parse5`）改为按需动态导入，`reader-*.js` 从 **232 KB 降至 183 KB**。
   - [initial-view.ts](./apps/http-app/src/client/initial-view.ts) 与 [IndependentSessionEditor.ts](./ui/llm-ui-adapter/src/shell/IndependentSessionEditor.ts)：普通会话开启 `deferCatalogs = true`，编辑器内统一优先读取配置快照 `configuration.getConfigurationSnapshot().agents`，首屏 bootstrap JSON 从 **735 KB 降至 537 KB**（并彻底免去 311 KB `bootstrap-catalogs` 阻塞）。
3. **退场双轨假页面并补齐受控公网基准**
   - 移除 `session-history.ts`、`text-input.ts`、`text-submission.ts` 与 `claimTextInput` 接管逻辑，消除双轨维护及防抖离页/IME 选字/回执晚到风险。
   - [domain.mjs](./scripts/benchmarks/domain.mjs) 新增 `simulated-wan`（Chrome CDP 100ms RTT / 5Mbps 下行 / 2Mbps 上行）受控公网基准，[performance-budget.mjs](./scripts/performance-budget.mjs) 补齐 `bootstrap-catalogs` 与 `updates-sync` 计数识别。

## 优化前后实测对比

Chrome 156.0.8078.47，时间单位为秒（从导航到完整编辑器输入框可操作并经过两帧）。

| 路径与状态 | 优化前（`154020`） | 优化后（`163943`） | 逻辑 API / HTTP | 静态资源 | 门槛判定 |
|---|---:|---:|---:|---:|---|
| 回环冷开 | 2.294–2.540s | **0.976s**（`editor-ready` 0.788s） | **2** / 65 | 1,271 KB | **通过** |
| 回环热刷新 | — | **0.979s** | **5** / 68 | 0 B | **通过** |
| 受控公网模拟冷开（100ms / 5Mbps） | — | **3.180s**（`editor-ready` 3.058s） | **2** / 65 | 1,271 KB | **通过** |
| 受控公网模拟热刷新 | — | **1.157s**（`editor-ready` 0.670s） | **9** / 72 | 0 B | **通过** |
| 本机域名热刷新 | 4.543–6.413s | **2.332s**（`editor-ready` 2.234s） | **7** / 70 | 0 B | **通过** |
| 本机域名冷开（mihomo 代理） | 17.539–20.305s | **10.929s**（首字节 3.516s） | **3** / 66 | 1,269 KB | 代理底座超时 |

- 域名基准操作 ID：`89e16e0f-4c8f-421c-9162-ed17e19b739e`（`unknownRequests: 0`）；隔离回环抓包确认 `editor-ready` 前严格仅 **1 次 `bootstrap` API**。
- 回归验证：全受影响包 TypeScript 类型检查、`preload-shell` 5 项、`mdxeditor` `content-view` 6 项、`http-app` `application-startup` 3 项、`app-core` `session-view`/`session-performance` 11 项、`session-execution` 5 项、`management-confirmation-dock` 9 项、`superadmin-blackboard` 4 项及 `pnpm docs:check` 均通过。

## 后续冲刺方向

1. 在独立外网电脑（绕过本机 mihomo fake-IP）使用 `NESTOS_PERF_EXTERNAL=1 NESTOS_PERF_SESSION=98aeaa4a-4d87-4153-a206-5a9b7b9f56b1 pnpm test:performance domain` 完成真实公网直连复测。
2. 进一步拆分 `index-*.js`（全量中文 i18n 字典 148 KB）、`index-nRW-*.js`（`SessionWorkbench` 中的 `superadmin/Blackboard` 135 KB）与 `reader-*.js` 中剩余的只读渲染依赖，目标将首屏静态资源压至 **< 500 KB**。
3. 瘦身 `bootstrap` 响应中剩余的 105 KB UI 状态文档及会话历史冗余序列化。
