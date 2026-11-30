import {createModuleLogger, escapeHTML, randomUUID, t} from '@nestos/common';
import type {CellsIdentityManagement, CellsIdentityOverview, CellsIdentityNode, CellsIdentityChange} from '@nestos/app-contracts/user-permissions';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import {bindCellsProjectAccess, cellsProjectAccessMarkup} from './cells-project-access';
import './user-permissions.css';

const log = createModuleLogger('user-permissions');
const e = escapeHTML;
type Mode = CellsIdentityNode['mode'];

export class UserPermissionsEditor extends BaseSettingsEditor<CellsIdentityManagement> {
    private load?: AbortController;
    private closed = false;
    private saving = false;
    private selected = '';
    private overview?: CellsIdentityOverview;
    private closeProjectAccess?: () => void;

    override async render() {
        this.load?.abort();
        const fetch = this.load = new AbortController();
        this.draw();
        try {
            const overview = await this.service.overview(fetch.signal);
            if (!fetch.signal.aborted) {this.overview = overview; this.draw();}
        } catch (error) {
            if (!fetch.signal.aborted) this.status(reason(error));
        }
    }

    private draw(mode?: Mode) {
        this.clearListeners();
        this.closeProjectAccess?.(); this.closeProjectAccess = undefined;
        const data = this.overview, admin = data?.users !== undefined;
        const choices = nodeOptions(data);
        if (!choices.some(([id]) => id === this.selected)) this.selected = choices[0]?.[0] ?? '';
        const node = data?.nodes.find(node => node.serverId === this.selected);
        const detail = admin ? this.form(choices, node, mode ?? node?.mode ?? 'individual') : readOnly(data?.nodes ?? []);
        const projectAccess = data?.users?.length && this.selected && this.service.listProjects && this.service.changeProject
            ? cellsProjectAccessMarkup(data.users) : '';
        this.container.innerHTML = `<div class="settings-page">
            <h2 class="settings-page__title">${e(t('settings.pages.userPermissions'))}</h2>
            ${data ? `<p><strong>${e(data.account.id)}</strong> <code>${e(data.account.home)}</code></p>` : ''}
            <h3>${e(t('userPermissions.cells'))}</h3>${data ? detail : ''}
            <button type="button" class="settings-btn settings-btn--secondary" data-permissions-reload>${e(t('userPermissions.refresh'))}</button>
            <p data-permissions-status role="status" aria-live="polite"></p>${projectAccess}</div>`;
        this.bind();
        const access = this.container.querySelector<HTMLFormElement>('[data-cells-project-access]');
        if (access) this.closeProjectAccess = bindCellsProjectAccess(access, this.service, this.selected);
    }

    private form(choices: Array<[string, string]>, node: CellsIdentityNode | undefined, mode: Mode) {
        if (!choices.length) return `<p>${e(t('userPermissions.noNode'))}</p>`;
        const connections = this.overview?.connections?.filter(item => item.serverId === this.selected) ?? [];
        const shared = mode === 'shared' ? accountSelect('shared', connections, node?.users[0]?.connectionId) : '';
        const users = (this.overview?.users ?? []).map(userId => {
            const assigned = node?.users.find(user => user.userId === userId);
            const control = mode === 'shared' ? `<input type="checkbox" name="member" value="${e(userId)}" ${assigned ? 'checked' : ''}>`
                : accountSelect('account-' + userId, connections, assigned?.connectionId);
            return `<label class="user-permissions__field"><span>${e(userId)}</span>${control}</label>`;
        }).join('');
        return `<form class="user-permissions__form" data-permissions-form>
            <label class="user-permissions__field"><span>${e(t('userPermissions.node'))}</span>
                <select name="node">${choices.map(([id, label]) => option(id, label, this.selected)).join('')}</select></label>
            <label class="user-permissions__field"><span>${e(t('userPermissions.mode'))}</span>
                <select name="mode">${option('individual', t('userPermissions.individual'), mode)}${option('shared', t('userPermissions.shared'), mode)}</select></label>
            ${shared ? `<label class="user-permissions__field"><span>${e(t('userPermissions.connection'))}</span>${shared}</label>` : ''}
            <div class="user-permissions__users">${users}</div>
            <button type="submit" class="settings-btn">${e(t('userPermissions.save'))}</button>
        </form>`;
    }

