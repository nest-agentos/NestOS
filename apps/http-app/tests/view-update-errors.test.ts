import { afterEach, expect, it, vi } from 'vitest';
import { RpcPeer } from '@nestos/app-transport/application';
import { HttpViewClient } from '@nestos/app-transport/http';
import type {Call, Reply} from '@nestos/app-transport/rpc';

const releases: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(releases.splice(0).map(release => release())); vi.restoreAllMocks(); });

async function connection(resumable = false, value: unknown = {title: 'Test'}) {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = new RpcPeer('server', async () => ({}));
    const bootstrap = await server.bootstrap(value);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    const snapshotRequests: string[][] = [], close = vi.fn();
    const fetcher: typeof fetch = async (_input, init) => {
        if (!init?.method) return new Response(body, {headers: resumable ? {'X-NestOS-View-Resume': '1'} : {}});
        init.signal?.throwIfAborted();
        const request = JSON.parse(String(init.body));
        if (request.kind === 'close') close();
        if (request.kind === 'updates-sync') {
            snapshotRequests.push(request.targets);
            return Response.json({updates: server.publishedUpdates(request.targets)});
        }
        if (request.kind === 'call') return Response.json(await server.handle(request.call));
        return Response.json(request.kind === 'bootstrap' ? bootstrap : {});
    };
    const disconnected = vi.fn(), updateError = vi.fn();
    const client = new HttpViewClient('test', '/api/application', fetcher, disconnected, updateError);
    releases.push(async () => { await client.close(); await server.close(); });
    const root = await client.start();
    const frame = (text: string) => stream.enqueue(new TextEncoder().encode(text));
    const send = (text: string) => frame(`data: ${text}\n\n`);
    return { client, server, root, stream, send, frame, disconnected, updateError, snapshotRequests, close };
}

it('reports a snapshot application failure without declaring the HTTP connection lost', async () => {
    const { client, send, disconnected, updateError } = await connection();
    const error = new Error('Invalid snapshot');
    vi.spyOn(client.peer, 'applyUpdates').mockImplementationOnce(() => { throw error; });
    send('{}');
    await vi.waitFor(() => expect(updateError).toHaveBeenCalledExactlyOnceWith(error));
    expect(() => send('{}')).toThrow('Controller is already closed');
    expect(disconnected).not.toHaveBeenCalled(); expect(updateError).toHaveBeenCalledOnce();
});

it('reports malformed event data as an update failure', async () => {
    const { send, disconnected, updateError, client, close } = await connection();
    send('{invalid');
    await vi.waitFor(() => expect(updateError).toHaveBeenCalledWith(expect.any(SyntaxError)));
    expect(disconnected).not.toHaveBeenCalled();
    await client.close();
    expect(close).toHaveBeenCalledOnce();
});

it.each(['null', '42', '[]'])('reports an invalid event packet %s without misclassifying its processing error', async packet => {
    const { send, disconnected, updateError } = await connection();
    send(packet);
    await vi.waitFor(() => expect(updateError).toHaveBeenCalledWith(expect.objectContaining({code: 'EIO'})));
    expect(disconnected).not.toHaveBeenCalled();
});

it('still reports a failed event stream as a real disconnection', async () => {
    const { stream, disconnected, updateError } = await connection();
    const error = new TypeError('network stream failed'); stream.error(error);
    await vi.waitFor(() => expect(disconnected).toHaveBeenCalledExactlyOnceWith(error));
    expect(updateError).not.toHaveBeenCalled();
});

it('keeps notification backpressure bounded and reports its own cause', async () => {
    const { send, disconnected, updateError } = await connection();
    send(JSON.stringify({ calls: Array.from({ length: 257 }, () => ({ target: 'unused', method: 'call', args: [] })) }));
    await vi.waitFor(() => expect(updateError).toHaveBeenCalledWith(expect.objectContaining({ code: 'EBUSY' })));
    expect(disconnected).not.toHaveBeenCalled();
});

it('ignores repeated event frames and stops at a sequence gap', async () => {
    const {client, frame, disconnected, updateError} = await connection(true);
    const apply = vi.spyOn(client.peer, 'applyUpdates');
    frame('id: 1\ndata: {}\n\nid: 1\ndata: {}\n\n');
    await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());
    frame('id: 3\ndata: {}\n\n');
    await vi.waitFor(() => expect(updateError).toHaveBeenCalledWith(expect.objectContaining({code: 'EIO'})));
    expect(apply).toHaveBeenCalledOnce(); expect(disconnected).not.toHaveBeenCalled();
});

