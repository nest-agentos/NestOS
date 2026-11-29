import {describe, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import type {KanbanItem, KanbanProjectRecord, KanbanService} from '@nestos/kanban/contracts';
import {kanbanBoardSourcePort} from '../src/dream/kanban-board-source';
import {readChangeSnapshot} from '../src/dream/change-source';
import {computePeriodWindow, dueSummaryPeriods, executeDreamPeriodSummary} from '../src/dream/period-summary';
import {DreamEvidenceStore} from '../src/dream/evidence-store';
import type {ProjectRemoteMountService} from '../src/projects/remote-mounts';

describe('Dream Kanban board activity source & weekly/monthly period summaries', () => {
    it('reads decisions, coordination tasks, execution tasks, work logs and comments incrementally without duplicates', async () => {
        const now = Date.UTC(2026, 10, 29, 10, 0, 0);
        const decision: KanbanProjectRecord = {
            id: 'dec-1', kind: 'decision', title: 'Use two-stage Dream Harness', status: 'confirmed',
            content: 'Observe with fast model, consolidate with deep model.', rationale: 'Lower daily cost while keeping high synthesis quality.',
            itemIds: ['task-coord'], sources: [], author: {kind: 'human', id: 'admin'}, origin: 'manual',
            revision: 1, createdAt: now - 3600_000, updatedAt: now - 1800_000,
        };
        const logRecord: KanbanProjectRecord = {
            id: 'log-1', kind: 'log', title: 'Progress note', status: 'confirmed',
            content: 'Completed chronological git catch-up cursor.', itemIds: ['task-exec'],
            sources: [], author: {kind: 'human', id: 'admin'}, origin: 'manual',
            revision: 1, createdAt: now - 1500_000, updatedAt: now - 1500_000,
        };
        const coordTask: KanbanItem = {
            id: 'task-coord', title: 'Coordinate Dream v2 rollout', taskType: 'coordination',
            responsibility: 'Split backend and UI work', acceptance: 'All tests pass',
            status: 'open', revision: 2, createdAt: now - 3000_000, readyAt: now - 3000_000, updatedAt: now - 1200_000,
            workUnits: 0, participants: [],
        };
        const execTask: KanbanItem = {
            id: 'task-exec', title: 'Fix Cells host-mapped git scan', taskType: 'execution',
            responsibility: 'Support trusted-cooperative-host nodes', acceptance: '31 repos listed',
            status: 'completed', revision: 3, createdAt: now - 2500_000, readyAt: now - 2500_000, updatedAt: now - 900_000,
            workUnits: 1, participants: [], closureReason: 'Verified on cx1',
        };
        const service: Pick<KanbanService, 'query' | 'records' | 'record' | 'item' | 'events'> = {
            records: vi.fn(async () => ({items: [decision, logRecord] as unknown as never[], scanned: 2})),
            record: vi.fn(async (_b, id) => id === 'dec-1' ? decision : logRecord),
            query: vi.fn(async () => ({items: [coordTask, execTask], total: 2})),
            item: vi.fn(async (_b, id) => ({item: id === 'task-coord' ? coordTask : execTask})),
            events: vi.fn(async () => [{
                sequence: 1, boardId: 'board-1', itemId: 'task-exec', operationId: 'op-msg', at: now - 600_000,
                kind: 'message', actor: {kind: 'human', id: 'admin'}, recipients: [],
                data: {message: 'Comment: remember to prune node_modules during repo discovery.'},
            }]),
        };
        const port = kanbanBoardSourcePort(
            {id: 'kb-1', projectId: 'cx1', connectionId: 'conn-1', boardId: 'board-1', boardTitle: 'CX1 Board', since: now - 7200_000},
            service,
            async () => ({principalId: 'admin', revision: '1', projectRevision: '1', serverId: 's1', serverProjectId: 'cx1'}),
        );
        const first = await port.read({id: 'kb-1', projectId: 'cx1', connectionId: 'conn-1', cursor: null}, 1);
        expect(first.items).toHaveLength(1);
        const payload = JSON.parse(first.items[0]);
        expect(payload.decisions).toHaveLength(1);
        expect(payload.coordinationTasks).toHaveLength(1);
        expect(payload.executionTasks).toHaveLength(1);
        expect(payload.comments).toHaveLength(2);
        expect(payload.comments.map((c: {kind: string}) => c.kind).sort()).toEqual(['log', 'message']);

        // Second read with persisted watermark skips already-scanned entries.
        const second = await port.read({id: 'kb-1', projectId: 'cx1', connectionId: 'conn-1', cursor: first.cursor}, 1);
        expect(second.items).toEqual([]);
        expect(second.scanned).toBe(0);
    });

    it('triggers weekly on configured weekday and monthly on last day of month (including Feb 28)', () => {
        const cfg = {weekly: {enabled: true, weekday: 0}, monthly: {enabled: true, monthDay: 31}};
        // 2026-11-29 is Sunday (weekday 0), not last day of Nov (30)
        expect(dueSummaryPeriods(cfg, new Date('2026-11-29T23:30:00Z'), 'UTC')).toEqual(['weekly']);
        // 2026-11-30 is Monday, last day of Nov -> monthly aligns 31 -> 30
        expect(dueSummaryPeriods(cfg, new Date('2026-11-30T23:30:00Z'), 'UTC')).toEqual(['monthly']);
        // 2026-02-28 is Saturday, last day of Feb -> monthly aligns 31 -> 28
        expect(dueSummaryPeriods(cfg, new Date('2026-02-28T23:30:00Z'), 'UTC')).toEqual(['monthly']);
        const win = computePeriodWindow('monthly', new Date('2026-11-30T23:30:00Z'), 'UTC');
        expect(win.periodKey).toBe('2026-11');
    });

    it('runs consolidate Harness for weekly summary and persists record in DreamEvidenceStore', async () => {
        const {manager} = await createVFS({rootBackend: new MemoryBackend()});
        try {
            const fs = await manager.openFileSystem('/');
            const evidence = new DreamEvidenceStore(fs);
            const rename = vi.fn(async () => ({session: {id: 'hs-w1'}}));
            const client = {
                create: vi.fn(async () => ({session: {id: 'hs-w1'}})),
                rename,
                turn: vi.fn(async () => ({turnId: 't-1'})),
                inspect: vi.fn(async () => ({session: {id: 'hs-w1', status: 'idle', activeTurnId: null}})),
                read: vi.fn(async () => ({
                    session: {id: 'hs-w1', status: 'idle', activeTurnId: null},
                    turns: [{id: 't-1', items: [{id: 'm1', type: 'agentMessage', text: JSON.stringify({
                        summary: 'Weekly progress: completed two-stage harness and Kanban source.',
                        highlights: ['Two-stage Harness active', 'Kanban comments indexed'],
                        openQuestions: ['Should monthly cleanup auto-retire stale topics?'],
                        cleanupRecommendations: ['Merge duplicate git-scan notes'],
                    })}]}],
                })),
                usage: vi.fn(async () => ({totals: {inputTokens: 800, outputTokens: 200}})),
                close: vi.fn(async () => {}),
            };
            const remote = {
                list: () => [{at: '/', serverProjectId: 'ws-cx1', connectionId: 'c1'}],
                projectHarness: vi.fn(async () => client),
            } as unknown as ProjectRemoteMountService;

            const record = await executeDreamPeriodSummary({
                owner: 'cx1', dream: 'main', operationId: 'op-weekly-1', period: 'weekly', trigger: 'auto',
                config: {revision: 1, config: {name: 'CX1 Dream', enabled: true, files: [], harness: {consolidate: {profileId: 'agy', modelId: 'neon'}}}},
                evidence, remote, now: new Date(2026, 10, 29, 23, 30, 0),
            });
            expect(record.period).toBe('weekly');
            expect(record.highlights).toHaveLength(2);
            expect(record.cleanupRecommendations).toEqual(['Merge duplicate git-scan notes']);
            expect(rename).toHaveBeenCalledWith('agy', 'hs-w1', 'dream-cx1-auto weekly-20261129-233000');

            const listed = await evidence.listPeriodSummaries('cx1', 'main');
            expect(listed).toHaveLength(1);
            expect(listed[0].summary).toContain('two-stage harness');

            // Verify history deletion hides deleted entry, is idempotent, and keeps other runs intact.
            const hash = 'a'.repeat(64);
            await evidence.prepare('cx1', 'main', 'run-keep', hash);
            await evidence.prepare('cx1', 'main', 'run-drop', hash);
            await evidence.fail('cx1', 'main', 'run-drop', 'DREAM_EXECUTION_FAILED');
            expect((await evidence.history('cx1', 'main')).items.map(i => i.operationId)).toEqual(['run-drop', 'run-keep']);
            expect(await evidence.deleteHistory('cx1', 'main', 'run-drop')).toEqual({deleted: true});
            expect(await evidence.deleteHistory('cx1', 'main', 'run-drop')).toEqual({deleted: false});
            expect((await evidence.history('cx1', 'main')).items.map(i => i.operationId)).toEqual(['run-keep']);

            // Verify batch history deletion removes multiple runs atomically.
            await evidence.prepare('cx1', 'main', 'run-b1', hash);
            await evidence.prepare('cx1', 'main', 'run-b2', hash);
            expect(await evidence.deleteHistoryBatch('cx1', 'main', ['run-b1', 'run-b2'])).toEqual({deleted: 2});
            expect((await evidence.history('cx1', 'main')).items.map(i => i.operationId)).toEqual(['run-keep']);
        } finally {await manager.dispose();}
    });

    it('aggregates all Kanban boards (including recurring run boards) when boardId is "*" and reads individual files via readChangeSnapshot', async () => {
        const now = Date.UTC(2026, 10, 29, 10, 0, 0);
        const recTask: KanbanItem = {
            id: 'rec-task-1', title: 'Weekly health check', taskType: 'execution',
            responsibility: 'Verify metrics', acceptance: 'Green',
            status: 'completed', revision: 1, createdAt: now - 1000, readyAt: now - 1000, updatedAt: now - 500,
            workUnits: 1, participants: [],
        };
        const service = {
            catalog: vi.fn(async () => [
                {id: 'board-a', title: 'Main', scope: {kind: 'project' as const, projectId: 'cx1'}},
                {id: 'board-rec', title: 'Recurring Run', scope: {kind: 'collection' as const, namespace: 'recurring-run', id: 'r1'}},
            ] as unknown as never[]),
            records: vi.fn(async () => ({items: [], scanned: 0})),
            record: vi.fn(async () => {throw new Error('none');}),
            query: vi.fn(async (boardId: string) => ({items: boardId === 'board-rec' ? [recTask] : [], total: boardId === 'board-rec' ? 1 : 0})),
            item: vi.fn(async () => ({item: recTask})),
            events: vi.fn(async () => []),
        };
        const port = kanbanBoardSourcePort(
            {id: 'kb-all', projectId: 'cx1', connectionId: 'conn-1', boardId: '*', since: now - 3600_000},
            service,
            async () => ({principalId: 'admin', revision: '1', projectRevision: '1', serverId: 's1', serverProjectId: 'cx1'}),
        );
        const read = await port.read({id: 'kb-all', projectId: 'cx1', connectionId: 'conn-1', cursor: null}, 1);
        expect(read.items).toHaveLength(1);
        const parsed = JSON.parse(read.items[0]);
        expect(parsed.executionTasks).toHaveLength(1);
        expect(parsed.executionTasks[0]).toMatchObject({id: 'rec-task-1', boardId: 'board-rec', boardTitle: 'Recurring Run'});

        const {manager} = await createVFS({rootBackend: new MemoryBackend()});
        try {
            const fs = await manager.openFileSystem('/');
            await fs.driver.createDirectory({parentPath: '/', name: 'docs'});
            await fs.driver.createFile({parentPath: '/docs', name: 'note.md', content: '# Single file'});
            const snap = await readChangeSnapshot(fs, {directory: '/docs/note.md', exclude: [], maxEntries: 64});
            expect(snap.scanned).toBe(2);
            expect(JSON.parse(snap.text)).toEqual([expect.objectContaining({path: '/docs/note.md', text: '# Single file'})]);
        } finally {await manager.dispose();}
    });
});
