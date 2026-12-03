import { createModuleLogger, diagnosticContext, randomUUID } from '@nestos/common';
import type { KernelAdaptersRuntimeOptions } from '@nestos/kernel-adapters';
import { FSError } from '@nestos/vfs-core';
import {SUPERADMIN_ACTIONS} from '@nestos/app-contracts/superadmin';
import type {
    ResourceRef,
    SuperadminActionName,
    SuperadminResourceKind,
    SuperadminResourceQuery,
    SuperadminRunFilter,
    SuperadminRunStage,
    SuperadminScheduleStatus,
} from '@nestos/app-contracts/superadmin';
import type { SuperadminService } from './service';
import {auditErrorCode} from './audit';
import {DEFAULT_SESSION_HISTORY_LIMIT, SESSION_HISTORY_LIMIT} from './session-history';
import {recoverKanbanQuery} from './kanban-scope';

const log = createModuleLogger('superadmin-tools');

export const SUPERADMIN_READ_TOOL_IDS = [
    'superadmin_list_resources',
    'superadmin_kanban_activity',
    'superadmin_note_activity',
    'superadmin_inspect_resource',
    'superadmin_query_mail',
    'superadmin_read_session_history',
    'superadmin_read_project_file',
    'superadmin_list_schedules',
    'superadmin_list_runs',
    'superadmin_check_receipt',
] as const;

export const SUPERADMIN_WRITE_TOOL_IDS = [
    'superadmin_propose_action',
    'superadmin_propose_batch_action',
] as const;

export const SUPERADMIN_TOOL_IDS = [
    ...SUPERADMIN_READ_TOOL_IDS,
    ...SUPERADMIN_WRITE_TOOL_IDS,
] as const;

const READ_SET = new Set<string>(SUPERADMIN_READ_TOOL_IDS);
const WRITE_SET = new Set<string>(SUPERADMIN_WRITE_TOOL_IDS);

export function isSuperadminToolId(id: string): boolean {
    return READ_SET.has(id) || WRITE_SET.has(id);
}

export function isSuperadminWriteToolId(id: string): boolean {
    return WRITE_SET.has(id);
}

const RESOURCE_KINDS = [
    'host', 'account', 'cells-node', 'project', 'project-file', 'session', 'kanban-board',
    'model-connection', 'model-budget', 'schedule', 'run', 'agent', 'flow', 'audit', 'kanban-decision', 'kanban-task', 'notification',
] as const satisfies readonly SuperadminResourceKind[];

const ACTION_NAMES = SUPERADMIN_ACTIONS;

const RESOURCE_KIND_SET = new Set<string>(RESOURCE_KINDS);
const MODEL_ACTIVITY_PAGE_LIMIT = 50;
const ACTION_NAME_SET = new Set<string>(ACTION_NAMES);
const SCHEDULE_STATUS_SET = new Set<string>(['active', 'paused', 'cancelled', 'completed', 'needs_reconfirmation', 'error']);
const RUN_STAGE_SET = new Set<string>(['reserved', 'submitting', 'accepted', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'skipped', 'unknown']);

type EffectTool = NonNullable<KernelAdaptersRuntimeOptions['effectTools']>[number];

