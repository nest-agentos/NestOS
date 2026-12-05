# NTrace 详细设计方案 v1.0

> NTrace — Native Kernel & Virtualization Trace Engine

| 项目 | 定义 |
|---|---|
| 设计版本 | v1.0 |
| 产品定位 | 源码驱动的 Linux 内核与虚拟化运行时验证引擎 |
| CLI | `ntrace` |
| Host 服务 | `ntraced` |
| Guest 服务 | `ntrace-agent` |
| 实现语言 | Rust + eBPF C |
| 首期环境 | Linux x86_64 / KVM / Firecracker |
| 后续环境 | ARM64、远程 Linux |
| 通信 | Unix Domain Socket、Firecracker vsock |
| 调试 | GDB RSP / MI、ftrace、eBPF、perf |
| 可视化 | Terminal、Perfetto、FlameGraph |
| 存储 | SQLite + 本地二进制采集文件 |
| 状态 | 设计基线。virtio-blk 三层采集子集已在真实 KVM microVM 验证 |

NTrace 是 NestOS 的独立基础设施组件，也可以脱离 NestOS 单独运行。它不重新实现 GDB、eBPF、ftrace 或 perf，而是统一管理这些工具的能力、运行生命周期、采集证据和验证结果。

## 1. 目标与原则

| 开发问题 | NTrace 能力 |
|---|---|
| 修改代码是否执行 | 函数及源码位置触达分析 |
| 实际执行路径 | Function Graph |
| 参数、返回值、局部状态 | 动态探针与 GDB |
| 修改前后性能变化 | Performance Regression |
| 跨虚拟化边界的延迟 | Cross-layer Timeline |
| microVM 卡死或崩溃 | Crash Forensics |
| 修改代码是否得到充分测试 | Patch Coverage |
| 自动化开发验证 | Git Diff、Probe Plan、Agent API |

设计原则：源码驱动、会话驱动、能力驱动、可量化低干扰、原始证据优先、跨层因果关联、Agent 友好、单机优先。

```mermaid
flowchart TD
    A[修改 Linux / KVM / VMM 源码] --> B[Git Diff + ELF / DWARF / BTF]
    B --> C[生成 Probe Plan]
    C --> D[执行测试负载]
    D --> E[采集运行证据]
    E --> F[覆盖率 / 性能 / 因果关系分析]
    F --> G[结构化验证报告]
    G --> A
```

## 2. 调试对象与边界

| 层级 | 观测对象 | 运行位置 | 工具 |
|---|---|---|---|
| L1 Guest Kernel | VFS、MM、Scheduler、Virtio 驱动 | Guest | GDB、ftrace、eBPF、GCOV、KCOV、perf |
| L2 Host Kernel / KVM | VM Exit/Entry、MMIO、IRQ、eventfd | Host Kernel | KVM tracepoints、eBPF、perf kvm |
| L3 VMM | Firecracker vCPU、设备事件、Virtqueue | Host 用户态 | USDT、uprobe、GDB、perf |
| L4 Backend | Host VFS、Block I/O、Network、io_uring、外部后端 | Host | eBPF、tracepoint、USDT、perf |

Host 普通 kprobe/fentry 不能直接挂钩 Guest Kernel。上述层级是逻辑观测域，并非所有请求都必须依次经过四层。

工作模式：`native`、`guest`、`vmm`、`kvm`、`cross`、`coverage`、`debug`、`crash`、`regression`。

## 3. 总体架构

```mermaid
flowchart TB
    DEV[Developer / CI / AI Agent] --> CLI[ntrace CLI / SDK]
    subgraph HOST[Host Linux]
        subgraph D[ntraced]
            API[Control API] --> SM[Session Manager]
            SM --> CAP[Capability Manager]
            SM --> BR[Build Registry]
            SM --> PP[Probe Planner]
            SM --> DC[Debug Coordinator]
            SM --> RR[Resource Registry]
            PP --> HC[Host Capture Engine]
            PP --> TA[Transport Adapter]
            HC --> COL[Collector]
            TA --> COL
            COL --> NORM[Event Normalizer]
            COL --> CLK[Clock Engine]
            NORM --> COR[Correlation Engine]
            CLK --> COR
            RR --> COR
            COL --> STORE[Artifact Store]
            COR --> STORE
            STORE --> ANA[Coverage / Performance / Crash Analyzer]
        end
        HC --> KVM[Host Kernel / KVM]
        HC --> BE[Host Backend]
        subgraph FC[Firecracker VMM Process]
            USDT[USDT / Uprobe]
            STUB[GDB Stub]
            VS[Vsock Backend]
        end
        HC --> USDT
        DC --> STUB
        TA <-->|UDS| VS
        subgraph VM[Guest microVM]
            GA[ntrace-agent] --> GC[Guest Capture Engine]
            GC --> GK[Guest Kernel]
            GK --> FR[Flight Recorder]
        end
        VS <-->|AF_VSOCK| GA
        STUB --> GK
    end
    CLI --> API
    ANA --> UI[Terminal / JSON / Perfetto / FlameGraph]
```

| 平面 | 模块 | 职责 |
|---|---|---|
| Interface | CLI / SDK / API | 统一入口 |
| Control | Session Manager | 会话、状态、取消、租约 |
| Control | Capability Manager | 环境探测与降级 |
| Control | Build Registry | 构建与符号身份 |
| Control | Probe Planner | Git Diff 到探针计划 |
| Control | Debug Coordinator | GDB 协调 |
| Capture | Guest / Host Capture | 多后端采集 |
| Capture | Flight Recorder | 崩溃前证据保全 |
| Transport | Transport Adapter | UDS / vsock / 可选共享内存 |
| Data | Collector / Normalizer | 原始数据与统一事件 |
| Data | Clock Engine | 时间域映射与误差 |
| Data | Resource Registry | VM / CPU / Queue / FD 映射 |
| Data | Correlation Engine | 因果关系重建 |
| Analysis | Coverage / Performance / Crash | 运行验证与诊断 |
| Storage | Artifact Store | 原始文件、报告与元数据 |

逻辑模块不等于微服务。第一版所有 Host 模块部署在一个守护进程中。

## 4. 物理部署

```mermaid
flowchart TB
    subgraph H[Host Linux]
        CLI[ntrace] -->|Unix Domain Socket| D[ntraced]
        D --> K[Host KVM / Kernel]
        D --> F[Firecracker VMM]
        D --> S[(Local artifacts / SQLite)]
        subgraph G[Guest microVM]
            A[ntrace-agent] --> GK[Guest Linux Kernel]
        end
        F <-->|AF_VSOCK| A
    end
```

| 进程 | 数量 | 启动方式 |
|---|---|---|
| ntrace | 按需 | 用户、CI、Agent |
| ntraced | 每 Host 一个 | systemd 或手工启动 |
| ntrace-agent | 每调试 VM 一个 | Guest init/systemd，按需启动 |
| Firecracker | 每 VM 一个 | 现有 VM 管理器 |
| GDB / perf 等 | 按需 | 守护进程托管子进程 |

Native 模式不需要 Guest Agent。初期不引入 Kafka、Redis、ClickHouse、Kubernetes 或 PostgreSQL。

