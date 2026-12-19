import type {ConversationControls, ConversationSnapshot} from '../contracts';
import { expect, it, vi } from 'vitest';

import {createOperationLedger, type OperationLedger} from '@nestos/llm-ui';
import { createNativeChatBinding } from './native';
import { ChatProjection } from './projection';
import {NativeComposerCapabilities} from './native-composer';
import {getLogger} from '@nestos/common';

vi.mock('@nestos/llm-ui', async () => ({ ...(await vi.importActual<typeof import('@nestos/llm-ui')>('@nestos/llm-ui')), createChatView: vi.fn() }));
it('folds native context only by explicit provenance and leaves actual prompts visible', async () => {
    const host = fixture(), rules = '# AGENTS.md instructions for /project';
    host.emit({messages: [
        {id: 'context', role: 'user', text: rules, contentParts: [rules, '<environment_context>'],
            contentPartKinds: ['agents_md.instructions', 'environments.environment_context']},
        {id: 'prompt', role: 'user', text: rules, contentParts: [rules], contentPartKinds: ['user.text']},
        {id: 'legacy', role: 'user', text: rules},
        {id: 'unknown', role: 'user', text: rules, contentParts: [rules], contentPartKinds: ['unknown']},
        {id: 'misaligned', role: 'user', text: rules, contentParts: [rules], contentPartKinds: ['agents_md.instructions', 'user.text']},
    ]});
    const binding = await createNativeChatBinding(host.options);
    const messages = binding.source.getSnapshot().messages;
    expect(messages[0].role).toBe('system');
    expect(messages[0].parts).toEqual([
        expect.objectContaining({text: rules, disclosureLabel: expect.any(String), source: 'context'}),
        expect.objectContaining({text: '<environment_context>', disclosureLabel: expect.any(String), source: 'context'}),
    ]);
    for (const message of messages.slice(1)) {
        expect(message.role).toBe('user');
        expect(message.parts[0]).not.toHaveProperty('disclosureLabel');
        expect(message.parts[0]).not.toHaveProperty('source');
    }
    binding.dispose();
});
it('matches the submission receipt to the actual prompt after automatically injected context', async () => {
    const host = fixture(), operations = createOperationLedger(), turnId = 'turn';
    await operations.register({context: {operationId: 'original', viewId: 'old'}, conversationId: 'native',
        kind: 'send', status: 'submitting', input: 'prompt'});
    host.emit({submission: {id: 'original', status: 'accepted', turnId}, messages: [
        {id: 'context', role: 'user', turnId, text: 'rules', contentPartKinds: ['agents_md.instructions']},
        {id: 'submitted:turn', role: 'user', turnId, text: 'prompt'},
        {id: 'prompt', role: 'user', turnId, text: 'prompt', contentPartKinds: ['user.text']},
    ]});
    const binding = await createNativeChatBinding({...host.options, operations});
    const snapshot = binding.source.getSnapshot();
    expect(snapshot.messages[0]).toMatchObject({id: 'context', role: 'system', submissionId: undefined});
    expect(snapshot.messages.map(message => message.id)).toEqual(['context', 'prompt']);
    expect(snapshot.messages[1].submissionId).toBe('original');
    expect(snapshot.operationReceipts).toContainEqual({operationId: 'original', status: 'accepted',
        submissionRef: 'original', observedUserMessageId: 'prompt'});
    host.emit({messages: [{id: 'submitted:turn', role: 'user', turnId, text: 'prompt'}]});
    expect(binding.source.getSnapshot().messages[0]).toMatchObject({submissionId: 'original', acceptance: 'optimistic'});
    expect(binding.source.getSnapshot().operationReceipts).toContainEqual({
        operationId: 'original', status: 'accepted', submissionRef: 'original',
    });
    binding.dispose();
});
it('explicitly reloads external history instead of waiting for another process to emit local events', async () => {
    const host = fixture();
    host.emit({observation: {scope: 'external', execution: 'unknown', source: 'history', observedAt: Date.now(),
        connection: 'online', stale: false, receiptUnknown: false}});
    const read = vi.spyOn(host.controls, 'read'), refresh = vi.spyOn(host.controls, 'refresh');
    const binding = await createNativeChatBinding(host.options);
    const before = read.mock.calls.length;
    await binding.source.refresh();
    expect(read).toHaveBeenCalledTimes(before + 1); expect(refresh).not.toHaveBeenCalled();
    binding.dispose();
});
it('reconciles query reports through the read-only owner without consulting native mutation receipts', async () => {
    const host = fixture(), operations = createOperationLedger();
    await operations.register({context: {operationId: 'query', viewId: 'old'}, conversationId: 'native', kind: 'command',
        input: {execution: 'query', kind: 'action'}, status: 'unknown'});
    host.controls.reconcileQuery = vi.fn(async () => host.state());
    const binding = await createNativeChatBinding({...host.options, operations});
    expect(await binding.actions.reconcile!('query')).toMatchObject({status: 'unknown', operationId: 'query'});
    host.emit({queryReceipts: [{id: 'query', status: 'accepted'}]});
    expect(await binding.actions.reconcile!('query')).toMatchObject({status: 'accepted', operationId: 'query'});
    expect(host.reconcile).not.toHaveBeenCalled(); expect(host.controls.reconcileQuery).toHaveBeenCalledTimes(2); binding.dispose();
});
it('queries a pending native submission through the independent port and projects only its durable query receipt', async () => {
    const host = fixture(), operations = createOperationLedger();
    const descriptor = {name: 'session:status', description: 'State', kind: 'action' as const, execution: 'query' as const, revision: 'native-v1'};
    host.controls.commands = vi.fn(async () => [descriptor]); host.controls.command = vi.fn();
    host.emit({supportsSlashCommands: true, slashCommands: [descriptor], canSend: false, canCommand: false, canQueryCommand: true,
        pending: true, submission: {id: 'original', status: 'pending'}});
    host.controls.queryCommand = vi.fn(async (_name, _args, operationId) => {
        host.emit({queryReceipts: [{id: operationId!, status: 'accepted'}], messages: [{id: `command:${operationId}`, role: 'system', text: 'Observed state'}]});
        return host.state();
    });
    const binding = await createNativeChatBinding({...host.options, operations});
    const command = binding.source.getSnapshot().commands![0];
    vi.mocked(host.controls.commands!).mockRejectedValue(new Error('Native directory is blocked'));
    expect(command.disabled).toBe(false);
    const context = {operationId: 'read-state', viewId: binding.source.getSnapshot().viewId};
    const input = {target: {id: command.id, expectedRevision: command.revision}, kind: 'action' as const, text: '/session:status', arguments: ''};
    await operations.register({context, conversationId: 'native', kind: 'command', input, status: 'submitting'});
    expect(await binding.actions.command!(input, context)).toMatchObject({status: 'accepted', operationId: 'read-state'});
    expect(host.controls.queryCommand).toHaveBeenCalledWith(descriptor.name, '', 'read-state', descriptor);
    expect(host.controls.command).not.toHaveBeenCalled(); expect(host.state().submission).toEqual({id: 'original', status: 'pending'});
    expect(binding.source.getSnapshot().operationReceipts).toContainEqual(expect.objectContaining({status: 'accepted', operationId: 'read-state'}));
    expect(binding.source.getSnapshot().messages[0].role).toBe('system'); binding.dispose();
});
it('keeps input available while showing that only read-only native commands were discovered', async () => {
    const host = fixture(); host.emit({commandCatalogObservation: {complete: false, code: 'DSH_SESSION_NOT_ATTACHED'}});
    const binding = await createNativeChatBinding(host.options);
    expect(binding.source.getSnapshot().allowed).toContain('send');
    expect(binding.source.getSnapshot().error).toMatchObject({code: 'DSH_SESSION_NOT_ATTACHED'});
    host.emit({commandCatalogObservation: {complete: true}});
    expect(binding.source.getSnapshot().error).toBeUndefined(); binding.dispose();
});

