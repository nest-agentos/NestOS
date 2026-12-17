import {FlowCommand} from '@nestos/llm-flow/contracts';
import { expect, it, vi } from 'vitest';
import {createOperationLedger, type OperationLedger, type OperationRecord} from '@nestos/llm-ui';
import {FlowInvocationCommand, SessionCommand} from '@nestos/llm-session/contracts';
import type { ICommandBus, SessionGroup, SessionViewPort } from '@nestos/llm-session/contracts';
import type {SessionInstructionQueue} from '@nestos/llm-session/contracts';
import { createSessionChatBinding } from './session';

vi.mock('@nestos/llm-ui', async () => ({...(await vi.importActual<typeof import('@nestos/llm-ui')>('@nestos/llm-ui')), createChatView: vi.fn()}));

it('opens the latest complete turns and prepends older history without dropping the visible window', async () => {
    const host = fixture();
    const turn = (id: string): SessionGroup[] => (['user', 'assistant'] as const).map(role => ({
        id: id + role, role, roundId: id, timestamp: 1,
    }));
    let groups = ['a', 'b', 'c', 'd'].flatMap(turn);
    host.options.session.getSessions = () => groups;
    const binding = createSessionChatBinding({...host.options, historyPageSize: 3});
    const ids = () => binding.source.getSnapshot().messages.map(message => message.id);
    expect(ids()).toEqual(['cuser', 'cassistant', 'duser', 'dassistant']);
    expect(binding.source.getSnapshot().hasEarlier).toBe(true);
    groups = [...groups, ...turn('e')]; host.listeners.forEach(listener => listener());
    expect(ids()).toHaveLength(6);
    expect(ids()[0]).toBe('cuser');
    await binding.actions.loadEarlier!({signal: new AbortController().signal});
    expect(ids()[0]).toBe('auser');
    expect(binding.source.getSnapshot().hasEarlier).toBe(false);
    binding.dispose();
});

it('renders the target open snapshot while the live history catches up', () => {
    const host = fixture(), user: SessionGroup = {id: 'input', role: 'user', content: 'Test', timestamp: 1};
    const assistant: SessionGroup = {id: 'output', role: 'assistant', timestamp: 2};
    const initial = {sessionId: 'session', sessions: [user, assistant], status: 'completed' as const, isRunning: false};
    let observed = {...initial, sessions: [assistant]};
    const session = {...host.options.session, getSnapshot: () => observed};
    const binding = createSessionChatBinding({...host.options, session, initialSnapshot: initial});
    expect(binding.source.getSnapshot().messages.map(message => message.id)).toEqual(['input', 'output']);
    observed = {...initial, sessions: [...initial.sessions, {...user, id: 'new-input'}]};
    host.listeners.forEach(listener => listener());
    expect(binding.source.getSnapshot().messages.map(message => message.id)).toEqual(['input', 'output', 'new-input']);
    binding.dispose();
});

