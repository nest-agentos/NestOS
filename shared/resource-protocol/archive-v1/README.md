# Cells 与 NestOS 的资源契约草案（已归档）

现行[设计与上线条件](../../../doc/design/cells-resource-mcp.md)使用透明代理。以下早期草案包括两份 JSON Schema 2020-12。它们只描述接口，尚未注册到宿主或节点。版本 1 只覆盖 NestOS 工具投影，不改变 Cells 现有五个会话工具。

- [转发信封](cells-mcp-forward.schema.json)校验消息形状。验证节点身份和绑定后，仍须按当前可见工具的封闭输入 Schema 逐字段验证，并执行资源授权。工具参数中的内容也可能敏感，结构校验成功不等于可以直接持久化或外发。
- [远程策略](remote-exposure-policy.schema.json)校验宿主配置。工具和规范挂载分别求交，缺失即拒绝。不同客户端需要不同权限时分别配置规则，同一客户端重复匹配不得扩大权限。
- [测试向量](contract-cases.json)的每行给出 Schema 名、预期有效性和输入。这里的 `valid` 仅指结构有效。双端实现须执行同一批向量，并另测目录、绑定、授权和回执。

可从仓库根目录使用工作区已安装的 Ajv 进行独立校验。此命令只加载验证器和 JSON 文件，不启动服务。

```sh
node - <<'JS'
const assert = require('node:assert/strict');
const Ajv = require('./ui/app-shell/node_modules/ajv/dist/2020').default;
const base = './shared/resource-protocol/archive-v1/';
const validators = new Map(['remote-exposure-policy', 'cells-mcp-forward'].map(name =>
  [name, new Ajv({strict:true}).compile(require(base + name + '.schema.json'))]));
const cases = require(base + 'contract-cases.json');
for (const {schema,description,valid,data} of cases)
  assert.equal(validators.get(schema)(data), valid, description);
console.log(cases.length, 'cases passed');
JS
```
