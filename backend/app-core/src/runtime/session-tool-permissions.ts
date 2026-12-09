import type {EffectAdapter, EffectExecutionContext, JsonValue, Kernel, SharedStateEntry} from '@nestos/durable-kernel';
import {isPermissionExemptTool, isToolPermission, resolveToolAccess, TOOL_PERMISSION_EFFECT, ToolPermissionCommand, toolPermissionKey,
    type ToolPermissionCheck, type ToolPermissionMode, type ToolPermissionResult, type ToolPermissionRow} from '@nestos/llm-tasks/contracts';
import type {ICommandBus, ToolCommandOption} from '@nestos/llm-session/contracts';
import {permissionError, reportPermission, type ToolPermissionDefaults} from '../configuration/tool-permissions';

type Override = {permission: ToolPermissionMode | null; operationId: string};
type SideEffectLookup = (toolId: string) => string | undefined;
interface Commands {
    commands: ICommandBus;
    sessionId(): string;
    writable?(id: string): Promise<boolean>;
    tools(): Promise<ToolCommandOption[]>;
    toolSideEffect?: SideEffectLookup;
    defaults: ToolPermissionDefaults;
    kernel: Kernel;
}
interface Update {sessionId: string; toolId: string; permission: ToolPermissionMode | null; revision: number | null; operationId: string}

export function sessionToolPermissionEffect(defaults: ToolPermissionDefaults,
    toolSideEffect?: SideEffectLookup): EffectAdapter<ToolPermissionCheck, ToolPermissionResult> {
    return {kind: TOOL_PERMISSION_EFFECT, version: '1', recoveryPolicy: 'idempotent-retry',
        execute: (request, context) => checkPermission(defaults, request, context, toolSideEffect)};
}

async function checkPermission(defaults: ToolPermissionDefaults, {toolId, response}: ToolPermissionCheck,
    context: EffectExecutionContext, toolSideEffect?: SideEffectLookup): Promise<ToolPermissionResult> {
    if (isPermissionExemptTool(toolId)) return outcome(true);
    const key = toolPermissionKey(toolId), store = context.sessionState;
    if (!store) throw permissionError('TOOL_PERMISSION_STORE_UNAVAILABLE');
    const [configured, saved] = await Promise.all([defaults.read([toolId]), store.get<Override>(key)]);
    const {permission, defaultRevision} = configured.get(toolId)!;
    const {access, accessKnown} = resolveToolAccess(toolSideEffect?.(toolId));
    const mode = saved?.value.permission ?? permission ?? 'ask';
    if (!response) {
        if (mode === 'ask') return {outcome: 'ask', revision: saved?.version ?? null, defaultRevision, access, accessKnown};
        return outcome(mode === 'all' || mode === 'read' && access === 'read');
    }
    if (defaultRevision !== response.defaultRevision || access !== response.access) return outcome(false);
    const operationId = JSON.stringify([context.taskId, context.effectId]);
    if (saved?.value.operationId === operationId && saved.value.permission === response.decision)
        return outcome(response.decision === 'all' || access === 'read');
    if (mode !== 'ask' || (saved?.version ?? null) !== response.revision) return outcome(false);
    if (response.decision === 'approved') return outcome(true);
    return rememberPermission(context, key, response, operationId, access);
}

async function rememberPermission(context: EffectExecutionContext, key: string, response: NonNullable<ToolPermissionCheck['response']>,
    operationId: string, access: 'read' | 'write'): Promise<ToolPermissionResult> {
    const start = Date.now();
    if (response.decision !== 'read' && response.decision !== 'all') return outcome(false);
    try {
        const entry = await context.sessionState?.setIfRunning?.(key, {permission: response.decision, operationId}, response.revision, 'latest');
        if (!entry) throw permissionError('TOOL_PERMISSION_WRITE_HELD');
        reportPermission('tool.approval.remember', operationId, start, undefined, context.sessionId);
        return outcome(response.decision === 'all' || access === 'read');
    } catch (error) {
        reportPermission('tool.approval.remember', operationId, start, error, context.sessionId);
        throw error;
    }
}

function outcome(allowed: boolean): ToolPermissionResult {return {outcome: allowed ? 'allow' : 'deny'};}

export function registerSessionToolPermissions(options: Commands) {
    const list = options.commands.register(ToolPermissionCommand.List, args => {
        const id = (args as {sessionId?: string} | undefined)?.sessionId;
        return permissionRows(options, assertSession(options, id));
    });
    const set = options.commands.register(ToolPermissionCommand.Set, args => saveOverride(options, args as Update));
    return {dispose() {list.dispose(); set.dispose();}};
}

function assertSession(o: Commands, expected?: string): string {
    const id = o.sessionId();
    if (!id || id !== expected) throw permissionError('TOOL_PERMISSION_SESSION_CHANGED');
    return id;
}

async function permissionRows(o: Commands, sessionId: string): Promise<ToolPermissionRow[]> {
    const [session, allTools] = await Promise.all([o.kernel.inspectSession(sessionId), o.tools()]);
    const tools = allTools.filter(tool => !isPermissionExemptTool(tool.id));
    const [defaults, entries] = await Promise.all([
        o.defaults.read(tools.map(tool => tool.id)), Promise.all(tools.map(tool => session.getShared(toolPermissionKey(tool.id)))),
    ]);
    return tools.map(({id, name}, index) => ({
        id, name, ...defaults.get(id)!, ...resolveToolAccess(o.toolSideEffect?.(id)), ...overrideFields(entries[index]),
    }));
}

function overrideFields(entry: SharedStateEntry<JsonValue> | undefined): Pick<ToolPermissionRow, 'override' | 'revision'> {
    const permission = (entry?.value as Override | undefined)?.permission;
    return {revision: entry?.version ?? null, ...(isToolPermission(permission) ? {override: permission} : {})};
}

async function saveOverride(o: Commands, input: Update): Promise<ReturnType<typeof overrideFields>> {
    const started = Date.now(), sessionId = assertSession(o, input?.sessionId);
    try {
        const {toolId, permission, revision, operationId} = input;
        if (!operationId || !toolId || permission !== null && !isToolPermission(permission)
            || revision !== null && (!Number.isSafeInteger(revision) || revision < 1)) throw permissionError('TOOL_PERMISSION_INVALID');
        if (isPermissionExemptTool(toolId)) throw permissionError('TOOL_PERMISSION_EXEMPT');
        const [tools, writable] = await Promise.all([o.tools(), o.writable?.(sessionId)]);
        if (writable === false) throw permissionError('SESSION_READ_ONLY');
        if (!tools.some(tool => tool.id === toolId)) throw permissionError('TOOL_PERMISSION_INVALID');
        const session = await o.kernel.openSession(assertSession(o, sessionId)), key = toolPermissionKey(toolId);
        const current = await session.getShared<Override>(key);
        const value = {permission, operationId};
        const saved = current?.value.operationId === operationId && current.value.permission === permission ? current
            : await session.setShared(key, value, {expectedVersion: revision, history: 'latest'});
        reportPermission('tool.session.save', operationId, started, undefined, sessionId);
        return overrideFields(saved);
    } catch (error) {
        reportPermission('tool.session.save', input.operationId, started, error, sessionId);
        throw error;
    }
}
