# HTTP 应用宿主

`apps/http-app` 在 Node.js 中按显式认证模式装配 ApplicationRuntime。生产使用 `multi-user` 并按 mTLS 用户隔离。浏览器使用与 Web 相同的 HTML、CSS、工作区配置、编辑器工厂和 `app-shell.initApp()`，通过服务端口操作后端，不创建 IndexedDB、LLM 或 Kernel Runtime。Tauri 仍通过本地端口注入同一套 UI。CLI 的 `-d` 模式见 [CLI HTTP 模式](http-mode.md)。

## 模块和所有权

| 模块 | 职责 |
|---|---|
| [app-contracts/services](../shared/app-contracts/src/services.ts) | ApplicationClient 前端能力；应用操作异步，快照 selector 同步 |
| [app-shell](../ui/app-shell/src/bootstrap.ts) | 唯一 UI 装配入口；项目、文件、设置、工具箱、数字分身及 Flow 使用原组件 |
| [HTTP 客户端](../shared/app-transport/src/http/view-client.ts) | HTTP 调用、SSE 接收、回调回复与连接状态 |
| [应用能力描述](../shared/app-transport/src/application/capabilities.ts) | 显式方法、字段、查询模式、观察和失效；按 ApplicationBackend 校验方法覆盖 |
| [传输机制](../shared/app-transport/src/rpc/peer.ts) | 注入能力描述；编码、远程句柄、版本、资源借用与撤销 |
| [工作台读模型](../backend/app-core/src/host/workbench-view.ts) | 一次装配侧栏文件视图、生命周期、检索、当前项目、聊天控制和可选首目录/导航数据 |
| [视图缓存](../shared/app-transport/src/rpc/view-cache.ts) | 纯字段差分、版本补丁与追加内容；业务失效关系由应用描述提供 |
| [视图宿主](../apps/node-host/src/http/view-services.ts) | 绑定统一应用门面和每个浏览器的独立会话绑定 |
| [HTTP API](../apps/node-host/src/http/view-api.ts) | 客户端证书指纹与 clientId 隔离、事件连接、空闲回收 |
| [存储保护](../apps/node-host/src/storage/host-storage.ts) | 数据根路径、内部目录和符号链接检查；存储不经过 HTTP |

目录隔离与远程行为一致性分别验证。Web、Tauri 与 HTTP 共用 app-core/host 的应用门面；UI 不传仓储、内核或构造工厂，任务详情和工具箱在后端聚合。同步/异步返回契约显式声明，传输适配持有远端对象句柄；`app-shell`、`llm-ui`、`app-settings` 不识别 HTTP、URL 或证书。

运行时、存储、租约、扫描和任务执行属于 daemon。浏览器只拥有视图绑定、文件视图和订阅。各浏览器的 Session 绑定独立；默认模式共用同一份持久化数据与 Kernel，多用户模式只在同一 userId 内共享。

`pnpm httpd` 和 `pnpm httpd:dev` 沿用启动环境中的 `http_proxy` / `https_proxy`（也支持大写）及 `no_proxy` / `NO_PROXY`。存在非空 HTTP(S) 代理地址且未显式设置 `NODE_USE_ENV_PROXY` 时，启动器为后端进程自动启用 Node 环境代理，无需每次额外设置开关；地址、大小写优先级和绕过规则由 Node 处理。显式 `NODE_USE_ENV_PROXY=0` 保持关闭，没有代理地址时保持默认行为；启动器不修改父进程环境。此规则属于宿主启动层，不进入前端、app-core 或 LLM Provider。

HTTP 配置优先读取启动目录下的 `nestos.json`，不存在时使用原 XDG 配置目录。启动目录遵循 `INIT_CWD`，否则使用进程 cwd。选中配置后的相对路径均相对于配置文件目录；本地配置损坏时明确报错，不静默回退其他 profile。启动输出 `[HTTP] Config:` 显示实际文件及来源。CLI 和桌面宿主的默认配置定位不变。

单用户启动会输出 ANSI **红色加粗**的 `【单用户模式：admin】` 提示，并写入 `server.mode` 审计事件；提示即使在日志重定向时也保留样式控制码。

外部工具包的网页 OAuth 由 admin 在“工具箱 → 工具包 → 我的数据连接 → 管理员：授权应用配置”保存一次 Client ID、Secret 和完整 HTTPS 回调 `/api/tool-connections/callback`。普通用户只需点击“连接账号”并同意权限，各自的令牌仍隔离保存。应用配置位于宿主 `authDir/tool-oauth-applications/`，多用户共用，修改无需重启用户运行时；更换应用配置后旧授权必须重新连接。可选 `http.publicOrigin`（例如 `https://nestos.example.com:2000`）用于预填回调及兼容旧个人客户端；未设置不妨碍使用界面已保存的应用回调。管理员须在供应商登记地址，授权浏览器须携带本用户客户端证书。细节见[外部功能扩展](design/function-extensions.md)。

## 消息通道

多用户宿主可按平台启用微信、Slack、Discord、Telegram 和 Microsoft Teams。管理员通过 `http.channel` 设置部署开关，通过 `channel.use` 授权用户。各用户在「设置 → 消息通道」配置自有 Bot，选择项目和 Agent，并确认从单人私聊收到的外部身份。Teams 的公网回调由单独的 HTTPS 入口转发到宿主回环端口，工作台继续使用客户端证书验证。

HTTP release 从已初始化的 Channel checkout 一起构建 `channel/host.mjs` 和 `channel/build.json`，并在 release 校验中核对根仓与 Channel 的版本。部署前确认 Channel checkout 对应根仓记录的 gitlink。平台配置、所需权限、回调代理与手工验收见 [专属 Bot 指南](../channel/PERSONAL-BOTS.md)。

## mTLS 多用户与可迁移 home

在启动目录的 `nestos.json` 中配置用户目录和证书映射：

```json
{
  "rootDir": "/srv/nestos",
  "http": {
    "authMode": "multi-user",
    "certDir": "/srv/nestos-host/certs",
    "authDir": "/srv/nestos-host/auth",
    "usersDir": "/srv/nestos/home",
    "mtls": {
      "clients": {
        "<admin证书的64位小写SHA256指纹>": {"userId": "admin"},
        "<li证书的64位小写SHA256指纹>": {"userId": "li"},
        "<sxw证书的64位小写SHA256指纹>": {"userId": "sxw"}
      }
    }
  }
}
```

生产启动要求 `http.authMode` 或 `--auth-mode` 显式为 `multi-user`，并提供 `http.usersDir` 或 `--users-dir`。配置与命令行的模式冲突时停止启动。默认使用客户端证书认证。配置了 `http.mtls.clients` 后，它是基础登记来源，每次认证重新读取。删除或损坏它会拒绝证书认证。未配置 `http.mtls` 时读取证书目录的 `clients.json`，其对象格式与 `clients` 相同。旧指纹数组在迁移前无法用于登录。

管理员在「设置 → 账号与登录证书」添加、启用、停用或删除账号，并按设备签发、更新、启用、停用或吊销登录证书。账号删除后保留用户目录，账号 ID 不再分配。停用、删除、更新和吊销会断开受影响的已有连接。管理页会保护当前登录的管理员证书。更新这张证书时，先签发另一张，换到新证书登录后处理旧证书。

多用户宿主可在 `nestos.json` 设置 `http.passwordLogin: true`。管理员仍需登记的客户端证书。普通账号可保留证书，也可由管理员单独设置至少 15 个字符的登录密码。未认证的浏览器访问密码登录入口时进入 `/login`，输入账号和登录密码即可进入。密码用户可访问 `/logout` 退出。证书包导入密码继续用于本机导入 `.p12`。

登录密码只保存带盐的 scrypt 校验值。密码会话由宿主签发和验证，HTTPS Cookie 使用 `Secure`、`HttpOnly` 和 `SameSite=Strict`。普通刷新和宿主重启会沿用仍有效的会话。登录页默认签发浏览器会话 Cookie，勾选「在此设备保持登录」后才签发带 12 小时期限的持久 Cookie。这个选项只保存登录会话凭据，密码的保存由浏览器或密码管理器控制。

宿主在私有的 `_meta/user-permissions/password-sessions.sqlite` 中保存会话令牌摘要、账号、凭据绑定和到期时间。会话最多持续 12 小时。退出、密码重设或关闭、账号停用或删除会撤销相关会话。重新启用账号也不会恢复旧会话。首次启用持久存储前签发的会话需要重新登录。登录尝试按来源和账号限速。密码入口允许浏览器在 TLS 握手时省略客户端证书，业务请求仍由服务端凭据绑定到对应的用户 Runtime。

设置 `http.passwordLoginPort: 2001` 后，NestOS 在 `127.0.0.1:2001` 单独监听普通账号密码登录。主 HTTPS 监听始终要求已登记的客户端证书。SSH 隧道可以将公网 `2001` 转发到该回环端口，停止隧道即可关闭公网入口。两个监听共用账号和用户 Runtime。

未设置 `http.passwordLoginPort` 时，密码和证书使用同一个 HTTPS 监听，`http.passwordLoginAddresses` 可按连接的本地地址限制密码登录。独立端口启用时优先采用端口划分。要关闭 NestOS 的密码监听，关闭 `http.passwordLogin` 并移除 `http.passwordLoginPort`。

普通账号的 SSH 目标由宿主在 `nestos.json` 的 `http.sshVmmTargets` 中按账号指定。每项包含 `vmId`、固定 IPv4 `host`、`port` 和从 VMM 核实的 SHA-256 主机密钥 `fingerprint`。没有分配 VMM 的账号不能通过 NestOS 打开 SSH。保存目标、检查或确认指纹、打开 Shell 都检查同一授权。VMM 换地址或主机密钥后，管理员核对并更新宿主配置，再重启 HTTP 宿主。已有连接保留在各账号的私有配置中，只有当前授权匹配的目标可以连接。

在线签发使用宿主私有的本地 CA 签名密钥，由管理员下载 `.p12` 和导入密码。页面仅在签发或更新成功后返回证书包，退出页面后重新签发。操作只修改数据根 `_meta/user-permissions/accounts.json` 和现有账户权限策略。部署文件中的基础证书登记继续生效，并受停用和吊销决定约束。

HTTPS 通过 TLS ALPN 协商 HTTP/2，并兼容 HTTP/1.1 客户端。两种协议沿用同一套客户端证书登记、账号固定和同源校验。HTTP/2 将两类 SSE 与文件、查询及写入分配到各自的流，审计可按 ALPN、HTTP 版本和连接 ID 核对。关闭时先结束事件流并排空请求，超过现有 5 秒上限后断开残留连接。

同一页面可按用户及失败状态查询近期认证日志，最多返回 100 条匹配记录。日志包括 TLS 握手失败、成功认证、证书或账号被拒、登录用户变化，以及管理员的账号和证书操作。可按时间、来源地址、用户、证书指纹、连接 ID 或请求 ID 关联到 `httpd.audit.jsonl` 及其轮转文件。私钥、导入密码和证书包不写入日志。

使用现有 CA 签发独立用户证书：

```bash
pnpm httpd --create-user-cert li
pnpm httpd --create-user-cert sxw
```

命令生成 `certDir/users/<userId>/browser-client.p12` 和 `client-password.txt`，输出证书指纹供填写上述映射，不自动登记，不覆盖已有用户证书，不打印密码。用户导入自己的 p12；admin 继续使用原证书，也拥有独立数据目录。

userId 必须匹配 `[a-z][a-z0-9_-]{0,63}`，不能用客户端参数或证书 CN 选择目录。多张证书可以登记为同一 userId；换证保留 userId 即保留数据。至少登记一张 admin 证书。登记非 admin 身份后，未开启多用户的宿主拒绝启动和访问，避免误入旧共享 Runtime。每次请求重新核对当前凭据。SSE 周期性重新验证原证书或密码会话及其 userId，撤销后结束原事件流。浏览器通过认证后的 `/api/identity` 确认身份并钉住后续请求，身份变化时必须重新加载。

```bash
# 新安装先生成证书并按上面的示例配置目录
pnpm httpd:auth init
pnpm httpd:auth check
pnpm httpd
```

`pnpm httpd:auth` 运行离线工具并退出，不启动服务。新安装的 `init` 只接受空的用户根，创建私有的 `<root>/_meta/http-auth-v1.json` 和 `<usersDir>/.nestos-users-v1.json`，保存两处目录的设备号、inode 与同一随机登记 ID。正常启动要求标记匹配。用户目录与元数据目录由宿主本人拥有，Unix 权限为 0700，数据根禁止组和其他用户写入。挂载丢失、标记被复制到其他目录或所有者变化时在监听前退出。原目录同文件系统改名后仍可使用。请在升级或跨设备恢复前验证离线副本，禁止直接复制标记后启动。

首次从旧安装升级时，先停止本机的服务管理器自启任务，执行 `pnpm httpd:stop` 并通过 `pnpm httpd:status` 确认启动器和宿主都已退出，再备份数据。旧启动器无法安全处理新认证协议，向它发送切换或重启请求会收到 `HTTPD_LAUNCHER_UPGRADE_REQUIRED`。确认每个旧指纹的实际归属，以 `http.mtls.clients` 相同的对象格式建立 0600 的独立映射文件。旧数组与映射必须逐项吻合。现有登记已经是对象时省略两处 `--auth-mapping`。

```bash
pnpm httpd:auth plan --auth-mapping /private/verified-clients.json
pnpm httpd:auth apply --auth-mapping /private/verified-clients.json
pnpm httpd:auth check
```

`plan` 检查归属冲突、证书、账户、版本和缺省权限，返回涉及的数量，不改写数据或登记标记。`apply` 持有宿主排他锁、按原状态核对，并将更改前的登记与模块策略写入私有 `_meta/http-auth-migration-v1.json`。普通用户缺失的 `mcp.use` 补为关闭，已有拒绝和白名单保留，未绑定当前策略版本的旧委托作废。再次执行 `apply` 预期 `changes=0`。没有策略或登记变化时没有备份文件。仅需恢复旧模块格式时执行 `pnpm httpd:auth rollback`。回滚拒绝覆盖迁移后的账号或权限变动，保留显式证书归属、目录身份和撤销记录。检查通过后从当前代码运行 `pnpm httpd:deploy` 冷启动，再恢复服务管理器的自启设置。迁移工具的 `rollback` 只处理数据，不授权旧程序重新启动。

开发机可在独立配置和空闲开发数据根使用 `pnpm httpd:dev --auth-mode single-user-dev --host 127.0.0.1`。此模式只接受 `127.0.0.1` 或 `::1`，禁止携带用户根，禁止复用已登记的多用户根，也不开放外部 MCP。正式 release 拒绝该模式。

启动先打开 admin，完成公共配置初始化，再恢复所有已登记用户，全部成功后才监听。请求只能进入证书所属的 Runtime/ViewApi；同一用户的新窗口复用该 Runtime，不同用户的相同 clientId、Session ID 和逻辑路径不会选择到同一份私有存储。新增登记的用户在首次应用请求时初始化，并复用初始化中的 Promise；最多同时保留 100 个用户 Runtime。关闭网页不停止后台任务，宿主退出才依次释放流、视图、Runtime、数据库和锁。当前实现面向少量用户，每用户仍有独立 Kernel、工具装配与后台恢复开销。

远程项目挂载和本地会话记录归各用户所有；不同用户可以挂载同一远程目录。Cells 节点配置与凭据归各用户目录；不同 NestOS 用户若使用同一远端凭据，在 Cells 上仍代表同一 principal，其项目和原生会话按该 principal 授权。需要远端身份隔离时必须配置不同凭据；挂载复用优先核对已验证 principal；未验证的 Bearer 连接按凭据引用区分，不能因为用户名都为空而合并。HTTP 宿主租约使用 `httpd` 标识，历史 `cli` 租约仍按原有效期处理。
httpd 为每个已加载的用户运行时定时检查其 Cells 连接。首次检查在运行时就绪约 5 秒后进行，随后在每轮完成 60 秒后重试。检查复用节点和挂载探测，运行时停止时取消在途检查。工具箱的 Cells 列表也可按节点立即检查。

多用户工具包安装到 `<rootDir>/tools/<包名>/<版本>`，登记文件为 `<rootDir>/etc/tool-packages.json`；所有用户加载同一份工具代码，运行数据仍归各自用户。工具包源沿用 `NESTOS_TOOL_PACKAGE_DIRS` 或启动目录的 `tools/`。`bin/` 可用于命令行入口，不作为工具注册依据。 可信包 `toolbox.yaml` 的 `preinstall: true` 在启动时预装，默认按用户停用；每用户启用及普通默认参数位于 `.nestos/private/tool-preferences/preferences.json`，认证连接仍单独保存。共享代码、组织空间不共享这些个人设置。

物理布局：

```text
/srv/nestos/
├── _meta/                          宿主互斥锁
├── etc/                            所有用户共用，只有 admin 可修改
│   ├── llm/                        Provider、Connection、MCP、Skill、定价与提示配置
│   ├── agents/                     公共 Agent 定义
│   ├── flows/                      公共 Flow 定义
│   └── _meta/                      公共配置的 SQLite 索引和记录
└── home/
    ├── admin/
    │   ├── notes/、projects/、…     用户正文
    │   └── .nestos/
    │       ├── state/              私有逻辑根，含 etc、var/lib、var/log 等
    │       ├── meta/               私有 SQLite 索引与 SeqFile 记录
    │       ├── private/            个人 OAuth 授权，不进入 VFS
    │       ├── logs/               用户宿主审计
    │       ├── host-lock/          用户数据包互斥锁
    │       └── swap/               启用 editorSwap 时的私有恢复文件
    ├── li/
    │   └── …
    └── sxw/
        └── …
```

Runtime 内继续使用既有 `/home/admin` 作为“当前用户 home”的逻辑别名，不代表服务器 admin 的物理目录。宿主 `UserFiles` 将该路径映射到当前用户 home，将其他私有路径留在 `.nestos/state`；记录键仍沿用原逻辑路径，正文、会话和项目记录共用一个用户索引，保留既有事务边界。顶层 `.nestos` 不允许通过用户文件能力、链接或普通目录遍历访问；项目内部已有的 `.nestos` 会话布局不受此规则影响。

Node SQLite 每个连接最多保留 128 个预编译 SQL 语句，变长批量查询超出容量后淘汰旧语句。缓存只复用语句编译，不缓存读取结果；参数绑定、事务、回滚、rename journal 核对与连接隔离保持原语义，关闭连接释放引用。会话切换的 CLI 隔离复现与 CPU/事务计时见 [CLI 与 HTTP 模式](./http-mode.md)。

公共配置只有 admin 可写，普通用户通过同一份配置执行，公共密钥仍由服务端执行路径使用；普通用户的完整配置查询返回脱敏结果，原始 `/etc/llm` 文档不通过普通用户文件或设置偏好读取接口开放。个人偏好、默认项目、远程项目连接登记、会话、任务、草稿、费用记录和 OAuth 授权都留在用户目录中。共享 MCP 端点或外部项目是否具有用户隔离能力取决于外部服务及其授权，不能因本地 Runtime 隔离就假定远端也隔离。公共配置修改后重启 httpd，使所有用户重新加载配置；当前不承诺跨 Runtime 配置热更新。

浏览器 DTO 缓存和文件恢复副本按认证 userId 分区；跨账号不消费原有未分区恢复副本。已打开页面遇到证书重新分配时停止复用旧状态，重新加载后进入新的用户空间。

### 公网域名证书与内部证书共存

在私有 `certDir` 内可选放置 `sni.pem`，按顺序拼接服务器叶证书、中间证书和匹配的私钥。文件属于 httpd 账号，权限 0600，禁止链接。新 TLS 握手按 DNS SAN 精确选择，最多每 5 秒重新读取一次。无 SNI 或不匹配时沿用 server.crt 和 server.key。客户端信任根始终使用 ca.crt，客户端登记、停用和密码登录端口策略保持不变。

[续签工具](../scripts/nestos-http-certificate) 使用已安装的 root 所有的 nestos-codemcp-certificate 助手、Certbot 目录和共享 HTTP-01 锁。先签发名称为 `nestos-首个域名` 的 Certbot 证书，确保所有域名的 80 端口都能到达验证监听。将脚本安装到 /usr/local/libexec 后，定时以 root 调用，逐个传入 `--domain`，另传 `--user` 与 `--directory`。脚本校验证书后降权原子替换，在本地 2000 端口以管理员客户端证书核对各域名握手、指纹和健康状态。失败时恢复原文件。仅部署已签发证书可加 `--deploy-only`。

