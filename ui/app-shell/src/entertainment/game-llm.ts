import {createModuleLogger, randomUUID} from '@nestos/common';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {GameJson, GameLlmPort, GameLlmResult, GameLlmSelection, GameLlmTarget} from '@nestos/entertainment-ui';
import {sessionGenerationResult} from '../browser/session-generation-result';

import {harnessConnections, harnessGameResult, harnessPrefix, type GameHarness} from './game-harness';

const log = createModuleLogger('game-llm');
type Failure = Extract<GameLlmResult, {ok: false}>['code'];
const errorCodes: Partial<Record<string, Failure>> = {
    TEXT_MODEL_UNCONFIGURED: 'unconfigured', TEXT_MODEL_UNAVAILABLE: 'unconfigured', TEXT_CONNECTION_DISABLED: 'unconfigured',
    TEXT_CREDENTIALS_MISSING: 'unconfigured', TEXT_AUTH_REJECTED: 'denied', TEXT_RATE_LIMITED: 'rate-limited',
    TEXT_PROVIDER_TIMEOUT: 'timeout', TEXT_CANCELLED: 'cancelled',
    GAME_TARGET_UNAVAILABLE: 'unconfigured', GAME_HARNESS_INTERACTION: 'interaction-required', EACCES: 'denied',
};

export function gameLlm(backend: ApplicationBackend, title: string, harness?: GameHarness, folderSegments?: readonly string[]): GameLlmPort {
    const ensuredSessions = new Set<string>();
    return {createOperationId: randomUUID, targets: () => listTargets(backend, harness), generateJson: async (request, callerSignal) => {
        const {operationId, sessionId, thinking, instructions, responseSchema, target, ...input} = request;
        const effectiveSessionId = sessionId && /^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) ? sessionId : operationId;
        const started = performance.now(), timeout = AbortSignal.timeout(65_000);
        const signal = AbortSignal.any([callerSignal, timeout]);
        const useHarness = target?.id.startsWith(harnessPrefix);
        let stage = 'validate', submitted = false;
        const receipt = (result: GameLlmResult): GameLlmResult => {
            const fields = {operationId, sessionId: effectiveSessionId, stage, result: result.ok ? 'success' : 'failure', durationMs: Math.round(performance.now() - started)};
            if (result.ok) log.info('game.generate', fields);
            else log.warn('game.generate', {...fields, code: result.code});
            return result;
        };
        const cancel = () => {if (submitted) void backend.cancelTextGeneration(operationId).catch(() => {
            log.warn('game.generate', {operationId, sessionId: effectiveSessionId, stage: 'cancel', result: 'failure', code: 'GAME_CANCEL_FAILED',
                durationMs: Math.round(performance.now() - started)});
        });};
        signal.addEventListener('abort', cancel, {once: true});
        try {
            signal.throwIfAborted();
            const schema = JSON.stringify(responseSchema), source = JSON.stringify(input);
            if (source.length + instructions.length + schema.length > 24_000) return receipt({ok: false, code: 'invalid-request'});
            const {default: Ajv} = await import('ajv');
            const validate = new Ajv({strict: false}).compile(responseSchema);
            const prompt = instructions + '\nReturn only a JSON value matching this JSON Schema:\n' + schema;
            stage = useHarness ? 'harness' : 'model';
            const content = useHarness
                ? await harnessGameResult(harness, target!.id.slice(harnessPrefix.length), title,
                    prompt + '\nUse the supplied game context and answer directly without tools or project changes.\n' + source, operationId, signal)
                : await modelGameResult(backend, title, effectiveSessionId, ensuredSessions, operationId, target, prompt, source, thinking, folderSegments, signal, () => {
                    stage = 'provider'; submitted = true;
                });
            signal.throwIfAborted();
            stage = 'response';
            const value = parseJson(content);
            return receipt(value !== undefined && validate(value) ? {ok: true, value} : {ok: false, code: 'invalid-response'});
        } catch (error) {
            const code = (error as {code?: string})?.code;
            if (code === 'ENOENT' || code === 'TEXT_SESSION_UNAVAILABLE') ensuredSessions.delete(effectiveSessionId);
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

async function listTargets(backend: ApplicationBackend, harness?: GameHarness): Promise<GameLlmTarget[]> {
    const operationId = randomUUID(), started = performance.now();
    const [models, connections] = await Promise.allSettled([backend.listTextModels({configuredConnectionsOnly: true}), harnessConnections(harness)]);
    const fields = {operationId, stage: 'targets', durationMs: Math.round(performance.now() - started)};
    if (models.status === 'rejected') log.warn('game.connections', {...fields, result: 'failure', code: 'GAME_MODEL_LIST_FAILED'});
    if (connections.status === 'rejected') log.warn('game.connections', {...fields, result: 'failure', code: 'GAME_HARNESS_LIST_FAILED'});
    if (models.status === 'rejected' && connections.status === 'rejected') throw models.reason;
    const direct: GameLlmTarget[] = models.status === 'fulfilled' ? models.value.filter(entry => entry.available)
        .map(entry => ({id: entry.id, label: entry.name, kind: 'model', ...(entry.default && {default: true})})) : [];
    const alternates: GameLlmTarget[] = connections.status === 'fulfilled' ? connections.value.map(connection =>
        ({id: harnessPrefix + connection.id, label: connection.name, kind: 'harness'})) : [];
    log.debug('game.connections', {...fields, result: 'success', count: direct.length + alternates.length});
    return [...direct, ...alternates];
}

async function modelGameResult(backend: ApplicationBackend, title: string, sessionId: string, ensuredSessions: Set<string>,
    operationId: string, target: GameLlmSelection | undefined, prompt: string, source: string, thinking: boolean | undefined,
    folderSegments: readonly string[] | undefined, signal: AbortSignal, dispatched: () => void): Promise<string> {
    const model = (await backend.listTextModels({configuredConnectionsOnly: true})).find(model => model.available && (target ? model.id === target.id : model.default));
    if (!model)
        throw Object.assign(new Error('Model selection unavailable'), {code: 'GAME_TARGET_UNAVAILABLE'});
    signal.throwIfAborted();
    if (!ensuredSessions.has(sessionId)) {
        await backend.createSessionDraft({sessionId, title: sessionTitle(title), inputText: '', ...(folderSegments?.length ? {folderSegments} : {})});
        ensuredSessions.add(sessionId);
    }
    signal.throwIfAborted(); dispatched();
    return sessionGenerationResult(backend, {sessionId, operationId, prompt, source,
        previousDraft: '', connectionId: model.id, ...(thinking !== undefined ? {thinkingEnabled: thinking} : {})}, signal, () => {});
}

function sessionTitle(title: string, now = new Date()): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    return `${title}-${stamp}`;
}
