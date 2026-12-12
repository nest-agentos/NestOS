# CodeMCP 部署

NestOS 的独立 Linux 只读 MCP 服务。浏览器中的项目和账号凭据由 NestOS 设置管理。Rust 服务运行在 `cell-cmcp`，用 TLS 1.3 和已登记的 NestOS 客户端证书保护 vsock。部署方案与后续范围见 [设计](nestos-codemcp.md) 和 [实施任务](nestos-codemcp-tasks.md)。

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

从「设置 → 扩展 → CodeMCP」绑定项目 ID、选择部署登记的来源、为启用的 NestOS 账号签发令牌。客户端使用页面给出的项目 HTTPS URL 和 Bearer。新令牌默认 30 天到期，可选 1 至 90 天，签发时一次展示。停用单个项目时撤销该项目已签发的凭据。关闭总开关时拒绝 MCP 请求，保留项目、未撤销凭据、审计和 VMM 管理。重新启用后客户端重新初始化会话。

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

从 0.5.1 起，新建部署默认关闭项目访问。管理员在「设置 → 扩展 → CodeMCP → 网络与安全」维护公网 IP 或 HTTPS 地址，留空恢复 host.json 的 authority。代理转发须保留公网 Host，监听地址仍由部署方配置。详见[反向代理与启用条件](../../mcp/codemcp/nestos/README.md#051-公网反向代理与启用条件)。仅启用 NestOS 管理扩展不会打开项目访问。

## WireGuard 公网入口

0.5.2 支持[项目授权与公网连接测试](../../mcp/codemcp/nestos/README.md#052-项目授权与公网连接测试)。使用现有双端 WireGuard 路由。公网机的 nestos-codemcp-wg.socket 仅绑定公网 IPv4 的 TCP 2443，防火墙仅在公网网卡放行此目标端口。对应 service 通过 systemd-socket-proxyd 转至宿主隧道地址的 2443。宿主同名 socket 绑定 WireGuard 设备及其地址，仅允许公网机的隧道源地址，service 再转至 127.0.0.1:2443。宿主 socket 随 multi-user.target 启动并等待对应 wg-quick 服务。无需为此开放管理端口或更改 WireGuard 密钥。

TLS 在宿主终止。只将部署 CA 的公开证书提供给受信客户端，并为此连接指定该 CA。更换公网 IP 时同时更新公网监听、防火墙、服务端证书 SAN、probeOrigin 和管理页地址。两层 TCP 转发使应用看到回环地址，按 IP 的审计和限流会合并，请结合账号与项目核查记录。下线时先关闭项目服务，撤销公网防火墙规则，再在两端停用 socket 并停止同名 service。
