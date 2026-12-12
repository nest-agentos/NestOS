import { expect, it } from 'vitest';
import { DurableAgentProgram } from '../durable/agent-program';
import type { DurableAgentInput } from '../durable/types';
import type { State, Step } from './types';

const agent = new DurableAgentProgram();
const read = { parallelReadTools: { toolIds: ['read'], maxConcurrent: 2 } };
const call = (id: string, name = 'read', args = '{}') =>
    ({ id, type: 'function', function: { name, arguments: args } });
const input: DurableAgentInput = { sessionId: 's', roundId: 'r', connectionId: 'c',
    messages: [{ role: 'user', content: 'hello' }] };

function start(calls: ReturnType<typeof call>[], extra: Partial<DurableAgentInput> = {}) {
    const ready = agent.reduce(agent.init({ ...input, ...extra }).state, { type: 'signal', sequence: 1,
        signal: { type: 'capabilities', payload: { llmHandleId: 'model', toolHandleId: 'tools' } } });
    return model(ready.state, calls);
}

function model(state: State, calls: ReturnType<typeof call>[]) {
    return agent.reduce(state, { type: 'effect-completed', effectId: `llm-exchange-${state.exchanges}`,
        result: { choices: [{ message: { role: 'assistant', content: '', tool_calls: calls }, finish_reason: 'tool_calls' }] } });
}

function effects(step: Step) {
    return step.actions?.flatMap(action => action.type === 'effect' ? [action.effect.id] : []) ?? [];
}

function done(state: State, id: string) {
    return agent.reduce(JSON.parse(JSON.stringify(state)), { type: 'effect-completed', effectId: `tool-1-${id}`,
        result: { success: true, output: id } });
}

it.each(['{', 'null', '[]', 'false', '"secret"', '{"file":1}', '{}'])(
    'rejects the whole batch before effects and approvals for invalid arguments (%s)', args => {
        const step = start([call('ok', 'read', '{"file":"ok"}'), call('bad', 'read', args)], {
            approval: 'all',
            tools: [{ function: { name: 'read', parameters: { type: 'object', required: ['file'], properties: { file: { type: 'string' } } } } }],
        });
        expect(effects(step)).toEqual(['llm-exchange-2']);
        expect(step.actions?.some(action => action.type === 'request-interaction')).toBe(false);
        expect(step.state.messages.slice(-2).map(message => message.tool_call_id)).toEqual(['ok', 'bad']);
        const errors = step.actions?.filter(action => action.type === 'emit' && action.eventType === 'agent.event'
            && (action.payload as { type: string }).type === 'tool:error');
        expect(errors).toHaveLength(2);
        expect(JSON.stringify(errors)).not.toContain('secret');
    });

it('bounds corrective model exchanges when argument validation fails', () => {
    const step = start([call('bad', 'read', '{')], { maxExchanges: 1 });
    expect(step.next).toMatchObject({ type: 'fail', error: { code: 'BUDGET_EXHAUSTED' } });
    expect(effects(step)).toEqual([]);
});

it('isolates human interactions by exchange and preserves mixed calls in order', () => {
    const first = start([call('a'), call('same', 'AskUserQuestion'), call('b')]);
    expect(effects(first)).toEqual(['tool-1-a']);
    const question = done(first.state, 'a');
    expect(question.next).toEqual({ type: 'wait', on: { type: 'interaction', id: 'human:1:same' } });
    const answer = agent.reduce(question.state, { type: 'interaction-resolved', interactionId: 'human:1:same', value: { yes: true } });
    expect(effects(answer)).toEqual(['tool-1-b']);
    const next = done(answer.state, 'b');
    expect(next.state.messages.slice(-3).map(message => message.content)).toEqual(['a', '{"yes":true}', 'b']);
    const second = model(next.state, [call('same', 'AskUserQuestion')]);
    expect(second.next).toEqual({ type: 'wait', on: { type: 'interaction', id: 'human:2:same' } });
    const wrong = agent.reduce(second.state, { type: 'interaction-resolved', interactionId: 'human:1:same', value: 'wrong' });
    expect(wrong.next).toMatchObject({ type: 'fail', error: { code: 'TOOL_INTERACTION_INVALID' } });
});

it('does not bypass a task allow-list for a human interaction', () => {
    const step = start([call('bad', 'AskUserQuestion')], { allowedToolIds: ['read'] });
    expect(step.next).toMatchObject({ type: 'fail', error: { code: 'TOOL_NOT_ALLOWED' } });
});