it('refreshes the native command directory after explicit ownership changes', async () => {
    const observation: NonNullable<ConversationSnapshot['observation']> = {execution: 'idle', scope: 'external', source: 'history',
        observedAt: Date.now(), connection: 'online', stale: false, receiptUnknown: false};
    const host = fixture(); host.emit({supportsSlashCommands: true, observation});
    host.controls.commands = vi.fn(async () => [{name: 'session:status', description: 'State', kind: 'action' as const}]);
    const capabilities = new NativeComposerCapabilities(host.controls);
    await capabilities.load(host.state()); await capabilities.load(host.state());
    expect(host.controls.commands).toHaveBeenCalledOnce();
    host.emit({observation: {...observation, scope: 'controlled'}});
    await capabilities.load(host.state()); expect(host.controls.commands).toHaveBeenCalledTimes(2); capabilities.dispose();
});
function deferred<T>() {
    let resolve!: (value: T) => void, reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject };
}
it('rejects structured arguments when the native target has no declared mapping', async () => {
    const host = fixture(); host.controls.enqueue = vi.fn();
    const binding = await createNativeChatBinding(host.options);
    expect(await binding.actions.send!({text: 'Original', attachments: [], input: {targetId: 'native',
        signature: {id: 'flow', revision: 1, digest: 'one'}, values: {count: 0}}},
        {operationId: 'unsupported', viewId: binding.source.getSnapshot().viewId}))
        .toMatchObject({status: 'rejected', code: 'UNSUPPORTED_INPUT'});
    expect(host.controls.enqueue).not.toHaveBeenCalled(); binding.dispose();
});
it('does not associate another conversation or an action command with the current user turn', async () => {
    const host = fixture(), operations = createOperationLedger();
    for (const [operationId, conversationId, kind, input] of [
        ['other', 'another-conversation', 'send', {}], ['compact', 'native', 'command', {kind: 'action'}],
    ] as const) {
        await operations.register({context: {operationId, viewId: 'old'}, conversationId, kind, input, status: 'submitting'});
        await operations.settle({status: 'accepted', operationId, submissionRef: 'same-turn'});
    }
    host.emit({messages: [{id: 'user', role: 'user', text: 'Original input', turnId: 'same-turn'}]});
    const binding = await createNativeChatBinding({...host.options, operations});
    expect(binding.source.getSnapshot().messages[0].submissionId).toBeUndefined(); binding.dispose();
});
it('accepts native queued input during an active turn and preserves its history association after draining', async () => {
    const host = fixture(), operations = createOperationLedger();
    host.emit({canQueue: true, canSend: false, active: true});
    host.controls.enqueue = vi.fn(async (_text, _files, _selection, id) => {
        host.emit({instructionQueue: {revision: 1, paused: false, acceptedIds: [id!], submissions: [{id: id!}], items: []}});
        return {...host.state(), submission: {id: id!, status: 'accepted' as const}};
    });
    const binding = await createNativeChatBinding({...host.options, operations});
    const context = {operationId: 'queued-input', viewId: binding.source.getSnapshot().viewId};
    await operations.register({context, conversationId: 'native', kind: 'send', input: {}, status: 'submitting'});
    expect(binding.source.getSnapshot().allowed).toContain('send');
    const result = await binding.actions.send!({text: 'Next', attachments: []}, context);
    expect(result).toMatchObject({status: 'accepted', operationId: 'queued-input'});
    expect(host.controls.enqueue).toHaveBeenCalledWith('Next', [], undefined, 'queued-input');
    expect(binding.source.getSnapshot().messages).toEqual([]);
    expect(binding.source.getSnapshot().operationReceipts).toContainEqual(expect.objectContaining({status: 'accepted', operationId: 'queued-input'}));
    await operations.settle(result);
    host.emit({instructionQueue: {revision: 4, paused: false, acceptedIds: ['queued-input'],
        submissions: [{id: 'queued-input', turnId: 'native-turn'}], items: []},
        messages: [{id: 'native-user', role: 'user', text: 'Next', turnId: 'native-turn'}]});
    expect(binding.source.getSnapshot().messages[0]).toMatchObject({id: 'native-user', submissionId: 'queued-input'});
    expect(binding.source.getSnapshot().operationReceipts).toContainEqual(expect.objectContaining({observedUserMessageId: 'native-user'}));
    binding.dispose();
});

it('routes declared state queries immediately and serial commands into the native queue', async () => {
    const host = fixture(); host.emit({supportsSlashCommands: true, canQueue: true, canCommand: true, canSend: false});
    host.controls.commands = vi.fn(async () => [
        {name: 'compact', description: 'Compact', kind: 'action' as const, execution: 'serial' as const, id: 'compact-definition', revision: 'one'},
        {name: 'session:status', description: 'State', kind: 'action' as const, execution: 'query' as const, id: 'status-definition', revision: 'one'},
    ]);
    host.controls.enqueue = vi.fn(async (_text, _files, _selection, id) => ({...host.state(), submission: {id: id!, status: 'accepted' as const}}));
    host.controls.command = vi.fn(async () => ({...host.state(), submission: {id: 'query', status: 'accepted' as const}}));
    const binding = await createNativeChatBinding(host.options);
    for (const [name, operationId] of [['compact', 'serial'], ['session:status', 'query']]) {
        const target = binding.source.getSnapshot().commands!.find(command => command.commandId === name)!;
        expect(target.disabled).toBe(false);
        expect(await binding.actions.command!({target: {id: target.id, expectedRevision: target.revision},
            kind: 'action', text: `/${name}`, arguments: ''}, {operationId, viewId: binding.source.getSnapshot().viewId})).toMatchObject({status: 'accepted'});
    }
    expect(host.controls.enqueue).toHaveBeenCalledOnce(); expect(host.controls.enqueue).toHaveBeenCalledWith('/compact', [], undefined, 'serial');
    expect(host.controls.command).toHaveBeenCalledWith('session:status', '', undefined, '/session:status', 'query',
        {id: 'status-definition', revision: 'one', kind: 'action', execution: 'query'});
    binding.dispose();
});
function fixture() {
    let state: ConversationSnapshot = { title: 'Native', messages: [], requests: [], canSend: true,
        canInterrupt: false, canRespond: true, pending: false, disconnected: false, gap: false };
    const listeners = new Set<() => void>();
    const read = vi.fn(async () => state), refresh = vi.fn(async () => state), earlier = vi.fn(async () => state);
    const controls = { read, refresh, loadEarlier: earlier, snapshot: () => state,
        subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } } as unknown as ConversationControls;
    const operations: OperationLedger = { getSnapshot: () => [], subscribe: () => () => {},
        register: async () => {}, settle: async () => {} };
    const reconcile = vi.fn(async (operationId: string) => ({ status: 'unknown' as const, operationId, message: 'Pending journal lookup' }));
    return { read, refresh, earlier, controls, listeners, reconcile,
        options: { conversationId: 'native', controls, operations, reconcile },
        state: () => state,
        emit(update: Partial<ConversationSnapshot>) { state = { ...state, ...update }; listeners.forEach(listener => listener()); },
    };
}
it('uses prepared history and fetches catalogs and metrics only when requested', async () => {
    const host = fixture(), pending = deferred<{models: []}>();
    host.emit({sessionId: 'native', supportsModels: true, supportsSlashCommands: true, supportsMetrics: true,
        messages: [{id: 'previous', role: 'assistant', text: 'Prepared history'}]});
    const models = vi.fn(() => pending.promise), commands = vi.fn(async () => []);
    const metrics = vi.fn(async () => host.state());
    Object.assign(host.controls, {models, commands, refreshMetrics: metrics});
    const binding = await createNativeChatBinding({...host.options, initial: {deferredMetadata: true, issues: {}}});
    expect(binding.source.getSnapshot().messages).toHaveLength(1);
    expect(host.read).not.toHaveBeenCalled();
    host.emit({title: 'Updated before mount'});
    for (const read of [models, commands, metrics]) expect(read).not.toHaveBeenCalled();
    binding.startMetadata();
    binding.startMetadata();
    for (const read of [models, commands]) expect(read).toHaveBeenCalledOnce();
    expect(metrics).not.toHaveBeenCalled();
    await binding.actions.refreshComposerIndicators?.();
    expect(metrics).toHaveBeenCalledOnce();
    expect(binding.source.getSnapshot().messages).toHaveLength(1);
    pending.resolve({models: []});
    binding.dispose();
});
it('discards an older refresh result after a newer native update', async () => {
    const host = fixture(), binding = await createNativeChatBinding(host.options), pending = deferred<ConversationSnapshot>();
    host.refresh.mockReturnValueOnce(pending.promise); const refreshing = binding.source.refresh();
    host.emit({ messages: [{ id: 'm', role: 'assistant', text: 'new output' }] });
    pending.resolve({ ...host.state(), messages: [{ id: 'm', role: 'assistant', text: 'old output' }] }); await refreshing;
    expect(binding.source.getSnapshot().messages[0].parts[0]).toMatchObject({ text: 'new output' }); binding.dispose();
});

