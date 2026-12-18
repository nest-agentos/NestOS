# @nestos/llm-flow

- 只编排 DAG。禁止依赖 llm-session、UI、DOM 或具体设备。能力通过 Kernel Effect 获取，定义持久化使用 FlowStore。
- 统一通过 prepareFlowRun 解析输入并编译。拒绝未知来源字段，保留版本、授权与稳定 Invocation 身份。按当前节点准备能力。
- 图变更、调度、重试和恢复须维护作用域、依赖和检查点一致性。生成的新尝试不得改写旧回执。
- 根提交可能已落盘。未取得调度租约的宿主不能因回执丢失失败化根任务或清理其资源。取消用 cancelFlowRun，携带 Session、根 Task、稳定 requestId 与 expectedEpoch。
- 查阅 [Flow API](../../doc/llm-flow-api.md) 和[能力边界](../../doc/design/flow-capabilities-and-output.md)。

按主题查阅[实现说明](../../doc/packages/llm-flow-notes.md)。
