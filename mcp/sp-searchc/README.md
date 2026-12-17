# SP Search Rust 服务

`sp-searchc` 提供兼容现有工具箱与采集客户端的 Streamable HTTP MCP 入口 `/mcp`。Rust 处理请求、搜索结果、公开网页和 Reddit 抓取、正文转换、列表筛选与续页。搜索读取兼容 SearXNG 的 JSON 接口，生产使用独立的 SearXNG。

| MCP 工具 | 行为 |
| --- | --- |
| `search` | 通过 SearXNG 搜索，返回标题、网址和摘要，默认 8 条，最多 20 条。 |
| `fetch` | 抓取公开网页并返回可选标题、最终 URL 和 Markdown。Reddit 帖子保留正文、可见讨论与页面提供的回复链接，列表返回可供采集器识别的帖子链接。 |
| `reddit_filter` | 从公开 `/hot/` 页读准确发帖时间和回复数（握手标记 `sp-searchc.fetch.hotFilter`），按年龄和回复数筛选。最多读取 8 页，返回匹配数、已扫描页数和时间窗口覆盖状态。 |

长正文默认每页 40,000 个 Unicode 字符。客户端可以从 MCP 握手的 `sp-searchc.fetch` 能力读取上限，并通过 `maxCharacters` 请求最多 120,000 字符。两种页长均使用 `offset` 续读，缓存最多 8 篇，保留 120 秒。服务最多同时执行四个工具调用，单次上游请求超时 22 秒，响应体最大 2 MiB。公开抓取校验 DNS 结果及跳转目标。

`SP_SEARCHC_REDDIT_PROXY` 可显式指定 Reddit 的出站 HTTP 代理。Firecracker 清单通过 `SP_SEARCHC_USE_MANAGED_REDDIT_PROXY=1` 使用服务获配的 `HTTPS_PROXY`。代理客户端只访问 Reddit 的固定 HTTPS 主机，并验证每次跳转。普通网页使用公开 DNS 和直连。Reddit 返回访问挑战、缺少正文、缺少列表元数据或上游拒绝时，返回相应错误。生产运行日志应与 VM 代理、DNS 和实际采集回执对照。

### 机器人校验

`0.2.3` 起，正文为空、页面又带脚本时按机器人校验处理：服务运行编译好的 `challenge`，读回脚本触发的跳转并在同一站点内继续抓取，处理方式与上游 `fetch.py` 一致。`fetch` 与 `reddit_filter` 共用同一段加载与校验逻辑，`fetch` 的帖子/评论和 `reddit_filter` 的公开列表都会在读到校验页时求解。`challenge` 与 Python 服务用的是同一个制品，放在服务目录内 `sp-searchc` 旁边即可，`SP_SEARCHC_CHALLENGE` 可指向其他路径。制品缺失时按原页面处理。

- 启动方式与 `fetch.py` 相同：`/bin/sh -c 'ulimit -d 786432 && exec "$0"' <challenge>`，`RLIMIT_DATA` 为 768 MiB，单轮 10 秒超时，超时或非零退出按未解决处理。
- stdin 写 `{"url", "html"}`；stdout 读 `{"method", "url", "body"?, "type"?, "cookie"?}`，`{}` 表示脚本没有触发跳转。
- 跳转目标限 http 或 https，主机和端口与校验页相同且不含用户名和口令。`cookie` 按 `name=value; name=value` 解析后作为 `Cookie` 头，`type` 作为 `Content-Type`，`body` 作为请求体。
- 校验页响应里的 `Set-Cookie` 与求解器回传的 `cookie` 合并，按名称去重后带进下一轮请求，与 `fetch.py` 的会话一致。
- 首轮加载加两轮校验，最多请求三次。回执里的 URL 仍是用户请求的地址，标题和正文取最终页面。校验后仍无正文时，`fetch` 返回 `FETCH_EMPTY_PAGE`、Reddit 保持 `REDDIT_POST_BLOCKED`；`reddit_filter` 仍是 `REDDIT_PAGE_BLOCKED`。
- 求解失败不改变原有错误，日志记录 `operation="fetch"`、`phase="challenge"` 和 `CHALLENGE_UNAVAILABLE`、`CHALLENGE_TIMEOUT`、`CHALLENGE_FAILED`、`CHALLENGE_OUTPUT_INVALID`、`CHALLENGE_NAVIGATION_REJECTED`。

