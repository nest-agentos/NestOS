import {promisify} from 'node:util';
import {brotliCompress, constants} from 'node:zlib';

const brotli = promisify(brotliCompress);

/** Use the linked, tree-shaken graph. A source import can be an unused barrel re-export. */
export function staticChunks(bundle, paths) {
    const result = new Set();
    function visit(chunk) {
        if (chunk?.type !== 'chunk' || result.has(chunk)) return;
        result.add(chunk);
        for (const name of chunk.imports) visit(bundle[name]);
    }
    for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        const ids = [chunk.facadeModuleId, ...Object.keys(chunk.modules ?? {})];
        if (paths ? ids.some(id => paths.some(path => id?.endsWith(path))) : chunk.isEntry) visit(chunk);
    }
    return result;
}

export function startupPlan(bundle, options) {
    const start = staticChunks(bundle, options.routes.start);
    const mail = staticChunks(bundle, options.routes.emails);
    const shell = staticChunks(bundle, [...options.fallback, '/client/live-connection.ts']);
    const workbench = staticChunks(bundle, options.workbenchRoot);
    const draft = staticChunks(bundle, options.projectDraft);
    const conversation = staticChunks(bundle, options.nativeConversation);
    const plan = new Map();
    const assign = (chunks, group) => {
        for (const chunk of chunks) for (const id of Object.keys(chunk.modules ?? {})) plan.set(id, group);
    };
    // Shared dependencies move to the earliest consumer. Direct-only pages remain lazy.
    assign(conversation, 'conversation');
    assign(draft, 'draft');
    assign([...draft].filter(chunk => conversation.has(chunk)), 'chat');
    assign(workbench, 'workbench');
    assign(shell, 'shell');
    const hosted = new Set([...draft, ...conversation, ...workbench, ...shell]);
    assign([...mail].filter(chunk => hosted.has(chunk)), 'workspace');
    assign([...start].filter(chunk => hosted.has(chunk)), 'navigation');
    assign(staticChunks(bundle), 'startup');
    groupFiles(plan, staticChunks(bundle, options.notes ?? []), 'file-workspace');
    // The read-only renderer must never import the complete editor through a shared module.
    groupFiles(plan, staticChunks(bundle, options.markdownReader ?? []), 'markdown-reader');
    groupFiles(plan, staticChunks(bundle, options.noteDocument ?? []), 'markdown-editor');
    return plan;
}

// Shared tabs and attachment helpers must not bring the project or chat editors into Notes.
function groupFiles(plan, chunks, group) {
    for (const chunk of chunks) for (const id of Object.keys(chunk.modules ?? {})) {
        if (id.endsWith('.css') || id.startsWith('\0vite/')) continue;
        const original = plan.get(id);
        if (!original) plan.set(id, group);
        else if (original === 'conversation') plan.set(id, 'markdown-shared');
        else if (['workbench', 'chat', 'draft'].includes(original)) plan.set(id, 'shell');
    }
}

// Pure CSS chunks disappear from Rollup's graph after Vite extracts their rules.
function styleGroup(id, info) {
    if (!id.endsWith('.css')) return;
    if (/\/app-shell\/src\/(?:styles\/workspace|navigation\/assistant-menu)\.css$/.test(id)) return 'startup';
    if (/\/llm-ui-adapter\/src\/styles\/(?:flow-run-icon|variables)\.css$/.test(id)) return 'startup';
    if (info.getModuleInfo(id)?.importers.some(path => path.endsWith('/llm-ui-adapter/src/styles/chat.ts')))
        return 'chat-content';
}

/** Link twice from the same transformed modules, without shipping the discovery chunks. */
export function startupOutputs(routes) {
    let plan;
    const discover = {
        name: 'nestos-startup-plan',
        // Vite's first output needs no esbuild pass or minification cache entries.
        renderStart(options) {options.__vite_skip_esbuild__ = true;},
        generateBundle: {order: 'post', handler(_, bundle) {
            plan = startupPlan(bundle, routes);
            // Vite emits some workers only once. Retain binary assets and workers.
            for (const [name, item] of Object.entries(bundle))
                if (item.type === 'chunk' || /\.(css|html)$/.test(name)) delete bundle[name];
        }},
    };
    return [{plugins: [discover]}, {plugins: [compressStartup(routes)], onlyExplicitManualChunks: true,
        manualChunks: (id, info) => styleGroup(id, info) ?? plan.get(id)}];
}

/** Prepare variants only for the linked startup graphs and the separately loaded sidebar. */
function startupFiles(bundle, routes) {
    const roots = [...routes.fallback, ...routes.workbenchRoot, ...routes.projectDraft, ...routes.nativeConversation,
        ...Object.values(routes.routes).flat(), ...(routes.notes ?? []), ...(routes.noteDocument ?? []), ...(routes.markdownReader ?? [])];
    const files = new Set(Object.keys(bundle).filter(name => /^assets\/workspace-sidebar-[\w-]+\.css$/.test(name)));
    for (const chunk of [...staticChunks(bundle), ...staticChunks(bundle, roots)]) {
        files.add(chunk.fileName);
        for (const css of chunk.viteMetadata?.importedCss ?? []) files.add(css);
    }
    return [...files].filter(file => /^assets\/[\w.-]+-[\w-]{8,}\.(?:m?js|css)$/.test(file));
}

/** Validate the final graph, including transitive imports introduced by grouping. */
function checkPageImports(bundle, routes) {
    const check = (paths, forbidden) => {
        for (const chunk of staticChunks(bundle, paths ?? [])) {
            if (forbidden.includes(chunk.name)) throw new Error(`Unexpected startup dependency: ${chunk.fileName}`);
        }
    };
    check(routes.markdownReader, ['markdown-editor', 'file-workspace']);
    check(routes.notes, ['markdown-editor', 'markdown-reader', 'chat', 'workbench', 'draft', 'conversation']);
    check(routes.noteDocument, ['chat', 'workbench', 'draft', 'conversation']);
}

function compressStartup(routes) {
    return {name: 'nestos-compress-startup', generateBundle: {order: 'post', async handler(_, bundle) {
        checkPageImports(bundle, routes);
        const files = startupFiles(bundle, routes);
        await Promise.all(files.map(async file => {
            const item = bundle[file];
            if (!item) return;
            const raw = Buffer.from(item.type === 'chunk' ? item.code : item.source);
            if (raw.length <= 4096 || raw.length > 4 * 1024 * 1024) return;
            const source = await brotli(raw, {params: {[constants.BROTLI_PARAM_QUALITY]: 11}});
            if (source.length < raw.length && source.length <= 2 * 1024 * 1024)
                this.emitFile({type: 'asset', fileName: file + '.br', source});
        }));
    }}};
}
