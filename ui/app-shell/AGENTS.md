# @nestos/app-shell

应用启动引导 + UI 路由 + UI 装配。`initApp()` 是唯一顶层初始化函数、唯一 UI 装配点。历史实现细节（工作台标签/窗口、项目导航、目录页、手机布局、恢复、草稿迁移、工具箱、学习页、Dream/Kanban/Mail 等）见 [app-shell-notes.md](../../doc/packages/app-shell-notes.md)：改动对应功能前阅读。启动流程与配置见 [bootstrap-details.md](./doc/bootstrap-details.md)。

## 依赖与边界

- 平台无关的 Session/Kernel 组合位于 backend/app-core；VFS/LLM/Kernel 由宿主调用 `createApplicationRuntime()` 装配。app-shell 只通过 shared/app-contracts 的 services 子入口以 `import type` 接收服务，**前端禁止引用 app-core（含类型导入）**。UI 仅消费 `ApplicationServices`/`ApplicationBackend`，应用操作异步，宿主内部构造契约不进入 UI。本地与 HTTP 宿主共用 `initApp`。
- 编辑器/Flow 菜单/LLM 设置编辑器经 `AppOptions.ui` 注入。`pnpm modules:check` 与 `pnpm modules:buildcheck` 验证源码与构建图，见 [前后端模块边界](../../doc/design/frontend-backend-modules.md)。
- peerDependencies: `@nestos/{app-settings,common,driver-llm,llm-session,durable-kernel,kernel-adapters,mdxeditor,vfs-ui,vfs-core,ui-common}`。
- vfs-ui 内部 DOM/CSS 由库维护；宿主只使用 appearance、NodePresentation、toolbarOptions.variant 和公开 CSS 变量；移动端正文切换订阅 `VFS_DOM_EVENTS.resourceActivated`，不依赖内部类名或模拟点击。
- 独立库（dream-ui、kanban-ui、libraries/mail、digital-twin-ui）只按需装配，业务规则归各库；app-shell 的对应目录仅做端口适配。
- 文件工作台经 `@nestos/app-shell/editor-connector` 复用编辑器装配；保存、版本核对、文档恢复和授权归宿主。
- 项目收藏只做端口适配（`project-favorites.ts` 翻译 `resolveBrowserTarget`）；远程命令由 cells 能力声明控制。

## 目录

```
src/ index.ts(initApp/AppOptions/AppHandle) bootstrap.ts(initApp + EditorFactory 表) ThemeService.ts types.ts
workspaces/(WorkspaceConfig 常量、module.ts 资源释放、hitl-bridge) browser/ core/Workbench.ts lifecycle/
projects/(createProjectModule、SessionWorkbench) toolbox/ configuration/ navigation/ files/ config/(FILE_REGISTRY)
persistence/(vfs-json-store、vfs-ui-state-store -> etc:/ui/<scope>.ui.json) styles/workspace.css
```

`bootstrap.ts` 按 `WorkspaceConfig.type`（standard/settings/chat/agent/skills/flows，缺省 standard）经 `EditorFactory` 表选编辑器，`editorFactoryMap` 把 `FILE_REGISTRY.editorType` 映射到工厂；不再有 `WorkspaceStrategy` 类。bootstrap 只消费 `createProjectModule`/`createToolboxModule` 返回的统一 WorkspaceModule 能力，不用具体类 instanceof；模块销毁同时释放目录投影与事件订阅。

## 生命周期与恢复