### 与 `fetch.py` 的对齐

普通网页抓取对齐上游行为：

- 拒绝状态（202、401、403、405、429）或 Anubis/Akamai 标记按机器人校验处理，改用 Slackbot、facebookexternalhit 的 UA 重试；短小、多脚本、几乎无链接的稀疏页也重试，取正文更长的一次。Reddit 帖子正文同样在 403 等拒绝时用这些 UA 重试，与 `fetch.py` 一致。
- 非 HTML 的文本响应（`text/*`、`application/json|xml|javascript`）按原文返回；未声明字符集时先按 UTF-8、失败再按 Latin-1 解码（截断在字符中间的 UTF-8 保留为 UTF-8，尾部替换）。
- 响应体超过 2 MiB 时按 `fetch.py` 的 `MAX_BYTES` 截断并继续渲染（保留前缀），不再整体报 `UPSTREAM_BODY_TOO_LARGE`；HTML 超过 2 MiB 但正文小于采集器 480 KiB 上限的帖子因此不再被误判为 `REDDIT_FETCH_FAILED`。
- 所有 HTML 页面都做 React 流式内容（`$RC`/`$RS`）重排，不只 Reddit。
- 渲染时丢弃装饰性图片（无 alt 的图标 sprite），保留有 alt 的内容图片；去掉标题/段落自锚点（`[text](#x)`）和 `¶` 标记，与 `fetch.py` 的正文体积接近。IANA 根域名表正文由约 433 KB 降到 193 KB（Python 189 KB），仍保留全部 1,605 行。
- 搜索输出补齐 answers、infoboxes、编号结果和失败引擎提示。
- 出站请求启用 HTTP/2（ALPN 同时提供 h2 与 http/1.1），并使用 Safari 用户代理与导航请求头（`Accept`、`Accept-Language`、`Accept-Encoding: gzip, deflate, br, zstd`、`Upgrade-Insecure-Requests`、`sec-fetch-*`），尽量贴近 `fetch.py` 的 `impersonate="safari"`；爬虫回退 UA 只换 `User-Agent`，与 `fetch.py` 的回退会话一致。Reddit 帖子正文在 403 时同样用这些 UA 重试。每次请求尝试在被拒时记录 `phase="attempt"`、`agent`、`status`、`target`（只含 scheme+host+path，不含查询参数或凭据，符合日志约定），便于对照哪篇帖子、哪次尝试被拒。
- `reddit_filter` 的列表首页可能是脚本加载的骨架页。首页没有可解析卡片时：有续页游标就继续翻页；没有游标（即使是既无卡片也无 `shreddit-feed` 标记的精简页）则在列表头直接取 `community-more-posts` 续页（优先 `reload-url`，否则合成 `?name=`），续页沿用会话 cookie。遇到缺少发帖时间或评论数的真实帖子时，已筛到的帖子照常返回，扫描结果标记为覆盖不完整并报告 `REDDIT_PAGE_METADATA_UNAVAILABLE`；只有在续页也取不到帖子时才作为错误返回。
- MCP 传输只放行本机来源的浏览器请求（`Origin` 为回环地址），与 `server.py` 一致；续页缓存为 16 篇。
- 本地 SearXNG 启动时沿用显式配置的非空 `SEARXNG_SECRET`。环境变量缺失或为空时，为该次启动生成随机值。
- 仍存在的差异：`challenge`/fallback 用 reqwest + rustls 发送，已启用 HTTP/2 与 Safari 请求头，但 TLS ClientHello 指纹（JA3/JA4）仍是 rustls 的，未复刻 curl_cffi 的 Safari TLS 指纹。按 TLS 指纹评分的站点仍可能偶发 403（例如 Reddit 在短窗口内对非浏览器指纹限流），而 Python 的 Safari 指纹稳定通过。Reddit 走显式代理而非 `fetch.py` 的 DoH；本地 SearXNG 进程退出时服务整体退出，未做惰性重启。

