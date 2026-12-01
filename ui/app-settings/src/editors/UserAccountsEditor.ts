import {createModuleLogger, escapeHTML as e, randomUUID, t} from '@nestos/common';
import type {AuthActivity, LoginCertificateBundle, UserAccount, UserAccountCommand, UserAccountsManagement, UserAccountsOverview} from '@nestos/app-contracts/user-permissions';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import './user-permissions.css';

const log = createModuleLogger('user-accounts');
type Action = UserAccountCommand['action'];
const confirmations = {
    delete: 'userAccounts.confirm.delete', disable: 'userAccounts.confirm.disable',
    rotate: 'userAccounts.confirm.rotate', 'disable-certificate': 'userAccounts.confirm.disable-certificate',
    revoke: 'userAccounts.confirm.revoke',
} as const;

export class UserAccountsEditor extends BaseSettingsEditor<UserAccountsManagement> {
    private readonly lifetime = new AbortController();
    private data?: UserAccountsOverview;
    private selected = 'admin';
    private bundle?: LoginCertificateBundle;
    private busy = false;
    private activityRead?: AbortController;

    override async render() {await this.reload();}
    private async reload() {
        this.data = undefined; this.bundle = undefined; this.draw();
        try {
            const result = await this.service.overview(this.lifetime.signal);
            if (!this.lifetime.signal.aborted) {this.data = result; this.draw();}
        } catch (error) {if (!this.lifetime.signal.aborted) this.status(describe(error));}
    }
    private draw() {
        this.clearListeners(); this.activityRead?.abort();
        const account = this.data?.accounts.find(value => value.userId === this.selected);
        this.container.innerHTML = `<div class="settings-page">
            <h2 class="settings-page__title">${e(t('settings.pages.userAccounts'))}</h2>
            ${this.data ? accounts(this.data, account, this.bundle) : button('reload')}
            <p data-account-status role="status" aria-live="polite"></p>
            ${this.data ? activityControls() : ''}
        </div>`;
        this.addEventListener(this.container.querySelector('[data-account-select]'), 'change', event => {
            this.selected = (event.target as HTMLSelectElement).value; this.bundle = undefined; this.draw();
        });
        this.addEventListener(this.container.querySelector('[data-new-account]'), 'submit', event => {
            event.preventDefault(); const value = new FormData(event.target as HTMLFormElement).get('userId');
            if (typeof value === 'string') void this.change('add', value.trim());
        });
        this.addEventListener(this.container, 'click', event => this.click(event));
        this.addEventListener(this.container.querySelector('[data-auth-activity]'), 'submit', event => {
            event.preventDefault(); void this.readActivity(new FormData(event.target as HTMLFormElement));
        });
    }
    private click(event: Event) {
        const control = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-account-action]');
        if (!control || this.busy) return;
        const action = control.dataset.accountAction;
        if (action === 'reload') {void this.reload(); return;}
        if (action === 'download') {if (this.bundle) download(this.bundle); return;}
        if (action) void this.change(action as Action, this.selected, control.dataset.fingerprint);
    }

    private async change(action: Action, userId: string, fingerprint?: string) {
        if (this.busy || !this.data) return;
        const prompt = confirmations[action as keyof typeof confirmations];
        if (prompt && !confirm(t(prompt, {userId}))) return;
        this.busy = true;
        const controls = this.container.querySelectorAll<HTMLInputElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)');
        for (const element of controls) element.disabled = true;
        const start = performance.now(), operationId = randomUUID(), operation = 'user.account.' + action;
        const receipt = () => ({operation, operationId, stage: 'request', durationMs: Math.round(performance.now() - start)});
        try {
            const command = {action, userId, expectedRevision: this.data.revision, ...(fingerprint ? {fingerprint} : {})} as UserAccountCommand;
            const result = await this.service.change(command);
            if (!this.lifetime.signal.aborted) {
                this.selected = action === 'delete' ? 'admin' : userId;
                this.data = result.overview; this.bundle = result.bundle;
                this.draw(); this.status(t('userAccounts.saved'));
            }
            log.info(operation, {...receipt(), result: 'success'});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            if (!this.lifetime.signal.aborted) this.status(describe(error));
            log.warn(operation, {...receipt(), result: 'failure', code: typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'USER_ACCOUNT_CHANGE_FAILED'});
        } finally {this.busy = false; for (const element of controls) element.disabled = false;}
    }

    private async readActivity(form: FormData) {
        this.activityRead?.abort();
        const controller = this.activityRead = new AbortController();
        const output = this.container.querySelector<HTMLElement>('[data-auth-results]')!;
        output.textContent = t('userAccounts.loading');
        try {
            const filter = {failuresOnly: form.has('failures'), userId: String(form.get('userId') ?? '').trim() || undefined};
            const data = await this.service.activity(filter, controller.signal);
            if (!controller.signal.aborted) output.innerHTML = activityRows(data);
        } catch (error) {if (!controller.signal.aborted) output.textContent = describe(error);}
    }

    private status(message: string) {this.container.querySelector('[data-account-status]')!.textContent = message;}
    override async destroy() {this.lifetime.abort(); this.activityRead?.abort(); this.bundle = undefined; await super.destroy();}
}

