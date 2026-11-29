import {createModuleLogger, sha256HexSync} from '@nestos/common';
import type {DreamSource, SourceAuthority, SourcePort} from '@nestos/dream';
import {kanbanTaskType, type KanbanItem, type KanbanProjectRecord, type KanbanService} from '@nestos/kanban/contracts';

export interface DreamKanbanBoardSource {
    id: string;
    projectId: string;
    connectionId: string;
    boardId: string;
    boardTitle?: string;
    includeDecisions?: boolean;
    includeCoordination?: boolean;
    includeExecution?: boolean;
    includeComments?: boolean;
    since?: number;
    maxEntries?: number;
}

const log = createModuleLogger('dream-kanban-board-source');
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value);
const MAX_PAYLOAD_BYTES = 32768;

function startOfTodayMs(now = Date.now()): number {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
}

function parseWatermarkTs(cursor: string | null | undefined, since?: number): number {
    if (cursor) {
        const match = cursor.match(/^ts:(\d+):/);
        if (match) {
            const value = Number(match[1]);
            if (Number.isSafeInteger(value) && value >= 0) return value;
        }
    }
    if (since !== undefined && Number.isSafeInteger(since) && since >= 0) return since;
    return startOfTodayMs();
}

function clip(value: string | undefined, max = 600): string | undefined {
    if (!value) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.length > max ? trimmed.slice(0, max) + '…' : trimmed;
}

function summarizeTask(item: KanbanItem, includeComments: boolean) {
    const amendments = includeComments && item.amendments?.length
        ? item.amendments.slice(-5).map(amend => ({
            status: amend.status,
            title: clip(amend.proposed?.title, 160),
            reason: clip(amend.reason, 300),
            at: amend.reviewedAt ?? amend.createdAt,
        }))
        : undefined;
    return {
        id: item.id,
        title: clip(item.title, 200),
        type: kanbanTaskType(item),
        status: item.status,
        responsibility: clip(item.responsibility, 400),
        acceptance: clip(item.acceptance, 300),
        ...(item.blocked?.reason ? {blockedReason: clip(item.blocked.reason, 300)} : {}),
        ...(item.closureReason ? {closureReason: clip(item.closureReason, 300)} : {}),
        ...(item.manualOutcome?.note ? {note: clip(item.manualOutcome.note, 400)} : {}),
        ...(amendments?.length ? {amendments} : {}),
        updatedAt: item.updatedAt,
    };
}

function summarizeDecision(record: KanbanProjectRecord) {
    return {
        id: record.id,
        title: clip(record.title, 200),
        status: record.status,
        content: clip(record.content, 600),
        ...(record.rationale ? {rationale: clip(record.rationale, 400)} : {}),
        updatedAt: record.updatedAt,
    };
}

/** Validate a configured Kanban board activity source. */
export function validateKanbanBoardSource(source: DreamKanbanBoardSource): void {
    if (!source || !validId(source.id) || !validId(source.projectId) || !validId(source.connectionId) || (source.boardId !== '*' && !validId(source.boardId)))
        throw new Error('DREAM_KANBAN_SOURCE_INVALID');
    if (source.boardTitle !== undefined && (typeof source.boardTitle !== 'string' || source.boardTitle.length > 200))
        throw new Error('DREAM_KANBAN_SOURCE_INVALID');
    if (source.since !== undefined && (!Number.isSafeInteger(source.since) || source.since < 0))
        throw new Error('DREAM_KANBAN_SOURCE_INVALID');
    if (source.maxEntries !== undefined && (!Number.isSafeInteger(source.maxEntries) || source.maxEntries < 1 || source.maxEntries > 128))
        throw new Error('DREAM_KANBAN_SOURCE_INVALID');
}

