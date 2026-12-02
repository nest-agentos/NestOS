import {afterEach, expect, it, vi} from 'vitest';
import {RpcPeer} from '@nestos/app-transport/application';
import {HttpViewClient} from '@nestos/app-transport/http';

const releases: Array<() => Promise<void>> = [];
afterEach(async () => {
    await Promise.all(releases.splice(0).map(release => release()));
    vi.useRealTimers(); vi.restoreAllMocks();
});

async function connection(mode: 'eof' | 'headers' | 'open' | 'silent', head?: number) {
    vi.useFakeTimers(); vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = new RpcPeer('server', async () => ({})), bootstrap = await server.bootstrap({title: 'Test', files: {
        getNode: async () => null, getChildren: async () => [], search: async () => [], writeContent: async () => {}, onAny: () => () => {},
    }});
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [], commands: string[] = [], acknowledgements: string[] = [];
    let subscriptions = 0, failReads = false;
    const fetcher: typeof fetch = async (input, init) => {
        if (init?.method) {
            const {kind} = JSON.parse(String(init.body)); commands.push(kind);
            if (kind === 'queries' && failReads) throw new TypeError('Network unavailable');
            return Response.json(kind === 'bootstrap' ? bootstrap : {});
        }
        const after = new URL(String(input), 'https://test.invalid').searchParams.get('after');
        if (after !== null) acknowledgements.push(after);
        if (++subscriptions > 1 && mode === 'headers') throw new TypeError('fetch failed');
        const body = new ReadableStream<Uint8Array>({start(controller) {
            streams.push(controller);
            if (subscriptions === 1 || mode !== 'silent') controller.enqueue(new TextEncoder().encode(': connected\n\n'));
            if (subscriptions > 1 && mode === 'eof') controller.close();
        }});
        return new Response(body, {headers: {'X-NestOS-View-Resume': '1',
            ...(after !== null && head !== undefined ? {'X-NestOS-View-Head': String(head)} : {})}});
    };
    const disconnected = vi.fn(), reconnected = vi.fn(), updateError = vi.fn();
    const client = new HttpViewClient('test', '/api/application', fetcher, disconnected, updateError, reconnected);
    releases.push(async () => {await client.close(); await server.close();});
    const root = await client.start() as any;
    const frame = (text: string) => streams.at(-1)!.enqueue(new TextEncoder().encode(text));
    return {client, root, commands, acknowledgements, disconnected, reconnected, updateError, frame, heartbeat: () => frame(': heartbeat\n\n'),
        failReads: () => {failReads = true;}, disconnect: () => streams.at(-1)!.close(), subscriptions: () => subscriptions};
}

it.each(['eof', 'headers'] as const)('backs off repeated %s failures with Equal Jitter up to 15 seconds without replaying bootstrap', async mode => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const current = await connection(mode);
    current.disconnect(); await vi.advanceTimersByTimeAsync(0);
    expect(current.subscriptions()).toBe(2);
    for (const delay of [1000, 2000, 4000, 8000, 15000, 15000]) {
        const before = current.subscriptions();
        await vi.advanceTimersByTimeAsync(delay - 1); expect(current.subscriptions()).toBe(before);
        await vi.advanceTimersByTimeAsync(1); expect(current.subscriptions()).toBe(before + 1);
    }
    expect(current.commands).toEqual(['bootstrap']);
});

it('resets backoff after a stable stream instead of after successful headers', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const current = await connection('open');
    current.disconnect(); await vi.advanceTimersByTimeAsync(0); expect(current.subscriptions()).toBe(2);
    current.disconnect(); await vi.advanceTimersByTimeAsync(1000); expect(current.subscriptions()).toBe(3);
    await vi.advanceTimersByTimeAsync(15000);
    current.disconnect(); await vi.advanceTimersByTimeAsync(0); expect(current.subscriptions()).toBe(4);
    current.disconnect(); await vi.advanceTimersByTimeAsync(999); expect(current.subscriptions()).toBe(4);
    await vi.advanceTimersByTimeAsync(1); expect(current.subscriptions()).toBe(5);
});

it('wakes backoff on explicit retry and stops all further subscriptions on close', async () => {
    const current = await connection('eof');
    current.disconnect(); await vi.advanceTimersByTimeAsync(0); expect(current.subscriptions()).toBe(2);
    current.client.retryConnection(); await vi.advanceTimersByTimeAsync(0); expect(current.subscriptions()).toBe(3);
    await current.client.close();
    await vi.advanceTimersByTimeAsync(60000); expect(current.subscriptions()).toBe(3);
});

it('replaces a stale stream immediately on foreground wake without replaying bootstrap', async () => {
    const current = await connection('open');
    current.client.retryConnection(); await vi.advanceTimersByTimeAsync(0); expect(current.subscriptions()).toBe(1);
    vi.setSystemTime(Date.now() + 5 * 60000);
    current.client.retryConnection(); await vi.advanceTimersByTimeAsync(0);
    expect(current.subscriptions()).toBe(2); expect(current.commands).toEqual(['bootstrap']);
    current.client.retryConnection(); await vi.advanceTimersByTimeAsync(0); expect(current.subscriptions()).toBe(2);
});

