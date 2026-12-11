import {HOST_EXTENSIONS_ENDPOINT as root, type HostExtensionAdmin} from '@nestos/app-contracts';

export function hostExtensionAdmin(): HostExtensionAdmin {
    return {
        list: signal => fetchExtension(root, signal),
        install: (bundle, operationId, signal) => fetchExtension(root + '?operationId=' + encodeURIComponent(operationId), signal, bundle),
        control: (id, action, operationId, signal) => fetchExtension(`${root}/${id}/control`, signal, JSON.stringify({action, operationId})),
        invoke: (id, method, resource, input, signal) => fetchExtension(`${root}/${id}/invoke`, signal, JSON.stringify({method, resource, input})),
    };
}
async function fetchExtension<T>(path: string, signal: AbortSignal, body?: BodyInit): Promise<T> {
    const response = await fetch(path, {signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error', headers: {
        'X-NestOS-User': 'admin', ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
    }, ...(body === undefined ? {} : {method: 'POST', body})});
    const data = await response.json();
    if (!response.ok) throw new Error(data.code ?? data.error?.code ?? 'EXTENSION_REQUEST_FAILED');
    return data as T;
}
