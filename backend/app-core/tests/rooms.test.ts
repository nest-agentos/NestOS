import {expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {randomUUID} from '@nestos/common';
import type {LocalApplicationServices, ProjectConversationSnapshot, RoomScope, RoomSettings, RoomView} from '@nestos/app-contracts/services';
import {changeRoomRecord,effectiveReason,turnDeadline} from '../src/rooms/state';
import {RoomService} from '../src/rooms/service';
import {RoomStore} from '../src/rooms/store';
import {RoomExecution} from '../src/rooms/execution';
import {roomExecutionSession} from '../src/rooms/execution-session';
import {roomSummaries} from '../src/rooms/summaries';
import {discussionTranscript, modelSpeech, readReply, roomContext, roomSynthesisContext, turnPrompt} from '../src/rooms/rules';
import {Kernel} from '@nestos/durable-kernel';
import {SessionDirectoryStorageResolver} from '@nestos/llm-session';
import {DurableChatProgram} from '@nestos/llm-tasks';
import {LlmChatEffectAdapter} from '@nestos/kernel-adapters';

const members = ['alpha', 'beta', 'review'].map(alias => ({alias, instructions: `Role for ${alias}`,
    target: {kind: 'connection' as const, id: alias}}));
const settings: RoomSettings = {title: 'Planning', members, rules: 'Keep the thread on scope.', maxTurns: 8, tokenBudget: 32_000};
function completion(content: string, tokens = 300) {
    return {choices: [{message: {content, thinking: 'isolated reasoning'}}], usage: {total_tokens: tokens}};
}
type Chat = LocalApplicationServices['kernel']['llmService']['chat'];

async function startExecution(services: LocalApplicationServices) {
    const fs = await services.vfs.openFileSystem('/');
    const kernel = new Kernel({catalog: {fs, rootPath: '/room-test-kernel'}, pollMs: 15});
    kernel.registerStorageResolver(new SessionDirectoryStorageResolver(fs));
    kernel.registerProgram(new DurableChatProgram());
    kernel.registerEffect(new LlmChatEffectAdapter(services.kernel.llmService));
    services.roomExecution = new RoomExecution(kernel, services, {acquireMetadataLease: async () => true, acquireLater: async () => true});
    await kernel.initialize();
    return async () => {kernel.dispose(); await kernel.waitIdle();};
}

function waitFor(check: () => unknown | Promise<unknown>) {
    return vi.waitFor(check, {timeout: 4500});
}

it('keeps legacy workflow evidence echoes out of the transcript and model context', () => {
    const scope = {projectId: 'work', roomId: randomUUID(), operationId: randomUUID()};
    const open = changeRoomRecord({...scope, kind: 'save', settings, revision: 0});
    const text = String.raw`[{\"entry\":{\"entryId\":\"synthetic-evidence\",\"kind\":\"evidence\"`;
    const messages = [{id:'human',speaker:'user',text}, {id:'escaped',speaker:'alpha',text},
        {id:'tool',speaker:'alpha',text:text.replaceAll(String.raw`\"`,'"')},
        {id:'control',speaker:'alpha',text:'<｜｜DSML｜｜ calls>internal</｜｜DSML｜｜ calls>'},
        {id:'speech',speaker:'alpha',text:'Check the premise.'}];
    const room = {...open, lifecycleMode:'interactive' as const, messages};
    expect(discussionTranscript(room).map(message=>message.id)).toEqual(['human','speech']);
    expect(JSON.parse(roomContext(room)).messages.map((message: {id: string})=>message.id)).toEqual(['human','speech']);
    expect(discussionTranscript({...open,messages})).toEqual(messages);
    expect(modelSpeech(messages[3]!.text)).toBe('');
    expect(modelSpeech('Check the premise.\n'+messages[3]!.text)).toBe('Check the premise.');
});

it('projects indexed execution activity for legacy room summaries without inventing room creation or modification', async () => {
    const projectId = 'work';
    const store = {list: vi.fn(async () => [
        {id: 'updated', title: 'Updated', createdAt: 500, updatedAt: 1000},
        {id: 'legacy', title: 'Legacy'},
        {id: 'unknown', title: 'Unknown'},
    ])};
    const sessionActivity = vi.fn<NonNullable<LocalApplicationServices['kernel']['kernel']['sessionActivity']>>(async sessionId => {
        if (sessionId !== roomExecutionSession({projectId, roomId: 'legacy'})) {
            throw Object.assign(new Error('No execution storage'), {code: 'SESSION_NOT_FOUND'});
        }
        return {sessionId, sessionStatus: 'closed', revision: 1, asOfSequence: 2, lastActivityAt: 2000,
            counts: {running: 0, queued: 0, created: 0, waiting: 0, paused: 0, blocked: 0, succeeded: 1, failed: 0, cancelled: 0},
            pending: {approval: 0, input: 0, cleanup: 0}};
    });
    await expect(roomSummaries(store, {sessionActivity}, projectId)).resolves.toEqual([
        {id: 'legacy', title: 'Legacy', activityAt: 2000},
        {id: 'updated', title: 'Updated', createdAt: 500, updatedAt: 1000},
        {id: 'unknown', title: 'Unknown'},
    ]);
    expect(sessionActivity.mock.calls).toEqual(['legacy', 'unknown'].map(roomId => [roomExecutionSession({projectId, roomId})]));
});

async function fixture(chat: Chat, remoteMounts?: unknown) {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const projects = {get: async (id: string) => {
        if (id !== 'work' && id !== 'other') throw Object.assign(new Error('missing'), {code: 'ENOENT'});
        return {project: {id}};
    }, remoteMounts};
    const connection = (id: string) => ({id, providerId: 'provider', credentialsReady: true, tiers: {standard: 'model'}});
    const services = {projects, vfs: manager, agentService: {
        getConnections: async () => members.map(member => connection(member.target.id)),
        getConnection: async (id: string) => connection(id),
        getProvider: () => ({id: 'provider', models: [{id: 'model', name: 'Model', maxOutput: 16_384, contextWindow: 64_000}]}),
        getHarnessConnections: async () => [{id: 'local-harness', projectId: 'work', name: 'Harness', profileId: 'test', nodeConnectionId: 'node'}],
    }, kernel: {llmService: {chat}}} as unknown as LocalApplicationServices;
    const stopExecution = await startExecution(services);
    const a = new RoomService(services), b = new RoomService(services);
    const scope = (): RoomScope => ({projectId: 'work', roomId, operationId: randomUUID()});
    const roomId = randomUUID();
    const store = new RoomStore(await manager.openFileSystem('/'));
    return {a, b, scope, store, close: async () => {a.dispose(); b.dispose(); await stopExecution(); await manager.dispose();}};
}

it('persists a project room, follows explicit handoff, filters model internals and stops on DONE', async () => {
    const chat = vi.fn<Chat>()
        .mockResolvedValueOnce(completion('{"text":"Proposal","next":"@review","artifact":{"name":"Plan","content":"Latest draft"}}') as never)
        .mockResolvedValueOnce(completion('Reviewed\nDONE') as never);
    const {a, b, scope, close} = await fixture(chat);
    try {
        const created = await a.changeRoom({...scope(), kind: 'save', settings, revision: 0});
        expect(created.createdAt).toBeGreaterThan(0);
        expect(created.updatedAt).toBe(created.createdAt);
        expect(await b.listRooms('work')).toEqual([{id: created.id, title: 'Planning', createdAt: created.createdAt, updatedAt: created.updatedAt, branches: []}]);
        expect(await b.listRooms('other')).toEqual([]);
        const second = await a.changeRoom({...scope(), roomId: randomUUID(), kind: 'save', settings, revision: 0});
        await expect(b.readRoom({...scope(), projectId: 'unknown'})).rejects.toMatchObject({code: 'ENOENT'});
        await expect(b.readRoom({...scope(), projectId: 'other'})).rejects.toMatchObject({code: 'ROOM_NOT_FOUND'});
        const command = {...scope(), kind: 'send' as const, text: 'Propose a plan'};
        await Promise.all([a.changeRoom(command), b.changeRoom(command)]);
        await waitFor(async () => expect((await b.readRoom(scope())).reason).toBe('concluded'));
        const room = await b.readRoom(scope());
        expect(chat.mock.calls.map(([id]) => id)).toEqual(['alpha', 'review']);
        expect(room.messages.map(message => message.speaker)).toEqual(['user', 'alpha', 'review']);
        expect(room.messages[0].createdAt).toEqual(expect.any(Number));
        expect(room.messages.slice(1)).toEqual(expect.arrayContaining([
            expect.objectContaining({speaker: 'alpha', tokens: 300, durationMs: expect.any(Number), createdAt: expect.any(Number)}),
            expect.objectContaining({speaker: 'review', tokens: 300, durationMs: expect.any(Number), createdAt: expect.any(Number)}),
        ]));
        expect(room.artifacts).toEqual([{name: 'Plan', author: 'alpha', content: 'Latest draft'}]);
        expect(room.usedTokens).toBe(600);
        expect(room.createdAt).toBe(created.createdAt);
        expect(room.updatedAt).toBeGreaterThan(second.updatedAt!);
        expect((await b.listRooms('work')).map(item => item.id)).toEqual([created.id, second.id]);
        expect(chat.mock.calls[1][1].messages[0].content).toContain('Role for review');
        expect(chat.mock.calls[1][1].messages[1].content).toContain('Latest draft');
        expect(JSON.stringify(room)).not.toContain('isolated reasoning');
    } finally {await close();}
});

it('limits automatic handoffs and stops on missing usage or insufficient budget', async () => {
    const chat = vi.fn<Chat>().mockResolvedValue(completion('A concrete contribution') as never);
    const {a, scope, close} = await fixture(chat);
    try {
        await a.changeRoom({...scope(), kind: 'save', settings: {...settings, maxTurns: 2}, revision: 0});
        await a.changeRoom({...scope(), kind: 'send', text: 'Start'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('turn-limit'));
        expect(chat.mock.calls.map(([id]) => id)).toEqual(['alpha', 'beta']);
        chat.mockResolvedValueOnce({choices: [{message: {content: 'Usage missing'}}]} as never);
        await a.changeRoom({...scope(), kind: 'send', text: 'Check usage'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('usage-unavailable'));
        const previous = await a.readRoom(scope());
        await a.changeRoom({...scope(), kind: 'save', revision: previous.revision,
            settings: {...settings, tokenBudget: previous.usedTokens + 1024}});
        await a.changeRoom({...scope(), kind: 'send', text: 'X'.repeat(2000)});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('budget'));
        expect(chat).toHaveBeenCalledTimes(3);
    } finally {await close();}
});

it('waits for cancellation before admitting a human override from another view', async () => {
    let interrupt!: () => void, browserAbort = false;
    const chat = vi.fn<Chat>().mockImplementationOnce(async (_id, request) => {
        await new Promise<void>(resolve => {
            interrupt = resolve;
            request.signal?.addEventListener('abort', () => {browserAbort = true;}, {once: true});
        });
        request.signal?.throwIfAborted();
        return completion('discarded') as never;
    }).mockResolvedValueOnce(completion('Handled\nDONE') as never);
    const {a, b, scope, close} = await fixture(chat);
    try {
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings});
        await a.changeRoom({...scope(), kind: 'send', text: 'Start'});
        await waitFor(() => expect(interrupt).toBeTypeOf('function'));
        const overridden = await b.changeRoom({...scope(), kind: 'send', text: '@review Take this instead'});
        expect(overridden.reason).toBe('stopping');
        await waitFor(() => expect(browserAbort).toBe(true));
        expect(chat).toHaveBeenCalledTimes(1);
        interrupt();
        await waitFor(async () => expect((await b.readRoom(scope())).reason).toBe('concluded'));
        const room = await b.readRoom(scope());
        expect(room.messages.map(message => message.speaker)).toEqual(['user', 'user', 'review']);
        expect(chat.mock.calls.map(([id]) => id)).toEqual(['alpha', 'review']);
    } finally {interrupt?.(); await close();}
});

