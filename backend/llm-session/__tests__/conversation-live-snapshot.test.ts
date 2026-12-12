import {expect, it, vi} from 'vitest';
import {ConversationRunCoordinator, failedToolResult} from '../src/session/conversation-run-coordinator';
import {toolCallsFromResult} from '../src/persistence/projection';
import {SessionState} from '../src/session/session-state';
import type {ExecutionNode} from '../src/contracts';

it('publishes authoritative stream and tool snapshots before notifying observers', async () => {
    const state = new SessionState('session');
    const root: ExecutionNode = {id: 'assistant', executorType: 'agent', executorId: 'agent', name: 'Agent',
        status: 'running', startTime: 0, data: {output: ''}, children: []};
    state.addPendingAssistantMessage({id: root.id, role: 'assistant', timestamp: 0, executionRoot: root});
    const observations: Array<{type: string; root: ExecutionNode}> = [];
    const eventBus = {emitGlobal: vi.fn(), emitSession: (_id: string, event: {type: string}) => {
        observations.push({type: event.type, root: structuredClone(state.getSessions()[0].executionRoot!)});
    }};
    const coordinator = new ConversationRunCoordinator({eventBus} as never) as any;
    const execution = {state, rootNodeId: root.id, task: {sessionId: 'session'}};
    const events = [
        {type: 'stream:thinking', delta: 'Reason'}, {type: 'stream:content', delta: 'First'}, {type: 'stream:content', delta: ' second'},
        {type: 'tool:queued', call: {toolId: 'tool', name: 'Test'}},
        {type: 'tool:running', call: {toolId: 'tool', name: 'Test'}},
        {type: 'tool:success', call: {toolId: 'tool', name: 'Test', result: 'Result'}},
        {type: 'tool:error', call: {toolId: 'failed', name: 'Test', error: 'Denied'}},
    ];
    const handle = {async *events() {for (const payload of events) yield {type: 'agent.event', payload};}};
    await coordinator.consumeEvents(handle, execution, {output: false}, []);
    const updates = observations.filter(item => item.type === 'message:updated');
    expect(updates.map(item => item.root.data)).toMatchObject([{thought: 'Reason', output: ''}, {output: 'First'}, {output: 'First second'}]);
    expect(observations.find(item => item.type === 'tool:running')!.root.children[0].status).toBe('running');
    expect(observations.find(item => item.type === 'tool:success')!.root.children[0]).toMatchObject({status: 'success', data: {output: 'Result'}});
    expect(observations.find(item => item.type === 'tool:error')!.root.children[1]).toMatchObject({status: 'failed', data: {error: 'Denied'}});
});

it('keeps reused provider call IDs separate in progress, execution trees and restored rounds', async () => {
    const state = new SessionState('s');
    const root: ExecutionNode = {id: 'root', executorType: 'agent', executorId: 'a', name: 'Agent',
        status: 'running', startTime: 0, data: {}, children: []};
    state.addPendingAssistantMessage({id: 'root', role: 'assistant', timestamp: 0, executionRoot: root});
    const emitSession = vi.fn();
    const coordinator = new ConversationRunCoordinator({eventBus: {emitSession}} as never) as any;
    const calls: never[] = [];
    const events = [1, 2].flatMap(round => {
        const call = {toolId: 'same', name: 'Read', invocationId: `tool-${round}-same`};
        return [{type: 'tool:running', call: {...call, input: {round}}}, {type: 'tool:progress', call: {...call, progress: {message: '...'}}},
            {type: 'tool:success', call: {...call, result: String(round)}}];
    });
    const handle = {async *events() {for (const payload of events) yield {type: 'agent.event', taskId: 't', payload};}};
    await coordinator.consumeEvents(handle, {state, rootNodeId: 'root', task: {sessionId: 's'}}, {output: false}, calls);
    const nodes = state.getSessions()[0].executionRoot!.children;
    expect(nodes).toMatchObject([{data: {input: {round: 1}, output: '1'}}, {data: {input: {round: 2}, output: '2'}}]);
    const saved = toolCallsFromResult(failedToolResult(calls));
    expect(saved.map(item => item.toolId)).toEqual(nodes!.map(node => node.id));
    expect(saved.map(item => item.result)).toEqual(['1', '2']);
    const updates = emitSession.mock.calls.filter(([,event]) => event.type === 'tool:progress').map(([,event]) => event.call);
    expect(updates).toMatchObject([{toolId: 'same', invocationId: nodes![0].id, input: {round: 1}},
        {toolId: 'same', invocationId: nodes![1].id, input: {round: 2}}]);
});
