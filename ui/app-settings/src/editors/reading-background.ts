import {createModuleLogger, randomUUID, readReadingBackground, READING_BACKGROUND_CHANGE_EVENT, READING_BACKGROUND_CHOICES,
    READING_BACKGROUND_DOCUMENT, READING_BACKGROUNDS, resolveReadingBackground, t, type ReadingBackground} from '@nestos/common';
import type {SettingsPort} from '@nestos/app-contracts/settings';

const path = `/ui/${READING_BACKGROUND_DOCUMENT}.json`;
const log = createModuleLogger('reading-background');

function errorCode(error: unknown, fallback: string): string {
    const code = (error as {code?: unknown} | undefined)?.code;
    return typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : fallback;
}

export async function loadReadingBackground(preferences: Pick<SettingsPort, 'readPreference'>): Promise<ReadingBackground> {
    const operationId = randomUUID(), started = performance.now();
    try {
        return readReadingBackground(JSON.parse(await preferences.readPreference(path)));
    } catch (error) {
        const code = errorCode(error, 'READING_BACKGROUND_READ_FAILED');
        if (code !== 'ENOENT') log.warn('appearance.reading-background', {operationId, stage: 'load', result: 'failure', code,
            durationMs: performance.now() - started});
        return 'theme';
    }
}

function backgroundOption(palette: ReadingBackground, checked: boolean): string {
    const colors = palette === 'theme' ? undefined : READING_BACKGROUNDS[palette];
    const style = colors ? ` style="--reader-swatch-bg:${colors.background};--reader-swatch-fg:${colors.foreground}"` : '';
    return `<label class="st-appearance__reading-option">
        <input type="radio" name="reading-background" value="${palette}"${checked ? ' checked' : ''}>
        <span class="st-appearance__reading-swatch" aria-hidden="true"${style}>${t('appearance.reading.sample')}</span>
        <span>${t(`appearance.reading.${palette}`)}</span>
    </label>`;
}

export function readingBackgroundMarkup(current: ReadingBackground): string {
    return `<fieldset class="st-appearance__reading">
        <legend>${t('appearance.reading.title')}</legend>
        <div class="st-appearance__reading-grid">
            ${READING_BACKGROUND_CHOICES.map(palette => backgroundOption(palette, palette === current)).join('')}
        </div>
        <p class="st-appearance__reading-error" role="alert" hidden></p>
    </fieldset>`;
}

export function bindReadingBackground(container: HTMLElement, preferences: Pick<SettingsPort, 'writePreference'>, initial: ReadingBackground): void {
    const fieldset = container.querySelector<HTMLFieldSetElement>('.st-appearance__reading')!;
    const error = fieldset.querySelector<HTMLElement>('[role=alert]')!;
    let current = initial;
    fieldset.onchange = async event => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.type !== 'radio' || !input.checked || fieldset.disabled) return;
        const palette = resolveReadingBackground(input.value);
        if (palette === current) return;
        error.hidden = true;
        fieldset.disabled = true;
        try {
            await saveReadingBackground(preferences, palette);
            current = palette;
            for (const option of fieldset.querySelectorAll<HTMLInputElement>('input[type=radio]'))
                option.defaultChecked = option === input;
            window.dispatchEvent(new CustomEvent(READING_BACKGROUND_CHANGE_EVENT, {detail: {palette}}));
        } catch (failure) {
            fieldset.querySelector<HTMLInputElement>(`input[value="${current}"]`)!.checked = true;
            error.textContent = t('appearance.reading.saveFailed', {code: errorCode(failure, 'READING_BACKGROUND_SAVE_FAILED')});
            error.hidden = false;
        } finally {
            fieldset.disabled = false;
            if (fieldset.isConnected && document.activeElement === document.body)
                fieldset.querySelector<HTMLInputElement>('input:checked')?.focus({preventScroll: true});
        }
    };
}

async function saveReadingBackground(preferences: Pick<SettingsPort, 'writePreference'>, palette: ReadingBackground): Promise<void> {
    const operationId = randomUUID(), started = performance.now();
    const fields = {operationId, palette, stage: 'persist'};
    try {
        await preferences.writePreference(path, JSON.stringify({palette}));
        log.debug('appearance.reading-background', {...fields, result: 'success', durationMs: performance.now() - started});
    } catch (error) {
        log.warn('appearance.reading-background', {...fields, result: 'failure', code: errorCode(error, 'READING_BACKGROUND_SAVE_FAILED'),
            durationMs: performance.now() - started});
        throw error;
    }
}
