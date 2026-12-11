export const HOST_EXTENSIONS_ENDPOINT = '/api/host-extensions';
export interface HostExtensionPage { id: string; title: string }
export interface HostExtensionView {
    id: string; title: string; version: string; sha256: string; pages: HostExtensionPage[];
    state: 'disabled' | 'enabled' | 'removing'; ready: boolean; code?: string;
}
export type HostExtensionAction = 'enable' | 'disable' | 'remove';
export interface HostExtensionReceipt {
    operationId: string; id: string; action: HostExtensionAction | 'import';
    result: 'succeeded' | 'failed'; code: string;
}
export interface HostExtensionAdmin {
    audit?(filter: {ip?: string; source?: string}, signal: AbortSignal): Promise<HostAuditRecord[]>;
    list(signal: AbortSignal): Promise<HostExtensionView[]>;
    install(bundle: File, operationId: string, signal: AbortSignal): Promise<HostExtensionReceipt>;
    control(id: string, action: HostExtensionAction, operationId: string, signal: AbortSignal): Promise<HostExtensionReceipt>;
    invoke(id: string, method: 'GET' | 'POST', resource: string, input: unknown, signal: AbortSignal): Promise<unknown>;
}

export const HOST_AUDIT_ENDPOINT = '/api/user-permissions/audit';
export interface HostAuditRecord {
    time: string; event: string; ip?: string; account?: string; target?: string;
    operation?: string; stage?: string; result?: string; code?: string; operationId?: string; durationMs?: number;
}
