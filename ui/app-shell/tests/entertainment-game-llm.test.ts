import {describe, expect, it, vi} from 'vitest';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {gameLlm} from '../src/entertainment/game-llm';

const request = {
    operationId: 'example-operation', instructions: 'Recommend a move', question: 'Which move?',
    context: {revision: 2}, responseSchema: {type: 'object', required: ['move'], properties: {move: {type: 'string'}}},
};

function modelBackend(content: string) {
    const methods = {
        listTextModels: vi.fn().mockResolvedValue([{id: 'test-connection', available: true, default: true}]),
        createSessionDraft: vi.fn().mockResolvedValue(request.operationId),
        generateText: vi.fn().mockResolvedValue(content),
        cancelTextGeneration: vi.fn().mockResolvedValue(undefined),
    };
    return {methods, backend: methods as unknown as ApplicationBackend};
}

describe('entertainment model adapter', () => {
    it('uses the default connection and validates JSON before handing it to a game', async () => {
        const {backend, methods} = modelBackend('```json\n{"move":"h2e2"}\n```');
        const llm = gameLlm(backend, 'Chinese Chess');
        await expect(llm.generateJson(request, new AbortController().signal)).resolves.toEqual({ok: true, value: {move: 'h2e2'}});
        expect(methods.generateText).toHaveBeenCalledWith(expect.objectContaining({
            sessionId: request.operationId, operationId: request.operationId, connectionId: 'test-connection',
        }));
        methods.generateText.mockResolvedValue('{"move":5}');
        await expect(llm.generateJson(request, new AbortController().signal)).resolves.toEqual({ok: false, code: 'invalid-response'});
    });

    it('returns an actionable error without creating a session when no model is configured', async () => {
        const {backend, methods} = modelBackend('');
        methods.listTextModels.mockResolvedValue([]);
        await expect(gameLlm(backend, 'Chinese Chess').generateJson(request, new AbortController().signal))
            .resolves.toEqual({ok: false, code: 'unconfigured'});
        expect(methods.createSessionDraft).not.toHaveBeenCalled();
    });

    it('rejects a known incompatible target before creating a Session', async () => {
        const {backend, methods} = modelBackend('');
        methods.listTextModels.mockResolvedValue([{id: 'test-connection', available: true, default: true, thinkingOffAvailable: false}]);
        await expect(gameLlm(backend, 'Chinese Chess').generateJson({...request, thinking: false}, new AbortController().signal))
            .resolves.toEqual({ok: false, code: 'thinking-off-unavailable'});
        expect(methods.createSessionDraft).not.toHaveBeenCalled();
        expect(methods.generateText).not.toHaveBeenCalled();
    });

    it('passes a complete document separately from move-specific discussion context', async () => {
        const {backend, methods} = modelBackend('{"move":"h2e2"}');
        const llm = gameLlm(backend, 'Chinese Chess');
        const document = {name: 'fixture.json', text: '{"moves":["h2e2","h9g7"]}'};
        const history = [{role: 'user' as const, text: 'Question about the first move'}];
        await expect(llm.generateJson({...request, document, history}, new AbortController().signal))
            .resolves.toEqual({ok: true, value: {move: 'h2e2'}});
        const input = methods.generateText.mock.lastCall![0];
        expect(input.document).toEqual(document);
        expect(JSON.parse(input.source)).toMatchObject({history, context: request.context});
        expect(JSON.parse(input.source)).not.toHaveProperty('document');
    });

    it('reuses one personal session across multiple operations in the same match', async () => {
        const {backend, methods} = modelBackend('{"move":"h2e2"}');
        const llm = gameLlm(backend, 'Entertainment-Chinese Chess', undefined, ['Entertainment', 'Chinese Chess']);
        await expect(llm.generateJson({...request, sessionId: 'match-session-1', operationId: 'op-1', thinking: false}, new AbortController().signal))
            .resolves.toEqual({ok: true, value: {move: 'h2e2'}});
        await expect(llm.generateJson({...request, sessionId: 'match-session-1', operationId: 'op-2'}, new AbortController().signal))
            .resolves.toEqual({ok: true, value: {move: 'h2e2'}});
        expect(methods.createSessionDraft).toHaveBeenCalledTimes(1);
        expect(methods.createSessionDraft).toHaveBeenCalledWith({
            sessionId: 'match-session-1',
            title: expect.stringMatching(/^Entertainment-Chinese Chess-\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/),
            inputText: '',
            folderSegments: ['Entertainment', 'Chinese Chess'],
        });
        expect(methods.generateText).toHaveBeenNthCalledWith(1, expect.objectContaining({sessionId: 'match-session-1', operationId: 'op-1', thinkingEnabled: false}));
        expect(methods.generateText).toHaveBeenNthCalledWith(2, expect.objectContaining({sessionId: 'match-session-1', operationId: 'op-2'}));
        expect(JSON.parse(methods.generateText.mock.calls[0][0].source)).not.toHaveProperty('sessionId');
        expect(JSON.parse(methods.generateText.mock.calls[0][0].source)).not.toHaveProperty('thinking');
    });
});

