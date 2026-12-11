# `sp-search` 替换验收

2026-12-11。生产基线为 `sp-searchc 0.1.0`，Reddit 请求经 Python 后端。候选为当前工作区构建的 `sp-searchc 0.2.3`，源码基于 `a2547598` 加工作区修改。候选以临时进程旁路运行，生产服务用作只读基线。实际邮件写入测试目录对应的内存 VFS。

## 验收计划

| 项目 | 对照方法 | 通过条件 |
| --- | --- | --- |
| 构建与回归 | 检查锁定依赖的构建、格式、Clippy、采集测试和传输性能 | 构建与相关回归通过，记录排除的测试 |
| MCP 与搜索 | 同机对照初始化、工具清单、原有必填参数和三个真实查询 | 旧客户端可正常请求并得到有效结果，记录逻辑调用和 HTTP 请求数 |
| 普通网页归档 | 对照短文、长纯文本、HTML 文档、IANA 大表格和热缓存续页 | 能写入同一邮件身份，重点核对正文、表格首尾、续页、格式差异和耗时 |
| Reddit 定时筛选 | 请求 `/r/rust/new/`，筛选最近两小时且至少有一条评论的帖子 | 返回真实帖子数据，并明确报告扫描页数和时间窗口覆盖 |
| Reddit 评论与邮件 | 验证同一评论的标准及旧式链接，再下载该帖子到测试邮箱 | 目标评论实际出现，邮件保留帖子身份和讨论，补采缺失时给出真实提示 |
| 发布与回退 | 核对服务制品、启动命令、外部依赖和现有端口 | 干净部署与原地升级均能按清单启动，原服务具备恢复路径，切换后复测实际接口 |

本轮验证环境没有配置 `challenge`，自动验证及其相关测试记为未验收。线上切换以实际筛选、评论读取、归档回执和部署验证为依据。

### 切换顺序

