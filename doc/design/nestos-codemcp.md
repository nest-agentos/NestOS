# NestOS 接入 CodeMCP 设计

部署目标是 Linux microVM `cell-cmcp`。本文与[实施任务](nestos-codemcp-tasks.md)定义现行接入和演进方案。[CodeMCP Linux 设计](codemcp.md)中的 MCP 工具语义、资源预算和隔离目标作为输入。

## 已实现范围

0.1 已在临时 Firecracker VM 验证 NestOS、固定转发代理、Rust guest 服务和两个独立项目。首版用 NestOS 管理员设置登记项目来源、启停项目、签发或撤销凭据，审计支持按 IP 展开和分页。Rust 实现状态化的 `2025-11-25`、`2025-06-18` JSON 交互，提供文件读取、目录列表和单目录字面检索。首版以 guest 静态根目录清单限定可用项目来源，项目授权和凭据状态保存在 NestOS。应用数据读出前复验授权。短时读取由服务限额约束。

「设置 → 扩展 → CodeMCP」提供「CodeMCP」与「审计」两个扩展页面。CodeMCP 总开关在 NestOS 持久保存，关闭时拒绝所有项目请求和在途结果交付。重新启用时保留项目与未撤销凭据，已有 MCP 会话须重新握手。管理员仍可通过设置读取审计、签发凭据及独立管理 VM。

「CodeMCP」显示专用 `cell-cmcp` 受管单元的状态，用稳定操作 ID 发起启动、停止和重启。宿主只调用固定的 systemd 工作负载。服务端先保存准入，再等待 systemd 作业和状态复验写入终态回执。宿主重启或等待超时后保留待核对状态，查询原操作无需重新派发。

NestOS 已向 guest 发布项目配置，并使用应用版本和目录身份确认项目启用与扩权。专用工作树支持版本条件写入、补丁、删除、只读 Git 检查，以及显式授权的本地 Git 提交。协议级取消已覆盖在途项目文件读取、目录枚举、检索和 Git 检查。Streamable HTTP 支持 GET 监听与基于游标的短期续流。IP 审计支持直连与显式登记的双向 TLS 代理链。构建、验证和运行命令见 [NestOS 项目 MCP 化](codemcp-project-tasks.md)。安装步骤、证书配置与可运行验收见 [CodeMCP 部署说明](nestos-codemcp-deploy.md)。

「目录与访问」在同一张卡片中提供 VMM 直通、MCP 地址与客户端授权。管理员选择不直通、只读或读写后可批量确认。NestOS 根据 fc-server 的模板、额外委托和当前模式生成请求，携带预期布局与稳定操作 ID。fc-server 校验根盘、profile 和子目录授权，持久化选择并重挂载。运行中的目标 VM 会短暂重启，已停止的 VM 保持停止。NestOS 核对实际目录及各自模式，记录回执并审计结果。直通权限独立于网络发布和 MCP 工作树编辑权限。

在受管部署中，管理员单独保存 MCP 权限。NestOS 将项目策略和待发布的修订号写入同一事务，通过受限控制通道声明项目绑定。fc-server 检查 VMM 实际状态，经服务专用适配器调用 guest。Rust 校验来源、挂载和修订号，准备私有工作树并持久化回执。网络客户端使用既有 MCP 通道，无权调用服务控制接口。只读直通可搭配私有编辑工作树，MCP 权限变更不会重挂载。

## 架构决策

新增一个独立的 Rust `codemcp` 服务，运行于专用的 `cell-cmcp`，由 guest 内的 systemd 管理。一个服务可承载多个项目，每个项目有独立的根目录、能力范围和请求预算。每条 MCP 会话绑定一个 NestOS 项目，客户端用该项目的 URL 连接。

NestOS httpd 在进程内加载已审批的 TypeScript 适配器。适配器为 MCP 客户端注册 HTTPS 入口，处理项目 Bearer、授权和时限，通过已有 vsock 通道调用 guest，直接使用 NestOS 的 SeqFile 审计接口。Rust 服务负责 MCP 协议、工具执行、目录隔离和实际结果。管理员通过扩展页面管理服务、项目、认证与 VMM，并按 IP 查询近期操作。

