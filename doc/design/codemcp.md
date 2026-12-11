# CodeMCP 技术设计方案（Linux 定稿版）

> **文档状态**：Final v1.0 · **日期**：2026-12-11 · **目标平台**：Linux（x86_64 / arm64）· **运行环境**：Node.js 22+ LTS（零运行时第三方依赖）

---

## 1. 定位、目标与非目标

### 1.1 一句话定位

**CodeMCP** 是一个运行在 Linux 上的单进程、无头、零依赖 MCP 服务器，将启动时锁定的**单一本地代码目录**以安全、协议合规的方式暴露给本地或远程 AI 客户端，提供精准的文件读写、代码检索、Git 探查与沙箱化命令执行能力。

### 1.2 核心设计目标

1. **协议合规**：原生实现 MCP `2025-06-18`（向下兼容 `2025-03-26`）的 **Streamable HTTP** 与 **stdio** 传输，支持 Tool Annotations、取消通知与能力过滤，通过官方 MCP Inspector 验收。
2. **默认强隔离**：根目录启动即固化不可变；Shell 执行默认经 Linux **Bubblewrap（`bwrap`）** 进行挂载、网络与进程命名空间隔离，不依赖易绕过的正则黑名单兜底。
3. **无头优先与极简运维**：单进程直接对接 `systemd` / 容器与既有网络接入（SSH 端口转发、WireGuard、Tailscale、Nginx），零运行时外部 npm 包，核心代码控制在 2000–3000 行内。
4. **并发正确性**：文件变更提供基于内容哈希的乐观锁（CAS），子进程采用独立进程组（PGID）可靠收割，所有输出与并发均设有硬上限。
5. **可审计**：全链路 `request_id` 贯穿，所有工具调用与文件变更以结构化 JSONL 落盘或输出至 `journald`。

### 1.3 明确非目标（已裁剪项）

* **不跨平台**：不支持 Windows（无 `pwsh`、UNC、8.3 短名、Job Object）与 macOS（无 `sandbox-exec`）。
* **不内置隧道与 TUI**：移除 `cloudflared` 托管、双进程监督及 4000 行级 TUI 仪表盘；外网暴露交由反向代理或私有隧道完成。
* **不做运行时切换目录**：永久移除 `select_project_folder` 与 `/api/set-directory`，消除越权扩展攻击面。
* **不造非标鉴权与监控体系**：移除私有 `/auth/session` 换票、7 级 Scope、`?token=` URL 令牌、`/metrics` 与 `/audit` 查询接口。
* **不越权承担 Host 职责**：移除 `plan_mode`、`compact_context`、`resume_context` 及与代码目录无关的 `fetch_web_documentation`（彻底消除 SSRF 攻击面）。
* **不手写类 Git 存储**：移除内容寻址快照（SHA256 + 引用计数 + LRU），代码变更回溯依托 Git，非 Git 目录按需提供极简备份。

---

## 2. 总体架构与部署模型

### 2.1 分层架构

| 层级 | 核心职责 | 关键实现约束 |
| --- | --- | --- |
| **接入层** | `stdio` 管道 / HTTP 监听（默认 `127.0.0.1`） | 仅暴露 `/mcp` 与 `/healthz`；支持外置反代与 `--trust-proxy` |
| **安全边界层** | Bearer 鉴权、`Host`/`Origin` 校验、并发令牌桶 | `timingSafeEqual`；默认拒绝跨源浏览器直连 |
| **协议层** | JSON-RPC 2.0、Streamable HTTP、SSE 保活、版本协商、取消 | 支持无状态/有状态会话；`tools/list` 携带 Tool Annotations |
| **工具层** | 9 个正交工具注册、JSON Schema 校验、并发调度 | 按启动参数静态裁剪注册表；未启用工具不可见、不可调用 |
| **执行与沙箱层** | 路径牢笼、乐观锁、`bwrap` 沙箱、`rg`/`git` 调用、PGID 收割 | 路径唯一入口 + `O_NOFOLLOW`；`execFile` 数组传参杜绝命令注入 |
| **策略与审计层** | `policy.json` 静态规则判定、JSONL 审计流 | 原生 `JSON.parse`；按键名做结构化脱敏 |

