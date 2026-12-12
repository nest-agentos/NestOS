import { componentOrder, edgeIndex } from './graph';
import { flowTemplateReferences, renderFlowTemplate, type FlowTemplateContext } from '../contracts';
import type { DagNodeDefinition, DagRunSpec, FlowVariables, JsonValue } from '../contracts';
import { extractNodeOutput } from '@nestos/llm-tasks';

export interface VariableCommit { taskId: string; nodeId: string; scope: string; updates: Record<string, JsonValue> }
export interface VariableCheckpoint {
    initial: Record<string, Record<string, JsonValue>>;
    commits: VariableCommit[];
    snapshots: Record<string, FlowTemplateContext>;
}
export function variableScope(spec: DagRunSpec, id: string): string {
    return Object.keys(spec.variableScopes ?? {}).filter(prefix => id.startsWith(prefix)).sort((a, b) => b.length - a.length)[0] ?? '';
}
export function variableDefinitions(spec: DagRunSpec, id: string): FlowVariables {
    const scope = variableScope(spec, id);
    return scope ? spec.variableScopes![scope] : spec.variables ?? {};
}
export function assertVariableValue(name: string, value: unknown, definitions: FlowVariables): asserts value is JsonValue {
    const declaration = definitions[name];
    if (!declaration || ['__proto__', 'prototype', 'constructor'].includes(name)) throw new Error(`Undeclared Flow variable: ${name}`);
    if (value === undefined || (declaration.type !== 'json' && typeof value !== declaration.type)
        || (typeof value === 'number' && !Number.isFinite(value))) throw new Error(`Invalid Flow variable value: ${name} (${declaration.type})`);
}
export function initializeVariables(definitions: FlowVariables, context: FlowTemplateContext): Record<string, JsonValue> {
    return Object.fromEntries(Object.entries(definitions).map(([name, declaration]) => {
        const value = renderFlowTemplate(declaration.initial, context);
        assertVariableValue(name, value, definitions);
        return [name, value];
    }));
}
export function assignmentUpdates(assign: Record<string, JsonValue> | undefined, output: unknown, context: FlowTemplateContext, definitions: FlowVariables): Record<string, JsonValue> {
    return Object.fromEntries(Object.entries(assign ?? {}).map(([name, expression]) => {
        const value = renderFlowTemplate(expression, { ...context, output });
        assertVariableValue(name, value, definitions);
        return [name, value];
    }));
}

/** Checkpointed writes are keyed by task identity; retry removes superseded tasks. */
export class FlowVariableStore {
    readonly state: VariableCheckpoint;
    constructor(private spec: DagRunSpec, saved?: VariableCheckpoint) {
        this.state = structuredClone(saved ?? { initial: {}, commits: [], snapshots: {} });
    }
    retry(sourceTaskId: string, retryTaskId: string): void {
        this.state.commits = this.state.commits.filter(entry => entry.taskId !== sourceTaskId);
        const source = this.state.snapshots[sourceTaskId];
        if (source) this.state.snapshots[retryTaskId] ??= structuredClone(source);
    }
    pruneInstances(instances: ReadonlyMap<string, readonly {id: string}[]>): void {
        if (!this.state.commits.length && !Object.keys(this.state.snapshots).length) return;
        const active = new Set<string>();
        for (const handles of instances.values()) for (const handle of handles) active.add(handle.id);
        this.prune(active);
    }
    prune(active: Set<string>): void {
        this.state.commits = this.state.commits.filter(entry => active.has(entry.taskId));
        for (const taskId of Object.keys(this.state.snapshots)) if (!active.has(taskId)) delete this.state.snapshots[taskId];
    }
    snapshot(node: DagNodeDefinition, context: FlowTemplateContext): FlowTemplateContext {
        const definitions = variableDefinitions(this.spec, node.id), scope = variableScope(this.spec, node.id);
        const uses = nodeUsesVariables(node, definitions);
        if (!uses) return context;
        this.state.initial[scope] ??= initializeVariables(definitions, context);
        const vars = { ...this.state.initial[scope] };
        for (const entry of this.state.commits) if (entry.scope === scope) Object.assign(vars, entry.updates);
        return { ...context, vars: structuredClone(vars) };
    }
    remember(taskId: string, node: DagNodeDefinition, context: FlowTemplateContext): void {
        const snapshot = assignmentContext(node.assign, context);
        if (Object.keys(snapshot).length) this.state.snapshots[taskId] = snapshot;
        else delete this.state.snapshots[taskId];
    }
    commit(node: DagNodeDefinition, taskId: string, output: unknown): void {
        if (!node.assign && !(node.plugin === 'builtin.route' && node.pluginVersion === '2.0.0')) return;
        if (this.state.commits.some(entry => entry.taskId === taskId)) return;
        const definitions = variableDefinitions(this.spec, node.id), context = this.state.snapshots[taskId] ?? {};
        const raw = extractNodeOutput(output, 'result');
        const value = node.plugin === 'builtin.agent' && typeof raw === 'string' && flowTemplateReferences(node.assign).some(ref => ref.root === 'output' && ref.path.length)
            ? JSON.parse(raw) : raw;
        const updates = assignmentUpdates(node.assign, value, context, definitions);
        if (node.plugin === 'builtin.route' && node.pluginVersion === '2.0.0' && value && typeof value === 'object' && 'vars' in value) {
            for (const [name, item] of Object.entries(value.vars as Record<string, unknown>).filter(([key]) => nodeAccess(node, definitions).write.has(key))) {
                assertVariableValue(name, item, definitions); updates[name] = item;
            }
        }
        if (Object.keys(updates).length) this.state.commits.push({ nodeId: node.id, taskId, scope: variableScope(this.spec, node.id), updates });
    }
}