/** Build host-injected superadmin tools registered in Kernel EffectTools. */
export function createSuperadminTools(getService: () => SuperadminService | undefined): EffectTool[] {
    const refProps = {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'scope', 'id'],
        properties: {
            kind: { type: 'string', enum: [...RESOURCE_KINDS] },
            scope: { type: 'string' },
            id: { type: 'string' },
            parentId: {type: 'string'},
            path: { type: 'string' },
            mountId: { type: 'string' },
            revision: { type: 'string' },
        },
    };

    return [
        toolDef(
            'superadmin_list_resources',
            'List authorized resources. Use kind=host for health. For sessions use createdWithinHours or activeWithinHours. For Kanban decisions and tasks supply the exact boardId or boardName and a known state. Use the activity report for cross-board verification. Filter notifications with status=unread.',
            {
                type: 'object',
                additionalProperties: false,
                properties: {
                    kind: { type: 'string', enum: [...RESOURCE_KINDS] },
                    activeWithinHours: {type: 'integer', minimum: 1, maximum: 168, description: 'Rolling hours on the host clock, for kind=session only. Do not combine with fromUtc or toUtc.'},
                    createdWithinHours: {type: 'integer', minimum: 1, maximum: 168, description: 'Creation time for kind=session only. Use one time selector.'},
                    projectId: { type: 'string' },
                    boardId: {type: 'string', description: 'Exact Kanban board ID from a previous result'},
                    boardName: {type: 'string', description: 'Exact title of one board, instead of boardId'},
                    parentTaskId: {type: 'string'},
                    profile: { type: 'string' },
                    status: { type: 'string' },
                    fromUtc: { type: 'string' },
                    toUtc: { type: 'string' },
                    errorCode: { type: 'string' },
                    query: { type: 'string' },
                    cursor: { type: 'string' },
                    limit: { type: 'integer', minimum: 1, maximum: 100 },
                },
            },
            async (args, svc, sessionId) => listResourcesForModel(svc, parseResourceQuery(args), sessionId),
            getService,
            (error, code) => recoverKanbanQuery(error, code) ?? recoverMissingResource(error, code),
        ),
        toolDef(
            'superadmin_kanban_activity',
            'Summarize Kanban work over a rolling window (default 7 days). Omit board selection for cross-board reports. Use focus=verification for unfinished checks and reasons. Reuse the report’s exact refs and links for follow-ups.',
            {
                type: 'object',
                additionalProperties: false,
                properties: {
                    days: {type: 'integer', minimum: 1, maximum: 31},
                    endUtc: {type: 'string', description: 'Optional exclusive window end as an ISO UTC timestamp'},
                    boardId: {type: 'string', description: 'Omit for all authorized boards'},
                    boardName: {type: 'string', description: 'Exact title of one board, instead of boardId'},
                    focus: {type: 'string', enum: ['verification'], description: 'Return only unfinished verification and its coverage'},
                },
            },
            readKanbanActivityForModel,
            getService,
            recoverKanbanQuery,
        ),
        toolDef(
            'superadmin_note_activity',
            'List notes created or edited in the signed-in user’s Notes navigation. Use for recent or weekly notes. Returns titles, links, timestamps and coverage. Defaults to the last seven days.',
            {type: 'object', additionalProperties: false, properties: {
                days: {type: 'integer', minimum: 1, maximum: 31},
                endUtc: {type: 'string', description: 'Optional exclusive window end as an ISO UTC timestamp'},
                query: {type: 'string', description: 'Optional title or path contains filter'},
            }},
            async (args, svc, sessionId, signal) => svc.noteActivity({days: optionalInt(args.days, 'days', 1, 31),
                endUtc: optionalString(args.endUtc, 'endUtc', 30), query: optionalString(args.query, 'query', 200)}, sessionId, signal),
            getService,
            recoverMissingResource,
        ),
        toolDef(
            'superadmin_inspect_resource',
            'Inspect metadata and status using the exact ref returned by a resource query. For what happened in a session, read its history instead.',
            {
                type: 'object',
                additionalProperties: false,
                required: ['ref'],
                properties: { ref: refProps },
            },
            async (args, svc) => svc.inspectResource(parseRef(args.ref)),
            getService,
            recoverMissingResource,
        ),
        toolDef(
            'superadmin_read_session_history',
            'Read recent user and assistant text from a named local or Superadmin session for summarizing outcomes or changes. Use the session ID from its exact ref or link. The returned scope and history limits apply to the summary.',
            {type: 'object', additionalProperties: false, required: ['sessionId'], properties: {
                sessionId: {type: 'string'}, limit: {type: 'integer', minimum: 1, maximum: SESSION_HISTORY_LIMIT},
            }},
            async (args, svc, requester, signal) => svc.readSessionHistory(requireString(args.sessionId, 'sessionId', 200),
                optionalInt(args.limit, 'limit', 1, SESSION_HISTORY_LIMIT) ?? DEFAULT_SESSION_HISTORY_LIMIT, signal, requester),
            getService,
            recoverMissingResource,
        ),
        toolDef(
            'superadmin_query_mail',
            'Search the signed-in user’s Mail navigation archive by subject, sender, or account. Omit sourceId to search all archived sources. Use days=7 for the past week and reuse timeWindow.toUtc as endUtc on the next page. Lists return headers and links; they do not synchronize providers or mark mail as read.',
            {type: 'object', additionalProperties: false, properties: {
                sourceId: {type: 'string', description: 'Exact source ID from a previous result'}, search: {type: 'string'}, days: {type: 'integer', minimum: 1, maximum: 31},
                endUtc: {type: 'string', description: 'Optional exclusive window end as an ISO UTC timestamp'},
                page: {type: 'integer', minimum: 1, maximum: 1000},
            }},
            async (args, svc, sessionId, signal) => svc.readMailArchive({sourceId: optionalString(args.sourceId, 'sourceId', 2048),
                search: optionalString(args.search, 'search', 200), days: optionalInt(args.days, 'days', 1, 31),
                endUtc: optionalString(args.endUtc, 'endUtc', 30), page: optionalInt(args.page, 'page', 1, 1000)}, sessionId, signal),
            getService,
            recoverMissingResource,
        ),
        toolDef(
            'superadmin_read_project_file',
            'Inspect metadata of a file inside an authorized local or Cells project. Open the project in the browser to read its content.',
            {
                type: 'object',
                additionalProperties: false,
                required: ['projectRef', 'path'],
                properties: {
                    projectRef: refProps,
                    path: { type: 'string' },
                    maxBytes: { type: 'integer', minimum: 1, maximum: 131072 },
                },
            },
            async (args, svc) => svc.inspectProjectFile({
                projectRef: parseRef(args.projectRef),
                path: requireString(args.path, 'path', 512),
            }),
            getService,
        ),
        toolDef(
            'superadmin_list_schedules',
            'List persistent superadmin schedules owned by the current operator.',
            {
                type: 'object',
                additionalProperties: false,
                properties: {
                    status: { type: 'string', enum: [...SCHEDULE_STATUS_SET] },
                    projectId: { type: 'string' },
                    limit: { type: 'integer', minimum: 1, maximum: 100 },
                },
            },
            async (args, svc) => svc.listSchedules({
                status: optionalEnum(args.status, SCHEDULE_STATUS_SET, 'status') as SuperadminScheduleStatus | undefined,
                projectId: optionalString(args.projectId, 'projectId', 160),
                limit: optionalInt(args.limit, 'limit', 1, 100),
            }),
            getService,
        ),
        toolDef(
            'superadmin_list_runs',
            'Query superadmin dispatched runs by project, schedule, profile, stage, UTC window, or errorCode.',
            {
                type: 'object',
                additionalProperties: false,
                properties: {
                    scheduleId: { type: 'string' },
                    projectId: { type: 'string' },
                    profile: { type: 'string' },
                    stage: { type: 'string', enum: [...RUN_STAGE_SET] },
                    fromUtc: { type: 'string' },
                    toUtc: { type: 'string' },
                    errorCode: { type: 'string' },
                    query: { type: 'string' },
                    cursor: { type: 'string' },
                    limit: { type: 'integer', minimum: 1, maximum: 100 },
                },
            },
            async (args, svc) => svc.listRuns(parseRunFilter(args)),
            getService,
        ),
        toolDef(
            'superadmin_check_receipt',
            'Read an operation receipt, confirmation, or stored run status by ID.',
            {
                type: 'object',
                additionalProperties: false,
                properties: {
                    operationId: { type: 'string' },
                    runId: { type: 'string' },
                    requestId: { type: 'string' },
                },
            },
            async (args, svc) => {
                const runId = optionalString(args.runId, 'runId', 160);
                if (runId) return svc.getRun(runId);
                const requestId = optionalString(args.requestId, 'requestId', 160);
                if (requestId) return svc.getConfirmation(requestId);
                const operationId = optionalString(args.operationId, 'operationId', 160);
                if (operationId) return svc.getOperationReceipt(operationId);
                throw new FSError('EINVAL', 'Provide operationId, runId, or requestId');
            },
            getService,
        ),
        toolDef(
            'superadmin_propose_action',
            'Propose one action from a resource availableActions for human confirmation. For kanban.decision.create use a board target with params.title, params.content and params.rationale (optional projectId for a Cells project). For kanban.decision.review use params.accept (boolean). For session.create use params.prompt and optional title.',
            {
                type: 'object',
                additionalProperties: false,
                required: ['action', 'target'],
                properties: {
                    action: { type: 'string', enum: [...ACTION_NAMES] },
                    target: refProps,
                    params: { type: 'object' },
                    summary: { type: 'string' },
                },
            },
            async (args, svc, sessionId) => {
                const pending = await svc.proposeAction({
                    action: requireEnum(args.action, ACTION_NAME_SET, 'action') as SuperadminActionName,
                    target: parseRef(args.target),
                    params: optionalObject(args.params, 'params'),
                    summary: optionalString(args.summary, 'summary', 300),
                    sessionId,
                });
                return { status: 'pending_confirmation', confirmation: pending };
            },
            getService,
        ),
        toolDef(
            'superadmin_propose_batch_action',
            'Create a pending human confirmation request for a bounded batch of targets (never executes directly).',
            {
                type: 'object',
                additionalProperties: false,
                required: ['action', 'targets'],
                properties: {
                    action: { type: 'string', enum: [...ACTION_NAMES] },
                    targets: { type: 'array', items: refProps, minItems: 1, maxItems: 50 },
                    params: { type: 'object' },
                    summary: { type: 'string' },
                    queryComplete: { type: 'boolean' },
                    incompleteReason: { type: 'string' },
                },
            },
            async (args, svc, sessionId) => {
                if (!Array.isArray(args.targets) || args.targets.length === 0 || args.targets.length > 50) {
                    throw new FSError('EINVAL', 'targets must contain 1 to 50 resource references');
                }
                const pending = await svc.proposeBatchAction({
                    action: requireEnum(args.action, ACTION_NAME_SET, 'action') as SuperadminActionName,
                    targets: args.targets.map(parseRef),
                    params: optionalObject(args.params, 'params'),
                    summary: optionalString(args.summary, 'summary', 300),
                    queryComplete: typeof args.queryComplete === 'boolean' ? args.queryComplete : undefined,
                    incompleteReason: optionalString(args.incompleteReason, 'incompleteReason', 300),
                    sessionId,
                });
                return { status: 'pending_confirmation', confirmation: pending };
            },
            getService,
        ),
    ];
}

