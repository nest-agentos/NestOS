import {ENTITY_ICONS, randomUUID, t} from '@nestos/common';
import {ToolPermissionCommand, type ToolPermissionMode, type ToolPermissionRow} from '@nestos/llm-tasks/contracts';
import type {ICommandBus} from '@nestos/llm-session/contracts';

const MODES: readonly ToolPermissionMode[] = ['deny', 'ask', 'read', 'all'];

export function mountSessionToolPermissions(root: HTMLElement, commands: ICommandBus, sessionId: string,
    available: () => boolean, report: (error: unknown) => void) {
    const details = document.createElement('details'), summary = document.createElement('summary');
    const panel = document.createElement('div'), status = document.createElement('p'), list = document.createElement('div');
    const count = document.createElement('span');
    details.className = 'llm-chat__host-menu llm-chat__tool-permissions'; details.dataset.sessionToolPermissions = '';
    summary.className = 'llm-chat__menu-action';
    summary.innerHTML = `${ENTITY_ICONS.tool}<span>${t('toolPermission.session')}</span>`;
    count.className = 'llm-chat__pref-badge llm-chat__tool-perm-count'; count.hidden = true;
    summary.append(count);
    panel.className = 'llm-chat__tool-perm-panel';
    status.className = 'llm-chat__tool-perm-status'; status.setAttribute('role', 'status');
    list.className = 'llm-chat__tool-perm-list';
    panel.append(status, list); details.append(summary, panel); root.append(details);
    let generation = 0;
    const syncCount = (rows: ToolPermissionRow[]) => {
        const total = rows.filter(item => !!item.override).length;
        count.hidden = total === 0;
        if (total > 0) count.textContent = String(total);
    };
    const update = () => {details.hidden = !available(); if (details.hidden) details.open = false;};
    details.ontoggle = async () => {
        const version = ++generation;
        list.replaceChildren(); status.textContent = '';
        if (!details.open || !available()) return;
        status.textContent = t('toolPermission.loading');
        try {
            const rows = await commands.execute<ToolPermissionRow[]>(ToolPermissionCommand.List, {sessionId});
            if (version !== generation || !details.open) return;
            syncCount(rows);
            status.textContent = rows.length ? '' : t('toolPermission.empty');
            list.replaceChildren(...rows.map(row => toolRow(row, commands, sessionId, available, report, () => syncCount(rows))));
        } catch (error) {if (version === generation) {status.textContent = String(error); report(error);}}
    };
    update();
    return {update, destroy: () => {generation++; details.ontoggle = null; details.remove();}};
}

function toolRow(row: ToolPermissionRow, commands: ICommandBus, sessionId: string,
    available: () => boolean, report: (error: unknown) => void, onUpdated: () => void): HTMLElement {
    const label = document.createElement('label'), info = document.createElement('span');
    const name = document.createElement('span'), badge = document.createElement('span'), select = document.createElement('select');
    label.className = 'llm-chat__pref-row llm-chat__tool-perm-row';
    label.classList.toggle('llm-chat__tool-perm-row--override', !!row.override);
    info.className = 'llm-chat__tool-perm-info';
    name.className = 'llm-chat__tool-perm-name'; name.textContent = row.name; name.title = row.name;
    const isRead = row.access === 'read';
    badge.className = `llm-chat__tool-perm-access llm-chat__tool-perm-access--${isRead ? 'read' : 'write'}`;
    badge.textContent = t(isRead ? 'toolPermission.readBadge' : 'toolPermission.writeBadge');
    badge.title = t(isRead ? 'toolPermission.readAccess' : row.accessKnown === false ? 'toolPermission.unclassified' : 'toolPermission.writeAccess');
    info.append(name, badge);
    select.className = 'llm-chat__pref-select llm-chat__tool-perm-select';
    select.setAttribute('aria-label', row.name);
    select.append(new Option(t('toolPermission.inherit', {permission: inheritPermissionLabel(row.permission)}), ''));
    for (const mode of MODES) select.append(new Option(t(`toolPermission.${mode}`), mode));
    select.value = row.override ?? '';
    bindRowChange(label, select, row, commands, sessionId, available, report, onUpdated);
    label.append(info, select);
    return label;
}

function inheritPermissionLabel(permission: ToolPermissionMode | null): string {
    if (!permission) return t('toolPermission.unsetShort');
    if (permission === 'ask') return t('toolPermission.askShort');
    return t(`toolPermission.${permission}`);
}

function bindRowChange(label: HTMLElement, select: HTMLSelectElement, row: ToolPermissionRow, commands: ICommandBus,
    sessionId: string, available: () => boolean, report: (error: unknown) => void, onUpdated: () => void): void {
    let pending: {value: string; operationId: string} | undefined;
    select.onchange = async () => {
        if (!available()) {select.value = row.override ?? ''; return;}
        const value = select.value;
        pending = pending?.value === value ? pending : {value, operationId: randomUUID()};
        select.disabled = true;
        try {
            const saved = await commands.execute<Pick<ToolPermissionRow, 'override' | 'revision'>>(ToolPermissionCommand.Set,
                {sessionId, toolId: row.id, permission: value || null, revision: row.revision, operationId: pending.operationId});
            row.override = saved.override; row.revision = saved.revision; pending = undefined;
            label.classList.toggle('llm-chat__tool-perm-row--override', !!row.override);
            onUpdated();
        } catch (error) {report(error);}
        finally {select.value = row.override ?? ''; select.disabled = false;}
    };
}
