# CodeMCP 设计方案

> **基于 Bridge（`@markmayandi/bridge` v1.2.1）的演进设计**
> 文档状态：Draft v0.1 · 日期：2026-12-11 · 参考实现：`../bridge`
> 目标：在保留 Bridge 已验证架构优点的前提下，把「本地 AI 编码桥」演进为协议合规、状态可持久化、可审计、可无头部署的 **CodeMCP**。

---

## 0. 摘要

Bridge 已经证明了一条可行路径：**本地执行 + MCP 协议 + Cloudflare 隧道 + 人体面审批 + 多档安全策略**，让 Claude Web / ChatGPT / Gemini / DeepSeek 可以直接操作本地代码库。它的价值不在"新概念"，而在工程完整度——SSE 保活、隧道自愈、撤销快照、终端的可视化接管，都是踩过坑之后沉淀下来的实现。

CodeMCP 的定位不是推倒重来，而是补齐三块短板：

1. **协议合规与健壮性**：当前 HTTP 层是"能用"的混合实现，需要对齐 MCP Streamable HTTP 规范（会话、版本头、终止、取消、分页）。
2. **状态持久化与可审计**：撤销快照、改动日志只存在于内存，进程重启即丢；需要落盘的变更日志（journal）、内容寻址快照和结构化审计。
3. **安全边界收紧**：路径牢笼和命令正则已经不错，但 URL 令牌、SSRF 的 DNS TOCTOU、浏览器直连本机端口、超时语义仍有可改进空间。

---

## 1. 现状：Bridge 的特点

### 1.1 一句话定位

Bridge 是一个**零运行时依赖**的 Node.js 本地守护进程：把用户选定的项目目录包装为 MCP 服务器，经 Cloudflare 隧道暴露为带 Bearer 鉴权的 HTTPS 端点，供云端模型读写文件、执行命令，同时用审批模式与目录牢笼约束行为。

### 1.2 核心特点

| # | 特点 | 说明 |
|---|------|------|
| 1 | **零运行时依赖** | 仅用 Node 内置模块（`fs/path/http/child_process/crypto`），无 `node_modules`，可完整审计 |
| 2 | **本地执行 + 公网协议桥** | 代码不出本机，只有 JSON-RPC 流量经加密隧道往返 |
| 3 | **双进程 + IPC 分工** | `bridge.js`（生命周期/UI/监督）与 `server.js`（协议/工具/策略）通过 IPC 解耦，各自可独立运行 |
| 4 | **四档审批模式** | turbo / review / default / auto，按"可撤销性"而非命令名字决定是否询问 |
| 5 | **多层安全边界** | 鉴权 → 路径牢笼（含 realpath 防链接逃逸）→ 命令正则策略 → 审批 → 回收站/快照兜底 |
| 6 | **强恢复能力** | MCP 服务器崩溃退避重启、隧道健康探测与重建、删除进回收站、写入留快照 |
| 7 | **为网页客户端调优的传输** | 2KB 预刷 Cloudflare 缓冲、SSE keepalive、长工具调用边执行边保活（规避 ~100s 超时） |
| 8 | **终端可视化** | 自绘 TUI 仪表盘 + Overview 面板：改动 diff 审查、文件存在性核验、进程列表与终端接管 |
| 9 | **上下文压缩** | 计量 Bridge 经手的工具流量，到阈值提示模型调用 `compact_context`，checkpoint 落盘、可 `resume_context` 续接 |
| 10 | **容器化加固** | 官方镜像非 root、只读根文件系统、cap drop ALL、资源限额、仅绑定宿主回环 |

### 1.3 现有架构

```
 AI 网页客户端 (Claude / ChatGPT / Gemini / DeepSeek)
        │  HTTPS  https://xxx.trycloudflare.com/mcp?token=...
        ▼
 Cloudflare 边缘 (quick tunnel / named tunnel)
        │  http://127.0.0.1:3000
        ▼
 ┌───────────────────────────── 本机 ─────────────────────────────┐
 │  bridge.js  (父进程：TUI、端口选择、隧道控制、服务器监督)          │
 │     ├─ spawn ──▶ secure-folder-mcp/server.js                   │
 │     │              stdio: ignore/pipe/pipe/ipc                  │
 │     │              └─ IPC: 审批 / 活动事件 / 快照 / 回滚 / 关机   │
 │     └─ spawn ──▶ cloudflared (隧道子进程)                        │
 │                                                                │
 │  磁盘状态：~/.bridge/{config.json, bin/, trash/, context/, logs/} │
 └────────────────────────────────────────────────────────────────┘
```

关键数据流：

