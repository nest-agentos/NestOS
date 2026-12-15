import {checkAuthMode, checkDevRoot, type HttpAuthMode} from './auth-root';
import {startUserHost} from './user-host';
import path from 'node:path';
import { closeHostResources, namedCleanup, type HostCleanup } from '../runtime/host-runtime';
import { openNodeApplication } from '../runtime/application';
import {RuntimeApi} from './runtime-api';
import {SqliteOperationStore} from '../storage/appbus-operations';
import { createHttpServer, type NestosHttpServer } from './http-server';
import type { loadCertificates } from './certificates';
import {NodeEditorSwapStore} from '../storage/editor-swaps';
import {channelEnabled, type HttpChannelSettings} from '../runtime/profile';
import {SshStore, type SshVmmTarget} from '../terminal/ssh-store';
import {createDefaultSuperadminHostPort, type SuperadminHostPort} from '@nestos/app-core';
import {readSuperadminAudit} from '../logging/superadmin-audit';
import {HostExtensions} from '../extensions/registry';

export interface HttpHostOptions {
    authMode: HttpAuthMode;
    signal?: AbortSignal;
    strictPathChecks?: boolean;
    authorizationRedirectUri?: string;
    usersDir?: string;
    passwordLogin?: boolean;
    passwordLoginPort?: number;
    passwordLoginAddresses?: readonly string[];
    sshVmmTargets?: Readonly<Record<string, SshVmmTarget>>;
    channel?: HttpChannelSettings;
    channelReleaseDir?: string;
    root: string; sidecar: string; certificates: Awaited<ReturnType<typeof loadCertificates>>; staticDir: string;
    auditFile: string; authDir: string; logMode?: string; port: number; host: string; backlog: number;
    editorSwap?: {enabled: boolean; directory: string};
}

/** Admit traffic only after the application's server readiness barrier succeeds. */
export async function startHost(options: HttpHostOptions) {
    checkAuthMode(options);
    if (options.authMode === 'multi-user') return startUserHost({...options, strictPathChecks: options.strictPathChecks ?? true});
    await checkDevRoot(options.root);
    if (options.passwordLogin) throw new Error('Password login requires http.usersDir');
    if (channelEnabled(options.channel)) throw new Error('Message Channels require http.usersDir');
    if ((await options.certificates.users?.())?.some(user => user !== 'admin'))
        throw new Error('Certificate user mappings require --users-dir; single-user hosting only admits admin');
    console.warn('\u001b[1;31m【单用户模式：admin】所有访问均操作同一份 admin 数据。\u001b[0m');
    const cleanup: HostCleanup = [];
    try {
        const superadminHost: SuperadminHostPort = {
            ...createDefaultSuperadminHostPort({
                actorId: 'admin',
                isAdmin: true,
                multiUser: false,
                runningVersion: process.env.NESTOS_HTTPD_VERSION,
                mode: options.logMode ?? process.env.NESTOS_HTTPD_MODE ?? 'standalone',
            }),
            readAuditSummary: filter => readSuperadminAudit(options.auditFile, filter),
        };
        const host = await openNodeApplication({...options, strictPathChecks: options.strictPathChecks ?? false, runtime: {startupMode: 'server', ownerKind: 'httpd', superadminHost}}); cleanup.push(namedCleanup('runtime.close', host.close));
        if (options.editorSwap?.enabled) {
            const swaps = await NodeEditorSwapStore.start(options.editorSwap.directory, options.root, options.staticDir);
            host.runtime.editorSwapStore = swaps; cleanup.push(() => swaps.dispose());
        }
        const {audit} = host;
        audit.write({event: 'server.mode', userId: 'admin', operation: 'server.start', stage: 'mode', result: 'single-user', code: 'SINGLE_USER_ADMIN'});
        if (options.signal?.aborted) await host.runtime.quiesce();
        const ssh = new SshStore(path.join(options.authDir, 'ssh-terminal'));
        const operations = await SqliteOperationStore.open(options.authDir);
        cleanup.push(namedCleanup('appbus.operations.close', () => operations.close()));
        const application = new RuntimeApi(Promise.resolve(host.runtime), audit, false, false, path.join(options.authDir, 'terminal'), ssh, true, undefined, undefined, operations);
        cleanup.push(namedCleanup('views.close', () => application.close()));
        const extensions = await HostExtensions.open(options.authDir, audit, async () => options.certificates.users?.() ?? ['admin']);
        cleanup.push(namedCleanup('extensions.close', () => extensions.close()));
        const server = createHttpServer({ certificates: options.certificates, staticDir: options.staticDir, audit, application, extensions,
            build: { mode: options.logMode ?? process.env.NESTOS_HTTPD_MODE ?? 'standalone', version:process.env.NESTOS_HTTPD_VERSION,serviceId:process.env.NESTOS_HTTPD_SERVICE_ID } });
        const stopServer = () => {application.endStreams(); return server.stop();};
        cleanup.push(namedCleanup('server.close', async () => {
            await stopServer();
            audit.write({ event: 'server.stopped' });
        }));
        if (!options.signal?.aborted) {
            await listen(server, options);
            host.runtime.startBackground?.();
            audit.write({ event: 'server.started', route: `https://${options.host}:${options.port}` });
            console.log(`NestOS HTTPS UI: https://${options.host}:${options.port}\nClient certificate required\nAudit log: ${options.auditFile}`);
        }
        let closing: Promise<void> | undefined;
        return { server, close: () => closing ??= (async () => {
            audit.write({ event: 'server.stopping' });
            await Promise.all([stopServer(), host.runtime.quiesce()]);
            await closeHostResources(cleanup);
            console.log('HTTP host stopped; data and credential locks released');
        })() };
    } catch (error) {
        try { await closeHostResources(cleanup); } catch { /* Preserve the startup error. */ }
        throw error;
    }
}

function listen(server: NestosHttpServer, { port, host, backlog }: HttpHostOptions): Promise<void> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ port, host, backlog }, () => { server.off('error', reject); resolve(); });
    });
}
