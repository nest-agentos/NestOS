# NestOS 接入 CodeMCP 设计

部署目标是 Linux microVM `cell-cmcp`。本文与[实施任务](nestos-codemcp-tasks.md)定义现行接入和演进方案。[CodeMCP Linux 设计](codemcp.md)中的 MCP 工具语义、资源预算和隔离目标作为输入。

## 已实现范围

0.1 已在临时 Firecracker VM 验证 NestOS、固定转发代理、Rust guest 服务和两个独立项目。首版用 NestOS 管理员设置登记项目来源、启停项目、签发或撤销凭据，审计支持按 IP 展开和分页。Rust 实现状态化的 `2025-11-25`、`2025-06-18` JSON 交互，提供文件读取、目录列表和单目录字面检索。首版以 guest 静态根目录清单限定可用项目来源，项目授权和凭据状态保存在 NestOS。应用数据读出前复验授权。短时读取由服务限额约束。

设置有独立的「CodeMCP」和「审计」入口。CodeMCP 总开关在 NestOS 持久保存，关闭时拒绝所有项目请求和在途结果交付。重新启用时保留项目与未撤销凭据，已有 MCP 会话须重新握手。管理员仍可通过设置读取审计、签发凭据及独立管理 VM。

「CodeMCP」显示专用 `cell-cmcp` 受管单元的状态，用稳定操作 ID 发起启动、停止和重启。宿主只调用固定的 systemd 工作负载。服务端先保存准入，再等待 systemd 作业和状态复验写入终态回执。宿主重启或等待超时后保留待核对状态，查询原操作无需重新派发。

配置下发与版本回执、旧协议兼容、SSE 与显式取消、Git、修改工具、执行能力和代理 IP 属于待实施范围。安装步骤、证书配置与可运行验收见 [CodeMCP 部署说明](nestos-codemcp-deploy.md)。

## 架构决策

新增一个独立的 Rust `codemcp` 服务，运行于专用的 `cell-cmcp`，由 guest 内的 systemd 管理。一个服务可承载多个项目，每个项目有独立的根目录、能力范围和请求预算。每条 MCP 会话绑定一个 NestOS 项目，客户端用该项目的 URL 连接。

NestOS httpd 提供唯一的客户端入口，负责认证、项目授权、请求转发、配置发布和审计。Rust 服务负责 MCP 协议、工具执行、目录隔离和实际结果。「设置 → CodeMCP」管理服务开关、项目、认证和 VMM。「设置 → 审计」按 IP 展开最近操作，并按项目、时间和结果过滤。

~~~mermaid
flowchart LR
    Client["MCP 客户端"] -->|"HTTPS · 项目 URL"| Gateway["NestOS httpd · CodeMCP 网关"]
    Admin["NestOS 设置"] -->|"现有管理员认证"| Gateway
    Gateway <-->|"项目配置、授权、审计索引"| Store["宿主私有存储"]
    Gateway <-->|"TLS 1.3 双向认证，经固定 vsock 通道"| CodeMCP
    subgraph VM["cell-cmcp"]
        CodeMCP["Rust CodeMCP 服务"]
        CodeMCP --> ProjectA["项目 A · 固定目录"]
        CodeMCP --> ProjectB["项目 B · 固定目录"]
        CodeMCP --> Receipt["guest 私有回执"]
    end
~~~

