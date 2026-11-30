import {createModuleLogger, escapeHTML as e, randomUUID, t} from '@nestos/common';
import {USER_MODULE_ACTIONS, type UserModuleChange, type UserModuleOverview, type UserModulePolicy, type UserModulesManagement} from '@nestos/app-contracts/user-permissions';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import './user-permissions.css';

const log = createModuleLogger('user-modules');

export class UserModulesEditor extends BaseSettingsEditor<UserModulesManagement> {
    private readRequest?: AbortController;
    private data?: UserModuleOverview;
    private busy = false;
    private closed = false;

    override async render() {await this.read();}
    private async read(id?: string) {
        this.readRequest?.abort();
        const controller = this.readRequest = new AbortController();
        this.data = undefined; this.draw();
        try {
            const value = await this.service.overview(id, controller.signal);
            if (!controller.signal.aborted) {this.data = value; this.draw();}
        } catch (error) {if (!controller.signal.aborted) this.status(message(error));}
    }
    private draw() {
        this.clearListeners();
        const data = this.data;
        this.container.innerHTML = `<div class="settings-page">
            <h2 class="settings-page__title">${e(t('settings.pages.userModules'))}</h2>
            ${data ? markup(data) : ''}
            <button class="settings-btn settings-btn--secondary" data-user-modules-reload type="button">${e(t('userModules.reload'))}</button>
            <p data-user-modules-status role="status" aria-live="polite"></p></div>`;
        const form = this.container.querySelector<HTMLFormElement>('[data-user-modules-form]');
        this.addEventListener(this.container.querySelector('[data-user-modules-user]'), 'change',
            event => {void this.read((event.target as HTMLSelectElement).value);});
        this.addEventListener(this.container.querySelector('[data-user-modules-reload]'), 'click', () => {void this.read(data?.policy.userId);});
        this.addEventListener(form, 'change', () => {if (form) updateToolList(form);});
        this.addEventListener(form, 'submit', event => {
            event.preventDefault(); if (data && form) void this.save(change(form, data.policy));
        });
        if (form) updateToolList(form);
    }

    private async save(input: UserModuleChange) {
        const current = this.data;
        if (!current || this.busy) return;
        if (!input.active && current.policy.active && !confirm(t('userModules.disableConfirm', {name: input.userId}))) return;
        this.busy = true;
        const controls = this.container.querySelectorAll<HTMLInputElement>('input:not(:disabled), button:not(:disabled), select:not(:disabled), textarea:not(:disabled)');
        for (const control of controls) control.disabled = true;
        const operation = 'user.modules.change', operationId = randomUUID(), started = performance.now();
        const event = (result: string) => ({operation, operationId, stage: 'request', result, durationMs: Math.round(performance.now() - started)});
        try {
            current.policy = await this.service.change(input);
            if (!this.closed) {this.draw(); this.status(t('userModules.saved'));}
            log.info(operation, event('success'));
        } catch (error) {
            if (!this.closed) this.status(message(error));
            log.warn(operation, {...event('failure'), code: errorCode(error)});
        } finally {this.busy = false; for (const control of controls) control.disabled = false;}
    }

    private status(text: string) {this.container.querySelector('[data-user-modules-status]')!.textContent = text;}
    override async destroy() {this.closed = true; this.readRequest?.abort(); await super.destroy();}
}

function markup({policy, users}: UserModuleOverview) {
    const editable = !!users;
    const user = users ? field(t('userModules.account'), `<select data-user-modules-user>${users.map(id =>
        `<option value="${e(id)}"${policy.userId === id ? ' selected' : ''}>${e(id)}</option>`).join('')}</select>`)
        : `<p>${e(policy.userId)}</p>`;
    const account = field(t('userModules.active'), checkbox('active', policy.active, !editable || policy.userId === 'admin'));
    const actions = USER_MODULE_ACTIONS.map(action => field(t(`userModules.${action}`), checkbox(action, (editable || policy.active) && policy.actions[action], !editable))).join('');
    const tools = field(t('userModules.allTools'), checkbox('allTools', policy.allowedToolIds === null, !editable))
        + field(t('userModules.toolList'), `<textarea name="toolIds" rows="4" placeholder="${e(t('userModules.toolInput'))}"${editable ? '' : ' readonly'}>${e(policy.allowedToolIds?.join('\n') ?? '')}</textarea>`);
    const fields = account + actions + tools;
    return user + (editable ? `<form class="user-permissions__form" data-user-modules-form>${fields}
        <button type="submit" class="settings-btn">${e(t('userModules.save'))}</button></form>`
        : `<div class="user-permissions__form">${fields}</div>`);
}

function checkbox(name: string, checked: boolean, disabled = false) {
    return `<input type="checkbox" name="${e(name)}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}>`;
}
function field(label: string, control: string) {return `<label class="user-permissions__field"><span>${e(label)}</span>${control}</label>`;}
function updateToolList(form: HTMLFormElement) {
    (form.elements.namedItem('toolIds') as HTMLTextAreaElement).disabled = (form.elements.namedItem('allTools') as HTMLInputElement).checked;
}
function change(form: HTMLFormElement, policy: UserModulePolicy): UserModuleChange {
    const data = new FormData(form);
    return {userId: policy.userId, expectedRevision: policy.revision, active: policy.userId === 'admin' || data.has('active'),
        actions: Object.fromEntries(USER_MODULE_ACTIONS.map(action => [action, data.has(action)])) as UserModulePolicy['actions'],
        allowedToolIds: data.has('allTools') ? null : (String(data.get('toolIds') ?? '').split(/\s+/).filter(Boolean))};
}
function message(error: unknown): string {
    if (errorCode(error) === 'ECONFLICT') return t('userModules.conflict');
    return error instanceof Error ? error.message : t('userModules.failed');
}
function errorCode(error: unknown): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'USER_MODULE_POLICY_FAILED';
}
