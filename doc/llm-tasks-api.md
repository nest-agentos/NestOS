# @nestos/llm-tasks 执行接口

本包定义可恢复的 LLM 执行步骤。宿主解析配置、授权并绑定能力，Flow 编排依赖，Kernel 原子提交状态、输入消费、等待和动作。模型、工具与上下文读写经 Effect 执行。模型适配和消息装配由 [llm-context](context-api.md) 提供。

## 入口与版本

从 `@nestos/llm-tasks` 导入 Program 与输入构造器。只使用事件、节点配置、工具权限、策略类型及执行默认值时，可从 `@nestos/llm-tasks/contracts` 导入，不加载执行程序。

| 程序 | 构造器 | 输入构造器 | 结果 |
| --- | --- | --- | --- |
| llm.chat | `DurableChatProgram` | `buildChatInput` | message、usage、finishReason，声明 schema 时可有 outputs.result |
| llm.agent | `DurableAgentProgram` | `buildAgentInput` | Chat 结果及 exchanges |
| llm.plan | `DurablePlanProgram` | `buildPlanInput` | plan、approved |

```ts
import { DurableAgentProgram, buildAgentInput } from '@nestos/llm-tasks';

const program = new DurableAgentProgram('2');
kernel.registerProgram(program);
const input = buildAgentInput({
    sessionId, roundId, connectionId, messages,
    tools, allowedToolIds, externalToolIds,
    parallelReadTools: { toolIds: ['list', 'read'], maxConcurrent: 2 },
});
const task = await session.submit({ program: program.manifest, input, deferStart: true });
```

宿主在启动前通过 Kernel 的 `bindCapabilities` 绑定已授权的句柄。程序等候 `capabilities` 信号中的 `llmHandleId` 和可选 `toolHandleId`。示例只提交延迟启动的任务，不授予权限。

Agent 和 Chat 默认构造版本为 1，使用 `llm.chat@1` 和内存工作消息。传入 `'2'` 时原生执行上下文准备、模型调用与最终归档，宿主需注册 `context.prepare@1`、`llm.chat@2` 及可用的 `tool.call@2`。Plan 使用版本 1。[Flow 注册器](../backend/llm-flow/src/flow/register-programs.ts) 可以同时注册两个版本。已存在的 Run 按保存的版本恢复。

原 `ContextTaskProgram` 包装器已移除。新程序可在恢复时读取此前的嵌套状态，包括等待中的准备请求、模型操作 ID 和归档决定。新写入的状态使用扁平结构，部署时需统一升级同一存储的执行者，旧执行者无法读取新状态。

## 程序输入

完整字段见 [输入与结果类型](../backend/llm-tasks/src/durable/types.ts) 和 [输入构造器](../backend/llm-tasks/src/durable/task-spec.ts)。

- Chat 和 Agent 接收 sessionId、roundId、messages，Plan 用非空 goal 生成消息。构造器默认 connectionId 为 default。connectionSnapshot 在构造时复制，宿主授权与冻结连接仍由适配器核对。
- `llmRetry.retries` 是附加尝试数，默认 3，允许 0，要求总尝试数为安全整数。backoffMs 默认 1000。模型和工具超时默认 300000 ms。Provider 单次调用由 Kernel 统一管理重试。
- `responseFormat` 传给模型。Agent 和 Chat 的最终文本按本地 `outputValidation.schema` 或 Provider 的 JSON Schema 校验，本地 schema 优先。支持类型、枚举、数值范围、字符串码点长度和模式、对象属性、必填字段、额外属性及数组元素等子集。Chat 可使用 `responseTools` 返回函数调用，调用方负责分派。
- `onInvalid` 支持 fail、continue 和 repair。continue 保留原文和诊断。声明 schema 且 JSON 解析成功时也保留解析值，Flow 仍需独立校验输出端口。repair 默认最多追加 3 次，显式 retries 优先，修复请求占用交换预算。Agent 默认 maxExchanges 为 50。错误诊断仅含类别、约束路径、长度、用量、策略及关联信息。
- `buildLlmTaskInput` 是 `buildAgentInput` 的别名。memoryPolicy 在提交时校验并复制 namespace、scope、检索和保留策略。未提供策略时不生成记忆权限。参数校验不能替代授权。
- `buildSkillContexts` 按宿主目录和选择生成初始 Skill 快照。动态载入后按 skillId 替换，逐轮注入关键规则。工具定义按名称合并，节点原定义优先，动态授权受 allowedToolIds 限制。