### 2.2 部署形态

* **本地直连（`stdio`）**：由本地 Agent CLI 或 IDE 直接拉起 `codemcp --root /path/to/repo --stdio`，无监听端口，零鉴权开销。
* **无头服务（HTTP + `systemd`）**：作为常驻服务监听 `127.0.0.1:38080`（或 Unix Domain Socket），由 `systemd` 负责进程守护、崩溃重启与 `journald` 日志采集；远程访问经 WireGuard / Tailscale / SSH 隧道 / HTTPS 反代进入。
* **容器部署**：非 root 用户运行，目标代码目录 bind-mount 为唯一可写卷，容器内如受限无法启用 `userns` 则依赖容器级只读根与网络隔离策略。

### 2.3 模块化目录结构

```text
codemcp/
├── bin/
│   └── codemcp.js              # CLI 入口、参数解析、信号处理（SIGINT/SIGTERM/SIGHUP）
├── src/
│   ├── config.js               # 配置合并（CLI > ENV > policy.json）、不可变 ROOT 解析
│   ├── transport/
│   │   ├── stdio.js            # 行分隔 JSON-RPC stdio 传输
│   │   └── http.js             # Streamable HTTP、SSE 保活、Origin/Host、Bearer 鉴权
│   ├── protocol/
│   │   ├── router.js           # JSON-RPC 2.0 分发、版本协商、session 管理
│   │   ├── cancellation.js     # requestId -> AbortController 映射与取消联动
│   │   └── limiter.js          # 并发计数、有界队列、429 背压
│   ├── sandbox/
│   │   ├── path-jail.js        # resolveWithin、realpath 校验、O_NOFOLLOW 安全打开
│   │   ├── bwrap.js            # Linux Bubblewrap 参数构建与环境清洗
│   │   ├── process-group.js    # detached PGID 启动、超时/取消整组 SIGKILL、流截断
│   │   └── policy.js           # policy.json 编译与写入/命令判定
│   ├── tools/
│   │   ├── registry.js         # 工具注册、能力过滤、Schema 校验、Tool Annotations
│   │   ├── fs-read.js          # read_file、list_directory
│   │   ├── fs-write.js         # edit_file、write_file、delete_file（含乐观锁）
│   │   ├── search.js           # search_files（优先 rg / git grep）
│   │   ├── exec.js             # exec_command、manage_job
│   │   └── git.js              # git_inspect（status / diff / log）
│   └── audit/
│       └── logger.js           # request_id 关联、结构化脱敏、按日轮转 JSONL
└── test/                       # 基于 node:test 的单元、契约、安全与并发测试

```

---

## 3. 协议层设计（MCP Streamable HTTP + stdio）

### 3.1 HTTP 端点定义

| 方法与路径 | 行为与语义 |
| --- | --- |
| `POST /mcp` | 接收 JSON-RPC 2.0 请求与通知。短调用直接返回 `application/json`；对声明 `Accept: text/event-stream` 且为长耗时的 `tools/call`，切换为 SSE 流式响应，规避反向代理/网关超时。 |
| `GET /mcp` | 在有状态模式下建立服务端到客户端的 SSE 通知通道（发送进度/日志通知）；无状态模式下返回 `405 Method Not Allowed`。 |
| `DELETE /mcp` | 终止指定 `Mcp-Session-Id` 会话，关闭关联 SSE 流并按策略终止该会话名下的前台任务。 |
| `GET /healthz` | 无需鉴权的极简探针，仅返回 `{"status":"ok","sandbox":"bwrap"}`（不泄露路径、令牌或工具信息）。 |

### 3.2 版本协商与会话模式

