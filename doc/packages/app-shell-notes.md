# app-shell 历史实现说明

项目草稿首包中的配置由项目选择器和编辑器共享。缺少首包配置时，两者共用一个 readProjectDraftConfiguration 请求。重新激活时核对最新配置，切换执行器时仅按需读取相应模型。

远程项目草稿恢复时并行核对草稿与执行器配置。视图未激活时禁用发送，恢复失败提供重新读取入口。恢复不重放点击。草稿执行器通过 projectDraftProfiles 一次查询，宿主在授权范围内打开、读取并关闭 Harness。

打开未加载的会话或切换到未加载的普通资源标签时显示加载状态。等待 2 秒后提示仍在读取，会话提供重新读取入口。切换目标会撤销旧提示与旧读取，已保留的编辑器直接复用。

> 按需阅读：从 [ui/app-shell/AGENTS.md](../../ui/app-shell/AGENTS.md) 精简而来的完整实现细节（原文保留）。永久约束以 AGENTS.md 为准；修改对应功能前读取。


Dream 页面、历史日历与样式由 `@nestos/dream-ui` 提供。app-shell 的 dream/ 只负责按需装配已授权的服务、文案和导航。

Kanban UI、模板与样式位于独立库 `@nestos/kanban-ui`、`@nestos/kanban-ui/style.css`；本包 kanban/ 装配共享 vfs-ui 侧栏，并注入文案、公共图标、日志、路由和激活事件。配置按实例传入，不使用全局宿主配置。Kanban 执行展示以工作项绑定的 Session 为单位，通过应用 queryActivity/executionSession 读取；界面不枚举内部 Task，也不以已认领、普通关联会话或最近活动代替真实运行状态。卡片显示会话摘要，详情提供绑定、历史与跳转；执行筛选由后端先过滤后分页。可见且无草稿时每 15 秒补读，隐藏/操作中暂停，销毁注销；失败保留绑定及具体安全错误码。

看板通过独立 UI 的 mountTitleBar 插槽复用 WorkbenchTabs：手机返回列表按钮、向上和窗口清单与会话使用相同实现；标记 embedded 隐藏重复的宿主返回行。工作区通过 vfs-ui 的 createVFSNavigation 共享一份看板侧栏，复用已准备的 catalog 快照并通过 setItems 更新逻辑资源，不创建重复的文件正文；删除经 vfs-ui 的预检和单次确认进入后端生命周期，不直接删除存储文件。每个已打开资源独立持有正文 UI、筛选、滚动和未保存表单；隐藏页暂停活动读取，关闭脏页拒绝丢弃。向上从事项/记录回到所属看板，从看板回到看板目录，目录隐藏向上。原生独立 Kanban UI 不依赖宿主窗口模型。

桌面文件标签的当前项使用顶部 3px 强调色指示条、主题适配的强调色背景和加粗标题；悬停不覆盖当前项标识。键盘焦点保持独立轮廓，Windows forced-colors 模式使用系统色边框和轮廓辨识当前项，不依赖背景色。未保存状态继续使用独立圆点。

用户事件由 lifecycle/application-events 装配每浏览器独立游标；baseline 在工作区快照加载前获取，首屏后补读。事件仅使对应工作区快照失效，不重放命令、不标记通知已读；隐藏视图记 dirty，重新显示时刷新原目录/导航并保留编辑器草稿。焦点、在线、可见性恢复及可见窗口低频核对补偿漏提示，恢复替换 View 和销毁必须关闭 feed。新工作区装配期间的事件用 generation 补一次失效标记。

工作台侧栏头部将项目快速切换器与页签并排，窄侧栏自动分行。长项目名在按钮内省略，在选择弹窗完整显示。未保存偏好时默认进入「标签」，通过「标签／项目／智能体」文字页签切换，各自列表独占可用高度，保留 DOM、搜索、滚动与项目上下文；切换不导航正文。「标签」视图在提供文件浏览端口时开放「文件」分段及菜单「浏览项目文件」，可在视图内直接钻入项目目录及子目录、创建文件或目录、向当前目录单选或多选上传文件并给文件打标。上传不覆盖同名文件，逐项处理后汇总结果并原地刷新。标签文件列表与右侧文件目录页共用粘贴入口，聚焦目录后粘贴须先确认目标和名称，缺少事件或文件时分别提示，输入框保留原生粘贴行为，剪贴板图像转为白底 JPG。智能体列表复用 vfs-ui Drawer，搜索只过滤自己的列表。智能体首次选中才加载现有配置服务，隐藏后只记录变化；支持名称/说明/来源过滤、创建、配置和本地智能体快捷新会话，远程项打开原有详情与项目入口。快捷启动保留项目已有草稿和附件，只显式切换智能体，不提前转正或发送。工具箱在存在工作台时隐藏智能体常驻分类和全部列表中的智能体分组，保留配置编辑及旧链接；工具箱「Cells」列表展示各节点关联的用户摘要与连接状态，支持启用、停用和刷新连接，并在节点详情中管理该节点的关联用户项目权限。

工作台、工具箱及文件工作区通过应用作用域 WorkbenchWindows 汇总窗口元数据、搜索、固定和批量关闭；跨区域切换沿用原路由与编辑器，标签 ID 仍由各工作区持有。当前工作区的窗口列表使用一个 Drawer，由侧栏标题和编辑器标题中的窗口按钮打开弹层；平时放在隐藏宿主内，不常驻占据侧栏高度，关闭后归还原宿主、保留查询并恢复发起按钮焦点；搜索不改变标签身份或编辑器生命周期。WorkbenchSidebar 通过 sidebarView 保存当前页签，兼容旧版上下分区状态但不再恢复折叠或分区高度；项目视图隐藏时暂停导航读取与观察，重新显示再同步变化。布局不读取 vfs-ui 内部 DOM，搜索和动作实现不进入通用布局。

SessionWorkbench 统一项目草稿、智能体快捷入口和原生新会话入口。持久接纳后原地更新 WorkbenchTab 的路由、标题与图标，保留面板和编辑器；conversationId 独立保存 UUID，不随标题或 native ID 改变。宿主用同一 mount 构造正式控制器，绑定完成前不切标签；隐藏确认不抢当前视图，丢弃和外部替换同步新草稿身份。原生 UUID 映射及 journal 归 app-core，UI 不复制原生历史。

应用启动引导 + UI 路由 + UI 装配。`initApp()` 是唯一顶层初始化函数。

工具箱「工具」分类与工具详情通过 ToolPackagesDialog 仅展示宿主可信工具包、个人配置、账号和包自带的配套流程资源，不枚举或检查全部工作流。注册只把 catalog 声明的工具身份交给 toolPackages.ensure，不接受路径、命令或任意安装来源；缺包显示待宿主安装。单个可独立调用的工作流详情通过 inspectDependencies 打开依赖弹窗，调用 ApplicationBackend.flowInstallations.check/ensure，只检查该工作流已保存定义；分别展示 missingTools、needsConfiguration、failed 与 ready，准备依赖不执行工作流，关闭后忽略迟到响应。内部定义不提供独立依赖入口，后台列表按 exposure 筛选，但工具卸载引用保护仍覆盖全部定义。