it('does not retry each read batch while the event connection is already unavailable', async () => {
    const current = await connection('headers');current.disconnect();await vi.advanceTimersByTimeAsync(0);current.failReads();
    const failed = expect(current.root.files.getNode('/missing')).rejects.toMatchObject({code: 'HTTP_CONNECTION_LOST'});
    await vi.advanceTimersByTimeAsync(0);await failed;
    expect(current.commands.filter(kind => kind === 'queries')).toHaveLength(1);
});

it('waits for a valid event frame before reporting a header-only reconnection as restored', async () => {
    const current = await connection('silent');current.disconnect();await vi.advanceTimersByTimeAsync(0);
    expect(current.subscriptions()).toBe(2);expect(current.disconnected).toHaveBeenCalledOnce();expect(current.reconnected).not.toHaveBeenCalled();
    current.heartbeat();await vi.advanceTimersByTimeAsync(0);expect(current.reconnected).toHaveBeenCalledOnce();
});

it('acknowledges contiguous applied events and waits for the server head without re-running buffered callbacks', async () => {
    const current = await connection('silent', 3);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {release = resolve;});
    const handle = vi.spyOn(current.client.peer, 'handle').mockImplementation(async call => {
        if (call.method === 'slow') await blocked;
        return {};
    });
    const event = (id: number, method: string, reply = false) => {
        const call = {target: 'callback', method, args: []};
        return `id: ${id}\ndata: ${JSON.stringify(reply ? {id: 'reply-token', call} : {calls: [call]})}\n\n`;
    };
    try {
        current.frame(event(1, 'slow') + event(2, 'fast', true));
        await vi.advanceTimersByTimeAsync(0);
        expect(current.commands).toEqual(['bootstrap', 'reply']);
        current.disconnect(); await vi.advanceTimersByTimeAsync(0);
        expect(current.acknowledgements).toEqual(['0']);
        current.frame(event(1, 'slow') + event(2, 'fast', true) + event(3, 'new') + ': connected\n\n');
        await vi.advanceTimersByTimeAsync(0);
        expect(current.reconnected).not.toHaveBeenCalled();
        release(); await vi.advanceTimersByTimeAsync(0);
        expect(current.reconnected).toHaveBeenCalledOnce();
        expect(handle.mock.calls.map(([call]) => call.method)).toEqual(['slow', 'fast', 'new']);
        current.disconnect(); await vi.advanceTimersByTimeAsync(1000);
        expect(current.acknowledgements).toEqual(['0', '3']);
        current.frame(': connected\n\n'); await vi.advanceTimersByTimeAsync(0);
        expect(current.reconnected).toHaveBeenCalledTimes(2);
        expect(current.commands).toEqual(['bootstrap', 'reply']);
        expect(current.updateError).not.toHaveBeenCalled();
    } finally {release();}
});

it('fails the view when the replay baseline cannot reach the advertised head', async () => {
    const current = await connection('silent', 1);
    current.disconnect(); await vi.advanceTimersByTimeAsync(0);
    current.frame(': connected\n\n'); await vi.advanceTimersByTimeAsync(0);
    expect(current.updateError).toHaveBeenCalledWith(expect.objectContaining({remoteCode: 'VIEW_RESUME_REPLAY_INCOMPLETE'}));
    expect(current.reconnected).not.toHaveBeenCalled();
});

it('loads through a transient failure to open the initial event stream and recovers it in the background', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = new RpcPeer('server', async () => ({}));
    const bootstrap = await server.bootstrap({title: 'Test'});
    let subscriptions = 0;
    const fetcher: typeof fetch = async (_input, init) => {
        if (init?.method) {
            const {kind} = JSON.parse(String(init.body));
            return Response.json(kind === 'bootstrap' ? bootstrap : {});
        }
        subscriptions++;
        if (subscriptions === 1) throw new TypeError('fetch failed'); // ERR_SSL_PROTOCOL_ERROR at load
        const body = new ReadableStream<Uint8Array>({start(controller) {
            controller.enqueue(new TextEncoder().encode(': connected\n\n'));
        }});
        return new Response(body, {headers: {'X-NestOS-View-Resume': '1'}});
    };
    const disconnected = vi.fn(), updateError = vi.fn(), reconnected = vi.fn();
    const client = new HttpViewClient('initial-retry', '/api/application', fetcher, disconnected, updateError, reconnected);
    releases.push(async () => {await client.close(); await server.close();});
    const root = await client.start();
    expect(root).toBeTruthy();
    expect(disconnected).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(subscriptions).toBe(2);
    expect(updateError).not.toHaveBeenCalled();
});