it('reports a notification callback failure instead of silently losing view changes', async () => {
    const {client, send, disconnected, updateError} = await connection();
    vi.spyOn(client.peer, 'handle').mockResolvedValueOnce({error: {name: 'Error', message: 'Application view event gap', code: 'EIO'}});
    send(JSON.stringify({calls: [{target: 'view', method: 'notify', args: []}]}));
    await vi.waitFor(() => expect(updateError).toHaveBeenCalledWith(expect.objectContaining({message: 'Application view event gap', code: 'EIO'})));
    expect(disconnected).not.toHaveBeenCalled();
});

it('applies a late workbench update after its previous conversation has closed', async () => {
    let invalidate = () => {}, cursor = 0;
    const conversation = {snapshot: () => ({messages: []}), respond: async () => {}, subscribe: () => () => {},
        close: async () => {workbench.native = undefined;}};
    const workbench = {
        native: {conversation} as {conversation: typeof conversation} | undefined, cursor: 0,
        eventSnapshot: () => ({cursor, firstSequence: cursor + 1, events: []}),
        subscribe: async (listener: () => void) => {invalidate = listener; return () => {};},
        readNavigation: async () => ({}), openConversation: async () => {}, dispose: async () => {},
        setVisible: vi.fn(async () => {}),
    };
    const {server, root, send, updateError} = await connection(false, workbench);
    const remote = root as unknown as typeof workbench;
    const previous = remote.native!.conversation;
    cursor++; invalidate();
    const updates = await server.refresh();
    expect(updates).not.toEqual([]);
    await previous.close();
    send(JSON.stringify({updates}));
    await vi.waitFor(() => expect(remote.eventSnapshot().cursor).toBe(1));
    expect(remote.native).toBeUndefined();
    await expect(remote.setVisible()).resolves.toBeUndefined();
    expect(workbench.setVisible).toHaveBeenCalledOnce();
    workbench.native = {conversation: {...conversation}};
    cursor++; invalidate();
    send(JSON.stringify({updates: await server.refresh()}));
    await vi.waitFor(() => expect(remote.native?.conversation.snapshot()).toEqual({messages: []}));
    expect(updateError).not.toHaveBeenCalled();
});

it('repairs a view update referencing a conversation first published by an undelivered HTTP reply', async () => {
    let invalidate = () => {};
    const conversation = {snapshot: () => ({messages: ['new conversation']}), respond: async () => {},
        subscribe: () => () => {}, close: async () => {}};
    const workbench = {
        native: undefined as {conversation: typeof conversation} | undefined, cursor: 0,
        eventSnapshot: () => ({cursor: 0, firstSequence: 1, events: []}),
        subscribe: async (listener: () => void) => {invalidate = listener; return () => {};},
        readNavigation: async () => ({}), openConversation: async () => {}, dispose: async () => {},
        setVisible: async () => {},
    };
    const {server, root, send, updateError, snapshotRequests} = await connection(false, workbench);
    await server.expose(conversation);
    expect(await server.refresh()).not.toEqual([]); // The HTTP response containing this descriptor is still in flight.
    workbench.native = {conversation};
    invalidate();
    send(JSON.stringify({updates: await server.refresh()}));
    const remote = root as unknown as typeof workbench;
    await vi.waitFor(() => expect(remote.native?.conversation.snapshot()).toEqual({messages: ['new conversation']}));
    expect(snapshotRequests).toHaveLength(1);
    expect(updateError).not.toHaveBeenCalled();
});

