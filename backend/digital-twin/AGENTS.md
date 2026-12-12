# @nestos/digital-twin

## 领域边界

- 数字分身服务维护来源、扫描计划、Kernel 提取、审核、检索与发送前复验、用量和遗忘。只通过公开的 Session、Flow、Kernel、VFS 和应用契约接入，不依赖 app-core、宿主或 UI。普通 Memory 工具不读写分身资源。
- `src/index.ts` 是公共入口。宿主提供项目、授权空间和模型绑定。app-core 保留文件视图、邮件发布、日志脱敏和运行时装配。按真实执行绑定路由到授权空间，不把工作台选择用作全局授权。界面生命周期不控制后台扫描。
- `SeqTwinStore` 以固定索引页和版本链原子保存、清理记录，不访问数据库内部。保留旧指定来源计划与布局迁移。详情见[数字分身设计](../../doc/design/digital-twin.md)。

## 来源与知识

- `scan-rules` 和 `source-index` 维护自动来源。默认仅自动加入邮件，`workspace-catalog` 补充工作区文件。项目及会话发现使用已有公开接口。到期检查核对正文 hash，枚举失败不推断删除。跨应用的会话排除规则由调用方提供。
- `selection` 和 `identity` 封装来源类型与用户身份。按来源身份和最具体范围匹配显式规则。移除来源清理派生知识并保留禁用定位记录，支持显式重新加入。
- 扫描关注点随 run/scope 冻结并参与检查点身份，兼容无关注点的旧检查点。规则停用或删除后只保留知识快照，全局排除仍使其失效。`graph.ts` 从可用记忆派生图，人物合并使用 entity 映射和版本检查点，禁止自动合并同名人物。

## 扫描与执行

- 直接提取使用独立 Kernel Session，禁止申请普通会话的工作区和进程。保留前缀只用于限定能力。执行必须匹配已保存的 job 与 Session 身份，发送前仍检查运行、来源、模型和额度。发布调用的执行 Session 单独核对授权。
- 周期扫描在模型绑定刷新后记录参与发现的规则修订。发现后新增或变更的规则保留到期状态，下一轮重新发现。跳过或入队都核验本轮修订。
- SeqFile CAS 保存队列、检查点和宿主 fence，默认串行，每 15 秒检查间隔或变化触发。`triggerScanPlan` 在入队事务中保存 eventId 回执。重复事件返回原运行，运行中新事件并入后续队列，事件触发不参与定时调度。
- `scanner-executor` 复用已发布 Agent 或 Flow 的独立调用和 Kernel 回执。`scanner-input` 保存空间内文本快照，工作区文件仍经过来源授权。`scanner-authority` 绑定子 Session，发送前复验每次尝试的额度。文本扫描不接入 harness、媒体、动态委派及嵌套独立调用。
- 独立采集 Flow 只允许静态 Tool/Transform/Return，禁止模型、嵌套调用和来源变化触发。也可直绑固定版本 Tool，复用 kernel-adapters.tool 与 tool.call。获取 Tool 能力前后都复验空间、规则和目录签名。先保存工作区来源再重新发现。纯采集不要求模型或来源范围，不参与知识匹配。
- 月度额度使用 UTC 自然月，独立于累计预算。metering、job 和累计预留同事务提交。结算回原预留月，未知用量保留 pending，旧账不回填、不重置。maxOutputTokens 随规则、运行和 job 冻结并在发送前强制执行。估算 token 不表示供应商费用。

验证使用 `pnpm --filter @nestos/digital-twin test`、`pnpm --filter @nestos/digital-twin typecheck`。运行时与邮件接入测试在 app-core。