```text
/etc/ntrace/
  ntrace.toml
  policies.toml
  profiles/
/run/ntrace/
  control.sock
  ntraced.pid
  locks/
  sessions/
/var/lib/ntrace/
  registry/registry.db
  builds/
  sessions/
  symbols/
  cache/
/var/log/ntrace/
  ntraced.log
  audit.log
  agent/
```

## 5. 工程结构与技术栈

```text
ntrace/
├── Cargo.toml
├── Cargo.lock
├── README.md
├── Makefile
├── cmd/
│   ├── ntrace/
│   ├── ntraced/
│   └── ntrace-agent/
├── crates/
│   ├── core/
│   ├── protocol/
│   ├── session/
│   ├── capability/
│   ├── registry/
│   ├── symbol/
│   ├── planner/
│   ├── capture/
│   ├── capture-ftrace/
│   ├── capture-bpf/
│   ├── capture-perf/
│   ├── capture-coverage/
│   ├── transport/
│   ├── clock/
│   ├── correlate/
│   ├── debugger/
│   ├── analyzer/
│   ├── storage/
│   ├── exporter/
│   └── sdk/
├── bpf/
│   ├── common/{event.h,maps.h}
│   ├── kernel/{function,latency,scheduler,virtio}.bpf.c
│   ├── kvm/{exit,mmio,interrupt}.bpf.c
│   └── vmm/usdt.bpf.c
├── integrations/
│   ├── firecracker/{adapter,patches,probe-manifest.yaml}
│   ├── linux/{configs,patches}
│   └── nestos/adapter/
├── profiles/{guest-kernel,virtio-blk,virtio-net,kvm-exit,crash}.yaml
├── tests/{unit,integration,microvm,correlation,benchmark}/
├── scripts/{build,build-kernel,build-firecracker,prepare-rootfs,test}.sh
└── docs/{architecture,protocol,event-schema,deployment,development}.md
```

| 功能 | 技术选型 |
|---|---|
| CLI / Async | clap / Tokio |
| BPF | libbpf-rs + eBPF C + Clang/LLVM |
| ELF / DWARF | object / gimli / addr2line |
| C 源码解析 | tree-sitter-c |
| 控制协议 | Protobuf + length-delimited framing |
| 配置及序列化 | serde |
| 元数据 | SQLite |
| 日志 | tracing / tracing-subscriber |
| FlameGraph | inferno |
| Timeline | Perfetto |
| GDB | GDB/MI |
| 离线大规模分析 | Arrow / Parquet（后期） |

首期可以受控封装 trace-cmd、bpftrace、perf，随后逐步迁移至 libbpf-rs；不同时维护 Aya 和 libbpf 两套正式采集引擎。

## 6. Build Registry

保证源码、构建、符号、运行实例和探针的一致性。不能仅以 `uname -r` 判断构建身份。

```json
{
  "schema_version": 1,
  "build_id": "kernel-20261205-001",
  "target": "guest-kernel",
  "architecture": "x86_64",
  "git_commit": "<commit>",
  "source_tree_hash": "<sha256>",
  "patch_hash": "<sha256>",
  "config_hash": "<sha256>",
  "elf_build_id": "<elf-build-id>",
  "compiler": {"name": "gcc", "version": "<version>"},
  "artifacts": {
    "boot_image": "vmlinux",
    "debug_image": "vmlinux.debug",
    "system_map": "System.map",
    "btf": "vmlinux.btf",
    "config": ".config"
  }
}
```

```bash
ntrace build register --type kernel --source /src/linux \
  --vmlinux /build/linux/vmlinux --config /build/linux/.config
ntrace build register --type vmm --binary /opt/firecracker/firecracker \
  --source /src/firecracker
ntrace build list
ntrace build inspect kernel-20261205-001
```

| 条件 | 策略 |
|---|---|
| Build ID 匹配 | 正常使用符号 |
| 不匹配 | 拒绝源码级探针与严格覆盖率 |
| BTF 缺失 | 尝试 kprobe / ftrace |
| DWARF 缺失 | 禁用源码行映射 |
| ELF 符号缺失 | 可用符号或原始地址降级 |
| 模块重载 | 刷新模块地址和代际 |
| 未提交代码 | 保存源码快照或 Diff |
| KASLR 开启 | 使用运行时地址映射 |

运行身份通过内核 notes、构建标记、启动镜像登记等验证。ELF Build ID 与 NTrace 自定义 build_id 分开保存。

## 7. Target Registry 与 Capability Manager

```rust
enum TargetKind { NativeLinux, Firecracker, RemoteLinux }
```

```yaml
target:
  id: vm-001
  kind: firecracker
  runtime:
    pid: 18240
    process_start_time: 812390
    vm_instance_id: vm-instance-001
    vm_epoch: 1
  firecracker:
    api_socket: /run/nest/vm-001/api.sock
    vsock_socket: /run/nest/vm-001/vsock.sock
    gdb_socket: /run/nest/vm-001/gdb.sock
  guest:
    cid: 3
    agent_port: 19090
    kernel_build: kernel-20261205-001
  vmm:
    build: firecracker-20261205-001
```

PID 必须结合进程启动时间或 pidfd 验证。VM 重启、恢复等操作应更新 epoch。

`ntrace doctor vm-001` 检测连接、Build ID、ftrace、BTF、fentry/fexit、PMU、KVM 事件、USDT、GDB Stub、GCOV/KCOV、vsock。不能只检查文件存在，权限允许时应执行最小探针加载测试。

```mermaid
flowchart TD
    A[Function Probe] --> B{fentry supported?}
    B -->|Yes| C[fentry / fexit]
    B -->|No| D{kprobe supported?}
    D -->|Yes| E[kprobe / kretprobe]
    D -->|No| F{ftrace supported?}
    F -->|Yes| G[ftrace]
    F -->|No| H[Unsupported]
```

降级不得静默改变采集语义。例如普通 function tracer 不能冒充参数采集成功。

## 8. Session Manager

所有探针、缓冲、调试器、时钟和资源映射均归属 Session。

```mermaid
stateDiagram-v2
    [*] --> Created
    Created --> Preparing
    Preparing --> Prepared
    Prepared --> Armed
    Armed --> Warmup
    Warmup --> Recording
    Recording --> Freezing
    Freezing --> Collecting
    Collecting --> Analyzing
    Analyzing --> Cleanup
    Preparing --> Aborting
    Armed --> Aborting
    Recording --> Aborting
    Collecting --> Aborting
    Analyzing --> Aborting
    Aborting --> Cleanup
    Cleanup --> Completed
    Cleanup --> Partial
    Cleanup --> Failed
```

```rust
struct TraceSession {
    id: SessionId,
    target_id: TargetId,
    mode: TraceMode,
    state: SessionState,
    plan: ProbePlan,
    limits: ResourceLimits,
    created_at_ns: u64,
    started_at_ns: Option<u64>,
    stopped_at_ns: Option<u64>,
    build_ids: Vec<BuildId>,
}
```

```mermaid
sequenceDiagram
    participant C as CLI
    participant D as ntraced
    participant H as Host Capture
    participant G as Guest Agent
    participant W as Workload
    C->>D: Create Session
    D->>G: Capability / Build Check
    D->>H: Prepare / Arm
    D->>G: Prepare / Clock Calibration / Arm
    D->>W: Warmup
    D->>H: Start Capture
    D->>G: Start Capture
    D->>W: Start Workload
    Note over H,G: Buffered mode: no event streaming
    W-->>D: Workload Finished
    D->>G: Stop Capture
    D->>H: Stop Capture
    D->>G: Final Clock Calibration
    G-->>D: Batch Trace Data
    H-->>D: Host Trace Data
    D->>D: Normalize / Correlate / Analyze / Cleanup
    D-->>C: Report
```

