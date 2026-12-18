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
import {superadminModuleTools} from './modules';
import type {MailMessageMatch} from '@nestos/mail/contracts';

const log = createModuleLogger('superadmin-tools');

export const SUPERADMIN_READ_TOOL_IDS = [
    'superadmin_list_discussion_groups',
    'superadmin_list_resources',
    'superadmin_inspect_resource',
    'superadmin_read_session_history',
    'superadmin_read_project_file',
    'superadmin_list_schedules',
    'superadmin_list_runs',
    'superadmin_check_receipt',
    ...superadminModuleTools.filter(tool => !tool.sideEffect).map(tool => tool.id),
] as const;

export const SUPERADMIN_WRITE_TOOL_IDS = [
    'superadmin_propose_swarm',
    'superadmin_propose_action',
    'superadmin_propose_batch_action',
    ...superadminModuleTools.filter(tool => tool.sideEffect).map(tool => tool.id),
] as const;

export const SUPERADMIN_TOOL_IDS = [
    ...SUPERADMIN_READ_TOOL_IDS,
    ...SUPERADMIN_WRITE_TOOL_IDS,
] as const;

const READ_SET = new Set<string>(SUPERADMIN_READ_TOOL_IDS);
if (new Set(SUPERADMIN_TOOL_IDS).size !== SUPERADMIN_TOOL_IDS.length) {
    throw new FSError('EINVAL', 'Duplicate Superadmin tool identity');
}
const WRITE_SET = new Set<string>(SUPERADMIN_WRITE_TOOL_IDS);

export function isSuperadminToolId(id: string): boolean {
    return READ_SET.has(id) || WRITE_SET.has(id);
}

export function isSuperadminWriteToolId(id: string): boolean {
    return WRITE_SET.has(id);
}

const RESOURCE_KINDS = [
    'host', 'account', 'cells-node', 'project', 'project-file', 'session', 'kanban-board',
    'model-connection', 'model-budget', 'schedule', 'run', 'agent', 'flow', 'audit', 'kanban-decision', 'kanban-task', 'notification', 'mail-message',
] as const satisfies readonly SuperadminResourceKind[];

