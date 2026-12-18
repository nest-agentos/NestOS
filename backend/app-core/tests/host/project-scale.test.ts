import {afterEach, expect, it, vi} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import type {SessionFolder} from '@nestos/llm-session/contracts';
import {createApplicationRuntime, type ApplicationRuntime} from '../../src/runtime/create-application-runtime';
import {navigationFolders} from '../../src/projects/navigation-folders';

let runtime: ApplicationRuntime | undefined;
afterEach(async () => { vi.restoreAllMocks(); await runtime?.dispose(); runtime = undefined; });

function catalog(size: number) {
    const projects = Array.from({length: size}, (_, i) => ({
        name: 'p' + i, path: '/org/p' + i, parentPath: '/org', updatedAt: i,
        project: {id: 'id' + i, directory: '/p' + i},
    }));
    const folders: SessionFolder[] = projects.flatMap(p => [p, ...['@sessions','notes'].map(name =>
        ({path:p.path + '/' + name, name, parentPath:p.path, updatedAt: p.updatedAt}))]);
    return {projects, folders};
}

async function fixture() {
    runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind:'cli', digitalTwinAutoStart:false});
    const data = catalog(1000), {projects,sessionRepository} = runtime;
    projects.navigationFromIndex = true;
    const read = vi.spyOn(sessionRepository,'listFolders').mockImplementation(async () => structuredClone(data.folders));
    const mounts = vi.fn(() => [{at:'/', connectionId:'server'}]);
    const connections = vi.fn(() => [{id:'server', name:'Remote'}]);
    projects.remoteMounts = {list:mounts, connections} as never;
    return {projects, read, mounts, connections, data};
}

it.each([1,10,30])('resolves %i distinct concurrent targets from one authorized folder read', async count => {
    const {projects, read, mounts, connections} = await fixture();
    const start = performance.now();
    const rows = await Promise.all(Array.from({length:count}, (_,i) => projects.forFolder('/org/p'+i+'/@sessions')));
    const durationMs = Math.round(performance.now()-start);
    process.stdout.write('project.scale '+JSON.stringify({count, durationMs, folders: read.mock.calls.length, mounts: mounts.mock.calls.length, connections: connections.mock.calls.length})+'\n');
    expect(rows.map(p=>p?.displayName)).toEqual(rows.map((_,i)=>'Remote:p'+i));
    expect(read).toHaveBeenCalledOnce();
    expect(mounts).toHaveBeenCalledTimes(count);
    expect(connections.mock.calls.length).toBeLessThanOrEqual(count);
    read.mockResolvedValue([]);
    expect(await projects.forFolder('/org/p0')).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
});

it('looks up connection display names once for a complete navigation projection', async () => {
    const {projects, connections, data} = await fixture();
    expect(projects.listNavigation(data.folders)).toHaveLength(1000);
    expect(connections).toHaveBeenCalledOnce();
});

it('keeps exact path boundaries, existing sections and ancestors when merging a large catalog', () => {
    const {projects, folders} = catalog(3000);
    const org = {name:'org', path:'/org', parentPath:null, updatedAt:0};
    const other = {...org, path:'/org/p0-else/notes'};
    const start = performance.now();
    const merged = navigationFolders(projects, [...folders, org, other]);
    console.info('folders.scale', {durationMs: Math.round(performance.now()-start), count: merged.length});
    expect(merged).toHaveLength(9001);
    expect(merged.at(-1)).toBe(org);
    expect(merged[3000]).toBe(folders[1]);
});

it('drops pending project indexes on mutation and does not share mutable roots or visibility decisions', async () => {
    const {read, data, projects} = await fixture();
    const first = Promise.withResolvers<SessionFolder[]>();
    read.mockReturnValueOnce(first.promise).mockResolvedValue([]);
    const pending = projects.forFolder('/org/p0');
    await runtime!.sessionRepository.createFolder('/refresh');
    expect(await projects.forFolder('/org/p0')).toBeUndefined();
    first.resolve(data.folders);
    expect((await pending)?.project.id).toBe('id0');
    read.mockResolvedValue(data.folders);
    const [left, right] = await Promise.all([projects.forFolder('/org/p0'),projects.forFolder('/org/p0')]);
    left!.project.directory = '/edited';
    expect(right?.project.directory).toBe('/p0');
    const visible = vi.fn(() => true);
    projects.remoteMounts!.projectVisible = visible;
    const opening = projects.forFolder('/org/p0');
    visible.mockReturnValue(false);
    expect(await opening).toBeUndefined();
});

it('does not retain failed reads or return another project with a matching name prefix', async () => {
    const {projects, read} = await fixture();
    read.mockRejectedValueOnce(new Error('Index unavailable'));
    await expect(projects.forFolder('/org/p1')).rejects.toThrow('Index unavailable');
    expect(await projects.forFolder('/org/p1a/@sessions')).toBeUndefined();
    expect((await projects.forFolder('/org/p10/@sessions'))?.project.id).toBe('id10');
});
