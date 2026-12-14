import {createModuleLogger, sha256HexSync} from '@nestos/common';
import type {RoomWorkflowCommand, RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';
import {getFileRecoveryOwner} from '../persistence/file-recovery-store';
import {roomErrorCode, roomOperation} from './operations';

type Start = Extract<RoomWorkflowCommand, {kind: 'start'}>;
type Identity = Pick<Start, 'operationId' | 'runId' | 'branchId'>;
const log = createModuleLogger('workbench-room');
const pending = new Map<string, Identity>();
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function recoveryKey({operationId, runId, branchId, ...request}: Start): string {
    return 'nestos.workflow.start.v1:' + sha256HexSync(JSON.stringify([getFileRecoveryOwner(), request]));
}

function storage<T>(operationId: string, stage: string, work: (store: Storage) => T): T | undefined {
    const started = performance.now();
    try {return work(globalThis.sessionStorage);}
    catch (error) {
        log.warn('workflow.start.storage', {operationId, stage, result: 'failure',
            code: error instanceof DOMException && error.name === 'QuotaExceededError' ? 'WINDOW_STORAGE_QUOTA' : 'WINDOW_STORAGE_UNAVAILABLE',
            durationMs: Math.round(performance.now() - started)});
    }
}

function restore(key: string, operationId: string): Identity | undefined {
    const local = pending.get(key);
    if (local) return local;
    const raw = storage(operationId, 'restore', store => store.getItem(key));
    if (!raw) return;
    const [op, run, branch, ...extra] = raw.split('/');
    if (!op || !run || !branch || extra.length || ![op, run, branch].every(id => uuid.test(id))) {
        throw Object.assign(new Error('WORKFLOW_START_STATE_INVALID'), {code: 'WORKFLOW_START_STATE_INVALID'});
    }
    return {operationId: op, runId: run, branchId: branch};
}

function forget(key: string, identity: Identity): void {
    if (pending.get(key) !== identity) return;
    pending.delete(key);
    storage(identity.operationId, 'release', store => store.removeItem(key));
}

function uncertain(error: unknown): boolean {
    const code = roomErrorCode(error, 'ROOM_CHANGE_FAILED');
    return (error as {outcome?: string})?.outcome === 'unknown'
        || ['HTTP_CONNECTION_LOST', 'HTTP_RESPONSE_READ_FAILED', 'ETIMEOUT', 'WORKFLOW_START_RECEIPT_MISMATCH',
            'WORKFLOW_START_RECONCILE_REQUIRED', 'WORKFLOW_COMMAND_RECONCILE_REQUIRED'].includes(code);
}

/** Only an explicit confirmation can replay the original command. Never persist its contents. */
export async function submitWorkflowStart(api: Pick<RoomWorkflowOperatorPort, 'change'>, request: Start) {
    const key = recoveryKey(request);
    const {operationId, runId, branchId} = request;
    const prior = restore(key, operationId);
    const identity = prior ?? {operationId, runId, branchId};
    pending.set(key, identity);
    storage(identity.operationId, 'prepare', store =>
        store.setItem(key, [identity.operationId, identity.runId, identity.branchId].join('/')));
    try {
        const receipt = await roomOperation('room.change', prior ? 'reconcile-start' : 'start', identity.operationId, async () => {
            const result = await api.change({...request, ...identity});
            if (result.operationId !== identity.operationId || result.runId !== identity.runId || result.branchId !== identity.branchId)
                throw Object.assign(new Error('WORKFLOW_START_RECEIPT_MISMATCH'), {code: 'WORKFLOW_START_RECEIPT_MISMATCH'});
            return result;
        });
        forget(key, identity);
        return receipt;
    } catch (error) {
        if (!prior && !uncertain(error)) forget(key, identity);
        throw error;
    }
}
