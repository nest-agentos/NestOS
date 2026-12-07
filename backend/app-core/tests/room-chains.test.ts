import {expect, it, vi} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import {randomUUID} from '@nestos/common';
import type {RoomChainPlan, RoomSettings} from '@nestos/app-contracts/services';
import {openApplicationView} from '../src/host/application-view';
import {createApplicationRuntime} from '../src/runtime/create-application-runtime';

async function modelBackend() {
    const backend = new MemoryBackend();
    await backend.init();
    for (const path of ['/etc', '/etc/llm', '/etc/llm/.providers', '/etc/llm/.connections']) await backend.mkdir(path);
    const encode = (data: object) => new TextEncoder().encode(JSON.stringify(data));
    await backend.write('/etc/llm/.providers/room-model.json', encode({id: 'room-model', name: 'Room model',
        implementation: 'openai-compatible', apiKey: 'fixture', baseURL: 'http://localhost:18449', models: [{id: 'mock-model', name: 'Mock'}]}));
    await backend.write('/etc/llm/.connections/model.json', encode({id: 'model', name: 'Room connection',
        providerId: 'room-model', tiers: {standard: 'mock-model'}}));
    return backend;
}

it('confirms a frozen roster and passes original input and both blackboards through a durable three-stage Flow', async () => {
    const prompts: string[] = [];
    const fetch = vi.fn(async (_url, init?: RequestInit) => {
        prompts.push(String(init?.body));
        const stage = prompts.length;
        return new Response(JSON.stringify({id: 'response', object: 'chat.completion', created: 1, model: 'mock-model',
            choices: [{index: 0, message: {role: 'assistant', content: JSON.stringify({text: 'Concluded', done: true,
                artifact: {name: 'Board ' + stage, content: 'blackboard-content-' + stage}})}, finish_reason: 'stop'}],
            usage: {prompt_tokens: 20, completion_tokens: 5, total_tokens: 25}}),
        {status: 200, headers: {'Content-Type': 'application/json'}});
    });
    vi.stubGlobal('fetch', fetch);
    const storage = await modelBackend();
    const closeStorage = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
    const boot = () => createApplicationRuntime({backend: storage, ownerKind: 'cli', digitalTwinAutoStart: false});
    let runtime = await boot();
    try {
        let app = await openApplicationView(runtime);
        try {
            const project = await runtime.projects.personal(), id = randomUUID(), roomId = randomUUID();
            const scope = () => ({projectId: project.project.id, operationId: randomUUID()});
            const settings: RoomSettings = {title: 'Review', rules: '', maxTurns: 4, tokenBudget: 30_000,
                members: [{alias: 'reviewer', instructions: 'Verify the evidence', target: {kind: 'connection', id: 'model'}}]};
            await app.backend.changeRoom!({...scope(), roomId, kind: 'save', revision: 0, settings});
            const groupId = randomUUID(), {members, title, ...groupSettings} = settings;
            await app.backend.changeDiscussionGroup!({...scope(), kind: 'save', id: groupId, revision: 0,
                group: {name: 'Saved review group', settings: groupSettings, roles: members.map(({target, ...member}) => member)}});
            const plan: RoomChainPlan = {title: 'Three stages', input: 'original-evidence\n' + 'x'.repeat(6000) + 'end-of-source',
                stages: [{source: {kind: 'room', id: roomId}},
                    {source: {kind: 'group', id: groupId, revision: 1}, checkpoint: true},
                    {source: {kind: 'template', id: 'review', settings: {...settings, title: 'Finalize'}}}]};
            const preview = await app.backend.roomChains!({...scope(), kind: 'preview', plan});
            if (preview.kind !== 'preview') throw new Error('Missing confirmation');
            const {digest, stages} = preview.confirmation;
            expect(stages.map(row => [row.title, row.settings.members[0]?.modelId])).toEqual([
                [title, 'mock-model'], ['Saved review group', 'mock-model'], ['Finalize', 'mock-model']]);
            expect(fetch).not.toHaveBeenCalled();
            const start = {...scope(), id, kind: 'start' as const, plan, digest};
            await expect(app.backend.changeRoomChain!({...start, digest: '0'.repeat(64)})).rejects.toMatchObject({code: 'ROOM_CHAIN_CONFIRMATION_CHANGED'});
            const read = async () => {
                const view = await app.backend.roomChains!({...scope(), kind: 'read', id});
                if (view.kind !== 'read') throw new Error('Missing run');
                return view.run;
            };
            await app.backend.changeRoomChain!(start);
            await vi.waitFor(async () => expect((await read()).stages.map(row => row.status))
                .toEqual(['completed', 'waiting', 'pending']), {timeout: 12_000});
            expect(prompts).toHaveLength(1);
            const roots = await runtime.kernel.kernel.listRecoveryTasks('flow.scheduler');
            expect(roots).toHaveLength(1);
            const root = roots[0]!, session = await runtime.kernel.kernel.openSession(root.sessionId);
            const key = `flow.run.${root.taskId}.scheduler-owner`;
            const lease = await session.getShared(key);
            await session.setShared(key, {...lease!.value as object, expiresAt: 0}, {expectedVersion: lease!.version});
            await app.close();
            await runtime.dispose();
            runtime = await boot();
            app = await openApplicationView(runtime);
            expect((await read()).stages[1]?.status).toBe('waiting');
            const resume = {...scope(), kind: 'continue' as const, id, stage: 1};
            await app.backend.changeRoomChain!(resume);
            await vi.waitFor(async () => expect((await read()).stages.every(row => row.status === 'completed')).toBe(true), {timeout: 12_000});
            await app.backend.changeRoomChain!(resume);
            await app.backend.changeRoomChain!(start);
            expect(prompts).toHaveLength(3);
            expect(prompts[0]).toContain('original-evidence');
            expect(prompts[1]).toContain('blackboard-content-1');
            expect(prompts[2]).toContain('blackboard-content-1');
            expect(prompts[2]).toContain('blackboard-content-2');
            expect(prompts[2]).not.toContain('end-of-source');
            expect(await app.backend.roomChains!({...scope(), kind: 'artifact', id})).toMatchObject({text: expect.stringContaining('end-of-source')});
            expect(await app.backend.roomChains!({...scope(), kind: 'artifact', id, stage: 1})).toMatchObject({text: expect.stringContaining('blackboard-content-2')});
            const run = await read();
            expect(run.stages.every(row => !!row.roomId && row.roomId !== roomId)).toBe(true);
            expect((await app.backend.readRoom!({...scope(), roomId})).messages).toEqual([]);
            expect((await app.backend.listRooms!(project.project.id)).map(row => row.id)).toEqual([roomId]);
        } finally {await app.close();}
    } finally {await runtime.dispose(); closeStorage.mockRestore(); await storage.close(); vi.unstubAllGlobals();}
}, 40_000);
