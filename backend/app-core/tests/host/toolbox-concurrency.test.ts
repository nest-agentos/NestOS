import {afterEach, expect, it, vi} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import {FlowCommand} from '@nestos/llm-session';
import {createApplicationRuntime} from '../../src/runtime/create-application-runtime';
import {bindLocalApplicationServices} from '../../src/host/application-services';
import {createApplicationClient, openObservedToolbox} from '../../src/host';
import type {ProjectRemoteMountService} from '../../src/projects/remote-mounts';
import {listToolboxHarnessAgents} from '../../src/projects/remote-agent-catalog';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of cleanup.splice(0).reverse()) await close();
});

function profilesPort(concurrency: number) {
    let release!: () => void, entries = 0;
    const ready = new Promise<void>(resolve => {release = resolve;});
    const listeners = new Set<() => void>();
    const connection = {id: 'node', name: 'Server', projects: true, serverId: 'server', endpoint: 'https://example.test',
        credentialRef: 'ref', authorization: {principalId: 'principal', anonymous: false, revision: '1'}};
    const profile = {id: 'toolbox', kind: 'codex', projectRuntime: true, capabilities: {}, workspaces: []};
    const profiles = vi.fn(async () => {await ready; return {epoch: 'test', profiles: [structuredClone(profile)]};});
    const close = vi.fn(async () => {});
    const harness = vi.fn(() => {
        if (++entries === concurrency) queueMicrotask(release);
        return {profiles, close};
    });
    const remote = {connections: () => [structuredClone(connection)], connectionStatus: () => 'online', harness,
        onChange(listener: () => void) {listeners.add(listener); return () => listeners.delete(listener);}};
    return {remote: remote as unknown as ProjectRemoteMountService, harness, close, profiles, listeners, connection, release};
}

async function fixture(count: number) {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    cleanup.push(() => runtime.dispose());
    const port = profilesPort(count);
    runtime.projects.remoteMounts = port.remote;
    cleanup.push(async () => {runtime.projects.remoteMounts = undefined;});
    await runtime.commandBus.execute(FlowCommand.DraftCreate, {id: 'draft', name: 'Draft'});
    const agents = await runtime.vfs.openFileSystem('/home/admin/agents');
    const agentReads = vi.spyOn(agents.driver, 'getChildren');
    const flowReads = vi.spyOn(runtime.flowEngine.engine.driver, 'getChildren');
    const skills = vi.spyOn(runtime.agentService, 'getSkills').mockResolvedValue(Array.from({length: 128}, (_, index) => ({
        id: 'skill-' + index, name: 'Skill', description: 'Summary', type: 'prompt' as const, enabled: true,
        instructions: 'private instructions ' + 'X'.repeat(4096), autoLoad: false, tools: [], triggerPatterns: [],
        priority: 1, createdAt: 5, modifiedAt: 6})));
    const open = async () => {
        const client = createApplicationClient(bindLocalApplicationServices(runtime));
        cleanup.push(() => client.close());
        return (await openObservedToolbox(client.backend, vi.fn())).toolbox;
    };
    return {...port, open, agents, skills, agentReads, flowReads};
}

it.each([10, 30])('reads each mounted directory once per authorized view for %i overlapping opens', async count => {
    const f = await fixture(count);
    const views = await Promise.all(Array.from({length: count}, f.open));
    const counts = {profiles: f.profiles.mock.calls.length, authorizations: f.harness.mock.calls.length,
        closed: f.close.mock.calls.length, skills: f.skills.mock.calls.length,
        agents: f.agentReads.mock.calls.filter(([path]) => path === '/').length,
        flows: f.flowReads.mock.calls.filter(([path]) => path === '/').length};
    // FlowCommand.DraftList still reads its own catalog through each authorized command bus.
    expect(counts).toEqual({profiles: 1, authorizations: count, closed: count, skills: count, agents: count, flows: 2 * count});
    const {descriptions, directories} = views[0].initial;
    expect(descriptions.get('skills/skill-0')).toEqual({name: 'Skill', description: 'Summary'});
    expect(directories.find(row => row.path === '/skills')?.nodes).toHaveLength(128);
    expect(descriptions.get('flows/draft')).toEqual({name: 'Draft'});
    expect(JSON.stringify(directories)).not.toContain('private instructions');
    expect(views[0].resources.drawers.forPath('/skills/skill-0')?.kind).toBe('skills');
    const profiles = views.map(view => [...view.inventory.remoteAgents.values()][0].profile);
    expect(new Set(profiles).size).toBe(count);
    await Promise.all(views.map(view => view.dispose()));
    expect(f.listeners.size).toBe(0);
});

