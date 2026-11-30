import {ResourceCommand} from '@nestos/app-contracts';
import {expect, it, vi} from 'vitest';
import {randomUUID} from '@nestos/common';
import {RpcPeer, installViewProjections} from '@nestos/app-transport/application';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {Call} from '@nestos/app-transport/rpc';
import {textRuntime} from '../../../backend/app-core/tests/helpers/text-runtime';

it('opens a project-isolated Room over the application transport using its summary and detail queries', async () => {
    const fixture = await textRuntime();
    const calls: Call[] = [];
    const server = new RpcPeer('server', async () => ({value: null}));
    const client = new RpcPeer('client', call => {calls.push(call); return server.handle(call);}, undefined, installViewProjections);
    try {
        const baseline = await fixture.runtime.events.eventBaseline();
        const projectId = (await fixture.runtime.projects.personal()).project.id, roomId = randomUUID();
        const boot = await server.bootstrap(fixture.view.backend);
        client.applyUpdates(boot.updates);
        const remote = client.decode(boot.value!) as ApplicationBackend;
        const scope = () => ({projectId, roomId, operationId: randomUUID()});
        expect(calls).toEqual([]);
        const targets = await remote.roomTargets!(projectId);
        const target = targets.find(item => item.kind === 'connection');
        expect(target).toBeDefined();
        await remote.changeRoom!({...scope(), kind: 'save', revision: 0, settings: {
            title: 'Review room', rules: 'Stay on scope', maxTurns: 8, tokenBudget: 32_000,
            members: [{alias: 'review', instructions: 'Check decisions', target: {kind: target!.kind, id: target!.id}}],
        }});
        calls.length = 0;
        expect(await remote.listRooms!(projectId)).toEqual([{id: roomId, title: 'Review room'}]);
        expect(await remote.readRoom!(scope())).toMatchObject({id: roomId, messages: [], artifacts: [], reason: 'ready'});
        expect(calls.map(call => call.method)).toEqual(['listRooms', 'readRoom']);
        expect(calls.every(call => client.remoteQuery(call))).toBe(true);
        expect(fixture.fetch).not.toHaveBeenCalled();
        await vi.waitFor(async () => {
            const page = await fixture.runtime.events.readEvents(baseline, 100);
            expect(page.events.map(event => event.value)).toContainEqual({type: 'room.changed', resourceId: `@room/${projectId}/${roomId}`});
        });
    } finally {await client.close(); await server.close(); await fixture.close();}
}, 15000);

it('freezes public Session Markdown, files and blackboard items before dispatch and rejects stale previews', async () => {
    const fixture = await textRuntime();
    const {runtime, view} = fixture, backend = view.backend;
    try {
        const project = await runtime.projects.personal(), projectId = project.project.id, roomId = randomUUID();
        const scope = () => ({projectId, roomId, operationId: randomUUID()});
        const session = await runtime.projects.sessions.create('Reference Strategy', await runtime.projects.sessionFolder(project));
        const round = {id: 'fixture', sessionId: session, historyParentIds: [], input: [{role: 'user', content: 'Public question'}],
            output: [{role: 'assistant', content: [{type: 'thinking', text: 'Hidden chain'}, {type: 'text', text: 'Public answer'}]},
                {role: 'tool', content: 'Hidden tool'}], status: 'completed'};
        await runtime.sessionRepository.writeDocument(session, 'round-fixture.json', JSON.stringify(round));
        await runtime.sessionRepository.updateManifest(session, {currentHead: 'fixture', branches: {main: 'fixture'}});
        const files = await runtime.projects.openFiles(project.path);
        try {await files.fs.driver.createFile({parentPath: '/', name: 'strategy.md', content: 'Original file'});}
        finally {await files.dispose();}
        const target = (await backend.roomTargets!(projectId)).find(item => item.kind === 'connection')!;
        const created = await backend.changeRoom!({...scope(), kind: 'save', revision: 0, settings: {title: 'Room',
            rules: '', maxTurns: 8, tokenBudget: 32_000, members: [{alias: 'review', instructions: '', target}]}});
        await backend.changeRoom!({...scope(), kind: 'artifact', name: 'Plan', content: 'Current blackboard', revision: created.revision});
        expect(await backend.roomMentions!({...scope(), query: 'session:Reference'})).toContainEqual(expect.objectContaining({kind: 'session', label: 'Reference Strategy'}));
        const text = `@review @{session:${session}} @{file:strategy.md} @{artifact:Plan}`;
        const preview = await backend.previewRoomReferences!({...scope(), text});
        expect(preview.items.map(item => item.markdown)).toEqual([expect.stringContaining('Public answer'), 'Original file', 'Current blackboard']);
        expect(JSON.stringify(preview)).not.toContain('Hidden');
        expect(preview.items[0]).toMatchObject({head: 'fixture', branch: 'main'});
        const allowedScope = {navigation: 'projects', projectId};
        expect(await view.services.commandBus.execute(ResourceCommand.SessionSearch, {scope: allowedScope, query: 'Strategy'}))
            .toContainEqual(expect.objectContaining({kind: 'session', label: 'Reference Strategy'}));
        const excerpt = await view.services.commandBus.execute<string>(ResourceCommand.SessionExcerpt,
            {scope: allowedScope, text: `@{session:${session}}`});
        expect(excerpt).toContain(preview.items[0].markdown);
        expect(excerpt).not.toContain('Hidden');

        expect(fixture.fetch).not.toHaveBeenCalled();
        const latest = await backend.readRoom!(scope());
        await backend.changeRoom!({...scope(), kind: 'artifact', name: 'Plan', content: 'New blackboard', revision: latest.revision});
        await expect(backend.changeRoom!({...scope(), kind: 'send', text, referenceDigest: preview.digest})).rejects.toMatchObject({code: 'ROOM_REFERENCE_CHANGED'});
        expect(fixture.fetch).not.toHaveBeenCalled();
        await expect(backend.previewRoomReferences!({...scope(), text:'@{file:..%2Fsecret}'})).rejects.toMatchObject({code: 'ROOM_REFERENCE_INVALID'});
    } finally {await fixture.close();}
}, 15000);
