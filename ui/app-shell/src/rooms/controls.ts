import {t, type LocaleKey} from '@nestos/common';

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
}
export function button(label: string, action: () => void): HTMLButtonElement {
    const node = element('button', label);
    node.type = 'button';
    node.onclick = action;
    return node;
}
export function field(label: string, control: HTMLElement): HTMLLabelElement {
    const node = element('label');
    node.append(element('span', label), control);
    return node;
}
export function option(value: string, label: string): HTMLOptionElement {
    const node = element('option', label);
    node.value = value;
    return node;
}
export function input(value = '', type = 'text'): HTMLInputElement {
    const node = element('input');
    node.type = type;
    node.value = value;
    return node;
}
export function textarea(value = ''): HTMLTextAreaElement {
    const node = element('textarea');
    node.value = value;
    node.rows = 3;
    return node;
}
const knownErrors = ['SETTINGS_INVALID', 'MEMBER_INVALID', 'CONFLICT', 'BUSY', 'BUDGET_BELOW_USAGE', 'MENTION_UNKNOWN', 'MENTION_LIMIT', 'TARGET_UNAVAILABLE', 'REFERENCE_INVALID', 'REFERENCE_UNAVAILABLE', 'REFERENCE_CHANGED',
    'MESSAGE_INVALID', 'ARTIFACT_INVALID', 'ARTIFACT_LIMIT', 'COUNT_LIMIT', 'NOT_FOUND', 'UNVERIFIED'];
export function errorText(error: unknown): string {
    const value = error as {code?: string; message?: string};
    const code = value?.code && /^[A-Z][A-Z_0-9]{0,79}$/.test(value.code) ? value.code : 'ROOM_FAILED';
    return knownErrors.some(item => code === 'ROOM_' + item)
        ? t(`room.error.${code}` as LocaleKey) : t('room.error.default', {code});
}
