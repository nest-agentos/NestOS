# CodeMCP 部署

NestOS 的独立 Linux 只读 MCP 服务。浏览器中的项目和账号凭据由 NestOS 设置管理。Rust 服务运行在 `cell-cmcp`，用 TLS 1.3 和已登记的 NestOS 客户端证书保护 vsock。部署方案与后续范围见 [设计](nestos-codemcp.md) 和 [实施任务](nestos-codemcp-tasks.md)。

## 更新已安装的宿主扩展

在 NestOS 仓库根目录运行 `pnpm codemcp:build`，生成 `mcp/codemcp/nestos/dist/codemcp.extension.json` 并输出 SHA-256。运行 `pnpm codemcp:deploy` 会先构建，随后使用 `nestos.json` 中的 `http.certDir` 管理员证书连接本机 2000 端口，操作 `http.authDir/release/host-extensions` 中已启用的受管扩展。需要 Linux、Python 3.11+、Cargo 和 pnpm。

仅在可信工作区执行部署。该命令会更新扩展包的审批摘要，能力声明变化时停止。相同摘要仅验证服务。更新时短暂停用扩展，在扩展根目录的 `upgrade-codemcp-*` 私有目录备份旧包、审批、配置、数据库和操作 ID，导入后启用并验证服务。失败时尝试恢复旧包和审批，保留数据库现场。日志中的 `BUNDLE_ARTIFACT_CHANGED` 表示包内 Rust 制品已变化，命令不会替换宿主 broker 或虚拟机中独立安装的二进制。涉及协议变化时需协调更新两端。

## 构建与安装

使用 `cargo build --locked --release` 生成二进制。为宿主和 Linux guest 分别构建所需架构，也可使用对应的 musl target。宿主与 guest 都安装 `/usr/local/bin/codemcp`。首次部署使用单独的 `cell-cmcp` profile，绑定只读项目卷或专用 virtio-fs 树，保持网卡和发布端口关闭。准备 profile、卷与 guest 的方式沿用 [Firecracker 隔离服务](../../tools/fc-server/README.md)。

