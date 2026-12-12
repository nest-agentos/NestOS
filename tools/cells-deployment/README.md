# Cells managed delivery plugin

This external Node module implements `RuntimeServiceControl` for one administrator-selected Firecracker service. NestOS core has no Cells names, Rust build commands or VM restart commands.

Install the runtime files (`index.mjs`, `artifact.mjs`, `guest.mjs`) into a versioned private directory outside the shared project, then register that immutable module in the administrator's `~/.config/nestos/service-modules.json` (0600), or the trusted `NESTOS_SERVICE_MODULES` environment variable. Each entry has an `id`, absolute `module` path and private `options`: `id`, `vm`, `root` (source checkout), `executable` (the guest executable at `/usr/local/lib/nestos/cells/cells`), `identity`, `stateDirectory`, and `server` (Firecracker CLI). Set optional `options.packageId` to the Firecracker service package ID when it differs from the logical deployment service ID. Match these to the installed service; no discovery grants authority. Credentials and options are never sent to models.

The public descriptor supplies the task's build command, artifact format and store. Run `node tools/cells-deployment/cli.mjs build` from a clean, integrated source checkout. The build uses a separate `release/cells-build` Cargo target directory so compilation cannot overwrite the running shared executable. It freezes the Git commit, rejects source changes during compilation, and runs GNU `strip` on a copy before publishing the immutable binary and its hash manifest under `release/cells`. Existing release manifests and binaries can still be verified.

Artifact verification persists the manifest digest outside the project. Replacement rechecks the same artifact, the actual running process executable hash inside the bound VM, the retained root and the expected service/version. A SQLite OS lock serializes switches. Pending or unknown requests keep their original identity. The verified binary is copied into the guest filesystem, replaced atomically, and picked up when the registered Firecracker workload unit restarts. A project-bound Kanban release also verifies and installs the configured options.configSource or the target’s existing configuration, using the paired install and restart receipt below. The service package, persistent root and Session data are retained. Success requires the original VM binding to be ready and its actual process binary hash to match the verified artifact. Interrupted controllers reconcile saved requests without replaying the restart.

在宿主机的检出中，`pnpm cells:redeploy` 默认发布 `cell-x1` 和本机，管理员登记 `cell-han` 后也将其纳入。可传 `cell-x1`、`cell-han` 或 `local` 单独更新。预检发现已登记且绑定匹配的服务停止时，先启动并等待就绪。加 `--config-only` 仅校验、备份并安装配置后重启。构建源干净检查覆盖 `tools/cells` 及其子模块指针。所有目标共用一次构建，分别读取配置。

`cell-x1` 是发布目标、VM 与服务包的 ID。仍有历史 Kanban 操作待核对时，管理员可保留旧控制器注册，与当前注册共用 `stateDirectory` 和 VM。当前控制器的 `options.id` 使用 `cell-x1`，`options.receiptServiceIds` 可列出历史回执使用的服务 ID。运行中的 HTTP 宿主在重启后加载新配置。

- 宿主机默认读取 `tools/` 下由 Git 忽略的私有配置 `cells.toml`；该文件由宿主管理，不随仓库提供。可用 `NESTOS_CELLS_LOCAL_CONFIG` 指定绝对路径。
- VM 默认读取 `/etc/nestos/firecracker/service-sources/<packageId>/service.toml` 中目标为 `cells.toml` 的声明，兼容目标为 `config.toml` 的旧清单。可用管理员 `service-modules.json` 中的 `options.configSource` 或 `NESTOS_CELLS_X1_CONFIG` 指定该 VM 专用配置的绝对路径，环境变量优先。未指定配置源且默认清单不存在或不可读时，命令从 VM 的安装目录读取现有 `cells.toml`，校验后与二进制一起发布。预检日志以 `configurationSource: "vm-installed"` 标注这一分支；如需应用新的 VM 配置，请提供可读的服务清单或显式配置源。

源配置须为非符号链接的普通文件且仅属主可访问，例如权限 0600。切换前校验目标绑定和 TOML，宿主机预检也核对本机路径和授权。VM 在目标机上使用暂存的二进制和配置校验路径与授权。目标端复核已安装配置的摘要，通过后分别安装二进制和配置到 `/usr/local/lib/nestos/cells/cells` 和 `/usr/local/lib/nestos/cells/cells.toml`。宿主机通过 `sudo -n` 操作 `nestos-cells-local.service`。VM 的安装目录须允许现有 SSH 管理账号写入，并保存在持久根盘。

每个目标保留 `previous-<操作ID>` 和私有的 `previous-<操作ID>.toml`。发布核对运行进程、二进制及落盘配置摘要；仅配置改变也会重启。已确认运行进程加载同一组版本且文件未变化时返回 `unchanged`。操作台账只保存摘要和关联信息。若重启后的运行版本暂时无法核实，执行 `node tools/cells-deployment/cli.mjs redeploy-status all <操作ID>` 查询同一操作。重启会结束当前服务进程，在途原生操作按既有持久回执恢复。配置与应用发布保留持久根盘及会话。

VM 可将二进制及配置安装到绑定服务的 `/home/agent/.local/share/firecracker-services/<包ID>/runtime/`。发布校验该目录属于已登记的 Firecracker 包，并使用同一目录核对运行时的配置路径。

采用该目录的 Firecracker 自举包可通过 `node tools/cells-deployment/cli.mjs pack-workload VERSION OUTPUT` 生成。命令验证已有制品，在独立目录生成 `cells.zst`、`cells.bootstrap.json`、`seed-cells.mjs` 和 `launch.sh`。将四个文件加入服务清单，允许包升级覆盖它们，并将 `launch.sh` 标记为可执行。私有配置仍投递为 `cells.toml`。包以 zstd 级别 3 压缩，guest 通过镜像内的 Node 校验并原子写入解压后的二进制。已有运行版本继续保留，除非它的摘要和大小恰好与本次被 strip 的原始制品相同。

