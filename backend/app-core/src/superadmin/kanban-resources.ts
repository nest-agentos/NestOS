import {workbenchHash} from '@nestos/app-contracts/routing';
import {FSError} from '@nestos/vfs-core';
import {createModuleLogger} from '@nestos/common';
import {decisionFilterStates} from '@nestos/kanban/contracts';
import type {KanbanClient, KanbanCommand, KanbanRecordSummary, KanbanTaskProjection} from '@nestos/kanban/contracts';
import {safeCode} from '@nestos/kanban/integration';
import type {
    PendingConfirmationRecord, ResourceRef, SuperadminActionName, SuperadminBatchItemRecord,
    SuperadminOperationReceipt, SuperadminResourcePage, SuperadminResourceQuery, SuperadminResourceSummary,
} from '@nestos/app-contracts/superadmin';
import {PRIMARY_PROJECT_REFERENCE, REMOTE_PROJECT_REFERENCE} from '../kanban/resource-catalog';
import {kanbanQueryError, selectKanbanBoards} from './kanban-scope';

const log = createModuleLogger('superadmin-kanban');
type ReadReceipt = (operationId: string) => Promise<SuperadminOperationReceipt | undefined>;

export function kanbanUrl(boardId: string, id?: string, kind?: 'decision' | 'task'): string {
    const leaf = !id ? '/@decision' : (kind === 'decision' ? '/@record/' : '/') + encodeURIComponent(id);
    return '#/kanban/' + encodeURIComponent('/board/' + encodeURIComponent(boardId) + leaf);
}

export async function listKanbanResources(client: KanbanClient, scope: string, canOperate: boolean,
    query: SuperadminResourceQuery, revision: number, limit: number): Promise<SuperadminResourcePage> {
    const boardId = query.boardName?.trim() ? (await selectKanbanBoards(client, query))[0].id : query.boardId?.trim();
    if (!boardId) throw kanbanQueryError('KANBAN_BOARD_REQUIRED', 'Provide a board ID or an exact board title for the item list');
    if (query.kind === 'kanban-decision') {
        const state = decisionFilterStates.find(value => value === query.status);
        if (query.status && !state) throw kanbanQueryError('KANBAN_DECISION_STATE_INVALID', 'Unsupported Kanban decision state filter');
        if (state && !client.decisionSnapshot) throw new FSError('ECAPABILITY', 'This board does not support decision state filters');
        const result = await client.decisionSnapshot?.(boardId, {sections: ['page'], search: query.query, limit, cursor: query.cursor,
            ...(state ? {states: [state]} : {})});
        const page = result?.page ?? await client.records(boardId, {kind: 'decision', search: query.query, limit, cursor: query.cursor});
        return kanbanPage(page, revision, row => decisionSummary(row, boardId, scope, canOperate, Boolean(client.runRecord)));
    }
    const phase = taskPhases.find(value => value === query.status);
    if (query.status && !phase) throw kanbanQueryError('KANBAN_TASK_PHASE_INVALID', 'Unsupported Kanban task phase filter');
    const page = await client.query(boardId, {view: 'all', excludeArchived: true, search: query.query, limit, cursor: query.cursor, phase,
        parentId: query.parentTaskId});
    return kanbanPage(page, revision, row => taskSummary(row, boardId, scope, canOperate));
}

const taskPhases = ['waiting-start', 'analyzing', 'queued', 'waiting-dependency', 'preparing', 'running', 'cancelling', 'pausing',
    'paused', 'resuming', 'waiting-input', 'error', 'review', 'completed', 'cancelled', 'unknown', 'waiting-verification'] as const;

function kanbanPage<T>(page: {items: T[]; total: number; nextCursor?: string}, revision: number,
    project: (row: T) => SuperadminResourceSummary): SuperadminResourcePage {
    return {items: page.items.map(project), totalCount: page.total, countExact: true, scanned: page.total,
        complete: true, nextCursor: page.nextCursor, authorizationRevision: revision};
}

