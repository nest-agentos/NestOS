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

it('ranks blocked roots before recent replies and excludes children before truncation', async () => {
    const list = async () => ({sessions: [
        {id: 'spawn', subagent: {parentSessionId: 'done'}, title: 'Spawn', updatedAt: 1000, statusDetails: {activeFlags: ['blocked']}},
        {id: 'child', parentSessionId: 'done', title: 'Child', updatedAt: 999, statusDetails: {activeFlags: ['blocked']}},
        {id: 'root', title: 'Blocked', updatedAt: 1, statusDetails: {activeFlags: ['blocked']}},
        {id: 'done', title: 'Reply', updatedAt: 100, lastTurnResult: 'completed'},
        {id: 'input', title: 'Input', updatedAt: 60, statusDetails: {activeFlags: ['waitingOnUserInput']}},
        ...Array.from({length: 30}, (_, i) => ({id: 'r' + i, title: 'Running', updatedAt: i + 40, status: 'active'})),
    ]});
    const client = {list, close: async () => {}, profiles: async () => ({profiles: [
        {id: 'agent', kind: 'codex', projectRuntime: true, capabilities: {history: true}},
    ]})};
    const listSummaryPage = vi.fn(async () => ({items: [
        {id: 'child', parentSessionId: 'local', title: 'Local child', updatedAt: 300},
        {id: 'local', title: 'Local', updatedAt: 90},
    ]}));
    const services = {
        projects: {list: async () => [{path: '/p', project: {id: 'p'}}],
            remoteMounts: {list: () => [{at: '/', connectionId: 'c', serverProjectId: 'p'}], projectHarness: async () => client}},
        sessionRepository: {listFolders: async () => [{path: '/p'}], listSummaryPage},
        kernel: {kernel: {sessionActivity: async () => ({lastActivityAt: 10})}},
    };
    const result = await readRecentProjectSessions(services as unknown as Parameters<typeof readRecentProjectSessions>[0],
        ['p'], {recentOverview: true});
    expect(result.failures).toEqual([]);
    expect(listSummaryPage).toHaveBeenCalledWith('/p', expect.objectContaining({rootsOnly: true}));
    expect(result.sessions).toHaveLength(25);
    expect(result.sessions[0].harnessKind).toBe('codex');
    expect(result.sessions.slice(0, 4).map(row => row.title)).toEqual(['Blocked', 'Reply', 'Local', 'Running']);
});
