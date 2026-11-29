import {expect, it} from 'vitest';
import {RpcPeer, installViewProjections} from '@nestos/app-transport/application';
import {textRuntime} from '../../../backend/app-core/tests/helpers/text-runtime';
import type {ApplicationBackend} from '@nestos/app-contracts/services';

it('creates folders, paginates file summaries, and loads only the chosen game save', async () => {
    const fixture = await textRuntime();
    let server!: RpcPeer;
    const client = new RpcPeer('client', call => server.handle(call), console.error, installViewProjections);
    server = new RpcPeer('server', async call => {client.applyUpdates(await server.refresh()); return client.handle(call);}, console.error);
    try {
        const boot = await server.bootstrap(fixture.view.backend);
        client.applyUpdates(boot.updates);
        const remote = client.decode(boot.value!) as ApplicationBackend;
        const root = {gameId: 'xiangqi', folder: [], operationId: 'archive-rpc'};
        const list = remote.listGameSaves!, write = remote.writeGameSave!, read = remote.readGameSave!;
        expect(await list({...root, page: 1})).toEqual({entries: [], page: 1, pages: 1});
        await write({...root, kind: 'directory', name: '练习'});
        expect((await list({...root, page: 1})).entries).toEqual([expect.objectContaining({name: '练习', kind: 'directory'})]);
        const folder = {...root, folder: ['练习']};
        await write({...folder, kind: 'directory', name: '子目录'});
        for (let i = 0; i < 13; i++) {
            await write({...folder, kind: 'file', name: '棋局-' + String(i).padStart(2, '0'), value: {moveCount: i}});
        }
        const first = await list({...folder, page: 1}), last = await list({...folder, page: 2});
        expect(first).toMatchObject({page: 1, pages: 2});
        expect(first.entries[0]).toMatchObject({name: '子目录', kind: 'directory'});
        expect(first.entries).toHaveLength(12);
        expect(last.entries.map(item => item.name)).toEqual(['棋局-11.json', '棋局-12.json']);
        expect(first.entries.every(item => !('value' in item))).toBe(true);
        expect(await read({...folder, name: '棋局-12.json'})).toEqual({moveCount: 12});
        await expect(write({...folder, kind: 'file', name: '棋局-12.json', value: {changed: true}})).rejects.toMatchObject({code: 'EEXIST'});
        await expect(read({...root, folder: ['..'], name: 'game.json'})).rejects.toMatchObject({code: 'EINVAL'});
        await expect(write({...root, kind: 'directory', name: 'escape/path'})).rejects.toMatchObject({code: 'EINVAL'});
    } finally {
        await client.close();
        await server.close();
        await fixture.close();
    }
}, 25000);
