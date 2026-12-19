/** Prioritize Vite's static entry graph so the first data request can start early. */
function prioritizeEntry(html) {
    const entryTag = /<(?:script\b(?=[^>]*\btype="module")(?=[^>]*\bsrc=)|link\b(?=[^>]*\brel="modulepreload"))[^>]*>/g;
    return html.replace(entryTag, tag => tag.includes('fetchpriority=') ? tag
        : tag.replace(/^(<\w+)/, '$1 fetchpriority="high"'));
}

/** Apply non-blocking loading after Vite has resolved and bundled CSS imports. */
export function firstPaintStyles() {
    return {name: 'nestos-first-paint-styles', transformIndexHtml: {order: 'post', handler(html) {
        return prioritizeEntry(html).replace(/<link\b(?=[^>]*\brel="stylesheet")[^>]*>/g, link =>
            `${link.replace(/>$/, ' fetchpriority="high" data-app-styles="loading" media="print" onload="this.media=\'all\';this.dataset.appStyles=\'loaded\'" onerror="this.dataset.appStyles=\'error\'">')}<noscript>${link}</noscript>`);
    }}};
}
