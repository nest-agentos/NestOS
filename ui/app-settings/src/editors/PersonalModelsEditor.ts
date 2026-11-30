import {createModuleLogger, escapeHTML as e, randomUUID, t} from '@nestos/common';
import type {PersonalModelsManagement, PersonalModelConnection, PersonalModelOverview} from '@nestos/app-contracts/user-permissions';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import './user-permissions.css';

const log = createModuleLogger('personal-models');

export class PersonalModelsEditor extends BaseSettingsEditor<PersonalModelsManagement> {
    private readonly lifetime = new AbortController();
    private model?: PersonalModelOverview;
    private editing?: PersonalModelConnection;
    private busy = false;

    override async render() {
        this.draw();
        try {
            this.model = await this.service.overview(this.lifetime.signal);
            if (!this.lifetime.signal.aborted) this.draw();
        } catch (error) {if (!this.lifetime.signal.aborted) this.status(message(error));}
    }

    private draw() {
        this.clearListeners();
        const entries = this.model?.connections.map(row => this.row(row)).join('') ?? '';
        this.container.innerHTML = `<div class="settings-page">
            <h2 class="settings-page__title">${e(t('settings.pages.personalModels'))}</h2>
            <p>${e(t('personalModels.selfPaid'))}</p>
            ${entries ? `<ul>${entries}</ul>` : this.model ? `<p>${e(t('personalModels.empty'))}</p>` : ''}
            ${this.model ? this.form(this.model.templates) : ''}
            <p data-personal-status role="status" aria-live="polite"></p></div>`;
        this.bind();
    }

    private row(row: PersonalModelConnection) {
        return `<li><strong>${e(row.name)}</strong> <code>${e(row.model)}</code>
            <span>${e(t(row.ready ? 'personalModels.ready' : 'personalModels.unavailable'))}</span>
            <button class="settings-btn settings-btn--secondary" type="button" data-personal-edit="${e(row.id)}">${e(t('personalModels.edit'))}</button>
            <button class="settings-btn settings-btn--secondary" type="button" data-personal-remove="${e(row.id)}">${e(t('personalModels.remove'))}</button></li>`;
    }

    private form(templates: PersonalModelOverview['templates']) {
        if (!templates.length) return `<p>${e(t('personalModels.noTemplates'))}</p>`;
        const editing = this.editing, template = templates.find(item => item.id === editing?.templateId) ?? templates[0];
        const providers = templates.map(item => option(item.id, item.name, template.id)).join('');
        return `<form class="user-permissions__form" data-personal-form>
            ${field(t('personalModels.name'), `<input name="name" required maxlength="128" value="${e(editing?.name ?? '')}">`)}
            ${field(t('personalModels.provider'), `<select name="templateId">${providers}</select>`)}
            ${field(t('personalModels.model'), `<select name="model">${modelOptions(template.models, editing?.model)}</select>`)}
            ${field(t('personalModels.key'), '<input name="apiKey" type="password" required maxlength="4096" autocomplete="new-password">')}
            <div class="user-permissions__actions">
                <button class="settings-btn" type="submit">${e(t(editing ? 'personalModels.save' : 'personalModels.add'))}</button>
                ${editing ? `<button class="settings-btn settings-btn--secondary" type="button" data-personal-cancel>${e(t('cells.cancel'))}</button>` : ''}
            </div></form>`;
    }

    private bind() {
        const form = this.container.querySelector<HTMLFormElement>('form[data-personal-form]');
        this.addEventListener(form, 'change', event => {
            const select = event.target as HTMLSelectElement;
            if (select.name !== 'templateId') return;
            const template = this.model?.templates.find(item => item.id === select.value);
            if (template) (form!.elements.namedItem('model') as HTMLSelectElement).innerHTML = modelOptions(template.models);
        });
        this.addEventListener(form, 'submit', event => {event.preventDefault(); void this.change('save', () => this.save(form!));});
        this.addEventListener(this.container, 'click', event => {
            const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
            if (!button || this.busy) return;
            if (button.hasAttribute('data-personal-cancel')) {this.editing = undefined; this.draw(); return;}
            const row = this.model?.connections.find(row => row.id === (button.dataset.personalEdit ?? button.dataset.personalRemove));
            if (!row) return;
            if (button.dataset.personalEdit) {this.editing = row; this.draw(); return;}
            if (confirm(t('personalModels.removeConfirm', {name: row.name}))) void this.change('remove', () => this.remove(row.id));
        });
    }

    private async save(form: HTMLFormElement) {
        const data = new FormData(form);
        const value = (name: string) => String(data.get(name) ?? '');
        const row = await this.service.save({id: this.editing?.id, name: value('name'), templateId: value('templateId'), model: value('model'), apiKey: value('apiKey')});
        this.model!.connections = [...this.model!.connections.filter(item => item.id !== row.id), row];
        this.editing = undefined;
        return t('personalModels.saved');
    }
    private async remove(id: string) {
        await this.service.remove(id);
        this.model!.connections = this.model!.connections.filter(row => row.id !== id);
        if (this.editing?.id === id) this.editing = undefined;
        return '';
    }
    private async change(action: string, work: () => Promise<string>) {
        if (this.busy) return;
        this.busy = true;
        const buttons = this.container.querySelectorAll<HTMLButtonElement>('button');
        for (const button of buttons) button.disabled = true;
        const operationId = randomUUID(), started = performance.now(), operation = 'model.personal.' + action;
        const event = (result: string) => ({operation, operationId, result, stage: 'request', durationMs: Math.round(performance.now() - started)});
        try {
            const result = await work();
            log.info(operation, event('success'));
            if (!this.lifetime.signal.aborted) {this.draw(); this.status(result);}
        } catch (error) {
            log.warn(operation, {...event('failure'), code: errorCode(error)});
            if (!this.lifetime.signal.aborted) this.status(message(error));
        } finally {this.busy = false; for (const button of buttons) button.disabled = false;}
    }

    private status(text: string) {this.container.querySelector('[data-personal-status]')!.textContent = text;}
    override async destroy() {this.lifetime.abort(); await super.destroy();}
}

function field(label: string, control: string) {return `<label class="user-permissions__field"><span>${e(label)}</span>${control}</label>`;}
function option(id: string, label: string, selected?: string) {return `<option value="${e(id)}"${id === selected ? ' selected' : ''}>${e(label)}</option>`;}
function modelOptions(models: PersonalModelOverview['templates'][number]['models'], selected?: string) {
    return models.map(item => option(item.id, item.name, selected)).join('');
}
function message(error: unknown) {return error instanceof Error ? error.message : t('personalModels.failed');}
function errorCode(error: unknown) {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'PERSONAL_MODEL_FAILED';
}
