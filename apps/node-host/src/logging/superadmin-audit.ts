import {randomUUID} from 'node:crypto';
import type {SuperadminAuditEntry, SuperadminHostAuditSummary} from '@nestos/app-core';
import type {AuditPort} from './audit-log';
import {readRecentAudit} from './auth-activity';

const events = new Set(['mcp.operation', 'mcp.grant', 'mcp.binding', 'mcp.disclosure', 'mcp.request', 'mcp.delegation', 'auth.accepted', 'auth.rejected', 'auth.account.change', 'module.access.denied', 'user.modules.change',
    'superadmin.authorization', 'superadmin.session', 'superadmin.proposal', 'superadmin.confirmation', 'superadmin.item', 'superadmin.tool',
    'superadmin.schedule', 'superadmin.dispatch', 'superadmin.schedule.restore.failed']);
const fields = ['eventId', 'event', 'time', 'operation', 'operationId', 'requestId', 'confirmationId', 'sessionId',
    'userId', 'clientId', 'grantId', 'deniedLayer', 'reasonCode', 'taskId', 'effectId', 'batchId', 'initiatorId', 'confirmedBy', 'targetKind', 'targetScope', 'targetId', 'stage', 'result', 'code', 'runId', 'scheduleId'] as const;

export function superadminAuditWriter(audit: AuditPort, userId: string) {
    return async (entry: SuperadminAuditEntry): Promise<void> => {
        const event = {...entry, userId, eventId: randomUUID()};
        if (audit.writeBusiness) await audit.writeBusiness(event);
        else audit.write(event);
    };
}

export function readSuperadminAudit(file: string, filter: {limit?: number; failuresOnly?: boolean; userId?: string} = {}) {
    const maximum = Math.min(100, Math.max(1, filter.limit ?? 100));
    return readRecentAudit<SuperadminHostAuditSummary>(file, line => project(line, filter), maximum);
}

function project(line: string, filter: {failuresOnly?: boolean; userId?: string}): SuperadminHostAuditSummary | undefined {
    if (!line || line.length > 8192) return;
    try {
        const value = JSON.parse(line);
        if (!events.has(value?.event) || typeof value.time !== 'string') return;
        if (filter.userId && value.userId !== filter.userId) return;
        if (filter.failuresOnly && !['failed', 'failure', 'conflict', 'unknown', 'partial'].includes(value.result)) return;
        return {...Object.fromEntries(fields.flatMap(key => typeof value[key] === 'string' && value[key].length <= 512
            ? [[key, value[key]]] : [])), durationMs: Number.isFinite(value.durationMs) ? value.durationMs : undefined} as SuperadminHostAuditSummary;
    } catch { return; }
}
