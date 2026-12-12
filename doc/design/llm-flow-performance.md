# Flow 编排压力验证

## 复测方法

Node 26.12.1、pnpm 10.20.0、llm-flow 0.5.1 工作区源码。运行[压测脚本](../../backend/llm-flow/scripts/benchmark-flow.ts)时允许指定逆序依赖深度、每个 Run 节点数及并发 Run 数。

```sh
node tools/temporary-process/node/cli.mjs run --scope flow-48 --timeout-ms 180000 -- pnpm -C backend/llm-flow exec tsx scripts/benchmark-flow.ts 300 48 1
node tools/temporary-process/node/cli.mjs run --scope flow-512 --timeout-ms 180000 -- pnpm -C backend/llm-flow exec tsx scripts/benchmark-flow.ts 100000 64 8
```

## 实际运行

每组使用新的 VFS MemoryBackend、Kernel 和 Session，预先完成初始化。每个 Run 采用真实 Flow 执行器、持久 Task、租约、成员记录、检查点和根聚合，节点为短文本 transform，单 Run 并发上限 16。宽图没有依赖，串行图每个节点依赖上一个。计时从同时提交到所有根成功并且调度器空闲，包含内部排队。全量列举次数统计 Kernel 的 listSessionTasks，其他逐项读取和持久提交仍会发生。

| 运行规模 | 基线耗时 ms | 本轮耗时 ms | 全量列举次数 | 本轮 RSS MiB |
| --- | ---: | ---: | ---: | ---: |
| 1 × 48 宽图 | 494.31 | 406.24 | 48 → 0 | 187 |
| 1 × 48 串行 | 582.54 | 514.96 | 95 → 0 | 228 |
| 8 × 64 宽图 | 未测 | 3378.44 | 0 | 366 |
| 8 × 64 串行 | 未测 | 6044.91 | 0 | 439 |

每次整批退出后，单独提交一个 all Join 并检查所有结果。48 个已完成任务需要 2 步，分别耗时 7.75 和 7.32 ms。512 个任务需要 9 步，分别耗时 98.21 和 101.63 ms。步数包含初始化，每批最多 64 条回执。any、first-success 和 quorum 按单条回执判定停止点，保留取消剩余任务的语义。

基线时一分钟平均负载为 5.41，本轮两组为 5.93 和 5.70 → 5.20。单次结果受其他进程、JIT 和垃圾回收影响，例如另一次 8 × 64 串行耗时为 7816.83 ms。RSS 为整个进程的采样值。脚本未使用真实模型、磁盘、HTTP、RPC 或浏览器。

## 算法和并发回归

- [就绪与重试](../../backend/llm-flow/__tests__/scheduler-scale.test.ts) 对逆序链按下游传播跳过状态。脚本仅计量就绪计算，300 节点由 130.18 ms 降至 3.05 ms，10 万节点用时 354.55 ms。
- [图校验](../../backend/llm-flow/__tests__/graph-scale.test.ts) 覆盖 10 万节点深链与回边、1 万路任务组、1.2 万节点变量依赖和循环，以及 250 张随机图的传递闭包对照。
- [检查点并发](../../backend/llm-flow/__tests__/checkpoint-concurrency.test.ts) 模拟 128 次重叠保存，验证图和重试回执配对、不同根与租约隔离。1 万任务重挂按每批 32 个进行，批次失败不发布部分状态。
- [任务组和分派](../../backend/llm-flow/__tests__/worker-scheduling.test.ts) 模拟 1 万个成员、5000 个分派分支。重复检查复用本租约下已挂接的句柄。Join 和分派控制节点不占工作节点名额。
- [运行成员](../../backend/llm-flow/__tests__/run-member-scale.test.ts) 与[图重试](../../backend/llm-flow/__tests__/graph-retry.test.ts) 验证 1 万个逆序后代、5 万节点预算、32 个并发重试、重复身份冲突和失去租约后停止确认。

这些规模测试分别覆盖纯算法或模拟存储端口。真实并发测试最多同时提交 8 个 Run，共 512 个业务节点。任务组和结构化分派仍需检查 Session 任务快照，普通 Run 恢复后也需识别持久程序类型。可变成员只保留最新版，调度检查点按恢复契约保留历史。成员快照与当前运行状态的序列化开销仍随图增长，长生命周期部署应同时监测调度延迟、检查点体积和历史回收积压。
