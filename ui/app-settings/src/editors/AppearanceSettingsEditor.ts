// @file: app-settings/editors/AppearanceSettingsEditor.ts
import {createModuleLogger, getLocale, randomUUID, readReadingBackground, t, type Locale} from '@nestos/common';
import {BaseSettingsEditor, type EditorOptions} from '@nestos/ui-common-adapter';
import type { SettingsPort as SettingsService } from '@nestos/app-contracts/settings';

import {bindReadingBackground, loadReadingBackground, readingBackgroundMarkup} from './reading-background';

type ThemeMode = 'light' | 'dark' | 'system';
type Preferences = Pick<SettingsService, 'readPreference' | 'writePreference'>;
type OpenPreferences = () => Preferences | Promise<Preferences>;
export interface AppearanceDocuments {theme: unknown; readingBackground: unknown}

const THEME_PATH = '/ui/theme.json';
const THEME_CHANGE_EVENT = 'app:theme-change';
const log = createModuleLogger('appearance');

function themeMode(value: unknown): ThemeMode {
    const mode = (value as {mode?: unknown} | null)?.mode;
    return mode === 'light' || mode === 'dark' ? mode : 'system';
}

// Preference changes use the theme and reading events, not tag/contact notifications.
export class AppearanceSettingsEditor extends BaseSettingsEditor<OpenPreferences> {
    protected override supportsFormRecovery = true;

    constructor(container: HTMLElement, service: OpenPreferences, options: EditorOptions,
        private readonly saveLanguage?: (locale: Locale) => Promise<void>,
        private initial?: AppearanceDocuments) {super(container, service, options);}

    protected override afterRestoreRecovery(): void {
        this.container.querySelector('#appearance-language')?.dispatchEvent(new Event('change'));
    }

    async render() {
        const [current, reading] = await this.loadPreferences();
        this.container.innerHTML = `
            <div class="settings-page">
                <h2 class="settings-page__title">${t('appearance.title')}</h2>
                <p class="settings-page__description">${t('appearance.themeHint')}</p>
                <div class="st-appearance__grid">
                    ${this.renderOption('light', t('appearance.light'), current)}
                    ${this.renderOption('system', t('appearance.system'), current)}
                    ${this.renderOption('dark', t('appearance.dark'), current)}
                </div>
                <p class="st-appearance__theme-error" role="alert" hidden></p>
                ${readingBackgroundMarkup(reading)}
                ${this.languageMarkup()}
            </div>`;
        this.bindTheme();
        bindReadingBackground(this.container, this.writer, reading);
        this.bindLanguage();
    }

    private async loadPreferences() {
        const prepared = this.initial;
        this.initial = undefined;
        if (prepared) return [themeMode(prepared.theme), readReadingBackground(prepared.readingBackground)] as const;
        const preferences = await this.service();
        return Promise.all([this.loadMode(preferences), loadReadingBackground(preferences)]);
    }

    private readonly writer: Pick<Preferences, 'writePreference'> = {
        writePreference: async (path, content) => (await this.service()).writePreference(path, content),
    };

    private languageMarkup() {
        if (!this.saveLanguage) return '';
        const current = getLocale();
        return `<form class="st-appearance__language">
            <label for="appearance-language">${t('appearance.language')}</label>
            <select id="appearance-language" aria-describedby="appearance-language-hint">
                <option value="zh-CN" lang="zh-CN"${current === 'zh-CN' ? ' selected' : ''}>中文</option>
                <option value="en" lang="en"${current === 'en' ? ' selected' : ''}>English</option>
            </select>
            <button type="submit" disabled>${t('appearance.applyLanguage')}</button>
            <p id="appearance-language-hint">${t('appearance.reloadHint')}</p>
            <p role="alert"></p>
        </form>`;
    }

    private bindLanguage() {
        const form = this.container.querySelector<HTMLFormElement>('.st-appearance__language');
        if (!form || !this.saveLanguage) return;
        const save = this.saveLanguage;
        const select = form.querySelector('select')!, button = form.querySelector('button')!, error = form.querySelector('[role=alert]')!;
        select.onchange = () => {button.disabled = select.value === getLocale(); error.textContent = '';};
        form.onsubmit = event => {
            event.preventDefault();
            const locale = select.value;
            if (button.disabled || (locale !== 'zh-CN' && locale !== 'en')) return;
            button.disabled = select.disabled = true;
            void save(locale).then(() => {
                button.disabled = select.disabled = false;
                window.location.reload();
            }).catch(failure => {
                error.textContent = t('appearance.languageSaveFailed', {code: failure?.code ?? 'UI_LOCALE_SAVE_FAILED'});
                button.disabled = select.disabled = false;
            });
        };
    }

    private bindTheme() {
        const buttons = this.container.querySelectorAll<HTMLButtonElement>('.st-appearance__option');
        const error = this.container.querySelector<HTMLElement>('.st-appearance__theme-error')!;
        buttons.forEach(btn => {
            btn.addEventListener('click', async () => {
                const mode = btn.dataset.mode as ThemeMode;
                const operationId = randomUUID(), start = performance.now();
                buttons.forEach(b => b.disabled = true);
                error.hidden = true;
                try {
                    await this.saveMode(mode);
                    window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT, { detail: { mode } }));
                    buttons.forEach(b => b.classList.toggle('st-appearance__option--active', b === btn));
                    log.debug('appearance.theme', {operationId, stage: 'persist', result: 'success', durationMs: performance.now() - start});
                } catch (failure) {
                    const raw = (failure as {code?: unknown})?.code;
                    const code = typeof raw === 'string' && /^[A-Z0-9_]{1,80}$/.test(raw) ? raw : 'THEME_SAVE_FAILED';
                    log.warn('appearance.theme', {operationId, stage: 'persist', result: 'failure', code, durationMs: performance.now() - start});
                    error.textContent = `${t('workbench.saveFailed')} (${code})`;
                    error.hidden = false;
                } finally { buttons.forEach(b => b.disabled = false); }
            });
        });
    }

    private renderOption(mode: ThemeMode, label: string, current: ThemeMode): string {
        const active = mode === current ? ' st-appearance__option--active' : '';
        return `
            <button class="st-appearance__option${active}" data-mode="${mode}" type="button">
                <div class="st-appearance__preview">${this.renderPreview(mode)}</div>
                <span class="st-appearance__label">${label}</span>
            </button>
        `;
    }

    private renderPreview(mode: ThemeMode): string {
        const mock = (cls: string) => `
            <div class="st-appearance__mock st-appearance__mock--${cls}">
                <div class="st-appearance__mock-bar"></div>
                <div class="st-appearance__mock-content">
                    <div class="st-appearance__mock-line"></div>
                    <div class="st-appearance__mock-line st-appearance__mock-line--short"></div>
                </div>
            </div>`;
        if (mode !== 'system') return mock(mode);
        return `<div class="st-appearance__mock st-appearance__mock--system">
            <div class="st-appearance__mock-half st-appearance__mock-half--light">
                <div class="st-appearance__mock-bar"></div>
            </div>
            <div class="st-appearance__mock-half st-appearance__mock-half--dark">
                <div class="st-appearance__mock-bar"></div>
            </div>
        </div>`;
    }

    private async loadMode(preferences: Preferences): Promise<ThemeMode> {
        try {
            const raw = await preferences.readPreference(THEME_PATH);
            const json = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as ArrayBuffer));
            return themeMode(json);
        } catch {
            return 'system';
        }
    }

    private async saveMode(mode: ThemeMode): Promise<void> {
        await this.writer.writePreference(THEME_PATH, JSON.stringify({ mode }, null, 2));
    }
}