it('cancels every in-flight model turn before pausing a concurrent batch', async () => {
    const started = new Set<string>(), aborted = new Set<string>(), release = new Map<string, () => void>();
    const chat = vi.fn<Chat>().mockImplementation(async (id, request) => {
        started.add(id);
        await new Promise<void>(resolve => {
            release.set(id, resolve);
            request.signal?.addEventListener('abort', () => {aborted.add(id); resolve();}, {once: true});
        });
        request.signal?.throwIfAborted();
        return completion('Discarded') as never;
    });
    const {a, scope, close} = await fixture(chat);
    try {
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings});
        await a.changeRoom({...scope(), kind: 'send', text: '@alpha @beta Check concurrently'});
        await waitFor(() => expect([...started].sort()).toEqual(['alpha', 'beta']));
        const running = await a.readRoom(scope());
        expect(running.activeSpeakers?.sort()).toEqual(['alpha', 'beta']);
        const stopping = await a.changeRoom({...scope(), kind: 'pause', expectedExecutionRef: running.activeOperationId});
        expect(stopping.reason).toBe('stopping');
        await waitFor(() => expect([...aborted].sort()).toEqual(['alpha', 'beta']));
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('paused'));
        expect((await a.readRoom(scope())).messages.map(message => message.speaker)).toEqual(['user']);
        expect(chat).toHaveBeenCalledTimes(2);
    } finally {
        for (const resume of release.values()) resume();
        await close();
    }
});