it.each(['queries', 'call'])('repairs missing %s reply snapshots with SSE deferred without replaying the original operation', async kind => {
    let change = () => {};
    const source = {
        cursor: 0, resourceId:'synthetic', documents:{theme:'original'},
        eventSnapshot: () => ({cursor:source.cursor, firstSequence:1, events:[]}),
        subscribe: async (invalidate: () => void) => {change = invalidate; return () => {};},
        readNavigation: vi.fn(async () => ({nodes:[]})), openConversation: async () => ({}), dispose: async () => {},
        setVisible: vi.fn(async () => true),
    };
    const server = new RpcPeer('server', async () => ({}));
    const bootstrap = await server.bootstrap(source);
    const requests: string[] = [];
    let patch: Reply['updates'];
    const fetcher: typeof fetch = async (_input, init) => {
        expect(init?.method).toBe('POST');
        const packet = JSON.parse(String(init?.body));
        requests.push(packet.kind);
        if (packet.kind === 'bootstrap') return Response.json(bootstrap);
        if (packet.kind === 'updates-sync') return Response.json({updates:server.publishedUpdates(packet.targets)});
        if (packet.kind === 'queries') return Response.json({replies:await Promise.all(packet.calls.map((call: Call) => server.handle(call))),updates:patch});
        if (packet.kind === 'call') return Response.json({...await server.handle(packet.call),updates:patch});
        return Response.json({});
    };
    const client = new HttpViewClient('missing-reply-base', '/api/application', fetcher);
    releases.push(async () => {await client.close(); await server.close();});
    const remote = await client.start({deferEvents:true}) as unknown as typeof source;
    source.cursor = 1; change();
    const undispatched = await server.refresh();
    expect(undispatched).toEqual([expect.objectContaining({$patch:expect.anything()})]);
    source.cursor = 2; change();
    patch = await server.refresh();
    expect(patch).toEqual([expect.objectContaining({$patch:expect.anything()})]);
    await expect(kind === 'queries' ? remote.readNavigation() : remote.setVisible()).resolves.toEqual(kind === 'queries' ? {nodes:[]} : true);
    expect(remote.cursor).toBe(2);
    expect(requests).toEqual(['bootstrap',kind,'updates-sync']);
    expect(kind === 'queries' ? source.readNavigation : source.setVisible).toHaveBeenCalledOnce();
});

it('drains healthy notifications between frames coalesced into one network read', async () => {
    const {client, frame, disconnected, updateError} = await connection();
    const apply = vi.spyOn(client.peer, 'applyUpdates');
    frame('data: {}\n\n'.repeat(300));
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(300));
    expect(updateError).not.toHaveBeenCalled(); expect(disconnected).not.toHaveBeenCalled();
});

it('switches A to B and back to A with large legal Session snapshots', async () => {
    let changed = () => {}, snapshot = {sessionId: 'a', messages: [{id: 'message', content: 'a'.repeat(1100 * 1024)}]};
    const source = {getSnapshot: () => snapshot, getSessions: () => [],
        onGlobalEvent: (listener: () => void) => {changed = listener; return () => {changed = () => {};};}};
    const {server, root, send, updateError, disconnected} = await connection(false, source);
    const manager = root as unknown as typeof source;
    for (const [index, id] of ['b', 'a', 'b', 'a'].entries()) {
        snapshot = {sessionId: id, messages: [{id: 'message', content: id.repeat(1100 * 1024)}]}; changed();
        const packet = JSON.stringify({updates: await server.refresh()});
        expect(new TextEncoder().encode(packet).byteLength).toBeLessThan(2 * 1024 * 1024);
        if (index === 0) expect(packet.length).toBeGreaterThan(1024 * 1024);
        else expect(packet.length).toBeLessThan(2048);
        send(packet);
        await vi.waitFor(() => expect(manager.getSnapshot().sessionId).toBe(id));
        expect(manager.getSnapshot().messages[0].content).toBe(snapshot.messages[0].content);
    }
    expect(updateError).not.toHaveBeenCalled(); expect(disconnected).not.toHaveBeenCalled();
});

it('bounds a truly blocked callback while preserving the precise overload metadata', async () => {
    const {client, frame, disconnected, updateError} = await connection();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {release = resolve;});
    vi.spyOn(client.peer, 'handle').mockImplementation(async () => {await blocked; return {};});
    try {
        const packet = JSON.stringify({calls: [{target: 'callback', method: 'call', args: ['PRIVATE_BODY']}]});
        frame(`data: ${packet}\n\n`.repeat(300));
        await vi.waitFor(() => expect(updateError).toHaveBeenCalledOnce());
        const error = updateError.mock.calls[0][0];
        expect(error).toMatchObject({code: 'EBUSY', reason: 'NOTIFICATION_COUNT_LIMIT', pendingNotifications: 256,
            incomingNotifications: 1, durationMs: expect.any(Number)});
        expect(JSON.stringify(error)).not.toContain('PRIVATE_BODY'); expect(disconnected).not.toHaveBeenCalled();
    } finally {release();}
});

