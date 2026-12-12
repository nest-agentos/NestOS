import type {TwinWorkbenchHost} from '../src';

export const host: TwinWorkbenchHost = {
    presentation: {},
    pageShortcut: (title, path) => ({id: path, label: title}),
    addScannerShortcut() {},
    sourceConnectionSettings: () => '',
    importConnection: async () => {},
    runningVersions: () => '',
};