it('does not rebroadcast native tool or reasoning messages and checks native usage', async () => {
    const idle = {execution: 'idle', lastResult: 'completed', owned: true};
    const state = {sessionId: 'native', canSend: true, requests: [], submittedTurnId: 'turn', observation: idle,
        messages: [{role: 'assistant', turnId: 'turn', text: 'Result\nDONE'},
            {role: 'tool', turnId: 'turn', text: 'Tool output'},
            {role: 'assistant', turnId: 'turn', text: 'Private reasoning', contentPartKinds: ['assistant.reasoning']}],
        usage: {complete: true, totals: {inputTokens: 200, outputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 10}}} as unknown as ProjectConversationSnapshot;
    const port = {snapshot: () => state, send: vi.fn(async () => state), close: vi.fn(async () => {})};
    const mounts = {list: () => [{at: '/', serverProjectId: 'remote-work', connectionId: 'node', access: 'rw'}],
        projectConversation: vi.fn(async () => port)};
    const {a, scope, close} = await fixture(vi.fn(), mounts);
    try {
        const member = {alias: 'native', instructions: 'Review only', target: {kind: 'harness' as const, id: 'local-harness'}};
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings: {...settings, members: [member]}});
        await a.changeRoom({...scope(), kind: 'send', text: 'Review the work'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        const room = await a.readRoom(scope());
        expect(room.usedTokens).toBe(330);
        expect(room.messages.at(-1)?.text).toBe('Result');
        expect(room.nativeSession).toEqual({profileId: 'test', sessionId: 'native'});
        expect(port.send.mock.calls).toHaveLength(1);
        expect(port.close).toHaveBeenCalledOnce();
    } finally {await close();}
});

it('serializes Harness members inside a frozen batch', async () => {
    let releaseFirst!: () => void, releaseSecond!: () => void;
    const gates = [new Promise<void>(resolve => {releaseFirst = resolve;}),
        new Promise<void>(resolve => {releaseSecond = resolve;})];
    let active = 0, maxActive = 0, starts = 0;
    const mounts = {
        list: () => [{at: '/', serverProjectId: 'remote-work', connectionId: 'node', access: 'rw'}],
        projectConversation: vi.fn(async () => {
            const index = starts;
            let state = {canSend: true, requests: [], observation: {execution: 'idle'}} as unknown as ProjectConversationSnapshot;
            return {
                snapshot: () => state,
                send: async () => {
                    starts++;
                    active++;
                    maxActive = Math.max(maxActive, active);
                    await gates[index];
                    active--;
                    state = {sessionId: `native-${index}`, canSend: true, requests: [], submittedTurnId: `turn-${index}`,
                        observation: {execution: 'idle', lastResult: 'completed', owned: true},
                        messages: [{role: 'assistant', turnId: `turn-${index}`, text: `Harness ${index + 1}`}],
                        usage: {complete: true, totals: {inputTokens: 20 + index, outputTokens: 20,
                            cacheReadTokens: 0, cacheWriteTokens: 0}}} as unknown as ProjectConversationSnapshot;
                    return state;
                },
                close: vi.fn(async () => {}),
            };
        }),
    };
    const {a, scope, close} = await fixture(vi.fn(), mounts);
    try {
        const harness = {instructions: '', target: {kind: 'harness' as const, id: 'local-harness'}};
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings: {
            ...settings, members: [{...harness, alias: 'h1'}, {...harness, alias: 'h2'}],
        }});
        await a.changeRoom({...scope(), kind: 'send', text: '@h1 @h2 Inspect workspace'});
        await waitFor(() => expect(starts).toBe(1));
        expect(maxActive).toBe(1);
        releaseFirst();
        await waitFor(() => expect(starts).toBe(2));
        expect(maxActive).toBe(1);
        releaseSecond();
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        const result = await a.readRoom(scope());
        expect(result.messages.map(message => message.speaker)).toEqual(['user', 'h1', 'h2']);
        expect(result.usedTokens).toBe(81);
    } finally {releaseFirst(); releaseSecond(); await close();}
});

