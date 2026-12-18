# @nestos/app-core

平台无关的**应用用例与装配层**：把 VFS / LLM 驱动 / durable-kernel / kernel-adapters / llm-session / llm-flow 装配成运行时，供 Tauri、Web、CLI 共用。见 [运行时架构](../../doc/runtime-architecture.md)、[包结构](../../doc/pkgstructure.md)。

> 按需阅读：[app-core 历史实现说明](../../doc/packages/app-core-notes.md)——修改看板、远程会话恢复、草稿转正、Harness 绑定/取消/附件、Flow 安装与发布、TaskArtifacts、项目/导航/设置等子系统前先读对应段落（原文迁出，约束仍有效）。

## 铁律

- **协调层边界**：只做组合接线、授权上下文传递、跨领域协调。执行机制归 Kernel/Session/Flow，领域规则归领域包，Git 交付等业务归独立 Tool/领域包（`@nestos/git-delivery`、`@nestos/kanban*`）。复用公开端口；禁止新增执行队列或重复的重试/取消/恢复状态机；业务规则不下沉到 Kernel。见 [策略与机制边界](../../doc/design/application-policy-boundaries.md)。
- **平台无关**：`src/` 不出现 `node:*`、DOM、`window`、`localStorage`；宿主差异经 `ApplicationKernelPlatform`（`createSessionProcesses` / `skillSourceForSession` / `configureSession` / `configure`）注入。
- **依赖只朝下**：不得依赖 `app-shell`、UI 包或任何 app；`pnpm architecture:check` 检查层次。`js-yaml` 仅作纯编解码依赖。
- **用例与装配分开**：策略放 configuration/projects/session 等可单测服务；`runtime/` 只接线与管生命周期。
- **显式出口**：`src/index.ts` 不用 `export *`；contracts 子入口只导出类型。无构建脚本，`main` 指向 `src/index.ts`。
- **无用户文案**：用结构化错误（`src/vfs/errors.ts`）或 `t()` 键；`tests/no-user-copy.test.ts` 守卫源码不含 CJK 文案。代码注释用英文。
- **日志**：长启动步骤经 `traceBoot`/`logStep`；日志只含 operationId、阶段、结果、错误码、耗时，不含正文、参数、凭据、文件名、变量值。

## 授权、租约与身份

- Session 与 Kernel 的所有写入先持有 Session 租约（`SessionLeaseStore`，CAS + fencingToken）；拒租只让该 Session 只读。写入门链：`ensureWritable` → `recovery.acquireLater` → `canWriteSession` → `SessionManager.sendMessage`，被拒报 `Session is owned by another host`。
- 租约恢复在后台，批量租约事务≤100 Session、宿主核对≤10 路并发；恢复失败保持拒写；`release()` 先等在途恢复。关闭走 `cleanupFns` 逆序 + `AggregateError`，VFS 最后释放；关闭后不得再启动 Kernel 恢复；先排空恢复/租约再停 Kernel，分别保留错误，不吞 DISPOSED。
- `ApplicationKernelPlatform.configure(kernel, services)` 须在恢复扫描前完成。修改挂载前确认无未结束 Task（`mountGuard`）。Context GC 只登记已授权恢复/执行的 Session。
- 稳定身份：草稿 UUID 即 Session ID，名称不充当身份；Agent/Flow 调用身份在队列 claim 时分配，恢复不换身份；创建来源 `createdWithAgentId` 不可变；结果 unknown 只核对原回执，不重派、不重发、不丢弃。
- 写入、确认、取消须返回真实回执：Harness 取消只有完成原 journal 核对、实际停止与绑定清理后才确认；未知/epoch 变化/收尾失败保留 journal 并抛出原因。旧操作不得释放新所有者。
- 远程：offline 证据只来自 harness 端口，缓存异常仅标 stale；授权变化/身份冲突不自动放行；远程根缺失不得回退本地；服务器不支持执行时只保留文件访问，不回退宿主 Shell。原生历史归 harness，恢复索引不含正文；不建跨用户全局 events.seq。
- Kanban 通用规则/存储/状态机归 `@nestos/kanban`；本包只提供授权来源读取、端口与投影，不改写 reducer。Git 校验归 `@nestos/git-delivery`。

