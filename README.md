# NestOS

**NestOS 是一个让人与 AI 围绕项目协作的工作台，从查资料、讨论方案，到执行任务、验收成果，都可以在同一个地方完成。**

[English](README_en.md) · [项目文档](doc/README.md) · [系统架构](doc/runtime-architecture.md)

## 用总管会话统筹项目

在 HTTP 工作台打开「总管」，就能用自然语言查询当前账号有权访问的项目、会话、看板、计划和运行状态。总管可以提出新建会话、发起看板决策讨论、启动蜂群或安排受支持的定时任务。需要批准的操作会生成确认卡，确认后可沿回执打开实际会话或运行。 [工作台总管](doc/design/workbench-superadmin.md)

- **Kanban** 把确认的决策拆成有依赖和验收标准的任务。看板跟踪负责人、派发、产物、循环执行与验收。授权的软件交付插件可接入 Git 工作树、合并、构建和部署。 [Kanban 架构](doc/design/kanban-architecture.md) · [开发交付](doc/design/kanban-session-coordination.md)
- **蜂群** 让不同角色围绕一个主题讨论，在共享黑板上记录证据、分歧与结论。 [蜂群生命周期](doc/design/swarm-discussion-lifecycle.md)
- **蜂群编排** 将多个讨论组串成可审查的工作流。在装配编排仓库的 Node 宿主上，可以从总管会话提出编排，核对目标项目、成员、模型和预算后启动。各阶段通过黑板快照交接证据，可在检查点审查、纠偏和继续。 [从总管发起蜂群编排](doc/design/multi-swarm-task.md#总管会话的自然语言提案)

例如，在总管会话里发起两组方案评审，让第一组整理证据，第二组独立复核风险。得到结论后，从总管发起 Kanban 决策讨论，在原决策会话确认目标与验收条件，再回总管查看授权看板上的执行进度和待验证事项。

## 工作台功能

| 功能 | 使用方式 |
| --- | --- |
| **项目与文档** | 在工作台管理项目文件、笔记、附件和会话。用基于 CodeMirror 6 的 Markdown/MDX 编辑器写作，插入图表、公式和附件，在文档中选中文字向 AI 提问。 [文档内 AI](doc/design/document-ai-chat.md) · [编辑器](libraries/mdxeditor/) |
| **AI 会话与原生 Harness** | 选择模型、Agent 或已发布的 Flow，引用授权材料，在不同分支继续对话。连接 Cells 后，也可在工作台打开和续接节点上的 Codex、Claude Code 或 DSH 会话。 [会话](doc/llm-session-api.md) · [远程 Harness](doc/design/remote-harness-connections.md) |
| **工作流与工具** | 用 Flow 组合模型、工具、条件路由和人工检查点，通过界面或 CLI 运行。Tool、Skill、MCP 和外部工具包扩展能力，模型与工具按宿主和项目授权接入。 [Flow](doc/llm-flow-api.md) · [Tool、Skill 与 MCP](doc/design/tool-skill-mcp-capabilities.md) |
| **远程文件与执行** | 通过 Cells 挂载授权目录、同步项目文件或运行远程命令。节点负责原生队列和执行回执，可部署在 Firecracker microVM 中。也可通过独立的 WebDAV 接口挂载文件。 [Cells](tools/cells/README.md) · [项目同步](doc/design/project-sync.md) · [WebDAV](doc/webdav.md) |
| **知识与内容** | 归档和检索邮件，使用扫描器按规则采集资料，在数字分身中审核有来源的知识。项目梦境可从授权的项目资料和会话中发现可复用经验。 [邮件](libraries/mail/README.md) · [扫描器](doc/design/digital-twin-scanners.md) · [项目梦境](doc/design/dream.md) |
| **学习与辅助工具** | 在笔记中挖空复习，或使用 Anki Flow 生成卡包。宿主按能力提供图片编辑和交互式终端。 [Anki Flow](doc/design/anki-flow.md) · [图片编辑](doc/design/chat-image-editing.md) · [终端](libraries/terminal-ui/) |
| **账号与消息通道** | HTTP 宿主可配置多用户、模块权限、模型额度和个人连接。启用并配置消息通道后，可用绑定的 Bot 访问指定项目与 Agent。 [多用户](doc/design/multi-user-management.md) · [消息通道](doc/http-app.md#消息通道) |

## 快速开始

### 使用 npm 运行 HTTPS 工作台

需要 Node.js 22.13 或更高版本。首次生成证书需要 OpenSSL。以下命令在本机启动已发布的 [`nestos@0.5.4`](https://www.npmjs.com/package/nestos/v/0.5.4)。

```bash
npm install -g nestos@0.5.4
nestos init-certs --cert-host 127.0.0.1
nestos httpd --host 127.0.0.1
```

在浏览器或系统证书设置中信任生成的 `ca.crt`，并导入个人证书 `browser-client.p12`。导入密码见生成目录中的 `client-password.txt`。访问 `https://127.0.0.1:2000`，选择客户端证书。已有有效证书时可直接启动。如果从其他设备访问，证书和监听地址都应使用实际访问地址。

npm 包包含 HTTPS 服务和网页。上述功能按本仓库源码描述，npm 制品的功能以安装的版本为准。模型调用需要配置可用的模型连接，原生远程执行需要可访问且已授权的 Cells 节点。 [HTTP 宿主配置](doc/http-app.md)

### 从源码运行

使用 Node.js 22.13 或更高版本和 pnpm 10.20.0。以下命令检出项目开发分支并装配工作区依赖。

```bash
git clone --branch v5.3 https://github.com/nest-agentos/NestOS.git
cd NestOS
git submodule update --init --recursive -- libraries channel
pnpm install
pnpm dev
```

| 入口 | 命令与运行方式 |
| --- | --- |
| **浏览器本地模式** | `pnpm dev` 启动 Web 开发服务器。工作台运行在浏览器中，使用 IndexedDB。 |
| **Tauri 桌面端** | `pnpm tauri:dev`。需要 Rust 和平台对应的 Tauri 构建依赖，可使用本地文件与原生进程能力。 |
| **HTTP 源码联调** | `pnpm httpd:dev`。默认使用 HTTPS 端口 2001，Node 宿主持有文件、SQLite 和后台执行。 |
| **HTTP 发布制品** | 初次运行先执行 `pnpm httpd:build`，再用 `pnpm httpd` 启动已选制品。受管服务更新使用 `pnpm httpd:redeploy`。 |
| **CLI** | `pnpm cli help`。支持本地应用操作和 YAML/.flow 执行，远程应用命令可用 `--connect` 调用已启动的 httpd。 |

HTTP 默认使用客户端证书认证。当前源码的多用户宿主可为普通账号启用 HTTPS 密码登录，管理员仍使用已登记的客户端证书。运行和部署所需的原生依赖、证书、数据目录及配置见对应宿主文档。 [HTTP 宿主](doc/http-app.md) · [CLI 连接模式](doc/http-mode.md) · [桌面与最小系统](doc/minimal-system.md)

无需模型凭据即可校验仓库中的[双节点工作流示例](apps/cli/examples/minimal-dag.yml)。`pnpm cli` 在 CLI 包目录下解析相对路径。

```bash
pnpm cli validate -f examples/minimal-dag.yml --offline
```

## 技术架构

| 目录 | 职责 |
| --- | --- |
| [apps/](apps/) | Web、Tauri、HTTP 和 CLI 入口。CLI 与 httpd 共用 Node 宿主。 |
| [ui/](ui/) 与 [shared/](shared/) | 原生 DOM 工作台及编辑器适配、共享类型、应用接口与传输。HTTP 使用 AppBus、View RPC 和 SSE。 |
| [backend/](backend/) | 应用装配、授权、Session、Flow、模型任务和工具适配。NestOS 通过公开端口调用独立库。 |
| [libraries/](libraries/) | Durable Kernel、VFS、存储驱动、模型驱动、Cells 客户端、Kanban、编辑器等独立库。 |
| [tools/](tools/)、[mcp/](mcp/) 与 [channel/](channel/) | Rust Cells 节点、Firecracker 管理、外部 Tool/MCP 与消息通道。 |

Session 保存用户可见的历史和分支，Flow 编排任务，Durable Kernel 持久记录 Task、Effect、审批与回执。恢复时按原身份读取任务和结果。外部动作发生与否无法核实时，保留待核对状态。VFS 提供统一的文件、授权视图和记录接口，由宿主接入 IndexedDB、本地文件与 SQLite 或远端来源。 [运行时装配](doc/runtime-architecture.md) · [执行恢复](doc/review/13-interaction-task-recovery.md) · [VFS](doc/design/VFS-design.md)

## 文档与开发

- [文档导航](doc/README.md)与[包结构](doc/pkgstructure.md)覆盖功能、API 与实现入口。
- [架构与设计复盘](doc/review/README.md)串起执行恢复、Harness、Cells、蜂群、Kanban 和性能验收。
- [源码、独立库与发布制品](doc/design/npm-library-consumption.md)说明 Git 子模块、源码联调、快照构建与 npm 发布。
- [开发与验收规则](doc/agent-workflows.md)汇总 `pnpm typecheck`、`pnpm test`、`pnpm docs:check` 和性能检查。
- [命名与历史数据迁移](doc/nestos-rename.md)说明已有安装和数据根的兼容路径。

## 许可证

[GNU General Public License v3.0](LICENSE)
