import {createModuleLogger, sha256HexSync} from '@nestos/common';
import type {ProjectRemoteMountService, RemoteFileSourceProvider, RemoteProcessHandle} from '../projects/remote-mounts';
import type {ChangeSnapshot, DreamChangeSource} from './change-source';

const log = createModuleLogger('dream-git-history');

export interface DreamGitReadOptions {
    sinceCommit?: string;
    cursor?: string | null;
    operationId?: string;
    onRepository?: (name: string) => void;
    includeBody?: boolean;
    chronological?: boolean;
}

export interface DreamGitRepository {path: string; name: string}

export async function listDreamGitRepositories(remote: ProjectRemoteMountService, provider: RemoteFileSourceProvider,
    projectId: string, connectionId: string): Promise<DreamGitRepository[]> {
    const started = Date.now(), operationId = `${projectId}:${connectionId}`;
    let stage = 'binding';
    try {
        const {process, repositoryBinding} = await acquireReadOnlyGit(remote, provider, {projectId, connectionId});
        try {
            stage = 'discover';
            const {stdout, code} = await process.nativeShell.exec('sh', [
                '-c',
                'find . -maxdepth 5 \\( -name node_modules -o -name target -o -name dist -o -name .venv -o -name .git \\) -prune -print 2>/dev/null | grep -E "(^|/)\\.git$" | head -n 128',
            ], {cwd: '/workspace', timeoutMs: 8000});
            const repos: DreamGitRepository[] = [];
            const seen = new Set<string>();
            if (code === 0 && stdout.trim()) {
                for (const raw of stdout.split('\n')) {
                    const trimmed = raw.trim();
                    if (!trimmed) continue;
                    const normalized = trimmed.replace(/^\.\//, '').replace(/\/?\.git$/, '');
                    const repoPath = normalized ? '/' + normalized : '/';
                    if (seen.has(repoPath)) continue;
                    seen.add(repoPath);
                    repos.push({path: repoPath, name: repositoryName(repoPath, repositoryBinding[3])});
                }
            }
            repos.sort((a, b) => a.path === '/' ? -1 : b.path === '/' ? 1 : a.path.localeCompare(b.path));
            log.info('dream.git.repos', {operationId, stage, result: 'success', count: repos.length, durationMs: Date.now() - started});
            return repos;
        } finally {await process.release();}
    } catch (error) {
        const code = error instanceof Error && /^DREAM_GIT_[A-Z_]+$/.test(error.message) ? error.message : 'DREAM_GIT_READ_FAILED';
        log.warn('dream.git.repos', {operationId, stage, result: 'failure', code, durationMs: Date.now() - started});
        throw new Error(code);
    }
}

export async function readDreamGitHistory(remote: ProjectRemoteMountService, provider: RemoteFileSourceProvider,
    source: DreamChangeSource, options?: DreamGitReadOptions): Promise<ChangeSnapshot> {
    const started = Date.now(), operationId = options?.operationId ?? source.id;
    let stage = 'binding';
    try {
        const {process, repositoryBinding} = await acquireReadOnlyGit(remote, provider, source);
        try {
            stage = 'repository';
            const repo = await resolveRepository(process, source);
            options?.onRepository?.(repositoryName(repo.path, repositoryBinding[3]));
            stage = 'head';
            const {branch, head} = await checkedOutHead(process, repo.cwd);
            stage = 'history';
            const scope = sha256HexSync(JSON.stringify([source.projectId, source.connectionId, repositoryBinding,
                repo.path, repo.source.directory, [...repo.source.exclude].sort(), source.since]));
            const snapshot = options?.chronological
                ? await readChronologicalBatch(process, repo.cwd, repo.source, {head, branch, scope}, options)
                : await readLatestBatch(process, repo.cwd, repo.source, head, options);
            log.info('dream.git.read', {operationId, stage, result: 'success', count: snapshot.scanned,
                hasMore: !!snapshot.hasMore, durationMs: Date.now() - started});
            return snapshot;
        } finally {await process.release();}
    } catch (error) {
        const code = error instanceof Error && /^DREAM_GIT_[A-Z_]+$/.test(error.message) ? error.message : 'DREAM_GIT_READ_FAILED';
        log.warn('dream.git.read', {operationId, stage, result: 'failure', code, durationMs: Date.now() - started});
        throw new Error(code);
    }
}

async function acquireReadOnlyGit(remote: ProjectRemoteMountService, provider: RemoteFileSourceProvider,
    source: Pick<DreamChangeSource, 'projectId' | 'connectionId'>) {
    const root = remote.list(source.projectId).find(mount => mount.at === '/');
    if (!root?.serverProjectId || root.connectionId !== source.connectionId || !provider.projects || !provider.projectProcess) {
        log.warn('dream.git.unavailable', {projectId: source.projectId, connectionId: source.connectionId, reason: 'missing_project_binding', hasRoot: !!root, hasServerProject: !!root?.serverProjectId});
        throw new Error('DREAM_GIT_UNAVAILABLE');
    }
    const connection = await remote.resolveConnection(source.connectionId, {timeoutMs: 5000});
    const client = provider.projects(connection);
    const project = await client.read(root.serverProjectId, {timeoutMs: 5000}).finally(() => client.close());
    const caps = await remote.executionCapabilities(source.connectionId, {timeoutMs: 5000});
    if (project.id !== root.serverProjectId || project.revision !== root.serverProjectRevision || caps.serverId !== root.serverId)
        throw new Error('DREAM_GIT_BINDING_CHANGED');
    const isSandboxReadOnly = caps.pathModel === 'virtual-root'
        && caps.executionModel === 'sandbox'
        && caps.workspaceConsistency === 'isolated'
        && caps.readOnlyEnforcement === 'kernel-enforced';
    const isNativeCooperative = caps.pathModel === 'host-mapped'
        && caps.executionModel === 'trusted-cooperative-host'
        && caps.workspaceConsistency === 'cooperative'
        && caps.readOnlyEnforcement === 'none';
    if (!caps.serverId || !caps.process.exec || !caps.processEpoch || (!isSandboxReadOnly && !isNativeCooperative)) {
        log.warn('dream.git.unavailable', {
            projectId: source.projectId, connectionId: source.connectionId, reason: 'unsupported_capabilities',
            executionModel: caps.executionModel, workspaceConsistency: caps.workspaceConsistency,
            readOnlyEnforcement: caps.readOnlyEnforcement, pathModel: caps.pathModel,
            hasExec: !!caps.process.exec, hasEpoch: !!caps.processEpoch,
        });
        throw new Error('DREAM_GIT_UNAVAILABLE');
    }
    const mounts = [
        {alias: project.alias, path: project.path, at: '/workspace', access: 'ro' as const},
        ...project.mounts.map(mount => ({...mount, access: 'ro' as const})),
    ];
    const process = await provider.projectProcess(connection, project, {serverId: caps.serverId, epoch: caps.processEpoch, cwd: '/workspace', mounts});
    return {process, repositoryBinding: [caps.serverId, project.id, project.alias, project.path]};
}

const isCommit = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value);
type GitPosition = {head: string; base: string | null; offset: number};
const git = (process: RemoteProcessHandle, cwd: string, args: string[]) =>
    process.nativeShell.exec('git', args, {cwd, timeoutMs: 5000});

