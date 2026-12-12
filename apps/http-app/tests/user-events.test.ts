import {afterEach, expect, it, vi} from 'vitest';
import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryBackend, createVFS,SeqEventJournal} from '@nestos/vfs-core';
import {UserEventService} from '../../../backend/app-core/src/events/service';
import {projectKernelEvents} from '../../../backend/app-core/src/events/kernel-source';
import {ApplicationEventFeed, RpcPeer, installViewProjections} from '@nestos/app-transport/application';
import {createApplicationRuntime, type ApplicationRuntime} from '@nestos/app-core';
import {createCertificates, createHostedView} from '@nestos/node-host/http';
import {appBusApplicationEvents, createNestosAppBusClient, HttpViewClient} from '@nestos/app-transport/http';
import {RuntimeApi} from '../../../apps/node-host/src/http/runtime-api';
import {authenticatedFetch, close, secureServers} from './tls-fixture';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {for (const close of cleanup.splice(0).reverse()) await close();});
async function fixture() {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}); cleanup.push(() => manager.dispose());
    const fs = await manager.openFileSystem('/'), service = await UserEventService.open(fs);
    return {fs, service};
}
async function hostedEventsFixture() {
    const directory = await mkdtemp(join(tmpdir(), 'nestos-appbus-events-'));
    cleanup.push(() => rm(directory, {recursive: true, force: true}));
    const storage = new MemoryBackend(), certificates = join(directory, 'certs'), ui = join(directory, 'ui');
    await Promise.all([createCertificates(certificates, ['127.0.0.1']), mkdir(ui)]);
    const runtime = await createApplicationRuntime({backend: storage, ownerKind: 'web', digitalTwinAutoStart: false});
    const api = new RuntimeApi(Promise.resolve(runtime)); cleanup.push(() => api.close());
    const host = await secureServers(storage, directory, ui, certificates, api);
    cleanup.push(async () => {api.endStreams(); await close(host.server);});
    return {runtime, origin: host.origin, certificates};
}
it('gives two browser feeds independent cursors and a shared persistent notification read state', async () => {
    const {fs, service} = await fixture(), other = await fixture(), baseline = await service.eventBaseline();
    const a = vi.fn(), b = vi.fn(), failure = vi.fn(), reset = vi.fn();
    const first = new ApplicationEventFeed(service, baseline, {receive: a, failure, reset});
    const second = new ApplicationEventFeed(service, baseline, {receive: b, failure, reset});
    await first.start(); await second.start(); cleanup.push(async () => {first.close(); second.close();});
    await service.journal.append('finished', {type: 'task.failed', resourceId: 'task', notification: 'error'});
    await first.refresh(); await second.refresh();
    expect(a).toHaveBeenCalledOnce(); expect(b).toHaveBeenCalledOnce();
    expect(await service.notificationSummary()).toMatchObject({unread:1});
    first.close();
    await service.setNotificationRead('finished', true);
    const restored = await UserEventService.open(fs);
    expect((await restored.listNotifications()).items[0]).toMatchObject({read: true});
    expect(await restored.notificationSummary()).toMatchObject({unread:0});
    await restored.setNotificationRead('finished',false);await restored.setNotificationRead('finished',false);
    expect(await restored.notificationSummary()).toMatchObject({unread:1});
    expect((await other.service.listNotifications()).items).toEqual([]);
    expect((await other.service.eventBaseline()).streamId).not.toBe(baseline.streamId);
    await expect(other.service.setNotificationRead('finished', true)).rejects.toMatchObject({code: 'ENOENT'});
    expect(failure).not.toHaveBeenCalled();
});
it('initializes notification counts from an older journal and updates retention and read flags atomically',async()=>{
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});cleanup.push(()=>manager.dispose());
    const fs=await manager.openFileSystem('/'),legacy=await SeqEventJournal.open<import('@nestos/app-contracts/services').ApplicationEventFact>(fs,'/var/lib/events/events.seq','legacy');
    await legacy.transaction(async tx=>{
        await tx.append('expired',{type:'task.failed',notification:'error'});
        await tx.append('old-read',{type:'task.failed',notification:'info'});
        await tx.setState('notification-read',JSON.stringify(['old-read','missing']));
        for(let index=0;index<998;index++)await tx.append('hint-'+index,{type:'repository.changed'});
    });
    const service=await UserEventService.open(fs);
    expect(await service.notificationSummary()).toEqual({head:{streamId:'legacy',sequence:1000},unread:1});
    const saved={type:'task.failed',notification:'error' as const};
    await service.journal.append('new',saved);await service.journal.append('new',saved);
    expect(await service.notificationSummary()).toEqual({head:{streamId:'legacy',sequence:1001},unread:1});
    await service.journal.append('hint-final',{type:'repository.changed'});
    expect((await service.notificationSummary()).unread).toBe(1);
    expect((await service.listNotifications()).items.map(row=>row.event.id)).toEqual(['new']);
});
it('recovers missed Kernel facts from durable source and atomically advances its own checkpoint', async () => {
    const {fs, service} = await fixture();
    let fail = true;
    const source = {readEvents: vi.fn(async () => {
        if (fail) throw Object.assign(new Error('PRIVATE_BODY'), {code: 'EIO'});
        return {items: [{type: 'task.failed', sessionId: 's', taskId: 't', sequence: 1, occurredAt: 100,
            payload: {secret: 'PRIVATE_BODY'}}], throughSequence: 1};
    })};
    const kernel = {inspectSession: async () => source} as never;
    await expect(projectKernelEvents(service, kernel, 's')).rejects.toMatchObject({code: 'EIO'});
    expect(await service.journal.transaction(tx => tx.getState('kernel/s'))).toBeNull();
    fail = false; await projectKernelEvents(service, kernel, 's');
    const restored = await UserEventService.open(fs);
    source.readEvents.mockImplementation(async () => ({items: [], throughSequence: 1}));
    await projectKernelEvents(restored, kernel, 's');
    expect((await restored.readEvents()).events).toHaveLength(1);
    expect(JSON.stringify(await restored.readEvents())).not.toContain('PRIVATE_BODY');
    expect(await restored.journal.transaction(tx => tx.getState('kernel/s'))).toBe('1');
});
it('resets an expired source checkpoint explicitly instead of silently claiming complete history', async () => {
    const {service} = await fixture();
    const kernel = {inspectSession: async () => ({readEvents: async () => {throw {code: 'CURSOR_EXPIRED'};},
        snapshot: async () => ({asOfSequence: 99})})} as never;
    await projectKernelEvents(service, kernel, 's');
    expect((await service.readEvents()).events[0].value).toEqual({type: 'source.reset', resourceId: 's', sourceSequence: 99});
    expect(await service.journal.transaction(tx => tx.getState('kernel/s'))).toBe('99');
});
it('reloads snapshots after cursor expiration and resumes without consuming other browsers progress', async () => {
    const {service} = await fixture(), receive = vi.fn(), reset = vi.fn(), failure = vi.fn();
    const feed = new ApplicationEventFeed(service, {streamId: 'old-storage', sequence: 999}, {receive, reset, failure});
    await feed.start(); cleanup.push(async () => feed.close());
    expect(reset).toHaveBeenCalledOnce();
    await service.journal.append('new', {type: 'file.changed'}); await feed.refresh();
    expect(receive).toHaveBeenCalledOnce(); expect(failure).not.toHaveBeenCalled();
});

