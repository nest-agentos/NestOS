# NTrace

在 Linux x86_64 上对同一台 Firecracker microVM 采集 Guest 内核、宿主 KVM 与 Firecracker VMM 的事件。使用独立的 tracefs instance、带缓冲的采集窗口和本地会话目录。设计基线见 [NTrace v1.0](../../doc/design/NTrace-Design-v1.0.md)。

| 模式 | Guest | Host KVM | Firecracker |
| --- | --- | --- | --- |
| `standard` | `block_rq_issue`、`block_rq_complete` | `kvm_entry`、`kvm_exit`、`kvm_mmio` | `VirtioBlock::process_queue` 入口 |
| `instrumented` | 增加 split virtqueue 的提交、完成和重置事件 | 同上 | 增加 descriptor pop、used 和队列初始化事件 |

## 构建

```bash
cd kernel/ntrace
cargo build --locked --release
cargo build --locked --release --target x86_64-unknown-linux-musl --bin ntrace-agent
cargo test --locked
```

Host 需要可写的 tracefs、x86 KVM tracepoints 和 uprobes。Guest 需要挂载 tracefs，启用块设备 tracepoints，并通过 Firecracker virtio-vsock 暴露 Agent 端口。默认端口为 19090。Firecracker ELF 需要保留符号及 GNU Build ID。使用有权限的宿主账户执行守护进程和 CLI，并仅在可信的调试 VM 中以有权限的 Guest 账户运行 Agent。

`standard` 可使用原版内核和 VMM。使用 `instrumented` 时，在两个源码检出的独立工作树分别应用配套补丁，然后重新构建。补丁基线为 Linux `40288c9206c1` 与 `tools/fc-hp` `b5523d2dd8c0`。从仓库根目录执行以下命令可核对补丁适用性。

```bash
git -C kernel/linux apply --check ../ntrace/integrations/linux/guest-ring.patch
git -C tools/fc-hp apply --check ../../kernel/ntrace/integrations/firecracker/vmm-ring.patch
```

用于专用验收镜像的最小配置是 [tracing.fragment](integrations/linux/tracing.fragment)。在应用补丁的 Linux 工作树中运行 `KCONFIG_ALLCONFIG=/absolute/path/to/tracing.fragment make allnoconfig`，核对最终 `.config` 后用 `make -j"$(nproc)" vmlinux` 构建。Firecracker 在应用补丁的工作树运行 `cargo build --locked --release --target x86_64-unknown-linux-musl -p firecracker --features ntrace-probes`。探针用固定的 x86_64 入口 ABI 和 tracefs uprobe，沿用 Firecracker 的 seccomp 配置。

## 对已启动的 microVM 采集

在 Guest 中执行 `ntrace-agent`，在 Host 前台或服务管理器中执行 `sudo ntraced`。从 Host 发起采集时，通过进程 PID、Firecracker 配置中的 vsock UDS 路径和两个 ELF Build ID 指定目标。可用 `readelf -n vmlinux` 和 `readelf -n firecracker` 获取 Build ID。守护进程核对 vsock UDS 的对端 PID、VMM 进程和线程的启动时间、正在运行的 VMM ELF，以及 Guest 自报的运行内核 Build ID。

```bash
target=(
  --pid "$FIRECRACKER_PID"
  --vsock "$FIRECRACKER_VSOCK"
  --guest-build-id "$GUEST_BUILD_ID"
  --vmm-build-id "$VMM_BUILD_ID"
  --mode instrumented
)
sudo ntrace doctor "${target[@]}"
sudo ntrace cross "${target[@]}" --duration 15s
sudo ntrace export /var/lib/ntrace/SESSION --format perfetto --output timeline.json
```

`doctor` 实际创建并释放探针。业务负载应在 `cross` 采集窗口内运行。CLI 输出 JSON 回执及会话目录。退出码 `0` 表示采集完成，`7` 表示结果部分可用，CLI 也接受 Ctrl+C 取消。Host 控制 UDS 仅允许守护进程所属用户访问。当前串行处理会话，采集窗口为 1–60 秒。Agent 在连接断开或命令超时后释放资源，进程重启时回收 NTrace 自身登记的 tracefs 资源。运行日志输出阶段、分类、会话 ID 和耗时。

## 读报告

