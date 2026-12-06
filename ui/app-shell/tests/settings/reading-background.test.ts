// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {READING_BACKGROUND_CHANGE_EVENT, READING_BACKGROUNDS} from '@nestos/common';
import {bindReadingBackground, loadReadingBackground, readingBackgroundMarkup} from '../../../app-settings/src/editors/reading-background';

it('loads the stored choice and restores it when saving fails', async () => {
    const prefs = {
        readPreference: vi.fn(async () => '{"palette":"sepia"}'),
        writePreference: vi.fn<(path: string, content: string) => Promise<void>>()
            .mockRejectedValueOnce(Object.assign(new Error('read-only'), {code: 'EROFS'}))
            .mockResolvedValue(undefined),
    };
    const container = document.createElement('div'), listener = vi.fn();
    document.body.append(container);
    const current = await loadReadingBackground(prefs);
    expect(current).toBe('sepia');
    expect(prefs.readPreference).toHaveBeenCalledWith('/ui/reading-background.json');
    container.innerHTML = readingBackgroundMarkup(current);
    bindReadingBackground(container, prefs, current);
    window.addEventListener(READING_BACKGROUND_CHANGE_EVENT, listener);
    const night = container.querySelector<HTMLInputElement>('input[value=night]')!;
    try {
        night.click();
        await vi.waitFor(() => expect(container.querySelector('[role=alert]')?.textContent).toContain('EROFS'));
        expect(container.querySelector<HTMLInputElement>('input:checked')?.value).toBe('sepia');
        expect(listener).not.toHaveBeenCalled();
        night.click();
        await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
        expect(prefs.writePreference).toHaveBeenLastCalledWith('/ui/reading-background.json', '{"palette":"night"}');
        expect(container.querySelector<HTMLInputElement>('input:checked')?.value).toBe('night');
    } finally {window.removeEventListener(READING_BACKGROUND_CHANGE_EVENT, listener); container.remove();}
});

function luminance(color: string): number {
    const channels = color.slice(1).match(/../g)!.map(hex => parseInt(hex, 16) / 255)
        .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

it('keeps text, links and secondary text above the normal-text contrast minimum', () => {
    for (const {background, foreground, link, muted, surface, selection} of Object.values(READING_BACKGROUNDS)) {
        for (const back of [background, surface, selection]) {
            for (const front of [foreground, link, muted]) {
                const values = [luminance(front) + 0.05, luminance(back) + 0.05];
                expect(Math.max(...values) / Math.min(...values)).toBeGreaterThanOrEqual(4.5);
            }
        }
    }
});