### 从旧单用户数据离线导入

先停止占用旧数据根及授权目录的宿主，使用新的 rootDir 和 home 目录。导入通过存储 API 复制文件、元数据、标签和 SeqFile 字段，不能只复制空 `.seq` 文件。它会取得旧数据与可选授权目录的互斥锁，保留源数据，拒绝覆盖已有 admin 数据包或公共配置；成功后退出，不启动服务。

```bash
pnpm --filter @nestos/http-app exec tsx src/server/main.ts --root /srv/nestos --users-dir /srv/nestos/home \
  --import-legacy-root /path/to/old-data \
  --import-legacy-auth-dir /path/to/old-private-auth

pnpm httpd:auth plan
pnpm httpd:auth apply
pnpm httpd:auth check
pnpm httpd
```

旧侧车数据库必须位于旧根的 `_meta`；使用自定义外置侧车的 profile 应先制作完整离线副本并整理为此布局。`--import-legacy-auth-dir` 可省略，省略后 admin 需重新完成个人 OAuth 授权。公共配置进入 `<rootDir>/etc`，原费用记录进入 admin 的私有记账目录，其他旧数据归 admin。不要把目标 rootDir/home 放在旧数据根内。导入中断后，源数据仍在；未发布的 `.import-*`/`.etc-*` 目录可在确认没有导入进程后清理，不能把残留暂存目录当成成功结果。

后续迁移单个用户时，停止拥有该数据包的宿主后复制完整 `home/<userId>`，保留文件权限；目标服务必须提供对应公共配置并重新登记证书映射。当前全局 httpd 停止后再复制即可，不支持在线一致快照或在线逐用户卸载。宿主外部目录、远程项目和系统工具依赖需在新机器核对；这些外部内容不会随 home 复制。VFS 隔离不等于操作系统沙箱，开放任意 Shell/TTY 的部署仍需单独配置系统账号或容器边界。

诊断复用总审计日志，重要事件为 `auth.accepted/rejected`、`user.paths.ready`、`user.configuration.ready`、`user.storage.ready`、`user.runtime.start/ready/failed/closed` 和 `user.import.start/complete/failed`。记录 userId、requestId 或 operationId、阶段、结果、安全错误码和耗时；请求日志和应用业务失败也带 userId。`HOST_LOCK_BUSY`、`CLIENT_POLICY_INVALID`、目录或链接拒绝可分别定位，不记录文件正文、消息、参数、授权令牌或配置密钥。

## 协议

### AppBus 资源接口

HTTP 宿主为同一认证用户提供 AppBus 资源接口和 View RPC。工作台按页面和操作选择入口。AppBus 查询、命令和账号事件使用 `/api/v1`，会话及部分持续交互仍使用下面的 View RPC。

| 用途 | AppBus 入口 |
| --- | --- |
| 页面首屏 | `GET /api/v1/bus/pages/<page>` 按 `read` 选择器读取界面偏好、事件基线及页面所需数据 |
| 项目文件 | `/api/v1/bus/project-files` 下的文件详情、字节范围、资产和写入资源，正文保存使用来源支持的 revision 条件 |
| 看板 | `GET /api/v1/bus/kanban/<boardId>/tasks/<itemId>` 读取任务，`POST /api/v1/bus/kanban/decisions/query` 筛选和分页，`POST /api/v1/bus/kanban/operations` 执行命令 |
| 账号事件 | `GET /api/v1/bus/events` 接收 SSE，`GET /api/v1/bus/application-events` 按日志代际和游标补读持久事件 |
| 独立小查询 | `POST /api/v1/bus/query-batch` 只接纳已声明的通知摘要、事件基线。每批最多 16 项和 64 KiB，每项独立授权、校验、计量 |
| 其他工作台资源 | 邮件、讨论组、通知、助手概览等由宿主按认证身份分发 |

客户端与宿主共用 [资源路由](../shared/app-transport/src/http/appbus-routes.ts)。`PUT /api/v1/bus/project-files/attachment` 用 path 和 name 查询参数定位附件，正文使用 application/octet-stream。宿主继续接受旧版 JSON，按原规范化 base64 指纹核对操作，保留上传上限。房间和工作流命令在登记操作前检查项目权限，重复提交和读取回执仍检查当前权限。浏览器与远程 CLI 共用 attachAppBus，CLI 仅覆盖事件与看板。

SSE 客户端请求 `ready=1` 时，宿主在历史补读完成后发送 ready 帧。客户端按顺序应用前面的事件后进入 Live。首次直接使用 `GET /api/v1/bus/event-batch` 也会登记应用变更观察，轮询和 SSE 共享同一用户的观察源。最后一个本地订阅关闭时，客户端停止连接和轮询。

工作台分别保存自己的事件游标，断线后补读缺口，超出保留窗口时按领域恢复快照。只读查询按契约中的重试策略执行，写命令的结果不明时按原 operationId 核对回执。宿主按用户保存持久操作回执，连接断开后仍可核对原操作。

2026-12-13 在 NestOS `cda50582` 与 AppBus `8c41414` 工作树上使用隔离 HTTPS 宿主、Chrome 156.0.8078.47 和 Node 26.12.1 验证。两个项目、100 条决策，宿主已启动，后台有类型检查，一分钟系统负载 4.37。新浏览器上下文冷打开看板决策页到首屏 20 条可见、状态菜单展开并确认应用按钮可点击，耗时 720 ms，同页热刷新 334 ms。各 1 次应用逻辑调用、40 个浏览器 HTTP 请求（含静态资源和 SSE）。刷新取消的是旧页面 SSE，新旧连接均收到 HTTP 200。该样本未测量底层物理存储扫描量。

2026-12-13 在 NestOS `51546b2d` 与 AppBus `1539c40` 的工作树修改上沿用上述浏览器和数据规模复测。后台同时运行类型检查和 HTTP 测试，一分钟系统负载 4.56。首屏 20 行可见并确认筛选操作可用，冷打开 770 ms、热刷新 416 ms。最终复测时并行运行 CLI 与性能回归，一分钟系统负载 4.11，冷打开 556 ms、热刷新 333 ms。两轮均为 1 次逻辑 API 调用和 40 个 HTTP 请求。首屏已持有基线时，登记期间收到的提示沿用 350 ms 合并窗口。没有采集底层物理扫描量。

完整签名见 [应用契约](../shared/app-contracts/src/ports/)、[AppBus 契约](../shared/app-transport/src/http/appbus-contract.ts) 和 [AppBus 宿主入口](../apps/node-host/src/http/appbus-api.ts)。SDK 的客户端、服务端与恢复机制见 [AppBus 库](../libraries/appbus/README.md)，事件语义见 [每用户事件日志](design/user-event-journal.md)。

### View RPC

`POST /api/application` 使用当前 `RPC_VERSION`（24）与 `clientId`。请求种类包括 `bootstrap`、`bootstrap-data`、`bootstrap-catalogs`、`queries`、`bindings`、`call`、`reply`、`close`、`updates-read` 和 `updates-sync`。bootstrap 可以同时打开初始资源、登记观察并复用纯数据快照。call 只能调用本视图已导出的公开能力，句柄在视图边界内使用。协议定义及宿主请求分发见 [RPC 协议](../shared/app-transport/src/rpc/protocol.ts) 与 [View API](../apps/node-host/src/http/view-api.ts)。

queries 合并同一微任务中独立的只读查询，bindings 合并订阅注册，每批最多 32 项、每个合批器最多 2 批在途，等待与在途调用合计最多 1024 项；服务端先检查整批方法类别再执行。共享只读命令策略使 GetSnapshot、GetSessions 和 Flow 读取进入查询批次，不触发全域失效。业务写入独立确认，不混入查询或订阅批次；后续命令先等待此前发起的订阅注册确认，避免快速执行漏事件，独立只读查询仍可并行；失败与结果未知的命令不自动重放。

文件操作经过应用文件视图。用户内容可以读写；`/etc` 的直接写入仅允许 UI 偏好，配置、会话和任务修改通过各自服务执行。字节、Map、Set、回调与持续句柄有显式编码。同步 UI 查询读取已加载的快照；执行和持久化调用经异步端口完成，不使用同步 XMLHttpRequest。

`GET /api/application/events?clientId=<id>` 提供 SSE。通知按 16 ms 窗口合并，只运行一个刷新循环，256 条 / 1 MiB 上限覆盖等待和处理中的事件；刷新期间的失效只安排一次后续刷新，保持事件顺序。客户端也限制排队通知的数量和字节；需要结果的回调单独经 reply 返回，不等待通知批次。领域服务变更也主动更新其他浏览器的快照。客户端先安装 bootstrap，再按序消费已经缓冲的 SSE；服务端在首次快照建立前暂停通知快照刷新。快照补丁携带前后版本，客户端缓冲乱序补丁、忽略旧版本，缺失更新不能覆盖新状态。长连接每 15 秒重新验证证书。初次连接通过 `resume=1` 显式协商带序号的 SSE，未协商的旧客户端仍收到原有 data 帧格式。短暂中断通过 `after=<最后连续应用成功的序号>&version=<RPC_VERSION>` 恢复同一视图，服务端以 `X-NestOS-View-Resume: 1` 声明支持，并在续传响应中用 `X-NestOS-View-Head` 返回发送水位。收到有效帧并追上该水位后才报告恢复；游标相等时无需补发，落后时只补发仍可用的缺失帧。ACK 由下一次续传请求携带。按视图保留最近 256 帧 / 2 MiB 内存事件日志，包含离线期间通知。恢复前验证证书、已初始化视图、协议版本和序号范围，缺失历史或回调超时必须重新加载，不能静默漏掉更新或为旧句柄创建新视图。客户端按序接收、忽略重复帧，首次立即重连，连续失败按 1/2/4/8/15 秒退避；响应头成功但立即 EOF 仍累计退避，连接持续 15 秒后重置，online/focus 或立即重连可唤醒；45 秒无心跳触发重连，取消与销毁停止恢复。写请求不会自动重发。事件日志不跨 daemon 重启，不提供持久命令回执，不能宣称跨重载的 exactly-once 保证。

`POST /api/application/files?clientId=<id>&version=<RPC_VERSION>` 承载二进制读取和写入。查询参数中的 `clientId` 与客户端证书共同选择服务端内存视图，`X-View-Call` 携带该视图授予的文件句柄、方法及挂载内路径。读请求使用空请求体，写请求的正文使用 application/octet-stream。文件接口使用完整 ArrayBuffer，沿用文件权限和 revision 条件。

笔记工作区把编辑器的文本按 UTF-8 编码后交给二进制写入接口，HTTP 返回持久结果与 revision。导航和快照更新经独立通知处理，SSE 中断时已有授权视图仍可读写。若服务重启或视图释放，旧 `clientId` 在读取正文之前返回 `VIEW_NOT_FOUND`。客户端保留此错误及请求 ID，明确标记写入尚未开始。工作台重建视图后从新的授权句柄读取文件，核对基线并恢复草稿。网络中断导致回执缺失时，保留结果未知，避免重放原写入。

写请求发出前连接或调用已取消时，客户端记录 `FILE_WRITE_NOT_STARTED` 并保留未保存的草稿。写请求发出后中断且缺少回执时，仍需核对原文件。

审计日志的 `file.transfer` 记录 `file.read` 或 `file.write`，以 requestId 串联 `validate`、`view`、`body` 或 `storage` 阶段的结果、字节数、错误码和耗时。日志省略文件路径与正文。

2026-12-04 验证样本使用 `f4b8cbe6` 加本轮源码改动，在隔离的本机 mTLS 服务和 Chromium 156 上编辑已打开的 40 行 Markdown。拦截 View SSE 后点击预览触发保存，收到正文回执耗时 325 ms，预览就绪 351 ms。区间内记录 4 次 HTTP 请求和 4 次逻辑调用，其中正文写入 1 次，SSE 回调响应 0 次。后端写入 341 字节，用时 3 ms，读回核对通过。实例仅承载验收流量，宿主同时运行测试。该样本覆盖热编辑器的保存与模式切换。

View 按 Session ID 与分支保留最多 8 份历史基线，历史缓存按编码字符预算有界（约 8 MiB，单个当前历史可超出预算）；每次绑定仍读取宿主最新状态。A→B→A 与 A 的原基线比较，变化较小时同步增量，支持末尾追加、中间编辑和删除；历史数组补丁超过 64 KiB 时改为整段替换，缓存淘汰或分支基线缺失时也完整同步。基线随版本补丁一起传输和淘汰，不依赖客户端猜测缓存命中；公开 SessionSnapshot 返回形状保持不变。

SSE 通知包超过 64 KiB 时只发送 `updatesRead` 身份；浏览器通过同一 mTLS/clientId 的 `updates-read` 读取已准备的更新并按原序应用，不重新执行 Session 绑定或业务命令。准备区最多 32 项 / 32 MiB，保留 60 秒，允许断线重放时重复读取；过期或被淘汰时报告视图过期并保留草稿恢复，不跳过缺失更新。`view.update.read` 审计包含操作身份、读取 requestId、阶段、结果、字节数和耗时，不记录正文。浏览器 DTO 缓存按协议版本隔离。

客户端待处理通知最多 256 项 / 2 MiB，单帧也最多 2 MiB；字节预算统一按 UTF-8 线传长度计算，与服务端一致。一次网络读取可能包含多帧，逐帧校验，并在即将超限时给已排队回调一次事件循环排空机会；不等待阻塞回调，不扩大或取消上限。数量或字节真实超限时保留队列计数、传入大小、序号、耗时及错误分类，不记录正文。回归覆盖大历史的 A→B→A 切换、合并读块、真正阻塞和多字节超大帧。

HTTP 回包与 SSE 通知共享同一视图内的能力快照版本。任一通道上的补丁等待先前版本 1 秒后仍有缺口时，通过 `updates-sync` 补读本视图中受影响能力最近一次发布的完整快照或释放标记。查询结果可以通过 HTTP 完成补读，即使事件流尚未启动。每次最多 64 个能力，沿用原有认证、视图及响应大小约束，无正常路径额外请求，也不重新执行原 RPC。回补后继续按序交付已收到的事件；源快照不可用走视图过期恢复。服务端以 `view.update.sync` 记录请求身份、数量、阶段、结果和耗时。客户端日志关联补读的触发通道和原请求 ID。共享证书的不同页面各自生成 clientId、维护 SSE 游标和能力快照。

HTTP 客户端分别报告传输断开和视图更新失败。短暂断线按事件游标恢复原视图，保留当前页面和输入。浏览器标签隐藏时暂停断线后的 SSE 重试、已准备数据的补读重试和健康探测，回到前台再继续。服务重启或视图过期返回 `X-NestOS-View-Expired: 1` 后，旧句柄的查询、命令和二进制文件请求立即失败，日志保留过期原因与 requestId。需要远程句柄的页面在前台先准备新的认证连接，再核对当前草稿和切换视图。只使用独立认证 HTTP 接口的用户管理设置与独立通道页保留现有视图，过期时无需健康探测、重新装配或重读页面数据。用户请求打开依赖远程句柄的页面时才重建连接。未保存的输入能安全恢复时保留草稿，需要丢弃时才提供明确的内容重载选项；个人模型页读取最新列表后只叠加改过的字段，未提交的 API 密钥保留在当前标签页的内存中。数字分身设置草稿恢复后由用户选择保存修改或重读服务端配置。受阻时保留原页，显示原因和对应操作。快照、回调、事件解析或通知过载失败时可手动重建内容；页面与服务端版本不兼容或模块加载失败才提示刷新浏览器。写命令始终不自动重放。原生 harness 另行区分连接状态与 `refreshError`：目录监听失败不改变会话在线状态，各 profile 的状态读取错误独立显示阶段和安全错误码，events/list 的实际传输断开均标 offline，协议、权限错误与超时只标 stale，成功空轮询也可恢复传输状态。

```mermaid
C4Component
    title HTTP 视图恢复的职责与调用边界
    Person(user, "用户", "继续编辑；恢复受阻时处理具体原因")
    Container_Boundary(browser, "HTTP 浏览器") {
        Component(shell, "工作台与编辑器", "app-shell / llm-ui", "保留当前页面与草稿")
        Component(status, "恢复控制与提示", "http-app", "就绪后自动重建；失败保留快照")
        Component(transport, "HttpViewClient", "app-transport", "同视图续传、持续退避、过期停止")
    }
    Container_Boundary(host, "Node 宿主") {
        Component(events, "视图与事件日志", "node-host", "校验身份、序号和可恢复历史")
        Component(health, "健康检查", "node-host", "只报告服务就绪")
    }
    Rel(shell, transport, "经应用端口查询、写入与订阅")
    Rel(transport, events, "短暂中断恢复原视图；不重放写入", "HTTPS / SSE")
    Rel(transport, status, "通知过期或更新失败")
    Rel(status, health, "过期后探测就绪", "HTTPS")
    Rel(status, shell, "捕获草稿并等待新编辑器完成恢复")
    Rel(user, status, "受阻时重试或保留内容后手动重载")
```

每个视图最多 4096 个活跃能力句柄、16 个在途业务请求和 128 个待回复回调，最多 128 个浏览器视图。dispose/release/close 撤销独占子图并传送句柄撤销，关闭资源时同步取消其订阅；共享子图按可达拥有者保留；压缩的撤销区间使迟到更新不能复活已释放句柄。回调中的事务能力仅借用到回调结束。没有事件连接和在途回调的视图在空闲 60 秒后回收。JSON 与独立二进制传输分别限制为 32 MiB；通知等待队列和流写缓冲也有上限。

网页视图释放只停止展示与连接兴趣。cells 独立按项目/profile 回收连续空闲 5 分钟的原生运行时，每 60 秒检查一次内存状态；执行、待答交互和在途请求会阻止卸载，等待回答不自动取消。原生历史与操作回执保留，重新访问延迟创建 driver，打开会话时重新读取待答框。进程退出或服务重启的恢复能力仍受原生 harness 限制；该保留策略不承诺跨原生进程故障恢复尚未完成的工具调用。

旧 HttpStorageBackend、记录事务传输、loopback 存储监听、精简 ApplicationShell 与禁用菜单适配已删除。`/api/vfs` 始终拒绝访问；`/api/health` 返回就绪状态及运行模式、构建版本。

## 存储路径强化检查

`nestos.json` 的 `http.strictPathChecks` 控制 HTTP 宿主额外的物理路径逐级 `lstat` 检查。多用户默认开启，单用户默认关闭。可显式设置布尔值，修改后需重启宿主。

```json
{"http": {"strictPathChecks": true}}
```

两种模式均保留路径规范化、VFS 挂载/读写授权、用户逻辑目录映射和私有路径隐藏。用户 bundle、凭据与数据库目录的启动校验不受开关影响。关闭额外检查时省去 PathGuard/UserFiles 的物理前缀走查。严格模式提供逐级检查，宿主符号链接替换仍需原子路径解析应对。Cells 沿用独立的 `openat2` 约束。

启动审计 `storage.path-policy` 记录实际的 `strictPathChecks`。严格模式在批量 stat 中共享同一批的祖先检查结果；批次结束释放，普通独立操作仅共享仍在途的探测，不保留跨操作的路径判定。

## 性能边界

页面首读、应用事件补读、诊断上报、UI 文档写入和视图 SSE 建连各自最多等待 30 秒。UI 文档写入结果未知时，沿用原操作 ID 单独查询回执，最多再等 30 秒，不重放写入。页面可操作的性能目标仍为 5 秒以内。

直达工具箱时，HTTP 启动请求使用 `observeToolbox` 同时登记文件和配置观察。服务端在读取首个目录之前开始记录变更，浏览器通过同一条视图事件流接收通知，并补发建立连接前的变更。关闭工具箱或初始化失败都会释放观察。无此能力的宿主继续单独订阅。