本地会话通过 `EditorOptions.mountMoreMenu` 将会话信息与归属动作挂入聊天标题栏共用的更多菜单；不再增加正文上方的会话工具栏。关联会话不继承聊天历史，创建动作只在菜单中显示。项目侧栏直接合并各来源最近 15 条会话及父关系，超过后由“更多会话”打开右侧每页 50 条的列表；不在侧栏展开更多，不保留 harness 分组层级。后端负责有界合并、分页及能力声明，UI 使用来源图标、标题栏来源标识和规范资源跳转；容器行别名不得改变 Session/native 会话身份。

进入项目侧栏的「文件」页签时，直接展示文件根目录的前 10 个直属条目。根目录和展开的子目录复用有界文件预览，筛选、排序后读取最多 11 项来判断是否显示「更多文件」。该入口按对应目录路径打开右侧完整列表。

桌面项目归属作为 WorkbenchTabs 的只读 context 与资源名同行显示，不拼入 title、重命名输入或持久文件名，不另占正文一行。小屏聊天通过 `mountCompactNavigation` 合并返回、项目名、标题与已打开入口；编辑器以公开 `data-editor-mobile-navigation="embedded"` 标记接管导航，mobile-workspace-view 只检查当前标签，隐藏宿主重复返回栏、标签行及项目说明。目录页使用 compactNavigation 呈现路径；文件编辑器通过 mountWindowList 把窗口入口注入已有标题栏，并由适配层声明内嵌导航，不额外叠加宿主标题栏。小屏隐藏独立返回栏和桌面标签行；侧栏面板图标、标题和窗口清单入口同一行，Web/httpd 不分叉。移动正文切换消费标签显式的 opening/active/empty 与激活代次；打开资源后不会因等待保存、空标签或正文挂载而退回列表，深链从装配时就进入正文，用户返回列表后的普通内容更新不会抢回正文。已打开面板从顶部展开，借用原列表，关闭后归还侧栏，不克隆编辑器或丢弃草稿。手机窗口清单打开时，窗口面板位于上方，真实程序 nav 独立位于屏幕下方，不放入窗口条目、搜索或选择范围；两者在同一模态作用域内保持底部导航可操作，关闭或切到桌面宽度时归还原 nav 节点。电脑窗口清单不挂载 nav，保留程序原导航位置。窗口列表用标题和项目/目录两层信息区分同名项，支持名称、项目和路径筛选；位置作为展示元数据保存，不拼入资源名或资源 ID，移动/重命名文件后更新；旧版窗口记录只在打开列表时经 describe 补齐位置，不打开后台编辑器，路由或位置元数据版本变化后丢弃迟到结果。手机标题栏使用返回图标并返回站内前一页面，桌面仍使用侧栏图标。资源导航 push 历史、初始装配和规范路径校正 replace；popstate 回放不能追加历史。直接打开的首个页面没有站内历史时才回到列表。mobile-viewport 随可视视口更新应用高度并在销毁时解绑；mobile-shell-state 将当前活动布局的 detail/embedded 与输入焦点投影到 body[data-mobile-navigation]，不依赖 CSS :has()；小屏聊天正文据此收起全局底部导航，返回列表恢复，保留底部安全区；列表导航高 56px，按钮点按高度 48px。其他编辑器输入焦点通过公开 data-editor-composing 标记收起导航，不读取隐藏工作区状态。

工具箱新建弹窗先选择添加类型，再填写对应参数；完整保留原有可创建类型，当前分类不删减 MCP 等选项，模型相关类型显示为「模型服务商」和「模型连接」。服务商名称使用单一可搜索、可输入字段，不另设配置名称；选择列表预设或输入其精确名称时，自动使用该预设及其名称，列表外输入作为自定义服务商名称。预设元数据来自 ToolboxResources.providerTemplates；提交对应预设 ID 与名称，由后端初始化配置，前端不复制厂商目录或凭据。已有服务商预设标记「已添加」并禁选，名称输入也校验重复；后端最终核对预设稳定 ID 和归一化名称，重复创建不得覆盖配置。自定义服务商从空白配置开始，新建不自动验证。新服务商/连接创建后在同一弹窗内复用原编辑器继续配置，连接引导也仅在弹窗内装配；工具栏、菜单及已有详情页保持原样。编辑器 form 与创建 form 为兄弟节点，完成前提交待保存配置，失败保留弹窗；创建成功后的加载失败不重复创建，日志区分阶段并保留安全错误分类。

工具箱模型抽屉优先展示默认连接所在 Provider，并显示默认标识及实际就绪状态；其余抽屉/连接按就绪、待配置、停用排序，Provider 设置行保持首位。搜索匹配显示名称与可搜索文本，匹配子项时展开所属抽屉，资源 ID 不随排序改变。智能体与抽屉按最近成功提交排序，时间通过宿主 `ExecutorUsage` 保存到 UI 文档 `nestos_executor_usage_v1`，不改写 Agent 配置时间；聊天与工具箱延迟读取并共享该端口。
工具箱能力筛选通过折叠标签按钮组合现有 tag: 查询，与名称搜索同时匹配，多标签取交集；手机按钮至少 44px。后端按 Provider 模型目录及 Connection 实际档位投影 capabilityTags；图像生成和 TTS 必须有明确 operation 与受支持适配器，不能用名称、audio 输入或分类猜测。标签不代表凭据就绪，媒体连接不再被误判为缺少聊天模型。前端只翻译能力名，不持久化自动派生标签，不按具体工具或厂商分支。
项目会话通过 `onStartConversationDraft` 请求切换执行方式；宿主定位同一项目的草稿，将输入和附件交给 appendDraft。已有草稿追加内容，接收编辑器身份变化后不再写入；不迁移原生历史、不发送输入、不取消原任务。模型和助手的下一轮选择仍由原会话编辑器管理。
平台无关的 Session/Kernel 组合位于 backend/app-core；app-shell 只通过 shared/app-contracts 接收服务，不导入 app-core。UI 仅消费 ApplicationServices/ApplicationBackend；应用操作异步，宿主内部构造契约不进入 UI。本地与 HTTP 宿主共用 initApp。

peerDependencies: `@nestos/{app-settings,common,driver-llm,llm-session,durable-kernel,kernel-adapters,mdxeditor,vfs-ui,vfs-core,ui-common}`

项目侧栏和目录页复用创建链：新建文件后先激活编辑标签，已打开的父目录在后台定向刷新，侧栏消费创建事件；新建目录继续刷新并打开父目录。创建成功但打开失败时保留已创建路径和名称，重试只打开；后台刷新失败独立诊断并保留手工刷新入口。