it('keeps the last projection after catch-up failure and logs only safe observation metadata', async () => {
    const host = fixture(), binding = await createNativeChatBinding(host.options), previous = binding.source.getSnapshot();
    host.refresh.mockRejectedValueOnce(Object.assign(new Error('sensitive transport detail'), {code: 'ETIMEDOUT'}));
    try {
        await expect(binding.source.refresh()).rejects.toMatchObject({code: 'ETIMEDOUT'});
        expect(binding.source.getSnapshot()).toBe(previous);
        const entry = getLogger().query({modules: ['native-observation']}).find(entry => (entry.data as {result?: string})?.result === 'failure');
        expect(entry).toMatchObject({message: 'chat.native.observe', data: {operationId: expect.any(String),
            conversationId: 'native', stage: 'events', result: 'failure', code: 'ETIMEDOUT', durationMs: expect.any(Number)}});
        expect(JSON.stringify(entry)).not.toContain('sensitive transport detail');
        host.emit({messages: [{id: 'latest', role: 'assistant', text: 'Stream resumed'}]});
        expect(binding.source.getSnapshot().messages[0].parts[0]).toMatchObject({text: 'Stream resumed'});
    } finally {binding.dispose();}
});

it('projects model capabilities and forwards validated selections without using a local connection', async () => {
    const host = fixture(); host.emit({supportsModels: true});
    host.controls.models = vi.fn(async () => ({models: [{id: 'native', label: 'Native model', reasoningEfforts: [{id: 'high', label: 'High'}]}]}));
    host.controls.send = vi.fn(async () => ({...host.state(), submittedTurnId: 'turn'}));
    const binding = await createNativeChatBinding(host.options);
    const selectors = binding.source.getSnapshot().selectors!;
    expect(selectors[0].choices).toContainEqual({id: 'native', label: 'Native model'});
    expect(selectors[1].variants!.values.native.choices).toContainEqual({id: 'high', label: 'High'});
    const context = {operationId: 'send', viewId: binding.source.getSnapshot().viewId};
    expect(await binding.actions.send!({text: 'Prompt', attachments: [], selection: {modelId: 'native', reasoningEffort: 'high'}}, context)).toMatchObject({status: 'accepted'});
    expect(host.controls.send).toHaveBeenCalledWith('Prompt', [], {modelId: 'native', reasoningEffort: 'high'}, 'send');
    const invalid = await binding.actions.send!({text: 'Prompt', attachments: [], selection: {modelId: 'native', reasoningEffort: 'invalid'}}, context);
    expect(invalid).toMatchObject({status: 'rejected', code: 'INVALID_SELECTION'}); expect(host.controls.send).toHaveBeenCalledOnce(); binding.dispose();
});

it('validates a restored model selection when sending before deferred catalogs finish', async () => {
    const host = fixture();
    host.emit({supportsModels: true});
    const models = deferred<Awaited<ReturnType<NonNullable<ConversationControls['models']>>>>();
    host.controls.models = vi.fn(() => models.promise);
    host.controls.send = vi.fn(async () => ({...host.state(), submittedTurnId: 'turn'}));
    const binding = await createNativeChatBinding({...host.options, initial: {deferredMetadata: true, issues: {}}});
    const context = {operationId: 'send-with-model', viewId: binding.source.getSnapshot().viewId};
    const sending = binding.actions.send!({text: 'Prompt', attachments: [], selection: {modelId: 'native'}}, context);
    try {
        binding.startMetadata();
        expect(host.controls.models).toHaveBeenCalledOnce();
        expect(host.controls.send).not.toHaveBeenCalled();
        models.resolve({models: [{id: 'native', label: 'Native', reasoningEfforts: []}]});
        expect(await sending).toMatchObject({status: 'accepted'});
        expect(host.controls.send).toHaveBeenCalledExactlyOnceWith('Prompt', [], {modelId: 'native'}, context.operationId);
    } finally {binding.dispose();}
});

it('retries failed metadata with bounded backoff while keeping repeated snapshots quiet', async () => {
    vi.useFakeTimers();
    const host = fixture(); host.emit({supportsSlashCommands: true});
    host.controls.commands = vi.fn().mockRejectedValueOnce(new Error('Temporary')).mockResolvedValue([{name: 'compact', description: 'Compact', kind: 'action'}]);
    const capabilities = new NativeComposerCapabilities(host.controls);
    try {
        await capabilities.load(host.state()); await capabilities.load(host.state());
        expect(host.controls.commands).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1000); await capabilities.load(host.state());
        expect(host.controls.commands).toHaveBeenCalledTimes(2);
        expect(capabilities.catalog(host.state()).commands).toHaveLength(1);
        await capabilities.load(host.state()); expect(host.controls.commands).toHaveBeenCalledTimes(2);
    } finally {capabilities.dispose(); vi.useRealTimers();}
});

it('revalidates native commands without rereading history or unrelated model metadata', async () => {
    const host = fixture(); host.emit({supportsModels: true, supportsSlashCommands: true});
    host.controls.models = vi.fn(async () => ({models: []}));
    host.controls.commands = vi.fn(async () => [{name: 'compact', description: 'Compact', kind: 'action' as const}]);
    host.controls.command = vi.fn(async () => host.state());
    const binding = await createNativeChatBinding(host.options), target = binding.source.getSnapshot().commands![0];
    host.read.mockClear(); vi.mocked(host.controls.models!).mockClear();
    const input = {target: {id: target.id, expectedRevision: target.revision}, kind: target.kind, text: '/compact ', arguments: ''};
    const context = {operationId: 'compact', viewId: binding.source.getSnapshot().viewId};
    expect(await binding.actions.command!(input, context)).toMatchObject({status: 'accepted'});
    expect(host.read).not.toHaveBeenCalled(); expect(host.controls.models).not.toHaveBeenCalled();
    expect(host.controls.command).toHaveBeenCalledWith('compact', '', undefined, '/compact ', 'compact');
    vi.mocked(host.controls.commands!).mockRejectedValueOnce(new Error('Directory unavailable'));
    expect(await binding.actions.command!(input, context)).toMatchObject({status: 'rejected', code: 'DIRECTORY_UNAVAILABLE'});
    expect(host.controls.command).toHaveBeenCalledOnce(); binding.dispose();
});

