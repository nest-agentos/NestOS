# SP Search Rust 服务

`sp-searchc` 提供 Streamable HTTP MCP 入口 `/mcp`。现有 NestOS 网页和 Reddit 采集客户端可以调用 `search`、`fetch` 和 `reddit_filter`。搜索使用管理员配置的 SearXNG JSON 接口，返回标题、网址和摘要，默认 8 条，最多 20 条。抓取直接请求公开网页，支持 HTML、纯文本和 Markdown。返回格式包含可选标题、最终 URL 和正文。

长正文每页最多 40,000 个 Unicode 字符，正文偏移从 0 开始。后续使用 `offset` 复用首段缓存，缓存最多 8 篇、有效期 120 秒。收到 `FETCH_CONTINUATION_EXPIRED` 后可从首段重新读取。服务最多同时执行四个工具调用，单次上游请求超时 22 秒，响应体最大 2 MiB。

原生网页抓取仅支持公开 HTTP(S) 地址，并对 DNS 结果及跳转应用地址限制。它使用直连网络，不读取系统代理变量。HTML 抓取优先提取占主体的 `main` 或 `article`。采集客户端按字符偏移重组长文，兼容 Python 服务的续页分隔符。

为 Reddit 保留现有的帖子和评论提取能力时，将 `SP_SEARCHC_REDDIT_MCP_URL` 配置为从 Rust 进程可达的 [Python SP Search](../sp-search/README.md) MCP 地址，例如同一宿主进程使用的 `http://127.0.0.1:18881/mcp`。此配置只转发 Reddit HTTPS 抓取。搜索及普通网页抓取继续由 Rust 处理。Reddit 邮件正文保留帖子和讨论，剔除标明的广告及搜索链接中每次请求生成的追踪 ID。

`reddit_filter` 接收板块名、最小与最大帖子年龄（分钟）和最小回复数。从公开 `/new/` 页的帖子卡片读取精确时间和回复总数，按页面提供的续页最多读 8 页。输出包括匹配的帖子、已扫描页数及是否覆盖整个时间窗口。抓不到精确字段时返回明确错误，部分覆盖时仅返回已核实的匹配。

## 本地验证

在 NestOS 根目录执行以下命令。常规验收使用本地 SearXNG 响应样本，`--live` 还会验证公开网页和正文续页，并报告 Reddit 连通情况。

```sh
cargo test --locked --manifest-path mcp/sp-searchc/Cargo.toml
cargo clippy --locked --manifest-path mcp/sp-searchc/Cargo.toml --all-targets -- -D warnings
cargo build --locked --release --manifest-path mcp/sp-searchc/Cargo.toml
node tools/temporary-process/node/cli.mjs run --scope sp-searchc-verify -- node mcp/sp-searchc/verify.mjs --live
```

当宿主已有 Python MCP 服务时，可用同一批固定链接验收两边的归档结果。脚本写入指定的新目录，比较邮件数量、除归档时间外的邮件内容和所有辅助文件。通过 `SP_SEARCH_COMPARE_PYTHON_URL` 可覆盖 Python MCP 地址。

```sh
node tools/temporary-process/node/cli.mjs run --scope sp-search-archive-parity -- \
  node mcp/sp-searchc/compare-archives.mjs "_nestos/tmp/sp-search-parity-$(date +%s)"
```

## Firecracker 发布

[服务清单](service.toml) 用于原地更新已有的 `sp-search` VM。工具箱和定时采集继续访问 `http://127.0.0.1:18881/mcp`，由 Rust 进程处理。已有持久根盘保存 SearXNG、Python 环境和 Reddit 抓取依赖。启动器在 guest 内先启动 SearXNG 和 Python，待 8888 和 8081 就绪后启动 Rust。Python MCP 只监听 guest 回环地址 8081。

在 x86-64 Linux 上构建和压缩静态二进制。

```sh
rustup target add x86_64-unknown-linux-musl
CC_x86_64_unknown_linux_musl=musl-gcc cargo build --locked --release \
  --target x86_64-unknown-linux-musl --manifest-path mcp/sp-searchc/Cargo.toml
gzip -n -6 -c mcp/sp-searchc/target/x86_64-unknown-linux-musl/release/sp-searchc > /path/to/private/service-source/sp-searchc.gz
```

将压缩二进制、[服务清单](service.toml)、[启动器](run-stack.py)、[reddit_html.py](reddit_html.py) 和 Python 的 [launch.py](../sp-search/launch.py)、[markdown_tables.py](../sp-search/markdown_tables.py) 放到同一个私有服务源目录。已有服务默认使用 `/etc/nestos/firecracker/service-sources/sp-search/`。保留切换前的私有服务源作为回退版本。

```sh
./tools/fc-server/vmm.sh update sp-search
sudo /usr/local/bin/firecracker-server service status sp-search
```

按 [Firecracker 更新流程](../../tools/fc-server/doc/services.md) 复用原 VM 和开机启动状态。启动后在原端口核验 MCP 服务标识为 `sp-searchc`，并验证搜索、普通网页、Reddit 正文及评论。
