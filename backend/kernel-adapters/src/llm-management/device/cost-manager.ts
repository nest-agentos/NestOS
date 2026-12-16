// @file: kernel-adapters/llm-management/device/cost-manager.ts
//
// CostManager — wrapper around CostStore exposing recordCost / queryCosts.

import type { ILLMManagementService } from '@nestos/kernel-adapters/contracts';
import { CostStore } from '../cost/cost-store';
import type {ApiProtocol, LLMLogSink} from '@nestos/driver-llm/contracts';
import {validatedUsage, usageCostMicros, type ModelReceipt, type GlobalModelRates} from './global-model-access';

interface HistorySource {
    sessionId: string;
    providerId: string;
    connectionId: string;
    protocol(model: string): ApiProtocol | undefined;
    rates(model: string): GlobalModelRates | undefined;
    recordUsage?: import('./global-model-access').GlobalModelAccess['recordUsage'];
}

export class CostManager {
    constructor(private readonly costStore: CostStore) {}

    // Accounting diagnostics must never cause a successful provider request to be retried.
    async recordUsage(receipt: ModelReceipt, source: HistorySource, logger?: LLMLogSink): Promise<void> {
        const {requestId, model, usage, quote} = receipt;
        const report = historyReporter(requestId, logger);
        try {
            const protocol = quote?.protocol ?? source.protocol(model);
            const tokens = protocol && validatedUsage(usage, protocol);
            if (!protocol || !tokens)
                return report('skipped', 'COST_USAGE_INCOMPLETE');
            const rates = quote?.rates ?? source.rates(model);
            const micros = rates && usageCostMicros(usage, {protocol, rates});
            const total = tokens.inputTokens + tokens.outputTokens + tokens.cacheWriteTokens + tokens.cacheReadTokens;
            const detail = {sessionId: receipt.sessionId ?? source.sessionId, providerId: source.providerId, modelId: model};
            try {source.recordUsage?.(requestId, total, micros, detail);}
            catch {report('failure', 'COST_PLATFORM_USAGE_FAILED');}
            const {connectionId, providerId} = source;
            await this.costStore.recordReceipt(requestId, {sessionId: receipt.sessionId ?? source.sessionId, connectionId,
                providerId, modelId: model, date: new Date().toISOString().slice(0, 10), requests: 1,
                inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens,
                cacheWriteTokens: tokens.cacheWriteTokens, cacheReadTokens: tokens.cacheReadTokens,
                cost: (micros ?? 0) / 1_000_000, ...(micros === undefined ? {unpricedRequests: 1} : {})});
            report('success', micros === undefined ? 'COST_UNPRICED' : undefined);
        } catch {report('failure', 'COST_HISTORY_WRITE_FAILED');}
    }

    async recordCost(params: Parameters<ILLMManagementService['recordCost']>[0]): Promise<void> {
        await this.costStore.recordCost(params);
    }

    async queryCosts(filter?: {
        dateFrom?: string;
        dateTo?: string;
        providerId?: string;
    }): Promise<import('@nestos/kernel-adapters/contracts').CostRecord[]> {
        return this.costStore.queryAll(filter);
    }

    queryBySession(sessionId: string): Promise<import('@nestos/kernel-adapters/contracts').CostRecord[]> {
        return this.costStore.queryBySession(sessionId);
    }

    queryAll(filter?: { providerId?: string; dateFrom?: string; dateTo?: string }): Promise<import('@nestos/kernel-adapters/contracts').CostRecord[]> {
        return this.costStore.queryAll(filter);
    }
}

function historyReporter(operationId: string, logger?: LLMLogSink) {
    const started = performance.now();
    return (result: string, code?: string) => {
        const event = {operation: 'model.cost.record', operationId, stage: 'history', result, code,
            durationMs: Math.round(performance.now() - started)};
        try {
            if (code) (logger ?? console).warn(event.operation, event);
            else logger?.debug(event.operation, event);
        } catch { /* Diagnostics are optional. */ }
    };
}
