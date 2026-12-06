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

it('reads legacy tags, migrates them atomically and keeps paged file keys and tag counts consistent', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    try {
        const fs = await manager.openFileSystem('/'), projectId = 'old', path = '/var/lib/projects/old/tags.seq';
        await fs.driver.createFile({parentPath: '/var/lib/projects/old', name: 'tags.seq', type: 'seqfile', recursive: true});
        const entries = Array.from({length: 6}, (_, index) => ({key: 'file:old:' + index, kind: 'file' as const,
            path: '/folder:Old/@files/' + index, title: 'File ' + index, tags: ['Old'], updatedAt: index}));
        await fs.meta.seq!.setEntry(path, 'items', JSON.stringify(entries));
        const store = new SeqProjectTagStore(fs), legacy = await store.reader(projectId);
        expect((await legacy.files(undefined, 2)).entries.map(row => row.key)).toEqual(['file:old:5', 'file:old:4']);
        expect(await fs.meta.seq!.getEntry(path, 'version')).toBeNull();
        await store.mutate({projectId, op: 'rename', from: 'Old', to: 'New'});
        expect(await fs.meta.seq!.getEntry(path, 'version')).toBe('2');
        expect(await fs.meta.seq!.getEntry(path, 'items')).toBeNull();
        const current = await store.reader(projectId), first = await current.files(undefined, 2);
        const next = await current.files(first.nextCursor, 2);
        expect(first.entries.concat(next.entries)).toHaveLength(4);
        expect(new Set(first.entries.concat(next.entries).map(row => row.key)).size).toBe(4);
        expect(await current.catalog()).toEqual({tags: ['New'], hasFiles: true});
        expect(await current.tags([entries[0]!.key, 'missing'])).toEqual(new Map([[entries[0]!.key, ['New']]]));
        await store.mutate({projectId, op: 'delete', tag: 'New'});
        expect(await current.catalog()).toEqual({tags: [], hasFiles: false});
    } finally {await manager.dispose();}
});
