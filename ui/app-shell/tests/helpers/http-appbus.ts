import {createServer} from 'node:http';
import {transferableAbortController} from 'node:util';
import type {ApplicationRuntime} from '@nestos/app-core';
import {AppBusApi} from '@nestos/node-host/http';
import {createNestosAppBusClient} from '@nestos/app-transport/http';

async function nodeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const signal = init?.signal, controller = transferableAbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, {once: true});
    try {return await fetch(input, {...init, signal: controller.signal});}
    finally {signal?.removeEventListener('abort', abort);}
}

export async function startTestAppBus(runtime: ApplicationRuntime) {
    const api = new AppBusApi(Promise.resolve(runtime));
    const requests: Array<{method: string; path: string}> = [];
    const server = createServer((request, response) => {
        requests.push({method: request.method ?? '', path: new URL(request.url ?? '/', 'http://localhost').pathname});
        void api.handle(request, response).catch(() => response.writeHead(500).end());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    return {client: createNestosAppBusClient({baseUrl, fetcher: nodeFetch}), requests, async close() {
        await api.close();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }};
}
