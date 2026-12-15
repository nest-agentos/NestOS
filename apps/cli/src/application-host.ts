import path from 'node:path';
import { openNodeApplication, configDirectory, resolveHttpDirectories, type NodeApplicationHost } from '@nestos/node-host/runtime';
import { openApplicationView } from '@nestos/app-core/host';
import type { ApplicationClient } from '@nestos/app-contracts/services';
import type { CommandOptions } from './commands';
import { resolveProfileRoot } from './nestos';
import { CliDirectorySourceProvider } from './directories';
import { runtimeDiagnosticPath } from './diagnostics';

export async function openLocalApplication(options: CommandOptions, initializeWorkspace = false): Promise<NodeApplicationHost> {
    const root = resolveProfileRoot(options.profile), config = configDirectory();
    const authDir = options.profile && options.profile !== 'desktop' ? options.authDir ?? root + '.auth'
        : (await resolveHttpDirectories(config, process.env.INIT_CWD ?? process.cwd(), {authDir: options.authDir}, 'release')).authDir;
    return openNodeApplication({root, sidecar: path.join(root, '_meta'),
        authDir,
        auditFile: options.auditFile ?? path.join(path.dirname(runtimeDiagnosticPath() ?? path.join(config, 'logs', 'cli', 'cli-local.jsonl')), `cli-local-${process.pid}-audit.jsonl`),
        runtime: {startupMode: 'headless', digitalTwinAutoStart: initializeWorkspace,
            directorySourceProvider: new CliDirectorySourceProvider(root),
            defaultSessionDirectory: initializeWorkspace || options.setHome ? `host:${path.resolve(options.setHome ?? process.cwd())}` : undefined}});
}

/** Transport selection belongs to the CLI host; commands consume only ApplicationClient. */
export async function openCliApplication(options: CommandOptions, observeRequest?: (input: RequestInfo | URL, init?: RequestInit) => void,
    requireIdentity = false): Promise<{client: ApplicationClient; userId?: string; close(): Promise<void>}> {
    if (requireIdentity && !options.connect) throw new Error('Personal mTLS required');
    if (options.connect) {
        const [{HttpViewClient, createNestosAppBusClient, attachAppBus}, {openNodeHttpClient}] = await Promise.all([import('@nestos/app-transport/http'), import('@nestos/node-host/client')]);
        const endpoint = new URL(options.connect);
        if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('--connect requires an HTTPS endpoint without embedded credentials');
        const transport = await openNodeHttpClient(options);
        const userId = requireIdentity ? await pinnedIdentity(endpoint, transport) : undefined;
        const fetcher: typeof fetch = (input, init) => {
            observeRequest?.(input, init);
            if (!userId) return transport.fetcher(input, init);
            const headers = new Headers(init?.headers);
            headers.set('X-NestOS-User', userId);
            return transport.fetcher(input, {...init, headers});
        };
        const view = new HttpViewClient(crypto.randomUUID(), new URL('/api/application', endpoint).href, fetcher);
        const bus = createNestosAppBusClient({baseUrl: endpoint.origin, fetcher});
        try {
            const root = await view.start(); let closing: Promise<void> | undefined;
            const client = attachAppBus(root,bus,'events');
            return {client, userId, close: () => closing ??= (async () => {try {await Promise.all([view.close(), bus.close()]);} finally {transport.close();}})()};
        }
        catch (error) {await Promise.allSettled([view.close(), bus.close()]); transport.close(); throw error;}
    }
    const host = await openLocalApplication(options);
    try {
        const view = await openApplicationView(host.runtime);
        let closing: Promise<void> | undefined;
        return {client: view, close: () => closing ??= (async () => { try { await view.close(); } finally { await host.close(); } })()};
    } catch (error) { await host.close(); throw error; }
}

async function pinnedIdentity(endpoint: URL, transport: {fetcher: typeof fetch; close(): void}) {
    try {
        const response = await transport.fetcher(new URL('/api/identity',endpoint), {signal:AbortSignal.timeout(15_000)});
        if (!response.ok) throw new Error('Cannot authenticate current user');
        const identity = await response.json() as {userId?: unknown};
        if (typeof identity.userId !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(identity.userId)) throw new Error('Invalid user');
        return identity.userId;
    } catch (error) {transport.close(); throw error;}
}