function toolDef(
    id: string,
    description: string,
    parameters: Record<string, unknown>,
    run: (args: Record<string, unknown>, service: SuperadminService, sessionId: string, signal: AbortSignal) => Promise<unknown>,
    getService: () => SuperadminService | undefined,
    recoverError?: (error: unknown, code: string) => unknown,
): EffectTool {
    return {
        meta: { id, name: id, description, sideEffect: 'none', timeoutMs: 30_000, type: 'builtin', enabled: true },
        definition: { type: 'function', function: { name: id, description, parameters } },
        invoke: async (args, context) => {
            context.abortSignal.throwIfAborted();
            const started = Date.now();
            const operationId = randomUUID();
            const service = getService();
            if (!service) throw new FSError('ECAPABILITY', 'Superadmin service unavailable');
            if (!await service.isSuperadminSession(context.sessionId)) {
                log.warn('superadmin.tool.denied', {
                    ...diagnosticContext(),
                    operation: id,
                    operationId,
                    sessionId: context.sessionId,
                    stage: 'authorize',
                    result: 'failure',
                    code: 'SUPERADMIN_SESSION_REQUIRED',
                    durationMs: Date.now() - started,
                });
                throw Object.assign(new FSError('EACCES', 'Superadmin tools require a superadmin session'), { remoteCode: 'SUPERADMIN_SESSION_REQUIRED' });
            }
            try {
                const output = await run(args, service, context.sessionId, context.abortSignal);
                context.abortSignal.throwIfAborted();
                await service.auditTool({event: 'superadmin.tool', operation: id, operationId, sessionId: context.sessionId,
                    stage: 'execute', result: 'success', durationMs: Date.now() - started});
                log.info('superadmin.tool.ok', {
                    ...diagnosticContext(),
                    operation: id,
                    operationId,
                    sessionId: context.sessionId,
                    stage: 'execute',
                    result: 'success',
                    durationMs: Date.now() - started,
                });
                return JSON.stringify(output ?? null);
            } catch (error) {
                const code = auditErrorCode(error);
                await service.auditTool({event: 'superadmin.tool', operation: id, operationId, sessionId: context.sessionId,
                    stage: 'execute', result: 'failure', code, durationMs: Date.now() - started});
                log.warn('superadmin.tool.failed', {
                    ...diagnosticContext(),
                    operation: id,
                    operationId,
                    sessionId: context.sessionId,
                    stage: 'execute',
                    result: 'failure',
                    code,
                    durationMs: Date.now() - started,
                });
                const recovery = recoverError?.(error, code);
                if (recovery !== undefined) return JSON.stringify(recovery);
                throw error;
            }
        },
    };
}

