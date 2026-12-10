# SP Search Rust 服务

`sp-searchc` 提供兼容现有工具箱与采集客户端的 Streamable HTTP MCP 入口 `/mcp`。Rust 处理请求、搜索结果、公开网页和 Reddit 抓取、正文转换、列表筛选与续页。搜索通过配置的 SearXNG JSON 接口获得搜索结果。SearXNG 是独立搜索引擎，仍可使用现有安装。

| MCP 工具 | 行为 |
| --- | --- |
| `search` | 通过 SearXNG 搜索，返回标题、网址和摘要，默认 8 条，最多 20 条。 |
| `fetch` | 抓取公开网页并返回可选标题、最终 URL 和 Markdown。Reddit 帖子保留正文、可见讨论与页面提供的回复链接，列表返回可供采集器识别的帖子链接。 |
| `reddit_filter` | 从公开 `/new/` 页读准确发帖时间和回复数，按年龄和回复数筛选。最多读取 8 页，返回匹配数、已扫描页数和时间窗口覆盖状态。 |

长正文每页最多 40,000 个 Unicode 字符。用 `offset` 续读，缓存最多 8 篇，保留 120 秒。服务最多同时执行四个工具调用，单次上游请求超时 22 秒，响应体最大 2 MiB。公开抓取校验 DNS 结果及跳转目标。

`SP_SEARCHC_REDDIT_PROXY` 可显式指定 Reddit 的出站 HTTP 代理。Firecracker 清单通过 `SP_SEARCHC_USE_MANAGED_REDDIT_PROXY=1` 使用服务获配的 `HTTPS_PROXY`。代理客户端只访问 Reddit 的固定 HTTPS 主机，并验证每次跳转。普通网页使用公开 DNS 和直连。Reddit 返回访问挑战、缺少正文、缺少列表元数据或上游拒绝时，返回相应错误。生产运行日志应与 VM 代理、DNS 和实际采集回执对照。

## 分阶段验收

1. 先在临时端口验证 MCP 发现、搜索响应、拒绝本地地址和工具数量。
2. 验证普通网页的标题、正文和长正文续页。
3. 用相同 Reddit 板块和帖子对照独立 Python 服务与 Rust，检查帖子 ID、发帖时间、回复数、评论链接和邮件归档回执。两端使用能拿到真实页面的相同出口。
4. 在相同端口切换服务，实际检查定时抓取的写入数量和邮件页。保留上一个可运行包，回退时重新应用原清单和制品。

2026-12-10 同一 `sp-search` VM 的直连验收中，系统 DNS 和生产 Python 使用的 DoH 返回不同的 IPv4。用两组地址分别请求 `/r/rust/new/`，均收到 8,408 字节的 HTTP 200 验证页，帖子卡片为零。Python 生产后端的列表视图能返回帖子卡片，其抓取流程包含验证处理。

Rust 候选已在该 VM 验证普通网页可读。对于上游验证页，列表和帖子抓取返回 `REDDIT_POST_BLOCKED`，筛选返回 `REDDIT_PAGE_BLOCKED`。真实 Reddit 内容与邮件归档对照仍待通过。已有的获批 Reddit Data API 工具连接可用于列表验收，正文和回复还需接入授权读取再进行对照。 [SP Search 采集配置](../sp-search/README.md#定时采集) · [Reddit Data API 条款](https://redditinc.com/policies/data-api-terms)

在 NestOS 根目录运行以下命令。常规 MCP 验收使用本地 SearXNG 样本。`--reddit` 单独验证 Reddit 列表、筛选、正文和评论。`--live` 另检查普通网页和正文续页。上游失败会使真实验收返回失败。

```sh
cargo test --locked --manifest-path mcp/sp-searchc/Cargo.toml
cargo clippy --locked --manifest-path mcp/sp-searchc/Cargo.toml --all-targets -- -D warnings
cargo build --locked --release --manifest-path mcp/sp-searchc/Cargo.toml
node tools/temporary-process/node/cli.mjs run --scope sp-searchc-verify -- node mcp/sp-searchc/verify.mjs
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
