/** Preload the chosen route's static dependencies from the document head. */
export function preloadShell({fallback, defaultSlug, routes}) {
    return {name: 'nestos-preload-shell', transformIndexHtml: {order: 'post', handler(_html, context) {
        if (!context.bundle) return;
        const chunks = Object.values(context.bundle).filter(chunk => chunk.type === 'chunk');
        const entryAssets = staticAssets(context.bundle, chunks.filter(chunk => chunk.isEntry));
        const collect = (suffixes, styles) => [...staticAssets(context.bundle, chunks.filter(chunk =>
            suffixes.some(suffix => matches(chunk, suffix))))]
            .filter(([name, kind]) => !entryAssets.has(name) && (styles || kind === 'module'));
        // Direct pages let Vite attach stylesheets once with the actual import.
        const byRoute = Object.fromEntries(Object.entries(routes).map(([slug, suffixes]) => [slug, collect(suffixes, false)]));
        const args = [byRoute, collect(fallback, true), defaultSlug].map(value => JSON.stringify(value).replace(/</g, '\\u003c'));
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

function preloadSelectedRoute(routes, fallback, defaultSlug) {
    const slug = location.hash.replace(/^#\/?/, '').split('/')[0] || defaultSlug;
    const selected = Object.hasOwn(routes, slug) ? routes[slug] : fallback;
    const links = document.createDocumentFragment();
    for (const [path, kind] of selected) {
        const link = document.createElement('link');
        link.crossOrigin = '';
        link.rel = kind === 'module' ? 'modulepreload' : 'preload';
        if (kind === 'style') link.as = 'style';
        link.href = './' + path;
        links.append(link);
    }
    document.head.append(links);
}
