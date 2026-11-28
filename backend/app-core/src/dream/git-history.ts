import {createModuleLogger, sha256HexSync} from '@nestos/common';
import type {ProjectRemoteMountService, RemoteFileSourceProvider, RemoteProcessHandle} from '../projects/remote-mounts';
import type {ChangeSnapshot, DreamChangeSource} from './change-source';

const log = createModuleLogger('dream-git-history');

export interface DreamGitReadOptions {
    sinceCommit?: string;
    includeBody?: boolean;
}

export async function readDreamGitHistory(remote: ProjectRemoteMountService, provider: RemoteFileSourceProvider,
    source: DreamChangeSource, options?: DreamGitReadOptions): Promise<ChangeSnapshot> {
    const started = Date.now(), operationId = source.id;
    let stage = 'binding';
    try {
        const process = await acquireReadOnlyGit(remote, provider, source);
        try {
            stage = 'history';
            const rangeArgs = gitLogArguments(source, options);
            let result = await process.nativeShell.exec('git', rangeArgs, {cwd: '/workspace', timeoutMs: 5000});
            if (result.code !== 0 && options?.sinceCommit) {
                log.warn('dream.git.rebaseFallback', {operationId, stage, result: 'fallback', code: 'DREAM_GIT_REBASE_BASELINE', durationMs: Date.now() - started});
                result = await process.nativeShell.exec('git', gitLogArguments(source, {...options, sinceCommit: undefined}), {cwd: '/workspace', timeoutMs: 5000});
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
    source: DreamChangeSource): Promise<RemoteProcessHandle> {
    const root = remote.list(source.projectId).find(mount => mount.at === '/');
    if (!root?.serverProjectId || root.connectionId !== source.connectionId || !provider.projects || !provider.projectProcess)
        throw new Error('DREAM_GIT_UNAVAILABLE');
    const connection = await remote.resolveConnection(source.connectionId, {timeoutMs: 5000});
    const client = provider.projects(connection);
    const project = await client.read(root.serverProjectId, {timeoutMs: 5000}).finally(() => client.close());
    const caps = await remote.executionCapabilities(source.connectionId, {timeoutMs: 5000});
    if (project.id !== root.serverProjectId || project.revision !== root.serverProjectRevision || caps.serverId !== root.serverId)
        throw new Error('DREAM_GIT_BINDING_CHANGED');
    if (project.mounts.length || !caps.serverId || !caps.process.exec || !caps.processEpoch || caps.pathModel !== 'virtual-root'
        || caps.executionModel !== 'sandbox' || caps.workspaceConsistency !== 'isolated' || caps.readOnlyEnforcement !== 'kernel-enforced')
        throw new Error('DREAM_GIT_UNAVAILABLE');
    return provider.projectProcess(connection, project, {serverId: caps.serverId, epoch: caps.processEpoch, cwd: '/workspace',
        mounts: [{alias: project.alias, path: project.path, at: '/workspace', access: 'ro'}]});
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
