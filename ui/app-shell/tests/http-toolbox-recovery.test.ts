// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createCertificates, loadCertificates, startHost} from '@nestos/node-host/http';
import {createNestosAppBusClient, HttpViewClient, overlayAppBusBackend} from '@nestos/app-transport/http';
import {randomUUID} from '@nestos/common';
import {authenticatedFetch} from '../../../apps/http-app/tests/tls-fixture';
import {ViewRecovery} from '../../../apps/http-app/src/client/view-recovery';
import {WORKSPACES} from '../../../apps/web-app/src/config/modules';
import {createBrowserUI} from '../../../apps/web-app/src/ui';
import type {AppRecoveryState} from '../src/workbench/recovery';

const releases: Array<() => unknown> = [];
afterEach(async () => {for (const close of releases.splice(0).reverse()) await close(); vi.unstubAllGlobals();});

async function fixture(route = 'toolbox/' + encodeURIComponent('/connections/recovery-connection')) {
    vi.stubGlobal('crypto', webcrypto);
    vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}));
    vi.stubGlobal('ResizeObserver', class {observe() {} disconnect() {} unobserve() {}});
    const {initApp} = await import('../src/bootstrap');
    const html = new DOMParser().parseFromString(await readFile('../../apps/web-app/index.html', 'utf8'), 'text/html');
    document.body.replaceWith(document.importNode(html.body, true));
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-toolbox-recovery-')); releases.push(() => rm(directory, {recursive: true, force: true}));
    const certificates = path.join(directory, 'certs'); await createCertificates(certificates, ['127.0.0.1']);
    const options = {root: path.join(directory, 'data'), sidecar: path.join(directory, 'meta'), authDir: path.join(directory, 'auth'),
        auditFile: path.join(directory, 'audit.jsonl'), certificates: await loadCertificates(certificates), staticDir: directory, host: '127.0.0.1', port: 0, backlog: 32};
    let host = await startHost(options); options.port = (host.server.address() as {port: number}).port; releases.push(() => host.close());
    const auth = await authenticatedFetch(certificates); releases.push(() => auth.close());
    const origin = `https://127.0.0.1:${options.port}/api/application`;
    const seed = new HttpViewClient('seed', origin, auth.fetcher); releases.push(() => seed.close());
    const root = await seed.start();
    await root.services.agentService.saveProvider({id: 'recovery-provider', name: 'Recovery provider', implementation: 'openai-compatible', baseURL: 'https://example.invalid', models: [{id: 'm', name: 'Model'}]});
    await root.services.agentService.saveConnection({id: 'recovery-connection', name: 'Recovery connection', providerId: 'recovery-provider', tiers: {optimal: 'm'}});
    history.replaceState({}, '', '/#/' + route);
    const roomClient = (backend: typeof root.backend, fetcher: typeof fetch = auth.fetcher) => {
        const bus = createNestosAppBusClient({baseUrl: new URL(origin).origin, fetcher});
        releases.push(() => bus.close());
        return overlayAppBusBackend(backend, bus, backend.events);
    };
    const open = async (recovery?: AppRecoveryState, recoverRooms?: typeof fetch) => {
        const client = new HttpViewClient('toolbox', origin, auth.fetcher); releases.push(() => client.close());
        const opened = await client.start();
        const backend = recoverRooms ? roomClient(opened.backend, recoverRooms) : opened.backend;
        const app = await initApp({...opened, backend, recovery, workspaces: WORKSPACES, defaultSlug: 'start', startPage: true, ui: createBrowserUI(opened.flowLibrary)});
        app.onDestroy(() => client.close(), 'sources'); releases.push(() => app.destroy()); return app;
    };
    return {open, roomClient: () => roomClient(root.backend), fetcher: auth.fetcher,
        pricing: () => root.services.llmDriver.getPricingConfig?.(), restart: async () => {await seed.close(); await host.close(); host = await startHost(options);}};
}

it('exposes the reviewed vendor price catalog through the HTTP connection service', async () => {
    const f = await fixture();
    expect(f.pricing()?.reference_catalog?.providers.deepseek.sourceUrl).toBe('https://api-docs.deepseek.com/quick_start/pricing/');
    expect(f.pricing()?.reference_catalog?.providers.deepseek.models.length).toBeGreaterThan(0);
});

it('recovers model defaults settings and their eventless selection after restarting the HTTPS host', async () => {
    const f = await fixture('settings/model-defaults'), app = await f.open();
    await vi.waitFor(() => expect(document.querySelector('[data-default-operation=chat]')).not.toBeNull());
    document.querySelector<HTMLSelectElement>('[data-default-operation=chat]')!.value = 'recovery-connection';
    expect(document.querySelector<HTMLSelectElement>('[data-default-operation=chat]')!.value).toBe('recovery-connection');
    const recovery = new ViewRecovery(app, state => f.open(state));
    await f.restart(); await expect(recovery.recover()).resolves.toBeUndefined();
    expect(document.querySelector<HTMLSelectElement>('[data-default-operation=chat]')!.value).toBe('recovery-connection');
    expect(document.querySelector('[data-default-selection=chat] [data-model-config]')?.getAttribute('data-model-config')).toBe('/connections/recovery-connection');
    await recovery.close();
});

