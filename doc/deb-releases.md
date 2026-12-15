# Debian 发布包

| 包 | 制品 | 生效方式 |
| --- | --- | --- |
| `nestos-httpd` | 已构建的 HTTP release 和原生 Node 依赖 | 导入 release 后通过原有 httpd 启动器切换 |
| `nestos-cells` | Cells 可执行文件和 release 清单 | 导入后通过已登记目标的发布控制器切换 |
| `nestos-vmm` | fc-server、guest agent、Firecracker、jailer、virtiofsd 和 systemd 模板 | 在维护窗口显式执行 `nestos-vmm-apply` |

三个 amd64 包将制品安装到 `/usr/lib/nestos-*`。解包时没有服务启动或重启动作。宿主继续使用原来的配置、证书、凭据、VM 镜像及持久卷。首次准备 VMM 的 OS 镜像和网络仍使用 [VMM 安装入口](../tools/fc-server/README.md)。

## 构建与打包

运行 `pnpm deb:all`，三个包会使用同一个版本号。单包命令是 `pnpm deb:nestos`（生成 `nestos-httpd`）、`pnpm deb:cells` 和 `pnpm deb:vmm`。默认版本由项目版本和 UTC 构建时间组成，可用 `pnpm deb:all --version=0.5.3+20261212.0625` 指定。命令只构建和打包。正式发布建议使用已提交的源码。

## 按标签重建

从项目根目录执行以下命令。第二条只验证三个包，第三条导出三包和校验清单，最后一条单独重建 HTTP 包。

```bash
git tag --list 'build/*'
pnpm build:from-tag build/deb-all/0.5.3+20261215.084709 --verify-only
pnpm build:from-tag build/deb-all/0.5.3+20261215.084709
pnpm build:from-tag build/deb-httpd/0.5.3+20261215.084709
```

| 构建入口 | 成功后生成的本地 Git 标签 |
| --- | --- |
| `pnpm build` | `build/workspace/<项目版本>-<源码提交短号>` |
| `pnpm build:libs`、`pnpm nestos:pack` | `build/libs/<项目版本>-<源码提交短号>`、`build/npm/<包版本>-<源码提交短号>`，重建 npm 包只生成本地 `.tgz` |
| `pnpm httpd:build`、`pnpm cells:build` | `build/httpd/<发布 ID>`、`build/cells/<发布 ID>` |
| `pnpm vmm:build` | `build/vmm/<源码提交短号>-<清单摘要>` |
| `pnpm cli:build`、`pnpm tauri:build`、`pnpm codemcp:build` | `build/cli/…`、`build/tauri/…`、`build/codemcp/…` |
| `pnpm sp-searchc:build`、`pnpm anki-cli:build` | `build/sp-searchc/…`、`build/anki-cli/…` |
| `pnpm deb:nestos`、`pnpm deb:cells`、`pnpm deb:vmm` | `build/deb-httpd/<版本>`、`build/deb-cells/<版本>`、`build/deb-vmm/<版本>` |
| `pnpm deb:all` | 单包标签及全部成功后的 `build/deb-all/<版本>` |

标签只写入本地。版本中的 `~` 在标签中编码为 `%7E`。重复构建同一份源码会复用标签，同名标签指向不同源码时返回 `BUILD_TAG_CONFLICT`。源码有改动时使用独立 Git 索引创建本地快照，子模块的改动也用本地标签固定，不切换分支、不修改暂存区。Cells 仍要求 `tools/cells` 已提交且与主仓记录一致。构建中源码发生变化会返回 `BUILD_SOURCE_CHANGED`。冲突文件、敏感文件、二进制改动或不在允许范围内的新文件会触发 `BUILD_SOURCE_UNSAFE`。发布标签前应检查快照内容，确认可以共享。

重建在临时目录检出标签对应的源码和嵌套子模块。输出目录为 `release/rebuilt/<目标>/<版本>-<随机后缀>/`，命令在验证回执的 `output` 字段给出完整路径。进入 Debian 输出目录后可执行 `sha256sum -c SHA256SUMS`。重建不安装系统包、不切换运行服务。使用 `--verify-only` 时，验证后直接清理临时检出和产物。

只重建受信任的本地标签。命令会执行该版本的构建脚本。需要保留主仓和子模块的 Git 对象，以及相应的 Node、pnpm、Rust、系统工具链和依赖来源。跨机器恢复还需同步相关仓库和标签。内核与 QEMU 源码不属于这里的 VMM 运行包。重建沿用 Debian 版本号，构建时间、内部 HTTP 发布 ID 和二进制摘要可能变化。手工指定外部源码、编译选项或私有环境的构建需另行保留这些输入。

## 构建后清理

`pnpm deb:*` 在本次请求的包全部构建、验证并打标后，按 Debian 版本顺序清理同名旧包，更新 `release/deb/SHA256SUMS-<版本>`。仅清理摘要与标签、清单均匹配，且本地 Git 仍有完整重建源码的旧包。同版本重复构建复用已校验的原包。旧版本的包已清理时，用 `pnpm build:from-tag` 导出，以免覆盖历史摘要。单包构建保留其他组件的包。`pnpm build` 成功后也会检查历史包，每个组件保留最新的已验证包。构建失败、来源无法核实或文件被替换时保留旧包。

打包使用临时目录存放 HTTP 和 Cells 中间副本，结束后删除。HTTP 构建在持锁期间清理已失效的依赖缓存。运行中的版本、待验收版本与共享引用仍按[HTTP 宿主的发布流程](http-app.md)管理。用户数据、数据库、证书、配置和显式导出的重建目录不参与构建清理。

## 手工打包

已有制品时也可以单独打包。以下底层 `pack` 命令仅校验并包装给出的制品，无法从任意输入推定源码版本，不生成 Debian 构建标签，也不触发历史包清理。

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
