import {afterEach, beforeEach, expect, it} from 'vitest';
import {createVFS, MemoryBackend, type IFileSystem, type IVFSManager} from '@nestos/vfs-core';
import {FlowEngine} from '../src/persistence/flow-engine';
import {PromptHistoryService} from '../src/services/prompt-history-service';
import {VFSEntityStore} from '../src/utils/vfs-entity-store';

let manager: IVFSManager;
let fs: IFileSystem;
beforeEach(async () => {
    ({manager} = await createVFS({rootBackend: new MemoryBackend()}));
    fs = await manager.openFileSystem('/workspace');
});
afterEach(async () => { await manager.dispose(); });

it('keeps flow references relative to the authorized view', async () => {
    const flows = new FlowEngine(fs);
    expect(await flows.findFile('draft.flow')).toBeNull();
    const file = await flows.createFile('draft.flow', 'draft');
    expect(await flows.findFile(file.name)).toEqual({name: file.name, nodeId: '/draft.flow'});
    await flows.deleteFile(file.nodeId);
    expect(await flows.findFile(file.name)).toBeNull();
});

it('persists new and existing history at the same virtual path', async () => {
    const history = new PromptHistoryService(fs);
    await history.add('first');
    await history.persistNow();
    await history.add('second');
    await history.dispose();
    const reloaded = new PromptHistoryService(fs);
    expect((await reloaded.getRecent()).map(entry => entry.text)).toEqual(['second', 'first']);
    await reloaded.dispose();
});

it('updates entity content and metadata and ignores deletion of a missing file', async () => {
    const store = new VFSEntityStore(new FlowEngine(fs), fs, {dir: '/items', icon: 'item', typeName: 'item'});
    const cache = await store.save({id: 'one', name: 'Old'}, []);
    const updated = await store.save({id: 'one', name: 'New'}, cache);
    const path = '/items/one.json';
    expect(JSON.parse(await fs.driver.readContent(path, {encoding: 'utf-8'}))).toEqual(updated[0]);
    expect((await fs.driver.getNode(path))?.metadata?.title).toBe('New');
    expect(await store.delete('one', updated)).toEqual([]);
    expect(await fs.driver.exists(path)).toBe(false);
    expect(await store.delete('one', [])).toEqual([]);
});
