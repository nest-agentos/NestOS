import {connectionId} from './connection-diagnostics';
import {diagnosticContext} from '@nestos/common';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from '../http/message-types';

export interface AuditEvent {
    connectionId?:string;remotePort?:number;requestCount?:number;
    bytesRead?:number;bytesWritten?:number;tlsProtocol?:string;alpn?:string;httpVersion?:string;sessionReused?:boolean;tlsReason?:string;tlsLibrary?:string;syscall?:string;
    traceId?: string; spanId?: string; parentSpanId?: string; browserSessionId?: string;
    deniedLayer?: string; reasonCode?: string;
    userId?: string; operationId?: string; stage?: string; result?: string; count?: number; bytes?: number;
    viewTag?: string; idleMs?: number;
    clientId?:string; grantId?:string; taskId?:string; effectId?:string; batchId?:string;
    event: string; requestId?: string; clientRequestId?: string; remoteAddress?: string; method?: string; route?: string;
    status?: number; durationMs?: number; operation?: string; code?: string; certificate?: string; parentRequestId?: string;
    asset?: string; encoding?: string; strictPathChecks?: boolean;
    rpcKind?: string; rpcBatchSize?: number; rpcOperations?: string[];
    rpcCommands?: string[]; rpcErrorCount?: number; rpcErrorCodes?: string[];
    uploads?: Array<{mimeType: string; bytes?: number}>;
    providerRequestId?: string;
    cellsServerId?: string; cellsPrincipalId?: string; cellsProjectId?: string;
    policyTargetId?: string; policyRevisionBefore?: number; policyRevisionAfter?: number;
    eventId?: string; confirmationId?: string; sessionId?: string; initiatorId?: string; confirmedBy?: string;
    targetKind?: string; targetScope?: string; targetId?: string; authorizationRevision?: number;
    runId?: string; scheduleId?: string;
    bodyBytes?:number;bodyChunks?:number;bodyFirstByteMs?:number;bodyReceiveMs?:number;bodyParseMs?:number;
    bodyReadMs?: number; viewReadyMs?: number; rpcMs?: number; responseFlushMs?: number;
}
export interface AuditPort { write(event: AuditEvent): void; writeBusiness?(event: AuditEvent): Promise<void>; close(): Promise<void>; }

type RequestPhase = 'bodyReadMs' | 'viewReadyMs' | 'rpcMs' | 'bodyBytes' | 'bodyChunks' | 'bodyFirstByteMs' | 'bodyReceiveMs' | 'bodyParseMs';
const requestTimings = new WeakMap<ServerResponse, { phases: Partial<Record<RequestPhase, number>>; queuedAt?: number }>();
function requestTiming(response: ServerResponse) {
    let value = requestTimings.get(response);
    if (!value) { value = {phases: {}}; requestTimings.set(response, value); }
    return value;
}
export function recordRequestPhase(response: ServerResponse, phase: RequestPhase, durationMs: number): void {
    requestTiming(response).phases[phase] = durationMs;
}
export function recordResponseQueued(response: ServerResponse): void { requestTiming(response).queuedAt = Date.now(); }