实际启停时间分别记录。严格低干扰模式预先下发计划，通过 Guest 本地定时器或 workload marker 控制窗口，避免测试期间发送采集控制消息。失败、取消和部分成功都必须清理资源并保留有效证据。

```yaml
limits:
  max_duration_seconds: 60
  max_probes: 128
  guest_buffer_mb: 32
  host_buffer_mb: 256
  max_artifact_mb: 2048
  max_event_rate: 100000
  cleanup_timeout_seconds: 10
  lease_timeout_seconds: 120
```

控制端异常退出后，租约到期自动停止并清理。不能只依赖连接存活判断会话生命周期。

## 9. Probe Planner

```mermaid
flowchart TD
    A[Git Diff] --> B[C Source Parser]
    B --> C[Build Dependency Resolver]
    C --> D[ELF / DWARF / BTF]
    D --> E{Runtime code exists?}
    E -->|No| F[Not Built / Optimized Out]
    E -->|Yes| G[Capability Resolver]
    G --> H[Probe Selection]
    H --> I[Plan Validator]
    I --> J[Executable Probe Plan]
```

输入支持 Git revision range、working tree、函数、源码行、子系统。头文件、宏、内联函数需结合编译单元、构建依赖和 DWARF inline 信息处理；不能只靠正则解析 Diff。删除代码使用行为回归测试，不直接统计触达率。

```bash
ntrace plan vm-001 --source /src/linux --git-diff HEAD~1..HEAD
ntrace plan vm-001 --git-diff working-tree
ntrace plan vm-001 --function handle_mm_fault
ntrace plan vm-001 --source-line mm/memory.c:1280
ntrace plan vm-001 --subsystem virtio
```

```yaml
version: 1
target: vm-001
mode: guest
source:
  repository: /src/linux
  revision: HEAD~1..HEAD
  build_id: kernel-20261205-001
probes:
  - id: p001
    type: function
    symbol: handle_mm_fault
    engine:
      preferred: fentry
      fallback: [kprobe, ftrace]
    metrics: [count, latency, retval]
  - id: p002
    type: source_line
    file: mm/memory.c
    line: 1280
    metrics: [hit_count]
  - id: p003
    type: tracepoint
    event: nest:memory_alloc
    fields: [request_id, size, result]
capture:
  mode: aggregation
  duration_seconds: 15
  guest_buffer_mb: 32
filters:
  comm: sandbox-agent
output:
  raw: true
  summary: true
  perfetto: false
```

每个探针独立记录 `PLANNED / RESOLVED / ATTACHED / ACTIVE / DETACHED / FAILED / UNSUPPORTED / NOT_BUILT / OPTIMIZED_OUT`。加载失败不能解释为零次执行；fallback 只有满足所需指标时才能算成功。

## 10. Capture Engine

```rust
#[async_trait::async_trait]
trait CaptureEngine: Send + Sync {
    async fn capabilities(&self) -> Result<Capabilities>;
    async fn prepare(&mut self, plan: &ProbePlan) -> Result<PreparedCapture>;
    async fn arm(&mut self) -> Result<()>;
    async fn start(&mut self) -> Result<()>;
    async fn stop(&mut self) -> Result<()>;
    async fn collect(&mut self) -> Result<CaptureArtifact>;
    async fn cleanup(&mut self) -> Result<()>;
}
```

以上接口为设计示意，实际实现需处理取消安全、资源所有权及 RAII。

| Backend | 用途 |
|---|---|
| Ftrace | 函数调用树、静态事件 |
| BPF | 参数、返回值、延迟、聚合 |
| Perf | CPU 采样及性能事件 |
| GCOV | 行与分支覆盖 |
| KCOV | 输入驱动的 PC 覆盖 |
| USDT | VMM 稳定探针 |
| Console | Panic/Oops 日志 |
| GDB | 交互式源码调试，独立于性能采集 |

ftrace 优先使用 `tracefs` instance：

```bash
mkdir /sys/kernel/tracing/instances/ntrace-001
```

全局设置通过全局锁管理，退出后恢复原值。BPF link、Map、程序按 Session 管理，默认不永久 pin；确需 pin 时使用专属路径及租约回收。延迟配对必须处理递归、重入、CPU/线程上下文及异步请求身份。

## 11. 低干扰采集

| 模式 | 数据方式 | 适用场景 |
|---|---|---|
| Aggregation | BPF Map 内聚合，结束后导出 | 次数、错误率、延迟分布 |
| Buffered | 有界内存事件，结束后批量回传 | 调用树、跨层时间轴 |
| Streaming | 实时回传 | 卡死、长时间异常、故障诊断 |

```mermaid
flowchart LR
    K[Kernel Probes] --> B[BPF Map / Ring Buffer / Tracefs]
    B --> A[Aggregation]
    B --> C[Bounded Event Buffer]
    B --> D[Live Streaming]
    A --> E[Export after stop]
    C --> E
    E --> V[Vsock]
    D --> V
    V --> H[Host Collector]
```

Buffered 模式测试窗口内不通过 vsock 推流。可在停止后读取内核 buffer，也可在窗口内搬运至预分配用户态内存；后一种需要计量 Agent 调度和复制开销。禁止宣称零干扰。

容量公式：`memory_bytes = events_per_second × event_bytes × duration_seconds`，建议额外预留 25%，实际需测量元数据、对齐及副本开销。

| 事件率 | 事件大小 | 时长 | 有效载荷 | 加 25% 余量 |
|---:|---:|---:|---:|---:|
| 10,000/s | 64 B | 15 s | 9.16 MiB | 11.44 MiB |
| 100,000/s | 64 B | 15 s | 91.55 MiB | 114.44 MiB |
| 1,000,000/s | 64 B | 15 s | 915.53 MiB | 1144.41 MiB |

```rust
struct CaptureStats {
    attempted: u64,
    recorded: u64,
    dropped: u64,
    overwritten: u64,
    filtered: u64,
    bytes_written: u64,
}
```

无法统计的字段应为 Unknown（实际实现可采用 Option），不能填零。后端支持的 overflow 策略需显式声明。采集报告包含事件丢失、时钟误差、精确关联比例、CPU 开销、吞吐变化及结果有效性。

## 12. 通信协议

首期支持 CLI → Daemon UDS、Host Daemon → Guest Agent Firecracker UDS-vsock。TCP/TLS、原生 vsock 和共享内存后续实现。

```mermaid
sequenceDiagram
    participant H as ntraced
    participant F as Firecracker
    participant G as ntrace-agent
    G->>G: Listen AF_VSOCK port 19090
    H->>F: Connect Unix Socket
    H->>F: CONNECT 19090
    F->>G: Establish Guest Connection
    F-->>H: OK assigned_port
    H->>G: HELLO
    G-->>H: HELLO_ACK
    H->>G: PREPARE
    G-->>H: Ready
```