function decisionSummary(row: KanbanRecordSummary, boardId: string, scope: string, canOperate: boolean,
    canRun: boolean): SuperadminResourceSummary {
    const status = row.progress?.state ?? row.status;
    return {
        ref: kanbanRef('kanban-decision', boardId, row, scope), title: row.title, boardId, status,
        url: kanbanUrl(boardId, row.id, 'decision'), updatedAt: row.updatedAt,
        availableActions: canOperate ? decisionActions(row, canRun) : [],
        metadata: {recordStatus: row.status, phase: row.progress?.phase ?? null,
            reason: row.progress?.reason ?? row.attentionCode ?? null,
            discussionSessionId: row.discussionSessionId ?? null, activeSessionId: row.progress?.sessionId ?? row.discussionSessionId ?? null},
    };
}

function taskSummary(row: {id: string; title: string; status: string; revision: number; updatedAt?: number; task?: KanbanTaskProjection},
    boardId: string, scope: string, canOperate: boolean): SuperadminResourceSummary {
    return {ref: kanbanRef('kanban-task', boardId, row, scope), title: row.title, boardId,
        url: kanbanUrl(boardId, row.id, 'task'), status: row.task?.phase ?? row.status, updatedAt: row.updatedAt,
        availableActions: canOperate ? taskActions(row.task) : [],
        metadata: {itemStatus: row.status, reason: row.task?.reason ?? null, sessionId: row.task?.sessionId ?? null}};
}

export function kanbanRef(kind: 'kanban-decision' | 'kanban-task', boardId: string, row: {id: string; revision: number}, scope: string): ResourceRef {
    return {kind, id: row.id, parentId: boardId, scope, revision: String(row.revision)};
}

function decisionActions(row: {status: string; archivedAt?: number; deletedAt?: number; discussionSessionId?: string}, canRun: boolean): SuperadminActionName[] {
    if (row.archivedAt !== undefined || row.deletedAt !== undefined) return [];
    if (row.status === 'draft') return row.discussionSessionId ? [] : ['kanban.decision.review'];
    return canRun && row.status === 'confirmed' ? ['kanban.decision.run'] : [];
}

function taskActions(task?: KanbanTaskProjection): SuperadminActionName[] {
    return (['run', 'pause', 'resume', 'cancel'] as const).filter(action => task?.actions.includes(action))
        .map(action => `kanban.task.${action}` as const);
}

export async function inspectKanbanResource(client: KanbanClient, target: ResourceRef, canOperate: boolean) {
    const boardId = boardOf(target);
    if (target.kind === 'kanban-decision') {
        const row = await client.record(boardId, target.id);
        if (row.kind !== 'decision' || row.deletedAt !== undefined) throw new FSError('ENOENT', 'Kanban decision unavailable');
        const summary = decisionSummary({...row, sessionIds: []}, boardId, target.scope, canOperate, Boolean(client.runRecord));
        const [page, decisionSessionUrl] = await Promise.all([
            client.recordExecutionPage?.(boardId, row.id, {limit: 10}),
            readDecisionSessionUrl(client, boardId, row.discussionSessionId),
        ]);
        const executions = [...page?.active ?? [], ...page?.items ?? []].filter((run, index, rows) => rows.findIndex(other => other.id === run.id) === index);
        return {summary, details: {content: row.content, rationale: row.rationale, itemIds: row.itemIds, decisionSessionUrl,
            executions: executions.map(run => ({id: run.id, boardId: run.boardId, state: run.state, stage: run.stage, code: run.code,
                rootItemId: run.rootItemId, url: run.rootItemId ? kanbanUrl(run.boardId, run.rootItemId, 'task') : undefined})),
            nextExecutionCursor: page?.nextCursor}};
    }
    const {item, task} = await client.item(boardId, target.id);
    if (item.deletedAt !== undefined) throw new FSError('ENOENT', 'Kanban task unavailable');
    return {summary: taskSummary({...item, task}, boardId, target.scope, canOperate),
        details: {responsibility: item.responsibility, acceptance: item.acceptance, task}};
}

