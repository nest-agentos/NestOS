# AppBus 开发任务与分工文档

版本：V0.1 | 配套：AppBus-Design.md | 状态：待架构评审后排期

## 1. 实施原则

以 NestOS 原任务 T-01～T-15 为迁移输入，不直接照搬全量轮询方案。先测量、止血、构建基础协议，再做样板、终端隔离与业务迁移。所有人天为未检查代码情况下的粗估，角色为虚拟分工，不代表已分配真实人员。

## 2. 角色与所有权

| 角色 | 主要职责 | 交付边界 |
|---|---|---|
| A 架构/协议 | ADR、契约、版本、错误语义 | 审批接口与跨模块变更 |
| B Client | HTTP/SSE client、恢复、状态机 | Browser SDK，不实现业务数据 |
| C Server | 路由、事件流、流控、鉴权适配 | Node SDK 与 node-host integration |
| D Domain | Operation、快照、outbox、业务迁移 | 事务和业务正确性 |
| E Terminal | PTY 生命周期、输出、输入 | 独立终端通道 |
| F QA/SRE | 故障注入、代理、观测、灰度 | 独立验收证据 |

3 人团队建议：A+C、B+E、D+F（测试交叉复核）；4–6 人可分别承担角色。每项任务负责人负责实现、单元测试和文档；复核人不应仅自验。

## 3. WBS

| ID | 优先级 | 负责人/复核 | 任务 | 人天 | 前置 |
|---|---|---|---|---:|---|
| AB-01 | P0 | A/F | 仓库审计、接口清单、ADR | 2 | 无 |
| AB-02 | P0 | F/C | TLS 排查、观测基线、故障复现 | 3 | 无 |
| AB-03 | P0 | A/B,C | SDK 骨架、契约、错误码 | 2 | 01 |
| AB-04 | P0 | C/A | 旧 SSE 止血：callback 分类、队列、重复投递 | 3 | 01,02 |
| AB-05 | P0 | B/A | HTTP client、retry、deadline | 3 | 03 |
| AB-06 | P0 | C/D | Server router、鉴权、资源限制 | 3 | 03 |
| AB-07 | P0 | D/C | OperationStore、幂等、事务/对账 | 5 | 03,06 |
| AB-08 | P0 | C/D | Event source、journal/outbox 接口、快照切面 | 5 | 03,06 |
| AB-09 | P0 | B/C | SSE parser、supervisor、重连 | 4 | 03,05 |
| AB-10 | P0 | B/D | cursor、resync、版本防回退 | 4 | 08,09 |
| AB-11 | P1 | B/C | 轮询降级、可见性、切换防重复 | 2 | 10 |
| AB-12 | P1 | D/B,C | Rooms 端到端样板、Feature Flag | 4 | 07,10,11 |
| AB-13 | P1 | E/C | PTY 独立 SSE、缓存、背压、输入 | 5 | 06,09 |
| AB-14 | P1 | E/B | Terminal UI 接入、恢复、回滚 | 3 | 13 |
| AB-15 | P2 | D/B | Kanban/Dream 迁移 | 4 | 12 |
| AB-16 | P2 | D/C | DigitalTwin/Superadmin 迁移 | 4 | 12 |
| AB-17 | P2 | D/B | Settings/Mail/其他模块迁移 | 4 | 12 |
| AB-18 | P0/P1 | F/A | 自动化测试平台、持续故障回归 | 5 | 02,03（持续） |
| AB-19 | P1 | F/A | 最终安全/弱网/压力/灰度验收 | 4 | 12,14,15,16,17,18 |
| AB-20 | P3 可选 | E/B,C | WS adapter 与 resume、兼容测试 | 5 | 14 |
| AB-21 | P3 可选 | B/C | Long Polling、能力探测 | 3 | 11 |
| AB-22 | P3 可选 | B/A | 多标签页复用设计与验证 | 3 | 19 |

基础 AB-01～19 合计 69 人天；可选 11 人天；合计 80 人天。建议为基础范围预留约 20% 风险缓冲（约 83 人天）。此估算包括原 NestOS 模块迁移，不只是 AppBus SDK；实际代码复用可能缩减，复杂事务/权限可能增加。三人团队按每周 12 有效人天，约 7 周量级，非承诺排期；依赖和单角色瓶颈可能延长。

## 4. 每项任务规格与验收

### AB-01 架构审计
输入：原文 RPC_VERSION=15、ApplicationBackend、T-01～15。检查真实源码、依赖图、业务调用、回调语义、鉴权、存储、事件版本、终端路径。输出 ADR、接口迁移矩阵（读/写/异步/通知/流）、风险清单。验收：每个调用有语义、恢复策略、所有者；列出不可重放写和必须保留工作台订阅。