- `raw/host.trace`、`raw/guest.trace` 按各自的 monotonic 时钟保留采集原文。`*.stats` 保留各 CPU 的 tracefs 计数。
- `window.json` 记录各层的实际启停时间。`clock-before.json` 和 `clock-after.json` 保留四时间戳样本。`clocks.json` 给出基于两组最低 RTT 样本的时钟映射及估计误差。失去时钟质量时保留 Guest 原时间戳。
- `summary.json` 包含各层事件数、丢失统计和请求关联结果。`events.jsonl` 保存可引用的标准事件。`timeline.perfetto.json` 可直接导入 Perfetto。
- `correlation.json` 记录按 Guest 物理 descriptor ring 地址、16 位索引和 descriptor head 匹配的方向边。存在重置、索引重复、事件丢失或时钟不可用时，报告会保守处理。KVM 的 VM exit/entry 与 MMIO 是目标 VMM 线程的时间线证据。由于 ioeventfd、通知合并和轮询，请求级 KVM 边的可信度为 `unknown`。
- 当前验收面向专用、无快照恢复的 split-ring virtio-blk microVM。会话协议使用有界 JSON 控制帧与独立原始字节帧，存储使用本地目录。GDB、Git Diff、覆盖率、性能门禁、SQLite、串流续传和其他设备属于设计后续阶段。

## Linux 7.4 与 fc-server 目录直通

`ntrace doctor` 和 `ntrace cross --device virtio-fs` 可检查及采集 Guest virtio-fs 提交与完成、目标 Firecracker 线程的 KVM 事件，以及同一 VM 的 virtiofsd 读写入口。两项后端参数 `--backend-pid`、`--backend-build-id` 指定专属 virtiofsd；其 ELF 需要保留符号。Guest 事件按 FUSE 连接和 request unique 匹配，输出 `fuse-requests.json` 中的同域延迟。virtiofsd 的 uprobe 提供宿主运行时证据，Guest 与 virtiofsd 的逐请求匹配尚未接入。

[fc-server 验收驱动](tests/fc_server_virtiofs.py) 用真实管理 API 创建及关闭独立 microVM，在同一证据目录记录 fc-server 生命周期、Firecracker API 报告的 virtio-fs 配置、Guest 挂载和 NTrace 会话。Firecracker 完成 vhost-user 队列配置后，稳态 I/O 由 virtiofsd 服务，VMM 证据包括配置及 KVM 事件。此 profile 使用 [Linux 7.4 Guest 补丁](integrations/linux/virtiofs-7.4.patch)。

内核基线为 `v7.4-rc5`（`fe6ff8d5d675`）。在独立工作树应用补丁后，以 `tools/fc-hp/resources/guest_configs/microvm-kernel-ci-x86_64-6.18.config` 为底稿合并 [7.4 直通片段](integrations/linux/virtiofs-7.4.fragment)，运行 `make olddefconfig`，核对 `CONFIG_VIRTIO_FS=y`、`CONFIG_VIRTIO_VSOCKETS=y`、`CONFIG_TRACING=y` 与 `CONFIG_KEYBOARD_ATKBD=y` 后构建 `vmlinux`。

从仓库根目录运行预设。相对路径以仓库根目录为准。可复制 [示例 TOML](virtiofs-trace.example.toml) 后修改。内核和二进制路径由 `[paths]` 指定，`[vm]` 设置 vCPU、内存、Guest 挂载点、`cache` 和只读模式，`[capture]` 设置采集秒数、负载轮数和输出目录。默认读写模式每轮在测试目录写入、重命名并读取文件。只读模式每轮读取文件。每次运行创建独立的证据目录。

```bash
python3 kernel/ntrace/scripts/run-virtiofs.py kernel/ntrace/virtiofs-trace.example.toml
```

| 文件 | 查看内容 |
| --- | --- |
| `fc-server.toml`、`vm.json` | fc-server 启动配置、目录授权、创建请求回执 |
| `jailer-argv.json`、`firecracker-argv.json` | 启动命令和 jailer、VMM 参数 |
| `machine.json`、`vmm-config.json` | fc-server 生成的启动输入与 Firecracker API 报告的配置 |
| `virtiofsd-argv.json`、`vmm-fs.json` | 后端参数与 Firecracker 的 fs_id、tag、socket |
| `guest-cmdline.txt`、`guest-mount.txt` | Guest 实际内核命令行、运行内核版本与挂载结果 |
| `trace/resources.json`、`trace/summary.json` | 构建身份、进程绑定、事件计数和丢失统计 |
| `fc-server.jsonl`、`guest-console.log`、`lifecycle.json` | 后端监听、VMM 连接和激活、原始日志及阶段提取 |
| `passthrough.perfetto.json`、`scope.json` | 联合时间线与临时进程作用域回执 |

底层驱动也接受显式参数。参数分别指向编译产物、已安装的 fc-server 与直通 fork、virtiofsd、Guest 根盘镜像和待创建的证据目录。测试创建独立 cgroup 和 fc-server 锁视图，根盘和共享目录使用专属夹具。

