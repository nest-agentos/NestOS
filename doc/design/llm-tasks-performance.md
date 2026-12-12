# LLM 任务依赖与事件压力验证

环境为 Node 26.12.1、pnpm 10.20.0、llm-tasks 与 durable-kernel 0.5.1 工作区源码。SQLite 使用 LocalFS 的临时库，临时目录位于 tmpfs。每个场景均为一次本机观测，未调用外部模型。P50 和 P95 从同一批开始时间计至各任务完成，包含排队。没有浏览器、HTTP 或 RPC 参与。

## 复测

在仓库根目录分别执行。脚本使用临时存储，作用域负责限制进程生命周期。

```sh
node tools/temporary-process/node/cli.mjs run --scope tasks-memory --timeout-ms 300000 -- pnpm -C backend/llm-tasks exec tsx scripts/benchmark-dependencies.ts --stress
node tools/temporary-process/node/cli.mjs run --scope tasks-sqlite --timeout-ms 300000 -- pnpm -C backend/llm-tasks exec tsx scripts/benchmark-dependencies.ts --sqlite --stress
node tools/temporary-process/node/cli.mjs run --scope tasks-history --timeout-ms 230000 -- pnpm -C libraries/durable-kernel exec tsx scripts/benchmark-history.ts 100000
```

## 已完成依赖汇合

[依赖驱动](../../backend/llm-tasks/scripts/benchmark-dependencies.ts) 使用真实 Chat reducer。纯计算阶段先提交能力信号，再输入不同的上游退出回执。依赖均为控制边，不注入模型正文。下表单位为毫秒，取内存后端驱动的计算阶段。

| 依赖数 | 改造前逐条 | 改造后逐条 | 改造后最多 64 条一批 |
| ---: | ---: | ---: | ---: |
| 100 | 15 | 1.06 | 0.14 |
| 1,000 | 1,646 | 11.37 | 0.88 |
| 2,000 | 6,492 | 23.94 | 1.29 |
| 10,000 | 未测 | 未测 | 51.96 |

真实 Kernel 阶段先完成上游任务，在同一 Session 同时提交、启动和等待下游任务。探针检查到可提交模型请求时直接完成，因此覆盖 Task 事务和调度成本，不包含模型、授权服务或真实工具时间。每轮断言全部任务成功、回执批次数和模型请求边界。热测前的初始化含创建 Session。内存后端初始化 21.34 ms，负载 2.82 → 2.76，结束 RSS 360 MiB。SQLite 初始化 63.32 ms，负载 2.77 → 2.72，结束 RSS 301 MiB。

| 并发 × 每任务依赖数 | 调用次数 | 内存 P50 / P95 ms | SQLite P50 / P95 ms |
| --- | ---: | ---: | ---: |
| 32 × 10 | 64 | 126.44 / 186.45 | 278.10 / 413.56 |
| 32 × 50 | 64 | 159.22 / 248.12 | 340.40 / 516.33 |
| 32 × 100 | 96 | 210.05 / 332.63 | 474.02 / 756.34 |
| 1,000 × 10 | 2,000 | 3,138.26 / 4,481.30 | 7,334.07 / 10,385.02 |

初始审查中，32 × 100 的内存基线为 3,232 次调用、P95 8,114 ms。加入批量处理后，1,000 × 10 在内存后端仍出现 P95 43,224 ms。按任务定向唤醒消除了大量无关状态读取。SQLite 首轮千并发仍触发 120 秒等待超时。进一步合并状态读取并调整繁忙时的定时补查后，复测保留原超时限制。

## 历史规模与恢复

[历史驱动](../../libraries/durable-kernel/scripts/benchmark-history.ts) 在独立 SQLite 库中按每批 250 个任务构造 100,000 个合成终态 TaskRecord、1,000,000 条任务事件及索引。构造耗时 42.374 秒，负载 4.31 → 3.46。关闭再打开 VFS 后列举待恢复 Session 用时 12.373 ms，未扫描任务目录。热读各运行 20 轮。

| 操作 | P50 ms | P95 ms |
| --- | ---: | ---: |
| 空队列检查与领取 | 0.821 | 0.967 |
| 单任务读取 | 0.296 | 0.330 |
| 100 条任务分页 | 1.500 | 1.692 |
| 100 条 Session 事件分页 | 0.711 | 0.836 |
| 单任务两页各 5 条事件 | 0.666 | 0.780 |

热读没有遍历历史条目。显式 `store.recover({takeover:true})` 需核对权威任务和索引，耗时 6.645 秒，遍历 100,000 个任务目录和 700,004 个索引项，RSS 从 289 MiB 升至 583 MiB。该操作用于显式修复，不能放在普通打开或只读路径。

## 边界

[状态恢复测试](../../backend/llm-tasks/src/execution/model.test.ts) 在 1,000 轮合成工具调用中反复序列化 v2 状态，检查上下文准备阶段的状态 JSON 长度低于 1,600 字符。该约束限于测试输入和 Program 状态。完整 TaskRecord、Effect 事实、外部内容与长时间运行的总内存仍需单独计量。流式合并和背压的压力样本见[事件流](../event-flows.md)。

以上结果不能外推到真实磁盘同步、远程 Provider 限流、高扇入大正文或长期稳态吞吐。部署时应按服务容量限制任务入口并发，监控等待时长、写入积压和内存。