it('recovers a toolbox connection deep link and its unsaved name after restarting the HTTPS host', async () => {
    const f = await fixture(), app = await f.open();
    await vi.waitFor(() => expect(document.querySelector('#connection-form [name=name]')).not.toBeNull());
    document.querySelector<HTMLInputElement>('#connection-form [name=name]')!.value = 'Unsent connection edit';
    const recovery = new ViewRecovery(app, state => f.open(state));
    await f.restart();
    expect(document.querySelector<HTMLInputElement>('#connection-form [name=name]')!.value).toBe('Unsent connection edit');
    await expect(recovery.recover()).resolves.toBeUndefined();
    expect(document.querySelector<HTMLInputElement>('#connection-form [name=name]')!.value).toBe('Unsent connection edit');
    expect(() => recovery.current.captureRecovery()).not.toThrow();
    await recovery.close();
});

it('recovers clean appearance settings and preserves an unapplied language selection after an HTTPS restart', async () => {
    const f = await fixture('settings/appearance'), app = await f.open();
    const select = () => document.querySelector<HTMLSelectElement>('#appearance-language')!;
    await vi.waitFor(() => expect(select(), JSON.stringify({hash: location.hash,
        alert: document.querySelector('#settings-workspace [role=alert]')?.textContent,
        active: document.querySelector('.workspace-view.active')?.id})).not.toBeNull());
    const language = select().value, recovery = new ViewRecovery(app, state => f.open(state));
    select().focus();
    await f.restart();
    await expect(recovery.recover()).resolves.toBeUndefined();
    expect(select().value).toBe(language);
    select().value = language === 'en' ? 'zh-CN' : 'en';
    const draft = select().value, previous = select();
    await f.restart();
    await expect(recovery.recover()).resolves.toBeUndefined();
    expect(select()).not.toBe(previous);
    expect(select().value).toBe(draft);
    expect(document.querySelector<HTMLButtonElement>('.st-appearance__language button')?.disabled).toBe(false);
    await recovery.close();
});

it('opens swarm recovery on demand in the settings workbench over HTTPS', async () => {
    const f = await fixture('settings/recovery'), seed = f.roomClient();
    const projects = await seed.roomRecovery!({kind: 'projects', operationId: randomUUID()});
    if (projects.kind !== 'projects' || !projects.projects.length) throw new Error('Missing project');
    const projectId = projects.projects[0].id, roomId = randomUUID();
    const scope = () => ({projectId, roomId, operationId: randomUUID()});
    const original = await seed.changeRoom!({...scope(), kind: 'save', revision: 0, settings: {
        title: 'Recovery example', rules: 'Original group rules', maxTurns: 5, tokenBudget: 32000,
        members: [{alias: 'reader', instructions: '', target: {kind: 'connection', id: 'recovery-connection'}}],
    }});
    await seed.changeRoom!({...scope(), kind: 'save', revision: original.revision, settings: {...original.settings, rules: 'Edited group rules'}});
    const calls: string[] = [];
    await f.open(undefined, (input, init) => {
        calls.push(new URL(String(input)).pathname);
        return f.fetcher(input, init);
    });
    const host = () => document.querySelector<HTMLElement>('[data-room-recovery]')!;
    await vi.waitFor(() => expect(host()).not.toBeNull());
    expect(calls.filter(route => route.endsWith('/rooms.recovery'))).toHaveLength(0);
    const started = performance.now();
    host().querySelector('details')!.open = true;
    await selectRecoveryValue(host(), 'project', projectId);
    await selectRecoveryValue(host(), 'room', roomId);
    await selectRecoveryValue(host(), 'version', `revision-${original.revision}`);
    await vi.waitFor(() => expect(host().querySelector('table')?.textContent).toContain('Original group rules'));
    const durationMs = performance.now() - started;
    const reads = calls.filter(route => route.endsWith('/rooms.recovery'));
    expect(reads).toHaveLength(4);
    expect(durationMs).toBeLessThan(5_000);
    console.info('[RoomRecoveryPerformance]', {durationMs: Math.round(durationMs), logicalReads: 4, recoveryHttpRequests: reads.length,
        rooms: 1, versions: 1, section: 'cold', host: 'warm', storage: 'sqlite', background: 'workbench'});
}, 15_000);

async function selectRecoveryValue(host: HTMLElement, name: string, value: string): Promise<void> {
    const select = host.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!;
    await vi.waitFor(() => expect([...select.options].some(option => option.value === value)).toBe(true));
    select.value = value;
    select.dispatchEvent(new Event('change', {bubbles: true}));
}