项目目录页搜索默认文件名、会话页默认会话名，复用 ProjectSearchPanel 的异步查询与生命周期；内容和仅用户提问显式切换。目录分页游标不能限制搜索，通用 DirectoryList 通过插槽接入，不包含后端或 harness 分支。

项目/全部项目目录优先消费 SessionBrowserPort.readDirectory 的聚合读模型，标题、动作和搜索共用同一项目归属，导航复用准备结果。目录种子只按当前文件视图 revision 使用，变更事件、过期结果和显式刷新仍回到实时端口；不要用长期缓存掩盖授权或数据变化。目录页的四类结构事件使用单一 onAny 并在本地过滤。

## Architecture

```
src/
├── index.ts              ← 导出 initApp() + AppOptions/AppHandle 等类型
├── bootstrap.ts          ← initApp() 主函数 + 编辑器工厂表 (factories / editorFactoryMap)
├── ThemeService.ts       ← 主题管理 (data-theme attribute + system/os 检测)
├── types.ts              ← AppOptions, AppHandle, WorkspaceConfig, AppUI
├── workspaces/
│   ├── index.ts          ← 预定义 WorkspaceConfig 常量 (WS_SETTINGS/WS_CHAT/WS_AGENTS/WS_SKILLS/WS_FLOWS…)
│   ├── module.ts         ← 工作区能力、路由恢复、模块资源统一释放
│   └── hitl-bridge.ts    ← Session 等待输入状态适配
├── browser/             ← 文件浏览器与编辑器装配、媒体预览、mention/元数据策略
├── core/
│   └── Workbench.ts          ← 通用工作区控制器
├── lifecycle/            ← 可替换视图读取与订阅释放机制（不含业务策略）
├── projects/             ← createProjectModule、SessionWorkbench、project-favorites（收藏端口适配）、
│                            单侧栏项目导航与归档目标适配
├── toolbox/              ← 工具箱模块入口、分类/分组显示、编辑器装配
├── configuration/        ← 删除影响确认（调用 app-core 的共享命令）
├── navigation/           ← URL 适配与移动端切换
├── files/                ← 本包 UI 实现（兼容 re-export shim 已于 2026-09-11 全部删除）
│   ├── mount-dialog.ts       宿主目录挂载对话框
│   └── localize-mount-error.ts 把 app-core 结构化错误映射为 i18n 文案
├── config/               ← file-registry.ts (FILE_REGISTRY) + templates.ts
├── persistence/
│   ├── vfs-json-store.ts     ← 串行化的 etc:/ui JSON 文档存储
│   └── vfs-ui-state-store.ts ← VfsUIPersistence：浏览器 UI 快照落到 etc:/ui/<scope>.ui.json
└── styles/workspace.css
```

## 工作区策略

不再有 `WorkspaceStrategy` 类；`bootstrap.ts` 用 `EditorFactory` 表按 `WorkspaceConfig.type` 选择编辑器：

```typescript
// bootstrap.ts
const factories: Record<string, EditorFactory> = {
    standard: defaultEditorFactory, agent: defaultEditorFactory,
    settings: settingsFactory, chat: llmFactory, skills: skillsFactory, flows: flowsFactory,
};
const strategyType = wsConfig.type ?? 'standard';
const factory = factories[strategyType] ?? defaultEditorFactory;
```

`editorFactoryMap` 另行把 `FILE_REGISTRY` 的 `editorType`（`'agent'` / `'flow'`）映射到对应编辑器工厂。

## WorkspaceConfig 速查

| 关键字段 | 说明 |
|---|---|
| `type` | `'standard'` / `'settings'` / `'chat'` / `'agent'` / `'skills'` / `'flows'` |
| `fileCreation` | 即时创建文件配置 (label/title/content/startupFileName) |
| `showFileExtensions` | 外部文件系统挂载设为 true |

详情: [启动流程 + 配置](../../ui/app-shell/doc/bootstrap-details.md)

## Conventions