async function readDecisionSessionUrl(client: KanbanClient, boardId: string, sessionId?: string): Promise<string | undefined> {
    if (!sessionId) return;
    const session = (await client.recordConversations?.(boardId))?.find(row => (row.resourceId === sessionId || row.sessionId === sessionId) && row.purpose !== 'coordination');
    return session?.resourceId && !session.unavailable ? workbenchHash(session.resourceId, session.primaryResource?.id) : undefined;
}

export async function kanbanActionTarget(client: KanbanClient, target: ResourceRef, action: SuperadminActionName, readReceipt?: ReadReceipt) {
    if (target.kind === 'kanban-board') {
        const board = await readBoard(client, target.id);
        if (action === 'kanban.decision.create' && client.startRecordConversation) throw Object.assign(
            new Error('Start a Kanban decision Session to continue the discussion'), {code: 'DECISION_DISCUSSION_REQUIRED'});
        if (action === 'kanban.decision.discuss' && !client.startRecordConversation) throw new FSError('ECAPABILITY', 'Kanban decision discussion unavailable');
        if (!['kanban.pause', 'kanban.resume', 'kanban.decision.create', 'kanban.decision.discuss'].includes(action)) throw new FSError('EINVAL', 'Action needs a Kanban decision or task');
        return {revision: board.revision, title: board.title};
    }
    if (target.kind === 'kanban-decision') {
        const row = await client.record(boardOf(target), target.id);
        requireAction(action, row.kind === 'decision' ? decisionActions(row, Boolean(client.runRecord)) : []);
        const {title, content, rationale, revision} = row;
        if (action !== 'kanban.decision.review') return {revision, title};
        const start = !row.manualStart && !row.recurrence && !row.hadRecurrence && await directlyCreatedDecision(target, readReceipt);
        return {revision, title, decisionReview: {title, content, rationale, revision, ...(start ? {startAfterConfirmation: true as const} : {})}};
    }
    const {item, task} = await client.item(boardOf(target), target.id);
    requireAction(action, item.deletedAt === undefined ? taskActions(task) : []);
    return {revision: item.revision, title: item.title};
}

async function directlyCreatedDecision(target: ResourceRef, readReceipt?: ReadReceipt): Promise<boolean> {
    const receipt = await readReceipt?.(target.id), ref = receipt?.resultRef;
    return receipt?.action === 'kanban.decision.create' && receipt.status === 'succeeded' &&
        ref?.kind === target.kind && ref.id === target.id && ref.scope === target.scope && ref.parentId === target.parentId;
}

function requireAction(action: SuperadminActionName, available: SuperadminActionName[]): void {
    if (!available.includes(action)) throw new FSError('ECONFLICT', 'Kanban action is unavailable for the current state');
}

export async function applyKanbanAction(client: KanbanClient, record: PendingConfirmationRecord, item: SuperadminBatchItemRecord) {
    const boardId = boardOf(item.target);
    const live = await kanbanActionTarget(client, item.target, record.action);
    if (live.revision !== item.expectedRevisions.controlRevision) throw new FSError('ECONFLICT', 'Kanban target changed; preview again');
    if (record.action === 'kanban.decision.discuss') return startDiscussion(client, boardId, record.params, item);
    if (record.action === 'kanban.decision.run') return runDecision(client, boardId, item, live.revision);
    const review = record.action === 'kanban.decision.review' && record.params.accept === true &&
        item.decisionReview?.startAfterConfirmation ? item.decisionReview : undefined;
    if (review && !client.runRecord) throw new FSError('ECAPABILITY', 'Kanban decision execution unavailable');
    const board = item.target.kind === 'kanban-board' ? live : await readBoard(client, boardId);
    if (item.target.kind !== 'kanban-board' && (await kanbanActionTarget(client, item.target, record.action)).revision !== live.revision) {
        throw new FSError('ECONFLICT', 'Kanban target changed; preview again');
    }
    const command = await kanbanCommand(client, record, item);
    const request = {operationId: item.operationId, expectedRevision: board.revision, command};
    if (client.executeReceipt) await client.executeReceipt(boardId, request);
    else await client.execute(boardId, request);
    if (review) return startReviewedDecision(client, boardId, item, review.revision + 1);
    return kanbanResult(item, boardId, command.type === 'append-record' ? command.record.id : undefined);
}

