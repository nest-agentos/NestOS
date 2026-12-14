import { expect, it } from 'vitest';
import { createUsageCostEstimator } from '../src/projects/usage-estimator';
import { observeConversation } from '../src/projects/conversation-view';
import type { ModelPricingConfig } from '@nestos/kernel-adapters/contracts';
const tokens = {inputTokens: 1000000, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, reasoningTokens: 0};
const usage = {sessionId: 's', revision: 'r', complete: true, source: 'native-history' as const, scope: 'transcript' as const, observedAt: Date.now(),
    totals: tokens, entries: [{id: 'e', turnId: 't', providerId: 'p', modelId: 'm', tokens}]};
it('caches quotes per session revision and invalidates them when the supplied pricing changes', () => {
    let pricing: ModelPricingConfig = {model_pricing: [{id: 'default', price: [2, 0, 0, 0], providers: {}}]};
    const quote = createUsageCostEstimator(() => pricing), first = quote(usage);
    expect(first.estimatedCostUsd).toBe(2); expect(quote(usage)).toBe(first);
    pricing = {model_pricing: [{id: 'default', price: [5, 0, 0, 0], providers: {}}]};
    expect(quote(usage).estimatedCostUsd).toBe(5);
    expect(quote({...usage, sessionId: 'other', revision: 'r2'})).not.toBe(first);
});
it('projects injected quotes through all host calls and leaves the native snapshot unmodified', async () => {
    const state = {usage, title: 'native', messages: [], requests: [], pending: false, canSend: true, gap: false, disconnected: false};
    const source = {snapshot: () => state, read: async () => state, subscribe: () => () => {}, refresh: async () => state, close: async () => {}};
    const view = observeConversation(source as never, createUsageCostEstimator(() => ({model_pricing: [{id: 'default', price: [3, 0, 0, 0], providers: {}}]})));
    expect((await view.read()).usageEstimate?.estimatedCostUsd).toBe(3);
    expect((await view.refresh()).usageEstimate?.estimatedCostUsd).toBe(3);
    expect('usageEstimate' in state).toBe(false);
    await view.close();
});

it('keeps native operations usable when an optional pricing policy fails', async () => {
    const state = {usage, title: 'native', sessionId: 's', messages: [], requests: [], pending: false, canSend: true, gap: false, disconnected: false};
    let sent = false;
    const source = {snapshot: () => state, send: async () => {sent = true; return state;}, close: async () => {}};
    const view = observeConversation(source as never, () => {throw new Error('invalid custom policy');});
    const result = await view.send('message');
    expect(sent).toBe(true); expect(result.usageEstimate).toBeUndefined(); expect(result.usage?.sessionId).toBe('s');
    await view.close();
});

it('pairs cache-aware cost deltas with independent subscription windows and discards reset samples', async () => {
    let pricing: ModelPricingConfig = {model_pricing: [{id:'default', price:[10,20,5,2], providers:{}}]};
    const sample = (at: number, factor: number, used: number, reset = 100) => {
        const buckets = {...tokens, inputTokens: factor * 1e6, cacheReadTokens: factor * 1e6};
        return {sessionId:'s', messages:[], metrics:{observedAt:at, quota:{windows:[
            {id:'primary', resetsAt:reset, usedPercent:used}, {id:'secondary', resetsAt:200, usedPercent:factor * 2}]}},
            usage:{...usage, revision:String(factor), totals:buckets, entries:[{...usage.entries[0], tokens:buckets}]}};
    };
    let state = sample(1, 1, 20);
    const source = {snapshot:()=>state, refresh:async()=>state, close:async()=>{}};
    const view = observeConversation(source as never, createUsageCostEstimator(()=>pricing));
    const values = async () => (await view.refresh()).metrics?.quotaValues;
    expect(await values()).toBeUndefined();
    state = sample(2, 2, 30);
    expect(await values()).toEqual([{id:'primary',totalUsd:120,remainingUsd:84,observedPercent:10},
        {id:'secondary',totalUsd:600,remainingUsd:576,observedPercent:2}]);
    state = sample(2, 3, 30);
    expect((await values())?.[0].totalUsd).toBe(120);
    state = sample(3, 4, 60);
    expect((await values())?.[0]).toMatchObject({totalUsd:90,remainingUsd:36,observedPercent:40});
    state = sample(4, 5, 10, 150);
    expect((await values())?.map(v=>v.id)).toEqual(['secondary']);
    state = sample(5, 5, 20, 150);
    expect((await values())?.map(v=>v.id)).toEqual(['secondary']);
    state = sample(6, 6, 30, 150);
    pricing = {model_pricing: [{id:'default', price:[20,20,5,2], providers:{}}]};
    expect(await values()).toBeUndefined();
    state = sample(7, 7, 40, 150);
    expect((await values())?.[0].totalUsd).toBe(220);
    state = sample(8, 8, 50, 150);
    state.usage.complete = false;
    expect(await values()).toBeUndefined();
    await view.close();
});