```bash
sudo kernel/ntrace/tests/scoped-fc-server-virtiofs.sh \
  --cli "$NTRACE" --daemon "$NTRACED" --agent "$NTRACE_AGENT" \
  --kernel "$VMLINUX" --server "$FC_SERVER" --firecracker "$FIRECRACKER" \
  --jailer "$JAILER" --virtiofsd "$VIRTIOFSD" --rootfs "$ROOTFS" \
  --artifacts "$EVIDENCE"
```

`passthrough.perfetto.json` 合并启动与稳态采集。fc-server 和 VMM 日志通过宿主 realtime 与 monotonic 锚点对齐。Guest 与宿主的时钟估计误差另见 `trace/clocks.json`。

### 按调用阅读

TOML 入口同时生成 `call-flow.md`。先看用户态创建 VM、fc-server 启动后端、Firecracker 建连和激活、Guest 挂载，再看 `open`、`write`、`rename`、`read` 的示例。Guest 负载记录调用参数和返回值到 `guest-user-calls.jsonl`，文件内容不进入采集日志。

已有证据可离线重排。报告中出现的 `connection:unique` 可用于查看单个 FUSE 请求。

```bash
python3 kernel/ntrace/scripts/virtiofs_calls.py "$EVIDENCE"
python3 kernel/ntrace/scripts/virtiofs_calls.py "$EVIDENCE" --request 46:50
```

报告标注了实测事件、源码关系和时间窗口候选。当前实现按 FUSE ID 精确匹配 Guest 提交与完成，后端探针没有采集 FUSE ID 与函数返回值。早期采集可以生成报告，其单次用户态调用参数没有记录。

## QEMU/KVM

QEMU 的 TOML 配置使用 `[vm].vmm = "qemu"`。可直接选用同一个
`kernel/vmlinux-vmm-trace`。预设启动 x86_64 Q35/KVM、共享 memfd RAM、
virtio-blk 根盘、vhost-user-fs PCI 设备和 vhost-vsock PCI；导出的目录和
根盘均为一次性夹具。Host 需要 `/dev/kvm` 与 `/dev/vhost-vsock`，Guest
配置启用了 PVH、virtio PCI 和 virtio-vsock。

```bash
python3 kernel/ntrace/scripts/run-virtiofs.py kernel/ntrace/qemu-virtiofs-trace.example.toml
```

[QEMU 预设](qemu-virtiofs-trace.example.toml) 指向 `target/qemu/qemu-system-x86_64`。
QEMU 源码可从 [QEMU 官方发布页](https://www.qemu.org/download/) 获取。要在
报告里查看 QEMU 的 vhost-user 参数阶段，构建启用 `--enable-trace-backends=log`。
本文的 KVM 测试制品使用了以下参数，其路径也可在 TOML 中改为自己的构建产物。

```bash
mkdir -p kernel/ntrace/target/qemu
(
  cd kernel/ntrace/target/qemu
  ../../../qemu/configure \
    --target-list=x86_64-softmmu --enable-kvm --enable-vhost-user \
    --enable-trace-backends=log --disable-tcg --disable-rust --disable-docs \
    --disable-gtk --disable-sdl --disable-opengl --disable-vnc
  ninja qemu-system-x86_64
)
```

单独使用 `ntrace doctor` 或 `ntrace cross` 接入已有 QEMU 时，沿用 Guest
和 virtiofsd 的 Build ID、PID 参数，传入 `--vmm qemu --device virtio-fs`、
`--qmp`、`--guest-cid`。将 QEMU vsock 设备命名为 `ntrace-vsock`，例如
`-device vhost-vsock-pci,id=ntrace-vsock,guest-cid=88`。NTrace 核对 QMP 对端
PID 和设备的 `guest-cid`，然后通过宿主 AF_VSOCK 连接 Guest agent。

QEMU 的 `call-flow.md` 使用 QMP 和内建 trace events 展开
`vuf_device_realize → vuf_set_status → vhost_dev_start`，随后使用与
Firecracker 相同的用户态调用记录和 Guest FUSE 配对。原始 QEMU 事件写入
`qemu-trace.log`，实际启动参数写入 `qemu-launch.json`。

### QEMU GDB

QEMU system emulation 自带 Guest GDB stub。TOML 设置 `gdb = true` 时，驱动
在私有作用域开启 Unix GDB socket，给 Guest 加 `nokaslr`，完成采样后用本机
GDB 读取 RIP，结果写入 `gdb-probe.txt`。手工启动时可用
`-chardev socket,path=/private/gdb.sock,server=on,wait=off,id=gdb0 -gdb chardev:gdb0`。
调试早期启动可再加 `-S`，让 QEMU 等待 GDB 接入并继续执行。
[QEMU GDB 使用说明](https://www.qemu.org/docs/master/system/gdb.html)。

当前 `vmlinux-vmm-trace` 保留 ELF 符号表，可按函数名查看地址和断点。
查看源码行和局部变量需要与 Guest 同一构建的 DWARF `vmlinux`。
