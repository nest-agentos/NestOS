import {describe, expect, it, vi} from 'vitest';
import {computeSnapshotDiff} from '../src/dream/change-source';
import {gitLogArguments, readDreamGitHistory} from '../src/dream/git-history';
import {DreamConfigStore} from '../src/dream/config-store';
import {DreamEvidenceStore} from '../src/dream/evidence-store';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {MemoryCommitStore} from '@nestos/dream/vfs';
import type {ProjectRemoteMountService, RemoteFileSourceProvider} from '../src/projects/remote-mounts';

describe('Dream source diff, git incremental history, and forget lifecycle', () => {
    it('computes snapshot diffs omitting unchanged files', () => {
        const prev = JSON.stringify([
            {path: '/a.md', hash: 'h1', text: 'unchanged'},
            {path: '/b.md', hash: 'h2', text: 'old'},
            {path: '/c.md', hash: 'h3', text: 'to-delete'},
        ]);
        const curr = JSON.stringify([
            {path: '/a.md', hash: 'h1', text: 'unchanged'},
            {path: '/b.md', hash: 'h2-new', text: 'new'},
            {path: '/d.md', hash: 'h4', text: 'added'},
        ]);
        const diff = computeSnapshotDiff(prev, curr);
        expect(diff.changed).toBe(true);
        expect(diff.changedFiles).toBe(2);
        expect(diff.removedFiles).toBe(1);
        expect(JSON.parse(diff.diffText)).toEqual([
            {path: '/b.md', status: 'modified', text: 'new'},
            {path: '/d.md', status: 'added', text: 'added'},
            {path: '/c.md', status: 'removed'},
        ]);
    });

    it('reads git commit body and falls back to baseline when sinceCommit is unreachable after rebase', async () => {
        const source = {id: 'commits', projectId: 'remote', connectionId: 'conn', directory: '/', exclude: [], maxEntries: 5, since: 1760000000000};
        const oldCommit = '1'.repeat(40), headCommit = '2'.repeat(40);
        expect(gitLogArguments(source, {sinceCommit: oldCommit, includeBody: true}))
            .toEqual(expect.arrayContaining(['--format=%H%x00%ct%x00%s%x00%b', '--since=@1760000000', `${oldCommit}..HEAD`]));
        const exec = vi.fn()
            .mockResolvedValueOnce({code: 128, stdout: '', stderr: 'bad revision'})
            .mockResolvedValueOnce({code: 0, stdout: [headCommit, '1760000100', 'Fix auth', 'Detailed reason', ''].join('\0'), stderr: ''});
        const release = vi.fn(async () => {}), close = vi.fn(async () => {});
        const project = {id: 'sp', revision: 1, alias: 'repo', path: 'p', access: 'rw', mounts: []};
        const caps = {serverId: 'n', processEpoch: 'e', pathModel: 'virtual-root', process: {exec: true},
            executionModel: 'sandbox', workspaceConsistency: 'isolated', readOnlyEnforcement: 'kernel-enforced'};
        const remote = {list: () => [{at: '/', connectionId: 'conn', serverProjectId: 'sp', serverProjectRevision: 1, serverId: 'n'}],
            resolveConnection: async () => ({}), executionCapabilities: async () => caps} as unknown as ProjectRemoteMountService;
        const provider = {projects: () => ({read: async () => project, close}), projectProcess: async () => ({nativeShell: {exec}, release})} as unknown as RemoteFileSourceProvider;
        const snap = await readDreamGitHistory(remote, provider, source, {sinceCommit: oldCommit, includeBody: true});
        expect(JSON.parse(snap.text)).toEqual([{commit: headCommit, time: 1760000100, subject: 'Fix auth', body: 'Detailed reason'}]);
        expect(exec).toHaveBeenCalledTimes(2);
    });

    it('persists tombstones and retires single-source topics on forget while keeping unrelated topics', async () => {
        const {manager} = await createVFS({rootBackend: new MemoryBackend()});
        try {
            const fs = await manager.openFileSystem('/');
            const configs = new DreamConfigStore(fs);
            const evidence = new DreamEvidenceStore(fs);
            const saved = await configs.save('proj', 'dream1', 'op-init', null, {
                name: 'Dream', enabled: true, files: [],
                tombstones: [{id: 'srcA', kind: 'files', projectId: 'proj', connectionId: 'dream-local', label: '/a.md', state: 'forgotten', removedAt: 100}],
            }, {owner: async () => {}, source: async () => {}});
            expect(saved.config.tombstones?.[0].state).toBe('forgotten');

            const path = evidence.consolidationPath('proj', 'dream1');
            await fs.driver.createFile({parentPath: path.slice(0, path.lastIndexOf('/')), name: 'evidence.seq', type: 'seqfile', recursive: true});
            const commitStore = new MemoryCommitStore(op => fs.meta.seq!.transaction!(op), path);
            await commitStore.stage({
                version: 'v1', parentVersion: null, requiredScopes: ['srcA', 'srcB'],
                topics: [
                    {id: 'onlyA', content: 'A fact', sources: ['srcA']},
                    {id: 'mixed', content: 'AB fact', sources: ['srcA', 'srcB']},
                    {id: 'onlyB', content: 'B fact', sources: ['srcB']},
                ],
            });
            await commitStore.commit('c1', 'v1', null, async () => {});

            const retired = await evidence.retireSourceMemory('proj', 'dream1', 'op-forget', 'srcA', saved.revision, async () => {});
            expect(retired).toEqual({retiredCount: 1, rewriteCount: 1});
            const active = await evidence.activeMemoryTopics('proj', 'dream1', async () => true);
            expect(active?.topics.map(t => ({id: t.id, sources: t.sources}))).toEqual([
                {id: 'mixed', sources: ['srcB']},
                {id: 'onlyB', sources: ['srcB']},
            ]);
        } finally {await manager.dispose();}
    });
});
