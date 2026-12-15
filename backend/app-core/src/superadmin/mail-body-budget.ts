import type {MailExecution} from './mail-execution';
import {KernelErrorCode} from '@nestos/durable-kernel';
import type {MailBodyRequest} from '@nestos/superadmin';

type ReadReceipt = {delegated?: boolean; effectId: string; requestId: string; refId: string; mode: Exclude<MailBodyRequest['mode'], 'source'>; bytes: number};
type BodyRead = Omit<ReadReceipt, 'effectId' | 'bytes'>;
type State = NonNullable<MailExecution['sessionState']>;

const MAX_MESSAGES = 32;
const MAX_PAGES = 64;
const limits = {preview: 32 * 1024, full: 1024 * 1024};
const commits = new WeakMap<State, Map<string, Promise<void>>>();

export function bodyReadBudget(execution: MailExecution, request: BodyRead) {
    const {sessionState, taskId, effectId, abortSignal} = execution;
    if (!sessionState || !taskId || !effectId) throw failure('MAIL_BODY_EXECUTION_REQUIRED');
    const key = 'superadmin.mail-body.' + taskId;
    return {
        async remaining() {
            const entry = await sessionState.get<ReadReceipt[]>(key);
            return allowance(entry?.value ?? [], request, effectId);
        },
        commit: (bytes: number) => queueReceipt(sessionState, key, {...request, effectId, bytes}, abortSignal),
    };
}

// Only serialize the receipt update. Independent reads overlap and other writers still face the version check.
function queueReceipt(state: State, key: string, receipt: ReadReceipt, signal: AbortSignal) {
    const queue = commits.get(state) ?? new Map<string, Promise<void>>();
    commits.set(state, queue);
    const pending = (queue.get(key) ?? Promise.resolve()).then(() => settle(state, key, receipt, signal));
    const tail = pending.then(() => {}, () => {});
    queue.set(key, tail);
    void tail.then(() => {if (queue.get(key) === tail) queue.delete(key);});
    return pending;
}

function allowance(receipts: ReadReceipt[], request: BodyRead, effectId: string): number {
    const previous = receipts.find(receipt => receipt.effectId === effectId);
    if (previous) {
        if (request.requestId !== previous.requestId) throw failure('MAIL_BODY_EXECUTION_CONFLICT');
        return previous.bytes;
    }
    return availableBytes(receipts,request);
}

function availableBytes(receipts: ReadReceipt[], request: BodyRead) {
    const refs = new Set(receipts.map(receipt => receipt.refId));
    const direct = receipts.filter(item => !item.delegated);
    const directRefs = new Set(direct.map(item => item.refId));
    if (!request.delegated && !directRefs.has(request.refId) && directRefs.size >= MAX_MESSAGES)
        throw failure('MAIL_BODY_BUDGET_EXCEEDED');
    if ((!refs.has(request.refId) && refs.size >= 50) || receipts.length >= MAX_PAGES)
        throw failure('MAIL_BODY_BUDGET_EXCEEDED');
    return checkBytes(receipts,direct,request);
}

function checkBytes(receipts: ReadReceipt[], direct: ReadReceipt[], request: BodyRead) {
    const used = receipts.filter(receipt => receipt.mode === request.mode).reduce((sum, receipt) => sum + receipt.bytes, 0);
    const max = request.mode === 'preview' ? 50 * 2048 : limits.full;
    const available = request.mode === 'preview' && !request.delegated
        ? Math.min(max-used,limits.preview-direct.filter(item=>item.mode==='preview').reduce((n,r)=>n+r.bytes,0)) : max-used;
    if (available <= 0)
        throw failure('MAIL_BODY_BUDGET_EXCEEDED');
    return available;
}

async function settle(state: State, key: string, receipt: ReadReceipt, signal: AbortSignal) {
    for (let attempt = 0; attempt < 12; attempt++) {
        signal.throwIfAborted();
        const entry = await state.get<ReadReceipt[]>(key), receipts = entry?.value ?? [];
        if (receipt.bytes > allowance(receipts, receipt, receipt.effectId)) throw failure('MAIL_BODY_BUDGET_EXCEEDED');
        const previous = receipts.find(item => item.effectId === receipt.effectId);
        if (previous) {
            if (receipt.bytes !== previous.bytes) throw failure('MAIL_BODY_EXECUTION_CONFLICT');
            return;
        }
        try {
            await state.set(key, [...receipts, receipt], entry?.version ?? null, 'latest');
            return;
        } catch (error) {
            if ((error as {code?: string}).code !== KernelErrorCode.CONFLICT) throw error;
        }
    }
    throw failure('MAIL_BODY_BUDGET_CONFLICT');
}

function failure(code: string) {return Object.assign(new Error(code), {code});}
