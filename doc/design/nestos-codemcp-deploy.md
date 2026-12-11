# CodeMCP 0.1

NestOS 的独立 Linux 只读 MCP 服务。浏览器中的项目和账号凭据由 NestOS 设置管理。Rust 服务运行在 `cell-cmcp`，用 TLS 1.3 和已登记的 NestOS 客户端证书保护 vsock。部署方案与后续范围见 [设计](nestos-codemcp.md) 和 [实施任务](nestos-codemcp-tasks.md)。

## 构建与安装

使用 `cargo build --locked --release` 生成二进制。为宿主和 Linux guest 分别构建所需架构，也可使用对应的 musl target。宿主与 guest 都安装 `/usr/local/bin/codemcp`。首次部署使用单独的 `cell-cmcp` profile，绑定只读项目卷或专用 virtio-fs 树，保持网卡和发布端口关闭。准备 profile、卷与 guest 的方式沿用 [Firecracker 隔离服务](../../tools/fc-server/README.md)。

宿主创建专用 `nestos-codemcp` 系统组，只让 NestOS httpd 服务账号加入。安装 [broker socket](../../mcp/codemcp/deploy/codemcp-broker.socket) 与 [broker service](../../mcp/codemcp/deploy/codemcp-broker.service)，核对服务单元中 Firecracker jail 路径与安装目录相符。启用 socket 供本机 httpd 连接。代理固定目标 `cell-cmcp`、端口 `5040`，客户连接只提供 TLS 字节流。Firecracker 管理凭据由部署侧持有。

guest 创建无登录 `codemcp` 服务账号。以该账号可读、项目内用户不可读的权限安装配置和 TLS 私钥，启用 [guest 单元](../../mcp/codemcp/deploy/codemcp.service)。静态项目挂载置于 `/srv/codemcp/projects` 下，目录来源之间保持独立。配置源的设备号和 inode 按 guest 实际挂载读取，例如 `stat -c '%d %i' /srv/codemcp/projects/alpha`。目录换卷后由管理员核对绑定身份再发布配置。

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

在 httpd 当前模式的私有 `authDir` 下放置权限为 `0600` 的配置、客户端私钥和公开入口服务端私钥。在 `nestos.json` 设置 `http.codeMcpConfig`，相对路径以该配置文件所在目录为基准。环境变量 `NESTOS_CODEMCP_CONFIG` 可覆盖该设置。常规管理页面继续使用主 NestOS HTTPS 入口。MCP 客户端访问单独的 HTTPS 入口，公网访问时使用具有有效证书且客户端可达的 authority。

```json
{
  "host": "127.0.0.1",
  "port": 2443,
  "authority": "localhost:2443",
  "socket": "/run/nestos-codemcp/gateway.sock",
  "guestName": "codemcp.cell.internal",
  "guestCA": "/etc/nestos/codemcp-guest-ca.pem",
  "clientCert": "/etc/nestos/codemcp-client.pem",
  "clientKey": "/absolute/private/authDir/codemcp-client.key",
  "publicCert": "/etc/nestos/codemcp-public.pem",
  "publicKey": "/absolute/private/authDir/codemcp-public.key",
  "manageVmm": false,
  "sources": ["alpha-source", "beta-source"]
}
```

`guestName` 对应 guest TLS 证书的 DNS SAN。部署专用 CA 并在 guest 配置中固定 NestOS 客户端证书指纹。轮换时先登记旧、新两个指纹，重新启动 guest 服务并更新 NestOS 证书，验证新连接后移除旧指纹。现行版本从直连地址取源 IP。反代部署显示对端代理 IP，适合直连用户区分的部署应保留客户端直连入口。

从「设置 → CodeMCP」绑定项目 ID、选择部署登记的来源、为启用的 NestOS 账号签发令牌。客户端使用页面给出的项目 HTTPS URL 和 Bearer。新令牌默认 30 天到期，可选 1 至 90 天，签发时一次展示。停用单个项目时撤销该项目已签发的凭据。关闭总开关时拒绝 MCP 请求，保留项目、未撤销凭据、审计和 VMM 管理。重新启用后客户端重新初始化会话。

完成 Firecracker 受管服务绑定后，在宿主配置中将 `manageVmm` 设为 `true`，并由系统管理员安装 [Polkit 规则](../../mcp/codemcp/deploy/50-nestos-codemcp.rules)。规则限定专用宿主服务组和一个工作负载的启动、停止和重启。页面显示的是 VMM 监督单元状态；MCP 入口是否可用由该项目的实际请求判定。 [systemctl 手册](https://www.freedesktop.org/software/systemd/man/latest/systemctl.html) · [systemd D-Bus 授权](https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.systemd1.html)

从「设置 → 审计」查看按 IP 分组的近期操作，支持按项目、结果和时间过滤。审计最多保留 14 天或 2.5 万条，一次操作可能出现准入和执行两条记录，VMM 操作使用同一操作 ID 关联。

## 验收

Rust 单测用 `cargo test --locked`。真实 Firecracker 验收见 [HTTP 集成测试](../../apps/http-app/tests/codemcp.test.ts)。从仓库根目录设置 `CODEMCP_TEST_KERNEL`、`CODEMCP_TEST_FIRECRACKER` 及 `CODEMCP_TEST_BINARY` 指向可读的既有内核、Firecracker 二进制和静态 CodeMCP 二进制，再运行下列命令。临时 VM 使用测试 ramdisk 和短期证书，现有 VMM 管理实例可继续运行。

设置 `CODEMCP_TEST_CHROME` 为 Chrome 可执行文件路径即可同时测量浏览器项目设置和审计页。浏览器夹具把只读设置查询转发给具有测试管理员证书的 NestOS HTTPS 入口。

```sh
node tools/temporary-process/node/cli.mjs run --scope codemcp-vsock -- \
  pnpm --filter @nestos/http-app exec vitest run tests/codemcp.test.ts
```
