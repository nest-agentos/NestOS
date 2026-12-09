import {randomUUID, t} from '@nestos/common';
import type {ToolboxResources} from '@nestos/app-contracts/services';
import type {ToolPermissionDefault, ToolPermissionMode} from '@nestos/llm-tasks/contracts';

const MODES = [
    ['', 'toolPermission.unset'],
    ['deny', 'toolPermission.deny'],
    ['ask', 'toolPermission.ask'],
    ['read', 'toolPermission.read'],
    ['all', 'toolPermission.all'],
] as const;

export async function toolPermissionConfiguration(resources: ToolboxResources, id: string): Promise<HTMLElement> {
    let value = await resources.getToolPermission(id);
    const section = document.createElement('section');
    section.className = 'toolbox-configuration toolbox-permission';
    section.append(headerElement(value));
    if (value.exempt) {
        const hint = document.createElement('p');
        hint.className = 'toolbox-permission__hint';
        hint.textContent = t('toolPermission.exemptHint');
        section.append(hint);
        return section;
    }
    const {label, select} = permissionField(value.permission);
    const hint = document.createElement('p');
    hint.className = 'toolbox-permission__hint';
    hint.textContent = t('toolPermission.defaultsHint');
    const {actions, save, status} = actionRow();
    const syncDirty = () => { save.disabled = (select.value || null) === value.permission; };
    select.onchange = () => { status.textContent = ''; syncDirty(); };
    syncDirty();
    bindSave(save, select, status, () => value, async (next, opId) => {
        value = await resources.saveToolPermission(id, next, opId);
        select.value = value.permission ?? '';
        syncDirty();
    });
    section.append(label, hint, actions);
    return section;
}

function headerElement(value: ToolPermissionDefault): HTMLElement {
    const header = document.createElement('div'), title = document.createElement('h2'), badge = document.createElement('span');
    header.className = 'toolbox-permission__header';
    title.textContent = t('toolPermission.defaults');
    badge.className = 'toolbox-permission__badge ' + accessBadgeClass(value);
    badge.textContent = accessBadgeText(value);
    header.append(title, badge);
    return header;
}

function accessBadgeClass(value: ToolPermissionDefault): string {
    if (value.exempt) return 'toolbox-permission__badge--exempt';
    return value.access === 'read' ? 'toolbox-permission__badge--read' : 'toolbox-permission__badge--write';
}

function accessBadgeText(value: ToolPermissionDefault): string {
    if (value.exempt) return t('toolPermission.exemptTitle');
    if (value.access === 'read') return t('toolPermission.readAccess');
    return value.accessKnown === false ? t('toolPermission.unclassified') : t('toolPermission.writeAccess');
}

function permissionField(current: ToolPermissionMode | null) {
    const label = document.createElement('label'), text = document.createElement('span'), select = document.createElement('select');
    label.className = 'toolbox-permission__field';
    text.textContent = t('toolPermission.default');
    select.name = 'defaultPermission';
    for (const [val, key] of MODES) select.append(new Option(t(key), val));
    select.value = current ?? '';
    label.append(text, select);
    return {label, select};
}

function actionRow() {
    const actions = document.createElement('div'), save = document.createElement('button'), status = document.createElement('span');
    actions.className = 'toolbox-permission__actions';
    save.type = 'button'; save.textContent = t('action.save');
    status.className = 'toolbox-permission__status'; status.setAttribute('role', 'status');
    actions.append(save, status);
    return {actions, save, status};
}

function bindSave(
    save: HTMLButtonElement, select: HTMLSelectElement, status: HTMLElement,
    current: () => ToolPermissionDefault,
    commit: (next: ToolPermissionDefault, operationId: string) => Promise<void>,
): void {
    let pending: {key: string; operationId: string} | undefined;
    save.onclick = async () => {
        save.disabled = select.disabled = true;
        const mode = (select.value || null) as ToolPermissionMode | null;
        const revision = current().defaultRevision;
        const key = JSON.stringify([mode, revision]);
        pending = pending?.key === key ? pending : {key, operationId: randomUUID()};
        try {
            await commit({permission: mode, defaultRevision: revision}, pending.operationId);
            pending = undefined;
            status.classList.remove('toolbox-permission__status--error');
            status.textContent = t('toolbox.configurationSaved');
        } catch (error) {
            status.classList.add('toolbox-permission__status--error');
            status.textContent = String(error);
            save.disabled = false;
        } finally {
            select.disabled = false;
        }
    };
}
