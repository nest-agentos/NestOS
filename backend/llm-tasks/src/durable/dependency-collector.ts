import type { JsonValue, TaskInputEvent } from '@nestos/durable-kernel';
import { extractNodeOutput } from './program-helpers';
import type { DurableDependencyBinding } from './types';

type Binding = Pick<DurableDependencyBinding, 'taskId'>;

export interface DependencyIndex {
    byTask: Record<string, number | number[]>;
    count: number;
}

/** Stable positions only. Persisting this index never duplicates output payloads. */
export function compileDependencies(bindings: readonly Binding[]): DependencyIndex {
    const byTask: DependencyIndex['byTask'] = Object.create(null);
    let count = 0;
    for (const [index, binding] of bindings.entries()) {
        const entry = byTask[binding.taskId];
        if (entry === undefined) {
            byTask[binding.taskId] = index;
            count++;
        } else if (typeof entry === 'number') byTask[binding.taskId] = [entry, index];
        else entry.push(index);
    }
    return { byTask, count };
}

/** Consume each exit once, applying all data bindings even when a control edge comes first. */
export function collectDependency(
    bindings: readonly DurableDependencyBinding[],
    outputs: Record<string, JsonValue>,
    resolvedIds: string[],
    event: TaskInputEvent | readonly TaskInputEvent[],
    defaultOutput?: string,
    index = compileDependencies(bindings),
): boolean {
    const events = 'type' in event ? [event] : event;
    const seen = events.length > 1 ? new Set(resolvedIds) : undefined;
    const before = resolvedIds.length;
    const additions = new Map<string, JsonValue[]>();
    for (const item of events) {
        if (item.type !== 'task-exited' || !Object.hasOwn(index.byTask, item.taskId)) continue;
        if (seen ? seen.has(item.taskId) : resolvedIds.includes(item.taskId)) continue;
        seen?.add(item.taskId);
        resolvedIds.push(item.taskId);
        collectOutputs(additions, bindings, index.byTask[item.taskId], item.exit.output, defaultOutput);
    }
    mergeOutputs(bindings, index, outputs, additions, resolvedIds, before);
    return resolvedIds.length >= index.count && dependenciesReady(bindings, resolvedIds);
}

const positions = (entry: number | number[]) => typeof entry === 'number' ? [entry] : Array.isArray(entry) ? entry : [];

function collectOutputs(additions: Map<string, JsonValue[]>, bindings: readonly DurableDependencyBinding[],
    entry: number | number[], output: unknown, defaultOutput?: string) {
    for (const i of positions(entry)) {
        const binding = bindings[i];
        if (binding.injectOutput === false) continue;
        const value = extractNodeOutput(output, binding.output ?? defaultOutput);
        const values = additions.get(binding.input);
        if (values) values.push(value);
        else additions.set(binding.input, [value]);
    }
}

/** Distinguish a single array-valued output from an existing aggregation across batch boundaries. */
function mergeOutputs(bindings: readonly DurableDependencyBinding[], index: DependencyIndex, outputs: Record<string, JsonValue>,
    additions: Map<string, JsonValue[]>, ids: string[], before: number) {
    if (!additions.size) return;
    const counts = priorCounts(bindings, index, outputs, additions, ids, before);
    for (const [key, values] of additions) appendOutputs(outputs, key, values, counts.get(key) ?? 0);
}

function priorCounts(bindings: readonly DurableDependencyBinding[], index: DependencyIndex, outputs: Record<string, JsonValue>,
    additions: Map<string, JsonValue[]>, ids: string[], before: number) {
    const counts = new Map<string, number>();
    for (const key of additions.keys()) if (Array.isArray(outputs[key])) counts.set(key, 0);
    let pending = counts.size;
    for (let i = 0; pending && i < before; i++) {
        for (const position of positions(index.byTask[ids[i]])) {
            const binding = bindings[position], count = counts.get(binding.input);
            if (binding.injectOutput === false || count === undefined || count >= 2) continue;
            counts.set(binding.input, count + 1);
            if (count === 1) pending--;
        }
    }
    return counts;
}

function appendOutputs(outputs: Record<string, JsonValue>, key: string, values: JsonValue[], prior: number) {
    const current = Object.hasOwn(outputs, key) ? outputs[key] : undefined;
    const combined = current === undefined ? values : [...(prior > 1 && Array.isArray(current) ? current : [current]), ...values];
    Object.defineProperty(outputs, key, {
        value: combined.length === 1 ? combined[0] : combined, enumerable: true, writable: true, configurable: true,
    });
}

export function dependenciesReady(bindings: readonly Binding[], resolvedIds: readonly string[]): boolean {
    const resolved = new Set(resolvedIds);
    return bindings.every(item => resolved.has(item.taskId));
}

/** Wait only for distinct upstream tasks whose exit has not been applied yet. */
export function dependencyWait(bindings: readonly Binding[], resolvedIds: readonly string[] = []) {
    const seen = new Set(resolvedIds);
    const waits: Array<{ type: 'task'; id: string }> = [];
    for (const { taskId } of bindings) {
        if (seen.has(taskId)) continue;
        seen.add(taskId);
        waits.push({ type: 'task', id: taskId });
    }
    return { type: 'wait' as const, on: { type: 'all' as const, waits } };
}
