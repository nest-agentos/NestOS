import {createModuleLogger, sha256HexSync} from '@nestos/common';
import type {ProjectRemoteMountService, RemoteFileSourceProvider, RemoteProcessHandle} from '../projects/remote-mounts';
import type {ChangeSnapshot, DreamChangeSource} from './change-source';

const log = createModuleLogger('dream-git-history');

export interface DreamGitReadOptions {
    sinceCommit?: string;
    includeBody?: boolean;
    chronological?: boolean;
}

export interface DreamGitRepository {path: string; name: string}

export async function listDreamGitRepositories(remote: ProjectRemoteMountService, provider: RemoteFileSourceProvider,
    projectId: string, connectionId: string): Promise<DreamGitRepository[]> {
    const started = Date.now(), operationId = `${projectId}:${connectionId}`;
    let stage = 'binding';
    try {
        const process = await acquireReadOnlyGit(remote, provider, {projectId, connectionId});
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
                    repos.push({path: repoPath, name: repoPath === '/' ? '/ (root)' : repoPath});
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
    const started = Date.now(), operationId = source.id;
    let stage = 'binding';
    try {
        const process = await acquireReadOnlyGit(remote, provider, source);
        try {
            stage = 'history';
            const repoCwd = source.directory === '/' ? '/workspace' : '/workspace' + source.directory;
            const nestedCheck = source.directory !== '/'
                ? await process.nativeShell.exec('git', ['rev-parse', '--show-prefix'], {cwd: repoCwd, timeoutMs: 3000}).catch(() => ({code: 1, stdout: 'non-empty', stderr: ''}))
                : {code: 1, stdout: 'non-empty', stderr: ''};
            const isNestedRepo = nestedCheck.code === 0 && nestedCheck.stdout.trim() === '';
            const execCwd = isNestedRepo ? repoCwd : '/workspace';
            const effectiveSource = isNestedRepo ? {...source, directory: '/'} : source;
            if (options?.chronological) {
                const snapshot = await readChronologicalBatch(process, execCwd, effectiveSource, options, operationId, started);
                log.info('dream.git.read', {operationId, stage, result: 'success', count: snapshot.scanned, hasMore: !!snapshot.hasMore, durationMs: Date.now() - started});
                return snapshot;
            }
            const rangeArgs = gitLogArguments(effectiveSource, options);
            let result = await process.nativeShell.exec('git', rangeArgs, {cwd: execCwd, timeoutMs: 5000});
            if (result.code !== 0 && options?.sinceCommit) {
                log.warn('dream.git.rebaseFallback', {operationId, stage, result: 'fallback', code: 'DREAM_GIT_REBASE_BASELINE', durationMs: Date.now() - started});
                result = await process.nativeShell.exec('git', gitLogArguments(effectiveSource, {...options, sinceCommit: undefined}), {cwd: execCwd, timeoutMs: 5000});
            }
            if (result.code !== 0) throw new Error('DREAM_GIT_LOG_FAILED');
            const snapshot = commitSnapshot(result.stdout, source.maxEntries, !!options?.includeBody);
            log.info('dream.git.read', {operationId, stage, result: 'success', count: snapshot.scanned, durationMs: Date.now() - started});
            return snapshot;
        } finally {await process.release();}
    } catch (error) {
        const code = error instanceof Error && /^DREAM_GIT_[A-Z_]+$/.test(error.message) ? error.message : 'DREAM_GIT_READ_FAILED';
        log.warn('dream.git.read', {operationId, stage, result: 'failure', code, durationMs: Date.now() - started});
        throw new Error(code);
    }
}

async function acquireReadOnlyGit(remote: ProjectRemoteMountService, provider: RemoteFileSourceProvider,
    source: Pick<DreamChangeSource, 'projectId' | 'connectionId'>): Promise<RemoteProcessHandle> {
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
    return provider.projectProcess(connection, project, {serverId: caps.serverId, epoch: caps.processEpoch, cwd: '/workspace', mounts});
}

async function readChronologicalBatch(process: RemoteProcessHandle, cwd: string,
    source: DreamChangeSource, options: DreamGitReadOptions, operationId: string, started: number): Promise<ChangeSnapshot> {
    const validCommit = options.sinceCommit && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(options.sinceCommit) ? options.sinceCommit : undefined;
    let revList = await process.nativeShell.exec('git', gitRevListArguments(source, validCommit), {cwd, timeoutMs: 5000});
    let activeCursor = validCommit;
    if (revList.code !== 0 && validCommit) {
        log.warn('dream.git.rebaseFallback', {operationId, stage: 'history', result: 'fallback', code: 'DREAM_GIT_REBASE_BASELINE', durationMs: Date.now() - started});
        activeCursor = undefined;
        revList = await process.nativeShell.exec('git', gitRevListArguments(source, undefined), {cwd, timeoutMs: 5000});
    }
    if (revList.code !== 0) throw new Error('DREAM_GIT_LOG_FAILED');
    const allHashes = revList.stdout.split('\n').map(line => line.trim()).filter(line => /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(line));
    if (!allHashes.length) {
        return {text: '[]', hash: sha256HexSync('[]'), scanned: 0, directories: 0, cursor: activeCursor ?? null, hasMore: false};
    }
    const batch = allHashes.slice(0, source.maxEntries);
    const hasMore = allHashes.length > batch.length;
    const format = options.includeBody ? '--format=%H%x00%ct%x00%s%x00%b' : '--format=%H%x00%ct%x00%s';
    const detail = await process.nativeShell.exec('git', [
        '--no-pager', '-c', 'log.showSignature=false', 'log', '-z', '--no-walk=unsorted', format,
        '--no-show-signature', '--no-ext-diff', '--no-textconv', ...batch,
    ], {cwd, timeoutMs: 5000});
    if (detail.code !== 0) throw new Error('DREAM_GIT_LOG_FAILED');
    const snapshot = commitSnapshot(detail.stdout, source.maxEntries, !!options.includeBody);
    return {...snapshot, cursor: batch[batch.length - 1], hasMore};
}

export function gitRevListArguments(source: Pick<DreamChangeSource, 'directory' | 'exclude' | 'since'>, sinceCommit?: string): string[] {
    const includes = source.directory === '/' ? [] : [':(top,literal)' + source.directory.slice(1)];
    const excludes = source.exclude.map(path => ':(top,exclude,literal)' + path.slice(1));
    const rev = sinceCommit ? `${sinceCommit}..HEAD` : 'HEAD';
    const sinceArg = !sinceCommit && source.since !== undefined && Number.isSafeInteger(source.since) && source.since >= 0
        ? [`--since=@${Math.floor(source.since / 1000)}`] : [];
    return ['--no-pager', 'rev-list', '--reverse', ...sinceArg, rev, '--', ...includes, ...excludes];
}

export function gitLogArguments(source: Pick<DreamChangeSource, 'directory' | 'exclude' | 'maxEntries' | 'since'>, options?: DreamGitReadOptions): string[] {
    const includes = source.directory === '/' ? [] : [':(top,literal)' + source.directory.slice(1)];
    const excludes = source.exclude.map(path => ':(top,exclude,literal)' + path.slice(1));
    const rev = options?.sinceCommit && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(options.sinceCommit) ? `${options.sinceCommit}..HEAD` : 'HEAD';
    const format = options?.includeBody ? '--format=%H%x00%ct%x00%s%x00%b' : '--format=%H%x00%ct%x00%s';
    const sinceArg = source.since !== undefined && Number.isSafeInteger(source.since) && source.since >= 0
        ? [`--since=@${Math.floor(source.since / 1000)}`] : [];
    return ['--no-pager', '-c', 'log.showSignature=false', 'log', '-z', format,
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