it('holds a Room when native interruption cannot be verified', async () => {
    let submitted!: () => void;
    const started = new Promise<void>(resolve => {submitted = resolve;});
    const initial = {canSend: true, requests: [], observation: {execution: 'idle'}} as unknown as ProjectConversationSnapshot;
    const running = {...initial, sessionId: 'native', active: true, submittedTurnId: 'turn',
        observation: {execution: 'running', activeTurnId: 'turn'}} as ProjectConversationSnapshot;
    let current = initial;
    const port = {snapshot: () => current, send: async () => {current = running; submitted(); return current;},
        refresh: async () => current, subscribe: () => () => {}, close: vi.fn(async () => {})};
    const mounts = {list: () => [{at: '/', serverProjectId: 'remote-work', connectionId: 'node', access: 'rw'}],
        projectConversation: vi.fn(async () => port)};
    const chat = vi.fn<Chat>(), {a, b, scope, close} = await fixture(chat, mounts);
    try {
        const native = {alias: 'native', instructions: '', target: {kind: 'harness' as const, id: 'local-harness'}};
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings: {...settings, members: [native, members[0]]}});
        await a.changeRoom({...scope(), kind: 'send', text: 'Start'});
        await started;
        await b.changeRoom({...scope(), kind: 'send', text: '@alpha Override'});
        await waitFor(async () => expect((await b.readRoom(scope())).reason).toBe('unverified'));
        expect(chat).not.toHaveBeenCalled();
        expect(await b.readRoom(scope())).toMatchObject({nativeSession: {profileId: 'test', sessionId: 'native'}});
        await expect(b.changeRoom({...scope(), kind: 'send', text: '@alpha Retry'})).rejects.toMatchObject({code: 'ROOM_UNVERIFIED'});
    } finally {await close();}
});

it('dispatches only valid explicit recipients in order with a single frozen history', async () => {
    const chat = vi.fn<Chat>()
        .mockResolvedValueOnce(completion('{"text":"First opinion","next":"@alpha","done":true}') as never)
        .mockResolvedValueOnce(completion('Second opinion') as never)
        .mockResolvedValueOnce(completion('Follow-up reply') as never);
    const {a, scope, close} = await fixture(chat);
    try {
        const offline = {alias: 'broken', target: {kind: 'connection' as const, id: 'removed'}, instructions: ''};
        const retired = {...members[0], alias: 'retired', modelId: 'removed-model'};
        const named = {...members[2], displayName: 'Policy reviewer'};
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings: {
            ...settings, members: [members[0], members[1], named, offline, retired],
        }});
        await expect(a.changeRoom({...scope(), kind: 'send', text: '@beta @retired Check this'}))
            .rejects.toMatchObject({code: 'ROOM_MODEL_UNAVAILABLE'});
        expect(await a.roomMentions({...scope(), query: 'target:retired'})).toEqual([]);
        expect(await a.roomMentions({...scope(), query: 'target:Policy reviewer'})).toMatchObject([{id: 'review'}]);
        await expect(a.changeRoom({...scope(), kind: 'send', text: '@beta @broken Check this'}))
            .rejects.toMatchObject({code: 'ROOM_TARGET_UNAVAILABLE'});
        await expect(a.changeRoom({...scope(), kind: 'send', text: '@beta @missing Check this'}))
            .rejects.toMatchObject({code: 'ROOM_MENTION_UNKNOWN'});
        expect(chat).not.toHaveBeenCalled();
        expect((await a.readRoom(scope())).messages).toEqual([]);
        await a.changeRoom({...scope(), kind: 'send', text: 'Check this with @beta、@review @BETA。'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        expect(chat.mock.calls.map(([id]) => id).sort()).toEqual(['beta', 'review']);
        const betaCall = chat.mock.calls.find(([id]) => id === 'beta')!;
        const reviewCall = chat.mock.calls.find(([id]) => id === 'review')!;
        expect(reviewCall[1].messages[1]).toEqual(betaCall[1].messages[1]);
        expect(reviewCall[1].messages[1].content).not.toContain('First opinion');
        expect((await a.readRoom(scope())).messages.map(item => item.speaker)).toEqual(['user', 'beta', 'review']);
        await a.changeRoom({...scope(), kind: 'send', text: '@review Follow-up'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        expect(chat.mock.calls.map(([id]) => id).sort()).toEqual(['beta', 'review', 'review']);
    } finally {await close();}
});

it('executes explicit multi-mention model members concurrently and publishes in mention order', async () => {
    let releaseAlpha!: () => void, betaStarted = false;
    const alphaGate = new Promise<void>(resolve => {releaseAlpha = resolve;});
    const chat = vi.fn<Chat>().mockImplementation(async id => {
        if (id === 'alpha') {
            await alphaGate;
            return completion('Alpha finished later', 70) as never;
        }
        betaStarted = true;
        return completion('Beta finished first', 30) as never;
    });
    const {a, scope, close} = await fixture(chat);
    try {
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings});
        await a.changeRoom({...scope(), kind: 'send', text: '@alpha @beta Compare'});
        await waitFor(() => expect(betaStarted).toBe(true));
        expect((await a.readRoom(scope())).messages.map(message => message.speaker)).toEqual(['user']);
        releaseAlpha();
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        const result = await a.readRoom(scope());
        expect(result.messages.map(message => message.speaker)).toEqual(['user', 'alpha', 'beta']);
        expect(result.messages.slice(1)).toEqual([
            expect.objectContaining({speaker: 'alpha', tokens: 70, durationMs: expect.any(Number), createdAt: expect.any(Number)}),
            expect.objectContaining({speaker: 'beta', tokens: 30, durationMs: expect.any(Number), createdAt: expect.any(Number)}),
        ]);
        expect(result.usedTokens).toBe(100);
        expect(chat).toHaveBeenCalledTimes(2);
    } finally {releaseAlpha(); await close();}
});

