# NestOS 项目的 CodeMCP 接入

NestOS 使用 CodeMCP 提供项目读取、构建、验证和运行。项目凭据默认只有读取权限。管理员先绑定已登记的来源，再按凭据授权「允许执行已批准的项目任务」。源码和已安装依赖由运维准备，浏览器管理授权、启停和恢复。

## 源码直通与任务工作树

生产将宿主 `/home/li/share/prj` 设为授权根，仅把其中的 `x1` 以读写 VirtioFS 挂载到 `cell-cmcp:/workspace/projects/x1`。同共享组中，`cell-x1` 可继续挂载父目录 `/home/li/share/prj`。CodeMCP 只将 x1 的根目录登记为该项目来源。VMM 设置展示宿主路径、guest 路径、来源类型和挂载权限。备选布局可明确加入 `nkvm` 并指定其只读或读写权限。未登记的同级项目在 guest 的挂载视图中不可见。

Firecracker 的目录授权保持独占默认值。显式将同组绑定设为 `single-writer` 可允许一个读写挂载和多个只读挂载。设为 `multi-writer` 可允许两个读写挂载。共享绑定使用 `cache = "never"`，不同组的重叠目录和无法确定的 mount 别名继续拒绝。多写运行环境的 Git、依赖安装和制品输出应使用独立工作树。

项目任务在单独的工作树中执行。任务开始前核对 Git HEAD，工作树映射到沙箱内的 `/work`，操作的独立输出目录映射到 `/out`。管理员登记命令及参数数组，客户端选择任务 ID。任务沙箱关闭网络、限制运行时间和输出。扩展可以开放多个来源，当前 guest 同时运行一个项目任务。

## MCP 工具与操作流程

| 需要 | MCP 工具 |
| --- | --- |
| 确认项目、绑定修订、任务权限和工作树版本 | `get_project_info` |
| 读取可授权的源码 | `read_file`、`list_directory`、`search_files` |
| 读取专用工作树、条件写入并查询回执 | `read_worktree_file`、`write_file`、`edit_file`、`delete_file`、`get_file_write` |
| 发现项目提供的构建和验证命令 | `list_project_tasks` |
| 用稳定 UUID 启动和重试同一个任务 | `start_project_task` |
| 核对退出码、状态、有界输出和产物列表 | `get_project_task` |
| 请求取消并等待实际终态 | `cancel_project_task` |
| 读取编译任务声明的文本产物和摘要 | `read_project_artifact` |

同一操作 ID 重试时返回原回执。断连后用原 ID 查询，guest 重启后未完成的记录可核对为待确认。任务提交和查询绑定项目、来源及凭据。宿主 SeqFile 记录项目、工具、状态码和操作 ID，stdout/stderr 仅通过授权任务回执交付。

## NestOS 任务和实施顺序

| 任务 | 已提供的命令及验收 |
| --- | --- |
| 编译共享包 | `pnpm --filter @nestos/common build`，读取带 SHA-256 的 `build.json` |
| HTTP 类型检查 | `pnpm --filter @nestos/http-app typecheck`，核对退出码 |
| 文档验证 | `pnpm docs:check`，核对退出码和有界输出 |
| CLI 执行 | `pnpm cli help`，核对 CLI 入口实际启动 |
| HTTP 完整 release | 部署示例提供 `pnpm httpd:build --no-activate --receipt`，需预置离线依赖缓存和更大制品空间 |
| 源码写入 | 专用工作树支持读取版本、条件新建、整文件替换、唯一文本替换、单文件补丁和删除。写入凭据独立签发，回执支持按原操作 ID 查询。 |

宿主扩展导入后默认停用。更新已有包时先停用，再导入并确认新版本，随后手动启用。升级保留项目、凭据、设置和审计。操作路径和独立仓库示例见 [部署说明](nestos-codemcp-deploy.md)。

## 真机验收

2026-12-11 升级运行中的 Firecracker 服务和工作负载启动器。现网保留 `cell-cmcp` 根盘，使用 `cmcp-view` profile 和 3 GiB 内存。CodeMCP 宿主包为 0.3.3，NestOS HTTP 运行版本为 `20261211T134439-25219460-dirty`。其他已运行的受管 VMM 恢复就绪。

- `view-x1` 仅挂载读写 `x1`。切换到 `view-pair` 时，guest 仅看到 `x1` 与只读 `nkvm`，写 `nkvm` 失败。切回 `view-x1` 后，`nkvm` 不可见。由 `cell-cmcp` 和 `cell-x1` 分别写入临时夹具，两侧均立即读取到对方的结果。
- 在实际 HTTPS 设置页验证新包导入默认停用、刷新后仍停用、启用、停用和移除。通过 CodeMCP 设置绑定 `x1`、签发仅读和执行凭据、撤销测试凭据。在实际 MCP 协议中验证了路径越界拒绝、工作树版本查询、稳定 ID 重放、构建产物读取和取消终态。
- 任务工作树版本为 `33511112b538ef163f42f066bb23f2e7e3f92745`。共享包编译 4.9 秒，HTTP 类型检查 46.6 秒，文档验证 1.5 秒，CLI smoke 7.8 秒，退出码均为 0。类型检查使用显式的 2304 MiB Node 堆上限。
- Chrome 156.0.8078.47 使用直接 HTTPS 管理员连接。三个项目绑定，其他受管 VMM 按正常负载运行。冷打开扩展目录用时 546 ms、7 次逻辑 API、39 个 HTTP 请求。首次打开设置为 362 ms、2 次逻辑 API、3 个 HTTP 请求。切换审计为 176 ms、1 次逻辑 API、2 个 HTTP 请求。
- Firecracker Rust 测试、宿主扩展回归、HTTP 类型检查、文档检查和 core/transport/UI 性能套件通过。隔离 KVM 全套 smoke 需取得宿主 VMM 独占锁，本轮使用线上受控切换及独立宿主挂载测试验证目录可见性和读写权限。

## 专用工作树写入验收

CodeMCP 0.3.4 已在生产 `cell-cmcp` 启用。管理员通过网页签发独立写入凭据。执行端只将写入指令接到专用工作树，`read_file` 继续读取项目挂载。项目任务与写入共享执行闸门。写入使用 SHA-256 版本条件和持久操作回执，未决写入会暂停该工作树的新任务和写入。

通过实际 HTTPS 设置页和 MCP 入口验证 `x1` 的只读凭据拒绝写入，包括客户端自行提交授权请求头。编辑凭据在专用工作树写入了一个受版本约束的源码改动，同一操作 ID 返回原回执，旧内容版本返回冲突。随后编译 `@nestos/common` 成功用时 4.8 秒，最后恢复原文件并撤销临时凭据。前后分别读取共享挂载的同名源码，SHA-256 一致。写入回执操作 ID 为 `0e4dc434-5076-4857-a107-a3bc1a1b8736`。

0.3.5 通过实际 HTTPS 设置页导入、确认默认停用后启用。在 `x1` 专用工作树创建临时文件，验证了多块补丁的原子性、唯一文本替换、旧版本删除冲突，以及删除成功后按原操作 ID 查询和重放。只读凭据无法调用补丁和删除。临时文件已删除，两枚临时凭据已撤销。按 `127.0.0.1` 和 `x1` 查询的 SeqFile 审计记录包含工具、结果、错误码、耗时和操作 ID。删除回执操作 ID 为 `52006e01-eb13-41d7-8fb0-c015e8cb3466`。
