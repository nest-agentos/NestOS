import {describe, expect, it, vi} from 'vitest';
import type {KanbanItemSummary, KanbanRecordSummary} from '@nestos/kanban/contracts';
import {FSError} from '@nestos/vfs-core';
import {readKanbanActivity} from '../src/superadmin/kanban-activity';

const recent = Date.parse('2026-12-01T00:00:00Z');
const past = Date.parse('2026-11-24T00:00:00Z');
const end = Date.parse('2026-12-03T00:00:00Z');
const scope = 'user:admin';
const signal = () => new AbortController().signal;

function task(id: string, status: KanbanItemSummary['status'], patch: Partial<KanbanItemSummary> = {}): KanbanItemSummary {
    return {id, title: id, status, createdAt: past, updatedAt: past, revision: 1, sessionIds: [],
        planning: {kind: 'task', priority: 1, dependencies: [], references: []}, ...patch};
}

function decision(id: string, progress: KanbanRecordSummary['progress']): KanbanRecordSummary {
    return {id, title: id, kind: 'decision', status: 'confirmed', author: {kind: 'human', id: 'admin'}, origin: 'manual',
        revision: 1, createdAt: past, updatedAt: past, itemIds: [], sessionIds: [], progress};
}

function board(id: string) {
    return {id, title: id, items: [], scope: {kind: 'system' as const}, revision: 1};
}

const page = <T>(items: T[]) => ({items, total: items.length, revision: 1});

describe('Kanban activity report', () => {
    it('reads a fixed window with archived rows and keeps task closure separate from decision completion', async () => {
        const from = end - 7 * 86_400_000;
        const source = {
            catalog: vi.fn(async () => [board('a')]),
            records: vi.fn(async () => page([
                decision('finished', {state: 'completed', lastActivityAt: past, finishedAt: recent}),
                decision('verify', {state: 'waiting-verification', lastActivityAt: recent, finishedAt: recent, reason: 'BATCH_VERIFICATION_PENDING',
                    verification: [{boardId: 'a', projectId: 'p1', state: 'retry', code: 'PROJECT_VERIFICATION_INPUT_INVALID'},
                        {boardId: 'a', projectId: 'p2', state: 'passed'}]}),
                decision('old', {state: 'completed', lastActivityAt: past, finishedAt: past}),
            ])),
            query: vi.fn(async () => page([
                task('archived', 'completed', {closedAt: recent, archivedAt: recent}),
                task('old-closure', 'cancelled', {closedAt: past, archivedAt: from}),
                task('current', 'open', {createdAt: from, updatedAt: recent}),
                task('next-window', 'open', {createdAt: end, updatedAt: end}),
            ])),
        };
        const report = await readKanbanActivity(source, {endUtc: new Date(end).toISOString()}, scope, signal(), end);
        expect(report).toMatchObject({complete: true, timeWindow: {fromUtc: new Date(from).toISOString(), toUtcExclusive: new Date(end).toISOString()},
            totals: {decisions: {touched: 2, completed: 1, byState: {completed: 1, 'waiting-verification': 1}},
                tasks: {touched: 3, created: 1, completed: 1, cancelled: 0}}});
        expect(report.decisionHighlights).toEqual(expect.arrayContaining([
            expect.objectContaining({title: 'verify', reason: 'BATCH_VERIFICATION_PENDING', url: '#/kanban/%2Fboard%2Fa%2F%40record%2Fverify',
                ref: {kind: 'kanban-decision', id: 'verify', parentId: 'a', scope, revision: '1'}}),
        ]));
        expect(report.verification).toMatchObject({decisionCount: 1, taskCount: 0, omitted: 0,
            items: [{title: 'verify', checkCount: 1, checks: [{projectId: 'p1', state: 'retry', code: 'PROJECT_VERIFICATION_INPUT_INVALID'}]}]});
        expect(source.records).toHaveBeenCalledWith('a', expect.objectContaining({kind: 'decision', includeArchived: true}));
        expect(source.query).toHaveBeenCalledWith('a', expect.objectContaining({view: 'all'}));
    });

    it('reads only the exact named board and preserves cross-board reports when none is specified', async () => {
        const source = {catalog: vi.fn(async () => [board('other'), {...board('dev'), title: '开发'}]),
            records: vi.fn(async () => page([])), query: vi.fn(async () => page([]))};
        const selected = await readKanbanActivity(source, {boardName: '开发'}, scope, signal(), end);
        expect(selected.boards.map(row => row.id)).toEqual(['dev']);
        expect(source.records).toHaveBeenCalledExactlyOnceWith('dev', expect.any(Object));
        expect((await readKanbanActivity(source, {}, scope, signal(), end)).boards.map(row => row.id)).toEqual(['other', 'dev']);
    });

    it('reports partial coverage when a source fails or exhausts its page budget', async () => {
        const source = {
            catalog: vi.fn(async () => [board('a')]),
            records: vi.fn(async () => {throw new FSError('ETIMEDOUT', 'private log detail');}),
            query: vi.fn(async (_id: string, options?: {cursor?: string}) => {
                const index = Number(options?.cursor ?? 0);
                return {items: [task(String(index), 'open', {createdAt: recent})], total: 6, revision: 1, nextCursor: String(index + 1)};
            }),
        };
        const report = await readKanbanActivity(source, {}, scope, signal(), end);
        expect(report).toMatchObject({complete: false, boards: [{coverage: {decisions: {scanned: 0, code: 'ETIMEDOUT'},
            tasks: {scanned: 5, available: 6, code: 'KANBAN_ACTIVITY_PAGE_LIMIT'}}}]});
        expect(JSON.stringify(report)).not.toContain('private log detail');
        expect(source.query).toHaveBeenCalledTimes(5);
    });

    it('rejects missing boards and invalid or future end times', async () => {
        const source = {catalog: vi.fn(async () => [board('a')]), records: vi.fn(), query: vi.fn()};
        await expect(readKanbanActivity(source, {boardId: 'hidden'}, scope, signal(), end)).rejects.toMatchObject({code: 'ENOENT'});
        await expect(readKanbanActivity(source, {endUtc: '2026-02-30T00:00:00Z'}, scope, signal(), end)).rejects.toMatchObject({code: 'EINVAL'});
        await expect(readKanbanActivity(source, {endUtc: '2026-12-04T00:00:00Z'}, scope, signal(), end)).rejects.toMatchObject({code: 'EINVAL'});
        expect(source.records).not.toHaveBeenCalled();
    });
});
