import {createModuleLogger, randomUUID} from '@nestos/common';
import type {ResourceRef} from '@nestos/app-contracts/superadmin';
import type {SuperadminAuditEntry, SuperadminHostPort} from './host-port';

const log = createModuleLogger('superadmin-audit');

export async function recordSuperadminAudit(host: SuperadminHostPort, event: SuperadminAuditEntry): Promise<void> {
    try { await host.recordAudit?.({...event, operation: safeId(event.operation), sessionId: safeId(event.sessionId),
        confirmationId: safeId(event.confirmationId), targetId: safeId(event.targetId),
        targetScope: safeId(event.targetScope), targetKind: safeId(event.targetKind),
        code: event.code === undefined ? undefined : auditErrorCode({code: event.code})}); }
    catch {
        log.error('Superadmin audit write failed', {operation: event.operation, operationId: event.operationId,
            stage: event.stage, result: 'failure', code: 'SUPERADMIN_AUDIT_WRITE_FAILED', durationMs: event.durationMs});
    }
}

function safeId(value?: string): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9_:@./-]{1,256}$/.test(value) ? value : undefined;
}

export function auditTarget(target?: ResourceRef) {
    return target ? {targetKind: target.kind, targetScope: target.scope, targetId: target.id} : {};
}

export function auditErrorCode(error: unknown): string {
    const value = error as {code?: unknown; remoteCode?: unknown} | null;
    const code = value?.remoteCode ?? value?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'SUPERADMIN_OPERATION_FAILED';
}

export async function auditSessionChange<T>(host: SuperadminHostPort, action: string, sessionId: string | undefined,
    work: () => Promise<T>, resultSessionId?: (value: T) => string): Promise<T> {
    const operationId = randomUUID(), started = Date.now();
    const report = (result: string, code?: string) => recordSuperadminAudit(host, {event: 'superadmin.session',
        operation: action, operationId, sessionId, stage: 'commit', result, code, durationMs: Date.now() - started});
    try {
        const result = await work();
        sessionId = resultSessionId?.(result) ?? sessionId;
        await report('success');
        return result;
    } catch (error) {
        await report('failure', auditErrorCode(error));
        throw error;
    }
}
