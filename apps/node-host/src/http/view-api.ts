import type {UserModuleGate} from '../storage/user-module-permissions';
import type {SshStore} from '../terminal/ssh-store';
import {diagnosticContext} from '@nestos/common';
import {traceSpan} from '../logging/request-trace';
import {startViewHeartbeat,responseOpen} from './view-heartbeat';
import type { IncomingMessage, ServerResponse } from './message-types';
import {writeText} from './message-types';
import type { TLSSocket } from 'node:tls';
import { createHash, randomUUID } from 'node:crypto';
import { FSError } from '@nestos/vfs-core';
import type { ApplicationRuntime } from '@nestos/app-core';
import { RpcPeer } from '@nestos/app-transport/application';
import type { Call, Reply } from '@nestos/app-transport/rpc';
import { RPC_VERSION } from '@nestos/app-transport/rpc';
import { json, compressedJson, readJson, readBytes } from './http-response';
import { MAX_BODY_BYTES } from '@nestos/app-transport/rpc';
import { createHostedView, type HostedView } from './view-services';
import { ViewNotifications } from './view-notifications';
import { ViewEventStream } from './view-event-stream';
import {ViewUpdateReads} from './view-update-reads';
import type { AuditPort } from '../logging/audit-log';
import { recordRequestPhase } from '../logging/audit-log';
import {SnapshotCache} from '@nestos/app-transport/http';
import {bootstrapCatalogs, bootstrapView, type BootstrapRequest} from './view-bootstrap';
import { callDiagnostics, replyDiagnostics } from './call-diagnostics';
import {t} from '@nestos/common';

const DISCONNECTED_VIEW_TTL_MS = 5 * 60_000;
const viewTag = (identity: string) => createHash('sha256').update(identity).digest('hex').slice(0, 16);