async function resolveRepository(process: RemoteProcessHandle, source: DreamChangeSource) {
    if (source.directory !== '/') {
        const cwd = '/workspace' + source.directory;
        const prefix = await git(process, cwd, ['rev-parse', '--show-prefix']);
        if (prefix.code === 0 && !prefix.stdout.trim()) {
            const exclude = source.exclude.map(path => path.slice(source.directory.length));
            return {cwd, path: source.directory, source: {...source, directory: '/', exclude}};
        }
    }
    const prefix = await git(process, '/workspace', ['rev-parse', '--show-prefix']);
    if (prefix.code !== 0) throw new Error('DREAM_GIT_HEAD_UNAVAILABLE');
    if (prefix.stdout.trim()) throw new Error('DREAM_GIT_REPOSITORY_OUTSIDE_SCOPE');
    return {cwd: '/workspace', path: '/', source};
}

export function repositoryName(path: string, rootPath = ''): string {
    const root = rootPath.split('/').filter(Boolean).at(-1) ?? 'root';
    if (path === '/') return root;
    const relative = path.slice(1);
    return relative === root ? '.' + path : relative;
}

async function checkedOutHead(process: RemoteProcessHandle, cwd: string) {
    const branchRef = ['symbolic-ref', '--quiet', 'HEAD'];
    const first = await git(process, cwd, branchRef);
    if (first.code === 1) throw new Error('DREAM_GIT_DETACHED_HEAD');
    const branch = first.stdout.trim();
    if (first.code !== 0 || !branch.startsWith('refs/heads/')) throw new Error('DREAM_GIT_HEAD_UNAVAILABLE');
    const rev = await git(process, cwd, ['rev-parse', '--verify', branch + '^{commit}']);
    const head = rev.stdout.trim();
    if (rev.code !== 0 || !isCommit(head)) throw new Error('DREAM_GIT_HEAD_UNAVAILABLE');
    const last = await git(process, cwd, branchRef);
    if (last.code !== 0 || last.stdout.trim() !== branch) throw new Error('DREAM_GIT_HEAD_CHANGED');
    return {branch, head};
}

