import {afterEach, expect, it, vi} from 'vitest';
import {createNestosAppBusClient} from '@nestos/app-transport/http';
import {readPageStartup} from '@nestos/app-transport/http/startup';

afterEach(() => { vi.useRealTimers(); });

it('accepts a slow settings response past the old startup deadline', async () => {
    vi.useFakeTimers();
    const request = {documents: ['theme'], eventBaseline: true};
    const bus = createNestosAppBusClient({fetcher: (_, init) => new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        setTimeout(() => resolve(Response.json({request})), 29_999);
    })});
    const page = readPageStartup(bus, 'settings', request, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(29_999);
    await expect(page).resolves.toMatchObject({request});
});

it('allows 30 seconds each for a single UI write and its receipt lookup', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const bus = createNestosAppBusClient({fetcher: (url, init) => new Promise((_, reject) => {
        calls.push(init?.method + ' ' + new URL(String(url)).pathname);
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })});
    const operationId = 'd11f28b4-e298-4be0-91bd-f8fa13a90ba1';
    const result = bus.command('uiDocuments.write', {documents: {}}, {operationId});
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toEqual(['POST /api/v1/bus/command/uiDocuments.write']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toEqual(['POST /api/v1/bus/command/uiDocuments.write', 'GET /api/v1/operations/' + operationId]);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({operationId, status: 'unknown'});
});
