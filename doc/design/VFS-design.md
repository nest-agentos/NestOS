# VFS 虚拟文件系统设计

2026-09-09 按当前源码同步。本文描述通用 VFS 实现；Session 数据组织、权限配置与平台装配以 [C4 规范](vfs-c4-review.md)、[挂载规范](vfs-session-mount-access.md) 为准。旧模块注册、inode 三层 Store、ChatFileHandle 和兼容迁移均已删除，不是当前接口或待实施方案。

## 1. 分层与所有权

消费方使用 `FileSystemContext` 中的 `IFileSystem`，只拥有指定视图内的文件能力。宿主创建来源、组合挂载和管理生命周期。Session 文件视图、普通文档视图复用同一个通用实现，业务历史与 Kernel 账本通过各自服务访问。

| 层 | 当前实现 | 职责 |
| --- | --- | --- |
| 协议 | `https://github.com/nest-agentos/vfs-core/blob/main/src/interfaces`、`protocol.ts` | 文件、元数据、backend、事件和能力类型 |
| 宿主 | `impl/factory.ts`、`services/VFSManager.ts` | 根 backend、挂载、设备、插件和销毁 |
| 受限视图 | `services/FileSystemView.ts` | 固定 revision 的目录组合、权限、返回值和事件过滤、撤销 |
| 来源 | `services/FileSystemSource.ts` | 将宿主已授权的 backend 包装成来源，拥有其生命周期 |
| 内部目录适配 | `DirectoryFS.ts`、`DirectoryDriver.ts`、`DirectoryContext.ts`、`ScopedView.ts` | 单目录坐标转换，委托引擎和能力类 |
| 引擎 | `impl/engine/vfs-engine.ts` | 系统路径 CRUD、backend 路由与设备分派 |
| 能力 | `impl/capabilities` | assets、tags、SeqFile 和 refs |
| 文件对象 | `impl/file-io` | IFile/IMDXFile 轻量路径句柄 |
| 后端 | Memory、IndexedDB、LocalFS | path-based 文件及记录存储 |