it('keeps definite native rejection distinct from an unknown submission', async () => {
    const host = fixture(); host.emit({supportsSlashCommands: true});
    host.controls.commands = vi.fn(async () => [{name: 'compact', description: 'Compact', kind: 'action' as const}]);
    host.controls.command = vi.fn(async () => {throw Object.assign(new Error('Rejected'), {outcome: 'not-committed'});});
    const binding = await createNativeChatBinding(host.options), command = binding.source.getSnapshot().commands![0];
    const receipt = await binding.actions.command!({target: {id: command.id, expectedRevision: command.revision}, kind: command.kind,
        arguments: '', text: '/compact'}, {operationId: 'rejected', viewId: binding.source.getSnapshot().viewId});
    expect(receipt).toMatchObject({status: 'rejected', code: 'NATIVE_REJECTED'}); binding.dispose();
});

it('refreshes a changed command contribution without dropping the last usable model catalog', async () => {
    const host = fixture(); host.emit({supportsModels: true, supportsSlashCommands: true});
    host.controls.models = vi.fn(async () => ({models: [{id: 'native', label: 'Native', reasoningEfforts: []}]}));
    host.controls.commands = vi.fn(async () => [{name: 'compact', description: 'Compact', kind: 'action' as const}]);
    host.controls.command = vi.fn();
    const binding = await createNativeChatBinding(host.options);
    const next = [{name: 'verify', description: 'Verify', kind: 'prompt' as const}];
    vi.mocked(host.controls.commands).mockResolvedValue(next);
    vi.mocked(host.controls.models).mockRejectedValueOnce(new Error('temporary metadata failure'));
    host.emit({slashCommands: next});
    await vi.waitFor(() => expect(binding.source.getSnapshot().commands?.[0].name).toBe('verify'));
    expect(binding.source.getSnapshot().selectors?.[0].choices).toContainEqual({id: 'native', label: 'Native'});
    binding.dispose();
});

it('aggregates host and harness commands with distinct routes and keeps UI commands usable offline', async () => {
    const host = fixture(); host.emit({supportsSlashCommands: true});
    host.controls.commands = vi.fn(async () => [{name: 'compact', description: 'Native compact', kind: 'action' as const}]);
    host.controls.command = vi.fn(async () => host.state());
    const execute = vi.fn(async (_input, context) => ({status: 'accepted' as const, operationId: context.operationId}));
    const binding = await createNativeChatBinding({...host.options, commandProviders: [{source: {id: 'ui', label: 'UI'},
        commands: () => [{id: 'compact', revision: 0, name: 'compact', description: 'View compact', kind: 'action'}], execute}]});
    const catalog = binding.source.getSnapshot().commands!;
    expect(catalog).toHaveLength(2); expect(new Set(catalog.map(command => command.id)).size).toBe(2);
    const context = {operationId: 'command', viewId: binding.source.getSnapshot().viewId};
    const run = (command: typeof catalog[number]) => binding.actions.command!({target: {id: command.id, expectedRevision: command.revision}, kind: command.kind,
        text: '/compact', arguments: ''}, context);
    await run(catalog.find(command => command.source.id === 'harness')!);
    expect(host.controls.command).toHaveBeenCalledWith('compact', '', undefined, '/compact', 'command');
    host.emit({canSend: false, disconnected: true}); host.read.mockRejectedValue(new Error('offline'));
    expect(await run(catalog.find(command => command.source.id === 'ui')!)).toMatchObject({status: 'accepted'});
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({target: {id: 'compact', expectedRevision: 0}}), context);
    expect(host.controls.command).toHaveBeenCalledOnce(); binding.dispose();
});

it('rejects a harness command removed after completion rather than falling through to a model', async () => {
    const host = fixture(); host.emit({supportsSlashCommands: true});
    host.controls.commands = vi.fn(async () => [{name: 'compact', description: 'Native compact', kind: 'action' as const}]);
    host.controls.command = vi.fn(async () => host.state()); host.controls.send = vi.fn();
    const binding = await createNativeChatBinding(host.options), command = binding.source.getSnapshot().commands![0];
    vi.mocked(host.controls.commands!).mockResolvedValue([]);
    const receipt = await binding.actions.command!({target: {id: command.id, expectedRevision: command.revision}, kind: 'action', text: '/compact', arguments: ''},
        {operationId: 'cmd', viewId: binding.source.getSnapshot().viewId});
    expect(receipt).toMatchObject({status: 'rejected', code: 'STALE_COMMAND'});
    expect(host.controls.command).not.toHaveBeenCalled(); expect(host.controls.send).not.toHaveBeenCalled(); binding.dispose();
});

it('releases every provider even if one command contribution throws during cleanup', async () => {
    const host = fixture(), first = vi.fn(() => {throw new Error('cleanup');}), second = vi.fn();
    const binding = await createNativeChatBinding({...host.options, commandProviders: [
        {source: {id: 'one', label: 'One'}, commands: () => [], execute: vi.fn(), subscribe: () => first},
        {source: {id: 'two', label: 'Two'}, commands: () => [], execute: vi.fn(), subscribe: () => second},
    ]});
    expect(() => binding.dispose()).toThrow('cleanup'); expect(second).toHaveBeenCalledOnce(); expect(host.listeners.size).toBe(0);
});
it('merges an earlier page into the latest streaming state', async () => {
    const host = fixture(); host.emit({ messages: [{ id: 'm', role: 'assistant', text: 'old' }], hasEarlier: true });
    const binding = await createNativeChatBinding(host.options), pending = deferred<ConversationSnapshot>();
    host.earlier.mockReturnValueOnce(pending.promise);
    const loading = binding.actions.loadEarlier!({ signal: new AbortController().signal });
    host.emit({ messages: [{ id: 'm', role: 'assistant', text: 'new' }, { id: 'next', role: 'user', text: 'next' }] });
    pending.resolve({ ...host.state(), hasEarlier: false, messages: [{ id: 'before', role: 'user', text: 'before' }, { id: 'm', role: 'assistant', text: 'old' }] });
    await loading; const messages = binding.source.getSnapshot().messages;
    expect(messages.map(message => message.id)).toEqual(['before', 'm', 'next']);
    expect(messages[1].parts[0]).toMatchObject({ text: 'new' }); binding.dispose();
});
it('queries the exact host journal operation rather than inferring from the latest turn', async () => {
    const host = fixture(); host.emit({ submittedTurnId: 'unrelated-turn' });
    const binding = await createNativeChatBinding(host.options);
    expect(await binding.actions.reconcile!('original-operation')).toMatchObject({ status: 'unknown' });
    expect(host.reconcile).toHaveBeenCalledWith('original-operation'); binding.dispose();
});
it('rejects an approval removed by another window before submitting its response', async () => {
    const host = fixture(); host.emit({ requests: [{ id: 'approval', kind: 'approval', detail: 'Approve?' }] });
    const binding = await createNativeChatBinding(host.options), request = binding.source.getSnapshot().interactions[0];
    host.emit({ requests: [] });
    const receipt = await binding.actions.respond!({ id: request.id, revision: request.revision,
        response: { kind: 'approval', decisionId: 'accept' } }, { operationId: 'op', viewId: binding.source.getSnapshot().viewId });
    expect(receipt).toMatchObject({ status: 'rejected', code: 'STALE_REQUEST' }); binding.dispose(); expect(host.listeners.size).toBe(0);
});
it('preserves unchanged message identity and advances only changed message revisions', () => {
    const source = new ChatProjection('c'), message = { id: 'm', revision: 0, role: 'assistant' as const,
        state: 'streaming' as const, parts: [{ id: 'text', kind: 'markdown' as const, text: 'first' }] };
    const state = { title: '', messages: [message], interactions: [], loading: false, execution: 'running' as const,
        connection: 'online' as const, hasEarlier: false, allowed: [] };
    source.publish(state); const first = source.getSnapshot().messages[0]; source.publish(state);
    expect(source.getSnapshot().messages[0]).toBe(first);
    source.publish({ ...state, messages: [{ ...message, parts: [{ id: 'text', kind: 'markdown', text: 'second' }] }] });
    expect(first.parts[0]).toMatchObject({ text: 'first' }); expect(source.getSnapshot().messages[0].revision).toBe(first.revision + 1);
});