### AB-02 现网基线
复现 TLS 错误、30s callback timeout、通知溢出、序号缺口、双 SSE、PTY 洪峰；区分 TLS passthrough/termination；记录协议、代理、请求与连接指标。验收：可复现实验脚本和基线报告；不能复现的问题明确记录证据缺口。

### AB-03 SDK 骨架
建立 core/client/server exports、typed contract、schema、版本、错误码、fake transport、CI。验收：Browser 构建不依赖 Node；协议 golden fixtures；非法方法与 schema 被拒绝。

### AB-04 旧 SSE 止血
按通知/必须 reply/人工交互分类；局部超时不关闭共享主流；消除重复投递前确认所有消费路径；有界队列、错误分级。验收：35s 慢 callback 不杀其他通道；原有必须 reply 语义不丢；SessionWorkbench 直接订阅保持有效。

### AB-05 HTTP client
实现 AbortSignal、总 deadline、retry budget、Retry-After、trace context、错误分类；仅安全契约可重试。验收：断连恢复、429、取消、超预算、普通 409 不重试；无可靠幂等的命令不重放。

### AB-06 Server router
复用 mTLS/同源/身份匹配；对象级授权、schema、配额、request ID；不创建 View。验收：阻断 SSE 后业务查询正常；伪造 Header/跨项目资源访问拒绝；旧 RPC 与新路由共享服务。

### AB-07 Operation
持久化唯一约束、请求 hash、原子业务写/outbox、状态查询、重启恢复、外部对账接口。验收：并发同键、不同 payload、响应丢失、进程崩溃、LRU 淘汰、超过缓存 TTL；同一可保证幂等的业务仅执行一次；外部未知不盲重发。

### AB-08 Event source
事件分类、scope 授权、日志保留、epoch、cursor、快照一致边界、replay/live 交接、每订阅队列。验收：过滤后的 cursor 不误判缺口；可靠记录可查询；慢消费者不阻塞其他客户端；背压下可断开并恢复。

### AB-09 SSE supervisor
fetch SSE parser、心跳、single-flight、generation、退避、休眠恢复、close 清理。验收：分段 UTF-8、多行 data、CRLF、代理缓冲、主线程停顿、频繁重连、旧连接回调隔离。

### AB-10 Resync
scope 级同步、buffer 上限、快照版本、已应用 cursor、草稿隔离。验收：并发写与快照竞态、过期 cursor、epoch 改变、再次溢出、handler 失败均能恢复或明确降级，无版本回退。

### AB-11 Polling fallback
统一事件 batch 接口、可见性调度、in-flight 去重、冷却与恢复探测。验收：SSE 被代理拦截但 HTTP 可用时自动降级；完全离线停止无效循环；恢复不重复消费；不为 11 模块默认各建轮询器。

### AB-12 Rooms 样板
迁移列表、详情、targets、mentions、preview-refs、actions；确认每个 POST 的安全语义；保留原 RPC 与 flag。验收：SSE 黑洞下读取与安全写独立；恢复后状态一致；同一 operation 不因 flag 回滚双写。

### AB-13/14 Terminal
独立 output stream、ring buffer、offset/generation、input/resize、HTTP 补偿、资源上限；UI 仅重连终端流，禁止重新 bootstrap 主 View。验收：100MB 输出、慢读取、UTF-8/ANSI 分段、历史过期、PTY 重建、断线输入不重放、主 API P95 隔离目标、无第二条主 SSE。

### AB-15/16/17 业务迁移
每批先读后写；异步命令返回 operation/task ID；Superadmin 审批、Mail 外部副作用专项核对；分类现有 11 个订阅并保留真正需要事件的消费者。验收：每模块 API 合约、权限、幂等、弱网、灰度回滚；全部工作台刷新路径正常。不得仅以页面加载成功作为写操作验收。

### AB-18/19 测试与发布
建立网络代理故障注入、浏览器 E2E、服务端故障点、压力与 soak、指标看板。按下节矩阵报告，发布前检查每个模块 flag、回滚与兼容性。验收：SLO 达标或有明确阻断项；QA 复核日志、业务记录及实际副作用，不仅检查 HTTP 200。

### AB-20/21/22 可选增强
WS：同一 terminal resume 协议、认证票据、二进制、背压、降级测试；Long Polling：并发等待预算与取消；多标签页：同身份/权限域、leader 冻结、cursor 交接、撤权。必须先有实际收益证据，不作为基础版发布门槛。

## 5. 依赖与里程碑

```mermaid
flowchart LR
  A[AB01-03 审计与契约] --> B[AB04 止血]
  A --> C[AB05-07 HTTP / Operation]
  A --> D[AB08-11 Event / Recovery]
  C --> E[AB12 Rooms]
  D --> E
  C --> F[AB13-14 Terminal]
  D --> F
  E --> G[AB15-17 业务迁移]
  G --> H[AB19 验收]
  F --> H
  A --> I[AB18 持续测试]
  I --> H
```

