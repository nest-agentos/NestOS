import {afterEach, expect, it, vi} from 'vitest';
import {load} from 'js-yaml';
import {MemoryBackend, createVFS} from '@nestos/vfs-core';
import type {SessionArchiveFiles} from '@nestos/app-contracts/services';
import {archiveExpiry, changeRoomArchive} from '../src/rooms/archive';
import {RoomStore, type RoomRecord} from '../src/rooms/store';
import {summarizeNativeArchive} from '../src/session/native-archive-yaml';

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {await Promise.all(disposals.splice(0).map(dispose => dispose()));});
const at = Date.UTC(2026, 10, 30, 13, 45);
const scope = {projectId: 'work', roomId: 'room-id', operationId: 'archive-1'};

async function fixture() {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    disposals.push(() => manager.dispose());
    const store = new RoomStore(await manager.openFileSystem('/'));
    const room: RoomRecord = {id: scope.roomId, revision: 0, createdAt: at, reason: 'ready',
        settings: {title: 'Planning', rules: 'Internal rules', members: [], maxTurns: 8, tokenBudget: 4000},
        activeBranchId: 'main', receipts: [], messages: [{id: 'u', speaker: 'user', text: 'Visible message', createdAt: at}],
        artifacts: [{name: 'Draft', author: 'user', content: 'Excluded attachment contents'}], usedTokens: 0, turns: 1};
    await store.update(scope, () => room, true);
    const files = {write: vi.fn<SessionArchiveFiles['write']>(async () => ({filename: 'room.yaml', digest: 'verified'})),
        verify: vi.fn<SessionArchiveFiles['verify']>(async () => true)};
    return {store, files};
}

it('clamps calendar months to the last day in UTC', () => {
    expect(new Date(archiveExpiry(at)).toISOString()).toBe('2027-02-28T13:45:00.000Z');
});

it('writes an account room summary, cancels expiry on activity and overwrites the same identity on rearchive', async () => {
    const {store, files} = await fixture();
    const archived = await changeRoomArchive(store, scope, files, true, () => at);
    expect(archived.archive).toMatchObject({at, expiresAt: archiveExpiry(at)});
    const [id, yaml] = files.write.mock.calls[0];
    expect(load(yaml)).toMatchObject({kind: 'room', id: scope.roomId, title: 'Planning',
        branches: [{id: 'main', messages: [{text: 'Visible message'}]}]});
    expect(yaml).not.toContain('Excluded attachment contents');
    expect(yaml).not.toContain('Internal rules');
    await store.update(scope, room => ({...room!, messages: [...room!.messages, {id: 'v', speaker: 'alpha', text: 'New reply'}]}));
    expect((await store.read(scope)).archive).toBeUndefined();
    const release = vi.fn(async () => {});
    await expect(store.purgeArchived(scope, archiveExpiry(at), () => files.verify(id, 'verified'), release)).resolves.toBe(false);
    expect(release).not.toHaveBeenCalled();
    await changeRoomArchive(store, {...scope, operationId: 'archive-2'}, files, true, () => at + 1);
    expect(files.write.mock.calls[1][0]).toEqual(id);
    expect(files.write.mock.calls[1][1]).toContain('New reply');
});

it('keeps the original until due and the YAML is verified, then removes it with the room execution', async () => {
    const {store, files} = await fixture();
    await changeRoomArchive(store, scope, files, true, () => at);
    const release = vi.fn(async () => {});
    const verify = () => files.verify(['room', scope.projectId, scope.roomId], 'verified');
    await expect(store.purgeArchived(scope, archiveExpiry(at) - 1, verify, release)).resolves.toBe(false);
    files.verify.mockResolvedValueOnce(false);
    await expect(store.purgeArchived(scope, archiveExpiry(at), verify, release)).resolves.toBe(false);
    expect(release).not.toHaveBeenCalled();
    await expect(store.purgeArchived(scope, archiveExpiry(at), verify, release)).resolves.toBe(true);
    expect(release).toHaveBeenCalledOnce();
    await expect(store.read(scope)).rejects.toMatchObject({code: 'ROOM_NOT_FOUND'});
    await expect(store.list(scope.projectId)).resolves.toEqual([]);
});

it('writes only native conversation text and model information into YAML', () => {
    const yaml = summarizeNativeArchive({source: {serverId: 'node', projectId: 'work', profileId: 'claude', sessionId: 's'},
        session: {id: 's', title: 'Native', cwd: '/private', updatedAt: at, status: 'idle', resumable: true,
            executedModel: {modelId: 'model', reasoningEffort: 'high'}}, turns: [{id: 't', items: [
            {type: 'userMessage', content: [{type: 'text', text: 'Question'}]},
            {type: 'reasoning', text: 'Hidden thinking'},
            {type: 'commandExecution', text: 'Tool contents'},
            {type: 'agentMessage', text: 'Answer'},
        ]}]}, at);
    expect(load(yaml)).toMatchObject({id: 's', title: 'Native', harness: 'claude', modelId: 'model', modelLevel: 'high',
        messages: [{role: 'user', text: 'Question'}, {role: 'assistant', text: 'Answer'}]});
    expect(yaml).not.toMatch(/Hidden thinking|Tool contents|\/private/);
});