it('keeps newer streamed content when an older send response arrives', async () => {
    const host = fixture(), pending = deferred<ConversationSnapshot>();
    host.controls.send = async () => pending.promise;
    const binding = await createNativeChatBinding(host.options);
    const sending = binding.actions.send!({ text: 'hello', attachments: [] }, { operationId: 'send', viewId: binding.source.getSnapshot().viewId });
    const old = { ...host.state(), submittedTurnId: 'turn', messages: [{ id: 'reply', role: 'assistant' as const, text: 'old' }] };
    host.emit({ messages: [{ id: 'reply', role: 'assistant', text: 'new streamed output' }] });
    pending.resolve(old);
    expect(await sending).toMatchObject({ status: 'accepted', submissionRef: 'turn' });
    expect(binding.source.getSnapshot().messages[0].parts[0]).toMatchObject({ text: 'new streamed output' }); binding.dispose();
});

it('keeps a resolved request when an older approval response arrives', async () => {
    const host = fixture(), pending = deferred<ConversationSnapshot>();
    host.emit({ requests: [{ id: 'approval', kind: 'approval', detail: 'Approve?' }] });
    const respond = vi.fn(async () => pending.promise); host.controls.respond = respond;
    const binding = await createNativeChatBinding(host.options), request = binding.source.getSnapshot().interactions[0];
    const responding = binding.actions.respond!({ id: request.id, revision: request.revision,
        response: { kind: 'approval', decisionId: 'accept' } }, { operationId: 'response', viewId: binding.source.getSnapshot().viewId });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledOnce());
    const old = { ...host.state() }; host.emit({ requests: [], messages: [{ id: 'reply', role: 'assistant', text: 'continued' }] });
    pending.resolve(old); expect(await responding).toMatchObject({ status: 'accepted' });
    expect(binding.source.getSnapshot().interactions).toEqual([]);
    expect(binding.source.getSnapshot().messages[0].parts[0]).toMatchObject({ text: 'continued' }); binding.dispose();
});

it('answers an observed early approval without waiting for another history read', async () => {
    const host = fixture(); host.emit({pending: true, canSend: false, requests: [{id: 'early', kind: 'approval', detail: 'Approve?'}]});
    host.controls.respond = vi.fn(async () => ({...host.state(), requests: []}));
    const binding = await createNativeChatBinding(host.options), request = binding.source.getSnapshot().interactions[0];
    host.read.mockRejectedValue(new Error('History is blocked behind turn startup'));
    try {
        expect(await binding.actions.respond!({id: request.id, revision: request.revision, response: {kind: 'approval', decisionId: 'accept'}},
            {operationId: 'early-answer', viewId: binding.source.getSnapshot().viewId})).toMatchObject({status: 'accepted'});
        expect(host.read).toHaveBeenCalledOnce(); expect(host.controls.respond).toHaveBeenCalledWith('early', {decision: 'accept'});
    } finally {binding.dispose();}
});

it('maps immutable native attachments through the host and enforces negotiated kinds', async () => {
    const host = fixture(); host.emit({attachments: ['text']});
    host.controls.send = vi.fn(async () => ({...host.state(), submittedTurnId: 'turn'}));
    const images = {read: vi.fn(async () => new Blob(['Notes'], {type: 'text/plain'}))} as never;
    const binding = await createNativeChatBinding({...host.options, images});
    const context = {operationId: 'with-file', viewId: binding.source.getSnapshot().viewId};
    expect(await binding.actions.send!({text: '', attachments: [{id: 'asset', name: 'notes.txt', mimeType: 'text/plain'}]}, context)).toMatchObject({status: 'accepted'});
    expect(host.controls.send).toHaveBeenCalledWith('', [{kind: 'text', name: 'notes.txt', content: 'Notes'}], undefined, 'with-file');
    host.emit({attachments: []});
    expect(await binding.actions.send!({text: 'Read', attachments: [{id: 'asset', name: 'notes.txt', mimeType: 'text/plain'}]}, context)).toMatchObject({status: 'rejected', code: 'INVALID_ATTACHMENT'});
    expect(host.controls.send).toHaveBeenCalledTimes(1); binding.dispose();
});

it('projects a known native input rejection without turning it into an unknown submission', async () => {
    const host = fixture();
    host.emit({canQueue: true});
    host.controls.enqueue = vi.fn(async () => {throw Object.assign(new Error('Native prompt exceeds 128 KiB'), {
        code: 'EINVAL', remoteCode: 'HARNESS_PROMPT_LIMIT', outcome: 'not-committed',
    });});
    const binding = await createNativeChatBinding(host.options);
    try {
        expect(await binding.actions.send!({text: 'Large input', attachments: []}, {
            operationId: 'oversize-input', viewId: binding.source.getSnapshot().viewId,
        })).toMatchObject({status: 'rejected', operationId: 'oversize-input', code: 'HARNESS_PROMPT_LIMIT', message: expect.stringContaining('128 KiB')});
    } finally {binding.dispose();}
});

it('rejects a native attachment read finishing after binding disposal', async () => {
    const host = fixture(), pending = deferred<Blob>(); host.emit({attachments: ['text']});
    host.controls.send = vi.fn();
    const binding = await createNativeChatBinding({...host.options, images: {read: () => pending.promise} as never});
    const send = binding.actions.send!({text: 'Read', attachments: [{id: 'asset', name: 'notes.txt', mimeType: 'text/plain'}]},
        {operationId: 'late', viewId: binding.source.getSnapshot().viewId});
    binding.dispose(); pending.resolve(new Blob(['Late']));
    expect(await send).toMatchObject({status: 'rejected'}); expect(host.controls.send).not.toHaveBeenCalled();
});

it('assembles image preprocessing and metadata persistence when creating a native ChatView', async () => {
    const {createChatView} = await import('@nestos/llm-ui'), {createNativeChatView} = await import('./native');
    const host = fixture(), close = vi.fn(async () => {}), dispose = vi.fn(async () => {}), setActive = vi.fn();
    vi.mocked(createChatView).mockResolvedValueOnce({destroy: close, setActive, replaceBinding: vi.fn()} as never);
    let uploadId = 0;
    const upload = vi.fn(async (file: File) => ({id: file.name + ++uploadId, name: file.name, mimeType: file.type}));
    const saveMetadata = vi.fn(async () => {});
    const images = {upload, saveMetadata, read: async () => new Blob(), loadMetadata: async () => undefined,
        getResize: () => ({mode: 'max-edge' as const, maxEdge: 1024}), processor: {dispose,
            process: async () => ({blob: new Blob(['derived'], {type: 'image/png'}), mimeType: 'image/png', changed: true, purpose: 'export'})} as never};
    const binding = await createNativeChatBinding({...host.options, images}), view = await createNativeChatView({} as HTMLElement, binding);
    const options = vi.mocked(createChatView).mock.calls.at(-1)![1], signal = new AbortController().signal;
    const original = new File(['original'], 'image.png', {type: 'image/png'}), prepared = await options.imageEditing!.prepare!(original, {signal});
    const ref = await options.upload!(prepared, {signal}); await options.imageEditing!.uploaded!(prepared, ref, {signal});
    expect(upload).toHaveBeenCalledTimes(1); expect(saveMetadata).toHaveBeenCalledWith(ref, expect.objectContaining({original: expect.objectContaining({id: 'image.png1'})}));
    expect(view.setActive).toBe(setActive); expect(view.destroy).toBe(close);
    expect(options.release).toBeTypeOf('function'); options.setActive?.(false); await options.release?.(); await view.destroy();
    expect(close).toHaveBeenCalledOnce(); expect(dispose).not.toHaveBeenCalled(); binding.dispose();
});