Firecracker Host 侧不是普通 AF_VSOCK 连接，必须适配 UDS 握手。不能假设 trace-cmd 原生 vsock agent 可直接连接 Firecracker。

Wire Protocol：长度前缀 + Protobuf 控制消息，二进制事件块分离。明确最大帧长度、字节序、协议版本、消息类型、flags、request_id、payload。

| 消息 | 职责 |
|---|---|
| HELLO / HELLO_ACK | 版本协商、实例确认 |
| CAPABILITIES / BUILD_INFO | 能力、构建信息 |
| PREPARE / ARM / START / STOP | 会话控制 |
| STATUS / CLOCK_SYNC | 状态与时钟校准 |
| FETCH / DATA_CHUNK / ACK | 数据传输 |
| CANCEL / CLEANUP / ERROR | 取消、回收、错误 |

断线后在租约内继续本地采集，结束后保留有界结果；重连允许断点续传和重复请求去重，VM epoch 变化禁止恢复旧运行状态。

```rust
struct DataChunk {
    artifact_id: u64,
    offset: u64,
    length: u32,
    checksum: u32,
    payload: Vec<u8>,
}
```

## 13. Unified Event Schema

```rust
struct StreamHeader {
    schema_version: u16,
    session_id: u128,
    target_id: u128,
    vm_instance_id: Option<u128>,
    vm_epoch: u64,
    stream_id: u32,
    source: EventSource,
    clock_domain: u32,
    clock_epoch: u32,
}
struct EventHeader {
    event_type: u16,
    flags: u16,
    payload_size: u32,
    timestamp: u64,
    sequence: u64,
    cpu_id: u32,
    pid: u32,
    tid: u32,
}
enum EventSource {
    NativeKernel, GuestKernel, HostKernel, Kvm, Vmm, Backend, Agent, Debugger,
}
```

Rust struct 是逻辑模型，不直接作为 wire layout。必须明确序列化、版本兼容、命名空间、长度和边界。高频事件通过 Stream Header 共用不变字段。

事件族：`session.*`、`clock.*`、`resource.*`、`function.*`、`source_line.*`、`syscall.*`、`scheduler.*`、`memory.*`、`kvm.*`、`virtio.*`、`backend.*`、`interrupt.*`、`coverage.*`、`debug.*`、`crash.*`。

典型事件：function.enter/exit、virtio.request_submit、virtio.queue_notify、virtio.descriptor_pop/used、virtio.request_complete、backend.submit/complete、kvm.vcpu_enter/exit、clock.calibration、resource.queue_register/reset、session.event_loss。名称是统一语义，不表示上游已存在同名探针。

原始数据保留，标准事件可重新生成。

## 14. Clock Engine

| 来源 | 时间域 |
|---|---|
| Guest BPF | Guest monotonic |
| Host BPF | Host monotonic |
| Host/Guest ftrace | 实际 trace_clock |
| VMM USDT | Host 探针时钟 |
| 用户态事件 | 显式指定 clock |
| perf | 实际 perf clock 配置 |

不能通过设置 ftrace `x86-tsc` 改变 BPF helper 时钟。不能假设 TSC_OFFSET 足以描述所有时钟关系。

```rust
struct ClockMapping {
    source_clock: u32,
    target_clock: u32,
    scale: f64,
    offset_ns: i64,
    uncertainty_ns: u64,
    epoch: u32,
}
```

统一映射：`T_host = a × T_guest + b`。

### Basic：四时间戳握手（首期）

```mermaid
sequenceDiagram
    participant H as Host
    participant G as Guest
    H->>G: Sync request at t1
    Note over G: Receive at t2
    G->>H: Sync response at t3
    Note over H: Receive at t4
```

- Guest 相对 Host 偏移：`theta = ((t2-t1)+(t3-t4))/2`
- RTT：`(t4-t1)-(t3-t2)`
- 测试前后重复校准，优先选择低 RTT 样本，估算漂移及不确定度。
- 在时钟速率稳定且忽略采集误差的简化模型下，偏移误差上界约为 RTT/2。

### Advanced / Hardware（后期）

使用经验证的 TSC offset、scaling 和时钟转换，或共享硬件计数器映射。考虑 vCPU 差异、迁移、快照恢复、嵌套虚拟化和 ARM64。TSC offset 事件可能无法提供初始状态，不能单独依赖。

原始时间戳、时钟域、epoch、CPU、误差全部保留。跨域阶段耗时接近或小于不确定度，标记 `LOW_PRECISION`。同域延迟无需引入跨域校准误差。

## 15. Cross-layer Correlation Engine

### 请求身份（首期 split virtqueue）

```rust
struct VirtioRequestKey {
    vm_instance_id: u128,
    vm_epoch: u64,
    device_id: u32,
    queue_index: u16,
    queue_epoch: u32,
    avail_seq: u64,
    desc_head_idx: u16,
}
```

Descriptor head 会复用，不是全局请求 ID。Guest/VMM 必须一致扩展 16 位 avail index，处理回绕、重置、事件丢失和快照恢复。Packed ring 需要独立适配。

### Resource Registry

```text
VM Instance / Epoch
├── vCPU: guest_cpu_id -> host_tid
├── Device: guest_identity -> vmm_identity + generation
├── Virtqueue: index + epoch + descriptor state
├── Notify: doorbell address + value + eventfd identity
├── Eventfd: owner + object identity + generation
└── Interrupt: route + vector + generation
```

FD 仅在所属进程有意义；内核对象地址可能复用。资源注册、绑定、销毁、重置事件必须更新映射。KVM fast path 不一定触发预期全部 MMIO 事件。

### 因果关系图

```mermaid
flowchart LR
    R1[Guest Request A] --> N[Notify Batch]
    R2[Guest Request B] --> N
    N --> K[KVM / ioeventfd]
    K --> Q[VMM Queue Batch]
    Q --> A[Backend Request A]
    Q --> B[Backend Request B]
    A --> UA[Used Descriptor A]
    B --> UB[Used Descriptor B]
    UA --> I[IRQ Batch]
    UB --> I
    I --> CA[Guest Complete A]
    I --> CB[Guest Complete B]
    R1 -.Request Identity.-> CA
    R2 -.Request Identity.-> CB
```

Doorbell、eventfd、请求、IRQ 是多对多关系。通知抑制、合并、轮询、异步 I/O 等允许缺失或可选节点。

关联步骤：按 VM/epoch 隔离；解析设备队列；恢复索引生命周期；匹配 Guest Submit 与 Descriptor Pop；匹配 Backend Submit/Complete；匹配 Used 与 Guest Complete；补充通知和 IRQ 批次；验证时钟与丢失；输出因果图。

| Confidence | 语义 |
|---|---|
| Exact | 明确共享身份直接匹配 |
| Derived | 可靠队列状态或批次推导 |
| Inferred | 根据时间与资源推测 |
| Unknown | 证据不足 |

可信度作用于每条边。推测关联不能用于严格性能门禁，宁可 Unknown，不生成虚假的完整链。

示例（模拟数据，非实测）：Guest 请求端到端 86.4 μs，Backend I/O 49.7 μs，同域测量；Guest/Host 校准误差 ±2 μs。精确请求匹配不意味着通知、中断关联和跨域耗时均精确。

## 16. Firecracker 集成

