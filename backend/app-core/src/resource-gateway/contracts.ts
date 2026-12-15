import type {UserModuleAction} from '@nestos/app-contracts/user-permissions';
import type {ApplicationRuntime} from '../runtime/create-application-runtime';

/** Constructed by the authenticated host. Never merge request arguments into this object. */
export interface ResourceContext {
    readonly runtime: ApplicationRuntime;
    readonly userId: string;
    readonly clientId: string;
    readonly grantId: string;
    readonly sessionId: string;
    readonly branch: string;
    readonly revision: number;
    readonly filesRevision?: number;
    readonly signal: AbortSignal;
    readonly disclosure?: 'metadata' | 'sensitive';
    retainTask?(): Promise<{signal: AbortSignal; verify(): Promise<void>; dispose(): void}>;
    readonly scopes: readonly string[];
    auditChild?(operationId: string, batchId: string, childSessionId: string): Promise<void>;
    verify(): Promise<void>;
    require(action: UserModuleAction, id?: string): void;
}

export interface ResourceRead {
    method: 'fs_list' | 'fs_stat' | 'fs_read' | 'fs_query';
    path: string;
    view?: 'active' | 'archived' | 'all';
    offset: number;
    limit: number;
}

export type ArchiveAction = 'mail.archive' | 'session.archive' | 'swarm.archive';
export type ArchiveScope = `${ArchiveAction}.propose`;

/** Persisted with the human confirmation and covered by its digest. */
export interface ResourceDelegation {
    grantId: string;
    clientId: string;
    operationId: string;
    branch: string;
    scope: 'mail.trash.propose' | 'mail.delete.propose' | ArchiveScope;
}

export function deny(code = 'RESOURCE_ACCESS_DENIED'): never {
    throw Object.assign(new Error(code), {code});
}

export function requireScope(context: ResourceContext, scope: string): void {
    if (!context.scopes.includes(scope)) deny();
}
