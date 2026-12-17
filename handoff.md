# NestOS HTTP 会话启动治本优化交接

更新于 2026-12-18 00:22（北京时间）。范围为普通会话深链的启动瀑布、首屏静态资源与 Bootstrap 数据瘦身、以及完整编辑器直达加载。

**已上线并大幅提速。** 当前线上版本为 `20261217T162009-43884923-dirty`（上一版实习生双轨版为 `20261217T154020-43884923-dirty`）。在回环冷开、受控公网模拟（100ms RTT / 5Mbps）冷开与热刷新、以及真实域名热刷新上，**完整编辑器本身均已严格低于 5 秒与 30 次逻辑 API 门槛并全部通过**；本机域名冷开因主机解析命中 mihomo fake-IP 代理环回（首字节 2.73–4.42s）仍超时，但完整编辑器可操作时间已从 17.54–20.31s 缩短至 **14.19s**，逻辑 API 从 15 次降至 **10 次**，HTTP 请求从 80 个降至 **72 个**，静态资源从 1,514 KB 降至 **1,269 KB**。

## 版本与复现对象

- 运行版本：`20261217T162009-43884923-dirty`（通过客户端证书访问 `https://127.0.0.1:2000/api/health` 确认 `ready=true`）。
- 构建标签：`build/httpd/20261217T162009-43884923-dirty`，构建提交 `7b13a4f4fabb9c8c2cac9a0f4a504cf81fa551e8`，本地库快照 `28807d5c6decfea304872f48037c1048392c340b606704fab04bc4d8cfbf5234`。
- 验收会话：`/#/workbench/root/session/98aeaa4a-4d87-4153-a206-5a9b7b9f56b1?branch=main`（root 项目、main 分支、4 条消息）。

## 治本重构方案（替代双轨假页面）

1. **消除启动串行瀑布与多余首屏 RPC**
   - [open-view.ts](./backend/app-core/src/host/open-view.ts) 与 [editor-presentation.ts](./backend/app-core/src/host/editor-presentation.ts)：普通会话打开时也并发准备 `targets`、`independentCalls`、`skills`、`taskAttachment`、`instructionQueue`、`executionTasks`、`modelConnections` 与 `flowInvocations`，一次 bootstrap 下发完备数据。
   - [session-view.ts](./backend/app-core/src/host/session-view.ts)、[session.ts](./shared/app-contracts/src/ports/session.ts) 与 [SessionWorkbench.ts](./ui/app-shell/src/projects/SessionWorkbench.ts)：将服务端已并发查得的 `managementCapabilities` 随 `initialSession` 透传，避免首屏重复请求。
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

| 路径与状态 | 优化前（`154020`） | 优化后（`162009`） | 逻辑 API / HTTP | 静态资源 | 门槛判定 |
|---|---:|---:|---:|---:|---|
| 回环冷开 | 2.294–2.540s | **1.039s**（`editor-ready` 0.727s） | 13 / 75 | 1,271 KB | **通过** |
| 回环热刷新 | — | **1.009s** | 15 / 77 | 0 B | **通过** |
| 受控公网模拟冷开（100ms / 5Mbps） | — | **3.572s**（`editor-ready` 3.233s） | 13 / 75 | 1,271 KB | **通过** |
| 受控公网模拟热刷新 | — | **1.046s**（`editor-ready` 0.603s） | 14 / 76 | 0 B | **通过** |
| 本机域名热刷新 | 4.543–6.413s | **2.897s**（`editor-ready` 2.609s） | 13 / 75 | 0 B | **通过** |
| 本机域名冷开（mihomo 代理） | 17.539–20.305s | **14.187s**（首字节 2.732s） | 10 / 72 | 1,269 KB | 代理底座超时 |

- 域名基准操作 ID：`589aae82-b5d6-43dd-9e23-797c806531e2`（`unknownRequests: 0`）。
- 回归验证：4 包 TypeScript 类型检查、`preload-shell` 5 项、`mdxeditor` `content-view` 6 项、`http-app` `application-startup` 3 项、`app-core` `session-view`/`session-performance` 11 项及 `pnpm docs:check` 均通过。

## 后续冲刺方向

1. 在独立外网电脑（绕过本机 mihomo fake-IP）使用 `NESTOS_PERF_EXTERNAL=1 NESTOS_PERF_SESSION=98aeaa4a-4d87-4153-a206-5a9b7b9f56b1 pnpm test:performance domain` 完成真实公网直连复测。
2. 进一步拆分 `index-*.js`（全量中文 i18n 字典 148 KB）、`index-nRW-*.js`（`SessionWorkbench` 中的 `superadmin/Blackboard` 135 KB）与 `reader-*.js` 中剩余的只读渲染依赖，目标将首屏静态资源压至 **< 500 KB**。
3. 瘦身 `bootstrap` 响应中剩余的 105 KB UI 状态文档及会话历史冗余序列化。