/** Incremental Kanban board reader covering decisions, coordination/execution tasks, work logs and comments. */
export function kanbanBoardSourcePort(
    selected: DreamKanbanBoardSource,
    service: Pick<KanbanService, 'query' | 'records' | 'record' | 'item' | 'events'> & Partial<Pick<KanbanService, 'catalog'>>,
    authorize: (source: DreamKanbanBoardSource) => Promise<SourceAuthority>,
): SourcePort<string> {
    const frozen = structuredClone(selected);
    validateKanbanBoardSource(frozen);
    const check = (source: DreamSource) => {
        if (source.id !== frozen.id || source.projectId !== frozen.projectId || source.connectionId !== frozen.connectionId)
            throw new Error('DREAM_SOURCE_BINDING_CHANGED');
    };
    return {
        authorize: async source => {check(source); return authorize(frozen);},
        read: async (source, limit) => {
            const started = Date.now();
            try {
                check(source);
                if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('DREAM_SOURCE_LIMIT');
                const includeDecisions = frozen.includeDecisions !== false;
                const includeCoordination = frozen.includeCoordination !== false;
                const includeExecution = frozen.includeExecution !== false;
                const includeComments = frozen.includeComments !== false;
                const maxEntries = frozen.maxEntries ?? 64;
                const cutoff = parseWatermarkTs(source.cursor, frozen.since);

                const targetBoards: Array<{id: string; title?: string}> = frozen.boardId === '*'
                    ? (await service.catalog!())
                        .filter(board => !board.deletedAt && !board.lifecycle)
                        .map(board => ({id: board.id, title: board.title}))
                    : [{id: frozen.boardId, title: frozen.boardTitle}];

                let latestTs = cutoff;
                const decisions: Array<ReturnType<typeof summarizeDecision> & {boardId?: string; boardTitle?: string}> = [];
                const coordinationTasks: Array<ReturnType<typeof summarizeTask> & {boardId?: string; boardTitle?: string}> = [];
                const executionTasks: Array<ReturnType<typeof summarizeTask> & {boardId?: string; boardTitle?: string}> = [];
                const comments: Array<{at: number; kind: 'message' | 'log'; boardId?: string; itemId?: string; title?: string; text: string}> = [];
                const multiBoard = frozen.boardId === '*';

                for (const board of targetBoards) {
                    const [recordPage, itemPage, eventRows] = await Promise.all([
                        (includeDecisions || includeComments)
                            ? service.records(board.id, {limit: Math.min(100, maxEntries * 2)})
                            : Promise.resolve({items: []}),
                        (includeCoordination || includeExecution)
                            ? service.query(board.id, {view: 'all', excludeArchived: false, limit: Math.min(100, maxEntries * 2)})
                            : Promise.resolve({items: []}),
                        includeComments
                            ? service.events(board.id, 0, 200).catch(() => [])
                            : Promise.resolve([]),
                    ]);
                    const boardTag = multiBoard ? {boardId: board.id, ...(board.title ? {boardTitle: board.title} : {})} : {};

                    const relevantRecords = (recordPage.items ?? [])
                        .filter(row => !row.deletedAt && row.updatedAt > cutoff)
                        .sort((a, b) => a.updatedAt - b.updatedAt)
                        .slice(-maxEntries);
                    for (const summary of relevantRecords) {
                        const full = await service.record(board.id, summary.id).catch(() => undefined);
                        if (!full || full.deletedAt) continue;
                        if (full.updatedAt > latestTs) latestTs = full.updatedAt;
                        if (full.kind === 'decision' && includeDecisions) {
                            decisions.push({...boardTag, ...summarizeDecision(full)});
                        } else if (full.kind === 'log' && includeComments && full.content?.trim()) {
                            comments.push({
                                at: full.updatedAt,
                                kind: 'log',
                                ...(multiBoard ? {boardId: board.id} : {}),
                                ...(full.itemIds?.[0] ? {itemId: full.itemIds[0]} : {}),
                                ...(full.title ? {title: clip(full.title, 160)} : {}),
                                text: clip(full.content, 500)!,
                            });
                        }
                    }

                    const relevantItems = (itemPage.items ?? [])
                        .filter(row => !row.deletedAt && row.updatedAt > cutoff)
                        .sort((a, b) => a.updatedAt - b.updatedAt)
                        .slice(-maxEntries);
                    for (const summary of relevantItems) {
                        const loaded = await service.item(board.id, summary.id).catch(() => undefined);
                        const full = loaded?.item;
                        if (!full || full.deletedAt) continue;
                        const taskType = kanbanTaskType(full);
                        if (taskType === 'coordination' && !includeCoordination) continue;
                        if (taskType === 'execution' && !includeExecution) continue;
                        if (full.updatedAt > latestTs) latestTs = full.updatedAt;
                        const shaped = {...boardTag, ...summarizeTask(full, includeComments)};
                        if (taskType === 'coordination') coordinationTasks.push(shaped);
                        else executionTasks.push(shaped);
                    }

                    if (includeComments) {
                        const messageEvents = eventRows
                            .filter(ev => ev.kind === 'message' && ev.at > cutoff && typeof ev.data?.message === 'string' && ev.data.message.trim())
                            .sort((a, b) => a.at - b.at)
                            .slice(-maxEntries);
                        for (const ev of messageEvents) {
                            if (ev.at > latestTs) latestTs = ev.at;
                            comments.push({
                                at: ev.at,
                                kind: 'message',
                                ...(multiBoard ? {boardId: board.id} : {}),
                                ...(ev.itemId ? {itemId: ev.itemId} : {}),
                                text: clip(ev.data.message, 500)!,
                            });
                        }
                    }
                }

                const totalCount = decisions.length + coordinationTasks.length + executionTasks.length + comments.length;
                if (totalCount === 0) {
                    const cursor = source.cursor ?? `ts:${cutoff}:empty`;
                    log.info('dream.kanban.board', {operationId: frozen.id, boardId: frozen.boardId, stage: 'snapshot', result: 'success', count: 0, durationMs: Date.now() - started});
                    return {items: [], cursor, version: cursor, scanned: 0};
                }

                const payloadObj = {
                    boardId: frozen.boardId,
                    ...(frozen.boardTitle ? {boardTitle: frozen.boardTitle} : {}),
                    since: new Date(cutoff).toISOString(),
                    ...(decisions.length ? {decisions} : {}),
                    ...(coordinationTasks.length ? {coordinationTasks} : {}),
                    ...(executionTasks.length ? {executionTasks} : {}),
                    ...(comments.length ? {comments} : {}),
                };
                let text = JSON.stringify(payloadObj);
                const encoder = new TextEncoder();
                if (encoder.encode(text).length > MAX_PAYLOAD_BYTES) {
                    text = JSON.stringify({
                        boardId: frozen.boardId,
                        truncated: true,
                        decisions: decisions.slice(-16),
                        coordinationTasks: coordinationTasks.slice(-16),
                        executionTasks: executionTasks.slice(-16),
                        comments: comments.slice(-24),
                    });
                    if (encoder.encode(text).length > MAX_PAYLOAD_BYTES) {
                        text = text.slice(0, MAX_PAYLOAD_BYTES - 64);
                    }
                }
                const hash = sha256HexSync(text);
                const version = JSON.stringify([frozen.boardId, latestTs, hash]);
                const cursor = `ts:${latestTs}:${hash.slice(0, 16)}`;
                log.info('dream.kanban.board', {
                    operationId: frozen.id, boardId: frozen.boardId, stage: 'snapshot', result: 'success',
                    decisions: decisions.length, coordination: coordinationTasks.length,
                    execution: executionTasks.length, comments: comments.length,
                    durationMs: Date.now() - started,
                });
                return {items: cursor === source.cursor ? [] : [text], cursor, version, scanned: totalCount};
            } catch (error) {
                const code = error instanceof Error && /^DREAM_[A-Z_]+$/.test(error.message) ? error.message : 'DREAM_SOURCE_READ_FAILED';
                log.warn('dream.kanban.board', {operationId: frozen.id, boardId: frozen.boardId, stage: 'snapshot', result: 'failure', code, durationMs: Date.now() - started});
                throw new Error(code);
            }
        },
    };
}
