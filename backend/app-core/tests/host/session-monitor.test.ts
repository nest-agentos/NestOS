import {expect, it, vi} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import {RoundLog,sessionDirectoryStorage} from '@nestos/llm-session';
import {createApplicationRuntime} from '../../src/runtime/create-application-runtime';
import {bindLocalApplicationServices} from '../../src/host/application-services';
import {createApplicationClient} from '../../src/host/application-client';

it('reads multiple paginated transcripts without binding a session or preparing execution', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    const services = bindLocalApplicationServices(runtime);
    const prepare = vi.fn(), acquire = vi.fn();
    const client = createApplicationClient({...services, prepareSession: prepare, acquireConversation: acquire});
    try {
        const ids = await Promise.all(['First', 'Second'].map(title => runtime.projects.sessions.create(title, null)));
        const log = new RoundLog(runtime.sessionRepository, ids[0]);
        for (let n = 1; n <= 13; n++) {
            await log.append('main', {id: `round-${n}`, sessionId: ids[0], historyParentIds: n > 1 ? [`round-${n - 1}`] : [],
                status: 'completed', origin: 'user', executions: [], createdAt: n,
                input: [{role: 'user', content: 'private prompt'}], output: [{role: 'assistant', content: `answer ${n}`}],
                ...(n === 12 ? {exposure: 'internal'} : {})});
        }
        const before = runtime.sessionManager.getSnapshot().sessionId;
        const results = await client.backend.readSessionMonitor!([...ids, 'missing'].map(sessionId => ({sessionId})));
        const first = results[0];
        expect(first).toMatchObject({sessionId: ids[0], page: {before: 'round-1', branch: 'main'}});
        expect(results[1]).toMatchObject({sessionId: ids[1], page: {title: 'Second', output: []}});
        expect(results[2]).toMatchObject({sessionId: 'missing', code: 'ENOENT'});
        expect(JSON.stringify(results)).not.toMatch(/private prompt|answer 12"/);
        await expect(client.backend.readSessionMonitor!([{sessionId: ids[0], branch: 'main', before: 'round-1'}]))
            .resolves.toMatchObject([{page: {output: [{id: 'round-1', text: 'answer 1'}]}}]);
        expect(runtime.sessionManager.getSnapshot().sessionId).toBe(before);
        expect(prepare).not.toHaveBeenCalled();
        expect(acquire).not.toHaveBeenCalled();
    } finally {await client.close(); await runtime.dispose();}
});

it('projects recent assistant deltas for the active round and discards retried output', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    const client = createApplicationClient(bindLocalApplicationServices(runtime));
    try {
        const sessionId = await runtime.projects.sessions.create('Streaming', null);
        const log = new RoundLog(runtime.sessionRepository, sessionId);
        await log.append('main', {id: 'active', sessionId, historyParentIds: [], status: 'running', origin: 'user',
            executions: [{taskId: 'task', role: 'primary'}], createdAt: 1, input: [], output: []});
        const events = vi.spyOn(runtime.kernel.kernel, 'taskEventPage')
            .mockResolvedValueOnce({throughIndex: 800, items: []})
            .mockResolvedValueOnce({throughIndex: 800, items: [
                {type: 'agent.event', payload: {type: 'stream:content', delta: 'stale'}},
                {type: 'effect.retry.scheduled', payload: {effectId: 'llm-retry'}},
                {type: 'agent.event', payload: {type: 'stream:thinking', delta: 'private reasoning'}},
                {type: 'agent.event', payload: {type: 'stream:content', delta: 'new response'}},
            ]} as unknown as Awaited<ReturnType<typeof runtime.kernel.kernel.taskEventPage>>);
        await expect(client.backend.readSessionMonitor!([{sessionId}]))
            .resolves.toMatchObject([{page: {output: [{id: 'active', text: '…new response'}]}}]);
        expect(events).toHaveBeenLastCalledWith(sessionId, 'task', {afterIndex: 672, throughIndex: 800, limit: 128});
    } finally {await client.close(); await runtime.dispose();}
});

