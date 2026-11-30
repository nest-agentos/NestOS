import {createModuleLogger, escapeHTML as e, randomUUID, t} from '@nestos/common';
import type {ModelBudgetOverview, ModelBudgetPolicy, ModelBudgetCommand, ModelBudgetsManagement} from '@nestos/app-contracts/user-permissions';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import './user-permissions.css';

const log = createModuleLogger('model-budgets');

export class ModelBudgetsEditor extends BaseSettingsEditor<ModelBudgetsManagement> {
    private request?: AbortController;
    private data?: ModelBudgetOverview;
    private closed = false;
    private busy = false;

    override async render() {await this.read(undefined);}

    private async read(userId?: string) {
        this.request?.abort();
        const controller = this.request = new AbortController();
        this.data = undefined; this.draw();
        try {
            const data = await this.service.overview(userId, controller.signal);
            if (!controller.signal.aborted) {this.data = data; this.draw();}
        } catch (error) {if (!controller.signal.aborted) this.status(message(error));}
    }

    private draw() {
        this.clearListeners();
        const data = this.data;
        this.container.innerHTML = `<div class="settings-page">
            <h2 class="settings-page__title">${e(t('settings.pages.modelBudgets'))}</h2>
            <p>${e(t('modelBudgets.personal'))}</p>
            ${data ? this.content(data) : ''}
            <button class="settings-btn settings-btn--secondary" data-model-budget-reload type="button">${e(t('modelBudgets.reload'))}</button>
            <p data-model-budget-status role="status" aria-live="polite"></p></div>`;
        this.bind();
    }

    private content(data: ModelBudgetOverview) {
        const policy = data.policy;
        const selector = data.users ? field(t('modelBudgets.account'), `<select data-model-budget-user>
            ${data.users.map(id => `<option value="${e(id)}"${id === policy.userId ? ' selected' : ''}>${e(id)}</option>`).join('')}</select>`)
            : `<p>${e(policy.userId)}</p>`;
        return selector + usage(policy) + (data.users ? permissions(data) + reconciliation(policy) : '');
    }

    private bind() {
        const data = this.data;
        this.addEventListener(this.container.querySelector('[data-model-budget-reload]'), 'click', () => {void this.read(data?.policy.userId);});
        this.addEventListener(this.container.querySelector('[data-model-budget-user]'), 'change',
            event => {void this.read((event.target as HTMLSelectElement).value);});
        const form = this.container.querySelector<HTMLFormElement>('[data-model-budget-policy]');
        this.addEventListener(form, 'change', () => {if (form) updateConnections(form);});
        if (form) updateConnections(form);
        this.addEventListener(form, 'submit', event => {
            event.preventDefault();
            if (data && form) void this.apply(readPolicy(form, data.policy));
        });
        this.addEventListener(this.container, 'submit', event => {
            const form = event.target as HTMLFormElement, requestId = form.dataset.modelBudgetUsage;
            if (!requestId || !data) return;
            event.preventDefault();
            const actualTokens = Number(new FormData(form).get('actualTokens'));
            void this.apply({action: 'reconcile', userId: data.policy.userId, requestId, actualTokens});
        });
    }

    private async apply(command: ModelBudgetCommand) {
        if (!this.data || this.busy) return;
        this.busy = true;
        const controls = [...this.container.querySelectorAll<HTMLInputElement>('input:not(:disabled), select:not(:disabled), button:not(:disabled)')];
        for (const control of controls) control.disabled = true;
        const operationId = randomUUID(), start = performance.now(), operation = 'model.global.' + command.action;
        const event = (result: string) => ({operation, operationId, result, stage: 'request', durationMs: Math.round(performance.now() - start)});
        try {
            this.data.policy = await this.service.change(command);
            if (!this.closed) {this.draw(); this.status(t(command.action === 'save' ? 'modelBudgets.saved' : 'modelBudgets.reconciled'));}
            log.info(operation, event('success'));
        } catch (error) {
            if (!this.closed) this.status(message(error));
            log.warn(operation, {...event('failure'), code: errorCode(error)});
        } finally {
            this.busy = false;
            for (const control of controls) control.disabled = false;
        }
    }