- **工具调用**：AI → 隧道 → `POST /mcp` → `processJsonRpcMessage` → `handleToolCall` → 本地执行 → JSON 或 SSE 回包。
- **审批**：`server.js` 经 IPC 发 `approval-request` → `bridge.js` 仪表盘显示 → 用户 `Y/N` → IPC `approval-response`；90 秒无响应自动拒绝；无 IPC（容器/stdio）时一律拒绝。
- **活动事件**：文件变更、进程 start/output/exit 经 IPC 推给仪表盘，Overview 面板据此渲染。

### 1.4 现有功能清单

**工具（25 个 + 别名）**

| 类别 | 工具 |
|------|------|
| Shell / 进程 | `bash`、`pwsh`、`execute_command`、`jobs` / `manage_background_job`（start/status/logs/stop/list） |
| 文件读写 | `read` / `read_file`、`read_files`、`write` / `write_file`、`write_files`、`edit`、`edit_file`、`str_replace_editor`（view/create/str_replace/insert） |
| 删除与撤销 | `delete_file`（进回收站，可递归）、`revert_file`（弹快照） |
| 检索与信息 | `search_files`、`list_directory`、`get_file_info`、`get_current_project` |
| Git / 工程 | `git_diff`、`git_status`、`inspect_dependencies` |
| 计划 / 上下文 | `plan_mode` / `manage_plan`、`compact_context`、`resume_context` |
| 其他 | `select_project_folder`（可切换沙箱根）、`fetch_web_documentation`（SSRF 防护） |

**传输与端点**

| 端点 | 用途 |
|------|------|
| `GET /mcp`（`Accept: text/event-stream`） | 标准 SSE 传输，下发 `endpoint` 事件 + 15s ping |
| `GET /mcp` / `/` | 返回服务状态 JSON |
| `POST /mcp` | JSON-RPC 2.0；对接受 SSE 的 `tools/call` 返回事件流 |
| `POST /call` | 简化版工具调用（非 JSON-RPC） |
| `POST /api/set-directory` | 切换项目根 |
| `GET /api/status` | 健康探测（支持 `X-Bridge-Health-Probe` 静默探测） |
| `GET /openapi.json` | OpenAPI 3.1 描述 |
| stdio | 本地 MCP 客户端直连 |

**CLI**

`bridge [folder]`、`--mode=<turbo|review|default|auto>`、`--tunnel-health-interval <s>` / `--no-tunnel-health-check`、`bridge setup`（命名隧道）、`bridge rotate-token`。

**仪表盘快捷键**

`[C]` 复制 MCP URL、`[T]` 复制令牌、`[R]` 重建隧道、`[D]` 切换目录、`[L]` 实时日志、`[M]` 审批模式、`[S]` Overview、`[Y]/[N]` 审批、`[Q]` 退出。

### 1.5 现状评估结论

Bridge 的**产品闭环已经完整**，但它是围绕"单用户、单会话、前台 TUI"设计的。CodeMCP 需要把这些隐式假设显式化：多客户端、长时运行、重启后状态延续、无头部署、可审计合规。

---

## 2. 问题清单（为什么要新设计）

严重度：P0 = 正确性/安全；P1 = 健壮性/可运维；P2 = 体验/扩展。

