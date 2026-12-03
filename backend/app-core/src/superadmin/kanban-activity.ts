import type {KanbanClient} from '@nestos/kanban/contracts';
import {readKanbanActivityReport, type KanbanReportQuery} from '@nestos/superadmin';
import {mapConcurrent} from '../utils/map-concurrent';
import {auditErrorCode} from './audit';
import {kanbanRef, kanbanUrl} from './kanban-resources';
import {selectKanbanBoards} from './kanban-scope';

export type KanbanActivityQuery = KanbanReportQuery;

type KanbanActivitySource = Pick<KanbanClient, 'boardHeaders' | 'catalog' | 'records' | 'query'>;

export function readKanbanActivity(client: KanbanActivitySource, query: KanbanActivityQuery, scope: string, signal: AbortSignal, now = Date.now()) {
    return readKanbanActivityReport({
        selectBoards: selector => selectKanbanBoards(client, selector),
        decisions: (boardId, options) => client.records(boardId, options),
        tasks: (boardId, options) => client.query(boardId, options),
        locate: (kind, boardId, row) => ({ref: kanbanRef(kind === 'decision' ? 'kanban-decision' : 'kanban-task', boardId, row, scope),
            url: kanbanUrl(boardId, row.id, kind)}),
        boardUrl: kanbanUrl,
        errorCode: auditErrorCode,
        mapConcurrent,
    }, query, signal, now);
}