function fixture(input?: OperationRecord['input']) {
    let committed = false, groups: SessionGroup[] = [];
    let queue: SessionInstructionQueue | undefined;
    const listeners = new Set<() => void>();
    let record: OperationRecord = { context: { operationId: 'op', viewId: 'expired' }, conversationId: 'session',
        kind: 'send', input: input ?? { text: 'hello' }, status: 'unknown' };
    const target = (input as {target?: import('@nestos/llm-flow/contracts').TargetRef})?.target;
    if (target) record = {...record, input: {...input as object, sessionRequest: {expectedSessionId: 'session', target, expectedTarget: target,
        source: {kind: 'composer', text: 'hello', attachments: [], values: {}},
        submission: {id: 'op', source: {kind: 'conversation', ownerId: 'session', id: 'op'}}}} as unknown as OperationRecord['input']};
    const operations: OperationLedger = { getSnapshot: () => [record], subscribe: () => () => {}, register: async () => {}, settle: async () => {} };
    const execute = vi.fn(async (_name: string, _args?: unknown) => 'in-memory-request');
    const hasCommittedSubmission = vi.fn(async () => committed);
    const session = { id: 'session', getSnapshot: () => ({instructionQueue: queue}), getSessions: () => groups, isGenerating: () => false,
        onEvent(callback: () => void) { listeners.add(callback); return () => { listeners.delete(callback); }; } } as unknown as SessionViewPort;
    const options = { session, commands: { execute } as unknown as ICommandBus, operations, hasCommittedSubmission };
    return { options, execute, hasCommittedSubmission, record, listeners,
        commit() { committed = true; },
        acceptQueue(ownerId = 'session') {
            queue = {sessionId: 'session', revision: 1, paused: false, items: [{id: 'op', text: 'hello', files: [], agentId: 'default',
                createdAt: 1, branch: 'main', state: 'pending', sendIntent: {execution: {kind: 'agent', agentId: 'default'},
                    branch: {mode: 'continue'}, retention: {mode: 'persistent'},
                    submission: {id: 'op', source: {kind: 'conversation', ownerId, id: 'op'}}}}]};
            listeners.forEach(listener => listener());
        },
        emit() { groups = [{ id: 'round-op-user', role: 'user', content: 'hello', timestamp: 1 } as SessionGroup]; listeners.forEach(listener => listener()); },
    };
}

it('matches frozen submission identity for both visible and older indexed turns without extra receipt queries', async () => {
    const source = {kind: 'project-draft', ownerId: 'project', id: 'draft'};
    const host = fixture({sessionRequest: {submission: {id: 'op', source}}} as unknown as OperationRecord['input']);
    host.options.session.getSessions = () => [
        {id: 'round-op-user', roundId: 'op', role: 'user', timestamp: 1, committedSource: source},
        {id: 'new', role: 'assistant', timestamp: 2},
    ];
    const binding = createSessionChatBinding({...host.options, historyPageSize: 1});
    await binding.actions.loadEarlier!({signal: new AbortController().signal});
    expect(binding.source.getSnapshot().messages[0].acceptance).toBe('confirmed');
    expect(host.hasCommittedSubmission).not.toHaveBeenCalled();
    binding.dispose();
});

it('requires explicit receipt evidence when the indexed source belongs to another owner', async () => {
    const host = fixture();
    host.options.session.getSessions = () => [{id: 'round-op-user', roundId: 'op', role: 'user', timestamp: 1,
        committedSource: {kind: 'conversation', ownerId: 'other', id: 'op'}}];
    const binding = createSessionChatBinding(host.options);
    await vi.waitFor(() => expect(host.hasCommittedSubmission).toHaveBeenCalledOnce());
    expect(binding.source.getSnapshot().messages[0].acceptance).toBe('optimistic');
    binding.dispose();
});

it('projects restored assistant history into the markdown view', () => {
    const host = fixture(), path = '/work/tools/cells/src/http/agent_mcp.rs:26';
    const group: SessionGroup = {id: 'round-fixture-round-assistant', role: 'assistant', timestamp: 1,
        executionRoot: {id: 'fixture-round', executorId: '', executorType: 'agent', name: 'Assistant', status: 'success', startTime: 1,
            data: {output: `Command output: ${path}`}, children: []}};
    const session = {...host.options.session, getSessions: () => [group]} as SessionViewPort;
    const binding = createSessionChatBinding({...host.options, session, branch: () => 'main'});
    expect(binding.source.getSnapshot().messages).toMatchObject([{role: 'assistant', parts: [{kind: 'markdown', text: `Command output: ${path}`}]}]);
    binding.dispose();
});

