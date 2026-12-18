import {HTTP_REQUEST_TIMEOUT_MS} from './request-timeout';
import {SseParser, computeEqualJitterDelayMs, type SseFrame} from '@nestos/appbus/client';
import {BusError} from '@nestos/appbus/core';
import type {ApplicationViewEvent, OpenViewRequest} from '@nestos/app-contracts/services';
import {SnapshotCache, type CachedReply} from './snapshot-cache';
import {ApplicationObservation} from './application-observation';
import {observeInitialToolbox} from './toolbox-observation';
import type { HostedApplicationClient, HostedFileText } from '@nestos/app-contracts/services';
import { FSError } from '@nestos/vfs-core/protocol';
import { RpcPeer } from '../application/peer';
import type { Reply, CallbackRequest, Call, WireValue } from '../rpc/protocol';
import { RPC_VERSION } from '../rpc/protocol';
import { installViewProjections } from '../application/projections';
import {prepareFileObserver} from '../application/file-observers';
import { QueryBatcher } from './query-batcher';
import { installFileTransport } from './file-transport';
import { ViewExpiredError } from './view-expired';
import {PreparedUpdateReader} from './prepared-update-reader';
import type {PreparedHttpBootstrap} from './startup';

type OrderedNotifications = {calls?: Call[]; viewEvents?: ApplicationViewEvent[]};

function consumeInitialText(packet: Reply & {fileText?: HostedFileText}, prepared?: PreparedHttpBootstrap) {
    const value = packet.fileText, target = prepared?.options.startup;
    if (!value) return;
    delete packet.fileText;
    if (target?.fileText && value.kind === target.fileWorkspace && value.path === target.filePath
        && typeof value.text === 'string' && typeof value.revision === 'string' && value.revision) return value;
}

function attachInitialText(view: HostedApplicationClient['initialWorkspace'], value?: HostedFileText) {
    if (!value || !view || !('files' in view) || view.kind !== value.kind) return;
    const {metadata} = view;
    if (metadata?.node?.type === 'file' && metadata.node.path === value.path && metadata.revision === view.files.fs.revision)
        view.metadata = {...metadata, initialText: value};
}

type NotificationPacket = Partial<CallbackRequest> & Pick<Reply, 'updates' | 'requestId'> & OrderedNotifications & {
    updatesRead?: string; fallback?: OrderedNotifications & {targets: string[]};
};
const maxNotificationCount = 256;
const maxEventBytes = 2 * 1024 * 1024;
const snapshotOrderingGraceMs = 1000;
interface UpdateSource {source: string; requestId?: string}
export interface HttpViewStartOptions {initialView?: OpenViewRequest; snapshots?: SnapshotCache; prepared?: PreparedHttpBootstrap; deferEvents?:boolean; eventsOnDemand?: boolean;}

