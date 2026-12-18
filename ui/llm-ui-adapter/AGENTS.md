# llm-ui-adapter 开发说明

本包把独立 `libraries/llm-ui` 适配到 NestOS 的 Session、Task、原生会话、配置和权限。历史实现细节见 [llm-ui-adapter-notes.md](../../doc/packages/llm-ui-adapter-notes.md)：改动队列、原生命令、Flow 参数/Agent、图片/附件、草稿转正、提问目录、用量/预算、标题栏等功能前阅读。斜杠命令链见 [slash-commands.md](./doc/slash-commands.md)。

## 依赖与入口边界

- UI 不导入 DAG Runtime、Session 运行时或 Round 协议；对 `@nestos/durable-kernel` 仅 `import type`；不读写 Kernel 存储，经命令总线和公开端口接入。
- `/chat` 为聊天/Flow 展示入口，`/settings` 为设置；共享展示源码不得加载 llm-ui/settings。`/conversation` 仅消费 ui-common 的 `ConversationControls`/`EditorOptions`，不依赖 app-core 或 HTTP。已删除 `/legacy`。
- 正式会话编辑器必须注入 `SessionViewPort`（定义归 llm-session/contracts；任务端口归 durable-kernel），禁止全局 SessionManager/单例回退；默认工具列表由宿主注入。Session/Flow 命令常量来自各自 `/contracts`。
- Web 首屏仅加载 `@nestos/llm-ui-adapter/startup`；完整入口在首次打开聊天/Agent/Flow/Skill 时异步加载。发布新声明前须先发布含对应端口的领域包。
- 通用规则（回车/高度、PromptNavigator、滚动、DOMCache、InputPluginRegistry、折叠、TTY、SchemaForm、GraphCanvas）复用 llm-ui，不在适配层复制。生命周期由 ChatView 管理，禁止覆写 setActive/release 包装。
- 输入创建状态只接收 `initialInputState`，禁止恢复 `app_create_params` 或全局创建缓存。

## 授权、身份与写入

- 写入、确认、重试和恢复须保留授权、稳定 operationId 和真实回执。OperationLedger 登记完成后才派发；未知结果保留输入并走 reconcile，不自动重发，不以合成成功/历史证据替代。
- 提交回执核对（`session.submission.receipt`）查询原冻结请求，不重填表、不重发；`session.submission.committed` 只证明真实历史提交。不按文字相等或「最近 turn」推断接纳。
- 原生取消使用独立 operationId 与冻结 sessionId/turnId，经 interrupt/reconcileControl 结算，不借用输入接纳回执；取消不清草稿、不暂停队列。
- 原生 steer 冻结当前 turnId，不因轮次变化回退发送；steer 接纳不生成 `steered:` 本地消息；队列排序/合并/删除携带已展示 revision，冲突时刷新，不自动重试写命令。
- 分支/重放使用原生 messageId/turnId，不得发送渲染 ID；`forkSupport` 不支持历史位置时须明确确认，不自动退化。原生历史只读。
- 「允许工具执行」仅是会话偏好，工具由宿主与 llm-session 在 Task 中固定；Flow/原生/总管使用各自策略。
- Flow Agent 发送透传 `flowParameters/flowConnectionBindings/flowExpectedSignature`，后端重解析 Agent 绑定，不信任 UI 的 flowId。原生目标无结构化映射时明确拒绝，不丢参数继续发送。
- 附件经 `AssetService.prepareUpload` 上传，不可变命名，不覆盖已排队文件；Flow files/images 共用 input-assets 端口。纯附件原生提交保留空正文。图片保存使用版本 CAS 与 operationId 核对，不自动重放未知写入。
- 取消/暂停使用持久 ControlOperations，携带原 Session、稳定 requestId 与 expectedEpoch；台账读取失败则禁用取消。
- 直接命令（`parseDirectCommand`/`dispatchDirectCommand`/`readDirectCommandOutcome`）不回退到 LLM，输出不写入历史；编辑器只装配端口，不识别输入语法。

## 生命周期与一致性

