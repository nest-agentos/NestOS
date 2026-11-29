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
});
