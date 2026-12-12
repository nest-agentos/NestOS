# Debian 发布包

| 包 | 制品 | 生效方式 |
| --- | --- | --- |
| `nestos-httpd` | 已构建的 HTTP release 和原生 Node 依赖 | 导入 release 后通过原有 httpd 启动器切换 |
| `nestos-cells` | Cells 可执行文件和 release 清单 | 导入后通过已登记目标的发布控制器切换 |
| `nestos-vmm` | fc-server、guest agent、Firecracker、jailer、virtiofsd 和 systemd 模板 | 在维护窗口显式执行 `nestos-vmm-apply` |

三个 amd64 包将制品安装到 `/usr/lib/nestos-*`。解包时没有服务启动或重启动作。宿主继续使用原来的配置、证书、凭据、VM 镜像及持久卷。首次准备 VMM 的 OS 镜像和网络仍使用 [VMM 安装入口](../tools/fc-server/README.md)。

## 构建与打包

在已提交的代码上运行 `pnpm deb:all`，三个包会使用同一个版本号。单包命令是 `pnpm deb:nestos`（生成 `nestos-httpd`）、`pnpm deb:cells` 和 `pnpm deb:vmm`。默认版本由项目版本和 UTC 构建时间组成，可用 `pnpm deb:all --version=0.5.3+20261212.0625` 指定。命令只构建和打包。

已有制品时也可以单独打包。

```bash
pnpm httpd:build --no-activate
node tools/cells-deployment/cli.mjs build
(cd tools/fc-server && ./vmm.sh build)

node scripts/deb-release.mjs pack httpd "$HTTP_RELEASE_ID" "$DEB_VERSION"
node scripts/deb-release.mjs pack cells "$CELLS_RELEASE_ID" "$DEB_VERSION"
node scripts/deb-release.mjs pack vmm tools/fc-server/build "$DEB_VERSION"
```

产物保存在 `release/deb/`。HTTP 包要求与构建时相同的 Node 主版本。部署前可运行 `dpkg-deb --info` 检查包名、版本、架构和依赖。

## 安装并激活

通过 `sudo apt install ./release/deb/<文件名>.deb` 安装。HTTP 和 Cells 从受信任的发布工作区导入，保留已有 release 供回滚。

```bash
node scripts/deb-release.mjs import httpd
node scripts/deb-release.mjs import cells
pnpm httpd:switch "$HTTP_RELEASE_ID" --operation-id "$OPERATION_ID" --expected-current "$CURRENT_HTTP_RELEASE"
pnpm cells:redeploy --artifact="$CELLS_RELEASE_ID"
```

执行 VMM 更新前记录运行中的 VM 和对应监督单元，备份宿主运行时和 systemd 配置。正常停止这些单元，并确认 `firecracker-server network idle` 成功。停止 `firecracker-server.service` 后执行 `sudo nestos-vmm-apply`。然后执行 `sudo systemctl daemon-reload`，启动管理服务并恢复原先运行的监督单元。核对 VM 就绪状态和运行中 VMM 的二进制摘要。安装脚本持有宿主管理锁，并按已登记的标准路径安装新运行时。
