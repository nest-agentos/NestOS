import {expect, it} from 'vitest';
import {estimateRequestTokens, type ToolDefinition} from '@nestos/llm-context';
import {DurableAgentProgram} from '../durable/agent-program';
import type {DurableAgentInput} from '../durable/types';
import type {Step} from './types';

function definition(name: string, description = 'Search archived records') {
    return {type: 'function' as const, function: {name, description,
        parameters: {type: 'object', required: ['id'], properties: {id: {type: 'integer'}}}}};
}
const tools = Array.from({length: 100}, (_, i) => definition('mcp_archive_' + i));
const ids = tools.map(t => t.function.name);
const agent = new DurableAgentProgram();
function start(extra: Partial<DurableAgentInput> = {}, program = agent) {
    const initial = program.init({sessionId: 's', roundId: 'r', connectionId: 'c',
        messages: [{role: 'user', content: 'goal'}], tools, allowedToolIds: ids,
        approval: 'external', externalToolIds: ids, ...extra});
    return program.reduce(initial.state, {type: 'signal', sequence: 1,
        signal: {type: 'capabilities', payload: {llmHandleId: 'model', toolHandleId: 'tools'}}});
}
function reply(step: Step, name: string, args: object, program = agent, extraTool?: string) {
    const id = 'call-' + step.state.exchanges;
    return program.reduce(JSON.parse(JSON.stringify(step.state)), {
        type: 'effect-completed', effectId: 'llm-exchange-' + step.state.exchanges,
        result: {choices: [{message: {role: 'assistant', content: '', tool_calls: [
            {id, type: 'function', function: {name, arguments: JSON.stringify(args)}},
            ...(extraTool ? [{id: 'extra', type: 'function', function: {name: extraTool, arguments: '{"id":1}'}}] : []),
        ]}, finish_reason: 'tool_calls'}]},
    });
}
function projected(step: Step) {
    const action = step.actions?.find(a => a.type === 'effect');
    if (action?.type !== 'effect') throw new Error('Missing request');
    return (action.effect.request as {request: {tools: ToolDefinition[]}}).request.tools;
}
function result(step: Step) {
    return JSON.parse(String(step.state.messages.at(-1)?.content));
}

it('discovers only authorized tools and preserves schema checks, approval and replay', () => {
    const first = start({tools: [...tools, definition('private_tool')]});
    expect(projected(first).map(t => t.function?.name)).toEqual(['ToolSearch']);
    const next = reply(first, 'ToolSearch', {query: 'select:private_tool,mcp_archive_92'});
    expect(result(next)).toMatchObject({matches: [ids[92]], loaded: [ids[92]]});
    expect(projected(next)).toContainEqual(tools[92]);
    expect(next).toEqual(reply(first, 'ToolSearch', {query: 'select:private_tool,mcp_archive_92'}));
    expect(reply(next, ids[92], {}).state.messages.at(-1)?.content).toContain('Invalid tool arguments');
    expect(reply(next, ids[92], {id: 1}).state.phase).toBe('approval');
    expect(reply(next, 'private_tool', {id: 1}).next).toMatchObject({type: 'fail', error: {code: 'TOOL_NOT_ALLOWED'}});
});

it('pages the directory, caps results and evicts unused definitions after three exchanges', () => {
    const page = reply(start(), 'ToolSearch', {query: 'archived', offset: 8, max_results: 2});
    expect(result(page)).toMatchObject({matches: ids.slice(8, 10), total: 100, nextOffset: 10});
    let step = page;
    for (let i = 0; i < 3; i++) step = reply(step, 'ToolSearch', {query: 'nothing'});
    expect(projected(step)).toHaveLength(1);
    expect(step.state.discovery?.recent).toEqual([]);
    expect(reply(step, 'ToolSearch', {query: '*', max_results: 9}).state.messages.at(-1)?.content)
        .toContain('No calls executed');
});