| ID | 严重度 | 问题 | 证据（参考实现） | 对策（详见 §5） |
|----|--------|------|------------------|------------------|
| C1 | P0 | **URL 中的长期令牌**：`?token=` 会出现在 Cloudflare 日志、浏览器历史、Referer 中 | `bridge.js:3407`、`server.js:2786` | 增加会话令牌（短 TTL + scope），Bearer 头优先；query token 兼容但标记废弃 |
| C2 | P0 | **SSRF 的 DNS TOCTOU**：先 `lookup` 校验，再 `fetch` 重新解析，可被 DNS rebinding 绕过 | `server.js:912-922`、`2192` | 校验与连接使用同一次解析结果（自定义 `lookup` 钉住 IP） |
| C3 | P1 | **响应体全量读入再截断**：`response.text()` 先读完，`content-length` 缺失时无上限 | `server.js:2205-2207` | 流式读取 + 字节上限；限制压缩后大小 |
| C4 | P1 | **本机端口缺少 Origin/Host 校验**：任意网页可在用户浏览器中向 `127.0.0.1:3000` 发起请求，CORS 为 `*` | `server.js:2849-2851` | 环路绑定下校验 `Host`/`Origin` 白名单；CORS 可配置 |
| C5 | P1 | **客户端断开不取消工具**：仅记录 `[CLIENT-ABORT]`，前台命令继续跑到超时 | `server.js:3117-3122`、`1744` | 实现 `notifications/cancelled` + 断连取消（可配置） |
| C6 | P1 | **协议会话缺失**：不返回 `Mcp-Session-Id`，不支持 `DELETE` 终止，忽略 `MCP-Protocol-Version`，并原样回显客户端版本 | `server.js:2654-2656`、`3079-3180` | 对齐 MCP Streamable HTTP（见 §5.1） |
| C7 | P1 | **撤销快照与改动日志在内存**：服务器重启即丢失；`write_files` 中途失败只回滚本次批次 | `server.js:941-965`、`365-426` | 内容寻址快照落盘 + WAL journal |
| C8 | P1 | **无审批时的静默拒绝**：容器/stdio 下需要审批的操作一律失败，无法声明式放行 | `server.js:635-638` | 策略文件 / Webhook 审批通道 |
| C9 | P1 | **`tools/list` 无分页、无能力过滤**：`--disable-shell` 下 shell 工具仍出现在列表，调用时才报错 | `server.js:2683-2685`、`1738` | 按配置过滤 + cursor 分页 |
| C10 | P2 | **命令策略是正则黑名单**：可被脚本文件绕过；作者在注释中已承认 | `server.js:131-138` | 保留黑名单快速拦截，叠加结构化策略与可选 OS 隔离 |
| C11 | P2 | **文档与实现不一致**：`execute_command` 描述默认 30s/最大 60s，实现为默认 60s、夹取 5–180s | `server.js:1087` vs `1744` | 统一常量并生成文档 |
| C12 | P2 | **并发与背压缺失**：无每连接并发上限、无请求队列；SSE 写失败处理较粗 | `server.js:2809-3198` | 令牌桶 + 429 + 有界队列 |
| C13 | P2 | **无结构化审计/指标**：日志是文本行，token 靠字符串替换脱敏 | `server.js:742-755` | JSONL 审计 + `/metrics` + 关联 ID |
| C14 | P2 | **单文件巨石**：`server.js` 3.2k 行、`bridge.js` 4.3k 行 | `wc -l` | 模块化拆分（保持零依赖） |

---

## 3. 设计目标与非目标

### 目标

1. **G1 协议合规**：同时满足 MCP Streamable HTTP（现代客户端）与旧版 SSE/stdio（兼容），通过官方 Inspector 和主流客户端互操作测试。
2. **G2 状态可延续**：插件/工具执行、审批、快照、审计在进程重启后可恢复；重复启动无副作用。
3. **G3 安全默认**：默认配置下，令牌不暴露于 URL、私网不可达、环路端口不可被浏览器跨源滥用、危险命令默认拒绝。
4. **G4 可无头部署**：容器/CI 中通过策略文件或 Webhook 完成审批；提供 `/healthz`、`/metrics`。
5. **G5 零依赖不变**：运行时无第三方包；可选能力（PTY、OS 沙箱）以插件形式按需引入。
6. **G6 向后兼容**：现有端点、配置、令牌、CLI 行为保持可用一个主版本。

### 非目标

- 不做云端多租户托管；不做 IDE 插件；不做模型推理。
- 不承诺 OS 级强隔离（文档明确"尽力而为 + 纵深防御"）。
- 不内置真实 PTY（作为可选插件，见 §5.10）。

---

## 4. 总体架构

### 4.1 分层

```
┌──────────────────────────────────────────────────────────────┐
│ 接入层  Quick Tunnel / Named Tunnel / stdio / 直连 HTTP        │
├──────────────────────────────────────────────────────────────┤
│ 协议层  JSON-RPC 2.0 · MCP Streamable HTTP · SSE · pagination │
│         session · cancellation · version negotiation          │
├──────────────────────────────────────────────────────────────┤
│ 安全层  鉴权(scope/TTL) · Origin/Host · 限流 · 审批策略引擎     │
├──────────────────────────────────────────────────────────────┤
│ 工具层  工具注册表(能力过滤) · 参数校验 · 执行器 · 分页         │
├──────────────────────────────────────────────────────────────┤
│ 沙箱层  路径牢笼 · 命令策略 · SSRF 防护 · 资源限额 · 回收站     │
├──────────────────────────────────────────────────────────────┤
│ 状态层  Journal(WAL) · 快照存储 · 审计日志 · checkpoint         │
├──────────────────────────────────────────────────────────────┤
│ 运行层  进程监督 · 隧道状态机 · 健康检查 · TUI / 无头模式       │
└──────────────────────────────────────────────────────────────┘
```

### 4.2 进程模型（沿用並增强）

- **默认**：`codemcp.js`（父）监督 `server.js`（MCP）与 `cloudflared`，IPC 传审批与事件。
- **无头**：直接运行 `server.js --http`，不依赖父进程；审批走策略文件/Webhook；活动事件写入 journal 而非仪表盘。
- **stdio**：纯 MCP 客户端模式，无隧道、无审批界面（策略文件生效）。

### 4.3 设计原则