it('keeps notification operations out of the legacy capability registry', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'web', digitalTwinAutoStart: false});
    cleanup.push(() => runtime.dispose());
    const connect = async () => {
        const view = await createHostedView(runtime); cleanup.push(() => view.close());
        let server!: InstanceType<typeof RpcPeer>;
        const client = new RpcPeer('client', call => server.handle(call), console.error, installViewProjections);
        server = new RpcPeer('server', async call => {client.applyUpdates(await server.refresh()); return client.handle(call);}, console.error,
            undefined, domains => view.prepare(server, domains));
        cleanup.push(() => client.close(), () => server.close());
        const root = client.decode(await server.expose(view.root)); client.applyUpdates(await server.refresh());
        return {root, client};
    };
    const a = await connect();
    expect(a.root.services.events).toBeUndefined();
    expect(a.root.backend.events).toBeUndefined();
    expect(a.root.backend.listRooms).toBeUndefined();
    expect(a.root.backend.assistantOverview).toBeUndefined();
});

it('updates same-account notification state through REST and lets SSE consumers catch up independently', async () => {
    const {runtime, origin, certificates} = await hostedEventsFixture();
    const identities = await Promise.all([authenticatedFetch(certificates), authenticatedFetch(certificates)]);
    const clients = identities.map(auth => createNestosAppBusClient({baseUrl: origin, fetcher: auth.fetcher}));
    cleanup.push(async () => {await Promise.all(clients.map(client => client.close())); for (const auth of identities) auth.close();});
    const legacy = new HttpViewClient('notification-legacy', origin + '/api/application', identities[0].fetcher);
    cleanup.push(() => legacy.close());
    expect((await legacy.start({deferEvents: true})).backend.events).toBeUndefined();
    const [a, b] = clients.map(bus => appBusApplicationEvents(bus));
    await runtime.events.journal.append('notice', {type: 'task.failed', notification: 'error'});
    const first = await a.notificationSummary!(), second = await b.eventBaseline(), hint = vi.fn();
    const off = b.onChange(hint);
    try {
        await vi.waitFor(() => expect(clients[1].getEventConnectionState()).toBe('Live'));
        await a.setNotificationRead('notice', true);
        await vi.waitFor(() => expect(hint).toHaveBeenCalled());
        const page = await b.readEvents(second, 20, true);
        expect(page.unreadNotifications).toBe(first.unread - 1);
        expect(page.events).toEqual(expect.arrayContaining([expect.objectContaining({
            value: {type: 'notification.read.changed', resourceId: 'notice'},
        })]));
        expect((await b.listNotifications()).items.find(item => item.event.id === 'notice')?.read).toBe(true);
        expect(await a.readEvents(first.head, 20, true)).toEqual(page);
    } finally {off();}
});