it('refreshes the bound transcript without replacing the editor or querying targets', async () => {
    const host = fixture(), reportClientDiagnostic = vi.fn();
    let groups: SessionGroup[] = [];
    const session = {...host.options.session, getSessions: () => groups, refreshHistory: vi.fn(async () => {
        groups = [{id: 'latest-assistant', role: 'assistant', timestamp: 1,
            executionRoot: {id: 'latest', executorId: '', executorType: 'agent', name: 'Assistant',
                status: 'success', startTime: 1, endTime: 2, data: {output: 'Refreshed answer'}, children: []}}];
    })};
    const binding = createSessionChatBinding({...host.options, session, branch: () => 'main', reportClientDiagnostic,
        targetSelection: true, initialTargets: {entries: [], issues: []}});
    const viewId = binding.source.getSnapshot().viewId;
    await Promise.all([binding.source.refresh!(), binding.source.refresh!()]);
    expect(session.refreshHistory).toHaveBeenCalledExactlyOnceWith('session', 'main');
    expect(host.execute).not.toHaveBeenCalled();
    expect(binding.source.getSnapshot()).toMatchObject({viewId, messages: [{role: 'assistant', parts: [{text: 'Refreshed answer'}]}]});
    await binding.refreshCommittedResponse(2);
    expect(session.refreshHistory).toHaveBeenCalledOnce();
    groups = []; host.listeners.forEach(listener => listener());
    await binding.refreshCommittedResponse(3);
    expect(session.refreshHistory).toHaveBeenCalledTimes(2);
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        code: 'SESSION_RESPONSE_NOT_PROJECTED', sessionId: 'session', stage: 'committed-response',
    }));
    binding.dispose();
});

it('does not acknowledge a Session request that has only entered the in-memory queue', async () => {
    const host = fixture(), binding = createSessionChatBinding(host.options);
    const receipt = await binding.actions.send!({ text: 'hello', attachments: [] }, { operationId: 'op', viewId: binding.source.getSnapshot().viewId });
    expect(host.execute).toHaveBeenCalledOnce(); expect(receipt.status).toBe('unknown');
    expect(host.hasCommittedSubmission).toHaveBeenCalledWith({ id: 'op', source: { kind: 'conversation', ownerId: 'session', id: 'op' } });
    binding.dispose();
});

it.each([false, true])('reuses the first admission receipt and only inspects when the submit response is lost (%s)', async lost => {
    const target = {kind: 'flow' as const, id: 'worker', version: '1', digest: 'a'.repeat(64)}, input = {text: 'hello', attachments: [], target};
    const host = fixture({...input});
    if (lost) host.execute.mockRejectedValueOnce(new Error('Response lost'));
    host.execute.mockResolvedValue({operationId: 'op', status: 'accepted', evidence: 'queue'} as never);
    const binding = createSessionChatBinding({...host.options, targetSelection: true, initialTargets: {entries: [{target, name: 'Worker'}], issues: []}});
    const send = binding.actions.send!(input, {operationId: 'op', viewId: binding.source.getSnapshot().viewId});
    if (lost) await expect(send).rejects.toThrow('Response lost');
    else await expect(send).resolves.toMatchObject({operationId: 'op', status: 'accepted'});
    expect(await binding.actions.reconcile!('op')).toMatchObject({status: 'accepted'});
    expect(host.execute.mock.calls.map(([name]) => name)).toEqual(lost ? [SessionCommand.Submit, SessionCommand.InspectSubmissionReceipt] : [SessionCommand.Submit]);
    binding.dispose();
});

it('does not acknowledge a matching queue ID when the frozen target input conflicts with its durable receipt', async () => {
    const host = fixture({text: 'Different input', attachments: [], target: {kind: 'flow', id: 'worker', version: '1', digest: 'published'}});
    host.execute.mockRejectedValue(Object.assign(new Error('Accepted input differs'), {code: 'QUEUE_CONFLICT'}));
    const onError = vi.fn(), binding = createSessionChatBinding({...host.options, onError});
    host.acceptQueue();
    await expect(binding.actions.reconcile!('op')).rejects.toMatchObject({code: 'QUEUE_CONFLICT'});
    expect(binding.source.getSnapshot().operationReceipts).toEqual([]);
    expect(host.hasCommittedSubmission).not.toHaveBeenCalled();
    binding.dispose();
});