/** HTTP commands are never automatically replayed after an unknown outcome. */
export class HttpViewClient {
    readonly peer: RpcPeer;
    private readonly applicationObservation = new ApplicationObservation();
    private readonly abort = new AbortController();
    private readonly preparedUpdates = new PreparedUpdateReader<NotificationPacket | undefined, {id: string; recover: boolean}>(this.abort.signal,
        update => this.getPreparedUpdate(update), (error, retry) => {
            this.showDisconnected(error, 'updates-read');
            console.warn('[View] Prepared update read retry', {...safeFailure(error), ...retry,
                operation: 'view.update', stage: 'transport.retry', result: 'retrying', clientId: this.clientId});
        }, () => this.canReconnect());
    private listening?: Promise<void>;
    private streamAbort = new AbortController();
    private lastEventId = 0;
    private appliedEventId = 0;
    private readonly appliedAhead = new Set<number>();
    private resumeBoundary?: {head: number; frameSeen: boolean};
    private resumable = false;
    private reconnectAttempt = 0;
    private lastStreamActivity = 0;
    private streamConnected = false;
    private expired?: ViewExpiredError;
    private wake?: () => void;
    private callbacks: Promise<void> = Promise.resolve();
    private closing = false;
    private closeTask?: Promise<void>;
    private disconnected = false;
    private updateFailed = false;
    private pendingNotifications = 0;
    private notificationBytes = 0;
    private notificationStarted = 0;
    private initialized!: () => void;
    private readonly ready = new Promise<void>(resolve => { this.initialized = resolve; });
    private readonly queries: QueryBatcher;
    private readonly bindings: QueryBatcher;
    private eventsOnDemand = false;
    constructor(private readonly clientId: string, private readonly url = '/api/application', private readonly fetcher = globalThis.fetch.bind(globalThis), private readonly onDisconnected?: (error: unknown) => void,
        private readonly onUpdateError?: (error: unknown) => void, private readonly onReconnected?: () => void, private readonly onDiagnostic?: (error: unknown) => void,
        private readonly canReconnect: () => boolean = () => true) {
        this.queries = this.batcher('queries'); this.bindings = this.batcher('bindings');
        this.peer = new RpcPeer('client', call => this.sendCall(call),
            error => this.reportPeer(error), installViewProjections);
        installFileTransport(this.peer, this.url, this.clientId, this.abort.signal, (input, init) => this.request(input, init),
            undefined, (updates, requestId) => this.refreshAfterFileWrite(updates, requestId));
    }
    private refreshAfterFileWrite(updates: WireValue[], requestId?: string): void {
        const started = performance.now();
        void this.applyViewUpdates(updates, {source:'file-write-receipt',requestId}).catch(error => {
            if (this.abort.signal.aborted) return;
            console.warn('[View] File write view refresh failed', {...safeFailure({requestId}), ...safeFailure(error),
                operation: 'view.update', stage: 'file-write-receipt', result: 'failure', durationMs: Math.round(performance.now() - started)});
            this.showUpdateError(error);
        });
    }
    private sendCall(call: Call): Promise<Reply> {
        if (this.eventsOnDemand && !this.deferredEventStart && this.peer.needsCallbackTransport(call))
            return this.startDeferredEvents().then(() => this.sendCall(call));
        if (this.peer.remoteQuery(call)) return this.queries.query(call);
        if (this.peer.remoteBinding(call)) return this.bindings.query(call);
        const request = this.post({kind: 'call', call});
        if (call.method === 'manageRemoteSession' || call.method === 'manageRemoteSessions' || call.method === 'requestArchivedNativeDeletion')
            return request.then(reply => this.nativeManagementReceipt(reply, call.method));
        return request.then(async reply => {
            if (!reply.updates?.length) return reply;
            await this.applyViewUpdates(reply.updates, {source:'call',requestId:reply.requestId});
            return {...reply, updates: undefined};
        });
    }
    private nativeManagementReceipt(reply: Reply, method: string): Reply {
        // The receipt is data-only. A missing view update must not invalidate a committed write.
        if (reply.updates?.length) void this.applyViewUpdates(reply.updates, {source:'native-management-receipt',requestId:reply.requestId})
            .catch(error => {
                console.warn('[View] Native management view refresh failed', {...safeFailure(error),
                    operation: 'view.update', stage: 'native-management-receipt', requestId: reply.requestId, method});
            });
        return {...reply, updates: undefined};
    }
    private reportPeer(error: unknown): void {
        if (this.expired && error === this.expired) return;
        const decodeFailure = error as {code?: string; remoteCode?: string; durationMs?: number};
        if (decodeFailure?.code === 'RPC_STALE_VIEW_FIELD') {
            console.warn('[View] Retired field discarded', {...safeFailure(error), operation: 'view.update',
                result: 'discarded', clientId: this.clientId, lastEventId: this.lastEventId, durationMs: decodeFailure.durationMs});
            return;
        }
        if (decodeFailure?.remoteCode === 'RPC_CAPABILITY_REFERENCE_UNKNOWN') {
            const diagnostic = {...safeFailure(error), operation: 'rpc.reply', result: 'failure', durationMs: decodeFailure.durationMs};
            console.error('[View] Capability diagnostic', diagnostic);
            try {this.onDiagnostic?.(error);} catch { /* Diagnostics cannot interrupt decoding. */ }
            return;
        }
        if((error as {code?:string})?.code!=='RPC_METHOD_UNSUPPORTED'){console.error('[View]',safeFailure(error));return;}
        console.warn('[View] Capability diagnostic',safeFailure(error));
        try {this.onDiagnostic?.(error);} catch { /* Diagnostics cannot interrupt decoding. */ }
    }
    private batcher(kind: 'queries' | 'bindings'): QueryBatcher {
        return new QueryBatcher(calls => this.post({ kind, calls }).then(reply => {
            if (reply.error) throw new Error(reply.error.message);
            const replies = reply.replies!; if (replies[0]) replies[0].updates = reply.updates; return replies;
        }), (updates, requestId) => updates?.length ? this.applyViewUpdates(updates, {source:kind,requestId}) : undefined);
    }
    async start(options: HttpViewStartOptions = {}): Promise<HostedApplicationClient> {
        this.eventsOnDemand = options.eventsOnDemand === true;
        const snapshots = options.prepared?.snapshots ?? options.snapshots ?? new SnapshotCache();
        const prepared = options.prepared?.claim(this.clientId, this.url, this.abort.signal);
        if (!options.prepared) await snapshots.load();
        const stream = options.deferEvents?undefined:this.startEventStream(); void stream?.catch(() => {});
        const packet = await (prepared ?? this.post({kind: 'bootstrap', initialView: options.initialView, knownSnapshots: snapshots.known()}));
        const fileText = consumeInitialText(packet, options.prepared);
        const reply = await this.expandBootstrap(packet, snapshots);
        if (reply.error) throw new Error(reply.error.message);
        this.peer.applyUpdates(reply.updates);
        const root = this.peer.decode(reply.value!) as HostedApplicationClient;
        if (root.releaseInitialFiles) attachInitialText(root.initialWorkspace, fileText);
        this.bindInitialObservation(root);
        this.initialized();
        if(stream){await stream;await this.callbacks;}
        return root;
    }
    private deferredEventStart?:Promise<void>;
    private catalogs?: Promise<void>;
    prepareCatalogs(): Promise<void> {
        return this.catalogs ??= this.post({kind: 'bootstrap-catalogs'}).then(async reply => {
            if (!Array.isArray(reply.updates)) throw new FSError('EIO', 'Invalid catalog response');
            await this.applyViewUpdates(reply.updates, {source:'bootstrap-catalogs', requestId:reply.requestId});
        }).catch(error => {this.catalogs = undefined; throw error;});
    }
    startDeferredEvents():Promise<void> {
        return this.deferredEventStart??=this.startEventStream(true);
    }
    private async startEventStream(resume=false): Promise<void> {
        let response: Response;
        try { response = await this.subscribe(resume); }
        catch (error) {
            // Bootstrap data is already usable; a transient failure to open the stream must not fail startup.
            if (this.closing || this.abort.signal.aborted) return;
            this.showDisconnected(error, 'events');
            void this.recoverStream();
            return;
        }
        this.resumable = response.headers.get('X-NestOS-View-Resume') === '1';
        this.listening = this.listen(response.body!);
        void this.listening.catch(error => this.showUpdateError(error));
    }
    /** Reconnect in the background with backoff + resume so reads keep flowing while the stream recovers. */
    private async recoverStream(): Promise<void> {
        const response = await this.reconnect();
        if (!response?.body) return;
        this.resumable = true;
        this.listening = this.listen(response.body);
        void this.listening.catch(failure => this.showUpdateError(failure));
    }
    private async expandBootstrap(packet: Reply, snapshots: SnapshotCache): Promise<Reply> {
        if (!('payload' in packet)) return packet;
        try {return await snapshots.unpack(packet as unknown as CachedReply) as unknown as Reply;}
        catch (error) {
            if (!(error instanceof FSError) || error.code !== 'ENOENT') throw error;
            // This only re-reads the already prepared reply; opening and activation are not replayed.
            return this.post({kind: 'bootstrap-data'});
        }
    }
    private bindInitialObservation(root: HostedApplicationClient): void {
        const workspace = root.initialWorkspace;
        if (workspace?.kind === 'toolbox' && workspace.observed)
            workspace.toolbox = observeInitialToolbox(workspace.toolbox, this.applicationObservation, error => this.rejectObservation(error));
        if (root.releaseInitialFiles) this.bindInitialFiles(root, root.releaseInitialFiles);
        if (!root.initialView) return;
        const remote = root.initialView.observation, observation = this.applicationObservation;
        observation.initialize(root.initialView.cursor);
        root.initialView.observation = {
            getViewCursor: () => observation.getCursor(),
            getSessionBaseline: () => remote.getSessionBaseline(),
            observeView: async (after, listener) => observation.observe(after, listener),
            dispose: () => remote.dispose(),
        };
    }
    private retryFileRelease?: () => Promise<void>;
    private bindInitialFiles(root: HostedApplicationClient, release: () => Promise<void>): void {
        const view = root.initialWorkspace;
        const files = view && 'files' in view ? view.files : view && 'navigation' in view
            ? view.navigation.files : root.initialNotesNavigation?.files;
        if (!files || root.initialView) throw new FSError('EINVAL', 'Invalid initial file observation');
        const dispose = () => {
            if (!this.closing) void release().catch(error => {
                if (this.disconnected && !this.closing) this.retryFileRelease = release;
                this.reportPeer(error);
            });
        };
        prepareFileObserver(files.fs, listener => {
            try {
                const stop = this.applicationObservation.observe(0, event => {
                    if (event.topic === 'navigation') listener(event.value);
                });
                return () => {stop(); dispose();};
            } catch (error) {return this.rejectObservation(error);}
        });
        delete root.releaseInitialFiles;
    }
    private rejectObservation(error: unknown): never {
        this.showUpdateError(error);
        void this.close().catch(failure => this.reportPeer(failure));
        throw error;
    }
    private async post(body: {kind: string; [key: string]: unknown}, signal = this.abort.signal): Promise<Reply & { replies?: Reply[] }> {
        const calls = body.kind === 'call' ? [body.call as Call] : (body.calls ?? []) as Call[];
        const method = calls.length === 1 ? calls[0]?.method : undefined;
        const response = await this.postRequest(body, { method: 'POST', headers: { 'Content-Type': 'application/json',
            'X-NestOS-RPC-Kind':body.kind,'X-NestOS-RPC-Batch-Size':String(calls.length),
            'X-NestOS-RPC-Methods':[...new Set(calls.map(call=>call?.method).filter(name=>typeof name==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)))].slice(0,32).join(','),...(calls.some(call => call?.method === 'reportClientDiagnostic') ? {'X-NestOS-Diagnostic':'1'} : {}),
            ...(method && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(method) ? {'X-NestOS-RPC-Method':method} : {}) },
            body: JSON.stringify({ ...body, clientId: this.clientId, version: RPC_VERSION }),
            ...(body.kind === 'close' && {keepalive: true}), signal }).catch(error => {
                if (body.kind === 'call' && (error as {code?:string})?.code === 'HTTP_CONNECTION_LOST') Object.assign(error, {outcome:'unknown'});
                throw error;
            });
        return this.readReply(response, body.kind);
    }
    private async readReply(response: Response, kind: string): Promise<Reply & {replies?: Reply[]}> {
        let reply: Reply & {replies?: Reply[]};
        try {reply = await response.json() as typeof reply;}
        catch (error) {
            const detail = error as {code?:string;name?:string;clientRequestId?:string};
            const code = detail.code && ['HTTP_RESPONSE_INVALID','HTTP_RESPONSE_READ_FAILED','HTTP_REQUEST_ABORTED'].includes(detail.code) ? detail.code
                : detail.name === 'SyntaxError' ? 'HTTP_RESPONSE_INVALID' : detail.name === 'AbortError' ? 'HTTP_REQUEST_ABORTED' : 'HTTP_RESPONSE_READ_FAILED';
            const invalid = code === 'HTTP_RESPONSE_INVALID';
            const failure = Object.assign(new Error(`Application response could not be ${invalid?'decoded':'read'} (HTTP ${response.status})`),
                {code,stage:invalid?'response.decode':'response.body',requestId:response.headers.get('X-Request-ID') ?? undefined,
                    ...(kind === 'call' ? {outcome:'unknown'} : {}),clientRequestId:(error as {clientRequestId?:string})?.clientRequestId});
            throw failure;
        }
        if (!response.ok) throw Object.assign(new Error(reply.error?.message ?? 'View request failed'), reply.error);
        const requestId = response.headers.get('X-Request-ID');
        if (requestId && /^[a-f0-9-]{36}$/i.test(requestId)) {
            reply.requestId = requestId;
            for (const item of reply.replies ?? []) item.requestId = requestId;
        }
        this.showReconnected();
        return reply;
    }
    /** Only classified read batches may retry after a lost transport; commands remain uncertain. */
    private async postRequest(body: {kind: string}, init: RequestInit): Promise<Response> {
        const headers = new Headers(init.headers);headers.set('X-NestOS-RPC-Attempt','1');
        try {return await this.request(this.url,{...init,headers});}
        catch(error){
            if(body.kind!=='queries'||!this.streamConnected||!this.canReconnect()||this.abort.signal.aborted||(error as {code?:string})?.code!=='HTTP_CONNECTION_LOST')throw error;
            console.warn('[View] Read batch retry',{...safeFailure(error),operation:'http.query',stage:'transport.retry',result:'retrying',attempt:2});
            // Yield once so a failed keep-alive connection can be replaced without replaying a mutation.
            await new Promise<void>(resolve=>setTimeout(resolve,100));this.abort.signal.throwIfAborted();
            if (!this.canReconnect()) throw error;
            headers.set('X-NestOS-RPC-Attempt','2');
            return this.request(this.url,{...init,headers});
        }
    }
    private async request(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        if (this.expired) throw this.expired;
        const response = await this.fetcher(input, init).catch(error => {
            if (this.abort.signal.aborted || init?.signal?.aborted) throw error;
            const network = error instanceof TypeError || (error as {name?:string})?.name === 'NetworkError';
            const clientRequestId = (error as {clientRequestId?:string})?.clientRequestId;
            const failure = network ? Object.assign(new Error('Application connection interrupted'), {code:'HTTP_CONNECTION_LOST',stage:'transport.fetch',cause:error,
                ...(typeof clientRequestId === 'string' && /^[a-f0-9-]{36}$/.test(clientRequestId) ? {clientRequestId} : {})}) : error;
            this.showDisconnected(failure);
            throw failure;
        });
        if (viewExpired(response)) this.rejectExpired(response, 'request');
        return response;
    }
    private rejectExpired(response: Response, stage: 'request' | 'events', hint?: string): never {
        void response.body?.cancel().catch(() => {});
        if (!this.expired) {
            const reason = hint ?? response.headers.get('X-NestOS-View-Expiry-Code');
            const id = response.headers.get('X-Request-ID');
            this.expired = new ViewExpiredError(reason && /^VIEW_[A-Z_]{1,64}$/.test(reason) ? reason : undefined,
                id && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : undefined);
            this.abort.abort(); this.wake?.();
            console.warn('[View] Expired', {operation: 'http.view', stage, result: 'failure', code: this.expired.viewReason,
                requestId: this.expired.requestId, clientId: this.clientId, lastEventId: this.lastEventId, appliedEventId: this.appliedEventId});
            if (!this.closing) this.onDisconnected?.(this.expired);
        }
        throw this.expired;
    }
    private async subscribe(resume: boolean): Promise<Response> {
        this.streamAbort = new AbortController();
        const after = this.appliedEventId;
        const timer = setTimeout(() => this.streamAbort.abort(), HTTP_REQUEST_TIMEOUT_MS);
        try {
            const response = await this.fetcher(`${this.url}/events?clientId=${encodeURIComponent(this.clientId)}&resume=1${resume ? `&after=${after}&version=${RPC_VERSION}` : ''}`, {
                signal: AbortSignal.any([this.abort.signal, this.streamAbort.signal]), cache: 'no-store', redirect: 'error' });
            if (viewExpired(response)) this.rejectExpired(response, 'events');
            if (!response.ok || !response.body) { await response.body?.cancel(); throw new FSError('EIO', `View subscription failed (${response.status})`); }
            if (resume && response.headers.get('X-NestOS-View-Resume') !== '1')
                this.rejectExpired(response, 'events', 'VIEW_RESUME_UNSUPPORTED');
            this.resumeBoundary = resume ? this.readResumeBoundary(response, after) : undefined;
            this.streamConnected = true; this.lastStreamActivity = Date.now();
            return response;
        } finally { clearTimeout(timer); }
    }
    private readResumeBoundary(response: Response, after: number): {head: number; frameSeen: boolean} | undefined {
        const value = response.headers.get('X-NestOS-View-Head');
        if (value === null) return;
        const head = Number(value);
        if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(head) || head < Math.max(after, this.lastEventId))
            this.rejectExpired(response, 'events', 'VIEW_RESUME_HEAD_INVALID');
        return {head, frameSeen: false};
    }
    private async listen(body: ReadableStream<Uint8Array>): Promise<void> {
        while (!this.abort.signal.aborted && !this.updateFailed && !this.closing) {
            const connectedAt = Date.now();
            try { await this.consume(body); } catch (error) {
                if (this.abort.signal.aborted || this.updateFailed || this.closing) return;
                this.streamConnected = false; this.showDisconnected(error, 'events');
            }
            if (!this.resumable || this.abort.signal.aborted || this.updateFailed || this.closing) return;
            this.streamConnected = false;
            // Headers alone do not prove a healthy stream; reset only after a stable connection.
            if (Date.now() - connectedAt >= 15000) this.reconnectAttempt = 0;
            await this.ready;
            const response = await this.reconnect(); if (!response?.body) return;
            body = response.body;
        }
    }
    private async reconnect(): Promise<Response | undefined> {
        while (!this.abort.signal.aborted && !this.updateFailed && !this.closing) {
            if (!this.canReconnect()) await this.pause();
            else if (this.reconnectAttempt > 0) {
                const delay = computeEqualJitterDelayMs({attempt: this.reconnectAttempt - 1, baseMs: 1000, maxMs: 15000});
                await this.pause(delay);
            }
            if (this.abort.signal.aborted || this.updateFailed || this.closing) return;
            if (!this.canReconnect()) continue;
            this.reconnectAttempt += 1;
            try { return await this.subscribe(true); } catch {
                if (this.abort.signal.aborted) return;
            }
        }
    }
    retryConnection(): void {
        if (this.abort.signal.aborted || this.closing || this.updateFailed || !this.canReconnect()) return;
        this.preparedUpdates.retry();
        if (this.wake) {this.wake(); return;}
        if (this.streamConnected && Date.now() - this.lastStreamActivity >= 30000) this.streamAbort.abort();
    }
    private pause(delay?: number): Promise<void> {
        return new Promise(resolve => {
            const done = () => { clearTimeout(timer); this.abort.signal.removeEventListener('abort', done); this.wake = undefined; resolve(); };
            const timer = delay === undefined ? undefined : setTimeout(done, delay); this.wake = done;
            this.abort.signal.addEventListener('abort', done, { once: true });
        });
    }
    private async consume(body: ReadableStream<Uint8Array>): Promise<void> {
        const reader = body.getReader();
        const signal = AbortSignal.any([this.abort.signal, this.streamAbort.signal]);
        const cancel = () => { void reader.cancel().catch(() => {}); };
        signal.addEventListener('abort', cancel, {once: true});
        const pending: Array<{kind: 'comment'; text: string} | {kind: 'frame'; frame: SseFrame}> = [];
        const parser = new SseParser({
            onFrame: frame => pending.push({kind: 'frame', frame}),
            onComment: text => pending.push({kind: 'comment', text}),
        }, {maxFrameBytes: maxEventBytes});
        let idle: ReturnType<typeof setTimeout> | undefined;
        try {
            while (!signal.aborted) {
                idle = setTimeout(() => this.streamAbort.abort(), 45000);
                const chunk = await reader.read(); if (chunk.done) throw new FSError('EIO', 'View stream disconnected');
                this.lastStreamActivity = Date.now();
                clearTimeout(idle);
                try { parser.feed(chunk.value); } catch (error) {
                    if (error instanceof BusError && error.code === 'BACKPRESSURE_OVERFLOW') {
                        this.showUpdateError(viewUpdateFailure('VIEW_EVENT_TOO_LARGE', 'View event is too large', 'EBUSY'));
                        return;
                    }
                    throw error;
                }
                while (pending.length > 0 && !signal.aborted) {
                    const item = pending.shift()!;
                    if (!await this.handleParsedItem(item) || signal.aborted) return;
                }
            }
        } finally { clearTimeout(idle); signal.removeEventListener('abort', cancel); await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    private async handleParsedItem(item: {kind: 'comment'; text: string} | {kind: 'frame'; frame: SseFrame}): Promise<boolean> {
        if (item.kind === 'comment') {
            const boundary = this.resumeBoundary;
            if (boundary) {
                if (item.text === 'connected' && this.lastEventId < boundary.head) {
                    this.showUpdateError(viewUpdateFailure('VIEW_RESUME_REPLAY_INCOMPLETE', 'View replay ended before the advertised sequence'));
                    return false;
                }
                boundary.frameSeen = true;
            }
            this.showReconnected();
            return true;
        }
        const ok = await this.consumeSseFrame(item.frame);
        if (!ok) return false;
        if (this.resumeBoundary) this.resumeBoundary.frameSeen = true;
        this.showReconnected();
        return true;
    }
    private async consumeSseFrame(frame: SseFrame): Promise<boolean> {
        const bytes = new TextEncoder().encode(frame.data).byteLength;
        if (bytes > maxEventBytes) {this.showUpdateError(viewUpdateFailure('VIEW_EVENT_TOO_LARGE', 'View event is too large', 'EBUSY')); return false;}
        try {
            if (this.resumable && frame.id === undefined) throw viewUpdateFailure('VIEW_EVENT_SEQUENCE_MISSING', 'View event sequence is missing');
            const id = frame.id !== undefined ? Number(frame.id) : undefined;
            if (id !== undefined) {
                if (!Number.isSafeInteger(id) || id < 1 || id > this.lastEventId + 1) throw viewUpdateFailure('VIEW_EVENT_SEQUENCE_GAP', 'View event sequence gap');
                if (id <= this.lastEventId) return true;
                this.lastEventId = id;
            }
            const packet = JSON.parse(frame.data);
            if (!packet || typeof packet !== 'object' || Array.isArray(packet)) throw viewUpdateFailure('VIEW_EVENT_INVALID', 'Invalid view event');
            // Blocking replies remain independent of notification delivery.
            if (packet.id) void this.applyEvent(packet, id).catch(error => this.showUpdateError(error));
            else return await this.enqueueNotification(packet, bytes, id);
            return true;
        } catch (error) { this.showUpdateError(error); this.abort.abort(); return false; }
    }
    private async enqueueNotification(packet: NotificationPacket, bytes: number, id?: number): Promise<boolean> {
        const count = Math.max(1, (packet.calls?.length ?? 0) + (packet.viewEvents?.length ?? 0));
        const full = () => this.pendingNotifications + count > maxNotificationCount || this.notificationBytes + bytes > maxEventBytes;
        // Network chunks and resumed journals may burst. Yield once without waiting for blocked callbacks.
        if (this.pendingNotifications && full()) await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (this.abort.signal.aborted) return false;
        if (full()) {
            this.notificationOverflow(count, bytes); return false;
        }
        if (!this.pendingNotifications) this.notificationStarted = Date.now();
        this.pendingNotifications += count; this.notificationBytes += bytes;
        this.callbacks = this.callbacks.then(() => this.applyEvent(packet, id)).catch(error => this.showUpdateError(error))
            .finally(() => { this.pendingNotifications -= count; this.notificationBytes -= bytes; });
        return true;
    }
    private async applyEvent(packet: NotificationPacket, id?: number): Promise<void> {
        await this.callback(packet);
        if (id === undefined || this.abort.signal.aborted) return;
        if (id === this.appliedEventId + 1) {
            this.appliedEventId = id;
            while (this.appliedAhead.delete(this.appliedEventId + 1)) this.appliedEventId++;
        } else {
            if (this.appliedAhead.size >= maxNotificationCount)
                throw viewUpdateFailure('VIEW_ACK_WINDOW_FULL', 'View acknowledgement window is full', 'EBUSY');
            this.appliedAhead.add(id);
        }
        this.showReconnected();
    }
    private notificationOverflow(count: number, bytes: number): void {
        const error = Object.assign(new FSError('EBUSY', 'View notification queue is full'), {
            operation: 'view.notification', stage: 'enqueue', result: 'failure', clientId: this.clientId,
            reason: this.pendingNotifications + count > maxNotificationCount ? 'NOTIFICATION_COUNT_LIMIT' : 'NOTIFICATION_BYTES_LIMIT',
            pendingNotifications: this.pendingNotifications, notificationBytes: this.notificationBytes,
            incomingNotifications: count, incomingBytes: bytes, lastEventId: this.lastEventId,
            maxNotifications: maxNotificationCount, maxBytes: maxEventBytes,
            durationMs: this.pendingNotifications ? Date.now() - this.notificationStarted : 0,
        });
        this.showUpdateError(error);
    }
    private async callback(packet: NotificationPacket): Promise<void> {
        await this.ready;
        if (this.abort.signal.aborted) return;
        if (packet.updatesRead !== undefined) packet = await this.readNotification(packet.updatesRead, packet.fallback);
        if (this.abort.signal.aborted) return;
        await this.applyViewUpdates(packet.updates, {source:'notification', requestId:packet.requestId});
        for (const event of packet.viewEvents ?? []) this.applicationObservation.receive(event);
        for (const call of packet.calls ?? (packet.call ? [packet.call] : [])) {
            const reply = await this.peer.handle(call);
            if (packet.id) await this.post({ kind: 'reply', id: packet.id, reply });
            else if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error);
        }
    }
    private async applyViewUpdates(updates: WireValue[] | undefined, source: UpdateSource): Promise<void> {
        try {this.peer.applyUpdates(updates);}
        catch (error) {
            if ((error as {remoteCode?: string})?.remoteCode !== 'RPC_CAPABILITY_REFERENCE_UNKNOWN') throw error;
            const targets = this.peer.missingUpdateIds(updates);
            if (!targets.length || targets.length > 64) throw error;
            this.abort.signal.throwIfAborted();
            // A concurrent HTTP reply may have published a child the stream references first.
            await this.syncSnapshots(targets, updates, source, 'RPC_CAPABILITY_REFERENCE_UNKNOWN');
            this.abort.signal.throwIfAborted();
            this.peer.applyUpdates(updates);
        }
        try {await this.peer.waitUpdates(updates, snapshotOrderingGraceMs);}
        catch (error) {
            if ((error as {remoteCode?: string})?.remoteCode !== 'RPC_VIEW_UPDATE_MISSING') throw error;
            this.abort.signal.throwIfAborted();
            const targets = this.peer.missingUpdateIds(updates);
            if (targets.length) await this.syncSnapshots(targets, updates, source);
        }
    }
    private async syncSnapshots(targets: string[], updates: WireValue[] | undefined, {source, requestId}: UpdateSource, reason = 'RPC_VIEW_UPDATE_MISSING'): Promise<void> {
        const started = Date.now();
        const context = {operation:'view.update', stage:'snapshot.sync', clientId:this.clientId, lastEventId:this.lastEventId,
            targetCount:targets.length, reason, source, sourceRequestId:requestId};
        for (let attempt = 0; ; attempt++) {
            try {
                const reply = await this.post({kind:'updates-sync', targets});
                if (!Array.isArray(reply.updates)) throw viewUpdateFailure('VIEW_SNAPSHOT_SYNC_INVALID', 'Invalid view snapshot recovery response');
                this.peer.applyUpdates(reply.updates);
                if (this.peer.missingUpdateIds(updates).length) throw viewUpdateFailure('VIEW_SNAPSHOT_SYNC_INCOMPLETE', 'View snapshot recovery did not fill the gap');
                console.info('[View] Snapshot gap repaired', {...context, result:'success', durationMs:Date.now() - started});
                return;
            } catch (error) {
                // Re-fetching immutable snapshots is idempotent; a transient transport blip must not stop the view.
                const code = (error as {code?:string})?.code;
                if ((code === 'HTTP_CONNECTION_LOST' || code === 'HTTP_RESPONSE_READ_FAILED') && attempt < 3) {
                    const delayMs = computeEqualJitterDelayMs({attempt, baseMs: 250, maxMs: 2000});
                    console.warn('[View] Snapshot gap repair retry', {...context, ...safeFailure(error), result:'retrying', attempt: attempt + 1, delayMs, durationMs:Date.now() - started});
                    await pauseFor(this.abort.signal, delayMs);
                    if (this.abort.signal.aborted) return;
                    continue;
                }
                console.warn('[View] Snapshot gap repair failed', {...context, ...safeFailure(error), result:'failure', durationMs:Date.now() - started});
                throw error;
            }
        }
    }
    private async getPreparedUpdate({id, recover}: {id: string; recover: boolean}): Promise<NotificationPacket | undefined> {
        const query = new URLSearchParams({clientId: this.clientId, version: String(RPC_VERSION), update: id});
        if (recover) query.set('recover', '1');
        const response = await this.request(`${this.url}?${query}`, {method: 'GET', signal: this.abort.signal, cache: 'no-store'});
        if (recover && response.status === 404) {await response.body?.cancel(); return undefined;}
        return this.readReply(response, 'updates-read');
    }
    private async readNotification(id: string, fallback?: NotificationPacket['fallback']): Promise<NotificationPacket> {
        if (!/^[a-f0-9-]{36}$/.test(id)) throw new FSError('EIO', 'Invalid prepared view update identity');
        const packet = await this.preparedUpdates.read({id, recover: !!fallback});
        if (!packet && fallback) {
            const {targets, calls, viewEvents} = fallback;
            if (!Array.isArray(targets) || !targets.length || targets.length > 64 ||
                targets.some(target => typeof target !== 'string' || !/^server:[a-f0-9-]{36}:[1-9][0-9]{0,9}$/.test(target)))
                throw new FSError('EIO', 'Invalid prepared snapshot targets');
            await this.syncSnapshots(targets, undefined, {source: 'prepared-update'}, 'VIEW_UPDATE_EXPIRED');
            return {calls, viewEvents};
        }
        if (!packet || typeof packet !== 'object' || Array.isArray(packet) || packet.updatesRead !== undefined || packet.id !== undefined)
            throw new FSError('EIO', 'Invalid prepared view update');
        return packet;
    }
    private showUpdateError(error: unknown): void {
        if (this.closing || this.expired || this.updateFailed) return;
        this.updateFailed = true;
        const failure=safeFailure(error);
        this.abort.abort(Object.assign(new Error('Application view stopped after an update failure'),
            {...failure,code:'HTTP_VIEW_UPDATE_FAILED',updateCode:failure.code})); this.wake?.();
        console.error('[View] Update failed', {operation:'view.update', result:'failure', clientId:this.clientId,
            lastEventId:this.lastEventId, appliedEventId:this.appliedEventId, resumeHead:this.resumeBoundary?.head, ...failure});
        this.onUpdateError?.(error);
    }
    private showDisconnected(error: unknown, stage = 'request'): void {
        if (this.closing || this.expired || this.updateFailed || this.disconnected) return;
        this.disconnected = true;
        // A failed request does not prove that the independently owned event stream failed.
        console.warn('[View] Connection lost', {...safeFailure(error), operation: 'http.connection', stage, result: 'interrupted',
            clientId: this.clientId, lastEventId: this.lastEventId});
        this.onDisconnected?.(error);
    }
    private showReconnected(): void {
        if (!this.disconnected || !this.streamConnected || this.closing || this.expired || this.updateFailed) return;
        const boundary = this.resumeBoundary;
        if (boundary && (!boundary.frameSeen || this.appliedEventId < boundary.head)) return;
        this.resumeBoundary = undefined;
        this.disconnected = false; this.onReconnected?.();
        const release = this.retryFileRelease;
        this.retryFileRelease = undefined;
        if (release && !this.closing) void release().catch(error => this.reportPeer(error));
    }
    close(): Promise<void> { return this.closeTask ??= this.closeView(); }
    private async closeView(): Promise<void> {
        this.closing = true; this.initialized(); this.applicationObservation.close(); this.queries.close(); this.bindings.close();
        this.wake?.();
        const cleanup = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        const deadline = new Promise<void>(resolve => {
            timer = setTimeout(() => { cleanup.abort(); this.abort.abort(); resolve(); }, 5000);
        });
        const drain = async () => {
            await this.peer.whenIdle();
            if (!this.abort.signal.aborted || this.updateFailed) await this.post({ kind: 'close' }, cleanup.signal);
        };
        try {
            await Promise.race([drain(), deadline]);
        } finally {
            this.abort.abort();
            try { await Promise.race([Promise.allSettled([this.listening, this.peer.close()]), deadline]); }
            finally { clearTimeout(timer!); }
        }
    }
}
function viewExpired(response: Response): boolean {
    return response.headers.get('X-NestOS-View-Expired') === '1';
}
function viewUpdateFailure(remoteCode: string, message: string, code: 'EIO' | 'EBUSY' = 'EIO'): Error {
    return Object.assign(new FSError(code, message), {remoteCode});
}
/** Resolve after `delayMs`, or immediately when the signal aborts (caller re-checks the signal). */
function pauseFor(signal: AbortSignal, delayMs: number): Promise<void> {
    return new Promise(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, delayMs);
        signal.addEventListener('abort', done, {once: true});
    });
}
function safeFailure(error: unknown): Record<string, unknown> {
    const value = error as {code?:unknown;name?:unknown;stage?:unknown;clientRequestId?:unknown;requestId?:unknown;capabilityKind?:unknown;rpcMethod?:unknown;remoteCode?:unknown;reason?:unknown};
    const result: Record<string,unknown> = {code:typeof value?.code==='string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value.code)?value.code:'HTTP_VIEW_FAILED'};
    for (const key of ['remoteCode','reason'] as const) if (typeof value?.[key] === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value[key])) result[key] = value[key];
    for(const key of ['requestId','clientRequestId'] as const) if(typeof value?.[key]==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value[key] as string)) result[key]=value[key];
    if(typeof value?.name==='string' && ['Error','TypeError','SyntaxError','AbortError','NetworkError','TimeoutError'].includes(value.name))result.errorType=value.name;
    if(typeof value?.stage==='string' && ['transport.fetch','response.headers','response.body','response.decode','rpc.decode'].includes(value.stage))result.stage=value.stage;
    for(const key of ['capabilityKind','rpcMethod'] as const)if(typeof value?.[key]==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value[key] as string))result[key]=value[key];
    return result;
}
