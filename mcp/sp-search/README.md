# SP Search

Sharp Search 运行在 Firecracker 的 `sp-search` 服务中。宿主将 guest 的 8080 端口映射到 `127.0.0.1:18881`。NestOS 的工具箱 MCP 连接地址为 `http://127.0.0.1:18881/mcp`。

将这里的 `service.toml`、`launch.py` 与上游 `src/server.py`、`src/fetch.py`、`searxng/settings.yml` 复制到管理员维护的服务源目录，用 `firecracker-server service install` 和 `service setup sp-search sp-search` 准备 guest。按上游 Dockerfile 对应的版本准备 SearXNG 和 Deno 辅助程序。将 SearXNG 源码解包到服务目录的 `searxng/`，在 `searxng/.venv` 安装上游 `requirements.txt` 和 Granian，将编译好的 `challenge` 放在 `fetch.py` 同目录。运行时使用 guest 的 Python。需要宿主代理时，在已授权的环境中将 `proxy = "clash"` 加到服务清单。通过 `firecracker-server service up sp-search sp-search --enable` 启动并启用开机恢复。

## 定时采集

在「工具箱 → 定时任务」页签管理采集计划和运行记录。可选择定时、手动或应用事件触发，目的地选邮箱。Reddit 采集支持最新帖、热帖、未登录的首页列表、关键词或指定帖子。列表来源填板块名时，`latest` 读取 `/new/`，`hot` 读取 `/hot/`；显式列表 URL 使用其排序。示例每小时取一次最新帖，每 1440 分钟取一次热帖，每批条数为两板块合计。网页采集支持按站点搜索或按指定文章 URL 抓取，例如 Medium。

也可以编辑 [schedules.yaml](schedules.yaml) 并通过 NestOS 网站 API 应用。下面的最后一个参数是保存站点 CA 和已登记客户端证书的目录。

```sh
apps/cli/node_modules/.bin/tsx mcp/sp-search/apply-schedules.mts \
  mcp/sp-search/schedules.yaml https://127.0.0.1:2000 /path/to/client-certificates
```

同名同工具的计划按当前修订更新。Reddit 使用帖子完整链接抓取，以帖子 ID 在 `邮箱/reddit` 去重。邮件包含正文和从正文提取的摘要。登录或爬虫拦截页记为采集失败。普通网页按最终 URL 在 `邮箱/web/<站点>` 去重。持久结果走邮件模块的既有索引和阅读器。