## 依赖收集

调度关系按上游 taskId 去重，数据关系保留每条 `DurableDependencyBinding` 的 input、output、edgeId 和 injectOutput。Flow 对同一上游合并失败策略，详见 [Flow API](llm-flow-api.md)。

- `collectDependency(bindings, outputs, resolvedIds, eventOrBatch, defaultOutput?)` 原地更新输出和已处理任务 ID，返回是否就绪。单个 Task 退出可贡献多个输出，同一回执不会被重复使用。相同输入键按接收顺序汇合，单个数组值保持其边界。
- `dependenciesReady(bindings, resolvedIds)` 检查所有不同的上游任务。`dependencyWait(bindings, resolvedIds?)` 只等待未处理任务。
- `extractNodeOutput(value, output?)` 优先取指定的 outputs[name].content，再取 message.content 或原始输出。injectOutput 为 false 的绑定只影响就绪判定。includeDependencyOutputs 为 false 时不向模型注入上游正文。
- Agent、Chat 和 Flow 的相关程序实现 `reduceExits`，每次消费最多 64 条连续退出回执，遇到信号或其他事件即停止。等待全部满足后，按批消费已经入队的回执。就绪时释放依赖索引、原消息和中间输出。大依赖集的聚合正文仍受模型上下文预算限制。

## 工具执行与交互

所有调用先验证 ID、名称、参数对象及可用的工具 schema。解析失败时整批不执行，按原调用 ID 返回错误供模型纠正，受交换预算限制。空 ID、重复 ID 和不合法的混合委派请求失败。委派只接受单独的子任务声明。人工输入在原批次位置等待，回答后继续后续调用。

默认串行。宿主通过 `parallelReadTools` 明确哪些读取彼此独立，maxConcurrent 为正安全整数。该策略不增加权限。外部工具、审批、Session 权限核对、Skill 载入和上下文控制仍按顺序执行。并行窗口仅包含连续且满足条件的读取。结果按完成顺序持久化，交给模型时按原顺序排列。发生不可恢复错误时由 Kernel 接管其他在途 Effect 的取消和清理。

同一轮内模型调用 ID 必须唯一，跨轮可复用。模型消息及工具调用中的原始 ID 保持不变。内部工具身份为 `tool-<exchange>-<callId>`，交互使用 `human:<exchange>:<callId>` 或 `approval:<exchange>:<callId>`。响应必须匹配当前等待身份。Session 投影还区分所属任务。Plan 使用任务内固定的 `approve:plan`。

### 按需加载工具

新建的 `llm.agent` v1 和 v2 任务提供 `allowedToolIds` 并绑定工具句柄时，程序在模型请求和 v2 上下文准备前筛选工具。函数目录来自任务的授权清单及已激活的 Skill。小目录直接发送。旧任务恢复、普通 `llm.chat` 和独立 MCP 客户端沿用原流程。

工具定义按 UTF-8 JSON 字节估算，目标为输入预算的 5%，默认 3,200 字节，最高 8,192 字节。超出目标或已授权 MCP 定义超过 10 个时保留上下文控制、委派和原生声明，加入 `ToolSearch`，同名时追加数字后缀。优先装入近期命中或成功调用的工具，再尝试前六个非外部且未被宿主标记为延迟加载的工具。任务字段 `deferredToolIds` 只影响发现模式下的预加载，不改变授权、审批或副作用分类。近期记录最多 32 项，三轮未刷新后过期。最新首项或显式选择的一组可突破目标，加入可选工具后的总量仍须在 8,192 字节内。常驻声明本身可能超过该值。

模型发送入口在资产展开后发出 `context.usage`，并把同一摘要写入 `llm:request`。会话显示最近一次请求的分类字节、裁剪消息数及可用的窗口估计。总量按组装请求的 UTF-8 JSON 计算，包含包装开销，MCP 定义属于工具定义的子集。计数不含正文，不代表供应商计费 Token 或原生客户端内部上下文。

