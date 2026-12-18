# @nestos/http-app

- HTTP 薄入口。服务端委托 node-host，浏览器经 app-transport 使用公开应用端口，禁止引入服务端实现或读取宿主目录。
- 先认证身份，再按 userId 隔离缓存和恢复副本。后续请求绑定账号，证书重分配后不得跨用户恢复。保护私钥与 .nestos 私有数据。
- 首屏按目标页面启动，复用 bootstrap 结果及观察源。查询与订阅分别有界合并，写命令保留独立回执。SSE 恢复沿用连续应用的游标。
- 联调、构建与版本检查见 [HTTP 应用](../../doc/http-app.md)。修改首屏或恢复链路按根规则验收。

按主题查阅[实现说明](../../doc/packages/http-app-notes.md)。
