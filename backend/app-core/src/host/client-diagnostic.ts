import {diagnosticContext} from '@nestos/common';
import type {ClientDiagnostic} from '@nestos/app-contracts/services';

const identity = /^[a-zA-Z0-9_-]{1,160}$/;
const label = /^[a-z][a-z0-9.-]{0,63}$/;
const code = /^[A-Z][A-Z0-9_]{0,79}$/;
const tokens = {operation: label, operationId: identity, sessionId: identity, stage: label, code, remoteCode: code, requestId: identity};
const required = new Set(['operation', 'operationId', 'stage', 'code']);
const allowed = new Set([...Object.keys(tokens), 'result', 'durationMs', 'http', 'scroll', 'confirmation']);
type Scroll = NonNullable<ClientDiagnostic['scroll']>;
const requiredScroll = {
    gestures: 1_000_000, steps: 1_000_000, dropped: 1_000_000, batches: 1_000_000, maxBatch: 1_000_000,
    queueMs: 86_400_000, rpcMs: 86_400_000, frameMs: 86_400_000,
} satisfies Scroll;
const scrollLimits = {
    ...requiredScroll,
    starts: 1_000_000, moves: 1_000_000, vertical: 1_000_000, cancelled: 1_000_000, forwarded: 1_000_000,
    untracked: 1_000_000, local: 1_000_000, pointerMoves: 1_000_000, detached: 1_000_000,
    eventMs: 86_400_000, historyMs: 86_400_000,
    frames: 1_000_000, outputs: 1_000_000, truncated: 1_000_000, bottom: 1_000_000, pending: 1_000_000, received: 1_000_000,
} satisfies Required<Scroll>;

/** Rebuild an allowlisted record before it reaches the host runtime log. */
export function reportClientDiagnostic(value: ClientDiagnostic): void {
    const record = value as unknown as Record<string, unknown>;
    if (!record || typeof record !== 'object' || Object.keys(record).some(key => !allowed.has(key)) || !validTokens(record) || !validOutcome(record) || !validHttp(value.http))
        throw invalidDiagnostic();
    if (value.confirmation || value.result === 'success') return confirmationDiagnostic(value);
    const scroll = scrollMetadata(value);
    console.warn('[ClientDiagnostic]', {...diagnosticContext(), source: 'client', operation: value.operation, operationId: value.operationId,
        sessionId: value.sessionId, stage: value.stage, code: value.code, result: value.result, durationMs: value.durationMs,
        remoteCode: value.remoteCode, requestId: value.requestId, ...(value.http ? {http: {...value.http}} : {}), ...(scroll ? {scroll} : {})});
}
function confirmationDiagnostic(value: ClientDiagnostic): void {
    const timing = value.confirmation;
    if (!timing || value.operation !== 'confirmation.delivery' || value.stage !== 'paint'
        || !['CONFIRMATION_INLINE','CONFIRMATION_QUERY','CONFIRMATION_READ_FAILED'].includes(value.code)
        || value.http || value.scroll || !value.sessionId) throw invalidDiagnostic();
    const {receivedAt,publishedAt,queueMs,readMs,renderMs,frameMs} = timing;
    if (Object.keys(timing).length !== 6 || ![receivedAt,publishedAt].every(n=>validMetric(n,Number.MAX_SAFE_INTEGER))
        || ![queueMs,readMs,renderMs,frameMs].every(n=>validMetric(n,86400000))) throw invalidDiagnostic();
    console.info('[ConfirmationDelivery]',JSON.stringify({...diagnosticContext(),source:'client',operation:value.operation,
        operationId:value.operationId,sessionId:value.sessionId,stage:value.stage,result:value.result,code:value.code,
        durationMs:value.durationMs,receivedAt,publishedAt,queueMs,readMs,renderMs,frameMs}));
}
function invalidDiagnostic(): Error {
    return Object.assign(new Error('Invalid client diagnostic metadata'), {code: 'CLIENT_DIAGNOSTIC_INVALID'});
}
function scrollMetadata(diagnostic: ClientDiagnostic): Scroll | undefined {
    const field = Object.getOwnPropertyDescriptor(diagnostic, 'scroll');
    if (field && !('value' in field)) throw invalidDiagnostic();
    const value = field?.value;
    if (value === undefined) return;
    if (diagnostic.operation !== 'terminal.scroll' || !value || typeof value !== 'object' || Array.isArray(value)) throw invalidDiagnostic();
    return scrollMetrics(value);
}
function scrollMetrics(value: object): Scroll {
    if (Reflect.ownKeys(value).some(key => !Object.hasOwn(scrollLimits, key))) throw invalidDiagnostic();
    const result: Scroll = {...requiredScroll};
    for (const key of Object.keys(scrollLimits) as (keyof Scroll)[]) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor && !Object.hasOwn(requiredScroll, key)) continue;
        const metric = descriptor?.value;
        if (!validMetric(metric, scrollLimits[key])) throw invalidDiagnostic();
        result[key] = metric;
    }
    return result;
}
function validMetric(value: unknown, limit: number): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= limit;
}
function validHttp(value: ClientDiagnostic['http']): boolean {
    if (value === undefined) return true;
    if (!value || typeof value !== 'object') return false;
    const patterns: Record<string, RegExp> = {
        browserSessionId: /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/, traceId: /^[a-f0-9]{32}$/, spanId: /^[a-f0-9]{16}$/,
        method: /^(GET|POST|OTHER)$/, route: /^\/(api\/(application(?:\/events|\/files)?|health|identity)|resource)$/,
        rpcKind: /^(bootstrap|bootstrap-data|updates-read|updates-sync|queries|bindings|call|callback|reply|close|other)$/,
        capabilityKind:/^[A-Za-z][A-Za-z0-9_]{0,63}$/,networkCode:/^(?:E[A-Z0-9_]{1,63}|UND_ERR_[A-Z0-9_]{1,63})$/,
        rpcMethod: /^[A-Za-z][A-Za-z0-9_]{0,63}$/, responseType: /^(json|html|text|other)$/, errorKind: /^(abort|network|type|other)$/,
    };
    const limits: Record<string, [number, number]> = {occurredAt: [0, 8640000000000000], requestBytes: [0, 1024**3], contentLength: [0, 1024**3], status: [100, 599],rpcBatchSize:[0,1024],rpcAttempt:[1,2]};
    if (!['browserSessionId','traceId','spanId','occurredAt','method','route'].every(k => k in value)) return false;
    return Object.entries(value).every(([key, v]) => v === undefined ? Object.hasOwn(patterns,key) || Object.hasOwn(limits,key) || key === 'online'||key==='rpcMethods'
        : Object.hasOwn(patterns,key) ? typeof v === 'string' && patterns[key].test(v)
        : Object.hasOwn(limits,key) ? typeof v === 'number' && Number.isSafeInteger(v) && v >= limits[key][0] && v <= limits[key][1]
        : key==='rpcMethods'?Array.isArray(v)&&v.length<=32&&v.every(name=>typeof name==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name))
        : key === 'online' && typeof v === 'boolean');
}
function validTokens(record: Record<string, unknown>): boolean {
    return Object.entries(tokens).every(([key, pattern]) => record[key] === undefined ? !required.has(key)
        : typeof record[key] === 'string' && pattern.test(record[key] as string));
}
function validOutcome(record: Record<string, unknown>): boolean {
    return (record.result === 'retrying' || record.result === 'failure' || record.result === 'success') && typeof record.durationMs === 'number'
        && Number.isFinite(record.durationMs) && record.durationMs >= 0 && record.durationMs <= 86400000;
}