/** Only deferred assignments need invocation data after their Task has been submitted. */
function assignmentContext(assign: DagNodeDefinition['assign'], context: FlowTemplateContext): FlowTemplateContext {
    const snapshot: Record<string, unknown> = {};
    for (const reference of flowTemplateReferences(assign)) {
        if (reference.root === 'output') continue;
        const source = context[reference.root as keyof FlowTemplateContext];
        const joined = reference.path.join('.');
        const path = reference.root === 'param' && source && typeof source === 'object' && Object.hasOwn(source, joined)
            ? [joined] : reference.path;
        const value = retainReference(snapshot[reference.root], source, path);
        if (value !== undefined) snapshot[reference.root] = value;
    }
    return snapshot as FlowTemplateContext;
}

/** Intermediate arrays are keyed views; selecting a whole value still preserves its JSON type. */
function retainReference(target: unknown, source: unknown, path: string[]): unknown {
    if (!path.length) return structuredClone(source);
    const [key, ...remaining] = path;
    if (['__proto__', 'constructor', 'prototype'].includes(key)
        || !source || typeof source !== 'object' || !Object.hasOwn(source, key)) return target;
    const result = target && typeof target === 'object' ? target as Record<string, unknown> : {};
    result[key] = retainReference(result[key], (source as Record<string, unknown>)[key], remaining);
    return result;
}

/** Shared variables require explicit ordering; disjoint parallel writes remain legal. */
export function validateVariableGraph(spec: DagRunSpec): void {
    for (const definitions of [spec.variables ?? {}, ...Object.values(spec.variableScopes ?? {})]) validateDeclarations(definitions);
    const groups = new Map<string, Access[]>();
    for (const node of spec.nodes) {
        const scope = variableScope(spec, node.id);
        const {read, write} = nodeAccess(node, scope ? spec.variableScopes![scope] : spec.variables ?? {});
        for (const key of new Set([...read, ...write])) {
            const name = JSON.stringify([scope, key]), members = groups.get(name) ?? [];
            members.push({id: node.id, writer: write.has(key)});
            groups.set(name, members);
        }
    }
    const shared = [...groups.values()].filter(group => group.length > 1 && group.some(node => node.writer));
    if (!shared.length) return;
    const order = componentOrder(spec.nodes, spec.edges);
    const outgoing = edgeIndex(spec.edges, 'from'), incoming = edgeIndex(spec.edges, 'to');
    for (const group of shared) {
        const byComponent = new Map<number, Access>();
        for (const access of group) {
            const component = order.get(access.id)!;
            if (access.writer || !byComponent.has(component)) byComponent.set(component, access);
        }
        const accesses = [...byComponent.values()].sort((a, b) => order.get(b.id)! - order.get(a.id)!);
        checkOrder(accesses, outgoing, order, 'to');
        checkOrder(accesses.reverse(), incoming, order, 'from');
    }
}