- `initApp()` 是唯一 UI 装配点 — VFS/LLM/Kernel 由宿主调用 `app-core` 的 `createApplicationRuntime()` 装配，UI 只接收 `services` 和 `backend`，编辑器/Flow 菜单/LLM 设置编辑器经 `AppOptions.ui` 注入
- 项目收藏只做端口适配：`project-favorites.ts` 把 `resolveBrowserTarget` 路由翻译成 `ProjectFavorites` 命令。远程命令由 cells 能力声明控制，工作台不提供启用/禁用开关。
- 项目范围选择复用 vfs-ui 的 ScopeSelector；导入导出通过 toolbarOptions.definitions 统一按钮、菜单、图标与异步执行，工作台只注入业务命令和目标策略。
- 通用 Workbench 保留 vfs-ui 默认的创建文件、创建目录按钮，并透传宿主 toolbarOptions；项目侧栏的精简操作只由 ProjectNavigation 配置，不影响其他模块。
- 普通工作区侧栏通过 toolbarOptions.root 在刷新按钮前显示 `/` 根目录入口，不再为工作区名称单独增加一行目录按钮。
- 普通工作区侧栏标题只显示模块名，不拼接「资源浏览」等前缀；未提供模块名时回退到「项目」页签文案。内层重复标题仍通过 appearance.showTitle 隐藏；手机/触屏的导入导出由 vfs-ui 移入更多菜单并保留原动作状态，项目选择框保持自定义布局。
- vfs-ui 内部 DOM/CSS 由库维护；宿主只使用 appearance、NodePresentation、toolbarOptions.variant 和公开 CSS 变量。移动端正文切换订阅 VFS_DOM_EVENTS.resourceActivated，不能依赖内部类名或模拟点击。
- 项目进入文件复用单侧栏；`ProjectNavigation` 投影当前项目目录、收藏与会话，目录详情和编辑标签位于 `workbench/`。`ProjectFileView` 只保留收藏导航的选择兼容提示；收藏解析在 `openFavorite` 完成。
- `WorkbenchTabs` 保留每个标签的编辑器 DOM；修改将预览转为保持打开，固定标签受批量关闭保护。`WorkbenchSidebar` 管理互斥导航视图、窗口入口与可访问宽度分隔线；普通单视图工作区只显示标题，布局/非预览标签通过宿主 workbenchPort 存到 etc:/ui。关闭先完成保存，失败保留编辑器及文件租约。
- `WorkbenchTabs` 通过 ui-common 的 `createWindowTab` 渲染窗口元素。该控件只投影窗口 ID 和显示状态，并发出按钮及指针交互。总管入口直接打开受保护的总管项目，使用 `SessionWorkbench` 的窗口、侧栏与文件、梦境和蜂群入口。管理会话由授权端口创建和打开，兼容已有会话链接。标签关闭先完成编辑保存和受管视图释放，权限撤销移除窗口。窗口注册与固定记录仍由 workbench 协调。
- 笔记和工作台分别启用 `notebook` 与 `workbench` 默认窗口。工作台仅复用真实资源的窗口身份，不创建或恢复空白占位窗口。两个工作区各按最近访问顺序保留 4 个未修改、未固定的文件。工作台的正式会话与蜂群共用 5 个最近窗口的额度。已编辑、已固定、含草稿或待核对操作的窗口不占额度。目标窗口就绪后使用原关闭流程释放最久未访问的编辑视图。固定后的窗口 ID 按文件目录和名称生成，同名时用完整路由区分。窗口列表、历史、快照和书签使用资源路由定位，打开会话沿用独立标签与会话身份。
- 默认入口可以在还有资源窗口时关闭，且不立即重建。关闭最后一个窗口后回到默认入口。默认入口不提供最大化或批量关闭选择。
- 项目与工具箱分别通过 `createProjectModule` / `createToolboxModule` 装配，返回统一 WorkspaceModule；bootstrap 只消费工作区能力，不用具体工作台类做 instanceof 判断。模块销毁同时释放目录投影和事件订阅，动态移除与应用退出共用一次释放。
- `loadWorkspace()` 包含去重 — 并发加载同一工作区共享同一个 Promise (`pendingLoads`)
- 正常 Web/HTTP/Tauri 入口启用 startPage，默认 #/start；显式深链和旧别名保留。onShellReady 在路由绑定后关闭全局提示，不等待工作区加载。工作区和资源加载分开，最新导航代次决定正文打开，隐藏模块不能改写 URL；失败局部重试，部分初始化资源由独立 cleanupGroup 释放。
- 普通模块切换不以保存的 activeId/selectedItemIds 导航。未指定正文时默认显示侧栏，不自动打开第一条记录。显式深链直接打开正文。vfs-ui 只提供当前投影的资源与选中态能力。顶层导航或开始页进入工作台时显示所有项目，不恢复缓存项目/会话；其他已缓存模块保留当前编辑器。项目行单击只选择，双击、Enter、菜单“进入项目”、项目切换器或显式 URL 才进入项目。创建项目、导入完成只刷新列表，不自动打开结果。所有项目只显示新建项目，项目内只显示新建会话，不提供项目嵌套入口。onWorkspaceMounted/onWorkspaceReady/onSidebarInteractive 报告局部阶段，onEditorReady 根据模块打开操作的 Promise 报告，不参与全局提示或使用 DOM 挂载超时判断。
- 挖空复习（`cloze:cloze` → `cloze:memory`）只在 `WS_NOTES.plugins` 默认开启，其他工作区保持纯编辑；复习状态由 mdx-adapter 落到 `/.nestos/cloze/<文档路径>.seq`，笔记的 `.mind` 文件按 `FILE_REGISTRY.contentFormat` 以 Markdown 打开。
- MDX 默认编辑器经 `browser/lazy-mdx.ts` 延迟导入；标准工作区的 MentionPlugin 也只在打开正文时加载。侧栏数据与正文编辑器不能共用启动时的静态模块图。
- 普通文档启动只等待主题和当前工作区。configuration/settings-access 在首次打开设置编辑器时获取已就绪后端端口，导航目录纯本地；OCR、恢复能力、聊天控制随工作台装配，Flow 模板由后端按回执安装。lifecycle/lazy-resource 负责共享创建、失败重试和关闭时等待释放，不承载业务策略；空输入框订阅不能触发 OCR 加载。
- 路由基于 hash URL (`#/<slug>/<resourceId>`)，由 `history.pushState/replaceState` 写入，监听 `popstate` + `NAVIGATION_EVENTS.NAVIGATE`
- `ThemeService` 管理 `<html>` 的 `data-theme` attribute，监听 `app:theme-change` 事件，偏好持久化到 `etc:/ui/theme.json`；`AppHandle.setTheme(mode)` 切换主题

运行: `pnpm --filter @nestos/app-shell test`（vitest，另有 `test:watch`）

Files 页打开记忆管理时才加载对话框和专用样式，使用固定 Session controls；冲突保留草稿并支持比较最新版本后显式重提。memory-sharing-dialog 经宿主 controls 管理资源、授权与审计，不从 UI 直接修改 SeqFile。

- 项目导航的纯列表展示策略位于 `projects/navigation-policy.ts`。异步收藏解析/远程探测属于导航请求，过期结果不得覆盖新的页面。

- `projects/sync` 提供项目同步菜单、预览与状态 UI；命令交给 ProjectSyncService，首次绑定经 AppOptions.projectSyncSetup 注入。面板不直接访问 HTTP 或 SeqFile，不把无在途操作显示为已同步；冲突选侧先生成新预览再确认执行。工作台点击同步操作时才加载预览界面。加载完成前关闭工作台不会发起预览。
- `showProjectSyncSetup` 通过注入端口列出服务器的同步项目目录或新建目录；切换服务器使原列表失效。目录探测可关闭面板，绑定提交仍保存恢复依据；同步目录不是 export 路径。

- `digital-twin/` 按需装配 `@nestos/digital-twin-ui` 的工作台和来源对话框。来源菜单将项目与远程会话路由转换成稳定来源身份。工作台由宿主注入侧栏展示、助手快捷项和工具箱表单。多个页面共享按需打开的工具箱视图和订阅，关闭工作区时统一释放。扫描规则、知识审核和页面恢复归[数字分身界面](../../ui/digital-twin-ui/AGENTS.md)。

- 前端禁止引用 app-core，包括类型导入；应用服务接口从 shared/app-contracts 的 services 子入口通过 import type 引用。`pnpm modules:check` 与 `pnpm modules:buildcheck` 验证完整源码和构建图，见 [前后端模块边界](../../doc/design/frontend-backend-modules.md)。

- 工作台初始聊天控制与导航由 backend.workbenchView 返回；冷启动传 initialSessionId 并消费一次 initialSession，其他切换经 openSessionView 准备，旧编辑器保存后 activate 返回初始快照。缓存编辑器重新激活绑定，文件租约随标签释放。连接观察只提交兴趣集合，不拥有轮询或后台任务。聊天深链的主题、侧栏、标签和执行器记录在首次读取前合并预取，新写入优先；UI 文档写入合并、去重，后端完成 upsert，flush 失败保留待写内容。

- 普通模块通过 backend.navigationView 聚合首层与不透明 UI 文档；外部注入来源、设置/Flow/Skill 保持各自端口，独立读取并行。browser/initial-directory 只消费一次元数据，已有事件订阅使快照失效，不干预写操作与版本回调。普通侧栏 deferExpansion，首次只展示首层；切回在事件标脏、挂载身份变化或 15 秒到期后刷新。工作台保留隐藏期间的 refreshSources 并合并刷新。
- 不预热或恢复未打开工作区。显式文件/会话深链只准备当前正文能力；WorkspaceController.setNavigationVisible 由实际活动工作区、手机列表/正文模式与侧栏折叠状态驱动。隐藏目录不读取、不刷新状态；可见目录独立失败与重试，不阻塞或替换正文。

