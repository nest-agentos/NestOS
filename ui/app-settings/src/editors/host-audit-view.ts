import {t} from '@nestos/common';
import type {HostAuditRecord, HostExtensionAdmin} from '@nestos/app-contracts';

export function showHostAudit(container: HTMLElement, read: NonNullable<HostExtensionAdmin['audit']>, signal: AbortSignal) {
    const form = node('form'), ip = node('input'), source = node('select');
    const submit = node('button', t('hostAudit.filter')), status = node('p'), output = node('section');
    ip.name = 'ip'; ip.setAttribute('aria-label', 'IP'); ip.placeholder = 'IP';
    source.setAttribute('aria-label', t('hostAudit.source'));
    for (const key of ['all','authentication','cells','extensions'] as const)
        source.add(new Option(t(`hostAudit.${key}`), key === 'all' ? '' : key));
    status.setAttribute('role','status');
    form.append(ip, source, submit);
    form.className = 'host-audit__filters';
    container.replaceChildren(form, status, output);
    let revision = 0;
    async function refresh() {
        const current = ++revision;
        try {
            const rows = await read({...(ip.value.trim() ? {ip:ip.value.trim()} : {}), ...(source.value ? {source:source.value} : {})}, signal);
            if (current !== revision || signal.aborted) return;
            status.textContent = rows.length ? '' : t('hostAudit.empty');
            output.replaceChildren(...groupRows(rows));
        } catch (error) {
            if (current === revision && !signal.aborted) status.textContent = error instanceof Error ? error.message : 'AUDIT_READ_FAILED';
        }
    }
    form.onsubmit = event => {event.preventDefault(); void refresh();};
    void refresh();
}

function groupRows(rows: HostAuditRecord[]) {
    const groups = new Map<string, HostAuditRecord[]>();
    for (const row of rows) {
        const ip = row.ip || t('hostAudit.noIp');
        if (!groups.has(ip)) groups.set(ip, []);
        groups.get(ip)!.push(row);
    }
    return Array.from(groups, ([ip, records]) => {
        const group = node('section');
        group.append(node('h3', ip), table(records));
        return group;
    });
}

function table(rows: HostAuditRecord[]) {
    const scroll = node('div'), table = node('table');
    scroll.className = 'host-audit__table';
    scroll.append(table);
    const header = table.createTHead().insertRow();
    for (const key of ['time','account','operation','target','result','operationId'] as const) header.append(node('th', t(`hostAudit.${key}`)));
    const body = table.createTBody();
    for (const row of rows) {
        const tr = body.insertRow();
        const result = [row.stage, row.result, row.code, row.durationMs === undefined ? undefined : row.durationMs + ' ms'].filter(Boolean).join(' · ');
        for (const value of [row.time, row.account, row.operation ?? row.event, row.target, result, row.operationId]) tr.insertCell().textContent = value || '—';
    }
    return scroll;
}

function node<K extends keyof HTMLElementTagNameMap>(kind: K, text?: string) {
    const item = document.createElement(kind);
    if (text) item.textContent = text;
    return item;
}
