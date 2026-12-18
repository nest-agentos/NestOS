import {afterEach, expect, it, vi} from 'vitest';
import {FSError, MemoryBackend} from '@nestos/vfs-core';
import {createApplicationRuntime} from '../../src/runtime/create-application-runtime';
import {createApplicationClient, openObservedToolbox, restrictApplicationFiles} from '../../src/host';
import {ToolboxInventory} from '../../src/configuration/toolbox-catalog';
import {subscribeToolboxSources, ToolboxResources} from '../../src/configuration/toolbox-resources';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    cleanup.push(() => runtime.dispose());
    const client = createApplicationClient(runtime);
    cleanup.push(() => client.close());
    const {backend} = restrictApplicationFiles(client, ['/etc', '/home/admin']);
    const agents = await runtime.vfs.openFileSystem('/home/admin/agents');
    const change = async (name: string) => {
        await agents.driver.createFile({parentPath: '/', name: name + '.md', content: ''});
        await backend.saveAgentProjectScope(name, {kind: 'all'});
    };
    return {backend: {...backend}, close: () => client.close(), change};
}

it('observes file and configuration changes before the first inventory read and releases both with the toolbox', async () => {
    const f = await fixture(), listener = vi.fn();
    const refresh = ToolboxInventory.prototype.refresh;
    const reads = vi.spyOn(ToolboxInventory.prototype, 'refresh').mockImplementationOnce(async function (this: ToolboxInventory) {
        await f.change('during');
        expect(listener).toHaveBeenCalledWith(expect.objectContaining({type: 'node:created'}));
        expect(listener).toHaveBeenCalledWith(undefined);
        return refresh.call(this);
    });
    const {observed, toolbox} = await openObservedToolbox(f.backend, listener);
    expect(observed).toBe(true);
    expect(reads).toHaveBeenCalledOnce();
    await Promise.all([toolbox.dispose(), toolbox.dispose()]);
    listener.mockClear();
    await f.change('after');
    expect(listener).not.toHaveBeenCalled();
});

it('does not echo catalog initialization and releases the observation on application close', async () => {
    const f = await fixture(), listener = vi.fn();
    const {toolbox} = await openObservedToolbox(f.backend, listener);
    expect(toolbox.initial.directories.length).toBeGreaterThan(1);
    expect(listener).not.toHaveBeenCalled();
    await f.close();
    await f.change('closed');
    expect(listener).not.toHaveBeenCalled();
});

it('releases source registrations after a failed initial read', async () => {
    const f = await fixture(), listener = vi.fn();
    const fail = new FSError('EIO', 'Read failed');
    vi.spyOn(ToolboxResources.prototype, 'navigation').mockRejectedValueOnce(fail);
    await expect(openObservedToolbox(f.backend, listener)).rejects.toBe(fail);
    listener.mockClear();
    await f.change('failure');
    expect(listener).not.toHaveBeenCalled();
});

it('releases file observation if registering configuration changes fails', async () => {
    const f = await fixture(), listener = vi.fn(), failure = new FSError('EIO', 'Unavailable');
    vi.spyOn(ToolboxResources.prototype, 'subscribe').mockImplementationOnce(() => {throw failure;});
    await expect(openObservedToolbox(f.backend, listener)).rejects.toBe(failure);
    await f.change('no-subscription');
    expect(listener).not.toHaveBeenCalled();
});

it('rolls back policy observation when the tool package change source rejects registration', async () => {
    const f = await fixture(), listener = vi.fn(), failure = new FSError('EIO', 'Package service unavailable');
    const toolbox = await f.backend.toolboxView();
    Object.defineProperty(toolbox.resources, 'toolPackages', {value: {onChange() {throw failure;}}});
    expect(() => toolbox.resources.subscribe(listener)).toThrow(failure);
    await f.change('partial');
    expect(listener).not.toHaveBeenCalled();
    await toolbox.dispose();
});

it('attempts every release once even if a source fails during cleanup', () => {
    const first = vi.fn(), second = vi.fn(() => {throw new Error('Closed');});
    const stop = subscribeToolboxSources(() => first, () => second);
    expect(stop).toThrow(AggregateError);
    stop();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
});

it('releases the observer if the client closes during a blocked initial read', async () => {
    const f = await fixture(), listener = vi.fn();
    let resume!: () => void, entered!: () => void;
    const blocked = new Promise<void>(resolve => {resume = resolve;});
    const reading = new Promise<void>(resolve => {entered = resolve;});
    vi.spyOn(ToolboxResources.prototype, 'navigation').mockImplementationOnce(async () => {
        entered();
        await blocked;
        return {directories: [], descriptions: new Map(), loadedDirectories: []};
    });
    const opening = openObservedToolbox(f.backend, listener);
    await reading;
    try {
        await f.close();
        await f.change('interrupted');
        expect(listener).not.toHaveBeenCalled();
    } finally {
        resume();
        await expect(opening).rejects.toMatchObject({code: 'ECAPABILITY'});
    }
});

it('honors replacement ports and never injects local listeners into a wrapper', async () => {
    const f = await fixture(), listener = vi.fn();
    const port = vi.fn(() => f.backend.toolboxView());
    const {observed, toolbox} = await openObservedToolbox({...f.backend, toolboxView: port}, listener);
    expect(observed).toBe(false);
    expect(port).toHaveBeenCalledExactlyOnceWith();
    await f.change('wrapped');
    expect(listener).not.toHaveBeenCalled();
    await toolbox.dispose();
    const deny = async () => {throw new FSError('EACCES', 'Denied');};
    await expect(openObservedToolbox({...f.backend, toolboxView: deny}, listener)).rejects.toMatchObject({code: 'EACCES'});
});
