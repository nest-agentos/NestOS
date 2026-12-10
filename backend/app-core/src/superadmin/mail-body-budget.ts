import {KernelErrorCode, type EffectExecutionContext} from '@nestos/durable-kernel';
import type {MailBodyRequest} from '@nestos/superadmin';

type ReadReceipt = {effectId: string; requestId: string; refId: string; mode: Exclude<MailBodyRequest['mode'], 'source'>; bytes: number};
type BodyRead = Omit<ReadReceipt, 'effectId' | 'bytes'>;
type State = NonNullable<EffectExecutionContext['sessionState']>;

const MAX_MESSAGES = 32;
const MAX_PAGES = 64;
const limits = {preview: 32 * 1024, full: 1024 * 1024};

export function bodyReadBudget(execution: EffectExecutionContext, request: BodyRead) {
    const {sessionState, taskId, effectId, abortSignal} = execution;
    if (!sessionState || !taskId || !effectId) throw failure('MAIL_BODY_EXECUTION_REQUIRED');
    const key = 'superadmin.mail-body.' + taskId;
    return {
        async remaining() {
            const entry = await sessionState.get<ReadReceipt[]>(key);
            return allowance(entry?.value ?? [], request, effectId);
        },
        commit: (bytes: number) => settle(sessionState, key, {...request, effectId, bytes}, abortSignal),
    };
}

function allowance(receipts: ReadReceipt[], request: BodyRead, effectId: string): number {
    const previous = receipts.find(receipt => receipt.effectId === effectId);
    if (previous) {
        if (request.requestId !== previous.requestId) throw failure('MAIL_BODY_EXECUTION_CONFLICT');
        return previous.bytes;
    }
    const refs = new Set(receipts.map(receipt => receipt.refId));
    const used = receipts.filter(receipt => receipt.mode === request.mode).reduce((sum, receipt) => sum + receipt.bytes, 0);
    if ((!refs.has(request.refId) && refs.size >= MAX_MESSAGES) || receipts.length >= MAX_PAGES || used >= limits[request.mode])
        throw failure('MAIL_BODY_BUDGET_EXCEEDED');
    return limits[request.mode] - used;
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