## 分阶段验收

1. 先在临时端口验证 MCP 发现、搜索响应、拒绝本地地址和工具数量。替换搜索引擎时，对照同一台 VM 上的真实搜索结果和延迟。
2. 验证普通网页的标题、正文和长正文续页。
3. 用相同 Reddit 板块和帖子对照独立 Python 服务与 Rust，检查帖子 ID、发帖时间、回复数、评论链接和邮件归档回执。两端使用能拿到真实页面的相同出口。
4. 在能读到校验页的出口上对照两端的 `challenge` 处理：同一 Reddit 链接的列表、`reddit_filter` 筛选、正文和评论，Python 与 Rust 都应在校验后读到结果，并各自记录校验失败码。
5. 在相同端口切换服务，实际检查定时抓取的写入数量和邮件页。保留上一个可运行包，回退时重新应用原清单和制品。

### 搜索引擎对照

2026-12-10 在同一台 `sp-search` VM，用透明 TUN 出口，分别把临时 `sp-searchc 0.2.0` 实例连到生产 SearXNG 8888 和 RustXNG 0.40.1。RustXNG 使用 `standard` 配置，启用 35 个搜索源，未加载本地索引。VM 有 1 个 vCPU，测试时一分钟负载为 0.00。两个后端均通过 MCP 工具发现和三个真实搜索样本。每次 MCP 搜索使用一次 HTTP 请求、一次逻辑调用，`limit=3` 均返回三条与原始 JSON 匹配的结果。RustXNG 的 `limit=1` 也通过。

| 样本 | RustXNG / SearXNG 唯一结果数 | 本轮首次 JSON 查询耗时 | 后续 MCP 查询耗时 | 前十 URL 重合数 |
| --- | --- | --- | --- | --- |
| Tokio 运行时文档 | 54 / 24 | 2,410 / 2,429 ms | 793 / 864 ms | 1 |
| HTTP Semantics RFC 9110 | 30 / 25 | 715 / 986 ms | 16 / 1,043 ms | 0 |
| Rust 所有权与借用 | 10 / 27 | 859 / 890 ms | 13 / 993 ms | 0 |

