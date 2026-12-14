import {chromium} from 'playwright-core';
import {readFile} from 'node:fs/promises';
import {loadavg} from 'node:os';
import {createHash} from 'node:crypto';

const source = await readFile('libraries/ui-common/dist/index.js', 'utf8');
const browser = await chromium.launch({executablePath: process.env.NESTOS_CHROMIUM_EXECUTABLE ?? '/usr/bin/google-chrome'});
try {
    const page = await browser.newPage({viewport: {width: 390, height: 800}});
    const cdp = await page.context().newCDPSession(page);
    let http = 0;
    page.on('request', r => { if (/^https?:/.test(r.url())) http++; });
    page.on('pageerror', error => { console.error(error.name); process.exitCode = 1; });
    await page.addStyleTag({path: 'libraries/ui-common/dist/components.css'});
    await page.evaluate(prepare, source);
    console.log(JSON.stringify({chrome: browser.version(), hash: createHash('sha256').update(source).digest('hex'), load: loadavg()}));
    for (const [size, rate] of [[1000, 1], [10000, 1], [20000, 1], [130000, 1], [5000, 4]]) {
        await cdp.send('Emulation.setCPUThrottlingRate', {rate});
        console.log(JSON.stringify({size, rate, ...await page.evaluate(chips, size)}));
        await cdp.send('HeapProfiler.collectGarbage');
    }
    await cdp.send('Emulation.setCPUThrottlingRate', {rate: 1});
    for (const count of [10, 2000, 10000]) console.log(JSON.stringify(await page.evaluate(editor, count)));
    console.log(JSON.stringify({http}));
} finally {
    await browser.close();
}

async function prepare(source) {
    window.ui = await import(URL.createObjectURL(new Blob([source], {type: 'text/javascript'})));
    window.timed = fn => {
        const start = performance.now();
        fn();
        void document.body.offsetHeight;
        return Math.round((performance.now() - start) * 10) / 10;
    };
    window.loop = (n, fn) => {
        const times = Array.from({length: n}, (_, i) => window.timed(() => fn(i))).sort((a, b) => a - b);
        return {n, p50: times[Math.floor(n / 2)], p95: times[Math.ceil(n * .95) - 1], max: times.at(-1)};
    };
}

function chips(size) {
    const items = Array.from({length: size}, (_, i) => ({id: String(i), label: '工作标签-' + i}));
    let selected;
    const bar = new window.ui.TagChipBar({label: 'Tags', maxVisible: 10, onSelect: id => { selected = id; }, onContextMenu() {}});
    document.body.append(bar.element);
    const cold = window.timed(() => bar.update(items));
    const collapsed = window.loop(50, i => bar.update(items, [String(i)]));
    const more = bar.element.querySelector('.workbench-tag-chips__more');
    const expand = window.timed(() => more.click());
    const buttons = bar.element.querySelectorAll('button').length;
    if (buttons > 25) throw Error('TAG_WINDOW_UNBOUNDED');
    const refresh = window.loop(6, i => bar.update(items, [String(i)]));
    const first = bar.element.querySelector('.workbench-tag-chip');
    first.focus();
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: 'End', bubbles: true}));
    document.activeElement.click();
    if (selected !== String(size - 1)) throw Error('LAST_TAG_UNREACHABLE');
    bar.destroy();
    return {cold, collapsed, expand, buttons, refresh};
}

async function editor(count) {
    const availableTags = Array.from({length: 100000}, (_, i) => '工作标签-' + i);
    let editor, delta;
    const labels = {title: 'Tags', placeholder: 'Add', selectedTagsLabel: 'Selected', suggestionsLabel: 'Tags',
        save: 'Save', cancel: 'Cancel', removeTag: t => '-' + t, createLabel: t => '+' + t};
    const open = window.timed(() => {
        editor = new window.ui.TagEditorPopover({resourceTitle: 'Test', availableTags, selectedTags: availableTags.slice(0, count),
            labels, onSave: (_, change) => { delta = change; }});
        editor.open();
    });
    const input = editor.overlay.querySelector('input');
    const search = window.loop(40, i => {
        input.value = 'absent' + i;
        input.dispatchEvent(new Event('input'));
    });
    const add = window.loop(8, i => {
        input.value = 'new' + i;
        input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
    });
    editor.overlay.querySelector('.workbench-tag-editor__button--primary').click();
    await Promise.resolve();
    if (delta.selected.length !== count + 8 || delta.add.length !== 8 || delta.remove.length) throw Error('TAG_DELTA_LOST');
    return {selected: count, available: availableTags.length, open, search, add};
}