* **版本协商**：`initialize` 请求时，服务端从自身支持列表（`["2025-06-18", "2025-03-26"]`）中选定最高兼容版本返回，不再盲目回显客户端字段。后续 HTTP 请求校验 `MCP-Protocol-Version` 请求头，不兼容时返回 `400 Bad Request` 并附支持列表。
* **会话双模（解决重启脆弱性）**：
* **无状态模式（默认推荐，`--session-mode=stateless`）**：不强制校验 `Mcp-Session-Id`，服务重启后客户端无需重新握手即可继续调用工具（后台 job 列表仍按进程生命周期维护，重启后明确返回 `job_not_found`）。
* **有状态模式（`--session-mode=stateful`）**：`initialize` 返回随机 UUID 的 `Mcp-Session-Id` 并维护会话与 SSE 映射；当收到未知或过期 session ID 时按规范返回 `404 Not Found`，驱动客户端自动重新 `initialize`。



### 3.3 SSE 保活与取消机制

* **代理缓冲穿透与保活**：SSE 建连后立即写入 2KB 注释填充冲刷代理缓冲；每 15 秒发送 `: keepalive\n\n`。
* **统一取消链路**：每个进入执行态的 `tools/call` 绑定 `requestId -> AbortController`。以下任一事件触发立即中止：
1. 客户端发送 `notifications/cancelled`。
2. HTTP 请求连接意外中断（默认取消前台命令、保留已转入后台的 `manage_job` 任务；可通过 `--no-cancel-on-disconnect` 改为 detach）。
3. 命令达到超时上限。



### 3.4 能力过滤、分页与 Tool Annotations

* **原生元数据标注**：放弃自造 `get_capabilities` 工具，所有工具在 `tools/list` 中标准声明 MCP `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`），供客户端自动决策展示与人工确认。
* **静态注册表裁剪**：启动参数 `--read-only`（禁用所有写入与执行工具）、`--disable-shell`（禁用 `exec_command` 与 `manage_job`）、`--deny-tools=a,b` 在启动时直接从注册表剔除目标工具，确保既不出现在 `tools/list`，也无法被直接调用。
* **分页**：`tools/list` 支持 `cursor` 参数（尽管核心工具仅 9 个，保留标准游标协议以保证完全合规）。

---

## 4. 安全与沙箱隔离设计

### 4.1 接入鉴权与浏览器跨源防护

* **静态高熵 Bearer 鉴权**：HTTP 模式下强制校验 `Authorization: Bearer <token>`（支持 `SIGHUP` 热加载新令牌实现零停机轮换）。令牌最低 32 字节加密随机 hex，存储文件权限强制检查为 `0600`；使用 `crypto.timingSafeEqual` 比对。彻底不支持 URL query 传令牌。
* **`Host` / `Origin` 防 DNS 重绑定与跨源滥用**：
* 默认仅监听 `127.0.0.1`。校验 `Host` 头必须属于 `127.0.0.1`、`localhost`、`[::1]` 或 `--trusted-hosts` 白名单，否则返回 `403`。
* 若请求携带 `Origin` 头，必须精确匹配 `--trusted-origins` 白名单，否则直接返回 `403`。
* 默认不下发 `Access-Control-Allow-Origin: *`；仅当显式配置 `--trusted-origins` 时对匹配来源回显对应 Origin。


* **代理头信任**：默认忽略 `X-Forwarded-For` 等头；仅当 `--trust-proxy` 开启且直连对端为环路地址时记录真实源 IP 用于审计。

### 4.2 不可变根目录与路径牢笼

* **启动期固化**：进程启动时对 `--root` 执行 `fs.realpathSync` 解析为绝对规范路径 `ROOT_REAL`，存为只读常量，运行期不存在任何修改路径的接口。
* **唯一路径解析入口 `resolveWithin(relPath, opts)**`：
1. 拒绝空字节（`\0`）与非法控制字符。
2. 基于 `ROOT_REAL` 解析绝对路径，确保 `path.relative(ROOT_REAL, target)` 不以 `..` 开头且非绝对路径。
3. 对目标或其最近存在的父目录执行 `realpathSync`，二次验证真实路径仍在 `ROOT_REAL` 之内，阻断符号链接逃逸。
4. **缓解路径 TOCTOU**：打开已存在文件读写时，传入 Linux `fs.constants.O_NOFOLLOW` 标志（或配合父目录逐级校验），避免校验后、打开前被并发替换符号链接。
5. 拒绝写入 `policy.json` 中定义的受保护路径（默认强制保护 `.git/**` 与 `**/*.env*`）。