it('routes cancellation through its own frozen native operation while input acceptance is unknown', async () => {
    const host = fixture(), operations = createOperationLedger();
    const observation = {execution: 'running' as const, activeTurnId: 'turn', source: 'events' as const, observedAt: Date.now(), connection: 'online' as const, stale: false, receiptUnknown: true};
    host.emit({sessionId: 's', canInterrupt: true, pending: true, observation});
    host.controls.reconcileControl = vi.fn(async () => host.state());
    host.controls.interrupt = vi.fn(async request => ({...host.state(), controls: [{operationId: request!.operationId!, sessionId: 's', turnId: 'turn', receipt: 'accepted' as const, effect: 'unconfirmed' as const}]}));
    const binding = await createNativeChatBinding({...host.options, operations});
    const context = {viewId: binding.source.getSnapshot().viewId, operationId: 'independent-stop'};
    await operations.register({context, conversationId: 'native', kind: 'cancel', input: 'turn', status: 'submitting'});
    expect(binding.source.getSnapshot()).toMatchObject({executionRef: 'turn', allowed: expect.arrayContaining(['cancel'])});
    expect(await binding.actions.cancel!('turn', context)).toMatchObject({status: 'accepted', operationId: 'independent-stop'});
    expect(host.controls.interrupt).toHaveBeenCalledWith({sessionId: 's', turnId: 'turn', operationId: 'independent-stop'});
    expect(binding.source.getSnapshot().operationReceipts).toContainEqual({status: 'accepted', operationId: 'independent-stop', submissionRef: 'turn'});
    expect(binding.source.getSnapshot().messages).toEqual([]); binding.dispose();
});
it('rejects a changed cancel target and reconciles only the dedicated control channel', async () => {
    const host = fixture(), operations = createOperationLedger();
    const observation = {execution: 'running' as const, activeTurnId: 'old', source: 'events' as const, observedAt: Date.now(), connection: 'online' as const, stale: false, receiptUnknown: true};
    host.emit({sessionId: 's', pending: true, canInterrupt: true, observation});
    host.controls.interrupt = vi.fn();
    host.controls.reconcileControl = vi.fn(async id => ({...host.state(), controls: [{operationId: id!, sessionId: 's', turnId: 'old', receipt: 'accepted' as const, effect: 'completed' as const}]}));
    const binding = await createNativeChatBinding({...host.options, operations});
    const context = {viewId: binding.source.getSnapshot().viewId, operationId: 'recover-stop'};
    await operations.register({context, conversationId: 'native', kind: 'cancel', input: 'old', status: 'unknown'});
    host.emit({observation: {...observation, activeTurnId: 'new'}});
    expect(await binding.actions.cancel!('old', context)).toMatchObject({status: 'rejected', code: 'STALE_EXECUTION'});
    expect(host.controls.interrupt).not.toHaveBeenCalled();
    expect(await binding.actions.reconcile!('recover-stop')).toMatchObject({status: 'accepted', operationId: 'recover-stop'});
    expect(host.controls.reconcileControl).toHaveBeenCalledWith('recover-stop'); expect(host.reconcile).not.toHaveBeenCalled(); binding.dispose();
});

it('uses direct native admission for the first turn until queuing is explicitly available', async () => {
    const host = fixture();
    host.controls.send = vi.fn(async () => ({...host.state(), submittedTurnId: 'first-turn'}));
    host.controls.enqueue = vi.fn(async (_text, _files, _selection, id) => ({...host.state(), submission: {id: id!, status: 'accepted' as const}}));
    const binding = await createNativeChatBinding(host.options);
    try {
        const context = {operationId: 'first', viewId: binding.source.getSnapshot().viewId};
        expect(await binding.actions.send!({text: 'First', attachments: []}, context)).toMatchObject({status: 'accepted'});
        expect(host.controls.send).toHaveBeenCalledWith('First', [], undefined, 'first');
        expect(host.controls.enqueue).not.toHaveBeenCalled();
        host.emit({canQueue: true, canSend: false});
        expect(await binding.actions.send!({text: 'Second', attachments: []}, {...context, operationId: 'second'})).toMatchObject({status: 'accepted'});
        expect(host.controls.enqueue).toHaveBeenCalledWith('Second', [], undefined, 'second');
        expect(host.controls.send).toHaveBeenCalledOnce();
    } finally {binding.dispose();}
});

it('routes active native input to steering with an exact turn and keeps the original user message separate', async () => {
    const host = fixture(), operations = createOperationLedger();
    host.emit({canQueue: true, canSteer: true, canSend: false, active: true,
        observation: {execution: 'running', activeTurnId: 'active', observedAt: Date.now(), source: 'history', connection: 'online', stale: false, receiptUnknown: false},
        messages: [{id: 'original', role: 'user', text: 'Original request', turnId: 'active'}]});
    host.controls.enqueue = vi.fn();
    host.controls.steer = vi.fn(async (_text, turnId, _files, id) => {
        host.emit({submission: {id: id!, kind: 'steer', status: 'accepted', turnId}}); return host.state();
    });
    const binding = await createNativeChatBinding({...host.options, operations});
    expect(binding.source.getSnapshot().submissionMode).toBe('steer');
    const context = {operationId: 'context', viewId: binding.source.getSnapshot().viewId};
    await operations.register({context, conversationId: 'native', kind: 'send', input: {text: 'More context', attachments: []}, status: 'submitting'});
    const receipt = await binding.actions.send!({text: 'More context', attachments: []}, context);
    expect(receipt).toMatchObject({status: 'accepted', submissionRef: 'steered:context'});
    await operations.settle(receipt);
    expect(host.controls.steer).toHaveBeenCalledWith('More context', 'active', [], 'context');
    expect(host.controls.enqueue).not.toHaveBeenCalled();
    expect(binding.source.getSnapshot().operationReceipts).not.toContainEqual(expect.objectContaining({observedUserMessageId: 'original'}));
    expect(binding.source.getSnapshot().messages[0].submissionId).toBeUndefined(); binding.dispose();
});

it('preserves steering identity when reconciling an unknown native response', async () => {
    const host = fixture(), operations = createOperationLedger();
    await operations.register({context: {operationId: 'context', viewId: 'before-reconnect'}, conversationId: 'native', kind: 'send', input: {text: 'Supplement', attachments: []}, status: 'unknown'});
    const reconcile = async () => {
        host.emit({submission: {id: 'context', kind: 'steer', status: 'accepted', turnId: 'active'}});
        return {status: 'accepted' as const, operationId: 'context', submissionRef: 'active'};
    };
    const binding = await createNativeChatBinding({...host.options, operations, reconcile});
    expect(await binding.actions.reconcile!('context')).toMatchObject({status: 'accepted', submissionRef: 'steered:context'});
    binding.dispose();
});

it('fetches composer metrics on request without querying on turn or visibility changes', async () => {
    const host = fixture(); host.emit({sessionId: 's', supportsMetrics: true});
    host.controls.refreshMetrics = vi.fn(async () => {
        return {...host.state(), metrics: {observedAt: 1, contextWindow: {usedTokens: 10000, limitTokens: 200000}, quota: {windows: [{id: 'primary', usedPercent: 25}]}},
            usage: {scope: 'transcript' as const, observedAt: 1, complete: true,
                totals: {inputTokens: 120, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0, reasoningTokens: 1}}};
    });
    const binding = await createNativeChatBinding(host.options);
    expect(host.controls.refreshMetrics).not.toHaveBeenCalled();
    expect(binding.source.getSnapshot().allowed).toContain('send');
    await binding.actions.refreshComposerIndicators?.();
    expect(binding.source.getSnapshot().composerIndicators?.[1].value).toBe('75%');
    expect(binding.source.getSnapshot().composerIndicators?.[0].rows?.[0].value).toContain('145');
    host.emit({messages: [{id: 'a', role: 'assistant', text: 'delta'}]});
    host.emit({observation: {execution: 'running', activeTurnId: 'turn', observedAt: 1, source: 'events', connection: 'online', stale: false, receiptUnknown: false}});
    binding.setActive(false);
    host.emit({observation: {...host.state().observation!, activeTurnId: undefined, execution: 'idle', lastResult: 'completed'}});
    binding.setActive(true);
    expect(host.controls.refreshMetrics).toHaveBeenCalledOnce();
    binding.dispose();
});

