# @nestos/app-settings

设置 UI 模块 — 全局配置、日志、存储、标签、联系人、数据恢复、外观和系统 VFS 浏览。

依赖（peer）：`@nestos/common`、`@nestos/driver-llm`、`@nestos/vfs-core`、`@nestos/ui-common-adapter`、`@nestos/vfs-ui`、`@nestos/mdxeditor`。LLM 设置编辑器来自 `@nestos/llm-ui/settings`，经 `LLMUIEditors` 接口注入（避免上行依赖）。

## Architecture

```
src/
├── index.ts           ← createSettingsNavigation() + 导出
├── editors/harness/   ← 看板与梦境模型默认值、看板设置表单
├── editors/           ← 8 个设置编辑器（本包自有）+ system-fs/ storage/ log/ 子模块
│   ├── SystemFSExploreEditor.ts  ← 跨模块只读 VFS 浏览（调试页，经 system-fs/ 组装视图）
│   ├── Storage/Tag/Contact / Recovery/Log/About
│   └── Appearance     ← 浅色/深色/跟随系统 主题切换，写入 /ui/theme.json
├── engine/            ← SettingsEngine（只读导航投影）
├── factories/         ← createSettingsFactory (nodeId → editor 路由)
└── styles/            ← settings CSS (_appearance.css, _cost.css 等)
```

## 关键点

- `createSettingsFactory()` 先经 `resolveSettingsSlug()` 把 nodeId（VFS path 或 slug）归一为分类 slug，再按 slug 路由到对应 editor，未匹配时返回 placeholder
- `SettingsEngine` 把 `SETTINGS_PAGES` 映射为只读虚拟文件节点；技能文件系统归 [后端技能文件系统](../../backend/app-core/src/configuration/skills-files.ts)，UI 通过后端端口使用
- `SystemFSExploreEditor` 经 `createSystemFileInspector()` 组装只读视图：`/dev` 挂载设备描述，`/workspaces/<name>` 挂载各工作区文件系统
- `SystemFSExploreEditor` 的 MDX 文件编辑器按需导入；设置模块初始化与 VFS 列表显示不加载正文编辑器代码。并发渲染复用同一次挂载，关闭时先等待编辑器释放，再销毁浏览器和检查视图，工作区文件系统仍由宿主管理。
- `LLMUIEditors` 注入 6 个编辑器（来自 `@nestos/llm-ui/settings`）：ModelDefaults / Provider / Connection / MCP / Cost / SystemPrompt；Skill / Agent 编辑器由 llm-ui 的 skills/agent 工作区直接使用，不经过本包
- `model-defaults` 页注入 ModelDefaultsEditor，作为「模型与服务」入口；即使 Provider/Connection 导航移至工具箱，此页仍保留。工具箱快捷入口导航至同一页，不创建第二套默认值存储。
- `harnessSettingsSections` 根据注入的读写端口启用可选页签。首次激活时加载对应表单。看板侧栏通过 `@nestos/app-settings/board-settings` 使用同一编辑器，重试保留提交身份和版本。
- `AppearanceSettingsEditor` 写入 `/ui/theme.json`，通过 `app:theme-change` 事件广播

运行: `pnpm --filter @nestos/app-settings build`（`dev` 为 watch 模式）

[架构设计](./Architecture.md)

系统恢复页通过 createSettingsFactory 的可选 InitialFilesPort 提供初始文件清单与勾选恢复；存储与文件系统页不挂载该区块。initial-files.ts 负责折叠分组、默认不勾选、存在状态与逐文件结果；系统恢复页由顶部统一提供选中项恢复和全局状态刷新，不重复展示文件级操作按钮，刷新保留用户手动勾选与展开状态；每个笔记/Flow/Agent 折叠组标题旁的全选仅影响本组；app-shell 注入 app-core 的 NestosInitialFiles，写入当前笔记文件系统并经原 Flow 命令恢复工作流。设置包不依赖 app-core 或 Flow 运行器。旧 restoreFlows 回调保留兼容；初始文件恢复与 Agent 强制重置分开；恢复列表和全量重置均不处理 Provider/Connection，模型配置在工具箱删除后重新添加。