### 4.3 Linux OS 级沙箱（Bubblewrap 默认执行层）

当模型同时具备写代码与跑命令能力时，应用层正则黑名单可被任意脚本绕过。CodeMCP 将 **`bwrap`（Bubblewrap）** 设为 `exec_command` 与 `manage_job` 的默认执行层。

**默认沙箱挂载与隔离策略**

| 隔离维度 | `bwrap` 参数策略 | 说明 |
| --- | --- | --- |
| 系统运行库 | `--ro-bind /usr /usr`、`--ro-bind /bin /bin`、`--ro-bind /lib /lib`、按存在性挂载 `/lib64` `/sbin` `/etc/alternatives` | 仅只读暴露可执行程序与动态库 |
| 代码根目录 | `--bind <ROOT_REAL> <ROOT_REAL>`（`--read-only` 时降级为 `--ro-bind`），`--chdir <ROOT_REAL>` | 沙箱内唯一可写业务路径，且与宿主机路径一致，避免工具报错路径错位 |
| 隔离宿主敏感区 | 不挂载 `/home`、`/root`、`/var`、`/etc/shadow`、`~/.ssh`、`~/.aws` 等 | 从根源隔离宿主机凭据与个人文件 |
| 临时空间与伪文件系统 | `--proc /proc`、`--dev /dev`、`--tmpfs /tmp` | 提供干净的隔离 `/tmp` 与独立 PID 视图 |
| 命名空间与生命周期 | `--unshare-pid`、`--unshare-ipc`、`--unshare-uts`、`--unshare-cgroup`、`--new-session`、`--die-with-parent` | 防止 `TIOCSTI` 终端注入、信号逃逸与孤儿进程驻留 |
| 网络隔离 | 默认 `--unshare-net`（完全断网） | 仅当 `policy.json` 显式开启 `shell.network = "host"` 时放行网络并只读挂载 `/etc/resolv.conf` 与 `/etc/ssl/certs` |
| 环境变量清洗 | `--clearenv`，仅透传白名单（`PATH`、`LANG`、`TERM`、`HOME=/tmp` 及 `policy.json` 显式声明变量） | 彻底杜绝 `AWS_*`、`GITHUB_TOKEN` 等宿主机环境变量泄露 |

**启动探针与失败安全（Fail-Closed）**

* 服务启动时自动执行一次 `bwrap --ro-bind / / true` 探活。
* 若 `bwrap` 不可用或宿主机内核禁用了非特权 user namespace：
* **默认行为**：自动禁用 `exec_command` 与 `manage_job`（或在配置要求启用 shell 时拒绝启动并输出清晰诊断）。
* **显式逃生舱**：仅当管理员明确传入 `--unsafe-no-sandbox`（例如已在强隔离 Docker/Firecracker 容器内运行）时，才允许回退为宿主直接执行，并在启动日志与审计中永久标记 `sandbox: "none"`。



### 4.4 声明式策略文件（`policy.json`）

放弃手写 YAML 解析器，直接使用原生 `JSON.parse` 加载策略文件，支持 `SIGHUP` 重载校验（语法错误时保持旧策略不崩溃）。

```json
{
  "version": 1,
  "fs": {
    "denyWrite": [
      ".git/**",
      "**/*.env",
      "**/*.env.*",
      "**/*.pem",
      "**/*.key"
    ],
    "denyRead": [
      "**/*.env",
      "**/*.env.*",
      "**/*.pem",
      "**/*.key"
    ],
    "maxReadBytes": 1048576,
    "maxWriteBytes": 5242880
  },
  "shell": {
    "enabled": true,
    "sandbox": "bwrap",
    "network": "none",
    "extraRoBinds": [],
    "envPassthrough": ["CC", "CXX", "NODE_ENV", "GOPATH"],
    "defaultTimeoutSec": 60,
    "maxTimeoutSec": 180,
    "denyPatterns": [
      "(^|\\s)rm\\s+-rf\\s+/($|\\s)",
      ":\\(\\)\\{\\s*:\\|:\\&\\s*\\};:"
    ],
    "allowCommands": []
  }
}

```

