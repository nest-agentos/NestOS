# 02 持久执行与 LLM

## 四层各管什么

| 层 | 权威状态与职责 |
| --- | --- |
| Session | 用户可见的历史、Round/Branch、草稿、执行引用和投影。对话 ancestry 与执行图各有自己的关系。 [Session API](../llm-session-api.md) |
| Flow | 定义和版本、控制边与数据边、路由、有界循环、派生节点、补偿、人工节点和聚合。将节点编译成 Task 规格。 [Flow API](../llm-flow-api.md) |
| Tasks | `llm.chat`、`llm.agent`、`llm.plan` 等持久 Program，处理消息、上游结果、模型与工具调用。 [Tasks API](../llm-tasks-api.md) |
| Kernel | 持久 Task、Effect、输入、等待、租约、资源、预算及 Interaction。与具体 LLM、工具和 UI 解耦。 [Kernel API](../kernel-api.md) · [独立内核契约](../../libraries/durable-kernel/docs/api.md) |

## 从提交到恢复

```mermaid
sequenceDiagram
    participant S as 会话或 Flow
    participant K as Kernel 和事务存储
    participant P as Task Program
    participant E as Effect Adapter
    S->>K: 提交稳定请求身份和任务规格
    K->>P: 领取租约后给出状态及输入
    P-->>K: 返回 Decision
    K->>K: 原子提交状态、输入消费、动作及等待
    K->>E: 以稳定 Effect 身份调用外部能力
    alt 收到可核实结果
        E-->>K: 提交结果或明确失败
    else 进程退出或回执丢失
        K->>E: 接管后核对原 Effect
        E-->>K: 已完成、可安全重放或结果仍不明
    end
    K-->>S: 通过事件与状态投影更新
```

1. `init` 与 `reduce` 根据可序列化状态和输入产出 `Decision`。网络、文件、进程和模型调用放在 Effect 边界。状态、输入消费、动作登记和等待在一个 Session 事务提交。
2. worker 通过租约领取，提交时校验 token/epoch。接管后的旧 worker 即便完成，也不能覆盖新结果。等待登记与完成事实协调，避免恰好在登记前完成时漏掉唤醒。
3. 外部调用前保存意图。崩溃后按原 Effect 和稳定幂等键走 `reconcile` 或安全重放。外部调用结果不可核实时保持待核对或阻塞，以保留重复副作用风险的真实状态。
4. 同键同请求可以复用已保存回执，同键异参产生冲突。Task 内部自动重试保留 Task 身份，终态 Task 的人工重做产生新 Task，并记录重做来源。Flow 恢复还要识别节点任务已提交、调度检查点尚未写入的窗口。
5. 可观察状态区分请求接纳、逻辑终态、外部操作清理完成。暂停保留可续跑状态。取消过程中可能仍有外部责任需要核对，资源容量的释放与清理回执相关。

证据可从事务回滚、多进程抢占、取消树、丢回执和真实进程 SIGKILL 用例核对。 [Durable 证据矩阵](../design/durable-harness-evidence.md) · [Kernel 进程测试](../../libraries/durable-kernel/tests/ipc.test.ts) · [CLI 崩溃矩阵](../../apps/cli/tests/crash-matrix.test.ts)

需要说明原生执行器如何进入这套运行机制时，可沿[Harness 封装](09-harness-integration.md)看直接原生会话和编排 Effect 两条入口，再到 [Cells 节点](10-cells-node.md)查真实队列与回执所有权。

界面怎么找回原 Task 以及待审批请求，见[对话框与 Task 重启恢复](13-interaction-task-recovery.md)。

## 重要的执行边界

- **HITL 与能力。** Program 可声明 Interaction 等待审批/输入，在持久记录上继续。工具能力由授权后的绑定和资源句柄承载。应用或宿主确认主体、资源范围、调用版本和运行绑定。审批结果须对应原操作，写入端仍执行授权检查。 [事件流](../event-flows.md) · [能力归属](../design/tool-skill-mcp-capabilities.md)
- **Session IPC。** Session 内可使用事务共享状态、依赖和等待。跨 Session 用 outbox/inbox 与接收方投递序列，应用按接收端语义确认消费。跨 Session 的投递、读取和消费各有独立回执边界。 [Kernel 事件契约](../../libraries/durable-kernel/docs/events.md) · [跨会话事件流](../event-flows.md)
- **指令队列。** 本地和远程执行共用可呈现的提交、编辑、等待和核对语义。Cells 拥有远端原生指令队列的准入和终结，NestOS 恢复授权绑定和观察。丢响应时回查原身份。明确的新指令才分配新的提交身份。 [Session 指令队列](../design/session-instruction-queue.md) · [远程 Harness](../design/remote-harness-connections.md)
- **模型与上下文。** Agent 角色、指令、工具和 Skill 声明与模型连接分开。运行保留本次解析后的绑定。Context v2 制备受 Token 预算约束的请求，结合历史、Notes 和来源，保留原始历史的检索入口以及执行请求快照。模型协议和流式切片在独立 driver，设备和权限适配在上层。 [上下文 API](../context-api.md) · [模型用途默认](../design/model-purpose-defaults.md) · [模型驱动](../../libraries/driver-llm/README.md)
- **领域 Flow。** Tool 可在确定性 Flow 中直接调用，也可供 Agent 选择。平台负责执行约束，工具负责自己的业务规则与实际副作用核对。Saga 补偿也是一项可能失败的业务动作，需要记录和审查。 [策略与机制](../design/application-policy-boundaries.md) · [流程定义](../run-definition.md)

### 面试可实画的故障窗口

外部写入完成、进程在本地写回执前退出。恢复器从同一操作意图起步，按稳定键查询外部系统。能够核实成功时登记原结果，明确可安全重放时按原键重发，无法判断时保留未知并进入核对流程。可靠性承诺取决于外部服务提供的幂等和查询能力。租约 fencing 防的是旧 worker 写本地状态，外部动作是否发生仍由适配器拿证据。 [故障与兼容边界](../design/durable-harness-evidence.md)