/** A bounded JSONL log containing metadata only, never headers, arguments or bodies. */
export class AuditLog implements AuditPort {
    private pending = Promise.resolve();
    private queued = 0;
    private dropped = 0;
    constructor(private readonly file: string, private readonly maxBytes = 10 * 1024 * 1024) {}
    async initialize(): Promise<void> {
        await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const handle = await open(this.file, 'a', 0o600);
        try { await handle.chmod(0o600); } finally { await handle.close(); }
    }
    write(event: AuditEvent): void {
        if (this.queued >= 1000) { this.dropped++; return; }
        void this.enqueue(event, false).catch(() => {console.error('[Host] Audit log write failed');});
    }
    writeBusiness(event: AuditEvent): Promise<void> {
        return this.enqueue(event, true).catch(error => {
            console.error('[Audit]', JSON.stringify({operation: event.operation, operationId: event.operationId, userId: event.userId,
                confirmationId: event.confirmationId, stage: 'persist', result: 'failure', code: 'BUSINESS_AUDIT_WRITE_FAILED'}));
            throw error;
        });
    }
    private enqueue(event: AuditEvent, durable: boolean): Promise<void> {
        this.queued++;
        const dropped = this.dropped; this.dropped = 0;
        const line = JSON.stringify({ time: new Date().toISOString(), ...diagnosticContext(), ...event, ...(dropped ? { droppedEvents: dropped } : {}) }) + '\n';
        const task = this.pending.then(async () => {
            await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
            const size = await stat(this.file).then(value => value.size).catch(() => 0);
            if (size + Buffer.byteLength(line) > this.maxBytes) await this.rotate();
            const handle = await open(this.file, 'a', 0o600);
            try {
                await handle.chmod(0o600); await handle.write(line);
                if (durable) await handle.sync();
            } finally { await handle.close(); }
        }).finally(() => { this.queued--; });
        this.pending = task.catch(() => {});
        return task;
    }
    async close(): Promise<void> {
        await this.pending;
        if (this.dropped) { this.write({ event: 'audit.events_dropped' }); await this.pending; }
    }
    private async rotate(): Promise<void> {
        await unlink(`${this.file}.3`).catch(() => {});
        for (let index = 2; index >= 0; index--) {
            await rename(index ? `${this.file}.${index}` : this.file, `${this.file}.${index + 1}`).catch(error => {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            });
        }
    }
}

export function auditRequest(audit: AuditPort, request: IncomingMessage, response: ServerResponse, route: string): string {
    const context = {...diagnosticContext(),connectionId:connectionId(request)};
    const requestId = context?.requestId ?? randomUUID(), startedAt = Date.now(), remoteAddress = request.socket.remoteAddress;
    const pathname = new URL(request.url ?? '/', 'https://localhost').pathname;
    const asset = /^\/assets\/[\w.-]+-[\w-]{8,}\.(?:js|css)$/.test(pathname) ? pathname.slice('/assets/'.length) : undefined;
    response.setHeader('X-Request-ID', requestId);
    const rawClientId = request.headers['x-nestos-client-request-id'];
    const clientRequestId = typeof rawClientId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(rawClientId) ? rawClientId : undefined;
    if (clientRequestId) response.setHeader('X-NestOS-Client-Request-ID', clientRequestId);
    if (route.startsWith('/api/application')) audit.write({...context,event:'request.received',requestId,clientRequestId,
        remoteAddress,method:request.method,httpVersion:request.httpVersion,route,stage:'request.headers',result:'received'});
    let finished = false;
    const record = () => {
        if (finished) return; finished = true;
        const parent = request.headers['x-parent-request-id'];
        const timing = requestTimings.get(response);
        audit.write({ ...context, event: response.writableFinished ? 'request.complete' : 'request.aborted', requestId,clientRequestId,
            ...timing?.phases, ...(timing?.queuedAt !== undefined ? {responseFlushMs: Date.now() - timing.queuedAt} : {}),
            ...(typeof parent === 'string' && /^[a-f0-9-]{36}$/.test(parent) ? { parentRequestId: parent } : {}),
            remoteAddress, method: request.method, httpVersion: request.httpVersion, route, ...(asset ? {asset} : {}),
            status: response.statusCode, durationMs: Date.now() - startedAt,
            ...(typeof response.getHeader('X-VFS-Error') === 'string' ? { code: String(response.getHeader('X-VFS-Error')) } : {}),
            ...(typeof response.getHeader('X-VFS-Operation') === 'string' ? { operation: String(response.getHeader('X-VFS-Operation')) } : {}) });
    };
    response.once('finish', record); response.once('close', record); return requestId;
}
