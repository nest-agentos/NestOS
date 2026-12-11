import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join, resolve} from 'node:path';
import {build, type Rollup} from 'vite';

type Request = (route: string) => Promise<{status: number; data: unknown}>;

export async function verifyCodeMcpBrowser(binary: string, work: string, admin: Request) {
    const script = await bundle(work), profile = join(work, 'chrome');
    const counts = {page: 0, script: 0, settings: 0, audit: 0};
    const server = createServer((request, response) => {
        if (request.url === '/') {
            counts.page++; response.setHeader('content-type', 'text/html');
            return response.end('<!doctype html><main></main><script type="module" src="/editor.js"></script>');
        }
        if (request.url === '/editor.js') {counts.script++; response.setHeader('content-type', 'text/javascript'); return response.end(script);}
        if (!request.url?.startsWith('/api/settings/codemcp')) {response.statusCode = 404; return response.end();}
        const path = request.url.slice('/api/settings/codemcp'.length);
        if (path.startsWith('/audit')) counts.audit++; else counts.settings++;
        void admin(path).then(({status, data}) => {response.writeHead(status, {'content-type': 'application/json'}); response.end(JSON.stringify(data));}, () => response.destroy());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as {port: number}).port;
    const browser = spawn(binary, ['--headless', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run',
        '--remote-debugging-port=0', '--user-data-dir=' + profile, `http://127.0.0.1:${port}/`], {stdio: 'ignore'});
    try {return {...await readBrowser(profile), counts};}
    finally {
        if (browser.exitCode === null && browser.signalCode === null) {
            const exited = once(browser, 'exit');
            browser.kill();
            await exited;
        }
        await new Promise<void>(resolve => {server.close(() => resolve()); server.closeAllConnections();});
    }
}

async function bundle(work: string) {
    const entry = join(work, 'editor.mjs');
    const editor = resolve('../../ui/app-settings/src/editors/CodeMcpSettingsEditor.ts'), client = resolve('src/client/codemcp.ts');
    const audit = resolve('../../ui/app-settings/src/editors/CodeMcpAuditEditor.ts');
    await writeFile(entry, [
        'import {CodeMcpSettingsEditor} from ' + JSON.stringify(editor) + ';',
        'import {CodeMcpAuditEditor} from ' + JSON.stringify(audit) + ';',
        'import {codeMcpAdmin} from ' + JSON.stringify(client) + ';',
        'const main = document.querySelector("main");',
        'const editor = new CodeMcpSettingsEditor(main, codeMcpAdmin(), {readOnly:true});',
        'await editor.render();',
        'const projectsMs = performance.now();',
        'const start = performance.now();',
        'await editor.destroy();',
        'const log = new CodeMcpAuditEditor(main, codeMcpAdmin(), {readOnly:true});',
        'await log.render();',
        'if (main.querySelector("tbody tr")) document.body.dataset.result = JSON.stringify({projectsMs: Math.round(projectsMs), auditMs: Math.round(performance.now() - start)});',
    ].join('\n'));
    const output = await build({configFile: false, logLevel: 'error', build: {write: false, target: 'esnext', minify: false, lib: {entry, formats: ['es']}}}) as Rollup.RollupOutput[];
    const chunk = output[0].output[0];
    if (chunk.type !== 'chunk') throw new Error('Settings bundle is missing');
    return chunk.code;
}

async function readBrowser(profile: string) {
    const port = await waitFor(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const page = await waitFor(async () => {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`);
        const tabs = await response.json() as {type: string; webSocketDebuggerUrl: string}[];
        return tabs.find(tab => tab.type === 'page')?.webSocketDebuggerUrl;
    });
    const socket = new WebSocket(page);
    await new Promise<void>((resolve, reject) => {socket.addEventListener('open', () => resolve(), {once: true}); socket.addEventListener('error', reject, {once: true});});
    try {return JSON.parse(await waitFor(() => evaluate(socket)));}
    finally {socket.close();}
}

function evaluate(socket: WebSocket) {
    return new Promise<string | undefined>(resolve => {
        const id = Math.floor(Math.random() * 0x7fffffff);
        socket.addEventListener('message', ({data}) => {
            const response = JSON.parse(String(data));
            resolve(response.id === id ? response.result?.result?.value : undefined);
        }, {once: true});
        socket.send(JSON.stringify({id, method: 'Runtime.evaluate', params: {expression: 'document.body?.dataset.result', returnByValue: true}}));
    });
}

async function waitFor<T>(attempt: () => Promise<T | undefined>): Promise<T> {
    for (let index = 0; index < 200; index++) {
        const result = await attempt().catch(() => undefined);
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('CodeMCP browser fixture timed out');
}
