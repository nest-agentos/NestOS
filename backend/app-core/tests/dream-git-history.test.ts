import {expect, it, vi} from 'vitest';
import {listDreamGitRepositories, readDreamGitHistory} from '../src/dream/git-history';
import type {ProjectRemoteMountService, RemoteFileSourceProvider} from '../src/projects/remote-mounts';

it('reads bounded commit metadata with literal path filters in an isolated read-only project grant', async () => {
    const source = {id: 'commits', projectId: 'remote', connectionId: 'conn', directory: '/src', exclude: ['/src/vendor'], maxEntries: 2, scannerSourceId: 'scanner'};
    const commit = 'a'.repeat(40);
    const exec = vi.fn(async (cmd: string, args: string[]) => {
        if (cmd === 'git' && args[0] === 'rev-parse') return {code: 0, stdout: 'src/\n', stderr: ''};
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
    expect(exec).toHaveBeenCalledWith('git', expect.arrayContaining(['-n', '2', 'HEAD', '--', ':(top,literal)src', ':(top,exclude,literal)src/vendor']),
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
        if (cmd === 'git' && args[0] === 'rev-parse') {
            expect(opts?.cwd).toBe('/workspace/libraries/dream');
            return {code: 0, stdout: '\n', stderr: ''};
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
        {path: '/', name: '/ (root)'},
        {path: '/libraries/dream', name: '/libraries/dream'},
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
