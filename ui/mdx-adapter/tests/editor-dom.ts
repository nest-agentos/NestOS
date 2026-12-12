import {vi} from 'vitest';

/** jsdom lacks media queries and the range geometry CodeMirror reads on animation frames. */
export function setupEditorDOM(): void {
    vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}));
    Object.defineProperty(Range.prototype, 'getClientRects', {configurable: true, value: () => []});
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {configurable: true, value: () => new DOMRect()});
}
