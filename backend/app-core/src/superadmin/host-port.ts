import type { SuperadminHostHealth } from '@nestos/app-contracts/superadmin';

export interface SuperadminHostAccountSummary {
    userId: string;
    active: boolean;
    certificateCount: number;
    superadminView: boolean;
    superadminOperate: boolean;
    revision: number;
}

export interface SuperadminHostBudgetSummary {
    userId: string;
    monthlyTokens: number | null;
    settled: number;
    reserved: number;
    unknown: number;
    remaining: number | null;
    revision: number;
}

export interface SuperadminHostAuditSummary {
    deniedLayer?: string;
    reasonCode?: string;
    time: string;
    event: string;
    operation?: string;
    userId?: string;
    result?: string;
    code?: string;
    operationId?: string;
    durationMs?: number;
    eventId?: string;
    requestId?: string;
    confirmationId?: string;
    sessionId?: string;
    clientId?: string;
    grantId?: string;
    taskId?: string;
    effectId?: string;
    batchId?: string;
    initiatorId?: string;
    confirmedBy?: string;
    targetKind?: string;
    targetScope?: string;
    targetId?: string;
    stage?: string;
    runId?: string;
    scheduleId?: string;
}

export type SuperadminAuditEntry = Omit<SuperadminHostAuditSummary, 'time' | 'userId' | 'eventId' | 'requestId'> & {
    operationId: string;
    stage: string;
    result: string;
    authorizationRevision?: number;
    count?: number;
};

export interface SuperadminHostLimits {
    maxActiveSchedulesPerUser?: number;
    minIntervalMs?: number;
    maxInFlightRuns?: number;
    defaultExecutionTimeoutMs?: number;
    retentionDays?: number;
}

/** Restricted in-process host port injected into each user's runtime. */
export interface SuperadminHostPort {
    readonly actorId: string;
    readonly isAdmin: boolean;
    readonly multiUser: boolean;
    readonly limits?: SuperadminHostLimits;
    health(): Promise<SuperadminHostHealth>;
    authorizationRevision(): number;
    allows(action: 'superadmin.view' | 'superadmin.operate'): boolean;
    subscribePermissions?(listener: () => void): () => void;
    listAccounts?(): Promise<SuperadminHostAccountSummary[]>;
    listModelBudgets?(): Promise<SuperadminHostBudgetSummary[]>;
    readAuditSummary?(filter?: { limit?: number; failuresOnly?: boolean; userId?: string }): Promise<SuperadminHostAuditSummary[]>;
    verifyDelegation?(sessionId: string, delegation: import('../resource-gateway/contracts').ResourceDelegation): Promise<void>;
    recordAudit?(event: SuperadminAuditEntry): void | Promise<void>;
    updateScheduleIndex?(activeCount: number, pendingRuns: number): Promise<void>;
}

export interface DefaultSuperadminHostOptions {
    actorId?: string;
    isAdmin?: boolean;
    multiUser?: boolean;
    runningVersion?: string;
    mode?: string;
    limits?: SuperadminHostLimits;
    allows?: (action: 'superadmin.view' | 'superadmin.operate') => boolean;
}

/** Fallback host port used by single-user hosts and unit tests. */
export function createDefaultSuperadminHostPort(options: DefaultSuperadminHostOptions = {}): SuperadminHostPort {
    const startedAt = Date.now();
    const actorId = options.actorId ?? 'admin';
    const isAdmin = options.isAdmin ?? actorId === 'admin';
    return {
        actorId,
        isAdmin,
        multiUser: options.multiUser ?? false,
        limits: options.limits,
        health: async () => ({
            ready: true,
            mode: options.mode ?? 'standalone',
            version: options.runningVersion,
            uptimeMs: Math.max(0, Date.now() - startedAt),
        }),
        authorizationRevision: () => 0,
        allows: action => options.allows ? options.allows(action) : isAdmin,
    };
}
