# 通用 Kanban 协调模块

## 任务页面

侧栏按「待我处理」「全部任务」「我的看板」「已归档」组织。「我的看板」默认展开，点击标题或箭头只折叠其下的看板，刷新目录保留折叠状态。三个跨看板入口分别为 `/@inbox`、`/@all` 和 `/@archive`。仅在打开相应入口后读取各板的任务页，包含周期任务。每次最多加载 4 个看板，每板先读 20 条，按板继续加载。可按项目、状态和标题筛选。三个入口共用看板名称、任务名称、状态、最近活动和创建时间五列。点击看板名称进入该板，点击任务名称打开任务或讨论。窄屏将两项时间放在任务下方。

侧栏调用 `catalog(undefined, 'navigation')`，复用已授权的目录快照。目录角标来自持久化任务摘要，零值隐藏。跨看板待处理页按当前授权和会话、交付及验证状态重新核对，故与静态角标可能有差异。只有一个看板时，进入具体页面默认收起侧栏，工作台原有的侧栏按钮可重新展开。

周期任务在当前看板任务筛选栏切换，支持列表、看板和时间轴。执行时间按调度游标与周期修订核对，无法确定时提示等待调度，轮次历史按需展开。保留原有周期深链接和会话发起入口。批量验证、活动日志保留在板内。验证失败进入待处理，仍尊重用户对同一状态的已读处理。设置、自动推进和初始化通过右上角菜单打开。

打开看板默认进入任务列表。点击“新建任务”开启需求讨论，下拉菜单还可新建周期任务，支持蜂群的宿主可从个人项目发起研讨。讨论、规格与交付进度共用一行，主编号在当前看板内显示为 #序号，悬停可看完整编号。搜索框支持标题和 #序号。未绑定规格的独立工作项从右上角菜单的“执行明细”进入，初始化也在该菜单内。

列表、看板和时间轴复用同一页任务与筛选。看板仅显示当前页有任务的状态列，列标题显示本页数量。空页显示无记录提示，待处理计数为零时隐藏数字。时间轴使用当前执行的起止时间，提供今日、近 7 天和近 30 天，缺失时间或超出窗口时显示提示。单组多子任务可按需展开，时间轴的子项使用准入或会话创建时间及关闭时间。

同一工作台从日志返回任务时，若宿主仍提供当前看板快照、项目目录有效、无需独立侧栏且未按项目排序，仅请求新的任务页。首次加载、手动刷新及目录失效后重新读取目录和项目。

快速切换状态、搜索或排序时，只有最后一次有效查询可更新页面。相同窗口内的相同在途查询复用一个请求。筛选首屏保留一份授权范围内的基础页，按看板、项目、搜索、归档范围、排序和事件版本隔离。只有本页已覆盖全部匹配行且顺序一致才在本地筛选。后台合并会话状态后、分页前计算各状态总数。写操作、导航、刷新及关联数据变化使原结果失效。旧请求可能在后台完成，过期结果及错误不会覆盖新选择。写入继续使用原有授权、操作标识与事务。

点击标题或行空白打开详情，可切换全屏。跨看板、多交付组的任务默认只读第一组的快照。切换组时按目标看板和任务 ID 读取，已失效的请求不能替换当前组。任务、活动日志和批量验证在同一看板内切换。验证队列和报告保留页签栏，待验证数量取自当前看板的有效队列，随任务快照返回。已有编号与深链接继续有效。

打开“对话”后可在抽屉内选择当前会话、子任务、关联蜂群或原讨论。已有远程会话按原项目、配置及会话身份打开。历史和草稿并行读取，模型与命令目录在输入框聚焦或展开菜单时加载。切换标签和来源无需等待旧编辑器释放，销毁工作台时等待清理完成。切换或关闭会释放编辑器和连接。总管、归档及只读工作区的本地会话在抽屉内只读。

“产出物”保留交付回执和结果引用。本地会话先读取黑板中的版本目录，点选版本才加载正文。Diff 支持文件与区块选择、行内和并排行号、原文及下载，每次渲染至多 250 行。无本地目录的远程会话可从原会话查看执行结果，蜂群可打开对应运行查看证据。

## 定位与模块边界

`@nestos/kanban` 是独立协调库（`libraries/kanban/`），唯一运行依赖为 vfs-core，支持个人事务、研究、运营、支持工单和软件开发。核心管理工作项、责任、依赖、在制额度、交付验收、持久派发意图和历史；具体业务规则与工具副作用由外部 Tool / Flow 负责。

纯契约在 `libraries/kanban/src/contracts/`；应用端口直接引用库的 KanbanClient。`@nestos/app-core/kanban` 的 createNestOSKanban 负责 NestOS 的 Session、Flow、Kernel、远程连接、调度与系统事件接线，不代转出库 API。扫描状态机、条件事务存储、执行桥、可选活动投影及 DOM UI 均位于独立库；NestOS UI 只注入文案、图标、资源路由和激活事件。核心不依赖这些实现、不调用模型、不启动 Session。历史 sessionId/messageId 仅为不透明来源字段；来源扫描 DTO、状态解释及检查点提交归独立库；实际会话内容读取与正式模型执行归应用适配层。

```mermaid
flowchart TD
    Input[人工 / Agent / 服务 / 外部 Tool / Flow] --> Core[KanbanService：授权与协调规则]
    Core --> Store[事务存储端口]
    Store --> Local[用户或项目 VFS]
    Store --> Remote[远程项目条件事务]
    Core --> Projection[持久事件投影与消费水位]
    Projection --> Events[现有 UserEventService]
    Events --> Notify[系统事件 / 通知列表 / 已读状态]
    Scan[可选会话扫描 Flow] --> Core
```

| 文件 | 职责 |
| --- | --- |
| `configuration.ts` / `identity.ts` | 工作类型、默认策略、名册与主体身份 |
| `module.ts` / `ports.ts` | 显式工厂、授权、诊断和宿主端口 |
| `planning.ts` / `planning-commands.ts` | 层级、依赖、准备队列、阻塞与安全释放 |
| `transitions.ts` / `reducer.ts` | 所有权、交付、验收、升级及追加事件 |
| `queries.ts` / `archives.ts` | 摘要分页、进度、保留期归档和恢复 |
| 核心 `store.ts` / `conditional-store.ts` | 本地与远程原子提交、回执和历史正文 |
| 核心 `workflow.ts` / `workflow-plans.ts` | 计划发布、依赖解锁、派发身份与验收 |
| 核心 `execution-bridge.ts` / 应用 `published-work.ts` | 冻结执行请求、提交前日志、发布 Agent/Flow 的正式 Task 调用与只读核对 |
| `notifications.ts` | 对接系统事件与 notify，幂等投影和恢复 |
| 核心 `discovery.ts` / `scan-context.ts` / `scan-commit.ts` | 扫描准入、恢复、有界模型上下文 |
| `flow.ts` / `published-executor.ts` | Flow 资源与正式独立调用适配 |
| `local-source.ts` / `harness-source.ts` | 本地/原生会话精简读取 |
| 核心 `monitor.ts` | 注入调度源、触发合并、停止与排空 |

## 独立接口与接入

决策的交付方式可在详情或关联管理任务中修改，通过 `configure-record-delivery` 校验人工审核权限及 `expectedRecordRevision`，持久保存 `deliveryOptions` 修订。`recordDelivery(boardId, itemId)` 返回关联决策的当前方式、版本及可编辑状态。原决策快照、run 身份和已提交操作保持不变，新准备的交付操作读取修订；存在任务后不能直接升级为缺少独立验证任务的完整验证，返回 `DELIVERY_VERIFICATION_REPLAN_REQUIRED`。新软件决策会话默认合入、构建并清理，部署与验证可在确认决策前显式选择。既有决策沿用保存的选择；旧的“仅构建”仍停在人工验收边界。已开始的自动发布决策可在部署作业冻结前改为「合入、构建并清理」，后台沿原计划跳过部署，按源码和构建回执收尾。未完成、失败和结果未知的决策及管理任务显示取消操作，继续通过原控制与回执链路处理。界面只显示状态和操作，规则说明放在悬停提示中。

根入口的 `createKanban` 按 boards/items/records/planning/references 分组查询，通过单一 execute 写入并返回轻量 Commit；旧 `createKanbanModule` 仍返回 KanbanService，现有 RPC 无需改变。存储、执行、来源发现、活动与 UI 分别使用 `/storage`、`/execution`、`/discovery`、`/activity`、`/ui` 入口。

来源发现的批量变更与水位统一由核心内置 apply-discovery 校验、提交；不再允许宿主以 reducer extension 任意改状态。远程 Store 的布局、编号、正文摘要、回执和条件事务编码也归独立库，NestOS 仅注入授权 HttpSeqClient。库无 mechanisms 入口。版本化内容经 install-content 授权后，由 installKanbanContent 原子安装；应用只提供内容定义，不调用 reducer 或 codec。

UI 按实例注入 presentation（文案、可信图标、日志及链接生成）、selected/openSession 和可选执行引用转换。NestOS 不复制模板、命令映射或 CSS。无活动端口不展示执行筛选、不安装活动轮询。当前活动筛选仍为有界扫描（最多 10000 个候选项），尚未引入持久活动索引，不能宣称大型看板查询为常数成本。

独立验证入口和可运行示例见 [库 README](../../libraries/kanban/README.md)；示例只依赖 VFS 与假执行端口，不启动应用 Runtime。

NestOS 的服务与执行引用绑定集中在 app-core/kanban/module.ts，公开 createNestOSKanban 与 createNestOSKanbanExecutionBridge。执行桥的持久状态机仍归独立库，不另建应用包装文件。通用活动绑定、分页、游标和过期状态测试位于 libraries/kanban/tests/activity-projection.test.ts；应用的 kanban-session-activity.test.ts 使用真实 Runtime、Session 与 Kernel 人工交互验证接入，不复制通用机制断言。

## 数据模型与通用配置

### 归属与主体

scope 支持 system、project，以及 `{kind:'collection', namespace, id}`。项目/集合拥有唯一工作项记录；全局视图聚合原服务，不能维护第二套状态。看板寿命独立于聊天 Session。

新定义优先使用 members / eligiblePrincipals；每个主体为 `{kind:'agent'|'human'|'service', id}`。members 记录职责及 worker/reviewer/coordinator 角色。角色帮助路由和协调，不替代宿主授权。agents / eligibleAgentIds 保留为兼容输入，同一个主体不能重复登记。

人和服务无需虚构 Agent 或 Session。独立 Agent Actor 可以只提供自己的 ID；NestOS 适配边界仍要求绑定真实 Session/Task 身份。兼容原 agentId，也可使用 kind=agent + id。Actor 由可信宿主注入，命令 payload 不能覆盖。项目访问、角色登记、结果引用、外部资源及控制权都在每次操作重新授权。

### 工作类型、列与业务引用

workTypes 配置 `{id,label,rank,executable}`，defaultWorkType 指定缺省类型。类型和 rank 仅保留为兼容的工作分类元数据；任务关系固定为顶层管理任务和直属执行任务。管理任务不可认领，执行任务必须归属一个管理任务且不能再创建子任务；核心不按软件功能名分支。

columns 只定义名称及标准阶段的展示映射，必须恰好覆盖全部阶段。执行机制保持固定，业务的多轮审批、跨系统动作或复杂路由由 Flow 表达。

planning 携带类型、父项、area、milestone、priority（0 最高，4 最低）、dependencies、references 和可选 dueAt。area/milestone 是通用分组/周期标签。externalRefs 用 `{system,id,revision?}` 关联工单、实验、文档或业务系统记录，可按 system/id 查询；它们不授予外部读取权限。领域正文仍归原业务工具维护。

## 规划、执行与验收

| 阶段 / 视图 | 用途 |
| --- | --- |
| proposed | 尚未确认的提案 |
| backlog | 已接受的长期规划和待细化事项 |
| ready（open） | 范围与验收明确、依赖满足，可领取 |
| claimed | 唯一负责人正在处理 |
| review | 等待验收，继续占在制额度 |
| completed / cancelled | 关闭事实，取消保留原因 |
| archive | 从工作集移出的历史视图，保留原关闭状态 |

手工 create-item 和 publish-proposal 默认进入 backlog。显式 set-stage(open) 后才开始领取计时。未来事项不会因为暂时没有负责人而触发无人领取告警。backlogReviewMs 可产生独立的定期梳理提醒；dueAt 是真实业务截止时间，不依赖是否提供执行估算。

默认 Ready 上限为 20，执行并发上限为 8。每执行者默认沿用看板执行上限，可在看板设置中分别配置两级额度。仅 claimed 占用执行名额，review 等待验收时释放名额；退回后按就绪规则排队，再次领取时重新检查额度。领取复验两级额度，接受转交复验接收者额度。依赖必须已完成，缺失、自引用和循环均拒绝；取消不满足依赖。

领取绑定主体及 token/租约。Agent 还复验 Session/Task 身份；不同人或服务不会因为缺少 agentId 而共享身份或额度。request-transfer 保留原负责人，接收者接受才原子切换；拒绝、超时或接收者满负荷都不丢弃原责任。咨询使用消息或关联子项。

默认要求复杂度/工作量/时间估算，且独立验收。项目可设置 requireEstimate=false，仍保留租约、进展和截止检查；review=assignee 允许本人提交后完成。独立验收时，已登记验收 Session 或 members 中 reviewer 才能接受，且不能验收自己负责的工作。

阻塞保留原因、时间和原生命周期。block/unblock 不代表暂停 Kernel 或撤销外部副作用；已认领事项需要本人 token。阻塞项不可被新领取。cancel-item 只取消未执行事项；release-item 可以将责任项退回 backlog 或取消：人可显式释放自己拥有的手工事项，自动主体及代理释放必须经宿主 verifyRelease 确认原执行已经结算。租约过期不自动授权重新派发。

父项进度包含已归档后代，子项计数不等于父目标验收。close-plan 及有子项的交付都要求子项已终态，并由宿主验证结果引用和业务验收条件。

### 管理主体、计划与执行协议

决策可带 `coordination: {manager, executor?}`；主体必须在名册，manager 具备 coordinator 角色。决策确认后，关联计划只能由指定 manager 发布。executor 表达初始执行责任，不额外授予权限；每项任务最终指定 assignee，管理 Agent 可拆解给其他已授权成员。未指定 coordination 的历史决策保持兼容。

```json
{
  "schema": "kanban.plan/1", "id": "delivery", "rootItemId": "management-task", "revision": 1,
  "decisionId": "decision-1", "sealed": true,
  "items": [
    {"id": "contract", "title": "确认接口", "responsibility": "发布约定", "acceptance": "评审通过", "assignee": {"kind": "service", "id": "builder"}, "dependsOn": [], "outputs": ["schema"]},
    {"id": "implementation", "title": "实现", "responsibility": "实现已确认接口", "acceptance": "检查通过", "assignee": {"kind": "service", "id": "builder"}, "dependsOn": ["contract"], "inputs": {"schema": {"fromItemId": "contract", "output": "schema"}}}
  ]
}
```

publish-plan 一次最多 100 项，校验版本、循环、跨计划身份和悬空依赖，拓扑排序后原子建项；sealed=false 不进入自动派发队列。definitionDigest 固定定义；修改定义使用新任务 ID。活动派发未结算时禁止替换其计划或转交/释放责任，不能用普通 claim/submit/review 绕过已封闭计划的派发和验收。

prepare-dispatch 在同一事务中提交认领、估算、attempt、fence、计划版本、依赖产物引用和事件/回执。独立 execution 桥随后冻结宿主 prepare 返回的请求，不从界面当前设置重建。observe-execution 只接受原派发与 fence，成功输出先由宿主 verifyOutputs 核对实际内容、权限、摘要和字节数。默认进入 review，独立 accept-execution 才算完成并解锁后续；review=assignee 是明确启用的自动验收策略。失败/取消保留 blocked，unknown 保留责任；均不自动重派。

workflow(boardId) 读取计划、派发、ready 和 completedPlans。核心只确定性推进已发布 DAG，不调用模型分析下一项。管理 Agent 可在原执行结算后发布后续计划；completedPlans 仅表示已封闭任务集合完成，根目标仍需单独验收。

## 看板 AI 协作

个人看板的更多菜单提供「AI 协作」：选择已发布的规划与执行 Agent/Flow 后启用。默认关闭，不因绑定执行 Session 或打开页面启动模型；启用会处理该看板已有及新增的可执行待办。看板配置保存冻结的发布版本与摘要、协调/执行主体及验收模式，RPC 公开 automationCatalog 和 analysisStatus；核心只保存通用外部引用，不导入模型或 Session。

规划调用通过现有 IndependentCallService 执行。产品分析默认值位于 `backend/kanban-development/src/prompts/development.json` 的 planning.md，通过全局 `/etc/kanban/<profile>/planning.md` 或项目 `_nestos/etc/kanban/<profile>/planning.md` 覆盖；新执行重新读取，旧执行使用冻结快照，改文件无需重新编译。MCP planning section 投影冻结的 planning.md，不另保留 TypeScript 内联规则。仅在准备新调用时解析发布目标。新规划保留当前事项、同一决策轮次、依赖及子项和其他活跃候选，排除无关的已结束事项。候选超过 200 项才报 AUTOMATION_CONTEXT_LIMIT。已提交的规划沿用冻结输入，看板增长和目录临时不可用不影响原回执核对。规划的 clarification 通过 MCP 持久化，具体问题、选项和简短建议同时出现在可见会话中；收到后续答复并解决全部问题后才发布 ready=true 的 result payload，宿主核验并采纳。不得把报告成功或轮次结束当成规划或任务完成。规划结果只能增加前置依赖，不能移除人工依赖；引用、自依赖、环路、估算及来源校验失败保留具体错误。提示词不能替代正式授权和校验。

分析记录位于用户 `/var/lib/kanban/automation.seq`，冻结调用身份、原输入、事项修订、规划快照签名、阶段与结果。先保存 prepared，再原子取得 submitting，才提交模型调用；响应丢失及重启仅核对同一身份，不重新发送。事项或规划快照变化时拒绝迟到结果，再按新修订分析。已在途的原分析优先观察，不同时为同一事项启动替代分析。分析依据由 analysisStatus 返回，不写入诊断正文。

ready=true 后以 publish-plan 原子接纳既有未认领事项：expectedRevision 校验原事项修订，保留 ID、编号、创建时间、优先级及人工依赖，再绑定执行主体。已进入计划的定义继续冻结；不能用接纳入口改写原计划。执行桥按依赖和 WIP 原子认领，走正式发布调用，保存真实执行 Session。依赖任务已接受的产物经摘要/字节与来源核对后传给下游；累计输入超过 128 KiB 明确拒绝。产物正文与每次派发归属保存在同一用户 journal，不凭外部 URI 任意读取。

默认独立验收，成功执行进入 review，界面的接受/退回使用对应 accept-execution。只有接受后才释放下游；用户显式勾选自动验收时，执行成功且产物完整才自动完成。这项自动校验只证明执行终态、产物归属与完整性，具体业务验收应由执行 Flow/Tool 检查，或继续使用独立验收。失败、取消、unknown 均不自动重复执行；已知失败需要用户核对后解除阻塞。缺少信息的未执行事项可通过「修改任务内容」补充责任与验收，再重新分析。

Runtime 使用既有 Kanban monitor 的事件合并与 30 秒补偿扫描，不额外建立执行调度器。页面隐藏或关闭不停止后台执行。暂停配置停止新分析和派发，已有分析与执行继续观察；未结算执行期间只能切换启停，不能改写执行绑定与验收策略。关闭先停止新准入，执行桥有界排空，journal 等待在途事务结束；不会为退出重放外部动作。

当前默认接线覆盖用户个人看板；项目存储仍通过 configureKanban 显式接入。暂不提供自动拆解新任务、跨看板依赖、独立 AI 验收者选择、预算扣费与自主返工循环。规划目标需遵循 JSON 输出契约，执行 Flow 所需的额外参数和连接需在发布定义中配置；看板界面不替代通用 Flow 参数编辑器。

## 查询与内容增长

query 默认 Ready，只返回摘要，支持领域、周期、父项、类型、Session、业务引用及搜索筛选。最多 200 条一页；游标绑定筛选和修订，变化后报 CURSOR_STALE，要求刷新。任务看板提供全部状态、未开始、进行中、已结束和需关注筛选，归档单独查看。等待启动和尚未准入的等待任务归入未开始，暂停、需处理及待验收仍可在进行中查看。需关注横跨过程状态，提供澄清、错误、结果待核对及待验收入口。已结束合并显示完成和取消任务，按正式任务编号倒序。状态在摘要查询中先筛选和排序，再分页。规划池依旧按编号升序，归档按时间倒序。overview 给出可见/活动数量、阶段分布、待梳理数与额度；item 按身份读取正文。read 是协调器的完整活动快照，不作为界面默认列表。

archive-items 每批至多 50 项，先按任务组校验清理范围，不能单独手动清理子任务；从父任务组发起时展开其后代。Agent 只能归档已有 completed/cancelled 事实的事项；人工清理非终态事项时，须先证明执行已停止并完成结算，再以 USER_CLEANUP 关闭。未知、在途或未结算执行拒绝清理，整批校验和提交，失败不部分移动历史。最终归档仅接纳 completed/cancelled；保留期自动归档仍可独立收起已终态的子任务，父项进度继续计入其归档摘要。完整正文位于同一个 SeqFile 内的 archive/<board>/<item>；archiveIndex 仅保存查询、Session、依赖和进度所需摘要。来源、讨论、结果及幂等事实不删除，归档 ID 不能重新用于新事项。

restore-item 只恢复可见性，不把完成事实改成待执行。新要求建立后续事项并引用历史。archiveAfterMs 配置保留期后，健康检查自动归档过期关闭项；未配置则仅手动归档。恢复后获得新的可见保留期。

归档不等于压缩或清除磁盘数据。远程适配按键读取当前板和所需行，事件分页只读取精确序号；节点已有数据库原地执行 SQLite 事务，不再受整库 16 MiB 限制。单次最多 256 条变更，响应最多 16 MiB、单份外置正文最多 1 MiB，容量限制与数据库总容量分开。历史事件、回执和未引用正文保留，不通过删除恢复依据换取空间；自动分段、回收尚未启用。

## 相关 Session 与来源

### 工作项的执行 Session

执行关系为 WorkItem → 执行 Session；看板中类型为 task 的条目仍是 WorkItem。Dispatch 保存一次执行尝试，Kernel Task 仅由集成层用于回执核对，不进入看板的执行 DTO 或界面。Decision 可关联 WorkPlan，计划再创建工作项；讨论、来源、验收 Session 不等于执行 Session。

NestOS 用通用 externalRefs 保存 `{system:'nestos-execution-session',id:sessionId,revision:bindingId}`。手动绑定的 bindingId 为稳定表单身份；自动派发使用 dispatchId，并从正式执行接纳回执取得真正的 executionSessionId，不能使用 caller Session 代替。引用随工作项、事件及回执同 SeqFile 事务保存。最后一条有效绑定为当前执行者，旧绑定保留历史；新 attempt 尚未绑定时不沿用上一 attempt 的执行状态。未结算派发禁止更换其绑定。

界面详情支持「绑定／更换执行会话」、状态、最近活动、观察时间、跳转和执行历史；卡片只显示 Session 汇总，不列出内部 Task。普通 register-session 继续用于上下文。应用 related(sessionId) 同时包含执行绑定及其历史；核心库仍只理解不透明外部引用。绑定校验当前责任/名册与源端 Session 权限，不启动会话、不发送消息、不改变工作项交付状态。

app-contracts 的应用 KanbanService 增加可选 queryActivity 和 executionSession；独立库 API 不增加 Session 能力。queryActivity 的 execution 支持 all/running/recent/active，active 为正在运行或最近 10 分钟活跃。执行筛选先作用于完整匹配集再分页，游标绑定看板修订和匹配集合；活动变化使游标失效。最多检查 10000 条匹配事项，超限要求缩小条件；同一执行 Session 合并读取，并发至多 8。

本地来源通过 SessionRepository.getManifest 和 Kernel.sessionActivity 冷读汇总，不 activate/resume/recover。最近活动直接读取 Session 活动摘要的 lastActivityAt；该时间与执行事件同事务持久化，不读取事件正文或 Task 正文。旧存储缺失时仅使用可确认的最后结算时间；读取、文件关闭、租约心跳、改标题和日志清理不计活动。没有时间证据则显示未知，不使用 manifest.updatedAt 推断。会话运行与最近活跃分别判断；10 分钟无活动不代表完成，会话执行结束也不自动验收工作项。

状态观察超过 90 秒或源端声明 stale 时标为过期，不计入正在运行/最近活跃筛选。暂时网络/存储错误可保留本进程最近状态并明确标过期；权限撤销或 Session 缺失不回填旧标题。远程项目注入绑定原 authority 的 KanbanSessionSource，在同一授权连接核对；不能回退其他项目或本地状态。缺少能力时报告待核对，不能当成空闲。

可见看板每 15 秒补读执行状态，隐藏、正在操作或有草稿时暂停，销毁时注销；系统事件仍负责已有变更失效。教学示例 v5 增加真实 Session 绑定与活跃筛选练习，不预置虚构执行者。

看板和事项可以记录 participants：Session、可选 Agent、角色、加入时间和订阅状态。Agent 创建/领取/转交时自动登记，其他上下文显式 register-session。历史关联保留；当前负责人以 owner 为准，不根据历史 owner 角色猜测。

related(sessionId) 同时查活动与归档摘要；来源引用也保留 Session、消息和读取修订。人或服务可以只使用 externalRefs，不必创建聊天会话。订阅只决定消息目标，不授予权限，也不启动模型。

## 系统事件与 notify

复用现有 `UserEventService` 的 journal、事件订阅、通知列表和已读状态。宿主通过模块 options.notifications 注入 `{sourceId,journal:runtime.events.journal}`。sourceId 必须是绑定当前用户、存储/项目及远端 authority 的稳定非秘密身份。

事务先提交看板，再由 projectKanbanEvents 读取持久事实。系统事件 ID 基于 sourceId/boardId 的 SHA-256 及源 sequence。消费水位与投影 append 在系统 journal 同一个事务提交；多实例、重启、丢回复及重复扫描不会重复发布。每轮最多 10 页，每页 200 条，剩余事件由后续健康扫描继续处理。

默认：升级及执行 unknown/failed/cancelled 进入 error 通知；执行成功待验收、待接受转交、提案显式发布为 Ready 以及新的待确认提案进入 info。其他状态变化保留系统事实；续租、进展和普通讨论不默认刷屏。notifications.rules 可按事件或升级原因配置 info/error/none。已经解决的旧升级不会在迟到连接时重新提示；事实仍保留用于视图失效与追踪。

系统事实仅含类型、资源身份、操作身份和源序号，不复制标题、需求正文、讨论、估算或凭据。通知不等于执行授权，不启动 Agent。读取事件也不标记通知已读；由用户显式 setNotificationRead。