1. **默认拒绝**：未显式允许的命令、未绑定 scope 的令牌、无法判定的路径，一律拒绝。
2. **可撤销优先**：能进回收站/留快照的操作，优先于直接询问。
3. **一处决策**：审批判定集中在一个 `decide(kind, meta)`，避免散落的 if。
4. **可观测**：每个请求有 `request_id`，每个状态变更落 journal。
5. **失败安全**：任何新机制失败时退化为"更严格"的行为，而非更宽松。

---

## 5. 详细设计（完善后内容）

### 5.1 协议层：MCP Streamable HTTP 合规

以 MCP 2025-06-18 规范为基准（实现时逐条对照官方文档），同时保留旧版 SSE 兼容。

**端点语义**

| 方法 | 路径 | 新行为 |
|------|------|--------|
| `POST /mcp` | JSON-RPC 请求 | `initialize` 成功时在响应头返回 `Mcp-Session-Id`（随机 UUID）；后续请求必须携带，否则 404/400 |
| `GET /mcp` | `Accept: text/event-stream` | 服务端主动消息流（通知、进度）；校验 session |
| `DELETE /mcp` | 终止会话 | 清理该会话的 SSE、进行中的工具（按策略取消）、内存态 |
| 其余 | | 保持现有端点，标记为 legacy |

**版本协商**

- `initialize` 中从服务端支持的版本列表（如 `2025-06-18`、`2025-03-26`、`2024-11-05`）中**选择**一个返回，而不是原样回显。
- 后续请求校验 `MCP-Protocol-Version` 头；不匹配返回 400 并附支持的版本。

**SSE 保活（保留 Bridge 的工程细节）**

- 建连即写 2KB 空白注释以冲刷 Cloudflare 代理缓冲。
- 15s `: keepalive` 心跳；对长 `tools/call` 用 SSE 正文流式响应，避免 ~100s 网关超时。
- 区分"客户端断开"与"正常结束"，断开时记录 `request_id` 并按取消策略处理。

**取消与超时**

```
工具调用生命周期：
  received ──▶ queued ──▶ running ──▶ completed
                  │           │
                  │           ├── notifications/cancelled ──▶ cancelling ──▶ killed
                  │           └── client_disconnect ──▶ (策略: cancel|detach)
                  └── timeout(queue) ──▶ rejected(429/504)
```

- 维护 `requestId -> AbortController` 映射；收到 `notifications/cancelled` 立即 `killProcessTree` 并返回取消结果。
- 断连默认**取消前台命令**、**保留后台 job**；可用 `BRIDGE_CANCEL_ON_DISCONNECT=0` 改为 detach。
- 超时统一常量：`DEFAULT_CMD_TIMEOUT_S=60`、`MAX_CMD_TIMEOUT_S=180`，由 schema 生成文档，消除 C11。

**分页与能力过滤**

- `tools/list` 支持 `cursor` + `pageSize`（默认 50），返回 `nextCursor`。
- 启动参数 `--disable-shell`、`--read-only`、`--deny-tools=a,b` 直接**过滤注册表**，未启用工具不出现在列表、不可调用。
- `prompts/list` 同理。

### 5.2 鉴权与授权

**令牌模型（三级）**

| 层级 | 形态 | 生命周期 | 用途 |
|------|------|----------|------|
| 根令牌 root | 24 字节 hex，存 `~/.bridge/config.json`（0600） | 长期，`rotate-token` 轮换 | 仅用于换取会话令牌、管理操作 |
| 会话令牌 session | `POST /auth/session`（Bearer root）签发 | 默认 15 分钟，可续期 | 工具调用 |
| URL 令牌 legacy | `?token=` | 同根令牌 | 兼容旧客户端，**默认禁用**，需 `--allow-url-token` 开启 |

**Scope**

`fs:read`、`fs:write`、`shell:exec`、`jobs`、`git`、`context`、`admin`。会话令牌创建时声明，工具注册表标注所需 scope，调用时校验；缺省全部授予（单用户场景），可配置收紧。

**传输规则**

- 优先 `Authorization: Bearer`；其次 `X-Bridge-Token`；`?token=` 仅在显式开启时接受。
- 常量时间比较（保留现有 `timingSafeEqual`）。
- 所有日志/审计中对令牌做**结构化脱敏**（按键名，而非字符串替换）。

**Origin / Host 防浏览器滥用（C4）**

- 绑定环路地址时，校验 `Host` 为 `127.0.0.1|localhost|<显式白名单>`；校验 `Origin`（若存在）属于白名单，否则 403。
- CORS 默认只允许预配置来源（网页 AI 客户端走隧道，不依赖 CORS；开发工具可配置 `*`）。
- 提供 `--trust-proxy` 开关决定是否信任 `X-Forwarded-*`（默认只信任来自环路的转发头）。

