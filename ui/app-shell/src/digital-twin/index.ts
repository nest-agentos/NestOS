import '@nestos/digital-twin-ui/style.css';
import {t} from '@nestos/common';
import type {ApplicationBackend, ApplicationServices} from '@nestos/app-contracts/services';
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

type WindowOptions = Pick<Parameters<typeof createPageWindows>[0], 'sidebar' | 'editor' | 'windows' | 'initialResource' | 'selected'>;

export function createTwinWindows(options: WindowOptions, services: Pick<ApplicationServices, 'digitalTwin' | 'agentService' | 'projects'>,
    backend: Pick<ApplicationBackend, 'toolboxView'>, own: (cleanup: Cleanup) => void) {
    const service = services.digitalTwin;
    if (!service) throw new Error('Digital twin is unavailable in this services');
    const packages = lazyScannerPackages(backend, own);
    return createPageWindows({...options, title: t('twin.title'), initializeAtResource: true,
        create: page => createTwinWorkbench({...page, service, showNavigationTitle: false, packages,
            projects: async () => (await services.projects.list()).map(project => ({id: project.project.id, name: project.name})),
            connections: async () => (await services.agentService.getConnections()).filter(connection => connection.enabled)
                .map(connection => ({id: connection.id, name: connection.name})),
        }),
    });
}
