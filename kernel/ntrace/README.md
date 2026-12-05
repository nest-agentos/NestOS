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