interface Client { peer: RpcPeer; view: HostedView; stream?: ServerResponse; lastSeen: number; active: number;
    bootstrap?: Promise<Reply>; stopObservation?: () => void;
    catalogs?: ReturnType<typeof bootstrapCatalogs>;
    initialized: boolean; notifications: ViewNotifications; events: ViewEventStream; updateReads: ViewUpdateReads;
    pending: Map<string, { resolve(reply: Reply): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>; }
type ApplicationRequest = BootstrapRequest & {clientId?: unknown; version?: unknown; kind?: string;
    call?: Call; calls?: Call[]; id?: string; targets?: unknown; reply?: Reply};
/** A certificate-scoped browser view owns subscriptions; the daemon owns execution. */
export class ViewApi {
    private readonly snapshots = new SnapshotCache();
    private readonly clients = new Map<string, Promise<Client>>();
    private readonly sweep: ReturnType<typeof setInterval>;
    constructor(private readonly runtime: Promise<ApplicationRuntime>, private readonly audit?: AuditPort, private readonly ownsRuntime = true, private readonly configurationReadonly = false, private readonly terminalDirectory?: string, private readonly remoteStore?: SshStore, private readonly allowHostTerminals = !remoteStore, private readonly userId?: string, private readonly modules?: UserModuleGate) {
        this.sweep = setInterval(() => { void this.releaseIdle(); }, 15000); this.sweep.unref();
    }
    private identity(request: IncomingMessage, id: unknown): string {
        if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new FSError('EINVAL', 'Invalid view identity');
        const certificate = (request.socket as TLSSocket).getPeerCertificate?.()?.fingerprint256 ?? 'internal';
        return certificate + ':' + id;
    }
    async handle(request: IncomingMessage, response: ServerResponse, authorize?: () => Promise<boolean>): Promise<void> {
        const url = new URL(request.url ?? '/', 'https://localhost');
        if (url.pathname.startsWith('/api/tool-connections/')) return this.authorizationCallback(response, url);
        if (url.pathname.endsWith('/events')) return this.stream(request, response, url, authorize);
        if (url.pathname.endsWith('/files')) return this.file(request, response, url);
        if (request.method === 'GET' && url.searchParams.has('update')) {
            const identity = this.identity(request, url.searchParams.get('clientId'));
            if (url.searchParams.get('version') !== String(RPC_VERSION))
                this.expire(response, 'VIEW_PROTOCOL_MISMATCH', 'Unsupported view protocol version', identity);
            const client = await this.requireClient(identity, response);
            response.setHeader('Cache-Control', 'no-store');
            return this.readUpdates(client, url.searchParams.get('update') ?? undefined, response, url.searchParams.get('recover') === '1');
        }
        if (request.method !== 'POST') { response.writeHead(405, { Allow: 'POST' }); response.end(); return; }
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new FSError('EINVAL', 'Expected application/json');
        const body = await readApplicationBody(request, response) as ApplicationRequest;
        const identity = this.identity(request, body.clientId);
        if (body.version !== RPC_VERSION) this.expire(response, 'VIEW_PROTOCOL_MISMATCH', 'Unsupported view protocol version', identity);
        if (body.kind === 'close') { await this.closeView(identity, response); return; }
        const preparing = Date.now();
        const client = await (body.kind === 'bootstrap' ? this.client(identity) : this.requireClient(identity, response)); client.lastSeen = Date.now();
        recordRequestPhase(response, 'viewReadyMs', Date.now() - preparing);
        if (body.kind === 'bootstrap') return this.respondBootstrap(client, identity, body, response, preparing);
        if (body.kind === 'bootstrap-data') {await compressedJson(response, 200, await client.bootstrap!); return;}
        if (body.kind === 'bootstrap-catalogs') return this.respondCatalogs(client, response);
        if (body.kind === 'updates-read') return this.readUpdates(client, body.id, response);
        if (body.kind === 'updates-sync') return this.syncUpdates(client, body.targets, response);
        if (body.kind === 'reply') {
            const pending = client.pending.get(body.id!); if (!pending) throw new FSError('ENOENT', 'Unknown callback');
            clearTimeout(pending.timer); client.pending.delete(body.id!); pending.resolve(body.reply!); json(response, 200, {}); return;
        }
        return this.invoke(client, body, response, identity);
    }

