export const CODEMCP_SETTINGS = '/api/settings/codemcp';

export interface CodeMcpProject {projectId: string; source: string; revision: number; enabled: number}
export interface CodeMcpCredential {id: string; projectId: string; userId: string; expiresAt: number; revoked: number}
export interface CodeMcpFeature {enabled: boolean; revision: number}
export interface CodeMcpSettings {
    endpoint: string; sources: string[]; projects: CodeMcpProject[]; credentials: CodeMcpCredential[]; users: string[];
    feature: CodeMcpFeature; vmm: CodeMcpVmmView;
}
export type CodeMcpVmmAction = 'start' | 'stop' | 'restart';
export interface CodeMcpVmmCommand {operationId: string; action: CodeMcpVmmAction}
export interface CodeMcpVmmReceipt extends CodeMcpVmmCommand {
    state: 'running' | 'succeeded' | 'failed' | 'unknown';
    code: string;
    startedAt: number;
    finishedAt?: number;
}
export interface CodeMcpVmmView {
    state: 'active' | 'inactive' | 'activating' | 'deactivating' | 'failed' | 'unavailable';
    canControl: boolean;
    code?: string;
    busy: boolean;
    operation?: CodeMcpVmmReceipt;
}
export interface CodeMcpAuditEvent {sequence: number; ip: string; userId: string; projectId: string; operation: string; stage: string; result: string; code: string; durationMs: number; time: number; requestId: string}
export interface CodeMcpAuditPage {groups: {ip: string; recent: CodeMcpAuditEvent[]}[]; next?: number; water: number}
export interface CodeMcpAuditFilter {ip?: string; projectId?: string; result?: string; from?: number; to?: number; before?: number; water?: number}
export type CodeMcpCommand = {operationId: string} & (
    {action: 'feature'; expectedRevision: number; enabled: boolean}
    | {action: 'bind'; projectId: string; source: string; expectedRevision: number; enabled: boolean}
    | {action: 'issue'; projectId: string; userId: string; expectedRevision: number; expiresInDays?: number}
    | {action: 'revoke'; id: string});
export interface CodeMcpReceipt {operationId: string; id?: string; revision?: number; token?: string; replayed?: boolean}
export interface CodeMcpAdmin {
    settings(signal: AbortSignal): Promise<CodeMcpSettings>;
    audit(filter: CodeMcpAuditFilter, signal: AbortSignal): Promise<CodeMcpAuditPage>;
    command(command: CodeMcpCommand, signal: AbortSignal): Promise<CodeMcpReceipt>;
    vmm(operationId: string | undefined, signal: AbortSignal): Promise<CodeMcpVmmView>;
    controlVmm(command: CodeMcpVmmCommand, signal: AbortSignal): Promise<CodeMcpVmmReceipt>;
}
