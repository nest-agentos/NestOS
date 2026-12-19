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
    return plan;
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
    return [{plugins: [discover]}, {onlyExplicitManualChunks: true, manualChunks: (id, info) => styleGroup(id, info) ?? plan.get(id)}];
}
