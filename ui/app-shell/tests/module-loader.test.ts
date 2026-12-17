import {expect, it, vi} from 'vitest';
import {moduleLoader} from '../src/lifecycle/module-loader';

it('shares the warm-up request and retries a failed import on activation', async () => {
    const code = {create: () => ({})};
    const load = vi.fn(async () => code).mockRejectedValueOnce(new Error('unavailable'));
    const resolve = moduleLoader(load);
    expect(load).not.toHaveBeenCalled();
    const first = resolve();
    expect(resolve()).toBe(first);
    await expect(first).rejects.toThrow('unavailable');
    expect(await resolve()).toBe(code);
    expect(await resolve()).toBe(code);
    expect(load).toHaveBeenCalledTimes(2);
});