function recoverMissingResource(error: unknown, code: string) {
    const fsCode = (error as {code?: string})?.code;
    if (fsCode && ['ENOENT', 'EACCES', 'ECAPABILITY'].includes(fsCode)) return {status: 'unavailable', code};
}

async function readKanbanActivityForModel(args: Record<string, unknown>, service: SuperadminService, _sessionId: string, signal: AbortSignal) {
    const focus = optionalEnum(args.focus, new Set(['verification']), 'focus');
    const report = await service.kanbanActivity({days: optionalInt(args.days, 'days', 1, 31),
        endUtc: optionalString(args.endUtc, 'endUtc', 30), boardId: optionalString(args.boardId, 'boardId', 160),
        boardName: optionalString(args.boardName, 'boardName', 160)}, signal);
    if (!focus) return report;
    const {timeWindow, complete, boardCount, scannedBoardCount, verification} = report;
    const partialBoards = report.boards.filter(({coverage}) => coverage.decisions.code || coverage.tasks.code)
        .map(({id, title, coverage}) => ({id, title, coverage}));
    return {timeWindow, complete, boardCount, scannedBoardCount, verification, ...(partialBoards.length ? {partialBoards} : {}),
        basis: 'Current unfinished checks and reviews on non-archived work active during the reported window.'};
}

