// Match source and packaged modules before Rollup renames or merges chunks.
const implementations = [
    ['syntax-highlighting', /\/@codemirror\/legacy-modes\/mode\//],
    ['image-parser', /\/image-parser\/(?:src|dist)\//],
    ['ocr', /\/ocr\/(?:src|dist)\//],
    ['ocr', /\/llm-ui\/(?:src|dist)\/ocr-session(?:-[\w-]+)?\.[jt]s$/],
    ['voice', /\/llm-ui\/(?:src|dist)\/voice(?:-[\w-]+)?\.[jt]s$/],
    ['tag-editor', /\/app-shell\/src\/projects\/tag-editor-dialog\.ts$/],
    ['file-workbench', /\/app-shell\/src\/core\/Workbench\.ts$/],
    ['yaml', /\/node_modules\/(?:yaml|js-yaml|front-matter)\//],
    ['front-matter', /\/mdxeditor\/(?:src\/services|dist)\/front-matter(?:-[\w-]{8})?\.[jt]s$/],
    ['manifest-codec', /\/vfs-core\/(?:src\/utils|dist)\/serialization\.[jt]s$/],
    ['manifest-codec', /\/vfs-ui\/.*\/manifest-codec(?:-[\w-]+)?\.[jt]s$/],
    ['settings-base', /\/ui-common-adapter\/src\/components\/(?:BaseSettingsEditor|SettingsAutoSave)\.ts$/],
    ['settings-base', /\/ui-common\/src\/settings-(?:base-editor|form-recovery|autosave)\.ts$/],
    ['settings', /\/(?:llm-ui|llm-ui-adapter)\/(?:src|dist)\/settings(?:[./]|-)/],
    ['project-settings', /\/app-shell\/src\/projects\/(?:agent-project|project|project-default)-settings\.ts$/],
    ['diagnostic-settings', /\/app-shell\/src\/projects\/project-diagnostic-settings\.ts$/],
    ['assistant-dialog', /\/app-shell\/src\/navigation\/assistant-(?:dialog|editor)\.ts$/],
];

export function deferredUI(id, exports = []) {
    const path = id.split('?')[0].replaceAll('\\', '/');
    if (/\/ui-common\/dist\/chunk-[\w-]+\.js$/.test(path) && exports.includes('SettingsBaseEditor')) return 'settings-base';
    return implementations.find(([, pattern]) => pattern.test(path))?.[0];
}

/** Fail the build if a re-export or chunk merge puts optional implementations in a cold route. */
export function checkStartupAssets(bundle, assets, entryAssets) {
    for (const [name, kind] of assets) {
        if (kind !== 'module') continue;
        const chunk = bundle[name];
        for (const [id, module] of Object.entries(chunk.modules ?? {})) {
            if (module.renderedLength === 0) continue;
            if (entryAssets.has(name) && /\/common\/src\/i18n\/(?:zh-CN|en)\.ts$/.test(id))
                throw new Error(`Bootstrap waits for full locale through ${name}: ${id}`);
            const feature = deferredUI(id, module.renderedExports);
            if (feature) throw new Error(`Startup imports deferred ${feature} through ${name}: ${id}`);
        }
    }
}