it('waits for out-of-order reads, preserves result order, and fences writes on both sides', () => {
    const first = start([call('a'), call('b'), call('c'), call('d', 'write'), call('e')], read);
    expect(effects(first)).toEqual(['tool-1-a', 'tool-1-b']);
    expect(first.next).toMatchObject({ type: 'wait', on: { type: 'any' } });
    const saved = structuredClone(first.state);
    const partial = agent.reduce(first.state, { type: 'effect-completed', effectId: 'tool-1-b', result: { success: true, output: 'b' } });
    expect(first.state).toEqual(saved);
    expect(partial.next).toEqual({ type: 'wait', on: { type: 'effect', id: 'tool-1-a' } });
    expect(done(partial.state, 'b').next).toMatchObject({ type: 'fail', error: { code: 'TOOL_RESULT_INVALID' } });
    const second = done(partial.state, 'a');
    expect(effects(second)).toEqual(['tool-1-c']);
    const third = done(second.state, 'c');
    expect(effects(third)).toEqual(['tool-1-d']);
    const fourth = done(third.state, 'd');
    expect(effects(fourth)).toEqual(['tool-1-e']);
    const next = done(fourth.state, 'e');
    expect(next.state.messages.slice(-5).map(message => message.content)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(next.state.toolBatch).toBeUndefined();
});

it('commits a correlated terminal diagnostic for a fatal tool failure', () => {
    const pending = start([call('a')]);
    const failed = agent.reduce(pending.state, { type: 'effect-completed', effectId: 'tool-1-a',
        result: { success: false, error: 'failed', output: '' } });
    expect(failed.next.type).toBe('fail');
    expect(failed.actions).toMatchObject([{ type: 'emit', onFailure: true,
        payload: { type: 'tool:error', call: { invocationId: 'tool-1-a', toolId: 'a' } } }]);
});

it('serializes session permission checks and validates approval receipts before execution', () => {
    const check = start([call('a'), call('b')], { ...read, sessionToolPermissions: true });
    expect(effects(check)).toEqual(['tool-permission:1:0:check']);
    const ask = agent.reduce(check.state, { type: 'effect-completed', effectId: 'tool-permission:1:0:check',
        result: { outcome: 'ask', revision: 0, defaultRevision: 1, access: 'read' } });
    const approve = agent.reduce(ask.state, { type: 'interaction-resolved', interactionId: 'approval:1:a', value: true });
    expect(effects(approve)).toEqual(['tool-permission:1:0:response']);
    const go = agent.reduce(approve.state, { type: 'effect-completed', effectId: 'tool-permission:1:0:response',
        result: { outcome: 'allow' } });
    expect(effects(go)).toEqual(['tool-1-a']);
    expect(effects(done(go.state, 'a'))).toEqual(['tool-permission:1:1:check']);
});

it.each([0, -1, 1.5, Infinity])('rejects invalid read concurrency %s', maxConcurrent => {
    expect(() => agent.init({ ...input, parallelReadTools: { toolIds: ['read'], maxConcurrent } })).toThrow('parallelReadTools');
});

it.each(['remove', 'truncate', 'replace', 'window'])('rejects incomplete persisted batch state (%s)', damage => {
    const pending = start([call('a'), call('b')], read).state;
    if (damage === 'remove') delete pending.toolBatch;
    if (damage === 'truncate') pending.toolBatch!.args.pop();
    if (damage === 'replace') pending.pendingCalls.pop();
    if (damage === 'window') pending.toolBatch!.end = 9;
    expect(done(pending, 'a').next).toMatchObject({ type: 'fail', error: { code: 'TOOL_STATE_INVALID' } });
});

it('validates v2 context tools against built-in definitions even when a task provides a conflicting tool', () => {
    const v2 = new DurableAgentProgram('2');
    const ready = v2.reduce(v2.init({ ...input, tools: [{ function: { name: 'context_read', parameters: {} } }] }).state,
        { type: 'signal', sequence: 1, signal: { type: 'capabilities', payload: { llmHandleId: 'model', toolHandleId: 'tool' } } });
    const prepared = v2.reduce(ready.state, { type: 'effect-completed', effectId: 'context-llm-exchange-1', result: {
        cursor: { contextId: 's', revision: 1, generation: 0, snapshot: {} }, writes: [], explanation: {},
    } });
    const invalid = v2.reduce(prepared.state, { type: 'effect-completed', effectId: 'llm-exchange-1',
        result: { choices: [{ message: { role: 'assistant', content: '', tool_calls: [call('c', 'context_read')] } }] } });
    expect(effects(invalid)).toEqual(['context-llm-exchange-2']);
    expect(invalid.actions).toContainEqual(expect.objectContaining({ type: 'emit', payload: expect.objectContaining({ type: 'tool:error' }) }));
});

it('validates the next call against freshly loaded skill definitions before dispatch', () => {
    const step = start([call('first', 'load_skill'), call('second', 'read')], { allowedToolIds: ['load_skill', 'read'] });
    const next = agent.reduce(step.state, { type: 'effect-completed', effectId: 'tool-1-first',
        result: { success: true, output: 'ok', skillContext: { skillId: 'reader', compactInstructions: '',
            tools: [{ toolId: 'read', definition: { function: { name: 'read', parameters: { required: ['file'] } } } }] } } });
    expect(effects(next)).toEqual(['llm-exchange-2']);
    expect(next.state.messages.at(-1)?.content).toContain('Invalid tool arguments');
});
