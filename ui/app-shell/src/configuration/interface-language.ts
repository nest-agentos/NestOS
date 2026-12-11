import {createModuleLogger, getLocale, randomUUID, setLocale, t, type Locale, type LocaleKey} from '@nestos/common';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {UI_LOCALE_DOCUMENT} from '../persistence/documents';

const log = createModuleLogger('interface-language');
const workspaceLabels: Record<string, LocaleKey> = {
    'llm-workspace': 'ui.nav.workbench', 'kanban-workspace': 'ui.nav.kanban', 'notes-workspace': 'ui.nav.notes',
    'email-workspace': 'ui.nav.mail', 'calendar-workspace': 'ui.nav.calendar', 'private-workspace': 'ui.nav.private',
    'twin-workspace': 'ui.nav.digitalTwin', 'entertainment-workspace': 'application.entertainment',
    'toolbox-workspace': 'ui.nav.toolbox', 'settings-workspace': 'ui.nav.settings',
};

export async function applyInterfaceLanguage(value: unknown) {
    const selected = (value as {locale?: unknown} | undefined)?.locale === 'en' ? 'en' : 'zh-CN';
    try {await setLocale(selected);}
    catch {await setLocale('zh-CN');}
    document.documentElement.lang = getLocale();
    translateNavigation();
}

function translateNavigation() {
    for (const node of document.querySelectorAll<HTMLElement>('.app-nav-btn[data-target], #mobile-more-button')) {
        const key = node.dataset.resource === 'audit' ? 'settings.pages.audit' : node.id === 'mobile-more-button' ? 'ui.nav.more' : workspaceLabels[node.dataset.target ?? ''];
        if (!key) continue;
        const value = t(key);
        node.setAttribute('title', value);
        node.setAttribute('aria-label', value);
        const label = node.querySelector(':scope > span:not([aria-hidden="true"])');
        if (label) label.textContent = value;
    }
    document.querySelector('.app-sidebar')?.setAttribute('aria-label', t('ui.nav.main'));
    document.querySelector('.app-sidebar__brand')?.setAttribute('aria-label', t('ui.nav.brand'));
    document.querySelector('#mobile-more-menu')?.setAttribute('aria-label', t('ui.nav.more'));
    document.querySelector('.mobile-more-menu__close')?.setAttribute('aria-label', t('ui.nav.closeMore'));
    const title = document.querySelector('.mobile-more-menu__header strong');
    if (title) title.textContent = t('ui.nav.more');
}

export async function saveInterfaceLanguage(backend: Pick<ApplicationBackend, 'writeUiDocuments'>, locale: Locale) {
    const operationId = randomUUID(), started = performance.now();
    try {
        await backend.writeUiDocuments({[UI_LOCALE_DOCUMENT]: {locale}});
        log.info('locale.save', {operationId, stage: 'persist', result: 'success', durationMs: Math.round(performance.now() - started)});
    } catch (error) {
        const value = (error as {code?: unknown})?.code;
        const code = typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : 'UI_LOCALE_SAVE_FAILED';
        log.warn('locale.save', {operationId, stage: 'persist', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        throw Object.assign(new Error(code), {code});
    }
}
