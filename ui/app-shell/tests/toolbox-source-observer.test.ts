import {expect, it, vi} from 'vitest';
import {createFileSystemView, createVFS, MemoryBackend} from '@nestos/vfs-core';
import {observeToolboxFiles} from '../src/toolbox/source-observer';

it('relocates a drawer once with source-relative paths and stops observing on release', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    const view = createFileSystemView({viewId: 'toolbox', mounts: [{mountId: 'agents', at: '/agents', fs, access: 'rw'}]});
    const refresh = vi.fn(), relocate = vi.fn(async () => {});
    const stop = observeToolboxFiles(view, {relocate}, refresh);
    try {
        await fs.driver.createFile({parentPath: '/', name: 'before.agent', content: ''});
        expect(refresh).toHaveBeenCalledOnce();
        await fs.driver.rename('/before.agent', 'after.agent');
        expect(relocate).toHaveBeenCalledOnce();
        expect(relocate).toHaveBeenCalledWith('agents', [{oldPath: '/before.agent', newPath: '/after.agent'}]);
        await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
        stop();
        await fs.driver.rename('/after.agent', 'next.agent');
        expect(relocate).toHaveBeenCalledOnce();
    } finally {stop(); await view.dispose(); await manager.dispose();}
});