- 工具箱启动消费 backend.toolboxView 的 initial 导航快照，刷新只调用 resources.navigation；外部业务 Flow 及其分组由用户导入或宿主显式注入，UI 不预设业务 Flow ID；技能文件系统、默认工具分类与分组扫描归后端 configuration。browser/directory-snapshot 是通用一次性读取适配，事件或版本变化后回到实时端口。目录面包屑由前端生成路由标签并复用 openResource 同步侧栏，缓存目录重新激活也须同步选择。

- 工具箱恢复时 openResource 等待 editorLifecycle.whenReady 后才完成，恢复断言不能在表单挂载前运行。WorkbenchTabs 同时处理快照先到和编辑器先挂载两种顺序；只有 restoreRecovery 成功才消费快照。未完成挂载与具体恢复失败分别报告 RECOVERY_RESTORE_INCOMPLETE 和原错误，不误报为不支持恢复。真实 HTTPS 重启回归见 tests/http-toolbox-recovery.test.ts。

- 普通 Workbench 的 WorkspaceController 适配必须透传 captureRecovery/restoreRecovery/suspendForRecovery/assertRecovery；不能只保留导航方法，否则设置和文件页会在工作区层误报不支持恢复。模型默认页与工具箱页都通过真实 HTTPS 重启回归。
- 技能文件系统端口通过 lazyResource 共享请求并允许失败重试，后端拥有其释放职责。宿主文件类型的 contentFormat 独立于 editorType，未声明时按扩展名回退；项目目录标签和目标只由 directoryBreadcrumbs 解析。

- 普通文件按路径直接打开，不经过目录 selectPath；恢复标签仅保留入口，后台补载目录不重新创建编辑器。隐藏本地/原生会话暂停视图订阅、任务附着和 Flow 面板轮询，重新激活读取当前快照；只分离观察，不取消后端任务。
- 手机恢复当前 URL 时以导航目标维持正文，`data-workspace-opening` 覆盖编辑器尚未挂载的阶段；内嵌导航未就绪时使用 pending 呈现，隐藏中间窗口栏。共享 HTML 的 `data-app-starting` 在首个有效导航完成或失败后释放，避免冷重载先显示全局导航；普通 SSE 重连复用当前 DOM，不改变路由。
- browser/file-recovery 为普通、项目与 Session 文件保存独立于 HTTP 的恢复副本：小文本用 sessionStorage，大文本用 IndexedDB，按标签页与稳定资源身份隔离。只在后端确认保存后清除；重载时按原文摘要核对，冲突或权限变化保留副本并暂时只读，不自动覆盖；存储失败保留编辑器并阻止无保护退出。该副本不是 UI 偏好或后端数据真相，不扫描其他文件。

- 项目侧栏消费 ProjectService.navigation 的聚合结果，按后端提供的不透明 loadPaths 调用 vfs-ui.loadDirectory，按 navigationTransparent 元数据展开分组内容，不解释存储目录名。手动刷新等待异步 invalidateNavigation 确认后再刷新列表；正文编辑器与草稿不随刷新重建。草稿提升通知只刷新当前可见且无未保存输入的草稿，隐藏草稿在重新激活时检查持久提升回执并换用新控制端口。
- lifecycle/view-refresh 拥有刷新合并、顺序、隐藏标脏与失败重试状态；SessionTaskView 拥有任务详情与分页展示，消费后端 sessionTasks/taskDetails/taskEvents，不枚举内核会话。从文件发起聊天只准备引用文本并调用 backend.createSessionDraft，成功后导航，不在前端组合创建与持久草稿写入。

- 组合根将 backend.taskAttachment 注入聊天工厂的可选 readTaskAttachment 回调；OCR 的多个 UI 消费者共享一个 Agent 配置源订阅。

- 会话“更多”菜单打开时只展示已有会话信息；展开“会话信息”才读取最新元数据，同一面板的在途读取去重。读取失败保留时间和菜单动作，在该面板内提示并允许重新展开重试，不向 ChatInput 下方追加工作台错误；关闭编辑器后丢弃迟到结果。回归见 session-toolbar。

- 聊天冷启动通过 backend.openView 打开当前目标；lifecycle/opened-view 将一个远程观察投影为组件的本地订阅，并一次消费恢复/Flow/Skill 初始值。装配期间以已安装快照水位过滤重复流式增量；切换已有编辑器仍保存后激活。普通模块不预开聊天资源。

- 宿主可以通过 AppOptions.initialView 传入已打开且已观察的视图；HTTP 的初始观察为本地适配。装配期间读取成对的 Session 快照/游标，不能拿更晚的事件游标过滤较早快照。startup 子入口只提供纯路由与初始文档策略，不加载 DOM Shell；首屏骨架随当前导航完成/失败释放。
- 初始连接兴趣按 revision 合并，过期响应不能更新去重状态；在途或失败更新的集合尚未确认，相同集合也不能提前省略。启动文档列表统一来自 persistence/documents。

项目、全部会话及文件页提供纯图标创建按钮，保留 title/aria-label；文件根目录按后端投影的目录写权限判断创建能力，不以侧栏分组 kind 再次拒绝。新建会话始终打开统一草稿与智能体选择器，远程 harness 作为远程智能体候选。页面搜索框、范围和清除按钮同组；手机端进入搜索时隐藏其他工具栏动作，清除/退出后恢复，点击区域至少 44px。菜单与页面按钮复用相同命令及权限判断。

页面面包屑包含当前目录时不重复显示同名标题，搜索范围由面包屑表达；无查询时隐藏结果区，保留工具栏中的搜索控件。

手机目录页在紧凑导航的侧栏图标与窗口入口之间直接呈现可点击路径，页面正文不重复路径或目录标题；路径只作显示，不改写标签标题或持久文件名。页面与侧栏图标统一 18px，手机按钮保留至少 44px 点击区域，禁止让 SVG 随按钮拉伸。

有面包屑的目录工具栏不再提供上一级按钮；项目更多菜单使用公开 iconOnly/iconHTML 契约，单项资源经 projectItems 保持与侧栏相同的展示类型。手机隐藏侧栏时，页面更多操作仍能解析未加载资源并执行，不能临时唤醒侧栏读取目录。

手机目录工具栏单行排列刷新、搜索框、搜索选项/取消与更多；创建动作在更多中可达。搜索范围使用弹出选择，不常驻宽下拉；退出范围弹层先保留查询，第二次 Escape 才退出搜索。触摸搜索选项时不提前改变按钮位置，避免 focusin 布局变化吞掉点击。