- 异步阶段（打开、恢复、轮询、迟到响应）均核验激活代次与销毁状态；隐藏/销毁视图不得被迟到结果恢复、抢焦点或重发写入；`cancelPendingRender` 只暂停观察，不取消运行。
- 任务观察使用专用 AbortSignal；detach/关闭先 abort 再归还迭代器，不取消后台 Task；不把 AbortSignal 序列化过应用 RPC。
- `RunAttachmentController` 经 `TaskControlPlane.openTask()` 挂接；审批/人工回复校验固定 interaction id、attachment revision 与 pending 状态；`restoreWaitingAttachment` 只恢复当前 Session 非终态待交互 Task。
- 销毁须顺序清理全部资源并汇总失败（`editor-disposal`），`destroy` 返回同一 Promise；历史卡片销毁等待 MDx 异步销毁。
- 草稿：切分支保留输入与历史容器，旧草稿写入捕获原 store；SessionChatStore 以 inputToken/scopeId 区分；失败保留输入；未保存输入优先于检查期间的新编辑；`WorkspaceArgumentDraft` 随分支 `inputArguments` 保存。草稿控制器经 `SessionDraftMaterialization.createEditor` 显式注入，不用模块全局表。旧草稿 renderer 的 release 须早于正式 HistoryView 创建子容器。
- 提交确认前保留原输入；确认后仅移除已提交附件，不覆盖等待期间的新文字/附件；`onSend` 返回 false 表示宿主拒绝。
- 模型/连接解析：显式 connectionId → Agent.modelDefaults.chat → 系统默认；Agent 指定连接不可用时报具体原因，不跳过；「跟随默认」不写回会话。候选用 `resolveChatModelTiers`/`resolveChatModelForTier`，显式无效模型不回退。
- 项目草稿切换项目由宿主 move 用例迁移；项目选择、转正策略与持久化不进入 UI；正式会话固定所属项目。
- 远程会话更新异常显示「会话更新失败」，不推断断开；失败保留输入草稿，不自动重发。

## 安全与日志

- 文本以转义/文本节点写入，禁止拼接未转义 HTML；TTY 面板只展示输出，交互输入走 Kernel 控制面；`finalize(exitCode)` 如实报告，未知退出码显示 `Process stopped (exit code unknown)`，终态后输出忽略。
- 日志只记录 operationId、阶段、结果、错误码、数量与耗时，不记录正文、文件名、完整参数或凭据（native-observation、flow-images、上传、提交日志同）。
- 图标用 `ACTION_ICONS`/`FEEDBACK_ICONS`，禁止硬编码 emoji；citations 见 [web-search.md](../../doc/web-search.md)。
- 浏览器/WebView 禁用原生 `crypto.randomUUID()`，用 `@nestos/common` 的 `randomUUID`。
- Skill 指令加载与 Agent 工具授权区分；授权计数是配置声明，不代替运行时权限，见 [能力配置与执行](../../doc/design/tool-skill-mcp-capabilities.md)。`/sk-<id>` 发送前重新核验定义。

## Flow

- `src/flows/library.ts` 只提供显式恢复机制，模板由宿主传入；库恢复经 `app.flow-library.restore`，UI 不自行发布修订。`FlowLauncher` 共用参数 → 固定 revision → CreateFromFlow → 导航；提交去重，销毁/切换后不启动旧提交。
- Flow 参数表单只收集连接覆盖，槽位错误消费结构化 `field`，不匹配英文正文。参数预填只消费 `FlowParameter.inputSource` 声明，不按字段名猜测。
- DagWorkbench 内联函数表须完整保留，不拆成全局资源；`message:updated.content` 先刷新缓存 delta 再替换。契约见 [Flow 调用与组合](../../doc/design/flow-invocation-composition.md)、[Flow 能力与输出](../../doc/design/flow-capabilities-and-output.md)。
- InvocationPanel 再次调用以新提交建立 retryOf；DagWorkbench 仅对非终态 Run 提供节点/图重试。

## 运行与测试

```bash
pnpm --filter @nestos/llm-ui-adapter typecheck
pnpm --filter @nestos/llm-ui-adapter build
pnpm --filter @nestos/llm-ui-adapter test   # vitest run；test:watch 持续运行
```

测试为 `src/**/*.test.ts`；DOM 回归在 `ui/app-shell/tests/`（jsdom；llm-ui 的 vitest 无 jsdom）。独立 llm-ui 构建执行 `check-llm-ui-entrypoints.mjs`。改动启动、读取、订阅、RPC、存储或恢复须运行 `pnpm test:performance ui`。
