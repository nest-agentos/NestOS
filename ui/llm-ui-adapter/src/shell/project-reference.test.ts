import {expect, it, vi} from 'vitest';
import {projectReference} from './project-reference';

const item = {id: 'stable', revision: 2, file: {id: 'asset', name: '../../a b.png'}};
const images = {read: async () => new Blob([new Uint8Array([0, 255])])};

it('saves exact bytes with a stable single-component name and surfaces write errors', async () => {
    const signal = new AbortController().signal;
    const write = vi.fn(async (name: string, _bytes: ArrayBuffer, _signal: AbortSignal) => './' + name)
        .mockRejectedValueOnce(Object.assign(new Error('Denied'), {code: 'EACCES'}));
    const port = projectReference({saveProjectAttachment: write}, images)!;
    await expect(port.save(item, signal)).rejects.toThrow('Denied');
    expect(write).toHaveBeenCalledTimes(1);
    const path = await port.save(item, signal);
    const [name, bytes] = write.mock.calls[0];
    expect(write.mock.calls[1][0]).toBe(name);
    expect(name).toMatch(/^[\w-]+\.png$/);
    expect(path).toBe('./' + name);
    expect([...new Uint8Array(bytes)]).toEqual([0, 255]);
});

it('requires a writable project and stops if hidden during asset read', async () => {
    const saveProjectAttachment = vi.fn(), controller = new AbortController();
    expect(projectReference({}, images)).toBeUndefined();
    expect(projectReference({saveProjectAttachment, readOnly: true}, images)).toBeUndefined();
    const pending = projectReference({saveProjectAttachment}, images)!.save(item, controller.signal);
    controller.abort();
    await expect(pending).rejects.toHaveProperty('name', 'AbortError');
    expect(saveProjectAttachment).not.toHaveBeenCalled();
});
