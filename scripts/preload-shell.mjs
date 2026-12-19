import {checkStartupAssets} from './deferred-ui.mjs';

/** Preload the chosen route's static dependencies from the document head. */
export function preloadShell({fallback, defaultSlug, routes, nativeConversation = [], workbenchRoot = [], projectDraft = []}) {
    return {name: 'nestos-preload-shell', transformIndexHtml: {order: 'post', handler(_html, context) {
        if (!context.bundle) return;
        const chunks = Object.values(context.bundle).filter(chunk => chunk.type === 'chunk');
        const entryAssets = staticAssets(context.bundle, chunks.filter(chunk => chunk.isEntry));
        const collect = (suffixes, styles) => [...staticAssets(context.bundle, chunks.filter(chunk =>
            suffixes.some(suffix => matches(chunk, suffix))))]
            .filter(([name, kind]) => !entryAssets.has(name) && (styles || kind === 'module'));
        // Direct pages let Vite attach stylesheets once with the actual import.
        const byRoute = Object.fromEntries(Object.entries(routes).map(([slug, suffixes]) => [slug, collect(suffixes, false)]));
        const shell = collect(fallback, true);
        const native = [...new Map([...shell, ...collect(nativeConversation, true)])];
        const root = [...new Map([...shell, ...collect(workbenchRoot, true)])];
        const draft = [...new Map([...shell, ...collect(projectDraft, true)])];
        checkStartupAssets(context.bundle, new Map([...entryAssets, ...root, ...draft, ...native, ...(byRoute.start ?? [])]));
        const args = [byRoute, shell, defaultSlug, native, root, draft].map(value => JSON.stringify(value).replace(/</g, '\\u003c'));
        return [{tag: 'script', children: `(${preloadSelectedRoute})(${args.join(',')});`, injectTo: 'head'}];
    }}};
}

function matches(chunk, suffix) {
    return chunk.facadeModuleId?.endsWith(suffix) || Object.keys(chunk.modules ?? {}).some(id => id.endsWith(suffix));
}

function staticAssets(bundle, roots) {
    const assets = new Map();
    function visit(name) {
        if (assets.has(name)) return;
        const chunk = bundle[name];
        if (chunk?.type !== 'chunk') return;
        assets.set(name, 'module');
        for (const css of chunk.viteMetadata?.importedCss ?? []) assets.set(css, 'style');
        for (const dependency of chunk.imports) visit(dependency);
    }
    for (const chunk of roots) visit(chunk.fileName);
    return assets;
}

function preloadSelectedRoute(routes, fallback, defaultSlug, native, root, draft) {
    function isNativeAddress(slug, segments, resource) {
        if (slug === 'workbench') {
            const address = segments.join('/');
            if (segments[1] === 'vfs') return false;
            if (/^[\w-]+\/session\/harness\/[^/?]+\/(?:archive\/)?[^/?]+$/.test(address)) return true;
            if (/^[\w-]+\/harness\/[^/?]+\/(?:archived-)?sessions\/[^/?]+$/.test(address)) return true;
        }
        return /(?:^|\/)@harness\/[^/]+\/(?:@archived\/)?[^/@]+$/.test(resource);
    }
    const [slug = defaultSlug, ...segments] = location.hash.split('?')[0].replace(/^#\/?/, '').split('/').filter(Boolean);
    let resource = '';
    try { resource = decodeURIComponent(segments.join('/')); } catch { /* The route loader reports malformed addresses. */ }
    const workbench = ['workbench', 'chat', 'projects', 'home'].includes(slug);
    const nativeDetail = workbench && isNativeAddress(slug, segments, resource);
    const sessionDetail = workbench && /^[\w-]+\/session\/[\w-]+$/.test(resource) && segments.length === 3;
    const projectDraft = slug === 'workbench' && /^[\w-]+\/draft$/.test(resource) && segments.length === 2;
    const selected = sessionDetail ? [] : projectDraft ? draft : nativeDetail ? native : (workbench && (!resource || resource === '/')) ? root : Object.hasOwn(routes, slug) ? routes[slug] : fallback;
    const links = document.createDocumentFragment();
    for (const [path, kind] of selected) {
        const link = document.createElement('link');
        link.crossOrigin = '';
        // Entry-graph modules are discovered by the parser; these must not delay the entry or its data requests.
        link.fetchPriority = 'low';
        link.rel = kind === 'module' ? 'modulepreload' : 'preload';
        if (kind === 'style') link.as = 'style';
        link.href = './' + path;
        links.append(link);
    }
    document.head.append(links);
}