    private bind() {
        const reload = this.container.querySelector('[data-permissions-reload]')!;
        this.addEventListener(reload, 'click', () => {void this.render();});
        const form = this.container.querySelector<HTMLFormElement>('[data-permissions-form]');
        if (!form) return;
        this.addEventListener(form, 'change', event => {
            const field = event.target as HTMLSelectElement;
            if (field.name === 'node') {this.selected = field.value; this.draw();}
            if (field.name === 'mode') this.draw(field.value as Mode);
        });
        this.addEventListener(form, 'submit', event => {event.preventDefault(); void this.save(form);});
    }

    private async save(form: HTMLFormElement) {
        const button = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        if (this.saving || button.disabled) return;
        const operationId = randomUUID(), start = performance.now(), operation = 'cells.identity.replace';
        const event = (result: string, code?: string) => ({operation, operationId, stage: 'verify-and-commit', result, code, durationMs: Math.round(performance.now() - start)});
        const node = this.overview?.nodes.find(node => node.serverId === this.selected);
        try {
            const change = formChange(new FormData(form), this.selected, node?.revision ?? 0, this.overview?.users ?? []);
            this.saving = true; this.disable(true);
            const saved = await this.service.replace(change);
            log.info(operation, event('success'));
            if (!this.closed && this.overview) {
                this.overview.nodes = [...this.overview.nodes.filter(item => item.serverId !== saved.serverId), saved];
                if (form.isConnected) {this.draw(); this.status(t('userPermissions.saved'));}
            }
        } catch (error) {
            log.warn(operation, event('failure', errorCode(error)));
            if (form.isConnected) this.status(reason(error));
        } finally {this.saving = false; if (!this.closed) this.disable(false);}
    }

    private disable(disabled: boolean) {
        for (const control of this.container.querySelectorAll<HTMLInputElement>('input, select, button')) control.disabled = disabled;
    }

    private status(text: string) {this.container.querySelector('[data-permissions-status]')!.textContent = text;}

    override async destroy() {this.closed = true; this.load?.abort(); this.closeProjectAccess?.(); await super.destroy();}
}

function nodeOptions(data: CellsIdentityOverview | undefined): Array<[string, string]> {
    const names = new Map(data?.nodes.map(node => [node.serverId, node.serverId]));
    for (const item of data?.connections ?? []) if (names.get(item.serverId) === item.serverId || !names.has(item.serverId))
        names.set(item.serverId, `${item.name} (${item.serverId})`);
    return [...names];
}

function formChange(form: FormData, serverId: string, expectedRevision: number, users: readonly string[]): CellsIdentityChange {
    const mode = form.get('mode') === 'shared' ? 'shared' : 'individual';
    const shared = String(form.get('shared') ?? ''), members = new Set(form.getAll('member'));
    if (mode === 'shared' && members.size && !shared)
        throw Object.assign(new Error(t('userPermissions.missingShared')), {code: 'EINVAL'});
    return {serverId, expectedRevision, mode, users: users.flatMap(userId => {
        const connectionId = mode === 'shared' ? (members.has(userId) ? shared : '') : String(form.get('account-' + userId) ?? '');
        return connectionId ? [{userId, connectionId}] : [];
    })};
}

function accountSelect(name: string, connections: NonNullable<CellsIdentityOverview['connections']>, selected?: string) {
    return `<select name="${e(name)}">${option('', t('userPermissions.noConnection'), selected)}${connections.map(item =>
        option(item.id, `${item.name} (${item.principalId})`, selected)).join('')}</select>`;
}
function option(value: string, label: string, selected?: string) {
    return `<option value="${e(value)}"${value === selected ? ' selected' : ''}>${e(label)}</option>`;
}
function readOnly(nodes: CellsIdentityNode[]) {
    const rows = nodes.map(node => `<li><strong>${e(node.serverId)}</strong> ${e(t(`userPermissions.${node.mode}`))}
        ${node.users.map(user => `${e(user.userId)} → ${e(user.principalId)}`).join(', ')}</li>`).join('');
    return `<p>${e(t('userPermissions.mountAdmin'))}</p>${rows ? `<ul>${rows}</ul>` : `<p>${e(t('userPermissions.noMapping'))}</p>`}`;
}
function errorCode(error: unknown) {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'USER_PERMISSIONS_FAILED';
}
function reason(error: unknown) {
    if (errorCode(error) === 'ECONFLICT') return t('userPermissions.conflict');
    return error instanceof Error ? error.message : t('userPermissions.failed');
}
