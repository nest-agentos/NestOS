# @nestos/kernel-adapters

- 将模型、工具、Skill、TTY 接入 durable-kernel。只依赖下层，禁止引入 Session、Flow、Tasks、app-core 或 UI。装配只接线，策略由宿主注入。
- Effect 从获取能力到执行或恢复结束都登记在途状态。取得能力后复查取消，确认停止前等在途工作结束。
- 分开 Invocation、绑定、原生 thread 与操作身份。宿主装配须持久化并核对上下文快照和规范消息摘要。原生续接仅传增量与附件，冻结后不能追加未计入摘要的内容。
- 工具目录只公开元数据，执行能力限会话作用域。Skill 加载后持久化身份，写入失败回滚新增加载并保留原始错误。
- MCP 自动连接不阻塞 LLM 就绪。按连接缓存工具目录，按请求读取资源与提示词。模型请求仅记录分类计数。参阅[模型管理](./doc/llm-management/README.md)。
- Task 存储用公开 taskStoragePath。内容发布和 GC 共享内核事务，仅回收终态、清理已确认且无引用的数据。

按主题查阅[实现说明](../../doc/packages/kernel-adapters-notes.md)。
