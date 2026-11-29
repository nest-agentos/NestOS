import {createModuleLogger, randomUUID} from '@nestos/common';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {GameJson, GameLlmPort, GameLlmResult} from '@nestos/entertainment-ui';
import {sessionGenerationResult} from '../browser/session-generation-result';

const log = createModuleLogger('game-llm');
type Failure = Extract<GameLlmResult, {ok: false}>['code'];
const errorCodes: Partial<Record<string, Failure>> = {
    TEXT_MODEL_UNCONFIGURED: 'unconfigured', TEXT_MODEL_UNAVAILABLE: 'unconfigured', TEXT_CONNECTION_DISABLED: 'unconfigured',
    TEXT_CREDENTIALS_MISSING: 'unconfigured', TEXT_AUTH_REJECTED: 'denied', TEXT_RATE_LIMITED: 'rate-limited',
    TEXT_PROVIDER_TIMEOUT: 'timeout', TEXT_CANCELLED: 'cancelled',
};

export function gameLlm(backend: ApplicationBackend, title: string): GameLlmPort {
    return {createOperationId: randomUUID, generateJson: async (request, callerSignal) => {
        const {operationId, instructions, responseSchema, ...input} = request;
        const started = performance.now(), timeout = AbortSignal.timeout(65_000);
        const signal = AbortSignal.any([callerSignal, timeout]);
        let stage = 'validate', submitted = false;
        const receipt = (result: GameLlmResult): GameLlmResult => {
            const fields = {operationId, stage, result: result.ok ? 'success' : 'failure', durationMs: Math.round(performance.now() - started)};
            if (result.ok) log.info('game.generate', fields);
            else log.warn('game.generate', {...fields, code: result.code});
            return result;
        };
        const cancel = () => {if (submitted) void backend.cancelTextGeneration(operationId).catch(() => {
            log.warn('game.generate', {operationId, stage: 'cancel', result: 'failure', code: 'GAME_CANCEL_FAILED',
                durationMs: Math.round(performance.now() - started)});
        });};
        signal.addEventListener('abort', cancel, {once: true});
        try {
            signal.throwIfAborted();
            const schema = JSON.stringify(responseSchema), source = JSON.stringify(input);
            if (source.length + instructions.length + schema.length > 24_000) return receipt({ok: false, code: 'invalid-request'});
            const {default: Ajv} = await import('ajv');
            const validate = new Ajv({strict: false}).compile(responseSchema);
            stage = 'model';
            const model = (await backend.listTextModels()).find(model => model.default && model.available);
            if (!model) return receipt({ok: false, code: 'unconfigured'});
            signal.throwIfAborted();
            stage = 'session'; await backend.createSessionDraft({sessionId: operationId, title, inputText: ''});
            signal.throwIfAborted();
            stage = 'provider'; submitted = true;
            const prompt = instructions + '\nReturn only a JSON value matching this JSON Schema:\n' + schema;
            const content = await sessionGenerationResult(backend, {
                sessionId: operationId, operationId, prompt, source, previousDraft: '', connectionId: model.id,
            }, signal, () => {});
            signal.throwIfAborted();
            stage = 'response';
            const value = parseJson(content);
            return receipt(value !== undefined && validate(value) ? {ok: true, value} : {ok: false, code: 'invalid-response'});
        } catch (error) {
            const code = (error as {code?: string})?.code;
            return receipt({ok: false, code: timeout.aborted ? 'timeout' : callerSignal.aborted ? 'cancelled'
                : stage === 'validate' ? 'invalid-request' : (code && errorCodes[code]) || 'provider-failed'});
        } finally {signal.removeEventListener('abort', cancel);}
    }};
}

function parseJson(content: string): GameJson | undefined {
    if (content.length > 24_000) return;
    const text = content.trim();
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
    try {return JSON.parse(fenced?.[1] ?? text) as GameJson;} catch {return undefined;}
}
