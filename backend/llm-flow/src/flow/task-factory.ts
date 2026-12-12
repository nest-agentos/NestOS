import type { TaskSpec } from '@nestos/durable-kernel';
import type { SkillContext } from '@nestos/llm-tasks';
import type { ToolDefinition } from '@nestos/llm-context';
import type { DagNodeDefinition, DagPluginCatalog, DagTaskDefinition, DagTaskDependencyBinding, JsonValue, InvocationIdentity } from '../contracts';
import {invocationLabels} from '../contracts/flow';
import type { DispatchInput } from './structured/types';
import { prepareDispatch } from './structured/prepare';
import { subtaskToolDef, subtaskToolDescription, subtaskToolName } from './delegation-runtime';
import { flowTaskNeedsCapabilities } from './task-capabilities';

/** Host capability resolution used for one run; no task submission or scheduler state. */
export interface FlowTaskFactoryOptions {
    sessionId: string;
    plugins: DagPluginCatalog;
    contextProgramVersion: '1' | '2';
    resolveTools?(sessionId: string, allowedIds: string[]): Promise<{ definitions: ToolDefinition[]; externalIds: string[] }>;
    resolveSkillContexts?(sessionId: string, skillIds: string[], allowedToolIds: string[]): Promise<SkillContext[]>;
    bindPatchNode?(sessionId: string, node: DagNodeDefinition, defaults?: Record<string, unknown>): Promise<Partial<Pick<DagNodeDefinition, 'config' | 'inputs'>>>;
}

/** Convert a plugin task into a Kernel request using the run's fixed program version. */
export class FlowTaskFactory {
    constructor(private readonly options: FlowTaskFactoryOptions) {}

    async create(node: DagNodeDefinition, task: DagTaskDefinition, dependencies: DagTaskDependencyBinding[],
        parameters?: Record<string, JsonValue>, requestId?: string, invocation?: InvocationIdentity): Promise<TaskSpec<unknown>> {
        const prepared = await this.prepareInput(node, task, parameters, requestId);
        const input = task.programKind === 'flow.dispatch' && invocation ? {...record(prepared), invocation} : prepared;
        return {
            ...(requestId ? { requestId } : {}),
            program: { kind: task.programKind, version: task.programVersion === '1' && ['llm.agent', 'llm.chat'].includes(task.programKind)
                ? this.options.contextProgramVersion : task.programVersion },
            input: JSON.parse(JSON.stringify(input ?? null)) as JsonValue,
            dependsOn: schedulingDependencies(task.programKind, dependencies),
            retry: node.retry,
            priority: node.priority ?? task.priority,
            labels: {...nodeLabels(node), ...invocationLabels(invocation)},
            deferStart: flowTaskNeedsCapabilities(task.programKind),
        };
    }

    private async prepareInput(node: DagNodeDefinition, task: DagTaskDefinition,
        parameters?: Record<string, JsonValue>, requestId?: string): Promise<unknown> {
        const allowed = node.capabilities ?? [];
        // Nested dispatch targets come through this factory independently.
        const needsTools = task.programKind === 'llm.agent' || task.programKind === 'kernel-adapters.tool';
        const catalog = await (needsTools ? this.options.resolveTools?.(this.options.sessionId, allowed) : undefined)
            ?? { definitions: [], externalIds: [] };
        switch (task.programKind) {
            case 'kernel-adapters.tool': {
                const input = record(task.input);
                if (typeof input.toolId !== 'string' || !allowed.includes(input.toolId)) throw new Error('Flow tool is not authorized');
                if (!catalog.definitions.some(tool => (tool.function?.name ?? tool.name) === input.toolId)) throw new Error('Flow tool is unavailable');
                return { ...input, allowedToolIds: allowed };
            }
            case 'flow.dispatch': {
                const input = {...task.input as DispatchInput, invocationNamespace: requestId!};
                delete input.invocation;
                return this.prepareDispatch(input);
            }
            case 'flow.input': return { ...record(task.input), values: { ...parameters, ...record(record(task.input).values) } };
            case 'llm.agent': return this.agentInput(node, task, allowed, catalog);
            case 'flow.value': return { ...record(task.input), parameters, iteration: Number(/#(\d+)(?:@|$)/.exec(requestId ?? '')?.[1] ?? 1) };
            default: return task.input;
        }
    }

    private async agentInput(node: DagNodeDefinition, task: DagTaskDefinition, allowed: string[],
        catalog: { definitions: ToolDefinition[]; externalIds: string[] }): Promise<unknown> {
        const subtaskTool = subtaskToolName(node.config);
        const skillIds = stringIds(record(node.config).skillIds);
        const skillContexts = skillIds.length && this.options.resolveSkillContexts
            ? await this.options.resolveSkillContexts(this.options.sessionId, skillIds, allowed) : [];
        return {
            ...record(task.input),
            tools: [...catalog.definitions, ...(subtaskTool ? [subtaskToolDef(subtaskTool, subtaskToolDescription(node.config), node.config)] : [])],
            externalToolIds: catalog.externalIds,
            allowedToolIds: allowed,
            ...(skillContexts.length ? { skillContexts } : {}),
        };
    }

    private async prepareDispatch(input: DispatchInput): Promise<DispatchInput> {
        const { sessionId, plugins } = this.options;
        return prepareDispatch(input, {
            plugins,
            bind: async target => {
                const patch = await this.options.bindPatchNode?.(sessionId, target, undefined);
                return { ...target, ...patch };
            },
            task: async target => {
                const runtime = await plugins.loadRuntime(target.plugin, target.pluginVersion);
                const task = runtime.createTask({ sessionId, nodeRunId: target.id, config: target.config,
                    inputs: target.inputs, dependencies: [] });
                return this.create(target, task, []);
            },
        });
    }
}

/** Each upstream is a single scheduling barrier. All ports remain in the program input. */
function schedulingDependencies(kind: string, bindings: DagTaskDependencyBinding[]) {
    const priority = { fail: 2, skip: 1, continue: 0 };
    const unique = new Map<string, DagTaskDependencyBinding>();
    for (const binding of bindings) {
        if (kind === 'flow.join' && binding.injectOutput !== false) continue;
        const prior = unique.get(binding.taskId);
        if (!prior || priority[binding.onFailure ?? 'fail'] > priority[prior.onFailure ?? 'fail']) {
            unique.set(binding.taskId, binding);
        }
    }
    return [...unique.values()].map(({ taskId, onFailure }) => ({ task: taskId, ...(onFailure ? { onFailure } : {}) }));
}

function nodeLabels(node: DagNodeDefinition): Record<string, string> {
    const agentId = record(node.config).agentId;
    return { flowNodeId: node.id, flowNodeName: node.name, plugin: node.plugin,
        ...(typeof agentId === 'string' ? { agentId } : {}),
        ...(node.outputPolicy?.publishToHistory === false ? { flowHistory: 'omit' } : {}) };
}

/** Ignore invalid Skill ids instead of coercing them into capabilities. */
function stringIds(value: unknown): string[] {
    return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))] : [];
}

function record(value: unknown): Record<string, JsonValue> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, JsonValue> : {};
}