it('previews a native session through its registered project without attaching to it', async () => {
    const digest = vi.fn(async () => ({session: {title: 'Native', activeTurnId: 'turn'}, nextCursor: 'older', messages: [
        {id: 'question', role: 'user', text: 'private prompt'}, {id: 'answer', role: 'assistant', text: 'Visible output'},
    ]}));
    const close = vi.fn(async () => {});
    const projectHarness = vi.fn(async () => ({digest, close}));
    const services = {projects: {forFolder: async () => ({path: '/P', project: {id: 'p'}}), remoteMounts: {projectHarness}}};
    const {readSessionMonitor} = await import('../../src/host/session-monitor');
    const {remoteSessionPath} = await import('@nestos/app-contracts');
    const sessionId = remoteSessionPath('/P', 'profile', 'native-id');
    await expect(readSessionMonitor(services as unknown as Parameters<typeof readSessionMonitor>[0], [{sessionId}])).resolves.toEqual([{
        sessionId, page: {title: 'Native', branch: 'native', phase: 'running', before: 'older', output: [{id: 'answer', text: 'Visible output'}]},
    }]);
    expect(projectHarness).toHaveBeenCalledExactlyOnceWith('p', {requireRegistered: true, timeoutMs: 8000});
    expect(digest).toHaveBeenCalledExactlyOnceWith('profile', 'native-id', {cursor: undefined, timeoutMs: 8000});
    expect(close).toHaveBeenCalledOnce();
});

it('classifies blocked, waiting-approval, waiting-input, completed, and failed phases accurately', async () => {
    const {phaseFromLocalActivity, phaseFromNativeSession} = await import('../../src/host/session-monitor');
    const baseCounts = {running: 0, queued: 0, created: 0, waiting: 0, paused: 0, blocked: 0, succeeded: 0, failed: 0, cancelled: 0};
    const base = {sessionId: 's', sessionStatus: 'open' as const, revision: 1, asOfSequence: 1, counts: baseCounts, pending: {approval: 0, input: 0, cleanup: 0}};

    expect(phaseFromLocalActivity({...base, pending: {approval: 2, input: 0, cleanup: 0}})).toBe('waiting-approval');
    expect(phaseFromLocalActivity({...base, pending: {approval: 0, input: 1, cleanup: 0}})).toBe('waiting-input');
    expect(phaseFromLocalActivity({...base, counts: {...baseCounts, blocked: 1}})).toBe('blocked');
    expect(phaseFromLocalActivity({...base, counts: {...baseCounts, running: 1}})).toBe('running');
    expect(phaseFromLocalActivity({...base, counts: {...baseCounts, paused: 1}})).toBe('paused');
    expect(phaseFromLocalActivity({...base, latestExit: {status: 'succeeded', at: 10}})).toBe('completed');
    expect(phaseFromLocalActivity({...base, latestExit: {status: 'failed', at: 10}})).toBe('failed');
    expect(phaseFromLocalActivity({...base, latestExit: {status: 'cancelled', at: 10}})).toBe('cancelled');
    expect(phaseFromLocalActivity(undefined, 'completed')).toBe('completed');
    expect(phaseFromLocalActivity(undefined)).toBe('idle');

    expect(phaseFromNativeSession({statusDetails: {activeFlags: ['waitingOnApproval']}})).toBe('waiting-approval');
    expect(phaseFromNativeSession({statusDetails: {activeFlags: ['waitingOnUserInput']}})).toBe('waiting-input');
    expect(phaseFromNativeSession({status: 'active'})).toBe('running');
    expect(phaseFromNativeSession({status: 'systemError'})).toBe('failed');
    expect(phaseFromNativeSession({status: 'idle', lastTurnResult: 'completed'})).toBe('completed');
    expect(phaseFromNativeSession({status: 'idle', lastTurnResult: 'interrupted'})).toBe('cancelled');
    expect(phaseFromNativeSession({status: 'idle'})).toBe('idle');
});

