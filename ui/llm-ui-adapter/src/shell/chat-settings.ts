import {CHAT_ICONS, ENTITY_ICONS, t} from '@nestos/common';
import {resolveResize} from '@nestos/image-parser';
import type {ChatView, SelectorView} from '@nestos/llm-ui';
import {ChatInputTemplates} from '../components/templates/ChatInputTemplates';
import type {ChatInputSettings} from '../domain/ports/IChatInputPresenter';
import type {ConnectionOption} from '../domain/types';

const booleans = ['streamMode', 'thinkingEnabled', 'webSearchEnabled'] as const;
const numbers = ['temperature', 'historyLength'] as const;
const strings = ['connectionId', 'modelTier', 'executionMode', 'reasoningEffort', 'systemPromptAppend'] as const;
const HISTORY_PRESETS = [
    {value: '0', label: () => t('chatSettings.fresh')},
    {value: '5', label: () => '5'},
    {value: '20', label: () => '20'},
    {value: '-1', label: () => t('chatSettings.all')},
] as const;

export type ThinkingPreset = '' | 'off' | 'auto' | 'low' | 'medium' | 'high' | 'xhigh';

/** Collapse thinking toggle and reasoning effort into a single user-facing choice. */
export function readThinkingPreset(settings: Pick<ChatInputSettings, 'thinkingEnabled' | 'reasoningEffort'>): ThinkingPreset {
    if (settings.thinkingEnabled === false) return 'off';
    const effort = settings.reasoningEffort;
    if (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh') return effort;
    if (settings.thinkingEnabled === true || effort === 'auto') return 'auto';
    return '';
}

/** Expand a unified thinking choice back to persisted thinkingEnabled/reasoningEffort fields. */
export function thinkingSelection(preset: string): {thinkingEnabled: string; reasoningEffort: string} {
    if (preset === 'off') return {thinkingEnabled: 'false', reasoningEffort: ''};
    if (preset === 'auto' || preset === 'low' || preset === 'medium' || preset === 'high' || preset === 'xhigh')
        return {thinkingEnabled: 'true', reasoningEffort: preset};
    return {thinkingEnabled: '', reasoningEffort: ''};
}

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

/** Mount high-frequency preferences directly in the composer menu and low-frequency ones in a live-saving disclosure. */
export function mountChatSettings(root: HTMLElement, view: () => ChatView | undefined, settings: () => ChatInputSettings, error: (error: unknown) => void, supportsTools: () => boolean = () => !settings().flowId) {
    const commit = async (patch: Record<string, string>) => {
        const current = view(); if (!current) return false;
        const draft = current.getDraft();
        current.configureInput({selection: {...draft.selection, ...patch}}, draft.revision);
        await current.flushDraft();
        return true;
    };
    const quick = document.createElement('div');
    quick.className = 'llm-chat__quick-prefs';
    const tools = mountToolSwitch(quick, settings, supportsTools, commit, error);
    const search = mountWebSearchSwitch(quick, settings, commit, error);
    const history = mountHistoryControl(quick, settings, commit, error);
    const thinking = mountThinkingControl(quick, settings, commit, error);
    const lowFreq = mountLowFrequencySettings(settings, commit, error);
    root.append(quick, lowFreq.element);
    const update = () => {tools.update(); search.update(); history.update(); thinking.update(); lowFreq.update();};
    update();
    return {update, actions: lowFreq.actions, destroy: () => {quick.remove(); lowFreq.element.remove();}};
}

function mountToolSwitch(root: HTMLElement, settings: () => ChatInputSettings, supportsTools: () => boolean,
    commit: (patch: Record<string, string>) => Promise<boolean>, error: (failure: unknown) => void) {
    const {row, toggle} = createSwitchRow('allowTools', t('chatSettings.allowTools'));
    root.append(row);
    const update = () => {
        row.hidden = !supportsTools();
        const value = settings();
        toggle.checked = value.executionMode === 'agent';
        toggle.disabled = !!value.executionModeLocked;
        toggle.title = toggle.disabled ? t('chatInput.executionMode.locked') : '';
    };
    toggle.onchange = async () => {
        if (!supportsTools() || settings().executionModeLocked) {update(); return;}
        try {await commit({executionMode: toggle.checked ? 'agent' : 'chat'});}
        catch (failure) {update(); error(failure);}
    };
    return {update};
}

function mountWebSearchSwitch(root: HTMLElement, settings: () => ChatInputSettings,
    commit: (patch: Record<string, string>) => Promise<boolean>, error: (failure: unknown) => void) {
    const {row, toggle} = createSwitchRow('webSearchEnabled', t('webSearch.label'), CHAT_ICONS.search);
    toggle.dataset.inputAction = 'websearch';
    root.append(row);
    const update = () => {toggle.checked = settings().webSearchEnabled ?? true;};
    toggle.onchange = async () => {
        try {await commit({webSearchEnabled: String(toggle.checked)});}
        catch (failure) {update(); error(failure);}
    };
    return {update};
}

function mountHistoryControl(root: HTMLElement, settings: () => ChatInputSettings,
    commit: (patch: Record<string, string>) => Promise<boolean>, error: (failure: unknown) => void) {
    const row = document.createElement('div'), label = document.createElement('span'), group = document.createElement('div');
    const custom = document.createElement('span');
    row.className = 'llm-chat__pref-row'; label.className = 'llm-chat__pref-label'; label.textContent = t('chatSettings.history');
    group.className = 'llm-chat__segmented'; group.setAttribute('role', 'group'); group.setAttribute('aria-label', t('chatSettings.history'));
    custom.className = 'llm-chat__pref-badge'; custom.hidden = true;
    const buttons = HISTORY_PRESETS.map(preset => {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'llm-chat__seg-btn'; btn.dataset.history = preset.value; btn.textContent = preset.label();
        btn.onclick = async () => {
            try {await commit({historyLength: preset.value}); update();}
            catch (failure) {update(); error(failure);}
        };
        group.append(btn);
        return btn;
    });
    group.append(custom); row.append(label, group); root.append(row);
    const update = () => {
        const current = String(settings().historyLength ?? -1);
        let matched = false;
        for (const btn of buttons) {
            const active = btn.dataset.history === current;
            if (active) matched = true;
            btn.setAttribute('aria-pressed', String(active));
        }
        custom.hidden = matched;
        if (!matched) custom.textContent = current;
    };
    return {update};
}

function mountThinkingControl(root: HTMLElement, settings: () => ChatInputSettings,
    commit: (patch: Record<string, string>) => Promise<boolean>, error: (failure: unknown) => void) {
    const row = document.createElement('label'), label = document.createElement('span'), select = document.createElement('select');
    row.className = 'llm-chat__pref-row'; label.className = 'llm-chat__pref-label';
    label.innerHTML = `${ENTITY_ICONS.llm}<span>${t('thinking.label')}</span>`;
    select.className = 'llm-chat__pref-select'; select.name = 'thinking'; select.setAttribute('aria-label', t('thinking.label'));
    const options: Array<[ThinkingPreset, string]> = [
        ['', t('chatSettings.followDefault')],
        ['off', t('thinking.effort.off')],
        ['auto', t('thinking.effort.auto')],
        ['low', t('thinking.effort.low')],
        ['medium', t('thinking.effort.medium')],
        ['high', t('thinking.effort.high')],
        ['xhigh', t('thinking.effort.xhigh')],
    ];
    for (const [value, text] of options) select.append(new Option(text, value));
    row.append(label, select); root.append(row);
    const update = () => {select.value = readThinkingPreset(settings());};
    select.onchange = async () => {
        try {await commit(thinkingSelection(select.value));}
        catch (failure) {update(); error(failure);}
    };
    return {update};
}

function mountLowFrequencySettings(settings: () => ChatInputSettings,
    commit: (patch: Record<string, string>) => Promise<boolean>, error: (failure: unknown) => void) {
    const details = document.createElement('details'), summary = document.createElement('summary'), body = document.createElement('div');
    const feedback = document.createElement('p'), actions = document.createElement('div');
    details.className = 'llm-chat__host-menu llm-chat__settings-disclosure'; details.dataset.chatSettings = '';
    summary.className = 'llm-chat__menu-action'; summary.innerHTML = ChatInputTemplates.sliderIcon();
    const title = document.createElement('span'); title.textContent = t('chatSettings.title'); summary.append(title);
    body.className = 'llm-chat__settings-form'; feedback.className = 'llm-chat__settings-feedback'; feedback.setAttribute('role', 'alert');
    actions.className = 'llm-chat__settings-actions'; actions.dataset.chatSettingsActions = '';
    const temp = createTemperatureField(settings, commit, feedback, error);
    const block = createBlockSwitch(settings, commit, error);
    const prompt = createInstructionsField(settings, commit, error);
    body.append(temp.row, block.row, prompt.row, feedback, actions);
    details.append(summary, body);
    const update = () => {temp.update(); block.update(); prompt.update();};
    details.ontoggle = () => {if (details.open) update();};
    return {element: details, actions, update};
}

function createTemperatureField(settings: () => ChatInputSettings, commit: (patch: Record<string, string>) => Promise<boolean>,
    feedback: HTMLElement, error: (failure: unknown) => void) {
    const row = document.createElement('label'), label = document.createElement('span'), input = document.createElement('input');
    row.className = 'llm-chat__pref-row'; label.className = 'llm-chat__pref-label'; label.textContent = t('agent.layout.temperature');
    input.className = 'llm-chat__pref-input'; input.type = 'number'; input.name = 'temperature';
    input.min = '0'; input.max = '2'; input.step = '0.1'; input.placeholder = t('chatSettings.followDefault');
    row.append(label, input);
    const update = () => {if (document.activeElement !== input) input.value = settings().temperature === undefined ? '' : String(settings().temperature);};
    input.onchange = async () => {
        const raw = input.value.trim();
        if (raw && (!Number.isFinite(Number(raw)) || Number(raw) < 0 || Number(raw) > 2)) {
            feedback.textContent = `${t('agent.layout.temperature')}: 0 – 2`;
            return;
        }
        feedback.textContent = '';
        try {await commit({temperature: raw});}
        catch (failure) {feedback.textContent = String(failure); update(); error(failure);}
    };
    return {row, update};
}

function createBlockSwitch(settings: () => ChatInputSettings,
    commit: (patch: Record<string, string>) => Promise<boolean>, error: (failure: unknown) => void) {
    const {row, toggle} = createSwitchRow('blockMode', t('chatSettings.block'));
    const update = () => {toggle.checked = settings().streamMode === false;};
    toggle.onchange = async () => {
        try {await commit({streamMode: toggle.checked ? 'false' : 'true'});}
        catch (failure) {update(); error(failure);}
    };
    return {row, update};
}

function createInstructionsField(settings: () => ChatInputSettings,
    commit: (patch: Record<string, string>) => Promise<boolean>, error: (failure: unknown) => void) {
    const row = document.createElement('label'), label = document.createElement('span'), area = document.createElement('textarea');
    row.className = 'llm-chat__pref-col'; label.className = 'llm-chat__pref-label'; label.textContent = t('chatSettings.instructions');
    area.className = 'llm-chat__pref-textarea'; area.name = 'systemPromptAppend'; area.rows = 2; area.placeholder = t('chatSettings.instructionsHint');
    row.append(label, area);
    const update = () => {if (document.activeElement !== area) area.value = settings().systemPromptAppend ?? '';};
    area.onchange = async () => {
        try {await commit({systemPromptAppend: area.value.trim()});}
        catch (failure) {update(); error(failure);}
    };
    return {row, update};
}

function createSwitchRow(name: string, text: string, icon?: string) {
    const row = document.createElement('label'), label = document.createElement('span'), toggle = document.createElement('input');
    row.className = 'llm-chat__pref-row llm-chat__pref-row--switch';
    label.className = 'llm-chat__pref-label';
    if (icon) label.innerHTML = `${icon}<span>${text}</span>`; else label.textContent = text;
    toggle.type = 'checkbox'; toggle.name = name; toggle.className = 'llm-chat__switch'; toggle.setAttribute('role', 'switch');
    row.append(label, toggle);
    return {row, toggle};
}
