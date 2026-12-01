import {initApp, installMobileNavigation, type AppHandle, type AppOptions, type AppRecoveryState} from '@nestos/app-shell';
import {parseWorkspaceHash} from '@nestos/app-shell/startup';
import {randomUUID, t} from '@nestos/common';
import {WORKSPACES, ROUTE_ALIASES} from 'nestos-web/workspaces';
import {createBrowserUI} from 'nestos-web/ui';
import {installHttpStatus} from './status-banner';
import {connectApplication, type ApplicationConnection} from './application-connection';
import {stylesReady} from './styles-ready';
import {ViewRecovery} from './view-recovery';
import {TerminalView} from './terminal-view';

export async function startApplicationClient(onProgress: (message: string) => void, onShellReady?: () => void,
    connection: ApplicationConnection = connectApplication()): Promise<AppHandle> {
    if (!performance.getEntriesByName('nestos:entry').length) performance.mark('nestos:entry');
    installMobileNavigation();
    let activeConnection = connection, deferred: ApplicationConnection | undefined, releaseStatus = () => {};
    let navigation = 0;
    const open = (next: ApplicationConnection, recovery?: AppRecoveryState): Promise<AppHandle> => mount(
        next, recovery ? undefined : onProgress, recovery ? undefined : onShellReady, recovery,
        (slug, resource, resume) => beforeNavigation(next, slug, resource, resume));
    const initial = await open(connection);
    const replace = async (replacement: ApplicationConnection, state: AppRecoveryState) => {
        const next = await open(replacement, state);
        activeConnection = replacement; deferred = undefined;
        watch(); return next;
    };
    const owner = new ViewRecovery<AppRecoveryState, AppHandle>(initial,
        state => replace(connectApplication(), state), signal => prepareReplacement(signal, replace));
    function beforeNavigation(source: ApplicationConnection, slug: string, resource?: string,
        resume?: (replacement: AppHandle) => Promise<void>): Promise<boolean> | undefined {
        if (deferred !== source || usesIndependentSettings(source, slug, resource)) return;
        const attempt = ++navigation;
        return Promise.resolve().then(() => owner.recover()).then(async () => {
            if (attempt !== navigation) return true;
            if (resume) await resume(owner.current);
            else {
                const current = parseWorkspaceHash(location.hash, 'start');
                if (current.slug !== slug || current.resource !== resource) await owner.current.navigate(slug, resource);
            }
            return true;
        });
    }
    function watch(): void {
        releaseStatus();
        releaseStatus = installHttpStatus({connection: activeConnection, recover: () => owner.recover(),
            canRecoverUpdate: () => !owner.recovering,
            deferExpired: () => {
                const {slug, resource} = parseWorkspaceHash(location.hash, 'start');
                if (!usesIndependentSettings(activeConnection, slug, resource)) return false;
                deferred = activeConnection;
                console.info('http.view.recovery', {operationId: randomUUID(), stage: 'demand', outcome: 'deferred', durationMs: 0});
                return true;
            },
        });
    }
    watch();
    return new Proxy(initial, {get: (_target, key) => {
        if (key === 'destroy') return async () => {releaseStatus(); await owner.close();};
        const value = Reflect.get(owner.current, key);
        return typeof value === 'function' ? value.bind(owner.current) : value;
    }});
}

const independentSettings = new Set(['user-permissions', 'user-accounts', 'user-modules', 'model-budgets', 'personal-models']);
function usesIndependentSettings(connection: ApplicationConnection, slug: string, resource?: string): boolean {
    return slug === 'settings' && (resource === 'channel' || resource === 'terminal'
        || !!resource && independentSettings.has(resource) && !!connection.cellsIdentities?.());
}

async function prepareReplacement(signal: AbortSignal, replace: (connection: ApplicationConnection, state: AppRecoveryState) => Promise<AppHandle>) {
    const hash = location.hash, connection = connectApplication();
    const cancel = () => {void connection.close().catch(() => {});};
    signal.addEventListener('abort', cancel, {once: true});
    try {
        await connection.ready;
        signal.throwIfAborted();
        if (hash !== location.hash) throw Object.assign(new Error(t('httpApp.recoveryBusy')), {code: 'RECOVERY_BUSY'});
        return {open: (state: AppRecoveryState) => replace(connection, state), close: () => connection.close()};
    } catch (error) {
        await connection.close().catch(() => {});
        throw error;
    } finally {signal.removeEventListener('abort', cancel);}
}

async function mount(connection: ApplicationConnection, onProgress?: (message: string) => void,
    onShellReady?: () => void, recovery?: AppRecoveryState, beforeViewNavigation?: AppOptions['beforeViewNavigation']): Promise<AppHandle> {
    let terminals: TerminalView | undefined;
    try {
        const [{services, backend, flowLibrary, fileTemplates, initialView, initialRead, deferredCatalogs}] = await Promise.all([connection.ready, stylesReady()]);
        const terminalView = terminals = new TerminalView(connection, backend, () => {
            const user = connection.verifiedUser();
            if (!user) throw new Error(t('terminal.unavailable'));
            return connectApplication(user);
        });
        const applicationBackend = new Proxy(backend, {get(target, key) {
            if (key === 'serverTerminals' || key === 'remoteTerminals') return terminalView.ports[key];
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
        }});
        const app = await initApp({services, backend: applicationBackend, fileTemplates, workspaces: WORKSPACES, initialView, initialRead, recovery,
            ui: createBrowserUI(flowLibrary), channelSettingsPath: '/api/channel', userPermissions: connection.cellsIdentities?.(), defaultSlug: 'start', startPage: true, onProgress, onShellReady,
            onEditorReady: markEditorReady, beforeViewNavigation, routeAliases: ROUTE_ALIASES, startRemoteEvents:connection.startDeferredEvents,
            prepareCatalogs: deferredCatalogs ? connection.prepareCatalogs : undefined});
        app.onDestroy(() => connection.close(), 'sources');
        app.onDestroy(() => terminalView.close(), 'sources');
        return app;
    } catch (error) {await Promise.allSettled([connection.close(), terminals?.close()]); throw error;}
}

function markEditorReady(): void {
    performance.mark('nestos:editor-ready');
    performance.measure('nestos:entry-to-editor', 'nestos:entry', 'nestos:editor-ready');
    if (performance.getEntriesByName('nestos:document').length)
        performance.measure('nestos:document-to-editor', 'nestos:document', 'nestos:editor-ready');
}