function decodeCursor(raw: string | null | undefined, scope: string): Record<string, GitPosition> {
    if (raw == null) return {};
    if (isCommit(raw)) throw new Error('DREAM_GIT_LEGACY_CURSOR_UNSCOPED');
    let value;
    try {value = JSON.parse(raw);} catch {throw new Error('DREAM_GIT_CURSOR_INVALID');}
    if (value?.version !== 1 || !/^[a-f0-9]{64}$/.test(value.scope) || !value.positions || typeof value.positions !== 'object'
        || Array.isArray(value.positions) || !Object.entries(value.positions).every(([key, p]) => /^[a-f0-9]{64}$/.test(key) && validPosition(p)))
        throw new Error('DREAM_GIT_CURSOR_INVALID');
    if (value.scope !== scope) throw new Error('DREAM_GIT_SCOPE_CHANGED');
    return value.positions;
}

function validPosition(value: unknown): value is GitPosition {
    const p = value as GitPosition | null;
    return !!p && isCommit(p.head) && (p.base === null || isCommit(p.base))
        && Number.isSafeInteger(p.offset) && p.offset >= 0 && (p.offset > 0 || p.base === null);
}

async function assertReachable(process: RemoteProcessHandle, cwd: string, commit: string, head: string) {
    if (commit === head) return;
    const result = await git(process, cwd, ['--no-replace-objects', 'merge-base', '--is-ancestor', commit, head]);
    if (result.code === 1) throw new Error('DREAM_GIT_HISTORY_DIVERGED');
    if (result.code !== 0) throw new Error('DREAM_GIT_CURSOR_COMMIT_UNAVAILABLE');
}

async function readChronologicalBatch(process: RemoteProcessHandle, cwd: string, source: DreamChangeSource,
    checkout: {head: string; branch: string; scope: string}, options: DreamGitReadOptions): Promise<ChangeSnapshot> {
    const {head, scope} = checkout;
    const branch = sha256HexSync(checkout.branch);
    const positions = decodeCursor(options.cursor ?? options.sinceCommit, scope);
    const prior = positions[branch];
    if (prior) await assertReachable(process, cwd, prior.head, head);
    if (prior?.base) await assertReachable(process, cwd, prior.base, prior.head);
    if (prior && !prior.offset && prior.head === head) return {...commitSnapshot('', source.maxEntries), cursor: options.cursor};
    const from = prior?.offset ? prior.base : prior?.head;
    const target = prior?.offset ? prior.head : head;
    const offset = prior?.offset ?? 0;
    const {batch, hasMore} = await listPage(process, cwd, source, from ?? undefined, target, offset);
    const snapshot = await readBatchDetails(process, cwd, batch, !!options.includeBody);
    positions[branch] = hasMore ? {head: target, base: from ?? null, offset: offset + batch.length}
        : {head: target, base: null, offset: 0};
    const cursor = JSON.stringify({version: 1, scope, positions});
    if (cursor.length > 4096) throw new Error('DREAM_GIT_CURSOR_LIMIT');
    return {...snapshot, cursor, hasMore: hasMore || target !== head};
}

async function listPage(process: RemoteProcessHandle, cwd: string, source: DreamChangeSource, from: string | undefined,
    target: string, offset: number) {
    const count = await git(process, cwd, gitRevListArguments(source, from, target, ['--count']));
    if (count.code !== 0) throw new Error('DREAM_GIT_LOG_FAILED');
    const total = Number(count.stdout.trim());
    if (!/^\d+$/.test(count.stdout.trim()) || !Number.isSafeInteger(total) || offset > 0 && offset >= total)
        throw new Error('DREAM_GIT_RESULT_INVALID');
    const size = Math.min(total - offset, source.maxEntries);
    if (!size) return {batch: [], hasMore: false};
    // Git applies skip and max-count before reversing the selected slice.
    const slice = ['--reverse', '--skip=' + (total - offset - size), '--max-count=' + size];
    const list = await git(process, cwd, gitRevListArguments(source, from, target, slice));
    if (list.code !== 0) throw new Error('DREAM_GIT_LOG_FAILED');
    const batch = list.stdout.trim().split(/\r?\n/);
    if (batch.length !== size || batch.some(hash => !isCommit(hash)) || new Set(batch).size !== size)
        throw new Error('DREAM_GIT_RESULT_INVALID');
    return {batch, hasMore: offset + size < total};
}