1. 用同一候选制品通过旁路对照，记录初始化版本、归档回执和发布清单依赖。
2. 保存现网服务包和运行配置。使用已有 Firecracker 服务更新流程在同一宿主端口替换，保留根盘。 [服务更新流程](../../tools/fc-server/doc/services.md#安装与运行服务)
3. 复核生产 `initialize` 版本，并分别实际执行普通网页下载、Reddit 筛选和评论归档，核对写入结果。若这些检查失效，恢复原服务包，再核对生产版本和采集回执。

## 本轮判定

**未通过完整替换验收。** Rust 候选已通过 MCP、搜索和普通网页相关检查。Reddit 列表、筛选、两种评论链接和真实邮件归档在本轮访问条件下失败。自动验证路径和完整部署回退仍待验收。复核生产握手时仍报告 `0.1.0`。

### 构建与回归

| 检查 | 结果 |
| --- | --- |
| 锁定依赖的静态发布构建及 Clippy | 通过 |
| Rust 单测 | 独立构建目录中 16 项通过，5 项自动验证相关用例未执行 |
| 正常列表样本 | 通过，扫描 3 条并筛出 1 条符合时间窗和评论门槛的帖子 |
| 网页和 Reddit 采集回归 | 28 项通过 |
| `pnpm test:performance transport` | 37 项传输测试和 6 项预算测试通过，临时进程清理已确认 |
| `cargo fmt --check` | 未通过，`challenge.rs` 和 `fetch.rs` 有格式差异 |

本轮 Linux 静态二进制 SHA-256 为 `ee1e7cdd2ce0f4ec4f8c0c081b4105cc4965ccbf16062f86539db471185766df`。

### MCP、搜索和普通网页

同机对照运行在 2 vCPU 的生产 VM，开始时一分钟负载为 0.08。两端 `initialize` 和 `tools/list` 成功，均提供 `search`、`fetch` 和 `reddit_filter`，原有必填参数相同。候选额外声明长页能力，三个搜索查询各返回 3 条结果，其中部分来源有变化。

| 真实搜索 | 生产耗时 | 候选耗时 | 每端调用 |
| --- | ---: | ---: | --- |
| RFC 9111 HTTP Caching | 3,045 ms | 2,688 ms | 1 次 `search`，3 次 MCP HTTP 请求 |
| Rust 所有权与借用 | 948 ms | 1,603 ms | 同上 |
| Tokio runtime documentation | 1,613 ms | 1,653 ms | 同上 |

普通网页候选写入 5 封，生产写入 4 封。两端均有归档的 4 封邮件，`Message-ID` 一致。下表的 HTTP 请求数包含初始化和初始化通知，耗时为本轮单次冷抓取加归档。

| 样本 | 生产 `fetch` / HTTP | 候选 `fetch` / HTTP | 生产 / 候选耗时 | 归档对照 |
| --- | ---: | ---: | ---: | --- |
| IANA 示例域名 | 1 / 3 | 1 / 3 | 1,208 / 2,565 ms | 正文字节一致 |
| IANA 根域名表 | 13 / 15 | 4 / 6 | 691 / 957 ms | 生产达到大小或续页上限，候选归档 1,605 行 |
| RFC 9111 纯文本 | 3 / 5 | 1 / 3 | 1,906 / 2,152 ms | 正文字节一致 |
| RFC 9111 HTML | 3 / 5 | 1 / 3 | 728 / 1,094 ms | 两端均有 25 行 Markdown 表格，只在表格对齐空格上有差异 |
| Python 内置类型文档 | 7 / 9 | 3 / 5 | 1,468 / 2,064 ms | 两端均有 180 行 Markdown 表格，只在表格对齐空格上有差异 |

RFC 9111 的 `offset=40000` 热缓存页逐字节一致，本轮单次请求耗时为生产 3 ms、候选 2 ms。补测两个 HTML 样本时，统一代码块外的 Markdown 表格分隔符前填充空格后，正文逐字节一致。本轮确认了部分样本的调用数下降，冷抓取耗时随上游响应波动。

### Reddit 实时验收

本轮候选在当前出口的结果如下。旧版 Reddit 的已知成功基线见 [同机历史对照](README.md#reddit-与邮件归档对照)。筛选参数使用 `community=rust`、`minAgeMinutes=0`、`maxAgeMinutes=120`、`minComments=1`。

| 项目 | 候选结果 | 耗时 |
| --- | --- | ---: |
| `/r/rust/new/` 列表 | `REDDIT_POST_BLOCKED` | 1,698 ms |
| `reddit_filter`，生产 VM | `REDDIT_PAGE_BLOCKED`，无帖子或覆盖结果 | 665 ms |
| `reddit_filter`，配置的代理出口 | `REDDIT_PAGE_BLOCKED`，无帖子或覆盖结果 | 1,571 ms |
| 评论 `19txm5vroccp0` 标准链接 | `REDDIT_POST_BLOCKED` | 1,616 ms |
| 同一评论的旧式链接 | `REDDIT_POST_BLOCKED` | 703 ms |
| 帖子 `1yhu6us` 手动归档 | `REDDIT_POST_BLOCKED`，写入 0 封邮件 | 2,681 ms |

每个样本发出 1 次 MCP 工具调用和 3 次 HTTP 请求，包含握手。正常列表样本已通过共用取页和筛选流程，实际 Reddit 返回了访问受限结果。网页验证辅助程序未纳入本轮实测，现有结果只反映隔离候选的直接取页行为。

### 发布状态

候选二进制能在现有 VM 隔离启动。当前 [发布清单](service.toml) 只声明 Rust 二进制，本轮未执行干净 VM 部署或回退演练。生产端口复核仍为 `0.1.0`，继续使用 Python Reddit 转发。

## 复核：工作区含 challenge 与对齐改动

在上一轮基础上，工作区并入机器人校验（`challenge.rs`）、`reddit_filter` 共用校验加载、`Set-Cookie` 回放，以及普通网页 fallback、非 HTML 文本、字符集回退、通用流式重排、搜索 answers/infoboxes、Origin 校验等对齐项。复核在本机进行，出口为能解出 Reddit 校验页的链路：`challenge` 以等价桩代替 JS 执行（该校验页脚本仅做 `solution = token + token` 后 GET 提交隐藏表单），Reddit 走显式 CONNECT 代理（等同 `SP_SEARCHC_REDDIT_PROXY` 生产链路）。

### 复核判定

**核心替换项在本机通过：构建、格式、Clippy、单测、采集、传输性能、MCP 契约，以及此前失败的 Reddit 列表/筛选/帖子/两种评论链接。** 仍不可在本机判定的是依赖生产基础设施的项目：真实 SearXNG 三查询对照、邮件 VFS 归档、干净 VM 部署与回退、真实 `challenge` 制品与真实出口。这些沿用上轮「待验收」，需在能真实出网并部署的 VM 上执行。

### 构建与回归

| 检查 | 结果 |
| --- | --- |
| 锁定依赖静态发布构建（`x86_64-unknown-linux-musl`） | 通过 |
| `cargo clippy --all-targets` | 通过，无告警 |
| `cargo fmt --check` | **通过**（上轮未通过，已修复） |
| Rust 单测 | **27 项通过**（上轮 16 项，5 项校验相关未执行，现全部执行） |
| 网页和 Reddit 采集回归 | 28 项通过 |
| `pnpm test:performance transport` | 37 项传输 + 6 项预算通过，临时进程清理已确认 |

本轮静态二进制 SHA-256：`4bfb57d86e18e803fb18469e5a637a4ffbe57725c6d473f9b8307d8568e00b6b`。

### MCP、搜索、普通网页

- 离线 MCP 套件通过：`initialize`、`tools/list`（`search`、`fetch`、`reddit_filter`）、fixture `search`、本地地址拒绝。真实 SearXNG 三查询对照需生产 VM 上的独立 SearXNG，本机未判定。
- 普通网页 live 抓取在本机被环境阻断：系统 DNS 经 TUN 返回 `198.18.0.0/15` 保留地址，Rust 的公开 DNS 过滤按非公网拒绝，与 Python `public()` 判定相同，属网络限制而非代码失败。网页渲染相关行为由单测锁定（GFM 表格、`$RC`/`$RS` 流式重排、非 HTML 文本原样返回、字符集三级回退）。

### Reddit 实时验收

参数 `community=rust`、`minAgeMinutes=0`、`maxAgeMinutes=120`、`minComments=1`。

| 项目 | 上一轮 | 本轮复核 |
| --- | --- | --- |
| `/r/rust/new/` 列表 | `REDDIT_POST_BLOCKED` | 成功，3 条帖子 |
| `reddit_filter` | `REDDIT_PAGE_BLOCKED` | 成功，`pages=1`、`scanned=3`、`coveredWindow=true`，按窗口返回命中帖 |
| 帖子 `1yhu6us` 抓取 | `REDDIT_POST_BLOCKED` | 成功，10,491 字符 |
| 评论 `19txm5vroccp0` 标准链接 | `REDDIT_POST_BLOCKED` | 成功，10,125 字符 |
| 同一评论旧式链接 | `REDDIT_POST_BLOCKED` | 成功，10,125 字符，与标准链接一致 |

关键点：校验页 `Set-Cookie` 必须带进跳转请求，否则 403；本轮实现按名称合并回放后稳定通过。手动下载到测试邮箱需邮件采集客户端与 VFS，本机未判定。

### 发布状态

静态制品可构建，[发布清单](service.toml) 与二进制、环境变量一致。干净 VM 部署与回退演练仍需在部署环境执行。生产端口复核仍为 `0.1.0`。
