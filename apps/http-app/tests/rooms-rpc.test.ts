import {folderBrowserPath, projectConversationsPath, ResourceCommand} from '@nestos/app-contracts';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {randomUUID} from '@nestos/common';
import {createNestosAppBusClient, HttpViewClient, overlayAppBusBackend} from '@nestos/app-transport/http';
import {createCertificates} from '@nestos/node-host/http';
import {MemoryBackend} from '@nestos/vfs-core';
import {RuntimeApi} from '../../../apps/node-host/src/http/runtime-api';
import {textRuntime} from '../../../backend/app-core/tests/helpers/text-runtime';
import {authenticatedFetch, secureServers, close} from './tls-fixture';

it('opens a project-isolated Room over AppBus and lists its summary in project directories', async () => {
    const fixture = await textRuntime();
    const directoryRoot = await mkdtemp(join(tmpdir(), 'room-rpc-'));
    const certificates = join(directoryRoot, 'certs');
    const ui = join(directoryRoot, 'ui');
    const api = new RuntimeApi(Promise.resolve(fixture.runtime), undefined, false);
    await Promise.all([createCertificates(certificates, ['127.0.0.1']), mkdir(ui)]);
    const {origin, server} = await secureServers(new MemoryBackend(), directoryRoot, ui, certificates, api);
    const auth = await authenticatedFetch(certificates), calls: string[] = [];
    const bus = createNestosAppBusClient({baseUrl: origin, fetcher: (input, init) => {
        calls.push(new URL(String(input)).pathname);
        return auth.fetcher(input, init);
    }});
    const client = new HttpViewClient('room-fixture', origin + '/api/application', auth.fetcher);
    try {
        const baseline = await fixture.runtime.events.eventBaseline();
        const project = await fixture.runtime.projects.personal(), projectId = project.project.id, roomId = randomUUID();
        const {backend} = await client.start();
        const remote = overlayAppBusBackend(backend, bus);
        const scope = () => ({projectId, roomId, operationId: randomUUID()});
        expect(calls).toEqual([]);
        const targets = await remote.roomTargets!(projectId);
        const target = targets.find(item => item.kind === 'connection');
        expect(target).toBeDefined();
        const created = await remote.changeRoom!({...scope(), kind: 'save', revision: 0, settings: {
            title: 'Review room', rules: 'Stay on scope', maxTurns: 8, tokenBudget: 32_000,
            members: [{alias: 'review', instructions: 'Check decisions', target: {kind: target!.kind, id: target!.id}}],
        }});
        calls.length = 0;
        expect(await remote.listRooms!(projectId)).toMatchObject([{id: roomId, title: 'Review room', updatedAt: created.updatedAt}]);
        expect(await remote.readRoom!(scope())).toMatchObject({id: roomId, messages: [], artifacts: [], reason: 'ready'});
        expect(calls).toEqual(['/api/v1/bus/query/rooms.list', '/api/v1/bus/query/rooms.read']);
        const browser = (await remote.workbenchView({initialNavigation: false})).browser;
        const other = await fixture.runtime.projects.create('Other room project');
        const directory = projectConversationsPath(project.path);
        for (const path of [folderBrowserPath(project.path), directory]) {
            expect((await browser.readDirectory!(path)).rooms?.items).toMatchObject([{id: roomId, title: 'Review room', updatedAt: created.updatedAt}]);
        }
        expect((await browser.readDirectory!(projectConversationsPath(other.path))).rooms?.items).toEqual([]);
        expect((await browser.readDirectory!(projectConversationsPath(project.path, {recent: true}))).rooms).toBeUndefined();
        await expect(remote.readRoom!({...scope(), projectId: other.project.id})).rejects.toMatchObject({code: 'ROOM_NOT_FOUND'});
        await expect(remote.changeRoom!({...scope(), kind: 'send', text: '@missing Check this'}))
            .rejects.toMatchObject({code: 'ROOM_MENTION_UNKNOWN', outcome: 'failed'});
        const updated = await remote.changeRoom!({...scope(), kind: 'save', revision: created.revision, settings: {...created.settings, title: 'Updated review'}});
        expect((await browser.readDirectory!(directory)).rooms?.items).toMatchObject([{id: roomId, title: 'Updated review', updatedAt: updated.updatedAt}]);
        const recoveryStart = performance.now(), recoveryCalls = calls.length;
        const list = await remote.roomRecovery!({kind: 'projects', operationId: randomUUID()});
        expect(list).toMatchObject({kind: 'projects', projects: expect.arrayContaining([expect.objectContaining({id: projectId})])});
        expect(await remote.roomRecovery!({kind: 'rooms', projectId, operationId: randomUUID()}))
            .toMatchObject({kind: 'rooms', rooms: [{id: roomId, title: 'Updated review'}]});
        const snapshot = await remote.roomRecovery!({...scope(), kind: 'settings', versionId: `revision-${created.revision}`});
        if (snapshot.kind !== 'settings') throw new Error('Unexpected recovery view');
        expect(snapshot.comparison).toMatchObject({current: {title: 'Updated review'}, previous: {title: 'Review room'}, unavailableMembers: []});
        expect(calls.slice(recoveryCalls)).toEqual(Array(3).fill('/api/v1/bus/query/rooms.recovery'));
        expect(performance.now() - recoveryStart).toBeLessThan(5_000);
        const backup = {...scope(), kind: 'backup' as const, revision: snapshot.revision, name: 'Baseline'};
        const saved = await remote.changeRoomRecovery!(backup);
        expect(await remote.changeRoomRecovery!(backup)).toEqual(saved);
        await expect(remote.changeRoomRecovery!({...scope(), kind: 'restore', revision: snapshot.revision,
            versionId: `revision-${created.revision}`})).rejects.toMatchObject({code: 'ROOM_CONFLICT'});
        const withArtifact = await remote.changeRoom!({...scope(), kind: 'artifact', revision: saved.revision, name: 'Notes', content: 'Keep this'});
        await remote.changeRoomRecovery!({...scope(), kind: 'restore', revision: withArtifact.revision, versionId: `revision-${created.revision}`});
        expect(await remote.readRoom!(scope())).toMatchObject({settings: created.settings, artifacts: [{name: 'Notes', content: 'Keep this'}]});
        expect(await remote.roomRecovery!({...scope(), kind: 'settings', versionId: backup.operationId}))
            .toMatchObject({comparison: {previous: {title: 'Updated review'}}, versions: expect.arrayContaining([{id: backup.operationId, name: 'Baseline', createdAt: expect.any(Number)}])});
        expect(fixture.fetch).not.toHaveBeenCalled();
        await vi.waitFor(async () => {
            const page = await fixture.runtime.events.readEvents(baseline, 100);
            expect(page.events.map(event => event.value)).toContainEqual({type: 'room.changed', resourceId: `@room/${projectId}/${roomId}`});
        });
    } finally {
        await Promise.allSettled([client.close(), bus.close()]);
        auth.close(); await close(server); await api.close(); await fixture.close();
        await rm(directoryRoot, {recursive: true, force: true});
    }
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
