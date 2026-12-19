import '@nestos/digital-twin-ui/style.css';
import {t} from '@nestos/common';
import type {ApplicationBackend, ApplicationServices, StartupReadResult, TwinViewRequest} from '@nestos/app-contracts/services';
import {TwinWorkbench, type TwinWorkbenchHost, type TwinWorkbenchOptions} from '@nestos/digital-twin-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import {sourceConnectionSettings, importConnection} from '../configuration/tool-connections';
import type {Cleanup} from '../lifecycle/cleanup-group';
import {assistantShortcutBrowserAction, requestAssistantShortcut} from '../navigation/assistant-actions';
import {runningVersions} from '../toolbox/package-versions';
import {createPageWindows} from '../workspaces/page-windows';
import {lazyScannerPackages} from './lazy-packages';

const host: TwinWorkbenchHost = {
    presentation: nestOSVFSPresentation, sourceConnectionSettings, importConnection, runningVersions,
    pageShortcut: resource => assistantShortcutBrowserAction(node => ({
        title: node.label || node.id, context: t('twin.title'), target: {kind: 'resource', workspace: 'twin', resource: resource(node.id)},
    })),
    addScannerShortcut: ({title, context, workspaceId, scannerId}) => requestAssistantShortcut({
        title, context, target: {kind: 'scanner', workspaceId, scannerId},
    }),
};

export function createTwinWorkbench(options: Omit<TwinWorkbenchOptions, 'host'>): TwinWorkbench {
    return new TwinWorkbench({...options, host});
}

type WindowOptions = Pick<Parameters<typeof createPageWindows>[0], 'sidebar' | 'editor' | 'windows' | 'initialResource' | 'selected'>
    & {sharedEvents?: boolean; initialRead?: StartupReadResult};

function takeInitialView(initial?: StartupReadResult) {
    const selector = initial?.request.twin;
    let snapshot = initial?.eventBaseline?.value ? initial.twin?.value : undefined;
    return (request: TwinViewRequest) => {
        const ready = snapshot;
        snapshot = undefined;
        if (selector?.page === request.page && selector.runId === request.runId && !request.offset) return ready;
    };
}

export function createTwinWindows(options: WindowOptions, services: Pick<ApplicationServices, 'digitalTwin' | 'agentService' | 'projects'>,
    backend: Pick<ApplicationBackend, 'toolboxView'>, own: (cleanup: Cleanup) => void) {
    const service = services.digitalTwin;
    if (!service) throw new Error('Digital twin is unavailable in this services');
    const packages = lazyScannerPackages(backend, own);
    const {initialRead, sharedEvents, ...windows} = options;
    const initial = takeInitialView(sharedEvents ? initialRead : undefined);
    return createPageWindows({...windows, title: t('twin.title'), initializeAtResource: true,
        create: page => createTwinWorkbench({...page, service, showNavigationTitle: false, packages, sharedEvents, initial,
            projects: async () => (await services.projects.list()).map(project => ({id: project.project.id, name: project.name})),
            connections: async () => (await services.agentService.getConnections()).filter(connection => connection.enabled)
                .map(connection => ({id: connection.id, name: connection.name})),
        }),
    });
}

export async function createPage(host: import('../workspaces/page-entry').PageHost) {
    const {ensureLocaleDomain} = await import('@nestos/common');
    await ensureLocaleDomain('twin');
    const {sidebar, editor, windows, initialResource, selected, initialRead, sharedEvents} = host;
    return createTwinWindows({sidebar, editor, windows, initialResource, selected, initialRead, sharedEvents}, host.services, host.backend, host.own);
}
