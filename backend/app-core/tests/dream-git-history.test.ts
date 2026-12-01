import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {listDreamGitRepositories, readDreamGitHistory, repositoryName} from '../src/dream/git-history';
import type {ProjectRemoteMountService, RemoteFileSourceProvider} from '../src/projects/remote-mounts';

it('reads bounded commit metadata with literal path filters in an isolated read-only project grant', async () => {
    const source = {id: 'commits', projectId: 'remote', connectionId: 'conn', directory: '/src', exclude: ['/src/vendor'], maxEntries: 2, scannerSourceId: 'scanner'};
    const commit = 'a'.repeat(40);
    const exec = vi.fn(async (_cmd: string, args: string[], opts: {cwd: string}) => {
        if (args[0] === 'symbolic-ref') return {code: 0, stdout: 'refs/heads/main\n', stderr: ''};
        if (args[0] === 'rev-parse') return {code: 0, stdout: args.includes('--show-prefix') ? (opts.cwd === '/workspace' ? '' : 'src/\n') : commit, stderr: ''};
        return {code: 0, stdout: [commit, '1760000000', 'Update project', ''].join('\0'), stderr: ''};
    });
    const release = vi.fn(async () => {}), close = vi.fn(async () => {});
    const project = {id: 'server-project', revision: 2, alias: 'repo', path: 'project', access: 'rw', mounts: []};
    const capabilities = {serverId: 'node', processEpoch: 'epoch', pathModel: 'virtual-root', process: {exec: true},
        executionModel: 'sandbox', workspaceConsistency: 'isolated', readOnlyEnforcement: 'kernel-enforced'};
    const executionCapabilities = vi.fn(async () => capabilities);
    const remote = {list: () => [{at: '/', connectionId: 'conn', serverProjectId: project.id, serverProjectRevision: 2, serverId: 'node'}],
        resolveConnection: async () => ({}), executionCapabilities} as unknown as ProjectRemoteMountService;
    const projectProcess = vi.fn(async () => ({nativeShell: {exec}, release}));
    const provider = {projects: () => ({read: async () => project, close}), projectProcess} as unknown as RemoteFileSourceProvider;
    const snapshot = await readDreamGitHistory(remote, provider, source);
    expect(JSON.parse(snapshot.text)).toEqual([{commit, time: 1760000000, subject: 'Update project'}]);
    expect(projectProcess).toHaveBeenCalledWith({}, project, expect.objectContaining({mounts: [{alias: 'repo', path: 'project', at: '/workspace', access: 'ro'}]}));
    expect(exec).toHaveBeenCalledWith('git', expect.arrayContaining(['-n', '2', commit, '--', ':(top,literal)src', ':(top,exclude,literal)src/vendor']),
        {cwd: '/workspace', timeoutMs: 5000});
    expect(release).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
    executionCapabilities.mockResolvedValueOnce({...capabilities, readOnlyEnforcement: 'best-effort'});
    await expect(readDreamGitHistory(remote, provider, source)).rejects.toThrow('DREAM_GIT_UNAVAILABLE');
    expect(projectProcess).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledTimes(2);
});

it('supports native trusted-cooperative-host remote nodes for repo discovery and nested repo git log', async () => {
    const commit = 'b'.repeat(40);
    const exec = vi.fn(async (cmd: string, args: string[], opts?: {cwd?: string}) => {
        if (cmd === 'sh') return {code: 0, stdout: './.git\n./libraries/dream/.git\n', stderr: ''};
        if (args[0] === 'symbolic-ref') return {code: 0, stdout: 'refs/heads/main\n', stderr: ''};
        if (cmd === 'git' && args[0] === 'rev-parse') {
            expect(opts?.cwd).toBe('/workspace/libraries/dream');
            return {code: 0, stdout: args.includes('--show-prefix') ? '\n' : commit, stderr: ''};
        }
        expect(opts?.cwd).toBe('/workspace/libraries/dream');
        return {code: 0, stdout: [commit, '1760000100', 'Nested repo commit', ''].join('\0'), stderr: ''};
    });
    const release = vi.fn(async () => {}), close = vi.fn(async () => {});
    const project = {id: 'cx1', revision: 1, alias: 'work', path: 'cx1', access: 'rw', mounts: [{alias: 'ref', path: 'docs', at: '/workspace/ref', access: 'rw' as const}]};
    const capabilities = {serverId: 'vm-node', processEpoch: 'epoch-2', pathModel: 'host-mapped', process: {exec: true},
        executionModel: 'trusted-cooperative-host', workspaceConsistency: 'cooperative', readOnlyEnforcement: 'none'};
    const remote = {
        list: () => [{at: '/', connectionId: 'conn-vm', serverProjectId: project.id, serverProjectRevision: 1, serverId: 'vm-node'}],
        resolveConnection: async () => ({}),
        executionCapabilities: vi.fn(async () => capabilities),
    } as unknown as ProjectRemoteMountService;
    const projectProcess = vi.fn(async () => ({nativeShell: {exec}, release}));
    const provider = {projects: () => ({read: async () => project, close}), projectProcess} as unknown as RemoteFileSourceProvider;

    const repos = await listDreamGitRepositories(remote, provider, 'cx1', 'conn-vm');
    expect(repos).toEqual([
        {path: '/', name: 'cx1'},
        {path: '/libraries/dream', name: 'libraries/dream'},
    ]);
    expect(projectProcess).toHaveBeenCalledWith({}, project, expect.objectContaining({
        mounts: [
            {alias: 'work', path: 'cx1', at: '/workspace', access: 'ro'},
            {alias: 'ref', path: 'docs', at: '/workspace/ref', access: 'ro'},
        ],
    }));

    const snapshot = await readDreamGitHistory(remote, provider, {
        id: 'commits-nested', projectId: 'cx1', connectionId: 'conn-vm',
        directory: '/libraries/dream', exclude: [], maxEntries: 5, scannerSourceId: 'scanner',
    });
    expect(JSON.parse(snapshot.text)).toEqual([{commit, time: 1760000100, subject: 'Nested repo commit'}]);
    expect(release).toHaveBeenCalledTimes(2);
});

