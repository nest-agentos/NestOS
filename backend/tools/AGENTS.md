# @nestos/tools

- 工具按目录组织，用 buildTool 和 lazySchema。公共契约从 @nestos/tools/contracts 引入，模型定义使用 function.name、description 和 parameters。
- 文件读写使用授权 context.vfs，命令通过 INativeShell。Grep/Glob 优先用 walkFiles，达到结果上限即关闭迭代器。资产身份由宿主注入。
- 调用前检查启用、Schema、validateInput 和权限，改参后重验。显式参数优先于冻结的 inputDefaults。
- 仅可修正的前提错误使用 ToolInputError。结构化结果完整校验，超限明确失败。执行后异常不得触发自动重放。
- reconcile 沿用操作 ID、参数、版本与输出限额，复查授权和取消。不能核对的写操作保留不确定状态。

按主题查阅[实现说明](../../doc/packages/tools-notes.md)。
