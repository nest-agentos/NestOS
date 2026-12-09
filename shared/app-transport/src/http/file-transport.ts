import type { RpcPeer } from '../application/peer';
import { RPC_VERSION, type Call, type Reply } from '../rpc/protocol';
import {randomUUID} from '../rpc/random';
import {ViewExpiredError} from './view-expired';

type RefreshFileView = (updates: NonNullable<Reply['updates']>, requestId?: string) => void;

/** File bytes travel outside JSON; authorization still uses the view's exported file handle. */
export function installFileTransport(peer: RpcPeer, url: string, clientId: string, abort: AbortSignal, fetcher: typeof fetch,
    disconnected?: (error: unknown) => void, refreshFileView?: RefreshFileView): void {
    peer.setFileTransport(async (target, method, args) => {
        const write = method === 'writeContent';
        const options = (write ? args[2] : args[1]) as { signal?: AbortSignal; onRevision?(revision?: string): void } | undefined;
        const call: Call = { target, method, args: await Promise.all(args.map((arg, index) => write && index === 1
            ? Promise.resolve({ $binary: true }) : peer.expose(index === (write ? 2 : 1) && options ? { ...options, onRevision: undefined } : arg))) };
        const content = write ? fileBytes(args[1]) : undefined;
        const signal = options?.signal ? AbortSignal.any([abort, options.signal]) : abort;
        if (write && signal.aborted) throw writeNotStarted();
        const response = await fetcher(`${url}/files?clientId=${encodeURIComponent(clientId)}&version=${RPC_VERSION}`, {
            method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-View-Call': encodeURIComponent(JSON.stringify(call)) },
            body: content, signal }).catch(error => {
                if (write && error instanceof ViewExpiredError)
                    throw Object.assign(new ViewExpiredError(error.viewReason, error.requestId), {outcome: 'not-started'});
                if (!abort.aborted && !options?.signal?.aborted) disconnected?.(error);
                if (write) throw uncertainWrite('File upload result unknown; keep local changes and inspect the remote file', error);
                throw error;
            });
        if ((response.headers.get('X-NestOS-View-Expired') ?? response.headers.get('X-MindOS-View-Expired')) === '1') disconnected?.(new Error('View expired'));
        if (response.ok && !write) {
            const bytes = await response.arrayBuffer(), header = response.headers.get('X-File-Revision');
            await options?.onRevision?.(header ? JSON.parse(decodeURIComponent(header)) ?? undefined : undefined); return bytes;
        }
        const reply = await response.json().catch(error => {
            if (write) throw uncertainWrite('File upload acknowledgement unavailable; inspect the remote file', error, response.headers.get('X-Request-ID'));
            throw error;
        }) as Reply & { fileRevision?: string };
        if (!response.ok || reply.error) throw Object.assign(new Error(reply.error?.message ?? 'File transfer failed'), reply.error);
        if (!refreshFileView) {
            peer.applyUpdates(reply.updates); await peer.waitUpdates(reply.updates);
        }
        await options?.onRevision?.(reply.fileRevision);
        if (reply.updates?.length) refreshFileView?.(reply.updates, response.headers.get('X-Request-ID') ?? undefined);
        return peer.decode(reply.value ?? null);
    });
}
function uncertainWrite(message: string, error: unknown, requestId?: string | null): Error {
    const clientRequestId = (error as {clientRequestId?: unknown})?.clientRequestId;
    const id = requestId ?? clientRequestId;
    const operationId = typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : randomUUID();
    return Object.assign(new Error(message), {outcome:'unknown', code:'EIO', operationId});
}
function writeNotStarted(): Error {
    const operationId = randomUUID(), remoteCode = 'FILE_WRITE_NOT_STARTED';
    console.debug('[FileTransport] Write canceled', {operation:'file.write', operationId, stage:'before-send',
        result:'canceled', code:remoteCode, durationMs:0});
    return Object.assign(new Error('File save canceled before sending; local changes are still unsaved'), {
        code:'EIO', remoteCode, outcome:'not-started', operationId,
    });
}
function fileBytes(value: unknown): ArrayBuffer {
    if (value instanceof ArrayBuffer) return value;
    const view = value as ArrayBufferView;
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
}