### 5.3 沙箱与安全

**路径牢笼（保留并强化 C7 相关）**

- 沿用 `path.resolve + relative` + 最近存在祖先 `realpathSync`。
- 额外对**大小写不敏感文件系统**（Windows/macOS）做归一化比较，防止 `..%2f`、UNC 路径、8.3 短名绕过。
- 新增 `resolveWithin(root, p, {mustExist, allowCreate})` 单一入口，所有工具必须经它；禁止各工具自行拼路径。

**命令策略引擎 v2（C10）**

三层判定，开销从低到高：

1. **快速黑名单**（保留现有正则）：磁盘/关机/提权/注册表/安全设置/管道下载执行/base64 直通、fork bomb、系统目录写入。
2. **结构化风险判定**：按 `; | && ||` 与引号切段；识别"删除/写入/网络下载/git 破坏性"动词与目标；对目标做项目内/外、可重建性判断（沿用 `isRegenerableDelete`）；对**无法解析**的段（如 `eval`、动态拼接）标记为高风险，要求确认。
3. **执行期隔离（可选）**：
   - **环境清洗**：执行前剔除 `AWS_*`、`GITHUB_TOKEN`、`NPM_TOKEN`、`*_SECRET*` 等变量（可配置保留列表）。
   - **资源限额**：Unix 下 `ulimit`（CPU/内存/文件大小/进程数）；Windows 下 Job Object（或至少 `taskkill /T` 兜底）。
   - **OS 沙箱插件**：Linux `bwrap`、macOS `sandbox-exec`、可选容器；作为可选 profile，不引入运行时依赖。
   - **网络开关**：`BRIDGE_SHELL_NETWORK=none` 时在 Linux user/net namespace 中执行（需要权限时降级并提示）。

**策略文件（声明式 allowlist）**

```yaml
# ~/.bridge/policy.yaml
shell:
  default: ask          # allow | ask | deny
  allow:
    - "npm test"
    - "npm run lint"
    - "pytest*"
    - "git status"
    - "git diff*"
  deny:
    - "curl*"
    - "* > /etc/*"
fs:
  allowWrite: ["src/**", "tests/**", "*.md"]
  denyWrite: [".git/**", "**/*.env*"]
network:
  fetchAllowHosts: ["docs.python.org", "*.github.com"]
```

- 策略在启动时编译为正则/前缀匹配表；无法匹配时回退到内置规则。
- 与审批模式叠加：`deny` 永远拒绝，`allow` 跳过询问，`ask` 按模式决定。

**SSRF v2（C2/C3）**

- **单次解析 + IP 钉住**：用 `http/https.request` 的 `lookup` 选项把连接固定到已校验的 IP；TLS 仍用原主机名做 SNI/证书校验。
- 每次重定向重新校验并钉住；上限 5 跳；仅允许 `https:` 且端口 443。
- **流式读取**：`Content-Length` 预检 + 实际读取上限 5MB；对 `Content-Encoding` 解压后的字节数同样设限；超限即 abort。
- 拒绝 URL 内嵌凭据；拒绝 `localhost/.local/.internal` 及私网/链路本地/CGNAT/IPv6 特殊段。

**资源限额（C12）**

| 维度 | 默认值 | 行为 |
|------|--------|------|
| 请求体 | 20 MB | 413 |
| 单文件读取 | 2 MB | 截断并标注 |
| 命令输出缓冲 | 4 MB/流 | 截断并标注 |
| 并发工具调用 | 每会话 4 / 全局 32 | 有界队列，满则 429 |
| 后台 job | 8 | 超限报错 |
| SSE 连接 | 每会话 1 | 多余拒绝 |
| 搜索扫描 | 5000 文件 / 40 命中 | 截断并标注 |

### 5.4 状态层：Journal、快照、审计

**Journal（WAL，C7）**

- 路径：`~/.bridge/journal/<project-hash>/YYYY-MM-DD.jsonl`。
- 事件：`tool-call`（name/args 摘要/result 摘要/耗时/request_id）、`file-change`（op/path/±行数/tool）、`approval`（decision/原因）、`project-switch`、`lifecycle`（server/tunnel）。
- 写入策略：追加 + 定期 `fsync`；单文件 10MB 轮转；只追加不改写。
- 用途：Overview 面板重启后重建、审计、故障复盘；敏感参数（命令内容可选）按配置裁剪。

**快照存储**

- 内容寻址：`~/.bridge/snapshots/<project-hash>/<sha256>/`，保留引用计数（每个文件最近 N 个版本）。
- 全局预算（如 512MB）LRU 淘汰；跨进程重启可用；`revert_file` 从磁盘读，内存只做缓存。
- 删除仍进 `~/.bridge/trash`（现有设计保留）。

