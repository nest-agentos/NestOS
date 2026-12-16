import type {ConversationSnapshot} from '../contracts';
import {expect, it, vi} from 'vitest';
import {NativeMetricsObserver} from './native-metrics-observer';
import {nativeComposerIndicators} from './native-composer-indicators';

const base: ConversationSnapshot = {sessionId: 's', title: '', messages: [], requests: [], pending: false, gap: false, disconnected: false,
    canSend: true, canInterrupt: false, canRespond: false, supportsMetrics: true};
it('does not fetch on opening, turn changes or visibility changes', () => {
    const read = vi.fn(async () => base), observer = new NativeMetricsObserver({refreshMetrics: read} as never, vi.fn());
    observer.observe(base);
    observer.observe({...base, pending: true});
    observer.setActive(false);
    observer.setActive(true);
    expect(read).not.toHaveBeenCalled();
    observer.dispose();
});

it('shares indicator and dialog requests and reuses cached metrics on subsequent opens', async () => {
    let finish!: (state: ConversationSnapshot) => void;
    const read = vi.fn(() => new Promise<ConversationSnapshot>(resolve => {finish = resolve;})), changed = vi.fn();
    const observer = new NativeMetricsObserver({refreshMetrics: read} as never, changed);
    observer.observe(base);
    const first = observer.refresh(false), second = observer.refresh();
    expect(read).toHaveBeenCalledOnce();
    const observed = {...base, metrics: {observedAt: 1}};
    finish(observed);
    await expect(Promise.all([first, second])).resolves.toEqual([observed, observed]);
    expect(changed).toHaveBeenCalledOnce();
    observer.observe(observed);
    await expect(observer.refresh(false)).resolves.toEqual(observed);
    expect(read).toHaveBeenCalledOnce();
});

it('projects two compact indicators with an exclusive budget and accessible failure details', () => {
    const indicators = nativeComposerIndicators({...base, metrics: {observedAt: 1, contextWindow: {usedTokens: 190000, limitTokens: 200000},
        cost: {amountUsd: 12, kind: 'native-estimate'}, quota: {windows: [{id: 'primary', usedPercent: 95}]}}});
    expect(indicators).toHaveLength(2); expect(indicators[0].tone).toBe('warning'); expect(indicators[0].compactValue).toBeTruthy(); expect(indicators[1].label).toBe('额度');
    expect(indicators[1].detail).not.toContain('$'); expect(indicators[1].value).toBe('5%');
    const unknown = nativeComposerIndicators({...base, metricsError: {code: 'ETIMEDOUT'}});
    expect(unknown[1].value).toBe('—'); expect(unknown[1].detail).toContain('ETIMEDOUT');
});
it('discards a slow result after disposing the editor', async () => {
    let finish!: (state: ConversationSnapshot) => void;
    const read = vi.fn(() => new Promise<ConversationSnapshot>(resolve => {finish = resolve;})), changed = vi.fn();
    const observer = new NativeMetricsObserver({refreshMetrics: read} as never, changed);
    observer.observe(base);
    const request = observer.refresh();
    expect(read).toHaveBeenCalledExactlyOnceWith({fresh: true});
    observer.dispose();
    finish(base);
    await request;
    expect(changed).not.toHaveBeenCalled();
});

it('keeps session totals independent of context and shows the quote alongside a quota', () => {
    const state = {...base, usage: {scope: 'transcript' as const, complete: false, observedAt: 1,
        totals: {inputTokens: 25, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 2, reasoningTokens: 7}},
        usageEstimate: {currency: 'USD' as const, estimatedCostUsd: 0.000124, complete: true},
        metrics: {observedAt: 1, contextWindow: {usedTokens: 4, limitTokens: 10}, quota: {windows: [{id: 'primary', usedPercent: 95}]}}};
    const [context, quota] = nativeComposerIndicators(state);
    expect(context.progress).toBe(0.4);
    expect(context.rows?.[0].value).toContain('42');
    expect(context.rows?.[0].value).toContain('部分记录');
    expect(context.rows?.[0].value).toContain('0.000124');
    expect(quota.value).toBe('5%');
    expect(nativeComposerIndicators({...state, usageUnavailable: true})[0].rows?.[0].value).not.toContain('42');
});
