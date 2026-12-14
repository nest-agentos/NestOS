import {sessionDirectoryStorage} from '@nestos/llm-session';
import {expect, it, vi} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import {createApplicationRuntime} from '../../src/runtime/create-application-runtime';
import {bindLocalApplicationServices} from '../../src/host/application-services';
import {readRecentProjectSessions} from '../../src/host/recent-project-sessions';

it.each([undefined, {summaryOnly: true as const}])('merges selected projects by activity and reports unavailable projects (%s)', async options => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    try {
        const [first, second, excluded] = await Promise.all(['First', 'Second', 'Excluded'].map(name => runtime.projects.create(name)));
        for (const [project, title, updatedAt] of [[first, 'Older', 100], [second, 'Newer', 200], [excluded, 'Hidden', 300]] as const) {
            const id = await runtime.projects.sessions.create(title, await runtime.projects.sessionFolder(project));
            await runtime.sessionRepository.updateManifest(id, {updatedAt});
        }
        const result = await readRecentProjectSessions(bindLocalApplicationServices(runtime), [first.project.id, second.project.id, 'missing'], options);
        expect(result.sessions.map(session => session.title)).toEqual(['Newer', 'Older']);
        expect(result.failures).toEqual([{projectId: 'missing', code: 'ENOENT'}]);
    } finally {await runtime.dispose();}
});

it('discovers older active sessions before truncating history and excludes unselected projects', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    try {
        const project = await runtime.projects.create('Overview'), other = await runtime.projects.create('Other');
        const folder = await runtime.projects.sessionFolder(project), kernel = runtime.kernel.kernel;
        const create = async (name: string, path: string | null) => {
            const id = await runtime.projects.sessions.create(name, path);
            const session = await kernel.createSession({id, storage: sessionDirectoryStorage(id)});
            await session.submit({program: {kind: 'flow.aggregate', version: '1'}, input: null, deferStart: true});
        };
        await create('Active', folder);
        await create('Hidden', await runtime.projects.sessionFolder(other));
        for (let index = 0; index < 52; index++) await runtime.projects.sessions.create('Idle ' + index, folder);
        const result = await readRecentProjectSessions(bindLocalApplicationServices(runtime),
            [project.project.id, project.project.id, 'missing'], {activeOnly: true});
        expect(result.failures).toEqual([{projectId: 'missing', code: 'ENOENT'}]);
        expect(result.sessions).toEqual([expect.objectContaining({title: 'Active', phase: 'running'})]);
    } finally {await runtime.dispose();}
});

it('keeps native matches from later pages and prioritizes attention over a full grid', async () => {
    const close = vi.fn(async () => {});
    const list = vi.fn(async (_profile: string, {cursor}: {cursor?: string}) => cursor
        ? {sessions: [{id: 'blocked', title: 'Needs input', updatedAt: 1, statusDetails: {activeFlags: ['waitingOnUserInput']}}]}
        : {sessions: Array.from({length: 30}, (_, i) => ({id: 'r' + i, title: 'Active', updatedAt: i + 2, status: 'active'})), nextCursor: 'next'});
    const client = {list, close, profiles: async () => ({profiles: [
        {id: 'agent', kind: 'codex', projectRuntime: true, capabilities: {history: true}},
    ]})};
    const services = {
        projects: {list: async () => [{path: '/p', project: {id: 'p'}}],
            remoteMounts: {list: () => [{at: '/', connectionId: 'c', serverProjectId: 'p'}], projectHarness: async () => client}},
        sessionRepository: {listFolders: async () => [], listSummaryPage: async () => ({items: []})},
        kernel: {kernel: {sessionActivity: vi.fn()}},
    };
    const page = await readRecentProjectSessions(services as unknown as Parameters<typeof readRecentProjectSessions>[0],
        ['p'], {activeOnly: true});
    expect(page.failures).toEqual([]);
    expect(page.sessions).toHaveLength(25);
    expect(page.sessions[0]).toMatchObject({phase: 'waiting-input', title: 'Needs input'});
    expect(page.sessions[1]).toMatchObject({phase: 'running', activityAt: 31});
    expect(list).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
});
