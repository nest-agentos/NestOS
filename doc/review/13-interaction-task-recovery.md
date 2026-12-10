# 13 对话框与 Task 如何跨重启对应

重启后的界面从**原来的待处理记录**重建。Task 等待人工输入时，Kernel 持久保存请求以及等待条件。重新打开原会话后，界面找到原 Task，再根据尚未解决的 Interaction 绘制确认卡。UI 重新挂接观察与后台重新取得执行权是两个动作。

## 对话框为什么会重新出现

| 用户看到的界面 | 重启后的依据 | 如何恢复 |
| --- | --- | --- |
| 本地 Agent 或 Flow 的审批、人工输入 | Kernel 的 Task 记录含 `interactions[interactionId]`、状态与等待条件 | 恢复会话时读取目标 Session 的活动 Task 与待交互索引。界面挂接原控制句柄，从原事件和当前状态判断该请求是否仍为 pending |
| 总管会话里的确认卡 | 每用户 SeqFile 存 `PendingConfirmationRecord`，含 `requestId`、`operationId`、会话、发起人、参数摘要、授权修订、状态、期限和回执 | 进入总管会话后根据 `sessionId` 查询原记录，重新绘制卡片。有效待确认记录可批准，当前确认期限为 15 分钟。已批准但缺回执的记录由服务端沿原身份恢复或核对 |
| Cells 原生工具审批 | 原生会话读模型中的待处理 request、原生 scope 和当前权限 | 重新读取原会话并订阅，将仍可验证的请求重新绘成审批卡。失联或快照过期时展示等待核对，审批能力随当前节点和原生状态决定 |
| 普通本地浏览器弹窗 | 例如工具箱删除弹窗在触发时创建 `Modal`，确认回调随页面生命周期释放 | 重启后可从原入口重新打开。工作台标签、草稿和业务确认分别沿自身持久化流程恢复 |

[编辑器恢复读模型](../../backend/app-core/src/host/task-attachment.ts) · [总管确认事务存储](../../backend/app-core/src/superadmin/store.ts) · [总管确认卡装配](../../ui/app-shell/src/superadmin/workbench-panels.ts) · [原生审批面板](../../ui/llm-ui-adapter/src/native-interaction-panel.ts) · [普通删除弹窗](../../ui/app-shell/src/configuration/delete-dialog.ts)

## 如何找回原 Task

| 需要找回的对象 | 持久关联与核对 |
| --- | --- |
| 已提交的 Kernel Task | 提交在对应 Session 的 SeqFile 事务将稳定 `requestId` 及请求指纹映射到 `taskId`，并一同保存 Task。恢复以 `sessionId + taskId` 找原 Task。若只知道原提交身份，则读提交回执及冻结规格。同键异参返回冲突 |
| Flow 中同一个节点的实例 | 调度检查点保存运行根、节点和已提交 Task 映射。节点提交键从根 Task ID、节点 ID、迭代和代数派生。即使进程在节点提交后、检查点保存前退出，恢复仍用原键取回同一个 Task |
| 看板任务对应的实际执行 | `boardId + itemId` 是工作项，派发保存 `dispatchId`、attempt、fence 与 `executionSessionId`。宿主从已保存的绑定定位原生项目、profile、session/turn 和操作回执。看板沿原派发核对，对方未知时保留未结算责任 |
| 等待用户回应的同一个请求 | `interactionId` 属于原 Task。前端提交前重新确认当前挂接、Task 非终态以及 Interaction 仍待处理。Kernel 事务保存回答、解决状态和唤醒事件。同一请求身份及相同回答可以复用已有结果，不一致的提交产生冲突 |

[Task 提交回执](../../libraries/durable-kernel/src/infrastructure/seqfile/task-submission.ts) · [Kernel 事务与任务存储](../../libraries/durable-kernel/src/infrastructure/seqfile/store.ts) · [Flow 稳定节点键](../../backend/llm-flow/src/flow/dispatch-gate.ts) · [看板派发与恢复](12-kanban-design.md)

```mermaid
sequenceDiagram
    participant K as Kernel 和持久存储
    participant S as 会话接口
    participant UI as 重启后的界面
    actor U as 人
    K->>K: 提交 Task 状态、Interaction 和等待条件
    Note over K,UI: 页面或宿主重启
    UI->>S: 打开原 Session，查询活动 Task 和待交互
    S->>K: 查原 Task 身份与当前状态
    K-->>UI: 返回原请求，仍待处理
    UI-->>U: 重新绘制确认卡
    U->>UI: 提交决定
    UI->>K: 核对原 Task 和 Interaction 后应答
    K->>K: 原子保存回答与唤醒事实
    K-->>UI: 卡片更新，原 Task 按控制状态续跑
```

有显式附着的编辑器会把 `taskId` 保存到 Session 共享记录 `ui.privileged.active-task`。恢复时优先挂接仍未终结的原 Task，否则从待交互候选选择当前视图可挂接的一项。切换会话后用挂接代次丢弃旧异步结果。Flow 调度器启动时按 `flow.scheduler` 恢复索引读取待办根，核对写入所有权后以原 `sessionId + taskId` 执行 `RunResume`。持久租约可以换持有者，恢复继续同一个逻辑 Task。明确的图重试才增加节点代数或创建关联旧任务的新 Task。 [界面附着恢复](../../ui/llm-ui-adapter/src/shell/task-attachment-lifecycle.ts) · [回答与界面代次校验](../../ui/llm-ui-adapter/src/shell/RunAttachmentController.ts) · [Flow 启动恢复](../../backend/app-core/src/runtime/flow-scheduler-recovery.ts)

## 面试可讲的实证

- **运行时重开后仍等待。** 独立 Kernel 场景测试在等待工具许可时关闭 Harness，再打开原 Session 和原 Task，检查待审批数量仍为 1。答复后按控制要求恢复原 Session，工具仅执行一次。 [Kernel 交互场景测试](../../libraries/durable-kernel/src/harness-scenarios.test.ts)
- **提交成功但 Flow 检查点漏记。** 调度器回归模拟节点已提交却没有实例映射，重新打开 Kernel 后仍用原 Task ID 响应。测试断言最终只存在原节点任务。 [Flow 检查点断点回归](../../backend/llm-flow/__tests__/durable-flow-executor.test.ts)
- **进程被真正终止。** CLI 的 SIGKILL 用例在人工交互等待时终止进程，重启后按原 Run 继续，断言已完成 Task 记录相同、已知节点的 Task ID 不变。 [CLI 进程故障验收](../../apps/cli/tests/flow-parameter-calls-crash.test.ts)

讲解时把「打开界面」「挂接观察」「重新取得执行权」和「再次提交」分别放在图上。用户还没有确认时，恢复出有效的待处理请求。确认已经写入而回复丢失时，重新读取原状态和回执。远端节点同时重启时，原生审批的可继续性仍由原生进程与节点的可核对事实决定。 [原生观察和控制边界](09-harness-integration.md)