- `loadWorkspace()` 并发去重（`pendingLoads`）。最新导航代次决定正文打开，隐藏模块不能改写 URL；失败局部重试，部分初始化资源由独立 cleanupGroup 释放。不预热或恢复未打开工作区。
- 路由为 hash URL（`#/<slug>/<resourceId>`），经 `history.pushState/replaceState` 写入，监听 `popstate` + `NAVIGATION_EVENTS.NAVIGATE`。返回策略统一在 `navigation/page-history`：打开目标前经 `onBeforeNavigate` 记录离开页 mobileView 与 scope，不由当前文件目录推断。
- 普通模块切换不以保存的 activeId/selectedItemIds 导航；URL 指定资源与已有活动页优先。顶层导航或开始页进入工作台显示所有项目，不恢复缓存项目/会话；创建项目、导入只刷新列表，不自动打开。
- onWorkspaceMounted/Ready/SidebarInteractive 报告局部阶段，onEditorReady 依据模块打开 Promise，不使用 DOM 挂载超时判断。启动只等待主题和当前工作区；MDX、MentionPlugin、OCR、设置端口等延迟加载（`browser/lazy-mdx.ts`、`lifecycle/lazy-resource`），侧栏数据与正文编辑器不共用启动静态模块图。
- 恢复：WorkspaceController 适配必须透传 `captureRecovery/restoreRecovery/suspendForRecovery/assertRecovery`；`openResource` 等待 `editorLifecycle.whenReady`；只有 restoreRecovery 成功才消费快照；失败分别报告 `RECOVERY_RESTORE_INCOMPLETE` 与原错误，不误报不支持。`browser/file-recovery` 副本仅在后端确认保存后清除，按原文摘要核对，冲突保留副本并只读，不自动覆盖。
- 标签关闭先完成保存与受管视图释放，失败保留编辑器及文件租约；固定/已编辑/含草稿或待核对操作的窗口不被自动回收。`WorkbenchTabs` 保留每个标签的编辑器 DOM。
- 隐藏的本地/原生会话暂停订阅、任务附着与 Flow 轮询，重新激活读取当前快照；只分离观察，不取消后端任务。
- 异步结果（收藏解析、远程探测、刷新、目录读取）按请求代次丢弃过期响应，不得覆盖新页面。`lifecycle/view-refresh` 拥有刷新合并与失败重试；隐藏目录不读取、不刷新。
- UI 文档写入合并、去重，后端完成 upsert，flush 失败保留待写内容；`ThemeService` 管理 `data-theme`，偏好存 `etc:/ui/theme.json`。

## 会话、草稿与项目

- 聊天冷启动经 `backend.openView`/`backend.workbenchView`，`lifecycle/opened-view` 投影远程观察；装配期间按成对 Session 快照/游标过滤重复增量，不用更晚游标过滤较早快照。连接观察只提交兴趣集合，不拥有轮询。
- 从文件发起聊天只准备引用文本并调用 `backend.createSessionDraft`，成功后导航，前端不组合创建与持久草稿写入。草稿切换项目经宿主 move 迁移原身份、标题、正文、附件，目标已有草稿时拒绝覆盖；首次提交后固定项目与标题。
- `SessionDraftPreferences` 转交不透明设置，SessionWorkbench 不解释聊天配置字段，目标编辑器负责合法性过滤并持久化；目标已有正文、附件和 UUID 不被源草稿覆盖。
- 会话「更多」菜单展开信息才读取最新元数据，在途读取去重，失败在面板内提示，关闭后丢弃迟到结果。
- 项目同步（`projects/sync`）命令交给 ProjectSyncService，面板不直接访问 HTTP/SeqFile，不把无在途操作显示为已同步；冲突先生成新预览再确认。Memory 管理使用固定 Session controls，冲突保留草稿，不直接修改 SeqFile。
- 笔记启用挖空复习仅在 `WS_NOTES.plugins`；工具箱不预设业务 Flow ID，技能文件系统与默认分组归后端 configuration。

## 运行与测试

```bash
pnpm --filter @nestos/app-shell test   # vitest；另有 test:watch
```

DOM/恢复回归在 `ui/app-shell/tests/`（含 `http-toolbox-recovery.test.ts` 真实 HTTPS 重启）。改动启动、读取、订阅、RPC、存储或恢复须运行 `pnpm test:performance ui`。