it('does not invite a moderator to end a turn-limit-only discussion', () => {
    const chair = {...members[0], role: 'moderator' as const};
    const room = {settings: {...settings, members: [chair, members[1]], speakingMode: 'moderator',
        conclusionPolicy: 'turn-limit-only'}, messages: [], artifacts: []} as RoomView;
    const {system} = turnPrompt(room, chair);
    expect(system).toContain('next: "@alias"');
    expect(system).toContain('Do not use done: true.');
    expect(system.match(/done: true/g)).toHaveLength(1);
});

it('enforces moderator routing and ignores legacy member limits on stored rooms', async () => {
    const chat = vi.fn<Chat>()
        .mockResolvedValueOnce(completion('{"text":"Invite critic","next":"@critic"}') as never)
        .mockResolvedValueOnce(completion('{"text":"Critic tries to end","done":true}') as never)
        .mockResolvedValueOnce(completion('{"text":"Final verdict","done":true}') as never);
    const {a, scope, store, close} = await fixture(chat);
    try {
        const moderated: RoomSettings = {
            title: 'Design Review', rules: 'Stay concrete.', maxTurns: 6, tokenBudget: 32_000,
            speakingMode: 'moderator', conclusionPolicy: 'moderator-only',
            members: [
                {alias: 'lead', role: 'moderator', tier: 'fast', maxOutputTokens: 512, instructions: 'Moderate', target: {kind: 'connection', id: 'alpha'}},
                {alias: 'critic', tier: 'optimal', maxOutputTokens: 1024, instructions: 'Critique', target: {kind: 'connection', id: 'alpha'}},
            ],
        };
        const saved = await a.changeRoom({...scope(), kind: 'save', revision: 0, settings: moderated});
        expect(saved.settings.members.every(member => member.maxOutputTokens === undefined)).toBe(true);
        await store.update(scope(), before => ({...before!, settings: moderated}));
        await a.changeRoom({...scope(), kind: 'send', text: 'Review RFC'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        const room = await a.readRoom(scope());
        expect(room.messages.map(m => m.speaker)).toEqual(['user', 'lead', 'critic', 'lead']);
        expect(chat.mock.calls.map(([, request]) => request.maxTokens)).toEqual([16_384, 16_384, 16_384]);
        expect(chat.mock.calls[0][1].messages?.[0]?.content).not.toContain('Keep your reply brief and dense.');
    } finally {await close();}
});

it('runs blind parallel mode with frozen context followed by moderator synthesis', async () => {
    let releaseFirst!: () => void, secondStarted = false;
    const firstGate = new Promise<void>(resolve => {releaseFirst = resolve;});
    const chat = vi.fn<Chat>().mockImplementation(async id => {
        if (id === 'alpha') {
            await firstGate;
            return completion('{"text":"Opinion A","artifact":{"name":"Shared","content":"A"}}', 111) as never;
        }
        if (id === 'beta') {
            secondStarted = true;
            return completion('{"text":"Opinion B","artifact":{"name":"Shared","content":"B"}}', 222) as never;
        }
        return completion('{"text":"Synthesized verdict","next":"@rev_a"}', 333) as never;
    });
    const {a, scope, close} = await fixture(chat);
    try {
        const panel: RoomSettings = {
            title: 'Blind Panel', rules: '', maxTurns: 6, tokenBudget: 32_000,
            speakingMode: 'parallel', conclusionPolicy: 'moderator-only',
            members: [
                {alias: 'rev_a', instructions: 'UX', target: {kind: 'connection', id: 'alpha'}},
                {alias: 'rev_b', instructions: 'Security', target: {kind: 'connection', id: 'beta'}},
                {alias: 'chair', role: 'moderator', instructions: 'Synthesize', target: {kind: 'connection', id: 'review'}},
            ],
        };
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings: panel});
        await a.changeRoom({...scope(), kind: 'send', text: 'Evaluate PR'});
        await waitFor(() => expect(secondStarted).toBe(true));
        expect(chat.mock.calls.map(([id]) => id).sort()).toEqual(['alpha', 'beta']);
        expect(chat.mock.calls.some(([id]) => id === 'review')).toBe(false);
        releaseFirst();
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        const room = await a.readRoom(scope());
        expect(room.messages.map(m => m.speaker)).toEqual(['user', 'rev_a', 'rev_b', 'chair']);
        expect(room.artifacts).toEqual([{name: 'Shared', content: 'B', author: 'rev_b'}]);
        expect(room.usedTokens).toBe(666);
        expect(chat.mock.calls.map(([id]) => id).sort()).toEqual(['alpha', 'beta', 'review']);
        const betaCall = chat.mock.calls.find(([id]) => id === 'beta')!;
        const synthesisCall = chat.mock.calls.find(([id]) => id === 'review')!;
        expect(betaCall[1].messages[1].content).not.toContain('Opinion A');
        const context = JSON.parse(String(synthesisCall[1].messages[1].content));
        expect(context.messages).toEqual([expect.objectContaining({speaker: 'user', text: 'Evaluate PR'})]);
        expect(context.reviewContributions.map((message: {text: string}) => message.text)).toEqual(['Opinion A', 'Opinion B']);
        const instructions = String(synthesisCall[1].messages[0].content);
        expect(instructions).toContain('unverified claims');
        expect(instructions.indexOf('Do not use next.')).toBeGreaterThan(instructions.indexOf('Your assignment:'));
    } finally {releaseFirst(); await close();}
});