it('exposes one entry per usable connection and dispatches with the configured model', async () => {
    const {backend, methods} = modelBackend('{"move":"h2e2"}');
    methods.listTextModels.mockResolvedValue([
        {id: 'alternate', name: 'Alternate', available: true, default: true,
            model: 'main', models: [{id: 'main', name: 'Main'}, {id: 'second', name: 'Second'}]},
        {id: 'unavailable', name: 'Unavailable', available: false, default: false},
    ]);
    const llm = gameLlm(backend, 'Chinese Chess');
    expect(await llm.targets!()).toEqual([{id: 'alternate', label: 'Alternate', kind: 'model', default: true}]);
    await expect(llm.generateJson({...request, target: {id: 'alternate', modelId: 'second'}}, new AbortController().signal))
        .resolves.toEqual({ok: true, value: {move: 'h2e2'}});
    const dispatched = methods.generateText.mock.calls[0][0];
    expect(dispatched).toMatchObject({connectionId: 'alternate'});
    expect(dispatched).not.toHaveProperty('modelId');
    expect(JSON.parse(dispatched.source)).not.toHaveProperty('target');
    await expect(llm.generateJson({...request, target: {id: 'unavailable'}}, new AbortController().signal))
        .resolves.toEqual({ok: false, code: 'unconfigured'});
    expect(methods.listTextModels.mock.calls).toEqual(Array.from({length: 3}, () => [{configuredConnectionsOnly: true}]));
    expect(methods.generateText).toHaveBeenCalledTimes(1);
});

it('uses the authorized Cells conversation without creating a text generation draft', async () => {
    const {backend, methods} = modelBackend('');
    const send = vi.fn().mockResolvedValue({pending: false, requests: [], submittedTurnId: 'turn',
        observation: {execution: 'idle', lastResult: 'completed'},
        messages: [{role: 'assistant', turnId: 'old', text: '{"move":"a0a1"}'},
            {role: 'assistant', turnId: 'turn', text: '{"move":"h2e2"}'}]});
    const close = vi.fn().mockResolvedValue(undefined);
    const projectConversation = vi.fn().mockResolvedValue({send, close});
    const harness = {
        projects: {remoteMounts: {list: () => [
            {at: '/', access: 'rw', connectionId: 'node', serverProjectId: 'registered'},
        ], projectConversation}},
        agentService: {getHarnessConnections: async () => [
            {id: 'cell', name: 'Cells', projectId: 'project', profileId: 'profile', nodeConnectionId: 'node'},
            {id: 'other-node', nodeConnectionId: 'revoked'},
        ]},
    } as unknown as NonNullable<Parameters<typeof gameLlm>[2]>;
    const llm = gameLlm(backend, 'Chinese Chess', harness);
    expect((await llm.targets!()).filter(target => target.kind === 'harness')).toEqual([{id: 'harness:cell', label: 'Cells', kind: 'harness'}]);
    await expect(llm.generateJson({...request, target: {id: 'harness:cell'}, thinking: false}, new AbortController().signal))
        .resolves.toEqual({ok: false, code: 'thinking-off-unavailable'});
    expect(projectConversation).not.toHaveBeenCalled();
    const document = {name: 'fixture.json', text: '{"moves":[]}'};
    await expect(llm.generateJson({...request, target: {id: 'harness:cell'}, document}, new AbortController().signal))
        .resolves.toEqual({ok: true, value: {move: 'h2e2'}});
    expect(projectConversation).toHaveBeenCalledWith('project', 'profile', undefined, expect.anything(), false, undefined, 'Chinese Chess');
    expect(close).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.stringContaining('Which move?'),
        [{kind: 'text', name: document.name, content: document.text, mimeType: 'text/plain'}], undefined, request.operationId);
    expect(methods.createSessionDraft).not.toHaveBeenCalled();
    send.mockResolvedValue({pending: false, requests: [{kind: 'approval'}], submittedTurnId: 'turn', observation: {execution: 'waiting-approval'}});
    await expect(llm.generateJson({...request, target: {id: 'harness:cell'}}, new AbortController().signal))
        .resolves.toEqual({ok: false, code: 'interaction-required'});
});
