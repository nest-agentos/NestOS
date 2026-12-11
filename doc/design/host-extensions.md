# NestOS 宿主扩展

宿主扩展适合需要长期提供管理接口、设置页或专用 HTTPS 入口的可信宿主代码。[工具包](function-extensions.md)继续用于 Session 和 Flow 工具。宿主提供版本化包格式、管理员入口、资源生命周期和 SeqFile 审计。插件在 NestOS httpd 启动时恢复，设置页面按需打开。

## 接口

| 扩展包字段 | 内容 |
| --- | --- |
| `format`、`id`、`version` | 当前格式为 1，稳定扩展 ID 和版本，整个包使用 SHA-256 校验 |
| `entry` | 自包含 CommonJS，导出 `activate(context)`，返回 `invoke(request)` 与 `dispose()` |
| `pages` | 命名的原生页面脚本和样式，经隔离 iframe 与父窗口交换管理请求 |
| `capabilities` | 可申请账号列表、SeqFile 读写和专用 HTTPS 入口 |
| `artifacts` | 包内命名制品，保存在安装目录，供部署核对 |

`context` 提供私有状态目录和已授权的 `users()`、`audit.append(id,event,time?)`、`audit.recent(filter)`、`listenHttps(options,address,handler)`。NestOS 通过管理员证书和请求来源校验后直接调用 `invoke`。SeqFile 按扩展分配，追加按 UUID 去重，投影按 IP、项目、时间和结果读取。接口只接收结构化元数据。

宿主适配器与 httpd 共享权限和故障域。只导入由运维核对完整包指纹的可信应用，能力声明约束 NestOS 接口。浏览器页面通过带内容哈希的 CSP 和 sandbox iframe 加载，父窗口仅代理当前扩展的管理请求。需要 OS 权限隔离的工作由独立工作负载承担。

## 导入与移除

1. 运维核对包的 SHA-256，在 httpd 私有 `authDir/host-extensions/approved/<id>.json` 写入权限为 0600 的 `{"sha256":"…","managed":true}`。纯宿主扩展可省略 `managed`。按包说明准备 `prepared/<id>`，目录权限为 0700。
2. 有 OS 资源的扩展由 root 注册清理程序 `/etc/nestos/host-extensions/<id>/cleanup`，实现 `check`、`purge`、`verify`。安装 [通用资源控制器](../../tools/host-extensions/nestos-extension-resources) 至 `/usr/local/libexec/nestos-extension-resources`，创建 root 所有的 `/var/lib/nestos/host-extension-removals`。用 sudoers 为 httpd 服务账号授予该控制器的 `check <id>` 和 `purge <id>`，可按扩展逐项授权，也可由该账号管理全部 root 登记的清理计划。清理程序只处理扩展专属资源及明确登记的目标。
3. 管理员进入「设置 → 扩展」导入已审批包。导入保存停用状态，核对包和托管资源登记。明确点击「启用」后，宿主校验依赖并加载适配器。重新导入相同包保持已有启停状态。停用关闭适配器请求入口，保留配置、凭据、审计及资源。
4. 移除先撤销入口并排空在途工作，再执行 OS 清理与核对。随后删除已安装制品、私有状态、审计和审批。清理中断时显示移除中，重新发起移除继续核对。宿主保留最小操作回执。