**审计与指标（C13）**

- `/audit`（需 `admin` scope）：分页查询 journal。
- `/metrics`（Prometheus 文本）：请求数/延迟直方图、工具调用计数、审批计数、隧道状态、内存。
- 每个响应携带 `X-Request-Id`；日志行含同一 ID。

### 5.5 审批：无头模式（C8）

审批引擎抽象为 `ApprovalProvider`，按配置选择：

| Provider | 场景 | 行为 |
|----------|------|------|
| `dashboard` | 默认（TUI） | 现有 IPC 流程，90s 超时拒绝 |
| `policy` | 容器/CI | 读 `policy.yaml`：`allow` 放行、`deny` 拒绝、`ask` 拒绝并返回明确理由 |
| `webhook` | 有外部审批系统 | POST 签名事件，等待回调（可配置超时） |
| `deny-all` | 最严格 | 一律拒绝（等价现状的容器行为） |

- 超时语义统一：`ask` 超时 = 拒绝；结果写入 journal；工具错误信息明确"未获批准，请勿重试"。
- 审批粒度保留"一次工具调用一次授权"，但 `write_files` 等批量操作合并为一次。

### 5.6 隧道与自愈（保留 + 小改进）

Bridge 的 `tunnel-manager` 设计成熟，直接沿用：

- 生成号 `currentGeneration` 防止旧子进程事件污染新状态。
- 快速隧道：30s 健康探测、15s 宽限、连续 2 次失败后**先探测本地服务**再判定隧道故障。
- 命名隧道：匹配 `Registered tunnel connection`，超时兜底。
- 指数退避 1s→30s；健康 60s 重置；URL 分配 25s 超时；SIGTERM→2.5s→SIGKILL。

改进项：

1. `BRIDGE_TUNNEL_MODE=none|quick|named` 显式配置，减少"有 token 就命名隧道"的隐式行为。
2. 隧道就绪/断开时可选触发 `BRIDGE_TUNNEL_WEBHOOK`，便于无头环境获知新 URL。
3. 健康探测结果带状态码与耗时写入指标。

### 5.7 上下文压缩 v2

保留 Bridge 的机制（60%/85% 阈值、`compact_context`/`resume_context`、60 分钟空闲重置），改进：

1. **按客户端计量**：以 `clientInfo` + 会话 ID 为键，避免同一 Bridge 服务不同聊天时计量串扰。
2. **checkpoint 索引**：在项目目录之外维护 `index.json`（id、时间、标题、token 概览），`resume_context list=true` 直接读索引。
3. **可配置估算器**：默认 4 字符/token；允许注入更精确的估算函数（不引入依赖）。
4. **压缩前强制落 journal**，保证 checkpoint 与变更日志一致。

### 5.8 可观测性

- **日志**：`~/.bridge/logs/` 下按类别拆分：`http.ndjson`、`tool.ndjson`、`tunnel.ndjson`、`audit.ndjson`；统一 `request_id`。
- **健康**：`GET /healthz`（轻量，不含工具调用）、`GET /api/status`（详细，需鉴权）。
- **启动自检**：二进制完整性、配置校验、端口占用诊断（沿用现有"只清理自家残留 server"的逻辑）。

### 5.9 部署与容器

保留现有加固（非 root、只读根、cap drop、限额、回环发布），新增：

- `HEALTHCHECK` 指向 `/healthz`。
- 挂载只读的策略文件 `BRIDGE_APPROVAL_POLICY=/etc/codemcp/policy.yaml`。
- 可选 `security_opt: seccomp=<profile>`。
- 明确容器内禁用 TUI、启用 `policy` 审批 Provider。

### 5.10 工具契约（改进与新增）

**契约统一**

- 所有路径参数经 `resolveWithin`；所有输出有显式大小上限与截断标记。
- 输入 schema 用 JSON Schema 描述，服务端做轻量校验（类型/枚举/必填），错误信息指向字段。
- 版本化：`serverInfo.version` + 工具级 `x-codemcp-since`。

**新增工具**

| 工具 | 作用 | 备注 |
|------|------|------|
| `apply_patch` | 以 unified diff / V4A 风格补丁批量修改 | 比多次 `edit_file` 更省往返；失败整体回滚 |
| `read_file` 支持 `encoding: base64` | 读取二进制（限容） | 与 `write_file` 的 base64 对称 |
| `git_log` | 最近提交、作者、时间 | 只读 |
| `git_commit` | 暂存并提交 | 需审批，展示 diff 摘要 |
| `list_directory` 分页 | `cursor` + `limit` | 大目录可用 |
| `search_files` 增强 | 可选正则、大小写、遵守 `.gitignore` | 保留现有上限 |
| `get_capabilities` | 返回启用的工具、限额、模式 | 让客户端自适应 |

