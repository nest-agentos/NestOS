# NTrace 跨层采集验收

2026-12-05 在 Linux x86_64 宿主 `7.2.11+deb14-amd64` 上运行真实 KVM microVM。Guest 使用仓库 Linux `40288c9206c1` 加采集补丁，VMM 分别使用未打 NTrace 补丁的 Firecracker 与 `b5523d2dd8c0` 加采集补丁的 Firecracker。每次启动独立 VM，分配 1 vCPU、128 MiB 内存，读取 8 MiB 只读 virtio-blk 盘。负载循环发出 4 KiB 对齐的直接读，节流间隔为 20 ms。采集窗口为 2 秒，观察期间宿主有普通开发后台负载。

| 模式 | Guest 事件 | KVM 事件 | VMM 事件 | 完整请求链 | Host / Guest 事件丢失 | 时钟估计误差 |
| --- | ---: | ---: | ---: | ---: | --- | ---: |
| Standard | 166 | 3,106 | 83 | — | 0 / 0 | 74.075 μs |
| Instrumented | 336 | 3,158 | 186 | 84 | 0 / 0 | 87.436 μs |

Instrumented 模式的 84 个 Guest 提交和 84 个 Guest 完成都匹配到相应 VMM 阶段。两次验收均检查了 Guest 和 VMM Build ID 错误时的拒绝、Perfetto 三层输出、Ctrl+C 取消、Host/Guest 清理回执，以及 Host tracefs 中无 NTrace instance 或动态探针残留。临时进程作用域退出成功。

这些结果用于验证可采集、可关联以及可清理。吞吐和运行开销未测量。

## 复现

按 [构建说明](README.md#构建) 准备 NTrace 二进制、Guest `vmlinux` 和 Firecracker。测试使用 `musl-gcc`、`cpio`、`readelf` 和 Python 3。以下命令从仓库根目录执行，环境变量 `GUEST_KERNEL` 和 `FIRECRACKER` 指向已构建文件。测试将临时 VM、负载和守护进程置于同一个仓库临时进程作用域。私有挂载命名空间为采集器提供初始 PID 命名空间的 procfs，供宿主 tracefs 过滤使用。

```bash
case_dir=$(mktemp -d /tmp/ntrace-smoke-bundle.XXXXXX)
chmod 755 "$case_dir"
mkdir "$case_dir/hostproc"
build_dir=kernel/ntrace/target
install -m 755 "$build_dir/release/ntrace" "$build_dir/release/ntraced" "$case_dir"
install -m 755 "$build_dir/x86_64-unknown-linux-musl/release/ntrace-agent" "$case_dir"
install -m 755 "$FIRECRACKER" "$case_dir/firecracker"
install -m 644 "$GUEST_KERNEL" "$case_dir/vmlinux"
install -m 644 kernel/ntrace/tests/{microvm.py,guest-init.c} "$case_dir"

sudo unshare --mount --propagation private sh -ec '
  mount --bind /proc "$1/hostproc"
  exec node "$2/tools/temporary-process/node/cli.mjs" run \
    --registry "$1/registry" --scope ntrace-microvm --timeout-ms 65000 -- \
    python3 "$1/microvm.py" --cli "$1/ntrace" --daemon "$1/ntraced" \
    --agent "$1/ntrace-agent" --firecracker "$1/firecracker" --kernel "$1/vmlinux" \
    --host-proc "$1/hostproc" --mode instrumented
' sh "$case_dir" "$PWD"
```

使用未加采集补丁的 Firecracker 时传入 `--mode standard`。需要保留原始证据时，给测试脚本传入 `--artifacts` 和一个已有的本地目录。

## Linux 7.4-rc5 virtio-fs 目录直通

2026-12-05 使用 Linux `v7.4-rc5`（`fe6ff8d5d675`）和专用 Guest tracepoint 补丁编译 `7.4.0-rc5-ntrace-dirty`。Guest ELF Build ID 为 `ab79f07955b5b8b7018f250d666b3972f14d9462`。宿主运行 `7.2.11+deb14-amd64`。测试通过独立 fc-server 启动 1 vCPU、512 MiB 内存的 microVM，在一次性 Debian 根盘副本上挂载隔离的可写 virtio-fs 目录。负载执行 25 轮写入、重命名和读取，并在宿主核对最终文件内容。

| 证据 | 结果 |
| --- | --- |
| fc-server 启动 virtiofsd 至 socket 可用 | 54 ms |
| Firecracker vhost-user 连接 | 227 μs |
| Firecracker virtio-fs 激活 | 315 μs |
| 5 秒窗口内配对的 Guest FUSE 请求 | 935 |
| 宿主 KVM MMIO 和 virtiofsd 读写入口事件 | 4,487 / 77 |
| Host / Guest 丢失计数 | 0 / 0 |
| Guest ↔ Host 时钟估计误差 | 80.377 μs |
| VM 关闭和资源回收 | Guest 正常关机，临时作用域关闭 |

首次录制包含高频 idle enter/exit，宿主 tracefs 出现覆盖。最终 profile 采用 KVM MMIO 和 fast-MMIO 事件，保留这条数据路径的上下文。联合时间线包含 fc-server、VMM 启动、Guest、KVM 和 virtiofsd 五类轨道。FUSE 请求按 Guest 连接及 unique 配对，VMM 和 virtiofsd 阶段提供时间线证据。复现入口见 [Linux 7.4 直通说明](README.md#linux-74-与-fc-server-目录直通)。

### TOML 运行入口

使用 `kernel/vmlinux-vmm-trace` 实测了两次独立运行。默认配置 `rw + cache=never` 在 5 秒内记录 935 个配对的 Guest FUSE 请求、4,473 条 KVM 事件和 77 条后端读写事件。将挂载目标改为 `/workspace/reference` 并设置 `ro + cache=auto` 后，Guest 实际挂载为只读，virtiofsd 进程参数包含 `--cache auto --readonly`，记录 26 个配对的 Guest FUSE 请求和 6 条后端读事件。两次均保留生成配置、运行参数、原始采集和联合时间线，并收到关闭回执。

## QEMU/KVM 11.1.4

2026-12-05 用本地构建的 QEMU 11.1.4（`d82d18399754`）和相同的
`kernel/vmlinux-vmm-trace` 验证了 Q35/KVM、virtio-fs PCI、QMP 身份核对和
原生 AF_VSOCK。默认 TOML 的 5 秒窗口配对了 561 条 Guest FUSE 请求，记录
885 条 KVM MMIO 事件和 51 条 virtiofsd 入口，Host 和 Guest 的事件丢失数均为
0。QEMU trace events 记录了两条 virtio-fs 队列的启动返回以及 vhost-user
feature、内存和 vring 消息，调用报告记录了 Guest 用户态参数和返回结果。

独立启用 `gdb = true` 的运行也生成了 `call-flow.md`，通过 Unix socket
连接 QEMU 的内建 GDB stub 并读取 Guest RIP。QEMU 测试中 ACPI powerdown
超时后由有界作用域终止 VMM，退出回执记录为 `supervisor-stop`。
