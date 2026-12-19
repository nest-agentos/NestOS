// @vitest-environment jsdom
import {afterEach, beforeAll, expect, it, vi} from 'vitest';
import {ensureLocaleDomain} from '@nestos/common';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {DigitalTwinService} from '@nestos/app-core';
import {createTwinWindows} from '../src/digital-twin';
import {initialReadRequest} from '../src/lifecycle/startup-read';
import type {StartupReadResult} from '@nestos/app-contracts/services';
import {ASSISTANT_ADD_EVENT} from '../src/navigation/assistant-actions';
import {cleanupGroup} from '../src/lifecycle/cleanup-group';
beforeAll(() => ensureLocaleDomain('twin'));
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {for (const close of cleanup.splice(0).reverse()) await close(); document.body.replaceChildren(); vi.restoreAllMocks();});
async function fixture(startup?: 'overview' | 'profile' | 'denied' | 'unobserved') {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}); cleanup.push(() => manager.dispose());
    const service = new DigitalTwinService({fs: await manager.openFileSystem('/'), reader: {sessions: async () => [], read: async spec => ({text: 'Text', hash: 'hash', nativeIdentity: spec.target})},
        extractor: {run: vi.fn(), cleanup: vi.fn(), cancel: vi.fn()}, deleteSession: vi.fn()}); cleanup.push(() => service.dispose());
    for (let index = 0; index < 45; index++) await service.addSource({kind: 'file', target: `file-${index}.md`, label: `Target ${index}`}, 'model');
    const read = vi.spyOn(service, 'readView'), full = vi.spyOn(service, 'snapshot'), connections = vi.fn(async () => []);
    const targets = vi.spyOn(service, 'scannerTargets'), tools = vi.spyOn(service, 'collectionTools');
    const sidebar = document.createElement('aside'), editor = document.createElement('main'); document.body.append(sidebar, editor);
    const unsubscribe = vi.fn(), dispose = vi.fn(), onChange = vi.fn(() => unsubscribe);
    const list = vi.fn(async () => [{id: 'fixture', version: '1.1.0', status: 'registered', activationId: 'upgrade',
        runningVersions: [{version: '1.0.0', count: 2}], tools: [{id: 'fixture.collect', version: '1'}]}]);
    const toolboxView = vi.fn(async () => ({resources: {toolPackages: {list, onChange}}, dispose}));
    const lifetime = cleanupGroup(() => false);
    const ports = {agentService: {getConnections: connections}, projects: {list: async () => []}, digitalTwin: service};
    const initialRead: StartupReadResult | undefined = startup && {
        request: initialReadRequest({slug: 'twin', resource: startup === 'profile' ? '/profile' : '/overview'}),
        eventBaseline: startup === 'unobserved' ? undefined : {value: {streamId: 'events', sequence: 1}},
        twin: startup === 'denied' ? {code: 'EACCES'} : {value: await service.readView({page: 'overview', includeWorkspaces: true})},
    };
    read.mockClear();
    const spaces = vi.spyOn(service, 'workspaces'), observe = vi.spyOn(service, 'onChange');
    const pages = createTwinWindows({sidebar, editor, initialResource: '/overview', selected() {}, initialRead, sharedEvents: !!startup},
        ports as unknown as Parameters<typeof createTwinWindows>[1], {toolboxView} as unknown as Parameters<typeof createTwinWindows>[2], lifetime.own);
    lifetime.own(pages.dispose);
    cleanup.push(lifetime.close);
    return {pages, sidebar, editor, read, full, connections, targets, tools, service, toolboxView, onChange, dispose, unsubscribe, lifetime, spaces, observe};
}
it('uses a matching twin bootstrap exactly once and refreshes via the shared application feed', async () => {
    const f = await fixture('overview');
    await f.pages.workbench.start();
    expect(f.editor.querySelector('[data-twin-workspace]')).not.toBeNull();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.spaces).not.toHaveBeenCalled();
    expect(f.observe).not.toHaveBeenCalled();
    f.pages.workbench.invalidateFromEvents?.({type: 'scanner.changed'});
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({page: 'overview', includeWorkspaces: true})));
    expect(f.spaces).not.toHaveBeenCalled();
});
it.each(['profile', 'denied', 'unobserved'] as const)('falls back to the authorized view on %s bootstrap', async state => {
    const f = await fixture(state);
    await f.pages.workbench.start();
    expect(f.read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({page: 'overview', includeWorkspaces: true}));
    expect(f.spaces).not.toHaveBeenCalled();
});
it('reads the workspace picker separately for a legacy view that omits it', async () => {
    const f = await fixture();
    const legacy = await f.service.readView({page: 'overview'});
    expect(legacy).not.toHaveProperty('workspaces');
    f.read.mockClear().mockResolvedValueOnce(legacy);
    await f.pages.workbench.start();
    expect(f.read).toHaveBeenCalledOnce();
    expect(f.spaces).toHaveBeenCalledOnce();
    expect(f.editor.querySelector('[data-twin-workspace]')).not.toBeNull();
});
it('only selects startup views belonging to the default workspace', () => {
    const startup = (resource?: string) => initialReadRequest({slug: 'twin', resource}).twin;
    expect(startup()).toEqual({page: 'overview'});
    expect(startup('/runs/run%201')).toEqual({page: 'runs', runId: 'run 1'});
    expect(startup('/workspace/other/profile')).toBeUndefined();
    expect(startup('/sources/plans')).toBeUndefined();
    expect(startup('/runs/%ZZ')).toBeUndefined();
});
it('adds a workspace-scoped page shortcut without navigating or re-reading the page', async () => {
    const f = await fixture(); await f.pages.workbench.start();
    const shortcut = vi.fn();
    document.addEventListener(ASSISTANT_ADD_EVENT, shortcut);
    try {
        f.sidebar.querySelector<HTMLButtonElement>('[data-item-id="/profile"] [data-action=item-menu]')!.click();
        const action = '.vfs-context-menu [data-action=assistant-add-shortcut]';
        await vi.waitFor(() => expect(document.querySelector(action)).not.toBeNull());
        document.querySelector<HTMLElement>(action)!.click();
        await vi.waitFor(() => expect(shortcut).toHaveBeenCalledOnce());
        expect(shortcut.mock.calls[0][0].detail.target).toEqual({kind: 'resource', workspace: 'twin', resource: '/workspace/personal/profile'});
        expect(f.read).toHaveBeenCalledOnce();
    } finally {document.removeEventListener(ASSISTANT_ADD_EVENT, shortcut);}
});
it('loads a deep page once and avoids scanner configuration/history on overview', async () => {
    const f = await fixture(); await f.pages.workbench.start();
    expect(f.observe.mock.invocationCallOrder[0]).toBeLessThan(f.read.mock.invocationCallOrder[0]);
    expect(f.spaces).not.toHaveBeenCalled();
    expect(f.read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({page: 'overview'}));
    expect(f.toolboxView).not.toHaveBeenCalled(); expect(f.full).not.toHaveBeenCalled(); expect(f.connections).not.toHaveBeenCalled(); expect(f.targets).not.toHaveBeenCalled(); expect(f.tools).not.toHaveBeenCalled();
    await f.pages.workbench.openResource('/overview'); expect(f.read).toHaveBeenCalledOnce();
    expect(f.editor.querySelector('.twin [data-form=scanPlan]')).toBeNull();
});
it('reads the next source page and searches beyond the loaded page without changing stored source IDs', async () => {
    const f = await fixture(); await f.pages.workbench.start(); await f.pages.workbench.openResource('/sources/sources');
    const active = () => f.editor.querySelector<HTMLElement>('.workbench-tabs__panel:not([hidden])')!;
    const rows = () => active().querySelectorAll('[data-server-page] [data-scan-row]');
    expect(rows()).toHaveLength(20);
    active().querySelector<HTMLButtonElement>('[data-server-page] [data-view-page=next]')!.click();
    await vi.waitFor(() => expect(f.read).toHaveBeenLastCalledWith(expect.objectContaining({offset: 20})));
    await vi.waitFor(() => expect(active().textContent).toContain('Target 39'));
    const input = active().querySelector<HTMLInputElement>('[data-server-page] [data-scan-filter=query]')!;
    input.value = 'Target 44'; input.dispatchEvent(new Event('input', {bubbles: true}));
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(active().textContent).toContain('Target 44');
    expect(active().querySelector<HTMLButtonElement>('[data-server-page] [data-view-page=next]')!.disabled).toBe(true);
    expect(active().querySelector<HTMLInputElement>('[data-server-page] [data-scan-filter=query]')!.value).toBe('Target 44');
    expect(f.full).not.toHaveBeenCalled();
});

