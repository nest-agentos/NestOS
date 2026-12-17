# VMM 受控出网

宿主侧独立的 [Rust 服务 agentgw](../../tools/agentgw/README.md)提供 HTTP CONNECT 代理。[fc-server 强制模式](../../tools/fc-server/README.md#强制使用-agentcore-gateway)负责禁止直接出站。两端均需显式启用。现有 NAT 环境只启动网关仍允许直连。

## 启动与故障处理

Linux systemd 宿主的正式版 httpd 在 start、restart 和 deploy-start 阶段检查 `nestos-agentcore-gateway.service`。未安装时跳过，已安装时校验入口为 agentgw，按需启动并确认 active。旧版 Cells 服务需要先迁移。启动失败时返回明确错误，禁止自动恢复直连。开发模式和在线版本切换不启动额外实例。网关由 systemd 独立监督，停止 httpd 不会中断其他 VM 的连接。

静态配置和独立凭据文件见 [agentgw 安装说明](../../tools/agentgw/README.md)。只向网关进程注入绑定所需的密钥。来宾仅持有单独的路由令牌。网关不会读取来宾的 Harness 配置。

## 部署核对

1. 在无活动 VM 时部署新版 fc-server，按宿主的实际上行地址和端口配置唯一代理及 `agentcore_gateway`，重建网络。确认内核已加载两条网关链。
2. 按 [agentgw 独立配置](../../tools/agentgw/agentgw.example.toml)安装并启动宿主网关。示例只允许前两个默认槽位和两个域名。要覆盖全部 VM，需列出网络计划中全部受管槽位的来宾地址，并为各目标 profile 授权代理。
3. 创建 VM 时选择已授权的代理。受管服务复用已有代理环境注入，普通程序需支持 HTTP/1.1 CONNECT。代理由宿主解析目标，客户端无需直接查询公网 DNS。
4. 从同一个来宾验证允许目标、拒绝目标、忽略代理直连和网关停机。任何直连成功都应停止开放新 VM 并检查宿主防火墙。切勿用恢复 NAT 的方式自动处理网关故障。

授权基于当前 VM 的代理分配和静态出口策略。所有来源共用 CONNECT 域名清单。隧道内的 TLS 内容由客户端和目标服务处理。独立的模型 POST 路由支持宿主密钥注入、按绑定与模型授权、月请求额度和规则热加载。当前策略由宿主管理员维护，未接入 NestOS 在线下发或供应商费用自动结算。

## 独立进程验收记录

2026-12-17，Linux 宿主，agentgw 0.1.0 发布构建，一分钟平均负载 4.49。固定配置含四个来源、三个静态目标、两个模型提供商，动态授权为空。单独执行 httpd 的启动检查，服务停止时状态查询 9 ms，启动并等待就绪 78 ms，热检查 7 ms。未清除系统缓存。未调用 NestOS API 或 HTTP 页面。

确认 agentgw 监听宿主私网 9080 端口，旧的 Cells 管理端口 18799 已关闭。一次来自未授权宿主地址的 HTTP CONNECT 返回 403，日志记录 `SOURCE_DENIED`。此次未重启 VM、未验证来宾到公网的成功路径或模型计费。

## 旧版 Cells 插件的历史隔离验收记录

2026-12-17，Cells 0.4.8 开发构建、firecracker-server 0.1.0，宿主一分钟平均负载 2.20。Linux 临时网络命名空间模拟一个来宾和一个外部 TCP 回显端点，使用真实 Cells 进程和内核 nftables。配置两个来源、两个目标域名。域名由隔离 hosts 文件解析，无公网流量。

- 新进程启动到就绪约 11 ms。首次和后续连接各发出一次 HTTP CONNECT，建连和回显分别约 7.00 ms、7.61 ms，均无 NestOS RPC。未清除系统缓存。
- 未分配槽位授权时网关不可达。授权后白名单目标完成双向传输，非白名单返回 403。直接连接外部端点失败。网关退出后代理和直连都失败。
- 此记录覆盖宿主网络、插件及隧道转发。未启动 Firecracker 来宾，未测公网 TLS、完整 VM 启动或页面性能。