Project `_nestos/etc/deployment.json` schema 2 selects the registered service for each management task with `bindings: { "<item-id>": "<service-id>" }` and an optional `defaultServiceId`. Project data selects existing authority only. Existing schema 1 remains compatible. Selection is frozen into each build result; changing the target requires a new build.

Enable `host_log = true` in the installed Cells service definition to mirror startup and runtime output to a private rotating archive on the Firecracker host. Operators and authorized collectors can read the archive when Cells or its VM is offline. See [Firecracker service logging](../fc-server/doc/services.md#停止销毁与日志).

新的发布命令在构建前核对上一笔待确认操作。能确认原目标版本时记回原回执并继续，仍缺少运行证据时返回 `SERVICE_OPERATION_PENDING`，诊断中的 `pendingOperationId` 可用于查询原操作。

受管 VM 的重启命令返回退出码 1 时，发布会在有限窗口内继续核对同一次操作，等待 systemd 自行恢复。只有新进程的运行版本与配置核对通过才继续下一个目标。


## 管理员设置入口

通过「设置 → Cells 管理」查看受管 VMM 的运行状态、自启状态、vCPU、内存和导出目录。允许切换预设布局、在 Firecracker profile 的上限内修改计算资源，以及选择已经登记的升级清单。目录按宿主路径、guest 路径和实际读写权限显示。展开 Cells 连接可以读取关联项目，并通过已有权限接口调整已分配成员的项目权限。

部署时由 root 安装 `host-manager.py` 到 `/usr/local/libexec/nestos-firecracker/cells-manager.py`，安装 Firecracker 的 `scripts/update-service.py` 到同目录的 `update-service.py`。将 [授权清单示例](cells-management.example.toml) 调整后保存到 `/etc/nestos/firecracker/cells-management.toml`，升级清单登记可信制品目录、SSH 身份和清单 SHA-256。按 [sudoers 示例](cells-management.sudoers) 仅授权 HTTP 服务账号运行固定助手。Firecracker CLI 需支持 `service remount` 和 `service resize`。操作者使用管理员客户端证书，通过页面提交稳定操作 ID。后台工作单元与持久回执独立于浏览器连接，访问权限仍由 NestOS 管理。

开机自启与运行状态分别控制。资源和布局变更会短暂重启正在运行的 VMM。升级使用既有受管服务更新流程，并在开始前核对清单摘要、项目导出配置和生效的 CPU、内存。目录授权和资源上限由 Firecracker 管理。页面只开放登记的本地受管服务，异地 Cells 连接沿用连接及项目授权接口。

## 集中审计

管理员可从主导航「审计」、移动端「更多 → 审计」或「设置 → 审计」打开同一页面。宿主审计按 IP 分组，支持筛选认证、Cells 管理和扩展操作，从轮转日志最多投影 100 条安全元数据。已启用的扩展可提供独立的审计视图。CodeMCP 的视图继续读取其 SeqFile，同一入口能在宿主记录和 CodeMCP 记录间切换。

### 实际页面验收

HTTP 运行版本 `20261211T231110-cf64135c-dirty`。Chrome 156，管理员证书，三个受管节点，其他工作负载正常运行。冷打开 Cells 页 1.03 秒、8 次逻辑 API、41 个 HTTP 请求。热切换到统一审计 290 ms、3 次逻辑 API、5 个 HTTP 请求。从 CodeMCP 切换到宿主审计 133 ms、1 次逻辑 API、1 个 HTTP 请求。

在 `cell-cmcp` 实测停用与启用自启、停止与启动、内存从 3072 调到 3328 MiB 再恢复、目录布局切换并恢复。资源调整重放返回原回执，宿主审计能筛选并检查 Cells 操作。停止成功后保留自启状态。启动、资源和布局切换等待实际回执约 7 秒，包含 VMM 启动阶段。验证后 `cell-cmcp` 正常运行，仅开放 `x1`。升级验证覆盖已批准清单、未知版本拒绝和受管更新的隔离测试，未在生产节点替换制品。

每个节点把运行状态、自启和常用启停操作放在同一张卡片，「目录直通」直接列出宿主目录、虚拟机目录及当前权限。可在项目旁选择授权范围内的权限，核对差异后点击「应用更改」。新增映射须先由宿主管理员在 config.toml 配置绑定和配置文件授权，再在 cells-management.toml 为节点列出允许的布局。计算资源与升级在独立区块中，刷新时保留已展开的区域。移动端可从首页「更多 → 审计」直接进入统一审计页。

优化后的运行版本为 `20261211T232052-a76f8494-dirty`。同一现网的三个节点冷打开用时 1.04 秒、8 次逻辑 API、41 个 HTTP 请求。验收确认取消布局切换不提交操作，刷新后仍展开直通区块，资源值相同时应用按钮不可用。移动端首页进入审计用时 954 ms、6 次逻辑 API、40 个 HTTP 请求。

管理接口不可达时，Cells 管理显示宿主和虚拟网络状态。管理员确认后，`start-host` 只请求 systemd 启动固定的 firecracker-server.service，沿用原操作 ID、版本校验和回执。成功表示管理 API 已响应，各节点就绪状态需分别查看。未授权的工作负载不会获得单独管理入口。

连接按服务器标识分组，各连接独立启停，节点级用户映射与项目授权只展示一次。连接下登记的远程项目挂载与 VMM 目录直通独立。