MCP 自动连接及工具准备只获取能力与工具定义。每个连接共享在途发现，工具索引缓存最多 5 秒，遵守更短的 ttlMs。重连、配置保存和收到列表变化通知会使缓存失效。显式管理刷新仍可枚举完整目录。宿主需要读取 tools/list 建立索引，ToolSearch 控制发给模型的定义。

- 资源工具不传 `uri` 列资源，传 `templates: true` 列 URI 模板。提示词工具不传 `name` 列目录。按 `nextOffset` 续读，默认 20 项、最多 50 项，每页不超过 8 KiB。远端游标由连接保管，未到末页时总量未知。
- 选定 URI 后通过 resources/read 获取内容。大响应由宿主按 UTF-8 切片，每段含 JSON 包装不超过 8 KiB。续读传 `byteOffset=nextByteOffset` 和 `expectedDigest=digest` 防止拼接不同版本。远端仍可返回整个 URI。单个提示词和普通工具结果沿用工具输出限制。
- 原生 Harness 自行决定载入哪些 Schema。NestOS 网关按授权投影工具、参数及资源模板。未提供通用代理、资源内容订阅或 Code Mode。

模型单独调用搜索，可传关键词、`*` 或区分大小写的 `select:Name1,Name2`。`offset` 从零开始，`max_results` 默认 5，最大 8。响应以 `matches` 列出命中，以 `loaded` 标明下一轮实际提供定义的工具，用 `nextOffset` 翻页。超大定义可能命中但无法装入。搜索消耗一次模型交换，与执行混在同一批时整批拒绝。搜索不授予执行权限，调用仍需通过原有参数、权限和审批检查。

`tools.projected` 记录投影轮次、预算、定义大小、发送和延迟加载数量。`llm:request` 摘要包含 `toolCount`、`toolSchemaBytes`、`toolResultCount` 和 `toolResultBytes`。字节数包含对应 JSON 包装，不代表模型计费 token。结果大小包含本次请求携带的历史工具回复，这项统计不会截断正文。

## 事件与恢复

| 权威来源 | 记录 |
| --- | --- |
| Kernel | Task 的退出、Effect 结算、交互与恢复责任 |
| Agent、Chat、Plan | 每次模型交换的 round:start 和 round:end |
| Agent | tool:running 与对应的 tool:success / tool:error，附 invocationId |
| 输出校验 | llm.output.invalid，最终失败时与 Task 退出共同提交 |
| 模型适配器 | llm:request 摘要、流式检查点、引用 |
| Session | 面向用户的 finished / error 和历史投影 |

成功完成不再重复发送模型正文或 Agent 级 finished。失败决定仅允许明确标注 onFailure 的事件随最终失败提交，重试不提交本次决定的动作。Kernel 的持久化事件与 Session 展示事件有不同的作用域，见 [事件流](event-flows.md)。

v2 将增量工作消息交给 context.prepare，随后在同一决定中提交上下文写集和引用 cursor 的模型 Effect。任务成功前等待最终归档。大工具输出通过 Context 的内容引用访问。程序热状态只需当前工作集，Kernel 的原始输入、Effect 记录、回执以及历史仍占空间。历史回收遵循 [Kernel 保留策略](../libraries/durable-kernel/docs/retention.md)。禁止在引用仍有效时删除内容。

## 实现索引

| 模块 | 责任 |
| --- | --- |
| [durable](../backend/llm-tasks/src/durable/) | 程序入口、输入、依赖绑定 |
| [execution](../backend/llm-tasks/src/execution/) | 状态恢复、上下文与模型阶段 |
| [model](../backend/llm-tasks/src/model/) | 模型请求、响应与用量 |
| [tools](../backend/llm-tasks/src/tools/) | 参数、审批、交互、并行批次与结果 |
| [output](../backend/llm-tasks/src/output/) | 结构化输出校验和修复 |
| [events](../backend/llm-tasks/src/events/) | 轮次与工具事件 |

[依赖性能与复测方法](design/llm-tasks-performance.md)