function parseRef(raw: unknown): ResourceRef {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new FSError('EINVAL', 'Invalid resource reference');
    const obj = raw as Record<string, unknown>;
    return {
        kind: requireEnum(obj.kind, RESOURCE_KIND_SET, 'ref.kind') as SuperadminResourceKind,
        scope: requireString(obj.scope, 'ref.scope', 160),
        id: requireString(obj.id, 'ref.id', 200),
        parentId: optionalString(obj.parentId, 'ref.parentId', 200),
        path: optionalString(obj.path, 'ref.path', 512),
        mountId: optionalString(obj.mountId, 'ref.mountId', 160),
        revision: optionalString(obj.revision, 'ref.revision', 160),
    };
}

async function listResourcesForModel(service: SuperadminService, query: SuperadminResourceQuery, sessionId: string) {
    if (query.activeWithinHours === undefined && query.createdWithinHours === undefined) return service.listResources(query);
    const {items, degradedSources, ...page} = await service.listResources({...query, limit: Math.min(query.limit ?? MODEL_ACTIVITY_PAGE_LIMIT, MODEL_ACTIVITY_PAGE_LIMIT)}, sessionId);
    return {...page, timeBasis: query.createdWithinHours === undefined ? 'activity' : 'creation', excludesQuerySession: true,
        ...(degradedSources ? {degradedSources: degradedSources.map(row => ({project: row.source, code: row.code}))} : {}),
        items: items.map(row => ({ref: row.ref, title: row.title.slice(0, 140), url: row.url,
            createdAt: Number.isFinite(row.createdAt) ? new Date(row.createdAt!).toISOString() : undefined,
            activityAt: Number.isFinite(row.updatedAt) ? new Date(row.updatedAt!).toISOString() : undefined,
            project: row.projectName, source: row.url?.startsWith('#/superadmin/') ? 'superadmin' : row.source}))};
}

