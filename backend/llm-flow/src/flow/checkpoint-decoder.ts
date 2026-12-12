import { isFlowRuntimeInput } from './runtime-input';
import { flowInputDeclarationIssues, type FlowInputGroup, type FlowParameter } from '../contracts';
import type { SchedulerCheckpoint } from './scheduler-checkpoint';
import { isFlowSkipRecord } from './skip-state';
import { isRecord, isIdentity, strings, isGraphNode, isGraphEdge } from './graph-decoder';

const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const enumValue = (value: unknown, values: string[]) => typeof value === 'string' && values.includes(value);
const counter = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;

/** Reject ambiguous map entries before the Map constructor silently overwrites an earlier receipt. */
function pairs(value: unknown, check: (value: unknown) => boolean): boolean {
    if (!Array.isArray(value)) return false;
    const seen = new Set<string>();
    for (const pair of value) {
        if (!Array.isArray(pair) || pair.length !== 2 || !isIdentity(pair[0]) || seen.has(pair[0]) || !check(pair[1])) return false;
        seen.add(pair[0]);
    }
    return true;
}

function instances(value: unknown): boolean {
    const tasks = new Set<string>();
    return pairs(value, ids => {
        if (!strings(ids)) return false;
        for (const id of ids) {
            if (tasks.has(id)) return false;
            tasks.add(id);
        }
        return true;
    });
}

function distinctGraphItems(value: unknown, check: (item: unknown) => boolean): boolean {
    if (!Array.isArray(value)) return false;
    const ids = new Set<string>();
    for (const item of value) {
        if (!check(item) || ids.has(item.id)) return false;
        ids.add(item.id);
    }
    return true;
}

const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const graph = (value: unknown, depth = 0): boolean => depth <= 32 && isRecord(value) && Array.isArray(value.nodes) && value.nodes.every(isGraphNode)
    && Array.isArray(value.edges) && value.edges.every(isGraphEdge)
    && validGroups(value.inputGroups, value.parameterSchema)
    && optional(value.input, isFlowRuntimeInput)
    && optional(value.functionCalls, calls => isFunctionCalls(calls, depth + 1))
    && optional(value.parameterScopes, isParameterScopes);

/** Prepared plans and scheduler recovery share the same graph envelope validation. */
export function isDagRunSpec(value: unknown): value is import('../contracts').DagRunSpec { return graph(value); }

const fields: Record<string, (value: unknown) => boolean> = {
    controlTreeVersion: value => optional(value, value => value === 1),
    invocationIdentityVersion: value => optional(value, value => value === 1),
    version: value => value === 1,
    nodes: value => distinctGraphItems(value, isGraphNode),
    edges: value => distinctGraphItems(value, isGraphEdge),
    spec: graph,
    instances,
    edgeState: value => pairs(value, value => enumValue(value, ['active', 'inactive', 'pending'])),
    delegationDepth: value => pairs(value, counter),
    delegationGroups: value => pairs(value, isGroup),
    delegationGroupByChild: value => pairs(value, isIdentity),
    appliedPatches: value => pairs(value, isIdentity),
    nodeDefaults: value => pairs(value, isRecord),
    nodeConnections: value => pairs(value, isConnections),
    consumedTokens: finite, startedAt: finite,
    completed: strings, skipped: strings, detachedNodes: strings, completionOrder: strings, dispatchOrder: strings,
    skipRecords: value => optional(value, value => pairs(value, isFlowSkipRecord)),
    nodeGenerations: value => optional(value, value => pairs(value, counter)),
    appliedGraphRetries: value => optional(value, strings),
    parameters: value => optional(value, isRecord),
    sessionContext: value => optional(value, isContext),
    contextProgramVersion: value => optional(value, value => value === '1' || value === '2'),
    variables: value => optional(value, isVariables),
    catalog: value => optional(value, isCatalog),
};

/** Validate the persisted scheduler envelope before restoring collections or dispatching. */
export function decodeSchedulerCheckpoint(value: unknown): SchedulerCheckpoint | undefined {
    if (value === undefined) return undefined;
    if (!isRecord(value)) throw new TypeError('Invalid Flow scheduler checkpoint: envelope');
    const invalid = Object.entries(fields).filter(([key, check]) => !check(value[key])).map(([key]) => key);
    if (invalid.length) throw new TypeError(`Invalid Flow scheduler checkpoint: ${invalid.join(', ')}`);
    return value as unknown as SchedulerCheckpoint;
}

function groupMembers(value: Record<string, unknown>): boolean {
    if (!strings(value.children) || !strings(value.completed) || !strings(value.succeeded)) return false;
    const children = new Set(value.children), completed = new Set(value.completed);
    return children.size === value.children.length && completed.size === value.completed.length
        && new Set(value.succeeded).size === value.succeeded.length
        && value.completed.every(id => children.has(id)) && value.succeeded.every(id => completed.has(id));
}

function isGroup(value: unknown): boolean {
    return isRecord(value) && groupMembers(value)
        && typeof value.detached === 'boolean' && counter(value.quorum) && optional(value.deadline, finite)
        && enumValue(value.policy, ['fail-fast', 'continue', 'retry'])
        && enumValue(value.waitMode, ['all', 'any', 'first-success', 'quorum'])
        && optional(value.remaining, value => value === 'continue' || value === 'cancel')
        && enumValue(value.resultOrder, ['declared', 'completion']);
}
function isContext(value: unknown): boolean {
    return isRecord(value) && ['projectInstructions', 'skillInstructions', 'skillIndex'].every(key => typeof value[key] === 'string');
}
function isVariables(value: unknown): boolean {
    return isRecord(value) && isRecord(value.initial) && isRecord(value.snapshots) && Array.isArray(value.commits)
        && value.commits.every(commit => isRecord(commit) && isIdentity(commit.taskId) && isIdentity(commit.nodeId)
            && typeof commit.scope === 'string' && isRecord(commit.updates));
}

function isConnections(value: unknown): boolean {
    return isRecord(value) && ['defaultConnection', 'fallbackConnectionId', 'runConnectionId'].every(key => optional(value[key], isIdentity))
        && optional(value.connections, value => Array.isArray(value) && value.every(slot =>
            isRecord(slot) && isIdentity(slot.name) && optional(slot.connectionId, isIdentity)));
}
function isCatalog(value: unknown): boolean {
    return isRecord(value) && pairs(value.manifests, value => value === null || isRecord(value))
        && pairs(value.schemas, value => value !== undefined) && optional(value.localSchemas, strings);
}

function isFunctionCalls(value: unknown, depth: number): boolean {
    return isRecord(value) && Object.entries(value).every(([id, template]) => isIdentity(id) && isRecord(template)
        && isIdentity(template.collector) && Number.isSafeInteger(template.maxConcurrency) && Number(template.maxConcurrency) > 0
        && graph(template.child, depth));
}
function isParameterScopes(value: unknown): boolean {
    return isRecord(value) && Object.values(value).every(scope => isRecord(scope)
        && typeof scope.parent === 'string' && optional(scope.source, isIdentity)
        && optional(scope.parameterSet, index => Number.isSafeInteger(index) && Number(index) >= 0)
        && isRecord(scope.defaults) && isRecord(scope.values) && optional(scope.schema, Array.isArray) && validGroups(scope.groups, scope.schema));
}

function validGroups(groups: unknown, schema: unknown): boolean {
    return groups === undefined || Array.isArray(groups) && Array.isArray(schema)
        && flowInputDeclarationIssues({parameters: schema as FlowParameter[], inputGroups: groups as FlowInputGroup[]}).length === 0;
}