it('marks the shared scan stale when a file changes before group assembly finishes', async () => {
    const f = await fixture(1);
    const view = await f.open();
    const read = view.resources.sources.agents.driver.getChildren.bind(view.resources.sources.agents.driver);
    vi.spyOn(view.resources.sources.agents.driver, 'getChildren').mockImplementationOnce(async path => {
        const prior = await read(path);
        await f.agents.driver.createFile({parentPath: '/', name: 'changed.md', content: ''});
        return prior;
    });
    const changed = await view.resources.navigation();
    expect(changed.directories.every(row => row.stale)).toBe(true);
    const fresh = await view.resources.navigation();
    expect(fresh.directories.every(row => !row.stale)).toBe(true);
    expect(fresh.directories.find(row => row.path === '/agents')?.nodes.some(node => node.name === 'changed.md')).toBe(true);
});

it.each(['principalId', 'revision'] as const)('separates identical connection IDs with a changed %s', async field => {
    const f = profilesPort(2);
    const before = listToolboxHarnessAgents(f.remote);
    f.connection.authorization[field] = 'changed';
    const after = listToolboxHarnessAgents(f.remote);
    expect((await Promise.all([before, after])).map(items => items.length)).toEqual([1, 1]);
    expect(f.profiles).toHaveBeenCalledTimes(2);
    expect(f.close).toHaveBeenCalledTimes(2);
    expect(f.listeners.size).toBe(0);
});

it('separates remote sources, unverified grants and replacement credentials', async () => {
    const a = profilesPort(4), b = profilesPort(1);
    const first = listToolboxHarnessAgents(a.remote), second = listToolboxHarnessAgents(b.remote);
    a.connection.credentialRef = 'new-reference';
    const changed = listToolboxHarnessAgents(a.remote);
    a.connection.authorization.revision = '';
    const unverified = [listToolboxHarnessAgents(a.remote), listToolboxHarnessAgents(a.remote)];
    await Promise.all([first, second, changed, ...unverified]);
    expect(a.profiles).toHaveBeenCalledTimes(4);
    expect(b.profiles).toHaveBeenCalledOnce();
});

it('invalidates an outstanding profile read before a new view can join it', async () => {
    const f = profilesPort(2);
    const before = listToolboxHarnessAgents(f.remote);
    await Promise.resolve();
    expect(f.profiles).toHaveBeenCalledOnce();
    for (const listener of f.listeners) listener();
    const after = listToolboxHarnessAgents(f.remote);
    expect(await before).toEqual([]);
    expect(await after).toHaveLength(1);
    expect(f.profiles).toHaveBeenCalledTimes(2);
    expect(f.close).toHaveBeenCalledTimes(2);
    expect(f.listeners.size).toBe(0);
});

it('rechecks admission for every view and keeps no result after a failed or successful read', async () => {
    const f = profilesPort(2);
    const before = listToolboxHarnessAgents(f.remote);
    f.harness.mockImplementationOnce(() => {throw new Error('denied');});
    expect(await listToolboxHarnessAgents(f.remote)).toEqual([]);
    f.release();
    expect(await before).toHaveLength(1);
    f.profiles.mockRejectedValueOnce(new Error('unavailable'));
    expect(await listToolboxHarnessAgents(f.remote)).toEqual([]);
    expect(await listToolboxHarnessAgents(f.remote)).toHaveLength(1);
    expect(f.harness).toHaveBeenCalledTimes(4);
    expect(f.profiles).toHaveBeenCalledTimes(3);
    expect(f.close).toHaveBeenCalledTimes(3);
    expect(f.listeners.size).toBe(0);
});
