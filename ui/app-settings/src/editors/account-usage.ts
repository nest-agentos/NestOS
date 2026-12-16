import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {ModelBudgetsManagement, PlatformUsagePage} from '@nestos/app-contracts/user-permissions';
import {renderObservedUsage} from '@nestos/usermanagement-ui';

const log = createModuleLogger('account-usage');
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function button(text: string, click: () => void) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'settings-btn settings-btn--secondary';
    node.textContent = text;
    node.onclick = click;
    return node;
}

function usageTable(page: PlatformUsagePage) {
    const wrapper = document.createElement('div'), table = document.createElement('table');
    wrapper.className = 'cost-table-wrapper';
    table.className = 'cost-table';
    const header = table.createTHead().insertRow(), body = table.createTBody();
    for (const label of ['UTC', 'Session', 'Provider / Model', 'Tokens', t('settings.cost.requests'), 'USD']) {
        const th = document.createElement('th');
        th.textContent = label;
        header.append(th);
    }
    for (const item of page.rows) {
        const row = body.insertRow();
        const amount = (item.usdMicros / 1e6).toFixed(6);
        const cost = item.unpriced === item.requests ? t('settings.cost.unpriced') :
            item.unpriced ? t('modelBudgets.partialUsd', {amount, count:item.unpriced}) : amount;
        for (const value of [item.day, item.sessionId, item.providerId + ' / ' + item.modelId,
            item.tokens.toLocaleString(), String(item.requests), cost]) row.insertCell().textContent = value;
    }
    wrapper.append(table);
    return wrapper;
}

async function renderRead<T>(root: HTMLElement, signal: AbortSignal, stage: string, read: () => Promise<T>, draw: (data:T) => void) {
    const operationId = randomUUID(), start = Date.now();
    root.textContent = t('settings.cost.loading');
    try {
        const data = await read();
        if (signal.aborted) return;
        draw(data);
        log.info('model.usage.read', {operationId, stage, result:'success', durationMs:Date.now()-start});
    } catch (error) {
        if (signal.aborted) return;
        const raw = (error as {code?: unknown})?.code;
        const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(raw) ? raw : 'USAGE_UNAVAILABLE';
        root.textContent = t('settings.cost.loadFailed') + ' · ' + code;
        log.warn('model.usage.read', {operationId, stage, result:'failure', code, durationMs:Date.now()-start});
    }
}

export function mountAccountUsage(root: HTMLElement, service: ModelBudgetsManagement) {
    const summary = document.createElement('div'), parts = document.createElement('details');
    const title = document.createElement('summary'), select = document.createElement('select');
    const body = document.createElement('div'), hint = document.createElement('p');
    const scope = new AbortController();
    const pages = bindPages(parts, select, body, service);
    parts.className = 'cost-platform';
    title.textContent = t('settings.cost.platformDetails');
    hint.className = 'cost-fold__hint';
    hint.textContent = t('settings.cost.platformHint');
    select.className = 'cost-filters__provider';
    select.setAttribute('aria-label', t('modelBudgets.account'));
    parts.append(title, hint, select, body);
    root.replaceChildren(summary);
    void renderRead(summary, scope.signal, 'monthly', () => service.summary?.(scope.signal) ?? service.overview(undefined, scope.signal), data => {
        summary.innerHTML = renderObservedUsage({t:(key, params) => t(key as Parameters<typeof t>[0], params)}, data);
        if (!service.usagePage) return;
        for (const id of data.users ?? [data.policy.userId]) select.add(new Option(id, id, false, id === data.policy.userId));
        root.append(parts);
    });
    return {
        load: pages.load,
        dispose() {scope.abort(); pages.dispose(); root.replaceChildren();},
    };
}

function bindPages(parts: HTMLDetailsElement, select: HTMLSelectElement, body: HTMLElement, service: ModelBudgetsManagement) {
    let pending: AbortController | undefined, from = '', to = '';
    function show(offset = 0) {
        pending?.abort();
        if (!parts.open || !select.value || !service.usagePage) return;
        pending = new AbortController();
        const id = select.value;
        void renderRead(body, pending.signal, 'sessions', () => service.usagePage!(id, from, to, offset, pending!.signal), page => {
            if (page.userId !== id || !Array.isArray(page.rows)) throw new Error('Invalid usage response');
            body.replaceChildren(page.rows.length ? usageTable(page) : t('settings.cost.emptyDetails'));
            if (offset) body.append(button(t('settings.cost.previous'), () => show(offset - 100)));
            if (page.more) body.append(button(t('settings.cost.next'), () => show(offset + 100)));
        });
    }
    parts.ontoggle = select.onchange = () => show();
    return {
        load(start:number, until:number) {from = day(start); to = day(until - 1); show();},
        dispose() {parts.ontoggle = select.onchange = null; pending?.abort();},
    };
}