it('reconciles the persisted original branch after reopening a different observation binding', async () => {
    const host = fixture(), operations = createOperationLedger(); let branch = 'main';
    const session = {...host.options.session, getSnapshot: () => ({view: {manifest: {currentBranch: branch}}})} as unknown as SessionViewPort;
    const options = {...host.options, session, operations};
    const original = createSessionChatBinding(options), target = {kind: 'flow', id: 'worker', version: '1', digest: 'published'};
    await original.operations.register({context: {operationId: 'reopen', viewId: original.source.getSnapshot().viewId},
        conversationId: 'session', kind: 'send', status: 'unknown', input: {text: 'Frozen input', attachments: [], target}});
    original.dispose(); branch = 'review';
    host.execute.mockResolvedValue({operationId: 'reopen', status: 'accepted'} as never);
    const reopened = createSessionChatBinding(options);
    expect(await reopened.actions.reconcile!('reopen')).toMatchObject({status: 'accepted'});
    expect(host.execute).toHaveBeenCalledWith(SessionCommand.InspectSubmissionReceipt, expect.objectContaining({
        expectedSessionId: 'session', expectedBranch: 'main', expectedTarget: target,
        source: {kind: 'composer', text: 'Frozen input', attachments: [], values: {}},
    }));
    expect(host.execute).toHaveBeenCalledOnce(); reopened.dispose();
});

it('projects durable queue acceptance without confirming an optimistic history message', async () => {
    const host = fixture({text: '', target: {kind: 'flow', id: 'worker', version: '1', digest: 'published'},
        input: {targetId: 'reader', signature: {id: 'flow', revision: 1, digest: 'published'}, values: {count: 0}}});
    host.execute.mockResolvedValue({operationId: 'op', status: 'accepted'} as never);
    const binding = createSessionChatBinding(host.options);
    host.acceptQueue('another-session');
    expect(binding.source.getSnapshot().operationReceipts).toEqual([]);
    host.acceptQueue();
    await vi.waitFor(() => expect(binding.source.getSnapshot().operationReceipts).toEqual([{status: 'accepted', operationId: 'op'}]));
    expect(binding.source.getSnapshot().messages).toEqual([]);
    expect(binding.source.getSnapshot().operationReceipts).toEqual([{status: 'accepted', operationId: 'op'}]);
    expect(await binding.actions.reconcile!('op')).toMatchObject({status: 'accepted'});
    host.emit(); await vi.waitFor(() => expect(host.hasCommittedSubmission).toHaveBeenCalled());
    expect(binding.source.getSnapshot().messages[0].acceptance).toBe('optimistic');
    expect(binding.source.getSnapshot().messages[0].parts).toContainEqual({id: 'arguments', kind: 'json', value: {count: 0}});
    host.commit(); host.emit();
    await vi.waitFor(() => expect(binding.source.getSnapshot().messages[0].acceptance).toBe('confirmed'));
    binding.dispose();
});

it('routes contributed commands and reconciliation through their owner instead of Session.Send', async () => {
    const host = fixture(), command = {id: 'view-copy', commandId: 'copy', source: {id: 'ui', label: 'UI'}, revision: 1,
        name: 'copy', description: 'Copy', kind: 'action' as const};
    const operations = {...host.options.operations, getSnapshot: () => [{...host.record, kind: 'command' as const}]};
    const execute = vi.fn(async (_input, context) => ({status: 'unknown' as const, operationId: context.operationId, message: 'pending'}));
    const reconcile = vi.fn(async operationId => ({status: 'accepted' as const, operationId}));
    const binding = createSessionChatBinding({...host.options, operations, composerCommands: {getSnapshot: () => [command], execute, reconcile}});
    const context = {operationId: 'op', viewId: binding.source.getSnapshot().viewId};
    const receipt = await binding.actions.command!({target: {id: command.id, expectedRevision: 1}, kind: 'action', text: '/copy', arguments: ''}, context);
    expect(receipt.status).toBe('unknown'); expect(host.execute).not.toHaveBeenCalled();
    expect(await binding.actions.reconcile!('op')).toMatchObject({status: 'accepted'});
    expect(reconcile).toHaveBeenCalledWith('op'); expect(host.hasCommittedSubmission).not.toHaveBeenCalled();
    binding.dispose();
});

