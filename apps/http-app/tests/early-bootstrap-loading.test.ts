// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {RpcPeer} from '@nestos/app-transport/application';
import {RPC_VERSION, SnapshotCache, readPageStartup} from '@nestos/app-transport/http/startup';
import {createNestosAppBusClient} from '@nestos/app-transport/http';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
    for (const release of cleanup.splice(0).reverse()) await release();
    vi.doUnmock('../src/client/live-connection'); vi.resetModules(); vi.unstubAllGlobals(); sessionStorage.clear();
});

async function blockedClient() {
    let unblock!: () => void;
    const blocked = new Promise<void>(resolve => {unblock = resolve;});
    vi.doMock('../src/client/live-connection', async () => {
        await blocked; return vi.importActual('../src/client/live-connection');
    });
    const server = new RpcPeer('server', async () => ({})); cleanup.push(() => server.close());
    const packet = await server.bootstrap({services:{projects:{}}, backend:{}, marker:'early'}), kinds: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, init?: RequestInit) => {
        if (String(_url) === '/api/identity') {kinds.push('identity'); return Response.json({userId:'admin'});}
        if (new URL(String(_url), location.origin).pathname.startsWith('/api/v1/bus/pages/')) {
            kinds.push('page');
            const read = new URL(String(_url), location.origin).searchParams.get('read');
            expect(new Headers(init?.headers).get('X-NestOS-User')).toBe('admin');
            return Response.json({request: JSON.parse(read!), documents: {value: {}}});
        }
        if (!init?.method) {kinds.push('events'); return new Response(new ReadableStream());}
        const body = JSON.parse(String(init.body)); kinds.push(body.kind);
        expect(new Headers(init.headers).get('X-NestOS-User')).toBe('admin');
        return Response.json(body.kind === 'bootstrap' ? packet : {});
    }));
    const {connectApplication} = await import('../src/client/application-connection');
    const connection = connectApplication(); void connection.ready.catch(() => {});
    cleanup.push(() => connection.close()); cleanup.push(unblock);
    return {connection, kinds, unblock};
}

it('sends authenticated bootstrap while the RPC module remains blocked', async () => {
    const fixture = await blockedClient();
    await vi.waitFor(() => expect(fixture.kinds).toEqual(['identity','page','bootstrap']));
    fixture.unblock(); expect(await fixture.connection.ready).toMatchObject({marker:'early', initialRead: {documents: {value: {theme: undefined}}}});
    expect(fixture.kinds.filter(kind => kind === 'bootstrap')).toHaveLength(1);
    expect(fixture.kinds.filter(kind => kind === 'events')).toHaveLength(1);
});

it('releases a prepared view when loading is cancelled and never adopts it later', async () => {
    const fixture = await blockedClient();
    await vi.waitFor(() => expect(fixture.kinds).toContain('bootstrap'));
    await fixture.connection.close(); expect(fixture.kinds).toEqual(['identity','page','bootstrap','close']);
    fixture.unblock(); await expect(fixture.connection.ready).rejects.toMatchObject({name:'AbortError'});
    expect(fixture.kinds).not.toContain('events');
});

it('pins a cached identity hint and clears it if the certificate user changes', async () => {
    const {authenticatedStartupFetch} = await import('../src/client/application-connection');
    const {authenticatedUserHint, rememberAuthenticatedUser} = await import('../src/client/identity');
    const pin = vi.fn(), fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({}, {status: 403}));
    vi.stubGlobal('fetch', fetcher);
    rememberAuthenticatedUser('admin');
    await authenticatedStartupFetch(pin, authenticatedUserHint())('/api/application');
    expect(pin).not.toHaveBeenCalled();
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get('X-NestOS-User')).toBe('admin');
    expect(authenticatedUserHint()).toBeUndefined();
});

it('rejects a concurrent page or bootstrap response authenticated as a different user', async () => {
    const {authenticatedStartupFetch} = await import('../src/client/application-connection');
    const respond: Array<(response: Response) => void> = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => respond.push(resolve))));
    const pin = vi.fn(), fetcher = authenticatedStartupFetch(pin);
    const page = fetcher('/api/v1/bus/pages/kanban');
    const bootstrap = fetcher('/api/application');
    respond[0](Response.json({}, {headers: {'X-NestOS-Authenticated-User': 'admin'}}));
    await page;
    respond[1](Response.json({}, {headers: {'X-NestOS-Authenticated-User': 'other'}}));
    await expect(bootstrap).rejects.toMatchObject({code: 'STARTUP_USER_CHANGED'});
    expect(pin).toHaveBeenCalledExactlyOnceWith('admin');
});

it('retries a proxy interruption through AppBus with the same request ID and one page selector', async () => {
    const selector = {documents: ['theme'], eventBaseline: true};
    const calls: Array<{id: string | null; url: string}> = [];
    const bus = createNestosAppBusClient({fetcher: async (input, init) => {
        expect(init?.method).toBe('GET');
        calls.push({id: new Headers(init?.headers).get('x-request-id'), url: String(input)});
        if (calls.length === 1) return new Response('<h1>Gateway unavailable</h1>', {status: 503, headers: {'Retry-After': '0'}});
        return Response.json({request: selector, documents: {value: {}}});
    }});
    try {
        const result = await readPageStartup(bus, 'start', selector, new AbortController().signal);
        expect(result.documents?.value).toHaveProperty('theme', undefined);
        expect(calls).toHaveLength(2);
        expect(calls[0].id).toEqual(expect.any(String));
        expect(calls[0]).toEqual(calls[1]);
    } finally {await bus.close();}
});

it('reuses the authenticated snapshot cache on a native deep link without an identity round trip', async () => {
    const server = new RpcPeer('server', async () => ({}));
    const raw = await server.bootstrap({services: {projects: {}}, backend: {}, marker: 'cached'.repeat(300)});
    const cache = new SnapshotCache(), seed = await cache.pack(raw as never, []);
    const {rememberAuthenticatedUser} = await import('../src/client/identity');
    rememberAuthenticatedUser('admin');
    sessionStorage.setItem(`mindos.snapshot-cache.v${RPC_VERSION}:admin`, JSON.stringify(seed.cache));
    history.replaceState(null, '', '#/workbench/' + encodeURIComponent('/folder:x1/@harness/codex/native'));
    const requests: string[] = [];
    try {
        vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body));
            requests.push(body.kind);
            expect(url).toBe('/api/application');
            expect(new Headers(init?.headers).get('X-NestOS-User')).toBe('admin');
            if (body.kind === 'close') return Response.json({});
            expect(body.knownSnapshots).toEqual(Object.keys(seed.cache));
            return Response.json(await cache.pack(raw as never, body.knownSnapshots), {headers: {'X-NestOS-Authenticated-User': 'admin'}});
        }));
        const {connectApplication} = await import('../src/client/application-connection');
        const connection = connectApplication();
        try {expect(await connection.ready).toMatchObject({marker: 'cached'.repeat(300)});}
        finally {await connection.close();}
        expect(requests).toEqual(['bootstrap', 'close']);
    } finally {history.replaceState(null, '', '/'); await server.close();}
});