interface Access { id: string; writer: boolean }

/** In topological order every access must be reachable from the nearest prior writer.
 * Reverse traversal checks the next writer. Other writers follow by transitivity. */
function checkOrder(group: Access[], edges: Map<string, DagRunSpec['edges']>, order: Map<string, number>, key: 'to' | 'from'): void {
    let start = group.findIndex(access => access.writer);
    while (start >= 0 && start + 1 < group.length) {
        let end = start + 1;
        while (end + 1 < group.length && !group[end].writer) end++;
        const source = group[start].id;
        const visited = reachable(source, group[end].id, edges, order, key);
        for (let i = start + 1; i <= end; ++i) {
            const target = group[i].id;
            if (!visited.has(target)) throw new Error(`Unordered Flow variable access: ${source}, ${target}; add an explicit dependency`);
        }
        start = end;
    }
}

function reachable(source: string, last: string, edges: Map<string, DagRunSpec['edges']>, order: Map<string, number>, key: 'to' | 'from'): Set<string> {
    const bound = order.get(last)!, seen = new Set([source]), pending = [source];
    while (pending.length) {
        for (const edge of edges.get(pending.pop()!) ?? []) {
            const id = edge[key], position = order.get(id)!;
            if (seen.has(id) || (key === 'to' ? position < bound : position > bound)) continue;
            seen.add(id);
            pending.push(id);
        }
    }
    return seen;
}

function validateDeclarations(definitions: FlowVariables): void {
    for (const [key, value] of Object.entries(definitions)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error(`Invalid Flow variable name: ${key}`);
        if (!value || !['string', 'number', 'boolean', 'json'].includes(value.type) || !Object.hasOwn(value, 'initial')) throw new Error(`Invalid Flow variable declaration: ${key}`);
        if (flowTemplateReferences(value.initial).some(ref => !['param', 'input'].includes(ref.root))) throw new Error(`Variable initial values may reference only param or input: ${key}`);
        if (!flowTemplateReferences(value.initial).length) assertVariableValue(key, value.initial, definitions);
    }
}
function nodeAccess(node: DagNodeDefinition, definitions: FlowVariables) {
    assertAssignments(node.assign);
    const refs = flowTemplateReferences([node.config, node.inputs, node.assign]);
    const read = new Set(refs.filter(ref => ref.root === 'vars').map(ref => ref.path[0]));
    const write = new Set(Object.keys(node.assign ?? {}));
    const config = node.config as import('../contracts').DispatchConfig;
    if (node.plugin === 'builtin.route' && node.pluginVersion === '2.0.0') {
        const batchWrites = new Set<string>();
        for (const branch of config.branches) for (const key of Object.keys(branch.assign ?? {})) {
            if (config.mode === 'multicast' && batchWrites.has(key)) throw new Error(`Concurrent variable assignment: ${key}`);
            batchWrites.add(key);
        }
        for (const branch of [...config.branches, ...(config.revision?.invocation ? [config.revision.invocation] : [])]) {
            assertAssignments(branch.assign);
            for (const key of Object.keys(branch.assign ?? {})) write.add(key);
        }
    }
    for (const key of [...read, ...write]) if (!Object.hasOwn(definitions, key)) throw new Error(`Undeclared Flow variable: ${node.id}.${key}`);
    return { id: node.id, read, write };
}

function assertAssignments(value: unknown): void {
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error('Flow assign must be an object');
}

export function variableCurrent(state: VariableCheckpoint): Record<string, Record<string, JsonValue>> {
    const current = structuredClone(state.initial);
    for (const entry of state.commits) Object.assign(current[entry.scope] ??= {}, entry.updates);
    return current;
}

export function nodeUsesVariables(node: DagNodeDefinition, definitions: FlowVariables): boolean {
    const access = nodeAccess(node, definitions);
    return access.read.size > 0 || access.write.size > 0;
}