| 模式 | 是否修改 Firecracker | 功能 |
|---|---|---|
| Standard | 否 | Guest 调试、KVM 跟踪、VMM perf、临时 uprobes |
| Instrumented | 是 | 稳定 USDT ABI、资源注册、精确请求关联 |

基本功能不强制修改 Firecracker。只有需要稳定 VMM 埋点和精确请求关联时才增加补丁。设备线程模型、后端实现和探针位置必须以目标 commit 为准，不能假设所有设备均由独立 epoll 线程处理。

### USDT ABI

拟议 provider：`ntrace_vmm`。

| Probe | 参数 |
|---|---|
| vm_start | vm_id |
| vcpu_register | vcpu_id, host_tid |
| device_register | device_id, type |
| queue_register | device_id, queue_index, epoch |
| queue_notify | queue_id, batch_id |
| descriptor_pop | queue_id, avail_seq, head_idx |
| backend_submit | request_id, opcode, size |
| backend_complete | request_id, result |
| descriptor_used | queue_id, avail_seq, head_idx |
| irq_signal | irq_route, batch_id |
| queue_reset | queue_id, epoch |
| vm_stop | vm_id, reason |

```bash
# 自定义 feature，尚需实现，不是上游标准 feature
cargo build --release --features ntrace-usdt
```

```text
integrations/firecracker/
├── patches/
│   ├── 0001-ntrace-feature.patch
│   ├── 0002-ntrace-resource-events.patch
│   ├── 0003-ntrace-virtio-blk.patch
│   └── 0004-ntrace-virtio-net.patch
└── probe-manifest.yaml
```

Manifest 记录支持的 commit、符号、provider、参数 ABI。临时排障允许 uprobe，长期埋点使用 USDT；必须验证 release/LTO、编译器和参数求值开销。

## 17. GDB Debug Coordinator

```mermaid
flowchart TB
    D[ntrace debug] --> C[Debug Coordinator]
    C --> G[Guest GDB]
    C --> V[VMM GDB]
    C --> N[Native KGDB Adapter]
    G --> S[Firecracker GDB Stub]
    V --> F[Firecracker Process]
    S --> K[Guest Kernel]
```

| 模式 | Guest GDB | VMM GDB |
|---|---|---|
| Guest Debug | 允许主动控制 | 禁止主动暂停 |
| VMM Debug | 暂停操作或断开 | 允许主动控制 |
| Coordinated Debug | 受控切换 | 受控切换 |
| Performance Trace | 禁止暂停 | 禁止暂停 |

Host GDB all-stop 可能使 Firecracker GDB Stub 无法响应。non-stop 也不能保证不存在锁依赖。第一版不支持任意双端同时暂停；性能会话与交互式暂停默认互斥。Native 内核需要 KGDB 等适当目标调试机制。

```bash
ntrace debug guest vm-001 --break start_kernel
ntrace debug guest vm-001 --break handle_mm_fault
ntrace debug guest vm-001 --break mm/memory.c:1280
ntrace debug vmm vm-001 --break process_queue
```

P0 验证目标版本 GDB feature 和启动配置。Guest 早期启动可尝试硬件断点 `hbreak start_kernel`，使用匹配 vmlinux 符号及合适的 KASLR 配置；具体断点能力以目标版本验证为准。watchdog 参数仅按需用于专用调试 profile。

## 18. Coverage Analyzer

| 类型 | 后端 | 语义 |
|---|---|---|
| Function Reachability | ftrace / eBPF | 修改函数是否触达 |
| Source Reachability | DWARF + 动态探针 | 指定指令位置是否执行 |
| Line / Branch Coverage | GCOV | 编译插桩意义上的行和分支覆盖 |
| PC Coverage | KCOV | 测试输入相关的执行 PC 覆盖 |

不能合并为一个未经定义的覆盖率。KCOV 默认不完整覆盖 IRQ、调度器和异步线程，需要适当 remote coverage 注解；源码位置命中也不保证对应行的所有机器指令均执行。

```bash
ntrace coverage vm-001 --git-diff HEAD~1..HEAD \
  --engine gcov --output coverage.json
```

示例报告（模拟）：

| 状态 | 修改行数 |
|---|---:|
| Covered | 32 |
| Not Covered | 8 |
| Not Built | 5 |
| Unresolved | 3 |
| 合计 | 48 |

可验证行覆盖率为 32/40 = 80%。另有 3 行无法解析，不能声称全部修改已验证。删除行使用行为回归，未编译代码应明确报告条件配置。

```yaml
coverage_gate:
  min_changed_line_coverage: 0.85
  min_changed_function_reachability: 1.0
  allow_not_built: true
  allow_unresolved: false
  fail_on_probe_attach_error: true
  fail_on_invalid_build_identity: true
```

GCOV 建议针对目标编译单元插桩，例如 `GCOV_PROFILE_my_module.o := y`；测试前重置计数需独占资源。保留匹配的编译产物及覆盖率数据。覆盖率构建不用于正式性能基线。

## 19. Performance Analyzer

| 分析 | 输出 |
|---|---|
| Function Latency | Histogram、P50/P95/P99 |
| CPU Profiling | Guest / Host / VMM FlameGraph |
| Scheduler Analysis | Run queue、Off-CPU time |
| KVM Analysis | VM Exit 分布及虚拟化开销 |
| Backend Analysis | Host I/O 请求及等待时间 |
| Cross-layer Analysis | 请求时间轴及关键路径 |

Guest PMU 可用性通过实际能力探测决定。Host `perf kvm` 在适当条件下采集 Guest IP，但仅提供 kallsyms 不保证完整 Guest unwind；CPU 采样不是跨层因果调用链。

```bash
# 在对应 Host / Guest 环境中按能力执行
perf list
perf stat -e cycles,instructions,task-clock -- sleep 1
perf record -e cpu-clock -F 99 -a -g -- sleep 15
perf kvm stat record -a -- sleep 10
perf kvm stat report
ntrace compare session-base session-patch
```

模拟回归报告：

| 指标 | Baseline | Patched | 变化 |
|---|---:|---:|---:|
| IOPS | 100,000 | 106,200 | +6.2% |
| P50 | 42.5 μs | 38.1 μs | -10.4% |
| P95 | 85.4 μs | 72.2 μs | -15.5% |
| P99 | 125 μs | 102 μs | -18.4% |
| VM Exit/s | 80,000 | 68,000 | -15% |

```yaml
benchmark:
  host_cpu_affinity: "4-7"
  guest_vcpus: 2
  guest_memory_mb: 512
  warmup_seconds: 10
  duration_seconds: 30
  repetitions: 5
  workload: fio
  workload_config_hash: "<sha256>"
  cpu_governor: performance
  capture_mode: aggregation
```

记录 Host 负载、NUMA、CPU 频率、缓存状态、虚拟设备配置、软件版本，比较多次重复测试及波动，不能以一次采样断言性能改善。

四组观测开销对照：Production 不跟踪；Tracing 不启用探针；Tracing + Aggregation；Tracing + Full Trace。必要时单独比较采集后数据回传时间。

## 20. Crash Analyzer / Flight Recorder

覆盖 Kernel Panic、Oops、Soft/Hard Lockup、Hung Task、Guest Agent 无响应、VMM Crash、KVM Failure、Transport Failure、OOM。