**策略判定优先级**：`denyRead`/`denyWrite` 永远优先于一切操作；若 `shell.allowCommands` 非空，则命令首 token 必须命中白名单；命中 `denyPatterns` 直接拒绝。

### 4.5 进程组收割与资源限额

* **独立进程组收割**：无论是否套用 `bwrap`，每次子进程调用均以 `spawn(..., { detached: true })` 启动，使其成为新进程组组长（PGID = child.pid）。超时或收到取消信号时，先向 `-pid` 发送 `SIGTERM`，宽限 2 秒后向 `-pid` 发送 `SIGKILL`，彻底清除孙进程与后台派生进程。
* **全局资源硬上限**：

| 资源维度 | 默认上限 | 超限处理 |
| --- | --- | --- |
| 单次 HTTP 请求体 | 10 MB | 立即中断并返回 `413 Payload Too Large` |
| 单文件读取 | 1 MB（可按行分页） | 截断并在结果元数据标记 `truncated: true` |
| 单命令 `stdout` / `stderr` 缓冲 | 各 2 MB | 流式丢弃超出部分，保留头尾摘要与截断标记 |
| 全局并发工具调用 | 16（等待队列 32） | 队列满返回 `429 Too Many Requests` |
| 并发后台 job 数 | 8（单 job 日志环形缓冲 4 MB） | 超限拒绝新建并提示先清理旧 job |
| 搜索结果上限 | 最多返回 200 条命中，单行最长 500 字符 | 截断并返回 `truncated: true` 提示缩小范围 |

---

## 5. 核心工具契约（9 个正交工具）

所有工具参数均由轻量内置 JSON Schema 校验器严格检查，错误信息明确指出字段名与期望类型；所有路径参数统一相对 `ROOT_REAL`。

### 5.1 工具总览与 MCP Annotations

| 工具名称 | 核心职责 | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
| --- | --- | --- | --- | --- | --- |
| `read_file` | 按行范围读取文件，返回内容与 `sha256` 哈希 | `true` | `false` | `true` | `false` |
| `list_directory` | 分页列出目录树（尊重 `.gitignore` 可选） | `true` | `false` | `true` | `false` |
| `search_files` | 基于 `rg` / `git grep` 的高速正则/字面量搜索 | `true` | `false` | `true` | `false` |
| `edit_file` | 精准文本替换或应用 unified diff 补丁（带 CAS） | `false` | `false` | `false` | `false` |
| `write_file` | 创建新文件或整文件覆写（带 CAS 与原子替换） | `false` | `true` | `true` | `false` |
| `delete_file` | 删除文件或空/非空目录（受限且记录审计） | `false` | `true` | `true` | `false` |
| `git_inspect` | 只读查询仓库 `status`、`diff`、`log`、`show` | `true` | `false` | `true` | `false` |
| `exec_command` | 在 `bwrap` 沙箱中执行前台命令 | `false` | `true` | `false` | 视网络配置 |
| `manage_job` | 启动/查看/增量拉取日志/终止后台沙箱任务 | `false` | `true` | `false` | 视网络配置 |

### 5.2 关键工具工程细节

* **`read_file` 与乐观锁（CAS）防并发覆盖**
* 参数：`path`、`start_line`（默认 1）、`max_lines`（默认 300）、`encoding`（`utf8` 或 `base64`）。
* 返回：带行号内容、总行数、是否截断、以及全文件的 **`sha256`**（作为 ETag）。
* `edit_file` 与 `write_file` 接受可选参数 `expected_sha256`：传入时在写入前比对磁盘当前内容哈希，不一致则立即拒绝并返回 `CONFLICT` 错误，防止高并发或外部人工编辑被静默覆盖。


* **`edit_file` 双模变更与原子落盘**
* 支持两种模式：`replace`（要求 `old_string` 在文件中唯一命中，避免误改）或 `patch`（标准 unified diff，多处修改全成功或全失败回滚）。
* 写入采用“同目录临时文件 + `fsync` + `rename`”原子替换，避免进程异常中断留下半截文件。