async function startDiscussion(client: KanbanClient, boardId: string, params: Record<string, unknown>,
    item: SuperadminBatchItemRecord): Promise<SuperadminBatchItemRecord> {
    const started = Date.now(), operationId = item.operationId;
    const fields = () => ({operationId, boardId, stage: 'handoff.start', durationMs: Date.now() - started});
    try {
        if (!client.startRecordConversation) throw new FSError('ECAPABILITY', 'Kanban decision discussion unavailable');
        const project = (await client.recordResources?.())?.find(row => row.reference.system === REMOTE_PROJECT_REFERENCE && row.reference.id === params.projectId);
        if (!project) throw new FSError('ENOENT', 'Project is unavailable for Kanban decisions');
        const initialContext = [params.title, params.content, params.rationale].filter(Boolean).join('\n\n');
        const moduleIds = typeof params.moduleId === 'string' ? [params.moduleId] : undefined;
        const created = await client.startRecordConversation(boardId, {operationId, initialContext, moduleIds,
            resources: [project.reference], primaryResource: project.reference, ...(params.manualStart === true && {manualStart: true})});
        if (!created.resourceId || !created.sessionId) throw Object.assign(new Error('DECISION_SESSION_OUTCOME_UNKNOWN'), {code: 'DECISION_SESSION_OUTCOME_UNKNOWN', outcome: 'unknown'});
        const targetSessionUrl = workbenchHash(created.resourceId, project.reference.id);
        log.info('decision.discuss', {...fields(), result: 'success'});
        return {...kanbanResult(item, boardId), targetSessionId: created.sessionId, targetSessionUrl};
    } catch (error) {
        const code = safeCode(error, 'DECISION_SESSION_START_FAILED');
        const status = (error as {outcome?: string} | null)?.outcome === 'unknown' || code === 'DECISION_SESSION_OUTCOME_UNKNOWN'
            ? 'unknown' : 'failed';
        log.warn('decision.discuss', {...fields(), result: status, code});
        return {...kanbanResult(item, boardId), status, code};
    }
}

async function readBoard(client: KanbanClient, boardId: string) {
    const board = await client.boardHeader?.(boardId) ?? (await client.catalog(boardId)).find(row => row.id === boardId);
    if (!board || board.deletedAt !== undefined) throw new FSError('ENOENT', 'Kanban board unavailable');
    return board;
}

function boardOf(target: ResourceRef): string {
    if (target.kind === 'kanban-board') return target.id;
    if ((target.kind === 'kanban-decision' || target.kind === 'kanban-task') && target.parentId) return target.parentId;
    throw new FSError('EINVAL', 'Kanban resource must identify its board');
}