it('keeps the original references and all current-panel replies for synthesis beyond the recent history window', () => {
    const original = {messages: [{speaker: 'user', text: 'Check the original'}], references: [{markdown: 'Original evidence'}]};
    const replies = Array.from({length: 11}, (_, index) => ({id: 'current-' + index, speaker: 'reviewer' + index, text: 'Opinion ' + index}));
    const room = {messages: [{id: 'old-0', speaker: 'reviewer0', text: 'Earlier opinion'}, ...replies], artifacts: []} as RoomView;
    const summary = JSON.parse(roomSynthesisContext(room, JSON.stringify(original), 'current'));
    expect(summary).toEqual({...original, artifacts: [], reviewContributions: replies});
});

it('shows multiline model text even when its JSON has literal newlines and ignores unvalidated controls', () => {
    const raw = '{"text":"First line\nSecond line","next":"@beta","done":true,"artifact":{"name":"Plan","content":"Draft"}}';
    expect(readReply(raw, 'alpha')).toEqual({text: 'First line\nSecond line', done: false});
});

it.each([
    ['length', '{"text":"interrupted', 'ROOM_OUTPUT_LIMIT'],
    ['stop', '', 'ROOM_OUTPUT_EMPTY'],
])('honors provider capabilities and classifies a %s response without publishing it', async (finishReason, content, code) => {
    const result = completion(content);
    const chat = vi.fn<Chat>().mockResolvedValueOnce({...result, choices: [{...result.choices[0], finish_reason: finishReason}]} as never);
    const {a, scope, close} = await fixture(chat);
    try {
        await a.changeRoom({...scope(), kind: 'save', revision: 0,
            settings: {...settings, members: [{...members[0], maxOutputTokens: 16_385}]}});
        await a.changeRoom({...scope(), kind: 'send', text: 'Review the issue'});
        await waitFor(async () => expect((await a.readRoom(scope())).errorCode).toBe(code));
        expect(chat.mock.calls[0][1].maxTokens).toBe(16_384);
        expect((await a.readRoom(scope())).messages.map(message => message.speaker)).toEqual(['user']);
    } finally {await close();}
});

it('exposes target model catalogs and forwards member modelId and reasoningEffort for both connections and harnesses', async () => {
    const idle = {execution: 'idle', lastResult: 'completed', owned: true};
    const state = {sessionId: 'native', canSend: true, requests: [], submittedTurnId: 'turn', observation: idle,
        messages: [{role: 'assistant', turnId: 'turn', text: 'Harness done\nDONE'}],
        usage: {complete: true, totals: {inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0}}} as unknown as ProjectConversationSnapshot;
    const port = {snapshot: () => state, send: vi.fn(async () => state), close: vi.fn(async () => {})};
    const harnessClient = {
        models: vi.fn(async () => ({models: [{id: 'codex-max', label: 'Codex Max', reasoningEfforts: [{id: 'low', label: 'Low'}, {id: 'high', label: 'High'}]}]})),
        close: vi.fn(async () => {}),
    };
    const mounts = {
        list: () => [{at: '/', serverProjectId: 'remote-work', connectionId: 'node', access: 'rw'}],
        projectHarness: vi.fn(async () => harnessClient),
        projectConversation: vi.fn(async () => port),
    };
    const chat = vi.fn<Chat>().mockResolvedValueOnce(completion('{"text":"Model reply","next":"@coder"}') as never);
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const services = {
        projects: {get: async () => ({project: {id: 'work'}}), remoteMounts: mounts},
        vfs: manager,
        agentService: {
            getConnections: async () => [{id: 'alpha', name: 'Alpha', providerId: 'provider', credentialsReady: true, tiers: {standard: 'model-std', optimal: 'model-deep'}}],
            getConnection: async () => ({id: 'alpha', name: 'Alpha', providerId: 'provider', credentialsReady: true, tiers: {standard: 'model-std', optimal: 'model-deep'}}),
            getDefaultConnection: vi.fn(async () => ({id: 'alpha'})),
            getProvider: () => ({id: 'provider', models: [
                {id: 'model-std', name: 'Standard', reasoning: {efforts: [{id: 'low', label: 'Low'}, {id: 'high', label: 'High'}], canDisable: true}},
                {id: 'model-deep', name: 'Deep', reasoning: {efforts: [{id: 'medium', label: 'Medium'}, {id: 'high', label: 'High'}]}},
            ]}),
            getHarnessConnections: async () => [{id: 'local-harness', projectId: 'work', name: 'Harness', profileId: 'codex', nodeConnectionId: 'node'}],
        },
        kernel: {llmService: {chat}},
    } as unknown as LocalApplicationServices;
    const stopExecution = await startExecution(services);
    const service = new RoomService(services);
    const scope = (): RoomScope => ({projectId: 'work', roomId, operationId: randomUUID()});
    const roomId = randomUUID();
    try {
        const targets = await service.roomTargets('work');
        const connTarget = targets.find(item => item.kind === 'connection')!;
        const harnessTarget = targets.find(item => item.kind === 'harness')!;
        expect(connTarget.isDefault).toBe(true);
        expect(services.agentService.getDefaultConnection).toHaveBeenCalledWith('chat');
        expect(connTarget.models?.map(m => m.id)).toEqual(['model-std', 'model-deep']);
        expect(connTarget.tierModelIds).toEqual({standard: 'model-std', fast: 'model-deep', optimal: 'model-deep'});
        expect(connTarget.configuredTiers).toEqual(['standard', 'optimal']);
        expect(connTarget.models?.[0].reasoningEfforts.map(e => e.id)).toEqual(['off', 'low', 'high']);
        expect(harnessTarget.models?.[0]).toEqual({id: 'codex-max', label: 'Codex Max', reasoningEfforts: [{id: 'low', label: 'Low'}, {id: 'high', label: 'High'}]});
        await service.changeRoom({...scope(), kind: 'save', revision: 0, settings: {
            title: 'Hybrid Room', rules: '', maxTurns: 4, tokenBudget: 32_000,
            members: [
                {alias: 'planner', instructions: 'Plan', target: {kind: 'connection', id: 'alpha'}, modelId: 'model-deep', reasoningEffort: 'high'},
                {alias: 'coder', instructions: 'Code', target: {kind: 'harness', id: 'local-harness'}, modelId: 'codex-max', reasoningEffort: 'high'},
            ],
        }});
        await service.changeRoom({...scope(), kind: 'send', text: 'Ship it'});
        await waitFor(async () => expect((await service.readRoom(scope())).reason).toBe('concluded'));
        expect(chat.mock.calls[0][1]).toMatchObject({model: 'model-deep', thinking: true, reasoningEffort: 'high'});
        expect(port.send.mock.calls[0][2]).toEqual({modelId: 'codex-max', reasoningEffort: 'high'});
        const completed = await service.readRoom(scope());
        const [planner, coder] = completed.settings.members;
        await service.changeRoom({...scope(), kind: 'save', revision: completed.revision, settings: {
            ...completed.settings, members: [{...planner, modelId: undefined, tier: 'fast'}, coder],
        }});
        chat.mockResolvedValueOnce(completion('Fast-tier reply') as never);
        await service.changeRoom({...scope(), kind: 'send', text: '@planner Check again'});
        await waitFor(async () => expect((await service.readRoom(scope())).reason).toBe('concluded'));
        expect(chat.mock.calls[1][1]).toMatchObject({model: connTarget.tierModelIds?.fast});
    } finally {service.dispose(); await stopExecution(); await manager.dispose();}
});

