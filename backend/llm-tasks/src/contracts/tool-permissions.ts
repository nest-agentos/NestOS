export type ToolAccess = 'read' | 'write';
export type ToolPermissionMode = 'deny' | 'ask' | 'read' | 'all';
export type ToolApprovalDecision = 'rejected' | 'approved' | 'read' | 'all';

/** Built-in session coordination and metadata tools exempt from user approval per harness consensus. */
export const PERMISSION_EXEMPT_TOOL_IDS: ReadonlySet<string> = new Set([
    'AskUserQuestion',
    'EnterPlanMode',
    'ExitPlanMode',
    'TaskCreate',
    'TaskGet',
    'TaskList',
    'TaskUpdate',
    'TaskOutput',
    'TaskStop',
    'ToolSearch',
    'Skill',
    'read_skill_resource',
]);

export function isPermissionExemptTool(toolId: string): boolean {
    return PERMISSION_EXEMPT_TOOL_IDS.has(toolId);
}

/** Resolve tool read/write classification; unclassified tools default to write. */
export function resolveToolAccess(sideEffect?: string): { access: ToolAccess; accessKnown: boolean } {
    if (sideEffect === 'none') return { access: 'read', accessKnown: true };
    if (sideEffect === 'local' || sideEffect === 'external') return { access: 'write', accessKnown: true };
    return { access: 'write', accessKnown: false };
}

export interface ToolPermissionDefault {
    /** Null indicates the user has not configured a global default (falls back to ask). */
    permission: ToolPermissionMode | null;
    access?: ToolAccess;
    accessKnown?: boolean;
    exempt?: boolean;
    defaultRevision: number;
}
export interface ToolPermissionRow extends ToolPermissionDefault {
    id: string;
    name: string;
    override?: ToolPermissionMode;
    revision: number | null;
}
export interface ToolPermissionCheck {
    toolId: string;
    response?: { decision: Exclude<ToolApprovalDecision, 'rejected'>; revision: number | null; defaultRevision: number; access?: ToolAccess };
}
export type ToolPermissionResult =
    | { outcome: 'allow' | 'deny' }
    | { outcome: 'ask'; revision: number | null; defaultRevision: number; access: ToolAccess; accessKnown?: boolean };

export const TOOL_PERMISSION_EFFECT = 'llm.tool-permission';
export const ToolPermissionCommand = {
    List: 'session.tool-permissions.list',
    Set: 'session.tool-permissions.set',
} as const;
export const toolPermissionKey = (id: string) => `llm.tool-permissions/${encodeURIComponent(id)}`;

export function isToolPermission(value: unknown): value is ToolPermissionMode {
    return value === 'deny' || value === 'ask' || value === 'read' || value === 'all';
}