async function kanbanCommand(client: KanbanClient, record: PendingConfirmationRecord, item: SuperadminBatchItemRecord): Promise<KanbanCommand> {
    const {action, params} = record;
    const itemId = item.target.id;
    switch (action) {
        case 'kanban.pause': return {type: 'set-board-control', paused: true};
        case 'kanban.resume': return {type: 'set-board-control', paused: false};
        case 'kanban.decision.create': return createDecision(client, params, item.operationId);
        case 'kanban.decision.review': return {type: 'review-record', recordId: itemId, accept: params.accept === true};
        case 'kanban.task.run': return {type: 'request-run', itemId};
        case 'kanban.task.pause': return {type: 'request-control', itemId, action: 'pause', controlId: item.operationId};
        case 'kanban.task.resume': return {type: 'request-control', itemId, action: 'resume', controlId: item.operationId};
        case 'kanban.task.cancel': return {type: 'request-control', itemId, action: 'cancel', controlId: item.operationId};
        default: throw new FSError('EINVAL', 'Unsupported Kanban command');
    }
}

async function createDecision(client: KanbanClient, params: Record<string, unknown>, id: string): Promise<KanbanCommand> {
    const project = typeof params.projectId === 'string'
        ? (await client.recordResources?.())?.find(row => row.reference.system === REMOTE_PROJECT_REFERENCE && row.reference.id === params.projectId) : undefined;
    if (params.projectId && !project) throw new FSError('ENOENT', 'Project is unavailable for Kanban decisions');
    return {type: 'append-record', record: {id, kind: 'decision', title: String(params.title), content: String(params.content),
        rationale: String(params.rationale), sources: [], itemIds: [],
        ...(params.manualStart !== false ? {manualStart: true as const} : {}),
        ...(project ? {externalRefs: [project.reference, {system: PRIMARY_PROJECT_REFERENCE, id: project.reference.id}]} : {})}};
}

async function startReviewedDecision(client: KanbanClient, boardId: string, item: SuperadminBatchItemRecord, revision: number): Promise<SuperadminBatchItemRecord> {
    const operationId = 'decision-review-' + item.operationId, started = Date.now();
    const fields = () => ({operationId, boardId, stage: 'review.start', durationMs: Date.now() - started});
    try {
        const result = await runDecision(client, boardId, item, revision, operationId);
        log.info('decision.start', {...fields(), result: result.status, code: result.code});
        return {...result, resultUrl: kanbanUrl(boardId, item.target.id, 'decision'), message: 'Decision confirmed. ' + result.message};
    } catch (error) {
        const code = safeCode(error, 'DECISION_START_FAILED');
        const outcome = (error as {outcome?: string} | null)?.outcome;
        const status = outcome === 'unknown' || code === 'DECISION_START_FAILED' ? 'unknown' : 'failed';
        log.warn('decision.start', {...fields(), result: status, code});
        return {...kanbanResult(item, boardId), status, code,
            message: status === 'unknown' ? 'Decision confirmed. Check the execution status before retrying.' : 'Decision confirmed. Execution could not start.'};
    }
}

async function runDecision(client: KanbanClient, boardId: string, item: SuperadminBatchItemRecord, revision: number, operationId = item.operationId) {
    if (!client.runRecord) throw new FSError('ECAPABILITY', 'Kanban decision execution unavailable');
    const run = await client.runRecord(boardId, {operationId, recordId: item.target.id, expectedRevision: revision});
    const result = kanbanResult(item, boardId);
    return {...result, status: run.state === 'failed' || run.state === 'blocked' ? 'failed' as const
        : run.state === 'unknown' ? 'unknown' as const : result.status, code: run.code, message: `Kanban execution: ${run.state}`,
        ...(run.rootItemId ? {resultUrl: kanbanUrl(run.boardId, run.rootItemId, 'task')} : {})};
}

function kanbanResult(item: SuperadminBatchItemRecord, boardId: string, recordId?: string): SuperadminBatchItemRecord {
    const target = item.target;
    const kind = recordId || target.kind === 'kanban-decision' ? 'decision' : target.kind === 'kanban-task' ? 'task' : undefined;
    return {...item, status: 'succeeded', resultUrl: kanbanUrl(boardId, recordId ?? (kind ? target.id : undefined), kind),
        resultRef: recordId ? {...target, kind: 'kanban-decision', id: recordId, parentId: boardId, revision: undefined} : target};
}