function parseResourceQuery(args: Record<string, unknown>): SuperadminResourceQuery {
    return {
        kind: optionalEnum(args.kind, RESOURCE_KIND_SET, 'kind') as SuperadminResourceKind | undefined,
        activeWithinHours: optionalInt(args.activeWithinHours, 'activeWithinHours', 1, 168),
        createdWithinHours: optionalInt(args.createdWithinHours, 'createdWithinHours', 1, 168),
        projectId: optionalString(args.projectId, 'projectId', 160),
        boardId: optionalString(args.boardId, 'boardId', 200),
        boardName: optionalString(args.boardName, 'boardName', 160),
        parentTaskId: optionalString(args.parentTaskId, 'parentTaskId', 200),
        profile: optionalString(args.profile, 'profile', 160),
        status: optionalString(args.status, 'status', 80),
        fromUtc: optionalString(args.fromUtc, 'fromUtc', 64),
        toUtc: optionalString(args.toUtc, 'toUtc', 64),
        errorCode: optionalString(args.errorCode, 'errorCode', 80),
        query: optionalString(args.query, 'query', 200),
        cursor: optionalString(args.cursor, 'cursor', 1024),
        limit: optionalInt(args.limit, 'limit', 1, 100),
    };
}

function parseRunFilter(args: Record<string, unknown>): SuperadminRunFilter {
    return {
        scheduleId: optionalString(args.scheduleId, 'scheduleId', 160),
        projectId: optionalString(args.projectId, 'projectId', 160),
        profile: optionalString(args.profile, 'profile', 160),
        stage: optionalEnum(args.stage, RUN_STAGE_SET, 'stage') as SuperadminRunStage | undefined,
        fromUtc: optionalString(args.fromUtc, 'fromUtc', 64),
        toUtc: optionalString(args.toUtc, 'toUtc', 64),
        errorCode: optionalString(args.errorCode, 'errorCode', 80),
        query: optionalString(args.query, 'query', 200),
        cursor: optionalString(args.cursor, 'cursor', 1024),
        limit: optionalInt(args.limit, 'limit', 1, 100),
    };
}

function requireString(value: unknown, field: string, maxLen: number): string {
    if (typeof value !== 'string' || !value.trim() || value.length > maxLen) {
        throw new FSError('EINVAL', `Invalid ${field}`);
    }
    return value;
}

function optionalString(value: unknown, field: string, maxLen: number): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length > maxLen) throw new FSError('EINVAL', `Invalid ${field}`);
    return value;
}

function requireEnum(value: unknown, allowed: Set<string>, field: string): string {
    if (typeof value !== 'string' || !allowed.has(value)) throw new FSError('EINVAL', `Invalid ${field}`);
    return value;
}

function optionalEnum(value: unknown, allowed: Set<string>, field: string): string | undefined {
    if (value === undefined) return undefined;
    return requireEnum(value, allowed, field);
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new FSError('EINVAL', `Invalid ${field}`);
    }
    return value;
}

function optionalObject(value: unknown, field: string): Record<string, unknown> | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FSError('EINVAL', `Invalid ${field}`);
    return value as Record<string, unknown>;
}