| Gate | 交付物 | Go/No-Go |
|---|---|---|
| G0 | 审计、ADR、基线 | 协议与语义边界确认 |
| G1 | 止血、HTTP/SSE 核心 | 无共享流级联故障；旧行为兼容 |
| G2 | Rooms、Operation、Resync | 幂等及一致性故障测试通过 |
| G3 | Terminal 独立通道 | 洪峰/背压/断线测试通过 |
| G4 | 业务批次迁移 | 每模块独立可回滚 |
| G5 | 72h soak、安全、灰度 | 无 P0/P1 未解决阻断项 |

## 6. 故障验收矩阵

| ID | 注入方式 | 判定 | 主测 |
|---|---|---|---|
| F01 | 阻断主 SSE 120s | REST 无级联失败；恢复同步 | F/B |
| F02 | 全网断开、切换、休眠 | 草稿保留；不重复连接或提交 | F/B |
| F03 | 提交成功后丢响应 | 同 operation 核对；无重复副作用 | F/D |
| F04 | commit 前后杀进程 | 恢复 operation 或明确 unknown | F/D |
| F05 | 同键并发/不同 payload | 单次执行/明确冲突 | F/D |
| F06 | 10000 条通知、停止消费 | 队列有界；其他客户端正常 | F/C |
| F07 | 快照期间并发更新 | 无版本回退、无漏刷新 | F/B |
| F08 | epoch 改变、cursor 过期 | 自动重同步或明确不可恢复 | F/C |
| F09 | 100MB PTY + 慢客户端 | 主 API P95 增幅≤20%；缓存有界 | F/E |
| F10 | PTY 断线、generation 变化 | 不新建主 View；不重放输入 | F/E |
| F11 | 429/503/认证失效 | 正确重试或停止 | F/B |
| F12 | 伪造 Header、跨用户 cursor | 无越权 | F/C |
| F13 | 旧客户端、新服务端、flag 回滚 | 兼容；无双写 | F/D |
| F14 | 1000 次弱网操作 | ≥99.5% 成功或已确认接受；unknown 单列 | F/A |
| F15 | 72h soak | 无持续内存/句柄增长；无可恢复故障 fatal | F/A |
| F16 | 35s callback 延迟 | 不关闭无关通道；必要 reply 保留 | F/C |
| F17 | 代理限制 SSE/WS | HTTP 可用时按能力降级 | F/B |

工具选择：Linux tc netem 模拟延迟/丢包，测试代理模拟响应丢失及黑洞，Playwright 浏览器 E2E（拟定），fake clock 单测。不要在生产直接注入故障。压测并发数和资源预算在 G0 冻结，测试需记录实际 HTTP 版本和代理拓扑。

## 7. 原任务映射

| 原任务 | 新任务 | 变更 |
|---|---|---|
| T-01 | AB-02 | TLS 根因与基线优先 |
| T-02/03 | AB-04/08/11/15-17 | 消重、按语义分类，轮询仅降级/低频 |
| T-04 | AB-09 | 完整 supervisor |
| T-05/06 | AB-03/05/06/07 | 持久幂等与安全重试 |
| T-07 | AB-12 | Rooms 样板 |
| T-08/09/10 | AB-15/16/17 | 分批业务迁移 |
| T-11/12 | AB-04/08/09/10 | 提前止血及一致性恢复 |
| T-13 | AB-13/14 | PTY 独立及背压 |
| T-14 | AB-22 | 延后 |
| T-15 | AB-02/18/19 | 测试贯穿全程 |

## 8. 发布与协作规范

每个 PR 包含任务 ID、契约变更、故障语义、测试结果、兼容性、回滚步骤。公共契约变更需 A 与客户端/服务端联合审核；涉及持久化需 D 审核；权限需 C+领域负责人审核。禁止 PR 同时删除旧路径及上线未验证新路径。Feature Flag 以用户/模块为粒度，先内部用户再小比例、逐步扩大；各阶段观测至少一个约定窗口。出现越权、重复业务执行、状态回退或级联 fatal 立即停止放量；回滚仅影响新操作，已接受任务继续查询。保留旧路由至少两个稳定迭代，清理另开任务。

## 9. 开工清单

- [ ] 确认 A–F 真实负责人和仓库访问权限。
- [ ] 确认持久化技术、事务边界、事件日志能力及最低浏览器版本。
- [ ] 确认原文文件路径与行号仍有效。
- [ ] 冻结协议 ADR、首版范围、性能基线与验收环境。
- [ ] 创建 AB-01～19 issue，AB-20～22 放 backlog。
- [ ] 确认 Rooms 样板和 Terminal 样板分别通过后才批量迁移。

本文件是建议分工与估算，并未实际创建 issue、分配人员、执行代码或验证性能。首版以可靠 HTTP/SSE 和独立 PTY 为核心，WebSocket 不作为必要依赖。
