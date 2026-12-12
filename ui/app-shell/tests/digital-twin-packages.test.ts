import {expect, it, vi} from 'vitest';
import {lazyScannerPackages} from '../src/digital-twin/lazy-packages';
import {cleanupGroup} from '../src/lifecycle/cleanup-group';

it('releases a late toolbox view without reading or switching packages after shutdown', async () => {
    const list = vi.fn(), switchVersion = vi.fn(), unsubscribe = vi.fn(), dispose = vi.fn();
    const toolbox = {resources: {toolPackages: {list, switchVersion, onChange: () => unsubscribe}}, dispose};
    let resolve!: (view: typeof toolbox) => void;
    const pending = new Promise<typeof toolbox>(done => {resolve = done;});
    const toolboxView = vi.fn(() => pending), lifetime = cleanupGroup(() => false);
    const packages = lazyScannerPackages({toolboxView} as unknown as Parameters<typeof lazyScannerPackages>[0], lifetime.own);
    const read = expect(packages.list()).rejects.toMatchObject({code: 'EIO'});
    await Promise.resolve();
    const closed = lifetime.close();
    resolve(toolbox);
    await Promise.all([read, closed]);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    await expect(packages.switchVersion!('id', '2', '1', 'operation')).rejects.toMatchObject({code: 'EIO'});
    expect(toolboxView).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
    expect(switchVersion).not.toHaveBeenCalled();
});

it('releases a failed subscription and shares one retry with the original operation identity', async () => {
    const failure = new Error('offline'), dispose = vi.fn(), unsubscribe = vi.fn();
    const onChange = vi.fn().mockImplementationOnce(() => {throw failure;}).mockReturnValue(unsubscribe);
    const list = vi.fn(async () => []), switchVersion = vi.fn();
    const toolboxView = vi.fn(async () => ({resources: {toolPackages: {list, switchVersion, onChange}}, dispose}));
    const lifetime = cleanupGroup(() => false);
    const packages = lazyScannerPackages({toolboxView} as unknown as Parameters<typeof lazyScannerPackages>[0], lifetime.own);
    await expect(packages.list()).rejects.toBe(failure);
    expect(dispose).toHaveBeenCalledOnce();
    await Promise.all([packages.list(), packages.switchVersion!('id', '2', '1', 'operation')]);
    expect(toolboxView).toHaveBeenCalledTimes(2);
    expect(switchVersion).toHaveBeenCalledExactlyOnceWith('id', '2', '1', 'operation');
    await lifetime.close();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledTimes(2);
});
