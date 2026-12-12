import { expect, it, vi } from 'vitest';
import { VFSHelpers } from '../../src/llm-management/device/vfs-helpers';

it('checks and writes the same path on the supplied view and propagates denied access', async () => {
    const fallback = { exists: vi.fn() };
    const helpers = new VFSHelpers({ driver: fallback } as never);
    const driver = { exists: vi.fn(async () => true), writeContent: vi.fn(), createFile: vi.fn() };
    const view = { driver } as never;
    const path = '/configs/model.json';
    await helpers.engineUpsert(path, '{}', view);
    expect(driver.exists).toHaveBeenCalledWith(path);
    expect(driver.writeContent).toHaveBeenCalledWith(path, '{}');
    const denied = Object.assign(new Error('Access denied'), { code: 'EACCES' });
    driver.exists.mockRejectedValueOnce(denied);
    await expect(helpers.engineUpsert(path, '{}', view)).rejects.toBe(denied);
    expect(fallback.exists).not.toHaveBeenCalled();
    expect(driver.writeContent).toHaveBeenCalledTimes(1);
    expect(driver.createFile).not.toHaveBeenCalled();
});

it('reads JSON and lists missing directories directly on the selected view', async () => {
    const driver = {
        exists: vi.fn(),
        readContent: vi.fn(async () => '{"version":3}'),
        getChildren: vi.fn().mockRejectedValue(Object.assign(new Error('Not found'), { code: 'ENOENT' })),
    };
    const helpers = new VFSHelpers({ driver: {} } as never);
    const view = { driver } as never;
    expect(await helpers.readJson('/version.json', view)).toEqual({ version: 3 });
    expect(await helpers.loadJsonFilesFromDir('/missing', view)).toEqual([]);
    expect(driver.readContent).toHaveBeenCalledWith('/version.json', { representation: 'bytes' });
    expect(driver.getChildren).toHaveBeenCalledWith('/missing', { fields: 'entry' });
    expect(driver.exists).not.toHaveBeenCalled();
});

it('keeps eight reads in flight despite a slow file and preserves directory order', async () => {
    const releases: Array<() => void> = [];
    const readContent = vi.fn((path: string) => new Promise<string>(resolve => {
        releases.push(() => resolve(JSON.stringify({ path })));
    }));
    const paths = Array.from({ length: 13 }, (_, i) => `/configs/${i}.json`);
    const driver = {
        getChildren: vi.fn(async () => paths.map(path => ({ path, name: path, type: 'file' }))),
        readContent,
    };
    const loading = new VFSHelpers({ driver } as never).loadJsonFilesFromDir('/configs');
    await vi.waitFor(() => expect(readContent).toHaveBeenCalledTimes(8));
    releases[7]();
    await vi.waitFor(() => expect(readContent).toHaveBeenCalledTimes(9));
    releases.slice(0, 7).reverse().forEach(release => release());
    await vi.waitFor(() => expect(readContent).toHaveBeenCalledTimes(13));
    releases.slice(8).reverse().forEach(release => release());
    expect(await loading).toEqual(paths.map(path => ({ path })));
});

it('lists a large configuration directory once and reads only matching files', async () => {
    const { createVFS, MemoryBackend } = await import('@nestos/vfs-core');
    const rootBackend = new MemoryBackend();
    const { manager } = await createVFS({ rootBackend });
    try {
        const fs = await manager.openFileSystem('/etc');
        const helpers = new VFSHelpers(fs);
        const body = new TextEncoder().encode('{"valid":true}');
        for (let i = 0; i < 4096; i++) {
            await rootBackend.write(`/etc/llm/${i}.${i % 4 === 0 ? 'json' : 'txt'}`, body);
        }
        const exists = vi.spyOn(fs.driver, 'exists');
        for (let run = 0; run < 2; run++) {
            manager.resetIOStats();
            expect(await helpers.loadJsonFilesFromDir('/llm')).toHaveLength(1024);
            expect(manager.ioStats).toMatchObject({ list: 1, read: 1024, write: 0 });
        }
        expect(exists).not.toHaveBeenCalled();
    } finally {
        await manager.dispose();
    }
});

it('skips unreadable, empty and invalid files while loading valid YAML and JSON', async () => {
    const files = ['good.yaml', 'broken.json', 'empty.yml', 'invalid.json', 'missing.json', 'good.json', 'ignored.txt'];
    const contents: Record<string, string> = {
        'good.yaml': 'id: yaml', 'broken.json': '{', 'empty.yml': '',
        'invalid.json': '{"other":true}', 'good.json': '{"id":"json"}',
    };
    const readContent = vi.fn(async (path: string) => {
        if (!(path in contents)) throw new Error('Read failed');
        return new TextEncoder().encode(contents[path]);
    });
    const driver = {
        getChildren: vi.fn(async () => files.map(name => ({ path: name, name, type: 'file' }))),
        readContent,
    };
    const validate = (value: unknown): value is { id: string } =>
        typeof value === 'object' && value !== null && 'id' in value;
    expect(await new VFSHelpers({ driver } as never).loadJsonFilesFromDir('/configs', undefined, validate))
        .toEqual([{ id: 'yaml' }, { id: 'json' }]);
    expect(readContent).toHaveBeenCalledTimes(6);
});