it('queues an explicit model change for the next turn rather than silently dropping it during steering', async () => {
    const host = fixture(); host.emit({supportsModels: true, canQueue: true, canSend: false, canSteer: true, active: true,
        observation: {execution: 'running', activeTurnId: 'active', observedAt: 1, source: 'events', connection: 'online', stale: false, receiptUnknown: false}});
    host.controls.models = vi.fn(async () => ({models: ['current', 'next'].map(id => ({id, label: id, reasoningEfforts: []})), current: {modelId: 'current'}}));
    host.controls.steer = vi.fn();
    host.controls.enqueue = vi.fn(async (_text, _files, _model, id) => ({...host.state(), submission: {id: id!, status: 'accepted' as const}}));
    const binding = await createNativeChatBinding(host.options);
    expect(binding.resolveSubmissionMode({modelId: 'next'})).toBe('queue');
    expect(binding.resolveSubmissionMode({modelId: 'current'})).toBe('steer');
    const result = await binding.actions.send!({text: 'Use the new model', attachments: [], selection: {modelId: 'next'}},
        {operationId: 'model-change', viewId: binding.source.getSnapshot().viewId});
    expect(result.status).toBe('accepted'); expect(host.controls.steer).not.toHaveBeenCalled();
    expect(host.controls.enqueue).toHaveBeenCalledWith('Use the new model', [], {modelId: 'next'}, 'model-change'); binding.dispose();
});

it('retains model choices during native ownership refreshes and coalesces duplicate discovery requests', async () => {
    const host = fixture(); const state = {...host.state(), supportsModels: true};
    const models = [{id: 'a', label: 'A', reasoningEfforts: []}, {id: 'b', label: 'B', reasoningEfforts: []}];
    host.controls.models = vi.fn(async () => ({models, current: {modelId: 'a'}}));
    const caps = new NativeComposerCapabilities(host.controls); await caps.load(state);
    let finish!: (value: {models: typeof models; current: {modelId: string}}) => void;
    vi.mocked(host.controls.models).mockImplementation(() => new Promise(resolve => {finish = resolve;}));
    const next = {...state, observation: {execution: 'running' as const, scope: 'controlled' as const, observedAt: 1, source: 'events' as const, connection: 'online' as const, stale: false, receiptUnknown: false}};
    const loading = caps.load(next, true); expect(caps.load(next, true)).toBe(loading);
    expect(caps.selectors()![0].choices).toContainEqual({id: 'b', label: 'B'});
    expect(caps.canSteerSelection({modelId: 'a'})).toBe(false);
    finish({models, current: {modelId: 'b'}}); await loading;
    expect(caps.canSteerSelection({modelId: 'b'})).toBe(true); expect(host.controls.models).toHaveBeenCalledTimes(2);
});

it('retires accepted steering previews without merging identical native user messages or confirming the original input', async () => {
    const host = fixture(), operations = createOperationLedger();
    await operations.register({context: {operationId: 'context', viewId: 'old'}, conversationId: 'native', kind: 'send',
        input: {text: 'Same input', attachments: []}, status: 'unknown'});
    host.emit({submission: {id: 'context', kind: 'steer', status: 'accepted', turnId: 'active'}, messages: [
        {id: 'original', role: 'user', text: 'Same input', turnId: 'active'},
        {id: 'steered:context', role: 'user', text: 'Same input', turnId: 'active'},
        {id: 'native-supplement', role: 'user', text: 'Same input', turnId: 'active'},
    ]});
    const binding = await createNativeChatBinding({...host.options, operations});
    expect(binding.source.getSnapshot().messages.map(row => row.id)).toEqual(['original', 'native-supplement']);
    expect(binding.source.getSnapshot().operationMessages).toContainEqual({operationId: 'context', message: null});
    expect(binding.source.getSnapshot().operationReceipts).not.toContainEqual(expect.objectContaining({observedUserMessageId: 'original'}));
    await operations.settle({status: 'accepted', operationId: 'context', submissionRef: 'steered:context'});
    host.emit({submission: undefined});
    expect(binding.source.getSnapshot().operationMessages).toContainEqual({operationId: 'context', message: null}); binding.dispose();
});
it('retires automatic queued steering previews from their durable queue receipts', async () => {
    const host = fixture(), operations = createOperationLedger();
    await operations.register({context: {operationId: 'queued-context', viewId: 'old'}, conversationId: 'native', kind: 'send', input: {}, status: 'accepted'});
    host.emit({instructionQueue: {revision: 3, paused: false, acceptedIds: ['queued-context'], items: [],
        submissions: [{id: 'queued-context', kind: 'steer', turnId: 'active'}]}});
    const binding = await createNativeChatBinding({...host.options, operations});
    expect(binding.source.getSnapshot().operationMessages).toContainEqual({operationId: 'queued-context', message: null}); binding.dispose();
});

it('projects native reasoning as a collapsible assistant part', async () => {
    const host = fixture();
    host.emit({messages: [{id: 'thinking', role: 'assistant', text: 'reasoning fixture',
        contentParts: ['reasoning fixture'], contentPartKinds: ['assistant.reasoning']}]});
    const binding = await createNativeChatBinding(host.options);
    expect(binding.source.getSnapshot().messages[0]).toMatchObject({role: 'assistant',
        parts: [{kind: 'reasoning', text: 'reasoning fixture'}]});
    binding.dispose();
});

it('projects explicit native send and completion instants without inventing legacy completion', async () => {
    const host = fixture(), start = 1791458565000;
    host.emit({messages: [{id: 'u', role: 'user', text: 'Prompt', submittedAt: start},
        {id: 'a', role: 'assistant', text: 'Reply', status: 'completed', startedAt: start + 1000, completedAt: start + 11000},
        {id: 'old', role: 'assistant', text: 'Legacy', timestamp: start, status: 'completed'},
        {id: 'live', role: 'assistant', text: 'Partial', startedAt: start + 12000, status: 'inProgress'}]});
    const binding = await createNativeChatBinding(host.options), messages = binding.source.getSnapshot().messages;
    expect(messages[0].timing?.submittedAt).toBe(start);
    expect(messages[1].timing).toMatchObject({startedAt: start + 1000, completedAt: start + 11000, scope: 'message'});
    expect(messages[2].timing?.completedAt).toBeUndefined(); expect(messages[3].state).toBe('streaming'); binding.dispose();
});

it('releases native queue admission from durable evidence while its transport reply remains pending',async()=>{
 const host=fixture(),pending=deferred<ConversationSnapshot>();host.emit({canQueue:true,canSend:false,active:true});
 host.controls.enqueue=vi.fn(()=>pending.promise);const binding=await createNativeChatBinding(host.options);
 try {
  const context={operationId:'queued-while-running',viewId:binding.source.getSnapshot().viewId};
  const sending=binding.actions.send!({text:'Next instruction',attachments:[]},context);
  await vi.waitFor(()=>expect(host.controls.enqueue).toHaveBeenCalledOnce());
  host.emit({instructionQueue:{revision:1,paused:false,acceptedIds:[context.operationId],submissions:[{id:context.operationId}],items:[]}});
  await expect(sending).resolves.toMatchObject({status:'accepted',operationId:context.operationId});
  expect(binding.source.getSnapshot().allowed).toContain('send');expect(host.controls.enqueue).toHaveBeenCalledOnce();
  pending.reject(new Error('Late transport failure'));await Promise.resolve();
  expect(binding.source.getSnapshot().allowed).toContain('send');
 }finally{binding.dispose();}
});