const ACTION_NAMES = SUPERADMIN_ACTIONS.filter(action => !action.endsWith('.archive') && action !== 'kanban.decision.create' && action !== 'swarm.create' && action !== 'mail.google');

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
        ...swarmTools(getService),
        ...superadminModuleTools.map(tool => toolDef(tool.id, tool.description, tool.parameters,
            (args, service, sessionId, signal, execution) => service.readModule(tool.id, sessionId, signal,
                () => tool.read(args, service, signal, execution)),
            getService, tool.recover, tool.sideEffect)),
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
                if (requestId) {
                    const row = await svc.getConfirmation(requestId);
                    if (row?.action !== 'mail.google') return row;
                    return {requestId, status:row.status, result:row.receipt?.status,
                        items:row.receipt?.items.map(({status,code,resultRef}) => ({status,code,id:resultRef?.id}))};
                }
                const operationId = optionalString(args.operationId, 'operationId', 160);
                if (operationId) return svc.getOperationReceipt(operationId);
                throw new FSError('EINVAL', 'Provide operationId, runId, or requestId');
            },
            getService,
        ),
        toolDef(
            'superadmin_propose_action',
            'Propose one action from a resource availableActions for human confirmation. Only for an explicit Kanban decision request use kanban.decision.discuss on a board with params.projectId (Cells project), params.title, params.content (goal and known constraints), and optional params.rationale, moduleId when a Kanban module is requested, or manualStart. Ask only for missing launch parameters here. Have the user approve opening the discussion, then share the targetSessionUrl from the receipt. Resolve open questions, refine the proposal, and obtain decision confirmation in the linked Kanban Session. For session.create use params.prompt and optional title. For an existing collection use mail_delete. For a new local mail match use superadmin_propose_batch_action with mailMatch.',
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
                if (args.action === 'mail.delete') return mailMatchRequired();
                const pending = await svc.proposeToolAction({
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
            'Prepare one human confirmation. Use mail_delete for an existing collection. For a new local mail.delete match use only the user-specified mailMatch field (subject, sender or body) and literal term. Ask which field when unclear. NestOS freezes all matches and opens one card. For other actions provide exact targets.',
            {
                type: 'object',
                additionalProperties: false,
                required: ['action'],
                properties: {
                    action: { type: 'string', enum: [...ACTION_NAMES] },
                    targets: { type: 'array', items: refProps, minItems: 1, maxItems: 50 },
                    mailMatch: {type: 'object', additionalProperties: false, required: ['field', 'term'], properties: {
                        field: {type: 'string', enum: ['subject', 'sender', 'body']},
                        term: {type: 'string', minLength: 1, maxLength: 120},
                    }},
                    params: { type: 'object' },
                    summary: { type: 'string' },
                    queryComplete: { type: 'boolean' },
                    incompleteReason: { type: 'string' },
                },
            },
            async (args, svc, sessionId, signal) => {
                if (args.action === 'mail.delete') return previewMailMatch(args, svc, sessionId, signal);
                if (!Array.isArray(args.targets) || args.targets.length === 0 || args.targets.length > 50) {
                    throw new FSError('EINVAL', 'targets must contain 1 to 50 resource references');
                }
                const pending = await svc.proposeToolBatchAction({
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

function mailMatchRequired() {
    return {status: 'needs_clarification', code: 'MAIL_MATCH_REQUIRED', fields: ['subject', 'sender', 'body'],
        guidance: 'Ask which mail field to match and what literal text to match. Use the batch proposal with mailMatch.'};
}

function previewMailMatch(args: Record<string, unknown>, service: SuperadminService, sessionId: string, signal: AbortSignal) {
    const match = args.mailMatch as Partial<MailMessageMatch> | undefined;
    if (!match || !['subject', 'sender', 'body'].includes(match.field ?? '') || typeof match.term !== 'string' || !match.term.trim()
        || match.term.length > 120) return Promise.resolve(mailMatchRequired());
    if (args.targets !== undefined || args.params !== undefined || args.queryComplete !== undefined || args.incompleteReason !== undefined)
        return Promise.resolve({status: 'invalid_query', code: 'MAIL_MATCH_CONFLICT', guidance: 'For mail deletion send action and mailMatch only.'});
    return service.previewMailDeletion(sessionId, {field: match.field!, term: match.term.trim()}, signal);
}

function swarmTools(getService: () => SuperadminService | undefined): EffectTool[] {
    return [
        toolDef('superadmin_list_discussion_groups',
            'List existing NestOS discussion groups for a swarm or a multi-stage swarm workflow.',
            {type: 'object', properties: {}, additionalProperties: false},
            (_args, service, sessionId) => service.listDiscussionGroups(sessionId), getService),
        toolDef('superadmin_propose_swarm',
            'Propose for human confirmation. Preserve topic text as data. Default to the management project (editable at confirmation). ' +
            'Use superadmin_list_discussion_groups for 蜂群 (discussion, one matching ID) or 蜂群编排 (chain, 2–8 ordered IDs). ' +
            'Demos use chain and groupIds=[]: 星云智造/NebulaAI=ic-due-diligence, 大促防超卖=order-review. ' +
            'On *_RESTORE_REQUIRED ask the user to restore that demo in Settings → System Recovery before retrying. Never substitute groups.',
            {type: 'object', additionalProperties: false, required: ['mode', 'title', 'topic', 'groupIds'], properties: {
                mode: {type: 'string', enum: ['discussion', 'chain']}, title: {type: 'string'}, topic: {type: 'string'},
                demo: {type: 'string', enum: ['ic-due-diligence', 'order-review']},
                groupIds: {type: 'array', maxItems: 8, items: {type: 'string'}},
            }},
            (args, service, sessionId, signal) => service.proposeSwarm(sessionId, parseSwarmChoice(args), signal), getService),
    ];
}

function parseSwarmChoice(args: Record<string, unknown>): import('./swarm-actions').SwarmChoice {
    const {mode, groupIds} = args;
    if (args.demo !== undefined) {
        if ((args.demo !== 'ic-due-diligence' && args.demo !== 'order-review') || mode !== 'chain' || !Array.isArray(groupIds) || groupIds.length) {
            throw new FSError('EINVAL', 'Provide chain mode and empty groupIds for a supported demo');
        }
        return {mode, groupIds: [], demo: args.demo, title: requireString(args.title, 'title', 160),
            topic: requireString(args.topic, 'topic', 32_768)};
    }
    if ((mode !== 'discussion' && mode !== 'chain') || !Array.isArray(groupIds)
        || (mode === 'discussion' ? groupIds.length !== 1 : groupIds.length < 2 || groupIds.length > 8))
        throw new FSError('EINVAL', 'Provide one group for a discussion or 2–8 groups for a chain');
    return {mode, groupIds: groupIds.map(id => requireString(id, 'groupId', 128)),
        title: requireString(args.title, 'title', 160), topic: requireString(args.topic, 'topic', 32_768)};
}

function toolDef(
    id: string,
    description: string,
    parameters: Record<string, unknown>,
    run: (args: Record<string, unknown>, service: SuperadminService, sessionId: string, signal: AbortSignal,
        context: Parameters<EffectTool['invoke']>[1]) => Promise<unknown>,
    getService: () => SuperadminService | undefined,
    recoverError?: (error: unknown, code: string) => unknown,
    sideEffect: 'none' | 'local' = 'none',
): EffectTool {
    return {
        replaySafe: id === 'session_batch',
        meta: { id, name: id, description, sideEffect, timeoutMs: id === 'session_batch' ? 600_000 : 30_000, type: 'builtin', enabled: true },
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
                const output = await run(args, service, context.sessionId, context.abortSignal, context);
                context.abortSignal.throwIfAborted();
                if (sideEffect === 'none') {
                    await service.recordBlackboardResult(context.sessionId, id, args, output, context);
                }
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
            project: row.projectName, source: row.projectId === 'root' ? 'superadmin' : row.source}))};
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
