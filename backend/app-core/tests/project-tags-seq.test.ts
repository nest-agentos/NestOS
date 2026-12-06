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