工具箱的 `ToolboxView.files` 由后端组合，权限与链接校验在后端完成；前端只消费文件能力，不重新挂载远端文件源。视图由后端 ViewScope 拥有，工作区关闭后统一释放。工具箱刷新由后端 `refreshGroups` 在一次目录扫描中同时生成分组和导航目录，前端不再按 Agent/Flow 子目录逐个发起 getChildren。描述查询与分组刷新可并行；路径未改变的标题/状态更新不调用 relocate，纯描述查询不触发写域失效。Provider 删除确认以服务端提交为完成条件，导航刷新单独执行，刷新失败不重放删除命令。Provider 删除仍校验确认计划、清理关联连接和默认选择，内置条目以删除标记阻止重启重建；不能直接删除配置文件绕过这些规则。

普通文件模块通过 `navigationView({ root, scope })` 一次取得受限文件能力、首层元数据、根忽略规则及两份不透明 UI 状态；首屏不再顺序调用 openFileSystem、readUiDocuments、getChildren 和 getNodeType。快照只用一次，文件事件、显式版本回调和后续刷新使用实时端口。首次进入空模块不再隐式创建样例文件；用户点击新建时仍使用注册模板。

外壳初始路由完成后，空闲任务优先提前装配工具箱与工作台导航，复用相同的模块加载与订阅，不打开编辑器、会话或 Session 租约，不切换当前路由。用户提前点击时共享在途加载；隐藏工具箱与工作台暂停目录读取、积累变更。任务串行并让出前台加载，随后最多为两个尚未加载的常用目录调用一次 warmNavigation，这一步不导出文件能力或构造普通模块。节省流量模式、低速连接跳过；隐藏页面暂停并在重新可见时继续，销毁取消剩余任务。后端缓存最多 8 个根，每根最多 1000 行 / 512 KiB JSON，15 秒过期；文件事件立即失效，失败不缓存。挂载 revision 不是内容版本，不能单靠它判断数据新旧。缓存前检查已授权根，`/etc` 等托管路径继续保持命令写入约束。

普通模块首层可用后再恢复目录展开；已缓存的普通模块和工作台在没有变化且未过期时直接切回，隐藏期间积累的变更在恢复可见时合并刷新。未通知到当前进程的外部写入依靠短期缓存到期及显式刷新重新读取，缓存不作为正文写入或任务操作的权威。

模块边界不应逐一变成网络请求。可见延迟主要由本地处理、关键路径上的串行往返和传输量组成；总请求数不能直接当作串行往返次数。同步视图查询读取前端快照，业务执行和持久化留在后端。同一套 UI 可使用本地端口或 HTTP 端口，但 HTTP 仍有网络与序列化成本。

bootstrap 按当前路由取得主题、UI 状态和首屏需要的能力。直达看板和笔记时，同一次认证请求同时准备 UI 文档、账号事件基线与当前页面数据。看板根页的正文和侧栏共用看板目录。笔记根页复用带授权文件能力的 `navigationView`，只预取首层元数据。手机打开笔记列表时等待用户选中文件，直达详情时按需装配目录侧栏。只读查询按变更域更新快照；小变更发送字段补丁，追加 token/历史发送追加内容。目录过滤、工具箱扫描留在后端；列表只读取 Provider 的安全元数据，完整配置在打开编辑器时读取。普通事件单向通知，不要求浏览器逐条回复。

打开已有会话时，宿主在打开和激活两个阶段检查授权和待删除状态。项目、固定工作区和文件视图在首次检查通过后并行准备。读者直接绑定已有内核会话，复用已读分支和队列句柄，无需创建执行上下文或申请执行写租约。确认缺少内核记录时，才重新校验并走原初始化流程。发送、接管和恢复保留各自的写权限检查。同一运行时的读者按会话和分支获取正在执行的内存快照，再接收增量事件。

`workbenchView` 由后端完成服务装配与首目录读取。HTTP 宿主选择预取，本地宿主直接提供服务；UI 消费同一接口，首目录数据只使用一次，后续刷新读取当前视图。首屏读模型由应用用例返回，不改写底层 RPC proxy，不因描述更新退回细碎调用。并发请求只释放自己借用的回调，订阅回调保持到取消订阅。

直接打开工作台根目录时，HTML 预加载工作台模块，`bootstrap` 在登记观察后并行读取首层目录和项目导航。目录正文与侧栏共用这份初始数据；观察期间发现变化时，走当前视图的读取路径。

完整 Shell 集成测试使用内存后端和进程内协议，空数据启动测量如下。当前大小按 UTF-8 字节计算，不含静态资源、TLS 或 HTTP 头；不是广域网延迟测量。通知到达时序可能使启动窗口内的回调数与响应量略有变化。

| 指标 | 轻量入口 | 聊天首页 | 笔记深链 `/简历.mind` |
|---|---:|---:|---:|
| 启动阶段客户端方法调用（不含 bootstrap） | 1 | 15 | 14 |
| 启动阶段请求（不含 bootstrap/SSE） | 1 | 7 | 8 |
| 启动阶段反向回调 | 0 | 0 | 0 |
| 启动阶段响应体（UTF-8，不含 bootstrap） | 91 B | 约 7.7 KB | 约 5.8 KB |

上述启动路径均不调用 settings、ocr 或 initialFiles 工厂。设置导航只生成本地页面节点；实际编辑器打开后才请求 backend.settings，联系人和标签定义在后端加载。工作区来源只传声明身份或已有文件视图，导出、标签统计和系统浏览按需打开相应来源，保持原有写权限。

原生会话打开可声明首屏需要的 `initialPage.sidebar` 和 `initialPage.composer`。项目解析后，会话历史和已有草稿与工作台装配并行。手机直接打开会话时先显示正文和输入框，模型与斜杠命令目录在首屏渲染后加载。发送使用已选模型的草稿前仍会校验该模型。隐藏的侧栏按需读取，归档查看省略模型和命令目录。宿主从同一账号事件快照取得游标和未读数，连接事件流后按游标补读。布局写入沿用独立回执，完整项目诊断在打开面板时读取。

手机直接打开 Codex 会话可请求 `historyWindow: 'compact'`。Cells 从日志末尾读取最多 512 KiB 的正文窗口，返回最多 36 个消息或轮次终态条目，向前加载继续使用现有游标。正在执行且由节点持有的会话使用原生实时历史，待核对提交或队列使用常规历史。共享会话已有桌面视图时保留其历史窗口，避免一个客户端让另一个客户端的消息消失。超长日志记录沿用常规读取路径。

直接打开已有原生会话时，浏览器只预载对应的会话编辑器。宿主通过 Cells `project_read` 的 `includeHarness` 读取当前授权下的项目、节点能力和执行器目录，用于本次打开。连接旧版 Cells 时沿用独立的能力发现和执行器目录读取。

2026-10-15 性能复测使用真实 RPC 编解码器、每条正文 256 字符的合成数据，连续九轮向最后一条追加六个字符。旧路径全量刷新，新路径消费带消息身份的更新事件；中位数如下，不代表真实网络或所有领域投影的延迟。

| 历史记录数 | 全量刷新旧测量 | 消息增量投影复测 | 当前补丁大小 |
|---:|---:|---:|---:|
| 100 | 1.9ms | 0.23ms | 206B |
| 1000 | 15ms | 0.85ms | 207B |
| 5000 | 71ms | 2.74ms | 208B |

1000 条记录不变时，poll 响应由 313955B 降为 111B。单个 Session 管理器事件不再重读另外 20 个会话快照，读取次数由 21 降为 1。回归约束使用消息 getter 次数、通知顺序、队列容量与查询在途数，不以易受环境影响的毫秒阈值作为正确性条件。整个工作区导航的合批数受事件到达时序影响，不承诺固定请求数。

## 业务装配与后台缓存

进入工作台通过 `workbenchView` 获取当前项目、导航首屏和聊天控制。HTTP 的 `chat.configuration` 返回已就绪的 `ChatConfigurationView`，一次提供 Agent 展示字段、预设提示词、连接安全元数据、模型目录与默认连接 ID；不包含凭据或系统提示词正文。后端合并配置失效并发布新快照，编辑器共享一个配置订阅，先安装快照再通知本地选择器；本地宿主仍可直接消费配置服务。UI 不再分别请求特权命令、Skill 工厂和当前项目，也不逐 Agent 请求提示词或单独读取连接。聊天深链在主题初始化前预取主题、侧栏、标签和执行器使用记录，合并为一次文档读取；结果各消费一次，新写入优先。`readUiDocuments` 每次最多读取 32 个不透明 UI 文档；`writeUiDocuments` 在后端串行 upsert，前端合并同一轮修改并跳过未变化的内容，失败保留待写数据，flush 可重试。偏好写入不是业务事务批处理。

`ProjectService.navigation` 聚合目标归属、当前项目、离线状态与不透明分组路径；`SessionBrowserPort` 显式声明异步导航失效屏障与目录读取，不依赖 RPC 通用对象的隐式方法。`createSessionDraft` 在服务端完成来源解析和带初始输入的会话创建，客户端收到确认后才导航。`sessionTasks` 返回裁剪后的任务分页，不传输完整任务内部记录。客户端关闭只解绑会话视图，Runtime 保留执行及草稿收尾，闲置上下文按引用和任务状态回收。

工作台的「标签」确认批量删除本地会话后，每批最多提交 64 项。宿主逐项检查权限和写入租约，将通过检查的删除意图与导航索引变更在同一事务中提交，按项返回接纳结果及稳定操作 ID。每次提交只发布一次仓库变更，后台按原生命周期清理，成功进度每 5 秒合并发布一次，队列清空时立即发布剩余变化，失败及时保留回执与重试入口。发起页面在批次期间积累目录和导航失效，提交后刷新当前可见区域。取消确认保留选择。

总管会话批量删除也使用该队列。总管端口在接纳前核对会话绑定与操作权限，提交时复验权限修订和会话归属。删除标记已提交的会话立即从列表隐藏。后台清理完成后，同一事务移除总管绑定和删除意图。

邮件页确认批量删除后，宿主核对列表版本及文件版本，将可接纳主题的隐藏标记、采集抑制和回执合并到一次事务。发起页收到回执后刷新一次，其他邮件视图通过应用事件刷新。后台按原操作 ID 清理文件，失败保留待办，重启继续核对；邮件页授权与总管确认授权保持各自的入口。

项目导航和正文目录共用工作台的刷新调度，各自记录过期状态。标签侧栏打开时，隐藏的项目导航仍保留待刷新标记，普通活动更新不会因此反复读取正文目录。浏览器标签隐藏时暂停调度，恢复可见后补读。HTTP 全量外壳将实时事件提示按 1 秒合并，再用 `streamId` 和 `sequence` 补读应用事实；`notifications=true` 同次返回未读数。首屏对账、显式补读和游标续页保持即时，普通 RPC 审计记录散列后的 `viewTag` 便于关联同一视图。

2026-12-06 源码验收基于 `a1e5f59c` 及本次改动，使用独立 HTTPS 宿主、SQLite 和 Chromium 156。新宿主和浏览器在测量前已打开工作台，单项目选中 72 条会话，其中 12 条有 Kernel 状态，无提交中的任务。确认后标签列表 829 ms 恢复可操作，共 5 次逻辑 API 调用、5 次 HTTP 请求。随后 6 秒无人工操作，后台清理期间发生 3 次事件补读和 1 次目录读取，最终无待清理会话。取消确认产生 0 次请求。

冷启动的 `workbenchView({initialSessionId})` 将目标的只读准备与工作台并行完成，通过 `initialSession` 返回；失效链接不阻断工作台，其他准备失败时排空并释放已取得的资源。未使用的准备在更换目标或销毁工作台时释放。普通切换先调用 `openSessionView`，在后端校验/准备访问并取得 manifest、项目、目录权限和文件租约。旧编辑器保存、关闭之后才 `activate(branch)`，后端完成 Bind/分支选择并返回消息快照、设置和元信息，编辑器直接消费，事件绑定后读取同一会话的已观察快照，缺少同步选择器时才回退 GetSnapshot。两步顺序用于保留目标准备失败时的旧视图，避免旧编辑器保存/解绑影响新会话。取消或关闭准备中的视图会释放文件租约；不会取消业务 Task。缓存标签恢复会话绑定，关闭其他标签不解除当前绑定。

连接探测由 Runtime 共享的观察器执行。前端只提交可见项目和打开标签的兴趣集合；后台跳过无远程挂载的项目，最多同时检查 4 个项目，每次检查预算 3 秒，完成后间隔 15 秒再检查。同一挂载的在途检查继续由 remote-mount 服务合并，最后一个观察者退出后中止探测并停止定时器，不取消任务。

离线标记只是最近一次连接观察，不能永久阻断后台任务。打开项目文件或通过已有工作区再次访问时，若上次失败已超过 3 秒，会复用同一挂载的在途探测或发起一次预算 3 秒的根目录探测；成功后原工作区继续使用远程来源，不要求打开恢复视图。持续失败时保留离线状态并限制重复探测，超时和授权失败分别返回 `ETIMEDOUT`、`EACCES`，不再统一伪装成存储 EIO。探测复验既有授权，不重新发送原业务写入，也不回退同名本地目录。 自动交付若在准备阶段失败，之后仅在确认同一操作 ID 已进入运行时清除旧阻塞，保留当前步骤；回执未知或其他操作在运行不能清除，也不能据此重派。

### 当前会话后台恢复聚合

原生聊天发送遇到 HTTP 响应丢失时，已冻结提交的界面会按同一个 submissionId 查询一次回执；只有匹配的 accepted/rejected 回执才解除待确认状态，查询失败或仍 pending 保留输入和手动查询入口，不自动重发。提交前的只读检查失败返回 not-committed，拒绝回执保留安全错误码，避免已确认的写锁冲突被显示为结果未知。Codex 后台的写锁可能在界面退出后延迟释放，不能根据历史 source 字段判断当前客户端。

`ApplicationBackend.taskAttachment(sessionId, sharedKey)` 是只读应用聚合端口：校验会话后，通过 Kernel 的只读 inspectSession 在宿主读取指定共享记录、活动任务状态和待审批索引，只返回活动任务 ID 与按更新时间排序的候选 ID，不改变任何浏览器的会话绑定。尚未创建 Kernel Session 的有效会话返回空候选；存储故障仍向调用方报错。读取不附着、不审批、不启动或取消 Task。

llm-ui 通过可选 `readTaskAttachment` 回调消费该能力，没有注入时保留原始 Kernel 端口路径。回复到达后继续校验当前编辑器、会话和附着代次；没有候选时跳过额外的 Flow 列表查询。活动候选附着前读取实时任务状态，已终结则继续待交互候选；待交互候选排除当前 Flow 所属任务，并核对同一 Session、非终态和仍有 pending interaction，过期候选跳过后继续查找。任务打开和状态读取之后均检查编辑器代次，读取失败向上传递；聚合返回的是恢复线索，不是执行凭据。真实 Kernel 重建后的审批恢复测试覆盖两种路径，并核对完成的是原任务。

`session.flow.invocations` 纳入共享只读命令集合，查询不触发全域失效。RPC 的订阅屏障也使用动态查询分类：只读命令不等待先前订阅，写命令继续等待订阅确认，不自动重试。OCR 设置表单与附件管理共享一个 Agent 配置源订阅，每个消费者退出时移除自身监听，最后一个消费者退出时释放源订阅。

bootstrap 可携带声明式 `initialRead`（UI 文档、事件基线、决策查询条件），由 app-core 经原授权端口准备并随同首个能力图返回；宿主不复制领域规则。响应按部分保留 value 或安全 code，不增加跨请求业务读取缓存。`application.complete.rpcOperations` 分别登记 `ApplicationBackend.readStartup` 与可选的 `ApplicationBackend.openView`；组合读取的逐部分耗时记录为 `application.startup.read`，带 operationId、stage、result、code 与 durationMs，不记录文档名或查询参数。

设置路由在 bootstrap 的 UI 文档读集中同时请求侧栏和窗口状态，迁移到工具箱的旧链接沿用工具箱路径。个人模型等独立设置页只打开各自的领域端口，通用设置服务按编辑器实际依赖延迟打开。设置导航无需登记会话 HITL 观察。恢复时暂存中间布局状态，页面就绪后提交合并的最终状态。

JSON 应用请求的 `request.complete` 新增可选 `bodyReadMs`（请求体接收及解析）、`viewReadyMs`（等待应用视图）、`rpcMs`（能力执行、快照及 JSON 响应生成）和 `responseFlushMs`（响应提交至 Node finish/close）。`application.complete.durationMs` 保留原含义，通过 requestId 关联。请求体阶段进一步记录 `bodyBytes`、`bodyChunks`、`bodyFirstByteMs`、`bodyReceiveMs`、`bodyParseMs`，区分首块等待、接收完成与 JSON 解析耗时；失败请求同样记录安全元数据，不记录正文。flush 不代表浏览器收到或渲染完成，客户端证书验证也不计入这些阶段；日志不记录文档、命令参数、共享键或用户内容。部署新版本后可据此区分此前 1 秒级 HTTP 请求与毫秒级 RPC 之间的差异。

浏览器每次连接分配 `browserSessionId`，初始加载及每次 hash 导航建立独立 `traceId`；导航中的并发请求各有 `spanId`，通过经过校验的 W3C `traceparent` 传递。Node 为每次 HTTP 请求生成独立 `requestId`，`AsyncLocalStorage` 隔离并发请求；批量 RPC 各自拥有子 span，审计、业务诊断和模块日志继承关联字段。错误响应同时返回 requestId/traceId，响应头提供 `X-Request-ID`/`X-Trace-ID`。这些字段只用于诊断，不参与身份认证或授权。

多用户宿主的入站 HTTP/RPC 审计位于总审计日志，出站 Cells 元数据位于 `<用户目录>/.nestos/logs/audit.jsonl`；按 traceId 跨日志关联，由入站 userId 选择对应用户目录。Node 调用 Cells 时传递 traceparent、browserSessionId 和父 requestId；`cells.request` 审计记录固定协议路由、响应头接收耗时和远端 requestId，不记录导出路径、查询串、参数或正文。Cells 在 HTTP 层生成自己的 requestId/spanId，以 Tokio task-local 传递到业务日志，文件阻塞 worker 显式继承。业务回执由 `api.operation` 的 result/code 判定，HTTP 200 或收到响应头不是业务成功；SSE 的 response.headers 也不是整条流结束耗时。自主后台任务没有浏览器请求时生成独立 trace，继续使用原 operationId/sessionId，不伪造浏览器父请求。

TLS 从 TCP 接纳时保存来源和开始时间；同一服务内仍存活的完整四元组用于关联 TLS 套接字与 HTTP connectionId。握手错误记录安全错误码、OpenSSL 分类和耗时；连接销毁后无法关联的 TLS 错误不猜测身份，由早期套接字关闭记录保留来源、耗时及字节数。没有握手完成回执时记录 `TLS_HANDSHAKE_INCOMPLETE`，不能将其直接计作用户取消证书或服务崩溃。客户端诊断保留 `updates-read/reply` 分类，刷新后仍恢复有界批次、重试和网络错误元数据。

文件协议路由在 Cells 出站日志中归一化为 `/v1/fs/:alias/<操作>`，以远端 requestId 关联 Cells 的 `files.stat.failed`（路径策略、源准备或源读取）、`files.authorization.failed`（插件策略）及 `storage.io.failed`（errno、错误类别和源码位置）。不记录实际导出名、文件路径、原始异常或参数；真实 500 保留为业务失败，不因前端重连自动重放写入。永久更新失败取消同视图请求时传递 `HTTP_VIEW_UPDATE_FAILED` 和安全的原始分类/请求 ID，避免只出现无原因的 AbortError。

2026-11-16 的新日志定位到远端 `projects/watch/tree.rs` 目录扫描发生 `errno=24 / TooManyOpenFiles`：服务继承的描述符软上限为 1024，小于单个监听的 2048 目录预算，扫描期间可连带影响其他文件请求。Cells 项目服务现按已有 16 个订阅、重建时两代监听和普通读写余量准备软上限 69632，仅在管理员硬上限内提升，并记录 `project.watch.capacity`；不扩大目录扫描预算、不更改硬上限。该原因与浏览器 TLS 协议失败分别诊断，不能用文件句柄耗尽解释全部 TLS 重置。

