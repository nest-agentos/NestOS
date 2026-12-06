import {READING_BACKGROUNDS, type ReadingBackground} from '@nestos/common';

const properties = ['background', 'foreground', 'muted', 'link', 'surface', 'selection', 'scheme'] as const;

export function applyReadingBackground(palette: ReadingBackground): void {
    const root = document.documentElement;
    if (palette === 'theme') {
        delete root.dataset.readingBackground;
        for (const property of properties) root.style.removeProperty(`--reader-${property}`);
    } else {
        root.dataset.readingBackground = palette;
        for (const property of properties) root.style.setProperty(`--reader-${property}`, READING_BACKGROUNDS[palette][property]);
    }
}
