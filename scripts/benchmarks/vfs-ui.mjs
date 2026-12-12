import {build} from 'esbuild';
import {execFileSync} from 'node:child_process';
import {loadavg} from 'node:os';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright-core';

const {values} = parseArgs({options: {
    size: {type: 'string', default: '10000'},
    scenario: {type: 'string', default: 'all'},
}});
const size = Number(values.size);
const scenarios = ['navigation', 'directory', 'deep', 'wide', 'stress', 'engine', 'pages'];
if (!Number.isSafeInteger(size) || size < 500 || !['all', ...scenarios].includes(values.scenario)) throw Error('INVALID_WORKLOAD');
const root = resolve(process.env.NESTOS_VFS_UI_SOURCE ?? 'libraries/vfs-ui');
const bundle = await build({
    entryPoints: ['scripts/benchmarks/vfs-ui-browser.ts'],
    alias: {'@nestos/vfs-ui': resolve(root, 'src/index.ts')},
    bundle: true, write: false, format: 'iife', globalName: 'benchmark', outdir: 'dist', platform: 'browser',
});
const text = ext => bundle.outputFiles.find(file => file.path.endsWith(ext)).text;
const bundleHash = createHash('sha256').update(text('.js')).update(text('.css')).digest('hex').slice(0, 16);
const chrome = await chromium.launch({
    executablePath: process.env.NESTOS_CHROMIUM_EXECUTABLE ?? '/usr/bin/google-chrome',
    headless: true, args: ['--disable-dev-shm-usage'],
});

async function trial(scenario) {
    const page = await chrome.newPage({viewport: {width: 1280, height: 900}});
    const errors = [];
    let http = 0;
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {if (/^https?:/.test(request.url())) http++;});
    try {
        await page.setContent('<main style="height:850px;width:840px"></main>');
        await page.addStyleTag({content: text('.css')});
        await page.addScriptTag({content: text('.js')});
        const metrics = await page.evaluate(([name, count]) => window.benchmark.run(name, count), [scenario, size]);
        if (errors.length) throw Error(errors[0]);
        console.log(JSON.stringify({scenario, size, http, metrics}));
        if (metrics.some(row => row.ms >= 5000 || row.calls >= 30)) process.exitCode = 1;
    } finally {
        await page.close();
    }
}

try {
    const revision = cwd => execFileSync('git', ['rev-parse', '--short', 'HEAD'], {cwd, encoding: 'utf8'}).trim();
    console.log(JSON.stringify({operation: 'vfs-ui.benchmark', version: revision('.'), core: revision('libraries/vfs-core'), library: process.env.NESTOS_VFS_UI_SOURCE ? 'external' : revision(root),
        browser: chrome.version(), bundleHash, load: loadavg(), size, burst: 500}));
    for (const scenario of values.scenario === 'all' ? scenarios : [values.scenario]) await trial(scenario);
} finally {
    await chrome.close();
}