**已有工具改进**

- `execute_command`：统一超时常量；返回结构化 `{exitCode, signal, stdout, stderr, timedOut}` 摘要 + 原始文本。
- `jobs logs`：支持 `since`/`tail`，避免重复拉全量。
- `select_project_folder`：切换后 journal 记录；撤销历史保留（现有设计）。

### 5.11 模块化（C14）

保持零依赖，但按职责拆分：

```
codemcp/
  bin/codemcp.js              # CLI 入口
  src/
    cli/                      # 参数解析、TUI、setup/rotate-token
    supervisor/               # server 与 tunnel 子进程管理
    protocol/                 # JSON-RPC、HTTP、SSE、session、pagination
    auth/                     # 令牌、scope、Origin/Host
    tools/                    # 注册表 + 每类工具一个文件
    sandbox/                  # path、command-policy、ssrf、limits
    state/                    # journal、snapshots、audit、context
    tunnel/                   # 现有 tunnel-manager 迁入
  test/                       # node:test
```

---

## 6. 工具规格总表（目标态）

| 名称 | 只读 | 破坏性 | 需要 scope | 审批（default 模式） |
|------|------|--------|-----------|----------------------|
| `read_file` / `read_files` | 是 | 否 | `fs:read` | 否 |
| `list_directory` / `get_file_info` / `search_files` | 是 | 否 | `fs:read` | 否 |
| `get_current_project` / `get_capabilities` | 是 | 否 | `fs:read` | 否 |
| `git_status` / `git_diff` / `git_log` / `inspect_dependencies` | 是 | 否 | `git`/`fs:read` | 否 |
| `fetch_web_documentation` | 是 | 否 | `fs:read` | 否（受 SSRF 策略约束） |
| `write_file` / `write_files` / `edit` / `edit_file` / `str_replace_editor` / `apply_patch` | 否 | 否（可撤销） | `fs:write` | 否 |
| `revert_file` | 否 | 否 | `fs:write` | 否 |
| `delete_file` | 否 | 是 | `fs:write` | 是（进回收站） |
| `execute_command` / `bash` / `pwsh` | 否 | 视命令 | `shell:exec` | 视命令 |
| `jobs` / `manage_background_job` | 否 | 视命令 | `jobs` | 视命令 |
| `git_commit` | 否 | 是 | `git` + `shell:exec` | 是 |
| `select_project_folder` | 否 | 是 | `fs:write` | 是（新目录） |
| `plan_mode` / `manage_plan` | 否 | 否 | — | 否 |
| `compact_context` / `resume_context` | 否/是 | 否 | `context` | 否 |

---

## 7. 兼容性与迁移

- **端点**：`/mcp`、`/call`、`/api/status`、`/api/set-directory`、`/openapi.json` 全部保留；新增 `/healthz`、`/metrics`、`/audit`、`/auth/session`。
- **令牌**：现有根令牌继续有效；URL 令牌默认关闭，但 `--allow-url-token` 可恢复旧行为。
- **配置**：`~/.bridge/config.json` 读取兼容，新增字段写入 `config.v2.json`（首次启动时迁移，保留旧文件）。
- **CLI**：现有子命令与参数不变；新增 `--tunnel-mode`、`--approval-provider`、`--policy`。
- **客户端**：旧 SSE 客户端继续工作；新客户端获得 session/分页/取消能力。
- **语义变更**（需在 release notes 标注）：断连取消前台命令成为默认；无头模式需要策略文件才能执行需审批操作。

---

## 8. 测试策略

| 层级 | 内容 |
|------|------|
| 单元 | 路径解析（`..`、UNC、短名、大小写、symlink、不存在文件）、命令策略表驱动、diff 计数、令牌 scope、策略文件编译 |
| 契约 | JSON-RPC 黄金文件；官方 MCP Inspector；`initialize` 版本协商；`tools/list` 分页；`DELETE /mcp` |
| 集成 | 本地起 server + 假 cloudflared（模拟 ready 行与退出）；审批 dashboard/policy/webhook 三种 Provider；SSE 长调用保活 |
| 安全 | SSRF 测试服务器（私网、重定向、DNS 重绑定模拟、压缩炸弹）；浏览器 Origin 滥用模拟；`.git` 写入拒绝；回收站恢复 |
| 故障注入 | server 崩溃重启、隧道中途断开、客户端断连、journal 写失败降级 |
| 负载 | 100 并发工具调用、10MB 以上输出截断、内存上限验证 |
| 回归 | 保留并扩充现有 `test_*.js`：host 绑定、Docker、上下文、活动事件、批输入、命令策略、cloudflared、tunnel |

