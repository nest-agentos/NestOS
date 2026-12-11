import {HOST_EXTENSIONS_ENDPOINT} from '@nestos/app-contracts';
import {z} from 'zod';
import {readBytes, readJson, json} from '../http/http-response';
import type {IncomingMessage, ServerResponse} from '../http/message-types';
import {bundleLimit, extensionId, ExtensionError, operationId, viewPage} from './bundle';
import type {HostExtensions} from './registry';

export const isHostExtensionRoute = (path: string) => path === HOST_EXTENSIONS_ENDPOINT || path.startsWith(HOST_EXTENSIONS_ENDPOINT + '/');
const actions = z.strictObject({action: z.enum(['enable', 'disable', 'remove']), operationId});
const invoke = z.strictObject({method: z.enum(['GET', 'POST']), resource: z.string().regex(/^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]*(?:\?[a-zA-Z0-9_.~%?&=+-]*)?$/).max(2048), input: z.unknown().optional()});

export async function serveHostExtension(host: HostExtensions, request: IncomingMessage, response: ServerResponse, authorize: () => Promise<boolean>) {
    const url = new URL(request.url ?? '/', 'https://localhost');
    const parts = url.pathname.slice(HOST_EXTENSIONS_ENDPOINT.length).split('/').slice(1);
    try {
        if (!await authorize()) throw new ExtensionError(403, 'ADMIN_REQUIRED');
        if (!parts.length) return await catalog(host, request, response, url, authorize);
        const id = extensionId.safeParse(parts[0]);
        if (!id.success) throw new ExtensionError(404, 'EXTENSION_ROUTE_NOT_FOUND');
        if (request.method === 'GET' && parts.length === 3 && parts[1] === 'page') return await sendPage(host, id.data, parts[2], response);
        if (request.method === 'POST' && parts.length === 2) return await dispatch(host, id.data, parts[1], request, response, authorize);
        throw new ExtensionError(404, 'EXTENSION_ROUTE_NOT_FOUND');
    } catch (error) {
        const failure = error instanceof ExtensionError ? error : new ExtensionError(500, 'EXTENSION_OPERATION_FAILED');
        json(response, failure.status, {code: failure.code});
    }
}
async function catalog(host: HostExtensions, request: IncomingMessage, response: ServerResponse, url: URL, authorize: () => Promise<boolean>) {
    if (request.method === 'GET') return json(response, 200, await host.list());
    if (request.method !== 'POST') throw new ExtensionError(405, 'EXTENSION_METHOD_DENIED');
    const id = operationId.safeParse(url.searchParams.get('operationId'));
    if (!id.success) throw new ExtensionError(400, 'EXTENSION_OPERATION_ID_INVALID');
    if (Number(request.headers['content-length']) > bundleLimit) throw new ExtensionError(413, 'EXTENSION_BUNDLE_TOO_LARGE');
    const body = await readBytes(request, undefined, bundleLimit).catch(() => {throw new ExtensionError(413, 'EXTENSION_BUNDLE_TOO_LARGE');});
    json(response, 200, await host.install(id.data, body, authorize));
}
async function dispatch(host: HostExtensions, id: string, action: string, request: IncomingMessage, response: ServerResponse, authorize: () => Promise<boolean>) {
    if (action === 'control') {
        const result = actions.safeParse(await readJson(request, undefined, 8192));
        if (!result.success) throw new ExtensionError(400, 'EXTENSION_COMMAND_INVALID');
        return json(response, 200, await host.control(result.data.operationId, id, result.data.action, authorize));
    }
    if (action === 'invoke') {
        const result = invoke.safeParse(await readJson(request, undefined, 16384));
        if (!result.success || result.data.resource.startsWith('//')) throw new ExtensionError(400, 'EXTENSION_REQUEST_INVALID');
        const {method, resource, input} = result.data;
        const reply = await host.invoke(id, method, resource, Buffer.from(method === 'POST' ? JSON.stringify(input ?? {}) : ''), request.socket.remoteAddress ?? '', authorize);
        return json(response, reply.status, reply.body);
    }
    throw new ExtensionError(404, 'EXTENSION_ROUTE_NOT_FOUND');
}
async function sendPage(host: HostExtensions, id: string, page: string, response: ServerResponse) {
    const {html, policy} = viewPage(await host.page(id), page);
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': policy,
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff'});
    response.end(html);
}