it('keeps the browser cursor before a failed callback so a later refresh can retry processing', async () => {
    const {service} = await fixture(), baseline = await service.eventBaseline();
    const receive = vi.fn().mockRejectedValueOnce(new Error('consumer failure')).mockResolvedValue(undefined), failure = vi.fn();
    const feed = new ApplicationEventFeed(service, baseline, {receive, reset() {}, failure});
    await feed.start(); cleanup.push(async () => feed.close());
    await service.journal.append('retry', {type: 'file.changed'});
    await vi.waitFor(() => expect(failure).toHaveBeenCalledOnce());
    expect(feed.getCursor()).toEqual(baseline);
    await feed.refresh(); expect(receive).toHaveBeenCalledTimes(2);
    expect(feed.getCursor().sequence).toBe(baseline.sequence + 1);
});

it('keeps shared Session progress off the AppBus activity feed and delivers Task activity over SSE', async () => {
    const {runtime, origin, certificates} = await hostedEventsFixture();
    const auth = await authenticatedFetch(certificates);
    const bus = createNestosAppBusClient({baseUrl: origin, fetcher: auth.fetcher});
    const view = new HttpViewClient('session-activity', origin + '/api/application', auth.fetcher);
    cleanup.push(async () => {await view.close(); await bus.close(); auth.close();});
    const root = await view.start();
    const id = await root.services.projects.sessions.create('SSE activity reproduction', null);
    const opened = await root.backend.openSessionView(id);
    await opened.activate('main');
    const events = appBusApplicationEvents(bus);
    const stop = events.onChange(() => {});
    cleanup.push(async () => {stop(); await opened.dispose();});
    await vi.waitFor(() => expect(bus.getEventConnectionState()).toBe('Live'));
    const {session, cursor} = await assertSharedProgress(runtime, id, events);
    const receive = vi.fn(), failure = vi.fn();
    const feed = new ApplicationEventFeed(events, cursor, {receive, reset() {}, failure});
    cleanup.push(async () => feed.close());
    await feed.start(true);
    await session.spawn({program: {kind: 'fixture-activity', version: '1'}, input: null, deferStart: true});
    await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(expect.objectContaining({
        value: {type: 'session.activity.changed', resourceId: id},
    })));
    expect(failure).not.toHaveBeenCalled();
}, 30000);

async function assertSharedProgress(runtime: ApplicationRuntime, id: string, events: ReturnType<typeof appBusApplicationEvents>) {
    const session = await runtime.kernel.kernel.openSession(id);
    const baseline = await events.eventBaseline();
    for (let step = 0; step < 8; step++) await session.setShared('fixture/progress', {step});
    await runtime.sessionRepository.updateManifest(id, {title: 'SSE activity reproduction checkpoint'});
    return vi.waitFor(async () => {
        const page = await events.readEvents(baseline);
        expect(page.events.some(event => event.value.type === 'repository.changed' && event.value.resourceId === id)).toBe(true);
        expect(page.events.some(event => event.value.type === 'session.activity.changed' && event.value.resourceId === id)).toBe(false);
        return {session, cursor: page.cursor};
    });
}

