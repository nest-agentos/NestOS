import {expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {Kernel} from '@nestos/durable-kernel';
import {SessionDirectoryStorageResolver} from '@nestos/llm-session';
import {DurableChatProgram} from '@nestos/llm-tasks';
import {randomUUID} from '@nestos/common';
import type {LocalApplicationServices, RoomScope, RoomSettings} from '@nestos/app-contracts/services';
import {RoomExecution} from '../src/rooms/execution';
import {roomExecutionSession} from '../src/rooms/execution-session';
import {RoomService} from '../src/rooms/service';
import {RoomStore} from '../src/rooms/store';
import {createApplicationRuntime} from '../src/runtime/create-application-runtime';
import {openApplicationView} from '../src/host/application-view';

const settings: RoomSettings = {title: 'Review', rules: '', maxTurns: 5, tokenBudget: 32_000,
    members: [{alias: 'reviewer', instructions: '', target: {kind: 'connection', id: 'model'}}]};

async function fixture() {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    const invoke = vi.fn(async () => ({id: 'response', model: 'chat-model',
        choices: [{message: {role: 'assistant', content: 'Approved\nDONE'}, finish_reason: 'stop'}], usage: {total_tokens: 25}}));
    const scope: RoomScope = {projectId: 'work', roomId: randomUUID(), operationId: randomUUID()};
    const open = async (maxConcurrent?: number) => {
        const kernel = new Kernel({catalog: {fs, rootPath: '/test-kernel'}, pollMs: 15, maxConcurrent});
        kernel.registerStorageResolver(new SessionDirectoryStorageResolver(fs));
        kernel.registerProgram(new DurableChatProgram());
        kernel.registerEffect({kind: 'llm.chat', version: '1', execute: invoke});
        const connection = {id: 'model', providerId: 'vendor', credentialsReady: true, tiers: {standard: 'chat-model'}};
        const services = {vfs: manager, projects: {get: async () => ({project: {id: 'work'}})},
            agentService: {getConnections: async () => [connection], getConnection: async () => connection,
                getProvider: () => ({id: 'vendor', models: [{id: 'chat-model', name: 'Chat'}]})},
            kernel: {llmService: {chat: async () => {throw new Error('Unexpected direct provider call');}}}} as unknown as LocalApplicationServices;
        services.roomExecution = new RoomExecution(kernel, services, {acquireMetadataLease: async () => true, acquireLater: async () => true});
        await kernel.initialize();
        return {kernel, rooms: new RoomService(services), close: async () => {kernel.dispose(); await kernel.waitIdle();}};
    };
    return {manager, scope, invoke, open};
}

it('retains named room backups while expiring old automatic settings versions', async () => {
    const {manager, scope, open} = await fixture();
    const {rooms, close} = await open();
    const request = () => ({...scope, operationId: randomUUID()});
    const original = {...settings, members: [{...settings.members[0], modelId: 'retired'}]};
    try {
        let {revision} = await rooms.changeRoom({...request(), kind: 'save', revision: 0, settings: original});
        const backup = {...request(), kind: 'backup' as const, revision, name: 'Baseline'};
        ({revision} = await rooms.changeRoomRecovery(backup));
        for (let i = 0; i < 22; i++) {
            ({revision} = await rooms.changeRoom({...request(), kind: 'save', revision, settings: {...settings, rules: `Version ${i}`}}));
        }
        const view = await rooms.roomRecovery({...request(), kind: 'settings', versionId: backup.operationId});
        expect(view).toMatchObject({kind: 'settings', comparison: {previous: original, unavailableMembers: ['reviewer']}});
        if (view.kind !== 'settings') throw new Error('Unexpected recovery view');
        expect(view.versions).toHaveLength(21);
        expect(view.versions.some(version => 'settings' in version)).toBe(false);
        await expect(rooms.roomRecovery({...request(), kind: 'settings', versionId: 'revision-2'}))
            .rejects.toMatchObject({code: 'ROOM_SETTINGS_VERSION_NOT_FOUND'});
        await rooms.changeRoomRecovery({...request(), kind: 'restore', revision, versionId: backup.operationId});
        expect((await rooms.readRoom(request())).settings).toEqual(original);
    } finally {await close(); await manager.dispose();}
});

it('dispatches a model task after admission and attaches the same result after a room-store write failure', async () => {
    const {manager, scope, invoke, open} = await fixture();
    const {kernel, rooms, close} = await open();
    const update = RoomStore.prototype.update;
    let failedWrite = false;
    const write = vi.spyOn(RoomStore.prototype, 'update').mockImplementation(function (this: RoomStore, key, mutate, create) {
        return update.call(this, key, before => {
            const after = mutate(before);
            if (!failedWrite && after.reason === 'concluded') {
                failedWrite = true;
                throw new Error('Room write interrupted');
            }
            return after;
        }, create);
    });
    try {
        await rooms.changeRoom({...scope, kind: 'save', revision: 0, settings});
        const send = {...scope, operationId: randomUUID(), kind: 'send' as const, text: 'Review this'};
        await rooms.changeRoom(send);
        await vi.waitFor(async () => expect((await rooms.readRoom(send)).reason).toBe('concluded'), {timeout: 10_000});
        await rooms.changeRoom(send);
        const room = await rooms.readRoom(send);
        expect(failedWrite).toBe(true);
        expect(room.operationAccepted).toBe(true);
        expect(room.usedTokens).toBe(25);
        expect(room.messages.map(item => item.text)).toEqual(['Review this', 'Approved']);
        expect(invoke).toHaveBeenCalledOnce();
        const tasks = await kernel.listSessionTasks(roomExecutionSession(scope));
        expect(tasks.map(task => task.program.kind).sort()).toEqual(['llm.chat', 'room.discussion']);
    } finally {write.mockRestore(); await close(); await manager.dispose();}
}, 15_000);

it('reattaches concurrent batch child tasks after persisting one result is interrupted', async () => {
    const {manager, scope, invoke, open} = await fixture();
    const {kernel, rooms, close} = await open();
    const update = RoomStore.prototype.update;
    let failedResultWrite = false;
    const write = vi.spyOn(RoomStore.prototype, 'update').mockImplementation(function (this: RoomStore, key, mutate, create) {
        return update.call(this, key, before => {
            const after = mutate(before);
            const results = after.active?.batch?.results;
            if (!failedResultWrite && results && Object.keys(results).length > 0) {
                failedResultWrite = true;
                throw new Error('Batch result write interrupted');
            }
            return after;
        }, create);
    });
    try {
        const batchSettings: RoomSettings = {...settings, members: [settings.members[0],
            {alias: 'critic', instructions: '', target: {kind: 'connection', id: 'model'}}]};
        await rooms.changeRoom({...scope, kind: 'save', revision: 0, settings: batchSettings});
        const send = {...scope, operationId: randomUUID(), kind: 'send' as const, text: '@reviewer @critic Review'};
        await rooms.changeRoom(send);
        await vi.waitFor(async () => expect((await rooms.readRoom(send)).reason).toBe('concluded'), {timeout: 10_000});
        await rooms.changeRoom(send);
        const room = await rooms.readRoom(send);
        expect(failedResultWrite).toBe(true);
        expect(room.messages.map(item => item.speaker)).toEqual(['user', 'reviewer', 'critic']);
        expect(room.usedTokens).toBe(50);
        expect(invoke).toHaveBeenCalledTimes(2);
        const tasks = await kernel.listSessionTasks(roomExecutionSession(scope));
        expect(tasks.filter(task => task.program.kind === 'llm.chat')).toHaveLength(2);
    } finally {write.mockRestore(); await close(); await manager.dispose();}
}, 15_000);

it('resumes an accepted discussion after Kernel restart with the original submission identity', async () => {
    const {manager, scope, invoke, open} = await fixture();
    let runtime = await open(0);
    try {
        await runtime.rooms.changeRoom({...scope, kind: 'save', revision: 0, settings});
        const send = {...scope, operationId: randomUUID(), kind: 'send' as const, text: 'Resume this'};
        await runtime.rooms.changeRoom(send);
        expect((await runtime.rooms.readRoom(send)).operationAccepted).toBe(true);
        expect(invoke).not.toHaveBeenCalled();
        await runtime.close();
        runtime = await open();
        await runtime.kernel.recoverSessions([roomExecutionSession(scope)], {takeover: true});
        await vi.waitFor(async () => expect((await runtime.rooms.readRoom(send)).reason).toBe('concluded'), {timeout: 10_000});
        expect((await runtime.rooms.readRoom(send)).usedTokens).toBe(25);
        expect(invoke).toHaveBeenCalledOnce();
    } finally {await runtime.close(); await manager.dispose();}
}, 15_000);

it('runs model members through the production application view and driver', async () => {
    const backend = new MemoryBackend();
    await backend.init();
    for (const path of ['/etc', '/etc/llm', '/etc/llm/.providers', '/etc/llm/.connections']) await backend.mkdir(path);
    const encode = (data: object) => new TextEncoder().encode(JSON.stringify(data));
    await backend.write('/etc/llm/.providers/room-model.json', encode({id: 'room-model', name: 'Room model',
        implementation: 'openai-compatible', apiKey: 'fixture', baseURL: 'http://localhost:18449',
        models: [{id: 'mock-model', name: 'Mock'}]}));
    await backend.write('/etc/llm/.connections/model.json', encode({id: 'model', name: 'Room connection',
        providerId: 'room-model', tiers: {standard: 'mock-model'}}));
    const fetch = vi.fn(async () => new Response(JSON.stringify({id: 'response', object: 'chat.completion', created: 1, model: 'mock-model',
        choices: [{index: 0, message: {role: 'assistant', content: 'Approved\nDONE'}, finish_reason: 'stop'}],
        usage: {prompt_tokens: 20, completion_tokens: 5, total_tokens: 25}}),
    {status: 200, headers: {'Content-Type': 'application/json'}}));
    vi.stubGlobal('fetch', fetch);
    try {
        const runtime = await createApplicationRuntime({backend, digitalTwinAutoStart: false});
        try {
            const app = await openApplicationView(runtime);
            try {
                const project = await runtime.projects.personal();
                const scope = {projectId: project.project.id, roomId: randomUUID(), operationId: randomUUID()};
                await app.backend.changeRoom!({...scope, kind: 'save', revision: 0, settings});
                const request = {...scope, operationId: randomUUID(), kind: 'send' as const, text: 'Review this'};
                await app.backend.changeRoom!(request);
                await vi.waitFor(async () => expect((await app.backend.readRoom!(request)).reason).not.toBe('running'), {timeout: 10_000});
                const tasks = await runtime.kernel.kernel.listSessionTasks(roomExecutionSession(scope));
                expect(tasks.find(task => task.program.kind === 'llm.chat')?.exit?.error).toBeUndefined();
                expect(await app.backend.readRoom!(request)).toMatchObject({reason: 'concluded', usedTokens: 25, operationAccepted: true});
                expect(fetch).toHaveBeenCalledOnce();
            } finally {await app.close();}
        } finally {await runtime.dispose();}
    } finally {vi.unstubAllGlobals();}
}, 18_000);
