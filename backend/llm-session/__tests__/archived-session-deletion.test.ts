import {expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {ArchivedSessionDeletion, archivedSessionDeletionKey} from '../src/session/archived-session-deletion';

it('recovers a durable deletion by receipt without dispatching again', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    const path = '/sessions/deletions.seq';
    const target = {projectId: 'project', profileId: 'profile', sessionId: 'session', binding: 'first'};
    const remove = vi.fn(async (_request: string, _epoch: string): Promise<string[]> => {
        throw new Error('Disconnected after dispatch');
    });
    const publish = vi.fn(async () => {});
    const receipt = vi.fn(async (_request: string, _epoch: string) => ({outcome: 'committed' as const, result: {deletedSessionIds: ['session']}}));
    let binding = target.binding;
    const ports = {
        binding: () => binding, admit: vi.fn(async (item: typeof target) => item), publish,
        open: async () => ({prepare: async () => 'epoch', delete: remove, receipt, close: async () => {}}),
    };
    const worker = new ArchivedSessionDeletion(fs, path, ports);
    const reopened = new ArchivedSessionDeletion(fs, path, ports);
    try {
        const accepted = await worker.request([target], 'operation');
        expect(accepted.state).toBe('accepted');
        const key = archivedSessionDeletionKey(target.profileId, target.sessionId);
        expect(await worker.pending('project')).toEqual(new Set([key]));
        binding = 'other';
        expect(await worker.pending('project')).toEqual(new Set());
        binding = target.binding;
        await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
        await worker.close();
        expect(publish).not.toHaveBeenCalled();

        expect(await reopened.request([target], 'operation')).toEqual(accepted);
        await expect(reopened.request([{...target, sessionId: 'other'}], 'operation')).rejects.toMatchObject({code: 'ECONFLICT'});
        await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
        expect(ports.admit).toHaveBeenCalledOnce();
        expect(receipt).toHaveBeenCalledWith(...remove.mock.calls[0]!);
        expect(remove).toHaveBeenCalledOnce();
        await vi.waitFor(async () => expect(await reopened.pending('project')).toEqual(new Set()));
    } finally {
        await worker.close();
        await reopened.close();
        await manager.dispose();
    }
});