`application.complete` 还记录注册命令目录确认的 `rpcCommands`、业务回复的 `rpcErrorCount/rpcErrorCodes`；HTTP 200 不能代替业务成功。图片上传只额外记录声明的 MIME 与字节数 `uploads`，不写文件名、data URL 或异常正文。上传错误区分 `INPUT_ASSET_FORMAT`、`INPUT_ASSET_TOO_LARGE`、`INPUT_ASSET_PERSISTENCE`，存储错误保留安全错误码；业务错误回复附加 HTTP requestId，前端 flow-images 日志可据此关联。当前宿主输入暂存单文件预算为 20 MiB，与 Flow 自行声明的总字节/数量限制分别校验。

### RPC 与往返的生命周期边界

RPC 是逻辑操作，HTTP 往返是传输批次；SSE 是独立的持续事件通道，不能把持续连接的存活时间当作一次加载耗时。目前 queries/bindings 只合并同一轮发起的独立调用；组件之间的 await 会把一次打开拆成多轮网络依赖。

聊天工作台有自己的资源观察时，由它分发仓储、文件和 Kernel 失效；全局日志继续提供通知和基线重置。全局日志的实时提示在可见页面合并为 200 ms 的补读窗口，初始化、显式恢复和分页沿用原游标。可见侧栏的结构刷新通过 `readNavigation` 同时准备目录与项目摘要，按读取时的视图 revision 供树和项目选择器使用。连接健康变化更新状态显示，项目配置变化才重新读取导航。草稿转正返回的提交身份直接交给首次编辑器绑定，后续重试仍可向宿主核对。

| 生命周期/数据 | 当前调用 | 关系与处理方向 |
|---|---|---|
| 首次进入聊天资源 | openView：UI 文档、工作台、配置、目标准备 | 已合并为应用用例；普通模块仍使用 navigationView，未打开模块不预热 |
| 当前会话激活 | 冷启动由 openView 内部激活；切换用 SessionOpenView.activate | 冷启动无旧编辑器；已有编辑器切换需先保存/释放，保留激活屏障 |
| 初始恢复 | openView 内部读取 taskAttachment、Flow 与 Skill 列表 | 初始编辑器一次消费；读取期间有对应变更则放弃预取，回到实时端口；存在候选时仍核对任务归属 |
| 持续观察 | observation.observeView(cursor, callback) | 宿主先订阅源，再准备首屏；一个远程观察按 topic 在前端分发；底层文件 onAny 仍按文件视图订阅 |
| 可见侧栏 | getNodeType、getChildren、ProjectService.navigation | 只有侧栏可见才需要；首层可用一个导航读模型，第二次读取需依据真实失效，不能因无关写入重刷 |
| 偏好持久化 | writeUiDocuments | 同一次转正的标签、路由与图标在同一布局保存范围内；跳过回到原值的中间状态，写回执丢失时保留待保存值 |
| 实际业务命令 | 保存文件、发送、取消、审批 | 独立确认和授权顺序仍需保留；结果未知时不得自动重放 |

更高层的目标是“一个前端视图的打开与观察”，不是一个全局当前页面：携带 resource、uiScope、visiblePanels 等明确兴趣，返回首屏快照、资源句柄及事件水位，再消费同一视图的 SSE 增量。后端必须将初始快照与观察水位对齐，避免快照完成到订阅建立之间漏事件。前端 DOM、滚动、菜单及未提交输入继续在各端独立。冷启动与带未保存内容的会话切换走不同准备顺序，不能用同一个无条件批次覆盖。

### 打开与观察聚合（已实现）

`ApplicationBackend.openView({documents, workbench, branch?, taskAttachmentKey?})` 处理首次进入聊天工作区或本地会话深链，返回不透明 UI 文档、工作台资源、可选会话初始数据、`observation` 与 `cursor`。`workbench.initialNavigation` 表达是否读取首层目录，手机正文与隐藏侧栏继续跳过读取。普通文件、原生会话、草稿沿用各自的打开端口，不提前初始化其他工作区。

1. 宿主先订阅仓储、文件、收藏、Kernel、草稿、挂载、Agent 和当前客户端会话事件，再并行读取工作台和 UI 文档；配置与初始 Skill 观察随对应能力建立。
2. 当前客户端无绑定时，宿主内部激活目标分支，并行读取任务恢复、Flow 与 Skill 初始数据。已有绑定的冷打开与同客户端并发打开返回 EBUSY；普通标签切换继续先准备、保存旧编辑器、释放旧绑定，再显式 activate。
3. 返回前同步采集当前会话快照及事件水位，校验绑定仍属于目标；读取期间发生相关变更时不使用过期的恢复/列表预取。恢复缓存同时校验 sessionId 与 sharedKey，一次消费；其他会话事件不会无条件清空当前会话缓存。
4. 前端通过一个 `observeView(cursor, callback)` 登记；宿主按序补发首屏返回到登记之间的变化，再持续经现有 SSE 发送。应用事件日志最多 256 条 / 1 MiB，历史缺失拒绝订阅，不能静默跳过；SSE 自身的断线日志与恢复规则继续独立生效。
5. 前端装配期间缓冲应用事件；读取已经更新的会话快照时记录相同 SSE 帧内的观察水位，跳过已包含的流式增量，后续事件按序分发一次。事件缺口、缓冲超限或通知回调失败报告页面更新失败，保留当前页面。此水位仅对当前视图有效，不是持久化事务版本。
6. 任一打开步骤失败先释放已经取得的资源，仅解绑本次请求激活的目标，不取消 Task；销毁释放源订阅、配置、连接观察和文件租约。每个 HTTP/CLI 客户端有独立绑定与观察，运行任务和业务记录仍由 Runtime 共享。聚合视图是显式受管能力；HTTP 关闭先等待已发起的 RPC（包含从取消订阅到远程释放的整个异步过程）排空，再发送关闭请求。排空、关闭请求和本地清理共用 5 秒上限，超时中止在途请求；重复关闭共用一次过程，不重放命令。

内部仍使用各模块的类型化回调；外部调用使用有结果的异步端口，持续变化走带序号的事件。跨 Task、Flow 与 Skill 的 `SessionPresentationState` 定义在 app-contracts；聚合位于 app-core/app-shell 应用层，llm-ui 保留公开的初始数据与恢复回调，不依赖 HTTP、应用 Runtime 或 app-contracts。

模块关系如下；本地宿主直接将应用端口交给 Shell，HTTP 宿主通过两端传输适配同一契约。

```mermaid
C4Component
    Container_Boundary(browser, "浏览器") {
        Component(shell, "app-shell", "TypeScript / DOM", "路由、编辑器生命周期、事件本地分发")
        Component(chat, "llm-ui", "独立聊天 UI", "实时核对恢复候选、任务附着、按编辑器释放监听")
        Component(client, "app-transport 客户端", "HTTP / RPC", "快照安装、SSE、有界关闭")
    }
    Container_Boundary(host, "HTTP 宿主") {
        Component(server, "app-transport 服务端", "RPC 能力适配", "按公开观察契约编码增量快照")
        Component(core, "app-core", "应用用例", "openView、观察日志、任务恢复聚合")
        Component(kernel, "durable-kernel", "执行内核", "任务事实、共享提示与只读索引")
    }
    Component(contracts, "app-contracts", "共享类型与纯变换", "应用端口、DTO、资源所有权")
    Rel(shell, client, "调用应用端口，消费快照与事件")
    Rel(shell, chat, "注入初始数据、恢复回调和领域控制端口")
    Rel(chat, client, "经 Kernel 端口读取实时任务状态并附着")
    Rel(client, server, "能力调用、快照补丁、SSE", "View RPC")
    Rel(server, core, "openView / getSessionBaseline / observeView")
    Rel(core, kernel, "宿主只读检查", "KernelInspectionPort")
    Rel(shell, contracts, "依赖公开类型")
    Rel(core, contracts, "实现应用契约")
    Rel(server, contracts, "按公开契约适配")
```

### 一次打开同步握手与首帧

HTTP 轻入口并行启动路由所需的数据连接与界面模块。首页、邮件使用 AppBus `pages.open`。会话通过 `initialView` 打开，其余托管页面将 `startup` 选择随认证 bootstrap 发送。启动只处理当前路由。首屏使用返回的事件基线，支持回放的订阅在首绘后接入。文件编辑器和文件树共享同一授权文件系统的事件源，各自注销监听。

从会话工作台首次切入看板根页面时，`hideAndRead` 在同一请求内并行暂停工作台连接观察和读取看板目录。桌面端只有一个可见普通看板时，同时准备自动打开的决策页和项目数据，复用目录。移动端和多看板场景只准备目录。已经打开的工作区沿用原有可见性切换。RPC 24 增加黑板提案、人工确认与蜂群关联查询。前后端需要同步更新。

