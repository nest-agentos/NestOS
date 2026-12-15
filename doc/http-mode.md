# CLI 与 HTTP 应用模式

会话切换性能可用 `pnpm --filter @nestos/cli exec tsx scripts/profile-session-switch.ts --connect <HTTPS地址> --session <会话ID> --session <另一会话ID> --samples 3 --overview` 验证，证书参数沿用 `--client-cert`、`--client-key`、`--ca-cert`。脚本分别输出单独 `session.bind`、与概览并发绑定和概览查询的 JSONL 耗时，不输出会话正文、不提交消息；该结果只测后端，不含 DOM 渲染，也不直接等同于锁等待时长。脚本通过独立 HTTP 视图调用运行中的宿主，不另启本地运行时或手动触发扫描。

隔离复现：`pnpm --filter @nestos/cli exec tsx scripts/reproduce-session-contention.ts --sessions 100 --rounds 40 --samples 3 --out /tmp/nestos-session-profile`。脚本在独立临时目录使用实际 Node SQLite、LocalFS 与应用运行时，准备合成 Session，前两个各有指定轮数的历史；不启动数字分身扫描或模型。API 顺序为 `openSessionView → activate(main) → session.targets.list + listSessionTasks`，分别对照单独切换、与概览并发、与 40 次后台存储事务并发。每组先预热两个目标，输出 JSONL、存储操作数量、`cpu.cpuprofile`、`spans.json` 和 `wait-trace.json`；不包含 HTTP/TLS、浏览器渲染或真实扫描业务，因此不直接等同于线上延迟。

运行 `node apps/cli/scripts/render-session-profile.mjs /tmp/nestos-session-profile` 可生成 `cpu-flamegraph.svg` 和 `summary.json`。CPU 图包含 idle、Profiler 与采样仪表开销，需结合 API 墙钟时间判读。`record.transaction.admission` 是提交事务到进入回调的时间，包含串行排队、BEGIN 及恢复探针，不能直接称为 SQLite 锁等待；`sqlite.begin` 单独计时。并发请求的累计等待不可作为页面耗时相加。临时数据与分析工件保留，便于复查；脚本不接收线上数据根作为输入。

`storage-transactions.json` 进一步按事务中的操作、逻辑路径和字段归组，只记录合成数据的访问形态，不记录值。重开已生成夹具可用 `pnpm --filter @nestos/cli exec tsx scripts/profile-session-startup.ts --fixture <先前输出的临时夹具目录> --out /tmp/nestos-startup-profile`，采集打开存储、创建运行时、创建视图、会话激活及概览读取的 CPU/事务计时。该脚本只接受系统临时目录下生成的夹具，不会重启或连接线上 httpd。

CLI 应用命令、HTTP 浏览器和 Tauri 直接 API 共用 `ApplicationClient`、应用视图、Project/Session 模型和持久化 schema。`llm-ui` 负责输入、历史和状态呈现，权限、恢复、发送及回执由后端端口执行。

## 默认本地单进程

```bash
pnpm cli project list --profile /path/to/data
pnpm cli project create "Example" --profile /path/to/data
pnpm cli session create <project-id> "Example session" --profile /path/to/data
pnpm cli session show <session-id> --profile /path/to/data
pnpm cli session send <session-id> "Hello" --agent <agent-id> --profile /path/to/data
```

默认直接装配 Node 宿主 → `createApplicationRuntime` → `openApplicationView`；不监听端口，不启动浏览器，不请求 httpd。CLI 只转换参数和输出，应用命令默认输出 JSON；启动进度和诊断走 stderr。消息用引号作为一个参数传入。

数据根解析与 NestOS profile 一致。显式路径的 OAuth 目录默认是同级 `<data-root>.auth`，desktop 使用 release 的私密授权目录，可用 `--auth-dir` 覆盖。主机凭据和日志必须位于 VFS 根之外。应用宿主获取数据锁及授权锁，同一数据根不能与已运行 httpd 同时启动第二个写宿主；锁冲突明确失败，此时显式使用 `--connect`。文件名 `httpd-host-lock.sqlite` 为兼容已有宿主保留。

本地 `session send/submit` 等待本次 Submission 对应的历史与执行引用完成、失败、终止或等待人工输入，再关闭宿主；执行失败或终止返回退出码 2，等待人工输入返回 3；`--follow` 额外输出会话事件 JSONL。同 Session 其他调用的完成或审批不能提前结束本次等待。Flow 使用 RunGet.controlTaskIds 核对真实持久成员；Kernel rootTaskId 不能代替 Flow 成员归属。队列暂停时返回 execution.waitingForDispatch，不将接纳标成完成。关闭视图不会重发消息，也不会把关闭转换为远程 interrupt。