```mermaid
flowchart TD
    G[Guest console / stack / flight recorder] --> A[Crash Analyzer]
    H[Host trace / VMM logs / process state] --> A
    B[Build ID / Symbols] --> A
    A --> R[Crash report: last evidence / pending requests / diagnosis]
```

| 阶段 | 实现 |
|---|---|
| P0 | 串口、Firecracker 日志、Host buffer |
| P1 | 低频关键 Guest 事件实时保全 |
| P2 | 共享内存 Flight Recorder |
| P3 | 受支持的 Guest 内存取证 |

Guest panic 可能导致普通 BPF/ftrace 缓冲无法回传，不保证无损保全。共享内存可研究 virtio-pmem 或其他映射机制，但 BPF Ring Buffer 不会自动成为共享区。

共享记录需有 magic、version、vm_epoch、capacity、write_seq、committed_seq、lost_events；实现原子操作、内存屏障、提交协议和 Host 边界校验。必须验证一致性、权限、崩溃可见性与持久化语义。Guest 内存数据始终视为不可信输入。

## 21. 数据存储

```text
/var/lib/ntrace/sessions/<session-id>/
├── manifest.json
├── plan.yaml
├── capabilities.json
├── builds.json
├── clocks.json
├── resources.json
├── raw/
│   ├── guest/
│   │   ├── ftrace.dat
│   │   ├── ebpf.bin
│   │   └── coverage/
│   ├── host/
│   │   ├── kvm.dat
│   │   ├── perf.data
│   │   └── vmm.bin
│   └── logs/{console.log,firecracker.log}
├── normalized/events.bin
├── analysis/
│   ├── summary.json
│   ├── latency.json
│   ├── coverage.json
│   ├── correlation.json
│   └── capture-quality.json
└── exports/
    ├── timeline.perfetto-trace
    ├── flamegraph.svg
    └── report.md
```

Raw 为不可被分析覆盖的证据；Normalized 与 Analysis 可重复生成。SQLite 仅保存元数据，高频事件批量写二进制文件，后续可导出 Parquet / DuckDB。

| 表 | 用途 |
|---|---|
| targets | 调试目标 |
| target_instances | 运行实例及 epoch |
| builds | 构建记录 |
| build_artifacts | 符号产物 |
| sessions | 采集会话 |
| session_probes | 探针状态 |
| session_artifacts | 文件和校验值 |
| clock_mappings | 时钟映射 |
| session_metrics | 汇总指标 |
| audit_events | 审计 |

## 22. CLI 与 SDK

下列为面向完整设计的接口。当前 `doctor`、`cross` 与 `export` 的参数和运行方式见 [NTrace 使用说明](../../kernel/ntrace/README.md)。

```text
ntrace
├── doctor
├── target {add,list,inspect,remove}
├── build {register,list,inspect}
├── probe {list,resolve,validate}
├── plan
├── record
├── stop
├── graph
├── latency
├── profile
├── cross
├── coverage
├── debug {guest,vmm,native}
├── crash
├── session {list,status,inspect,cleanup}
├── analyze
├── compare
└── export
```

### 使用场景

```bash
# A. 内核补丁自动验证
ntrace build register --type kernel --source ~/src/linux \
    --vmlinux ~/build/linux/vmlinux
ntrace doctor vm-001
ntrace plan vm-001 --source ~/src/linux \
    --git-diff HEAD~1..HEAD --output plan.yaml
ntrace record vm-001 --plan plan.yaml --duration 15s

# B. 指定函数
ntrace graph vm-001 --function handle_mm_fault --depth 5
ntrace latency vm-001 --function handle_mm_fault --duration 10s

# C. 跨层 I/O
ntrace cross vm-001 --device virtio-blk --duration 15s --capture buffered
ntrace export session-001 --format perfetto

# D. Native Linux
ntrace graph local --function vfs_read
ntrace latency local --function try_to_wake_up

# E. CPU 火焰图
ntrace profile vm-001 --layer guest --duration 30s
ntrace profile vm-001 --layer vmm --duration 30s

# F. 崩溃定位
ntrace crash vm-001 --latest
ntrace session inspect session-001
ntrace analyze session-001
```

查询、状态及分析支持 `--format text|json|yaml`。

```json
{
  "status": "failed",
  "code": "BUILD_ID_MISMATCH",
  "message": "Running kernel does not match registered symbols",
  "retryable": false,
  "details": {}
}
```

| Exit Code | 语义 |
|---:|---|
| 0 | 成功 |
| 1 | 通用错误 |
| 2 | 参数错误 |
| 3 | Target 不可用 |
| 4 | Capability 不支持 |
| 5 | Build ID 不匹配 |
| 6 | Probe 加载失败 |
| 7 | 采集结果不完整 |
| 8 | 覆盖率门禁失败 |
| 9 | 性能门禁失败 |
| 10 | 权限不足 |

## 23. NestOS / AI Agent 集成

```mermaid
flowchart TB
    A[NestOS Agent Runtime] --> B[Coding Agent]
    B --> C[Kernel Build System]
    C --> D[Sandbox Manager]
    D --> G[Firecracker microVM]
    B --> E[NTrace SDK]
    E --> F[ntraced]
    F --> G
    F --> H[Verification Report]
    H --> B
```

受控 Agent Tools：

```text
ntrace.get_capabilities
ntrace.list_targets
ntrace.register_build
ntrace.generate_plan
ntrace.validate_plan
ntrace.start_session
ntrace.get_session_status
ntrace.stop_session
ntrace.get_coverage
ntrace.get_performance
ntrace.get_crash_report
ntrace.compare_sessions
```

```mermaid
flowchart TD
    A[Agent 修改内核] --> B[编译]
    B --> C{成功?}
    C -->|否| A
    C -->|是| D[启动测试 VM]
    D --> E[分析 Diff / 生成 Probe Plan]
    E --> F[执行测试]
    F --> G[触达率与覆盖率]
    G --> H{覆盖率通过?}
    H -->|否| I[补充测试]
    I --> F
    H -->|是| J[性能回归与故障检测]
    J --> K{通过?}
    K -->|否| A
    K -->|是| L[验证报告]
```

Agent 无任意 Host root shell、任意 GDB 命令或无限制 BPF 加载权限。工具调用必须校验目标 VM、Probe Plan、资源上限和角色权限。

## 24. 安全与权限

| 角色 | 权限 |
|---|---|
| Viewer | 查看授权报告 |
| Developer | 授权 VM 标准跟踪 |
| Debugger | 指定 VM GDB |
| CI Agent | 批准的测试计划 |
| Administrator | 管理构建、策略、配置 |

Host 所需 capability 按内核和后端探测，可涉及 CAP_BPF、CAP_PERFMON、CAP_SYS_PTRACE，部分旧内核或 tracefs 操作需要更高权限。不能假设这些能力可以互相替代。

```yaml
security:
  allow_arbitrary_bpf: false
  allow_arbitrary_host_exec: false
  allow_kernel_memory_dump: false
  allow_guest_memory_dump: false
  allow_gdb_in_production: false
  require_build_identity: true
  max_probes_per_session: 128
  max_sessions_per_vm: 1
  audit:
    enabled: true
```

校验 ELF、DWARF、BPF 程序和 Guest 数据。UDS 接口进行本地身份与目标授权检查。资源锁包括：

