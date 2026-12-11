import {CODEMCP_SETTINGS, type CodeMcpAdmin} from '@nestos/app-contracts';

export function codeMcpAdmin(): CodeMcpAdmin {
    return {
        settings: signal => fetchJson(CODEMCP_SETTINGS, signal),
        audit: (filter, signal) => {
            const query = new URLSearchParams();
            for (const [key, value] of Object.entries(filter)) if (value !== undefined) query.set(key, String(value));
            return fetchJson(CODEMCP_SETTINGS + '/audit?' + query, signal);
        },
        command: (command, signal) => fetchJson(CODEMCP_SETTINGS, signal, command),
        vmm: (operationId, signal) => fetchJson(CODEMCP_SETTINGS + '/vmm' + (operationId ? '?operationId=' + encodeURIComponent(operationId) : ''), signal),
        controlVmm: (command, signal) => fetchJson(CODEMCP_SETTINGS + '/vmm', signal, command),
    };
}

async function fetchJson<T>(path: string, signal: AbortSignal, command?: unknown): Promise<T> {
    const response = await fetch(path, {signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error', headers: {
        'X-NestOS-User': 'admin', ...(command ? {'Content-Type': 'application/json'} : {}),
    }, ...(command ? {method: 'POST', body: JSON.stringify(command)} : {})});
    const data = await response.json();
    if (!response.ok) throw new Error(data.code ?? data.error?.code ?? 'CODEMCP_FAILED');
    return data as T;
}