it('shares one lazy package subscription across scanner tabs and routes shortcuts to the selected workspace', async () => {
    const f = await fixture();
    f.tools.mockResolvedValue([{target: {kind: 'tool', id: 'fixture.collect', version: '1', digest: 'd'},
        name: 'Collector', description: '', source: 'plugin', parameters: {}}]);
    await f.service.configure({connectionId: 'model'}, (await f.service.getSettings()).revision);
    const scannerId = await f.service.saveScanRule(null, null, {name: 'Rule', include: ['project:Alpha'], exclude: [], intervalMinutes: 30, enabled: true});
    await f.pages.workbench.start();
    await f.pages.workbench.openResource('/sources/sources');
    await f.pages.workbench.openResource('/sources/plans');
    expect(f.toolboxView).toHaveBeenCalledOnce();
    expect(f.onChange).toHaveBeenCalledOnce();
    const active = f.editor.querySelector<HTMLElement>('.workbench-tabs__panel:not([hidden])')!;
    expect(active.textContent).toContain('2 个执行');
    const shortcut = vi.fn();
    document.addEventListener(ASSISTANT_ADD_EVENT, shortcut);
    try {
        active.querySelector<HTMLButtonElement>('[data-action=addShortcut]')!.click();
        expect(shortcut.mock.calls[0][0].detail).toMatchObject({title: 'Rule', target: {kind: 'scanner', workspaceId: 'personal', scannerId}});
    } finally {document.removeEventListener(ASSISTANT_ADD_EVENT, shortcut);}
    await f.lifetime.close();
    expect(f.unsubscribe).toHaveBeenCalledOnce();
    expect(f.dispose).toHaveBeenCalledOnce();
});