it('merges live remote sessionStatus observation with digest metadata when a native session is running', async () => {
    const digest = vi.fn(async () => ({
        session: {id: 'native-1', title: 'Live Native', status: 'notLoaded', updatedAt: 1000},
        nextCursor: null,
        messages: [{id: 'm1', role: 'assistant', text: 'Working...'}],
    }));
    const close = vi.fn(async () => {});
    const projectHarness = vi.fn(async () => ({digest, close}));
    const observation = {
        execution: 'running' as const,
        activeTurnId: 'turn-2',
        activity: {turnId: 'turn-2', phase: 'tool' as const, updatedAt: 5000},
        rawStatus: 'active',
        nativeError: false,
        owned: true,
        observedAt: Date.now(),
        source: 'events' as const,
        connection: 'online' as const,
        stale: false,
        receiptUnknown: false,
        canInterrupt: true,
        canRespond: false,
    };
    const sessionStatus = {
        get: vi.fn(() => observation),
        read: vi.fn(async () => {}),
    };
    const services = {projects: {forFolder: async () => ({path: '/P', project: {id: 'p'}}), remoteMounts: {projectHarness, sessionStatus}}};
    const {readSessionMonitor} = await import('../../src/host/session-monitor');
    const {remoteSessionPath} = await import('@nestos/app-contracts');
    const sessionId = remoteSessionPath('/P', 'codex', 'native-1');
    await expect(readSessionMonitor(services as unknown as Parameters<typeof readSessionMonitor>[0], [{sessionId}])).resolves.toEqual([{
        sessionId,
        page: {
            title: 'Live Native',
            branch: 'native',
            phase: 'running',
            activity: 'tool',
            activityAt: 5000,
            before: undefined,
            output: [{id: 'm1', text: 'Working...'}],
        },
    }]);
});

it('streams live updates and activity even when a running local round already has partial output', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    const client = createApplicationClient(bindLocalApplicationServices(runtime));
    try {
        const sessionId = await runtime.projects.sessions.create('Live Local', null);
        const log = new RoundLog(runtime.sessionRepository, sessionId);
        await log.append('main', {id: 'r1', sessionId, historyParentIds: [], status: 'running', origin: 'user',
            executions: [{taskId: 't1', role: 'primary'}], createdAt: 1, input: [],
            output: [{role: 'assistant', content: 'Initial step'}]});
        vi.spyOn(runtime.kernel.kernel, 'taskEventPage')
            .mockResolvedValueOnce({throughIndex: 3, items: []})
            .mockResolvedValueOnce({throughIndex: 3, items: [
                {type: 'agent.event', occurredAt: 9000, payload: {type: 'tool:start'}},
                {type: 'agent.event', occurredAt: 9500, payload: {type: 'stream:content', delta: 'Live final chunk'}},
            ]} as unknown as Awaited<ReturnType<typeof runtime.kernel.kernel.taskEventPage>>);
        await expect(client.backend.readSessionMonitor!([{sessionId}])).resolves.toMatchObject([{
            sessionId,
            page: {phase: 'running', activity: 'responding', output: [{id: 'r1', text: 'Live final chunk'}]},
        }]);
    } finally {await client.close(); await runtime.dispose();}
});

it('projects only board metadata and verified pending times from the current task', async () => {
    const {createSessionBlackboardTools} = await import('../../src/session/blackboard');
    const runtime = await createApplicationRuntime({backend:new MemoryBackend(),ownerKind:'cli',digitalTwinAutoStart:false});
    const client = createApplicationClient(bindLocalApplicationServices(runtime));
    try {
        const sessionId = await runtime.projects.sessions.create('Monitor',null);
        const kernel = runtime.kernel.kernel;
        await new RoundLog(runtime.sessionRepository,sessionId).append('main',{id:'active',sessionId,historyParentIds:[],
            status:'waiting',origin:'user',executions:[{taskId:'task',role:'primary'}],createdAt:1,input:[],output:[]});
        await kernel.createSession({id:sessionId,storage:sessionDirectoryStorage(sessionId)});
        const [publish] = createSessionBlackboardTools(()=>kernel,()=>runtime.sessionRepository);
        await publish.invoke({title:'Secret title',mode:'document',markdown:'Secret body'},
            {sessionId,taskId:'task',effectId:'publish',abortSignal:new AbortController().signal} as never);
        vi.spyOn(kernel,'sessionActivity').mockResolvedValue({counts:{},pending:{approval:1}} as never);
        vi.spyOn(kernel,'task').mockResolvedValue({status:'waiting',interactions:{one:{
            kind:'approval',status:'pending',requestedAt:1000,prompt:'Private question'}}} as never);
        vi.spyOn(kernel,'taskEventPage').mockResolvedValue({throughIndex:0,items:[]} as never);
        const result = await client.backend.readSessionMonitor!([{sessionId}]);
        expect(result).toMatchObject([{page:{blackboard:{count:1,revision:1},wait:{reason:'approval',since:1000}}}]);
        expect(JSON.stringify(result)).not.toMatch(/Secret|Private/);
    } finally {await client.close(); await runtime.dispose();}
});
