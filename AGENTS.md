# AGENTS.md — AI 助手配置

- 始终使用中文交流。代码注释用英文，提交遵循 Conventional Commits。
- NestOS 是 pnpm 10.20.0 monorepo，TypeScript strict，Web 界面使用原生 DOM。进入目标包先读该包的 `AGENTS.md`。从 [包结构](./doc/pkgstructure.md) 和 [文档导航](./doc/README.md) 查找实现。
- 复用现有公开端口和读写流程。函数≤30 行，圈复杂度≤10。核心只提供通用机制，具体业务通过独立的 Tool 包或 Flow 接入。平台负责授权、版本、绑定和持久执行，业务工具负责规则与副作用核对。
- 浏览器和 WebView 通过 `@nestos/common.randomUUID()` 或独立库的兼容工具生成 UUID。Node 专用代码可使用 `node:crypto`。Session 沿用已有 ULID 和稳定提交身份。严禁浏览器代码直接调用 `crypto.randomUUID()`。
- 涉及写入、确认、重试和恢复时，保留授权边界、稳定操作 ID 和真实回执。读取只准备当前目标所需的能力，独立读取并行，复用读取范围及观察源。
- 修改功能和关键流程时记录操作、阶段、结果、具体错误码、耗时和关联 ID。日志排除正文、用户消息、完整参数、密钥和令牌。
- 临时服务器、watcher 和验收驱动使用 `tools/temporary-process/node/index.mjs` 的 `withTemporaryScope` 或 `node tools/temporary-process/node/cli.mjs run --scope <operation-id> -- <command>`，等待清理回执。
- 修改启动、订阅、RPC、存储或恢复链路时，运行相关 `pnpm test:performance [core|transport|ui]` 并实测真实场景。目标页面可操作须低于 5 秒和 30 次逻辑 API 调用，另计 HTTP 请求。记录冷/热状态、数据规模、版本和后台负载。

## 按任务读取详细规则

表格是索引。先用 `rg -n '^## ' doc/agent-workflows.md` 定位标题，再用 `sed -n '起始行,末行p' doc/agent-workflows.md` 读取所需章节。查找命令时限定文件，例如 `rg -n 'httpd:build|httpd:restart' doc/http-app.md`。命令的授权、幂等性和验收要求以对应章节为准。

| 当前任务 | 相关章节 |
| --- | --- |
| 只读分析、需求澄清或决策讨论 | 按会话任务读取所需项目资料，遇到下面的操作再查对应规则 |
| 打开页面、网络接口、状态读取或订阅 | [启动与数据访问](./doc/agent-workflows.md#启动接口与数据访问原则)、[性能回归门槛](./doc/agent-workflows.md#性能回归门槛) |
| 界面交互、诊断或会话入口 | [UI 约定](./doc/agent-workflows.md#ui-约定)、[诊断日志](./doc/agent-workflows.md#新功能诊断日志要求) |
| Session 草稿、UUID 或项目标识 | [稳定身份](./doc/agent-workflows.md#uuid-与稳定身份)、[项目身份](./doc/agent-workflows.md#项目身份约定) |
| LLM、Agent、Flow 或 Tool | [LLM 子系统](./doc/agent-workflows.md#llm-子系统速查)、[策略与机制边界](./doc/design/application-policy-boundaries.md) |
| 源码联调、构建、部署或排障 | [源码与快照](./doc/agent-workflows.md#源码联调与库快照)、[常用命令](./doc/agent-workflows.md#常用命令)、[运行版本](./doc/agent-workflows.md#httpd-日志与运行版本) |
| 启动临时验收进程 | [临时验收进程](./doc/agent-workflows.md#临时验收进程) |

文档随实现更新。按任务查阅 [活文档索引](./doc/agent-workflows.md#项目文档)，用 `pnpm docs:check` 校验链接。