* **`search_files` 高性能检索**
* 优先通过 `execFile('rg', [...args])` 调用 ripgrep（自动尊重 `.gitignore`、跳过二进制文件），参数数组传递杜绝 shell 注入；若环境未安装 `rg`，按序回退至 `git grep` 与受深度/文件数限制的 Node.js 遍历。
* 参数：`pattern`、`glob`、`is_regex`、`case_sensitive`、`context_lines`、`max_results`。


* **`git_inspect` 安全只读封装**
* 通过 `execFile('git', ['-C', ROOT_REAL, ...])` 仅白名单放行只读子命令：`status`、`diff`、`log`、`blame`、`show`，并强制拼接 `--` 分隔符防止参数注入（如恶意文件名以 `--upload-pack` 开头）。


* **`exec_command` 与 `manage_job**`
* 统一超时常量：默认 `60s`，上限 `180s`（Schema 描述与代码共用同一常量定义）。
* 返回结构化 JSON 摘要：`{ exitCode, signal, timedOut, truncated, durationMs, stdout, stderr }`。
* `manage_job` 支持动作：`start`、`list`、`status`、`logs`（支持 `offset` 游标增量读取，避免重复拉取全量日志）、`stop`（发 PGID 信号终止）。



---

## 6. 可观测性与审计

### 6.1 结构化审计日志（JSONL）

* 输出目标支持写入文件（按日轮转、单文件上限 50MB，默认保留 14 天）或直接输出至 `stderr`/`stdout` 交由 `systemd-journald` 统一采集。
* 每条审计记录为单行 JSON，包含统一字段：`ts`、`request_id`、`session_id`、`client_ip`、`tool`、`status`（`ok` / `error` / `denied` / `cancelled`）、`duration_ms`、`sandbox`、`summary`（如目标相对路径、退出码、改动行数）。
* **脱敏策略**：默认 `auditLevel = "meta"`（不记录文件内容正文，仅记录路径、字节数与前后哈希）；若开启 `full`，由统一序列化器按键名（`authorization`、`token`、`secret`、`password`）自动掩码，而非脆弱的字符串替换。

### 6.2 诊断与健康检查

* HTTP 每个响应附带 `X-Request-Id` 响应头，便于客户端报错时反查服务端日志。
* `GET /healthz` 仅校验事件循环响应与 `ROOT_REAL` 可访问性，响应时间小于 5ms。

---

## 7. 配置、CLI 与 `systemd` 部署

### 7.1 CLI 与环境变量

优先级：**命令行参数 > 环境变量 > `policy.json` > 内置默认值**。

| CLI 参数 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--root <path>` | `CODEMCP_ROOT` | （必填） | 锁定的唯一代码目录，启动后不可变 |
| `--stdio` | `CODEMCP_STDIO` | `false` | 启用 stdio 模式（与 HTTP 互斥） |
| `--host <ip>` | `CODEMCP_HOST` | `127.0.0.1` | HTTP 监听地址 |
| `--port <num>` | `CODEMCP_PORT` | `38080` | HTTP 监听端口 |
| `--token-file <path>` | `CODEMCP_TOKEN_FILE` | 空 | Bearer 令牌文件路径（要求 `0600` 权限，支持 SIGHUP 重载） |
| `--policy <path>` | `CODEMCP_POLICY` | 空 | `policy.json` 路径 |
| `--session-mode <mode>` | `CODEMCP_SESSION_MODE` | `stateless` | `stateless` 或 `stateful` |
| `--read-only` | `CODEMCP_READ_ONLY` | `false` | 禁用所有写工具与命令执行 |
| `--disable-shell` | `CODEMCP_DISABLE_SHELL` | `false` | 仅禁用 `exec_command` 与 `manage_job` |
| `--trusted-hosts <list>` | `CODEMCP_TRUSTED_HOSTS` | 空 | 逗号分隔的额外允许 `Host` 头 |
| `--trusted-origins <list>` | `CODEMCP_TRUSTED_ORIGINS` | 空 | 逗号分隔的允许 `Origin` 头 |
| `--trust-proxy` | `CODEMCP_TRUST_PROXY` | `false` | 信任来自环路反代的 `X-Forwarded-For` |
| `--audit-log <path>` | `CODEMCP_AUDIT_LOG` | `stderr` | JSONL 审计输出路径或 `stderr` |
| `--unsafe-no-sandbox` | `CODEMCP_UNSAFE_NO_SANDBOX` | `false` | 显式关闭 `bwrap` 隔离（仅限已在容器/VM 强隔离时使用） |

### 7.2 典型 `systemd` 服务配置示例

```ini
[Unit]
Description=CodeMCP Server (%i)
After=network.target

