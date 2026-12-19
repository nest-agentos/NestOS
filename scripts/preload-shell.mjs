import {staticChunks} from './startup-chunks.mjs';
import {checkStartupAssets} from './deferred-ui.mjs';

/** Preload the chosen route's static dependencies from the document head. */
export function preloadShell({fallback, defaultSlug, routes, nativeConversation = [], workbenchRoot = [], projectDraft = [],
    notes = [], noteDocument = []}) {
    return {name: 'nestos-preload-shell', transformIndexHtml: {order: 'post', handler(_html, context) {
        if (!context.bundle) return;
        const entryAssets = staticAssets(context.bundle);
        const collect = (suffixes, styles) => [...staticAssets(context.bundle, suffixes)]
            .filter(([name, kind]) => !entryAssets.has(name) && (styles || kind === 'module'));
        // Direct pages let Vite attach stylesheets once with the actual import.
        const byRoute = Object.fromEntries(Object.entries(routes).map(([slug, suffixes]) => [slug, collect(suffixes, false)]));
        const shell = collect(fallback, true);
        const native = [...new Map([...shell, ...collect(nativeConversation, true)])];
        const root = [...new Map([...shell, ...collect(workbenchRoot, true)])];
        const draft = [...new Map([...shell, ...collect(projectDraft, true)])];
        const list = [...new Map([...shell, ...collect(notes, true)])];
        const documentAssets = [...new Map([...list, ...collect(noteDocument, true)])];
        checkStartupAssets(context.bundle, new Map([...entryAssets, ...root, ...draft, ...native, ...(byRoute.start ?? [])]), entryAssets);
        const sidebar = Object.keys(context.bundle).find(name => /(?:^|\/)workspace-sidebar-[\w-]+\.css$/.test(name));
        const args = [byRoute, shell, defaultSlug, native, root, draft, sidebar ?? null, list, documentAssets]
            .map(value => JSON.stringify(value).replace(/</g, '\\u003c'));
        return [{tag: 'script', children: `(${preloadSelectedRoute})(${args.join(',')});`, injectTo: 'head'}];
    }}};
}

function staticAssets(bundle, paths) {
    const assets = new Map();
    for (const chunk of staticChunks(bundle, paths)) {
        assets.set(chunk.fileName, 'module');
        for (const css of chunk.viteMetadata?.importedCss ?? []) assets.set(css, 'style');
    }
    return assets;
}

function preloadSelectedRoute(routes, fallback, defaultSlug, native, root, draft, sidebar, notes, noteDocument) {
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
    const isNotes = slug === 'notes' || slug === 'minds';
    function select() {
        if (isNotes) return /\.(?:md|mdx|markdown)$/i.test(resource) ? noteDocument : notes;
        if (sessionDetail) return [];
        if (projectDraft) return draft;
        if (nativeDetail) return native;
        if (workbench && (!resource || resource === '/')) return root;
        return Object.hasOwn(routes, slug) ? routes[slug] : fallback;
    }
    const selected = select();
    const mobileDetail = document.documentElement?.hasAttribute('data-http-entry-detail')
        && globalThis.matchMedia?.('(max-width: 768px)').matches;
    if (sidebar && (workbench || isNotes || slug === 'emails') && !mobileDetail) selected.push([sidebar, 'style']);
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
