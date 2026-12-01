import { createModuleLogger, diagnosticContext, randomUUID } from '@nestos/common';
import type { KernelAdaptersRuntimeOptions } from '@nestos/kernel-adapters';
import { FSError } from '@nestos/vfs-core';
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

const log = createModuleLogger('superadmin-tools');

export const SUPERADMIN_READ_TOOL_IDS = [
    'superadmin_list_resources',
    'superadmin_inspect_resource',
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
    'model-connection', 'model-budget', 'schedule', 'run', 'agent', 'flow', 'audit',
] as const satisfies readonly SuperadminResourceKind[];

const ACTION_NAMES = [
    'session.create', 'session.stop', 'schedule.create', 'schedule.pause', 'schedule.resume',
    'schedule.cancel', 'schedule.run_now', 'run.reconcile', 'run.cancel', 'run.abandon', 'kanban.pause', 'kanban.resume',
] as const satisfies readonly SuperadminActionName[];

const RESOURCE_KIND_SET = new Set<string>(RESOURCE_KINDS);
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
            path: { type: 'string' },
            mountId: { type: 'string' },
            revision: { type: 'string' },
        },
    };

    return [
        toolDef(
            'superadmin_list_resources',
            'List authorized httpd resources, projects, Cells nodes, schedules, or runs with structured filters.',
            {
                type: 'object',
                additionalProperties: false,
                properties: {
                    kind: { type: 'string', enum: [...RESOURCE_KINDS] },
                    projectId: { type: 'string' },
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
            async (args, svc) => svc.listResources(parseResourceQuery(args)),
            getService,
        ),
        toolDef(
            'superadmin_inspect_resource',
            'Inspect authorized metadata, status, and revisions of a single resource reference.',
            {
                type: 'object',
                additionalProperties: false,
                required: ['ref'],
                properties: { ref: refProps },
            },
            async (args, svc) => svc.inspectResource(parseRef(args.ref)),
            getService,
        ),
        toolDef(
            'superadmin_read_project_file',
            'Read a bounded read-only slice of a non-sensitive file inside an authorized local or Cells project.',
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
            async (args, svc) => svc.readProjectFile({
                projectRef: parseRef(args.projectRef),
                path: requireString(args.path, 'path', 512),
                maxBytes: optionalInt(args.maxBytes, 'maxBytes', 1, 131072),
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
            'Create a pending human confirmation request for a state-changing superadmin action (never executes directly).',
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
    run: (args: Record<string, unknown>, service: SuperadminService, sessionId: string) => Promise<unknown>,
    getService: () => SuperadminService | undefined,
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
                const output = await run(args, service, context.sessionId);
                context.abortSignal.throwIfAborted();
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
                log.warn('superadmin.tool.failed', {
                    ...diagnosticContext(),
                    operation: id,
                    operationId,
                    sessionId: context.sessionId,
                    stage: 'execute',
                    result: 'failure',
                    code: (error as { remoteCode?: string; code?: string })?.remoteCode ?? (error as { code?: string })?.code ?? 'SUPERADMIN_TOOL_FAILED',
                    durationMs: Date.now() - started,
                });
                throw error;
            }
        },
    };
}

function parseRef(raw: unknown): ResourceRef {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new FSError('EINVAL', 'Invalid resource reference');
    const obj = raw as Record<string, unknown>;
    return {
        kind: requireEnum(obj.kind, RESOURCE_KIND_SET, 'ref.kind') as SuperadminResourceKind,
        scope: requireString(obj.scope, 'ref.scope', 160),
        id: requireString(obj.id, 'ref.id', 200),
        path: optionalString(obj.path, 'ref.path', 512),
        mountId: optionalString(obj.mountId, 'ref.mountId', 160),
        revision: optionalString(obj.revision, 'ref.revision', 160),
    };
}

function parseResourceQuery(args: Record<string, unknown>): SuperadminResourceQuery {
    return {
        kind: optionalEnum(args.kind, RESOURCE_KIND_SET, 'kind') as SuperadminResourceKind | undefined,
        projectId: optionalString(args.projectId, 'projectId', 160),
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