`delete-board` 始终投影为 `kanban.delete-board` 失效事实，关闭用户通知也不能屏蔽目录刷新。通用扫描包含已授权的删除墓碑，仅补投事件，不执行协调命令或复活看板，以修复删除提交后系统事件写入失败的情况。

Shell 沿现有事件 feed 使看板侧栏及页面失效。侧栏只将成功且未被后续变更作废的完整目录快照用于核对窗口；网络或存储失败保留原列表。目录中已不存在的看板及事项窗口，无草稿时关闭并让当前窗口返回目录；有草稿时保留正文、停止提交并提供返回目录入口，用户明确放弃草稿后再关闭。执行中的提交先等待结果，窗口核对不取消或重放命令；隐藏工作区显示后刷新。此过程也覆盖权限撤销，不向无权用户区分资源不存在与权限不足。

通知写入失败不撤销已提交工作，日志保留操作、阶段、具体安全错误码和耗时；源事实继续保留，下一次命令/监控扫描补投。跨存储投影没有伪装成一个分布式事务。源流异常倒退/手工清理必须由宿主修复或使用新的 sourceId，不能重置水位后盲目重复旧动作。

`kanban.*` 已接入 Shell 看板工作区事件路由。可见时刷新，隐藏或有未保存表单时保留草稿并标记失效；事件不会自动标记通知已读。没有新增系统桌面弹窗。

## 存储与显式装配

本地项目使用 `.nestos/kanban/boards.seq`（openProjectKanbanStore）；远程为 RemoteKanbanStore + 已绑定授权的 HttpSeqClient，默认使用授权 export 内的 `kanban/boards.seq`，由宿主提前准备目录，也可显式指定其他授权路径。节点通用文件协议保留 `.nestos` 供节点私有元数据使用，因此远程默认路径不再使用该保留目录。远程事务仍限定在一个 SeqFile 内。系统收件箱可使用用户 SeqKanbanStore。collection 的物理位置同样由宿主选择，不强制依赖项目或 Session。

独立库默认目录为 `/kanban`，NestOS 的 openPersonalKanbanStore 明确绑定 `/var/lib/kanban`，这些默认值互不混用。所有控制记录、事件/outbox 与幂等收据同文件事务提交；计划和派发位于 board 清单 state.workflow 内。具体键约定见 [核心库协议](../../libraries/kanban/README.md)。宿主授权的强类型命令接口是写入口，不监视任意 JSON 文件来采信其中的 actor。产物正文先保存并核验，再发布引用；孤立正文保留待以后回收。

远端 export 不等于项目根时，宿主传入经授权解析的路径。prepareDirectory 只准备授权目录，只读项目拒绝写入；不会静默改存本地。凭据、连接秘密和模型定义不写进项目。实时状态不是 Git 多人合并的普通 JSON。

```ts
const kanban = createKanbanModule({
    store: await openProjectKanbanStore(authorizedRoot),
    actor: {kind: 'human', id: authenticatedUserId},
    authorize: authorizeKanbanOperation,
    verifyRelease: verifyExecutionSettled,
    notifications: {sourceId: canonicalStoreIdentity, journal: runtime.events.journal},
    log: reportKanbanDiagnostic,
});
```

create 接受部分 policy 并补齐默认值。业务名册、工作类型及列映射由创建配置提供。所有命令带稳定 operationId 和 expectedRevision；同键不同内容报幂等冲突，竞争报修订冲突。配置、持久化及通知仍在同一用户服务图中，不另建跨用户全局事件。

### 提交、关停与恢复

ApplicationRuntimeOptions.configureKanban 是可插拔的应用接线钩子，提供 fs、核心服务、Kernel、IndependentCallService、SessionRepository 和原有租约准备入口。宿主可以返回 createNestOSKanbanExecutionBridge 等适配器；默认不绑定 Agent，不发起模型调用。自动派发默认关闭；开启时通过 worker 解析可信执行主体，estimate 提供估算，authorize 在 prepare/start/inspect 分别复验权限。

应用执行桥在自己的 `executions.seq` 中，以 dispatchId 为键持久保存 `{schema:1,fence,request,digest,phase}`。request 在 prepare 中冻结；SeqFile CAS 将 prepared 切为 submitting，只有胜出者调用 start。重启后的 submitting 只 inspect 原身份，回执缺失保持 unknown，即使可能从未发出也不盲目重试。这份日志与核心数据库、外部执行器之间不宣称原子提交。

createPublishedKanbanWorkExecutor 复用正式发布 Agent/Flow 的 IndependentCallService，原 submission ID 等于 dispatchId。检查 caller 和执行树都 settled，并读取 Kernel Task 的真实 exit；executionPolicy 在请求准备时冻结，默认 maxDepth=4，执行超时由宿主显式配置，不把看板告警阈值当作取消指令。模型总结、普通文件关闭和单个父 Task 退出均不能替代整体结算。产物读取仍经宿主权限及内容核验。

startKanbanMonitor 接宿主调度源；Runtime 监听本地 boards.seq 的 seq:committed，并每 60 秒补漏。content:finished 在读句柄关闭时也会触发，不能表示任务完成。启动先扫描持久状态和未投影事件；配置执行桥后再核对原派发。通知失败不重放业务命令。

关停先 quiesce 核心准入、注销事件与定时监听，等待已接纳事务；执行桥有界等待当前观察（默认 5 秒），迟到结果不写回，原 submitting 日志留给重启核对。随后停止其他后台能力，最后释放 VFS。关闭某个适配器失败仍继续其余清理。扫描/恢复错误通过既有 global event/notify 报告，同一故障周期只发一次，恢复后下一故障重新报告；不记录正文或原始异常。

## 可选的会话需求扫描

会话扫描是已实现的一个来源适配器，目前要求明确项目归属。其他业务通过外部 Tool/Flow 调用通用 API，并用 externalRefs 关联原系统；本轮不新增万能采集器。

createKanbanDiscoveryFlow() 提供本地 analysis 槽；远程使用 createKanbanDiscoveryFlow(agentId,'remote')，分析 Agent 必须绑定对应 Harness Connection。createPublishedKanbanExecutor 复用正式 IndependentCallService，冻结目标版本/digest和 runId，不另起执行器。计划只允许一个模型节点及 Return/Transform，复验实际连接，禁止静默回退。跨执行边界传输正文要显式授权。

本地来源读取当前分支已结算的用户/编辑轮次，仅保留 user 与 assistant text。宿主负责项目、归档、队列/Task 活动判断，其他分支须单独登记。

原生来源正向协商 sessionDigest：harness_session_digest / digest() 不调用模型，仅投影来源明确的 user.text 和可见助手文字；metadataOnly 不加载历史。工具、reasoning、analysis/commentary 和自动上下文排除。缺少原生来源证据报告 omittedUnclassified，暂缓而非猜测；旧节点不回退全历史。接口继承原项目 ID/revision 和读取权限，不 resume/adopt。

默认持续空闲 5 分钟、包含归档、单批 20 个会话、总输入 128 KiB，文本模型单次输出 4096 token。活动、等待、未知或 scannerOwned 来源跳过；修订/活动变化重置静默计时。归档不代表完成，notLoaded 也需要独立不活动证据。成功补扫后保存修订水位，删除源会话不自动删除工作项。

模型工作集最多 50 个活动事项和 20 条历史摘要，明确总量与遗漏数。上下文不完整时自动创建降级为 proposed。Flow 可按 workTypes 提出层级，不能修改未展示/归档项；语义去重仍需核对与验收。

未结算的软件操作在当前阶段就近显示“立即核对原操作”、原会话链接及可复制的恢复说明，区分执行已结束但正式结果缺失与节点连接失败。手动核对通过既有操作请求携带 `reconcile.runId`，校验协调者权限、事项、仓库 scope、原动作和当前 revision；只观察原执行并复用原结果校验与结算，不重新提交操作。协调器的 `observeOnly` 保证即使持久状态退回 prepared 也不启动执行。后台扫描继续定时核对；原会话缺少结果时由用户在原会话检查证据并按原协议报告，聊天文字不直接标记成功，不绕过版本、批准、回执摘要或 Git 核验。观察日志保留原 operationId、具体错误码、阶段与耗时。

扫描流程：定界读取 → 持久租约 → 冻结 Flow → 校验用户依据和引用 → 复验来源 → 保存完整提交请求 → 原子提交整批变更与水位。源或看板变化使结果失效；未知执行未确认结算前不丢弃身份创建新运行。已结算无效结果可由授权 reset(runId) 后重做；仍在运行的执行使用原独立调用控制入口。

## NestOS 的使用方式与场景映射

| 场景 | 类型与分组示例 | 执行/验收选择 |
| --- | --- | --- |
| 软件开发 | 发布目标 → 功能 → 实现/验收任务 | Agent/服务；独立验收 |
| 研究 | 课题 → 问题 → 实验 | 人/Agent；证据引用 |
| 运营 | 活动 → 工作包 → 执行项 | 人/服务；周期与截止时间 |
| 支持 | 请求 → 处理项，关联外部工单 | 适配责任人、阻塞和 SLA |
| 个人事务 | 目标 → 行动 | 可选估算、本人完成 |

对 NestOS 使用一个项目数据源，按 execution、remote-projects、knowledge、collaboration 等领域与候选里程碑筛选。领域是长期标签；目标/功能要有可验收边界，不为每个源码包复制看板。

初始化先核对 doc/todo.md、有效设计和当前实现。已完成基础能力保留为文档/发布引用，不反向生成数百张待办；旧失败记录经复验才决定是否仍是当前问题。延期事项保留在远期 backlog，不自动提升。

例如“项目看板可用”先作为一个功能：准备开发时再拆为授权服务接入 → 分页/领域视图 → 状态操作和 Session 跳转 → 远程及恢复验收，声明依赖、验收、候选主体和文档引用。Ready 至多 20、WIP 至多 3；其他远期功能保持粗粒度目标，不提前制造上百张零碎执行卡。

日常：会话/业务输入形成提案 → 梳理并关联已有功能 → 接受为 backlog → 按容量准备少量事项 → 认领与交付 → 验收 → 按保留期归档。定期梳理失效规划并记录取消原因。

不会自动给实际 NestOS 项目建板或批量导入历史。用户存储中的教学看板仅演示用法，不认定真实开发进度，不启动执行或会话扫描。

## 可见界面与默认宿主装配

Web、HTTP 浏览器界面和 Tauri 的桌面侧栏及手机导航都有「看板」入口，对应 `kanban-workspace`，路由为 `#/kanban`；事项资源路径为 `/board/<boardId>/<itemId>`，由 Shell 对完整资源路径编码后生成可分享的 hash 深链。启动时创建「NestOS 示例看板 · 从这里开始」，包含 17 张教学卡片、3 条日志/决策记录和 1 条教学修改建议；旧版示例增量补入新练习，已有内容不覆盖。用户也可点击「新建看板」创建正式看板。

独立界面位于 `libraries/kanban-ui/src/`，`ui/app-shell/src/kanban/` 装配共享导航、窗口与展示端口，通过共享契约消费 `ApplicationServices.kanban`，不直接导入 app-core。左侧选择看板，右侧在「工作看板／工作日志／决策记录」间切换；支持工作/归档视图、搜索、领域/里程碑筛选和每页 50 项。详情显示工作内容、验收条件、负责人、阻塞、关联会话及有界事件记录；工作通道错误/澄清的正文前 2000 字符随原回执持久为 issue.summary，并由任务投影 reasonDetail 展示，管理任务继承出错子任务的摘要，内部问题 ID 保留为关联依据和悬停提示。旧回执从原不可变消息幂等补齐；尚未解决的宿主问题可更新具体诊断，已解决问题的摘要及解决依据保持不变，不增加读取 RPC、不改变问题解决状态，摘要仅用于授权界面展示，不写诊断日志。可以规划、认领、续租、提交结果、验收、归档和恢复，关联会话复用原工作台导航。

默认创建的是当前用户的个人看板，位于 `/var/lib/kanban/boards.seq`。宿主绑定当前单用户布局的 admin 人员身份，前端通过 currentPrincipal 读取，不从命令中接受操作者身份。个人存储拒绝 project scope 和未绑定的 apply-discovery；项目看板仍须使用项目存储及授权适配，界面不会静默降级存到个人数据。每用户独立 Runtime，sourceId 仅在该用户 journal 内稳定。

个人建板表单允许本人完成、默认无需估算；可显式启用估算。独立验收仍由通用模块支持，但必须经可信宿主绑定不同的验收身份，当前个人界面不提供无法完成的独立验收配置或身份切换。已有独立验收看板按原策略处理。当前 UI 不负责 Agent 自动派工、原生远程项目绑定或自动扫描 Flow 配置。

应用后台启动后通过既有监控每 30 秒补偿检查与通知补投；看板 AI 协作未启用时不调用模型。关闭先停止监控并排空在途检查，再释放存储。业务提交失败保留表单，响应丢失重试保留创建身份及原操作 ID；修订冲突要求刷新核对，不自动重发。未保存表单拒绝路由恢复和会话重连替换。新入口需要运行包含这些变更的前后端构建；源码变更不会替换已运行的 httpd release。

## 人工录入、Flow 发现与项目记忆的边界

多种写入入口共享同一份工作项状态。人工可以直接明确意图；Flow 扫描只是从 Session 提取候选和证据。Session 原始记录仍留在原会话系统，项目摘要/已确认决策归项目文档，Kanban 管理可行动工作及其交付。一个事项可以关联多段会话，一段会话也可以关联多个事项，不按每段会话机械创建一张卡片。

autoCreate 默认 false，新增扫描结果进入 proposed。扫描只能直接维护同一主体创建、且仍处于 proposed 的提案。对人工事项、已接受规划、运行中或关闭事项，update 生成带基础修订/正文摘要、字段差异、来源与生产者的修改建议，不直接改正文。只有已登记 coordinator/reviewer 可以审核；自动主体不能批准自己的建议。合并复验原正文摘要，正文已变化报 AMENDMENT_STALE；运行中/关闭事项不能直接合并。Ready 事项接受正文变化后退回 backlog 重新准备。拒绝保留原因和内容指纹，相同建议不会在下一轮重新出现。依赖、优先级和负责人仍不能被扫描静默替换。

operationId 防技术重试重复；正文及工作类型、领域、里程碑、依赖等规划范围一致的精确指纹合并重复创建，已拒绝或归档的扫描提案保留指纹，不因新提取 ID 重新开启。这不是完整的语义去重，表述不同但含义相同的提案仍需人工核对。

项目上下文记录保存在同一数据源中，但独立于卡片生命周期。records/record 提供分页摘要与正文读取；append-record 创建日志或决策，review-record 确认或拒绝草稿，link-record 关联多个事项。记录可以没有关联事项，原始 Session 只保存引用，不复制整段聊天。人工直接记录的日志为 confirmed；所有扫描生成的日志/决策均为 draft，即使扫描调用者绑定人类身份也不能绕过。人工决策也先保存为草稿，再显式确认。

确认决策不会修改任务状态。新的决策可以声明 supersedes，确认时原子地将旧决策标记 superseded 并保留双向引用；旧版本和原因不删除。归档卡片不删除关联日志/决策，仍可从记录跳回原卡片。日志、决策的标题、正文、原因和来源不进入系统通知，通知只保留事实与标识。

扫描 Flow 可返回 {changes, records}，仍兼容旧的 changes 数组适配器。记录引用需精确匹配输入中的真实用户消息，关联项必须来自可见工作集或本次新增项。上下文记录按正文、关联事项与来源消息身份精确去重，相同文字来自另一条消息仍可成为新的日志，不把不同工作经过合并。新增记录、工作项/修改建议及 Session 水位在同一事务提交；无效来源或关系使整批回滚。默认读取最多 10 条已确认、未被替代的相关记录，优先当前决策，再按会话关联与时间选取；与事项/Session 共享总输入字节预算。projectContext 明示未展示的已确认记录数，以及排除的草稿、拒绝和旧版记录数；上下文不完整时自动入板降级为待确认。执行 Agent 的上下文装配仍由宿主负责，不能假定所有 Agent 已自动加载项目历史。