it('confirms observed messages from backend evidence independently of the operation ledger status', async () => {
    const host = fixture(), binding = createSessionChatBinding(host.options);
    host.emit(); await vi.waitFor(() => expect(host.hasCommittedSubmission).toHaveBeenCalledOnce());
    expect(binding.source.getSnapshot().messages[0].acceptance).toBe('optimistic');
    host.commit(); host.emit();
    await vi.waitFor(() => expect(binding.source.getSnapshot().messages[0].acceptance).toBe('confirmed'));
    expect(host.record.status).toBe('unknown'); expect(binding.source.getSnapshot().messages[0].submissionId).toBe('op');
    binding.dispose();
});

it('acknowledges durable submissions and can reconcile after its view has expired', async () => {
    const host = fixture(), binding = createSessionChatBinding(host.options); host.commit();
    expect(await binding.actions.send!({ text: 'hello', attachments: [] }, { operationId: 'op', viewId: binding.source.getSnapshot().viewId }))
        .toMatchObject({ status: 'accepted', operationId: 'op' });
    binding.dispose();
    expect(await binding.actions.reconcile!('op')).toMatchObject({ status: 'accepted', operationId: 'op' });
    expect(host.listeners.size).toBe(0);
});

it('does not publish a late backend confirmation after disposal', async () => {
    const host = fixture(); let finish!: (committed: boolean) => void;
    host.hasCommittedSubmission.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const binding = createSessionChatBinding(host.options); host.emit();
    await vi.waitFor(() => expect(host.hasCommittedSubmission).toHaveBeenCalledOnce());
    const snapshot = binding.source.getSnapshot(); binding.dispose(); finish(true);
    await Promise.resolve(); await Promise.resolve();
    expect(binding.source.getSnapshot()).toBe(snapshot);
});


it('routes recovered Flow controls to Kernel receipts rather than composer commands or message admission', async () => {
    const host = fixture(), operations = createOperationLedger();
    await operations.register({context: {operationId: 'control', viewId: 'flow-control'}, conversationId: 'session', kind: 'command',
        input: {protocol: 'flow-control-v1', taskId: 'root', action: 'resume', expectedEpoch: 3}, status: 'unknown'});
    const execute = vi.fn(async () => ({requestId: 'control', action: 'run', expectedEpoch: 3, accepted: {requestId: 'control'}}));
    const reconcile = vi.fn(), binding = createSessionChatBinding({...host.options, operations, commands: {execute} as unknown as ICommandBus,
        composerCommands: {getSnapshot: () => [], execute: vi.fn(), reconcile}});
    try {
        expect(await binding.actions.reconcile!('control')).toMatchObject({status: 'accepted'});
        expect(execute).toHaveBeenCalledWith(FlowCommand.RunControlReceipt, {sessionId: 'session', taskId: 'root', requestId: 'control'});
        expect(reconcile).not.toHaveBeenCalled(); expect(host.hasCommittedSubmission).not.toHaveBeenCalled();
    } finally {binding.dispose();}
});