it('supports non-destructive room branches: restart blank, restart keeping blackboard, fork from message, switch, rename and delete', async () => {
    const chat = vi.fn<Chat>()
        .mockResolvedValueOnce(completion('{"text":"Initial proposal","artifact":{"name":"Spec","content":"v1"},"done":true}') as never)
        .mockResolvedValueOnce(completion('{"text":"Forked take","done":true}') as never);
    const {a, scope, close} = await fixture(chat);
    try {
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings});
        await a.changeRoom({...scope(), kind: 'send', text: 'Design v1'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        const main = await a.readRoom(scope());
        expect(main.activeBranchId).toBe('main');
        expect(main.branches).toHaveLength(1);
        expect(main.messages).toHaveLength(2);
        expect(main.artifacts).toHaveLength(1);
        expect(main.usedTokens).toBeGreaterThan(0);

        const kept = await a.changeRoom({...scope(), kind: 'branch.create', revision: main.revision, inheritArtifacts: true});
        expect(kept.activeBranchId).not.toBe('main');
        expect(kept.messages).toEqual([]);
        expect(kept.artifacts).toEqual(main.artifacts);
        expect(kept.usedTokens).toBe(0);
        expect(kept.reason).toBe('ready');
        expect(kept.branches).toHaveLength(2);

        const blank = await a.changeRoom({...scope(), kind: 'branch.create', revision: kept.revision, name: 'clean-run', inheritArtifacts: false});
        expect(blank.messages).toEqual([]);
        expect(blank.artifacts).toEqual([]);
        expect(blank.branches?.find(b => b.id === blank.activeBranchId)?.name).toBe('clean-run');

        const beforeSnapshotRead = await a.readRoom(scope());
        const inactiveMain = await a.readRoom({...scope(), branchId: 'main'});
        expect(inactiveMain.messages).toEqual(main.messages);
        expect(inactiveMain.artifacts).toEqual(main.artifacts);
        expect(inactiveMain.activeBranchId).toBe('main');
        expect(inactiveMain.revision).toBe(beforeSnapshotRead.revision);
        const afterSnapshotRead = await a.readRoom(scope());
        expect(afterSnapshotRead.activeBranchId).toBe(beforeSnapshotRead.activeBranchId);
        expect(afterSnapshotRead.revision).toBe(beforeSnapshotRead.revision);
        await expect(a.readRoom({...scope(), branchId: 'missing'})).rejects.toMatchObject({code: 'ROOM_BRANCH_NOT_FOUND'});

        const backToMain = await a.changeRoom({...scope(), kind: 'branch.switch', revision: blank.revision, branchId: 'main'});
        expect(backToMain.messages).toEqual(main.messages);
        expect(backToMain.artifacts).toEqual(main.artifacts);
        expect(backToMain.usedTokens).toBe(main.usedTokens);

        const firstMsgId = backToMain.messages[0].id;
        const forked = await a.changeRoom({...scope(), kind: 'branch.create', revision: backToMain.revision, forkMessageId: firstMsgId});
        expect(forked.messages).toEqual([backToMain.messages[0]]);
        expect(forked.artifacts).toEqual(main.artifacts);
        expect(forked.branches?.find(b => b.id === forked.activeBranchId)).toMatchObject({parentBranchId: 'main', forkMessageId: firstMsgId});

        await a.changeRoom({...scope(), kind: 'send', text: 'Try angle B'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        const afterForkRun = await a.readRoom(scope());
        expect(afterForkRun.messages.map(m => m.text)).toContain('Forked take');

        const renamed = await a.changeRoom({...scope(), kind: 'branch.rename', revision: afterForkRun.revision, branchId: afterForkRun.activeBranchId!, name: 'angle-b'});
        expect(renamed.branches?.find(b => b.id === renamed.activeBranchId)?.name).toBe('angle-b');

        const afterDelete = await a.changeRoom({...scope(), kind: 'branch.delete', revision: renamed.revision, branchId: renamed.activeBranchId!});
        expect(afterDelete.branches).toHaveLength(3);
        expect(afterDelete.activeBranchId).not.toBe(renamed.activeBranchId);

        const switchedMain = afterDelete.activeBranchId === 'main'
            ? afterDelete
            : await a.changeRoom({...scope(), kind: 'branch.switch', revision: afterDelete.revision, branchId: 'main'});
        expect(switchedMain.messages.map(m => m.text)).toEqual(['Design v1', 'Initial proposal']);
    } finally {await close();}
});

it('supports continuing after turn-limit, requesting moderator synthesis, and exposing live progress', async () => {
    let releaseTurn!: () => void;
    const gate = new Promise<void>(resolve => {releaseTurn = resolve;});
    const chat = vi.fn<Chat>()
        .mockImplementationOnce(async () => {await gate; return completion('{"text":"First pass"}') as never;})
        .mockResolvedValueOnce(completion('{"text":"Second pass","done":true}') as never)
        .mockResolvedValueOnce(completion('{"text":"Final synthesis","artifact":{"name":"Consensus","content":"Agreed"},"done":true}') as never);
    const {a, scope, close} = await fixture(chat);
    try {
        const moderated = {
            ...settings, maxTurns: 1, speakingMode: 'moderator' as const, conclusionPolicy: 'moderator-only' as const,
            members: [
                {alias: 'chair', role: 'moderator' as const, instructions: 'Lead', target: {kind: 'connection' as const, id: 'alpha'}},
                {alias: 'arch', instructions: 'Design', target: {kind: 'connection' as const, id: 'beta'}},
            ],
        };
        await a.changeRoom({...scope(), kind: 'save', revision: 0, settings: moderated});
        await a.changeRoom({...scope(), kind: 'send', text: 'Evaluate options'});
        await waitFor(async () => expect((await a.readRoom(scope())).progress?.queued).toEqual(['arch']));
        releaseTurn();
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('turn-limit'));

        await a.changeRoom({...scope(), kind: 'continue'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('turn-limit'));
        expect((await a.readRoom(scope())).messages.map(m => m.speaker)).toEqual(['user', 'chair', 'arch']);

        await a.changeRoom({...scope(), kind: 'summarize'});
        await waitFor(async () => expect((await a.readRoom(scope())).reason).toBe('concluded'));
        const final = await a.readRoom(scope());
        expect(final.messages.at(-1)).toMatchObject({speaker: 'chair', text: 'Final synthesis'});
        expect(final.artifacts).toEqual([{name: 'Consensus', content: 'Agreed', author: 'chair'}]);
    } finally {releaseTurn(); await close();}
});

it('starts a workflow receipt timeout at dispatch and excludes settled parallel siblings',()=>{
    const base=changeRoomRecord({projectId:'root',roomId:'room',operationId:'save',kind:'save',settings,revision:0});
    const active={id:'running',deadline:Date.now()-1,visited:[],speaker:'alpha'};
    const queued={...base,active,workflowBranchId:'main',reason:'running' as const};
    expect(effectiveReason(queued)).toBe('running');
    expect(effectiveReason({...queued,workflowBranchId:undefined})).toBe('unverified');
    const task={id:'job',connectionId:'alpha',reserve:100,startedAt:Date.now()};
    expect(effectiveReason({...queued,modelTask:task})).toBe('running');
    const old={...task,startedAt:0};
    expect(effectiveReason({...queued,modelTask:old})).toBe('unverified');
    const batch={context:'',remaining:[],results:{old:{tokens:10}}};
    expect(effectiveReason({...queued,active:{...active,batch},modelTasks:{old}})).toBe('running');
    expect(effectiveReason({...queued,nativeDispatch:'native',active:{...active,deadline:turnDeadline()}})).toBe('running');
    expect(effectiveReason({...queued,nativeDispatch:'native'})).toBe('unverified');
});

it('materializes legacy branch summaries once and skips already adopted rooms',async()=>{
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    try{
        const fs=await manager.openFileSystem('/'),path='/var/lib/projects/p/rooms.seq',seq=fs.meta.seq!;
        await fs.driver.createFile({parentPath:'/var/lib/projects/p',name:'rooms.seq',type:'seqfile',recursive:true});
        await seq.setEntry(path,'index',JSON.stringify([{id:'a',title:'A'},{id:'b',title:'B'}]));
        await seq.setEntry(path,'a',JSON.stringify({branches:[{id:'main'},{id:'topic',name:'Topic'}],messages:['PRIVATE']}));
        const store=new RoomStore(fs,async()=>({adoptedRooms:()=>new Set(['b'])} as never));
        const reads=vi.spyOn(seq,'getEntries');
        expect(await store.unmanaged('p')).toMatchObject([{id:'a',branches:[{id:'topic'}]}]);
        expect(await store.unmanaged('p')).toMatchObject([{id:'a',branches:[{id:'topic'}]}]);
        expect(reads.mock.calls).toEqual([[path,['a']]]);
        expect(await seq.getEntry(path,'index')).not.toContain('PRIVATE');
    }finally{await manager.dispose();}
});
