# SP Search

生产 MCP 入口由 [SP Search Rust 服务](../sp-searchc/README.md) 提供，原地址 `http://127.0.0.1:18881/mcp` 供工具箱和定时采集继续使用。以下保留 Python 独立部署方式，用于准备 Reddit 和 SearXNG 后端或回退。两套服务的机器人校验共用服务目录内编译好的 `challenge` 制品和同一套调用约定。

Python 独立部署支持 Firecracker 的按需服务。工具箱 MCP 和定时采集共用 `http://127.0.0.1:18881/mcp`，首次请求由宿主入口启动 `sp-search`。VM 就绪后内部经 `127.0.0.1:18882` 转发到 guest 的 8080。guest 就绪超时设为 25 秒，给现有采集客户端的 35 秒 HTTP 超时留出转发时间。空闲 60 秒后 Firecracker 关闭实例，保留根盘和已安装依赖。

将这里的 `service.toml`、`launch.py`、`markdown_tables.py`、`reddit_dns.py` 与上游 `src/server.py`、`src/fetch.py`、`searxng/settings.yml` 复制到管理员维护的服务源目录，用 `firecracker-server service install` 和 `service setup sp-search sp-search` 准备持久根盘。按上游 Dockerfile 对应的版本准备 SearXNG 和 Deno 辅助程序。将 SearXNG 源码解包到服务目录的 `searxng/`，在 `searxng/.venv` 安装上游 `requirements.txt` 和 Granian，将编译好的 `challenge` 放在 `fetch.py` 同目录。运行时使用 guest 的 Python。规则整齐的 HTML 数据表格在 MCP 分页前转换为带表头分隔行的 GFM 表格。需要宿主代理时，将已授权的 `proxy = "clash"` 放在服务清单顶层。

使用 Python 抓取后端且 VM 的 DNS 无法可靠解析 Reddit 时，可在服务清单的 `[environment]` 设置 `SP_SEARCH_REDDIT_DOH_URL`。抓取进程向该 DoH 接口解析 Reddit 的固定域名，按 DNS TTL 缓存经校验的公开 IPv4。已配置 `HTTPS_PROXY` 时走显式代理，其余情况使用 VM 自身的路由。其他站点沿用原有 DNS 解析。服务日志记录解析阶段和错误码。

准备完根盘后执行 `firecracker-server service stop sp-search`，再执行 `firecracker-server service up sp-search sp-search --enable`。开机启动的是宿主 HTTP 入口。迁移已有部署时，在宿主安装支持该模式的 Firecracker 管理程序，将 `[on_demand]`、内部转发端口和启动时间配置合入现有服务清单，然后执行 `./tools/fc-server/vmm.sh update sp-search` 复用原根盘。将 NestOS 中这条 MCP 配置的「自动连接」关闭，避免 NestOS 启动时发现工具而提前唤醒 VM。用户主动测试连接和定时采集仍可唤醒服务。

## MCP 工具

- `fetch` 接收一个 HTTP 或 HTTPS URL，把页面内容转成 Markdown。适用于 Reddit 帖子和其他公开网页。长页面按回执给出的 `offset` 续抓。Reddit 折叠回复和网页动态加载内容取决于页面实际返回的内容。
- `search` 按关键词返回标题、URL 和摘要。拿到 URL 后可以调用 `fetch` 读取页面。写入项目中的 Markdown 文件由会话内获授权的文件工具完成。

## 定时采集

邮箱侧栏的「⋯ → 下载邮件」可按 HTTPS 链接一次归档一篇帖子或文章。Reddit 帖子的发件人使用板块名，归档到 `邮箱/reddit/<帖子 ID>.email`。其他网页按最终 URL 去重，从域名派生发件人及 `邮箱/web/<站点>/` 目录。邮件文件包含 Markdown 正文和邮件头。再次提交同一链接时立即抓取，原邮件仍在时原位更新并保留主题和日期。使用支持此功能的宿主和采集包 `0.1.14` 起，手动下载也可重新保存已删除的邮件，写入成功后解除该邮件的排除记录。抓取失败时保留原内容或排除记录。定时采集继续跳过已排除的邮件。

在「工具箱 → 定时任务」页签管理采集计划和运行记录。可选择定时、手动或应用事件触发，目的地选邮箱。Reddit 采集支持最新帖、热帖、未登录的首页列表、关键词或指定帖子。列表来源填板块名时，`latest` 读取 `/new/`，`hot` 读取 `/hot/`；显式列表 URL 使用其排序。示例每小时取一次最新帖，每 1440 分钟取一次热帖，每批条数为两板块合计。网页采集支持按站点搜索或按指定文章 URL 抓取，例如 Medium。

也可以编辑 [schedules.yaml](schedules.yaml) 并通过 NestOS 网站 API 应用。下面的最后一个参数是保存站点 CA 和已登记客户端证书的目录。

```sh
apps/cli/node_modules/.bin/tsx mcp/sp-search/apply-schedules.mts \
  mcp/sp-search/schedules.yaml https://127.0.0.1:2000 /path/to/client-certificates
```

同名同工具的计划按当前修订更新。Reddit 使用帖子完整链接抓取，以帖子 ID 在 `邮箱/reddit` 去重。采集请求按 Top 排序的原帖页面（`?sort=top`），将帖子正文和页面已展开的热门回帖整理为 Markdown 邮件。原帖正文中的 TL;DR 随正文保存。页面中间的站点导航只截断正文，评论区单独识别。评论区为空或无法提取时，邮件会明确标记，运行结果分开计数。缺少回帖的旧格式邮件在同一帖子再次进入采集批次时原位更新，保留邮件主题与日期。登录或爬虫拦截页记为采集失败。普通网页按最终 URL 在 `邮箱/web/<站点>` 去重。持久结果走邮件模块的既有索引和阅读器。

指定 Reddit Data API 连接的计划使用采集包 `0.1.10` 或更新版本。先在「工具箱 → 网页和 Reddit 采集 → 设置 → 我的数据连接」创建 Reddit Data API 连接，填写获批应用的 Client ID、Client Secret 和联系用户名。把计划的 `connection` 改为该连接 ID，再将 `enabled` 改为 `true`。已有安装从工具箱显式切换到新版，凭据仅保存在个人工具连接中。

筛选计划以同一轮开始时间计算发帖年龄。配置连接时使用 Reddit Data API；未配置连接且运行 `0.1.11` 或更新版本时，通过 Rust 的 `reddit_filter` 读取公开 `/new/` 页中的精确发帖时间和回复总数。r/singularity 示例采用 `120 ≤ 年龄（分钟） < 240` 和 `评论数 ≥ 21`。r/LocalLLaMA 采用 `300 ≤ 年龄（分钟） < 420` 和 `评论数 ≥ 8`，普通的最新帖和热帖计划不包含该板块。公开页面每个板块最多扫描 8 页，按页面提供的续页读取。授权 Data API 每个板块最多扫描 10 页。运行回执报告扫描条数、匹配数、窗口是否扫完、是否达到归档上限。已归档和已抑制的帖子在应用条数上限前排除，先保存更接近年龄上限的帖子。新归档记录真实发帖时间，筛选完成后通过 MCP `fetch` 抓正文。

Reddit 邮件卡片的「下次采集时更新」将当前邮件加入持久队列。相同目标目录的普通 Reddit 采集会在处理列表前按原帖链接消费队列，请求占用本批条数。重复提交以最后一次接纳的请求为准，较早的执行结果无法发布。抓取失败时保留原文件和请求，成功后沿用原主题、日期和文件路径。