```text
target.debug_lock
target.capture_lock
host.tracefs_global_lock
host.perf_budget
host.bpf_memory_budget
target.coverage_reset_lock
```

GCOV reset 和全局 tracefs 设置必须独占或拒绝冲突。Host 全局探针即使按 VM 过滤也有开销与数据泄漏风险，应按最小权限限制并验证隔离。

## 25. 日志及自身可观测性

统一关联标识：request_id、session_id、task_id、target_id、vm_instance_id、probe_id、stream_id、correlation_id。

```json
{
  "level": "INFO",
  "module": "capture.bpf",
  "session_id": "session-001",
  "task_id": "attach-003",
  "target_id": "vm-001",
  "probe_id": "p001",
  "event": "probe_attached",
  "engine": "fentry",
  "function": "handle_mm_fault",
  "duration_ms": 8
}
```

```text
ntrace_sessions_active
ntrace_sessions_failed_total
ntrace_probes_attached
ntrace_probe_attach_failures_total
ntrace_events_received_total
ntrace_events_dropped_total
ntrace_buffer_bytes
ntrace_clock_uncertainty_ns
ntrace_correlation_unknown_total
ntrace_transport_reconnects_total
ntrace_cleanup_failures_total
```

第一版通过 CLI 和本地状态接口查询，不要求 Prometheus。

## 26. 构建配置

```text
integrations/linux/configs/
├── base.config
├── production.fragment
├── tracing.fragment
├── gdb.fragment
├── gcov.fragment
├── kcov.fragment
├── kasan.fragment
├── kcsan.fragment
└── lockdep.fragment
```

### Tracing Profile

```ini
CONFIG_TRACING=y
CONFIG_FTRACE=y
CONFIG_FUNCTION_TRACER=y
CONFIG_FUNCTION_GRAPH_TRACER=y
CONFIG_DYNAMIC_FTRACE=y
CONFIG_BPF=y
CONFIG_BPF_SYSCALL=y
CONFIG_BPF_JIT=y
CONFIG_BPF_EVENTS=y
CONFIG_KPROBES=y
CONFIG_KPROBE_EVENTS=y
CONFIG_PERF_EVENTS=y
CONFIG_KALLSYMS=y
CONFIG_KALLSYMS_ALL=y
CONFIG_DEBUG_INFO_DWARF4=y
CONFIG_DEBUG_INFO_BTF=y
CONFIG_VSOCKETS=y
CONFIG_VIRTIO_VSOCKETS=y
```

### GDB Profile

```ini
CONFIG_DEBUG_KERNEL=y
CONFIG_DEBUG_INFO_DWARF4=y
CONFIG_GDB_SCRIPTS=y
CONFIG_KALLSYMS=y
CONFIG_KALLSYMS_ALL=y
```

### Coverage Profiles

```ini
# gcov.fragment
CONFIG_DEBUG_FS=y
CONFIG_GCOV_KERNEL=y
```

```ini
# kcov.fragment
CONFIG_DEBUG_FS=y
CONFIG_KCOV=y
CONFIG_KCOV_ENABLE_COMPARISONS=y
```

KASAN、KCSAN、Lockdep、GCOV、KCOV 单独按任务选用，不能任意混用并视为正常性能基线。Frame Pointer、ORC、DWARF、BTF 依赖目标版本和编译器；BTF 通常需要 pahole。输入 fragment 不代表实际启用，必须核查最终 `.config`。

```bash
# 在 Linux 源码根目录中，使用实际配置片段路径
./scripts/kconfig/merge_config.sh -m \
    configs/base.config configs/tracing.fragment
make olddefconfig
make -j$(nproc)
```

构建后检查最终配置、提取 ELF Build ID、计算 hash、归档符号/System.map/BTF、生成 Manifest 并注册。

| Firecracker Profile | 特性 |
|---|---|
| Production | 原生产配置 |
| Tracing | Release 优化 + 调试符号 + 可选 USDT |
| Debug | GDB Stub + 完整符号 |
| Instrumented | NTrace USDT / Resource Events |

GDB 编译 feature 及适用架构需按目标版本验证；性能分析优先使用 release 优化级别。

## 27. 实施路线图

| 阶段 | 交付 | 验收 |
|---|---|---|
| P0 基础验证 | Kernel Config、Build Registry、GDB、ftrace、bpftrace、串口 | 修改函数触达、符号一致、基本连接 |
| P1 MVP | CLI、Daemon、Agent、vsock、Session、基础采集 | Host 一键采集 Guest 函数 |
| P2 源码驱动 | Git Diff、Symbol Resolver、Planner、Coverage | 自动补丁验证报告 |
| P3 跨层 | Clock、KVM、USDT、Resource Registry、Correlation | virtio-blk 请求可靠关联 |
| P4 性能与故障 | 回归、低干扰、Flight Recorder、Perfetto | 跨层延迟和崩溃定位 |
| P5 平台化 | SDK、Agent Tools、CI、扩展设备 | 自动化内核验证闭环 |

### P0：技术验证

| 任务 | 验收 |
|---|---|
| Firecracker GDB | 能断住 Guest 内核函数 |
| Guest ftrace | 能获取修改函数调用树 |
| Guest BPF | 次数、返回值、耗时 |
| Guest vsock | Host 双向通信 |
| Build Identity | 识别错误符号 |
| Host KVM Probe | 目标 VM 的 KVM 事件 |
| Console Capture | 测试 Panic 日志保留 |

### P1：最小可用接口

`target add`、`build register`、`doctor`、`graph`、`latency`、`record`、`session list`、`session inspect`、`stop`。

优先通过受控现有工具后端跑通闭环，再逐步实现原生 libbpf-rs 后端。

### P2：Git Diff 自动化

`plan --git-diff`、`record --plan`、`coverage --git-diff`，生成实际执行证据。

### P3：跨层联调

首个设备仅 virtio-blk。先确定性单队列，后多队列、异步完成、索引回绕、队列重置、通知抑制。virtio-net、pmem、fs 和外部后端后续逐个适配。

## 28. 开发任务分工

| 编号 | 模块 | 主要交付 | 依赖 |
|---|---|---|---|
| T01 | Workspace/Core | 工程骨架、公共类型 | 无 |
| T02 | Build Registry | Manifest、符号验证 | T01 |
| T03 | Target Registry | VM 生命周期 | T01 |
| T04 | Transport | UDS、Firecracker vsock | T01 |
| T05 | Protocol | 控制及事件协议 | T01 |
| T06 | Session Manager | 状态机、取消、租约 | T03、T05 |
| T07 | Guest Agent | Guest 控制及采集 | T04、T05 |
| T08 | Ftrace Backend | 函数图、事件 | T07 |
| T09 | BPF Backend | 参数、次数、延迟 | T07 |
| T10 | Host Capture | KVM、VMM | T03、T06 |
| T11 | Symbol Resolver | ELF、DWARF、BTF | T02 |
| T12 | Probe Planner | Git Diff 自动化 | T11 |
| T13 | Artifact Store | 原始文件、报告 | T05 |
| T14 | CLI | 操作入口 | T06、T13 |
| T15 | Coverage | GCOV、KCOV、补丁报告 | T11、T12 |
| T16 | GDB Coordinator | Guest/VMM 调试 | T03、T06 |
| T17 | Clock Engine | 校准、误差 | T04、T05 |
| T18 | VMM USDT | Firecracker 补丁 | T10 |
| T19 | Resource Registry | CPU、Queue、IRQ 映射 | T03、T18 |
| T20 | Correlation | 跨层因果关系 | T17、T19 |
| T21 | Performance | 性能回归及统计 | T09、T13 |
| T22 | Crash Analyzer | 故障数据保全 | T10、T13 |
| T23 | Exporter | Perfetto、JSON、SVG | T13 |
| T24 | Agent SDK | NestOS 集成 | T14 |
| T25 | Test Framework | 自动化验收 | 全阶段持续 |

