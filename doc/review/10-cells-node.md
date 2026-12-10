# 10 Cells 节点设计

Cells 是与 NestOS 分开部署的 Rust 智能节点。它在服务器暴露授权文件、短命进程、原生 Agent 会话和同步服务，节点自己拥有资源准入、执行事实和回执。NestOS 提供项目工作台、业务策略与持久编排。Firecracker 可以承载 Cells 的执行环境，管理面仍由独立服务负责。 [Cells 项目模型](../design/cells-project-model.md) · [Rust 节点](../../tools/cells/README.md)

```mermaid
flowchart LR
    A["NestOS 宿主 · 应用项目及授权绑定"] --> B["cells-driver"]
    B -->|"文件、进程、同步、固定 API"| C["Cells 服务"]
    C --> D["目录导出、项目及权限修订"]
    C --> E["ProjectLauncher · 命令与原生 Harness"]
    C --> F["同步域 · replica / dataset / manifest"]
    E --> G["原生 Agent"]
    G -->|"冻结 scope 的 Agent MCP"| C
    H["可选 Firecracker Guest"] -.-> C
```

## 项目怎么从目录变成可运行资源

| 身份或版本 | 为什么需要 |
| --- | --- |
| 安装的 server ID、认证 principal 和授权 revision | 确定节点与主体，权限变更后拒绝旧授权快照。不同本地用户使用同一远端凭据时代表同一个远端主体。 |
| export alias 和相对路径、目录物理身份 | 限定可登记目录，验证目标仍是原目录，避免同名路径或目录被替换后接错项目。virtio-fs 的物理身份处理还要考虑 Guest 设备编号变化。 |
| 可执行 project ID 和 revision | 以固定项目约束文件、进程和原生 Harness。旧项目身份可保留。切换挂载或环境时校验版本、目录及在途责任。 |
| 同步 namespace、dataset 和 replica | 同步域独立描述发布权、文件版本及副本身份。同步内容的授权与可执行项目登记分别授予。 |
| 原生 profile、session/turn、requestId 和 epoch | profile 决定执行器和运行环境，后续身份分别关联原生执行、幂等请求和节点一代内的回执。 |

文件、项目进程与原生会话共享项目授权。Bubblewrap 模式可为短命进程与原生会话提供约定的虚拟工作目录，原生模式按已固定的物理目录解析。调用方传项目相对路径，由节点校验。服务端 export 的读写授权是上限，NestOS 挂载可以继续收窄。同步域详情另见独立数据协议。 [同一项目的授权](../design/cells-project-model.md#同一项目授权用于三种访问) · [Cells 同步](../design/cells-sync.md)

## 接口和并发所有权

- **客户端控制面**有固定 Harness/Projects API，配合文件协议、进程状态与取消、同步 API，以及按版本声明的能力发现。客户端传资源身份、revision 和操作身份。写入结果未知要保留远端错误分类和真实 outcome。
- **运行中 Agent**通过项目和会话绑定的 scope 使用独立 MCP 通道。它能读取冻结上下文、发布进度、提问、获得响应与核对回执。NestOS 消费并提交业务事实后再确认。节点按 scope 保存消息与凭据生命周期。节点管理凭据与 Agent scope 各自授权。
- **普通文件、命令和不同原生会话可以并发。** 节点活动登记用于关闭排空，项目级生命周期门处理重挂载等拓扑变更。同一会话变更、文件条件替换与 SeqFile 事务分别有自己的协调。原生进程直接修改文件的行为不受 HTTP CAS 约束，独立变更可用 Git worktree 隔离。
- **恢复以节点的权威记录为准。** 项目 SQLite 持久化队列、claim 和恢复回执，Harness 私有台账保存原 request/session/turn。节点重启后用原生历史、现有运行时与写锁核对。界面或 NestOS 进程退出后已接纳的节点队列仍由节点管理。

[固定 API 与 MCP](../../tools/cells/README.md#nestos-固定接口与-agent-mcp-20) · [进程 API](../../tools/cells/README.md#remote-commands) · [项目活动与关闭](../../tools/cells/src/core/gate.rs) · [节点队列 worker](../../tools/cells/src/plugin/projects/harness_queue/worker.rs)

## 部署与隔离的三个问题

1. **如何限制原生进程？** Bubblewrap 启动按授权路径和 profile 准备环境。显式 `isolation="none"` 由 Cells 服务账号在当前 OS 直接运行，适合使用专用 VM 的部署。此时应用文件授权依旧存在，进程约束依赖 OS 身份、Guest 可见目录和网络策略。需要逐项说明只读、网络和挂载的实际保证。 [Cells 隔离模式](../../tools/cells/README.md#project-isolation-mode)
2. **目录直通、持久卷与 VM 生命周期如何分开？** fc-server 管理预设 VM、virtio-fs 授权目录、ext4 持久卷及 vsock，围绕资源 ID 串行修改。VMM 启动、Guest 就绪和 Cells 服务就绪各有检查。停止 VM 保留独立目录或卷，重新启动后 Cells 自己核对原生运行及队列。 [Firecracker 生命周期](../../tools/fc-server/README.md#并发与资源生命周期) · [目录直通](../../tools/fc-server/README.md#virtio-fs-目录直通)
3. **发布如何核验，启动慢怎么归因？** Cells 部署工具固定源码与制品，按已选 VM/service 安装，核对实际进程二进制及配置摘要。再分解 VMM、Guest 启动、工作负载和客户端发现的耗时。NTrace 可以联合采集专用测试 VM 的 Guest、宿主 KVM 及 VMM 或 virtiofsd 证据，报告时保留时钟误差、事件丢失和请求关联范围。 [Cells 发布控制器](../../tools/cells-deployment/README.md) · [NTrace](../../kernel/ntrace/README.md)

## 白板上先画出的故障

若已登记项目的路径被另一个目录占用，下一次请求因物理身份变化被拒绝。原目录移到新导出位置后，可通过显式改绑核对原物理身份和新授权，在通过 revision 校验后保留项目 ID 与会话关联。若同一时间另一个项目有原生活动，它由自己的生命周期登记管理。此例可接着解释文件授权、原生执行目录、稳定项目 ID 和计划恢复为什么需要一起设计。 [改绑与权限](../design/cells-project-model.md) · [项目与 launcher](../design/agent-server.md)