## Agent 与已发布 Flow 的统一调用

```bash
pnpm cli session targets --profile /path/to/data
pnpm cli session contexts <session-id> --profile /path/to/data
pnpm cli session contexts <session-id> <binding-id> --profile /path/to/data
pnpm cli session prepare <session-id> "继续检查" --agent <harness-agent-id> \
  --context selection.json --submission-file context-call.json --profile /path/to/data
pnpm cli session send <session-id> "检查接口" --agent <agent-id> --profile /path/to/data
pnpm cli session send <session-id> "检查接口" --flow <flow-id> --params values.json \
  --submission-file call.json --profile /path/to/data
pnpm cli session prepare <session-id> --flow <flow-id> --params values.json \
  --submission-file call.json --profile /path/to/data
pnpm cli session submit <session-id> call.json --profile /path/to/data
pnpm cli session receipt <session-id> call.json --profile /path/to/data
```

`--agent` 与 `--flow` 互斥；省略选择时使用 default Agent。默认 Agent 未持久列入目录时由宿主已有默认策略解析，CLI 不伪造版本或摘要，身份仍在后端接纳时冻结。Flow 不需要包装 Agent。`--params` 是 JSON 对象；有位置文字时使用 composer 来源，按发布定义的 inputSource 确定性绑定；文字看起来像 JSON 也不解析为参数。省略位置文字时使用 arguments 来源，允许纯参数、全部默认值和零参数 Flow。连接覆盖通过 `--connection-bindings` 提供 JSON 对象，目标未声明 Flow 输入时拒绝此覆盖。Flow Agent 的参数签名也随请求保存，后续绑定 Flow 修订变化必须重新准备，不能按新表单解释旧文件。

`prepare` 只读取目标目录与 Session 元数据并保存请求，不激活会话或执行调用；它不表示后端已经接纳或完整校验。`--branch` 在 prepare 中记录预期分支，不切换当前分支。`send --submission-file` 在派发前独占创建权限为 0600 的文件，同步文件及父目录；文件存在或保存失败时不发送。文件冻结显式输入、目标版本/摘要及提交身份，后端仍在接纳时展开默认值和冻结实际执行计划。省略该选项的 send 不提供 CLI 请求文件恢复副本。

`submit` 使用文件中的原身份明确提交；CLI 不自动重放写入。提交丢回复时使用 `receipt`，不能把 unknown 当成未发送或自动换 ID 重试。文件式 submit/receipt 不接受覆盖目标、参数、连接或分支；需要改变输入时准备一个新请求。call.json 含原始输入，应作为调用工件保存，不作为诊断日志。

`receipt` 通过 `session.submission.inspect` 查询原冻结摘要，不打开或激活 Session 视图，不创建 Kernel Session、不唤醒队列，也不改变其他视图绑定。accepted 只证明持久接纳，unknown 只表示证据不足；该查询不证明执行完成。原有绑定内 `session.submission.receipt` 保留严格绑定校验。本地宿主启动时的正常恢复独立发生；需要观察现有运行宿主时使用 --connect。

