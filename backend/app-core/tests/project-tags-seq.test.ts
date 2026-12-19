import {describe, expect, it} from 'vitest';
import {MemoryBackend, createVFS} from '@nestos/vfs-core';
import {SeqProjectTagStore} from '../src/projects/tags/store';

describe('SeqProjectTagStore', () => {
    it('stores sparse per-project tags in tags.seq and supports set, batch, rename, delete, and cross-project reads', async () => {
        const {manager} = await createVFS({rootBackend: new MemoryBackend()});
        const fs = await manager.openFileSystem('/');
        const store = new SeqProjectTagStore(fs);

        // Reading a project without tags.seq does not create a file
        expect(await store.read('p1')).toEqual({projectId: 'p1', entries: []});
        expect(await fs.driver.exists('/var/lib/projects/p1/tags.seq')).toBe(false);

        await store.mutate({
            projectId: 'p1',
            op: 'set',
            entry: {
                key: 'file:p1:docs/release.md',
                kind: 'file',
                path: '/f:p1/@files/workspace/docs/release.md',
                title: 'release.md',
                relativePath: 'docs/release.md',
                tags: ['Launch', 'Docs'],
            },
        });
        await store.mutate({
            projectId: 'p2',
            op: 'batch',
            entries: [
                {key: 'session:s1', kind: 'session', path: '/f:p2/s1', title: 'Deploy Chat'},
                {key: 'swarm:p2:11111111-1111-4111-8111-111111111111', kind: 'swarm', path: '@room/p2/11111111-1111-4111-8111-111111111111', title: 'Deploy Swarm'},
            ],
            add: ['Launch'],
        });

        const snapshots = await store.readMany(['p1', 'p2']);
        expect(snapshots[0]?.entries).toHaveLength(1);
        expect(snapshots[1]?.entries).toHaveLength(2);
        expect(await fs.driver.exists('/var/lib/projects/p1/tags.seq')).toBe(true);
        expect(await fs.driver.exists('/var/lib/projects/p2/tags.seq')).toBe(true);

        await store.mutate({projectId: 'p1', op: 'rename', from: 'Launch', to: 'v2'});
        expect((await store.read('p1')).entries[0]?.tags).toEqual(['v2', 'Docs']);

        await store.mutate({projectId: 'p1', op: 'delete', tag: 'v2'});
        await store.mutate({projectId: 'p1', op: 'delete', tag: 'Docs'});
        // Entry with no remaining tags is pruned automatically
        expect((await store.read('p1')).entries).toEqual([]);
    });
});

it('writes schema v3 inverted by-tag index, supports OR byTags lookup, paged file keys, and consistent counts', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    try {
        const fs = await manager.openFileSystem('/'), projectId = 'v3proj', path = '/var/lib/projects/v3proj/tags.seq';
        const store = new SeqProjectTagStore(fs);
        for (let index = 0; index < 6; index++) {
            await store.mutate({
                projectId,
                op: 'set',
                entry: {
                    key: 'file:v3:' + index,
                    kind: 'file',
                    path: '/folder:V3/@files/' + index,
                    title: 'File ' + index,
                    tags: index % 2 === 0 ? ['Alpha'] : ['Beta'],
                },
            });
        }
        expect(await fs.meta.seq!.getEntry(path, 'version')).toBe('3');
        const current = await store.reader(projectId);
        expect((await current.byTags(['alpha'])).map(row => row.key)).toEqual(['file:v3:0', 'file:v3:2', 'file:v3:4']);
        expect((await current.byTags(['alpha', 'beta'])).map(row => row.key).sort()).toEqual([
            'file:v3:0', 'file:v3:1', 'file:v3:2', 'file:v3:3', 'file:v3:4', 'file:v3:5',
        ]);
        await store.mutate({projectId, op: 'rename', from: 'Alpha', to: 'Gamma'});
        expect(await current.byTags(['alpha'])).toEqual([]);
        expect((await current.byTags(['gamma'])).map(row => row.key)).toEqual(['file:v3:0', 'file:v3:2', 'file:v3:4']);
        expect(await current.catalog()).toEqual({tags: ['Beta', 'Gamma'], hasFiles: true});
        const first = await current.files(undefined, 2);
        const next = await current.files(first.nextCursor, 2);
        expect(first.entries.concat(next.entries)).toHaveLength(4);
        expect(new Set(first.entries.concat(next.entries).map(row => row.key)).size).toBe(4);
        await store.mutate({projectId, op: 'delete', tag: 'Gamma'});
        await store.mutate({projectId, op: 'delete', tag: 'Beta'});
        expect(await current.catalog()).toEqual({tags: [], hasFiles: false});
        expect(await current.byTags(['gamma', 'beta'])).toEqual([]);
    } finally {await manager.dispose();}
});

it('migrates tag navigation and keeps new readers in sync with mutations', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    try {
        const fs = await manager.openFileSystem('/');
        const store = new SeqProjectTagStore(fs), path = '/var/lib/projects/p1/tags.seq';
        await store.mutate({projectId:'p1',op:'set',entry:{kind:'session',key:'session:s',title:'S',path:'/s',tags:['First']}});
        await fs.meta.seq!.deleteEntry(path,'navigation/1');
        await store.migrateNavigation(['p1','empty']);
        const readers = await store.navigationReaders(['p1','empty']);
        expect(await readers.get('empty')!.catalog()).toEqual({tags:[],hasFiles:false});
        expect(await readers.get('p1')!.tags(['session:s'])).toEqual(new Map([['session:s',['First']]]));
        await store.mutate({projectId:'p1',op:'rename',from:'First',to:'Next'});
        const current = (await store.navigationReaders(['p1'])).get('p1')!;
        expect(await current.catalog()).toEqual({tags:['Next'],hasFiles:false});
        expect(await current.tags(['session:s'])).toEqual(new Map([['session:s',['Next']]]));
    } finally {await manager.dispose();}
});