RustXNG 前十条结果在两个英文样本均命中预期文档域名，中文 Rust 样本没有命中 `rust-lang.org` 或 `rustwiki.org`。逐源复测中，默认语言的十条结果全部来自 MDN，单独查询中文维基百科和 Mwmbl 均返回零条。维基百科对照样本「中国科学院」在默认语言走 `ja.wikipedia.org`，指定 `zh-CN` 后走 `zh.wikipedia.org`，分别返回十条。RustXNG 0.40.1 会在自动语言检测中把汉字归入日语。 [RustXNG 0.40.1 语言识别实现](https://gitlab.com/sahenjp/rustxng-mirror/-/blob/v0.40.1/src/query.rs)

MDN 适配器会把 `zh-CN` 缩成 `zh`。在临时 RustXNG 上用 `--config` 为简体中文样本叠加以下配置，MDN 的 `fetch` 查询从 HTTP 错误、零条结果变为十条简体中文结果。MCP 查询 `!mdn :zh-CN fetch` 返回三条简体中文结果。此配置将 MDN 的中文请求统一映射到简体中文，Rust 专门文档的覆盖仍待通过，生产继续使用 SearXNG。 [MDN 本地化说明](https://developer.mozilla.org/en-US/docs/MDN/Community/Translated_content)

```toml
[[engines]]
name = "mdn"
language_map = { en = "en-US", zh = "zh-CN" }
```

同一 VM 临时索引了 Rust 中文手册的四页。显式使用 `!local_index` 时，所有权与借用、生命周期、哈希表三个样本均在 MCP 前三条命中对应章节，耗时 6–10 ms。标准配置把索引结果与其他来源混合后，所有权与借用、生命周期两个样本仍命中，哈希表样本前十没有命中。该结果只涵盖已收录的文档。 [Rust 中文手册源码及许可](https://github.com/rust-lang-cn/book-cn) · [RustXNG 本地索引说明](https://gitlab.com/sahenjp/rustxng-mirror/-/blob/v0.40.1/docs/LOCAL-INDEX.md)

### Reddit 与邮件归档对照

2026-12-10 同一 `sp-search` VM 的直连验收中，系统 DNS 和生产 Python 使用的 DoH 返回不同的 IPv4。用两组地址分别请求 `/r/rust/new/`，均收到 8,408 字节的 HTTP 200 验证页，帖子卡片为零。Python 生产后端的列表视图能返回帖子卡片，其抓取流程包含验证处理。

Rust 候选已在该 VM 验证普通网页可读。对于上游验证页，列表和帖子抓取返回 `REDDIT_POST_BLOCKED`，筛选返回 `REDDIT_PAGE_BLOCKED`。采集和列表的 19 个本地用例通过，覆盖续页、回复、已存邮件重下载及验证页错误。真实 Reddit 内容与邮件归档对照仍待通过。

2026-12-11 在同一台 `sp-search` VM 旁路运行静态编译的 `sp-searchc 0.2.0`，生产 `0.1.0` 保持原端口和 Python Reddit 转发。VM 为 1 vCPU，测试开始时负载为 0.00。两个版本共享 SearXNG。候选进程冷启动后，每个样本首次验证用一次 MCP HTTP 请求和一次逻辑调用。

| 检查 | 生产 `0.1.0` | Rust 候选 `0.2.0` |
| --- | --- | --- |
| 搜索（`limit=2`） | 成功，2,949 ms | 成功，3,012 ms |
| Example Domain | 返回正文，1,023 ms | 返回相同长度的正文，2,456 ms |
| `/r/rust/new/` 列表 | 返回帖子链接 | `REDDIT_POST_BLOCKED` |
| `/r/rust/new/` 筛选 | 返回筛选结果 | `REDDIT_PAGE_BLOCKED` |
| 帖子 `1yhu6us` 与评论 `19txm5vroccp0` | 返回正文和讨论 | 两次均为 `REDDIT_POST_BLOCKED` |

同一 VM 的隔离归档对照中，Python 写入两封普通网页邮件和两封带讨论的 Reddit 邮件。Rust 写入两封普通网页邮件，两个 Reddit 样本均因 `REDDIT_POST_BLOCKED` 未归档。宿主通过配置的 HTTP 出口复测，Rust 候选仍收到验证页。Playwright 在匿名浏览器里收到 HTTP 200 验证页后转为 403，没有读到帖子或评论。

同一 VM 上，`old.reddit.com` 的列表和帖子跳转到 HTTP 200 的登录页，公开列表和帖子 RSS 样本均返回 404。Rust 在读取登录页正文前返回访问受限。带实际帖子标记的页面按正文解析，标题中的验证相关词汇不会误判为验证页。

生产 `0.1.0` 上，评论 `19txm5vroccp0` 的标准链接能解析 23 个评论 ID，固定加 `force-legacy-sct=1` 后为零。采集 Tool 在旧版讨论页缺少目标评论时用标准链接补采。该样本补采后与原流程均新增 11 个唯一 ID，仍有未展开的回复。生产切换还需在计划使用的出口上通过真实列表、正文、折叠回复和邮件归档对照。

首次手动下载遇到无法展开的回复时，采集 Tool 还会尝试同帖的最新排序，并按评论 ID 补入漏掉的评论。用该帖已记录的评论 ID 和测试正文回放，归档覆盖从 35 个唯一 ID 增至 52 个，部分保存标记仍在。遇到 429 停止补采。重新下载已有邮件时沿用原有覆盖检查。

`0.2.2` 把同一条评论的旧式 `.../<title>/<comment-id>/` 与标准 `.../comment/<comment-id>/` 统一到标准请求，保留查询参数并共用正文续页缓存。渲染按评论 ID 去重，折叠回复链接限定在同一帖子。目标回复缺失时返回 `REDDIT_REPLY_BRANCH_UNAVAILABLE`。本地对照中，两种链接生成相同的 Markdown 和归档邮件正文。

同一台 1 vCPU `sp-search` VM 上的冷启动对照，起始负载为 0.00。生产 `0.1.0` 的两个标准评论链接分别读到 24 和 25 个唯一评论 ID，并包含各自目标评论。同一条评论的旧式路径在生产读到 0 个评论。Rust `0.2.2` 的三个请求均返回 `REDDIT_POST_BLOCKED`。每个样本均使用一次 `fetch` 调用及一次 MCP HTTP 请求，另有各自的握手。

当前验收账户没有配置 Reddit Data API 连接。现有采集包使用该连接读取列表，真实正文、回复及邮件归档还需要涵盖相应用途的获批入口。Reddit 已于 2026-10-31 停止接收新的公开 Data API 准入申请，既有应用按官方时间表迁移至开发者平台。通过 Data API 归档须同步清理 Reddit 侧已删除的内容。 [SP Search 采集配置](../sp-search/README.md#定时采集) · [Reddit API 迁移时间表](https://support.reddithelp.com/hc/en-us/articles/54353370049684-Changelog-October-8-2026) · [Reddit Data API 说明](https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki)

### 普通网页归档对照

2026-12-11 在同一台 `sp-search` VM 对照 IANA 示例域名、IANA 根域名表、RFC 9111 纯文本和 HTML、Python 内置类型文档。候选进程冷启动，VM 为 1 vCPU，起始负载为 0.01。两版均写入五封普通网页邮件。IANA 示例域名和 RFC 纯文本的邮件正文逐字节一致，另外三封存在 Markdown 表示差异。

IANA 根域名表原先耗尽七次续页额度。Rust 压缩 Markdown 表格的对齐空格后仍保留更多链接，归档用 11 次 `fetch` 和 13 次 MCP HTTP 请求（含握手），本轮耗时 620 ms。两版均有 1,605 行 Markdown 表格，包含 `.aaa` 和 `.zw`。采集客户端允许最多 13 页，总正文仍限制为 480 KiB。

`0.2.1` 在同一台 1 vCPU VM 冷启动后复测，起始负载为 0.00。两份 Rust 邮件与 `0.2.0` 的正文逐字节一致。表内 HTTP 请求包含握手，耗时包含首次走上游的请求。

| 归档样本 | Python `fetch` / HTTP | Rust `0.2.0` `fetch` / HTTP | Rust `0.2.1` `fetch` / HTTP | Rust 两版耗时 |
| --- | ---: | ---: | ---: | ---: |
| RFC 9111 纯文本，84,521 B | 3 / 5 | 3 / 5 | 1 / 3 | 2,376 / 2,625 ms |
| IANA 根域名表，Rust 正文 432,888 B | 5 / 7 | 11 / 13 | 4 / 6 | 1,450 / 1,458 ms |

在同一份热缓存上连续请求 200 次相同的 40,000 字符续页，两版页内容一致，本轮进程 CPU 时间为 110 / 90 ms。端到端耗时受上游请求影响，本轮确认的是抓取调用数下降。Rust `0.2.1` 复测 Reddit 评论链接仍返回 `REDDIT_POST_BLOCKED`。

在 NestOS 根目录运行自动化验收。默认模式使用本地样本，检查 Rust 格式、单测、采集回归、验收门槛、当前源码构建和 MCP 冒烟。

```sh
node mcp/sp-searchc/accept.mjs
```

真实对照接收三个已启动的 MCP 端点。`--baseline` 指提供 `reddit_filter` 的旧生产入口，`--python` 指独立 Python MCP，`--candidate` 指待切换制品的旁路入口。用计划发布的配置启动候选，再从宿主直接运行验收命令。验收器自行管理临时进程作用域。

```sh
node mcp/sp-searchc/accept.mjs --live \
  --baseline "$BASELINE_MCP_URL" --python "$PYTHON_MCP_URL" \
  --candidate "$CANDIDATE_MCP_URL" --output "_nestos/tmp/sp-search-accept-$(date +%s)"
```

真实对照检查 MCP 工具及旧参数、三条搜索查询、五组网页归档和 Reddit 帖子及两种评论链接。它从 [定时任务配置](../sp-search/schedules.yaml) 读取启用的 `reddit.collect`，普通任务用一封邮件验证，带时间窗的任务按原参数跑两轮。两端都须覆盖窗口并实际归档，筛选任务还须核对匹配数及归档身份集合。基线未归档、候选失败、窗口不完整或结果不一致均返回非零退出码。

新目录内的 `summary.json` 是整次验收结论，`comparison.json` 记录版本、每项结果、耗时和 MCP 调用数。成对的 `.email` 和 `.md` 放在同一目录。固定纯文本核对正文哈希，HTML 记录渲染差异，IANA 大表另核对完整域名集合。所有写入均进入测试工作区。正式发布和回退按下面的部署流程另行核验。

也可以单独运行以下检查。常规 MCP 验收使用本地 SearXNG 样本。`--web` 检查普通网页、长文本续页和 IANA 大表格，`--reddit` 检查 Reddit 列表、筛选、正文和评论。`--live` 运行两组真实冒烟，上游失败会使对应验收返回失败。

```sh
cargo test --locked --manifest-path mcp/sp-searchc/Cargo.toml
cargo clippy --locked --manifest-path mcp/sp-searchc/Cargo.toml --all-targets -- -D warnings
cargo build --locked --release --manifest-path mcp/sp-searchc/Cargo.toml
node tools/temporary-process/node/cli.mjs run --scope sp-searchc-verify -- node mcp/sp-searchc/verify.mjs
node tools/temporary-process/node/cli.mjs run --scope sp-searchc-verify-web -- node mcp/sp-searchc/verify.mjs --web
node tools/temporary-process/node/cli.mjs run --scope sp-searchc-verify-live -- node mcp/sp-searchc/verify.mjs --live
```

归档对照脚本要求显式设置 `SP_SEARCH_COMPARE_PYTHON_URL` 为独立 Python MCP 地址。可用 `SP_SEARCH_COMPARE_RUST_URL` 指定已启动的 Rust 地址，否则脚本启动本地 Rust。脚本写入指定的新目录，逐封比较归档和辅助文件。

```sh
node tools/temporary-process/node/cli.mjs run --scope sp-search-archive-parity -- \
  node mcp/sp-searchc/compare-archives.mjs "_nestos/tmp/sp-search-parity-$(date +%s)"
```

## Firecracker 发布

[服务清单](service.toml) 原地更新 `sp-search` VM，保留根盘及 `http://127.0.0.1:18881/mcp`。清单启动 Rust 二进制。使用已有根盘内的 SearXNG 时，Rust 通过 `SP_SEARCHC_LOCAL_SEARXNG_DIR` 启动并监督 Granian，在回环接口 8888 就绪后开放 MCP。已有独立 SearXNG 服务时，配置 `SP_SEARCHC_SEARXNG_URL` 并省略本地启动目录。

在 x86-64 Linux 上构建静态二进制。

```sh
rustup target add x86_64-unknown-linux-musl
CC_x86_64_unknown_linux_musl=musl-gcc cargo build --locked --release \
  --target x86_64-unknown-linux-musl --manifest-path mcp/sp-searchc/Cargo.toml
```

先备份当前私有服务源，把编译产物 `sp-searchc` 和 [服务清单](service.toml) 放入一个新的私有服务源目录。按 [Firecracker 更新流程](../../tools/fc-server/doc/services.md) 指定该清单进行更新。启动后通过 MCP `initialize` 核对版本，并检查搜索、普通网页、Reddit 列表与正文。

```sh
./tools/fc-server/vmm.sh update sp-search /path/to/private/service-source/service.toml
sudo /usr/local/bin/firecracker-server service status sp-search
```