窗口弹层默认展示当前导航模块全部已打开项，显示导航名称、项目与路径，搜索仅过滤已有窗口。弹层必须有受可见视口约束的确定高度，避免 flex 列表收缩为零；全选仅作用于匹配项，固定窗口不参与批量关闭，单个保存失败不阻断其他已选项关闭。文件连接器须透传宿主导航回调，不能覆盖手机返回行为。

页面历史必须在打开目标之前，通过 onBeforeNavigate 记录离开页的 mobileView 与导航 scope；返回侧栏时按模块公开能力恢复该 scope，不能由当前文件所在目录推断。恢复侧栏只取消迟到的定位并恢复范围，不打开父目录、不销毁保留的编辑器；新资源历史使用 detail，确保浏览器 Forward 仍回到正文。

智能体「…」在工作台 @agent/<encoded-id> 标签打开设置。agent-project-preferences 按智能体单独持久化默认项目；通过 EditorOptions.mountSettings 挂载到配置表单。查看会话使用宿主来源过滤并保留文件/收藏夹；项目草稿输入框不展示项目选择，标题栏统一提供所属项目和可编辑草稿标题。当前项目以项目页面/侧栏已进入范围为准；从 Agent 启动按当前项目、Agent 默认项目、全局默认项目预填。普通项目导航保留各项目独立草稿；标题栏切换项目先保存，再通过草稿 move 迁移原身份、标题、正文和附件，目标已有草稿时拒绝覆盖。首次提交开始后固定项目与草稿标题，正式会话使用独立迁移和重命名操作。

输入区项目切换通过 SessionDraftPreferences 转交不透明设置，SessionWorkbench 不解释聊天配置字段；目标编辑器负责合法性过滤并持久化。目标项目已有正文、附件和 UUID 保留，不能用源草稿覆盖。

媒体验证的产品示例统一保存在 src/config/media-probe-examples.json，工具箱 Provider 编辑器（含新建引导）与设置模型用途编辑器共用宿主注入；不将示例混入 Provider 连接配置或 i18n 文案。

HTTP 视图恢复通过 AppHandle.captureRecovery/suspendForRecovery 和工作区恢复端口交接。WorkbenchTabs 按稳定标签 ID 保存全部编辑器与滚动快照，重命名跟随标签对象；后台标签恢复为延迟打开，未消费快照跨再次断线保留。恢复失败不得用空编辑器覆盖副本。文件基于原文摘要恢复，后端已变化时保留可复制的冲突副本；无法安全捕获的编辑器和编辑中弹窗阻止自动重建。恢复销毁不向失效端口保存或重放命令。

模型侧栏通过 NodePresentation.indicators 展示连接实际配置模型的能力图标，独立于用户的标签/徽标显示偏好；按实际图标去重并合并能力说明，label/title 走 i18n，图标来自 common。连接行隐藏重复能力标签，保留筛选元数据。主力及路由模型候选同时显示能力和 USD/百万 token 价格，缺失价格不当作免费，Provider/全局估价不冒充模型价格。

工作台与工具箱使用 vfs-ui navigationHeader 公开插槽统一两行导航：范围与主操作、搜索与筛选。手机基础高度 112px，隐藏重复的导航抽屉标题；能力与搜索选项使用 NavigationFilters，共用手机底部面板与 PC 弹层，已选条件以可移除条目展示。次要工具栏操作移动原按钮到同一个更多菜单，保留权限、待执行状态与委托事件；项目设置、导入导出、删除重试继续使用原用例。

模型连接行只显示名称；实际主力模型与该模型的能力通过 inventory.primaryModel / primaryCapabilityTags 投影到副标题，使用 vfs-ui indicatorPlacement:subtitle 与 muted 展示，宿主不查询库内部 DOM。停用连接仍能编辑，排序在所属服务商末尾；标签筛选沿用全部已配置档位的能力。

LocalSessionActivityView 读取失败保留 Session/Task 刷新意图，经原有 ViewRefresh 调度按 1/2/4/8/15 秒退避重试；隐藏时暂停，销毁取消重试；已删除的身份结束刷新，单个 Task 缺失不阻止其他 Task 投影，暂时读取失败不得丢失最终完成事件。

工作台智能体侧栏的更多菜单复用管理服务提供配置、重命名与删除；重命名只改显示名称，保留 Agent ID，删除前确认且不删除已有会话。远程 Agent 只提供配置入口，不在本地重命名或删除。失败保留列表并显示具体原因，日志只含身份、操作阶段、结果和耗时。正文 `::@` 的默认目标读取来源 Session 分支的目标/Agent，再回退 default；候选可见性由公开目录和 exposure 决定，禁止按测试名称过滤。

工具包面板通过通用 installFlows 安装扩展携带的流程，configuration/tool-connections 渲染外部 Schema 声明的用户连接字段。该表单不包含厂商分支，秘密只提交不回填；授权文件只在本地读取。数字分身仅保留同一表单的快捷入口。

- ToolPackagesDialog 通过通用 ToolPackageInfo.guide 展示包自带的 YAML 指南，注册前后均保留入口；文本/命令转义且不执行，链接仅使用宿主已校验的 HTTPS 地址，刷新保留展开状态。工具详情在父挂载高度内独立滚动，长参数和长指南不得撑出手机视口。

笔记侧栏更多菜单通过通用 toolbar extraItems 打开 `@study` 学习页。Workbench 根据 cloze 工作区配置注入通用 virtualViews，编辑器连接器为虚拟页复用标签与生命周期；虚拟身份不传给 VFS 文件读取；学习页通过通用 virtualViews.preview:false 打开为保留标签，打开原文不会替换学习页，用户仍可主动关闭。StudyView 及队列位于 mdxeditor，NestOS 只装配文档/存储端口。

文件工作台消费 VFS 已提交的移动与重命名事件，按目录前缀同步已打开及待恢复标签的身份、位置、编辑器保存目标和当前路由。目录页原地更新面包屑、条目与刷新目标，保留筛选和滚动；跨移动返回的旧刷新结果或 ENOENT 必须丢弃并读取新路径。当前资源迁移使用 replace 更新历史，不新增导航步骤。

顶部品牌和手机底部导航共用助手入口。有未读数订阅时先显示计数，点击或添加快捷项时再加载对话框和样式。缺少计数订阅的宿主仍通过概览计算徽标。前三项事件来自只读 assistantOverview；等待处理不能被已读代替。快捷项和已读版本保存到用户 UI 文档，沿用项目、草稿、会话和扫描器路由，不在菜单内执行任务。数字分身 workspace 深链保留空间身份并定位规则或运行卡片；详情见 doc/design/assistant-menu.md。

