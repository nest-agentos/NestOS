import { createModuleLogger, diagnosticContext, randomUUID } from '@nestos/common';
import { FSError } from '@nestos/vfs-core';
import type { ResourceRef, SuperadminCapabilitySummary } from '@nestos/app-contracts/superadmin';
import type { UserModuleAction } from '@nestos/app-contracts/user-permissions';
import type { SuperadminHostPort } from './host-port';
import {recordSuperadminAudit} from './audit';

const log = createModuleLogger('superadmin-auth');

export type SuperadminCapabilityKind = 'view' | 'operate' | 'admin-host';

export interface AuthorizationCheckRequest {
    capability: SuperadminCapabilityKind;
    sessionId?: string;
    ownerId?: string;
    target?: ResourceRef;
    operation?: string;
}

export interface AuthorizationDecision {
    allowed: boolean;
    revision: number;
    code?: string;
    reason?: string;
}

export interface SuperadminAuthorizerOptions {
    hostPort: SuperadminHostPort;
    moduleAuthorization?: (action: UserModuleAction, resourceId?: string) => void;
    ownsSession?: (sessionId: string, actorId: string) => Promise<boolean>;
}

/** Real-time server-side authorization evaluator for superadmin views, tools, and schedules. */
export class SuperadminAuthorizer {
    constructor(private readonly options: SuperadminAuthorizerOptions) {}

    capabilities(): SuperadminCapabilitySummary {
        const view = this.evaluateGate('view');
        const operate = view.allowed ? this.evaluateGate('operate') : { allowed: false, code: view.code, reason: view.reason };
        return {
            canView: view.allowed,
            canOperate: operate.allowed,
            isAdmin: this.options.hostPort.isAdmin,
            authorizationRevision: this.options.hostPort.authorizationRevision(),
            ...(view.reason ? { reason: view.reason } : operate.reason ? { reason: operate.reason } : {}),
        };
    }

    async authorize(request: AuthorizationCheckRequest): Promise<AuthorizationDecision> {
        const revision = this.options.hostPort.authorizationRevision();
        const gate = this.evaluateGate(request.capability);
        if (!gate.allowed) return { ...gate, revision };
        const scope = request.target?.scope;
        if (scope && (scope.startsWith('user:') || scope.startsWith('local:'))
            && scope.slice(scope.indexOf(':') + 1) !== this.options.hostPort.actorId) {
            return {allowed: false, revision, code: 'SUPERADMIN_SCOPE_DENIED', reason: 'Resource belongs to another user scope'};
        }
        if (request.ownerId && request.ownerId !== this.options.hostPort.actorId && !this.options.hostPort.isAdmin) {
            return { allowed: false, revision, code: 'SUPERADMIN_SCOPE_DENIED', reason: 'Resource belongs to another user' };
        }
        if (request.sessionId) {
            const owned = await this.options.ownsSession?.(request.sessionId, this.options.hostPort.actorId) ?? false;
            if (!owned) {
                return { allowed: false, revision, code: 'SUPERADMIN_SESSION_REQUIRED', reason: 'A bound superadmin session is required' };
            }
        }
        return { allowed: true, revision };
    }

    async require(request: AuthorizationCheckRequest): Promise<number> {
        const started = Date.now();
        const decision = await this.authorize(request);
        if (decision.allowed) return decision.revision;
        const operationId = randomUUID();
        log.warn('superadmin.authorize.denied', {
            ...diagnosticContext(),
            operation: request.operation ?? `superadmin.${request.capability}`,
            operationId,
            stage: 'authorize',
            result: 'failure',
            code: decision.code ?? 'SUPERADMIN_ACCESS_DENIED',
            actorId: this.options.hostPort.actorId,
            sessionId: request.sessionId,
            durationMs: Date.now() - started,
        });
        await recordSuperadminAudit(this.options.hostPort, {event: 'superadmin.authorization', operationId,
            operation: request.operation ?? `superadmin.${request.capability}`, stage: 'authorize',
            result: 'failure', code: decision.code ?? 'SUPERADMIN_ACCESS_DENIED', sessionId: request.sessionId,
            authorizationRevision: decision.revision, durationMs: Date.now() - started});
        throw Object.assign(
            new FSError('EACCES', decision.reason ?? 'Superadmin permission denied'),
            { remoteCode: decision.code ?? 'SUPERADMIN_ACCESS_DENIED' },
        );
    }

    private evaluateGate(capability: SuperadminCapabilityKind): { allowed: boolean; code?: string; reason?: string } {
        if (capability === 'admin-host' && !this.options.hostPort.isAdmin) {
            return { allowed: false, code: 'SUPERADMIN_ADMIN_REQUIRED', reason: 'Host administrator role is required' };
        }
        const action: 'superadmin.view' | 'superadmin.operate' = capability === 'view' ? 'superadmin.view' : 'superadmin.operate';
        if (!this.options.hostPort.allows(action)) {
            return { allowed: false, code: 'SUPERADMIN_PERMISSION_DENIED', reason: `Missing ${action} permission` };
        }
        if (capability !== 'view' && !this.options.hostPort.allows('superadmin.view')) {
            return { allowed: false, code: 'SUPERADMIN_PERMISSION_DENIED', reason: 'Missing superadmin.view permission' };
        }
        try {
            this.options.moduleAuthorization?.(action);
        } catch (error) {
            const code = (error as { remoteCode?: string; code?: string }).remoteCode ?? 'MODULE_ACCESS_DENIED';
            return { allowed: false, code, reason: error instanceof Error ? error.message : 'Module permission denied' };
        }
        return { allowed: true };
    }
}
