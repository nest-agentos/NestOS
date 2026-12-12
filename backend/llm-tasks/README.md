# @nestos/llm-tasks

Chat、Agent 和 Plan 的可恢复执行程序。任务调度、等待、重试与持久化由 `@nestos/durable-kernel` 提供，模型和工具通过 Effect 执行。上下文装配、消息适配及大型内容引用由 `@nestos/llm-context` 管理。

```ts
import { DurableAgentProgram, DurableChatProgram, DurablePlanProgram } from '@nestos/llm-tasks';

kernel.registerProgram(new DurableChatProgram('2'));
kernel.registerProgram(new DurableAgentProgram('2'));
kernel.registerProgram(new DurablePlanProgram());
```

v2 需要宿主注册 `context.prepare@1`、`llm.chat@2` 及相应的 `tool.call@2`。直接构造时默认版本为 1。Flow 的注册器可以同时安装两个版本，已有 Run 按持久版本恢复。

宿主通过 `buildChatInput`、`buildAgentInput`、`buildPlanInput` 构造输入。Agent 默认串行执行工具。仅宿主明确声明的独立只读调用可以并行，仍须具有访问授权。公共事件类型及执行策略可从 `@nestos/llm-tasks/contracts` 单独导入。

详见 [Tasks API](../../doc/llm-tasks-api.md)、[Context API](../../doc/context-api.md) 和 [Kernel API](../../doc/kernel-api.md)。
