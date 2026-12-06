export const READING_BACKGROUND_DOCUMENT = 'reading-background';
export const READING_BACKGROUND_CHANGE_EVENT = 'app:reading-background-change';

export const READING_BACKGROUNDS = {
    paper: {background: '#f7f5ef', foreground: '#252a2e', muted: '#4f5961', link: '#194f85', surface: '#e9e6dc', selection: '#cbdcf2', scheme: 'light'},
    sepia: {background: '#f3e6ce', foreground: '#392e22', muted: '#594934', link: '#754227', surface: '#e9d8ba', selection: '#e3c193', scheme: 'light'},
    gray: {background: '#e8ecef', foreground: '#28333d', muted: '#43515e', link: '#204c78', surface: '#dbe1e7', selection: '#baccdf', scheme: 'light'},
    night: {background: '#20252b', foreground: '#dce3ea', muted: '#bfccd8', link: '#a9d1ff', surface: '#2b343d', selection: '#395573', scheme: 'dark'},
} as const;

export type ReadingBackground = 'theme' | keyof typeof READING_BACKGROUNDS;
export const READING_BACKGROUND_CHOICES: readonly ReadingBackground[] = ['theme', 'paper', 'sepia', 'gray', 'night'];

export function resolveReadingBackground(value: unknown): ReadingBackground {
    return typeof value === 'string' && Object.hasOwn(READING_BACKGROUNDS, value) ? value as Exclude<ReadingBackground, 'theme'> : 'theme';
}

export function readReadingBackground(document: unknown): ReadingBackground {
    return resolveReadingBackground((document as {palette?: unknown} | undefined)?.palette);
}