it('reconciles frozen child submissions through original host admission without executing a composer command', async () => {
    const host = fixture(), operations = createOperationLedger();
    const request = {sessionId: 'session', requestId: 'invocation', execution: 'child', flowId: 'f', revision: 1, parameters: {}};
    await operations.register({context: {operationId: 'invocation', viewId: 'expired'}, conversationId: 'session', kind: 'command',
        input: {protocol: 'flow-invocation-v1', request}, status: 'unknown'});
    const execute = vi.fn(async () => [{...request, rootTaskId: 'root', executionSessionId: 'child'}]);
    const reconcile = vi.fn(), binding = createSessionChatBinding({...host.options, operations, commands: {execute} as unknown as ICommandBus,
        composerCommands: {getSnapshot: () => [], execute: vi.fn(), reconcile}});
    try {
        expect(await binding.actions.reconcile!('invocation')).toMatchObject({status: 'accepted'});
        expect(execute).toHaveBeenCalledTimes(1); expect(execute).toHaveBeenCalledWith(FlowInvocationCommand.List, {sessionId: 'session'});
        expect(reconcile).not.toHaveBeenCalled(); expect(host.hasCommittedSubmission).not.toHaveBeenCalled();
    } finally {binding.dispose();}
});

it('restores direct Flow nodes as separate editor documents instead of flat Markdown', () => {
    const host = fixture();
    const child = {id: 'review-node', executorId: 'task-review', executorType: 'composite', name: 'Review', status: 'success',
        data: {input: {text: 'request'}, output: 'review result', metaInfo: {flowInteraction: true}}, children: []};
    const groups = [{id: 'response', role: 'assistant', timestamp: 1, executionRoot: {
        ...child, id: 'root', name: 'Flow', data: {output: 'final result'}, children: [child],
    }}] as unknown as SessionGroup[];
    const session = {...host.options.session, getSessions: () => groups};
    const binding = createSessionChatBinding({...host.options, session});
    const parts = binding.source.getSnapshot().messages[0].parts;
    expect(parts.map(part => [part.id, part.kind])).toEqual([['review-node', 'extension'], ['root', 'extension']]);
    expect(parts[0]).toMatchObject({type: 'mindos.flow-node-document', data: {text: expect.stringContaining('review result')}});
    expect(parts[1]).toMatchObject({data: {text: 'final result'}});
    binding.dispose();
});

it('loads approval on retained view activation from the bound branch while live rows lack the execution link', async () => {
    const host = fixture(), user: SessionGroup = {id: 'input', role: 'user', timestamp: 1};
    const initial = {sessionId: 'session', sessions: [user], status: 'running' as const, isRunning: true};
    const live = {...initial, sessions: [user, {id: 'reply', role: 'assistant' as const, timestamp: 2, content: 'Latest'}]};
    const session = {...host.options.session, getSnapshot: () => live, getSessions: () => live.sessions};
    const approval = {id: 'approval', kind: 'approval', status: 'pending', requestedAt: 1, prompt: 'Authorize tool'};
    const readExecution = vi.fn(async () => [{id: 'task', sessionId: 'session', rootTaskId: 'task', status: 'waiting',
        epoch: 0, interactions: {approval}}] as never);
    const binding = createSessionChatBinding({...host.options, session, branch: () => 'main', readExecution, kernel: {} as never});
    try {
        expect(readExecution).not.toHaveBeenCalled();
        await binding.refreshBoundExecution({...initial, sessions: [{...user, execution: {taskId: 'task', role: 'primary'}}]});
        expect(readExecution).toHaveBeenCalledExactlyOnceWith('session');
        expect(binding.source.getSnapshot()).toMatchObject({execution: 'waiting-input',
            interactions: [{id: JSON.stringify(['task', 'approval']), kind: 'approval', state: 'pending'}]});
        expect(binding.source.getSnapshot().messages.map(message => message.id)).toEqual(['input', 'reply']);
        expect(binding.source.getSnapshot().allowed).toContain('respond');
    } finally {binding.dispose();}
});

