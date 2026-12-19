import {test} from 'node:test';
import assert from 'node:assert/strict';
import {firstPaintStyles} from '../first-paint.mjs';

test('prioritizes the entry and its imports without changing optional preloads or inline code', () => {
    const transform = firstPaintStyles().transformIndexHtml.handler;
    const entry = '<script type="module" crossorigin src="./app.js"></script><link rel="modulepreload" href="./base.js">';
    const optional = '<script type="module"></script><link fetchpriority="low" rel="modulepreload" href="./page.js">';
    const html = transform(entry + optional);
    assert.equal(html.match(/fetchpriority="high"/g)?.length, 2);
    assert.ok(html.endsWith(optional));
    assert.equal(transform(html), html);
});

for (const event of ['load', 'error']) test(`records stylesheet ${event} before browser modules are evaluated`, () => {
    const link = '<link rel="stylesheet" crossorigin href="/assets/app.css">';
    const html = firstPaintStyles().transformIndexHtml.handler(link);
    const handler = html.match(new RegExp(`on${event}="([^"]+)"`))?.[1];
    assert.ok(html.includes('fetchpriority="high"'));
    assert.ok(handler); const element = {dataset: {appStyles: 'loading'}, media: 'print'};
    new Function(handler).call(element);
    assert.equal(element.dataset.appStyles, event === 'load' ? 'loaded' : 'error');
    if (event === 'load') assert.equal(element.media, 'all');
    assert.ok(html.includes(`<noscript>${link}</noscript>`));
});