    private async authorizationCallback(response: ServerResponse, url: URL): Promise<void> {
        response.setHeader('Cache-Control', 'no-store'); response.setHeader('Referrer-Policy', 'no-referrer');
        if (url.pathname === '/api/tool-connections/result') {
            response.setHeader('Content-Type', 'text/plain; charset=utf-8'); response.end(t('toolbox.connections.callbackFinished')); return;
        }
        const operation = 'tool.authorization.callback', started = Date.now();
        try {
            const port = (await this.runtime).toolConnections;
            if (!port?.completeAuthorization) throw Object.assign(new Error('Unsupported authorization host'), {code: 'TOOL_AUTH_UNSUPPORTED'});
            await port.completeAuthorization({state: url.searchParams.get('state') ?? '', code: url.searchParams.get('code') ?? undefined, error: url.searchParams.get('error') ?? undefined});
            this.audit?.write({...diagnosticContext(),event: operation, operation, stage: 'callback', result: 'success', durationMs: Date.now() - started});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            const safe = typeof code === 'string' && /^TOOL_(AUTH|CONNECTION)_[A-Z_]+$/.test(code) ? code : 'TOOL_AUTH_CALLBACK_FAILED';
            response.setHeader('X-VFS-Error', safe);
            this.audit?.write({...diagnosticContext(),event: operation, operation, stage: 'callback', result: 'failure', code: safe, durationMs: Date.now() - started});
        }
        response.writeHead(303, {Location: '/api/tool-connections/result'}); response.end();
    }
    private async readUpdates(client: Client, id: string | undefined, response: ServerResponse, recover = false): Promise<void> {
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new FSError('EINVAL', 'Invalid prepared update identity');
        try {await compressedJson(response, 200, client.updateReads.read(id, String(response.getHeader('X-Request-ID') ?? '')));}
        catch (error) {
            if (recover && error instanceof FSError && error.code === 'ENOENT') {
                json(response, 404, {error: {code: 'VIEW_UPDATE_EXPIRED', message: 'Prepared update requires a snapshot read'}});
                return;
            }
            if (error instanceof FSError && error.code === 'ENOENT') this.expire(response, 'VIEW_UPDATE_EXPIRED', 'Prepared view update expired; reconnect the page');
            throw error;
        }
    }
    private async syncUpdates(client: Client, targets: unknown, response: ServerResponse): Promise<void> {
        const started = Date.now(), requestId = String(response.getHeader('X-Request-ID') ?? '');
        let code: string | undefined, updateCount = 0;
        this.acquire(client);
        try {
            if (!Array.isArray(targets) || !targets.length || targets.length > 64
                || targets.some(id => typeof id !== 'string' || !/^server:[a-f0-9-]{36}:[1-9][0-9]{0,9}$/.test(id))) {
                throw new FSError('EINVAL', 'Expected a bounded list of view snapshot identities');
            }
            const updates = client.peer.publishedUpdates([...new Set<string>(targets)]);
            updateCount = updates.length;
            await compressedJson(response, 200, {updates});
        } catch (error) {
            code = error instanceof FSError ? error.code : 'VIEW_SNAPSHOT_SYNC_FAILED';
            if (code === 'ENOENT') this.expire(response, 'VIEW_SNAPSHOT_UNAVAILABLE', 'Published view snapshot is unavailable');
            throw error;
        } finally {
            client.active--; client.lastSeen = Date.now();
            this.audit?.write({...diagnosticContext(), event:'view.update.sync', operation:'view.update', stage:'snapshot.read', requestId,
                result: code ? 'failure' : 'success', code, count:updateCount, durationMs: Date.now() - started});
        }
    }
    private async respondBootstrap(client: Client, identity: string, body: BootstrapRequest, response: ServerResponse, preparing: number): Promise<void> {
        const started = Date.now(), existing = client.bootstrap;
        this.acquire(client);
        try {
            const timing = {open: 0, encode: 0, pack: 0};
            const packet = await bootstrapView(client, body, this.snapshots, timing);
            response.setHeader('Server-Timing', `view;dur=${started - preparing}, bootstrap;dur=${Date.now() - started}, `
                + `open;dur=${timing.open}, encode;dur=${timing.encode}, pack;dur=${timing.pack}`);
            await compressedJson(response, 200, packet);
        }
        catch (error) {if (!existing) await this.release(identity); throw error;}
        finally {
            client.active--; client.lastSeen = Date.now();
            recordRequestPhase(response, 'rpcMs', Date.now() - started);
            this.audit?.write({...diagnosticContext(),event: 'application.complete', requestId: String(response.getHeader('X-Request-ID') ?? ''),
                rpcKind: 'bootstrap', viewTag: viewTag(identity), rpcBatchSize: Number(!!body.initialView || !!body.startup),
                rpcOperations: body.initialView ? ['ApplicationBackend.openView'] : body.startup ? ['pages.open'] : [], durationMs: Date.now() - started});
        }
    }
    private async respondCatalogs(client: Client, response: ServerResponse): Promise<void> {
        const started = Date.now(), requestId = String(response.getHeader('X-Request-ID') ?? '');
        let result = 'failure', code: string | undefined;
        this.acquire(client);
        try {
            await compressedJson(response, 200, await bootstrapCatalogs(client));
            result = 'success';
        } catch (error) {
            code = error instanceof FSError ? error.code : 'VIEW_CATALOG_LOAD_FAILED';
            throw error;
        } finally {
            client.active--; client.lastSeen = Date.now();
            const durationMs = Date.now() - started;
            recordRequestPhase(response, 'rpcMs', durationMs);
            this.audit?.write({...diagnosticContext(), event: 'application.complete', operation: 'view.catalogs',
                stage: 'read', requestId, result, code, rpcKind: 'bootstrap-catalogs', rpcBatchSize: 1, rpcOperations: ['view.catalogs'], durationMs});
        }
    }
    private async invoke(client: Client, body: ApplicationRequest, response: ServerResponse, identity: string): Promise<void> {
        if (!['queries', 'bindings'].includes(body.kind ?? '') && (body.kind !== 'call' || !validCall(body.call))) throw new FSError('EINVAL', 'Invalid public capability call');
        this.acquire(client);
        const started = Date.now();
        const calls = body.kind === 'call' ? [body.call!] : (Array.isArray(body.calls) ? body.calls : []).filter(validCall).slice(0, 32);
        const operations = calls.map(call => client.peer.operationName(call));
        let replies: Reply[] = [];
        try {
            const result = ['queries', 'bindings'].includes(body.kind!) ? await this.queries(client, body.calls, body.kind === 'bindings', response) : await traceSpan(() => client.peer.handle(body.call!));
            replies = 'replies' in result ? result.replies : [result];
            const requestId = String(response.getHeader('X-Request-ID') ?? '');
            for (const reply of replies) if (reply.error) {
                if (!reply.error.requestId && /^[a-f0-9-]{36}$/.test(requestId)) reply.error.requestId = requestId;
                const traceId = String(response.getHeader('X-Trace-ID') ?? '');
                if (/^[a-f0-9]{32}$/.test(traceId)) reply.error.traceId = traceId;
            }
            await compressedJson(response, 200, result);
        }
        finally {
            client.active--; client.lastSeen = Date.now();
            recordRequestPhase(response, 'rpcMs', Date.now() - started);
            this.audit?.write({...diagnosticContext(), event: 'application.complete', requestId: String(response.getHeader('X-Request-ID') ?? ''),
                viewTag: viewTag(identity), rpcKind: body.kind, rpcBatchSize: calls.length, rpcOperations: operations,
                ...callDiagnostics(calls, operations, new Set(client.view.root.services.commandBus.list().map(command => command.name))), ...replyDiagnostics(replies),
                durationMs: Date.now() - started });
        }
    }
    private async file(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
        const requestId = String(response.getHeader('X-Request-ID') ?? '');
        let started = performance.now();
        let stage = 'validate', operation = 'file.transfer', active: Client | undefined, bytes: number | undefined;
        const enter = (next: string): void => { stage = next; started = performance.now(); };
        const report = (code?: string) => this.audit?.write({...diagnosticContext(), event: 'file.transfer', requestId,
            operation, stage, bytes, result: code ? 'failure' : 'success', code, durationMs: Math.round(performance.now() - started)});
        try {
            const call = fileCall(request, url);
            operation = call.method === 'readContent' ? 'file.read' : 'file.write';
            enter('view');
            const client = await this.requireClient(this.identity(request, url.searchParams.get('clientId')), response);
            recordRequestPhase(response, 'viewReadyMs', Math.round(performance.now() - started));
            this.acquire(client); active = client;
            enter('body');
            const body = await readFileBody(request, response);
            bytes = body.byteLength; enter('storage');
            if (call.method === 'readContent') {
                bytes = await this.readFile(client, call, body, response);
                report(); return;
            }
            const reply = await client.peer.writeBinary(call, body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer);
            report(reply.error && fileTransferCode(reply.error.code));
            json(response, 200, reply);
            void client.notifications.enqueue();
        } catch (error) {
            report(fileTransferCode(response.getHeader('X-NestOS-View-Expiry-Code') ?? (error as {code?: unknown})?.code));
            throw error;
        } finally {
            if (active) { active.active--; active.lastSeen = Date.now(); }
        }
    }
    private async readFile(client: Client, call: Call, body: Buffer, response: ServerResponse): Promise<number> {
        if (body.byteLength) throw new FSError('EINVAL', 'File read must have an empty body');
        const {bytes, revision} = await client.peer.readBinary(call);
        if (bytes.byteLength > MAX_BODY_BYTES) throw new FSError('EFBIG', 'File transfer is too large');
        response.writeHead(200, {'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': bytes.byteLength,
            'X-File-Revision': encodeURIComponent(JSON.stringify(revision ?? null))});
        response.end(Buffer.from(bytes)); return bytes.byteLength;
    }
    private acquire(client: Client): void {
        if (client.active >= 16) throw new FSError('EBUSY', 'Too many active view requests');
        client.active++;
    }
    private async queries(client: Client, calls: Call[] | undefined, bindings = false, response?: ServerResponse): Promise<{ replies: Reply[]; updates: Reply['updates'] }> {
        if (!Array.isArray(calls) || !calls.length || calls.length > 32 || calls.some(call => !validCall(call) || !(bindings ? client.peer.binding(call) : client.peer.query(call))))
            throw new FSError('EINVAL', 'Only bounded read queries may be batched');
        const replies = await Promise.all(calls.map(call => traceSpan(async () => {
            const started = Date.now();
            const reply = await client.peer.handle(call, false);
            if (diagnosticContext() || Date.now() - started >= 1000 || reply.error) this.audit?.write({...diagnosticContext(),event: 'application.call',
                requestId: String(response?.getHeader('X-Request-ID') ?? ''), operation: client.peer.operationName(call), stage: 'invoke',
                result: reply.error ? 'failure' : 'success', ...replyDiagnostics([reply]), durationMs: Date.now() - started});
            return reply;
        })));
        const started = Date.now(), updates = await client.peer.refresh(replies);
        if (Date.now() - started >= 1000) this.audit?.write({...diagnosticContext(),event: 'application.call', requestId: String(response?.getHeader('X-Request-ID') ?? ''),
            stage: 'snapshots', result: 'success', durationMs: Date.now() - started});
        return { replies, updates };
    }
    private client(identity: string): Promise<Client> {
        let ready = this.clients.get(identity);
        if (!ready) {
            if (this.clients.size >= 128) throw new FSError('EBUSY', 'View limit reached');
            ready = this.createClient(viewTag(identity)); this.clients.set(identity, ready);
            void ready.catch(() => this.clients.delete(identity));
        }
        return ready;
    }
    private async requireClient(identity: string, response: ServerResponse): Promise<Client> {
        const ready = this.clients.get(identity), client = ready && await ready;
        if (!client || this.clients.get(identity) !== ready)
            return this.expire(response, 'VIEW_NOT_FOUND', 'View expired; reconnect the page', identity);
        if (!client.initialized || client.events.destroyed)
            return this.expire(response, client.initialized ? 'VIEW_STREAM_INVALIDATED' : 'VIEW_NOT_INITIALIZED', 'View expired; reconnect the page', identity);
        client.lastSeen = Date.now();
        return client;
    }
    private expire(response: ServerResponse, code: string, message: string, identity?: string): never {
        response.setHeader('X-NestOS-View-Expired', '1');
        response.setHeader('X-NestOS-View-Expiry-Code', code);
        this.audit?.write({...diagnosticContext(),event: 'view.expired', requestId: String(response.getHeader('X-Request-ID') ?? ''),
            operation: 'view.resume', stage: 'validate', result: 'failure', code, durationMs: 0,
            ...(identity ? {viewTag: viewTag(identity)} : {})});
        throw new FSError('ECAPABILITY', message);
    }
    private async createClient(tag: string): Promise<Client> {
        const view = await createHostedView(await this.runtime, this.configurationReadonly, this.terminalDirectory, this.remoteStore, this.allowHostTerminals, this.userId, this.modules);
        const events = new ViewEventStream(event => this.audit?.write({...diagnosticContext(), event: 'view.stream.interrupted',
            operation: 'view.stream', stage: 'publish', result: 'failure', operationId: randomUUID(), viewTag: tag, durationMs: 0, ...event}));
        const client = { view, lastSeen: Date.now(), active: 0, initialized: false, pending: new Map(), events } as Client;
        client.peer = new RpcPeer('server', async call => {
            if (call.notification) return client.notifications.enqueue(call);
            if (client.events.destroyed) throw new FSError('EIO', 'View event stream is disconnected');
            if (client.pending.size >= 128) throw new FSError('EBUSY', 'Too many active view callbacks');
            const id = randomUUID(), updates: Reply['updates'] = [];
            return new Promise<Reply>((resolve, reject) => {
                // Isolate slow callback timeouts to the callback itself; never terminate the shared SSE stream.
                const timer = setTimeout(() => { client.pending.delete(id); reject(new FSError('EIO', 'View callback timed out')); }, 30000);
                client.pending.set(id, { resolve, reject, timer });
                client.events.write(`data: ${JSON.stringify({ id, call, updates })}\n\n`);
            });
        }, error => console.warn('[View] Callback failed', error), undefined, domains => view.prepare(client.peer, domains));
        client.updateReads = new ViewUpdateReads(this.audit);
        client.notifications = new ViewNotifications(() => client.events, () => client.initialized ? client.peer.refresh() : Promise.resolve([]),
            error => console.warn('[View] Notifications failed', error), 16, (data, fallback, detail) => client.updateReads.stage(data, fallback, detail));
        client.peer.onInvalidated(() => { void client.notifications.enqueue(); });
        return client;
    }
    private async stream(request: IncomingMessage, response: ServerResponse, url: URL, authorize?: () => Promise<boolean>): Promise<void> {
        if (request.method !== 'GET') throw new FSError('EINVAL', 'Expected event subscription');
        const identity = this.identity(request, url.searchParams.get('clientId')), resume = url.searchParams.has('after');
        if (resume && url.searchParams.get('version') !== String(RPC_VERSION)) {
            this.expire(response, 'VIEW_PROTOCOL_MISMATCH', 'Unsupported view protocol version');
        }
        const client = await (resume ? this.requireClient(identity, response) : this.client(identity));
        const after = resume ? Number(url.searchParams.get('after')) : 0;
        if (!client.events.canResume(after)) {
            this.expire(response, 'VIEW_HISTORY_EXPIRED', 'View event history expired; reconnect the page');
        }
        if(!responseOpen(response))return;
        client.lastSeen = Date.now(); client.stream = response;
        const operationId=randomUUID();
        startViewHeartbeat(response,{authorize,current:()=>client.stream===response,seen:()=>{client.lastSeen=Date.now();},
            failed:(stage,error,durationMs)=>{const code=(error as {code?:unknown})?.code;
                this.audit?.write({...diagnosticContext(),event:'view.stream.failed',operation:'view.stream',operationId,stage,result:'failure',durationMs,
                    code:typeof code==='string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)?code:'VIEW_STREAM_FAILED'});}});
        const detach = () => {
            if (client.stream !== response) return;
            client.stream = undefined; client.lastSeen = Date.now();
        };
        response.once('close', detach);
        response.once('finish', detach);
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
            'X-NestOS-View-Resume': '1', ...(resume ? {'X-NestOS-View-Head': String(client.events.head)} : {})});
        client.events.attach(response, after, resume || url.searchParams.get('resume') === '1');
        if(responseOpen(response))writeText(response, ': connected\n\n');
    }
    private async closeView(identity: string, response: ServerResponse): Promise<void> {
        const started = Date.now(), existed = this.clients.has(identity);
        const fields = {event: 'view.close', operation: 'view.release', stage: 'client', viewTag: viewTag(identity),
            requestId: String(response.getHeader('X-Request-ID') ?? ''), existed};
        try {
            await this.release(identity);
            this.audit?.write({...fields, result: 'success', durationMs: Date.now() - started});
            json(response, 200, {});
        } catch (error) {
            this.audit?.write({...fields, result: 'failure', code: 'VIEW_CLIENT_RELEASE_FAILED', durationMs: Date.now() - started});
            throw error;
        }
    }
    private async releaseIdle(): Promise<void> {
        for (const [id, ready] of this.clients) {
            const client = await ready.catch(() => undefined);
            if (!client || this.clients.get(id) !== ready || client.stream || client.pending.size || client.active) continue;
            const idleMs = Date.now() - client.lastSeen;
            if (idleMs <= DISCONNECTED_VIEW_TTL_MS) continue;
            const started = Date.now(), fields = {event: 'view.released', operation: 'view.release', viewTag: viewTag(id), stage: 'idle', idleMs};
            try {
                await this.release(id);
                this.audit?.write({...fields, result: 'success', code: 'VIEW_IDLE_EXPIRED', durationMs: Date.now() - started});
            } catch {
                this.audit?.write({...fields, result: 'failure', code: 'VIEW_IDLE_RELEASE_FAILED', durationMs: Date.now() - started});
            }
        }
    }
    private async release(identity: string): Promise<void> {
        const ready = this.clients.get(identity); if (!ready) return; this.clients.delete(identity);
        const client = await ready; client.stopObservation?.(); client.notifications.close(); client.events.end(); client.updateReads.clear();
        for (const pending of client.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('View closed')); }
        client.pending.clear(); await client.peer.close(); await client.view.close();
    }
    endStreams(): void { for (const ready of this.clients.values()) void ready.then(client => client.stream?.end()); }
    async close(): Promise<void> {
        clearInterval(this.sweep); this.endStreams();
        const results = await Promise.allSettled([...this.clients.keys()].map(id => this.release(id)));
        const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (this.ownsRuntime) await this.runtime.then(runtime => runtime.dispose()).catch(error => errors.push(error));
        if (errors.length) throw new AggregateError(errors, 'HTTP host cleanup failed');
    }

}
function fileTransferCode(code: unknown): string {
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'FILE_TRANSFER_FAILED';
}
async function readFileBody(request: IncomingMessage, response: ServerResponse): Promise<Buffer> {
    const started = performance.now();
    try {return await readBytes(request);}
    finally {recordRequestPhase(response, 'bodyReadMs', Math.round(performance.now() - started));}
}
async function readApplicationBody(request: IncomingMessage, response: ServerResponse) {
    const started = Date.now();
    try { return await readJson(request,metrics=>{for(const [key,value] of Object.entries(metrics))if(typeof value==='number')recordRequestPhase(response,key as keyof typeof metrics,value);}); }
    finally { recordRequestPhase(response, 'bodyReadMs', Date.now() - started); }
}
function validCall(call: Call | undefined): call is Call {
    return !!call && typeof call.target === 'string' && typeof call.method === 'string' && Array.isArray(call.args);
}
function fileCall(request: IncomingMessage, url: URL): Call {
    if (request.method !== 'POST' || request.headers['content-type'] !== 'application/octet-stream') throw new FSError('EINVAL', 'Expected file transfer');
    if (url.searchParams.get('version') !== String(RPC_VERSION)) throw new FSError('ECAPABILITY', 'Unsupported view protocol version');
    const header = request.headers['x-view-call'];
    if (typeof header !== 'string' || header.length > 8192) throw new FSError('EINVAL', 'Invalid file transfer metadata');
    let call: Call;
    try { call = JSON.parse(decodeURIComponent(header)); } catch { throw new FSError('EINVAL', 'Malformed file transfer metadata'); }
    if (!validCall(call) || (call.method !== 'readContent' && call.method !== 'writeContent'))
        throw new FSError('EINVAL', 'Invalid file capability call');
    return call;
}
