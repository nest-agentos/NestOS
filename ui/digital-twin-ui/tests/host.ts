import type {TwinWorkbenchHost} from '../src';

export const host: TwinWorkbenchHost = {
    presentation: {},
    pageShortcut: () => ({id: 'shortcut', label: 'Shortcut', placements: ['menu'], run: async () => {}}),
    addScannerShortcut() {},
    sourceConnectionSettings: () => '',
    importConnection: async () => {},
    runningVersions: () => '',
};
