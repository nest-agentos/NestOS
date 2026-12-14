import {pricingTable} from './usage-estimator';
import type {HarnessConversationSnapshot} from '@nestos/cells-driver';
import type {UsageCostEstimate} from '@nestos/kernel-adapters/contracts';

type Metrics = NonNullable<HarnessConversationSnapshot['metrics']>;
type Window = NonNullable<Metrics['quota']>['windows'][number];
type Sample = {at: number; usd: number; used: number};
type Value = {id: string; totalUsd: number; remainingUsd: number; observedPercent: number};
type History = {base: Sample; last: Sample; value?: Value};

function advance(id: string, prior: History | undefined, next: Sample): History {
    if (!prior || next.used < prior.last.used || next.usd < prior.last.usd) return {base: next, last: next};
    if (next.at <= prior.last.at) return prior;
    const {base} = prior;
    if (next.used === prior.last.used) return prior;
    // An unpaired quota increase can come from another session.
    if (next.usd <= prior.last.usd) return {base: next, last: next};
    const observedPercent = next.used - base.used;
    const totalUsd = (next.usd - base.usd) * 100 / observedPercent;
    if (observedPercent < 1 || !Number.isFinite(totalUsd)) return {base, last: next};
    const remainingUsd = totalUsd * ((100 - next.used) / 100);
    return {base, last: next, value: {id, totalUsd, remainingUsd, observedPercent}};
}

/** Only pair fresh quota observations within one live conversation and reset window. */
export class QuotaValue {
    private history = new Map<string, History>();
    private at = -1;
    private values: Value[] = [];
    private session?: string;
    private table?: ReturnType<typeof pricingTable>;

    project(state: HarnessConversationSnapshot, quote?: UsageCostEstimate) {
        const {metrics, sessionId} = state;
        const table = quote && pricingTable(quote);
        if (sessionId !== this.session || table !== this.table) {
            this.table = table;
            this.session = sessionId;
            this.history.clear();
            this.values = [];
            this.at = -1;
        }
        if (!sessionId || !metrics?.quota || metrics.quota.unlimited || metrics.errors?.quota || state.metricsError) return metrics;
        if (metrics.observedAt < this.at) return metrics;
        if (metrics.observedAt > this.at) {
            this.at = metrics.observedAt;
            const priced = quote?.complete && !state.usageUnavailable && state.usage?.sessionId === sessionId;
            const usd = priced ? quote.estimatedCostUsd : undefined;
            this.collect(metrics.quota.windows, usd);
        }
        return this.values.length ? {...metrics, quotaValues: this.values} : metrics;
    }

    private collect(rows: Window[], usd?: number | null) {
        const history = new Map<string, History>();
        this.values = [];
        for (const {id, windowMinutes, resetsAt, usedPercent: used} of rows) {
            if (usd == null || used == null || resetsAt == null || resetsAt <= this.at) continue;
            const key = JSON.stringify([id, windowMinutes, resetsAt]);
            const item = advance(id, this.history.get(key), {at: this.at, usd, used});
            history.set(key, item);
            if (item.value) this.values.push(item.value);
        }
        this.history = history;
    }
}
