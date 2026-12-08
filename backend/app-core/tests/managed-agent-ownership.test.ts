import {expect, it} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {KanbanAutomationJournal} from '@nestos/kanban/integration';
import {assertManagedAgentSession, initializeManagedAgentDirectory} from '../src/kanban/managed-agent-ownership';
import {kanbanJournalOptions} from '../src/kanban/host-policy';

it('backfills verified receipts once and keeps aliases and other accounts out of the catalog scope', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    try {
        const [system, agents] = await Promise.all([manager.openFileSystem('/'), manager.openFileSystem('/agents')]);
        const journal = new KanbanAutomationJournal(system, kanbanJournalOptions);
        await journal.open();
        const target = {kind: 'agent', id: 'work-dispatch', version: 'published', digest: '1'.repeat(64)};
        const receipt = {definition: {id: target.id, name: 'Scoped worker'}, digest: '2'.repeat(64), target};
        await journal.update('managed-agent:work-dispatch', () => receipt);
        await journal.update('managed-agent:work-continuation', () => receipt);
        const directory = await initializeManagedAgentDirectory(agents, system, 'admin');
        expect(directory.migrated()).toBe(true);
        expect(directory.includes(target.id)).toBe(false);
        expect(directory.includes('work-continuation')).toBe(true);
        expect(directory.includes('work-manually-created')).toBe(true);
        const restored = await initializeManagedAgentDirectory(agents, system, 'admin');
        expect(await restored.owner(target.id)).toEqual({accountId: 'admin', sessionId: 'dispatch', name: 'Scoped worker'});
        await expect(assertManagedAgentSession(restored, system, target.id, {id: 'child', parentSessionId: 'continuation'},
            async caller => caller === 'continuation')).resolves.toBeUndefined();
        const hook = 'dispatch-postload-succeeded';
        await journal.update('development-lifecycle:' + hook, () => ({id: hook, request: {input: {request: {expectedSessionId: hook, expectedTarget: target}}}}));
        await expect(assertManagedAgentSession(restored, system, target.id, {id: 'hook-child', parentSessionId: hook},
            async caller => caller === hook)).resolves.toBeUndefined();
        await expect(assertManagedAgentSession(restored, system, target.id, {id: 'unrelated', parentSessionId: 'dispatch'}, async () => false))
            .rejects.toMatchObject({code: 'MANAGED_AGENT_SCOPE_DENIED'});
        const other = await initializeManagedAgentDirectory(agents, system, 'other', true);
        expect(other.includes(target.id)).toBe(false);
        await expect(assertManagedAgentSession(other, system, target.id, {id: 'dispatch'}, async () => true)).rejects.toMatchObject({code: 'MANAGED_AGENT_SCOPE_DENIED'});
    } finally {await manager.dispose();}
});