it('consumes a complete command snapshot without rereading it and preserves forced refresh', async () => {
    const host = fixture(), state = {...host.state(), supportsModels: true, supportsSlashCommands: true};
    host.controls.models = vi.fn(async () => ({models: []}));
    host.controls.commands = vi.fn(async () => []);
    const caps = new NativeComposerCapabilities(host.controls); await caps.load(state);
    await caps.load({...state, commandCatalogObservation: {complete: true}});
    expect(host.controls.models).toHaveBeenCalledOnce(); expect(host.controls.commands).toHaveBeenCalledOnce();
    await caps.load(state, true);
    expect(host.controls.commands).toHaveBeenCalledTimes(2);
    expect(host.controls.models).toHaveBeenCalledTimes(2); caps.dispose();
});

it('retries failed model refreshes instead of treating the previous catalog as a successful retry', async () => {
    vi.useFakeTimers(); const host = fixture(), state = {...host.state(), supportsModels: true};
    host.controls.models = vi.fn(async () => ({models: []}));
    const caps = new NativeComposerCapabilities(host.controls);
    try {
        await caps.load(state); vi.mocked(host.controls.models).mockRejectedValueOnce(new Error('Temporary'));
        await caps.load(state, true); await caps.load(state);
        expect(host.controls.models).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1000); await caps.load(state);
        expect(host.controls.models).toHaveBeenCalledTimes(3);
    } finally {caps.dispose(); vi.useRealTimers();}
});

it('projects updated complete native commands without feeding the catalog back into another query', async () => {
    const host = fixture(), state = {...host.state(), supportsSlashCommands: true};
    const command = {name: 'status', description: 'State', kind: 'action' as const};
    host.controls.commands = vi.fn(async () => [command]);
    const caps = new NativeComposerCapabilities(host.controls); await caps.load(state);
    const updated = {...state, slashCommands: [{...command, revision: 'next'}], commandCatalogObservation: {complete: true}};
    await caps.load(updated); expect(host.controls.commands).toHaveBeenCalledOnce();
    expect(caps.resolve('status')).toMatchObject({revision: 'next'});
    await caps.load({...updated, commandCatalogObservation: {complete: false}});
    expect(host.controls.commands).toHaveBeenCalledTimes(2); caps.dispose();
});

it('uses freshly prepared history and catalogs without repeating reads, while explicit refresh revalidates', async () => {
    const host = fixture(), command = {name: 'status', description: 'State', kind: 'action' as const};
    host.emit({supportsModels: true, supportsSlashCommands: true, supportsMetrics: true});
    host.controls.read = vi.fn(async () => host.state()); host.controls.models = vi.fn(async () => ({models: []}));
    host.controls.commands = vi.fn(async () => [command]); host.controls.refreshMetrics = vi.fn(async () => host.state());
    const binding = await createNativeChatBinding({...host.options, initial: {models: {models: []}, commands: [command], issues: {}}});
    expect(binding.source.getSnapshot().commands?.some(row => row.name === 'status')).toBe(true);
    for (const read of [host.controls.read, host.controls.models, host.controls.commands, host.controls.refreshMetrics]) expect(read).not.toHaveBeenCalled();
    await binding.source.refresh(); expect(host.controls.models).toHaveBeenCalledOnce(); expect(host.controls.commands).toHaveBeenCalledOnce(); binding.dispose();
});
it('keeps prepared metadata errors local to capabilities and clears them after explicit refresh', async () => {
    const host = fixture(); host.emit({supportsModels: true}); host.controls.models = vi.fn(async () => ({models: []}));
    const binding = await createNativeChatBinding({...host.options, initial: {issues: {models: 'EACCES'}}});
    expect(binding.source.getSnapshot().error?.code).toBe('EACCES'); expect(binding.source.getSnapshot().allowed).toContain('send');
    await binding.source.refresh(); expect(binding.source.getSnapshot().error).toBeUndefined(); binding.dispose();
});

it('reuses the queued model for a rapid correction and preserves an explicit next-turn choice', async () => {
    const host = fixture(), selection = {modelId: 'm', reasoningEffort: 'ultra'};
    host.emit({supportsModels: true, canQueue: true, supportsSteer: true, pending: true, canSend: false,
        instructionQueue: {revision: 1, paused: false, acceptedIds: ['first'], items: [
            {id: 'first', text: 'Task', files: [], createdAt: 1, state: 'dispatching', selection}]}});
    host.controls.models = vi.fn(async () => ({models: [{id: 'm', label: 'M', reasoningEfforts: [
        {id: 'ultra', label: 'Ultra'}, {id: 'low', label: 'Low'}]}]}));
    host.controls.steer = vi.fn();
    host.controls.enqueue = vi.fn(async (_text, _files, _model, id) => ({...host.state(), submission: {id: id!, status: 'accepted' as const}}));
    const binding = await createNativeChatBinding(host.options);
    const context = (operationId: string) => ({operationId, viewId: binding.source.getSnapshot().viewId});
    const input = {text: 'Correction', attachments: [], selection};
    try {
        expect(binding.resolveSubmissionMode(selection)).toBe('steer');
        await binding.actions.send!(input, context('rapid'));
        expect(host.controls.enqueue).toHaveBeenCalledWith('Correction', [], undefined, 'rapid', 'auto');
        const changed = {...selection, reasoningEffort: 'low'};
        expect(binding.resolveSubmissionMode(changed)).toBe('queue');
        await binding.actions.send!({...input, selection: changed}, context('change'));
        expect(host.controls.enqueue).toHaveBeenCalledWith('Correction', [], changed, 'change');
        host.emit({pending: false, canSteer: true, active: true, instructionQueue: undefined,
            observation: {execution: 'running', activeTurnId: 'active', observedAt: 1, source: 'events', connection: 'online', stale: false, receiptUnknown: false}});
        await binding.actions.send!({...input, delivery: 'next-turn'}, context('later'));
        expect(host.controls.enqueue).toHaveBeenCalledWith('Correction', [], selection, 'later');
        expect(host.controls.steer).not.toHaveBeenCalled();
    } finally {binding.dispose();}
});

it('keeps failed model controls visible and validates the restored choice after a manual refresh', async () => {
    const host = fixture(); host.emit({supportsModels: true});
    host.controls.models = vi.fn().mockRejectedValueOnce(new Error('EIO')).mockResolvedValue({
        models: [{id: 'native', label: 'Native', reasoningEfforts: [{id: 'high', label: 'High'}]}]});
    host.controls.send = vi.fn(async () => ({...host.state(), submittedTurnId: 'turn'}));
    const binding = await createNativeChatBinding(host.options);
    const input = {text: 'Prompt', attachments: [], selection: {modelId: 'native', reasoningEffort: 'high'}};
    const context = {operationId: 'first', viewId: binding.source.getSnapshot().viewId};
    try {
        expect(binding.source.getSnapshot().selectors?.map(s => s.disabled)).toEqual([true, true]);
        expect(await binding.actions.send!(input, context)).toMatchObject({status: 'rejected', code: 'MODEL_CATALOG_UNAVAILABLE'});
        expect(host.controls.send).not.toHaveBeenCalled();
        await binding.source.refresh!();
        expect(binding.source.getSnapshot().selectors?.map(s => s.placement)).toEqual(['end', 'end']);
        expect(await binding.actions.send!(input, {...context, operationId: 'second'})).toMatchObject({status: 'accepted'});
        expect(host.controls.send).toHaveBeenCalledExactlyOnceWith(input.text, [], input.selection, 'second');
    } finally {binding.dispose();}
});
