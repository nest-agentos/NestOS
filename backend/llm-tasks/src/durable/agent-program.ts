import type { Decision, DurableTaskProgram, TaskInputEvent } from '@nestos/durable-kernel';
import { acceptContext, checkpoint, complete, contextTools } from '../execution/context';
import { receive, requestModel, type ModelReply } from '../execution/model';
import { collect, initialize, workingCopy, type ExitBatch } from '../execution/state';
import { toolCalls } from '../model/exchange';
import { validateOutput } from '../output/validation';
import { advanceTools, rejectInvalidCalls, startTools } from '../tools/batch';
import { discover, projectTools, projectionStats, searchSchema } from '../tools/discovery';
import { validateSchemaValue } from '../output/schema';
import { effectiveTools, parseCalls, toolName } from '../tools/calls';
import type { DurableAgentInput, DurableAgentOutput, DurableAgentState as State } from './types';

type Step = Decision<State, DurableAgentOutput>;

export class DurableAgentProgram implements DurableTaskProgram<State, DurableAgentInput, DurableAgentOutput> {
    readonly manifest;
    constructor(version: '1' | '2' = '1') { this.manifest = { kind: 'llm.agent', version }; }

    init(input: DurableAgentInput): Step {
        const step = initialize<DurableAgentOutput>(input, this.manifest.version);
        if (input.allowedToolIds) step.state.discovery = { recent: [], visible: [] };
        return step;
    }

    reduceExits(current: Readonly<State>, events: ExitBatch): Step | undefined {
        const state = workingCopy(current);
        if (state.phase === 'collecting') return collect(state, events, requestLlm);
    }

    reduce(current: Readonly<State>, event: TaskInputEvent): Step {
        const state = workingCopy(current);
        if ('inner' in current) contextTools(state, []);
        const prepared = acceptContext<DurableAgentOutput>(state, event);
        if (prepared) return prepared;
        if (state.phase === 'collecting') return collect(state, event, requestLlm);
        if (state.phase === 'llm') return receive(state, event, reply => handleLlm(state, reply));
        checkpoint(state, event);
        return advanceTools(state, event, requestLlm);
    }
}

function requestLlm(state: State): Step {
    return send(state, projectTools(state, contextTools(state, effectiveTools(state))));
}

function send(state: State, tools: ReturnType<typeof effectiveTools>): Step {
    const step = requestModel<DurableAgentOutput>(state, tools);
    if (state.discovery?.name && step.actions) {
        step.actions.push({ type: 'emit', eventType: 'tools.projected', payload: projectionStats(state, tools) });
    }
    return step;
}

function search(state: State, reply: ModelReply, args: Record<string, unknown>[]): Step {
    const calls = toolCalls(reply.value);
    const schema = searchSchema(state)!;
    if (calls.length !== 1 || validateSchemaValue(args[0], schema, '$') || !String(args[0].query).trim()) {
        return rejectInvalidCalls(state, calls, reply.actions, requestLlm,
            'No calls executed. Call the tool search alone with a non-empty query and valid pagination.');
    }
    const result = discover(state, args[0]);
    const tools = projectTools(state, contextTools(state, effectiveTools(state)));
    const loaded = result.matches.filter(name => state.discovery?.visible.includes(name));
    const content = JSON.stringify({...result, loaded, ...(result.matches.length > loaded.length && {
        hint: 'Only loaded schemas are available. Use select:Name for a single match. Large schemas may exceed the limit.',
    })});
    state.messages.push({role: 'tool', tool_call_id: calls[0].id, content});
    const step = send(state, tools);
    return {...step, actions: [...reply.actions, ...step.actions ?? []]};
}

function handleLlm(state: State, reply: ModelReply): Step {
    const { value, message, actions } = reply;
    const calls = toolCalls(value);
    const base = { usage: state.usage, exchanges: state.exchanges };
    if (!calls.length) {
        const checked = validateOutput(state, reply, requestLlm);
        if ('next' in checked) return checked;
        return complete(state, { ...base, message, finishReason: value.choices[0].finish_reason,
            ...checked }, actions);
    }
    const parsed = parseCalls(state, calls);
    if ('error' in parsed) {
        if (parsed.recoverable) return rejectInvalidCalls(state, calls, actions, requestLlm);
        return { state, actions, next: { type: 'fail', error: { message: parsed.error, code: 'INVALID_TOOL_CALLS' } } };
    }
    if (state.discovery?.name && calls.some(call => toolName(call) === state.discovery?.name)) {
        return search(state, reply, parsed.args);
    }
    const delegate = calls.findIndex(call => toolName(call) === state.input.subtaskTool);
    if (delegate < 0) return startTools(state, calls, actions, requestLlm, parsed.args);
    const { items } = parsed.args[delegate];
    if (calls.length !== 1 || !Array.isArray(items)) return { state, actions,
        next: { type: 'fail', error: { code: 'INVALID_TOOL_CALLS', message: 'Delegation requires a single call with an items array' } } };
    return complete(state, { ...base, message: { ...message, content: JSON.stringify(items) }, finishReason: 'stop' }, actions);
}
