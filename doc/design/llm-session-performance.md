# Session 并发与历史压力验证

## 验证范围

Node 26.12.1、pnpm 10.20.0、llm-session 0.5.1，工作区源码。使用真实 SessionRepository、SessionRegistry 与 VFS MemoryBackend，写入合成的线性 Round 历史。首读从绑定开始计时，包含目标分支所有文档读取和 SessionGroup 构造。流式计时只覆盖内存中当前执行节点的追加。并发绑定同时请求一个新的空 Session，核对只有最后一次成功。级联删除只在内存状态执行。

```sh
node tools/temporary-process/node/cli.mjs run --scope session-10k --timeout-ms 180000 -- pnpm -C backend/llm-session exec tsx scripts/benchmark-session.ts 10000 100 200
node tools/temporary-process/node/cli.mjs run --scope session-50k --timeout-ms 180000 -- pnpm -C backend/llm-session exec tsx scripts/benchmark-session.ts 50000 1000000 1000
```

[压力脚本](../../backend/llm-session/scripts/benchmark-session.ts) 在同一台主机上的单次观测如下，耗时单位为毫秒。

| 场景 | 首次绑定 | 热增量更新 | 并发绑定 | 级联删除 | 结束 RSS | 一分钟平均负载 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 原实现，1 万轮、100 次更新、200 次绑定 | 257.50 | 4646.91 | 25.75 | 调用栈溢出 | 387 MiB（删除前） | 7.53–8.13 |
| 修复后，同规模 | 202.88 | 0.09 | 2.13 | 6.08 | 188 MiB | 8.82 |
| 修复后，5 万轮、100 万次更新、1000 次绑定 | 1299.86 | 61.04 | 6.89 | 46.88 | 347 MiB | 8.75 |

[历史快照测试](../../backend/llm-session/__tests__/history-snapshot.test.ts) 检查 1025 轮分为 5 批且只开启一个存储快照。索引与正文不符时按真实父链回退。单次读取最多 256 个文档，完整绑定依旧需要装配整条选中历史。活动树使用节点 ID 索引，流式更新不再重建历史消息。

[分支并发测试](../../backend/llm-session/__tests__/round-concurrency.test.ts) 覆盖 2000 个兄弟节点、1001 个分支的共享历史、100 个执行关联和 64 个并发建分支请求。仓储实例内的写串行不能替代跨宿主授权、租约或 CAS。[队列测试](../../backend/llm-session/__tests__/instruction-queue.test.ts) 使用真实 Kernel 验证 10 万次集中唤醒只读一次队列，并覆盖重复接纳、竞争和陈旧结算。

[事件窗口测试](../../backend/llm-session/__tests__/flow-events.test.ts) 模拟 1000 个成员各 1000 个正文片段，每页 100 条，累计 10000 次分页，峰值并发 8。每个成员保留一个展示片段，重复读取终态无需再次分页。完整正文和语义事件的大小仍会影响内存。单个绑定的实时 Agent 迭代器最多缓冲 1024 条，溢出后消费者需重新读取快照并订阅。

没有真实模型、浏览器、HTTP 或 RPC 参与。内存结果不能直接推断磁盘性能、远程吞吐或完整页面可操作延迟。