`session contexts` 经只读 `session.context.bindings` 查询安全绑定摘要；指定 binding-id 时分页读取已确认检查点。将返回的 nextCursor 原样传给 `--cursor '<cursor-json>'`，集合推进后重新查询。`--context` 文件只接收 ConversationSelection，随原调用冻结；后续编辑该选择文件不改变已准备的请求，submit/receipt 禁止该覆盖。普通模型 Agent、Flow 及不支持的原生能力不能因传入文件而获得续接权；严格原 thread 续接仍拒绝。上下文模式及完整实施范围见[绑定协议](design/execution-context-binding.md#84-已确认检查点与只读目录)。

远程使用这些入口需要 httpd 构建包含 session.targets.list、session.submit 与 session.submission.inspect。旧宿主缺少命令时明确失败，不回退到旧 session.send 或本地执行。快速退出时，启动协调器继续允许已接纳恢复工作读取既有就绪 Promise，拒绝新初始化并排空原工作。

## Cells 异常退出后的原生队列恢复

Cells 在 harness home 的 `.cells/executions/` 中按安装或项目/owner/profile 的稳定范围保存执行标识：原 requestId、sessionId、接纳的 turnId、节点 epoch 与状态，不保存 prompt、附件正文或凭据。原生修改前先持久登记 submitting，接纳后保存 turn 身份；持久化失败保留 unknown，不据此重发。

Cells 启动扫描既有执行记录，将前一节点 epoch 尚未结算的运行标为待核对；会话读取先用原生精确 turn 历史核对。找到真实终态就采用真实结果，否则在 `session.executionRecovery.interruptedTurns` 返回 `CELLS_RESTARTED` 及原请求/轮次身份，不伪造成功、失败或取消终态。

队列仅在该证据精确匹配队首原 requestId/turnId，且重新 inspect 确认原生会话未加载、不归当前运行时所有、无活动 turn、写锁已释放、观察新鲜时，自动将旧轮保存为结果未知并解除它的屏障。只继续既有排队输入；用户手动暂停保留，没有后续输入不重放原指令。没有持久证明的旧执行、未确认接纳、未决控制、损坏历史、锁占用或证据过期继续保留人工恢复入口。

GUI 队列恢复需要两次点击确认。`chat.native.queue.ui` 浏览器日志区分 confirmation、confirmation_invalidated、submit、complete 和 availability，含关联操作 ID、队列修订、阶段、结果、耗时及安全错误码，不记录输入正文。服务器 HTTP 审计可核对 `HarnessConversationPort.editInstructionQueue` 是否到达；驱动记录持久恢复及预检查拒绝。只有浏览器本地 confirmation 而无 RPC 不能算恢复已提交，HTTP 200 也不能代替业务结果。

## 显式连接现有 httpd

```bash
pnpm cli project list --connect https://host:2000 \
  --client-cert /private/client.crt --client-key /private/client.key --ca-cert /private/ca.crt
```

应用命令均可选择 `--connect`，复用浏览器的 HTTP 接口，包含 View RPC、AppBus、SSE 和文件能力，严格校验服务端证书并提供 mTLS 客户端身份。此模式不打开本地 profile；不能和本地 profile/授权/宿主参数混用。证书认证失败或网络中断直接报错，不回退本地，不自动重放写请求。远程 `session send` 默认返回接收结果，`--follow` 等待执行状态。

## 无 UI 验证原生远程会话

### 首条发送中断的关联日志

浏览器为每个请求生成 `X-NestOS-Client-Request-ID`，同时携带导航 trace/span 和 browserSessionId。httpd 审计的 `request.received` 在认证后、读取正文前落下该 clientRequestId，`request.complete` / `request.aborted` 保留同一关联及处理、响应阶段耗时。已有 Cells 请求继续通过 traceId 和 parentRequestId 关联。

浏览器 `http-client` 日志记录固定路由、RPC kind/method、请求字节数、响应类型/大小、HTTP 状态、阶段及耗时，不记录 URL 参数、请求头或正文。正常请求与发送准备过程仅记 debug，失败保留 warn；节点草稿读取、目录发现和未变化的 channel 比较同样仅记 debug，首次提交与清理回执保留正常级别。`transport.fetch` 表示未取得响应，`response.body` 表示读取响应中断，`response.decode` 表示无法解析 JSON；HTML/文本错误页的状态和类型会保留，原始错误及页面正文不进入日志。没有源站 requestId 的 503 与有源站回执的业务错误可以据此区分，但不能仅凭日志缺失断定具体网络设备故障。

失败元数据在当前用户的 sessionStorage 中最多保存 16 条，重连后通过既有 `reportClientDiagnostic` 补报到运行日志 `[ClientDiagnostic]` 的 `http` 字段；每次最多补报 2 条，报告失败保留待办且不自行循环，不重发业务请求。旧浏览器会话和原请求 trace 保存在该字段，报告请求本身使用新的服务端 trace。UI 的 `chat.draft.prepare` 另记录草稿保存、执行器检查、编辑器交接和输入准备各阶段；下一次失败可用 clientRequestId 对照浏览器、httpd 审计和补报日志定位。

下列命令均可在末尾添加本地 `--profile` 或上述远程连接参数：

```bash
pnpm cli project list
pnpm cli conversation profiles <project-id>
pnpm cli conversation draft <project-id> <profile-id>
pnpm cli conversation send-draft <project-id> <profile-id> "首条内容"
pnpm cli conversation reconcile-draft <project-id> <profile-id> <original-draft-id> <operation-id>
pnpm cli conversation create <project-id> <profile-id> <workspace-id>
pnpm cli conversation list <project-id> <profile-id>
pnpm cli conversation show <project-id> <profile-id> <native-session-id>
pnpm cli conversation send <project-id> <profile-id> <native-session-id> "测试消息"
pnpm cli conversation reconcile <project-id> <profile-id> <native-session-id>
```

`draft` 查询 Cells 当前草稿 ID，不创建原生会话。`send-draft` 复用 UI 的项目草稿首次发送链路，由 Cells 统一创建并提交首条内容；不需要先调用 `create`。结果未知时使用 `reconcile-draft` 查询原 operation ID，不重复发送。`create` 使用 profiles 返回的 workspace ID，显式创建真实原生会话并返回 session；操作携带 epoch 与唯一 requestId。`list` 可追加上一页返回的 cursor。`show` 返回后端快照，包括 canSend、pending、disconnected 和 observation。`send` 调用与 llm-ui 相同的 `ProjectConversationPort.send()`，保留后端错误 code、remoteCode、outcome、requestId；结果未知时用 `reconcile` 查询回执，不自动再次发送。还支持 branches、fork、interrupt。发送、分支和中断均为真实操作，读取命令不会试发消息。turn 被接受只表示提交成功，模型最终回复或失败需继续检查原生事件与会话状态。

这可以分离界面问题与后端问题：若 CLI 同样返回 `HARNESS_SESSION_BUSY`，应处理原生线程的 active writer；若同一端口发送成功而 UI 无回显，再检查界面订阅和投影。复查当前运行 httpd 的挂载、授权和占用状态应使用 `--connect`，本地模式用于隔离验证同一实现。

cells 0.1.3 起支持同一远程项目的多个原生 session 并发执行；同一 session 仍只允许一个活动 turn。提交与收据按 session/requestId 隔离，一个会话等待审批不阻塞其他会话。活动执行共享文件保护，最后一个执行结束前，文件 API、project_exec 与挂载变更仍返回忙；独立修改代码时显式使用 worktree。此能力需要升级实际运行的 cells，仅更新 CLI 或 httpd 不会解除旧服务的项目串行限制。

## 从独立终端查找待审批操作

使用个人 mTLS 登录证书和可信服务器地址，在独立终端执行。切勿将登录私钥放入 Agent 工作目录或分享给模型。

```bash
pnpm cli approve <confirmationCode> --connect https://host:2000 \
  --client-cert /private/client.crt --client-key /private/client.key --ca-cert /private/ca.crt
```

将占位符换成待审批回包中的 `confirmationCode`。它与 `requestId` 相同，只能定位操作。命令向 `/api/identity` 认证并将后续读取钉到同一用户，检查本人待处理的 MCP 确认单、权限版本和有效期。成功定位返回 `pending_confirmation`、工作台链接、数量和到期时间，退出码 3 表示等待人工操作。命令不打印审批码和预览详情，不接受代理或 MCP 令牌，也不执行批准。客户端证书文件和终端本身不能证明独立的人类操作。用户须在可信设备上登录工作台，核对服务端预览后批准或拒绝。已处理、已过期或不属于当前用户的记录拒绝定位。

## CLI 启动 HTTPS 服务

```bash
pnpm cli -d 127.0.0.1:2000 --profile /path/to/data --auth-mode multi-user --users-dir /path/to/data/home \
  --cert-dir /private/http-certs --auth-dir /private/http-auth --static apps/http-app/dist
```

`-d/--http` 现在委托 `apps/node-host/http`，与独立 httpd 相同：完整 Web UI、mTLS、HTTP/SSE 应用端口和初始化完成后 listen。静态目录默认 `apps/http-app/dist`，证书使用 httpd 已生成的私密目录。旧 Tauri invoke shim、原始 SQL/FS bridge、精简轮询界面已删除。路由、权限和证书初始化见 [HTTP 应用宿主](http-app.md)。

## 远程会话用量与费用估算

cells 0.1.5+ 的 Codex/Claude profile 声明 `capabilities.usage`，提供只读 `harness_session_usage`。现有 `harness_session_read`（首页）及 `harness_session_info` 同时返回 `session.usage`，客户端沿用已有历史读取、15 秒状态核对及终态刷新，不新增费用轮询。CLI `conversation show` 与 Web/Tauri 消费相同的 `usage` 和 `usageEstimate`。

- cells 只读取已授权原生历史，按文件身份与偏移缓存新增记录；重启后重建，不保存价格或消息副本。每次最多扫描 32 MiB，单记录最多 2 MiB，最多 8192 个计量项，超过扫描窗口、记录异常或计数器重置时明确返回 `complete: false`；条目容量超限明确报错。读取失败保留会话可用性并标记 `usageUnavailable`。
- `usage.scope = "transcript"`：估算当前原生历史中可见的用量，包含分支继承的历史，不代表该分支新增消费；独立子会话或原生未提供的用量不会凭空补齐。此投影不能跨分支直接相加当作实际账单。
- 输入、缓存读取、缓存写入为互斥 token 桶；推理 token 是输出的子集，不重复计价。Codex 的累计快照只取增量；Claude 按原生 message ID 替换重复帧。失败和取消不会清空已观察用量。
- `cells-driver` 校验身份、非负安全整数、重复项和汇总一致性，只搬运用量。`app-core` 注入估算函数；`kernel-adapters/contracts` 提供纯定价解析与计算，不读取 VFS 或网络。UI 只展示结果。
- 价格优先级：供应商与模型精确匹配 → 模型名称/别名 → `fallbackFor` 包含供应商 ID 的默认价 → 全局 `default`。具体默认金额只放在可选产品预设，已有配置只补缺失的供应商默认条目，不覆盖用户设置；新增自定义供应商从用户配置的全局默认价生成可编辑条目，没有全局模板时不凭空生成价格。
- 定价编辑器可修改 `fallbackFor`（供应商 ID，逗号分隔），`.llm` 的 pricing 条目保留此字段。示例：`{id: "my-default", fallbackFor: ["my-provider"], providers: {}, price: [2, 8, 2, 0.2]}`，单位 USD/百万 token。
- 订阅额度详情按当前会话视图和重置时间分别采样。完整计价的费用增量除以已用比例增量得到周期 API 等价总额，再乘官方剩余比例得到剩余价值。至少观测到 1 个百分点、正费用增量和有效重置时间才显示。会话关闭、价格表切换或周期重置后重新采样。共享账号的外部消费可能使估算偏低，各周期不可相加，估算不参与限额控制。
- `usageEstimate` 使用当前定价，并携带各条目的价格快照、匹配依据与用量 revision；未知价格返回 null，不把缺失数据当作零费用。远程估算不写入本地 `cost.seq`，不修改已入账历史费用，避免重复统计。

## 日志与其他入口

| 模式 | 默认文件 |
|---|---|
| CLI 本地 | `<config>/logs/cli/cli-local-<timestamp>-<pid>.jsonl` 与 `cli-local-<pid>-audit.jsonl` |
| CLI 连接 httpd | `<config>/logs/cli/cli-remote-<timestamp>-<pid>.jsonl`；服务端审计仍写 httpd 自己的文件 |
| CLI `-d` | `<config>/logs/cli/httpd-cli-<timestamp>-<pid>.jsonl`、`<config>/logs/http/httpd-cli-audit.jsonl` |
| httpd release | `/var/log/nestos/httpd.runtime.log` 与 `/var/log/nestos/httpd.audit.jsonl` |
| httpd dev | `/var/log/nestos/httpd.debug.runtime.log` 与 `/var/log/nestos/httpd.debug.audit.jsonl` |
| Tauri dev/release | `<config>/logs/desktop/tauri-<mode>-<timestamp>-<pid>.jsonl`；LLM 元数据位于 `<data>/var/log/llm/tauri-<mode>-<session>.json` |
| cells 0.1.4+ | cells 配置文件同级 `logs/cells-<启动时间>-<pid>.jsonl`；默认每份 10 MiB、每次启动最多 5 份，`[logging]` 可配置 |

`<config>` 遵循 XDG_CONFIG_HOME。httpd 的 `NESTOS_HTTPD_LOG_DIR` 覆盖运行与审计日志目录；系统默认目录需先授权给运行用户，准备命令和运行版本查询见 [HTTP 宿主](http-app.md#启动与认证)。CLI 的 `NESTOS_DIAGNOSTICS_DIR` 只覆盖诊断目录，`--audit-file` 只覆盖当前宿主审计路径。新应用诊断记录操作阶段、错误码、提交结果和请求 ID，不写 prompt、消息正文或凭据。旧日志不删除。

已有 `run/resume/respond` 等 YAML/RunDefinition 离线执行命令继续使用 `createKernelRuntime` 和自己的 RunStore 工件；它们不是应用 Session 命令，不支持 `--connect`，不能将旧 run-id 当作应用 session-id。`twin` 使用本地共享应用 Runtime；旧 memory/fs 辅助入口按原作用域执行。

原生只读诊断使用共享应用端口，不发送 prompt：`pnpm cli conversation query <project-id> <profile-id> <session-id> session:status [query-id] --connect https://host:2000`，认证参数同其他应用命令。报告保存待核对时使用 `conversation reconcile-query <project-id> <profile-id> <session-id> <query-id>`。这两个入口不先读取完整历史；节点需声明 commandQueries 能力，缺失时明确报错。它们核对查询报告，原执行仍通过原 submission/control 身份核对。

## Flow 调用控制 CLI

应用 Flow 使用 `flow-run`，身份为 Session ID 与根 Task ID，不能与离线 YAML 的 run-id 混用。使用 `--connect` 操作现有 HTTP 宿主；未指定时沿用 CLI 本地宿主启动/关闭和 profile 互斥行为，不承诺 CLI 退出后继续后台调度。

```bash
pnpm cli flow-run show <session-id> <root-task-id>
pnpm cli flow-run pause <session-id> <root-task-id> <request-id> <observed-epoch>
pnpm cli flow-run resume <session-id> <root-task-id> <request-id> <observed-epoch>
pnpm cli flow-run withdraw-pause <session-id> <root-task-id> <request-id> <observed-epoch>
pnpm cli flow-run receipt <session-id> <root-task-id> <request-id>
pnpm cli flow-run cancel <session-id> <root-task-id> <request-id> <observed-epoch>
pnpm cli flow-run reattach <session-id> <root-task-id>
```

先用 show 读取根 `control.epoch`，未设置控制时为 0。调用方须在发送前保存 request-id 和该 epoch；同一次操作核对或显式重试保留二者，新意图使用新身份。CLI 不生成隐含新控制 ID，不在网络异常后自动重试。`resume` 解除本调用已确认的暂停；`withdraw-pause` 撤回尚未确认的暂停；`reattach` 只恢复宿主调度，不能替代解除暂停。

receipt 按 requestId 查询 Kernel 保留的原接纳记录：存在返回 `observed`，`receipt.accepted` 是当时控制，`receipt.current` 是当前控制，`action` 区分恢复与撤回暂停。原记录在后续控制覆盖、Task 终结后仍可查询；历史 acknowledged 不代表当前子树已停止，当前执行状态用 show 核对。无保留记录返回 `unknown`，不能据此自动重发。查询不改变执行、队列或 Session 绑定；本地宿主正常启动恢复仍独立存在。


## CLI 原生上下文目录与冻结选择

```bash
pnpm cli session contexts <session-id> [binding-id] --branch main
pnpm cli session contexts <session-id> [binding-id] --cursor '<nextCursor JSON>'
pnpm cli session prepare <session-id> '本轮增量输入' --agent <agent-id> --context selection.json --submission-file call.json
pnpm cli session submit <session-id> call.json
pnpm cli session receipt <session-id> call.json
```

可附加现有 --connect 与认证参数。contexts 不打开 Session view、不领取 writer，返回安全绑定摘要；指定 binding-id 时读取检查点，nextCursor 保留查询范围与修订。目录变化导致游标无效时重新查询，不能改写游标继续拼接旧观察。CLI 本地启动的正常宿主恢复独立存在。

selection.json 使用公共 ConversationSelection，例如 `{"mode":"fork","sourceBindingId":"binding-id","expectedBindingRevision":4,"expectedGeneration":1,"checkpointRef":"checkpoint-ref"}`；字段值必须来自实际目录。prepare 只冻结请求，不表示接纳或执行资格已确认。Flow 不接受此覆盖，模型 Agent 和不支持的能力由宿主拒绝；严格 continue 仍不开放，fork 不恢复工作区文件系统。

原选择文件之后的编辑不改变 call.json；submit/receipt 禁止 --context 覆盖。提交丢回复应使用 receipt 查询原身份，不自动换 ID 或重发。查询和准备诊断只保留阶段、结果、关联 ID、耗时及安全错误码，不记录游标或用户输入。


## CLI 独立 Agent / Flow 调用

```bash
pnpm cli session call-prepare <caller-session-id> --flow <flow-id> --params input.json --call-title '独立检查' --submission-file call.json
pnpm cli session call-prepare <caller-session-id> '本次任务' --agent <agent-id> --call-title '独立任务' --submission-file agent-call.json
pnpm cli session call-submit <caller-session-id> call.json
pnpm cli session call-receipt <caller-session-id> call.json
pnpm cli session calls <caller-session-id> --branch main
```

call-prepare 不执行调用，call.json 保存完整 IndependentCallInput（request/title/可选 transfer），不能与普通 session prepare 的文件混用。可选 --transfer reference.json 指定显式材料引用 `{sessionId,id}`；参数、标题及材料引用在准备时冻结，后续编辑来源文件不影响原请求。文件按 0600 独占创建并同步，不能覆盖；默认参数和执行策略仍由宿主在接纳时冻结。

call-submit 明确提交原文件身份，由宿主创建独立子 Session。调用方会话不重复入队、不自动继承其历史。丢回复后用 call-receipt 查询；unknown 不代表没有发送，accepted 只代表持久接纳。submit/receipt 不接受重新指定标题、材料、目标或分支。

本地提交默认等待该子调用完成或进入人工交互/待派发/待核对状态；失败/取消沿用 CLI 退出码 2，等待输入为 3。远程 --connect 默认返回接纳及 executionSessionId；添加 --follow 在 CLI 自身观察作用域打开该子 Session，等待其真实执行，不以父级状态判断。回执查询不打开视图，--follow 仅适用于 call-submit。CLI 本地进程退出不承诺继续后台调度，需要后台执行时使用持续运行的远程宿主。

`session calls` 是只读查询，不准备或提交新调用，也不打开会话视图。独立调用的执行观察与 Web 调用卡片共用 `session.calls.list`：接纳回执、目标 Task、交互、子树清理、调用方结算和历史提交分别核对。`session.call.inspect` 只核对原始接纳，不等待目标派发；不能通过普通指令队列中没有记录推断独立执行未知或完成。本地 CLI 与 `--connect --follow` 使用同一投影，只有传输与宿主生命周期不同。


## Kanban 任务控制

`kanban task run|pause|resume|cancel|reopen <board-id> <item-id> --submission-file request.json` 使用与 UI 相同的 request-run/request-control。首次提交前读取看板 revision，将操作和 control ID 独占保存为 0600 文件并同步，再调用宿主；已存在文件不会覆盖，也不发送。需要明确重试时使用同一命令加 `--file request.json`，沿用原身份，不自动重试 unknown。任务 resume 解除原暂停；手工启动且尚未接纳的任务仍需 task run，不能把恢复暂停误当成新一轮执行。


`task reopen` 只允许人类显式恢复已取消且从未进入执行计划的任务，保留取消事件，恢复为手工待启动；随后 task run 经正式准入再启动。已经派发过或具有子任务的取消事项不能通过该入口清空执行历史，也不能直接设置 running。

`nestos kanban task restart <board-id> <cancelled-item-id> <new-item-id> --submission-file request.json` 为已完成取消的任务创建关联新任务，不复用旧计划或会话。新任务为手工待启动，可继续用 `kanban task run` 启动；旧 worktree 通过资源检查与清理 API 独立处理，存在运行占用、未合入改动或未知状态时拒绝清理。

事项创建可以显式传入 `item.id`；留空时在同一看板事务内分配 `task-003` 形式的可读 ID，保留与归档 ID 不复用。同次操作重试保留原结果。所有事项另有稳定编号，可使用 `nestos kanban resolve 'KB-3#12'` 解析真实看板与事项 ID；MCP 会话上下文同时提供 ID 和 reference。

`kanban record-control <board-id> --file request.json` 支持 pause/resume/cancel/restart/archive/delete。请求包含 recordId、稳定 operationId、action 和 expectedRevision；重新执行、归档、删除先结算关联任务，结果未知时持续保留处理责任。重复提交同一文件不会生成额外一轮。


## 原生 Session 独立恢复 API

`POST /api/sessions/recovery` 使用既有 mTLS 用户身份与 Origin 校验；不接受 clientId、userId 或视图能力，不要求 bootstrap/SSE。浏览器视图过期的 HTTP 400 不阻止该业务端口核查 Session。

```json
{"version":1,"action":"inspect","target":{"projectId":"cx1","profileId":"codex","sessionId":"<session-id>"}}
```

恢复请求使用 `action: "recover"` 和 `request: {projectId, profileId, sessionId, operationId, instructionId, expectedRevision}`。先 inspect，使用其队首指令 ID 与队列 revision；同次重试必须保留所有字段和 operationId。响应包含 operationId、outcome、duplicate 和安全状态投影。`recovered` 表示已核对并解除原队首阻塞，原执行结果仍可为 unknown；`no-longer-blocked` 表示原指令已有原生接纳记录且不再占据队列，均不代表任务完成。

NestOS 仅校验应用身份、解析项目授权并转发 Cells，不持久化原生恢复结论或去重台账。Cells 按 principal、项目和原生 Session 保存队列与恢复回执；队首变化与成功回执在同一 SQLite 事务提交。重复操作沿用原 ID，修改目标或 revision 复用 ID 会拒绝。未知结果不能清成完成；仍有原生执行、writer 或待核对提交时返回具体业务拒绝原因。

```bash
pnpm cli conversation recovery cx1 codex <session-id> --connect https://host:2000 --client-cert client.crt --client-key client.key --ca-cert ca.crt
pnpm cli conversation recover cx1 codex <session-id> <instruction-id> <revision> <operation-id> --connect https://host:2000 --client-cert client.crt --client-key client.key --ca-cert ca.crt
```

CLI 与浏览器复用该端口，无需恢复 UI 视图。CLI 不自动生成新的操作 ID 重试；浏览器在同页视图重建与未知结果重试间保留原 ID。恢复不会重发原指令，也不创建新 Session；恢复后继续队列遵循既有暂停状态与派发规则。


### Cells 对原生队列的所有权

支持节点通过 `projectHarnessRecovery: 1`、`projectHarnessQueue: 1` 声明能力；SDK 使用固定 `/v1/api/projects/harness_recovery`、`/v1/api/projects/harness_queue` 协议。节点不足时返回 ECAPABILITY，不退回 NestOS 本地恢复判定。

首次登记将旧客户端 journal 中的队列原子迁入 Cells 独立状态表，保留 ID、revision、暂停、回执与 unknown 恢复记录；草稿和客户端元数据留在原 journal。同一 principal/项目/profile/Session 的不同客户端 namespace 共用同一条队列；存在不同的非空旧队列时拒绝静默合并。迁移后通用 client-state CAS 禁止写回 instructionQueue，防止旧客户端覆盖或重复派发。

Cells 在调用原生协议前保存领取及原 requestId/epoch，接纳后持久保存精确 turn/command 身份。关闭浏览器和 NestOS 不终止 Cells 队列；Cells 自己等待真实终态、派发后续项，并在启动时重新验证项目授权和未结算执行。旧 epoch 未确认的领取只能核对，不自动重发。具备精确重启证据时，旧轮保存为 unknown，保留原暂停策略；证据不完整则保留屏障。

NestOS 不再为 Cells-owned 队列保留后台 Conversation 租约或队列恢复扫描责任。看板、Flow、跨项目业务计划仍属于 NestOS；Cells 只拥有原生执行与队列状态。Rust 纯转换模块与 SQLite、进程核查、事件订阅分开，TypeScript SDK 负责协议及展示投影，不通过 Node 原生扩展在另一进程运行第二份远端状态机。

## 原生会话的状态与输入接纳

Session 不使用一个全局 `error/busy` 状态控制全部操作，而按相互独立的事实派生能力：

| 维度 | 事实 | 约束 |
| --- | --- | --- |
| 生命周期 | 已加载、关闭、删除、归档、分支切换、写权限 | 决定是否允许修改该 Session |
| 执行观察 | idle、running、waiting-approval、waiting-input、unknown；观察新鲜度 | 决定何时启动原生轮次、补充上下文或处理交互 |
| 指令接纳 | 原 operationId 的 pending、accepted、rejected 或未知证据 | 决定是否释放本次发送等待、是否需要核对；accepted 不表示执行完成 |
| 队列 | 持久接纳、待派发、运行、暂停、待恢复 | 接纳与派发分离；执行繁忙或待人工处理不必阻止下一条指令入队 |
| 任务问题 | 业务诊断、负责人、处理结果 | 不覆盖 Session 的执行与输入能力；会话指导不自动清除任务问题 |

驱动通过 `libraries/cells-driver/src/harness/conversation-policy.ts` 的纯函数统一派生能力，`canSend/canQueue/canSteer` 是兼容投影，不作为独立可写状态。队列接纳不依赖当前原生轮次完成；原生派发仍要求新鲜观察、授权及提交/控制屏障通过。

界面通过 `ui/llm-ui-adapter/src/independent/native-input-policy.ts` 统一输入可用性、发送模式和路由。可用且模型选择兼容的精确 turn 优先补充上下文，否则优先持久队列，再回退直接发送。空闲时队列路由可显示“发送”，执行中显示“排队”；文案与传输方式分别派生，避免文案反向控制派发。旧版界面也复用此策略。

`awaitNativeAdmission` 只凭同一 operationId 的持久接纳证据结束界面等待，无需等原 RPC 或执行完成；其他 operationId、正文或普通结束事件不能替代回执。宿主立即发布本地快照，再异步补齐历史；驱动在解除本地 busy 后通知订阅者。结果未知保留核对屏障，不自动重放。日志记录能力、提交身份、阶段、耗时和错误码，不记录输入正文。