it('drains multiple legal large frames in a single read without treating the whole read as one frame', async () => {
    const {client, frame, updateError} = await connection(), apply = vi.spyOn(client.peer, 'applyUpdates');
    frame(('data: ' + JSON.stringify({padding: 'x'.repeat(800 * 1024)}) + '\n\n').repeat(3));
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(3)); expect(updateError).not.toHaveBeenCalled();
});

it('still rejects a wire frame larger than two MiB, including multibyte text', async () => {
    const {client, send, updateError} = await connection(), apply = vi.spyOn(client.peer, 'applyUpdates');
    send(JSON.stringify({padding: '字'.repeat(750 * 1024)}));
    await vi.waitFor(() => expect(updateError).toHaveBeenCalledWith(expect.objectContaining({code: 'EBUSY', message: expect.stringContaining('event is too large')})));
    expect(apply).not.toHaveBeenCalled();
});

it('retries an idempotent snapshot-gap repair across a transient transport interruption', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = new RpcPeer('server', async () => ({}));
    const bootstrap = await server.bootstrap({title: 'Test'});
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({start(controller) {stream = controller;}});
    let syncAttempts = 0;
    const fetcher: typeof fetch = async (_input, init) => {
        if (!init?.method) return new Response(body, {});
        init.signal?.throwIfAborted();
        const request = JSON.parse(String(init.body));
        if (request.kind === 'updates-sync') {
            syncAttempts++;
            if (syncAttempts === 1) throw new TypeError('Failed to fetch'); // ERR_SSL_PROTOCOL_ERROR → HTTP_CONNECTION_LOST
            return Response.json({updates: []});
        }
        if (request.kind === 'call') return Response.json(await server.handle(request.call));
        return Response.json(request.kind === 'bootstrap' ? bootstrap : {});
    };
    const updateError = vi.fn();
    const client = new HttpViewClient('retry', '/api/application', fetcher, undefined, updateError);
    releases.push(async () => {await client.close(); await server.close();});
    await client.start();
    vi.spyOn(client.peer, 'waitUpdates').mockRejectedValueOnce(Object.assign(new Error('missing update'), {remoteCode: 'RPC_VIEW_UPDATE_MISSING'}));
    let missingChecks = 0;
    vi.spyOn(client.peer, 'missingUpdateIds').mockImplementation(() => (missingChecks++ === 0 ? ['snap-1'] : []));
    stream.enqueue(new TextEncoder().encode('data: {"updates":[]}\n\n'));
    await vi.waitFor(() => expect(syncAttempts).toBe(2));
    expect(updateError).not.toHaveBeenCalled();
});

it('delivers a committed native management receipt before its view finishes recovering', async () => {
    const receipt = [{id: 's', outcome: 'committed'}];
    const backend = {workbenchView: async () => {}, toolboxView: async () => {}, taskDetails: async () => {},
        manageRemoteSessions: vi.fn(async () => receipt)};
    const {client, root, server} = await connection(false, backend);
    const handle = server.handle.bind(server);
    vi.spyOn(server, 'handle').mockImplementation(async call => {
        const reply = await handle(call);
        if (call.method === 'manageRemoteSessions') reply.updates = [{$patch: {id: 'missing', version: 2}}];
        return reply;
    });
    let completeRepair!: () => void;
    const updateWait = new Promise<void>(resolve => {completeRepair = resolve;});
    vi.spyOn(client.peer, 'applyUpdates').mockImplementation(() => {});
    const wait = vi.spyOn(client.peer, 'waitUpdates').mockImplementation(updates => updates?.length ? updateWait : Promise.resolve());
    try {
        const remote = root as unknown as typeof backend;
        await expect(remote.manageRemoteSessions()).resolves.toEqual(receipt);
        expect(backend.manageRemoteSessions).toHaveBeenCalledOnce();
        expect(wait).toHaveBeenCalledWith([{$patch: {id: 'missing', version: 2}}], expect.any(Number));
    } finally {completeRepair();}
});