快捷访问与新增表单的项目、项目内会话、扫描器统一使用多词 AND 筛选；关键词是可选的个人快捷项字段，搜索本身不持久化。导航菜单经 assistant-actions 交给助手编辑所选目标，不能误用当前页面；保持原菜单动作并兼容只读目标，重复目标编辑已有快捷项。

学习页新增入口由 StudyHost.creation 注入，创建普通笔记，保存成功保留创建界面并清空已保存内容，保留学习页且不自动打开笔记。顶层默认笔记根，目录行传入授权目录；空白或无 cloze 文件不进入学习清单。AppOptions/WorkbenchConfig.studyGeneration 可注入 prompts/generation 等能力组，宿主负责 AI 执行。生成参考文件只读，保存创建新文件，同名文件不覆盖；同一次提交保留稳定 operationId，清空并新建时才分配新身份。

学习草稿生成默认通过 browser/study-generation 接 ApplicationBackend.generateText；取消显式调用 cancelTextGeneration，不跨 RPC 传 AbortSignal。连接和模型通过 listTextModels 读取，在创建界面显式选择，生成时后端重新校验；配置新窗口完成后可刷新连接；宿主仍可覆盖 studyGeneration。

browser/study-sources 将可引用工作区和项目文件视图适配为独立编辑器的通用来源能力：空范围只投影项目/nav 位置，不打开文件空间；选定来源后才列目录，无关键词仅当前层，有关键词最多两级子目录、20 个目录、50 个结果。多关键词在空间名和路径共同匹配；读取时重验来源、文件类型、隐藏路径和 8 MiB 限制，项目视图用后释放。配置、权限与正文不进入日志。


学习生成的 NestOS 错误码只在 study-generation 适配边界映射为 recovery:pending；核心重试通过 generation.resume 观察原操作。AbortSignal 停止观察，generation.cancel 显式取消对应提交；不再传递 STUDY_DRAFT_SUSPENDED 字符串协议。保存后的 Session 标题更新属于宿主 documentSaved，不进入 StudyCreation 契约，失败不改变文件保存结果。笔记、私密和设置工具栏显式声明三个常用入口，其余动作进入公共更多菜单；extraItems.after 只表达顺序。

桌面 WorkbenchTabs 激活/重新选择文件及 tab 栏尺寸变化时，由 TabBarViewport 在布局后仅横向滚动标签栏，使当前标签进入可见范围；不得用 scrollIntoView 带动正文或祖先滚动。标题/保存状态等后台刷新不强制拉回用户手动浏览的位置；销毁取消动画帧和尺寸观察。手机保留原窗口图标切换及隐藏 tab 栏规则。

项目设置按捕获的 projectId 打开：工作台标题按钮、标题“…”及项目条目菜单复用同一入口，远程项目不得读取 personal() 代替当前项目。设置显示只读 ID、可编辑名称及本项目环境；全局默认项目选择只在未选中项目时打开。本地环境使用后端 CAS，远程环境沿节点协议，能力或读取失败仅禁用环境部分并保留具体错误。

项目右键菜单使用单列图标加文字，每项独占一行，不使用纯图标网格；侧栏顶部继续仅显示图标。菜单按新建与进入、项目设置、文件管理、同步、远程连接分组，危险操作置于组末；图标复用 common 线条图标。项目状态嵌入项目设置，顶部仅保留统一设置图标；离线、降级及状态读取失败显示警告并保留具体原因提示，关闭设置时销毁诊断订阅。

项目侧栏工具栏在项目内显示纯图标向上按钮，返回所有项目；所有项目页只显示新建项目按钮，两者互斥，向上按钮不收进更多菜单。新建会话仅由侧栏已选项目决定，不根据正文会话路径反查项目；所有项目下隐藏新建会话与常驻设置按钮，默认项目设置放在更多菜单中。

项目侧栏的同步状态入口放在更多菜单内，以图标和文字呈现，保留警告状态、详细悬停提示和原状态弹窗；点击后关闭更多菜单。

邮件领域、摘要/搜索索引与可选 UI 位于独立 libraries/mail；mail/ 只通过 ApplicationBackend.mailView 绑定授权客户端并注入 MDXEditor、文案、图标与路由。列表每页 20 个主题，先在全部授权索引搜索再分组分页；同一邮箱内归一化主题合并，每主题一个只读 MDXEditor，显示各封邮件信息并提供折叠、展开和复制。来源选择不切换当前正文，历史邮件路径仍可解析主题。隐藏同步文件不进入列表，不加载供应商 SDK。扫描器输出选择工作区或项目及子目录，不在 Tool 参数或连接表单里设置输出位置。

窗口标题栏在窗口列表前保留上层目录图标；Home 位于窗口管理弹层搜索框左侧同一行，通过 Drawer 的 search.mountLeading 装配，统一调用宿主 showNavigation 展开当前模块 sidebar，不把 `/` 当作导航首页。Home 保留窗口、草稿和当前导航范围，历史记录为模块 list 页面；展开需同步模块内部侧栏状态。根导航页隐藏上层目录，Up 仍按资源路由返回所属项目或父目录。
窗口列表先按置顶状态分组，组内默认按最后访问时间倒序，也可按创建时间或最后修改时间倒序。时间记录对应窗口生命周期，旧布局缺失时间时显示为未知。最后修改时间随保存或重命名更新。

窗口列表弹窗底部通过 mountNavigation 租用原程序 nav DOM，原事件、选中状态、助手和手机更多入口复用，关闭、切换与销毁时同步归还。不得再扫描按钮生成导航 DTO、克隆按钮或在窗口搜索结果中插入另一份模块导航。

非侧栏内容标题栏优先通过 WorkbenchTabs.mountTitleBar 接入 ui-common.contentTitleBar，顺序为返回、编辑/未保存状态、可选项目与标题、向上、窗口列表和更多。ui-common 只拥有 DOM、样式和响应式规则；路由、上下层、窗口管理与资源菜单归 app-shell。独立库通过可选插槽接受完整标题栏，不新增应用依赖；提供完整端口时禁止重复挂载 compact/window 局部标题。保留原输入和菜单节点，重绑定先释放旧租约，迟到销毁不得移走新标题栏的控件。应用手机 JS 使用 MOBILE_NAVIGATION_QUERY，底部导航显隐只由 mobile-shell-state 统一决定。

普通侧栏复用 vfs-ui 默认搜索与图标动作同行布局，不在各业务模块重复配置。windowManagement 将 WorkbenchTabs 的打开回调、数量和订阅交给 vfs-ui；外围 WorkbenchSidebar 也复用同一窗口按钮。日历与数字分身通过 workspaces/page-windows 接入共享窗口注册、状态保留和关闭检查。智能体移除常驻多选按钮，保留 Ctrl/Cmd、Shift 范围选择及条目菜单的触屏多选入口。

