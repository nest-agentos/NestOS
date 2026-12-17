import {mergeOperationRecords} from '@nestos/llm-ui/operations';
import type {OperationRecord} from '@nestos/llm-ui';
import type {ConversationUIState, ISessionRepository} from '@nestos/llm-session/contracts';
import {createModuleLogger, randomUUID, t} from '@nestos/common';
import {writeUIStateConditionally, type SessionUIStateWriter} from './conditional-ui-state';
import {canonicalJson} from '../utils/canonical-json';
const log = createModuleLogger('workspace-operation-store');
type Repository = Pick<ISessionRepository, 'getManifest' | 'compareAndSetUIState'>;

/** UI owns merge policy; Session supplies only an atomic revision condition on opaque data. */
export async function persistOperations(repository: Repository, sessionId: string, incoming: readonly OperationRecord[],
    writer?: SessionUIStateWriter): Promise<readonly OperationRecord[]> {
    const proposed = structuredClone(incoming), operationId = randomUUID(), started = Date.now();
    const prepare = (state: ConversationUIState | undefined) => {
        readRecords(proposed, sessionId);
        const stored = readRecords(state?.operationRecords, sessionId), merged = mergeOperationRecords(stored, proposed);
        return {value: merged, ...(sameRecords(stored, merged) ? {} : {patch: {operationRecords: JSON.parse(JSON.stringify(merged))}})};
    };
    const options = {unavailable: () => failure('OPERATION_STORE_UNAVAILABLE'), conflict: () => failure('OPERATION_SAVE_CONFLICT'),
        report: (stage: string, attempt: number, error?: unknown) => report(operationId, started, stage, attempt, error)};
    return writer ? writer.write(prepare, options) : writeUIStateConditionally(repository, sessionId, prepare, options);
}
function readRecords(value: unknown, sessionId: string): readonly OperationRecord[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some(record => !record || record.conversationId !== sessionId)) throw failure('OPERATION_RECORD_INVALID');
    return value;
}
function sameRecords(left: readonly OperationRecord[], right: readonly OperationRecord[]): boolean {return canonicalJson(left) === canonicalJson(right);}
function failure(code: 'OPERATION_STORE_UNAVAILABLE' | 'OPERATION_SAVE_CONFLICT' | 'OPERATION_RECORD_INVALID'): Error {
    const key = code === 'OPERATION_STORE_UNAVAILABLE' ? 'callable.submission.storeUnavailable'
        : code === 'OPERATION_SAVE_CONFLICT' ? 'callable.submission.storeConflict' : 'callable.submission.invalidLedger';
    return Object.assign(new Error(t(key)), {code});
}
function report(operationId: string, started: number, stage: string, attempt: number, error?: unknown): void {
    const code = (error as {code?: unknown})?.code;
    const data = {operation: 'workspace.operations.save', operationId, stage, attempt, result: error ? 'failure' : 'success',
        durationMs: Date.now() - started, code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : error ? 'OPERATION_STORE_FAILED' : undefined};
    try {if (error) log.warn('Operation journal persistence', data); else log.debug('Operation journal persistence', data);}
    catch { /* Logging cannot acknowledge an uncommitted operation or hide the original error. */ }
}