it('logs a classified projection write failure with correlation metadata and no exception body', async () => {
    const {attachRuntimeEvents} = await import('../../../backend/app-core/src/events/runtime-events');
    const {service, fs} = await fixture(), warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let change!: () => void;
    const sources = {kernel: {kernel: {onChanged: () => () => {}, async *listSessions() {}}},
        sessionRepository: {subscribe: (listener: () => void) => {change = listener; return () => {};}}} as never;
    const projection = await attachRuntimeEvents(service, sources, fs);
    cleanup.push(() => projection.dispose());
    const append = vi.spyOn(service.journal, 'append').mockRejectedValue(Object.assign(new Error('PRIVATE_BODY'), {code: 'ENOSPC'}));
    try {
        change(); await projection.flush();
        expect(warn).toHaveBeenCalledWith('[ApplicationEvents]', expect.objectContaining({operation: 'events.project', operationId: expect.any(String),
            stage: 'repository', result: 'failure', code: 'ENOSPC', durationMs: expect.any(Number)}));
        expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE_BODY');
    } finally {append.mockRestore(); warn.mockRestore();}
});
it('delivers ordered batches, keeps a failed batch cursor, and respects reset boundaries',async()=>{
 const {service}=await fixture(),baseline=await service.eventBaseline(),receive=vi.fn(),reset=vi.fn();
 const receiveBatch=vi.fn().mockRejectedValueOnce(new Error('consumer failure')).mockResolvedValue(undefined),failure=vi.fn();
 await service.journal.transaction(async tx=>{await tx.append('a',{type:'task.failed'});await tx.append('b',{type:'task.succeeded'});});
 const feed=new ApplicationEventFeed(service,baseline,{receive,receiveBatch,reset,failure});cleanup.push(async()=>feed.close());
 await expect(feed.start()).rejects.toThrow('consumer failure');expect(feed.getCursor()).toEqual(baseline);
 const retry=new ApplicationEventFeed(service,baseline,{receive,receiveBatch,reset,failure});cleanup.push(async()=>retry.close());await retry.start();
 expect(receiveBatch.mock.calls[1][0].map((row:any)=>row.id)).toEqual(['a','b']);expect(retry.getCursor().sequence).toBe(baseline.sequence+2);
 await service.journal.transaction(async tx=>{await tx.append('c',{type:'runtime.reset'});await tx.append('d',{type:'scanner.changed'});});await retry.refresh();
 expect(reset).toHaveBeenCalledOnce();expect(receive).toHaveBeenCalledWith(expect.objectContaining({id:'c'}));expect(receiveBatch).toHaveBeenLastCalledWith([expect.objectContaining({id:'d'})]);
});
it('publishes activity hints without terminal Kernel facts and skips UI-only repository updates',async()=>{
 const {attachRuntimeEvents}=await import('../../../backend/app-core/src/events/runtime-events');const {service,fs}=await fixture();
 let kernelChanged!:(event:{sessionId:string;reason:string})=>void,repositoryChanged!:(event:{kind:string})=>void;
 const sources={kernel:{kernel:{onChanged:(listener:typeof kernelChanged)=>{kernelChanged=listener;return ()=>{};},async *listSessions(){},inspectSession:async()=>({readEvents:async()=>({items:[],throughSequence:0})})}},sessionRepository:{subscribe:(listener:typeof repositoryChanged)=>{repositoryChanged=listener;return ()=>{};}}} as never;
 const projection=await attachRuntimeEvents(service,sources,fs);cleanup.push(()=>projection.dispose());const baseline=await service.eventBaseline();
 repositoryChanged({kind:'ui-state'});kernelChanged({sessionId:'awaiting-approval',reason:'structure'});kernelChanged({sessionId:'awaiting-approval',reason:'structure'});await projection.flush();
 const page=await service.readEvents(baseline);expect(page.events.map(row=>row.value)).toEqual([{type:'session.activity.changed',resourceId:'awaiting-approval'}]);
});

it('observes application changes when the first connection only uses event batches', async () => {
    const {runtime, origin, certificates} = await hostedEventsFixture();
    const auth = await authenticatedFetch(certificates);
    cleanup.push(async () => auth.close());
    const poll = async () => {
        const response = await auth.fetcher(origin + '/api/v1/bus/event-batch?scopes=application');
        expect(response.status).toBe(200);
        return (await response.json() as {events: Array<{type: string}>}).events;
    };
    const initial = await poll();
    await runtime.events.journal.append('poll-only', {type: 'file.changed'});
    await vi.waitFor(async () => {
        const events = await poll();
        expect(events.slice(initial.length)).toContainEqual(expect.objectContaining({type: 'application.changed'}));
    });
});