验收口径：所有 P0/P1 问题有对应测试；Docker 集成测试通过；MCP Inspector 无协议错误。

---

## 9. 里程碑

| 阶段 | 范围 | 验收标准 |
|------|------|----------|
| **M1 协议与安全加固** | §5.1、§5.2、C1–C4、C6、C9、C11 | Inspector 通过；URL 令牌默认关闭；Origin 滥用被拒；SSRF 测试全绿 |
| **M2 状态持久化** | §5.4、C7；取消 C5 | 重启后 Overview 可重建；`revert_file` 跨重启可用；断连取消生效 |
| **M3 无头与可观测** | §5.5、§5.8、C8、C13 | 容器中策略放行/拒绝正确；`/metrics`、`/audit` 可用；request_id 全链路 |
| **M4 工具扩展** | §5.10、`apply_patch`、`git_commit`、分页 | 客户端可通过 `get_capabilities` 自适应；新工具测试覆盖 |
| **M5 结构化与隔离** | §5.3 命令引擎 v2、§5.11 模块化、可选 OS 沙箱 | 策略文件生效；模块拆分后零依赖、测试通过 |

---

## 10. 风险与取舍

| 风险 | 影响 | 缓解 |
|------|------|------|
| 会话令牌要求破坏旧客户端 | 连接失败 | URL 令牌保留开关；迁移期双支持；release 通知 |
| Origin/Host 校验误伤反向代理 | 403 | `--trusted-hosts` / `--trust-proxy` 配置；文档给出隧道场景示例 |
| DNS 钉住影响 CDN/SNI | 下载/抓取失败 | 只对用户主动发起的 fetch 生效；保留回退开关 |
| OS 沙箱需要额外权限 | 容器内不可用 | 探测后降级并明确日志；不阻塞主流程 |
| journal 持续写入影响性能 | 磁盘 I/O、隐私 | 可配置裁剪参数、轮转、可选关闭；默认只记录元数据 |
| 命令策略增强误报 | 正常命令被要求确认 | 策略文件可显式 allow；保留"确认而非拒绝"的分级 |
| 模块化重写引入回归 | 稳定性下降 | 先抽接口再搬迁；用现有测试做黄金回归；逐模块切换 |
| 快照落盘带来隐私风险 | 磁盘留存源码 | 内容寻址 + 预算 LRU；位于 `~/.bridge` 而非项目内；文档说明 |

---

## 附录 A：配置项（目标态）

| 变量 / 参数 | 默认 | 说明 |
|-------------|------|------|
| `BRIDGE_TOKEN` | 自动生成 | 根令牌 |
| `BRIDGE_HOST` | `127.0.0.1` | 监听地址 |
| `BRIDGE_PORT` | `3000`（quick 可 3001–3020） | 监听端口 |
| `BRIDGE_TUNNEL_MODE` | `quick` | `none`/`quick`/`named` |
| `BRIDGE_TUNNEL_HEALTH_INTERVAL_MS` | `30000` | 0 关闭 |
| `BRIDGE_TUNNEL_WEBHOOK` | 空 | 隧道就绪/断开回调 |
| `BRIDGE_APPROVAL_PROVIDER` | `dashboard` | `dashboard`/`policy`/`webhook`/`deny-all` |
| `BRIDGE_APPROVAL_POLICY` | 空 | 策略文件路径 |
| `BRIDGE_ALLOW_URL_TOKEN` | `0` | 是否接受 `?token=` |
| `BRIDGE_TRUSTED_ORIGINS` | 空 | CORS/Origin 白名单 |
| `BRIDGE_CANCEL_ON_DISCONNECT` | `1` | 断连取消前台命令 |
| `BRIDGE_CONTEXT_BUDGET` | `100000` | 工具流量预算（token） |
| `BRIDGE_CONTEXT_IDLE_RESET_MIN` | `60` | 空闲重置 |
| `BRIDGE_CONTEXT_DIR` | `~/.bridge/context` | checkpoint 目录 |
| `BRIDGE_SNAPSHOT_DIR` | `~/.bridge/snapshots` | 快照目录 |
| `BRIDGE_JOURNAL_DIR` | `~/.bridge/journal` | journal 目录 |
| `BRIDGE_AUDIT_LEVEL` | `meta` | `off`/`meta`/`full` |

## 附录 B：磁盘布局（目标态）

```
~/.bridge/
  config.json          # v1（兼容）
  config.v2.json       # 新配置
  policy.yaml          # 可选策略
  bin/                 # cloudflared
  trash/<ts>/<proj>/   # 删除回收站
  snapshots/<hash>/    # 内容寻址快照
  journal/<hash>/      # 按日 JSONL
  context/<hash>/      # 压缩 checkpoint + index.json
  logs/                # http/tool/tunnel/audit ndjson
```