文件工作区（笔记、私密、设置）通过 toolbarOptions 只将新建文件、新建目录及 `/` 设为 inlineActions，刷新、Anki 与传输进入更多菜单。只读设置导航隐藏创建和导入，保留 `/` 与更多菜单，不提供无效写入动作。

文件工作区的目录页和侧栏目录行共用创建弹窗。文件写入后按回执路径打开正文，回到父目录时更新列表。若打开失败，弹窗保留已创建文件并允许重试打开。新建目录后刷新并打开父目录。

WorkbenchSidebar 只适配 WorkbenchSnapshot 与 vfs-ui SidebarState，页签 DOM、宽度拖拽和对应样式归 vfs-ui.Sidebar。NavigationFilters 只注入文案、图标与业务 content 槽样式，弹窗和筛选标签交互归 vfs-ui.FilterPanel；不在宿主复制公共控件样式。

看板侧栏不挂按编号打开入口。会话链接由 kanban/links 适配 NestOS 路由：执行会话用稳定 ID，原生会话按引用所属 projectId/profileId 解析；普通点击保留应用路由，浏览器修饰键及显式新标签入口不被 click 委托拦截。

桌面显示 WorkbenchTabs 时，折叠侧栏控件仅在标签栏最左侧，固定按钮占用的宽度计入激活标签的可见区域；正文标题栏的返回控件只在手机显示。Shell 不再创建 mm-mobile-back 后备按钮，返回由 nav 或编辑器标题栏提供，禁止额外挂载重复侧栏图标。

窗口列表属于工作区：桌面入口位于标签栏右侧，侧栏展开时使用侧栏已有入口并隐藏标签栏入口；页面标题中的窗口按钮仅在手机显示。Up 属于当前资源，保留在编辑器标题栏，标签栏不挂 Up；标签栏不挂更多菜单，关闭已保存与重新打开通过窗口列表操作。

项目主页和完整目录页的 DirectoryList 与窗口列表、VFS 行统一复用 vfs-ui.formatDisplayLabel，名称最多显示 40 个字素，窄列继续单行省略；不在宿主复制截断算法。tooltip、可访问名称、筛选、排序与资源身份仍使用完整原文。

返回策略统一在 navigation/page-history：手机标题栏、文件编辑器及 compact 导航都调用 navigateWorkspaceBack，存在站内历史时回到实际上一页，首次深链才返回列表；桌面侧栏图标继续只折叠侧栏。普通资源选择 push，装配、历史回放与旧路由规范化不把中间选中通知写回历史。列表/详情即使 URL 相同也保留独立历史状态；新显式导航会终止旧回放模式。

通用目录内容页的 DOM、工具栏、多选、面包屑、列宽调整与样式由 vfs-ui 的 directory/ 提供。workbench/directory-list 为 createDirectoryView 注入展示偏好。业务类型、搜索、路由、权限与观察范围由宿主提供，结构事件、分页与订阅释放由库处理。创建时间位于列表末列，支持排序。

创建项目先显示弹窗，再通过 ProjectService.navigationFolders 单次读取项目/组织目录分组；不读取完整 Session 导航，也不逐个目录调用 forFolder。分组加载中、失败及重试状态保留输入；关闭后丢弃迟到结果，未就绪时禁止实际创建。

文件工作台与示例应用经 `@nestos/app-shell/editor-connector` 复用编辑器装配，宿主按需引入 `@nestos/app-shell/workspace.css`。编辑器保存、版本核对、文档恢复和授权归宿主，事件筛选、文件节点映射与侧栏状态经 `@nestos/vfs-ui` 公开端口处理。

### OCR 按需加载

工作台启动只建立 OCR 服务访问入口和订阅。首次识别、图片审阅、配置读写或删除影响检查时共享加载操作模块。关闭工作台后释放访问入口。识别与配置对话框沿用原有服务和授权流程。

### 切换工作台标签页

首次进入远程会话并行准备编辑器模块和会话数据。已经打开的项目草稿在自身标签页上保留项目和会话目录，切回时仍刷新草稿与配置。路径重映射、草稿提升为正式会话或关闭标签页后不再沿用旧目录。定位已打开的远程会话优先复用同一项目的路径，后端继续逐次检查访问权限。

HTTP 断线时合并工作台可见性变化，收到重连通知后只同步最后一个值。过期视图由宿主重新建立，待保存的编辑与提交保留独立回执流程。

### 笔记附件与会话链接

笔记中的 `@asset/文件名` 由当前文档的资产端口读取。MDX 插件在浏览器挂载 DOM 前暂存这些地址。编辑器先显示正文，接近可视区域的图片再按需读取，同一渲染块内的相同引用共用读取。验收应滚动检查图片是否显示，同时确认没有请求站点根路径下的 `/@asset/`。审核日志中的 `getAsset` 数量和请求写出时间可辅助定位慢批次，日志不包含正文及附件名。

会话内的相对文件链接由编辑器挂载节点上的点击委托接管。仅在点击有效的 Markdown 链接后，才并行下载编辑器代码和查找文件。附件优先，确实缺失时才按项目文件解析，权限失败不得回退。验证时需点击链接，检查工作台路由和目标内容。

### 公共样式与工作台样式

跨宿主控件和导航规则由 ui-common 的 components.css、navigation.css 提供。完整应用在 app-shell/navigation.css 引入一次，工作台内部样式只定义自身布局。独立编辑器通过公开的 app-shell/workspace.css 保留完整公共样式。Web 与 Tauri 宿主通过会话和草稿编辑器加载聊天正文样式，初始列表仅使用基础和侧栏样式。聊天正文复用已有的公共控件与导航规则。标题栏的标题字体、裁切和图标按钮尺寸由 ui-common 维护。项目导航、标签抽屉和目录工具栏在各自的样式入口内共用控件规则，保留触屏和精细指针各自的点击区域。

工作台请求通过 `incrementalStatuses` 声明能接收远程状态增量。客户端仅以同一项目的事件快照作基线，侧栏筛选结果不参与增量计算。基线缺失或游标中断时通过 `readNavigation` 请求重置，继续以完整状态通知原有组件。

### 会话中的相对文档链接

通过 AppBus 打开项目文件时才加载文件编辑器，模块加载和项目查询并行。等待期间仍观察文件变更，导航取消后停止观察。

项目 Markdown 仅装配学习入口。学习视图和样式在打开学习窗口时加载，题卡解析在识别出学习内容时加载。普通表格的分隔行不触发学习登记，单元格内的挖空仍会登记。

点击会话中的相对文件链接时，工作台先在会话附件视图（`/attachments`）按完整相对路径查找文件，未命中再从所属项目文件根目录打开。原生 Harness 会话没有挂载附件视图，直接使用项目文件。附件读取失败时提示错误，不切换到同名项目文件。仅点击时查询，保留文档锚点，拒绝路径越界。显式 `@asset/`、绝对系统路径和外部链接仍由各自原有流程处理。