    private status(text: string) {this.container.querySelector('[data-model-budget-status]')!.textContent = text;}
    override async destroy() {this.closed = true; this.request?.abort(); await super.destroy();}
}

function usage(policy: ModelBudgetPolicy) {
    const label = (value: number | null) => value === null ? t('modelBudgets.infinite') : value.toLocaleString();
    const rows = [['period', policy.period], ['monthly', label(policy.monthlyTokens)], ['settled', label(policy.settled)],
        ['reserved', label(policy.reserved)], ['unknown', label(policy.unknown)], ['remaining', label(policy.remaining)]] as const;
    return `<dl class="model-budgets__totals">${rows.map(([key, value]) => `<div><dt>${e(t(`modelBudgets.${key}`))}</dt><dd>${e(value)}</dd></div>`).join('')}</dl>`;
}

function permissions({policy, connections}: ModelBudgetOverview) {
    const all = policy.allowedConnectionIds === null;
    const choices = (connections ?? []).map(({id, name}) => field(name,
        `<input type="checkbox" name="connection" value="${e(id)}"${all || policy.allowedConnectionIds?.includes(id) ? ' checked' : ''}>`)).join('');
    return `<form class="user-permissions__form" data-model-budget-policy>
        ${field(t('modelBudgets.monthly'), `<input type="number" name="monthlyTokens" min="0" step="1" value="${policy.monthlyTokens ?? ''}" placeholder="${e(t('modelBudgets.infinite'))}">`)}
        ${field(t('modelBudgets.all'), `<input type="checkbox" name="all"${all ? ' checked' : ''}>`)}
        <fieldset class="user-permissions__users" data-model-budget-connections><legend>${e(t('modelBudgets.connections'))}</legend>${choices}</fieldset>
        <button type="submit" class="settings-btn">${e(t('modelBudgets.save'))}</button></form>`;
}
function updateConnections(form: HTMLFormElement) {
    const all = form.elements.namedItem('all') as HTMLInputElement;
    form.querySelector<HTMLFieldSetElement>('[data-model-budget-connections]')!.disabled = all.checked;
}
function readPolicy(form: HTMLFormElement, policy: ModelBudgetPolicy): ModelBudgetCommand {
    const fields = new FormData(form), amount = String(fields.get('monthlyTokens') ?? '');
    return {action: 'save', userId: policy.userId, expectedRevision: policy.revision,
        monthlyTokens: amount === '' ? null : Number(amount), allowedConnectionIds: fields.has('all') ? null : fields.getAll('connection').map(String)};
}

function reconciliation(policy: ModelBudgetPolicy) {
    if (!policy.unresolved?.length) return '';
    return `<section><h3>${e(t('modelBudgets.unknown'))}</h3>${policy.unresolved.map(request =>
        `<form class="user-permissions__form" data-model-budget-usage="${e(request.requestId)}">
            <p><strong>${e(request.model)}</strong> ${e(request.period)} · ${request.reserved.toLocaleString()} Token</p>
            ${field(t('modelBudgets.actual'), '<input name="actualTokens" required type="number" min="0" step="1">')}
            <button class="settings-btn" type="submit">${e(t('modelBudgets.reconcile'))}</button>
        </form>`).join('')}</section>`;
}

function field(label: string, control: string) {return `<label class="user-permissions__field"><span>${e(label)}</span>${control}</label>`;}
function errorCode(error: unknown) {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'MODEL_BUDGET_FAILED';
}
function message(error: unknown) {
    if (errorCode(error) === 'ECONFLICT') return t('modelBudgets.conflict');
    return error instanceof Error ? error.message : t('modelBudgets.failed');
}