## 路径与文件视图

- 工具路径相对 cwd 做 POSIX 解析后交挂载视图授权；`/workspace` 是编辑器规范根，换算唯一点 `vfs/workspace-namespace.ts`；`openFiles()` 为 source view，`openWorkspace()` 为规范视图。
- 项目根互相独立，新建/绑定/访问都校验重复与父子重叠；旧重叠拒绝访问并保留数据。远程项目以 `source.kind=remote` 保存，不建本地正文目录。
- 工作区工具默认文件发现排除 `.nestos`（`includeIgnored` 与授权显式读取除外）。
- `browser-routes.ts` 是路由语义唯一来源；Session manifest `folder: null` 表示根目录；浏览器投影不得逐节点回查目录，Session 归属只认 manifest。远程 provider 实例方法保持 receiver。
- `SessionFilesService.acquireWorkspaceFiles` 派生工作区视图：配置变化、禁用或销毁时撤销；ro 只降权不改持久授权。

## 产品与配置边界

- 产品提示词/Flow/默认工具位于 `src/resources/**`、`src/presets/**`，通用机制不按业务 ID 分支；已有用户文件、发布版本与手动分组保留。默认工具列表只来自 `presets/harness-tools.ts`，不读公共契约默认授权。
- 受管 Composite Flow 由 `configuration/agent-composition.ts` 生成；`VFSAgentService.configureAgentPreparation` 是唯一预处理保存入口，受管身份以先于发布持久化的所有权收据为准。发布以已发布正文核验幂等，草稿相同不能证明发布成功；归档用语义引用遍历重映射，禁止递归改写 Tool 参数。
- Flow 安装/导入/恢复经 `configuration/flow-installation.ts` 检查依赖，不覆盖已有草稿/修订、不写猜测配置；`toolDependencies` 由可信宿主注入，Flow 只带工具 ID/版本。
- ToolboxInventory 不向 UI 传 API Key/OAuth 凭据；未知模型 ID 不当作就绪，缺少聊天模型显式返回 null。
- 设置/Skill 写入先解析校验再保存，存储错误不得回退空白资源；配置写保护保持宿主原样。
- 项目同步机制归 `vfs-sync`，本包不含具体 HTTP/IndexedDB；数字分身领域归 [@nestos/digital-twin](../digital-twin/AGENTS.md)，本包只保留宿主装配、授权与日志脱敏。

## 入口与结构

```ts
const runtime = await createApplicationRuntime({ backend, additionalMounts, ownerKind, kernelPlatform });
const kernel = await createKernelRuntime({ systemFS, llmDriver, storageResolver, recover: false });
```

顺序：`createInfrastructure` → 核心服务 → `createKernelRuntime` → 取租约并后台恢复 → `initializeConversationSystem` → 默认 Flow 播种 → `RunCatalog`。目录：`runtime/`（装配）、`configuration/`、`projects/`（drafts/favorites/execution/sync）、`session/`、`vfs/`、`kernel/`、`run/`、`host/`、`kanban/`、`presets/`、`resources/`、`settings/`。收藏的 `FavoriteUpdate` 必须是纯函数。

## 运行

```bash
pnpm --filter @nestos/app-core test
pnpm --filter @nestos/app-core typecheck
```

相关：[运行时架构](../../doc/runtime-architecture.md)、[接口契约](../../doc/interface-contracts.md)、[Session 挂载](../../doc/design/vfs-session-mount-access.md)、[Session 浏览](../../doc/design/vfs-session-browser.md)、[NestOS profile](../../doc/nestos-profile.md)。