当前每板最多 200 条上下文记录，每项最多 20 条修改建议。查询默认 50 条、最多 200 条，游标绑定看板修订与筛选。正文没有改为独立文档分片，因此仍受现有远端 SeqFile 容量限制；长周期项目应把正式设计/ADR 保存在项目文档中，记录保存结论及来源。未实现全文语义索引、任意 Markdown 自动双向同步或无限日志容量。
任务、活动日志、目录和批量验证按各自的摘要读取。项目筛选、分页与实时状态聚合的边界见[分区摘要与实际分页边界](kanban-seqfile.md#13-分区摘要与实际分页边界)。

界面固定工具栏与筛选，阶段横向滚动、每列独立纵向滚动；提供前后阶段按钮和操作提示。卡片详情/表单使用独立滚动抽屉，顶部关闭按钮固定，支持键盘焦点约束和关闭后焦点/滚动恢复。手机详情占满工作区，打开时遮蔽宿主重复返回栏。未保存表单不会被 Escape、背景点击或事件刷新静默丢弃；显式关闭可放弃草稿。卡片可创建/读取关联记录，记录可跳转卡片和原 Session；历史和次要操作折叠显示。

事项详情、日志/决策详情与新建表单共用标题导航：返回、完整名称与更多菜单。实体详情的时间、真实会话入口及关闭按钮单独成行；手机端编号和完整标题独占一行并自然换行，不依赖悬停读取标题。决策页在手机端将类型图标、编号、完整标题及原讨论会话入口移到标题导航下方的内容区域，保留“进入管理任务”按钮；桌面端维持原布局。关闭按钮的悬停与无障碍名称为“关闭详情并返回卡片”，只关闭详情，不修改工作项、不丢失看板筛选与滚动位置；表单仍使用原有显式关闭及草稿保护规则。

参考：[GitHub Projects 的人工及自动录入](https://docs.github.com/en/issues/planning-and-tracking-with-projects/managing-items-in-your-project/adding-items-to-your-project)、[讨论成熟后创建 Issue](https://docs.github.com/en/discussions/managing-discussions-for-your-community/managing-discussions)。这些是分离讨论、需求整理与工作流的实例，不表示 NestOS 已实现其全部能力。

## 搜索选择与 SeqFile 数据查询

suggest 是已授权看板上的只读元数据查询，支持 item/parent/dependency/area/milestone/decision/session。默认 20 项、最多 50 项；多选在分页前排除已选 ID。返回稳定 ID、标题、状态与必要的分组信息，不返回工作正文、决策原因或聊天历史。父项按当前工作类型的层级过滤，依赖排除自身、反向依赖和已取消项；替代决策仅列出当前已确认决策。命令提交仍重新校验，不将旧的候选结果视作执行授权。

界面使用可搜索、可键盘选择的组合框；单选显示名称、提交 ID，多选显示可移除标签。未确认的搜索文字不能被当作事项 ID 提交。领域和里程碑允许直接输入新名称。会话候选由宿主注入当前用户/项目范围内的元数据源，个人看板使用 SessionRepository.listSummaries，不读取消息历史；已有显式关联也可作为候选。未登记会话只有经用户明确选择后才按输入 ID 关联，不能因为输入了一个标题而自动猜测 Session 身份。消息级来源仍要求真实消息 ID 和修订。

查询采用短暂防抖，忽略迟到响应，替换表单时释放监听与定时器；失败保留输入并提供重试。Escape 先关闭候选列表，未保存表单仍受抽屉保护。候选列表限制高度、支持上下滚动，并在可用空间不足时向上展开，避免被筛选栏或详情边缘裁切。

存储使用 SeqFile 的键值和事务接口。`board/<id>` 保存 layout=2 清单、看板元数据、摘要索引和事项/记录 ID；`item/<board>/<item>` 与 `record/<board>/<record>` 各保存独立记录。`event/<board>/<sequence>` 保存事件，`archive/<board>/<item>` 保存归档记录，`receipt/<board>/<operation>` 保存 SHA-256 幂等核对值，`index` 保存看板目录。旧版整板 JSON 和原文回执继续可读；第一次有效更新在同一事务迁移到 layout=2，失败不发布半成品。清单携带独立 generation，内容行变化也会改变 CAS 基线。

超过 8 KiB 的事项、日志/决策及归档记录外置为不可变 JSON 正文；SeqFile 行仅保存版本、SHA-256 和 UTF-8 字节数。本地复用 SeqFile 的 VFS assetdir；远程保存在 `<seqpath>.assets/<sha256>.json`，与数据库处于同一授权项目。读取校验大小与摘要，缺失/损坏明确报错。先写入并读回核验正文，再在事务内提交引用；资产 I/O 不持有 SeqFile 事务，避免同一后端嵌套锁。并发冲突留下的无引用文件暂时保留，不回收在途文件。备份须包含数据库及其正文目录；本地 sidecar 后端仍须备份完整数据根及 sidecar，不能只复制逻辑 `.seq` 标记。

看板目录使用 catalog，只返回看板配置和事项 ID/标题；界面不再为导航调用完整 list。事项/日志列表、自动补全与统计读取摘要索引，不加载正文；详情、修改和扫描仍按所需看板聚合领域状态。分页游标继续绑定板修订与筛选条件。目前摘要筛选和排序在应用侧执行，索引不是 SQL 全文/多字段二级索引；全板领域规则也仍使用板级 CAS，200 条上下文记录的业务上限保持不变。这些限制与数据库容量分开。

远程新增 `/seq/query`：明确 keys（最多256）或 prefix/after/limit（最多1000），返回 revision/entries/next。后续页或批量补行带 expectedRevision，修订变化拒绝混合快照；前缀按主键范围检索，百分号和下划线按普通字符处理。看板读写不调用完整 snapshot，也不为旧节点降级拉取全库。节点 capability 的 seq.query/nativeTransactions/bodies 声明支持；旧 snapshot 保留为有界兼容入口，超过1000条或16 MiB返回 SEQ_RESPONSE_LIMIT。

节点直接在经目录描述符授权的 SQLite 文件上执行原生事务，使用回滚日志、FULL 同步及与文件替换共用的 revision 锁；写入使旧文件修订失效。只首次创建通过 staging 原子发布 SQLite 文件，已有库不再整库反序列化、序列化或替换 inode。专用 capability VFS 保留描述符路径，避免 SQLite 路径规范化重新跟随可变绝对路径；数据库写入拒绝符号链接、多硬链接、非当前用户所有及组/其他用户可写的文件，旁路 journal/WAL/SHM 同样核验。提交 I/O 错误保留具体错误码并报告 unknown，客户端核对原回执，不重放业务修改。

直接下载 SQLite `.seq` 时通过 SQLite backup 生成固定只读快照，避免原地事务使流式下载混合不同修订。只有明确下载整库才需要复制所有页；常规查询按键/按页读取，更新只修改相关数据库页。上述机制不提供跨 SeqFile 事务，也不支持绕开节点写入门并发修改数据库文件。

## 教学看板、启动初始化与恢复

产品内容源为 `backend/app-core/src/resources/kanban/kanban-demo.json`，初始化/恢复适配为 `KanbanExamples`。数据含使用指南、可认领入门项、依赖、会话关联、完成/归档、目标与工作组拆解和阻塞示例。已完成卡片明确标注教学状态，不伪装为真实开发交付；不伪造活动负责人或 Session，超时通知对示例关闭。

首次初始化在同一看板事务内经通用 reducer 创建全部卡片、事件及归档，失败全部回滚。并发启动复验当前数据，稳定看板 ID 与初始化回执防止重复创建。安装版本随同一事务保存；同版本后续启动直接跳过，不补齐用户移除的旧示例。升级仅添加新版本引入的练习、记录和建议，不覆盖已修改的正文、确认/拒绝状态或归档；显式恢复才补全缺失资源。

「设置 → 系统恢复 → 看板」使用现有恢复清单，默认不勾选，支持独立勾选。恢复只补回缺失的卡片、日志、决策模板 ID，保留用户名称、正文、状态、自建事项及归档。归档卡片算已存在，不自动恢复显示。若用户已关闭/归档父项，补回缺失子项时不改父项，而将新项保留为独立规划。恢复提交后尝试补投系统事件，失败由健康检查补投，不回滚恢复数据。教学内容与策略归产品资源，通用内核不内置 NestOS 示例分支。

## 验证与限制

核心测试覆盖认领竞争、幂等、转交、规划层级/依赖、Ready/WIP、归档/恢复/历史查询、多人/服务身份、阻塞与安全释放、截止提醒、系统通知重放/故障/脱敏、扫描静默/归档/恢复和有界上下文。Shell 另验证可见操作闭环、草稿保留、Session 跳转、未知响应重试与事件路由；HTTP 测试通过真实 RpcPeer 核对命令、查询、通知和项目存储准入。

应用 Runtime 默认装配用户存储中的个人看板，通过 ApplicationServices.kanban 和真实 RPC 公开。Web 与桌面共享看板界面；项目存储绑定和自动安装扫描 Flow 尚未接入界面。大量并行事项仍受 board 级 CAS 竞争影响；查询索引在应用侧计算，事件与远程存储没有宣称无限容量。个人看板可显式启用 AI 依赖分析与自动派发；未实现业务专用字段/审批引擎、外部消息推送、语义索引、预算扣费或跨系统强一致快照。


## 自动编号与引用

内部 ID 仍是资源、会话关联、幂等和深链的稳定身份。存储提交为看板分配递增 number，显示为 KB-1；执行事项显示 KBT-1-2，协调事项显示 KBC-1-2，循环轮次的管理和执行任务分别显示 KBLC-1-2 和 KBLT-1-3，日志显示 KBL-1-1，决策显示 KBD-1-1。日志和决策各有独立计数器，草稿、提案同样分配编号。改名、审核、归档、恢复保留编号，删除不回收号码；不要求编号连续。resolve 继续兼容旧 KB-1#2、KB-1/L-1、KB-1/D-1 引用；展示、复制和文本搜索使用当前格式。

本地 counter/board、reference/board/<number>、看板清单、创建回执在同一 SeqFile 事务提交。远程从同一 revision 读取计数器并用条件事务提交，真实并发冲突必须按原稳定资源身份重试；unknown 只核对原回执，不自动重放。事项/日志/决策高水位位于 state.numbering，与记录同事务保存；人工创建、扫描补充及示例播种使用相同规则，调用方不能指定编号。失败和幂等重试不消耗新的身份。备份必须保留计数器及引用索引，不能把它们视作可删除的缓存。

编号只在绑定存储空间内唯一；不同项目存储可以各自拥有 KB-1。resolve(reference) 只在当前存储内查找，复验看板访问权限，返回内部 boardId/itemId/recordId 及 scope；事项包括归档记录。跨空间交接需携带项目/连接身份和内部 ID，不能只传裸编号。

界面展示编号，支持复制编号及基于内部 ID 的现有资源链接，左侧按编号定位看板/事项/日志/决策；事项搜索和相关自动补全可按编号检索。只读列表与解析使用摘要索引，不额外读取正文。复制失败保留编号供手动选择，并明确提示剪贴板权限问题。

旧数据继续可读，下一次成功写入才补齐缺失编号；只读查询不会隐式写入或临时猜测号码。旧归档记录的正文若尚未包含编号，读取使用同一看板的归档索引恢复编号。示例预设版本4新增编号操作指南，启动升级只补新指南，不覆盖已有用户内容或重新分配既有编号。


## 看板页面布局

NestOS 工作区通过 vfs-ui BrowserSource 共享一份侧栏，只读取 catalog 元数据；切换、关闭标签页不重建列表。侧栏复用 vfs-ui 默认的搜索与常用图标动作同行布局，通过 windowManagement 回调接入统一窗口图标、数量及订阅，不提供按编号打开入口。独立 Kanban 库在宿主未接管导航时仍提供自身侧栏，NestOS 不创建这份后备侧栏。主区标题突出看板名称，编号、刷新及复制编号/链接收进同一更多菜单；桌面保留当前页新建操作，手机新建进入菜单。宿主通过 mountTitleBar 插槽复用 WorkbenchTabs 的返回、向上和窗口清单，沿用工作台导航历史并隐藏重复返回行。普通点击在当前页打开目录、看板、事项或决策，并写入站内导航历史。会话入口在工作台打开单独的会话标签。显式打开的窗口保留自己的筛选、滚动和草稿，隐藏时暂停读取。向上从详情回到所属看板，从看板回到目录，目录隐藏向上；窗口可切换、固定和关闭，未保存表单不能被批量关闭丢弃。看板、日志、决策页签位于页头下方，切换后保留看板身份及一致的操作位置。搜索与提交单行排列，状态、执行状态、领域和里程碑收进筛选面板；已有筛选显示状态标记，折叠不影响提交。手机横滑切换阶段并按列吸附，不常驻额外的滚动提示与前后阶段按钮；分页入口仍保留。详情中的引用操作也使用同一菜单。

父项详情分页展示直接子事项，提供新建子事项并预填父项和合法工作类型；子项详情可返回父项。默认层级为目标、功能、任务，不允许同级任务循环嵌套；依赖单独定义。

菜单支持原生键盘操作、Escape 关闭并返回触发点，点击外部关闭；菜单内 Escape 不触发详情抽屉关闭。窄屏页头操作换行，页签不折行，菜单及高级筛选限制在视口内；看板列和列内条目继续独立滚动。窄屏有事项时只展示有内容的阶段，避免空列占满首屏；空看板仍保留阶段空态。


## 决策开发执行与工作区消息

决策保存宿主提供的不透明 `externalRefs`；NestOS 的 `recordResources` 只列出远程项目，允许多选，后端再次核验。确认决策后 `runRecord` 默认在来源看板创建唯一协调任务组，组内统一拆分、执行与验收，多项目执行子任务各自绑定一个选中项目。看板承载持续协调的项目或交付范围，小功能不自动提升为看板。当前看板须已启用 AI；执行不隐式解除暂停，不覆盖原 AI、Git 或验收策略。仅显式 `placement: new-board`（界面“在新看板运行”）创建独立执行看板。

运行冻结决策内容和执行位置，保存发起时自动化配置快照供审计；同板任务受该看板统一 AI 配置和暂停约束，独立看板使用发起时绑定。返回 `rootItemId` 与 `itemIds`；只汇总本次运行任务，不受同板其他任务影响，子任务全部完成后关闭功能父项，取消子任务则运行失败。来源决策关联根事项，关联更新引起的修订变化不重复创建运行；相同决策内容的重复点击返回原运行，更换执行位置需避免已有运行冲突，不同内容修订不能越过未收尾运行。旧运行保留原看板和任务身份，不自动搬移正在执行的会话。决策的 confirmed 表示决策有效，执行进度由 `recordExecutions` 单独投影，避免把决策有效性与开发进度混为一个状态。

自动化设置可以选择不透明的 preparation。产品预设 `nestos-work-preparation/git-worktree@1` 位于 app-core/presets；Kanban 库不认识 Git、Codex 或工作区路径。预设核验选中远程项目和已发布原生 Agent，保存 base commit、分支、创建意图，再调用项目进程端口创建 `_nestos/worktrees/<dispatch-id>`。相对 Git 元数据使进程 `/workspace` 与原生 `/projects/<project-id>` 命名空间可共享工作树。创建结果未知时只核对原工作树，不另建分支。

开发调用显式使用持久等待策略（调用层 timeoutMs=null），不继承通用 Effect 的 30 秒超时；内层 Harness 默认同样不设置总时限，只有显式配置才施加总期限，原生取消仍确认停止后收尾。每次派发保存独立的连接、受管 Agent 发布回执和 NestOS executionSessionId；原生执行本身沿用 Effect journal，执行观察通过已持久化的上下文绑定将原生 sessionId 及时关联到事项，终态补充 turnId。连接的 directory 是项目内已存在的相对目录，需节点正向声明 workingDirectory 能力；旧节点明确拒绝，不能退回主工作区。工作树及历史会话保留供恢复和独立验收，不自动合并或删除。规划、开发和终态 hook 为不同用途的调用，标题分别带阶段和事项信息，主执行绑定不被 hook 覆盖；原生名称使用 Session 标题元数据，不从包含系统提示的 JSON 首条消息推导。

工作树内使用 `_nestos/kanban/`，不使用 Cells 内部保留的 `.nestos`：

- `prompts/`、`manifest.json`：本次提示词与输入的审计副本；不参与 Session 通信。
- `commit-trailers.txt`：冻结的提交来源，供 Git 交付核验。
- `artifacts/`：开发产物；完成仍需真实执行终态、产物核验与独立 accept-execution。

通信使用 Cells scope MCP 2.0。`session_report` 发布 progress、clarification、error、resolved 或 result；宿主通过固定 API 消费，持久提交业务与通知后写 acknowledge。问题须由同 scope 的 resolved/replyTo 解决。用户答复通过原 Session 正式队列传递，保留 replyTo 与稳定 operationId。通道订阅只发送失效版本，宿主扫描补漏；日志只包含安全身份、阶段、错误分类与耗时。

CLI 提供 `kanban list/create/show/targets/resources/execute/record/records/run/runs/workflow/events`、`agent list/show/save/status/publish/receipt/connections/bind` 和 `notify list`。写入命令从 `--file` 读取冻结 JSON；核对沿用原操作身份，未知结果不自动换 ID 重发。


### 2026-11-02 真实 CLI 验收

已通过远程 CLI 建立“开发”看板与 x1 决策，自动分析依赖、发布执行 Agent、创建工作树并调用 x1:codex。原生 sessionId 在运行期间关联到事项；宿主重启后核对原派发，没有另发同一任务。完成消息与原生终态齐备后进入 review，独立复验 21 项 cloze/SRS 测试及类型检查，再用 accept-execution 完成验收。决策保持 confirmed，独立运行记录投影 completed；源看板保存验收日志。

第一轮继承 30 秒超时并确认取消后才重新派发，失败记录保留。实际链路促成精确范围读取、消息字段示例、初版 body 兼容及重复 running/unknown 观察回执修复。活跃派发的权威观察续持原 fence 租约，不据此制造 Session 活动或重派；同一观察再次出现按看板修订区分状态写入。原生最后一轮 completed、activeTurnId 为空，保留历史与工作树供后续恢复。

完整身份、提交、验证范围和限制见 [验收证据](fixtures/kanban-ai-cloze-20261102.json)。部署健康检查版本为 `20261102T084549-e2c9f5e9`；工作区 `_nestos/acceptance/kanban-ai/` 保存冻结 CLI 请求与返回值，工作树 artifacts 保留测试日志、补丁和子模块 bundle。未进行人工浏览器点击验收；澄清回复的自动续轮仍未实现。

## 提示词分层、生命周期与用户提交策略（2026-11-02）

### 审查结论与职责

旧开发适配器把执行指导写在内置 JSON，并把“是否提交”留给任务正文；子模块也没有统一的任务分支登记。现改为一条可核对的链：选择策略 → 冻结资源 → 准备仓库 → 上传并验证 → 正式调用 → 终态收尾 → Git 事实验收。Kanban 库只保存不透明的 preparation 与 preparationOptions，平台权限和状态转换不由 Markdown 决定。

| 层级 | 职责 | 优先关系 |
| --- | --- | --- |
| NestOS 默认 | 产品携带的默认 Markdown、通信协议和生命周期约定 | 默认配置摘要升级时替换全局文件；同版本重启保留调试修改；每次执行另行冻结快照 |
| NestOS 全局 | `/etc/kanban/<profile>/decision.md`、`task.md` | 物理 `<nestos>/etc/kanban/`，HTTP 多用户共用；管理员可写，普通用户只读 |
| 项目 | `_nestos/etc/kanban/<profile>/decision.md`、`task.md` | 项目同名文件整体覆盖全局文件；自定义 profile 必须能解析两份文件 |
| 看板 | 选择 profile、提交方式和提前准备的模块 | 保存通用选项；决策运行冻结绑定，已开始的运行不跟随修改 |
| Agent | 正式发布的角色和能力配置 | 角色指导追加；不能授予 Markdown 未获授权的能力 |
| 任务 | 本次责任、验收与依赖材料 | 不得覆盖本次冻结的提交策略 |

源 Markdown 可纳入版本控制；`.gitignore` 仅忽略 `_nestos` 的运行目录，保留 `_nestos/etc/kanban/` 可跟踪。默认模板正文声明源为产品资源 `kanban-development-prompts.json`，执行时解析得到真实 MD 文件。

默认提示词属于 NestOS 产品资源，随 NestOS 构建部署，不随独立 `@nestos/kanban` 或 `@nestos/kanban-ui` npm 包发布；这些库只提供通用机制和不透明策略端口。全局或项目 Markdown 可单独更新，新操作重新解析并冻结。已有操作、重试及结果未知请求继续使用其原始快照，不通过替换提示词重派。交付提示词统一声明构建、替换、验收、提交的顺序，以及提交内部分析、明确确认、Git 合并和宿主清理的职责。

### 执行路径与快照

```text
<项目>/_nestos/etc/kanban/<profile>/   # 可编辑的项目策略源
  decision.md
  task.md

<工作树>/_nestos/kanban/                   # 本次执行的冻结副本
  manifest.json
  prompts/decision.md
  prompts/task.md
  artifacts/
```

工作树仍是 `_nestos/worktrees/<dispatch-id>`。宿主进程通过 `/workspace` 使用授权文件系统，Cells 原生会话使用其项目命名空间；Agent 从工作树读取相对路径，不依赖宿主物理路径。

策略先写持久 journal，然后逐文件临时写入、完整读取核对、原子重命名，最后发布 manifest。manifest 保存入口、scope、每个文件的来源与 SHA-256、提交模式、仓库基础提交与任务分支。发布摘要另外入账；全部成功后才发布受管 Agent 并允许调用。恢复重新传送原快照，不读取最新源 MD；已存在文件必须逐字匹配。Cells scope 同时保存不可变快照；执行时只读取通道，改写审计副本不能改变当前授权。

提示文件按原始字节读取，核对读取前后大小、修改时间、版本以及正文响应版本。Cells 的保守版本失效可能由无关文件操作或命令完成触发；单次快照不一致时最多完整重读三次，只发布通过校验的正文与版本，不重发任务。连续变化仍报 `PROMPT_READ_CONFLICT`，日志区分正文响应长度、文件类型、大小、修改时间与版本变化，记录尝试次数及耗时，不记录正文。已冻结提示词及已发布文件仍须逐字匹配；重新读取不能绕过不可变内容校验。
初始规划请求显式指定当前为主规划阶段，生命周期章节（如 `postload`）仅在后续明确的生命周期调用中执行，避免将读取入口提示词误解为规划已经完成。

`decision.md` 用于规划/依赖分析调用。普通模型从冻结输入读取正文；选择原生规划 Agent 时，同样先准备独立工作树并把 MD 同步到 Cells。规划调用强制使用 changes 模式。`task.md` 用于开发执行；两份文件都随开发工作树上传。

### 生命周期

推荐章节为 `## preload`、`## run`、`## postload.succeeded`、`## postload.failed`、`## postload.cancelled`、`## cleanup`。代码围栏中的示例标题不视为声明。决策默认模板保留结构化规划结果要求，项目可增加具体终态章节。

- preload/run：开始时读取冻结提示及 manifest；任务主调用按 protocol 发布结果。
- postload：真实主调用终态确认后，使用原正式发布目标开启独立 Task-call；规划与任务分别读取 decision.md/task.md 的对应章节。用户未声明对应章节时跳过。
- failed/cancelled：不能向已经结束或取消的原生轮次继续发送；收尾只总结原因、保留内容和恢复信息，不重启开发或提交。
- cleanup：与终态收尾一起读取非破坏性清理指导；平台关闭自己持有的观察与文件/进程能力。删除工作树、分支、会话和推送并非 cleanup 的默认权限。

每个独立收尾使用 `<execution-id>-postload-<outcome>` 的稳定身份，先保存冻结请求和 submitting，再调用既有 published Task-call 入口。unknown 只核对原身份。待启动的收尾遵守看板暂停；已接纳的调用继续核对。主任务成功后等待已声明收尾结算，再进入 review；收尾失败单独记录、通知，不伪造主执行失败或成功。收尾输出保存在独立调用历史，通知可返回原看板。

决策 confirmed 仍表示决策有效，决策执行 completed 仍由本次运行所含任务的独立验收投影。规划调用的生命周期与整个决策目标的完成是两个概念。

### 用户控制提交

看板 AI 配置的 preparationOptions 示例：

```json
{
  "profile": "development",
  "commit": "worktree",
  "modules": "libraries/mdxeditor,libraries/ui-common"
}
```

| commit | 行为与验收 |
| --- | --- |
| changes（显式选择） | 保留工作树修改；所有参与仓库 HEAD 必须仍为登记的基础提交，擅自提交会阻塞验收 |
| worktree（默认） | Agent 在各仓库的任务分支提交，先子模块、后父仓库 gitlink；提交须继承登记基础提交，工作区须干净 |

Git 的 commit 落在仓库分支上，worktree 是该分支的检出目录。因此“只提交到 worktree”具体指只更新 `work/<dispatch-id>`，并不修改用户原分支。模式控制由用户选定、宿主冻结、Agent 执行，宿主再核验；这是一项工作流约束，不是对任意 Shell Git 命令的安全拦截器。合并、推送、创建 PR 和删除工作树为后续独立动作，本链不自动执行。将来发布多仓库提交时，应先保证子模块提交在对应远端可达，再发布父仓库指针。

### 子模块分支与延迟准备

普通目录属于父仓库。Git 子模块是独立仓库，必须有自己的任务分支；不同仓库可同名 `work/<dispatch-id>`。登记信息包括项目内路径、父仓库锁定的 commit、任务分支及交付 HEAD。

准备时只读枚举父提交中的 gitlink，保存为 manifest.availableRepositories，不克隆所有模块。`modules` 是可选的提前准备清单：宿主只初始化这些路径，从父提交锁定的 commit 建立分支，并在响应丢失后核对原分支。其他模块由 Agent 在需要时按 manifest 的候选信息延迟初始化和建分支；声明之外的独立仓库需要先澄清。测试覆盖了父目录重定位后子模块依然可用，避免 `/workspace` 与 Cells 原生命名空间切换导致 Git 元数据失效。

### 交付核验与关闭

核验以实际 Git 状态为准：检查父/子仓库分支、基础提交关系、HEAD、脏状态、已跟踪差异以及未跟踪文件内容摘要；包括仅有未跟踪文件变化的子模块。变化的模块必须属于被冻结的候选集合。进入 review 前保存交付证据，用户 accept-execution 时通过同一 verifyOutputs 端口再次核对。提交或文件内容变化产生 DELIVERY_CHANGED_AFTER_VERIFICATION，不能凭旧测试结果完成验收。

提示词/策略错误、模块初始化错误、分支不符、未授权提交、未提交修改、提示快照改写和交付变化具有独立错误码。关键阶段记录 operationId、stage、结果、耗时及安全错误分类，不记录 MD 正文、完整参数或密钥。提交违规会阻塞事项并去重通知；原执行事实和工作树保留。

关闭时立即停止新准备及收尾准入，等待已经接纳的完整准备/验证操作退出，再释放 VFS。目录事件只是唤醒，持久快照、正式回执和消息收据才是恢复依据；不新增第二套模型或 Git 执行器。

### 本轮验证

应用层全套测试 1,496 项通过、13 项环境用例跳过；Kanban 库 58 项通过。专项验证包括：两种提交策略、独立子模块分支、丢失响应恢复、延迟初始化、父目录重定位、待验收内容变化、收尾调用暂停/去重/取消恢复、Markdown 围栏解析，以及完整操作关闭屏障。类型、架构、样式、UUID 和活文档检查通过。

运行版本 `20261102T124632-fac4d3d1` 的真实 Cells 文件接口完成 MD/manifest 上传、相同快照重放及篡改拒绝验证，manifest SHA-256 为 `02985c2fc56f8f02b279930abaf0f5a3f97f703e7fd887ed8b70f7e6f7d7d3b9`。CLI 的 preparations 目录确认 commit 默认 changes，choices 为 changes/worktree。证据位于忽略目录 `_nestos/acceptance/kanban-ai/live-prompt-bundle.result.json`；本轮收尾模型调用使用模拟回执覆盖恢复分支，没有将其描述为新的真实模型端到端验收。


## 生命周期工作日志与会话访问

NestOS 将已提交的看板事件投影到独立的 `/var/lib/kanban/work-log.seq`，覆盖任务创建、派发、会话关联、执行开始、成功待验收、验收完成、失败、取消、阻塞与任务消息。开发预设通过实例回调记录实际完成的工作树准备和 Agent 发布；调用会话准备与正式执行会话关联分别记录，不用准备意图冒充执行接纳。工作树、分支、baseCommit、执行批次和不透明会话引用按需关联；用户消息只进入授权的业务日志，不进入诊断日志。

自动日志以事件序列或执行批次加阶段作为稳定身份，日志与投影水位在同一 SeqFile 事务提交；同一批次的相同观察、续租、重试及恢复不重复生成日志。自动日志的正文与摘要索引独立于协调状态，不占人工日志/决策的 200 条额度，也不为列表加载历史正文。`records` 将两类记录按时间合并后分页，游标同时约束看板与自动日志修订；`record` 复用授权检查，自动日志只读，其 confirmed 仅表示事件事实已确认，不替代任务验收；只有实际完成状态才生成“任务已完成”。任务及其创建时的父项都能查询关联日志；历史事件缺少关联字段时仅生成读取时的已有执行关联快照，时间是观测时间，不伪造当时的执行细节。

执行会话入口使用真实锚点：普通点击沿用应用工作台路由，Ctrl/Cmd 点击及“新标签页打开”使用浏览器标准行为，保留原任务与看板窗口。详情和日志可经宿主 referenceLink 解析原生会话引用；宿主按引用内的 projectId/profileId/sessionId 解析项目路径，不依赖当前选中的项目。父项的子事项列表显示各子项实际执行会话，不为父项虚构一个执行会话。独立 Kanban 库只消费 sessionUrl/referenceLink 端口，不解释 NestOS 会话命名空间。

前端非预期异常记录操作阶段、标准异常类型与脚本文件行列，不记录异常正文、完整堆栈或任务内容。Safari 的 `KANBAN_OPERATION_FAILED` 仍需依据实际设备的诊断定位；WebKit 18 的手机尺寸回归不等同于真机 iOS 18.6 验收。

旧版完成事件缺少结果字段时，工作日志按版本升级已有快照：仅当正式 workflow 的派发已 accepted 且事项已 completed，才以批次与阶段的稳定身份补齐完成记录；优先使用 closedAt，未保存历史时间时只记录当前观测时间。修复不重放执行、不提交协调命令、不更改事项状态，与新事件生成的完成日志共用身份而不重复计数。

排查执行使用 CLI 的 `session calls <caller-session-id> [--branch name]` 查看 caller、执行会话与执行树的正式回执，再用 `task show <session-id> <task-id>` 查看具体退出错误。阶段操作成功、执行成功待验收与事项验收完成分别展示，不能从准备成功或历史 unknown 记录判断当前任务需重派。

### 决策、项目与自动拆分

决策表单通过 `recordResources()` 提供远程项目多选；NestOS 校验所选项目真实存在且来源为 remote。决策运行可明确选择新看板；多项目由同一个管理任务统一规划，执行任务保留明确项目归属。开发任务通过 `itemResources(boardId, parentId?)` 提供单选项目，子任务继承并锁定父任务项目；HTTP 与 CLI 命令同样复验，不能绕过界面限制。资源约束属于 NestOS 应用策略，独立 Kanban 库仅保存不透明引用。

任务层级固定为管理任务 → 执行任务，旧层级在宿主启动时显式迁移并保留身份、会话和历史。管理任务的分析结果可返回 1–16 个直属执行任务，各项包含局部 key、title、responsibility、acceptance、dependsOn 和可选 estimate；估算策略启用时每项均须估算。宿主校验依赖闭环，生成稳定子任务身份，继承项目并原子发布计划。模型不能为子任务指定其他项目。同级任务用 dependsOn 描述依赖；就绪任务在 WIP 与执行资源限额内并行，优先级只排序已就绪任务，编号不承担依赖语义。修补请求统一交回管理任务，在其原会话中安排同级修补与复验。决策的可选优先级在创建管理任务时继承。父任务持久保存 `planning.execution: children`，不再领取或执行；只对依赖满足的叶子任务创建 Agent、worktree 和 Session。所有子任务独立验收完成后自动汇总关闭父任务；失败、取消、待验收均不冒充完成，重启不重新执行父任务。

新任务使用当前内置默认提示词或显式作者覆盖，并冻结本次实际内容；不自动迁移旧作者文件。工作树保留审计 manifest 与提示词副本，实际通信与上下文位于 Cells scope。

### Session 通道交付边界

Agent 不直接调用 Kanban 命令或承担协调职责。规划结果通过 `session_report` 的 result/payload 返回，宿主以冻结 scope 关联操作并验证结构和摘要。Session 终态只证明执行结束；没有结果保持 pending/unknown，正文不能代替结构化结果。读取机制位于 `run/channel-results.ts`，不依赖工作区文件。


规划 payload 校验与原子 publish-plan 归 Kanban 宿主；Cells 只提供通用持久通道。事件只负责唤醒，消息、业务回执及正式执行终态决定推进。`run/directory-subscriptions` 统一管理订阅释放，适配器只注入通道与唤醒回调。

### C4：通道交付与业务协调边界

```mermaid
C4Container
  Person(user, "用户", "确认决策与独立验收")
  System_Ext(executor, "Agent", "原生 Harness Session")
  System_Boundary(nestos, "NestOS") {
    Container(session, "Session", "通用执行机制", "传递指令和引用、绑定会话、核对终态")
    Container(adapter, "通道适配", "presets/run", "范围、摘要与业务结构校验")
    Container(coordinator, "Kanban 协调", "应用策略", "接纳计划、调度、日志与通知")
    Container(core, "Kanban 核心", "独立库", "原子命令、依赖、验收与幂等")
  }
  ContainerDb(channel, "Cells scope", "私有 SQLite", "冻结上下文、消息、交换及原生状态")
  Rel(user, coordinator, "确认与验收")
  Rel(coordinator, session, "正式提交及回执核对")
  Rel(session, executor, "执行及观察")
  Rel(executor, channel, "MCP 2.0")
  Rel(channel, adapter, "固定 HTTP API 和失效通知")
  Rel(adapter, coordinator, "已验证业务结果")
  Rel(coordinator, core, "协调命令")
```

通道不导入 Kanban 业务类型，执行者不能直接调用调度 API。独立终态 hook 使用自己的 scope 和 Session，报告不写回主任务；切换同样核对精确前驱及已结束的 turn。后续 review/续办显式选择原开发 native Session，不能把 hook 的会话当作主执行。

### Kanban Markdown 生命周期定制

每种入口共用同一命名规则：`decision.md` / `task.md` 为基础提示词；可选 `decision-pre.md`、`decision-post.md`、`decision-succ.md`、`decision-fail.md`、`decision-cancel.md`、`decision-clear.md`，任务对应 `task-*.md`。子任务复用 task 入口。文件只提供 Agent 提示，不授权工具或改变提交策略。

全局位置 `/etc/kanban/<profile>/`，项目位置 `/workspace/_nestos/etc/kanban/<profile>/`；逐文件项目优先，缺失则继承全局。基础默认内置，可选文件不存在就不运行该定制。所有选中文件在尝试开始前冻结、计算摘要，传送至工作树 `_nestos/kanban/prompts/` 并列入 manifest；执行中的源文件改动只影响新尝试。profile.json 明确列出额外配置文件，可携带 MD、JSON、YAML、TXT；目录穿越、未知格式、缺失必需文件、重复文件名和超过 32 个冻结文件均明确拒绝。

主 Session 先读取基础文件和 pre 文件；正式执行结束后，以独立且稳定身份的 Session 调用按 `post → succ/fail/cancel → clear` 读取文件，禁止重新执行原任务。clear 用于总结和非破坏性清理，不删除工作树、历史或绕过冻结的 commit 策略。已有基础 Markdown 的 preload/postload 状态章节继续使用同一生命周期执行器。聊天内容仅供阅读，业务交付仍需写入协议指定文件。

### 宿主提供执行上下文

决策创建、确认、运行与项目选择由 Kanban 宿主持久化；Agent 不负责查询这些身份。`work-context.ts` 从看板事实和决策运行记录组装 board（id/title）、decision（sourceBoardId/recordId/recordRevision/runId）、task（id/parentId/title/responsibility/acceptance/dependencies）、projects。规划和开发共用该上下文构造器，子任务通过同一 runId 继承决策来源。

新建决策先显示主从项目选择弹窗：一个主项目及零到十五个从项目。候选项目按已注册的 Cell `serverId` 分组，前端只开放同 Cell 的从项目，后端再核对注册项目、Cell、principal 和授权版本。请求的 `primaryResource` 与 `resources` 在创建操作中一同持久化，重试和恢复沿用原选择，不能借重试更换主项目。决策保存全部 `nestos-remote-project` 引用及一个 `nestos-primary-project` 引用；老决策保留既有执行绑定，不猜测或改写历史主项目。

决策列表顶部的项目选择仅控制浏览范围，默认显示全部项目。`KanbanRecordQuery.resource` 在摘要索引上按 system/id 匹配外部关联，然后分页；total、游标和归档记录都使用同一过滤口径，不能先分页再在界面过滤。主、从项目均匹配同一条决策，列表标明所选项目的角色；缺少历史主项目证据时不推断主从。新建弹窗预填当前筛选项目，允许用户显式修改；项目已不可用时保留原选择并禁用提交，不静默换成其他项目。

项目页的“项目决策”入口复用上述列表。可移植路由 `/@resource/<system>/<id>` 保留项目范围：只有一个可见看板时直接打开其决策列表；多个看板时先显示看板选择，不枚举每个看板的记录。看板内地址为 `/board/<boardId>/@decision/<system>/<id>`，所有片段分别编码。窗口、重开与返回沿用稳定地址，筛选不写入决策归属。项目候选读取失败时保留已加载的决策、筛选及重试入口；记录查询失败恢复之前的筛选，避免展示不相符的旧列表。

`pnpm test:kanban-browser` 在受管临时作用域运行真实 Chrome、完整 DOM 与内存 SeqKanbanStore，固定 100 条决策、两个项目和 50 条关联决策，分别记录冷打开、热筛选和新建弹窗就绪的耗时及逐次逻辑 API 调用，HTTP 调用另计。它验证库界面的实际浏览器交互，不替代已部署 NestOS/Cell 的网络和整页验收。

需求讨论在主项目的原生 harness Session 中进行，使用项目相对目录打开 Cell 通道。宿主传入 `primaryProjectId`、`secondaryProjectIds`、`projectIds` 及 NestOS/Cell 项目身份映射。模型提交的影响项目必须与已选范围一致，确认前再次核验绑定。决策落在看板中保存一份；项目关联不复制决策。任务卡片、任务详情和决策列表展示项目标识。

按项目生成的规划组仍保留自己的实施项目；规划和后续管理会话统一在主项目上准备工作区、打开通道和使用 harness。可执行子任务必须绑定单个项目并与所属组一致，不能因管理会话位于主项目就改写实施归属。`work-context.ts` 同时传递主从范围与当前任务项目；协调续办复用已冻结的工作区项目和原 Session。

Cell 通道的 `contextProjects` 声明一组注册项目及精确 revision。Cell 校验后生成保留的 `project-context` section 和正式 `projectContext` 回执，客户端不能自行填入该 section。目录由 Cell 根据执行模式转换：隔离模式为 `/projects/<Cell项目ID>`，原生模式为经过身份核对的实际目录。隔离 harness 仅额外挂载所选相关项目的只读目录；执行任务不继承协调范围的挂载。原生模式沿用既有协作执行语义。恢复与启动重验每个相关项目的授权、revision 和目录身份，绑定变化不能扩权或改派。

原生会话的事件观察携带精确 Session ID，从 Cell 保存的通道事实解析同一项目范围，避免从默认 profile 进程观察另一组挂载的 Session。旧节点不声明 `projectContexts: 1` 时拒绝创建主从项目会话，提示升级 Cell；不能在缺少目录映射时静默继续。打开主项目 harness 的授权变化与项目绑定变化分别提示检查 Cells 授权或刷新项目绑定，不自动接受新的授权。

准备工作区时将上下文随执行策略冻结到 Cells scope 的 identity/task/context/policy/instructions 与各提示词 section。首条 Session 消息仅含上下文引用，受管 Agent 只注入当前执行的通道指令；任务、来源决策、依赖结果和作者提示词按需读取。工作树的 manifest 仅为审计副本。来源身份由宿主负责，通用通道不识别 Kanban 业务字段。


看板任务卡片的「执行会话」为独立锚点，任务标题按钮仍打开详情；会话入口和任务按钮是兄弟节点，避免在按钮内嵌套链接。详情标题中的「执行会话」同样支持打开当前会话；普通点击通过宿主回调在 NestOS 内打开持久标签，已打开的同一会话只激活、不重复创建；移除重复的浏览器“新标签页打开”链接。修饰键保留锚点的浏览器语义。任务详情诊断区分 load/render/session/references/children 阶段，不将所有问题合并为 ui.render。

### 原始执行过程与完成后的后续工作

一项任务每次执行只有一个主执行绑定；NestOS Session ID 与原生 Session ID 描述同一次执行的不同层次，不表示重复开发。默认会话入口使用宿主提供的 `resourceId` 打开原始执行过程，保留逻辑 Session ID 用于活动与回执核对。原始上下文从当前分支唯一的有效 binding 和已授权项目挂载解析；多个候选或授权不符时不猜测目标。独立 Kanban 库只透传不透明资源 ID，不识别 Codex 或项目路由。

任务详情的「相关会话」按 Session ID 去重，并标识主执行、规划、修复澄清、收尾和讨论用途；一个会话可兼具多个用途。续办保留原 Session，每次派发作为该会话下的独立执行记录，记录 attempt、前次派发、Round／原生 turn、状态和起止时间；宿主可补充已持久化的工作区与分支属性。默认入口仍由正式执行绑定决定，最新活动和收尾会话不替代主执行；子任务仅查询自身关联。

`executionSession(boardId, itemId, {includeRelated: true})` 显式加载完整列表，普通活动查询维持原成本；独立库通过可选 `KanbanSessionSource.related` 注入关联，不依赖 Session／Kernel。NestOS 从执行绑定、规划 journal、收尾 journal 和参与者投影；规划旧记录按原 board/item/revision/signature 摘要核验并补建历史索引，后续规划追加索引而非覆盖历史。修复会话使用现有 `link-reference`：`system: nestos-fix-session`、`id: 实际 Session ID`，可选 `revision: Round ID`；登记不等于启动或完成任务。实际规划／收尾 Session 来自正式调用回执，不将 caller Session 当成另一执行会话。

列表在展开时读取，支持显式刷新及 NestOS 内标签页访问；15 秒轮询不枚举历史，重绘当前活动时保留已展开列表。读取只观察原持久记录，不提交指令、不取得 writer、不打开或恢复 Session。单会话的状态由授权冷摘要读取；执行状态核对对应 Kernel 任务及子树，原生 turn 按原 Invocation 检查 checkpoint／活动 journal，避免将新 turn 错配给旧轮次。缺失数据保留未知和具体错误码，不伪造完成时间。CLI `kanban sessions <board-id> <item-id>` 使用同一接口。

决策的执行完成后移除两种运行入口，新 operationId 也拒绝重新运行（DECISION_EXECUTION_COMPLETED）。原 operationId 的回执核对保留幂等性。之后发现问题应在适当看板创建新任务，关联原决策或已完成任务；不通过重新运行已完成决策覆盖原验收事实。

共享窗口列表的弹窗底部直接借用程序现有 nav DOM，保留原按钮、选中状态、助手和手机更多入口；关闭、切换或销毁时归还，不复制导航数据或重建一组按钮。Home 通过同一个宿主 showNavigation 端口展开当前模块 sidebar，保留窗口与草稿，历史记录为模块 list 页面，不打开 `/` 资源或新增窗口。vfs-ui 的窗口按钮仍只调用 open callback。

### 看板读取与活动刷新

列表首屏先用事项摘要，执行活动在独立槽位补齐；同一页仅活动变化时只更新执行标记，不重建卡片、筛选表单或滚动容器。详情的事项正文与目录并行读取，会话、分析、日志、引用和子项各自加载，局部失败保留正文并显示具体错误。普通读取不将整个编辑器设为 inert；15 秒轮询只读取活动及分析，不重读目录、事项正文、日志和事件。真实看板事件才触发后台快照刷新；后台刷新去重，前台导航、编辑和销毁使迟到结果失效，草稿及正在输入的表单不被覆盖。

未绑定执行会话的事项和空页直接返回已有授权查询结果，不额外读取全看板目录、工作流或 Session。执行桥对 inspect 抛出的读取错误按 1、2、4 秒递增退避，最高 60 秒；正常 running/unknown 回执保持原观察方式。成功核对清除退避，终态清理记录；退避不提交新执行，不更改原派发或将未知结果推断为成功。诊断记录原派发 ID、具体错误和 retryAfterMs。

### 执行观察与租约日志

相同 dispatch 的 outcome、code 和 outputs 未变化时，observe-execution 只更新必要的执行租约，不追加业务事件、不更新事项定义 revision/updatedAt，也不重发状态通知。独立 renew 同样只续租。执行桥正常 inspect 不写诊断；状态/错误变化、初次派发及读取错误恢复仍保留。任务详情折叠历史同状态续租事件，原始事件保持可审计；工作日志保留真正的 unknown→running 恢复，不按阶段永久吞掉后续变化。

### 显式续办与重启恢复

`continue-execution` 显式指定失败或取消的前一派发及全新的派发 ID。协调者才能请求；完成事项、过期前驱、仍未结算的执行、变更的计划或额外人工阻塞均拒绝。命令同事务领取新 fence，保留原派发终态，新的 attempt 通过 continuation.previousDispatchId 追溯来源。迟到的旧结果不能改变新尝试。请求 operationId、dispatchId 和 expectedRevision 必须冻结，HTTP 结果未知时只核对原回执。

独立执行桥只增加可选 prepareContinuation 端口。它读取前次已冻结的执行请求，再按原有 prepared/submitting 准入记录启动；重启只 inspect 已提交的同一请求。NestOS 使用正式 Session 提交队列，在原主执行 Session、分支和显式 Harness context binding 上创建一个新轮次；不重新创建主 Session、工作树或规划 Agent。原生选择使用 resume，表示恢复该会话的当前上下文，不声明严格原生 head 条件写；严格 continue 在没有该能力时仍拒绝。普通 Session 提交与冷回执观察封装在 run/session-submission，业务判断归 kanban/continued-work 及产品预设。

准入前先取得原 Session writer。只有宿主明确确认未启动且可重试的拒绝（如写租约暂不可用）才将同一冻结请求恢复为 prepared 并退避重试；该状态持久化后重启仍可接着准入。提交结果未知、网络丢响应和未确认的外部副作用保持 submitting，只查询原回执。普通状态观察不得重新发送 continue。

开发预设冻结原 commit/modules 约束，核验原调用、收尾调用和原生会话已停止，拒绝已清理/变更的工作区。保留未提交修改，将本轮 prompt、manifest 审计副本发布到原工作树 `_nestos/kanban/continuations/<dispatch-id>/`。以新 attemptId 原子切换 Cells scope，核对前驱 scope 与原生 Session，旧 token 立即失效；原逻辑／原生会话及工作树不变。项目级 `_nestos/etc/kanban/<profile>/task-continue-pre.md` 优先于 NestOS 用户策略，task-continue-post.md 可选；冻结后重启不重新读取作者文件。沿用 task.md 的交付与 succ/fail/cancel/clear 收尾规则。prompt bundle 最多 32 个文件，单文件仍限 64 KiB。

UI 的“续办原任务”只对宿主声明的可续办前驱显示，CLI `kanban continue <board-id> --file request.json` 使用相同的正式命令。续办请求进入看板日志；会话仍沿用原始深链，执行历史保留各次派发关联。重启恢复不自动把所有失败事项重新派发；已登记的续办请求由原执行桥和 Session 恢复链继续处理，成功必须经过原生终态、文件结果和交付验证后进入验收。

```mermaid
sequenceDiagram
    participant U as 用户 / CLI
    participant K as Kanban 持久协调
    participant B as 执行桥
    participant S as 原主 Session
    participant W as 原工作树 / 本轮邮箱
    U->>K: continue-execution(前驱, 新派发 ID)
    K->>K: 保留旧终态，领取新 fence
    B->>K: 读取持久意图
    B->>W: 冻结本轮 prompt、协议和上下文
    B->>S: 同一 Session 提交稳定轮次 ID
    Note over K,S: httpd 重启后只恢复原轮次与观察
    S->>W: 新 attemptId 的沟通和结果文件
    B->>S: 冷读取原轮次与执行树终态
    B->>W: 核验结果和 Git 交付
    B->>K: 同步执行结果与验收状态
```

### 关联工作区与受保护清理

KanbanClient 的可选 workResources(boardId,itemId) 与 cleanupWorkResource(boardId,{operationId,itemId,resourceId,version}) 是通用宿主端口，资源返回身份、位置、状态、属性、阻塞原因和检查版本。库不包含 Git、Cells、远程项目或路径策略。任务详情展开“执行工作区”时才查询，避免首屏、后台刷新反复检查远程仓库；CLI 同名子命令复用同一服务及授权。

NestOS 的 Git 策略位于 presets/kanban-work-resources：从事项和工作日志中找到既有 nestos-worktree 引用，再核对 automation journal 冻结的项目、任务及 worktree，不按分支名猜归属。历史缺失归属证据的资源只展示，不清理。资源区显示项目、目录、分支、当前目标分支以及使用中/保留/可清理/已清理/待核对。

工作区进程操作按远程节点串行，Git 事实检查逐命令执行，避免 Cells 进程准入互斥导致 EBUSY。只有节点明确返回 not-committed 的 EBUSY 才短暂重试，未知结果不重放；节点忙时展示具体原因并禁止清理。忽略文件按目录汇总，并通过路径规则排除待归档协议目录，避免遍历依赖目录产生超限输出。运行时关闭会等待正在进行的资源检查与清理。

只有协调者可显式清理。关联任务必须 completed，原调用及其终态 hook 必须全部 settled，原生当前 turn 不活跃且观察可信；prepared/running/unknown/succeeded 待验收派发均阻止清理。宿主读取根工作区的实际当前分支作为合入目标，检查工作树注册、分支与冻结身份一致、工作树无修改/未跟踪文件，且 worktree HEAD 是目标 HEAD 的祖先；仅聊天声称合入、补丁相似或任务已完成都不能替代 Git 证明。未初始化的模块保持不动；软件插件在报告交接成功后批准清理所属工作区内的忽略文件；通用 Git 默认仍保护未知文件。

清理先冻结检查版本并 CAS 领取唯一操作。软件插件将报告和必要附件压缩、校验后交给管理任务，持久化到项目主目录 `_nestos/kanban/deliveries/<id>/` 并绑定报告引用；不再复制整份协议、prompt、依赖或构建目录。交接回执与压缩包摘要确认后重新核对任务、原生调用和 Git 事实，才移除工作树及其已合入的所属分支，清理其中剩余文件。普通工作树使用 git worktree remove，已核实的填充子模块沿既有安全移除机制；不自动合并、提交或丢弃受控文件修改。会话、正式回执及旧版归档保持可读。

prepared/removing/cleaned 回执持久化。进入移除前的失败释放该次准备领取，可重查后重试；进入移除后的未知结果阻止重放。成功重试返回原资源状态并补齐幂等清理日志。并发操作、过期预览、项目变化、未完成任务、脏树、未合入、在用或未知执行均不得删除。


### 开发任务验收与服务版本

`review` 只表示执行者已交付，需记录独立验收结论；它不能证明 AI 独立验收通过、人工验收通过或某个构建已上线。开发预设通过 UI `reviewGuidance` 回调提供流程说明，独立库只渲染语义说明，不识别部署、Git 或 HTTP 宿主。界面的操作面板通过可选宿主端口列出真实能力、前置条件、状态、版本、冲突选项及确认框；不把说明当成已执行回执。

开发验收采用**替换当前服务**：保留当前版本与回滚信息，构建包含待验收改动的候选版本，停止旧进程后在同一地址、端口启动候选版本；不并行启动第二个共享数据的宿主。确认 health 的运行版本匹配任务及候选构建，再执行人工验收并记录证据；AI 测试与人工体验分别确认。涉及数据格式变更时先保存数据并核对回滚兼容性，不能仅靠切回旧二进制保证可恢复。

验收通过只记录结论，不自动 commit、合入、部署或清理。按原任务提交策略显式提交与合入主分支，再部署正式版本；只有终态、会话释放、修改已保存且成果已合入的工作区可以清理。未通过时创建关联原任务的修复任务，保留原交付基线与验收证据；进入原会话主要用于查看过程、沟通和澄清，修改成果必须重新交付并验收。需要时切回原服务。

合并阶段的设计要求是继续**原主执行 Session**，追加独立的合并分析轮次，保留原 Session、原生上下文和历史，不重新运行已完成的开发任务，也不改写旧轮次的终态。Agent 只读分析源工作区与主分支，输出文件清单、冲突原因、候选处理方案、影响与验证建议；分析阶段不修改主目录、不提交、不合并。原 Session 不可恢复时阻塞并明确报告原因，不自动创建替代会话。该阶段不能冒用仅接受 failed/cancelled 前驱的 `continue-execution` 开发续办命令。

由用户决定方案并明确确认后，才继续对应的处理与合入。确认记录须绑定本次源版本、目标版本和方案摘要，任一变化必须重新分析、重新确认；合入与其结果写入任务日志。原任务的冻结提交策略保持有效，不能靠新提示词扩大执行权限或覆盖旧验收证据。实际主目录操作由宿主授权的外部 Tool／Flow 核验确认、版本与副作用后执行，Agent 仍通过原 Session 的 MCP 2.0 通道给出分析与处理建议；不把 Git 冲突策略加入通用 Kanban 核心。界面提供原会话分析入口、逐项冲突选择及确认合并；开发预设的构建、替换和合并默认继续原 Session，由 Agent 阅读项目文档、脚本和部署约束确定具体命令，不要求用户编写 Flow。旧 Flow 绑定与已提交调用保留兼容，不是开发预设的前置要求。

工作区默认查询 `workResources(boardId, itemId, {inspect: false})`，只显示持久关联及可复制的名称、路径、分支；不会查询远程 Git、原生会话或把“已关联”当成可清理证据。展开时只读取一次，后台事件保留当前内容和在途请求；显式刷新重新读取关联，“检查清理条件”才执行检查。原无 query 的检查接口保持兼容，所有清理操作仍在后端重新核验版本和安全条件。手工“关联已有讨论会话”可多次添加，登记为观察者与状态订阅，不启动 AI、不合并对话历史、不替代主执行绑定。


### 任务操作面板与外部 Flow

可选 `itemOperations` / `runItemOperation` / `bindItemOperation` 返回能力 DTO；独立 Kanban UI 不解释动作 ID，不调用 Git，也不持有部署命令。宿主按事项注入面板可见性。操作区在首屏后独立补读，只有运行或未知操作才随可见页补查；编辑中的冲突选择不会被刷新覆盖。显式刷新会放弃未提交选择。

开发预设提供构建、替换、验收、原会话分析和确认合并。仅未提供原 Session 操作端口的兼容宿主通过配置下拉框选择带 `context:string` 参数的已发布 Flow，冻结发布版本及摘要。Flow 接收 JSON 字符串 `{schema:"nestos.kanban.operation/1",operationId,action,boardId,itemId,sourceVersion,targetVersion,resources,input}`，通过 Return 的 `result` 输出 `{schema:"nestos.kanban.operation-result/1",operationId,sourceVersion,targetVersion,version?,summary?}`；构建和替换必须给出版本。项目外部工具负责源证据复验、互斥、备份、单服务替换、健康检查、回滚及副作用回执，不能仅返回一段模型声明。平台没有内置项目构建命令或发布工具；未配置这些能力时不得将按钮描述为已经可以发布。

操作意图先保存在原 automation journal，再提交原 Session 或独立 Flow 调用。重启或丢失响应后，只核对原提交身份；只有明确未接纳的所有权拒绝可以重试。相同健康状态不追加日志；变化的阶段与具体错误写任务日志。操作会话加入既有会话关系投影。活动操作阻止工作区清理，显式清理与同任务操作共用串行边界。

合并分析核对主工作区干净、保留交付与原冻结提交策略，继续原逻辑 Session 和原生 binding，不能新建替代会话。任务专用目录为 `_nestos/kanban/review/<operationId>/`，冻结 manifest 和项目/全局覆盖的 `task-merge-pre.md`、`task-merge-post.md`；Agent 通过 `session_report` 的 result/payload 返回版本绑定的分析。每个冲突提供有限命名候选项，界面初始不代选。合并调用携带确认 ID、分析 ID/摘要、源/目标版本和用户逐项选择；发送前重新核对版本，实际合入工具必须在副作用前再次核验。验收通过要求构建/替换回执与宿主实际运行版本匹配，再使用既有 `accept-execution`，不自动合并或清理。


### 提交来源与双向通道上下文

新建开发工作区通过 `presets/kanban-commit-context` 冻结提交来源：用户存储的稳定 scope、项目、看板、事项及修订、执行身份和 workContext（包括来源决策的已保存运行快照）。上下文按 SHA-256 保存于原 automation journal，准备阶段发布 `commit-trailers.txt`。Conventional Commits 标题保持不变；允许 worktree 提交时，每个新提交附加 NestOS-Scope / NestOS-Board / NestOS-Task / NestOS-Execution / NestOS-Context trailer。changes 模式仍禁止提交。交付核验逐仓库读取真实 Git trailer，与冻结身份核对，再将提交列表关联到原派发；已存在于受信项目当前检出的提交不归属于当前任务，允许同步主线历史，但仅任务分支可达的提交（含同步合并提交）仍须携带本任务来源。源和目标历史各有 256 条上限，超限拒绝；交付核验与提交归属证据按派发身份和仓库证据摘要分别持久化，重新构建后的有效版本生成新记录，不覆盖首次交付；验收仍复验当前源码快照和实际运行版本；不自动 amend、合并或提交用户改动。历史无元数据的工作区继续沿用旧契约，不伪造来源。 新准备的协调子任务另外冻结 `NestOS-Coordination-Task`。宿主为每个新增的目标合入提交写入子任务 `NestOS-Task` 和协调任务 `NestOS-Coordination-Task`，从真实 Git 提交核对回执，恢复同一合入时沿用原记录。已有目标历史和旧回执按原契约核对。

合并分析开始前，宿主有界读取源／目标对称差的最近提交，验证提交可达性及元数据所属用户存储和项目，读取冻结任务／决策与当前修订。`commit-contexts.json` 保存预载数据，manifest 仅保存其路径与摘要，避免重复正文挤占 manifest 容量；历史缺失、外部提交或范围超限明确进入 unresolved，不推断其他 task。独立仓库查询仅接受已登记模块；引用必须为完整提交 SHA，Git 参数不接收任意修订表达式。

通用机制位于 `run/channel-protocol`、`run/channel-exchange` 和 `run/channel-session-continuation`；业务查询归 presets。Agent 使用 `session_request({id,method:"kanban.context.resolve",params:{repository,commits,include}})`。pending 必须结束本轮，不轮询、不同时发布最终结果。宿主待真实原生 turn 结束后冻结请求摘要与查询结果，通过固定 API respond 发布不可变响应，再持久领取唯一 submitting 身份，继续同一 Session、分支、原生 binding 和 generation。续办消息只携带响应 id/requestDigest/sha256；Agent 用 `session_response` 读取并核验。

同 ID 内容变化、作用域不符、响应改写、结果与新请求冲突均拒绝。单次响应最多 64 KiB，单批最多 16 个请求、scope 最多 128 个请求。网络／存储故障保留原快照，只有明确应用拒绝才发布 error 响应。宿主重启只核对原提交，丢失准入回执不重发；明确未准入的所有权拒绝才允许按原身份再试。Cells 重启把运行／提交中标为 unknown，按精确 turn ID 核对原生历史，不用 idle 推断完成。

```mermaid
sequenceDiagram
    participant A as 原 Session 中的 Agent
    participant C as Cells scope 通道
    participant H as NestOS 协调器
    participant J as 持久 journal
    A->>C: session_request，结束本轮
    C-->>H: 版本失效事件
    H->>J: 冻结请求及查询响应
    H->>C: 固定 API respond
    H->>J: 冻结续办并领取 submitting
    H->>A: 原 Session 续办，仅携带响应引用
    A->>C: session_response / session_report
```

交付仍须最终结果、真实执行终态、Git 交付核验及独立验收。scope 消息与工作区文件门闩分离，运行中可报告进度；活动／未知执行继续阻止清理。验证覆盖请求／响应改写、双端重启、发布中断、丢回执、批量多轮续办、显式错误、取消和等待时禁止交付。

### Agent 驱动维护与导航滚动

开发预设为 `ReviewAdapter` 提供 prepareOperation/readOperation。构建、替换服务和确认合并使用原逻辑／原生会话、独立操作 ID、冻结 scope 和 result/payload，复用通道交换与正式提交回执。正常详情不查询 Flow 目录，也不显示必须配置 Flow 的表单；已持久化的旧 Flow 请求仍按原身份核对，其他宿主可以继续使用可选的 Flow 端口。

Agent 读取项目 AGENTS.md、README、包脚本和现有构建／部署文档，选择并执行命令。用户确认验收、服务替换与冲突方案。operation-input.json 保存候选版本或已批准方案、版本和逐项选择，manifest 保存其路径与摘要；提示词不能扩大实际部署或沙箱权限。缺少能力时输出 blocked 和具体原因，宿主保留说明及原会话链接。构建成功还须提供实际构建清单或简要构建回执的项目相对路径及 SHA-256，宿主检查文件；服务替换核对实际运行版本；合并核对交付源未变、真实目标 HEAD 及目标祖先关系，禁止仅以聊天文本宣称成功。

系统恢复与维护的看板组包含一个「看板全局配置与提示词」条目（kanban:global-configuration），显式恢复资源目录内全部默认提示词、profile.json 和版本标记，覆盖全局自定义内容。恢复与首次安装、升级调用同一安装器；普通同版本重启保留调试修改。项目定制保留。项目的 `_nestos/etc/kanban/<profile>/` 同名文件优先。每次操作冻结并上传本次实际提示词；恢复模板不执行 Agent，也不自动构建、替换、合并或改写历史发布。

当前由原 Session 内的 Agent 执行命令，通过通道返回结果；没有新增「Session 生成任意脚本后由 Kanban 代调用」通道。若将来加入宿主代执行，应由通用且授权的 Cells 进程端口承担，冻结脚本摘要、参数、执行范围、批准及稳定 requestId，并查询原回执恢复；不能把任意文件写入视为执行授权。

看板的列内滚动仅在纵向限制 overscroll，允许横向手势传递到外层看板；移动布局移除横向吸附，保留浏览器原生双轴平移。窗口导航不捕获卡片横向滑动，不增加自定义拖拽执行器。

## 看板逻辑文件与删除

侧栏把看板 catalog 投影为 vfs-ui BrowserNode 文件；SeqFile 是唯一状态源，不生成第二份 .kanban 正文。BrowserNode.deletable 声明生命周期删除能力，资源提供者注入 preview/remove。共享浏览器管理进行中、取消和确认；deletion.confirm 可替代默认确认弹窗。底层行内 confirmDelete 则替代默认第二次点击，两种确认不会叠加。

个人看板通过 previewDeletion/deleteBoard 提供预检和执行。预检显式检查完整事项（包括归档项）、派发、分析、决策、维护操作、关联 Session 和 worktree；普通目录读取不运行这些检查。执行校验预览摘要和 revision；删除以独占屏障等待已准入的扫描、事项操作及资源清理结束，屏障之后的新写入等待删除结果；普通命令与扫描保持并发，读取不等待扫描。仍有负责人、运行/排队/未知会话、未结算派发或待验收结果时拒绝删除，先在任务或工作台处理，不假定取消已成功。

用户可选择清理已合入、干净且空闲的 worktree，默认勾选；每项复用原安全清理和正式执行核对。未合入、脏目录、使用中、不可达或状态未知的资源保留，禁止强制移除。任何清理失败停止容器删除；已清理部分不回滚，重新打开预检可继续处理。

删除以 delete-board 命令原子写入 deletedAt、关闭自动化、清空就绪队列并追加审计事件，目录和扫描不再返回该看板，后续修改拒绝 BOARD_DELETED。SeqFile 中保留历史、关联和 ID 占用；这属于逻辑删除，不清除工作台 Session。原看板链接仍可读取审计与保留资源并使用安全清理端口。安装示例不会重新激活已删除看板。宿主独立 journal 保留删除请求、预检快照和结果；同操作响应丢失后可核对重试，已删除状态不会重复清理。

## 临时验收资源的释放与异常恢复

临时进程监督独立实现为 `tools/temporary-process` 外部 Tool 包。核心看板不解析命令、进程名或端口；`temporary.run`、Node `withTemporaryScope` 与 CLI 复用同一机制。默认任务策略要求将测试驱动和预览服务放在同一个有界作用域，等待释放回执后发布终态。缺少受管入口时使用有界前台检查或报告缺失能力，不启动未登记的后台服务。已冻结任务提示不改写；新任务使用当前默认模板或显式作者覆盖，不迁移旧文件协议。

```mermaid
flowchart LR
  A[任务中的验收调用] --> S[临时作用域 / opaque scopeId]
  S --> G[独立 guardian]
  G --> J[持久身份与准备回执]
  J --> W[worker 获准启动]
  W --> N[bwrap PID namespace]
  N --> P[预览 / watcher / 子进程]
  T[正常结束 / 异常 / 取消 / 超时] --> G
  D[owner 或 guardian IPC 断开] --> W
  G --> C[TERM / 有界等待 / KILL / 核对]
  C --> R[closed 或 unknown 回执]
  B[宿主重新启动] --> V[核对启动身份与登记记录]
  V --> C
```

worker 的启动身份先持久化，随后才允许执行实际命令，消除启动后尚未登记的窗口。guardian 独立于调用者；调用者 SIGKILL 时 guardian 通过 IPC 断开清理，guardian SIGKILL 时 worker 通过 IPC 断开结束自己的组。实际命令在 PID namespace 内运行，即使后代 setsid 脱离进程组，namespace 结束也会回收。缺少 Linux/bwrap 约束时拒绝执行，不退回无保护启动。

每条资源记录包含操作作用域、规范工作目录、owner/guardian/worker 的 PID、启动时钟、系统 boot ID 与私有归属标记，不包含命令参数或环境值。目录 0700，记录与输出 0600，原子替换并同步后才发出启动许可。输出最多 4 MiB，超限终止；结果最多返回末尾 64 KiB，明确标注截断。诊断只记录 operationId、scopeId、阶段、结果、错误分类及耗时。

启动回收由仓库 httpd 启动器和已安装外部包初始化调用：有效且仍有存活 owner 的作用域保留；过期、unknown 或失去 owner 的记录进入核对与回收。旧 boot 的进程已不存在；同 boot 中 PID 复用或无法证明归属时保留 unknown 并报告，不误杀。正常完成、取消、异常、超时和 Tool dispose 共用释放路径，重启核对可重复执行。回收只处理登记的临时资源，不能静默收养历史手工进程。

临时进程退出不删除 worktree、分支、Session 或验收文件。正式服务替换与可续办 Agent Session 保持原生命周期，不使用该入口。故障回归使用真实 HTTP listener、setsid 后代、SIGKILL、同时丢失监督器及新进程恢复，并检查无关进程仍存活。
## Task 执行与 fix

五分钟准入、编辑租约、统一状态来源/转换表、执行控制、通道通知与 fix 确认见 [task 执行规范](kanban-task-execution.md)。

### 删除预检的按看板索引

自动化原始记录保存在 `/var/lib/kanban/automation.seq`；衍生关联索引保存在同后端的 `automation-board-index.seq`。索引键是 `[boardId, recordFamily, sourceKey]`，值只保存原记录键，不复制执行状态、Prompt 或正文。当前索引覆盖验收维护操作、决策运行、Fix 和任务回复；跨看板的决策运行同时索引来源与目标看板。Session、Git 工作区、文件请求与回执仍由所属模块管理。

Journal 首次打开时以一个跨 seq 事务迁移已有记录，最后写版本标记；失败或异常退出回滚整个事务，下次打开重试。后续原记录写入与索引维护同事务提交，变更归属会移除旧关联。重启看到已提交的版本后不再扫描历史；查询按看板前缀读关联键，再批量读取原记录。原记录是唯一状态来源，索引不是另一份状态机。

删除预检只分页获取一次事项及名称，并复用该列表检查资源与执行情况；事项检查与工作区检查各最多四路并发，失败时等待在途检查结束后返回错误。阶段日志包含 operationId、阶段、结果及耗时，不记录正文。远端 Session 和 Git 状态仍需实时核对，不能仅凭缓存、认领或未结算派发推断会话正在运行。

确认框按任务名称归并阻止原因，同一工作区合并展示并保留全部关联；ID、路径和技术错误码进入默认折叠的诊断详情。清理相同资源只执行一次，且所有关联检查均允许清理才执行。删除确认仍绑定 revision 和预检版本，提交前重新检查；不会因优化而把未知状态当成成功或释放责任。


### 安全退出与唯一执行状态

`record-runs:<sourceBoardId>` 中的执行记录是决策运行状态的唯一来源；`record-operation:<operationId>` 的 v2 回执只保存运行引用与冻结请求版本，不再复制可变状态和决策正文。读取旧回执时校验引用，更新为 v2 并从原运行记录恢复；引用丢失必须报错，不能依据旧快照新建一次执行。状态与错误码未变化时不写新的 updatedAt；Journal 内容相同也不重写或广播。

停止须先给扫描器与自动化协调层发送 quiesce，再等待已有 scan 安全结束，不能颠倒顺序。多个子协调器同时停止准入，然后等待全部确认；新执行在退出后从原冻结操作继续。提交前收到 SERVICE_STOPPING/DISPOSED 时，只有确认尚无提交回执才标记为可重试的 not-started；执行桥将同一个冻结请求恢复为 prepared，重启复用原身份。已有提交回执或响应丢失保持原提交与未知核对路径，不因停止而重复派发、创建新 Session 或标成功。正常停止不取消决策与任务；强制停止仍需核对外部结果。

### Cells 固定 API 与渐进式会话上下文

NestOS/cells-driver 使用 `/v1/capabilities` 和 `/v1/api/{harness|projects}/{operation}`。设置 → Cells 保存多个独立节点与凭据，和普通 MCP 配置没有投影、迁移或别名关系；被项目引用的节点拒绝删除和更改端点／授权身份。文件、同步、事件使用各自固定 HTTP 接口。

开发预设要求 Harness 正向声明 `sessionChannels`，不支持时明确拒绝。规划、开发、fix、续办、合并分析和维护均走 `/v1/channel/mcp`（统一工具契约，适配 MCP 2.0 与原生 MCP 2025 HTTP 传输），没有文件通信回退。scope token 仅访问本 scope，不能访问固定 API，且每次请求重验项目所有者授权；token 不进入 prompt 或日志。Cells 私有 SQLite 保存上下文、消息、请求／响应、业务 acknowledge 和精确 Session/turn 状态。

Codex thread 使用扁平配置 `features.mcp_2026_07_28=true` 和 `mcp_servers.cells_session`。scope 切换时先核对原 turn 已终结，原子撤销旧 token；对已加载 thread 执行 unsubscribe、等待 closed，再 resume 同一 thread 以刷新 MCP 连接。app-server 设置 `thread_unload_delay_secs=0`，不关闭原生历史或更换 Session。测试 `tools/cells/src/plugin/harness/tests/real_channel.py` 使用真实 Codex app-server 验证工具发现、上下文、请求响应、卸载续办和原 turn 历史；模型请求仅到本地拒绝 fixture，不调用外部模型。

Cells 0.4.5 起，项目模式的 Claude Code 与受管 DSH 也声明 `sessionChannels` 和 `workingDirectory`。Claude 通过原生 `mcp_set_servers`，DSH 通过按实际执行 Agent 身份绑定的工具扩展，接入同一端点、SQLite 通道和五个 `session_*` 工具；不在适配器内实现看板状态机。恢复及下一轮提交刷新绑定，失效令牌不可继续上报。工作目录由共同 ProjectRuntime 校验，不能越过注册项目范围。原生适配验收见 `tools/cells/src/plugin/harness/tests/real_native_channels.py`。

### 看板删除与资源归属

资源的 ownership 由宿主投影为 current/other/unknown，和执行占用分开判断。worktree 的冻结上下文能够证明属于其他事项或看板时，保留资源，不读取 Git 状态、不提供清理；归属记录缺失或检查失败时保留 unknown 及错误码。两者都不单独阻止当前看板逻辑删除，也不会被删除时的可选清理顺带删除。当前看板的认领、派发、规划、决策、fix、回复和原执行仍须结算；“无法确认归属”不能当作“当前执行已停止”。

相关会话中的 discussion 可以继续存在。共享 Session 有新的其他轮次时，以当前看板关联的具体执行记录判定；没有具体记录时仍保留保守的 Session 核对。资源保留和墓碑保留原关联，后续通过原看板链接诊断及清理。取消和单项逻辑删除的状态、回执与恢复约束见 [Task 执行规范](kanban-task-execution.md#取消删除和收尾)。

删除确认遇到未结项时，可通过宿主 `requestBoardDeletion` 接纳持久的等待删除请求，默认等待已运行工作收尾，也可显式选择取消现有工作。看板 `lifecycle` 屏障阻止全部新执行，重启保留；阻塞项处理完后沿同一删除独占屏障自动预检、按选择清理安全资源并逻辑删除。界面必须明确告知后续无需再次确认，保留待删除看板可见，不能把已接纳请求显示成已经删除。`cancelBoard` 只执行整体停止与取消，不授权删除。

worktree 清理还会显式查询同用户可访问的活跃看板资源引用（包含归档/已删除事项的保留引用）。其他事项或看板仍引用同一 worktree 时，返回 WORKTREE_SHARED，仅保留资源、不阻塞当前看板逻辑删除；清理提交前再次核对引用，显式清理也沿用删除独占屏障，防止新的看板操作并发准入。

## 独立运行时与数据边界

`@nestos/kanban/runtime` 的 `createKanbanRuntime` 统一装配持久 journal、工作日志、决策物化、生命周期校验、执行控制与安全删除。NestOS 的个人看板消费该入口，只接入授权来源、正式执行回执、项目目录、会话通道和应用事件。通用扫描、父子计划汇总与拆解、幂等命令以及取消/删除恢复不再由 app-core 实现。

运行时不安装调度器；宿主在已有调度或失效事件中调用 scan，退出时调用 quiesce/dispose。扩展的扫描和关停统一排空，失败包含具体阶段和安全错误码。低层核心、存储、执行桥和 UI 入口仍可单独使用。

### 公开接口与执行数据契约

普通消费者从 `/runtime` 导入 `createKanbanRuntime({fs,actor,authorize,execution?})`，直接获得看板服务实例。入口的运行时导出仅有该工厂；实例不暴露 store、journal、fs、serviceFor 或底层装配上下文。可选资源、活动、事件和日志分别通过 resources/activity/onCommitted/log 注入。

执行接入统一为 catalog/prepare/submit/inspect/control。`KanbanExecutionIntent` 保存稳定意图身份、事项作用域、目标及上下文，purpose 区分 planning/work；`KanbanExecutionHandle` 保存适配器可解释的持久绑定；`KanbanExecutionReceipt` 表达正式执行观察与结果。运行时持久化句柄并索引意图，取消和恢复按原身份查句柄，不要求普通适配器提供 call/submission 或内部存储键。

运行时先核对宿主授权，再核对配置目标与执行目录及协调/执行主体。准备不会提交外部执行；提交前冻结绑定，响应丢失后只 inspect。控制仅有接受意图不足以结算，必须收到 paused/resumed/cancelled 的对应回执。不支持控制时保存 TASK_CONTROL_UNSUPPORTED，不宣称任务已取消。结果由运行时保存、摘要校验并核对派发归属；results 查询先校验看板作用域。执行成功但结果未到达时保持 unknown，无正文结果显式返回 null。

正文在当前事项上下文中出现一次。决策仅传来源身份及修订，相关事项仅传摘要，依赖结果限于直接依赖及已有的体积约束；额外数据由宿主按授权查询按需读取。恢复所需的 opaque data 可放在 handle.data；库不解释也不打印其正文。

### 业务适配与高级装配

`/integration` 是受信任宿主的显式高级接入入口，导出 assembleKanbanRuntime、自定义协调器和语义状态接口，普通消费者无需使用。NestOS 使用该入口接入其现有交互预设、正式调用和通知机制。集成端口不代表远程授权，不可将整个集成上下文透传至 HTTP/MCP。

`KanbanCollaboration` 拥有修复身份冻结、确认冻结、定义持久化和新任务接纳；NestOS 只判断用户确认、选择项目资源、调用 Cells 通道及投影通知。决策快照与修复查询、关联分析/回复投影均通过语义接口读取，宿主的这些适配不再读取 fix、record-runs 或 task-reply 的内部持久键。具体开发操作继续使用 KanbanOperationRecord/coordinateOperation 协调，构建、部署、合并的业务约束由业务预设提供。

看板状态与执行宿主状态分别由其所属方负责。执行事实通过稳定执行标识、作用域和版本核对后投影到看板，不能反向覆盖执行宿主。已提交事件带游标/修订用于 UI 失效和补读；事件用于通知，持久记录用于恢复。unknown 不代表失败或离线，不释放责任、不重新派发。适配器的执行观察不得用心跳或读取时间伪造进度。

验收以独立宿主为准：只注入存储、可信身份和授权即可运行基本看板；接入统一执行适配器后具备规划、执行、恢复、控制、结果核验和删除协调。`libraries/kanban/tests/public-runtime.test.ts` 直接消费普通入口，覆盖上述边界，不依赖 NestOS Session/Kernel/Flow 或 journal 布局。

### app-core 与 Kanban 的最终职责契约

普通运行时的接口已收拢，但 NestOS 当前仍通过 integration 装配，item-operations 中也仍有操作准入、绑定、状态投影与具体开发流程规则；不能把剩余代码统称为 DTO 转换。目标是让 NestOS 消费与其他宿主相同的功能门面，高级装配不成为日常调用路径。

app-core 消费的功能应分为：工作查询与编辑（boards/items）、决策与上下文（decisions/context）、动态操作（actions）、协作输入（collaboration）、执行历史与结果（executions）、资源删除预检（resources）、事件补读与生命周期（events/recover/close）。这些接口返回看板自己生成的可用操作、前置条件、禁用原因、确认要求和当前版本；app-core 不自行重算部署/验收是否可用，也不拼接底层命令序列。

Kanban 向宿主请求的能力应限定为：事务存储、平台访问校验、资源目录/版本核验、执行目标目录与 prepare/submit/inspect/control、可选协作通道、提交后事件投影。Session、Kernel、Cells、Flow、连接密钥和实际工作区均由宿主适配器管理，库只使用不透明引用与正式回执。

共享数据优先复用现有 WorkItem、ExternalReference、ArtifactReference、Command/Event；新增核心契约聚焦 ActionDefinition（操作身份、目标、输入/结果契约及必要前置条件）、ActionInvocation（作用域、稳定 operationId、expectedRevision、输入与确认）、ExecutionIntent/Handle/Receipt、ResourceSnapshot（资源身份与不可变版本）以及 ContextReference（作用域、版本和分段引用）。上下文/结果正文只保存一次，引用必须经过权限和归属校验。

操作的通用并发、幂等、绑定冻结、确认、持久提交、恢复和投影由 Kanban 管理。具体构建/部署/Git 合并规则由开发流程预设与外部 Tool/Flow 提供；复杂编排沿用现有 Flow，不在 app-core 或 Kanban 核心再实现一套工作流引擎。app-core 的剩余适配只解释资源引用、构造正式宿主请求、归一化回执和投影应用事件。

最终验收不能只统计普通入口参数数量：NestOS 本身必须迁移到功能门面；业务调用代码不出现 journal、store、serviceFor、scanTaskControls 等内部概念；增加执行后端无需修改领域状态机；从最小独立宿主到 NestOS 都通过同一组功能级用例验证。


### 前后台独立包

`@nestos/kanban` 提供平台中立的领域服务、持久化、协调运行时和 contracts，不包含 UI/CSS，不依赖 ui-common。`@nestos/kanban-ui` 独立构建与发布 DOM 界面和 style.css，生产源码仅消费 @nestos/kanban/contracts 和 ui-common。共享状态投影是 contracts 下的纯函数；前台不能深层导入后台文件。

KanbanClient 是两包之间的调用契约，本地服务和 HTTP/RPC 客户端可以直接替换。app-core 装配服务与宿主能力，app-shell 挂载 UI 并提供窗口、导航、图标、翻译与事件接入。独立 UI 的远程客户端回归不依赖 VFS 或后台工厂；架构检查和浏览器打包同时禁止前台引入后台实现。

### 全局配置的安装与调试

HTTP 将物理 `<nestos>/etc/kanban` 挂到每个用户运行时的 `/etc/kanban`，管理员读写，普通用户只读。默认组位于 development/，包括 profile.json、bootstrap.md、planning.md、decision.md、task.md、fix/续办与维护阶段模板。启动比较 `.defaults.json` 的发布内容摘要；摘要改变时替换发布的全局模板及清单，写入前保存 pending 标记，完成后提交版本和代次；中断后下次启动重做安装。同版本显式恢复也更新代次，读取前后核对标记，拒绝恢复中的读取和跨代次混合快照。同一摘要的普通重启保留人工调试改动。此目录按产品升级替换，长期项目定制放项目 `_nestos/etc/kanban/<profile>/`。

新执行重新读取配置清单及文件，以项目同名覆盖优先；每次执行冻结实际正文、来源和摘要并传送到 Cells。直接改全局文件后不需要重新编译或重启，既有会话仍使用旧快照。bootstrap.md 的 sections、commit 占位符由宿主仅作文本替换，无脚本求值。密钥、权限授权、状态机和回执校验不能由配置文件改写。

管理任务和执行任务详情的「重新读取系统配置」读取当前生效的看板 profile，在原任务工作区发布独立的版本快照，再向已绑定的原会话排入下一轮读取指令。界面显示通知回执与版本摘要，当前执行的冻结输入、已提交结果和交付状态继续以各自回执为准。

开发仓库范围区分 prepared 与 available：`policy.repositories` 为宿主已准备的仓库，`policy.availableRepositories` 为已授权、可在当前任务工作树内按需初始化的注册子仓库。Agent 不得把后者未展开误报为待用户授权。初始化必须核对冻结 baseCommit 和任务分支，不修改共享主目录或持久全局 Git 配置；只有两个清单之外的新仓库才需要范围授权，真实准备失败走技术错误报告。

决策列表默认严格按最近活动时间从新到旧排列，符合筛选条件的记录参与该排序；用户可选择活动时间升序、创建时间升降序或待处理优先。排序偏好保存在当前浏览器；存储不可用时仍可切换排序。排序作用于合并后的决策与草稿全集，再分页；切换排序返回第一页，游标绑定排序及筛选范围。

### 澄清结算与任务组关注事件

决策标签红色计数表示当前看板及项目范围内需要关注的决策/草稿数量，不是未读数。计数和行标志使用同一合并投影，跨决策、看板与日志标签复用相同范围的快照；服务端看板修订变化或会话观察刷新时重新核对。在状态多选中勾选「只看需关注」可查看这些事项，筛选在分页前执行。计数包含待确认/补充输入、失败与待核对记录，归档记录不计入；每条对应行显示“需关注”。

正式决策的“需关注”标志右侧提供关闭按钮。人工协调者可通过 controlRecord/dismiss-attention 确认当前关注快照；事务同时保存操作回执与确认记录，包含操作者、时间和摘要。确认只影响关注计数与筛选，不修改任务终态、决策成功与否或原始错误。摘要绑定决策执行代次、任务进度与关联会话报告，业务状态变化后旧确认不再屏蔽关注；旧操作重试只能复用原确认，不会确认后来出现的异常。缺失任务状态也能按此方式清除当前关注。

决策页和看板共用筛选行布局。决策按已授权的决策和草稿标题搜索，先结合筛选再分页；中间依次放置项目多选、状态多选、归档和删除。两页以图标提交，手机聚焦搜索时仅保留搜索框和提交图标。状态菜单包含「只看需关注」及「包含已归档」。同一筛选中的多个项目或状态匹配任一选项，不同筛选条件同时生效。排序入口位于状态、创建时间及最近活动表头，创建时间/活动时间支持升降序，状态支持待处理优先。选中表头以高亮、方向标记与 aria-sort 呈现，默认最近活动倒序，切换排序回到第一页并保留项目范围。

每个工作区关联均可由人工协调者选择“忽略此项”。忽略要求事项已经结算，只关闭当前事项的该项收尾责任，保留资源及不可变的操作者、时间、原因和操作身份；不写入清理回执，也不修改其他所属事项的状态。全部关联均已清理或已忽略后，当前清理阶段立即结算并释放自动交付占用。界面分别显示“已清理”“已忽略 · 资源保留”，有忽略项的收尾显示“收尾完成 · 有保留”；工作区目录默认隐藏已处理关联，包含已处理时仍可追溯。

任务组详情以“任务结果”和“工作区收尾”两个区块分别呈现：已完成子任务与历史协调内容折叠，收尾资源表默认展开，资源、状态、阻塞事项和操作在同一行。资源归属来自冻结工作区上下文，可直接进入真实所属任务；清理仍由后端重验归属、版本和 Git 条件。已完成任务不再将旧协调验收建议渲染成当前操作。归属未知、缺失或未合入等检查结果投影为收尾阻塞，不冒充运行中，也不改变任务的已完成事实。

同一执行 scope 中对同一问题重复发送 resolved 时，保留第一次闭合身份，后续合法回复按幂等操作接纳。宿主消费通道消息后，以 Cells 当前原生轮次的 running/submitting 状态判断是否仍在执行；最初调用已结束不能替代后续轮次的终态，也不能提前验收结果。

任务组卡片汇总子任务的运行、澄清、待处理、待验收、暂停和等待数量；详情列出需关注的子任务及其原执行会话入口。关注事件由同一次看板查询投影，覆盖分页外的子任务；状态尚未确认与执行出错分别展示。

每个新决策执行只创建一个有效的协调任务组，多项目引用及主项目身份保存在该组，执行子任务各自选择组内的一个项目。管理会话在主项目中打开并绑定全部选中项目；重复提交复用原组，只有正式重启才产生新组，旧组先结算归档。历史多组执行保持原身份继续恢复，不自动改动在途任务树。

决策进度优先汇总当前 executionEpoch 下未归档的最新执行所关联的任务组，历史重试的 itemIds 仅保留追溯，不参与当前结算。当前任务组与列表摘要范围不一致时，按目标看板合并 ID 批量读取任务摘要，包含归档结果；当前组确实缺失或已删除时仍显示 TASK_GROUP_UNAVAILABLE，不能用保存的完成回执掩盖。决策列表的 KB 编号显示在名称前面，原始 ID 保留在提示中。

原分析会话的长期协调、Fix 复用、增量计划及状态事件续办见 [统一会话协调设计](kanban-session-coordination.md)。

开发与维护提示词在执行前检查符号链接与实际写入路径，依赖元数据、工具缓存和临时产物隔离在本工作树；只有冻结操作明确授权的制品库或部署目标可接受外部写入。可恢复工具问题由原会话修正、重验并记录证据；已发出的 error 必须通过 resolved/replyTo 结算，最终 result 不隐式解除错误。已证明不影响源码、引用、凭据或服务的缓存偏差可保留审计说明，不持续阻塞；归属不明的外部文件保留，完整性未知、权限缺失及产品决策才升级处理。

缓存隔离保留 HOME/XDG_CONFIG_HOME 的既有身份配置，使用工具专用缓存目录、TMPDIR 与 XDG_CACHE_HOME；确需隔离 HOME 时先读取既有 Git 身份并以单次提交参数传入，不臆造作者、不改全局配置。提交来源查询只使用已声明的 kanban.context.resolve；作者身份来自项目已有 Git 配置，不转化成用户产品澄清。

允许提交的开发派发在隔离会话启动前由宿主以 user.useConfigOnly=true 读取项目已有 Git 身份，并随 policy.gitIdentity 与原始工作区记录冻结；续办沿用原身份。代理仅在单次提交参数中使用，不修改共享或全局配置。宿主缺少配置时在 git.identity 阶段报告 GIT_COMMIT_IDENTITY_REQUIRED，不从提交历史猜作者，也不把基础配置缺失伪装成产品澄清。姓名邮箱不进入诊断日志。

构建与合入后提示词依据项目工作区配置枚举全部包，释放本次操作或有记录的前序操作创建的可复现缓存与本地链接；不删除工作树、分支、用户文件或已发布制品。宿主删除前置检查失败通过 cleanupPrecondition 标记允许后续只读重检，条件不变不重复通知或记日志；实际删除效果未知时不重放。所有资源确认清理后才解除依赖。

开发交付前从项目说明与脚本发现适用于改动的准入检查，UI 改动包含 markup/样式一致性与公开导出检查，不能只用包内单测代替项目要求。已引入的问题在开发阶段修正；既有失败通过冻结基线区分。清理核验显式检查未跟踪与忽略路径，逐项核对归属；普通 tracked-only clean 状态不能证明缓存已释放。

### 整链交付与发布后验收

自动开发决策的复杂任务保留父子结构，不为每个组件重复完整发布。规划子项可携带不透明的 `executionProfile` 外部引用；Kanban 库只验证引用并随子项保存，不识别 Git、部署或开发阶段。开发预设从冻结的 `delivery-policy.json` 提供可选类型并校验依赖：默认一个整体实现交付；用户要求全面验证时才增加独立验收；额外独立源码事项先完成并集成，唯一完整实现交付事项依赖这些源码交付，独立验收直接依赖它。缺少类型、重复发布或遗漏集成依赖的规划不能被宿主确认为成功；原会话收到拒绝原因，可追加新结果。

源码交付执行相关局部检查，宿主核对真实提交与任务来源后先分析并无冲突合入，再接受源码与清理。它不构建或替换运行服务，界面明确显示「接受源码交付」。主检出源码的推进不会修改已经启动的不可变 HTTP release。完整实现交付任务从自己的工作树准备候选，统一构建、替换一次，再完成经批准的整合；已部署版本的回执仍须与实际运行版本一致。独立验收任务取得依赖发布的唯一成功回执，核对同一运行版本且不允许提交或修改源码；修复必须另建任务，不能在验收期间悄悄改变被验版本。父任务和决策等待子任务的独立验收及安全清理完成。

自动交付的动作列表与操作身份一并冻结于现有 automation journal；重启沿原列表与原回执续办，不套用新配置重放。每个副作用提交前重新核对看板暂停、删除屏障及任务取消；异步准备结束后也必须复验。暂停不强杀已经提交的构建或替换，继续观察其结果，但不启动后继步骤。「构建后自动替换」使用相同准入边界，暂停期间保留用户同意及原请求。

### 按交付边界规划，不复制 harness 内部步骤

同一项目的单项功能默认只创建一个整体实现交付子事项；明确要求全面验证时再增加独立验收。通用契约、组件接入、适配器迁移、局部测试和文档整理由同一 harness 在同一执行会话内规划；构建、部署、分析合并、清理属于交付生命周期，不能再创建「发布就绪」空事项。额外源码事项必须给出独立交付、审批、所有权或显著安全并行的实际收益，`splitJustification` 保存在原规划结果；复杂度、耗时、文件或 package 数量不单独构成拆分依据。开发预设配置声明最小计划与规则，独立 Kanban 库继续仅处理通用计划、依赖和不透明执行引用。

新计划的源码交付顺序为分析、合并、接受、清理；完整实现交付为工作树构建、发布独立制品、替换服务、分析合并、接受、清理。源码交付在合并后接受；运行验收依赖已确认的替换回执，分析与合并独立于构建、替换及运行验收。自动交付仍按冻结顺序逐步执行，全部要求结算前不释放后续交付。独立验收只读取冻结发布回执，核对实际运行版本，不修改源码或重复构建。原冻结操作按原顺序核对取消/收尾，不能重解释已经接纳的副作用。

默认成功报告与清理在原执行轮次完成；只有配置显式 `task-post.md`、`task-succ.md`、`task-clear.md` 等自定义钩子，才另行触发受管收尾调用。失败、取消和自定义钩子机制保留。Kernel 执行树已结束而 Round 回执尚在同步时投影为 running/settlement pending，不误标未知结果或重复提交；真正缺失回执/退出证据仍保持明确故障与未知边界。

工作树安全检查使用同一 automation journal 中的 `work-resource-jobs:<id>` 关联索引，只存操作/钩子 ID，每次仍读取其唯一原始记录状态。新资源出生时初始化空索引，操作在外部提交前登记关联；保留资源仅在首次缺失索引时重建并 CAS 合并并发登记项。续办钩子按显式 worktreeId 关联，不依赖尝试 ID 的前缀。清理不因索引、原始记录或正式回执缺失而自动放行。

任务组子事项使用与看板相同的 KB 编号，同时保留原始 ID 的提示。详情面板承担唯一纵向滚动，活动轮询按事项 ID 就地更新，不替换未改变的卡片、按钮和会话链接；组的运行修订/关联变化不重建冻结详情表单，实际控制或定义变化仍刷新。

事项操作查询只投影已提交的状态，不加入执行串行队列、不观察或推进外部操作；后台扫描和显式命令负责执行。不同 RPC 能力的查询分批发送，助手概览不能把看板查询一起阻塞。慢调用审计按 requestId 单独记录 invoke 和 snapshots 阶段，不把整批耗时当作各调用耗时。

单事项和单决策详情使用一次 SeqFile 批量读取取得同一快照的看板索引及目标行，只校验和展开目标正文。依赖与任务组投影复用摘要索引，不能为了一个标题、状态或存在性检查加载全看板正文及附件；远程条件存储同样只请求这两个键。完整看板读取和修改仍使用完整一致状态，正文损坏或缺失在实际访问目标时明确报错，不返回伪造的空内容。

规划准备及观察的临时 I/O 故障使用原 analysis 身份和原阶段自动恢复，默认最多重试十次，1 秒起指数退避、最长 30 秒；实际调度不早于下一次扫描。配置来自全局 `etc/kanban/development/recovery-policy.json`，首次失败冻结次数和退避参数，预算、下次时间和耗尽状态写入同一 automation journal，宿主重启不重置。恢复期间为分析中，带 recovery 次数和原错误码；耗尽才报告失败。明确权限、格式、完整性错误不重试；提交结果未知始终核对原回执，不能重提或伪造成功。当前决策须产生原协调任务组和其开发、独立验证两个子事项。

Cells 的当前规划轮次在完成回执包含 sessionId、turnId 和 operationId 时，若没有有效 result 且没有未解决的澄清或错误，宿主记录 blocked / PLANNING_RESULT_MISSING 和 handler=self。通过[原会话恢复校验](kanban-task-execution.md#harness-自动续跑)后，仅在原 Session 中补交报告。新轮次执行时显示分析中。缺少授权或已经用完续跑次数时显示具体阻塞原因，保留原 Session、执行记录和恢复入口。完成身份缺失或结果来源与当前轮次不匹配时分别投影 unknown / PLANNING_EXECUTION_UNVERIFIED、PLANNING_RESULT_UNVERIFIED，不自动重派。运行中和未解决澄清仍沿既有状态，已验证的结果不被后来会话覆盖。原会话补交有效结果后沿原 analysis 身份继续观察并推进，不重派原执行。缺失结果日志只含操作及执行身份、消息数量、阶段、耗时和错误码，并按完成轮次持久去重。


### 决策验证与交付选项

新建决策仅创建原生需求会话，LLM 只澄清未解决的需求，默认不做额外功能验证；用户提出验证要求时才讨论并选择对应方式，已有选择不重复询问。澄清与预览只保存可恢复的会话提案，不写入看板、不分配决策编号或创建任务；用户可以不创建直接退出，保留会话。仅在宿主核验真实用户“确认决策”消息与当前提案冻结摘要后，才创建、确认决策并启动后续流程。决策详情展示原始需求会话链接，关闭面板不会取消执行。未启动事项的修改必须整批获取持久编辑门闩，再按各事项 revision 原子保存；已启动事项通过任务组管理会话提出后续事项。

验证方式默认 none/release（不验证，构建并替换版本）；已明确选择的其他方式保持不变。存储保持验证级别与交付方式两个正交字段，但仅接纳下列组合，并纳入不可变执行快照和指纹：

| 界面选择 | verificationLevel | deliveryMode | 行为 |
| --- | --- | --- | --- |
| 全面 | full | release | 构建、替换并独立只读验收 |
| 快速 | quick | release | 构建、替换，由开发会话针对性检查 |
| 不验证，构建并替换版本 | none | release | 自动构建、替换、无冲突合入并清理，不创建独立验证任务；保留构建完整性和启动健康检查 |
| 不验证，仅构建版本 | none | build | 仅构建，等待人工验收，保留工作树 |
| 不验证，直接合入 | none | source | 不构建或替换服务，按冲突保护合入 |

新决策默认自动执行，不再要求勾选自动完成。澄清、版本证据不匹配和冲突必须阻塞。仅构建模式不能自动替换、合入或清理，直到收到人工验收与后续操作的正式回执。独立库只管理通用依赖、执行与验收；部署及 Git 规则留在开发预设。

会话可点击入口统一标为“进入会话”，保持原生资源身份并在 NestOS 内新标签页打开。

### 失败恢复、前置修补和显式重启

普通会话诊断不改变已完成事项，也不重复发布原执行的完成事件。交付失败先核对原操作回执；unknown 不能重发副作用或冒充取消。`continue-execution` 创建新 fenced attempt，保留失败记录并指向前驱，沿用原 Session。实际版本与原证据不同，只接受关联任务的正式新部署回执，或真实用户明确批准的新目标；不能用当前 HEAD 或空闲 Session 推断验收成功。

fix 由**任务组原管理会话**提出，开发和验收会话不直接创建修补事项。用户发送精确的“完成”后，宿主冻结提案、确认消息及目标 revision，再提交单一事务：

```json
{
  "schema": "kanban.coordination-proposal/1",
  "type": "repair",
  "repairItemId": "failed-verifier",
  "tasks": [{
    "key": "repair-delivery",
    "title": "修复交付证据",
    "responsibility": "核对原交付操作并补齐正式回执",
    "acceptance": "新交付回执与实际版本一致",
    "dependsOn": ["completed-implementation"]
  }]
}
```

宿主 `insert-repair-dependency` 将新事项追加到同一任务组，并给失败事项增加该前置依赖。原已完成开发事项、失败 attempt、会话及原工作内容保持历史；新修补事项的结构类型服从任务组的层级配置。修补不得依赖它修复的失败事项，否则形成循环，整笔拒绝。其他下游已经执行或完成时拒绝直接改图，须先完成依赖重启。

新修补在正式验收前不放行，取消也不能视为完成。接受后，持久 `repair-resumption` 标记唤醒失败任务的新复验 attempt，沿用原 Session；不重做决策、不重跑已完成开发。版本约束仍然生效；没有有效新交付证据时保持阻塞并提示处理。扫描只读取未结算标记，不为恢复每轮读取所有看板。

显式“从头执行”与上述修补分开：`previewTaskRestart` 沿反向依赖边给出影响范围及版本，用户确认后 `restartTask` 先冻结范围并原子设置门闩、请求取消。unknown 或缺失停止回执时保持等待；完成停止和宿主空闲核对后才能提交 reset。范围、依赖或 revision 已改变则拒绝，不扩大已确认的操作。

重启沿用事项 ID 与编号，使用新的 executionEpoch 和递增 attempt；所有旧 dispatch、Session 关联、产物和终态保留历史。新轮次不能显示旧 Session 为当前执行、不能消费旧轮次产物；不相关事项不受影响。父组、决策运行投影随新轮次恢复观察。意图、控制回执和阶段提交均持久化在原 SeqFile journal，httpd 重启后核对同一操作而非创建另一执行。

CLI 使用 `kanban task preview-restart <board> <item>` 查看范围，再以 `kanban task restart <board> <item> --submission-file request.json` 冻结并执行；丢回执后使用同一文件的 `--file` 核对和继续。界面“从头执行”位于事项菜单，确认框列出受影响事项名称与编号。

续办在准备阶段失败时可能尚无新 Session 或工作区记录。恢复只沿同事项、同 executionEpoch 的显式前驱链读取已有冻结请求，不另建会话；桥只允许跳过没有提交记录、没有执行会话且明确失败的准备轮次。工作树资源索引保存收尾任务 ID，读取时统一转换为正式 lifecycle 存储键；缺失正式证据继续阻塞并记录具体读取阶段，不能用“空闲”推断收尾完成。

澄清回复与普通续办共用 originalSession 绑定：先核对原调用及执行树已结算、Session 当前无活动任务，再冻结原生 bindingId/revision/generation 与新 submission 身份。回复不得仅传 managed Agent target 而使用默认创建策略。已明确失效、无原生引用且无活动操作的创建失败记录保留为历史，不遮蔽唯一已确认的原上下文；未知或仍有活动操作的记录不能静默跳过。

续办后的验收快照从当前 dispatch 读取冻结的工作区上下文与版本证据，物理 worktree 及原生 Session 身份仍沿用原关联。不得按物理 worktree ID 回读首次执行的旧证据；历史冻结记录不覆盖，当前证据与运行版本不一致仍拒绝接受。

正式驳回的验收与执行失败一样可以在同一事项中复验：沿用原 Session，创建新 attempt，保留 rejected 结果及原证据。只有最新轮次、依赖已完成且没有活动执行时才准入，不能把驳回改写为通过或重复启动已完成的开发。

恢复检查的响应在生成 DTO 时省略缺失的可选字段，再持久化和计算严格通道摘要；不放宽请求规范化校验。澄清、操作和请求/响应续办共用原生上下文筛选，只排除已明确失效、无原生身份且无活动操作的创建失败历史。
服务控制描述优先报告当前宿主进程的冻结运行版本，不能在 launcher 尚未完成健康回执时用其上一版本批准恢复目标。

提交关联快照仅冻结当前 board/task/decision 的溯源，不复制规划候选正文、工具输入和交付负载；规划 manifest 与通道共用候选摘要，明细保留为按需读取的独立依赖章节。当前事项本身仍受原大小约束，超限记录具体字节数和限制，不能靠提高限制隐藏无关数据膨胀。

上下文容量的大版本回归门禁位于 `backend/app-core/tests/kanban-context-acceptance.test.ts`，默认包测试及根 `pnpm test` 矩阵自动执行。覆盖 1/50/200 个 UTF-8 历史候选，经过真实提交快照、manifest 文件发布和通道发送边界（Git 与远程传输使用隔离测试端口）。断言 manifest <64 KiB、提交快照 <48 KiB、按需章节保留原文、工作区打开与通道发送各一次、内存准备链 <5秒；日志仅记录数量、字节数、调用次数和耗时。同一次任务准备连续续办 10 次，manifest、提交快照和通道章节须逐字节一致，防止重复追加；这不替代远程 harness 自身长会话 token 用量检查。当前事项本身超限仍须拒绝，不能把测试或正常构建冒充完整远程性能验收。

交付快照只用冻结的源提交与目标提交确定版本。主目录未提交改动不再统一拒绝构建回执、部署和只读合入分析；快照传递 targetWorktree 的 dirty/statusDigest 元数据，由原会话检查当前实际差异。管理会话判断路径、模块及功能影响，无关改动继续自动链路；合入前复核当前索引、工作区、未跟踪文件及子模块，不覆盖、不重置、不提交其他用户改动。真实冲突、变更后的批准提交、无法证明独立或 Git 的实际安全拒绝才阻塞并报告具体原因。

“不验证、替换版本”交付在平台升级后，允许通过受信任宿主的可选 provenance 端口重新确认运行制品：制品完整校验通过、干净源码提交是原任务提交的后代，且任务从冻结基线至交付提交所改文件在新制品源码树中逐项未改变。仅上述冻结选择可采用该证据，快速/全面验收仍严格核对原目标。正式确认另存 acceptanceVersion/acceptanceEvidence，保留原构建与部署回执；缺失来源、提交不包含任务、交付路径变化或超出核对上限时继续报告版本不匹配，不宣称功能验收通过。

自动交付只对已有明确版本不匹配、且尚无接纳回执的最终确认检查可信兼容证据。通过后归档旧请求，分配新的稳定操作 ID 和当前 revision；未知或已接纳操作不得重放，真实失败与冲突不得自动放行。

运行版本兼容证据还比较旧、新已发布制品中任务所改独立库的 package.json 与 dist 文件指纹；忽略仅含构建路径的 source map，运行代码、样式、声明及导出元数据有变化则拒绝。比较不依赖可能已被清理的本地构建缓存，库版本号相同不能代替字节证据。


决策异常展示复用持久化创建操作和执行摘要，不另建日志区。没有 Session 的创建失败不出现在决策列表，保留诊断和幂等回执以核对未知结果。有 Session、尚未确认的讨论归为决策草稿，退出后仍可继续；草稿阶段不创建协调任务。有 Session 的失败记录在统一决策表格显示为接续失败状态，保留讨论标题（可用时）、创建时间、原操作编号、可折叠的具体错误及原会话入口。会话已创建但后续发送失败时，从既有原生创建回执恢复同一会话入口，不创建替代会话。仅尚未提交、没有绑定的历史创建操作允许补选主从项目，沿用原操作 ID；已提交或未知结果的操作不能更换项目。

已确认决策自动产生协调任务。规划失败或结果未知时，决策执行摘要应为 blocked，并保留具体安全错误码；不能继续显示 running。列表保留异常标记和协调任务入口；详情底部提供可折叠的失败原因，注明决策名称、编号、阶段、时间及执行操作 ID。Cell Git 不支持 relativeworktrees 时分类为 GIT_RELATIVE_WORKTREES_UNSUPPORTED；修复环境后在同一协调任务上显式重试规划，不重复创建任务，也不由查看页面触发重试。工作日志与会话正文继续使用原入口。


决策会话通过通用 MCP `session_request` 提交 `decision.cancel`（params 为 `{}`），不能通过 `session_report`、口头回复或停止 Session 代替领域取消。`decision.read.actions.cancel` 返回当前宿主要求的确认短语，默认“取消决策”；宿主核对同一原生 Session 最新真实用户消息后，冻结取消意图和稳定操作 ID。旧 schema=1 conversation-policy.json 缺少新增取消短语时使用默认值，保留其他已配置项。

未确认草稿持久化为 cancelled，保留原 Session、预览和来源；列表在同一表格将其标为已取消草稿，不再显示为待确认状态。该草稿不能再 propose/confirm 或创建协调任务，新需求使用新草稿。仅关闭窗口、停止一轮执行或没有回复不会取消草稿。确认后取消沿既有 controlRecord(cancel) 链路处理；cancelling 只表示已登记取消，不能声称执行全部停止，缺失/unknown 停止回执继续等待并保留错误码。只有正式决策状态 cancelled 才返回终态。丢失会话关联回执时，取消先核对同一讨论 Session 的已提交决策，防止误把它当作未创建草稿。

取消请求和重试沿用已冻结操作，已完成任务、原会话和历史证据保留。失败响应包含具体安全错误，读取时仍可看到取消阻塞原因；不会根据普通 Session 空闲或终止状态推断决策已取消。新增提示协议用于更新后的会话上下文；历史会话中仅口头表达的取消没有正式回执，不能据此自动回写终态，应通过 decision.read 获取现行取消能力后提交正式请求。


决策页统一使用表格，列为名称/编号、项目、决策状态及原因、执行进展、参与会话、创建时间、最后活动和操作。决策状态为草稿、等待执行、执行中、待处理、失败、核对中、已完成及取消/拒绝/替代等生命周期终态；参与会话按当前任务责任提供入口，不以会话空闲、已关联或某轮结束证明决策完成。归档是独立标记，保留业务结果、归档时间及原 Session 链接。默认先展示待处理、进行中和待规划的决策，再展示已结束的决策。已完成、已取消、已失败、已拒绝和已替代的决策同组，按决策编号分段数值降序。「已结束」筛选默认按编号降序。在该筛选里仍可点击表头调整排序，离开筛选后恢复普通列表的排序偏好。已归档的决策通过「包含已归档」查阅。表头固定，表格拥有有界纵向与横向滚动，不在滚动区外追加草稿、失败和归档区块挤占主内容。

正式决策沿现有领域 200 条人工记录上限一次读取摘要（不读正文或会话历史），与已绑定 Session 的未确认草稿合并、排序后每页显示 50 行，统一计算分页；草稿不会跨页重复或挤掉正式决策。游标核对看板、项目、revision 和总数，变化时回到首页。草稿读取失败仍显示正式决策与安全的重试原因。未绑定 Session 的创建失败继续不出现在表格中。

规划准备失败时，详情优先显示已知错误码的具体说明，而非统一提示查看诊断。环境修复后必须显式重试原协调任务，重新通过准备校验才进入创建或续办 Session；打开会话不会触发重试，也不证明恢复成功。浏览器验收另覆盖归档状态、合并分页及长表格滚动和可操作区域。

### 原会话中的可恢复错误

决策讨论、协调规划和任务执行均支持在同一 Session 中与用户共同处理阻塞：`session_report(error)` 保留原任务、会话、channel 与工作区；停止当前对话轮次不代表任务失败。用户进入原会话提供信息或指导修复后，Agent 必须复查修复结果，发布新的 `resolved`，其 `replyTo` 引用原错误 ID。普通聊天“ok”、`progress` 或最终结果均不能代替解除每个历史阻塞。`resolved` 只解除对应问题；随后继续原工作，并在提交独立结果、宿主校验与正式执行完成后推进任务。实际执行失败和取消仍沿用正式恢复/取消协议，不能用 `resolved` 复活。

协调分析使用非终态 `blocked`，保留原分析身份且不重新提交。决策会话以 `pendingReports` 暴露未解决问题的 ID 与类型，阻止确认或修改决策，但允许读取、正式取消及释放编辑锁；解决后恢复原草稿或正式决策，不重复创建。表格分别展示决策效力、总体进展与执行任务完成数，省略重复的管理任务汇总状态；草稿显示需求会话进度，确认后的决策会话作为来源链接，不将历史讨论阶段当作当前业务阶段。详情展示安全错误原因，不显示对话日志。可见页面沿用十五秒轮询读取会话元数据，状态变化不依赖看板 revision；隐藏、编辑中及销毁后不额外轮询。执行错误继续由已有 issue 记录和关联会话承载。

三类新会话的冻结提示均声明该协议。已存在 Session 的冻结提示不自动改写；可通过原会话的 channel-status 查询问题 ID，再上报关联解决结果。此功能复用 Cells 的 error/resolved/replyTo 通道能力，需发布新的 NestOS 宿主与 UI 才生效。

### Native Cell 中的 Git worktree 路径

Cell 的 `isolation = none` 不建立嵌套 namespace；其启动器转换工作目录，但不改写任意命令参数。宿主保持逻辑 `/workspace` 收据，Git worktree 创建、移动、删除与修复前读取真实 Git 根目录，只映射声明的路径参数；列表投影恢复为逻辑路径，子模块本地源也显式映射。这样避免将 `/workspace/...` 当成 guest 中真实绝对路径，导致创建 `.git` 父目录权限错误。无需通过更改不同 Cell 的 UID 或创建全局 `/workspace` 链接解决。

### 持久协调入口与问题处理者

决策为 Kanban 的首个 tab。未确认草稿直接进入原决策会话；已确认决策优先提供“进入管理任务”，在管理任务中提供“进入管理会话”，每个决策对应一个保留在主项目 harness 的原生沟通 Session，目录为 `_nestos/kanban/conversations/<scopeId>`。沟通目录不登记为 Git worktree，不参与任务工作区清理，全部任务完成后仍可进入。首次规划准备前先确保该沟通 Session 存在；历史准备失败的决策也能由卡片或任务入口按需建立，因此 Git 基线/worktree 失败不再阻断排障入口。创建采用稳定身份、正式操作回执恢复与同决策串行，不以未知结果为依据重新创建。

错误或澄清报告只声明二选一的 `message.payload.handler: "self" | "parent"`：当前 Session 能处理（包括在人类指导下处理）时为 `self`，否则为 `parent`。宿主将此字段持久投影到 issue/分析状态；不额外引入处理者类别，也不从自然语言推断。页面在对应决策下标明各待处理任务名称。用户点击时宿主核对实际执行：`self` 且原执行仍有效时进入原执行/规划 Session；`parent`、未声明或原执行已经结算时进入持久管理 Session。字段只选择沟通入口，不改变任务状态、权限或完成证据。

管理会话通过绑定的 `coordination.read` 读取任务及具体诊断，修复并复查后可调用 `coordination.retry-planning` 请求宿主按事项 revision 重试原任务。它也支持 `coordination.propose-fix` 生成受限项目任务组的追加/前置修复提案；提案不创建任务。`coordination.confirm-fix` 核对实际原生用户的确认语、提案摘要、所属决策及依赖后，才通过已有领域命令发布冻结计划；重放不重复创建。完成的原任务及其验收证据不被覆盖。错误报告的 `resolved` 和普通聊天“ok”都不能代替这些正式操作回执。

管理会话的 `coordination.operations.read {itemId}` 读取绑定管理任务的交付插件、仓库范围、操作状态、修订及确认要求；`coordination.operations.run {itemId,request}` 将操作委托给 UI 共用的 `runItemOperation`。request 使用返回的 action、expectedRevision、pluginId、scopeId、selections 和可选 followUp/reconcile；operationId 由宿主根据会话与请求身份生成并持久冻结，模型不能提供 confirmed 标志。需要确认的操作核对真实用户消息；结果未知时原请求重放保留身份与参数，或仅核对已有 run，不新建副作用。Git 更新不会重写失败分析的快照，需在同一管理会话读取最新交付状态后发起新分析；任务拆解的 retry-planning 不能替代 Git 分析。既有管理会话可通过 coordination.read 返回的 capabilities 发现插件入口，不改写冻结提示词。桥接日志分别记录读取/提交阶段、稳定 operationId、安全错误码和耗时，不记录参数或正文。

原生 MCP 仍只使用既有会话工具，插件不增加顶层工具。`session_request` 的 `kanban.discover` 返回获授权插件的简短目录；`kanban.describe {pluginId,method}` 按需返回选定方法的 query/command 分类及输入 schema；`kanban.invoke {pluginId,method,input}` 调用受信任宿主注册的处理器。`ChannelRequestPlugin` / `ChannelRequestMethod` 位于 `backend/app-core/src/run/channel-request-plugins.ts`，宿主可通过 `DecisionConversationOptions.requestPlugins` 扩展；不能由模型注册代码。调用冻结插件版本、方法和请求摘要，未知结果不能在换版后重新派发。当前 decisions 插件提供 list/search/read/status/propose/confirm，delivery 插件复用已有交付操作；未绑定已确认决策的草稿不暴露 delivery。`list` 按创建时间倒序、同时间按 ID 排序，包含归档决策，仅返回当前绑定项目范围内的记录；使用返回的 `nextCursor` 继续读取，棋盘修订变化时须从第一页重新读取。`search` 用于按标题或 ID 查找相关决策，目前只搜索底层前 200 条记录，不能代替完整列表。插件自行负责业务校验和授权，仍复用领域执行及回执，不以模型输出标记完成。 真实用户确认依据原生 turn 与已持久化的队列回执核对：宿主的 reply-* 续办轮次不是人工消息，只有已登记的对应宿主回执能排除；后续真正的用户消息仍会使旧确认失效，不能仅按文本样式猜测来源。既有规划会话结算后可登记原通道观察，不新建 Session、不改变目录。

决策 `dependsOn` 保存 `{boardId,recordId,title?}` 前置引用，支持跨看板的授权查询。提出及首次确认预览时校验目标可用性与循环，依赖图最多 200 个节点、32 层，单决策最多 16 个前置。确认后允许保存稳定 run，但在依赖准入前不生成管理任务、规划 Session 或执行任务；当前 run 投影为等待。上游必须正式完成且没有待处理交付/清理回执，才持久保存准入并使用原 run 身份继续。上游未完成、失败、取消或读取不确定不会放行；等待中的决策可直接取消。查询、展示和依赖检查不创建会话，不改变原会话目录。

运行时的 30 秒检查是事件之外的兜底：会话通道变化和看板事务提交仍立即唤醒既有监控，扫描在途时合并触发。扫描遍历看板后筛选未结算执行（prepared/running/unknown）、可准入的待启动/依赖事项及控制、恢复、通知补投工作；不会周期性重跑已完成任务，也不会仅因检查就调用模型。无事件触发的定时准入或恢复由下一轮兜底检查发现。该间隔独立于可见页面的十五秒状态补读。

活动执行的未解决 issue 与正式执行失败分开展示。恢复状态读取对仍为 prepared/running 且存在当前 attempt 未解决 issue 的任务返回 `state: blocked` 与 `pendingIssueIds`，不读取无关的运行版本，也不开放重试失败执行。界面提供原会话直达入口；即使调用旧的恢复会话入口，也只返回原会话，不投递“失败任务只读恢复”指令。真正结算失败仍保留既有复验流程。

交互轮次结束前，Agent 应重新核对 channel-status 的所有历史阻塞。修复或授权方案调整经实际复查排除旧阻塞后，需要新建 resolved 并关联原报告 ID；进度、聊天回复及回合结束均不代表解除。仍存在的仓库绑定/准备差异必须继续报告，不得为了刷新 Kanban 而伪报解决。GitHub 远程仓库已创建、Cell 项目已登记、主仓库子模块已接入及任务冻结仓库绑定已准入是不同事实。

### 同一原生会话续办后的活动投影

任务 dispatch 的未结算状态、最初 Kernel 调用的结束状态、原生会话后续 turn 的活动是不同事实。Kanban 不得使用最初调用的 completed 与 lastActivityAt 覆盖同一原生会话后续的 running。开发执行观察器复用已授权 session channel 的原生执行事实，按看板与内部执行 Session 记录元数据，并核对解析后的原生 Session 身份；状态来源不一致时显示 unknown/stale。

最新状态在内存中复用，只有原生 turn、状态或实际事件时间变化才持久化；正常重复检查不追加存储记录，读取时间只用于判断观察是否过期，不充当活动时间。冷恢复记录先标 stale，运行态缺少新的成功核对超过两分钟显示 unknown；不会枚举会话、读取对话历史或为每张卡片增加 Cells RPC。普通本地 Kernel 会话继续使用原有摘要来源。

“执行已结束”文案明确为“本轮执行已结束”，不代表 Kanban 任务完成。任务仍由未解决 issue、最终 result、正式执行回执及宿主交付校验共同推进。浏览器回归命令 `pnpm test:kanban-native-browser` 覆盖原 Kernel 轮次已结束、同一原生会话后续轮次运行中及再次续办，记录页面可操作耗时与逻辑 API 调用数。

### 原执行中断后的发送队列

Cell 重启后，原生执行已脱离但缺少精确 turn 终态时，Kanban 的运行事实与发送队列的接纳屏障分开保存。cells-driver 使用现有历史/inspect 的新鲜正向证据立即提示“需要恢复”；仅持续缺回执超过一分钟时提示核查，不把超时视为停止。会话顶部、原消息预览及折叠队列显示具体原因，工具预览不再声称正在执行。核查恢复重新读取历史、复验写锁及执行状态，经队列修订条件保存旧轮 unknown 并暂停后续指令；用户继续队列后仅派发已排队的新指令。不会完成任务、重发原输入或重建 Session。

回归入口 `pnpm test:native-queue-browser` 使用真实驱动、持久队列接口和浏览器 DOM，模拟原生协议，覆盖缺回执、确认恢复和继续发送；逐操作记录耗时、逻辑调用及 HTTP 数。该夹具不代替部署版完整页面的端到端性能验收。

## 每个看板的会话 harness 设置

看板“更多 → 设置”分别选择决策会话、协调/规划会话和执行会话使用的 harness profile。留空沿用原默认选择：决策/协调选当前项目可用的首个合格 profile，规划/执行沿用所选已发布 Agent 的连接。候选来自已授权节点的 profile 描述，缺少创建、项目运行、工作目录或 Session channel 能力的选项不可新选；失联的原配置保留并显示不可用，实际创建时明确报错，不偷偷切换其他 harness。

设置仅决定后续新建会话；每个操作在创建前冻结所选 profile，恢复和重复请求沿用原绑定。已有 Session 的协调、回复和恢复继续使用原会话。新建派生看板继承创建时冻结的设置；不同看板独立保存。切换执行 profile 会派生独立的受管连接/Agent，跨 profile 时重新采用模型默认选择，不修改原 Agent 或共享连接。

核心只保存有界的宿主字段 `settings`，通过 `configure-board-settings` 的 revision CAS、稳定 operationId 和人工授权更新。`boardSettings` 是字段目录查询；UI 不具有准入权。NestOS 的 profile 列举/能力校验、默认策略和会话绑定属于宿主策略，不进入独立库。选择 profile 不额外授予节点、项目或 Session 权限。

目录职责盘点、混合职责证据及分阶段迁移验收见 [Kanban 宿主边界审计](./kanban-host-boundary-audit.md)。

## 宿主职责迁移与持久控制

通用协调结果/提案校验、后代范围、决策确认与取消核对、修复续办和资源占用通过库的 integration 入口复用；NestOS 只提供业务动作、授权资源、原生观察和外部交付。`commitCollaboration` 原子准备检查点、原命令请求与提交意图，再分别核对领域提交与 ACK。重开保留原请求和已提交阶段；ACK/通知按原身份幂等交付，不重复创建工作项。`KanbanAutomationJournal.updateMany` 在单一 SeqFile 事务维护记录及二级索引，回调只能同步变换数据。

独立调用的请求冻结、首次 claim、回执查询和双终结判断由 Session 的 `controlIndependentCall` 提供。相同 requestId 不得换动作或目标，旧提交记录只查回执；应用适配器保留原 key 和直接 submission fallback。具体归属及兼容约束见[实施结果](./kanban-host-boundary-audit.md#实施结果)。

### 人工跳过交付操作与验收豁免

任务详情按 **构建 → 替换 → 验收 → 提交** 四步展示，后一步必须等前一步成功。提交内部依次完成原会话分析、冲突选择与 Git 合并确认、Git 合并、工作区清理；清理保留原 Session 历史和入口。验收通过先保存核验回执，待提交成功或明确豁免后才接纳任务并解锁依赖。重新构建会使后续旧成功回执失去当前准入效力，旧记录继续保留；源码交付省略构建与替换，仍先验收再提交。

待验收详情把当前交付操作直接放在状态下方，替代重复的“请检查后再决定”提示；其余交付操作收起，仍保留重建、配置、跳过及历史入口。当前步骤按后端返回的执行进度、在途回执和 enabled 投影选择，不在 UI 重新推导业务准入，不新增查询。未决回执优先展示核对状态，确认框与选项沿用原表单；展示下一步不自动执行，也不把待验收改为已通过。

人类协调者可展开“跳过此操作”，填写原因、查看实际影响并确认。执行前置图与跳过传播图分离：跳过构建联动替换和验收；跳过替换联动验收；跳过验收只豁免验收，继续提交的分析、合并及按实际成功结果清理。跳过提交须单独确认，联动其分析、合并和清理。已通过或已被后续成功操作消费的前置项不可追溯跳过；在途或结果未知的操作必须先确认停止。历史和当前有效豁免均保留当时明确确认的操作集合，不按新图扩张或撤销旧选择；未决执行仍显示待核对和原会话，不能伪装成已跳过。

清理失败单独保留具体原因，在“提交”内提供重试清理，不重发 Git 合并。确定未执行的前置校验失败可产生新清理尝试，结果未知沿原清理身份核对。四步分组由宿主提供通用分组元数据，UI 不复制业务依赖规则。

客户端通过 `runItemOperation` 的独立 `action: skip` 及 `skip: {action, reason, affected}` 请求，旧宿主不识别该动作时拒绝，不能把“跳过部署”误当成“执行部署”。后端重验人类协调者、操作快照修订、影响列表和最新 dispatch，持久冻结意图并以正式看板命令 `waive-operations` 原子追加任务的 `operationWaivers`。记录含真实确认人/时间、原因、派发身份、冻结依赖及各操作原状态/运行身份，区分 direct 与 dependency；旧失败及会话证据不覆盖。幂等重试沿原操作身份，未知提交只核对原看板回执。

跳过验收只记录豁免意图，未跳过的要求仍须完成。其余操作均成功或被明确跳过后，宿主携原 waiverId 正式接纳执行，`acceptanceResult.outcome` 为 waived，并显示“已完成 · 有豁免”，不能显示为验收通过。普通接纳不能抹去已有验收豁免。自动推进消费 skipped 状态，不重新执行跳过操作；只有清理被明确豁免时才跳过清理并保留工作区；提交失败或待核对时也不启动清理。已豁免的前置项只有在更早要求已完成或被明确豁免后才解除后续准入；合并仍需真实分析方案、版本匹配和确认。历史记录随任务保留，管理会话的最新读取同时返回验收结果和豁免证据。

`pnpm test:kanban-skips-browser` 通过真实领域、SeqFile 存储、宿主验收服务和浏览器 DOM 验证影响预览、逐项跳过及最终有豁免完成，统计每次点击至可操作耗时、逻辑 API 与 HTTP 数；该内存宿主夹具不代表部署版整页性能。

### 交付操作的提交反馈与阶段显示

操作表单在发出 RPC 前立即显示提交提示、标记 aria-busy 并暂时禁用操作按钮，直到取得回执；后端没有接纳前不显示为已启动。失败在原表单保留具体原因、恢复按钮并沿用原 operationId，重复点击不产生新请求。真实持久 ReviewJob 的 phase/state/code 投影为准备执行、等待上下文、等待结果或核对回执，保留请求创建时间与关联会话入口。自动替换尚未启动时明确显示排队。完成、失败及豁免仍依正式结果，不以等待时间或界面提示推断完成，也不编造进度百分比。

替换版本不一致时，替换行显示验收版本、最近核实的运行版本和“核对本次替换”。核对使用当前阶段的原操作回执与实际运行版本。两者与批准的验收版本一致时，宿主更新同一操作的核验结果，后续验收可以继续。仍有差异时保留版本对照和发布负责人入口说明。新的提交反馈期间暂时收起该操作行的旧错误，其余操作照常显示。

合入已核验后的清理阶段在交付区显示为“清理工作树”。用户可先检查清理条件，再重试清理，或明确填写原因保留相应工作树。等待清理回执时收起该阶段的旧诊断。收到回执后，工作区列表从已登记的清理结果更新。子仓库以目标主仓库提交记录的 gitlink 核对祖先关系，嵌套子仓库使用其父仓库锁定的提交；目标版本或对象缺失时保留工作树。

任务详情的首屏优先加载任务状态、交付操作和工作区清理。管理任务详情顶部用文字显示整体阶段，并随任务组投影更新。评论、活动历史、修复澄清在展开后读取，来源决策在点开入口后读取。已折叠的任务定义不加载 Markdown 渲染器。发表评论沿用原来的命令回执和任务范围，回执后只刷新评论及已展开的活动事件。

直达事项时，应用在建立事件基线后把任务快照放进已认证的启动响应。已打开应用中的事项导航复用同一个 `taskSnapshot`。快照包含当前任务、交付操作、已绑定的会话、子任务进度和已登记的工作区摘要。每个补充区段保留自己的安全错误码。整板任务列表在返回看板时分页读取，Git 核对和写操作仍由用户单独触发。

HTTP 任务直达页从同一次启动响应核验客户端证书对应的身份，并读取未读通知数和游标。通知计数随事件写入、读标记和保留期清理更新，旧日志在用户运行时打开时补建计数。首屏可操作后连接事件流，订阅登记完成后按原游标补齐更新。助手明细、快捷方式及已读偏好在打开面板时读取。

手机直达任务详情时，服务端只返回当前看板上下文。侧栏进入可见状态后再获取完整看板目录，宽屏直达任务则随首屏返回该目录。

阶段复用现有可见页面十五秒补读及事件刷新，不新增 RPC 或定时器，不读取会话正文。`pnpm test:kanban-progress-browser` 使用真实服务、持久队列和 DOM，通过可控准备等待验证即时反馈、防重复提交、接纳及未知回执显示，并记录逻辑 API 与响应耗时。

### 单次交付操作取消

运行中的构建、原生验收及合并分析提供“取消本次操作”，提交时冻结 runId、操作身份与用户确认，不取消任务或删除工作区。`runItemOperation` 使用独立 `action: cancel`；旧宿主拒绝未知动作。取消与普通提交使用独立串行通道，公共生命周期包装也允许控制请求越过原提交等待，同时保留删除及关停准入。

取消意图独立持久化于原用户的 automation journal，重启继续核对同一请求。Native 路由同时核对原 Kernel 提交、冻结的续办 round 和对应 Cell 通道中的原生 turn；复用原 worktree 连接，不按 review scope 猜连接。取消期间冻结新派发及上下文续办，未知回执只查询原 requestId；只有明确未接纳的取消，才允许用户确认新取消尝试，并保留原拒绝记录。确认停止前显示 cancelling 并保持资源占用，实际停止后显示 cancelled；迟到完成回执不能覆盖已确认取消。服务切换控制器没有中断契约时明确不支持，不强杀或伪造回滚。

取消当前步骤会阻止其后续依赖步骤，界面联动显示取消中；只有正式停止回执后才显示已取消。已通过步骤保留。取消只结算 ReviewJob 的控制结果，原 Task 保留 review 状态和已有成果。自动交付等待取消停止确认后释放目标占用并停在本步骤，后续部署、验收、合并与清理不会自动启动。用户显式重新执行或跳过后才能继续。取消索引只保存未结算控制，完成记录留作审计。

`pnpm test:kanban-cancel-browser` 使用真实领域、SeqFile、宿主控制状态与 DOM，模拟执行器停止回执，验证点击→取消中→确认停止、保留待验收任务及重新开放跳过入口；不操作生产任务。

快照准备阶段收到 Cells 明确的 `EBUSY` 或 `PROCESS_READERS_BUSY` 且 `outcome: not-committed` 回执时，映射为 `OPERATION_WORKSPACE_BUSY`，界面明确“操作尚未启动”，保留具体原因及原请求身份供人工重试；此时不生成分析 Session 或持久运行记录。结果未知继续按未知处理，不能据忙碌错误重派。Cells 普通命令与项目命令在目录读取竞争时使用有界公平等待，原生会话/命令占用仍保持原准入隔离。

看板侧栏与标题栏“…”的设置入口通过宿主 `openSettings(boardId)` 端口复用同一个设置对话框，显式绑定当前看板，统一提供执行模式/暂停/继续和后端目录声明的各阶段 harness 选择。全部看板范围仅支持执行控制，harness 必须单看板配置。字段渲染复用独立 UI 的 `boardSettingsFields`；保存使用打开时的看板修订和稳定请求身份，冲突保留草稿，未知回执沿原请求重试。当前对话框自己提交的执行控制回执可推进同修订草稿的基线，不重写未知请求或其他并发修改。

合并分析由 `runItemOperation` 后端 API 冻结快照、准备通信通道并提交至原执行 Session，不依赖打开看板或会话 View。前通道已关闭而 `current` 明确返回 `CHANNEL_SCOPE_UNKNOWN` 时，不把它当作会话丢失；宿主重新打开本次作用域并沿已核验的原 Session/native binding 继续。创建端仍原子复验当前通道，拒绝并发接管、未知回执或未结算执行。两者统一放在“提交”步骤内：先“分析合并方案”，分析成功后才可“确认并执行 Git 合并”；分析本身不会执行合并。底层效果为 indeterminate 时投影 unknown，并提供原会话入口，不能仅凭 Round 尚未结束显示运行中或重派请求。

看板导航和设置对话框的布局、按钮、表单及响应式样式统一归 [kanban-ui 样式](../../libraries/kanban-ui/src/kanban.css)；`app-shell` 仅通过 `styles/kanban-theme.css` 将宿主主题变量映射到公开 `--kanban-*` 变量，不再持有看板业务 CSS。

Cells 内部 MCP 与 NestOS 外部 API 分开监听：默认内部 `127.0.0.1:8788`，外部端口可独立转发。支持 `projectChannelEndpoint: 1` 的节点由 SDK 省略调用方 URL；Cells 在创建/恢复会话时注入当前运行地址，旧通道中的历史地址不再决定连接目标。地址变化不修改冻结上下文、原 scope token 或操作回执，不能据此重发未知执行或把未确认分析标成成功。内部监听失败阻止启动；原生必需 MCP 初始化失败保留 `HARNESS_MCP_INIT_FAILED` 错误分类，不记录原始错误正文或令牌。

### 精简 Markdown 入口

决策、规划、执行、生命周期与构建/提交的消息入口使用简短 Markdown，引用需要的 session_context 章节，不重复发送任务正文、完整规则、scope/operation ID、版本摘要或生命周期 JSON。任务、版本和审批保留在冻结通道与宿主提交记录中。上下文续办仅列出需要读取的 session_response ID，不复制原请求全文。无通道的通用 Flow 保留其必要结构化输入。

默认角色 Markdown 保留本轮职责与结果格式；公共请求、报告、逐条 resolved 和 unknown 恢复规则合并为 session-protocol.md，由角色按需引用。所有默认模板的总大小是配置库大小，不表示一次 LLM 输入；每轮按需读取所需章节。新操作重新冻结配置，历史请求及结果未知的旧操作不改写、不重发。

渐进式披露分三层：简短入口 → 当前阶段 Markdown → 触发时才读取的协议/手册。task.md 在命令/编辑前引用 workspace-rules.md，在检查/交付前引用 delivery.md；决策与持久协调分别在操作前读取 decision-actions.md、coordination-actions.md。维护阶段先读 pre，发布结果前再读 post 和 operation-result.md。bootstrap 不要求预读完整 policy 或所有模板；阶段手册在需要时读取对应冻结数据。

决策/协调通道只冻结入口及其配置内 Markdown 引用闭包，支持项目覆盖并处理引用环；原生模型通过 session_context 选择单个章节，不会因冻结保存而收到整套模板。完整执行通道保留冻结资源目录供后续阶段查询，也不自动注入全文。历史请求和既有冻结配置不改写。

决策原生会话通过 create 得到身份后，首次加载客户端 journal 时先以 CAS 保存相同 sessionId 并登记 Cells 队列，再发送稳定 inputId 的初始指令。重开沿用既有身份；不同 sessionId 的恢复记录拒绝覆盖，绑定持久化失败不入队。日志区分 session-bind 阶段与后续队列准入，不记录初始正文。主从项目选择隐藏当前主项目，切换主项目后重新计算同 Cell 可选项并清除失效选择；跨 Cell 项显示禁选原因。

Kanban 默认入口在仅有一个看板时直接打开该看板的决策页；多个看板时保留目录供选择，看板目录及侧栏的普通打开动作进入决策页。显式任务看板、事项、工作日志和决策深链继续定位到各自资源，返回目录不自动跳回决策页。


决策进度通过同一看板摘要快照的关联任务及后代任务投影，运行时一次读取该看板既有 record-runs journal 补充跨看板执行、交付验收和未决回执。决策确认后以当前关联任务组为唯一执行进度权威；任务组全部正式结算后保留其完成事实，决策总体进展再合并既有交付与收尾回执；有待办、待确认或未知结果时分别显示进行中、需要处理或核对中，不回写任务状态，也不额外执行检查。管理任务和执行任务分别统计，避免将父任务汇总重复计入执行任务。任务组中的验收豁免汇总为“有豁免”，不得渲染为检查实际通过。查询不加载对话正文、不逐行请求任务详情、不创建 Session。无确切错误码时显示已有安全分类，未知结果不标失败或放开自动重派。

列表默认显示未归档决策，按最后活动从新到旧。编号升序仍可从名称列切换。开启「包含已归档」会把已归档决策加入列表。项目、状态和归档范围与排序共同绑定分页游标。游标同时核对顺序、业务状态和活动时间，变化后从首页重读，避免跨页丢行。最后活动来自记录更新、关联任务业务更新、运行状态变化、会话提案/问题/取消等持久事件；观察轮询和页面重绘不生成活动时间，不表示原生聊天的最后一条消息时间。决策列表可见时每十五秒补读现有 records 与 recordConversations，替换原 overview 轮询，不增加逐行 RPC；隐藏、脏表单和创建操作期间继续暂停。

界面将协调任务称为“管理任务”，子事项称为“执行任务”，持久协议身份不变。决策未完成时主要入口为原决策会话；确认后以既有关联的管理任务为主要入口，列表与详情复用相同导航，跨看板使用执行记录的 boardId/rootItemId。列表另设参与会话入口，推荐由看板模块的 `progress.participation` 统一投影：未确认进入决策会话，确认后优先选择需要处理问题的责任任务，再选择正在执行且已绑定会话的执行任务，无此候选或管理任务已结算时进入管理会话；多个候选按任务名称选择。原决策会话保留在决策详情的“来源与上下文”，列表不重复展示历史入口。点击后只读取选中任务已有的真实绑定，无绑定时展示具体原因，不创建替代会话。错误区靠近主要入口，提供受影响任务及对应会话；问题任务继续通过 openTaskCommunication 按 self/parent 归属进入原会话。详情中的相关会话按展开读取、并发去重，失败单独重读；原始来源显示可点击的会话链接，不展示消息 ID、修订摘要、角色或外部元数据。归档行不自动创建新的管理会话。

原生轮次失败与会话生命周期分离：失败回执保留具体轮次与已知安全错误分类，后续历史读取不得将已收到的 failed 改成 completed。额度、上下文及连接错误从结构化分类白名单映射，不持久化原生错误正文；未知原因保留 NATIVE_TURN_FAILED。执行诊断关联逻辑 Session、Task、Effect 和原生 Session/Turn，并保留阶段、耗时与操作 ID。额度恢复后通过新的操作尝试继续，既有失败回执不改写，也不按刷新自动重派。

决策表格“所属项目”列与详情复用当前授权 recordResources 目录中的名称；主项目优先，其余按既有顺序排列。列内仅显示名称，不重复“所属项目”“主项目”前缀，不展示主项目元数据引用为另一个项目。草稿按 primaryResource 排序，正式决策由宿主按主项目标记排序；名称解析不修改任何项目 ID 或历史关联。目录读取失败显示“项目名称暂时无法读取”；目录已读取但目标不在其中时显示“项目不存在或不可访问”，ID 仅保留在悬停提示中用于核对。查询复用目录快照，重命名/授权变更随事件失效或显式刷新重新解析，不逐行读取项目。


决策与任务组的完成职责：决策层负责形成目标和关联任务组，创建后由任务组负责规划、执行、验收及豁免。当前任务组的完成回执是执行完成的依据；多个当前任务组须全部完成，历史已归档尝试不阻挡新一轮。决策总体完成还需现有交付与收尾回执结算，读取失败保持核对中。旧运行记录仍停在 review 时，已完成任务组优先，扫描时将运行记录结算为 completed，保留实际 completion 豁免信息；不重新提交执行，也不补做曾被豁免的动作。

资源清理及其他后续操作与任务结算正交，但纳入决策总体进展。宿主通过 projectRecords 扩展一次批量读取既有自动交付检查点，为执行已完成的决策添加 followUps；异常不改写任务完成事实，决策按具体回执显示待处理或核对中，原 Session、查看任务和查看收尾入口继续保留。通用看板不解释构建、部署或 Git 业务字段，不因展示完成而删除工作树、豁免安全检查或覆盖未知结果。任务详情与决策详情均复用当前授权项目目录解析名称。KanbanWorkbench 的 ResourceCatalog 统一持有项目目录、并发请求去重、缓存、失效和错误状态，并提供绑定该目录的 presentation。卡片、详情、子任务、决策和活动增量刷新共用这一名称解析上下文，渲染调用方无需逐层传递目录；每次刷新批量读取一次，不按事项逐个查询。权限或网络失败保留具体错误，手动刷新可重新读取名称，已失效请求不能覆盖新目录。

任务收尾后的原生会话状态继续通过已授权项目的共享 RemoteSessionStatus 元数据观察读取，工作通道的历史记录只提供原关联与真实活动时间。已有新鲜快照直接复用，缺失或过期才补读；不读取会话历史、不恢复执行、不把核对时间写成最近活动。项目或原生身份不匹配保留具体错误。HTTP 重连后宿主使看板读取失效，重新读取状态并清除已恢复的分区错误，不重放跳过、发送或提交命令；监听随工作台释放。

### 管理任务的仓库集成与会话协作

执行任务交付自己的冻结源码；管理任务拥有集成操作。宿主按已授权的仓库根绑定聚合贡献，同一仓库的项目别名合为一个范围，不同仓库在同一个管理任务下分别展示操作。范围使用不透明的 `scopeId` 复用现有 itemOperations 执行、取消、恢复及结构化回执机制，不创建虚拟任务或另一套 Session 状态机。每个范围独立保存分析、源与目标版本、冲突选择、确认、部署及清理回执；跨仓库顺序来自真实执行任务依赖，不能由名称推断。

执行任务只保留返回管理任务的入口；正式结果由原会话自动报告、宿主自动交接，正常流程不提示提交或验收。接管后保留旧自动交付检查点与历史，将源码交付记录为 handoff，不伪造旧合并、发布或清理成功；有未结算的旧操作时继续显示其诊断与取消入口。管理范围按分析 → 冻结授权并合入 → 按策略构建/发布 → 验收 → 清理推进。自动模式下无冲突范围直接推进，真实冲突需要明确选择；手动策略及仅构建的人工节点保持原约定。读取页面只投影已有任务、会话及回执，不创建会话、不合并、不发布。原任务完成与后续集成状态分别展示，决策后续入口可定位管理任务中的未完成操作。

原生执行轮次结束但缺少正式交付回执时，执行任务显示 `WORKSPACE_RESULT_MISSING`。可在原会话继续未完成的实现和工作树检查，源码就绪后由执行会话发布正式交付回执；正式版本的发布与验收仍由管理任务负责。用户触发的续办以派发、原生会话和已结束轮次为幂等范围，重复点击同一轮次复用原请求，后续未结算轮次可以再次续办。已有结果、未解阻塞或仍在运行的轮次不再入队。

问题信息、手工操作与相关会话链接就近展示。用户可以手工处理，也可以与 LLM 一起处理；合并入口在长分析摘要之前提供原操作会话链接。两种方式复用同一稳定操作身份、冻结版本与授权确认。已有原始执行 Session 通过真实 Dispatch 绑定读取，合并阶段沿用分析会话。没有新增“聊天说合并成功”的 MCP 接口：现有通道与 operation-result 回执仍是正式通知入口，聊天文本不更改任务结果。

宿主核对全部源提交及原目标的祖先关系，并使用目标提交锁定的 gitlink 核对子模块，不以用户当前子模块 checkout 的 HEAD 代替目标版本。changes-only 交付保留原不提交策略；宿主核对源摘要未改变、目标中对应文件和删除效果。 含已登记子模块改动时，宿主从冻结工作树的临时索引生成独立提交对象和父仓库 gitlink，保留原工作树、真实索引及分支。发布前再次核对冻结树，确保新 gitlink 继承目标子模块提交；目标工作树中的子模块保持原检出。存在重叠修改、语义整合或无法逐文件证明的变化时，应在分析中列出对应路径与选项，取得用户明确选择后再合入；不将无法证明的部分批次标为成功。源、目标或执行尝试变化时须重新分析，旧批准不得扩张到新增贡献。

发布后独立验收消费管理范围的真实部署回执，不能复用执行任务集成前的浏览器或性能证据。清理是独立且可恢复的后续操作：全部必要步骤及验收通过后复用原有归档和资源安全核对，运行中、结果未知、用户未提交改动或未合入资源继续保留。取消或跳过验收不隐含批准发布、合并或清理；管理范围目前不继承执行任务上的旧豁免，避免一个仓库的决定影响另一个仓库。

合并入口使用“在会话中执行”，其中“会话”为真实链接，确认和执行控件位于长分析摘要之前。分析结果区分“有冲突待选择”“无待决冲突、尚未合入”“执行中、等待核验”和“已合入并核验”；无冲突不等于已同步或验收通过。会话可协作分析和执行已冻结批准的合并，缺少冻结授权时返回管理任务；自动模式由宿主依据当前无冲突分析生成稳定授权，冲突选择不能自动代填。复用现有操作 API 与结构化回执，不以 prompt 或模型声明替代冻结授权和真实回执，不新增专用 MCP。

确认请求准备、冻结和实际外部提交前均核对源与目标；发现变化时保留旧分析历史、使其合并资格失效，并区分源变化与目标分支/工作区变化。界面清除原确认和冲突选择，重新读取操作状态，要求重新分析和确认。尚未核实的执行结果继续观察，不因过期或刷新重新派发。

工作区收尾按真实工作区记录的 boardId/taskId 与当前任务父子关系限定范围。管理任务可查看自己及所属执行任务的资源；复制到日志中的引用不赋予资源归属，其他看板、决策或管理任务的资源在其所属界面展示，且不计入当前收尾总数。所属执行任务的操作使用实际 owner，不能将它误判成外部资源或将忽略记录写到管理任务名下。仅有明确关联、但尚不能核实归属的资源保留诊断；底层清理继续核对授权、关联、Git 状态、执行状态和稳定回执。

管理任务首屏收尾列表只读持久关联和归属，不联系 Cell 检查 Git；用户点击“检查清理条件”才执行实时核对。后台刷新重新读取关联，不重复触发 Git 扫描；实际清理仍核对最新版本与执行状态。已结束的后台 scan 业务错误单独保留诊断，不阻断扩展停止、service.quiesce 和 journal.drain 均完成后的安全退出；扩展尚未停止时仍不能宣称退出完成。

## 决策归档与批量操作

归档只改变决策可见性，保留业务状态、任务、执行回执、会话和 Git 资源；取消、删除、任务/会话归档和工作区清理各走原有独立操作。已确认的决策可以在执行失败并已结算后归档，包括关联任务全部完成或取消，以及执行在创建任务前明确结束的情形。执行中、排队、暂停、待处理、待验收、收尾未结算或结果未知时不得归档。界面和运行时共用 `recordArchiveBlocker`；提交时重读投影与运行记录，领域事务同时检查本看板关联任务及后代终态和记录修订。跨看板当前任务仍通过既有批量摘要链路核对，不能用源看板没有事项推断已结束。

默认 `records` 查询隐藏归档项；`record(boardId, recordId)` 保留按 ID 读取，MCP/客户端显式传 `includeArchived: true` 可包含归档项。界面的“已归档”范围只显示归档记录，不混入决策草稿。归档不会使记录从来源追溯中消失。

列表支持选择本页可归档决策，一次 `archiveRecords` 请求最多提交 50 项；每项带选择时的记录修订，后端逐项返回已归档、失败或结果未知。原 batch operationId 冻结完整选择；每项沿稳定派生身份和既有命令回执提交，未知结果只核对或重试同一请求。部分失败不撤销已成功归档，也不自动取消失败项；版本变化需重新选择，未知结果保留原请求核对。默认列表刷新隐藏成功项，结果就近显示具体名称和原因，不暴露内部 ID。


自动集成的任务、交付范围、操作事实与界面投影保持分层。新任务类型在命令边界校验，旧类型冲突在读取边界兼容；自动检查点以冻结步骤及游标派生完成与授权等待，避免重复持久状态。自动请求不携带伪造的用户确认，由执行入口核对宿主策略和冻结授权。管理范围后台发现并启动，版本失效后在原 Session 内自动重新分析；已开始或结果未知的合入只按原身份核对，正式未启动回执才允许开启新一轮。正常排队、等待依赖及版本漂移均不生成用户确认事项，详见 [任务执行设计](kanban-task-execution.md#状态与接口收敛)。


事项详情的编号和完整标题允许自然换行，手机端独占一行；修改时间、真实绑定的管理会话入口及关闭按钮单独成行，项目和来源决策入口保留在就近的概要区域。创建时间保留在时间提示与“更多 → 事项详情”中；运行、暂停等控制只在执行任务进度旁出现，手工阻塞、释放等操作的原因字段仅在对应操作展开后显示。子任务逐行显示可访问的状态图标、编号、名称、真实会话活动时间及会话入口，同一项目不重复标注，跨项目仍显示项目名称；缺失活动时间不使用事项更新时间代替。常规状态不重复显示说明，错误、阻塞、澄清与恢复操作保留具体诊断。评论直接展示并复用历史事件读取缓存，活动历史和其他会话记录按需读取。

交付操作按宿主返回的项目／仓库 scope 显示，项目名称和参与任务位于同一行，操作行缩进归属于该协调范围，不标作某个实现任务的子任务。常规交付阶段直接展示状态图标、执行图标按钮、操作名称及已绑定会话入口，不再折叠到“交付操作”或历史面板；状态、等待原因、执行模式及长说明通过悬停信息呈现。具体错误、原操作核对入口及必需的授权／冲突选择仍就近显示，原 scope、版本和确认要求不变。手工刷新采用图标按钮，名称和悬停提示统一为“重新读取交付状态”；有未提交选择时仍由草稿屏障阻止刷新，不静默丢弃选择。

手机端可轻点时间、状态图标或操作名称查看上下文浮层，桌面保留悬停；浮层在点空白、Escape、窗口变化及所属区域替换时关闭，不将执行按钮的首次点击改作提示。子任务时间提示包含创建时间与真实会话活动时间。停止操作显示所选步骤及其后续依赖范围，并提供“本次无需执行”的独立选择；后者要求原因和明确确认，沿用原豁免、停止核对及回执链路。

需求讨论与正式决策分别支持按当前事实指纹忽略“需关注”，阅读或打开会话不清除提醒；问题状态保留，事实变化后重新提醒。未关联正式决策的讨论入口仅在宿主重新确认项目／会话不存在且用户明确确认后清理；权限或传输失败不能作为不存在证据。清理持久保存入口墓碑、原绑定与历史，停止该入口的观察，不调用原生删除或重新派发；重试保持原操作身份。失效讨论显示原项目已移除及清理入口，不再误显示“未指定项目”。决策标题栏不重复显示生命周期状态，状态集中在总体进展，必要的确认状态保留在该列提示中。

总体进展在存在当前执行轮次的持久记录时显示紧凑历时（`30m`、`10h`、`1d2h`）。起点取该轮 `createdAt`，确认结束后取该轮终态 `updatedAt`；缺少执行记录时不使用决策创建时间或观察时间补计。历时包含排队和等待，前端在既有活动时钟中本地更新显示，不新增 RPC、不更改活动时间或业务进度；点击／悬停可查看完整起止时间和计时口径。

决策列表的“标题”“总体进展”和“所属项目”列支持点击列头切换升降序，默认按标题前的正式编号升序；编号按分段整数逐段比较（例如 KBD-2-2 < KBD-2-10 < KBD-10-1）。尚无正式编号的会话草稿在升降序时均固定置顶；同编号记录再按名称和稳定身份排序，不把内部会话 ID 当作正式编号。各列排序与已有创建时间、活动时间排序共用浏览器偏好。进展按状态阶段排序；项目按界面显示的名称自然排序，主项目及名称解析与渲染共用同一目录和规则，不按内部身份排序。切换排序保留项目筛选与需关注筛选，不读取会话正文。

决策总体进展对当前参与执行任务批量读取既有 Session 冷元数据，将新鲜且绑定一致的原生等待授权／输入投影为需处理，并保留业务任务和执行历时。已结算、取消、归档事项及历史／过期会话不能被此投影重新打开。需关注指纹包含原生请求的 epoch 与身份，轮询时间不参与，下一请求可重新提醒。列表不加载请求正文；点击“查看授权”才打开宿主会话待处理面板，复用聊天中的原生授权卡、原请求与持久响应端口。用户可在决策页或会话内处理同一请求，提交前核对最新请求内容与可响应状态；结果未知时保留原回执核对，不重新发送指令。关闭面板释放观察，不批准、不取消原任务；授权通过后由原生执行器继续原轮次。

管理任务详情从现有子任务活动快照显示待授权的执行任务，也通过“查看授权”打开原会话的同一面板。过期观测、已结算子任务及已经变化的绑定不生成授权入口，关闭面板只释放观察。

从参与会话进入原生会话时，侧栏优先选中已加载的同一会话条目；该会话尚未出现在最近会话等导航条目中时，仅选中已知所属项目，不将原生路由逐级解释成文件目录。文件与本地 Session 的既有目录展开规则不变，项目范围不因这个侧栏选中动作改变。

项目会话默认显示未归档会话。侧栏沿用单个「已归档」开关，选中显示归档会话，再按一次返回未归档列表。项目会话列表使用同一读模型。本地会话和项目已授权的原生会话按归档范围筛选后合并分页。归档列表保留原会话标题和链接，并显示归档图标。从归档列表进入同一项目的会话详情时，侧栏保留已选范围。直接打开会话详情链接时，侧栏默认显示未归档列表。「蜂群」页签提供蜂群的归档与运行状态筛选。

「会话」侧栏的状态下拉框默认选中「全部状态」。切换状态时，复用侧栏已经加载的会话摘要和状态观察，按「运行中」「等待批准」或「已完成」筛选当前归档范围。等待用户输入与等待批准有各自的含义；已完成需要已确认的成功执行记录。切换项目恢复「全部状态」，切换归档范围保留所选状态。「更多会话」继续打开项目完整列表。

远程挂载通知区分连接健康／授权观察与配置变更。健康状态通知仅更新可用性、只读／离线提示及创建操作，不使侧栏目录整树重读；连接、挂载或项目配置变化，以及没有分类的旧通知，仍走原结构刷新链路。初次读取授权触发的健康通知不会再次重载刚初始化的目录。

HTTP 侧栏中的远程会话状态按项目共享只读元数据快照，客户端从同一份项目状态投影 get／record；渲染每行不新增 RPC，也不读取原生历史。服务器观察更新、授权身份变化与能力快照版本更新会替换该快照，原有单会话读取入口保留兼容。


原生会话首屏不加载本地执行器最近使用记录。首次准备可见侧栏时，目录条目、祖先目录种子和项目导航由既有 readDirectory 聚合返回，在本次初始化中直接传递，不增加导航时效缓存；元数据按当前修订判断失效。一次打开内的项目身份检查与编辑器挂载复用同一个未完成读取，下一次打开重新校验。命令目录通知携带完整目录时直接投影，显式刷新和控制权变化仍重新核对。不同界面消费者共享远程健康通知的一次登记，各自注销，最后一个消费者离开才释放。

进一步收敛的目标是工作区用例层编排领域服务，前端以打开会话、观察变化、按需加载侧栏三类调用消费当前事实；这些目标尚不表示已有三次调用的端到端验收。项目授权、原生会话、文件导航分别保留领域边界，组合读取分别表达可选部分的失败，不能让其他 Cell 或侧栏失败阻断正文。授权确认、发送、取消和回执核对继续使用独立的命令与稳定操作身份，不能混入页面读取。优化不依赖增加缓存，也不把 HTTP 批处理当作减少逻辑调用。

### 执行历史的冷热拆分与读取索引

执行历史不再将整个看板的执行数组保存在一个值中。`automation.seq` 的 `record-runs:<sourceBoard>` 仅保留格式与条数引用；实际数据位于同一 VFS/SQLite 事务域的 `record-runs.seq`。旧数组在首次打开时原子迁移，完整冻结快照、执行身份、归档及幂等语义保持；迁移失败回滚原数据并保留具体分类日志。旧版二进制不理解新格式，回退旧版前需要用新版读取完整历史并离线恢复旧格式，不能只切换旧 release。

| 条目 | 内容与用途 |
|---|---|
| `run:[sourceBoard,runId]` | 单次执行的状态、阶段、时间、任务引用、顺序号、执行版本和低频内容引用 |
| `by-record:[sourceBoard,recordId,epoch,runId]` | 按事项/执行版本分组的元数据索引；历史摘要与单次状态更新不读取其他事项 |
| `active:[sourceBoard,runId]` | 仅包含未终结执行；恢复扫描跳过 completed/failed/cancelled 历史 |
| `current:[sourceBoard,recordId,epoch,includeArchived]` | 当前执行的覆盖摘要；列表按本页身份一次批量读取 |
| `detail:<sha256>` | 独立的冻结决策、自动化配置、设置及其他低频字段；内容不变时不重写 |

这些是通用 SQLite `records(path, field, value)` 表中的独立行，通过现有 `(path,field)` 主键定位和前缀查询。未新增业务专用 SQL 表或把全部字段改成物理 SQL 列；高频元数据仍是小型结构，过滤身份已进入索引键，查询不对完整历史 JSON 做过滤。对当前查询，主键索引已覆盖访问路径，不重复新增等价 SQL 索引。时间沿用整数毫秒，状态/阶段保留公开字符串，未引入未经收益验证的整数映射。

运行中的单次执行更新通过 `saveRun` 在一个事务中提交相关热行、未终结索引与当前摘要；冻结内容不变时不读写低频正文，不重写整段历史。健康观察不写入新的活动时间。显式详情、控制或兼容历史读取可按原契约重建完整对象；普通列表、执行摘要、归档校验与恢复扫描只取各自需要的内容。

一页决策的任务组进度与交互投影共用本次读取计划中的事实集：已授权的相同任务摘要不重复取，补读只请求缺少的 ID，跨版本数据拒绝混合。不同看板最多 8 路并发，每个看板保留分块顺序；没有跨请求业务结果缓存，自定义 Activity 服务保留自己的实现。日志只记录 operationId、阶段、结果、安全错误码、耗时、读取/写入次数及字节数，不记录冻结正文、参数或配置值。`readCount` 为逻辑存储/摘要调用数，SQLite sidecar 操作计数另行记录，不能混同 HTTP 请求数。

本地 SQLite 两种适配器的字段前缀读取使用 BINARY 范围上下界（同时用于分页总数与页内容），不再使用 `LIKE` 扫描整个路径分区。查询计划须包含 `path=? AND field>? AND field<?`；中文、emoji、大小写、通配字符、最大 Unicode 码点与 NUL 前缀均有回归。自定义 Activity 服务可以通过 `prepareRecordReads` 显式提供本次页面读取器，NestOS 宿主按自己的执行绑定命名空间接入，不绕过既有授权或会话来源。

### 循环决策的准入与恢复

在当前看板的任务页选择「周期任务」，可查看本板的周期任务和草稿。循环决策保留原所属看板、会话、决策与轮次身份。正式记录和草稿重合时显示为一条。点开正式决策可查看具体内容，并按轮次查看带计划日期的管理任务及下级执行任务。展开任务信息时按需读取正文及有分页的子任务，可复制名称、工作内容与验收条件。普通看板项的「…」菜单提供「创建决策」。「循环」项的「…」菜单与右侧「决策」栏均提供「新建循环决策」，选定所属看板后在循环页面打开创建表单，执行方式固定为循环执行。

普通看板的决策栏显示单次决策。「循环」汇总带循环配置的记录和草稿。修改已确认决策的执行方式后，原项按新配置出现在对应列表，保留所属看板、会话和轮次历史。远程工作台已有会话的「…」菜单可发起循环决策。来源项目固定为主项目，宿主只读核对原会话并为该次创建固定最近至多八条用户或助手消息的摘录，每条最多 1200 字符。新决策会话保留原会话链接，摘录用于理解讨论，调度仍以新决策会话的正式确认为准。

决策经原会话确认后，统一使用正式编号将该会话改名为 `KBD-2-10 [主项目] 决策标题`。单次、手动启动和周期决策共用确认入口。改名失败记录独立诊断，已确认决策继续按原执行方式处理。

新建决策时，模块目录提供软件开发模块便预选，用户可以取消或改选。创建决策会话时选择「单次执行」或「周期执行」，周期配置随会话创建请求固定并进入待确认决策。周期决策确认后由调度器按配置启动轮次。已确认决策可在循环页的「决策」标签或普通决策详情的「执行方式」中编辑周期、触发方式、时区及并发上限，也可暂停、恢复或切换执行模式。循环列表的行内按钮可暂停或恢复单条决策。暂停时，尚无持久运行检查点的旧预约会释放，已接纳轮次按原回执继续。切回单次执行会停止预约新轮次。恢复后的固定轮次沿原时刻和间隔调度。

循环配置的修订与时点预留通过同一看板事务串行化。预留冻结当时的决策快照和配置修订，按看板、决策、配置修订及计划时点生成稳定轮次 ID；并发已满时记录已处理时点，不积压后续启动。暂停或修改配置不删除已预留轮次。后台扫描先核对这些预留，再计算下一时点；启动或扫描延迟跨过多个时点时不补发。

预留转入执行日志后复用决策执行器。执行器在写入轮次运行检查点的同一事务核对预约是否跨过暂停版本，再创建管理任务。NestOS 在循环轮次自己的执行看板上启用自动化。已选择软件模块且配置过软件准备时，轮次可以复用规划和执行目标。软件循环使用 Git 工作树，普通循环在主项目中创建专用执行目录并保留会话回执。来源看板的整板开关与设置保留。轮次执行看板通过「循环」中的管理任务访问。准入失败时预约仍占用并发额度，决策页显示当前失败原因；复查确认尚无运行检查点后沿用原轮次身份重试。已写入检查点的轮次沿原执行记录恢复。已确认的终态须由 runtime 核验后才能释放预留。循环轮次按单行增量写入执行热行、活动索引和按创建时间与轮次身份排序的历史索引，不占用决策的有限 `itemIds`；详情读取当前轮次与首个历史窗口，操作回执通过该轮真实管理任务按需读取。旧单次执行的接口和关联保持兼容。

历史窗口使用 SeqFile 键游标；支持键分页的 SQLite 后端使用前缀范围和 `LIMIT`，仅读取窗口热行，旧后端回退到前缀遍历，内存后端可能扫描该文件的键，显示条数不等于底层扫描数。历史索引首次升级会扫描已有执行热行，之后按单轮更新。日志仅保留轮次身份、阶段和安全错误码。正式部署后的页面性能和真实交付回执仍需在目标环境核验。

### 未转正式决策的草稿删除

决策列表中的会话草稿可以单选或通过本页全选选择，使用“删除所选草稿”一次确认；正式决策继续使用已有归档入口。确认说明原始 Session 与历史保留，不会取消仍在运行的会话。`KanbanClient.removeRecordConversations` 一次批量 RPC 接纳最多 100 条，每条携带独立、稳定的 operationId、conversationId 和所见 fingerprint，返回逐条 removed/failed/unknown；失败或结果未知保留选择，用户重试沿用原请求身份，不自动重发执行。

后台通过已有 `controlRecordConversation(remove-draft)` 核验看板协调者、条目归属、fingerprint、原生接纳是否已确定及正式决策关联。宿主复查发布 journal、协调关联和实际提案记录，避免发布 ACK 丢失导致误删。会话引用墓碑与回执原子提交，移除后停止看板观察，扫描和重启不能重新创建草稿；不调用 Session 删除或中断，也不取消正式任务。失效项目引用仍可以使用原有、须有缺失证据的 cleanup-reference 流程。

### 未开始决策的删除、归档与手机栏目

没有关联工作项、没有持久执行意图的决策，草稿和已确认状态均允许直接删除或归档。删除通过原授权、修订校验、幂等命令及墓碑链提交，保持原确认状态和历史，不为了删除创建取消任务或会话；独立看板未安装执行插件时也可用。归档只改变可见性，已归档草稿不能被旧确认/关联入口继续修改。已经创建执行意图（包括尚无工作项的 unknown/preparing）、未结算任务及待收尾资源仍按原取消、核对和清理链处理，不能因 UI 上没有运行卡片而判定为从未执行。

手机宽度不超过 768px 时隐藏当前查询结果中没有卡片的栏目；桌面保留空栏目，已有筛选和全局创建入口继续可用。不增加说明行或技术提示。

2026-11-16 正式版本 `20261115T230624-d97aabc7` 验证：草稿直接删除、已确认且未开始的决策归档后删除、使用原操作及旧修订重试均成功，执行数量始终为 0；临时记录通过正式 API 墓碑清理。`kanban-secondary-project-display` 保留历史执行关联，已归档并保留原会话历史。390px 下 7 个空栏目全部隐藏，1280px 下仍保留；搜索条件在验证后恢复。真实看板打开复测为 331 毫秒、6 次逻辑 API、5 次 HTTP（均为应用 POST）；批量 RPC 分别计数。这是认证起始页已热后的页面切换，不包含完整冷启动。领域 364、UI 220、定向重试 16、性能 core 60 / transport 32 / UI 67、类型及样式检查通过，临时进程作用域已关闭。见[验收记录](fixtures/kanban-unstarted-mobile-20261116.json)。

软件报告打包遇到不支持的类型时保留具体相对路径与类型，并继续拒绝跟随符号链接。宿主交付失败由软件插件维护稳定代次与问题关联；源码与报告移交均核验成功后，才正式关闭对应宿主问题和解除阻塞。历史失败继续保留；后续再次失败分配新的问题身份，不复活已经解决的问题。

2026-11-16 的 HTML 预览阻塞恢复沿用原任务、原生会话和 operationId，经过结构化错误解决、来源交付、合并、构建、受管替换、验收与清理完整闭环。恢复过程同时发现并修复了回放窗口导致的活动 turn 丢失、RPC 关闭竞态、构建依赖目录软链接越界及清理插件路由提示歧义；部署、真实 HTTPS 页面调用数和清理回执见[历史验收记录](./fixtures/kanban-html-recovery-20261116.json)。其中的服务 ID 为原操作记录值。插件路由缺少 `pluginId` 明确报告 `CHANNEL_PLUGIN_ID_REQUIRED`，与授权上下文内无此插件的 `CHANNEL_PLUGIN_UNAVAILABLE` 区分；清理提示只提供当前阶段所需的 `delivery` / `cleanup.complete` 调用格式，不扩充常驻 MCP 工具清单。

### 延后验证

看板菜单和执行阻塞详情提供「延后验证」。保存条目时可关联原任务，并记录验证步骤和目标版本。待验证及失败项可由用户显式汇总到本地会话。会话内容仅作为验证材料。用户在看板提交实际版本与证据后记录通过或失败，操作带稳定 ID、看板 revision 和操作者。通过项保留供追溯，失败项继续待办。队列独立于交付结果、发布回执和任务验收，不会自动修改这些状态。
### 临时会话归档

Kanban 发起独立临时会话时，用派发或操作 ID 记录所有权。在会话树已结算、正式回执已写入后，通过宿主用稳定操作 ID 归档已核实的原生会话。归档未确认时沿原操作继续核对，历史与任务入口仍可用。分析、构建等阶段如果复用原执行会话，该会话保留到交付验收后；决策讨论和协调会话属于持续协作入口。

## 并行推进与收尾

此前同一轮扫描依次等待每个事项，已启动的规划也会重复解析目标目录。长时间等待澄清会占据调度机会，多个观察者又可能用同一份回执分别移动交付步骤。现将准入、外部执行、回执核对和状态提交分开。每个业务动作沿用自身授权、冻结请求与正式回执。

| 环节 | 自动推进条件 | 等待或停止条件 |
| --- | --- | --- |
| 决策与依赖 | 只查询指定决策。旧服务逐页回退，保留归档前置决策，校验分页修订 | 缺少前置证据、查询版本变化或未确认的决策 |
| 规划和调研 | 按优先级准入，规划器将独立调研和验证拆成可并行的子项，明确依赖和期望产物 | 编辑租约、暂停、前置未完成、并发配额或必须由人决定的问题 |
| 子项执行 | 依赖解锁后，按冻结执行者和派发身份并行准备、提交与观察。只采纳归属、摘要和字节数一致的产物 | 当前派发身份变更、未知结果、权限变化或控制请求未结算 |
| 异常恢复 | [Harness 在原会话继续](kanban-task-execution.md#harness-自动续跑)，父任务只接收当前尝试尚未解决的问题。有新问题才重新触发协调 | 需要澄清、缺少正式回执或恢复用尽时保留原问题和操作入口 |
| 任务组收尾 | 所有子项已验收，交付条件已核实，提交前复核父项版本。独立组分别收尾 | 任一子项未完成或该组验收未通过，其他组可继续 |
| 仓库与清理 | 按交付计划执行。不同操作目标可独立推进，共用目标通过持久占用记录排序 | 仅当前阶段要求确认时展示确认入口。未知结果继续核对原操作，保留未清理资源 |

### 调度与重复通知

- 同一监视器一次只运行一轮扫描。扫描中收到变更会合并到下一轮，连续最多 16 轮，之后由后续变更或周期扫描接续。关停后停止新准入。
- 每轮同时处理最多 2 个看板。每个看板的规划并发不超过在制上限、单执行者上限和 8 中的最小值。澄清和阻塞中的规划保留原身份，不占用新规划名额。执行桥最多同时处理 8 个工作单元，实际派发仍由看板事务核对在制上限。每个看板最多同时检查 4 个收尾组或 4 个交付事项。
- 独立读取和外部观察可并行。同一看板同一批次按顺序读取最新修订并提交写入。一个慢操作或失败不阻止其他已具备条件的任务提交。版本冲突保留已验证的结果，下次扫描重新核对。
- 交付检查点核对执行身份、当前步骤、重新分析版本、操作身份及授权状态。同一成功回执只能向前推进一步。旧失败不能覆盖下一阶段。等待确认的提醒按确认身份去重，提醒失败后可重试。用户已确认、正式操作尚未结束时显示当前进度。
- 决策页批量读取分组收尾结果。读失败只标记对应分组为未核实。忽略一条提示只影响这个阶段，新确认仍会出现。打开页面、刷新或关闭提醒都不会启动交付。

## 分步确认交付

决策选择“合入和部署前分别确认”时，使用 `none + gated-release`。已确认且允许自动执行的决策按仓库汇总贡献任务，保留各任务要求确认的步骤。默认模式仍为合入、构建并清理，不增加部署权限。已有的仅构建模式继续保留构建后的手动边界。

| 仓库步骤 | 推进条件 |
| --- | --- |
| 合并分析 | 自动生成基于来源和目标版本的方案 |
| 合入 | 用户核对方案和冲突选择后确认。版本变化时重新分析并再次确认 |
| 构建 | 合入成功后自动构建集成提交 |
| 部署 | 用户单独确认，构建时不能预先勾选自动部署 |
| 验收和清理 | 核对真实部署回执和运行版本后自动推进，清理完成后释放依赖 |

后台按执行身份、步骤及重新分析版本去重提醒。确认只准入对应操作。运行中或结果未知时保留原身份核对，不能重复提交。多个仓库分别确认，单个仓库的回执不能替代其他仓库的回执。界面仅展示后台返回的当前操作，打开页面不会触发执行。