CellsSettingsEditor 由工具箱 Cells 栏复用，旧 Cells 设置地址只作导航别名，每个节点使用独立详情编辑器，节点列表由工具箱 catalog 投影；StorageSettingsEditor 只负责存储维护。MCP 编辑器通过中立 ConfigurationFormControls 接收宿主字段与操作，不使设置包依赖 app-core。

- createSettingsNavigation 只生成本地设置目录；编辑器消费已就绪的 SettingsPort，不调用服务 init。backend.settings 在后端完成联系人和标签定义加载；工作区来源仅传身份或已有文件视图，需要导出、标签统计或系统浏览时才打开。持久化与标签存储归 app-core/settings，数据库快照与存储估计归宿主适配。禁止将 IndexedDB、存储复制或 Runtime 创建重新放入 UI。

设置导航按个人偏好与模型、账号与服务管理、存储维护、审计与诊断的顺序排列。以 SETTINGS_PAGES 为唯一顺序源，按宿主能力隐藏不可用入口。宿主审计和扩展提供的审计页面复用一个设置入口，主导航快捷方式打开该入口。

InitialFilesPort.restore 的资源结果可附带独立依赖报告；页面分别显示资源 restored/preserved 和依赖 ready/missingTools/needsConfiguration/failed，具体工具、参数与连接原因均来自宿主。prepareDependencies 只重试依赖准备，不再恢复或覆盖 Flow；未就绪的依赖不能被汇总成恢复全部成功。处理入口通过宿主导航到工具箱，设置 UI 不发现或执行 Node 工具包。

TerminalSettingsEditor 装配独立 `@nestos/terminal-ui`，注入 ServerTerminals、命令存储、文案和身份生成；控件按需加载 xterm 与 FitAddon。原始输入不持久化、不重放，Bash 命令历史由宿主集成采集；关闭编辑器释放终端。设置包不直接创建进程；缺少终端能力的视图显示不可用原因。输出游标读取有界，隐藏/尺寸变化由公开 ResizeObserver 与 FitAddon 处理。

CellsSettingsEditor 的连接测试和保存分开：参数改变后先 checkDraft，再以 requireTested 保存；状态和概览刷新不重绘未保存表单。支持通过 setConnectionEnabled 启用或停用节点连接（停用保留凭据与挂载记录但跳过网络探测并阻断工作区访问），并通过可选 CellsUsersPort 展示当前节点关联的用户及调整/撤销其在该节点上的项目读写权限。项目挂载与指标从 nodeOverview 单次聚合读取，旧节点缺少统计时明确显示不可用；不扫描会话历史。

Cells 授权变化通过概览显示待确认候选；自动发现不自动保存。确认按钮只提交 proposalId，后端重新检查身份与最新指纹。发现失败、身份不一致、过期/再次变化须显示具体操作指引；刷新不覆盖未保存连接表单，节点授权确认不替代项目绑定刷新。

TerminalSettingsEditor 按宿主授权显示本机 Bash、本机 tmux 和远程 SSH，打开过的标签页保留连接，隐藏时暂停读取。远程 SSH 通过 RemoteTerminals 管理连接、导入私钥和确认指纹，可打开远端 Shell 或附着 tmux；文件私钥只在保存时读取，显式重连重新校验主机。TerminalWidget 复用窗口切换、输入框和历史回填，历史回填不执行命令。

UserManagementEditor 装配独立 `@nestos/usermanagement-ui`，将原分散的账号证书、模块权限、模型额度、个人模型连接、Cells 映射与认证日志整合为单一「用户与权限」设置入口（`user-permissions`）；旧路径 `user-accounts`、`user-modules`、`model-budgets`、`personal-models` 保留为深链别名并自动定位对应标签页，非首屏标签按需加载，完整保留个人模型连接表单的断线草稿恢复。
