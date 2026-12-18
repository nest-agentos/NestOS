# 开发与验收规则

通用约定见 [AGENTS.md](../AGENTS.md)。按任务查阅下列章节。

## 命令索引

| 类别 | 常用入口 | 何时使用与查找范围 |
| --- | --- | --- |
| 源码联调 | `pnpm dev`、`pnpm cli`、`pnpm httpd:dev` | 验证当前源码。查阅[源码联调与库快照](#源码联调与库快照) |
| 构建与制品 | `pnpm lib:build [库名]`、`pnpm httpd:build` | 准备独立库和 HTTP 制品。查阅[HTTP 宿主](http-app.md#在-worktree-中验证) |
| 构建标签与重建 | `pnpm deb:all`、`pnpm build:from-tag <标签> [--verify-only]` | 查看[按标签重建](deb-releases.md#按标签重建)和[构建后清理](deb-releases.md#构建后清理) |
| 实例与版本 | `pnpm httpd:status`、`pnpm httpd:switch` | 核对运行版本或切换已验证的 release。查阅 [HTTP 宿主](http-app.md) 的 `httpd:switch` 和 `/api/health` |
| 代码与性能验收 | `pnpm typecheck`、`pnpm docs:check`、`pnpm test:performance [core\|transport\|ui]` | 选取受影响的校验。查阅[性能回归门槛](#性能回归门槛) |
| 临时进程 | `pnpm temp:run --scope <operation-id> -- <command>` | 在同一有界作用域运行预览与验收。查阅[临时验收进程](#临时验收进程) |

## 开发原则

- 浏览器可达代码使用内部 ID 工具：应用层使用 `@nestos/common.randomUUID()`，独立包使用包内兼容工具；Session 内部沿用 `ulid`。禁止直接调用 `crypto.randomUUID()`（包括可选调用，它仍可能抛错）。`pnpm uuid:check` 已加入架构检查；Node 专用 `node:crypto` 不受此限制。

- 非通用业务通过独立的外部 Tool 包与 Flow 定义接入；新增核心代码只提供通用机制，不内置具体业务的字段、提示词、模板、打包实现或按工具名分支。
- Flow 可以确定性调用 Tool，Agent 模型调用只是另一入口。平台负责授权、版本、连接绑定及持久执行；工具负责业务规则与副作用核对。详见 [策略与机制边界](design/application-policy-boundaries.md)。

## 启动、接口与数据访问原则

- 启动按当前目标资源准备最小必要能力；聊天、任务、插件配置及非当前工作区按需加载。恢复布局不得提前打开无关会话、读取正文或创建执行资源。
- 跨网络接口以用户操作对应的应用用例为边界。应用层组合独立领域端口，返回必要读模型与受管资源；UI 负责呈现和交互，不逐个远程调用底层对象来拼装一次打开。文件与会话等入口复用同一组合机制，避免各自维护完整启动链。
- 首屏独立读取在应用层并行执行。有依赖的读取按实际依赖排序。客户端可以声明首屏可见区域和所需数据，服务端按授权返回对应读模型；折叠、隐藏或尚未使用的列表、目录、历史页与指标按需加载。首屏验收以实际可见区域就绪为准，分别计量逻辑 API 调用、HTTP 请求和后端读取。
- 一个工作台生命周期复用一个远程观察源，组件在本地按主题分发；资源独立拥有的文件句柄沿用其生命周期，不跨用户或授权范围合并。观察须保留快照基线、事件游标、缺口补读、隐藏暂停及统一释放；订阅登记先于依赖它的快照读取，不能用合并监听掩盖漏更新。
- 同一次查询或打开中的项目、目录及权限投影按明确的读取作用域复用；跨请求复用必须有版本、失效和授权边界。查询登记须随实体和视图生命周期撤销，派生快照不得把已提交的操作误报为失败。读取不得激活执行、获取会话写租约或产生业务副作用；写命令保留独立授权、稳定身份及真实回执，不因聚合读取而自动重放。
- 数据结构与存储按访问模式设计：列表读取摘要，正文按需读取；分页和预览须说明底层扫描范围，显示条数不等于实际读取条数。索引优化必须保留排序、过滤、权限和一致性语义，不凭调用次数直接推断需要更换存储。
- 性能分别计量应用逻辑 RPC、HTTP 请求、远端协议请求及存储读写/扫描量，并记录冷/热状态、数据规模、版本和后台负载。批量传输不减少逻辑调用计数；不能仅统计应用 POST 就声称覆盖整页 HTTP 成本，也不能用热切换代替首次打开验收。

## 常用命令

```bash
pnpm dev                              # Web app 源码联调
pnpm cli <参数>                       # CLI 源码运行，例如 pnpm cli help
pnpm cli:build                        # 构建 CLI
pnpm cli:built <参数>                 # 验证已有 CLI 编译产物
pnpm lib:build [库名]                  # 增量准备 HTTP 库快照，不改源码开发依赖
pnpm httpd:build                      # 自动增量 lib:build，再隔离构建 HTTP release
pnpm libraries:snapshot               # 强制全量准备 HTTP 库快照
pnpm libraries:use <ID>               # 可选：整个工作区切到制品验收模式
pnpm libraries:source                  # 恢复源码联调
pnpm libraries:status                  # 检查当前模式与实际安装
pnpm build:libs                       # 构建业务包；源码模式还构建 libraries
pnpm typecheck                        # 当前消费模式的类型检查
pnpm docs:check                       # 活文档与代码同步检查
pnpm styles:check                     # markup 类名 ↔ CSS 规则一致性检查
pnpm test                             # 全量测试矩阵（含 Rust 边界；crash-matrix 自动隔离）
pnpm --filter @nestos/<pkg> test     # 单包测试（vitest）
pnpm --filter @nestos/<pkg> typecheck
```

## 源码联调与库快照

- 日常开发保持源码模式：`pnpm dev` 和 `pnpm cli` 直接使用本地 libraries 源码；修改库后无需先执行 `lib:build`。CLI 再次执行加载最新修改，已运行的 CLI 进程需要重启。
- `pnpm lib:build` 首次准备全部库，之后仅更新有修改的库及需要重建的依赖方；`pnpm lib:build driver-llm`（也接受完整包名）仅更新指定库及必要依赖方，未选中的库复用原制品。无变化时复用已有快照。
- 库构建摘要按每个库的锁文件依赖闭包计算；业务包依赖变化不触发全部库重建，根构建工具链与共享编译配置变化仍会全量重建。`stage=plan-library` 日志记录逐库重建原因；旧摘要算法首次迁移会重建一次。
- `lib:build` 仅准备不可变本地库制品，不修改开发依赖或切换开发模式。`pnpm httpd:build` 先自动运行增量 `lib:build`，成功后在隔离目录使用该快照安装、编译，不受后续 libraries 源码修改影响；库构建失败不会继续构建 HTTP release。
- `pnpm libraries:use <ID>` 是显式切换整个工作区的制品验收模式，会影响 dev、CLI 等命令；验收后用 `pnpm libraries:source` 恢复源码联调。`pnpm libraries:status` 可检查开发模式和 HTTP 已准备快照。
- 快照、模式选择与 prepared 指针位于忽略的 `release/local-libraries/`，不随 Git 提交；构建不会重启运行中的 httpd。设计与 Mermaid C4 见 [独立库消费模式](design/npm-library-consumption.md)。
- `_nestos/worktrees/` 中的验证先用 `pnpm typecheck`、单包测试与 `pnpm httpd:dev`；需要 release 时在 worktree 执行 `pnpm httpd:build --share-main --no-activate`，复用主检出的库快照基线、安装与编译缓存及 release 目录，只为改动模块和一次 deploy 付成本（详见 [HTTP 宿主](http-app.md#在-worktree-中验证)）。

## 新功能诊断日志要求

- 开发新功能或修改关键流程时，必须在关键步骤、跨层调用和失败路径记录足以定位具体错误原因的日志，优先复用现有日志通道；不得只输出笼统的“失败”或将不同原因合并成同一个错误。
- 日志应包含操作名称、执行阶段、成功/失败结果、具体错误分类、耗时及可关联的 requestId/operationId；按需记录数量、格式、大小、约束等非敏感元数据，能区分前端校验、文件读取、网络传输、后端校验和持久化失败。HTTP 状态码不能代替业务执行结果。
- 前端提示须保留可操作的具体原因；日志不得记录文件/图片正文、完整参数、用户消息、密钥或令牌。验证功能时同时覆盖失败场景，确认日志能定位原因且不泄露敏感数据。

## httpd 日志与运行版本

- 排查 httpd 默认查看 release 日志：运行日志 `/var/log/nestos/httpd.runtime.log`，审计日志 `/var/log/nestos/httpd.audit.jsonl`；轮转文件追加 `.1`、`.2`、`.3`。
- `NESTOS_HTTPD_LOG_DIR` 可覆盖日志目录，`--audit-file` 可单独覆盖审计文件；以启动参数和启动输出为准。部署时需确保日志目录由运行用户拥有并可写。
- 当前运行版本通过携带客户端证书请求 `GET /api/health` 的 `version` 字段核对；运行日志中的最新 `Version:` 为启动版本。`release/httpd/current.json` 仅表示下次启动选用的 release，不能代替运行版本核对。
- 版本 ID 格式为 `<UTC构建时间 YYYYMMDDTHHmmss>-<Git提交前8位>[-dirty]`，文件名和日志目录不带版本。查询命令见 [HTTP 宿主发布与诊断](http-app.md#启动与认证)。

## 构建

| 类型 | 工具 |
|---|---|
| 逻辑包 (`common`, `llm-context`, `vfs-core`, `driver-llm`, `device-llm`, `device-tty`, `tools`, `kernel-adapters`, `durable-kernel`, `llm-tasks`, `llm-flow`, `llm-session`, `ui-common`, vfsdrivers) | **tsup** (CJS+ESM+.d.ts) |
| UI 包 (`llm-ui`, `vfs-ui`, `mdx`, `app-settings`) | **vite build** |
| 无构建脚本 (`app-core`, `app-shell`) | 由宿主 app（web-app / tauri-app / cli）打包 |

## 项目文档

| 文档 | 内容 |
|---|---|
| [包结构](pkgstructure.md) | 工作区包与独立 npm 库职责、LLM 四层分层 |
| [架构设计](architecture.md) | 系统全貌 — VFS / LLM / Agent / Skill / Session / Flow / TTY |
| [运行时架构](runtime-architecture.md) | `createApplicationRuntime` / `createKernelRuntime` 装配与端口 |
| [集成链](integration-chains.md) | VFS / Chat / AppShell 端到端调用链 |
| [接口契约](interface-contracts.md) | 跨包核心接口 + 实现/消费关系 |
| [事件流](event-flows.md) | Agent / VFS / HITL / TTY 事件消费链 |
| [开发模式](dev-patterns.md) | 新增 Provider/Connection/Agent/Tool/i18n 流程 |
| [文件索引](file-index.md) | 场景 → 关键文件快速定位 |
| [Kernel API](kernel-api.md) | 执行内核 API + 源码结构/存储路径 |
| [Context API](context-api.md) | 独立上下文模块、持久窗口与 Agent/Chat v2 接入 |
| [llm-tasks API](llm-tasks-api.md) | Durable Program 层 API + 文件结构 |
| [llm-flow API](llm-flow-api.md) | DAG 编排层 API + 文件结构 |
| [llm-session API](llm-session-api.md) | 会话语义/持久化 API + 文件结构/VFS 路径 |
| [联网搜索](web-search.md) | 三态 WebSearchMode 决策 + citations[] 事件链 + Provider 适配 |
| [CLI HTTP 模式](http-mode.md) | `-d/--http` 远程模式、`/api/*` 路由 |
| [RunDefinition](run-definition.md) | CLI/`.flow` → RunDefinition → DagRunSpec |
| [NestOS profile](nestos-profile.md) | `--profile` / 数据根 / Session lease |
| [最小系统](minimal-system.md) | 两节点 YAML 与运行说明（含桌面操作教程） |
| [最小系统验收记录](minimal-system-acceptance.md) | 按日期与版本保留的构建、测试和桌面端到端验收证据 |
| [TODO 与进度](todo.md) | 目标、已完成范围与待办（活文档） |
| [设计文档](design/) | 当前设计规范（VFS / harness / flow / skill / session 浏览） |
| [Durable 证据映射](design/durable-harness-evidence.md) | 五篇 Durable 设计的目标 → 实现 → 持久记录 → 故障证据 |
| [Harness 通用原语](design/harness-borrowables.md) | 取自 RAPTOR 的可移植原语、当前实现位置、缺口与闭环方式 |
| [文档导航](README.md) | 按架构、API、运行与设计主题查找当前文档 |
| [协议历史背景](feat/README.md) | 当前协议仍引用的三份历史材料（不作为当前 API 依据） |

> 上表为**活文档**（随代码更新）。改代码时按此表定位对应文档即可，无需全量扫描；`pnpm docs:check` 可校验活文档中的悬空路径与已删除符号。
> 各包开发说明见 `ui/<pkg>/AGENTS.md`、`backend/<pkg>/AGENTS.md`、`shared/<pkg>/AGENTS.md`；目录边界见 [前后端模块](design/frontend-backend-modules.md)。

## UI 约定

- 优先用布局表达层级，避免重复标签与说明。
- 问题处理与操作界面应就近展示具体诊断、可执行的手工操作和相关会话链接，让用户可以手工处理，也可以与 LLM 一起处理。会话入口不能埋在长摘要或无关详情中；优先使用真实绑定及可点击链接，不用内部 ID 代替名称，不因渲染或读取而创建会话；尚无可用会话时展示具体原因及已有恢复操作。
- 手工处理与用户、LLM 在会话中的协作处理复用同一执行与回执链路，保留稳定 operationId、来源与目标版本、授权范围及确认要求。会话报告完成后由宿主核验实际结果再更新任务状态；聊天文本不能直接标记成功或触发资源清理。合并、发布、验收与清理分别展示各自结果和下一步入口。
- **技术栈**: 原生 DOM + 模板字符串 + `addEventListener` 委托绑定
- **CSS**: BEM 命名 (`llm-input__xxx`), 变量在 `ui/llm-ui-adapter/src/styles/variables.css`
- **图标**: 从 `@nestos/common` import (`ENTITY_ICONS`, `ACTION_ICONS` 等), 禁止硬编码 emoji
- **i18n**: `t('domain.section.item')`, key 在 `shared/common/src/i18n/zh-CN.ts` 先加 → `en.ts` 同步

## UUID 与稳定身份

- 跨平台、浏览器及 WebView 代码禁止直接调用 `crypto.randomUUID()`；HTTP 局域网地址和部分 WebView 中该方法可能缺失或抛错。需要 UUID v4 时，从 `@nestos/common` 公开入口使用 `randomUUID()`，不要用 `generateUUID()`、时间戳或临时拼接代替 UUID v4。
- 独立库保持既有依赖边界，复用库内兼容 UUID 工具或注入 ID 生成器，不为生成 UUID 引入应用包；涉及此类代码的修改应覆盖原生 `randomUUID` 缺失和抛错的回归场景。
- 草稿首次提交复用已分配的 Session ID；同一次提交及其重试保留稳定身份，不在渲染、刷新或重试过程中重新生成会话或操作 ID。

## LLM 子系统速查

```
LLMProvider (云厂商) → LLMConnection (tier→model) → AgentDefinition (system prompt)
```

- 关键类型: `https://github.com/nest-agentos/driver-llm/blob/main/src/types/`（通信）、`llm-context/src/domain/`（消息）、`kernel-adapters/src/llm-management/contracts/`（配置）、`llm-session/src/contracts/`（会话）；从各包公开入口导入
- Provider 实现: `https://github.com/nest-agentos/driver-llm/blob/main/src/providers/`
- 联网搜索: `resolveWebSearchStrategy` → `WebSearchMode`（详见 [联网搜索](web-search.md)）
- 详见 [架构设计](architecture.md)

### 模型提示词来源

- [Session](../backend/llm-session/src/session/conversation-context.ts) 仅在直接 Agent 模式前置[默认执行策略](../backend/app-core/src/resources/agents/direct-agent.json)。Chat 仍可带 Agent 配置、宿主指令、项目和技能上下文。
- [Swarm](../backend/app-core/src/rooms/rules.ts) 每轮组合成员职责、房间规则和发言协议。管理会话的演示参数随[蜂群工具](../backend/app-core/src/superadmin/tools.ts)提供。
- [Kanban](../backend/app-core/src/presets/kanban-development.ts) 按阶段引导读取冻结的[开发模板](../backend/kanban-development/src/prompts/development.json)。[默认配置升级](../backend/app-core/src/presets/kanban-global-configuration.ts)保留用户改写，重试沿用已冻结内容。

## 项目身份约定

- 新项目 ID 使用唯一、易读的字母数字标识，可含 `-`、`_`，以字母或数字开头，长度 1–64；禁止用 UUID、时间戳或随机十六进制串生成项目 ID。按名称生成时重名追加 `-2`、`-3`，唯一性比较不区分大小写。会话与操作 ID 继续遵循既有 UUID/ULID 规则。
- 项目 ID 在创建时确定，创建后不可修改，删除后也不复用；项目名称可以修改。历史 ID 保持兼容，不为迁移名称改写既有身份。
- 系统保留项目称为“本地”（Local），新安装默认 ID 为 `local`；用户可在设置中修改其名称。其身份独立于用户选择的默认项目，无论名称如何修改，都不可删除。

## 临时验收进程

- 临时测试/预览服务器、watcher 与测试驱动必须使用 `tools/temporary-process/node/index.mjs` 的 `withTemporaryScope`，或 `node tools/temporary-process/node/cli.mjs run --scope <operation-id> -- <command> [args]`；将服务和验收驱动放在同一有界作用域。禁止用裸 `node server &`、nohup 等方式在作用域外遗留临时进程。
- 等待作用域清理回执后才报告验收完成；清理 unknown 不视为完成。该工具要求 Linux/bwrap，无保护回退不可用。对缺少该能力的远程项目，使用有界前台检查或明确报告缺失能力。正式部署和可续办 Session 沿用原生命周期。
- owner/guardian 异常退出由 IPC 与 PID namespace 回收；仓库 httpd 启动器和已安装工具包初始化时核对持久记录。只处理登记的临时资源，不根据端口、进程名称或单独 PID 猜测所有权。

## 性能回归门槛

- 打开、状态读取、订阅、RPC 批次、存储和恢复链路的修改，完成前运行相关 `pnpm test:performance [core|transport|ui]`，并复测对应真实场景。一次用户操作从点击到目标页面可操作须同时满足耗时 < 5 秒、逻辑 API 调用 < 30 次；批量中每个 RPC 单独计数，另记 HTTP 请求数。
- 记录固定数据规模、版本、冷/热状态和后台负载；缺失调用数、仅有后台 API 就绪结果或功能测试通过，不能声明完整页面性能达标。相同口径与基线相比，时间显著退化或逻辑调用增加均须处理。不得自动更新基线或放宽门槛来通过；详见 [性能回归与验收](design/performance-regression.md)。