~~~mermaid
flowchart LR
    Client["MCP 客户端"] -->|"HTTPS · 项目 URL"| Gateway["NestOS httpd · CodeMCP 网关"]
    Admin["NestOS 设置"] -->|"现有管理员认证"| Gateway
    Gateway <-->|"项目配置、授权"| Store["扩展私有状态"]
    Gateway -->|"进程内审计接口"| Audit["NestOS SeqFile"]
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
| NestOS Node 宿主 | 使用 [通用宿主扩展](host-extensions.md)注册管理接口、专用 MCP 入口和设置页面。NestOS 复用现有管理员认证及 SeqFile 审计，项目授权规则由扩展提供。 |
| VMM 与部署 | 复用 [Firecracker vsock](../../tools/fc-server/README.md#边界与接口)、受管 VM 和制品升级流程。独立宿主代理固定 Firecracker socket 路径与端口，部署配置提供可绑定的目录来源。 |
| Rust 独立服务 | [独立 Cargo crate](https://github.com/nest-agentos/codemcp/blob/main/Cargo.toml)使用 Tokio、Axum、Serde 和 rustls，随 Cargo.lock 产出 Linux 二进制。首版含精简 MCP 方法分派，协议扩展阶段评估 SDK 复用。[CodeMCP 独立仓库](https://github.com/nest-agentos/codemcp) |
| 设置与共享契约 | 扩展提供原生 DOM 设置及审计页面，共享契约处理宿主管理员读模型、命令和回执。沿用[用户与权限](multi-user-management.md#权限配置页面)的管理员入口与校验。 |

CodeMCP 业务留在独立服务及其宿主适配层。NestOS 内部的 Session 或 Flow 若要使用它，按[现有 MCP 客户端配置](tool-skill-mcp-capabilities.md)登记同一个项目 URL。Cells 文件、Harness 与 durable-kernel 继续各自拥有生命周期。

## 服务间认证与加密

**NestOS 和 CodeMCP 无需预先配置共享对称密钥。** 两端各自持有私钥，通过 TLS 1.3 双向校验证书和预期服务身份。TLS 握手派生每条连接的对称流量密钥，应用消息由 TLS 加密并校验完整性。项目授权仍由 NestOS 根据当前主体和配置裁决。 [TLS 1.3 规范](https://www.rfc-editor.org/rfc/rfc9846.html)

- 内部链路选用 **TLS 1.3 mTLS over vsock**。宿主代理只连接 `cell-cmcp` 的 Firecracker socket，并固定 guest 端口为 5040。NestOS 通过由 systemd 创建的本地 Unix socket 连接代理，使用字节流建立端到端 TLS。
- 现有 [VMM API 管理凭据](../../tools/fc-server/src/api.rs)覆盖整个管理实例，由部署侧持有。业务进程通过 Unix socket 的专用账号组权限准入，持有自身 TLS 私钥。代理接受的是固定目标的字节流，VM、port 和 Firecracker 路径由部署单元决定。
- vsock 的 CID 表示宿主或 VM，无法代表宿主进程身份。Firecracker 的宿主 vsock Unix socket 留在 VMM 专用目录，只允许运行它的服务访问。NestOS 使用专用服务账号，连接凭据和 TLS 私钥由该账号独占读取。其他进程即使建立字节通道，也须通过 CodeMCP 的证书身份检查才能读取数据。共享宿主 root、NestOS 服务账号或 guest root 的进程属于同一信任域。 [Linux vsock](https://man7.org/linux/man-pages/man7/vsock.7.html) · [Firecracker vsock](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md)
- 证书由部署注入私有目录。NestOS 校验 CodeMCP 的服务 SAN，CodeMCP 校验客户端证书的信任链和固定的叶证书 SHA-256 指纹。配置发布扩展可使用分别授权的身份。TLS 禁用 0-RTT。轮换先安装重叠信任，再更换证书并排空旧连接，最后删除旧信任。证书过期、错配或轮换失败时拒绝受影响的连接。
- NestOS 丢弃客户端提交的内部头、转发身份和连接专用头。在通过 mTLS 的数据请求上重建 `requestId`、`principalId`、`bindingId`、绑定与授权 revision、允许能力与执行期限。Rust 校验发送身份、字段、时限、会话绑定及本地根目录上限。客户端 Bearer、Cookie 和原始源 IP 保留在 NestOS 边界内。 [MCP 授权与令牌传递](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-passthrough)

## 客户端认证与项目配置

客户端使用 NestOS 提供的 HTTPS 专用入口 `/mcp/codemcp/{projectId}`。首版面向已登记的 MCP 客户端，使用 NestOS 签发的项目级不透明 Bearer。现有 NestOS 页面照常使用证书或登录会话，管理 API 继续走现有认证和管理员校验。0.6.5 支持[预登记的公共与机密客户端 OAuth 2.1 授权码流程](../../mcp/codemcp/nestos/README.md#oauth-21-授权码)。公开元数据指向同源授权服务器。S256 PKCE、精确回调地址、项目资源和管理员确认共同约束令牌签发。访问令牌有效期为一小时和客户端剩余期限中的较短者，暂不签发刷新令牌。0.6.7 通过[连接 Gemini](../../mcp/codemcp/nestos/README.md#连接-gemini)支持显式开启的动态注册。临时登记仅存在内存中，首次审批时绑定单个项目、账号与所选回调，权限受客户端申请、项目、已应用发布和管理员选择共同约束。 [MCP HTTP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)

- 网关在每次 `POST`、`GET`、`DELETE` 上验证凭据、账号启停与项目权限。每条凭据绑定一个账号和一个项目，客户端有多个项目时配置多个 URL。令牌至少 256 位随机熵，签发或轮换时只展示一次。宿主私有凭据存储保留校验摘要、凭据 ID、归属、有效期和撤销状态。令牌通过 Authorization 请求头提交。
- 手动授权默认有效期 30 天，可指定天数、到期日期或永久有效（`expiresAt = -1`）。管理员在到期前续期时，宿主按项目、凭据 ID 和原到期时间核对，仅延长有效期，保留令牌摘要、权限和使用记录。禁止续期已过期、已撤销或 OAuth 短期访问令牌。重复请求按同一操作 ID 和输入核对原回执。续期不改变服务开关或 VMM 状态。
- OAuth 客户端与手动令牌从目录的「新建授权」入口管理。机密客户端使用独立随机密钥，首次登记回执仅展示一次，独立持久化摘要。公共客户端不接受密钥。客户端授权可单独延长或移除，移除会撤销关联令牌。申请范围须同时满足账号、项目、客户端和已生效绑定的权限上限。未声明范围时只读。
- 项目 URL 复用既有 [NestOS 项目 ID](../agent-workflows.md#项目身份约定)。从宿主声明的允许来源中选择项目快照或挂载，保存稳定的 `bindingId`、`projectId`、`sourceRef`、目录身份、`bindingRevision`、能力上限和启用状态。调用参数只接收项目内相对路径。设置页只选择可登记来源，配置和版本由 NestOS 发布给 Rust 服务。
- 项目能力首版为 `read`。后续加 `write` 与单独评审的 `checks`。已登记的每个工具通过服务契约声明所属能力，生效范围取账号状态、项目授权、凭据范围、已生效绑定和 Rust 本地能力上限的交集。只读凭据签发到读写项目仍只有读取能力。列表和调用使用同一判定，工具注解只用于客户端提示。
- Firecracker 当前每台 VM 最多一个 virtio-fs 目录。首版使用专门准备的单棵导出树，每个绑定指向其中一个独立项目子目录，并在 guest 对每个项目固定目录句柄。也可由部署为各项目准备独立块卷。绑定登记拒绝目录别名和父子重叠，宿主导出范围限于 CodeMCP 专用项目。部署验收明确记录项目数据来自副本还是直通。 [现有目录直通约束](../../tools/fc-server/README.md#virtio-fs-目录直通)
- 管理命令携带稳定 `operationId` 和期望 revision。NestOS 保存期望配置及发布状态，Rust 按同一 ID 原子应用并返回已应用 revision 和目录身份。新增、换根及扩权等到确认后生效。停用、撤销与降权立即在网关生效，关闭相关 SSE 并发出取消机会，报告进行中操作的实际结果。换根先停发旧绑定并排空，再启用新绑定。过去的写操作已进入提交阶段时，仍须核对回执。
- 节点失联时页面区分已保存待生效、生效、失败和结果待核对，并显示安全错误码。重连先按原 ID 查询应用版本或回执，配置发布重试只送同一版本和 ID。已经被新版本取代的未决发布有独立终态。账号授权 revision 变化使旧会话失效，按当前授权重新握手。项目移除保留历史审计索引及身份，目录删除走独立的资源生命周期。

## MCP 转发与回执

0.6.0 起支持 [MCP 2026-07-28 的无状态请求](https://modelcontextprotocol.io/specification/2026-07-28/basic/lifecycle)。NestOS 对每次 POST 核对凭据与绑定，转发版本、方法和名称头。Rust 核对请求体并为该请求单独执行工具，支持可选的 server/discover。握手、协议会话与续流逻辑仅适用于下列旧版。参见[请求示例](../../mcp/codemcp/nestos/README.md#mcp-http-客户端)。

旧版已通过 `2025-11-25`、`2025-06-18`、`2025-03-26` 客户端契约验收。Rust 负责版本协商、JSON-RPC 和会话，宿主转发会话和版本头。Streamable HTTP 支持 `POST` JSON 或 SSE、`GET` 监听及 `DELETE` 关闭会话。`2025-11-25` 的 POST SSE 先发送游标，客户端可用 `Last-Event-ID` 续流。`2025-03-26` 支持限额批次及旧工具结果格式。独立 stdio 适配可作为后续客户端实验。 [Rust MCP SDK](https://github.com/modelcontextprotocol/rust-sdk) · [2025-11-25 传输](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [2025-06-18 传输](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) · [2025-03-26 传输](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports)

1. 网关验证 Host、Origin、来源 IP、凭据和项目权限，限制请求体、并发、队列与速率。认证通过后只解析 MCP 审计和准入所需的有界字段，保留原有 JSON-RPC ID 和工具参数的协议语义。
2. 网关固定服务目的端、主体、项目和授权快照，保存审计准入记录，再经 mTLS 转发。Rust 将会话绑定到主体、凭据 ID、项目、binding/grant revision 与进程 epoch。普通调用、取消与会话关闭都检查同一绑定。服务重启后用 `404` 告知已授权的客户端重新初始化。
3. 网关白名单转发协议头，按同一会话和授权快照签发并查找 SSE 游标，复验交付权限。断连只中断送达，原请求继续执行并保留终态。恢复游标只读取原流，执行与恢复分别写入审计。终态内存缓存保留最多 120 秒，每会话四条，全局八条，宿主重启后按原操作 ID 查询持久回执。取消通知绑定同一已授权会话和原 JSON-RPC ID。后台任务使用自己的取消指令。 [MCP 传输的断连处理](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server) · [MCP 取消](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)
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
| 首版只读 | `read_file`、`list_directory`、`search_files` 和 `git_inspect`。按文件大小、目录项、匹配数、耗时和输出大小限制。读文件返回受控范围的内容和版本依据。专用工作树的 Git 查询使用只读沙箱，支持状态、指定文件相对 HEAD 的差异及最近提交 ID。 |
| 条件写入 | `edit_file`、`write_file`、`delete_file` 和回执查询。覆盖、修改和删除须指定当前内容版本，创建须指定目标不存在。先交付单文件替换与单文件补丁，删除先限单文件。 |
| 本地 Git 提交 | `get_git_head`、`git_commit` 和 `get_git_commit`。管理员为指定来源与凭据授权，客户端提交预期分支头和文件内容版本。提交写入专用工作树的受管分支，沿用稳定操作 ID 和持久回执。 |
| 后续执行能力 | 评审后按项目发布固定标识的构建、格式检查和测试 profile。由部署声明工作目录、可执行程序、资源和可见目录，默认断网。原稿中的通用命令、任意后台任务和可写项目执行另行评审。 |

- Rust 固定已授权根目录 FD，按相对路径打开文件和父目录，使用 Linux `openat2` 的根内、拒绝符号链接和子挂载约束。枚举、读取和写入都从该边界进入，拒绝特殊文件及未经专用工作区策略确认的硬链接。预先校验路径后再用普通字符串打开会留下竞态，发布验收使用实际 guest 内核与文件系统。 [Linux openat2](https://man7.org/linux/man-pages/man2/openat2.2.html)
- 搜索使用过滤后的同一文件视图。Git 工具仅取得所需的项目及 Git 元数据，只读隔离、固定参数、清理环境、限制外部辅助程序和共享 Git 指向。被保护的内容范围对列表、搜索和 Git 输出一并验证，无法保证时下架相应能力。
- 写入在项目锁内复核授权、目录身份和文件版本，持久记录写入意图后，再在同一目录落盘并原子提交。提交回执持久化后才能报告成功。能力仅对已有独占写入保障并通过原子语义验收的工作区开放。存在宿主编辑器、同步器或其他直接写入者的共享目录首版保留为只读，CodeMCP 自己的锁无法约束这些写入者。
- Rust 在 guest 私有目录持久化变更台账和服务配置，项目目录及工作子进程均无法访问该目录。重启后根据意图、原回执和文件系统证据核对。无法确认归属或持久性的操作保留 `unknown`，阻止相关目标的冲突修改，直到完成有审计的人工核对。文件当前内容相同只能作为核对证据。回执留存和防重边界由版本契约公布，未决项不因窗口过期而解除。
- 检查任务上线前用项目级沙箱及独立资源配额验证目录、凭据、网络和生命周期隔离。失败关闭该能力。服务整体无 root 权限，固定 CPU、内存、进程数、输出与运行期限。超时、撤销或服务停止触发受管回收，并记录确认的退出或回收待核对状态。 [已有系统沙箱设计](system-sandbox.md) · [Linux cgroup v2](https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html)

## 设置中的 IP 审计

页面为「设置 → 审计」，复用现有管理员授权和设置导航。默认每页 20 个规范化 IP，按最后操作时间倒序，每组随页返回最近 5 条操作摘要，展开后按该 IP 查询下一页。支持按时间范围、IP、项目和结果过滤。显示时间、已认证账号、项目、操作、阶段、结果、具体错误码、耗时和请求关联 ID。无凭据的请求显示为未认证，无法判定地址的请求归入「未知来源」。共享 NAT 下的不同账号分别展示。审计摘要区分执行与响应送达。

- 默认从 TLS 连接对端取 IP，归一化 IPv4、IPv4-mapped IPv6 与 IPv6。配置可信代理时，校验对端精确 IP、指定 CA 和叶证书指纹。通过校验后，从 `X-Forwarded-For` 右侧跳过已登记代理，采用首个未登记地址。IP 用于审计和限流，主体由 Bearer 认证结果判定。 [转发链地址选择](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Forwarded-For#selecting_an_ip_address)
- 宿主的 `AuditPort` 将经过校验的事件追加到扩展私有 SeqFile。查询从同一快照中读取最近 14 天、最多 4,000 条事件，按序号水位和游标分页。扩展 SQLite 保存项目、凭据摘要、操作回执和待写入审计的记录。审计存储无法持久保存准入时，拒绝发起工具调用。NestOS 认证事件继续由[认证日志读取器](../../apps/node-host/src/logging/auth-activity.ts)读取。
- 固定审计字段白名单，记录 `time`、`eventId`、`requestId`、操作关联 ID、来源和主体、项目、阶段、结果、安全错误码、耗时及可选字节计数。日志、审计索引、错误和导出都排除文件或消息正文、相对路径、搜索词、完整参数、命令输出、令牌、Cookie、私钥和原始 MCP 会话头。处于互联链路上的日志只需服务请求 ID 即可关联。
- CodeMCP 在扩展内用版本化阶段后缀保留 MCP POST 诊断，随现有审计页查询还原方法、请求头与正文的协议版本、握手响应版本及 HTTP 状态。先判定授权，401 仅在配额内对小型 JSON 做限时解析，不执行工具或创建会话。方法采用固定枚举，版本限定日期格式。详见[连接诊断](../../mcp/codemcp/nestos/README.md#0610-诊断-mcp-连接)。
- 首屏按需读取当前设置子页。审计用一个聚合查询返回 IP 分组与首批摘要，带稳定游标和查询水位。后续按目标 IP 读取。首版提供手动刷新，避免后台全量扫描和日志推送。设置查询页与控制命令复用现有权限入口，未授权调用无法按 IP 枚举活动。

## 发布与运行

打包版本化 Rust 二进制、systemd 单元、内部契约版本及校验清单，复用 `cell-cmcp` 专用 profile 的部署流程。宿主以实例身份、版本、已应用配置 revision 和固定目录状态判定 readiness，VMM 已运行和应用可服务分别显示。服务启动、绑定应用、认证、转发、执行、回执与停止输出可关联诊断。

升级先停止受理新请求，排空或确认在途回执，再更新制品并验证健康和双项目权限。回滚保留目录版本与历史审计，按原操作 ID 核对未决变更。首版优先验证两个只读项目、凭据轮换、故障恢复及设置审计闭环，之后逐项启用条件写入。详细关卡见[任务分解](nestos-codemcp-tasks.md)。

## 插件化与生命周期

[CodeMCP 独立仓库](https://github.com/nest-agentos/codemcp)包含 Rust guest、TypeScript 宿主适配器和设置页面。NestOS 直接调用适配器函数，由宿主管理 HTTPS 入口与审计端口。插件启用后在 httpd 启动时自动恢复，界面只负责配置和观察。沿用 Rust 的固定目的 Unix socket 代理跨过 Firecracker jail 的权限边界，它只搬运同一条 mTLS 会话的字节流。

管理员可在 CodeMCP 页面暂停所有项目访问，保留审计和 VMM 管理。扩展目录中的停用操作关闭适配器监听和管理接口，保留数据供再次启用。卸载还执行预登记的资源清理计划，销毁独占 VM、软件包、凭据、审计和部署单元。挂载的共享项目数据保留。通用包格式、宿主授权和资源移除流程见[宿主扩展](host-extensions.md)。