it('pages a pinned merge graph, keeps branch positions and refuses unscoped or divergent history', async () => {
    expect(repositoryName('/a/repo-a')).not.toBe(repositoryName('/b/repo-a'));
    const root = mkdtempSync(join(tmpdir(), 'git-dream-test-'));
    const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Dream Test',
        '-c', 'user.email=dream@example.test', ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
    const write = (subject: string) => run('commit', '--allow-empty', '-qm', subject);
    let onCount: (() => void) | undefined;
    const exec = async (_command: string, args: string[]) => {
        try {
            if (args.includes('--count') && onCount) {const change = onCount; onCount = undefined; change();}
            return {code: 0, stdout: execFileSync('git', ['-C', root, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}), stderr: ''};
        } catch (error) {
            return {code: (error as {status: number}).status, stdout: '', stderr: ''};
        }
    };
    const mount = {at: '/', connectionId: 'conn', serverProjectId: 'project', serverProjectRevision: 1, serverId: 'node'};
    const remote = {list: () => [mount], resolveConnection: async () => ({}), executionCapabilities: async () => ({
        serverId: 'node', processEpoch: 'epoch', pathModel: 'virtual-root', process: {exec: true}, executionModel: 'sandbox',
        workspaceConsistency: 'isolated', readOnlyEnforcement: 'kernel-enforced',
    })} as unknown as ProjectRemoteMountService;
    const provider = {projects: () => ({read: async () => ({id: 'project', revision: 1, alias: 'root', path: 'repo-a', mounts: []}), close: async () => {}}),
        projectProcess: async () => ({nativeShell: {exec}, release: async () => {}})} as unknown as RemoteFileSourceProvider;
    const source = {id: 'git', projectId: 'local', connectionId: 'conn', directory: '/', exclude: [], maxEntries: 1};
    const scan = (cursor?: string | null) => readDreamGitHistory(remote, provider, source, {chronological: true, cursor});
    try {
        run('init', '-qb', 'main');
        write('base'); const base = run('rev-parse', 'HEAD');
        run('switch', '-qc', 'side/topic'); write('side');
        run('switch', '-q', 'main'); write('main'); run('merge', '-q', '--no-ff', '-m', 'merge', 'side/topic');
        const expected = run('rev-list', '--topo-order', '--reverse', 'HEAD').split('\n');
        onCount = () => write('arrived during scan');
        const seen: string[] = [];
        let cursor: string | null | undefined;
        for (const hash of expected) {
            const page = await scan(cursor);
            expect(JSON.parse(page.text).map((row: {commit: string}) => row.commit)).toEqual([hash]);
            seen.push(hash); cursor = page.cursor;
        }
        expect(new Set(seen).size).toBe(4);
        const next = await scan(cursor);
        expect(JSON.parse(next.text)[0].subject).toBe('arrived during scan');
        expect(await scan(next.cursor)).toMatchObject({scanned: 0, cursor: next.cursor});
        run('switch', '-q', 'side/topic');
        const side = await scan(next.cursor);
        expect(JSON.parse(side.text)[0].subject).toBe('base');
        run('switch', '-q', 'main');
        expect(await scan(side.cursor)).toMatchObject({scanned: 0});
        await expect(scan(base)).rejects.toThrow('DREAM_GIT_LEGACY_CURSOR_UNSCOPED');
        await expect(scan('{}')).rejects.toThrow('DREAM_GIT_CURSOR_INVALID');
        run('switch', '--detach', '-q', base);
        await expect(scan(side.cursor)).rejects.toThrow('DREAM_GIT_DETACHED_HEAD');
        run('switch', '-q', 'main'); run('reset', '--hard', base); write('rewritten');
        await expect(scan(side.cursor)).rejects.toThrow('DREAM_GIT_HISTORY_DIVERGED');
    } finally {rmSync(root, {recursive: true, force: true});}
}, 20000);