```mermaid
flowchart TD
    T01[Core] --> T02[Build]
    T01 --> T03[Target]
    T01 --> T04[Transport]
    T01 --> T05[Protocol]
    T03 --> T06[Session]
    T05 --> T06
    T04 --> T07[Agent]
    T05 --> T07
    T07 --> T08[Ftrace]
    T07 --> T09[BPF]
    T02 --> T11[Symbol]
    T11 --> T12[Planner]
    T06 --> T10[Host Capture]
    T05 --> T13[Storage]
    T08 --> MVP[P1 MVP]
    T09 --> MVP
    T06 --> MVP
    T13 --> MVP
    MVP --> AUTO[P2 Patch Verification]
    T12 --> AUTO
    T10 --> CROSS[P3 Cross-layer Trace]
    AUTO --> CROSS
    T04 --> CLOCK[Clock]
    CLOCK --> CROSS
```

## 29. 验收测试

| 编号 | 用例 | 预期 |
|---|---|---|
| TC01 | Guest 连接 | 正常建立与关闭 |
| TC02 | 错误 Build ID | 拒绝源码探针 |
| TC03 | 指定函数执行 | 正确调用次数 |
| TC04 | 函数未执行 | 有效采集时报告零次 |
| TC05 | 函数递归 | 正确配对 |
| TC06 | 探针加载失败 | 明确原因 |
| TC07 | 控制端退出 | 自动清理 |
| TC08 | Agent 重启 | 明确是否可恢复 |
| TC09 | Snapshot Restore | epoch 更新 |
| TC10 | 多 VM 采集 | 无串扰 |
| TC11 | Descriptor 复用 | 无错误关联 |
| TC12 | Virtqueue 索引回绕 | 正确恢复序号 |
| TC13 | Buffer 溢出 | 报告丢失或覆盖 |
| TC14 | 时钟校准失败 | 禁用精确跨域结论 |
| TC15 | Kernel Panic | 保留可获得证据 |
| TC16 | GDB 冲突 | 拒绝不安全操作 |
| TC17 | 传输断开 | 恢复或部分结果 |
| TC18 | 恶意 Guest 数据 | Host 不越界、不崩溃 |

### 性能及质量目标（待实测）

| 指标 | 初始目标 |
|---|---|
| 空闲 Agent RSS | ≤15 MiB，不含采集缓冲 |
| 空闲 Agent CPU | 接近空闲，不持续轮询 |
| 默认 Guest Buffer | 32 MiB，可配置 |
| Aggregation 吞吐下降 | ≤2% |
| Buffered 吞吐下降 | ≤5% |
| 默认验收负载事件丢失 | 0% |
| 单队列确定性关联率 | 100% |
| 多队列精确关联率 | ≥99% |
| 构造测试中的错误关联 | 0 |
| Session 结束探针残留 | 0 |
| 严格模式 Build Identity | 必须匹配 |
| 时钟校准质量 | 每次跨层会话报告 |
| 未知覆盖率 | 不得静默计为已覆盖 |

上述是设计目标，不是 Benchmark 实测结论。不能满足目标时应减少探针、字段、采样率，缩短采集窗口或使用聚合，并明确记录降级。

## 30. 最终技术决策

| 决策 | 方案 |
|---|---|
| 工程 | 独立 Rust Workspace |
| 部署 | CLI + Host Daemon + Guest Agent |
| Guest GDB | Firecracker GDB Stub |
| 动态跟踪 | ftrace + eBPF |
| BPF | libbpf-rs + eBPF C |
| VMM 埋点 | 可选 USDT 补丁 |
| 通信 | Firecracker UDS-vsock Adapter |
| 恢复 | Session Lease + 分块续传 |
| 采集 | Aggregation / Buffered / Streaming |
| 时钟 | Clock Domain + Mapping + Uncertainty |
| 关联 | Resource Registry + Request Key + Causal Graph |
| 覆盖率 | GCOV / KCOV / Reachability |
| 构建 | Build Registry |
| 调试冲突 | Debug Coordinator |
| 存储 | SQLite + Binary Artifacts |
| 可视化 | Perfetto + FlameGraph |
| 故障 | Console + Host Buffer + Flight Recorder |
| 自动化 | Git Diff → Probe Plan |
| Agent | 受控 SDK / Tools |
| MVP | Guest 单层验证 |
| 首个跨层设备 | virtio-blk |

## 31. 官方参考资料

- [Firecracker](https://github.com/firecracker-microvm/firecracker)
- [Firecracker GDB Debugging](https://github.com/firecracker-microvm/firecracker/blob/main/docs/gdb-debugging.md)
- [Firecracker vsock](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md)
- [Linux ftrace](https://docs.kernel.org/trace/ftrace.html)
- [Linux BPF](https://docs.kernel.org/bpf/)
- [BPF Ring Buffer](https://docs.kernel.org/bpf/ringbuf.html)
- [KVM API](https://docs.kernel.org/virt/kvm/api.html)
- [KCOV](https://docs.kernel.org/dev-tools/kcov.html)
- [GCOV](https://docs.kernel.org/dev-tools/gcov.html)
- [libbpf-rs](https://github.com/libbpf/libbpf-rs)
- [Perfetto](https://perfetto.dev/docs/)

## 32. 最终产品定位与交付标准

NTrace 的核心不是重新开发 GDB 或 eBPF，而是：

| 自研核心 | 价值 |
|---|---|
| Probe Planner | 从源码变更推导验证方法 |
| Session Engine | 统一运行生命周期 |
| Event Protocol | 打通异构工具 |
| Correlation Engine | 重建跨虚拟化边界因果关系 |
| Verification Engine | 将运行证据转换为可判定的测试结果 |

最终目标命令：

```bash
ntrace record vm-001 --git-diff HEAD~1..HEAD --duration 15s
```

```mermaid
flowchart TD
    A[识别内核改动] --> B[校验运行内核与源码一致性]
    B --> C[自动生成探针]
    C --> D[执行或观测负载]
    D --> E[采集函数与性能证据]
    E --> F[检查修改路径触达]
    F --> G[结构化报告]
    G --> H[清理所有采集资源]
```

**第一版成功标准：修改 Linux 内核后，通过统一命令自动生成可靠的运行验证报告，而非支持尽可能多的工具。**

### 尚待验证

当前实现以独立 tracefs instance 和 uprobe 验证了 Guest 内核、Host KVM 与 Firecracker 的单队列 split virtio-blk 跨层采集，包括时钟校准、原始证据、请求级关联、Perfetto 导出与清理。GDB、USDT、多队列、快照恢复和性能开销仍待验证。详见 [跨层采集验收](../../kernel/ntrace/VALIDATION.md)。
