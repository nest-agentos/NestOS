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