| 所在层 | 职责与复用点 |
| --- | --- |
| NestOS Node 宿主 | 在 [HTTP 宿主](../../apps/node-host/src/http/http-server.ts)装配专用 MCP 入口和管理员 API。使用现有项目身份及管理员权限校验。存放凭据、项目授权版本、应用回执和审计索引。 |
| VMM 与部署 | 复用 [Firecracker vsock](../../tools/fc-server/README.md#边界与接口)、受管 VM 和制品升级流程。独立宿主代理固定 Firecracker socket 路径与端口，部署配置提供可绑定的目录来源。 |
| Rust 独立服务 | [独立 Cargo crate](../../mcp/codemcp/Cargo.toml)使用 Tokio、Axum、Serde 和 rustls，随 Cargo.lock 产出 Linux 二进制。首版含精简 MCP 方法分派，协议扩展阶段评估 SDK 复用。[CodeMCP 独立仓库](https://github.com/nest-agentos/codemcp) |
| 设置与共享契约 | [app-settings](../../ui/app-settings/AGENTS.md)提供原生 DOM 页面，共享契约只含管理员读模型、命令和回执。沿用[用户与权限](multi-user-management.md#权限配置页面)的管理员入口与校验。 |

CodeMCP 业务留在独立服务及其宿主适配层。NestOS 内部的 Session 或 Flow 若要使用它，按[现有 MCP 客户端配置](tool-skill-mcp-capabilities.md)登记同一个项目 URL。Cells 文件、Harness 与 durable-kernel 继续各自拥有生命周期。

## 服务间认证与加密

**NestOS 和 CodeMCP 无需预先配置共享对称密钥。** 两端各自持有私钥，通过 TLS 1.3 双向校验证书和预期服务身份。TLS 握手派生每条连接的对称流量密钥，应用消息由 TLS 加密并校验完整性。项目授权仍由 NestOS 根据当前主体和配置裁决。 [TLS 1.3 规范](https://www.rfc-editor.org/rfc/rfc9846.html)

- 内部链路选用 **TLS 1.3 mTLS over vsock**。宿主代理只连接 `cell-cmcp` 的 Firecracker socket，并固定 guest 端口为 5040。NestOS 通过由 systemd 创建的本地 Unix socket 连接代理，使用字节流建立端到端 TLS。
- 现有 [VMM API 管理凭据](../../tools/fc-server/src/api.rs)覆盖整个管理实例，由部署侧持有。业务进程通过 Unix socket 的专用账号组权限准入，持有自身 TLS 私钥。代理接受的是固定目标的字节流，VM、port 和 Firecracker 路径由部署单元决定。
- vsock 的 CID 表示宿主或 VM，无法代表宿主进程身份。Firecracker 的宿主 vsock Unix socket 留在 VMM 专用目录，只允许运行它的服务访问。NestOS 使用专用服务账号，连接凭据和 TLS 私钥由该账号独占读取。其他进程即使建立字节通道，也须通过 CodeMCP 的证书身份检查才能读取数据。共享宿主 root、NestOS 服务账号或 guest root 的进程属于同一信任域。 [Linux vsock](https://man7.org/linux/man-pages/man7/vsock.7.html) · [Firecracker vsock](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md)
- 证书由部署注入私有目录。NestOS 校验 CodeMCP 的服务 SAN，CodeMCP 校验客户端证书的信任链和固定的叶证书 SHA-256 指纹。配置发布扩展可使用分别授权的身份。TLS 禁用 0-RTT。轮换先安装重叠信任，再更换证书并排空旧连接，最后删除旧信任。证书过期、错配或轮换失败时拒绝受影响的连接。
- NestOS 丢弃客户端提交的内部头、转发身份和连接专用头。在通过 mTLS 的数据请求上重建 `requestId`、`principalId`、`bindingId`、绑定与授权 revision、允许能力与执行期限。Rust 校验发送身份、字段、时限、会话绑定及本地根目录上限。客户端 Bearer、Cookie 和原始源 IP 保留在 NestOS 边界内。 [MCP 授权与令牌传递](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-passthrough)

## 客户端认证与项目配置

客户端使用 NestOS 提供的 HTTPS 专用入口 `/mcp/codemcp/{projectId}`。首版面向已登记的 MCP 客户端，使用 NestOS 签发的项目级不透明 Bearer。现有 NestOS 页面照常使用证书或登录会话，管理 API 继续走现有认证和管理员校验。托管客户端若要求 OAuth 自动发现，应单独交付标准资源元数据、授权服务器与受众校验后再声明兼容。 [MCP HTTP 授权规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

- 网关在每次 `POST`、`GET`、`DELETE` 上验证凭据、账号启停与项目权限。每条凭据绑定一个账号和一个项目，客户端有多个项目时配置多个 URL。令牌至少 256 位随机熵，签发或轮换时只展示一次。宿主私有凭据存储保留校验摘要、凭据 ID、归属、有效期和撤销状态。令牌通过 Authorization 请求头提交。
- 项目 URL 复用既有 [NestOS 项目 ID](../agent-workflows.md#项目身份约定)。从宿主声明的允许来源中选择项目快照或挂载，保存稳定的 `bindingId`、`projectId`、`sourceRef`、目录身份、`bindingRevision`、能力上限和启用状态。调用参数只接收项目内相对路径。设置页只选择可登记来源，配置和版本由 NestOS 发布给 Rust 服务。
- 项目能力首版为 `read`。后续加 `write` 与单独评审的 `checks`。已登记的每个工具通过服务契约声明所属能力，生效范围取账号状态、项目授权、凭据范围、已生效绑定和 Rust 本地能力上限的交集。只读凭据签发到读写项目仍只有读取能力。列表和调用使用同一判定，工具注解只用于客户端提示。
- Firecracker 当前每台 VM 最多一个 virtio-fs 目录。首版使用专门准备的单棵导出树，每个绑定指向其中一个独立项目子目录，并在 guest 对每个项目固定目录句柄。也可由部署为各项目准备独立块卷。绑定登记拒绝目录别名和父子重叠，宿主导出范围限于 CodeMCP 专用项目。部署验收明确记录项目数据来自副本还是直通。 [现有目录直通约束](../../tools/fc-server/README.md#virtio-fs-目录直通)
- 管理命令携带稳定 `operationId` 和期望 revision。NestOS 保存期望配置及发布状态，Rust 按同一 ID 原子应用并返回已应用 revision 和目录身份。新增、换根及扩权等到确认后生效。停用、撤销与降权立即在网关生效，关闭相关 SSE 并发出取消机会，报告进行中操作的实际结果。换根先停发旧绑定并排空，再启用新绑定。过去的写操作已进入提交阶段时，仍须核对回执。
- 节点失联时页面区分已保存待生效、生效、失败和结果待核对，并显示安全错误码。重连先按原 ID 查询应用版本或回执，配置发布重试只送同一版本和 ID。账号授权 revision 变化使旧会话失效，按当前授权重新握手。项目移除保留历史审计索引及身份，目录删除走独立的资源生命周期。

## MCP 转发与回执

协议首版基线为 `2025-11-25`、`2025-06-18` 和原稿要求的 `2025-03-26`，逐个版本通过 SDK/客户端契约测试后才声明支持。Rust 负责版本协商、JSON-RPC 和会话，宿主保留协商后的版本信息与会话携带规则。首版使用有状态 Streamable HTTP，支持 `POST` JSON 或 SSE、`DELETE` 关闭已授权的会话。独立 `GET` SSE 与 `Last-Event-ID` 续流按能力交付，首版未提供独立 SSE 时返回 `405`。独立 stdio 适配可作为后续客户端实验。 [Rust MCP SDK](https://github.com/modelcontextprotocol/rust-sdk) · [2025-11-25 传输](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [2025-06-18 传输](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) · [2025-03-26 传输](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports)

1. 网关验证 Host、Origin、来源 IP、凭据和项目权限，限制请求体、并发、队列与速率。认证通过后只解析 MCP 审计和准入所需的有界字段，保留原有 JSON-RPC ID 和工具参数的协议语义。
2. 网关固定服务目的端、主体、项目和授权快照，保存审计准入记录，再经 mTLS 转发。Rust 将会话绑定到主体、凭据 ID、项目、binding/grant revision 与进程 epoch。普通调用、取消与会话关闭都检查同一绑定。服务重启后用 `404` 告知已授权的客户端重新初始化。
3. 网关白名单转发协议头、状态和响应，SSE 按帧传输并处理背压。网关用对应的 JSON-RPC 终态和已验证的结果码记审计，允许错误为 HTTP 200 内的工具错误。客户端断连记录送达中断，执行继续接受显式取消或服务期限。取消只作用于同一已授权会话的在途请求，最终结果由 Rust 确认。 [MCP 传输的断连处理](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server) · [MCP 取消](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)
4. 每次 HTTP 请求用 NestOS 生成的 `requestId` 关联两端。写工具额外要求客户端提供稳定的 `operation_id` 作为工具参数，客户端保存后才能跨断线按同一标识查询。Rust 以主体、绑定、操作 ID 及输入摘要去重，摘要只留私有回执库。同 ID 不同输入返回 `OPERATION_ID_CONFLICT`。授权变化不恢复旧操作的执行权，仍有当前查账权限的调用者可用原 ID 从只读工具 `get_operation` 核对原回执。

| 情况 | 对外结果与动作 |
| --- | --- |
| 凭据缺失、无效或过期 | HTTP `401`。外部提示保持一致，审计记录具体认证分类。 |
| 权限不足、来源限制或浏览器来源拒绝 | HTTP `403`。未授权客户端不得通过错误体获知项目目录或工具目录。 |
| 已认证且项目可见，会话失效 | HTTP `404`，重新初始化。 |
| 请求超限或排队饱和 | HTTP `413` 或 `429`。 |
| VM 未就绪、版本未生效或审计准入存储不可用 | HTTP `503`，分别使用 `CODEMCP_UNAVAILABLE`、`BINDING_NOT_READY`、`AUDIT_UNAVAILABLE`。 |
| 工具已受理，通道断开或终态无法校验 | 记录 `unknown`。变更只查询原回执，禁止网关自动重放。 |
| 工具执行完毕 | 核对 `success`、`error` 或 `cancelled`。修改另记 `committed`、`not-committed` 或 `unknown`，用于区分“已执行但结果未送达”。 |

## Rust 执行与数据边界

| 阶段 | 工具与前置条件 |
| --- | --- |
| 首版只读 | `read_file`、`list_directory`、`search_files`、`git_inspect`。按文件大小、目录项、匹配数、耗时和输出大小限制。读文件返回受控范围的内容和版本依据。首版 `git_inspect` 以可验证的只读子集起步，经版本测试再增加子命令。 |
| 条件写入 | `edit_file`、`write_file`、`delete_file` 和回执查询。覆盖、修改和删除须指定当前内容版本，创建须指定目标不存在。先交付单文件替换与单文件补丁，删除先限单文件。 |
| 后续执行能力 | 评审后按项目发布固定标识的构建、格式检查和测试 profile。由部署声明工作目录、可执行程序、资源和可见目录，默认断网。原稿中的通用命令、任意后台任务和可写项目执行另行评审。 |

- Rust 固定已授权根目录 FD，按相对路径打开文件和父目录，使用 Linux `openat2` 的根内、拒绝符号链接和子挂载约束。枚举、读取和写入都从该边界进入，拒绝特殊文件及未经专用工作区策略确认的硬链接。预先校验路径后再用普通字符串打开会留下竞态，发布验收使用实际 guest 内核与文件系统。 [Linux openat2](https://man7.org/linux/man-pages/man2/openat2.2.html)
- 搜索使用过滤后的同一文件视图。Git 工具仅取得所需的项目及 Git 元数据，只读隔离、固定参数、清理环境、限制外部辅助程序和共享 Git 指向。被保护的内容范围对列表、搜索和 Git 输出一并验证，无法保证时下架相应能力。
- 写入在项目锁内复核授权、目录身份和文件版本，持久记录写入意图后，再在同一目录落盘并原子提交。提交回执持久化后才能报告成功。能力仅对已有独占写入保障并通过原子语义验收的工作区开放。存在宿主编辑器、同步器或其他直接写入者的共享目录首版保留为只读，CodeMCP 自己的锁无法约束这些写入者。
- Rust 在 guest 私有目录持久化变更台账和服务配置，项目目录及工作子进程均无法访问该目录。重启后根据意图、原回执和文件系统证据核对。无法确认归属或持久性的操作保留 `unknown`，阻止相关目标的冲突修改，直到完成有审计的人工核对。文件当前内容相同只能作为核对证据。回执留存和防重边界由版本契约公布，未决项不因窗口过期而解除。
- 检查任务上线前用项目级沙箱及独立资源配额验证目录、凭据、网络和生命周期隔离。失败关闭该能力。服务整体无 root 权限，固定 CPU、内存、进程数、输出与运行期限。超时、撤销或服务停止触发受管回收，并记录确认的退出或回收待核对状态。 [已有系统沙箱设计](system-sandbox.md) · [Linux cgroup v2](https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html)

## 设置中的 IP 审计

页面为「设置 → 审计」，复用现有管理员授权和设置导航。默认每页 20 个规范化 IP，按最后操作时间倒序，每组随页返回最近 5 条操作摘要，展开后按该 IP 查询下一页。支持按时间范围、IP、项目和结果过滤。显示时间、已认证账号、项目、操作、阶段、结果、具体错误码、耗时和请求关联 ID。无凭据的请求显示为未认证，无法判定地址的请求归入「未知来源」。共享 NAT 下的不同账号分别展示。审计摘要区分执行与响应送达。

- 首版从 TLS 连接对端地址取 IP，归一化 IPv4、IPv4-mapped IPv6 与 IPv6。有代理的部署必须显式登记可信链路并启用可信代理校验，校验通过后从信任链取客户端地址。直接请求提供的 `Forwarded` 或 `X-Forwarded-For` 不参与 IP 归属。IP 用于审计和限流，主体由认证结果判定。
- 宿主的 `AuditPort` 继续接收安全诊断。按 IP 聚合与分页使用宿主私有 SQLite 的 CodeMCP 审计表，持久保存准入、拒绝和终态，按 `time/eventId`、`ip/time/eventId` 及项目、结果索引。现有[认证日志读取器](../../apps/node-host/src/logging/auth-activity.ts)面向有界 JSONL 尾部，保留认证用途。M0 固定默认保留期限、硬容量和拒绝流量预算，记录裁剪与限流汇总。显示历史覆盖范围。高频拒绝可按有界时间窗汇总并保留次数，已准入请求及未决操作保留各自的关联记录。审计存储无法持久保存准入时，拒绝发起工具调用。
- 固定审计字段白名单，记录 `time`、`eventId`、`requestId`、操作关联 ID、来源和主体、项目、阶段、结果、安全错误码、耗时及可选字节计数。日志、审计索引、错误和导出都排除文件或消息正文、相对路径、搜索词、完整参数、命令输出、令牌、Cookie、私钥和原始 MCP 会话头。处于互联链路上的日志只需服务请求 ID 即可关联。
- 首屏按需读取当前设置子页。审计用一个聚合查询返回 IP 分组与首批摘要，带稳定游标和查询水位。后续按目标 IP 读取。首版提供手动刷新，避免后台全量扫描和日志推送。设置查询页与控制命令复用现有权限入口，未授权调用无法按 IP 枚举活动。

## 发布与运行

打包版本化 Rust 二进制、systemd 单元、内部契约版本及校验清单，复用 `cell-cmcp` 专用 profile 的部署流程。宿主以实例身份、版本、已应用配置 revision 和固定目录状态判定 readiness，VMM 已运行和应用可服务分别显示。服务启动、绑定应用、认证、转发、执行、回执与停止输出可关联诊断。

升级先停止受理新请求，排空或确认在途回执，再更新制品并验证健康和双项目权限。回滚保留目录版本与历史审计，按原操作 ID 核对未决变更。首版优先验证两个只读项目、凭据轮换、故障恢复及设置审计闭环，之后逐项启用条件写入。详细关卡见[任务分解](nestos-codemcp-tasks.md)。

## 插件化与生命周期

建议把 CodeMCP 做成独立仓库发布的 **NestOS 宿主扩展包**。Rust 制品、宿主适配器、设置 UI 和部署资产由同一个版本发布。NestOS 核心只提供通用扩展注册、能力授权、路由、设置导航、审计与卸载事务。现有专用导入、HTTP 分支、菜单、文案和存储均迁出 NestOS 仓库。NestOS 仓库在迁移后可以直接构建纯宿主，CodeMCP 实现只存在于独立仓库和已安装制品中。

| 现有机制 | 可复用的扩展点 |
| --- | --- |
| [可信工具包安装](function-extensions.md) | 复用包 ID、版本、指纹、原子落盘、依赖检查与上次可用版本。新增宿主扩展描述，声明 API 前缀、设置入口、审计事件和必需能力。 |
| [宿主服务控制](../../apps/node-host/src/runtime/service-control-modules.ts) | 注册固定工作负载的启动、状态、停止与资源回收；控制权绑定已批准的目标 ID。 |
| [设置工厂](../../ui/app-settings/src/factories/settingsFactory.ts) | 消费已启用扩展的安全元数据；CodeMCP 管理页加载包内 UI，通用审计页按注册来源查询。 |
| NestOS HTTPS 入口 | 单次装配通用路由表，通过命名空间、管理员权限、超时和审计端口调度扩展；Rust 继续独立运行。 |

导入先校验包版本、宿主兼容范围、指纹与发行者信任，再写入可恢复回执。权限与依赖已有确认时，导入完成即可激活，通过同一注册快照发布路由、菜单和审计来源，现有 HTTP 宿主无需重启。新增权限、证书或 VM 尚未准备好时显示待配置，由管理员完成授权或部署后继续激活。设置与凭据用插件命名空间，凭据经宿主私密端口注入。升级保留上次可用版本，失败可回滚。

宿主适配器按插件版本运行在可终止的独立进程，主 httpd 通过受限 IPC 调度。直接把插件 JS 导入常驻 Node 进程会留下 ESM 模块缓存。设置页优先使用宿主渲染的声明式表单与表格，确有定制交互时使用独立页面生命周期和按版本隔离的静态资源。卸载撤下入口并释放视图和订阅，再终止插件进程并移除专用缓存。

卸载由宿主根据已生效版本的资源登记执行，先封闭路由并排空或核对在途操作，再释放观察与 UI。按登记身份停止和删除插件专属的 VM、卷、目录挂载、代理 socket、systemd 单元、权限规则、密钥和令牌、设置、数据库、版本化二进制及包缓存。资源创建时写入所有权和回执，清理时逐一核实归属。借用的项目源目录、通用 VMM 服务和其他插件资产保持各自的所有权。插件内部审计存储随卸载回收，宿主管理审计按既定策略保留最小卸载事实。若卸载也要求删除这类宿主记录，须按宿主独立的数据清理权限和留存策略执行。

每个清理阶段可按原操作 ID 恢复，失败时记录尚未清理的资源，禁止再次激活并显示「卸载待清理」。只有确认插件文件、资源、授权与注册项均已移除，才提交卸载完成回执。宿主中的通用回执无需携带插件运行代码。验收覆盖导入前后重启、重复导入与卸载、清理途中崩溃、同一宿主多个插件、卸载后重新安装，以及空白 NestOS 检出在缺少 CodeMCP 仓库时独立构建。宿主依赖清单、锁文件、静态产物和运行包也须通过无 CodeMCP 实现的检查。