function accounts(data: UserAccountsOverview, account?: UserAccount, bundle?: LoginCertificateBundle) {
    const users = data.accounts.map(row => `<option value="${e(row.userId)}"${row === account ? ' selected' : ''}>${e(row.userId)} · ${e(t(row.active ? 'userAccounts.active' : 'userAccounts.disabled'))}</option>`).join('');
    return `<form class="user-permissions__form" data-new-account>
        <label>${e(t('userAccounts.newId'))} <input name="userId" pattern="[a-z][a-z0-9_\\-]{0,63}" maxlength="64" required></label>
        ${button('add', undefined, false, 'submit')}${button('reload')}
    </form><label>${e(t('userAccounts.account'))} <select data-account-select>${users}</select></label>
    ${account ? certificates(account, data.currentCertificate) : ''}
    ${bundle ? `<div class="user-permissions__form"><p>${e(t('userAccounts.bundleHint'))}</p>
        <label>${e(t('userAccounts.password'))} <input readonly value="${e(bundle.password)}"></label>${button('download')}</div>` : ''}`;
}

function certificates(account: UserAccount, current: string) {
    const rows = account.certificates.map(cert => {
        const isCurrent = cert.fingerprint === current;
        return `<li><code>${e(cert.fingerprint)}</code>
            <div>${e(t(cert.enabled ? 'userAccounts.active' : 'userAccounts.disabled'))}
            ${isCurrent ? e(t('userAccounts.current')) : ''}
            ${cert.expiresAt ? e(t('userAccounts.expires', {date: new Date(cert.expiresAt).toLocaleDateString()})) : ''}</div>
            <div class="user-permissions__actions">${button(cert.enabled ? 'disable-certificate' : 'enable-certificate', cert.fingerprint, isCurrent)}
                ${button('rotate', cert.fingerprint, isCurrent)}${button('revoke', cert.fingerprint, isCurrent)}</div></li>`;
    }).join('');
    const accountActions = account.userId === 'admin' ? '' : button(account.active ? 'disable' : 'enable') + button('delete');
    return `<section class="user-accounts__certificates"><h3>${e(t('userAccounts.certificates'))}</h3>
        <div class="user-permissions__actions">${accountActions}${button('issue')}</div><ul>${rows}</ul></section>`;
}

function activityControls() {
    return `<section><h3>${e(t('userAccounts.activity'))}</h3>
        <form class="user-permissions__form" data-auth-activity>
            <label>${e(t('userAccounts.filterUser'))} <input name="userId" maxlength="64"></label>
            <label><input type="checkbox" name="failures"> ${e(t('userAccounts.failures'))}</label>
            ${button('loadActivity', undefined, false, 'submit')}
        </form><div class="user-accounts__activity" data-auth-results aria-live="polite"></div></section>`;
}

function activityRows(rows: AuthActivity[]) {
    if (!rows.length) return e(t('userAccounts.empty'));
    return '<ol>' + rows.map(row => {
        const summary = [new Date(row.time).toLocaleString(), row.operation ?? row.event, row.stage, row.result, row.code];
        const identifiers = [row.userId, row.policyTargetId, row.remoteAddress, row.certificate, row.connectionId, row.requestId ?? row.operationId];
        return `<li><div>${e(summary.filter(Boolean).join(' · '))}</div><code>${e(identifiers.filter(Boolean).join(' · '))}</code></li>`;
    }).join('') + '</ol>';
}

function button(action: Action | 'reload' | 'download' | 'loadActivity', fingerprint?: string, disabled = false, type = 'button') {
    return `<button type="${type}" class="settings-btn" ${type === 'button' ? `data-account-action="${e(action)}"` : ''}
        ${fingerprint ? `data-fingerprint="${fingerprint}"` : ''}${disabled ? ' disabled' : ''}>${e(t(`userAccounts.action.${action}`))}</button>`;
}

function describe(error: unknown) {return error instanceof Error ? error.message : t('userAccounts.failed');}

function download(bundle: LoginCertificateBundle) {
    const bytes = Uint8Array.from(atob(bundle.base64), char => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], {type: 'application/x-pkcs12'}));
    const link = document.createElement('a'); link.href = url; link.download = bundle.fileName; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