it('shows an interrupted model response even with a collapsed queue and clears it after settlement', () => {
    const host = fixture();
    host.acceptQueue();
    const queue = host.options.session.getSnapshot!().instructionQueue!;
    queue.items[0].state = 'dispatching';
    queue.items[0].observation = {lastProgressAt: 1, code: 'LLM_INDETERMINATE'};
    const binding = createSessionChatBinding({...host.options, instructionQueue: true});
    try {
        expect(binding.source.getSnapshot()).toMatchObject({execution: 'unknown',
            error: {code: 'LLM_INDETERMINATE', message: expect.stringContaining('中断')}});
        expect(host.execute).not.toHaveBeenCalled();
        queue.items = [];
        host.listeners.forEach(listener => listener());
        expect(binding.source.getSnapshot().execution).toBe('idle');
        expect(binding.source.getSnapshot().error).toBeUndefined();
    } finally {binding.dispose();}
});

it('updates an attached waiting task on effect changes without exposing provider text or losing cancellation', () => {
    const host = fixture(), session = {...host.options.session, isGenerating: () => true,
        getSessions: () => [{id: 'user', role: 'user', timestamp: 1, execution: {taskId: 'task', role: 'primary'}}] as SessionGroup[]};
    const task = {id: 'task', sessionId: 'session', rootTaskId: 'task', status: 'waiting' as const, epoch: 3, interactions: {}};
    const binding = createSessionChatBinding({...host.options, session, kernel: {} as never, initialExecution: [task]});
    try {
        const interrupted = {...task, control: {epoch: 3}, effects: {model: {status: 'indeterminate',
            error: {code: 'LLM_INDETERMINATE', message: 'sensitive provider data'}}}};
        expect(binding.observeAttachedExecution({...interrupted, rootTaskId: 'other', id: 'other'} as never)).toBe(false);
        expect(binding.source.getSnapshot().execution).toBe('running');
        binding.observeAttachedExecution(interrupted as never);
        expect(binding.source.getSnapshot()).toMatchObject({execution: 'unknown', error: {code: 'LLM_INDETERMINATE'},
            executionRef: '["task",3]', allowed: expect.arrayContaining(['cancel']), submissionMode: 'queue'});
        expect(JSON.stringify(binding.source.getSnapshot())).not.toContain('sensitive provider data');
        binding.observeAttachedExecution({...interrupted, effects: {}} as never);
        expect(binding.source.getSnapshot().error).toBeUndefined();
    } finally {binding.dispose();}
});

it('shows structural batch progress even before the assistant message and removes it on completion',()=>{
    const host=fixture(),binding=createSessionChatBinding(host.options);
    const output=JSON.stringify({tool:'session_batch',batchId:'sb-'+'1'.repeat(32),completed:10,total:50,failed:0,unknown:0,cancelled:0,
        groups:[{index:0,offset:0,count:10,state:'completed',childSessionId:'child-001',summary:'untrusted-content'}]});
    const emit=(type:string)=>host.listeners.forEach(listener=>(listener as (event:unknown)=>void)(
        {type,payload:{call:{toolId:'call',name:'session_batch',progress:{output}}}}));
    emit('tool:progress');
    const live=JSON.stringify(binding.source.getSnapshot().messages);
    expect(live).toContain('#/workbench/');
    expect(live).toContain('child-001');
    expect(live).not.toContain('untrusted-content');
    emit('tool:success');
    expect(JSON.stringify(binding.source.getSnapshot().messages)).not.toContain('child-001');
    binding.dispose();
});

it('keeps a failed authorization visible when the next prompt starts', () => {
    const host = fixture();
    host.options.session.getSessions = () => [
        {id: 'failed', role: 'assistant', timestamp: 1, executionRoot: {id: 'mail', status: 'failed',
            data: {error: 'TOOL_AUTH_REAUTHORIZE_REQUIRED'}}},
        {id: 'next', role: 'user', timestamp: 2, content: 'next'},
    ] as SessionGroup[];
    const binding = createSessionChatBinding(host.options);
    try {
        expect(binding.source.getSnapshot().messages[0].parts).toContainEqual(expect.objectContaining({
            kind: 'markdown', text: expect.stringMatching(/.+\(TOOL_AUTH_REAUTHORIZE_REQUIRED\)/),
        }));
    } finally {binding.dispose();}
});
