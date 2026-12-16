import {getLocale, t} from '@nestos/common';
import type {ModelBudgetsManagement, ModelBudgetPolicy} from '@nestos/app-contracts/user-permissions';

const usd = (micros: number) => new Intl.NumberFormat(getLocale(), {
    style: 'currency', currency: 'USD', maximumFractionDigits: 6,
}).format(micros / 1_000_000);

function usageText(policy: ModelBudgetPolicy): string {
    const {usage, period} = policy;
    if (!usage) {
        const settled = [policy.settled ? policy.settled.toLocaleString(getLocale()) + ' Token' : '',
            policy.usdMicros?.settled ? usd(policy.usdMicros.settled) : ''].filter(Boolean);
        return period + ' UTC · ' + (settled.length ? t('modelBudgets.settled') + ' ' + settled.join(' · ') : '—');
    }
    const amount = usd(usage.usdMicros);
    const price = usage.unpriced && usage.requests === usage.unpriced ? t('settings.cost.unpriced') :
        usage.unpriced ? t('modelBudgets.partialUsd', {amount, count: usage.unpriced}) : amount;
    return [period + ' UTC', usage.tokens.toLocaleString(getLocale()) + ' Token', price].join(' · ');
}

export function composerAccountDetails(port?: ModelBudgetsManagement) {
    if (!port?.current) return;
    const read = port.current.bind(port);
    return async (signal: AbortSignal) => {
        const policy = await read(signal);
        const {remaining, usdMicros, monthlyTokens, monthlyUsdMicros} = policy;
        const unlimited = t('modelBudgets.infinite');
        const tokens = (n: number) => n.toLocaleString(getLocale());
        const rows = [
            {label: t('modelBudgets.myUsage'), value: usageText(policy)},
            {label: t('modelBudgets.remainingTokens'), value: monthlyTokens == null ? unlimited : remaining == null ? '—' : tokens(remaining) + ' / ' + tokens(monthlyTokens)},
            {label: t('modelBudgets.remainingUsd'), value: monthlyUsdMicros == null ? unlimited : usdMicros?.remaining == null ? '—' : usd(usdMicros.remaining) + ' / ' + usd(monthlyUsdMicros)},
        ];
        for (const row of policy.harnesses ?? []) {
            if (row.monthlyUsdMicros == null) continue;
            rows.push({label: row.harness + ' · ' + t('modelBudgets.remaining'), value: row.remainingUsdMicros == null ? '—' : usd(row.remainingUsdMicros) + ' / ' + usd(row.monthlyUsdMicros)});
        }
        return rows;
    };
}