协议与实现的导出分别见 [protocol.ts](https://github.com/nest-agentos/vfs-core/blob/main/src/protocol.ts) 和 [index.ts](https://github.com/nest-agentos/vfs-core/blob/main/src/index.ts)。可信宿主可使用 manager/backend；这些管理对象不注入普通 Session 工具或编辑器。

## 2. 消费接口

完整声明见 [file-system.ts](https://github.com/nest-agentos/vfs-core/blob/main/src/interfaces/services/file-system.ts)。

```ts
interface IFileSystem extends FSEventEmitter {
  readonly viewId: string;
  readonly revision: number;
  readonly capabilities: FSCapabilities;
  readonly driver: IFSDriver;
  readonly meta: IFSMetaDriver;
  /** 宿主外部目录打开的视图：不暴露也不持久化标签元数据 */
  readonly external?: boolean;
  openFile(path: string): IFile;
  capabilitiesAt(path: string): Promise<FSCapabilities>;
}
interface FileSystemContext {
  readonly fs: IFileSystem;
  readonly cwd: string;
  readonly sessionId?: string;
}
interface FileSystemContextOwner {
  readonly context: FileSystemContext;
  release(): Promise<void>;
}
```

路径是视图内的绝对 POSIX 路径。禁止 `..` 段、反斜线、NUL 和隐式宿主路径转换；不能使用 basename 搜索替代精确路径读取。`viewId` 标识视图，`revision` 标识本次配置；文件句柄的身份字段是 `path`，不是文件 ID 或模块 ID。

[IFSDriver](https://github.com/nest-agentos/vfs-core/blob/main/src/interfaces/services/fs-driver.ts) 提供：

- 读取使用 getNode、getChildren、readContent、exists、search，可选 getNodeType、walkTree、getStats。只检查存在性时用 exists，只需类型时优先用 getNodeType。
- `getChildren({ fields: 'entry' })` 经可选后端 listEntries 获取轻量条目，不强制读取扩展元数据；后端未实现时回退完整列表并裁剪。`readContent` 的 representation 为 auto（兼容记录投影优先）、bytes（物理内容）、records（仅记录投影）。普通配置读取显式选择 bytes；底层读取失败传播错误，不能伪装为空文件。见 [读取性能与架构审查](vfs-read-performance-review.md)。
- 修改使用 createFile/createDirectory、writeContent、rename/move/delete、updateMetadata，可选 copy。追加使用 `writeContent(path, data, {mode: 'append'})`。
- 链接及事务：symlink/readlink/hardlink、transaction 方法存在，但可因当前能力不支持而拒绝。
- 事件：on、可选 onAny，取消订阅函数由调用方持有。

```ts
const { fs } = context;
const node = await fs.driver.createFile({
  name: 'todo.md', parentPath: '/notes', content: 'hello',
});
await fs.driver.writeContent(node.path, 'updated');
const file = fs.openFile(node.path);
const content = await file.read();
```

`FSNode` 是 file/directory/seqfile/device/symlink 判别联合，包含 path、parentPath 等公共字段。backend 本地路径、系统路径和视图路径必须在所属层转换，不能混用。

## 3. 组合视图与来源

```ts
const source = await createFileSystemSource({
  backend: authorizedBackend, viewId: 'project-source', access: 'rw',
});
const view = createFileSystemView({
  viewId: 'editor-files', revision: 1,
  mounts: [{
    mountId: 'project', at: '/workspace', fs: source.fs,
    root: '/', access: 'rw',
  }],
});
await view.driver.readContent('/workspace/README.md', { encoding: 'utf-8' });
await view.dispose();
await source.dispose();
```

`FileSystemMount` 包含 mountId、at、fs、可选 root 和 ro/rw。来源必须已经由宿主授权；构造视图不负责选择或授权任意本地路径。`createFileSystemView` 的选项除 viewId、可选 revision 与 mounts 外，还有可选 `tags`、`external`（宿主外部目录默认不暴露也不持久化标签元数据）和 `readablePaths`。

`FileSystemView` 的实际规则：

1. 挂载按最长路径前缀选择；可有根挂载，其他挂载不可重复或相互嵌套。同一来源的重叠根只要涉及写权限就拒绝，避免可写别名绕过。
2. 无真实根时合成 `/` 和挂载祖先目录。挂载点、合成目录及被其他挂载覆盖的路径不能当作普通节点修改。
3. 内容、metadata、assets、records、refs、搜索和事件共用路径/权限检查。返回节点及事件转换为当前虚拟路径，过滤来源外及被遮蔽的对象。
4. `readablePaths` 可进一步限制可读子树，祖先仅作为导航目录可见。它由宿主设置，不是调用方可扩权的参数。
5. 当前组合视图禁用 symlink/hardlink/device/watch，并拒绝 IO 路径中的链接。底层来源支持链接不等于 Session 可以使用链接。
6. `capabilities` 汇总来源能力。所有来源都缺少某个记录端口时，组合视图省略对应的 `meta.seq` 或 `meta.refs`。混合挂载仍需按路径查询 `capabilitiesAt(path)`，单凭入口存在无法判断目标是否支持。
7. `dispose()` 立即关闭新入口、取消订阅并等待在途操作完成。旧 IFile 和派生视图继续调用会失败；dispose 不删除数据或销毁共享来源。

`createFileSystemSource()` 直接接收已授权的 `IStorageBackend` 或只提供文件能力的 `FileStorageBackend`。只提供文件的来源由内部适配，保留分页、范围读取、校验器与条件写入。函数创建私有内存根，将来源挂到 `/source`，初始化的 `/etc`、`/dev` 留在内存中。应用关闭时先释放消费者，再调用返回对象的 `dispose()` 关闭来源。

只需当前目录的名称和类型时使用 `getChildren(path, {fields: 'entry'})`。遍历目录树可为 `walkTree` 设置 `limit`，回调返回 `false` 可停止后续分页。组合视图按路径段定位挂载和可见祖先，每次实际访问仍检查动态授权。搜索需要精确 `total` 时会遍历匹配范围，分页只限制保留的候选数量和返回节点的补充读取。需要所有子项的 `getChildren` 仍返回数组。大目录读取成本与限制见[读取性能记录](vfs-read-performance-review.md)。

`discoverFiles` 对支持分页的来源逐页调用 `source.list`，保留宿主列表过滤。目录内的忽略文件并行读取，按 .gitignore、.mindosignore、.nestosignore 的顺序应用。默认最多遍历 10,000 项，包含子目录和被过滤的候选，按需用 `maxEntries` 调整。预算耗尽后继续遍历返回 `EFBIG`。

内部 `DirectoryFS` 是可信目录适配器，`ScopedView` 只进行目录坐标转换；它不是独立授权服务。宿主不得将原始系统目录适配器交给受限 Session 来替代组合视图。

## 4. 宿主与系统目录

[IVFSManager](https://github.com/nest-agentos/vfs-core/blob/main/src/interfaces/services/vfs-manager.ts) 提供 initialize/dispose、openFileSystem(rootPath)、mounts/devices/plugins，以及明确的设备与系统操作。没有模块注册表、getEngine 或全局便捷读写接口。

`createVFS()` 的顺序：创建引擎 → 注册插件 → 创建 manager 并初始化根 → 注册 null/zero/random 和自定义设备 → 挂额外 backend → 从 `/etc` 创建 ConfigService → 写入缺省初始配置。失败时清理 manager；返回 `{ manager, config }`。

VFS 基础系统保留目录为 `/etc`、`/dev`。`/var/lib/kernel`、`/var/lib/sessions`（含跨 Session 的 `folders.seq` 文件夹索引）、`/home/admin` 和易失 `/run` 由平台/应用启动装配，不能把完整 NestOS 布局归因于 VFS 工厂。

Session 默认只暴露 `/attachments`，显式授权后增加 `/workspace` 等根下一层挂载。history、credentials、Kernel 记录不投影到用户文件上下文。Session 配置 CAS、draining 状态下重启后的拒绝访问和任务执行期间禁止重配由 `app-core` 的 SessionFilesService 管理（`backend/app-core/src/vfs/session-files.ts`，app-shell 仅 re-export），详见 C4 规范。

## 5. Path-based 存储后端

完整接口见 [backend.ts](https://github.com/nest-agentos/vfs-core/blob/main/src/interfaces/storage/backend.ts)。后端以自己的绝对路径为主键，不再有 IInodeStore/IMetaStore/IContentStore 或 mountId:ino 公共身份。

| 类别 | 方法或属性 |
| --- | --- |
| 结构 | stat、list、mkdir、delete、rename |
| 内容 | read → Uint8Array；write → FSNode |
| 元数据 | updateMetadata、setTags、getAllTags |
| 可选能力 | statType、listEntries、assertMutableSubtree、writeAtomic、replace、records、search、symlink/readlink、transaction |
| 生命周期 | init、close |

MemoryBackend 使用内存记录；IndexedDBBackend 使用 nodes/tags/records stores；LocalFSBackend 使用真实文件和 SQLite sidecar 元数据/records。LocalFS 的 `__tests__` 等目录保持原位置，不因名称前缀重定向到侧车。当前 IndexedDB schema 5 支持完整 v3/v4 数据库升级，补齐目录父路径和类型查询索引；更旧或缺失必需 store 的结构报错。SQLite schema 4 仍拒绝旧结构。

宿主 backend 挂载和用户视图挂载是两层路由。引擎将系统路径转换成 backend-local path；DirectoryContext/SeqFileOps 对 records 同样使用该 backend 的本地坐标。跨后端操作不能因为虚拟路径相邻而获得原子性。

没有 records 的目录来源不构造原生 seq/refs；ConfigService 可使用 JSON 文件。Kernel 必须要求真实的 transactionalSeqFiles，禁止用 JSON 整体覆盖降级成持久事务。

同一后端的同路径追加、偏移写、创建及标签更新按顺序执行。可选的 `writeAtomic` 把单文件条件检查和发布交给后端。IndexedDB 在同一读写事务中完成更新。Node LocalFS 分块生成暂存文件，在 SQLite 写事务中复核来源版本后发布，遇到竞争返回 `ECONFLICT`。只有修订号条件写入的来源仍走 `replace`，继续执行原有创建和修订号条件。没有原生原子操作或修订号的旧驱动只能协调共享同一 backend 实例的调用，无法保证跨实例互斥。

结构变更前，引擎检查祖先和子挂载。LocalFS 在 SQLite 快照内按路径范围分页检查固定布局元数据，IndexedDB 用只读事务分批检查选中子树。两者都在写事务内再次检查相关固定标记，遇到保护项返回 `EBUSY`。LocalFS 一旦持久化改名意图，就依照原有恢复流程读取该操作的回执。缺少布局端口的普通后端保留引擎逐项检查。

删除非空目录须显式传入 `{recursive: true}`。默认非递归，内存、本地、IndexedDB 后端都会拒绝删除含有子项的目录，避免留下不可达的子项。

`transferFileSystemEntry` 通过轻量目录项收集树，按文件复制原始字节和记录，再写入映射后的出站引用。强校验器与预读回执一致时只保留修订号，发布时带条件重读。跨来源移动删除前逐项复核目标的文件身份、强修订号或字节，以及已转移的记录和出站引用，随后复核源树。冲突保留源，已写入的目标项可能保留。多来源没有共同的原子提交，最后一次检查与删除之间仍存在竞争窗口。

Node 本地普通文件的 `version` 是用于乐观锁相等比较的数字指纹，包含设备、文件标识、大小、修改时间和状态变更时间。旧的毫秒版本应在升级后重新读取。排序使用 `modifiedAt`，条件替换优先使用实际读取返回的 `revision`。其他宿主若未提供数字版本，LocalFS 仍以修改时间回退。

## 6. 文件事务与记录事务

两种事务不能互换：

| 接口 | 当前保证 |
| --- | --- |
| `driver.transaction(fn)` | 事件按提交重放/回滚丢弃；文件数据原子性取决于 backend，不凭函数名称保证回滚 |
| `FileSystemView.transaction(scopePath, fn)` | 宿主显式限定挂载；要求来源声明 atomicFileTransactions；跨挂载拒绝 |
| `meta.seq.readTransaction(fn, scopePath?)` | 在同一后端的只读事务内组合多项读取 |
| `meta.seq.transaction(fn, scopePath?)` | 同一受支持 records backend 内跨 SeqFile 的读写、CAS、increment、append 原子提交 |

当前 Memory/IndexedDB/LocalFS 的普通文件 transaction 包装不提供跨操作文件 ACID；组合视图会拒绝不具备 atomicFileTransactions 的来源。底层单次 IndexedDB 操作的事务不等于多次文件操作的共同事务。

SeqFile 事务只操作记录。单挂载组合视图可以省略第二个参数，多挂载组合视图须提供一个目标路径选择来源。嵌套视图逐层转换路径，访问其他挂载返回 `EXMOUNT`。事务回调结束后句柄失效。需要读后修改时在回调内使用 `tx.increment`、`tx.append` 或 `tx.compareAndSet`。事务内只等待相关存储操作，避免 IndexedDB 在外部异步工作期间自动提交。支持链接的来源会被拒绝。

一次读取多文件的已知键可调用 `getEntriesMany`。引擎按路径及键去重，返回顺序和重复位置与请求一致，缺失项返回 `null`。同一后端复用一次读快照，驱动按存储上限拆成多批。键名遍历可使用 `@nestos/vfs-core/seq` 的 `seqKeys` 或 `seq.keys.page.v1`，需要值时用 `walkEntries` 的 `order: 'key'` 和排他游标 `after`。

写入单文件的多项变更用 `seq.setEntries`。支持 `setRecordFields` 的驱动在一个事务内分批合并字段，其他驱动在事务内按序逐项写入。`setAllRecordFields` 仍表示整行替换。IndexedDB 的 `hasRecordNode` 在同一原生事务中查询节点主键，避免复制文件正文和改名竞争。LocalFS 沿用已有命名空间快照。显式记录事务可操作稀疏记录，调用方需要在同一挂载内维护记录所属路径。

```ts
const seq = fs.meta.seq;
if (!seq?.transaction || !fs.capabilities.transactionalSeqFiles) {
  throw new Error('Transactional records are required');
}
await seq.transaction(async tx => {
  const accepted = await tx.compareAndSet('/state.seq', 'revision', {
    expected: '1', value: '2',
  });
  if (!accepted) throw new Error('Revision conflict');
  await tx.setEntry('/events.seq', 'event/2', JSON.stringify({ type: 'updated' }));
});
```

大文件/artifact 先写内容，再提交记录引用；记录回滚只可能留下未引用内容，不能保证文件也回滚。掉电持久性和进程故障验收由具体 backend/平台给出证据。

## 7. 附件、标签、记录和引用

[IFSMetaDriver](https://github.com/nest-agentos/vfs-core/blob/main/src/interfaces/services/fs-meta-driver.ts) 聚合 assets/tags、可选 seq/refs/watcher。空附件/标签返回空值；能力不支持、越权、来源失效不能被包装成“没有数据”。

普通文档伴生目录为 `_report.md/`，首次 putAsset 按需创建；rename/move 默认跟随，delete 按 assetDirStrategy 处理。内部状态通过 metadata 标记，不能把所有下划线目录都当作任意可访问的附件。`IFile` 用 `path` 和 `getNode()` 提供路径和节点信息，主内容使用 `read(options)` 和 `write(data, options)`。已知附件名时用 `file.asset(name)`，在当前视图检查类型和授权后直接访问。枚举用 `file.listAssets()` 读取轻量目录项。按宿主路径管理附件目录使用 `IFSMetaDriver.assets`。同次标签查询对同一来源只取一次索引，各挂载别名分别检查授权和遮蔽。

Session 上传使用该 Session 的 `attachments/`，Round/history 存在业务记录中。普通文档 IMDXFile 附件模型继续使用，但不再存在 ChatFileHandle 或 `.chat` 文件身份。

搜索不直接返回 assetdir 内部命中：映射到可见宿主文件并去重。标签枚举、refs 两端和元数据返回都经过视图范围过滤；records 不能借原始路径访问相邻 Session 账本。

前缀约定为 `.` 隐藏、`_` 伴生目录、`__` 内部名称；默认列表依据 includeHidden/includeAssetDirs/includeInternalDirs 过滤。文件名规则拒绝空名、`.`/`..`、路径分隔符、超长名称和单下划线前缀，允许点和双下划线。前缀不是操作系统权限，也不存在“只有系统模块能创建点文件”的旧规则。

## 8. 事件、插件与设备

[FSEvent](https://github.com/nest-agentos/vfs-core/blob/main/src/interfaces/core/events.ts) 携带 type/payload/timestamp，可附 fromTransaction、mountId、viewId、revision。载荷采用路径，不是旧 nodeId/parentId：

| 事件 | 主要载荷 |
| --- | --- |
| node:created / node:updated | nodes 数组，path 与 parentPath/type 或 changedFields |
| node:deleted | requestedPaths、allDeletedPaths |
| node:moved / node:renamed | nodes 数组，oldPath/newPath 与父路径或名称 |
| node:copied | copies 数组，sourcePath/targetPath/targetParentPath |
| seq:committed | paths 数组，记录提交后发出 |
| mount:added / mount:removed | mountPath、mountId |
| error | code、message、operation、path 等 |

事件在所属层完成写入后发出；记录回滚不发成功通知。事务事件缓冲在提交后逐条重放，回滚丢弃。视图订阅只投递获授权的映射事件，并添加本视图身份；来源挂载使用 mount:added / mount:removed，视图释放由其生命周期拥有者管理。

PluginPipeline 是可信宿主注册的中间件链。它按优先级执行 before/core/after，可修改参数、短路或调整结果。设备注册也属于宿主，manager.openDevice 返回独立句柄；流式设备使用 write/readStream/close。Session 文件视图禁用设备节点，LLM 等工具通过授权 adapter 调用。

ConfigService 使用注入的 `/etc` 来源，有 records 时用 `.seq`，否则 `.json`，提供 getString/getNumber/getBoolean/getJson、批量写入和 onChange。配置缓存和通知是服务本地机制，不能当作跨进程一致订阅协议。

## 9. 验证与未覆盖边界

当前测试位于 `https://github.com/nest-agentos/vfs-core/blob/main/tests`：01–12 覆盖 CRUD、目录、assets/tags/refs/seq、链接、事务、搜索、事件、挂载和配置；18–22 覆盖 pipe、回归、组合视图、复制、归档与生命周期。IndexedDB 和 LocalFS 测试位于各自包，平台 Session 装配测试在 app-shell。

重点验收不止“能读写”：包括路径逃逸、只读写入、旧句柄撤销、来源关闭、records 坐标、事务回滚、搜索和事件信息泄漏、挂载覆盖及应用退出顺序。验证范围、命令及历史结果见 [实现状态](vfs-implementation-status.md)，当前结果以对应版本重新执行为准。

仍需独立验收或扩展的能力：完整原生进程隔离、真实 GUI/Tauri 全机编译、多宿主同时改挂载/历史、完整 Session/Kernel 系统备份及业务 GC。当前 watcher 类型保留，但 DirectoryFS 和组合视图未提供 OS 文件 watcher。普通文件跨操作原子事务也不能以现有透传实现宣称完成。


## 2026-09-14：跨宿主批量路径类型检查

VFS 的路径前缀检查使用不读取 sidecar 元数据的 getNodeType/statType，嵌套视图也保持该路径；同批前缀通过 Node statMany 或 Tauri fs_stat_many 读取，保留逐路径权限检查。宿主响应条数不匹配时拒绝所有等待者，单个链接不影响同批合法路径。

Node lstat 与 Rust symlink_metadata 保留符号链接/普通文件类型，Tauri 映射不丢字段，DirectoryDriver 不再把权限错误吞成空节点。真实文件系统回归复现了原先链接指向挂载根外文件并被读取的问题；修复后该视图读取被拒绝。此检查不构成抵御恶意并发替换路径的原子防护，也不替代原生进程沙箱。

读取与 rename journal 恢复仍处于同一事务；不使用实例内「日志曾经干净」作为跨进程跳过恢复的依据。真实两个进程覆盖读者先打开、写者在文件 rename 后 SIGKILL、原读者恢复目标记录的 root/module 两条路径。新增 sidecarStats 统计逻辑方法调用（含事务回调），不把该数字等同于真实 IPC 数。

本批完成批量类型检查、链接拒绝和跨进程恢复这条链；P0-02 的桌面 ≤2 秒 / ≤100 次 IPC 仍开放，需继续对正确实现减少宿主往返并重测。

隔离快照验证：VFS 175、LocalFS 69、Kernel 239、app-core 92、Tauri stat 映射 2、Rust 34 项通过，共 611 项；VFS/LocalFS/Tauri 类型检查、Tauri 前端构建与文档检查通过。未替代真实窗口及恶意路径替换竞态验收。


## 2026-09-14：跨宿主并发保存与编辑器失败重试

Node 使用 UUID + wx 独占创建临时文件，Rust 以 create_new 创建候选文件并跳过已占用名称；并发写入不共享临时文件，不覆盖其他写者的临时内容。写完后 rename 发布，失败清理本次临时文件，原目标保持。两端测试覆盖并发完整值与发布失败后的原内容/目录保留。

SaveManager 修复同步抛错后把已完成 Promise 留作正在保存、导致后续重试失效的问题；没有保存回调时最终保存直接返回并保留 dirty。真实 Node 文件写入接入 SaveManager 的回归覆盖：发布失败 → 原文件保留且 dirty → 编辑新内容 → 重试成功且 dirty 清除。

隔离快照：LocalFS 74、MDX 11、Rust 36 项测试通过，共 121 项；LocalFS/MDX/Tauri 类型检查、Tauri 前端构建与文档检查通过。P0-02 真实窗口保存失败/重试、其他平台行为与最终全仓验收仍开放；原子 rename 不代表断电 fsync 持久性。


## 2026-09-14：数据库初始化失败与定向释放

Tauri sidecar.close 显式传入当前 databaseUrl，避免无参数关闭所有池；初始化的 schema 读取、建表或版本检查失败统一释放本次池，失败与清理错误同时发生时保留 AggregateError 及原始 cause。事务内句柄不能关闭数据库池。通过真实 plugin-sql JavaScript 门面的宿主调用桩验证定向关闭、其他池继续可用及不兼容版本只关闭一次，不作为真实原生多池窗口验收。

LocalFS 不再把探针不可用、未知/空结果、普通探针关闭错误当成损坏。只在明确完整性诊断或 SQLITE_CORRUPT/SQLITE_NOTADB 时沿用重建流程，否则保留数据库文件并抛出原初始化错误。三个误删窗口修复前均实际导致测试文件被删，修复后保留；另补空结果边界，既有真实损坏数据库重建回归仍通过。

隔离 LocalFS 78、app-shell 193 项测试通过，共 271 项，另有 30 项既有跳过；LocalFS/Tauri 类型检查、Tauri 前端构建与文档检查通过。P0-02 真实窗口 Session 关闭/删除与故障恢复、完整持久性验收仍开放。