[Service]
Type=simple
User=dev
Group=dev
ExecStart=/usr/bin/node /opt/codemcp/bin/codemcp.js \
  --root /srv/repos/%i \
  --host 127.0.0.1 \
  --port 38080 \
  --token-file /etc/codemcp/token \
  --policy /etc/codemcp/policy.json \
  --audit-log /var/log/codemcp/%i.jsonl
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure
RestartSec=3
NoNewPrivileges=no
MemoryMax=1G
TasksMax=256

[Install]
WantedBy=multi-user.target

```

> 注：使用 `bwrap` 创建非特权 user namespace 时，`systemd` 单元不应设置 `NoNewPrivileges=yes`（或视发行版 AppArmor 配置调整）；如果将隔离完全交给 `systemd` 的 `ProtectSystem=strict` + `ReadWritePaths=` + `PrivateNetwork=yes`，则可配合 `--unsafe-no-sandbox` 运行。

---

## 8. 测试与验收策略

全部测试使用 Node.js 内置 `node:test` 运行，零第三方测试框架依赖。

| 测试层级 | 核心覆盖场景 |
| --- | --- |
| **单元与路径安全** | `..` 穿越、嵌套 symlink、断裂 symlink、`O_NOFOLLOW` 竞态、空字节、`.git/**` 与 `.env` 读写拦截、`policy.json` 热重载容错 |
| **协议契约** | 官方 **MCP Inspector** 端到端验证；`initialize` 版本协商；`stateless`/`stateful` 模式切换；`tools/list` 过滤与 Tool Annotations 字段校验；`notifications/cancelled` 响应 |
| **Linux 沙箱逃逸** | `bwrap` 内尝试读取 `~/.ssh`、写入 `/tmp` 之外的宿主路径、尝试外连网络（默认阻断）、检查环境变量无宿主机凭据；模拟无 `bwrap` 环境验证 Fail-Closed 行为 |
| **并发与进程收割** | 同一文件并发 `edit_file` 触发 `expected_sha256` 冲突拦截；启动派生孙进程的死循环命令，触发客户端断连与超时，验证 `/proc` 中无残留孤儿进程 |
| **性能与背压** | 大仓下 `search_files` 调用 `rg` 性能与截断验证；持续产生 50MB 输出的命令验证 2MB 流式截断与内存稳定；超并发请求验证 `429` 限流；跨源 `Origin` 与非法 `Host` 返回 `403` |

---

## 9. 交付里程碑（3 阶段）

| 阶段 | 交付范围 | 验收标准 |
| --- | --- | --- |
| **M1：核心协议与只读/读写闭环** | 单进程 CLI、不可变 `--root`、`stdio` + Streamable HTTP、Bearer 与 `Host`/`Origin` 防护、Tool Annotations、`read_file` / `list_directory` / `search_files`（`rg`）/ `edit_file`（含 CAS）/ `write_file` / `delete_file` / `git_inspect` | 通过官方 MCP Inspector 检查；路径逃逸、跨源拦截与 CAS 并发测试全绿 |
| **M2：Linux 沙箱、进程收割与审计** | `bwrap` 默认沙箱执行器、`exec_command` / `manage_job`、PGID 整组收割、断连与 `notifications/cancelled` 联动、并发限流、输出流式截断、JSONL 审计与 `/healthz` | 沙箱隔离测试全绿；高负载与断连取消下无孤儿进程与内存泄漏；`systemd` 单元稳定运行 |
| **M3：策略微调与运维打磨** | `policy.json` 全量规则支持与 `SIGHUP` 热重载（含令牌轮换）、有状态会话模式、容器化镜像与部署文档 | 令牌与策略热更新零中断；端到端回归测试覆盖率达标 |