import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {loadavg} from 'node:os';
import {createHash} from 'node:crypto';

const size = Number(process.argv[2] ?? 500);
if (!Number.isSafeInteger(size) || size < 2) throw Error('INVALID_WINDOW_COUNT');
const bundle = await build({
    stdin: {resolveDir: 'ui/app-shell', contents: `
        import './src/styles/workspace.css';
        export {WorkbenchTabs} from './src/workbench/tabs';
        export {WorkbenchWindows} from './src/workbench/windows';
    `},
    bundle: true, write: false, format: 'iife', globalName: 'workbench', outdir: 'dist', platform: 'browser',
});
const text = ext => bundle.outputFiles.find(file => file.path.endsWith(ext)).text;
const hash = createHash('sha256').update(text('.js')).update(text('.css')).digest('hex').slice(0, 16);
const browser = await chromium.launch({executablePath: process.env.NESTOS_CHROMIUM_EXECUTABLE ?? '/usr/bin/google-chrome'});
try {
    const page = await browser.newPage({viewport: {width: 1280, height: 900}});
    let http = 0;
    page.on('request', request => {if (/^https?:/.test(request.url())) ++http;});
    await page.addStyleTag({content: text('.css')});
    await page.addScriptTag({content: text('.js')});
    console.log(JSON.stringify({browser: browser.version(), hash, load: loadavg(), size}));
    await page.evaluate(prepare, size);
    await page.evaluate(navigate, size);
    const metrics = await page.evaluate(exercise, size);
    console.log(JSON.stringify({metrics, http}));
    if (metrics.some(row => row.ms >= 5000 || row.calls >= 30)) process.exitCode = 1;
} finally {
    await browser.close();
}

async function prepare(size) {
    const {WorkbenchTabs, WorkbenchWindows} = window.workbench;
    const registry = new WorkbenchWindows(), metrics = [];
    let calls = 0, tabs;
    async function measure(stage, action) {
        calls = 0;
        const start = performance.now();
        await action();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        metrics.push({stage, ms: Math.round(performance.now() - start), calls, elements: document.querySelectorAll('*').length});
    }
    const restored = Array.from({length: size}, (_, i) => ({id: '/session/' + i, title: 'Session ' + i,
        location: '/project', defaultLabel: 'task-' + i, pinned: true}));
    const main = document.createElement('main'), hidden = document.createElement('aside');
    hidden.hidden = true;
    document.body.append(main, hidden);
    await measure('restore', () => {
        tabs = new WorkbenchTabs(main, {
            defaultWindow: {id: 'project', title: 'Project', placeholder: false},
            activate: async id => {calls++; tabs.activate(id);}, dispose: async () => {}, empty() {}, error(e) {throw e;},
        }, restored, {registry, id: 'project', isActive: () => true, navigate: async () => {calls++;}});
        hidden.append(tabs.opened);
    });
    const headers = main.querySelectorAll('[role=tab]');
    if (tabs.values().length !== size || registry.count() !== size || !headers.length) throw Error('RESTORE_FAILED');
    if (size > 100 && headers.length > 24) throw Error('UNBOUNDED_HEADERS');
    if (headers[0].getAttribute('aria-setsize') !== String(size)) throw Error('TAB_COUNT');
    window.fixture = {tabs, registry, measure, metrics};
}

async function navigate(size) {
    const {tabs, measure} = window.fixture;
    const id = '/session/' + (size - 1);
    await measure('activate', () => tabs.activate(id));
    const active = document.querySelector('.workbench-tabs__tab.is-active');
    const viewport = document.querySelector('.workbench-tabs__bar').getBoundingClientRect();
    const rect = active?.getBoundingClientRect();
    if (active?.dataset.resource !== id || rect.left < viewport.left || rect.right > viewport.right + 1) throw Error('ACTIVE_NOT_VISIBLE');
    if (size > 100) {
        await measure('keyboard', () => {
            active.querySelector('[role=tab]').focus();
            for (const key of ['Home', 'End']) {
                document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true}));
                const index = key === 'Home' ? 1 : size;
                if (document.activeElement.getAttribute('aria-posinset') !== String(index)) throw Error('FOCUS_FAILED');
            }
        });
    }
}

async function exercise(size) {
    const {tabs, registry, measure, metrics} = window.fixture;
    const id = '/session/' + (size - 1);
    await measure('edit-burst', () => {
        const events = {};
        tabs.bind(tabs.current, {on(key, callback) {events[key] = callback; return () => {};}});
        for (let i = 0; i < 20; i++) events.interactiveChange();
    });
    if (!tabs.current.dirty) throw Error('EDIT_FAILED');
    await measure('drawer', () => tabs.windowManagement.open(document.body));
    if (document.querySelectorAll('dialog [data-opened-id]').length !== Math.min(100, size)) throw Error('PAGE_SIZE');
    await measure('filter', () => registry.setQuery('Session ' + (size - 1)));
    if (document.querySelector('dialog [data-opened-id]:not([hidden])')?.dataset.resource !== id) throw Error('FILTER_FAILED');
    await measure('destroy', () => tabs.destroy());
    if (registry.items().length) throw Error('WINDOW_LEAK');
    return metrics;
}