宿主创建专用 `nestos-codemcp` 系统组，只让 NestOS httpd 服务账号加入。安装 [broker socket](https://github.com/nest-agentos/codemcp/blob/main/deploy/codemcp-broker.socket) 与 [broker service](https://github.com/nest-agentos/codemcp/blob/main/deploy/codemcp-broker.service)，核对服务单元中 Firecracker jail 路径与安装目录相符。启用 socket 供本机 httpd 连接。代理固定目标 `cell-cmcp`、端口 `5040`，客户连接只提供 TLS 字节流。Firecracker 管理凭据由部署侧持有。

guest 创建无登录 `codemcp` 服务账号。以该账号可读、项目内用户不可读的权限安装配置和 TLS 私钥，启用 [guest 单元](https://github.com/nest-agentos/codemcp/blob/main/deploy/codemcp.service)。静态项目挂载置于 `/srv/codemcp/projects` 下，目录来源之间保持独立。配置源的设备号和 inode 按 guest 实际挂载读取，例如 `stat -c '%d %i' /srv/codemcp/projects/alpha`。目录换卷后由管理员核对绑定身份再发布配置。

```json
{
  "port": 5040,
  "cert": "/etc/codemcp/guest.pem",
  "key": "/etc/codemcp/guest.key",
  "client_ca": "/etc/codemcp/client-ca.pem",
  "clients": ["<NestOS 客户端证书 DER 的 SHA-256 小写十六进制>"],
  "sources": {
    "alpha-source": {"root": "/srv/codemcp/projects/alpha", "device": 123, "inode": 456},
    "beta-source": {"root": "/srv/codemcp/projects/beta", "device": 123, "inode": 789}
  }
}
```

## NestOS 配置

在 NestOS 根目录执行 `git submodule update --init mcp/codemcp` 后进入 [CodeMCP 子模块](../../mcp/codemcp/README.md)。在该目录运行 `pnpm --dir nestos install --frozen-lockfile` 和 `pnpm --dir nestos build /path/to/codemcp`，获取 `nestos/dist/codemcp.extension.json` 和 SHA-256。按[宿主扩展运维步骤](host-extensions.md#导入与移除)安装清理计划、审批包。把配置和专用证书放入 `authDir/host-extensions/prepared/codemcp`，目录模式为 0700，私钥及 `host.json` 为 0600。配置中的密钥路径指向导入后的 `authDir/host-extensions/installed/codemcp/state`。普通管理页面继续使用 NestOS 主 HTTPS 入口。
```json
{
  "host": "127.0.0.1",
  "port": 2443,
  "authority": "localhost:2443",
  "socket": "/run/nestos-codemcp/gateway.sock",
  "guestName": "codemcp.cell.internal",
  "guestCA": "/etc/nestos/codemcp-guest-ca.pem",
  "clientCert": "/etc/nestos/codemcp-client.pem",
  "clientKey": "/absolute/private/authDir/host-extensions/installed/codemcp/state/codemcp-client.key",
  "publicCert": "/etc/nestos/codemcp-public.pem",
  "publicKey": "/absolute/private/authDir/host-extensions/installed/codemcp/state/codemcp-public.key",
  "manageVmm": false,
  "sources": ["alpha-source", "beta-source"]
}
```

`guestName` 对应 guest TLS 证书的 DNS SAN。部署专用 CA 并在 guest 配置中固定 NestOS 客户端证书指纹。轮换时先登记旧、新两个指纹，重新启动 guest 服务并更新 NestOS 证书，验证新连接后移除旧指纹。

默认以实际 TLS 对端地址审计。有反代的部署在私有 `host.json` 中添加 `trustedProxy`，然后在扩展页停用并重新启用 CodeMCP。以下值由部署替换为实际的私有 CA 路径、代理地址和证书指纹。

```json
{
  "trustedProxy": {
    "ca": "/absolute/private/authDir/host-extensions/installed/codemcp/state/proxy-client-ca.pem",
    "peers": [
      {
        "address": "192.0.2.10",
        "fingerprints": ["1111111111111111111111111111111111111111111111111111111111111111"]
      }
    ]
  }
}
```

CA 文件保存在扩展私有状态目录，模式为 0600。登记每跳的精确 IPv4 或 IPv6，以无冒号的 64 位十六进制填写客户端证书 SHA-256 指纹。面向客户端的边缘代理用对端地址覆盖入站 `X-Forwarded-For`，内部代理向链右侧追加对端地址。末跳与 CodeMCP 建立双向 TLS 后，网关才考虑此转发链。代理须保留 CodeMCP 配置的 HTTPS authority 和项目路径。证书轮换可先并列登记新旧指纹，再更换代理证书并移除旧指纹。

从「设置 → 扩展 → CodeMCP」绑定项目 ID、选择部署登记的来源、为启用的 NestOS 账号签发令牌。客户端使用页面给出的项目 HTTPS URL 和 Bearer。手动令牌仅在签发时展示，默认 30 天到期。支持自定义正整数天数、指定本地到期日期或永久有效（自定义天数填 `-1`）。在到期前点击「延长有效期」可保留原令牌，追加天数从原到期时间算起。使用「修改权限 / 轮换令牌」后须更换客户端令牌。停用单个项目时撤销该项目已签发的凭据。关闭总开关时拒绝 MCP 请求，保留项目、未撤销凭据、审计和 VMM 管理。重新启用后，使用旧版有状态协议的客户端需重新初始化会话。

0.6.7 支持[Gemini 动态客户端注册](../../mcp/codemcp/nestos/README.md#连接-gemini)。扩展升级保留服务状态，旧模式需在目录卡片点击「连接 Gemini」并确认启用自动注册。先确认已挂载的项目完成发布，核对现有授权。启用后无凭据请求项目地址应返回 401 及 resource_metadata，两份发现文档应返回 200，授权服务器元数据应声明同源 registration_endpoint。匿名注册不签发访问令牌。仅在核对本人发起的请求后通过 NestOS 选择账号和授权范围。

需要手动填写 MCP Server URL、Client ID 和 Client Secret 的平台，先从目标平台取得准确回调地址。在同一目录选择「新建授权 → OAuth 2.1」，勾选「生成 Client Secret」。登记后立即保存参数，按[授权步骤](../../mcp/codemcp/nestos/README.md#oauth-21-授权码)在 NestOS 核准本人请求。代理需透传 `/.well-known/`、`/oauth/` 和项目路径，保留原始 Host 和 Authorization，禁止记录密钥、授权码、请求参数或令牌。客户端必须信任对外 HTTPS 证书。若无法向目标平台导入私有 CA，入口需使用该平台信任且覆盖访问地址的证书。

本地 Git 提交在 guest 工作树设置 `gitCommitEnabled: true`，并在宿主通过 `gitCommitSources` 显式登记。管理员签发凭据时同时勾选工作树编辑和受管分支提交权限。分支按项目定位为 `refs/heads/codemcp/<projectId>`，提交可在 guest 独立克隆中审查。

启用项目配置发布时，在 guest 配置中加入 `binding_state_dir`，指向预创建的 0700 私有目录，例如受管服务私有目录下的 `binding-receipts`。放在项目根、任务工作树与任务回执目录之外。宿主设置 `publishBindings: true`，并为每个 `sources` 条目配置 `sourceLayouts`，包括实际 `guestPath`、`mode` 和 `access`。快照来源使用 `snapshot` 和 `read-only`，VirtioFS 来源填写实际挂载权限。先部署受管 guest，再导入并启用宿主扩展。宿主以已有项目版本发布初始绑定，收到 guest 的目录身份与版本回执后才允许签发凭据和转发调用。底层目录导出由 Firecracker 管理配置提供。共享导出可对具体子目录设为只读。此时如果 VirtioFS 在 guest 报告父挂载为可写，在对应来源登记相对路径 `readOnlyWitness`。Rust 固定已有普通文件的句柄，并要求不截断的写打开明确收到 `EROFS`，全程不改动文件。

完成 Firecracker 受管服务绑定后，在宿主配置中将 `manageVmm` 设为 `true`，并由系统管理员安装 [Polkit 规则](https://github.com/nest-agentos/codemcp/blob/main/deploy/50-nestos-codemcp.rules)。规则限定专用宿主服务组和一个工作负载的启动、停止和重启。页面显示的是 VMM 监督单元状态；MCP 入口是否可用由该项目的实际请求判定。 [systemctl 手册](https://www.freedesktop.org/software/systemd/man/latest/systemctl.html) · [systemd D-Bus 授权](https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.systemd1.html)

### VMM 运行时升级

0.4.0 支持检查并应用宿主已准备的 VMM 包，需另外安装并授权[升级助手](../../mcp/codemcp/nestos/README.md#宿主运行时升级)。升级影响整台宿主机，需要在没有活动工作负载的维护窗口执行。

### 统一管理 MCP 编辑权限

使用 [fc-server 服务声明](../../tools/fc-server/README.md#声明受管服务的目标状态)和 [受管工作树部署步骤](../../mcp/codemcp/nestos/README.md#部署受管工作树)。NestOS 负责权限与期望版本，fc-server 比对实际挂载并以非特权账号执行固定适配器，guest 核验绑定并持久化工作树。没有编辑许可的项目保持只读。此流程无需逐项目手工编辑 guest.json。静态任务、Git 提交和原有编辑工作树继续按原配置管理。

### VMM 目录布局

在 Firecracker profile 登记带明确子目录读写模式的布局。root 安装 CodeMCP 仓库的 [布局助手](https://github.com/nest-agentos/codemcp/blob/main/deploy/nestos-codemcp-layout) 到 `/usr/local/libexec/nestos-codemcp-layout`，在 `/etc/nestos/host-extensions/codemcp/layouts.json` 填写允许的布局 ID JSON 数组，并安装 [受限 sudoers 配置](https://github.com/nest-agentos/codemcp/blob/main/deploy/nestos-codemcp-layout.sudoers)，仅授权实际运行 NestOS httpd 的账号。

在扩展私有 `host.json` 声明 `vmmLayouts`，例如 `{"view-x1":["x1"],"view-pair":["x1","nkvm"]}`。各成员引用 `sources` 和 `sourceLayouts` 中已登记的相应来源。guest 启动器只注册实际挂载的来源。网页勾选直通路径并确认，服务端核对批准的布局。收到切换回执后，可对已挂载的子目录分别开放或停用 MCP。运行时布局变更只重启 `cell-cmcp`。生产原地替换 Firecracker 二进制时，旧守护进程如仍按原路径启动 VirtioFS，需要先安排更新守护进程。

0.5.0 的[仓库与目录](../../mcp/codemcp/nestos/README.md#仓库与目录)支持配置 repositoryRoots 和 managed_templates。Firecracker 在持久根盘清单中保留静态授权布局和已选的动态目录，登记候选子集不会改变原根盘身份。

0.6.1 支持通过 [fc-server 目录委托](../../tools/fc-server/README.md#按目录委托读写权限)将默认只读的目录交给 NestOS 管理员切换读写。例如在 `[profiles.cmcp-view.managed_writable]` 下设置 `view-pair = ["nkvm"]`。保留静态布局和根盘清单。部署前同步主程序、workload-runner、proxy-egress 和 publish-ports，确保布局控制程序使用同一版本。更新配置后重启共享服务，确认各实例恢复，检查 `service layout` 回执的 `writableOverrides` 和 `mountModes`。在「目录与访问」中明确选择读写并确认后才会改变实际挂载。

从「设置 → 扩展 → CodeMCP → 审计」查看按 IP 分组的近期操作，支持按项目、结果和时间过滤。SeqFile 审计查询覆盖最多 4,000 条最近事件中的 14 天，一次操作可能出现准入和执行两条记录，VMM 操作使用同一操作 ID 关联。

从旧版迁移时，暂停旧入口写入后使用 SQLite 一致性备份，将 `codemcp.sqlite` 与新配置一并放入暂存目录。扩展启用时把最近的旧审计迁入 SeqFile。验证新配置和数据后可删除已废弃的 `http.codeMcpConfig`。将保留的 CodeMCP 专属迁移备份纳入扩展私有目录。

## 验收

在独立仓库运行 `cargo test --locked`。通过 NestOS 管理员 HTTPS 核对扩展目录、项目与凭据、VMM 状态和审计。用实际 MCP 客户端核对两个项目、关闭总开关和撤销凭据。使用隔离安装验证移除后的入口和资源。

## 公网地址与默认关闭

从 0.5.1 起，新建部署默认关闭项目访问。管理员在「设置 → 扩展 → CodeMCP → 服务地址与安全」维护公网 IP 或 HTTPS 地址，留空恢复 host.json 的 authority。代理转发须保留公网 Host，监听地址仍由部署方配置。详见[反向代理与启用条件](../../mcp/codemcp/nestos/README.md#051-公网反向代理与启用条件)。仅启用 NestOS 管理扩展不会打开项目访问。

## WireGuard 公网入口

0.5.2 支持[项目授权与公网连接测试](../../mcp/codemcp/nestos/README.md#052-项目授权与公网连接测试)。使用现有双端 WireGuard 路由。公网机的 nestos-codemcp-wg.socket 仅绑定公网 IPv4 的 TCP 2443，防火墙仅在公网网卡放行此目标端口。对应 service 通过 systemd-socket-proxyd 转至宿主隧道地址的 2443。宿主同名 socket 绑定 WireGuard 设备及其地址，仅允许公网机的隧道源地址，service 再转至 127.0.0.1:2443。宿主 socket 随 multi-user.target 启动并等待对应 wg-quick 服务。无需为此开放管理端口或更改 WireGuard 密钥。

TLS 在宿主终止。使用私有 CA 的部署只将其公开证书提供给受信客户端，并为此连接指定该 CA。使用公网证书时按下文单独配置。更换公网 IP 时同时更新公网监听、防火墙、服务端证书 SAN、probeOrigin 和管理页地址。两层 TCP 转发使应用看到回环地址，按 IP 的审计和限流会合并，请结合账号与项目核查记录。下线时先关闭项目服务，撤销公网防火墙规则，再在两端停用 socket 并停止同名 service。

## 公网 IP 证书与 cron 轮换

CodeMCP 0.6.6 支持[独立的公网证书信任设置](../../mcp/codemcp/nestos/README.md#066-公网-ip-证书与自动续期)。以下为 IPv4 和宿主 TLS 终止的部署。公网机继续用 TCP 2443 转发 MCP 流量，443 不变。只有验证流量使用 TCP 80。

1. 在公网机上设置 `nestos-codemcp-acme.socket`，限定公网网卡和指定公网 IPv4 的 80 端口，防火墙只放行对应入口。配套的 `nestos-codemcp-acme.service` 以动态用户运行 `systemd-socket-proxyd`，通过原 WireGuard 隧道仅转到宿主机的隧道 IP 和专用端口 871。宿主机仅在 Certbot 执行 HTTP-01 时监听该地址。保持该端口专用。
2. 在宿主机安装 Certbot，使用独立的配置、日志和工作目录，避免和系统的 certbot.timer 重复。先按 [Let's Encrypt 的 IP 证书说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)验证短期证书配置。下列命令在已完成对应 ACME 账户注册的环境中使用。将 `PUBLIC_IP` 和 `WG_IP` 设为公网 IP 和宿主隧道 IP，首次用 `--dry-run` 测试，成功后移除该选项正式签发。

```bash
sudo certbot certonly --dry-run --standalone --preferred-challenges http-01 \
    --http-01-address "$WG_IP" --http-01-port 871 --ip-address "$PUBLIC_IP" \
    --required-profile shortlived --key-type ecdsa --cert-name codemcp-public-ip \
    --config-dir /etc/nestos/codemcp-acme --work-dir /var/lib/nestos-codemcp-acme \
    --logs-dir /var/log/nestos-codemcp-acme
```

3. 安装[部署助手](../../mcp/codemcp/deploy/nestos-codemcp-certificate)至 `/usr/local/libexec/nestos-codemcp-certificate`，root 所有，0755。备份原配置，确保宿主 `host.json` 的 `probeOrigin` 已批准对应 IP 和 2443 端口。配置宿主账号、扩展私有状态目录和管理客户端证书目录后首次执行。

```bash
sudo /usr/local/libexec/nestos-codemcp-certificate --user "$HOST_USER" \
    --ip "$PUBLIC_IP" --state "$EXTENSION_STATE" --admin-certs "$ADMIN_CERTS" --stage-only
pnpm httpd:restart
```

4. 在 `/etc/cron.d/nestos-codemcp-acme` 中使用 `24 */6 * * * root /usr/bin/systemd-cat -t nestos-codemcp-acme /usr/local/libexec/nestos-codemcp-certificate`，同一行追加上一步的部署参数，写入实际值，去掉 `--stage-only`。每六小时检查，按 Certbot 的判断续期。管理客户端证书用于调用回环地址的管理端口 2000，需在其自身到期前独立轮换。日常重载只影响 CodeMCP 扩展。
5. 用 `journalctl -t nestos-codemcp-acme` 核对 `PUBLIC_TLS_OK` 和到期时间。用相同目录参数执行 `certbot renew --cert-name codemcp-public-ip --dry-run` 演练续期。公网验证同时使用系统信任库与实际 IP。停用服务时，HTTP 503 和 `CODEMCP_DISABLED` 表示 TLS 已通且数据入口已关闭。

### IPv4 和 IPv6 共用证书

在公网机为独立 IPv6 地址配置来源路由，为 80 和 2443 分别建立限定该地址的 IPv6 socket，设置 `BindIPv6Only=ipv6-only`。仅在目标接口放行这两个 TCP 端口。配套的 socket-proxyd 服务沿用 IPv4 入口的 WireGuard 目标，地址族限制需允许 AF_INET6 和 AF_INET。先从该源地址验证回程路由。

扩展现有证书时，沿用原证书名称、账户和目录。在签发命令中使用 `--expand --ip-address "$PUBLIC_IPV4" --ip-address "$PUBLIC_IPV6"`，先通过 `--dry-run` 再正式签发。部署和定时续期命令都要重复传入 `--ip`，把已批准的探测地址排在首位。IPv6 参数使用原始地址，HTTPS URL 要加方括号。用 `certbot renew --dry-run` 检查两个地址的 HTTP-01 验证，再分别检查两个入口的 `PUBLIC_TLS_OK`。

证书覆盖两个 IP 时仍保留单一正式地址。切换前核对客户端的 IPv6 连通性和重新授权安排。同步更新 `probeOrigin`、部署助手首个 IP 和定时任务，重载扩展后按管理界面流程停用数据服务、保存新地址、重新启用。检查正式地址的 OAuth 元数据和 issuer，旧地址应被 Host 校验拒绝。

### 使用独立 IPv6 的标准 HTTPS 端口

当其他服务占用通配监听的 TCP 443 时，可仅将 CodeMCP 专用 IPv6 的 TCP 443 转发到同一地址的 TCP 2443。匹配公网入口接口及目标地址，并为公网机本地访问配置对应的输出规则。保留其他地址的 443 服务。用独立外部 IPv6 网络验证公网入口，避免只测到本机输出规则。

例如公网地址为 `https://[2001:db8::20]` 时，`probeOrigin` 与正式地址都省略默认端口。部署助手和定时任务传入 `--ip 2001:db8::20 --public-port 443 --ip 192.0.2.10`。首个 IP 按 443 校验，附加 IP 与宿主回环按 2443 校验。HTTP-01 仍走 80。确认正式地址的 OAuth 元数据返回 HTTP 200，并核对 issuer 和注册端点。

### 域名证书与 IP 证书错峰续期

将域名的 A 或 AAAA 指向已部署的公网入口，每个已发布的地址都须能将 TCP 80 的 HTTP-01 验证转发至宿主机的 WireGuard 地址和端口 871。沿用已有的 Certbot 账户和独立目录。先用相同目录和监听参数执行 `certbot certonly --dry-run --standalone --preferred-challenges http-01 --http-01-address "$WG_IP" --http-01-port 871 --cert-name "codemcp-$DOMAIN" -d "$DOMAIN"`，再用部署助手签发。

```bash
sudo /usr/local/libexec/nestos-codemcp-certificate --user "$HOST_USER" \
    --domain "$DOMAIN" --http-01-address "$WG_IP" --public-port 443 --if-approved \
    --state "$EXTENSION_STATE" --admin-certs "$ADMIN_CERTS"
```

域名用小写 ASCII 主机名，不能带协议、路径或端口。首次签发使用独立的 `codemcp-<域名>` 证书，后续只续签这一份。IP 证书继续使用 `codemcp-public-ip`。两项任务都传入 `--if-approved`，仅与 `host.json` 的 `probeOrigin` 完全匹配的任务可以更新配置并重载扩展。备用证书只检查证书链、主机名及密钥配对，记录 `STANDBY_CERT_OK`。切换正式地址及 OAuth 颁发者仍需单独操作。

建议 IP 任务使用 `24 */6 * * *`，域名任务使用 `54 */6 * * *`。两项共用部署锁，使用 `systemd-cat` 记录结果。定时任务填写实际值，勿依赖交互式环境变量。安装后分别执行两项任务，检查当前入口的 `PUBLIC_TLS_OK` 与备用证书的 `STANDBY_CERT_OK`。使用独立目录参数和 `certbot renew --cert-name "codemcp-$DOMAIN" --dry-run` 演练续期。

CodeMCP 0.6.12 起，使用域名时在私有 `host.json` 同时配置 `probeOrigin` 和 `probeAddress`，例如 `https://mcp.example.org` 和 `2001:db8::20`。使用域名证书任务部署后，通过管理接口切换正式地址，按原设置恢复服务及 OAuth 自动注册。探测将连接固定到批准的入口 IP，仍验证原域名与证书指纹。另从外部网络使用域名核对 DNS、TLS、资源元数据及授权服务器 issuer。

### 在项目卡片配置子域名（扩展 0.6.27 起）

1. 将新域名的 DNS 指向现有入口，确保反代保留原始 Host，并转发项目路径、`/.well-known/` 和 `/oauth/`。宿主直接终止 TLS 时，`publicCert` 需同时覆盖默认和专属域名，续期也须保留所有名称。现有单域名签发任务不会自动增加新域名。使用外部 TLS 终止时，在入口配置对应证书。
2. 在「设置 → 扩展 → CodeMCP」找到项目 `x1`，点击「复制地址」旁的「设置子域名」，输入 `x1` 并核对预览地址。留空使用默认域名。服务运行时确认「关闭并保存」会暂停所有项目并中断待核准请求。保存后在顶部重新启用服务并按需恢复 OAuth 自动注册。切换入口的项目会撤销旧 OAuth 访问与刷新令牌。其他项目的持久授权保留。
3. 从外网验证 `https://x1.mcp.example.com/.well-known/oauth-authorization-server` 的 issuer，以及 `/.well-known/oauth-protected-resource/mcp/codemcp/x1` 返回的完整资源地址。未认证访问新地址应返回 401 和新域名的发现地址，默认域名访问同一项目应返回 403。设置中的探测仍只连接部署侧批准的默认地址。
4. 在 Gemini 使用完整地址 `https://x1.mcp.example.com/mcp/codemcp/x1` 重新授权。自动注册使用项目的「连接 Gemini」，核准后回授权页完成连接。核对审计中换票、初始化和工具列表的执行结果。

### 多项目共用通配符证书

同一入口可使用同时包含 `mcp.example.com` 和 `*.mcp.example.com` 的证书。后者只覆盖一级子域名，前者用于默认入口和探测。将 `*.mcp.example.com` 的 AAAA 或 A 记录指向实际入口，或分别创建项目记录。扩展仍按项目逐个批准 Host，泛解析不会开放未登记项目。

使用 DNS-01 验证。默认入口和通配符可能同时要求在 `_acme-challenge.mcp.example.com` 设置两条 TXT，保留所有有效验证值直到验证完成。沿用 `codemcp-mcp.example.com` 证书名称时须先核对续期配置使用 DNS 验证并演练续期，原 HTTP-01 无法续签通配符。自动化应仅清理自己创建的验证记录。若手工验证，须在到期前再次手工续签。可将项目 `nkvm` 指定为 `qemu.mcp.example.com`，资源路径仍为 `/mcp/codemcp/nkvm`。

### 使用 HTTP-01 自动同步项目域名

使用 CodeMCP 0.6.26 或更高版本，在现有域名 cron 命令末尾添加 `--project-domains`，保留 `--if-approved`、`--domain`、`--public-port` 和 `--http-01-address`。IP 备用任务保持不变。将仓库的 `mcp/codemcp/deploy/nestos-codemcp-certificate` 安装至 `/usr/local/libexec/`，由 root 所有且不可由普通用户修改。使用已具备 `--renew-with-new-domains` 的 Certbot。无需 DNS API 密钥。

- 先将 `*.mcp.example.com` 或所需的单个主机名解析到公网入口。保留默认入口的记录。所有名称的 HTTP-01 请求必须到达同一台验证服务器。泛解析不会使证书成为通配符证书。
- cron 以宿主账号通过回环 mTLS 读取扩展管理接口。默认地址必须与命令行上的域名、端口一致。项目仅允许其直接子域名，使用相同 HTTPS 端口。默认入口和所有项目合计最多 100 个名称。证书的 SAN 会公开这些名称。
- 任务按域名去重和排序，复用默认入口的证书名称。新增或移除域名会改变证书集合。集合相同时由 Certbot 判断是否到期。签发后再读一次配置，域名集合变化时停止部署。部署前校验证书链、全部域名和密钥，部署后检查每个公网 TLS 入口的指纹。检查 `journalctl -t nestos-codemcp-acme` 中的 `DOMAINS_READY` 和 `PUBLIC_TLS_OK`。遇到 `SAN_ISSUE_FAILED` 时仍尝试原证书的常规续期，并报告失败。
- 已有用户的项目建议先在同一条命令后临时追加 `--prepare-domain x1.mcp.example.com --prepare-domain qemu.mcp.example.com` 预签。确认各入口通过 TLS 验证后，在下次 cron 运行前完成项目配置。仅保存项目配置时，需要等 cron 下次执行并签发证书，期间新地址可能出现证书错误。证书脚本不修改项目授权。
