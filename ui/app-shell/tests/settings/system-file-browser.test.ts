// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {createFileSystemSource, MemoryBackend, type IFileSystem} from '@nestos/vfs-core';
import type {VFSUIShell} from '@nestos/vfs-ui';
import {SystemFSExploreEditor, type FileBrowserConnector} from '../../../app-settings/src/editors/SystemFSExploreEditor';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
    document.body.replaceChildren();
});

function gate() {
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => {resume = resolve;});
    return {waiting, resume};
}

async function fixture(connect: FileBrowserConnector, delay?: Promise<void>) {
    const source = await createFileSystemSource({backend: new MemoryBackend(), viewId: 'workspace'});
    cleanup.push(() => source.dispose());
    await source.fs.driver.createFile({parentPath: '/', name: 'sample.md', content: 'Example'});
    const container = document.createElement('div'); document.body.append(container);
    const openWorkspace = vi.fn(async () => {await delay; return source.fs;});
    const service = {workspaces: [{name: 'notes'}], openWorkspace, vfs: {devices: {list: () => []}}};
    const page = new SystemFSExploreEditor(container, service as never, {} as never, connect);
    return {container, page, openWorkspace, fs: source.fs};
}

it('shares setup across renders and waits for editor shutdown before releasing the read-only view', async () => {
    const {waiting, resume} = gate(), order: string[] = [];
    const connect = vi.fn((browser: VFSUIShell, fs: IFileSystem) => {
        const destroy = browser.destroy.bind(browser);
        browser.destroy = () => {order.push('browser'); destroy();};
        return async () => {
            order.push('editor');
            await waiting;
            expect((await fs.capabilitiesAt('/workspaces/notes/sample.md')).readonly).toBe(true);
            order.push('released');
        };
    });
    const {container, page, openWorkspace, fs} = await fixture(connect);
    await Promise.all([page.init(container), page.render(), page.render()]);
    expect(openWorkspace).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
    const closing = page.destroy();
    expect(page.destroy()).toBe(closing);
    await vi.waitFor(() => expect(order).toEqual(['editor']));
    resume(); await closing;
    expect(order).toEqual(['editor', 'released', 'browser']);
    expect(container.children).toHaveLength(0);
    expect(await fs.driver.getNode('/sample.md')).toBeTruthy();
});

it('does not attach a browser if the page closes before workspace discovery finishes', async () => {
    const {waiting, resume} = gate(), connect = vi.fn(() => () => {});
    const {page, container} = await fixture(connect, waiting);
    const opening = page.init(container), closing = page.destroy();
    resume(); await Promise.all([opening, closing]);
    expect(connect).not.toHaveBeenCalled();
    expect(container.children).toHaveLength(0);
});

it('releases a failed mount and permits a fresh read-only browser on retry', async () => {
    const first = vi.fn();
    const connect = vi.fn<FileBrowserConnector>(() => () => {}).mockImplementationOnce(browser => {
        const destroy = browser.destroy.bind(browser);
        browser.destroy = () => {first(); destroy();};
        throw new Error('editor unavailable');
    });
    const {page, container} = await fixture(connect);
    await expect(page.init(container)).rejects.toThrow('editor unavailable');
    expect(first).toHaveBeenCalledOnce();
    await page.render();
    expect(connect).toHaveBeenCalledTimes(2);
    await page.destroy();
});
