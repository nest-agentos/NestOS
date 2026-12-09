import {ChatInputTemplates} from '../components/templates/ChatInputTemplates';
import {resolveResize} from '@nestos/image-parser';
import {t} from '@nestos/common';
import {renderParameterFields, readParameterFields, type FormParameter} from '@nestos/llm-ui/forms';
import type {SelectorView, ChatView} from '@nestos/llm-ui';
import type {ChatInputSettings} from '../domain/ports/IChatInputPresenter';
import type {ConnectionOption} from '../domain/types';

const booleans = ['streamMode', 'thinkingEnabled', 'webSearchEnabled'] as const;
const numbers = ['temperature', 'historyLength'] as const;
const strings = ['connectionId', 'modelTier', 'executionMode', 'reasoningEffort', 'systemPromptAppend'] as const;
/** Only known presentation preferences cross into Session execution settings. */
export function chatSettings(selection: Readonly<Record<string, string>> | undefined, base: ChatInputSettings = {}): ChatInputSettings {
    const result = {...base};
    for (const key of booleans) if (selection && Object.hasOwn(selection, key)) result[key] = selection[key] === 'true' ? true : selection[key] === 'false' ? false : undefined;
    for (const key of numbers) if (selection && Object.hasOwn(selection, key)) {
        const value = selection[key]; if (value && !Number.isFinite(Number(value))) throw new Error('Invalid numeric chat preference');
        result[key] = value === '' ? undefined : Number(value);
    }
    for (const key of strings) if (selection && Object.hasOwn(selection, key)) Object.assign(result, {[key]: selection[key] || undefined});
    if (selection?.imageResize) result.imageResize = resolveResize(JSON.parse(selection.imageResize));
    if (base.executionModeLocked) result.executionMode = base.executionMode;
    return result;
}
export function chatSelectors(connections: readonly ConnectionOption[], settings: ChatInputSettings): SelectorView[] {
    const follow = {id: '', label: t('chatSettings.followDefault')};
    const variants = Object.fromEntries(['', ...connections.map(item => item.id)].map(id => {
        const connection = connections.find(item => id ? item.id === id : item.isDefault);
        const choices = (['auto', 'optimal', 'standard', 'fast'] as const).flatMap(tier => {
            const model = connection?.resolvedTiers?.[tier === 'auto' ? 'optimal' : tier as 'optimal' | 'standard' | 'fast'];
            return tier === 'auto' || model ? [{id: tier, label: tier === 'auto' ? model ? `${model} · ${follow.label}` : follow.label : `${model} · ${t(`ocr.tier.${tier}`)}`}] : [];
        });
        return [id, {value: settings.modelTier ?? 'auto', choices}];
    }));
    return [{id: 'connectionId', placement: 'end', combineWith: 'modelTier', label: t('chatInput.model'), value: settings.connectionId ?? '', choices: [follow,
        ...connections.filter(item => item.enabled !== false && item.credentialsReady !== false).map(item => ({id: item.id, label: `${item.name}${item.providerName ? ' · ' + item.providerName : ''}`}))]},
        {id: 'modelTier', label: t('chatSettings.tier'), value: settings.modelTier ?? 'auto', choices: [], variants: {selectorId: 'connectionId', values: variants}}];
}
export function mountChatSettings(root: HTMLElement, view: () => ChatView | undefined, settings: () => ChatInputSettings, error: (error: unknown) => void, supportsTools: () => boolean = () => !settings().flowId) {
    const details = document.createElement('details'), summary = document.createElement('summary'), form = document.createElement('form');
    details.className = 'llm-chat__host-menu'; details.dataset.chatSettings = ''; summary.className = 'llm-chat__menu-action'; summary.innerHTML = ChatInputTemplates.sliderIcon();
    const title = document.createElement('span'); title.textContent = t('chatSettings.title'); summary.append(title);
    const fields = settingsFields();
    const apply = document.createElement('button'), feedback = document.createElement('p'); apply.type = 'submit'; apply.textContent = t('action.save');
    const permission = mountToolPermission(root, view, settings, error, supportsTools);
    details.append(summary, form); root.append(details);
    details.ontoggle = () => {
        if (!details.open) return;
        form.innerHTML = renderParameterFields(fields, {mode: 'defaults', values: settings()});
        form.append(apply, feedback);
    };
    form.onsubmit = event => {
        event.preventDefault(); const current = view(); if (!current) return;
        try {
            const values = readParameterFields(form, fields, {mode: 'defaults'}), draft = current.getDraft();
            const selection = {...draft.selection, ...Object.fromEntries(fields.map(field => [field.name, values[field.name] === undefined ? '' : String(values[field.name])]))};
            current.configureInput({selection}, draft.revision); details.open = false; feedback.textContent = '';
        } catch (failure) {feedback.textContent = String(failure); error(failure);}
    };
    return {update: permission.update, destroy: () => {permission.destroy(); details.remove();}};
}

function settingsFields(): FormParameter[] {
    return [
        {name: 'historyLength', type: 'number', label: t('chatSettings.history'), integer: true, minimum: -1},
        {name: 'temperature', type: 'number', label: t('agent.layout.temperature'), minimum: 0, maximum: 2},
        {name: 'streamMode', type: 'boolean', label: t('flow.settings.streaming')},
        {name: 'thinkingEnabled', type: 'boolean', label: t('thinking.label')},
        {name: 'webSearchEnabled', type: 'boolean', label: t('webSearch.label')},
        {name: 'reasoningEffort', type: 'string', label: t('thinking.effort.label'), options: ['auto', 'low', 'medium', 'high', 'xhigh']},
        {name: 'systemPromptAppend', type: 'string', widget: 'textarea', label: t('chatSettings.instructions')},
    ];
}

function mountToolPermission(root: HTMLElement, view: () => ChatView | undefined,
    settings: () => ChatInputSettings, error: (error: unknown) => void, supportsTools: () => boolean) {
    const row = document.createElement('div'), label = document.createElement('label'), toggle = document.createElement('input');
    label.className = 'llm-chat__menu-action';
    toggle.type = 'checkbox'; toggle.name = 'allowTools'; toggle.setAttribute('role', 'switch');
    label.append(toggle, t('chatSettings.allowTools')); row.append(label); root.append(row);
    function update() {
        row.hidden = !supportsTools();
        const value = settings();
        toggle.checked = value.executionMode === 'agent';
        toggle.disabled = !!value.executionModeLocked;
        toggle.title = toggle.disabled ? t('chatInput.executionMode.locked') : '';
    }
    toggle.onchange = async () => {
        const current = view();
        if (!current || !supportsTools() || settings().executionModeLocked) {update(); return;}
        try {
            const draft = current.getDraft(), executionMode = toggle.checked ? 'agent' : 'chat';
            current.configureInput({selection: {...draft.selection, executionMode}}, draft.revision);
            await current.flushDraft();
        } catch (failure) {update(); error(failure);}
    };
    update();
    return {update, destroy: () => {row.remove();}};
}