看板目录、日历、数字分身和设置展示偏好按路由准备。笔记、私密、娱乐入口使用已授权的根目录快照。桌面默认进入象棋或明确打开象棋时，一并读取当前账户的对应存档。工具箱复用初始视图，只有展示 Cells 节点时才读取用户目录，快照不完整时仍会核对。接口与整页验收见[导航首屏回归](design/performance-regression.md#导航首屏回归)。

文件页用 `observeFiles` 在读取快照前登记文件事件，服务端按固定工作区名选择已授权的文件系统，变更通过当前视图的 SSE 日志依序回放。最后一个本地监听退出后释放登记，再次订阅走实时端口。关闭视图也会释放登记，包括关闭后才返回的观察句柄。回放窗口不足时按视图更新失败处理。

文件深链无需列出侧栏目录。显式的规范虚拟路径可用 `filePath` 随启动请求读取单个节点的元数据。只有目标和挂载版本匹配时才复用一次，读取期间或本地观察到变更即失效。

笔记和私密文件深链可同时请求 `fileText`。宿主用当前授权文件系统读取不超过 64 KiB 的 UTF-8 文本及同一次读取返回的版本。正文只随首次响应发送，不进入快照字典、浏览器快照持久化、`bootstrap-data` 或日志。编辑器首次完整读取取得原始字节和版本，保存仍校验版本冲突。文件过大、非文本、缺少版本、读取失败或失效时，编辑器通过原文件接口完整读取，预读上限不限制可编辑文件大小。

HTTP 页面从 `pages.open` 取得当前认证身份的总管入口可见性，首页和邮件直接使用首屏结果，完整工作台在初次渲染后延续权限观察。会话、资源和日程在进入总管后按当前页读取。

初始 `POST /api/application` 的 `kind=bootstrap` 可以携带 `initialView: OpenViewRequest` 与 `knownSnapshots: string[]`。后端在本客户端中完成 openView、注册初始观察，再导出服务图和 `initialView`。初始连接兴趣在 openView 内建立，前端按单调 revision 更新：只有已确认相同集合才省略请求；在途或失败时不能按旧集合去重，较早响应不能覆盖较新确认。装配期间只保留最高 revision。普通的无目标 bootstrap 与后续 openView 接口继续可用；已有编辑器切换仍保存后激活。

资源工作台按目标项目登记文件挂载兴趣，文件、目录和远程会话打开失败时也不依赖会话成功来触发首次探测。导航中出现其他项目不会因此探测其文件挂载；隐藏与释放撤销兴趣。挂载状态变化使导航快照失效，恢复时刷新受影响目录；文件不可用时保留具体诊断并提供检查和项目状态入口。远程会话状态与文件挂载状态分别呈现。

初始响应开启缓存时为 `{payload, cache}`：payload 中的 `{$cache: sha256}` 指向本地已验证的数据或本次 cache 字典。未携带 knownSnapshots 的显式协议调用继续返回普通 RPC Reply。初始观察事件使用同一 SSE 帧的 viewEvents 字段发送；HttpViewClient 在安装能力图后按序处理，提供本地 observeView 适配，组件不再远程登记初始订阅。全量快照、版本补丁、回调和应用事件仍使用有界顺序队列。

缓存边界与校准：

- ViewApi 持有跨客户端的有界纯数据缓存，浏览器在 sessionStorage 中按当前协议版本保存副本。两端最多 128 项 / 8 MiB，单块 1–128 KiB；更大的对象按子树处理。资源句柄、函数、回调和包含句柄的对象不进入缓存。
- SHA-256 根据当前实际编码数据计算，不使用预设 getConfigVersion，也不复用旧视图的 descriptor.version。相同数据可以只传摘要；数据改变则发送该块完整当前内容。现有视图内的增量补丁机制继续生效。后台不会以客户端上传的状态覆盖业务记录。
- 前端加载持久副本时验证内容摘要，只有本地确实存在的有效块才声明 knownSnapshots；损坏/不可用缓存按未命中处理，存储配额不足不阻断页面。服务器仍从当前授权视图构造数据和本次连接的新句柄。
- 响应引用缺失时，客户端只调用 `kind=bootstrap-data` 重读同一份已准备响应，不重新打开、绑定、发送消息或执行命令。此补读只服务当前认证客户端，不能按摘要任意读取后台缓存。
- 缓存覆盖纯展示数据；各前端的会话、分支绑定、兴趣和资源生命周期仍独立。已有 SSE 断线恢复继续按同一视图的事件序号补发；历史失效仍要求重新加载，不重放写命令。
- 初始装配使用 observation.getSessionBaseline 的成对快照/水位，避免读取更新的游标后误跳过尚未包含的流式事件。调用者只读使用快照；传输通过公开 observeView 接收失效事件，自行持有不可变 Session 行投影，不依赖具体后端的私有方法。单条流式变更只复制受影响行，分支变化仍全量重建。异步观察登记失败向上报告，关闭后才完成的登记立即释放。

首帧处理：共享 HTML 直接提供当前主题背景和静态页面骨架；主题镜像只用于首帧，后端 UI 文档返回后校准。骨架不显示历史正文或可交互按钮，正常启动没有加载 banner。主样式表以非阻塞方式加载，避免下载大 CSS 时只能显示白色页面。当前目标加载完成后移除骨架；失败时显示现有错误入口。普通 SSE 重连不重建 DOM 或显示首屏骨架。

HTML 的样式处理器在模块加载前记录 load/error，HTTP 和 Web 本地入口共用 `nestos-web/startup` 读取已有结果并等待样式，最长 30 秒；超时或失败释放其他样式的等待监听，显示可重载的错误。提示所需样式内联在 HTML，不依赖失败的 CSS。Web 在 IndexedDB 或 Runtime 初始化失败时也解除骨架并显示错误，样式与本地初始化并行。

HTTP 提前连接保留当前连接状态，状态提示安装时同步补报；终结的更新错误或视图过期不会被迟到的重连清除。`nestos:data-ready` 只记录连接数据就绪，不包含编辑器代码和样式等待。服务端通知刷新失败后关闭队列并使 SSE 日志失效，后续请求报告视图过期；不会跳过丢失序号继续发送，也不重放业务命令。回归见 [浏览器启动](../apps/http-app/tests/browser-startup.test.ts)、[Web 初始化失败](../apps/http-app/tests/web-startup-failure.test.ts)、[提前连接状态](../apps/http-app/tests/early-connection-status.test.ts) 和 [通知刷新失败](../apps/http-app/tests/view-notification-failure.test.ts)。

浏览器 Performance 条目 `nestos:document-to-editor` 记录 HTML 脚本开始至编辑器就绪，`nestos:entry-to-editor` 记录入口执行至编辑器就绪；二者包括相应网络/代码/装配等待，不能用服务器 rpcMs 替代。bootstrap 现在也记录 application.complete 和 rpcMs，日志不记录目标、已知摘要或用户正文。

复核范围包括初始握手与快照缓存、Shell 的打开/观察装配、真实 Kernel 重建后的审批恢复，以及过期候选和监听释放。历史样本的请求数、响应大小和测试计数通过 Git 查阅，不作为当前运行版本的性能保证；协议版本变更需前后端同步发布。运行版本核对见[启动与认证](#启动与认证)。

```bash
pnpm --filter @nestos/http-app test tests/view-api.test.ts tests/snapshot-cache.test.ts
pnpm --filter @nestos/app-shell test --maxWorkers=4 tests/http-handshake-shell.test.ts tests/opened-view-projection.test.ts tests/task-attachment-recovery.test.ts tests/pending-interaction-restore.test.ts
pnpm --filter @nestos/llm-ui-adapter test --minWorkers=1 --maxWorkers=4
```

原生会话状态由 `RemoteSessionStatus` 按项目共享：初次订阅读取权威快照，后续实时变化由共享 SSE 触发，同时保留 15 秒权威核对；显式 `refresh` 或会话活动变化也可触发读取。缓存读取不触发远端查询；变化才通知，执行期间失败退避 1–30 秒。最后一个订阅退出后保留最多 30 秒的过期投影，重新订阅可先展示并读取一次最新状态。闲置缓存最多 64 个项目、合计 4096 行，单个超过 512 行的项目不保留；缓存身份包含配置、服务器和授权 revision，身份改变立即拒绝旧缓存。过期记录禁止中断/审批操作。任务的最终结果、运行状态与命令回执仍以持久记录为准；缓存不替代写入门、租约、版本校验或结果未知命令的核对。

执行期间的状态缓存对 offline 和 refreshError 均退避，成功观察恢复正常间隔；缓存层异常只令投影过期并显示状态观察失败，连接判断沿用端口证据，订阅回调异常不改变连接投影。空闲观察失败后不启动自动重试，由下一次显式读取核对。

连接观察不再每 15 秒探测，只在进入新的远程项目或授权绑定变化时检查一次。前端聊天只订阅后端快照，不定时调用 poll；后端在有活动轮次且有展示订阅时每 200 ms 推进游标，结束或取消展示即停止。目录和空闲历史由用户显式刷新，文件观察覆盖不足不再制造每 30 秒变化的版本。浏览器隐藏时暂停工作区展示订阅，返回时重新读取；任务执行和持久化不依赖页面可见性。SSE 的 15 秒保活与证书复核保留，不触发业务读取或界面重绘。

前端启动与导航诊断默认静默；需要排查时设置 `localStorage['vfs:debug']='1'` 后重新加载页面。进度回调与错误处理不依赖诊断输出，Node 宿主的启动日志保持原有行为。

原生聊天标题状态显示事件投影的执行阶段及距最近活动的秒数。整理上下文时，独立视图和兼容视图在聊天区额外显示醒目提示与等待秒数，结束后自动撤下；阶段变化由读屏状态区播报，秒数不反复播报。空正文思考项仍提供阶段；没有时间证据时不补造计时。秒数只更新状态文本，不轮询、不重绘消息、不判断执行存活；隐藏、关闭或终态停止计时。Codex 摘要由节点 profile 的 `[harnesses.codex] reasoning_summary` 显式启用，新轮次生效；摘要改善可见反馈，不承诺模型提速。

外部 CLI/桌面写入的 Codex 会话不依赖本节点的本地事件流更新正文。既有 15 秒状态核对比较 `historyRevision`，有变化才补读；外部会话的显式刷新和重新激活直接读取历史。节点与驱动需配套更新才能自动核对版本；旧节点仍可显式刷新。内部会话继续消费实时事件和游标，空闲时的版本核对及事件故障后的历史补齐也覆盖没有指令队首的会话。观察成功不能代替历史版本已同步的证据。

原生聊天界面停止更新时，对照运行日志 `[Conversation] Observation` 的 `refresh_start` / `refresh_end` / `publish` 与浏览器内存日志 `native-observation` 模块的 `chat.native.pipeline`：`receive` 表示浏览器绑定已收到快照，`receive_project` 表示投影通知返回，`render_toolbar` 表示同步消息 DOM 更新已推进到工具栏更新阶段，不证明异步 Markdown 渲染或浏览器绘制完成。按 sessionId、turnId、observedAt、messageCount、textLength 和 queueRevision 对照，前端另记视图 revision、挂载状态、消息 DOM 数量和页面可见性。每个观察实例的每阶段成功日志最多每 5 秒一条，失败不节流；日志不含正文或原始异常。后端 publish 只证明已通知本地订阅者，不能代替浏览器接收证据；一分钟核查恢复入口保持原有行为。

默认 Flow 由后端初始化按安装回执准备，用户删除或修改的模板不会在刷新页面时重新覆盖；前端只保留显式恢复与运行交互。

```mermaid
C4Component
    title 业务查询、缓存与事件更新
    Container_Boundary(front, "共用前端 Web / Tauri / HTTP") {
        Component(shell, "工作台与编辑器", "ui/*", "导航、展示、草稿、标签资源")
    }
    Container_Boundary(back, "应用后端") {
        Component(usecase, "应用视图用例", "app-core/host", "workbenchView / openSessionView / activate")
        Component(observer, "共享观察器", "app-core", "首次/显式读取；仅活动轮次推进游标；空闲停止")
        Component(cache, "状态与读模型缓存", "app-core / HTTP projections", "身份、过期、容量、事件失效")
        Component(store, "持久业务服务", "Session / Kernel / VFS", "任务结果、权限、租约与版本")
    }
    System_Ext(remote, "远程项目服务", "文件与原生会话状态")
    Rel(shell, usecase, "业务动作", "直接 API 或 HTTP")
    Rel(usecase, store, "校验与装配")
    Rel(shell, observer, "声明兴趣、释放观察")
    Rel(observer, remote, "共享后台检查")
    Rel(observer, cache, "更新最近状态")
    Rel(store, cache, "提交事件使读模型失效")
    Rel(cache, shell, "快照与变化通知", "直接订阅或 SSE")
```

`application.complete` 与 `request.complete` 通过 requestId 对照：前者记录 rpcKind、rpcBatchSize、rpcOperations（注册能力名与方法名）及执行耗时，后者记录整次 HTTP 请求耗时。只记录公开方法元数据，不记录参数、UI 文档名、文件路径、消息或凭据；批次至多记录 32 个方法。bootstrap/SSE/文件传输仍用请求事件统计；不能将逻辑调用数当作 HTTP 请求数或把 SSE 连接寿命当作启动耗时。

## 启动与认证

原生会话切换通过 `openConversation` 返回目标的历史窗口、草稿和受管会话句柄。工作台保留首次打开结果，后续切换只更新轻量路由身份，避免把新会话句柄和快照再次作为工作台字段发布。手机切换读取紧凑历史窗口。模型与命令目录随输入交互按需加载；指标先使用快照，详情与输入区共享在途读取。独立的 SSE 后续更新按原有游标送达和补读。

直达超级管理会话时，`openView` 在同一次 bootstrap 中并行准备授权会话、管理概览与界面文档，并按依赖激活目标、准备编辑器读模型。手机视口先返回目标会话和待确认事项，侧栏可见后读取完整会话列表。首屏复用已准备的数据和文件租约。观察仍以已有基线补读；SSE 发送缓冲超过限制时断开慢连接并保留有界日志，游标仍有效时复用同一视图续读。日志记录匿名视图标记、流中断原因和有界字节计数。

工作台分享地址按项目和模块生成，例如 `#/workbench/x1/session/<sessionId>`、`#/workbench/x1/swarm/<runId>` 和 `#/workbench/x1/dream`。原生会话使用 `#/workbench/x1/session/harness/<profileId>/<nativeSessionId>`，归档时在会话 ID 前加 `/archive`。本地会话分支使用 `?branch=<branch>`。缺少项目归属信息的会话链接使用 `#/workbench/~/session/<sessionId>`，打开后按宿主给出的真实归属生成地址。旧的 `sessions`、`rooms` 和 `harness` 链接仍可访问。原生会话在首屏应用用例中按项目 ID 解析授权项目，继续复用原有准备和观察握手。

项目文件和目录使用 `#/workbench/<项目目录名>/vfs/<项目内相对路径>`，例如 `#/workbench/cx1/vfs/doc/design/codemcp.md`。`/vfs` 也可以直达项目文件根。项目目录名占一个 URL 段，项目内的每级目录和文件名单独进行 URL 编码。此前整体编码的项目文件链接仍可访问，打开后地址栏会显示新格式。

工作台根目录使用 `#/workbench`，项目草稿使用 `#/workbench/<项目目录名>/draft`，智能体配置使用 `#/workbench/agent/settings/<智能体 ID>`。笔记、私密文件、看板和工具箱链接保留路径分隔符，例如 `#/kanban/board/development/@decision` 和 `#/toolbox/cells/<节点 ID>`。邮件使用 `#/emails/threads/<来源目录>/<主题>`，最后一段是用于归档归组的主题。已有的整体编码链接照常解析，页面打开后更新地址栏。

能力解码允许服务端增加客户端尚未注册的方法：忽略新增方法并记录一次 `RPC_METHOD_UNSUPPORTED`，不会授予调用权限；非法能力声明仍拒绝。必须更新客户端才能恢复的 `ECAPABILITY` 错误显示重新加载入口。仅分类为只读的查询批次在 `HTTP_CONNECTION_LOST` 后重试一次；命令、绑定和初始化不自动重放，命令响应丢失继续按结果未知处理。

客户端诊断携带安全方法名、批次大小及尝试次数，不记录参数。`rpc.decode` 诊断包含能力种类与方法名，回执缺少能力描述符时另记录 `RPC_CAPABILITY_REFERENCE_UNKNOWN`、HTTP 请求 ID 和耗时。TLS 连接分配 `connectionId`，与请求审计关联；握手失败和请求到达前断开分别记录，包含阶段、错误码与耗时。没有对应 `request.received` 时，不能将浏览器 fetch 失败直接归因为 Cells 或业务读取失败。

SSE 更新早于声明能力的 HTTP 回执时，客户端通过 `updates-sync` 补读已发布的快照及依赖，应用成功后再推进事件游标。恢复准备期间切换路由时，释放过时的连接，并为当前路由重新准备一次。连续切换导致无法恢复时记录 `RECOVERY_NAVIGATION_CHANGED`，保留现有页面及草稿。

浏览器启动先加载独立的轻入口，认证身份后立即通过 `@nestos/app-transport/http/startup` 的 `PreparedHttpBootstrap` 发送首屏数据请求；Shell、当前编辑器与完整 RPC 实现并行加载。`HttpViewClient.start({prepared})` 一次性接管相同 clientId、URL 和快照上下文，不重复 bootstrap；接管后建立 SSE 并消费服务端已有的有界事件日志。准备期间取消或模块加载失败会释放尚未接管的视图，写命令不重放。路由通过 `@nestos/app-contracts/routing`、`@nestos/vfs-core/protocol` 和 `/path` 轻入口解析，不引入 VFS 引擎、完整词典或 YAML；认证账号钉住及授权检查保持原链路。`http.bootstrap` 客户端日志区分响应解码成功与具体失败码，`nestos:bootstrap-received` 标记数据到达，不代表界面已可操作。

```bash
pnpm httpd:stop                # 按进程身份停止；先等待安全点，15 秒后强制退出并核对原进程身份
pnpm httpd:restart             # 确认旧进程退出后启动已选 release；不自动构建
pnpm httpd:build && pnpm httpd:restart # 先构建，成功后替换运行版本
pnpm httpd:redeploy            # 构建 HTTP release，启动或切换服务并核验健康状态
pnpm httpd:stop --force        # 兼容参数；默认已在 15 秒超时后强制退出
pnpm httpd:stop --timeout-ms 5000 # 缩短宽限期；宽限期上限为 15 秒
pnpm httpd:stop --dev          # 停止源码宿主，和 release 独立登记
pnpm httpd:build --no-activate # 仅构建和验证，不改变下次启动选择
pnpm httpd:build --no-cache    # 绕过构建缓存，重新安装和编译
pnpm httpd:build --share-main  # 链接 worktree 中复用主检出的基线、缓存与 release 目录
pnpm httpd:build              # 自动增量构建库，再构建并选择独立 release；不重启当前服务，开发工作区保持源码
pnpm httpd                    # 直接运行已选 release，无构建步骤
pnpm httpd:dev                # 开发工作树，默认端口 2001
pnpm httpd:list
pnpm httpd:activate <版本ID>   # 下次启动使用此版本
```

`httpd:redeploy` 复用到当前健康运行的 release 时记录 `unchanged`，跳过切换。启动器未运行时，命令构建后启动受管服务，健康检查成功才更新选用版本并返回成功。部署的健康检查最多尝试四次，逐次记录超时、连接错误、HTTP 状态或版本不符等原因。现有服务在预检查仍失败时结束部署。

`httpd:build` 自动先执行增量 `lib:build`，只重建变化的库及受影响依赖方，无变化时复用快照。库构建失败不会继续 HTTP release 构建或激活。无需再手动串联两条命令。

HTTP 制品验证通过后写入本地标签 `build/httpd/<发布 ID>`，随后清理过期的依赖缓存。重建使用 `pnpm build:from-tag build/httpd/<发布 ID>`。重建结果单独导出，保留当前服务和下次启动选择。详见[按标签重建](deb-releases.md#按标签重建)。

隔离环境安装依赖及 deploy 均优先复用本地 pnpm 缓存，缺失的安装包或 registry 元数据允许联网补齐，不要求开发环境事先缓存全部依赖。安装先以 `--offline` 复用 store，store 缺少包或 registry 元数据时自动以 `--prefer-offline` 重试，并记录 `stage=install result=store-miss packages=<缺失包>` 与 `result=store-warmed`；锁文件不一致、registry 拒绝等其他安装错误按 `HTTP_BUILD_INSTALL_FAILED` 直接失败，不触发联网重试。完全离线且 store 缺包时错误信息保留 pnpm 给出的缺失包，可在仓库根执行 `pnpm install --prefer-offline --frozen-lockfile` 预热 store 后重试。

构建缓存位于忽略目录 `release/httpd/.build-cache/`。源码、库快照、运行时及构建环境均未变化时，校验并复用完整 release；源码有变化时复用依赖安装环境，按 Vite/tsup 实际输入分别判断是否重新编译 UI 和服务端。新增文件、配置、锁文件、库快照、Node/ABI、pnpm 或原生模块变化会使对应缓存失效。输出损坏会重新编译，构建锁防止并发改写隔离环境；每步日志包含 operationId、缓存命中原因及耗时。变更构建按下面的规则复用编译结果及生产依赖，发布副本与缓存互相独立。清除 `.build-cache/` 后下次重建即可，不影响已有 release；清理时应确保没有构建进程。 原生依赖在隔离安装目录内按当前 Node/ABI、平台、架构及锁定包版本准备：安装仍跳过全部生命周期脚本，随后检查 SQLite、PTY 和图像原生绑定，仅对不可加载的白名单依赖执行 rebuild 并再次验证。缓存命中也执行绑定检查；发布只复制该安装的原生输出，不读取源码 node_modules 或旧 release。源码依赖应由 pnpm install 管理，禁止链接到可清理的 HTTP 构建缓存。开发宿主启动前复用同一原生依赖检查与修复流程。

#### 模块缓存与发布验证

直接运行 `pnpm httpd:build`。只改一个现有前端 TypeScript 文件时，服务端输入未变可整包复用。UI 整包未命中时，Vite 仍解析依赖、执行边界检查并重新链接。编译缓存按模块路径、编译上下文及实际输入内容复用 TypeScript 转换和 JS 代码块的 esbuild 结果。CommonJS 循环依赖采用首次加载时执行的方式，避免并行转换的顺序影响打包结果。虚拟模块、样式处理及服务端 tsup 不走此模块缓存。服务端源码改变仍按服务端产物重建。

- `stage=ui.compiler` 对应 JSON 日志中的 `modules` 和 `chunks` 分别报告复用、编译、损坏及写入失败数量。配置、工具链、输入路径清单或库快照变化会使相应上下文失效。文件校验失败单独重编。
- `deploy.dependencies` 在依赖环境、文件清单和其他固定输入一致时，校验并解包生产依赖归档，在独立发布目录中替换已变化的工作区源码副本。归档不引用上一版运行目录。无法核对 pnpm 布局、归档损坏或缺少 tar 时回退到 `pnpm deploy`。每次均从当前隔离安装复制原生运行时并执行加载检查。
- `pnpm httpd:build --no-cache --no-activate` 可对相同源码执行不读取或写入上述 HTTP 缓存的对照构建。比较 release 清单中的 `uiAssets`、服务端文件校验和及去除版本标记的 HTML。旧版本兼容资源按保留策略另计。独立库快照仍按原流程准备。

源码变化检查只覆盖 HTTP 的有效构建输入：backend/ui/shared 生产文件、Web/HTTP/Node 宿主、提供生产模块的 tools 工作区包及依赖清单、锁文件和构建脚本。`tests`/`__tests__`、`*.test.*`/`*.spec.*`、测试配置、文档及 Tauri/CLI 的实现不触发此检查；其他应用的 package.json 仍参与依赖安装校验。库源码先制成不可变快照，独立检查生产与打包输入，测试变动不触发库重建。生产文件在捕获后变化仍报 `HTTP_BUILD_SOURCE_CHANGED`，需要等待本次编辑完成后重试，不能因此取消制品一致性保护。

停止命令优先读取忽略目录 `release/httpd-processes/<mode>.json`，登记 PID、启动身份、模式和启动参数（0600），不读取用户数据库或 Session。Linux 的启动身份包含本次系统启动 ID 与进程 starttime，避免旧 PID 被复用后误杀其他进程；主线程已退出但仍有工作线程时继续等待，不能提前报告停止。仅旧版未登记宿主会扫描 `/proc`，匹配本检出启动脚本和 release 入口，绝不按端口猜测。生命周期操作由独立 SQLite OS 锁互斥，退出自动释放，不使用永久占用的哨兵锁文件。登记更新使用原子替换，旧宿主退出不能移除新实例的登记。

`stop` 先发 SIGTERM 并停止新准入，等待当前安全步骤及持久化；宽限期最多 15 秒，随后按已登记的 PID/启动身份发送 SIGKILL，再等待最多 5 秒确认死亡。退出未确认仍返回 `HTTPD_STOP_UNCONFIRMED`，不启动第二实例。启动器不再捕获超时后无限等待，直接启动的宿主也有 15 秒关停看门狗，记录 `HTTPD_SHUTDOWN_DEADLINE`、operationId、PID 和耗时后强制退出；正常结束时不延迟退出。Ctrl+C/SIGTERM 使用同一时限。强制退出不表示业务成功或取消任务，保留冻结请求、检查点和正式回执，重启后核对未知结果。独立提取/分析任务与 httpd 内的扫描协调器是不同边界；后者的来源发现仍可能等待文件读取，因此目录及根节点发现调用显式传递 5 秒读取时限，宿主的硬时限不依赖读取是否配合取消。


`[HTTPShutdown]` 记录信号和嵌套关闭阶段（server、views、runtime、storage、lock），包含 PID、operationId、阶段、结果、耗时；等待超过 5 秒持续报告当前阶段及 CPU 用量。应用内部的 `[RuntimeCleanup]` 继续细分 startup、Kanban quiesce、开发任务、会话与 Kernel 清理。失败记录错误分类，不输出正文、参数或令牌。启动器的 `[HTTPProcess]` 用 PID 对应这些日志；不能仅凭最后一条普通业务日志推断阻塞位置。

安全停止先向所有用户 Runtime 并行请求 quiesce；每个 Runtime 同时停止 startup、Session 恢复、Kernel 准入与轮询、Kanban、开发协调、扫描器和扩展的准入。不能先等待扫描结束再通知扫描器停止。全部确认后再释放视图、连接、存储和锁；Kernel quiesce 保留查询与租约，不等同于取消 Task，最终 dispose 发生在依赖关闭之后。

恢复继续使用各模块已有的持久阶段与幂等身份。Kanban 决策与派发保留原 run/operation/session ID，提交回执仍核对后再前进；Kernel 已完成 Task 不重跑，未完成任务从已提交状态续办。扫描器在已提交的提取批次边界退出，把同一 run 及源偏移保留为 queued，重启继续未完成批次；安全停止不调用取消已接纳提取的接口。显式强停没有安全确认，不能假定当前外部副作用已完成，仍走既有 unknown/核对协议。

### 原生依赖构建环境

HTTP release 在隔离安装目录中修复并加载核对 `better-sqlite3`、`node-pty`、`sharp`，通过后才发布候选；不从其他 checkout 复制未经本次核对的绑定。Linux `node-pty` 需要 Python 3、make 和 C/C++ 编译器；Debian/Ubuntu 构建机安装 `build-essential python3`。执行镜像的 harness 层预装这些工具，base 层保持运行环境用途。缺少 make 时构建返回 `NATIVE_BUILD_TOOLCHAIN_MISSING` 并保留具体原因与补齐建议，失败不会切换服务。已保留的 VM 根盘需要实际升级，修改镜像配方不会立即改变现有 cell。

### 在 worktree 中验证

`_nestos/worktrees/<dispatch>` 是 Git worktree，`release/`（含 `local-libraries/` 与 `httpd/`）默认落在各自检出内，因此新 worktree 首次构建是冷启动；此外 `lib:build` 需要根依赖（`yaml`），原生模块指纹与 deploy 的原生运行时复制都取自当前检出，所以 worktree 至少要 `pnpm install --ignore-scripts` 一次。按代价从轻到重选择：

```bash
pnpm typecheck && pnpm --filter @nestos/<pkg> test   # 类型与逻辑，不产生 release
pnpm httpd:dev                                        # Vite 构建开发 UI + tsx 运行服务端，不 deploy
pnpm httpd:build --share-main --no-activate            # 复用主检出的基线、安装与编译缓存
NESTOS_HTTPD_RELEASE_ROOT=<主检出>/release/httpd pnpm httpd  # 启动主检出目录中的共享 release
```

`--share-main` 只在链接 worktree 生效（主检出自身为无操作），等价于同时设置：

| 变量 | 作用 |
|---|---|
| `NESTOS_LIBRARY_SEED_ROOT=<主检出>` | 本检出没有 prepared 指针时，用该检出的 prepared 快照作增量基线；未改动的库直接复用 tarball，只重建改动库及其依赖方。种子不可用时记录 `stage=plan-base result=seed-fallback` 并回退全量构建 |
| `NESTOS_HTTPD_RELEASE_ROOT=<目录>` | `httpd:build`、`list`、`activate`、`start` 的 release 根目录，连同 `.build-cache/`（依赖安装隔离环境与 Vite/tsup 制品缓存）一起共享 |

缓存键全部由内容决定：库快照 id 是打包产物的哈希，依赖键包含快照 id、锁文件与构建配置、Node/ABI、pnpm 版本和原生模块指纹，制品键另校验每个编译输入文件的 sha256，源码捕获每次按当前 worktree 的 Git 输入重写。因此跨检出命中不会把别的 checkout 的产物当成本次源码的结果，构建锁保证共享目录不被并发改写。`--no-activate` 不改主检出下次启动的 `current.json`；需要切换时显式执行 `pnpm httpd:activate <版本ID>`。

种子只用它的 prepared 快照做增量基线：命中时写入本检出的只是那份库快照副本（约 3 MiB）与 `prepared.json`，未选中任何库时不编译（日志 `rebuild=0 reuse=<全部>`）；基线与本检出源码不一致的库仍按 `source-changed` / `build-inputs-changed` 重建，并连带重建依赖方。种子不可用（格式错、快照缺失、被删）时记录 `stage=plan-base result=seed-fallback` 或 `code=PREPARED_MISSING` 并回退全量构建。

依赖方源码未初始化时报 `LOCAL_LIBRARIES_SOURCE_MISSING: <库名>; initialize libraries/<目录> in this checkout`，按平台既有的 submodule 初始化方式只取该模块即可：

```bash
git -c protocol.file.allow=always submodule update --init -- libraries/<目录>
```

每份新 release 仍拥有独立的生产依赖（约 0.4 GiB），共享缓存另保存一份生产依赖归档。只在需要验证 deploy、原生运行时、校验和与版本 ID 时才构建 release，其余情况用 `pnpm httpd:dev`。release 目录不会自动淘汰：`release/httpd/` 下每个版本约 0.4 GiB，`current.json` 只指向一份，回滚不需要的旧版本应手工清理。

release 保存在 `release/httpd/<版本ID>/`，包括固定的服务端、UI 与运行依赖副本，启动校验服务端/UI 校验和及 Node 主版本。依赖打包在临时源码副本执行，不修改开发工作区的 node_modules；构建中源码发生变化则拒绝激活。保留旧版本可回滚，正在运行的进程继续使用原版本和对应静态资源。第一次从旧 tsx 启动方式迁移时，需要先结束原实例再启动 release；不能让两个宿主同时使用真实数据。后续版本切换在下次启动生效。

release 沿用原 profile 数据；dev 默认使用 `<configDir>/http-dev/data`，忽略原 profile 数据根。两者的 OAuth 凭据分别在 `<configDir>/http-auth/release` 与 `dev`。数据根和凭据目录分别以 SQLite 排他锁防止新宿主重复打开，崩溃后由操作系统释放。

界面“设置 → 系统日志”通过认证应用能力 `ApplicationBackend.diagnostics.query/onChange` 读取当前用户 Runtime 的重要事件。远程项目菜单/项目选择器旁的“项目状态”可在远端离线时打开，设置 → Cells 管理节点连接，项目状态提供连接事件及各项目入口。每个用户的 `/var/log/application-diagnostics.seq` 按独立 entry 和事务索引保存最多 500 组 / 512 KiB 安全元数据，连续相同事件保留起止时间、累计次数和有界关联样本，查询最多 200 组；它是用户系统文件空间中的有界应用事件记录，不是宿主运行日志或审计文件的任意读取接口。初始化或持久化失败会明确标识仅内存状态，查询失败显示错误与重试入口。客户端刷新可重新读取已保存事件，实时可用性需要重新探测；日志不含消息/文件/参数正文、密钥或请求头。多用户 HTTPS 回归覆盖身份隔离，真实 RPC 回归覆盖订阅与释放。

应用日志按事件数组序列化后每个 UTF-16 码元两字节估算容量。新增、合并、来源结束、服务关停和启动恢复都按同一预算滚动淘汰最旧的整组记录，索引和条目的更新、删除在同一事务提交。同一成功组的重复更新在内存查询中立即可见，按首次重复起算的 250 毫秒固定窗口合并写入。新组、失败、显式保存及关停立即提交。进程异常中断时，最后一个窗口中的重复计数可能未落盘。旧版在关停后补写结束字段造成的轻微超限可以自动恢复。恢复时校验所有条目并把历史模块名 `nestos-node` 转成 `cells`，再按实际保留量清理。条目缺失、身份不符、格式损坏或超出恢复读取范围时仍保留原数据，报告持久化不可用。该机制无需定时扫描，不影响会话正文及宿主审计日志。

默认排查 release 日志：运行日志 `/var/log/nestos/httpd.runtime.log`，审计日志 `/var/log/nestos/httpd.audit.jsonl`。dev 使用同目录的 `httpd.debug.runtime.log` 和 `httpd.debug.audit.jsonl`。目录和文件名不包含版本 ID，切换 release 后继续追加；版本 ID 保留在运行日志的启动记录中。每份 10 MiB，保留当前文件及追加 `.1`、`.2`、`.3` 的轮转文件，文件权限 0600。旧版本目录中的日志不自动迁移或删除。

`[HTTPProcess]` 生命周期记录包含 UTC 时间、PID、角色、版本、operationId 和运行时长；release 的服务与启动器另带 serviceId。`process.start / process.signal / process.fatal / process.exit` 记录进程自身观察，`child.exit` 由父启动器独立记录子进程的退出码、退出信号及是否已请求停止，两类证据通过同一个服务进程 operationId 关联。未捕获异常和默认模式下未处理的 Promise 拒绝记录错误类型、错误码、有限 causeCodes 和源码位置，结构化事件不记录异常消息、业务参数、环境变量或完整进程报告，也不阻止 Node 失败退出。服务入口导入失败单独记录 `server.import`；`launcher.restart / launcher.health` 记录自动重启次数、退避和健康检查结果。服务自身的终结记录同步写入运行日志，避免只依赖启动器管道；多个日志写入者在轮转后重新跟随当前文件。

启动器仍存活时可以记录子进程的 `SIGKILL`，但该信号本身不能证明 OOM、操作人员或其他来源。启动器与服务同时被强杀、主机掉电时无法保证写出终结记录；下次启动核对持久进程身份，残留的旧启动器登记记录为 `HTTPD_LAUNCHER_EXIT_UNOBSERVED`，接管的子进程消失记录为 `HTTPD_CHILD_EXIT_UNOBSERVED`，结果为 unknown，不伪造退出码、信号或退出时间。此时需结合系统 journal、内核 OOM 和外部守护进程日志调查。`httpd:status` 的 `lastChildExit / lastLauncherExit` 返回最近保存的退出观察；历史异常仍以轮转运行日志为准，旧版本退出不会凭空产生新回执。

系统部署时先创建由服务运行用户拥有的目录。以下命令用于以当前用户运行的服务；独立服务账号应替换 owner/group：

```bash
sudo install -d -m 0700 -o "$(id -un)" -g "$(id -gn)" /var/log/nestos
pnpm httpd
```

目录不可写时启动失败。默认固定使用 `/var/log/nestos`，不会因旧 `/var/log/mindos` 目录存在而回退；旧日志需在原目录查询。可用 `NESTOS_HTTPD_LOG_DIR=/path/to/logs pnpm httpd` 同时覆盖运行与审计日志目录，`--audit-file` 单独覆盖审计文件；配置、凭据和数据路径仍按原规则解析。相对日志目录按启动工作目录解析。

查询当前运行版本需要使用已登记的客户端证书，访问证书覆盖的实际主机地址：

```bash
cert_dir="${XDG_CONFIG_HOME:-$HOME/.config}/nestos/http-certs"
curl --fail --silent --show-error --cacert "$cert_dir/ca.crt" \
  --cert "$cert_dir/client.crt" --key "$cert_dir/client.key" \
  https://127.0.0.1:2000/api/health
tail -n 100 /var/log/nestos/httpd.runtime.log
```

健康检查返回 `{"ready":true,"mode":"release","version":"<release-id>"}`，其中 `version` 才是当前服务版本。版本 ID 为 `<UTC构建时间 YYYYMMDDTHHmmss>-<Git提交前8位>[-dirty]`，例如 `20261017T100615-b109df0a-dirty`；`dirty` 表示构建时存在未提交修改。运行日志中最新的 `Version:` 记录可用于核对启动版本，但进程退出后仍保留。`release/httpd/current.json` 只指定下次启动选择，不证明当前服务已切换；修改日志目录后，日志查询命令也应使用新目录。

HTTP release 在隔离构建完成后保留已选择版本及最近另一版本的原始 hash 静态资源，避免手机保留的旧页面在切换版本后按需加载模块时收到 404。仅保留 `dist/assets/` 下带 hash 的产物并核对摘要，不复制旧 HTML 或后端；`release.json.uiAssets` 记录本次构建自身资源，避免历史资源递归积累。构建日志 `stage=retain-ui-assets` 记录保留数量、代数和错误分类。更早页面仍可能引用超出保留范围的资源。模块加载失败保留原始导入错误，并给出静态资源加载提示。服务健康检查不会覆盖该提示，也不会自动刷新已有未发送内容。重建时目标工作区加载失败会返回给恢复流程，保留内存快照以供重试。

发布时在 HTML 中记录 release ID。视图过期后的健康检查复用 `/api/health` 核对运行版本。检测到版本变更后先恢复编辑视图，随后提示用户保存内容并手动重新加载。临时断线续传和首屏保持原请求次数。首次引入该机制前打开的标签页需手动刷新一次。

Safari 可能把失败的 modulepreload 留在内存缓存中，普通刷新仍会重复失败（[WebKit 270357](https://bugs.webkit.org/show_bug.cgi?id=270357)）。启动失败页的重新加载按钮先以 `cache: reload` 重新获取已捕获失败项及页面模块，再重新加载文档；仅允许同源 `assets/` 下的 hash JS/CSS，去除查询参数，不执行响应正文、不清理草稿或浏览器数据。请求逐个消费，总时限 15 秒、单个 8 秒；网络/认证失败保留错误页及重试，已退役的 404 模块转为重新加载当前 HTML。诊断记录阶段、数量、结果和安全资源名；宿主审计的 asset 字段也只记录 hash JS/CSS 文件名，不记录用户路径和查询参数。Safari 18 同代 WebKit 回归已复现一次 503 导致普通刷新仍失败，调用实际修复模块后恢复成功。

httpd 使用 `startupMode: 'server'`：本地 LLM 配置与设备、项目索引、Skill、Agent 和本地会话调用恢复完成后创建监听。本地必要初始化失败向启动入口传播，关闭 Runtime、存储、日志并释放目录锁。MCP 连接、远程会话观察及草稿回执恢复独立在后台进行，外部服务离线或连接超时不阻止监听，也不阻塞本地执行恢复、后台 worker 或其他节点的资源操作；不可用范围仅限对应连接及绑定资源。Web/Tauri 的交互式延迟初始化策略保持独立。

运行时独占一组草稿恢复定时检查，失败按 15/30/60 秒退避，成功后回到 15 秒检查；同一轮不重入，各项目并发隔离失败。远程会话观察复用已有恢复循环，仅重试暂时失败的目标，包括 `fetch` 的 `cause.code` 网络错误，不重新接线已恢复目标。每轮重新读取原持久记录并核对授权、会话及回执，不重发结果未知的执行或改写身份；授权失效不能通过重试放行。草稿诊断记录项目 ID、operationId、阶段、安全错误分类和耗时，不记录草稿或网络响应正文。关闭运行时先取消定时器并等待已开始的核对，再释放存储。

默认只监听 HTTPS `0.0.0.0:2000`，backlog 为 4096。TLS 验证客户端证书与 clients.json 的 SHA-256 指纹，没有匿名或明文入口。CA、密钥、浏览器导入包和审计日志位于数据根之外。

数据根优先级：`--root` → `NESTOS_ROOT` → nestos.json 的 rootDir → 配置目录/data。配置目录遵循 XDG_CONFIG_HOME，默认 `~/.config/nestos`。SQLite 默认保存在 `<root>/_meta/index.db`；`--sidecar` 可以指定数据根之外的位置。
`nestos.json` 的 `http.certDir` 指定证书目录，`http.authDir` 指定认证基址（release/dev 分别追加子目录）；
显式 `--cert-dir` / `--auth-dir` 仍优先且为最终目录，省略配置保持旧路径，不自动迁移。
配置路径相对配置目录解析，CLI 路径相对调用目录解析；两类私有目录仍须在数据根、静态 UI 根之外。`--internal-port` 已移除。

审计仅记录请求和认证元数据，不记录正文、参数、消息或凭据。服务器退出记录 `server.stopping`，先结束 SSE 并停止接入，最多等待 5 秒排空 HTTP 连接，随后关闭残留连接并记录 `server.stopped`，再关闭视图、Runtime、存储、日志和锁。完整释放后运行日志输出 `HTTP host stopped; data and credential locks released`。原生目录选择、Shell/TTY、存储快照等平台能力由宿主注入；统一界面不意味着 Node、浏览器和 Tauri 的平台权限相同。

`pgrep -af 'httpd.mjs|server/main.js'` 按完整命令行查找宿主；`pgrep -l httpd` 可能漏掉进程名为 node/node-MainThread 的实例。可用 `lslocks --pid <PID>` 核对持锁路径。数据锁位于 `<root>/_meta/httpd-host-lock.sqlite`，凭据锁位于 `<authDir>/httpd-host-lock.sqlite`；进程退出时由操作系统自动释放，锁文件保留不表示仍被占用。停机后应确认旧进程结束再启动新实例，不通过删除锁文件绕过独占保护。

## ChatGPT 订阅授权

入口为 **工具箱 → 模型 → ChatGPT · 订阅 → Provider 设置 → 使用 ChatGPT 继续**；现有 **OpenAI** 设置顶部也提供“ChatGPT 订阅授权”跳转，原 API Key 配置保留。授权完成后加载账号模型目录并保存配置；连接选择器依据宿主的 `credentialsReady` 判断可用性，不再把订阅账号当成缺少 API Key。

准备授权后，面板显示只读完整 URL、“打开授权页面”和“复制授权链接”，支持用户在自选浏览器中完成登录；链接显示有效期，等待提示明确下一步操作。“重新生成授权链接”顺序调用现有取消和发起授权命令，旧链接及其回调立即失效，新流程清空旧回调输入；正常登录期间无需重新生成，也不会自动刷新链接。重新生成失败时重新读取后端状态，避免保留已取消的链接。复制操作只在本地执行，不重新请求授权状态或更改 Provider；剪贴板不可用时选中链接供手工复制。准备链接与提交回调分别显示处理状态，避免重复提交；无关通知保留正在输入的回调。

httpd 注入私有 `ProviderAuthorizationHost`，负责 PKCE、state、nonce、OIDC 签名与账号校验、凭据原子保存、共享刷新和退出撤销。UI 只取得授权链接、进度和账号显示，访问/刷新令牌不进入 RPC、VFS、模型配置导出或日志。状态查询读取宿主缓存，UI 无授权轮询计时器。未注入授权宿主的 Web/Tauri 明确显示不支持。

[官方 OAuth 文档](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)要求 `http://127.0.0.1:<端口>/auth/callback` 回调。浏览器与 httpd 同机时自动完成；远程 httpd 可以通过 SSH 转发回调端口，也可以把浏览器授权后地址栏的完整回调 URL 粘贴回已通过 mTLS 认证的授权面板。后一种是本应用的回调转送实现，由后端验证 state、PKCE 与身份后交换授权码，不要求用户复制令牌。

私有凭据目录权限 0700、文件 0600，必须位于数据根和静态目录之外；注销后保留客户端注册身份，清除本地令牌，远端撤销未确认时明确提示。授权流程、刷新和 RPC 用签名模拟响应验证，尚未使用真实订阅账号验收。

授权交换失败写入当前宿主审计文件（release 默认为 `/var/log/nestos/httpd.audit.jsonl`）的 `provider.authorization.failed` 事件，`operation` 区分客户端注册检查、令牌交换、令牌结构/权限校验、OIDC 身份校验、账号核对和凭据保存；记录耗时、HTTP 状态及白名单错误分类，合法的远端请求 ID 作为 `providerRequestId` 保留。上游错误正文、异常原文、回调 URL、授权码及令牌不写日志。授权成功保存后记录 `provider.authorization.completed`。回调结果页的 HTTP 200 仅表示结果页已返回，页面正文才表明授权结果；已有账号在重新授权失败后保持可用，结果页仍明确报告本次失败。

身份字段校验使用独立错误分类区分 issuer、audience、authorized party、过期时间、签发时间、生效时间、subject 及 nonce 缺失/不匹配，不记录字段值。`aud` 可以是包含当前客户端的字符串或字符串数组；单元素数组不强制要求 `azp`，多个 audience 时要求 `azp`，提供的 `azp` 必须匹配当前客户端。身份校验始终在签名验证成功后执行，失败不保存凭据。

授权面板通过后端订阅更新，窗口重新获得焦点或页面恢复可见时补查一次授权状态，同一轮触发合并；无状态变化保留回调输入，销毁后移除监听，不常驻轮询。RPC 资源关闭在执行释放前围住后台快照：关闭中的能力及其竞争中的旧快照不再编码，成功才退休句柄，失败恢复观察；不会因正常关闭 Native 会话视图使整条应用连接失效。HTTP 页面的短暂断线由 SSE 续传恢复；视图过期或模块加载失败后才探测 `/api/health`，探测失败按 1、2、4、8、15 秒退避，单次超时 5 秒；联网和窗口返回可提前重试，页面关闭时取消。仅事件订阅与 bootstrap 可创建视图，其他请求遇到不存在或未初始化的视图时返回 `ECAPABILITY` 及 `X-NestOS-View-Expired: 1`；JSON 与二进制客户端据此立即触发恢复，同一次连接丢失只通知一次。服务就绪后按编辑器显式恢复接口保存内存快照、重建视图并恢复表单，不根据输入/选择事件猜测未保存状态；程序填入的草稿同样保留。不能自动恢复时保留原页与具体原因，用户可重试或复制内容后手动重载。不自动重放写命令，也不把 health 就绪当成旧视图已经恢复。

RPC 能力分类中，HarnessConversationPort 必须同时具备 `snapshot`、`respond` 和 `subscribe`，避免将含异步 `snapshot()` 的 TaskHandle 误识别为同步会话快照。TaskHandle 通过 `status` 等公开查询读取状态，不导出内部 `snapshot`。快照编码失败保留错误码、原因和具体能力/方法；不得通过自动等待 Promise 掩盖能力分类错误。真实内核任务经 `openTask` 导出及通知续传的回归见 [task-handle-rpc.test.ts](../apps/http-app/tests/task-handle-rpc.test.ts)。

正文 AI 输入沿用 Session 分支已选 Agent（缺失时回退 default），候选来源于公开调用目录；验收定义须标为 local，不能污染用户调用选择器。HTTP 附件视图通过独立 `FileSystemView` 能力保留 `dispose()`，防止提交准备的清理异常覆盖原始错误；回归见 [附件视图生命周期](../apps/http-app/tests/view-ports.test.ts) 和 [正文 AI 输入](../ui/app-shell/tests/document-chat.test.ts)。

## 验证

- [完整 Shell 回归](../ui/app-shell/tests/http-full-shell.test.ts)：通过远端服务端口装配原 UI、切换工作区，检查导航未被隐藏。
- [重连退避回归](../apps/http-app/tests/view-reconnect-backoff.test.ts)：响应头成功后 EOF、订阅失败、稳定连接重置、立即重试及关闭取消。
- [恢复提示回归](../apps/http-app/tests/status-banner.test.ts)：程序填入草稿保留、手动重载、短暂重连及迟到事件隔离。
- [工具箱重启恢复](../ui/app-shell/tests/http-toolbox-recovery.test.ts)：真实 HTTPS 宿主关闭并在同一端口重启，连接深链表单恢复无输入事件的未保存名称；等待编辑器挂载后才判定完成。
- 设置恢复按当前值与已保存值的差异及显式结构编辑判断是否有草稿。改回已保存值和勾选系统恢复清单均不触发丢弃确认。
- [服务端口回归](../apps/http-app/tests/view-ports.test.ts)：文件、配置、项目、设置、数字分身、二进制、订阅、异步迭代与所有权边界。
- [真实 HTTPS 回归](../apps/http-app/tests/view-api.test.ts)：mTLS、独立会话绑定、共享持久化、旧存储入口拒绝、版本与跨来源检查。
- [一致性与所有权回归](../apps/http-app/tests/view-consistency.test.ts)：bootstrap 竞态、收藏身份/缓存、750 次资源释放、共享句柄与子服务订阅清理、poll 后快照。
- [性能与并发回归](../apps/http-app/tests/view-performance.test.ts)：查询缓存、追加补丁、乱序版本、批次上限、通知顺序与并发回调寿命。
- [本地存储回归](../apps/http-app/tests/storage.test.ts)：daemon 内部跨 SeqFile 原子提交/回滚和路径保护。

前端 Vite 与服务端 tsup 均检查实际模块图；前端不加载后端实现，后端不加载 UI。运行 `pnpm --filter @nestos/http-app test`、`typecheck`、`build`，以及根目录的模块检查。

## 性能与恢复

Session getSnapshot 是唯一历史快照，getSessions、getStatus 和 isGenerating 从中派生。应用投影将 message:updated 定位到受影响的分组，其余分组保持不可变引用；未知事件和结构变化重新构造投影。编码器复用不可变 DTO 子树，差分、长度比较和引用扫描不再遍历未变消息正文；仍有数组索引与上游领域投影成本，不能宣称总开销与历史长度完全无关。

原生会话在宿主通过 conversation-view 共享一个事件游标推进源，变化时才通知订阅者；关闭最后一个订阅停止后台读取。普通方法返回快照引用，相关版本更新随响应到达后再解析，避免 read/refresh/loadEarlier 同时携带完整返回值和补丁。节点事件经共享 SSE 到达宿主；没有订阅的自定义端口不启动后台轮询。历史由加载入口或明确定位按需读取，不自动遍历全部页面；完整快照和原生 gap 恢复仍保留。

项目 lookup 预热读取内存挂载目录，不再扫描持久项目目录。OCR 后端服务共享首次配置读取；readSettings、label、ready 不写默认值，显式打开配置才 prepareConfiguration，识别不恢复已删除提示词。空输入框订阅也不创建 OCR 服务。工具箱投影内容未变化时跳过写入和元数据事件。

静态 hash 资源使用私有 immutable 缓存，HTML 使用 no-cache 和 ETag 重新验证；文本静态资源按 Accept-Encoding 的质量权重选择 Brotli 或 gzip，同权重优先 Brotli，明确 q=0 的编码不使用；不同编码保留各自 ETag，响应设置 Vary: Accept-Encoding。压缩结果沿用按文件身份、大小、修改时间和编码区分的有界存储，最多 64 项 / 16 MiB。所有请求仍先通过证书认证。API 响应继续 no-store。

项目与全部项目切换通过 `SessionBrowserPort.readDirectory` 一次聚合目录节点、透明分组、项目归属和导航；按钮、搜索和侧栏复用该结果，不分别查询 `forFolder`。目录种子按 revision 单次消费，变化事件或读取期间发生变更会使种子失效；普通子目录保持按需读取，显式刷新重新核对来源。返回种子用行索引复用已传输的摘要，不复制聊天历史或附件正文。后端 `directory-view` 日志记录聚合阶段、数量、错误分类和耗时。

工作台的 `readRefresh` 按需组合可见导航、已装载会话的活动摘要和当前会话的分支与时间信息。初始工作台、聊天配置、会话技能和用户事件提示复用已有视图观察，页面在本地按主题分发。每个页面独立保存持久事件游标；补读可以在同一事件日志事务中携带通知角标计数，通知明细在打开面板后才读取。

首发准备可携带尚未保存的草稿正文。本地草稿在同一版本校验事务中写入正文并固定提交身份。Session 执行结果仍由提交回执确认，界面偏好继续使用单独的批量写入。

工作台已打开的项目草稿通过 `prepareDraftSession` 一次准备草稿并持有正式会话视图。激活时按观察游标返回已授权的可调用目标、当前分支独立调用、技能、指令队列和请求的任务恢复摘要。失效的部分由客户端重新读取，首次交接期间后台侧栏保留待刷新标记。会话提交可以在原命令中返回持久回执，未知结果继续使用原操作身份核对。

HTTP 文件系统事件在 application 适配层按能力对象共享 `onAny` 连接，文件浏览器、工具箱、笔记等消费者仍独立按类型筛选及释放，全部退出后才取消远程连接。共享范围不跨用户、命名空间或文件视图；登记失败允许后续兴趣重新登记，描述符更新保留现有兴趣，旧连接迟到通知被丢弃。HTTP 之外的编辑器事件及执行观察继续遵循原生命周期。

旧 ApplicationPort / ApplicationHost / 持久回执实现、专属测试及废弃设计已删除，不再保留第二套生产入口。

## C4 事件路径

```mermaid
C4Component
    title HTTP 视图更新：应用策略与有界传输
    Container_Boundary(browser, "浏览器") {
        Component(ui, "共同 UI", "AppShell / LLM UI", "交互、按需历史、渲染")
        Component(client, "HttpViewClient", "HTTP / SSE", "有界查询、版本安装、通知消费")
    }
    Container_Boundary(host, "Node 宿主") {
        Component(policy, "application/", "应用策略", "读写分类、资源观察、不可变消息投影")
        Component(rpc, "RpcPeer", "传输机制", "能力、快照引用、子树复用、版本补丁")
        Component(queue, "ViewNotifications", "有界机制", "单个刷新循环、事件顺序与背压")
        Component(view, "ConversationView", "应用视图", "共享游标、串行操作、变化通知")
    }
    System_Ext(native, "原生远程会话", "提供事件页、历史页与控制接口")
    Rel(ui, client, "读取、命令、订阅")
    Rel(client, rpc, "查询批次、独立命令", "HTTPS")
    Rel(rpc, policy, "调用注入的分类与投影")
    Rel(policy, view, "观察对应会话")
    Rel(view, native, "推进一个游标、按需历史")
    Rel(view, queue, "通过资源观察标记失效")
    Rel(queue, rpc, "合并后计算版本更新")
    Rel(queue, client, "补丁和有序通知", "SSE")
    Rel(client, ui, "安装快照后通知展示")
```

## 当前视图恢复

大通知的 `updates-read` 只补读已准备的不可变数据包。该只读请求遇到连接中断或响应正文传输失败时，保持原数据包 ID 和通知顺序，以 1/2/4/8/15 秒封顶退避重试；online/focus/手动重试可提前唤醒，视图关闭立即撤销等待。重试不会重新执行回调或业务写入，也不会因一次临时读失败就把整个视图标为更新损坏并取消无关的在途保存。事件通知队列仍保留原有数量和字节上限；数据包已过期、无权限、真实 EIO、非法 JSON 或补丁错误继续按原分类报告，不跳过丢失更新。`Prepared update read retry` 日志记录数据包操作 ID、请求关联、次数、退避及耗时，不包含数据包正文。

单个 JSON 请求失败不会主动中止仍可用的 SSE 事件流；查询仅在事件连接尚可用时进行一次短暂传输重试，事件连接已经中断时不再逐批重复重试。普通请求恢复时仍核对事件流状态。续传须收到有效帧且确认客户端已应用到服务端发送水位，响应头本身不能确认恢复。事件流自身失败仍沿用既有序号续传与退避，写命令的未知结果始终保留且不自动重放。回归通过真实 mTLS 连接注入目录查询丢失，确认只读重试成功、SSE 仅建立一次，并核对写入回执丢失后未重复执行。

旧视图过期后，订阅释放遇到同一个已报告的失效原因不再逐条重复输出传输错误；调用方仍收到原失效错误。Shell 恢复清理阶段的不可用能力按工作区聚合为一条 `workspace.cleanup` 告警，保留次数、操作 ID 和安全错误码，不误报为已成功释放远端资源。正常清理中的能力错误、真实 EIO 和目录读取失败继续作为错误处理，不因网络恢复而自动改为成功。

短暂断线复用已有编辑器和 SSE 视图；页面重新可见或 pageshow 时立即检查流活动，超过 30 秒无活动则替换旧流，健康连接不额外请求。服务重启、闲置视图或事件历史过期时，健康检查就绪后自动捕获所有标签的本地快照并重建应用视图，不刷新文档；只按当前 URL 打开一个资源，其他标签延迟恢复，不构造未打开的工作区。文件深链不以导航目录为前提，工作台以 initialNavigation=false 跳过根目录与组织预读；目录可见后再独立读取，隐藏目录和非活动会话停止观察与轮询。正常启动和恢复静默进行，失败局部重试。

手机页面的恢复目标由当前 URL 决定，工作区用 `data-workspace-opening` 保持正文呈现，不以编辑器 DOM 暂时为空退回列表。内嵌导航准备期间隐藏中间窗口栏；共享 HTML 的 `data-app-starting` 在首个有效导航完成或失败后释放，冷重载不先展示全局导航与历史窗口入口。该标记只控制首次显示，不参与后端会话状态或写命令恢复；SSE 重连保持既有正文、输入和阅读位置。回归见 [手机正文切换](../ui/app-shell/tests/mobile-workspace-view.test.ts)、[手机导航状态](../ui/app-shell/tests/mobile-shell-state.test.ts) 和 [初始资源恢复](../ui/app-shell/tests/bootstrap-project-routes.test.ts)。

桌面从深链接首次打开工作台时，正文可操作并有一次绘制机会后再读取可见侧栏；已装配的侧栏继续处理普通资源切换。原生会话的 HTTP bootstrap 先返回当前会话、输入草稿及观察基线，浏览器挂载正文后通过 `bootstrap-catalogs` 补载 Agent、Provider 和工具快照。用户在补载期间进入依赖这些配置的页面，导航会等待同一次读取。浏览器通过先前已认证的身份提示选择缓存，HTTP 宿主在打开视图前核对证书对应的身份，客户端收到匹配的身份后才接收快照。Cells 会话打开在同一次授权和项目版本下复用项目读取，支持 `historyWithoutUsage` 的节点将用量从第一页历史读取移出。首次恢复复用初次日志读取中的队列，后续刷新重新核对队列。新建原生会话草稿从项目绑定解析所选执行器，草稿配置负责读取执行器列表，提交时宿主核验当前授权与能力。草稿打开遇到网络中断时保留重试入口和分阶段诊断。

工作台切换已挂载的原生会话标签时复用正文和输入框，并在现有项目目录投影上更新选择。观察失效或达到过期时间时在正文显示后核对；目录变更仍经观察事件失效。历史中未挂载的标签先呈现已有标题和加载状态，再通过聚合视图读取目标。Cells 返回旧版自动生成的 UTC 时间戳标题且存在会话预览时，列表、正文和标签统一展示首条提示的第一行，原生名称保持原值。

文件编辑通过 app-shell 的 browser/file-recovery 保存浏览器本地恢复副本；backend 文件正文与条件写 revision 仍为真相。当前标签页小文本保存在 sessionStorage，大文本进入 IndexedDB，资源间隔离；重载只读取当前文件的副本，先核对原文摘要和权限，冲突保留副本而不覆盖后端。使用文件能力和刷新接口的编辑器跳过与最近确认版本相同的正文。上传回执未知时，通过同一文件能力读取当前正文并核对上次提交的内容，完全相同时接续使用读取返回的 revision。正文不同或读取失败时保留草稿，后续重试先核对原提交；用户也可从文件菜单刷新并比较。该核对读取完整正文，只在回执未知时发生。

2026-12-09 在 `b35096d9` 加本次修改的隔离 HTTPS 宿主验收。Chrome 156 桌面使用一份约 8 KB 的 Markdown 笔记，无后台业务执行。冷打开到正文可编辑为 1.16 秒、11 次逻辑 API、89 个 HTTP 请求；复用浏览器上下文刷新为 0.96 秒、17 次逻辑 API、95 个 HTTP 请求，HTTP 总数包含静态资源。模拟写入成功后丢失回执，编辑到本地草稿清除耗时约 168 毫秒，文件请求为一次上传和一次读取。再次保存未产生文件请求，刷新后可读取刚保存的正文。

HTTP 自动恢复保留聊天正文草稿、附件、连接选择、光标与标签滚动位置，以及 Provider/Connection 和模型用途默认表单的内存草稿；不重发消息、工具或结果未知的写入，不能恢复的编辑器、在途提交和弹窗明确阻止自动重建。设置密钥只在内存中交接，不写入 sessionStorage/IndexedDB 或日志。工具箱恢复时打开资源须等待编辑器装配完成；快照在编辑器前后到达均可恢复，未完成装配报告 RECOVERY_RESTORE_INCOMPLETE，恢复异常保留原错误分类。单连接表单的服务通知不替换已挂载草稿。重建失败保留快照供重试，文件原文摘要已变化时显示可复制的冲突副本，不覆盖后端。服务端审计 view.expired 用 requestId 关联 VIEW_NOT_FOUND、VIEW_NOT_INITIALIZED、VIEW_STREAM_INVALIDATED、VIEW_PROTOCOL_MISMATCH、VIEW_HISTORY_EXPIRED；浏览器 http.view.recovery 记录 operationId、阶段、结果和耗时。

## npm 分发

HTTP 工作台以 `nestos@0.1.0` 发布，使用 `npm install -g nestos@0.1.0` 安装，
`nestos init-certs --cert-host <实际 IP/DNS>` 初始化身份，配置多用户目录和认证模式。首次运行 `nestos httpd --auth-setup init` 登记空目录，导入 CA 和浏览器个人证书后运行 `nestos httpd`。
支持聊天/分支、Agent/Flow、Markdown/嵌入式 AI、附件、项目文件、工具箱和共享工作台；模型与远程项目仍需相应配置。
完整启动参数、功能与升级说明见 [npm README](../apps/http-app/npm/README.md)。

打包入口 `pnpm nestos:pack` 复用本地库快照与隔离 HTTP 构建，不激活运行版本；
服务端编译记录外部运行依赖，npm 包冻结为公开注册表版本，由目标系统安装原生模块。
只打包 bin/server/dist、构建身份、README 和许可证；私有工作区依赖打入服务端，用户数据与证书不进包。
`pnpm nestos:publish` 按已准备 tarball 的 SHA-256 核对后发布。npm 进程以前台日志运行，
默认审计仍在用户配置目录的 `logs/http/`，仓库 `pnpm httpd` 的系统日志路径不变。

首次交互终端启动（stdin 为 TTY，允许 stdout 经启动脚本转发到日志）缺少证书目录时，询问是否初始化，默认否，并收集访问 IP/DNS。
用户确认后复用 createCertificates，完成后显示 CA/浏览器个人证书导入位置并继续启动；不记录密钥、密码或证书正文。
已有证书目录不覆盖；非交互启动缺少目录时直接报出 --init-certs 命令，不等待输入。
初始化前解析真实父目录，检查证书目的地不在数据根或静态网页根中，包含符号链接父路径。


编辑临时副本可由 `http.editorSwap: true` 显式开启，默认关闭；`http.swapDir` 默认 `~/swap`，支持 `~/`。
仅 httpd 开启时提供查看菜单、修改后防抖写入小文件副本；每个编辑器正常关闭时删除自己的 swap。
达到或超过 512 KiB 的文件不写 swap；httpd 启动时和每小时清理最后更新超过 48 小时的文件。
历史配置、证书及数据的兼容读取规则见仓库 `doc/nestos-rename.md`；已有私有文件不会因为产品改名重新生成。

### 确认后停止与重启验收（2026-10-29）

真实 release `20261029T093448-908678c7-dirty` 上构造确认输入及 120 个顺序 transform 节点。17:47:28（UTC+8）确认已持久接纳，后续完成数为 0；SIGTERM 停止后，于 17:47:34 启动同一 release，17:47:37 就绪，17:49:10 原根成功结束。全部 120 步各只有一条任务记录，原输入回执保持 resolved，未手动调用 RunResume 或新建重跑。验收后 httpd 保持运行。完整身份与阶段记录见 [真实停启证据](design/fixtures/httpd-confirm-restart-20261029.json)。这证明本次正常停机恢复，不将其扩展为所有 SIGKILL、断电或外部副作用未知结果均可自动重试的承诺。

补做 `SIGKILL`（与 `fuser -k 2000/tcp` 默认信号一致）后，旧 release 暴露一次性恢复的缺口：确认已保存，但重启观察 50 秒仍停在 0/30。恢复逻辑现对尚未取得的 Session 写租约与 Flow 调度租约保留有界退避重试，不抢占有效租约，退出时清理定时器。修复部署为 `20261029T095550-908678c7-dirty`。同版本重新构造 30 步测试，17:58:30 确认后立即强杀，17:58:32 服务就绪，约 61 秒后旧 Session 写租约到期，自动继续，18:00:01 原根成功结束。30 步各仅一个任务记录、原确认保持 resolved，未手工调用恢复；此前失败的旧任务也已在新宿主自动完成。机器记录保留正常停机、强杀失败及修复后强杀通过三轮结果，不覆盖旧失败证据。

## 设置中的服务器 Terminal

HTTP 的 `admin` 账号在「设置 → Terminal」有「Bash」「tmux」「远程 SSH」三个入口。其他账号的 Terminal 只开放 SSH Shell，连接目标由宿主绑定到各自分配的 VMM。HTTP 仅向 admin 提供远程 tmux 的会话查询与附着能力。宿主在创建认证视图时检查账号，宿主 Bash 和本机 tmux 能力只授予 `admin`。两项本机能力都在 NestOS **服务器**上以 httpd 系统账号运行，拥有该账号可用的文件和进程权限。Bash 初始目录为该账号的 home。再次打开 Terminal 时恢复上次选择的模式，Bash 自动启动，tmux 自动附着到上次成功连接的会话。Web/桌面独立宿主显示终端不可用原因。

终端通过既有 mTLS 应用 RPC 传输输入与输出，采用 node-pty 和 xterm。每个浏览器视图最多有两个本机终端和三个 SSH 终端，输出缓冲有界，超过缓冲时提示截断。切换入口保留连接，隐藏后暂停输出和窗口读取。关闭终端、关闭设置页或释放认证视图会结束 Bash，重开创建新进程。连接失败和重新连接时均不自动重发输入。

本机和 SSH 终端各保留最近 256 Ki 个 UTF-16 码元，按 32 Ki 码元分页。可见终端复用应用视图的 SSE，空闲后的首次回显立即安排通知，持续输出按约 16 毫秒合并。tmux 连续快速通知 8 次后按约 64 毫秒合并，减少重绘期间占用的事件帧，间隔达到 100 毫秒后恢复。游标连续且不超过 8192 个码元的输出可随通知直接显示，缺口、大块输出和退出状态通过 RPC 补读。tmux 每个终端的随帧输出额度为 64 KiB，每秒补充 32 KiB，按 JSON 转义后的 UTF-8 字节数计费。持续超额时约每 128 毫秒合并发送一次游标，客户端复用已有补读流程，可协商 gzip。这样能减小 SSE 发送积压，但高延迟网络下会多等一次补读。首次超额及持续超额时最多每 15 秒记录一次 `terminal.output.notify` 和 `TERMINAL_OUTPUT_CURSOR_ONLY`。补读期间暂存最多 32 Ki 码元的连续通知，按游标去重后只追加尚未显示的部分，有缺口时继续补读。终端隐藏时取消输出订阅并暂停读取。初始或恢复显示时先登记通知，再读取游标基线。普通终端每次读取一页，tmux 一次补齐游标后的保留输出（最多 256 Ki 码元），避免全屏应用连续滚动时等待多轮网络往返。服务端通过 hasMore 标记是否需要继续读取，旧版本按页长判断。通知遗漏时由十秒兜底补读。旧宿主沿用 150 毫秒轮询。浏览器请求短时中断时，保留原终端并按同一游标有限退避补读。tmux 窗口列表短时读取失败时保留已有标签，由下一轮刷新补读。浏览器的 `terminal.open`、`terminal.output.first` 和 `terminal.output.recovery` 可区分加载、首段输出与读连接恢复的耗时。

服务器须提供 `/bin/bash` 及可加载的 node-pty 原生模块。启动失败会在页面提示具体检查项；`server-terminal` 日志记录操作 ID、阶段、结果、退出码和耗时，不记录命令、输出或环境值。

终端的窗口 ID 为 `terminal`。点击四格图标展开或收起按键栏。手机上展开后，顶部标题栏让出空间，系统键盘按钮固定在左侧，四格和「⋯」固定在右侧。连接状态由「⋯」上的圆点提示，打开菜单即可返回、切换终端类型、会话或 tmux 窗口。收起按键栏或切换到宽屏后恢复顶部控件。窗口列表、搜索输出、重连、最大化或恢复以及固定窗口都在「⋯」。未连接时菜单中的重连图标为红色。「ⓘ 连接状态」显示连接状态、完整错误和输出截断提示。重连会释放旧终端连接，再连接同一目标。

点击终端画面即可直接输入。首个按键直接发送，等待写入回执时合并后续按键，按原顺序分块发送。浏览器省略 keypress 时，终端从已提交的文本输入事件补收符号。独立输入框随换行增高，到达高度上限后在框内滚动。HTTP 视图在事件流断开且无请求或回调处理后保留 5 分钟，回收时记录闲置时长和可与过期事件关联的脱敏视图标识。可见的 tmux 终端在视图过期时原地尝试接回同一会话。无法恢复时标题栏标红，点击会话名或菜单里的「重新连接终端」可重试。输入框草稿会保留，未确认送达的按键不会自动重发。普通 Bash 或 SSH shell 可能需要启动新的进程。

手机按键栏中间是一条连续的横向滚动区，可自由滑动，不分页。按键依次为 Esc、← ↑ ↓ →、回车、开始复制、粘贴、Tab、Ctrl、Alt、删除、到底部、^C 和常用符号 `/ - | ~ _ : =`。输入栏有焦点时，符号键只编辑草稿。长方形键盘图标切换系统输入焦点，触屏上点方向键等终端按键不会自动叫出系统键盘。「到底部」将终端滚到最新输出，tmux 同时退出历史浏览。重叠纸页图标打开只读复制视图。Bash 读取浏览器终端缓冲区，tmux 读取当前活动窗格的屏幕及最多 3000 行近期历史，宽窗格可能因字节上限保留更少。复制视图尽量定位到 tmux 正在浏览的行，视图内的「到底部」只滚动复制文本。长按并调整选区后，可用「复制选中」或系统复制菜单。Ctrl 和 Alt 作用于下一次按键，也可再次点击取消，`^C` 发送 Ctrl+C 中断。

可直接在终端画布输入。中文输入法直接提交全角标点时，画布接收已确认的标点，拼音组词和粘贴仍由 xterm 处理。首次展开输入栏时才加载独立听写组件，终端连接无需加载聊天界面和 Markdown 编辑器。听写加载失败时仍可键入和发送，收起再展开输入栏可重试。底部输入栏默认收起，从「⋯ → 输入栏」打开后可用 Enter 或「发送」提交，用 Shift+Enter 换行。输入框为空时，提交只发送回车。输入栏随内容展开，到达高度上限后在内部滚动。多行输入要求当前程序支持括号粘贴。启用括号粘贴时，「发送」先写入整段文本，再单独发送回车。「历史」按钮或在输入框按 Ctrl+R 可查找最近 30 条，选择只回填，发送仍须确认。点输入栏里的麦克风可使用浏览器语音听写。识别结果追加到输入框，仍可编辑并手动发送。关闭输入栏或切离终端会停止听写。带勾的归档图标表示记入历史，点击可切换。空回车和 xterm 的直接按键不写入 NestOS 输入历史。输入历史按账号和终端类型或 SSH 连接保存，本机 Bash 的历史列表也包含 Bash 自己保存的命令。

Bash 和本机 tmux 共用当前账号的「⋯ → 常用命令」列表。点「编辑」在弹窗中添加、修改或删除命令。点命令名称会向当前连接发送命令并提交回车；多行命令要求当前程序支持括号粘贴。

单用户的命令和历史位于认证目录下的 `terminal`，多用户位于各自 `.nestos/private/terminal`。目录为 0700，文件为 0600，应用文件浏览器无权读取。Bash 自身的历史规则仍然有效。

历史来自此终端启动的 Bash 自身记录：完成一条命令返回提示符时追加，多终端使用文件锁串行同步，服务重启后继续读取。Bash 多行复合命令作为一条历史项保存；反斜杠续行按 Bash 的规范化结果保存，内容中独占一行的 `#` 加数字与历史时间戳的格式相同，可能无法准确区分。以空格开头的命令依 Bash `ignorespace` 规则忽略。交互程序中输入的密码和原始按键不作为命令采集，但写在命令行本身的秘密仍可能被 Bash 保存。更改 shell 的历史配置、启动其他 shell、运行后直接断电或被强制终止且尚未刷新时，命令可能无法捕获。历史查询最多扫描文件末尾 64 MiB；若该范围不足以确定最近 30 条，会提示存储错误，展示 30 条不代表只扫描 30 条。服务器还须提供 `/usr/bin/flock` 和 `/usr/bin/tail`。

### 本机 tmux

在「tmux」选择服务账号默认 socket 中已有的会话。服务账号需要在 PATH 中能调用 tmux。「连接」附着选中的会话。窗口标签随实际 tmux 窗口更新，空间不足时改用下拉列表。触屏上在实时终端画布左滑切到下一个窗口，右滑切回上一个窗口。向上滚动、在触屏上向较早输出滑动，或点「⋯ → 窗格历史」可浏览活动窗格的历史，点「返回实时输出」退出。历史浏览无需开启 tmux 鼠标模式。在实时终端画布上，单指纵向滑动按行高换算，再以两倍行数滚动。窗口列表同时提供活动窗格的备用屏与鼠标跟踪状态。窗格和浏览器都已启用滚轮跟踪且窗格处于备用屏时，首滑跳过历史查询。切窗、隐藏、键盘输入或提交命令后重新确认。终端自动回复的设备、颜色与焦点信息不触发重新确认。活动窗格处于备用屏时直接显示正在运行的程序，纵向滑动通过终端鼠标协议传给程序。

**手机全屏程序滚动**  从正文区起滑。滚轮在整个手势中使用起点位置，手指滑到输入区也不会切换滚动目标。xterm 重绘并替换手指按住的文字节点时，继续跟踪原节点直到手势结束。程序启用鼠标跟踪时，快速长滑一次发送约 4/5 屏行数的滚轮步，最多 64 步。触发条件是 350 毫秒内移动至少 160 像素且达到画布高度的 1/4，移动超过 80 毫秒后平均速度仍达到每毫秒 0.65 像素。长滑一旦发出，同向继续移动和松手都不会追加步数。短滑在松手或停顿 80 毫秒时发送已合并的位移，慢拖、反向微调以及开启减少动态效果时按移动直接发送，每次最多 8 步。上一批输入等待回执时，新手势或反向拖动会替换队尾尚未发送的触摸滚轮，最多保留一批。键盘、粘贴和其他输入保持原有顺序。实际滚动行数由程序决定。程序启用鼠标滚动时可以直接浏览会话，也可以使用程序自带的历史快捷键。关闭或断线分离客户端，点击「重新连接」接回原会话。

本机和 SSH tmux 进入历史时先读取最多 600 行回滚及当前画面。距顶部两屏以内会自动读取上一页，画布不显示加载提示。也可以在「⋯」菜单选择「加载更早」。手机从实时画面滑入历史时，首个手势按显示帧合并位移。300 毫秒内滑过至少 64 像素和画面高度的 15%，平均速度达到每毫秒 0.65 像素，且最后一次移动后 90 毫秒内松手时，沿原方向继续滑动至少约八成屏，遇到边界或再次触摸即停止。慢拖后停住再松手不会加速。系统开启减少动态效果时跳过历史惯性。首次读取失败后，下次向较早输出滑动会重新请求，失败的手势不会重放。后续手势由浏览器原生滚动，补入旧页时保留当前阅读位置。新输出持续进入实时终端，在「⋯」菜单选择「跳到最新」可主动读取最新页。可浏览的范围取决于 tmux 的 `history-limit` 与浏览器约 400 万字符的缓存上限。每次读取旧页最多扫描 1208 行，并核对相邻页的重叠内容。窗格布局改变或原有历史已被大量覆盖时，可点「跳到最新」重新建立分页基线。切换窗口、隐藏终端或返回实时输出会丢弃快照。旧宿主继续使用原有快照或 tmux 复制模式。

**手机滚动诊断**  浏览器在最后一次手势活动或滚轮输入回执后空闲 800 毫秒汇总 `terminal.scroll`。按以下顺序排查。

| 阶段 | 观测指标 |
| --- | --- |
| 触摸 | `starts` 为单指起点数，`pointerMoves` 为明显纵向指针移动数，`moves` 为实际处理的触摸移动数，`detached` 为从脱离画布的节点接回的移动数。两类事件采样频率可能不同。`vertical`、`bottom`、`cancelled` 分别记录纵向手势、从底部两成区域开始的纵向手势和系统取消次数。`eventMs` 为最大事件延迟。 |
| 转换 | `local` 统计交给历史路径的移动，`historyMs` 为最长历史读取耗时。`untracked` 为未启用鼠标跟踪时的转发次数，`forwarded` 为尝试合成的鼠标滚轮步数，`gestures` 和 `steps` 只统计 xterm 实际产生滚轮输入的手势和步数。 |
| 发送 | `dropped` 是合并时舍弃的步数。`batches`、`maxBatch`、`received` 分别为发送批数、单批最大步数和收到回执的批数。`pending` 统计汇总时仍未结束的排队、发送和历史请求。`queueMs` 和 `rpcMs` 记录最长排队和请求耗时，尚未完成时记录已等待时间。 |
| 显示 | `outputs`、`truncated`、`frames` 分别为观测到的输出、补读截断和 xterm 绘制次数。`frameMs` 是发送到下一次绘制的最长间隔，无绘制时为 0。绘制可能来自其他输出，不能据此判断某条指令已回显。 |

明显纵向移动未被识别、滚轮未生成输入、补读截断、发送失败、任一观测耗时达到 300 毫秒，或至少 3 次手势中丢弃了至少 8 步且占总步数一半以上时，通过现有诊断端口上报。每个终端连接 15 秒内最多上报一次。运行日志中可用 `terminal.scroll` 和浏览器记录的 `operationId` 关联阶段与错误码。日志仅含标识、计数和耗时等元数据，不含触摸坐标或终端输入输出内容。正常滚动不增加网络请求。

### 远程 SSH 与 tmux

在「远程 SSH」新建连接，填写名称、主机、端口和 SSH 用户名，并导入一个不带口令的 OpenSSH 私钥文件，或选择本账号已保存的私钥引用。管理员的连接可指定已有的远程 tmux 会话名称。私钥只在导入时提交，配置列表和返回值只显示引用。多用户的连接、主机信任和私钥存放在各自 `.nestos/private/ssh-terminal`，单用户存放在认证目录的 `ssh-terminal`。目录为 0700，文件为 0600，应用文件浏览器无权读取。最后一条引用被删除或移走时，对应私钥或主机信任不再可用。

首次连接时，点击「查看主机指纹」，通过独立渠道与远端管理员核对 SHA-256 指纹，然后确认。信任范围是当前 NestOS 账号和主机/端口。每次连接先校验主机密钥，再尝试私钥认证。密钥发生变化时连接会停止，核对后才能显式替换信任。

「打开 SSH Shell」启动远端交互 Shell。尚无连接时页面展开配置并提示保存。管理员的「接入远程 tmux」可直接使用预选会话或从「刷新会话」列表选择。远端需要在 PATH 中提供 tmux。网页用同一条 SSH 连接读取和切换 tmux 窗口。关闭终端、释放浏览器视图或 SSH 断线时，服务只关闭 SSH 连接。按「重新连接」会重新验证身份并接回原 tmux 会话，普通 SSH Shell 则启动新的 Shell。tmux 会话是否在所有客户端分离后继续运行由该会话的 `destroy-unattached` 设置决定。

`remote-terminal` 日志记录关联 ID、阶段、结果、错误分类及耗时。SSH 私钥、终端内容和远端命令输出不写入日志。

## 邮件列表加载与诊断

NestOS 邮件页使用 vfs-ui 的 Sidebar、FilterPanel 和分页控件。搜索框与「搜索条件」同一行，条件面板包含发件人、收件人、主题和搜索范围。发件人下拉框从当前授权的完整索引列出超过 20 个邮件组的发件人，同一发件人、收件人集合和规范化主题只计一次，邮件页随原有列表响应取得候选项。三个字段均支持手动输入，并在主题分组和分页前与搜索词及来源条件同时生效。打开匹配项仍能阅读完整主题。上一页和下一页均通过既有邮件查询获取当前页。

每封可更新的 Reddit 邮件可从卡片提交「下次采集时更新」。`POST /api/v1/bus/mail/message-refresh` 按当前授权验证邮件版本，并把覆盖请求与操作回执写入用户的 `/var/lib/mail/state.seq`。同一归档路径只有一条待处理记录。采集端只列出授权目录内的请求，发布前在邮件路径锁内重验操作 ID 与源版本，按内容指纹核对不确定的写入结果。成功发布清除对应请求，删除归档同步清除待更新项。正文页只为当前这一批可更新邮件批量读取队列状态。

邮件页通过 `ApplicationBackend.mailView()` 取得授权的 MailClient，`queryMail` 每页返回 20 个主题的摘要、来源计数和分页信息。搜索先在后端完整索引上匹配，再合并主题、排序及分页，支持邮件头和正文范围；翻页不逐封请求 IFSDriver.readContent。点击主题才调用 readThread，正文每批最多 20 封并受字节预算限制。列表切换不预加载 MDXEditor。

`@nestos/mail` 在用户 `/var/lib/mail/archive.seq` 持久化派生索引，首次访问建立，重启后复用版本戳，只重读变化邮件；正文搜索副本不传浏览器。运行日志 mail.index 区分 index.load、index.scan、index.persist 和 reconcile，记录操作 ID、读取数、字节、结果和耗时；mail.query、mail.thread、mail.refresh 记录查询/正文/刷新阶段及具体安全错误码，不记录搜索词、邮箱、路径或正文。HTTP 审计通过 MailClient.queryMail/readThread/refreshMail 与 requestId 关联请求耗时。实际首屏性能须以新 release 的运行版本与日志验收。

### 停止点审查

2026-11-05 真实 release 在扫描器 `discovery` 阶段收到停止请求，扫描器 22ms 内到达安全点，整个进程 506ms 安全退出（未强杀）；启动过程中停止则等待已接纳初始化，8935ms 后完成退出并释放锁。另一次重启遇到已接纳提取批次，默认等待 15 秒返回 `HTTPD_SAFE_STOP_PENDING`，保留旧宿主；扫描器约 33 秒提交当前批次后安全退出，未启动第二个宿主。原扫描 run 的跨宿主续办、已提交提取批次不重复由 Memory/IndexedDB 回归覆盖；本次未在真实用户数据上新建提取任务。见[停止验收记录](design/fixtures/httpd-safepoint-stop-20261105.json)。

退出标志是当前宿主的内存控制，不把用户已保存的暂停设置改写为“已停止”。业务安全点、游标、操作 ID 与回执仍由所属模块的 seq 记录持久化；重启新建宿主控制器，按原持久阶段恢复。

| 工作单元 | 最小检查边界 | 停止后保留 |
|---|---|---|
| Kanban 扫描与操作队列 | 每个看板、事项、验收操作前 | 冻结命令与原执行身份；未开始的后续项留待恢复 |
| 扫描器准备阶段 | 每个准备阶段、计划与来源条目之间 | 已确认的来源版本和计划修订 |
| 来源发现 | 每个项目、目录、文件条目、会话摘要和远程会话页；停止时跳过未完成发现的缺失判定 | 原来源身份；中断发现不把未遍历项标为删除 |
| 知识清理 | 每批 100 条及每个清理任务之间 | 原清理操作及已提交游标 |
| 提取分析 | 准备、提交、能力取得和持久输出读取后；已接纳外部请求按原协议处理 | 同一个 Job/Session/Task、原预算与偏移；结果读原 Task；终态清理可延后 |
| Kernel | 当前 reducer/effect 提交边界 | 原 Session/Task、控制 epoch 和持久执行状态 |
| Session 恢复 | 后台每个 Session；租约最终在 Kernel 排空后释放 | 原执行身份，禁止旧宿主失权后继续写 |
| 启动中宿主 | 已接受的初始化步骤后；剩余用户初始化和 listen 可跳过 | 已完成的初始化事务；从持锁前就处理退出信号 |

目录发现的停止判断属于应用业务层；连续处理每 128 条交还事件循环，使退出信号可被处理。Session 仓储只提供通用 `walkSummaries` 回调遍历（返回 false 停止后续批读取），不读取宿主或扫描器状态。只读发现中断后丢弃不完整结果，重启重新发现；已提交来源、扫描 run 和提取偏移保留原记录。

提取检查点和结果续办详见[扫描器安全停止](design/digital-twin-scanners.md#提取批次的安全停止与续办)。

长耗时外部请求需要按其能力处理。已经持久接纳且支持核对/续办的执行保留原身份；不具备安全取消或结果查询能力的外部调用，不能仅因停止标志改变就丢弃结果并重试。此时保留进程和锁，日志显示当前等待阶段，普通 stop 不虚报成功或自动强杀。小安全点不等于可在任意网络字节之间中止具有副作用的操作。

构建捕获显式排除所有 `node_modules` 路径，包括 Git 的目录忽略规则未覆盖的软链接文件；安装前同时检查捕获根及工作区包的依赖目录，遇到目录软链接以 `HTTP_BUILD_DEPENDENCY_ROOT_LINK` 停止。缓存命中也执行该检查，隔离安装强制 `CI=true`，避免无 TTY 时等待交互或沿共享链接改写开发依赖。

### 持久启动器与服务替换

日常编译部署在仓库根目录执行：

```bash
./httpd.sh                 # 增量准备库、构建、切换运行版本并核对健康状态
./httpd.sh --no-cache      # 显式禁用 HTTP 构建缓存
```

脚本自动定位仓库，复用已登记服务的配置、端口和证书。首次部署使用当前配置。终端逐阶段显示 `preflight / build / start|switch / health`、操作 ID 和版本。构建完成后才启动候选 release，健康检查通过后更新选用版本。已有服务的切换只允许回退到支持同一认证协议的版本。构建期间发生并发启动、版本切换或服务身份变化时，部署拒绝覆盖。失败日志保留具体阶段和错误码。

`pnpm httpd` 常驻启动器管理 release 子进程。`pnpm httpd:status` 返回服务 ID、当前版本和切换回执；`pnpm httpd:switch <release-id> --operation-id <id> --expected-current <version>` 请求版本切换。`httpd:restart` 选取构建后的 release，不重新构建。旧宿主在安全点退出后才启动候选版本。健康检查失败时，只有原版本仍通过产物校验且支持同一认证协议才能自动回退。

构建、激活、启动和恢复都会检查 `release.json` 中的 `httpAuthProtocol` 和已校验 SHA-256 的 `server/main.js` 入口标记。当前协议为 `nestos-http-explicit-auth-v1`，入口同时检查 node-host 提供的协议。旧产物缺少该能力时拒绝执行，错误码为 `HTTPD_AUTH_PROTOCOL_REQUIRED`。自动回退遇到该错误会停止服务，记录 `HTTPD_ROLLBACK_AUTH_PROTOCOL_REQUIRED` 回执。请先核对配置和离线登记，再构建并冷启动兼容版本。不要手动改写旧清单或直接执行旧服务入口。

在使用 systemd 的 Linux 宿主上，生产 httpd 启动、部署启动和重启会检查 firecracker-server.service，仅对已启用且未运行或失败的服务异步请求启动。工作负载沿用各自的 systemd 自启配置。Firecracker 故障会记录阶段、错误码和耗时，管理页面仍可访问。管理员可在「设置 → Cells 管理」确认启动 VMM 服务，并刷新查看各节点状态。该操作也会触发宿主上其他已设置自启的工作负载。刷新只读取状态。显式重启还会先检查本地 nestos-cells-local.service 并等待就绪。

控制状态位于 `$XDG_CONFIG_HOME/nestos/httpd-launchers/<项目路径摘要>/release.json`（默认 `~/.config`），可用 `NESTOS_HTTPD_CONTROL_DIR` 覆盖；文件权限 0600，独立于 worktree 和 release。状态保存服务 ID、目标版本、进程身份和幂等回执；启动器重启接管已登记的候选进程，继续核对。显式 stop 持久化停止意图，不会被守护循环复活；未到安全点时最多等待 15 秒，然后按登记身份强制退出并确认死亡；启动器不再无限等待。

自动启动尝试连续三次未能稳定运行时，启动器记录停止意图并返回 `HTTPD_RESTART_LIMIT`。先查运行日志中的启动错误，修复后再次执行 `pnpm httpd` 或 `pnpm httpd:restart`，会重置已停止服务的重试计数并启动当前选择的 release，无需删除控制状态。启动器崩溃后接管仍处于运行或版本切换中的服务时保留重试计数；每个新子进程重新计量健康持续时间，避免旧进程的健康时间掩盖连续失败。

健康配置在 `nestos.json` 的 `http.launcher.health`：可选 `url`、`ca`、`cert`、`key`、`timeoutMs`；默认使用本机 `/api/health` 和 http.certDir 下的客户端证书，验证实际 version 与目标一致。`/api/health` 另返回稳定 serviceId 供显式项目目标配置使用，它不是授权凭据。

原生 Harness 的等待输出也通过 Kernel `waitForObservation` 让出本地执行权。安全退出只中止观察等待，保留原 Effect 租约和原生 turn journal；重启核对同一 turn，不取消远程任务、不新建 turn。`WORKER_OBSERVATION_DRAINED` 在宿主与能力适配器之间保留原始身份，不映射成业务失败或 unknown 结果。

### 启动后的制品清理

release 启动器在子进程通过版本健康检查后，以及重启或切换成功后，回收较旧的 HTTP 版本和本检出中无引用的本地库快照。切换失败时先按原流程回滚。清理保留运行版、`current.json` 指定版、更晚的构建和带 `.pending-acceptance/<版本>` 标记的候选。使用 `--no-activate` 构建会写入该标记，候选在主检出成功运行后解除保护。共享目录有其他启动器使用时暂停回收其中的 HTTP 版本。

库快照保留范围包括开发激活指针、HTTP prepared 指针、当前环境显式选择及保留版本清单中的 `librarySnapshot`。清理在构建与库操作锁内将过期目录改名，随后释放锁并删除。启动日志中的 `launcher.cleanup` 记录结果、耗时和错误分类。遇到构建占锁时本轮跳过，下一次成功启动或切换时再清理。Cells 制品与 HTTP 构建缓存单独管理。