it('projects before v2 context preparation and keeps the three context tools', () => {
    const v2 = new DurableAgentProgram('2');
    const ready = start({}, v2);
    expect(projected(ready).map(t => t.function?.name)).toEqual(['context_history','context_read','context_checkpoint','ToolSearch']);
    const model = v2.reduce(structuredClone(ready.state), {type:'effect-completed',effectId:'context-llm-exchange-1',
        result:{writes:[],cursor:{contextId:'t',revision:1},explanation:{}}});
    const next = reply(model, 'ToolSearch', {query: ids[98]}, v2);
    expect(projected(next)).toContainEqual(tools[98]);
    expect(estimateRequestTokens({tools:projected(next)})).toBeLessThanOrEqual(3200);
    expect(next.actions?.some(a=>a.type==='emit' && a.eventType==='tools.projected')).toBe(true);
});

it('does not shadow existing tools or change small and legacy tasks', () => {
    expect(projected(start({tools: tools.slice(0, 2)}))).toEqual(tools.slice(0, 2));
    expect(projected(start({allowedToolIds: undefined}))).toEqual(tools);
    const first = start({tools: [...tools, definition('ToolSearch')], allowedToolIds:[...ids,'ToolSearch']});
    expect(first.state.discovery?.name).toBe('ToolSearch_1');
    expect(reply(first, 'ToolSearch', {id:1}).state.phase).toBe('tool');
});

it('reports oversize schemas without putting them in the request', () => {
    const first = start({tools:[definition(ids[0], '大'.repeat(3000))]});
    const next = reply(first, 'ToolSearch', {query: '*'});
    expect(result(next)).toMatchObject({matches:[ids[0]], loaded:[]});
    expect(estimateRequestTokens({tools:projected(next)})).toBeLessThan(8192);
});

it('rejects a mixed search and execution batch without dispatching any tool', () => {
    const step = reply(start(), 'ToolSearch', {query: '*'}, agent, ids[0]);
    expect(step.state.messages.slice(-2).every(message => String(message.content).includes('No calls executed'))).toBe(true);
    expect(projected(step).map(tool => tool.function?.name)).toEqual(['ToolSearch']);
    expect(step.state.discovery?.recent).toEqual([]);
});

it('preserves case for explicit selection and keeps a requested group above the soft target', () => {
    const pair = ['Archive', 'archive'].map(name => definition(name, 'x'.repeat(1800)));
    const first = start({tools: pair, allowedToolIds: ['Archive', 'archive'], externalToolIds: ['Archive', 'archive']});
    const next = reply(first, 'ToolSearch', {query: 'select:Archive,archive'});
    expect(result(next).loaded).toEqual(['Archive', 'archive']);
    expect(estimateRequestTokens({tools: projected(next)})).toBeGreaterThan(3200);
    expect(estimateRequestTokens({tools: projected(next)})).toBeLessThanOrEqual(8192);
});

it('defers even small MCP schemas above ten authorized tools', () => {
    const names = Array.from({length:11}, (_, i) => 'mcp__srv__t'+i);
    const initial = start({tools:names.map(name => definition(name)),allowedToolIds:names,externalToolIds:names});
    expect(projected(initial).map(t => t.function?.name)).toEqual(['ToolSearch']);
    const loaded = reply(initial,'ToolSearch',{query:'select:'+names[2]});
    expect(projected(loaded).map(t => t.function?.name)).toEqual(['ToolSearch',names[2]]);
});

it('keeps deferred local tools searchable without changing their approval class', () => {
    const local = definition('local_notes');
    const first = start({tools:[local,...tools],allowedToolIds:['local_notes',...ids],deferredToolIds:['local_notes']});
    expect(projected(first).map(t => t.function?.name)).toEqual(['ToolSearch']);
    const next = reply(first,'ToolSearch',{query:'select:local_notes'});
    expect(projected(next)).toContainEqual(local);
    expect(reply(next,'local_notes',{id:1}).state.phase).toBe('tool');
});
