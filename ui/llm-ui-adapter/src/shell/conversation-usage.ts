import type {ConversationSnapshot} from '../contracts';
import { getLocale, t } from '@nestos/common';


/** Renders host-prepared usage and quotes; no provider catalogs or pricing rules. */
export function conversationUsage(snapshot: ConversationSnapshot): string {
    if (snapshot.usageUnavailable) return t('harness.usageUnknown');
    const usage = snapshot.usage;
    if (!usage) return '';
    const tokens = usage.totals;
    const total = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens + tokens.outputTokens;
    const count = new Intl.NumberFormat(getLocale()).format(total);
    return [`${t('harness.usage')} ${count}`, !usage.complete ? t('harness.usagePartial') : ''].filter(Boolean).join(' · ');
}

export function sessionUsageDetail(snapshot: ConversationSnapshot, includePrice: boolean): string {
    const totals = !snapshot.usageUnavailable && snapshot.usage?.totals;
    const lines = [conversationUsage(snapshot) || t('harness.usageUnknown')];
    if (totals) {
        const count = new Intl.NumberFormat(getLocale()).format;
        lines.push(t('harness.sessionTokens', {input: count(totals.inputTokens), output: count(totals.outputTokens),
            read: count(totals.cacheReadTokens), write: count(totals.cacheWriteTokens)}));
    }
    const native = snapshot.metrics?.cost?.amountUsd;
    const estimate = snapshot.usageUnavailable ? undefined : snapshot.usageEstimate;
    const price = native ?? estimate?.estimatedCostUsd;
    if (includePrice && price != null && Number.isFinite(price) && price >= 0) {
        const amount = new Intl.NumberFormat(getLocale(), {style: 'currency', currency: 'USD', maximumFractionDigits: 6}).format(price);
        lines.push([native != null ? t('harness.metricsNativeCost') : t('harness.estimatedCost'), amount,
            native == null && !estimate?.complete ? t('harness.usagePartial') : ''].filter(Boolean).join(' · '));
    }
    return lines.join('\n');
}