async function readBatchDetails(process: RemoteProcessHandle, cwd: string, batch: string[], includeBody: boolean): Promise<ChangeSnapshot> {
    if (!batch.length) return commitSnapshot('', 0);
    const format = includeBody ? '--format=%H%x00%ct%x00%s%x00%b' : '--format=%H%x00%ct%x00%s';
    const detail = await git(process, cwd, [
        '--no-pager', '--no-replace-objects', '-c', 'log.showSignature=false', 'log', '-z', '--no-walk=unsorted', format,
        '--no-show-signature', '--no-ext-diff', '--no-textconv', ...batch,
    ]);
    if (detail.code !== 0) throw new Error('DREAM_GIT_LOG_FAILED');
    const snapshot = commitSnapshot(detail.stdout, batch.length, includeBody);
    const commits = JSON.parse(snapshot.text) as Array<{commit: string}>;
    if (commits.length !== batch.length || commits.some((row, index) => row.commit !== batch[index]))
        throw new Error('DREAM_GIT_RESULT_INVALID');
    return snapshot;
}

async function readLatestBatch(process: RemoteProcessHandle, cwd: string, source: DreamChangeSource, head: string,
    options?: DreamGitReadOptions): Promise<ChangeSnapshot> {
    if (options?.sinceCommit) {
        if (!isCommit(options.sinceCommit)) throw new Error('DREAM_GIT_CURSOR_INVALID');
        await assertReachable(process, cwd, options.sinceCommit, head);
    }
    const result = await git(process, cwd, gitLogArguments(source, options, head));
    if (result.code !== 0) throw new Error('DREAM_GIT_LOG_FAILED');
    return commitSnapshot(result.stdout, source.maxEntries, !!options?.includeBody);
}

export function gitRevListArguments(source: Pick<DreamChangeSource, 'directory' | 'exclude' | 'since'>, sinceCommit?: string, head = 'HEAD', page = ['--reverse']): string[] {
    const includes = source.directory === '/' ? [] : [':(top,literal)' + source.directory.slice(1)];
    const excludes = source.exclude.map(path => ':(top,exclude,literal)' + path.slice(1));
    const rev = sinceCommit ? `${sinceCommit}..${head}` : head;
    const sinceArg = !sinceCommit && source.since !== undefined && Number.isSafeInteger(source.since) && source.since >= 0
        ? [`--since=@${Math.floor(source.since / 1000)}`] : [];
    return ['--no-pager', '--no-replace-objects', 'rev-list', '--topo-order', ...page, ...sinceArg, rev, '--', ...includes, ...excludes];
}

export function gitLogArguments(source: Pick<DreamChangeSource, 'directory' | 'exclude' | 'maxEntries' | 'since'>, options?: DreamGitReadOptions, head = 'HEAD'): string[] {
    const includes = source.directory === '/' ? [] : [':(top,literal)' + source.directory.slice(1)];
    const excludes = source.exclude.map(path => ':(top,exclude,literal)' + path.slice(1));
    const rev = options?.sinceCommit && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(options.sinceCommit) ? `${options.sinceCommit}..${head}` : head;
    const format = options?.includeBody ? '--format=%H%x00%ct%x00%s%x00%b' : '--format=%H%x00%ct%x00%s';
    const sinceArg = source.since !== undefined && Number.isSafeInteger(source.since) && source.since >= 0
        ? [`--since=@${Math.floor(source.since / 1000)}`] : [];
    return ['--no-pager', '--no-replace-objects', '-c', 'log.showSignature=false', 'log', '-z', format,
        '--no-show-signature', '--no-ext-diff', '--no-textconv', ...sinceArg, '-n', String(source.maxEntries), rev, '--', ...includes, ...excludes];
}

function commitSnapshot(stdout: string, limit: number, includeBody = false): ChangeSnapshot {
    if (new TextEncoder().encode(stdout).length > 32768) throw new Error('DREAM_GIT_LIMIT');
    const fields = stdout ? stdout.split('\0') : [];
    if (fields.at(-1) === '') fields.pop();
    const stride = includeBody ? 4 : 3;
    if (fields.length % stride !== 0 || fields.length / stride > limit) throw new Error('DREAM_GIT_RESULT_INVALID');
    const commits = [];
    for (let index = 0; index < fields.length; index += stride) {
        const [commit, timestamp, subject, rawBody] = fields.slice(index, index + stride);
        if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(commit) || !/^\d{1,12}$/.test(timestamp)) throw new Error('DREAM_GIT_RESULT_INVALID');
        const body = includeBody && rawBody?.trim() ? rawBody.trim().slice(0, 2000) : undefined;
        commits.push({commit, time: Number(timestamp), subject, ...(body ? {body} : {})});
    }
    const text = JSON.stringify(commits);
    if (new TextEncoder().encode(text).length > 32768) throw new Error('DREAM_GIT_LIMIT');
    return {text, hash: sha256HexSync(text), scanned: commits.length, directories: 0};
}
