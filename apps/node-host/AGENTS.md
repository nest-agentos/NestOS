# @nestos/node-host

- CLI 与 httpd 共用 Node 宿主，业务策略留在 app-core，禁止依赖 UI。显式声明存储所有权，按视图、Runtime、宿主资源顺序释放。
- HTTP 在应用就绪后监听。按证书和账号隔离 Runtime、视图与 SSE 恢复。退出先结束 SSE 并排空连接。凭据不得进入应用服务图、VFS、静态目录或日志。
- MCP 工具和资源由授权投影，URI 与工具调用共用校验和审计。本机 Bash 与 tmux 仅向认证 admin 开放。
- 外部工具与服务仅从可信配置加载。安装按包串行，版本、指纹与回执一致。业务调用和核对在宿主管理的子进程组运行，授权、调度与存储留在宿主。

按主题查阅[实现说明](../../doc/packages/node-host-notes.md)。
